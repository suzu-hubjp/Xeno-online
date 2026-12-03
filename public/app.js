'use strict';
/* ゼノ (XENO) オンライン クライアント。
状態はすべてサーバーから届く state で描画する。手札など秘密情報は自分の分しか届かない。 */
const CARDS = {
1: { name: '少年', effect: '革命', count: 2, desc: '1枚目は何も起きない。2枚目が出たら皇帝と同じ公開処刑（ただし英雄は転生できる）', short: '2枚目が出たら公開処刑 (英雄は転生できる)'},
2: { name: '兵士', effect: '捜査', count: 2, desc: '相手1人とカードの種類を指名し、当たれば相手は脱落。英雄を当てた場合は転生する', short: '指名が当たれば相手は脱落'},
3: { name: '占師', effect: '透視', count: 2, desc: '相手1人の手札を自分だけが見る', short: '相手の手札を自分だけが見る'},
4: { name: '乙女', effect: '守護', count: 2, desc: '次の自分の番まで、他プレイヤーの効果を受けない', short: '次の自分の番まで効果を受けない'},
5: { name: '死神', effect: '疫病', count: 2, desc: '相手に1枚引かせ、2枚を混ぜて裏向きで1枚選んで捨てさせる。英雄が捨てられたら転生', short: '相手に1枚引かせ、裏向きで1枚捨てさせる'},
6: { name: '貴族', effect: '対決', count: 2, desc: '相手と手札を見せ合い、小さい方が脱落。同点は両方脱落', short: '手札を見せ合い、小さい方が脱落'},
7: { name: '賢者', effect: '選択', count: 2, desc: '次の自分の番、山札から3枚引いて1枚選び、残りを戻してシャッフル', short: '次の自分の番で3枚引いて1枚選ぶ'},
8: { name: '精霊', effect: '交換', count: 2, desc: '相手1人と手札を交換する', short: '相手1人と手札を交換する'},
9: { name: '皇帝', effect: '公開処刑', count: 1, desc: '相手に1枚引かせ、2枚を公開して1枚選んで捨てさせる。英雄は転生できず脱落', short: '2枚を公開して1枚捨てさせる (英雄は転生できない)'},
10: { name: '英雄', effect: '潜伏・転生', count: 1, desc: '自分からは出せない。兵士・少年・死神で捨てさせられたら転生札で復活、皇帝では脱落', short: '自分からは出せない。捨てさせられたら転生 (皇帝だけ不可)'},
};
const RANKS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const cname = r => `${r} ${CARDS[r].name}`;
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const $ = id => document.getElementById(id);

let ws = null, S = null, myId = null, session = null;
let selectedCardId = null, secretShownFor = null;
let reconnectAttempt = null; // このソケットで試行した再接続の {code, token} (失敗時の切り分け用)
let joinedThisPage = false; // このページを開いてから一度でも入室に成功したか (自動再接続の失敗を無言にするかの判定用)

try { session = JSON.parse(localStorage.getItem('zeno-session') || 'null');} catch { session = null;}

function connect() {
const proto = location.protocol === 'https:'? 'wss': 'ws';
ws = new WebSocket(`${proto}://${location.host}`);
ws.onopen = () => {
if (session && session.code && session.token) {
reconnectAttempt = { code: session.code, token: session.token};
ws.send(JSON.stringify({ type: 'reconnect', code: session.code, token: session.token}));
}
};
ws.onmessage = ev => {
const m = JSON.parse(ev.data);
if (m.type === 'joined') {
joinedThisPage = true;
myId = m.playerId;
session = { code: m.code, token: m.token};
localStorage.setItem('zeno-session', JSON.stringify(session));
reconnectAttempt = null;
clearErrors(); // 入室できたら過去のエラー表示は消す
return;
}
if (m.type === 'roomDissolved') {
// 部屋が解散された: 保存済みセッションを消してトップページに戻る (自動で古い部屋に戻らない)
session = null;
localStorage.removeItem('zeno-session');
S = null; myId = null; selectedCardId = null;
$('roomInfo').classList.add('hidden');
clearAbortHeader();
show('screen-home');
resetDissolveUi();
showError(m.message || 'ホストが部屋を解散しました');
return;
}
if (m.type === 'error') {
if (m.reqType === 'reconnect') {
/* 再接続の失敗は「いま入っている部屋」と無関係な場合がある (解散済みの古いセッション、
   サーバー再起動前のセッション、別タブが上書きしたセッション等)。
   試行したのが今の部屋/今のセッションと違うものなら、表示もセッション破棄もしない。
   (以前はここで無条件に表示していたため、試合中ずっと「部屋が見つかりませんでした」が残った) */
const attempted = reconnectAttempt; reconnectAttempt = null;
const aboutOtherRoom = attempted && S && attempted.code!== S.code;
const aboutStaleSession = attempted && session && (attempted.code!== session.code || attempted.token!== session.token);
if (aboutOtherRoom || aboutStaleSession) return;
if (!joinedThisPage) {
/* ページを開いた直後の自動再接続の失敗: ユーザーは何も操作していないので、
   赤字エラーは出さず、黙って古いセッションを破棄して通常のトップ画面を表示する。
   (以前はここでトップにも「部屋が見つかりませんでした」が出続けていた)
   手動でコードを入力して参加に失敗した場合は reqType が 'join' になるので、ここには来ず従来通りエラー表示される。 */
console.warn(`[zeno] 自動再接続に失敗したため保存済みセッションを破棄しました: ${m.message}`);
session = null; localStorage.removeItem('zeno-session');
S = null; myId = null; selectedCardId = null;
$('roomInfo').classList.add('hidden');
show('screen-home');
clearErrors();
return;
}
// 自分の部屋が本当に無い (解散・サーバー再起動など): セッションを破棄してトップで知らせる
session = null; localStorage.removeItem('zeno-session');
S = null; myId = null; selectedCardId = null;
$('roomInfo').classList.add('hidden');
show('screen-home');
showError(m.message);
return;
}
showError(m.message); return;
}
if (m.type === 'state') { handleState(m);}
};
ws.onclose = () => { $('connState').textContent = '(切断 — 再接続中…)'; setTimeout(connect, 1500);};
}
function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));}
function clearErrors() {
for (const id of ['homeError', 'lobbyError', 'gameError']) {
const el = $(id); if (el) el.textContent = '';
}
}
function showError(msg) {
// 表示中の画面のエラー欄に出す (ゲーム画面でも見えるように gameError を含む)
for (const id of ['homeError', 'lobbyError', 'gameError']) {
const el = $(id); if (!el) continue;
const scr = el.closest('section, main');
el.textContent = (scr && scr.classList.contains('hidden'))? '': msg;
}
}

