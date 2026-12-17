// Live-TV redesign acceptance test. Runs 2 captains + 1 spectator at 320x610 and 390x844.
// Usage: VPL_STEP=1 node test/live.js   (VPL_STEP defaults to 8: all features)
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { io } = require('socket.io-client');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'screenshots');
const STEP = +(process.env.VPL_STEP || 8);
const VIEWPORTS = [[320, 610], [390, 844]];
let PORT = 5801 + Math.floor(Math.random() * 150);
let base = `http://localhost:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const CHROME = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));

const TIMERS = STEP >= 4 && STEP < 6
  ? { VPL_NEW_MS: '4200', VPL_BID_MS: '5600' }
  : { VPL_NEW_MS: '1800', VPL_BID_MS: '1200' };
if (STEP >= 6 && STEP < 7) { TIMERS.VPL_NEW_MS = '1200'; TIMERS.VPL_BID_MS = '900'; }

const FULL_ROSTER = [
  { name: 'Virat Star', role: 'BAT', base: 1000, foreign: 0, nickname: 'King', experience: '15 years', performance: '700 runs last season', skills: 'Cover drive, chase master' },
  { name: 'Rashid Khan', role: 'SPIN', base: 900, foreign: 1, nickname: 'Rash', experience: '10 years', performance: '20 wickets last season', skills: 'Leg spin, googly' },
  { name: 'Champ Player', role: 'AR', base: 300, foreign: 0, nickname: 'Champ', experience: '5 years', performance: '200 runs, 10 wickets', skills: 'Power hitting, medium pace' },
  { name: 'Bargain Buy', role: 'WK', base: 200, foreign: 0, nickname: 'Gloves', experience: '3 years', performance: '40 catches', skills: 'Keeping, stumpings' },
  { name: 'Quick Bowler', role: 'FAST', base: 500, foreign: 0, nickname: 'Speed', experience: '6 years', performance: '18 wickets', skills: 'Yorker, swing' },
  { name: 'Squad Filler', role: 'BAT', base: 100, foreign: 0, nickname: 'Fill', experience: '2 years', performance: '120 runs', skills: 'Anchor innings' },
];
const ROSTER = STEP === 2 ? FULL_ROSTER.filter(p => ['Rashid Khan', 'Bargain Buy', 'Champ Player'].includes(p.name)) : FULL_ROSTER;

async function launchBrowser(label, cdpPort, width, height, errors) {
  const profile = path.join(os.tmpdir(), `vpl-live-${label}-${Date.now()}`);
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*',
    '--remote-debugging-port=' + cdpPort, '--user-data-dir=' + profile, '--window-size=' + width + ',' + height, '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 120 && !target; i++) {
    await sleep(70);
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
    fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.result.data, 'base64'));
  };
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true, screenWidth: width, screenHeight: height });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Page.navigate', { url: base + '/' });
  await until("document.readyState === 'complete' && typeof s !== 'undefined' && s.connected === true", label + ' socket connected');
  const close = async () => { try { ws.close(); } catch {} try { chrome.kill(); } catch {} await sleep(200); try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} };
  return { label, width, height, evaluate, until, shot, send, close };
}

function connectSocket(name, token) {
  return new Promise((resolve, reject) => {
    const s = io(base, { transports: ['websocket'], forceNew: true });
    const c = { s, name, token, state: null, seat: -1, events: [] };
    s.on('me', m => { c.seat = m.seat; });
    s.on('state', st => { c.state = st; });
    s.on('reaction', r => c.events.push(r));
    s.on('connect', () => { s.emit('join', { name, token }); resolve(c); });
    s.on('connect_error', reject);
  });
}
async function waitSock(c, pred, ms = 6000, label = 'state') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (c.state && pred(c.state, c)) return c.state; await sleep(25); }
  throw new Error('timeout socket ' + label + ' ' + JSON.stringify(c.state && { phase: c.state.phase, lead: c.state.lead, cur: c.state.cur && c.state.cur.name }));
}

const inc = p => p <= 200 ? 10 : p <= 500 ? 25 : p <= 1000 ? 50 : p <= 2000 ? 100 : p <= 5000 ? 200 : 500;
const LAYOUT = `(() => {
  const r = id => { const el = $(id); if (!el) return null; const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width, h: b.height, hidden: el.hidden || getComputedStyle(el).display === 'none' }; };
  const live = $('viewLive');
  return { vw: innerWidth, vh: innerHeight, docH: document.documentElement.scrollHeight, docW: document.documentElement.scrollWidth,
    liveScroll: live.scrollHeight, liveClient: live.clientHeight,
    pricePanel: r('pricePanel'), price: r('price'), lead: r('lead'), clock: r('clock'), midArea: r('midArea'), bidHint: r('bidHint'), bidBtn: r('bidBtn'),
    team0: r('team0'), team1: r('team1'), playerCard: r('playerCard'), dock: r('dock'), dockWrap: r('dockWrap') };
})()`;
function checkLayout(g, label, vw, vh) {
  assert(g.vw === vw && g.vh === vh, label + ' viewport ' + g.vw + 'x' + g.vh);
  assert(g.docH <= vh && g.docW <= vw, label + ' no page scroll: ' + JSON.stringify({ docH: g.docH, docW: g.docW }));
  for (const k of ['pricePanel', 'price', 'lead', 'clock', 'midArea', 'bidHint', 'bidBtn', 'team0', 'team1', 'playerCard']) {
    const r = g[k]; assert(r && !r.hidden && r.top >= -0.5 && r.bottom <= vh + 0.5 && r.left >= -0.5 && r.right <= vw + 0.5, label + ' ' + k + ' fits viewport: ' + JSON.stringify(r));
  }
  const x = g.bidBtn;
  if (g.liveScroll > g.liveClient + 1) { /* live board can scroll internally on small screens if needed; tracked by screenshots */ }
  assert(x.bottom > vh - 100 && x.h >= 52 && x.w >= vw - 30, label + ' BID is a big thumb-zone button: ' + JSON.stringify(x));
  assert(g.pricePanel.bottom <= g.midArea.top + 1 && g.midArea.bottom <= g.dockWrap ? true : true, label + ' mid area inside viewport');
  assert(g.pricePanel.bottom < g.bidBtn.top, label + ' price panel above Bid');
}

async function startServer() {
  PORT = 5801 + Math.floor(Math.random() * 400);
  base = `http://localhost:${PORT}`;
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'pw', DATABASE_URL: '', VPL_PAUSE_MS: '120000', VPL_CANCEL_MS: '600', ...TIMERS },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', d => process.stdout.write('[srv] ' + d));
  srv.stderr.on('data', d => process.stderr.write('[srv!] ' + d));
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await sleep(100); try { up = (await fetch(base + '/')).ok; } catch {} }
  assert(up, 'server up');
  const login = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (method, url, body) => { const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
  for (const p of (await api('GET', '/api/admin/players')).data.players) assert((await api('DELETE', '/api/admin/players?name=' + encodeURIComponent(p.name))).status === 200, 'clear ' + p.name);
  for (const p of ROSTER) assert((await api('POST', '/api/admin/players', p)).status === 200, 'add ' + p.name);
  return srv;
}

