import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHmac} from 'node:crypto';
import {assignmentFixture} from './tour-assignment-fixture.mjs';
import {createLineIntegration} from '../lib/line-integration.mjs';
import {openLinePayload} from '../lib/line-security.mjs';
import {request} from './helpers.mjs';
import {createPostgresDatabase} from '../lib/postgres-database.mjs';
import {readLineRawBody} from '../lib/line-security.mjs';
import http from 'node:http';

const source='U'+'a'.repeat(32),other='U'+'b'.repeat(32);
const secret='fake-channel-secret-for-tests-only';
async function fixture(){
  const f=await assignmentFixture();await f.engine.exec(readFileSync(new URL('../migrations/postgres/003_verified_line_integration.sql',import.meta.url),'utf8'));
  let now=Date.parse('2026-10-19T10:00:00Z'),event=0;const sent=[];
  const config={enabled:true,configured:true,receiveEnabled:true,sendEnabled:true,companyId:1,allowedUsers:[2,3,9],channelSecret:secret,botUserId:'U'+'c'.repeat(32),officialAccountId:'@fake-test',appOrigin:'https://example.invalid'};
  const transport={async issueLinkToken(){return 'fake-provider-link-token-'+event;},async push(to,messages,key){sent.push({to,messages,key});return {ok:true};}};
  const api=createLineIntegration({db:f.db,config,transport,clock:()=>now});
  const user=id=>({id,company_id:1,role:id===9?'leader':'guide'});
  const emit=async(type,extra={},who=source,time=now,id='event-'+(++event))=>{const raw=Buffer.from(JSON.stringify({destination:config.botUserId,events:[{type,timestamp:time,webhookEventId:id,source:{type:'user',userId:who},...extra}]}));return api.webhook(raw,createHmac('sha256',secret).update(raw).digest('base64'));};
  const one=async sql=>(await f.engine.query(sql)).rows[0];
  async function connect(id=2,who=source){const start=await api.start(user(id));await emit('message',{message:{type:'text',text:'LINK '+start.code}},who);await api.workOne();const request=await one(`SELECT * FROM line_link_requests WHERE user_id=${id} ORDER BY created_at DESC LIMIT 1`);const token=openLinePayload(request.encrypted_invite,secret,request.id).linkToken;const confirmation=await api.confirm(user(id),token);const nonce=new URL(confirmation.verificationUrl).searchParams.get('nonce');await emit('accountLink',{link:{result:'ok',nonce}},who);return {start,token,nonce};}
  async function tour(version=1,ids=[2,9]){await f.engine.exec(`UPDATE tours SET version=${version} WHERE id=1;DELETE FROM tour_assignments WHERE tour_id=1;`);for(const id of ids)await f.engine.query('INSERT INTO tour_assignments(tour_id,staff_id,user_id,assigned_by) VALUES(1,$1,$1,1)',[id]);return {id:1,version,scheduleStatus:'published',status:'scheduled',tourDate:'2026-10-19',startTime:'17:00',endTime:'20:15',title:'PRIVATE GUEST CONTACT',note:'PRIVATE PAY',assignments:ids.map(userId=>({userId}))};}
  return {...f,api,config,transport,sent,user,emit,one,connect,tour,tick:ms=>{now+=ms;},now:()=>now};
}

