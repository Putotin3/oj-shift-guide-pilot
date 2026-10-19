import test from 'node:test';
import assert from 'node:assert/strict';
import { request, database, functions, serverSource, plain } from './helpers.mjs';
import { rosterFixture as fixture } from './roster-fixture.mjs';

test('real dated staff endpoint returns a full 13-person roster without training writes or per-person reads',async()=>{
  const {c,db,queries}=await fixture();
  try {
    const response=await request(c,'/api/schedule/staff?date=2026-10-19',{sid:'manager'});
    assert.equal(response.status,200);
    assert.equal(response.body.staff.length,13);
    const writes=queries.filter(row=>/^(?:INSERT|UPDATE|DELETE|BEGIN|COMMIT)|pg_advisory_xact_lock/.test(row.sql));
    console.log('Dated staff endpoint:',queries.length,'driver calls;',writes.length,'write/lock/control calls');
    assert.equal(writes.length,0,'a roster GET must not seed training records or acquire the write lock');
    assert(queries.length<=6,'session + roster + historical shift IDs, without duplicate roster reads');
    assert.equal(response.body.staff.find(row=>row.userId===2).guideLevelCode,'expert');
    assert.equal(response.body.staff.find(row=>row.userId===2).guideLevelId,2);
  } finally {await db.close();}
});

test('effective roster projection matches SQLite and PostgreSQL including role filters',async()=>{
  const {c,db,engine}=await fixture();
  const local=database();
  try {
    for(const table of ['staff_records','users','guide_level_history','guide_levels','staff_profiles','files']) {
      const columns=(await engine.query('SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position',['guidepay',table])).rows.map(row=>row.column_name);
      local.sqlite.exec(`CREATE TABLE ${table} (${columns.map(column=>'"'+column+'"').join(',')})`);
      const insert=local.sqlite.prepare(`INSERT INTO ${table} VALUES (${columns.map(()=>'?').join(',')})`);
      for(const row of (await engine.query(`SELECT * FROM ${table}`)).rows)insert.run(...columns.map(column=>row[column]));
    }
    const sqliteContext=functions(serverSource,{db:local.db,PROFILE_PHOTO_PURPOSE:'profile_photo',tokyoDateString:()=> '2026-10-19'});
    // Use the production date helper override after extracted declarations load.
    sqliteContext.tokyoDateString=()=> '2026-10-19';
    for(const options of [{},{activeOnly:false},{roles:['guide','leader']}]) {
      const expected=plain(await c.staffSelectorRows(1,options));
      const actual=plain(await sqliteContext.staffSelectorRows(1,options));
      assert.deepEqual(actual,expected);
    }
    assert.equal(local.queries.length,3,'one SELECT per projection on SQLite');
  }finally{local.sqlite.close();await db.close();}
});

test('roster projection preserves level dates, historical staff, photo validation and private-field permissions',async()=>{
  const {c,db,engine}=await fixture();
  try {
    await engine.exec(`INSERT INTO users(id,company_id,email,display_name,role,password_hash) VALUES(14,2,'other@example.invalid','Other company','guide','synthetic');
      INSERT INTO staff_records(id,company_id,user_id,display_name,role) VALUES(14,2,14,'Other company','guide'),(15,1,NULL,'No login','guide');
      INSERT INTO files(id,company_id,storage_key,original_name,mime_type,purpose) VALUES(1,1,'synthetic-valid','photo.png','image/png','profile_photo'),(2,2,'synthetic-other','photo.png','image/png','profile_photo'),(3,1,'synthetic-purpose','other.png','image/png','other');
      UPDATE staff_profiles SET photo_file_id=1 WHERE user_id=2;
      UPDATE staff_profiles SET photo_file_id=2 WHERE user_id=3;
      UPDATE staff_profiles SET photo_file_id=3 WHERE user_id=4;
      UPDATE users SET is_active=0 WHERE id=5;
      UPDATE staff_records SET is_active=0 WHERE id=6;
      INSERT INTO shifts(company_id,staff_id,user_id,work_date,start_time,end_time,location_mode,schedule_period_id) VALUES(1,6,6,'2026-10-19','09:00','12:00','store',1);`);
    const manager=await request(c,'/api/schedule/staff?date=2026-10-19',{sid:'manager'});
    assert.equal(manager.status,200);
    assert(manager.body.staff.some(row=>row.staffId===6),'historical inactive staff with shifts remain visible to managers');
    assert(manager.body.staff.some(row=>row.userId===null&&row.displayName==='No login'));
    assert(!manager.body.staff.some(row=>row.staffId===14));
    assert.equal(manager.body.staff.find(row=>row.userId===2).photoUrl,'/api/profile/photos/2?v=1');
    assert.equal(manager.body.staff.find(row=>row.userId===3).photoUrl,null);
    assert.equal(manager.body.staff.find(row=>row.userId===4).photoUrl,null);
    for(const sid of ['guide','leader']) {
      const result=await request(c,'/api/schedule/staff?date=2026-10-19',{sid});
      assert.equal(result.status,200);
      assert(result.body.staff.every(row=>!Object.hasOwn(row,'email')&&!Object.hasOwn(row,'guideLevelRate')));
      assert(!result.body.staff.some(row=>row.staffId===14));
      if(sid==='guide')assert(!result.body.staff.some(row=>row.staffId===6));
    }
    assert.equal((await engine.query('SELECT guide_level_id FROM staff_records WHERE user_id=2')).rows[0].guide_level_id,1,'projection does not materialize a level update');
    assert.equal((await engine.query('SELECT COUNT(*)::int AS count FROM training_progress')).rows[0].count,0,'a GET does not create training records');
  } finally {await db.close();}
});
