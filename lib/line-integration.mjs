import {randomUUID} from 'node:crypto';
import {digest,opaqueToken,sealLinePayload,openLinePayload,verifyLineSignature} from './line-security.mjs';
import {publicVerifiedLineConfig} from './line-config.mjs';

const STAFF=new Set(['guide','training_guide','leader']);
const UID=/^U[0-9a-f]{32}$/i;
const TEN_MINUTES=600000,DAY=86400000;
function fail(reason,status=409){throw Object.assign(new Error(reason),{code:'GUIDEPAY_LINE_'+reason,status});}

/** All mutation units use the existing adapter's serialized transaction/savepoint.
 * Network I/O exists only in workOne(), after its claim transaction commits. */
export function createLineIntegration({db,config,transport,clock=Date.now,token=opaqueToken,uuid=randomUUID}){
  const one=(sql,...args)=>db.prepare(sql).get(...args);
  const all=(sql,...args)=>db.prepare(sql).all(...args);
  const run=(sql,...args)=>db.prepare(sql).run(...args);
  const atomic=fn=>db.withRequest(()=>db.savepoint(fn));
  const enabled=()=>config.configured&&config.enabled;
  const scoped=user=>enabled()&&Number(user.company_id)===config.companyId&&config.allowedUsers.includes(Number(user.id));
  async function eligible(userId){return one(`SELECT u.* FROM users u JOIN staff_records sr ON sr.user_id=u.id AND sr.company_id=u.company_id WHERE u.id=? AND u.company_id=? AND u.is_active=1 AND sr.is_active=1 AND u.role IN ('guide','training_guide','leader')`,Number(userId),config.companyId);}
  async function authorize(user){if(!scoped(user)||!STAFF.has(user.role)||!await eligible(user.id))fail('unavailable',403);}
  const link=userId=>one('SELECT * FROM line_verified_links WHERE company_id=? AND user_id=? AND is_active=1',config.companyId,Number(userId));
  async function enqueue({userId,generation=null,kind,requestId=null,tourId=null,version=null,key,payload,expiresAt=clock()+DAY}){
    const id=uuid();
    return run(`INSERT OR IGNORE INTO line_outbox_v2(id,company_id,user_id,link_generation,kind,request_id,tour_id,tour_version,event_key,payload,status,due_at,retry_key,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)`,id,config.companyId,userId,generation,kind,requestId,tourId,version,key,sealLinePayload(payload,config.channelSecret,id),clock(),uuid(),clock(),expiresAt);
  }
  async function status(user){
    if(!scoped(user))return {line:{enabled:false,receiveEnabled:false,sendEnabled:false},linked:false};
    await authorize(user);const row=await link(user.id);
    return {line:publicVerifiedLineConfig(config),linked:Boolean(row),verifiedAt:row?.verified_at||null,preferences:{notifyAssignments:row?Boolean(Number(row.notify_assignments)):true,notifyReminders:row?Boolean(Number(row.notify_reminders)):true}};
  }
  async function start(user){await authorize(user);if(!config.receiveEnabled||!config.sendEnabled)fail('disabled');return atomic(async()=>{
    await run("UPDATE line_link_requests SET status='cancelled' WHERE company_id=? AND user_id=? AND status IN ('pending','claimed','invited','confirming')",config.companyId,user.id);
    const code=token(),id=uuid(),expiresAt=clock()+TEN_MINUTES;
    await run("INSERT INTO line_link_requests(id,company_id,user_id,code_hash,status,created_at,expires_at) VALUES(?,?,?,?,'pending',?,?)",id,config.companyId,user.id,digest(code),clock(),expiresAt);
    return {code,expiresAt,openLineUrl:`https://line.me/R/oaMessage/${encodeURIComponent(config.officialAccountId)}/?${encodeURIComponent('LINK '+code)}`};
  });}
  async function revokeUser(userId){
    await run('UPDATE line_verified_links SET is_active=0,revoked_at=? WHERE company_id=? AND user_id=?',clock(),config.companyId,userId);
    await run("UPDATE line_link_requests SET status='cancelled' WHERE company_id=? AND user_id=? AND status IN ('pending','claimed','invited','confirming')",config.companyId,userId);
    await run("UPDATE line_outbox_v2 SET status='skipped',error_code='revoked' WHERE company_id=? AND user_id=? AND status IN ('pending','retry','leased')",config.companyId,userId);
  }
  async function revoke(user){await authorize(user);return atomic(async()=>{await revokeUser(user.id);return {ok:true};});}
  async function adminRevoke(companyId,userId){if(!enabled()||Number(companyId)!==config.companyId)fail('unavailable',404);return atomic(async()=>{await revokeUser(userId);return {ok:true};});}
  async function preferences(user,values){await authorize(user);if(!values||typeof values.notifyAssignments!=='boolean'||typeof values.notifyReminders!=='boolean')fail('invalid_preferences',400);await run('UPDATE line_verified_links SET notify_assignments=?,notify_reminders=? WHERE company_id=? AND user_id=?',values.notifyAssignments?1:0,values.notifyReminders?1:0,config.companyId,user.id);return status(user);}
  async function confirm(user,providerToken){await authorize(user);if(!config.receiveEnabled||!config.sendEnabled)fail('disabled');if(typeof providerToken!=='string'||providerToken.length>512)fail('invalid_link',400);return atomic(async()=>{
    const request=await one("SELECT * FROM line_link_requests WHERE company_id=? AND user_id=? AND token_hash=? AND status='invited' AND expires_at>?",config.companyId,user.id,digest(providerToken),clock());
    if(!request)fail('invalid_link');const nonce=token();
    await run("UPDATE line_link_requests SET status='confirming',nonce_hash=? WHERE id=?",digest(nonce),request.id);
    return {verificationUrl:`https://access.line.me/dialog/bot/accountLink?linkToken=${encodeURIComponent(providerToken)}&nonce=${encodeURIComponent(nonce)}`};
  });}
  async function currentAssignment(userId,tourId,version){return one(`SELECT t.* FROM tours t JOIN schedule_periods sp ON sp.id=t.schedule_period_id AND sp.company_id=t.company_id JOIN tour_assignments ta ON ta.tour_id=t.id WHERE t.id=? AND t.company_id=? AND t.version=? AND t.status<>'cancelled' AND t.archived_at IS NULL AND sp.status='published' AND ta.user_id=?`,tourId,config.companyId,version,userId);}
  async function acknowledge(source,rawToken,eventId){
    const capability=await one('SELECT * FROM line_ack_tokens WHERE company_id=? AND token_hash=?',config.companyId,digest(rawToken));
    if(!capability||Number(capability.expires_at)<=clock())return 'expired_ack';
    const verified=await link(capability.user_id);
    if(!verified||verified.line_user_id!==source||verified.generation!==capability.link_generation||!config.allowedUsers.includes(Number(capability.user_id))||!await eligible(capability.user_id))return 'revoked_ack';
    if(!await currentAssignment(capability.user_id,capability.tour_id,capability.tour_version))return 'outdated_ack';
    await run('INSERT OR IGNORE INTO line_assignment_acknowledgments(company_id,user_id,tour_id,tour_version,link_generation,event_id,acknowledged_at) VALUES(?,?,?,?,?,?,?)',config.companyId,capability.user_id,capability.tour_id,capability.tour_version,verified.generation,eventId,clock());
    await run('UPDATE line_ack_tokens SET used_at=? WHERE token_hash=?',clock(),capability.token_hash);return 'acknowledged';
  }
  async function handleEvent(event){
    const source=event.source?.userId;
    if(!UID.test(source||'')||event.source?.type!=='user')return 'ignored_source';
    const state=await one('SELECT * FROM line_identity_state WHERE company_id=? AND line_user_id=?',config.companyId,source);
    if(event.type==='unfollow'||event.type==='follow'){
      // At equal timestamps, blocking wins regardless of delivery order.
      if(state&&(Number(state.last_event_at)>event.timestamp||(Number(state.last_event_at)===event.timestamp&&(event.type!=='unfollow'||Number(state.blocked)))))return 'outdated_identity';
      await run('INSERT INTO line_identity_state(company_id,line_user_id,blocked,last_event_at) VALUES(?,?,?,?) ON CONFLICT(company_id,line_user_id) DO UPDATE SET blocked=excluded.blocked,last_event_at=excluded.last_event_at',config.companyId,source,event.type==='unfollow'?1:0,event.timestamp);
      if(event.type==='unfollow'){
        const rows=await all('SELECT user_id FROM line_verified_links WHERE company_id=? AND line_user_id=?',config.companyId,source);for(const row of rows)await revokeUser(row.user_id);
        await run("UPDATE line_link_requests SET status='cancelled' WHERE company_id=? AND line_user_id=? AND status IN ('claimed','invited','confirming')",config.companyId,source);
      }return 'identity_updated';
    }
    if(state&&(Number(state.blocked)||event.timestamp<Number(state.last_event_at)))return 'blocked_or_outdated';
    if(event.type==='message'&&event.message?.type==='text'){
      const match=String(event.message.text).match(/^LINK ([A-Za-z0-9_-]{43})$/);if(!match)return 'ignored_message';
      const request=await one("SELECT * FROM line_link_requests WHERE company_id=? AND code_hash=? AND status='pending' AND expires_at>?",config.companyId,digest(match[1]),clock());
      if(!request||!config.allowedUsers.includes(Number(request.user_id))||!await eligible(request.user_id))return 'invalid_code';
      await run("UPDATE line_link_requests SET status='claimed',line_user_id=? WHERE id=?",source,request.id);
      await enqueue({userId:request.user_id,kind:'link',requestId:request.id,key:'link:'+request.id,payload:{source},expiresAt:request.expires_at});return 'link_claimed';
    }
    if(event.type==='accountLink'){
      const nonce=event.link?.nonce;if(typeof nonce!=='string'||nonce.length>255)return 'invalid_nonce';
      const request=await one("SELECT * FROM line_link_requests WHERE company_id=? AND nonce_hash=? AND status='confirming' AND expires_at>?",config.companyId,digest(nonce),clock());
      if(!request||request.line_user_id!==source||event.timestamp<Number(request.created_at)||!config.allowedUsers.includes(Number(request.user_id))||!await eligible(request.user_id))return 'invalid_link';
      if(event.link.result!=='ok'){await run("UPDATE line_link_requests SET status='failed' WHERE id=?",request.id);return 'link_failed';}
      const owner=await one('SELECT user_id FROM line_verified_links WHERE company_id=? AND line_user_id=?',config.companyId,source);if(owner&&Number(owner.user_id)!==Number(request.user_id))return 'already_owned';
      await run('INSERT INTO line_verified_links(company_id,user_id,line_user_id,generation,is_active,verified_at) VALUES(?,?,?,?,1,?) ON CONFLICT(company_id,user_id) DO UPDATE SET line_user_id=excluded.line_user_id,generation=excluded.generation,is_active=1,verified_at=excluded.verified_at,revoked_at=NULL',config.companyId,request.user_id,source,uuid(),clock());
      await run("UPDATE line_link_requests SET status='linked',encrypted_invite=NULL WHERE id=?",request.id);
      // Advance the identity watermark so a delayed old unfollow cannot undo a newer link.
      await run('INSERT INTO line_identity_state(company_id,line_user_id,blocked,last_event_at) VALUES(?,?,0,?) ON CONFLICT(company_id,line_user_id) DO UPDATE SET blocked=0,last_event_at=excluded.last_event_at',config.companyId,source,event.timestamp);
      return 'linked';
    }
    if(event.type==='postback'){
      const match=String(event.postback?.data||'').match(/^ack=([A-Za-z0-9_-]{43})$/);return match?acknowledge(source,match[1],event.webhookEventId):'ignored_postback';
    }return 'ignored_event';
  }
  async function webhook(raw,signature){
    if(!enabled()||!config.receiveEnabled)fail('disabled',404);
    if(!verifyLineSignature(raw,signature,config.channelSecret))fail('invalid_signature',401);
    let body;try{body=JSON.parse(raw.toString('utf8'));}catch{fail('invalid_json',400);}
    if(!body||body.destination!==config.botUserId||!Array.isArray(body.events)||body.events.length>100)fail('invalid_webhook',400);
    for(const event of body.events)if(!event||typeof event.webhookEventId!=='string'||event.webhookEventId.length>128||!event.webhookEventId||!Number.isSafeInteger(event.timestamp)||event.timestamp<0||event.timestamp>clock()+300000||typeof event.type!=='string'||event.type.length>64)fail('invalid_event',400);
    for(const event of body.events)await atomic(async()=>{
      const inserted=await run('INSERT OR IGNORE INTO line_webhook_events(company_id,event_id,event_type,event_at,processed_at,outcome) VALUES(?,?,?,?,?,?)',config.companyId,event.webhookEventId,event.type,event.timestamp,clock(),'processing');
      if(!Number(inserted.changes))return;
      const outcome=await handleEvent(event);await run('UPDATE line_webhook_events SET outcome=? WHERE company_id=? AND event_id=?',outcome,config.companyId,event.webhookEventId);
    });return {ok:true};
  }
  async function recordTourChange(companyId,before,after){
    if(!enabled()||Number(companyId)!==config.companyId)return;
    const ref=after||before;if(!ref||ref.scheduleStatus!=='published')return;
    const old=new Set((before?.assignments||[]).map(a=>Number(a.userId))),next=new Set((after?.assignments||[]).map(a=>Number(a.userId)));
    for(const userId of new Set([...old,...next])){
      if(!config.allowedUsers.includes(userId)||!await eligible(userId))continue;
      const verified=await link(userId);if(!verified||!Number(verified.notify_assignments))continue;
      const kind=ref.status==='cancelled'?'cancelled':!next.has(userId)?'removed':!old.has(userId)?'assigned':'changed';
      const key=`tour:${ref.id}:v${ref.version}:u${userId}`;
      if(await one('SELECT id FROM line_outbox_v2 WHERE company_id=? AND event_key=?',config.companyId,key))continue;
      let ack=null;if(kind==='assigned'||kind==='changed'){
        ack=token();await run('INSERT INTO line_ack_tokens(token_hash,company_id,user_id,tour_id,tour_version,link_generation,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)',digest(ack),config.companyId,userId,ref.id,ref.version,verified.generation,clock(),clock()+7*DAY);
      }
      // Deliberately exclude title, notes, guest counts/contacts, meeting point and pay.
      await enqueue({userId,generation:verified.generation,kind:'tour',tourId:ref.id,version:ref.version,key,payload:{kind,date:ref.tourDate,start:ref.startTime,end:ref.endTime,ack}});
    }
  }
  async function publish(companyId,periodId){
    if(!enabled()||Number(companyId)!==config.companyId)return;
    const rows=await all("SELECT t.id,t.version,t.tour_date,t.start_time,t.end_time,t.status FROM tours t JOIN schedule_periods sp ON sp.id=t.schedule_period_id AND sp.company_id=t.company_id WHERE t.company_id=? AND sp.id=? AND sp.status='published' AND t.status<>'cancelled' AND t.archived_at IS NULL",companyId,periodId);
    for(const t of rows){const assignments=await all('SELECT user_id userId FROM tour_assignments WHERE tour_id=?',t.id);await recordTourChange(companyId,null,{id:Number(t.id),version:Number(t.version),scheduleStatus:'published',status:t.status,tourDate:t.tour_date,startTime:t.start_time,endTime:t.end_time,assignments});}
    const shifts=await all("SELECT sh.* FROM shifts sh JOIN schedule_periods sp ON sp.id=sh.schedule_period_id AND sp.company_id=sh.company_id WHERE sh.company_id=? AND sp.id=? AND sp.status='published' AND sh.status='scheduled'",companyId,periodId);
    for(const sh of shifts)await recordShiftChange(companyId,null,{id:Number(sh.id),userId:Number(sh.user_id),version:Number(sh.version),scheduleStatus:'published',workDate:sh.work_date,startTime:sh.start_time,endTime:sh.end_time},'publish');
  }
  async function recordShiftChange(companyId,before,after,kind='update'){
    if(!enabled()||Number(companyId)!==config.companyId)return;const ref=after||before;
    if(!ref||ref.scheduleStatus!=='published'||!config.allowedUsers.includes(Number(ref.userId))||!await eligible(ref.userId))return;
    const verified=await link(ref.userId);if(!verified||!Number(verified.notify_assignments))return;
    await enqueue({userId:Number(ref.userId),generation:verified.generation,kind:'reminder',key:`shift:${ref.id}:v${ref.version}:${kind}:u${ref.userId}`,payload:{kind:'shift_update',change:kind,shiftId:ref.id,version:ref.version,removed:kind==='delete',date:ref.workDate,start:ref.startTime,end:ref.endTime}});
  }
  async function reconcileReminders(){
    if(!enabled()||!config.sendEnabled)return {disabled:true};
    const today=new Date(clock()+9*3600000).toISOString().slice(0,10),tomorrow=new Date(clock()+DAY+9*3600000).toISOString().slice(0,10),endOfToday=Date.parse(today+'T15:00:00Z');
    return atomic(async()=>{
      for(const userId of config.allowedUsers){
        if(!await eligible(userId))continue;const verified=await link(userId);if(!verified||!Number(verified.notify_reminders))continue;
        const tours=await all("SELECT t.* FROM tours t JOIN schedule_periods sp ON sp.id=t.schedule_period_id AND sp.company_id=t.company_id JOIN tour_assignments ta ON ta.tour_id=t.id WHERE t.company_id=? AND ta.user_id=? AND t.tour_date=? AND t.status<>'cancelled' AND t.archived_at IS NULL AND sp.status='published'",config.companyId,userId,tomorrow);
        for(const tour of tours)await enqueue({userId,generation:verified.generation,kind:'reminder',tourId:tour.id,version:tour.version,key:`tomorrow:${today}:tour:${tour.id}:v${tour.version}:u${userId}`,payload:{kind:'tomorrow',date:tour.tour_date,start:tour.start_time,end:tour.end_time},expiresAt:endOfToday});
        const shifts=await all("SELECT sh.* FROM shifts sh JOIN schedule_periods sp ON sp.id=sh.schedule_period_id AND sp.company_id=sh.company_id WHERE sh.company_id=? AND sh.user_id=? AND sh.work_date=? AND sh.status='scheduled' AND sp.status='published'",config.companyId,userId,tomorrow);
        for(const shift of shifts)await enqueue({userId,generation:verified.generation,kind:'reminder',key:`tomorrow:${today}:shift:${shift.id}:v${shift.version}:u${userId}`,payload:{kind:'shift_reminder',shiftId:shift.id,version:shift.version,date:shift.work_date,start:shift.start_time,end:shift.end_time},expiresAt:endOfToday});
        const periods=await all('SELECT id,request_open_at,request_close_at FROM schedule_periods WHERE company_id=? AND request_open_at IS NOT NULL AND request_close_at IS NOT NULL',config.companyId);
        for(const period of periods){const open=Date.parse(period.request_open_at),close=Date.parse(period.request_close_at);if(!(open<=clock()&&clock()<close))continue;const kind=close-clock()<=DAY?'closing':clock()-open<=DAY?'opened':null;if(!kind)continue;await enqueue({userId,generation:verified.generation,kind:'reminder',key:`window:${period.id}:${kind}:${digest(period.request_open_at+period.request_close_at)}:u${userId}`,payload:{kind:'request_window',periodId:Number(period.id),windowKind:kind,windowHash:digest(period.request_open_at+period.request_close_at),date:new Date(close+9*3600000).toISOString().slice(0,10)},expiresAt:Math.min(clock()+DAY,close)});}
      }return {ok:true};
    });
  }
  async function assignment(user,tourId){await authorize(user);const t=await one(`SELECT t.* FROM tours t JOIN schedule_periods sp ON sp.id=t.schedule_period_id AND sp.company_id=t.company_id JOIN tour_assignments ta ON ta.tour_id=t.id WHERE t.company_id=? AND t.id=? AND ta.user_id=? AND sp.status='published' AND t.status<>'cancelled' AND t.archived_at IS NULL`,config.companyId,tourId,user.id);if(!t)fail('not_assigned',404);const ack=await one('SELECT acknowledged_at FROM line_assignment_acknowledgments WHERE company_id=? AND user_id=? AND tour_id=? AND tour_version=?',config.companyId,user.id,tourId,t.version);return {id:Number(t.id),version:Number(t.version),date:t.tour_date,start:t.start_time,end:t.end_time,acknowledged:Boolean(ack)};}
  async function appAcknowledge(user,tourId,version){await authorize(user);return atomic(async()=>{const t=await assignment(user,tourId);if(t.version!==version)fail('outdated_ack');const verified=await link(user.id);if(!verified)fail('not_linked');await run('INSERT OR IGNORE INTO line_assignment_acknowledgments(company_id,user_id,tour_id,tour_version,link_generation,acknowledged_at) VALUES(?,?,?,?,?,?)',config.companyId,user.id,tourId,version,verified.generation,clock());return {ok:true};});}
  async function workOne(){
    if(!enabled()||!config.sendEnabled||!transport)return {disabled:true};
    const job=await atomic(async()=>{
      await run("UPDATE line_link_requests SET status='failed',encrypted_invite=NULL WHERE company_id=? AND expires_at<=? AND status IN ('pending','claimed','invited','confirming')",config.companyId,clock());
      // Never steal an active eighth attempt while another worker is sending it.
      await run("UPDATE line_outbox_v2 SET status='dead',error_code='expired_or_exhausted' WHERE company_id=? AND (status IN ('pending','retry') OR (status='leased' AND lease_until<=?)) AND (expires_at<=? OR attempts>=8)",config.companyId,clock(),clock());
      const row=await one("SELECT * FROM line_outbox_v2 WHERE company_id=? AND expires_at>? AND attempts<8 AND ((status IN ('pending','retry') AND due_at<=?) OR (status='leased' AND lease_until<=?)) ORDER BY created_at,id LIMIT 1",config.companyId,clock(),clock(),clock());
      if(!row)return null;const lease=uuid();await run("UPDATE line_outbox_v2 SET status='leased',lease_id=?,lease_until=?,attempts=attempts+1 WHERE id=?",lease,clock()+60000,row.id);return {...row,lease_id:lease,attempts:Number(row.attempts)+1};
    });
    if(!job)return {empty:true};
    const finish=(state,error=null)=>atomic(()=>run('UPDATE line_outbox_v2 SET status=?,error_code=?,lease_id=NULL,lease_until=NULL,due_at=? WHERE id=? AND status=\'leased\' AND lease_id=?',state,error,clock()+Math.min(3600000,30000*2**(job.attempts-1)),job.id,job.lease_id));
    let providerAccepted=false;
    try{
      if(!config.allowedUsers.includes(Number(job.user_id))||!await eligible(job.user_id)){await finish('skipped','ineligible');return {skipped:true};}
      let payload=openLinePayload(job.payload,config.channelSecret,job.id),recipient;
      if(job.kind==='link'){
        let request=await one('SELECT * FROM line_link_requests WHERE company_id=? AND id=?',config.companyId,job.request_id);
        if(!request||!['claimed','invited','confirming'].includes(request.status)||Number(request.expires_at)<=clock()){await finish('skipped','expired_link');return {skipped:true};}
        recipient=request.line_user_id;
        if(!request.encrypted_invite){
          const result={linkToken:await transport.issueLinkToken(recipient)};
          await atomic(async()=>{const current=await one('SELECT * FROM line_link_requests WHERE id=?',request.id);if(current?.status!=='claimed'||Number(current.expires_at)<=clock())return;await run("UPDATE line_link_requests SET token_hash=?,encrypted_invite=?,status='invited' WHERE id=?",digest(result.linkToken),sealLinePayload(result,config.channelSecret,request.id),request.id);});
          request=await one('SELECT * FROM line_link_requests WHERE id=?',request.id);
        }
        if(!request.encrypted_invite||!['invited','confirming'].includes(request.status)){await finish('skipped','revoked');return {skipped:true};}
        const invite=openLinePayload(request.encrypted_invite,config.channelSecret,request.id);
        payload={messages:[{type:'text',text:`Confirm your staff account in the app:\n${config.appOrigin}/line/connect#linkToken=${encodeURIComponent(invite.linkToken)}`} ]};
      }else{
        const verified=await link(job.user_id);
        const preference=job.kind==='reminder'&&payload.kind!=='shift_update'?'notify_reminders':'notify_assignments';
        if(!verified||verified.generation!==job.link_generation||!Number(verified[preference])){await finish('skipped','revoked');return {skipped:true};}
        recipient=verified.line_user_id;
        if(job.tour_id){const t=await one("SELECT t.version,t.archived_at,sp.status FROM tours t JOIN schedule_periods sp ON sp.id=t.schedule_period_id AND sp.company_id=t.company_id WHERE t.id=? AND t.company_id=?",job.tour_id,config.companyId);if(!t||Number(t.version)!==Number(job.tour_version)||t.status!=='published'||t.archived_at){await finish('skipped','superseded');return {skipped:true};}}
        if(payload.shiftId){const sh=await one('SELECT sh.version,sh.status,sp.status schedule_status FROM shifts sh JOIN schedule_periods sp ON sp.id=sh.schedule_period_id AND sp.company_id=sh.company_id WHERE sh.id=? AND sh.company_id=? AND sh.user_id=?',payload.shiftId,config.companyId,job.user_id);if((!sh&&!payload.removed)||(sh&&(Number(sh.version)!==Number(payload.version)||sh.schedule_status!=='published'))){await finish('skipped','superseded');return {skipped:true};}}
        if(payload.periodId){const p=await one('SELECT request_open_at,request_close_at FROM schedule_periods WHERE id=? AND company_id=?',payload.periodId,config.companyId);if(!p||!Number.isFinite(Date.parse(p.request_close_at))||Date.parse(p.request_close_at)<=clock()||digest(p.request_open_at+p.request_close_at)!==payload.windowHash){await finish('skipped','superseded');return {skipped:true};}}
        const label=payload.kind==='request_window'?`Shift request window ${payload.windowKind}. Closing date: ${payload.date} JST`:payload.shiftId?`Shift ${payload.removed?'removed':payload.change==='publish'?'published':payload.kind==='shift_update'?'updated':'tomorrow'}\n${payload.date} ${payload.start}–${payload.end} JST`:`Tour assignment ${payload.kind}\n${payload.date} ${payload.start}–${payload.end} JST`;
        const text=`${label}\n${config.appOrigin}/line/connect${job.tour_id?'?tour='+job.tour_id:''}`;
        const message={type:'text',text};if(payload.ack)message.quickReply={items:[{type:'action',action:{type:'postback',label:'Acknowledge',data:'ack='+payload.ack,displayText:'Acknowledgment requested. Open the app to check the current status.'}}]};payload={messages:[message]};
      }
      // Recheck lease after network token issuance / concurrent revocation.
      const envelope=await atomic(async()=>{
        const current=await one("SELECT * FROM line_outbox_v2 WHERE id=? AND status='leased' AND lease_id=? AND lease_until>? AND expires_at>?",job.id,job.lease_id,clock(),clock());if(!current)return null;
        if(current.sealed_message)return openLinePayload(current.sealed_message,config.channelSecret,job.id+':message');
        const message={recipient,messages:payload.messages};await run('UPDATE line_outbox_v2 SET sealed_message=? WHERE id=?',sealLinePayload(message,config.channelSecret,job.id+':message'),job.id);return message;
      });if(!envelope)return {skipped:true};
      await transport.push(envelope.recipient,envelope.messages,job.retry_key);
      providerAccepted=true;
      await finish('accepted');return {accepted:true};
    }catch(error){
      // A failed acceptance checkpoint has an uncertain local outcome. Leave the
      // lease recoverable; retrying the frozen envelope/key resolves it at LINE.
      if(providerAccepted)throw error;
      const retry=error?.retryable===true&&job.attempts<8&&Number(job.expires_at)>clock();await finish(retry?'retry':'dead',error?.lineCode||'processing_failure');return {retry,failed:true};
    }
  }
  return {status,start,confirm,revoke,adminRevoke,preferences,webhook,recordTourChange,recordShiftChange,publish,assignment,appAcknowledge,reconcileReminders,workOne};
}