test('signed account-link flow proves both owners; replay and pasted identities cannot link',async t=>{
  const f=await fixture();t.after(()=>f.db.close());
  await assert.rejects(()=>f.api.webhook(Buffer.from('{}'),'bad'),e=>e.status===401);
  assert.equal((await f.api.status(f.user(2))).linked,false);
  const a=await f.api.start(f.user(2));
  await f.emit('message',{message:{type:'text',text:'LINK '+a.code}},source,f.now(),'same-event');
  await f.emit('message',{message:{type:'text',text:'LINK '+a.code}},source,f.now(),'same-event');
  assert.equal(Number((await f.one('SELECT COUNT(*) n FROM line_outbox_v2')).n),1);
  await f.api.workOne();assert.equal(f.sent.length,1);
  const request=await f.one('SELECT * FROM line_link_requests');const token=openLinePayload(request.encrypted_invite,secret,request.id).linkToken;
  await assert.rejects(()=>f.api.confirm(f.user(3),token));
  assert.equal((await f.api.status(f.user(2))).linked,false);
  const url=new URL((await f.api.confirm(f.user(2),token)).verificationUrl),nonce=url.searchParams.get('nonce');
  await f.emit('accountLink',{link:{result:'ok',nonce}},other);assert.equal((await f.api.status(f.user(2))).linked,false);
  await f.emit('accountLink',{link:{result:'ok',nonce}});assert.equal((await f.api.status(f.user(2))).linked,true);
  const generation=(await f.one('SELECT generation FROM line_verified_links')).generation;
  await f.emit('accountLink',{link:{result:'ok',nonce}});assert.equal((await f.one('SELECT generation FROM line_verified_links')).generation,generation);
  await assert.rejects(()=>f.api.start({...f.user(2),company_id:2}),e=>e.status===403);
  await assert.rejects(()=>f.api.start({...f.user(1),role:'manager'}),e=>e.status===403);
  await assert.rejects(()=>f.api.start(f.user(4)),e=>e.status===403);
});

test('guide and leader notifications are minimal, deduplicated, version-bound and revoked safely',async t=>{
  const f=await fixture();t.after(()=>f.db.close());await f.connect();await f.connect(9,other);f.sent.length=0;
  const tour=await f.tour();await f.db.withRequest(()=>f.db.savepoint(()=>f.api.recordTourChange(1,null,tour)));
  await f.db.withRequest(()=>f.db.savepoint(()=>f.api.recordTourChange(1,null,tour)));
  assert.equal(Number((await f.one("SELECT COUNT(*) n FROM line_outbox_v2 WHERE kind='tour'")).n),2);
  await f.api.workOne();await f.api.workOne();assert.equal(f.sent.length,2);
  assert(!JSON.stringify(f.sent).includes('PRIVATE'));assert(f.sent.every(s=>s.messages[0].text.includes('https://example.invalid/line/connect?tour=1')));
  const guide=f.sent.find(s=>s.to===source),ack=guide.messages[0].quickReply.items[0].action.data;
  await f.emit('postback',{postback:{data:ack}},other);assert.equal(Number((await f.one('SELECT COUNT(*) n FROM line_assignment_acknowledgments')).n),0);
  await f.emit('postback',{postback:{data:ack}});await f.emit('postback',{postback:{data:ack}});
  assert.equal(Number((await f.one('SELECT COUNT(*) n FROM line_assignment_acknowledgments')).n),1);
  const next=await f.tour(2);await f.db.withRequest(()=>f.db.savepoint(()=>f.api.recordTourChange(1,tour,next)));
  await f.emit('postback',{postback:{data:ack}});assert.equal((await f.one("SELECT outcome FROM line_webhook_events ORDER BY processed_at DESC,event_id DESC LIMIT 1")).outcome,'outdated_ack');
  await assert.rejects(()=>f.api.appAcknowledge(f.user(2),1,1));
  await f.api.revoke(f.user(2));await f.api.workOne();
  assert.equal((await f.api.status(f.user(2))).linked,false);
  await f.emit('postback',{postback:{data:ack}});
  assert.equal(Number((await f.one('SELECT COUNT(*) n FROM line_assignment_acknowledgments')).n),1);
  await assert.rejects(()=>f.api.assignment(f.user(3),1),e=>e.status===404);
});

