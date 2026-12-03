'use strict';
/* ゼノ (XENO) オンライン クライアント。
状態はすべてサーバーから届く state で描画する。手札など秘密情報は自分の分しか届かない。 */
const CARDS = {
1: { name: '少年', effect: '革命', count: 2, desc: '1枚目は何も起きない。2枚目が出たら皇帝と同じ公開処刑（ただし英雄は転生できる）'},
2: { name: '兵士', effect: '捜査', count: 2, desc: '相手1人とカードの種類を指名し、当たれば相手は脱落。英雄を当てた場合は転生する'},
3: { name: '占師', effect: '透視', count: 2, desc: '相手1人の手札を自分だけが見る'},
4: { name: '乙女', effect: '守護', count: 2, desc: '次の自分の番まで、他プレイヤーの効果を受けない'},
5: { name: '死神', effect: '疫病', count: 2, desc: '相手に1枚引かせ、2枚を混ぜて裏向きで1枚選んで捨てさせる。英雄が捨てられたら転生'},
6: { name: '貴族', effect: '対決', count: 2, desc: '相手と手札を見せ合い、小さい方が脱落。同点は両方脱落'},
7: { name: '賢者', effect: '選択', count: 2, desc: '次の自分の番、山札から3枚引いて1枚選び、残りを戻してシャッフル'},
8: { name: '精霊', effect: '交換', count: 2, desc: '相手1人と手札を交換する'},
9: { name: '皇帝', effect: '公開処刑', count: 1, desc: '相手に1枚引かせ、2枚を公開して1枚選んで捨てさせる。英雄は転生できず脱落'},
10: { name: '英雄', effect: '潜伏・転生', count: 1, desc: '自分からは出せない。兵士・少年・死神で捨てさせられたら転生札で復活、皇帝では脱落'},
};
const RANKS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const cname = r => `${r} ${CARDS[r].name}`;
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const $ = id => document.getElementById(id);

let ws = null, S = null, myId = null, session = null;
let selectedCardId = null, secretShownFor = null;

try { session = JSON.parse(localStorage.getItem('zeno-session') || 'null');} catch { session = null;}

function connect() {
const proto = location.protocol === 'https:'? 'wss': 'ws';
ws = new WebSocket(`${proto}://${location.host}`);
ws.onopen = () => {
if (session && session.code && session.token) {
ws.send(JSON.stringify({ type: 'reconnect', code: session.code, token: session.token}));
}
};
ws.onmessage = ev => {
const m = JSON.parse(ev.data);
if (m.type === 'joined') {
myId = m.playerId;
session = { code: m.code, token: m.token};
localStorage.setItem('zeno-session', JSON.stringify(session));
return;
}
if (m.type === 'error') { showError(m.message); return;}
if (m.type === 'state') { S = m; render();}
};
ws.onclose = () => { $('connState').textContent = '(切断 — 再接続中…)'; setTimeout(connect, 1500);};
}
function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));}
function showError(msg) {
for (const id of ['homeError', 'lobbyError']) { const el = $(id); if (el &&!$(id).closest('.hidden')) el.textContent = msg;}
if ($('screen-home').classList.contains('hidden') === false) $('homeError').textContent = msg;
}

/* ---------- カード描画 ---------- */
function cardHtml(rank, opts = {}) {
const c = CARDS[rank];
return `<div class="gcard ${opts.big? 'big': ''} ${opts.pick? 'pickable': ''} ${opts.cant? 'cant': ''}" ${opts.cardId!= null? `data-card="${opts.cardId}"`: ''}>
<div class="num" style="color:var(--r${rank})">${rank}</div>
<div class="nm">${esc(c.name)}</div>
<span class="eff" style="background:var(--r${rank})">${esc(c.effect)}</span>
<div class="desc">${esc(c.desc)}</div>
${opts.cant? '<div class="desc"><b>自分からは出せない</b></div>': ''}
</div>`;
}
function backHtml() { return '<div class="gcard back"><span class="x">?</span></div>';}

/* ---------- 画面描画 ---------- */
function show(id) {
for (const s of ['screen-home', 'screen-lobby', 'screen-game']) $(s).classList.toggle('hidden', s!== id);
}
function render() {
if (!S) return;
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
const me = S.players.find(p => p.id === S.youId);
if (me && document.activeElement!== $('inpMyName')) $('inpMyName').value = me.name;
$('btnAddCpu').disabled = S.players.length >= 4;
$('btnStart').disabled = S.players.length < 2;
}
function playerName(id) { const p = S.players.find(x => x.id === id); return p? p.name: '';}

