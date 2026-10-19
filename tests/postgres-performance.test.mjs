import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { createPostgresDatabase } from '../lib/postgres-database.mjs';
import { startSessionMaintenance } from '../lib/session-maintenance.mjs';
import { fixture } from './schedule-fixture.mjs';
import { functions, serverSource, plain, serverContext, request } from './helpers.mjs';

// Exercise the real PostgreSQL adapter and SQL engine without a network, TLS
// credentials or production data. The transport shim supplies Pool's interface;
// concurrency across physical clients and hosted TLS remain staging checks.
async function postgresFixture(sqlite) {
  const engine = new PGlite();
  await engine.exec('CREATE SCHEMA guidepay; SET search_path TO guidepay, pg_catalog');
  for (const { name, sql } of sqlite.prepare("SELECT name,sql FROM sqlite_master WHERE type='table'").all()) {
    await engine.exec(sql);
    for (const row of sqlite.prepare(`SELECT * FROM ${name}`).all()) {
      const keys = Object.keys(row);
      await engine.query(`INSERT INTO ${name} (${keys.join(',')}) VALUES (${keys.map((_, index) => '$' + (index + 1)).join(',')})`, keys.map(key => row[key]));
    }
  }
  const queries = [];
  const client = {
    async query(sql, args = []) {
      queries.push({ sql, args });
      if (sql.startsWith('SET search_path')) { await engine.exec(sql); return { rows: [], rowCount: 0 }; }
      return engine.query(sql, args);
    },
    release() {},
  };
  const db = createPostgresDatabase({ pool: { on() {}, connect: async () => client, end: () => engine.close() } });
  return { db, queries, engine };
}

test('PostgreSQL adapter executes equivalent batched serializers with 1/2 related SELECTs', async () => {
  const { sqlite, rows, context: sqliteContext } = fixture();
  const { db, queries } = await postgresFixture(sqlite);
  try {
    const c = functions(serverSource, { db, PROFILE_PHOTO_PURPOSE: 'profile_photo' });
    const expectedShifts = plain(await sqliteContext.mapAsync(rows, row => sqliteContext.serializeShift(row)));
    const expectedTours = plain(await sqliteContext.mapAsync(rows, row => sqliteContext.serializeTour(row)));
    const shifts = await db.withRequest(() => c.serializeShifts(rows));
    assert.deepEqual(plain(shifts), expectedShifts);
    assert.equal(queries.filter(query => query.sql.startsWith('SELECT')).length, 1);
    queries.length = 0;
    const tours = await db.withRequest(() => c.serializeTours(rows));
    assert.deepEqual(plain(tours), expectedTours);
    assert.equal(queries.filter(query => query.sql.startsWith('SELECT')).length, 2);
    assert(!queries.some(query => /BEGIN|advisory|COMMIT|DELETE/.test(query.sql)));
    console.log('PostgreSQL 18.6 engine: batched SQLite/PostgreSQL payloads match');
  } finally { await db.close(); sqlite.close(); }
});

test('PostgreSQL maintenance and HTTP logout retain transactions/advisory write safety', async () => {
  const { sqlite } = fixture();
  sqlite.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id INTEGER,csrf_token TEXT,expires_at BIGINT);
    ALTER TABLE users ADD COLUMN email TEXT;
    ALTER TABLE users ADD COLUMN is_active INTEGER DEFAULT 1;
    INSERT INTO sessions VALUES('valid',1,'local',9999999999999),('expired',1,'local',1);`);
  const { db, queries, engine } = await postgresFixture(sqlite);
  let tick;
  const worker = startSessionMaintenance(db, { now: () => 1000, schedule: fn => { tick = fn; return {}; }, cancel() {} });
  try {
    // Original request middleware paid these five adapter calls, even when no
    // session was expired. Compare locally; no hosted timing claim is made.
    await db.withRequest(() => db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(0));
    assert.equal(queries.length, 5);
    queries.length = 0;
    tick();
    await new Promise(resolve => setImmediate(resolve));
    await worker.stop();
    const statements = queries.map(query => query.sql);
    assert(statements.some(sql => sql === 'BEGIN'));
    assert(statements.some(sql => sql.includes('pg_advisory_xact_lock(742193580921::bigint)')));
    assert(statements.some(sql => sql.startsWith('DELETE') && sql.includes('LIMIT 500')));
    assert(statements.some(sql => sql === 'COMMIT'));
    assert.deepEqual((await engine.query('SELECT id FROM sessions ORDER BY id')).rows, [{ id: 'valid' }]);
    queries.length = 0;
    const { timingSafeEqual } = await import('node:crypto');
    const c = serverContext(db, { shuttingDown: false, TRUST_PROXY: false, timingSafeEqual, safeUser: async s => ({ id: s.id }) });
    c.sendFile = res => res.end('login');
    await request(c, '/login');
    assert.equal(queries.length, 0);
    console.log('PostgreSQL adapter: per-request cleanup calls 5 -> 0');
    assert.equal((await request(c, '/api/auth/me', { sid: 'valid' })).status, 200);
    assert(!queries.some(query => /DELETE|BEGIN|advisory/.test(query.sql)));
    assert.equal((await request(c, '/api/auth/logout', { sid: 'valid', method: 'POST', csrf: 'local' })).status, 200);
    assert.equal((await request(c, '/api/auth/me', { sid: 'valid' })).status, 401);
    assert(queries.some(query => query.sql.includes('pg_advisory_xact_lock')));
  } finally { await worker.stop(); await db.close(); sqlite.close(); }
});
