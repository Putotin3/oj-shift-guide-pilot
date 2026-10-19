import test from 'node:test';
import assert from 'node:assert/strict';
import { pageFunctions } from './helpers.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
function dom() {
  const nodes = new Map();
  return { getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, { textContent: '', style: {}, dataset: {}, classList: { toggle() {}, remove() {}, add() {} } });
    return nodes.get(id);
  }, querySelectorAll: () => [] };
}

test('guide boot waits for auth, starts visible reads together and does not wait on optional panels', async () => {
  let authorize;
  const document = dom(), calls = [], timers = [];
  const page = pageFunctions('index.html', { document, URLSearchParams,
    location: { search: '', hash: '' }, currentUserId: null, currentUser: '',
    fetch: async url => { calls.push(url); return new Promise(resolve => { authorize = resolve; }); },
    setTimeout: fn => timers.push(fn), setInterval() {},
  });
  const c = page.context;
  const noop = () => {};
  for (const name of ['translate', 'renderDashboard', 'renderCurrentShiftBanner', 'renderShifts']) c[name] = noop;
  c.t = key => key;
  c.tokyoTodayKey = () => '2026-10-19';
  const optional = ['initGuideDisplayPreferences', 'loadCompanyBranding', 'loadMyTraining', 'loadActivityQuarter', 'loadGuideShiftRequests', 'loadGuideHomeReviews', 'loadManagerNotices', 'refreshGuideNoticeBadge', 'loadTourReportLink', 'initNotifications'];
  for (const name of optional) c[name] = () => { calls.push(name); return new Promise(() => {}); };
  c.loadAuthenticatedScheduleData = async () => { calls.push('schedule'); };
  c.loadGuideTours = async () => { calls.push('tours'); };
  c.loadGuideScheduleDay = () => calls.push('day');
  c.loadGuideOwnMonth = () => calls.push('duplicate-month');
  const boot = page.bootContaining('const me=await initGuideSession()');
  assert.deepEqual(calls, ['/api/auth/me']);
  authorize({ ok: true, json: async () => ({ id: 7, displayName: 'Real Guide', role: 'guide', csrfToken: 'local' }) });
  await boot;
  assert.equal(document.getElementById('sidebarDisplayName').textContent, 'Real Guide');
  assert.equal(typeof document.getElementById('sidebarLogout').onclick, 'function');
  assert.deepEqual(calls, ['/api/auth/me', 'schedule', 'tours']);
  assert.equal(timers.length, 1);
  timers[0]();
  assert.equal(calls.filter(name => name === 'loadGuideShiftRequests').length, 1);
  assert.equal(calls.filter(name => name === '/api/auth/me').length, 1);
  assert(!calls.includes('day') && !calls.includes('duplicate-month'));
});

test('guide boot stops optional data loads after authorization fails', async () => {
  const calls = [];
  const page = pageFunctions('index.html', { document: dom(),
    fetch: async url => { calls.push(url); return { ok: false }; }, setTimeout: () => calls.push('optional'),
  });
  await page.bootContaining('const me=await initGuideSession()');
  assert.deepEqual(calls, ['/api/auth/me']);
});

test('manager boot uses one identity fetch and one pair of Today summaries', async () => {
  const document = dom(), calls = [];
  const page = pageFunctions('manager.html', { document, managerDisplayName: '', managerSessionRole: null,
    notificationCsrf: '', notificationTimer: null, setInterval() {}, clearInterval() {},
    fetch: async url => { calls.push(url); return { ok: true, json: async () => ({ displayName: 'Manager', role: 'manager', csrfToken: 'local', permissions: [] }) }; },
  });
  const c = page.context;
  for (const name of ['applyManagerNavVisibility','applyManagerRoleBadge','renderManagerIdentity','renderManagerPositiveMessage','loadManagerProfile','loadManagerHomeNotices','setImagePreview','initManagerTextSize','initManagerAccent','hydrateManagerTours','hydrateManagerShifts','renderManagerRequests','loadPayroll','loadManagerWorkSummary']) c[name] = () => {};
  c.loadNotifications = async () => { calls.push('notifications'); };
  c.pollNotificationToasts = async () => {};
  c.firstAllowedView = () => 'today';
  c.managerShiftKey = () => '2026-10-19';
  c.managerCan = () => true;
  c.loadTodayShifts = () => calls.push('today');
  c.loadHomeReviewQueue = () => calls.push('queue');
  c.switchView = id => { assert.equal(id, 'today'); c.loadTodayShifts(); c.loadHomeReviewQueue(); };
  await page.bootContaining('initManagerSession().then');
  await flush();
  assert.equal(calls.filter(name => name === '/api/auth/me').length, 1);
  assert.equal(calls.filter(name => name === 'today').length, 1);
  assert.equal(calls.filter(name => name === 'queue').length, 1);
  assert(calls.includes('notifications'));
});
