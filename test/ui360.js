// 360x640 redesign test: 2 captains + 1 spectator, one-screen auction UI, bottom sheets,
// pause confirm, outbid feedback, install icon, chat clear, screenshots.
// Usage: node test/ui360.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { io } = require('socket.io-client');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'screenshots');
const PORT = 5751 + Math.floor(Math.random() * 150);
const base = `http://localhost:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const CHROME = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));

async function launchBrowser(label, cdpPort, errors) {
  const profile = path.join(os.tmpdir(), `vpl-ui360-${label}-${Date.now()}`);
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*',
    '--remote-debugging-port=' + cdpPort, '--user-data-dir=' + profile, '--window-size=360,640', 'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 120 && !target; i++) {
    await sleep(80);
    try { const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json(); target = list.find(t => t.type === 'page'); } catch {}
  }
  assert(target, label + ': chrome devtools target');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0; const pending = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errors.push(label + ': ' + (d.exception && d.exception.description || d.text));
    }
  };
  const send = (method, params = {}) => new Promise(res => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) throw new Error(label + ' eval failed: ' + (r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description || r.result.exceptionDetails.text));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const until = async (expr, desc, ms = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await evaluate(expr)) return true; } catch {}
      await sleep(50);
    }
    throw new Error(`timeout waiting for ${desc} (${label})`);
  };
  const shot = async name => {
    fs.mkdirSync(SHOTS, { recursive: true });
    const r = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
    const file = path.join(SHOTS, name);
    fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
    console.log('screenshot:', path.relative(ROOT, file));
    return file;
  };
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 640, deviceScaleFactor: 1, mobile: true, screenWidth: 360, screenHeight: 640 });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Page.navigate', { url: base + '/' });
  await until("document.readyState === 'complete' && typeof s !== 'undefined' && s.connected === true", label + ' socket connected');
  const close = async () => { try { ws.close(); } catch {} try { chrome.kill(); } catch {} await sleep(250); try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} };
  return { label, evaluate, until, shot, send, close };
}

function connectSocket(name, token) {
  return new Promise((resolve, reject) => {
    const s = io(base, { transports: ['websocket'], forceNew: true });
    const c = { s, name, token, state: null, seat: -1 };
    s.on('me', m => { c.seat = m.seat; });
    s.on('state', st => { c.state = st; });
    s.on('connect', () => { s.emit('join', { name, token }); resolve(c); });
    s.on('connect_error', reject);
  });
}
async function waitSock(c, pred, ms = 6000, label = 'state') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (c.state && pred(c.state, c)) return c.state;
    await sleep(30);
  }
  throw new Error('timeout socket ' + label);
}

(async () => {
  assert(CHROME, 'Chrome/Edge not found');
  let srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'pw', DATABASE_URL: '', VPL_NEW_MS: '3000', VPL_BID_MS: '8000', VPL_PREVIEW_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json'), VPL_PAUSE_MS: '120000', VPL_AWAY_MS: '300', VPL_BOTH_AWAY_MS: '1200' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', d => process.stdout.write('[srv] ' + d));
  srv.stderr.on('data', d => process.stderr.write('[srv!] ' + d));
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await sleep(100); try { up = (await fetch(base + '/')).ok; } catch {} }
  assert(up, 'server up');

  const errors = [];
  let A, B, Bsock;
  try {
    // --- roster: one detailed player + one empty-details player
    const login = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const api = async (method, url, body) => { const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
    const seed = (await api('GET', '/api/admin/players')).data.players;
    for (const p of seed) assert((await api('DELETE', '/api/admin/players?name=' + encodeURIComponent(p.name))).status === 200, 'clear ' + p.name);
    assert((await api('POST', '/api/admin/players', { name: 'Quiet Player', role: 'BAT', base: 200, foreign: 0 })).status === 200, 'add empty-detail player');
    assert((await api('POST', '/api/admin/players', { name: 'Rishabh Star', role: 'WK-BAT', base: 300, foreign: 0,
      nickname: 'Champ', experience: '5 years club cricket', performance: '310 runs, 14 catches last season', skills: 'Wicketkeeping, power hitting' })).status === 200, 'add detailed player');
    // Enough players that the roster-derived squad limits leave room to bid/pause (20 players → max 10, min 7).
    for (let i = 1; i <= 18; i++) assert((await api('POST', '/api/admin/players', { name: 'Filler ' + String(i).padStart(2, '0'), role: 'BAT', base: 100, foreign: 0 })).status === 200, 'add filler ' + i);

    // --- two 360x640 browser pages (captain A + spectator) and captain B via socket
    A = await launchBrowser('captain', 9601 + Math.floor(Math.random() * 150), errors);
    B = await launchBrowser('spectator', 9761 + Math.floor(Math.random() * 150), errors);
    const viewport = await A.evaluate('({w:innerWidth,h:innerHeight,dpr:devicePixelRatio})');
    assert(viewport.w === 360 && viewport.h === 640, '360x640 viewport, got ' + JSON.stringify(viewport));
    const bViewport = await B.evaluate('({w:innerWidth,h:innerHeight})');
    assert(bViewport.w === 360 && bViewport.h === 640, 'spectator 360x640 viewport');

    // first load bytes (document + subresources fetched on first load)
    const load = await A.evaluate(`(() => {
      const nav = performance.getEntriesByType('navigation')[0] || {};
      const res = performance.getEntriesByType('resource').map(r => ({ name: r.name.replace(location.origin, ''), size: r.encodedBodySize || r.transferSize || 0 }));
      return { nav: nav.encodedBodySize || 0, res, total: (nav.encodedBodySize || 0) + res.reduce((s, r) => s + r.size, 0) };
    })()`);
    console.log('first load bytes:', load.total, load.res.map(r => `${r.name}=${r.size}`).join(' '));
    assert(load.total < 100 * 1024, 'first load must stay under 100 KB; got ' + load.total);
    assert(load.res.some(r => r.name.includes('/socket.io/socket.io.min.js')) && !load.res.some(r => /\/socket\.io\/socket\.io\.js/.test(r.name)), 'minified socket.io client used');

    // join: captain A in browser, spectator in browser, captain B via socket
    await A.evaluate("$('nick').value='Cap A'; $('joinBtn').click(); true");
    await A.until("$('app').hidden === false && localStorage.nick === 'Cap A'", 'captain A joined');
    await B.evaluate("$('nick').value='Watcher'; $('joinBtn').click(); true");
    await B.until("$('app').hidden === false && localStorage.nick === 'Watcher'", 'spectator joined');
    Bsock = await connectSocket('Cap B', 'tok-ui-cap-b');
    await A.until("!$('lobbyActions').querySelector('button') && false || $('lobbyActions').querySelector('button') !== null", 'lobby captain button', 4000);
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("QUEUE && QUEUE.you && QUEUE.you.offered && $('lobbyActions').textContent.includes('Confirm captain')", 'queue offer');
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("!$('idForm').hidden", 'identity form');
    await A.evaluate("$('idForm').requestSubmit(); true");
    await waitSock(Bsock, s => s.teams.length === 1, 4000, 'A is captain');
    Bsock.s.emit('captain');
    await A.until("$('viewLive').hidden === false && $('pname').textContent !== '—'", 'auction live', 5000);
    await B.until("$('viewLive').hidden === false && $('pname').textContent !== '—'", 'spectator sees live', 5000);
    await waitSock(Bsock, s => s.phase === 'live' && s.cur, 4000, 'live');

    // --- hide empty card fields (Quiet Player) and show full fields (Rishabh Star)
    let quietChecked = false;
    const current = () => A.evaluate("$('pname').textContent");
    const assertQuiet = async () => {
      const q = await A.evaluate("({factsHidden: $('facts').hidden, factsKids: $('facts').children.length, dts: document.querySelectorAll('#facts dt').length})");
      assert(q.factsHidden === true && q.factsKids === 0 && q.dts === 0, 'empty fields hidden for Quiet Player: ' + JSON.stringify(q));
      quietChecked = true;
      console.log('ok: empty nickname/experience/performance/skills are hidden');
    };
    await A.until("['Quiet Player','Rishabh Star'].includes($('pname').textContent)", 'a known player is on the block', 90000);
    if (await current() === 'Quiet Player') {
      await assertQuiet();
      await A.until("$('pname').textContent === 'Rishabh Star'", 'detailed player becomes current', 90000);
    }
    assert(await current() === 'Rishabh Star', 'Rishabh Star is current, got ' + await current());

    // --- player name white, large, readable on dark card
    const nameStyle = await A.evaluate(`(() => { const el = $('pname'), cs = getComputedStyle(el), card = getComputedStyle(el.closest('.playerCard')); return { color: cs.color, size: parseFloat(cs.fontSize), weight: cs.fontWeight, bg: card.backgroundColor }; })()`);
    console.log('player name style:', nameStyle);
    assert(nameStyle.color === 'rgb(255, 255, 255)' || nameStyle.color === 'rgb(255, 248, 231)', 'player name must be light on the dark card, got ' + nameStyle.color);
    assert(nameStyle.size >= 20, 'player name must be large, got ' + nameStyle.size + 'px');
    assert(nameStyle.bg !== 'rgb(255, 255, 255)', 'player card dark background');
    console.log('ok: player name is large white on the dark card');

    const facts = await A.evaluate("({hidden: $('facts').hidden, dts:[...document.querySelectorAll('#facts dt')].map(x=>x.textContent), dds:[...document.querySelectorAll('#facts dd')].map(x=>x.textContent)})");
    assert(facts.hidden === false && facts.dts.join('|') === 'Nickname|Experience|Previous performance|Skills', 'detailed fields shown: ' + JSON.stringify(facts));
    assert(facts.dds.join('|') === 'Champ|5 years club cricket|310 runs, 14 catches last season|Wicketkeeping, power hitting', 'detailed values shown: ' + JSON.stringify(facts.dds));

    // --- one screen, no scroll, thumb-zone bid, both team stats (after the slide-in entrance settles)
    await A.until("!$('playerCard').classList.contains('enter')", 'player card slide-in settles', 2000).catch(() => {});
    const layout = await A.evaluate(`(() => {
      const ids = ['pname','price','lead','clock','tPurse0','tPurse1','tMax0','tMax1','tSquad0','tSquad1','tNeed0','tNeed1','bidBtn','pauseBtn'];
      const r = {};
      for (const id of ids) { const el = $(id), b = el.getBoundingClientRect(), cs = getComputedStyle(el); r[id] = { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width, h: b.height, hidden: el.hidden || cs.display === 'none' || cs.visibility === 'hidden', text: el.textContent.trim() }; }
      return { vw: innerWidth, vh: innerHeight, docH: document.documentElement.scrollHeight, bodyH: document.body.scrollHeight, scrollY: scrollY, liveScrollH: $('viewLive').scrollHeight, liveClientH: $('viewLive').clientHeight, rects: r };
    })()`);
    for (const [id, r] of Object.entries(layout.rects)) {
      assert(!r.hidden, id + ' must be visible');
      assert(r.top >= -0.5 && r.bottom <= layout.vh + 0.5, `${id} must fit on screen (top ${r.top}, bottom ${r.bottom})`);
      assert(r.left >= -0.5 && r.right <= layout.vw + 0.5, id + ' horizontal fit ' + JSON.stringify(r) + ' vw=' + layout.vw);
    }
    assert(layout.docH <= 640 && layout.bodyH <= 640 && layout.scrollY === 0, 'page must not scroll: ' + JSON.stringify({ docH: layout.docH, bodyH: layout.bodyH }));
    assert(layout.liveScrollH <= layout.liveClientH + 1, 'live board must fit without scroll: ' + layout.liveScrollH + ' > ' + layout.liveClientH);
    assert(layout.rects.bidBtn.h >= 48 && layout.rects.bidBtn.bottom > 560, 'bid button in thumb zone, large');
    assert(layout.rects.pauseBtn.bottom < layout.rects.bidBtn.top, 'pause is away from bid');
    assert(layout.rects.pauseBtn.w <= 96 && layout.rects.pauseBtn.h >= 44 && /Pause/.test(await A.evaluate("$('pauseBtn').textContent")), 'pause is a labelled control, got ' + layout.rects.pauseBtn.w + 'x' + layout.rects.pauseBtn.h);
    for (const i of [0, 1]) {
      assert(/^₹[\d,]+$/.test(layout.rects['tPurse' + i].text), 'purse shown for team ' + i + ': ' + layout.rects['tPurse' + i].text);
      assert(/^Max ₹[\d,]+$/.test(layout.rects['tMax' + i].text), 'max bid shown for team ' + i + ': ' + layout.rects['tMax' + i].text);
      assert(/^Squad \d+\/\d+$/.test(layout.rects['tSquad' + i].text), 'squad count shown for team ' + i + ': ' + layout.rects['tSquad' + i].text);
      assert(/^Need \d+$/.test(layout.rects['tNeed' + i].text), 'slots needed shown for team ' + i + ': ' + layout.rects['tNeed' + i].text);
      assert(layout.rects['tPurse' + i].text === '₹10,000', 'initial purse ₹10,000');
    }
    const pauseStyle = await A.evaluate("(() => { const cs = getComputedStyle($('pauseBtn')); return { border: cs.borderTopWidth, style: cs.borderTopStyle, bg: cs.backgroundColor, inDock: !!$('pauseBtn').closest('#dock') }; })()");
    assert(parseFloat(pauseStyle.border) >= 1 && pauseStyle.style === 'solid' && !pauseStyle.inDock, 'pause is outlined and outside the bid dock: ' + JSON.stringify(pauseStyle));
    console.log('ok: player, price, leader, timer, both team purses/max/squad/need and bid button fit one 360x640 screen without scroll');

    // install is a small header icon
    const install = await A.evaluate("(() => { const el = $('installBtn'), cs = getComputedStyle(el); return { inHeader: !!el.closest('.topbar'), inLobby: !!el.closest('#viewLobby'), minH: cs.minHeight, label: el.getAttribute('aria-label'), textBtns: [...document.querySelectorAll('button')].filter(x => /install/i.test(x.textContent)).length }; })()");
    assert(!install.inHeader && install.inLobby && parseFloat(install.minH) >= 44 && install.label === 'Install app' && install.textBtns === 1, 'install lives in the lobby only (not the header): ' + JSON.stringify(install));
    console.log('ok: Install app lives in the lobby (not the header) and keeps a 44px+ target');

    // screenshots: live captain + spectator
    await A.shot('360-live-captain.png');
    await B.shot('360-live-spectator.png');
    const spec = await B.evaluate("({hint: $('bidHint').textContent, disabled: $('bidBtn').disabled, purses: [$('tPurse0').textContent, $('tPurse1').textContent], nameColor: getComputedStyle($('pname')).color})");
    assert(spec.hint.includes('Watching') && spec.disabled === true && spec.purses.join('|') === '₹10,000|₹10,000', 'spectator sees board + disabled bid: ' + JSON.stringify(spec));

    // --- bid via UI: one tap = one bid; button shows only the increment; leading green
    const openingLabel = await A.evaluate("$('bidBtn').textContent");
    assert(openingLabel === 'BID ₹300', 'opening bid label, got ' + openingLabel);
    await A.evaluate("$('bidBtn').click(); true");
    await A.until("$('lead').textContent === 'You are leading'", 'captain A leading', 3000);
    const afterBid = await A.evaluate("({label:$('bidBtn').textContent, disabled:$('bidBtn').disabled, hint:$('bidHint').textContent, hintClass:$('bidHint').className, price:$('price').textContent, teamLead:$('team0').classList.contains('lead')})");
    console.log('after opening bid:', afterBid);
    // When leading, the button reads the leading state and price (no increment prompt).
    assert(afterBid.label === "You're leading · ₹300", 'leading button reads "You\'re leading · ₹300", got ' + afterBid.label);
    assert(afterBid.disabled === true && afterBid.hint.includes("You're leading") && afterBid.hintClass.includes('good'), 'leading state obvious (disabled, green): ' + JSON.stringify(afterBid));
    assert(afterBid.teamLead === true && afterBid.price === '₹300', 'team card highlights leader and price ₹300');
    assert(await B.evaluate("$('bidBtn').disabled === true") === true, 'spectator bid disabled');
    await A.shot('360-leading.png');
    console.log('ok: one tap places the opening bid, increment-only button, green leading state');

    // --- pause is an outlined small button with confirm tap
    await A.evaluate("$('pauseBtn').click(); true");
    const confirm1 = await A.evaluate("({confirmHidden: $('pauseConfirm').hidden, pauseHidden: $('pauseBtn').hidden, hint: $('bidHint').textContent, confirmText: $('pauseConfirm').textContent.replace(/\\s+/g,' ').trim(), yes: $('pauseYes').getBoundingClientRect().height, no: $('pauseNo').getBoundingClientRect().height})");
    assert(confirm1.confirmHidden === false && !confirm1.hint.includes('Paused') && /Pause\?/.test(confirm1.confirmText) && /Confirm/.test(confirm1.confirmText), 'pause asks for confirmation first: ' + JSON.stringify(confirm1));
    assert(confirm1.yes >= 48 && confirm1.no >= 48, 'confirm buttons are tappable (>=48px)');
    assert(!(await waitSock(Bsock, s => s.paused, 300, 'no pause before confirm').catch(() => false)), 'no pause before confirm');
    await A.shot('360-pause-confirm.png');
    await A.evaluate("$('pauseNo').click(); true");
    await A.until("$('pauseConfirm').hidden === true && $('pauseBtn').hidden === false", 'confirm cancelled');
    await A.evaluate("$('pauseBtn').click(); true");
    await A.evaluate("$('pauseYes').click(); true");
    await A.until("$('bidHint').textContent.includes('Paused')", 'paused after confirm', 3000);
    const pausedUi = await A.evaluate("({hint:$('bidHint').textContent, disabled:$('bidBtn').disabled, bidLabel:$('bidBtn').textContent, confirmHidden:$('pauseConfirm').hidden, pauseInHeader: !!$('pauseBtn').closest('.topbar'), pauseVisible: !$('pauseBtn').hidden})");
    assert(pausedUi.hint.startsWith('Paused') && pausedUi.disabled === false && pausedUi.bidLabel === 'Resume' && pausedUi.confirmHidden === true && pausedUi.pauseInHeader && pausedUi.pauseVisible, 'paused UI: ' + JSON.stringify(pausedUi));
    // the big bottom button is Resume: it counts 3-2-1 and then restarts the lot timer
    await A.evaluate("$('bidBtn').click(); true");
    await A.until("/Resume in/.test($('bidBtn').textContent)", 'resume countdown 3-2-1', 1500);
    await A.until("!S.paused", 'resumed', 6000);
    await A.until("$('bidHint').textContent === \"You're leading\"", 'resumed', 3000);
    console.log('ok: Pause is a header button with a confirm tap, and paused shows Resume on the big button (3-2-1)');

    // --- bottom sheet above the Bid bar never covers it; panels update without closing or losing input
    const beforeSheet = await A.evaluate("document.getElementById('bidBtn').getBoundingClientRect().toJSON()");
    await A.evaluate("document.querySelector('.tab[data-pane=\"squads\"]').click(); true");
    await A.until("$('sheet').hidden === false && $('paneSquads').classList.contains('active')", 'squads sheet open');
    const sheetGeo = await A.evaluate(`(() => { const s = $('sheet').getBoundingClientRect(), p = $('pricePanel').getBoundingClientRect(), d = $('dock').getBoundingClientRect(), b = $('bidBtn').getBoundingClientRect(); return { sheetTop: s.top, sheetBottom: s.bottom, priceBottom: p.bottom, dockTop: d.top, bidTop: b.top, bidBottom: b.bottom, bidW: b.width, sheetH: s.height, vh: innerHeight, vw: innerWidth, teams: $('teams').textContent, bidDisabled: $('bidBtn').disabled }; })()`);
    console.log('sheet geometry:', sheetGeo);
    assert(sheetGeo.sheetTop >= sheetGeo.priceBottom, 'sheet opens below the price card (top ' + sheetGeo.sheetTop + ' >= ' + sheetGeo.priceBottom + ')');
    assert(sheetGeo.sheetBottom <= sheetGeo.dockTop + 0.5, 'sheet sits above the dock/bid bar');
    assert(sheetGeo.sheetBottom <= sheetGeo.bidTop + 0.5, 'sheet never covers the bid button');
    assert(sheetGeo.bidBottom <= sheetGeo.vh + 0.5 && sheetGeo.bidW > 300, 'bid button fully visible below sheet');
    const fmax360 = await A.evaluate('S.foreignMax');
    assert(sheetGeo.teams.includes('Cap A') && sheetGeo.teams.includes('Cap B') && sheetGeo.teams.includes('Spent ₹0') && sheetGeo.teams.includes('Foreign 0/' + fmax360), 'squads sheet lists both teams with the roster-derived overseas cap: ' + sheetGeo.teams);
    await A.shot('360-sheet-squads.png');
    await A.evaluate("document.querySelector('.tab[data-pane=\"unsold\"]').click(); true");
    await A.until("$('paneUnsold').classList.contains('active')", 'unsold sheet');
    await A.evaluate("document.querySelector('.tab[data-pane=\"chat\"]').click(); true");
    await A.until("$('paneChat').classList.contains('active')", 'chat sheet');
    await A.evaluate("$('msg').value='Hello auction'; $('chatForm').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); true");
    await A.until("[...document.querySelectorAll('#log .logLine')].some(x => x.textContent.includes('Hello auction'))", 'chat line visible');
    await A.evaluate("$('msg').value='draft message'; true");
    await A.shot('360-sheet-chat.png');

    // outbid: red flash + vibrate, sheet stays open, draft input stays
    await A.evaluate("window.__vib=0; Object.defineProperty(navigator,'vibrate',{configurable:true,value:function(){window.__vib++;return true;}}); true");
    const nextBid = Bsock.state.next;
    Bsock.s.emit('bid', nextBid);
    await A.until("$('viewLive').classList.contains('outbid') && $('lead').textContent.includes('Cap B')", 'outbid flash', 3000);
    await A.until("$('price').textContent === '₹325' && !$('price').classList.contains('rolling')", 'price roll settles on the outbid', 1000);
    const outbid = await A.evaluate("({flash:$('viewLive').classList.contains('outbid'), vib:window.__vib, hint:$('bidHint').textContent, hintClass:$('bidHint').className, sheetHidden:$('sheet').hidden, activePane:document.querySelector('.pane.active') && document.querySelector('.pane.active').dataset.pane, draft:$('msg').value, disabled:$('bidBtn').disabled, price:$('price').textContent})");
    console.log('outbid state:', outbid);
    assert(outbid.flash === true && outbid.vib >= 1, 'outbid red flash + vibrate');
    assert(outbid.hint.includes('Outbid') && outbid.hintClass.includes('bad'), 'outbid hint clear');
    assert(outbid.sheetHidden === false && outbid.activePane === 'chat' && outbid.draft === 'draft message', 'state update kept sheet open and chat draft');
    assert(outbid.disabled === false && outbid.price === '₹325', 'captain can bid back at +₹25, price ₹325: ' + JSON.stringify(outbid));
    await A.shot('360-outbid.png');

    // one tap = one bid; stale price rejected by server
    await A.evaluate("$('bidBtn').click(); $('bidBtn').click(); true"); // second click is ignored while pending/disabled
    await A.until("$('lead').textContent === 'You are leading' && $('price').textContent === '₹350'", 'bid back exactly once', 3000);
    await sleep(120);
    const priceNow = await A.evaluate("$('price').textContent");
    assert(priceNow === '₹350', 'one tap produced exactly one bid (₹350), got ' + priceNow);
    const staleRes = await new Promise(resolve => {
      const s = io(base, { transports: ['websocket'], forceNew: true });
      s.on('connect', () => s.emit('join', { name: 'Stale Check', token: 'tok-stale' }));
      setTimeout(() => { s.emit('bid', 99999, resolve); }, 80);
      setTimeout(() => { s.close(); resolve({ ok: false, reason: 'timeout' }); }, 700);
    });
    assert(staleRes && staleRes.ok === false, 'server rejects stale/invalid bid: ' + JSON.stringify(staleRes));
    console.log('ok: outbid flashes red + vibrates; one tap = one bid; stale price rejected; sheet stays open');

    // ensure Quiet Player's empty fields are checked when it comes after Rishabh Star
    if (!quietChecked) {
      await A.until("$('pname').textContent === 'Quiet Player'", 'Quiet Player becomes current', 90000);
      await assertQuiet();
    }
    // ensure we are live on Quiet Player for the chat-reset test (Rishabh may have just been sold)
    await A.until("$('viewLive').hidden === false", 'still live', 5000).catch(() => {});

    // --- chat: open chat, confirm message exists, then reset to lobby by cancelling after opponent disconnect
    if (await A.evaluate("$('sheet').hidden === true || !$('paneChat').classList.contains('active')")) {
      if (await A.evaluate("$('sheet').hidden === false")) await A.evaluate("document.querySelector('.tab[aria-selected=\"true\"]').click(); true");
      await A.evaluate("document.querySelector('.tab[data-pane=\"chat\"]').click(); true");
      await A.until("$('paneChat').classList.contains('active')", 'chat open again');
    }
    await sleep(800); // chat throttle
    await A.evaluate("$('msg').value='Clear me'; $('chatForm').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); true");
    await A.until("[...document.querySelectorAll('#log .logLine')].some(x => x.textContent.includes('Clear me'))", 'chat sent before reset');
    // Both captains leave their seats -> both away -> partial results; a fresh lobby then clears chat.
    await A.evaluate("(typeof leaveDo === 'function') && leaveDo(); true");
    try { Bsock.s.emit('leaveSeat'); } catch (e) {}
    await A.until("typeof S !== 'undefined' && S.phase === 'done' && $('viewDone').hidden === false", 'partial results after both captains left', 8000);
    await A.evaluate("$('newAuctionBtn').click(); true");
    await A.until("typeof S !== 'undefined' && S.phase === 'lobby' && $('viewLobby').hidden === false", 'fresh lobby', 4000);
    const afterReset = await A.evaluate("({logKids:$('log').children.length, chatDotHidden:$('chatDot').hidden, sheetHidden:$('sheet').hidden, dockHidden:$('dockWrap').hidden, lobby:$('lobbyTitle').textContent})");
    assert(afterReset.logKids === 0 && afterReset.chatDotHidden === true && afterReset.sheetHidden === true && afterReset.dockHidden === true, 'chat history cleared when the fresh lobby opened: ' + JSON.stringify(afterReset));
    // new auction starts: chat stays clear
    await A.until("QUEUE && QUEUE.you && QUEUE.you.offered && $('lobbyActions').textContent.includes('Confirm captain')", 'queue offer again', 6000);
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("!$('idForm').hidden", 'identity form again', 3000);
    await A.evaluate("$('idForm').requestSubmit(); true");
    Bsock = await connectSocket('Cap B', 'tok-ui-cap-b');
    Bsock.s.emit('captain');
    await A.until("$('viewLive').hidden === false && $('pname').textContent !== '—'", 'new auction live', 6000);
    const newAuction = await A.evaluate("({logKids:$('log').children.length, chatDotHidden:$('chatDot').hidden, sheetHidden:$('sheet').hidden, phaseLive:$('viewLive').hidden === false})");
    assert(newAuction.logKids === 0 && newAuction.chatDotHidden === true && newAuction.phaseLive === true, 'chat stays clear on a new auction start: ' + JSON.stringify(newAuction));
    console.log('ok: chat history clears when a fresh lobby opens and when a new auction starts');

    assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    console.log('UI360 OK');
  } finally {
    try { if (Bsock && Bsock.s) Bsock.s.close(); } catch {}
    try { if (A) await A.close(); } catch {}
    try { if (B) await B.close(); } catch {}
    try { srv.kill(); } catch {}
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
