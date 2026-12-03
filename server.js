'use strict';
/* ゼノ (XENO) オンライン版サーバー。
ルール/挙動はスペース版 (artifact slug: zeno-xeno) を正としてサーバー側に移植。
秘密情報 (手札・透視・対決・交換の中身・賢者の選択肢) は関係者にしか送らない。 */
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer} = require('ws');
const G = require('./lib/game');

const PORT = process.env.PORT || 3000;
const RIG_OK = process.env.ZENO_TEST_RIG === '1'; // テスト時のみ固定デッキを許可
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const wss = new WebSocketServer({ server});

const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCode() {
let code;
do { code = Array.from({ length: 4}, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');} while (rooms.has(code));
return code;
}
const uid = () => crypto.randomBytes(8).toString('hex');
const newToken = () => crypto.randomBytes(16).toString('hex');

/* 通常時の待ち時間 (ms)。スペース版のテンポ (各段階1.6〜2.4秒) に合わせる。
room.fast のときはテスト用に短縮される。 */
const T = {
cpuThink: 1600, // CPUが引いてから出すまで
cpuStage: 2100, // CPUが出したカードの提示
cpuMid: 1800, // 効果解決の途中段階 (指名・公開など)
resultHold: 2100, // 効果結果の表示保持
execReveal: 2400, // 公開処刑で2枚が公開されている時間
turnGap: 900, // ターン間の間
};
const d = (room, key) => room.fast? 15: T[key];

function makeSeat(name, isCpu) {
return {
id: uid(), name, isCpu:!!isCpu, token: isCpu? null: newToken(),
ws: null, connected:!!isCpu, isHost: false,
// ゲーム状態
alive: true, hand: [], discards: [], guarded: false, sage: false, aiKnow: {},
};
}

function addLog(room, text) {
room.log.push({ seq: room.log.length + 1, text});
if (room.log.length > 300) room.log = room.log.slice(-300);
}
function pushHistory(room, player, card, text) {
room.history.unshift({ turnNo: room.turnNo, playerId: player.id, playerName: player.name, rank: card.rank, text});
if (room.history.length > 60) room.history = room.history.slice(0, 60);
}
/* 捨て札の順番は「そのプレイヤーの中で何枚目か」というプレイヤー基準で扱う。
   サーバーは状態送信時に各プレイヤーの捨て札へ連番 n (1枚目, 2枚目, ...) を付ける。
   ゲーム全体の通し番号は付けない (以前の仕様はユーザーの意図と違ったため廃止)。 */
function pushDiscard(room, p, card) {
p.discards.push(card);
}
function setSpotlight(room, player, card, text, waiting) {
room.spotlight = { playerId: player.id, playerName: player.name, rank: card.rank, text, waiting:!!waiting};
}
function finishSpotlight(room, player, card, text, historyText) {
setSpotlight(room, player, card, text, false);
pushHistory(room, player, card, historyText || text);
}

/* ---------- 秘密情報を含まない公開状態 (viewer ごとに手札だけ差し替える) ---------- */
function publicState(room, viewer) {
const g = room.game;
const st = {
type: 'state', code: room.code, phase: room.phase,
isHost: viewer?!!viewer.isHost: false,
youId: viewer? viewer.id: null,
/* プレイヤー一覧の並び: ロビーでは席順 (入室順)。試合中・決着時は「手番順」にする。
   手番順 = ゲーム開始時の最初の手番プレイヤーを先頭に、席順に一周する並び。
   開始時に決めた順で固定し、試合中に手番が進んでも並び自体は入れ替えない。
   colorIdx は元の席番号のまま保持する。
   あわせて試合中・決着時は各プレイヤーに turnPos (手番順の位置、1始まり) を付ける。
   並びの基準がロビーの席順から手番順へ切り替わるため、位置を明示しないと
   「席では4番目なのに左では3番目」という見え方になり、ずれと誤認される。
   turnPos は並べ替えた後の位置そのものなので、表示位置と必ず一致する。 */
players: (() => {
const inGame = !!(g && (room.phase === 'playing' || room.phase === 'gameEnd'));
const list = room.players.map((p, idx) => ({
id: p.id, name: p.name, isCpu: p.isCpu, isHost: p.isHost, connected: p.connected, colorIdx: idx,
alive: p.alive, guarded: p.guarded, sage: p.sage,
handCount: p.hand.length,
discards: p.discards.map((c, i) => ({ rank: c.rank, n: i + 1 })),
knownRank: (p.alive && p.hand.length && p.hand[0].known)? p.hand[0].rank: null,
turnPos: null,
}));
let ordered = list;
if (inGame && list.length > 1) {
const start = (((g.start != null? g.start: g.current) % list.length) + list.length) % list.length;
if (start > 0) ordered = list.slice(start).concat(list.slice(0, start));
}
if (inGame) ordered.forEach((p, i) => { p.turnPos = i + 1; });
return ordered;
})(),
log: room.log, history: room.history,
spotlight: room.spotlight,
deckCount: g? g.deck.length: 0,
rebirthUsed: g? g.rebirthUsed: false,
currentId: g && room.phase === 'playing'? room.players[g.current].id: null,
turnNo: room.turnNo,
reveal: room.reveal? room.reveal.map(c => ({ rank: c.rank})): null,
winners: room.winners? room.winners.map(p => p.id): null,
endReason: room.endReason || null,
finalHands: room.phase === 'gameEnd'
? room.players.map(p => ({ playerId: p.id, ranks: p.hand.map(c => c.rank), discards: p.discards.map(c => c.rank)}))
: null,
action: null,
secret: null,
needAck: false,
yourHand: viewer? viewer.hand.map(c => ({ id: c.id, rank: c.rank})): [],
notice: room.notice || null,
abortVote: room.abortVote? {
proposerId: room.abortVote.proposerId,
proposerName: (room.players.find(p => p.id === room.abortVote.proposerId) || {}).name || '',
voterIds: room.abortVote.voterIds.slice(),
agreedIds: room.abortVote.voterIds.filter(id => room.abortVote.votes[id] === true),
pendingIds: room.abortVote.voterIds.filter(id => room.abortVote.votes[id] === undefined),
}: null,
abortCooldownSec: room.abortCooldownUntil? Math.max(0, Math.ceil((room.abortCooldownUntil - Date.now()) / 1000)): 0,
};
// 進行中の入力待ちは、本人の画面にだけ詳細を出す
const a = room.action;
if (a && viewer && a.playerId === viewer.id) {
st.action = { kind: a.kind, cardRank: a.card? a.card.rank: null, targetId: a.targetId || null, byEmperor:!!a.byEmperor};
if (a.kind === 'sagePick') st.action.drawn = a.drawn.map(c => ({ id: c.id, rank: c.rank}));
if (a.kind === 'execPick') st.action.options = room.reveal.map(c => ({ id: c.id, rank: c.rank}));
}
// 秘密モーダル (透視・対決) は当事者にだけ
if (room.secret && viewer && room.secret.forIds.includes(viewer.id)) {
st.secret = room.secret.data;
st.needAck = room.pendingAck.has(viewer.id);
}
return st;
}
function send(p, obj) { if (p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(obj));}
function broadcast(room) { if (room.dissolved) return; for (const p of room.players) if (!p.isCpu) send(p, publicState(room, p));}

/* ---------- 部屋の解散 (ホスト専用・ロビーのみ、パパヨー外部版と同仕様) ---------- */
/* 解散したらルームを完全に削除する。同じコード/再接続トークンでは二度と入れない。
   在室者全員に roomDissolved を通知し、クライアント側はセッションを消してトップへ戻る。 */
function dissolveRoom(room) {
room.dissolved = true; // 以後の broadcast / 状態送信を止める
clearTimers(room);
for (const p of room.players) {
if (!p.isCpu) send(p, { type: 'roomDissolved', message: 'ホストが部屋を解散しました。トップページに戻ります。'});
}
rooms.delete(room.code);
}

/* ---------- 試合の中断投票 (全員同意、パパヨー外部版と同仕様) ---------- */
/* 投票対象は「提案時点で接続中の人間プレイヤー」のみ。CPU席は投票対象外。
   切断した人間プレイヤーは投票から除外される。提案者本人が切断したら提案自体を取り下げる。
   1人でも拒否したら否決し、30秒間は再提案できない (クールダウン)。 */
const ABORT_COOLDOWN_MS = 30000;
function abortToLobby(room, message) {
clearTimers(room);
room.phase = 'lobby'; room.game = null; room.action = null; room.secret = null;
room.pendingAck = new Set(); room.afterAck = null;
room.reveal = null; room.spotlight = null; room.winners = null; room.endReason = null;
room.history = []; room.abortVote = null;
room.players.forEach(p => { p.alive = true; p.hand = []; p.discards = []; p.guarded = false; p.sage = false; p.aiKnow = {};});
room.notice = message;
room.log = [];
addLog(room, message);
broadcast(room);
}
function evaluateAbortVote(room) {
const v = room.abortVote;
if (!v) return;
// 残っている投票対象全員が同意したら中断成立
if (v.voterIds.length && v.voterIds.every(id => v.votes[id] === true)) {
addLog(room, '全員の同意が揃ったので試合を中断します');
abortToLobby(room, '🛑 試合は全員の同意で中断されました。進行中のゲームは破棄され、ロビーに戻りました。');
}
}
function proposeAbort(room, player) {
if (room.phase!== 'playing') throw new Error('今は中断を提案できません');
if (player.isCpu) throw new Error('CPUは提案できません');
if (room.abortVote) throw new Error('すでに中断の投票中です');
const remain = room.abortCooldownUntil? Math.ceil((room.abortCooldownUntil - Date.now()) / 1000): 0;
if (remain > 0) throw new Error(`否決直後のため、あと ${remain} 秒は再提案できません`);
const voters = room.players.filter(p =>!p.isCpu && p.connected);
room.abortVote = { proposerId: player.id, voterIds: voters.map(p => p.id), votes: { [player.id]: true}};
room.notice = null;
addLog(room, `🗳 ${player.name} が試合の中断を提案した (接続中の人間全員の同意が必要)`);
broadcast(room);
evaluateAbortVote(room); // 接続中の人間が提案者だけなら即成立
}
function voteAbort(room, player, agree) {
const v = room.abortVote;
if (!v) throw new Error('今は投票していません');
if (!v.voterIds.includes(player.id)) throw new Error('あなたは投票対象ではありません');
if (v.votes[player.id]!== undefined) throw new Error('すでに投票済みです');
if (!agree) {
room.abortVote = null;
const cdMs = room.fast? 500: ABORT_COOLDOWN_MS;
room.abortCooldownUntil = Date.now() + cdMs;
addLog(room, `🗳 ${player.name} が拒否したので中断提案は否決されました。試合を続行します (${Math.round(cdMs / 1000)}秒間は再提案できません)`);
broadcast(room);
return;
}
v.votes[player.id] = true;
addLog(room, `🗳 ${player.name} が中断に同意した`);
broadcast(room);
evaluateAbortVote(room);
}
function onPlayerDisconnected(room, player) {
const v = room.abortVote;
if (!v) return;
if (v.proposerId === player.id) {
room.abortVote = null;
addLog(room, '🗳 中断の提案者が切断したので、提案は取り下げられました');
broadcast(room);
return;
}
if (v.voterIds.includes(player.id)) {
v.voterIds = v.voterIds.filter(id => id!== player.id); // 切断者は投票から除外
delete v.votes[player.id];
addLog(room, `🗳 ${player.name} が切断したので投票対象から外れました`);
broadcast(room);
evaluateAbortVote(room);
}
}

function later(room, ms, fn) {
const t = setTimeout(() => { room.timers.delete(t); if (!room.closed) fn();}, ms);
room.timers.add(t);
return t;
}
function clearTimers(room) { for (const t of room.timers) clearTimeout(t); room.timers.clear();}

/* ---------- ゲーム進行 ---------- */
function alivePlayers(room) { return room.players.filter(p => p.alive);}
function opponentsOf(room, p) { return room.players.filter(x => x.alive && x.id!== p.id);}
function forgetAbout(room, targetId) { for (const p of room.players) if (p.aiKnow) delete p.aiKnow[targetId];}

function startGame(room, rig) {
clearTimers(room);
const n = room.players.length;
let rebirthCard, deck;
room.players.forEach(p => {
p.alive = true; p.hand = []; p.discards = []; p.guarded = false; p.sage = false; p.aiKnow = {};
});
if (rig) {
const r = G.buildRigged(rig.deck, n);
rebirthCard = r.rebirthCard; deck = r.deck;
room.players.forEach((p, i) => { p.hand = r.hands[i];});
} else {
deck = G.buildDeck();
rebirthCard = deck.pop();
room.players.forEach(p => { p.hand = [deck.pop()];});
}
const startIdx = rig && rig.start!= null? rig.start: Math.floor(Math.random() * n);
room.game = { deck, rebirthCard, rebirthUsed: false, current: startIdx, start: startIdx };
room.phase = 'playing';
room.action = null; room.secret = null; room.pendingAck = new Set(); room.afterAck = null;
room.reveal = null; room.spotlight = null; room.winners = null; room.endReason = null;
room.history = []; room.log = []; room.turnNo = 1;
addLog(room, `ゲーム開始! ${n}人で対戦。最初の手番は ${room.players[room.game.current].name} さん。`);
addLog(room, `転生札を1枚伏せて置いた。残りの山札は ${deck.length} 枚。`);
beginTurn(room);
}

function beginTurn(room) {
if (room.phase!== 'playing') return;
const g = room.game;
if (checkEnd(room)) return;
const p = room.players[g.current];
if (!p.alive) return nextPlayer(room);
// 乙女の守護は自分の番の開始時に解ける
if (p.guarded) { p.guarded = false; addLog(room, `${p.name} さんの守護が解けた。`);}
if (g.deck.length === 0) return showdown(room, '山札が尽きた');
room.reveal = null;
if (p.sage) return sageDraw(room, p);
drawCard(room, p);
afterDraw(room, p);
}

function drawCard(room, p) {
const c = room.game.deck.pop();
if (!c) return null;
c.known = false;
p.hand.push(c);
addLog(room, `${p.name} さんは山札から1枚引いた。(山札残り ${room.game.deck.length} 枚)`);
return c;
}

/* 賢者の選択: 山札から最大3枚引いて1枚選び、残りは戻してシャッフル */
function sageDraw(room, p) {
const g = room.game;
p.sage = false;
const drawn = [];
while (drawn.length < 3 && g.deck.length) drawn.push(g.deck.pop());
addLog(room, `${p.name} さんは賢者の選択で ${drawn.length} 枚引いて1枚を選び、残りを山札に戻した。`);
if (p.isCpu) {
later(room, d(room, 'cpuThink'), () => {
const chosen = G.cpuSagePick(drawn);
for (const c of drawn) if (c.id!== chosen.id) g.deck.push(c);
G.shuffle(g.deck);
chosen.known = false; p.hand.push(chosen);
afterDraw(room, p);
});
broadcast(room);
return;
}
room.action = { kind: 'sagePick', playerId: p.id, drawn};
broadcast(room);
}
function sagePick(room, p, cardId) {
cardId = Number(cardId); // ブラウザの dataset 経由では文字列で届くため数値にそろえる
const a = room.action;
if (!a || a.kind!== 'sagePick' || a.playerId!== p.id) throw new Error('今は賢者の選択中ではありません');
const chosen = a.drawn.find(c => c.id === cardId);
if (!chosen) throw new Error('そのカードは選択肢にありません');
for (const c of a.drawn) if (c.id!== cardId) room.game.deck.push(c);
G.shuffle(room.game.deck);
chosen.known = false; p.hand.push(chosen);
room.action = null;
afterDraw(room, p);
}

function afterDraw(room, p) {
if (room.phase!== 'playing') return;
if (p.isCpu) {
broadcast(room);
later(room, d(room, 'cpuThink'), () => cpuPlay(room, p));
return;
}
room.action = { kind: 'play', playerId: p.id};
broadcast(room);
}

/* カードを出す共通処理 (人間・CPU共用) */
function playCard(room, p, cardId) {
cardId = Number(cardId); // ブラウザの dataset 経由では文字列で届くため数値にそろえる (文字列のままだと厳密比較で手札と一致せず出せなかった)
const a = room.action;
if (!a || a.kind!== 'play' || a.playerId!== p.id) throw new Error('あなたの番ではありません');
const card = p.hand.find(c => c.id === cardId);
if (!card) throw new Error('そのカードは手札にありません');
if (card.rank === 10) throw new Error('英雄は自分からは出せません');
room.action = null;
doPlay(room, p, card);
}

function doPlay(room, p, card) {
const g = room.game;
p.hand = p.hand.filter(c => c.id!== card.id);
card.known = false;
pushDiscard(room, p, card);
forgetAbout(room, p.id);
const isSecondBoy = card.rank === 1 && G.boysOut(room.players) === 2; // 自分が出した分を含め2枚目
addLog(room, `${p.name} さんは ${G.cname(card.rank)} を出した。`);
setSpotlight(room, p, card, `${p.name} さんは「${G.cname(card.rank)}」を出した。`, true);
broadcast(room);

// 山札0枚では 死神/皇帝/少年の革命 は効果不発で即決着 (スペース版の特殊ルール)
if ((card.rank === 5 || card.rank === 9 || isSecondBoy) && g.deck.length === 0) {
addLog(room, `${p.name} さんは ${G.cname(card.rank)} を出したが、山札が0枚のため効果は発動せず決着に入る。`);
finishSpotlight(room, p, card, '山札が0枚のため、効果は発動せず決着に入る。', `${G.cname(card.rank)} を出したが山札0枚で効果不発`);
broadcast(room);
later(room, d(room, 'resultHold'), () => showdown(room, '山札0枚で効果不発'));
return;
}

const stageDelay = p.isCpu? d(room, 'cpuStage'): (room.fast? 15: 500);
later(room, stageDelay, () => {
if (room.phase!== 'playing') return;
// 対象不要の効果
if (card.rank === 4) {
p.guarded = true;
addLog(room, `${p.name} さんは乙女を出し、守護に入った (次の自分の番まで効果を受けない)。`);
finishSpotlight(room, p, card, `${p.name} さんは守護に入った。次の自分の番まで、他の効果を受けないよ。`, `${p.name} さんは守護に入った (次の自分の番まで効果を受けない)`);
return finishEffect(room, p);
}
if (card.rank === 7) {
p.sage = true;
addLog(room, `${p.name} さんは賢者を出した。次の自分の番で3枚から選べる。`);
finishSpotlight(room, p, card, `${p.name} さんに「賢者の選択」がついた。次の自分の番で、山札から3枚引いて1枚選べるよ。`, `${p.name} さんは次の番で3枚から1枚選べる`);
return finishEffect(room, p);
}
if (card.rank === 1 &&!isSecondBoy) {
addLog(room, `${p.name} さんは少年を出した (1枚目: 革命は起きなかった)。`);
finishSpotlight(room, p, card, '少年1枚目: 革命は起きなかった。何も起きずに次の人へ。2枚目の少年が出ると公開処刑になるよ。', '少年1枚目: 革命は起きなかった');
return finishEffect(room, p);
}
// 対象が必要な効果
if (p.isCpu) {
const mode = card.rank === 2? 'known': card.rank === 3? 'unknown': card.rank === 6? 'weakest': card.rank === 9 || isSecondBoy? 'strongest': 'any';
const t = G.pickTargetCpu(room.players, p, mode);
if (!t) return finishEffect(room, p);
resolveTarget(room, p, card, t, isSecondBoy);
} else {
room.action = { kind: 'target', playerId: p.id, card, isSecondBoy};
broadcast(room);
}
});
}

function chooseTarget(room, p, targetId) {
const a = room.action;
if (!a || a.kind!== 'target' || a.playerId!== p.id) throw new Error('今は対象を選べません');
const t = room.players.find(x => x.id === targetId);
if (!t ||!t.alive || t.id === p.id) throw new Error('その相手は選べません');
room.action = null;
resolveTarget(room, p, a.card, t, a.isSecondBoy);
}

function resolveTarget(room, actor, card, target, isSecondBoy) {
const g = room.game;
setSpotlight(room, actor, card, `対象は ${target.name} さん。効果の結果を確認してね。`, true);
broadcast(room);
const mid = actor.isCpu? d(room, 'cpuMid'): (room.fast? 15: 500);

if (card.rank === 2) { // 兵士: 捜査 (指名)
if (actor.isCpu) {
later(room, mid, () => applySoldier(room, actor, card, target, G.cpuGuess(room.players, actor, target)));
} else {
room.action = { kind: 'guess', playerId: actor.id, card, targetId: target.id};
broadcast(room);
}
return;
}
if (card.rank === 3) { // 占師: 透視
later(room, mid, () => applyDiviner(room, actor, card, target));
return;
}
if (card.rank === 6) { // 貴族: 対決
later(room, mid, () => applyNoble(room, actor, card, target));
return;
}
if (card.rank === 8) { // 精霊: 交換
later(room, mid, () => applySpirit(room, actor, card, target));
return;
}
if (card.rank === 5) { // 死神: 疫病
if (target.guarded) {
later(room, mid, () => {
addLog(room, `${target.name} さんは守護中で、疫病の効果は発動しなかった。`);
finishSpotlight(room, actor, card, `${target.name} さんは守護中。疫病の効果は発動しなかった。`, `${target.name} さんは守護中で疫病は不発`);
finishEffect(room, actor);
});
return;
}
later(room, mid, () => {
drawCard(room, target);
addLog(room, `${actor.name} さんの疫病: ${target.name} さんは1枚引き、2枚をシャッフルした。`);
const order = G.shuffle([0, 1]); // 裏向きの提示順 -> 手札インデックス
broadcast(room);
if (actor.isCpu) {
later(room, d(room, 'cpuMid'), () => applyBlindPick(room, actor, card, target, order[Math.floor(Math.random() * 2)]));
} else {
room.action = { kind: 'blindPick', playerId: actor.id, card, targetId: target.id, order};
broadcast(room);
}
});
return;
}
if (card.rank === 9 || isSecondBoy) { // 皇帝: 公開処刑 / 少年の革命
const byEmperor = card.rank === 9;
if (target.guarded) {
later(room, mid, () => {
addLog(room, `${target.name} さんは守護中で、効果は発動しなかった。`);
finishSpotlight(room, actor, card, `${target.name} さんは守護中。効果は発動しなかった。`, `${target.name} さんは守護中で効果は不発`);
finishEffect(room, actor);
});
return;
}
later(room, mid, () => {
drawCard(room, target);
for (const c of target.hand) c.known = true; // 2枚とも公開
room.reveal = target.hand.slice();
addLog(room, `${actor.name} さんの${byEmperor? '公開処刑': '革命 (公開処刑)'}: ${target.name} さんは1枚引き、2枚を公開した。`);
setSpotlight(room, actor, card, `対象は ${target.name} さん。引いた2枚が場に公開されたよ。このあと1枚が捨てられる…`, true);
broadcast(room);
if (actor.isCpu) {
later(room, d(room, 'execReveal'), () => {
const victim = G.cpuExecPick(target.hand);
applyExecPick(room, actor, card, target, victim, byEmperor);
});
} else {
room.action = { kind: 'execPick', playerId: actor.id, card, targetId: target.id, byEmperor};
broadcast(room);
}
});
return;
}
}

/* ---------- 効果の適用 ---------- */
function eliminate(room, p, reasonText) {
const lost = p.hand.slice();
p.hand = [];
for (const c of lost) { c.known = false; pushDiscard(room, p, c);}
p.alive = false; p.guarded = false; p.sage = false;
forgetAbout(room, p.id);
addLog(room, `${p.name} さんが脱落… 手札は ${lost.map(c => G.cname(c.rank)).join('・')} だった。(${reasonText})`);
}
function rebirth(room, p, viaText) {
const lost = p.hand.slice();
p.hand = [];
for (const c of lost) { c.known = false; pushDiscard(room, p, c);}
room.game.rebirthUsed = true;
const rc = room.game.rebirthCard; rc.known = false;
p.hand = [rc];
forgetAbout(room, p.id);
addLog(room, `${p.name} さんの英雄が倒れたが…転生! 転生札を手札にして復活した。(${viaText})`);
}
function heroDiscarded(room, p, byEmperor, viaText) {
if (byEmperor) eliminate(room, p, viaText);
else if (!room.game.rebirthUsed) rebirth(room, p, viaText);
else eliminate(room, p, viaText);
}
/* 2枚の手札から1枚を捨てさせる (死神/処刑)。英雄なら転生判定 */
function discardFromTwo(room, target, card, byEmperor, viaText) {
if (card.rank === 10) {
// heroDiscarded は手札全部を捨て札にするので、対象カードを手札に戻した状態で呼ぶ
heroDiscarded(room, target, byEmperor, viaText);
return { hero: true};
}
target.hand = target.hand.filter(c => c.id!== card.id);
card.known = false;
pushDiscard(room, target, card);
forgetAbout(room, target.id);
addLog(room, `${target.name} さんは ${G.cname(card.rank)} を捨てた。残りの手札は伏せられたまま。`);
return { hero: false};
}

function applySoldier(room, actor, card, target, guess) {
if (room.phase!== 'playing') return;
if (target.guarded) {
addLog(room, `${target.name} さんは守護中で、捜査の効果は発動しなかった。`);
finishSpotlight(room, actor, card, `対象は ${target.name} さん、指名は「${G.cname(guess)}」。${target.name} さんは守護中で、捜査は発動しなかった。`, `${target.name} さんは守護中で捜査は不発`);
return finishEffect(room, actor);
}
addLog(room, `${actor.name} さんの捜査: ${target.name} さんの手札は「${G.cname(guess)}」と指名。`);
const t = target.hand[0];
if (t && t.rank === guess) {
if (t.rank === 10) {
heroDiscarded(room, target, false, '兵士の捜査');
finishSpotlight(room, actor, card, `捜査が命中! 指名は「${G.cname(guess)}」。英雄だったため、${target.name} さんは転生して復活した。`, `捜査で「${G.cname(guess)}」を当て、${target.name} さんは転生した`);
} else {
eliminate(room, target, '兵士の捜査で当てられた');
finishSpotlight(room, actor, card, `捜査が命中! 指名は「${G.cname(guess)}」。${target.name} さんが脱落した。`, `捜査で「${G.cname(guess)}」を当て ${target.name} さんが脱落`);
}
} else {
addLog(room, '…外れだった。');
finishSpotlight(room, actor, card, `捜査は外れ。指名は「${G.cname(guess)}」だった。${target.name} さんは無事だよ。手札の中身は公開されない。`, `捜査で「${G.cname(guess)}」と指名したが外れた`);
}
finishEffect(room, actor);
}
function guessCard(room, p, rank) {
const a = room.action;
if (!a || a.kind!== 'guess' || a.playerId!== p.id) throw new Error('今は指名できません');
if (!G.RANKS.includes(rank) || rank === 2) throw new Error('兵士自身は指名できません');
const target = room.players.find(x => x.id === a.targetId);
room.action = null;
applySoldier(room, p, a.card, target, rank);
}

function applyDiviner(room, actor, card, target) {
if (room.phase!== 'playing') return;
if (target.guarded) {
addLog(room, `${target.name} さんは守護中で、透視の効果は発動しなかった。`);
finishSpotlight(room, actor, card, `${target.name} さんは守護中。透視の効果は発動しなかった。`, `${target.name} さんは守護中で透視は不発`);
return finishEffect(room, actor);
}
addLog(room, `${actor.name} さんは ${target.name} さんの手札を透視した。`);
if (actor.isCpu) actor.aiKnow[target.id] = target.hand[0].rank;
finishSpotlight(room, actor, card, `${actor.name} さんは ${target.name} さんの手札を透視した。中身は ${actor.name} さんだけに表示されるよ (公開情報には出ない)。`, `${actor.name} さんは ${target.name} さんの手札を透視した (中身は非公開)`);
if (actor.isCpu) return finishEffect(room, actor);
// 人間の占師には秘密モーダルを出し、確認するまで次へ進まない (スペース版と同じ)
room.secret = { forIds: [actor.id], data: { kind: 'diviner', targetName: target.name, card: { rank: target.hand[0].rank}}};
room.pendingAck = new Set([actor.id]);
room.afterAck = () => finishEffect(room, actor);
broadcast(room);
}

function applyNoble(room, actor, card, target) {
if (room.phase!== 'playing') return;
const a = actor.hand[0], t = target.hand[0];
if (target.guarded) {
addLog(room, `${target.name} さんは守護中で、対決の効果は発動しなかった。`);
finishSpotlight(room, actor, card, `${target.name} さんは守護中。対決の効果は発動しなかった。`, `${target.name} さんは守護中で対決は不発`);
return finishEffect(room, actor);
}
addLog(room, `${actor.name} さんと ${target.name} さんが対決!`);
if (actor.isCpu) actor.aiKnow[target.id] = t.rank;
if (target.isCpu) target.aiKnow[actor.id] = a.rank;
let resultText, historyText;
if (a.rank > t.rank) { eliminate(room, target, '貴族の対決に敗れた'); resultText = `対決の結果: ${target.name} さんが脱落した。手札の中身は当事者だけに表示されるよ。`; historyText = `対決で ${target.name} さんが脱落`;}
else if (t.rank > a.rank) { eliminate(room, actor, '貴族の対決に敗れた'); resultText = `対決の結果: ${actor.name} さんが脱落した。手札の中身は当事者だけに表示されるよ。`; historyText = `対決で ${actor.name} さんが脱落`;}
else { eliminate(room, target, '貴族の対決で相打ち'); eliminate(room, actor, '貴族の対決で相打ち'); resultText = `対決は相打ち! ${actor.name} さんと ${target.name} さんの両方が脱落した。`; historyText = '対決は相打ちで両方脱落';}
finishSpotlight(room, actor, card, resultText, historyText);
// 当事者の人間にだけ両方の手札を見せ、確認するまで次へ進まない
const humans = [actor, target].filter(x =>!x.isCpu);
if (!humans.length) return finishEffect(room, actor);
room.secret = {
forIds: humans.map(x => x.id),
data: { kind: 'noble', actorName: actor.name, targetName: target.name, a: { rank: a.rank}, t: { rank: t.rank}},
};
room.pendingAck = new Set(humans.map(x => x.id));
room.afterAck = () => finishEffect(room, actor);
broadcast(room);
}

function applySpirit(room, actor, card, target) {
if (room.phase!== 'playing') return;
if (target.guarded) {
addLog(room, `${target.name} さんは守護中で、交換の効果は発動しなかった。`);
finishSpotlight(room, actor, card, `${target.name} さんは守護中。交換の効果は発動しなかった。`, `${target.name} さんは守護中で交換は不発`);
return finishEffect(room, actor);
}
const tmp = actor.hand; actor.hand = target.hand; target.hand = tmp;
forgetAbout(room, actor.id); forgetAbout(room, target.id);
addLog(room, `${actor.name} さんは ${target.name} さんと手札を交換した。`);
finishSpotlight(room, actor, card, `${actor.name} さんと ${target.name} さんが手札を交換した。交換した中身は公開されないよ。`, `${actor.name} さんと ${target.name} さんが手札を交換した`);
finishEffect(room, actor);
}

function applyBlindPick(room, actor, card, target, handIdx) {
if (room.phase!== 'playing') return;
const victim = target.hand[handIdx];
const res = discardFromTwo(room, target, victim, false, '死神の疫病');
if (res.hero) {
const reborn = target.alive;
finishSpotlight(room, actor, card, reborn? `裏向きで選ばれたのは英雄だった! ${target.name} さんは転生して復活した。`: `裏向きで選ばれたのは英雄だった。${target.name} さんが脱落した。`, `疫病で英雄が捨てられ ${target.name} さんは${reborn? '転生した': '脱落した'}`);
} else {
finishSpotlight(room, actor, card, `${target.name} さんは ${G.cname(victim.rank)} を捨てた。残りの手札は伏せられたまま。捨て札は公開情報だよ。`, `疫病で ${target.name} さんは ${G.cname(victim.rank)} を捨てた`);
}
finishEffect(room, actor);
}
function blindPick(room, p, pos) {
const a = room.action;
if (!a || a.kind!== 'blindPick' || a.playerId!== p.id) throw new Error('今は選べません');
if (pos!== 0 && pos!== 1) throw new Error('裏向きのカードを1枚選んでください');
const target = room.players.find(x => x.id === a.targetId);
room.action = null;
applyBlindPick(room, p, a.card, target, a.order[pos]);
}

function applyExecPick(room, actor, card, target, victim, byEmperor) {
if (room.phase!== 'playing') return;
room.reveal = null;
discardFromTwo(room, target, victim, byEmperor, byEmperor? '皇帝の公開処刑': '少年の革命');
if (victim.rank === 10) {
const reborn = target.alive;
finishSpotlight(room, actor, card, reborn? `公開された英雄が捨てられた! ${target.name} さんは転生して復活した。`: `公開された英雄が捨てられた。${target.name} さんが脱落した${byEmperor? ' (皇帝では転生できない)': ''}。`, `${byEmperor? '公開処刑': '革命'}で英雄が捨てられ ${target.name} さんは${reborn? '転生した': '脱落した'}`);
} else {
finishSpotlight(room, actor, card, `${target.name} さんは公開されていた ${G.cname(victim.rank)} を捨てた。${byEmperor? '皇帝の公開処刑': '少年の革命'}の結果だよ。`, `${byEmperor? '公開処刑': '革命'}で ${target.name} さんは ${G.cname(victim.rank)} を捨てた`);
}
finishEffect(room, actor);
}
function execPick(room, p, cardId) {
cardId = Number(cardId); // ブラウザの dataset 経由では文字列で届くため数値にそろえる
const a = room.action;
if (!a || a.kind!== 'execPick' || a.playerId!== p.id) throw new Error('今は選べません');
const target = room.players.find(x => x.id === a.targetId);
const victim = target.hand.find(c => c.id === cardId);
if (!victim) throw new Error('そのカードは公開されていません');
room.action = null;
applyExecPick(room, p, a.card, target, victim, a.byEmperor);
}

function ackSecret(room, p) {
if (!room.pendingAck.has(p.id)) return;
room.pendingAck.delete(p.id);
if (room.pendingAck.size === 0 && room.afterAck) {
const fn = room.afterAck;
room.afterAck = null; room.secret = null;
fn();
} else broadcast(room);
}

/* 効果の結果を表示し続けてから次のターンへ */
function finishEffect(room, actor) {
broadcast(room);
const hold = actor && actor.isCpu? d(room, 'resultHold'): (room.fast? 20: 700);
later(room, hold, () => endTurn(room));
}
function endTurn(room) {
if (room.phase!== 'playing') return;
if (checkEnd(room)) return;
room.turnNo++;
nextPlayer(room);
}
function nextPlayer(room) {
const g = room.game;
let n = g.current;
do { n = (n + 1) % room.players.length;} while (!room.players[n].alive);
g.current = n;
later(room, room.fast? 10: T.turnGap, () => beginTurn(room));
broadcast(room);
}
function checkEnd(room) {
const alive = alivePlayers(room);
if (alive.length === 1) { gameOver(room, [alive[0]], `${alive[0].name} さんが最後まで生き残った!`); return true;}
if (alive.length === 0) { gameOver(room, [], '全員脱落…勝者なしの引き分け'); return true;}
return false;
}
function showdown(room, reason) {
if (room.phase!== 'playing') return;
const alive = alivePlayers(room);
let best = -1;
for (const p of alive) if (p.hand.length && p.hand[0].rank > best) best = p.hand[0].rank;
const winners = alive.filter(p => p.hand.length && p.hand[0].rank === best);
gameOver(room, winners, `${reason}。手札勝負で ${winners.length > 1? '同点・共同勝利': `一番大きい数字は ${best}`}`);
}
function gameOver(room, winners, reason) {
clearTimers(room);
room.phase = 'gameEnd';
room.action = null; room.secret = null; room.pendingAck = new Set(); room.afterAck = null; room.reveal = null;
room.winners = winners; room.endReason = reason;
addLog(room, reason);
if (winners.length) addLog(room, `勝者: ${winners.map(w => w.name).join('、')}`);
broadcast(room);
}

/* ---------- CPUの手番 ---------- */
function cpuPlay(room, cpu) {
if (room.phase!== 'playing' ||!cpu.alive ||!cpu.isCpu) return;
const card = G.cpuDecide(room.players, room.game.deck, cpu);
if (!card) return;
doPlay(room, cpu, card);
}

/* ---------- WebSocket ---------- */
function getRoom(code) { const r = rooms.get((code || '').toUpperCase()); if (!r) throw new Error('部屋が見つかりません'); return r;}

wss.on('connection', (ws) => {
let me = null, myRoom = null;
ws.on('message', (raw) => {
let m; try { m = JSON.parse(raw);} catch { return;}
try {
// 解散済みルームにぶら下がったままの接続は、在室扱いを解除してから処理する
if (myRoom && myRoom.dissolved &&!['create', 'join', 'reconnect'].includes(m.type)) {
me = null; myRoom = null;
throw new Error('部屋は解散されました');
}
switch (m.type) {
case 'create': {
const room = {
code: newCode(), players: [], phase: 'lobby', fast:!!m.fast,
log: [], history: [], turnNo: 1, game: null, action: null,
secret: null, pendingAck: new Set(), afterAck: null,
reveal: null, spotlight: null, winners: null, endReason: null,
timers: new Set(), closed: false, dissolved: false,
abortVote: null, abortCooldownUntil: 0, notice: null,
rig: RIG_OK && Array.isArray(m.riggedDeck)? { deck: m.riggedDeck.map(Number), start: m.riggedStart!= null? Number(m.riggedStart): null}: null,
};
me = makeSeat(String(m.name || 'プレイヤー').slice(0, 16), false);
me.isHost = true; me.ws = ws; me.connected = true;
room.players.push(me); rooms.set(room.code, room); myRoom = room;
send(me, { type: 'joined', code: room.code, token: me.token, playerId: me.id});
broadcast(room); break;
}
case 'join': {
const room = getRoom(m.code);
if (room.phase!== 'lobby') throw new Error('ゲームが始まっています');
if (room.players.length >= 4) throw new Error('満席です (4人まで)');
me = makeSeat(String(m.name || 'プレイヤー').slice(0, 16), false);
me.ws = ws; me.connected = true;
room.players.push(me); myRoom = room;
send(me, { type: 'joined', code: room.code, token: me.token, playerId: me.id});
broadcast(room); break;
}
case 'reconnect': {
const room = getRoom(m.code);
const p = room.players.find(x => x.token && x.token === m.token);
if (!p) throw new Error('再接続できませんでした');
me = p; myRoom = room; p.ws = ws; p.connected = true;
send(me, { type: 'joined', code: room.code, token: me.token, playerId: me.id});
broadcast(room); break;
}
case 'addCpu': {
if (!me ||!myRoom ||!me.isHost || myRoom.phase!== 'lobby') throw new Error('ホストだけがロビーで追加できます');
if (myRoom.players.length >= 4) throw new Error('満席です (4人まで)');
const cpu = makeSeat(`CPU${myRoom.players.filter(p => p.isCpu).length + 1}`, true);
myRoom.players.push(cpu); broadcast(myRoom); break;
}
case 'removeCpu': {
if (!me ||!myRoom ||!me.isHost || myRoom.phase!== 'lobby') throw new Error('ホストだけがロビーで削除できます');
myRoom.players = myRoom.players.filter(p => p.id!== m.playerId ||!p.isCpu);
broadcast(myRoom); break;
}
case 'rename': {
if (!me ||!myRoom || myRoom.phase!== 'lobby') throw new Error('名前を変えられるのはロビーだけです');
me.name = String(m.name || me.name).slice(0, 16);
broadcast(myRoom); break;
}
case 'start': {
if (!me ||!myRoom ||!me.isHost) throw new Error('ホストだけが開始できます');
if (myRoom.phase!== 'lobby' && myRoom.phase!== 'gameEnd') throw new Error('今は開始できません');
if (myRoom.players.length < 2) throw new Error('2人以上必要です (CPUを追加してください)');
myRoom.abortVote = null; myRoom.abortCooldownUntil = 0; myRoom.notice = null;
startGame(myRoom, myRoom.rig); break;
}
case 'play': if (!me ||!myRoom) throw new Error('部屋に入っていません'); playCard(myRoom, me, m.cardId); break;
case 'target': if (!me ||!myRoom) throw new Error('部屋に入っていません'); chooseTarget(myRoom, me, m.playerId); break;
case 'guess': if (!me ||!myRoom) throw new Error('部屋に入っていません'); guessCard(myRoom, me, Number(m.rank)); break;
case 'sagePick': if (!me ||!myRoom) throw new Error('部屋に入っていません'); sagePick(myRoom, me, m.cardId); break;
case 'blindPick': if (!me ||!myRoom) throw new Error('部屋に入っていません'); blindPick(myRoom, me, Number(m.pos)); break;
case 'execPick': if (!me ||!myRoom) throw new Error('部屋に入っていません'); execPick(myRoom, me, m.cardId); break;
case 'ack': if (!me ||!myRoom) throw new Error('部屋に入っていません'); ackSecret(myRoom, me); break;
case 'proposeAbort': {
if (!me ||!myRoom) throw new Error('部屋に入っていません');
proposeAbort(myRoom, me); break;
}
case 'voteAbort': {
if (!me ||!myRoom) throw new Error('部屋に入っていません');
voteAbort(myRoom, me,!!m.agree); break;
}
case 'dissolve': {
if (!me ||!myRoom ||!me.isHost) throw new Error('ホストだけが部屋を解散できます');
if (myRoom.phase!== 'lobby') throw new Error('解散できるのはロビーだけです (ゲーム中は中断投票を使ってください)');
dissolveRoom(myRoom);
me = null; myRoom = null; // ホスト自身の接続も在室扱いを解除 (通知は全員に送信済み)
break;
}
case 'backToLobby': {
if (!me ||!myRoom ||!me.isHost) throw new Error('ホストだけが戻せます');
clearTimers(myRoom);
myRoom.phase = 'lobby'; myRoom.game = null; myRoom.action = null; myRoom.secret = null;
myRoom.pendingAck = new Set(); myRoom.afterAck = null; myRoom.abortVote = null; myRoom.notice = null;
myRoom.reveal = null; myRoom.spotlight = null; myRoom.winners = null; myRoom.endReason = null;
myRoom.log = []; myRoom.history = [];
myRoom.players.forEach(p => { p.alive = true; p.hand = []; p.discards = []; p.guarded = false; p.sage = false;});
broadcast(myRoom); break;
}
}
} catch (e) { ws.send(JSON.stringify({ type: 'error', message: e.message, reqType: (m && m.type) || null}));}
});
ws.on('close', () => {
if (me) { me.connected = false; me.ws = null; if (myRoom &&!myRoom.dissolved) { onPlayerDisconnected(myRoom, me); broadcast(myRoom);}}
});
});

server.listen(PORT, () => console.log(`Zeno online server listening on ${PORT}`));