test('queue retry/backoff, leases, recovery and provider keys survive failures without blocking assignment',async t=>{
  const f=await fixture();t.after(()=>f.db.close());await f.connect();const tour=await f.tour(1,[2]);
  let calls=0;const keys=[];f.transport.push=async(to,messages,key)=>{calls++;keys.push(key);if(calls===1)throw Object.assign(new Error('fake outage'),{retryable:true,lineCode:'unreachable'});return {ok:true};};
  await f.db.withRequest(()=>f.db.savepoint(()=>f.api.recordTourChange(1,null,tour)));assert.equal(calls,0);
  assert.equal((await f.api.workOne()).retry,true);assert.equal((await f.api.workOne()).empty,true);
  f.tick(30001);assert.equal((await f.api.workOne()).accepted,true);assert.equal(keys[0],keys[1]);
  const next=await f.tour(2,[2]);await f.db.withRequest(()=>f.db.savepoint(()=>f.api.recordTourChange(1,tour,next)));
  await f.engine.query("UPDATE line_outbox_v2 SET status='leased',lease_until=$1,lease_id='crashed-worker' WHERE kind='tour' AND tour_version=2",[f.now()+60000]);
  assert.equal((await f.api.workOne()).empty,true);f.tick(60001);assert.equal((await f.api.workOne()).accepted,true);
  assert.equal((await f.api.workOne()).empty,true);
});

test('expired requests, reordered identity events, disabled flags and inactive users fail closed',async t=>{
  const f=await fixture();t.after(()=>f.db.close());await f.connect();const linkedAt=f.now();
  await f.emit('unfollow',{},source,linkedAt-1);assert.equal((await f.api.status(f.user(2))).linked,true);
  f.tick(1);await f.emit('unfollow');assert.equal((await f.api.status(f.user(2))).linked,false);
  await f.emit('follow',{},source,linkedAt);assert.equal((await f.api.status(f.user(2))).linked,false);
  const start=await f.api.start(f.user(3));f.tick(600001);await f.emit('message',{message:{type:'text',text:'LINK '+start.code}},other);
  assert.equal(Number((await f.one("SELECT COUNT(*) n FROM line_outbox_v2 WHERE user_id=3")).n),0);
  f.config.sendEnabled=false;assert.equal((await f.api.workOne()).disabled,true);
  await assert.rejects(()=>f.api.start(f.user(2)));f.config.receiveEnabled=false;
  await assert.rejects(()=>f.emit('follow'),e=>e.status===404);
  await f.engine.exec('UPDATE staff_records SET is_active=0 WHERE user_id=9');
  await assert.rejects(()=>f.api.start(f.user(9)),e=>e.status===403);
});

test('authenticated HTTP linking and acknowledgments retain CSRF and leader/tenant permission boundaries',async t=>{
  const f=await fixture();t.after(()=>f.db.close());Object.assign(f.c,{LINE_INTEGRATION:f.api});let body={};f.c.readJson=async()=>body;
  assert.equal((await request(f.c,'/api/line/me')).status,401);
  assert.equal((await request(f.c,'/api/line/link/start',{sid:'guide',method:'POST'})).status,403);
  body={lineUserId:source};assert.equal((await request(f.c,'/api/line/me/link',{sid:'guide',method:'POST',csrf:'fixture'})).status,410);
  assert.equal((await request(f.c,'/api/line/link/start',{sid:'leader',method:'POST',csrf:'fixture'})).status,200);
  assert.equal((await request(f.c,'/api/admin/line/status',{sid:'leader'})).status,403);
  await f.connect();await f.tour();body={version:1};
  assert.equal((await request(f.c,'/api/line/assignments/1',{sid:'guide',method:'POST',csrf:'fixture'})).status,200);
  assert.equal((await request(f.c,'/api/line/assignments/1',{sid:'guide'})).body.assignment.acknowledged,true);
  await f.engine.exec('UPDATE tours SET version=2 WHERE id=1');
  assert.equal((await request(f.c,'/api/line/assignments/1',{sid:'guide',method:'POST',csrf:'fixture'})).status,409);
  assert.equal((await request(f.c,'/api/admin/line/users/2/link',{sid:'manager',method:'DELETE',csrf:'fixture'})).status,200);
  assert.equal((await f.api.status(f.user(2))).linked,false);
});