/* ---------- カード描画 ---------- */
/* カード面には効果テキストを書かない (数字+名前+イラスト中心)。
   効果は右パネルの効果一覧と、選択時の効果詳細ボックスで確認する。
   ホバー時の title には効果の1行要約を出す (操作の邪魔にならない形)。 */
function cardHtml(rank, opts = {}) {
const c = CARDS[rank];
const art = (typeof cardArtSvg === 'function')? cardArtSvg(rank): '';
return `<div class="gcard ${opts.big? 'big': ''} ${opts.mini? 'mini': ''} ${opts.pick? 'pickable': ''} ${opts.sel? 'sel': ''} ${opts.cant? 'cant': ''}" ${opts.cardId!= null? `data-card="${opts.cardId}"`: ''} title="${esc(cname(rank))} (${esc(c.effect)}): ${esc(c.short)}">
<div class="cardhead"><span class="num" style="color:var(--r${rank})">${rank}</span><span class="nm">${esc(c.name)}</span></div>
<div class="art">${art}</div>
</div>`;
}
/* 効果一覧・効果詳細用の小アイコン */
function artIcon(rank) {
const art = (typeof cardArtSvg === 'function')? cardArtSvg(rank): '';
return `<span class="efficon">${art}</span>`;
}
function backHtml() { return '<div class="gcard back"><span class="x">?</span></div>';}

/* ---------- アニメーション (座標移動ゴースト + 公開フリップ) ----------
   パパヨー外部版と同じ FLIP風ゴースト方式: ゴーストは #fxLayer 上の使い捨て要素で、
   実DOMのカードとは分離して管理する。再描画で実カードが作り直されてもゴーストだけが飛んで消える。
   他人の手札の移動は必ず裏面ゴーストで表現し、中身は一切使わない (出したカードは公開情報なので表向き)。
   サーバー側の進行タイミングには一切触れず、表示側の演出としてだけ実装する。
   フリップ (めくる演出) の対象は「全員に公開される情報」だけ:
   公開処刑/革命で場に公開される2枚 (reveal) と、全員に見える捨て札として場に出るカード。
   透視・対決・交換の中身など当事者だけの秘密情報はフリップ対象にしない (従来通り秘密モーダル等)。 */
const FX_REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
let prevFxState = null;   // 直前の state の要約 (アニメーション発火判定用)
let fxPlan = { draws: [], play: null, revealFlip: false, slotFlips: new Set() };
let fxLockUntil = 0;      // ゴースト飛行中は手札の二重操作を受け付けない
let fxRevealKey = '', fxRevealFlipUntil = 0; // 公開フリップの保持 (連続する状態更新で消えないように)
const fxSlotFlipMap = new Map();             // 場札フリップの保持 (プレイヤーごと)
const fxLocked = () => Date.now() < fxLockUntil;

