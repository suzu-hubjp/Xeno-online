'use strict';
/* ゼノ (XENO) の純粋ロジック: カード定義・デッキ構築・CPU判断。
   スペース版 (artifact slug: zeno-xeno) のルール/挙動を正として移植したもの。
   ここでは IO を持たず、プレイヤーは {id, hand, discards, guarded, alive, aiKnow}
   という形の素のオブジェクトとして扱う。 */

// rank -> {name, effect, count, desc}
const CARDS = {
  1: { name: '少年', effect: '革命', count: 2, desc: '1枚目は何も起きない。2枚目が出たら皇帝と同じ公開処刑（ただし英雄は転生できる）' },
  2: { name: '兵士', effect: '捜査', count: 2, desc: '相手1人とカードの種類を指名し、当たれば相手は脱落。英雄を当てた場合は転生する' },
  3: { name: '占師', effect: '透視', count: 2, desc: '相手1人の手札を自分だけが見る' },
  4: { name: '乙女', effect: '守護', count: 2, desc: '次の自分の番まで、他プレイヤーの効果を受けない' },
  5: { name: '死神', effect: '疫病', count: 2, desc: '相手に1枚引かせ、2枚を混ぜて裏向きで1枚選んで捨てさせる。英雄が捨てられたら転生' },
  6: { name: '貴族', effect: '対決', count: 2, desc: '相手と手札を見せ合い、小さい方が脱落。同点は両方脱落' },
  7: { name: '賢者', effect: '選択', count: 2, desc: '次の自分の番、山札から3枚引いて1枚選び、残りを戻してシャッフル' },
  8: { name: '精霊', effect: '交換', count: 2, desc: '相手1人と手札を交換する' },
  9: { name: '皇帝', effect: '公開処刑', count: 1, desc: '相手に1枚引かせ、2枚を公開して1枚選んで捨てさせる。英雄は転生できず脱落' },
  10: { name: '英雄', effect: '潜伏・転生', count: 1, desc: '自分からは出せない。兵士・少年・死神で捨てさせられたら転生札で復活、皇帝では脱落' },
};
const RANKS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const cname = rank => `${rank} ${CARDS[rank].name}`;

let uidSeq = 1;
function mkCard(rank) { return { id: uidSeq++, rank, known: false }; }

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

/* 通常デッキ: 全18枚をシャッフルして返す */
function buildDeck() {
  const deck = [];
  for (const r of RANKS) for (let i = 0; i < CARDS[r].count; i++) deck.push(mkCard(r));
  return shuffle(deck);
}

/* テスト用の固定デッキ。
   order[0] = 転生札, order[1..n] = 各プレイヤーの初期手札 (席順),
   order[n+1..] = 山札 (この順に引かれる)。戻り値の deck は pop() で引く前提で逆順にしてある。 */
function buildRigged(order, playerCount) {
  const all = order.map(r => mkCard(r));
  const rebirthCard = all[0];
  const hands = [];
  for (let i = 0; i < playerCount; i++) hands.push([all[1 + i]]);
  const deck = all.slice(1 + playerCount).reverse();
  return { rebirthCard, hands, deck };
}

/* 場に出た少年 (rank1) の枚数 */
function boysOut(players) {
  let n = 0;
  for (const p of players) for (const c of p.discards) if (c.rank === 1) n++;
  return n;
}

/* ---------------- CPU ---------------- */
function aliveOpponents(players, p) { return players.filter(x => x.alive && x.id !== p.id); }

function cpuKnownRank(cpu, target) {
  if (target.hand.length && target.hand[0].known) return target.hand[0].rank;
  const m = cpu.aiKnow || {};
  return m[target.id] != null ? m[target.id] : null;
}

function unseenCounts(players, cpu) {
  const seen = {};
  for (const pl of players) for (const c of pl.discards) seen[c.rank] = (seen[c.rank] || 0) + 1;
  for (const c of cpu.hand) seen[c.rank] = (seen[c.rank] || 0) + 1;
  const rem = {};
  for (const r of RANKS) rem[r] = Math.max(0, CARDS[r].count - (seen[r] || 0));
  return rem;
}

