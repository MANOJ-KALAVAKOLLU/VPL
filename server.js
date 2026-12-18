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

const BUDGET = 10000;
// Fixed competition rules: each captain must buy at least MIN and may hold at most MAX players, with at most
// FMAX overseas players. (These were briefly derived from the roster; restored to the fixed 12 / 15 / 8.)
const MIN = 12, MAX = 15, FMAX = 8;
const TEAMS = 2;   // the auction is always two captains
const rosterSize = () => store.list().length;
// Kept as functions so the rest of the server (and the client state) reads one place for the limits.
const maxSquad = () => MAX;
const minSquad = () => MIN;
const foreignMax = () => FMAX;
const resetSquadLimits = () => {};   // limits are constant now; kept for the admin/auction call sites
// Rules are fixed; the env overrides exist only so automated tests can run a full auction quickly.
const NEW_MS = +process.env.VPL_NEW_MS || 20000;
const BID_MS = +process.env.VPL_BID_MS || 10000;
// A captain pause freezes the clock and auto-ends after this long (90s). Pausing is unlimited.
const PAUSE_MS = +process.env.VPL_PAUSE_MS || 90000;
// Presence is server-owned. The auction clock never depends on presence — only a captain pause freezes it.
// A dropped seat keeps its "online" badge for a short grace (no flicker), counts as "away" (seat held) until
// SEAT_OPEN_MS, and is then "open" (up for grabs). Two captains both away for BOTH_AWAY_MS ends the auction
// with a partial save; anyone may then start a fresh auction.
const AWAY_MS = Math.max(0, +(process.env.VPL_AWAY_MS || 15000) || 15000);
const SEAT_OPEN_MS = Math.max(1000, +(process.env.VPL_SEAT_OPEN_MS || 120000) || 120000);
const BOTH_AWAY_MS = Math.max(1000, +(process.env.VPL_BOTH_AWAY_MS || 180000) || 180000);
// Seat takeover: the other captain approves a claim within this window, otherwise it auto-approves.
const TAKE_APPROVE_MS = Math.max(1000, +(process.env.VPL_TAKE_APPROVE_MS || 20000) || 20000);
// A lobby where every captain has been gone for this long resets itself.
const ABANDON_MS = +process.env.VPL_ABANDON_MS || 300000;
// Short beat after SOLD/UNSOLD while the next player's card is already on screen. The spec caps this at 2s;
// existing test envs can set VPL_PREVIEW_MS=0 to skip it. PPL_TRANSITION_MS is the preferred override.
const TRANSITION_MS = process.env.PPL_TRANSITION_MS !== undefined ? Math.max(0, Math.min(2000, +process.env.PPL_TRANSITION_MS || 0))
  : process.env.VPL_PREVIEW_MS !== undefined ? Math.max(0, Math.min(2000, +process.env.VPL_PREVIEW_MS || 0))
  : 2000;
// Short-squad picking: each turn lasts PICK_MS, then the cheapest eligible player is auto-picked for that captain.
const PICK_MS = process.env.VPL_PICK_MS === undefined ? 30000 : Math.max(0, +process.env.VPL_PICK_MS || 0);
// Fair captain queue: offered captains have 60s to confirm (by entering their identity) or skip.
const CONFIRM_MS = Math.max(100, +(process.env.PPL_CONFIRM_MS || process.env.VPL_CONFIRM_MS || 60000) || 60000);
// Results snapshots stay available as "Last results" for 30 minutes.
const RESULT_TTL_MS = Math.max(1000, +(process.env.PPL_RESULT_TTL_MS || process.env.VPL_RESULT_TTL_MS || 30 * 60 * 1000) || 30 * 60 * 1000);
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
const freeChoice = (list, start, taken) => {
  for (let k = 0; k < list.length; k++) {
    const v = list[(start + k) % list.length];
    if (!taken.has(v)) return v;
  }
  return list[start % list.length];
};
// Sanitize the requested identity. Invalid/missing fields fall back to a free default; valid but
// already-taken fields are kept in wantColor/wantEmoji so the socket handlers can reject them.
const teamIdentity = (id, i, fallbackName, takenColors = new Set(), takenEmojis = new Set()) => {
  const x = id && typeof id === 'object' ? id : {};
  const wantColor = COLORS.includes(x.color) ? x.color : '';
  const wantEmoji = EMOJIS.includes(x.emoji) ? x.emoji : '';
  return {
    name: cleanName(x.name, fallbackName),
    color: wantColor || freeChoice(COLORS, i % COLORS.length, takenColors),
    emoji: wantEmoji || freeChoice(EMOJIS, i % 2, takenEmojis),
    wantColor, wantEmoji
  };
};
const chat = [];
let chatSeq = 0;
let A, timer, dropTimer, pickTimer, offerTimer, takeTimer;
// Fair captain rotation survives auctions. Entries are kept in queue order; captains are appended at the back
// when an auction finishes and only become eligible again once they actually tap Join Lobby / Join queue.
let fairQueue = [];
let lobbyId = 1;
const fairOffers = new Map();       // token -> offer deadline
let lastResult = null;              // frozen result snapshot
let lastResultAt = 0;
const fresh = () => ({ phase: 'lobby', teams: [], queue: [], unsold: [], round: 1, cur: null, preview: null, opening: false, lockUntil: 0, price: 0, lead: null, paused: null, pausedBy: null, pausedFor: null, left: 0, end: 0, pauseEnd: 0, duration: 0, bids: 0, lot: 0, pickTurn: null, pickEnd: 0, pickDuration: 0, soldLog: [], resolved: [], liveMs: 0, liveSince: 0, resolvedLots: 0, resolvedAtMs: 0, takeover: null, bothAwaySince: 0 });
A = fresh();

