import test from 'node:test';
import assert from 'node:assert/strict';
import {assignmentFixture} from './tour-assignment-fixture.mjs';
import {request,plain,pageFunctions,database,functions,serverSource} from './helpers.mjs';
async function assign(c,body,sid='manager',csrf='fixture') {
  c.readJson=async()=>body;
  return request(c,'/api/tours/1/assignments',{sid,method:'PUT',csrf});
}

test('manager and leader actors persist active leader targets by names and IDs with audit and notification',async()=>{
  const {c,db,engine,queries}=await assignmentFixture();
  try {
    let version=1;
    for(const actor of ['manager','leader'])for(const target of [{guideNames:['Staff 10']},{guideUserIds:[10]}]) {
      const result=await assign(c,{...target,expectedVersion:version},actor);
      assert.equal(result.status,200,JSON.stringify(result.body));
      assert.deepEqual(plain(result.body.tour.guideNames),['Staff 10']);
      assert.equal(result.body.tour.assignments[0].role,'leader');
      assert.equal(result.body.tour.version,++version);
      const saved=(await engine.query('SELECT user_id,staff_id,assigned_by FROM tour_assignments WHERE tour_id=1')).rows;
      assert.deepEqual(saved,[{user_id:10,staff_id:10,assigned_by:actor==='manager'?1:9}]);
      assert.equal((await engine.query("SELECT role FROM users WHERE id=10")).rows[0].role,'leader');
    }
    assert.equal((await engine.query("SELECT COUNT(*)::int count FROM audit_log WHERE action='tour.assignments'")).rows[0].count,4);
    assert.equal((await engine.query("SELECT COUNT(*)::int count FROM notifications WHERE user_id=10 AND type='tour_assigned'")).rows[0].count,1);
    assert(queries.some(row=>row.sql.includes('pg_advisory_xact_lock')),'assignment writes retain the global lock');
    const reloaded=await request(c,'/api/tours?from=2026-10-19&to=2026-10-19',{sid:'leader'});
    assert.deepEqual(plain(reloaded.body.tours[0].guideNames),['Staff 10']);
    assert.equal(c.hasPermission({role:'leader'},'tours:assign'),true);
    assert.equal(c.hasPermission({role:'leader'},'schedule:edit_all'),true);
    assert.equal(c.hasPermission({role:'leader'},'accounts:manage'),false);
  }finally{await db.close();}
});

test('inactive, unlinked, cross-company and manager targets are rejected consistently without mutations',async()=>{
  const {c,db,engine,queries}=await assignmentFixture();
  try {
    await engine.exec(`UPDATE users SET is_active=0 WHERE id=10;
      UPDATE users SET is_active=0 WHERE id=5;
      UPDATE staff_records SET is_active=0 WHERE id IN (8,9);
      INSERT INTO users(id,company_id,email,display_name,role,password_hash) VALUES(14,2,'other@example.invalid','Other leader','leader','synthetic'),(15,1,'unlinked@example.invalid','Unlinked leader','leader','synthetic');
      INSERT INTO staff_records(id,company_id,user_id,display_name,role) VALUES(14,2,14,'Other leader','leader');`);
    for(const [id,name] of [[10,'Staff 10'],[9,'Staff 9'],[8,'Staff 8'],[5,'Staff 5'],[14,'Other leader'],[15,'Unlinked leader'],[1,'Staff 1']])for(const body of [{guideUserIds:[id]},{guideNames:[name]}]) {
      queries.length=0;
      const result=await assign(c,{...body,expectedVersion:1});
      assert.equal(result.status,400,JSON.stringify({body,result}));
      assert.match(result.body.error,/^guide_not_found:/);
      assert(!queries.some(row=>/^(?:INSERT|UPDATE|DELETE|BEGIN)|pg_advisory_xact_lock/.test(row.sql)));
    }
    assert.equal((await engine.query('SELECT version FROM tours WHERE id=1')).rows[0].version,1);
    assert.equal((await engine.query('SELECT COUNT(*)::int count FROM tour_assignments')).rows[0].count,0);
  }finally{await db.close();}
});

