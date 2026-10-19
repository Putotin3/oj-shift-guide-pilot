import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './schedule-fixture.mjs';
import { serverContext, request } from './helpers.mjs';

function httpFixture() {
  const state = fixture();
  state.sqlite.exec(`
    ALTER TABLE users ADD COLUMN email TEXT;
    ALTER TABLE users ADD COLUMN is_active INTEGER DEFAULT 1;
    CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id INTEGER,csrf_token TEXT,expires_at INTEGER);
    INSERT INTO users(id,company_id,display_name,role) VALUES(5,1,'Leader','leader'),(6,1,'Unknown','unknown');
    INSERT INTO sessions VALUES('guide',1,'local',9999999999999),('training',2,'local',9999999999999),('manager',3,'local',9999999999999),('other',4,'local',9999999999999),('leader',5,'local',9999999999999),('unknown',6,'local',9999999999999);
    CREATE TABLE staff_records(id INTEGER PRIMARY KEY,display_name TEXT,role TEXT);
    CREATE TABLE schedule_periods(id INTEGER PRIMARY KEY,status TEXT,published_at TEXT);
    INSERT INTO schedule_periods VALUES(1,'published','2026-10-01'),(2,'draft',NULL);
    ALTER TABLE shifts ADD COLUMN user_id INTEGER DEFAULT 1;
    ALTER TABLE shifts ADD COLUMN staff_id INTEGER;
    ALTER TABLE shifts ADD COLUMN schedule_period_id INTEGER DEFAULT 1;
    ALTER TABLE shifts ADD COLUMN status TEXT DEFAULT 'scheduled';
    ALTER TABLE shifts ADD COLUMN work_date TEXT DEFAULT '2026-10-19';
    ALTER TABLE shifts ADD COLUMN start_time TEXT DEFAULT '09:00';
    ALTER TABLE shifts ADD COLUMN end_time TEXT DEFAULT '17:00';
    ALTER TABLE shifts ADD COLUMN actual_end_at TEXT;
    ALTER TABLE shifts ADD COLUMN version INTEGER DEFAULT 1;
    UPDATE shifts SET user_id=2 WHERE id=2;
    UPDATE shifts SET schedule_period_id=2 WHERE id=3;
    UPDATE shifts SET company_id=2,user_id=4 WHERE id=4;
    UPDATE tasks SET company_id=2 WHERE shift_id=4;
    UPDATE shifts SET actual_end_at='ended' WHERE id=5;
    UPDATE shifts SET work_date='2026-11-01' WHERE id=6;
    UPDATE shifts SET user_id=5,work_date='2026-11-01' WHERE id=7;
    UPDATE shifts SET work_date='2027-06-01' WHERE id=8;
    UPDATE shifts SET status='cancelled' WHERE id=9;
    ALTER TABLE tours ADD COLUMN created_by INTEGER DEFAULT 3;
    ALTER TABLE tours ADD COLUMN updated_by INTEGER DEFAULT 3;
    ALTER TABLE tours ADD COLUMN schedule_period_id INTEGER DEFAULT 1;
    ALTER TABLE tours ADD COLUMN archived_at TEXT;
    ALTER TABLE tours ADD COLUMN status TEXT DEFAULT 'scheduled';
    ALTER TABLE tours ADD COLUMN tour_date TEXT DEFAULT '2026-10-19';
    ALTER TABLE tours ADD COLUMN start_time TEXT DEFAULT '10:00';
    ALTER TABLE tours ADD COLUMN tour_type_config_id INTEGER;
    ALTER TABLE tours ADD COLUMN tour_type TEXT DEFAULT 'food';
    UPDATE tours SET schedule_period_id=2 WHERE id=3;
    UPDATE tours SET company_id=2 WHERE id=4;
    UPDATE tours SET archived_at='archived' WHERE id=5;
    UPDATE tours SET status='cancelled' WHERE id=6;
  `);
  const c = serverContext(state.db, { shuttingDown: false, TRUST_PROXY: false, PROFILE_PHOTO_PURPOSE: 'profile_photo' });
  return { ...state, context: c };
}

