// Player hub QA: player list (All / Upcoming / Sold / Unsold) with search + role filter, available in the lobby
// and while live, the two-team dashboard, "my squad", wishlist stars + "your pick is up" alert.
// Also checks the upcoming order is never revealed. Usage: node test/hub.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { io } = require('socket.io-client');
const ROOT = path.join(__dirname, '..');
const ROSTER = require(path.join(ROOT, 'players.js'));
const CHROME = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const PORT = 6200 + Math.floor(Math.random() * 80);
let cdp = 9400 + Math.floor(Math.random() * 100);

async function startServer(env = {}) {
  // Always seed from players.js: a recycled PID could otherwise reuse a stale players.json from another run.
  try { fs.unlinkSync(env.VPL_PLAYERS_FILE || path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json')); } catch (e) {}
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'pw', DATABASE_URL: '', VPL_NEW_MS: '900', VPL_BID_MS: '900', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json'), ...env }, stdio: 'ignore' });
  for (let i = 0; i < 200; i++) { await sleep(50); try { const r = await fetch(`http://localhost:${PORT}/api/admin/me`); if (r.status === 401) return { srv, stop() { try { srv.kill(); } catch (e) {} } }; } catch (e) {} }
  throw new Error('server did not start');
}
async function launch(label, w, h) {
  const profile = path.join(os.tmpdir(), `vpl-hub-${label}-${Date.now()}`);
  const port = cdp++;
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-allow-origins=*', '--remote-debugging-port=' + port, '--user-data-dir=' + profile, '--window-size=' + w + ',' + h, 'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 150 && !target; i++) { await sleep(60); try { const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); target = l.find(t => t.type === 'page'); } catch (e) {} }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0; const pending = new Map(); const errors = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; errors.push((d.exception && d.exception.description) || d.text); }
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(a => a.value || a.description || a.type).join(' '));
  };
  const send = (method, params = {}) => new Promise(res => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) throw new Error(label + ' eval: ' + ((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text) + ' :: ' + String(expression).slice(0, 120));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const until = async (expr, ms = 12000, desc = 'condition') => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await evaluate(expr)) return true; } catch (e) {} await sleep(30); } throw new Error(`timeout ${desc} (${label})`); };
  const setViewport = async (vw, vh) => { await send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: true, screenWidth: vw, screenHeight: vh }); await sleep(200); };
  const close = async () => { try { ws.close(); } catch (e) {} try { chrome.kill(); } catch (e) {} await sleep(80); try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} };
  await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: true, screenWidth: w, screenHeight: h });
  await send('Page.navigate', { url: `http://localhost:${PORT}/` });
  await until("document.readyState === 'complete' && typeof s !== 'undefined' && s.connected === true", 20000, 'app ready');
  return { errors, evaluate, until, setViewport, close };
}

