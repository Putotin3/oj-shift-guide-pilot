import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {existsSync,readFileSync,mkdirSync,writeFileSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';

const edge=process.env.UI_BROWSER_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const phase=process.env.MOBILE_CAPTURE_PHASE||'after';
const evidence=process.env.UI_EVIDENCE_DIR||mkdtempSync(join(tmpdir(),'oj-mobile-nav-'));
const scenarios=[
  {name:'phone',width:360,height:800},
  {name:'small',width:320,height:568},
  {name:'large-text-wrap',width:320,height:568,wrap:true},
  {name:'landscape',width:844,height:390},
  {name:'short-landscape-wrap',width:740,height:320,wrap:true},
  {name:'tablet-boundary',width:1000,height:600}
];
function measureSidebar(){
  const sidebar=document.getElementById('sidebar'),header=document.querySelector('.topbar');
  const rect=node=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,bottom:r.bottom,right:r.right};};
  const visible=node=>{
    const r=node.getBoundingClientRect();
    if(r.width<1||r.height<1||r.left<0||r.top<0||r.right>innerWidth||r.bottom>innerHeight)return false;
    const inset=Math.min(10,r.width/4,r.height/4);
    return [[r.left+inset,r.top+inset],[r.right-inset,r.top+inset],[r.left+inset,r.bottom-inset],[r.right-inset,r.bottom-inset],[r.left+r.width/2,r.top+r.height/2]].every(([x,y])=>node.contains(document.elementFromPoint(x,y)));
  };
  const brand=sidebar.querySelector('.brand,.brand-row'),mark=brand.querySelector('.brand-mark');
  return {header:rect(header),sidebar:rect(sidebar),brand:rect(brand),brandVisible:visible(brand),markVisible:visible(mark),closeVisible:visible(document.getElementById('sidebarClose')),footerVisible:visible(document.getElementById('sidebarLogout')),navigationHeight:sidebar.querySelector('.sidebar-nav-scroll').clientHeight,headerZ:getComputedStyle(header).zIndex,sidebarZ:getComputedStyle(sidebar).zIndex};
}

for(const kind of ['guide','manager'])test(`${kind} mobile drawer branding, controls and navigation survive wrapped headers and viewport changes`,{skip:!existsSync(edge),timeout:60000},async()=>{
  mkdirSync(evidence,{recursive:true});
  const html=readFileSync(new URL(kind==='guide'?'../index.html':'../manager.html',import.meta.url));
  const server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.end(html);});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  const measurements=[],issues=[];
  try {
    browser=await chromium.launch({executablePath:edge,headless:true,timeout:15000});
    const context=await browser.newContext({viewport:{width:360,height:800},reducedMotion:'reduce'});
    const page=await context.newPage(),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(()=>{localStorage.setItem('guidepay-language','en');});
    await page.route('**/api/**',async route=>{
      assert.equal(route.request().method(),'GET','layout tests must not mutate data');
      const path=new URL(route.request().url()).pathname;
      let body={};
      if(path==='/api/auth/me')body={id:1,displayName:'Synthetic Staff',role:kind,csrfToken:'synthetic-only',permissions:kind==='manager'?['schedule:view_all','schedule:edit_all','tours:assign']:['schedule:view','shifts:view_self']};
      else if(path==='/api/profile')body={profile:{displayName:'Synthetic Staff',role:kind,email:'fixture@example.invalid'}};
      else if(path.includes('preferences'))body={preferences:{theme:'light',textSize:'normal'}};
      else if(path==='/api/schedule/staff'||path==='/api/admin/staff-records')body={staff:[]};
      else if(path==='/api/schedule/shifts')body={shifts:[]};
      else if(path==='/api/tours')body={tours:[]};
      else if(path==='/api/shift-requests')body={requests:[]};
      else if(path.includes('notifications'))body={notifications:[],unreadCount:0};
      else if(path.includes('notices'))body={notices:[]};
      else if(path.includes('training'))body={guides:[],tracks:[]};
      await route.fulfill({json:body});
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/${kind}`,{waitUntil:'networkidle'});
    await page.locator(kind==='guide'?'#sidebarDisplayName':'#sidebarRoleName').getByText('Synthetic Staff',{exact:true}).waitFor();
    const toggle=page.locator(kind==='guide'?'#menuBtn':'#menuToggle');
    for(const scenario of scenarios){
      await page.setViewportSize({width:scenario.width,height:scenario.height});
      await page.evaluate(({wrap,kind})=>{
        document.documentElement.dataset.textSize=wrap?'extra_large':'normal';
        const title=document.querySelector('.topbar h1');
        title.textContent=wrap?'Tours, staff schedules and upcoming assignments for the Osaka team':'Tours';
        if(kind==='guide')closeGuideSidebar();else closeManagerSidebar();
      },{wrap:scenario.wrap,kind});
      await toggle.click();
      const measured=await page.evaluate(measureSidebar);
      measurements.push({scenario:scenario.name,...measured});
      if(scenario.name==='phone'||scenario.wrap||scenario.name==='landscape')await page.screenshot({path:join(evidence,`${kind}-${scenario.name}-${phase}.png`)});
      for(const key of ['brandVisible','markVisible','closeVisible'])if(!measured[key])issues.push(`${scenario.name}: ${key}=false`);
      if(measured.navigationHeight<44)issues.push(`${scenario.name}: navigation only ${measured.navigationHeight}px high`);
      if(phase==='before')continue;
      if(!measured.footerVisible){
        await page.locator('#sidebarLogout').scrollIntoViewIfNeeded();
        const scrolled=await page.evaluate(measureSidebar);
        assert(scrolled.footerVisible,'logout remains reachable on short screens');
        assert(scrolled.closeVisible,'close remains accessible while the drawer scrolls');
        await page.evaluate(()=>{document.getElementById('sidebar').scrollTop=0;});
      }
      await page.locator('#sidebarClose').click({timeout:2000});
      assert.equal(await toggle.getAttribute('aria-expanded'),'false');
      await toggle.click();
      await page.mouse.click(measured.sidebar.right+12,20);
      assert.equal(await toggle.getAttribute('aria-expanded'),'false','backdrop covers the header too');
      await toggle.click();
      const nav=page.locator(kind==='guide'?'#sidebar [data-view="calendar"]':'#sidebar [data-view="tours"]');
      await nav.click();
      assert.equal(await toggle.getAttribute('aria-expanded'),'false','navigation closes the drawer');
      await toggle.click();
      await page.keyboard.press('Escape');
      assert.equal(await toggle.getAttribute('aria-expanded'),'false');
    }
    await page.setViewportSize({width:1440,height:900});
    await page.evaluate(()=>{document.documentElement.dataset.textSize='normal';});
    const desktop=await page.evaluate(()=>{const s=document.getElementById('sidebar').getBoundingClientRect(),h=document.querySelector('.topbar').getBoundingClientRect();return {sidebar:{x:s.x,right:s.right,width:s.width,height:s.height},headerX:h.x,closeDisplay:getComputedStyle(document.getElementById('sidebarClose')).display};});
    assert.equal(desktop.sidebar.x,0);assert.equal(desktop.sidebar.width,kind==='guide'?220:228);assert(desktop.headerX>=desktop.sidebar.right);assert.equal(desktop.closeDisplay,'none');
    writeFileSync(join(evidence,`${kind}-mobile-${phase}.json`),JSON.stringify({measurements,desktop,errors,issues},null,2));
    assert.deepEqual(errors,[]);
    assert.deepEqual(issues,[]);
  }finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
