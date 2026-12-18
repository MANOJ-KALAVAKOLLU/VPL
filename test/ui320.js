// 320x610 polish test + full auction with 2 captains + 1 spectator.
// Covers: sheets opening below the price card (toggle via active tab), squad-full / foreign-limit
// states, single status line above Bid, done screen without Bid/Share bar, "Last player",
// activity feed (last 3 chats/sales, tap opens Chat), green highlight only when you lead,
// and a complete 30-player auction played through the real UI.
// Usage: node test/ui320.js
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
  const profile = path.join(os.tmpdir(), `vpl-ui320-${label}-${Date.now()}`);
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*',
    '--remote-debugging-port=' + cdpPort, '--user-data-dir=' + profile, '--window-size=320,610', 'about:blank'], { stdio: 'ignore' });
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
      await sleep(35);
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
  await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 610, deviceScaleFactor: 1, mobile: true, screenWidth: 320, screenHeight: 610 });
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

const GREEN = 'rgb(46, 224, 139)', RED = 'rgb(255, 112, 112)';
const INFO = `(() => {
  if (typeof S === 'undefined' || !S) return null;
  const me = seat >= 0 ? S.teams[seat] : null;
  const vis = el => !!(el && el.offsetParent !== null && !el.hidden);
  const statusIds = [...document.querySelectorAll('#app [id]')].filter(el => /status/i.test(el.id) && vis(el)).map(el => el.id);
  return {
    phase: S.phase, round: S.round, remaining: S.remaining, lead: S.lead, seat, paused: S.paused,
    cur: S.cur && { name: S.cur.name, foreign: S.cur.foreign, base: S.cur.base },
    hint: $('bidHint').textContent, hintCls: $('bidHint').className, btnDisabled: $('bidBtn').disabled,
    me: me && { why: me.why, can: me.can, squad: me.squad.length, foreignCount: me.foreignCount, budget: me.budget, pauses: me.pauses },
    sold: S.teams.reduce((n, t) => n + t.squad.length, 0),
    t0: { squad: $('tSquad0').textContent, max: $('tMax0').textContent, need: $('tNeed0').textContent, cls: $('team0').className, border: getComputedStyle($('team0')).borderTopColor, nameColor: getComputedStyle($('tName0')).color },
    t1: { squad: $('tSquad1').textContent, max: $('tMax1').textContent, need: $('tNeed1').textContent, cls: $('team1').className, border: getComputedStyle($('team1')).borderTopColor, nameColor: getComputedStyle($('tName1')).color },
    leadText: $('lead').textContent, leadCls: $('lead').className, leadColor: getComputedStyle($('lead')).color,
    roundInfo: $('roundInfo').textContent, statusIds, sheetsHidden: $('sheet').hidden, bidAreaHidden: $('bidArea').hidden
  };
})()`;

async function geometry(page) {
  return page.evaluate(`(() => {
    const r = id => { const el = $(id); if (!el) return null; const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width, h: b.height }; };
    const center = el => { const b = el.getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; };
    const hit = (el) => { if (!el) return false; const [x, y] = center(el); const t = document.elementFromPoint(x, y); return !!(t && (t === el || el.contains(t))); };
    return { vw: innerWidth, vh: innerHeight, docH: document.documentElement.scrollHeight, docW: document.documentElement.scrollWidth,
      pricePanel: r('pricePanel'), price: r('price'), lead: r('lead'), clock: r('clock'), sheet: r('sheet'), dock: r('dock'), dockWrap: r('dockWrap'),
      midArea: r('midArea'), feed: r('activityFeed'), bidHint: r('bidHint'), bidBtn: r('bidBtn'), pauseBtn: r('pauseBtn'), msg: r('msg'), chatForm: r('chatForm'), log: r('log'),
      tabs: [...document.querySelectorAll('.tab')].map(b => ({ pane: b.dataset.pane, sel: b.getAttribute('aria-selected'), r: (() => { const x = b.getBoundingClientRect(); return { top: x.top, bottom: x.bottom, left: x.left, right: x.right, w: x.width, h: x.height }; })() })),
      hits: { price: hit($('price')), lead: hit($('lead')), clock: hit($('clock')), bidBtn: hit($('bidBtn')), bidHint: hit($('bidHint')) },
      sheetHidden: $('sheet').hidden, activePane: (document.querySelector('.pane.active') || {}).id || '', sheetH: ($('sheet').getBoundingClientRect()).height };
  })()`);
}

