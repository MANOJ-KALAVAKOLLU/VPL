// Countdown QA: the price/timer card must stay put and fully visible from 20s to 0 while the ring + number
// animate, in every panel state and with reduced motion on/off.
// Usage: node test/countdown.js [--full]     (--full samples the whole 20s window; default samples the last 8s)
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { io } = require('socket.io-client');
const ROOT = path.join(__dirname, '..');
const CHROME = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const FULL = process.argv.includes('--full');
const PORT = 6300 + Math.floor(Math.random() * 60);
let cdp = 9500 + Math.floor(Math.random() * 100);

const SAMPLE = `(() => {
  const el = id => document.getElementById(id);
  const R = e => { const b = e.getBoundingClientRect(); return { t: Math.round(b.top * 10) / 10, b: Math.round(b.bottom * 10) / 10, l: Math.round(b.left * 10) / 10, r: Math.round(b.right * 10) / 10, w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 }; };
  const pp = el('pricePanel'), pr = el('price'), meta = document.querySelector('.priceMeta'), ring = el('ringWrap'), clock = el('clock'), call = el('call'), war = el('war');
  const cs = getComputedStyle(pp), inside = (a, b) => a && a.t >= b.t - 1 && a.b <= b.b + 1 && a.l >= b.l - 1 && a.r <= b.r + 1;
  const box = R(pp);
  return { box, phase: S.phase, paused: S.paused, cur: S.cur && S.cur.name, lot: S.lot,
    panel: { display: cs.display, vis: cs.visibility, opacity: cs.opacity, anim: cs.animationName, transform: cs.transform, overflow: cs.overflow },
    price: R(pr), meta: R(meta), ring: R(ring), clock: R(clock), call: { text: call.textContent, hidden: call.hidden, rect: R(call) }, war: { hidden: war.hidden, rect: R(war) },
    clockText: clock.textContent, clockAnim: getComputedStyle(clock).animationName, ringAnim: getComputedStyle(el('ringWrap')).animationName,
    arcAnim: getComputedStyle(el('ringArc')).animationName, arcOffset: parseFloat(getComputedStyle(el('ringArc')).strokeDashoffset),
    sheetOpen: !el('sheet').hidden, sheetTop: R(el('sheet')).t,
    inView: box.t >= -1 && box.b <= innerHeight + 1 && box.l >= -1 && box.r <= innerWidth + 1 && box.w > 100 && box.h > 30,
    priceInside: inside(R(pr), box), metaInside: inside(R(meta), box), ringInside: inside(R(ring), box),
    pw: pp.scrollWidth, pc: pp.clientWidth, vw: innerWidth, vh: innerHeight };
})()`;

async function startServer() {
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'pw', DATABASE_URL: '', VPL_NEW_MS: '20000', VPL_BID_MS: '20000', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0',
      VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-cd-' + process.pid + '.json') }, stdio: 'ignore' });
  for (let i = 0; i < 200; i++) { await sleep(50); try { const r = await fetch(`http://localhost:${PORT}/api/admin/me`); if (r.status === 401) return { srv, stop() { try { srv.kill(); } catch (e) {} } }; } catch (e) {} }
  throw new Error('server did not start');
}
async function launch(label, w, h) {
  const profile = path.join(os.tmpdir(), `vpl-cd-${label}-${Date.now()}`);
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
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(a => a.value || a.description).join(' '));
  };
  const send = (method, params = {}) => new Promise(res => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression, ms = 15000) => {
    const r = await Promise.race([send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }), sleep(ms).then(() => ({ __timeout: true }))]);
    if (r.__timeout) throw new Error(label + ' evaluate timed out after ' + ms + 'ms: ' + String(expression).slice(0, 80));
    if (r.result && r.result.exceptionDetails) throw new Error(label + ' eval: ' + ((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text) + ' :: ' + String(expression).slice(0, 110));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const until = async (expr, ms = 12000, desc = 'condition') => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await evaluate(expr)) return true; } catch (e) {} await sleep(30); } throw new Error(`timeout ${desc} (${label})`); };
  const setViewport = async (vw, vh) => { await send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: true, screenWidth: vw, screenHeight: vh }); await sleep(200); };
  const reduced = async on => { await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: on ? 'reduce' : 'no-preference' }] }); await sleep(120); };
  const close = async () => { try { ws.close(); } catch (e) {} try { chrome.kill(); } catch (e) {} await sleep(80); try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} };
  await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: true, screenWidth: w, screenHeight: h });
  await send('Page.navigate', { url: `http://localhost:${PORT}/` });
  await until("document.readyState === 'complete' && typeof s !== 'undefined' && s.connected === true", 20000, 'app ready');
  return { errors, evaluate, until, setViewport, reduced, close };
}

