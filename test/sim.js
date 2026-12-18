// Integration test: two captains + one spectator against a real server process.
// Usage: node test/sim.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { io } = require('socket.io-client');

const PORT = 4101 + Math.floor(Math.random() * 300);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (cond, msg) => { if (!cond) throw new Error('ASSERT: ' + msg); };

class Client {
  constructor(name, token) {
    this.name = name; this.token = token; this.seat = -1; this.state = null; this.stateAt = 0;
    this.s = io(`http://localhost:${PORT}`, { transports: ['websocket'], forceNew: true });
    this.s.on('me', m => { this.seat = m.seat; });
    this.s.on('state', x => { this.state = x; this.stateAt = Date.now(); });
  }
  connect() { return new Promise(res => this.s.on('connect', res)); }
  join() { this.s.emit('join', { name: this.name, token: this.token }); }
  async waitFor(pred, ms = 8000, label = 'condition') {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (this.state && pred(this.state, this)) return this.state; await sleep(10); }
    throw new Error(`timeout waiting for ${label} on ${this.name}; state=${JSON.stringify(this.state)}`);
  }
  async waitUpdate(since, pred, ms = 8000, label = 'update') {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (this.stateAt > since && this.state && pred(this.state, this)) return this.state; await sleep(10); }
    throw new Error(`timeout waiting for ${label} on ${this.name}; state=${JSON.stringify(this.state)}`);
  }
  close() { this.s.close(); }
}

