'use strict';
/* ゼノ オンライン版 自動テスト。
   サーバーをテスト用ポート + ZENO_TEST_RIG=1 で起動し、WebSocket クライアントで検証する。
   - デッキ構成 (ユニット)
   - 4人通しプレイ (人間1 + CPU3、自動操作) で gameEnd まで進むこと
   - 透視 (占師) の秘密が第三者に漏れないこと
   - 皇帝の公開処刑で英雄は転生できないこと
   - 兵士の捜査で英雄を当てると転生すること
   - 貴族の対決の中身が第三者に漏れないこと / 小さい方が脱落すること
   - 賢者の選択肢が本人にしか見えないこと
   - 死神の疫病 (裏向き選択) で1枚捨てられること
   - 少年の革命 (2枚目) で英雄が転生すること
   - 再接続で同じ席に戻れること
   - ブラウザ経路の再現: cardId を文字列で送っても play / execPick が通ること (手札クリックバグの回帰防止)
   - 部屋の解散: 非ホスト不可 / 全員通知 / 旧コード・旧トークンで再入室不可 / 進行中は不可
   - 試合の中断投票: CPU対象外 / 拒否で否決+クールダウン / 全員同意でロビーへ / 切断者は投票対象から除外
   - 捨て札の番号がプレイヤー基準 (その人の1枚目, 2枚目, ...) で付き、全体の通し番号は廃止されていること
   - プレイヤー一覧が手番順 (最初の手番プレイヤーから席順) で固定されること
   - 開始プレイヤーを各席 (1〜4番目) に変えた4人戦で、全視点の表示位置と turnPos が
     実際の手番順位置と一致し、手番進行が表示順の巡回通りであること
*/
const { spawn } = require('child_process');
const path = require('path');
const WebSocket = require('ws');
const G = require('../lib/game');

