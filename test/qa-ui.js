// Browser QA (CDP, headless Chrome): layouts at 390x844 / 320x568 / 360x640 / 844x390 / 667x375,
// 48px targets, WK · BAT display (never "WK-BAT"), keyboard-open chat, wake lock, reconnect +
// server-restart messaging, service-worker network-first, XSS/emoji names + chat, double-tap bid,
// closed/stale toasts, pause UI, done view + poster, pick UI.
// Usage: node test/qa-ui.js [1|done|2|3|all]
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { io } = require('socket.io-client');
const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'screenshots');
const CHROME = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
let cdpSeq = 9600 + Math.floor(Math.random() * 200);
let portSeq = 4500 + Math.floor(Math.random() * 150);

async function waitUp(port, srv) {
  for (let i = 0; i < 200; i++) {
    await sleep(50);
    if (srv && srv.exitCode !== null) throw new Error('server exited early');
    try { const r = await fetch(`http://localhost:${port}/api/admin/me`); if (r.status === 401) return; } catch (e) {}
  }
  throw new Error('server did not start on ' + port);
}
async function startServer(env = {}, port) {
  port = port || (portSeq++);
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT,
    env: { ...process.env, PORT: String(port), ADMIN_PASSWORD: 'qa-secret', DATABASE_URL: '', VPL_NEW_MS: '180000', VPL_BID_MS: '180000', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json'), ...env }, stdio: 'ignore' });
  await waitUp(port, srv);
  return { port, srv, stop() { try { srv.kill(); } catch (e) {} } };
}
async function adminApi(port, method, url, body, cookie) {
  const r = await fetch(`http://localhost:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j, cookie: r.headers.get('set-cookie') };
}
async function setRoster(port, players) {
  const login = await adminApi(port, 'POST', '/api/admin/login', { password: 'qa-secret' });
  assert(login.status === 200, 'admin login: ' + JSON.stringify(login.body));
  const cookie = login.cookie.split(';')[0];
  const list = await adminApi(port, 'GET', '/api/admin/players', undefined, cookie);
  for (const p of list.body.players) { const d = await adminApi(port, 'DELETE', '/api/admin/players?name=' + encodeURIComponent(p.name), undefined, cookie); assert(d.status === 200, 'delete ' + p.name + ': ' + JSON.stringify(d.body)); }
  for (const p of players) { const a = await adminApi(port, 'POST', '/api/admin/players', p, cookie); assert(a.status === 200, 'add ' + p.name + ': ' + JSON.stringify(a.body)); }
  return cookie;
}
function sock(port, name, token) {
  const c = { name, token, seat: -1, state: null, events: [], chats: [], s: io('http://localhost:' + port, { transports: ['websocket'], forceNew: true }) };
  c.s.on('me', m => { c.seat = m.seat; });
  c.s.on('state', x => { c.state = x; });
  c.s.on('chat', m => { c.chats.push(m); });
  c.s.on('reaction', r => c.events.push({ type: 'reaction', ...r }));
  c.connect = () => new Promise(res => { if (c.s.connected) res(); else c.s.on('connect', res); });
  c.waitState = async (pred, ms = 8000, label = 'state') => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { try { if (c.state && pred(c.state)) return c.state; } catch (e) {} await sleep(8); }
    const s = c.state;
    throw new Error(`timeout waiting for ${label} (${name}): ` + JSON.stringify(s && { phase: s.phase, round: s.round, cur: s.cur && s.cur.name, lead: s.lead, paused: s.paused, pickTurn: s.pickTurn }));
  };
  c.until = async (fn, ms = 5000, label = 'condition') => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (fn(c)) return true; } catch (e) {} await sleep(10); } throw new Error('timeout waiting for ' + label + ' (' + name + ')'); };
  c.close = () => { try { c.s.close(); } catch (e) {} };
  return c;
}

async function launch(label, w, h, url, errors, opts = {}) {
  const profile = path.join(os.tmpdir(), `vpl-qaui-${label}-${Date.now()}`);
  const cdp = cdpSeq++;
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*', '--remote-debugging-port=' + cdp, '--user-data-dir=' + profile, '--window-size=' + w + ',' + h, 'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 150 && !target; i++) { await sleep(60); try { const list = await (await fetch(`http://127.0.0.1:${cdp}/json/list`)).json(); target = list.find(t => t.type === 'page'); } catch (e) {} }
  if (!target) throw new Error(label + ': no devtools target');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0; const pending = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; errors.push(label + ': ' + ((d.exception && d.exception.description) || d.text)); }
  };
  const send = (method, params = {}) => new Promise(res => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) throw new Error(label + ' eval failed: ' + ((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text) + ' :: ' + String(expression).slice(0, 140));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const until = async (expr, desc, ms = 9000) => {
    const t0 = Date.now(); let last = null;
    while (Date.now() - t0 < ms) { try { if (await evaluate(expr)) return true; } catch (e) { last = e; } await sleep(30); }
    throw new Error(`timeout waiting for ${desc} (${label})` + (last ? ' :: ' + last.message : ''));
  };
  const shot = async name => { const r = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }); fs.mkdirSync(SHOTS, { recursive: true }); fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.result.data, 'base64')); };
  const setViewport = async (vw, vh) => { await send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: true, screenWidth: vw, screenHeight: vh }); await sleep(240); };
  const ready = () => until("document.readyState === 'complete' && typeof s !== 'undefined' && s.connected === true && typeof S !== 'undefined'", label + ' app ready', 20000);
  const close = async () => { try { ws.close(); } catch (e) {} try { chrome.kill(); } catch (e) {} await sleep(120); try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} };
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  if (opts.init) await send('Page.addScriptToEvaluateOnNewDocument', { source: opts.init });
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: true, screenWidth: w, screenHeight: h });
  await send('Page.navigate', { url });
  await ready();
  return { label, send, evaluate, until, shot, setViewport, close };
}

// navigator.wakeLock stub so the wake-lock path can be observed in headless Chrome.
const WAKE_STUB = `(() => { window.__wl = []; window.__wlRel = []; Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: (type) => { window.__wl.push({ type, at: Date.now() }); return Promise.resolve({ released: false, addEventListener() {}, release() { this.released = true; window.__wlRel.push(Date.now()); return Promise.resolve(); } }); } } }); })();`;

const ID_GEO = `(() => {
  const R = el => { el = typeof el === 'string' ? $(el) : el; const b = el.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right), h: Math.round(b.height), w: Math.round(b.width) }; };
  const vis = el => { const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0; };
  const small = []; document.querySelectorAll('#idForm button, #idForm input').forEach(el => { if (!vis(el)) return; const b = el.getBoundingClientRect(); if (b.height < 47.5 || b.width < 47.5) small.push({ id: el.id || el.className, w: Math.round(b.width), h: Math.round(b.height) }); });
  return { vw: innerWidth, vh: innerHeight, docH: document.documentElement.scrollHeight, docW: document.documentElement.scrollWidth,
    form: R('idForm'), submit: R('idSubmit'), cancel: R('idCancel'), name: R('teamName'), color: R('colorPick'), emoji: R('emojiPick'), small,
    swatches: document.querySelectorAll('#colorPick .swatch').length, emojis: document.querySelectorAll('#emojiPick .emojiBtn').length };
})()`;

// Curated tap-target selector: everything a thumb has to hit on the live screen.
const SMALL_SEL = '.tab, #bidBtn, #reactBar .reactBtn, #installBtn, #pauseBtn, #cancelBtn, .hdrBtn, #pauseConfirm button, #activityFeed';

