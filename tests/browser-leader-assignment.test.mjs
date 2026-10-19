import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {existsSync,readFileSync,mkdirSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {assignmentFixture} from './tour-assignment-fixture.mjs';
import {request} from './helpers.mjs';

const edge=process.env.UI_BROWSER_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
test('manager and leader browser assignments persist through real PostgreSQL and render calendar/timeline',{skip:!existsSync(edge),timeout:60000},async()=>{
  const {c,db,engine}=await assignmentFixture();
  const staff=(await request(c,'/api/schedule/staff',{sid:'manager'})).body.staff;
  let actor='manager',browser;
  const statuses=[],core=new Set(['/api/schedule/staff','/api/schedule/shifts','/api/tours','/api/tour-types']);
  const server=http.createServer((req,res)=>{
    const path=new URL(req.url,'http://localhost').pathname;
    if(core.has(path)||/^\/api\/tours\/\d+\/assignments$/.test(path)){
      if(req.method==='PUT')res.on('finish',()=>statuses.push(res.statusCode));
      c.handle(req,res);return;
    }
    let body={};
    if(path==='/api/auth/me')body={id:actor==='manager'?1:9,displayName:actor==='manager'?'Staff 1':'Staff 9',role:actor,csrfToken:'fixture',permissions:['schedule:view_all','schedule:edit_all','tours:assign']};
    else if(path==='/api/admin/staff-records')body={staff};
    else if(path==='/api/profile')body={profile:{displayName:actor==='manager'?'Staff 1':'Staff 9',role:actor,email:'fixture@example.invalid'}};
    else if(path.includes('notifications'))body={notifications:[],unreadCount:0};
    else if(path.includes('notices'))body={notices:[]};
    else if(path==='/api/shift-requests')body={requests:[]};
    if(path.startsWith('/api/')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify(body));return;}
    res.setHeader('Content-Type','text/html; charset=utf-8');res.end(readFileSync(new URL('../manager.html',import.meta.url)));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    browser=await chromium.launch({executablePath:edge,headless:true,timeout:15000});
    for(actor of ['manager','leader']) {
      await engine.exec('DELETE FROM tour_assignments; UPDATE tours SET version=1 WHERE id=1;');
      const context=await browser.newContext({viewport:{width:1440,height:1100}});
      await context.addCookies([{name:'guidepay_session',value:actor,domain:'127.0.0.1',path:'/'}]);
      const page=await context.newPage(),errors=[];
      page.on('pageerror',error=>errors.push(error.message));
      page.on('dialog',dialog=>{errors.push('Unexpected dialog: '+dialog.message());dialog.dismiss();});
      await page.addInitScript(()=>{const NativeDate=Date;window.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:['2026-10-19T02:00:00Z']));}static now(){return new NativeDate('2026-10-19T02:00:00Z').getTime();}};localStorage.setItem('guidepay-language','en');});
      await page.goto(`http://127.0.0.1:${server.address().port}/manager`,{waitUntil:'domcontentloaded'});
      await page.locator('#sidebarRoleName').getByText(actor==='manager'?'Staff 1':'Staff 9',{exact:true}).waitFor();
      await page.evaluate(()=>switchView('schedule'));
      await page.locator('#managerShiftBoard .sb-shift').first().waitFor();
      await page.evaluate(()=>openManagerTour('tour-1'));
      await page.locator('.assign-check[value="Staff 9"]').check();
      await page.locator('.tour-save').click();
      await page.locator('#drawerBackdrop').waitFor({state:'hidden',timeout:3000});
      const leaderOverlay='#managerShiftBoard .sb-track[data-drop-guide="Staff 9"] [data-assignment-tour="tour-1"]';
      await page.locator(leaderOverlay).waitFor();
      assert.deepEqual((await engine.query('SELECT user_id FROM tour_assignments WHERE tour_id=1')).rows,[{user_id:9}]);
      await page.evaluate(()=>switchView('tours'));
      assert.match(await page.locator('#managerTourGrid [data-manager-tour="tour-1"]').innerText(),/Staff 9/);
      await page.evaluate(()=>switchView('schedule'));
      await page.locator(leaderOverlay).waitFor();
      await page.locator(leaderOverlay).dragTo(page.locator('#managerShiftBoard .sb-track[data-drop-guide="Staff 2"]'));
      const guideOverlay='#managerShiftBoard .sb-track[data-drop-guide="Staff 2"] [data-assignment-tour="tour-1"]';
      await page.locator(guideOverlay).waitFor();
      await page.locator(guideOverlay).dragTo(page.locator('#managerShiftBoard .sb-track[data-drop-guide="Staff 9"]'));
      await page.locator(leaderOverlay).waitFor();
      assert.deepEqual((await engine.query('SELECT user_id FROM tour_assignments WHERE tour_id=1')).rows,[{user_id:9}]);
      assert.equal(await page.evaluate(()=>recFor('2026-10-19','Staff 9').end),'22:00');
      await page.evaluate(()=>loadTourAdderCatalog());
      assert(await page.evaluate(()=>managerTourAdder.guides.some(row=>row.id===9)));
      assert.deepEqual(errors,[]);
      const evidence=process.env.UI_EVIDENCE_DIR||mkdtempSync(join(tmpdir(),'oj-leader-'));
      mkdirSync(evidence,{recursive:true});
      await page.screenshot({path:join(evidence,`leader-assignment-${actor}.png`),fullPage:true});
      await context.close();
    }
    assert.deepEqual(statuses,[200,200,200,200,200,200]);
    console.log('Manager and leader actors saved leader assignments through real HTTP/PostgreSQL; drawer, calendar and drag/drop agree.');
  }finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await db.close();}
});
