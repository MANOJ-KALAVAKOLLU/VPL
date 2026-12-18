const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const { Server } = require('socket.io');
const store = require('./store');
const app = express();
// Serve the app shell / summary gzipped when the browser allows it (Node zlib only, no extra packages).
const gzCache = new Map();
function sendGzip(req, res, file, type) {
  if (!String(req.headers['accept-encoding'] || '').includes('gzip')) return false;
  try {
    const stat = fs.statSync(file);
    const key = file + ':' + stat.mtimeMs;
    let buf = gzCache.get(key);
    if (!buf) { buf = zlib.gzipSync(fs.readFileSync(file), { level: 9 }); gzCache.set(key, buf); }
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Length', buf.length);
    if (req.method === 'HEAD') { res.end(); return true; }
    res.end(buf); return true;
  } catch (e) { return false; }
}
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path === '/' || req.path === '/index.html') {
    if (sendGzip(req, res, path.join(__dirname, 'public', 'index.html'), 'text/html; charset=utf-8')) return;
  }
  if (req.path === '/summary.js') {
    if (sendGzip(req, res, path.join(__dirname, 'public', 'summary.js'), 'application/javascript; charset=utf-8')) return;
  }
  next();
});
app.use(express.json({ limit: '16kb' }));
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const io = new Server(server);

const BUDGET = 10000, MIN = 12, MAX = 15, FMAX = 8;
// Rules are fixed; the env overrides exist only so automated tests can run a full auction quickly.
const NEW_MS = +process.env.VPL_NEW_MS || 20000;
const BID_MS = +process.env.VPL_BID_MS || 10000;
const PAUSE_MS = +process.env.VPL_PAUSE_MS || 120000;
const CANCEL_MS = +process.env.VPL_CANCEL_MS || 300000;
// A paused auction can be resumed by the captain who is still there once the other one has been gone this long.
const RESUME_MS = +process.env.VPL_RESUME_MS || 120000;
// A lobby or auction where every captain is gone for this long resets itself.
const ABANDON_MS = +process.env.VPL_ABANDON_MS || 300000;
// "Next up" preview between players (the app default). Tests set VPL_PREVIEW_MS=0 for fast timers.
const PREVIEW_MS = process.env.VPL_PREVIEW_MS === undefined ? 3000 : Math.max(0, +process.env.VPL_PREVIEW_MS || 0);
// Short-squad picking: each turn lasts PICK_MS, then the cheapest eligible player is auto-picked for that captain.
const PICK_MS = process.env.VPL_PICK_MS === undefined ? 30000 : Math.max(0, +process.env.VPL_PICK_MS || 0);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_TTL = 8 * 3600e3;
const ADMIN_SECRET = crypto.randomBytes(32);
// Team identity choices. The first two are the default colours for Captain 1 and 2.
const COLORS = ['#2ee08b', '#ff7070', '#38bdf8', '#ffc928', '#a78bfa', '#fb923c', '#f472b6', '#f8fafc'];
const EMOJIS = ['🦁', '🐯', '🦈', '🐉', '🦅', '🔥', '⚡', '👑', '🚀', '🐺', '🦊', '🏏'];
const REACTIONS = ['🔥', '😂', '😱', '👏', '🤡'];
const REACT_GAP = 700, REACT_WINDOW = 4000, REACT_CAP = 4;
const clip = (v, n) => Array.from(String(v == null ? '' : v)).slice(0, n).join('');
const cleanName = (v, fallback) => { const n = clip(String(v == null ? '' : v).trim().replace(/\s+/g, ' '), 18).trim(); return n || fallback; };
// Payloads keep the raw role (e.g. "WK-BAT"); every surface that shows it renders "WK · BAT" through its own
// roleLabel — client cards/squads/unsold/pick in public/index.html, summary text + poster in public/summary.js,
// and the admin player list in public/admin.html.
const teamIdentity = (id, i, fallbackName) => {
  const x = id && typeof id === 'object' ? id : {};
  return { name: cleanName(x.name, fallbackName), color: COLORS.includes(x.color) ? x.color : COLORS[i % COLORS.length], emoji: EMOJIS.includes(x.emoji) ? x.emoji : EMOJIS[i % 2] };
};
const chat = [];
let A, timer, dropTimer, pickTimer;
const fresh = () => ({ phase: 'lobby', teams: [], queue: [], unsold: [], round: 1, cur: null, preview: null, price: 0, lead: null, paused: null, pausedFor: null, left: 0, end: 0, pauseEnd: 0, duration: 0, bids: 0, lot: 0, pickTurn: null, pickEnd: 0, pickDuration: 0, soldLog: [] });
A = fresh();