test('existing guides, version conflicts, CSRF and actor permissions retain their behavior',async()=>{
  const {c,db,engine}=await assignmentFixture();
  try {
    await engine.exec("UPDATE users SET role='training_guide' WHERE id=7; UPDATE staff_records SET role='training_guide' WHERE id=7;");
    for(const [index,target] of [{guideNames:['Staff 2']},{guideUserIds:[2]}].entries())assert.equal((await assign(c,{...target,expectedVersion:index+1})).status,200);
    assert.equal((await assign(c,{guideUserIds:[10],expectedVersion:1})).status,409);
    assert.equal((await assign(c,{guideUserIds:[10],expectedVersion:3},'guide')).status,403);
    assert.equal((await assign(c,{guideUserIds:[10],expectedVersion:3},'leader','wrong')).status,403);
    assert.equal((await assign(c,{guideUserIds:[10]})).status,400);
    assert.deepEqual((await engine.query('SELECT user_id FROM tour_assignments')).rows,[{user_id:2}]);
    assert.equal((await engine.query('SELECT version FROM tours WHERE id=1')).rows[0].version,3);
    for(const body of [{guideNames:['Staff 7']},{guideUserIds:[7]}])assert.equal(Number((await c.normalizeTourAssignees(1,body))[0].id),7);
    const shifts=(await engine.query('SELECT start_time,end_time FROM shifts ORDER BY id')).rows;
    assert.deepEqual(shifts,[{start_time:'16:00',end_time:'22:00'},{start_time:'13:00',end_time:'22:00'}]);
  }finally{await db.close();}
});

test('assignment eligibility is equivalent in SQLite and PostgreSQL',async()=>{
  const {c,db,engine}=await assignmentFixture(),local=database();
  try {
    for(const table of ['users','staff_records']) {
      const columns=(await engine.query('SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position',['guidepay',table])).rows.map(row=>row.column_name);
      local.sqlite.exec(`CREATE TABLE ${table} (${columns.map(column=>'"'+column+'"').join(',')})`);
      const insert=local.sqlite.prepare(`INSERT INTO ${table} VALUES (${columns.map(()=>'?').join(',')})`);
      for(const row of (await engine.query(`SELECT * FROM ${table}`)).rows)insert.run(...columns.map(column=>row[column]));
    }
    const sqliteContext=functions(serverSource,{db:local.db});
    for(const body of [{guideNames:['Staff 10']},{guideUserIds:[10]},{guideNames:['Staff 2']},{guideUserIds:[2]}])assert.deepEqual(plain(await sqliteContext.normalizeTourAssignees(1,body)),plain(await c.normalizeTourAssignees(1,body)));
    local.sqlite.exec('UPDATE staff_records SET is_active=0 WHERE id=10');
    for(const body of [{guideNames:['Staff 10']},{guideUserIds:[10]}])await assert.rejects(()=>sqliteContext.normalizeTourAssignees(1,body),/guide_not_found:/);
  }finally{local.sqlite.close();await db.close();}
});

test('assignment failures explain safe validation categories without exposing names or server details',async()=>{
  const toasts=[],c=pageFunctions('manager.html',{managerAssignmentRequests:new Map(),currentLang:'en'}).context;
  c.ensureManagerCsrf=async()=> 'fixture';c.showToast=message=>toasts.push(message);
  c.loadManagerTourRange=async()=>{};
  for(const [status,error,pattern] of [[400,'guide_not_found:private-name',/inactive or unavailable/],[409,'version_conflict',/tour changed/],[403,'forbidden',/permission/],[403,'invalid_csrf',/Sign in again/],[500,'private-database-detail',/Try again shortly/]]) {
    c.fetch=async()=>({ok:false,status,json:async()=>({error})});
    assert.equal(await c.persistManagerTourAssignment({backendId:1,date:'2026-10-19',version:1},['Target']),false);
    const message=toasts.at(-1);assert.match(message,pattern);assert(!message.includes('private-'));
  }
  c.currentLang='ja';assert.match(c.managerAssignmentErrorMessage(400,'guide_not_found:private-name'),/リーダー/);
});

test('tour creation catalog includes active linked leaders through the shared schedule roster',async()=>{
  const calls=[],catalog={types:[],guides:[]};
  const {context:c}=pageFunctions('manager.html',{managerTourAdder:catalog});
  c.fetch=async url=>{calls.push(url);return {ok:true,json:async()=>url==='/api/tour-types'?{tourTypes:[]}:{staff:[{userId:9,displayName:'Leader',role:'leader',isActive:true},{userId:2,displayName:'Guide',role:'guide',isActive:true},{userId:10,displayName:'Inactive',role:'leader',isActive:false},{userId:1,role:'manager',isActive:true},{userId:null,displayName:'No login',role:'leader',isActive:true}]}};};
  await c.loadTourAdderCatalog();
  assert.deepEqual(plain(catalog.guides.map(row=>row.name)),['Leader','Guide']);
  assert(calls.includes('/api/schedule/staff'));
  assert(!calls.includes('/api/admin/users'),'leaders do not need account-management permission');
});