const inc = p => p <= 200 ? 10 : p <= 500 ? 25 : p <= 1000 ? 50 : p <= 2000 ? 100 : p <= 5000 ? 200 : 500;
const nextPrice = () => A.lead === null ? A.cur.base : A.price + inc(A.price);
const spent = t => t.squad.reduce((s, p) => s + p.price, 0);
// Max bid = purse - (slots still needed to reach 12, minus 1) x ₹100.
// The reserve keeps ₹100 back for every remaining slot after this one: ₹8,900 at the start.
const MIN_SLOT_COST = 100;
const maxBid = t => {
  const budget = BUDGET - spent(t);
  const need = Math.max(0, minSquad() - t.squad.length);
  return Math.max(0, budget - Math.max(0, need - 1) * MIN_SLOT_COST);
};
const fits = (t, p, price) => t.squad.length < MAX && price <= maxBid(t) && !(p.foreign && t.squad.filter(x => x.foreign).length >= FMAX);
// Informational only: how many overseas players the current roster has (shown in the state/logs).
function rosterForeignCount() { return store.list().reduce((n, p) => n + (p.foreign ? 1 : 0), 0); }
const shuffle = a => a.map(x => [Math.random(), x]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
const order = list => shuffle([...new Set(list.map(p => p.role))]).flatMap(r => shuffle(list.filter(p => p.role === r)));
// Legacy data used plain WK; the app now only knows WK-BAT, so normalize on the way out as a last guard.
const normRole = r => r === 'WK' ? 'WK-BAT' : r;
// Everything sent to clients goes through pub(): internal ids never leave the server.
const pub = p => p && ({ name: p.name, role: normRole(p.role), foreign: p.foreign, base: p.base,
  nickname: p.nickname || '', experience: p.experience || '', performance: p.performance || '', skills: p.skills || '',
  ...(p.price === undefined ? {} : { price: p.price }) });

// Active auction time (pauses excluded) and the average seconds per resolved lot, used for the time-left estimate.
function liveElapsed(now = Date.now()) {
  return (A.liveMs || 0) + (A.liveSince ? Math.max(0, now - A.liveSince) : 0);
}
function finishLiveClock() {
  if (A.liveSince) { A.liveMs = (A.liveMs || 0) + Math.max(0, Date.now() - A.liveSince); A.liveSince = 0; }
}
// Seat presence is derived from the raw connection flag plus how long the seat has been offline:
// online (or a short grace window), away (seat still held), open (past SEAT_OPEN_MS or explicitly left).
function teamState(t, now = Date.now()) {
  if (!t || t.left) return 'open';
  if (t.online) return 'online';
  const off = now - (t.since || now);
  if (off < AWAY_MS) return 'online';   // short grace so a blink does not show as "away"
  if (off < SEAT_OPEN_MS) return 'away';
  return 'open';
}
const offlineFor = (t, now = Date.now()) => (!t || t.online || !t.since) ? 0 : Math.max(0, now - t.since);
const seatOfToken = token => token ? A.teams.findIndex(t => t.token === token) : -1;
function viewerList(sock) {
  const out = [];
  for (const x of io.sockets.sockets.values()) {
    const tok = x.data && x.data.token;
    if (!tok || seatOfToken(tok) >= 0) continue;
    out.push({ sid: x.id, name: (x.data && x.data.name) || 'Fan', you: x === sock });
  }
  return out;
}
function view(sock) {
  const now = Date.now();
  const next = A.cur ? nextPrice() : 0;
  const elapsedMs = liveElapsed(now);
  return { phase: A.phase, lobbyId, round: A.round, cur: pub(A.cur), preview: null, opening: !!A.opening, openIn: A.opening ? Math.max(0, A.end - now) : 0,
    transitionMs: TRANSITION_MS, bidOpen: !A.opening, price: A.price, lead: A.lead, paused: A.paused, pausedBy: A.paused ? A.pausedBy : null, bids: A.bids || 0, lot: A.lot || 0,
    awayMs: AWAY_MS, seatOpenMs: SEAT_OPEN_MS, takeApproveMs: TAKE_APPROVE_MS, bothAwayMs: BOTH_AWAY_MS,
    foreignMax: foreignMax(), foreignPool: rosterForeignCount(), minSquad: minSquad(), maxSquad: maxSquad(), rosterSize: rosterSize(),
    elapsedMs, resolvedLots: A.resolvedLots || 0, avgPlayerMs: A.resolvedLots ? Math.round((A.resolvedAtMs || 0) / A.resolvedLots) : null,
    // Either captain may resume at any time (pausing is unlimited) and a pause also auto-ends after 90s.
    pausedFor: A.pausedFor || null,
    canResume: !!A.paused,
    // Seat takeover proposal: any captain may approve, and it auto-approves when the window runs out.
    takeover: A.takeover ? { seat: A.takeover.seat, byName: A.takeover.byName, until: A.takeover.until, left: Math.max(0, A.takeover.until - now), you: !!(sock && sock.data && A.takeover.byToken === sock.data.token) } : null,
    viewers: viewerList(sock),
    soldLog: A.soldLog, awards: A.phase === 'done' ? (lastResult ? lastResult.awards : computeAwards()) : null, result: A.phase === 'done' ? lastResult : null,
    pickTurn: A.phase === 'pick' ? A.pickTurn : null,
    // Pick-phase clock: the picker has pickDuration ms, then the cheapest eligible player is auto-picked.
    pickLeft: A.phase === 'pick' && A.pickEnd ? Math.max(0, A.pickEnd - now) : null, pickDuration: A.pickDuration || 0,
    left: A.left, remaining: A.queue.length, unsold: A.unsold.map(pub), endsIn: A.paused ? A.left : Math.max(0, A.end - now),
    pauseLeft: A.paused && A.pauseEnd ? Math.max(0, A.pauseEnd - now) : null,
    duration: A.duration || 0,
    next,
    teams: A.teams.map((t, i) => {
      const o = A.teams[1 - i];
      const can = !!A.cur && !A.paused && !A.opening && fits(t, A.cur, next);
      const foreignCount = t.squad.filter(x => x.foreign).length;
      let why = '';
      if (A.cur && A.phase === 'live') {
        if (A.opening) why = 'opening';
        else if (A.paused) why = 'paused';
        else if (A.lead === i) why = 'leading';
        else if (t.squad.length >= maxSquad()) why = 'squad_full';
        else if (A.cur.foreign && foreignCount >= foreignMax()) why = 'foreign';
        else if (next > BUDGET - spent(t)) why = 'purse';
        else if (next > maxBid(t, A.cur)) why = 'reserve';
        else if (!can) why = 'limit';
      }
      return { name: t.name, cap: t.cap || t.name, color: t.color || COLORS[i], emoji: t.emoji || EMOJIS[i % 2], online: t.online,
        state: teamState(t, now), offlineFor: offlineFor(t, now), left: !!t.left, isOpen: teamState(t, now) === 'open', squad: t.squad.map(pub), budget: BUDGET - spent(t),
        foreignMax: foreignMax(),
        max: A.cur ? Math.max(0, maxBid(t, A.cur)) : Math.max(0, BUDGET - spent(t)),
        can, why, squadCount: t.squad.length, foreignCount, need: Math.max(0, minSquad() - t.squad.length), slots: Math.max(0, maxSquad() - t.squad.length),
        pickable: A.phase === 'pick' && A.pickTurn === i && t.squad.length < minSquad() ? A.unsold.filter(p => fits(t, p, p.base)).map(p => p.name) : [],
        opponent: o ? { online: o.online, state: teamState(o, now) } : null };
    }) };
}
const awardPick = x => ({ name: x.name, team: x.team, teamIndex: x.teamIndex, color: x.color, emoji: x.emoji, price: x.price, base: x.base, bids: x.bids, role: normRole(x.role), foreign: x.foreign });
function computeAwards(log = A.soldLog || []) {
  if (!log.length) return null;
  let cost = log[0], bar = log[0], war = log[0];
  for (const x of log) {
    if (x.price > cost.price) cost = x;
    const xr = x.base / Math.max(1, x.price), br = bar.base / Math.max(1, bar.price);
    if (xr > br + 1e-9 || (Math.abs(xr - br) <= 1e-9 && x.base > bar.base)) bar = x;
    if (x.bids > war.bids) war = x;
  }
  return { costliest: awardPick(cost), bargain: awardPick(bar), war: awardPick(war) };
}
// Per-socket push so viewer lists and take-over state can be tailored ("you", "is this you claiming").
const push = () => { for (const sock of io.sockets.sockets.values()) sock.emit('state', view(sock)); };
function clearChat() { chat.length = 0; io.emit('history', []); }
function emitChatHistory(sock) {
  const tok = sock.data && sock.data.token;
  sock.emit('history', chat.map(m => ({ id: m.id, from: m.from, text: m.text, ts: m.ts, mine: !!tok && m._token === tok })));
}
function say(from, text, token) {
  const m = { id: 'm' + (++chatSeq), from, text, ts: Date.now(), _token: token || '' };
  chat.push(m); if (chat.length > 100) chat.shift();
  // Tailor "mine" per socket so own messages align right even when two people share a nickname.
  for (const sock of io.sockets.sockets.values()) {
    if (!sock.data || !sock.data.token) continue;
    sock.emit('chat', { id: m.id, from: m.from, text: m.text, ts: m.ts, mine: !!token && sock.data.token === token });
  }
}
// Sold / unsold / pause notices are system strips, not chat bubbles, and never enter chat history.
function saySystem(kind, text) {
  io.emit('system', { kind, text, ts: Date.now() });
}
function arm(ms, total = ms) { clearTimeout(timer); A.duration = total; A.end = Date.now() + ms; timer = setTimeout(sell, ms); }

function next() {
  A.lead = null; A.cur = null; A.preview = null; A.opening = false; A.lockUntil = 0;
  if (A.teams.every(t => t.squad.length >= maxSquad())) return finish();
  if (!A.queue.length && A.round === 1) { A.round = 2; A.queue = order(A.unsold); A.unsold = []; }
  if (!A.queue.length) return finish();
  // The next card is exposed immediately; bidding stays locked for at most the short SOLD/UNSOLD beat (2s).
  startLot((A.lot || 0) > 0);
}
function startLot(transition = false) {
  clearTimeout(timer);
  A.preview = null;
  A.cur = A.queue.shift(); A.price = A.cur.base; A.bids = 0; A.lead = null; A.lot = (A.lot || 0) + 1;
  if (transition && TRANSITION_MS > 0) {
    A.opening = true; A.lockUntil = Date.now() + TRANSITION_MS;
    A.duration = TRANSITION_MS; A.left = TRANSITION_MS; A.end = A.lockUntil;
    timer = setTimeout(openBidding, TRANSITION_MS);
    push();
  } else openBidding();
}
function openBidding() {
  clearTimeout(timer);
  if (A.phase !== 'live' || !A.cur) return;
  A.opening = false; A.lockUntil = 0;
  arm(NEW_MS);
  push();
}
function sell() {
  clearTimeout(timer);
  if (A.phase !== 'live' || !A.cur || A.opening) return;
  A.resolvedLots = (A.resolvedLots || 0) + 1;
  A.resolvedAtMs = liveElapsed();
  if (A.lead === null) {
    A.unsold.push(A.cur);
    const txt = `${A.cur.name} unsold`;
    saySystem('unsold', txt);
    io.emit('unsold', { name: A.cur.name, base: A.cur.base });
  } else {
    const tm = A.teams[A.lead];
    tm.squad.push({ ...A.cur, price: A.price });
    A.soldLog.push({ name: A.cur.name, team: tm.name, teamIndex: A.lead, color: tm.color, emoji: tm.emoji, price: A.price, base: A.cur.base, bids: A.bids || 0, role: normRole(A.cur.role), foreign: A.cur.foreign });
    const txt = `${A.cur.name} to ${tm.name} for ₹${A.price}`;
    saySystem('sold', txt);
    io.emit('sold', { name: A.cur.name, team: tm.name, teamIndex: A.lead, color: tm.color, emoji: tm.emoji, price: A.price });
  }
  // Every resolved player (sold or unsold) is remembered so a returning captain can be told what they missed.
  A.resolved.push(A.cur.name);
  next();
}
let saving = Promise.resolve();
function buildResultSnapshot(partial) {
  const log = A.soldLog || [];
  const topBuys = log.slice().sort((a, b) => b.price - a.price || b.bids - a.bids || String(a.name).localeCompare(String(b.name))).slice(0, 3).map(awardPick);
  const snap = {
    id: 'res_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex'),
    finishedAt: new Date().toISOString(),
    phase: 'done', lobbyId, round: A.round, partial: !!partial, minSquad: minSquad(), maxSquad: maxSquad(),
    teams: A.teams.map(t => ({ name: t.name, cap: t.cap || t.name, color: t.color || COLORS[0], emoji: t.emoji || EMOJIS[0],
      spent: spent(t), remaining: BUDGET - spent(t), budget: BUDGET - spent(t), squad: t.squad.map(pub),
      squadCount: t.squad.length, foreignCount: t.squad.filter(x => x.foreign).length, foreignMax: foreignMax(), need: Math.max(0, minSquad() - t.squad.length) })),
    unsold: A.unsold.map(pub),
    soldLog: log.map(x => ({ ...awardPick(x), auto: !!x.auto })),
    awards: computeAwards(log),
    topBuys
  };
  lastResult = snap; lastResultAt = Date.now();
  return snap;
}
function recordAuction(snapshot) {
  const summary = snapshot || buildResultSnapshot();
  saving = (async () => {
    try { await store.saveAuction(summary); }
    catch (e) { console.error('Could not save finished auction:', e.message); }
  })();
}
// Short-squad helpers. The auction no longer runs a manual pick phase: at the end, every short squad is
// topped up automatically from the unsold list at base price (see fillShortSquads).
function canPickTeam(i) {
  const t = A.teams[i];
  return !!t && t.squad.length < minSquad() && A.unsold.some(p => fits(t, p, p.base));
}
function nextPickTurn(from) {
  const ord = from == null ? [0, 1] : [1 - from, from];
  for (const i of ord) if (A.teams[i] && A.teams[i].online && canPickTeam(i)) return i;
  for (const i of ord) if (canPickTeam(i)) return i;
  return null;
}
// End-of-auction: fill every short squad from the unsold list at base price (cheapest first), alternating
// between the short teams so it stays fair, until both reach 12 or the unsold list runs out.
function fillShortSquads() {
  const fills = [];
  let progress = true;
  while (progress) {
    progress = false;
    for (let i = 0; i < A.teams.length; i++) {
      const t = A.teams[i];
      if (!t || t.squad.length >= minSquad()) continue;
      const avail = A.unsold.filter(p => fits(t, p, p.base)).sort((a, b) => a.base - b.base || String(a.name).localeCompare(String(b.name)));
      if (!avail.length) continue;
      const p = avail[0];
      t.squad.push({ ...p, price: p.base, auto: true });
      A.soldLog.push({ name: p.name, team: t.name, teamIndex: i, color: t.color, emoji: t.emoji, price: p.base, base: p.base, bids: 0, role: normRole(p.role), foreign: p.foreign, auto: true });
      A.unsold = A.unsold.filter(x => x !== p);
      fills.push(`${p.name} → ${t.name}`);
      progress = true;
    }
  }
  if (fills.length) saySystem('info', `Short squads auto-filled at base: ${fills.join(', ')}`);
}
// Normal finish: top up short squads from unsold, then show frozen results.
function finish() {
  finishLiveClock();
  clearTimeout(timer); clearTimeout(dropTimer); clearTimeout(takeTimer); clearTimeout(pickTimer);
  A.cur = null; A.preview = null; A.opening = false; A.lockUntil = 0;
  A.paused = null; A.pausedBy = null; A.pausedFor = null; A.pauseEnd = 0; A.takeover = null;
  A.pickTurn = null; A.pickEnd = 0; A.pickDuration = 0;
  // Lots still waiting when the auction stops (e.g. both squads just filled) stay listed as unsold, so the
  // final summary and poster account for every player in the roster exactly once.
  if (A.queue.length) { A.unsold.push(...A.queue); A.queue = []; }
  fillShortSquads();
  A.phase = 'done';
  // Previous captains move to the back of the fair queue; they stay ineligible until they choose to enter
  // the next lobby, so someone sitting on the results screen can never be forced into a new auction.
  appendCaptains(A.teams);
  fairOffers.clear(); clearTimeout(offerTimer);
  const snap = buildResultSnapshot();
  emitQueue();
  push();
  recordAuction(snap);
}
// Both captains away for BOTH_AWAY_MS: save a partial result and let anyone start a fresh auction.
function finishPartial() {
  finishLiveClock();
  clearTimeout(timer); clearTimeout(dropTimer); clearTimeout(takeTimer); clearTimeout(pickTimer);
  A.cur = null; A.preview = null; A.opening = false; A.lockUntil = 0;
  A.paused = null; A.pausedBy = null; A.pausedFor = null; A.pauseEnd = 0; A.takeover = null;
  if (A.queue.length) { A.unsold.push(...A.queue); A.queue = []; }
  A.phase = 'done';
  appendCaptains(A.teams);
  fairOffers.clear(); clearTimeout(offerTimer);
  const snap = buildResultSnapshot(true);
  emitQueue(); push();
  recordAuction(snap);
  saySystem('info', 'Both captains were away — partial results saved');
}
// A captain pause freezes the clock. Pausing is unlimited; each pause auto-ends after PAUSE_MS (90s) and also
// lifts automatically once the pauser has been away past the presence grace window.
function pauseAuction(i) {
  if (A.phase !== 'live' || A.paused || A.opening || !A.teams[i]) return;   // never pause during the SOLD/UNSOLD beat
  finishLiveClock();
  A.left = Math.max(0, A.end - Date.now());
  clearTimeout(timer);
  A.paused = A.teams[i].name; A.pausedBy = i; A.pausedFor = null;
  A.pauseEnd = Date.now() + PAUSE_MS;
  clearTimeout(dropTimer);
  dropTimer = setTimeout(() => { if (A.paused) { saySystem('info', 'Pause auto-ended after ' + Math.round(PAUSE_MS / 1000) + 's'); resumeAuction(); } }, PAUSE_MS);
  saySystem('paused', A.teams[i].name + ' paused the auction');
  push();
}
function resumeAuction(by) {
  if (!A.paused) return;
  clearTimeout(dropTimer);
  const left = A.left;
  A.paused = null; A.pausedBy = null; A.pausedFor = null; A.pauseEnd = 0;
  if (!A.liveSince) A.liveSince = Date.now();
  arm(left, A.duration || left);
  saySystem('resumed', by ? by + ' resumed the auction' : 'Auction resumed');
  push();
}
// Seat take-over helpers (module scope so the presence watcher can fire the auto-approval too).
const seatOpen = seatIdx => { const t = A.teams[seatIdx]; return !!t && teamState(t) === 'open'; };
function executeTakeover(tk) {
  const t = A.teams[tk.seat];
  if (!t) return;
  t.token = tk.byToken; t.cap = tk.byName; t.online = true; t.since = 0; t.left = false; t.awayResolved = null;
  resync();
  saySystem('takeover', tk.byName + ' took over ' + t.name);
  push(); emitQueue();
}
function armTakeover() {
  clearTimeout(takeTimer);
  if (!A.takeover) return;
  takeTimer = setTimeout(() => { const tk = A.takeover; A.takeover = null; if (tk) executeTakeover(tk); }, Math.max(20, A.takeover.until - Date.now()));
}
function reset() {
  clearTimeout(timer); clearTimeout(dropTimer); clearTimeout(pickTimer); clearTimeout(offerTimer); clearTimeout(takeTimer);
  resetSquadLimits();
  if (A.phase === 'live') appendCaptains(A.teams);
  clearChat();
  A = fresh(); lobbyId++;
  fairOffers.clear();
  for (const e of fairQueue) e.skippedLobby = 0;
  resync();
  reconcileOffers(false); emitQueue(); push();
}
function resync() {
  io.sockets.sockets.forEach(sock => {
    if (sock.data.token) sock.emit('me', { seat: A.teams.findIndex(t => t.token === sock.data.token) });
  });
}

