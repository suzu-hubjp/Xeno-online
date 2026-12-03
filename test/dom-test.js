'use strict';
/* 実DOMクリック検証 (jsdom が必要: `npm install --no-save jsdom` してから `node test/dom-test.js`)。
   本物の index.html / card-art.js / app.js を jsdom で読み込み、本物のサーバーに WebSocket でつないで、
   クリック操作だけでゲームが決着まで進むことを確認する。あわせて今回の変更も検証する:
   - カード面にイラスト (SVG) が入り、効果テキスト (.desc / .eff) がカード面に無いこと
   - 右パネルの「カード効果一覧」がデフォルト表示で10種そろい、各行に詳しい説明文 (全文) が載っていること
   - カード選択時に確定ボタン付近へ効果詳細 (.sel-effect) が出ること
   - ゲーム画面下部に試合全体のルール (.game-rules) が常時表示されること
   - 試合中に古い部屋への再接続エラーが割り込んでも、ゲーム画面に「部屋が見つかりません」が出ない/残らないこと
   - ページを開いた直後の自動再接続が失敗しても、トップ画面に赤字エラーが出ず、黙ってセッションが破棄されること
     (逆に、手動で存在しないルームコードを入力して参加に失敗した場合はトップ画面に赤字エラーが出ること)
   - 捨て札が役名 (カード名) で表示され、番号はプレイヤー基準 (その人の何枚目か) で、
     各プレイヤーの最新の捨て札にそれぞれ「最新」バッジ+強調が付くこと
   - 左のプレイヤー一覧の並び (手番順) が試合中ずっと固定されていること
   - 左の一覧の各行に「手番 ○番目」バッジが表示位置通り (上から 1,2,3,4) に付いていること
   - 中央テーブル (#tableArea) に山札 (#deckPile・残り枚数) と転生札 (#rebirthPile) が描かれ、
     プレイヤー人数分のスロットが多角形の頂点に配置され、自分が最下点 (top が最大) であること
   - 中央テーブルのレイアウト数値検証 (2/3/4人): アプリ側の配置計算結果 (lastTableGeom) を読み、
     各スロット矩形が中央の山札/転生札矩形と重ならないこと、最下点スロットがテーブル下端から
     はみ出さない (はみ出し量 0) こと、スロット同士も重ならないことを数値で確認する
   - 誰かがカードを出すと、その人のスロットに場札 (.tslot .gcard) が現れること
   - 公開処刑 (皇帝のリグ済みシナリオ) で場に公開される2枚がフリップ (.flip-inner / .flip-back) でめくれること
   - 左の捨て札表示は従来通り残っていること (上の捨て札チップ検証がそれを兼ねる)
   - 自分の手札が固定表示ドック (#handDock, position: sticky) に入り、相手の番でも対象選択などの
     効果処理フェーズでも手札カードが表示され続けること
   - 試合の中断ボタンがヘッダー (タイトル横, header.topbar 内の #btnAbortHeader) にあり、
     そこから中断投票を開始できること (専用セッションで実際にクリックして確認)
   - PC/スマホ UI切り替えトグル (ヘッダーの #btnUiMode) があり、切り替えは表示クラスの付け替え+
     スロット位置の再計算だけで、手札・選択状態・接続・セッションに触らないこと。
     トグルを20回連打した後でも選択状態が保たれ、手札をクリックしてカードが出せること。
     スマホ表示でもテーブルの重なり・はみ出しがゼロであること (幾何検証)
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

/* 中央テーブルの配置計算結果 (app.js の lastTableGeom) を読み、重なり/はみ出しを数値で検査する */
function readGeom(win) { try { return JSON.parse(win.eval('JSON.stringify(lastTableGeom)')); } catch { return null; } }
function geomProblems(g) {
  const probs = [];
  if (!g || !Array.isArray(g.slots) || !g.center) return ['lastTableGeom が取得できない'];
  const c = g.center;
  const overlap = (a, b) => {
    const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    return ox > 0 && oy > 0 ? { ox, oy } : null;
  };
  g.slots.forEach((s, i) => {
    const o = overlap(s, c);
    if (o) probs.push(`スロット${i} が中央 (山札/転生札) と重なる ${o.ox.toFixed(1)}x${o.oy.toFixed(1)}px`);
    if (s.x < -0.01 || s.y < -0.01 || s.x + s.w > g.aW + 0.01 || s.y + s.h > g.aH + 0.01)
      probs.push(`スロット${i} がテーブル外にはみ出す (右 ${(s.x + s.w - g.aW).toFixed(1)}px / 下 ${(s.y + s.h - g.aH).toFixed(1)}px)`);
    g.slots.forEach((t, j) => { if (j > i && overlap(s, t)) probs.push(`スロット${i} とスロット${j} が重なる`); });
  });
  const bottom = g.slots.reduce((a, b) => (a.cy > b.cy ? a : b));
  const over = bottom.y + bottom.h - g.aH;
  if (over > 0) probs.push(`最下点スロットが下端から ${over.toFixed(1)}px はみ出す`);
  return probs;
}

