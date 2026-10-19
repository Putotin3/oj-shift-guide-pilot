import test from 'node:test';
import assert from 'node:assert/strict';
import { serverSource, plain, pageFunctions } from './helpers.mjs';
import { fixture } from './schedule-fixture.mjs';


test('shift list matches single serialization with bounded related reads', async () => {
  const { context: c, rows, queries, sqlite } = fixture();
  try {
    const expected = await c.mapAsync(rows, row => c.serializeShift(row));
    const before = queries.length;
    queries.length = 0;
    const actual = c.serializeShifts ? await c.serializeShifts(rows) : await c.mapAsync(rows, c.serializeShift);
    assert.deepEqual(plain(actual), plain(expected));
    console.log(`shift related reads: ${before} -> ${queries.length} for ${rows.length} shifts`);
    assert.equal(queries.length, 1);
    queries.length = 0;
    assert.deepEqual(plain(await c.serializeShifts([])), []);
    assert.equal(queries.length, 0);
  } finally { sqlite.close(); }
});

test('tour list matches single serialization, including photos, fallback types and report order', async () => {
  const { context: c, rows, queries, sqlite } = fixture();
  try {
    const expected = await c.mapAsync(rows, row => c.serializeTour(row));
    assert.deepEqual(plain(expected[0].guideNames), ['Amy', 'Zoe']);
    assert.equal(expected[0].assignments[0].photoUrl, null); // cross-company file is never exposed
    assert.equal(expected[0].assignments[1].photoUrl, '/api/profile/photos/1?v=10');
    const before = queries.length;
    queries.length = 0;
    const actual = c.serializeTours ? await c.serializeTours(rows) : await c.mapAsync(rows, c.serializeTour);
    assert.deepEqual(plain(actual), plain(expected));
    console.log(`tour related reads: ${before} -> ${queries.length} for ${rows.length} tours`);
    assert.equal(queries.length, 2);
    queries.length = 0;
    assert.deepEqual(plain(await c.serializeTours([])), []);
    assert.equal(queries.length, 0);
  } finally { sqlite.close(); }
});

test('batch loading preserves row/task order, handles missing types and bounds parameters across tenants', async () => {
  const { context: c, rows, queries, sqlite } = fixture();
  try {
    const many = Array.from({ length: 805 }, (_, index) => ({ ...rows[index % rows.length], id: index + 20, company_id: index < 801 ? 1 : 2 }));
    const insertShift = sqlite.prepare('INSERT INTO shifts VALUES(?,?)'), insertTour = sqlite.prepare('INSERT INTO tours VALUES(?,?)');
    for (const row of many) { insertShift.run(row.id, row.company_id); insertTour.run(row.id, row.company_id); }
    sqlite.exec("INSERT INTO tasks VALUES(100,1,20,'2026-10-19','10:00','11:00','office','Later id',NULL,'scheduled',1),(98,1,20,'2026-10-19','10:00','11:00','office','Earlier id',NULL,'scheduled',1),(97,1,20,'2026-10-19','09:00','10:00','office','Earlier time',NULL,'scheduled',1)");
    many.reverse();
    const shifts = await c.serializeShifts(many);
    assert.deepEqual(plain(shifts.map(row => row.id)), many.map(row => row.id));
    assert.deepEqual(plain(shifts.find(row => row.id === 20).tasks.map(task => task.id)), [97,98,100]);
    assert.equal(queries.length, 4); // ceil(801/400) + ceil(4/400)
    assert(queries.every(query => query.args.length <= 401));
    queries.length = 0;
    const tours = await c.serializeTours(many);
    assert.deepEqual(plain(tours.map(row => row.id)), many.map(row => row.id));
    assert.equal(queries.length, 6); // 4 assignment chunks + 2 company type reads
    assert(queries.every(query => query.args.length <= 402));
    const fallbackRows = [{ ...rows[0], tour_type_config_id: 999 }, { ...rows[1], tour_type: 'missing' }];
    assert.deepEqual(plain(await c.serializeTours(fallbackRows)), plain(await c.mapAsync(fallbackRows, row => c.serializeTour(row))));
  } finally { sqlite.close(); }
});

test('ordinary requests do not run a global session cleanup', () => {
  const handler = serverSource.slice(serverSource.indexOf('const server = http.createServer'));
  assert.doesNotMatch(handler, /DELETE FROM sessions WHERE expires_at/);
});

test('guide identity resolves while optional data is still pending', async () => {
  const elements = new Map();
  const element = id => elements.get(id) || (elements.set(id, { textContent: '', style: {}, dataset: {} }), elements.get(id));
  const pending = () => new Promise(() => {});
  const { context: c } = pageFunctions('index.html', {
    document: { getElementById: element },
    fetch: async () => ({ ok: true, json: async () => ({ id: 1, displayName: 'Actual Guide', role: 'guide', csrfToken: 'local-test' }) }),
    currentUserId: null, currentUser: '', guideShiftRequests: [], staffDate: new Date(),
    t: key => key,
  });
  Object.assign(c, { translate() {}, loadGuideShiftRequests: pending, loadAuthenticatedScheduleData: pending, loadGuideScheduleDay: pending, loadActivityQuarter: pending, renderDashboard() {} });
  c.initGuideSession();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(element('sidebarDisplayName').textContent, 'Actual Guide');
  assert.equal(element('homeProfileName').textContent, 'Actual Guide');
});

test('guide home uses a visible month plus a bounded next-shift lookup', async () => {
  const urls = [];
  const { context: c } = pageFunctions('index.html', { currentUserId: 1, currentUser: 'Guide', shifts: [], teamShifts: [], guideOwnMonthStates: new Map() });
  Object.assign(c, { guideBusinessTodayKey: () => '2026-10-19', guideAppToday: () => new Date(2026, 9, 19),
    fetchGuideJson: async url => { urls.push(url); return { shifts: [] }; }, resolveAuthenticatedStaffRecord: async () => {}, purgeFixtureIdentityRows() {} });
  await c.loadAuthenticatedScheduleData();
  assert(urls.some(url => url.includes('from=2026-10-01&to=2026-10-31')));
  assert(urls.some(url => url.includes('from=2026-11-01') && url.includes('next=1')));
});