function snapshotFx(st) {
if (!st || !st.players) return null;
return {
phase: st.phase,
players: st.players.map(p => {
const last = p.discards && p.discards.length? p.discards[p.discards.length - 1]: null;
return { id: p.id, handCount: p.handCount, discCount: p.discards? p.discards.length: 0, lastRank: last? last.rank: null, lastN: last? last.n: null};
}),
spotBase: st.spotlight? `${st.turnNo}|${st.spotlight.playerId}|${st.spotlight.rank}`: '',
revealKey: st.reveal? st.reveal.map(c => c.rank).join(','): '',
yourHandIds: (st.yourHand || []).map(c => c.id),
};
}
/* 前後の state を比べて、今回の描画で発火させる演出を計画する (描画前に呼ぶ) */
function planFx(prev, next) {
const plan = { draws: [], play: null, revealFlip: false, slotFlips: new Set() };
if (!prev || !next || next.phase!== 'playing' && next.phase!== 'gameEnd') return plan;
const prevById = new Map((prev.players || []).map(p => [p.id, p]));
// 引く: 手札枚数が増えたプレイヤー (通常ドロー / 賢者の選択 / 死神・皇帝で対象が引く / 開始時の配布)
if (next.phase === 'playing') {
for (const p of next.players) {
const pp = prevById.get(p.id);
if (pp && p.handCount > pp.handCount) plan.draws.push({ playerId: p.id, count: p.handCount - pp.handCount});
}
}
// 出す: スポットライトが「解決待ち」で新しく切り替わったら、そのプレイヤーのプレイ
if (next.spotlight && next.spotlight.waiting) {
const base = `${next.turnNo}|${next.spotlight.playerId}|${next.spotlight.rank}`;
if (base!== prev.spotBase) {
const playedId = prev.yourHandIds.find(id => !(next.yourHand || []).some(c => c.id === id));
plan.play = { playerId: next.spotlight.playerId, rank: next.spotlight.rank, cardId: playedId!= null? playedId: null};
}
}
// 公開フリップ: reveal (公開処刑/革命で公開される2枚) が新しく現れた/変わった。
// サーバーは reveal 設定直後に「対象選択つき」の状態をもう1回送るため、
// フリップ表示が一瞬で上書きされないよう、同じ reveal の間は 700ms 保持する (fxRevealFlipUntil)。
const nextRevealKey = next.reveal && next.reveal.length? next.reveal.map(c => c.rank).join(','): '';
if (nextRevealKey && nextRevealKey!== fxRevealKey) { fxRevealKey = nextRevealKey; fxRevealFlipUntil = Date.now() + 700; }
if (!nextRevealKey) fxRevealKey = '';
plan.revealFlip = !!nextRevealKey && fxRevealKey === nextRevealKey && Date.now() < fxRevealFlipUntil;
// 場札フリップ: 自分のプレイ以外で、その人の最新の捨て札が新しく場に出た (捜査で当たって公開・死神で捨てさせられた等)。
// こちらも連続する状態更新で消えないよう、同じ捨て札の間は 700ms 保持する。
for (const p of next.players) {
const pp = prevById.get(p.id);
if (!pp) continue;
const last = p.discards && p.discards.length? p.discards[p.discards.length - 1]: null;
if (!last) continue;
const dkey = `${p.discards.length}:${last.rank}:${last.n}`;
const changed = pp.discCount!== p.discards.length || pp.lastRank!== last.rank || pp.lastN!== last.n;
if (changed && !(plan.play && plan.play.playerId === p.id)) fxSlotFlipMap.set(p.id, { key: dkey, until: Date.now() + 700 });
const ent = fxSlotFlipMap.get(p.id);
if (ent && ent.key === dkey && Date.now() < ent.until && !(plan.play && plan.play.playerId === p.id)) plan.slotFlips.add(p.id);
}
return plan;
}
function handleState(m) {
const cap = captureFxRects();
fxPlan = planFx(prevFxState, m);
S = m; render();
runFx(cap, fxPlan);
prevFxState = snapshotFx(m);
}
/* 再描画の直前に、移動の発生元になる実位置を記録しておく */
function captureFxRects() {
const hand = new Map(), slots = new Map(), pcards = new Map();
document.querySelectorAll('#myHand .gcard[data-card]').forEach(el => hand.set(Number(el.dataset.card), el.getBoundingClientRect()));
document.querySelectorAll('#tableSlots .tslot[data-player-id]').forEach(el => slots.set(el.dataset.playerId, el.getBoundingClientRect()));
document.querySelectorAll('#playersBar .pcard[data-player-id]').forEach(el => pcards.set(el.dataset.playerId, el.getBoundingClientRect()));
const deckEl = $('deckPile');
return { hand, slots, pcards, deck: deckEl? deckEl.getBoundingClientRect(): null};
}
const slotRectNow = pid => { const el = document.querySelector(`#tableSlots .tslot[data-player-id="${pid}"]`); return el? el.getBoundingClientRect(): null;};
const deckRectNow = () => { const el = $('deckPile'); return el? el.getBoundingClientRect(): null;};
function ghostEl(html) { const t = document.createElement('div'); t.innerHTML = html; const el = t.firstElementChild; if (el) el.classList.add('ghost'); return el;}
/* from の中心から to の中心へゴーストを実際に移動させる (パパヨー版 flyGhost と同方式) */
function flyGhost(el, from, to, opts = {}) {
if (FX_REDUCED || !el || !from || !to || typeof el.animate!== 'function') return;
const layer = $('fxLayer'); if (!layer) return;
const duration = opts.duration || 450, delay = opts.delay || 0;
el.style.left = `${from.left}px`; el.style.top = `${from.top}px`;
el.style.width = `${from.width}px`; el.style.height = `${from.height}px`;
layer.appendChild(el);
const tw = el.offsetWidth || from.width, th = el.offsetHeight || from.height;
const dx = (to.left + to.width / 2) - (from.left + tw / 2);
const dy = (to.top + to.height / 2) - (from.top + th / 2);
const s = opts.endScale != null? opts.endScale: Math.max(.2, Math.min(1.3, to.width / Math.max(tw, 1)));
try {
const anim = el.animate([
{ transform: 'translate(0,0) scale(1)', opacity: 1},
{ transform: `translate(${dx}px,${dy}px) scale(${s})`, opacity: opts.endOpacity != null? opts.endOpacity: 1},
], { duration, delay, easing: 'cubic-bezier(.22,.8,.32,1)', fill: 'forwards'});
const done = () => el.remove();
if (anim) { anim.onfinish = done; anim.oncancel = done;}
setTimeout(done, delay + duration + 150); // 保険: 終了イベントが来なくても必ず消す
fxLockUntil = Math.max(fxLockUntil, Date.now() + delay + duration);
} catch { el.remove(); }
}
/* 描画後にゴーストを飛ばす */
function runFx(cap, plan) {
if (FX_REDUCED || !S || S.phase!== 'playing') return;
try {
// 引く: 中央の山札 → そのプレイヤー (自分は手札エリア、他人はテーブル上のその人のスロット) へ裏面で
const deck = deckRectNow() || cap.deck;
for (const dr of plan.draws) {
if (!deck) break;
const isMe = dr.playerId === S.youId;
const handEl = $('myHand');
const to = isMe? (handEl? handEl.getBoundingClientRect(): null): (slotRectNow(dr.playerId) || cap.pcards.get(dr.playerId));
if (!to) continue;
const cnt = Math.min(dr.count, 3);
for (let i = 0; i < cnt; i++) {
const g = ghostEl(backHtml()); if (!g) continue;
g.style.width = '84px'; g.style.height = '112px';
flyGhost(g, deck, to, { duration: 480, delay: i * 70, endOpacity: 0});
}
}
// 出す: そのプレイヤーの位置 → テーブル上の本人のスロットへ表向きで飛び、着地するまで実カードを隠す
if (plan.play) {
const slotEl = document.querySelector(`#tableSlots .tslot[data-player-id="${plan.play.playerId}"]`);
const real = slotEl? slotEl.querySelector('.gcard'): null;
if (real) {
const to = real.getBoundingClientRect();
let from = null;
if (plan.play.playerId === S.youId && plan.play.cardId!= null) from = cap.hand.get(plan.play.cardId);
if (!from) from = cap.slots.get(plan.play.playerId) || cap.pcards.get(plan.play.playerId);
if (from) {
const g = ghostEl(cardHtml(plan.play.rank)); if (g) {
real.style.visibility = 'hidden';
flyGhost(g, from, to, { duration: 450});
setTimeout(() => { real.style.visibility = '';}, 480);
}
}
}
}
} catch { /* アニメーションの失敗でゲーム表示を止めない */ }
}
window.addEventListener('resize', () => { const l = $('fxLayer'); if (l) l.innerHTML = '';});
/* 公開フリップ用のカードHTML: 裏面→表面へ3D回転でめくれる。
   reveal (全員公開) と、場に出た捨て札スロットにだけ使う。秘密情報には使わない。 */
function flipHtml(rank, opts = {}) {
return `<div class="flipwrap ${opts.mini? 'mini': ''}"><div class="flip-inner"><div class="flip-face flip-front">${cardHtml(rank, opts)}</div><div class="flip-face flip-back">${backHtml()}</div></div></div>`;
}

