// Player card fields test (admin -> live state). Usage: node test/card.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { io } = require('socket.io-client');
const PORT = 5001 + Math.floor(Math.random() * 200);
const base = `http://localhost:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'card-secret', DATABASE_URL: '', VPL_NEW_MS: '600', VPL_BID_MS: '400', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', d => process.stdout.write('[srv] ' + d));
  srv.stderr.on('data', d => process.stderr.write('[srv!] ' + d));
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await sleep(100); try { up = (await fetch(base + '/admin')).ok; } catch {} }
  assert(up, 'server did not start');
  const req = async (method, url, body, cookie) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let data = {}; try { data = JSON.parse(raw); } catch { data = { raw }; }
    return { status: res.status, data, cookie: res.headers.get('set-cookie') };
  };
  try {
    const login = await req('POST', '/api/admin/login', { password: 'card-secret' });
    const cookie = login.cookie.split(';')[0];
    let list = (await req('GET', '/api/admin/players', undefined, cookie)).data.players;
    for (const p of list) assert((await req('DELETE', '/api/admin/players?name=' + encodeURIComponent(p.name), undefined, cookie)).status === 200, 'clear ' + p.name);

    assert((await req('POST', '/api/admin/players', { name: 'Long', role: 'BAT', base: 200, nickname: 'x'.repeat(41) }, cookie)).status === 400, 'nickname too long rejected');
    assert((await req('POST', '/api/admin/players', { name: 'Long', role: 'BAT', base: 200, performance: 'x'.repeat(241) }, cookie)).status === 400, 'performance too long rejected');
    assert((await req('POST', '/api/admin/players', { name: 'Long', role: 'BAT', base: 200, skills: 'x'.repeat(201) }, cookie)).status === 400, 'skills too long rejected');
    assert((await req('POST', '/api/admin/players', { name: 'Long', role: 'BAT', base: 200, experience: 'x'.repeat(81) }, cookie)).status === 400, 'experience too long rejected');

    const add = await req('POST', '/api/admin/players', { name: 'Card Star', role: 'AR', base: 250, foreign: 0,
      nickname: '  Chotu  ', experience: '5 years   district cricket', performance: '250 runs and 12 wickets last season', skills: 'Fast bowling, fielding, lower-order hitting' }, cookie);
    assert(add.status === 200, 'add card player');
    list = (await req('GET', '/api/admin/players', undefined, cookie)).data.players;
    assert(list.length === 1 && list[0].nickname === 'Chotu' && list[0].experience === '5 years district cricket', 'details stored + whitespace collapsed');
    assert((await req('PUT', '/api/admin/players', { original: 'Card Star', name: 'Card Star', role: 'AR', base: 250,
      nickname: 'Chotu', experience: '5 years district cricket', performance: '250 runs and 12 wickets last season', skills: 'Fast bowling, fielding, lower-order hitting' }, cookie)).status === 200, 'edit with details');

    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    for (const label of ['Nickname', 'Experience', 'Previous performance', 'Skills']) assert(html.includes(label), 'card label ' + label);

    const mk = name => new Promise(res => {
      const s = io(base, { transports: ['websocket'], forceNew: true });
      s.on('state', st => { s._st = st; });
      s.on('connect', () => { s.emit('join', { name, token: 'tok-' + name }); res(s); });
    });
    const c1 = await mk('Card Cap 1'), c2 = await mk('Card Cap 2'), sp = await mk('Card Spec');
    await sleep(100);
    c1.emit('captain'); await sleep(80); c2.emit('captain');
    for (let i = 0; i < 100 && !(sp._st && sp._st.phase === 'live'); i++) await sleep(20);
    const st = sp._st;
    assert(st.phase === 'live' && st.cur && st.cur.name === 'Card Star', 'the only player is current');
    assert(st.cur.nickname === 'Chotu', 'nickname in state');
    assert(st.cur.experience === '5 years district cricket', 'experience in state');
    assert(st.cur.performance === '250 runs and 12 wickets last season', 'performance in state');
    assert(st.cur.skills === 'Fast bowling, fielding, lower-order hitting', 'skills in state');
    assert(st.cur.base === 250 && st.cur.role === 'AR' && st.cur.foreign === 0, 'basic fields intact');
    assert(!JSON.stringify(st).includes('"id"'), 'no internal ids in state');
    // the card labels exist for the current player and values are present in the state used to render them
    console.log('ok: nickname, experience, previous performance, skills flow admin -> state -> player card');
    c1.close(); c2.close(); sp.close();
    console.log('TASK4 OK');
  } finally { srv.kill(); }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
