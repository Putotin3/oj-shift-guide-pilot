import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {loadVerifiedLineConfig} from '../lib/line-config.mjs';
import {createLineIntegration} from '../lib/line-integration.mjs';
import {createLineLiveTransport} from '../lib/line.mjs';
import {createPostgresDatabaseFromEnv} from '../lib/postgres-database.mjs';
import {assertSupportedRuntime} from '../lib/runtime-policy.mjs';

assertSupportedRuntime();
const config=loadVerifiedLineConfig();
// Exit BEFORE opening a database connection when sending is not explicitly enabled.
if(!config.configured||!config.sendEnabled||config.transport!=='live'){
  console.log(JSON.stringify({worker:'line',status:'disabled'}));
}else if(!process.argv.includes('--once')){
  console.error('Use --once from an independently approved durable scheduler.');process.exitCode=2;
}else{
  const db=createPostgresDatabaseFromEnv();
  try{
    const files=['001_sqlite35_baseline.sql','002_fractional_review_snapshots.sql','003_verified_line_integration.sql'];
    const migrations=await db.prepare('SELECT version,name,sha256 FROM postgres_schema_migrations ORDER BY version').all();
    if(migrations.length!==files.length||migrations.some((row,i)=>Number(row.version)!==i+1||row.name!==files[i].slice(4,-4)||row.sha256!==createHash('sha256').update(readFileSync(new URL('../migrations/postgres/'+files[i],import.meta.url))).digest('hex')))throw new Error('migration_required');
    const api=createLineIntegration({db,config,transport:createLineLiveTransport(config)});
    if(process.argv.includes('--reconcile-reminders'))await api.reconcileReminders();
    const totals={accepted:0,skipped:0,failed:0};
    for(let i=0;i<20;i++){const result=await api.workOne();if(result.empty||result.disabled)break;for(const key of Object.keys(totals))if(result[key])totals[key]++;}
    console.log(JSON.stringify({worker:'line',...totals}));
  }catch{console.error(JSON.stringify({worker:'line',status:'failed'}));process.exitCode=1;}
  finally{await db.close();}
}