/* ---------- 画面描画 ---------- */
function show(id) {
for (const s of ['screen-home', 'screen-lobby', 'screen-game']) $(s).classList.toggle('hidden', s!== id);
}
function render() {
if (!S) return;
clearErrors(); // 正常な状態が届いたら、一時的なエラー表示は消す (残り続けないように)
$('roomInfo').classList.remove('hidden');
$('roomCode').textContent = S.code;
$('connState').textContent = '';
if (S.phase === 'lobby') { show('screen-lobby'); renderLobby(); return;}
show('screen-game');
renderGame();
}
function renderLobby() {
clearAbortHeader(); // 中断ボタンは試合中だけヘッダーに出す
$('lobbyCode').textContent = S.code;
$('lobbyPlayers').innerHTML = S.players.map(p => `
<div class="seat"><span class="rankchip rc${(p.colorIdx % 8) + 1}"><span class="n">${p.colorIdx + 1}</span></span>
<span>${esc(p.name)}</span>
${p.isHost? '<span class="tag host">ホスト</span>': ''}
${p.isCpu? '<span class="tag">CPU</span>': (p.connected? '': '<span class="tag">切断中</span>')}
<span class="spacer"></span>
${S.isHost && p.isCpu? `<button class="btn small" data-rmcpu="${p.id}">削除</button>`: ''}
</div>`).join('');
document.querySelectorAll('[data-rmcpu]').forEach(b => b.addEventListener('click', () => send({ type: 'removeCpu', playerId: b.dataset.rmcpu})));
document.querySelectorAll('.host-only').forEach(el => el.style.display = S.isHost? '': 'none');
// 解散ボタンはホストにだけ出す (サーバー側でもホスト以外・進行中は解散できない)
$('dissolveControls').classList.toggle('hidden',!S.isHost);
if (!S.isHost) resetDissolveUi();
// 中断成立などのお知らせ
const ln = $('lobbyNotice');
if (S.notice) { ln.textContent = S.notice; ln.classList.remove('hidden');} else ln.classList.add('hidden');
const me = S.players.find(p => p.id === S.youId);
if (me && document.activeElement!== $('inpMyName')) $('inpMyName').value = me.name;
$('btnAddCpu').disabled = S.players.length >= 4;
$('btnStart').disabled = S.players.length < 2;
}
function playerName(id) { const p = S.players.find(x => x.id === id); return p? p.name: '';}

/* 捨て札チップ: 主表示は数字ではなく役名 (カード名)。
   小さい番号バッジは「そのプレイヤーの中で何枚目か」 (プレイヤー基準、サーバーが n で送ってくる)。
   その人の一番新しい捨て札 (各プレイヤーの最後の1枚) には全員分それぞれ
   「最新」バッジと強調枠を付け、自分の番の前に全員が最後に何を出したか一目で分かるようにする。 */
function discardChipHtml(d, isLatest) {
const art = (typeof cardArtSvg === 'function')? cardArtSvg(d.rank): '';
return `<span class="dwrap${isLatest? ' latest': ''}" title="${esc(CARDS[d.rank].name)} (${d.n}枚目)${isLatest? ' — この人の最新の捨て札': ''}"><span class="dicon">${art}</span><span class="dname">${esc(CARDS[d.rank].name)}</span><span class="dnum">${d.n}</span>${isLatest? '<span class="dlatest">最新</span>': ''}</span>`;
}

function renderGame() {
const cur = S.players.find(p => p.id === S.currentId);
const a = S.action;
let status;
if (S.phase === 'gameEnd') status = '決着! 結果は中央を見てね';
else if (a) status = `あなたの番: ${{ play: '出すカードを選んでね', target: '誰に使う? 対象を選んでね', guess: '相手の手札を指名してね', sagePick: '賢者の選択: 手札に加える1枚を選んでね', blindPick: '裏向きの2枚から捨てさせる1枚を選んでね', execPick: '公開された2枚から捨てさせる1枚を選んでね'}[a.kind] || ''}`;
else if (cur) status = `${cur.name} さんの番${cur.isCpu? ' (CPUが考え中…ゆっくり進むよ)': ''}`;
else status = '進行中…';
$('statusBar').textContent = status;

// 左: プレイヤー一覧と場の情報 (並びはサーバーが送る順のまま表示する。
// 試合中は「最初の手番の人から席順」の手番順で固定され、手番が進んでも入れ替わらない。
// 各行にはサーバーが付けた turnPos (手番順の位置) を「手番 ○番目」バッジで表示し、
// ロビーの席順と混同して位置がずれて見えることがないようにする)
$('playersBar').innerHTML = S.players.map(p => `
<div class="pcard ${S.currentId === p.id && S.phase === 'playing'? 'turn': ''} ${p.alive? '': 'dead'}" data-player-id="${p.id}">
<span class="nm">${esc(p.name)}</span> ${p.turnPos? `<span class="tag turnpos">手番 ${p.turnPos}番目${p.turnPos === 1? ' (最初)': ''}</span>`: ''} ${p.isCpu? '<span class="tag">CPU</span>': ''} ${p.id === S.youId? '<span class="tag">あなた</span>': ''}
<div class="meta">${p.alive? `手札 ${p.handCount} 枚`: '脱落'}${p.guarded? ' / 守護中': ''}${p.sage? ' / 賢者の選択あり': ''}
${p.knownRank? `<br>手札公開中: <b>${esc(cname(p.knownRank))}</b>`: ''}
<br>捨て札: ${p.discards.length? p.discards.map((d, i) => discardChipHtml(d, i === p.discards.length - 1)).join(''): 'なし'}</div>
</div>`).join('');
$('fieldInfo').innerHTML = `山札残り <b>${S.deckCount}</b> 枚 / 転生札: <b>${S.rebirthUsed? '使用済み': '未使用 (伏せ)'}</b><br>ターン <b>${S.turnNo}</b>`;
$('revealArea').innerHTML = S.reveal? `<h3>場の公開情報 (公開処刑)</h3><div class="handrow">${S.reveal.map(c => fxPlan.revealFlip? flipHtml(c.rank): cardHtml(c.rank)).join('')}</div>`: '';

// 中央: スポットライト
const sp = S.spotlight;
$('spotlightArea').innerHTML = sp? `
${cardHtml(sp.rank, { big: true})}
<div><div class="who">いま出たカード — ${esc(sp.playerName)} さん</div>
<div><b>${esc(cname(sp.rank))}</b></div>
<span class="spotlight-effect" style="background:var(--r${sp.rank})">${esc(CARDS[sp.rank].effect)}</span>
<div class="result">${esc(sp.text)}${sp.waiting? '<br><span style="color:var(--muted)">効果を解決中…</span>': ''}</div></div>`
: '<div class="who">まだ誰もカードを出していないよ</div>';

renderTable();
renderAction();
renderAbort();
// 自分の手札 (2段階操作: クリックで選択 (強調) → もう一度クリック or 「出す」ボタンで確定)
if (!(a && a.kind === 'play')) selectedCardId = null;
if (selectedCardId!= null &&!S.yourHand.some(c => c.id === selectedCardId && c.rank!== 10)) selectedCardId = null;
$('myHand').innerHTML = S.yourHand.length
? S.yourHand.map(c => cardHtml(c.rank, { pick:!!(a && a.kind === 'play' && c.rank!== 10), sel: c.id === selectedCardId, cardId: c.id, cant: c.rank === 10})).join('')
: '<span class="hint">手札なし</span>';
if (a && a.kind === 'play') {
$('myHand').querySelectorAll('.pickable').forEach(el => el.addEventListener('click', () => {
if (fxLocked()) return; // ゴースト飛行中は二重操作を受け付けない
const id = Number(el.dataset.card); // dataset は文字列。サーバー側でも数値化するが、選択管理のためここでも数値で持つ
if (selectedCardId === id) { doPlaySelected(); return;}
selectedCardId = id;
$('myHand').querySelectorAll('.pickable').forEach(x => x.classList.toggle('sel', Number(x.dataset.card) === id));
renderPlayConfirm();
}));
if (selectedCardId!= null) renderPlayConfirm();
}

// 右: 履歴とログ
$('historyList').innerHTML = S.history.map(h => `<div class="hitem"><span class="htitle">#${h.turnNo} ${esc(h.playerName)} → ${esc(cname(h.rank))}</span><br>${esc(h.text)}</div>`).join('') || '<div class="hint">まだないよ</div>';
$('logBox').innerHTML = S.log.map(l => `<div class="li">${esc(l.text)}</div>`).join('');
$('logBox').scrollTop = $('logBox').scrollHeight;

renderSecret();
}

