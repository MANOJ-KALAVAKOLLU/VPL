// QA (no browser): auction rules, race integrity, picking, 40-player roster, pause limits,
// network/people edge cases, chat spam, payload ids, gzip + first-load budget.
// Usage: node test/qa-server.js
const { spawn } = require('child_process');
const path = require('path');
const zlib = require('zlib');
const fs = require('fs');
const { io } = require('socket.io-client');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const noId = (x, label) => assert(!JSON.stringify(x).includes('"id"'), (label || 'payload') + ' must not contain internal "id": ' + JSON.stringify(x).slice(0, 200));
const P = (name, role = 'BAT', base = 100, foreign = 0) => ({ name, role, base, foreign });

async function startServer(env = {}, noRoster = false) {
  const port = 4500 + Math.floor(Math.random() * 400);
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ADMIN_PASSWORD: 'qa-secret', DATABASE_URL: '', VPL_NEW_MS: '60000', VPL_BID_MS: '60000', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json'), ...env },
    stdio: 'ignore',
  });
  for (let i = 0; i < 120; i++) {
    await sleep(50);
    try { const r = await fetch(`http://localhost:${port}/api/admin/me`); if (r.status === 401) return { port, srv, stop() { try { srv.kill(); } catch (e) {} } }; } catch (e) {}
  }
  try { srv.kill(); } catch (e) {}
  throw new Error('server did not start');
}
async function adminApi(port, method, url, body, cookie) {
  const r = await fetch(`http://localhost:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j, cookie: r.headers.get('set-cookie') };
}
async function setRoster(port, players) {
  const login = await adminApi(port, 'POST', '/api/admin/login', { password: 'qa-secret' });
  assert(login.status === 200, 'admin login');
  const cookie = login.cookie.split(';')[0];
  const list = await adminApi(port, 'GET', '/api/admin/players', undefined, cookie);
  for (const p of list.body.players) { const d = await adminApi(port, 'DELETE', '/api/admin/players?name=' + encodeURIComponent(p.name), undefined, cookie); assert(d.status === 200, 'delete ' + p.name); }
  for (const p of players) { const a = await adminApi(port, 'POST', '/api/admin/players', p, cookie); assert(a.status === 200, 'add ' + p.name + ': ' + JSON.stringify(a.body)); }
  return cookie;
}

class Client {
  constructor(port, name, token) {
    this.name = name; this.token = token; this.port = port; this.seat = -1; this.state = null; this.stateAt = 0;
    this.states = []; this.events = []; this.chats = []; this.reactions = []; this.history = null; this.closed = false;
    const s = this.s = io('http://localhost:' + port, { transports: ['websocket'], forceNew: true, reconnection: false });
    s.on('me', m => { this.seat = m.seat; });
    s.on('state', x => {
      noId(x, 'state');
      this.state = x; this.stateAt = Date.now(); this.states.push({ at: this.stateAt, x });
    });
    s.on('sold', d => { noId(d, 'sold'); this.events.push({ type: 'sold', at: Date.now(), d }); });
    s.on('unsold', d => { noId(d, 'unsold'); this.events.push({ type: 'unsold', at: Date.now(), d }); });
    s.on('chat', d => { this.events.push({ type: 'chat', at: Date.now(), d }); this.chats.push(d); });
    s.on('reaction', d => { this.events.push({ type: 'reaction', at: Date.now(), d }); this.reactions.push(d); });
    s.on('history', h => { this.history = h; });
  }
  connect() { return new Promise((res, rej) => { if (this.s.connected) return res(); this.s.on('connect', res); this.s.on('connect_error', rej); }); }
  join(name = this.name, token = this.token) { this.s.emit('join', { name, token }); }
  close() { if (this.closed) return; this.closed = true; try { this.s.close(); } catch (e) {} }
  async waitState(pred, ms = 9000, label = 'state') {
    const t0 = Date.now(); let last;
    while (Date.now() - t0 < ms) {
      try { if (this.state && pred(this.state)) return this.state; } catch (e) { last = e; }
      await sleep(6);
    }
    const s = this.state;
    throw new Error(`timeout waiting for ${label} (${this.name}): ` + JSON.stringify(s && { phase: s.phase, round: s.round, cur: s.cur && s.cur.name, lead: s.lead, paused: s.paused, pickTurn: s.pickTurn, unsold: s.unsold && s.unsold.length }) + (last ? ' ' + last.message : ''));
  }
  async waitEvent(fn, ms = 6000, label = 'event') {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { const hit = this.events.find(fn); if (hit) return hit; await sleep(8); }
    throw new Error(`timeout waiting for ${label}`);
  }
}
function bid(c, price, lot) {
  return new Promise(res => {
    let done = false; const fin = r => { if (!done) { done = true; res(r); } };
    if (lot === undefined) c.s.emit('bid', price, fin); else c.s.emit('bid', price, lot, fin);
    setTimeout(() => fin({ timeout: true }), 1600);
  });
}
async function pair(port, aName = 'Cap A', bName = 'Cap B', aTok = 'tok-a', bTok = 'tok-b') {
  const A = new Client(port, aName, aTok), B = new Client(port, bName, bTok);
  await A.connect(); await B.connect();
  A.join(); B.join();
  await A.waitState(s => s.phase === 'lobby', 3000, 'lobby');
  await sleep(40);
  A.s.emit('captain', { name: 'Alpha', color: '#38bdf8', emoji: '🦁' });
  await A.waitState(s => s.teams.length === 1, 3000, 'team 1');
  B.s.emit('captain', { name: 'Beta', color: '#a78bfa', emoji: '🐯' });
  await A.waitState(s => s.phase === 'live' && s.cur, 4000, 'live');
  await B.waitState(s => s.phase === 'live' && s.cur, 4000, 'live B');
  assert(A.seat === 0 && B.seat === 1, 'seats 0/1: ' + A.seat + '/' + B.seat);
  return { A, B };
}

// ---------------- A: concurrency + stale lot / price guards ----------------
async function sectionRaces() {
  const S = await startServer({ VPL_NEW_MS: '1800', VPL_BID_MS: '1000', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    await setRoster(S.port, [P('Race One', 'BAT', 200), P('Race Two', 'WK', 200), P('Race Three', 'AR', 200)]);
    const { A, B } = await pair(S.port);
    const V = new Client(S.port, 'Watcher', 'tok-v'); await V.connect(); V.join();
    await V.waitState(s => s.phase === 'live' && s.cur, 3000, 'V live');
    assert(V.seat === -1, 'spectator has no seat');
    const s0 = await A.waitState(s => s.phase === 'live' && s.cur && s.lot === 1, 3000, 'lot 1');
    assert(s0.teams[0].max === 8900 && s0.teams[1].max === 8900, 'start max bid 8900: ' + s0.teams[0].max);
    assert(s0.teams[0].can === true && s0.teams[1].can === true && s0.next === 200 && s0.price === 200 && s0.lead === null, 'fresh lot state');
    assert(s0.soldLog.length === 0 && s0.awards === null, 'no soldLog/awards until done');
    // spectator cannot bid
    assert((await bid(V, 200, s0.lot)).reason === 'spectator', 'spectator bid rejected');
    // two taps by the same captain at once -> exactly one accepted
    const [t1, t2] = await Promise.all([bid(A, 200, 1), bid(A, 200, 1)]);
    assert([t1, t2].filter(r => r.ok).length === 1 && [t1, t2].some(r => r.reason === 'leading'), 'double tap: one ok, one leading: ' + JSON.stringify([t1, t2]));
    let st = await A.waitState(s => s.lead === 0 && s.price === 200 && s.bids === 1, 2000, 'after double tap');
    assert(st.teams[0].why === 'leading', 'leader flagged as leading: ' + st.teams[0].why);
    assert((await bid(A, 225, st.lot)).reason === 'leading', 'leader re-bid rejected');
    // stale price and stale lot
    assert((await bid(B, 200, st.lot)).reason === 'stale', 'stale price rejected');
    assert((await bid(B, 225, st.lot - 1)).reason === 'stale', 'stale lot rejected');
    assert((await bid(B, 225, null)).reason === 'stale', 'null/falsy lot from old client shape is stale');
    assert(!(await bid(A, 225, st.lot)).ok, 'leader bid at any price rejected');
    // simultaneous bids from both captains at the same price -> exactly one wins each round
    for (let round = 0; round < 6; round++) {
      st = await A.waitState(s => s.phase === 'live' && s.cur, 3000, 'live round ' + round);
      if (st.paused) break;
      const lot = st.lot, price = st.next, before = st.bids;
      if (st.lead === 0 || st.lead === 1) { await sleep(40); continue; }
      const [ra, rb] = await Promise.all([bid(A, price, lot), bid(B, price, lot)]);
      const oks = [ra, rb].filter(r => r.ok).length;
      assert(oks === 1, `round ${round}: exactly one of two simultaneous bids accepted: ` + JSON.stringify([ra, rb]));
      const loser = ra.ok ? rb : ra;
      assert(loser.reason === 'stale', 'loser told price changed: ' + JSON.stringify(loser));
      const after = await A.waitState(s => s.lot === lot && s.bids === before + 1 && s.price === price, 2000, 'after race round ' + round);
      assert(after.lead === (ra.ok ? 0 : 1), 'only the accepted bidder leads');
    }
    // after the lot sells, an old-lot bid must never land on the next player
    const soldEv = await A.waitEvent(e => e.type === 'sold', 6000, 'sold Race One');
    assert(soldEv.d.price >= 200 && soldEv.d.name, 'sold payload');
    const nextSt = await A.waitState(s => s.phase === 'live' && s.lot === 2 && s.cur, 5000, 'lot 2');
    const oldPrice = 200;
    const late = await Promise.all([bid(A, oldPrice, 1), bid(B, oldPrice, 1)]);
    assert(late.every(r => !r.ok), 'old-lot bids rejected: ' + JSON.stringify(late));
    st = await A.waitState(s => s.lot === 2, 1000, 'lot 2 stable');
    assert(st.lead === null && st.bids === 0 && st.price === st.cur.base, 'next lot untouched by old-lot bids: ' + JSON.stringify({ lead: st.lead, bids: st.bids, price: st.price }));
    assert(A.events.filter(e => e.type === 'sold').length === 1, 'only one sale recorded');
    console.log('ok: races — double tap, simultaneous bids, stale price/lot, spectator, old-lot bid never lands on next player');
    A.close(); B.close(); V.close();
  } finally { S.stop(); }
}

// ---------------- A2: bid arriving after the ring hit 0 ----------------
async function sectionBidAtZero() {
  const S = await startServer({ VPL_NEW_MS: '700', VPL_BID_MS: '400', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    await setRoster(S.port, [P('Zero One', 'BAT', 200), P('Zero Two', 'WK', 300), P('Zero Three', 'AR', 400)]);
    const { A, B } = await pair(S.port);
    for (let n = 0; n < 2; n++) {
      const st = await A.waitState(s => s.phase === 'live' && s.cur && s.cur.name.startsWith('Zero') && s.bids === 0, 3000, 'fresh lot ' + n);
      const cur = st.cur.name, lot = st.lot, price = st.next, endAt = A.stateAt + st.endsIn;
      await sleep(Math.max(0, endAt - Date.now()) + 70);
      // The client believed it still had time: bid for the lot that just ended, using its price and token.
      const r = await bid(B, price, lot);
      assert(!r.ok, 'bid after 0s is rejected: ' + JSON.stringify(r));
      const now = await A.waitState(s => s.phase !== 'live' || !s.cur || s.cur.name !== cur, 3000, 'next lot after ' + cur);
      if (now.phase === 'live') {
        assert(now.lot > lot && now.lead === null && now.bids === 0 && now.price === now.cur.base || now.lead !== 1, 'late bid did not land on next lot: ' + JSON.stringify({ lot: now.lot, lead: now.lead, bids: now.bids, price: now.price, base: now.cur.base }));
      }
    }
    console.log('ok: bid arriving after the timer hit 0 is rejected and never lands on the next player');
    A.close(); B.close();
  } finally { S.stop(); }
}

// ---------------- B1: foreign limit (8) ----------------
async function sectionForeign() {
  const S = await startServer({ VPL_NEW_MS: '220', VPL_BID_MS: '220', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    const roster = [];
    for (let i = 1; i <= 9; i++) roster.push(P('Overseas ' + i, 'BAT', 100, 1));
    roster.push(P('Local Lad', 'BAT', 100, 0));
    await setRoster(S.port, roster);
    const { A, B } = await pair(S.port);
    let pickStop = false;
    const pickLoop = setInterval(() => {
      for (const c of [A, B]) {
        const st = c.state; if (!st || st.phase !== 'pick' || st.pickTurn !== c.seat) continue;
        const t = st.teams[c.seat]; const nm = t.pickable && t.pickable[0]; if (nm) c.s.emit('pick', nm);
      }
    }, 25);
    // A buys base on every lot it is allowed to bid on; B never bids.
    let checked = false, tried = -1;
    const tEnd = Date.now() + 26000;
    while (Date.now() < tEnd && !checked) {
      const st = A.state;
      if (st && st.phase === 'live' && !st.paused && st.cur && st.lead !== 0 && st.teams[0].can && st.lot !== tried) {
        tried = st.lot; bid(A, st.teams[0].can ? st.next : 0, st.lot);
      }
      if (st && st.phase === 'live' && !st.paused && st.cur && st.teams[0].can === false && st.cur.foreign && st.teams[0].foreignCount === 8 && st.lead === null && st.bids === 0 && st.lot !== tried) {
        tried = st.lot;
        assert(st.teams[0].why === 'foreign', 'reason is foreign limit: ' + st.teams[0].why);
        const r = await bid(A, st.cur.base, st.lot);
        assert(!r.ok && r.reason === 'limit', 'bid over foreign limit rejected with limit: ' + JSON.stringify(r));
        const after = A.state;
        assert(after.teams[0].foreignCount === 8 && after.lead === null, 'no 9th foreigner added');
        checked = true;
      }
      await sleep(8);
    }
    clearInterval(pickLoop);
    assert(checked, 'foreign limit scenario reached');
    console.log('ok: foreign limit — 8 overseas max, 9th blocked with "foreign" reason even though purse allows');
    A.close(); B.close();
  } finally { S.stop(); }
}

// ---------------- B2: money rules, reserve, nobody can bid, round 2, done ----------------
async function sectionMoneyAndRound2() {
  const S = await startServer({ VPL_NEW_MS: '200', VPL_BID_MS: '200', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    await setRoster(S.port, [P('Money One', 'BAT', 5000), P('Money Two', 'BAT', 5000), P('Money Three', 'BAT', 5000), P('Money Four', 'BAT', 5000)]);
    const { A, B } = await pair(S.port);
    const seen = { reserve: false, bothStuck: false, round2: false, lots: [] };
    const tEnd = Date.now() + 20000;
    let tried = -1;
    while (Date.now() < tEnd) {
      const st = A.state;
      if (st && st.phase !== 'lobby' && st.round === 2) seen.round2 = true;
      if (st && st.phase === 'done') break;
      if (st && st.phase === 'live' && !st.paused && st.cur) {
        const cur = st.cur.name;
        if (seen.lots[seen.lots.length - 1] !== st.lot) seen.lots.push(st.lot);
        if (st.lot !== tried) {
          tried = st.lot;
          const tA = st.teams[0], tB = st.teams[1];
          if (tA.squadCount === 0 && st.lead === null && tA.can) bid(A, st.next, st.lot);
          else if (tB.squadCount === 0 && tA.squadCount >= 1 && st.lead === null && tB.can) bid(B, st.next, st.lot);
          else if (tA.squadCount >= 1 && tB.squadCount >= 1 && !tA.can && !tB.can && st.cur.base === 5000) {
            // both captains blocked at the same price (purse keeps a reserve for 12 slots)
            const whyA = tA.why, whyB = tB.why;
            assert(whyA === 'reserve' && whyB === 'reserve', 'both blocked by reserve: ' + whyA + '/' + whyB);
            assert(tA.max === 4000 && tB.max === 4000, 'max bid shown as 4000 while blocked (₹100 kept for each of the other 10 slots): ' + tA.max);
            const r = await bid(A, st.cur.base, st.lot);
            assert(!r.ok && r.reason === 'limit', 'reserve-blocked bid rejected: ' + JSON.stringify(r));
            const r2 = await bid(B, st.cur.base, st.lot);
            assert(!r2.ok && r2.reason === 'limit', 'reserve-blocked bid rejected for B: ' + JSON.stringify(r2));
            seen.reserve = true;
          }
        }
      }
      await sleep(8);
    }
    const fin = A.state;
    assert(fin.phase === 'done', 'auction finishes when neither captain can bid (no hang): ' + fin.phase);
    assert(seen.reserve, 'reserve rule observed');
    assert(fin.round === 2, 'round 2 happened: ' + fin.round);
    assert(fin.teams[0].squadCount === 1 && fin.teams[1].squadCount === 1, 'one buy each: ' + fin.teams.map(t => t.squadCount));
    assert(fin.teams[0].budget === 5000 && fin.teams[1].budget === 5000, 'each spent 5000');
    assert(fin.teams[0].max === 5000, 'max bid at done is the remaining purse: ' + fin.teams[0].max);
    const names = [...fin.teams.flatMap(t => t.squad.map(p => p.name)), ...fin.unsold.map(p => p.name)].sort();
    assert(JSON.stringify(names) === JSON.stringify(['Money Four', 'Money One', 'Money Three', 'Money Two']), 'all 4 players accounted for once at done: ' + JSON.stringify(names));
    assert(fin.unsold.length === 2, '2 unsold: ' + fin.unsold.length);
    assert(fin.soldLog.length === 2 && fin.soldLog.every(x => x.bids === 1), 'soldLog has the 2 base buys only');
    assert(fin.awards && fin.awards.costliest && fin.awards.bargain && fin.awards.war, 'awards computed: ' + JSON.stringify(fin.awards));
    noId(fin, 'final state');
    console.log('ok: reserve keeps ₹100 per needed slot (max 4000 after ₹5000 buy), nobody-can-bid lot goes unsold, round 2 re-offers unsold, all players accounted for at done');
    A.close(); B.close();
  } finally { S.stop(); }
}

// ---------------- B3: squad full (15) + short-squad picking alternation / offline / rejoin ----------------
async function sectionSquadFull() {
  const S = await startServer({ VPL_NEW_MS: '130', VPL_BID_MS: '130', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    const roster = []; for (let i = 1; i <= 16; i++) roster.push(P('Filler ' + i, 'BAT', 100));
    await setRoster(S.port, roster);
    const { A, B } = await pair(S.port);
    let full = false, tried = -1;
    const tEnd = Date.now() + 25000;
    while (Date.now() < tEnd && !full) {
      const st = A.state;
      if (st && st.phase === 'live' && !st.paused && st.cur && st.lot !== tried) {
        const tA = st.teams[0];
        if (tA.squadCount < 15 && st.lead === null && tA.can && st.bids === 0) { tried = st.lot; bid(A, st.next, st.lot); }
        else if (tA.squadCount >= 15 && st.lead === null && st.bids === 0 && st.lot !== tried) {
          tried = st.lot;
          assert(tA.squadCount === 15 && tA.squadFull !== true, 'A has 15');
          assert(tA.can === false && tA.why === 'squad_full', '15/15 -> squad_full: ' + JSON.stringify({ can: tA.can, why: tA.why }));
          const r = await bid(A, st.cur.base, st.lot);
          assert(!r.ok && r.reason === 'limit', 'bid with full squad rejected: ' + JSON.stringify(r));
          full = true;
        } else if (tA.squadCount < 15 && st.lead === null && tA.can === false) {
          // A blocked by reserve before reaching 15? (15 x 100 = 1500, never happens) — fail loudly
          throw new Error('A unexpectedly blocked at ' + tA.squadCount + ': ' + tA.why);
        }
      }
      await sleep(6);
    }
    assert(full, 'A reached 15 players and squad_full was enforced');
    // B is short (0 players) and the leftover lot (unsold in round 2) fits B, so the auction enters pick phase for B.
    const stPick = await A.waitState(s => s.phase === 'pick', 6000, 'pick phase for B');
    assert(stPick.pickTurn === 1 && stPick.teams[1].online && stPick.teams[1].pickable.length === 1 && stPick.teams[0].pickable.length === 0, 'B gets the pick turn and sees the 1 leftover: ' + JSON.stringify({ pickTurn: stPick.pickTurn, pickable: stPick.teams[1].pickable }));
    assert(B.state.phase === 'pick' && B.state.pickTurn === 1, 'B client sees pick phase');
    B.s.emit('pick', stPick.teams[1].pickable[0]);
    const st = await A.waitState(s => s.phase === 'done', 4000, 'done after B picks the leftover');
    const tA = st.teams[0], tB = st.teams[1];
    assert(tA.squadCount === 15 && tB.squadCount === 1, 'final squads 15 + 1: ' + tA.squadCount + '/' + tB.squadCount);
    assert(st.unsold.length === 0 && st.soldLog.length === 16, 'nothing unsold, 16 logged: ' + st.unsold.length + '/' + st.soldLog.length);
    const names = [...st.teams.flatMap(t => t.squad.map(p => p.name)), ...st.unsold.map(p => p.name)];
    assert(names.length === 16 && new Set(names).size === 16, 'all 16 players accounted for once (squads + unsold): ' + names.length + ' unique ' + new Set(names).size);
    console.log('ok: squad full at 15 blocks bidding, leftover lot goes unsold then pick phase hands it to the short captain at base price, all 16 players accounted for once');
    A.close(); B.close();
  } finally { S.stop(); }
}

async function sectionPicking() {
  const S = await startServer({ VPL_NEW_MS: '160', VPL_BID_MS: '160', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    await setRoster(S.port, [P('Pick One', 'BAT', 100), P('Pick Two', 'WK', 100), P('Pick Three', 'AR', 100), P('Pick Four', 'FAST', 100), P('Pick Five', 'SPIN', 100), P('Pick Six', 'BAT', 100)]);
    const { A, B } = await pair(S.port);
    // A buys the first 2 lots, B buys the 3rd, the other 3 go unsold -> round 2 -> unsold -> pick phase
    let tried = -1, aBuys = 0, bBuys = 0;
    const tEnd = Date.now() + 20000;
    while (Date.now() < tEnd) {
      const st = A.state;
      if (!st || st.phase !== 'live' || st.paused || !st.cur) { if (st && st.phase === 'pick') break; await sleep(6); continue; }
      if (st.lot !== tried && st.lead === null && st.bids === 0) {
        tried = st.lot;
        if (aBuys < 2 && st.round === 1) { if (await bid(A, st.cur.base, st.lot).then(r => r.ok)) aBuys++; }
        else if (bBuys < 1 && st.round === 1) { if (await bid(B, st.cur.base, st.lot).then(r => r.ok)) bBuys++; }
      }
      await sleep(6);
    }
    let st = await A.waitState(s => s.phase === 'pick', 6000, 'pick phase');
    await B.waitState(s => s.phase === 'pick', 3000, 'pick phase B');
    noId(st, 'pick state');
    assert(st.teams[0].squadCount === 2 && st.teams[1].squadCount === 1, 'short squads 2/1: ' + st.teams[0].squadCount + '/' + st.teams[1].squadCount);
    assert(st.unsold.length === 3, '3 unsold offered at base price: ' + st.unsold.length);
    assert(st.pickTurn === 0, 'A picks first: ' + st.pickTurn);
    const A0 = st.teams[0], B0 = st.teams[1];
    assert(A0.pickable.length === 3 && A0.pickable.every(n => st.unsold.some(u => u.name === n)), 'A sees the 3 pickable names');
    assert(B0.pickable.length === 0, 'B sees no pickable names on A\'s turn');
    const first = A0.pickable[0];
    // non-turn captain and bogus names are ignored
    B.s.emit('pick', first); A.s.emit('pick', 'Nobody At All');
    await sleep(120);
    st = A.state;
    assert(st.phase === 'pick' && st.pickTurn === 0 && st.unsold.length === 3 && st.teams[0].squadCount === 2, 'picks from wrong captain or unknown name ignored');
    // A picks -> turn alternates to B, at base price, logged with 0 bids
    A.s.emit('pick', first);
    st = await A.waitState(s => s.teams[0].squadCount === 3, 2000, 'A pick');
    assert(st.pickTurn === 1 && st.unsold.length === 2 && st.teams[1].pickable.length === 2 && st.teams[0].pickable.length === 0, 'turn alternates to B after A picks: ' + st.pickTurn);
    const log = st.soldLog[st.soldLog.length - 1];
    assert(log.name === first && log.price === 100 && log.base === 100 && log.bids === 0 && log.teamIndex === 0, 'pick logged at base price with 0 bids: ' + JSON.stringify(log));
    noId(log, 'soldLog pick entry');
    // B drops offline mid-pick: turn must fall back to A (never stuck)
    B.close();
    st = await A.waitState(s => s.teams[1].online === false && s.pickTurn === 0, 2000, 'turn falls back to A when B goes offline');
    assert(st.teams[0].pickable.length === 2, 'A can pick while B is offline');
    const second = st.teams[0].pickable[0];
    A.s.emit('pick', second);
    st = await A.waitState(s => s.teams[0].squadCount === 4, 2000, 'A picks again while B offline');
    assert(st.pickTurn === 0 && st.unsold.length === 1 && st.teams[0].pickable.length === 1, 'A keeps the turn while B is offline (no deadlock): ' + st.pickTurn);
    // B reconnects (new tab, same token): must NOT steal the turn from A; after A picks, turn goes to B if it can pick
    const B2 = new Client(S.port, 'Cap B', 'tok-b'); await B2.connect(); B2.join();
    await B2.waitState(s => s.phase === 'pick', 3000, 'B2 pick');
    st = await A.waitState(s => s.teams[1].online === true, 2000, 'B back online');
    assert(st.pickTurn === 0 && B2.seat === 1, 'rejoin keeps the playable turn with A: pickTurn=' + st.pickTurn + ' seat=' + B2.seat);
    const third = st.teams[0].pickable[0];
    A.s.emit('pick', third);
    st = await A.waitState(s => s.phase === 'done', 3000, 'done after last unsold picked');
    assert(st.teams[0].squadCount === 5 && st.teams[1].squadCount === 1, 'final 5 + 1: ' + st.teams[0].squadCount + '/' + st.teams[1].squadCount);
    assert(st.unsold.length === 0 && st.soldLog.length === 6 && st.pickTurn === null, 'unsold consumed, 6 in soldLog, pickTurn cleared');
    const picks = st.soldLog.filter(x => x.bids === 0);
    assert(picks.length === 3 && picks.every(x => x.price === x.base && x.team === 'Alpha'), '3 base-price picks by Alpha logged');
    assert(st.awards && st.awards.costliest && st.awards.costliest.name && st.awards.war, 'awards include picks: ' + JSON.stringify(st.awards));
    noId(st, 'done state after pick');
    console.log('ok: short-squad picking — alternates captains, wrong-turn/bogus picks ignored, offline turn falls back, rejoin never steals, base price, logs + awards, ends done');
    A.close(); B2.close();
  } finally { S.stop(); }
}

// ---------------- B4: pause limits (2 each), auto-resume, offline holds pause, cancel ----------------
async function sectionPause() {
  const S = await startServer({ VPL_NEW_MS: '5000', VPL_BID_MS: '3000', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json'), VPL_PAUSE_MS: '380', VPL_CANCEL_MS: '700' });
  try {
    await setRoster(S.port, [P('Pause One', 'BAT', 200), P('Pause Two', 'WK', 200)]);
    const { A, B } = await pair(S.port);
    await A.waitState(s => s.phase === 'live' && s.cur && s.teams[0].pauses === 2, 3000, 'start');
    for (let n = 1; n <= 2; n++) {
      A.s.emit('pause');
      let st = await A.waitState(s => s.paused && s.paused === 'Alpha', 2000, 'paused ' + n);
      assert(st.teams[0].pauses === 2 - n, 'pause count decremented: ' + st.teams[0].pauses);
      assert((await bid(B, st.next, st.lot)).reason === 'paused', 'bid rejected while paused');
      st = await A.waitState(s => !s.paused, 3000, 'auto resume ' + n);
      assert(st.teams[0].pauses === 2 - n, 'count stays after auto resume');
    }
    // third pause is refused (still 2 pauses spent)
    A.s.emit('pause'); await sleep(160);
    assert(A.state.paused === null && A.state.teams[0].pauses === 0, 'third pause refused: ' + JSON.stringify({ paused: A.state.paused, pauses: A.state.teams[0].pauses }));
    // a captain leaving auto-pauses and the auto-pause timer must NOT resume while they are offline
    B.close();
    let st = await A.waitState(s => !!s.paused && s.teams[1].online === false, 2000, 'auto pause on disconnect');
    assert(st.paused === 'Beta' && st.canResume === false && st.teams[1].online === false, 'pause names the missing team and resume stays locked: ' + JSON.stringify({ paused: st.paused, canResume: st.canResume, online: st.teams.map(t => t.online) }));
    const pausedAt = Date.now();
    // cancel is refused right after the disconnect (inside the grace window)
    A.s.emit('cancel'); await sleep(100);
    assert(A.state.paused && A.state.teams.length === 2, 'cancel refused before the cancel window');
    // the auto-pause timer (VPL_PAUSE_MS) must NOT resume while the captain is still offline
    await sleep(800);
    st = A.state;
    assert(st.paused && st.teams[1].online === false, 'pause still held after auto-resume time while captain offline: ' + st.paused);
    assert(st.pauseLeft === null, 'pauseLeft null for offline hold');
    assert(Date.now() >= pausedAt + 800, 'waited past the cancel window');
    // cancel is accepted once the offline wait has elapsed
    await sleep(350);
    A.s.emit('cancel');
    await A.waitState(s => s.phase === 'lobby' && s.teams.length === 0, 2500, 'reset to lobby after cancel');
    assert(A.seat === -1, 'seat cleared after reset');
    console.log('ok: 2 pauses per captain, auto-resume, bids blocked while paused, disconnect pause never auto-resumes, cancel refused early and accepted after the wait');
    A.close();
  } finally { S.stop(); }
}

// ---------------- D: people & network edge cases ----------------
async function sectionPeople() {
  const S = await startServer({ VPL_NEW_MS: '8000', VPL_BID_MS: '8000', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    await setRoster(S.port, [P('People One', 'WK-BAT', 200), P('People Two', 'BAT', 200)]);
    // A joins with a long emoji name (20 code points clip) containing HTML
    const rawName = '😀'.repeat(12) + '<img src=x onerror=alert(1)>';
    const A = new Client(S.port, 'A', 'tok-a'); await A.connect();
    A.join(rawName, 'tok-a');
    await A.waitState(s => s.phase === 'lobby', 3000, 'lobby');
    await sleep(60);
    A.s.emit('captain', { name: '<b>Bold</b> & "Co" 🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁🦁', color: 'javascript:alert(1)', emoji: '<script>' });
    let st = await A.waitState(s => s.teams.length === 1, 3000, 'team 1');
    const t0 = st.teams[0];
    assert(Array.from(t0.name).length <= 20 && Array.from(t0.cap).length <= 20, 'captain + team names clipped to 20 code points: ' + t0.name + ' / ' + t0.cap);
    assert(!/[\uD800-\uDFFF]$/.test(t0.name.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')) && !/[\uD800-\uDFFF]$/.test(t0.cap.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), 'no split surrogate at clip boundary');
    assert(t0.name.startsWith('<b>Bold</b> & "Co"') , 'HTML/emoji name kept as inert text: ' + t0.name);
    assert(t0.color === '#2ee08b' && t0.emoji === '🦁', 'bad colour/emoji fall back to defaults: ' + t0.color + ' ' + t0.emoji);
    noId(st, 'lobby state');
    // same nickname as the captain, different token: spectator only, never the captain seat
    const X = new Client(S.port, 'X', 'tok-x'); await X.connect(); X.join(rawName, 'tok-x');
    await X.waitState(s => s.teams.length === 1, 3000, 'X lobby'); await sleep(50);
    assert(X.seat === -1, 'same nickname does not take the captain seat');
    // two tabs with the same token: both are the captain; closing one keeps the seat online
    const T = new Client(S.port, 'T', 'tok-a'); await T.connect(); T.join(rawName, 'tok-a');
    await T.waitState(s => s.phase === 'lobby', 3000, 'tab 2'); await sleep(50);
    assert(T.seat === 0 && A.seat === 0, 'both tabs share seat 0');
    T.close(); await sleep(150);
    st = A.state; assert(st.teams[0].online === true, 'closing one of two tabs keeps captain online');
    // second captain in
    const B = new Client(S.port, 'Cap B', 'tok-b'); await B.connect(); B.join('Cap B', 'tok-b');
    await B.waitState(s => s.phase === 'lobby', 3000, 'B lobby'); await sleep(40);
    B.s.emit('captain', { name: 'Beta', color: '#ff7070', emoji: '🐯' });
    st = await A.waitState(s => s.phase === 'live' && s.cur, 4000, 'live');
    assert(A.seat === 0 && B.seat === 1, 'captains seated 0/1');
    assert(st.cur.role === 'WK-BAT' || st.cur.role === 'BAT', 'WK-BAT role reaches clients unchanged');
    // third person tries to become a captain while the auction is live
    const C = new Client(S.port, 'Cap C', 'tok-c'); await C.connect(); C.join('Cap C', 'tok-c');
    await C.waitState(s => s.phase === 'live', 3000, 'C live'); await sleep(40); C.s.emit('captain', { name: 'Gamma' }); await sleep(150);
    assert(C.seat === -1 && A.state.teams.length === 2 && A.state.teams[1].name === 'Beta', 'third person cannot take a captain seat (live)');
    // spectator joining mid-auction sees the full current state and can react but not bid/pick
    assert(C.state.cur && C.state.teams.length === 2 && C.state.teams[0].name && C.state.price === C.state.cur.base, 'mid-auction spectator gets live state');
    C.s.emit('react', '🔥'); await A.waitEvent(e => e.type === 'reaction' && e.d.from === 'Cap C' && e.d.emoji === '🔥', 2000, 'spectator reaction');
    assert((await bid(C, C.state.next, C.state.lot)).reason === 'spectator', 'spectator cannot bid');
    // refresh / lock / app switch: a fresh socket with the same token restores the seat and state
    const A2 = new Client(S.port, 'A', 'tok-a'); await A2.connect(); A2.join(rawName, 'tok-a');
    await A2.waitState(s => s.phase === 'live' && s.cur, 3000, 'refreshed A live');
    await sleep(60);
    assert(A2.seat === 0 && A2.state.teams[0].name === t0.name && A2.state.lot === A.state.lot, 'refreshed tab restores seat + state');
    const hist = await A.waitState(s => s.phase === 'live', 1000, 'hist');
    assert(A2.history !== null, 'join replays chat history');
    // chat: HTML stored raw (client escapes), emoji-safe 200 clip, 700ms gap + burst cap
    C.s.emit('chat', '<img src=x onerror=alert(2)> hi');
    await sleep(60);
    C.s.emit('chat', 'too fast (should be dropped)');
    await sleep(760);
    assert(C.chats.length >= 1 && C.chats[0].text.startsWith('<img src=x'), 'chat HTML kept raw for client escaping: ' + JSON.stringify(C.chats[0]));
    assert(!C.chats.some(m => m.text.includes('too fast')), 'chat within 700ms gap dropped');
    const emojiMsg = '😀'.repeat(210);
    C.s.emit('chat', emojiMsg);
    await sleep(120);
    const big = C.chats.find(m => m.text.startsWith('😀'));
    assert(big && Array.from(big.text).length === 200, 'chat clipped to 200 code points: ' + (big && Array.from(big.text).length));
    assert(!/[\uD800-\uDFFF]/.test(big.text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), 'chat clip never splits a surrogate pair');
    // burst cap: keep posting every 760ms; at most 6 messages inside any 8s window
    for (let i = 0; i < 7; i++) { await sleep(760); C.s.emit('chat', 'burst #' + i); }
    await sleep(100);
    const recent = C.chats.filter(m => m.text.startsWith('burst #')).map(m => m.text);
    assert(recent.length >= 3 && recent.length < 7, 'burst cap drops messages past 6 per 8s (first msg + big msg took 2 slots): ' + JSON.stringify(recent));
    st = A.state;
    assert(A.state.teams[0].online === true && A.state.teams[1].online === true, 'both captains online');
    // disconnect the real captain (both A sockets closed) -> auto pause; spectator still sees it
    A.close(); A2.close();
    st = await B.waitState(s => s.paused && s.teams[0].online === false, 2500, 'A offline -> pause');
    assert(st.paused === st.teams[0].name, 'pause names the team that left: ' + JSON.stringify({ paused: st.paused, name: st.teams[0].name }));
    // A returns with a new socket: back in seat 0, online; both captains online again -> Resume button works
    const A3 = new Client(S.port, 'A', 'tok-a'); await A3.connect(); A3.join(rawName, 'tok-a');
    st = await B.waitState(s => s.teams[0].online === true && s.teams.every(t => t.online), 3000, 'A back online');
    assert(A3.seat === 0 && st.phase === 'live' && !!st.paused, 'A back in seat 0, pause held until someone taps Resume');
    A3.s.emit('resume');
    st = await B.waitState(s => !s.paused, 3000, 'resumed after reconnect');
    assert(st.phase === 'live' && st.cur, 'auction resumes with both captains back');
    console.log('ok: people/network — long emoji+HTML names clipped safely, same nickname, third person, two tabs, mid-auction spectator, refresh restores seat+state, chat gap+burst cap+emoji-safe clip, leave/return resumes');
    B.close(); C.close(); A3.close();
  } finally { S.stop(); }
}

// ---------------- E: real 40-player roster appears exactly once; WK-BAT; first-load budget ----------------
const REAL_ROSTER = require('../players.js');
async function sectionRoster() {
  assert(REAL_ROSTER.length === 40, 'players.js has 40 players: ' + REAL_ROSTER.length);
  const wkbat = REAL_ROSTER.filter(p => p.role === 'WK-BAT');
  assert(wkbat.length === 6, '6 WK-BAT players in the roster: ' + wkbat.length);
  const S = await startServer({ VPL_NEW_MS: '120', VPL_BID_MS: '120', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    await setRoster(S.port, REAL_ROSTER.map(({ id, ord, ...p }) => p));   // this section wants the real 40, not a leftover file
    const { A, B } = await pair(S.port);
    // Bots: both bid base on every lot they can; both pick first pickable in pick phase.
    const pickLoop = setInterval(() => {
      for (const c of [A, B]) {
        const st = c.state; if (!st || st.phase !== 'pick' || st.pickTurn !== c.seat) continue;
        const t = st.teams[c.seat]; const nm = t.pickable && t.pickable[0]; if (nm) c.s.emit('pick', nm);
      }
    }, 20);
    const tiers = new Map(); // round: [names in order]
    let lastLot = -1;
    const tEnd = Date.now() + 60000;
    const tried = [new Set(), new Set()];
    while (Date.now() < tEnd) {
      const st = A.state;
      if (!st) { await sleep(5); continue; }
      if (st.phase === 'done') break;
      if (st.phase === 'live' && st.cur && st.lot !== lastLot) {
        lastLot = st.lot;
        if (!tiers.has(st.round)) tiers.set(st.round, []);
        tiers.get(st.round).push(st.cur.name);
      }
      if (st.phase === 'live' && !st.paused && st.cur && st.lead === null && st.bids === 0) {
        for (const [i, c] of [[0, A], [1, B]]) {
          const t = st.teams[i];
          if (t.can && !tried[i].has(st.lot)) { tried[i].add(st.lot); bid(c, st.cur.base, st.lot); }
        }
      }
      await sleep(6);
    }
    clearInterval(pickLoop);
    const fin = A.state;
    assert(fin.phase === 'done', 'full roster auction finishes: ' + fin.phase);
    const sold = fin.teams.flatMap(t => t.squad.map(p => p.name));
    const unsold = fin.unsold.map(p => p.name);
    const all = [...sold, ...unsold];
    const rosterNames = REAL_ROSTER.map(p => p.name);
    assert(all.length === 40 && new Set(all).size === 40, 'squads + unsold = 40 unique players: ' + all.length + ' / ' + new Set(all).size);
    assert(rosterNames.every(n => all.includes(n)) && all.every(n => rosterNames.includes(n)), 'squads + unsold are exactly the 40 roster players');
    assert(fin.soldLog.length === sold.length, 'soldLog has one entry per sold player: ' + fin.soldLog.length + ' vs ' + sold.length);
    assert(new Set(fin.soldLog.map(x => x.name)).size === fin.soldLog.length, 'no player sold twice');
    // Round 1 offers each player at most once. The auction may stop early once both squads are full (30 sold),
    // in which case the lots never offered must still be listed as unsold (covered by the 40-unique check above).
    const r1 = tiers.get(1) || [];
    assert(r1.length === 30 ? sold.length === 30 : r1.length === 40, 'round 1 offers all 40 players, or stops at 30 sold with both squads full: ' + r1.length + ' lots, ' + sold.length + ' sold');
    assert(new Set(r1).size === r1.length && r1.every(n => rosterNames.includes(n)), 'round 1 never offers the same player twice: ' + r1.length + ' lots, ' + new Set(r1).size + ' unique');
    const leftovers = unsold.filter(n => !r1.includes(n));
    assert(r1.length + leftovers.length === 40, 'every roster player was either offered as a lot or listed unsold at the end: ' + r1.length + ' + ' + leftovers.length);
    if (r1.length === 40) {
      const r1unsold = r1.filter(n => !sold.includes(n));
      const r2 = tiers.get(2) || [];
      assert(r2.length === r1unsold.length && new Set(r2).size === r2.length && r2.every(n => r1unsold.includes(n)), 'round 2 re-offers exactly the round-1 unsold players, once each (' + r2.length + ' of ' + r1unsold.length + ')');
    } else {
      assert(fin.teams.every(t => t.squadCount === 15), 'early finish only when both squads are full (15 each): ' + fin.teams.map(t => t.squadCount));
      assert(tiers.get(2) === undefined, 'no round 2 needed when both squads fill in round 1');
    }
    // WK-BAT preserved end-to-end: whichever of the 6 keepers were sold keep the raw role, the rest are unsold.
    const wkInLog = fin.soldLog.filter(x => wkbat.some(w => w.name === x.name));
    const wkUnsold = fin.unsold.filter(x => wkbat.some(w => w.name === x.name));
    assert(wkInLog.every(x => x.role === 'WK-BAT') && wkUnsold.every(x => x.role === 'WK-BAT'), 'raw WK-BAT role preserved on sold + unsold payloads: ' + JSON.stringify([...wkInLog, ...wkUnsold].map(x => [x.name, x.role])));
    for (const w of wkbat) assert(wkInLog.some(x => x.name === w.name) || wkUnsold.some(x => x.name === w.name), 'WK-BAT keeper is sold or unsold: ' + w.name);
    assert(wkInLog.length + wkUnsold.length === 6, 'all 6 WK-BAT players accounted for (sold or unsold): ' + wkInLog.length + ' + ' + wkUnsold.length);
    assert(fin.soldLog.every(x => ['BAT', 'WK', 'WK-BAT', 'FAST', 'SPIN', 'AR'].includes(x.role)), 'only valid roles in soldLog');
    noId(fin, '40-roster final state');
    console.log(`ok: 40-player roster — round 1 offered ${r1.length} lots with no repeats (${leftovers.length} unoffered lots carried into unsold when both squads filled), squads+unsold = 40 unique (${sold.length} sold + ${unsold.length} unsold: ${unsold.length - leftovers.length} round-1/2 unsold + ${leftovers.length} never offered), 6 WK-BAT accounted for (${wkInLog.length} sold + ${wkUnsold.length} unsold) with the raw role intact`);
    console.log('  squads: ' + fin.teams.map(t => `${t.name} ${t.squadCount}/15 spent ₹${10000 - t.budget}`).join(' | '));
    A.close(); B.close();
  } finally { S.stop(); }
}

// ---------------- F: store/static + first-load size ----------------
// ---------------- E1: 3-second "next up" preview between players ----------------

async function sectionPreview() {
  const S = await startServer({ VPL_NEW_MS: '500', VPL_BID_MS: '500', VPL_PREVIEW_MS: '600' });
  try {
    await setRoster(S.port, [P('Prev One', 'BAT', 100), P('Prev Two', 'BAT', 100), P('Prev Three', 'SPIN', 100)]);
    const { A, B } = await pair(S.port);
    let st = await A.waitState(s => s.phase === 'live' && s.cur, 4000, 'first lot');
    assert(st.preview === null && st.lot === 1, 'the very first lot starts straight away, no preview: ' + JSON.stringify({ preview: st.preview, lot: st.lot }));
    assert(st.endsIn > 0 && st.endsIn <= 500, 'server-synced opening window: ' + st.endsIn);
    const first = st.cur.name;
    assert((await bid(A, st.cur.base, st.lot)).ok, 'A opens the first lot at base');
    st = await A.waitState(s => s.preview && s.cur === null, 4000, 'preview before the next lot');
    const nxt = st.preview.name;
    assert(nxt && nxt !== first && st.preview.base >= 100 && !('id' in st.preview), 'preview names the next player + base, no internal id: ' + JSON.stringify(st.preview));
    assert(st.endsIn > 0 && st.endsIn <= 600, 'preview counts down on the server clock: ' + st.endsIn);
    assert((await bid(A, st.preview.base, st.lot + 1)).reason === 'closed', 'bids are rejected during the preview');
    st = await A.waitState(s => s.cur && s.cur.name === nxt, 3000, 'lot opens after the preview');
    assert(st.preview === null && st.price === st.cur.base && st.bids === 0, 'preview clears when bidding opens: ' + JSON.stringify({ preview: st.preview, price: st.price, bids: st.bids }));
    assert(st.lot === 2, 'lot counter only ticks when the lot really starts: ' + st.lot);
    console.log('ok: preview — a short "next up" beat between players (name + base, bids rejected, server-synced countdown), first lot starts immediately');
    A.close(); B.close();
  } finally { S.stop(); }
}

// ---------------- E2: never stuck — resume after the grace, cancel later, abandoned game resets ----------------

async function sectionNeverStuck() {
  const S = await startServer({ VPL_NEW_MS: '60000', VPL_BID_MS: '60000', VPL_PAUSE_MS: '350', VPL_RESUME_MS: '450', VPL_CANCEL_MS: '700', VPL_ABANDON_MS: '900' });
  try {
    await setRoster(S.port, [P('Stay One', 'BAT', 100), P('Stay Two', 'BAT', 100)]);
    const { A, B } = await pair(S.port);
    let st = await A.waitState(s => s.phase === 'live' && s.cur, 4000, 'live');
    B.close();
    st = await A.waitState(s => s.paused && s.teams[1].online === false, 3000, 'pause when B leaves');
    assert(st.canResume === false && st.paused === 'Beta', 'pause names the team that left and resume stays locked inside the grace period: ' + JSON.stringify({ paused: st.paused, canResume: st.canResume }));
    st = await A.waitState(s => !s.paused, 6000, 'the auction picks itself up once the captain has been gone past the grace period');
    assert(st.phase === 'live' && !!st.cur && st.teams[1].online === false, 'auction continues with one captain away: ' + JSON.stringify({ phase: st.phase, cur: st.cur && st.cur.name }));
    // the captain who is still there can pause and resume by hand while the other is away
    A.s.emit('pause');
    st = await A.waitState(s => !!s.paused, 2000, 'manual pause by the captain who stayed');
    A.s.emit('resume');
    st = await A.waitState(s => !s.paused, 3000, 'manual resume with the other captain away');
    // cancel once the missing captain is past the cancel window
    const spec = new Client(S.port, 'Spec', 'tok-spec'); await spec.connect(); spec.join();
    await sleep(300);
    A.s.emit('pause');
    st = await A.waitState(s => !!s.paused, 2000, 'paused for the cancel check');
    await sleep(1000);
    A.s.emit('cancel');
    st = await A.waitState(s => s.phase === 'lobby' && s.teams.length === 0, 4000, 'cancel after the cancel window resets');
    assert(st.phase === 'lobby' && st.teams.length === 0, 'cancel accepted once the missing captain is past the window');
    // abandoned game: both captains gone, only a spectator watching -> the server resets itself
    A.close();                                  // the captain who stayed leaves too (same token as A2 otherwise)
    const { A: A2, B: B2 } = await pair(S.port);
    await A2.waitState(s => s.phase === 'live', 4000, 'live again');
    const spec2 = new Client(S.port, 'Spec2', 'tok-spec2'); await spec2.connect(); spec2.join();
    await sleep(150);
    A2.close(); B2.close();
    const back = await spec2.waitState(s => s.phase === 'lobby' && s.teams.length === 0, 8000, 'abandoned game resets itself');
    assert(back.teams.length === 0 && back.phase === 'lobby', 'an abandoned auction resets to a clean lobby: ' + JSON.stringify({ phase: back.phase, teams: back.teams.length }));
    console.log('ok: never stuck — the captain who stayed can resume after the grace period, cancel after the window, and an abandoned game (or lobby) resets itself');
    A.close(); spec.close(); spec2.close();
  } finally { S.stop(); }
}

// ---------------- E3: pick clock — 30s per pick, then the cheapest eligible player is auto-picked ----------------

async function sectionPickClock() {
  const S = await startServer({ VPL_NEW_MS: '160', VPL_BID_MS: '160', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '600' });
  try {
    // A spends ₹8,900 of its ₹10,000 on one star: its reserve for the last 10 slots (₹1,000) then leaves a
    // maximum pick bid of ₹100, so the ₹200 leftovers can only be picked by B — which makes the offline
    // auto-pick path deterministic.
    await setRoster(S.port, [P('Costly Star', 'BAT', 8900), P('Mid Two', 'SPIN', 200), P('Mid Three', 'AR', 200)]);
    const { A, B } = await pair(S.port);
    const tried = new Set();
    const tEnd = Date.now() + 15000;
    while (Date.now() < tEnd) {
      const st = A.state;
      if (st && st.phase === 'pick') break;
      // buy only the costly star: that leaves A with ₹0 max bid, so A can never pick and the turn is B's
      if (st && st.phase === 'live' && st.cur && st.cur.name === 'Costly Star' && st.lead === null && st.bids === 0 && !tried.has(st.lot)) {
        tried.add(st.lot);
        await bid(A, st.cur.base, st.lot);
      }
      await sleep(6);
    }
    let st = await A.waitState(s => s.phase === 'pick', 8000, 'pick phase');
    assert(st.teams[0].squadCount === 1 && st.unsold.length === 2, 'short squads after round 2: ' + JSON.stringify({ a: st.teams[0].squadCount, unsold: st.unsold.length }));
    assert(st.pickTurn === 1 && st.pickLeft > 0 && st.pickDuration === 600, 'the turn goes to the captain who can still pick and the pick clock is exposed: ' + JSON.stringify({ turn: st.pickTurn, left: st.pickLeft, dur: st.pickDuration, teams: st.teams.map(t => ({ n: t.name, sq: t.squadCount, max: t.max, can: t.can, spent: 10000 - t.budget })), unsold: st.unsold.map(p => [p.name, p.base]) }));
    const cheapest = st.unsold.slice().sort((a, b) => a.base - b.base)[0];
    // B leaves before its clock runs out: the cheapest eligible player is still auto-picked for B
    B.close();
    st = await A.waitState(s => s.teams[1].online === false, 3000, 'B offline on its turn');
    st = await A.waitState(s => s.teams[1].squadCount >= 1, 4000, 'auto-pick for the offline captain');
    const auto = st.soldLog.filter(x => x.auto && x.team === 'Beta').pop();
    assert(auto && auto.name === cheapest.name && auto.price === auto.base && auto.bids === 0, 'the cheapest eligible player is auto-picked at base for the offline captain: ' + JSON.stringify(auto || st.soldLog.map(x => [x.name, x.team, !!x.auto])));
    assert(st.teams[1].online === false && st.teams[0].squadCount === 1, 'the offline captain was picked for without ever coming back: ' + JSON.stringify({ online: st.teams[1].online, a: st.teams[0].squadCount }));
    assert(st.pickTurn === 1, 'the turn stays with the only picker: ' + st.pickTurn);
    st = await A.waitState(s => s.phase === 'done', 4000, 'the auction finishes once the unsold list is empty');
    assert(st.unsold.length === 0 && st.soldLog.filter(x => x.auto).length >= 2, 'every auto-pick is logged and the unsold list is drained: ' + JSON.stringify({ unsold: st.unsold.length, autos: st.soldLog.filter(x => x.auto).length }));
    noId(st, 'pick-clock state');
    console.log('ok: pick clock — a 30s timer per pick (600ms here) auto-picks the cheapest eligible player at base for whoever holds the turn, including a captain who is offline');
    A.close();
  } finally { S.stop(); }
}

// ---------------- B10: the shipped roster (players.js) is valid and complete ----------------

async function sectionSeed() {
  // A throwaway players.json so this section always exercises the "seeded from players.js" path.
  const S = await startServer({ VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-seed-' + process.pid + '-' + Date.now() + '.json') });
  try {
    const login = await adminApi(S.port, 'POST', '/api/admin/login', { password: 'qa-secret' });
    const cookie = login.cookie.split(';')[0];
    const list = (await adminApi(S.port, 'GET', '/api/admin/players', undefined, cookie)).body.players;
    const roster = require(path.join(ROOT, 'players.js'));
    const roles = ['BAT', 'WK', 'WK-BAT', 'FAST', 'SPIN', 'AR'];
    assert(list.length === roster.length && list.length >= 40, 'shipped roster served in full: ' + list.length + ' of ' + roster.length);
    const names = list.map(p => String(p.name).toLowerCase().trim());
    assert(new Set(names).size === names.length, 'no duplicate names in the shipped roster: ' + list.length + ' names, ' + new Set(names).size + ' unique');
    assert(list.every(p => roles.includes(p.role)), 'every shipped role is one of ' + roles.join('/') + ': ' + [...new Set(list.map(p => p.role))].join(','));
    assert(list.every(p => Number.isInteger(p.base) && p.base >= 100), 'every shipped base price is a whole number >= 100');
    const wk = list.filter(p => p.role === 'WK-BAT');
    assert(wk.length === 6, 'six WK-BAT keepers in the shipped roster: ' + wk.length + ' (' + wk.map(p => p.name).join(', ') + ')');
    const foreign = list.filter(p => p.foreign).length;
    assert(foreign < list.length && foreign <= 16, 'shipped roster can fill two 8-foreign limit squads: ' + foreign + ' foreign of ' + list.length);
    const byRole = roles.map(r => r + ':' + list.filter(p => p.role === r).length).join(' ');
    console.log('ok: shipped roster — ' + list.length + ' players (' + byRole + '), names unique, 6 WK-BAT, base prices valid');
  } finally { S.stop(); }
}

async function sectionStatic() {
  // store validation accepts WK-BAT and rejects unknown roles with a clear list
  const store = require('../store');
  assert(store.ROLES && store.ROLES.includes('WK-BAT'), 'store ROLES include WK-BAT');
  const err = await store.add({ name: 'Role Check', role: 'KEEPER', base: 200, foreign: 0 });
  assert(err && err.status === 400 && err.error.includes('WK-BAT'), 'role validation error names WK-BAT: ' + JSON.stringify(err));
  // service worker: network-first for same-origin GETs, versioned cache, live/admin bypassed
  const sw = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
  assert(/vpl-shell-v\d+/.test(sw), 'cache version bumped in sw.js');
  assert(sw.includes("addEventListener('fetch'") && /fetch\(req\)[\s\S]*?\.catch\(\(\) => caches\.match/.test(sw), 'fetch handler tries network first and only falls back to cache on failure');
  assert(sw.includes("'/socket.io/'") && sw.includes("'/api/'") && sw.includes("'/admin'"), 'live socket, api and admin bypass the cache');
  assert(!/caches\.match\([^)]*\)\.then\([^)]*\)\s*;?\s*\/\/\s*cache-first/.test(sw) && sw.indexOf('fetch(req)') < sw.lastIndexOf('caches.match'), 'network is consulted before cache');
  // index.html uses versioned cache name and network-first registration is same
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert(html.includes("navigator.serviceWorker.register('/sw.js')"), 'app registers sw.js');
  // gzip + first-load budget measured over the wire
  const S = await startServer({});
  try {
    const httpGet = (p, gz) => new Promise((res, rej) => {
      const req = require('http').get({ host: 'localhost', port: S.port, path: p, headers: gz ? { 'Accept-Encoding': 'gzip, br' } : {} }, r => { const bufs = []; r.on('data', d => bufs.push(d)); r.on('end', () => res({ status: r.statusCode, headers: r.headers, raw: Buffer.concat(bufs) })); });
      req.on('error', rej);
    });
    const ix = await httpGet('/', true);
    assert(ix.status === 200 && ix.headers['content-encoding'] === 'gzip' && String(ix.headers.vary).includes('Accept-Encoding'), 'index served gzipped with Vary: Accept-Encoding');
    assert(String(ix.headers['cache-control']).includes('no-cache'), 'index is revalidated (no-cache)');
    const index = zlib.gunzipSync(ix.raw);
    const ixPlain = await httpGet('/', false);
    assert(ixPlain.raw.length === index.length && Buffer.compare(ixPlain.raw, index) === 0, 'plain index identical to gzipped content');
    const sio = await httpGet('/socket.io/socket.io.min.js', true);
    assert(sio.status === 200 && sio.raw.length > 1000, 'socket.io client served');
    const summary = await httpGet('/summary.js', true);
    assert(summary.status === 200 && summary.headers['content-encoding'] === 'gzip', 'summary.js served gzipped');
    const load = { indexGz: ix.raw.length, indexRaw: index.length, sio: sio.raw.length, sioGz: zlib.gzipSync(sio.raw, { level: 9 }).length };
    load.total = load.indexGz + load.sio;
    load.totalReported = load.indexGz + Math.min(load.sio, load.sioGz);
    console.log('first load bytes:', JSON.stringify(load));
    assert(load.total < 100 * 1024, 'first load under 100 KB: ' + load.total);
    console.log('ok: gzip index/summary, WK-BAT validation message, SW network-first + versioned cache, first load ' + load.total + ' bytes (' + (load.indexRaw / 1024).toFixed(1) + ' KB HTML raw, ' + (load.indexGz / 1024).toFixed(1) + ' KB gzip + socket.io ' + load.sio + ' B)');
  } finally { S.stop(); }
}

(async () => {
  const only = process.argv[2];
  const sections = [['races', sectionRaces], ['zero', sectionBidAtZero], ['foreign', sectionForeign], ['money', sectionMoneyAndRound2], ['full', sectionSquadFull], ['pick', sectionPicking], ['pickclock', sectionPickClock], ['pause', sectionPause], ['preview', sectionPreview], ['stuck', sectionNeverStuck], ['people', sectionPeople], ['roster', sectionRoster], ['seed', sectionSeed], ['static', sectionStatic]];
  for (const [name, fn] of sections) {
    if (only && only !== name) continue;
    if (!only) console.log('--- ' + name);
    await fn();
  }
  console.log('QA SERVER OK');
  process.exit(0);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