test('shift HTTP list preserves role, company, publication, ended and date filters', async () => {
  const { context: c, sqlite, queries } = httpFixture();
  try {
    const url = '/api/schedule/shifts?from=2026-10-01&to=2026-10-31';
    for (const [sid, ids] of [['guide', [1, 10, 11, 12]], ['training', [2]], ['leader', [1, 2, 3, 5, 10, 11, 12]], ['manager', [1, 2, 3, 5, 10, 11, 12]], ['other', [4]]]) {
      queries.length = 0;
      const response = await request(c, url + (['manager', 'leader'].includes(sid) ? '&includeEnded=1' : ''), { sid });
      assert.equal(response.status, 200, sid);
      assert.deepEqual(response.body.shifts.map(row => row.id).sort((a,b)=>a-b), ids, sid);
      assert.equal(queries.length, 3, 'session + parent list + batched tasks');
      assert(queries.every(query => query.mode !== 'run'), 'list reads never mutate/audit');
    }
    assert.equal((await request(c, url, { sid: 'unknown' })).status, 403);
    assert.equal((await request(c, url)).status, 401);
    assert.equal((await request(c, '/api/schedule/shifts?from=bad', { sid: 'guide' })).status, 400);
    const next = await request(c, '/api/schedule/shifts?from=2026-11-01&next=1', { sid: 'guide' });
    assert.deepEqual(next.body.shifts.map(row => row.id), [6]);
    const leaderNext = await request(c, '/api/schedule/shifts?from=2026-11-01&next=1', { sid: 'leader' });
    assert.deepEqual(leaderNext.body.shifts.map(row => row.id), [7]);
    const distant = await request(c, '/api/schedule/shifts?from=2026-12-01&next=1', { sid: 'guide' });
    assert.deepEqual(distant.body.shifts.map(row => row.id), [8]);
  } finally { sqlite.close(); }
});

test('tour HTTP list preserves team visibility while isolating drafts, tenant, archived and cancelled tours', async () => {
  const { context: c, sqlite, queries } = httpFixture();
  try {
    const url = '/api/tours?from=2026-10-01&to=2026-10-31&includeArchived=1&includeCancelled=1';
    for (const [sid, ids] of [['guide', [1,2,7,8,9,10,11,12]], ['training', [1,2,7,8,9,10,11,12]], ['manager', [1,2,3,5,6,7,8,9,10,11,12]], ['leader', [1,2,3,5,6,7,8,9,10,11,12]], ['other', [4]]]) {
      queries.length = 0;
      const response = await request(c, url, { sid });
      assert.equal(response.status, 200, sid);
      assert.deepEqual(response.body.tours.map(row => row.id).sort((a,b)=>a-b), ids, sid);
      assert.equal(queries.length, 4, 'session + parent list + types + assignments/photos');
      assert(queries.every(query => query.mode !== 'run'), 'list reads never mutate/audit');
      for (const tour of response.body.tours) for (const assignment of tour.assignments) assert.equal(assignment.companyId, sid === 'other' ? 2 : 1);
    }
    assert.equal((await request(c, url, { sid: 'unknown' })).status, 403);
    assert.equal((await request(c, url)).status, 401);
    assert.equal((await request(c, '/api/tours?to=bad', { sid: 'guide' })).status, 400);
  } finally { sqlite.close(); }
});

test('my tour reports preserve own assignments and status ordering with batched tour details', async () => {
  const { context: c, sqlite, queries } = httpFixture();
  sqlite.exec(`ALTER TABLE tour_assignment_reports ADD COLUMN updated_at TEXT;
    UPDATE tours SET status='completed' WHERE id IN (1,4,7);
    INSERT INTO tour_assignments VALUES(4,7,1,3,'2026-10-01','2026-10-03'),(5,4,4,3,'2026-10-01','2026-10-03');
    INSERT INTO tour_assignment_reports VALUES(4,'opened','opened',NULL,'updated');`);
  try {
    for (const [sid, ids] of [['guide', [1,4]], ['training', [2]], ['other', [5]]]) {
      queries.length = 0;
      const response = await request(c, '/api/my/tour-reports', { sid });
      assert.equal(response.status, 200, sid);
      assert.deepEqual(response.body.reports.map(row => row.assignmentId), ids, sid);
      assert.equal(queries.length, 4);
    }
    assert.equal((await request(c, '/api/my/tour-reports', { sid: 'manager' })).status, 403);
  } finally { sqlite.close(); }
});