/* 中央テーブル: パパヨー風ポリゴン配置。
   真ん中に山札と転生札、各プレイヤーの場札 (= その人の最新の捨て札) を
   人数に応じた正多角形の頂点に置く。頂点を結ぶ図形 (枠線・面) は描かない。
   自分が常に最下点に来るよう、プレイヤー順 (サーバーが送る手番順) を自分起点に回転させる。
   役割分担: テーブルは「場の直近の様子と演出」、スポットライトは「最新のプレイの詳細テキスト」、
   左パネルの捨て札一覧は「履歴の精査用」として従来通り残す。 */
/* テーブル幾何定数 (style.css の寸法と一致させること):
   スロット外形 = 幅112 x 高さ140 (名前プレート約23 + カード 68x90 + メタ行約19 + 余白)。
   中央クラスタ (山札+転生札) = 140 x 104 (54x72 の札 x2 + ラベル)。
   PAD = テーブル端からの最小マージン、GAP = 中央クラスタとスロットの最小間隔。 */
const TBL_PC = { SLOT_W: 112, SLOT_H: 140, CENTER_W: 140, CENTER_H: 104, PAD: 10, GAP: 14 };
const TBL_MOBILE = { SLOT_W: 96, SLOT_H: 120, CENTER_W: 124, CENTER_H: 92, PAD: 8, GAP: 12 };
const isMobileUi = () => document.body && document.body.classList.contains('ui-mobile');
function tblDims() { return isMobileUi()? TBL_MOBILE: TBL_PC;}
let lastTableGeom = null; // 検証用: 直近の配置計算結果 (px, テーブル左上原点) を保持する
/* 配置計算結果 (検証用 lastTableGeom) を組み立てる。renderTable と、UI切り替え時の
   スロット位置再計算 (relayoutTableSlots) の両方から使う。 */
function buildTableGeom(aW, aH, centers) {
const D = tblDims();
return {
aW, aH, mobile: isMobileUi(),
center: { x: aW / 2 - D.CENTER_W / 2, y: aH / 2 - D.CENTER_H / 2, w: D.CENTER_W, h: D.CENTER_H },
slots: centers.map(c => ({ playerId: S.players[c.seatIdx].id, cx: c.x, cy: c.y, x: c.x - D.SLOT_W / 2, y: c.y - D.SLOT_H / 2, w: D.SLOT_W, h: D.SLOT_H })),
};
}
/* テーブル領域の実寸 (jsdom 等で clientWidth/Height が 0 の場合は表示モード別の設計寸法) */
function tableAreaSize(area) {
const mobile = isMobileUi();
return { aW: area.clientWidth || (mobile? 420: 900), aH: area.clientHeight || (mobile? 380: 520)};
}

/* ポリゴン頂点の中心座標を計算する。半径 (rx, ry) は
   「スロットがテーブル内に PAD 以上入る上限」と「中央クラスタと重ならない下限」の
   両方を満たすよう決め、最後に押し出し+クランプで重なり/はみ出しを潰す。 */
function tableSlotCenters(aW, aH, n, myIdx) {
const D = tblDims();
const cx = aW / 2, cy = aH / 2;
const shW = D.SLOT_W / 2, shH = D.SLOT_H / 2;
const chW = D.CENTER_W / 2, chH = D.CENTER_H / 2;
const rxMax = Math.max(0, cx - shW - D.PAD), ryMax = Math.max(0, cy - shH - D.PAD);
const rxMin = chW + shW + D.GAP, ryMin = chH + shH + D.GAP;
const rx = Math.min(rxMax, Math.max(rxMin, aW * 0.34));
const ry = Math.min(ryMax, Math.max(ryMin, aH * 0.34));
const centers = [];
for (let seatIdx = 0; seatIdx < n; seatIdx++) {
const k = (seatIdx - myIdx + n) % n; // 自分 (k=0) が最下点
const ang = (90 + k * (360 / Math.max(n, 1))) * Math.PI / 180; // 2人=対向2点 / 3人=正三角形 / 4人=ひし形
let dx = rx * Math.cos(ang), dy = ry * Math.sin(ang);
for (let i = 0; i < 24; i++) { // 中央と矩形が重なる間は放射方向へ押し出す
if (!(Math.abs(dx) < chW + shW + D.GAP && Math.abs(dy) < chH + shH + D.GAP)) break;
dx *= 1.07; dy *= 1.07;
}
centers.push({
seatIdx,
x: Math.min(Math.max(cx + dx, shW + D.PAD), aW - shW - D.PAD),
y: Math.min(Math.max(cy + dy, shH + D.PAD), aH - shH - D.PAD),
});
}
return centers;
}