function pickTargetCpu(players, cpu, mode) {
  const opps = aliveOpponents(players, cpu);
  const open = opps.filter(t => !t.guarded);
  const pool = open.length ? open : opps;
  if (!pool.length) return null;
  if (mode === 'weakest') {
    let bestT = null, bestV = 99;
    for (const t of pool) { const k = cpuKnownRank(cpu, t); if (k !== null && k < bestV) { bestV = k; bestT = t; } }
    if (bestT) return bestT;
  }
  if (mode === 'strongest') {
    let bestT = null, bestV = -1;
    for (const t of pool) { const k = cpuKnownRank(cpu, t); if (k !== null && k > bestV) { bestV = k; bestT = t; } }
    if (bestT) return bestT;
  }
  if (mode === 'known') {
    const known = pool.filter(t => cpuKnownRank(cpu, t) !== null);
    if (known.length) return known[Math.floor(Math.random() * known.length)];
  }
  if (mode === 'unknown') {
    const unk = pool.filter(t => cpuKnownRank(cpu, t) === null);
    if (unk.length) return unk[Math.floor(Math.random() * unk.length)];
  }
  return pool[Math.floor(Math.random() * pool.length)];
}

/* CPUが出すカードを決める (スペース版 cpuDecide の移植) */
function cpuDecide(players, deck, cpu) {
  const opps = aliveOpponents(players, cpu);
  const allGuarded = opps.length > 0 && opps.every(t => t.guarded);
  const isSecondBoyNext = boysOut(players) === 1;
  const playable = cpu.hand.filter(c => c.rank !== 10);
  let best = null;
  for (const card of playable) {
    const other = cpu.hand.find(c => c.id !== card.id);
    const otherRank = other ? other.rank : 0;
    let score = Math.random() * 1.2;
    switch (card.rank) {
      case 1: score += isSecondBoyNext ? 8 : 2.2; if (allGuarded && isSecondBoyNext) score -= 6; break;
      case 2: {
        let knows = false;
        for (const t of opps) { const k = cpuKnownRank(cpu, t); if (k !== null && k !== 2) knows = true; }
        score += knows ? 9 : 3.2; if (allGuarded) score -= 6; break;
      }
      case 3: score += 3.6; if (allGuarded) score -= 5; break;
      case 4: score += otherRank >= 7 ? 5 : 3.4; break;
      case 5: score += 5.2; if (allGuarded) score -= 7; if (!deck.length) score -= 9; break;
      case 6: score += (otherRank - 5) * 1.6 + 2; if (allGuarded) score -= 7; break;
      case 7: score += deck.length >= 3 ? 4.4 : 1.2; break;
      case 8: score += otherRank <= 3 ? 6.4 : (otherRank >= 8 ? -2 : 2.4); if (allGuarded) score -= 7; break;
      case 9: score += 7.4; if (allGuarded) score -= 7; if (!deck.length) score -= 9; break;
    }
    if (!best || score > best.score) best = { card, score };
  }
  return best ? best.card : playable[0];
}

/* CPUの兵士の指名 (スペース版 cpuGuess の移植)。兵士自身 (2) は指名できない */
function cpuGuess(players, cpu, target) {
  const k = cpuKnownRank(cpu, target);
  if (k !== null && k !== 2) return k;
  const rem = unseenCounts(players, cpu);
  let bestR = 9, bestV = -1;
  for (const r of RANKS) {
    if (r === 2) continue;
    const v = rem[r] + Math.random() * 0.4;
    if (v > bestV) { bestV = v; bestR = r; }
  }
  return bestR;
}

/* CPUの賢者の選択: 一番大きい数字を選ぶ (スペース版の挙動) */
function cpuSagePick(drawn) {
  let chosen = drawn[0];
  for (const c of drawn) if (c.rank > chosen.rank) chosen = c;
  return chosen;
}

/* CPUの公開処刑/革命: 一番大きい数字を捨てさせる (スペース版の挙動) */
function cpuExecPick(hand) {
  let victim = hand[0];
  for (const c of hand) if (c.rank > victim.rank) victim = c;
  return victim;
}

module.exports = { CARDS, RANKS, cname, mkCard, shuffle, buildDeck, buildRigged, boysOut, cpuKnownRank, pickTargetCpu, cpuDecide, cpuGuess, cpuSagePick, cpuExecPick };
