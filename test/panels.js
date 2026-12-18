// Panel/layout matrix QA: live + paused x {no panel, Squads, Unsold, Chat} at 320x607, 320x568, 360x640, 390x844
// with 2 captains (one browser, one socket) + 1 spectator. Prints a PASS/FAIL table and every console error.
// Usage: node test/panels.js [--shot]
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { io } = require('socket.io-client');
const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'screenshots');
const CHROME = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SHOT = process.argv.includes('--shot');
let cdpSeq = 9200 + Math.floor(Math.random() * 150);
const PORT = 6100 + Math.floor(Math.random() * 90);

const results = [];
function check(set, name, ok, detail) {
  results.push({ set, name, ok: !!ok, detail: detail === undefined ? '' : String(detail).slice(0, 600) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} [${set}] ${name}${detail ? ' :: ' + String(detail).slice(0, 600) : ''}`);
}

async function startServer() {
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'pw', DATABASE_URL: '', VPL_NEW_MS: '600000', VPL_BID_MS: '600000', VPL_PREVIEW_MS: '0', VPL_PICK_MS: '0', VPL_PLAYERS_FILE: path.join(process.env.TEMP || '.', 'vpl-players-' + process.pid + '.json'), VPL_PAUSE_MS: '120000', VPL_CANCEL_MS: '300000' }, stdio: 'ignore' });
  for (let i = 0; i < 200; i++) { await sleep(50); try { const r = await fetch(`http://localhost:${PORT}/api/admin/me`); if (r.status === 401) return { srv, stop() { try { srv.kill(); } catch (e) {} } }; } catch (e) {} }
  throw new Error('server did not start');
}

async function launch(label, w, h, errors) {
  const profile = path.join(os.tmpdir(), `vpl-panels-${label}-${Date.now()}`);
  const cdp = cdpSeq++;
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*', '--remote-debugging-port=' + cdp, '--user-data-dir=' + profile, '--window-size=' + w + ',' + h, 'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 150 && !target; i++) { await sleep(60); try { const l = await (await fetch(`http://127.0.0.1:${cdp}/json/list`)).json(); target = l.find(t => t.type === 'page'); } catch (e) {} }
  if (!target) throw new Error(label + ': no target');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0; const pending = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; errors.push(label + ' exception: ' + ((d.exception && d.exception.description) || d.text)); }
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') { errors.push(label + ' console.error: ' + m.params.args.map(a => a.value || a.description || a.type).join(' ')); }
    else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') { errors.push(label + ' log: ' + m.params.entry.text); }
  };
  const send = (method, params = {}) => new Promise(res => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) throw new Error(label + ' eval: ' + ((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text) + ' :: ' + String(expression).slice(0, 120));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const until = async (expr, desc, ms = 12000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await evaluate(expr)) return true; } catch (e) {} await sleep(30); } throw new Error(`timeout ${desc} (${label})`); };
  const setViewport = async (vw, vh) => { await send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: true, screenWidth: vw, screenHeight: vh }); await sleep(220); };
  const shot = async name => { if (!SHOT) return; const r = await send('Page.captureScreenshot', { format: 'png' }); fs.mkdirSync(SHOTS, { recursive: true }); fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.result.data, 'base64')); };
  const close = async () => { try { ws.close(); } catch (e) {} try { chrome.kill(); } catch (e) {} await sleep(100); try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} };
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: true, screenWidth: w, screenHeight: h });
  await send('Page.navigate', { url: `http://localhost:${PORT}/` });
  await until("document.readyState === 'complete' && typeof s !== 'undefined' && s.connected === true", 'app ready');
  return { label, evaluate, until, setViewport, shot, close };
}

