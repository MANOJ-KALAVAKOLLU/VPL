// Presence & pause UI acceptance test — 2 captains + 2 spectators at 320x607 and 390x844.
// Exercises the on-screen side of the redesign: seat state pills + timers, the self reconnecting banner,
// the Squads "Watching (n)" list, take-over / hand-over controls, chat system strips and the
// "you missed N players" summary. Server truth is covered by test/presence.js.
// Usage: node test/presence-ui.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'screenshots');
const CHROME = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const VIEWPORTS = [[320, 607], [390, 844]];
let portSeq = 4700 + Math.floor(Math.random() * 200);
let cdpSeq = 9700 + Math.floor(Math.random() * 200);
const PORT = () => 4700 + Math.floor(Math.random() * 300);

async function startServer(env = {}) {
  const port = PORT();
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ADMIN_PASSWORD: 'pw', DATABASE_URL: '',
      VPL_NEW_MS: '2500', VPL_BID_MS: '2500', VPL_PREVIEW_MS: '0', PPL_TRANSITION_MS: '0',
      VPL_AWAY_MS: '600', VPL_SEAT_OPEN_MS: '5000', VPL_BOTH_AWAY_MS: '60000', VPL_TAKE_APPROVE_MS: '6000', VPL_PAUSE_MS: '8000',
      VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-presui-' + process.pid + '.json'), ...env },
    stdio: 'ignore',
  });
  for (let i = 0; i < 200; i++) { await sleep(50); try { const r = await fetch(`http://localhost:${port}/api/admin/me`); if (r.status === 401) return { port, srv, stop() { try { srv.kill(); } catch (e) {} } }; } catch (e) {} }
  try { srv.kill(); } catch (e) {}
  throw new Error('server did not start');
}
async function setRoster(port, players) {
  const login = await fetch(`http://localhost:${port}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (method, url, body) => fetch(`http://localhost:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const p of (await (await api('GET', '/api/admin/players')).json()).players) await api('DELETE', '/api/admin/players?name=' + encodeURIComponent(p.name));
  for (const p of players) { const r = await api('POST', '/api/admin/players', p); assert(r.status === 200, 'add ' + p.name); }
}
const roster = n => Array.from({ length: n }, (_, i) => ({ name: 'Player ' + String(i + 1).padStart(2, '0'), role: 'BAT', base: 100, foreign: 0 }));

async function launch(label, w, h, url, errors) {
  const profile = path.join(os.tmpdir(), `vpl-presui-${label}-${Date.now()}`);
  const cdp = cdpSeq++;
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*', '--remote-debugging-port=' + cdp, '--user-data-dir=' + profile, '--window-size=' + w + ',' + h, 'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 150 && !target; i++) { await sleep(60); try { target = (await (await fetch(`http://127.0.0.1:${cdp}/json/list`)).json()).find(t => t.type === 'page'); } catch (e) {} }
  assert(target, label + ': no devtools target');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0; const pending = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } else if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; errors.push(label + ': ' + ((d.exception && d.exception.description) || d.text)); } };
  const send = (method, params = {}) => new Promise(res => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.result && r.result.exceptionDetails) throw new Error(label + ' eval failed: ' + ((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text) + ' :: ' + String(expression).slice(0, 120)); return r.result && r.result.result ? r.result.result.value : undefined; };
  const until = async (expr, desc, ms = 9000) => { const t0 = Date.now(); let last = null; while (Date.now() - t0 < ms) { try { if (await evaluate(expr)) return true; } catch (e) { last = e; } await sleep(30); } throw new Error(`timeout waiting for ${desc} (${label})` + (last ? ' :: ' + last.message : '')); };
  const shot = async name => { const r = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }); fs.mkdirSync(SHOTS, { recursive: true }); fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.result.data, 'base64')); };
  const setViewport = async (vw, vh) => { await send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: true, screenWidth: vw, screenHeight: vh }); await sleep(240); };
  const close = async () => { try { ws.close(); } catch (e) {} try { chrome.kill(); } catch (e) {} await sleep(120); try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} };
  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: true, screenWidth: w, screenHeight: h });
  await send('Page.navigate', { url });
  await until("document.readyState === 'complete' && typeof s !== 'undefined' && s.connected === true", 'app ready', 20000);
  return { label, evaluate, until, shot, setViewport, close };
}
const joinAs = async (p, nick) => { await p.evaluate(`localStorage.nick = ${JSON.stringify(nick)}; $('nick').value = ${JSON.stringify(nick)}; $('joinBtn').click(); true`); await p.until("$('app').hidden === false", 'app shown'); };
const captain = async (p, id) => { await p.evaluate(`s.emit('captain', ${JSON.stringify(id)}); true`); };