const LIVE_GEO = `(() => {
  const R = id => { const el = typeof id === 'string' ? $(id) : id; if (!el) return null; const b = el.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right), w: Math.round(b.width), h: Math.round(b.height) }; };
  const vis = el => { if (!el) return false; const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0; };
  const small = []; const add = (el, min) => { if (!el || !vis(el) || el.closest('[hidden]')) return; const b = el.getBoundingClientRect(); if (b.width < min - 0.5 || b.height < min - 0.5) small.push({ id: el.id || el.className, w: Math.round(b.width), h: Math.round(b.height), min }); };
  document.querySelectorAll('#infoBtn, #pauseBtn, .iconBtn').forEach(el => add(el, 44));   // header icons (44 by request)
  document.querySelectorAll('.tab, #bidBtn, #reactBar .reactBtn, #cancelBtn, .hdrBtn, #pauseConfirm button, #activityFeed').forEach(el => add(el, 48));
  const bid = $('bidBtn'), br = bid.getBoundingClientRect(), hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
  return { vw: innerWidth, vh: innerHeight, docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight,
    liveScroll: $('viewLive').scrollHeight, liveClient: $('viewLive').clientHeight,
    teams: R(document.querySelector('.teamsStrip')), card: R('playerCard'), price: R('pricePanel'), react: R('reactBar'), feed: R('activityFeed'), dock: R('dockWrap'), bid: R('bidBtn'), hint: R('bidHint'), clock: R('clock'), pname: R('pname'),
    priceFont: parseFloat(getComputedStyle($('price')).fontSize), pnameFont: parseFloat(getComputedStyle($('pname')).fontSize), clockFont: parseFloat(getComputedStyle($('clock')).fontSize),
    badgeText: $('badges').textContent, bodyText: document.body.innerText, bidHit: !!(hit && (hit === bid || bid.contains(hit))), small };
})()`;

const SHEET_GEO = `(() => {
  const R = id => { const el = typeof id === 'string' ? $(id) : id; if (!el) return null; const b = el.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right), h: Math.round(b.height), w: Math.round(b.width) }; };
  const vis = el => { if (!el) return false; const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0; };
  const small = []; document.querySelectorAll('#sheet button, #sheet input, .tab, #bidBtn').forEach(el => { if (!vis(el) || el.closest('[hidden]')) return; const b = el.getBoundingClientRect(); if (b.width < 47.5 || b.height < 47.5) small.push({ id: el.id || el.className, w: Math.round(b.width), h: Math.round(b.height) }); });
  const pr = R('pricePanel'), ck = R('clock'), sh = R('sheet'), bid = R('bidBtn');
  return { sheet: sh, price: pr, clock: ck, dock: R('dockWrap'), msg: R('msg'), send: R('sendBtn'), log: R('log'), bid, hint: $('bidHint').textContent, kbd: document.body.classList.contains('kbd'),
    priceVisible: !!pr && pr.t >= -1 && pr.b <= innerHeight + 1 && pr.b <= sh.t + 1, clockVisible: !!ck && ck.t >= -1 && ck.b <= innerHeight + 1 && ck.l >= 0 && ck.r <= innerWidth + 1,
    cardShown: vis($('playerCard')), teamsShown: vis(document.querySelector('.teamsStrip')),
    clockText: $('clock').textContent, squadsText: $('teams').textContent, unsoldText: $('unsoldList').textContent, small, hidden: $('sheet').hidden,
    chatActive: $('paneChat').classList.contains('active'), squadsActive: $('paneSquads').classList.contains('active'), unsoldActive: $('paneUnsold').classList.contains('active') };
})()`;

const DONE_GEO = `(() => {
  const R = el => { el = typeof el === 'string' ? $(el) : el; const b = el.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right), h: Math.round(b.height), w: Math.round(b.width) }; };
  const vis = el => { if (!el) return false; const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0; };
  const card = document.querySelector('.doneCard');
  const small = []; card.querySelectorAll('button').forEach(el => { if (!vis(el) || el.closest('[hidden]')) return; const b = el.getBoundingClientRect(); if (b.width < 47.5 || b.height < 47.5) small.push({ id: el.id || el.textContent, w: Math.round(b.width), h: Math.round(b.height) }); });
  const btns = [...card.querySelectorAll('.doneBtns button')].filter(vis).map(el => { const b = el.getBoundingClientRect(); return { text: el.textContent.trim(), h: Math.round(b.height), t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right) }; });
  return { vw: innerWidth, vh: innerHeight, docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight, card: R(card), cardScroll: card.scrollHeight, cardClient: card.clientHeight,
    doneText: $('doneText').textContent, awards: $('awards').children.length, awardsHidden: $('awards').hidden, awardsRect: R('awards'), btns, small, bodyText: document.body.innerText };
})()`;

const PICK_GEO = `(() => {
  const R = id => { const el = $(id); const b = el.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right), h: Math.round(b.height) }; };
  const btns = [...document.querySelectorAll('#pickList .pickBtn')];
  const vw = innerWidth, vh = innerHeight;
  return { vw, vh, docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight,
    info: $('pickInfo').textContent, infoRect: R('pickInfo'), list: R('pickList'), listScroll: $('pickList').scrollHeight, listClient: $('pickList').clientHeight,
    dock: R('dockWrap'), bid: R('bidBtn'), hint: $('bidHint').textContent, n: btns.length, enabled: btns.filter(b => !b.disabled).length,
    small: btns.filter(b => b.getBoundingClientRect().height < 47.5).length, texts: btns.map(b => b.textContent), bodyText: document.body.innerText,
    listBottom: btns.length ? Math.round(Math.max(...btns.map(b => b.getBoundingClientRect().bottom))) : 0 };
})()`;

const VIEWPORTS = [[390, 844], [320, 607], [320, 568], [360, 640], [844, 390], [667, 375]];
const SMALL_VIEWPORTS = [[390, 844], [320, 607], [320, 568], [844, 390], [667, 375]];
const WK = 'WK · BAT', RAW = 'WK-BAT';