const PORT = 3217;
const URL = `ws://127.0.0.1:${PORT}`;
let failures = 0;
function ok(cond, label) {
  if (cond) console.log(`  PASS: ${label}`);
  else { failures++; console.log(`  FAIL: ${label}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

class Client {
  constructor(name) { this.name = name; this.msgs = []; this.raw = []; this.lastState = null; }
  async connect() {
    this.ws = new WebSocket(URL);
    await new Promise((res, rej) => { this.ws.once('open', res); this.ws.once('error', rej); });
    this.ws.on('message', data => {
      const text = data.toString();
      this.raw.push(text);
      let m; try { m = JSON.parse(text); } catch { return; }
      this.msgs.push(m);
      if (m.type === 'state') this.lastState = m;
      if (m.type === 'joined') { this.joined = m; }
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  close() { try { this.ws.close(); } catch {} }
  async waitFor(pred, label, timeout = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const hit = this.msgs.find(pred);
      if (hit) return hit;
      await sleep(50);
    }
    throw new Error(`timeout: ${label} (${this.name})`);
  }
  async waitState(pred, label, timeout = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (this.lastState && pred(this.lastState)) return this.lastState;
      await sleep(50);
    }
    throw new Error(`timeout(state): ${label} (${this.name})`);
  }
  /* 受信済みの全 state から条件に合うものを探す (一瞬だけの状態も見逃さない) */
  async waitMsgState(pred, label, timeout = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const hit = this.msgs.find(m => m.type === 'state' && pred(m));
      if (hit) return hit;
      await sleep(30);
    }
    throw new Error(`timeout(msgState): ${label} (${this.name})`);
  }
  rawText() { return this.raw.join('\n'); }
}

/* 自分の番の入力待ちに自動応答する (通しプレイ用) */
function autoPlay(client) {
  let lastKey = '';
  const iv = setInterval(() => {
    const s = client.lastState;
    if (!s || s.phase !== 'playing') {
      if (s && s.secret && s.needAck) client.send({ type: 'ack' });
      return;
    }
    if (s.secret && s.needAck) { client.send({ type: 'ack' }); return; }
    const a = s.action;
    if (!a) return;
    const key = `${s.turnNo}|${a.kind}|${s.yourHand.map(c => c.id).join(',')}|${a.drawn ? a.drawn.map(c => c.id).join(',') : ''}`;
    if (key === lastKey) return;
    lastKey = key;
    if (a.kind === 'play') {
      const c = s.yourHand.find(x => x.rank !== 10) || s.yourHand[0];
      if (c) client.send({ type: 'play', cardId: c.id });
    } else if (a.kind === 'target') {
      const t = s.players.find(p => p.alive && p.id !== s.youId);
      if (t) client.send({ type: 'target', playerId: t.id });
    } else if (a.kind === 'guess') {
      client.send({ type: 'guess', rank: 9 });
    } else if (a.kind === 'sagePick') {
      if (a.drawn && a.drawn[0]) client.send({ type: 'sagePick', cardId: a.drawn[0].id });
    } else if (a.kind === 'blindPick') {
      client.send({ type: 'blindPick', pos: 0 });
    } else if (a.kind === 'execPick') {
      if (a.options && a.options[0]) client.send({ type: 'execPick', cardId: a.options[0].id });
    }
  }, 80);
  return () => clearInterval(iv);
}

async function makeRoom(host, rig) {
  await host.connect();
  host.send({ type: 'create', name: host.name, fast: true, riggedDeck: rig && rig.deck, riggedStart: rig && rig.start });
  const j = await host.waitFor(m => m.type === 'joined', 'host joined');
  return j.code;
}
async function joinRoom(c, code) {
  await c.connect();
  c.send({ type: 'join', code, name: c.name });
  return c.waitFor(m => m.type === 'joined', `${c.name} joined`);
}

async function main() {
  console.log('== ユニット: デッキ構成 ==');
  const deck = G.buildDeck();
  ok(deck.length === 18, '全18枚');
  const counts = {};
  for (const c of deck) counts[c.rank] = (counts[c.rank] || 0) + 1;
  ok(G.RANKS.every(r => counts[r] === G.CARDS[r].count), '各ランクの枚数が定義通り (1-8×2, 9・10×1)');

  const server = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ZENO_TEST_RIG: '1' },
    stdio: 'pipe',
  });
  server.stderr.on('data', d => process.stderr.write(`[server] ${d}`));
  await sleep(900);

  try {
    console.log('== 通しプレイ: 人間1 + CPU3 で gameEnd まで ==');
    {
      const host = new Client('ホスト');
      const code = await makeRoom(host);
      host.send({ type: 'addCpu' }); host.send({ type: 'addCpu' }); host.send({ type: 'addCpu' });
      await host.waitState(s => s.players.length === 4, '4人揃った');
      const stop = autoPlay(host);
      host.send({ type: 'start' });
      const end = await host.waitState(s => s.phase === 'gameEnd', 'gameEnd到達', 120000);
      ok(!!end.endReason, `ゲームが最後まで進んだ (理由: ${end.endReason})`);
      ok(Array.isArray(end.winners), '勝者情報がある');
      ok(end.finalHands && end.finalHands.length === 4, '最終手札が全員分公開された');
      console.log('== 捨て札の番号はプレイヤー基準 ==');
      const allDiscards = end.players.flatMap(p => p.discards);
      ok(allDiscards.length >= 2, `捨て札が複数枚出た (計${allDiscards.length}枚)`);
      ok(end.players.every(p => p.discards.every((d, i) => d.n === i + 1)), '各プレイヤーの捨て札の番号が、その人の中で 1, 2, 3... と順番通り (プレイヤー基準)');
      ok(allDiscards.every(d => typeof d.rank === 'number' && typeof d.n === 'number' && !('seq' in d)), '捨て札は {rank, n} の形で届いている (全体の通し番号 seq は廃止)');
      ok(!('lastDiscardSeq' in end), '全体基準の lastDiscardSeq は送られていない (廃止)');
      ok(end.players.filter(p => p.discards.length > 0).length >= 2, '複数プレイヤーに捨て札がある (各人の最新がそれぞれ分かる前提が成り立つ)');
      stop(); host.close();
    }

    console.log('== プレイヤー一覧は手番順 (最初の手番から席順) で固定 ==');
    {
      // 転生=4 / A手札=3 / B手札=8 / C手札=5。start=2 で C が最初の手番。
      // 手番順の並びは [C, A, B] (C を先頭に席順) になるはずで、手番が進んでも変わらない。
      const host = new Client('A'); const b = new Client('B'); const c = new Client('C');
      const code = await makeRoom(host, { deck: [4, 3, 8, 5, 4, 6, 7, 2], start: 2 });
      const jb = await joinRoom(b, code); const jc = await joinRoom(c, code);
      const stopC = autoPlay(c);
      host.send({ type: 'start' });
      const s0 = await c.waitMsgState(s => s.phase === 'playing', '手番順チェックの初期状態');
      const expectedOrder = [jc.playerId, host.joined.playerId, jb.playerId];
      ok(s0.currentId === jc.playerId, '最初の手番は C (rigged start=2)');
      ok(JSON.stringify(s0.players.map(p => p.id)) === JSON.stringify(expectedOrder), `プレイヤー一覧が手番順 [C, A, B] になっている (実際: ${s0.players.map(p => p.name).join(',')})`);
      const s1 = await c.waitMsgState(s => s.phase === 'playing' && s.currentId && s.currentId !== jc.playerId, '手番が次の人へ進んだ状態', 60000);
      ok(JSON.stringify(s1.players.map(p => p.id)) === JSON.stringify(expectedOrder), '手番が進んでもプレイヤー一覧の並びは変わらない (固定)');
      stopC(); host.close(); b.close(); c.close();
    }

    console.log('== 手番順: 開始プレイヤーを各席に変えても全視点で表示位置=手番順位置 (turnPos) ==');
    {
      // 「自分は4番目なのに左では3番目」という報告の再発防止。
      // 4人全員人間で start=0..3 を網羅し、全クライアント視点で次を検証する:
      //  - players の並びが「開始プレイヤーを先頭に席順」の回転と一致する
      //  - 各プレイヤーの turnPos (手番順の位置) が表示位置と一致し、
      //    かつ実際の手番順位置 ((席番号 - start + 4) % 4) + 1 と一致する
      //  - 実際の手番進行 (currentId の変化) が表示順の巡回 (脱落者はスキップ) 通りである
      const deck = [4, 3, 8, 5, 6, 7, 2, 1, 3, 4, 5, 6, 7, 8, 2];
      for (const start of [0, 1, 2, 3]) {
        const clients = [new Client('P1'), new Client('P2'), new Client('P3'), new Client('P4')];
        const code = await makeRoom(clients[0], { deck, start });
        for (let i = 1; i < 4; i++) await joinRoom(clients[i], code);
        await clients[0].waitState(s => s.players.length === 4, '4人そろった');
        const seatIds = clients[0].lastState.players.map(p => p.id); // ロビー時点の席順
        ok(clients[0].lastState.players.every(p => p.turnPos == null), `start=${start}: ロビーでは turnPos は付かない (席順表示)`);
        const expectedOrder = seatIds.slice(start).concat(seatIds.slice(0, start));
        const stops = clients.map(c => autoPlay(c));
        clients[0].send({ type: 'start' });
        for (const c of clients) {
          const s = await c.waitMsgState(s => s.phase === 'playing', `start=${start} ${c.name}視点の初期状態`);
          ok(JSON.stringify(s.players.map(p => p.id)) === JSON.stringify(expectedOrder), `start=${start}: ${c.name}視点の一覧が手番順通り`);
          ok(s.players.every((p, i) => p.turnPos === i + 1), `start=${start}: ${c.name}視点の turnPos が表示位置と一致 (上から 1,2,3,4)`);
          ok(s.players.every(p => p.turnPos === ((seatIds.indexOf(p.id) - start + 4) % 4) + 1), `start=${start}: ${c.name}視点で全員の turnPos が実際の手番順位置と一致`);
          ok(s.currentId === expectedOrder[0], `start=${start}: ${c.name}視点で最初の手番が一覧先頭 (turnPos=1) の人`);
        }
        const end = await clients[0].waitState(s => s.phase === 'gameEnd', `start=${start} gameEnd`, 90000);
        // ホストが受信した playing state 列から手番の変化列を作り、表示順の巡回通りか検証する
        const seq = [];
        for (const m of clients[0].msgs) {
          if (m.type !== 'state' || m.phase !== 'playing' || !m.currentId) continue;
          if (!seq.length || seq[seq.length - 1].cur !== m.currentId) {
            seq.push({ cur: m.currentId, alive: new Set(m.players.filter(p => p.alive).map(p => p.id)) });
          }
        }
        let progressionOk = seq.length >= 2 && seq[0].cur === expectedOrder[0];
        for (let i = 1; i < seq.length && progressionOk; i++) {
          let nxt = null;
          const idx = expectedOrder.indexOf(seq[i - 1].cur);
          for (let k = 1; k <= 4; k++) { const cand = expectedOrder[(idx + k) % 4]; if (seq[i].alive.has(cand)) { nxt = cand; break; } }
          if (nxt !== seq[i].cur) progressionOk = false;
        }
        ok(progressionOk, `start=${start}: 実際の手番進行が表示順の巡回通り (${seq.length}手番を観測)`);
        ok(end.players.every((p, i) => p.turnPos === i + 1 && p.id === expectedOrder[i]), `start=${start}: 決着時も並びと turnPos が手番順のまま`);
        stops.forEach(f => f());
        clients.forEach(c => c.close());
      }
    }

    console.log('== 透視の秘密保持 ==');
    {
      // 転生=4 / A手札=3(占師) / B手札=8(精霊) / C手札=5 / 山札: Aが4を引く
      const host = new Client('A'); const b = new Client('B'); const c = new Client('C');
      const code = await makeRoom(host, { deck: [4, 3, 8, 5, 4, 6, 7, 2], start: 0 });
      const jb = await joinRoom(b, code); await joinRoom(c, code);
      host.send({ type: 'start' });
      const sA = await host.waitState(s => s.action && s.action.kind === 'play', 'Aの手番');
      const diviner = sA.yourHand.find(x => x.rank === 3);
      ok(!!diviner && sA.yourHand.length === 2, 'Aは占師を含む2枚を持っている');
      host.send({ type: 'play', cardId: diviner.id });
      await host.waitState(s => s.action && s.action.kind === 'target', 'Aの対象選択');
      host.send({ type: 'target', playerId: jb.playerId });
      const sec = await host.waitFor(m => m.type === 'state' && m.secret && m.secret.kind === 'diviner', 'Aに透視の秘密が届く');
      ok(sec.secret.card.rank === 8, 'AだけがBの手札 (8 精霊) を見られた');
      ok(!c.rawText().includes('"rank":8'), '第三者CにはBの手札 (rank 8) が一切届いていない');
      ok(!b.msgs.some(m => m.type === 'state' && m.secret), '対象のBにも秘密モーダルは届かない');
      host.send({ type: 'ack' });
      host.close(); b.close(); c.close();
    }

    console.log('== 皇帝の公開処刑: 英雄は転生できない ==');
    {
      // 転生=3 / A手札=9(皇帝) / B手札=10(英雄) / 山札: Aが4を引き、Bが6を引く
      const host = new Client('A'); const b = new Client('B');
      const code = await makeRoom(host, { deck: [3, 9, 10, 4, 6, 2, 5], start: 0 });
      const jb = await joinRoom(b, code);
      host.send({ type: 'start' });
      const sA = await host.waitState(s => s.action && s.action.kind === 'play', 'Aの手番');
      host.send({ type: 'play', cardId: sA.yourHand.find(x => x.rank === 9).id });
      await host.waitState(s => s.action && s.action.kind === 'target', 'Aの対象選択');
      host.send({ type: 'target', playerId: jb.playerId });
      const sExec = await host.waitState(s => s.action && s.action.kind === 'execPick', '公開処刑の選択');
      ok(sExec.reveal && sExec.reveal.some(r => r.rank === 10), 'Bの2枚 (英雄含む) が全員に公開された');
      const heroOpt = sExec.action.options.find(o => o.rank === 10);
      host.send({ type: 'execPick', cardId: heroOpt.id });
      const end = await host.waitState(s => s.phase === 'gameEnd', 'B脱落で決着', 30000);
      const bState = end.players.find(p => p.id === jb.playerId);
      ok(bState.alive === false, '英雄を処刑されたBは脱落した');
      ok(end.rebirthUsed === false, '皇帝による脱落では転生札は使われていない');
      ok(end.winners && end.winners.includes(end.youId), 'Aが勝者');
      host.close(); b.close();
    }

    console.log('== 兵士の捜査で英雄を当てると転生 ==');
    {
      // 転生=7 / A手札=2(兵士) / B手札=10(英雄) / 山札: Aが5を引く
      const host = new Client('A'); const b = new Client('B');
      const code = await makeRoom(host, { deck: [7, 2, 10, 5, 3, 4], start: 0 });
      const jb = await joinRoom(b, code);
      host.send({ type: 'start' });
      const sA = await host.waitState(s => s.action && s.action.kind === 'play', 'Aの手番');
      host.send({ type: 'play', cardId: sA.yourHand.find(x => x.rank === 2).id });
      await host.waitState(s => s.action && s.action.kind === 'target', 'Aの対象選択');
      host.send({ type: 'target', playerId: jb.playerId });
      await host.waitState(s => s.action && s.action.kind === 'guess', 'Aの指名');
      host.send({ type: 'guess', rank: 10 });
      const sB = await b.waitMsgState(s => s.rebirthUsed === true && s.yourHand.length === 1 && s.yourHand[0].rank === 7, '転生が発動し手札が転生札になった', 30000);
      const bMe = sB.players.find(p => p.id === jb.playerId);
      ok(bMe.alive === true, 'Bは脱落せず生きている');
      ok(sB.yourHand.length === 1 && sB.yourHand[0].rank === 7, 'Bの手札が転生札 (7 賢者) になった');
      host.close(); b.close();
    }

    console.log('== 貴族の対決: 中身は当事者だけ / 小さい方が脱落 ==');
    {
      // 転生=4 / A手札=6(貴族) / B手札=3(占師) / C手札=1 / 山札: Aが8(精霊)を引く -> Aの残り8 vs Bの3
      const host = new Client('A'); const b = new Client('B'); const c = new Client('C');
      const code = await makeRoom(host, { deck: [4, 6, 3, 1, 8, 2, 5, 7], start: 0 });
      const jb = await joinRoom(b, code); await joinRoom(c, code);
      host.send({ type: 'start' });
      const sA = await host.waitState(s => s.action && s.action.kind === 'play', 'Aの手番');
      host.send({ type: 'play', cardId: sA.yourHand.find(x => x.rank === 6).id });
      await host.waitState(s => s.action && s.action.kind === 'target', 'Aの対象選択');
      host.send({ type: 'target', playerId: jb.playerId });
      const sec = await host.waitFor(m => m.type === 'state' && m.secret && m.secret.kind === 'noble', '当事者にだけ対決の中身が届く');
      ok(sec.secret.a.rank === 8 && sec.secret.t.rank === 3, '当事者には両方の手札 (8 vs 3) が見える');
      ok(!c.rawText().includes('"rank":8'), '第三者CにはAの残り手札 (rank 8) が届いていない');
      host.send({ type: 'ack' }); b.send({ type: 'ack' });
      const sEnd = await host.waitState(s => s.players.find(p => p.id === jb.playerId && !p.alive), '小さい方のBが脱落', 30000);
      ok(!!sEnd, '対決で小さい方 (B) が脱落した');
      host.close(); b.close(); c.close();
    }

    console.log('== 賢者の選択: 選択肢は本人だけ ==');
    {
      // 転生=5 / A手札=7(賢者) / B手札=4(乙女) / 山札: Aが2を引き、Bが1を引き、Aの賢者で3,6,8を引く
      const host = new Client('A'); const b = new Client('B');
      const code = await makeRoom(host, { deck: [5, 7, 4, 2, 1, 3, 6, 8, 9], start: 0 });
      await joinRoom(b, code);
      host.send({ type: 'start' });
      let sA = await host.waitState(s => s.action && s.action.kind === 'play', 'Aの1ターン目');
      host.send({ type: 'play', cardId: sA.yourHand.find(x => x.rank === 7).id });
      const sB = await b.waitState(s => s.action && s.action.kind === 'play', 'Bの手番', 30000);
      b.send({ type: 'play', cardId: sB.yourHand.find(x => x.rank === 4).id });
      sA = await host.waitState(s => s.action && s.action.kind === 'sagePick', 'Aの賢者の選択', 30000);
      const drawnRanks = sA.action.drawn.map(x => x.rank).sort((x, y) => x - y);
      ok(JSON.stringify(drawnRanks) === JSON.stringify([3, 6, 8]), 'Aに3枚の選択肢 (3,6,8) が届いた');
      ok(!b.rawText().includes('"drawn"'), 'Bには賢者の選択肢が一切届いていない');
      host.send({ type: 'sagePick', cardId: sA.action.drawn[0].id });
      sA = await host.waitState(s => s.action && s.action.kind === 'play' && s.yourHand.length === 2, '選択後に手札2枚で手番継続', 30000);
      ok(!!sA, '選んだ1枚が手札に加わり、そのまま出せる');
      host.close(); b.close();
    }

    console.log('== 死神の疫病: 裏向き選択で1枚捨てる ==');
    {
      // 転生=2 / A手札=5(死神) / B手札=9(皇帝) / 山札: Aが3を引き、Bが4を引く
      const host = new Client('A'); const b = new Client('B');
      const code = await makeRoom(host, { deck: [2, 5, 9, 3, 4, 6], start: 0 });
      const jb = await joinRoom(b, code);
      host.send({ type: 'start' });
      const sA = await host.waitState(s => s.action && s.action.kind === 'play', 'Aの手番');
      host.send({ type: 'play', cardId: sA.yourHand.find(x => x.rank === 5).id });
      await host.waitState(s => s.action && s.action.kind === 'target', 'Aの対象選択');
      host.send({ type: 'target', playerId: jb.playerId });
      await host.waitState(s => s.action && s.action.kind === 'blindPick', '裏向き選択', 30000);
      host.send({ type: 'blindPick', pos: 0 });
      const sB = await b.waitMsgState(s => {
        const me = s.players.find(p => p.id === jb.playerId);
        return me && me.discards.length === 1 && me.handCount === 1;
      }, 'Bが1枚捨てて手札1枚に戻る', 30000);
      const me = sB.players.find(p => p.id === jb.playerId);
      ok(me.discards[0].rank === 9 || me.discards[0].rank === 4, `Bが引いた分から1枚捨てた (捨て札: ${me.discards[0].rank})`);
      ok(me.alive, 'Bは生きている (英雄ではないため)');
      host.close(); b.close();
    }

    console.log('== 少年の革命 (2枚目): 英雄は転生できる ==');
    {
      // 転生=8 / A手札=1(少年) / B手札=10(英雄)
      // 山札: Aが4を引き1枚目を出す / Bが3(占師)を引いて出しAを透視 / Aが1(2枚目)を引いて革命 / Bが6を引く
      const host = new Client('A'); const b = new Client('B');
      const code = await makeRoom(host, { deck: [8, 1, 10, 4, 3, 1, 6, 2], start: 0 });
      const jb = await joinRoom(b, code);
      host.send({ type: 'start' });
      let sA = await host.waitState(s => s.action && s.action.kind === 'play', 'Aの1ターン目');
      host.send({ type: 'play', cardId: sA.yourHand.find(x => x.rank === 1).id });
      const sB = await b.waitState(s => s.action && s.action.kind === 'play', 'Bの手番', 30000);
      b.send({ type: 'play', cardId: sB.yourHand.find(x => x.rank === 3).id });
      await b.waitState(s => s.action && s.action.kind === 'target', 'Bの対象選択', 30000);
      b.send({ type: 'target', playerId: sA.youId });
      await b.waitFor(m => m.type === 'state' && m.secret && m.secret.kind === 'diviner', 'Bに透視結果', 30000);
      b.send({ type: 'ack' });
      sA = await host.waitState(s => s.action && s.action.kind === 'play' && s.yourHand.some(x => x.rank === 1), 'Aの2ターン目 (少年2枚目)', 30000);
      host.send({ type: 'play', cardId: sA.yourHand.find(x => x.rank === 1).id });
      await host.waitState(s => s.action && s.action.kind === 'target', '革命の対象選択', 30000);
      host.send({ type: 'target', playerId: jb.playerId });
      const sExec = await host.waitState(s => s.action && s.action.kind === 'execPick', '革命の公開処刑選択', 30000);
      ok(sExec.reveal && sExec.reveal.some(r => r.rank === 10), '革命でBの2枚 (英雄含む) が公開された');
      host.send({ type: 'execPick', cardId: sExec.action.options.find(o => o.rank === 10).id });
      const sB2 = await b.waitMsgState(s => s.rebirthUsed === true && s.yourHand.length === 1 && s.yourHand[0].rank === 8, '少年の革命では転生が発動', 30000);
      const bMe = sB2.players.find(p => p.id === jb.playerId);
      ok(bMe.alive === true && sB2.yourHand.length === 1 && sB2.yourHand[0].rank === 8, 'Bは転生札 (8 精霊) で復活した');
      host.close(); b.close();
    }

    console.log('== 再接続 ==');
    {
      const host = new Client('ホスト'); const guest = new Client('ゲスト');
      const code = await makeRoom(host);
      const j1 = await joinRoom(guest, code);
      const token = guest.joined.token;
      guest.close();
      await sleep(300);
      const guest2 = new Client('ゲスト');
      await guest2.connect();
      guest2.send({ type: 'reconnect', code, token });
      const j2 = await guest2.waitFor(m => m.type === 'joined', '再接続の joined');
      ok(j2.playerId === j1.playerId, '同じ席 (playerId) に戻れた');
      const s = await guest2.waitState(s => s.players.length === 2, '状態が復元された');
      ok(!!s, '再接続後にロビー状態が届く');
      host.close(); guest2.close();
    }

    console.log('== ブラウザ経路の再現: cardId を文字列で送っても出せる (手札クリックバグの回帰) ==');
    {
      // ブラウザは el.dataset.card で文字列のIDを送る。サーバーが数値IDと厳密比較すると一致せず出せなかった
      // 転生=3 / A手札=9(皇帝) / B手札=10(英雄) / 山札: Aが4を引き、Bが6を引く
      const host = new Client('A'); const b = new Client('B');
      const code = await makeRoom(host, { deck: [3, 9, 10, 4, 6, 2, 5], start: 0 });
      const jb = await joinRoom(b, code);
      host.send({ type: 'start' });
      const sA = await host.waitState(s => s.action && s.action.kind === 'play', 'Aの手番');
      host.send({ type: 'play', cardId: String(sA.yourHand.find(x => x.rank === 9).id) }); // 文字列で送る
      const sT = await host.waitState(s => s.action && s.action.kind === 'target', '文字列IDでも対象選択に進む', 30000);
      ok(!!sT, '文字列 cardId で play が通り、対象選択に進んだ');
      ok(!host.msgs.some(m => m.type === 'error' && m.message.includes('手札にありません')), '「手札にありません」エラーが出ていない');
      host.send({ type: 'target', playerId: jb.playerId });
      const sExec = await host.waitState(s => s.action && s.action.kind === 'execPick', '公開処刑の選択', 30000);
      const heroOpt = sExec.action.options.find(o => o.rank === 10);
      host.send({ type: 'execPick', cardId: String(heroOpt.id) }); // 文字列で送る
      const end = await host.waitState(s => s.phase === 'gameEnd', '文字列IDの execPick で決着', 30000);
      ok(end.players.find(p => p.id === jb.playerId).alive === false, '文字列 cardId で execPick も通り、Bが脱落した');
      host.close(); b.close();
    }

    console.log('== 部屋の解散 ==');
    {
      const host = new Client('ホスト'); const guest = new Client('ゲスト');
      const code = await makeRoom(host);
      const jg = await joinRoom(guest, code);
      const token = guest.joined.token;
      guest.send({ type: 'dissolve' });
      await guest.waitFor(m => m.type === 'error' && m.message.includes('ホストだけ'), '非ホストの解散はエラー');
      ok(true, 'ホスト以外は解散できない (サーバー側チェック)');
      host.send({ type: 'dissolve' });
      await host.waitFor(m => m.type === 'roomDissolved', 'ホストに解散通知');
      await guest.waitFor(m => m.type === 'roomDissolved', 'ゲストにも解散通知');
      ok(true, '解散で全員に roomDissolved が通知された');
      const late = new Client('遅れてきた人');
      await late.connect();
      late.send({ type: 'join', code, name: late.name });
      await late.waitFor(m => m.type === 'error' && m.message.includes('部屋が見つかりません'), '旧コードでは入室不可');
      ok(true, '旧ルームコードでは再入室できない');
      const rec = new Client('再接続試行');
      await rec.connect();
      rec.send({ type: 'reconnect', code, token });
      await rec.waitFor(m => m.type === 'error' && m.message.includes('部屋が見つかりません'), '旧トークンでは再接続不可');
      ok(true, '旧トークンでも再接続できない (ルーム完全削除)');
      host.close(); guest.close(); late.close(); rec.close();
    }

    console.log('== 解散はゲーム進行中はできない ==');
    {
      const host = new Client('ホスト');
      const code = await makeRoom(host);
      host.send({ type: 'addCpu' });
      await host.waitState(s => s.players.length === 2, '2人揃った');
      host.send({ type: 'start' });
      await host.waitState(s => s.phase === 'playing', 'ゲーム開始');
      host.send({ type: 'dissolve' });
      await host.waitFor(m => m.type === 'error' && m.message.includes('ロビーだけ'), '進行中の解散はエラー');
      ok(true, 'ゲーム進行中は解散できずエラーになる (中断投票と住み分け)');
      host.close();
    }

    console.log('== 試合の中断投票: 拒否→否決+クールダウン / 全員同意→ロビーへ ==');
    {
      const host = new Client('ホスト'); const guest = new Client('ゲスト');
      const code = await makeRoom(host);
      await joinRoom(guest, code);
      host.send({ type: 'addCpu' }); // CPU席は投票対象外の確認用
      await host.waitState(s => s.players.length === 3, '3席 (人間2+CPU1)');
      const stop = autoPlay(host);
      host.send({ type: 'start' });
      await host.waitState(s => s.phase === 'playing', 'ゲーム開始');
      host.send({ type: 'proposeAbort' });
      const v = await host.waitState(s => !!s.abortVote, '中断投票が始まる');
      ok(v.abortVote.voterIds.length === 2, '投票対象は接続中の人間2人だけ (CPUは対象外)');
      ok(v.abortVote.agreedIds.includes(v.youId) && v.abortVote.pendingIds.length === 1, '提案者は自動同意、残り1人が未投票');
      guest.send({ type: 'voteAbort', agree: false });
      const after = await host.waitState(s => !s.abortVote && s.phase === 'playing', '否決で試合続行');
      ok(!!after, '1人の拒否で否決され、試合は続行する');
      ok(after.abortCooldownSec >= 0, '否決後はクールダウン情報が届く');
      await sleep(800); // fast時はクールダウン500ms。切れるのを待つ
      host.send({ type: 'proposeAbort' });
      await host.waitState(s => !!s.abortVote, 'クールダウン後に再提案できる');
      guest.send({ type: 'voteAbort', agree: true });
      const lobby = await host.waitState(s => s.phase === 'lobby', '全員同意でロビーへ', 30000);
      ok(!!lobby, '全員同意で進行中のゲームを破棄してロビーに戻った');
      ok(!!(lobby.notice && lobby.notice.includes('中断')), 'ロビーにお知らせ (notice) が表示される');
      const gl = await guest.waitState(s => s.phase === 'lobby', 'ゲストもロビーへ', 30000);
      ok(!!gl, 'ゲスト側もロビーに戻った');
      stop(); host.close(); guest.close();
    }

    console.log('== 試合の中断投票: 切断者は投票対象から除外される ==');
    {
      const host = new Client('ホスト'); const g1 = new Client('ゲスト1'); const g2 = new Client('ゲスト2');
      const code = await makeRoom(host);
      const j1 = await joinRoom(g1, code);
      await joinRoom(g2, code);
      const stop = autoPlay(host);
      host.send({ type: 'start' });
      await host.waitState(s => s.phase === 'playing', 'ゲーム開始');
      host.send({ type: 'proposeAbort' });
      const v = await host.waitState(s => !!s.abortVote, '中断投票が始まる');
      ok(v.abortVote.voterIds.length === 3, '投票対象は人間3人');
      g1.close(); // 切断 → 投票対象から除外されるはず
      const v2 = await host.waitState(s => s.abortVote && !s.abortVote.voterIds.includes(j1.playerId), '切断者が投票対象から外れる', 30000);
      ok(!!v2, '切断者は投票対象から除外された');
      g2.send({ type: 'voteAbort', agree: true });
      const lobby = await host.waitState(s => s.phase === 'lobby', '残り全員同意でロビーへ', 30000);
      ok(!!lobby, '切断者を除いた全員同意で中断が成立した');
      stop(); host.close(); g2.close();
    }
  } finally {
    server.kill();
  }

  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