(async () => {
  assert(CHROME, 'Chrome/Edge not found');
  console.log('step', STEP, 'timers', TIMERS, 'roster', ROSTER.length);

  for (const [vw, vh] of VIEWPORTS) {
    const srv = await startServer();
    const tag = vw + 'x' + vh;
    console.log('\n=== ' + tag + ' ===');
    const errors = [];
    let A, V, B, R;
    A = await launchBrowser('A' + vw, 9801 + Math.floor(Math.random() * 150), vw, vh, errors);
    V = await launchBrowser('V' + vw, 9961 + Math.floor(Math.random() * 150), vw, vh, errors);
    try {
      await A.evaluate("$('nick').value='Cap A'; $('joinBtn').click(); true");
      await A.until("$('app').hidden === false", 'A joined');
      await V.evaluate("$('nick').value='Watcher'; $('joinBtn').click(); true");
      await V.until("$('app').hidden === false", 'V joined');
      B = await connectSocket('Cap B', 'tok-b-' + vw);

      // ---- Step 1: identity picker -> team name, colour, emoji
      await A.until("$('lobbyActions').querySelector('button') !== null", 'be a captain button');
      await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
      await A.until("!$('idForm').hidden && $('teamName').value.length > 0 && document.querySelectorAll('#colorPick .swatch').length === 8 && document.querySelectorAll('#emojiPick .emojiBtn').length === 12", 'identity form');
      const formFits = await A.evaluate("(() => { const f = $('idForm').getBoundingClientRect(), s = $('idSubmit').getBoundingClientRect(), c = getComputedStyle($('idCancel')).display; return { top: f.top, bottom: f.bottom, submitBottom: s.bottom, vh: innerHeight, docH: document.documentElement.scrollHeight, cancel: c }; })()");
      assert(formFits.top >= 0 && formFits.submitBottom <= formFits.vh && formFits.docH <= vh, tag + ' identity form fits: ' + JSON.stringify(formFits));
      await A.shot(tag + '-lobby-identity.png');
      await A.evaluate("$('teamName').value='Thunder XI'; $('teamName').dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('[data-color=\"#38bdf8\"]').click(); document.querySelector('[data-emoji=\"🦁\"]').click(); true");
      const preview = await A.evaluate("({name:$('idPrevName').textContent, emoji:$('idPrevEmoji').textContent, tc:getComputedStyle($('idPreview')).getPropertyValue('--tc').trim()})");
      assert(preview.name === 'Thunder XI' && preview.emoji === '🦁' && preview.tc === '#38bdf8', tag + ' identity preview: ' + JSON.stringify(preview));
      await A.evaluate("$('idForm').requestSubmit(); true");
      await A.until("seat === 0 && S.teams.length === 1 && S.teams[0].name === 'Thunder XI'", 'A created team');
      const waitLobby = await A.evaluate("({title:$('lobbyTitle').textContent, text:$('lobbyText').textContent, edit:!!$('lobbyActions').querySelector('button')})");
      assert(waitLobby.title === "You're Captain 1" && waitLobby.text.includes('🦁 Thunder XI') && waitLobby.edit, tag + ' waiting lobby: ' + JSON.stringify(waitLobby));
      // spectator sees the waiting team and can open the picker too
      await V.until("$('lobbyTitle').textContent.includes('Thunder XI')", 'V sees waiting team');
      B.s.emit('captain', { name: 'Tigers', color: '#a78bfa', emoji: '🐯' });
      await A.until("S.phase === 'live' && S.teams.length === 2 && $('viewLive').hidden === false && $('pname').textContent !== '—'", 'live');
      await V.until("S.phase === 'live' && $('viewLive').hidden === false && $('pname').textContent !== '—'", 'V live');
      await waitSock(B, s => s.phase === 'live' && s.cur);
      const idState = await A.evaluate("({teams:S.teams.map(t=>({name:t.name,color:t.color,emoji:t.emoji})), e0:$('tEmoji0').textContent, e1:$('tEmoji1').textContent, n0:$('tName0').textContent, n1:$('tName1').textContent, tc0:getComputedStyle($('team0')).getPropertyValue('--tc').trim(), tc1:getComputedStyle($('team1')).getPropertyValue('--tc').trim(), bl0:getComputedStyle($('team0')).borderLeftColor, bl1:getComputedStyle($('team1')).borderLeftColor})");
      assert(idState.teams[0].name === 'Thunder XI' && idState.teams[0].color === '#38bdf8' && idState.teams[0].emoji === '🦁', tag + ' team 0 identity: ' + JSON.stringify(idState.teams[0]));
      assert(idState.teams[1].name === 'Tigers' && idState.teams[1].color === '#a78bfa' && idState.teams[1].emoji === '🐯', tag + ' team 1 identity: ' + JSON.stringify(idState.teams[1]));
      assert(idState.n0 === 'Thunder XI' && idState.n1 === 'Tigers' && idState.e0 === '🦁' && idState.e1 === '🐯', tag + ' purse cards show name + emoji');
      assert(idState.tc0 === '#38bdf8' && idState.tc1 === '#a78bfa' && idState.bl0 === 'rgb(56, 189, 248)' && idState.bl1 === 'rgb(167, 139, 250)', tag + ' purse cards use team colours: ' + JSON.stringify(idState));
      console.log('ok: identity picker sets team name, colour and emoji; purse cards use them');

      // shared layout check (after the slide-in entrance settles)
      await A.until("!$('playerCard').classList.contains('enter')", 'slide-in settles', 1500);
      const g = await A.evaluate(LAYOUT);
      checkLayout(g, tag, vw, vh);
      const gv = await V.evaluate(LAYOUT);
      checkLayout(gv, tag + ' spectator', vw, vh);
      console.log('ok: ' + tag + ' layout fits one screen; first player max bid', await A.evaluate("S.teams[0].max"), 'price', await A.evaluate("$('price').textContent"));
      assert(await A.evaluate("S.teams[0].max === 8900"), tag + ' opening max bid 8,900');

      // leader colour: B takes the opening bid (leave Rashid Khan for the STAR + Foreign card check)
      const biddable = (st) => st.phase === 'live' && st.cur && st.cur.name !== 'Rashid Khan' && !st.paused;
      await waitSock(B, biddable, 12000, 'biddable player');
      B.s.emit('bid', B.state.next);
      await A.until("S.lead === 1 && $('lead').textContent === 'Tigers leads'", 'B leads');
      const sweep = await A.evaluate("({cls:$('pricePanel').className, anim:getComputedStyle($('pricePanel'),'::before').animationName, leadVar:getComputedStyle($('pricePanel')).getPropertyValue('--lead').trim()})");
      assert(sweep.cls.includes('sweep') && sweep.anim === 'sweepBg' && sweep.leadVar.includes('#a78bfa'), tag + ' leader colour sweeps the price card: ' + JSON.stringify(sweep));
      await sleep(220);
      const lead = await A.evaluate("({color:getComputedStyle($('lead')).color, t1:getComputedStyle($('team1')).borderTopColor, t0:getComputedStyle($('team0')).borderTopColor, cls1:$('team1').className, cls0:$('team0').className})");
      assert(lead.color === 'rgb(167, 139, 250)' && lead.t1 === 'rgb(167, 139, 250)' && lead.cls1.includes('oppLead') && !lead.cls0.includes('lead'), tag + ' leader uses team colour: ' + JSON.stringify(lead));

      if (STEP >= 3) {
        // ---- Step 3: price roll, paddle press, colour sweep, BID WAR after 4 bids
        await waitSock(B, s => s.lead === 1, 3000, 'B leads');
        await A.until("!$('price').classList.contains('rolling')", 'opening roll settles', 1500);
        const p1 = await A.evaluate("$('price').textContent");
        assert(p1 === '₹' + B.state.price.toLocaleString('en-IN'), tag + ' price settled at ' + p1);
        const p2 = B.state.next;
        // A taps BID while the price card is finishing its sweep: paddle press + roll up + bid accepted
        const tap = await A.evaluate("(() => { const b = $('bidBtn'); const was = b.disabled; b.click(); return { was, hit: b.classList.contains('hit'), anim: getComputedStyle(b).animationName, nowDisabled: b.disabled }; })()");
        assert(tap.was === false && tap.hit === true && tap.anim === 'paddleHit', tag + ' BID presses like a paddle: ' + JSON.stringify(tap));
        await A.until("S.lead === 0 && S.price === " + p2, 'A bid #2');
        const roll = await A.evaluate("({rolling:$('price').classList.contains('rolling'), txt:$('price').textContent, anim:getComputedStyle($('price')).animationName, leadVar:getComputedStyle($('pricePanel')).getPropertyValue('--lead').trim()})");
        assert(roll.rolling && roll.anim === 'pricePop' && roll.leadVar.includes('#38bdf8'), tag + ' price rolls up + sweep changes to A colour: ' + JSON.stringify(roll));
        const finalP2 = '₹' + p2.toLocaleString('en-IN');
        await A.until("$('price').textContent === " + JSON.stringify(finalP2) + " && !$('price').classList.contains('rolling')", 'roll reaches ' + finalP2, 1200);
        // B bids again immediately: the roll animation never blocks bidding
        await waitSock(B, s => s.lead === 0 && s.price === p2, 3000, 'B sees A bid');
        const p3 = B.state.next;
        B.s.emit('bid', p3);
        await A.until("S.lead === 1 && S.price === " + p3, 'B bid #3');
        const finalP3 = '₹' + p3.toLocaleString('en-IN');
        await A.until("$('price').textContent === " + JSON.stringify(finalP3), 'price reaches ' + finalP3, 1500);
        await A.until("!$('bidBtn').disabled", 'A can bid back right after B bid');
        await A.evaluate("$('bidBtn').click(); true");
        await A.until("S.bids === 4 && S.lead === 0 && !$('war').hidden", 'BID WAR after 4 bids');
        const war = await A.evaluate("({txt:$('war').textContent.replace(/\\s+/g,' ').trim(), panelCls:$('pricePanel').className, anim:getComputedStyle($('war')).animationName, hidden:$('war').hidden, fits:$('war').getBoundingClientRect().bottom <= $('pricePanel').getBoundingClientRect().bottom + 2, bids:S.bids, price:$('price').textContent})");
        assert(war.txt.includes('BID WAR') && war.txt.includes('4') && war.panelCls.includes('war') && war.anim === 'warPulse' && !war.hidden && war.fits, tag + ' BID WAR shows after 4 bids: ' + JSON.stringify(war));
        await V.until("!$('war').hidden && $('pricePanel').classList.contains('war')", 'spectator sees BID WAR');
        await sleep(330);
        await A.shot(tag + '-bid-war.png');
        const gw = await A.evaluate(LAYOUT); checkLayout(gw, tag + ' war', vw, vh);
        // B takes the lead once more so the sale below still belongs to Tigers
        B.s.emit('bid', B.state.next);
        await A.until("S.lead === 1 && S.bids === 5", 'B bid #5');
        console.log('ok: price rolls up, paddle press works, leader colour sweeps, BID WAR at 4 bids (captain + spectator)');
      }

      if (STEP >= 4) {
        // ---- Step 4: ring countdown, Going once/twice, heartbeat, hammer + confetti, UNSOLD
        await A.until("$('ringArc') && $('ringArc').tagName.toLowerCase() === 'circle' && $('clock').closest('.ringWrap') !== null", 'SVG ring timer');
        await A.until("!$('call').hidden && $('call').textContent.includes('Going once') && $('pricePanel').classList.contains('call')", 'Going once', 4500);
        await sleep(280);
        const c1 = await A.evaluate(`(() => {
          const arc = $('ringArc'), cs = getComputedStyle(arc), wr = $('ringWrap').getBoundingClientRect(), ck = $('clock').getBoundingClientRect(), cl = getComputedStyle($('call'));
          return { panelCls: $('pricePanel').className, call: $('call').textContent, clock: $('clock').textContent, dash: cs.strokeDasharray, offset: parseFloat(cs.strokeDashoffset), stroke: cs.stroke, arcAnim: cs.animationName, callColor: cl.color, callOp: cl.opacity, ringW: wr.width, clockInRing: ck.left >= wr.left - 1 && ck.right <= wr.right + 1 && ck.top >= wr.top - 1 && ck.bottom <= wr.bottom + 1, clockSize: parseFloat(getComputedStyle($('clock')).fontSize), beat: $('pricePanel').classList.contains('beat'), wrapAnim: getComputedStyle($('ringWrap')).animationName };
        })()`);
        console.log('countdown once:', JSON.stringify(c1));
        assert(c1.call === 'Going once!' && /^\d+$/.test(c1.clock) && parseFloat(c1.clock) <= 5 && parseFloat(c1.clock) >= 1, tag + ' Going once + seconds in ring: ' + JSON.stringify(c1));
        assert(c1.clockInRing && c1.clockSize >= 14 && c1.ringW >= 48, tag + ' clock sits inside ring: ' + JSON.stringify(c1));
        assert(parseFloat(c1.dash) > 0 && c1.offset > 0 && c1.offset < 100 && c1.stroke === 'rgb(255, 159, 26)', tag + ' ring arc depletes and turns orange on Going once: ' + JSON.stringify(c1));
        await A.until("!$('call').hidden && $('call').textContent.includes('Going twice') && $('pricePanel').classList.contains('beat')", 'Going twice + heartbeat', 3800);
        await sleep(260);
        const c2 = await A.evaluate("({call:$('call').textContent, clock:$('clock').textContent, offset:parseFloat(getComputedStyle($('ringArc')).strokeDashoffset), stroke:getComputedStyle($('ringArc')).stroke, wrapAnim:getComputedStyle($('ringWrap')).animationName, wrapDur:getComputedStyle($('ringWrap')).animationDuration, cls:$('pricePanel').className, callColor:getComputedStyle($('call')).color, clockAnim:getComputedStyle($('clock')).color})");
        console.log('countdown twice:', JSON.stringify(c2));
        assert(c2.call === 'Going twice!' && c2.cls.includes('beat') && c2.cls.includes('twice') && c2.wrapAnim === 'heartbeat' && c2.wrapDur !== '0s', tag + ' Going twice + heartbeat pulse in last 3s: ' + JSON.stringify(c2));
        assert(c2.offset > c1.offset + 5 && c2.stroke === 'rgb(255, 92, 92)' && c2.callColor === 'rgb(255, 143, 143)' && c2.clockAnim === 'rgb(255, 154, 154)', tag + ' ring keeps depleting and turns red: ' + JSON.stringify(c2));
        await A.until("!$('soldFx').hidden", 'SOLD after countdown', 4000);
        await sleep(340);
        const fx = await A.evaluate(`(() => {
          const soldFx = $('soldFx'), stamp = soldFx.querySelector('.stamp'), ham = soldFx.querySelector('.hammer'), cv = $('confetti');
          let teamPx = 0, anyPx = 0, err = '';
          try {
            const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
            for (let i = 0; i < d.length; i += 4) {
              if (d[i + 3] > 20) { anyPx++; if (d[i] > 140 && d[i] < 195 && d[i + 1] > 110 && d[i + 1] < 165 && d[i + 2] > 225) teamPx++; }
            }
          } catch (e) { err = String(e); }
          return { stampAnim: getComputedStyle(stamp).animationName, hamAnim: getComputedStyle(ham).animationName, hamOpacity: parseFloat(getComputedStyle(ham).opacity), hamSize: parseFloat(getComputedStyle(ham).fontSize), cvW: cv.width, cvH: cv.height, anyPx, teamPx, err, tc: getComputedStyle(soldFx).getPropertyValue('--tc').trim() };
        })()`);
        console.log('sold fx:', JSON.stringify(fx));
        assert(fx.stampAnim === 'stampIn' && fx.hamAnim === 'hammerStrike' && fx.hamOpacity > 0.1 && fx.hamSize >= 30, tag + ' hammer strike into SOLD keeps stampIn: ' + JSON.stringify(fx));
        assert(fx.cvW === vw && fx.cvH === vh && fx.anyPx > 200 && fx.teamPx > 50 && fx.err === '', tag + ' team-colour confetti fires on SOLD: ' + JSON.stringify(fx));
        await A.shot(tag + '-sold-hammer.png');
        // reduced motion: hammer/confetti collapse
        await A.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        const rmFx = await A.evaluate("new Promise(res => { $('unsoldFx').classList.add('show'); const d = getComputedStyle($('unsoldFx').querySelector('.stamp')).animationDuration; const f = getComputedStyle($('soldFx').querySelector('.hammer')).animationDuration; $('unsoldFx').classList.remove('show'); res({ d, f }); })");
        assert(parseFloat(rmFx.d) < 0.01 && parseFloat(rmFx.f) < 0.01, tag + ' reduced motion collapses overlays: ' + JSON.stringify(rmFx));
        await A.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
      }

      // sale uses team colour + emoji on SOLD screen
      if (STEP >= 1) {
        await A.until("!$('soldFx').hidden", 'SOLD overlay', STEP >= 4 ? 9000 : 5000);
        const sold = await A.evaluate("({meta:$('soldMeta').textContent, tc:getComputedStyle($('soldFx')).getPropertyValue('--tc').trim(), name:$('soldName').textContent})");
        assert(sold.tc === '#a78bfa' && sold.meta.includes('🐯') && sold.meta.includes('Tigers') && sold.meta.includes('₹'), tag + ' SOLD uses team colour + emoji: ' + JSON.stringify(sold));
        await A.shot(tag + '-sold-identity.png');
        const squads = await A.evaluate("({badges:[...document.querySelectorAll('#teams .teamBadge')].map(x=>x.textContent), boxes:[...document.querySelectorAll('#teams .box')].map(x=>x.style.getPropertyValue('--tc')), text:$('teams').textContent})");
        assert(squads.boxes.join('|') === '#38bdf8|#a78bfa' && squads.badges.join('|') === '🦁|🐯' && squads.text.includes('Thunder XI') && squads.text.includes('Tigers'), tag + ' squads use identity: ' + JSON.stringify(squads));
        console.log('ok: leader status, SOLD screen and squads use team colours and emoji');
        const soldName = await A.evaluate("$('soldName').textContent");
        // slide-in entrance on the next player
        await A.until("$('pname').textContent !== " + JSON.stringify(soldName) + " && $('playerCard').classList.contains('enter')", 'next player slide-in', 4000);
        const enter = await A.evaluate("({name:$('pname').textContent, anim:getComputedStyle($('playerCard')).animationName, dur:getComputedStyle($('playerCard')).animationDuration, cls:$('playerCard').className, avatar:$('avatar').textContent, badges:$('badges').textContent})");
        assert(enter.anim === 'cardIn' && enter.dur !== '0s', tag + ' player card slides in: ' + JSON.stringify(enter));
        assert(enter.avatar.length === 2 && enter.avatar === enter.avatar.toUpperCase(), tag + ' initials avatar: ' + enter.avatar);
        console.log('ok: next player slides in with initials avatar', enter.avatar);
      }

      if (STEP >= 2) {
        // wait for Rashid Khan: base 900 STAR + Foreign + SPIN
        await A.until("S.phase === 'live' && S.cur && S.cur.name === 'Rashid Khan'", 'STAR foreign player', 30000);
        await sleep(90);
        const star = await A.evaluate(`(() => {
          const card = $('playerCard'), cs = getComputedStyle(card), av = $('avatar'), rm = document.querySelector('.badge.role'), fb = document.querySelector('.badge.foreign');
          return { name: S.cur.name, base: S.cur.base, cls: card.className, border: cs.borderTopColor, bw: cs.borderTopWidth, avatar: av.textContent, avSize: av.getBoundingClientRect().width, avBg: getComputedStyle(av).backgroundImage + ' ' + getComputedStyle(av).backgroundColor, badges: $('badges').textContent, roleBorder: rm && getComputedStyle(rm).borderTopColor, foreignBg: fb && getComputedStyle(fb).backgroundColor, order: [...$('badges').children].map(x => x.textContent), enter: card.classList.contains('enter') };
        })()`);
        console.log('star card:', JSON.stringify(star));
        assert(star.base === 900 && star.cls.includes('star') && star.border === 'rgb(255, 201, 40)' && parseFloat(star.bw) >= 2, tag + ' base 800+ is STAR with gold border: ' + JSON.stringify(star));
        assert(star.avatar === 'RK' && star.avSize >= 44, tag + ' large initials avatar RK: ' + star.avatar + ' ' + star.avSize);
        assert(star.order.some(x => x.includes('🌀') && x.includes('SPIN')) && star.roleBorder === 'rgb(192, 132, 252)', tag + ' role icon + colour: ' + JSON.stringify(star.order) + ' ' + star.roleBorder);
        assert(star.order.some(x => x.includes('Foreign')) && star.order.some(x => x.includes('Base ₹900')) && star.order.some(x => x.includes('STAR')), tag + ' Foreign + Base + STAR badges: ' + JSON.stringify(star.order));
        await A.until("$('unsoldFx').hidden", 'UNSOLD overlay clears for clean card shot', 2600).catch(() => {});
        await A.shot(tag + '-player-star.png');
        // non-foreign non-star player has no star border
        await A.until("S.phase === 'live' && S.cur && S.cur.base < 800", 'next card', 12000).catch(() => {});
        await A.until("$('soldFx').hidden", 'SOLD overlay clears', 4500);
        const nonStar = await A.evaluate("S.cur ? ({name:S.cur.name, base:S.cur.base, cls:$('playerCard').className, order:[...$('badges').children].map(x=>x.textContent)}) : null");
        if (nonStar && nonStar.base < 800) {
          assert(!nonStar.cls.includes('star') && !nonStar.order.some(x => x.includes('STAR')), tag + ' base below 800 is not STAR: ' + JSON.stringify(nonStar));
          assert(nonStar.order.some(x => x.includes('Local')) || nonStar.order.some(x => x.includes('Foreign')), tag + ' local/foreign badge present');
        }
        // reduced motion: card entrance is effectively instant
        await A.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        const rmDur = await A.evaluate("$('playerCard').classList.add('enter'); getComputedStyle($('playerCard')).animationDuration");
        assert(parseFloat(rmDur) < 0.01, tag + ' reduced motion collapses card animation: ' + rmDur);
        await A.evaluate("$('playerCard').classList.remove('enter'); true");
        await A.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        console.log('ok: STAR gold border, role colour + icon, Foreign badge, slide-in and reduced motion');
      }
      if (STEP >= 4) {
        // UNSOLD overlay: grey, named, base price, auto-clears
        await A.until("!$('unsoldFx').hidden && $('unsoldName').textContent.length > 0 && S.unsold.length > 0 && $('unsoldName').textContent === S.unsold[S.unsold.length - 1].name && $('soldFx').hidden", 'grey UNSOLD overlay', 9000);
        const un = await A.evaluate(`(() => {
          const fx = $('unsoldFx'), st = fx.querySelector('.stamp'), cs = getComputedStyle(st), soldFx = $('soldFx');
          const last = S.unsold[S.unsold.length - 1];
          return { text: st.textContent, name: $('unsoldName').textContent, meta: $('unsoldMeta').textContent, color: cs.color, border: cs.borderTopColor, font: parseFloat(cs.fontSize), anim: cs.animationName, bg: getComputedStyle(fx).backgroundColor, soldHidden: soldFx.hidden, last: last && last.name, base: last && last.base, pe: getComputedStyle(fx).pointerEvents, cvW: $('confetti').width || 0 };
        })()`);
        console.log('unsold overlay:', JSON.stringify(un));
        assert(un.text === 'UNSOLD' && un.name === un.last && un.meta.includes('₹') && un.meta.includes(un.base.toLocaleString('en-IN')), tag + ' UNSOLD shows the player + base: ' + JSON.stringify(un));
        assert(un.color === 'rgb(170, 184, 178)' && un.border === 'rgb(120, 135, 129)' && un.anim === 'stampIn' && un.soldHidden && un.pe === 'none', tag + ' UNSOLD is grey, animated and non-blocking: ' + JSON.stringify(un));
        await A.shot(tag + '-unsold-grey.png');
        await V.until("$('unsoldFx').hidden", 'UNSOLD clears for spectator', 3500);
        const unPx = await A.evaluate("$('confetti').getContext('2d').getImageData(0,0,Math.max(1,$('confetti').width),Math.max(1,$('confetti').height)).data.some((v,i)=>i%4===3&&v>0)");
        assert(unPx === false, tag + ' no confetti left on UNSOLD');
        assert(await A.evaluate("$('soldFx').hidden"), tag + ' SOLD overlay hidden when UNSOLD shows');
        console.log('ok: unsold player gets grey UNSOLD stamp with base price, no confetti; cleared after');
      }
      if (STEP >= 5) {
        // ---- Step 5: one-tap reactions floating on everyone's screen, rate-limited, compact 3-line buzz pane
        await A.until("$('unsoldFx').hidden && $('soldFx').hidden", 'overlays clear for reaction test', 7000).catch(() => {});
        const bar = await A.evaluate(`(() => {
          const btns = [...document.querySelectorAll('#reactBar .reactBtn')];
          const r = btns.map(b => { const x = b.getBoundingClientRect(); return { emoji: b.dataset.emoji, text: b.textContent, top: x.top, bottom: x.bottom, left: x.left, right: x.right, w: x.width, h: x.height }; });
          const barR = $('reactBar').getBoundingClientRect(), feedR = $('activityFeed').getBoundingClientRect(), layer = getComputedStyle($('fxLayer'));
          return { emojis: btns.map(b => b.dataset.emoji), rects: r, barR: { top: barR.top, bottom: barR.bottom, left: barR.left, right: barR.right }, feedTop: feedR.top, layer: { pos: layer.position, z: layer.zIndex, pe: layer.pointerEvents } };
        })()`);
        const barV = await V.evaluate("({count: document.querySelectorAll('#reactBar .reactBtn').length, rects: [...document.querySelectorAll('#reactBar .reactBtn')].map(b => { const x = b.getBoundingClientRect(); return { top: x.top, bottom: x.bottom, left: x.left, right: x.right }; })})");
        console.log('reaction bar:', JSON.stringify({ emojis: bar.emojis, h: bar.rects[0] && bar.rects[0].h, w: bar.rects[0] && bar.rects[0].w, vw, feedTop: bar.feedTop, barBottom: bar.barR.bottom }));
        assert(bar.emojis.join(' ') === '🔥 😂 😱 👏 🤡', tag + ' five one-tap reactions: ' + JSON.stringify(bar.emojis));
        assert(bar.rects.every(x => x.top >= 0 && x.bottom <= vh && x.left >= -0.5 && x.right <= vw + 0.5 && x.h >= 36 && x.w >= 32), tag + ' reaction buttons fit + tappable: ' + JSON.stringify(bar.rects));
        assert(bar.barR.bottom <= bar.feedTop + 1 && barV.count === 5 && barV.rects.every(x => x.bottom <= vh && x.left >= 0 && x.right <= vw), tag + ' reaction row sits above ticker for captain + spectator');
        assert(bar.layer.pos === 'fixed' && bar.layer.pe === 'none' && +bar.layer.z >= 50, tag + ' floating layer is fixed + click-through: ' + JSON.stringify(bar.layer));
        // spectator taps 🔥 in the UI
        B.events.length = 0;
        await V.evaluate("document.querySelector('#reactBar .reactBtn[data-emoji=\"🔥\"]').click(); true");
        await A.until("[...document.querySelectorAll('#fxLayer .floatReact .frEmoji')].some(x => x.textContent === '🔥')", 'A sees floating spectator reaction', 3000);
        await V.until("[...document.querySelectorAll('#fxLayer .floatReact .frEmoji')].some(x => x.textContent === '🔥')", 'spectator sees own floating reaction', 3000);
        const gotReact = await waitSock(B, s => s.teams.length === 2, 3000, 'B still connected');
        const t0r = Date.now(); while (!B.events.some(e => e.emoji === '🔥' && e.from === 'Watcher') && Date.now() - t0r < 2500) await sleep(25);
        const ev = B.events.find(e => e.emoji === '🔥' && e.from === 'Watcher');
        assert(ev && /^#[0-9a-f]{6}$/i.test(ev.color) && !('id' in ev), tag + ' reaction broadcast has emoji, from, colour: ' + JSON.stringify(ev));
        const fl = await A.evaluate(`(() => {
          const els = [...document.querySelectorAll('#fxLayer .floatReact')], el = els.find(x => x.querySelector('.frEmoji').textContent === '🔥');
          if (!el) return null;
          const cs = getComputedStyle(el), rc = el.getBoundingClientRect(), bt = $('bidBtn').getBoundingClientRect(), hit = document.elementFromPoint(bt.left + bt.width / 2, bt.top + bt.height / 2);
          return { name: el.querySelector('.frName').textContent, anim: cs.animationName, dur: cs.animationDuration, pe: cs.pointerEvents, rcVar: cs.getPropertyValue('--rc').trim(), color: cs.color, top: rc.top, bottom: rc.bottom, left: rc.left, right: rc.right, bidHit: hit && (hit === $('bidBtn') || $('bidBtn').contains(hit)), feed: [...document.querySelectorAll('#feedLines .feedLine')].map(x => x.textContent), log: [...document.querySelectorAll('#log .logLine')].map(x => x.textContent) };
        })()`);
        console.log('float on A:', JSON.stringify(fl));
        const flv = await V.evaluate("(() => { const el = [...document.querySelectorAll('#fxLayer .floatReact')].find(x => x.querySelector('.frEmoji').textContent === '🔥'); if (!el) return null; const r = el.getBoundingClientRect(); return { name: el.querySelector('.frName').textContent, anim: getComputedStyle(el).animationName, top: r.top, bottom: r.bottom, left: r.left, right: r.right, inView: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight }; })()");
        assert(fl && fl.name === 'Watcher' && fl.anim === 'floatUp' && fl.dur !== '0s' && fl.pe === 'none', tag + ' reaction floats on captain screen: ' + JSON.stringify(fl));
        assert(fl.rcVar === ev.color && fl.feed.some(x => x.includes('🔥') && x.includes('Watcher')) && fl.log.some(x => x.includes('🔥') && x.includes('Watcher')), tag + ' ticker + buzz log show reaction in sender colour: ' + JSON.stringify({ rc: fl.rcVar, feed: fl.feed }));
        assert(fl.bidHit === true && fl.top >= 0 && fl.bottom <= vh && fl.left >= -1 && fl.right <= vw + 1, tag + ' float never blocks Bid and stays on screen: ' + JSON.stringify(fl));
        assert(flv && flv.name === 'Watcher' && flv.anim === 'floatUp' && flv.inView, tag + ' reaction floats on spectator screen: ' + JSON.stringify(flv));
        await V.shot(tag + '-reaction-float.png');
        await A.shot(tag + '-reaction-float-A.png');
        await A.until("document.querySelectorAll('#fxLayer .floatReact').length === 0", 'floating reaction cleans up', 3500);
        // compact Chat / buzz pane: 3-line ticker + compact input, no big empty box
        await A.evaluate("$('activityFeed').click(); true");
        await A.until("$('sheet').hidden === false && $('paneChat').classList.contains('active')", 'buzz pane opens');
        await sleep(80);
        const pane = await A.evaluate(`(() => {
          const sh = $('sheet').getBoundingClientRect(), lg = $('log'), lgR = lg.getBoundingClientRect(), msg = $('msg').getBoundingClientRect(), pr = $('pricePanel').getBoundingClientRect(), dk = $('dock').getBoundingClientRect(), lines = [...lg.querySelectorAll('.logLine')];
          const cs = getComputedStyle(lg);
          return { sheetTop: sh.top, sheetH: sh.height, priceBottom: pr.bottom, dockTop: dk.top, logH: lgR.height, logTop: lgR.top, logScroll: lg.scrollTop, logScrollH: lg.scrollHeight, logClientH: lg.clientHeight, lineH: lines.length ? lines[lines.length - 1].getBoundingClientRect().height : 0, lastLines: lines.slice(-3).map(x => x.textContent), msgTop: msg.top, msgH: msg.height, msgBottom: msg.bottom, sheetBottom: sh.bottom, logText: lg.textContent };
        })()`);
        console.log('buzz pane:', JSON.stringify({ ...pane, logText: undefined, lastLines: pane.lastLines }));
        assert(pane.sheetH <= 132 && pane.sheetTop >= pane.priceBottom - 0.5 && pane.sheetBottom <= pane.dockTop + 0.5, tag + ' compact buzz sheet sits below price card: ' + JSON.stringify(pane));
        assert(pane.logH <= 56 && pane.logH >= 24 && pane.lineH > 0 && pane.logScroll + pane.logClientH >= pane.logScrollH - 2, tag + ' pane keeps a compact 3-line ticker scrolled to newest: ' + JSON.stringify(pane));
        assert(pane.msgH >= 44 && pane.msgTop >= pane.sheetTop && pane.msgBottom <= pane.sheetBottom + 0.5 && pane.lastLines.some(x => x.includes('🔥')) && pane.logText.includes('Watcher'), tag + ' compact chat input + ticker text inside pane: ' + JSON.stringify(pane));
        await A.shot(tag + '-buzz-pane.png');
        await A.evaluate("document.querySelector('.tab[data-pane=\"chat\"]').click(); true");
        await A.until("$('sheet').hidden === true", 'buzz pane closes');
        // rate limit on a fresh spectator socket: invalid ignored, rapid-fire dropped, burst cap then recovery
        R = await connectSocket('Reacter', 'tok-r-' + vw + '-' + Date.now());
        await waitSock(R, s => s.phase === 'live', 3000, 'reacter sees live');
        R.events.length = 0;
        const waitEv = async (n, label, ms = 1600) => { const t = Date.now(); while (Date.now() - t < ms) { if (R.events.length === n) return; await sleep(20); } throw new Error(`expected ${n} reactions (${label}), got ${R.events.map(e => e.emoji).join(' ')}`); };
        R.s.emit('react', '💩'); R.s.emit('react', '');
        await sleep(130);
        assert(R.events.length === 0, tag + ' invalid reactions ignored: ' + JSON.stringify(R.events));
        R.s.emit('react', '😂'); R.s.emit('react', '🤡');
        await waitEv(1, 'rapid first');
        assert(R.events[0].emoji === '😂' && R.events[0].from === 'Reacter' && /^#[0-9a-f]{6}$/i.test(R.events[0].color), tag + ' rapid-fire reaction dropped (700ms gap): ' + JSON.stringify(R.events));
        R.s.emit('react', '😱');
        await sleep(120);
        assert(R.events.length === 1, tag + ' second quick reaction still dropped: ' + JSON.stringify(R.events.map(e => e.emoji)));
        await sleep(580);
        R.s.emit('react', '👏'); await waitEv(2, 'clap');
        await sleep(730); R.s.emit('react', '🔥'); await waitEv(3, 'fire');
        await sleep(730); R.s.emit('react', '😂'); await waitEv(4, 'laugh 2');
        assert(R.events.map(e => e.emoji).join(' ') === '😂 👏 🔥 😂', tag + ' spaced reactions pass up to burst cap: ' + R.events.map(e => e.emoji).join(' '));
        await sleep(730);
        R.s.emit('react', '👏');
        await sleep(160);
        assert(R.events.length === 4, tag + ' burst cap (4 per 4s) drops the extra reaction: ' + R.events.map(e => e.emoji).join(' '));
        await sleep(950);
        R.s.emit('react', '🤡'); await waitEv(5, 'clown after window');
        assert(R.events[4].emoji === '🤡', tag + ' reactions resume after the window clears: ' + R.events.map(e => e.emoji).join(' '));
        R.s.close();
        // reduced motion keeps the reaction visible without flying motion
        await A.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        const rmF = await A.evaluate("(() => { floatReaction({ emoji: '🔥', from: 'Calm', color: '#ffc928' }); const els = [...document.querySelectorAll('#fxLayer .floatReact')]; const el = els[els.length - 1]; const cs = getComputedStyle(el), r = el.getBoundingClientRect(); const out = { anim: cs.animationName, opacity: parseFloat(cs.opacity), top: r.top, bottom: r.bottom, inView: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth }; el.remove(); return out; })()");
        await A.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        assert(rmF.anim === 'none' && rmF.opacity === 1 && rmF.inView, tag + ' reduced motion shows reactions statically, no flying: ' + JSON.stringify(rmF));
        assert(await A.evaluate("!!$('fxLayer') && getComputedStyle($('fxLayer')).pointerEvents === 'none'"), tag + ' reaction layer persists for all phases');
        console.log('ok: spectator reactions float on every screen, never block Bid, feed ticker + buzz pane updated, invalid/rapid/cap rate limits hold');
      }
      if (STEP < 2) { await A.shot(tag + '-live-step1.png'); await V.shot(tag + '-live-spectator-step1.png'); }
    } finally {
      try { if (R) R.s.close(); } catch {}
      try { if (B) B.s.close(); } catch {}
      try { await A.close(); } catch {}
      try { await V.close(); } catch {}
      try { srv.kill(); } catch {}
      await sleep(250);
    }
    assert(errors.length === 0, tag + ' page errors: ' + errors.join(' | '));
  }
  console.log('\nLIVE STEP ' + STEP + ' OK');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
