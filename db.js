// Optional PostgreSQL (Neon) connection. Only used at startup, by admin edits and when an auction finishes.
const { Pool } = require('pg');
let pool = null;

function sslFor(url) {
  if (process.env.PGSSLMODE === 'disable') return false;
  if (/@(localhost|127\.0\.0\.1)[:/]/.test(url)) return false;
  return { rejectUnauthorized: false };
}

async function init(url) {
  let cs = url;
  try { const u = new URL(url); u.searchParams.delete('sslmode'); cs = u.toString(); } catch {}
  pool = new Pool({ connectionString: cs, ssl: sslFor(url), max: 5, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000 });
  pool.on('error', e => console.error('Postgres pool error:', e.message));
  await pool.query('SELECT 1');
}

async function query(text, params) { return pool.query(text, params); }

async function tx(fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { try { await c.query('ROLLBACK'); } catch {} throw e; }
  finally { c.release(); }
}

async function close() { if (pool) { const p = pool; pool = null; await p.end(); } }

module.exports = { init, query, tx, close };