function renderTable() {
const area = $('tableArea'), slots = $('tableSlots');
if (!area || !slots) return;
const dc = $('deckCount'); if (dc) dc.textContent = S.deckCount;
const rp = $('rebirthPile');
if (rp) {
rp.classList.toggle('used', !!S.rebirthUsed);
const lb = $('rebirthLabel'); if (lb) lb.textContent = S.rebirthUsed? '転生札 (使用済み)': '転生札 (伏せ)';
}
const dp = $('deckPile'); if (dp) dp.classList.toggle('used', S.deckCount === 0);
const n = S.players.length;
const myIdx = Math.max(0, S.players.findIndex(p => p.id === S.youId));
const { aW, aH } = tableAreaSize(area);
const centers = tableSlotCenters(aW, aH, n, myIdx);
lastTableGeom = buildTableGeom(aW, aH, centers);
slots.innerHTML = S.players.map((p, seatIdx) => {
const ctr = centers[seatIdx];
const x = ctr.x / aW * 100;
const y = ctr.y / aH * 100;
const last = p.discards && p.discards.length? p.discards[p.discards.length - 1]: null;
const cardPart = last
? (fxPlan.slotFlips.has(p.id)? flipHtml(last.rank, { mini: true}): cardHtml(last.rank, { mini: true}))
: '<div class="tslot-empty">―</div>';
return `<div class="tslot ${S.currentId === p.id && S.phase === 'playing'? 'turn': ''} ${p.id === S.youId? 'me': ''} ${p.alive? '': 'dead'}" data-player-id="${p.id}" style="left:${x}%;top:${y}%">
<div class="tplate" style="background:var(--r${(p.colorIdx % 10) + 1})">${esc(p.name)}${p.id === S.youId? ' (あなた)': ''}</div>
${cardPart}
<div class="tmeta">${p.alive? `手札 ${p.handCount} 枚`: '脱落'}${p.guarded? ' / 守護中': ''}</div>
</div>`;
}).join('');
}

/* UI切り替え時にテーブルスロットの位置だけを再計算して既存要素の left/top を付け替える。
   スロット要素・手札・ログ・選択状態には一切触らない (パパヨーの連打バグ対策)。 */
function relayoutTableSlots() {
if (!S || !S.players || !S.players.length) return;
const area = $('tableArea'), slotsEl = $('tableSlots');
if (!area || !slotsEl) return;
const slotEls = slotsEl.querySelectorAll('.tslot');
if (!slotEls.length) return;
const n = S.players.length;
const myIdx = Math.max(0, S.players.findIndex(p => p.id === S.youId));
const { aW, aH } = tableAreaSize(area);
const centers = tableSlotCenters(aW, aH, n, myIdx);
slotEls.forEach((el, i) => {
const ctr = centers[i];
if (!ctr) return;
el.style.left = `${ctr.x / aW * 100}%`;
el.style.top = `${ctr.y / aH * 100}%`;
});
lastTableGeom = buildTableGeom(aW, aH, centers);
}

/* ---------- PC/スマホ UI切り替え (端末ローカル設定) ----------
   設定はこの端末の localStorage (専用キー 'zeno-ui-mode') だけに保存し、サーバーには送らない。
   切り替えでやることは「body への表示クラス付け替え＋トグルボタンの文言＋テーブルスロット位置の
   再計算」だけで、手札・場札・ログ・選択状態・WebSocket接続・セッションには一切触らない。
   再読み込みも切断もしないので、表示が混ざったまま同じ部屋で遊べる (クロスプレイ可)。
   パパヨーで起きた「切り替えのたびに全体を再描画し、連打でクリック対象が差し替わり続けて
   操作できなくなる」バグへの対策がこの方式そのもの。
   また飛行中ゴーストの実カード表示復帰は flyGhost 呼び出し時点で setTimeout を先に予約する
   方式 (runFx) なので、飛行中に切り替えても実カードが隠れたままにはならない。 */
const UI_MODE_KEY = 'zeno-ui-mode';
let uiMode = null;
function applyUiMode(mode) {
uiMode = mode === 'mobile'? 'mobile': 'pc';
document.body.classList.toggle('ui-mobile', uiMode === 'mobile');
document.body.classList.toggle('ui-pc', uiMode!== 'mobile');
const btn = $('btnUiMode');
if (btn) btn.textContent = uiMode === 'mobile'? 'PC表示に切替': 'スマホ表示に切替';
relayoutTableSlots();
}
function initUiMode() {
let saved = null;
try { saved = localStorage.getItem(UI_MODE_KEY);} catch { saved = null;}
const initial = (saved === 'mobile' || saved === 'pc')? saved: ((window.innerWidth || 1024) < 820? 'mobile': 'pc');
applyUiMode(initial);
const btn = $('btnUiMode');
if (btn) btn.addEventListener('click', () => {
const next = uiMode === 'mobile'? 'pc': 'mobile';
try { localStorage.setItem(UI_MODE_KEY, next);} catch {}
applyUiMode(next);
});
}

/* 選択中のカードの確定UI (2段階操作の2段目) */
function renderPlayConfirm() {
const c = S && S.yourHand.find(x => x.id === selectedCardId);
if (!c) return;
const el = $('actionArea');
el.innerHTML = `<div class="sel-effect">${artIcon(c.rank)}<div class="sel-effect-body">
<div class="sel-effect-title">選択中: <b>${esc(cname(c.rank))}</b> <span class="eff" style="background:var(--r${c.rank})">${esc(CARDS[c.rank].effect)}</span></div>
<div class="sel-effect-desc">${esc(CARDS[c.rank].desc)}${c.rank === 10? ' <b>自分からは出せないカードです。</b>': ''}</div>
</div></div>
<div class="row"><button class="btn primary" id="btnPlayConfirm">このカードを出す</button><button class="btn" id="btnPlayCancel">選び直す</button></div>
<p class="hint">出す前に上の効果をチェックしてね。選択中のカードをもう一度クリックしても出せるよ。</p>`;
$('btnPlayConfirm').addEventListener('click', doPlaySelected);
$('btnPlayCancel').addEventListener('click', () => {
selectedCardId = null;
$('myHand').querySelectorAll('.pickable').forEach(x => x.classList.remove('sel'));
renderAction();
});
}
function doPlaySelected() {
if (fxLocked()) return; // ゴースト飛行中は二重操作を受け付けない
if (selectedCardId == null) return;
const id = selectedCardId;
selectedCardId = null;
send({ type: 'play', cardId: id});
}

