import test from 'node:test';
import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { startSessionMaintenance } from '../lib/session-maintenance.mjs';
import { database, serverContext, request } from './helpers.mjs';

function fixture() {
  const state = database();
  state.sqlite.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id INTEGER,csrf_token TEXT,expires_at INTEGER);
    CREATE INDEX idx_sessions_expiry ON sessions(expires_at);
    CREATE TABLE users(id INTEGER PRIMARY KEY,email TEXT,display_name TEXT,role TEXT,is_active INTEGER,company_id INTEGER);
    INSERT INTO users VALUES(1,'test@example.invalid','Guide','guide',1,1),(2,'inactive@example.invalid','Inactive','guide',0,1);
    INSERT INTO sessions VALUES('valid',1,'test-csrf',1001),('expired',1,'test-csrf',999),('boundary',1,'test-csrf',1000),('inactive',2,'test-csrf',2000);`);
  return state;
}

test('HTTP authentication enforces expiry, exact boundary, deactivation and revocation independently of maintenance', async () => {
  const { sqlite, db } = fixture();
  const c = serverContext(db, { shuttingDown: false, TRUST_PROXY: false, Date: { now: () => 1000 }, timingSafeEqual,
    safeUser: async s => ({ id: s.id, role: s.role }) });
  try {
    assert.equal((await request(c, '/api/auth/me', { sid: 'valid' })).status, 200);
    for (const sid of ['expired', 'boundary', 'inactive', 'revoked']) assert.equal((await request(c, '/api/auth/me', { sid })).status, 401, sid);
    assert.equal((await request(c, '/api/auth/logout', { sid: 'valid', method: 'POST', csrf: 'wrong' })).status, 403);
    assert.equal((await request(c, '/api/auth/me', { sid: 'valid' })).status, 200);
    const logout = await request(c, '/api/auth/logout', { sid: 'valid', method: 'POST', csrf: 'test-csrf' });
    assert.equal(logout.status, 200);
    assert.match(logout.headers['Set-Cookie'], /Max-Age=0/);
    assert.equal((await request(c, '/api/auth/me', { sid: 'valid' })).status, 401);
  } finally { sqlite.close(); }
});

test('public login and favicon requests perform no session cleanup or database reads', async () => {
  const { sqlite, db, queries } = fixture();
  const c = serverContext(db, { shuttingDown: false, TRUST_PROXY: false, sendFile: res => res.end('login'),
    readFileSync: () => '<svg/>', join: (...parts) => parts.join('/'), __dirname: '.' });
  try {
    await request(c, '/login');
    assert.equal((await request(c, '/favicon.svg')).status, 200);
    assert.equal(queries.length, 0);
  } finally { sqlite.close(); }
});

test('maintenance deletes at most 500 expired rows per minute and preserves active sessions', async () => {
  const { sqlite, db, queries } = fixture();
  const insert = sqlite.prepare('INSERT INTO sessions VALUES(?,1,?,?)');
  for (let index = 0; index < 1100; index++) insert.run(`old-${index}`, 'test-csrf', 900);
  let tick, period, cancelled = false;
  const worker = startSessionMaintenance(db, { now: () => 1000,
    schedule: (fn, ms) => { tick = fn; period = ms; return { unref() {} }; }, cancel: () => { cancelled = true; } });
  try {
    assert.equal(period, 60_000);
    assert.equal(queries.length, 0); // no eager startup/request sweep
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM sessions WHERE expires_at<=1000').get().n, 602);
    assert(sqlite.prepare("SELECT id FROM sessions WHERE id='valid'").get());
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM sessions WHERE expires_at<=1000').get().n, 102);
    await worker.stop();
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(queries.length, 2);
    assert(cancelled);
  } finally { await worker.stop(); sqlite.close(); }
});

test('maintenance never overlaps, recovers after failure and drains on shutdown', async () => {
  let tick, resolve, attempts = 0, errors = 0;
  const db = { withRequest: fn => fn(), prepare: () => ({ run: () => {
    attempts++;
    if (attempts === 1) return Promise.reject(new Error('synthetic failure'));
    return new Promise(done => { resolve = done; });
  } }) };
  const worker = startSessionMaintenance(db, { schedule: fn => { tick = fn; return {}; }, cancel() {}, onError() { errors++; } });
  tick();
  await new Promise(done => setImmediate(done));
  assert.equal(errors, 1);
  tick();
  await new Promise(done => setImmediate(done));
  tick();
  assert.equal(attempts, 2);
  let stopped = false;
  const stopping = worker.stop().then(() => { stopped = true; });
  await new Promise(done => setImmediate(done));
  assert.equal(stopped, false);
  resolve();
  await stopping;
  tick();
  assert.equal(attempts, 2);
});
