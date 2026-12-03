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
if (m.type === 'state') { S = m; render();}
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
return `<div class="gcard ${opts.big? 'big': ''} ${opts.pick? 'pickable': ''} ${opts.sel? 'sel': ''} ${opts.cant? 'cant': ''}" ${opts.cardId!= null? `data-card="${opts.cardId}"`: ''} title="${esc(cname(rank))} (${esc(c.effect)}): ${esc(c.short)}">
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
// 試合中は「最初の手番の人から席順」の手番順で固定され、手番が進んでも入れ替わらない)
$('playersBar').innerHTML = S.players.map(p => `
<div class="pcard ${S.currentId === p.id && S.phase === 'playing'? 'turn': ''} ${p.alive? '': 'dead'}">
<span class="nm">${esc(p.name)}</span> ${p.isCpu? '<span class="tag">CPU</span>': ''} ${p.id === S.youId? '<span class="tag">あなた</span>': ''}
<div class="meta">${p.alive? `手札 ${p.handCount} 枚`: '脱落'}${p.guarded? ' / 守護中': ''}${p.sage? ' / 賢者の選択あり': ''}
${p.knownRank? `<br>手札公開中: <b>${esc(cname(p.knownRank))}</b>`: ''}
<br>捨て札: ${p.discards.length? p.discards.map((d, i) => discardChipHtml(d, i === p.discards.length - 1)).join(''): 'なし'}</div>
</div>`).join('');
$('fieldInfo').innerHTML = `山札残り <b>${S.deckCount}</b> 枚 / 転生札: <b>${S.rebirthUsed? '使用済み': '未使用 (伏せ)'}</b><br>ターン <b>${S.turnNo}</b>`;
$('revealArea').innerHTML = S.reveal? `<h3>場の公開情報 (公開処刑)</h3><div class="handrow">${S.reveal.map(c => cardHtml(c.rank)).join('')}</div>`: '';

// 中央: スポットライト
const sp = S.spotlight;
$('spotlightArea').innerHTML = sp? `
${cardHtml(sp.rank, { big: true})}
<div><div class="who">いま出たカード — ${esc(sp.playerName)} さん</div>
<div><b>${esc(cname(sp.rank))}</b></div>
<span class="spotlight-effect" style="background:var(--r${sp.rank})">${esc(CARDS[sp.rank].effect)}</span>
<div class="result">${esc(sp.text)}${sp.waiting? '<br><span style="color:var(--muted)">効果を解決中…</span>': ''}</div></div>`
: '<div class="who">まだ誰もカードを出していないよ</div>';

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
if (selectedCardId == null) return;
const id = selectedCardId;
selectedCardId = null;
send({ type: 'play', cardId: id});
}

/* 試合の中断投票UI (全員同意): 提案ボタン / 投票パネル / 投票状況 */
function renderAbort() {
const box = $('abortArea');
if (!box) return;
box.innerHTML = '';
if (!S || S.phase!== 'playing') return;
const nameOf = id => { const p = S.players.find(x => x.id === id); return p? p.name: '';};
const v = S.abortVote;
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
const b = document.createElement('button'); b.className = 'btn small'; b.textContent = '試合の中断を提案する';
if (S.abortCooldownSec > 0) { b.disabled = true; b.textContent = `試合の中断を提案する (否決直後のためあと ${S.abortCooldownSec} 秒は提案できません)`;}
b.addEventListener('click', () => send({ type: 'proposeAbort'}));
box.appendChild(b);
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
a.options.map(c => cardHtml(c.rank, { pick: true, cardId: c.id})).join('') + '</div>';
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
connect();
