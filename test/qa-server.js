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
// Internal player ids must never leak; the frozen result snapshot's own public id (result.id) is allowed.
const noId = (x, label) => {
  let copy;
  try { copy = JSON.parse(JSON.stringify(x)); } catch (e) { copy = x; }
  if (copy && copy.result && typeof copy.result === 'object') delete copy.result.id;
  assert(!JSON.stringify(copy).includes('"id"'), (label || 'payload') + ' must not contain internal "id": ' + JSON.stringify(copy).slice(0, 200));
};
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
    await setRoster(S.port, [P('Race One', 'BAT', 200), P('Race Two', 'WK-BAT', 200), P('Race Three', 'AR', 200)]);
    const { A, B } = await pair(S.port);
    const V = new Client(S.port, 'Watcher', 'tok-v'); await V.connect(); V.join();
    await V.waitState(s => s.phase === 'live' && s.cur, 3000, 'V live');
    assert(V.seat === -1, 'spectator has no seat');
    const s0 = await A.waitState(s => s.phase === 'live' && s.cur && s.lot === 1, 3000, 'lot 1');
    const startMax = 10000 - Math.max(0, s0.minSquad - 1) * 100;   // ₹100 kept for every needed slot after this one
    assert(s0.teams[0].max === startMax && s0.teams[1].max === startMax, 'start max bid keeps ₹100 per needed slot (' + startMax + '): ' + s0.teams[0].max);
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
    await setRoster(S.port, [P('Zero One', 'BAT', 200), P('Zero Two', 'WK-BAT', 300), P('Zero Three', 'AR', 400)]);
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

