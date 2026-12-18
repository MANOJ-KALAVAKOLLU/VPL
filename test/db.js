// PostgreSQL persistence test against DATABASE_URL. Usage: DATABASE_URL=... node test/db.js
const { spawn } = require('child_process');
const path = require('path');
const { io } = require('socket.io-client');
const { Client: PgClient } = require('pg');
const PORT = 4701 + Math.floor(Math.random() * 200);
const base = `http://localhost:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const DB = process.env.DATABASE_URL;
const ROSTER = require(path.join(__dirname, '..', 'players.js'));
const VICTIM = ROSTER[0].name;   // a seeded player we remove to prove deletes are not re-seeded
const MX = 15, MN = 12;   // fixed squad limits

let srv = null;
async function start() {
  srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'db-secret', DATABASE_URL: DB, VPL_NEW_MS: '400', VPL_BID_MS: '300', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json'), VPL_PAUSE_MS: '600', VPL_CANCEL_MS: '800' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  srv.stdout.on('data', d => { log += d; process.stdout.write('[srv] ' + d); });
  srv.stderr.on('data', d => { log += d; process.stderr.write('[srv!] ' + d); });
  for (let i = 0; i < 100; i++) { await sleep(100); if (log.includes('VPL running')) return; }
  throw new Error('server did not start: ' + log);
}
async function stop() { if (srv) { const p = srv; srv = null; p.kill(); await new Promise(r => p.once('exit', r)); await sleep(150); } }
async function req(method, url, body, cookie) {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Connection: 'close', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const raw = await res.text();
  let data = {}; try { data = JSON.parse(raw); } catch { data = { raw: raw.slice(0, 200) }; }
  return { status: res.status, data, cookie: res.headers.get('set-cookie') };
}
async function login() {
  const r = await req('POST', '/api/admin/login', { password: 'db-secret' });
  assert(r.status === 200, 'db admin login');
  return r.cookie.split(';')[0];
}

class SC {
  constructor(name, token) {
    this.name = name; this.token = token; this.seat = -1; this.state = null;
    this.s = io(base, { transports: ['websocket'], forceNew: true });
    this.s.on('me', m => { this.seat = m.seat; });
    this.s.on('state', x => { this.state = x; });
  }
  connect() { return new Promise(res => this.s.on('connect', res)); }
  async waitFor(pred, ms = 8000, label = 'cond') {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (this.state && pred(this.state)) return this.state; await sleep(15); }
    throw new Error('timeout ' + label + ' ' + JSON.stringify(this.state && this.state.phase));
  }
}

(async () => {
  assert(DB, 'DATABASE_URL required');
  // fresh schema
  const pg = new PgClient({ connectionString: DB.replace(/[?&]sslmode=[^&]*/, ''), ssl: /localhost|127\.0\.0\.1/.test(DB) ? false : { rejectUnauthorized: false } });
  await pg.connect();
  await pg.query('DROP TABLE IF EXISTS players, app_meta, auctions CASCADE');
  await pg.end();

  await start();
  let cookie = await login();
  let list = (await req('GET', '/api/admin/players', undefined, cookie)).data.players;
  assert(list.length === ROSTER.length, 'seeded ' + ROSTER.length + ' players into DB, got ' + list.length);
  assert((await req('POST', '/api/admin/players', { name: 'DB Test Player', role: 'WK-BAT', base: 300, foreign: true }, cookie)).status === 200, 'db add');
  assert((await req('PUT', '/api/admin/players', { original: 'DB Test Player', name: 'DB Test Player 2', role: 'AR', base: 350, foreign: true,
    nickname: 'DB Nick', experience: '3 years', performance: '100 runs last season', skills: 'Batting, off-spin' }, cookie)).status === 200, 'db edit');
  assert((await req('DELETE', '/api/admin/players?name=' + encodeURIComponent(VICTIM), undefined, cookie)).status === 200, 'db remove');
  list = (await req('GET', '/api/admin/players', undefined, cookie)).data.players;
  assert(list.length === ROSTER.length && list.some(p => p.name === 'DB Test Player 2' && p.base === 350 && p.role === 'AR') && !list.some(p => p.name === VICTIM), 'db mutation in memory');
  console.log('ok: seeded + admin add/edit/remove persisted to Postgres');

  // restart: mutations must survive (and no re-seed because app_meta remembers)
  await stop(); await start();
  cookie = await login();
  list = (await req('GET', '/api/admin/players', undefined, cookie)).data.players;
  assert(list.length === ROSTER.length && list.some(p => p.name === 'DB Test Player 2') && !list.some(p => p.name === VICTIM) && !list.some(p => p.name === 'DB Test Player'), 'mutations survived restart');
  assert(list.filter(p => p.name === VICTIM).length === 0, 'deleted player not re-seeded');
  const dp = list.find(p => p.name === 'DB Test Player 2');
  assert(dp.nickname === 'DB Nick' && dp.experience === '3 years' && dp.performance === '100 runs last season' && dp.skills === 'Batting, off-spin', 'player card details survived restart');
  console.log('ok: players reloaded from Postgres after restart');

  // full auction, then verify the finished auction is saved
  const c1 = new SC('DB Cap 1', 'db-t1'), c2 = new SC('DB Cap 2', 'db-t2'), sp = new SC('DB Spec', 'db-t3');
  await Promise.all([c1.connect(), c2.connect(), sp.connect()]);
  c1.s.emit('join', { name: c1.name, token: c1.token }); c2.s.emit('join', { name: c2.name, token: c2.token }); sp.s.emit('join', { name: sp.name, token: sp.token });
  await sp.waitFor(s => s.phase === 'lobby', 3000, 'lobby');
  c1.s.emit('captain'); await sleep(80); c2.s.emit('captain');
  await c1.waitFor(s => s.phase === 'live', 3000, 'live');
  const bots = [c1, c2];
  const drive = i => {
    const c = bots[i], s = c.state; if (!s) return;
    const me = s.teams[c.seat]; if (!me) return;
    if (s.phase === 'live' && !s.paused && s.cur && me.can && s.lead !== c.seat) c.s.emit('bid', s.next);
    if (s.phase === 'pick' && s.unsold) { const pick = s.unsold.find(x => (me.pickable || []).includes(x.name)); if (pick) c.s.emit('pick', pick.name); }
  };
  const timer = setInterval(() => bots.forEach((c, i) => drive(i)), 15);
  bots.forEach((c, i) => c.s.on('state', () => drive(i)));
  let finalState;
  try { finalState = await c1.waitFor(s => s.phase === 'done', 90000, 'done'); } finally { clearInterval(timer); }
  const roster = new Set(finalState.unsold.map(p => p.name));
  for (const t of finalState.teams) {
    assert(t.squad.length >= MN && t.squad.length <= MX, 'squad size within the roster-derived limits');
    for (const p of t.squad) { assert(p.name !== VICTIM, 'removed player not in auction'); roster.add(p.name); }
  }
  assert(roster.has('DB Test Player 2'), 'added DB player was in the auction pool');
  console.log('ok: auction completed with DB-backed player list: ' + finalState.teams.map(t => `${t.name} ${t.squad.length}`).join(', '));

  let auctions = (await req('GET', '/api/admin/auctions', undefined, cookie)).data.auctions;
  assert(auctions.length === 1, 'one auction saved, got ' + auctions.length);
  assert(auctions[0].teams.length === 2 && auctions[0].teams.every(t => t.squad.length >= MN), 'saved auction summary has both squads');
  assert(!JSON.stringify(auctions[0]).includes('"id"'), 'saved summary carries no internal ids');
  console.log('ok: finished auction saved to Postgres');

  c1.s.close(); c2.s.close(); sp.s.close();
  await stop(); await start();
  cookie = await login();
  auctions = (await req('GET', '/api/admin/auctions', undefined, cookie)).data.auctions;
  assert(auctions.length === 1 && auctions[0].teams.length === 2, 'auction persisted across restart');
  console.log('ok: finished auction still present after restart');
  await stop();
  console.log('TASK3 OK');
  process.exit(0);
})().catch(async e => { console.error(e); await stop(); process.exit(1); });