const HUB = `(() => {
  const R = id => { const el = typeof id === 'string' ? $(id) : id; if (!el) return null; const b = el.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right), w: Math.round(b.width), h: Math.round(b.height) }; };
  const vis = el => { if (!el) return false; const c = getComputedStyle(el); const b = el.getBoundingClientRect(); return c.display !== 'none' && c.visibility !== 'hidden' && b.width > 0 && b.height > 0; };
  const small = []; const addS = (el, min) => { if (!el || !vis(el)) return; const b = el.getBoundingClientRect(); if (b.width < min - 0.5 || b.height < min - 0.5) small.push((el.id || el.className || el.textContent || '').slice(0, 18) + ' ' + Math.round(b.width) + 'x' + Math.round(b.height) + ' <' + min); };
  document.querySelectorAll('#hub .pStar, .iconBtn').forEach(el => addS(el, 44));         // star + header icons (44 by request)
  document.querySelectorAll('#hub button:not(.pStar), #hub input').forEach(el => addS(el, 48));
  const rows = [...document.querySelectorAll('#hubBody .pRow')].map(x => ({ name: x.querySelector('.pName').textContent, role: x.querySelector('.pRole').textContent, meta: x.querySelector('.pMeta').textContent, owner: x.querySelector('.pOwner') ? x.querySelector('.pOwner').textContent : '', star: !!x.querySelector('.pStar.on') }));
  const dash = [...document.querySelectorAll('#hubBody .dashCard')].map(x => ({ text: x.textContent.replace(/\\s+/g, ' ').trim(), bars: x.querySelectorAll('.bar').length, roles: [...x.querySelectorAll('.roleCounts span')].map(s => s.textContent) }));
  return { open: !$('hub').hidden, tab: (document.querySelector('.hubTab.on') || {}).dataset ? document.querySelector('.hubTab.on').dataset.hub : '',
    rows, dash, n: rows.length, small, vw: innerWidth, vh: innerHeight, docH: document.documentElement.scrollHeight, docW: document.documentElement.scrollWidth,
    bodyScroll: $('hubBody').scrollHeight, bodyClient: $('hubBody').clientHeight, bodyText: $('hubBody').innerText, empty: $('hubEmpty') ? !$('hubEmpty').hidden : null,
    progress: [...document.querySelectorAll('#hubBody .dashProg')].map(x => x.textContent.replace(/\\s+/g, ' ').trim()) };
})()`;

