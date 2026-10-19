import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {createHash,createHmac} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import vm from 'node:vm';
import {assignmentFixture} from './tour-assignment-fixture.mjs';
import {createLineIntegration} from '../lib/line-integration.mjs';
import {openLinePayload} from '../lib/line-security.mjs';

const migration=readFileSync(new URL('../migrations/postgres/003_verified_line_integration.sql',import.meta.url),'utf8');
const tables=['line_verified_links','line_identity_state','line_link_requests','line_webhook_events','line_outbox_v2','line_ack_tokens','line_assignment_acknowledgments'];
const secret='fake-channel-secret-for-adapter-tests',source='U'+'a'.repeat(32);
const config=()=>({enabled:true,configured:true,receiveEnabled:true,sendEnabled:true,companyId:1,allowedUsers:[2,9],channelSecret:secret,botUserId:'U'+'c'.repeat(32),officialAccountId:'@fake-test',appOrigin:'https://example.invalid'});

async function scenario(db,execute,scalar){
  const sent=[],now=Date.parse('2026-10-19T10:00:00Z'),settings=config();let sequence=0;
  const api=createLineIntegration({db,config:settings,clock:()=>now,transport:{async issueLinkToken(){return 'fake-provider-token';},async push(to,messages,key){sent.push({to,messages,key});return {ok:true};}}});
  const user={id:2,company_id:1,role:'guide'};
  async function emit(type,extra){const raw=Buffer.from(JSON.stringify({destination:settings.botUserId,events:[{type,timestamp:now,webhookEventId:'adapter-'+(++sequence),source:{type:'user',userId:source},...extra}]}));await api.webhook(raw,createHmac('sha256',secret).update(raw).digest('base64'));}
  const start=await api.start(user);await emit('message',{message:{type:'text',text:'LINK '+start.code}});await api.workOne();
  const request=await scalar('SELECT * FROM line_link_requests');const providerToken=openLinePayload(request.encrypted_invite,secret,request.id).linkToken;
  const confirmation=await api.confirm(user,providerToken);await emit('accountLink',{link:{result:'ok',nonce:new URL(confirmation.verificationUrl).searchParams.get('nonce')}});
  await execute('INSERT INTO tour_assignments(tour_id,staff_id,user_id,assigned_by) VALUES(1,2,2,1)');
  await db.withRequest(()=>db.savepoint(()=>api.publish(1,1)));await db.withRequest(()=>db.savepoint(()=>api.publish(1,1)));await api.workOne();await api.workOne();
  const assignmentMessage=sent.find(row=>row.messages[0].quickReply).messages[0];await emit('postback',{postback:{data:assignmentMessage.quickReply.items[0].action.data}});
  const acknowledged=await api.assignment(user,1);await execute('UPDATE tours SET version=2 WHERE id=1');
  await assert.rejects(()=>api.appAcknowledge(user,1,1));await api.revoke(user);
  return {linked:(await api.status(user)).linked,acknowledged:acknowledged.acknowledged,count:Number((await scalar("SELECT COUNT(*) n FROM line_outbox_v2 WHERE kind='tour'")).n),message:assignmentMessage.text};
}

test('verified linking, publication, deduplication, acknowledgment and revocation match SQLite and PostgreSQL',async t=>{
  const f=await assignmentFixture();t.after(()=>f.db.close());
  // Copy actual baseline columns and synthetic records, then apply the portable
  // DDL portion of 003. PostgreSQL access controls are tested separately below.
  const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());sqlite.exec('PRAGMA foreign_keys=ON');
  for(const table of ['companies','users','staff_records','schedule_periods','tours','tour_assignments','shifts']){
    const columns=(await f.engine.query("SELECT column_name FROM information_schema.columns WHERE table_schema='guidepay' AND table_name=$1 ORDER BY ordinal_position",[table])).rows.map(row=>row.column_name);
    sqlite.exec(`CREATE TABLE ${table} (${columns.map(name=>'"'+name+'"'+(name==='id'?' BIGINT PRIMARY KEY':'')).join(',')})`);
    const insert=sqlite.prepare(`INSERT INTO ${table} VALUES(${columns.map(()=>'?').join(',')})`);for(const row of (await f.engine.query('SELECT * FROM '+table)).rows)insert.run(...columns.map(name=>row[name]));
  }
  sqlite.exec(migration.split('-- Same server-only boundary')[0].replaceAll('guidepay.',''));
  let depth=0;const local={prepare:sql=>sqlite.prepare(sql),withRequest:fn=>fn(),async savepoint(fn){const name='local_'+(++depth);sqlite.exec('SAVEPOINT '+name);try{const value=await fn();sqlite.exec('RELEASE SAVEPOINT '+name);return value;}catch(error){sqlite.exec('ROLLBACK TO SAVEPOINT '+name+'; RELEASE SAVEPOINT '+name);throw error;}}};
  await f.engine.exec(migration);
  const expected=await scenario(f.db,sql=>f.engine.exec(sql),async sql=>(await f.engine.query(sql)).rows[0]);
  const actual=await scenario(local,sql=>sqlite.exec(sql),async sql=>sqlite.prepare(sql).get());assert.deepEqual(actual,expected);assert.equal(actual.count,1);assert.equal(actual.acknowledged,true);assert.equal(actual.linked,false);
});