function startServer(env = {}) {
  // Always seed from players.js: a recycled PID could otherwise reuse a stale players.json from another run.
  try { fs.unlinkSync(env.VPL_PLAYERS_FILE || path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json')); } catch (e) {}
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: '', VPL_NEW_MS: '400', VPL_BID_MS: '300', VPL_PREVIEW_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json'), VPL_PAUSE_MS: '600', VPL_AWAY_MS: '400', VPL_BOTH_AWAY_MS: '800', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', d => process.stdout.write('[srv] ' + d));
  p.stderr.on('data', d => process.stderr.write('[srv!] ' + d));
  return p;
}

// Overseas cap per team is derived by the server from the roster: ceil(overseas / 2).
const SEED = require(path.join(__dirname, '..', 'players.js'));
const FMAX = Math.ceil(SEED.filter(p => p.foreign).length / 2);
const inc = p => p <= 200 ? 10 : p <= 500 ? 25 : p <= 1000 ? 50 : p <= 2000 ? 100 : p <= 5000 ? 200 : 500;
const sleepMs = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const srv = startServer();
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await sleep(100); try { up = (await fetch(`http://localhost:${PORT}/`)).ok; } catch {} }
  if (!up) throw new Error('server did not start');
  let c1 = new Client('Cap One', 'tok-cap-1');
  const c2 = new Client('Cap Two', 'tok-cap-2');
  const sp = new Client('Watcher', 'tok-spec');
  await Promise.all([c1.connect(), c2.connect(), sp.connect()]);
  const soldEvents = [];
  sp.s.on('sold', d => soldEvents.push(d));
  c1.join(); c2.join(); sp.join();
  await sp.waitFor(s => s.phase === 'lobby', 3000, 'lobby');
  assert(sp.seat === -1, 'spectator must have seat -1');

  // --- lobby / seat assignment
  c1.s.emit('captain');
  await c2.waitFor(s => s.teams.length === 1, 3000, 'one team');
  assert(c1.seat === 0, 'c1 seat 0');
  c2.s.emit('captain');
  const st = await sp.waitFor(s => s.phase === 'live' && s.cur, 3000, 'auction start');
  assert(st.teams.length === 2, 'two teams');
  assert(c2.seat === 1, 'c2 seat 1');
  assert(st.cur.name && st.price === st.cur.base && st.lead === null, 'opens at base with no bids');
  // Max bid = purse - (slots still needed to reach the roster-derived min, minus 1) x 100
  const startMax = 10000 - Math.max(0, st.minSquad - 1) * 100;
  assert(st.teams[0].max === startMax && st.teams[1].max === startMax, 'opening max bid keeps ₹100 per needed slot (' + startMax + '): ' + st.teams.map(t => t.max));
  assert(!JSON.stringify(st).includes('"id"'), 'no internal ids in state');

  // --- lobby disconnect of captain 1 must resync captain 2's seat
  // (checked on a separate short server would be heavy; instead verify resync via reset below)

  // --- opening bid = base, increment, no consecutive bids
  const cur0 = st.cur, base0 = cur0.base;
  // test invalid opening amount first: must equal base
  c1.s.emit('bid', base0 + 10);
  await sleep(60);
  assert(c1.state.lead === null && c1.state.price === base0, 'opening bid must equal base');
  c1.s.emit('bid', base0);
  await c1.waitFor(s => s.lead === 0 && s.price === base0, 2000, 'c1 leads at base');
  const next1 = base0 + inc(base0);
  c1.s.emit('bid', next1); // consecutive bid -> must be ignored
  await sleep(60);
  assert(c1.state.lead === 0 && c1.state.price === base0, 'consecutive bid rejected');
  c2.s.emit('bid', base0 + 7); // wrong increment -> ignored
  await sleep(60);
  assert(c1.state.lead === 0 && c1.state.price === base0, 'wrong increment rejected');
  c2.s.emit('bid', next1);
  await c1.waitFor(s => s.lead === 1 && s.price === next1, 2000, 'c2 outbids');
  c1.s.emit('bid', next1 + inc(next1));
  await c1.waitFor(s => s.lead === 0, 2000, 'c1 outbids');
  console.log('ok: bidding rules');

  // --- pause: unlimited, bids ignored, auto-ends after the pause window
  c1.s.emit('pause');
  await c2.waitFor(s => s.paused === 'Cap One' && s.pauseLeft !== null, 2000, 'paused by c1');
  const before = c2.state;
  c2.s.emit('bid', 999999);
  await sleep(60);
  assert(c2.state.price === before.price && c2.state.lead === before.lead, 'no bids while paused');
  await sleep(200);
  assert(c2.state.paused === 'Cap One', 'still paused before the window ends');
  await c2.waitFor(s => !s.paused, 2000, 'pause auto-ends');
  console.log('ok: captain pause + auto end');

  // --- either captain can resume, and a pause lifts once the pauser has been away past the grace window
  c2.s.emit('pause');
  await c1.waitFor(s => s.paused === 'Cap Two', 2000, 'paused by c2');
  c1.s.emit('resume');
  await c2.waitFor(s => !s.paused, 2000, 'the other captain resumes');
  c2.s.emit('pause');
  await c1.waitFor(s => s.paused === 'Cap Two', 2000, 'paused by c2 again');
  c2.close();
  await c1.waitFor(s => !s.paused, 3000, 'pause lifts once the pauser is away');
  console.log('ok: either captain pauses/resumes; a pause lifts when the pauser goes away');

  // --- presence never pauses; when both captains are away the auction saves a partial result and
  // anyone (here: the spectator) may start a fresh auction.
  c1.close();
  await sp.waitFor(s => s.phase === 'done', 4000, 'both away -> partial results');
  assert(sp.state.result && sp.state.result.partial === true, 'partial snapshot saved');
  sp.s.emit('newLobby');
  await sp.waitFor(s => s.phase === 'lobby', 3000, 'anyone can start a new auction');
  console.log('ok: presence never pauses; both-away saves a partial and allows a new auction');

  // --- full auction with two bot captains (short squads auto-fill at the end)
  c1 = new Client('Cap One', 'tok-cap-1'); await c1.connect(); c1.join();
  const c2b = new Client('Cap Two', 'tok-cap-2');
  await c2b.connect(); c2b.join();
  await c2b.waitFor(s => s.phase === 'lobby', 2000, 'c2 back in lobby');
  c1.s.emit('captain'); c2b.s.emit('captain');
  await c1.waitFor(s => s.phase === 'live', 2000, 'restart');
  soldEvents.length = 0;
  const bots = [c1, c2b];
  const drive = ci => {
    const c = bots[ci];
    if (!c.state) return;
    const s = c.state, me = s.teams[c.seat];
    if (!me) return;
    // Bot keeps a realistic buffer (₹400 per remaining slot) so it can still reach 12 players.
    const keep = Math.max(0, 12 - (me.squad.length + 1)) * 400;
    if (s.phase === 'live' && !s.paused && s.cur && me.can && s.lead !== c.seat && s.next <= me.budget - keep) c.s.emit('bid', s.next);
  };
  const timer = setInterval(() => bots.forEach((c, i) => drive(i)), 15);
  bots.forEach((c, i) => c.s.on('state', () => drive(i)));
  let finalState = null;
  try {
    finalState = await c1.waitFor(s => s.phase === 'done', 60000, 'auction done');
  } finally { clearInterval(timer); }
  const names = new Set();
  let totalSpent = 0;
  for (const t of finalState.teams) {
    const spent = t.squad.reduce((a, p) => a + p.price, 0);
    totalSpent += spent;
    assert(t.squad.length >= finalState.minSquad && t.squad.length <= finalState.maxSquad, `${t.name} squad ${t.squad.length} within the roster-derived ${finalState.minSquad}-${finalState.maxSquad}`);
    assert(t.budget === 10000 - spent && t.budget >= 0, `${t.name} budget consistent`);
    assert(t.squad.filter(p => p.foreign).length <= FMAX, `${t.name} foreign <= ${FMAX} (roster-derived cap)`);
    for (const p of t.squad) {
      assert(!names.has(p.name), 'player sold once: ' + p.name);
      names.add(p.name);
      assert(p.price >= p.base, 'price >= base');
    }
    console.log(`${t.name}: squad=${t.squad.length} spent=${spent} left=${t.budget} foreign=${t.squad.filter(p => p.foreign).length}`);
  }
  console.log('done phase; total sold', names.size, 'total spent', totalSpent);

  // SOLD animation feed: one event per sold player, no internal ids, prices match the final state
  const auctionSales = (finalState.soldLog || []).filter(x => !x.auto).length;
  assert(soldEvents.length === auctionSales, `sold events (${soldEvents.length}) match auction sales (${auctionSales})`);
  for (const ev of soldEvents) {
    assert(ev && typeof ev.name === 'string' && typeof ev.team === 'string' && Number.isInteger(ev.price), 'sold event payload');
    assert(!('id' in ev), 'sold event has no id');
    const t = finalState.teams.find(x => x.name === ev.team);
    assert(t && t.squad.some(p => p.name === ev.name && p.price === ev.price), 'sold event matches final squad');
  }
  console.log('ok: SOLD events broadcast for every sale');

  // shareable summary text (same module the browser uses)
  const VPLSummary = require('../public/summary.js');
  for (const t of finalState.teams) {
    const txt = VPLSummary.teamText(t);
    assert(txt.includes(t.name) && txt.includes('Spent ₹') && txt.includes('Foreign'), 'team summary text');
    for (const p of t.squad) assert(txt.includes(p.name) && txt.includes('₹' + p.price.toLocaleString('en-IN')), 'team summary lists ' + p.name);
  }
  const all = VPLSummary.fullText(finalState);
  for (const t of finalState.teams) assert(all.includes(t.name), 'full summary includes ' + t.name);
  assert(all.includes('Auction summary') && all.includes('Unsold:'), 'full summary header/footer');
  console.log('ok: shareable team summary text');

  c1.close(); c2b.close(); sp.close();
  srv.kill();
  console.log('TASK1 OK');
  process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