(async () => {
  assert(CHROME, 'Chrome/Edge not found');
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'pw', DATABASE_URL: '', VPL_NEW_MS: '700', VPL_BID_MS: '650', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '60000', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json'), VPL_PAUSE_MS: '120000', VPL_CANCEL_MS: '600' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', d => process.stdout.write('[srv] ' + d));
  srv.stderr.on('data', d => process.stderr.write('[srv!] ' + d));
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await sleep(100); try { up = (await fetch(base + '/')).ok; } catch {} }
  assert(up, 'server up');

  const errors = [];
  let A, V, Bsock, bTimer;
  try {
    // --- roster: 20 locals + 10 foreigners, all base ₹100 with full card details (30 players total)
    const login = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const api = async (method, url, body) => { const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
    for (const p of (await api('GET', '/api/admin/players')).data.players) assert((await api('DELETE', '/api/admin/players?name=' + encodeURIComponent(p.name))).status === 200, 'clear ' + p.name);
    const ROLES = ['BAT', 'WK', 'FAST', 'SPIN', 'AR'];
    for (let i = 0; i < 30; i++) {
      const foreign = i >= 20;
      const name = (foreign ? 'Foreign ' : 'Local ') + String(foreign ? i - 19 : i + 1).padStart(2, '0');
      const r = await api('POST', '/api/admin/players', { name, role: ROLES[i % 5], base: 100, foreign: foreign ? 1 : 0,
        nickname: 'Champ', experience: '5 years club cricket', performance: '310 runs, 14 catches last season', skills: 'Wicketkeeping, power hitting' });
      assert(r.status === 200, 'add ' + name);
    }

    // --- captain A in a 320x610 browser, spectator in a second 320x610 browser, captain B on a socket
    A = await launchBrowser('captain', 9601 + Math.floor(Math.random() * 150), errors);
    V = await launchBrowser('spectator', 9761 + Math.floor(Math.random() * 150), errors);
    for (const [label, page] of [['captain', A], ['spectator', V]]) {
      const vp = await page.evaluate('({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio })');
      assert(vp.w === 320 && vp.h === 610, label + ' viewport must be 320x610, got ' + JSON.stringify(vp));
    }

    // first-load budget
    const load = await A.evaluate(`(() => {
      const nav = performance.getEntriesByType('navigation')[0] || {};
      const res = performance.getEntriesByType('resource').map(r => ({ name: r.name.replace(location.origin, ''), size: r.encodedBodySize || r.transferSize || 0 }));
      return { total: (nav.encodedBodySize || 0) + res.reduce((s, r) => s + r.size, 0), res };
    })()`);
    console.log('first load bytes:', load.total);
    assert(load.total < 100 * 1024, 'first load under 100 KB, got ' + load.total);

    await A.evaluate("$('nick').value='Cap A'; $('joinBtn').click(); true");
    await A.until("$('app').hidden === false && localStorage.nick === 'Cap A'", 'captain A joined');
    await V.evaluate("$('nick').value='Watcher'; $('joinBtn').click(); true");
    await V.until("$('app').hidden === false && localStorage.nick === 'Watcher'", 'spectator joined');
    Bsock = await connectSocket('Cap B', 'tok-ui320-b');
    await sleep(150);
    await A.until("$('lobbyActions').querySelector('button') !== null", 'A can be captain');
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("!$('idForm').hidden", 'identity form');
    await A.evaluate("$('idForm').requestSubmit(); true");
    await A.until("seat === 0 && S.teams.length === 1", 'A is captain');
    await sleep(150);
    Bsock.s.emit('captain');
    await A.until("$('viewLive').hidden === false && $('pname').textContent !== '—' && typeof S !== 'undefined' && S.phase === 'live'", 'auction live');
    await V.until("$('viewLive').hidden === false && typeof S !== 'undefined' && S.phase === 'live'", 'spectator sees live');
    assert(Bsock.seat === 1, 'B is captain seat 1, got ' + Bsock.seat);
    console.log('ok: 2 captains + 1 spectator connected at 320x610, auction live');

    // --- one screen, no scroll, no horizontal overflow, 320x610
    const g0 = await geometry(A);
    assert(g0.vw === 320 && g0.vh === 610 && g0.docH <= 610 && g0.docW <= 320, 'no page scroll at 320x610: ' + JSON.stringify({ docH: g0.docH, docW: g0.docW }));
    for (const k of ['pricePanel', 'price', 'lead', 'clock', 'pauseBtn', 'bidHint', 'bidBtn', 'feed', 'midArea']) {
      const r = g0[k]; assert(r && r.top >= -0.5 && r.bottom <= 610.5 && r.left >= -0.5 && r.right <= 320.5, k + ' fits 320x610: ' + JSON.stringify(r));
    }
    assert(g0.feed.top >= g0.pricePanel.bottom - 0.5, 'feed is in the middle space below the price card');
    assert(g0.feed.bottom <= g0.dock.top + 0.5, 'feed above dock');
    assert(g0.bidBtn.bottom > 540 && g0.bidBtn.h >= 56 && g0.bidBtn.w >= 290, 'BID is a large bottom button');
    assert(g0.pauseBtn.bottom < g0.bidBtn.top - 80, 'Pause is away from Bid');
    assert(g0.hits.price && g0.hits.lead && g0.hits.clock && g0.hits.bidBtn, 'price card and Bid are hit-testable (not covered): ' + JSON.stringify(g0.hits));
    const teamTexts = await A.evaluate("({ tName0: $('tName0').textContent, max0: $('tMax0').textContent, max1: $('tMax1').textContent, squad0: $('tSquad0').textContent, purse0: $('tPurse0').textContent, facts: [...document.querySelectorAll('#facts dt')].map(x => x.textContent), pnameColor: getComputedStyle($('pname')).color, pnameSize: parseFloat(getComputedStyle($('pname')).fontSize), maxFits: [0,1].map(i => { const el = $('tMax' + i); return el.scrollWidth <= el.clientWidth + 1; }) })");
    assert(teamTexts.tName0 === 'Cap A' && /^Max ₹[\d,]+$/.test(teamTexts.max0) && /^Max ₹[\d,]+$/.test(teamTexts.max1), 'Max shown for both teams: ' + JSON.stringify(teamTexts));
    assert(teamTexts.maxFits[0] && teamTexts.maxFits[1], 'Max bid text is not truncated at 320px: ' + JSON.stringify(teamTexts));
    assert(teamTexts.facts.join('|') === 'Nickname|Experience|Previous performance|Skills' && teamTexts.pnameColor === 'rgb(255, 255, 255)' && teamTexts.pnameSize >= 24, 'player card details + white large name at 320: ' + JSON.stringify(teamTexts));
    console.log('ok: 320x610 live board fits without scroll; player card, price, leader, timer, purses, Max, Pause, feed and Bid visible');

    // --- single status line, directly above Bid
    const statusCheck = await A.evaluate("({statusIds: [...document.querySelectorAll('#app [id]')].filter(el => /status/i.test(el.id) && el.offsetParent !== null).map(el => el.id), hintParent: $('bidHint').parentElement.id, hintText: $('bidHint').textContent, hintBottom: $('bidHint').getBoundingClientRect().bottom, btnTop: $('bidBtn').getBoundingClientRect().top, hintCount: document.querySelectorAll('#bidHint').length})");
    assert(statusCheck.statusIds.length === 0 && statusCheck.hintCount === 1 && statusCheck.hintParent === 'bidArea' && Math.abs(statusCheck.hintBottom - statusCheck.btnTop) < 1, 'status is shown once, directly above Bid: ' + JSON.stringify(statusCheck));
    await A.shot('320-live.png');
    await V.shot('320-live-spectator.png');
    console.log('ok: status line appears once, right above the Bid button');

    // --- start the bot captains: A drives its own UI, B opens/responds on socket
    let bCap = 12, bLastKey = '';
    const bDrive = () => {
      const st = Bsock.state; if (!st) return;
      const me = st.teams[1], opp = st.teams[0]; if (!me || !opp) return;
      if (st.phase === 'pick') {
        if (me.squad.length < 12 && me.pickable && me.pickable.length) {
          const k = 'pick:' + me.pickable[0] + ':' + st.unsold.length;
          if (k !== bLastKey) { bLastKey = k; Bsock.s.emit('pick', me.pickable[0]); }
        }
        return;
      }
      if (st.phase !== 'live' || st.paused || !st.cur || !me.can || st.lead === 1) return;
      let price = null;
      if (st.cur.foreign) {
        if (opp.foreignCount < 8) return; // let A take the first 8 foreigners
        price = st.next;                  // then B takes the rest
      } else {
        if (me.squad.length >= bCap) return; // stay below 15 until A is full
        if (st.lead !== null) return;        // B only opens locals, never outbids A on them
        price = st.next;
      }
      const k = st.cur.name + ':' + price;
      if (k === bLastKey) return;
      bLastKey = k; Bsock.s.emit('bid', price);
    };
    Bsock.s.on('state', bDrive);
    bTimer = setInterval(bDrive, 25);
    await A.evaluate(`(() => {
      window.__autoAllowLocals = false;
      window.__autoPick = true;
      window.__autoCount = 0;
      window.__autoTimer = setInterval(() => {
        if (typeof S === 'undefined' || !S) return;
        if (S.phase === 'pick') {
          if (!window.__autoPick) return;
          const t = S.teams[seat];
          if (t && t.squad.length < 12 && t.pickable && t.pickable.length) s.emit('pick', t.pickable[0]);
          return;
        }
        if (S.phase !== 'live' || S.paused || !S.cur || seat < 0) return;
        const me = S.teams[seat]; if (!me || !me.can || S.lead === seat) return;
        if (!(S.cur.foreign || window.__autoAllowLocals)) return;
        const btn = $('bidBtn'); if (btn && !btn.disabled) { btn.click(); window.__autoCount++; }
      }, 25);
      return true;
    })()`);

    let leadShot = false, oppLeadShot = false, foreignShot = false, squadShot = false, lastShot = false, pausedTests = false;
    let fullNameShown = '';

    async function checkTabSheet(name, paneId, shotName) {
      await A.evaluate(`document.querySelector('.tab[data-pane="${name}"]').click(); true`);
      await A.until(`$('sheet').hidden === false && $('${paneId}').classList.contains('active') && document.querySelector('.tab[data-pane="${name}"]').getAttribute('aria-selected') === 'true'`, name + ' sheet opens');
      const g = await geometry(A);
      console.log('sheet ' + name + ' geometry:', { top: Math.round(g.sheet.top), bottom: Math.round(g.sheet.bottom), priceBottom: Math.round(g.pricePanel.bottom), dockTop: Math.round(g.dock.top), bidTop: Math.round(g.bidBtn.top), h: Math.round(g.sheetH) });
      assert(g.sheet.top >= g.pricePanel.bottom - 0.5, name + ' sheet opens below the price card (top ' + g.sheet.top + ' >= ' + g.pricePanel.bottom + ')');
      assert(g.sheet.bottom <= g.dock.top + 0.5, name + ' sheet sits above the dock (bottom ' + g.sheet.bottom + ' <= ' + g.dock.top + ')');
      assert(g.sheet.bottom <= g.bidBtn.top + 0.5 && g.bidBtn.bottom <= 610.5, name + ' sheet never covers the Bid button');
      assert(g.price.bottom <= g.sheet.top && g.lead.bottom <= g.sheet.top && g.clock.bottom <= g.sheet.top, 'price, leader and timer remain above the ' + name + ' sheet');
      assert(g.hits.price && g.hits.lead && g.hits.clock && g.hits.bidBtn, 'price card and Bid remain visible and unobstructed with ' + name + ' sheet open: ' + JSON.stringify(g.hits));
      if (name === 'squads') assert((await A.evaluate("$('teams').textContent")).includes('Cap A') && (await A.evaluate("$('teams').textContent")).includes('Cap B'), 'squads sheet lists both captains');
      if (name === 'chat') {
        assert(g.msg && g.msg.top >= g.sheet.top && g.msg.bottom <= g.sheet.bottom + 0.5 && g.msg.h >= 44, 'chat input is inside the sheet and tappable: ' + JSON.stringify(g.msg));
        assert(g.log && g.log.h >= 24 && g.log.top >= g.sheet.top, 'chat log has visible room in the sheet: ' + JSON.stringify(g.log));
      }
      if (shotName) await A.shot(shotName);
      // tapping the active tab again closes the sheet
      await A.evaluate(`document.querySelector('.tab[data-pane="${name}"]').click(); true`);
      await A.until(`$('sheet').hidden === true && $('pane${name[0].toUpperCase() + name.slice(1)}').classList.contains('active') === false && [...document.querySelectorAll('.tab')].every(b => b.getAttribute('aria-selected') === 'false')`, name + ' sheet closes on second tap');
    }

    async function doPausedTests() {
      await A.evaluate("$('pauseBtn').click(); true");
      await A.until("$('pauseConfirm').hidden === false", 'pause confirm visible');
      await A.evaluate("$('pauseYes').click(); true");
      await A.until("typeof S !== 'undefined' && S.paused && $('bidHint').textContent.indexOf('Paused') === 0 && $('bidBtn').textContent === 'Resume' && $('pauseBtn').hidden === false", 'paused by A, big button shows Resume, header keeps Pause', 3000);
      await A.until("$('soldFx').hidden === true", 'SOLD overlay clears', 4500);
      await sleep(120);

      // 1) sheets open below the price card, active tab toggles them closed
      await checkTabSheet('squads', 'paneSquads', '320-sheet-squads.png');
      await checkTabSheet('unsold', 'paneUnsold', null);
      await checkTabSheet('chat', 'paneChat', null);
      console.log('ok: Squads/Unsold/Chat open below the price card (price, leader, timer, Bid stay visible) and active tab closes them');

      // 2) activity feed shows last 3 sales, then last 3 chats once chats arrive
      const fSales = await A.evaluate(`(() => { const f = $('activityFeed'), fl = $('feedLines'); const lines = [...fl.querySelectorAll('.feedLine')]; return { texts: lines.map(x => x.textContent), heights: lines.map(x => x.offsetHeight), kinds: lines.map(x => x.className), scrollH: fl.scrollHeight, clientH: fl.clientHeight, top: f.getBoundingClientRect().top, bottom: f.getBoundingClientRect().bottom, priceBottom: $('pricePanel').getBoundingClientRect().bottom, dockTop: $('dockWrap').getBoundingClientRect().top, hidden: $('sheet').hidden }; })()`);
      console.log('feed sales:', fSales.texts);
      assert(fSales.hidden === true, 'sheet closed before feed check');
      assert(fSales.texts.length === 3 && fSales.texts.every(t => t.startsWith('SOLD')), 'feed shows last 3 sales: ' + JSON.stringify(fSales.texts));
      assert(fSales.scrollH <= fSales.clientH + 1 && fSales.heights.every(h => h <= 18), '3 feed lines fit in the middle space: ' + JSON.stringify(fSales));
      assert(fSales.top >= fSales.priceBottom && fSales.bottom <= fSales.dockTop, 'feed uses the middle space between price card and dock');
      await A.shot('320-feed-sales.png');

      // chats from three different clients (one message each avoids the per-socket 700ms throttle)
      Bsock.s.emit('chat', 'Ready when you are');
      await A.until("[...document.querySelectorAll('#feedLines .feedLine')].some(x => x.textContent.includes('Cap B Ready when you are'))", 'B chat in feed');
      await V.evaluate("$('msg').value='Watching closely'; $('chatForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); true");
      await A.until("[...document.querySelectorAll('#feedLines .feedLine')].some(x => x.textContent.includes('Watcher Watching closely'))", 'spectator chat in feed');
      await A.evaluate("$('msg').value='Let us go'; $('chatForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); true");
      await A.until("[...document.querySelectorAll('#feedLines .feedLine')].some(x => x.textContent.includes('Cap A Let us go'))", 'A chat in feed');
      const fChat = await A.evaluate(`(() => { const f = $('activityFeed'), fl = $('feedLines'); const lines = [...fl.querySelectorAll('.feedLine')]; return { texts: lines.map(x => x.textContent), heights: lines.map(x => x.offsetHeight), scrollH: fl.scrollHeight, clientH: fl.clientHeight, top: f.getBoundingClientRect().top, bottom: f.getBoundingClientRect().bottom, priceBottom: $('pricePanel').getBoundingClientRect().bottom, dockTop: $('dockWrap').getBoundingClientRect().top }; })()`);
      console.log('feed chat:', fChat.texts);
      assert(fChat.texts.length === 3 && fChat.texts[0] === 'Cap B Ready when you are' && fChat.texts[1] === 'Watcher Watching closely' && fChat.texts[2] === 'Cap A Let us go', 'feed keeps only the last 3 chat/sale items in order: ' + JSON.stringify(fChat.texts));
      assert(fChat.heights.every(h => h <= 18) && fChat.scrollH <= fChat.clientH + 1, '3 chat lines fit in the middle space');
      assert(fChat.top >= fChat.priceBottom && fChat.bottom <= fChat.dockTop, 'feed remains between price card and dock');
      await A.shot('320-feed-chat.png');

      // tap the feed -> Chat sheet opens
      await A.evaluate("$('activityFeed').click(); true");
      await A.until("$('sheet').hidden === false && $('paneChat').classList.contains('active') && document.querySelector('.tab[data-pane=\"chat\"]').getAttribute('aria-selected') === 'true'", 'feed tap opens Chat');
      const g = await geometry(A);
      assert(g.sheet.top >= g.pricePanel.bottom - 0.5 && g.sheet.bottom <= g.dock.top + 0.5 && g.sheet.bottom <= g.bidBtn.top + 0.5, 'Chat sheet from feed stays below the price card and above the Bid bar');
      assert(g.hits.price && g.hits.lead && g.hits.clock && g.hits.bidBtn, 'price card + Bid visible after tapping feed');
      const logTexts = await A.evaluate("[...document.querySelectorAll('#log .logLine')].map(x => x.textContent)");
      assert(logTexts.some(t => t.includes('Let us go')) && logTexts.some(t => t.includes('Ready when you are')) && logTexts.some(t => t.includes('Watching closely')), 'Chat log shows the sent messages');
      assert(g.msg && g.msg.top >= g.sheet.top && g.msg.bottom <= g.sheet.bottom + 0.5 && g.msg.h >= 44, 'chat input visible inside the sheet after tapping feed');
      await A.shot('320-chat-from-feed.png');
      // tapping the active Chat tab closes it again
      await A.evaluate("document.querySelector('.tab[data-pane=\"chat\"]').click(); true");
      await A.until("$('sheet').hidden === true", 'chat sheet closes via active tab');
      console.log('ok: feed shows last 3 chats/sales in the middle space; tap opens Chat; active tab closes it');

      // resume the auction from the big button (3-2-1)
      await A.evaluate("$('bidBtn').click(); true");
      await A.until("typeof S !== 'undefined' && !S.paused && $('bidHint').textContent.indexOf('Paused') !== 0", 'auction resumed', 8000);
    }

    const t0 = Date.now();
    while (Date.now() - t0 < 150000) {
      const info = await A.evaluate(INFO);
      if (info) {
        if (info.phase === 'live') {
          assert(!/(?:^|\s)0 left$/.test(info.roundInfo), 'header must never show "0 left": ' + info.roundInfo);
          assert(info.statusIds.length === 0, 'no extra status message element visible: ' + JSON.stringify(info.statusIds));
        }
        if (info.phase === 'done') break;

        // green means "you are leading" only
        if (!leadShot && info.phase === 'live' && info.lead === 0 && info.hint === "You're leading") {
          await sleep(200); // let the 150ms border/box-shadow transition settle before reading computed colors
          const cur = await A.evaluate(INFO);
          if (cur.phase === 'live' && cur.lead === 0 && cur.hint === "You're leading") {
            assert(cur.t0.cls.includes('lead') && !cur.t0.cls.includes('oppLead') && cur.t0.border === GREEN && cur.t0.nameColor === GREEN, 'A leading: own team card has green highlight: ' + JSON.stringify(cur.t0));
            assert(!cur.t1.cls.includes('lead') && !cur.t1.cls.includes('oppLead') && cur.t1.border !== GREEN, 'A leading: opponent card is neutral: ' + JSON.stringify(cur.t1));
            assert(cur.leadText === 'You are leading' && cur.leadCls === 'lead good' && cur.leadColor === GREEN, 'price card leader text is green only when you lead: ' + cur.leadText + ' / ' + cur.leadCls);
            assert(cur.btnDisabled === true && cur.hintCls === 'bidHint good', 'leading disables Bid with green hint');
            await A.shot('320-leading-green.png');
            leadShot = true;
            console.log('ok: green highlight on your team card + leader text when you are leading');
          }
        }
        if (!oppLeadShot && info.phase === 'live' && info.lead === 1 && info.hint.startsWith('Opponent leading')) {
          await sleep(200); // let the border transition finish
          const cur = await A.evaluate(INFO);
          if (cur.phase === 'live' && cur.lead === 1 && cur.hint.startsWith('Opponent leading')) {
            assert(cur.t1.cls.includes('oppLead') && !cur.t1.cls.includes('lead') && cur.t1.border === RED && cur.t1.border !== GREEN, 'opponent leading: team-colour outline, not green highlight: ' + JSON.stringify(cur.t1));
            assert(!cur.t0.cls.includes('lead') && !cur.t0.cls.includes('oppLead') && cur.t0.border !== GREEN, 'opponent leading: own card has no green highlight: ' + JSON.stringify(cur.t0));
            assert(cur.leadColor === RED && cur.leadCls === 'lead bad' && cur.leadText === 'Cap B leads', 'price card leader text is red when opponent leads');
            assert(cur.btnDisabled === false && cur.hintCls === 'bidHint bad', 'opponent leading: Bid enabled with non-green hint');
            await A.shot('320-opponent-lead.png');
            oppLeadShot = true;
            console.log('ok: opponent lead uses a red outline (no green highlight anywhere)');
          }
        }

        // last player in the queue
        if (!lastShot && info.phase === 'live' && info.remaining === 0) {
          const expected = 'R' + info.round + ' · Last player';
          assert(info.roundInfo.startsWith(expected), 'header shows "Last player" when queue is empty, got ' + JSON.stringify(info.roundInfo) + ' expected ' + expected + ' (plus the time estimate)');
          await A.shot('320-last-player.png');
          lastShot = true;
          console.log('ok: header shows "' + info.roundInfo + '" when no players remain in the queue');
        }

        // foreign limit reached (8/8)
        if (!foreignShot && info.phase === 'live' && info.hint === 'Foreign limit reached (8/8)') {
          assert(info.btnDisabled === true && info.me.why === 'foreign' && info.me.foreignCount === 8 && !!info.cur.foreign, 'foreign limit blocks Bid: ' + JSON.stringify(info));
          assert(info.hintCls === 'bidHint bad' && info.t0.squad !== 'Squad full' && info.t0.max !== '—', 'foreign limit while squad is not full: ' + JSON.stringify(info.t0));
          await A.shot('320-foreign-limit.png');
          foreignShot = true;
          console.log('ok: at 8 foreigners, a foreign player shows "Foreign limit reached (8/8)" and disables Bid');
          await A.evaluate("window.__autoAllowLocals = true; true");
        }

        // squad full (15/15)
        if (!squadShot && info.phase === 'live' && info.me && info.me.squad >= 15 && info.t0.squad === 'Squad full') {
          assert(info.t0.squad === 'Squad full' && info.t0.max === '—' && info.t0.need === '15/15', '15/15 team card says "Squad full" and Max "—": ' + JSON.stringify(info.t0));
          assert(info.btnDisabled === true && info.hint === 'Squad full' && info.me.why === 'squad_full' && info.me.can === false, 'squad full disables Bid and says "Squad full": ' + JSON.stringify({ hint: info.hint, why: info.me.why, disabled: info.btnDisabled }));
          assert(info.hintCls === 'bidHint bad', 'squad full hint is red');
          const v = await V.evaluate("({tSquad0: $('tSquad0').textContent, tMax0: $('tMax0').textContent, team0: $('team0').textContent})");
          assert(v.tSquad0 === 'Squad full' && v.tMax0 === '—', 'spectator also sees "Squad full" and Max "—": ' + JSON.stringify(v));
          fullNameShown = info.cur ? info.cur.name : '';
          await A.shot('320-squad-full.png');
          await V.shot('320-squad-full-spectator.png');
          squadShot = true;
          bCap = 15;
          console.log('ok: 15/15 shows "Squad full", Max "—" and disables Bid (captain + spectator)');
        }

        // paused-state UI, sheets, feed and chat
        if (!pausedTests && leadShot && oppLeadShot && info.sold >= 3 && info.phase === 'live' && !(info.hint || '').startsWith('Paused')) {
          await doPausedTests();
          pausedTests = true;
        }
      }
      await sleep(28);
    }

    assert(lastShot, 'auction never reached the last player in the queue');
    assert(foreignShot, 'foreign limit state was never shown');
    assert(squadShot, 'squad full state was never shown');
    assert(pausedTests, 'paused UI tests did not run');
    await A.until("typeof S !== 'undefined' && S.phase === 'done' && $('viewDone').hidden === false", 'done view', 5000);
    await V.until("typeof S !== 'undefined' && S.phase === 'done' && $('viewDone').hidden === false", 'spectator done view', 5000);
    await A.until("$('soldFx').hidden === true", 'final SOLD overlay clears', 4500);
    await sleep(100);

    // --- final state invariants
    const fin = await A.evaluate('JSON.parse(JSON.stringify(S))');
    console.log('final:', fin.teams.map(t => `${t.name} squad=${t.squad.length} foreign=${t.foreignCount} spent=${10000 - t.budget}`).join(' | ') + ' | unsold=' + fin.unsold.length);
    assert(fin.phase === 'done' && fin.teams.length === 2, 'auction finished with 2 teams');
    const seen = new Set(); let total = 0;
    for (const t of fin.teams) {
      assert(t.squad.length >= 12 && t.squad.length <= 15, t.name + ' squad within 12-15: ' + t.squad.length);
      const spent = t.squad.reduce((a, p) => a + p.price, 0);
      assert(t.budget === 10000 - spent && t.budget >= 0, t.name + ' budget consistent: ' + t.budget + ' vs ' + spent);
      assert(t.squad.filter(p => p.foreign).length <= 8, t.name + ' foreign <= 8');
      for (const p of t.squad) { assert(!seen.has(p.name), 'player sold once: ' + p.name); seen.add(p.name); assert(p.price >= p.base, 'price >= base for ' + p.name); }
      total += t.squad.length;
    }
    assert(fin.teams[0].squad.length === 15 && fin.teams[0].squad.filter(p => p.foreign).length === 8, 'captain A filled 15 players with 8 foreigners: ' + JSON.stringify(fin.teams[0].squad.length));
    assert(total + fin.unsold.length === 30 && total === 30, 'all 30 players sold in the full auction: sold=' + total + ' unsold=' + fin.unsold.length);
    assert(!JSON.stringify(fin).includes('"id"'), 'no internal ids in final state');
    console.log('ok: full 30-player auction completed (both squads 15/15, foreign<=8, budget/sold invariants hold)');

    // --- done screen: dock keeps tabs, Bid bar (status + Share/Bid button) hidden
    const doneA = await A.evaluate(`(() => {
      const dock = $('dock'), tabs = [...document.querySelectorAll('.tab')];
      const r = el => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width, h: b.height }; };
      return { bidAreaHidden: $('bidArea').hidden, bidHintVis: $('bidHint').offsetParent !== null, bidBtnVis: $('bidBtn').offsetParent !== null,
        dockText: dock.innerText.replace(/\\s+/g, ' ').trim(), dockButtons: [...dock.querySelectorAll('button')].filter(b => b.offsetParent !== null).map(b => ({ text: b.textContent.replace(/\\s+/g, ' ').trim(), h: b.getBoundingClientRect().height, sel: b.getAttribute('aria-selected') })),
        tabRects: tabs.map(b => r(b)), dockH: dock.getBoundingClientRect().height, vh: innerHeight,
        doneShare: [...document.querySelectorAll('#viewDone button')].filter(b => b.offsetParent !== null).map(b => b.textContent.trim()),
        doneText: $('viewDone').textContent.replace(/\\s+/g, ' ').trim(), roundInfo: $('roundInfo').textContent,
        doneCard: r(document.querySelector('.doneCard')) };
    })()`);
    console.log('done dock:', JSON.stringify({ dockButtons: doneA.dockButtons, dockH: doneA.dockH, bidAreaHidden: doneA.bidAreaHidden, doneShare: doneA.doneShare }));
    assert(doneA.bidAreaHidden === true && doneA.bidHintVis === false && doneA.bidBtnVis === false, 'done hides the Bid bar status + button');
    assert(doneA.dockButtons.length === 3 && doneA.dockButtons.every(b => b.h >= 48) && /^Squads/.test(doneA.dockButtons[0].text) && /^Unsold/.test(doneA.dockButtons[1].text) && /^Chat/.test(doneA.dockButtons[2].text), 'done keeps the 3 tabs: ' + JSON.stringify(doneA.dockButtons));
    assert(!/share|bid/i.test(doneA.dockText), 'done dock has no Share or Bid text/status: ' + doneA.dockText);
    assert(doneA.dockButtons.every(b => b.sel === 'false'), 'no tab selected on done');
    assert(doneA.doneShare.includes('Share full summary') && doneA.roundInfo === 'Auction done', 'done screen has its own Share button and "Auction done": ' + JSON.stringify(doneA.doneShare));
    const doneV = await V.evaluate("({bidAreaHidden:$('bidArea').hidden, dockText:$('dock').innerText.replace(/\\s+/g,' ').trim(), tabs:[...document.querySelectorAll('.tab')].length, newHidden:$('newAuctionBtn').hidden, shareVis:[...document.querySelectorAll('#viewDone button')].filter(b=>b.offsetParent!==null).map(b=>b.textContent.trim())})");
    assert(doneV.bidAreaHidden === true && doneV.tabs === 3 && !/share|bid/i.test(doneV.dockText) && doneV.newHidden === true && doneV.shareVis.includes('Share full summary'), 'spectator done: tabs kept, Bid bar hidden, no New auction: ' + JSON.stringify(doneV));
    await A.shot('320-done.png');
    await V.shot('320-done-spectator.png');
    console.log('ok: done screen hides the Bid bar Share button + status, keeps the tabs (captain + spectator)');

    // tabs still work on done (Squads lists team share buttons), active tab closes
    await A.evaluate("document.querySelector('.tab[data-pane=\"squads\"]').click(); true");
    await A.until("$('sheet').hidden === false && $('paneSquads').classList.contains('active')", 'squads sheet on done');
    const dg = await geometry(A);
    assert(dg.sheet.bottom <= dg.dock.top + 0.5 && dg.sheet.top >= 40 && dg.tabs.every(t => t.r.bottom <= 610.5), 'done sheet above tabs, tabs visible');
    assert((await A.evaluate("document.querySelectorAll('#teams .shareBtn').length")) === 2, 'done Squads sheet has share buttons for both teams');
    await A.shot('320-done-squads.png');
    await A.evaluate("document.querySelector('.tab[data-pane=\"squads\"]').click(); true");
    await A.until("$('sheet').hidden === true", 'done squads sheet toggles closed');

    // --- second short auction: forces the pick phase and checks its 320x610 UI
    await A.evaluate("$('newAuctionBtn').click(); true");
    await A.until("typeof S !== 'undefined' && S.phase === 'lobby' && $('viewLobby').hidden === false && $('dockWrap').hidden === true && seat === -1", 'reset to lobby');
    await V.until("typeof S !== 'undefined' && S.phase === 'lobby' && $('viewLobby').hidden === false", 'spectator reset to lobby');
    await A.evaluate("window.__autoAllowLocals = false; window.__autoPick = false; true");
    bCap = 12; bLastKey = '';
    for (const p of (await api('GET', '/api/admin/players')).data.players) assert((await api('DELETE', '/api/admin/players?name=' + encodeURIComponent(p.name))).status === 200, 'clear ' + p.name);
    for (let i = 1; i <= 14; i++) {
      const r = await api('POST', '/api/admin/players', { name: 'Pick ' + String(i).padStart(2, '0'), role: ROLES[i % 5], base: 100, foreign: 0 });
      assert(r.status === 200, 'add pick player ' + i);
    }
    await A.until("$('lobbyActions').querySelector('button') !== null", 'A can captain again');
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("!$('idForm').hidden", 'identity form again');
    await A.evaluate("$('idForm').requestSubmit(); true");
    await A.until("seat === 0 && S.teams.length === 1", 'A captain again');
    await sleep(150);
    Bsock.s.emit('captain');
    await A.until("typeof S !== 'undefined' && S.phase === 'live' && S.teams.length === 2 && seat === 0", 'second auction live');
    await V.until("typeof S !== 'undefined' && S.phase === 'live' && S.teams.length === 2", 'spectator second auction live');

    await A.until("typeof S !== 'undefined' && S.phase === 'pick' && $('viewPick').hidden === false", 'pick phase', 60000);
    await V.until("typeof S !== 'undefined' && S.phase === 'pick' && $('viewPick').hidden === false", 'spectator pick phase', 5000);
    await sleep(100);
    const pickA = await A.evaluate(`(() => {
      const r = el => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width, h: b.height }; };
      return { phase: S.phase, viewPickHidden: $('viewPick').hidden, viewLiveHidden: $('viewLive').hidden, viewDoneHidden: $('viewDone').hidden,
        info: $('pickInfo').textContent, pickBtns: [...document.querySelectorAll('.pickBtn')].map(b => ({ text: b.textContent, disabled: b.disabled, ...r(b) })),
        hint: $('bidHint').textContent, bidDisabled: $('bidBtn').disabled, bidHidden: $('bidBtn').hidden, bidAreaHidden: $('bidArea').hidden, hintR: r($('bidHint')), bidR: r($('bidBtn')),
        pickListR: r($('pickList')), pickCancelHidden: $('pickCancel').hidden,
        statusIds: [...document.querySelectorAll('#app [id]')].filter(el => /status/i.test(el.id) && el.offsetParent !== null).map(el => el.id),
        docH: document.documentElement.scrollHeight, docW: document.documentElement.scrollWidth, vw: innerWidth, vh: innerHeight, unsold: S.unsold.length, meSquad: S.teams[0].squad.length };
    })()`);
    assert(pickA.phase === 'pick' && pickA.viewPickHidden === false && pickA.viewLiveHidden === true && pickA.viewDoneHidden === true && pickA.unsold === 2 && pickA.meSquad === 0, 'pick view visible: ' + JSON.stringify(pickA));
    assert(pickA.pickBtns.length === 2 && pickA.pickBtns.every(b => !b.disabled && b.h >= 48 && b.left >= -0.5 && b.right <= 320.5 && b.top >= pickA.pickListR.top - 0.5 && b.bottom <= pickA.pickListR.bottom + 0.5), 'two tappable unsold pick buttons: ' + JSON.stringify(pickA.pickBtns));
    assert(pickA.info === 'You need 12 more players — tap one at base price.' && pickA.pickCancelHidden === true && pickA.statusIds.length === 0, 'pick info + no extra status: ' + JSON.stringify({ info: pickA.info, statusIds: pickA.statusIds }));
    assert(/Tap a player|auto-pick in \d+s/.test(pickA.hint) && pickA.bidHidden === true && pickA.bidAreaHidden === false && pickA.hintR.top >= pickA.pickListR.bottom - 1 && pickA.hintR.bottom <= 610, 'pick dock shows the pick hint below the list with BID hidden: ' + JSON.stringify({ hint: pickA.hint, bidHidden: pickA.bidHidden, hintR: pickA.hintR, listR: pickA.pickListR }));
    assert(pickA.docH <= 610 && pickA.docW <= 320 && pickA.docH === pickA.vh, 'pick view fits one 320x610 screen without scroll: ' + JSON.stringify({ docH: pickA.docH, docW: pickA.docW }));
    const pickV = await V.evaluate("({phase:S.phase, viewPickHidden:$('viewPick').hidden, info:$('pickInfo').textContent, btns:document.querySelectorAll('.pickBtn').length, hint:$('bidHint').textContent, bidDisabled:$('bidBtn').disabled, bidAreaHidden:$('bidArea').hidden, viewDoneHidden:$('viewDone').hidden})");
    assert(pickV.phase === 'pick' && !pickV.viewPickHidden && pickV.btns === 0 && pickV.info === 'Captains are filling their squads.' && /Pick|Waiting|auto-pick/.test(pickV.hint) && pickV.bidDisabled === true && pickV.bidAreaHidden === false && pickV.viewDoneHidden === true, 'spectator pick view: ' + JSON.stringify(pickV));
    await A.shot('320-pick.png');
    // tabs/sheets during pick still stay above the dock and never cover Bid
    await A.evaluate("document.querySelector('.tab[data-pane=\"squads\"]').click(); true");
    await A.until("$('sheet').hidden === false && $('paneSquads').classList.contains('active')", 'pick squads sheet');
    const pg = await geometry(A);
    assert(pg.sheet.bottom <= pg.dock.top + 0.5 && pg.sheet.top >= 56 && pg.tabs.every(t => t.r.bottom <= 610.5) && pg.bidBtn.bottom <= 610.5, 'pick sheet above dock, tabs and Bid bar visible: ' + JSON.stringify({ sheet: pg.sheet, dock: pg.dock, bid: pg.bidBtn }));
    await A.evaluate("document.querySelector('.tab[data-pane=\"squads\"]').click(); true");
    await A.until("$('sheet').hidden === true", 'pick sheet toggles closed');
    // tap the first unsold player, check the list re-renders, then tap the last one
    await A.evaluate("document.querySelector('.pickBtn:not(:disabled)').click(); true");
    await A.until("S.phase === 'pick' && S.teams[0].squad.length === 1 && S.unsold.length === 1 && document.querySelectorAll('.pickBtn:not(:disabled)').length === 1", 'first pick via UI');
    const afterPick1 = await A.evaluate("({info:$('pickInfo').textContent, btns:[...document.querySelectorAll('.pickBtn')].map(b=>({text:b.textContent,disabled:b.disabled})), viewDoneHidden:$('viewDone').hidden, hint:$('bidHint').textContent})");
    assert(afterPick1.viewDoneHidden === true && afterPick1.btns.length === 1 && afterPick1.btns[0].disabled === false && /Tap a player|Waiting for|auto-pick/.test(afterPick1.hint) && afterPick1.info.includes('11 more players'), 'pick stays open until minimum reached or unsold empty: ' + JSON.stringify(afterPick1));
    await A.evaluate("document.querySelector('.pickBtn:not(:disabled)').click(); true");
    await A.until("typeof S !== 'undefined' && S.phase === 'done' && $('viewDone').hidden === false", 'done after picks', 5000);
    await V.until("typeof S !== 'undefined' && S.phase === 'done' && $('viewDone').hidden === false", 'spectator done after picks', 5000);
    await sleep(150);
    const pickEnd = await A.evaluate("({phase:S.phase, a:S.teams[0].squad.length, b:S.teams[1].squad.length, unsold:S.unsold.length, doneText:$('doneText').textContent, bidAreaHidden:$('bidArea').hidden, hintVis:$('bidHint').offsetParent !== null, viewPickHidden:$('viewPick').hidden, tabs:[...document.querySelectorAll('.tab')].length, roundInfo:$('roundInfo').textContent})");
    assert(pickEnd.phase === 'done' && pickEnd.a === 2 && pickEnd.b === 12 && pickEnd.unsold === 0 && pickEnd.doneText === 'Cap A 2 · Cap B 12 · 0 unsold' && pickEnd.bidAreaHidden === true && pickEnd.hintVis === false && pickEnd.viewPickHidden === true && pickEnd.tabs === 3 && pickEnd.roundInfo === 'Auction done', 'pick phase ends on done with Bid bar hidden: ' + JSON.stringify(pickEnd));
    await A.shot('320-pick-done.png');
    console.log('ok: pick phase UI at 320x610 (captain picks unsold at base, spectator watches, sheets and done work)');

    assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    console.log('UI320 OK');
  } finally {
    try { clearInterval(bTimer); } catch {}
    try { if (Bsock && Bsock.s) Bsock.s.close(); } catch {}
    try { if (A) await A.close(); } catch {}
    try { if (V) await V.close(); } catch {}
    try { srv.kill(); } catch {}
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