test('publication, updates, cancellation and reminders create durable minimal messages once',async t=>{
  const f=await fixture();t.after(()=>f.db.close());await f.connect();await f.connect(9,other);f.sent.length=0;
  const first=await f.tour();await f.db.withRequest(()=>f.db.savepoint(()=>f.api.publish(1,1)));await f.db.withRequest(()=>f.db.savepoint(()=>f.api.publish(1,1)));
  assert.equal(Number((await f.one("SELECT COUNT(*) n FROM line_outbox_v2 WHERE kind='tour'")).n),2);
  const before=Number((await f.one('SELECT COUNT(*) n FROM line_outbox_v2')).n);
  await assert.rejects(()=>f.db.withRequest(()=>f.db.savepoint(async()=>{await f.api.recordTourChange(1,first,{...first,version:99});throw new Error('synthetic business rollback');})));
  assert.equal(Number((await f.one('SELECT COUNT(*) n FROM line_outbox_v2')).n),before);
  await f.engine.exec("UPDATE tours SET version=2,status='cancelled' WHERE id=1");
  await f.db.withRequest(()=>f.db.savepoint(()=>f.api.recordTourChange(1,first,{...first,version:2,status:'cancelled'})));
  for(let i=0;i<6;i++)await f.api.workOne();assert.equal(f.sent.length,4);const cancellations=f.sent.filter(s=>s.messages[0].text.startsWith('Tour'));assert.equal(cancellations.length,2);assert(cancellations.every(s=>s.messages[0].text.includes('cancelled')&&!s.messages[0].quickReply));
  await f.engine.exec("UPDATE tours SET version=3,status='scheduled',tour_date='2026-10-20' WHERE id=1;UPDATE shifts SET work_date='2026-10-20';UPDATE schedule_periods SET request_open_at='2026-10-19T00:00:00Z',request_close_at='2026-10-20T00:00:00Z' WHERE id=1;");
  await f.api.reconcileReminders();const count=Number((await f.one("SELECT COUNT(*) n FROM line_outbox_v2 WHERE kind='reminder' AND event_key LIKE 'tomorrow:%' OR event_key LIKE 'window:%'")).n);assert.equal(count,6);
  await f.api.reconcileReminders();assert.equal(Number((await f.one("SELECT COUNT(*) n FROM line_outbox_v2 WHERE kind='reminder' AND event_key NOT LIKE 'shift:%'")).n),count);
  for(let i=0;i<6;i++)await f.api.workOne();assert.equal(f.sent.length,10);
  await f.api.preferences(f.user(2),{notifyAssignments:true,notifyReminders:false});
  await f.engine.exec("UPDATE shifts SET version=2 WHERE user_id=2");await f.api.reconcileReminders();assert.equal(Number((await f.one("SELECT COUNT(*) n FROM line_outbox_v2 WHERE kind='reminder' AND event_key NOT LIKE 'shift:%'")).n),count);
});