const inc = p => p <= 200 ? 10 : p <= 500 ? 25 : p <= 1000 ? 50 : p <= 2000 ? 100 : p <= 5000 ? 200 : 500;
const nextPrice = () => A.lead === null ? A.cur.base : A.price + inc(A.price);
const spent = t => t.squad.reduce((s, p) => s + p.price, 0);
// Max bid = purse - (slots still needed to reach 12, minus 1) x ₹100.
// The reserve keeps ₹100 back for every remaining slot after this one: ₹8,900 at the start.
const MIN_SLOT_COST = 100;
const maxBid = t => {
  const budget = BUDGET - spent(t);
  const need = Math.max(0, MIN - t.squad.length);
  return Math.max(0, budget - Math.max(0, need - 1) * MIN_SLOT_COST);
};
const fits = (t, p, price) => t.squad.length < MAX && price <= maxBid(t) && !(p.foreign && t.squad.filter(x => x.foreign).length >= FMAX);
const shuffle = a => a.map(x => [Math.random(), x]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
const order = list => shuffle([...new Set(list.map(p => p.role))]).flatMap(r => shuffle(list.filter(p => p.role === r)));
// Everything sent to clients goes through pub(): internal ids never leave the server.
const pub = p => p && ({ name: p.name, role: p.role, foreign: p.foreign, base: p.base,
  nickname: p.nickname || '', experience: p.experience || '', performance: p.performance || '', skills: p.skills || '',
  ...(p.price === undefined ? {} : { price: p.price }) });

function view() {
  const now = Date.now();
  const next = A.cur ? nextPrice() : 0;
  return { phase: A.phase, round: A.round, cur: pub(A.cur), preview: A.preview || null, price: A.price, lead: A.lead, paused: A.paused, bids: A.bids || 0, lot: A.lot || 0,
    // canResume: the pause may be lifted (everyone is here, or the missing captain has been gone for RESUME_MS).
    pausedFor: A.pausedFor || null,
    canResume: !!(A.paused && !A.teams.some(t => !t.online && Date.now() - (t.since || 0) < RESUME_MS)),
    soldLog: A.soldLog, awards: A.phase === 'done' ? computeAwards() : null, pickTurn: A.phase === 'pick' ? A.pickTurn : null,
    // Pick-phase clock: the picker has pickDuration ms, then the cheapest eligible player is auto-picked.
    pickLeft: A.phase === 'pick' && A.pickEnd ? Math.max(0, A.pickEnd - now) : null, pickDuration: A.pickDuration || 0,
    left: A.left, remaining: A.queue.length, unsold: A.unsold.map(pub), endsIn: A.paused ? A.left : Math.max(0, A.end - now),
    pauseLeft: A.paused && A.pauseEnd ? Math.max(0, A.pauseEnd - now) : null,
    duration: A.duration || 0,
    next,
    teams: A.teams.map((t, i) => {
      const o = A.teams[1 - i];
      const can = !!A.cur && !A.paused && fits(t, A.cur, next);
      const foreignCount = t.squad.filter(x => x.foreign).length;
      let why = '';
      if (A.cur && A.phase === 'live') {
        if (A.paused) why = 'paused';
        else if (A.lead === i) why = 'leading';
        else if (t.squad.length >= MAX) why = 'squad_full';
        else if (A.cur.foreign && foreignCount >= FMAX) why = 'foreign';
        else if (next > BUDGET - spent(t)) why = 'purse';
        else if (next > maxBid(t, A.cur)) why = 'reserve';
        else if (!can) why = 'limit';
      }
      return { name: t.name, cap: t.cap || t.name, color: t.color || COLORS[i], emoji: t.emoji || EMOJIS[i % 2], online: t.online, pauses: t.pauses, squad: t.squad.map(pub), budget: BUDGET - spent(t),
        max: A.cur ? Math.max(0, maxBid(t, A.cur)) : Math.max(0, BUDGET - spent(t)),
        can, why, squadCount: t.squad.length, foreignCount, need: Math.max(0, MIN - t.squad.length), slots: Math.max(0, MAX - t.squad.length),
        pickable: A.phase === 'pick' && A.pickTurn === i && t.squad.length < MIN ? A.unsold.filter(p => fits(t, p, p.base)).map(p => p.name) : [],
        opponent: o ? { online: o.online, cancelIn: o.online ? 0 : Math.max(0, Math.ceil((CANCEL_MS - (now - (o.since || now))) / 1000)) } : null };
    }) };
}
function computeAwards() {
  const log = A.soldLog || [];
  if (!log.length) return null;
  let cost = log[0], bar = log[0], war = log[0];
  for (const x of log) {
    if (x.price > cost.price) cost = x;
    const xr = x.base / Math.max(1, x.price), br = bar.base / Math.max(1, bar.price);
    if (xr > br + 1e-9 || (Math.abs(xr - br) <= 1e-9 && x.base > bar.base)) bar = x;
    if (x.bids > war.bids) war = x;
  }
  const pick = x => ({ name: x.name, team: x.team, teamIndex: x.teamIndex, color: x.color, emoji: x.emoji, price: x.price, base: x.base, bids: x.bids, role: x.role, foreign: x.foreign });
  return { costliest: pick(cost), bargain: pick(bar), war: pick(war) };
}
const push = () => io.emit('state', view());
function clearChat() { chat.length = 0; io.emit('history', []); }
function say(from, text) {
  const m = { from, text };
  chat.push(m); if (chat.length > 100) chat.shift();
  io.emit('chat', m);
}
function arm(ms, total = ms) { clearTimeout(timer); A.duration = total; A.end = Date.now() + ms; timer = setTimeout(sell, ms); }

function next() {
  A.lead = null; A.cur = null;
  if (A.teams.every(t => t.squad.length >= MAX)) return finish();
  if (!A.queue.length && A.round === 1) { A.round = 2; A.queue = order(A.unsold); A.unsold = []; }
  if (!A.queue.length) return finish();
  // Between players: a short "next up" preview (name only — the rest of the order stays secret) so the room has
  // a beat before bidding reopens. PREVIEW_MS=0 skips it (fast tests).
  if (PREVIEW_MS > 0 && (A.lot || 0) > 0) {
    A.preview = pub(A.queue[0]);
    clearTimeout(timer);
    A.duration = PREVIEW_MS; A.left = PREVIEW_MS; A.end = Date.now() + PREVIEW_MS;
    timer = setTimeout(startLot, PREVIEW_MS);
    push();
    return;
  }
  startLot();
}
function startLot() {
  A.preview = null;
  A.cur = A.queue.shift(); A.price = A.cur.base; A.bids = 0; A.lot = (A.lot || 0) + 1; arm(NEW_MS); push();
}
function sell() {
  if (A.lead === null) {
    A.unsold.push(A.cur); say('VPL', `${A.cur.name} unsold`);
    io.emit('unsold', { name: A.cur.name, base: A.cur.base });
  } else {
    const tm = A.teams[A.lead];
    tm.squad.push({ ...A.cur, price: A.price });
    A.soldLog.push({ name: A.cur.name, team: tm.name, teamIndex: A.lead, color: tm.color, emoji: tm.emoji, price: A.price, base: A.cur.base, bids: A.bids || 0, role: A.cur.role, foreign: A.cur.foreign });
    say('VPL', `SOLD! ${A.cur.name} to ${tm.name} for ₹${A.price}`);
    io.emit('sold', { name: A.cur.name, team: tm.name, teamIndex: A.lead, color: tm.color, emoji: tm.emoji, price: A.price });
  }
  next();
}
let saving = Promise.resolve();
function recordAuction() {
  const summary = { round: A.round, teams: A.teams.map(t => ({ name: t.name, cap: t.cap || t.name, color: t.color || '', emoji: t.emoji || '', spent: spent(t), remaining: BUDGET - spent(t), squad: t.squad.map(pub) })), unsold: A.unsold.map(p => p.name) };
  saving = (async () => {
    try { await store.saveAuction(summary); }
    catch (e) { console.error('Could not save finished auction:', e.message); }
  })();
}
// Short-squad picking: captains take turns (skipping anyone full, blocked or offline), at base price.
function canPickTeam(i) {
  const t = A.teams[i];
  return !!t && t.squad.length < MIN && A.unsold.some(p => fits(t, p, p.base));
}
function nextPickTurn(from) {
  const order = from == null ? [0, 1] : [1 - from, from];
  for (const i of order) if (A.teams[i] && A.teams[i].online && canPickTeam(i)) return i;
  for (const i of order) if (canPickTeam(i)) return i;
  return null;
}
function armPick(i) {
  clearTimeout(pickTimer);
  A.pickTurn = i;
  A.pickEnd = (PICK_MS > 0 && i != null) ? Date.now() + PICK_MS : 0;
  A.pickDuration = (PICK_MS > 0 && i != null) ? PICK_MS : 0;
  if (PICK_MS > 0 && i != null) pickTimer = setTimeout(() => { if (A.phase === 'pick' && A.pickTurn != null) autoPick(A.pickTurn); }, PICK_MS);
}
// 30 seconds up (or the picker is gone): take the cheapest eligible player for whoever holds the turn.
function autoPick(i) {
  if (A.phase !== 'pick' || A.pickTurn !== i) return false;
  const t = A.teams[i];
  if (!canPickTeam(i)) { afterPick(i); return false; }
  const p = A.unsold.filter(x => fits(t, x, x.base)).slice().sort((a, b) => a.base - b.base || String(a.name).localeCompare(String(b.name)))[0];
  t.squad.push({ ...p, price: p.base });
  A.soldLog.push({ name: p.name, team: t.name, teamIndex: i, color: t.color, emoji: t.emoji, price: p.base, base: p.base, bids: 0, role: p.role, foreign: p.foreign, auto: true });
  A.unsold = A.unsold.filter(x => x !== p);
  say('VPL', `${t.name} auto-picked ${p.name} (base ₹${p.base})`);
  afterPick(i);
  return true;
}
function afterPick(by) {
  const nxt = nextPickTurn(by);
  if (nxt === null) { finish(); return; }
  armPick(nxt); push();
}
// Short teams pick unsold players at base price; otherwise the auction is over.
function finish() {
  clearTimeout(timer); clearTimeout(dropTimer); A.cur = null; A.preview = null; A.paused = null; A.pausedFor = null; A.pauseEnd = 0;
  // Lots still waiting when the auction stops (e.g. both squads just filled) stay listed as unsold, so the
  // final summary and poster account for every player in the roster exactly once.
  if (A.queue.length) { A.unsold.push(...A.queue); A.queue = []; }
  const short = A.teams.some(t => t.squad.length < MIN && A.unsold.some(p => fits(t, p, p.base)));
  A.phase = short ? 'pick' : 'done';
  if (short) armPick(nextPickTurn(null)); else { clearTimeout(pickTimer); A.pickTurn = null; A.pickEnd = 0; A.pickDuration = 0; }
  push();
  if (!short) recordAuction();
}
function pause(by, auto) {
  if (A.phase !== 'live' || A.paused || A.preview) return;   // never pause the 3s "next up" preview
  A.left = Math.max(0, A.end - Date.now()); clearTimeout(timer); A.paused = by; A.pausedFor = null;
  A.pauseEnd = auto ? Date.now() + PAUSE_MS : 0;
  clearTimeout(dropTimer);
  // Auto pauses lift after PAUSE_MS; a disconnect pause re-checks when the grace period (RESUME_MS) is over, so a
  // captain who is still there can resume and the auction never waits forever on someone who left.
  dropTimer = setTimeout(resume, auto ? PAUSE_MS : RESUME_MS);
  say('VPL', `Paused: ${by}`); push();
}
function resume() {
  if (!A.paused) return;
  // A pause never auto-resumes while a captain is offline — but after RESUME_MS the captain who is still there
  // may take over, so a gone opponent can not freeze the auction forever.
  const off = A.teams.find(t => !t.online && Date.now() - (t.since || 0) < RESUME_MS);
  if (off) {
    clearTimeout(dropTimer);
    A.pauseEnd = 0;
    // Re-check when the grace period runs out so the state (and the other captain's Resume) is pushed.
    const waited = Date.now() - (off.since || Date.now());
    dropTimer = setTimeout(resume, Math.max(250, RESUME_MS - waited));
    if (A.pausedFor !== off.name) { A.pausedFor = off.name; push(); }
    return;
  }
  clearTimeout(dropTimer); A.paused = null; A.pausedFor = null; A.pauseEnd = 0; arm(A.left, A.duration || A.left); say('VPL', 'Resumed'); push();
}
function reset() { clearTimeout(timer); clearTimeout(dropTimer); clearTimeout(pickTimer); clearChat(); A = fresh(); resync(); push(); }
function resync() {
  io.sockets.sockets.forEach(sock => {
    if (sock.data.token) sock.emit('me', { seat: A.teams.findIndex(t => t.token === sock.data.token) });
  });
}

io.on('connection', s => {
  let me = null, last = 0, chatTimes = [], reactLast = 0, reactTimes = [];
  const seat = () => me ? A.teams.findIndex(t => t.token === me.token) : -1;
  s.on('join', ({ name, token } = {}) => {
    if (me) return;
    // Clip by code point so an emoji at position 20 is never split into a broken surrogate.
    name = clip(String(name || '').trim().replace(/\s+/g, ' '), 20).trim();
    token = String(token || '');
    if (!name || !token) return;
    me = { name, token }; s.data.token = token;
    const i = seat();
    if (i >= 0) {
      A.teams[i].online = true; A.teams[i].since = 0; resync();
      if (A.pausedFor === A.teams[i].name) A.pausedFor = null;
      // Rejoining during pick phase keeps the current turn if it is still playable (a rejoin never steals
      // the turn from the other captain); otherwise the turn moves to whoever can pick.
      if (A.phase === 'pick' && !(A.pickTurn != null && A.teams[A.pickTurn] && A.teams[A.pickTurn].online && canPickTeam(A.pickTurn))) {
        const nxt = nextPickTurn(A.pickTurn);
        if (nxt === null) { finish(); s.emit('history', chat); return; }
        armPick(nxt);
      }
    } else s.emit('me', { seat: -1 });
    s.emit('history', chat); s.emit('roster', store.listPublic()); push();
  });
  s.on('captain', id => {
    if (!me || A.phase !== 'lobby' || seat() >= 0 || A.teams.length >= 2) return;
    const x = teamIdentity(id, A.teams.length, me.name);
    A.teams.push({ name: x.name, cap: me.name, color: x.color, emoji: x.emoji, token: me.token, online: true, pauses: 2, squad: [], since: 0 });
    s.emit('me', { seat: A.teams.length - 1 });
    if (A.teams.length === 2) {
      const caps = A.teams.map(t => t.name.toLowerCase());
      clearChat();
      A.queue = order(store.list().filter(p => !caps.includes(p.name.toLowerCase())));
      A.phase = 'live'; next();
    } else push();
  });
  // A waiting captain can still change team name, colour or emoji while the lobby is open.
  s.on('identity', id => {
    const i = seat();
    if (!me || i < 0 || A.phase !== 'lobby' || A.teams.length >= 2) return;
    const x = teamIdentity(id, i, me.name);
    Object.assign(A.teams[i], { name: x.name, color: x.color, emoji: x.emoji });
    push();
  });
  s.on('bid', (price, a, b) => {
    const done = r => { const ack = typeof a === 'function' ? a : b; if (typeof ack === 'function') ack(r); };
    // Overloads: bid(price, ack) from older clients/tests, bid(price, lot, ack) from the app (lot token stops
    // a tap meant for the previous player from landing on the next one).
    const lot = typeof a === 'number' && Number.isFinite(a) ? a : null;
    const i = seat();
    if (i < 0) return done({ ok: false, reason: 'spectator' });
    if (A.phase !== 'live' || A.paused || !A.cur) return done({ ok: false, reason: A.paused ? 'paused' : 'closed' });
    // A bid at 0s (timer already elapsed) never rescues or lands on the next lot.
    if (A.end && Date.now() >= A.end) return done({ ok: false, reason: 'closed' });
    if (lot !== null && lot !== A.lot) return done({ ok: false, reason: 'stale' });
    if (A.lead === i) return done({ ok: false, reason: 'leading' });
    if (price !== nextPrice()) return done({ ok: false, reason: 'stale' });
    if (!fits(A.teams[i], A.cur, price)) return done({ ok: false, reason: 'limit' });
    A.price = price; A.lead = i; A.bids = (A.bids || 0) + 1; arm(BID_MS); push();
    done({ ok: true });
  });
  s.on('pause', () => {
    const i = seat();
    if (i < 0 || A.paused || A.phase !== 'live' || !A.teams[i].pauses) return;
    A.teams[i].pauses--; pause(A.teams[i].name, true);
  });
  s.on('resume', () => { if (seat() >= 0 && A.teams.every(t => t.online)) resume(); });
  s.on('pick', name => {
    const i = seat(), t = A.teams[i], p = A.unsold.find(x => x.name === String(name));
    if (A.phase !== 'pick' || !t || A.pickTurn !== i || !p || t.squad.length >= MIN || !fits(t, p, p.base)) return;
    t.squad.push({ ...p, price: p.base });
    A.soldLog.push({ name: p.name, team: t.name, teamIndex: i, color: t.color, emoji: t.emoji, price: p.base, base: p.base, bids: 0, role: p.role, foreign: p.foreign });
    A.unsold = A.unsold.filter(x => x !== p);
    afterPick(i);
  });
  s.on('cancel', () => {
    const i = seat();
    if (i < 0) return;
    const other = A.teams[1 - i];
    if (A.phase === 'done' || (other && !other.online && Date.now() - other.since >= CANCEL_MS)) reset();
  });
  s.on('chat', text => {
    const now = Date.now();
    // 700ms between messages plus a burst cap (6 per 8s) so a held Enter key cannot flood everyone.
    if (!me || now - last < 700) return;
    chatTimes = chatTimes.filter(t => now - t < 8000);
    if (chatTimes.length >= 6) return;
    last = now; chatTimes.push(now);
    text = clip(String(text || '').trim(), 200);
    if (text) say(me.name, text);
  });
  // One-tap reactions: validated emoji, 700ms per-socket gap and a short burst cap.
  s.on('react', emoji => {
    if (!me || !REACTIONS.includes(emoji)) return;
    const now = Date.now();
    if (now - reactLast < REACT_GAP) return;
    reactTimes = reactTimes.filter(t => now - t < REACT_WINDOW);
    if (reactTimes.length >= REACT_CAP) return;
    reactLast = now; reactTimes.push(now);
    const i = seat();
    const color = i >= 0 ? (A.teams[i].color || COLORS[i % COLORS.length])
      : COLORS[[...me.name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
    io.emit('reaction', { emoji, from: me.name, color });
  });
  s.on('disconnect', () => {
    if (!me || [...io.sockets.sockets.values()].some(x => x.data.token === me.token)) return;
    const i = seat();
    if (i < 0) return;
    A.teams[i].online = false; A.teams[i].since = Date.now();
    if (A.phase === 'lobby') { A.teams.splice(i, 1); resync(); return push(); }
    if (A.phase === 'live' && !A.paused) return pause(A.teams[i].name, false);
    if (A.phase === 'pick') {
      const cur = A.pickTurn;
      const nxt = nextPickTurn(cur);
      if (nxt === null) return finish();
      if (nxt !== cur) armPick(nxt);      // the turn moved on: restart the pick clock for the new picker
    }
    push();
  });
});
// Housekeeping: a lobby or auction where every captain has been gone for ABANDON_MS resets itself, so the next
// group never walks into someone else's abandoned game (and a restart/reconnect shows a clean lobby).
const HOUSE_MS = Math.max(500, Math.min(15000, Math.round(ABANDON_MS / 3)));
setInterval(() => {
  if (!A.teams.length) return;
  const allGone = A.teams.every(t => !t.online);
  if (!allGone) return;
  const oldest = Math.min(...A.teams.map(t => Date.now() - (t.since || Date.now())));
  if (oldest < ABANDON_MS) return;
  console.log(A.phase === 'lobby' ? 'Resetting abandoned lobby' : 'Resetting abandoned auction');
  reset();
}, HOUSE_MS);

// ---------- admin (password protected) ----------
const sign = exp => crypto.createHmac('sha256', ADMIN_SECRET).update(String(exp)).digest('base64url');
const adminCookie = req => (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('vpl_admin='))?.slice(10) || '';
function isAdmin(req) {
  const v = adminCookie(req); if (!v) return false;
  const i = v.indexOf('.'); if (i < 0) return false;
  const exp = v.slice(0, i), sig = v.slice(i + 1);
  if (!/^\d+$/.test(exp) || +exp < Date.now()) return false;
  const a = Buffer.from(sig), b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const auth = (req, res, next) => isAdmin(req) ? next() : res.status(401).json({ error: 'Not signed in' });
const busy = () => A.phase === 'live' || A.phase === 'pick';

app.get('/admin', (req, res) => {
  // Admin is off unless the server was started with ADMIN_PASSWORD.
  if (!ADMIN_PASSWORD) return res.status(503).type('html').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin disabled</title></head><body style="font:16px system-ui;background:#0f3d2e;color:#fff;padding:24px;line-height:1.5"><h1 style="font-size:20px">Admin disabled</h1><p>Start the server with the <code>ADMIN_PASSWORD</code> environment variable to manage players.</p><p style="color:#9fc9b6">Example: <code>ADMIN_PASSWORD=your-secret node server.js</code></p></body></html>');
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});
app.post('/api/admin/login', (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: 'Admin is disabled: set ADMIN_PASSWORD' });
  const given = crypto.createHash('sha256').update(String((req.body && req.body.password) || '')).digest();
  const want = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  if (!crypto.timingSafeEqual(given, want)) return setTimeout(() => res.status(401).json({ error: 'Wrong password' }), 300);
  const exp = Date.now() + ADMIN_TTL;
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `vpl_admin=${exp}.${sign(exp)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ADMIN_TTL / 1000}${secure ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'vpl_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/admin/me', auth, (req, res) => res.json({ ok: true }));
app.get('/api/admin/players', auth, (req, res) => res.json({ players: store.listPublic() }));
app.get('/api/admin/auctions', auth, async (req, res) => {
  try { await saving; res.json({ auctions: await store.listAuctions(10) }); }
  catch (e) { console.error(e); res.status(500).json({ error: 'Could not load auctions' }); }
});
app.post('/api/admin/players', auth, async (req, res) => {
  if (busy()) return res.status(409).json({ error: 'Auction in progress — try again after it finishes' });
  try {
    const r = await store.add(req.body);
    if (r.error) return res.status(r.status).json({ error: r.error });
    io.emit('roster', store.listPublic());
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not save player' }); }
});
app.put('/api/admin/players', auth, async (req, res) => {
  if (busy()) return res.status(409).json({ error: 'Auction in progress — try again after it finishes' });
  try {
    const r = await store.edit(req.body && req.body.original, req.body);
    if (r.error) return res.status(r.status).json({ error: r.error });
    io.emit('roster', store.listPublic());
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not save changes' }); }
});
app.delete('/api/admin/players', auth, async (req, res) => {
  if (busy()) return res.status(409).json({ error: 'Auction in progress — try again after it finishes' });
  try {
    const r = await store.remove(req.query.name);
    if (r.error) return res.status(r.status).json({ error: r.error });
    io.emit('roster', store.listPublic());
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not remove player' }); }
});

store.init(process.env.DATABASE_URL)
  .then(() => server.listen(process.env.PORT || 3000, () => console.log('VPL running' + (store.usingDb() ? ' (Postgres)' : ' (in-memory)'))))
  .catch(e => { console.error('Startup failed:', e.message); process.exit(1); });
