// Player store. Source of truth for the running auction is memory; Postgres (when DATABASE_URL is set)
// is only touched on startup, admin edits and after an auction finishes.
const SEED = require('./players');
const ROLES = ['BAT', 'WK', 'WK-BAT', 'FAST', 'SPIN', 'AR'];
const key = s => String(s).trim().toLowerCase();
const text = v => typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
const DETAIL_LABELS = { nickname: 'Nickname', experience: 'Experience', performance: 'Previous performance', skills: 'Skills' };
const DETAIL_LIMITS = { nickname: 40, experience: 80, performance: 240, skills: 200 };
const blank = () => ({ nickname: '', experience: '', performance: '', skills: '' });

let db = null;
let players = SEED.map((p, i) => ({ ...p, ...blank(), ord: i }));
let nextId = players.length;
let memoryAuctions = [];

function normalize(input) {
  const name = text(input.name).slice(0, 40);
  if (!name) return { error: 'Name is required' };
  const role = String(input.role || '').toUpperCase();
  if (!ROLES.includes(role)) return { error: 'Role must be BAT, WK, WK-BAT, FAST, SPIN or AR' };
  const base = Number(input.base);
  if (!Number.isInteger(base) || base < 100 || base > 100000) return { error: 'Base price must be a whole number from 100 to 100000' };
  const foreign = [true, 1, '1', 'true', 'on'].includes(input.foreign) ? 1 : 0;
  const details = {};
  for (const k of Object.keys(DETAIL_LABELS)) {
    const v = text(input[k]);
    if (v.length > DETAIL_LIMITS[k]) return { error: `${DETAIL_LABELS[k]} must be at most ${DETAIL_LIMITS[k]} characters` };
    details[k] = v;
  }
  return { value: { name, role, foreign, base, ...details } };
}

const pub = p => ({
  name: p.name, role: p.role, foreign: p.foreign, base: p.base,
  nickname: p.nickname || '', experience: p.experience || '', performance: p.performance || '', skills: p.skills || '',
});
const find = name => players.find(p => key(p.name) === key(name));

function list() { return players; }
function listPublic() { return players.map(pub); }

async function init(url) {
  if (!url) { console.log('No DATABASE_URL: players and auctions stay in memory only'); return false; }
  db = require('./db');
  await db.init(url);
  await db.query(`CREATE TABLE IF NOT EXISTS players (
    id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
    foreign_player BOOLEAN NOT NULL DEFAULT FALSE, base INTEGER NOT NULL, ord INTEGER NOT NULL DEFAULT 0,
    nickname TEXT NOT NULL DEFAULT '', experience TEXT NOT NULL DEFAULT '', performance TEXT NOT NULL DEFAULT '', skills TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await db.query(`ALTER TABLE players
    ADD COLUMN IF NOT EXISTS nickname TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS experience TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS performance TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS skills TEXT NOT NULL DEFAULT ''`);
  await db.query(`CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  await db.query(`CREATE TABLE IF NOT EXISTS auctions (id BIGSERIAL PRIMARY KEY, finished_at TIMESTAMPTZ NOT NULL DEFAULT now(), summary JSONB NOT NULL)`);
  await db.tx(async c => {
    await c.query('LOCK TABLE app_meta IN EXCLUSIVE MODE');
    const seeded = await c.query("SELECT 1 FROM app_meta WHERE key = 'players_seeded'");
    if (!seeded.rowCount) {
      const cnt = await c.query('SELECT count(*)::int AS n FROM players');
      if (cnt.rows[0].n === 0) {
        for (let i = 0; i < SEED.length; i++) {
          const p = SEED[i];
          await c.query('INSERT INTO players (name, name_key, role, foreign_player, base, ord) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (name_key) DO NOTHING',
            [p.name, key(p.name), p.role, !!p.foreign, p.base, i]);
        }
      }
      await c.query("INSERT INTO app_meta (key, value) VALUES ('players_seeded','1') ON CONFLICT (key) DO NOTHING");
    }
  });
  const r = await db.query('SELECT id, name, role, foreign_player, base, nickname, experience, performance, skills, ord FROM players ORDER BY ord, id');
  players = r.rows.map(x => ({
    id: Number(x.id), name: x.name, role: x.role, foreign: x.foreign_player ? 1 : 0, base: x.base,
    nickname: x.nickname || '', experience: x.experience || '', performance: x.performance || '', skills: x.skills || '', ord: x.ord,
  }));
  nextId = players.reduce((m, p) => Math.max(m, p.id), 0) + 1;
  console.log(`Database ready: ${players.length} players loaded`);
  return true;
}

async function add(input) {
  const { value, error } = normalize(input || {});
  if (error) return { error, status: 400 };
  if (find(value.name)) return { error: 'A player with that name already exists', status: 409 };
  const ord = players.reduce((m, x) => Math.max(m, x.ord), -1) + 1;
  let id = db ? 0 : nextId++;
  if (db) {
    try {
      const r = await db.query('INSERT INTO players (name, name_key, role, foreign_player, base, ord, nickname, experience, performance, skills) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
        [value.name, key(value.name), value.role, !!value.foreign, value.base, ord, value.nickname, value.experience, value.performance, value.skills]);
      id = Number(r.rows[0].id);
    } catch (e) {
      if (e.code === '23505') return { error: 'A player with that name already exists', status: 409 };
      throw e;
    }
  }
  const p = { id, ...value, ord };
  nextId = Math.max(nextId, id + 1);
  players.push(p);
  return { player: p };
}

async function edit(originalName, input) {
  const i = players.findIndex(p => key(p.name) === key(originalName));
  if (i < 0) return { error: 'Player not found', status: 404 };
  const { value, error } = normalize(input || {});
  if (error) return { error, status: 400 };
  if (players.some((p, j) => j !== i && key(p.name) === key(value.name))) return { error: 'A player with that name already exists', status: 409 };
  const old = players[i];
  if (db) {
    try {
      await db.query('UPDATE players SET name=$1, name_key=$2, role=$3, foreign_player=$4, base=$5, nickname=$6, experience=$7, performance=$8, skills=$9, updated_at=now() WHERE id=$10',
        [value.name, key(value.name), value.role, !!value.foreign, value.base, value.nickname, value.experience, value.performance, value.skills, old.id]);
    } catch (e) {
      if (e.code === '23505') return { error: 'A player with that name already exists', status: 409 };
      throw e;
    }
  }
  players[i] = { ...old, ...value };
  return { player: players[i] };
}

async function remove(name) {
  const i = players.findIndex(p => key(p.name) === key(name));
  if (i < 0) return { error: 'Player not found', status: 404 };
  const old = players[i];
  if (db) await db.query('DELETE FROM players WHERE id=$1', [old.id]);
  players.splice(i, 1);
  return { player: old };
}

async function saveAuction(summary) {
  const row = { finishedAt: new Date().toISOString(), ...summary };
  memoryAuctions.unshift(row);
  if (memoryAuctions.length > 10) memoryAuctions.length = 10;
  if (!db) return false;
  await db.query('INSERT INTO auctions (summary) VALUES ($1::jsonb)', [JSON.stringify(row)]);
  return true;
}

async function listAuctions(limit = 10) {
  if (!db) return memoryAuctions.slice(0, limit);
  const r = await db.query('SELECT summary FROM auctions ORDER BY finished_at DESC, id DESC LIMIT $1', [Math.min(50, Math.max(1, +limit || 10))]);
  return r.rows.map(x => x.summary);
}

module.exports = { ROLES, init, list, listPublic, add, edit, remove, saveAuction, listAuctions, pub, usingDb: () => !!db };