const MEASURE = `(() => {
  const R = id => { const el = typeof id === 'string' ? $(id) : id; if (!el) return null; const b = el.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right), w: Math.round(b.width), h: Math.round(b.height) }; };
  const vis = el => { if (!el) return false; const c = getComputedStyle(el); const b = el.getBoundingClientRect(); return c.display !== 'none' && c.visibility !== 'hidden' && b.width > 0 && b.height > 0; };
  const pp = $('pricePanel'), sh = $('sheet'), rb = $('reactBar'), fd = $('activityFeed'), dk = $('dock'), tabs = document.querySelector('.tabs');
  const s = sh.getBoundingClientRect(), rbR = rb.getBoundingClientRect(), fR = fd.getBoundingClientRect(), dkR = dk.getBoundingClientRect(), tabsR = tabs.getBoundingClientRect();
  const name0 = $('tName0'), you0 = $('tYou0');
  const small = [];
  const add = (el, min) => { if (!el || !vis(el) || el.closest('[hidden]')) return; const b = el.getBoundingClientRect(); if (b.width < min - 0.5 || b.height < min - 0.5) small.push((el.id || el.className) + ' ' + Math.round(b.width) + 'x' + Math.round(b.height) + ' <' + min); };
  document.querySelectorAll('#infoBtn, #pauseBtn, .iconBtn').forEach(el => add(el, 44));      // header icons (44 by request)
  document.querySelectorAll('.tab, #bidBtn, #reactBar .reactBtn, #cancelBtn, #pauseConfirm button, #activityFeed, .hdrBtn').forEach(el => add(el, 48));
  return {
    seat, phase: S.phase, paused: S.paused, pauses0: S.teams[0] && S.teams[0].pauses, pauses1: S.teams[1] && S.teams[1].pauses,
    vw: innerWidth, vh: innerHeight, docH: document.documentElement.scrollHeight, docW: document.documentElement.scrollWidth,
    liveScroll: $('viewLive').scrollHeight, liveClient: $('viewLive').clientHeight,
    bid: { label: $('bidBtn').textContent, disabled: $('bidBtn').disabled, hint: $('bidHint').textContent, rect: R('bidBtn') },
    resume: { hidden: $('resumeBtn') ? $('resumeBtn').hidden : null, label: $('resumeBtn') ? $('resumeBtn').textContent : '', rect: R('resumeBtn') },
    pause: { hidden: $('pauseBtn').hidden, label: $('pauseBtn').textContent, title: $('pauseBtn').title, aria: $('pauseBtn').getAttribute('aria-label'), disabled: $('pauseBtn').disabled, rect: R('pauseBtn'), inHeader: !!$('pauseBtn').closest('.topbar'), inDock: !!$('pauseBtn').closest('.dock') },
    cancel: { hidden: $('cancelBtn').hidden, label: $('cancelBtn').textContent },
    pricePanel: R('pricePanel'), priceRow: [...pp.children].map(x => ({ id: x.id || x.className, ...R(x) })),
    call: { text: $('call').textContent, hidden: $('call').hidden, rect: R('call'), vis: vis($('call')) },
    war: { hidden: $('war').hidden, rect: R('war'), vis: vis($('war')) },
    ring: R('ringWrap'), clock: $('clock').textContent,
    sheet: { hidden: sh.hidden, pane: (document.querySelector('.pane.active') || {}).id || '', rect: R('sheet'), inner: R(document.querySelector('.pane.active')), gapToLot: Math.round(s.top - $('playerCard').getBoundingClientRect().bottom), gapToTabs: Math.round(tabsR.top - s.bottom) },
    covers: { react: s.top <= rbR.top + 1 && s.bottom >= rbR.bottom - 1, feed: s.top <= fR.top + 1 && s.bottom >= fR.bottom - 1, reactVis: vis(rb), feedVis: vis(fd) },
    react: R('reactBar'), feed: R('activityFeed'), feedWidth: R('activityFeed'), stageTop: R(document.querySelector('.stage')), dock: R('dock'), tabs: R(tabs), bidArea: R('bidArea'),
    team0: { text: name0.textContent, rect: R('tName0'), over: name0.scrollWidth > name0.clientWidth + 1, nameH: Math.round(name0.getBoundingClientRect().height), card: R('team0'), you: R('tYou0'), youBeforePurse: (() => { const y = you0.getBoundingClientRect(), p = $('tPurse0').getBoundingClientRect(); return !you0.hidden && Math.abs((y.top + y.bottom) / 2 - (p.top + p.bottom) / 2) < Math.max(y.height, p.height) / 2 + 2 && y.left < p.left; })(), youVis: vis(you0), purse: R('tPurse0'), teamNameMax: S.teams[0] ? S.teams[0].name.length : 0 },
    teamsVisible: vis(document.querySelector('.teamsStrip')),
    small,
  };
})()`;

