// Presence & pause redesign acceptance test — 2 captains + 2 spectators.
// The server is the single source of truth; this suite drives it over sockets and asserts every rule:
//  1 timer never depends on presence   2 unlimited pause, 90s auto-end, away-resume
//  3 online/away/open seat states      4 lift no-consecutive-bid while opponent is away
//  5 both away -> partial results      6 spectators always see the live auction
//  7 seat take-over / auto-approve / reclaim / hand-over / leave
//  8 second tab replaces the first     9 end-of-auction short squads auto-fill
// Usage: node test/presence.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const { io } = require(path.join(ROOT, 'node_modules', 'socket.io-client'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };

async function startServer(env = {}) {
  const port = 4600 + Math.floor(Math.random() * 300);
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ADMIN_PASSWORD: 'qa', DATABASE_URL: '',
      VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-presence-' + process.pid + '.json'), ...env },
    stdio: 'ignore',
  });
  for (let i = 0; i < 200; i++) { await sleep(50); try { const r = await fetch(`http://localhost:${port}/api/admin/me`); if (r.status === 401) return { port, srv, stop() { try { srv.kill(); } catch (e) {} } }; } catch (e) {} }
  throw new Error('server did not start');
}
async function setRoster(port, players) {
  const login = await fetch(`http://localhost:${port}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'qa' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (method, url, body) => fetch(`http://localhost:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const p of (await (await api('GET', '/api/admin/players')).json()).players) await api('DELETE', '/api/admin/players?name=' + encodeURIComponent(p.name));
  for (const p of players) { const r = await api('POST', '/api/admin/players', p); assert(r.status === 200, 'add ' + p.name); }
}
const roster = n => Array.from({ length: n }, (_, i) => ({ name: 'Player ' + String(i + 1).padStart(2, '0'), role: 'BAT', base: 100, foreign: 0 }));

function client(port, name, token) {
  const c = { name, token, seat: -1, state: null, systems: [], missed: [], s: io('http://localhost:' + port, { transports: ['websocket'], forceNew: true }) };
  c.s.on('me', m => { c.seat = m.seat; });
  c.s.on('state', x => { c.state = x; });
  c.s.on('system', d => c.systems.push(d));
  c.s.on('missed', d => c.missed.push(d));
  c.connect = () => new Promise(res => { if (c.s.connected) res(); else c.s.on('connect', res); });
  c.join = () => c.s.emit('join', { name, token });
  c.wait = async (pred, ms = 5000, label = 'state') => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { try { if (c.state && pred(c.state, c)) return c.state; } catch (e) {} await sleep(10); }
    throw new Error('timeout ' + name + ' ' + label + ': ' + JSON.stringify(c.state && { phase: c.state.phase, states: c.state.teams && c.state.teams.map(t => t.state), paused: c.state.paused, seat: c.seat, takeover: c.state.takeover }));
  };
  c.until = async (pred, ms = 3000, label = 'cond') => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (pred()) return true; await sleep(10); } throw new Error('timeout ' + name + ' ' + label); };
  c.bid = (price, lot) => new Promise(res => { let done = false; const fin = r => { if (!done) { done = true; res(r); } }; if (lot === undefined) c.s.emit('bid', price, fin); else c.s.emit('bid', price, lot, fin); setTimeout(() => fin({ timeout: true }), 1500); });
  c.close = () => { try { c.s.close(); } catch (e) {} };
  return c;
}
async function pairCaptains(port, aTok = 'tok-a', bTok = 'tok-b') {
  const A = client(port, 'Cap A', aTok), B = client(port, 'Cap B', bTok);
  await A.connect(); await B.connect(); A.join(); B.join();
  await A.wait(s => s.phase === 'lobby', 4000, 'lobby');
  await sleep(50);
  A.s.emit('captain', { name: 'Alpha', color: '#38bdf8', emoji: '🦁' });
  await A.wait(s => s.teams.length === 1, 4000, 'team1');
  B.s.emit('captain', { name: 'Beta', color: '#a78bfa', emoji: '🐯' });
  await A.wait(s => s.phase === 'live' && s.cur, 5000, 'live');
  return { A, B };
}
async function spectators(port, ...names) {
  const out = [];
  for (let i = 0; i < names.length; i++) { const c = client(port, names[i], 'fan-' + i + '-' + Math.random().toString(36).slice(2)); await c.connect(); c.join(); await c.wait(s => s.phase, 3000, 'joined'); out.push(c); }
  return out;
}

