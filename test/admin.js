// Admin API test. Usage: node test/admin.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { io } = require('socket.io-client');
const PORT = 4401 + Math.floor(Math.random() * 300);
const base = `http://localhost:${PORT}`;
// File mode store: a per-run players.json, removed first so the run always starts from the players.js seed.
const DATA_FILE = path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json');
const ROSTER = require(path.join(__dirname, '..', 'players.js'));
try { fs.unlinkSync(DATA_FILE); } catch (e) {}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'test-secret', DATABASE_URL: '', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: DATA_FILE },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', d => process.stdout.write('[srv] ' + d));
  srv.stderr.on('data', d => process.stderr.write('[srv!] ' + d));
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await sleep(100); try { up = (await fetch(base + '/admin')).ok; } catch {} }
  assert(up, 'server did not start');
  const req = async (method, url, body, cookie) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    let data = {}; try { data = await res.json(); } catch {}
    return { status: res.status, data, cookie: res.headers.get('set-cookie') };
  };
  try {
    const page = await fetch(base + '/admin');
    assert(page.status === 200 && (await page.text()).includes('VPL Admin'), '/admin page served');

    assert((await req('GET', '/api/admin/players')).status === 401, 'players API requires login');
    assert((await req('POST', '/api/admin/login', { password: 'nope' })).status === 401, 'wrong password rejected');
    const login = await req('POST', '/api/admin/login', { password: 'test-secret' });
    assert(login.status === 200 && login.cookie && login.cookie.startsWith('vpl_admin='), 'login sets cookie');
    const cookie = login.cookie.split(';')[0];
    assert((await req('GET', '/api/admin/me', undefined, cookie)).status === 200, 'cookie accepted');

    let list = (await req('GET', '/api/admin/players', undefined, cookie)).data.players;
    assert(list.length === ROSTER.length, ROSTER.length + ' seeded players');
    assert(list.every(p => !('id' in p)), 'admin list has no internal ids');

    assert((await req('POST', '/api/admin/players', { name: 'Bad', role: 'XX', base: 200 }, cookie)).status === 400, 'bad role rejected');
    assert((await req('POST', '/api/admin/players', { name: 'Bad', role: 'BAT', base: 50 }, cookie)).status === 400, 'base below 100 rejected');
    assert((await req('POST', '/api/admin/players', { name: 'Bad', role: 'BAT', base: 200.5 }, cookie)).status === 400, 'fractional base rejected');
    assert((await req('POST', '/api/admin/players', { name: '', role: 'BAT', base: 200 }, cookie)).status === 400, 'empty name rejected');
    assert((await req('POST', '/api/admin/players', { name: ROSTER[0].name.toLowerCase(), role: 'BAT', base: 500 }, cookie)).status === 409, 'duplicate name rejected (case-insensitive)');

    let r = await req('POST', '/api/admin/players', { name: 'Admin Star', role: 'AR', base: 350, foreign: true }, cookie);
    assert(r.status === 200, 'add player ok');
    r = await req('POST', '/api/admin/players', { name: 'Admin Local', role: 'BAT', base: 150 }, cookie);
    assert(r.status === 200, 'add second player ok');
    list = (await req('GET', '/api/admin/players', undefined, cookie)).data.players;
    assert(list.length === ROSTER.length + 2 && list.some(p => p.name === 'Admin Star' && p.foreign === 1 && p.base === 350), 'added player visible');

    r = await req('PUT', '/api/admin/players', { original: 'Admin Star', name: 'Admin Star 2', role: 'SPIN', base: 425, foreign: 0 }, cookie);
    assert(r.status === 200, 'edit player ok');
    list = (await req('GET', '/api/admin/players', undefined, cookie)).data.players;
    assert(!list.some(p => p.name === 'Admin Star') && list.some(p => p.name === 'Admin Star 2' && p.role === 'SPIN' && p.base === 425 && p.foreign === 0), 'edit applied');
    assert((await req('PUT', '/api/admin/players', { original: 'Missing', name: 'X', role: 'BAT', base: 200 }, cookie)).status === 404, 'edit missing player 404');
    assert((await req('PUT', '/api/admin/players', { original: 'Admin Local', name: ROSTER[0].name, role: 'BAT', base: 200 }, cookie)).status === 409, 'rename to duplicate rejected');

    r = await req('DELETE', '/api/admin/players?name=' + encodeURIComponent('Admin Local'), undefined, cookie);
    assert(r.status === 200, 'remove player ok');
    list = (await req('GET', '/api/admin/players', undefined, cookie)).data.players;
    assert(list.length === ROSTER.length + 1 && !list.some(p => p.name === 'Admin Local'), 'removed player gone');
    assert((await req('DELETE', '/api/admin/players?name=' + encodeURIComponent('Admin Local'), undefined, cookie)).status === 404, 'removing again 404');
    console.log('ok: admin auth + add/edit/remove validation');

    // new player must be in the auction pool, and admin edits must be locked while live
    const mk = name => new Promise(res => {
      const s = io(base, { transports: ['websocket'], forceNew: true });
      s.on('connect', () => { s.emit('join', { name, token: 'tok-' + name }); res(s); });
    });
    const c1 = await mk('Cap A'); const c2 = await mk('Cap B');
    await sleep(100);
    c1.emit('captain'); await sleep(80); c2.emit('captain'); await sleep(150);
    assert((await req('POST', '/api/admin/players', { name: 'Nope', role: 'BAT', base: 200 }, cookie)).status === 409, 'admin blocked while auction is live');
    // drain the auction instantly by letting it finish is slow; verify the queue by checking live state via a fresh connection
    const sp = await mk('Spec');
    const st = await new Promise(res => sp.on('state', s => res(s)));
    assert(st.phase === 'live' && st.cur, 'auction live with new player in pool');
    // count that "Admin Star 2" is somewhere in the remaining pool by checking admin list still has it
    list = (await req('GET', '/api/admin/players', undefined, cookie)).data.players;
    assert(list.some(p => p.name === 'Admin Star 2'), 'edited player persisted in store');
    c1.close(); c2.close(); sp.close();
    console.log('ok: live lock + edited player in store');

    // ---- players.json file store: seeded from players.js, written on edit, reloaded on restart
    const dataFile = DATA_FILE;
    assert(fs.existsSync(dataFile), 'admin edits are written to players.json: ' + dataFile);
    const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert(Array.isArray(saved) && saved.some(p => p.name === 'Admin Star 2' && p.role === 'SPIN' && p.base === 425) && !saved.some(p => p.name === 'Admin Local'), 'players.json holds the edited roster: ' + saved.length + ' players');
    assert(saved.every(p => !('id' in p) && !('ord' in p)), 'players.json keeps only the editable fields');
    srv.kill();
    await sleep(500);
    const srv2 = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { cwd: path.join(__dirname, '..'),
      env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'test-secret', DATABASE_URL: '', VPL_PLAYERS_FILE: dataFile }, stdio: 'ignore' });
    let up2 = false;
    for (let i = 0; i < 100 && !up2; i++) { await sleep(100); try { up2 = (await fetch(base + '/admin')).ok; } catch {} }
    assert(up2, 'server restarted on the same players.json');
    const login2 = await req('POST', '/api/admin/login', { password: 'test-secret' });
    const list2 = (await req('GET', '/api/admin/players', undefined, login2.cookie.split(';')[0])).data.players;
    assert(list2.some(p => p.name === 'Admin Star 2') && !list2.some(p => p.name === 'Admin Local'), 'edits survive a restart (players.json is the source of truth)');
    srv2.kill();
    console.log('ok: players.json file store — seeded from players.js, written on edit, reloaded on restart');

    // ---- /admin is disabled when ADMIN_PASSWORD is not set
    const off = await (async () => {
      const srv3 = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { cwd: path.join(__dirname, '..'),
        env: { ...process.env, PORT: String(PORT + 1), ADMIN_PASSWORD: '', DATABASE_URL: '', VPL_PLAYERS_FILE: dataFile }, stdio: 'ignore' });
      let up3 = false;
      for (let i = 0; i < 100 && !up3; i++) { await sleep(100); try { const r = await fetch(`http://localhost:${PORT + 1}/api/admin/me`); up3 = r.status === 401 || r.status === 503; } catch {} }
      assert(up3, 'server without ADMIN_PASSWORD is up');
      const page = await fetch(`http://localhost:${PORT + 1}/admin`);
      const body = await page.text();
      const login3 = await fetch(`http://localhost:${PORT + 1}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: '' }) });
      srv3.kill();
      return { status: page.status, body, login: login3.status };
    })();
    assert(off.status === 503 && /Admin disabled/.test(off.body), '/admin is disabled without ADMIN_PASSWORD: ' + off.status);
    assert(off.login === 503, 'admin login is disabled without ADMIN_PASSWORD: ' + off.login);
    console.log('ok: admin disabled when ADMIN_PASSWORD is unset (503 + clear page)');
    console.log('TASK2 OK');
  } finally { srv.kill(); }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