// ---------------- Scenario 1: identity, live layouts, targets, sheets, XSS/emoji chat, bid UI, pause UI ----------------
async function scenario1() {
  const errors = [];
  const S = await startServer();
  await setRoster(S.port, [{ name: 'Layout Player', role: RAW, base: 500, foreign: 0, nickname: 'Skip', experience: '12 years first-class cricket', performance: '640 runs and 21 catches last season', skills: 'Keeping, stumpings, power hitting' }]);
  const A = await launch('s1-A', 390, 844, `http://localhost:${S.port}/`, errors, { init: WAKE_STUB });
  const B = sock(S.port, 'Cap B', 'tok-b-s1'); await B.connect(); B.s.emit('join', { name: 'Cap B', token: 'tok-b-s1' });
  await B.waitState(s => s.phase === 'lobby', 6000, 'B lobby'); await sleep(80);
  try {
    // ---- join + identity form in every viewport
    await A.evaluate("$('nick').value = 'Cap A'; $('joinBtn').click(); true");
    await A.until("$('app').hidden === false && $('viewLobby').hidden === false", 'lobby view');
    await sleep(80);
    assert(await A.evaluate("window.__wl.length === 0"), 'no wake lock requested in the lobby');
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("!$('idForm').hidden && document.querySelectorAll('#colorPick .swatch').length === 8 && document.querySelectorAll('#emojiPick .emojiBtn').length === 12", 'identity form');
    for (const [vw, vh] of VIEWPORTS) {
      await A.setViewport(vw, vh);
      const f = await A.evaluate(ID_GEO);
      assert(f.docW <= vw && f.docH <= vh, `identity ${vw}x${vh} no page scroll: ` + JSON.stringify({ docW: f.docW, docH: f.docH }));
      assert(f.form.t >= -1 && f.form.b <= vh + 1, `identity form fits ${vw}x${vh}: ` + JSON.stringify(f.form));
      assert(f.submit.b <= vh + 1 && f.cancel.b <= vh + 1 && f.submit.h >= 48 && f.cancel.h >= 48 && f.name.h >= 48, `identity buttons/input 48px+ on screen ${vw}x${vh}: ` + JSON.stringify({ submit: f.submit, cancel: f.cancel, name: f.name }));
      assert(f.small.length === 0, `identity targets 48px+ at ${vw}x${vh}: ` + JSON.stringify(f.small));
      assert(f.swatches === 8 && f.emojis === 12, 'identity picker has 8 colours + 12 emojis');
      if (vw === 320 || vw === 844 || vw === 667) await A.shot(`qa-identity-${vw}x${vh}.png`);
    }
    await A.setViewport(390, 844);
    const pick = await A.evaluate(`(() => { const n = $('teamName'); n.value = '<b>Thunder</b> & Co'; n.dispatchEvent(new Event('input', { bubbles: true })); document.querySelectorAll('#emojiPick .emojiBtn')[1].click(); document.querySelectorAll('#colorPick .swatch')[2].click(); return { prev: $('idPrevName').textContent, prevEmoji: $('idPrevEmoji').textContent, pressed: document.querySelectorAll('#emojiPick .emojiBtn[aria-pressed="true"]').length, swPressed: document.querySelectorAll('#colorPick .swatch[aria-pressed="true"]').length, maxlength: n.getAttribute('maxlength') }; })()`);
    assert(pick.prev === '<b>Thunder</b> & C' && pick.maxlength === '18' && pick.prevEmoji === '🐯' && pick.pressed === 1 && pick.swPressed === 1, 'identity preview shows the literal name clipped to 18 chars + chosen emoji/colour: ' + JSON.stringify(pick));
    await A.evaluate("$('idForm').requestSubmit(); true");
    await A.until("S.teams.length === 1 && $('lobbyText').textContent.includes('Thunder')", 'first captain waiting');
    const lobby = await A.evaluate("({title: $('lobbyTitle').textContent, text: $('lobbyText').textContent, bolds: $('lobbyText').querySelectorAll('b').length, name: S.teams[0].name, color: S.teams[0].color, emoji: S.teams[0].emoji})");
    assert(lobby.bolds === 0 && lobby.text.includes('<b>Thunder</b> & C') && lobby.name === '<b>Thunder</b> & C' && lobby.name.length === 18 && lobby.color === '#38bdf8' && lobby.emoji === '🐯', 'HTML-looking team name is shown literally, clipped to 18 chars and sent intact: ' + JSON.stringify(lobby));
    B.s.emit('captain', { name: 'Tigers', color: '#a78bfa', emoji: '🐯' });
    await A.until("S.phase === 'live' && S.teams.length === 2 && $('viewLive').hidden === false && $('pname').textContent !== '—' && $('pname').textContent.length > 0", 'live view');
    await sleep(400);
    const wl = await A.evaluate("({n: window.__wl.length, first: window.__wl[0] && window.__wl[0].type, rel: window.__wlRel.length})");
    assert(wl.n >= 1 && wl.first === 'screen' && wl.rel === 0, 'screen wake lock requested when the auction goes live: ' + JSON.stringify(wl));
    await A.until("!$('playerCard').classList.contains('enter')", 'first card settles', 2500);

    // ---- live board layout in every viewport, with the squads and chat sheets open
    for (const [vw, vh] of VIEWPORTS) {
      await A.setViewport(vw, vh);
      const g = await A.evaluate(LIVE_GEO);
      const tag = `live ${vw}x${vh}`;
      assert(g.docW <= vw && g.docH <= vh, tag + ' no page scroll: ' + JSON.stringify({ docW: g.docW, docH: g.docH, vw, vh }));
      assert(g.liveScroll <= g.liveClient + 1, tag + ' live board not clipped: ' + g.liveScroll + ' > ' + g.liveClient);
      for (const k of ['teams', 'card', 'price', 'react', 'feed', 'bid']) {
        const r = g[k]; assert(r && r.l >= -1 && r.r <= vw + 1 && r.t >= -1 && r.b <= vh + 1, `${tag} ${k} on screen: ` + JSON.stringify(r));
      }
      assert(g.teams.b <= g.price.t + 1, tag + ' price sits below the team cards: ' + JSON.stringify({ teamsB: g.teams.b, priceT: g.price.t }));
      assert(g.card.b <= g.price.t + 1, tag + ' player card sits above the price row: ' + JSON.stringify({ cardB: g.card.b, priceT: g.price.t }));
      assert(g.price.b <= g.dock.t + 1 && g.react.b <= g.feed.t + 1 && g.feed.b <= g.dock.t + 1, tag + ' nothing runs under the dock: ' + JSON.stringify({ priceB: g.price.b, reactB: g.react.b, feedB: g.feed.b, dockT: g.dock.t }));
      assert(g.react.h >= 48 && g.feed.h >= 48, tag + ' reaction bar + feed are 48px tall: ' + JSON.stringify({ react: g.react.h, feed: g.feed.h }));
      assert(g.bid.h >= 48 && g.bid.b <= vh + 1 && g.bidHit, tag + ' BID is 48px+ and tappable: ' + JSON.stringify({ bid: g.bid, hit: g.bidHit }));
      assert(g.priceFont >= 27 && g.pnameFont >= 19 && g.clockFont >= 13, tag + ' readable type: ' + JSON.stringify({ price: g.priceFont, name: g.pnameFont, clock: g.clockFont }));
      assert(g.small.length === 0, tag + ' all visible tap targets >= 48px: ' + JSON.stringify(g.small));
      assert(g.badgeText.includes(WK) && !g.badgeText.includes(RAW), tag + ' player card badge shows "' + WK + '": ' + g.badgeText);
      assert(!g.bodyText.includes(RAW), tag + ' the raw string "' + RAW + '" never reaches the screen');
      await A.shot(`qa-live-${vw}x${vh}.png`);
      // squads sheet
      await A.evaluate("document.querySelector('.tab[data-pane=\"squads\"]').click(); true");
      await A.until("!$('sheet').hidden && $('paneSquads').classList.contains('active')", 'squads sheet ' + tag);
      await sleep(110);
      const sq = await A.evaluate(SHEET_GEO);
      const shallow = sq.sheet.h < 120;   // very short landscape: the drawer takes all the room and overlaps the price card's bottom edge
      assert(sq.sheet.t >= -1 && Math.abs(sq.sheet.b - sq.dock.t) <= 1 && sq.sheet.h >= 76 && (sq.sheet.t >= sq.price.b - 1 || shallow), tag + ' squads sheet runs from the price card to the tabs: ' + JSON.stringify({ sheet: sq.sheet, price: sq.price, dock: sq.dock, shallow }));
      assert(shallow || (sq.priceVisible && sq.clockVisible), tag + ' price + timer stay visible with squads open (unless the drawer is shallow): ' + JSON.stringify({ price: sq.price, clock: sq.clock, shallow }));
      assert(sq.small.length === 0, tag + ' sheet/dock targets >= 48px: ' + JSON.stringify(sq.small));
      if (vw === 320 || vw === 844 || vw === 667) await A.shot(`qa-squads-${vw}x${vh}.png`);
      // chat sheet
      await A.evaluate("document.querySelector('.tab[data-pane=\"chat\"]').click(); true");
      await A.until("!$('sheet').hidden && $('paneChat').classList.contains('active')", 'chat sheet ' + tag);
      await sleep(110);
      const ch = await A.evaluate(SHEET_GEO);
      assert(ch.msg.b <= ch.sheet.b + 1 && ch.msg.t >= ch.sheet.t - 1 && ch.msg.h >= 48 && ch.send.h >= 48 && ch.msg.b <= ch.dock.t + 1, tag + ' chat input fully visible inside the sheet: ' + JSON.stringify({ msg: ch.msg, send: ch.send, sheet: ch.sheet, dock: ch.dock }));
      assert(shallow || (ch.priceVisible && ch.clockVisible && /^\d+$/.test(ch.clockText)), tag + ' price + countdown stay on screen with chat open (unless the drawer is shallow): ' + JSON.stringify({ price: ch.price, clock: ch.clock, clockText: ch.clockText, shallow }));
      assert(ch.small.length === 0, tag + ' chat targets >= 48px: ' + JSON.stringify(ch.small));
      if (vw === 320 || vw === 844 || vw === 667) await A.shot(`qa-chat-${vw}x${vh}.png`);
      await A.evaluate("document.querySelector('.tab[data-pane=\"chat\"]').click(); true");
      await A.until("$('sheet').hidden === true", 'sheet closes ' + tag);
      await sleep(70);
    }
    await A.setViewport(390, 844);

    // ---- display-only team order: own purse card left + YOU, opponent right, same order in Squads
    const ord0 = await A.evaluate("({order: teamOrder().join(), seat, you0: $('tYou0').hidden === false, you1: $('tYou1').hidden === false, n0: $('tName0').textContent, n1: $('tName1').textContent, leftFirst: $('team0').getBoundingClientRect().left < $('team1').getBoundingClientRect().left, squads: [...document.querySelectorAll('#teams .box b')].map(x => x.textContent), tags: [...document.querySelectorAll('#teams .box .tag')].map(x => x.textContent)})");
    assert(ord0.seat === 0 && ord0.order === '0,1' && ord0.leftFirst && ord0.you0 && !ord0.you1 && ord0.n0 === '<b>Thunder</b> & C' && ord0.n1 === 'Tigers', 'seat 0: own squad on the left with YOU, opponent right: ' + JSON.stringify(ord0));
    assert(ord0.squads[0] === '<b>Thunder</b> & C' && ord0.squads[1] === 'Tigers' && ord0.tags.length === 1, 'squads pane uses the same order as the purse cards: ' + JSON.stringify({ squads: ord0.squads, tags: ord0.tags }));
    const ord1 = await A.evaluate("(() => { seat = 1; renderAll(); return { order: teamOrder().join(), you0: $('tYou0').hidden === false, you1: $('tYou1').hidden === false, n0: $('tName0').textContent, n1: $('tName1').textContent, squads: [...document.querySelectorAll('#teams .box b')].map(x => x.textContent) }; })()");
    await A.evaluate("seat = 0; renderAll(); true");
    assert(ord1.order === '1,0' && ord1.you0 === true && ord1.you1 === false && ord1.n0 === 'Tigers' && ord1.n1 === '<b>Thunder</b> & C' && ord1.squads[0] === 'Tigers', 'seat 1 render path: own squad (index 1) moves to the left slot with YOU, opponent right, same order in Squads: ' + JSON.stringify(ord1));
    const ordV = await A.evaluate("(() => { seat = -1; renderAll(); const o = { order: teamOrder().join(), tags: document.querySelectorAll('#teams .box .tag').length, n0: $('tName0').textContent }; seat = 0; renderAll(); return o; })()");
    assert(ordV.order === '0,1' && ordV.tags === 0 && ordV.n0 === '<b>Thunder</b> & C', 'spectator sees joining order and no YOU tag: ' + JSON.stringify(ordV));
    console.log('ok: display order — seat 0 owns the left purse card (YOU) with the opponent right, same order in Squads, spectators keep joining order');

    // ---- contrast audit of the small text on the live board (WCAG AA: 4.5 normal, 3 large)
    const con = await A.evaluate(`(() => {
      const lum = c => { const p = (c.match(/[\\d.]+/g) || ['0','0','0']).slice(0, 3).map(Number).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]; };
      const bgOf = el => { let n = el; while (n && n !== document.documentElement) { const bg = getComputedStyle(n).backgroundColor; if (bg && !/rgba\\(0, 0, 0, 0\\)|transparent/.test(bg)) return bg; n = n.parentElement; } return 'rgb(9, 17, 13)'; };
      const ratio = (fg, bg) => { const a = lum(fg), b = lum(bg); return +(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toFixed(2)); };
      const sels = ['.bidHint', '.lead', '.maxBid', '.squadRow', '.feedHead', '.feedLine', '.fact dt', '.fact dd', '.badge.base', '.roundInfo', '.tab:not([aria-selected="true"])', '.pname', '.price'];
      return sels.map(s => { const el = document.querySelector(s); if (!el || !el.offsetParent) return { sel: s, missing: true }; const cs = getComputedStyle(el); const bg = bgOf(el); return { sel: s, ratio: ratio(cs.color, bg), size: +parseFloat(cs.fontSize).toFixed(1), weight: cs.fontWeight, text: (el.textContent || '').slice(0, 18) }; });
    })()`);
    for (const c of con) console.log('  contrast', JSON.stringify(c));
    const bad = con.filter(c => !c.missing && c.ratio < (c.size >= 24 || (c.size >= 18.66 && +c.weight >= 700) ? 3 : 4.5));
    assert(bad.length === 0, 'live board text meets WCAG AA contrast: ' + JSON.stringify(bad));

    // ---- hostile / emoji names + chat (HTML must stay inert text)
    const X = sock(S.port, '<img src=x onerror=window.__xss=1>', 'tok-x-s1'); await X.connect(); X.s.emit('join', { name: '<img src=x onerror=window.__xss=1>', token: 'tok-x-s1' });
    await X.waitState(s => s.phase === 'live', 4000, 'troll sees live'); await sleep(120);
    X.s.emit('chat', 'hello <img src=x onerror=window.__xss=2> & <b>bold</b> 😀😀');
    await A.until("[...document.querySelectorAll('#log .logLine')].some(x => x.textContent.includes('hello <img'))", 'chat arrives in the log');
    const xss = await A.evaluate("({xss: window.__xss, imgs: document.querySelectorAll('#log img, #feedLines img, #pname img, #badges img, #teams img, #squads img, #toast img').length, line: [...document.querySelectorAll('#log .logLine')].pop().textContent, feed: $('feedLines').textContent})");
    assert(xss.xss === undefined && xss.imgs === 0 && xss.line.includes('<img src=x') && xss.line.includes('& <b>bold</b>') && xss.line.includes('😀😀'), 'chat HTML stays inert text and emoji survive: ' + JSON.stringify(xss));
    assert(xss.feed.includes('<img src=x'), 'the buzz ticker also keeps HTML as text: ' + xss.feed);
    for (let i = 0; i < 6; i++) X.s.emit('chat', 'spam ' + i);
    await sleep(320);
    assert(await A.evaluate("[...document.querySelectorAll('#log .logLine')].filter(x => x.textContent.includes('spam ')).length") === 0, 'rapid chat spam from one socket is dropped');
    await A.evaluate("document.querySelector('.tab[data-pane=\"chat\"]').click(); true");
    await A.until("!$('sheet').hidden && $('paneChat').classList.contains('active')", 'chat open for send');
    await A.evaluate("$('msg').value = 'Go Tigers! 🔥 <script>x</script>'; $('chatForm').requestSubmit(); true");
    await A.until("$('msg').value === ''", 'chat input clears after send');
    await B.until(c => c.chats.some(m => m.text === 'Go Tigers! 🔥 <script>x</script>'), 3000, 'B receives the chat');
    const sent = B.chats.find(m => m.text.startsWith('Go Tigers!'));
    assert(sent.from === 'Cap A' && sent.text === 'Go Tigers! 🔥 <script>x</script>', 'chat sent from the form keeps the raw text + sender: ' + JSON.stringify(sent));
    assert(await A.evaluate("document.querySelectorAll('#log script').length === 0 && window.__xss === undefined"), 'no script element injected from chat');
    await A.evaluate("document.querySelector('.tab[data-pane=\"chat\"]').click(); true");
    await A.until("$('sheet').hidden === true", 'chat closed');
    await sleep(800);

    // ---- BID: double tap = one bid, pending lock, rejected acks unlock with the right toast
    const lot0 = await A.evaluate("S.lot");
    B.s.emit('bid', await A.evaluate("S.next"), lot0);
    await A.until("S.lead === 1 && S.bids === 1 && $('bidBtn').disabled === false && $('bidHint').textContent.includes('tap to bid')", 'A can answer after B opens');
    const before = await A.evaluate("({bids: S.bids, price: S.price, next: S.next})");
    const tap = await A.evaluate("(() => { const b = $('bidBtn'); b.click(); b.click(); return { disabledNow: b.disabled, pending: b.classList.contains('pending') }; })()");
    await A.until(`S.lead === 0 && S.bids === ${before.bids + 1} && S.price === ${before.next} && !$('bidBtn').classList.contains('pending')`, 'A bid accepted once');
    await sleep(200);
    const st1 = await A.evaluate("({bids: S.bids, lead: S.lead, price: S.price, pending: $('bidBtn').classList.contains('pending'), disabled: $('bidBtn').disabled, hint: $('bidHint').textContent})");
    assert(tap.disabledNow === true, 'BID disables while the bid is in flight');
    assert(st1.bids === before.bids + 1 && st1.lead === 0 && st1.price === before.next && !st1.pending && st1.disabled === true && st1.hint === "You're leading", 'double tap places exactly one bid and then locks the button: ' + JSON.stringify({ tap, st1 }));
    const p2 = await A.evaluate("S.next");
    const lotNow = await A.evaluate("S.lot");
    B.s.emit('bid', p2, lotNow);
    await A.until(`S.lead === 1 && S.price === ${p2} && $('bidBtn').disabled === false`, 'B outbids A');
    const ack = async (reason, expect) => {
      await A.evaluate(`(() => { window.__origEmit = s.emit; s.emit = function(ev, p, lot, cb) { if (ev === 'bid') { setTimeout(() => cb && cb({ ok: false, reason: ${JSON.stringify(reason)} }), 10); return; } return window.__origEmit.apply(this, arguments); }; true })()`);
      await A.evaluate("$('bidBtn').click(); true");
      await A.until(`!$('toast').hidden && $('toast').textContent.includes(${JSON.stringify(expect)})`, 'toast for ' + reason);
      await A.until("!$('bidBtn').disabled && !$('bidBtn').classList.contains('pending')", 'BID unlocks after ' + reason);
      const r = await A.evaluate("({toast: $('toast').textContent, hint: $('bidHint').textContent})");
      assert(r.toast.includes(expect), 'toast for a rejected ' + reason + ' bid: ' + JSON.stringify(r));
      await A.evaluate("s.emit = window.__origEmit; true");
    };
    await ack('closed', 'Too late');
    await A.evaluate("$('toast').hidden = true; true");
    await ack('stale', 'Price changed');
    await A.evaluate("$('toast').hidden = true; true");
    await ack('limit', 'over your limit');
    await A.evaluate("$('toast').hidden = true; true");
    const afterAck = await A.evaluate("({bids: S.bids, lead: S.lead, price: S.price})");
    assert(afterAck.bids === before.bids + 2 && afterAck.lead === 1 && afterAck.price === p2, 'rejected bids never changed the real auction: ' + JSON.stringify(afterAck));

    // ---- pause confirm + resume (the big bottom button becomes Resume; Pause stays in the header)
    await A.evaluate("$('pauseBtn').click(); true");
    await A.until("!$('pauseConfirm').hidden && !$('pauseBtn').hidden", 'pause confirm opens with Pause still in the header');
    const pc = await A.evaluate("(() => { const h = id => Math.round($(id).getBoundingClientRect().height); const r = $('pauseConfirm').getBoundingClientRect(); return { yes: h('pauseYes'), no: h('pauseNo'), text: $('pauseConfirm').textContent, fits: r.right <= innerWidth + 1 && r.left >= -1 && r.top >= -1 && r.bottom <= innerHeight + 1 }; })()");
    assert(pc.yes >= 48 && pc.no >= 48 && pc.fits && pc.text.includes('Pause?'), 'pause confirm is 48px+ and on screen: ' + JSON.stringify(pc));
    await A.evaluate("$('pauseNo').click(); true");
    await A.until("$('pauseConfirm').hidden && S.paused === null", 'pause cancelled');
    await A.evaluate("$('pauseBtn').click(); true");
    await A.until("!$('pauseConfirm').hidden", 'pause confirm reopens');
    await A.evaluate("$('pauseYes').click(); true");
    const pausedName = await A.evaluate("S.teams[0].name");
    await A.until(`!!S.paused && S.paused === ${JSON.stringify(pausedName)} && $('bidBtn').textContent === 'Resume' && !$('bidBtn').disabled && $('bidHint').textContent.includes('Paused by')`, 'auction paused: the big button shows Resume');
    assert(await A.evaluate("S.teams[0].pauses === 1 && !$('pauseBtn').hidden && $('pauseBtn').disabled && $('pauseBtn').closest('.topbar') !== null"), 'paused: Pause stays in the header, greyed, one pause spent');
    await A.evaluate("$('bidBtn').click(); true");
    await A.until("/Resume in /.test($('bidBtn').textContent)", 'resume 3-2-1 countdown', 2000);
    await A.until("!S.paused && $('bidBtn').disabled === false", 'auction resumed', 8000);
    assert(errors.length === 0, 'no page exceptions: ' + errors.join(' | '));
    console.log('ok: scenario 1 — identity + live layouts fit 390x844/320x568/360x640/844x390/667x375, 48px targets everywhere, badge shows "' + WK + '" and "' + RAW + '" never appears, price+timer stay visible under the sheets, wake lock, HTML/emoji-safe chat + spam cap, double-tap single bid, closed/stale/limit toasts unlock BID, pause confirm + resume');
  } finally { await A.close(); B.close(); S.stop(); }
}

