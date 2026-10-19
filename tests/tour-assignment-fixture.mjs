import {timingSafeEqual} from 'node:crypto';
import {rosterFixture} from './roster-fixture.mjs';

export async function assignmentFixture() {
  const fixture=await rosterFixture();
  Object.assign(fixture.c,{timingSafeEqual,LINE_CONFIG:{enabled:false,configured:false},LINE_TRANSPORT:null});
  await fixture.engine.exec(`INSERT INTO tours(id,company_id,schedule_period_id,title,tour_type,tour_date,start_time,end_time,guest_count,created_by,updated_by) VALUES(1,1,1,'Synthetic tour','food','2026-10-19','17:00','20:15',0,1,1);`);
  return fixture;
}
