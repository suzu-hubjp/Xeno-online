'use strict';
/* 実DOMクリック検証 (jsdom が必要: `npm install --no-save jsdom` してから `node test/dom-test.js`)。
   本物の index.html / card-art.js / app.js を jsdom で読み込み、本物のサーバーに WebSocket でつないで、
   クリック操作だけでゲームが決着まで進むことを確認する。あわせて今回の変更も検証する:
   - カード面にイラスト (SVG) が入り、効果テキスト (.desc / .eff) がカード面に無いこと
   - 右パネルの「カード効果一覧」がデフォルト表示で10種そろい、各行に詳しい説明文 (全文) が載っていること
   - カード選択時に確定ボタン付近へ効果詳細 (.sel-effect) が出ること
   - ゲーム画面下部に試合全体のルール (.game-rules) が常時表示されること
   - 試合中に古い部屋への再接続エラーが割り込んでも、ゲーム画面に「部屋が見つかりません」が出ない/残らないこと
     (逆に、本当に部屋が無いセッションだけの場合はトップ画面にエラーが出てセッションが破棄されること)
   テスト高速化のため、create メッセージにだけ fast:true を差し込む WebSocket ラッパを使う。 */
const { spawn } = require('child_process');
const path = require('path');
let JSDOM, WS;
try { ({ JSDOM } = require('jsdom')); } catch { console.log('SKIP: jsdom が無いので DOM 検証をスキップします'); process.exit(0); }
WS = require('ws');

