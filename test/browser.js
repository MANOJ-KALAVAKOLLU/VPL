// Headless Chrome end-to-end check of the browser UI (card, SOLD animation, share, PWA).
// Usage: node test/browser.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { io } = require('socket.io-client');

const PORT = 5601 + Math.floor(Math.random() * 200);
const CDP = 9401 + Math.floor(Math.random() * 200);
const base = `http://localhost:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const CHROME = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));

(async () => {
  assert(CHROME, 'Chrome/Edge not found');
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'pw', DATABASE_URL: '', VPL_NEW_MS: '6000', VPL_BID_MS: '1500', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json'), VPL_PAUSE_MS: '900', VPL_CANCEL_MS: '1200' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', d => process.stdout.write('[srv] ' + d));
  srv.stderr.on('data', d => process.stderr.write('[srv!] ' + d));
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await sleep(100); try { up = (await fetch(base + '/')).ok; } catch {} }
  assert(up, 'server up');

  // one player with full card details
  const login = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (method, url, body) => { const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
  const seed = (await api('GET', '/api/admin/players')).data.players;
  for (const p of seed) assert((await api('DELETE', '/api/admin/players?name=' + encodeURIComponent(p.name))).status === 200, 'clear');
  assert((await api('POST', '/api/admin/players', { name: 'Browser Star', role: 'AR', base: 300, foreign: 0, nickname: 'Champ', experience: '4 years club cricket', performance: '300 runs last season', skills: 'Cover drive, leg spin' })).status === 200, 'add card player');

  // headless browser
  const profile = path.join(os.tmpdir(), 'vpl-chrome-' + Date.now());
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*', '--remote-debugging-port=' + CDP, '--user-data-dir=' + profile, '--window-size=390,844', 'about:blank'], { stdio: 'ignore' });
  const stopAll = () => { try { chrome.kill(); } catch {} try { srv.kill(); } catch {} };
  try {
    let target = null;
    for (let i = 0; i < 100 && !target; i++) { await sleep(100); try { const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json(); target = list.find(t => t.type === 'page'); } catch {} }
    assert(target, 'chrome devtools target');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let seq = 0; const pending = new Map(); const errors = [];
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text + ' ' + (m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || ''));
    };
    const send = (method, params = {}) => new Promise(res => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
    const ev = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.result && r.result.exceptionDetails) throw new Error('page eval failed: ' + JSON.stringify(r.result.exceptionDetails));
      return r.result.result.value;
    };
    const until = async (expr, label, ms = 8000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { if (await ev(expr)) return true; await sleep(60); }
      throw new Error('timeout waiting for ' + label);
    };
    await send('Page.enable'); await send('Runtime.enable');
    await send('Page.navigate', { url: base + '/' });
    await until("document.readyState === 'complete' && typeof s !== 'undefined' && s.connected === true", 'socket connected');

    // join as spectator through the real UI
    await ev("$('nick').value = 'Browser Spec'; join(); true");
    await until("$('app').hidden === false", 'app shown');

    // two captains via socket clients
    const mk = name => new Promise(res => {
      const c = io(base, { transports: ['websocket'], forceNew: true });
      c.on('state', st => { c._st = st; });
      c.on('connect', () => { c.emit('join', { name, token: 'tok-' + name }); res(c); });
    });
    const c1 = await mk('Alpha'), c2 = await mk('Beta');
    await sleep(120); c1.emit('captain'); await sleep(100); c2.emit('captain');

    // player card
    await until("!!document.querySelector('#stage .card .pname') && document.querySelector('.pname').textContent === 'Browser Star'", 'player card');
    const card = JSON.parse(await ev("JSON.stringify({name: document.querySelector('.pname').textContent, labels: [...document.querySelectorAll('.facts dt')].map(x => x.textContent), values: [...document.querySelectorAll('.facts dd')].map(x => x.textContent)})"));
    assert(card.name === 'Browser Star', 'card name');
    assert(card.labels.join('|') === 'Nickname|Experience|Previous performance|Skills', 'card labels: ' + card.labels.join('|'));
    assert(card.values.join('|') === 'Champ|4 years club cricket|300 runs last season|Cover drive, leg spin', 'card values: ' + card.values.join('|'));
    console.log('ok: player card shows nickname, experience, previous performance and skills');

    // bid -> SOLD overlay
    c1.emit('bid', 300);
    await until("!$('soldFx').hidden && $('soldFx').classList.contains('show')", 'SOLD overlay', 5000);
    const sold = JSON.parse(await ev("JSON.stringify({name: $('soldName').textContent, meta: $('soldMeta').textContent, anim: getComputedStyle(document.querySelector('.stamp')).animationName})"));
    assert(sold.name === 'Browser Star' && sold.meta.includes('Alpha') && sold.meta.includes('300'), 'sold overlay content: ' + JSON.stringify(sold));
    assert(sold.anim === 'stampIn', 'sold CSS animation active, got ' + sold.anim);
    console.log('ok: SOLD overlay animates with player, team and price');

    // done phase -> share buttons
    await until("$('stage').textContent.includes('Auction complete')", 'done phase');
    await until("document.querySelectorAll('#teams .shareBtn').length === 2", 'team share buttons');
    await ev("Object.defineProperty(navigator, 'share', { configurable: true, value: async d => { window.__share = d; } }); true");
    await ev("[...document.querySelectorAll('button')].find(b => b.textContent.includes('Share full summary')).click(); true");
    await until("!!window.__share", 'full share');
    const full = JSON.parse(await ev("JSON.stringify(window.__share)"));
    assert(full.text.includes('Auction summary') && full.text.includes('Alpha') && full.text.includes('Beta') && full.text.includes('Browser Star'), 'full share text: ' + full.text);
    await ev("window.__share = null; [...document.querySelectorAll('#teams .shareBtn')].find(b => b.closest('.box').textContent.includes('Alpha')).click(); true");
    await until("!!window.__share", 'team share');
    const teamShare = JSON.parse(await ev("JSON.stringify(window.__share)"));
    assert(teamShare.text.includes('Alpha') && teamShare.text.includes('Browser Star ₹300') && teamShare.text.includes('Spent ₹300'), 'team share text: ' + teamShare.text);
    console.log('ok: share summary uses Web Share API with team + player details');

    // PWA in the browser
    const sw = await ev("navigator.serviceWorker.ready.then(r => r.active && r.active.scriptURL)");
    assert(sw === base + '/sw.js', 'service worker active: ' + sw);
    const manifestHref = await ev("document.querySelector('link[rel=manifest]').href");
    assert(manifestHref === base + '/manifest.webmanifest', 'manifest linked');
    console.log('ok: service worker active in browser + manifest linked');
    assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    console.log('TASK5 BROWSER OK');
    ws.close();
  } finally {
    stopAll();
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