(async () => {
  if (!CHROME) throw new Error('Chrome/Edge not found');
  const S = await startServer();
  const errors = [];
  const A = await launch('A', 360, 640, errors);
  const V = await launch('V', 360, 640, errors);
  const B = { s: io(`http://localhost:${PORT}`, { transports: ['websocket'], forceNew: true }), state: null };
  B.s.on('state', x => { B.state = x; });
  await new Promise(r => B.s.on('connect', r));
  B.s.emit('join', { name: 'Cap B', token: 'tok-b-panels' });
  try {
    await A.evaluate("localStorage.nick='Cap A'; $('nick').value='Cap A'; $('joinBtn').click(); true");
    await A.until("$('lobbyActions') && $('lobbyActions').querySelector('button')", 'A lobby');
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("QUEUE && QUEUE.you && QUEUE.you.offered && $('lobbyActions').textContent.includes('Confirm captain')", 'queue offer');
    await A.evaluate("$('lobbyActions').querySelector('button').click(); true");
    await A.until("!$('idForm').hidden", 'identity form');
    await A.evaluate("$('idForm').requestSubmit(); true");
    await A.until("S.teams.length === 1", 'A captain');
    await V.evaluate("$('nick').value='Watcher'; $('joinBtn').click(); true");
    await V.until("$('app').hidden === false", 'V joined');
    B.s.emit('captain', { name: 'Tigers', color: '#a78bfa', emoji: '🐯' });
    await A.until("S.phase === 'live' && S.teams.length === 2 && $('pname').textContent !== '—'", 'live');
    await V.until("S.phase === 'live'", 'V live');
    await A.until("!$('playerCard').classList.contains('enter')", 'lot card slide-in settles', 3000);
    await sleep(200);

    const VIEWPORTS = [[320, 607], [320, 568], [360, 640], [390, 844]];
    const PANELS = [['none', null], ['squads', 'squads'], ['unsold', 'unsold'], ['chat', 'chat']];
    const priceHeights = [], sheetGeom = {};

    for (const [vw, vh] of VIEWPORTS) {
      await A.setViewport(vw, vh);
      await V.setViewport(vw, vh);
      for (const phase of ['live', 'paused']) {
        if (phase === 'paused') {
          // A pauses from the UI for the first two viewports (using up both of its pauses), then B pauses on its
          // socket so the third viewport still gets a paused pass and A's "Pause (0)" state is covered.
          const aCan = await A.evaluate("!$('pauseBtn').hidden && !$('pauseBtn').disabled");
          if (aCan) {
            await A.evaluate("$('pauseBtn').click(); true");
            await A.until("!$('pauseConfirm').hidden", 'pause confirm');
            await A.evaluate("$('pauseYes').click(); true");
          } else {
            B.s.emit('pause');
          }
          await A.until("!!S.paused", 'paused', 5000);
          await sleep(250);
        }
        for (const [pname, pane] of PANELS) {
          if (pane) {
            await A.evaluate(`document.querySelector('.tab[data-pane="${pane}"]').click(); true`);
            await A.until(`!$('sheet').hidden && $('pane${pane[0].toUpperCase()}${pane.slice(1)}').classList.contains('active')`, 'panel ' + pane);
          } else {
            await A.evaluate("typeof closeSheet === 'function' && closeSheet(); true");
            await sleep(60);
          }
          await sleep(160);
          const set = `${vw}x${vh} ${phase} ${pname}`;
          const m = await A.evaluate(MEASURE);
          const v = await V.evaluate(MEASURE);
          priceHeights.push({ set, h: m.pricePanel.h });
          if (pane) sheetGeom[`${vw}x${vh}|${pname}`] = { top: m.sheet.rect.t, h: m.sheet.rect.h, gapToLot: m.sheet.gapToLot, gapToTabs: m.sheet.gapToTabs };
          if (SHOT) await A.shot(`panels-${vw}x${vh}-${phase}-${pname}.png`);

          // --- page fit
          check(set, 'no page scroll', m.docH <= vh && m.docW <= vw, `docH=${m.docH} docW=${m.docW} vw=${vw} vh=${vh}`);
          check(set, 'live board not clipped', m.liveScroll <= m.liveClient + 1, `${m.liveScroll} > ${m.liveClient}`);

          // --- bug 1: paused -> the big bottom button is Resume for captains, spectators are told who paused
          if (phase === 'paused') {
            if (m.seat === 0) check(set, 'captain: BID button becomes Resume', m.bid.label === 'Resume', `label="${m.bid.label}" disabled=${m.bid.disabled}`);
            else check(set, 'spectator: BID shows Paused by <team>', /Paused by /.test(m.bid.label + ' ' + m.bid.hint), `label="${m.bid.label}" hint="${m.bid.hint}"`);
          } else {
            check(set, 'live: BID label is BID/+₹', /^BID/.test(m.bid.label), `label="${m.bid.label}"`);
          }

          // --- bug 2: price card fixed height, price left / status middle / ring right
          const row = m.priceRow.filter(x => x.id);
          const priceX = m.priceRow.find(x => x.id === 'price'), metaX = m.priceRow.find(x => x.id === 'priceMeta'), ringX = m.priceRow.find(x => x.id === 'ringWrap');
          if (priceX && metaX && ringX) check(set, 'price card order price < status < ring', priceX.l < metaX.l && metaX.l < ringX.l, JSON.stringify({ price: priceX.l, status: metaX.l, ring: ringX.l }));
          check(set, 'ring inside price card', !!m.ring && m.ring.b <= m.pricePanel.b + 1 && m.ring.r <= m.pricePanel.r + 1, JSON.stringify({ ring: m.ring, panel: m.pricePanel }));

          // --- bug 3: sheet spans price-card bottom to tabs, same height every time, covers reactions + buzz
          if (pane) {
            check(set, 'sheet starts at the lot card bottom', Math.abs(m.sheet.gapToLot) <= 1, `gap=${m.sheet.gapToLot}`);
            check(set, 'sheet ends at tabs', Math.abs(m.sheet.gapToTabs) <= 1, `gap=${m.sheet.gapToTabs}`);
            check(set, 'sheet covers reactions + live buzz', m.covers.react && m.covers.feed, JSON.stringify(m.covers));
          }

          // --- bug 4: Pause always shown to captains, disabled as "Pause (0)" when used up
          if (m.seat === 0) {
            check(set, 'captain sees a Pause control', !m.pause.hidden && /⏸|Pause/.test(m.pause.label + m.pause.aria), JSON.stringify(m.pause));
            if (m.pauses0 === 0) check(set, 'Pause (0) is disabled and marked', m.pause.disabled && (/\(0\)/.test(m.pause.title) || /no pauses/.test(String(m.pause.aria))), JSON.stringify(m.pause));
          } else {
            check(set, 'spectator has no Pause control', m.pause.hidden, JSON.stringify(m.pause));
          }

          // --- team row: name not clipped, YOU before the purse (the strip steps aside while a panel is open)
          if (m.teamsVisible) {
            check(set, 'team name not clipped', !m.team0.over, JSON.stringify({ text: m.team0.text, rect: m.team0.rect }));
            check(set, 'YOU sits on the same row as the purse', m.team0.youBeforePurse, JSON.stringify({ you: m.team0.you, purse: m.team0.purse }));
            check(set, 'YOU visible for the captain', m.seat !== 0 || m.team0.youVis, JSON.stringify(m.team0.you));
          } else {
            check(set, 'team strip hidden while a panel is open', !!pane, 'strip hidden with no panel open');
          }

          // --- bug 6: live buzz spans the whole content column (same width as the reaction row), Pause is in the header
          check(set, 'live buzz is full width', Math.abs(m.feed.l - m.react.l) <= 1 && Math.abs(m.feed.r - m.react.r) <= 1 && m.feed.w >= m.stageTop.w - 20, JSON.stringify({ feed: m.feed, react: m.react, stage: m.stageTop }));
          if (m.seat === 0) check(set, 'Pause lives in the header', m.pause.inHeader && !m.pause.inDock, JSON.stringify(m.pause));

          // --- targets + spectator parity
          check(set, 'tap targets >= 48px', m.small.length === 0, JSON.stringify(m.small));
          check(set, 'spectator layout matches', v.docH <= vh && v.docW <= vw && v.liveScroll <= v.liveClient + 1, JSON.stringify({ docH: v.docH, live: `${v.liveScroll}/${v.liveClient}` }));
        }
      }
      // leave paused state again
      if (await A.evaluate("!!S.paused")) {
        const ok = await A.evaluate("(() => { if (!$('bidBtn').disabled && /Resume/i.test($('bidBtn').textContent)) { $('bidBtn').click(); return true; } if (!$('resumeBtn').hidden) { $('resumeBtn').click(); return true; } return false; })()");
        if (ok) { try { await A.until("!S.paused", 'resumed after ' + vw, 6000); } catch (e) { console.log('  (resume failed: ' + e.message + ')'); } }
        await sleep(250);
      }
    }

    // --- cross-set invariants
    for (const [vw, vh] of VIEWPORTS) {
      const hs = priceHeights.filter(x => x.set.startsWith(vw + 'x' + vh)).map(x => x.h);
      const hMin = Math.min(...hs), hMax = Math.max(...hs);
      check(`${vw}x${vh}`, 'price card height never changes', hMax - hMin <= 1, `heights ${hMin}..${hMax} :: ${JSON.stringify(hs)}`);
    }
    // --- bug 2b: "GOING TWICE!" is reserved for: it cannot wrap or push the card around
    await A.setViewport(360, 640);
    await A.evaluate("typeof closeSheet === 'function' && closeSheet(); true");
    await sleep(120);
    const wide = await A.evaluate(`(() => {
      const pp = $('pricePanel'), meta = document.querySelector('.priceMeta'), call = $('call'), war = $('war'), lead = $('lead');
      const h = el => Math.round(el.getBoundingClientRect().height);
      const before = { panel: h(pp), meta: h(meta), leadTop: Math.round(lead.getBoundingClientRect().top), priceTop: Math.round($('price').getBoundingClientRect().top) };
      const prev = { call: call.textContent, callHidden: call.hidden, warHidden: war.hidden };
      call.textContent = 'GOING TWICE!'; call.hidden = false; war.hidden = false;
      const c = call.getBoundingClientRect(), m = meta.getBoundingClientRect(), w = war.getBoundingClientRect();
      const after = { panel: h(pp), meta: h(meta), leadTop: Math.round(lead.getBoundingClientRect().top), priceTop: Math.round($('price').getBoundingClientRect().top),
        callInside: c.left >= m.left - 1 && c.right <= m.right + 1, callH: h(call), warH: h(war), warBelowCall: w.top >= c.bottom - 1, warH2: Math.round(w.height), slotH: Math.round($('call').parentNode.getBoundingClientRect().height) };
      call.textContent = prev.call; call.hidden = prev.callHidden; war.hidden = prev.warHidden;
      return { before, after };
    })()`);
    check('matrix', 'space reserved for GOING TWICE! (no wrap, no move)', wide.after.panel === wide.before.panel && wide.after.meta === wide.before.meta && wide.after.leadTop === wide.before.leadTop && wide.after.priceTop === wide.before.priceTop && wide.after.callInside && wide.after.warBelowCall && wide.after.warH2 <= wide.after.slotH + 2, JSON.stringify(wide));
    for (const [vw, vh] of VIEWPORTS) {
      const g = ['squads', 'unsold', 'chat'].map(p => sheetGeom[`${vw}x${vh}|${p}`]).filter(Boolean);
      if (g.length === 3) {
        const tops = g.map(x => x.top), heights = g.map(x => x.h);
        check(`${vw}x${vh}`, 'all panels open at the same top/height', Math.max(...tops) - Math.min(...tops) <= 1 && Math.max(...heights) - Math.min(...heights) <= 1, JSON.stringify({ tops, heights }));
      }
    }
    check('matrix', 'team names capped at 18 chars', await A.evaluate("S.teams.every(t => t.name.length <= 18)"), await A.evaluate("JSON.stringify(S.teams.map(t => t.name))"));
    check('matrix', 'no console errors', errors.length === 0, errors.slice(0, 4).join(' | '));

    const failed = results.filter(r => !r.ok);
    console.log(`\nPANELS ${results.length - failed.length}/${results.length} checks passed`);
    if (errors.length) { console.log('--- console errors (' + errors.length + ')'); for (const e of errors.slice(0, 20)) console.log('  ' + e); }
    console.log(failed.length === 0 ? 'PANELS OK' : 'PANELS FAILED: ' + failed.length);
    process.exit(failed.length === 0 ? 0 : 1);
  } finally { await A.close(); await V.close(); try { B.s.close(); } catch (e) {} S.stop(); }
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