const PORT = 3219;
const BASE = `http://127.0.0.1:${PORT}`;
let failures = 0;
function ok(cond, label) {
  if (cond) console.log(`  PASS: ${label}`);
  else { failures++; console.log(`  FAIL: ${label}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, label, timeout = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { const v = fn(); if (v) return v; await sleep(120); }
  throw new Error(`timeout: ${label}`);
}

async function main() {
  const server = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ZENO_TEST_RIG: '1' },
    stdio: 'pipe',
  });
  server.stderr.on('data', d => process.stderr.write(`[server] ${d}`));
  await sleep(900);

  class TestWS extends WS {
    send(data) {
      try { const o = JSON.parse(data); if (o && o.type === 'create') { o.fast = true; data = JSON.stringify(o); } } catch {}
      super.send(data);
    }
  }

  try {
    const dom = await JSDOM.fromURL(BASE + '/', {
      resources: 'usable', runScripts: 'dangerously', pretendToBeVisual: true,
      beforeParse(window) { window.WebSocket = TestWS; },
    });
    const doc = dom.window.document;
    await waitFor(() => doc.querySelectorAll('#effectList .effrow').length === 10, '効果一覧が描画される');
    console.log('== 効果一覧UI ==');
    const effBox = doc.querySelector('#effectList');
    ok(!effBox.classList.contains('hidden'), 'カード効果一覧がデフォルトで表示されている');
    ok(doc.querySelectorAll('#effectList .effrow').length === 10, '効果一覧に10種そろっている');
    ok([...doc.querySelectorAll('#effectList .effrow')].every(r => r.querySelector('.efficon svg')), '効果一覧の全行にイラスト小アイコンがある');
    ok([...doc.querySelectorAll('#effectList .effrow-short')].every(r => r.textContent.trim().length > 0), '効果一覧の全行に効果1行要約がある');
    ok(doc.querySelectorAll('#cardList .crow .efficon svg').length === 10, 'ホームのカード一覧にもイラストが入った');
    console.log('== 効果一覧の詳しい説明文 (全文) ==');
    const effRows = [...doc.querySelectorAll('#effectList .effrow')];
    ok(effRows.every(r => { const d = r.querySelector('.effrow-desc'); return d && d.textContent.trim().length > 10; }), '効果一覧の全行に詳しい説明文 (.effrow-desc) が載っている');
    const descOf = rank => { const row = effRows.find(r => r.querySelector('.effrow-title').textContent.trim().startsWith(`${rank} `)); return row ? row.querySelector('.effrow-desc').textContent : ''; };
    ok(descOf(9).includes('転生できず'), '皇帝の説明文が全文 (転生できず脱落まで) 載っている');
    ok(descOf(10).includes('自分からは出せない') && descOf(10).includes('皇帝では脱落'), '英雄の説明文が全文載っている');
    ok(descOf(5).includes('裏向きで1枚選んで捨てさせる'), '死神の説明文が全文載っている');
    console.log('== ゲーム画面下部のルール表示 ==');
    const rules = doc.querySelector('#screen-game .game-rules');
    ok(!!rules, 'ゲーム画面にルールセクション (.game-rules) がある');
    const rulesText = rules ? rules.textContent : '';
    for (const kw of ['最後まで残った', '山札が尽きたら', 'ターンの流れ', '転生札', '皇帝だけは転生不可', '自分からは出せない', '守護', '山札が0枚']) {
      ok(rulesText.includes(kw), `ルールに「${kw}」の説明がある`);
    }

    console.log('== 本当に部屋が無いセッション (正規のエラー経路) ==');
    {
      const domB = await JSDOM.fromURL(BASE + '/', {
        resources: 'usable', runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse(window) { window.WebSocket = TestWS; },
      });
      const docB = domB.window.document;
      await waitFor(() => { try { return domB.window.eval('ws && ws.readyState') === 1; } catch { return false; } }, 'ページBのWebSocket接続');
      domB.window.eval(`session = { code: 'ZZZZ', token: 'stale-token' }; localStorage.setItem('zeno-session', JSON.stringify(session)); connect();`);
      await waitFor(() => docB.querySelector('#homeError').textContent.includes('部屋が見つかりません'), 'ページBでトップにエラー表示');
      ok(!docB.querySelector('#screen-home').classList.contains('hidden'), '部屋が無い場合はトップ画面に留まる');
      ok(docB.querySelector('#homeError').textContent.includes('部屋が見つかりません'), 'トップ画面に「部屋が見つかりません」が出る (正規のエラー表示は壊れていない)');
      ok(domB.window.eval('localStorage.getItem("zeno-session")') === null, '存在しない部屋のセッションは破棄される');
      domB.window.close();
    }

    console.log('== 実DOMクリックで通しプレイ ==');
    doc.querySelector('#inpName').value = 'DOMテスト';
    doc.querySelector('#btnCreate').click();
    await waitFor(() => !doc.querySelector('#screen-lobby').classList.contains('hidden'), 'ロビー表示');
    doc.querySelector('#btnAddCpu').click(); doc.querySelector('#btnAddCpu').click(); doc.querySelector('#btnAddCpu').click();
    await waitFor(() => doc.querySelectorAll('#lobbyPlayers .seat').length === 4, '4席そろう');
    doc.querySelector('#btnStart').click();
    await waitFor(() => doc.querySelectorAll('#myHand .gcard').length >= 1, '手札が配られる');

    let artChecked = false, selEffectSeen = false, spotlightArtSeen = false;
    let strayDone = false, roomErrSeenInGame = false;
    const t0 = Date.now();
    let winner = null;
    while (Date.now() - t0 < 150000) {
      winner = doc.querySelector('#actionArea .resultbox .winner');
      if (winner) break;
      if (doc.querySelector('#gameError').textContent.includes('部屋が見つかりません')) roomErrSeenInGame = true;
      if (!strayDone && doc.querySelectorAll('#myHand .gcard').length >= 1) {
        // 試合中に「古い部屋への再接続」が割り込む状況を再現し、エラーが出ない/残らないことを確認する
        strayDone = true;
        const saved = dom.window.eval('JSON.stringify(session)');
        dom.window.eval(`session = { code: 'ZZZZ', token: 'stale-token' }; connect();`);
        await sleep(1100); // サーバーが再接続エラー (部屋が見つかりません) を返すのを待つ
        ok(!doc.querySelector('#gameError').textContent.includes('部屋が見つかりません'), '試合中に古い部屋への再接続エラーがゲーム画面に出ない');
        dom.window.eval(`session = ${saved}; connect();`);
        await sleep(700); // 正常な再接続で state が再び流れ始めるのを待つ
        ok(!doc.querySelector('#gameError').textContent.includes('部屋が見つかりません'), '正常な再接続の後もゲーム画面にエラーが残っていない');
        continue;
      }
      if (doc.querySelector('#spotlightArea .gcard .art svg')) spotlightArtSeen = true;
      const ack = doc.querySelector('#btnAck');
      if (ack) { ack.click(); await sleep(150); continue; }
      const handCards = [...doc.querySelectorAll('#myHand .gcard')];
      if (handCards.length && !artChecked) {
        artChecked = true;
        ok(handCards.every(c => c.querySelector('.art svg')), '手札カード全てにイラスト (SVG) が入っている');
        ok(handCards.every(c => !c.querySelector('.desc') && !c.querySelector('.eff')), '手札カードの面に効果テキストが書かれていない');
        ok(handCards.every(c => c.querySelector('.num') && c.querySelector('.nm')), 'カード面は数字+名前+イラスト中心');
      }
      const confirmBtn = doc.querySelector('#btnPlayConfirm');
      const selCard = doc.querySelector('#myHand .gcard.sel');
      if (confirmBtn && selCard) { selCard.click(); await sleep(250); continue; } // 選択中のカードを再クリックで確定する経路
      if (confirmBtn) { confirmBtn.click(); await sleep(250); continue; }
      const handPick = doc.querySelector('#myHand .gcard.pickable');
      if (handPick) {
        handPick.click(); await sleep(200);
        const se = doc.querySelector('.sel-effect');
        if (se && se.textContent.includes('選択中')) {
          selEffectSeen = true;
          ok(se.querySelector('.sel-effect-desc').textContent.trim().length > 5, '選択中カードの効果詳細が確定ボタン付近に表示される');
          ok(!!se.querySelector('.efficon svg'), '効果詳細ボックスにもイラスト小アイコンがある');
        }
        continue;
      }
      const target = doc.querySelector('#actionArea [data-target]');
      if (target) { target.click(); await sleep(250); continue; }
      const guess = doc.querySelector('#actionArea [data-guess]');
      if (guess) { guess.click(); await sleep(250); continue; }
      const actPick = doc.querySelector('#actionArea .pickable');
      if (actPick) { actPick.click(); await sleep(250); continue; }
      await sleep(250);
    }
    ok(!!winner, `クリック操作だけでゲームが決着まで到達した ${winner ? `(${winner.textContent.trim()})` : ''}`);
    ok(selEffectSeen, 'カード選択時に効果詳細ボックスが表示された');
    ok(spotlightArtSeen, 'スポットライトのカードにもイラストが入っている');
    ok(!doc.body.textContent.includes('手札にありません'), '「手札にありません」エラーが出ていない');
    ok(strayDone, '試合中の再接続割り込みチェックを実施した');
    ok(!roomErrSeenInGame && !doc.querySelector('#gameError').textContent.includes('部屋が見つかりません'), '試合開始から決着まで、ゲーム画面に「部屋が見つかりません」が出ていない');
    dom.window.close();
  } finally {
    server.kill();
  }
  console.log(failures === 0 ? '\nDOM TESTS PASSED' : `\n${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