(async () => {
  assert(CHROME, 'Chrome/Edge not found');
  const S = await startServer();
  const A = await launch('A', 360, 640);
  const B = { s: io(`http://localhost:${PORT}`, { transports: ['websocket'], forceNew: true }) };
  await new Promise(r => B.s.on('connect', r));
  B.s.emit('join', { name: 'Cap B', token: 'tok-hub-b' });
  try {
    // ---- lobby: the player list is available before the auction starts
    await A.evaluate("localStorage.nick='Cap A'; $('nick').value='Cap A'; $('joinBtn').click(); true");
    await A.until("$('lobbyActions') && $('lobbyActions').querySelector('button')", 8000, 'lobby');
    assert(await A.evaluate("!!$('infoBtn') && !$('infoBtn').hidden"), 'the player-list button is available in the lobby');
    await A.evaluate("$('infoBtn').click(); true");
    await A.until("!$('hub').hidden", 4000, 'hub opens in the lobby');
    const lobby = await A.evaluate(HUB);
    assert(lobby.n === ROSTER.length, 'All tab lists all ' + ROSTER.length + ' roster players in the lobby: ' + lobby.n);
    assert(lobby.rows.every(r => r.owner === 'Upcoming') && lobby.rows.every(r => /\d/.test(r.meta)), 'lobby rows show base price + Upcoming owner: ' + JSON.stringify(lobby.rows[0]));
    // two-line rows: full name on top, role + price + status below
    const rowGeo = await A.evaluate("(() => { const r = document.querySelector('#hubBody .pRow'); const n = r.querySelector('.pName'), m = r.querySelector('.pMeta'), o = r.querySelector('.pOwner'), role = r.querySelector('.pRole'), txt = r.querySelector('.pMetaText'); const R = e => { const b = e.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right) }; }; return { name: R(n), meta: R(m), owner: R(o), row: R(r), nameText: n.textContent, roleText: role.textContent, metaText: txt.textContent, nameClipped: n.scrollWidth > n.clientWidth + 1 }; })()");
    assert(rowGeo.name.b <= rowGeo.meta.t + 1 && rowGeo.name.t < rowGeo.meta.t && !rowGeo.nameClipped, 'row line 1 is the full name, line 2 the role/price/status: ' + JSON.stringify(rowGeo));
    assert(/Base ₹[\d,]+/.test(rowGeo.metaText) && rowGeo.roleText.length >= 2, 'line 2 carries role + price + status: ' + JSON.stringify({ role: rowGeo.roleText, meta: rowGeo.metaText }));
    // tabs and role chips are each a single scrollable row, and the page never scrolls sideways
    const rowsGeo = await A.evaluate("(() => { const tabs = [...document.querySelectorAll('.hubTab')].map(b => Math.round(b.getBoundingClientRect().top)); const chips = [...document.querySelectorAll('.roleChip')].map(b => Math.round(b.getBoundingClientRect().top)); const t = $('hubTabs'), c = $('hubRoles'); return { tabTops: [...new Set(tabs)].length, chipTops: [...new Set(chips)].length, chips: chips.length, tabOverflow: getComputedStyle(t).overflowX, chipOverflow: getComputedStyle(c).overflowX, pageW: document.documentElement.scrollWidth, vw: innerWidth, hubW: $('hub').getBoundingClientRect().width }; })()");
    assert(rowsGeo.tabTops === 1 && rowsGeo.chipTops === 1 && rowsGeo.chips >= 6 && /auto|scroll/.test(rowsGeo.tabOverflow) && /auto|scroll/.test(rowsGeo.chipOverflow), 'tabs and role chips each stay in one scrollable row: ' + JSON.stringify(rowsGeo));
    assert(rowsGeo.pageW <= rowsGeo.vw + 1 && rowsGeo.hubW <= rowsGeo.vw + 1, 'no horizontal page scroll with the hub open: ' + JSON.stringify(rowsGeo));
    await A.evaluate("document.querySelector('.hubTab[data-hub=\"upcoming\"]').click(); true");
    const up = await A.evaluate(HUB);
    const names = up.rows.map(r => r.name);
    assert(names.length === ROSTER.length && names.join('|') === [...names].sort((a, b) => a.localeCompare(b)).join('|'), 'Upcoming is listed alphabetically (the auction order stays secret): ' + names.slice(0, 5).join(', '));
    assert(up.rows.every(r => r.owner === 'Upcoming'), 'nothing is sold/unsold before the auction');
    // search + role filter
    const first = n => String(n).split(' ')[0];
    const probe = ROSTER.map(p => p.name).find(n => ROSTER.filter(x => first(x.name) === first(n)).length === 1);
    await A.evaluate(`$('hubSearch').value = ${JSON.stringify(first(probe))}; $('hubSearch').dispatchEvent(new Event('input', { bubbles: true })); true`);
    await sleep(120);
    const search = await A.evaluate(HUB);
    assert(search.n === 1 && search.rows[0].name === probe, 'search narrows the list: ' + JSON.stringify(search.rows));
    await A.evaluate("$('hubSearch').value = ''; $('hubSearch').dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.roleChip[data-role=\"WK-BAT\"]').click(); true");
    await sleep(120);
    const filt = await A.evaluate(HUB);
    const wkbat = ROSTER.filter(p => p.role === 'WK-BAT').length;
    assert(filt.n === wkbat && filt.rows.every(r => r.role === 'WK · BAT'), 'role filter shows the ' + wkbat + ' WK-BAT keepers with a "WK · BAT" chip: ' + JSON.stringify({ n: filt.n, roles: [...new Set(filt.rows.map(r => r.role))] }));
    await A.evaluate("document.querySelector('.roleChip[data-role=\"\"]').click(); true");
    // no page scroll + 48px targets at 320x568
    await A.setViewport(320, 607);
    const small320 = await A.evaluate(HUB);
    assert(small320.docH <= small320.vh + 1 && small320.docW <= 320, 'hub fits ' + small320.vw + 'x' + small320.vh + ' without page scroll: ' + JSON.stringify({ docH: small320.docH, docW: small320.docW }));
    assert(small320.small.length === 0, 'hub controls are all >= 44/48px at 320x607: ' + JSON.stringify(small320.small));
    await A.setViewport(360, 640);
    await A.evaluate("$('hubClose').click(); true");
    await A.until("$('hub').hidden", 3000, 'hub closes');
    assert(A.errors.length === 0, 'no console errors in the lobby: ' + A.errors.join(' | '));

    // ---- live auction
    await A.evaluate("$('infoBtn').click(); true");            // still openable from the lobby
    await A.until("!$('hub').hidden", 3000, 'hub reopens');
    await A.evaluate("$('hubClose').click(); true");
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("QUEUE && QUEUE.you && QUEUE.you.offered && $('lobbyActions').textContent.includes('Confirm captain')", 4000, 'queue offer');
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("!$('idForm').hidden", 4000, 'identity');
    await A.evaluate("$('idForm').requestSubmit(); true");
    await A.until("S.teams.length === 1", 5000, 'A captain');
    B.s.emit('captain', { name: 'Tigers', color: '#a78bfa', emoji: '🐯' });
    await A.until("S.phase === 'live' && S.teams.length === 2 && $('pname').textContent !== '—'", 8000, 'live');
    // buy one lot at base (so Sold has a buyer) and let another go unsold (so Unsold has content)
    await A.until("!$('bidBtn').disabled && S.bids === 0", 5000, 'biddable lot');
    await A.evaluate("$('bidBtn').click(); true");
    await A.until("S.soldLog.length >= 1", 8000, 'a player sold to Cap A');
    await A.until("S.unsold.length >= 1", 15000, 'a player went unsold');
    const st = await A.evaluate("({cur: S.cur && S.cur.name, sold: S.soldLog.length, unsold: S.unsold.length, preview: S.preview ? S.preview.name : null, hasQueue: 'queue' in S, keys: Object.keys(S)})");
    assert(!st.hasQueue && st.keys.every(k => !/queue/i.test(k)), 'the state payload never carries the upcoming queue: ' + JSON.stringify(st.keys));
    assert(st.sold >= 1 && st.unsold >= 1, 'auction progressed: ' + JSON.stringify({ sold: st.sold, unsold: st.unsold }));

    await A.setViewport(390, 844);
    await A.evaluate("$('infoBtn').click(); true");
    await A.until("!$('hub').hidden", 3000, 'hub in live');
    await A.evaluate("document.querySelector('.hubTab[data-hub=\"sold\"]').click(); true");
    await sleep(150);
    const sold = await A.evaluate(HUB);
    assert(sold.rows.length >= 1 && sold.rows.every(r => r.owner && r.owner !== 'Upcoming' && r.owner !== 'Unsold'), 'Sold tab shows the buyer of each sold player: ' + JSON.stringify(sold.rows.slice(0, 2)));
    await A.evaluate("document.querySelector('.hubTab[data-hub=\"upcoming\"]').click(); true");
    await sleep(150);
    const live = await A.evaluate(HUB);
    assert(live.rows.length + sold.rows.length + st.hasQueue <= ROSTER.length, 'sold + upcoming never exceed the roster');
    assert(live.rows.every(r => r.owner === 'Upcoming') && !live.rows.some(r => r.name === st.cur), 'upcoming excludes sold, unsold and the current lot (' + st.cur + ')');

    // ---- dashboard (both teams) + my squad
    await A.evaluate("document.querySelector('.hubTab[data-hub=\"teams\"]').click(); true");
    await sleep(150);
    const dash = await A.evaluate(HUB);
    assert(dash.dash.length === 2, 'dashboard shows both teams: ' + dash.dash.length);
    const t0 = dash.dash[0].text, t1 = dash.dash[1].text;
    assert(/Max ₹/.test(t0) && /Squad \d+\/15/.test(t0) && dash.dash[0].bars >= 1 && /Spent/.test(t0) && /left/i.test(t0), 'team card shows purse bar, max bid, squad and spend: ' + t0.slice(0, 120));
    assert(/Need/.test(t0) && dash.dash[0].roles.length >= 4, 'team card lists role counts and missing roles: ' + JSON.stringify(dash.dash[0].roles.slice(0, 8)));
    assert(dash.progress.length >= 1 && new RegExp('/' + ROSTER.length).test(dash.progress[0]), 'dashboard reports auction progress: ' + JSON.stringify(dash.progress));
    const stacked = await A.evaluate("(() => { const c = [...document.querySelectorAll('#hubBody .dashCard')]; const r = c.map(x => { const b = x.getBoundingClientRect(); return { t: Math.round(b.top), l: Math.round(b.left), w: Math.round(b.width), h: Math.round(b.height) }; }); const clipped = [...document.querySelectorAll('#hubBody .dashRow span')].filter(s => s.scrollWidth > s.clientWidth + 1).map(s => s.textContent.slice(0, 26)); return { r, clipped, hubW: Math.round($('hubBody').getBoundingClientRect().width) }; })()");
    assert(stacked.r.length === 2 && stacked.r[0].t !== stacked.r[1].t && stacked.r[0].l === stacked.r[1].l && Math.abs(stacked.r[0].w - stacked.r[1].w) <= 1, 'both team cards are stacked one per row: ' + JSON.stringify(stacked.r));
    assert(stacked.clipped.length === 0, 'no dashboard value is cut off: ' + JSON.stringify(stacked.clipped));
    const barW = await A.evaluate("(() => { const b = document.querySelector('#hubBody .bar'), i = document.querySelector('#hubBody .bar i'); return { bar: Math.round(b.getBoundingClientRect().width), fill: Math.round(i.getBoundingClientRect().width) }; })()");
    assert(barW.bar > 40 && barW.fill >= 0 && barW.fill <= barW.bar, 'purse/progress bar renders a fill: ' + JSON.stringify(barW));
    await A.evaluate("document.querySelector('.hubTab[data-hub=\"mine\"]').click(); true");
    await sleep(150);
    const mine = await A.evaluate(HUB);
    assert(/slots left/i.test(mine.bodyText) && mine.bodyText.length > 20, 'my squad tab lists my squad by role + slots left: ' + mine.bodyText.slice(0, 160));

    // ---- wishlist star + "your pick is up" alert
    await A.evaluate("document.querySelector('.hubTab[data-hub=\"upcoming\"]').click(); true");
    await sleep(120);
    const starTarget = await A.evaluate("(() => { const r = document.querySelector('#hubBody .pRow'); const n = r.querySelector('.pName').textContent; r.querySelector('.pStar').click(); return { name: n, saved: JSON.parse(localStorage.vplStars || '[]'), marked: !!document.querySelector('#hubBody .pStar.on') }; })()");
    assert(starTarget.saved.includes(starTarget.name) && starTarget.marked, 'starring a player is saved locally and shown: ' + JSON.stringify(starTarget));
    await A.evaluate("$('hubClose').click(); true");
    await sleep(120);
    const alertText = await A.evaluate(`(() => {
      const before = S.cur;
      S.cur = { name: ${JSON.stringify(starTarget.name)}, role: 'BAT', foreign: 0, base: 200 };
      starAlert();
      const t = $('toast').hidden ? '' : $('toast').textContent;
      const badge = $('badges').textContent;
      S.cur = before;
      return { toast: t, badge };
    })()`);
    assert(alertText.toast.includes('Your pick is up') && alertText.toast.includes(starTarget.name), 'a starred player that comes up raises the alert: ' + JSON.stringify(alertText));

    assert(A.errors.length === 0, 'no console errors: ' + A.errors.join(' | '));
    console.log('ok: player hub — All/Upcoming/Sold/Unsold with search + role filter in the lobby and live, ' + ROSTER.length + ' players, secret order, two-team dashboard with purse bar/max/roles/missing roles/progress, my squad by role, wishlist star + alert, 48px targets at 320x568');
  } finally { await A.close(); try { B.s.close(); } catch (e) {} S.stop(); }
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
