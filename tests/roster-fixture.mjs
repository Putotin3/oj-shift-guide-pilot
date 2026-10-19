import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { createPostgresDatabase } from '../lib/postgres-database.mjs';
import { serverContext, request } from './helpers.mjs';

export async function rosterFixture({wireDelayMs=0}={}) {
  const engine=new PGlite();
  await engine.exec('BEGIN;'+readFileSync(new URL('../migrations/postgres/001_sqlite35_baseline.sql',import.meta.url),'utf8')+'COMMIT;');
  await engine.exec(`SET search_path TO guidepay,pg_catalog;
    INSERT INTO companies(id,name) VALUES(1,'Synthetic company'),(2,'Other company');
    INSERT INTO guide_levels(id,company_id,code,name_en,name_ja,visible_hourly_rate_yen) VALUES(1,1,'training','Training','Training',1180),(2,1,'expert','Expert','Expert',1300);
    INSERT INTO schema_migrations(version,name,applied_at) VALUES(12,'fixture','2026-01-01');`);
  for(let id=1;id<=13;id++) {
    const role=id===1||id>=11?'manager':id>=9?'leader':'guide';
    await engine.query(`INSERT INTO users(id,company_id,email,display_name,role,password_hash) VALUES($1,1,$2,$3,$4,'synthetic-unusable-hash')`,[id,`fixture-${id}@example.invalid`,`Staff ${id}`,role]);
    await engine.query(`INSERT INTO staff_profiles(user_id,company_id,guide_level_id,joined_on) VALUES($1,1,$2,'2026-01-01')`,[id,role==='guide'?1:null]);
    await engine.query(`INSERT INTO staff_records(id,company_id,user_id,display_name,role,guide_level_id) VALUES($1,1,$1,$2,$3,$4)`,[id,`Staff ${id}`,role,role==='guide'?1:null]);
  }
  await engine.exec(`INSERT INTO sessions(id,user_id,csrf_token,expires_at) VALUES('manager',1,'fixture',9999999999999),('guide',2,'fixture',9999999999999),('leader',9,'fixture',9999999999999);
    INSERT INTO schedule_periods(id,company_id,month,status) VALUES(1,1,'2026-10','published');
    INSERT INTO shifts(company_id,staff_id,user_id,work_date,start_time,end_time,location_mode,schedule_period_id) VALUES(1,2,2,'2026-10-19','16:00','22:00','store',1),(1,9,9,'2026-10-19','13:00','22:00','store',1);
    INSERT INTO guide_level_history(company_id,user_id,guide_level_id,effective_from,note) VALUES(1,2,2,'2026-10-01','Synthetic promotion'),(1,2,1,'2026-11-01','Future change');`);
  const queries=[];
  const client={ async query(sql,args=[]){queries.push({sql,args});if(wireDelayMs)await new Promise(resolve=>setTimeout(resolve,wireDelayMs));if(sql.startsWith('SET search_path')){await engine.exec(sql);return {rows:[],rowCount:0};}return engine.query(sql,args);},release(){} };
  const db=createPostgresDatabase({pool:{on(){},connect:async()=>client,end:()=>engine.close()}});
  const c=serverContext(db,{shuttingDown:false,TRUST_PROXY:false,PROFILE_PHOTO_PURPOSE:'profile_photo'});
  c.tokyoDateString=()=> '2026-10-19';
  return {c,db,engine,queries};
}