test('migration is transactional and private browser roles cannot read linking secrets or queue payloads',async t=>{
  const f=await assignmentFixture();t.after(()=>f.db.close());
  await f.engine.exec('BEGIN;'+migration+'ROLLBACK;');
  assert.equal((await f.engine.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_schema='guidepay' AND table_name='line_outbox_v2'")).rows[0].n,0);
  await f.engine.exec("CREATE ROLE anon NOLOGIN;CREATE ROLE authenticated NOLOGIN;ALTER DEFAULT PRIVILEGES IN SCHEMA guidepay GRANT SELECT ON TABLES TO anon,authenticated;");
  await f.engine.exec(migration);
  for(const table of tables){
    assert.equal((await f.engine.query('SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass',['guidepay.'+table])).rows[0].relrowsecurity,true);
    for(const role of ['anon','authenticated','public'])assert.equal((await f.engine.query("SELECT has_table_privilege($1,$2,'SELECT') allowed",[role,'guidepay.'+table])).rows[0].allowed,false);
  }
  await f.engine.exec('CREATE ROLE line_test_runtime NOLOGIN BYPASSRLS;GRANT USAGE ON SCHEMA guidepay TO line_test_runtime;GRANT SELECT ON users,staff_records,tours,tour_assignments,shifts,schedule_periods TO line_test_runtime;GRANT SELECT,INSERT,UPDATE ON '+tables.join(',')+' TO line_test_runtime;SET ROLE line_test_runtime;');
  const api=createLineIntegration({db:f.db,config:config(),clock:()=>Date.parse('2026-10-19T10:00:00Z')});
  assert.equal((await api.status({id:2,company_id:1,role:'guide'})).linked,false);assert.equal((await api.start({id:2,company_id:1,role:'guide'})).code.length,43);
  await assert.rejects(()=>f.engine.exec('CREATE TABLE guidepay.forbidden_runtime_ddl(id INTEGER)'));
  await f.engine.exec('RESET ROLE;');
});

test('actual runtime fingerprint guard requires exact migration 003 and worker disabled mode never opens a database',async()=>{
  const root=fileURLToPath(new URL('../',import.meta.url)),sourceText=readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
  const start=sourceText.indexOf('const postgresMigration='),end=sourceText.indexOf('const sourceHistory=',start),guard=sourceText.slice(start,end);
  const files=['001_sqlite35_baseline.sql','002_fractional_review_snapshots.sql','003_verified_line_integration.sql'];
  const rows=files.map((name,i)=>({version:i+1,name:name.slice(4,-4),sha256:createHash('sha256').update(readFileSync(join(root,'migrations/postgres',name))).digest('hex')}));
  const check=value=>vm.runInNewContext('(async()=>{'+guard+'})()',{db:{prepare:()=>({all:async()=>value})},readFileSync,join,createHash,__dirname:root});
  await check(rows);await assert.rejects(()=>check(rows.slice(0,2)));await assert.rejects(()=>check(rows.map(row=>({...row,sha256:row.version===3?'bad':row.sha256}))));
  const result=execFileSync(process.execPath,['scripts/line-worker.mjs','--once'],{cwd:root,env:{SYSTEMROOT:process.env.SYSTEMROOT,PATH:process.env.PATH,NODE_ENV:'test'},encoding:'utf8'});
  assert.deepEqual(JSON.parse(result),{worker:'line',status:'disabled'});
});