// 1 + 6: the clock never depends on presence and spectators always see the live auction.
async function rule1and6() {
  const S = await startServer({ VPL_NEW_MS: '1000', VPL_BID_MS: '1000', VPL_PREVIEW_MS: '0', VPL_AWAY_MS: '300', VPL_PICK_MS: '0' });
  try {
    await setRoster(S.port, roster(6));
    const { A, B } = await pairCaptains(S.port);
    const [X] = await spectators(S.port, 'Fan X');
    await X.wait(s => s.phase === 'live' && s.cur, 3000, 'spectator sees live');
    const lot0 = A.state.lot;
    B.close();                                   // a captain leaves mid-auction
    await A.wait(s => s.lot > lot0, 5000, 'lot advances while B is away');
    assert(A.state.phase === 'live' && A.state.cur, 'auction keeps running without B');
    assert(X.state.phase === 'live', 'spectator still sees the live auction, never an offline page');
    console.log('ok: rule 1+6 — clock independent of presence; spectator stays on the live auction');
    A.close(); X.close();
  } finally { S.stop(); }
}

// 2: unlimited pauses, 90s auto-end (shrunk), and away-resume.
async function rule2() {
  const S = await startServer({ VPL_NEW_MS: '60000', VPL_BID_MS: '60000', VPL_PAUSE_MS: '1200', VPL_AWAY_MS: '400' });
  try {
    await setRoster(S.port, roster(6));
    const { A, B } = await pairCaptains(S.port);
    for (let n = 0; n < 3; n++) { A.s.emit('pause'); await A.wait(s => s.paused === 'Alpha', 2000, 'pause ' + n); A.s.emit('resume'); await A.wait(s => !s.paused, 2000, 'resume ' + n); }
    A.s.emit('pause'); await A.wait(s => s.paused === 'Alpha'); B.s.emit('resume'); await A.wait(s => !s.paused, 2000, 'other captain resumes');
    A.s.emit('pause'); await A.wait(s => s.paused === 'Alpha'); await A.wait(s => !s.paused, 3500, 'pause auto-ends');
    A.s.emit('pause'); await A.wait(s => s.paused === 'Alpha');
    A.close();                                   // pauser leaves: pause must lift once they are away
    await B.wait(s => !s.paused, 3000, 'pause lifts when pauser away');
    console.log('ok: rule 2 — unlimited pause/resume, auto-end, and auto-resume when the pauser is away');
    B.close();
  } finally { S.stop(); }
}

// 3: online -> away -> open with the right thresholds.
async function rule3() {
  const S = await startServer({ VPL_NEW_MS: '60000', VPL_BID_MS: '60000', VPL_AWAY_MS: '400', VPL_SEAT_OPEN_MS: '1500' });
  try {
    await setRoster(S.port, roster(6));
    const { A, B } = await pairCaptains(S.port);
    B.close();
    await A.wait(s => s.teams[1].state === 'online', 1000, 'grace keeps online');
    await A.wait(s => s.teams[1].state === 'away', 2500, 'away after grace');
    assert(A.state.teams[1].offlineFor >= 400, 'away exposes an offline timer');
    await A.wait(s => s.teams[1].state === 'open', 3500, 'open after 2 min (shrunk)');
    console.log('ok: rule 3 — online/away/open seat states with a held-seat timer');
    A.close();
  } finally { S.stop(); }
}

// 4: a leading captain can NEVER bid again — no exception for an away/open opponent.
// With the opponent away the single active captain bids once and the timer decides; skipped lots go unsold to round 2.
async function rule4() {
  const S = await startServer({ VPL_NEW_MS: '1200', VPL_BID_MS: '1200', VPL_AWAY_MS: '400' });
  try {
    await setRoster(S.port, roster(6));
    const { A, B } = await pairCaptains(S.port);
    B.close();
    await A.wait(s => s.teams[1].state === 'away', 2000, 'B away');
    let st = A.state;
    const lotName = st.cur.name;
    const r1 = await A.bid(st.next, st.lot); assert(r1.ok, 'A opens at base: ' + JSON.stringify(r1));
    st = await A.wait(s => s.lead === 0, 2000, 'A leads');
    assert(A.state.teams[0].why === 'leading', 'server flags the leader as leading: ' + A.state.teams[0].why);
    const r2 = await A.bid(st.next, st.lot);
    assert(!r2.ok && r2.reason === 'leading', 'a leading captain can never bid again, even with the opponent away: ' + JSON.stringify(r2));
    // the timer decides: the unopposed lot sells to A at base after A's single bid
    st = await A.wait(s => s.soldLog.length >= 1, 4000, 'A wins the unopposed lot');
    assert(st.soldLog[0].name === lotName && st.soldLog[0].bids === 1 && st.soldLog[0].price === st.soldLog[0].base, 'unopposed lot sells at base after one bid: ' + JSON.stringify(st.soldLog[0]));
    // a lot A never bids on goes unsold and comes back in round 2
    const undo = await A.wait(s => s.unsold.length >= 1, 6000, 'a skipped lot goes unsold');
    assert(undo.unsold.length >= 1, 'skipped lots go unsold');
    console.log('ok: rule 4 — a leading captain never bids again (no away exception); unopposed lots sell at base or go unsold to round 2');
    A.close();
  } finally { S.stop(); }
}