// ---------------- Scenario done: done view in every viewport, awards, poster, WK · BAT in squads + summary ----------------
async function scenarioDone() {
  const errors = [];
  const S = await startServer({ VPL_NEW_MS: '1200', VPL_BID_MS: '1200', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  await setRoster(S.port, [
    { name: 'Keeper One', role: RAW, base: 100, foreign: 0 },
    { name: 'Bat One', role: 'BAT', base: 100, foreign: 0 },
    { name: 'Bowl One', role: 'FAST', base: 100, foreign: 1 },
    { name: 'All One', role: 'AR', base: 100, foreign: 0 },
  ]);
  const A = await launch('s1b-A', 390, 844, `http://localhost:${S.port}/`, errors);
  const B = sock(S.port, 'Cap B', 'tok-b-s1b'); await B.connect(); B.s.emit('join', { name: 'Cap B', token: 'tok-b-s1b' });
  await B.waitState(s => s.phase === 'lobby', 6000, 'B lobby'); await sleep(80);
  try {
    await A.evaluate("localStorage.nick = 'Cap A'; $('nick').value = 'Cap A'; $('joinBtn').click(); true");
    await A.until("$('lobbyActions') && $('lobbyActions').querySelector('button')", 'lobby action');
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("!$('idForm').hidden", 'identity form');
    await A.evaluate("$('idForm').requestSubmit(); true");
    await A.until("S.teams.length === 1", 'waiting captain');
    B.s.emit('captain', { name: 'Tigers', color: '#a78bfa', emoji: '🐯' });
    await A.until("S.phase === 'live' && $('viewLive').hidden === false && $('pname').textContent !== '—'", 'live');
    // B buys every lot at base price; A never bids
    const tried = new Set();
    const tEnd = Date.now() + 30000;
    while (Date.now() < tEnd) {
      const st = B.state;
      if (st && st.phase === 'done') break;
      if (st && st.phase === 'live' && st.cur && st.lead === null && st.bids === 0 && st.teams[1].can && !tried.has(st.lot)) { tried.add(st.lot); B.s.emit('bid', st.next, st.lot, () => {}); }
      await sleep(10);
    }
    await A.until("S.phase === 'done' && $('viewDone').hidden === false", 'done view', 8000);
    await A.until("$('soldFx').hidden === true && $('unsoldFx').hidden === true", 'overlays clear', 6000);
    const expectDone = await A.evaluate("S.teams.map(t => t.name + ' ' + t.squad.length).join(' · ') + ' · ' + S.unsold.length + ' unsold'");
    for (const [vw, vh] of VIEWPORTS) {
      await A.setViewport(vw, vh);
      const d = await A.evaluate(DONE_GEO);
      const tag = `done ${vw}x${vh}`;
      assert(d.docW <= vw && d.docH <= vh, tag + ' no page scroll: ' + JSON.stringify({ docW: d.docW, docH: d.docH }));
      assert(d.doneText === expectDone && d.awards === 3 && !d.awardsHidden, tag + ' summary + 3 awards: ' + JSON.stringify({ doneText: d.doneText, want: expectDone, awards: d.awards }));
      assert(d.cardScroll <= d.cardClient + 1, tag + ' done card fits without clipping: ' + d.cardScroll + ' > ' + d.cardClient);
      assert(d.btns.length === 3 && d.btns.every(b => b.h >= 48 && b.l >= -1 && b.r <= vw + 1 && b.t >= -1 && b.b <= vh + 1), tag + ' share/new buttons 48px+ on screen: ' + JSON.stringify(d.btns));
      assert(d.small.length === 0, tag + ' done buttons >= 48px: ' + JSON.stringify(d.small));
      assert(d.awardsRect.t >= -1 && d.awardsRect.b <= vh + 1, tag + ' awards on screen: ' + JSON.stringify(d.awardsRect));
      await A.shot(`qa-done-${vw}x${vh}.png`);
    }
    await A.setViewport(390, 844);
    // WK · BAT in the squads pane + the share summary text, and never the raw role anywhere on screen
    await A.evaluate("document.querySelector('.tab[data-pane=\"squads\"]').click(); true");
    await A.until("!$('sheet').hidden && $('paneSquads').classList.contains('active')", 'squads pane after done');
    await sleep(150);
    const sq = await A.evaluate(SHEET_GEO);
    assert(sq.squadsText.includes(WK) && !sq.squadsText.includes(RAW), 'squads pane lists the role as "' + WK + '": ' + sq.squadsText.slice(0, 200));
    const summary = await A.evaluate("(async () => { await ensureSummary(); return VPLSummary.fullText(S); })()");
    assert(summary.includes(WK) && !summary.includes(RAW), 'share summary uses "' + WK + '": ' + summary.split('\n').filter(l => l.includes('WK')).join(' | '));
    assert((await A.evaluate("document.body.innerText")).indexOf(RAW) < 0, 'the raw "' + RAW + '" string never reaches the screen after done');
    // poster canvas
    const poster = await A.evaluate("(async () => { const b = await posterBlob(); return { type: b.type, size: b.size, w: window.__posterCanvas.width, h: window.__posterCanvas.height }; })()");
    assert(poster.type === 'image/png' && poster.w === 1080 && poster.h === 1350 && poster.size > 20000, 'squad poster is a 1080x1350 PNG: ' + JSON.stringify(poster));
    // ---- contrast audit of the done screen text
    const con2 = await A.evaluate(`(() => {
      const lum = c => { const p = (c.match(/[\\d.]+/g) || ['0','0','0']).slice(0, 3).map(Number).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]; };
      const bgOf = el => { let n = el; while (n && n !== document.documentElement) { const bg = getComputedStyle(n).backgroundColor; if (bg && !/rgba\\(0, 0, 0, 0\\)|transparent/.test(bg)) return bg; n = n.parentElement; } return 'rgb(9, 17, 13)'; };
      const ratio = (fg, bg) => { const a = lum(fg), b = lum(bg); return +(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toFixed(2)); };
      const sels = ['.doneCard p', '.award .awLabel', '.award .awMain', '.squadHead b', '.squadStats', '.doneBtns button'];
      return sels.map(s => { const el = document.querySelector(s); if (!el || !el.offsetParent) return { sel: s, missing: true }; const cs = getComputedStyle(el); const bg = bgOf(el); return { sel: s, ratio: ratio(cs.color, bg), size: +parseFloat(cs.fontSize).toFixed(1), weight: cs.fontWeight, text: (el.textContent || '').slice(0, 18) }; });
    })()`);
    for (const c of con2) console.log('  contrast(done)', JSON.stringify(c));
    const bad2 = con2.filter(c => !c.missing && c.ratio < (c.size >= 24 || (c.size >= 18.66 && +c.weight >= 700) ? 3 : 4.5));
    assert(bad2.length === 0, 'done screen text meets WCAG AA contrast: ' + JSON.stringify(bad2));
    assert(errors.length === 0, 'no page exceptions: ' + errors.join(' | '));
    console.log('ok: scenario done — done view fits all 5 viewports with 3 awards + 48px buttons, squads pane + share summary show "' + WK + '" (never "' + RAW + '"), poster is a 1080x1350 PNG (' + Math.round(poster.size / 1024) + ' KB)');
  } finally { await A.close(); B.close(); S.stop(); }
}

// ---------------- Scenario 2: keyboard-open chat, wake lock release/re-acquire, reconnect, SW, server restart ----------------
async function scenario2() {
  const errors = [];
  const S = await startServer();
  const probe = path.join(ROOT, 'public', 'qa-sw-probe.txt');
  await setRoster(S.port, [{ name: 'Probe Player', role: 'BAT', base: 500, foreign: 0 }]);
  try { fs.unlinkSync(probe); } catch (e) {}
  const A = await launch('s2-A', 390, 844, `http://localhost:${S.port}/`, errors, { init: WAKE_STUB });
  const B = sock(S.port, 'Cap B', 'tok-b-s2'); await B.connect(); B.s.emit('join', { name: 'Cap B', token: 'tok-b-s2' });
  await B.waitState(s => s.phase === 'lobby', 6000, 'B lobby'); await sleep(80);
  let S2 = null;
  try {
    await A.evaluate("localStorage.nick = 'Cap A'; $('nick').value = 'Cap A'; $('joinBtn').click(); true");
    await A.until("$('lobbyActions') && $('lobbyActions').querySelector('button')", 'lobby action');
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("!$('idForm').hidden", 'identity form');
    await A.evaluate("$('idForm').requestSubmit(); true");
    await A.until("S.teams.length === 1", 'waiting captain');
    B.s.emit('captain', { name: 'Tigers', color: '#a78bfa', emoji: '🐯' });
    await A.until("S.phase === 'live' && S.teams.length === 2 && $('viewLive').hidden === false && $('pname').textContent !== '—'", 'live');
    await sleep(400);
    assert(await A.evaluate("window.__wl.length >= 1 && window.__wl[0].type === 'screen'"), 'wake lock acquired while live');

    // ---- wake lock: released when the page is hidden, re-acquired when it is visible again
    await A.evaluate("(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); return true; })()");
    await sleep(150);
    assert(await A.evaluate("window.__wlRel.length >= 1"), 'wake lock released when the page is hidden');
    await A.evaluate("(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange')); return true; })()");
    await sleep(200);
    assert(await A.evaluate("window.__wl.length === 2"), 'wake lock re-acquired when the page is visible again: ' + await A.evaluate("window.__wl.length"));

    // ---- keyboard open while chatting: price + timer pinned on top, input + BID fully visible
    await A.evaluate("document.querySelector('.tab[data-pane=\"chat\"]').click(); true");
    await A.until("!$('sheet').hidden && $('paneChat').classList.contains('active')", 'chat sheet');
    await A.setViewport(390, 380);
    const k = await A.evaluate(SHEET_GEO);
    console.log('keyboard open:', JSON.stringify({ kbd: k.kbd, price: k.price, sheet: k.sheet, msg: k.msg, dock: k.dock, clock: k.clockText }));
    assert(k.kbd === true && k.cardShown === false && k.teamsShown === false, 'keyboard-open layout activates and frees room: ' + JSON.stringify({ kbd: k.kbd, card: k.cardShown, teams: k.teamsShown }));
    assert(k.priceVisible && k.clockVisible && /^\d+$/.test(k.clockText), 'price + countdown stay on screen with the keyboard open: ' + JSON.stringify({ price: k.price, clock: k.clock, clockText: k.clockText }));
    assert(k.sheet.t >= k.price.b - 1 && k.sheet.b <= k.dock.t + 1 && k.sheet.h >= 80, 'chat sheet sits between the price card and the dock: ' + JSON.stringify({ sheet: k.sheet, dock: k.dock }));
    assert(k.msg.t >= k.sheet.t - 1 && k.msg.b <= k.sheet.b + 1 && k.msg.h >= 48 && k.send.h >= 48, 'chat input fully visible with the keyboard open: ' + JSON.stringify({ msg: k.msg, send: k.send }));
    assert(k.bid.b <= k.dock.b + 1 && k.bid.h >= 48 && k.dock.b <= 380 + 1, 'BID stays reachable above the keyboard: ' + JSON.stringify({ bid: k.bid, dock: k.dock }));
    await A.shot('qa-kbd-390x380.png');
    await A.setViewport(390, 844);
    const k2 = await A.evaluate(SHEET_GEO);
    assert(k2.kbd === false && k2.cardShown === true && k2.teamsShown === true, 'closing the keyboard restores the full board: ' + JSON.stringify({ kbd: k2.kbd, card: k2.cardShown, teams: k2.teamsShown }));
    assert(k2.sheet.t >= k2.price.b - 1 && k2.sheet.b <= k2.dock.t + 1 && k2.msg.b <= k2.sheet.b + 1 && k2.msg.h >= 48, 'chat sheet re-anchors below the price card: ' + JSON.stringify({ sheet: k2.sheet, price: k2.price, msg: k2.msg }));
    await A.evaluate("document.querySelector('.tab[data-pane=\"chat\"]').click(); true");
    await A.until("$('sheet').hidden === true", 'chat closed');

    // ---- quick reconnect: status text, toast, seat + state kept
    await A.evaluate("s.io.engine.close(); true");
    await A.until("$('conn').classList.contains('off')", 'connection lost is shown', 5000);
    await A.until("!$('conn').classList.contains('off') && $('conn').textContent === 'Live'", 'reconnected', 15000);
    await A.until("!$('toast').hidden && $('toast').textContent.includes('Reconnected')", 'reconnect toast', 5000);
    const rc = await A.evaluate("({seat, phase: S.phase, teams: S.teams.map(t => t.name), online: S.teams.map(t => t.online), hint: $('bidHint').textContent})");
    assert(rc.seat === 0 && rc.phase === 'live' && rc.teams.length === 2 && rc.online[0] === true, 'seat + auction state restored after a reconnect: ' + JSON.stringify(rc));
    await A.until("$('toast').hidden === true", 'toast clears', 6000);

    // ---- service worker: network-first with cache fallback; live/admin bypassed
    const swReady = await A.evaluate("(async () => { if (!('serviceWorker' in navigator)) return { unsupported: true }; const reg = await navigator.serviceWorker.ready; if (!navigator.serviceWorker.controller) await new Promise(r => { const t = setTimeout(r, 5000); navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(t); r(); }, { once: true }); }); return { controller: !!navigator.serviceWorker.controller, active: !!reg.active, scope: reg.scope }; })()");
    assert(swReady.controller === true && swReady.active === true, 'service worker active and controlling the page: ' + JSON.stringify(swReady));
    fs.writeFileSync(probe, 'version-one');
    assert(await A.evaluate("fetch('/qa-sw-probe.txt').then(r => r.text())") === 'version-one', 'first fetch through the SW returns the network copy');
    fs.writeFileSync(probe, 'version-two');
    assert(await A.evaluate("fetch('/qa-sw-probe.txt').then(r => r.text())") === 'version-two', 'network-first: an updated file is served immediately (the old copy never sticks)');
    await A.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    assert(await A.evaluate("fetch('/qa-sw-probe.txt').then(r => r.text()).catch(() => 'ERR')") === 'version-two', 'offline: the SW falls back to the cached copy');
    const adm = await A.evaluate("fetch('/admin').then(r => 'status ' + r.status).catch(() => 'blocked')");
    assert(adm !== 'status 200', 'the admin route bypasses the SW cache (offline fetch is not served stale): ' + adm);
    const shell = await A.evaluate("caches.open('vpl-shell-v4').then(async c => { const r = await c.match('/'); return { hasShell: !!r, n: (await c.keys()).length }; }).catch(() => null)");
    assert(shell && shell.hasShell && shell.n >= 4, 'versioned shell cache populated: ' + JSON.stringify(shell));
    const nav = await A.evaluate("caches.match('/index.html').then(r => !!r)");
    assert(nav === true, 'the app shell (index.html) is in the cache for offline starts');
    await A.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    assert(await A.evaluate("fetch('/qa-sw-probe.txt').then(r => r.text())") === 'version-two', 'online again after offline');
    // the same offline window dropped the live socket: it must come back into the same seat with the same auction
    await A.until("!$('conn').classList.contains('off') && $('conn').textContent === 'Live'", 'socket reconnected after the network came back', 20000);
    const back = await A.evaluate("({seat, phase: S.phase, teams: S.teams.map(t => t.name), hint: $('bidHint').textContent})");
    assert(back.seat === 0 && back.phase === 'live' && back.teams.length === 2 && back.teams[1] === 'Tigers', 'seat + auction state restored after a real network drop → reconnect: ' + JSON.stringify(back));

    // ---- server restart: clear escalation, reset notice, clean lobby
    S.srv.kill();
    await A.until("$('conn').classList.contains('off') && $('conn').textContent.includes('Reconnecting')", 'Reconnecting shown', 6000);
    await A.until("$('conn').textContent.includes('Server restarting')", 'Server restarting… shown', 7000);
    assert(await A.evaluate("$('bidBtn').disabled === true && ($('bidHint').textContent.includes('Reconnecting') || $('bidHint').textContent.includes('Paused'))"), 'bids are locked with a clear hint while disconnected');
    S2 = await startServer({}, S.port);
    await A.until("!$('conn').classList.contains('off') && $('conn').textContent === 'Live'", 'reconnected to the restarted server', 20000);
    await A.until("!$('toast').hidden && $('toast').textContent.includes('Server restarted')", 'server-restart toast', 6000);
    await A.until("S.phase === 'lobby' && S.teams.length === 0 && $('viewLobby').hidden === false && $('viewLive').hidden === true", 'clean lobby after the restart', 6000);
    const rs = await A.evaluate("({toast: $('toast').textContent, seat, lobby: $('viewLobby').hidden === false, conn: $('conn').textContent})");
    assert(rs.toast.includes('reset to the lobby') && rs.seat === -1 && rs.lobby === true && rs.conn === 'Live', 'the restart shows a reset notice and a clean lobby (no stale live board): ' + JSON.stringify(rs));
    assert(errors.length === 0, 'no page exceptions: ' + errors.join(' | '));
    console.log('ok: scenario 2 — wake lock released/re-acquired on hide/show, keyboard-open chat keeps price+timer on top with the input + BID visible, quick reconnect restores the seat + toast, SW is network-first with an offline cache fallback and admin bypass, server restart shows Reconnecting → Server restarting… → reset toast + clean lobby');
  } finally { try { fs.unlinkSync(probe); } catch (e) {} await A.close(); B.close(); S.stop(); if (S2) S2.stop(); }
}

// ---------------- Scenario 3: pick phase UI, alternation, offline captain, WK · BAT in the pick list ----------------
async function scenario3() {
  const errors = [];
  const S = await startServer({ VPL_NEW_MS: '700', VPL_BID_MS: '600', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '60000', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json') });
  await setRoster(S.port, [
    { name: 'Pick Keeper', role: RAW, base: 100, foreign: 0 },
    { name: 'Pick Catcher', role: RAW, base: 100, foreign: 0 },
    { name: 'Pick Stumper', role: RAW, base: 100, foreign: 0 },
    { name: 'Pick Pacer', role: 'FAST', base: 100, foreign: 0 },
    { name: 'Pick Spinner', role: 'SPIN', base: 100, foreign: 0 },
  ]);
  const A = await launch('s3-A', 390, 844, `http://localhost:${S.port}/`, errors);
  let B = sock(S.port, 'Cap B', 'tok-b-s3'); await B.connect(); B.s.emit('join', { name: 'Cap B', token: 'tok-b-s3' });
  await B.waitState(s => s.phase === 'lobby', 6000, 'B lobby'); await sleep(80);
  try {
    await A.evaluate("localStorage.nick = 'Cap A'; $('nick').value = 'Cap A'; $('joinBtn').click(); true");
    await A.until("$('lobbyActions') && $('lobbyActions').querySelector('button')", 'lobby action');
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("!$('idForm').hidden", 'identity form');
    await A.evaluate("$('idForm').requestSubmit(); true");
    await A.until("S.teams.length === 1", 'waiting captain');
    B.s.emit('captain', { name: 'Beta', color: '#ff7070', emoji: '🐯' });
    await A.until("S.phase === 'live' && S.teams.length === 2 && $('viewLive').hidden === false && $('pname').textContent !== '—'", 'live');
    // A buys the first lot at base through the BID button, then nobody bids on the rest
    await A.until("!$('bidBtn').disabled && S.cur && S.lead === null && S.bids === 0", 'first lot biddable', 6000);
    await A.evaluate("$('bidBtn').click(); true");
    await A.until("S.teams[0].squadCount === 1", 'A wins the first lot', 8000);
    await A.until("S.phase === 'pick' && $('viewPick').hidden === false && S.teams[0].squadCount === 1 && S.teams[1].squadCount === 0", 'pick phase for A', 25000);
    await A.until("S.pickTurn === 0 && $('pickList').querySelectorAll('.pickBtn').length === 4", 'A sees 4 pick buttons');
    const p0 = await A.evaluate(PICK_GEO);
    assert(p0.info === 'You need 11 more players — tap one at base price.', 'pick info tells A how many are needed: ' + p0.info);
    assert(p0.n === 4 && p0.enabled === 4 && p0.small === 0, 'A sees 4 enabled 48px+ pick buttons: ' + JSON.stringify({ n: p0.n, enabled: p0.enabled, small: p0.small }));
    assert(p0.texts.some(t => t.includes(WK)) && !p0.texts.join(' ').includes(RAW), 'pick list labels the role "' + WK + '": ' + JSON.stringify(p0.texts));
    assert(await A.evaluate("$('bidBtn').hidden === true && /auto-pick in \\d+s/.test($('bidHint').textContent) && /Auto-pick in \\d+s/.test($('pickTimer').textContent)"), 'BID is hidden in the pick phase and the 30s auto-pick clock shows: ' + p0.hint);
    for (const [vw, vh] of SMALL_VIEWPORTS) {
      await A.setViewport(vw, vh);
      const p = await A.evaluate(PICK_GEO);
      assert(p.docW <= vw && p.docH <= vh, `pick ${vw}x${vh} no page scroll: ` + JSON.stringify({ docW: p.docW, docH: p.docH }));
      assert(p.infoRect.t >= -1 && p.infoRect.b <= p.list.t + 1 && p.list.t >= -1 && p.list.b <= p.dock.t + 1 && p.dock.b <= vh + 1, `pick view fits ${vw}x${vh}: ` + JSON.stringify({ info: p.infoRect, list: p.list, dock: p.dock, docH: p.docH }));
      assert(p.list.h >= 100 && p.bid.h === 0, `pick list shown and BID hidden at ${vw}x${vh}: ` + JSON.stringify({ list: p.list, bid: p.bid }));
      assert(p.list.t >= -1 && p.list.b <= p.dock.t + 1 && p.listScroll >= p.listClient, `pick list box sits above the dock and scrolls if needed at ${vw}x${vh}: ` + JSON.stringify({ list: p.list, dock: p.dock, scroll: p.listScroll, client: p.listClient }));
      assert(!p.bodyText.includes(RAW), `pick view at ${vw}x${vh} never shows "${RAW}"`);
      if (vw === 320 || vw === 844 || vw === 667) await A.shot(`qa-pick-${vw}x${vh}.png`);
    }
    await A.setViewport(390, 844);
    // unsold pane (still open in the dock) labels the role too
    await A.evaluate("document.querySelector('.tab[data-pane=\"unsold\"]').click(); true");
    await A.until("!$('sheet').hidden && $('paneUnsold').classList.contains('active')", 'unsold pane');
    await sleep(120);
    const up = await A.evaluate(SHEET_GEO);
    assert(up.unsoldText.includes(WK) && !up.unsoldText.includes(RAW), 'unsold pane lists the role as "' + WK + '": ' + up.unsoldText.slice(0, 160));
    await A.evaluate("document.querySelector('.tab[data-pane=\"unsold\"]').click(); true");
    await A.until("$('sheet').hidden === true", 'unsold pane closed');
    // A picks through the real UI -> turn alternates to B, A waits with no buttons
    const firstName = await A.evaluate("$('pickList').querySelector('.pickBtn').getAttribute('data-name')");
    await A.evaluate("$('pickList').querySelector('.pickBtn').click(); true");
    await A.until("S.teams[0].squadCount === 2 && S.pickTurn === 1 && $('pickInfo').textContent === 'Waiting for Beta to pick…'", 'turn passes to B, A waits');
    const waiting = await A.evaluate("({info: $('pickInfo').textContent, btns: $('pickList').querySelectorAll('.pickBtn').length, last: S.soldLog[S.soldLog.length - 1]})");
    assert(waiting.btns === 0 && waiting.last.name === firstName && waiting.last.price === 100 && waiting.last.bids === 0 && waiting.last.teamIndex === 0, 'A pick logged at base price, list cleared while waiting: ' + JSON.stringify(waiting));
    // B picks on its own socket -> turn returns to A with 2 buttons
    await B.waitState(s => s.phase === 'pick' && s.pickTurn === 1 && s.teams[1].pickable.length > 0, 4000, 'B can pick');
    B.s.emit('pick', B.state.teams[1].pickable[0]);
    await A.until("S.pickTurn === 0 && S.teams[1].squadCount === 1 && $('pickList').querySelectorAll('.pickBtn').length === 2", 'turn alternates back to A');
    // B leaves mid-pick: the turn must stay with A so the auction never deadlocks
    B.close();
    await A.until("S.teams[1].online === false && S.pickTurn === 0 && $('pickList').querySelectorAll('.pickBtn:not([disabled])').length === 2", 'A keeps the turn while B is offline', 5000);
    assert(await A.evaluate("$('pickInfo').textContent") === 'You need 10 more players — tap one at base price.', 'pick info updates for repeated picks: ' + await A.evaluate("$('pickInfo').textContent"));
    await A.evaluate("$('pickList').querySelector('.pickBtn').click(); true");
    await A.until("S.teams[0].squadCount === 3 && S.pickTurn === 0 && $('pickList').querySelectorAll('.pickBtn:not([disabled])').length === 1", 'A picks again with B offline (no deadlock)');
    // B returns on a new socket with the same token: it must not steal the turn
    B = sock(S.port, 'Cap B', 'tok-b-s3'); await B.connect(); B.s.emit('join', { name: 'Cap B', token: 'tok-b-s3' });
    await B.waitState(s => s.phase === 'pick', 4000, 'B is back');
    await A.until("S.teams[1].online === true && S.pickTurn === 0 && S.teams[1].squadCount === 1", 'B back online, turn still with A');
    await A.evaluate("$('pickList').querySelector('.pickBtn').click(); true");
    await A.until("S.phase === 'done' && $('viewDone').hidden === false && $('doneText').textContent.includes('4') && S.unsold.length === 0", 'auction done after the last pick');
    const fin = await A.evaluate("({done: $('doneText').textContent, sold: S.soldLog.length, picks: S.soldLog.filter(x => x.bids === 0).length, awards: S.awards && [S.awards.costliest.name, S.awards.bargain.name, S.awards.war.name]})");
    assert(fin.sold === 5 && fin.picks === 4 && fin.awards.length === 3 && fin.awards.every(Boolean), 'done after picks: 5 sales logged (4 picks), 3 awards: ' + JSON.stringify(fin));
    assert(fin.done === 'Cap A 4 · Beta 1 · 0 unsold', 'done text counts both squads: ' + fin.done);
    await A.shot('qa-done-after-pick-390x844.png');
    assert(errors.length === 0, 'no page exceptions: ' + errors.join(' | '));
    console.log('ok: scenario 3 — pick UI: base-price picks, 4 enabled 48px buttons labelled "' + WK + '", turn alternates A→B→A, A keeps picking while B is offline (no deadlock), a returning B never steals the turn, ends with "' + fin.done + '" + 3 awards; pick view fits 390x844/320x568/844x390/667x375');
  } finally { await A.close(); try { B.close(); } catch (e) {} S.stop(); }
}

(async () => {
  const which = process.argv[2] || 'all';
  const map = { 1: scenario1, done: scenarioDone, 2: scenario2, 3: scenario3 };
  const order = which === 'all' ? ['1', 'done', '2', '3'] : [which];
  for (const k of order) {
    if (!map[k]) throw new Error('unknown scenario ' + k);
    console.log('--- scenario ' + k);
    await map[k]();
  }
  console.log('QA UI OK');
  process.exit(0);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
