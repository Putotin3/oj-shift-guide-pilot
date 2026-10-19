import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync,readFileSync,mkdirSync,mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { rosterFixture } from './roster-fixture.mjs';
import { request } from './helpers.mjs';

const edge=process.env.UI_BROWSER_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
test('render staff schedule through real PostgreSQL endpoints with 13 profiles and per-call latency',{skip:!existsSync(edge),timeout:45000},async()=>{
  const {c,db,queries}=await rosterFixture({wireDelayMs:25});
  const staff=(await request(c,'/api/schedule/staff',{sid:'manager'})).body.staff;
  queries.length=0;
  const statuses=[],corePaths=new Set(['/api/schedule/staff','/api/schedule/shifts']);
  const server=http.createServer((req,res)=>{
    const path=new URL(req.url,'http://localhost').pathname;
    if(corePaths.has(path)){res.on('finish',()=>statuses.push({path,status:res.statusCode}));c.handle(req,res);return;}
    let body={};
    if(path==='/api/auth/me')body={id:1,displayName:'Staff 1',role:'manager',csrfToken:'synthetic-only',permissions:['schedule:view_all','schedule:edit_all','tours:assign']};
    else if(path==='/api/admin/staff-records')body={staff};
    else if(path==='/api/tours')body={tours:[]};
    else if(path==='/api/profile')body={profile:{displayName:'Staff 1',fullName:'Synthetic manager',role:'manager',email:'fixture@example.invalid'}};
    else if(path.includes('notifications'))body={notifications:[],unreadCount:0};
    else if(path.includes('notices'))body={notices:[]};
    else if(path==='/api/shift-requests')body={requests:[]};
    if(path.startsWith('/api/')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify(body));return;}
    res.setHeader('Content-Type','text/html; charset=utf-8');res.end(readFileSync(new URL('../manager.html',import.meta.url)));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try {
    browser=await chromium.launch({executablePath:edge,headless:true,timeout:15000});
    const context=await browser.newContext({viewport:{width:1440,height:1100}});
    await context.addCookies([{name:'guidepay_session',value:'manager',domain:'127.0.0.1',path:'/'}]);
    const page=await context.newPage(),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(()=>{const NativeDate=Date;window.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:['2026-10-19T02:00:00Z']));}static now(){return new NativeDate('2026-10-19T02:00:00Z').getTime();}};});
    await page.goto(`http://127.0.0.1:${server.address().port}/manager`,{waitUntil:'domcontentloaded'});
    await page.locator('#sidebarRoleName').getByText('Staff 1',{exact:true}).waitFor();
    await page.evaluate(()=>switchView('schedule'));
    await page.locator('#managerShiftBoard .sb-shift').first().waitFor({timeout:2500});
    assert.equal(await page.locator('#managerShiftBoard .sb-shift').count(),2);
    assert.equal(await page.locator('#sbScheduled').innerText(),'2');
    assert.equal(await page.locator('#sbStore').innerText(),'2');
    assert.equal(await page.locator('#sbDirect').innerText(),'0');
    assert.equal(await page.locator('#sbOff').innerText(),'7');
    assert(statuses.some(row=>row.path==='/api/schedule/staff'&&row.status===200));
    assert(statuses.some(row=>row.path==='/api/schedule/shifts'&&row.status===200));
    assert(!queries.some(row=>/^(?:INSERT|UPDATE|DELETE|BEGIN)|pg_advisory_xact_lock/.test(row.sql)));
    assert.deepEqual(errors,[]);
    const evidence=process.env.UI_EVIDENCE_DIR||mkdtempSync(join(tmpdir(),'oj-roster-'));
    mkdirSync(evidence,{recursive:true});
    await page.screenshot({path:join(evidence,'staff-roster-correction.png'),fullPage:true});
    console.log('Real PostgreSQL roster and shift HTTP responses rendered with 25ms synthetic latency per driver call.');
  }finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await db.close();}
});
