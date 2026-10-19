import test from 'node:test';
import assert from 'node:assert/strict';
import { pageFunctions, plain } from './helpers.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', value: '', dataset: {}, style: {},
      setAttribute() {}, querySelectorAll: () => [], querySelector: () => null });
    return nodes.get(id);
  };
  const globals = { document: { getElementById: node, querySelectorAll: () => [] },
    managerTours: [], managerStaffShifts: [], managerTourDate: new Date(2026,9,19), managerShiftDate: new Date(2026,9,19),
    managerTourLoadSequence: 0, managerTourDateTokens: new Map(), managerTourTypeColors: {}, managerTourRangeRequests: new Map(),
    managerScheduleStaff: [], guides: [], managerRoster: [], managerShiftRequestToken: 0, managerShiftDayStates: new Map(), managerShiftDayErrors: new Map(), managerTourDayStates: new Map(),
    managerSessionRole: 'manager', currentLang: 'en', managerTodayLoadSequence: 0, todayShiftLoadState: 'loading',
    managerTodayRequest: null, managerAssignmentRequests: new Map(), liveTodayGuides: null,
    AbortController, setTimeout, clearTimeout,
  };
  const { context: c } = pageFunctions('manager.html', globals), renderBoard=c.renderManagerShiftBoard;
  for (const name of ['renderManagerTours','renderManagerShiftBoard','showToast','persistManagerSchedule','closeDrawer','renderToday','updateWorkingNowCard']) c[name] = () => {};
  c.managerShiftKey = () => '2026-10-19';
  c.managerTokyoTodayKey = () => '2026-10-19';
  c.ensureManagerCsrf = async () => 'local';
  c.t = key => key;
  c.managerDateKey = (y,m,d) => `${y}-${String(m+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
  c.managerTourId = row => row.uid;
  c.managerTourById = id => c.managerTours.find(row => row.uid === id);
  c.payrollInitials = name => name.slice(0,2);
  c.shiftTimeMinutes = time => Number(time.split(':')[0])*60+Number(time.split(':')[1]);
  c.clamp = (n,min,max) => Math.min(max,Math.max(min,n));
  c.segmentSeq = 1;
  return { c, node, renderBoard };
}
const food = { id: 11, tourDate: '2026-10-19', startTime: '17:00', endTime: '20:15', title: 'Food Tour', tourType: 'food', guestCount: 0, guideNames: ['Leader'], version: 2 };
const bar = { ...food, id: 12, title: 'Bar Hopping', tourType: 'bar', guideNames: [] };

test('tour calendar hydration completes without optional type metadata and retains other dates', async () => {
  const { c } = fixture();
  c.managerTours.push({ uid: 'tour-99', backendId: 99, date: '2026-11-01', name: 'November', guides: [] });
  c.managerTours.push({ uid: 'tour-11', date: '2026-08-12', name: 'Demo collision', guides: [] });
  c.fetch = async url => url.startsWith('/api/tours?') ? { ok: true, json: async () => ({ tours: [food, bar] }) } : new Promise(() => {});
  c.hydrateManagerTours();
  await flush();
  assert.deepEqual(plain(c.managerTours.map(row => row.name).sort()), ['Bar Hopping','Food Tour','November']);
  assert.equal(c.managerTours.find(row => row.backendId === 11).end, '20:15');
});

test('shift timeline derives assigned tours using actual end time without changing paid shift bounds', () => {
  const { c } = fixture();
  c.managerTours.push({ uid: 'tour-11', backendId: 11, date: food.tourDate, time: food.startTime, end: food.endTime, name: food.title, guides: food.guideNames, type: 'food' });
  const shift = { date: '2026-10-19', name: 'Leader', start: '13:00', end: '22:00', segments: [{ id: 'task-1', start: '14:00', end: '15:00', label: 'Office', type: 'task' }] };
  assert.equal(typeof c.managerShiftSegments, 'function');
  const segments = c.managerShiftSegments(shift);
  assert(segments.some(row => row.label === 'Food Tour' && row.start === '17:00' && row.end === '20:15'));
  assert(segments.some(row => row.label === 'Office'));
  assert.equal(shift.start, '13:00');
  assert.equal(shift.end, '22:00');
  assert.equal(shift.segments.length, 1);
});

test('failed assignment save never changes shared guide names', async () => {
  const { c } = fixture();
  const tour = { uid: 'tour-11', backendId: 11, date: food.tourDate, guides: ['Leader'], version: 2 };
  c.managerTours.push(tour);
  c.document.querySelectorAll = () => [{ value: 'Guide' }];
  c.fetch = async () => ({ ok: false, status: 500 });
  await c.saveManagerAssignment('tour-11');
  assert.deepEqual(plain(c.managerTours[0].guides), ['Leader']);
});

test('tour drop persists assignment before updating shared views and never expands paid work hours', async () => {
  const { c } = fixture(), writes = [];
  c.managerTours.push({ uid: 'tour-11', backendId: 11, date: food.tourDate, time: food.startTime, end: food.endTime, name: food.title, guides: [], version: 2 });
  const shift = { date: food.tourDate, name: 'Guide', start: '16:00', end: '19:00', segments: [] };
  c.managerStaffShifts.push(shift);
  c.fetch = async (url, options) => { writes.push({ url, options }); return { ok: true, json: async () => ({ tour: { ...food, guideNames: ['Guide'], version: 3 } }) }; };
  await c.assignTourByDrop('tour-11', 'Guide');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, '/api/tours/11/assignments');
  assert.deepEqual(JSON.parse(writes[0].options.body), { guideNames: ['Guide'], expectedVersion: 2 });
  assert.deepEqual(plain(c.managerTours.find(row => row.backendId === 11).guides), ['Guide']);
  assert.equal(shift.end, '19:00');
});

test('remaining shifts render from shifts promptly even if roster never responds', async () => {
  const { c } = fixture();
  c.fetch = async url => url.startsWith('/api/schedule/shifts?') ? { ok: true, json: async () => ({ shifts: [{ id: 1, displayName: 'Leader', startTime: '13:00', endTime: '22:00', status: 'scheduled', role: 'leader' }] }) } : new Promise(() => {});
  c.loadTodayShifts();
  await flush();
  assert.equal(c.todayShiftLoadState, 'ready');
  assert.equal(c.liveTodayGuides[0].name, 'Leader');
  assert.equal(c.liveTodayGuides[0].paidToday, 9);
});

test('remaining shifts have a bounded timeout and terminate loading on a stalled request', async () => {
  const { c } = fixture(), timers = [];
  c.setTimeout = fn => { timers.push(fn); return 1; };
  c.clearTimeout = () => {};
  c.fetch = () => new Promise(() => {});
  c.loadTodayShifts();
  await flush();
  assert.equal(timers.length, 1);
  timers[0]();
  await flush();
  assert.equal(c.todayShiftLoadState, 'error');
});

test('later day results win over stale overlapping month reads', async () => {
  const { c } = fixture(); let resolveMonth;
  c.fetch = async url => url.includes('to=2026-10-31') ? new Promise(resolve => { resolveMonth = resolve; }) : { ok: true, json: async () => ({ tours: [food,bar] }) };
  const month = c.loadManagerTourRange('2026-10-01','2026-10-31');
  await c.loadManagerTourRange('2026-10-19','2026-10-19');
  resolveMonth({ ok: true, json: async () => ({ tours: [{ ...food, guideNames: [] }] }) });
  await month;
  assert.deepEqual(plain(c.managerTours.find(row => row.backendId === 11).guides), ['Leader']);
  assert(c.managerTours.some(row => row.backendId === 12));
});

test('an older tour read cannot overwrite a confirmed assignment save', async () => {
  const { c } = fixture(); let resolveRead;
  const tour = { uid: 'tour-11', backendId: 11, date: food.tourDate, guides: [], version: 1 };
  c.managerTours.push(tour);
  c.fetch = async (url, options) => options?.method === 'PUT' ? { ok: true, json: async () => ({ tour: food }) } : new Promise(resolve => { resolveRead = resolve; });
  const read = c.loadManagerTourRange('2026-10-19','2026-10-19');
  assert.equal(await c.persistManagerTourAssignment(tour,['Leader']), true);
  resolveRead({ ok: true, json: async () => ({ tours: [{ ...food, guideNames: [] }] }) });
  await read;
  assert.deepEqual(plain(c.managerTours.find(row => row.backendId === 11).guides), ['Leader']);
});

test('drag reassignment persists the new guide without changing either paid shift', async () => {
  const { c } = fixture(); let payload;
  c.managerTours.push({ uid: 'tour-11', backendId: 11, date: food.tourDate, time: food.startTime, end: food.endTime, guides: ['Leader'], version: 2 });
  c.managerStaffShifts.push({ date: food.tourDate, name: 'Leader', start: '13:00', end: '22:00', segments: [] }, { date: food.tourDate, name: 'Guide', start: '16:00', end: '19:00', segments: [] });
  c.fetch = async (url, options) => { payload=JSON.parse(options.body);return { ok: true, json: async () => ({ tour: { ...food, guideNames: ['Guide'], version: 3 } }) }; };
  await c.assignTourByDrop('tour-11','Guide','Leader');
  assert.deepEqual(payload.guideNames,['Guide']);
  assert.deepEqual(c.managerStaffShifts.map(row=>[row.start,row.end]),[['13:00','22:00'],['16:00','19:00']]);
});

test('malformed Today responses stop loading and concurrent Today loads share one request', async () => {
  const { c } = fixture(); let calls=0, resolve;
  c.fetch=()=>{calls++;return new Promise(done=>{resolve=done;});};
  const first=c.loadTodayShifts(),second=c.loadTodayShifts();
  resolve({ok:true,json:async()=>({unexpected:[]})});
  await Promise.all([first,second]);
  assert.equal(calls,1);
  assert.equal(c.todayShiftLoadState,'error');
});

test('staff counters and requests never claim loaded zeros while schedule is loading or failed',()=>{
  const {c,node,renderBoard}=fixture();
  for(const state of ['loading','error']) {
    c.managerShiftDayStates.set('2026-10-19',state);
    for(const id of ['sbScheduled','sbStore','sbDirect','sbOff'])node(id).textContent='0';
    renderBoard();
    for(const id of ['sbScheduled','sbStore','sbDirect','sbOff'])assert.equal(node(id).textContent,'—');
    assert(node('shiftRequestList').innerHTML.includes('role="status"'));
    assert(!node('shiftRequestList').innerHTML.includes('noShiftRequestsToday'));
  }
});

test('staff schedule failure identifies the failed roster request and HTTP status',async()=>{
  const {c}=fixture(),warnings=[];
  c.console={warn:(...args)=>warnings.push(args)};
  c.fetch=async url=>url.startsWith('/api/schedule/staff')?{ok:false,status:503}:{ok:true,json:async()=>url.startsWith('/api/tours')?{tours:[]}:{shifts:[]}};
  assert.equal(await c.hydrateManagerShifts('2026-10-19'),false);
  assert.equal(c.managerShiftDayStates.get('2026-10-19'),'error');
  assert.equal(c.managerShiftDayErrors.get('2026-10-19'),'shiftScheduleRosterFailed');
  assert.deepEqual(plain(warnings[0][1]),{source:'Roster',status:503});
});