// ---------------- B1: foreign cap derived from the roster (overseas shared between the two teams) ----------------
async function sectionForeign() {
  const S = await startServer({ VPL_NEW_MS: '220', VPL_BID_MS: '220', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    const OVERSEAS = 9;
    const CAP = 8;   // fixed overseas limit per team (MAX 15 means the squad never fills first)
    const roster = [];
    for (let i = 1; i <= OVERSEAS; i++) roster.push(P('Overseas ' + i, 'BAT', 100, 1));
    for (let i = 1; i <= 3; i++) roster.push(P('Local ' + i, 'BAT', 100, 0));   // locals so the squad can never fill before the overseas cap
    await setRoster(S.port, roster);
    const { A, B } = await pair(S.port);
    // A buys base on every lot it is allowed to bid on; B never bids.
    let checked = false, tried = -1;
    const tEnd = Date.now() + 26000;
    while (Date.now() < tEnd && !checked) {
      const st = A.state;
      if (st && st.phase === 'live' && !st.paused && st.cur && st.cur.foreign && st.lead !== 0 && st.teams[0].can && st.lot !== tried) {
        tried = st.lot; bid(A, st.teams[0].can ? st.next : 0, st.lot);
      }
      if (st && st.phase === 'live' && !st.paused && st.cur && st.teams[0].can === false && st.cur.foreign && st.teams[0].foreignCount === CAP && st.lead === null && st.bids === 0 && st.lot !== tried) {
        tried = st.lot;
        assert(st.foreignMax === CAP, 'server reports the fixed overseas limit: ' + st.foreignMax);
        assert(st.teams[0].why === 'foreign', 'reason is foreign limit: ' + st.teams[0].why);
        const r = await bid(A, st.cur.base, st.lot);
        assert(!r.ok && r.reason === 'limit', 'bid over foreign limit rejected with limit: ' + JSON.stringify(r));
        const after = A.state;
        assert(after.teams[0].foreignCount === CAP && after.lead === null, 'no extra foreigner added past the cap');
        checked = true;
      }
      await sleep(8);
    }
    assert(checked, 'foreign limit scenario reached');
    console.log('ok: foreign limit — ' + CAP + ' overseas max per team (fixed rule) with ' + OVERSEAS + ' in the pool, the next one blocked with "foreign" even though purse allows');
    A.close(); B.close();
  } finally { S.stop(); }
}

// ---------------- B2: money rules, reserve, nobody can bid, round 2, done ----------------
async function sectionMoneyAndRound2() {
  const S = await startServer({ VPL_NEW_MS: '200', VPL_BID_MS: '200', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    // 30 players at ₹5,000: with the roster-derived min (12) a team that already spent ₹5,000 is capped at ₹4,000.
    const moneyRoster = []; for (let i = 1; i <= 30; i++) moneyRoster.push(P('Money ' + String(i).padStart(2, '0'), 'BAT', 5000));
    await setRoster(S.port, moneyRoster);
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
            const cap = 10000 - 5000 - Math.max(0, (st.minSquad - 1) - 1) * 100;
            assert(tA.max === cap && tB.max === cap, 'max bid shown as ' + cap + ' while blocked (₹100 kept for each other needed slot): ' + tA.max);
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
    const names = [...fin.teams.flatMap(t => t.squad.map(p => p.name)), ...fin.unsold.map(p => p.name)];
    assert(names.length === 30 && new Set(names).size === 30, 'all 30 players accounted for once at done: ' + names.length + ' / ' + new Set(names).size);
    assert(fin.unsold.length === 28, '28 unsold (nobody can reach them): ' + fin.unsold.length);
    assert(fin.soldLog.length === 2 && fin.soldLog.every(x => x.bids === 1), 'soldLog has the 2 base buys only');
    assert(fin.awards && fin.awards.costliest && fin.awards.bargain && fin.awards.war, 'awards computed: ' + JSON.stringify(fin.awards));
    noId(fin, 'final state');
    console.log('ok: reserve keeps ₹100 per needed slot (roster-derived min), nobody-can-bid lot goes unsold, round 2 re-offers unsold, all players accounted for at done');
    A.close(); B.close();
  } finally { S.stop(); }
}

// ---------------- B3: squad full (roster-derived cap) + end-of-auction auto-fill ----------------
async function sectionSquadFull() {
  const S = await startServer({ VPL_NEW_MS: '130', VPL_BID_MS: '130', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    const roster = []; for (let i = 1; i <= 16; i++) roster.push(P('Filler ' + i, 'BAT', 100));
    await setRoster(S.port, roster);
    const { A, B } = await pair(S.port);
    const R = 16, MX = A.state.maxSquad, MN = A.state.minSquad;   // fixed limits: max 15, min 12
    assert(MX === 15 && MN === 12, 'fixed squad limits: max ' + MX + ', min ' + MN);
    let full = false, tried = -1;
    const tEnd = Date.now() + 25000;
    while (Date.now() < tEnd && !full) {
      const st = A.state;
      if (st && st.phase === 'live' && !st.paused && st.cur && st.lot !== tried) {
        const tA = st.teams[0];
        if (tA.squadCount < MX && st.lead === null && tA.can && st.bids === 0) { tried = st.lot; bid(A, st.next, st.lot); }
        else if (tA.squadCount >= MX && st.lead === null && st.bids === 0 && st.lot !== tried) {
          tried = st.lot;
          assert(tA.squadCount === MX, 'A has ' + MX);
          assert(tA.can === false && tA.why === 'squad_full', MX + '/' + MX + ' -> squad_full: ' + JSON.stringify({ can: tA.can, why: tA.why }));
          const r = await bid(A, st.cur.base, st.lot);
          assert(!r.ok && r.reason === 'limit', 'bid with full squad rejected: ' + JSON.stringify(r));
          full = true;
        } else if (tA.squadCount < MX && st.lead === null && tA.can === false) {
          // A blocked by reserve before reaching the cap? (MX x 100 = 800, never happens) — fail loudly
          throw new Error('A unexpectedly blocked at ' + tA.squadCount + ': ' + tA.why);
        }
      }
      await sleep(6);
    }
    assert(full, 'A reached ' + MX + ' players and squad_full was enforced');
    // Auto-fill at the end: B was short, so the leftover players top B up to the minimum at base price.
    const st = await A.waitState(s => s.phase === 'done', 8000, 'done after auto-fill');
    const tA = st.teams[0], tB = st.teams[1];
    const expectB = Math.min(MN, R - MX);
    assert(tA.squadCount === MX && tB.squadCount === expectB, 'final squads ' + MX + ' + ' + expectB + ' (B topped up to the min from the leftovers): ' + tA.squadCount + '/' + tB.squadCount);
    assert(st.unsold.length === R - MX - expectB && st.soldLog.length === MX + expectB, 'leftovers unsold, sales logged: ' + st.unsold.length + '/' + st.soldLog.length);
    assert(st.soldLog.some(x => x.auto), 'the short squad was auto-filled at base price');
    const names = [...st.teams.flatMap(t => t.squad.map(p => p.name)), ...st.unsold.map(p => p.name)];
    assert(names.length === R && new Set(names).size === R, 'all ' + R + ' players accounted for once (squads + unsold): ' + names.length + ' unique ' + new Set(names).size);
    console.log('ok: squad full at the roster-derived cap (' + MX + ') blocks bidding, the leftovers auto-fill the short captain up to the min (' + MN + ') at base price, all ' + R + ' accounted for once');
    A.close(); B.close();
  } finally { S.stop(); }
}

async function sectionPicking() {
  const S = await startServer({ VPL_NEW_MS: '160', VPL_BID_MS: '160', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    const R = 10;
    const roster = []; for (let i = 1; i <= R; i++) roster.push(P('Pick ' + String(i).padStart(2, '0'), i % 3 === 0 ? 'WK-BAT' : 'BAT', 100));
    await setRoster(S.port, roster);
    const { A, B } = await pair(S.port);
    // Nobody bids: every lot goes unsold (round 1 + round 2), then the end-of-auction fill tops both squads up.
    const st = await A.waitState(s => s.phase === 'done', 20000, 'done after auto-fill');
    noId(st, 'auto-fill state');
    const MX = st.maxSquad, MN = st.minSquad;
    assert(MX === 15 && MN === 12, 'fixed squad limits: max ' + MX + ', min ' + MN);
    assert(st.teams[0].squadCount === Math.ceil(R / 2) && st.teams[1].squadCount === Math.floor(R / 2), 'the small pool is split evenly between the two squads: ' + st.teams.map(t => t.squadCount).join('/'));
    assert(st.unsold.length === 0 && st.soldLog.length === R, 'all ' + R + ' accounted for (sold + unsold): ' + (st.soldLog.length + st.unsold.length));
    const autos = st.soldLog.filter(x => x.auto);
    assert(autos.length === R && autos.every(x => x.price === x.base && x.bids === 0), 'every auto-fill is at base price with 0 bids: ' + JSON.stringify(autos.slice(0, 3).map(x => [x.name, x.team, x.price])));
    assert(autos.filter(x => x.teamIndex === 0).length === Math.ceil(R / 2) && autos.filter(x => x.teamIndex === 1).length === Math.floor(R / 2), 'leftovers split evenly: ' + JSON.stringify(autos.map(x => x.teamIndex)));
    assert(st.awards && st.awards.costliest && st.awards.war, 'awards include the auto-fills: ' + JSON.stringify(st.awards));
    console.log('ok: short-squad auto-fill — a small pool is split evenly at base price, 0 bids, logged + awarded, ends done');
    A.close(); B.close();
  } finally { S.stop(); }
}

// ---------------- B4: unlimited pause, auto-end, presence never pauses, pauser-away lifts the pause ----------------
async function sectionPause() {
  const S = await startServer({ VPL_NEW_MS: '8000', VPL_BID_MS: '3000', VPL_PREVIEW_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json'), VPL_PAUSE_MS: '500', VPL_AWAY_MS: '400' });
  try {
    await setRoster(S.port, [P('Pause One', 'BAT', 200), P('Pause Two', 'WK-BAT', 200)]);
    const { A, B } = await pair(S.port);
    await A.waitState(s => s.phase === 'live' && s.cur, 3000, 'start');
    // unlimited pause/resume; bids are rejected while paused
    for (let n = 0; n < 3; n++) {
      A.s.emit('pause');
      const st = await A.waitState(s => s.paused === 'Alpha', 2000, 'paused ' + n);
      assert((await bid(B, st.next, st.lot)).reason === 'paused', 'bid rejected while paused');
      A.s.emit('resume');
      await A.waitState(s => !s.paused, 2000, 'resume ' + n);
    }
    // either captain may resume
    A.s.emit('pause'); await A.waitState(s => s.paused === 'Alpha');
    B.s.emit('resume'); await A.waitState(s => !s.paused, 2000, 'resume by the other captain');
    // a pause auto-ends on the server clock
    A.s.emit('pause'); await A.waitState(s => s.paused === 'Alpha');
    await A.waitState(s => !s.paused, 2500, 'pause auto-ends');
    // presence never pauses: a captain dropping out leaves the clock running
    B.close();
    const st = await A.waitState(s => s.teams[1].state === 'away', 2500, 'B away');
    assert(st.phase === 'live' && !st.paused, 'no auto-pause when a captain leaves: ' + JSON.stringify({ phase: st.phase, paused: st.paused }));
    // a pause by a captain who then leaves is lifted automatically
    A.s.emit('pause'); await A.waitState(s => s.paused === 'Alpha');
    A.close();
    const B2 = new Client(S.port, 'Cap B', 'tok-b'); await B2.connect(); B2.join();
    await B2.waitState(s => !s.paused, 3000, 'pause lifted when the pauser is away');
    console.log('ok: unlimited pause/resume, bids blocked while paused, pause auto-ends, presence never pauses, pauser-away lifts the pause');
    A.close(); B2.close();
  } finally { S.stop(); }
}

// ---------------- D: people & network edge cases ----------------
async function sectionPeople() {
  const S = await startServer({ VPL_NEW_MS: '8000', VPL_BID_MS: '8000', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    await setRoster(S.port, [P('People One', 'WK-BAT', 200), P('People Two', 'BAT', 200)]);
    // A joins with a long emoji name (20 code points clip) containing HTML
    const rawName = '😀'.repeat(12) + '<img src=x onerror=alert(1)>';
    let A = new Client(S.port, 'A', 'tok-a'); await A.connect();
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
    // same login in a second tab: the newer socket replaces the older one and keeps the seat online
    const T = new Client(S.port, 'T', 'tok-a'); await T.connect(); T.join(rawName, 'tok-a');
    await T.waitState(s => s.phase === 'lobby', 3000, 'tab 2'); await sleep(200);
    assert(T.seat === 0, 'second tab takes the captain seat');
    assert(A.s.connected === false, 'the older tab is dropped by the newer one');
    A = T;   // continue the run with the surviving tab
    assert(A.seat === 0, 'the surviving tab keeps the captain seat');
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
    // the captain drops out: the seat is held (away), the clock keeps running, nothing auto-pauses
    A.close(); A2.close();
    st = await B.waitState(s => s.teams[0].online === false, 2500, 'A offline');
    assert(st.phase === 'live' && !st.paused, 'a captain leaving never pauses the auction: ' + JSON.stringify({ phase: st.phase, paused: st.paused }));
    // A returns with a new socket: back in seat 0, online again
    const A3 = new Client(S.port, 'A', 'tok-a'); await A3.connect(); A3.join(rawName, 'tok-a');
    st = await B.waitState(s => s.teams[0].online === true && s.teams.every(t => t.online), 3000, 'A back online');
    assert(A3.seat === 0 && st.phase === 'live', 'A back in seat 0: ' + A3.seat);
    console.log('ok: people/network — long emoji+HTML names clipped safely, same nickname, third person, second tab replaces the first, mid-auction spectator, refresh restores seat+state, chat gap+burst cap+emoji-safe clip, presence never pauses');
    B.close(); C.close(); A3.close();
  } finally { S.stop(); }
}

// ---------------- E: real roster (players.js) appears exactly once; WK-BAT; first-load budget ----------------
const REAL_ROSTER = require('../players.js');
async function sectionRoster() {
  const N = REAL_ROSTER.length;
  assert(N >= 24, 'players.js has a full roster: ' + N);
  const wkbat = REAL_ROSTER.filter(p => p.role === 'WK-BAT');
  assert(wkbat.length >= 3, 'the roster has WK-BAT players: ' + wkbat.length);
  const S = await startServer({ VPL_NEW_MS: '120', VPL_BID_MS: '120', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  try {
    await setRoster(S.port, REAL_ROSTER.map(({ id, ord, ...p }) => p));   // this section wants the real roster, not a leftover file
    const { A, B } = await pair(S.port);
    // Bots: both bid base on every lot they can.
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
    const fin = A.state;
    assert(fin.phase === 'done', 'full roster auction finishes: ' + fin.phase);
    const sold = fin.teams.flatMap(t => t.squad.map(p => p.name));
    const unsold = fin.unsold.map(p => p.name);
    const all = [...sold, ...unsold];
    const rosterNames = REAL_ROSTER.map(p => p.name);
    assert(all.length === N && new Set(all).size === N, 'squads + unsold = ' + N + ' unique players: ' + all.length + ' / ' + new Set(all).size);
    assert(rosterNames.every(n => all.includes(n)) && all.every(n => rosterNames.includes(n)), 'squads + unsold are exactly the ' + N + ' roster players');
    assert(fin.soldLog.length === sold.length, 'soldLog has one entry per sold player: ' + fin.soldLog.length + ' vs ' + sold.length);
    assert(new Set(fin.soldLog.map(x => x.name)).size === fin.soldLog.length, 'no player sold twice');
    // Round 1 offers each player at most once. Both squads fill at 30 sold, so with a larger roster the auction
    // stops early and the lots never offered must still be listed as unsold (covered by the unique check above).
    const r1 = tiers.get(1) || [];
    const MX = fin.maxSquad;
    const offered = Math.min(N, MX * 2);
    assert(r1.length === offered && sold.length === offered, 'round 1 offers ' + offered + ' lots (both squads full at ' + MX + '): ' + r1.length + ' lots, ' + sold.length + ' sold');
    assert(new Set(r1).size === r1.length && r1.every(n => rosterNames.includes(n)), 'round 1 never offers the same player twice: ' + r1.length + ' lots, ' + new Set(r1).size + ' unique');
    const leftovers = unsold.filter(n => !r1.includes(n));
    assert(r1.length + leftovers.length === N, 'every roster player was either offered as a lot or listed unsold at the end: ' + r1.length + ' + ' + leftovers.length);
    if (r1.length === N) {
      const r1unsold = r1.filter(n => !sold.includes(n));
      const r2 = tiers.get(2) || [];
      assert(r2.length === r1unsold.length && new Set(r2).size === r2.length && r2.every(n => r1unsold.includes(n)), 'round 2 re-offers exactly the round-1 unsold players, once each (' + r2.length + ' of ' + r1unsold.length + ')');
    } else {
      assert(fin.teams.every(t => t.squadCount === MX), 'early finish only when both squads are full (' + MX + ' each): ' + fin.teams.map(t => t.squadCount));
      assert(tiers.get(2) === undefined, 'no round 2 needed when both squads fill in round 1');
    }
    // WK-BAT preserved end-to-end: whichever keepers were sold keep the raw role, the rest are unsold.
    const wkInLog = fin.soldLog.filter(x => wkbat.some(w => w.name === x.name));
    const wkUnsold = fin.unsold.filter(x => wkbat.some(w => w.name === x.name));
    assert(wkInLog.every(x => x.role === 'WK-BAT') && wkUnsold.every(x => x.role === 'WK-BAT'), 'raw WK-BAT role preserved on sold + unsold payloads: ' + JSON.stringify([...wkInLog, ...wkUnsold].map(x => [x.name, x.role])));
    for (const w of wkbat) assert(wkInLog.some(x => x.name === w.name) || wkUnsold.some(x => x.name === w.name), 'WK-BAT keeper is sold or unsold: ' + w.name);
    assert(wkInLog.length + wkUnsold.length === wkbat.length, 'all ' + wkbat.length + ' WK-BAT players accounted for (sold or unsold): ' + wkInLog.length + ' + ' + wkUnsold.length);
    assert(fin.soldLog.every(x => ['BAT', 'WK-BAT', 'FAST', 'SPIN', 'AR'].includes(x.role)), 'only valid roles in soldLog');
    noId(fin, 'roster final state');
    console.log(`ok: shipped roster — ${N} players; round 1 offered ${r1.length} lots with no repeats (${leftovers.length} unoffered lots carried into unsold when both squads filled), squads+unsold = ${N} unique (${sold.length} sold + ${unsold.length} unsold), ${wkbat.length} WK-BAT accounted for (${wkInLog.length} sold + ${wkUnsold.length} unsold) with the raw role intact`);
    console.log('  squads: ' + fin.teams.map(t => `${t.name} ${t.squadCount}/${MX} spent ₹${10000 - t.budget}`).join(' | '));
    A.close(); B.close();
  } finally { S.stop(); }
}

// ---------------- F: store/static + first-load size ----------------
// ---------------- E1: short SOLD/UNSOLD beat with the next real card shown immediately ----------------

async function sectionPreview() {
  const S = await startServer({ VPL_NEW_MS: '500', VPL_BID_MS: '500', PPL_TRANSITION_MS: '600' });
  try {
    await setRoster(S.port, [P('Prev One', 'BAT', 100), P('Prev Two', 'BAT', 100), P('Prev Three', 'SPIN', 100)]);
    const { A, B } = await pair(S.port);
    let st = await A.waitState(s => s.phase === 'live' && s.cur, 4000, 'first lot');
    assert(st.preview === null && !st.opening && st.bidOpen && st.lot === 1, 'the very first lot starts straight away with bidding open: ' + JSON.stringify({ preview: st.preview, opening: st.opening, bidOpen: st.bidOpen, lot: st.lot }));
    assert(st.endsIn > 0 && st.endsIn <= 500, 'server-synced opening window: ' + st.endsIn);
    const first = st.cur.name;
    assert((await bid(A, st.cur.base, st.lot)).ok, 'A opens the first lot at base');
    st = await A.waitState(s => s.phase === 'live' && s.lot === 2 && s.cur && s.opening, 4000, 'next card shown during SOLD beat');
    const nxt = st.cur.name;
    assert(nxt && nxt !== first && st.preview === null, 'the next real player card is exposed immediately (no "Next up" placeholder): ' + JSON.stringify({ cur: nxt, preview: st.preview }));
    assert(st.bidOpen === false && st.openIn > 0 && st.openIn <= 600, 'bidding stays locked for the short server-synced beat: ' + JSON.stringify({ bidOpen: st.bidOpen, openIn: st.openIn }));
    const early = await bid(A, st.cur.base, st.lot);
    assert(early.reason === 'opening', 'bids are rejected as opening during the beat: ' + JSON.stringify(early));
    st = await A.waitState(s => s.cur && s.cur.name === nxt && !s.opening, 3000, 'bidding opens after the short beat');
    assert(st.bidOpen === true && st.price === st.cur.base && st.bids === 0, 'bidding opens on the same real card at base: ' + JSON.stringify({ opening: st.opening, price: st.price, bids: st.bids }));
    assert(st.transitionMs === 600, 'transition length is exposed for clients: ' + st.transitionMs);
    assert(A.events.some(e => e.type === 'sold' && e.d.name === first), 'sold event fired for the previous player');
    console.log('ok: SOLD beat — next real player card exposed immediately, bids locked as "opening" for the short server-synced beat, then bidding opens on the same lot');
    A.close(); B.close();
  } finally { S.stop(); }
}

// ---------------- E2: never stuck — pause auto-ends, both-away partial, abandoned lobby resets ----------------

async function sectionNeverStuck() {
  const S = await startServer({ VPL_NEW_MS: '60000', VPL_BID_MS: '60000', VPL_PAUSE_MS: '400', VPL_AWAY_MS: '400', VPL_BOTH_AWAY_MS: '1200' });
  try {
    await setRoster(S.port, [P('Stay One', 'BAT', 100), P('Stay Two', 'BAT', 100)]);
    const { A, B } = await pair(S.port);
    await A.waitState(s => s.phase === 'live' && s.cur, 4000, 'live');
    // a pause auto-ends on the server clock without anyone touching it
    A.s.emit('pause');
    await A.waitState(s => s.paused === 'Alpha', 2000, 'paused');
    await A.waitState(s => !s.paused, 2500, 'pause auto-ends');
    // a spectator always sees the live auction
    const spec = new Client(S.port, 'Spec', 'tok-spec'); await spec.connect(); spec.join();
    await spec.waitState(s => s.phase === 'live', 3000, 'spectator sees live');
    // both captains away -> partial results saved, then anyone can start a new auction
    A.close(); B.close();
    const st = await spec.waitState(s => s.phase === 'done', 6000, 'both away -> partial');
    assert(st.result && st.result.partial === true, 'partial snapshot saved: ' + JSON.stringify(st.result && st.result.partial));
    spec.s.emit('newLobby');
    await spec.waitState(s => s.phase === 'lobby', 4000, 'anyone can start a new auction');
    console.log('ok: never stuck — pause auto-ends, presence never pauses, both-away saves a partial and allows a new auction');
    A.close(); B.close(); spec.close();
  } finally { S.stop(); }

  // an abandoned lobby (a captain seated but never starting) resets itself
  const S2 = await startServer({ VPL_NEW_MS: '60000', VPL_BID_MS: '60000', VPL_ABANDON_MS: '700' });
  try {
    await setRoster(S2.port, [P('Stay One', 'BAT', 100), P('Stay Two', 'BAT', 100)]);
    const L = new Client(S2.port, 'Lone', 'tok-lone'); await L.connect(); L.join('Lone', 'tok-lone');
    await L.waitState(s => s.phase === 'lobby', 3000, 'lobby');
    await sleep(60); L.s.emit('captain', { name: 'Lone' });
    await L.waitState(s => s.teams.length === 1, 3000, 'team seated');
    const spec2 = new Client(S2.port, 'Spec2', 'tok-spec2'); await spec2.connect(); spec2.join();
    await sleep(150);
    L.close();
    const back = await spec2.waitState(s => s.phase === 'lobby' && s.teams.length === 0, 6000, 'abandoned lobby resets itself');
    assert(back.teams.length === 0, 'an abandoned lobby resets to clean');
    console.log('ok: never stuck — an abandoned lobby resets itself');
    L.close(); spec2.close();
  } finally { S2.stop(); }
}

// ---------------- E3: auto-fill respects affordability / reserve ----------------

async function sectionPickClock() {
  const S = await startServer({ VPL_NEW_MS: '160', VPL_BID_MS: '160', VPL_PREVIEW_MS: '0' });
  try {
    // 30 players → min 12, max 15. A spends ₹8,900, so its reserve leaves a max bid of ₹100 — below the ₹200
    // leftovers — so only B can be auto-filled.
    const roster = [P('Costly Star', 'BAT', 8900)];
    for (let i = 1; i <= 29; i++) roster.push(P('Mid ' + String(i).padStart(2, '0'), i % 2 ? 'SPIN' : 'AR', 200));
    await setRoster(S.port, roster);
    const { A, B } = await pair(S.port);
    const tried = new Set();
    const tEnd = Date.now() + 15000;
    while (Date.now() < tEnd) {
      const st = A.state;
      if (st && st.phase === 'done') break;
      if (st && st.phase === 'live' && st.cur && st.cur.name === 'Costly Star' && st.lead === null && st.bids === 0 && !tried.has(st.lot)) { tried.add(st.lot); await bid(A, st.cur.base, st.lot); }
      await sleep(6);
    }
    const st = await A.waitState(s => s.phase === 'done', 8000, 'done');
    const autos = st.soldLog.filter(x => x.auto);
    const MN = st.minSquad, R = 30;
    assert(st.teams[0].squadCount === 1 && st.teams[1].squadCount === MN, 'only the squad that can afford them is filled (B up to min ' + MN + '): ' + st.teams.map(t => t.squadCount).join('/'));
    assert(autos.length === MN && autos.every(x => x.teamIndex === 1 && x.price === 200 && x.bids === 0), 'auto-fill respects the reserve/max bid: ' + JSON.stringify(autos.slice(0, 3).map(x => [x.name, x.teamIndex, x.price])));
    assert(st.unsold.length === R - 1 - MN && st.soldLog.length === 1 + MN, 'all ' + R + ' players accounted for: ' + (st.soldLog.length + st.unsold.length));
    noId(st, 'auto-fill affordability state');
    console.log('ok: auto-fill — respects affordability (a captain who cannot afford a player is skipped)');
    A.close(); B.close();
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
    const roles = ['BAT', 'WK-BAT', 'FAST', 'SPIN', 'AR'];
    assert(list.length === roster.length && list.length >= 24, 'shipped roster served in full: ' + list.length + ' of ' + roster.length);
    const names = list.map(p => String(p.name).toLowerCase().trim());
    assert(new Set(names).size === names.length, 'no duplicate names in the shipped roster: ' + list.length + ' names, ' + new Set(names).size + ' unique');
    assert(list.every(p => roles.includes(p.role)), 'every shipped role is one of ' + roles.join('/') + ': ' + [...new Set(list.map(p => p.role))].join(','));
    assert(list.every(p => Number.isInteger(p.base) && p.base >= 100), 'every shipped base price is a whole number >= 100');
    const wk = list.filter(p => p.role === 'WK-BAT');
    assert(wk.length === roster.filter(p => p.role === 'WK-BAT').length && wk.length >= 1, 'WK-BAT keepers match the source: ' + wk.length + ' (' + wk.map(p => p.name).join(', ') + ')');
    const foreign = list.filter(p => p.foreign).length;
    assert(foreign < list.length && foreign >= 0, 'shipped roster lists local + overseas players (overseas are shared between the two squads): ' + foreign + ' overseas of ' + list.length);
    const byRole = roles.map(r => r + ':' + list.filter(p => p.role === r).length).join(' ');
    console.log('ok: shipped roster — ' + list.length + ' players (' + byRole + '), names unique, ' + wk.length + ' WK-BAT, base prices valid');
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
  assert(/vpl-shell-v\d+/.test(sw), 'VPL cache version in sw.js');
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