test('independent workers respect committed leases and cannot steal an active final attempt',async t=>{
  const f=await fixture();t.after(()=>f.db.close());await f.connect();await f.tour(1,[2]);
  // PGlite has one physical connection. Emulate a pool of size one correctly:
  // each checkout owns it until release; no transactions share a client.
  let tail=Promise.resolve(),held=0;const queries=[];
  const db=createPostgresDatabase({pool:{on(){},async connect(){const previous=tail;let unlock;tail=new Promise(resolve=>{unlock=resolve;});await previous;held++;return {async query(sql,args=[]){queries.push(sql);if(sql.startsWith('SET search_path')){await f.engine.exec(sql);return {rows:[],rowCount:0};}return f.engine.query(sql,args);},release(){held--;unlock();}};},async end(){}}});
  t.after(()=>db.close());
  let releaseSend,started;const gate=new Promise(resolve=>{releaseSend=resolve;}),atSend=new Promise(resolve=>{started=resolve;});let pushes=0;
  const transport={async push(){assert.equal(held,0,'no connection/write lock held during provider I/O');pushes++;started();await gate;return {ok:true};}};
  const first=createLineIntegration({db,config:f.config,transport,clock:f.now}),second=createLineIntegration({db,config:f.config,transport,clock:f.now});
  const tour=await f.tour(1,[2]);await db.withRequest(()=>db.savepoint(()=>first.recordTourChange(1,null,tour)));
  await f.engine.exec("UPDATE line_outbox_v2 SET attempts=7 WHERE kind='tour'");
  const send=first.workOne();await atSend;assert.equal((await second.workOne()).empty,true);
  assert.equal((await f.one("SELECT status FROM line_outbox_v2 WHERE kind='tour'")).status,'leased');releaseSend();assert.equal((await send).accepted,true);assert.equal(pushes,1);
  assert(queries.some(sql=>sql.includes('pg_advisory_xact_lock')));assert.equal((await f.one("SELECT status FROM line_outbox_v2 WHERE kind='tour'")).status,'accepted');
});

test('provider acceptance followed by a failed checkpoint recovers with identical encrypted message and key',async t=>{
  const f=await fixture();t.after(()=>f.db.close());await f.connect();const tour=await f.tour(1,[2]);await f.db.withRequest(()=>f.db.savepoint(()=>f.api.recordTourChange(1,null,tour)));
  const original=f.db.prepare;let failCheckpoint=true;const calls=[];
  f.db.prepare=sql=>{
    const statement=original(sql);
    return {...statement,run:async(...args)=>{
      if(failCheckpoint&&sql.startsWith('UPDATE line_outbox_v2 SET status=?')&&args[0]==='accepted'){
        failCheckpoint=false;throw Object.assign(new Error('synthetic checkpoint failure'),{code:'GUIDEPAY_SYNTHETIC'});
      }
      return statement.run(...args);
    }};
  };t.after(()=>{f.db.prepare=original;});
  f.transport.push=async(to,messages,key)=>{calls.push({to,messages,key});return {ok:true};};
  await assert.rejects(()=>f.api.workOne());assert.equal((await f.one("SELECT status FROM line_outbox_v2 WHERE kind='tour'")).status,'leased');
  f.config.appOrigin='https://changed.example.invalid';f.tick(60001);assert.equal((await f.api.workOne()).accepted,true);assert.deepEqual(calls[1],calls[0]);
  assert(!JSON.stringify(await f.one("SELECT payload,sealed_message FROM line_outbox_v2 WHERE kind='tour'")).includes('https://example.invalid'));
});

test('wrong destination, malformed signed events, relinking attacks and inactive recipients cannot mutate links or send',async t=>{
  const f=await fixture();t.after(()=>f.db.close());const sign=raw=>createHmac('sha256',secret).update(raw).digest('base64');
  for(const value of [null,{destination:other,events:[]},{destination:f.config.botUserId,events:[{type:'follow',timestamp:-1,webhookEventId:'bad'}]}]){const raw=Buffer.from(JSON.stringify(value));await assert.rejects(()=>f.api.webhook(raw,sign(raw)),e=>e.status===400);}
  const empty=Buffer.from(JSON.stringify({destination:f.config.botUserId,events:[]}));assert.equal((await f.api.webhook(empty,sign(empty))).ok,true);
  await f.connect();await f.connect(3,source);assert.equal((await f.api.status(f.user(3))).linked,false);assert.equal((await f.api.status(f.user(2))).linked,true);
  await f.emit('follow',{},source,f.now()+300001).then(()=>assert.fail('future timestamp accepted'),error=>assert.equal(error.status,400));
  const tour=await f.tour(1,[2]);await f.db.withRequest(()=>f.db.savepoint(()=>f.api.recordTourChange(1,null,tour)));const count=f.sent.length;
  await f.engine.exec('UPDATE users SET is_active=0 WHERE id=2');assert.equal((await f.api.workOne()).skipped,true);assert.equal(f.sent.length,count);
  await assert.rejects(()=>f.api.confirm(f.user(2),'fake-token'),e=>e.status===403);
});