/* 試合の中断投票UI (全員同意): 提案ボタンはヘッダー (タイトル横) に置き、
   メイン領域の幅/高さを確保する。投票が始まったらヘッダーに投票中チップを出し、
   同意/拒否ボタンと投票状況は従来通り中央カラムの投票パネル (#abortArea) に出す。
   中断の仕様自体 (全員同意・CPU対象外・拒否で否決+クールダウン等) はサーバー側のままで変更なし。
   なおこれは「試合の中断」であり、放棄/投了の機能ではない (ボタン文言も「中断」系のまま)。 */
function clearAbortHeader() {
const hdr = $('abortHeader');
if (hdr) { hdr.innerHTML = ''; hdr.classList.add('hidden');}
}
function renderAbort() {
const box = $('abortArea');
if (!box) return;
box.innerHTML = '';
const hdr = $('abortHeader');
if (hdr) { hdr.innerHTML = ''; hdr.classList.add('hidden');}
if (!S || S.phase!== 'playing') return;
const nameOf = id => { const p = S.players.find(x => x.id === id); return p? p.name: '';};
const v = S.abortVote;
if (!v) {
// 提案ボタンはヘッダー (タイトル横) に出す
if (hdr) {
hdr.classList.remove('hidden');
const b = document.createElement('button');
b.id = 'btnAbortHeader'; b.className = 'btn small abort-btn'; b.type = 'button';
b.textContent = '試合を中断';
if (S.abortCooldownSec > 0) {
b.disabled = true;
b.textContent = `試合を中断 (あと ${S.abortCooldownSec} 秒)`;
b.title = '否決直後のため、クールダウンが終わるまで提案できません';
}
b.addEventListener('click', () => send({ type: 'proposeAbort'}));
hdr.appendChild(b);
}
return;
}
if (hdr) {
hdr.classList.remove('hidden');
const chip = document.createElement('span');
chip.className = 'abort-chip'; chip.textContent = '🗳 中断投票中';
hdr.appendChild(chip);
}
if (v) {
const panel = document.createElement('div'); panel.className = 'abort-panel';
const title = document.createElement('div'); title.className = 'abort-title';
title.textContent = `🗳 ${v.proposerName} さんが試合の中断を提案しています (接続中の人間全員の同意で中断・進行中のゲームは破棄されます)`;
const stat = document.createElement('div'); stat.className = 'abort-status';
stat.textContent = `同意済み: ${v.agreedIds.map(nameOf).join('、') || 'なし'} / まだ: ${v.pendingIds.map(nameOf).join('、') || 'なし'} (CPU席は投票対象外)`;
panel.append(title, stat);
if (v.pendingIds.includes(S.youId)) {
const row = document.createElement('div'); row.className = 'row';
const ok = document.createElement('button'); ok.className = 'btn primary'; ok.textContent = '中断に同意する';
ok.addEventListener('click', () => send({ type: 'voteAbort', agree: true}));
const ng = document.createElement('button'); ng.className = 'btn'; ng.textContent = '拒否する (試合続行)';
ng.addEventListener('click', () => send({ type: 'voteAbort', agree: false}));
row.append(ok, ng); panel.appendChild(row);
} else if (v.voterIds.includes(S.youId)) {
const w = document.createElement('div'); w.textContent = 'あなたは同意済みです。他の人の投票を待っています…'; panel.appendChild(w);
}
box.appendChild(panel);
return;
}
}

/* 部屋の解散 (ホスト専用・ロビーのみ): 誤操作防止に確認を1回挟む */
function resetDissolveUi() {
const c = $('dissolveConfirm'); if (c) c.classList.add('hidden');
const b = $('dissolveBtn'); if (b) b.disabled = false;
}