// 5: both captains away -> partial results saved, anyone may start a new auction.
async function rule5() {
  const S = await startServer({ VPL_NEW_MS: '60000', VPL_BID_MS: '60000', VPL_AWAY_MS: '300', VPL_BOTH_AWAY_MS: '1500' });
  try {
    await setRoster(S.port, roster(6));
    const { A, B } = await pairCaptains(S.port);
    const [X] = await spectators(S.port, 'Fan X');
    A.close(); B.close();
    await X.wait(s => s.phase === 'done', 6000, 'partial results after both away');
    assert(X.state.result && X.state.result.partial === true, 'saved snapshot is marked partial: ' + JSON.stringify(X.state.result && X.state.result.partial));
    const ack = await new Promise(res => X.s.emit('newLobby', res));
    await X.wait(s => s.phase === 'lobby', 4000, 'anyone can start a new auction');
    assert(ack && ack.phase === 'lobby', 'newLobby ack returns the fresh lobby');
    console.log('ok: rule 5 — both away ends with a partial save; anyone can start the next auction');
    X.close();
  } finally { S.stop(); }
}

// 7: take-over (approve + auto-approve), reclaim, hand-over and leave.
async function rule7() {
  // 7a: leave opens the seat; another captain approves the take-over; team/purse/squad are inherited.
  {
    const S = await startServer({ VPL_NEW_MS: '60000', VPL_BID_MS: '60000', VPL_AWAY_MS: '300', VPL_TAKE_APPROVE_MS: '1500' });
    try {
      await setRoster(S.port, roster(6));
      const { A, B } = await pairCaptains(S.port);
      const [X] = await spectators(S.port, 'Fan X');
      await new Promise(res => A.s.emit('leaveSeat', res));
      await X.wait(s => s.teams[0].state === 'open', 2000, 'seat open after leave');
      assert(A.seat === -1, 'the leaving captain becomes a spectator');
      const ack = await new Promise(res => X.s.emit('takeOver', 0, res));
      assert(ack.ok, 'take-over accepted: ' + JSON.stringify(ack));
      await X.wait(s => s.takeover && s.takeover.seat === 0, 2000, 'claim pending');
      await new Promise(res => B.s.emit('approveTakeover', res));
      await X.wait(s => s.teams[0].cap === 'Fan X' && s.teams[0].state === 'online', 3000, 'take-over applied');
      assert(X.seat === 0 && X.state.teams[0].name === 'Alpha', 'take-over inherits team name and sets the new cap: ' + JSON.stringify(X.state.teams[0]));
      assert(X.state.teams[0].budget === 10000, 'take-over inherits the purse');
      console.log('ok: rule 7a — leave opens the seat, another captain approves the take-over, team/purse inherited');
      A.close(); B.close(); X.close();
    } finally { S.stop(); }
  }
  // 7b: a pending take-over auto-approves after the window.
  {
    const S = await startServer({ VPL_NEW_MS: '60000', VPL_BID_MS: '60000', VPL_AWAY_MS: '300', VPL_TAKE_APPROVE_MS: '1000' });
    try {
      await setRoster(S.port, roster(6));
      const { A, B } = await pairCaptains(S.port);
      const [X] = await spectators(S.port, 'Fan X');
      await new Promise(res => B.s.emit('leaveSeat', res));
      await X.wait(s => s.teams[1].state === 'open', 2000, 'seat open');
      await new Promise(res => X.s.emit('takeOver', 1, res));
      await X.wait(s => s.teams[1].cap === 'Fan X' && s.teams[1].state === 'online', 3500, 'auto-approved take-over');
      console.log('ok: rule 7b — a take-over auto-approves when the 20s window runs out');
      A.close(); B.close(); X.close();
    } finally { S.stop(); }
  }
  // 7c: the original captain reclaims the seat by returning before the take-over completes.
  {
    const S = await startServer({ VPL_NEW_MS: '60000', VPL_BID_MS: '60000', VPL_AWAY_MS: '300', VPL_SEAT_OPEN_MS: '900', VPL_TAKE_APPROVE_MS: '4000' });
    try {
      await setRoster(S.port, roster(6));
      const { A, B } = await pairCaptains(S.port);
      const [X] = await spectators(S.port, 'Fan X');
      A.close();
      await X.wait(s => s.teams[0].state === 'open', 3000, 'seat open after long away');
      await new Promise(res => X.s.emit('takeOver', 0, res));
      await X.wait(s => s.takeover && s.takeover.seat === 0, 2000, 'claim pending');
      const A2 = client(S.port, 'Cap A', 'tok-a'); await A2.connect(); A2.join();
      await A2.until(() => A2.seat === 0, 2500, 'original captain reclaims');
      await X.wait(s => !s.takeover, 2000, 'claim cancelled on reclaim');
      console.log('ok: rule 7c — the original captain reclaims the seat simply by returning');
      A2.close(); B.close(); X.close();
    } finally { S.stop(); }
  }
  // 7d: a captain can hand the seat over to a chosen spectator.
  {
    const S = await startServer({ VPL_NEW_MS: '60000', VPL_BID_MS: '60000' });
    try {
      await setRoster(S.port, roster(6));
      const { A, B } = await pairCaptains(S.port);
      const [X] = await spectators(S.port, 'Fan X');
      await new Promise(res => A.s.emit('handOver', X.s.id, res));
      await X.wait(s => s.teams[0].cap === 'Fan X' && s.teams[0].state === 'online', 3000, 'hand-over to chosen spectator');
      assert(X.seat === 0, 'hand-over gives the seat to the chosen spectator');
      console.log('ok: rule 7d — captains can hand their seat to a chosen spectator');
      A.close(); B.close(); X.close();
    } finally { S.stop(); }
  }
}