test('equal-time unfollow wins, archived tours reject acknowledgments, and tomorrow reminders expire at Japan midnight',async t=>{
  const f=await fixture();t.after(()=>f.db.close());await f.connect();await f.emit('unfollow');assert.equal((await f.api.status(f.user(2))).linked,false);
  await f.emit('follow');assert.equal((await f.one('SELECT blocked FROM line_identity_state')).blocked,1);
  f.tick(1);await f.emit('follow');await f.connect();const tour=await f.tour(1,[2]);await f.db.withRequest(()=>f.db.savepoint(()=>f.api.recordTourChange(1,null,tour)));await f.api.workOne();
  const ack=f.sent.at(-1).messages[0].quickReply.items[0].action.data;await f.engine.exec("UPDATE tours SET archived_at='2026-10-19' WHERE id=1");await f.emit('postback',{postback:{data:ack}});
  assert.equal(Number((await f.one('SELECT COUNT(*) n FROM line_assignment_acknowledgments')).n),0);
  await assert.rejects(()=>f.api.assignment(f.user(2),1),e=>e.status===404);
  await f.engine.exec("UPDATE tours SET archived_at=NULL,tour_date='2026-10-20' WHERE id=1;UPDATE shifts SET work_date='2026-10-20';");
  await f.api.reconcileReminders();const count=f.sent.length;
  f.tick(Date.parse('2026-10-19T15:00:00Z')-f.now());assert.equal((await f.api.workOne()).empty,true);assert.equal(f.sent.length,count);
});

test('real webhook HTTP route authenticates raw bytes before parsing, bounds input and deduplicates retries',async t=>{
  const f=await fixture();t.after(()=>f.db.close());Object.assign(f.c,{LINE_INTEGRATION:f.api,readLineRawBody});
  const server=http.createServer(f.c.handle);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port;
  const post=async(body,signature)=>fetch(origin+'/api/webhooks/line',{method:'POST',headers:{'content-type':'application/json','x-line-signature':signature||createHmac('sha256',secret).update(body).digest('base64')},body});
  const empty=JSON.stringify({destination:f.config.botUserId,events:[]});assert.equal((await post(empty)).status,200);assert.equal((await post(empty,'invalid')).status,401);
  const signature=createHmac('sha256',secret).update(empty).digest('base64');assert.equal((await post(empty+' ',signature)).status,401);assert.equal((await post('null')).status,400);assert.equal((await post(' '.repeat(256*1024+1))).status,413);
  const start=await f.api.start(f.user(2)),body=JSON.stringify({destination:f.config.botUserId,events:[{type:'message',webhookEventId:'http-repeat',timestamp:f.now(),source:{type:'user',userId:source},message:{type:'text',text:'LINK '+start.code}}]});
  assert.equal((await post(body)).status,200);assert.equal((await post(body)).status,200);assert.equal(Number((await f.one('SELECT COUNT(*) n FROM line_outbox_v2')).n),1);assert.equal(f.sent.length,0);
});

test('rescheduled or disabled request windows invalidate queued reminders before sending',async t=>{
  const f=await fixture();t.after(()=>f.db.close());await f.connect();const count=f.sent.length;
  await f.engine.exec("UPDATE schedule_periods SET request_open_at='2026-10-19T00:00:00Z',request_close_at='2026-10-20T00:00:00Z' WHERE id=1");await f.api.reconcileReminders();
  await f.engine.exec("UPDATE schedule_periods SET request_close_at='2026-10-25T00:00:00Z' WHERE id=1");assert.equal((await f.api.workOne()).skipped,true);
  await f.api.reconcileReminders();await f.engine.exec('UPDATE schedule_periods SET request_close_at=NULL WHERE id=1');assert.equal((await f.api.workOne()).skipped,true);assert.equal(f.sent.length,count);
});