function renderGame() {
const cur = S.players.find(p => p.id === S.currentId);
const a = S.action;
let status;
if (S.phase === 'gameEnd') status = '決着! 結果は中央を見てね';
else if (a) status = `あなたの番: ${{ play: '出すカードを選んでね', target: '誰に使う? 対象を選んでね', guess: '相手の手札を指名してね', sagePick: '賢者の選択: 手札に加える1枚を選んでね', blindPick: '裏向きの2枚から捨てさせる1枚を選んでね', execPick: '公開された2枚から捨てさせる1枚を選んでね'}[a.kind] || ''}`;
else if (cur) status = `${cur.name} さんの番${cur.isCpu? ' (CPUが考え中…ゆっくり進むよ)': ''}`;
else status = '進行中…';
$('statusBar').textContent = status;

// 左: プレイヤー一覧と場の情報
$('playersBar').innerHTML = S.players.map(p => `
<div class="pcard ${S.currentId === p.id && S.phase === 'playing'? 'turn': ''} ${p.alive? '': 'dead'}">
<span class="nm">${esc(p.name)}</span> ${p.isCpu? '<span class="tag">CPU</span>': ''} ${p.id === S.youId? '<span class="tag">あなた</span>': ''}
<div class="meta">${p.alive? `手札 ${p.handCount} 枚`: '脱落'}${p.guarded? ' / 守護中': ''}${p.sage? ' / 賢者の選択あり': ''}
${p.knownRank? `<br>手札公開中: <b>${esc(cname(p.knownRank))}</b>`: ''}
<br>捨て札: ${p.discards.length? p.discards.map(r => `<span class="dmini rc${r}">${r}</span>`).join(''): 'なし'}</div>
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
// 自分の手札
$('myHand').innerHTML = S.yourHand.length
? S.yourHand.map(c => cardHtml(c.rank, { pick:!!(a && a.kind === 'play' && c.rank!== 10), cardId: c.id, cant: c.rank === 10})).join('')
: '<span class="hint">手札なし</span>';
if (a && a.kind === 'play') {
$('myHand').querySelectorAll('.pickable').forEach(el => el.addEventListener('click', () => {
send({ type: 'play', cardId: el.dataset.card});
}));
}

// 右: 履歴とログ
$('historyList').innerHTML = S.history.map(h => `<div class="hitem"><span class="htitle">#${h.turnNo} ${esc(h.playerName)} → ${esc(cname(h.rank))}</span><br>${esc(h.text)}</div>`).join('') || '<div class="hint">まだないよ</div>';
$('logBox').innerHTML = S.log.map(l => `<div class="li">${esc(l.text)}</div>`).join('');
$('logBox').scrollTop = $('logBox').scrollHeight;

renderSecret();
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
if (a.kind === 'play') { el.innerHTML = '<p class="hint">下の自分の手札から出すカードをクリックしてね。英雄 (10) は自分からは出せないよ。</p>'; return;}
if (a.kind === 'target') {
const card = a.cardRank;
el.innerHTML = `<div class="hint">出すカード: <b>${esc(cname(card))}</b> — ${esc(CARDS[card].desc)}</div><h3>誰に使う?</h3>` +
S.players.filter(p => p.alive && p.id!== S.youId).map(p => `<button class="btn targetbtn" data-target="${p.id}"><span>${esc(p.name)} さん</span><span class="rem">${p.guarded? '守護中 (効果は発動しない)': ''} 捨て札 ${p.discards.length} 枚</span></button>`).join('');
el.querySelectorAll('[data-target]').forEach(b => b.addEventListener('click', () => send({ type: 'target', playerId: b.dataset.target})));
return;
}
if (a.kind === 'guess') {
const seen = {};
for (const p of S.players) for (const r of p.discards) seen[r] = (seen[r] || 0) + 1;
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
el.querySelectorAll('.pickable').forEach(x => x.addEventListener('click', () => send({ type: 'sagePick', cardId: x.dataset.card})));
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
el.querySelectorAll('.pickable').forEach(x => x.addEventListener('click', () => send({ type: 'execPick', cardId: x.dataset.card})));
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
$('cardList').innerHTML = RANKS.map(r => `<div class="crow"><span class="rankchip rc${r}"><span class="n">${r}</span><span class="k">${esc(CARDS[r].name)}</span></span><span><b>${esc(cname(r))}</b>× ${CARDS[r].count} — ${esc(CARDS[r].desc)}</span></div>`).join('');
$('btnCreate').addEventListener('click', () => send({ type: 'create', name: $('inpName').value || 'プレイヤー'}));
$('btnJoin').addEventListener('click', () => send({ type: 'join', code: $('inpCode').value.trim().toUpperCase(), name: $('inpName').value || 'プレイヤー'}));
$('btnAddCpu').addEventListener('click', () => send({ type: 'addCpu'}));
$('btnStart').addEventListener('click', () => send({ type: 'start'}));
$('btnRename').addEventListener('click', () => send({ type: 'rename', name: $('inpMyName').value}));
connect();
