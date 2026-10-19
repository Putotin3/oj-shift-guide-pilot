import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {existsSync,readFileSync,mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
const edge=process.env.UI_BROWSER_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const phase=process.env.COMPARISON_CAPTURE_PHASE||'after';

for(const kind of ['guide','manager'])test(`${kind} comparison headings and values fit narrow layouts without losing meaning`,{skip:!existsSync(edge),timeout:45000},async()=>{
  const server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.end(readFileSync(new URL(kind==='guide'?'../index.html':'../manager.html',import.meta.url)));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));let browser;
  const results=[],issues=[];
  try {
    browser=await chromium.launch({executablePath:edge,headless:true,timeout:15000});
    const page=await browser.newPage({viewport:{width:360,height:800},reducedMotion:'reduce'}),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/api/**',async route=>{
      assert.equal(route.request().method(),'GET');const path=new URL(route.request().url()).pathname;
      const body=path==='/api/auth/me'?{id:1,displayName:'Synthetic Staff',role:kind,csrfToken:'synthetic-only',permissions:['schedule:view_all','schedule:edit_all','tours:assign']}:
        path.includes('preferences')?{preferences:{theme:'light',textSize:'normal'}}:
        path.includes('notifications')?{notifications:[],unreadCount:0}:path.includes('notices')?{notices:[]}:
        path.includes('staff')?{staff:[]}:path==='/api/tours'?{tours:[]}:path.includes('shifts')?{shifts:[]}:{guides:[],tracks:[]};
      await route.fulfill({json:body});
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/${kind}`,{waitUntil:'networkidle'});
    const evidence=process.env.UI_EVIDENCE_DIR||mkdtempSync(join(tmpdir(),'oj-comparison-'));mkdirSync(evidence,{recursive:true});
    for(const width of [320,360,620,844])for(const locale of ['en','ja'])for(const textSize of ['normal','extra_large']){
      await page.setViewportSize({width,height:width===844?390:800});
      await page.evaluate(({kind,locale,textSize})=>{
        document.querySelectorAll('.view').forEach(el=>el.classList.remove('active'));document.getElementById('activity').classList.add('active');
        document.documentElement.dataset.textSize=textSize;
        if(kind==='guide'){
          lang=locale;
          for(const key of ['activityYourResult','activityJoinerAverage','activityTopResult'])document.querySelector(`[data-t="${key}"]`).textContent=t(key);
          activityQuarterState.comparison={metrics:[{key:'extensions',yourResult:12,joinerAverage:8.5,topResult:24},{key:'working_days',yourResult:19,joinerAverage:18,topResult:22}]};renderActivityQuarter();
        }else{
          currentLang=locale;managerActivityState.type=MANAGER_ACTIVITY_RANKING_TYPES[0];managerActivityState.userId=null;
          managerActivityState.ranking={type:managerActivityState.type,teamAverage:8.5,ranking:[{userId:2,displayName:'SyntheticGuideWithALongUnbrokenDisplayName',rank:1,score:24},{userId:3,displayName:'Synthetic Guide',rank:2,score:12}]};renderManagerActivityRanking();
        }
      },{kind,locale,textSize});
      const selector=kind==='guide'?'.compare-table':'#managerActivityRanking';
      await page.locator(selector).scrollIntoViewIfNeeded();
      const result=await page.locator(selector).evaluate((el,kind)=>{
        const box=el.getBoundingClientRect(),targets=[...el.querySelectorAll(kind==='guide'?'thead th:not(:first-child)':'.activity-ranking-head strong,.activity-ranking-average,.activity-ranking-top strong,.activity-ranking-item')];
        const headingOverflow=targets.some(node=>{const bounds=node.getBoundingClientRect(),range=document.createRange();range.selectNodeContents(node);return [...range.getClientRects()].some(rect=>rect.width&& (rect.left<bounds.left-1||rect.right>bounds.right+1));});
        return {width:box.width,right:box.right,scrollWidth:el.scrollWidth,clientWidth:el.clientWidth,headingOverflow,labels:targets.map(node=>node.textContent),fontSizes:targets.map(node=>parseFloat(getComputedStyle(node).fontSize)),values:kind==='guide'?[...el.querySelectorAll('tbody td')].map(node=>node.textContent):[...el.querySelectorAll('.activity-ranking-top b')].map(node=>node.textContent)};
      },kind);
      results.push({width,locale,textSize,...result});
      if(result.headingOverflow||result.right>width+1||result.scrollWidth>result.clientWidth+1)issues.push(`${width}/${locale}/${textSize}: comparison content overflow`);
      if(kind==='guide')assert.deepEqual(result.values,['12','8.5','24','19','18','22']);
      else assert.deepEqual(result.values,['24']);
      if(phase==='after'&&kind==='guide')assert(result.fontSizes.every(size=>size>=12),'comparison headings retain a readable base size');
      if(width===360&&locale==='en'&&textSize==='normal'||width===320&&locale==='ja'&&textSize==='extra_large')await page.screenshot({path:join(evidence,`${kind}-comparison-${width}-${locale}-${textSize}-${phase}.png`)});
    }
    writeFileSync(join(evidence,`${kind}-comparison-${phase}.json`),JSON.stringify({results,issues,errors},null,2));
    assert.deepEqual(errors,[]);assert.deepEqual(issues,[]);
  }finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