async function run(vw, vh) {
  const errors = [];
  const S = await startServer();
  const tag = vw + 'x' + vh;
  const A = await launch('A' + vw, vw, vh, `http://localhost:${S.port}/`, errors);
  const B = await launch('B' + vw, vw, vh, `http://localhost:${S.port}/`, errors);
  const X = await launch('X' + vw, vw, vh, `http://localhost:${S.port}/`, errors);
  const Y = await launch('Y' + vw, vw, vh, `http://localhost:${S.port}/`, errors);
  try {
    await setRoster(S.port, roster(20));
    // 2 captains + 2 spectators
    await joinAs(A, 'Cap A'); await captain(A, { name: 'Alpha', color: '#38bdf8', emoji: '🦁' });
    await A.until("S.teams.length === 1", 'A captain');
    await joinAs(B, 'Cap B'); await captain(B, { name: 'Beta', color: '#a78bfa', emoji: '🐯' });
    await A.until("S.phase === 'live' && S.teams.length === 2 && $('viewLive').hidden === false", 'live');
    await joinAs(X, 'Fan X'); await joinAs(Y, 'Fan Y');
    await X.until("typeof S !== 'undefined' && S.phase === 'live' && $('viewLive').hidden === false", 'X sees live');
    await Y.until("typeof S !== 'undefined' && S.phase === 'live' && $('viewLive').hidden === false", 'Y sees live');

    // spectators always see the live auction, never an offline page
    assert(await X.evaluate("$('viewLive').hidden === false && $('viewLobby').hidden === true"), tag + ' spectator X stays on the live auction');
    // online seats show no away pill
    assert(await A.evaluate("$('tState0').hidden === true && $('tState1').hidden === true"), tag + ' online seats show no pill');

    // ---- captain B drops: B shows the self reconnect banner, A sees B "away" with a timer + an offline strip
    await B.evaluate("s.io.reconnection(false); s.io.engine.close(); true");
    await B.until("s.connected === false", 'B socket closed');
    await B.until("$('reconnectBanner').hidden === false", 'B shows the reconnecting banner', 3000);
    await A.until("$('tState1').hidden === false && /away \\d+:\\d\\d/.test($('tState1').textContent)", 'A shows B away with a timer', 4000);
    await A.until("[...document.querySelectorAll('#log .sysStrip')].some(x => /offline/i.test(x.textContent))", 'A chat strip shows B offline');
    assert(await X.evaluate("$('viewLive').hidden === false"), tag + ' spectator still on the live auction while a captain is away');
    // let at least one player resolve while B is away so B has something to catch up on
    await A.until("(S.soldLog.length + S.unsold.length) >= 1", 'a player resolves while B is away', 9000);
    await sleep(300);

    // ---- B returns: "returned" strip + a "you missed N players" summary
    await B.evaluate("s.io.reconnection(true); s.connect(); true");
    await B.until("s.connected === true && S.teams[1] && S.teams[1].state === 'online'", 'B back online', 15000);
    await B.until("$('missedBanner').hidden === false && /You missed \\d+ player/.test($('missedBanner').textContent)", 'B shows the missed-players summary', 6000);
    await A.until("[...document.querySelectorAll('#log .sysStrip')].some(x => /is back/i.test(x.textContent))", 'A chat strip shows B returned');
    await B.evaluate("$('missedBanner').querySelector('button').click(); true");
    await B.until("$('missedBanner').hidden === true", 'missed summary dismissed');
    assert(await A.evaluate("$('tState1').hidden === true"), tag + ' B back online hides the pill');

    // ---- pause: chat strips + the other captain sees who paused and can resume
    await A.evaluate("s.emit('pause'); true");
    await X.until("[...document.querySelectorAll('#log .sysStrip')].some(x => /paused the auction/i.test(x.textContent))", 'paused strip');
    await X.until("/Paused by/.test($('bidHint').textContent)", 'spectator is told who paused');
    await B.until("/Paused by/.test($('bidHint').textContent) && $('bidBtn').textContent === 'Resume' && !$('bidBtn').disabled", 'the other captain sees who paused + Resume');
    await B.evaluate("$('bidBtn').click(); true");
    await X.until("!S.paused", 'resumed', 12000);
    await X.until("[...document.querySelectorAll('#log .sysStrip')].some(x => /resumed the auction/i.test(x.textContent))", 'resumed strip');

    // ---- Squads panel: Watching (n) + take-over / hand-over controls
    await X.evaluate("document.querySelector('.tab[data-pane=\"squads\"]').click(); true");
    await X.until("!$('sheet').hidden && $('paneSquads').classList.contains('active')", 'X squads open');
    const watch = await X.evaluate("$('teams').textContent");
    assert(/Watching \(\d+\)/.test(watch) && watch.includes('Alpha') && watch.includes('Beta') && watch.includes('Fan X') && watch.includes('Fan Y'), tag + ' squads shows both teams then Watching: ' + watch.slice(0, 180));
    assert(await X.evaluate("$('teams').querySelectorAll('.watchRow').length >= 2"), tag + ' watching lists the spectators');
    await X.shot('presence-' + tag + '-squads-watching.png');
    await X.evaluate("document.querySelector('.tab[data-pane=\"squads\"]').click(); true");
    await X.until("$('sheet').hidden === true", 'X squads closed');
    // a captain finds the seat actions in the panel "⋯" menu, each with a confirm step
    await A.evaluate("document.querySelector('.tab[data-pane=\"squads\"]').click(); true");
    await A.until("!$('sheet').hidden && $('paneSquads').classList.contains('active')", 'A squads open');
    await A.evaluate("$('squadsMore').click(); true");
    await A.until("!$('squadsMenu').hidden && /Hand over to Fan X/.test($('squadsMenu').textContent)", 'A menu lists hand over');
    await A.evaluate("[...$('squadsMenu').querySelectorAll('button')].find(b => b.textContent.trim() === 'Hand over to Fan X').click(); true");
    await A.until("/Hand over your seat to Fan X\\?/.test($('squadsMenu').textContent)", 'hand-over confirm says what it confirms');
    await A.shot('presence-' + tag + '-menu-handover-confirm.png');
    await A.evaluate("[...$('squadsMenu').querySelectorAll('button')].find(b => /Cancel/.test(b.textContent)).click(); true");
    await A.evaluate("document.querySelector('.tab[data-pane=\"squads\"]').click(); true");
    await A.until("$('sheet').hidden === true", 'A squads closed');

    // ---- seat opens (captain B leaves) -> spectators get "Take over"; the other captain approves
    await B.evaluate("s.emit('leaveSeat'); true");
    await X.until("S.teams[1].state === 'open'", 'seat 1 open');
    await X.until("$('seatBanner').hidden === false && /seat is open/.test($('seatBanner').textContent)", 'X sees the open-seat banner', 5000);
    await X.shot('presence-' + tag + '-seat-open.png');
    await X.evaluate("$('seatBanner').querySelector('button').click(); true");
    await X.until("$('seatBanner').hidden === false && /Take this seat\\?/.test($('seatBanner').textContent)", 'take-over confirm asks what it does', 5000);
    await X.evaluate("$('seatBanner').querySelector('button').click(); true");
    await A.until("$('seatBanner').hidden === false && /Approve/.test($('seatBanner').textContent)", 'A can approve the take-over', 5000);
    await A.evaluate("$('seatBanner').querySelector('button').click(); true");
    await X.until("seat === 1 && S.teams[1].state === 'online'", 'X became the captain of seat 1', 6000);

    // ---- layout: no page scroll and the presence UI stays on screen
    for (const p of [A, X]) {
      const g = await p.evaluate("({ vw: innerWidth, vh: innerHeight, docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight, liveHidden: $('viewLive').hidden })");
      assert(g.docW <= vw && g.docH <= vh, tag + ' ' + p.label + ' no page scroll: ' + JSON.stringify(g));
    }
    const within = await A.evaluate(`(() => {
      const r = id => { const el = $(id); if (!el || el.hidden) return null; const b = el.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right) }; };
      return { vw: innerWidth, vh: innerHeight, seat: r('seatBanner'), missed: r('missedBanner'), recon: r('reconnectBanner'), card: r('team0') };
    })()`);
    for (const k of ['seat', 'missed', 'recon', 'card']) {
      const box = within[k]; if (!box) continue;
      assert(box.t >= -1 && box.b <= within.vh + 1 && box.l >= -1 && box.r <= within.vw + 1, tag + ' ' + k + ' on screen: ' + JSON.stringify(box));
    }
    assert(errors.length === 0, tag + ' no console errors: ' + errors.join(' | '));
    console.log('ok: ' + tag + ' — away pill + timer, self reconnect banner, missed summary, chat strips, watching list, hand-over + take-over, spectators stay live; no page scroll');
  } finally {
    await A.close(); await B.close(); await X.close(); await Y.close(); S.stop();
  }
}

(async () => {
  assert(CHROME, 'Chrome/Edge not found');
  for (const [vw, vh] of VIEWPORTS) await run(vw, vh);
  console.log('\nPRESENCE UI OK — 2 captains + 2 spectators at 320x607 and 390x844');
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