// ---------- fair captain queue ----------
function onlineToken(token) {
  if (!token) return false;
  for (const sock of io.sockets.sockets.values()) if (sock.data && sock.data.token === token) return true;
  return false;
}
function appendCaptains(teams) {
  for (const t of teams || []) {
    if (!t || !t.token) continue;
    fairQueue = fairQueue.filter(e => e.token !== t.token);
    fairOffers.delete(t.token);
    fairQueue.push({ token: t.token, name: t.cap || t.name || 'Captain', eligible: false, skippedLobby: 0, joinedAt: Date.now() });
  }
}
function queueSnapshotFor(sock) {
  const tok = sock.data && sock.data.token;
  const now = Date.now();
  const myIdx = tok ? fairQueue.findIndex(e => e.token === tok) : -1;
  const mySeat = tok ? A.teams.findIndex(t => t.token === tok) : -1;
  const offerUntil = tok ? (fairOffers.get(tok) || 0) : 0;
  const entries = fairQueue.map((e, i) => ({
    pos: i + 1, name: e.name, you: e.token === tok, eligible: !!e.eligible,
    // "Skipped" is only ever shown to the person who skipped; others just see the queue position.
    offered: fairOffers.has(e.token), skipped: e.skippedLobby === lobbyId && e.token === tok, online: onlineToken(e.token)
  }));
  return {
    phase: A.phase, lobbyId, confirmMs: CONFIRM_MS, entries,
    you: {
      inQueue: myIdx >= 0, pos: myIdx >= 0 ? myIdx + 1 : 0,
      offered: offerUntil > 0, offerLeft: offerUntil ? Math.max(0, offerUntil - now) : 0, offerUntil,
      skipped: myIdx >= 0 && fairQueue[myIdx].skippedLobby === lobbyId,
      captain: mySeat >= 0, seat: mySeat
    }
  };
}
function emitQueue() {
  io.sockets.sockets.forEach(sock => {
    if (sock.data && sock.data.token) sock.emit('queue', queueSnapshotFor(sock));
  });
}
function reconcileOffers(emit = true) {
  if (A.phase !== 'lobby') {
    fairOffers.clear(); clearTimeout(offerTimer);
    if (emit) emitQueue();
    return;
  }
  const now = Date.now();
  // Expired offers are skipped to the back of the queue and not offered again during this lobby.
  for (const [tok, until] of [...fairOffers]) {
    if (until <= now) {
      fairOffers.delete(tok);
      const idx = fairQueue.findIndex(e => e.token === tok);
      if (idx >= 0) {
        const [e] = fairQueue.splice(idx, 1);
        e.skippedLobby = lobbyId;
        fairQueue.push(e);
      }
    }
  }
  const needed = Math.max(0, 2 - A.teams.length);
  const eligible = fairQueue.filter(e => e.eligible && e.skippedLobby !== lobbyId && onlineToken(e.token));
  const top = eligible.slice(0, needed);
  const keep = new Set(top.map(e => e.token));
  for (const tok of [...fairOffers.keys()]) if (!keep.has(tok)) fairOffers.delete(tok);
  // A fresh offer clears any stale "skipped this lobby" status for that person.
  for (const e of top) if (!fairOffers.has(e.token)) { fairOffers.set(e.token, now + CONFIRM_MS); e.skippedLobby = 0; }
  clearTimeout(offerTimer);
  if (fairOffers.size) {
    const nextAt = Math.min(...fairOffers.values());
    offerTimer = setTimeout(() => { offerTimer = null; reconcileOffers(true); }, Math.max(20, nextAt - now + 5));
  }
  if (emit) emitQueue();
}
function joinFairQueue(token, name) {
  if (!token) return;
  let e = fairQueue.find(x => x.token === token);
  if (e) { e.name = name || e.name; e.eligible = true; e.skippedLobby = 0; }
  else fairQueue.push({ token, name: name || 'Player', eligible: true, skippedLobby: 0, joinedAt: Date.now() });
  reconcileOffers(true);
}
function enterLobby(token, name) {
  const e = fairQueue.find(x => x.token === token);
  if (e) { e.eligible = true; if (name) e.name = name; e.skippedLobby = 0; }
  reconcileOffers(true);
}
function leaveFairQueue(token) {
  const idx = fairQueue.findIndex(x => x.token === token);
  if (idx >= 0) fairQueue.splice(idx, 1);
  fairOffers.delete(token);
  reconcileOffers(true);
}
function skipFairToken(token) {
  const idx = fairQueue.findIndex(x => x.token === token);
  fairOffers.delete(token);
  if (idx >= 0) {
    const [e] = fairQueue.splice(idx, 1);
    e.eligible = true; e.skippedLobby = lobbyId;
    fairQueue.push(e);
  }
  reconcileOffers(true);
}
function lastResultInfo() {
  if (!lastResult) return null;
  const age = Date.now() - (lastResultAt || Date.parse(lastResult.finishedAt) || 0);
  if (age > RESULT_TTL_MS) return null;
  return { result: lastResult, at: lastResultAt, ageMs: age, ttlMs: RESULT_TTL_MS };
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
    me = { name, token }; s.data.token = token; s.data.name = name;
    // Same login in a second tab replaces the first tab: drop any older socket carrying this token.
    for (const other of [...io.sockets.sockets.values()]) {
      if (other !== s && other.data && other.data.token === token) { try { other.disconnect(true); } catch (e) {} }
    }
    const i = seat();
    if (i >= 0) {
      const t = A.teams[i];
      const wasOffline = !t.online;
      t.online = true; t.since = 0; t.left = false;
      // The original captain reclaims the seat just by coming back — cancel any pending take-over.
      if (A.takeover && A.takeover.seat === i) { clearTimeout(takeTimer); A.takeover = null; saySystem('info', t.name + ' reclaimed the seat'); }
      resync();
      if (wasOffline && t.awayResolved != null && (A.resolved || []).length > t.awayResolved) {
        const names = A.resolved.slice(t.awayResolved);
        s.emit('missed', { count: names.length, names });
      }
      t.awayResolved = null;
      if (wasOffline) saySystem('returned', t.name + ' is back');
    } else s.emit('me', { seat: -1 });
    emitChatHistory(s); s.emit('roster', store.listPublic());
    const lr = lastResultInfo();
    s.emit('lastResult', lr || { result: null, at: 0, ageMs: 0, ttlMs: RESULT_TTL_MS });
    if (A.phase === 'lobby') reconcileOffers(true); else s.emit('queue', queueSnapshotFor(s));
    push();
  });
  s.on('captain', (id, ack) => {
    const done = r => { if (typeof ack === 'function') ack(r); };
    if (!me || A.phase !== 'lobby' || seat() >= 0 || A.teams.length >= 2) return done({ ok: false, reason: 'closed' });
    const qe = fairQueue.find(e => e.token === me.token);
    // Only people who actively joined the queue are gated by the offer rotation. Legacy/direct captain
    // requests (and previous captains parked ineligible at the back) are not in the active queue.
    if (qe && qe.eligible && !fairOffers.has(me.token)) return done({ ok: false, reason: qe.skippedLobby === lobbyId ? 'skipped' : 'not_offered', message: 'Not your turn yet — wait in the queue.' });
    const takenColors = new Set(A.teams.map(t => t.color));
    const takenEmojis = new Set(A.teams.map(t => t.emoji));
    const x = teamIdentity(id, A.teams.length, me.name, takenColors, takenEmojis);
    const clash = x.wantColor && takenColors.has(x.wantColor) ? { field: 'color', reason: 'color', owner: A.teams.find(t => t.color === x.wantColor) }
      : x.wantEmoji && takenEmojis.has(x.wantEmoji) ? { field: 'emoji', reason: 'emoji', owner: A.teams.find(t => t.emoji === x.wantEmoji) } : null;
    if (clash) {
      const message = (clash.field === 'color' ? 'Colour' : 'Emoji') + ' already taken by ' + (clash.owner ? clash.owner.name : 'the other captain');
      s.emit('identityError', { field: clash.field, reason: clash.reason, message });
      return done({ ok: false, reason: clash.reason, field: clash.field, message });
    }
    A.teams.push({ name: x.name, cap: me.name, color: x.color, emoji: x.emoji, token: me.token, online: true, left: false, squad: [], since: 0, awayResolved: null });
    fairQueue = fairQueue.filter(e => e.token !== me.token); fairOffers.delete(me.token);
    s.emit('me', { seat: A.teams.length - 1 });
    if (A.teams.length === 2) {
      const caps = A.teams.map(t => t.name.toLowerCase());
      clearChat();
      resetSquadLimits();   // size the overseas cap from the roster this auction starts with
      A.queue = order(store.list().filter(p => !caps.includes(p.name.toLowerCase())));
      A.phase = 'live'; A.liveMs = 0; A.liveSince = Date.now(); A.resolvedLots = 0; A.resolvedAtMs = 0;
      fairOffers.clear(); clearTimeout(offerTimer); emitQueue();
      next();
    } else { reconcileOffers(true); push(); }
    done({ ok: true, seat: A.teams.length - 1 });
  });
  // A waiting captain can still change team name, colour or emoji while the lobby is open.
  s.on('identity', (id, ack) => {
    const done = r => { if (typeof ack === 'function') ack(r); };
    const i = seat();
    if (!me || i < 0 || A.phase !== 'lobby' || A.teams.length >= 2) return done({ ok: false, reason: 'closed' });
    const others = A.teams.filter((_, j) => j !== i);
    const takenColors = new Set(others.map(t => t.color));
    const takenEmojis = new Set(others.map(t => t.emoji));
    const x = teamIdentity(id, i, me.name, takenColors, takenEmojis);
    const clash = x.wantColor && takenColors.has(x.wantColor) ? { field: 'color', reason: 'color', owner: others.find(t => t.color === x.wantColor) }
      : x.wantEmoji && takenEmojis.has(x.wantEmoji) ? { field: 'emoji', reason: 'emoji', owner: others.find(t => t.emoji === x.wantEmoji) } : null;
    if (clash) {
      const message = (clash.field === 'color' ? 'Colour' : 'Emoji') + ' already taken by ' + (clash.owner ? clash.owner.name : 'the other captain');
      s.emit('identityError', { field: clash.field, reason: clash.reason, message });
      return done({ ok: false, reason: clash.reason, field: clash.field, message });
    }
    Object.assign(A.teams[i], { name: x.name, color: x.color, emoji: x.emoji });
    push();
    done({ ok: true });
  });
  s.on('bid', (price, a, b) => {
    const done = r => { const ack = typeof a === 'function' ? a : b; if (typeof ack === 'function') ack(r); };
    // Overloads: bid(price, ack) from older clients/tests, bid(price, lot, ack) from the app (lot token stops
    // a tap meant for the previous player from landing on the next one).
    const lot = typeof a === 'number' && Number.isFinite(a) ? a : null;
    const i = seat();
    if (i < 0) return done({ ok: false, reason: 'spectator' });
    if (A.phase !== 'live' || A.paused || A.opening || !A.cur) return done({ ok: false, reason: A.opening ? 'opening' : A.paused ? 'paused' : 'closed' });
    // A bid at 0s (timer already elapsed) never rescues or lands on the next lot.
    if (A.end && Date.now() >= A.end) return done({ ok: false, reason: 'closed' });
    if (lot !== null && lot !== A.lot) return done({ ok: false, reason: 'stale' });
    // A captain who is leading can never bid again — no exception for an away/open opponent. If the opponent
    // is away the single active captain bids once and the timer decides; lots they skip go unsold to round 2.
    if (A.lead === i) return done({ ok: false, reason: 'leading' });
    if (price !== nextPrice()) return done({ ok: false, reason: 'stale' });
    if (!fits(A.teams[i], A.cur, price)) return done({ ok: false, reason: 'limit' });
    A.price = price; A.lead = i; A.bids = (A.bids || 0) + 1; arm(BID_MS); push();
    done({ ok: true });
  });
  s.on('pause', () => { const i = seat(); if (i < 0) return; pauseAuction(i); });
  s.on('resume', () => { const i = seat(); if (i < 0) return; resumeAuction(A.teams[i] && A.teams[i].name); });
  // ---- Seat take-over / hand-over / leave (presence ownership) ----
  s.on('takeOver', (seatIdx, ack) => {
    const done = r => { if (typeof ack === 'function') ack(r); };
    seatIdx = Number(seatIdx);
    if (!me || seat() >= 0) return done({ ok: false, reason: 'captain' });
    if (!seatOpen(seatIdx)) return done({ ok: false, reason: 'not_open' });
    if (A.takeover) return done({ ok: false, reason: 'pending' });
    A.takeover = { seat: seatIdx, byId: s.id, byToken: me.token, byName: me.name, until: Date.now() + TAKE_APPROVE_MS };
    armTakeover();
    saySystem('takeover', me.name + ' wants to take over ' + A.teams[seatIdx].name);
    push(); emitQueue();
    done({ ok: true, seat: seatIdx });
  });
  s.on('approveTakeover', ack => {
    if (!me || seat() < 0 || !A.takeover || A.takeover.seat === seat()) return;
    const tk = A.takeover; clearTimeout(takeTimer); A.takeover = null; executeTakeover(tk);
    if (typeof ack === 'function') ack({ ok: true });
  });
  s.on('denyTakeover', ack => {
    if (!me || seat() < 0 || !A.takeover || A.takeover.seat === seat()) return;
    const tk = A.takeover; clearTimeout(takeTimer); A.takeover = null;
    saySystem('info', tk.byName + ' can no longer take over ' + (A.teams[tk.seat] ? A.teams[tk.seat].name : 'the seat'));
    push(); emitQueue();
    if (typeof ack === 'function') ack({ ok: true });
  });
  s.on('reclaimSeat', ack => {
    const i = seat();
    if (i < 0 || !A.takeover || A.takeover.seat !== i) return;
    clearTimeout(takeTimer); A.takeover = null;
    saySystem('info', A.teams[i].name + ' captain reclaimed the seat');
    push(); emitQueue();
    if (typeof ack === 'function') ack({ ok: true });
  });
  // A captain can hand their seat to a chosen connected spectator (inherits team, purse and squad).
  s.on('handOver', (socketId, ack) => {
    const done = r => { if (typeof ack === 'function') ack(r); };
    const i = seat();
    if (i < 0) return done({ ok: false, reason: 'captain' });
    const sock = io.sockets.sockets.get(String(socketId));
    if (!sock || !sock.data || !sock.data.token || seatOfToken(sock.data.token) >= 0) return done({ ok: false, reason: 'gone' });
    const t = A.teams[i];
    t.token = sock.data.token; t.cap = sock.data.name || 'Captain'; t.online = true; t.since = 0; t.left = false; t.awayResolved = null;
    if (A.takeover && A.takeover.seat === i) { clearTimeout(takeTimer); A.takeover = null; }
    resync();
    saySystem('takeover', t.cap + ' now manages ' + t.name);
    push(); emitQueue();
    done({ ok: true });
  });
  // A captain can leave their seat (client confirms first). The seat opens at once for a take-over.
  s.on('leaveSeat', ack => {
    const done = r => { if (typeof ack === 'function') ack(r); };
    const i = seat();
    if (i < 0) return done({ ok: false, reason: 'captain' });
    const t = A.teams[i];
    t.left = true; t.online = false; t.since = Date.now(); t.token = ''; t.awayResolved = null;
    if (A.takeover && A.takeover.seat === i) { clearTimeout(takeTimer); A.takeover = null; }
    saySystem('offline', t.name + ' captain left the seat');
    resync(); push(); emitQueue();
    done({ ok: true });
  });
  // "Start a new auction" / "Join Lobby": open a fresh lobby behind the scenes and move only the tapper in.
  // Everyone else stays on their frozen results screen (the client shows a "New lobby is open" banner).
  const enterFreshLobby = (ack) => {
    if (me) {
      if (A.phase === 'done') reset();
      if (A.phase === 'lobby') {
        if (seat() < 0 && A.teams.length < 2) joinFairQueue(me.token, me.name);
        push();
      }
    }
    if (typeof ack === 'function') ack(queueSnapshotFor(s));
  };
  s.on('newLobby', enterFreshLobby);
  s.on('joinLobby', enterFreshLobby);
  s.on('joinQueue', ack => {
    if (me && A.phase === 'lobby' && seat() < 0 && A.teams.length < 2) joinFairQueue(me.token, me.name);
    if (typeof ack === 'function') ack(queueSnapshotFor(s));
  });
  s.on('queueSkip', ack => {
    if (me && A.phase === 'lobby') skipFairToken(me.token);
    if (typeof ack === 'function') ack(queueSnapshotFor(s));
  });
  s.on('queueLeave', ack => {
    if (me && A.phase === 'lobby') leaveFairQueue(me.token);
    if (typeof ack === 'function') ack(queueSnapshotFor(s));
  });
  s.on('chat', text => {
    const now = Date.now();
    // 700ms between messages plus a burst cap (6 per 8s) so a held Enter key cannot flood everyone.
    if (!me || now - last < 700) return;
    chatTimes = chatTimes.filter(t => now - t < 8000);
    if (chatTimes.length >= 6) return;
    last = now; chatTimes.push(now);
    text = clip(String(text || '').trim(), 200);
    if (text) say(me.name, text, me.token);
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
    // If another live socket still holds this token (a second tab replaced this one) the seat is not lost.
    if (!me || [...io.sockets.sockets.values()].some(x => x.data && x.data.token === me.token)) return;
    const i = seat();
    if (i < 0) { if (A.phase === 'lobby') reconcileOffers(true); return; }
    const t = A.teams[i];
    t.online = false; t.since = Date.now(); t.awayResolved = (A.resolved || []).length;
    if (A.phase === 'lobby') { A.teams.splice(i, 1); resync(); reconcileOffers(true); emitQueue(); return push(); }
    // The auction clock never depends on presence — only a captain pause freezes it. Just record the absence.
    saySystem('offline', t.name + ' went offline');
    emitQueue(); push();
  });
});
// Presence watcher (server is the single source of truth). Runs once a second:
//  - lifts a pause once its captain has been away past the grace window,
//  - auto-approves a take-over whose 20s window ran out,
//  - ends the auction with a partial save when both captains are away for BOTH_AWAY_MS,
//  - resets a lobby every captain has abandoned.
const WATCH_MS = 1000;
setInterval(() => {
  if (A.paused && A.pausedBy != null && A.teams[A.pausedBy] && teamState(A.teams[A.pausedBy]) !== 'online') {
    saySystem('info', 'Pause lifted — the captain who paused is away');
    resumeAuction();
    return;
  }
  if (A.takeover && Date.now() >= A.takeover.until) { const tk = A.takeover; clearTimeout(takeTimer); A.takeover = null; if (tk) executeTakeover(tk); }
  if (A.phase === 'live' && A.teams.length === 2) {
    const bothAway = A.teams.every(t => teamState(t) !== 'online');
    if (bothAway) {
      if (!A.bothAwaySince) A.bothAwaySince = Date.now();
      else if (Date.now() - A.bothAwaySince >= BOTH_AWAY_MS) { finishPartial(); return; }
    } else A.bothAwaySince = 0;
  } else A.bothAwaySince = 0;
  if (A.phase === 'lobby' && A.teams.length) {
    const allGone = A.teams.every(t => teamState(t) !== 'online');
    if (allGone) {
      const oldest = Math.min(...A.teams.map(t => Date.now() - (t.since || Date.now())));
      if (oldest >= ABANDON_MS) { console.log('Resetting abandoned lobby'); reset(); }
    }
  }
  // Keep the away/open timers and take-over countdown fresh for everyone while a seat is not secure.
  if ((A.phase === 'live' && A.teams.some(t => !t.online)) || A.paused || A.takeover) push();
}, WATCH_MS);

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
    resetSquadLimits();
    io.emit('roster', store.listPublic());
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not save player' }); }
});
app.put('/api/admin/players', auth, async (req, res) => {
  if (busy()) return res.status(409).json({ error: 'Auction in progress — try again after it finishes' });
  try {
    const r = await store.edit(req.body && req.body.original, req.body);
    if (r.error) return res.status(r.status).json({ error: r.error });
    resetSquadLimits();
    io.emit('roster', store.listPublic());
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not save changes' }); }
});
app.delete('/api/admin/players', auth, async (req, res) => {
  if (busy()) return res.status(409).json({ error: 'Auction in progress — try again after it finishes' });
  try {
    const r = await store.remove(req.query.name);
    if (r.error) return res.status(r.status).json({ error: r.error });
    resetSquadLimits();
    io.emit('roster', store.listPublic());
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not remove player' }); }
});

store.init(process.env.DATABASE_URL)
  .then(async () => {
    // Restore the most recent saved auction snapshot (Postgres mode) so "Last results" survives a restart too.
    try {
      const rows = await store.listAuctions(1);
      if (rows && rows[0] && rows[0].teams && !lastResult) {
        lastResult = rows[0]; lastResultAt = Date.parse(lastResult.finishedAt || '') || Date.now();
      }
    } catch (e) { /* no saved auctions available */ }
    server.listen(process.env.PORT || 3000, () => console.log('VPL running' + (store.usingDb() ? ' (Postgres)' : ' (in-memory)')));
  })
  .catch(e => { console.error('Startup failed:', e.message); process.exit(1); });