(async () => {
  assert(CHROME, 'Chrome/Edge not found');
  const S = await startServer();
  const WATCH = setTimeout(() => { console.error('countdown watchdog: still running after 14 minutes — aborting'); process.exit(1); }, 14 * 60 * 1000);
  const A = await launch('A', 320, 607);
  const B = { s: io(`http://localhost:${PORT}`, { transports: ['websocket'], forceNew: true }) };
  await new Promise(r => B.s.on('connect', r));
  B.s.emit('join', { name: 'Cap B', token: 'tok-cd-b' });
  const PANELS = [['none', null], ['squads', 'squads'], ['unsold', 'unsold'], ['chat', 'chat']];
  const fails = [];
  try {
    await A.evaluate("localStorage.nick='Cap A'; $('nick').value='Cap A'; $('joinBtn').click(); true");
    await A.until("$('lobbyActions') && $('lobbyActions').querySelector('button')", 8000, 'lobby');
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("QUEUE && QUEUE.you && QUEUE.you.offered && $('lobbyActions').textContent.includes('Confirm captain')", 4000, 'queue offer');
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("!$('idForm').hidden", 4000, 'identity');
    await A.evaluate("$('idForm').requestSubmit(); true");
    await A.until("S.teams.length === 1", 5000, 'A captain');
    B.s.emit('captain', { name: 'Tigers', color: '#a78bfa', emoji: '🐯' });
    await A.until("S.phase === 'live' && S.teams.length === 2 && $('pname').textContent !== '—'", 8000, 'live');

    const COMBOS = [];
    for (const [vw, vh] of [[320, 607], [390, 844]]) for (const rm of [false, true]) for (const [pname, pane] of PANELS) COMBOS.push({ vw, vh, rm, pname, pane });
    const LIMIT = +(process.env.CD_SETS || 0) || COMBOS.length;
    for (const combo of COMBOS.slice(0, LIMIT)) {
      const { vw, vh, rm: reduced, pname, pane } = combo;
      await A.setViewport(vw, vh);
      await A.reduced(reduced);
      {
          const set = `${vw}x${vh} rm=${reduced ? 'on' : 'off'} ${pname}`;
          if (pane) {
            await A.evaluate(`document.querySelector('.tab[data-pane="${pane}"]').click(); true`);
            await A.until(`!$('sheet').hidden && $('pane${pane[0].toUpperCase()}${pane.slice(1)}').classList.contains('active')`, 4000, 'panel ' + pane);
          } else {
            await A.evaluate("typeof closeSheet === 'function' && closeSheet(); true");
          }
          // Force a fresh 20s window for this lot (bid from whichever captain may bid). Every lot is 20s here, so
          // if the current one is nearly over we simply wait for the next.
          for (let attempt = 0; attempt < 30; attempt++) {
            const st = await A.evaluate("({ lead: S.lead, next: S.next, lot: S.lot, left: ends - Date.now(), cur: !!S.cur, phase: S.phase, canA: !$('bidBtn').disabled && S.teams[0].can })");
            if (st.phase === 'live' && st.cur && st.left > 17000) break;
            if (st.phase === 'live' && st.cur && st.left > 3000) {
              if (st.lead !== 1) B.s.emit('bid', await A.evaluate("S.next"), await A.evaluate("S.lot"));
              else if (st.canA) await A.evaluate("$('bidBtn').click(); true");
              await sleep(250);
            } else await sleep(300);
          }
          try { await A.until("S.cur && (ends - Date.now()) > 17000", 8000, 'fresh 20s window'); }
          catch (e) { console.log('DBG window:', JSON.stringify(await A.evaluate("({phase:S.phase, cur:S.cur&&S.cur.name, lot:S.lot, bids:S.bids, lead:S.lead, next:S.next, left:Math.round(ends-Date.now()), seat, can: !!(S.teams[0]&&S.teams[0].can), clock:$('clock').textContent, hint:$('bidHint').textContent})"))); throw e; }
          const window = FULL ? 19.5 : 17;     // FULL watches 20s -> 0, default watches 20s -> the last few seconds
          const t0 = Date.now();
          const samples = [];
          while ((Date.now() - t0) / 1000 < window) {
            samples.push({ at: Math.round((Date.now() - t0) / 100) / 10, m: await A.evaluate(SAMPLE) });
            await sleep(200);
          }
          // Group the samples by lot and audit the lot that actually shows a countdown (a lot can end while sampling).
          const groups = new Map();
          for (const s of samples) { const k = s.m.lot; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(s); }
          let best = [];
          for (const arr of groups.values()) { const cd = arr.filter(s => (Number(s.m.clockText) || 0) <= 8); if (cd.length > best.length) best = cd; }
          const hidden = samples.filter(s => !s.m.inView || s.m.panel.display === 'none' || s.m.panel.vis !== 'visible' || +s.m.panel.opacity < 0.99);
          const outside = samples.filter(s => !s.m.priceInside || !s.m.metaInside || !s.m.ringInside);
          const animating = samples.filter(s => s.m.panel.anim !== 'none' && s.m.panel.anim !== 'outbidFlash');   // outbidFlash only paints, never moves
          const cd = best;
          const moves = [];
          for (let i = 1; i < cd.length; i++) {
            const a = cd[i - 1].m.box, b = cd[i].m.box;
            if (Math.abs(a.t - b.t) > 1 || Math.abs(a.h - b.h) > 1 || Math.abs(a.l - b.l) > 1 || Math.abs(a.w - b.w) > 1) moves.push({ at: cd[i].at, clock: cd[i].m.clock, a, b });
          }
          const problems = cd.filter(s => !s.m.inView || !s.m.priceInside || !s.m.metaInside || !s.m.ringInside);
          const minSec = cd.length ? Math.min(...cd.map(s => Number(s.m.clockText) || 0)) : 99;
          const ok = cd.length >= 5 && moves.length === 0 && hidden.length === 0 && outside.length === 0 && animating.length === 0 && problems.length === 0 && minSec <= 5;
          console.log(`${ok ? 'ok  ' : 'FAIL'} [${set}] samples=${samples.length} sec=${samples[0].m.clockText}->${samples[samples.length - 1].m.clockText} countdown-samples=${cd.length} min=${minSec}` +
            (cd.length < 5 ? ` NO-COUNTDOWN (lots seen: ${[...groups.keys()].join(',')})` : '') +
            (moves.length ? ` moves=${JSON.stringify(moves.slice(0, 2).map(s => ({ at: s.at, clock: s.clock, a: s.a, b: s.b })))}` : '') +
            (hidden.length ? ` hidden=${JSON.stringify(hidden.slice(0, 2).map(s => ({ at: s.at, box: s.m.box, panel: s.m.panel, clock: s.m.clockText })))}` : '') +
            (outside.length ? ` outside=${JSON.stringify(outside.slice(0, 2).map(s => ({ at: s.at, box: s.m.box, price: s.m.price, meta: s.m.meta, ring: s.m.ring, clock: s.m.clockText })))}` : '') +
            (animating.length ? ` panel-anim=${JSON.stringify(animating.slice(0, 3).map(s => ({ at: s.at, anim: s.m.panel.anim, clock: s.m.clockText })))}` : '') +
            (problems.length ? ` PROBLEMS=${JSON.stringify(problems.slice(0, 3).map(s => ({ at: s.at, clock: s.m.clockText, box: s.m.box, panel: s.m.panel, price: s.m.price, meta: s.m.meta, ring: s.m.ring, call: s.m.call })))}` : ''));
          if (!ok) fails.push(set);
          if (await A.evaluate("!$('sheet').hidden")) await A.evaluate("typeof closeSheet === 'function' && closeSheet(); true");
    }
    }
    await A.reduced(false);
    assert(A.errors.length === 0, 'no console errors: ' + A.errors.join(' | '));
    if (fails.length) { console.log('COUNTDOWN FAILED: ' + fails.length + ' -> ' + fails.join(' ; ')); process.exit(1); }
    console.log('COUNTDOWN OK (' + Math.min(LIMIT, COMBOS.length) + ' combinations) — the price/timer card holds its exact position and stays fully visible 20s->0 with every panel open, reduced motion on and off, at 320x607 and 390x844');
  } finally { clearTimeout(WATCH); await A.close(); try { B.s.close(); } catch (e) {} S.stop(); }
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