// 8: same login in a second tab replaces the first.
async function rule8() {
  const S = await startServer({ VPL_NEW_MS: '60000', VPL_BID_MS: '60000' });
  try {
    await setRoster(S.port, roster(6));
    const { A, B } = await pairCaptains(S.port);
    const A2 = client(S.port, 'Cap A', 'tok-a'); await A2.connect(); A2.join();
    await A.until(() => A.s.connected === false, 3000, 'first tab dropped');
    await A2.wait(s => s.teams[0].state === 'online', 3000, 'second tab is the captain');
    assert(A2.seat === 0, 'seat stays online across the tab swap');
    console.log('ok: rule 8 — a second tab with the same login replaces the first');
    A.close(); A2.close(); B.close();
  } finally { S.stop(); }
}

// 9: end-of-auction short squads auto-fill from unsold at base price.
async function rule9() {
  const S = await startServer({ VPL_NEW_MS: '250', VPL_BID_MS: '250', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0' });
  try {
    const R = 10;   // 10 players → roster-derived max 5, min 2
    await setRoster(S.port, roster(R));
    const { A, B } = await pairCaptains(S.port);
    await A.wait(s => s.phase === 'done', 20000, 'auction finishes');
    const st = A.state;
    const MX = st.maxSquad, MN = st.minSquad;
    const sizes = st.teams.map(t => t.squad.length);
    assert(MX === 15 && MN === 12, 'fixed squad limits: max ' + MX + ', min ' + MN);
    assert(sizes[0] === Math.ceil(R / 2) && sizes[1] === Math.floor(R / 2), 'a pool smaller than the min is split evenly between the squads: ' + JSON.stringify(sizes));
    assert(st.unsold.length === 0 && st.soldLog.length === R, 'every player was auto-filled: ' + st.unsold.length + '/' + st.soldLog.length);
    assert(st.soldLog.some(x => x.auto), 'auto-filled buys are logged');
    assert(st.soldLog.filter(x => x.auto).every(x => x.price === x.base), 'auto-fill is always at base price');
    console.log('ok: rule 9 — end-of-auction short squads auto-fill from unsold at base price');
    A.close(); B.close();
  } finally { S.stop(); }
}

(async () => {
  const t0 = Date.now();
  await rule1and6();
  await rule2();
  await rule3();
  await rule4();
  await rule5();
  await rule7();
  await rule8();
  await rule9();
  console.log('\nPRESENCE OK — all rules passed in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
