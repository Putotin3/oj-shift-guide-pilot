import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { chromium } from 'playwright-core';

const edge = process.env.UI_BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const evidence = process.env.UI_EVIDENCE_DIR || mkdtempSync(join(tmpdir(), 'oj-ui-evidence-'));
const staff = [
  { staffId: 1, userId: 1, displayName: 'Guide Test', role: 'guide', isActive: true },
  { staffId: 5, userId: 5, displayName: 'Leader Test', role: 'leader', isActive: true },
];
const shifts = staff.map(row => ({ id: row.staffId, staffId: row.staffId, userId: row.userId, displayName: row.displayName, role: row.role,
  workDate: '2026-10-19', startTime: row.userId === 1 ? '16:00' : '13:00', endTime: '22:00', locationMode: 'store', status: 'scheduled', version: 1, tasks: [] }));

test('synthetic manager browser: calendar/day consistency, assignment overlays, prompt shifts, error/retry and Japan date', { skip: !existsSync(edge), timeout: 45000 }, async () => {
  const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(readFileSync(new URL('../manager.html', import.meta.url))); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser, releaseRoster = () => {};
  try {
    browser = await chromium.launch({ executablePath: edge, headless: true, timeout: 15000 });
    console.log('Synthetic browser launched');
    const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, timezoneId: 'America/Los_Angeles' });
    const page = await context.newPage(), errors = [], writes = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const NativeDate = Date;
      window.Date = class extends NativeDate { constructor(...args) { super(...(args.length ? args : ['2026-10-19T00:05:00Z'])); } static now() { return new NativeDate('2026-10-19T00:05:00Z').getTime(); } };
      localStorage.setItem('guidepay-language', 'en');
    });
    let rosterReleased = false, rosterResolve, shiftsFail = false;
    const rosterGate = new Promise(resolve => { rosterResolve = resolve; releaseRoster = resolve; });
    let tours = [
      { id: 11, tourDate: '2026-10-19', startTime: '17:00', endTime: '20:15', title: 'Food Tour', tourType: 'food', guestCount: 0, guideNames: ['Leader Test'], version: 2 },
      { id: 12, tourDate: '2026-10-19', startTime: '17:00', endTime: '19:30', title: 'Bar Hopping', tourType: 'bar', guestCount: 0, guideNames: [], version: 1 },
    ];
    await page.route('**/api/**', async route => {
      const request = route.request(), url = new URL(request.url());
      let body = {};
      if (url.pathname === '/api/auth/me') body = { id: 3, displayName: 'Manager Test', role: 'manager', csrfToken: 'synthetic-only', permissions: ['schedule:view_all','schedule:edit_all','tours:assign'] };
      else if (url.pathname === '/api/profile') body = { profile: { displayName: 'Manager Test', fullName: 'Manager Test', email: 'synthetic@example.invalid', role: 'manager' } };
      else if (url.pathname === '/api/schedule/staff') { if (!rosterReleased) await rosterGate; body = { staff }; }
      else if (url.pathname === '/api/admin/staff-records') body = { staff };
      else if (url.pathname === '/api/schedule/shifts') { if (shiftsFail) return route.fulfill({ status: 503, json: { error: 'synthetic_failure' } }); body = { shifts }; }
      else if (url.pathname === '/api/tours') body = { tours: tours.filter(row => row.tourDate >= url.searchParams.get('from') && row.tourDate <= url.searchParams.get('to')) };
      else if (/^\/api\/tours\/\d+\/assignments$/.test(url.pathname)) {
        writes.push({ path: url.pathname, body: request.postDataJSON() });
        const id = Number(url.pathname.split('/')[3]), index = tours.findIndex(row => row.id === id);
        tours[index] = { ...tours[index], guideNames: request.postDataJSON().guideNames, version: tours[index].version + 1 };
        body = { tour: tours[index] };
      }
      else if (url.pathname === '/api/shift-requests') body = { requests: [] };
      else if (url.pathname.includes('notifications')) body = { notifications: [], unreadCount: 0 };
      else if (url.pathname.includes('notices')) body = { notices: [] };
      else if (url.pathname.includes('training')) body = { guides: [], tracks: [] };
      else if (url.pathname.includes('transportation')) body = { claims: [] };
      await route.fulfill({ json: body });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/manager`, { waitUntil: 'domcontentloaded' });
    console.log('Synthetic manager document loaded');
    await page.locator('#workerList').getByText('Leader Test', { exact: true }).waitFor({ timeout: 3000 });
    assert(!rosterReleased, 'remaining shifts render before the stalled roster');
    assert.equal(await page.evaluate(() => managerTokyoTodayKey()), '2026-10-19');
    rosterReleased = true; rosterResolve();
    await page.evaluate(() => switchView('schedule'));
    await page.locator('#managerShiftBoard [data-assignment-tour="tour-11"]').waitFor();
    assert.equal(await page.locator('#openTourList .open-tour-chip').count(), 2);
    assert.match(await page.locator('#openTourList').innerText(), /Bar Hopping/);
    assert.match(await page.locator('#managerShiftBoard [data-assignment-tour="tour-11"]').getAttribute('title'), /17:00.20:15/);
    assert.equal(await page.evaluate(() => recFor('2026-10-19','Leader Test').end), '22:00');
    await page.evaluate(() => assignTourByDrop('tour-12','Guide Test'));
    assert.equal(writes.length, 1);
    assert.equal(await page.locator('#managerShiftBoard [data-assignment-tour="tour-12"]').count(), 1);
    await page.evaluate(() => moveManagerTourMonth(1));
    await page.evaluate(() => loadManagerTourRange('2026-11-01','2026-11-30'));
    assert.equal(await page.locator('#openTourList .open-tour-chip').count(), 2, 'other calendar months do not erase the selected schedule day');
    await page.evaluate(() => { managerTourDate=managerTodayDate(); renderManagerTours(); });
    const foodCard = page.locator('#managerTourGrid [data-manager-tour="tour-11"]');
    assert.match(await foodCard.innerText(), /Leader Test/);
    assert(!((await foodCard.innerText()).includes('Needs guide')));
    mkdirSync(evidence, { recursive: true });
    await page.screenshot({ path: join(evidence,'manager-schedule.png'), fullPage: false });
    await page.locator('#managerShiftBoard [data-assignment-tour="tour-11"]').dragTo(page.locator('#managerShiftBoard .sb-track[data-drop-guide="Guide Test"]'));
    await page.locator('#managerShiftBoard .sb-track[data-drop-guide="Guide Test"] [data-assignment-tour="tour-11"]').waitFor();
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1].body.guideNames, ['Guide Test']);
    assert.equal(await page.evaluate(() => recFor('2026-10-19','Leader Test').end), '22:00');
    assert.equal(await page.evaluate(() => managerTourById('tour-11').end), '20:15');
    await page.evaluate(() => switchView('tours'));
    await page.locator('[data-tour-filter="needs"]').click();
    assert.equal(await page.locator('#managerTourGrid [data-manager-tour]').count(), 0, 'both tours are now assigned');
    await page.locator('[data-tour-filter="all"]').click();
    assert.equal(await page.locator('#managerTourGrid [data-manager-tour]').count(), 2);
    await page.screenshot({ path: join(evidence,'manager-calendar.png'), fullPage: false });
    shiftsFail = true;
    await page.evaluate(() => { switchView('today'); });
    await page.locator('[data-retry-today]').waitFor();
    assert(!((await page.locator('#workerList').innerText()).includes('Loading')));
    shiftsFail = false;
    await page.locator('[data-retry-today]').click();
    await page.locator('#workerList').getByText('Leader Test', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    console.log('Synthetic Edge browser passed; evidence:', evidence);
  } finally { releaseRoster(); await browser?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
