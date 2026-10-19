import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import http from 'node:http';
import {chromium} from 'playwright-core';

const edge=process.env.UI_BROWSER_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
async function browserFixture(t){
  const server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html;charset=utf-8');res.end(readFileSync(new URL('../line-connect.html',import.meta.url)));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({executablePath:edge,headless:true});
  t.after(async()=>{await browser.close();await new Promise(resolve=>server.close(resolve));});
  return {browser,origin:'http://127.0.0.1:'+server.address().port};
}

test('mobile guide and leader can connect, change preferences and disconnect without manager permissions', {skip:!existsSync(edge),timeout:45000},async t=>{
  const {browser,origin}=await browserFixture(t),evidence=mkdtempSync(join(tmpdir(),'oj-line-mobile-'));
  for(const role of ['guide','leader']){
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true}),page=await context.newPage(),errors=[],writes=[];page.on('pageerror',error=>errors.push(error.message));let linked=false,enabled=false;
    await page.route('**/api/**',async route=>{
      const req=route.request(),path=new URL(req.url()).pathname;let data={};
      if(path==='/api/auth/me')data={id:role==='guide'?2:9,displayName:'Synthetic '+role,role,csrfToken:'fake-csrf',permissions:[]};
      else if(path==='/api/line/me')data={line:{enabled,receiveEnabled:enabled,sendEnabled:enabled},linked,preferences:{notifyAssignments:true,notifyReminders:true}};
      else {writes.push({path,method:req.method(),csrf:req.headers()['x-csrf-token'],body:req.postData()});
        if(path==='/api/line/link/start')data={code:'a'.repeat(43),openLineUrl:'https://line.me/R/oaMessage/%40fake-test/?LINK%20'+'a'.repeat(43)};
        if(path==='/api/line/me/link'&&req.method()==='DELETE')linked=false;
      }await route.fulfill({json:data});
    });
    await page.goto(origin+'/line/connect');await page.locator('#connection').waitFor();assert(await page.locator('#start').isDisabled());
    assert.match(await page.locator('#identity').textContent(),new RegExp(role));enabled=true;await page.click('#refresh');await page.waitForFunction(()=>!document.getElementById('start').disabled);
    await page.click('#start');await page.locator('#codePanel').waitFor({state:'visible'});assert.equal(await page.locator('#code').textContent(),'LINK '+'a'.repeat(43));assert((await page.locator('#openLine').getAttribute('href')).startsWith('https://line.me/R/oaMessage/%40fake-test/'));
    linked=true;await page.click('#refresh');await page.locator('#preferences').waitFor({state:'visible'});assert(await page.locator('#codePanel').isHidden());assert.equal(await page.locator('#code').textContent(),'');await page.uncheck('#reminders');await page.click('#save');await page.waitForFunction(()=>document.getElementById('message').textContent.includes('saved'));
    assert(writes.every(write=>write.csrf==='fake-csrf'));assert.equal(JSON.parse(writes.find(write=>write.method==='PUT').body).notifyReminders,false);
    for(const width of [320,390,844]){await page.setViewportSize({width,height:844});assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));}
    await page.setViewportSize({width:390,height:844});await page.screenshot({path:join(evidence,role+'.png'),fullPage:true});
    await page.click('#unlink');await page.locator('#start').waitFor({state:'visible'});assert.equal(linked,false);assert.deepEqual(errors,[]);await context.close();
  }console.log('LINE mobile screenshots: '+evidence);
});

test('mobile linking strips fragments, rejects wrong-account confirmation and external redirects', {skip:!existsSync(edge),timeout:30000},async t=>{
  const {browser,origin}=await browserFixture(t),context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();let confirmation=0;
  await page.route('**/api/**',async route=>{const path=new URL(route.request().url()).pathname;
    if(path==='/api/auth/me')return route.fulfill({json:{id:2,displayName:'Own account',role:'guide',csrfToken:'fake-csrf'}});
    if(path==='/api/line/me')return route.fulfill({json:{line:{enabled:true,receiveEnabled:true,sendEnabled:true},linked:false}});
    assert.equal(path,'/api/line/link/confirm');assert.equal(route.request().postDataJSON().linkToken,'fake-provider-token');confirmation++;
    if(confirmation===1)return route.fulfill({status:409,json:{error:'invalid_link'}});
    return route.fulfill({json:{verificationUrl:'https://external.example.invalid/steal'}});
  });
  await page.goto(origin+'/line/connect#linkToken=fake-provider-token');await page.locator('#confirmPanel').waitFor({state:'visible'});assert(!page.url().includes('#'));assert(await page.evaluate(()=>sessionStorage.getItem('oj-line-pending-link').includes('fake-provider-token')));
  await page.click('#confirm');await page.waitForFunction(()=>document.getElementById('message').textContent.includes('another staff account'));assert(page.url().startsWith(origin));
  await page.click('#confirm');await page.waitForFunction(()=>document.getElementById('message').textContent.includes('Could not complete'));assert(page.url().startsWith(origin));await context.close();
});

test('mobile stale acknowledgments require refresh and unauthenticated linking asks for app sign-in', {skip:!existsSync(edge),timeout:30000},async t=>{
  const {browser,origin}=await browserFixture(t),context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();let version=1,acknowledged=false,authenticated=true;
  await page.route('**/api/**',async route=>{const req=route.request(),path=new URL(req.url()).pathname;
    if(path==='/api/auth/me')return route.fulfill({status:authenticated?200:401,json:authenticated?{id:9,displayName:'Leader Test',role:'leader',csrfToken:'fake-csrf'}:{error:'unauthorized'}});
    if(path==='/api/line/me')return route.fulfill({json:{line:{enabled:true,receiveEnabled:true,sendEnabled:true},linked:true}});
    assert.equal(path,'/api/line/assignments/1');
    if(req.method()==='GET')return route.fulfill({json:{assignment:{id:1,version,date:'2026-10-20',start:'17:00',end:'20:15',acknowledged}}});
    if(req.postDataJSON().version!==version)return route.fulfill({status:409,json:{error:'outdated_ack'}});acknowledged=true;return route.fulfill({json:{ok:true}});
  });
  await page.goto(origin+'/line/connect?tour=1');await page.locator('#tourPanel').waitFor({state:'visible'});version=2;await page.click('#ack');await page.waitForFunction(()=>document.getElementById('message').textContent.includes('schedule changed'));
  await page.click('#refresh');await page.waitForFunction(()=>document.getElementById('tourDetails').textContent.includes('version 2'));await page.click('#ack');await page.waitForFunction(()=>document.getElementById('ackState').textContent.includes('acknowledged'));assert(acknowledged);
  authenticated=false;await page.goto(origin+'/line/connect#linkToken=fake-token-for-login');await page.locator('#signIn').waitFor({state:'visible'});assert.equal(await page.locator('#signIn').getAttribute('href'),'/login?next=line-link');assert(!page.url().includes('#'));await context.close();
});