function renderAction() {
const el = $('actionArea');
const a = S.action;
if (S.phase === 'gameEnd') {
const winners = (S.winners || []).map(playerName);
el.innerHTML = `<div class="resultbox"><div class="winner">🏆 ${winners.length? esc(winners.join('、')): '引き分け'}</div>
<p class="hint">${esc(S.endReason || '')}</p>
${(S.finalHands || []).map(fh => `<div>${esc(playerName(fh.playerId))}: 手札 ${fh.ranks.length? fh.ranks.map(r => esc(cname(r))).join('・'): '(なし)'} / 捨て札 ${fh.discards.join(', ') || 'なし'}</div>`).join('')}
<div class="row">${S.isHost? '<button class="btn primary" id="btnAgain">もう一戦</button><button class="btn" id="btnLobby">ロビーへ戻る</button>': '<span class="hint">ホストの操作待ち…</span>'}</div></div>`;
if (S.isHost) {
$('btnAgain').addEventListener('click', () => send({ type: 'start'}));
$('btnLobby').addEventListener('click', () => send({ type: 'backToLobby'}));
}
return;
}
if (!a) { el.innerHTML = '<p class="hint">相手の番 or 効果の解決中… 上のスポットライトを見てね。</p>'; return;}
if (a.kind === 'play') { el.innerHTML = '<p class="hint">下の自分の手札から出すカードをクリックで選んでね (選択→もう一度クリック or 「出す」ボタンで確定)。英雄 (10) は自分からは出せないよ。</p>'; return;}
if (a.kind === 'target') {
const card = a.cardRank;
el.innerHTML = `<div class="hint">出すカード: <b>${esc(cname(card))}</b> — ${esc(CARDS[card].desc)}</div><h3>誰に使う?</h3>` +
S.players.filter(p => p.alive && p.id!== S.youId).map(p => `<button class="btn targetbtn" data-target="${p.id}"><span>${esc(p.name)} さん</span><span class="rem">${p.guarded? '守護中 (効果は発動しない)': ''} 捨て札 ${p.discards.length} 枚</span></button>`).join('');
el.querySelectorAll('[data-target]').forEach(b => b.addEventListener('click', () => send({ type: 'target', playerId: b.dataset.target})));
return;
}
if (a.kind === 'guess') {
const seen = {};
for (const p of S.players) for (const d of p.discards) seen[d.rank] = (seen[d.rank] || 0) + 1;
for (const c of S.yourHand) seen[c.rank] = (seen[c.rank] || 0) + 1;
const t = S.players.find(p => p.id === a.targetId);
if (t && t.knownRank) seen[t.knownRank] = (seen[t.knownRank] || 0) + 1;
el.innerHTML = `<h3>${esc(playerName(a.targetId))} さんの手札は?</h3><p class="hint">当たれば相手は脱落。兵士自身は選べないよ。「未確認」は場に出ていない＋自分の手札にない枚数の目安。</p><div class="guessgrid">` +
RANKS.filter(r => r!== 2).map(r => `<button class="btn guessbtn" data-guess="${r}"><span class="rankchip rc${r}"><span class="n">${r}</span></span>${esc(CARDS[r].name)}<span class="rem">未確認 ${Math.max(0, CARDS[r].count - (seen[r] || 0))}枚</span></button>`).join('') + '</div>';
el.querySelectorAll('[data-guess]').forEach(b => b.addEventListener('click', () => send({ type: 'guess', rank: Number(b.dataset.guess)})));
return;
}
if (a.kind === 'sagePick') {
el.innerHTML = `<h3>賢者の選択</h3><p class="hint">山札から引いた ${a.drawn.length} 枚から、手札に加える1枚を選んでね (残りは山札に戻してシャッフル)。この選択肢はあなたにしか見えないよ。</p><div class="handrow">` +
a.drawn.map(c => cardHtml(c.rank, { pick: true, cardId: c.id})).join('') + '</div>';
el.querySelectorAll('.pickable').forEach(x => x.addEventListener('click', () => send({ type: 'sagePick', cardId: Number(x.dataset.card)})));
return;
}
if (a.kind === 'blindPick') {
el.innerHTML = `<h3>死神の疫病: どっちを捨てさせる?</h3><p class="hint">${esc(playerName(a.targetId))} さんの2枚 (裏向き) から、中身を見ずに1枚選んでね。英雄が混ざっていたら転生が発動するよ。</p><div class="handrow">
<div class="gcard back pickable" data-pos="0"><span class="x">?</span></div>
<div class="gcard back pickable" data-pos="1"><span class="x">?</span></div></div>`;
el.querySelectorAll('.pickable').forEach(x => x.addEventListener('click', () => send({ type: 'blindPick', pos: Number(x.dataset.pos)})));
return;
}
if (a.kind === 'execPick') {
el.innerHTML = `<h3>${a.byEmperor? '皇帝の公開処刑': '少年の革命'}: どっちを捨てさせる?</h3><p class="hint">${esc(playerName(a.targetId))} さんの公開された2枚から選んでね。${a.byEmperor? '英雄を選ぶと転生できず脱落するよ。': '英雄を選ぶと転生札で復活するよ。'}</p><div class="handrow">` +
a.options.map(c => fxPlan.revealFlip? flipHtml(c.rank, { pick: true, cardId: c.id}): cardHtml(c.rank, { pick: true, cardId: c.id})).join('') + '</div>';
el.querySelectorAll('.pickable').forEach(x => x.addEventListener('click', () => send({ type: 'execPick', cardId: Number(x.dataset.card)})));
return;
}
el.innerHTML = '';
}

/* 秘密モーダル (透視・対決) — 当事者にだけ届く */
function renderSecret() {
const root = $('overlayRoot');
if (!S.secret ||!S.needAck) {
if (!S.secret) { root.innerHTML = ''; secretShownFor = null;}
return;
}
const s = S.secret;
const key = JSON.stringify(s);
if (secretShownFor === key) return;
secretShownFor = key;
let body = '';
if (s.kind === 'diviner') {
body = `<h2>透視の結果</h2><p class="hint">${esc(s.targetName)} さんの手札はこれ。あなただけ確認してね。</p><div class="handrow">${cardHtml(s.card.rank)}</div>`;
} else if (s.kind === 'noble') {
body = `<h2>対決の結果</h2><p class="hint">当事者だけ確認してね。小さい方が脱落する。</p><div class="handrow">${cardHtml(s.a.rank)}${cardHtml(s.t.rank)}</div>
<p><b>${esc(s.actorName)}: ${esc(cname(s.a.rank))} vs ${esc(s.targetName)}: ${esc(cname(s.t.rank))}</b></p>`;
}
root.innerHTML = `<div class="overlay"><div class="modal">${body}<div class="row"><button class="btn primary" id="btnAck">確認した (隠す)</button></div></div></div>`;
$('btnAck').addEventListener('click', () => { root.innerHTML = ''; send({ type: 'ack'});});
}

/* ---------- 入室まわり ---------- */
$('cardList').innerHTML = RANKS.map(r => `<div class="crow">${artIcon(r)}<span><b>${esc(cname(r))}</b> (${esc(CARDS[r].effect)}) × ${CARDS[r].count} — ${esc(CARDS[r].desc)}</span></div>`).join('');
/* ゲーム画面右パネルの「カード効果一覧」: デフォルトで表示、ボタンで開閉できる (モーダルではないので操作を邪魔しない) */
(function renderEffectList() {
const box = $('effectList');
if (!box) return;
box.innerHTML = RANKS.map(r => `<div class="effrow">${artIcon(r)}<div class="effrow-body"><div class="effrow-title"><b>${r} ${esc(CARDS[r].name)}</b> <span class="effmini" style="background:var(--r${r})">${esc(CARDS[r].effect)}</span></div><div class="effrow-short">${esc(CARDS[r].short)}</div><div class="effrow-desc">${esc(CARDS[r].desc)}</div></div></div>`).join('');
const btn = $('btnEffectToggle');
if (btn) btn.addEventListener('click', () => {
const hide = box.classList.toggle('hidden');
btn.textContent = hide? '開く': '閉じる';
});
})();
$('btnCreate').addEventListener('click', () => send({ type: 'create', name: $('inpName').value || 'プレイヤー'}));
$('btnJoin').addEventListener('click', () => send({ type: 'join', code: $('inpCode').value.trim().toUpperCase(), name: $('inpName').value || 'プレイヤー'}));
$('btnAddCpu').addEventListener('click', () => send({ type: 'addCpu'}));
$('btnStart').addEventListener('click', () => send({ type: 'start'}));
$('btnRename').addEventListener('click', () => send({ type: 'rename', name: $('inpMyName').value}));
$('dissolveBtn').addEventListener('click', () => { $('dissolveConfirm').classList.remove('hidden'); $('dissolveBtn').disabled = true;});
$('dissolveNo').addEventListener('click', resetDissolveUi);
$('dissolveYes').addEventListener('click', () => send({ type: 'dissolve'}));
initUiMode();
connect();