async function main() {
  const server = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ZENO_TEST_RIG: '1' },
    stdio: 'pipe',
  });
  server.stderr.on('data', d => process.stderr.write(`[server] ${d}`));
  await sleep(900);

  let nextRig = null; // 次の create にだけ固定デッキを差し込む (皇帝シナリオ用)
  class TestWS extends WS {
    send(data) {
      try {
        const o = JSON.parse(data);
        if (o && o.type === 'create') {
          o.fast = true;
          if (nextRig) { o.riggedDeck = nextRig.deck; o.riggedStart = nextRig.start; nextRig = null; }
          data = JSON.stringify(o);
        }
      } catch {}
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

    console.log('== 自動再接続の失敗は無言 (トップ画面に赤字を出さない) ==');
    {
      const domB = await JSDOM.fromURL(BASE + '/', {
        resources: 'usable', runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse(window) { window.WebSocket = TestWS; },
      });
      const docB = domB.window.document;
      await waitFor(() => { try { return domB.window.eval('ws && ws.readyState') === 1; } catch { return false; } }, 'ページBのWebSocket接続');
      // ページを開いた直後、保存済みの古いセッションで自動再接続が試みられて失敗する状況を再現する
      domB.window.eval(`session = { code: 'ZZZZ', token: 'stale-token' }; localStorage.setItem('zeno-session', JSON.stringify(session)); connect();`);
      await waitFor(() => domB.window.eval('localStorage.getItem("zeno-session")') === null, 'ページBで古いセッションが破棄される');
      await sleep(400); // エラー表示が (誤って) 出るなら出きるのを待つ
      ok(!docB.querySelector('#screen-home').classList.contains('hidden'), '自動再接続に失敗してもトップ画面に留まる');
      ok(!docB.querySelector('#homeError').textContent.includes('部屋が見つかりません'), 'トップ画面に「部屋が見つかりません」の赤字が出ない (自動再接続の失敗は無言)');
      ok(docB.querySelector('#homeError').textContent.trim() === '', 'トップ画面のエラー欄は空のまま');
      ok(domB.window.eval('localStorage.getItem("zeno-session")') === null, '存在しない部屋のセッションは破棄される');
      domB.window.close();
    }

    console.log('== 手動参加の失敗は赤字エラーが出る (正規のエラー経路) ==');
    {
      const domC = await JSDOM.fromURL(BASE + '/', {
        resources: 'usable', runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse(window) { window.WebSocket = TestWS; },
      });
      const docC = domC.window.document;
      await waitFor(() => { try { return domC.window.eval('ws && ws.readyState') === 1; } catch { return false; } }, 'ページCのWebSocket接続');
      docC.querySelector('#inpName').value = '手動参加テスト';
      docC.querySelector('#inpCode').value = 'ZZZZ';
      docC.querySelector('#btnJoin').click();
      await waitFor(() => docC.querySelector('#homeError').textContent.includes('部屋が見つかりません'), 'ページCでトップにエラー表示');
      ok(docC.querySelector('#homeError').textContent.includes('部屋が見つかりません'), '手動で存在しないコードを入れたらトップ画面に「部屋が見つかりません」が出る');
      ok(!docC.querySelector('#screen-home').classList.contains('hidden'), '手動参加に失敗してもトップ画面に留まる');
      domC.window.close();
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
    let perPlayerSeqOk = true, latestInvariantOk = true, latestChecked = false, latestSimultaneousMax = 0, discardNamesOk = true, discardChipsSeen = 0;
    let orderSeen = null, orderStable = true;
    let turnPosBadgeOk = true, turnPosBadgeSeen = false;
    let tableSeen = false, slotsCountOk = false, selfBottomOk = false, slotCardSeen = false, pilesLabelOk = false;
    let geom4 = null;
    let handDockSeen = false, handDockSticky = false, handSeenOpponentTurn = false, handSeenActionPhase = false;
    let headerAbortSeen = false;
    const CARD_NAMES = ['少年', '兵士', '占師', '乙女', '死神', '貴族', '賢者', '精霊', '皇帝', '英雄'];
    const t0 = Date.now();
    let winner = null;
    while (Date.now() - t0 < 150000) {
      winner = doc.querySelector('#actionArea .resultbox .winner');
      if (winner) break;
      if (doc.querySelector('#gameError').textContent.includes('部屋が見つかりません')) roomErrSeenInGame = true;
      // プレイヤー一覧の並び (手番順) が試合中ずっと固定されていることを毎回チェックする
      const pcardNames = [...doc.querySelectorAll('#playersBar .pcard .nm')].map(el => el.textContent.trim());
      if (pcardNames.length >= 2) {
        if (!orderSeen) orderSeen = pcardNames.join('|');
        else if (orderSeen !== pcardNames.join('|')) orderStable = false;
        // 「手番 ○番目」バッジが上から順に 1,2,3... と付いていて、先頭が「(最初)」であること
        const badges = [...doc.querySelectorAll('#playersBar .pcard')].map(pc => { const b = pc.querySelector('.tag.turnpos'); return b ? b.textContent.trim() : ''; });
        if (badges.length === pcardNames.length) {
          turnPosBadgeSeen = true;
          badges.forEach((t, i) => { if (!t.startsWith(`手番 ${i + 1}番目`)) turnPosBadgeOk = false; });
          if (!badges[0].includes('(最初)')) turnPosBadgeOk = false;
        }
      }
      // 捨て札チップの不変条件をプレイヤーごとに毎回チェックする:
      // 主表示が役名であること / 番号がその人の中で 1,2,3... (プレイヤー基準) であること /
      // その人の最後の1枚だけに「最新」バッジ+強調が付くこと (複数プレイヤーに同時に付く)
      let latestNow = 0;
      for (const pc of doc.querySelectorAll('#playersBar .pcard')) {
        const wraps = [...pc.querySelectorAll('.dwrap')];
        if (!wraps.length) continue;
        discardChipsSeen += wraps.length;
        wraps.forEach((w, i) => {
          const nameEl = w.querySelector('.dname');
          if (!nameEl || !CARD_NAMES.includes(nameEl.textContent.trim())) discardNamesOk = false;
          const numEl = w.querySelector('.dnum');
          if (!numEl || Number(numEl.textContent) !== i + 1) perPlayerSeqOk = false;
          const isLatest = w.classList.contains('latest') && w.querySelector('.dlatest') && w.querySelector('.dlatest').textContent === '最新';
          if (i === wraps.length - 1) { if (!isLatest) latestInvariantOk = false; else { latestChecked = true; latestNow++; } }
          else if (w.classList.contains('latest') || w.querySelector('.dlatest')) latestInvariantOk = false;
        });
      }
      if (latestNow > latestSimultaneousMax) latestSimultaneousMax = latestNow;
      // 中央テーブルの不変条件: 山札/転生札があり、スロット数が人数と一致し、自分が最下点で、場札が出る
      {
        const tslots = [...doc.querySelectorAll('#tableSlots .tslot')];
        if (doc.querySelector('#tableArea') && doc.querySelector('#deckPile') && doc.querySelector('#rebirthPile')) tableSeen = true;
        const dcEl = doc.querySelector('#deckCount'), rbEl = doc.querySelector('#rebirthLabel');
        if (dcEl && /^\d+$/.test(dcEl.textContent.trim()) && rbEl && rbEl.textContent.includes('転生札')) pilesLabelOk = true;
        if (tslots.length >= 2 && tslots.length === doc.querySelectorAll('#playersBar .pcard').length) slotsCountOk = true;
        if (tslots.length >= 2) {
          let youId = null;
          try { youId = dom.window.eval('S && S.youId'); } catch {}
          const mine = tslots.find(s => s.dataset.playerId === youId);
          if (mine) {
            const myTop = parseFloat(mine.style.top);
            if (tslots.every(s => parseFloat(s.style.top) <= myTop + 0.01)) selfBottomOk = true;
          }
        }
        if (doc.querySelector('#tableSlots .tslot .gcard')) slotCardSeen = true;
        if (tslots.length === 4 && !geom4) geom4 = readGeom(dom.window);
      }
      // 手札固定表示ドックと、ヘッダーの中断ボタンの不変条件を毎回チェックする
      {
        const dock = doc.querySelector('#handDock');
        const handInDock = dock && dock.querySelector('#myHand .gcard');
        if (dock && dock.querySelector('#myHand')) {
          handDockSeen = true;
          try { const pos = dom.window.getComputedStyle(dock).position; if (pos === 'sticky' || pos === 'fixed') handDockSticky = true; } catch {}
        }
        if (handInDock) {
          let st = null;
          try { st = JSON.parse(dom.window.eval('JSON.stringify({p: S && S.phase, a: S && S.action ? S.action.kind : null, c: S && S.currentId, y: S && S.youId, v: !!(S && S.abortVote)})')); } catch {}
          if (st && st.p === 'playing') {
            if (st.c && st.c !== st.y) handSeenOpponentTurn = true; // 相手/CPUの番でも手札が見える
            if (st.a && st.a !== 'play') handSeenActionPhase = true; // 対象選択などの効果処理中でも手札が見える
            if (!st.v) {
              const hb = doc.querySelector('header.topbar #btnAbortHeader');
              if (hb && hb.textContent.includes('中断')) headerAbortSeen = true;
            }
          }
        }
      }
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
    console.log('== 捨て札は役名表示+プレイヤー基準の番号+各人の最新強調 / 一覧は手番順で固定 ==');
    ok(discardChipsSeen >= 2, `捨て札チップが複数表示された状態を確認できた (観測チップ数: ${discardChipsSeen})`);
    ok(discardNamesOk, '捨て札チップの主表示が数字ではなく役名 (カード名) になっている');
    ok(perPlayerSeqOk, '捨て札の番号がプレイヤー基準 (各プレイヤーの中で 1, 2, 3... ) になっている');
    ok(latestChecked && latestInvariantOk, '各プレイヤーの最新の捨て札にだけ「最新」バッジ+強調が付いている');
    ok(latestSimultaneousMax >= 2, `複数プレイヤーの最新捨て札が同時に強調された (同時に付いた最大: ${latestSimultaneousMax} 人分)`);
    ok(orderSeen && orderStable, `左のプレイヤー一覧の並び (手番順: ${orderSeen ? orderSeen.split('|').join(' → ') : '?'}) が試合中ずっと固定されている`);
    ok(turnPosBadgeSeen && turnPosBadgeOk, '左の一覧の各行に「手番 ○番目」バッジが表示位置通り (上から 1,2,3,4 / 先頭は (最初)) に付いている');
    console.log('== 中央テーブル (山札/転生札 + ポリゴン配置) ==');
    ok(tableSeen, '中央テーブル (#tableArea) に山札 (#deckPile) と転生札 (#rebirthPile) が描かれている');
    ok(pilesLabelOk, '山札の残り枚数と転生札のラベルが表示されている');
    ok(slotsCountOk, 'テーブル上のスロット数がプレイヤー人数と一致する');
    ok(selfBottomOk, '自分のスロットが最下点 (top が最大) に配置されている');
    ok(slotCardSeen, '誰かがカードを出すと、その人のスロットに場札が現れる');
    ok(!!doc.querySelector('#playersBar .dwrap'), '左の捨て札表示が従来通り残っている');
    console.log('== 中央テーブルのレイアウト数値検証 (4人) ==');
    {
      const probs4 = geomProblems(geom4);
      ok(!!geom4 && geom4.slots.length === 4, '4人配置の幾何情報 (lastTableGeom) が取得できた');
      ok(probs4.length === 0, `4人配置で各スロットと中央 (山札/転生札) の重なりゼロ・はみ出しゼロ${probs4.length ? ' (' + probs4.join(' / ') + ')' : ''}`);
      if (geom4) {
        const b = geom4.slots.reduce((a, bb) => (a.cy > bb.cy ? a : bb));
        console.log(`    参考: テーブル ${geom4.aW}x${geom4.aH}px / 最下点スロットの下端はみ出し ${(b.y + b.h - geom4.aH).toFixed(1)}px (負の値 = 内側に余裕あり)`);
      }
    }
    console.log('== 手札の固定表示ドック / ヘッダーの中断ボタン ==');
    ok(handDockSeen, '自分の手札が固定表示ドック (#handDock) の中にある');
    ok(handDockSticky, '手札ドックの position が sticky (固定表示) になっている');
    ok(handSeenOpponentTurn, '相手/CPUの番でも手札がドックに表示され続けている');
    ok(handSeenActionPhase, '対象選択などの効果処理フェーズでも手札がドックに表示され続けている');
    ok(headerAbortSeen, '試合中、ヘッダー (タイトル横) に「試合を中断」ボタンがある');
    dom.window.close();

    console.log('== 中央テーブルのレイアウト数値検証 (2人/3人) ==');
    for (const nP of [2, 3]) {
      const domL = await JSDOM.fromURL(BASE + '/', {
        resources: 'usable', runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse(window) { window.WebSocket = TestWS; },
      });
      const docL = domL.window.document;
      await waitFor(() => { try { return domL.window.eval('ws && ws.readyState') === 1; } catch { return false; } }, `配置${nP}人ページのWebSocket接続`);
      docL.querySelector('#inpName').value = `配置${nP}人`;
      docL.querySelector('#btnCreate').click();
      await waitFor(() => !docL.querySelector('#screen-lobby').classList.contains('hidden'), `配置${nP}人ページのロビー表示`);
      for (let i = 0; i < nP - 1; i++) docL.querySelector('#btnAddCpu').click();
      await waitFor(() => docL.querySelectorAll('#lobbyPlayers .seat').length === nP, `配置${nP}人で席がそろう`);
      docL.querySelector('#btnStart').click();
      await waitFor(() => docL.querySelectorAll('#tableSlots .tslot').length === nP, `配置${nP}人でスロットが配置される`, 30000);
      const gL = readGeom(domL.window);
      const probsL = geomProblems(gL);
      ok(!!gL && gL.slots.length === nP, `${nP}人配置の幾何情報 (lastTableGeom) が取得できた`);
      ok(probsL.length === 0, `${nP}人配置で各スロットと中央 (山札/転生札) の重なりゼロ・はみ出しゼロ${probsL.length ? ' (' + probsL.join(' / ') + ')' : ''}`);
      if (gL) {
        const bL = gL.slots.reduce((a, bb) => (a.cy > bb.cy ? a : bb));
        console.log(`    参考: ${nP}人 / テーブル ${gL.aW}x${gL.aH}px / 最下点スロットの下端はみ出し ${(bL.y + bL.h - gL.aH).toFixed(1)}px (負の値 = 内側に余裕あり)`);
      }
      domL.window.close();
    }

    console.log('== ヘッダーの中断ボタンから中断投票を開始できる ==');
    {
      const domE = await JSDOM.fromURL(BASE + '/', {
        resources: 'usable', runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse(window) { window.WebSocket = TestWS; },
      });
      const docE = domE.window.document;
      await waitFor(() => { try { return domE.window.eval('ws && ws.readyState') === 1; } catch { return false; } }, 'ページEのWebSocket接続');
      docE.querySelector('#inpName').value = '中断テスト';
      docE.querySelector('#btnCreate').click();
      await waitFor(() => !docE.querySelector('#screen-lobby').classList.contains('hidden'), 'ページEのロビー表示');
      ok(!docE.querySelector('#btnAbortHeader'), 'ロビーではヘッダーに中断ボタンが出ていない');
      docE.querySelector('#btnAddCpu').click();
      await waitFor(() => docE.querySelectorAll('#lobbyPlayers .seat').length === 2, 'ページEで2席そろう');
      docE.querySelector('#btnStart').click();
      const hbtn = await waitFor(() => docE.querySelector('header.topbar #btnAbortHeader'), 'ページEでヘッダーに中断ボタンが出る', 30000);
      ok(!!hbtn, 'ヘッダー (タイトル横) に中断ボタン (#btnAbortHeader) がある');
      ok(hbtn.textContent.includes('中断') && !hbtn.textContent.includes('放棄'), 'ボタンの文言が「中断」系である (放棄/投了ではない)');
      ok(!docE.querySelector('#abortArea #btnAbortHeader') && !docE.querySelector('#abortArea button'), '中央カラムの旧置き場所には提案ボタンが残っていない');
      hbtn.click();
      // 接続中の人間が提案者だけの構成では、提案=全員同意で即座にロビーへ戻る (サーバー仕様)
      await waitFor(() => !docE.querySelector('#screen-lobby').classList.contains('hidden'), 'ページEで中断が成立してロビーに戻る', 30000);
      ok(!docE.querySelector('#screen-lobby').classList.contains('hidden'), 'ヘッダーのボタンから中断投票を開始し、中断が成立してロビーに戻れた');
      ok((docE.querySelector('#lobbyNotice') ? docE.querySelector('#lobbyNotice').textContent : '').includes('中断'), 'ロビーに中断のお知らせが表示される');
      domE.window.close();
    }

    console.log('== PC/スマホ UI切り替え (連打20回でも操作継続できる) ==');
    {
      const domF = await JSDOM.fromURL(BASE + '/', {
        resources: 'usable', runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse(window) { window.WebSocket = TestWS; },
      });
      const docF = domF.window.document;
      await waitFor(() => { try { return domF.window.eval('ws && ws.readyState') === 1; } catch { return false; } }, 'ページFのWebSocket接続');
      const tgl = docF.querySelector('header.topbar #btnUiMode');
      ok(!!tgl, 'ヘッダーにUI切り替えトグル (#btnUiMode) がある');
      ok(docF.body.classList.contains('ui-pc'), '初回はPC表示になっている (jsdomの画面幅 1024 での自動判定)');
      docF.querySelector('#inpName').value = '切替テスト';
      docF.querySelector('#btnCreate').click();
      await waitFor(() => !docF.querySelector('#screen-lobby').classList.contains('hidden'), 'ページFのロビー表示');
      docF.querySelector('#btnAddCpu').click();
      await waitFor(() => docF.querySelectorAll('#lobbyPlayers .seat').length === 2, 'ページFで2席そろう');
      docF.querySelector('#btnStart').click();
      // 自分の番 (手札がクリック可能) になるまで待つ
      const pick = await waitFor(() => docF.querySelector('#myHand .gcard.pickable'), 'ページFで自分の手札がクリック可能になる', 60000);
      pick.click(); await sleep(250);
      ok(!!docF.querySelector('#myHand .gcard.sel') && !!docF.querySelector('#btnPlayConfirm'), 'カードを選択できた (選択状態+確定ボタン)');
      const sessionBefore = domF.window.eval('localStorage.getItem("zeno-session")');
      // スマホ表示の幾何検証: 1回切り替えてスロット配置を読み、重なり・はみ出しゼロを確認
      tgl.click(); await sleep(120);
      ok(docF.body.classList.contains('ui-mobile'), 'トグル1回でスマホ表示 (body.ui-mobile) になる');
      ok(domF.window.eval('localStorage.getItem("zeno-ui-mode")') === 'mobile', 'UIモードが localStorage の専用キーに保存される');
      const gMob = readGeom(domF.window);
      const probsMob = geomProblems(gMob);
      ok(!!gMob && gMob.mobile === true && probsMob.length === 0, `スマホ表示でもテーブルの重なり・はみ出しゼロ${probsMob.length ? ' (' + probsMob.join(' / ') + ')' : ''}`);
      ok(!!docF.querySelector('#myHand .gcard.sel'), 'スマホ表示に切り替えてもカードの選択状態が保たれている');
      tgl.click(); await sleep(120);
      ok(docF.body.classList.contains('ui-pc'), 'トグル2回でPC表示に戻る');
      // 連打20回: 偶数回なのでPC表示に戻る。手札・ログ・選択状態・接続・セッションに触らないことを確認
      for (let i = 0; i < 20; i++) tgl.click();
      await sleep(150);
      ok(docF.body.classList.contains('ui-pc'), 'トグル20回連打の後はPC表示 (偶数回) に戻っている');
      ok(domF.window.eval('localStorage.getItem("zeno-ui-mode")') === 'pc', '連打後もUIモードの保存値が正しい');
      ok(domF.window.eval('ws && ws.readyState') === 1, '連打してもWebSocket接続が切れていない (再接続なし)');
      ok(domF.window.eval('localStorage.getItem("zeno-session")') === sessionBefore, '連打してもセッションが変わっていない');
      ok(!!docF.querySelector('#myHand .gcard.sel') && !!docF.querySelector('#btnPlayConfirm'), '連打してもカードの選択状態と確定ボタンがそのまま残っている');
      const gPc = readGeom(domF.window);
      ok(geomProblems(gPc).length === 0, '連打後のPC表示でもテーブルの重なり・はみ出しゼロ');
      // 連打の後でも手札をクリックしてカードが出せること
      docF.querySelector('#btnPlayConfirm').click();
      await waitFor(() => docF.querySelector('#spotlightArea .gcard') || !docF.querySelector('#btnPlayConfirm'), 'ページFで連打後もカードを出せる', 30000);
      ok(!docF.body.textContent.includes('手札にありません'), '連打後にカードを出しても「手札にありません」エラーが出ていない');
      ok(!!docF.querySelector('#spotlightArea .gcard'), '連打後に出したカードがスポットライトに表示された');
      domF.window.close();
    }

    console.log('== 公開処刑のフリップ (皇帝のリグ済みシナリオ) ==');
    {
      // 固定デッキ: 転生札=4 / 人間(席0)の初期手札=9皇帝 / CPU(席1)の初期手札=3占師 / 以降のドロー順=5,7,...
      // 人間が先手で5を引き、皇帝を出す → CPUが7を引き、2枚 (3と7) が場に公開される場面でフリップを確認する
      nextRig = { deck: [4, 9, 3, 5, 7, 6, 8, 1, 2, 4, 5, 6, 7, 8, 1, 2, 3, 10], start: 0 };
      const domD = await JSDOM.fromURL(BASE + '/', {
        resources: 'usable', runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse(window) { window.WebSocket = TestWS; },
      });
      const docD = domD.window.document;
      await waitFor(() => { try { return domD.window.eval('ws && ws.readyState') === 1; } catch { return false; } }, 'ページDのWebSocket接続');
      docD.querySelector('#inpName').value = '皇帝テスト';
      docD.querySelector('#btnCreate').click();
      await waitFor(() => !docD.querySelector('#screen-lobby').classList.contains('hidden'), 'ページDのロビー表示');
      docD.querySelector('#btnAddCpu').click();
      await waitFor(() => docD.querySelectorAll('#lobbyPlayers .seat').length === 2, 'ページDで2席そろう');
      docD.querySelector('#btnStart').click();
      await waitFor(() => docD.querySelectorAll('#myHand .gcard').length === 2, 'ページDで手札が2枚になる');
      const empCard = [...docD.querySelectorAll('#myHand .gcard')].find(c => c.querySelector('.num') && c.querySelector('.num').textContent.trim() === '9');
      ok(!!empCard, 'ページDで皇帝 (9) が手札にある');
      empCard.click(); await sleep(250);
      const confD = docD.querySelector('#btnPlayConfirm');
      if (confD) { confD.click(); await sleep(250); }
      const tgtD = await waitFor(() => docD.querySelector('#actionArea [data-target]'), 'ページDで対象選択が出る', 20000);
      tgtD.click();
      const flipEl = await waitFor(() => docD.querySelector('#revealArea .flip-inner') || docD.querySelector('#actionArea .flip-inner'), 'ページDで公開カードのフリップが出る', 20000);
      ok(!!flipEl, '公開処刑で公開されるカードがフリップ (.flip-inner) でめくれる');
      ok(!!docD.querySelector('.flip-back'), 'フリップに裏面 (.flip-back) が含まれている');
      const flipText = (docD.querySelector('#revealArea') ? docD.querySelector('#revealArea').textContent : '') + (docD.querySelector('#actionArea') ? docD.querySelector('#actionArea').textContent : '');
      ok(flipText.includes('占師') && flipText.includes('賢者'), 'フリップで公開された2枚 (占師と賢者) が表向きに表示される');
      const pickD = docD.querySelector('#actionArea .pickable');
      if (pickD) { pickD.click(); await sleep(300); }
      domD.window.close();
    }
  } finally {
    server.kill();
  }
  console.log(failures === 0 ? '\nDOM TESTS PASSED' : `\n${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
