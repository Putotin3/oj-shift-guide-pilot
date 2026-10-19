import http from 'node:http';
import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync, unlinkSync, appendFileSync, statSync } from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPostgresDatabaseFromEnv } from './lib/postgres-database.mjs';
import { startSessionMaintenance } from './lib/session-maintenance.mjs';
import { mapAsync, forEachAsync, filterAsync, someAsync, findAsync } from './lib/async-collections.mjs';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { loadBokunConfig, bokunPublicConfig, createBokunTransport, applyBokunEvents, isValidBokunProductId } from './lib/bokun.mjs';
import { loadLineConfig, linePublicConfig, createLineTransport, isValidLineUserId, maskLineUserId, lineMessageText } from './lib/line.mjs';
import { createLoginLimiter, verifyPassword } from './lib/auth-security.mjs';
import { assertSupportedRuntime } from './lib/runtime-policy.mjs';
import { assertTestFixturePolicy } from './lib/test-fixture-policy.mjs';
import { productionConfigErrors } from './lib/production-config.mjs';
import { createSupabaseStorageFromEnv, createStorageObjectKey } from './lib/supabase-storage.mjs';

assertSupportedRuntime();
const privateStorage = createSupabaseStorageFromEnv();

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.GUIDEPAY_DATA_DIR
  ? join(process.env.GUIDEPAY_DATA_DIR)
  : join(__dirname, 'data');
const LOG_DIR = join(DATA_DIR, 'logs');
const LOG_PATH = join(LOG_DIR, 'guidepay.log');
const LOG_MAX_BYTES = Math.max(1024, Number(process.env.GUIDEPAY_LOG_MAX_BYTES) || 1024 * 1024);
const LOG_RETAINED_FILES = 5;

function rotateOperationalLog(incomingBytes) {
  if (!existsSync(LOG_PATH) || statSync(LOG_PATH).size + incomingBytes <= LOG_MAX_BYTES) return;
  for (let index = LOG_RETAINED_FILES - 1; index >= 1; index -= 1) {
    const source = index === 1 ? LOG_PATH : `${LOG_PATH}.${index - 1}`;
    const target = `${LOG_PATH}.${index}`;
    if (existsSync(source)) {
      if (existsSync(target)) unlinkSync(target);
      renameSync(source, target);
    }
  }
}
function operationalLog(severity, event, context = {}) {
  const entry = { timestamp: new Date().toISOString(), severity, event };
  for (const key of ['route','category','method','userId','role','companyId','migrationVersion','schemaVersion','integrity','signal']) {
    const value = context[key];
    if (value !== undefined && value !== null && ['string','number','boolean'].includes(typeof value)) entry[key] = value;
  }
  const line = `${JSON.stringify(entry)}\n`;
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    rotateOperationalLog(Buffer.byteLength(line));
    appendFileSync(LOG_PATH, line, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Logging must never take down request handling.
  }
  const output = severity === 'error' ? process.stderr : process.stdout;
  try { output.write(line); } catch {}
}
function errorCategory(error) {
  const code = String(error?.code || '');
  if (code.startsWith('GUIDEPAY_DATABASE_') || /^[0-9A-Z]{5}$/.test(code)) return 'database_error';
  const message = String(error?.message || '');
  if (/^(invalid_|too_large|receipt_|material_|profile_photo_|company_logo_)/.test(message)) return 'validation_error';
  return 'unexpected_error';
}
// Never inspect a fatal thrown value: even property getters can throw or leak.
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, () => {
    operationalLog('error', 'process_fatal_error', { category: event });
    process.exit(1);
  });
}
const DB_PATH = join(DATA_DIR, 'guidepay.sqlite');
if (process.env.NODE_ENV === 'production' && productionConfigErrors(process.env).length) throw new Error('invalid_production_configuration');
if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
assertTestFixturePolicy(process.env, DATA_DIR, __dirname);
const db = createPostgresDatabaseFromEnv();
const postgresMigration=await db.prepare('SELECT version,name,sha256 FROM postgres_schema_migrations ORDER BY version').all();
const expectedMigrationFiles=["001_sqlite35_baseline.sql","002_fractional_review_snapshots.sql","003_verified_line_integration.sql"];
if(![2,3].includes(postgresMigration.length)||postgresMigration.some((row,index)=>{
  const file=expectedMigrationFiles[index],name=file.slice(4,-4);
  const hash=createHash('sha256').update(readFileSync(join(__dirname,'migrations/postgres',file))).digest('hex');
  return Number(row.version)!==index+1||row.name!==name||row.sha256!==hash;
}))throw new Error('postgres_migration_required');
const sourceHistory=await db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
if(sourceHistory.length!==35||sourceHistory.some((row,index)=>Number(row.version)!==index+1))throw new Error('postgres_import_required');

const PORT = Number(process.env.PORT || 4173);
const SESSION_HOURS = 12;
const VALID_ROLES = new Set(['manager', 'leader', 'guide', 'training_guide']);
const OPERATIONAL_ROLES = new Set(['manager', 'leader', 'guide']);
const MANAGER_ONLY_ROLES = new Set(['manager', 'leader']);
const GUIDE_ONLY_LEVELS = new Set(['training', 'trained', 'expert', 'leader']);
const TRUST_PROXY = process.env.GUIDEPAY_TRUST_PROXY === '1';
const BOKUN_CONFIG = loadBokunConfig(process.env);
const BOKUN_TRANSPORT = createBokunTransport(BOKUN_CONFIG);
const LINE_CONFIG = loadLineConfig({...process.env,GUIDEPAY_LINE_ENABLED:'0'}); // Rollout bridge: LINE is always disabled.
const LINE_TRANSPORT = createLineTransport(LINE_CONFIG);

const ROLE_PERMISSIONS = {
  manager: [
    'schedule:view_all', 'schedule:edit_all', 'schedule:publish', 'tours:assign', 'shift_requests:view_all', 'shift_requests:manage_all',
    'notices:manage', 'guides:manage', 'accounts:manage', 'internal_values:view', 'internal_values:manage',
    'profile:manage_self', 'transport:view_all', 'transport:manage_all', 'database:view', 'audit:view', 'training:view_all', 'training:manage',
    'activity:view_all', 'activity:manage_all', 'reviews:view_all', 'reviews:manage_all', 'review_cycles:manage', 'review_cycles:evaluate',
    'work_boards:manage', 'training_hours:adjust', 'tour_types:manage',
    'training_levels:manage', 'training_tracks:manage', 'review_goals:manage', 'accounts:reset_password'
  ],
  guide: [
    'schedule:view', 'shifts:view_self', 'shift_requests:manage_self',
    'profile:manage_self', 'transport:manage_self', 'training:view_self', 'activity:manage_self',
    'reviews:manage_self', 'review_cycles:view_self', 'review_cycles:contribute'
  ],
  leader: [
    'schedule:view_all', 'schedule:edit_all', 'tours:assign',
    'schedule:view', 'shifts:view_self', 'shift_requests:manage_self', 'transport:manage_self',
    'training:view_self', 'activity:manage_self', 'activity:view_all', 'reviews:manage_self',
    'review_cycles:view_self', 'review_cycles:contribute', 'profile:manage_self',
    'training:view_all', 'training_tracks:evaluate', 'training_hours:adjust',
    'training_levels:manage', 'training_tracks:manage', 'tour_types:manage', 'activity:manage_all',
    'review_goals:manage', 'accounts:reset_password'
  ],
  training_guide: [
    'schedule:view', 'shifts:view_self', 'shift_requests:manage_self',
    'profile:manage_self', 'transport:manage_self', 'training:view_self', 'activity:manage_self',
    'reviews:manage_self', 'review_cycles:view_self', 'review_cycles:contribute'
  ]
};

function validateRoleLevelCombo(role, levelCode) {
  if (!OPERATIONAL_ROLES.has(role)) {
    if (levelCode) return { error: 'invalid_guide_level' };
    return null;
  }
  if ((role === 'manager' || role === 'leader') && levelCode) {
    return { error: 'invalid_guide_level' };
  }
  if (role === 'guide' && levelCode && !GUIDE_ONLY_LEVELS.has(levelCode)) {
    return { error: 'invalid_guide_level' };
  }
  return null;
}
function staffAuthRoleMatches(staffRole, authRole) {
  return staffRole === 'training_guide' ? authRole === 'guide' : staffRole === authRole;
}

// -----------------------------------------------------------------------------
// Database foundation and migrations
// -----------------------------------------------------------------------------

const MATERIAL_CATEGORY_SEEDS = [
  ['food_tour', 'Food Tour', 'フードツアー', 10],
  ['osaka', 'Osaka', '大阪', 20],
  ['nara', 'Nara', '奈良', 30],
  ['kyoto', 'Kyoto', '京都', 40],
  ['shared', 'Shared', '共通', 50]
];
async function tableColumns(table) {
  return new Set((await db.prepare("SELECT column_name name FROM information_schema.columns WHERE table_schema='guidepay' AND table_name=?").all(table)).map(row=>row.name));
}
async function seedMaterialCategories() {
  const insert = db.prepare(`INSERT OR IGNORE INTO material_categories(company_id,category_key,name_en,name_ja,sort_order) VALUES(?,?,?,?,?)`);
  for (const company of (await db.prepare('SELECT id FROM companies').all())) {
    for (const [key, nameEn, nameJa, sortOrder] of MATERIAL_CATEGORY_SEEDS) (await insert.run(company.id, key, nameEn, nameJa, sortOrder));
  }
}

async function ensureSeedData() {
  let company = (await db.prepare('SELECT id FROM companies ORDER BY id LIMIT 1').get());
  if (!company) {
    const r = (await db.prepare('INSERT INTO companies(name,timezone,default_language) VALUES(?,?,?)')
      .run('Osaka JOINER', 'Asia/Tokyo', 'ja'));
    company = { id: Number(r.lastInsertRowid) };
  }
  const companyId = Number(company.id);

  const levelSeed = [
    ['training', 'Training Guide', 'トレーニングガイド', 1180, 30, 2, 10],
    ['trained', 'Training Completed', '研修修了ガイド', 1200, null, 2, 20],
    ['expert', 'Expert Guide', 'エキスパートガイド', 1300, null, 0, 30],
    ['leader', 'Leader', 'リーダー', 1400, null, 0, 5]
  ];
  for (const [code,en,ja,rate,limit,tests,order] of levelSeed) {
    (await db.prepare(`INSERT INTO guide_levels(company_id,code,name_en,name_ja,visible_hourly_rate_yen,training_hour_limit,required_tests,sort_order)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(company_id,code) DO UPDATE SET
      name_en=excluded.name_en,name_ja=excluded.name_ja,visible_hourly_rate_yen=excluded.visible_hourly_rate_yen,
      training_hour_limit=excluded.training_hour_limit,required_tests=excluded.required_tests,sort_order=excluded.sort_order,updated_at=CURRENT_TIMESTAMP`)
      .run(companyId,code,en,ja,rate,limit,tests,order));
  }

  (await db.prepare('INSERT OR IGNORE INTO staff_rate_configs(company_id) VALUES(?)').run(companyId));
  for (const code of ['training','trained','expert','leader']) {
    const levelRate=(await db.prepare('SELECT visible_hourly_rate_yen rate FROM guide_levels WHERE company_id=? AND code=?').get(companyId,code));
    const baselineRate=code==='leader'?1400:Number(levelRate?.rate||0);
    (await db.prepare(`INSERT OR IGNORE INTO staff_rate_history(company_id,rate_code,hourly_rate_yen,effective_from)
      VALUES(?,?,?,'1900-01-01')`).run(companyId,code,baselineRate));
  }

  (await db.prepare("UPDATE users SET company_id=? WHERE company_id IS NULL").run(companyId));
  (await db.prepare(`INSERT OR IGNORE INTO company_settings(company_id,key,value,visibility) VALUES(?,?,?,?)`)
    .run(companyId,'internal_hourly_cost_yen','1500','manager'));
  (await db.prepare(`INSERT OR IGNORE INTO company_settings(company_id,key,value,visibility) VALUES(?,?,?,?)`)
    .run(companyId,'tour_report_url','','manager'));
  (await seedMaterialCategories());

  const tourTypeSeed = [
    ['half','Half-Day Tour','半日ツアー',10],
    ['food','Food Tour','フードツアー',20],
    ['private','Private Tour','プライベートツアー',30],
    ['bar','Bar Hopping','バーホッピング',40],
    ['other','Other','その他',50]
  ];
  for (const [key,nameEn,nameJa,order] of tourTypeSeed) {
    (await db.prepare(`INSERT OR IGNORE INTO tour_type_configs(company_id,key,name_en,name_ja,sort_order)
      VALUES(?,?,?,?,?)`)
      .run(companyId,key,nameEn,nameJa,order));
  }

  const trackSeed = [
    ['food_crawl', 'Food Crawl', 'フードクロール', 3, 10],
    ['osaka', 'Osaka Half Day', '大阪半日', 0, 20],
    ['nara', 'Nara', '奈良', 0, 30],
    ['kyoto', 'Kyoto', '京都', 0, 40]
  ];
  for (const [code, nameEn, nameJa, requiredRoleplayCount, sortOrder] of trackSeed) {
    (await db.prepare(`INSERT INTO training_tracks(company_id,code,name_en,name_ja,required_roleplay_count,required_test_count,sort_order)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(company_id,code) DO UPDATE SET
      name_en=excluded.name_en,name_ja=excluded.name_ja,required_roleplay_count=excluded.required_roleplay_count,
      sort_order=excluded.sort_order,updated_at=CURRENT_TIMESTAMP`)
      .run(companyId, code, nameEn, nameJa, requiredRoleplayCount, 2, sortOrder));
  }

  return companyId;
}

function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
async function seedUser(email, displayName, role, password, companyId) {
  const found = (await db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE').get(email));
  let id;
  if (!found) {
    const r = (await db.prepare('INSERT INTO users(email,display_name,role,password_hash,company_id) VALUES(?,?,?,?,?)')
      .run(email, displayName, role, hashPassword(password), companyId));
    id = Number(r.lastInsertRowid);
  } else {
    id = Number(found.id);
    (await db.prepare('UPDATE users SET company_id=COALESCE(company_id,?) WHERE id=?').run(companyId,id));
  }
  (await db.prepare('INSERT INTO user_preferences(user_id,language) VALUES(?,?) ON CONFLICT(user_id) DO NOTHING').run(id,'ja'));
  return id;
}

const DEFAULT_COMPANY_ID = (await ensureSeedData());
if (process.env.GUIDEPAY_TEST_FIXTURES === '1') {
const managerSeedId = (await seedUser('manager@osakajoiner.local', 'Kenji Manager', 'manager', process.env.GUIDEPAY_QA_PASSWORD || 'Manager123!', DEFAULT_COMPANY_ID));
const ayaSeedId = (await seedUser('aya@osakajoiner.local', 'Aya Sato', 'guide', process.env.GUIDEPAY_QA_PASSWORD || 'Guide12345!', DEFAULT_COMPANY_ID));
const mikaSeedId = (await seedUser('mika@osakajoiner.local', 'Mika Tanaka', 'training_guide', process.env.GUIDEPAY_QA_PASSWORD || 'Training123!', DEFAULT_COMPANY_ID));

async function ensureProfile(userId, levelCode = null) {
  const level = levelCode ? (await db.prepare('SELECT id FROM guide_levels WHERE company_id=? AND code=?').get(DEFAULT_COMPANY_ID,levelCode)) : null;
  (await db.prepare(`INSERT INTO staff_profiles(user_id,company_id,guide_level_id) VALUES(?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET company_id=excluded.company_id,
      guide_level_id=COALESCE(staff_profiles.guide_level_id,excluded.guide_level_id),updated_at=CURRENT_TIMESTAMP`)
    .run(userId,DEFAULT_COMPANY_ID,level?.id ?? null));
}
(await ensureProfile(managerSeedId, null));
(await ensureProfile(ayaSeedId, 'expert'));
(await ensureProfile(mikaSeedId, 'training'));
(await db.prepare(`INSERT INTO training_progress(user_id,company_id,started_on) VALUES(?,?,date('now'))
  ON CONFLICT(user_id) DO NOTHING`).run(mikaSeedId,DEFAULT_COMPANY_ID));
for (const n of [1,2]) (await db.prepare('INSERT INTO training_tests(user_id,test_number) VALUES(?,?) ON CONFLICT(user_id,test_number) DO NOTHING').run(mikaSeedId,n));


async function ensureScheduleStaff(displayName, role, levelCode = null) {
  let row = (await db.prepare('SELECT id FROM users WHERE company_id=? AND display_name=? ORDER BY is_active DESC,id LIMIT 1')
    .get(DEFAULT_COMPANY_ID, displayName));
  let userId;
  if (!row) {
    const slug = displayName.toLowerCase().replace(/[^a-z0-9]+/g,'.').replace(/^\.+|\.+$/g,'') || `staff${Date.now()}`;
    let email = `${slug}@staff.guidepay.local`, suffix = 1;
    while ((await db.prepare('SELECT 1 FROM users WHERE email=? COLLATE NOCASE').get(email))) email = `${slug}.${suffix++}@staff.guidepay.local`;
    const inaccessiblePassword = randomBytes(24).toString('base64url');
    const r = (await db.prepare('INSERT INTO users(email,display_name,role,password_hash,is_active,company_id) VALUES(?,?,?,?,0,?)')
      .run(email,displayName,role,hashPassword(inaccessiblePassword),DEFAULT_COMPANY_ID));
    userId = Number(r.lastInsertRowid);
    (await db.prepare('INSERT INTO user_preferences(user_id,language) VALUES(?,?) ON CONFLICT(user_id) DO NOTHING').run(userId,'ja'));
  } else userId = Number(row.id);
  (await ensureProfile(userId, levelCode));
  return userId;
}

for (const [name,role,level] of [
  ['Daniel Costa','guide','expert'],['Leo Martins','guide','trained'],['Yuki Mori','guide','expert'],
  ['Sarah Lee','guide','expert'],['Riku Ito','training_guide','training'],['Emma Wong','guide','expert'],
  ['Ken Ito','guide','expert'],['Rina Mori','guide','expert'],['Luis Costa','guide','expert'],
  ['Sasaki','manager',null],['Yamamoto','manager',null],['Kenji','manager',null],['Ooe','manager',null]
]) (await ensureScheduleStaff(name,role,level));

async function ensureDemoTours() {
  const count=Number((await db.prepare('SELECT COUNT(*) count FROM tours WHERE company_id=?').get(DEFAULT_COMPANY_ID)).count);
  if(count)return;
  const demo=[
    ['2026-07-25','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',6,'OSAKA JOINER Store',['Aya Sato','Ken Ito']],
    ['2026-07-28','17:00','20:00','food','Osaka Food Tour · Namba',5,'OSAKA JOINER Store',['Aya Sato']],
    ['2026-08-01','09:00','13:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',4,'OSAKA JOINER Store',['Ken Ito']],
    ['2026-08-01','19:00','21:00','bar','Osaka Bar Hopping',7,'Namba Station',['Rina Mori','Luis Costa']],
    ['2026-08-02','12:00','18:00','private','Private Osaka Highlights',2,'Guest Hotel · Namba',['Aya Sato']],
    ['2026-08-03','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',8,'OSAKA JOINER Store',['Aya Sato','Ken Ito']],
    ['2026-08-03','19:00','22:00','food','Osaka Food Tour · Namba',6,'OSAKA JOINER Store',['Rina Mori']],
    ['2026-08-04','17:00','20:00','food','Osaka Food Tour · Namba',4,'OSAKA JOINER Store',['Aya Sato']],
    ['2026-08-05','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',5,'OSAKA JOINER Store',['Luis Costa']],
    ['2026-08-06','19:00','21:00','bar','Osaka Bar Hopping',8,'Namba Station',['Aya Sato','Luis Costa']],
    ['2026-08-07','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',3,'OSAKA JOINER Store',['Aya Sato']],
    ['2026-08-08','11:00','17:00','private','Private Osaka Highlights',4,'Guest Hotel · Umeda',['Aya Sato']],
    ['2026-08-08','19:00','21:00','bar','Osaka Bar Hopping',6,'Namba Station',['Ken Ito']],
    ['2026-08-10','17:00','20:00','food','Osaka Food Tour · Namba',5,'OSAKA JOINER Store',['Aya Sato','Rina Mori']],
    ['2026-08-11','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',4,'OSAKA JOINER Store',['Aya Sato']],
    ['2026-08-12','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',7,'OSAKA JOINER Store',['Aya Sato','Ken Ito']],
    ['2026-08-12','19:00','21:00','bar','Osaka Bar Hopping',8,'Namba Station',['Rina Mori','Luis Costa']],
    ['2026-08-13','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',6,'OSAKA JOINER Store',['Luis Costa']],
    ['2026-08-14','17:00','20:00','food','Osaka Food Tour · Namba',7,'OSAKA JOINER Store',['Aya Sato','Rina Mori']],
    ['2026-08-15','09:00','13:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',5,'OSAKA JOINER Store',['Ken Ito']],
    ['2026-08-15','19:00','21:00','bar','Osaka Bar Hopping',8,'Namba Station',['Aya Sato','Luis Costa']],
    ['2026-08-16','12:00','18:00','private','Private Osaka Highlights',2,'Guest Hotel · Osaka Station',['Aya Sato']],
    ['2026-08-17','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',4,'OSAKA JOINER Store',[]],
    ['2026-08-18','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',4,'OSAKA JOINER Store',['Aya Sato']],
    ['2026-08-20','17:00','20:00','food','Osaka Food Tour · Namba',5,'OSAKA JOINER Store',['Rina Mori']],
    ['2026-08-22','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',8,'OSAKA JOINER Store',['Aya Sato','Ken Ito']],
    ['2026-08-22','19:00','21:00','bar','Osaka Bar Hopping',6,'Namba Station',['Luis Costa']],
    ['2026-08-24','11:00','17:00','private','Private Kyoto Day Trip',3,'Guest Hotel · Namba',['Aya Sato']],
    ['2026-08-25','17:00','20:00','food','Osaka Food Tour · Namba',5,'OSAKA JOINER Store',[]],
    ['2026-08-27','17:00','20:00','food','Osaka Food Tour · Namba',5,'OSAKA JOINER Store',['Aya Sato']],
    ['2026-08-29','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',8,'OSAKA JOINER Store',['Ken Ito','Rina Mori']],
    ['2026-08-30','19:00','21:00','bar','Osaka Bar Hopping',7,'Namba Station',['Aya Sato','Luis Costa']],
    ['2026-09-02','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',4,'OSAKA JOINER Store',['Aya Sato']],
    ['2026-09-05','19:00','21:00','bar','Osaka Bar Hopping',8,'Namba Station',['Aya Sato','Luis Costa']],
    ['2026-09-08','17:00','20:00','food','Osaka Food Tour · Namba',6,'OSAKA JOINER Store',['Rina Mori']],
    ['2026-09-12','11:00','17:00','private','Private Osaka Highlights',2,'Guest Hotel · Umeda',['Aya Sato']],
    ['2026-09-19','14:00','18:00','half','Dotonbori to Iconic Castle 4Hr Walking Tour',8,'OSAKA JOINER Store',['Ken Ito','Aya Sato']]
  ];
  const insertTour=db.prepare(`INSERT INTO tours(company_id,schedule_period_id,source,title,tour_type,tour_date,start_time,end_time,guest_count,meeting_point,status,created_by,updated_by)
    VALUES(?,?,'manual',?,?,?,?,?,?,?,'scheduled',?,?)`);
  const insertAssign=db.prepare(`INSERT OR IGNORE INTO tour_assignments(tour_id,staff_id,user_id,assigned_by) VALUES(?,?,?,?)`);
  (await db.exec('BEGIN IMMEDIATE'));
  try{
    for(const [date,start,end,type,title,guests,meeting,names] of demo){
      const period=(await ensureSchedulePeriod(DEFAULT_COMPANY_ID,date));
      const r=(await insertTour.run(DEFAULT_COMPANY_ID,period.id,title,type,date,start,end,guests,meeting,managerSeedId,managerSeedId)),tourId=Number(r.lastInsertRowid);
      for(const name of names){const u=(await db.prepare(`SELECT id FROM users WHERE company_id=? AND display_name=? AND role IN ('guide','training_guide') ORDER BY id LIMIT 1`).get(DEFAULT_COMPANY_ID,name));const sr=u&&(await staffRecordForUser(DEFAULT_COMPANY_ID,u.id));if(u&&sr)(await insertAssign.run(tourId,sr.staffId,u.id,managerSeedId));}
    }
    (await db.exec('COMMIT'));
  }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
}
(await backfillStaffRecords());
if (process.env.GUIDEPAY_TEST_FIXTURES === '1') (await ensureDemoTours());
}
(await backfillStaffRecords());

async function staffRecordForUser(companyId, userId) {
  return (await db.prepare(`SELECT sr.id staffId,sr.company_id companyId,sr.display_name displayName,
      sr.role,sr.guide_level_id guideLevelId,gl.code guideLevelCode,sr.user_id userId,sr.is_active isActive,
      u.email,u.is_active userIsActive
    FROM staff_records sr LEFT JOIN users u ON u.id=sr.user_id LEFT JOIN guide_levels gl ON gl.id=sr.guide_level_id
    WHERE sr.company_id=? AND sr.user_id=?`).get(companyId, userId)) || null;
}

async function staffRecordById(companyId, staffId) {
  return (await db.prepare(`SELECT sr.id staffId,sr.company_id companyId,sr.display_name displayName,
      sr.role,sr.guide_level_id guideLevelId,gl.code guideLevelCode,sr.user_id userId,sr.is_active isActive,
      u.email,u.is_active userIsActive
    FROM staff_records sr LEFT JOIN users u ON u.id=sr.user_id LEFT JOIN guide_levels gl ON gl.id=sr.guide_level_id
    WHERE sr.company_id=? AND sr.id=?`).get(companyId, staffId)) || null;
}

async function ensureStaffRecordForUser(userId, companyId = DEFAULT_COMPANY_ID) {
  const user = (await db.prepare(`SELECT id,company_id,display_name,role,is_active FROM users WHERE id=?`).get(userId));
  if (!user) return null;
  if (user.company_id != null && Number(user.company_id) !== Number(companyId)) return null;
  const company = Number(user.company_id || companyId);
  const profile = (await db.prepare('SELECT guide_level_id FROM staff_profiles WHERE user_id=?').get(userId));
  const existing = (await staffRecordForUser(company, userId));
  if (existing) {
    (await db.prepare(`UPDATE staff_records SET company_id=?,display_name=?,role=?,guide_level_id=?,is_active=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .run(company, user.display_name, user.role, profile?.guide_level_id ?? null, user.is_active ? 1 : 0, existing.staffId));
    return Number(existing.staffId);
  }
  try {const saved=await db.savepoint(async()=>{
    const r = (await db.prepare(`INSERT INTO staff_records(company_id,display_name,role,guide_level_id,user_id,is_active)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(company_id,display_name) DO NOTHING`)
      .run(company, user.display_name, user.role, profile?.guide_level_id ?? null, user.id, user.is_active ? 1 : 0));
    if (Number(r.changes) === 1) return Number(r.lastInsertRowid);
  });if(saved!==undefined)return saved;} catch {}
  return null;
}

async function backfillStaffRecords() {
  const rows = (await db.prepare(`SELECT id,company_id FROM users WHERE id NOT IN (SELECT user_id FROM staff_records WHERE user_id IS NOT NULL)`).all());
  for (const row of rows) (await ensureStaffRecordForUser(Number(row.id), Number(row.company_id || DEFAULT_COMPANY_ID)));
}

async function staffSelectorRows(companyId, options = {}) {
  // A roster GET projects the effective level; it must not initialize training
  // or materialize level changes under the global write lock for every person.
  const activeOnly = options?.activeOnly !== false;
  const roles = Array.isArray(options?.roles) && options.roles.length ? options.roles : null;
  const sql = `SELECT sr.id staffId,sr.user_id userId,COALESCE(u.display_name,sr.display_name) displayName,COALESCE(u.role,sr.role) role,
      COALESCE(glh.guide_level_id,sr.guide_level_id) guideLevelId,sr.is_active isActive,u.is_active userIsActive,u.email,
      gl.code guideLevelCode,gl.name_en guideLevelEn,gl.name_ja guideLevelJa,gl.visible_hourly_rate_yen guideLevelRate,pf.id photoFileId
    FROM staff_records sr
    LEFT JOIN users u ON u.id=sr.user_id
    LEFT JOIN guide_level_history glh ON glh.id=(SELECT h.id FROM guide_level_history h
      WHERE h.company_id=sr.company_id AND h.user_id=sr.user_id AND h.effective_from<=?
        AND COALESCE(u.role,sr.role) IN ('guide','training_guide')
      ORDER BY h.effective_from DESC,h.id DESC LIMIT 1)
    LEFT JOIN guide_levels gl ON gl.id=COALESCE(glh.guide_level_id,sr.guide_level_id)
    LEFT JOIN staff_profiles sp ON sp.user_id=sr.user_id AND sp.company_id=sr.company_id
    LEFT JOIN files pf ON pf.id=sp.photo_file_id AND pf.company_id=sr.company_id AND pf.purpose=?
    WHERE sr.company_id=? ${activeOnly ? 'AND sr.is_active=1 AND (sr.user_id IS NULL OR u.is_active=1)' : ''} ${roles ? `AND (u.role IN (${roles.map(() => '?').join(',')}) OR (u.id IS NULL AND sr.role IN (${roles.map(() => '?').join(',')})))` : ''}
    ORDER BY CASE WHEN COALESCE(u.role,sr.role)='manager' THEN 0 ELSE 1 END,COALESCE(u.display_name,sr.display_name),sr.id`;
  const roleArgs = roles ? [...roles, ...roles] : [];
  const rows = await db.prepare(sql).all(tokyoDateString(),PROFILE_PHOTO_PURPOSE,companyId,...roleArgs);
  const seenUsers = new Set();
  return rows.filter(row => {
    if (row.userId === null) return true;
    const key = Number(row.userId);
    if (seenUsers.has(key)) return false;
    seenUsers.add(key);
    return true;
  }).map(row => ({
    staffId: Number(row.staffId),userId: row.userId === null ? null : Number(row.userId),
    displayName: row.displayName,role: row.role,
    guideLevelId: row.guideLevelId === null ? null : Number(row.guideLevelId),
    guideLevelCode: row.guideLevelCode || null,guideLevelEn: row.guideLevelEn || null,guideLevelJa: row.guideLevelJa || null,
    guideLevelRate: row.guideLevelRate === null ? null : Number(row.guideLevelRate),
    isActive: Boolean(row.isActive) && (row.userId === null || Boolean(row.userIsActive)),
    hasLogin: row.userId !== null && !!row.email,
    photoUrl: row.photoFileId ? `/api/profile/photos/${Number(row.userId)}?v=${Number(row.photoFileId)}` : null
  }));
}

// -----------------------------------------------------------------------------
// Manager Guide Work Activity Status
// Qualifying work is exactly: shifts with status<>'cancelled',
// actual_end_at IS NOT NULL, work_date <= today (JST); plus tours with
// status='completed', not archived, assigned to the staff (staff_id preferred,
// legacy user_id fallback), tour_date <= today (JST). Logins, training/test
// completion, and guide_activity_logs entries recorded by guides themselves
// never count. Calendar days are JST days. Thresholds: active <= 14 days,
// low 15-30, inactive > 30, never_worked when no qualifying history exists.
// -----------------------------------------------------------------------------
const GUIDE_ACTIVITY_THRESHOLDS = Object.freeze({ activeMaxDays: 14, lowMaxDays: 30 });
function guideActivityAutomaticStatus(daysSinceLastWork) {
  if (daysSinceLastWork === null || daysSinceLastWork === undefined) return 'never_worked';
  if (daysSinceLastWork <= GUIDE_ACTIVITY_THRESHOLDS.activeMaxDays) return 'active';
  if (daysSinceLastWork <= GUIDE_ACTIVITY_THRESHOLDS.lowMaxDays) return 'low_activity';
  return 'inactive';
}
function guideActivityDaysSince(dateString) {
  if (!dateString) return null;
  try {
    const days = Math.trunc((transportUtcDay(tokyoDateString()) - transportUtcDay(String(dateString))) / 86400000);
    return days < 0 ? 0 : days;
  } catch { return null; }
}
async function guideActivityOverrideRow(companyId, staffId) {
  return (await db.prepare(`SELECT id,staff_id staffId,override,is_active isActive,version,set_by setBy,set_at setAt
    FROM guide_activity_overrides WHERE company_id=? AND staff_id=? AND is_active=1`)
    .get(companyId, Number(staffId))) || null;
}
function guideActivityLatestDate(rows, staffId, userId) {
  let latest = null;
  for (const row of rows) {
    const byStaff = row.staff_id !== null && Number(row.staff_id) === Number(staffId);
    const byUser = byStaff ? false : (row.user_id !== null && userId !== null && Number(row.user_id) === Number(userId) && row.staff_id === null);
    if (!byStaff && !byUser) continue;
    const value = row.last_date !== undefined ? row.last_date : row.next_date;
    if (value && (latest === null || String(value) > String(latest))) latest = String(value);
  }
  return latest;
}
function guideActivityEarliestDate(rows, staffId, userId) {
  let earliest = null;
  for (const row of rows) {
    const byStaff = row.staff_id !== null && Number(row.staff_id) === Number(staffId);
    const byUser = byStaff ? false : (row.user_id !== null && userId !== null && Number(row.user_id) === Number(userId) && row.staff_id === null);
    if (!byStaff && !byUser) continue;
    const value = row.next_date;
    if (value && (earliest === null || String(value) < String(earliest))) earliest = String(value);
  }
  return earliest;
}
async function guideActivityEntries(companyId) {
  const today = tokyoDateString();
  const staff = (await staffSelectorRows(companyId, { activeOnly: false }))
    .filter(row => ['guide', 'training_guide', 'leader'].includes(row.role));
  if (!staff.length) return [];
  const shiftRows = (await db.prepare(`SELECT staff_id,user_id,MAX(work_date) last_date
    FROM shifts WHERE company_id=? AND status<>'cancelled' AND actual_end_at IS NOT NULL AND work_date<=?
    GROUP BY staff_id,user_id`).all(companyId, today));
  const nextShiftRows = (await db.prepare(`SELECT staff_id,user_id,MIN(work_date) next_date
    FROM shifts WHERE company_id=? AND status='scheduled' AND work_date>?
    GROUP BY staff_id,user_id`).all(companyId, today));
  const tourRows = (await db.prepare(`SELECT ta.staff_id,ta.user_id,MAX(tr.tour_date) last_date
    FROM tours tr JOIN tour_assignments ta ON ta.tour_id=tr.id
    WHERE tr.company_id=? AND tr.status='completed' AND tr.archived_at IS NULL AND tr.tour_date<=?
    GROUP BY ta.staff_id,ta.user_id`).all(companyId, today));
  const overrideByStaff = new Map((await db.prepare(`SELECT staff_id,override,version FROM guide_activity_overrides
    WHERE company_id=? AND is_active=1`).all(companyId)).map(row => [Number(row.staff_id), row]));
  return staff.map(entry => {
    const lastShift = guideActivityLatestDate(shiftRows, entry.staffId, entry.userId);
    const lastTour = guideActivityLatestDate(tourRows, entry.staffId, entry.userId);
    const lastWorked = [lastShift, lastTour].filter(Boolean).sort().pop() || null;
    const daysSince = guideActivityDaysSince(lastWorked);
    const automatic = guideActivityAutomaticStatus(daysSince);
    const override = overrideByStaff.get(Number(entry.staffId)) || null;
    return {
      staffId: Number(entry.staffId),
      userId: entry.userId === null ? null : Number(entry.userId),
      name: entry.displayName,
      role: entry.role,
      accountStatus: entry.userId === null ? 'unlinked' : (entry.isActive ? 'active' : 'deactivated'),
      activityStatus: override ? 'on_leave' : automatic,

      automaticActivityStatus: automatic,

      lastWorkedDate: lastWorked,
      daysSinceLastWork: daysSince,
      lastCompletedTourDate: lastTour,
      lastCompletedShiftDate: lastShift,
      nextUpcomingShift: guideActivityEarliestDate(nextShiftRows, entry.staffId, entry.userId),
      override: override ? String(override.override) : null,
      version: override ? Number(override.version) : 0
    };
  });
}

async function resolveStaffReference(companyId, body) {
  if (body.staffId !== undefined && body.staffId !== null) {
    return (await db.prepare(`SELECT sr.id staffId,sr.user_id userId,sr.display_name displayName,sr.role,sr.is_active isActive
      FROM staff_records sr WHERE sr.id=? AND sr.company_id=?`).get(Number(body.staffId), companyId)) || null;
  }
  if (body.userId !== undefined && body.userId !== null) {
    return (await db.prepare(`SELECT sr.id staffId,sr.user_id userId,sr.display_name displayName,sr.role,sr.is_active isActive
      FROM staff_records sr WHERE sr.user_id=? AND sr.company_id=?`).get(Number(body.userId), companyId));
  }
  const name = String(body.displayName || '').trim();
  if (!name) return null;
  return (await db.prepare(`SELECT sr.id staffId,sr.user_id userId,sr.display_name displayName,sr.role,sr.is_active isActive
    FROM staff_records sr WHERE sr.company_id=? AND sr.display_name=? ORDER BY sr.is_active DESC,sr.id LIMIT 1`).get(companyId, name)) || null;
}

// Managers retain full schedule administration. Leaders have the same practical
// editing surface only for operational rows; Manager rows remain protected at
// the API boundary even though leaders carry schedule:view_all/edit_all.
function canMutateScheduleTarget(session, staff) {
  if (!session || !staff || !staff.isActive) return false;
  if (session.role === 'manager') return true;
  return session.role === 'leader' && ['guide', 'training_guide', 'leader'].includes(String(staff.role));
}
function canMutateExistingShift(session, shift) {
  return canMutateScheduleTarget(session, { role: shift?.role, isActive: true });
}

async function backfillSchedulePeriodLinks() {
  const shiftRows=(await db.prepare(`SELECT id,work_date FROM shifts WHERE company_id=? AND schedule_period_id IS NULL`).all(DEFAULT_COMPANY_ID));
  for(const row of shiftRows){const period=(await ensureSchedulePeriod(DEFAULT_COMPANY_ID,row.work_date));(await db.prepare('UPDATE shifts SET schedule_period_id=? WHERE id=?').run(period.id,row.id));}
  const tourRows=(await db.prepare(`SELECT id,tour_date FROM tours WHERE company_id=? AND schedule_period_id IS NULL`).all(DEFAULT_COMPANY_ID));
  for(const row of tourRows){const period=(await ensureSchedulePeriod(DEFAULT_COMPANY_ID,row.tour_date));(await db.prepare('UPDATE tours SET schedule_period_id=? WHERE id=?').run(period.id,row.id));}
  const requestRows=(await db.prepare(`SELECT id,requested_date FROM shift_requests WHERE company_id=? AND schedule_period_id IS NULL`).all(DEFAULT_COMPANY_ID));
  for(const row of requestRows){const period=(await ensureSchedulePeriod(DEFAULT_COMPANY_ID,row.requested_date));(await db.prepare('UPDATE shift_requests SET schedule_period_id=? WHERE id=?').run(period.id,row.id));}
}
(await backfillSchedulePeriodLinks());

function cookieMap(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    out[part.slice(0,i).trim()] = decodeURIComponent(part.slice(i+1).trim());
  }
  return out;
}
async function currentSession(req) {
  const sid = cookieMap(req).guidepay_session;
  if (!sid) return null;
  const row = (await db.prepare(`SELECT s.id sid,s.csrf_token,s.expires_at,u.id,u.email,u.display_name,u.role,u.is_active,u.company_id
    FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=?`).get(sid));
  if (!row || !row.is_active || row.expires_at <= Date.now()) {
    if (row) (await db.prepare('DELETE FROM sessions WHERE id=?').run(sid));
    return null;
  }
  return row;
}
function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  res.setHeader('Cache-Control','no-store');
}
function json(res, status, data) {
  if(status===401&&data?.error==='current_password_invalid')operationalLog('warn','auth_failed',{...res.operationalRequest,...res.operationalUser,category:'credential_rejected'});
  if(status===403&&data?.error==='forbidden')operationalLog('warn','rbac_denied',{...res.operationalRequest,...res.operationalUser,category:'insufficient_permission'});
  if([400,413,415].includes(status)&&/(?:password|role|user|staff|file|material|receipt|photo|logo|evidence|content_type|too_large)/.test(String(data?.error||'')))operationalLog('warn','security_validation_failed',{...res.operationalRequest,...res.operationalUser,category:'input_rejected'});
  securityHeaders(res); res.statusCode=status; res.setHeader('Content-Type','application/json; charset=utf-8'); res.end(JSON.stringify(data));
}
function html(res, status, text) {
  securityHeaders(res); res.statusCode=status; res.setHeader('Content-Type','text/html; charset=utf-8'); res.end(text);
}
function redirect(res, location) { securityHeaders(res); res.statusCode=302; res.setHeader('Location',location); res.end(); }
async function readJson(req) {
  let body='';
  for await (const chunk of req) { body += chunk; if (body.length > 32768) throw new Error('too_large'); }
  if (!body) return {};
  return JSON.parse(body);
}
function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return String(req.socket.remoteAddress || 'local');
}
function requestIsSecure(req) {
  if (TRUST_PROXY) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (proto) return proto === 'https';
  }
  return Boolean(req.socket.encrypted);
}
function requestRoute(req){try{return new URL(req.url,'http://localhost').pathname;}catch{return 'unknown';}}
function logUserContext(req,s){return {route:requestRoute(req),method:req.method,userId:s?.id,role:s?.role,companyId:s?.company_id};}
async function requireAuth(req,res){ const s=(await currentSession(req)); if(!s){ operationalLog('warn','auth_denied',{...logUserContext(req,null),category:'authentication_required'}); json(res,401,{error:'authentication_required'}); return null; } res.operationalUser={userId:s.id,role:s.role,companyId:s.company_id};return s; }
function hasPermission(session,permission){ return (ROLE_PERMISSIONS[session.role]||[]).includes(permission); }
async function requirePermission(req,res,permission){ const s=(await requireAuth(req,res)); if(!s)return null; if(!hasPermission(s,permission)){json(res,403,{error:'forbidden'});return null;}return s; }
function tokensMatch(presented, expected) {
  const a = Buffer.from(String(presented ?? ''));
  const b = Buffer.from(String(expected ?? ''));
  return a.length === b.length && timingSafeEqual(a, b);
}
function requireCsrf(req,res,s){ if(!tokensMatch(req.headers['x-csrf-token'],s.csrf_token)){operationalLog('warn','csrf_denied',{...logUserContext(req,s),category:'token_mismatch'});json(res,403,{error:'invalid_csrf'});return false;}return true; }
async function safeUser(s){
  const branding=(await companyLogoSnapshot(s.company_id));
  return {id:s.id,email:s.email,displayName:s.display_name,role:s.role,companyId:s.company_id,permissions:ROLE_PERMISSIONS[s.role]||[],csrfToken:s.csrf_token,
    photoUrl:(await profilePhotoReference(s.id,s.company_id)),companyLogoUrl:branding.logoUrl};
}
function auditSafe(value) {
  if(value===undefined)return null;
  if(value===null||typeof value==='number'||typeof value==='boolean')return value;
  if(typeof value==='string')return value.length>6000?value.slice(0,6000):value;
  if(Array.isArray(value))return value.slice(0,200).map(auditSafe);
  if(typeof value==='object'){
    const out={};
    const blocked=new Set(['password_hash','passwordHash','password','csrf_token','csrfToken','sid','session','receipt_file_blob','storage_key','storageKey']);
    for(const [k,v] of Object.entries(value)){if(!blocked.has(k))out[k]=auditSafe(v);}
    return out;
  }
  return String(value);
}
async function writeAudit(companyId,actorUserId,action,entityType,entityId,beforeValue,afterValue) {
  const before=beforeValue===undefined||beforeValue===null?null:JSON.stringify(auditSafe(beforeValue));
  const after=afterValue===undefined||afterValue===null?null:JSON.stringify(auditSafe(afterValue));
  (await db.prepare(`INSERT INTO audit_log(company_id,actor_user_id,action,entity_type,entity_id,before_json,after_json)
    VALUES(?,?,?,?,?,?,?)`).run(companyId,actorUserId||null,String(action),String(entityType),entityId===undefined||entityId===null?null:Number(entityId),before,after));
}
async function internalValueSnapshot(companyId) {
  const row = (await db.prepare(`SELECT cs.value,cs.visibility,cs.version,cs.updated_at updatedAt,
      u.id updatedById,u.display_name updatedByName
    FROM company_settings cs
    LEFT JOIN users u ON u.id=cs.updated_by
    WHERE cs.company_id=? AND cs.key='internal_hourly_cost_yen' AND cs.visibility='manager'`).get(companyId));
  if (!row) return null;
  return {
    internalHourlyCostYen: Number(row.value),
    visibility: 'manager_only',
    version: Number(row.version),
    updatedAt: row.updatedAt,
    updatedBy: row.updatedById === null
      ? null
      : { id: Number(row.updatedById), displayName: row.updatedByName }
  };
}
function parseAuditJson(text){if(!text)return null;try{return JSON.parse(text);}catch{return null;}}
const TOUR_REPORT_URL_MAX_LENGTH=2048;
async function tourReportSnapshot(companyId) {
  const row = (await db.prepare(`SELECT cs.value,cs.version,cs.updated_at updatedAt,
      u.id updatedById,u.display_name updatedByName
    FROM company_settings cs
    LEFT JOIN users u ON u.id=cs.updated_by
    WHERE cs.company_id=? AND cs.key='tour_report_url' AND cs.visibility='manager'`).get(companyId));
  if (!row) return null;
  const url=String(row.value||'').trim();
  return {
    url,
    configured: url!=='',
    version: Number(row.version),
    updatedAt: row.updatedAt,
    updatedBy: row.updatedById === null
      ? null
      : { id: Number(row.updatedById), displayName: row.updatedByName }
  };
}
function validateTourReportUrl(raw) {
  const value=String(raw===undefined||raw===null?'':raw).trim();
  if(value==='')return {valid:true,value:''};
  if(value.length>TOUR_REPORT_URL_MAX_LENGTH)return {valid:false};
  let parsed;
  try{parsed=new URL(value);}catch{return {valid:false};}
  if(parsed.protocol!=='http:'&&parsed.protocol!=='https:')return {valid:false};
  return {valid:true,value};
}
const WORK_BOARD_DEFAULT_STAGES=[['Backlog','#657084'],['To Do','#315274'],['In Progress','#a86100'],['Done','#3d7d5c']];
async function boardRow(companyId,id){return (await db.prepare('SELECT * FROM work_boards WHERE id=? AND company_id=?').get(Number(id),companyId));}
async function stageRow(companyId,id){return (await db.prepare('SELECT * FROM work_stages WHERE id=? AND company_id=?').get(Number(id),companyId));}
function serializeWorkStage(row) {
  return { id:Number(row.id), boardId:Number(row.board_id), name:row.name, color:row.color,
    sortOrder:Number(row.sort_order), isActive:Boolean(row.is_active), version:Number(row.version) };
}
function serializeWorkBoard(row, stages = []) {
  return { id:Number(row.id), name:row.name, keyPrefix:row.key_prefix,
    isActive:Boolean(row.is_active), version:Number(row.version), stages:stages.map(serializeWorkStage) };
}
function normalizeWorkBoardInput(body) {
  const name=String(body.name||'').trim();
  const keyPrefix=String(body.keyPrefix||'').trim().toUpperCase();
  if(!name || name.length>120 || !/^[A-Z][A-Z0-9_-]{1,9}$/.test(keyPrefix)) throw new Error('invalid_work_board');
  return {name,keyPrefix};
}
function normalizeWorkStageInput(body, existing = null) {
  const name=String(body.name===undefined?(existing?.name||''):body.name).trim();
  const color=String(body.color===undefined?(existing?.color||'#315274'):body.color).trim();
  const sortOrder=Number(body.sortOrder===undefined?(existing?.sort_order||0):body.sortOrder);
  if(!name || name.length>80 || !/^#[0-9a-fA-F]{6}$/.test(color) || !Number.isSafeInteger(sortOrder) || sortOrder<0) throw new Error('invalid_work_stage');
  return {name,color,sortOrder};
}
function sqliteConstraintError(error) {
  if(/^23[0-9A-Z]{3}$/.test(error?.code||''))return true;
  const text=String(error?.code||'')+' '+String(error?.message||'');
  return /SQLITE_CONSTRAINT|constraint failed/i.test(text);
}
async function workItemRow(companyId,id){return (await db.prepare('SELECT * FROM work_items WHERE id=? AND company_id=?').get(Number(id),companyId));}
async function workSubtaskRow(companyId,id){return (await db.prepare('SELECT ws.* FROM work_subtasks ws JOIN work_items wi ON wi.id=ws.item_id WHERE ws.id=? AND wi.company_id=?').get(Number(id),companyId));}
async function workItemAssignee(userId,companyId){const u=(await db.prepare('SELECT id,display_name,role FROM users WHERE id=? AND company_id=?').get(Number(userId),companyId));if(!u)return null;const photoUrl=(await profilePhotoReference(u.id,companyId));return {id:Number(u.id),displayName:u.display_name,role:u.role,...(photoUrl?{photoUrl}: {})};}
async function workItemAssignees(itemId,companyId){return (await mapAsync((await db.prepare(`SELECT u.id,u.display_name,u.role FROM work_item_assignees wa JOIN work_items wi ON wi.id=wa.item_id AND wi.company_id=? JOIN users u ON u.id=wa.user_id AND u.company_id=wi.company_id WHERE wa.item_id=? ORDER BY lower(u.display_name),u.id`).all(companyId,Number(itemId))), async u=>{const photoUrl=(await profilePhotoReference(u.id,companyId));return {id:Number(u.id),displayName:u.display_name,role:u.role,...(photoUrl?{photoUrl}: {})};}));}
async function workItemAssigneeIds(itemId){return (await db.prepare('SELECT user_id FROM work_item_assignees WHERE item_id=? ORDER BY user_id').all(Number(itemId))).map(r=>Number(r.user_id));}
async function replaceWorkItemAssignees(companyId,itemId,userIds,actorUserId){(await db.prepare('DELETE FROM work_item_assignees WHERE company_id=? AND item_id=?').run(companyId,itemId));const insert=db.prepare('INSERT INTO work_item_assignees(company_id,item_id,user_id,assigned_by) VALUES(?,?,?,?)');for(const userId of userIds)(await insert.run(companyId,itemId,userId,actorUserId));}
async function workSubtaskProgress(itemId){const r=(await db.prepare('SELECT COUNT(*) AS total,COALESCE(SUM(is_completed),0) AS completed FROM work_subtasks WHERE item_id=?').get(Number(itemId)));return {completed:Number(r.completed),total:Number(r.total)};}
async function serializeWorkItem(row){
  const assignees=(await workItemAssignees(row.id,row.company_id));
  return { id:Number(row.id),boardId:Number(row.board_id),stageId:Number(row.stage_id),taskKey:row.task_key,title:row.title,
    description:row.description===null||row.description===undefined?null:row.description,
    assignees,assignee:assignees[0]||null,
    priority:row.priority,startDate:row.start_date===null||row.start_date===undefined?null:row.start_date,
    dueDate:row.due_date===null||row.due_date===undefined?null:row.due_date,
    labels:parseAuditJson(row.labels_json)||[],sortOrder:Number(row.sort_order),isActive:Boolean(row.is_active),version:Number(row.version),
    subtaskProgress:(await workSubtaskProgress(row.id)),
    createdBy:(await workItemUserRef(row.created_by,row.company_id)),updatedBy:(await workItemUserRef(row.updated_by,row.company_id)),
    createdAt:row.created_at||null,updatedAt:row.updated_at||null };
}
async function workItemUserRef(userId,companyId){if(userId===null||userId===undefined)return null;const u=(await db.prepare('SELECT id,display_name,role FROM users WHERE id=? AND company_id=?').get(Number(userId),companyId));if(!u)return null;const photoUrl=(await profilePhotoReference(u.id,companyId));return {id:Number(u.id),displayName:u.display_name,role:u.role||null,...(photoUrl?{photoUrl}: {})};}
async function serializeWorkComment(row){
  return { id:Number(row.id),itemId:Number(row.item_id),body:String(row.body||''),
    author:(await workItemUserRef(row.author_user_id,row.company_id)),createdAt:row.created_at,version:Number(row.version) };
}
async function workItemActivity(companyId,itemRow){
  const rows=(await db.prepare('SELECT al.*,u.display_name actor_name FROM audit_log al LEFT JOIN users u ON u.id=al.actor_user_id WHERE al.company_id=? AND al.entity_type=? AND al.entity_id=? ORDER BY al.created_at DESC,al.id DESC LIMIT 50').all(companyId,'work_item',Number(itemRow.id)));
  return rows.map(r=>{
    let summary='';
    try{
      const after=parseAuditJson(r.after_json),before=parseAuditJson(r.before_json);
      const beforeNames=Array.isArray(before?.assigneeNames)?before.assigneeNames:[],afterNames=Array.isArray(after?.assigneeNames)?after.assigneeNames:[];
      const added=afterNames.filter(name=>!beforeNames.includes(name)),removed=beforeNames.filter(name=>!afterNames.includes(name));
      const assignmentSummary=[...added.map(name=>`Added ${name} as assignee.`),...removed.map(name=>`Removed ${name} as assignee.`)].join(' ');
      const detailSummary=assignmentSummary||(String(before?.title||'')!==String(after?.title||'')?`Title → ${after.title}`:'Updated');
      summary=r.action==='work_item.comment'?'Comment added':r.action==='work_item.move'?`→ ${after&&after.stageName?after.stageName:'stage '+String(after&&after.stageId)} · pos ${after&&after.sortOrder}`:r.action==='work_item.archive'?'Archived':r.action==='work_item.create'?(afterNames.length?`Created · Assignees: ${afterNames.join(', ')}`:'Created'):(before&&after&&!['work_item.move','work_item.archive'].includes(r.action)?detailSummary:'');
    }catch{}
    return {id:Number(r.id),action:r.action,actor:r.actor_name||'',createdAt:r.created_at,summary};
  });
}
function serializeWorkSubtask(row){
  return { id:Number(row.id),itemId:Number(row.item_id),title:row.title,isCompleted:Boolean(row.is_completed),
    dueDate:row.due_date===null||row.due_date===undefined?null:row.due_date,
    sortOrder:Number(row.sort_order),version:Number(row.version) };
}
function normalizeWorkItemInput(body, existing=null) {
  const title=String(body.title===undefined?(existing?.title||''):body.title).trim();
  const description=String(body.description===undefined?(existing?.description||''):body.description).trim();
  const priority=String(body.priority===undefined?(existing?.priority||'medium'):body.priority);
  const dueDate=body.dueDate===undefined?(existing?.due_date||null):(body.dueDate||null);
  const startDate=body.startDate===undefined?(existing?.start_date||null):(body.startDate||null);
  const labels=body.labels===undefined?JSON.parse(existing?.labels_json||'[]'):body.labels;
  if(!title||title.length>200||description.length>10000||!['high','medium','low'].includes(priority))throw new Error('invalid_work_item');
  if(dueDate!==null&&!/^\d{4}-\d{2}-\d{2}$/.test(String(dueDate)))throw new Error('invalid_work_item');
  if(startDate!==null&&!/^\d{4}-\d{2}-\d{2}$/.test(String(startDate)))throw new Error('invalid_work_item');
  if(!Array.isArray(labels)||labels.length>20||labels.some(label=>typeof label!=='string'||!label.trim()||label.trim().length>40))throw new Error('invalid_work_item');
  return {title,description:description||null,priority,startDate,dueDate,labels:labels.map(label=>label.trim())};
}
function normalizeWorkSubtaskInput(body, existing=null) {
  const title=String(body.title===undefined?(existing?.title||''):body.title).trim();
  const sortOrder=Number(body.sortOrder===undefined?(existing?.sort_order||0):body.sortOrder);
  const isCompleted=body.isCompleted===undefined?Boolean(existing?.is_completed):body.isCompleted===true;
  const dueDate=body.dueDate===undefined?(existing?.due_date||null):(body.dueDate||null);
  if(!title||title.length>300||!Number.isSafeInteger(sortOrder)||sortOrder<0)throw new Error('invalid_work_subtask');
  if(dueDate!==null&&!/^\d{4}-\d{2}-\d{2}$/.test(String(dueDate)))throw new Error('invalid_work_subtask');
  return {title,sortOrder,isCompleted,dueDate};
}
async function resolveWorkAssignees(companyId,body){
  let values;
  if(body.assigneeUserIds!==undefined)values=body.assigneeUserIds;
  else if(body.assigneeUserId!==undefined)values=body.assigneeUserId===null||body.assigneeUserId===''?[]:[body.assigneeUserId];
  else return undefined;
  if(!Array.isArray(values)||values.length>100)return 'invalid';
  const ids=values.map(Number);
  if(ids.some(id=>!Number.isSafeInteger(id)||id<=0)||new Set(ids).size!==ids.length)return 'invalid';
  if(!ids.length)return [];
  const placeholders=ids.map(()=>'?').join(',');
  const rows=(await db.prepare(`SELECT id FROM users WHERE company_id=? AND is_active=1 AND role='manager' AND id IN (${placeholders})`).all(companyId,...ids));
  return rows.length===ids.length?ids:'invalid';
}
async function validWorkStageForBoard(companyId,boardId,stageId){
  const id=Number(stageId);
  if(!Number.isSafeInteger(id)||id<=0)return null;
  const stage=(await stageRow(companyId,id));
  if(!stage||!Number(stage.is_active)||Number(stage.board_id)!==Number(boardId))return null;
  return stage;
}
async function userLanguage(userId){const row=(await db.prepare('SELECT language FROM user_preferences WHERE user_id=?').get(userId));return row?.language==='en'?'en':'ja';}
async function createNotification({companyId,userId,type,titleEn,bodyEn,titleJa,bodyJa,relatedType=null,relatedId=null,actorUserId=null,eventKey=null,priority='normal'}){
  if(!(await db.prepare('SELECT id FROM users WHERE id=? AND company_id=? AND is_active=1').get(userId,companyId)))return false;
  const title=titleEn||titleJa||type,body=bodyEn||bodyJa||'';
  const r=(await db.prepare(`INSERT OR IGNORE INTO notifications(company_id,user_id,type,title,body,related_type,related_id,title_en,body_en,title_ja,body_ja,actor_user_id,event_key,priority)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(companyId,userId,type,title,body,relatedType,relatedId,titleEn||title,bodyEn||body,titleJa||title,bodyJa||body,actorUserId,eventKey,priority));
  if(r.changes>0)(await queueLineDelivery(Number(r.lastInsertRowid)));
  return r.changes>0;
}

// --- Part 25: LINE delivery (official Messaging API push only) ---
// LINE identity never grants any permission: linking only works from an
// authenticated staff session, and delivery is a pure fan-out of existing
// in-app notifications plus fixed-template Tokyo-time reminders.
const LINE_ASSIGNMENT_TYPES=new Set(['schedule_published','shift_assigned','shift_changed','shift_cancelled','tour_assigned','tour_changed','tour_cancelled','tour_unassigned']);
const LINE_NOTICE_TYPES=new Set(['manager_notice','shift_request','bokun_sync']);
function lineCategoryForType(type){if(LINE_ASSIGNMENT_TYPES.has(type))return 'assignments';if(LINE_NOTICE_TYPES.has(type))return 'notices';return null;}
async function lineLinkForUser(companyId,userId){return (await db.prepare('SELECT * FROM line_recipient_links WHERE company_id=? AND user_id=? AND is_active=1').get(companyId,Number(userId)))||null;}
function lineCategoryEnabled(link,category){if(category==='assignments')return Boolean(Number(link.notify_assignments));if(category==='notices')return Boolean(Number(link.notify_notices));if(category==='request_window')return Boolean(Number(link.notify_request_window));return false;}
async function queueLineDelivery(notificationId){
  // Failure isolation: never let LINE bookkeeping break a core transaction.
  try{await db.savepoint(async()=>{
    if(!LINE_CONFIG.enabled||!LINE_CONFIG.configured||!LINE_TRANSPORT)return;
    const row=(await db.prepare('SELECT * FROM notifications WHERE id=?').get(notificationId));
    if(!row)return;
    const category=lineCategoryForType(row.type);
    if(!category)return;
    const link=(await lineLinkForUser(row.company_id,row.user_id));
    if(!link||!lineCategoryEnabled(link,category))return;
    const eventKey=`line:${row.event_key??`n${row.id}`}`;
    (await db.prepare(`INSERT OR IGNORE INTO line_deliveries(company_id,user_id,notification_id,event_key,category,status)
      VALUES(?,?,?,?,?,'pending')`).run(row.company_id,row.user_id,row.id,eventKey,category));
    scheduleLineFlush();
  });}catch{}
}
let lineFlushScheduled=false;
function scheduleLineFlush(){
  if(lineFlushScheduled)return;
  lineFlushScheduled=true;
  void db.defer(async()=>{lineFlushScheduled=false;await flushLineDeliveries();}).catch(()=>{lineFlushScheduled=false;operationalLog('warn','line_flush_deferred',{category:'database_error'});});
}
async function flushLineDeliveries(){
  const rows=(await db.prepare(`SELECT d.*,l.line_user_id FROM line_deliveries d
    JOIN users u ON u.id=d.user_id AND u.is_active=1 AND u.company_id=d.company_id
    JOIN line_recipient_links l ON l.company_id=d.company_id AND l.user_id=d.user_id AND l.is_active=1
    WHERE d.status IN ('pending','failed') AND d.attempts<5 ORDER BY d.id LIMIT 50`).all());
  for(const row of rows){
    try{
      const link=(await lineLinkForUser(row.company_id,row.user_id));
      if(!link||!lineCategoryEnabled(link,row.category)){
        (await db.prepare("UPDATE line_deliveries SET status='skipped',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status<>'sent'").run(row.id));
        continue;
      }
      let title,body;
      if(row.notification_id!==null){
        const n=(await db.prepare('SELECT * FROM notifications WHERE id=?').get(row.notification_id));
        if(!n){(await db.prepare("UPDATE line_deliveries SET status='skipped',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(row.id));continue;}
        const ja=(await userLanguage(row.user_id))!=='en';
        title=ja?(n.title_ja||n.title):(n.title_en||n.title);
        body=ja?(n.body_ja||n.body):(n.body_en||n.body);
      }else{
        const payload=JSON.parse(row.payload_json||'{}');
        const ja=(await userLanguage(row.user_id))!=='en';
        title=ja?payload.titleJa:payload.titleEn;
        body=ja?payload.bodyJa:payload.bodyEn;
      }
      if(!title&&!body){(await db.prepare("UPDATE line_deliveries SET status='skipped',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(row.id));continue;}
      await LINE_TRANSPORT.push(row.line_user_id,lineMessageText({title,body}));
      (await db.prepare("UPDATE line_deliveries SET status='sent',attempts=attempts+1,error_code=NULL,sent_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(row.id));
    }catch(error){
      // Record and move on; core data is untouched and later flushes retry safely.
      const code=String(error?.lineCode||'api_failure');
      try{(await db.prepare("UPDATE line_deliveries SET status='failed',attempts=attempts+1,error_code=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(code,row.id));}catch{}
    }
  }
}
function tokyoDateShift(dateString,days){
  const [y,m,d]=String(dateString).slice(0,10).split('-').map(Number);
  const t=new Date(Date.UTC(y,m-1,d+days));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth()+1).padStart(2,'0')}-${String(t.getUTCDate()).padStart(2,'0')}`;
}
async function enqueueLineReminder({companyId,userId,eventKey,category,titleEn,bodyEn,titleJa,bodyJa}){
  try{await db.savepoint(async()=>{
    const r=(await db.prepare(`INSERT OR IGNORE INTO line_deliveries(company_id,user_id,notification_id,event_key,category,payload_json,status)
      VALUES(?,?,NULL,?,?,?,'pending')`).run(companyId,Number(userId),eventKey,category,
      JSON.stringify({titleEn,bodyEn,titleJa,bodyJa})));
    if(r.changes>0)scheduleLineFlush();
  });}catch{}
}
async function dispatchDueLineReminders(companyId){
  // Asia/Tokyo business time; tokyoDateString honours GUIDEPAY_TODAY for tests.
  try{await db.savepoint(async()=>{
    if(!LINE_CONFIG.enabled||!LINE_CONFIG.configured||!LINE_TRANSPORT)return;
    const today=tokyoDateString(),tomorrow=tokyoDateShift(today,1);
    const links=(await db.prepare(`SELECT l.*,u.role FROM line_recipient_links l JOIN users u ON u.id=l.user_id AND u.is_active=1 AND u.company_id=l.company_id WHERE l.company_id=? AND l.is_active=1`).all(companyId));
    for(const link of links){
      if(Number(link.notify_assignments)){
        const shiftCount=Number((await db.prepare(`SELECT COUNT(*) c FROM shifts sh JOIN schedule_periods p ON p.id=sh.schedule_period_id
          WHERE sh.company_id=? AND sh.user_id=? AND sh.status='scheduled' AND sh.work_date=? AND p.status='published'`).get(companyId,link.user_id,tomorrow)).c);
        const tourCount=Number((await db.prepare(`SELECT COUNT(*) c FROM tour_assignments ta JOIN tours t ON t.id=ta.tour_id
          JOIN schedule_periods p ON p.id=t.schedule_period_id
          WHERE t.company_id=? AND ta.user_id=? AND t.tour_date=? AND t.status<>'cancelled' AND p.status='published'`).get(companyId,link.user_id,tomorrow)).c);
        if(shiftCount+tourCount>0){
          const total=shiftCount+tourCount;
          (await enqueueLineReminder({companyId,userId:link.user_id,eventKey:`line-remind:assignment:${tomorrow}:u${link.user_id}`,category:'assignments',
            titleEn:'Work tomorrow',bodyEn:`You have ${total} assignment${total===1?'':'s'} tomorrow (${tomorrow}). Check your schedule in OJ-Shift.`,
            titleJa:'明日の勤務があります',bodyJa:`明日 (${tomorrow}) の担当は${total}件です。OJ-Shiftでシフトをご確認ください。`}));
        }
      }
      if(Number(link.notify_request_window)&&(link.role==='guide'||link.role==='training_guide')){
        const month=monthAfter(today),cycle=(await requestCycleInfo(companyId,month));
        if(cycle){
          const openDate=String(cycle.requestOpenAt||'').slice(0,10),closeDate=String(cycle.requestCloseAt||'').slice(0,10);
          let kind=null;
          if(openDate&&today===openDate)kind='open';
          else if(closeDate&&today===closeDate)kind='deadline';
          if(kind){
            (await enqueueLineReminder({companyId,userId:link.user_id,eventKey:`line-remind:request-window:${month}:${kind}:u${link.user_id}`,category:'request_window',
              titleEn:kind==='open'?'Shift requests are open':'Shift requests close today',
              bodyEn:kind==='open'?`The request window for ${month} is open until ${closeDate}. Submit your availability in OJ-Shift.`:`Today is the last day to submit shift requests for ${month}.`,
              titleJa:kind==='open'?'シフト希望の受付が開始されました':'シフト希望の受付は本日まで',
              bodyJa:kind==='open'?`${month} のシフト希望受付は ${closeDate} までです。OJ-Shiftからご提出ください。`:`${month} のシフト希望の提出締切は本日です。`}));
          }
        }
      }
    }
  });}catch{}
}
async function companyUsers(companyId,roles=null){
  if(Array.isArray(roles)&&roles.length){const q=roles.map(()=>'?').join(',');return (await db.prepare(`SELECT id,display_name,role FROM users WHERE company_id=? AND is_active=1 AND role IN (${q})`).all(companyId,...roles));}
  return (await db.prepare('SELECT id,display_name,role FROM users WHERE company_id=? AND is_active=1').all(companyId));
}
async function notifyManagers(companyId,actorUserId,type,titleEn,bodyEn,titleJa,bodyJa,relatedType,relatedId,eventBase,priority='normal'){
  for(const user of (await companyUsers(companyId,['manager']))){if(Number(user.id)===Number(actorUserId))continue;(await createNotification({companyId,userId:user.id,type,titleEn,bodyEn,titleJa,bodyJa,relatedType,relatedId,actorUserId,eventKey:eventBase?`${eventBase}:u${user.id}`:null,priority}));}
}
async function notifyAllManagers(companyId,actorUserId,type,titleEn,bodyEn,titleJa,bodyJa,relatedType,relatedId,eventBase,priority='normal'){
  for(const user of (await companyUsers(companyId,['manager']))){(await createNotification({companyId,userId:user.id,type,titleEn,bodyEn,titleJa,bodyJa,relatedType,relatedId,actorUserId,eventKey:eventBase?`${eventBase}:u${user.id}`:null,priority}));}
}
async function notifyWorkBoardTaskChange({companyId,actorUserId,before,after,eventKind,eventMarker=null,actionEn,actionJa,priority='normal',addedAssigneeIds=null}){
  const taskKey=after?.task_key||before?.task_key;
  const boardId=Number(after?.board_id||before?.board_id);
  const itemId=Number(after?.id||before?.id);
  const recipients=eventKind==='assignment'&&Array.isArray(addedAssigneeIds)?addedAssigneeIds:[before?.created_by,after?.created_by,...(await workItemAssigneeIds(itemId))];
  for(const userId of new Set(recipients.filter(Boolean).map(Number))){
    if(userId===Number(actorUserId))continue;
    (await createNotification({companyId,userId,type:'work_board',titleEn:'Work Board task updated',bodyEn:`${taskKey} ${actionEn}.`,titleJa:'ワークボードのタスクが更新されました',bodyJa:`${taskKey} ${actionJa}。`,relatedType:'work_board',relatedId:boardId,actorUserId,eventKey:`work-board:item:${itemId}:${eventKind}:${eventMarker||`v${Number(after?.version)}`}:u${userId}`,priority}));
  }
}
function workBoardTrackedChange(before,after,beforeAssigneeIds,afterAssigneeIds){
  if(beforeAssigneeIds.join(',')!==afterAssigneeIds.join(','))return {eventKind:'assignment',actionEn:'had its assignees changed',actionJa:'担当者が変更されました',addedAssigneeIds:afterAssigneeIds.filter(id=>!beforeAssigneeIds.includes(id))};
  if((before.due_date||null)!==(after.due_date||null))return {eventKind:'due-date',actionEn:'had its due date changed',actionJa:'の期限が変更されました'};
  if(before.priority!==after.priority)return {eventKind:'priority',actionEn:'had its priority changed',actionJa:'の優先度が変更されました'};
  return null;
}
async function notifySchedulePublished(companyId,periodRow,actorUserId=null){
  if(!periodRow)return;for(const user of (await companyUsers(companyId,['guide','training_guide'])))(await createNotification({companyId,userId:user.id,type:'schedule_published',titleEn:'New schedule published',bodyEn:`Your ${periodRow.month} work schedule is now available.`,titleJa:'新しいシフトが公開されました',bodyJa:`${periodRow.month} の勤務シフトが公開されました。`,relatedType:'schedule_period',relatedId:Number(periodRow.id),actorUserId,eventKey:`schedule-published:${periodRow.id}:u${user.id}`,priority:'high'}));
}
async function notifyReviewCycleTransition(companyId,cycle,status,actorUserId){
  const guide=(await db.prepare('SELECT id FROM users WHERE id=? AND company_id=? AND is_active=1').get(cycle.guide_id,companyId));
  if(!guide)return;
  (await createNotification({companyId,userId:Number(guide.id),type:'review_cycle_transition',titleEn:'Review cycle updated',bodyEn:`Your review cycle moved to ${status.replaceAll('_',' ')}.`,titleJa:'評価サイクルが更新されました',bodyJa:`評価サイクルが「${status}」に更新されました。`,relatedType:'review_cycle',relatedId:Number(cycle.id),actorUserId,eventKey:`review-cycle:${cycle.id}:status:${status}:v${Number(cycle.version)}:guide:${guide.id}`,priority:'normal'}));
}
async function dispatchDueTrainingNotifications(companyId){
  const rows=(await db.prepare(`SELECT glh.id,glh.user_id,glh.changed_by,gl.code
    FROM guide_level_history glh JOIN guide_levels gl ON gl.id=glh.guide_level_id
    WHERE glh.company_id=? AND glh.notified_at IS NULL AND glh.effective_from<=?
      AND gl.code IN ('trained','expert')
    ORDER BY glh.effective_from,glh.id`).all(companyId,tokyoDateString()));
  for(const row of rows){
    const trained=row.code==='trained';
    (await createNotification({
      companyId,userId:Number(row.user_id),type:'training_level_changed',
      titleEn:'Guide level updated',bodyEn:trained?'Your guide level changed to Training Completed.':'Your guide level changed to Expert Guide.',
      titleJa:'ガイドレベルが更新されました',bodyJa:trained?'ガイドレベルが「研修完了」に変更されました。':'ガイドレベルが「エキスパートガイド」に変更されました。',
      relatedType:'guide_level_history',relatedId:Number(row.id),actorUserId:row.changed_by===null?null:Number(row.changed_by),
      eventKey:`training-level:${row.id}:u${row.user_id}`,priority:'high'
    }));
    (await db.prepare('UPDATE guide_level_history SET notified_at=CURRENT_TIMESTAMP WHERE id=? AND notified_at IS NULL').run(row.id));
  }
}
function shiftChangedMeaningfully(before,after){if(!before||!after)return true;const keys=['workDate','startTime','endTime','locationMode','note','status'];if(keys.some(k=>String(before[k]??'')!==String(after[k]??'')))return true;return JSON.stringify(before.tasks||[])!==JSON.stringify(after.tasks||[]);}
async function notifyShiftChange(companyId,before,after,actorUserId,kind='update'){
  const ref=after||before;if(!ref)return;if((after?.scheduleStatus||before?.scheduleStatus)!=='published')return;const userId=Number(ref.userId);if(!userId||userId===Number(actorUserId))return;
  if(kind==='delete'){(await createNotification({companyId,userId,type:'shift_cancelled',titleEn:'Shift removed',bodyEn:`Your shift on ${before.workDate} (${before.startTime}–${before.endTime}) was removed.`,titleJa:'シフトが削除されました',bodyJa:`${before.workDate} ${before.startTime}～${before.endTime} のシフトが削除されました。`,relatedType:'shift',relatedId:Number(before.id),actorUserId,eventKey:`shift:${before.id}:deleted:v${after?.version||before.version||1}:u${userId}`,priority:'high'}));return;}
  if(!before){(await createNotification({companyId,userId,type:'shift_assigned',titleEn:'New shift assigned',bodyEn:`${after.workDate} · ${after.startTime}–${after.endTime}`,titleJa:'新しいシフトが追加されました',bodyJa:`${after.workDate} · ${after.startTime}～${after.endTime}`,relatedType:'shift',relatedId:Number(after.id),actorUserId,eventKey:`shift:${after.id}:v${after.version}:u${userId}`,priority:'high'}));return;}
  if(!shiftChangedMeaningfully(before,after))return;(await createNotification({companyId,userId,type:'shift_changed',titleEn:'Your shift changed',bodyEn:`${before.workDate} ${before.startTime}–${before.endTime} → ${after.workDate} ${after.startTime}–${after.endTime}`,titleJa:'シフトが変更されました',bodyJa:`${before.workDate} ${before.startTime}～${before.endTime} → ${after.workDate} ${after.startTime}～${after.endTime}`,relatedType:'shift',relatedId:Number(after.id),actorUserId,eventKey:`shift:${after.id}:v${after.version}:u${userId}`,priority:'high'}));
}
function tourCoreChanged(before,after){if(!before||!after)return true;return ['title','tourDate','startTime','endTime','guestCount','meetingPoint','status','note','tourType'].some(k=>String(before[k]??'')!==String(after[k]??''));}
async function notifyTourChange(companyId,before,after,actorUserId,kind='update'){
  const ref=after||before;if(!ref)return;if((after?.scheduleStatus||before?.scheduleStatus)!=='published')return;const beforeMap=new Map((before?.assignments||[]).map(a=>[Number(a.userId),a])),afterMap=new Map((after?.assignments||[]).map(a=>[Number(a.userId),a])),tourId=Number(ref.id),version=Number(after?.version||before?.version||1);
  if(kind==='cancel'){for(const userId of beforeMap.keys())if(userId!==Number(actorUserId))(await createNotification({companyId,userId,type:'tour_cancelled',titleEn:'Tour cancelled',bodyEn:`${before.tourDate} ${before.startTime} · ${before.title}`,titleJa:'ツアーがキャンセルされました',bodyJa:`${before.tourDate} ${before.startTime} · ${before.title}`,relatedType:'tour',relatedId:tourId,actorUserId,eventKey:`tour:${tourId}:cancel:v${version}:u${userId}`,priority:'high'}));return;}
  for(const userId of afterMap.keys()){if(userId===Number(actorUserId))continue;if(!beforeMap.has(userId))(await createNotification({companyId,userId,type:'tour_assigned',titleEn:'New tour assigned',bodyEn:`${after.tourDate} ${after.startTime} · ${after.title}`,titleJa:'新しいツアーがアサインされました',bodyJa:`${after.tourDate} ${after.startTime} · ${after.title}`,relatedType:'tour',relatedId:tourId,actorUserId,eventKey:`tour:${tourId}:assigned:v${version}:u${userId}`,priority:'high'}));else if(tourCoreChanged(before,after))(await createNotification({companyId,userId,type:'tour_changed',titleEn:'Tour details changed',bodyEn:`${after.tourDate} ${after.startTime} · ${after.title}`,titleJa:'ツアー内容が変更されました',bodyJa:`${after.tourDate} ${after.startTime} · ${after.title}`,relatedType:'tour',relatedId:tourId,actorUserId,eventKey:`tour:${tourId}:changed:v${version}:u${userId}`,priority:'high'}));}
  for(const userId of beforeMap.keys())if(!afterMap.has(userId)&&userId!==Number(actorUserId))(await createNotification({companyId,userId,type:'tour_unassigned',titleEn:'Tour assignment removed',bodyEn:`You are no longer assigned to ${before.tourDate} ${before.startTime} · ${before.title}.`,titleJa:'ツアーアサインが解除されました',bodyJa:`${before.tourDate} ${before.startTime} · ${before.title} のアサインが解除されました。`,relatedType:'tour',relatedId:tourId,actorUserId,eventKey:`tour:${tourId}:unassigned:v${version}:u${userId}`,priority:'high'}));
}
async function notifyShiftRequestManagers(companyId,request,actorUserId,action){if(!request)return;const label=action==='withdraw'?'withdrawn':action==='update'?'updated':'submitted',ja=action==='withdraw'?'取り下げ':action==='update'?'更新':'提出';(await notifyManagers(companyId,actorUserId,'shift_request',`Shift request ${label}`,`${request.guide} · ${request.date} ${request.start}–${request.end}`,`シフト希望が${ja}されました`,`${request.guide} · ${request.date} ${request.start}～${request.end}`,'shift_request',Number(request.id),`shift-request:${request.id}:${action}:v${request.version}`,'normal'));}
function serializeNotification(row,language='ja'){const ja=language==='ja';return {id:Number(row.id),type:row.type,title:ja?(row.title_ja||row.title):(row.title_en||row.title),body:ja?(row.body_ja||row.body):(row.body_en||row.body),titleEn:row.title_en||row.title,titleJa:row.title_ja||row.title,bodyEn:row.body_en||row.body,bodyJa:row.body_ja||row.body,relatedType:row.related_type||null,relatedId:row.related_id===null?null:Number(row.related_id),priority:row.priority||'normal',read:Boolean(row.read_at),readAt:row.read_at||null,shown:Boolean(row.shown_at),shownAt:row.shown_at||null,createdAt:row.created_at,actorUserId:row.actor_user_id===null?null:Number(row.actor_user_id)};}

const NOTICE_AUDIENCES=new Set(['all','guides','managers','specific']);
const NOTICE_PRIORITIES=new Set(['normal','important','urgent']);
function normalizeNoticeDateTime(value,{required=false,defaultNow=false}={}){
  const raw=String(value||'').trim();
  if(!raw){if(defaultNow)return new Date().toISOString();if(required)throw new Error('invalid_publish_at');return null;}
  let candidate=raw;
  if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(candidate))candidate+= ':00+09:00';
  else if(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(candidate))candidate=candidate.replace(' ','T')+':00+09:00';
  const ms=Date.parse(candidate);if(Number.isNaN(ms))throw new Error('invalid_datetime');return new Date(ms).toISOString();
}
async function noticeRecipientsForRow(row){if(!row||row.audience!=='specific')return[];return (await db.prepare(`SELECT u.id,u.display_name displayName,u.role,u.is_active isActive FROM notice_recipients nr JOIN users u ON u.id=nr.user_id WHERE nr.notice_id=? ORDER BY u.display_name`).all(row.id)).map(x=>({...x,id:Number(x.id),isActive:Boolean(x.isActive)}));}
function noticeState(row,now=Date.now()){
  if(!row||!Number(row.is_active))return'inactive';const publish=Date.parse(row.publish_at||'');const expire=row.expires_at?Date.parse(row.expires_at):null;if(Number.isFinite(expire)&&expire<=now)return'expired';if(Number.isFinite(publish)&&publish>now)return'scheduled';return'published';
}
async function serializeNotice(row,{includeRecipients=false,language='ja'}={}){
  if(!row)return null;const recipients=includeRecipients?(await noticeRecipientsForRow(row)):undefined,ja=language==='ja';const titleEn=row.title_en||row.title||'',titleJa=row.title_ja||row.title||titleEn,bodyEn=row.body_en||row.body||'',bodyJa=row.body_ja||row.body||bodyEn;
  return {id:Number(row.id),title:ja?titleJa:titleEn,body:ja?bodyJa:bodyEn,titleEn,titleJa,bodyEn,bodyJa,audience:row.audience,priority:row.priority,publishAt:row.publish_at,expiresAt:row.expires_at||null,isActive:Boolean(row.is_active),state:noticeState(row),version:Number(row.version||1),createdBy:row.created_by===null?null:Number(row.created_by),createdByName:row.created_by_name||'',updatedBy:row.updated_by===null?null:Number(row.updated_by),updatedByName:row.updated_by_name||'',createdAt:row.created_at,updatedAt:row.updated_at,...(includeRecipients?{recipients,recipientUserIds:recipients.map(r=>r.id)}:{})};
}
async function getNoticeById(companyId,id){return (await db.prepare(`SELECT n.*,c.display_name created_by_name,u.display_name updated_by_name FROM notices n LEFT JOIN users c ON c.id=n.created_by LEFT JOIN users u ON u.id=n.updated_by WHERE n.company_id=? AND n.id=?`).get(companyId,id));}
async function normalizeNoticeRecipientIds(companyId,audience,rawIds){
  if(audience!=='specific')return[];const ids=[...new Set((Array.isArray(rawIds)?rawIds:[]).map(Number).filter(Number.isInteger))];if(!ids.length)throw new Error('specific_recipients_required');const found=[];for(const id of ids){const u=(await db.prepare('SELECT id FROM users WHERE id=? AND company_id=? AND is_active=1').get(id,companyId));if(!u)throw new Error('invalid_recipient');found.push(Number(u.id));}return found;
}
async function replaceNoticeRecipients(noticeId,userIds){(await db.prepare('DELETE FROM notice_recipients WHERE notice_id=?').run(noticeId));const ins=db.prepare('INSERT INTO notice_recipients(notice_id,user_id) VALUES(?,?)');for(const id of userIds)(await ins.run(noticeId,id));}
async function noticeTargetUsers(companyId,row){
  if(!row)return[];if(row.audience==='all')return (await companyUsers(companyId));if(row.audience==='guides')return (await companyUsers(companyId,['guide','training_guide']));if(row.audience==='managers')return (await companyUsers(companyId,['manager']));return (await db.prepare(`SELECT u.id,u.display_name,u.role FROM notice_recipients nr JOIN users u ON u.id=nr.user_id WHERE nr.notice_id=? AND u.company_id=? AND u.is_active=1`).all(row.id,companyId));
}
async function dispatchNoticeNotification(row){
  if(!row||noticeState(row)!=='published'||Number(row.notified_version||0)>=Number(row.version||1))return false;const priority=row.priority==='urgent'||row.priority==='important'?'high':'normal';
  if(row.priority!=='normal'){for(const user of (await noticeTargetUsers(row.company_id,row))){if(Number(user.id)===Number(row.updated_by||row.created_by||0))continue;(await createNotification({companyId:row.company_id,userId:user.id,type:'manager_notice',titleEn:row.title_en||row.title,titleJa:row.title_ja||row.title,bodyEn:row.body_en||row.body,bodyJa:row.body_ja||row.body,relatedType:'notice',relatedId:Number(row.id),actorUserId:row.updated_by||row.created_by||null,eventKey:`notice:${row.id}:v${row.version}:u${user.id}`,priority}));}}
  (await db.prepare('UPDATE notices SET notified_version=? WHERE id=?').run(Number(row.version||1),row.id));return true;
}
async function dispatchDueNoticeNotifications(companyId){const rows=(await db.prepare(`SELECT * FROM notices WHERE company_id=? AND is_active=1 AND notified_version<version AND datetime(publish_at)<=datetime('now') AND (expires_at IS NULL OR datetime(expires_at)>datetime('now'))`).all(companyId));for(const row of rows)(await dispatchNoticeNotification(row));}
async function noticeReadIds(companyId,userId){return new Set((await db.prepare('SELECT notice_id FROM notice_read_receipts WHERE company_id=? AND user_id=?').all(companyId,userId)).map(r=>Number(r.notice_id)));}
async function noticeVisibleToSession(row,session){if(!row||row.company_id!==session.company_id||noticeState(row)!=='published')return false;if(row.audience==='all')return true;if(row.audience==='guides')return session.role==='guide'||session.role==='training_guide'||session.role==='leader';if(row.audience==='managers')return session.role==='manager';return Boolean((await db.prepare('SELECT 1 FROM notice_recipients WHERE notice_id=? AND user_id=?').get(row.id,session.id)));}
async function parseNoticePayload(body,existing=null,companyId=null){
  const audience=String(body.audience??existing?.audience??'all'),priority=String(body.priority??existing?.priority??'normal');if(!NOTICE_AUDIENCES.has(audience)||!NOTICE_PRIORITIES.has(priority))throw new Error('invalid_notice');
  const titleEn=String(body.titleEn??existing?.title_en??existing?.title??'').trim().slice(0,300),titleJa=String(body.titleJa??existing?.title_ja??existing?.title??'').trim().slice(0,300),bodyEn=String(body.bodyEn??existing?.body_en??existing?.body??'').trim().slice(0,12000),bodyJa=String(body.bodyJa??existing?.body_ja??existing?.body??'').trim().slice(0,12000);if(!(titleEn||titleJa)||!(bodyEn||bodyJa))throw new Error('notice_content_required');
  const publishAt=body.publishAt===undefined?(existing?.publish_at||new Date().toISOString()):normalizeNoticeDateTime(body.publishAt,{defaultNow:true});const expiresAt=body.expiresAt===undefined?(existing?.expires_at||null):normalizeNoticeDateTime(body.expiresAt);if(expiresAt&&Date.parse(expiresAt)<=Date.parse(publishAt))throw new Error('invalid_expiration');const isActive=body.isActive===undefined?(existing?Boolean(existing.is_active):true):Boolean(body.isActive);const recipientIds=(await normalizeNoticeRecipientIds(companyId,audience,body.recipientUserIds??(existing&&audience==='specific'?(await noticeRecipientsForRow(existing)).map(x=>x.id):[])));
  return {audience,priority,titleEn:titleEn||titleJa,titleJa:titleJa||titleEn,bodyEn:bodyEn||bodyJa,bodyJa:bodyJa||bodyEn,publishAt,expiresAt,isActive,recipientIds};
}
function sendFile(res,file){ try{html(res,200,readFileSync(join(__dirname,file),'utf8'));}catch{html(res,404,'Not found');} }

async function databaseStatus(companyId) {
  const version=(await db.prepare('SELECT COALESCE(MAX(version),0) version FROM schema_migrations').get()).version;
  const tables=['users','staff_profiles','guide_levels','schedule_periods','shifts','shift_requests','tours','tour_assignments','tasks','notices','notice_recipients','training_progress','training_tests','training_hour_adjustments','guide_level_history','transportation_claims','files','user_preferences','company_settings','notifications','audit_log','bokun_product_map','bokun_bookings','bokun_sync_runs','line_recipient_links','line_deliveries'];
  const counts={};
  for(const table of tables){const columns=await tableColumns(table);counts[table]=Number((await db.prepare(columns.has('company_id')?`SELECT COUNT(*) count FROM ${table} WHERE company_id=?`:`SELECT COUNT(*) count FROM ${table}`).get(...(columns.has('company_id')?[companyId]:[]))).count);}
  const unvalidated=(await db.prepare("SELECT COUNT(*) count FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='guidepay' AND c.contype IN ('f','c') AND NOT c.convalidated").get()).count;
  return {schemaVersion:Number(version),databaseFile:'Supabase Postgres',journalMode:'postgres',foreignKeys:Number(unvalidated)===0,integrity:Number(unvalidated)===0?'constraints_validated':'constraints_unvalidated',counts};
}

async function getBokunMapping(companyId, productId) {
  return (await db.prepare('SELECT * FROM bokun_product_map WHERE company_id=? AND bokun_product_id=?').get(companyId, productId)) || null;
}
function serializeBokunMapping(row) {
  if (!row) return null;
  return { productId: row.bokun_product_id, tourType: row.tour_type, titleTemplate: row.title_template,
    meetingPoint: row.meeting_point || null, isActive: Boolean(row.is_active),
    createdAt: row.created_at, updatedAt: row.updated_at };
}
function serializeBokunBookingRow(row) {
  let safe = {};
  try { safe = JSON.parse(row.safe_payload_json || '{}') || {}; } catch {}
  const guestCount = Number(safe.guestCount);
  return {
    bookingId: String(row.booking_id), itemId: String(row.item_id || ''), productId: row.product_id || '',
    bookingStatus: row.booking_status, syncStatus: row.sync_status, lastAction: row.last_action,
    errorCode: row.error_code || null, attempts: Number(row.attempts),
    tourId: row.tour_id === null ? null : Number(row.tour_id),
    tourDate: typeof safe.date === 'string' ? safe.date : null,
    startTime: typeof safe.startTime === 'string' ? safe.startTime : null,
    endTime: typeof safe.endTime === 'string' ? safe.endTime : null,
    guestCount: Number.isSafeInteger(guestCount) ? guestCount : null,
    firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at, syncedAt: row.synced_at
  };
}
function serializeBokunRun(row) {
  if (!row) return null;
  return { id:Number(row.id), transport:row.transport, result:row.result, triggerKind:row.trigger_kind,
    received:Number(row.received), created:Number(row.created_count), updated:Number(row.updated_count),
    cancelled:Number(row.cancelled_count), duplicates:Number(row.duplicate_count), errors:Number(row.error_count),
    detail:row.detail || null, startedAt:row.started_at, finishedAt:row.finished_at };
}
async function bokunStatusPayload(companyId) {
  const publicConfig = bokunPublicConfig(BOKUN_CONFIG);
  const lastRun = serializeBokunRun((await db.prepare('SELECT * FROM bokun_sync_runs WHERE company_id=? ORDER BY id DESC LIMIT 1').get(companyId)));
  const totals = {
    trackedBookings: Number((await db.prepare('SELECT COUNT(*) count FROM bokun_bookings WHERE company_id=?').get(companyId)).count),
    syncedBookings: Number((await db.prepare("SELECT COUNT(*) count FROM bokun_bookings WHERE company_id=? AND sync_status='synced'").get(companyId)).count),
    erroringBookings: Number((await db.prepare("SELECT COUNT(*) count FROM bokun_bookings WHERE company_id=? AND sync_status='error'").get(companyId)).count),
    toursImported: Number((await db.prepare("SELECT COUNT(*) count FROM tours WHERE company_id=? AND source='bokun'").get(companyId)).count),
    activeMappings: Number((await db.prepare('SELECT COUNT(*) count FROM bokun_product_map WHERE company_id=? AND is_active=1').get(companyId)).count)
  };
  const mappings = (await db.prepare('SELECT * FROM bokun_product_map WHERE company_id=? ORDER BY bokun_product_id').all(companyId)).map(serializeBokunMapping);
  return { ...publicConfig, lastRun, totals, mappings };
}
function normalizeBokunMappingBody(body) {
  if (!body || typeof body !== 'object') throw new Error('invalid_bokun_mapping');
  const tourType = String(body.tourType ?? '');
  const titleTemplate = String(body.titleTemplate ?? '').trim();
  const meetingPointRaw = body.meetingPoint === undefined ? null : body.meetingPoint;
  const meetingPoint = meetingPointRaw === null ? null : String(meetingPointRaw).trim().slice(0, 500);
  const isActive = body.isActive === undefined ? true : Boolean(body.isActive);
  if (!TOUR_TYPES.has(tourType) || !titleTemplate || titleTemplate.length > 300) throw new Error('invalid_bokun_mapping');
  return { tourType, titleTemplate, meetingPoint: meetingPoint === '' ? null : meetingPoint, isActive };
}


function validIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value||'')) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}
function validCalendarDate(value) {
  if(!validIsoDate(value))return false;const [year,month,day]=String(value).split('-').map(Number),date=new Date(Date.UTC(year,month-1,day));
  return date.getUTCFullYear()===year&&date.getUTCMonth()===month-1&&date.getUTCDate()===day;
}
function validTime(value) { return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(value||'')); }
function timeMinutes(value) { const [h,m]=String(value).split(':').map(Number); return h*60+m; }
function scheduleMonth(date) { return String(date).slice(0,7); }
function businessNowMillis() {
  const override=String(process.env.GUIDEPAY_TODAY||'');
  return /^\d{4}-\d{2}-\d{2}$/.test(override)?Date.parse(`${override}T00:00:00+09:00`):Date.now();
}
async function autoPublishSchedulePeriod(row) {
  if(!row)return row;
  if(row.status==='draft' && row.release_at && Date.parse(row.release_at)<=businessNowMillis()) {return await db.savepoint(async()=>{
    const before=serializeSchedulePeriod?(await serializeSchedulePeriod(row)):row;
    const result=(await db.prepare(`UPDATE schedule_periods SET status='published',published_at=COALESCE(published_at,release_at,CURRENT_TIMESTAMP),version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='draft'`).run(row.id));
    const afterRow=(await db.prepare('SELECT * FROM schedule_periods WHERE id=?').get(row.id));
    if(result.changes){(await writeAudit(row.company_id,null,'schedule.auto_publish','schedule_period',row.id,before,afterRow));(await notifySchedulePublished(row.company_id,afterRow,null));}
    return afterRow;
  });}
  return row;
}
async function ensureSchedulePeriod(companyId, workDate) {
  const month=scheduleMonth(workDate);
  let row=(await db.prepare('SELECT * FROM schedule_periods WHERE company_id=? AND month=?').get(companyId,month));
  if(row)return (await autoPublishSchedulePeriod(row));
  const [y,m]=month.split('-').map(Number), prev=new Date(Date.UTC(y,m-2,1));
  const py=prev.getUTCFullYear(), pm=String(prev.getUTCMonth()+1).padStart(2,'0');
  const open=`${py}-${pm}-15T00:00:00+09:00`, close=`${py}-${pm}-20T23:59:59+09:00`, release=`${py}-${pm}-25T00:00:00+09:00`;
  const alreadyReleased=Date.parse(release)<=businessNowMillis();
  const r=(await db.prepare(`INSERT INTO schedule_periods(company_id,month,status,request_open_at,request_close_at,release_at,published_at)
    VALUES(?,?,?,?,?,?,?)`).run(companyId,month,alreadyReleased?'published':'draft',open,close,release,alreadyReleased?release:null));
  return (await db.prepare('SELECT * FROM schedule_periods WHERE id=?').get(Number(r.lastInsertRowid)));
}
async function getSchedulePeriod(companyId, month) {
  if(!/^\d{4}-\d{2}$/.test(String(month||'')))return null;
  return (await autoPublishSchedulePeriod((await ensureSchedulePeriod(companyId,`${month}-01`))));
}
async function schedulePeriodCounts(periodId) {
  return {
    shifts:Number((await db.prepare(`SELECT COUNT(*) count FROM shifts WHERE schedule_period_id=? AND status='scheduled'`).get(periodId)).count),
    tours:Number((await db.prepare(`SELECT COUNT(*) count FROM tours WHERE schedule_period_id=? AND status<>'cancelled'`).get(periodId)).count),
    assignments:Number((await db.prepare(`SELECT COUNT(*) count FROM tour_assignments ta JOIN tours tr ON tr.id=ta.tour_id WHERE tr.schedule_period_id=? AND tr.status<>'cancelled'`).get(periodId)).count)
  };
}
async function serializeSchedulePeriod(row) {
  if(!row)return null;
  const publisher=row.published_by?(await db.prepare('SELECT display_name FROM users WHERE id=?').get(row.published_by)):null;
  const changer=row.last_post_publish_change_by?(await db.prepare('SELECT display_name FROM users WHERE id=?').get(row.last_post_publish_change_by)):null;
  return {
    id:Number(row.id),month:row.month,status:row.status,version:Number(row.version||1),
    requestOpenAt:row.request_open_at,requestCloseAt:row.request_close_at,releaseAt:row.release_at,
    publishedAt:row.published_at||null,publishedBy:publisher?.display_name||'',
    lastPostPublishChangeAt:row.last_post_publish_change_at||null,
    lastPostPublishChangeBy:changer?.display_name||'',
    counts:(await schedulePeriodCounts(Number(row.id)))
  };
}
async function markPeriodPostPublishChange(periodId, actorId) {
  if(!periodId)return;
  const row=(await db.prepare('SELECT status FROM schedule_periods WHERE id=?').get(periodId));
  if(row?.status==='published')(await db.prepare(`UPDATE schedule_periods SET last_post_publish_change_at=CURRENT_TIMESTAMP,last_post_publish_change_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(actorId,periodId));
}

function tokyoDateString(date=new Date()) {
  if(/^\d{4}-\d{2}-\d{2}$/.test(String(process.env.GUIDEPAY_TODAY||'')))return process.env.GUIDEPAY_TODAY;
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date);
  const get=t=>parts.find(p=>p.type===t)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// Shift dates and times are local business values; actual_end_at is a UTC timestamp.
async function companyTimeZone(companyId) {
  return (await db.prepare('SELECT timezone FROM companies WHERE id=?').get(companyId))?.timezone || 'Asia/Tokyo';
}
async function businessTimeMs(companyId, workDate, time) {
  const [year,month,day]=String(workDate).split('-').map(Number);
  const [hour,minute]=String(time).split(':').map(Number);
  const wallMs=Date.UTC(year,month-1,day,hour,minute);
  const formatter=new Intl.DateTimeFormat('en-US',{timeZone:(await companyTimeZone(companyId)),timeZoneName:'shortOffset'});
  let instant=wallMs;
  for(let i=0;i<3;i++){
    const offset=formatter.formatToParts(new Date(instant)).find(p=>p.type==='timeZoneName')?.value||'GMT';
    const match=offset.match(/^GMT([+-])(\d{1,2})(?::(\d{2}))?$/);
    const minutes=match?(match[1]==='-'?-1:1)*(Number(match[2])*60+Number(match[3]||0)):0;
    const next=wallMs-minutes*60000;
    if(next===instant)break;
    instant=next;
  }
  return instant;
}
async function businessToday(companyId, date=new Date()) {
  if(process.env.GUIDEPAY_TEST_FIXTURES==='1' && /^\d{4}-\d{2}-\d{2}$/.test(String(process.env.GUIDEPAY_TODAY||'')))return process.env.GUIDEPAY_TODAY;
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:(await companyTimeZone(companyId)),year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date);
  const get=type=>parts.find(p=>p.type===type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function reviewMeetingDate(value) {
  const date=String(value||'');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('invalid_meeting_date');
  const [year,month,day]=date.split('-').map(Number);
  const leap=year%4===0&&(year%100!==0||year%400===0);
  const daysInMonth=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31];
  if(month<1||month>12||day<1||day>daysInMonth[month-1]) throw new Error('invalid_meeting_date');
  return date;
}

function reviewQuarterForDate(date=tokyoDateString()) {
  const value=String(date); if(!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('invalid_date');
  const [calendarYear,month]=value.split('-').map(Number);
  // Fiscal year starts in April: Apr-Jun Q1, Jul-Sep Q2, Oct-Dec Q3, Jan-Mar Q4.
  const fiscalYear=month<=3?calendarYear-1:calendarYear;
  const quarter=month<=3?4:month<=6?1:month<=9?2:3;
  const startMonth=quarter===1?4:quarter===2?7:quarter===3?10:1;
  const endMonth=quarter===4?3:startMonth+2;
  const endYear=quarter===4?fiscalYear+1:fiscalYear;
  const lastDay=new Date(Date.UTC(endYear,endMonth,0)).getUTCDate();
  const startYear=quarter===4?calendarYear:fiscalYear;
  return {quarterKey: String(fiscalYear)+'-Q'+String(quarter), periodStart: String(startYear)+'-'+String(startMonth).padStart(2,'0')+'-01', periodEnd: String(endYear)+'-'+String(endMonth).padStart(2,'0')+'-'+String(lastDay).padStart(2,'0')};
}
function reviewQuarterRange(quarterKey) {
  const match=/^(\d{4})-Q([1-4])$/.exec(String(quarterKey||''));
  if(!match) return null;
  const fiscalYear=Number(match[1]),quarter=Number(match[2]);
  const startMonth=quarter===1?4:quarter===2?7:quarter===3?10:1;
  const endMonth=quarter===4?3:startMonth+2;
  const endYear=quarter===4?fiscalYear+1:fiscalYear;
  const lastDay=new Date(Date.UTC(endYear,endMonth,0)).getUTCDate();
  const startYear=quarter===4?endYear:fiscalYear;
  return {quarterKey:`${fiscalYear}-Q${quarter}`,from:`${startYear}-${String(startMonth).padStart(2,'0')}-01`,to:`${endYear}-${String(endMonth).padStart(2,'0')}-${String(lastDay).padStart(2,'0')}`};
}
function reviewEvaluationPublic(row,guideView=false) { if(!row)return null; const out={id:Number(row.id),cycleId:Number(row.cycle_id),rating:row.rating===null?null:Number(row.rating),summary:row.summary,nextSteps:row.next_steps||null,submittedAt:row.submitted_at||null,version:Number(row.version||1),createdAt:row.created_at,updatedAt:row.updated_at}; if(!guideView)out.managerId=Number(row.manager_id); return out; }
function reviewSnapshotPublic(row) { if(!row)return null; return {id:Number(row.id),cycleId:Number(row.cycle_id),cutoffDate:row.cutoff_date,workingDays:Number(row.working_days),workingHours:Number(row.working_hours),reviewCount:Number(row.review_count),oneStarCount:Number(row.one_star_count),twoStarCount:Number(row.two_star_count),threeStarCount:Number(row.three_star_count),fourStarCount:Number(row.four_star_count),fiveStarCount:Number(row.five_star_count),guestDenominator:Number(row.guest_denominator),reviewNumerator:Number(row.review_numerator),collectionRate:row.collection_rate===null?null:Number(row.collection_rate),customerConversations:Number(row.customer_conversations),extensionCount:Number(row.extension_count),extensionMinutes:Number(row.extension_minutes)}; }
async function reviewCycleExtras(row,guideView=false) { const ev=(await db.prepare('SELECT * FROM review_evaluations WHERE cycle_id=?').get(row.id)); const snap=(await db.prepare('SELECT * FROM review_snapshots WHERE cycle_id=?').get(row.id)); return {evaluation:(!guideView||row.status==='completed')?reviewEvaluationPublic(ev,guideView):null,snapshot:(!guideView||row.status==='completed')?reviewSnapshotPublic(snap):null}; }
async function serializeReviewCycle(row,{guideView=false}={}) {
  if(!row)return null; const out={id:Number(row.id),companyId:Number(row.company_id),guideId:Number(row.guide_id),quarterKey:row.quarter_key,periodStart:row.period_start,periodEnd:row.period_end,status:row.status,version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at};
  if(!guideView) Object.assign(out,{managerId:Number(row.manager_id),meetingDate:row.meeting_date||null,meetingNotes:row.meeting_notes||null,meetingCompletedAt:row.meeting_completed_at||null,meetingCompletedBy:row.meeting_completed_by===null?null:Number(row.meeting_completed_by),completedAt:row.completed_at||null,completedBy:row.completed_by===null?null:Number(row.completed_by),guideReflection:row.guide_reflection||null,guideReflectionAt:row.guide_reflection_at||null});
  if(guideView) { const responsible=row.manager_id?(await db.prepare('SELECT display_name FROM users WHERE id=? AND company_id=?').get(row.manager_id,row.company_id)):null; Object.assign(out,{reflection:row.guide_reflection||null,reflectionAt:row.guide_reflection_at||null,meetingDate:row.meeting_date||null,meetingCompletedAt:row.meeting_completed_at||null,responsibleManager:responsible?.display_name||null}); }
  Object.assign(out,(await reviewCycleExtras(row,guideView))); return out;
}
function reviewCycleAuditSnapshot(row) {
  if(!row)return null;
  return {
    id:Number(row.id), companyId:Number(row.company_id), guideId:Number(row.guide_id), managerId:Number(row.manager_id),
    quarterKey:row.quarter_key, periodStart:row.period_start, periodEnd:row.period_end, status:row.status, version:Number(row.version),
    hasMeetingDate:Boolean(row.meeting_date), hasMeetingNotes:Boolean(row.meeting_notes),
    hasCompletedAt:Boolean(row.completed_at), hasCompletedBy:Boolean(row.completed_by),
    hasGuideReflection:Boolean(row.guide_reflection), hasGuideReflectionAt:Boolean(row.guide_reflection_at)
  };
}
function reviewProgressValue(value) {
  if(value===undefined)return {valid:true,value:undefined};
  if(value===null)return {valid:true,value:null};
  if(typeof value!=='number'&&typeof value!=='string')return {valid:false,value:null};
  if(typeof value==='string'&&!value.trim())return {valid:false,value:null};
  const numeric=typeof value==='number'?value:Number(value);
  return Number.isFinite(numeric)?{valid:true,value:numeric}:{valid:false,value:null};
}
async function getReviewCycle(companyId,id){return (await db.prepare('SELECT * FROM review_cycles WHERE company_id=? AND id=?').get(companyId,id));}
function timeHours(start,end){const p=v=>{const [h,m]=String(v||'').split(':').map(Number);return h*60+m;}; const d=p(end)-p(start); return d>0?d/60:0;}
function reviewRate(reviewNumerator,guestDenominator){return guestDenominator?Number(reviewNumerator||0)/Number(guestDenominator)*100:null;}
async function reviewTourRateFigures(companyId,userId,fromDate,toDate){
  const tours=(await db.prepare("SELECT tr.id,tr.guest_count,COUNT(DISTINCT ta.user_id) assignment_count FROM tours tr JOIN tour_assignments own ON own.tour_id=tr.id AND own.user_id=? JOIN tour_assignments ta ON ta.tour_id=tr.id JOIN users au ON au.id=ta.user_id AND au.company_id=tr.company_id AND au.is_active=1 WHERE tr.company_id=? AND tr.status<>'cancelled' AND tr.tour_date BETWEEN ? AND ? GROUP BY tr.id").all(userId,companyId,fromDate,toDate));
  const eligible=tours.map(t=>Number(t.id));
  const reviews=eligible.length?(await db.prepare("SELECT stars,related_tour_id FROM review_records WHERE company_id=? AND status='confirmed' AND review_date BETWEEN ? AND ? AND related_tour_id IN ("+eligible.map(()=>'?').join(',')+")").all(companyId,fromDate,toDate,...eligible)):[];
  const assignments=new Map(tours.map(t=>[Number(t.id),Math.max(1,Number(t.assignment_count||0))]));
  const buckets=[0,0,0,0,0];let reviewNumerator=0;
  for(const row of reviews){const share=1/(assignments.get(Number(row.related_tour_id))||1);reviewNumerator+=share;if(Number(row.stars)>=1&&Number(row.stars)<=5)buckets[Number(row.stars)-1]+=share;}
  const guestDenominator=tours.reduce((sum,tour)=>sum+Number(tour.guest_count||0)/Math.max(1,Number(tour.assignment_count||1)),0);
  return {reviewNumerator,guestDenominator,buckets,reviewRate:reviewRate(reviewNumerator,guestDenominator)};
}
async function computeReviewSnapshot(cycle){
  const guideActive=(await db.prepare('SELECT 1 FROM users WHERE company_id=? AND id=? AND is_active=1 AND role IN (\'guide\',\'training_guide\')').get(cycle.company_id,cycle.guide_id));
  if(!guideActive)return {cutoff_date:cycle.period_end,working_days:0,working_hours:0,review_count:0,one_star_count:0,two_star_count:0,three_star_count:0,four_star_count:0,five_star_count:0,guest_denominator:0,review_numerator:0,collection_rate:null,customer_conversations:0,extension_count:0,extension_minutes:0};
  const shifts=(await db.prepare("SELECT start_time,end_time FROM shifts WHERE company_id=? AND user_id=? AND status<>'cancelled' AND work_date BETWEEN ? AND ?").all(cycle.company_id,cycle.guide_id,cycle.period_start,cycle.period_end));
  const workingDays=new Set((await db.prepare("SELECT work_date FROM shifts WHERE company_id=? AND user_id=? AND status<>'cancelled' AND work_date BETWEEN ? AND ?").all(cycle.company_id,cycle.guide_id,cycle.period_start,cycle.period_end)).map(x=>x.work_date)).size;
  const workingHours=shifts.reduce((n,x)=>n+timeHours(x.start_time,x.end_time),0);
  const {reviewNumerator,guestDenominator,buckets,reviewRate:collectionRate}=(await reviewTourRateFigures(cycle.company_id,cycle.guide_id,cycle.period_start,cycle.period_end));
  const activity=(await db.prepare("SELECT activity_type,people_count,extension_minutes FROM guide_activity_logs WHERE company_id=? AND user_id=? AND activity_date BETWEEN ? AND ?").all(cycle.company_id,cycle.guide_id,cycle.period_start,cycle.period_end));
  const conversations=activity.filter(x=>x.activity_type==='reception').reduce((n,x)=>n+Number(x.people_count||0),0), extensions=activity.filter(x=>x.activity_type==='tour_extension');
  return {cutoff_date:cycle.period_end,working_days:workingDays,working_hours:workingHours,review_count:reviewNumerator,one_star_count:buckets[0],two_star_count:buckets[1],three_star_count:buckets[2],four_star_count:buckets[3],five_star_count:buckets[4],guest_denominator:guestDenominator,review_numerator:reviewNumerator,collection_rate:collectionRate,customer_conversations:conversations,extension_count:extensions.length,extension_minutes:extensions.reduce((n,x)=>n+Number(x.extension_minutes||0),0)};
}

const TRANSPORT_TYPES=new Set(['direct_to_tour','other_exception']);
const TRANSPORT_STATUSES=new Set(['submitted','approved','rejected','correction_requested']);
const TRANSPORT_ROUTE_MAX=300;
const TRANSPORT_REASON_MAX=2000;
const TRANSPORT_NOTE_MAX=1000;

function transportUtcDay(dateString) {
  const value=String(dateString||'');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value))throw new Error('invalid_claim_date');
  const [year,month,day]=value.split('-').map(Number),milliseconds=Date.UTC(year,month-1,day);
  if(!Number.isFinite(milliseconds)||new Date(milliseconds).toISOString().slice(0,10)!==value)throw new Error('invalid_claim_date');
  return milliseconds;
}
function transportDateDistanceFromToday(dateString) {
  return Math.trunc((transportUtcDay(dateString)-transportUtcDay(tokyoDateString()))/86400000);
}
async function transportUser(companyId,userId,{activeOnly=false}={}) {
  const where=activeOnly?' AND is_active=1':'';
  return (await db.prepare(`SELECT id,company_id,display_name,role,is_active FROM users
    WHERE company_id=? AND id=? AND role IN ('guide','training_guide')${where}`).get(companyId,userId))||null;
}
async function transportTour(companyId,userId,tourId) {
  return (await db.prepare(`SELECT t.* FROM tours t
    JOIN tour_assignments ta ON ta.tour_id=t.id
    JOIN users u ON u.id=ta.user_id
    WHERE t.company_id=? AND u.company_id=? AND ta.user_id=? AND t.id=?`).get(companyId,companyId,userId,tourId))||null;
}
async function transportClaimRow(companyId,claimId,userId=null) {
  const ownerWhere=userId===null?'':' AND tc.user_id=?',args=userId===null?[companyId,claimId]:[companyId,claimId,userId];
  return (await db.prepare(`SELECT tc.*,
      tc.staff_id owner_staff_id,owner.id owner_user_id,COALESCE(owner.display_name,staff.display_name) owner_display_name,COALESCE(owner.role,staff.role) owner_role,
      tour.id tour_join_id,tour.title tour_title,tour.tour_date tour_date,tour.start_time tour_start_time,tour.meeting_point tour_meeting_point,
      reviewer.id reviewer_user_id,reviewer.display_name reviewer_display_name,
      creator.id creator_user_id,creator.display_name creator_display_name,
      updater.id updater_user_id,updater.display_name updater_display_name,
      reopener.id reopener_user_id,reopener.display_name reopener_display_name,
      receipt.id receipt_id,receipt.original_name receipt_original_name,receipt.mime_type receipt_mime_type,
      receipt.size_bytes receipt_size_bytes,receipt.created_at receipt_created_at,
      uploader.id receipt_uploader_id,uploader.display_name receipt_uploader_name
    FROM transportation_claims tc
    LEFT JOIN users owner ON owner.id=tc.user_id
     LEFT JOIN staff_records staff ON staff.id=tc.staff_id AND staff.company_id=tc.company_id
    LEFT JOIN tours tour ON tour.id=tc.tour_id
    LEFT JOIN users reviewer ON reviewer.id=tc.reviewed_by
    LEFT JOIN users creator ON creator.id=tc.created_by
    LEFT JOIN users updater ON updater.id=tc.updated_by
    LEFT JOIN users reopener ON reopener.id=tc.reopened_by
    LEFT JOIN files receipt ON receipt.id=tc.receipt_file_id AND receipt.company_id=tc.company_id
      AND receipt.purpose='transportation_receipt'
    LEFT JOIN users uploader ON uploader.id=receipt.owner_user_id
    WHERE tc.company_id=? AND tc.id=?${ownerWhere}`).get(...args))||null;
}
function transportClaimSnapshot(row) {
  if(!row)return null;
  return {
    id:Number(row.id),
    user:{staffId:row.owner_staff_id===null||row.owner_staff_id===undefined?null:Number(row.owner_staff_id),id:row.owner_user_id===null||row.owner_user_id===undefined?null:Number(row.owner_user_id),displayName:row.owner_display_name,role:row.owner_role},
    claimType:row.claim_type,
    tour:row.tour_join_id===null?null:{
      id:Number(row.tour_join_id),title:row.tour_title,tourDate:row.tour_date,
      startTime:row.tour_start_time,meetingPoint:row.tour_meeting_point||''
    },
    claimDate:row.claim_date,
    amountYen:Number(row.amount_yen),
    route:row.route||'',
    reason:row.reason,
    status:row.status,
    reviewedBy:row.reviewer_user_id===null?null:{id:Number(row.reviewer_user_id),displayName:row.reviewer_display_name},
    reviewedAt:row.reviewed_at||null,
    reviewNote:row.review_note||null,
    submittedAt:row.submitted_at||null,
    createdBy:row.creator_user_id===null?null:{id:Number(row.creator_user_id),displayName:row.creator_display_name},
    updatedBy:row.updater_user_id===null?null:{id:Number(row.updater_user_id),displayName:row.updater_display_name},
    reopenedBy:row.reopener_user_id===null?null:{id:Number(row.reopener_user_id),displayName:row.reopener_display_name},
    reopenedAt:row.reopened_at||null,
    reopenReason:row.reopen_reason||null,
    managerOverrideReason:row.manager_override_reason||null,
    // storage_key is deliberately absent: it is never serialized to any client.
    receipt:row.receipt_id===null||row.receipt_id===undefined?null:{
      id:Number(row.receipt_id),
      originalName:row.receipt_original_name,
      mimeType:row.receipt_mime_type,
      sizeBytes:Number(row.receipt_size_bytes),
      uploadedAt:row.receipt_created_at,
      uploadedBy:row.receipt_uploader_id===null||row.receipt_uploader_id===undefined
        ? null
        : {id:Number(row.receipt_uploader_id),displayName:row.receipt_uploader_name}
    },
    version:Number(row.version),
    createdAt:row.created_at,
    updatedAt:row.updated_at
  };
}
// receipt is omitted entirely unless a caller supplies it, so Part 12's audit payloads keep
// their exact existing shape. It never carries original_name or storage_key.
function receiptAuditValue(file) {
  if(!file)return null;
  return {fileId:Number(file.id),mimeType:file.mime_type,sizeBytes:Number(file.size_bytes)};
}
function transportAuditSnapshot(claim,{changedFields=[],reasonFlags={},receipt}={}) {
  const snapshot={
    id:claim.id,
    userId:claim.user.id,
    claimType:claim.claimType,
    tourId:claim.tour?.id??null,
    claimDate:claim.claimDate,
    amountYen:claim.amountYen,
    status:claim.status,
    reviewedById:claim.reviewedBy?.id??null,
    createdById:claim.createdBy?.id??null,
    updatedById:claim.updatedBy?.id??null,
    reopenedById:claim.reopenedBy?.id??null,
    version:claim.version,
    changedFields:[...new Set(changedFields)].sort(),
    reasonFlags:Object.fromEntries(Object.entries(reasonFlags).map(([key,value])=>[key,Boolean(value)]))
  };
  if(receipt!==undefined)snapshot.receipt=receipt;
  return snapshot;
}
function transportAuditChangedFields(before,after) {
  const values=claim=>({
    userId:claim.user.id,
    claimType:claim.claimType,
    tourId:claim.tour?.id??null,
    claimDate:claim.claimDate,
    amountYen:claim.amountYen,
    route:claim.route,
    reason:claim.reason,
    status:claim.status
  });
  const afterValues=values(after);
  if(!before)return Object.keys(afterValues).sort();
  const beforeValues=values(before);
  return Object.keys(afterValues).filter(key=>beforeValues[key]!==afterValues[key]).sort();
}
function transportAuditReasonFlags(claim) {
  return {
    claimReasonSupplied:Boolean(claim.reason),
    reviewNoteSupplied:Boolean(claim.reviewNote),
    reopenReasonSupplied:Boolean(claim.reopenReason),
    managerOverrideReasonSupplied:Boolean(claim.managerOverrideReason)
  };
}
function transportNotificationSummary(claim,language) {
  const japanese=language==='ja';
  const category=japanese
    ? (claim.claimType==='direct_to_tour'?'ツアー直行':'その他の例外')
    : (claim.claimType==='direct_to_tour'?'Direct to tour':'Other exception');
  const statuses=japanese
    ? {submitted:'提出済み',approved:'承認済み',rejected:'却下',correction_requested:'修正依頼'}
    : {submitted:'Submitted',approved:'Approved',rejected:'Rejected',correction_requested:'Correction requested'};
  return `${claim.claimDate} · ¥${claim.amountYen} · ${category} · ${statuses[claim.status]||claim.status}${claim.tour?.title?` · ${claim.tour.title}`:''}`;
}
async function notifyTransportManagers(companyId,actorUserId,claim,action) {
  const titles={
    create:['Transportation claim submitted','交通費申請が提出されました'],
    update:['Transportation claim updated','交通費申請が更新されました'],
    resubmit:['Transportation claim resubmitted','交通費申請が再提出されました']
  };
  const [titleEn,titleJa]=titles[action]||titles.update;
  (await notifyManagers(
    companyId,actorUserId,'transportation_claim',titleEn,transportNotificationSummary(claim,'en'),
    titleJa,transportNotificationSummary(claim,'ja'),'transportation_claim',claim.id,
    `transport-claim:${claim.id}:${action}:v${claim.version}`
  ));
}
async function notifyTransportGuide(companyId,userId,actorUserId,claim,action) {
  const titles={
    create:['Transportation claim created','交通費申請が作成されました'],
    update:['Transportation claim updated','交通費申請が更新されました'],
    approved:['Transportation claim approved','交通費申請が承認されました'],
    rejected:['Transportation claim rejected','交通費申請が却下されました'],
    correction_requested:['Transportation claim correction requested','交通費申請の修正が依頼されました'],
    reopen:['Transportation claim reopened','交通費申請が再開されました']
  };
  const [titleEn,titleJa]=titles[action]||titles.update;
  (await createNotification({
    companyId,userId,type:'transportation_claim',titleEn,bodyEn:transportNotificationSummary(claim,'en'),
    titleJa,bodyJa:transportNotificationSummary(claim,'ja'),relatedType:'transportation_claim',relatedId:claim.id,
    actorUserId,eventKey:`transport-claim:${claim.id}:${action}:v${claim.version}:u${userId}`
  }));
}
function transportTotalString(rows,status) {
  return rows.filter(row => row.status===status).reduce((sum,row) => sum + BigInt(row.amount_yen), 0n).toString();
}
async function transportEligibleTours(companyId,userId) {
  const today=tokyoDateString(),firstDate=new Date(transportUtcDay(today));
  firstDate.setUTCDate(firstDate.getUTCDate()-89);
  const from=firstDate.toISOString().slice(0,10);
  return (await db.prepare(`SELECT t.id,t.title,t.tour_date,t.start_time,t.meeting_point
    FROM tours t
    JOIN tour_assignments ta ON ta.tour_id=t.id
    JOIN users u ON u.id=ta.user_id
    WHERE t.company_id=? AND u.company_id=? AND ta.user_id=?
      AND t.tour_date BETWEEN ? AND ?
      AND t.status<>'cancelled'
      AND NOT EXISTS(SELECT 1 FROM transportation_claims tc WHERE tc.user_id=? AND tc.tour_id=t.id)
    ORDER BY t.tour_date DESC,t.start_time DESC,t.id DESC`).all(companyId,companyId,userId,from,today,userId)).map(row=>({
      id:Number(row.id),title:row.title,tourDate:row.tour_date,startTime:row.start_time,meetingPoint:row.meeting_point||''
    }));
}
async function normalizeTransportClaimInput(body,{companyId,userId,isManager,existing=null}={}) {
  if(!(await transportUser(companyId,userId)))throw new Error('not_found');
  const claimType=String(body.claimType===undefined?(existing?.claim_type||''):body.claimType);
  if(!TRANSPORT_TYPES.has(claimType))throw new Error('invalid_claim_type');
  let tourId=null,claimDate;
  if(claimType==='direct_to_tour'){
    const rawTourId=body.tourId===undefined?existing?.tour_id:body.tourId;
    tourId=Number(rawTourId);
    if(!Number.isInteger(tourId)||tourId<1)throw new Error('not_found');
    const tour=(await transportTour(companyId,userId,tourId));
    if(!tour)throw new Error('not_found');
    claimDate=tour.tour_date;
    if(body.claimDate!==undefined&&String(body.claimDate)!==claimDate)throw new Error('invalid_claim_date');
  }else{
    if(body.tourId!==undefined&&body.tourId!==null&&body.tourId!=='')throw new Error('invalid_claim_type');
    claimDate=String(body.claimDate===undefined?(existing?.claim_date||''):body.claimDate);
  }
  const distance=transportDateDistanceFromToday(claimDate);
  if(distance>0)throw new Error('invalid_claim_date');
  const anchorUnchanged=Boolean(existing&&claimType===existing.claim_type&&(
    (claimType==='direct_to_tour'&&Number(tourId)===Number(existing.tour_id))||
    (claimType==='other_exception'&&claimDate===existing.claim_date)
  ));
  const rawAmount=body.amountYen===undefined?existing?.amount_yen:body.amountYen;
  if(typeof rawAmount!=='number'||!Number.isSafeInteger(rawAmount)||rawAmount<=0)throw new Error('invalid_amount');
  const route=String(body.route===undefined?(existing?.route||''):body.route).trim();
  if(!route||route.length>TRANSPORT_ROUTE_MAX)throw new Error('route_required');
  const reason=String(body.reason===undefined?(existing?.reason||''):body.reason).trim();
  if(!reason||reason.length>TRANSPORT_REASON_MAX)throw new Error('reason_required');
  const managerOverrideReason=isManager
    ? String(body.managerOverrideReason===undefined?(existing?.manager_override_reason||''):body.managerOverrideReason).trim()
    : (existing?.manager_override_reason||null);
  if(isManager&&managerOverrideReason.length>TRANSPORT_NOTE_MAX)throw new Error('manager_override_reason_required');
  if(distance < -89){
    if(!isManager&&!anchorUnchanged)throw new Error('claim_date_too_old');
    if(isManager&&!managerOverrideReason&&!existing?.reopen_reason)throw new Error('manager_override_reason_required');
  }
  return {claimType,tourId,claimDate,amountYen:rawAmount,route,reason,managerOverrideReason};
}
function transportConstraintError(error) {
  if(error?.code==='23505'&&error.constraint==='uq_transport_user_tour')return 'duplicate_tour_claim';
  const message=String(error?.message||error||'');
  return message.includes('uq_transport_user_tour')||message.includes('UNIQUE constraint failed: transportation_claims.user_id, transportation_claims.tour_id')
    ? 'duplicate_tour_claim'
    : null;
}

// -----------------------------------------------------------------------------
// Guide activity logging (Backend Part 14)
// -----------------------------------------------------------------------------
const ACTIVITY_TYPES=new Set(['reception','tour_extension','other']);
const ACTIVITY_REASONS=new Set(['guest_request','engagement','recommendation','operational_delay','other']);
const ACTIVITY_CATEGORIES=new Set(['new_guide_support','content','guest_support','training','achievement','problem_solved','initiative','other']);
const ACTIVITY_BACKDATE_DAYS=89;
const ACTIVITY_NOTE_MAX=1000;
const ACTIVITY_PEOPLE_MAX=200;
const ACTIVITY_EXTENSION_MAX_MINUTES=480;

// --- Audit and notification (Part 14 Task 4) --------------------------------
// The payload is an ALLOWLIST, never a spread-then-delete: a column added later must
// not start leaking on its own. `note` is free text a guide wrote and only ever
// reaches an audit row as the boolean noteSupplied.
function activityAuditPayload(row){
  if(!row)return null;
  return {
    id:Number(row.id),userId:Number(row.user_id),
    activityType:row.activity_type,activityDate:row.activity_date,
    peopleCount:row.people_count===null?null:Number(row.people_count),
    relatedTourId:row.related_tour_id===null?null:Number(row.related_tour_id),
    extensionMinutes:row.extension_minutes===null?null:Number(row.extension_minutes),
    reason:row.reason||null,category:row.category||null,
    version:Number(row.version),
    noteSupplied:Boolean(row.note&&String(row.note).trim())
  };
}
function activityChangedFields(before,after){
  if(!before||!after)return [];
  return Object.keys(after).filter(key=>key!=='version'&&JSON.stringify(before[key])!==JSON.stringify(after[key]));
}
const ACTIVITY_TYPE_LABELS={reception:['reception','受付対応'],tour_extension:['tour extension','ツアー延長'],other:['other activity','その他の活動']};
// A Manager correcting or deleting an entry tells the owning guide. A guide changing
// their own entry notifies nobody, matching the Part 13 receipt rule.
async function notifyActivityCorrection({companyId,ownerUserId,actorUserId,row,action}){
  if(Number(ownerUserId)===Number(actorUserId))return false;
  const [label,labelJa]=ACTIVITY_TYPE_LABELS[row.activity_type]||ACTIVITY_TYPE_LABELS.other;
  const removed=action==='delete';
  (await createNotification({
    companyId,userId:Number(ownerUserId),type:'guide_activity',priority:'normal',
    titleEn:removed?'Activity entry removed':'Activity entry corrected',
    bodyEn:`A manager ${removed?'removed':'corrected'} your ${label} entry dated ${row.activity_date}.`,
    titleJa:removed?'活動記録が削除されました':'活動記録が修正されました',
    bodyJa:`${row.activity_date}の${labelJa}の記録が管理者により${removed?'削除':'修正'}されました。`,
    relatedType:'guide_activity',relatedId:Number(row.id),actorUserId,
    eventKey:`guide-activity:${row.id}:${action}:${row.version}`
  }));
  return true;
}

// --- Summary aggregation (Part 14 Task 3) -----------------------------------
// The exact figures are the integer minute counts and entry counts. The decimal
// strings are the readable form, produced by integer arithmetic so no binary
// float artifact can reach a figure a review meeting reads aloud.
function centsToDecimalString(cents){
  const sign=cents<0?'-':'',abs=Math.abs(cents);
  return `${sign}${Math.trunc(abs/100)}.${String(abs%100).padStart(2,'0')}`;
}
function exactHoursString(minutes){return centsToDecimalString(Math.round(Number(minutes||0)*100/60));}
function hourFigure(minutes){const m=Number(minutes||0);return {minutes:m,hours:exactHoursString(m)};}
function exactAverageString(total,count){return count?centsToDecimalString(Math.round(Number(total)*100/Number(count))):'0.00';}

function activitySummaryMonth(raw){
  const value=String(raw||'').trim()||tokyoDateString().slice(0,7);
  return /^\d{4}-(?:0[1-9]|1[0-2])$/.test(value)?value:null;
}
function monthMinus(month,count){
  const [y,m]=month.split('-').map(Number);
  const zero=y*12+(m-1)-count;
  return `${String(Math.floor(zero/12)).padStart(4,'0')}-${String(zero%12+1).padStart(2,'0')}`;
}

async function activityDerivedFigures(companyId,userId,fromMonth,toMonth){
  const shiftRows=(await db.prepare(`SELECT work_date,start_time,end_time,location_mode FROM shifts
    WHERE company_id=? AND user_id=? AND status<>'cancelled'
      AND substr(work_date,1,7)>=? AND substr(work_date,1,7)<=?`).all(companyId,userId,fromMonth,toMonth));
  const workDays=new Set();
  let scheduled=0,store=0,direct=0;
  for(const row of shiftRows){
    const minutes=timeMinutes(row.end_time)-timeMinutes(row.start_time);
    if(minutes<=0)continue;
    workDays.add(row.work_date);
    scheduled+=minutes;
    if(row.location_mode==='store')store+=minutes;
    else if(row.location_mode==='direct')direct+=minutes;
  }
  const tourRow=(await db.prepare(`SELECT COUNT(DISTINCT t.id) tours,COALESCE(SUM(t.guest_count),0) guests FROM tours t
    JOIN tour_assignments ta ON ta.tour_id=t.id
    WHERE t.company_id=? AND ta.user_id=? AND t.status<>'cancelled'
      AND substr(t.tour_date,1,7)>=? AND substr(t.tour_date,1,7)<=?`).get(companyId,userId,fromMonth,toMonth));
  const trainingRows=(await db.prepare(`SELECT start_time,end_time FROM tasks
    WHERE user_id=? AND task_type='training' AND status<>'cancelled'
      AND substr(task_date,1,7)>=? AND substr(task_date,1,7)<=?`).all(userId,fromMonth,toMonth));
  let training=0;
  for(const row of trainingRows){
    const minutes=timeMinutes(row.end_time)-timeMinutes(row.start_time);
    if(minutes>0)training+=minutes;
  }
  return {
    workDays:workDays.size,
    scheduledHours:hourFigure(scheduled),storeHours:hourFigure(store),directHours:hourFigure(direct),
    tours:Number(tourRow?.tours||0),guests:Number(tourRow?.guests||0),
    trainingHours:hourFigure(training)
  };
}

async function activityLoggedFigures(companyId,userId,fromMonth,toMonth){
  const rows=(await db.prepare(`SELECT activity_type,people_count,extension_minutes,category FROM guide_activity_logs
    WHERE company_id=? AND user_id=?
      AND substr(activity_date,1,7)>=? AND substr(activity_date,1,7)<=?`).all(companyId,userId,fromMonth,toMonth));
  let receptionEntries=0,receptionPeople=0,extensionEntries=0,extensionMinutes=0,otherEntries=0;
  const byCategory={};
  for(const row of rows){
    if(row.activity_type==='reception'){receptionEntries++;receptionPeople+=Number(row.people_count||0);}
    else if(row.activity_type==='tour_extension'){extensionEntries++;extensionMinutes+=Number(row.extension_minutes||0);}
    else{otherEntries++;const key=row.category||'other';byCategory[key]=(byCategory[key]||0)+1;}
  }
  return {
    reception:{entries:receptionEntries,people:receptionPeople},
    tourExtension:{entries:extensionEntries,totalMinutes:extensionMinutes,
      averageMinutes:exactAverageString(extensionMinutes,extensionEntries)},
    other:{entries:otherEntries,byCategory}
  };
}

async function activityReviewFigures(companyId,userId,fromMonth,toMonth){return (await reviewAggregate(companyId,userId,fromMonth,toMonth));}

async function activitySummary(companyId,userId,month){
  const from=monthMinus(month,2);
  return {
    month,
    derived:(await activityDerivedFigures(companyId,userId,month,month)),
    logged:(await activityLoggedFigures(companyId,userId,month,month)),
    reviews:(await activityReviewFigures(companyId,userId,month,month)),
    threeMonth:{
      from,to:month,
      derived:(await activityDerivedFigures(companyId,userId,from,month)),
      logged:(await activityLoggedFigures(companyId,userId,from,month)),
      reviews:(await activityReviewFigures(companyId,userId,from,month))
    }
  };
}

async function activityQuarterSummary(companyId,userId,quarterKey){
  const range=reviewQuarterRange(quarterKey);if(!range)return null;
  const fromMonth=range.from.slice(0,7),toMonth=range.to.slice(0,7);
  const months=[];let cursor=fromMonth;
  while(cursor<=toMonth){months.push((await activitySummary(companyId,userId,cursor)));cursor=monthAfter(cursor+'-01');}
  return {quarterKey:range.quarterKey,from:range.from,to:range.to,months,derived:(await activityDerivedFigures(companyId,userId,fromMonth,toMonth)),logged:(await activityLoggedFigures(companyId,userId,fromMonth,toMonth)),reviews:(await activityReviewFigures(companyId,userId,fromMonth,toMonth))};
}
async function activityComparison(companyId,userId,quarterKey){
  const range=reviewQuarterRange(quarterKey);if(!range)return null;
  const guides=(await db.prepare("SELECT id FROM users WHERE company_id=? AND is_active=1 AND role IN ('guide','training_guide','leader')").all(companyId));
  const values=(await mapAsync(guides, async row=>({id:Number(row.id),derived:(await activityDerivedFigures(companyId,row.id,range.from.slice(0,7),range.to.slice(0,7))),logged:(await activityLoggedFigures(companyId,row.id,range.from.slice(0,7),range.to.slice(0,7))),reviews:(await activityReviewFigures(companyId,row.id,range.from.slice(0,7),range.to.slice(0,7)))})));
  const metrics=[
    ['workDays',x=>x.derived.workDays],['workingHours',x=>Number(x.derived.scheduledHours.minutes||0)/60],['tours',x=>x.derived.tours],['guests',x=>x.derived.guests],['receptionPeople',x=>x.logged.reception.people],['tourExtensions',x=>x.logged.tourExtension.entries],['extensionMinutes',x=>x.logged.tourExtension.totalMinutes],['reviews',x=>x.reviews.total],['reviewRate',x=>x.reviews.reviewRate],['lowReviews',x=>x.reviews.lowRated],['highReviews',x=>x.reviews.highRated]
  ].map(([key,get])=>{const scores=values.map(get),available=scores.filter(value=>value!==null&&value!==undefined),mine=get(values.find(x=>x.id===Number(userId))||{derived:{workDays:0,scheduledHours:{minutes:0},tours:0,guests:0},logged:{reception:{people:0},tourExtension:{entries:0,totalMinutes:0}},reviews:{total:0,reviewRate:null,lowRated:0,highRated:0}});return {key,yourResult:mine,joinerAverage:available.length?exactAverageString(available.reduce((sum,value)=>sum+Number(value),0),available.length):null,topResult:available.length?Math.max(...available):null};});
  return {quarterKey:range.quarterKey,from:range.from,to:range.to,metrics};
}
async function activityRanking(companyId,month,type){
  if(type==='reviews'||type==='review_rate'){
    const guides=(await db.prepare("SELECT id,display_name FROM users WHERE company_id=? AND is_active=1 AND role IN ('guide','training_guide','leader')").all(companyId));
    const rows=(await mapAsync(guides, async row=>{const reviews=(await activityReviewFigures(companyId,row.id,month,month));return {id:Number(row.id),display_name:row.display_name,score:type==='reviews'?reviews.total:reviews.reviewRate};}))
      .sort((a,b)=>a.score===null?1:b.score===null?-1:Number(b.score)-Number(a.score)||String(a.display_name).localeCompare(String(b.display_name))||a.id-b.id);
    let previous=Symbol('first'),rank=0;
    const ranking=rows.map((row,index)=>{const score=row.score===null?null:Number(row.score);if(score===null)return {rank:null,userId:row.id,displayName:row.display_name,score:null};if(typeof previous==='symbol'||score!==previous)rank=index+1;previous=score;return {rank,userId:row.id,displayName:row.display_name,score};});
    const available=ranking.filter(row=>row.score!==null);
    return {month,type,eligibleGuideCount:ranking.length,teamAverage:available.length?exactAverageString(available.reduce((sum,row)=>sum+row.score,0),available.length):null,ranking};
  }
  const scoreSql=type==='reception'?'COALESCE(SUM(a.people_count),0)':type==='tour_extension'?'COALESCE(SUM(a.extension_minutes),0)':'COUNT(a.id)';
  const rows=(await db.prepare(`SELECT u.id,u.display_name,${scoreSql} score
    FROM users u LEFT JOIN guide_activity_logs a ON a.company_id=u.company_id AND a.user_id=u.id
      AND substr(a.activity_date,1,7)=? AND a.activity_type=?
    WHERE u.company_id=? AND u.is_active=1 AND u.role IN ('guide','training_guide')
    GROUP BY u.id,u.display_name ORDER BY score DESC,u.display_name,u.id`).all(month,type,companyId));
  let previous=null,rank=0;
  const ranking=rows.map((row,index)=>{
    const score=Number(row.score||0);
    if(previous===null||score!==previous)rank=index+1;
    previous=score;
    return {rank,userId:Number(row.id),displayName:row.display_name,score};
  });
  const total=ranking.reduce((sum,row)=>sum+row.score,0);
  return {month,type,eligibleGuideCount:ranking.length,teamAverage:exactAverageString(total,ranking.length),ranking};
}

function activityMinutesOfDay(value) {
  const match=/^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value||''));
  if(!match)return null;
  return Number(match[1])*60+Number(match[2]);
}
// Japan-time window, identical in shape to the transportation-claim rule the user already approved:
// today plus the prior 89 Tokyo dates, and never a future date.
function activityDateDistance(dateString) {
  const today=tokyoDateString();
  const target=transportUtcDay(dateString),now=transportUtcDay(today);
  return Math.round((target-now)/86400000);
}
async function activityUserRow(companyId,userId) {
  return (await db.prepare(`SELECT id,display_name,role FROM users
    WHERE id=? AND company_id=? AND role IN ('guide','training_guide')`).get(Number(userId),companyId))||null;
}
async function activityAssignedTour(companyId,userId,tourId) {
  return (await db.prepare(`SELECT t.id,t.title,t.tour_date,t.start_time,t.end_time,t.meeting_point,t.guest_count
    FROM tours t JOIN tour_assignments ta ON ta.tour_id=t.id
    WHERE t.company_id=? AND ta.user_id=? AND t.id=? AND t.status<>'cancelled'`).get(companyId,Number(userId),Number(tourId)))||null;
}
// Deliberately NOT transportEligibleTours: that helper hides a tour once it has a transportation
// claim, which is correct for claims (one per tour) and wrong here. An extension and a travel claim
// are unrelated records, and a guide who claimed transport can still have run the tour long.
async function activityEligibleTours(companyId,userId) {
  const today=tokyoDateString(),first=new Date(transportUtcDay(today));
  first.setUTCDate(first.getUTCDate()-ACTIVITY_BACKDATE_DAYS);
  const from=first.toISOString().slice(0,10);
  return (await db.prepare(`SELECT t.id,t.title,t.tour_date,t.start_time,t.end_time,t.meeting_point
    FROM tours t JOIN tour_assignments ta ON ta.tour_id=t.id
    WHERE t.company_id=? AND ta.user_id=? AND t.tour_date BETWEEN ? AND ? AND t.status<>'cancelled'
    ORDER BY t.tour_date DESC,t.start_time DESC,t.id DESC`).all(companyId,Number(userId),from,today)).map(row=>({
      id:Number(row.id),title:row.title,tourDate:row.tour_date,
      startTime:row.start_time,endTime:row.end_time,meetingPoint:row.meeting_point||''
    }));
}
// The client never supplies extension_minutes or scheduled_end_time; both are derived from the tour
// so a guide cannot inflate their own figures by editing a request.
async function normalizeActivityInput(body,{companyId,userId,existing=null,isManager=false}={}) {
  if(!(await activityUserRow(companyId,userId)))throw new Error('not_found');
  const activityType=String(body.activityType===undefined?(existing?.activity_type||''):body.activityType);
  if(!ACTIVITY_TYPES.has(activityType))throw new Error('invalid_activity_type');

  const activityDate=String(body.activityDate===undefined?(existing?.activity_date||''):body.activityDate);
  let distance;
  try{distance=activityDateDistance(activityDate);}catch{throw new Error('invalid_activity_date');}
  if(distance>0)throw new Error('activity_date_in_future');
  const dateUnchanged=Boolean(existing)&&activityDate===existing.activity_date;
  if(distance< -ACTIVITY_BACKDATE_DAYS&&!isManager&&!dateUnchanged)throw new Error('activity_date_too_old');

  const rawNote=body.note===undefined?(existing?.note??''):body.note;
  const note=String(rawNote??'').trim();
  if(note.length>ACTIVITY_NOTE_MAX)throw new Error('note_too_long');

  const input={activityType,activityDate,note:note||null,
    peopleCount:null,relatedTourId:null,scheduledEndTime:null,actualEndTime:null,extensionMinutes:null,
    reason:null,category:null};

  if(activityType==='reception'){
    const peopleCount=body.peopleCount===undefined?existing?.people_count:body.peopleCount;
    const value=Number(peopleCount);
    if(!Number.isInteger(value)||value<1||value>ACTIVITY_PEOPLE_MAX)throw new Error('invalid_people_count');
    input.peopleCount=value;
    return input;
  }

  if(activityType==='tour_extension'){
    const tourId=body.relatedTourId===undefined?existing?.related_tour_id:body.relatedTourId;
    const tour=Number.isSafeInteger(Number(tourId))?(await activityAssignedTour(companyId,userId,tourId)):null;
    if(!tour)throw new Error('not_found');
    if(tour.tour_date!==activityDate)throw new Error('activity_date_mismatch');
    const scheduled=activityMinutesOfDay(tour.end_time);
    const actualRaw=body.actualEndTime===undefined?existing?.actual_end_time:body.actualEndTime;
    const actual=activityMinutesOfDay(actualRaw);
    if(scheduled===null||actual===null)throw new Error('invalid_actual_end_time');
    const minutes=actual-scheduled;
    if(minutes<=0||minutes>ACTIVITY_EXTENSION_MAX_MINUTES)throw new Error('invalid_actual_end_time');
    const reason=String(body.reason===undefined?(existing?.reason||''):body.reason);
    if(!ACTIVITY_REASONS.has(reason))throw new Error('invalid_reason');
    input.relatedTourId=Number(tour.id);
    input.scheduledEndTime=tour.end_time;
    input.actualEndTime=String(actualRaw);
    input.extensionMinutes=minutes;
    input.reason=reason;
    return input;
  }

  const category=String(body.category===undefined?(existing?.category||''):body.category);
  if(!ACTIVITY_CATEGORIES.has(category))throw new Error('invalid_category');
  if(!note)throw new Error('note_required');
  input.category=category;
  return input;
}
async function activityRow(companyId,id,userId=null) {
  const ownerWhere=userId===null?'':' AND a.user_id=?',args=userId===null?[companyId,id]:[companyId,id,userId];
  return (await db.prepare(`SELECT a.*,
      a.staff_id owner_staff_id,owner.id owner_user_id,COALESCE(owner.display_name,staff.display_name) owner_display_name,COALESCE(owner.role,staff.role) owner_role,
      tour.id tour_join_id,tour.title tour_title,tour.tour_date tour_date,tour.start_time tour_start_time,
      corrector.id corrector_user_id,corrector.display_name corrector_display_name
    FROM guide_activity_logs a
    LEFT JOIN users owner ON owner.id=a.user_id
     LEFT JOIN staff_records staff ON staff.id=a.staff_id AND staff.company_id=a.company_id
    LEFT JOIN tours tour ON tour.id=a.related_tour_id
    LEFT JOIN users corrector ON corrector.id=a.corrected_by
    WHERE a.company_id=? AND a.id=?${ownerWhere}`).get(...args))||null;
}
function activitySnapshot(row) {
  if(!row)return null;
  return {
    id:Number(row.id),
    user:{staffId:row.owner_staff_id===null||row.owner_staff_id===undefined?null:Number(row.owner_staff_id),id:row.owner_user_id===null||row.owner_user_id===undefined?null:Number(row.owner_user_id),displayName:row.owner_display_name,role:row.owner_role},
    activityType:row.activity_type,
    activityDate:row.activity_date,
    peopleCount:row.people_count===null||row.people_count===undefined?null:Number(row.people_count),
    tour:row.tour_join_id===null||row.tour_join_id===undefined?null:{
      id:Number(row.tour_join_id),title:row.tour_title,tourDate:row.tour_date,startTime:row.tour_start_time
    },
    scheduledEndTime:row.scheduled_end_time||null,
    actualEndTime:row.actual_end_time||null,
    extensionMinutes:row.extension_minutes===null||row.extension_minutes===undefined?null:Number(row.extension_minutes),
    reason:row.reason||null,
    category:row.category||null,
    note:row.note||null,
    correctedBy:row.corrector_user_id===null||row.corrector_user_id===undefined
      ? null
      : {id:Number(row.corrector_user_id),displayName:row.corrector_display_name},
    correctedAt:row.corrected_at||null,
    version:Number(row.version),
    createdAt:row.created_at,
    updatedAt:row.updated_at
  };
}
function activityErrorStatus(code) {
  return code==='not_found'?404:400;
}

// -----------------------------------------------------------------------------
// Review records (Backend Part 15)
// -----------------------------------------------------------------------------
const REVIEW_PLATFORMS=new Set(['google_maps','getyourguide','tripadvisor','viator','other']);
const REVIEW_BACKDATE_DAYS=89;
const REVIEW_URL_MAX=500;
const REVIEW_LABEL_MAX=100;

// Same Japan-time window as the transportation claim and activity rules already in use.
function reviewDateDistance(dateString) {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(String(dateString||'')))throw new Error('invalid_review_date');
  const target=transportUtcDay(dateString),now=transportUtcDay(tokyoDateString());
  if(!Number.isFinite(target))throw new Error('invalid_review_date');
  return Math.round((target-now)/86400000);
}
async function reviewAssignedTour(companyId,userId,tourId) {
  return (await db.prepare(`SELECT t.id,t.title,t.tour_date FROM tours t
    JOIN tour_assignments ta ON ta.tour_id=t.id
    WHERE t.company_id=? AND ta.user_id=? AND t.id=? AND t.status<>'cancelled'`)
    .get(companyId,Number(userId),Number(tourId)))||null;
}
// The tours a guide may attach a review to: their own assignments inside the same window the
// review date itself must fall in.
async function reviewEligibleTours(companyId,userId) {
  const today=tokyoDateString(),first=new Date(transportUtcDay(today));
  first.setUTCDate(first.getUTCDate()-REVIEW_BACKDATE_DAYS);
  return (await db.prepare(`SELECT t.id,t.title,t.tour_date FROM tours t
    JOIN tour_assignments ta ON ta.tour_id=t.id
    WHERE t.company_id=? AND ta.user_id=? AND t.tour_date BETWEEN ? AND ? AND t.status<>'cancelled'
    ORDER BY t.tour_date DESC,t.id DESC`)
    .all(companyId,Number(userId),first.toISOString().slice(0,10),today))
    .map(row=>({id:Number(row.id),title:row.title,tourDate:row.tour_date}));
}
async function reviewCompanyTour(companyId,tourId) {
  return (await db.prepare(`SELECT t.id,t.title,t.tour_date FROM tours t
    WHERE t.company_id=? AND t.id=? AND t.status<>'cancelled'`).get(companyId,Number(tourId)))||null;
}
// A guide may never write manager_note, and the attempt is rejected rather than dropped: silently
// ignoring it would let a guide believe they had left an internal note.
async function normalizeReviewInput(body,{companyId,userId,existing=null,isManager=false}={}) {
  const platform=body.platform===undefined?(existing?.platform||''):body.platform;
  if(!REVIEW_PLATFORMS.has(platform))throw new Error('invalid_platform');

  const rawStars=body.stars===undefined?existing?.stars:body.stars;
  const stars=Number(rawStars);
  if(!Number.isInteger(stars)||stars<1||stars>5)throw new Error('invalid_stars');

  const reviewDate=String(body.reviewDate===undefined?(existing?.review_date||''):body.reviewDate);
  const distance=reviewDateDistance(reviewDate);
  if(distance>0)throw new Error('review_date_in_future');
  const dateUnchanged=Boolean(existing)&&reviewDate===existing.review_date;
  if(distance< -REVIEW_BACKDATE_DAYS&&!isManager&&!dateUnchanged)throw new Error('review_date_too_old');

  const rawTourId=body.relatedTourId===undefined?existing?.related_tour_id:body.relatedTourId;
  let relatedTourId=null;
  if(rawTourId!==undefined&&rawTourId!==null&&rawTourId!==''){
    if(!Number.isSafeInteger(Number(rawTourId)))throw new Error('not_found');
    const tour=isManager?(await reviewCompanyTour(companyId,rawTourId)):(await reviewAssignedTour(companyId,userId,rawTourId));
    if(!tour)throw new Error('not_found');
    relatedTourId=Number(tour.id);
  }

  const rawUrl=body.reviewUrl===undefined?(existing?.review_url??null):body.reviewUrl;
  let reviewUrl=String(rawUrl??'').trim()||null;
  if(reviewUrl!==null){
    if(reviewUrl.length>REVIEW_URL_MAX)throw new Error('invalid_review_url');
    let parsed;
    try{parsed=new URL(reviewUrl);}catch{throw new Error('invalid_review_url');}
    if(parsed.protocol!=='http:'&&parsed.protocol!=='https:')throw new Error('invalid_review_url');
  }

  const rawLabel=body.reviewerLabel===undefined?(existing?.reviewer_label??null):body.reviewerLabel;
  const reviewerLabel=String(rawLabel??'').trim()||null;
  if(reviewerLabel!==null&&reviewerLabel.length>REVIEW_LABEL_MAX)throw new Error('reviewer_label_too_long');

  if(body.managerNote!==undefined&&!isManager)throw new Error('manager_note_forbidden');
  let evidenceFileId=existing?.evidence_file_id===null||existing?.evidence_file_id===undefined?null:Number(existing.evidence_file_id);
  if(body.evidenceFileId!==undefined){if(body.evidenceFileId===null||body.evidenceFileId==='')evidenceFileId=null;else{evidenceFileId=Number(body.evidenceFileId);const evidence=(await reviewEvidenceFileRow(companyId,evidenceFileId));if(!Number.isSafeInteger(evidenceFileId)||!evidence||(!isManager&&Number(evidence.owner_user_id)!==Number(userId)))throw new Error('invalid_review_evidence');}}
  if(!isManager&&!reviewUrl&&!evidenceFileId)throw new Error('review_evidence_required');

  let managerNote=existing?.manager_note??null;
  if(isManager&&body.managerNote!==undefined)managerNote=String(body.managerNote??'').trim()||null;

  return {platform,stars,reviewDate,relatedTourId,reviewUrl,reviewerLabel,managerNote,evidenceFileId};
}
async function reviewRow(companyId,id,userId=null) {
  const ownerWhere=userId===null?'':' AND r.user_id=?',args=userId===null?[companyId,id]:[companyId,id,userId];
  return (await db.prepare(`SELECT r.*,
      r.staff_id owner_staff_id,owner.id owner_user_id,COALESCE(owner.display_name,staff.display_name) owner_display_name,COALESCE(owner.role,staff.role) owner_role,
      tour.id tour_join_id,tour.title tour_title,tour.tour_date tour_date,
      confirmer.id confirmer_user_id,confirmer.display_name confirmer_display_name
    FROM review_records r
    LEFT JOIN users owner ON owner.id=r.user_id
    LEFT JOIN staff_records staff ON staff.id=r.staff_id AND staff.company_id=r.company_id
     LEFT JOIN tours tour ON tour.id=r.related_tour_id
    LEFT JOIN users confirmer ON confirmer.id=r.confirmed_by
    WHERE r.company_id=? AND r.id=?${ownerWhere}`).get(...args))||null;
}
// The guide shape omits managerNote and confirmedBy entirely rather than nulling them: a key that is
// present but empty still tells a guide the field exists, and the tests assert on key presence.
async function reviewSnapshot(row,{viewer='guide'}={}) {
  if(!row)return null;
  const snapshot={
    id:Number(row.id),
    user:row.owner_staff_id===null||row.owner_staff_id===undefined ? (row.owner_user_id===null||row.owner_user_id===undefined?null:{staffId:null,id:Number(row.owner_user_id),displayName:row.owner_display_name}) : {staffId:Number(row.owner_staff_id),id:row.owner_user_id===null||row.owner_user_id===undefined?null:Number(row.owner_user_id),displayName:row.owner_display_name},
    platform:row.platform,
    stars:Number(row.stars),
    reviewDate:row.review_date,
    tour:row.tour_join_id===null||row.tour_join_id===undefined
      ? null
      : {id:Number(row.tour_join_id),title:row.tour_title,tourDate:row.tour_date},
    evidence:(await (async ()=>{const file=(await reviewEvidenceFileRow(row.company_id,row.evidence_file_id));return file?{fileId:Number(file.id),mimeType:file.mime_type,sizeBytes:Number(file.size_bytes),url:reviewEvidenceUrl(file.id)}:null;})()),
     reviewUrl:row.review_url||null,
    reviewerLabel:row.reviewer_label||null,
    status:row.status,
    source:row.source,
    version:Number(row.version),
    createdAt:row.created_at,
    updatedAt:row.updated_at
  };
  if(viewer==='manager'){
    snapshot.managerNote=row.manager_note||null;
    snapshot.confirmedBy=row.confirmer_user_id===null||row.confirmer_user_id===undefined
      ? null
      : {id:Number(row.confirmer_user_id),displayName:row.confirmer_display_name};
    snapshot.confirmedAt=row.confirmed_at||null;
  }else if(row.source!=='guide_submitted'||Number(row.created_by)!==Number(row.user_id)){
    // Spec section 6: the URL and reviewer label reach a guide only on a row whose current
    // owner is also the original submitter. A manager-entered row, or a guide-submitted row
    // later reassigned to another guide, must omit both guest-identifying fields.
    delete snapshot.reviewUrl;
    delete snapshot.reviewerLabel;
  }
  return snapshot;
}
function reviewErrorStatus(code) {
  if(code==='not_found')return 404;
  if(code==='duplicate_review_url'||code==='review_confirmed'||code==='already_confirmed')return 409;
  return 400;
}
// A review may be attributed to any guide in the manager's own company, or to nobody.
async function reviewOwnerRow(companyId,userId) {
  return (await db.prepare(`SELECT id,display_name FROM users
    WHERE id=? AND company_id=? AND role IN ('guide','training_guide')`).get(Number(userId),companyId))||null;
}
function reviewIsDuplicateUrl(error) {
  if(error?.code==='23505'&&error.constraint==='uq_reviews_company_url')return true;
  return String(error?.message||'').includes('UNIQUE constraint failed: review_records.company_id, review_records.review_url')
    ||String(error?.message||'').includes('uq_reviews_company_url');
}
// Exact to two places by integer arithmetic: 13 stars over 3 reviews must read '4.33', and a float
// division formatted for display is exactly what Part 12 ruled out for a figure read aloud.
function reviewAverageString(sumStars,count) {
  if(!count)return null;
  const hundredths=Math.round(sumStars*100/count);
  return `${Math.floor(hundredths/100)}.${String(hundredths%100).padStart(2,'0')}`;
}
function reviewMonthShift(month,back) {
  const year=Number(month.slice(0,4)),index=Number(month.slice(5,7))-1-back;
  const shifted=new Date(Date.UTC(year,index,1));
  return shifted.toISOString().slice(0,7);
}
async function reviewAggregate(companyId,userId,fromMonth,toMonth,staffId=null) {
  const ownerWhere=staffId===null?'user_id=?':'(staff_id=? OR user_id=?)';
  const ownerArgs=staffId===null?[Number(userId)]:[Number(staffId),userId===null?null:Number(userId)];
  const rows=(await db.prepare(`SELECT stars,platform FROM review_records
    WHERE company_id=? AND ${ownerWhere} AND status='confirmed'
      AND substr(review_date,1,7) BETWEEN ? AND ?`).all(companyId,...ownerArgs,fromMonth,toMonth));
  const byStars={1:0,2:0,3:0,4:0,5:0};
  const byPlatform={google_maps:0,getyourguide:0,tripadvisor:0,viator:0,other:0};
  let sumStars=0,highRated=0,lowRated=0;
  for(const row of rows){
    const stars=Number(row.stars);
    sumStars+=stars;
    byStars[stars]+=1;
    if(Object.hasOwn(byPlatform,row.platform))byPlatform[row.platform]+=1;
    if(stars>=4)highRated+=1;
    else lowRated+=1;
  }
  const rate=(await reviewTourRateFigures(companyId,Number(userId),`${fromMonth}-01`,`${toMonth}-31`));
  return {total:rows.length,averageStars:reviewAverageString(sumStars,rows.length),byStars,byPlatform,highRated,lowRated,guestDenominator:rate.guestDenominator,reviewNumerator:rate.reviewNumerator,reviewRate:rate.reviewRate};
}
async function reviewSummary(companyId,userId,month) {
  const from=reviewMonthShift(month,2);
  const pending=(await db.prepare(`SELECT COUNT(*) pending FROM review_records
    WHERE company_id=? AND user_id=? AND status='unconfirmed' AND substr(review_date,1,7)=?`)
    .get(companyId,Number(userId),month)).pending;
  return {
    month,
    ...(await reviewAggregate(companyId,userId,month,month)),
    pendingOwn:Number(pending),
    threeMonth:{from,to:month,...(await reviewAggregate(companyId,userId,from,month))}
  };
}
async function reviewAdminSummary(companyId,month) {
  const owners=(await db.prepare(`SELECT DISTINCT r.staff_id staffId,r.user_id id,COALESCE(u.display_name,sr.display_name) displayName
    FROM review_records r LEFT JOIN users u ON u.id=r.user_id LEFT JOIN staff_records sr ON sr.id=r.staff_id AND sr.company_id=r.company_id
    WHERE r.company_id=? AND (r.staff_id IS NOT NULL OR r.user_id IS NOT NULL) AND substr(r.review_date,1,7)=?
    ORDER BY displayName`).all(companyId,month));
  const unattributed=(await db.prepare(`SELECT COUNT(*) c FROM review_records
    WHERE company_id=? AND staff_id IS NULL AND user_id IS NULL AND status='confirmed' AND substr(review_date,1,7)=?`)
    .get(companyId,month)).c;
  return {
    month,
    unattributed:Number(unattributed),
    guides:(await mapAsync(owners, async owner=>({
      user:{id:owner.id===null?null:Number(owner.id),staffId:owner.staffId===null?null:Number(owner.staffId),displayName:owner.displayName},
      ...(await reviewAggregate(companyId,owner.id,month,month,owner.staffId===null?null:Number(owner.staffId)))
    })))
  };
}
function reviewAuditPayload(row) {
  if(!row)return null;
  return {
    id:Number(row.id),
    userId:row.user_id===null||row.user_id===undefined?null:Number(row.user_id),
    platform:row.platform,
    stars:Number(row.stars),
    reviewDate:row.review_date,
    relatedTourId:row.related_tour_id===null||row.related_tour_id===undefined?null:Number(row.related_tour_id),
    status:row.status,
    source:row.source,
    version:Number(row.version),
    urlSupplied:Boolean(row.review_url),
    reviewerLabelSupplied:Boolean(row.reviewer_label),
    managerNoteSupplied:Boolean(row.manager_note)
  };
}

// -----------------------------------------------------------------------------
// Receipt storage foundation (Backend Part 13)
// -----------------------------------------------------------------------------
const RECEIPT_MAX_BYTES=5*1024*1024;
const RECEIPT_MIN_BYTES=24;
const RECEIPT_PURPOSE='transportation_receipt';
const RECEIPT_EXTENSIONS={'image/jpeg':'.jpg','image/png':'.png','image/webp':'.webp'};
const RECEIPT_FILENAME_MAX=200;
const PNG_SIGNATURE=Buffer.from([0x89,0x50,0x4E,0x47,0x0D,0x0A,0x1A,0x0A]);
const JPEG_END_OF_IMAGE=Buffer.from([0xFF,0xD9]);
const PNG_END_CHUNK=Buffer.from('IEND','latin1');

// Reads the request body as Buffer chunks only. It never builds a string and never
// reuses readJson: the moment the running total passes the limit it stops keeping
// bytes, drains the rest, and rejects.
function readBinaryBody(req,limit) {
  return new Promise((resolvePromise,rejectPromise) => {
    const chunks=[];
    let total=0,settled=false;
    const cleanup=()=>{req.removeListener('data',onData);req.removeListener('end',onEnd);req.removeListener('error',onError);};
    const fail=code=>{
      if(settled)return;
      settled=true;chunks.length=0;cleanup();
      req.on('data',()=>{});
      const error=new Error(code);error.receiptError=code;rejectPromise(error);
    };
    const onData=chunk=>{
      if(settled)return;
      const buffer=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
      total+=buffer.length;
      if(total>limit){fail('receipt_too_large');return;}
      chunks.push(buffer);
    };
    const onEnd=()=>{
      if(settled)return;
      settled=true;cleanup();resolvePromise(Buffer.concat(chunks,total));
    };
    const onError=error=>{
      if(settled)return;
      settled=true;chunks.length=0;cleanup();rejectPromise(error);
    };
    req.on('data',onData);req.on('end',onEnd);req.on('error',onError);
  });
}

function sniffImageType(buffer) {
  if(!Buffer.isBuffer(buffer))return null;
  if(buffer.length>=3&&buffer[0]===0xFF&&buffer[1]===0xD8&&buffer[2]===0xFF)return 'image/jpeg';
  if(buffer.length>=8&&buffer.subarray(0,8).equals(PNG_SIGNATURE))return 'image/png';
  if(buffer.length>=12&&buffer.subarray(0,4).toString('latin1')==='RIFF'&&buffer.subarray(8,12).toString('latin1')==='WEBP')return 'image/webp';
  return null;
}

// Truncation check: the format terminator must be present, but it need not be the final bytes.
// Real cameras append trailing data after the terminator - Samsung writes an SEF trailer after the
// JPEG EOI, including from its document-scan mode - so an exact tail match rejects genuine receipts.
function receiptStructureValid(buffer,type) {
  if(!Buffer.isBuffer(buffer)||buffer.length<RECEIPT_MIN_BYTES)return false;
  if(type==='image/jpeg')return buffer.lastIndexOf(JPEG_END_OF_IMAGE)>=4;
  if(type==='image/png')return buffer.lastIndexOf(PNG_END_CHUNK)>=8;
  if(type==='image/webp'){const declared=buffer.readUInt32LE(4);return declared>=12&&declared<=buffer.length-8;}
  return false;
}

function receiptsRoot() { return resolve(join(DATA_DIR,'receipts')); }

function receiptStoragePath(companyId,storageKey) {
  const root=receiptsRoot(),prefix=root.endsWith(sep)?root:root+sep;
  const company=Number(companyId),key=String(storageKey||'');
  if(!Number.isInteger(company)||company<1)throw new Error('receipt_path_invalid');
  if(!/^[0-9a-f]{32}\.(?:jpg|png|webp)$/.test(key))throw new Error('receipt_path_invalid');
  const target=resolve(join(root,String(company),key));
  if(!target.startsWith(prefix))throw new Error('receipt_path_invalid');
  return target;
}

function receiptStorageKey(mimeType) {
  const extension=RECEIPT_EXTENSIONS[mimeType];
  if(!extension)throw new Error('receipt_type_rejected');
  return `${randomBytes(16).toString('hex')}${extension}`;
}

async function writeReceiptFile(companyId,storageKey,bytes) {
  receiptStoragePath(companyId,storageKey); // Preserve the original generated-key/company validation.
  const key=createStorageObjectKey({companyId:Number(companyId),category:'receipts',filePath:storageKey});
  return await privateStorage.upload(key,bytes);
}

async function removeReceiptFile(companyId,storageKey) {
  receiptStoragePath(companyId,storageKey);
  const key=createStorageObjectKey({companyId:Number(companyId),category:'receipts',filePath:storageKey});
  // A confirmed absence is reconciled too. Any provider failure throws before locator metadata removal.
  const result=await privateStorage.delete(key);
  await db.prepare('DELETE FROM files WHERE company_id=? AND storage_key=? AND purpose=?').run(Number(companyId),storageKey,RECEIPT_PURPOSE);
  return result.deleted;
}

// Profile photo storage — separate root, separate purpose, separate key pattern.
const PROFILE_PHOTO_MAX_BYTES = 8 * 1024 * 1024;
const PROFILE_PHOTO_MIN_BYTES = 24;
const PROFILE_PHOTO_PURPOSE = 'profile_photo';
const PROFILE_PHOTO_EXTENSIONS = {'image/jpeg':'.jpg','image/png':'.png','image/webp':'.webp'};

function profilePhotoStorageRoot() { return resolve(join(DATA_DIR,'profile-photos')); }

function profilePhotoStoragePath(companyId,storageKey) {
  const root=profilePhotoStorageRoot(),prefix=root.endsWith(sep)?root:root+sep;
  const company=Number(companyId),key=String(storageKey||'');
  if(!Number.isInteger(company)||company<1)throw new Error('profile_photo_path_invalid');
  if(!/^[0-9a-f]{32}\.(?:jpg|png|webp)$/.test(key))throw new Error('profile_photo_path_invalid');
  const target=resolve(join(root,String(company),key));
  if(!target.startsWith(prefix))throw new Error('profile_photo_path_invalid');
  return target;
}

function profilePhotoStorageKey(mimeType) {
  const extension=PROFILE_PHOTO_EXTENSIONS[mimeType];
  if(!extension)throw new Error('profile_photo_type_rejected');
  return randomBytes(16).toString('hex')+extension;
}

async function writeProfilePhotoFile(companyId,storageKey,bytes) {
  profilePhotoStoragePath(companyId,storageKey); // Preserve the original generated-key/company validation.
  const key=createStorageObjectKey({companyId:Number(companyId),category:'profile-photos',filePath:storageKey});
  return await privateStorage.upload(key,bytes);
}

async function removeProfilePhotoFile(companyId,storageKey) {
  profilePhotoStoragePath(companyId,storageKey);
  const key=createStorageObjectKey({companyId:Number(companyId),category:'profile-photos',filePath:storageKey});
  // A confirmed absence is reconciled too. Any provider failure throws before locator metadata removal.
  const result=await privateStorage.delete(key);
  await db.prepare('DELETE FROM files WHERE company_id=? AND storage_key=? AND purpose=?').run(Number(companyId),storageKey,PROFILE_PHOTO_PURPOSE);
  return result.deleted;
}

async function profilePhotoFileRow(companyId,fileId) {
  if(fileId===null||fileId===undefined)return null;
  return (await db.prepare('SELECT * FROM files WHERE id=? AND company_id=? AND purpose=?').get(Number(fileId),companyId,PROFILE_PHOTO_PURPOSE))||null;
}

async function profilePhotoReference(userId,companyId) {
  if(userId===null||userId===undefined)return null;
  const fileId=(await db.prepare('SELECT photo_file_id FROM staff_profiles WHERE user_id=? AND company_id=?').get(Number(userId),companyId))?.photo_file_id;
  if(!fileId)return null;
  return (await profilePhotoFileRow(companyId,fileId))?`/api/profile/photos/${Number(userId)}?v=${Number(fileId)}`:null;
}

function validateProfilePhotoBytes(bytes,declaredType) {
  if(!PROFILE_PHOTO_EXTENSIONS[declaredType]||!Buffer.isBuffer(bytes)||bytes.length<PROFILE_PHOTO_MIN_BYTES||bytes.length>PROFILE_PHOTO_MAX_BYTES)return false;
  return materialSniffType(bytes)===declaredType;
}

function profilePhotoFilename(rawHeader,mimeType) {
  let value=String(rawHeader||'');
  try{value=decodeURIComponent(value);}catch{}
  value=value.replace(/[\u0000-\u001f\u007f]/g,'');
  value=value.split(/[\\/]/).pop()||'';
  value=value.replace(/^\.+/,'').trim().slice(0,200).trim();
  if(!value)value='profile'+(PROFILE_PHOTO_EXTENSIONS[mimeType]||'');
  return value;
}

// Company logo storage — manager-only, separate root and purpose.
const COMPANY_LOGO_MAX_BYTES = 8 * 1024 * 1024;
const COMPANY_LOGO_MIN_BYTES = 24;
const COMPANY_LOGO_PURPOSE = 'company_logo';
const COMPANY_LOGO_EXTENSIONS = {'image/jpeg':'.jpg','image/png':'.png','image/webp':'.webp'};

function companyLogoStorageRoot() { return resolve(join(DATA_DIR,'company-logos')); }

function companyLogoStoragePath(companyId,storageKey) {
  const root=companyLogoStorageRoot(),prefix=root.endsWith(sep)?root:root+sep;
  const company=Number(companyId),key=String(storageKey||'');
  if(!Number.isInteger(company)||company<1)throw new Error('company_logo_path_invalid');
  if(!/^[0-9a-f]{32}\.(?:jpg|png|webp)$/.test(key))throw new Error('company_logo_path_invalid');
  const target=resolve(join(root,String(company),key));
  if(!target.startsWith(prefix))throw new Error('company_logo_path_invalid');
  return target;
}

function companyLogoStorageKey(mimeType) {
  const extension=COMPANY_LOGO_EXTENSIONS[mimeType];
  if(!extension)throw new Error('company_logo_type_rejected');
  return randomBytes(16).toString('hex')+extension;
}

async function writeCompanyLogoFile(companyId,storageKey,bytes) {
  companyLogoStoragePath(companyId,storageKey); // Preserve the original generated-key/company validation.
  const key=createStorageObjectKey({companyId:Number(companyId),category:'company-logos',filePath:storageKey});
  return await privateStorage.upload(key,bytes);
}

async function removeCompanyLogoFile(companyId,storageKey) {
  companyLogoStoragePath(companyId,storageKey);
  const key=createStorageObjectKey({companyId:Number(companyId),category:'company-logos',filePath:storageKey});
  // A confirmed absence is reconciled too. Any provider failure throws before locator metadata removal.
  const result=await privateStorage.delete(key);
  await db.prepare('DELETE FROM files WHERE company_id=? AND storage_key=? AND purpose=?').run(Number(companyId),storageKey,COMPANY_LOGO_PURPOSE);
  return result.deleted;
}

async function companyLogoFileRow(companyId,fileId) {
  if(fileId===null||fileId===undefined)return null;
  return (await db.prepare('SELECT * FROM files WHERE id=? AND company_id=? AND purpose=?').get(Number(fileId),companyId,COMPANY_LOGO_PURPOSE))||null;
}

function validateCompanyLogoBytes(bytes,declaredType) {
  if(!COMPANY_LOGO_EXTENSIONS[declaredType]||!Buffer.isBuffer(bytes)||bytes.length<COMPANY_LOGO_MIN_BYTES||bytes.length>COMPANY_LOGO_MAX_BYTES)return false;
  return materialSniffType(bytes)===declaredType;
}

function companyLogoFilename(rawHeader,mimeType) {
  let value=String(rawHeader||'');
  try{value=decodeURIComponent(value);}catch{}
  value=value.replace(/[\u0000-\u001f\u007f]/g,'');
  value=value.split(/[\\/]/).pop()||'';
  value=value.replace(/^\.+/,'').trim().slice(0,200).trim();
  if(!value)value='logo'+(COMPANY_LOGO_EXTENSIONS[mimeType]||'');
  return value;
}

async function getCompanyLogoFileId(companyId) {
  const row=(await db.prepare("SELECT value FROM company_settings WHERE company_id=? AND key='company_logo_file_id'").get(companyId));
  const id=row?Number(row.value):null;
  return Number.isSafeInteger(id)&&id>0?id:null;
}
async function companyLogoSnapshot(companyId) {
  const row=(await db.prepare("SELECT value,version,updated_at FROM company_settings WHERE company_id=? AND key='company_logo_file_id'").get(companyId)),fileId=row?Number(row.value):null;
  if(!Number.isSafeInteger(fileId)||fileId<1||!(await companyLogoFileRow(companyId,fileId)))return {logoUrl:null,version:0,updatedAt:null};
  return {logoUrl:`/api/company/logo?v=${Number(row.version||1)}`,version:Number(row.version||1),updatedAt:row.updated_at};
}

async function profileSnapshot(userId,companyId) {
  const row=(await db.prepare(`SELECT u.id,u.email,u.full_name,u.display_name,u.role,u.is_active,up.language,up.text_size,sp.photo_file_id
    FROM users u LEFT JOIN user_preferences up ON up.user_id=u.id
    LEFT JOIN staff_profiles sp ON sp.user_id=u.id AND sp.company_id=u.company_id
    WHERE u.id=? AND u.company_id=?`).get(userId,companyId));
  if(!row)return null;
  return {id:Number(row.id),fullName:row.full_name||row.display_name,displayName:row.display_name,email:row.email,
    language:row.language||'ja',textSize:row.text_size||'default',role:row.role,isActive:Boolean(row.is_active),photoUrl:(await profilePhotoReference(userId,companyId))};
}

function validProfileEmail(value) {
  return value.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

async function sendStoredImage(res,file,pathFor) {
  if(!file)return json(res,404,{error:'not_found'});
  let bytes;
  try{pathFor(file.company_id,file.storage_key);const category=pathFor===profilePhotoStoragePath?'profile-photos':pathFor===companyLogoStoragePath?'company-logos':null;if(!category)throw new Error('stored_image_category_invalid');bytes=(await privateStorage.download(createStorageObjectKey({companyId:Number(file.company_id),category,filePath:file.storage_key}))).data;}catch(error){if(error?.kind==='storage'&&error.code!=='not_found')throw error;operationalLog('error','file_operation_failed',{category:'stored_image_read_failed',companyId:file.company_id});return json(res,404,{error:'not_found'});}
  securityHeaders(res);res.statusCode=200;res.setHeader('Content-Type',file.mime_type);res.setHeader('Content-Length',String(bytes.length));
  res.setHeader('Content-Disposition','inline');res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");res.setHeader('Cache-Control','private, no-store');res.end(bytes);
}

// Guide material storage is deliberately separate from receipt storage. The key is
// generated by the server and the display filename never participates in path resolution.
const MATERIAL_MAX_BYTES=20*1024*1024;
const MATERIAL_MIN_BYTES=12;
const MATERIAL_PURPOSE='guide_material';
const MATERIAL_EXTENSIONS={
  'application/pdf':'.pdf',
  'image/jpeg':'.jpg',
  'image/png':'.png',
  'image/webp':'.webp'
};
const MATERIAL_FILENAME_MAX=200;
const PDF_SIGNATURE=Buffer.from('%PDF-','latin1');
const PDF_END_MARKER=Buffer.from('%%EOF','latin1');

function materialStorageRoot() { return resolve(join(DATA_DIR,'materials')); }

function materialStoragePath(companyId,storageKey) {
  const root=materialStorageRoot(),prefix=root.endsWith(sep)?root:root+sep;
  const company=Number(companyId),key=String(storageKey||'');
  if(!Number.isInteger(company)||company<1)throw new Error('material_path_invalid');
  if(!/^[0-9a-f]{32}\.(?:pdf|jpg|png|webp)$/.test(key))throw new Error('material_path_invalid');
  const target=resolve(join(root,String(company),key));
  if(!target.startsWith(prefix))throw new Error('material_path_invalid');
  return target;
}

function materialStorageKey(mimeType) {
  const extension=MATERIAL_EXTENSIONS[mimeType];
  if(!extension)throw new Error('material_type_rejected');
  return randomBytes(16).toString('hex')+extension;
}

async function writeMaterialFile(companyId,storageKey,bytes) {
  materialStoragePath(companyId,storageKey); // Preserve the original generated-key/company validation.
  const key=createStorageObjectKey({companyId:Number(companyId),category:'materials',filePath:storageKey});
  return await privateStorage.upload(key,bytes);
}

async function removeMaterialFile(companyId,storageKey) {
  materialStoragePath(companyId,storageKey);
  const key=createStorageObjectKey({companyId:Number(companyId),category:'materials',filePath:storageKey});
  // A confirmed absence is reconciled too. Any provider failure throws before locator metadata removal.
  const result=await privateStorage.delete(key);
  await db.prepare('DELETE FROM files WHERE company_id=? AND storage_key=? AND purpose=?').run(Number(companyId),storageKey,MATERIAL_PURPOSE);
  return result.deleted;
}

function materialFilename(rawHeader,mimeType) {
  let value=String(rawHeader||'');
  try{value=decodeURIComponent(value);}catch{}
  value=value.replace(/[\u0000-\u001f\u007f]/g,'');
  value=value.split(/[\\/]/).pop()||'';
  value=value.replace(/^\.+/,'').trim().slice(0,MATERIAL_FILENAME_MAX).trim();
  if(!value)value='material'+(MATERIAL_EXTENSIONS[mimeType]||'');
  return value;
}

function materialSniffType(bytes) {
  if(!Buffer.isBuffer(bytes)||bytes.length<MATERIAL_MIN_BYTES)return null;
  if(bytes.length>=16&&bytes.subarray(0,5).equals(PDF_SIGNATURE)&&bytes.lastIndexOf(PDF_END_MARKER)>=10)return 'application/pdf';
  if(bytes.length>=24&&bytes[0]===0xFF&&bytes[1]===0xD8&&bytes[2]===0xFF&&bytes.lastIndexOf(JPEG_END_OF_IMAGE)>=4)return 'image/jpeg';
  if(bytes.length>=29&&bytes.subarray(0,8).equals(PNG_SIGNATURE)&&bytes.subarray(12,16).toString('latin1')==='IHDR'&&bytes.lastIndexOf(PNG_END_CHUNK)>=8)return 'image/png';
  if(bytes.length>=12&&bytes.subarray(0,4).toString('latin1')==='RIFF'&&bytes.subarray(8,12).toString('latin1')==='WEBP'){
    const declared=bytes.readUInt32LE(4);
    if(declared>=12&&declared<=bytes.length-8)return 'image/webp';
  }
  return null;
}

function validateMaterialBytes(bytes,declaredType) {
  if(!MATERIAL_EXTENSIONS[declaredType]||!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>MATERIAL_MAX_BYTES)return false;
  return materialSniffType(bytes)===declaredType;
}

// X-Filename is a display label only. It is decoded, stripped of every path component,
// and length-capped. It never reaches the storage path.
function receiptOriginalName(rawHeader,mimeType) {
  let value=String(rawHeader||'');
  try{value=decodeURIComponent(value);}catch{}
  value=value.replace(/[\u0000-\u001f\u007f]/g,'');
  value=value.split(/[\\/]/).pop()||'';
  value=value.replace(/^\.+/,'').trim().slice(0,RECEIPT_FILENAME_MAX).trim();
  if(!value)value=`receipt${RECEIPT_EXTENSIONS[mimeType]||''}`;
  return value;
}

const REVIEW_EVIDENCE_MAX_BYTES=5*1024*1024;
const REVIEW_EVIDENCE_MIN_BYTES=24;
const REVIEW_EVIDENCE_PURPOSE='review_evidence';
function reviewEvidenceRoot(){return resolve(join(DATA_DIR,'review-evidence'));}
function reviewEvidenceStoragePath(companyId,storageKey){const root=reviewEvidenceRoot(),prefix=root.endsWith(sep)?root:root+sep,key=String(storageKey||'');if(!Number.isInteger(Number(companyId))||Number(companyId)<1||!/^[0-9a-f]{32}\.(?:jpg|png|webp)$/.test(key))throw new Error('review_evidence_path_invalid');const target=resolve(join(root,String(companyId),key));if(!target.startsWith(prefix))throw new Error('review_evidence_path_invalid');return target;}
function reviewEvidenceStorageKey(type){const ext=RECEIPT_EXTENSIONS[type];if(!ext)throw new Error('review_evidence_type_rejected');return randomBytes(16).toString('hex')+ext;}
function reviewEvidenceFilename(raw,type){let value=String(raw||'');try{value=decodeURIComponent(value)}catch{}value=value.replace(/[\u0000-\u001f\u007f]/g,'').split(/[\\/]/).pop()||'';value=value.replace(/^\.+/,'').trim().slice(0,RECEIPT_FILENAME_MAX).trim();return value||`evidence${RECEIPT_EXTENSIONS[type]||''}`;}
async function writeReviewEvidenceFile(companyId,storageKey,bytes) {
  reviewEvidenceStoragePath(companyId,storageKey); // Preserve the original generated-key/company validation.
  const key=createStorageObjectKey({companyId:Number(companyId),category:'review-evidence',filePath:storageKey});
  return await privateStorage.upload(key,bytes);
}
async function removeReviewEvidenceFile(companyId,storageKey) {
  reviewEvidenceStoragePath(companyId,storageKey);
  const key=createStorageObjectKey({companyId:Number(companyId),category:'review-evidence',filePath:storageKey});
  // A confirmed absence is reconciled too. Any provider failure throws before locator metadata removal.
  const result=await privateStorage.delete(key);
  await db.prepare('DELETE FROM files WHERE company_id=? AND storage_key=? AND purpose=?').run(Number(companyId),storageKey,REVIEW_EVIDENCE_PURPOSE);
  return result.deleted;
}
async function reviewEvidenceFileRow(companyId,fileId){if(fileId===null||fileId===undefined)return null;return (await db.prepare('SELECT * FROM files WHERE id=? AND company_id=? AND purpose=?').get(Number(fileId),companyId,REVIEW_EVIDENCE_PURPOSE))||null;}
function reviewEvidenceUrl(fileId){return `/api/reviews/evidence/${Number(fileId)}`;}

async function receiptFileRow(companyId,fileId) {
  if(fileId===null||fileId===undefined)return null;
  return (await db.prepare(`SELECT * FROM files WHERE id=? AND company_id=? AND purpose=?`).get(Number(fileId),companyId,RECEIPT_PURPOSE))||null;
}

async function sendReviewEvidenceFile(res,companyId,fileId){const file=(await reviewEvidenceFileRow(companyId,fileId));if(!file)return json(res,404,{error:'evidence_missing'});let bytes;try{reviewEvidenceStoragePath(file.company_id,file.storage_key);bytes=(await privateStorage.download(createStorageObjectKey({companyId:Number(file.company_id),category:'review-evidence',filePath:file.storage_key}))).data;}catch(error){if(error?.kind==='storage'&&error.code!=='not_found')throw error;return json(res,404,{error:'evidence_missing'});}securityHeaders(res);res.statusCode=200;res.setHeader('Content-Type',file.mime_type);res.setHeader('Content-Length',String(bytes.length));res.setHeader('Content-Disposition','inline');res.setHeader('Cache-Control','private, no-store');res.setHeader('Content-Security-Policy',"default-src 'none'; img-src 'self'; sandbox");res.end(bytes);}

async function sendReceiptFile(res,companyId,fileId) {
  const file=(await receiptFileRow(companyId,fileId));
  if(!file)return json(res,404,{error:'receipt_missing'});
  let buffer;
  try{receiptStoragePath(file.company_id,file.storage_key);buffer=(await privateStorage.download(createStorageObjectKey({companyId:Number(file.company_id),category:'receipts',filePath:file.storage_key}))).data;}
  catch(error){if(error?.kind==='storage'&&error.code!=='not_found')throw error;return json(res,404,{error:'receipt_missing'});}
  const name=String(file.original_name||'receipt');
  const ascii=name.replace(/[^\x20-\x7e]/g,'_').replace(/["\\]/g,'_')||'receipt';
  securityHeaders(res);
  res.statusCode=200;
  res.setHeader('Content-Type',file.mime_type);
  res.setHeader('Content-Length',String(buffer.length));
  res.setHeader('Content-Disposition',`inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader('Content-Security-Policy',"default-src 'none'; img-src 'self'; sandbox");
  res.setHeader('Cache-Control','private, no-store');
  res.end(buffer);
}

// Shared by the Guide and Manager receipt routes. ownerUserId is the user the claim must belong to,
// or null for a Manager acting anywhere inside their own company. Both callers have already settled
// permission and CSRF, so no body byte has been read yet.
async function handleTransportReceipt(req,res,url,s,id,ownerUserId) {
  const existing=(await transportClaimRow(s.company_id,id,ownerUserId));
  if(!existing)return json(res,404,{error:'not_found'});
  if(req.method==='GET')return (await sendReceiptFile(res,s.company_id,existing.receipt_file_id));

  const expectedVersion=Number(url.searchParams.get('expectedVersion'));
  if(!Number.isInteger(expectedVersion)||expectedVersion<=0||expectedVersion!==Number(existing.version))
    return json(res,409,{error:'version_conflict',latest:{claim:transportClaimSnapshot(existing)}});
  if(existing.status==='approved'||existing.status==='rejected')return json(res,400,{error:'claim_final'});
  if(existing.status!=='submitted'&&existing.status!=='correction_requested')return json(res,400,{error:'invalid_transition'});
  const previous=(await receiptFileRow(s.company_id,existing.receipt_file_id));
  // The owner clause keeps a Guide's write scoped to their own row inside the UPDATE itself,
  // exactly as the Part 12 mutations do, instead of trusting the earlier read.
  const ownerWhere=ownerUserId===null?'':' AND user_id=?',ownerArgs=ownerUserId===null?[]:[ownerUserId];

  if(req.method==='DELETE'){
    if(!previous)return json(res,404,{error:'receipt_missing'});
    (await db.exec('BEGIN IMMEDIATE'));
    try{
      const changed=(await db.prepare(`UPDATE transportation_claims SET receipt_file_id=NULL,updated_by=?,
          version=version+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=?${ownerWhere} AND version=? AND status IN ('submitted','correction_requested')`).run(
        s.id,id,s.company_id,...ownerArgs,expectedVersion
      ));
      if(changed.changes!==1){
        const latest=transportClaimSnapshot((await transportClaimRow(s.company_id,id,ownerUserId)));
        (await db.exec('ROLLBACK'));
        return json(res,409,{error:'version_conflict',latest:{claim:latest}});
      }
      ; /* Old file locator retained until remote cleanup succeeds. */
      const before=transportClaimSnapshot(existing),claim=transportClaimSnapshot((await transportClaimRow(s.company_id,id,ownerUserId)));
      (await writeAudit(
        s.company_id,s.id,'transportation_claim.receipt_remove','transportation_claim',id,
        transportAuditSnapshot(before,{reasonFlags:transportAuditReasonFlags(before),receipt:receiptAuditValue(previous)}),
        transportAuditSnapshot(claim,{changedFields:['receipt'],reasonFlags:transportAuditReasonFlags(claim),receipt:null})
      ));
      // A Manager changing someone else's receipt reuses the existing claim-update notification.
      // A Guide changing their own receipt notifies nobody.
      if(ownerUserId===null)(await notifyTransportGuide(s.company_id,claim.user.id,s.id,claim,'update'));
      (await db.exec('COMMIT'));
    }catch(error){
      try{(await db.exec('ROLLBACK'));}catch{}
      throw error;
    }
    // Database linkage first, cloud cleanup second: retain locator metadata on cleanup failure.
    (await removeReceiptFile(previous.company_id,previous.storage_key));
    return json(res,200,{claim:transportClaimSnapshot((await transportClaimRow(s.company_id,id,ownerUserId)))});
  }

  const declaredLength=Number(req.headers['content-length']);
  if(Number.isFinite(declaredLength)&&declaredLength>RECEIPT_MAX_BYTES)return json(res,413,{error:'receipt_too_large'});
  let bytes;
  try{bytes=await readBinaryBody(req,RECEIPT_MAX_BYTES);}
  catch(error){
    if(error?.receiptError==='receipt_too_large')return json(res,413,{error:'receipt_too_large'});
    throw error;
  }
  if(bytes.length===0)return json(res,400,{error:'receipt_missing'});
  const sniffed=sniffImageType(bytes);
  if(!sniffed||!receiptStructureValid(bytes,sniffed))return json(res,415,{error:'receipt_type_rejected'});
  const declaredType=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
  if(declaredType&&declaredType!==sniffed)return json(res,415,{error:'receipt_type_rejected'});

  const storageKey=receiptStorageKey(sniffed);
  const originalName=receiptOriginalName(req.headers['x-filename'],sniffed);
  let written=false;
  try{
    (await writeReceiptFile(s.company_id,storageKey,bytes));
    written=true;
    (await db.exec('BEGIN IMMEDIATE'));
    try{
      const inserted=(await db.prepare(`INSERT INTO files(company_id,owner_user_id,storage_key,original_name,mime_type,size_bytes,purpose)
        VALUES(?,?,?,?,?,?,?)`).run(s.company_id,s.id,storageKey,originalName,sniffed,bytes.length,RECEIPT_PURPOSE));
      const fileId=Number(inserted.lastInsertRowid);
      const changed=(await db.prepare(`UPDATE transportation_claims SET receipt_file_id=?,updated_by=?,
          version=version+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=?${ownerWhere} AND version=? AND status IN ('submitted','correction_requested')`).run(
        fileId,s.id,id,s.company_id,...ownerArgs,expectedVersion
      ));
      if(changed.changes!==1){
        const latest=transportClaimSnapshot((await transportClaimRow(s.company_id,id,ownerUserId)));
        (await db.exec('ROLLBACK'));
        written=false;(await removeReceiptFile(s.company_id,storageKey));
        return json(res,409,{error:'version_conflict',latest:{claim:latest}});
      }
      if(previous); /* Old file locator retained until remote cleanup succeeds. */
      const before=transportClaimSnapshot(existing),claim=transportClaimSnapshot((await transportClaimRow(s.company_id,id,ownerUserId)));
      (await writeAudit(
        s.company_id,s.id,'transportation_claim.receipt_attach','transportation_claim',id,
        transportAuditSnapshot(before,{reasonFlags:transportAuditReasonFlags(before),receipt:receiptAuditValue(previous)}),
        transportAuditSnapshot(claim,{
          changedFields:['receipt'],reasonFlags:transportAuditReasonFlags(claim),
          receipt:{fileId,mimeType:sniffed,sizeBytes:bytes.length}
        })
      ));
      if(ownerUserId===null)(await notifyTransportGuide(s.company_id,claim.user.id,s.id,claim,'update'));
      (await db.exec('COMMIT'));
    }catch(error){
      try{(await db.exec('ROLLBACK'));}catch{}
      throw error;
    }
  }catch(error){
    if(written)(await removeReceiptFile(s.company_id,storageKey));
    throw error;
  }
  if(previous)(await removeReceiptFile(previous.company_id,previous.storage_key));
  return json(res,200,{claim:transportClaimSnapshot((await transportClaimRow(s.company_id,id,ownerUserId)))});
}

async function ensureTrainingFoundation(companyId,userId) {
  const user=(await db.prepare(`SELECT u.id,u.display_name,u.role,u.created_at,sp.guide_level_id,sp.joined_on
    FROM users u JOIN staff_profiles sp ON sp.user_id=u.id
    WHERE u.id=? AND u.company_id=? AND u.role IN ('guide','training_guide')`).get(userId,companyId));
  if(!user)return null;
  const migration=(await db.prepare('SELECT applied_at FROM schema_migrations WHERE version=12').get());
  const automaticFrom=migration?.applied_at||new Date().toISOString();
  (await db.prepare(`INSERT INTO training_progress(user_id,company_id,started_on,automatic_count_from)
    VALUES(?,?,date('now'),?)
    ON CONFLICT(user_id) DO UPDATE SET
      company_id=excluded.company_id,
      automatic_count_from=COALESCE(training_progress.automatic_count_from,excluded.automatic_count_from)`)
    .run(userId,companyId,automaticFrom));
  if(user.role==='training_guide'){
    for(const testNumber of [1,2])(await db.prepare(`INSERT INTO training_tests(user_id,test_number)
      VALUES(?,?) ON CONFLICT(user_id,test_number) DO NOTHING`).run(userId,testNumber));
  }
  if(user.guide_level_id){
    const levelRow=(await db.prepare('SELECT code FROM guide_levels WHERE id=?').get(user.guide_level_id));
    if(levelRow&&levelRow.code==='training'){
      for(const testNumber of [1,2])(await db.prepare(`INSERT INTO training_tests(user_id,test_number)
        VALUES(?,?) ON CONFLICT(user_id,test_number) DO NOTHING`).run(userId,testNumber));
    }
  }
  if(user.guide_level_id){
    const effectiveFrom=user.joined_on||String(user.created_at||tokyoDateString()).slice(0,10);
    (await db.prepare(`INSERT INTO guide_level_history(company_id,user_id,guide_level_id,effective_from,note)
      VALUES(?,?,?,?,?) ON CONFLICT(user_id,effective_from) DO NOTHING`)
      .run(companyId,userId,user.guide_level_id,effectiveFrom,'Opening level'));
  }
  return user;
}

async function guideLevelForDate(companyId,userId,date) {
  return (await db.prepare(`SELECT glh.id history_id,glh.guide_level_id,glh.effective_from,glh.version,
      gl.code,gl.name_en,gl.name_ja,gl.visible_hourly_rate_yen
    FROM guide_level_history glh
    JOIN guide_levels gl ON gl.id=glh.guide_level_id
    WHERE glh.company_id=? AND glh.user_id=? AND glh.effective_from<=?
    ORDER BY glh.effective_from DESC,glh.id DESC LIMIT 1`).get(companyId,userId,date));
}

// Level-based default for hiding completed training: only expert/leader-level
// guides default to hidden. Explicitly saved preference values always win.
// Bootstrap preference rows are auto-created with defaults, so explicitness is
// taken from the audited preferences write, not from row existence.
// Auth-role leaders/managers have no guide level and default to visible.
async function hideCompletedTrainingExplicit(userId) {
  return !!(await db.prepare("SELECT 1 FROM audit_log WHERE action='user_preferences.display' AND actor_user_id=? AND after_json LIKE '%hideCompletedTraining%' LIMIT 1").get(userId));
}
async function hideCompletedTrainingDefault(companyId,userId,role) {
  if(role!=='guide'&&role!=='training_guide')return false;
  const level=(await guideLevelForDate(companyId,userId,tokyoDateString()))
    ||(await db.prepare('SELECT gl.code FROM staff_profiles sp JOIN guide_levels gl ON gl.id=sp.guide_level_id WHERE sp.user_id=? AND sp.company_id=?').get(userId,companyId));
  return level?.code==='expert'||level?.code==='leader';
}

async function staffRateForDate(companyId,rateCode,date) {
  return (await db.prepare(`SELECT hourly_rate_yen FROM staff_rate_history
    WHERE company_id=? AND rate_code=? AND effective_from<=?
    ORDER BY effective_from DESC,id DESC LIMIT 1`).get(companyId,rateCode,date));
}

async function staffRatesSnapshot(companyId,date=tokyoDateString()) {
  const config=(await db.prepare('SELECT version,updated_at FROM staff_rate_configs WHERE company_id=?').get(companyId));
  const rates={};
  for(const code of ['training','trained','expert','leader']){
    const row=(await db.prepare(`SELECT hourly_rate_yen,effective_from FROM staff_rate_history
      WHERE company_id=? AND rate_code=? AND effective_from<=?
      ORDER BY effective_from DESC,id DESC LIMIT 1`).get(companyId,code,date));
    rates[code]={hourlyRateYen:Number(row?.hourly_rate_yen||0),effectiveFrom:row?.effective_from||null};
  }
  return {rates,version:Number(config?.version||1),asOf:date,updatedAt:config?.updated_at||null};
}

async function refreshCurrentGuideLevels(companyId) {
  const today=tokyoDateString();
  const profiles=(await db.prepare(`SELECT sp.user_id FROM staff_profiles sp JOIN users u ON u.id=sp.user_id
    WHERE sp.company_id=? AND u.role IN ('guide','training_guide')`).all(companyId));
  for(const profile of profiles){
    (await ensureTrainingFoundation(companyId,profile.user_id));
    const level=(await guideLevelForDate(companyId,profile.user_id,today));
    if(level){
      (await db.prepare(`UPDATE staff_profiles SET guide_level_id=?,updated_at=CURRENT_TIMESTAMP
        WHERE user_id=? AND (guide_level_id IS NULL OR guide_level_id<>?)`).run(level.guide_level_id,profile.user_id,level.guide_level_id));
      (await db.prepare(`UPDATE staff_records SET guide_level_id=?,updated_at=CURRENT_TIMESTAMP
        WHERE company_id=? AND user_id=? AND (guide_level_id IS NULL OR guide_level_id<>?)`).run(level.guide_level_id,companyId,profile.user_id,level.guide_level_id));
    }
  }
}

async function trainingTaskHours(userId,automaticCountFrom) {
  const rows=(await db.prepare(`SELECT id,task_date,start_time,end_time,title,note,status
    FROM tasks
    WHERE user_id=? AND task_type='training' AND status<>'cancelled'
      AND datetime(created_at)>=datetime(?)
    ORDER BY task_date,start_time,id`).all(userId,automaticCountFrom));
  const assignments=rows.map(row=>({
    id:Number(row.id),date:row.task_date,startTime:row.start_time,endTime:row.end_time,
    title:row.title,note:row.note||'',hours:(timeMinutes(row.end_time)-timeMinutes(row.start_time))/60
  }));
  return {assignments,total:assignments.reduce((sum,row)=>sum+row.hours,0)};
}

async function trainingSnapshot(companyId,userId,options={}) {
  const includeCompensation=options.includeCompensation!==false;
  const user=(await ensureTrainingFoundation(companyId,userId));
  if(!user)return null;
  const progress=(await db.prepare(`SELECT tp.*,u.display_name manager_note_updated_by_name,u.role manager_note_updated_by_role
    FROM training_progress tp LEFT JOIN users u ON u.id=tp.manager_note_updated_by
    WHERE tp.user_id=? AND tp.company_id=?`).get(userId,companyId));
  const taskHours=(await trainingTaskHours(userId,progress.automatic_count_from));
  const adjustmentRows=(await db.prepare(`SELECT tha.*,u.display_name created_by_name,tt.code track_code,tt.name_en track_name_en,tt.name_ja track_name_ja
    FROM training_hour_adjustments tha LEFT JOIN users u ON u.id=tha.created_by
    LEFT JOIN training_tracks tt ON tt.id=tha.track_id
    WHERE tha.user_id=? AND tha.company_id=? ORDER BY tha.adjustment_date,tha.id`).all(userId,companyId));
  const adjustments=adjustmentRows.map(row=>({
    id:Number(row.id),date:row.adjustment_date,hoursDelta:Number(row.hours_delta),reason:row.reason,
    overrideReason:row.override_reason||'',note:row.note||'',
    trackId:row.track_id===null?null:Number(row.track_id),
    trackCode:row.track_code||null,trackNameEn:row.track_name_en||null,trackNameJa:row.track_name_ja||null,
    source:row.source,createdBy:row.created_by_name||'',
    version:Number(row.version),createdAt:row.created_at
  }));
  // Authoritative notes feed: non-empty role-play evaluation notes plus
  // non-empty training-hour adjustment notes, newest first. Read-only
  // aggregation — no additional audit rows are written for this view.
  const noteRows=(await db.prepare(`SELECT 'roleplay' AS source,rr.note AS note,substr(rr.created_at,1,10) AS note_date,tt.code AS track_code,tt.name_en AS track_name_en,tt.name_ja AS track_name_ja,eu.display_name AS recorded_by,rr.id AS seq
      FROM track_roleplay_records rr
      JOIN training_tracks tt ON tt.id=rr.track_id
      LEFT JOIN users eu ON eu.id=rr.evaluator_id
      WHERE rr.company_id=? AND rr.user_id=? AND COALESCE(TRIM(rr.note),'')<>''
    UNION ALL
    SELECT 'training_hour' AS source,tha.note AS note,tha.adjustment_date AS note_date,tt.code AS track_code,tt.name_en AS track_name_en,tt.name_ja AS track_name_ja,cu.display_name AS recorded_by,tha.id AS seq
      FROM training_hour_adjustments tha
      LEFT JOIN training_tracks tt ON tt.id=tha.track_id
      LEFT JOIN users cu ON cu.id=tha.created_by
      WHERE tha.company_id=? AND tha.user_id=? AND COALESCE(TRIM(tha.note),'')<>''
    ORDER BY note_date DESC,seq DESC`).all(companyId,userId,companyId,userId));
  const notes=noteRows.map(row=>({
    date:row.note_date,track:row.track_code||null,trackNameEn:row.track_name_en||null,trackNameJa:row.track_name_ja||null,
    source:row.source,note:row.note,recordedBy:row.recorded_by||''
  }));
  const openingBalance=adjustments.filter(row=>row.source==='opening_balance').reduce((sum,row)=>sum+row.hoursDelta,0);
  const manual=adjustments.filter(row=>row.source==='manual').reduce((sum,row)=>sum+row.hoursDelta,0);
  const total=Number((openingBalance+manual+taskHours.total).toFixed(2));
  const levelRows=(await db.prepare(`SELECT glh.id,glh.effective_from,glh.note,glh.version,glh.notified_at,
      gl.code,gl.name_en,gl.name_ja,gl.visible_hourly_rate_yen,u.display_name changed_by_name
    FROM guide_level_history glh JOIN guide_levels gl ON gl.id=glh.guide_level_id
    LEFT JOIN users u ON u.id=glh.changed_by
    WHERE glh.user_id=? AND glh.company_id=? ORDER BY glh.effective_from,glh.id`).all(userId,companyId));
  const levelHistory=levelRows.map(row=>{
    const snapshot={
      id:Number(row.id),code:row.code,nameEn:row.name_en,nameJa:row.name_ja,
      effectiveFrom:row.effective_from,note:row.note||'',changedBy:row.changed_by_name||'',version:Number(row.version),notifiedAt:row.notified_at||null
    };
    if(includeCompensation)snapshot.visibleHourlyRateYen=Number(row.visible_hourly_rate_yen);
    return snapshot;
  });
  const current=(await guideLevelForDate(companyId,userId,tokyoDateString()))||levelRows.at(-1);
  const currentLevel=current?{
    code:current.code,nameEn:current.name_en,nameJa:current.name_ja,
    effectiveFrom:current.effective_from,
    ...(includeCompensation?{visibleHourlyRateYen:Number(current.visible_hourly_rate_yen)}:{})
  }:null;
  const testRows=(await db.prepare(`SELECT id,test_number,status,completed_at,note,version,updated_at
    FROM training_tests WHERE user_id=? ORDER BY test_number`).all(userId));
  const tests=testRows.map(row=>({
    id:Number(row.id),testNumber:Number(row.test_number),status:row.status,completedAt:row.completed_at||null,
    note:row.note||'',version:Number(row.version),updatedAt:row.updated_at
  }));
  const passed=tests.filter(row=>row.status==='passed').length;
  const status=currentLevel?.code==='expert'?'expert':currentLevel?.code==='trained'?'completed':passed>=2?'ready':'in_progress';
  return {
    userId:Number(user.id),displayName:user.display_name,role:user.role,photoUrl:(await profilePhotoReference(user.id,companyId)),currentLevel,
    hours:{total,limit:30,remaining:Number(Math.max(0,30-total).toFixed(2)),overLimit:total>30,
      openingBalance:Number(openingBalance.toFixed(2)),scheduled:Number(taskHours.total.toFixed(2)),manual:Number(manual.toFixed(2))},
    tests,status,progressVersion:Number(progress.version||1),trainingAssignments:taskHours.assignments,
    managerNote:{text:progress.manager_note||'',updatedBy:progress.manager_note_updated_by_name||null,updatedByRole:progress.manager_note_updated_by_role||null,updatedAt:progress.manager_note_updated_at||null},
    adjustments,notes,trainingNotes:notes,levelHistory
  };
}
async function trainingViewerSnapshot(companyId,userId,viewer) {
  return (await trainingSnapshot(companyId,userId,{includeCompensation:viewer?.role==='manager'}));
}

async function trackStage(companyId,userId,trackId) {
  const progress=(await db.prepare('SELECT qualified_at FROM guide_track_progress WHERE company_id=? AND user_id=? AND track_id=?').get(companyId,userId,trackId));
  if(progress&&progress.qualified_at) return 'qualified';
  const track=(await db.prepare('SELECT required_roleplay_count FROM training_tracks WHERE id=? AND company_id=?').get(trackId,companyId));
  if(!track) return 'not_started';
  const roleplayCount=Number((await db.prepare('SELECT COUNT(*) count FROM track_roleplay_records WHERE company_id=? AND user_id=? AND track_id=?').get(companyId,userId,trackId)).count);
  const allRoleplaysDone=roleplayCount>=track.required_roleplay_count;
  const lastGuideTest=(await db.prepare('SELECT result FROM track_test_records WHERE company_id=? AND user_id=? AND track_id=? AND test_type=? ORDER BY id DESC LIMIT 1').get(companyId,userId,trackId,'guide'));
  const lastManagerTest=(await db.prepare('SELECT result FROM track_test_records WHERE company_id=? AND user_id=? AND track_id=? AND test_type=? ORDER BY id DESC LIMIT 1').get(companyId,userId,trackId,'manager'));
  if(lastManagerTest&&lastManagerTest.result==='fail') return 'manager_final_test_failed';
  if(lastGuideTest&&lastGuideTest.result==='pass') return 'manager_final_test_pending';
  if(lastGuideTest&&lastGuideTest.result==='fail') return 'leader_test_failed';
  if(allRoleplaysDone) return 'leader_test_pending';
  if(roleplayCount>0) return 'roleplay_in_progress';
  return 'not_started';
}

async function trackPrerequisite(companyId,userId,track) {
  if(!track||!['nara','kyoto'].includes(track.code))return null;
  const osaka=(await db.prepare("SELECT id FROM training_tracks WHERE company_id=? AND code='osaka' AND is_active=1").get(companyId));
  return osaka&&!(await isApprovedGuide(companyId,userId,Number(osaka.id)))?'osaka':null;
}

async function trackSnapshot(companyId,userId,trackId) {
  const track=(await db.prepare('SELECT * FROM training_tracks WHERE id=? AND company_id=?').get(trackId,companyId));
  if(!track) return null;
  const progress=(await db.prepare('SELECT gtp.*,eu.display_name qualified_by_name FROM guide_track_progress gtp LEFT JOIN users eu ON eu.id=gtp.qualified_by WHERE gtp.company_id=? AND gtp.user_id=? AND gtp.track_id=?').get(companyId,userId,trackId));
  const roleplays=(await db.prepare('SELECT rr.*,eu.display_name evaluator_name FROM track_roleplay_records rr LEFT JOIN users eu ON eu.id=rr.evaluator_id WHERE rr.company_id=? AND rr.user_id=? AND rr.track_id=? ORDER BY rr.id').all(companyId,userId,trackId));
  const lastCheck=(await db.prepare('SELECT cr.*,eu.display_name evaluator_name FROM track_check_records cr LEFT JOIN users eu ON eu.id=cr.evaluator_id WHERE cr.company_id=? AND cr.user_id=? AND cr.track_id=? ORDER BY cr.id DESC LIMIT 1').get(companyId,userId,trackId));
  const guideTests=(await db.prepare('SELECT tr.*,eu.display_name evaluator_name FROM track_test_records tr LEFT JOIN users eu ON eu.id=tr.evaluator_id WHERE tr.company_id=? AND tr.user_id=? AND tr.track_id=? AND tr.test_type=? ORDER BY tr.id').all(companyId,userId,trackId,'guide'));
  const managerTests=(await db.prepare('SELECT tr.*,eu.display_name evaluator_name FROM track_test_records tr LEFT JOIN users eu ON eu.id=tr.evaluator_id WHERE tr.company_id=? AND tr.user_id=? AND tr.track_id=? AND tr.test_type=? ORDER BY tr.id').all(companyId,userId,trackId,'manager'));
  const prerequisite=(await trackPrerequisite(companyId,userId,track)),stage=prerequisite?'locked':(await trackStage(companyId,userId,trackId));
  return {
    trackId:Number(track.id),code:track.code,nameEn:track.name_en,nameJa:track.name_ja,
    requiredRoleplayCount:Number(track.required_roleplay_count),requiredTestCount:Number(track.required_test_count),sortOrder:Number(track.sort_order),
    version:Number(track.version),stage,locked:Boolean(prerequisite),lockedUntilTrackCode:prerequisite,qualified:!!(progress&&progress.qualified_at),
    qualifiedAt:progress?.qualified_at||null,qualifiedBy:progress?.qualified_by_name||null,
    progressVersion:progress?Number(progress.version):0,roleplayCount:roleplays.length,
    roleplays:roleplays.map(r=>({id:Number(r.id),scenario:r.scenario,result:r.result,note:r.note||'',evaluator:r.evaluator_name||'',createdAt:r.created_at})),
    lastCheck:lastCheck?{id:Number(lastCheck.id),result:lastCheck.result,note:lastCheck.note||'',evaluator:lastCheck.evaluator_name||'',createdAt:lastCheck.created_at}:null,
    leaderTests:guideTests.map(r=>({id:Number(r.id),result:r.result,note:r.note||'',evaluator:r.evaluator_name||'',createdAt:r.created_at})),
    managerFinalTests:managerTests.map(r=>({id:Number(r.id),result:r.result,note:r.note||'',evaluator:r.evaluator_name||'',createdAt:r.created_at})),
    guideTests:guideTests.map(r=>({id:Number(r.id),result:r.result,note:r.note||'',evaluator:r.evaluator_name||'',createdAt:r.created_at})),
    managerTests:managerTests.map(r=>({id:Number(r.id),result:r.result,note:r.note||'',evaluator:r.evaluator_name||'',createdAt:r.created_at}))
  };
}

async function isApprovedGuide(companyId,userId,trackId) {
  const p=(await db.prepare('SELECT qualified_at FROM guide_track_progress WHERE company_id=? AND user_id=? AND track_id=?').get(companyId,userId,trackId));
  return !!(p&&p.qualified_at);
}

function monthAfter(dateString) {
  const [y,m]=String(dateString).slice(0,7).split('-').map(Number);
  const d=new Date(Date.UTC(y,m,1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}`;
}
function monthBefore(month) {
  const [y,m]=String(month).split('-').map(Number),d=new Date(Date.UTC(y,m-2,1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}`;
}
async function copiedShiftRequestPreview(session,targetMonth) {
  if(!validScheduleMonth(targetMonth))return null;
  const sourceMonth=monthBefore(targetMonth),user=(await resolveShiftRequestUser(session,{}));
  if(!user||!user.staff_id)return {sourceMonth,targetMonth,items:[],copyableCount:0};
  const source=(await db.prepare(`SELECT requested_date,start_time,end_time,note FROM shift_requests WHERE company_id=? AND staff_id=? AND substr(requested_date,1,7)=? AND status<>'withdrawn' ORDER BY requested_date`).all(session.company_id,user.staff_id,sourceMonth));
  const items=(await mapAsync(source, async row=>{
    const day=row.requested_date.slice(8),date=`${targetMonth}-${day}`;
    if(!validCalendarDate(date)||scheduleMonth(date)!==targetMonth)return {sourceDate:row.requested_date,date,startTime:row.start_time,endTime:row.end_time,note:row.note||'',copyable:false,conflict:'invalid_target_date'};
    const existing=(await db.prepare('SELECT id FROM shift_requests WHERE company_id=? AND staff_id=? AND requested_date=?').get(session.company_id,user.staff_id,date));
    const scheduled=(await db.prepare("SELECT id FROM shifts WHERE company_id=? AND staff_id=? AND work_date=? AND status='scheduled'").get(session.company_id,user.staff_id,date));
    return {sourceDate:row.requested_date,date,startTime:row.start_time,endTime:row.end_time,note:row.note||'',copyable:!existing&&!scheduled,conflict:existing?'request_exists':scheduled?'shift_exists':null};
  }));
  return {sourceMonth,targetMonth,items,copyableCount:items.filter(item=>item.copyable).length};
}
async function requestCycleInfo(companyId, month) {
  if(!/^\d{4}-\d{2}$/.test(String(month||''))) return null;
  const period=(await ensureSchedulePeriod(companyId,`${month}-01`)), today=tokyoDateString();
  const now=businessNowMillis();
  const openAt=Date.parse(period.request_open_at), closeAt=Date.parse(period.request_close_at), releaseAt=Date.parse(period.release_at);
  let state='upcoming';
  if(now>=openAt&&now<=closeAt)state='open';
  else if(now>closeAt&&now<releaseAt)state='planning';
  else if(now>=releaseAt)state='published';
  return {month:period.month,status:period.status,requestOpenAt:period.request_open_at,requestCloseAt:period.request_close_at,releaseAt:period.release_at,publishedAt:period.published_at||null,state,today};
}
function validScheduleMonth(value) { return /^\d{4}-(?:0[1-9]|1[0-2])$/.test(String(value||'')); }
function shiftRequestTargetMonth(body, requestedDate) {
  const explicit=String(body?.targetMonth||body?.targetMonthKey||'').trim();
  return explicit||scheduleMonth(requestedDate);
}
async function canGuideEditShiftRequest(companyId, targetMonth) {
  const cycle=(await requestCycleInfo(companyId,targetMonth));
  return Boolean(cycle&&cycle.state==='open');
}
async function guideShiftRequestCycle(companyId, month=monthAfter(tokyoDateString())) {
  return (await requestCycleInfo(companyId,month));
}
async function getShiftRequestRow(companyId,id) {
  return (await db.prepare(`SELECT sr.*,u.display_name,u.role,sh.id scheduled_shift_id,sh.start_time scheduled_start_time,sh.end_time scheduled_end_time
    FROM shift_requests sr JOIN users u ON u.id=sr.user_id AND u.company_id=sr.company_id
    LEFT JOIN shifts sh ON sh.id=(
      SELECT sh2.id FROM shifts sh2
      WHERE sh2.company_id=sr.company_id AND sh2.work_date=sr.requested_date AND sh2.status='scheduled'
        AND ((sr.staff_id IS NOT NULL AND sh2.staff_id=sr.staff_id) OR (sr.staff_id IS NULL AND sh2.user_id=sr.user_id))
      ORDER BY sh2.id LIMIT 1)
    WHERE sr.company_id=? AND sr.id=?`).get(companyId,id));
}
function serializeShiftRequest(row) {
  if(!row)return null;
  const scheduled=Boolean(row.scheduled_shift_id), effectiveStatus=row.status==='withdrawn'?'withdrawn':scheduled?'assigned':'submitted';
  return {id:Number(row.id),staffId:row.staff_id===null||row.staff_id===undefined?null:Number(row.staff_id),userId:row.user_id===null||row.user_id===undefined?null:Number(row.user_id),guide:row.display_name,role:row.role,date:row.requested_date,start:row.start_time,end:row.end_time,note:row.note||'',status:effectiveStatus,storedStatus:row.status,assigned:scheduled,scheduledShiftId:row.scheduled_shift_id?Number(row.scheduled_shift_id):null,scheduledStart:row.scheduled_start_time||null,scheduledEnd:row.scheduled_end_time||null,version:Number(row.version||1),createdAt:row.created_at,updatedAt:row.updated_at};
}
// One current effective request per staff record per schedule date. Resolves
// historical edits and legacy identity rows authoritatively (active over
// withdrawn, latest update, highest id) without deleting history rows.
function pickEffectiveShiftRequestRows(rows) {
  const effective=new Map();
  for(const row of rows){
    const key=`${row.staff_id===null||row.staff_id===undefined?`u${row.user_id}`:`s${row.staff_id}`}|${row.requested_date}`;
    const prev=effective.get(key);
    if(!prev){effective.set(key,row);continue;}
    const prevWithdrawn=prev.status==='withdrawn', rowWithdrawn=row.status==='withdrawn';
    if(prevWithdrawn&&!rowWithdrawn){effective.set(key,row);continue;}
    if(prevWithdrawn!==rowWithdrawn)continue;
    const prevUpdated=String(prev.updated_at||''), rowUpdated=String(row.updated_at||'');
    if(rowUpdated!==prevUpdated){if(rowUpdated>prevUpdated)effective.set(key,row);continue;}
    if(Number(row.id)>Number(prev.id))effective.set(key,row);
  }
  return [...effective.values()];
}
async function resolveShiftRequestUser(session, body) {
  const select=`SELECT u.id,u.display_name,u.role,sr.id staff_id FROM users u LEFT JOIN staff_records sr ON sr.user_id=u.id AND sr.company_id=u.company_id`;
  if(!hasPermission(session,'shift_requests:manage_all'))return (await db.prepare(`${select} WHERE u.id=? AND u.company_id=? AND u.role IN ('guide','training_guide')`).get(session.id,session.company_id));
  const id=body.userId!==undefined?Number(body.userId):null, name=String(body.displayName||body.guide||'').trim();
  if(id)return (await db.prepare(`${select} WHERE u.id=? AND u.company_id=? AND u.role IN ('guide','training_guide')`).get(id,session.company_id));
  if(name)return (await db.prepare(`${select} WHERE u.company_id=? AND u.display_name=? AND u.role IN ('guide','training_guide') ORDER BY u.is_active DESC,u.id LIMIT 1`).get(session.company_id,name));
  return null;
}
async function resolveScheduleUser(companyId, body) {
  if(body.userId!==undefined && body.userId!==null) {
    return (await db.prepare('SELECT id,display_name,role FROM users WHERE id=? AND company_id=?').get(Number(body.userId),companyId));
  }
  const name=String(body.displayName||'').trim();
  if(!name)return null;
  return (await db.prepare(`SELECT id,display_name,role FROM users WHERE company_id=? AND display_name=?
    ORDER BY is_active DESC,id LIMIT 1`).get(companyId,name));
}
async function shiftTasks(shiftId) {
  return (await db.prepare(`SELECT id,task_date taskDate,start_time startTime,end_time endTime,task_type taskType,title,note,status,version
    FROM tasks WHERE shift_id=? AND status='scheduled' ORDER BY start_time,id`).all(shiftId));
}
async function serializeShift(row, tasks) {
  if(!row)return null;
  const publishedAt=row.schedule_published_at||null;
  const postPublish=Boolean(publishedAt && (Date.parse(row.created_at)>Date.parse(publishedAt) || Date.parse(row.updated_at)>Date.parse(publishedAt)));
  return {
    id:Number(row.id), staffId:row.staff_id===null||row.staff_id===undefined?null:Number(row.staff_id),
    userId:row.user_id===null||row.user_id===undefined?null:Number(row.user_id),
    displayName:row.display_name, role:row.role,
    workDate:row.work_date, startTime:row.start_time, endTime:row.end_time,
    locationMode:row.location_mode, note:row.note||'', status:row.status, version:Number(row.version),
    schedulePeriodId:row.schedule_period_id?Number(row.schedule_period_id):null,scheduleStatus:row.schedule_status||null,
    isPostPublishChange:postPublish,updatedAt:row.updated_at, tasks:tasks===undefined?(await shiftTasks(Number(row.id))):tasks,
    actualEndAt:row.actual_end_at||null,actualEndBy:row.actual_end_by===null||row.actual_end_by===undefined?null:Number(row.actual_end_by)
  };
}
// Only batch rows already selected by the authorized route. Keep parameter
// counts bounded for both SQLite and PostgreSQL; never parallelize write loops.
function scheduleRowGroups(rows) {
  const groups=new Map();
  for(const row of rows){const key=Number(row.company_id);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(row);}
  return groups;
}
async function serializeShifts(rows) {
  const tasksByShift=new Map();
  for(const [companyId,group] of scheduleRowGroups(rows)) {
    const ids=[...new Set(group.map(row=>Number(row.id)))];
    for(let offset=0;offset<ids.length;offset+=400) {
      const batch=ids.slice(offset,offset+400);
      const tasks=await db.prepare(`SELECT t.shift_id,t.id,t.task_date taskDate,t.start_time startTime,t.end_time endTime,t.task_type taskType,t.title,t.note,t.status,t.version
        FROM tasks t JOIN shifts sh ON sh.id=t.shift_id AND sh.company_id=t.company_id
        WHERE sh.company_id=? AND t.shift_id IN (${batch.map(()=>'?').join(',')}) AND t.status='scheduled' ORDER BY t.start_time,t.id`).all(companyId,...batch);
      for(const {shift_id,...task} of tasks){const id=Number(shift_id);if(!tasksByShift.has(id))tasksByShift.set(id,[]);tasksByShift.get(id).push(task);}
    }
  }
  return mapAsync(rows,row=>serializeShift(row,tasksByShift.get(Number(row.id))||[]));
}
async function getShiftById(companyId, shiftId) {
  return (await db.prepare(`SELECT sh.*,COALESCE(u.display_name,srst.display_name) display_name,COALESCE(u.role,srst.role) role,sp.status schedule_status,sp.published_at schedule_published_at
    FROM shifts sh LEFT JOIN users u ON u.id=sh.user_id LEFT JOIN staff_records srst ON srst.id=sh.staff_id LEFT JOIN schedule_periods sp ON sp.id=sh.schedule_period_id
    WHERE sh.id=? AND sh.company_id=?`).get(shiftId,companyId));
}
function normalizeTaskPayload(tasks, workDate) {
  if(tasks===undefined)return undefined;
  if(!Array.isArray(tasks) || tasks.length>100)throw new Error('invalid_tasks');
  return tasks.map((task,index)=>{
    const startTime=String(task.startTime||task.start||''), endTime=String(task.endTime||task.end||''), title=String(task.title||task.label||'').trim();
    if(!validTime(startTime)||!validTime(endTime)||timeMinutes(endTime)<=timeMinutes(startTime)||!title)throw new Error(`invalid_task_${index}`);
    return {startTime,endTime,title,taskType:String(task.taskType||task.type||'office').slice(0,50)||'office',note:String(task.note||'').slice(0,1000),taskDate:validIsoDate(task.taskDate)?task.taskDate:workDate};
  });
}
async function writeShiftTasks(shiftId,staffId,userId,companyId,actorId,workDate,tasks) {
  if(tasks===undefined)return;
  (await db.prepare('DELETE FROM tasks WHERE shift_id=?').run(shiftId));
  const ins=db.prepare(`INSERT INTO tasks(company_id,staff_id,user_id,shift_id,task_date,start_time,end_time,task_type,title,note,status,created_by,updated_by)
    VALUES(?,?,?,?,?,?,?,?,?,?,'scheduled',?,?)`);
  for(const t of tasks)(await ins.run(companyId,staffId,userId,shiftId,t.taskDate,t.startTime,t.endTime,t.taskType,t.title,t.note||null,actorId,actorId));
}

const TOUR_TYPES = new Set(['half','food','bar','private','other']);
const TOUR_STATUSES = new Set(['scheduled','cancelled','completed']);
async function getTourById(companyId,tourId) {
  return (await db.prepare(`SELECT tr.*,creator.display_name created_by_name,updater.display_name updated_by_name,
      sp.status schedule_status,sp.published_at schedule_published_at
    FROM tours tr
    LEFT JOIN users creator ON creator.id=tr.created_by
    LEFT JOIN users updater ON updater.id=tr.updated_by
    LEFT JOIN schedule_periods sp ON sp.id=tr.schedule_period_id
    WHERE tr.id=? AND tr.company_id=?`).get(tourId,companyId));
}
async function tourAssignments(tourId,companyId) {
  return (await mapAsync((await db.prepare(`SELECT ta.id,ta.user_id userId,u.display_name displayName,u.role,tr.company_id companyId,
      ab.display_name assignedBy,ta.assigned_at assignedAt,ta.updated_at updatedAt,
      COALESCE(tar.status,'not_started') reportStatus,tar.opened_at reportOpenedAt,tar.submitted_at reportSubmittedAt
    FROM tour_assignments ta
    JOIN tours tr ON tr.id=ta.tour_id AND tr.company_id=?
    JOIN users u ON u.id=ta.user_id AND u.company_id=tr.company_id
    LEFT JOIN users ab ON ab.id=ta.assigned_by
    LEFT JOIN tour_assignment_reports tar ON tar.tour_assignment_id=ta.id
    WHERE ta.tour_id=? ORDER BY u.display_name`).all(companyId,tourId)), async row=>({...row,photoUrl:(await profilePhotoReference(row.userId,row.companyId))})));
}
async function serializeTour(row, related) {
  if(!row)return null;
  const assignments=related?related.assignments:(await tourAssignments(Number(row.id),Number(row.company_id)));
  const lastAssignment=assignments.slice().sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
  const configuredType=related?related.configuredType:row.tour_type_config_id===null?null:(await db.prepare('SELECT key,display_color FROM tour_type_configs WHERE company_id=? AND id=?').get(row.company_id,row.tour_type_config_id));
  return {
    id:Number(row.id), source:row.source, sourceMarker:row.entry_source==='offline'?'manual/offline':row.source, externalId:row.external_id||null,
    title:row.title, tourType:configuredType?.key||row.tour_type||'other', tourTypeId:row.tour_type_config_id===null?null:Number(row.tour_type_config_id), displayColor:(configuredType?.display_color||(related?related.fallbackType:(await db.prepare('SELECT display_color FROM tour_type_configs WHERE company_id=? AND key=?').get(row.company_id,row.tour_type||'other')))?.display_color||'#64748b'), tourDate:row.tour_date,
    startTime:row.start_time, endTime:row.end_time, guestCount:Number(row.guest_count||0),
    meetingPoint:row.meeting_point||'', location:row.meeting_point||'', status:row.status, archived:Boolean(row.archived_at), archivedAt:row.archived_at||null, note:row.note||'', version:Number(row.version),
    schedulePeriodId:row.schedule_period_id?Number(row.schedule_period_id):null,scheduleStatus:row.schedule_status||null,
    isPostPublishChange:Boolean(row.schedule_published_at && (Date.parse(row.created_at)>Date.parse(row.schedule_published_at) || Date.parse(row.updated_at)>Date.parse(row.schedule_published_at))),
    createdBy:row.created_by_name||'', updatedBy:row.updated_by_name||'', updatedAt:row.updated_at,
    assignedBy:lastAssignment?.assignedBy||row.updated_by_name||row.created_by_name||'', assignments,
    guideNames:assignments.map(a=>a.displayName)
  };
}
async function serializeTours(rows) {
  const relatedByTour=new Map();
  for(const [companyId,group] of scheduleRowGroups(rows)) {
    const types=await db.prepare('SELECT id,key,display_color FROM tour_type_configs WHERE company_id=?').all(companyId);
    const typesById=new Map(types.map(type=>[Number(type.id),type]));
    const typesByKey=new Map(types.map(type=>[type.key,type]));
    for(const row of group)relatedByTour.set(Number(row.id),{assignments:[],configuredType:row.tour_type_config_id===null?null:typesById.get(Number(row.tour_type_config_id)),fallbackType:typesByKey.get(row.tour_type||'other')});
    const ids=[...new Set(group.map(row=>Number(row.id)))];
    for(let offset=0;offset<ids.length;offset+=400) {
      const batch=ids.slice(offset,offset+400);
      const assignments=await db.prepare(`SELECT ta.tour_id,ta.id,ta.user_id userId,u.display_name displayName,u.role,tr.company_id companyId,
          ab.display_name assignedBy,ta.assigned_at assignedAt,ta.updated_at updatedAt,
          COALESCE(tar.status,'not_started') reportStatus,tar.opened_at reportOpenedAt,tar.submitted_at reportSubmittedAt,
          f.id photoFileId
        FROM tour_assignments ta
        JOIN tours tr ON tr.id=ta.tour_id AND tr.company_id=?
        JOIN users u ON u.id=ta.user_id AND u.company_id=tr.company_id
        LEFT JOIN users ab ON ab.id=ta.assigned_by
        LEFT JOIN tour_assignment_reports tar ON tar.tour_assignment_id=ta.id
        LEFT JOIN staff_profiles p ON p.user_id=u.id AND p.company_id=tr.company_id
        LEFT JOIN files f ON f.id=p.photo_file_id AND f.company_id=tr.company_id AND f.purpose=?
        WHERE ta.tour_id IN (${batch.map(()=>'?').join(',')}) ORDER BY u.display_name`).all(companyId,PROFILE_PHOTO_PURPOSE,...batch);
      for(const {tour_id,photoFileId,...assignment} of assignments)relatedByTour.get(Number(tour_id)).assignments.push({...assignment,photoUrl:photoFileId?`/api/profile/photos/${Number(assignment.userId)}?v=${Number(photoFileId)}`:null});
    }
  }
  return mapAsync(rows,row=>serializeTour(row,relatedByTour.get(Number(row.id))));
}
async function normalizeGuideNames(companyId,names) {
  if(names===undefined)return undefined;
  if(!Array.isArray(names)||names.length>50)throw new Error('invalid_guide_names');
  const clean=[...new Set(names.map(x=>String(x||'').trim()).filter(Boolean))];
  const out=[];
  for(const name of clean){
    const user=(await db.prepare(`SELECT u.id,u.display_name,u.role,sr.id staff_id FROM users u
      JOIN staff_records sr ON sr.user_id=u.id AND sr.company_id=u.company_id
      WHERE u.company_id=? AND u.display_name=? AND u.is_active=1 AND sr.is_active=1
        AND u.role IN ('guide','training_guide','leader') ORDER BY u.id LIMIT 1`).get(companyId,name));
    if(!user)throw new Error(`guide_not_found:${name}`);
    out.push(user);
  }
  return out;
}
async function normalizeTourAssignees(companyId,body) {
  if(body.guideUserIds===undefined)return (await normalizeGuideNames(companyId,body.guideNames));
  if(!Array.isArray(body.guideUserIds)||body.guideUserIds.length>50)throw new Error('invalid_guide_user_ids');
  const ids=[...new Set(body.guideUserIds.map(Number))];
  if(ids.some(id=>!Number.isSafeInteger(id)))throw new Error('invalid_guide_user_ids');
  return (await mapAsync(ids, async id=>{const user=(await db.prepare(`SELECT u.id,u.display_name,u.role,sr.id staff_id FROM users u
    JOIN staff_records sr ON sr.user_id=u.id AND sr.company_id=u.company_id
    WHERE u.id=? AND u.company_id=? AND u.is_active=1 AND sr.is_active=1 AND u.role IN ('guide','training_guide','leader')`).get(id,companyId));if(!user)throw new Error('guide_not_found:'+id);return user;}));
}
async function replaceTourAssignments(tourId,companyId,actorId,users) {
  if(users===undefined)return;
  const desired=new Set(users.map(x=>Number(x.id)));
  const existing=(await db.prepare('SELECT user_id FROM tour_assignments WHERE tour_id=?').all(tourId)).map(x=>Number(x.user_id));
  const del=db.prepare('DELETE FROM tour_assignments WHERE tour_id=? AND user_id=?');
  for(const userId of existing)if(!desired.has(userId))(await del.run(tourId,userId));
  const upsert=db.prepare(`INSERT INTO tour_assignments(tour_id,staff_id,user_id,assigned_by,note) VALUES(?,?,?,?,NULL)
    ON CONFLICT(tour_id,staff_id) DO UPDATE SET user_id=excluded.user_id,assigned_by=excluded.assigned_by,updated_at=CURRENT_TIMESTAMP`);
  for(const user of users){const staffId=user.staff_id??(await staffRecordForUser(companyId,user.id))?.staffId;if(!staffId)throw new Error('guide_not_found:'+user.id);(await upsert.run(tourId,staffId,user.id,actorId));}
}
async function normalizeTourBody(body,existing=null,companyId=null) {
  const typeId=body.tourTypeId===undefined?(existing?.tour_type_config_id??null):Number(body.tourTypeId);
  const configuredById=companyId!==null&&typeId!==null?(await db.prepare('SELECT * FROM tour_type_configs WHERE company_id=? AND id=?').get(companyId,typeId)):null;
  const title=body.title===undefined?(existing?.title||configuredById?.name_en||configuredById?.name_ja||''):String(body.title||'').trim();
  const tourDate=body.tourDate===undefined?(existing?.tour_date||''):String(body.tourDate||'');
  const startTime=body.startTime===undefined?(existing?.start_time||''):String(body.startTime||'');
  let endTime=body.endTime===undefined?(existing?.end_time||''):String(body.endTime||'');
  if(body.durationMinutes!==undefined){const duration=Number(body.durationMinutes);if(!Number.isSafeInteger(duration)||duration<1||duration>1440||!validTime(startTime))throw new Error('invalid_tour');const end=timeMinutes(startTime)+duration;if(end>=24*60)throw new Error('invalid_tour');endTime=String(Math.floor(end/60)).padStart(2,'0')+':'+String(end%60).padStart(2,'0');}
  const requestedTourType=configuredById?.key||(body.tourType===undefined?(existing?.tour_type||'other'):String(body.tourType||'other'));
  const tourType=TOUR_TYPES.has(requestedTourType)?requestedTourType:'other';
  const guestCount=body.guestCount===undefined?Number(existing?.guest_count||0):Number(body.guestCount);
  const locationInput=body.location===undefined?body.meetingPoint:body.location;
  const meetingPoint=locationInput===undefined?(existing?.meeting_point||''):String(locationInput||'').trim().slice(0,500);
  const status=body.status===undefined?(existing?.status||'scheduled'):String(body.status||'scheduled');
  const note=body.note===undefined?(existing?.note||''):String(body.note||'').slice(0,4000);
  const configuredType=configuredById||(companyId===null?null:(await db.prepare('SELECT id,is_active FROM tour_type_configs WHERE company_id=? AND key=?').get(companyId,requestedTourType)));
  const typeAllowed=companyId===null?TOUR_TYPES.has(tourType):Boolean(configuredType?.is_active)||existing?.tour_type===tourType;
  if(!title||title.length>300||!validIsoDate(tourDate)||!validTime(startTime)||!validTime(endTime)||timeMinutes(endTime)<=timeMinutes(startTime)||!typeAllowed||!TOUR_STATUSES.has(status)||!Number.isInteger(guestCount)||guestCount<0||guestCount>9999)throw new Error('invalid_tour');
  if(body.tourTypeId!==undefined&&(!configuredById||(!configuredById.is_active&&Number(existing?.tour_type_config_id)!==typeId)))throw new Error('invalid_tour_type_id');
  return {title,tourDate,startTime,endTime,tourType,tourTypeId:Number(configuredById?.id||configuredType?.id)||null,guestCount,meetingPoint,status,note};
}

async function materialRow(companyId, id) {
  return (await db.prepare(`SELECT m.*,c.category_key,c.name_en category_name_en,c.name_ja category_name_ja,c.is_active category_active,
      f.original_name,f.mime_type,f.size_bytes
    FROM guide_materials m JOIN material_categories c ON c.id=m.category_id AND c.company_id=m.company_id
    LEFT JOIN files f ON f.id=m.file_id AND f.company_id=m.company_id AND f.purpose='guide_material'
    WHERE m.company_id=? AND m.id=?`).get(companyId,id));
}
function serializeMaterial(row) {
  if (!row) return null;
  return {id:Number(row.id), companyId:Number(row.company_id), categoryKey:row.category_key,
    category:{key:row.category_key,nameEn:row.category_name_en,nameJa:row.category_name_ja},
    fileId:row.file_id===null?null:Number(row.file_id), title:row.title, description:row.description||null,
    sortOrder:Number(row.sort_order), published:Boolean(row.is_published), version:Number(row.version),
    originalName:row.original_name||null,mimeType:row.mime_type||null,sizeBytes:row.size_bytes===null||row.size_bytes===undefined?null:Number(row.size_bytes),
    createdAt:row.created_at, updatedAt:row.updated_at};
}
function normalizeMaterialInput(body, existing=null) {
  const title=body.title===undefined?String(existing?.title||''):String(body.title||'').trim();
  const description=body.description===undefined?(existing?.description||''):String(body.description||'').trim();
  const sortOrder=body.sortOrder===undefined?Number(existing?.sort_order||0):Number(body.sortOrder);
  const published=body.published===undefined?Boolean(existing?.is_published):body.published===true;
  if(!title||title.length>300||description.length>10000||!Number.isSafeInteger(sortOrder)||sortOrder<0||sortOrder>1000000) throw new Error('invalid_material');
  return {title,description:description||null,sortOrder,published};
}

async function materialFileRow(companyId,fileId) {
  if(fileId===null||fileId===undefined)return null;
  return (await db.prepare('SELECT * FROM files WHERE id=? AND company_id=? AND purpose=?').get(Number(fileId),companyId,MATERIAL_PURPOSE))||null;
}
async function cleanupMaterialFile(companyId,fileId) {
  const file=(await materialFileRow(companyId,fileId));
  if(!file)return;
  const used=(await db.prepare('SELECT 1 FROM guide_materials WHERE file_id=? LIMIT 1').get(Number(file.id)));
  if(used)return;
  await removeMaterialFile(companyId,file.storage_key);
}
function guideMaterialSnapshot(row) {
  return {id:Number(row.id),title:row.title,category:{key:row.category_key,nameEn:row.category_name_en,nameJa:row.category_name_ja},fileId:row.file_id===null||row.file_id===undefined?null:Number(row.file_id),originalName:row.original_name||null,mimeType:row.mime_type||null,sizeBytes:row.size_bytes===null||row.size_bytes===undefined?null:Number(row.size_bytes),sortOrder:Number(row.sort_order),updatedAt:row.updated_at};
}
async function sendMaterialFile(res,file,inline=false) {
  let bytes;
  try { materialStoragePath(file.company_id,file.storage_key);bytes=(await privateStorage.download(createStorageObjectKey({companyId:Number(file.company_id),category:'materials',filePath:file.storage_key}))).data; }
  catch(error) { if(error?.kind==='storage'&&error.code!=='not_found')throw error;operationalLog('error','file_operation_failed',{category:'material_read_failed',companyId:file.company_id});return json(res,404,{error:'material_file_missing'}); }
  const name=String(file.original_name||'material');
  const ascii=name.replace(/[^\x20-\x7e]/g,'_').replace(/["\\]/g,'_')||'material';
  securityHeaders(res); res.statusCode=200;
  res.setHeader('Content-Type',MATERIAL_EXTENSIONS[file.mime_type]?file.mime_type:'application/octet-stream');
  res.setHeader('Content-Length',String(bytes.length));
  res.setHeader('Content-Disposition',`${inline?'inline':'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  if(inline){
    // The authorized preview is embeddable only by this same-origin app;
    // downloads retain the default DENY/X-Frame-Options policy.
    res.setHeader('X-Frame-Options','SAMEORIGIN');
    res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'self'; object-src 'self'");
  }
  res.setHeader('Cache-Control','private, no-cache, no-store, max-age=0');
  res.end(bytes);
}

const HEALTH_SCHEMA_VERSION = Number((await db.prepare('SELECT COALESCE(MAX(version),0) version FROM schema_migrations').get()).version);
const loginLimiter = createLoginLimiter(db);
const server = http.createServer((req,res)=>db.withRequest(async()=>{
  let route = 'unknown';
  try {
    if (shuttingDown) { res.setHeader('Connection','close'); return json(res,503,{error:'service_stopping'}); }
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;
    route = path;
    res.operationalRequest={route:path,method:req.method};
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    if (requestIsSecure(req)) res.setHeader('Strict-Transport-Security','max-age=31536000; includeSubDomains');
    if (req.method==='GET' && path==='/health') {
      try {
        const ready = (await db.prepare('SELECT version FROM schema_migrations WHERE version=?').get(HEALTH_SCHEMA_VERSION));
        if (!ready) throw new Error('schema_unavailable');
        return json(res,200,{ok:true,database:'connected',schemaVersion:HEALTH_SCHEMA_VERSION});
      } catch {
        operationalLog('error','health_failed',{category:'database_unavailable'});
        return json(res,503,{ok:false,database:'unavailable'});
      }
    }
     if (req.method==='GET' && path==='/favicon.svg') { securityHeaders(res); res.statusCode=200; res.setHeader('Content-Type','image/svg+xml'); res.setHeader('Cache-Control','public, max-age=3600'); return res.end(readFileSync(join(__dirname,'favicon.svg'))); }

    if (req.method==='GET' && (path==='/login' || path==='/login.html')) {
      const s=(await currentSession(req)); if(s) return redirect(res,MANAGER_ONLY_ROLES.has(s.role)?'/manager':'/guide');
      return sendFile(res,'login.html');
    }
    if (req.method==='GET' && path==='/') {
      const s=(await currentSession(req)); if(!s)return redirect(res,'/login');
      return redirect(res,MANAGER_ONLY_ROLES.has(s.role)?'/manager':'/guide');
    }
    if (req.method==='GET' && (path==='/guide' || path==='/index.html')) {
      const s=(await currentSession(req)); if(!s)return redirect(res,'/login');
      if(s.role==='leader'&&!['home','shifts','availability','transport','tourReports','activity','reviews','materials','notices','calendar'].includes(url.searchParams.get('view'))) return redirect(res,'/manager');
      return sendFile(res,'index.html');
    }
    if (req.method==='GET' && (path==='/manager' || path==='/manager.html')) {
      const s=(await currentSession(req)); if(!s)return redirect(res,'/login');
      if(!MANAGER_ONLY_ROLES.has(s.role)){operationalLog('warn','rbac_denied',{...logUserContext(req,s),category:'role_restricted_page'});return html(res,403,`<!doctype html><meta charset="utf-8"><title>403</title><style>body{font-family:system-ui;padding:40px;background:#f5f7fb;color:#182230}a{color:#315fdb}</style><h1>403</h1><p>This page is restricted to managers and leaders.</p><p>このページは管理者・リーダー専用です。</p><a href="/guide">Back to GuidePay</a>`);}
      return sendFile(res,'manager.html');
    }
    if (req.method==='GET' && (path==='/accounts' || path==='/accounts.html')) {
      const s=(await currentSession(req)); if(!s)return redirect(res,'/login');
      if(s.role!=='manager') return redirect(res,s.role==='leader'?'/manager':'/guide');
      return sendFile(res,'accounts.html');
    }

    if (req.method==='POST' && path==='/api/auth/login') {
      const contentType=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
      if(contentType!=='application/json')return json(res,415,{error:'invalid_content_type'});
      const fetchSite=req.headers['sec-fetch-site'];
      const origin=req.headers.origin;
      // The reverse proxy must preserve Host; forwarded host values are not trusted.
      const expectedOrigin=new URL(`${requestIsSecure(req)?'https':'http'}://${req.headers.host}`).origin;
      if((fetchSite!==undefined&&!['same-origin','none'].includes(fetchSite))||
          (origin!==undefined&&origin!==expectedOrigin))return json(res,403,{error:'invalid_origin'});
      const body=await readJson(req); const email=String(body.email||'').trim().toLowerCase(); const password=String(body.password||'');
      const reservation=(await loginLimiter.reserve(clientIp(req),email));
      if(!reservation){operationalLog('warn','auth_failed',{route:path,method:req.method,category:'rate_limited'});return json(res,429,{error:'too_many_attempts'});}
      let user=(await db.prepare('SELECT * FROM users WHERE email=? COLLATE NOCASE').get(email));
      const verifiedHash=user?.password_hash;
      let verified=false;
      try { verified=Boolean(user?.is_active && await verifyPassword(password,verifiedHash)); }
      catch(error){if(error.code==='password_busy')(await loginLimiter.succeed(reservation));throw error;}
      // Re-read after async hashing: account reset/deactivation must win the race.
      user=user && (await db.prepare('SELECT * FROM users WHERE id=?').get(user.id));
      if(!verified || !user?.is_active || user.password_hash!==verifiedHash || user.email.toLowerCase()!==email){operationalLog('warn','auth_failed',{route:path,method:req.method,category:'invalid_credentials'});return json(res,401,{error:'invalid_credentials'});}
      (await loginLimiter.succeed(reservation));
      const sid=randomBytes(32).toString('hex'), csrf=randomBytes(24).toString('hex'), expires=Date.now()+SESSION_HOURS*3600*1000;
      (await db.prepare('INSERT INTO sessions(id,user_id,csrf_token,expires_at) VALUES(?,?,?,?)').run(sid,user.id,csrf,expires));
      const secure = requestIsSecure(req);
      res.setHeader('Set-Cookie',`guidepay_session=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS*3600}${secure?'; Secure':''}`);
      return json(res,200,{user:{id:user.id,email:user.email,displayName:user.display_name,role:user.role,companyId:user.company_id,permissions:ROLE_PERMISSIONS[user.role]||[],photoUrl:(await profilePhotoReference(user.id,user.company_id)),companyLogoUrl:(await companyLogoSnapshot(user.company_id)).logoUrl}});
    }
    if (req.method==='GET' && path==='/api/auth/me') {
      const s=(await requireAuth(req,res)); if(!s)return; return json(res,200,(await safeUser(s)));
    }
    if(path==='/api/preferences/text-size'&&req.method==='GET'){
      const s=(await requireAuth(req,res));if(!s)return;const row=(await db.prepare('SELECT text_size FROM user_preferences WHERE user_id=?').get(s.id));return json(res,200,{textSize:row?.text_size||'default'});
    }
    if(path==='/api/preferences/text-size'&&req.method==='PUT'){
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;const b=await readJson(req),textSize=String(b.textSize||'');if(!['default','large','extra_large'].includes(textSize))return json(res,400,{error:'invalid_text_size'});
      const beforeRow=(await db.prepare('SELECT language,text_size FROM user_preferences WHERE user_id=?').get(s.id));const before=beforeRow?.text_size||'default';const language=beforeRow?.language||'ja';(await db.prepare(`INSERT INTO user_preferences(user_id,language,text_size) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET text_size=excluded.text_size,updated_at=CURRENT_TIMESTAMP`).run(s.id,language,textSize));(await writeAudit(s.company_id,s.id,'user_preferences.text_size','user',s.id,{textSize:before},{textSize}));return json(res,200,{textSize});
    }
    if(path==='/api/preferences'&&req.method==='GET'){
      const s=(await requireAuth(req,res));if(!s)return;const row=(await db.prepare('SELECT accent,hide_completed_training FROM user_preferences WHERE user_id=?').get(s.id));
      const hideCompletedTraining=(await hideCompletedTrainingExplicit(s.id))?Boolean(row?.hide_completed_training):(await hideCompletedTrainingDefault(s.company_id,s.id,s.role));
      return json(res,200,{preferences:{accent:row?.accent||'#315fdb',hideCompletedTraining}});
    }
    if(path==='/api/preferences'&&req.method==='PUT'){
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;const b=await readJson(req),current=(await db.prepare('SELECT language,text_size,accent,hide_completed_training FROM user_preferences WHERE user_id=?').get(s.id));
      const effectiveBefore=(await hideCompletedTrainingExplicit(s.id))?Boolean(current?.hide_completed_training):(await hideCompletedTrainingDefault(s.company_id,s.id,s.role));
      const accent=b.accent===undefined?(current?.accent||'#315fdb'):String(b.accent).trim().toLowerCase(),hideCompletedTraining=b.hideCompletedTraining===undefined?effectiveBefore:b.hideCompletedTraining;
      if(!/^#[0-9a-f]{6}$/.test(accent)||typeof hideCompletedTraining!=='boolean')return json(res,400,{error:'invalid_preferences'});
      const before={accent:current?.accent||'#315fdb',hideCompletedTraining:effectiveBefore};
      (await db.prepare(`INSERT INTO user_preferences(user_id,language,text_size,accent,hide_completed_training) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET accent=excluded.accent,hide_completed_training=excluded.hide_completed_training,updated_at=CURRENT_TIMESTAMP`).run(s.id,current?.language||'ja',current?.text_size||'default',accent,hideCompletedTraining?1:0));
      const preferences={accent,hideCompletedTraining};(await writeAudit(s.company_id,s.id,b.hideCompletedTraining===undefined?'user_preferences.accent':'user_preferences.display','user',s.id,before,preferences));return json(res,200,{preferences});
    }
    if (req.method==='POST' && path==='/api/auth/logout') {
      const s=(await requireAuth(req,res)); if(!s)return; if(!requireCsrf(req,res,s))return;
      (await db.prepare('DELETE FROM sessions WHERE id=?').run(s.sid));
      res.setHeader('Set-Cookie','guidepay_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
      return json(res,200,{ok:true});
    }

    if (path==='/api/profile' && req.method==='GET') {
      const s=(await requirePermission(req,res,'profile:manage_self'));if(!s)return;
      return json(res,200,{profile:(await profileSnapshot(s.id,s.company_id))});
    }
    if (path==='/api/profile' && req.method==='PATCH') {
      const s=(await requirePermission(req,res,'profile:manage_self'));if(!s||!requireCsrf(req,res,s))return;
      const b=await readJson(req),current=(await profileSnapshot(s.id,s.company_id));
      const fullName=b.fullName===undefined?current.fullName:String(b.fullName).trim();
      const displayInput=b.displayName===undefined?current.displayName:String(b.displayName).trim();
      const displayName=displayInput||fullName;
      const email=b.email===undefined?current.email:String(b.email).trim().toLowerCase();
      const language=b.language===undefined?current.language:String(b.language);
      const textSize=b.textSize===undefined?current.textSize:String(b.textSize);
      if(!fullName||fullName.length>120||!displayName||displayName.length>120||!validProfileEmail(email)||!['en','ja'].includes(language)||!['default','large','extra_large'].includes(textSize))return json(res,400,{error:'invalid_profile'});
      const emailOwner=(await db.prepare('SELECT id,company_id FROM users WHERE email=? COLLATE NOCASE AND id<>?').get(email,s.id));
      if(emailOwner)return json(res,409,{error:'email_exists'});
      const existingStaff=(await staffRecordForUser(s.company_id,s.id));
      const staffConflict=(await db.prepare('SELECT id FROM staff_records WHERE company_id=? AND display_name=? AND id<>?').get(s.company_id,displayName,existingStaff?.staffId??0));
      if(staffConflict)return json(res,409,{error:'staff_name_conflict'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        (await db.prepare('UPDATE users SET full_name=?,display_name=?,email=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?').run(fullName,displayName,email,s.id,s.company_id));
        (await db.prepare(`INSERT INTO user_preferences(user_id,language,text_size) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET language=excluded.language,text_size=excluded.text_size,updated_at=CURRENT_TIMESTAMP`).run(s.id,language,textSize));
        if(existingStaff)(await db.prepare('UPDATE staff_records SET display_name=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?').run(displayName,existingStaff.staffId,s.company_id));
        (await writeAudit(s.company_id,s.id,'profile.update','user',s.id,current,(await profileSnapshot(s.id,s.company_id))));
        (await db.exec('COMMIT'));
      }catch(error){try{(await db.exec('ROLLBACK'));}catch{};if(String(error).includes('UNIQUE'))return json(res,409,{error:'email_exists'});throw error;}
      return json(res,200,{profile:(await profileSnapshot(s.id,s.company_id))});
    }
    if (path==='/api/profile/password' && req.method==='POST') {
      const s=(await requirePermission(req,res,'profile:manage_self'));if(!s||!requireCsrf(req,res,s))return;
      const b=await readJson(req),currentPassword=String(b.currentPassword||''),newPassword=String(b.newPassword||''),confirmPassword=String(b.confirmPassword||'');
      if(newPassword!==confirmPassword)return json(res,400,{error:'password_confirmation_mismatch'});
      if(newPassword.length<10||newPassword.length>256)return json(res,400,{error:'invalid_password'});
      const user=(await db.prepare('SELECT password_hash FROM users WHERE id=? AND company_id=?').get(s.id,s.company_id));
      if(!user||!await verifyPassword(currentPassword,user.password_hash))return json(res,401,{error:'current_password_invalid'});
      if(!(await currentSession(req))||(await db.prepare('SELECT password_hash FROM users WHERE id=? AND company_id=?').get(s.id,s.company_id))?.password_hash!==user.password_hash)return json(res,401,{error:'current_password_invalid'});
      (await db.exec('BEGIN IMMEDIATE'));try{
        (await db.prepare('UPDATE users SET password_hash=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?').run(hashPassword(newPassword),s.id,s.company_id));
        (await db.prepare('DELETE FROM sessions WHERE user_id=? AND id<>?').run(s.id,s.sid));
        (await writeAudit(s.company_id,s.id,'profile.password_change','user',s.id,null,{passwordChanged:true,otherSessionsRevoked:true}));(await db.exec('COMMIT'));
      }catch(error){try{(await db.exec('ROLLBACK'));}catch{};throw error;}
      return json(res,200,{ok:true});
    }
    if (path==='/api/profile/photo') {
      const s=(await requirePermission(req,res,'profile:manage_self'));if(!s)return;
      const profile=(await db.prepare('SELECT photo_file_id FROM staff_profiles WHERE user_id=? AND company_id=?').get(s.id,s.company_id));
      const previous=(await profilePhotoFileRow(s.company_id,profile?.photo_file_id));
      if(req.method==='GET')return (await sendStoredImage(res,previous,profilePhotoStoragePath));
      if(!requireCsrf(req,res,s))return;
      if(req.method==='DELETE'){
        if(!previous)return json(res,404,{error:'not_found'});
        (await db.exec('BEGIN IMMEDIATE'));try{(await db.prepare('UPDATE staff_profiles SET photo_file_id=NULL,updated_at=CURRENT_TIMESTAMP WHERE user_id=? AND company_id=?').run(s.id,s.company_id));; /* Old file locator retained until remote cleanup succeeds. */(await writeAudit(s.company_id,s.id,'profile.photo_remove','user',s.id,{fileId:Number(previous.id)},null));(await db.exec('COMMIT'));}catch(error){try{(await db.exec('ROLLBACK'));}catch{};throw error;}
        (await removeProfilePhotoFile(previous.company_id,previous.storage_key));return json(res,200,{photo:null});
      }
      if(req.method==='POST'){
        const length=Number(req.headers['content-length']);if(Number.isFinite(length)&&length>PROFILE_PHOTO_MAX_BYTES)return json(res,413,{error:'profile_photo_too_large'});
        let bytes;try{bytes=await readBinaryBody(req,PROFILE_PHOTO_MAX_BYTES);}catch(error){if(error?.receiptError==='receipt_too_large')return json(res,413,{error:'profile_photo_too_large'});throw error;}
        const declaredType=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();if(!validateProfilePhotoBytes(bytes,declaredType))return json(res,415,{error:'profile_photo_type_rejected'});
        const key=profilePhotoStorageKey(declaredType),name=profilePhotoFilename(req.headers['x-filename'],declaredType);let written=false;
        try{(await writeProfilePhotoFile(s.company_id,key,bytes));written=true;(await db.exec('BEGIN IMMEDIATE'));try{const inserted=(await db.prepare('INSERT INTO files(company_id,owner_user_id,storage_key,original_name,mime_type,size_bytes,purpose) VALUES(?,?,?,?,?,?,?)').run(s.company_id,s.id,key,name,declaredType,bytes.length,PROFILE_PHOTO_PURPOSE));const fileId=Number(inserted.lastInsertRowid);(await db.prepare(`INSERT INTO staff_profiles(user_id,company_id,photo_file_id) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET photo_file_id=excluded.photo_file_id,updated_at=CURRENT_TIMESTAMP`).run(s.id,s.company_id,fileId));if(previous); /* Old file locator retained until remote cleanup succeeds. */(await writeAudit(s.company_id,s.id,previous?'profile.photo_replace':'profile.photo_upload','user',s.id,previous?{fileId:Number(previous.id)}:null,{fileId,mimeType:declaredType,sizeBytes:bytes.length}));(await db.exec('COMMIT'));}catch(error){try{(await db.exec('ROLLBACK'));}catch{};throw error;}}catch(error){if(written)(await removeProfilePhotoFile(s.company_id,key));throw error;}
        if(previous)(await removeProfilePhotoFile(previous.company_id,previous.storage_key));return json(res,200,{photo:{url:'/api/profile/photo',mimeType:declaredType,sizeBytes:bytes.length}});
      }
    }
    if (path.startsWith('/api/profile/photos/') && req.method==='GET') {
      const s=(await requireAuth(req,res));if(!s)return;
      const userId=Number(path.slice('/api/profile/photos/'.length));
      if(!Number.isSafeInteger(userId)||userId<1)return json(res,404,{error:'not_found'});
      const target=(await db.prepare('SELECT company_id FROM users WHERE id=?').get(userId));
      if(!target||Number(target.company_id)!==Number(s.company_id))return json(res,404,{error:'not_found'});
      const fileId=(await db.prepare('SELECT photo_file_id FROM staff_profiles WHERE user_id=? AND company_id=?').get(userId,s.company_id))?.photo_file_id;
      return (await sendStoredImage(res,(await profilePhotoFileRow(s.company_id,fileId)),profilePhotoStoragePath));
    }
    if (path==='/api/company/logo') {
      const s=(await requireAuth(req,res));if(!s)return;const fileId=(await getCompanyLogoFileId(s.company_id)),previous=(await companyLogoFileRow(s.company_id,fileId));
      if(req.method==='GET')return (await sendStoredImage(res,previous,companyLogoStoragePath));
      if(s.role!=='manager')return json(res,403,{error:'forbidden'});if(!requireCsrf(req,res,s))return;
      if(req.method==='DELETE'){
        if(!previous)return json(res,404,{error:'not_found'});(await db.exec('BEGIN IMMEDIATE'));try{(await db.prepare("DELETE FROM company_settings WHERE company_id=? AND key='company_logo_file_id'").run(s.company_id));; /* Old file locator retained until remote cleanup succeeds. */(await writeAudit(s.company_id,s.id,'company.logo_remove','company',s.company_id,{fileId:Number(previous.id)},null));(await db.exec('COMMIT'));}catch(error){try{(await db.exec('ROLLBACK'));}catch{};throw error;}(await removeCompanyLogoFile(previous.company_id,previous.storage_key));return json(res,200,{logo:null});
      }
      if(req.method==='POST'){
        const length=Number(req.headers['content-length']);if(Number.isFinite(length)&&length>COMPANY_LOGO_MAX_BYTES)return json(res,413,{error:'company_logo_too_large'});let bytes;try{bytes=await readBinaryBody(req,COMPANY_LOGO_MAX_BYTES);}catch(error){if(error?.receiptError==='receipt_too_large')return json(res,413,{error:'company_logo_too_large'});throw error;}
        const declaredType=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();if(!validateCompanyLogoBytes(bytes,declaredType))return json(res,415,{error:'company_logo_type_rejected'});const key=companyLogoStorageKey(declaredType),name=companyLogoFilename(req.headers['x-filename'],declaredType);let written=false;
        try{(await writeCompanyLogoFile(s.company_id,key,bytes));written=true;(await db.exec('BEGIN IMMEDIATE'));try{const inserted=(await db.prepare('INSERT INTO files(company_id,owner_user_id,storage_key,original_name,mime_type,size_bytes,purpose) VALUES(?,?,?,?,?,?,?)').run(s.company_id,s.id,key,name,declaredType,bytes.length,COMPANY_LOGO_PURPOSE));const newId=Number(inserted.lastInsertRowid);(await db.prepare(`INSERT INTO company_settings(company_id,key,value,visibility,updated_by) VALUES(?,'company_logo_file_id',?,'public',?) ON CONFLICT(company_id,key) DO UPDATE SET value=excluded.value,visibility='public',updated_by=excluded.updated_by,version=company_settings.version+1,updated_at=CURRENT_TIMESTAMP`).run(s.company_id,String(newId),s.id));if(previous); /* Old file locator retained until remote cleanup succeeds. */(await writeAudit(s.company_id,s.id,previous?'company.logo_replace':'company.logo_upload','company',s.company_id,previous?{fileId:Number(previous.id)}:null,{fileId:newId,mimeType:declaredType,sizeBytes:bytes.length}));(await db.exec('COMMIT'));}catch(error){try{(await db.exec('ROLLBACK'));}catch{};throw error;}}catch(error){if(written)(await removeCompanyLogoFile(s.company_id,key));throw error;}
        if(previous)(await removeCompanyLogoFile(previous.company_id,previous.storage_key));return json(res,200,{logo:{url:'/api/company/logo',mimeType:declaredType,sizeBytes:bytes.length}});
      }
    }
    if(path==='/api/company/branding'&&req.method==='GET'){
      const s=(await requireAuth(req,res));if(!s)return;return json(res,200,{branding:(await companyLogoSnapshot(s.company_id))});
    }

    // Part 16 Task 1: fixed-quarter review cycle foundation.
    if (req.method==='GET' && path==='/api/review-cycles') {
      const s=(await requirePermission(req,res,'review_cycles:manage')); if(!s)return;
      const rows=(await db.prepare('SELECT * FROM review_cycles WHERE company_id=? ORDER BY period_start DESC,id DESC').all(s.company_id));
      return json(res,200,{cycles:(await mapAsync(rows, async row=>(await serializeReviewCycle(row))))});
    }
    if (req.method==='POST' && path==='/api/review-cycles') {
      const s=(await requirePermission(req,res,'review_cycles:manage')); if(!s||!requireCsrf(req,res,s))return;
      const b=await readJson(req), guideId=Number(b.guideId), quarterKey=String(b.quarterKey||''), q=reviewQuarterForDate(tokyoDateString());
      if (!Number.isSafeInteger(guideId)||quarterKey!==q.quarterKey) return json(res,400,{error:'current_quarter_required'});
      const guide=(await db.prepare("SELECT id,role,is_active FROM users WHERE id=? AND company_id=? AND role IN ('guide','training_guide')").get(guideId,s.company_id));
      if(!guide||!guide.is_active)return json(res,400,{error:'active_guide_required'});
      try {
        (await db.exec('BEGIN IMMEDIATE'));
        const r=(await db.prepare('INSERT INTO review_cycles(company_id,guide_id,manager_id,quarter_key,period_start,period_end) VALUES(?,?,?,?,?,?)').run(s.company_id,guideId,s.id,q.quarterKey,q.periodStart,q.periodEnd));
        const row=(await getReviewCycle(s.company_id,Number(r.lastInsertRowid))); (await writeAudit(s.company_id,s.id,'review_cycle.create','review_cycle',row.id,null,reviewCycleAuditSnapshot(row)));
        (await db.exec('COMMIT'));
        return json(res,201,{cycle:(await serializeReviewCycle(row))});
      } catch(e) {
        try { (await db.exec('ROLLBACK')); } catch {}
        if(String(e).includes('UNIQUE'))return json(res,409,{error:'duplicate_cycle'});
        throw e;
      }
    }
    const meetingItem=path.match(/^\/api\/review-cycles\/(\d+)\/meeting$/);
    if(meetingItem && req.method==='POST') { const s=(await requirePermission(req,res,'review_cycles:manage')); if(!s||!requireCsrf(req,res,s))return; const row=(await getReviewCycle(s.company_id,Number(meetingItem[1]))); if(!row)return json(res,404,{error:'not_found'}); if(row.status==='completed')return json(res,409,{error:'cycle_terminal'}); const b=await readJson(req),expected=Number(b.expectedVersion); if(!Number.isInteger(expected)||expected<=0)return json(res,400,{error:'expected_version_required'}); if(expected!==Number(row.version))return json(res,409,{error:'version_conflict',current:(await serializeReviewCycle(row))}); let date=null; try { if(b.meetingDate!==null&&b.meetingDate!==undefined&&String(b.meetingDate)!=='')date=reviewMeetingDate(b.meetingDate); } catch { return json(res,400,{error:'invalid_meeting_date'}); } const completed=b.completed===true; if(completed&&!date)return json(res,400,{error:'meeting_date_required'}); const notes=b.meetingNotes===null?null:String(b.meetingNotes===undefined?'':b.meetingNotes).trim().slice(0,10000)||null; (await db.exec('BEGIN IMMEDIATE')); try { const r=(await db.prepare("UPDATE review_cycles SET meeting_date=?,meeting_notes=?,meeting_completed_at=?,meeting_completed_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND status<>'completed' AND version=?").run(date,notes,completed?new Date().toISOString():null,completed?s.id:null,row.id,s.company_id,expected)); if(Number(r.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});} const after=(await getReviewCycle(s.company_id,row.id)); (await writeAudit(s.company_id,s.id,'review_meeting.update','review_meeting',row.id, {version:expected,completed:Boolean(row.meeting_completed_at),hasMeetingDate:Boolean(row.meeting_date),hasNotes:Boolean(row.meeting_notes)}, {version:Number(after.version),completed,hasMeetingDate:Boolean(after.meeting_date),hasNotes:Boolean(after.meeting_notes)})); (await db.exec('COMMIT')); return json(res,200,{cycle:(await serializeReviewCycle(after))}); } catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;} }
    const evaluationItem=path.match(/^\/api\/review-cycles\/(\d+)\/evaluation$/);
    if(evaluationItem && req.method==='GET') { const s=(await requirePermission(req,res,'review_cycles:manage')); if(!s)return; const row=(await getReviewCycle(s.company_id,Number(evaluationItem[1]))); if(!row)return json(res,404,{error:'not_found'}); const ev=(await db.prepare('SELECT * FROM review_evaluations WHERE cycle_id=?').get(row.id)); return json(res,200,{evaluation:reviewEvaluationPublic(ev)}); }
    if(evaluationItem && req.method==='PUT') { const s=(await requirePermission(req,res,'review_cycles:evaluate')); if(!s||!requireCsrf(req,res,s))return; const row=(await getReviewCycle(s.company_id,Number(evaluationItem[1]))); if(!row)return json(res,404,{error:'not_found'}); if(row.status==='completed')return json(res,409,{error:'cycle_terminal'}); const b=await readJson(req),expected=Number(b.expectedVersion); if(!Number.isInteger(expected)||expected<=0)return json(res,400,{error:'expected_version_required'}); const rating=b.rating===null||b.rating===undefined?null:Number(b.rating); const summary=String(b.summary||'').trim().slice(0,10000); if(rating!==null&&(!Number.isInteger(rating)||rating<1||rating>5))return json(res,400,{error:'invalid_rating'}); if(!summary)return json(res,400,{error:'summary_required'}); const nextSteps=b.nextSteps===undefined?null:String(b.nextSteps||'').trim().slice(0,10000)||null; (await db.exec('BEGIN IMMEDIATE')); try { const locked=(await getReviewCycle(s.company_id,row.id)); if(!locked||locked.status==='completed'||Number(locked.version)!==expected){const current=locked?(await serializeReviewCycle(locked)):null;(await db.exec('ROLLBACK'));return json(res,409,{error:locked?.status==='completed'?'cycle_terminal':'version_conflict',...(current?{current}:{})});} const existing=(await db.prepare('SELECT * FROM review_evaluations WHERE cycle_id=?').get(locked.id)); let ev; if(existing){const r=(await db.prepare('UPDATE review_evaluations SET rating=?,summary=?,next_steps=?,submitted_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE cycle_id=? AND version=?').run(rating,summary,nextSteps,locked.id,Number(existing.version))); if(Number(r.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});} } else { const r=(await db.prepare('INSERT INTO review_evaluations(cycle_id,manager_id,rating,summary,next_steps,submitted_at) VALUES(?,?,?,?,?,CURRENT_TIMESTAMP)').run(locked.id,s.id,rating,summary,nextSteps)); if(Number(r.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});} } const cycleUpdate=(await db.prepare('UPDATE review_cycles SET version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND version=?').run(locked.id,s.company_id,expected)); if(Number(cycleUpdate.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});} ev=(await db.prepare('SELECT * FROM review_evaluations WHERE cycle_id=?').get(locked.id)); (await writeAudit(s.company_id,s.id,existing?'review_evaluation.update':'review_evaluation.create','review_evaluation',locked.id,existing?{version:Number(existing.version)}:{}, {version:Number(ev.version),cycleId:locked.id,hasSummary:Boolean(summary),rating})); (await db.exec('COMMIT')); return json(res,200,{evaluation:reviewEvaluationPublic(ev),cycle:(await serializeReviewCycle((await getReviewCycle(s.company_id,locked.id))))}); } catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;} }
    const snapshotItem=path.match(/^\/api\/review-cycles\/(\d+)\/snapshot$/);
    if(snapshotItem && req.method==='GET') {
      const s=(await requireAuth(req,res)); if(!s)return;
      const id=Number(snapshotItem[1]);
      const row=s.role==='manager'?(await getReviewCycle(s.company_id,id)):(await cycleForGuide(id,s));
      if(!row||row.status!=='completed')return json(res,404,{error:'not_found'});
      const snapshot=(await db.prepare('SELECT * FROM review_snapshots WHERE cycle_id=?').get(row.id));
      if(!snapshot)return json(res,404,{error:'not_found'});
      return json(res,200,{snapshot:reviewSnapshotPublic(snapshot)});
    }

    const reviewCycleItem=path.match(/^\/api\/review-cycles\/(\d+)$/);
    if(reviewCycleItem && req.method==='GET') {
      const s=(await requireAuth(req,res)); if(!s)return;
      const row=s.role==='manager'?(await getReviewCycle(s.company_id,Number(reviewCycleItem[1]))):(await cycleForGuide(Number(reviewCycleItem[1]),s)); if(!row)return json(res,404,{error:'not_found'});
      return json(res,200,{cycle:(await serializeReviewCycle(row,{guideView:s.role!=='manager'}))});
    }
    if(reviewCycleItem && (req.method==='PATCH'||req.method==='DELETE')) {
      const s=(await requirePermission(req,res,'review_cycles:manage')); if(!s||!requireCsrf(req,res,s))return;
      const row=(await getReviewCycle(s.company_id,Number(reviewCycleItem[1]))); if(!row)return json(res,404,{error:'not_found'});
      if(row.status==='completed')return json(res,409,{error:'cycle_terminal'});
      const b=await readJson(req), expectedVersion=Number(b.expectedVersion);
      if(!Number.isInteger(expectedVersion)||expectedVersion<=0)return json(res,400,{error:'expected_version_required'});
      if(expectedVersion!==Number(row.version))return json(res,409,{error:'version_conflict',current:(await serializeReviewCycle(row))});
      if(req.method==='DELETE')return json(res,409,{error:'cycle_delete_not_allowed'});
      let meetingDate;
      try { meetingDate=b.meetingDate===undefined?row.meeting_date:(b.meetingDate===null||b.meetingDate===''?null:reviewMeetingDate(b.meetingDate)); }
      catch(e) { return json(res,400,{error:'invalid_meeting_date'}); }
      const meetingNotes=b.meetingNotes===undefined?row.meeting_notes:String(b.meetingNotes||'').slice(0,10000)||null;
      (await db.exec('BEGIN IMMEDIATE'));
      try {
        const result=(await db.prepare('UPDATE review_cycles SET meeting_date=?,meeting_notes=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND version=?').run(meetingDate,meetingNotes,row.id,s.company_id,expectedVersion));
        if(Number(result.changes)!==1) {
          const latest=(await getReviewCycle(s.company_id,row.id));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',current:(await serializeReviewCycle(latest))});
        }
        const after=(await getReviewCycle(s.company_id,row.id));
        (await writeAudit(s.company_id,s.id,'review_cycle.update','review_cycle',row.id,reviewCycleAuditSnapshot(row),reviewCycleAuditSnapshot(after)));
        (await db.exec('COMMIT'));
        return json(res,200,{cycle:(await serializeReviewCycle(after))});
      } catch(e) {
        try { (await db.exec('ROLLBACK')); } catch {}
        throw e;
      }
    }
    const transitionItem=path.match(/^\/api\/review-cycles\/(\d+)\/transition$/);
    if(transitionItem && req.method==='POST') {
      const s=(await requirePermission(req,res,'review_cycles:manage')); if(!s||!requireCsrf(req,res,s))return;
      const row=(await getReviewCycle(s.company_id,Number(transitionItem[1]))); if(!row)return json(res,404,{error:'not_found'});
      const b=await readJson(req), expectedVersion=Number(b.expectedVersion), next=String(b.status||'');
      if(!Number.isInteger(expectedVersion)||expectedVersion<=0)return json(res,400,{error:'expected_version_required'});
      if(expectedVersion!==Number(row.version))return json(res,409,{error:'version_conflict',current:(await serializeReviewCycle(row))});
      const allowed={draft:'in_progress',in_progress:'ready_for_review',ready_for_review:'completed'};
      if(allowed[row.status]!==next)return json(res,400,{error:'invalid_transition'});
      if(next==='in_progress') { const guide=(await db.prepare('SELECT is_active FROM users WHERE id=? AND company_id=?').get(row.guide_id,s.company_id)); if(row.quarter_key!==reviewQuarterForDate(tokyoDateString()).quarterKey||!guide||!guide.is_active)return json(res,400,{error:'current_active_guide_required'}); }
      if(next==='ready_for_review' && tokyoDateString()<row.period_end)return json(res,400,{error:'quarter_not_ended'});
      if(next==='completed') { const ev=(await db.prepare('SELECT summary FROM review_evaluations WHERE cycle_id=?').get(row.id)); if(!row.meeting_completed_at||!ev||!String(ev.summary||'').trim())return json(res,400,{error:'completion_prerequisites_required'}); }
      const completedAt=next==='completed'?new Date().toISOString():null;
      (await db.exec('BEGIN IMMEDIATE'));
      try {
        const result=(await db.prepare("UPDATE review_cycles SET status=?,completed_at=COALESCE(?,completed_at),completed_by=COALESCE(?,completed_by),updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND version=?").run(next,completedAt,next==='completed'?s.id:null,row.id,s.company_id,expectedVersion));
        if(Number(result.changes)!==1) {
          const latest=(await getReviewCycle(s.company_id,row.id));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',current:(await serializeReviewCycle(latest))});
        }
        const after=(await getReviewCycle(s.company_id,row.id));
        let snapshot=null;
        if(next==='completed') { const metrics=(await computeReviewSnapshot(after)); const sr=(await db.prepare('INSERT INTO review_snapshots(cycle_id,cutoff_date,working_days,working_hours,review_count,one_star_count,two_star_count,three_star_count,four_star_count,five_star_count,guest_denominator,review_numerator,collection_rate,customer_conversations,extension_count,extension_minutes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(after.id,metrics.cutoff_date,metrics.working_days,metrics.working_hours,metrics.review_count,metrics.one_star_count,metrics.two_star_count,metrics.three_star_count,metrics.four_star_count,metrics.five_star_count,metrics.guest_denominator,metrics.review_numerator,metrics.collection_rate,metrics.customer_conversations,metrics.extension_count,metrics.extension_minutes)); snapshot=reviewSnapshotPublic((await db.prepare('SELECT * FROM review_snapshots WHERE id=?').get(Number(sr.lastInsertRowid)))); (await writeAudit(s.company_id,s.id,'review_snapshot.create','review_snapshot',after.id,null,{cycleId:after.id,cutoffDate:metrics.cutoff_date,reviewCount:metrics.review_count})); }
        (await writeAudit(s.company_id,s.id,'review_cycle.transition','review_cycle',row.id,reviewCycleAuditSnapshot(row),reviewCycleAuditSnapshot(after)));
        (await notifyReviewCycleTransition(s.company_id,after,next,s.id));
        (await db.exec('COMMIT'));
        return json(res,200,{cycle:(await serializeReviewCycle(after)),...(snapshot?{snapshot}: {})});
      } catch(e) {
        try { (await db.exec('ROLLBACK')); } catch {}
        throw e;
      }
    }
    if (req.method==='GET' && path==='/api/my/review-cycles') {
      const s=(await requirePermission(req,res,'review_cycles:view_self')); if(!s)return;
      const rows=(await db.prepare('SELECT * FROM review_cycles WHERE company_id=? AND guide_id=? ORDER BY period_start DESC,id DESC').all(s.company_id,s.id));
      return json(res,200,{cycles:(await mapAsync(rows, async row=>(await serializeReviewCycle(row,{guideView:true}))))});
    }
    const myEvaluationItem=path.match(/^\/api\/my\/review-cycles\/(\d+)\/evaluation$/);
    if(myEvaluationItem && req.method==='GET') { const s=(await requirePermission(req,res,'review_cycles:view_self')); if(!s)return; const row=(await cycleForGuide(Number(myEvaluationItem[1]),s)); if(!row)return json(res,404,{error:'not_found'}); if(row.status!=='completed')return json(res,404,{error:'not_found'}); return json(res,200,{evaluation:reviewEvaluationPublic((await db.prepare('SELECT * FROM review_evaluations WHERE cycle_id=?').get(row.id)),true)}); }
    const myReviewItem=path.match(/^\/api\/my\/review-cycles\/(\d+)$/);
    if(myReviewItem && req.method==='GET') {
      const s=(await requirePermission(req,res,'review_cycles:view_self')); if(!s)return;
      const row=(await db.prepare('SELECT * FROM review_cycles WHERE company_id=? AND guide_id=? AND id=?').get(s.company_id,s.id,Number(myReviewItem[1]))); if(!row)return json(res,404,{error:'not_found'});
      return json(res,200,{cycle:(await serializeReviewCycle(row,{guideView:true}))});
    }
    // Part 16 Task 2: goals, guide contributions, and private reflection.
    const reviewGoalsItem=path.match(/^\/api\/review-cycles\/(\d+)\/goals$/);
    const reviewGoalItem=path.match(/^\/api\/review-goals\/(\d+)$/);
    const myContributionsItem=path.match(/^\/api\/my\/review-cycles\/(\d+)\/contributions$/);
    const myContributionItem=path.match(/^\/api\/my\/review-contributions\/(\d+)$/);
    const myReflectionItem=path.match(/^\/api\/my\/review-cycles\/(\d+)\/reflection$/);
    const goalPublic=row=>({id:Number(row.id),cycleId:Number(row.cycle_id),type:row.goal_type,title:row.title,targetValue:row.target_value===null?null:Number(row.target_value),unit:row.unit||null,targetText:row.target_text||null,sortOrder:Number(row.sort_order||0),version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at});
    const contributionPublic=row=>({id:Number(row.id),cycleId:Number(row.cycle_id),goalId:row.goal_id===null?null:Number(row.goal_id),guideId:Number(row.guide_id),contributionDate:row.contribution_date,note:row.note,progressValue:row.progress_value===null?null:Number(row.progress_value),evidenceFileId:row.evidence_file_id===null?null:Number(row.evidence_file_id),version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at});
    const validReviewDate=value=>{const v=String(value||'');if(!/^\d{4}-\d{2}-\d{2}$/.test(v))return false;const [y,m,d]=v.split('-').map(Number);const ms=Date.UTC(y,m-1,d);return Number.isFinite(ms)&&new Date(ms).toISOString().slice(0,10)===v;};
    async function cycleForGuide(id,s){return (await db.prepare('SELECT * FROM review_cycles WHERE id=? AND company_id=? AND guide_id=?').get(id,s.company_id,s.id));}
    if(reviewGoalsItem && req.method==='GET') {
      const s=(await requireAuth(req,res)); if(!s)return;
      const id=Number(reviewGoalsItem[1]); const row=(hasPermission(s,'review_cycles:manage')||hasPermission(s,'review_goals:manage'))?(await getReviewCycle(s.company_id,id)):(await cycleForGuide(id,s));
      if(!row)return json(res,404,{error:'not_found'});
      const goals=(await db.prepare('SELECT * FROM review_goals WHERE cycle_id=? ORDER BY sort_order,id').all(id));
      return json(res,200,{goals:goals.map(goalPublic)});
    }
    if(reviewGoalsItem && req.method==='POST') {
      const s=(await requireAuth(req,res)); if(!s||!requireCsrf(req,res,s))return;
      if(!hasPermission(s,'review_cycles:manage')&&!hasPermission(s,'review_goals:manage'))return json(res,403,{error:'forbidden'});
      const cycle=(await getReviewCycle(s.company_id,Number(reviewGoalsItem[1]))); if(!cycle)return json(res,404,{error:'not_found'});
      if(cycle.status!=='draft')return json(res,409,{error:'cycle_locked'});
      const b=await readJson(req), hasExpectedVersion=Object.prototype.hasOwnProperty.call(b,'expectedVersion'), expectedVersion=Number(b.expectedVersion), type=String(b.type||b.goalType||''), title=String(b.title||'').trim(); if(hasExpectedVersion&&(!Number.isSafeInteger(expectedVersion)||expectedVersion<=0||expectedVersion!==Number(cycle.version)))return json(res,409,{error:'version_conflict'});
      if(!['numeric','qualitative'].includes(type)||!title)return json(res,400,{error:'invalid_goal'});
      let targetValue=null,unit=null,targetText=null;
      if(type==='numeric') { targetValue=Number(b.targetValue); unit=String(b.unit||'').trim(); if(!Number.isFinite(targetValue)||targetValue<0||!unit)return json(res,400,{error:'invalid_numeric_goal'}); }
      else { targetText=String(b.targetText||'').trim(); if(!targetText)return json(res,400,{error:'invalid_qualitative_goal'}); }
      try { (await db.exec('BEGIN IMMEDIATE')); const locked=(await getReviewCycle(s.company_id,cycle.id)); if(!locked||locked.status!=='draft'||(hasExpectedVersion&&Number(locked.version)!==expectedVersion)){(await db.exec('ROLLBACK'));return json(res,409,{error:hasExpectedVersion?'version_conflict':'cycle_locked'});} const r=(await db.prepare('INSERT INTO review_goals(cycle_id,goal_type,title,target_value,unit,target_text,sort_order) VALUES(?,?,?,?,?,?,?)').run(locked.id,type,title,targetValue,unit,targetText,Number(b.sortOrder)||0)); const row=(await db.prepare('SELECT * FROM review_goals WHERE id=?').get(Number(r.lastInsertRowid))); if(hasExpectedVersion){const bumped=(await db.prepare('UPDATE review_cycles SET version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status=\'draft\' AND version=?').run(cycle.id,s.company_id,expectedVersion)); if(Number(bumped.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}} (await writeAudit(s.company_id,s.id,'review_goal.create','review_goal',row.id,null,{type,version:Number(row.version),cycleId:cycle.id})); (await db.exec('COMMIT')); return json(res,201,{goal:goalPublic(row)}); } catch(e) { try{(await db.exec('ROLLBACK'))}catch{}; throw e; }
    }
    if(reviewGoalItem && (req.method==='PATCH'||req.method==='DELETE')) {
      const s=(await requireAuth(req,res)); if(!s||!requireCsrf(req,res,s))return;
      if(!hasPermission(s,'review_cycles:manage')&&!hasPermission(s,'review_goals:manage'))return json(res,403,{error:'forbidden'});
      const id=Number(reviewGoalItem[1]); const row=(await db.prepare('SELECT g.*,c.company_id,c.status FROM review_goals g JOIN review_cycles c ON c.id=g.cycle_id WHERE g.id=? AND c.company_id=?').get(id,s.company_id)); if(!row)return json(res,404,{error:'not_found'});
      if(row.status!=='draft')return json(res,409,{error:'cycle_locked'}); const b=await readJson(req), expected=Number(b.expectedVersion); if(!Number.isInteger(expected)||expected<=0)return json(res,400,{error:'expected_version_required'}); if(expected!==Number(row.version))return json(res,409,{error:'version_conflict',current:{goal:goalPublic(row)}});
      if(req.method==='DELETE') { (await db.exec('BEGIN IMMEDIATE')); try { const r=(await db.prepare('DELETE FROM review_goals WHERE id=? AND version=?').run(id,expected)); if(Number(r.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});} (await writeAudit(s.company_id,s.id,'review_goal.delete','review_goal',id,{version:expected},null)); (await db.exec('COMMIT')); return json(res,200,{ok:true}); }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;} }
      const type=row.goal_type; const title=b.title===undefined?row.title:String(b.title||'').trim(); if(!title)return json(res,400,{error:'invalid_goal'}); let targetValue=row.target_value,unit=row.unit,targetText=row.target_text; if(type==='numeric'){if(b.targetValue!==undefined)targetValue=Number(b.targetValue);if(b.unit!==undefined)unit=String(b.unit||'').trim();if(!Number.isFinite(targetValue)||targetValue<0||!unit)return json(res,400,{error:'invalid_numeric_goal'});}else{if(b.targetText!==undefined)targetText=String(b.targetText||'').trim();if(!targetText)return json(res,400,{error:'invalid_qualitative_goal'});}
      (await db.exec('BEGIN IMMEDIATE')); try { const r=(await db.prepare('UPDATE review_goals SET title=?,target_value=?,unit=?,target_text=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND version=?').run(title,targetValue,unit,targetText,id,expected)); if(Number(r.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});} const after=(await db.prepare('SELECT * FROM review_goals WHERE id=?').get(id)); (await writeAudit(s.company_id,s.id,'review_goal.update','review_goal',id,{version:expected},{version:Number(after.version),cycleId:Number(after.cycle_id),type:after.goal_type})); (await db.exec('COMMIT')); return json(res,200,{goal:goalPublic(after)}); }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    if(myContributionsItem && req.method==='GET') { const s=(await requirePermission(req,res,'review_cycles:view_self')); if(!s)return; const cycle=(await cycleForGuide(Number(myContributionsItem[1]),s)); if(!cycle)return json(res,404,{error:'not_found'}); const rows=(await db.prepare('SELECT * FROM review_contributions WHERE cycle_id=? AND guide_id=? ORDER BY contribution_date,id').all(cycle.id,s.id)); return json(res,200,{contributions:rows.map(contributionPublic)}); }
    if(myContributionsItem && req.method==='POST') { const s=(await requirePermission(req,res,'review_cycles:contribute')); if(!s||!requireCsrf(req,res,s))return; const cycle=(await cycleForGuide(Number(myContributionsItem[1]),s)); if(!cycle)return json(res,404,{error:'not_found'}); if(cycle.status!=='in_progress')return json(res,409,{error:'cycle_locked'}); const b=await readJson(req),note=String(b.note||'').trim(),date=String(b.contributionDate||''),progress=reviewProgressValue(b.progressValue); let evidenceFileId=null; if(b.evidenceFileId!==undefined&&b.evidenceFileId!==null){evidenceFileId=Number(b.evidenceFileId); if(!Number.isSafeInteger(evidenceFileId)||!(await db.prepare('SELECT id FROM files WHERE id=? AND company_id=? AND owner_user_id=?').get(evidenceFileId,s.company_id,s.id)))return json(res,400,{error:'invalid_evidence_file'});} if(!note)return json(res,400,{error:'note_required'}); if(!validReviewDate(date)||date<cycle.period_start||date>cycle.period_end)return json(res,400,{error:'invalid_contribution_date'}); if(!progress.valid)return json(res,400,{error:'invalid_progress_value'}); let goalId=b.goalId===undefined||b.goalId===null||b.goalId===''?null:Number(b.goalId); if(goalId!==null&&(!Number.isSafeInteger(goalId)||!(await db.prepare('SELECT id FROM review_goals WHERE id=? AND cycle_id=?').get(goalId,cycle.id))))return json(res,400,{error:'invalid_goal'}); (await db.exec('BEGIN IMMEDIATE'));try{const r=(await db.prepare('INSERT INTO review_contributions(cycle_id,goal_id,guide_id,contribution_date,note,progress_value,evidence_file_id) VALUES(?,?,?,?,?,?,?)').run(cycle.id,goalId,s.id,date,note,progress.value===undefined?null:progress.value,evidenceFileId));const row=(await db.prepare('SELECT * FROM review_contributions WHERE id=?').get(Number(r.lastInsertRowid)));(await writeAudit(s.company_id,s.id,'review_contribution.create','review_contribution',row.id,null,{version:Number(row.version),cycleId:cycle.id,goalId}));(await db.exec('COMMIT'));return json(res,201,{contribution:contributionPublic(row)});}catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;} }
    if(myContributionItem && (req.method==='PATCH'||req.method==='DELETE')) { const s=(await requirePermission(req,res,'review_cycles:contribute'));if(!s||!requireCsrf(req,res,s))return; const id=Number(myContributionItem[1]); const row=(await db.prepare('SELECT c.*,r.status,r.company_id FROM review_contributions c JOIN review_cycles r ON r.id=c.cycle_id WHERE c.id=? AND c.guide_id=? AND r.company_id=?').get(id,s.id,s.company_id));if(!row)return json(res,404,{error:'not_found'});if(row.status!=='in_progress')return json(res,409,{error:'cycle_locked'});const b=await readJson(req),expected=Number(b.expectedVersion),progress=reviewProgressValue(b.progressValue);let evidenceFileId=row.evidence_file_id; if(Object.prototype.hasOwnProperty.call(b,'evidenceFileId')){if(b.evidenceFileId===null){evidenceFileId=null;}else{evidenceFileId=Number(b.evidenceFileId);if(!Number.isSafeInteger(evidenceFileId)||!(await db.prepare('SELECT id FROM files WHERE id=? AND company_id=? AND owner_user_id=?').get(evidenceFileId,s.company_id,s.id)))return json(res,400,{error:'invalid_evidence_file'});}}if(!Number.isInteger(expected)||expected<=0)return json(res,400,{error:'expected_version_required'});if(expected!==Number(row.version))return json(res,409,{error:'version_conflict'});if(!progress.valid)return json(res,400,{error:'invalid_progress_value'});if(req.method==='DELETE'){(await db.exec('BEGIN IMMEDIATE'));try{const r=(await db.prepare('DELETE FROM review_contributions WHERE id=? AND guide_id=? AND version=?').run(id,s.id,expected));if(Number(r.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}(await writeAudit(s.company_id,s.id,'review_contribution.delete','review_contribution',id,{version:expected},null));(await db.exec('COMMIT'));return json(res,200,{ok:true});}catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}} const note=String(b.note===undefined?row.note:b.note||'').trim(),date=String(b.contributionDate===undefined?row.contribution_date:b.contributionDate||'');if(!note)return json(res,400,{error:'note_required'});if(!validReviewDate(date)||date<row.period_start||date>row.period_end)return json(res,400,{error:'invalid_contribution_date'});const goalId=b.goalId===undefined?row.goal_id:(b.goalId===null||b.goalId===''?null:Number(b.goalId));if(goalId!==null&&(!Number.isSafeInteger(goalId)||!(await db.prepare('SELECT id FROM review_goals WHERE id=? AND cycle_id=?').get(goalId,row.cycle_id))))return json(res,400,{error:'invalid_goal'});(await db.exec('BEGIN IMMEDIATE'));try{const r=(await db.prepare('UPDATE review_contributions SET note=?,contribution_date=?,goal_id=?,progress_value=?,evidence_file_id=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND guide_id=? AND version=?').run(note,date,goalId,progress.value===undefined?row.progress_value:progress.value,evidenceFileId,id,s.id,expected));if(Number(r.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}const after=(await db.prepare('SELECT * FROM review_contributions WHERE id=?').get(id));(await writeAudit(s.company_id,s.id,'review_contribution.update','review_contribution',id,{version:expected},{version:Number(after.version),cycleId:Number(after.cycle_id),goalId}));(await db.exec('COMMIT'));return json(res,200,{contribution:contributionPublic(after)});}catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;} }
    if(myReflectionItem && req.method==='PUT') { const s=(await requirePermission(req,res,'review_cycles:contribute'));if(!s||!requireCsrf(req,res,s))return;const cycle=(await cycleForGuide(Number(myReflectionItem[1]),s));if(!cycle)return json(res,404,{error:'not_found'});if(cycle.status!=='in_progress')return json(res,409,{error:'cycle_locked'});const b=await readJson(req),expected=Number(b.expectedVersion);if(!Number.isInteger(expected)||expected<=0)return json(res,400,{error:'expected_version_required'});if(expected!==Number(cycle.version))return json(res,409,{error:'version_conflict'});const reflection=b.reflection===null?'':String(b.reflection===undefined?'':b.reflection).trim().slice(0,10000)||null;(await db.exec('BEGIN IMMEDIATE'));try{const r=(await db.prepare('UPDATE review_cycles SET guide_reflection=?,guide_reflection_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND guide_id=? AND version=?').run(reflection,cycle.id,s.company_id,s.id,expected));if(Number(r.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}const after=(await getReviewCycle(s.company_id,cycle.id));(await writeAudit(s.company_id,s.id,'review_reflection.update','review_reflection',cycle.id,{version:expected},{version:Number(after.version),cycleId:cycle.id}));(await db.exec('COMMIT'));return json(res,200,{cycle:(await serializeReviewCycle(after,{guideView:true}))});}catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;} }
    // --- Tour Report link (guide-visible, server-controlled) ---
    if(req.method==='GET'&&path==='/api/settings/tour-report'){
      const s=(await requireAuth(req,res)); if(!s)return;
      const row=(await db.prepare(`SELECT value FROM company_settings WHERE company_id=? AND key='tour_report_url' AND visibility='manager'`).get(s.company_id));
      const url=row?String(row.value||'').trim():'';
      if(url){
        const check=validateTourReportUrl(url);
        if(!check.valid)return json(res,200,{configured:false,url:null});
      }
      return json(res,200,{configured:url!=='',url:url||null});
    }
    // Guide delivery is intentionally separate from manager material metadata.
    if(req.method==='GET'&&path==='/api/materials'){
      const s=(await requireAuth(req,res)); if(!s)return;
      if(s.role!=='guide'&&s.role!=='training_guide'&&s.role!=='leader')return json(res,403,{error:'forbidden'});
      const category=url.searchParams.get('category')||'';
      if(category&&!MATERIAL_CATEGORY_SEEDS.some(x=>x[0]===category))return json(res,400,{error:'invalid_category'});
      const where=['m.company_id=?','m.is_published=1','c.is_active=1']; const args=[s.company_id];
      if(category){where.push('c.category_key=?');args.push(category);}
      const rows=(await db.prepare(`SELECT m.id,m.title,m.file_id,m.sort_order,m.updated_at,c.category_key,c.name_en category_name_en,c.name_ja category_name_ja,f.original_name,f.mime_type,f.size_bytes
        FROM guide_materials m JOIN material_categories c ON c.id=m.category_id AND c.company_id=m.company_id
        LEFT JOIN files f ON f.id=m.file_id AND f.company_id=m.company_id AND f.purpose=?
        WHERE ${where.join(' AND ')} ORDER BY c.sort_order,m.sort_order,m.id`).all(MATERIAL_PURPOSE,...args));
      return json(res,200,{materials:rows.map(guideMaterialSnapshot)});
    }
    const guideMaterialFile=path.match(/^\/api\/materials\/(\d+)\/file$/);
    if(guideMaterialFile&&req.method==='GET'){
      const s=(await requireAuth(req,res)); if(!s)return;
      if(s.role!=='guide'&&s.role!=='training_guide'&&s.role!=='leader')return json(res,403,{error:'forbidden'});
      const row=(await db.prepare(`SELECT m.*,c.category_key,c.name_en category_name_en,c.name_ja category_name_ja
        FROM guide_materials m JOIN material_categories c ON c.id=m.category_id AND c.company_id=m.company_id
        WHERE m.id=? AND m.company_id=? AND m.is_published=1 AND c.is_active=1`).get(Number(guideMaterialFile[1]),s.company_id));
      if(!row||row.file_id===null)return json(res,404,{error:'not_found'});
      const file=(await materialFileRow(s.company_id,row.file_id)); if(!file)return json(res,404,{error:'not_found'});
      return (await sendMaterialFile(res,file));
    }
    const guideMaterialPreview=path.match(/^\/api\/materials\/(\d+)\/preview$/);
    if(guideMaterialPreview&&req.method==='GET'){
      const s=(await requireAuth(req,res));if(!s)return;if(s.role!=='guide'&&s.role!=='training_guide'&&s.role!=='leader')return json(res,403,{error:'forbidden'});
      const row=(await db.prepare(`SELECT m.file_id FROM guide_materials m JOIN material_categories c ON c.id=m.category_id AND c.company_id=m.company_id WHERE m.id=? AND m.company_id=? AND m.is_published=1 AND c.is_active=1`).get(Number(guideMaterialPreview[1]),s.company_id));
      const file=row&&(await materialFileRow(s.company_id,row.file_id));if(!file)return json(res,404,{error:'not_found'});return (await sendMaterialFile(res,file,true));
    }
    const adminMaterialPreview=path.match(/^\/api\/admin\/materials\/(\d+)\/preview$/);
    if(adminMaterialPreview&&req.method==='GET'){
      const s=(await requirePermission(req,res,'guides:manage'));if(!s)return;const row=(await materialRow(s.company_id,Number(adminMaterialPreview[1])));const file=row&&(await materialFileRow(s.company_id,row.file_id));if(!file)return json(res,404,{error:'not_found'});return (await sendMaterialFile(res,file,true));
    }
    const adminMaterialFile=path.match(/^\/api\/admin\/materials\/(\d+)\/file$/);
    if(adminMaterialFile&&req.method==='POST'){
      const s=(await requirePermission(req,res,'guides:manage')); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminMaterialFile[1]); const existing=(await materialRow(s.company_id,id)); if(!existing)return json(res,404,{error:'not_found'});
      const expectedRaw=req.headers['x-expected-version']??url.searchParams.get('expectedVersion'); const expected=Number(expectedRaw);
      if(!Number.isSafeInteger(expected)||expected<=0)return json(res,400,{error:'expected_version_required'});
      if(expected!==Number(existing.version))return json(res,409,{error:'version_conflict'});
      const declared=String(req.headers['content-type']||'').split(';',1)[0].trim().toLowerCase();
      if(!MATERIAL_EXTENSIONS[declared])return json(res,400,{error:'invalid_material_type'});
      let bytes; try{bytes=await readBinaryBody(req,MATERIAL_MAX_BYTES);}catch(e){return json(res,e?.receiptError==='receipt_too_large'?413:400,{error:e?.receiptError==='receipt_too_large'?'material_too_large':'invalid_material_file'});}
      if(!validateMaterialBytes(bytes,declared))return json(res,400,{error:'invalid_material_file'});
      const storageKey=materialStorageKey(declared); let written=false; let oldFileId=existing.file_id;
      try{
        (await writeMaterialFile(s.company_id,storageKey,bytes)); written=true;
        (await db.exec('BEGIN IMMEDIATE'));
        const locked=(await materialRow(s.company_id,id));
        if(!locked||Number(locked.version)!==expected){(await db.exec('ROLLBACK'));if(written){written=false;(await removeMaterialFile(s.company_id,storageKey));}return json(res,409,{error:'version_conflict'});}
        const fileResult=(await db.prepare(`INSERT INTO files(company_id,owner_user_id,storage_key,original_name,mime_type,size_bytes,purpose) VALUES(?,?,?,?,?,?,?)`)
          .run(s.company_id,s.id,storageKey,materialFilename(req.headers['x-filename'],declared),declared,bytes.length,MATERIAL_PURPOSE));
        const fileId=Number(fileResult.lastInsertRowid);
        const changed=(await db.prepare(`UPDATE guide_materials SET file_id=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND version=?`)
          .run(fileId,s.id,id,s.company_id,expected));
        if(Number(changed.changes)!==1){(await db.exec('ROLLBACK'));if(written){written=false;(await removeMaterialFile(s.company_id,storageKey));}return json(res,409,{error:'version_conflict'});}
        const after=(await materialRow(s.company_id,id));
        (await writeAudit(s.company_id,s.id,existing.file_id===null?'guide_material.file_upload':'guide_material.file_replace','guide_material',id,
          {version:expected,hasFile:Boolean(existing.file_id)}, {version:Number(after.version),hasFile:true,mimeType:declared,sizeBytes:bytes.length}));
        (await db.exec('COMMIT'));
        written=false;
        try{if(oldFileId!==null)(await cleanupMaterialFile(s.company_id,oldFileId));}catch(error){operationalLog('error','file_operation_failed',{category:'storage_cleanup_deferred',companyId:s.company_id});}
        return json(res,200,{material:serializeMaterial(after)});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{};if(written)(await removeMaterialFile(s.company_id,storageKey));throw e;}
    }
    if(req.method==='GET'&&path==='/api/admin/work-boards'){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s)return;
      const stageStmt=db.prepare('SELECT * FROM work_stages WHERE board_id=? AND is_active=1 ORDER BY sort_order,id');
      const boards=(await db.prepare('SELECT * FROM work_boards WHERE company_id=? AND is_active=1 ORDER BY name,id').all(s.company_id));
      return json(res,200,{boards:(await mapAsync(boards, async row=>serializeWorkBoard(row,(await stageStmt.all(row.id)))))});
    }
    if(req.method==='POST'&&path==='/api/admin/work-boards'){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s||!requireCsrf(req,res,s))return;
      let input; try{input=normalizeWorkBoardInput(await readJson(req));}catch{return json(res,400,{error:'invalid_work_board'});}
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const result=(await db.prepare('INSERT INTO work_boards(company_id,name,key_prefix,created_by,updated_by) VALUES(?,?,?,?,?)').run(s.company_id,input.name,input.keyPrefix,s.id,s.id));
        const boardId=Number(result.lastInsertRowid);
        const insertStage=db.prepare('INSERT INTO work_stages(company_id,board_id,name,color,sort_order,created_by,updated_by) VALUES(?,?,?,?,?,?,?)');
        (await forEachAsync(WORK_BOARD_DEFAULT_STAGES, async ([stageName,stageColor],index)=>(await insertStage.run(s.company_id,boardId,stageName,stageColor,index,s.id,s.id))));
        const row=(await boardRow(s.company_id,boardId));
        const stages=(await db.prepare('SELECT * FROM work_stages WHERE board_id=? ORDER BY sort_order,id').all(boardId));
        (await writeAudit(s.company_id,s.id,'work_board.create','work_board',boardId,null,{version:1,keyPrefix:input.keyPrefix,stageCount:WORK_BOARD_DEFAULT_STAGES.length}));
        (await db.exec('COMMIT'));
        return json(res,201,{board:serializeWorkBoard(row,stages)});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};if(sqliteConstraintError(e))return json(res,409,{error:'work_board_key_conflict'});throw e;}
    }
    const adminWorkBoardItem=path.match(/^\/api\/admin\/work-boards\/(\d+)$/);
    if(adminWorkBoardItem&&(req.method==='PATCH'||req.method==='DELETE')){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminWorkBoardItem[1]); const existing=(await boardRow(s.company_id,id));
      if(!existing||!Number(existing.is_active))return json(res,404,{error:'not_found'});
      const b=await readJson(req); const expected=Number(b.expectedVersion);
      if(!Number.isSafeInteger(expected)||expected<=0)return json(res,400,{error:'expected_version_required'});
      if(expected!==Number(existing.version))return json(res,409,{error:'version_conflict'});
      if(req.method==='DELETE'){
        (await db.exec('BEGIN IMMEDIATE'));
        try{
          const locked=(await boardRow(s.company_id,id));
          if(!locked||!Number(locked.is_active)||Number(locked.version)!==expected){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
          const changed=(await db.prepare('UPDATE work_boards SET is_active=0,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND version=? AND is_active=1').run(s.id,id,s.company_id,expected));
          if(Number(changed.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
          (await writeAudit(s.company_id,s.id,'work_board.archive','work_board',id,{version:expected,keyPrefix:existing.key_prefix},{version:expected+1,isActive:false}));
          (await db.exec('COMMIT')); return json(res,200,{ok:true});
        }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
      }
      let input; try{input=normalizeWorkBoardInput({name:b.name===undefined?existing.name:b.name,keyPrefix:b.keyPrefix===undefined?existing.key_prefix:b.keyPrefix});}catch{return json(res,400,{error:'invalid_work_board'});}
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const locked=(await boardRow(s.company_id,id));
        if(!locked||!Number(locked.is_active)||Number(locked.version)!==expected){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
        let changed;
        try{changed=(await db.prepare('UPDATE work_boards SET name=?,key_prefix=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND version=? AND is_active=1').run(input.name,input.keyPrefix,s.id,id,s.company_id,expected));}
        catch(e){if(sqliteConstraintError(e)){(await db.exec('ROLLBACK'));return json(res,409,{error:'work_board_key_conflict'});}throw e;}
        if(Number(changed.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
        const row=(await boardRow(s.company_id,id));
        const stages=(await db.prepare('SELECT * FROM work_stages WHERE board_id=? AND is_active=1 ORDER BY sort_order,id').all(id));
        (await writeAudit(s.company_id,s.id,'work_board.update','work_board',id,{version:expected,keyPrefix:existing.key_prefix},{version:Number(row.version),keyPrefix:input.keyPrefix}));
        (await db.exec('COMMIT')); return json(res,200,{board:serializeWorkBoard(row,stages)});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    const adminWorkBoardStages=path.match(/^\/api\/admin\/work-boards\/(\d+)\/stages$/);
    if(adminWorkBoardStages&&(req.method==='GET'||req.method==='POST')){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s)return;
      const boardId=Number(adminWorkBoardStages[1]); const board=(await boardRow(s.company_id,boardId));
      if(!board||!Number(board.is_active))return json(res,404,{error:'not_found'});
      if(req.method==='GET')return json(res,200,{stages:(await db.prepare('SELECT * FROM work_stages WHERE board_id=? AND is_active=1 ORDER BY sort_order,id').all(boardId)).map(serializeWorkStage)});
      if(!requireCsrf(req,res,s))return;
      let input; try{input=normalizeWorkStageInput(await readJson(req));}catch{return json(res,400,{error:'invalid_work_stage'});}
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const locked=(await boardRow(s.company_id,boardId)); if(!locked||!Number(locked.is_active)){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        let result;
        try{result=(await db.prepare('INSERT INTO work_stages(company_id,board_id,name,color,sort_order,created_by,updated_by) VALUES(?,?,?,?,?,?,?)').run(s.company_id,boardId,input.name,input.color,input.sortOrder,s.id,s.id));}
        catch(e){if(sqliteConstraintError(e)){(await db.exec('ROLLBACK'));return json(res,409,{error:'work_stage_name_conflict'});}throw e;}
        const row=(await stageRow(s.company_id,Number(result.lastInsertRowid)));
        (await writeAudit(s.company_id,s.id,'work_stage.create','work_stage',row.id,null,{boardId,version:1,sortOrder:input.sortOrder}));
        (await db.exec('COMMIT')); return json(res,201,{stage:serializeWorkStage(row)});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    const adminWorkStageItem=path.match(/^\/api\/admin\/work-stages\/(\d+)$/);
    if(adminWorkStageItem&&(req.method==='PATCH'||req.method==='DELETE')){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminWorkStageItem[1]); const existing=(await stageRow(s.company_id,id));
      if(!existing||!Number(existing.is_active))return json(res,404,{error:'not_found'});
      const b=await readJson(req); const expected=Number(b.expectedVersion);
      if(!Number.isSafeInteger(expected)||expected<=0)return json(res,400,{error:'expected_version_required'});
      if(expected!==Number(existing.version))return json(res,409,{error:'version_conflict'});
      if(req.method==='PATCH'){
        let input; try{input=normalizeWorkStageInput(b,existing);}catch{return json(res,400,{error:'invalid_work_stage'});}
        (await db.exec('BEGIN IMMEDIATE'));
        try{
          const locked=(await stageRow(s.company_id,id));
          if(!locked||!Number(locked.is_active)||Number(locked.version)!==expected){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
          let changed;
          try{changed=(await db.prepare('UPDATE work_stages SET name=?,color=?,sort_order=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND version=? AND is_active=1').run(input.name,input.color,input.sortOrder,s.id,id,s.company_id,expected));}
          catch(e){if(sqliteConstraintError(e)){(await db.exec('ROLLBACK'));return json(res,409,{error:'work_stage_name_conflict'});}throw e;}
          if(Number(changed.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
          const row=(await stageRow(s.company_id,id));
          (await writeAudit(s.company_id,s.id,'work_stage.update','work_stage',id,{boardId:Number(existing.board_id),version:expected,sortOrder:Number(existing.sort_order)},{boardId:Number(row.board_id),version:Number(row.version),sortOrder:input.sortOrder}));
          (await db.exec('COMMIT')); return json(res,200,{stage:serializeWorkStage(row)});
        }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
      }
      const activeCount=Number((await db.prepare('SELECT COUNT(*) AS c FROM work_stages WHERE board_id=? AND is_active=1').get(Number(existing.board_id))).c);
      if(activeCount<=1)return json(res,400,{error:'last_stage_required'});
      const itemCount=Number((await db.prepare('SELECT COUNT(*) AS c FROM work_items WHERE stage_id=?').get(id)).c);
      let fallbackId=null;
      if(itemCount>0){
        if(b.fallbackStageId===undefined||b.fallbackStageId===null||b.fallbackStageId==='')return json(res,400,{error:'fallback_stage_required'});
        fallbackId=Number(b.fallbackStageId);
        if(fallbackId===id)return json(res,400,{error:'invalid_fallback_stage'});
        const fallback=(await stageRow(s.company_id,fallbackId));
        if(!fallback||!Number(fallback.is_active)||Number(fallback.board_id)!==Number(existing.board_id))return json(res,400,{error:'invalid_fallback_stage'});
      }
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const locked=(await stageRow(s.company_id,id));
        if(!locked||!Number(locked.is_active)||Number(locked.version)!==expected){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
        let movedCount=0;
        if(fallbackId!==null){
          const moved=(await db.prepare('UPDATE work_items SET stage_id=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE stage_id=?').run(fallbackId,s.id,id));
          movedCount=Number(moved.changes);
        }
        const deleted=(await db.prepare('DELETE FROM work_stages WHERE id=? AND company_id=? AND version=? AND is_active=1').run(id,s.company_id,expected));
        if(Number(deleted.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
        (await writeAudit(s.company_id,s.id,'work_stage.delete','work_stage',id,{boardId:Number(existing.board_id),version:expected},{boardId:Number(existing.board_id),fallbackStageId:fallbackId,movedCount}));
        (await db.exec('COMMIT')); return json(res,200,{ok:true,movedCount});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    const adminWorkStageReorder=path.match(/^\/api\/admin\/work-stages\/(\d+)\/reorder$/);
    if(adminWorkStageReorder&&req.method==='POST'){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminWorkStageReorder[1]); const existing=(await stageRow(s.company_id,id));
      if(!existing||!Number(existing.is_active))return json(res,404,{error:'not_found'});
      const boardId=Number(existing.board_id);
      const b=await readJson(req); const ids=Array.isArray(b.stageIds)?b.stageIds:null;
      const activeIds=(await db.prepare('SELECT id FROM work_stages WHERE board_id=? AND is_active=1').all(boardId)).map(row=>Number(row.id));
      const valid=ids!==null&&ids.length===activeIds.length&&ids.every(x=>Number.isSafeInteger(x))&&new Set(ids).size===ids.length&&activeIds.every(x=>ids.includes(x));
      if(!valid)return json(res,400,{error:'invalid_stage_order'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const locked=(await stageRow(s.company_id,id));
        if(!locked||!Number(locked.is_active)){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
        const update=db.prepare('UPDATE work_stages SET sort_order=?,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND is_active=1');
        (await forEachAsync(ids, async (stageId,index)=>(await update.run(index,s.id,Number(stageId),s.company_id))));
        (await writeAudit(s.company_id,s.id,'work_stage.reorder','work_stage',boardId,{boardId,stageCount:ids.length},{boardId,stageCount:ids.length,order:ids}));
        (await db.exec('COMMIT'));
        const stages=(await db.prepare('SELECT * FROM work_stages WHERE board_id=? AND is_active=1 ORDER BY sort_order,id').all(boardId));
        return json(res,200,{stages:stages.map(serializeWorkStage)});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    const adminWorkBoardItems=path.match(/^\/api\/admin\/work-boards\/(\d+)\/items$/);
    if(adminWorkBoardItems&&(req.method==='GET'||req.method==='POST')){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s)return;
      const boardId=Number(adminWorkBoardItems[1]); const board=(await boardRow(s.company_id,boardId));
      if(!board||!Number(board.is_active))return json(res,404,{error:'not_found'});
      if(req.method==='GET'){
        const filter=url.searchParams.get('filter')||'all';
        if(!['all','mine','high','overdue'].includes(filter))return json(res,400,{error:'invalid_filter'});
        const query=(url.searchParams.get('query')||'').trim();
        const where=['wb.company_id=?','wb.id=?','wb.is_active=1','wi.is_active=1']; const args=[s.company_id,boardId];
        if(filter==='mine'){where.push('EXISTS(SELECT 1 FROM work_item_assignees wa WHERE wa.item_id=wi.id AND wa.user_id=?)');args.push(s.id);}
        else if(filter==='high'){where.push("wi.priority='high'");}
        else if(filter==='overdue'){where.push('wi.due_date IS NOT NULL AND wi.due_date<?');args.push(tokyoDateString());}
        if(query){
          const like='%'+query.replace(/[\\%_]/g,m=>'\\'+m)+'%';
          where.push("(wi.task_key LIKE ? ESCAPE '\\' OR wi.title LIKE ? ESCAPE '\\' OR wi.labels_json LIKE ? ESCAPE '\\' OR EXISTS(SELECT 1 FROM work_item_assignees wa JOIN users u ON u.id=wa.user_id WHERE wa.item_id=wi.id AND u.display_name LIKE ? ESCAPE '\\'))");
          args.push(like,like,like,like);
        }
        const rows=(await db.prepare(`SELECT wi.* FROM work_items wi JOIN work_boards wb ON wb.id=wi.board_id JOIN work_stages ws ON ws.id=wi.stage_id WHERE ${where.join(' AND ')} ORDER BY ws.sort_order,ws.id,wi.sort_order,wi.id`).all(...args));
        return json(res,200,{items:(await mapAsync(rows, serializeWorkItem))});
      }
      if(!requireCsrf(req,res,s))return;
      const b=await readJson(req);
      let input; try{input=normalizeWorkItemInput(b,null);}catch{return json(res,400,{error:'invalid_work_item'});}
      if(!(await validWorkStageForBoard(s.company_id,boardId,b.stageId)))return json(res,400,{error:'invalid_stage'});
      const assignees=(await resolveWorkAssignees(s.company_id,b));
      if(assignees==='invalid')return json(res,400,{error:'invalid_assignee'});
      const sortOrder=Number(b.sortOrder===undefined?0:b.sortOrder);
      if(!Number.isSafeInteger(sortOrder)||sortOrder<0)return json(res,400,{error:'invalid_work_item'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const lockedBoard=(await boardRow(s.company_id,boardId));
        if(!lockedBoard||!Number(lockedBoard.is_active)){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        const lockedStage=(await validWorkStageForBoard(s.company_id,boardId,b.stageId));
        if(!lockedStage){(await db.exec('ROLLBACK'));return json(res,400,{error:'invalid_stage'});}
        const maxRow=(await db.prepare('SELECT MAX(CAST(substr(task_key,?) AS INTEGER)) AS n FROM work_items WHERE board_id=? AND task_key ~ ?').get(lockedBoard.key_prefix.length+2,boardId,'^'+lockedBoard.key_prefix+'-[0-9].*$'));
        const taskKey=`${lockedBoard.key_prefix}-${Number(maxRow.n||0)+1}`;
        const result=(await db.prepare('INSERT INTO work_items(company_id,board_id,stage_id,task_key,title,description,assignee_user_id,priority,start_date,due_date,labels_json,sort_order,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(s.company_id,boardId,lockedStage.id,taskKey,input.title,input.description,assignees?.[0]||null,input.priority,input.startDate,input.dueDate,JSON.stringify(input.labels),sortOrder,s.id,s.id));
        const itemId=Number(result.lastInsertRowid);(await replaceWorkItemAssignees(s.company_id,itemId,assignees||[],s.id));
        const row=(await workItemRow(s.company_id,itemId));const assigneeNames=(await workItemAssignees(itemId,s.company_id)).map(a=>a.displayName);
        (await writeAudit(s.company_id,s.id,'work_item.create','work_item',row.id,null,{boardId,stageId:lockedStage.id,taskKey,priority:input.priority,hasDueDate:input.dueDate!==null,labelCount:input.labels.length,assigneeNames,version:1}));
         if(assigneeNames.length)(await notifyWorkBoardTaskChange({companyId:s.company_id,actorUserId:s.id,before:null,after:row,eventKind:'assignment',addedAssigneeIds:assignees,actionEn:'was assigned to you',actionJa:'があなたにアサインされました'}));
        (await db.exec('COMMIT')); return json(res,201,{item:(await serializeWorkItem(row))});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    if(req.method==='GET'&&path==='/api/admin/work-items/summary'){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s)return;
      const explicit=url.searchParams.get('date');
      if(explicit!==null&&!/^\d{4}-\d{2}-\d{2}$/.test(explicit))return json(res,400,{error:'invalid_date'});
      const target=explicit!==null?explicit:tokyoDateString();
      const rows=(await db.prepare(`SELECT wi.*,wb.name AS board_name,wb.key_prefix AS board_key_prefix,ws.name AS stage_name
        FROM work_items wi
        JOIN work_boards wb ON wb.id=wi.board_id AND wb.company_id=wi.company_id AND wb.is_active=1
        JOIN work_stages ws ON ws.id=wi.stage_id AND ws.company_id=wi.company_id AND ws.is_active=1
        WHERE wi.company_id=? AND wi.is_active=1
          AND EXISTS(SELECT 1 FROM work_item_assignees wa WHERE wa.company_id=wi.company_id AND wa.item_id=wi.id AND wa.user_id=?)
        ORDER BY wi.due_date IS NULL,wi.due_date,CASE wi.priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,wb.id,ws.sort_order,ws.id,wi.sort_order,wi.id`).all(s.company_id,s.id));
      const seen=new Set(); const cards=[];
      for(const row of rows){
        if(seen.has(Number(row.id)))continue;
        seen.add(Number(row.id));
        cards.push({...(await serializeWorkItem(row)),boardName:row.board_name,boardKeyPrefix:row.board_key_prefix,stageName:row.stage_name});
      }
      const pick=predicate=>cards.filter(predicate).slice(0,20);
      return json(res,200,{
        dueToday:pick(card=>card.dueDate===target),
        highPriority:pick(card=>card.priority==='high'),
        active:pick(()=>true),
        upcoming:pick(card=>card.dueDate!==null&&card.dueDate>target)
      });
    }
    const adminWorkItemMove=path.match(/^\/api\/admin\/work-items\/(\d+)\/move$/);
    if(adminWorkItemMove&&req.method==='POST'){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminWorkItemMove[1]); const existing=(await workItemRow(s.company_id,id));
      if(!existing||!Number(existing.is_active))return json(res,404,{error:'not_found'});
      const b=await readJson(req); const expected=Number(b.expectedVersion);
      if(!Number.isSafeInteger(expected)||expected<=0)return json(res,400,{error:'expected_version_required'});
      if(expected!==Number(existing.version))return json(res,409,{error:'version_conflict'});
      if(!(await validWorkStageForBoard(s.company_id,existing.board_id,b.stageId)))return json(res,400,{error:'invalid_stage'});
      const sortOrder=Number(b.sortOrder===undefined?existing.sort_order:b.sortOrder);
      if(!Number.isSafeInteger(sortOrder)||sortOrder<0)return json(res,400,{error:'invalid_work_item'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const locked=(await workItemRow(s.company_id,id));
        if(!locked||!Number(locked.is_active)||Number(locked.version)!==expected){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
        const stage=(await validWorkStageForBoard(s.company_id,locked.board_id,b.stageId));
        if(!stage){(await db.exec('ROLLBACK'));return json(res,400,{error:'invalid_stage'});}
        const changed=(await db.prepare('UPDATE work_items SET stage_id=?,sort_order=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND version=? AND is_active=1')
          .run(stage.id,sortOrder,s.id,id,s.company_id,expected));
        if(Number(changed.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
        const row=(await workItemRow(s.company_id,id));
        (await writeAudit(s.company_id,s.id,'work_item.move','work_item',id,{boardId:Number(existing.board_id),stageId:Number(existing.stage_id),sortOrder:Number(existing.sort_order),version:expected,taskKey:existing.task_key},{boardId:Number(row.board_id),stageId:Number(row.stage_id),sortOrder,version:Number(row.version),taskKey:row.task_key}));
        if(Number(existing.stage_id)!==Number(row.stage_id))(await notifyWorkBoardTaskChange({companyId:s.company_id,actorUserId:s.id,before:existing,after:row,eventKind:'stage',actionEn:'moved to a different stage',actionJa:'のステージが変更されました'}));
        (await db.exec('COMMIT')); return json(res,200,{item:(await serializeWorkItem(row))});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    const adminWorkItemSubtasks=path.match(/^\/api\/admin\/work-items\/(\d+)\/subtasks$/);
    if(adminWorkItemSubtasks&&(req.method==='GET'||req.method==='POST')){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s)return;
      const itemId=Number(adminWorkItemSubtasks[1]); const item=(await workItemRow(s.company_id,itemId));
      if(!item||!Number(item.is_active))return json(res,404,{error:'not_found'});
      if(req.method==='GET')return json(res,200,{subtasks:(await db.prepare('SELECT * FROM work_subtasks WHERE item_id=? ORDER BY sort_order,id').all(itemId)).map(serializeWorkSubtask)});
      if(!requireCsrf(req,res,s))return;
      let input; try{input=normalizeWorkSubtaskInput(await readJson(req),null);}catch{return json(res,400,{error:'invalid_work_subtask'});}
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const locked=(await workItemRow(s.company_id,itemId));
        if(!locked||!Number(locked.is_active)){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        const result=(await db.prepare('INSERT INTO work_subtasks(company_id,item_id,title,due_date,sort_order,created_by,updated_by) VALUES(?,?,?,?,?,?,?)')
          .run(s.company_id,itemId,input.title,input.dueDate,input.sortOrder,s.id,s.id));
        const row=(await workSubtaskRow(s.company_id,Number(result.lastInsertRowid)));
        (await writeAudit(s.company_id,s.id,'work_subtask.create','work_subtask',row.id,null,{itemId,version:1,sortOrder:input.sortOrder}));
        const after=(await workItemRow(s.company_id,itemId));
        (await db.exec('COMMIT')); return json(res,201,{subtask:serializeWorkSubtask(row),item:(await serializeWorkItem(after))});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    const adminWorkItemComments=path.match(/^\/api\/admin\/work-items\/(\d+)\/comments$/);
    if(adminWorkItemComments&&(req.method==='GET'||req.method==='POST')){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s)return;
      const itemId=Number(adminWorkItemComments[1]); const item=(await workItemRow(s.company_id,itemId));
      if(!item||!Number(item.is_active))return json(res,404,{error:'not_found'});
      if(req.method==='GET')return json(res,200,{comments:(await mapAsync((await db.prepare('SELECT * FROM work_item_comments WHERE item_id=? AND is_active=1 ORDER BY id').all(itemId)), serializeWorkComment)),activity:(await workItemActivity(s.company_id,item))});
      if(!requireCsrf(req,res,s))return;
      const b=await readJson(req);const body=String(b.body===undefined?'':b.body).trim();
      if(!body||body.length>4000)return json(res,400,{error:'invalid_work_comment'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const locked=(await workItemRow(s.company_id,itemId));
        if(!locked||!Number(locked.is_active)){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        const result=(await db.prepare('INSERT INTO work_item_comments(company_id,item_id,author_user_id,body) VALUES(?,?,?,?)')
          .run(s.company_id,itemId,s.id,body));
        const row=(await db.prepare('SELECT * FROM work_item_comments WHERE id=?').get(Number(result.lastInsertRowid)));
        (await writeAudit(s.company_id,s.id,'work_item.comment','work_item',itemId,null,{itemId,commentId:Number(row.id)}));
        (await notifyWorkBoardTaskChange({companyId:s.company_id,actorUserId:s.id,before:locked,after:{...locked},eventKind:'comment',eventMarker:`c${Number(row.id)}`,actionEn:'received a new comment',actionJa:'に新しいコメントが追加されました'}));
        (await db.exec('COMMIT'));
        return json(res,201,{comment:(await serializeWorkComment(row))});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    const adminWorkItemActivity=path.match(/^\/api\/admin\/work-items\/(\d+)\/activity$/);
    if(adminWorkItemActivity&&req.method==='GET'){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s)return;
      const itemId=Number(adminWorkItemActivity[1]); const item=(await workItemRow(s.company_id,itemId));
      if(!item)return json(res,404,{error:'not_found'});
      return json(res,200,{activity:(await workItemActivity(s.company_id,item))});
    }
    const adminWorkSubtaskReorder=path.match(/^\/api\/admin\/work-subtasks\/(\d+)\/reorder$/);
    if(adminWorkSubtaskReorder&&req.method==='POST'){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminWorkSubtaskReorder[1]); const existing=(await workSubtaskRow(s.company_id,id));
      if(!existing)return json(res,404,{error:'not_found'});
      const itemId=Number(existing.item_id);
      const b=await readJson(req); const ids=Array.isArray(b.subtaskIds)?b.subtaskIds:null;
      const currentIds=(await db.prepare('SELECT id FROM work_subtasks WHERE item_id=?').all(itemId)).map(row=>Number(row.id));
      const valid=ids!==null&&ids.length===currentIds.length&&ids.every(x=>Number.isSafeInteger(x))&&new Set(ids).size===ids.length&&currentIds.every(x=>ids.includes(x));
      if(!valid)return json(res,400,{error:'invalid_subtask_order'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const locked=(await workSubtaskRow(s.company_id,id));
        if(!locked||Number(locked.item_id)!==itemId){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        const update=db.prepare('UPDATE work_subtasks SET sort_order=?,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?');
        (await forEachAsync(ids, async (subtaskId,index)=>(await update.run(index,s.id,Number(subtaskId),s.company_id))));
        (await writeAudit(s.company_id,s.id,'work_subtask.reorder','work_subtask',itemId,{itemId,subtaskCount:ids.length},{itemId,subtaskCount:ids.length,order:ids}));
        (await db.exec('COMMIT'));
        const subtasks=(await db.prepare('SELECT * FROM work_subtasks WHERE item_id=? ORDER BY sort_order,id').all(itemId));
        return json(res,200,{subtasks:subtasks.map(serializeWorkSubtask),item:(await serializeWorkItem((await workItemRow(s.company_id,itemId))))});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    const adminWorkSubtaskItem=path.match(/^\/api\/admin\/work-subtasks\/(\d+)$/);
    if(adminWorkSubtaskItem&&(req.method==='PATCH'||req.method==='DELETE')){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminWorkSubtaskItem[1]); const existing=(await workSubtaskRow(s.company_id,id));
      if(!existing)return json(res,404,{error:'not_found'});
      const itemId=Number(existing.item_id);
      const parent=(await workItemRow(s.company_id,itemId));
      if(!parent||!Number(parent.is_active))return json(res,404,{error:'not_found'});
      const b=await readJson(req); const expected=Number(b.expectedVersion);
      if(!Number.isSafeInteger(expected)||expected<=0)return json(res,400,{error:'expected_version_required'});
      if(expected!==Number(existing.version))return json(res,409,{error:'version_conflict'});
      if(req.method==='DELETE'){
        (await db.exec('BEGIN IMMEDIATE'));
        try{
          const locked=(await workSubtaskRow(s.company_id,id));
          if(!locked||Number(locked.item_id)!==itemId||Number(locked.version)!==expected){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
          const changed=(await db.prepare('DELETE FROM work_subtasks WHERE id=? AND company_id=? AND version=?').run(id,s.company_id,expected));
          if(Number(changed.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
          (await writeAudit(s.company_id,s.id,'work_subtask.delete','work_subtask',id,{itemId,version:expected},null));
          const after=(await workItemRow(s.company_id,itemId));
          (await db.exec('COMMIT')); return json(res,200,{ok:true,item:(await serializeWorkItem(after))});
        }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
      }
      let input; try{input=normalizeWorkSubtaskInput(b,existing);}catch{return json(res,400,{error:'invalid_work_subtask'});}
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const locked=(await workSubtaskRow(s.company_id,id));
        if(!locked||Number(locked.item_id)!==itemId||Number(locked.version)!==expected){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
        const changed=(await db.prepare('UPDATE work_subtasks SET title=?,due_date=?,is_completed=?,sort_order=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND version=?')
          .run(input.title,input.dueDate,input.isCompleted?1:0,input.sortOrder,s.id,id,s.company_id,expected));
        if(Number(changed.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
        const row=(await workSubtaskRow(s.company_id,id));
        (await writeAudit(s.company_id,s.id,'work_subtask.update','work_subtask',id,{itemId,version:expected,isCompleted:Boolean(existing.is_completed),sortOrder:Number(existing.sort_order)},{itemId,version:Number(row.version),isCompleted:input.isCompleted,sortOrder:input.sortOrder}));
        const after=(await workItemRow(s.company_id,itemId));
        (await db.exec('COMMIT')); return json(res,200,{subtask:serializeWorkSubtask(row),item:(await serializeWorkItem(after))});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    const adminWorkItem=path.match(/^\/api\/admin\/work-items\/(\d+)$/);
    if(adminWorkItem&&(req.method==='PATCH'||req.method==='DELETE')){
      const s=(await requirePermission(req,res,'work_boards:manage')); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminWorkItem[1]); const existing=(await workItemRow(s.company_id,id));
      if(!existing||!Number(existing.is_active))return json(res,404,{error:'not_found'});
      const b=await readJson(req); const expected=Number(b.expectedVersion);
      if(!Number.isSafeInteger(expected)||expected<=0)return json(res,400,{error:'expected_version_required'});
      if(expected!==Number(existing.version))return json(res,409,{error:'version_conflict'});
      if(req.method==='DELETE'){
        (await db.exec('BEGIN IMMEDIATE'));
        try{
          const locked=(await workItemRow(s.company_id,id));
          if(!locked||!Number(locked.is_active)||Number(locked.version)!==expected){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
          const changed=(await db.prepare('UPDATE work_items SET is_active=0,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND version=? AND is_active=1')
            .run(s.id,id,s.company_id,expected));
          if(Number(changed.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
          (await writeAudit(s.company_id,s.id,'work_item.archive','work_item',id,{boardId:Number(existing.board_id),taskKey:existing.task_key,version:expected},{boardId:Number(existing.board_id),taskKey:existing.task_key,version:expected+1,isActive:false}));
           (await notifyWorkBoardTaskChange({companyId:s.company_id,actorUserId:s.id,before:existing,after:{...existing,version:expected+1,is_active:0},eventKind:'archive',actionEn:'was archived',actionJa:'がアーカイブされました',priority:'high'}));
          (await db.exec('COMMIT')); return json(res,200,{ok:true});
        }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
      }
      let input; try{input=normalizeWorkItemInput(b,existing);}catch{return json(res,400,{error:'invalid_work_item'});}
      const assignees=(await resolveWorkAssignees(s.company_id,b));
      if(assignees==='invalid')return json(res,400,{error:'invalid_assignee'});
      const sortOrder=Number(b.sortOrder===undefined?existing.sort_order:b.sortOrder);
      if(!Number.isSafeInteger(sortOrder)||sortOrder<0)return json(res,400,{error:'invalid_work_item'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const locked=(await workItemRow(s.company_id,id));
        if(!locked||!Number(locked.is_active)||Number(locked.version)!==expected){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
        const beforeAssigneeIds=(await workItemAssigneeIds(id)),nextAssigneeIds=assignees===undefined?beforeAssigneeIds:assignees;
        const changed=(await db.prepare('UPDATE work_items SET title=?,description=?,assignee_user_id=?,priority=?,start_date=?,due_date=?,labels_json=?,sort_order=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND version=? AND is_active=1')
          .run(input.title,input.description,nextAssigneeIds[0]||null,input.priority,input.startDate,input.dueDate,JSON.stringify(input.labels),sortOrder,s.id,id,s.company_id,expected));
        if(Number(changed.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
        if(assignees!==undefined)(await replaceWorkItemAssignees(s.company_id,id,nextAssigneeIds,s.id));
        const row=(await workItemRow(s.company_id,id));
        (await writeAudit(s.company_id,s.id,'work_item.update','work_item',id,
          {boardId:Number(existing.board_id),taskKey:existing.task_key,priority:existing.priority,hasDueDate:existing.due_date!==null&&existing.due_date!==undefined,labelCount:(parseAuditJson(existing.labels_json)||[]).length,assigneeNames:(await mapAsync(beforeAssigneeIds, async id=>(await workItemAssignee(id,s.company_id))?.displayName)).filter(Boolean),sortOrder:Number(existing.sort_order),version:expected},
          {boardId:Number(row.board_id),taskKey:row.task_key,priority:row.priority,hasDueDate:row.due_date!==null&&row.due_date!==undefined,labelCount:input.labels.length,assigneeNames:(await workItemAssignees(id,s.company_id)).map(a=>a.displayName),sortOrder,version:Number(row.version)}));
         const trackedChange=workBoardTrackedChange(existing,row,beforeAssigneeIds,(await workItemAssigneeIds(id)));
         if(trackedChange)(await notifyWorkBoardTaskChange({companyId:s.company_id,actorUserId:s.id,before:existing,after:row,...trackedChange}));
        (await db.exec('COMMIT')); return json(res,200,{item:(await serializeWorkItem(row))});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    if(req.method==='GET'&&path==='/api/admin/materials'){
      const s=(await requirePermission(req,res,'guides:manage')); if(!s)return; const category=url.searchParams.get('category')||''; const include=url.searchParams.get('includeUnpublished')==='1';
      const categories=(await db.prepare('SELECT id,category_key,name_en,name_ja,sort_order,is_active FROM material_categories WHERE company_id=? AND is_active=1 ORDER BY sort_order,id').all(s.company_id)); const where=['m.company_id=?']; const args=[s.company_id]; if(category){where.push('c.category_key=?');args.push(category);} if(!include)where.push('m.is_published=1');
      const rows=(await db.prepare("SELECT m.*,c.category_key,c.name_en category_name_en,c.name_ja category_name_ja,c.is_active category_active,f.original_name,f.mime_type,f.size_bytes FROM guide_materials m JOIN material_categories c ON c.id=m.category_id LEFT JOIN files f ON f.id=m.file_id AND f.company_id=m.company_id AND f.purpose='guide_material' WHERE "+where.join(' AND ')+' ORDER BY c.sort_order,m.sort_order,m.id').all(...args));
      return json(res,200,{categories:categories.map(c=>({id:Number(c.id),key:c.category_key,nameEn:c.name_en,nameJa:c.name_ja,sortOrder:Number(c.sort_order),isActive:Boolean(c.is_active)})),materials:rows.map(serializeMaterial)});
    }
    if(req.method==='POST'&&path==='/api/admin/materials'){
      const s=(await requirePermission(req,res,'guides:manage')); if(!s||!requireCsrf(req,res,s))return; const b=await readJson(req); const categoryKey=String(b.categoryKey||''); const category=(await db.prepare('SELECT * FROM material_categories WHERE company_id=? AND category_key=? AND is_active=1').get(s.company_id,categoryKey)); if(!category)return json(res,400,{error:'invalid_category'}); let input; try{input=normalizeMaterialInput(b);}catch{return json(res,400,{error:'invalid_material'});}
      (await db.exec('BEGIN IMMEDIATE')); try { const r=(await db.prepare('INSERT INTO guide_materials(company_id,category_id,title,description,sort_order,is_published,file_id,version,created_by,updated_by) VALUES(?,?,?,?,?,?,NULL,1,?,?)').run(s.company_id,category.id,input.title,input.description,input.sortOrder,input.published?1:0,s.id,s.id)); const row=(await materialRow(s.company_id,Number(r.lastInsertRowid))); (await writeAudit(s.company_id,s.id,'guide_material.create','guide_material',row.id,null,{version:1,categoryKey,sortOrder:input.sortOrder,published:input.published,hasTitle:Boolean(input.title),hasDescription:Boolean(input.description)})); (await db.exec('COMMIT')); return json(res,201,{material:serializeMaterial(row)}); } catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    const adminMaterialItem=path.match(/^\/api\/admin\/materials\/(\d+)$/);
    if(adminMaterialItem&&(req.method==='PATCH'||req.method==='DELETE')){
      const s=(await requirePermission(req,res,'guides:manage')); if(!s||!requireCsrf(req,res,s))return; const id=Number(adminMaterialItem[1]); const existing=(await materialRow(s.company_id,id)); if(!existing)return json(res,404,{error:'not_found'}); const b=await readJson(req); const expected=Number(b.expectedVersion); if(!Number.isSafeInteger(expected)||expected<=0)return json(res,400,{error:'expected_version_required'});
      if(req.method==='DELETE'){ const oldFileId=existing.file_id; (await db.exec('BEGIN IMMEDIATE')); try { const locked=(await materialRow(s.company_id,id)); if(!locked||Number(locked.version)!==expected){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});} const d=(await db.prepare('DELETE FROM guide_materials WHERE id=? AND company_id=? AND version=?').run(id,s.company_id,expected)); if(Number(d.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});} (await writeAudit(s.company_id,s.id,'guide_material.delete','guide_material',id,{version:expected,hasFile:Boolean(oldFileId)},null)); (await db.exec('COMMIT')); if(oldFileId!==null)(await cleanupMaterialFile(s.company_id,oldFileId)); return json(res,200,{ok:true}); } catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;} }
      let input; try{input=normalizeMaterialInput(b,existing);}catch{return json(res,400,{error:'invalid_material'});} let category=(await db.prepare('SELECT * FROM material_categories WHERE company_id=? AND id=? AND is_active=1').get(s.company_id,existing.category_id)); if(b.categoryKey!==undefined){category=(await db.prepare('SELECT * FROM material_categories WHERE company_id=? AND category_key=? AND is_active=1').get(s.company_id,String(b.categoryKey))); if(!category)return json(res,400,{error:'invalid_category'});} if(!category)return json(res,400,{error:'invalid_category'});
      (await db.exec('BEGIN IMMEDIATE')); try { const locked=(await materialRow(s.company_id,id)); if(!locked||Number(locked.version)!==expected){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});} const u=(await db.prepare('UPDATE guide_materials SET category_id=?,title=?,description=?,sort_order=?,is_published=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND company_id=? AND version=?').run(category.id,input.title,input.description,input.sortOrder,input.published?1:0,s.id,id,s.company_id,expected)); if(Number(u.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});} const row=(await materialRow(s.company_id,id)); (await writeAudit(s.company_id,s.id,'guide_material.update','guide_material',id,{version:expected,categoryKey:existing.category_key,sortOrder:Number(existing.sort_order),published:Boolean(existing.is_published),hasTitle:Boolean(existing.title),hasDescription:Boolean(existing.description)},{version:Number(row.version),categoryKey:row.category_key,sortOrder:input.sortOrder,published:input.published,hasTitle:Boolean(input.title),hasDescription:Boolean(input.description)})); (await db.exec('COMMIT')); return json(res,200,{material:serializeMaterial(row)}); } catch(e){try{(await db.exec('ROLLBACK'))}catch{};throw e;}
    }
    if(req.method==='GET'&&path==='/api/admin/transportation-claims'){
      const s=(await requirePermission(req,res,'transport:view_all'));if(!s)return;
      const status=url.searchParams.get('status')||'active';
      const month=url.searchParams.get('month')||'';
      const rawUserId=url.searchParams.get('userId');
      const claimType=url.searchParams.get('claimType')||'';
      if(!(status==='active'||status==='all'||TRANSPORT_STATUSES.has(status))||
          (month&&!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month))||
          (claimType&&!TRANSPORT_TYPES.has(claimType)))return json(res,400,{error:'invalid_filter'});
      let userId=null;
      if(rawUserId!==null){
        userId=Number(rawUserId);
        if(!/^[1-9]\d*$/.test(rawUserId)||!Number.isSafeInteger(userId))return json(res,400,{error:'invalid_filter'});
        if(!(await transportUser(s.company_id,userId)))return json(res,404,{error:'not_found'});
      }
      const where=['company_id=?'],args=[s.company_id];
      if(status==='active')where.push("status IN ('submitted','correction_requested')");
      else if(status!=='all'){where.push('status=?');args.push(status);}
      if(month){where.push("substr(claim_date,1,7)=?");args.push(month);}
      if(userId!==null){where.push('user_id=?');args.push(userId);}
      if(claimType){where.push('claim_type=?');args.push(claimType);}
      const rows=(await db.prepare(`SELECT id,status,amount_yen FROM transportation_claims
        WHERE ${where.join(' AND ')} ORDER BY claim_date DESC,id DESC`).all(...args));
      const claims=(await mapAsync(rows, async row=>transportClaimSnapshot((await transportClaimRow(s.company_id,row.id)))));
      const submitted=rows.filter(row=>row.status==='submitted').length;
      const correctionRequested=rows.filter(row=>row.status==='correction_requested').length;
      const approved=rows.filter(row=>row.status==='approved').length;
      const rejected=rows.filter(row=>row.status==='rejected').length;
      const users=(await mapAsync((await db.prepare(`SELECT id,display_name,role FROM users
        WHERE company_id=? AND is_active=1 AND role IN ('guide','training_guide')
        ORDER BY display_name,id`).all(s.company_id)), async user=>({
          id:Number(user.id),displayName:user.display_name,role:user.role,
          eligibleTours:(await transportEligibleTours(s.company_id,Number(user.id)))
        })));
      return json(res,200,{
        claims,
        counts:{all:rows.length,submitted,correctionRequested,approved,rejected,active:submitted+correctionRequested},
        submittedTotalYen:transportTotalString(rows,'submitted'),
        approvedTotalYen:transportTotalString(rows,'approved'),
        options:{users}
      });
    }
    if(req.method==='POST'&&path==='/api/admin/transportation-claims'){
      const s=(await requirePermission(req,res,'transport:manage_all'));if(!s||!requireCsrf(req,res,s))return;
      const body=await readJson(req);
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const userId=Number(body.userId);
        if(!Number.isSafeInteger(userId)||userId<1||!(await transportUser(s.company_id,userId,{activeOnly:true}))){
          (await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});
        }
        let input;
        try{input=(await normalizeTransportClaimInput(body,{companyId:s.company_id,userId,isManager:true}));}
        catch(error){
          (await db.exec('ROLLBACK'));
          const code=String(error?.message||'invalid_claim_type');
          return json(res,code==='not_found'?404:400,{error:code});
        }
        const result=(await db.prepare(`INSERT INTO transportation_claims(
            company_id,user_id,claim_type,tour_id,claim_date,amount_yen,route,reason,receipt_file_id,status,
            submitted_at,created_by,updated_by,manager_override_reason,version
          ) VALUES(?,?,?,?,?,?,?,?,NULL,'submitted',CURRENT_TIMESTAMP,?,?,?,1)`).run(
          s.company_id,userId,input.claimType,input.tourId,input.claimDate,input.amountYen,input.route,input.reason,
          s.id,s.id,input.managerOverrideReason
        ));
        const id=Number(result.lastInsertRowid);
        const claim=transportClaimSnapshot((await transportClaimRow(s.company_id,id)));
        (await writeAudit(
          s.company_id,s.id,'transportation_claim.create','transportation_claim',id,null,
          transportAuditSnapshot(claim,{changedFields:transportAuditChangedFields(null,claim),reasonFlags:transportAuditReasonFlags(claim)})
        ));
        (await notifyTransportGuide(s.company_id,userId,s.id,claim,'create'));
        (await db.exec('COMMIT'));
        return json(res,201,{claim});
      }catch(error){
        try{(await db.exec('ROLLBACK'));}catch{}
        const code=transportConstraintError(error);if(code)return json(res,409,{error:code});
        throw error;
      }
    }
    const adminTransportClaimItem=path.match(/^\/api\/admin\/transportation-claims\/(\d+)$/);
    if(adminTransportClaimItem&&req.method==='PATCH'){
      const s=(await requirePermission(req,res,'transport:manage_all'));if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminTransportClaimItem[1]),body=await readJson(req),expectedVersion=body.expectedVersion;
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const existing=(await transportClaimRow(s.company_id,id));
        if(!existing){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        if(!Number.isInteger(expectedVersion)||expectedVersion<=0||expectedVersion!==Number(existing.version)){
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{claim:transportClaimSnapshot(existing)}});
        }
        if(existing.status==='approved'||existing.status==='rejected'){
          (await db.exec('ROLLBACK'));return json(res,400,{error:'claim_final'});
        }
        if(existing.status!=='submitted'&&existing.status!=='correction_requested'){
          (await db.exec('ROLLBACK'));return json(res,400,{error:'invalid_transition'});
        }
        const userId=body.userId===undefined?Number(existing.user_id):Number(body.userId);
        const owner=Number.isSafeInteger(userId)&&userId>0
          ? (await transportUser(s.company_id,userId,{activeOnly:userId!==Number(existing.user_id)}))
          : null;
        if(!owner){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        let input;
        try{input=(await normalizeTransportClaimInput(body,{companyId:s.company_id,userId,isManager:true,existing}));}
        catch(error){
          (await db.exec('ROLLBACK'));
          const code=String(error?.message||'invalid_claim_type');
          return json(res,code==='not_found'?404:400,{error:code});
        }
        const changed=(await db.prepare(`UPDATE transportation_claims SET
            user_id=?,claim_type=?,tour_id=?,claim_date=?,amount_yen=?,route=?,reason=?,manager_override_reason=?,updated_by=?,
            version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND version=? AND status IN ('submitted','correction_requested')`).run(
          userId,input.claimType,input.tourId,input.claimDate,input.amountYen,input.route,input.reason,
          input.managerOverrideReason,s.id,id,s.company_id,expectedVersion
        ));
        if(changed.changes!==1){
          const latest=(await transportClaimRow(s.company_id,id));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{claim:transportClaimSnapshot(latest)}});
        }
        const before=transportClaimSnapshot(existing),claim=transportClaimSnapshot((await transportClaimRow(s.company_id,id)));
        (await writeAudit(
          s.company_id,s.id,'transportation_claim.update','transportation_claim',id,
          transportAuditSnapshot(before,{reasonFlags:transportAuditReasonFlags(before)}),
          transportAuditSnapshot(claim,{changedFields:transportAuditChangedFields(before,claim),reasonFlags:transportAuditReasonFlags(claim)})
        ));
        (await notifyTransportGuide(s.company_id,before.user.id,s.id,claim,'update'));
        if(claim.user.id!==before.user.id)(await notifyTransportGuide(s.company_id,claim.user.id,s.id,claim,'update'));
        (await db.exec('COMMIT'));
        return json(res,200,{claim});
      }catch(error){
        try{(await db.exec('ROLLBACK'));}catch{}
        const code=transportConstraintError(error);if(code)return json(res,409,{error:code});
        throw error;
      }
    }
    const adminTransportReview=path.match(/^\/api\/admin\/transportation-claims\/(\d+)\/review$/);
    if(adminTransportReview&&req.method==='POST'){
      const s=(await requirePermission(req,res,'transport:manage_all'));if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminTransportReview[1]),body=await readJson(req),expectedVersion=body.expectedVersion;
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const existing=(await transportClaimRow(s.company_id,id));
        if(!existing){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        if(!Number.isInteger(expectedVersion)||expectedVersion<=0||expectedVersion!==Number(existing.version)){
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{claim:transportClaimSnapshot(existing)}});
        }
        const status=String(body.status||'');
        if(!['approved','rejected','correction_requested'].includes(status)){
          (await db.exec('ROLLBACK'));return json(res,400,{error:'invalid_transition'});
        }
        const reviewNote=String(body.reviewNote||'').trim();
        if(reviewNote.length>TRANSPORT_NOTE_MAX||((status==='rejected'||status==='correction_requested')&&!reviewNote)){
          (await db.exec('ROLLBACK'));return json(res,400,{error:'review_note_required'});
        }
        if(existing.status!=='submitted'){
          (await db.exec('ROLLBACK'));return json(res,400,{error:'invalid_transition'});
        }
        const changed=(await db.prepare(`UPDATE transportation_claims SET
            status=?,reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP,review_note=?,updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND version=? AND status='submitted'`).run(
          status,s.id,reviewNote||null,s.id,id,s.company_id,expectedVersion
        ));
        if(changed.changes!==1){
          const latest=(await transportClaimRow(s.company_id,id));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{claim:transportClaimSnapshot(latest)}});
        }
        const before=transportClaimSnapshot(existing),claim=transportClaimSnapshot((await transportClaimRow(s.company_id,id)));
        (await writeAudit(
          s.company_id,s.id,'transportation_claim.review','transportation_claim',id,
          transportAuditSnapshot(before,{reasonFlags:transportAuditReasonFlags(before)}),
          transportAuditSnapshot(claim,{changedFields:transportAuditChangedFields(before,claim),reasonFlags:transportAuditReasonFlags(claim)})
        ));
        (await notifyTransportGuide(s.company_id,claim.user.id,s.id,claim,status));
        (await db.exec('COMMIT'));
        return json(res,200,{claim});
      }catch(error){try{(await db.exec('ROLLBACK'));}catch{}throw error;}
    }
    const adminTransportReopen=path.match(/^\/api\/admin\/transportation-claims\/(\d+)\/reopen$/);
    if(adminTransportReopen&&req.method==='POST'){
      const s=(await requirePermission(req,res,'transport:manage_all'));if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminTransportReopen[1]),body=await readJson(req),expectedVersion=body.expectedVersion;
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const existing=(await transportClaimRow(s.company_id,id));
        if(!existing){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        if(!Number.isInteger(expectedVersion)||expectedVersion<=0||expectedVersion!==Number(existing.version)){
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{claim:transportClaimSnapshot(existing)}});
        }
        const reopenReason=String(body.reopenReason||'').trim();
        if(!reopenReason||reopenReason.length>TRANSPORT_NOTE_MAX){
          (await db.exec('ROLLBACK'));return json(res,400,{error:'reopen_reason_required'});
        }
        if(existing.status!=='approved'&&existing.status!=='rejected'){
          (await db.exec('ROLLBACK'));return json(res,400,{error:'invalid_transition'});
        }
        const changed=(await db.prepare(`UPDATE transportation_claims SET
            status='submitted',reviewed_by=NULL,reviewed_at=NULL,review_note=NULL,
            reopened_by=?,reopened_at=CURRENT_TIMESTAMP,reopen_reason=?,updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND version=? AND status IN ('approved','rejected')`).run(
          s.id,reopenReason,s.id,id,s.company_id,expectedVersion
        ));
        if(changed.changes!==1){
          const latest=(await transportClaimRow(s.company_id,id));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{claim:transportClaimSnapshot(latest)}});
        }
        const before=transportClaimSnapshot(existing),claim=transportClaimSnapshot((await transportClaimRow(s.company_id,id)));
        (await writeAudit(
          s.company_id,s.id,'transportation_claim.reopen','transportation_claim',id,
          transportAuditSnapshot(before,{reasonFlags:transportAuditReasonFlags(before)}),
          transportAuditSnapshot(claim,{changedFields:transportAuditChangedFields(before,claim),reasonFlags:transportAuditReasonFlags(claim)})
        ));
        (await notifyTransportGuide(s.company_id,claim.user.id,s.id,claim,'reopen'));
        (await db.exec('COMMIT'));
        return json(res,200,{claim});
      }catch(error){try{(await db.exec('ROLLBACK'));}catch{}throw error;}
    }

    if(req.method==='GET'&&path==='/api/transportation-claims'){
      const s=(await requirePermission(req,res,'transport:manage_self'));if(!s)return;
      const status=url.searchParams.get('status')||'active',month=url.searchParams.get('month')||'';
      if(!(status==='active'||status==='all'||TRANSPORT_STATUSES.has(status))||
          (month&&!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)))return json(res,400,{error:'invalid_filter'});
      const where=['company_id=?','user_id=?'],args=[s.company_id,s.id];
      if(status==='active')where.push("status IN ('submitted','correction_requested')");
      else if(status!=='all'){where.push('status=?');args.push(status);}
      if(month){where.push("substr(claim_date,1,7)=?");args.push(month);}
      const claimIds=(await db.prepare(`SELECT id FROM transportation_claims WHERE ${where.join(' AND ')} ORDER BY claim_date DESC,id DESC`).all(...args));
      const claims=(await mapAsync(claimIds, async row=>transportClaimSnapshot((await transportClaimRow(s.company_id,row.id,s.id)))));
      return json(res,200,{claims,eligibleTours:(await transportEligibleTours(s.company_id,s.id))});
    }
    if(req.method==='POST'&&path==='/api/transportation-claims'){
      const s=(await requirePermission(req,res,'transport:manage_self'));if(!s||!requireCsrf(req,res,s))return;
      const body=await readJson(req);let input;
      try{input=(await normalizeTransportClaimInput(body,{companyId:s.company_id,userId:s.id,isManager:false}));}
      catch(error){const code=String(error?.message||'invalid_claim_type');return json(res,code==='not_found'?404:400,{error:code});}
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const result=(await db.prepare(`INSERT INTO transportation_claims(
            company_id,user_id,claim_type,tour_id,claim_date,amount_yen,route,reason,receipt_file_id,status,
            submitted_at,created_by,updated_by,manager_override_reason,version
          ) VALUES(?,?,?,?,?,?,?,?,NULL,'submitted',CURRENT_TIMESTAMP,?,?,?,1)`).run(
          s.company_id,s.id,input.claimType,input.tourId,input.claimDate,input.amountYen,input.route,input.reason,
          s.id,s.id,input.managerOverrideReason
        ));
        const claim=transportClaimSnapshot((await transportClaimRow(s.company_id,Number(result.lastInsertRowid),s.id)));
        (await writeAudit(
          s.company_id,s.id,'transportation_claim.create','transportation_claim',claim.id,null,
          transportAuditSnapshot(claim,{changedFields:transportAuditChangedFields(null,claim),reasonFlags:transportAuditReasonFlags(claim)})
        ));
        (await notifyTransportManagers(s.company_id,s.id,claim,'create'));
        (await db.exec('COMMIT'));
        return json(res,201,{claim});
      }catch(error){
        try{(await db.exec('ROLLBACK'));}catch{}
        const code=transportConstraintError(error);if(code)return json(res,409,{error:code});
        throw error;
      }
    }
    const transportClaimItem=path.match(/^\/api\/transportation-claims\/(\d+)$/);
    if(transportClaimItem&&req.method==='PATCH'){
      const s=(await requirePermission(req,res,'transport:manage_self'));if(!s||!requireCsrf(req,res,s))return;
      const id=Number(transportClaimItem[1]),body=await readJson(req),expectedVersion=body.expectedVersion;
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const existing=(await transportClaimRow(s.company_id,id,s.id));
        if(!existing){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        if(!Number.isInteger(expectedVersion)||expectedVersion<=0||expectedVersion!==Number(existing.version)){
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{claim:transportClaimSnapshot(existing)}});
        }
        if(existing.status==='approved'||existing.status==='rejected'){
          (await db.exec('ROLLBACK'));return json(res,400,{error:'claim_final'});
        }
        if(existing.status!=='submitted'&&existing.status!=='correction_requested'){
          (await db.exec('ROLLBACK'));return json(res,400,{error:'invalid_transition'});
        }
        let input;
        try{input=(await normalizeTransportClaimInput(body,{companyId:s.company_id,userId:s.id,isManager:false,existing}));}
        catch(error){
          (await db.exec('ROLLBACK'));
          const code=String(error?.message||'invalid_claim_type');
          return json(res,code==='not_found'?404:400,{error:code});
        }
        const changed=(await db.prepare(`UPDATE transportation_claims SET
            claim_type=?,tour_id=?,claim_date=?,amount_yen=?,route=?,reason=?,manager_override_reason=?,updated_by=?,
            status='submitted',
            reviewed_by=CASE WHEN status='correction_requested' THEN NULL ELSE reviewed_by END,
            reviewed_at=CASE WHEN status='correction_requested' THEN NULL ELSE reviewed_at END,
            review_note=CASE WHEN status='correction_requested' THEN NULL ELSE review_note END,
            submitted_at=CASE WHEN status='correction_requested' THEN CURRENT_TIMESTAMP ELSE submitted_at END,
            version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND user_id=? AND version=?
            AND status IN ('submitted','correction_requested')`).run(
          input.claimType,input.tourId,input.claimDate,input.amountYen,input.route,input.reason,input.managerOverrideReason,s.id,
          id,s.company_id,s.id,expectedVersion
        ));
        if(changed.changes!==1){
          const latest=transportClaimSnapshot((await transportClaimRow(s.company_id,id,s.id)));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{claim:latest}});
        }
        const before=transportClaimSnapshot(existing),claim=transportClaimSnapshot((await transportClaimRow(s.company_id,id,s.id)));
        const action=existing.status==='correction_requested'?'resubmit':'update';
        (await writeAudit(
          s.company_id,s.id,
          `transportation_claim.${action}`,
          'transportation_claim',id,
          transportAuditSnapshot(before,{reasonFlags:transportAuditReasonFlags(before)}),
          transportAuditSnapshot(claim,{changedFields:transportAuditChangedFields(before,claim),reasonFlags:transportAuditReasonFlags(claim)})
        ));
        (await notifyTransportManagers(s.company_id,s.id,claim,action));
        (await db.exec('COMMIT'));
        return json(res,200,{claim});
      }catch(error){
        try{(await db.exec('ROLLBACK'));}catch{}
        const code=transportConstraintError(error);if(code)return json(res,409,{error:code});
        throw error;
      }
    }

    const transportReceipt=path.match(/^\/api\/transportation-claims\/(\d+)\/receipt$/);
    if(transportReceipt&&(req.method==='GET'||req.method==='POST'||req.method==='DELETE')){
      // Authorization and CSRF are settled before a single body byte is read.
      const s=(await requirePermission(req,res,'transport:manage_self'));if(!s)return;
      if(req.method!=='GET'&&!requireCsrf(req,res,s))return;
      // `return await`, not a bare `return`: returning the promise hands any rejection past this
      // handler's try/catch, turning an internal fault into a process-killing unhandled rejection.
      return await handleTransportReceipt(req,res,url,s,Number(transportReceipt[1]),s.id);
    }
    const adminTransportReceipt=path.match(/^\/api\/admin\/transportation-claims\/(\d+)\/receipt$/);
    if(adminTransportReceipt&&(req.method==='GET'||req.method==='POST'||req.method==='DELETE')){
      const s=(await requirePermission(req,res,req.method==='GET'?'transport:view_all':'transport:manage_all'));if(!s)return;
      if(req.method!=='GET'&&!requireCsrf(req,res,s))return;
      // ownerUserId null: a Manager reaches any claim in their own company, and only their own company.
      return await handleTransportReceipt(req,res,url,s,Number(adminTransportReceipt[1]),null);
    }

    if(req.method==='GET'&&path==='/api/activity/quarter-summary'){
      const s=(await requireAuth(req,res));if(!s)return;
      const quarter=String(url.searchParams.get('quarter')||reviewQuarterForDate().quarterKey),summary=(await activityQuarterSummary(s.company_id,s.id,quarter));
      if(!summary)return json(res,400,{error:'invalid_quarter'});
      return json(res,200,summary);
    }
    if(req.method==='GET'&&path==='/api/activity/comparison'){
      const s=(await requireAuth(req,res));if(!s)return;
      const quarter=String(url.searchParams.get('quarter')||reviewQuarterForDate().quarterKey),comparison=(await activityComparison(s.company_id,s.id,quarter));
      if(!comparison)return json(res,400,{error:'invalid_quarter'});
      return json(res,200,comparison);
    }
    if(req.method==='GET'&&path==='/api/activity/summary'){
      const s=(await requireAuth(req,res));if(!s)return;
      // Deliberately ignores any userId parameter: a guide only ever sees themselves.
      const month=activitySummaryMonth(url.searchParams.get('month'));
      if(!month)return json(res,400,{error:'invalid_month'});
      return json(res,200,(await activitySummary(s.company_id,s.id,month)));
    }

    if(req.method==='GET'&&path==='/api/admin/activity/quarter-summary'){
      const s=(await requirePermission(req,res,'activity:view_all'));if(!s)return;
      const quarter=String(url.searchParams.get('quarter')||reviewQuarterForDate().quarterKey),userId=Number(url.searchParams.get('userId')||0),target=(await db.prepare('SELECT id FROM users WHERE id=? AND company_id=? AND role IN (\'guide\',\'training_guide\')').get(userId,s.company_id)),summary=target?(await activityQuarterSummary(s.company_id,userId,quarter)):null;
      if(!summary)return json(res,400,{error:target?'invalid_quarter':'invalid_user'});
      return json(res,200,summary);
    }
    if(req.method==='GET'&&path==='/api/admin/activity/summary'){
      const s=(await requirePermission(req,res,'activity:view_all'));if(!s)return;
      const month=activitySummaryMonth(url.searchParams.get('month'));
      if(!month)return json(res,400,{error:'invalid_month'});
      const userId=Number(url.searchParams.get('userId')||0);
      if(!Number.isInteger(userId)||userId<=0)return json(res,400,{error:'invalid_user'});
      const target=(await db.prepare('SELECT id FROM users WHERE id=? AND company_id=?').get(userId,s.company_id));
      if(!target)return json(res,404,{error:'not_found'});
      return json(res,200,(await activitySummary(s.company_id,userId,month)));
    }

    if(req.method==='GET'&&path==='/api/admin/activity/notes'){
      const s=(await requireAuth(req,res));if(!s)return;
      if(!hasPermission(s,'training:view_all')&&!hasPermission(s,'activity:view_all'))return json(res,403,{error:'forbidden'});
      const raw=String(url.searchParams.get('userId')||''),userId=Number(raw);
      if(!/^[1-9]\d*$/.test(raw)||!Number.isSafeInteger(userId))return json(res,400,{error:'invalid_user'});
      const target=(await db.prepare("SELECT id FROM users WHERE id=? AND company_id=? AND role IN ('guide','training_guide')").get(userId,s.company_id));
      if(!target)return json(res,404,{error:'not_found'});
      const snapshot=(await trainingSnapshot(s.company_id,userId)),items=(snapshot?.notes||[]).map(note=>({type:note.source,date:note.date,author:note.recordedBy||'',text:note.note}));
      if(snapshot?.managerNote?.text)items.push({type:'training_manager_note',date:String(snapshot.managerNote.updatedAt||'').slice(0,10),author:snapshot.managerNote.updatedBy||'',text:snapshot.managerNote.text});
      if(hasPermission(s,'review_cycles:manage')||hasPermission(s,'review_goals:manage')){
        const goals=(await db.prepare(`SELECT rg.*,rc.period_start,mu.display_name author_name FROM review_goals rg JOIN review_cycles rc ON rc.id=rg.cycle_id LEFT JOIN users mu ON mu.id=rc.manager_id WHERE rc.company_id=? AND rc.guide_id=? ORDER BY rg.updated_at DESC,rg.id DESC`).all(s.company_id,userId));
        for(const goal of goals){const detail=[goal.title,goal.description,goal.target_text].filter(value=>String(value||'').trim()).join(' — ');if(detail)items.push({type:'review_goal',date:String(goal.updated_at||goal.period_start||'').slice(0,10),author:goal.author_name||'',text:detail});}
        const evaluations=(await db.prepare(`SELECT re.*,mu.display_name author_name FROM review_evaluations re JOIN review_cycles rc ON rc.id=re.cycle_id LEFT JOIN users mu ON mu.id=re.manager_id WHERE rc.company_id=? AND rc.guide_id=? ORDER BY re.updated_at DESC,re.id DESC`).all(s.company_id,userId));
        for(const evaluation of evaluations){const text=[evaluation.summary,evaluation.next_steps].filter(value=>String(value||'').trim()).join(' — ');if(text)items.push({type:'review_manager_note',date:String(evaluation.updated_at||'').slice(0,10),author:evaluation.author_name||'',text});}
      }
      items.sort((a,b)=>String(b.date).localeCompare(String(a.date)));
      return json(res,200,{items});
    }

    if(req.method==='GET'&&path==='/api/admin/activity/ranking'){
      const s=(await requireAuth(req,res));if(!s)return;if(!hasPermission(s,'activity:view_all'))return json(res,403,{error:'forbidden'});
      const month=activitySummaryMonth(url.searchParams.get('month')),type=String(url.searchParams.get('type')||'');
      if(!month||(!ACTIVITY_TYPES.has(type)&&type!=='reviews'&&type!=='review_rate'))return json(res,400,{error:'invalid_filter'});
      return json(res,200,(await activityRanking(s.company_id,month,type)));
    }

    if(req.method==='GET'&&path==='/api/admin/activity'){
      const s=(await requirePermission(req,res,'activity:view_all'));if(!s)return;
      const month=url.searchParams.get('month')||'',type=url.searchParams.get('type')||'';
      const rawUserId=url.searchParams.get('userId');
      if((month&&!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month))||(type&&!ACTIVITY_TYPES.has(type)))
        return json(res,400,{error:'invalid_filter'});
      let userId=null;
      if(rawUserId!==null){
        userId=Number(rawUserId);
        if(!/^[1-9]\d*$/.test(rawUserId)||!Number.isSafeInteger(userId))return json(res,400,{error:'invalid_filter'});
        // A guide from another company is refused outright rather than answered with an empty list,
        // which would confirm the id exists somewhere.
        if(!(await activityUserRow(s.company_id,userId)))return json(res,404,{error:'not_found'});
      }
      const where=['company_id=?'],args=[s.company_id];
      if(month){where.push("substr(activity_date,1,7)=?");args.push(month);}
      if(type){where.push('activity_type=?');args.push(type);}
      if(userId!==null){where.push('user_id=?');args.push(userId);}
      const ids=(await db.prepare(`SELECT id FROM guide_activity_logs WHERE ${where.join(' AND ')}
        ORDER BY activity_date DESC,id DESC`).all(...args));
      const entries=(await mapAsync(ids, async row=>activitySnapshot((await activityRow(s.company_id,row.id)))));
      const users=(await db.prepare(`SELECT id,display_name,role FROM users
        WHERE company_id=? AND is_active=1 AND role IN ('guide','training_guide')
        ORDER BY display_name,id`).all(s.company_id)).map(user=>({
          id:Number(user.id),displayName:user.display_name,role:user.role
        }));
      return json(res,200,{entries,options:{users}});
    }
    const adminActivityItem=path.match(/^\/api\/admin\/activity\/(\d+)$/);
    if(adminActivityItem&&(req.method==='PATCH'||req.method==='DELETE')){
      const s=(await requirePermission(req,res,'activity:manage_all'));if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminActivityItem[1]),body=await readJson(req),expectedVersion=body.expectedVersion;
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const existing=(await activityRow(s.company_id,id));
        if(!existing){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        if(!Number.isInteger(expectedVersion)||expectedVersion<=0||expectedVersion!==Number(existing.version)){
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{entry:activitySnapshot(existing)}});
        }
        // A Manager is deliberately not bound by the guide's 90 day window: correcting an aged entry
        // before a review meeting is exactly the case this route exists for.
        if(req.method==='DELETE'){
          const changed=(await db.prepare(`DELETE FROM guide_activity_logs
            WHERE id=? AND company_id=? AND version=?`).run(id,s.company_id,expectedVersion));
          if(changed.changes!==1){
            const latest=activitySnapshot((await activityRow(s.company_id,id)));
            (await db.exec('ROLLBACK'));
            return json(res,409,{error:'version_conflict',latest:{entry:latest}});
          }
          (await writeAudit(s.company_id,s.id,'guide_activity.delete','guide_activity',id,activityAuditPayload(existing),null));
          (await notifyActivityCorrection({companyId:s.company_id,ownerUserId:Number(existing.user_id),actorUserId:s.id,row:existing,action:'delete'}));
          (await db.exec('COMMIT'));
          return json(res,200,{ok:true});
        }
        let input;
        try{input=(await normalizeActivityInput(body,{companyId:s.company_id,userId:Number(existing.user_id),existing,isManager:true}));}
        catch(error){
          (await db.exec('ROLLBACK'));
          const code=String(error?.message||'invalid_activity_type');
          return json(res,activityErrorStatus(code),{error:code});
        }
        const changed=(await db.prepare(`UPDATE guide_activity_logs SET
            activity_type=?,activity_date=?,people_count=?,related_tour_id=?,scheduled_end_time=?,
            actual_end_time=?,extension_minutes=?,reason=?,category=?,note=?,updated_by=?,
            corrected_by=?,corrected_at=CURRENT_TIMESTAMP,version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND version=?`).run(
          input.activityType,input.activityDate,input.peopleCount,input.relatedTourId,input.scheduledEndTime,
          input.actualEndTime,input.extensionMinutes,input.reason,input.category,input.note,s.id,s.id,
          id,s.company_id,expectedVersion
        ));
        if(changed.changes!==1){
          const latest=activitySnapshot((await activityRow(s.company_id,id)));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{entry:latest}});
        }
        const correctedRow=(await activityRow(s.company_id,id));
        const beforePayload=activityAuditPayload(existing),afterPayload=activityAuditPayload(correctedRow);
        (await writeAudit(s.company_id,s.id,'guide_activity.correct','guide_activity',id,beforePayload,
          {...afterPayload,changedFields:activityChangedFields(beforePayload,afterPayload)}));
        (await notifyActivityCorrection({companyId:s.company_id,ownerUserId:Number(correctedRow.user_id),actorUserId:s.id,row:correctedRow,action:'correct'}));
        const entry=activitySnapshot(correctedRow);
        (await db.exec('COMMIT'));
        return json(res,200,{entry});
      }catch(error){try{(await db.exec('ROLLBACK'));}catch{}throw error;}
    }

    if(req.method==='GET'&&path==='/api/admin/reviews/summary'){
      const s=(await requirePermission(req,res,'reviews:view_all'));if(!s)return;
      const month=url.searchParams.get('month')||'';
      if(month&&!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month))return json(res,400,{error:'invalid_filter'});
      return json(res,200,(await reviewAdminSummary(s.company_id,month||tokyoDateString().slice(0,7))));
    }
    if(req.method==='GET'&&path==='/api/admin/reviews'){
      const s=(await requirePermission(req,res,'reviews:view_all'));if(!s)return;
      const month=url.searchParams.get('month')||'',platform=url.searchParams.get('platform')||'',
        status=url.searchParams.get('status')||'',userId=url.searchParams.get('userId')||'',staffId=url.searchParams.get('staffId')||'',
        unattributed=url.searchParams.get('unattributed')||'';
      if(month&&!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month))return json(res,400,{error:'invalid_filter'});
      if(platform&&!REVIEW_PLATFORMS.has(platform))return json(res,400,{error:'invalid_filter'});
      if(status&&status!=='unconfirmed'&&status!=='confirmed')return json(res,400,{error:'invalid_filter'});
      if(userId&&!Number.isSafeInteger(Number(userId)))return json(res,400,{error:'invalid_filter'}); if(staffId&&!Number.isSafeInteger(Number(staffId)))return json(res,400,{error:'invalid_filter'});
      const where=['company_id=?'],args=[s.company_id];
      if(month){where.push('substr(review_date,1,7)=?');args.push(month);}
      if(platform){where.push('platform=?');args.push(platform);}
      if(status){where.push('status=?');args.push(status);}
      if(userId){where.push('user_id=?');args.push(Number(userId));}
      if(staffId){where.push('staff_id=?');args.push(Number(staffId));} if(unattributed==='1')where.push('staff_id IS NULL AND user_id IS NULL');
      const ids=(await db.prepare(`SELECT id FROM review_records WHERE ${where.join(' AND ')}
        ORDER BY review_date DESC,id DESC`).all(...args));
      const reviews=(await mapAsync(ids, async row=>(await reviewSnapshot((await reviewRow(s.company_id,row.id)),{viewer:'manager'}))));
      const users=(await db.prepare(`SELECT id,display_name displayName FROM users
        WHERE company_id=? AND role IN ('guide','training_guide') AND is_active=1
        ORDER BY display_name`).all(s.company_id)).map(row=>({id:Number(row.id),displayName:row.displayName}));
      // Managers may attach any non-cancelled tour in their own company, unconstrained by the
      // guide date window, so the editor needs the full company list to offer.
      const tours=(await db.prepare(`SELECT id,title,tour_date tourDate FROM tours
        WHERE company_id=? AND status<>'cancelled'
        ORDER BY tour_date DESC,id DESC`).all(s.company_id))
        .map(row=>({id:Number(row.id),title:row.title,tourDate:row.tourDate}));
      return json(res,200,{reviews,users,tours});
    }
    if(req.method==='POST'&&path==='/api/admin/reviews'){
      const s=(await requirePermission(req,res,'reviews:manage_all'));if(!s||!requireCsrf(req,res,s))return;
      const body=await readJson(req);
      let input,ownerId=null,ownerStaffId=null;
      try{
        if(body.staffId!==undefined&&body.staffId!==null){const owner=(await resolveStaffReference(s.company_id,{staffId:body.staffId}));if(!owner||!['guide','training_guide'].includes(owner.role)||!owner.isActive)throw new Error('not_found');ownerStaffId=Number(owner.staffId);ownerId=owner.userId===null?null:Number(owner.userId);}else if(body.userId!==undefined&&body.userId!==null){
          const owner=(await reviewOwnerRow(s.company_id,body.userId));
          if(!owner)throw new Error('not_found');
          ownerId=Number(owner.id);
        }
        input=(await normalizeReviewInput(body,{companyId:s.company_id,userId:ownerId,isManager:true}));
      }catch(error){const code=String(error?.message||'invalid_platform');return json(res,reviewErrorStatus(code),{error:code});}
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const result=(await db.prepare(`INSERT INTO review_records(
            company_id,staff_id,user_id,platform,stars,review_date,related_tour_id,review_url,reviewer_label,
            manager_note,status,source,confirmed_by,confirmed_at,created_by,updated_by,version
          ) VALUES(?,?,?,?,?,?,?,?,?,?,'confirmed','manager_entered',?,CURRENT_TIMESTAMP,?,?,1)`).run(
          s.company_id,ownerStaffId,ownerId,input.platform,input.stars,input.reviewDate,input.relatedTourId,
          input.reviewUrl,input.reviewerLabel,input.managerNote,s.id,s.id,s.id
        ));
        const createdRow=(await reviewRow(s.company_id,Number(result.lastInsertRowid)));
        (await writeAudit(s.company_id,s.id,'review_record.create','review_record',Number(createdRow.id),null,reviewAuditPayload(createdRow)));
        const review=(await reviewSnapshot(createdRow,{viewer:'manager'}));
        (await db.exec('COMMIT'));
        return json(res,201,{review});
      }catch(error){
        try{(await db.exec('ROLLBACK'));}catch{}
        if(reviewIsDuplicateUrl(error))return json(res,409,{error:'duplicate_review_url'});
        throw error;
      }
    }
    const reviewConfirm=path.match(/^\/api\/admin\/reviews\/(\d+)\/confirm$/);
    if(reviewConfirm&&req.method==='POST'){
      const s=(await requirePermission(req,res,'reviews:manage_all'));if(!s||!requireCsrf(req,res,s))return;
      const id=Number(reviewConfirm[1]),body=await readJson(req),expectedVersion=body.expectedVersion;
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const existing=(await reviewRow(s.company_id,id));
        if(!existing){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        if(existing.status==='confirmed'){(await db.exec('ROLLBACK'));return json(res,409,{error:'already_confirmed'});}
        if(!Number.isInteger(expectedVersion)||expectedVersion<=0||expectedVersion!==Number(existing.version)){
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{review:(await reviewSnapshot(existing,{viewer:'manager'}))}});
        }
        const changed=(await db.prepare(`UPDATE review_records SET
            status='confirmed',confirmed_by=?,confirmed_at=CURRENT_TIMESTAMP,updated_by=?,
            version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND version=?`).run(s.id,s.id,id,s.company_id,expectedVersion));
        if(changed.changes!==1){
          const latest=(await reviewSnapshot((await reviewRow(s.company_id,id)),{viewer:'manager'}));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{review:latest}});
        }
        const updatedRow=(await reviewRow(s.company_id,id));
        (await writeAudit(s.company_id,s.id,'review_record.confirm','review_record',id,
          reviewAuditPayload(existing),reviewAuditPayload(updatedRow)));
        const review=(await reviewSnapshot(updatedRow,{viewer:'manager'}));
        (await db.exec('COMMIT'));
        return json(res,200,{review});
      }catch(error){try{(await db.exec('ROLLBACK'));}catch{}throw error;}
    }
    const adminReviewItem=path.match(/^\/api\/admin\/reviews\/(\d+)$/);
    if(adminReviewItem&&(req.method==='PATCH'||req.method==='DELETE')){
      const s=(await requirePermission(req,res,'reviews:manage_all'));if(!s||!requireCsrf(req,res,s))return;
      const id=Number(adminReviewItem[1]),body=await readJson(req),expectedVersion=body.expectedVersion;
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const existing=(await reviewRow(s.company_id,id));
        if(!existing){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        if(!Number.isInteger(expectedVersion)||expectedVersion<=0||expectedVersion!==Number(existing.version)){
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{review:(await reviewSnapshot(existing,{viewer:'manager'}))}});
        }
        if(req.method==='DELETE'){
          const changed=(await db.prepare(`DELETE FROM review_records
            WHERE id=? AND company_id=? AND version=?`).run(id,s.company_id,expectedVersion));
          if(changed.changes!==1){
            const latest=(await reviewSnapshot((await reviewRow(s.company_id,id)),{viewer:'manager'}));
            (await db.exec('ROLLBACK'));
            return json(res,409,{error:'version_conflict',latest:{review:latest}});
          }
          (await writeAudit(s.company_id,s.id,'review_record.delete','review_record',id,reviewAuditPayload(existing),null));
          (await db.exec('COMMIT'));
          return json(res,200,{ok:true});
        }
        // A manager may reassign the owning guide, including to nobody.
        let input,ownerId=existing.user_id===null||existing.user_id===undefined?null:Number(existing.user_id);
        try{
          if(body.userId!==undefined){
            if(body.userId===null)ownerId=null;
            else{
              const owner=(await reviewOwnerRow(s.company_id,body.userId));
              if(!owner)throw new Error('not_found');
              ownerId=Number(owner.id);
            }
          }
          input=(await normalizeReviewInput(body,{companyId:s.company_id,userId:ownerId,existing,isManager:true}));
        }catch(error){
          (await db.exec('ROLLBACK'));
          const code=String(error?.message||'invalid_platform');
          return json(res,reviewErrorStatus(code),{error:code});
        }
        const changed=(await db.prepare(`UPDATE review_records SET
            user_id=?,platform=?,stars=?,review_date=?,related_tour_id=?,review_url=?,reviewer_label=?,evidence_file_id=?,
            manager_note=?,updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND version=?`).run(
          ownerId,input.platform,input.stars,input.reviewDate,input.relatedTourId,input.reviewUrl,
          input.reviewerLabel,input.evidenceFileId,input.managerNote,s.id,id,s.company_id,expectedVersion
        ));
        if(changed.changes!==1){
          const latest=(await reviewSnapshot((await reviewRow(s.company_id,id)),{viewer:'manager'}));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{review:latest}});
        }
        const updatedRow=(await reviewRow(s.company_id,id));
        (await writeAudit(s.company_id,s.id,'review_record.correct','review_record',id,
          reviewAuditPayload(existing),reviewAuditPayload(updatedRow)));
        const review=(await reviewSnapshot(updatedRow,{viewer:'manager'}));
        (await db.exec('COMMIT'));
        return json(res,200,{review});
      }catch(error){
        try{(await db.exec('ROLLBACK'));}catch{}
        if(reviewIsDuplicateUrl(error))return json(res,409,{error:'duplicate_review_url'});
        throw error;
      }
    }
    const reviewEvidenceItem=path.match(/^\/api\/reviews\/evidence\/(\d+)$/);
    if(reviewEvidenceItem&&req.method==='GET'){
      const s=(await requirePermission(req,res,'reviews:manage_self'));if(!s)return;
      const file=(await reviewEvidenceFileRow(s.company_id,Number(reviewEvidenceItem[1])));
      if(!file)return json(res,404,{error:'evidence_missing'});
      if(Number(file.owner_user_id)!==Number(s.id)&&!hasPermission(s,'reviews:view_all'))return json(res,404,{error:'evidence_missing'});
      return (await sendReviewEvidenceFile(res,s.company_id,file.id));
    }
    if(req.method==='POST'&&path==='/api/reviews/evidence'){
      const s=(await requirePermission(req,res,'reviews:manage_self'));if(!s||!requireCsrf(req,res,s))return;
      const length=Number(req.headers['content-length']);if(Number.isFinite(length)&&length>REVIEW_EVIDENCE_MAX_BYTES)return json(res,413,{error:'evidence_too_large'});
      let bytes;try{bytes=await readBinaryBody(req,REVIEW_EVIDENCE_MAX_BYTES)}catch(e){return json(res,e?.receiptError==='receipt_too_large'?413:400,{error:e?.receiptError==='receipt_too_large'?'evidence_too_large':'invalid_review_evidence'});}
      const type=sniffImageType(bytes),declared=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
      if(!type||!receiptStructureValid(bytes,type)||bytes.length<REVIEW_EVIDENCE_MIN_BYTES|| (declared&&declared!==type))return json(res,415,{error:'evidence_type_rejected'});
      const key=reviewEvidenceStorageKey(type);let written=false;try{(await writeReviewEvidenceFile(s.company_id,key,bytes));written=true;const r=(await db.prepare('INSERT INTO files(company_id,owner_user_id,storage_key,original_name,mime_type,size_bytes,purpose) VALUES(?,?,?,?,?,?,?)').run(s.company_id,s.id,key,reviewEvidenceFilename(req.headers['x-filename'],type),type,bytes.length,REVIEW_EVIDENCE_PURPOSE));return json(res,200,{evidence:{fileId:Number(r.lastInsertRowid),mimeType:type,sizeBytes:bytes.length,url:reviewEvidenceUrl(r.lastInsertRowid)}})}catch(e){if(written)(await removeReviewEvidenceFile(s.company_id,key));throw e;}
    }
    if(req.method==='GET'&&path==='/api/reviews/summary'){
      const s=(await requirePermission(req,res,'reviews:manage_self'));if(!s)return;
      const month=url.searchParams.get('month')||'';
      if(month&&!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month))return json(res,400,{error:'invalid_filter'});
      return json(res,200,(await reviewSummary(s.company_id,s.id,month||tokyoDateString().slice(0,7))));
    }
    if(req.method==='GET'&&path==='/api/reviews'){
      const s=(await requirePermission(req,res,'reviews:manage_self'));if(!s)return;
      const month=url.searchParams.get('month')||'',platform=url.searchParams.get('platform')||'',
        status=url.searchParams.get('status')||'';
      if(month&&!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month))return json(res,400,{error:'invalid_filter'});
      if(platform&&!REVIEW_PLATFORMS.has(platform))return json(res,400,{error:'invalid_filter'});
      if(status&&status!=='unconfirmed'&&status!=='confirmed')return json(res,400,{error:'invalid_filter'});
      const where=['company_id=?','user_id=?'],args=[s.company_id,s.id];
      if(month){where.push('substr(review_date,1,7)=?');args.push(month);}
      if(platform){where.push('platform=?');args.push(platform);}
      if(status){where.push('status=?');args.push(status);}
      const ids=(await db.prepare(`SELECT id FROM review_records WHERE ${where.join(' AND ')}
        ORDER BY review_date DESC,id DESC`).all(...args));
      const reviews=(await mapAsync(ids, async row=>(await reviewSnapshot((await reviewRow(s.company_id,row.id,s.id))))));
      return json(res,200,{reviews,eligibleTours:(await reviewEligibleTours(s.company_id,s.id))});
    }
    if(req.method==='POST'&&path==='/api/reviews'){
      const s=(await requirePermission(req,res,'reviews:manage_self'));if(!s||!requireCsrf(req,res,s))return;
      const body=await readJson(req);
      let input;
      try{input=(await normalizeReviewInput(body,{companyId:s.company_id,userId:s.id}));}
      catch(error){const code=String(error?.message||'invalid_platform');return json(res,reviewErrorStatus(code),{error:code});}
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const result=(await db.prepare(`INSERT INTO review_records(
            company_id,user_id,platform,stars,review_date,related_tour_id,review_url,reviewer_label,evidence_file_id,
            status,source,created_by,updated_by,version
          ) VALUES(?,?,?,?,?,?,?,?,?,'unconfirmed','guide_submitted',?,?,1)`).run(
          s.company_id,s.id,input.platform,input.stars,input.reviewDate,input.relatedTourId,
          input.reviewUrl,input.reviewerLabel,input.evidenceFileId,s.id,s.id
        ));
        const createdRow=(await reviewRow(s.company_id,Number(result.lastInsertRowid),s.id));
        (await writeAudit(s.company_id,s.id,'review_record.create','review_record',Number(createdRow.id),null,reviewAuditPayload(createdRow)));
        const review=(await reviewSnapshot(createdRow));
        (await db.exec('COMMIT'));
        return json(res,201,{review});
      }catch(error){
        // Roll back before answering: returning with BEGIN IMMEDIATE still open poisons every later request.
        try{(await db.exec('ROLLBACK'));}catch{}
        if(reviewIsDuplicateUrl(error))return json(res,409,{error:'duplicate_review_url'});
        throw error;
      }
    }
    const reviewItem=path.match(/^\/api\/reviews\/(\d+)$/);
    if(reviewItem&&(req.method==='PATCH'||req.method==='DELETE')){
      const s=(await requirePermission(req,res,'reviews:manage_self'));if(!s||!requireCsrf(req,res,s))return;
      const id=Number(reviewItem[1]),body=await readJson(req),expectedVersion=body.expectedVersion;
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const existing=(await reviewRow(s.company_id,id,s.id));
        if(!existing){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        // The confirmation lock is checked before the version so a guide is told why they are locked
        // out, not handed a version mismatch for a row they can never write again.
        if(existing.status==='confirmed'){(await db.exec('ROLLBACK'));return json(res,409,{error:'review_confirmed'});}
        if(!Number.isInteger(expectedVersion)||expectedVersion<=0||expectedVersion!==Number(existing.version)){
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{review:(await reviewSnapshot(existing))}});
        }
        if(req.method==='DELETE'){
          const changed=(await db.prepare(`DELETE FROM review_records
            WHERE id=? AND company_id=? AND user_id=? AND version=?`).run(id,s.company_id,s.id,expectedVersion));
          if(changed.changes!==1){
            const latest=(await reviewSnapshot((await reviewRow(s.company_id,id,s.id))));
            (await db.exec('ROLLBACK'));
            return json(res,409,{error:'version_conflict',latest:{review:latest}});
          }
          (await writeAudit(s.company_id,s.id,'review_record.delete','review_record',id,reviewAuditPayload(existing),null));
          (await db.exec('COMMIT'));
          return json(res,200,{ok:true});
        }
        let input;
        try{input=(await normalizeReviewInput(body,{companyId:s.company_id,userId:s.id,existing}));}
        catch(error){
          (await db.exec('ROLLBACK'));
          const code=String(error?.message||'invalid_platform');
          return json(res,reviewErrorStatus(code),{error:code});
        }
        // manager_note is deliberately absent from this UPDATE: the guide route never writes it.
        const changed=(await db.prepare(`UPDATE review_records SET
            platform=?,stars=?,review_date=?,related_tour_id=?,review_url=?,reviewer_label=?,evidence_file_id=?,
            updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND user_id=? AND version=?`).run(
          input.platform,input.stars,input.reviewDate,input.relatedTourId,input.reviewUrl,
          input.reviewerLabel,input.evidenceFileId,s.id,id,s.company_id,s.id,expectedVersion
        ));
        if(changed.changes!==1){
          const latest=(await reviewSnapshot((await reviewRow(s.company_id,id,s.id))));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{review:latest}});
        }
        const updatedRow=(await reviewRow(s.company_id,id,s.id));
        (await writeAudit(s.company_id,s.id,'review_record.update','review_record',id,
          reviewAuditPayload(existing),reviewAuditPayload(updatedRow)));
        const review=(await reviewSnapshot(updatedRow));
        (await db.exec('COMMIT'));
        return json(res,200,{review});
      }catch(error){
        try{(await db.exec('ROLLBACK'));}catch{}
        if(reviewIsDuplicateUrl(error))return json(res,409,{error:'duplicate_review_url'});
        throw error;
      }
    }
    if(req.method==='GET'&&path==='/api/activity'){
      const s=(await requirePermission(req,res,'activity:manage_self'));if(!s)return;
      const month=url.searchParams.get('month')||'',type=url.searchParams.get('type')||'';
      if((month&&!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month))||(type&&!ACTIVITY_TYPES.has(type)))
        return json(res,400,{error:'invalid_filter'});
      const where=['company_id=?','user_id=?'],args=[s.company_id,s.id];
      if(month){where.push("substr(activity_date,1,7)=?");args.push(month);}
      if(type){where.push('activity_type=?');args.push(type);}
      const ids=(await db.prepare(`SELECT id FROM guide_activity_logs WHERE ${where.join(' AND ')}
        ORDER BY activity_date DESC,id DESC`).all(...args));
      const entries=(await mapAsync(ids, async row=>activitySnapshot((await activityRow(s.company_id,row.id,s.id)))));
      return json(res,200,{entries,eligibleTours:(await activityEligibleTours(s.company_id,s.id))});
    }
    if(req.method==='POST'&&path==='/api/activity'){
      const s=(await requirePermission(req,res,'activity:manage_self'));if(!s||!requireCsrf(req,res,s))return;
      const body=await readJson(req);
      let input;
      try{input=(await normalizeActivityInput(body,{companyId:s.company_id,userId:s.id}));}
      catch(error){const code=String(error?.message||'invalid_activity_type');return json(res,activityErrorStatus(code),{error:code});}
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const result=(await db.prepare(`INSERT INTO guide_activity_logs(
            company_id,user_id,activity_type,activity_date,people_count,related_tour_id,
            scheduled_end_time,actual_end_time,extension_minutes,reason,category,note,
            created_by,updated_by,version
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`).run(
          s.company_id,s.id,input.activityType,input.activityDate,input.peopleCount,input.relatedTourId,
          input.scheduledEndTime,input.actualEndTime,input.extensionMinutes,input.reason,input.category,input.note,
          s.id,s.id
        ));
        const createdRow=(await activityRow(s.company_id,Number(result.lastInsertRowid),s.id));
        (await writeAudit(s.company_id,s.id,'guide_activity.create','guide_activity',Number(createdRow.id),null,activityAuditPayload(createdRow)));
        const entry=activitySnapshot(createdRow);
        (await db.exec('COMMIT'));
        return json(res,201,{entry});
      }catch(error){try{(await db.exec('ROLLBACK'));}catch{}throw error;}
    }
    const activityItem=path.match(/^\/api\/activity\/(\d+)$/);
    if(activityItem&&(req.method==='PATCH'||req.method==='DELETE')){
      const s=(await requirePermission(req,res,'activity:manage_self'));if(!s||!requireCsrf(req,res,s))return;
      const id=Number(activityItem[1]),body=await readJson(req),expectedVersion=body.expectedVersion;
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const existing=(await activityRow(s.company_id,id,s.id));
        if(!existing){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        if(!Number.isInteger(expectedVersion)||expectedVersion<=0||expectedVersion!==Number(existing.version)){
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{entry:activitySnapshot(existing)}});
        }
        // A guide may only reach entries still inside their own window; a manager route handles older ones.
        if(activityDateDistance(existing.activity_date)< -ACTIVITY_BACKDATE_DAYS){
          (await db.exec('ROLLBACK'));return json(res,400,{error:'activity_date_too_old'});
        }
        if(req.method==='DELETE'){
          const changed=(await db.prepare(`DELETE FROM guide_activity_logs
            WHERE id=? AND company_id=? AND user_id=? AND version=?`).run(id,s.company_id,s.id,expectedVersion));
          if(changed.changes!==1){
            const latest=activitySnapshot((await activityRow(s.company_id,id,s.id)));
            (await db.exec('ROLLBACK'));
            return json(res,409,{error:'version_conflict',latest:{entry:latest}});
          }
          // The owner deleted their own entry: audited, but nobody is notified.
          (await writeAudit(s.company_id,s.id,'guide_activity.delete','guide_activity',id,activityAuditPayload(existing),null));
          (await db.exec('COMMIT'));
          return json(res,200,{ok:true});
        }
        let input;
        try{input=(await normalizeActivityInput(body,{companyId:s.company_id,userId:s.id,existing}));}
        catch(error){
          (await db.exec('ROLLBACK'));
          const code=String(error?.message||'invalid_activity_type');
          return json(res,activityErrorStatus(code),{error:code});
        }
        const changed=(await db.prepare(`UPDATE guide_activity_logs SET
            activity_type=?,activity_date=?,people_count=?,related_tour_id=?,scheduled_end_time=?,
            actual_end_time=?,extension_minutes=?,reason=?,category=?,note=?,updated_by=?,
            version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND user_id=? AND version=?`).run(
          input.activityType,input.activityDate,input.peopleCount,input.relatedTourId,input.scheduledEndTime,
          input.actualEndTime,input.extensionMinutes,input.reason,input.category,input.note,s.id,
          id,s.company_id,s.id,expectedVersion
        ));
        if(changed.changes!==1){
          const latest=activitySnapshot((await activityRow(s.company_id,id,s.id)));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',latest:{entry:latest}});
        }
        const updatedRow=(await activityRow(s.company_id,id,s.id));
        const beforePayload=activityAuditPayload(existing),afterPayload=activityAuditPayload(updatedRow);
        (await writeAudit(s.company_id,s.id,'guide_activity.update','guide_activity',id,beforePayload,
          {...afterPayload,changedFields:activityChangedFields(beforePayload,afterPayload)}));
        const entry=activitySnapshot(updatedRow);
        (await db.exec('COMMIT'));
        return json(res,200,{entry});
      }catch(error){try{(await db.exec('ROLLBACK'));}catch{}throw error;}
    }

    // Self-scoped training contract for the Guide "My Training" surface.
    // Always returns at most the authenticated user's own snapshot, so
    // view_all roles (Leader/Manager) visiting the guide self page get a
    // stable self contract without changing the /api/training roster API.
    if(req.method==='GET' && path==='/api/training/me'){
      const s=(await requireAuth(req,res));if(!s)return;
      if(!hasPermission(s,'training:view_all')&&!hasPermission(s,'training:view_self'))return json(res,403,{error:'forbidden'});
      (await refreshCurrentGuideLevels(s.company_id));
      (await dispatchDueTrainingNotifications(s.company_id));
      const guide=(await trainingViewerSnapshot(s.company_id,s.id,s));
      return json(res,200,{guides:guide?[guide]:[],canManage:hasPermission(s,'training:manage')||hasPermission(s,'training_hours:adjust'),scope:'self'});
    }
    if(req.method==='GET' && path==='/api/training'){
      const s=(await requireAuth(req,res));if(!s)return;
      const canViewAll=hasPermission(s,'training:view_all'),canManage=hasPermission(s,'training:manage')||hasPermission(s,'training_hours:adjust');
      if(!canViewAll&&!hasPermission(s,'training:view_self'))return json(res,403,{error:'forbidden'});
      (await refreshCurrentGuideLevels(s.company_id));
      (await dispatchDueTrainingNotifications(s.company_id));
      const users=canViewAll
        ? (await db.prepare(`SELECT id FROM users WHERE company_id=? AND is_active=1 AND role IN ('guide','training_guide') ORDER BY display_name`).all(s.company_id))
        : (await db.prepare(`SELECT id FROM users WHERE company_id=? AND id=? AND is_active=1 AND role IN ('guide','training_guide')`).all(s.company_id,s.id));
      const guides=(await mapAsync(users, async user=>(await trainingViewerSnapshot(s.company_id,user.id,s)))).filter(Boolean);
      return json(res,200,{guides,canManage});
    }
    const trainingNote=path.match(/^\/api\/training\/(\d+)\/manager-note$/);
    if(trainingNote&&req.method==='PATCH'){
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;
      if(!hasPermission(s,'training:manage')&&!hasPermission(s,'training_notes:manage'))return json(res,403,{error:'forbidden'});
      const userId=Number(trainingNote[1]),target=(await ensureTrainingFoundation(s.company_id,userId));
      if(!target)return json(res,404,{error:'not_found'});
      const b=await readJson(req),note=String(b.managerNote??'').trim();
      if(note.length>4000)return json(res,400,{error:'manager_note_too_long'});
      const before=(await trainingSnapshot(s.company_id,userId)),expectedVersion=Number(b.expectedVersion);
      if(!Number.isInteger(expectedVersion)||expectedVersion!==before.progressVersion)return json(res,409,{error:'version_conflict',current:before});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const changed=(await db.prepare(`UPDATE training_progress SET manager_note=?,manager_note_updated_by=?,manager_note_updated_at=CURRENT_TIMESTAMP,
          updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE user_id=? AND company_id=? AND version=?`)
          .run(note||null,s.id,s.id,userId,s.company_id,expectedVersion));
        if(changed.changes!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict',current:(await trainingViewerSnapshot(s.company_id,userId,s))});}
        const after=(await trainingSnapshot(s.company_id,userId));
        (await writeAudit(s.company_id,s.id,'training.manager_note','training_progress',userId,
          {supplied:Boolean(before.managerNote.text),length:before.managerNote.text.length},
          {supplied:Boolean(after.managerNote.text),length:after.managerNote.text.length}));
        (await db.exec('COMMIT'));return json(res,200,{guide:(await trainingViewerSnapshot(s.company_id,userId,s))});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }
    const trainingAdjustment=path.match(/^\/api\/training\/(\d+)\/adjustments$/);
    if(trainingAdjustment&&req.method==='POST'){
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;
      if(!hasPermission(s,'training:manage')&&!hasPermission(s,'training_hours:adjust'))return json(res,403,{error:'forbidden'});
      const userId=Number(trainingAdjustment[1]);
      const target=(await db.prepare(`SELECT id FROM users WHERE id=? AND company_id=? AND role IN ('guide','training_guide')`).get(userId,s.company_id));
      if(!target)return json(res,404,{error:'not_found'});
      const b=await readJson(req),adjustmentDate=String(b.adjustmentDate||'');
      // Decimal validation: accept only finite numbers, quantised to hundredths.
      const rawDelta=Number(b.hoursDelta),hoursDelta=Number.isFinite(rawDelta)?Number((Math.round(rawDelta*100)/100).toFixed(2)):NaN;
      const reason=String(b.reason||'').trim().slice(0,2000),note=String(b.note||'').trim().slice(0,2000),overrideReason=String(b.overrideReason||'').trim().slice(0,2000);
      let trackId=null;
      if(b.trackId!==undefined&&b.trackId!==null){
        const track=(await db.prepare('SELECT id FROM training_tracks WHERE id=? AND company_id=? AND is_active=1').get(Number(b.trackId),s.company_id));
        if(!track)return json(res,400,{error:'invalid_training_track'});
        trackId=Number(track.id);
      }
      if(!validCalendarDate(adjustmentDate)||!Number.isFinite(hoursDelta)||hoursDelta<=0||Math.abs(hoursDelta)>1000||!reason)return json(res,400,{error:'invalid_training_adjustment'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const before=(await trainingSnapshot(s.company_id,userId));
        if(b.expectedVersion!==undefined&&Number(b.expectedVersion)!==before.progressVersion){
          (await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict',current:before});
        }
        const resultingTotal=Number((before.hours.total+hoursDelta).toFixed(2));
        if(resultingTotal<0){(await db.exec('ROLLBACK'));return json(res,400,{error:'training_total_below_zero'});}
        // QA rule: exactly 30 hours is allowed; anything above is rejected.
        if(resultingTotal>30){(await db.exec('ROLLBACK'));return json(res,400,{error:'training_limit_exceeded'});}
        const inserted=(await db.prepare(`INSERT INTO training_hour_adjustments(
          company_id,user_id,adjustment_date,hours_delta,reason,override_reason,note,track_id,source,created_by
        ) VALUES(?,?,?,?,?,?,?,?, 'manual',?)`).run(s.company_id,userId,adjustmentDate,hoursDelta,reason,overrideReason||null,note||null,trackId,s.id));
        const adjustmentId=Number(inserted.lastInsertRowid);
        (await db.prepare(`UPDATE training_progress SET version=version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP
          WHERE user_id=? AND company_id=?`).run(s.id,userId,s.company_id));
        const after=(await trainingSnapshot(s.company_id,userId));
        (await writeAudit(s.company_id,s.id,'training.adjust','training_adjustment',adjustmentId,before,after));
        (await db.exec('COMMIT'));
        return json(res,201,{guide:(await trainingViewerSnapshot(s.company_id,userId,s))});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }
    const trainingTest=path.match(/^\/api\/training\/(\d+)\/tests\/([12])$/);
    if(trainingTest&&req.method==='PATCH'){
      const s=(await requirePermission(req,res,'training:manage'));if(!s||!requireCsrf(req,res,s))return;
      const userId=Number(trainingTest[1]),testNumber=Number(trainingTest[2]);
      const target=(await db.prepare(`SELECT id FROM users WHERE id=? AND company_id=? AND role IN ('guide','training_guide')`).get(userId,s.company_id));
      if(!target)return json(res,404,{error:'not_found'});
      const b=await readJson(req),status=String(b.status||''),note=String(b.note||'').trim().slice(0,2000);
      if(!['pending','passed','failed'].includes(status))return json(res,400,{error:'invalid_training_test'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const before=(await trainingSnapshot(s.company_id,userId));
        if(b.expectedVersion!==undefined&&Number(b.expectedVersion)!==before.progressVersion){
          (await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict',current:before});
        }
        const row=(await db.prepare('SELECT id FROM training_tests WHERE user_id=? AND test_number=?').get(userId,testNumber));
        if(!row){(await db.exec('ROLLBACK'));return json(res,404,{error:'not_found'});}
        (await db.prepare(`UPDATE training_tests SET status=?,completed_at=?,reviewed_by=?,note=?,version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=?`).run(status,status==='passed'?new Date().toISOString():null,s.id,note||null,row.id));
        const testsCompleted=Number((await db.prepare(`SELECT COUNT(*) count FROM training_tests WHERE user_id=? AND status='passed'`).get(userId)).count);
        (await db.prepare(`UPDATE training_progress SET tests_completed=?,updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE user_id=? AND company_id=?`).run(testsCompleted,s.id,userId,s.company_id));
        const after=(await trainingSnapshot(s.company_id,userId));
        (await writeAudit(s.company_id,s.id,'training.test','training_test',Number(row.id),before,after));
        (await db.exec('COMMIT'));
        return json(res,200,{guide:(await trainingViewerSnapshot(s.company_id,userId,s))});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }
    if(req.method==='GET' && path==='/api/training/levels'){
      const s=(await requireAuth(req,res));if(!s)return;
      if(!hasPermission(s,'training:manage')&&!hasPermission(s,'training_levels:manage'))return json(res,403,{error:'forbidden'});
      const rows=(await db.prepare('SELECT id,code,name_en,name_ja,sort_order FROM guide_levels WHERE company_id=? AND is_active=1 ORDER BY sort_order,id').all(s.company_id));
      return json(res,200,{levels:rows.map(r=>({id:Number(r.id),code:r.code,nameEn:r.name_en,nameJa:r.name_ja,sortOrder:Number(r.sort_order)}))});
    }
    const trainingLevel=path.match(/^\/api\/training\/(\d+)\/levels$/);
    if(trainingLevel&&req.method==='POST'){
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;
      if(!hasPermission(s,'training:manage')&&!hasPermission(s,'training_levels:manage'))return json(res,403,{error:'forbidden'});
      const userId=Number(trainingLevel[1]);
      const target=(await db.prepare(`SELECT id FROM users WHERE id=? AND company_id=? AND role IN ('guide','training_guide')`).get(userId,s.company_id));
      if(!target)return json(res,404,{error:'not_found'});
      const b=await readJson(req),levelCode=String(b.levelCode||''),effectiveFrom=String(b.effectiveFrom||''),note=String(b.note||'').trim().slice(0,2000);
      if(!GUIDE_ONLY_LEVELS.has(levelCode)||!validIsoDate(effectiveFrom))return json(res,400,{error:'invalid_level_effective_date'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const before=(await trainingSnapshot(s.company_id,userId));
        if(b.expectedVersion!==undefined&&Number(b.expectedVersion)!==before.progressVersion){
          (await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict',current:before});
        }
        if(levelCode==='trained'&&before.tests.filter(test=>test.status==='passed').length<2){
          (await db.exec('ROLLBACK'));return json(res,409,{error:'training_tests_required'});
        }
        if(levelCode==='expert'){
          const trained=(await db.prepare(`SELECT glh.id FROM guide_level_history glh JOIN guide_levels gl ON gl.id=glh.guide_level_id
            WHERE glh.company_id=? AND glh.user_id=? AND gl.code='trained' AND glh.effective_from<=?
            ORDER BY glh.effective_from DESC,glh.id DESC LIMIT 1`).get(s.company_id,userId,effectiveFrom));
          if(!trained){(await db.exec('ROLLBACK'));return json(res,409,{error:'training_completed_required'});}
        }
        const level=(await db.prepare('SELECT id FROM guide_levels WHERE company_id=? AND code=? AND is_active=1').get(s.company_id,levelCode));
        if(!level){(await db.exec('ROLLBACK'));return json(res,400,{error:'invalid_level_effective_date'});}
        const existing=(await db.prepare('SELECT id,guide_level_id FROM guide_level_history WHERE user_id=? AND effective_from=?').get(userId,effectiveFrom));
        let historyId;
        if(existing){
          (await db.prepare(`UPDATE guide_level_history SET guide_level_id=?,changed_by=?,note=?,version=version+1,
            notified_at=CASE WHEN guide_level_id=? THEN notified_at ELSE NULL END,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
            .run(level.id,s.id,note||null,level.id,existing.id));
          historyId=Number(existing.id);
        }else{
          const inserted=(await db.prepare(`INSERT INTO guide_level_history(company_id,user_id,guide_level_id,effective_from,changed_by,note)
            VALUES(?,?,?,?,?,?)`).run(s.company_id,userId,level.id,effectiveFrom,s.id,note||null));
          historyId=Number(inserted.lastInsertRowid);
        }
        (await db.prepare(`UPDATE training_progress SET updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP
          WHERE user_id=? AND company_id=?`).run(s.id,userId,s.company_id));
        (await refreshCurrentGuideLevels(s.company_id));
        const after=(await trainingSnapshot(s.company_id,userId));
        (await writeAudit(s.company_id,s.id,'training.level','guide_level_history',historyId,before,after));
        (await db.exec('COMMIT'));
        return json(res,201,{guide:(await trainingViewerSnapshot(s.company_id,userId,s))});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }

    // ─── WS7: Training Tracks ─────────────────────────────────────────────

    if(req.method==='GET' && path==='/api/training/tracks'){
      const s=(await requireAuth(req,res));if(!s)return;if(!hasPermission(s,'training:manage')&&!hasPermission(s,'training_tracks:evaluate'))return json(res,403,{error:'forbidden'});
      const tracks=(await db.prepare('SELECT * FROM training_tracks WHERE company_id=? AND is_active=1 ORDER BY sort_order,id').all(s.company_id));
      return json(res,200,{tracks:tracks.map(t=>({id:Number(t.id),code:t.code,nameEn:t.name_en,nameJa:t.name_ja,requiredRoleplayCount:Number(t.required_roleplay_count),requiredTestCount:Number(t.required_test_count),sortOrder:Number(t.sort_order),version:Number(t.version)}))});
    }
    const trackPatch=path.match(/^\/api\/training\/tracks\/(\d+)$/);
    if(trackPatch&&req.method==='PATCH'){
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;
      if(!hasPermission(s,'training:manage')&&!hasPermission(s,'training_tracks:manage'))return json(res,403,{error:'forbidden'});
      const trackId=Number(trackPatch[1]);
      const track=(await db.prepare('SELECT * FROM training_tracks WHERE id=? AND company_id=?').get(trackId,s.company_id));
      if(!track)return json(res,404,{error:'not_found'});
      const b=await readJson(req);
      if(!Number.isInteger(Number(b.expectedVersion))||Number(b.expectedVersion)!==Number(track.version))return json(res,409,{error:'version_conflict',current:{version:Number(track.version)}});
      const nameEn=b.nameEn!==undefined?String(b.nameEn||'').trim().slice(0,200):track.name_en;
      const nameJa=b.nameJa!==undefined?String(b.nameJa||'').trim().slice(0,200):track.name_ja;
      const requiredRoleplayCount=b.requiredRoleplayCount!==undefined?Number(b.requiredRoleplayCount):track.required_roleplay_count;
      const requiredTestCount=b.requiredTestCount!==undefined?Number(b.requiredTestCount):track.required_test_count;
      const sortOrder=b.sortOrder!==undefined?Number(b.sortOrder):track.sort_order;
      const isActive=b.isActive!==undefined?(b.isActive?1:0):track.is_active;
      if(!nameEn||!nameJa||!Number.isInteger(requiredRoleplayCount)||requiredRoleplayCount<0||requiredRoleplayCount>100||!Number.isInteger(requiredTestCount)||requiredTestCount<1||requiredTestCount>100)return json(res,400,{error:'invalid_track_config'});
      (await db.prepare(`UPDATE training_tracks SET name_en=?,name_ja=?,required_roleplay_count=?,required_test_count=?,sort_order=?,is_active=?,version=version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
        .run(nameEn,nameJa,requiredRoleplayCount,requiredTestCount,sortOrder,isActive,s.id,trackId));
      const updated=(await db.prepare('SELECT * FROM training_tracks WHERE id=?').get(trackId));
      (await writeAudit(s.company_id,s.id,'training_tracks.update','training_tracks',trackId,track,{name_en:nameEn,name_ja:nameJa,required_roleplay_count:requiredRoleplayCount,required_test_count:requiredTestCount,sort_order:sortOrder,is_active:isActive}));
      return json(res,200,{track:{id:Number(updated.id),code:updated.code,nameEn:updated.name_en,nameJa:updated.name_ja,requiredRoleplayCount:Number(updated.required_roleplay_count),requiredTestCount:Number(updated.required_test_count),sortOrder:Number(updated.sort_order),version:Number(updated.version),isActive:Boolean(updated.is_active)}});
    }

    const userTracks=path.match(/^\/api\/training\/(\d+)\/tracks$/);
    if(userTracks&&req.method==='GET'){
      const s=(await requireAuth(req,res));if(!s)return;
      const targetUserId=Number(userTracks[1]);
      const isSelf=targetUserId===s.id;
      const isManager=hasPermission(s,'training:manage');
      const isLeader=hasPermission(s,'training_tracks:evaluate');
      if(!isSelf&&!isManager&&!isLeader)return json(res,403,{error:'forbidden'});
      const targetUser=(await db.prepare('SELECT id FROM users WHERE id=? AND company_id=?').get(targetUserId,s.company_id));
      if(!targetUser)return json(res,404,{error:'not_found'});
      const tracks=(await db.prepare('SELECT * FROM training_tracks WHERE company_id=? AND is_active=1 ORDER BY sort_order,id').all(s.company_id));
      const trackData=(await mapAsync(tracks, async t=>(await trackSnapshot(s.company_id,targetUserId,t.id)))).filter(Boolean);
      return json(res,200,{tracks:trackData});
    }

    const trackRoleplay=path.match(/^\/api\/training\/(\d+)\/tracks\/(\d+)\/roleplays$/);
    if(trackRoleplay&&req.method==='POST'){
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;
      const targetUserId=Number(trackRoleplay[1]),trackId=Number(trackRoleplay[2]);
      if(targetUserId===s.id)return json(res,403,{error:'self_evaluation_not_allowed'});
      const targetUser=(await db.prepare('SELECT id FROM users WHERE id=? AND company_id=?').get(targetUserId,s.company_id));
      if(!targetUser)return json(res,404,{error:'not_found'});
      const track=(await db.prepare('SELECT * FROM training_tracks WHERE id=? AND company_id=?').get(trackId,s.company_id));
      if(!track||!track.is_active)return json(res,404,{error:'not_found'});
      if(Number(track.required_roleplay_count)<=0)return json(res,409,{error:'roleplays_not_required'});
      if((await trackPrerequisite(s.company_id,targetUserId,track)))return json(res,409,{error:'track_locked',lockedUntilTrackCode:'osaka'});
      if(!hasPermission(s,'training_tracks:evaluate')&&!hasPermission(s,'training:manage'))return json(res,403,{error:'forbidden'});
      const b=await readJson(req),scenario=String(b.scenario||'').trim().slice(0,2000),result=String(b.result||''),note=String(b.note||'').trim().slice(0,2000);
      if(!scenario||!['pass','needs_more_practice'].includes(result))return json(res,400,{error:'invalid_roleplay'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const before=(await trackSnapshot(s.company_id,targetUserId,trackId));
        const r=(await db.prepare('INSERT INTO track_roleplay_records(company_id,user_id,track_id,evaluator_id,scenario,result,note) VALUES(?,?,?,?,?,?,?)')
          .run(s.company_id,targetUserId,trackId,s.id,scenario,result,note||null));
        const after=(await trackSnapshot(s.company_id,targetUserId,trackId));
        (await writeAudit(s.company_id,s.id,'training_tracks.roleplay','track_roleplay_records',Number(r.lastInsertRowid),before,after));
        (await db.exec('COMMIT'));
        return json(res,201,{track:after});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }

    const trackCheck=path.match(/^\/api\/training\/(\d+)\/tracks\/(\d+)\/checks$/);
    if(trackCheck&&req.method==='POST'){
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;
      const targetUserId=Number(trackCheck[1]),trackId=Number(trackCheck[2]);
      if(targetUserId===s.id)return json(res,403,{error:'self_evaluation_not_allowed'});
      const targetUser=(await db.prepare('SELECT id FROM users WHERE id=? AND company_id=?').get(targetUserId,s.company_id));
      if(!targetUser)return json(res,404,{error:'not_found'});
      const track=(await db.prepare('SELECT * FROM training_tracks WHERE id=? AND company_id=?').get(trackId,s.company_id));
      if(!track||!track.is_active)return json(res,404,{error:'not_found'});
      if(Number(track.required_roleplay_count)<=0)return json(res,409,{error:'leader_test_workflow'});
      if((await trackPrerequisite(s.company_id,targetUserId,track)))return json(res,409,{error:'track_locked',lockedUntilTrackCode:'osaka'});
      if(!hasPermission(s,'training_tracks:evaluate')&&!hasPermission(s,'training:manage'))return json(res,403,{error:'forbidden'});
      const roleplayCount=Number((await db.prepare('SELECT COUNT(*) count FROM track_roleplay_records WHERE company_id=? AND user_id=? AND track_id=?').get(s.company_id,targetUserId,trackId)).count);
      if(roleplayCount<track.required_roleplay_count)return json(res,409,{error:'insufficient_roleplays'});
      const b=await readJson(req),result=String(b.result||''),note=String(b.note||'').trim().slice(0,2000);
      if(!['pass','needs_more_practice'].includes(result))return json(res,400,{error:'invalid_check'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const before=(await trackSnapshot(s.company_id,targetUserId,trackId));
        const r=(await db.prepare('INSERT INTO track_check_records(company_id,user_id,track_id,evaluator_id,result,note) VALUES(?,?,?,?,?,?)')
          .run(s.company_id,targetUserId,trackId,s.id,result,note||null));
        const after=(await trackSnapshot(s.company_id,targetUserId,trackId));
        (await writeAudit(s.company_id,s.id,'training_tracks.check','track_check_records',Number(r.lastInsertRowid),before,after));
        (await db.exec('COMMIT'));
        return json(res,201,{track:after});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }

    const trackGuideTest=path.match(/^\/api\/training\/(\d+)\/tracks\/(\d+)\/guide-test$/);
    if(trackGuideTest&&req.method==='POST'){
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;
      const targetUserId=Number(trackGuideTest[1]),trackId=Number(trackGuideTest[2]);
      if(targetUserId===s.id)return json(res,403,{error:'self_evaluation_not_allowed'});
      const targetUser=(await db.prepare('SELECT id FROM users WHERE id=? AND company_id=?').get(targetUserId,s.company_id));
      if(!targetUser)return json(res,404,{error:'not_found'});
      const track=(await db.prepare('SELECT * FROM training_tracks WHERE id=? AND company_id=?').get(trackId,s.company_id));
      if(!track||!track.is_active)return json(res,404,{error:'not_found'});
      if((await trackPrerequisite(s.company_id,targetUserId,track)))return json(res,409,{error:'track_locked',lockedUntilTrackCode:'osaka'});
      if(!hasPermission(s,'training_tracks:evaluate')&&!hasPermission(s,'training:manage'))return json(res,403,{error:'forbidden'});
      const roleplayCount=Number((await db.prepare('SELECT COUNT(*) count FROM track_roleplay_records WHERE company_id=? AND user_id=? AND track_id=?').get(s.company_id,targetUserId,trackId)).count);
      if(roleplayCount<Number(track.required_roleplay_count))return json(res,409,{error:'insufficient_roleplays'});
      const b=await readJson(req),result=String(b.result||''),note=String(b.note||'').trim().slice(0,2000);
      if(!['pass','fail'].includes(result))return json(res,400,{error:'invalid_test_result'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const before=(await trackSnapshot(s.company_id,targetUserId,trackId));
        const r=(await db.prepare('INSERT INTO track_test_records(company_id,user_id,track_id,test_type,evaluator_id,result,note) VALUES(?,?,?,\'guide\',?,?,?)')
          .run(s.company_id,targetUserId,trackId,s.id,result,note||null));
        const after=(await trackSnapshot(s.company_id,targetUserId,trackId));
        (await writeAudit(s.company_id,s.id,'training_tracks.guide_test','track_test_records',Number(r.lastInsertRowid),before,after));
        (await db.exec('COMMIT'));
        return json(res,201,{track:after});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }

    const trackManagerTest=path.match(/^\/api\/training\/(\d+)\/tracks\/(\d+)\/manager-test$/);
    if(trackManagerTest&&req.method==='POST'){
      const s=(await requirePermission(req,res,'training:manage'));if(!s||!requireCsrf(req,res,s))return;
      const targetUserId=Number(trackManagerTest[1]),trackId=Number(trackManagerTest[2]);
      if(targetUserId===s.id)return json(res,403,{error:'self_evaluation_not_allowed'});
      const targetUser=(await db.prepare('SELECT id FROM users WHERE id=? AND company_id=?').get(targetUserId,s.company_id));
      if(!targetUser)return json(res,404,{error:'not_found'});
      const track=(await db.prepare('SELECT * FROM training_tracks WHERE id=? AND company_id=?').get(trackId,s.company_id));
      if(!track||!track.is_active)return json(res,404,{error:'not_found'});
      if((await trackPrerequisite(s.company_id,targetUserId,track)))return json(res,409,{error:'track_locked',lockedUntilTrackCode:'osaka'});
      const lastGuideTest=(await db.prepare("SELECT result FROM track_test_records WHERE company_id=? AND user_id=? AND track_id=? AND test_type='guide' ORDER BY id DESC LIMIT 1").get(s.company_id,targetUserId,trackId));
      if(!lastGuideTest||lastGuideTest.result!=='pass')return json(res,409,{error:'leader_test_not_passed'});
      const b=await readJson(req),result=String(b.result||''),note=String(b.note||'').trim().slice(0,2000);
      if(!['pass','fail'].includes(result))return json(res,400,{error:'invalid_test_result'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const before=(await trackSnapshot(s.company_id,targetUserId,trackId));
        const r=(await db.prepare('INSERT INTO track_test_records(company_id,user_id,track_id,test_type,evaluator_id,result,note) VALUES(?,?,?,\'manager\',?,?,?)')
          .run(s.company_id,targetUserId,trackId,s.id,result,note||null));
        if(result==='pass'){
          (await db.prepare(`INSERT INTO guide_track_progress(company_id,user_id,track_id,qualified_at,qualified_by,updated_by)
            VALUES(?,?,?,CURRENT_TIMESTAMP,?,?) ON CONFLICT(company_id,user_id,track_id) DO UPDATE SET
            qualified_at=CURRENT_TIMESTAMP,qualified_by=excluded.qualified_by,version=guide_track_progress.version+1,
            updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`)
            .run(s.company_id,targetUserId,trackId,s.id,s.id));
        }
        const after=(await trackSnapshot(s.company_id,targetUserId,trackId));
        (await writeAudit(s.company_id,s.id,'training_tracks.manager_test','track_test_records',Number(r.lastInsertRowid),before,after));
        (await db.exec('COMMIT'));
        return json(res,201,{track:after});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }

    if (req.method==='GET' && path==='/api/notifications') {
      const s=(await requireAuth(req,res));if(!s)return;(await dispatchDueNoticeNotifications(s.company_id));(await dispatchDueTrainingNotifications(s.company_id));(await dispatchDueLineReminders(s.company_id));const limit=Math.min(100,Math.max(1,Number(url.searchParams.get('limit')||40))),unreadOnly=url.searchParams.get('unreadOnly')==='1';const where=['user_id=?','company_id=?'],args=[s.id,s.company_id];if(unreadOnly)where.push('read_at IS NULL');const rows=(await db.prepare(`SELECT * FROM notifications WHERE ${where.join(' AND ')} ORDER BY created_at DESC,id DESC LIMIT ?`).all(...args,limit));const unreadCount=Number((await db.prepare('SELECT COUNT(*) count FROM notifications WHERE user_id=? AND company_id=? AND read_at IS NULL').get(s.id,s.company_id)).count);return json(res,200,{notifications:(await mapAsync(rows, async r=>serializeNotification(r,(await userLanguage(s.id))))),unreadCount});
    }
    if (req.method==='GET' && path==='/api/notifications/toasts') {
      const s=(await requireAuth(req,res));if(!s)return;(await dispatchDueNoticeNotifications(s.company_id));(await dispatchDueTrainingNotifications(s.company_id));const requestedLimit=Number(url.searchParams.get('limit')||5);if(!Number.isInteger(requestedLimit)||requestedLimit<1||requestedLimit>20)return json(res,400,{error:'invalid_limit'});const rows=(await db.prepare('SELECT * FROM notifications WHERE user_id=? AND company_id=? AND shown_at IS NULL ORDER BY created_at,id LIMIT ?').all(s.id,s.company_id,requestedLimit));return json(res,200,{notifications:(await mapAsync(rows, async r=>serializeNotification(r,(await userLanguage(s.id)))))});
    }
    const notificationShown=path.match(/^\/api\/notifications\/(\d+)\/shown$/);
    if(notificationShown&&req.method==='PATCH'){const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;const id=Number(notificationShown[1]),row=(await db.prepare('SELECT id FROM notifications WHERE id=? AND user_id=? AND company_id=?').get(id,s.id,s.company_id));if(!row)return json(res,404,{error:'not_found'});(await db.prepare('UPDATE notifications SET shown_at=COALESCE(shown_at,CURRENT_TIMESTAMP) WHERE id=? AND user_id=? AND company_id=?').run(id,s.id,s.company_id));const updated=(await db.prepare('SELECT * FROM notifications WHERE id=?').get(id));return json(res,200,{notification:serializeNotification(updated,(await userLanguage(s.id)))});}
    const notificationRead=path.match(/^\/api\/notifications\/(\d+)\/read$/);
    if(notificationRead&&req.method==='PATCH'){const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;const id=Number(notificationRead[1]);if(!(await db.prepare('SELECT id FROM notifications WHERE id=? AND user_id=? AND company_id=?').get(id,s.id,s.company_id)))return json(res,404,{error:'not_found'});(await db.prepare('UPDATE notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP) WHERE id=?').run(id));return json(res,200,{ok:true});}
    if(req.method==='POST'&&path==='/api/notifications/read-all'){const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;(await db.prepare('UPDATE notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP) WHERE user_id=? AND company_id=?').run(s.id,s.company_id));return json(res,200,{ok:true});}

    // --- Part 25: LINE recipient self-service. Session-authenticated only;
    // a LINE identity never grants any application permission. ---
    if (req.method==='GET' && path==='/api/line/me') {
      const s=(await requireAuth(req,res));if(!s)return;
      const link=(await lineLinkForUser(s.company_id,s.id));
      return json(res,200,{line:linePublicConfig(LINE_CONFIG),linked:Boolean(link),
        lineUserIdMasked:link?maskLineUserId(link.line_user_id):null,
        preferences:link?{notifyAssignments:Boolean(Number(link.notify_assignments)),notifyNotices:Boolean(Number(link.notify_notices)),notifyRequestWindow:Boolean(Number(link.notify_request_window))}:null});
    }
    if (req.method==='POST' && path==='/api/line/me/link') {
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;
      if(!LINE_CONFIG.enabled)return json(res,409,{error:'line_disabled'});
      const b=await readJson(req),lineUserId=String(b.lineUserId||'').trim();
      if(!isValidLineUserId(lineUserId))return json(res,400,{error:'invalid_line_user_id'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        (await db.prepare(`INSERT INTO line_recipient_links(company_id,user_id,line_user_id)
          VALUES(?,?,?)
          ON CONFLICT(company_id,user_id) DO UPDATE SET
            line_user_id=excluded.line_user_id,is_active=1,unlinked_at=NULL,updated_at=CURRENT_TIMESTAMP`)
          .run(s.company_id,s.id,lineUserId));
        (await writeAudit(s.company_id,s.id,'line.link','line_recipient_link',s.id,null,{lineUserId:maskLineUserId(lineUserId)}));
        (await db.exec('COMMIT'));
        return json(res,200,{ok:true,linked:true,lineUserIdMasked:maskLineUserId(lineUserId)});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }
    if (req.method==='DELETE' && path==='/api/line/me/link') {
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;
      const link=(await lineLinkForUser(s.company_id,s.id));
      if(!link)return json(res,404,{error:'not_linked'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        (await db.prepare('UPDATE line_recipient_links SET is_active=0,unlinked_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(link.id));
        (await writeAudit(s.company_id,s.id,'line.unlink','line_recipient_link',s.id,{lineUserId:maskLineUserId(link.line_user_id)},null));
        (await db.exec('COMMIT'));
        return json(res,200,{ok:true,linked:false});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }
    if (req.method==='PUT' && path==='/api/line/me/preferences') {
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;
      if(!LINE_CONFIG.enabled)return json(res,409,{error:'line_disabled'});
      const link=(await lineLinkForUser(s.company_id,s.id));
      if(!link)return json(res,404,{error:'not_linked'});
      const b=await readJson(req);
      const pick=(key,column)=>Object.prototype.hasOwnProperty.call(b,key)?(b[key]===true?1:b[key]===false?0:Number(link[column])):Number(link[column]);
      const assignments=pick('notifyAssignments','notify_assignments'),notices=pick('notifyNotices','notify_notices'),window_=pick('notifyRequestWindow','notify_request_window');
      if([assignments,notices,window_].some(v=>v!==0&&v!==1))return json(res,400,{error:'invalid_preferences'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        (await db.prepare('UPDATE line_recipient_links SET notify_assignments=?,notify_notices=?,notify_request_window=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(assignments,notices,window_,link.id));
        (await writeAudit(s.company_id,s.id,'line.preferences.update','line_recipient_link',s.id,
          {notifyAssignments:Boolean(Number(link.notify_assignments)),notifyNotices:Boolean(Number(link.notify_notices)),notifyRequestWindow:Boolean(Number(link.notify_request_window))},
          {notifyAssignments:Boolean(assignments),notifyNotices:Boolean(notices),notifyRequestWindow:Boolean(window_)}));
        (await db.exec('COMMIT'));
        return json(res,200,{preferences:{notifyAssignments:Boolean(assignments),notifyNotices:Boolean(notices),notifyRequestWindow:Boolean(window_)}});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }

    if(req.method==='GET' && path==='/api/notices'){
      const s=(await requireAuth(req,res));if(!s)return;
      (await dispatchDueNoticeNotifications(s.company_id));
      const canManage=hasPermission(s,'notices:manage'),includeInactive=canManage&&url.searchParams.get('includeInactive')==='1';
      const where=['n.company_id=?'],args=[s.company_id];
      const state=String(url.searchParams.get('state')||'all');
      if(!['all','published','scheduled','expired','inactive'].includes(state))return json(res,400,{error:'invalid_notice_state'});
      if(canManage){
        if(state==='published')where.push("n.is_active=1 AND datetime(n.publish_at)<=datetime('now') AND (n.expires_at IS NULL OR datetime(n.expires_at)>datetime('now'))");
        else if(state==='scheduled')where.push("n.is_active=1 AND datetime(n.publish_at)>datetime('now')");
        else if(state==='expired')where.push("n.is_active=1 AND n.expires_at IS NOT NULL AND datetime(n.expires_at)<=datetime('now')");
        else if(state==='inactive')where.push('n.is_active=0');
        else if(!includeInactive)where.push('n.is_active=1');
      }
      else where.push("n.is_active=1 AND datetime(n.publish_at)<=datetime('now') AND (n.expires_at IS NULL OR datetime(n.expires_at)>datetime('now')) AND (n.audience='all' OR (n.audience='guides' AND ? IN ('guide','training_guide','leader')) OR (n.audience='managers' AND ?='manager') OR (n.audience='specific' AND EXISTS(SELECT 1 FROM notice_recipients nr WHERE nr.notice_id=n.id AND nr.user_id=?)))"),args.push(s.role,s.role,s.id);
      const whereSql=where.join(' AND '),baseSelect=`SELECT n.*,c.display_name created_by_name,u.display_name updated_by_name FROM notices n LEFT JOIN users c ON c.id=n.created_by LEFT JOIN users u ON u.id=n.updated_by WHERE ${whereSql} ORDER BY n.publish_at DESC,n.id DESC`;
      const total=Number((await db.prepare(`SELECT COUNT(*) count FROM notices n WHERE ${whereSql}`).get(...args)).count);
      const paginated=url.searchParams.has('page')||url.searchParams.has('limit');
      let page=1,limit=20;
      if(paginated){page=Number(url.searchParams.get('page')??1);limit=Number(url.searchParams.get('limit')??20);if(!Number.isInteger(page)||page<1||!Number.isInteger(limit)||limit<1||limit>100)return json(res,400,{error:'invalid_pagination'});}
      const totalPages=paginated?Math.max(1,Math.ceil(total/limit)):1;
      const effectivePage=paginated?Math.min(page,totalPages):1;
      const rows=paginated?(await db.prepare(`${baseSelect} LIMIT ? OFFSET ?`).all(...args,limit,(effectivePage-1)*limit)):(await db.prepare(baseSelect).all(...args));
      const language=(await userLanguage(s.id)),readIds=(await noticeReadIds(s.company_id,s.id)),pageSize=paginated?Math.min(limit,Math.max(0,total-(effectivePage-1)*limit)):total;
      const unreadTotal=Number((await db.prepare(`SELECT COUNT(*) count FROM notices n WHERE ${whereSql} AND n.id NOT IN (SELECT nr.notice_id FROM notice_read_receipts nr WHERE nr.company_id=n.company_id AND nr.user_id=?)`).get(...args,s.id)).count);
      return json(res,200,{notices:(await mapAsync(rows, async r=>({...(await serializeNotice(r,{includeRecipients:canManage,language})),read:readIds.has(Number(r.id))}))),canManage,total,unreadTotal,totalPages:paginated?totalPages:1,page:effectivePage,pageSize,pagination:{total,unreadTotal,page:effectivePage,totalPages:paginated?totalPages:1,pageSize}});
    }
    if(req.method==='POST' && path==='/api/notices'){
      const s=(await requirePermission(req,res,'notices:manage'));if(!s||!requireCsrf(req,res,s))return;const b=await readJson(req);let data;try{data=(await parseNoticePayload(b,null,s.company_id));}catch(e){return json(res,400,{error:String(e.message||'invalid_notice')});}
      (await db.exec('BEGIN IMMEDIATE'));try{const fallbackTitle=data.titleEn||data.titleJa,fallbackBody=data.bodyEn||data.bodyJa;const r=(await db.prepare(`INSERT INTO notices(company_id,title,body,title_en,body_en,title_ja,body_ja,audience,priority,publish_at,expires_at,created_by,updated_by,is_active,version,notified_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,0)`).run(s.company_id,fallbackTitle,fallbackBody,data.titleEn,data.bodyEn,data.titleJa,data.bodyJa,data.audience,data.priority,data.publishAt,data.expiresAt,s.id,s.id,data.isActive?1:0));const id=Number(r.lastInsertRowid);(await replaceNoticeRecipients(id,data.recipientIds));const afterRow=(await getNoticeById(s.company_id,id)),after=(await serializeNotice(afterRow,{includeRecipients:true,language:'en'}));(await writeAudit(s.company_id,s.id,'notice.create','notice',id,null,after));(await dispatchNoticeNotification(afterRow));(await db.exec('COMMIT'));return json(res,201,{notice:(await serializeNotice((await getNoticeById(s.company_id,id)),{includeRecipients:true,language:(await userLanguage(s.id))}))});}catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }
    const noticeItem=path.match(/^\/api\/notices\/(\d+)$/);
    const noticeRead=path.match(/^\/api\/notices\/(\d+)\/read$/);
    if(noticeRead&&req.method==='POST'){
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;
      const id=Number(noticeRead[1]),existing=(await getNoticeById(s.company_id,id));
      if(!existing||( !hasPermission(s,'notices:manage')&&!(await noticeVisibleToSession(existing,s))))return json(res,404,{error:'not_found'});
      (await db.prepare('INSERT OR IGNORE INTO notice_read_receipts(company_id,notice_id,user_id) VALUES(?,?,?)').run(s.company_id,id,s.id));
      return json(res,200,{ok:true});
    }
    if(noticeItem&&req.method==='PATCH'){
      const s=(await requirePermission(req,res,'notices:manage'));if(!s||!requireCsrf(req,res,s))return;const id=Number(noticeItem[1]),existing=(await getNoticeById(s.company_id,id));if(!existing)return json(res,404,{error:'not_found'});const b=await readJson(req);if(b.expectedVersion!==undefined&&Number(b.expectedVersion)!==Number(existing.version||1))return json(res,409,{error:'version_conflict',current:(await serializeNotice(existing,{includeRecipients:true,language:(await userLanguage(s.id))}))});let data;try{data=(await parseNoticePayload(b,existing,s.company_id));}catch(e){return json(res,400,{error:String(e.message||'invalid_notice')});}
      const before=(await serializeNotice(existing,{includeRecipients:true,language:'en'}));(await db.exec('BEGIN IMMEDIATE'));try{(await db.prepare(`UPDATE notices SET title=?,body=?,title_en=?,body_en=?,title_ja=?,body_ja=?,audience=?,priority=?,publish_at=?,expires_at=?,updated_by=?,is_active=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(data.titleEn||data.titleJa,data.bodyEn||data.bodyJa,data.titleEn,data.bodyEn,data.titleJa,data.bodyJa,data.audience,data.priority,data.publishAt,data.expiresAt,s.id,data.isActive?1:0,id));(await replaceNoticeRecipients(id,data.recipientIds));const afterRow=(await getNoticeById(s.company_id,id)),after=(await serializeNotice(afterRow,{includeRecipients:true,language:'en'}));(await writeAudit(s.company_id,s.id,data.isActive?'notice.update':'notice.deactivate','notice',id,before,after));(await dispatchNoticeNotification(afterRow));(await db.exec('COMMIT'));return json(res,200,{notice:(await serializeNotice((await getNoticeById(s.company_id,id)),{includeRecipients:true,language:(await userLanguage(s.id))}))});}catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }
    if(noticeItem&&req.method==='DELETE'){
      const s=(await requirePermission(req,res,'notices:manage'));if(!s||!requireCsrf(req,res,s))return;const id=Number(noticeItem[1]),existing=(await getNoticeById(s.company_id,id));if(!existing)return json(res,404,{error:'not_found'});const before=(await serializeNotice(existing,{includeRecipients:true,language:'en'}));if(!existing.is_active)return json(res,200,{ok:true});(await db.prepare(`UPDATE notices SET is_active=0,updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(s.id,id));const after=(await serializeNotice((await getNoticeById(s.company_id,id)),{includeRecipients:true,language:'en'}));(await writeAudit(s.company_id,s.id,'notice.deactivate','notice',id,before,after));return json(res,200,{ok:true});
    }

    if (req.method==='GET' && path==='/api/schedule/periods') {
      const s=(await requireAuth(req,res)); if(!s)return;
      if(!hasPermission(s,'schedule:view_all')&&!hasPermission(s,'schedule:view'))return json(res,403,{error:'forbidden'});
      const month=String(url.searchParams.get('month')||scheduleMonth(tokyoDateString()));
      if(!/^\d{4}-\d{2}$/.test(month))return json(res,400,{error:'invalid_month'});
      const period=(await getSchedulePeriod(s.company_id,month));
      const data=(await serializeSchedulePeriod(period));
      if(!hasPermission(s,'schedule:view_all') && data.status!=='published') {
        return json(res,200,{period:{month:data.month,status:'draft',releaseAt:data.releaseAt,publishedAt:null,visibleToGuides:false}});
      }
      return json(res,200,{period:{...data,visibleToGuides:data.status==='published'}});
    }
    const publishPeriod=path.match(/^\/api\/schedule\/periods\/(\d{4}-\d{2})\/publish$/);
    if (publishPeriod && req.method==='POST') {
      const s=(await requirePermission(req,res,'schedule:publish')); if(!s||!requireCsrf(req,res,s))return;
      
const response=await db.savepoint(async()=>{const month=publishPeriod[1], period=(await getSchedulePeriod(s.company_id,month));if(!period)return ({statusCode:404,body:{error:'not_found'}});
      if(period.status==='archived')return ({statusCode:409,body:{error:'period_archived'}});
      if(period.status!=='published'){
        const before=(await serializeSchedulePeriod(period));
        (await db.prepare(`UPDATE schedule_periods SET status='published',published_at=CURRENT_TIMESTAMP,published_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(s.id,period.id));
        const afterRow=(await db.prepare('SELECT * FROM schedule_periods WHERE id=?').get(period.id));
        (await writeAudit(s.company_id,s.id,'schedule.publish','schedule_period',period.id,before,(await serializeSchedulePeriod(afterRow))));
        (await notifySchedulePublished(s.company_id,afterRow,s.id));
      }
      return ({statusCode:200,body:{period:{...(await serializeSchedulePeriod((await db.prepare('SELECT * FROM schedule_periods WHERE id=?').get(period.id)))),visibleToGuides:true}}});
    });
return json(res,response.statusCode,response.body);
}
    const patchPeriod=path.match(/^\/api\/schedule\/periods\/(\d{4}-\d{2})$/);
    if (patchPeriod && req.method==='PATCH') {
      const s=(await requirePermission(req,res,'schedule:edit_all')); if(!s||!requireCsrf(req,res,s))return;
      const b=await readJson(req);
const response=await db.savepoint(async()=>{const month=patchPeriod[1], period=(await getSchedulePeriod(s.company_id,month));if(!period)return ({statusCode:404,body:{error:'not_found'}});
      if(period.status==='archived')return ({statusCode:409,body:{error:'period_archived'}});
      
      if(b.expectedVersion!==undefined&&Number(b.expectedVersion)!==Number(period.version))return ({statusCode:409,body:{error:'version_conflict',currentVersion:Number(period.version)}});
      const parseTz=v=>{if(typeof v!=='string')return null;const match=v.match(/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?[+-](?:[01]\d|2[0-3]):?[0-5]\d$/);if(!match||!validCalendarDate(match[1])||!Number.isFinite(Date.parse(v)))return null;return v;};
      const hasOpen='requestOpenAt' in b, hasClose='requestCloseAt' in b, hasRelease='releaseAt' in b;
      const openRaw=hasOpen?parseTz(b.requestOpenAt):undefined, closeRaw=hasClose?parseTz(b.requestCloseAt):undefined, releaseRaw=hasRelease?parseTz(b.releaseAt):undefined;
      if((hasOpen&&!openRaw)||(hasClose&&!closeRaw)||(hasRelease&&!releaseRaw))return ({statusCode:400,body:{error:'invalid_period_date'}});
      const effectiveOpen=openRaw??period.request_open_at,effectiveClose=closeRaw??period.request_close_at,effectiveRelease=releaseRaw??period.release_at;
      if(Date.parse(effectiveOpen)>=Date.parse(effectiveClose))return ({statusCode:400,body:{error:'invalid_order',message:'requestOpenAt must be before requestCloseAt'}});
      if(Date.parse(effectiveClose)>=Date.parse(effectiveRelease))return ({statusCode:400,body:{error:'invalid_order',message:'requestCloseAt must be before releaseAt'}});
      const before=(await serializeSchedulePeriod(period));
      
      
        const sets=['version=version+1','updated_at=CURRENT_TIMESTAMP'],args=[];
        if(openRaw!==undefined){sets.push('request_open_at=?');args.push(openRaw);}
        if(closeRaw!==undefined){sets.push('request_close_at=?');args.push(closeRaw);}
        if(releaseRaw!==undefined){sets.push('release_at=?');args.push(releaseRaw);}
        args.push(period.id);
        (await db.prepare(`UPDATE schedule_periods SET ${sets.join(',')} WHERE id=?`).run(...args));
        
      
      const afterRow=(await getSchedulePeriod(s.company_id,month));
      (await writeAudit(s.company_id,s.id,'schedule.update','schedule_period',period.id,before,(await serializeSchedulePeriod(afterRow))));
      return ({statusCode:200,body:{period:{...(await serializeSchedulePeriod(afterRow)),visibleToGuides:afterRow.status==='published'}}});
    });
return json(res,response.statusCode,response.body);
}

    if (req.method==='GET' && path.startsWith('/api/guide/cycle/')) {
      const s=(await requireAuth(req,res)); if(!s)return;
      const m=path.match(/^\/api\/guide\/cycle\/(\d{4}-\d{2})$/);if(!m)return json(res,400,{error:'invalid_month'});
      const month=m[1], cycle=(await requestCycleInfo(s.company_id,month));
      if(!cycle)return json(res,404,{error:'not_found'});
      return json(res,200,{cycle});
    }

    if(req.method==='GET'&&path==='/api/shift-requests/presets'){
      const s=(await requirePermission(req,res,'shift_requests:manage_self'));if(!s)return;return json(res,200,{presets:[['09:00','13:00'],['09:00','18:00'],['12:00','16:00'],['12:00','18:00'],['12:00','21:00'],['17:00','21:00'],['19:00','21:00']].map(([startTime,endTime])=>({startTime,endTime}))});
    }
    if(req.method==='GET'&&path==='/api/shift-requests/copy-previous'){
      const s=(await requirePermission(req,res,'shift_requests:manage_self'));if(!s)return;const targetMonth=String(url.searchParams.get('targetMonth')||'');
      if(!validScheduleMonth(targetMonth))return json(res,400,{error:'invalid_month'});return json(res,200,{preview:(await copiedShiftRequestPreview(s,targetMonth)),cycle:(await requestCycleInfo(s.company_id,targetMonth))});
    }
    if(req.method==='POST'&&path==='/api/shift-requests/copy-previous'){
      const s=(await requirePermission(req,res,'shift_requests:manage_self'));if(!s||!requireCsrf(req,res,s))return;const b=await readJson(req),targetMonth=String(b.targetMonth||'');
      if(!validScheduleMonth(targetMonth))return json(res,400,{error:'invalid_month'});if(!(await canGuideEditShiftRequest(s.company_id,targetMonth)))return json(res,403,{error:'request_window_closed',cycle:(await guideShiftRequestCycle(s.company_id,targetMonth))});
      const user=(await resolveShiftRequestUser(s,{}));if(!user)return json(res,404,{error:'guide_not_found'});if(!user.staff_id)return json(res,400,{error:'staff_record_missing'});
      const preview=(await copiedShiftRequestPreview(s,targetMonth)),period=(await ensureSchedulePeriod(s.company_id,`${targetMonth}-01`));let copied=0;
      (await db.exec('BEGIN IMMEDIATE'));try{const insert=db.prepare(`INSERT OR IGNORE INTO shift_requests(company_id,staff_id,user_id,schedule_period_id,requested_date,start_time,end_time,note,status,submitted_by,updated_by) VALUES(?,?,?,?,?,?,?,?,'submitted',?,?)`);for(const item of preview.items){if(!item.copyable)continue;const result=(await insert.run(s.company_id,user.staff_id,user.id,period.id,item.date,item.startTime,item.endTime,item.note||null,s.id,s.id));copied+=Number(result.changes);}(await writeAudit(s.company_id,s.id,'shift_request.copy_previous','schedule_period',period.id,{sourceMonth:preview.sourceMonth},{targetMonth,copied}));(await db.exec('COMMIT'));}catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
      return json(res,200,{copied,skipped:preview.items.length-copied,preview:(await copiedShiftRequestPreview(s,targetMonth)),cycle:(await requestCycleInfo(s.company_id,targetMonth))});
    }
    if (req.method==='GET' && path==='/api/shift-requests') {
      const s=(await requireAuth(req,res)); if(!s)return;
      if(!hasPermission(s,'shift_requests:view_all')&&!hasPermission(s,'shift_requests:manage_self'))return json(res,403,{error:'forbidden'});
      const month=url.searchParams.get('month'), includeWithdrawn=url.searchParams.get('includeWithdrawn')==='1'&&hasPermission(s,'shift_requests:view_all');
      if(month&&!/^\d{4}-\d{2}$/.test(month))return json(res,400,{error:'invalid_month'});
      const where=['sr.company_id=?']; const args=[s.company_id];
      if(!hasPermission(s,'shift_requests:view_all')){where.push('sr.user_id=?');args.push(s.id);}
      if(month){where.push("substr(sr.requested_date,1,7)=?");args.push(month);}
      if(!includeWithdrawn)where.push("sr.status<>'withdrawn'");
      const rows=(await db.prepare(`SELECT sr.*,u.display_name,u.role,sh.id scheduled_shift_id,sh.start_time scheduled_start_time,sh.end_time scheduled_end_time
        FROM shift_requests sr JOIN users u ON u.id=sr.user_id
        LEFT JOIN shifts sh ON sh.id=(
          SELECT sh2.id FROM shifts sh2
          WHERE sh2.company_id=sr.company_id AND sh2.work_date=sr.requested_date AND sh2.status='scheduled'
            AND ((sr.staff_id IS NOT NULL AND sh2.staff_id=sr.staff_id) OR (sr.staff_id IS NULL AND sh2.user_id=sr.user_id))
          ORDER BY sh2.id LIMIT 1)
        WHERE ${where.join(' AND ')} ORDER BY sr.requested_date,sr.start_time,u.display_name`).all(...args));
      const cycleMonth=month||monthAfter(tokyoDateString());
      const ordered=pickEffectiveShiftRequestRows(rows).sort((a,b)=>String(a.requested_date).localeCompare(String(b.requested_date))||String(a.start_time).localeCompare(String(b.start_time))||String(a.display_name).localeCompare(String(b.display_name)));
      return json(res,200,{requests:ordered.map(serializeShiftRequest),cycle:(await requestCycleInfo(s.company_id,cycleMonth))});
    }
    if (req.method==='POST' && path==='/api/shift-requests') {
      const s=(await requireAuth(req,res)); if(!s||!requireCsrf(req,res,s))return;
      const canAll=hasPermission(s,'shift_requests:manage_all'), canSelf=hasPermission(s,'shift_requests:manage_self'); if(!canAll&&!canSelf)return json(res,403,{error:'forbidden'});
      const b=await readJson(req), requestedDate=String(b.requestedDate||b.date||''), startTime=String(b.startTime||b.start||''), endTime=String(b.endTime||b.end||''), note=String(b.note||'').slice(0,2000), targetMonth=shiftRequestTargetMonth(b,requestedDate);
      const response=await db.savepoint(async()=>{const user=canAll?(await resolveShiftRequestUser(s,b)):(await resolveShiftRequestUser(s,{})); if(!user)return ({statusCode:404,body:{error:'guide_not_found'}});
      if(!validIsoDate(requestedDate)||!validTime(startTime)||!validTime(endTime)||timeMinutes(endTime)<=timeMinutes(startTime)||!validScheduleMonth(targetMonth))return ({statusCode:400,body:{error:'invalid_shift_request'}});
      if(!canAll&&scheduleMonth(requestedDate)!==targetMonth)return ({statusCode:403,body:{error:'request_window_closed',cycle:(await guideShiftRequestCycle(s.company_id,targetMonth))}});
       if(!canAll&&!(await canGuideEditShiftRequest(s.company_id,targetMonth)))return ({statusCode:403,body:{error:'request_window_closed',cycle:(await guideShiftRequestCycle(s.company_id,targetMonth))}});
      const period=(await ensureSchedulePeriod(s.company_id,`${targetMonth}-01`));
      if(!user.staff_id)return ({statusCode:400,body:{error:'staff_record_missing'}});
      const beforeExisting=(await db.prepare(`SELECT id FROM shift_requests WHERE company_id=? AND staff_id=? AND requested_date=?`).get(s.company_id,user.staff_id,requestedDate));
      const beforeRequest=beforeExisting?serializeShiftRequest((await getShiftRequestRow(s.company_id,beforeExisting.id))):null;
      (await db.prepare(`INSERT INTO shift_requests(company_id,staff_id,user_id,schedule_period_id,requested_date,start_time,end_time,note,status,submitted_by,updated_by)
        VALUES(?,?,?,?,?,?,?,?,'submitted',?,?)
        ON CONFLICT(staff_id,requested_date) DO UPDATE SET schedule_period_id=excluded.schedule_period_id,start_time=excluded.start_time,end_time=excluded.end_time,note=excluded.note,status='submitted',updated_by=excluded.updated_by,version=shift_requests.version+1,updated_at=CURRENT_TIMESTAMP`)
        .run(s.company_id,user.staff_id,user.id,period.id,requestedDate,startTime,endTime,note||null,s.id,s.id));
      const row=(await db.prepare(`SELECT id FROM shift_requests WHERE company_id=? AND staff_id=? AND requested_date=?`).get(s.company_id,user.staff_id,requestedDate));
      const afterRequest=serializeShiftRequest((await getShiftRequestRow(s.company_id,row.id)));
      (await writeAudit(s.company_id,s.id,beforeRequest?'shift_request.update':'shift_request.create','shift_request',row.id,beforeRequest,afterRequest));
      if(!canAll)(await notifyShiftRequestManagers(s.company_id,afterRequest,s.id,beforeRequest?'update':'create'));
      return ({statusCode:200,body:{request:afterRequest,cycle:(await requestCycleInfo(s.company_id,scheduleMonth(requestedDate)))}});
    });
return json(res,response.statusCode,response.body);
}
    const shiftRequestPatch=path.match(/^\/api\/shift-requests\/(\d+)$/);
    if (shiftRequestPatch && req.method==='PATCH') {
      const s=(await requireAuth(req,res)); if(!s||!requireCsrf(req,res,s))return;
      const b=await readJson(req);
const response=await db.savepoint(async()=>{const id=Number(shiftRequestPatch[1]), existing=(await getShiftRequestRow(s.company_id,id));if(!existing)return ({statusCode:404,body:{error:'not_found'}});
      const canAll=hasPermission(s,'shift_requests:manage_all'), own=Number(existing.user_id)===Number(s.id)&&hasPermission(s,'shift_requests:manage_self');if(!canAll&&!own)return ({statusCode:403,body:{error:'forbidden'}});
      const requestedDate=String(b.requestedDate||b.date||existing.requested_date), startTime=String(b.startTime||b.start||existing.start_time), endTime=String(b.endTime||b.end||existing.end_time), note=b.note===undefined?(existing.note||''):String(b.note).slice(0,2000), targetMonth=shiftRequestTargetMonth(b,requestedDate);
      if(!validIsoDate(requestedDate)||!validTime(startTime)||!validTime(endTime)||timeMinutes(endTime)<=timeMinutes(startTime)||!validScheduleMonth(targetMonth))return ({statusCode:400,body:{error:'invalid_shift_request'}});
      if(own&&!canAll&&scheduleMonth(requestedDate)!==targetMonth)return ({statusCode:403,body:{error:'request_window_closed',cycle:(await guideShiftRequestCycle(s.company_id,targetMonth))}});
       if(own&&!canAll&&!(await canGuideEditShiftRequest(s.company_id,targetMonth)))return ({statusCode:403,body:{error:'request_window_closed',cycle:(await guideShiftRequestCycle(s.company_id,targetMonth))}});
      if(b.expectedVersion!==undefined&&Number(b.expectedVersion)!==Number(existing.version||1))return ({statusCode:409,body:{error:'version_conflict',current:serializeShiftRequest(existing)}});
      const period=(await ensureSchedulePeriod(s.company_id,`${targetMonth}-01`));
      const beforeRequest=serializeShiftRequest(existing);
      try{await db.savepoint(async()=>{(await db.prepare(`UPDATE shift_requests SET schedule_period_id=?,requested_date=?,start_time=?,end_time=?,note=?,status='submitted',updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(period.id,requestedDate,startTime,endTime,note||null,s.id,id));});}catch(e){if(String(e).includes('UNIQUE'))return ({statusCode:409,body:{error:'request_exists_for_date'}});throw e;}
      const afterRequest=serializeShiftRequest((await getShiftRequestRow(s.company_id,id)));
      (await writeAudit(s.company_id,s.id,'shift_request.update','shift_request',id,beforeRequest,afterRequest));
      if(own&&!canAll)(await notifyShiftRequestManagers(s.company_id,afterRequest,s.id,'update'));
      return ({statusCode:200,body:{request:afterRequest,cycle:(await requestCycleInfo(s.company_id,scheduleMonth(requestedDate)))}});
    });
return json(res,response.statusCode,response.body);
}
    if (shiftRequestPatch && req.method==='DELETE') {
      const s=(await requireAuth(req,res)); if(!s||!requireCsrf(req,res,s))return;
      const b=await readJson(req);
const response=await db.savepoint(async()=>{const id=Number(shiftRequestPatch[1]), existing=(await getShiftRequestRow(s.company_id,id));if(!existing)return ({statusCode:404,body:{error:'not_found'}});
      const canAll=hasPermission(s,'shift_requests:manage_all'), own=Number(existing.user_id)===Number(s.id)&&hasPermission(s,'shift_requests:manage_self');if(!canAll&&!own)return ({statusCode:403,body:{error:'forbidden'}});
      if(own&&!canAll&&!(await canGuideEditShiftRequest(s.company_id,scheduleMonth(existing.requested_date))))return ({statusCode:403,body:{error:'request_window_closed',cycle:(await guideShiftRequestCycle(s.company_id,scheduleMonth(existing.requested_date)))}});
      
      if(b.expectedVersion!==undefined&&Number(b.expectedVersion)!==Number(existing.version||1))return ({statusCode:409,body:{error:'version_conflict',current:serializeShiftRequest(existing)}});
      const beforeRequest=serializeShiftRequest(existing);
      (await db.prepare(`UPDATE shift_requests SET status='withdrawn',updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(s.id,id));
      const withdrawnRequest=serializeShiftRequest((await getShiftRequestRow(s.company_id,id)));(await writeAudit(s.company_id,s.id,'shift_request.withdraw','shift_request',id,beforeRequest,withdrawnRequest));if(own&&!canAll)(await notifyShiftRequestManagers(s.company_id,withdrawnRequest,s.id,'withdraw'));
      return ({statusCode:200,body:{ok:true,cycle:(await requestCycleInfo(s.company_id,scheduleMonth(existing.requested_date)))}});
    });
return json(res,response.statusCode,response.body);
}
    const shiftRequestAssign=path.match(/^\/api\/shift-requests\/(\d+)\/assign$/);
    if (shiftRequestAssign && req.method==='POST') {
      const s=(await requirePermission(req,res,'shift_requests:manage_all')); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(shiftRequestAssign[1]), request=(await getShiftRequestRow(s.company_id,id));if(!request||request.status==='withdrawn')return json(res,404,{error:'not_found'});
      const b=await readJson(req), locationMode=['store','direct','other'].includes(String(b.locationMode||''))?String(b.locationMode):'store';
      const period=(await ensureSchedulePeriod(s.company_id,request.requested_date));
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        let shift=(await db.prepare(`SELECT * FROM shifts WHERE company_id=? AND ${request.staff_id===null||request.staff_id===undefined?'user_id=?':'staff_id=?'} AND work_date=? AND status='scheduled' ORDER BY id DESC LIMIT 1`).get(s.company_id,request.staff_id===null||request.staff_id===undefined?request.user_id:request.staff_id,request.requested_date)), shiftId;
        if(shift){(await db.prepare(`UPDATE shifts SET schedule_period_id=?,start_time=?,end_time=?,location_mode=?,note=CASE WHEN COALESCE(note,'')='' THEN ? ELSE note END,updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(period.id,request.start_time,request.end_time,locationMode,request.note||null,s.id,shift.id));shiftId=Number(shift.id);}
        else{const r=(await db.prepare(`INSERT INTO shifts(company_id,staff_id,user_id,schedule_period_id,work_date,start_time,end_time,location_mode,status,note,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,'scheduled',?,?,?)`).run(s.company_id,request.staff_id??null,request.user_id??null,period.id,request.requested_date,request.start_time,request.end_time,locationMode,request.note||null,s.id,s.id));shiftId=Number(r.lastInsertRowid);}
        const beforeRequest=serializeShiftRequest(request);
        (await db.prepare(`UPDATE shift_requests SET status='assigned',updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(s.id,id));
        (await markPeriodPostPublishChange(period.id,s.id));
        const afterRequest=serializeShiftRequest((await getShiftRequestRow(s.company_id,id))), afterShift=(await serializeShift((await getShiftById(s.company_id,shiftId))));
        (await writeAudit(s.company_id,s.id,'shift_request.assign','shift_request',id,beforeRequest,{request:afterRequest,shift:afterShift}));(await notifyShiftChange(s.company_id,null,afterShift,s.id,'create'));
        (await db.exec('COMMIT'));
        return json(res,200,{request:afterRequest,shift:afterShift});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }

    if (req.method==='GET' && path==='/api/schedule/staff') {
      const s=(await requireAuth(req,res)); if(!s)return;
      const all=hasPermission(s,'schedule:view_all');
      const viewedDate=url.searchParams.get('date');
       if(viewedDate&&!validIsoDate(viewedDate))return json(res,400,{error:'invalid_date'});
       let staff=(await staffSelectorRows(s.company_id,{activeOnly:true}));
       if(all&&viewedDate){
         const historicalIds=new Set((await db.prepare(`SELECT DISTINCT staff_id FROM shifts WHERE company_id=? AND work_date=? AND staff_id IS NOT NULL AND status='scheduled'`).all(s.company_id,viewedDate)).map(row=>Number(row.staff_id)));
         const present=new Set(staff.map(row=>Number(row.staffId)));
         for(const id of present)historicalIds.delete(id);
         if(historicalIds.size){
           const historical=(await staffSelectorRows(s.company_id,{activeOnly:false})).filter(row=>historicalIds.has(Number(row.staffId)));
           staff=staff.concat(historical.filter(row=>!present.has(Number(row.staffId))));
         }
       }
      const stripPrivate=({email,guideLevelRate,...row})=>row;
      let visible;
      if(all){
        visible=s.role==='manager'?staff:staff.map(stripPrivate);
      }else{
        // Guide read-only schedule roster: the authoritative active company
        // roster without login emails or compensation-rate fields. Orphan
        // records without a linked login account remain eligible; rows are already
        // company-scoped and active-only. No edit grant is introduced here.
        visible=staff.map(stripPrivate);
      }
      return json(res,200,{staff:visible});
    }
    if (req.method==='GET' && path==='/api/schedule/shifts') {
      const s=(await requireAuth(req,res)); if(!s)return;
      if(!hasPermission(s,'schedule:view_all')&&!hasPermission(s,'shifts:view_self'))return json(res,403,{error:'forbidden'});
      const from=url.searchParams.get('from'), to=url.searchParams.get('to');
      if((from&&!validIsoDate(from))||(to&&!validIsoDate(to)))return json(res,400,{error:'invalid_date_range'});
      const where=['sh.company_id=?',"sh.status='scheduled'"]; const args=[s.company_id];
      const includeEnded=url.searchParams.get('includeEnded')==='1';
      if(!includeEnded)where.push('sh.actual_end_at IS NULL');
      if(!hasPermission(s,'schedule:view_all')){where.push('sh.user_id=?');where.push("sp.status='published'");args.push(s.id);}
      // Home needs only the next own shift beyond its visible month, even for leaders.
      const next=url.searchParams.get('next')==='1';
      if(next){where.push('sh.user_id=?');args.push(s.id);}
      if(from){where.push('sh.work_date>=?');args.push(from);} if(to){where.push('sh.work_date<=?');args.push(to);}
      const rows=(await db.prepare(`SELECT sh.*,COALESCE(u.display_name,srst.display_name) display_name,COALESCE(u.role,srst.role) role,sp.status schedule_status,sp.published_at schedule_published_at
        FROM shifts sh LEFT JOIN users u ON u.id=sh.user_id LEFT JOIN staff_records srst ON srst.id=sh.staff_id LEFT JOIN schedule_periods sp ON sp.id=sh.schedule_period_id
        WHERE ${where.join(' AND ')} ORDER BY sh.work_date,sh.start_time,display_name,sh.id${next?' LIMIT 1':''}`).all(...args));
      return json(res,200,{shifts:(await serializeShifts(rows))});
    }
    if (req.method==='PUT' && path==='/api/schedule/shifts') {
      const s=(await requirePermission(req,res,'schedule:edit_all')); if(!s||!requireCsrf(req,res,s))return;
      const b=await readJson(req);
const response=await db.savepoint(async()=>{const staff=(await resolveStaffReference(s.company_id,b)); if(!staff||!staff.isActive)return ({statusCode:404,body:{error:'staff_not_found'}});
      if(!canMutateScheduleTarget(s,staff))return ({statusCode:403,body:{error:'forbidden'}});
      const staffId=Number(staff.staffId), linkedUserId=staff.userId===null?null:Number(staff.userId);
      const workDate=String(b.workDate||''),startTime=String(b.startTime||''),endTime=String(b.endTime||''),locationMode=String(b.locationMode||'store'),note=String(b.note||'').slice(0,2000);
      if(!validIsoDate(workDate)||!validTime(startTime)||!validTime(endTime)||timeMinutes(endTime)<=timeMinutes(startTime)||!['store','direct','other'].includes(locationMode))return ({statusCode:400,body:{error:'invalid_shift'}});
      let tasks; try{tasks=normalizeTaskPayload(b.tasks,workDate);}catch(e){return ({statusCode:400,body:{error:String(e.message||'invalid_tasks')}});}
      const period=(await ensureSchedulePeriod(s.company_id,workDate));
      try{
        (void 0);
        let existing=(await db.prepare(`SELECT * FROM shifts WHERE company_id=? AND staff_id=? AND work_date=? ORDER BY CASE status WHEN 'scheduled' THEN 0 ELSE 1 END,id DESC LIMIT 1`).get(s.company_id,staffId,workDate));
        const beforeShift=existing&&existing.status==='scheduled'?(await serializeShift((await getShiftById(s.company_id,existing.id)))):null;
        if(existing && b.expectedVersion!==undefined && existing.status==='scheduled' && Number(b.expectedVersion)!==Number(existing.version)){
          (void 0); return ({statusCode:409,body:{error:'version_conflict',current:(await serializeShift((await getShiftById(s.company_id,existing.id))))}});
        }
        let shiftId;
        if(existing){
          (await db.prepare(`UPDATE shifts SET schedule_period_id=?,start_time=?,end_time=?,location_mode=?,status='scheduled',note=?,updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
            .run(period.id,startTime,endTime,locationMode,note||null,s.id,existing.id)); shiftId=Number(existing.id);
        }else{
          const r=(await db.prepare(`INSERT INTO shifts(company_id,staff_id,user_id,schedule_period_id,work_date,start_time,end_time,location_mode,status,note,created_by,updated_by)
            VALUES(?,?,?,?,?,?,?,?,'scheduled',?,?,?)`).run(s.company_id,staffId,linkedUserId,period.id,workDate,startTime,endTime,locationMode,note||null,s.id,s.id)); shiftId=Number(r.lastInsertRowid);
        }
        (await writeShiftTasks(shiftId,staffId,linkedUserId,s.company_id,s.id,workDate,tasks));
        (await markPeriodPostPublishChange(period.id,s.id));
        const afterShift=(await serializeShift((await getShiftById(s.company_id,shiftId))));
        (await writeAudit(s.company_id,s.id,beforeShift?'shift.update':'shift.create','shift',shiftId,beforeShift,afterShift));(await notifyShiftChange(s.company_id,beforeShift,afterShift,s.id,beforeShift?'update':'create'));
        (void 0);
        return ({statusCode:200,body:{shift:afterShift}});
      }catch(e){try{(void 0);}catch{} throw e;}
    });
return json(res,response.statusCode,response.body);
}
    const shiftNote=path.match(/^\/api\/schedule\/shifts\/(\d+)\/note$/);
    if (shiftNote && req.method==='PATCH') {
      const s=(await requireAuth(req,res)); if(!s||!requireCsrf(req,res,s))return;
      const shiftId=Number(shiftNote[1]), existing=(await getShiftById(s.company_id,shiftId));
      if(!existing)return json(res,404,{error:'not_found'});
      const canEditAll=hasPermission(s,'schedule:edit_all')&&canMutateExistingShift(s,existing);
      const isSelf=existing.user_id!==null&&Number(existing.user_id)===Number(s.id);
      if(!canEditAll&&!isSelf)return json(res,403,{error:'forbidden'});
      if(existing.status!=='scheduled')return json(res,409,{error:'shift_not_editable'});
      if(!canEditAll){
        const period=existing.schedule_period_id?(await db.prepare('SELECT status FROM schedule_periods WHERE id=?').get(existing.schedule_period_id)):null;
        if(!period||period.status!=='published')return json(res,403,{error:'forbidden'});
      }
      const b=await readJson(req), note=String(b.note??'').slice(0,2000);
      if(b.expectedVersion!==undefined&&Number(b.expectedVersion)!==Number(existing.version))return json(res,409,{error:'version_conflict',current:(await serializeShift(existing))});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const changed=(await db.prepare(`UPDATE shifts SET note=?,updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND version=?`)
          .run(note||null,s.id,shiftId,Number(existing.version)));
        if(changed.changes!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict',current:(await serializeShift((await getShiftById(s.company_id,shiftId))))});}
        (await markPeriodPostPublishChange(existing.schedule_period_id,s.id));
        const afterShift=(await serializeShift((await getShiftById(s.company_id,shiftId))));
        (await writeAudit(s.company_id,s.id,'shift.note','shift',shiftId,(await serializeShift(existing)),afterShift));
        (await db.exec('COMMIT'));
        return json(res,200,{note:afterShift.note,version:afterShift.version,shift:afterShift});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{} throw e;}
    }
    const shiftDelete=path.match(/^\/api\/schedule\/shifts\/(\d+)$/);
    if (shiftDelete && req.method==='DELETE') {
      const s=(await requirePermission(req,res,'schedule:edit_all')); if(!s||!requireCsrf(req,res,s))return;
      const shiftId=Number(shiftDelete[1]), existing=(await getShiftById(s.company_id,shiftId)); if(!existing)return json(res,404,{error:'not_found'}); if(!canMutateExistingShift(s,existing))return json(res,403,{error:'forbidden'});
      if(existing.status==='cancelled')return json(res,200,{ok:true,idempotent:true,shift:(await serializeShift(existing))});
      if(existing.actual_end_at)return json(res,409,{error:'clocked_shift_cannot_be_removed',shift:(await serializeShift(existing))});
      const body=await readJson(req),reason=String(body.reason||'').trim().slice(0,500);
      if(body.expectedVersion!==undefined&&Number(body.expectedVersion)!==Number(existing.version))return json(res,409,{error:'version_conflict',current:(await serializeShift(existing))});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        (await db.prepare(`UPDATE shifts SET status='cancelled',updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(s.id,shiftId));
        const beforeShift=(await serializeShift(existing));
        (await markPeriodPostPublishChange(existing.schedule_period_id,s.id));
        const afterDeletedShift=(await serializeShift((await getShiftById(s.company_id,shiftId))));(await writeAudit(s.company_id,s.id,'shift.delete','shift',shiftId,beforeShift,{...afterDeletedShift,reason:reason||null,removedAt:new Date().toISOString(),removedBy:Number(s.id)}));(await notifyShiftChange(s.company_id,beforeShift,afterDeletedShift,s.id,'delete'));
        (await db.exec('COMMIT')); return json(res,200,{ok:true,idempotent:false,shift:afterDeletedShift});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }

    const shiftEnd=path.match(/^\/api\/schedule\/shifts\/(\d+)\/end$/);
    if (shiftEnd && req.method==='POST') {
      const s=(await requireAuth(req,res)); if(!s)return;
      if(!requireCsrf(req,res,s))return;
      const shiftId=Number(shiftEnd[1]), existing=(await getShiftById(s.company_id,shiftId));
      if(!existing)return json(res,404,{error:'not_found'});
      if(existing.status!=='scheduled')return json(res,409,{error:'shift_not_active'});
      const canEditAll=hasPermission(s,'schedule:edit_all')&&canMutateExistingShift(s,existing);
      const isSelf=existing.user_id!==null && Number(existing.user_id)===Number(s.id);
      if(!canEditAll && !isSelf)return json(res,403,{error:'forbidden'});
      if(!canEditAll && (existing.schedule_status!=='published' || existing.work_date!==(await businessToday(s.company_id)) || (await businessTimeMs(s.company_id,existing.work_date,existing.start_time))>Date.now()))return json(res,403,{error:'forbidden'});
      if(existing.actual_end_at)return json(res,200,{shift:(await serializeShift(existing)),idempotent:true});
      const now=new Date().toISOString();
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const recheck=(await getShiftById(s.company_id,shiftId));
        if(!recheck||recheck.status!=='scheduled'){(await db.exec('ROLLBACK'));return json(res,409,{error:'shift_not_active'});}
        if(recheck.actual_end_at){(await db.exec('ROLLBACK'));return json(res,200,{shift:(await serializeShift(recheck)),idempotent:true});}
        const beforeShift=(await serializeShift(recheck));
        (await db.prepare(`UPDATE shifts SET actual_end_at=?,actual_end_by=?,version=version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(now,s.id,s.id,shiftId));
        const afterShift=(await serializeShift((await getShiftById(s.company_id,shiftId))));
        (await writeAudit(s.company_id,s.id,'shift.end','shift',shiftId,beforeShift,afterShift));
        (await db.exec('COMMIT'));
        return json(res,200,{shift:afterShift,idempotent:false});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }

    if (req.method==='GET' && path==='/api/tours') {
      const s=(await requireAuth(req,res)); if(!s)return;
      if(!hasPermission(s,'schedule:view_all')&&!hasPermission(s,'schedule:view'))return json(res,403,{error:'forbidden'});
      const from=url.searchParams.get('from'),to=url.searchParams.get('to'),includeCancelled=url.searchParams.get('includeCancelled')==='1'&&hasPermission(s,'schedule:view_all'),includeArchived=url.searchParams.get('includeArchived')==='1'&&hasPermission(s,'schedule:view_all');
      if((from&&!validIsoDate(from))||(to&&!validIsoDate(to)))return json(res,400,{error:'invalid_date_range'});
      const where=['tr.company_id=?'];const args=[s.company_id];
      if(!includeArchived)where.push('tr.archived_at IS NULL');
      if(!hasPermission(s,'schedule:view_all'))where.push("sp.status='published'");
      if(!includeCancelled)where.push("tr.status<>'cancelled'");
      if(from){where.push('tr.tour_date>=?');args.push(from);}if(to){where.push('tr.tour_date<=?');args.push(to);}
      const rows=(await db.prepare(`SELECT tr.*,creator.display_name created_by_name,updater.display_name updated_by_name,
          sp.status schedule_status,sp.published_at schedule_published_at
        FROM tours tr LEFT JOIN users creator ON creator.id=tr.created_by LEFT JOIN users updater ON updater.id=tr.updated_by
        LEFT JOIN schedule_periods sp ON sp.id=tr.schedule_period_id
        WHERE ${where.join(' AND ')} ORDER BY tr.tour_date,tr.start_time,tr.id`).all(...args));
      return json(res,200,{tours:(await serializeTours(rows))});
    }
    if (req.method==='POST' && path==='/api/tours') {
      const s=(await requirePermission(req,res,'tours:assign')); if(!s||!requireCsrf(req,res,s))return;
      const b=await readJson(req);let tour,assignees;try{tour=(await normalizeTourBody(b,null,s.company_id));assignees=(await normalizeTourAssignees(s.company_id,b));}catch(e){return json(res,400,{error:String(e.message||'invalid_tour')});}
      const period=(await ensureSchedulePeriod(s.company_id,tour.tourDate));
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const r=(await db.prepare(`INSERT INTO tours(company_id,schedule_period_id,source,entry_source,title,tour_type,tour_type_config_id,tour_date,start_time,end_time,guest_count,meeting_point,status,note,created_by,updated_by)
          VALUES(?,?,'manual','offline',?,?,?,?,?,?,?,?,?,?,?,?)`).run(s.company_id,period.id,tour.title,tour.tourType,tour.tourTypeId,tour.tourDate,tour.startTime,tour.endTime,tour.guestCount,tour.meetingPoint||null,tour.status,tour.note||null,s.id,s.id));
        const id=Number(r.lastInsertRowid);(await replaceTourAssignments(id,s.company_id,s.id,assignees||[]));(await markPeriodPostPublishChange(period.id,s.id));
        const afterTour=(await serializeTour((await getTourById(s.company_id,id))));(await writeAudit(s.company_id,s.id,'tour.create','tour',id,null,afterTour));(await notifyTourChange(s.company_id,null,afterTour,s.id,'create'));(await db.exec('COMMIT'));
        return json(res,201,{tour:afterTour});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }
    const tourPatch=path.match(/^\/api\/tours\/(\d+)$/);
    if (tourPatch && req.method==='PATCH') {
      const s=(await requirePermission(req,res,'tours:assign')); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(tourPatch[1]),existing=(await getTourById(s.company_id,id));if(!existing)return json(res,404,{error:'not_found'});
      const beforeTour=(await serializeTour(existing));
      const b=await readJson(req),expectedVersion=Number(b.expectedVersion);if(!Number.isSafeInteger(expectedVersion)||expectedVersion<=0)return json(res,400,{error:'expected_version_required'});if(expectedVersion!==Number(existing.version))return json(res,409,{error:'version_conflict',current:beforeTour});
      let tour,assignees;try{tour=(await normalizeTourBody(b,existing,s.company_id));assignees=(await normalizeTourAssignees(s.company_id,b));}catch(e){return json(res,400,{error:String(e.message||'invalid_tour')});}
      const period=(await ensureSchedulePeriod(s.company_id,tour.tourDate));
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const updated=(await db.prepare(`UPDATE tours SET schedule_period_id=?,title=?,tour_type=?,tour_type_config_id=?,tour_date=?,start_time=?,end_time=?,guest_count=?,meeting_point=?,status=?,note=?,updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND version=?`)
          .run(period.id,tour.title,tour.tourType,tour.tourTypeId,tour.tourDate,tour.startTime,tour.endTime,tour.guestCount,tour.meetingPoint||null,tour.status,tour.note||null,s.id,id,s.company_id,expectedVersion));
        if(Number(updated.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict',current:(await serializeTour((await getTourById(s.company_id,id))))});}
        (await replaceTourAssignments(id,s.company_id,s.id,assignees));(await markPeriodPostPublishChange(existing.schedule_period_id,s.id));if(Number(existing.schedule_period_id)!==Number(period.id))(await markPeriodPostPublishChange(period.id,s.id));
        const afterTour=(await serializeTour((await getTourById(s.company_id,id))));(await writeAudit(s.company_id,s.id,'tour.update','tour',id,beforeTour,afterTour));(await notifyTourChange(s.company_id,beforeTour,afterTour,s.id,'update'));(await db.exec('COMMIT'));return json(res,200,{tour:afterTour});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }
    const tourArchive=path.match(/^\/api\/tours\/(\d+)\/archive$/);
    if(tourArchive&&req.method==='POST'){
      const s=(await requirePermission(req,res,'tours:assign'));if(!s||!requireCsrf(req,res,s))return;
      const id=Number(tourArchive[1]),existing=(await getTourById(s.company_id,id));if(!existing)return json(res,404,{error:'not_found'});
      if(existing.archived_at)return json(res,200,{tour:(await serializeTour(existing)),idempotent:true});
      const b=await readJson(req),expectedVersion=Number(b.expectedVersion);if(!Number.isSafeInteger(expectedVersion)||expectedVersion<=0)return json(res,400,{error:'expected_version_required'});const beforeTour=(await serializeTour(existing));if(expectedVersion!==Number(existing.version))return json(res,409,{error:'version_conflict',current:beforeTour});const updated=(await db.prepare('UPDATE tours SET archived_at=CURRENT_TIMESTAMP,archived_by=?,updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND archived_at IS NULL AND version=?').run(s.id,s.id,id,s.company_id,expectedVersion));if(Number(updated.changes)!==1)return json(res,409,{error:'version_conflict',current:(await serializeTour((await getTourById(s.company_id,id))))});
      const afterTour=(await serializeTour((await getTourById(s.company_id,id))));(await writeAudit(s.company_id,s.id,'tour.archive','tour',id,beforeTour,afterTour));return json(res,200,{tour:afterTour,idempotent:false});
    }
    if (tourPatch && req.method==='DELETE') {
      const s=(await requirePermission(req,res,'tours:assign')); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(tourPatch[1]),existing=(await getTourById(s.company_id,id));if(!existing)return json(res,404,{error:'not_found'});
      if(existing.status==='cancelled')return json(res,200,{tour:(await serializeTour(existing)),idempotent:true});
      const b=await readJson(req),expectedVersion=Number(b.expectedVersion);if(!Number.isSafeInteger(expectedVersion)||expectedVersion<=0)return json(res,400,{error:'expected_version_required'});const beforeTour=(await serializeTour(existing));if(expectedVersion!==Number(existing.version))return json(res,409,{error:'version_conflict',current:beforeTour});
      const updated=(await db.prepare(`UPDATE tours SET status='cancelled',updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status<>'cancelled' AND version=?`).run(s.id,id,s.company_id,expectedVersion));if(Number(updated.changes)!==1)return json(res,409,{error:'version_conflict',current:(await serializeTour((await getTourById(s.company_id,id))))});
      (await markPeriodPostPublishChange(existing.schedule_period_id,s.id));
      const afterTour=(await serializeTour((await getTourById(s.company_id,id))));(await writeAudit(s.company_id,s.id,'tour.cancel','tour',id,beforeTour,afterTour));(await notifyTourChange(s.company_id,beforeTour,afterTour,s.id,'cancel'));
      return json(res,200,{tour:afterTour,idempotent:false});
    }
    const tourAssign=path.match(/^\/api\/tours\/(\d+)\/assignments$/);
    if (tourAssign && req.method==='PUT') {
      const s=(await requirePermission(req,res,'tours:assign')); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(tourAssign[1]),existing=(await getTourById(s.company_id,id));if(!existing)return json(res,404,{error:'not_found'});
      const b=await readJson(req),expectedVersion=Number(b.expectedVersion);if(!Number.isSafeInteger(expectedVersion)||expectedVersion<=0)return json(res,400,{error:'expected_version_required'});let assignees;try{assignees=(await normalizeTourAssignees(s.company_id,b));}catch(e){return json(res,400,{error:String(e.message||'invalid_guide_names')});}
      const beforeTour=(await serializeTour(existing));
      if(expectedVersion!==Number(existing.version))return json(res,409,{error:'version_conflict',current:beforeTour});
      (await db.exec('BEGIN IMMEDIATE'));try{const updated=(await db.prepare(`UPDATE tours SET updated_by=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND version=?`).run(s.id,id,s.company_id,expectedVersion));if(Number(updated.changes)!==1){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict',current:(await serializeTour((await getTourById(s.company_id,id))))});}(await replaceTourAssignments(id,s.company_id,s.id,assignees||[]));(await markPeriodPostPublishChange(existing.schedule_period_id,s.id));const afterTour=(await serializeTour((await getTourById(s.company_id,id))));(await writeAudit(s.company_id,s.id,'tour.assignments','tour',id,beforeTour,afterTour));(await notifyTourChange(s.company_id,beforeTour,afterTour,s.id,'assignments'));(await db.exec('COMMIT'));return json(res,200,{tour:afterTour});}catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }
    const assignmentReport=path.match(/^\/api\/tour-assignments\/(\d+)\/report$/);
    if(assignmentReport&&(req.method==='GET'||req.method==='PUT')){
      const s=(await requireAuth(req,res));if(!s)return;const assignmentId=Number(assignmentReport[1]);
      if(req.method==='PUT'&&!requireCsrf(req,res,s))return;
const b=req.method==='PUT'?await readJson(req):null;
const respond=async()=>{const assignment=(await db.prepare(`SELECT ta.id,ta.user_id,t.company_id FROM tour_assignments ta JOIN tours t ON t.id=ta.tour_id WHERE ta.id=? AND t.company_id=?`).get(assignmentId,s.company_id));
      const own=assignment&&Number(assignment.user_id)===Number(s.id),managerView=hasPermission(s,'schedule:view_all');if(!assignment||(!own&&!managerView))return ({statusCode:404,body:{error:'not_found'}});
      const current=async ()=>(await db.prepare(`SELECT COALESCE(r.status,'not_started') status,r.opened_at openedAt,r.submitted_at submittedAt,r.updated_at updatedAt FROM tour_assignments ta LEFT JOIN tour_assignment_reports r ON r.tour_assignment_id=ta.id WHERE ta.id=?`).get(assignmentId));
      if(req.method==='GET'){const report=(await current()),configured=Boolean(String((await db.prepare("SELECT value FROM company_settings WHERE company_id=? AND key='tour_report_url' AND visibility='manager'").get(s.company_id))?.value||'').trim());return ({statusCode:200,body:{report:{assignmentId,status:report.status,openedAt:report.openedAt||null,submittedAt:report.submittedAt||null,updatedAt:report.updatedAt||null,externalReportConfigured:configured}}});}
      if(!own)return ({statusCode:403,body:{error:'forbidden'}});const status=String(b.status||'');if(!['not_started','opened','submitted'].includes(status))return ({statusCode:400,body:{error:'invalid_tour_report_status'}});
      const before=(await current()),reportBody=report=>({assignmentId,status:report.status,openedAt:report.openedAt||null,submittedAt:report.submittedAt||null,updatedAt:report.updatedAt||null}),statusRank={not_started:0,opened:1,submitted:2};if(status===before.status)return ({statusCode:200,body:{report:reportBody(before),idempotent:true}});if(statusRank[status]<statusRank[before.status])return ({statusCode:409,body:{error:'tour_report_status_regression',current:reportBody(before)}});
      const setting=String((await db.prepare("SELECT value FROM company_settings WHERE company_id=? AND key='tour_report_url' AND visibility='manager'").get(s.company_id))?.value||'').trim(),checked=validateTourReportUrl(setting);
      if((status==='opened'||status==='submitted')&&b.confirmedExternalOpen!==true)return ({statusCode:400,body:{error:'external_open_confirmation_required'}});if(status==='opened'&&!checked.valid)return ({statusCode:409,body:{error:'tour_report_not_configured'}});if(status==='submitted'&&setting&&!checked.valid)return ({statusCode:409,body:{error:'tour_report_not_configured'}});
      (await db.prepare(`INSERT INTO tour_assignment_reports(tour_assignment_id,company_id,status,opened_at,submitted_at,updated_by) VALUES(?,?,?,CASE WHEN ? IN ('opened','submitted') THEN CURRENT_TIMESTAMP END,CASE WHEN ?='submitted' THEN CURRENT_TIMESTAMP END,?) ON CONFLICT(tour_assignment_id) DO UPDATE SET status=excluded.status,opened_at=COALESCE(tour_assignment_reports.opened_at,CASE WHEN excluded.status IN ('opened','submitted') THEN CURRENT_TIMESTAMP END),submitted_at=COALESCE(tour_assignment_reports.submitted_at,CASE WHEN excluded.status='submitted' THEN CURRENT_TIMESTAMP END),updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`).run(assignmentId,s.company_id,status,status,status,s.id));
      const after=(await current());(await writeAudit(s.company_id,s.id,'tour_assignment_report.update','tour_assignment',assignmentId,{status:before.status},{status:after.status}));return ({statusCode:200,body:{report:{assignmentId,status:after.status,openedAt:after.openedAt||null,submittedAt:after.submittedAt||null,updatedAt:after.updatedAt||null},openUrl:status==='opened'?checked.value:undefined}});
    };
const response=req.method==='PUT'?await db.savepoint(respond):await respond();
return json(res,response.statusCode,response.body);
}

    if(req.method==='GET'&&path==='/api/my/tour-reports'){
       const s=(await requireAuth(req,res));if(!s)return;if(s.role!=='guide'&&s.role!=='training_guide'&&s.role!=='leader')return json(res,403,{error:'forbidden'});
       const rows=(await db.prepare(`SELECT t.*,sp.status schedule_status,sp.published_at schedule_published_at,ta.id assignment_id,COALESCE(r.status,'not_started') report_status,r.opened_at report_opened_at,r.submitted_at report_submitted_at,r.updated_at report_updated_at
         FROM tour_assignments ta JOIN tours t ON t.id=ta.tour_id LEFT JOIN schedule_periods sp ON sp.id=t.schedule_period_id LEFT JOIN tour_assignment_reports r ON r.tour_assignment_id=ta.id
         WHERE t.company_id=? AND ta.user_id=? AND t.status='completed' AND t.archived_at IS NULL AND (sp.status='published' OR sp.status IS NULL OR t.status='completed')
         ORDER BY CASE COALESCE(r.status,'not_started') WHEN 'not_started' THEN 0 WHEN 'opened' THEN 1 ELSE 2 END,t.tour_date DESC,t.start_time DESC,t.id DESC`).all(s.company_id,s.id));
       const tours=await serializeTours(rows);
       return json(res,200,{reports:rows.map((row,index)=>({assignmentId:Number(row.assignment_id),status:row.report_status,openedAt:row.report_opened_at||null,submittedAt:row.report_submitted_at||null,updatedAt:row.report_updated_at||null,tour:tours[index]}))});
     }

     if (req.method==='GET' && path==='/api/admin/guide-activity') {
      // Manager-only operational surface. Leaders hold activity:view_all but
      // must not read this roster; authorization is explicit by auth role.
      const s=(await requirePermission(req,res,'activity:view_all')); if(!s)return;
      if(s.role!=='manager')return json(res,403,{error:'forbidden'});
      return json(res,200,{today:tokyoDateString(),thresholds:GUIDE_ACTIVITY_THRESHOLDS,staff:(await guideActivityEntries(s.company_id))});
    }
    const guideActivityItem=path.match(/^\/api\/admin\/guide-activity\/(\d+)$/);
    if(guideActivityItem && req.method==='PATCH') {
      const s=(await requirePermission(req,res,'activity:manage_all')); if(!s)return;
      if(s.role!=='manager')return json(res,403,{error:'forbidden'});
      if(!requireCsrf(req,res,s))return;
      const staff=(await staffRecordById(s.company_id,Number(guideActivityItem[1])));
       if(staff&&!['guide','training_guide','leader'].includes(staff.role))return json(res,404,{error:'not_found'});
      if(!staff)return json(res,404,{error:'not_found'});
      const b=await readJson(req);
      const override=b.override===null||b.override===undefined||b.override===''?null:String(b.override);
      if(override!==null&&override!=='on_leave')return json(res,400,{error:'invalid_override'});
      const expected=Number(b.expectedVersion);
      if(!Number.isInteger(expected)||expected<0)return json(res,400,{error:'expected_version_required'});
      (await db.exec('BEGIN IMMEDIATE'));
      try {
        const existing=(await guideActivityOverrideRow(s.company_id,staff.staffId));
        const currentVersion=existing?Number(existing.version):0;
        if(expected!==currentVersion){(await db.exec('ROLLBACK'));return json(res,409,{error:'version_conflict'});}
        if(override===null){
          if(existing){
            (await db.prepare('DELETE FROM guide_activity_overrides WHERE id=? AND company_id=? AND version=?').run(existing.id,s.company_id,existing.version));
            (await writeAudit(s.company_id,s.id,'guide_activity_override.clear','staff_record',staff.staffId,{override:existing.override,version:currentVersion},null));
          }
        } else {
          const before=existing?{override:existing.override,version:currentVersion}:null;
          if(existing){
            (await db.prepare('UPDATE guide_activity_overrides SET override=?,version=version+1,set_by=?,set_at=CURRENT_TIMESTAMP,cleared_by=NULL,cleared_at=NULL WHERE id=? AND company_id=? AND version=?').run(override,s.id,existing.id,s.company_id,existing.version));
          } else {
            (await db.prepare('INSERT INTO guide_activity_overrides(company_id,staff_id,override,set_by) VALUES(?,?,?,?)').run(s.company_id,staff.staffId,override,s.id));
          }
          (await writeAudit(s.company_id,s.id,'guide_activity_override.set','staff_record',staff.staffId,before,{override,version:currentVersion+1}));
        }
        (await db.exec('COMMIT'));
      } catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
      const entry=(await guideActivityEntries(s.company_id)).find(row=>row.staffId===Number(staff.staffId));
      return json(res,200,{staff:entry||null});
    }
    if (req.method==='GET' && path==='/api/admin/staff-records') {
      const s=(await requirePermission(req,res,'accounts:manage')); if(!s)return;
      return json(res,200,{staff:(await staffSelectorRows(s.company_id,{activeOnly:false}))});
    }
    if (req.method==='POST' && path==='/api/admin/staff-records') {
      const s=(await requirePermission(req,res,'accounts:manage')); if(!s||!requireCsrf(req,res,s))return;
      const b=await readJson(req);
      const displayName=String(b.displayName||'').trim();
      const role=String(b.role||'');
      const levelCode=b.guideLevelCode===undefined||b.guideLevelCode===null?'':String(b.guideLevelCode);
      if(!displayName||displayName.length>120||!VALID_ROLES.has(role))return json(res,400,{error:'invalid_staff'});
      if(!OPERATIONAL_ROLES.has(role))return json(res,400,{error:'invalid_staff'});
      const comboErr=validateRoleLevelCombo(role,levelCode);
      if(comboErr)return json(res,400,comboErr);
      let levelId=null;
      if(levelCode){
        const level=(await db.prepare('SELECT id FROM guide_levels WHERE company_id=? AND code=? AND is_active=1').get(s.company_id,levelCode));
        if(!level)return json(res,400,{error:'invalid_guide_level'});
        levelId=Number(level.id);
      }
      const duplicate=(await db.prepare('SELECT id,user_id FROM staff_records WHERE company_id=? AND display_name=?').get(s.company_id,displayName));
      if(duplicate)return json(res,409,{error:'staff_name_conflict',staffId:Number(duplicate.id)});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const r=(await db.prepare(`INSERT INTO staff_records(company_id,display_name,role,guide_level_id,user_id,is_active)
          VALUES(?,?,?,?,NULL,1)`).run(s.company_id,displayName,role,levelId));
        const staffId=Number(r.lastInsertRowid);
        (await writeAudit(s.company_id,s.id,'staff.create','staff_record',staffId,null,{staffId,displayName,role,hasLogin:false}));
        (await db.exec('COMMIT'));
        return json(res,201,{staff:(await staffRecordById(s.company_id,staffId))});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{} throw e;}
    }
    const staffAccountLink=path.match(/^\/api\/admin\/staff-records\/(\d+)\/account$/);
    if (staffAccountLink && req.method==='POST') {
      const s=(await requirePermission(req,res,'accounts:manage')); if(!s||!requireCsrf(req,res,s))return;
      const staffId=Number(staffAccountLink[1]), staff=(await staffRecordById(s.company_id,staffId));
      if(!staff||!staff.isActive)return json(res,404,{error:'not_found'});
      if(staff.userId!==null)return json(res,409,{error:'staff_already_linked'});
      const b=await readJson(req), email=String(b.email||'').trim().toLowerCase(), role=String(b.role||''), password=String(b.password||'');
      const displayName=String(b.displayName||'').trim()||staff.displayName;
      if(!email.includes('@')||!displayName||!VALID_ROLES.has(role)||password.length<10)return json(res,400,{error:'invalid_user'});
      if(b.role!==undefined&&!OPERATIONAL_ROLES.has(role))return json(res,400,{error:'invalid_user'});
      if(!staffAuthRoleMatches(staff.role,role))return json(res,400,{error:'role_staff_mismatch'});
       const staffLevelCode=staff.guideLevelId?(await db.prepare('SELECT code FROM guide_levels WHERE id=?').get(staff.guideLevelId))?.code:null;
      const comboErr=validateRoleLevelCombo(role,staffLevelCode);
      if(comboErr)return json(res,400,comboErr);
      try{
        (await db.exec('BEGIN IMMEDIATE'));
        const r=(await db.prepare('INSERT INTO users(email,display_name,role,password_hash,company_id) VALUES(?,?,?,?,?)').run(email,displayName,role,hashPassword(password),s.company_id));
        const userId=Number(r.lastInsertRowid);
        (await db.prepare('INSERT INTO staff_profiles(user_id,company_id,guide_level_id) VALUES(?,?,?)').run(userId,s.company_id,staff.guideLevelId));
        const changed=(await db.prepare(`UPDATE staff_records SET display_name=?,role=?,guide_level_id=?,user_id=?,is_active=1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND user_id IS NULL`).run(displayName,role,staff.guideLevelId,userId,staffId,s.company_id));
        if(Number(changed.changes)!==1)throw new Error('staff_link_conflict');
        (await db.prepare(`INSERT INTO user_preferences(user_id,language) VALUES(?,?)`).run(userId,'ja'));
        if(staffLevelCode==='training') {
          (await db.prepare(`INSERT INTO training_progress(user_id,company_id,started_on) VALUES(?,?,date('now'))`).run(userId,s.company_id));
          for(const n of [1,2])(await db.prepare('INSERT INTO training_tests(user_id,test_number) VALUES(?,?)').run(userId,n));
        }
        const linked=(await db.prepare(`SELECT sr.id staffId,sr.display_name displayName,sr.role,sr.guide_level_id guideLevelId,gl.code guideLevelCode,sr.user_id userId,sr.is_active isActive,
            u.email FROM staff_records sr JOIN users u ON u.id=sr.user_id LEFT JOIN guide_levels gl ON gl.id=sr.guide_level_id WHERE sr.id=?`).get(staffId));
        (await writeAudit(s.company_id,s.id,'account.link','staff_record',staffId,null,linked));
        (await db.exec('COMMIT'));
        return json(res,201,{staff:linked,user:{id:userId,email,displayName,role,isActive:true}});
      }catch(e){try{(await db.exec('ROLLBACK'))}catch{};if(String(e).includes('UNIQUE'))return json(res,409,{error:'email_exists'});throw e;}
    }
    if (req.method==='GET' && path==='/api/admin/users') {
      const s=(await requirePermission(req,res,'accounts:manage')); if(!s)return;
      const rows=(await db.prepare(`SELECT u.id,u.email,u.display_name displayName,u.role,u.is_active isActive,u.created_at createdAt,u.updated_at updatedAt,
        gl.code guideLevelCode,gl.name_en guideLevelEn,gl.name_ja guideLevelJa,gl.visible_hourly_rate_yen guideLevelRate,gl.visible_hourly_rate_yen visibleHourlyRateYen
        FROM users u LEFT JOIN staff_profiles sp ON sp.user_id=u.id LEFT JOIN guide_levels gl ON gl.id=sp.guide_level_id
        WHERE u.company_id=? ORDER BY u.display_name`).all(s.company_id));
      return json(res,200,{users:(await mapAsync(rows, async x=>({...x,isActive:Boolean(x.isActive),photoUrl:(await profilePhotoReference(x.id,s.company_id))})))});
    }
    if (req.method==='POST' && path==='/api/admin/users') {
      const s=(await requirePermission(req,res,'accounts:manage')); if(!s||!requireCsrf(req,res,s))return;
      const b=await readJson(req), email=String(b.email||'').trim().toLowerCase(), displayName=String(b.displayName||'').trim(), role=String(b.role||''), password=String(b.password||''); const requestedStaffId=b.staffId===undefined||b.staffId===null||b.staffId===''?null:Number(b.staffId); if(requestedStaffId!==null&&(!Number.isSafeInteger(requestedStaffId)||requestedStaffId<1))return json(res,400,{error:'invalid_staff'}); const candidate=requestedStaffId===null?(await db.prepare('SELECT id,user_id FROM staff_records WHERE company_id=? AND display_name=?').get(s.company_id,displayName)):(await staffRecordById(s.company_id,requestedStaffId)); if(candidate&&candidate.user_id!==null&&candidate.userId!==null)return json(res,409,{error:'staff_already_linked'}); if(candidate&&!requestedStaffId)return json(res,409,{error:'staff_link_required',staffId:Number(candidate.id)});
      if(!email.includes('@')||!displayName||!VALID_ROLES.has(role)||password.length<10)return json(res,400,{error:'invalid_user'});
      if(b.role!==undefined&&!OPERATIONAL_ROLES.has(role))return json(res,400,{error:'invalid_user'});
      if(requestedStaffId!==null){
         if(!candidate||!candidate.isActive)return json(res,404,{error:'not_found'});
         if(!staffAuthRoleMatches(candidate.role,role))return json(res,400,{error:'role_staff_mismatch'});
       }
       const requestedLevelCode=b.guideLevelCode===undefined||b.guideLevelCode===null?(candidate?.guideLevelCode||''):String(b.guideLevelCode);
        const levelCode=requestedStaffId!==null?requestedLevelCode:(requestedLevelCode||(role==='guide'?'expert':null));
      const comboErr=validateRoleLevelCombo(role,levelCode);
      if(comboErr)return json(res,400,comboErr);
      const level=levelCode?(await db.prepare('SELECT id FROM guide_levels WHERE company_id=? AND code=?').get(s.company_id,levelCode)):null;
      try{
        (await db.exec('BEGIN IMMEDIATE'));
        const r=(await db.prepare('INSERT INTO users(email,display_name,role,password_hash,company_id) VALUES(?,?,?,?,?)').run(email,displayName,role,hashPassword(password),s.company_id));
        const id=Number(r.lastInsertRowid);
        (await db.prepare('INSERT INTO staff_profiles(user_id,company_id,guide_level_id) VALUES(?,?,?)').run(id,s.company_id,level?.id??null));
         if(requestedStaffId!==null){
           const changed=(await db.prepare(`UPDATE staff_records SET display_name=?,role=?,guide_level_id=?,user_id=?,is_active=1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND user_id IS NULL`).run(displayName,role,level?.id??null,id,requestedStaffId,s.company_id));
           if(Number(changed.changes)!==1)throw new Error('staff_link_conflict');
         }else{
           (await db.prepare(`INSERT INTO staff_records(company_id,display_name,role,guide_level_id,user_id,is_active) VALUES(?,?,?,?,?,1)`).run(s.company_id,displayName,role,level?.id??null,id));
         }
         (await db.prepare(`INSERT INTO user_preferences(user_id,language) VALUES(?,?)`).run(id,'ja'));
        if(levelCode==='training') {
          (await db.prepare(`INSERT INTO training_progress(user_id,company_id,started_on) VALUES(?,?,date('now'))`).run(id,s.company_id));
          for(const n of [1,2]) (await db.prepare('INSERT INTO training_tests(user_id,test_number) VALUES(?,?)').run(id,n));
        }
        const createdUser=(await db.prepare(`SELECT id,email,display_name displayName,role,is_active isActive,created_at createdAt FROM users WHERE id=?`).get(id));
        (await writeAudit(s.company_id,s.id,'account.create','user',id,null,{...createdUser,isActive:Boolean(createdUser.isActive)}));
        (await db.exec('COMMIT'));
        return json(res,201,{id});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{} if(String(e).includes('UNIQUE'))return json(res,409,{error:'email_exists'});throw e;}
    }
    const userPatch=path.match(/^\/api\/admin\/users\/(\d+)$/);
    if (userPatch && req.method==='PATCH') {
      const s=(await requireAuth(req,res)); if(!s||!requireCsrf(req,res,s))return;
      const id=Number(userPatch[1]), b=await readJson(req), target=(await db.prepare('SELECT * FROM users WHERE id=? AND company_id=?').get(id,s.company_id)); if(!target)return json(res,404,{error:'not_found'});
      if(!hasPermission(s,'accounts:manage')){
        // Leader-scoped password reset: password-only PATCH, guides only, sessions revoked, audited.
        if(!hasPermission(s,'accounts:reset_password'))return json(res,403,{error:'forbidden'});
        if(!['guide','training_guide'].includes(target.role))return json(res,403,{error:'forbidden'});
        const resetFields=Object.keys(b);
        if(resetFields.length!==1||resetFields[0]!=='password')return json(res,403,{error:'forbidden'});
        const resetPassword=String(b.password??'');
        if(resetPassword.length<10)return json(res,400,{error:'password_too_short'});
        (await db.exec('BEGIN IMMEDIATE'));
        try{
          (await db.prepare('UPDATE users SET password_hash=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?').run(hashPassword(resetPassword),id,s.company_id));
          (await db.prepare('DELETE FROM sessions WHERE user_id=?').run(id));
          (await writeAudit(s.company_id,s.id,'account.password_reset','user',id,null,{passwordChanged:true,targetRole:target.role}));
          (await db.exec('COMMIT'));
          return json(res,200,{ok:true,passwordChanged:true});
        }catch(error){try{(await db.exec('ROLLBACK'));}catch{}throw error;}
      }
      const displayName=b.displayName===undefined?target.display_name:String(b.displayName).trim();
      const role=b.role===undefined?target.role:String(b.role); const isActive=b.isActive===undefined?Boolean(target.is_active):Boolean(b.isActive);
      if(!displayName||!VALID_ROLES.has(role))return json(res,400,{error:'invalid_user'});
      if(b.role!==undefined&&!OPERATIONAL_ROLES.has(role))return json(res,400,{error:'invalid_user'});
      if(id===s.id && (!isActive || role!=='manager'))return json(res,400,{error:'cannot_remove_own_manager_access'});
      const existingStaff=(await staffRecordForUser(s.company_id,id));
      if(b.role!==undefined&&existingStaff&&!staffAuthRoleMatches(existingStaff.role,role))return json(res,400,{error:'role_staff_mismatch'});
       let patchLevelId=existingStaff?.guideLevelId??null;
      if(b.guideLevelCode!==undefined){
        const levelCode=b.guideLevelCode===null?'':String(b.guideLevelCode);
        const comboErr=validateRoleLevelCombo(role,levelCode);
        if(comboErr)return json(res,400,comboErr);
        const level=levelCode?(await db.prepare('SELECT id FROM guide_levels WHERE company_id=? AND code=? AND is_active=1').get(s.company_id,levelCode)):null;
        if(levelCode&&!level)return json(res,400,{error:'invalid_guide_level'});
        patchLevelId=level?.id??null;
      }else{
        const comboErr=validateRoleLevelCombo(role,patchLevelId?(await db.prepare('SELECT code FROM guide_levels WHERE id=?').get(patchLevelId))?.code:null);
        if(comboErr)return json(res,400,comboErr);
      }
      const beforeUser={id:Number(target.id),email:target.email,displayName:target.display_name,role:target.role,isActive:Boolean(target.is_active)};
      let ph=target.password_hash; if(b.password!==undefined){const p=String(b.password); if(p.length<10)return json(res,400,{error:'password_too_short'}); ph=hashPassword(p);}
      const conflictingStaff=(await db.prepare('SELECT id FROM staff_records WHERE company_id=? AND display_name=? AND id<>?').get(s.company_id,displayName,existingStaff?.staffId??0)); if(conflictingStaff)return json(res,409,{error:'staff_name_conflict'}); (await db.exec('BEGIN IMMEDIATE')); try { (await db.prepare('UPDATE users SET display_name=?,role=?,is_active=?,password_hash=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(displayName,role,isActive?1:0,ph,id));
       if(existingStaff) (await db.prepare(`UPDATE staff_records SET display_name=?,role=?,guide_level_id=?,is_active=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(displayName,role,patchLevelId,isActive?1:0,existingStaff.staffId));
       else (await db.prepare(`INSERT INTO staff_records(company_id,display_name,role,guide_level_id,user_id,is_active) VALUES(?,?,?,?,?,?)`).run(s.company_id,displayName,role,patchLevelId,id,isActive?1:0));
      if(!isActive || b.password!==undefined) (await db.prepare('DELETE FROM sessions WHERE user_id=?').run(id));
      const afterUser=(await db.prepare(`SELECT id,email,display_name displayName,role,is_active isActive FROM users WHERE id=?`).get(id));afterUser.isActive=Boolean(afterUser.isActive);
      if(b.password!==undefined)afterUser.passwordChanged=true;
      (await writeAudit(s.company_id,s.id,'account.update','user',id,beforeUser,afterUser)); (await db.exec('COMMIT'));
      return json(res,200,{ok:true}); }catch(error){try{(await db.exec('ROLLBACK'));}catch{};if(String(error).includes('UNIQUE'))return json(res,409,{error:'staff_name_conflict'});throw error;}
    }
    if (req.method==='GET' && path==='/api/admin/audit') {
      const s=(await requirePermission(req,res,'audit:view')); if(!s)return;
      const from=url.searchParams.get('from'),to=url.searchParams.get('to'),entityType=String(url.searchParams.get('entityType')||''),action=String(url.searchParams.get('action')||''),actorId=Number(url.searchParams.get('actorId')||0);
      const limit=Math.min(500,Math.max(1,Number(url.searchParams.get('limit')||200))),offset=Math.max(0,Number(url.searchParams.get('offset')||0));
      if((from&&!validIsoDate(from))||(to&&!validIsoDate(to)))return json(res,400,{error:'invalid_date_range'});
      const where=['al.company_id=?'],args=[s.company_id];
      if(from){where.push("date(al.created_at)>=date(?)");args.push(from);}if(to){where.push("date(al.created_at)<=date(?)");args.push(to);}
      if(entityType){where.push('al.entity_type=?');args.push(entityType);}if(action){where.push('al.action=?');args.push(action);}if(actorId){where.push('al.actor_user_id=?');args.push(actorId);}
      const total=Number((await db.prepare(`SELECT COUNT(*) count FROM audit_log al WHERE ${where.join(' AND ')}`).get(...args)).count);
      const rows=(await db.prepare(`SELECT al.id,al.action,al.entity_type entityType,al.entity_id entityId,al.before_json beforeJson,al.after_json afterJson,al.created_at createdAt,
          al.actor_user_id actorUserId,u.display_name actorName
        FROM audit_log al LEFT JOIN users u ON u.id=al.actor_user_id
        WHERE ${where.join(' AND ')} ORDER BY al.created_at DESC,al.id DESC LIMIT ? OFFSET ?`).all(...args,limit,offset));
      const entries=rows.map(r=>({id:Number(r.id),action:r.action,entityType:r.entityType,entityId:r.entityId===null?null:Number(r.entityId),actorUserId:r.actorUserId===null?null:Number(r.actorUserId),actorName:r.actorName||'System',createdAt:r.createdAt,before:parseAuditJson(r.beforeJson),after:parseAuditJson(r.afterJson)}));
      const actors=(await db.prepare(`SELECT DISTINCT u.id,u.display_name displayName FROM audit_log al JOIN users u ON u.id=al.actor_user_id WHERE al.company_id=? ORDER BY u.display_name`).all(s.company_id));
      const actions=(await db.prepare(`SELECT DISTINCT action FROM audit_log WHERE company_id=? ORDER BY action`).all(s.company_id)).map(x=>x.action);
      return json(res,200,{entries,total,limit,offset,actors,actions});
    }

    if (req.method==='GET' && path==='/api/admin/internal-values') {
      const s=(await requirePermission(req,res,'internal_values:view')); if(!s)return;
      const current=(await internalValueSnapshot(s.company_id));
      if(!current)return json(res,404,{error:'not_found'});
      return json(res,200,current);
    }
    if (req.method==='PATCH' && path==='/api/admin/internal-values') {
      const s=(await requirePermission(req,res,'internal_values:manage')); if(!s)return;
      if(!requireCsrf(req,res,s))return;
      const body=await readJson(req);
      const internalHourlyCostYen=body.internalHourlyCostYen;
      if(!Number.isInteger(internalHourlyCostYen)||internalHourlyCostYen<1||internalHourlyCostYen>100000){
        return json(res,400,{error:'invalid_internal_hourly_cost'});
      }
      const reason=typeof body.reason==='string'?body.reason.trim():'';
      if(!reason||reason.length>2000){
        return json(res,400,{error:'internal_value_reason_required'});
      }
      const expectedVersion=body.expectedVersion;
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const before=(await internalValueSnapshot(s.company_id));
        if(!before||!Number.isInteger(expectedVersion)||expectedVersion!==before.version){
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',current:before});
        }
        const changed=(await db.prepare(`UPDATE company_settings
          SET value=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1
          WHERE company_id=? AND key='internal_hourly_cost_yen' AND visibility='manager' AND version=?`)
          .run(String(internalHourlyCostYen),s.id,s.company_id,expectedVersion));
        if(changed.changes!==1){
          const current=(await internalValueSnapshot(s.company_id));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',current});
        }
        const after=(await internalValueSnapshot(s.company_id));
        (await writeAudit(
          s.company_id,
          s.id,
          'company_setting.update',
          'company_setting',
          s.company_id,
          {key:'internal_hourly_cost_yen',value:before.internalHourlyCostYen,visibility:before.visibility,version:before.version},
          {key:'internal_hourly_cost_yen',value:after.internalHourlyCostYen,visibility:after.visibility,version:after.version,reason}
        ));
        (await db.exec('COMMIT'));
        return json(res,200,after);
      }catch(error){
        try{(await db.exec('ROLLBACK'));}catch{}
        throw error;
      }
    }
    if (req.method==='GET' && path==='/api/admin/settings/tour-report') {
      const s=(await requirePermission(req,res,'internal_values:view')); if(!s)return;
      const current=(await tourReportSnapshot(s.company_id));
      if(!current)return json(res,404,{error:'not_found'});
      return json(res,200,current);
    }
    if (req.method==='PATCH' && path==='/api/admin/settings/tour-report') {
      const s=(await requirePermission(req,res,'internal_values:manage')); if(!s)return;
      if(!requireCsrf(req,res,s))return;
      const body=await readJson(req);
      if(typeof body.url!=='string')return json(res,400,{error:'invalid_tour_report_url'});
      const check=validateTourReportUrl(body.url);
      if(!check.valid)return json(res,400,{error:'invalid_tour_report_url'});
      const expectedVersion=body.expectedVersion;
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const before=(await tourReportSnapshot(s.company_id));
        if(!before||!Number.isInteger(expectedVersion)||expectedVersion!==before.version){
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',current:before});
        }
        const changed=(await db.prepare(`UPDATE company_settings
          SET value=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1
          WHERE company_id=? AND key='tour_report_url' AND visibility='manager' AND version=?`)
          .run(check.value,s.id,s.company_id,expectedVersion));
        if(changed.changes!==1){
          const current=(await tourReportSnapshot(s.company_id));
          (await db.exec('ROLLBACK'));
          return json(res,409,{error:'version_conflict',current});
        }
        const after=(await tourReportSnapshot(s.company_id));
        (await writeAudit(
          s.company_id,
          s.id,
          'company_setting.update',
          'company_setting',
          s.company_id,
          {key:'tour_report_url',value:before.url,configured:before.configured,version:before.version},
          {key:'tour_report_url',value:after.url,configured:after.configured,version:after.version}
        ));
        (await db.exec('COMMIT'));
        return json(res,200,after);
      }catch(error){
        try{(await db.exec('ROLLBACK'));}catch{}
        throw error;
      }
    }
    // --- Tour type configuration (manager-only) ---
    if (req.method==='GET' && path==='/api/admin/tour-types') {
      const s=(await requirePermission(req,res,'tour_types:manage'));if(!s)return;
      const rows=(await db.prepare(`SELECT id,key,name_en,name_ja,display_color,sort_order,is_active,created_at,updated_at
        FROM tour_type_configs WHERE company_id=? ORDER BY sort_order,key`).all(s.company_id));
      return json(res,200,{tourTypes:rows.map(r=>({id:Number(r.id),key:r.key,nameEn:r.name_en,nameJa:r.name_ja,
        displayColor:r.display_color,sortOrder:Number(r.sort_order),isActive:Boolean(Number(r.is_active)),createdAt:r.created_at,updatedAt:r.updated_at}))});
    }
    if ((req.method==='PUT'||req.method==='PATCH') && path==='/api/admin/tour-types') {
      const s=(await requirePermission(req,res,'tour_types:manage'));if(!s)return;if(!requireCsrf(req,res,s))return;
      const body=await readJson(req);
      const types=body.tourTypes;
      if(!Array.isArray(types)||types.length>50)return json(res,400,{error:'invalid_tour_types'});
      for(const t of types){
        if(typeof t.key!=='string'||!t.key||t.key.length>40)return json(res,400,{error:'invalid_tour_type_key'});
        if(typeof t.nameEn!=='string'||!t.nameEn.trim()||t.nameEn.length>80)return json(res,400,{error:'invalid_tour_type_name'});
        if(typeof t.nameJa!=='string'||!t.nameJa.trim()||t.nameJa.length>80)return json(res,400,{error:'invalid_tour_type_name'});
        if(t.displayColor!==undefined&&!/^#[0-9a-fA-F]{6}$/.test(String(t.displayColor)))return json(res,400,{error:'invalid_tour_type_color'});
      }
      const keys=new Set();
       for(const t of types){if(keys.has(t.key))return json(res,400,{error:'duplicate_tour_type_key'});keys.add(t.key);}
       const activeKeys=new Set(types.filter(t=>t.isActive!==false).map(t=>t.key));
      if(activeKeys.size===0)return json(res,400,{error:'must_have_active_type'});
      const suppliedIds=types.filter(t=>t.id!==undefined&&t.id!==null).map(t=>Number(t.id));
      if(suppliedIds.some(id=>!Number.isSafeInteger(id)))return json(res,400,{error:'invalid_tour_type_id'});
      if(suppliedIds.length){
        const owned=new Set((await db.prepare(`SELECT id FROM tour_type_configs WHERE company_id=?`).all(s.company_id)).map(r=>Number(r.id)));
        if(suppliedIds.some(id=>!owned.has(id)))return json(res,404,{error:'not_found'});
      }
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const before=(await db.prepare(`SELECT id,key,name_en,name_ja,display_color,sort_order,is_active
          FROM tour_type_configs WHERE company_id=? ORDER BY sort_order,key`).all(s.company_id));
        const existingById=new Map(before.map(row=>[Number(row.id),row]));
        const seenIds=new Set();
        let order=0;
        for(const t of types){
          const id=Number(t.id);
          if(Number.isSafeInteger(id)&&existingById.has(id)){
            if(seenIds.has(id)||existingById.get(id).key!==t.key)throw new Error('invalid_tour_type_id');
            seenIds.add(id);
            (await db.prepare(`UPDATE tour_type_configs SET name_en=?,name_ja=?,display_color=?,sort_order=?,is_active=?,updated_at=CURRENT_TIMESTAMP
              WHERE id=? AND company_id=?`).run(t.nameEn.trim(),t.nameJa.trim(),t.displayColor||'#64748b',order,t.isActive!==false?1:0,id,s.company_id));
          }else{
            (await db.prepare(`INSERT INTO tour_type_configs(company_id,key,name_en,name_ja,display_color,sort_order,is_active)
              VALUES(?,?,?,?,?,?,?)`).run(s.company_id,t.key,t.nameEn.trim(),t.nameJa.trim(),t.displayColor||'#64748b',order,t.isActive!==false?1:0));
          }
          order+=10;
        }
        for(const row of before)if(!seenIds.has(Number(row.id)))(await db.prepare(`UPDATE tour_type_configs SET is_active=0,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`).run(row.id,s.company_id));
        const after=(await db.prepare(`SELECT id,key,name_en,name_ja,display_color,sort_order,is_active
          FROM tour_type_configs WHERE company_id=? ORDER BY sort_order,key`).all(s.company_id));
        (await writeAudit(s.company_id,s.id,'tour_type_configs.update','company_setting',s.company_id,
          {types:before},{types:after}));
        (await db.exec('COMMIT'));
        return json(res,200,{tourTypes:after.map(r=>({id:Number(r.id),key:r.key,nameEn:r.name_en,nameJa:r.name_ja,displayColor:r.display_color,
          sortOrder:Number(r.sort_order),isActive:Boolean(Number(r.is_active))}))});
      }catch(error){
        try{(await db.exec('ROLLBACK'));}catch{}
        throw error;
      }
    }
    // --- Public tour types for schedule views ---
    if (req.method==='GET' && path==='/api/tour-types') {
      const s=(await requireAuth(req,res));if(!s)return;
      const rows=(await db.prepare(`SELECT id,key,name_en,name_ja,display_color FROM tour_type_configs
        WHERE company_id=? AND is_active=1 ORDER BY sort_order,key`).all(s.company_id));
      return json(res,200,{tourTypes:rows.map(r=>({id:Number(r.id),key:r.key,nameEn:r.name_en,nameJa:r.name_ja,displayColor:r.display_color}))});
    }
    // --- Part 25: manager-only LINE administration ---
    if (req.method==='GET' && path==='/api/admin/line/status') {
      const s=(await requirePermission(req,res,'accounts:manage'));if(!s)return;
      const links=(await db.prepare(`SELECT l.*,u.display_name,u.role FROM line_recipient_links l JOIN users u ON u.id=l.user_id WHERE l.company_id=? ORDER BY l.id`).all(s.company_id));
      return json(res,200,{line:linePublicConfig(LINE_CONFIG),
        totals:{linked:Number(links.filter(l=>Number(l.is_active)).length),
          deliveriesSent:Number((await db.prepare("SELECT COUNT(*) c FROM line_deliveries WHERE company_id=? AND status='sent'").get(s.company_id)).c),
          deliveriesFailed:Number((await db.prepare("SELECT COUNT(*) c FROM line_deliveries WHERE company_id=? AND status='failed'").get(s.company_id)).c)},
        recipients:links.map(l=>({userId:Number(l.user_id),displayName:l.display_name,role:l.role,
          lineUserIdMasked:maskLineUserId(l.line_user_id),isActive:Boolean(Number(l.is_active)),linkedAt:l.linked_at,unlinkedAt:l.unlinked_at||null,
          preferences:{notifyAssignments:Boolean(Number(l.notify_assignments)),notifyNotices:Boolean(Number(l.notify_notices)),notifyRequestWindow:Boolean(Number(l.notify_request_window))}}))});
    }
    const lineAdminUnlink=path.match(/^\/api\/admin\/line\/users\/(\d+)\/link$/);
    if (lineAdminUnlink && req.method==='DELETE') {
      const s=(await requirePermission(req,res,'accounts:manage'));if(!s||!requireCsrf(req,res,s))return;
      const userId=Number(lineAdminUnlink[1]);
      const link=(await db.prepare('SELECT * FROM line_recipient_links WHERE company_id=? AND user_id=?').get(s.company_id,userId));
      if(!link||!Number(link.is_active))return json(res,404,{error:'not_linked'});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        (await db.prepare('UPDATE line_recipient_links SET is_active=0,unlinked_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(link.id));
        (await writeAudit(s.company_id,s.id,'line.admin.unlink','line_recipient_link',Number(link.user_id),{lineUserId:maskLineUserId(link.line_user_id)},null));
        (await db.exec('COMMIT'));
        return json(res,200,{ok:true});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }

    if (req.method==='GET' && path==='/api/admin/bokun/status') {
      const s=(await requirePermission(req,res,'database:view')); if(!s)return;
      return json(res,200,(await bokunStatusPayload(s.company_id)));
    }
    if (path.startsWith('/api/admin/bokun/') && !BOKUN_CONFIG.enabled && path!=='/api/admin/bokun/status') {
      const s=(await requirePermission(req,res,'database:view')); if(!s)return;
      return json(res,409,{error:'bokun_disabled'});
    }
    if (req.method==='GET' && path==='/api/admin/bokun/bookings') {
      const s=(await requirePermission(req,res,'database:view')); if(!s)return;
      const statusFilter=String(url.searchParams.get('status')||'');
      const limit=Math.min(500,Math.max(1,Number(url.searchParams.get('limit')||200)));
      if(statusFilter&&!['synced','error'].includes(statusFilter))return json(res,400,{error:'invalid_status_filter'});
      const where=['company_id=?'];const args=[s.company_id];
      if(statusFilter){where.push('sync_status=?');args.push(statusFilter);}
      const rows=(await db.prepare(`SELECT * FROM bokun_bookings WHERE ${where.join(' AND ')} ORDER BY last_seen_at DESC,id DESC LIMIT ?`).all(...args,limit));
      return json(res,200,{bookings:rows.map(serializeBokunBookingRow)});
    }
    if (req.method==='GET' && path==='/api/admin/bokun/mappings') {
      const s=(await requirePermission(req,res,'database:view')); if(!s)return;
      const rows=(await db.prepare('SELECT * FROM bokun_product_map WHERE company_id=? ORDER BY bokun_product_id').all(s.company_id));
      return json(res,200,{mappings:rows.map(serializeBokunMapping)});
    }
    const bokunMappingPut=path.match(/^\/api\/admin\/bokun\/mappings\/([A-Za-z0-9_.:-]{1,64})$/);
    if (bokunMappingPut && req.method==='PUT') {
      const s=(await requirePermission(req,res,'database:view')); if(!s||!requireCsrf(req,res,s))return;
      const productId=decodeURIComponent(bokunMappingPut[1]);
      if(!isValidBokunProductId(productId))return json(res,400,{error:'invalid_bokun_mapping'});
      const b=await readJson(req);
      let normalized;try{normalized=normalizeBokunMappingBody(b);}catch{return json(res,400,{error:'invalid_bokun_mapping'});}
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        const before=(await getBokunMapping(s.company_id,productId));
        (await db.prepare(`INSERT INTO bokun_product_map(company_id,bokun_product_id,tour_type,title_template,meeting_point,is_active)
          VALUES(?,?,?,?,?,?)
          ON CONFLICT(company_id,bokun_product_id) DO UPDATE SET
            tour_type=excluded.tour_type,title_template=excluded.title_template,
            meeting_point=excluded.meeting_point,is_active=excluded.is_active,updated_at=CURRENT_TIMESTAMP`)
          .run(s.company_id,productId,normalized.tourType,normalized.titleTemplate,normalized.meetingPoint,normalized.isActive?1:0));
        const after=(await getBokunMapping(s.company_id,productId));
        (await writeAudit(s.company_id,s.id,'bokun.mapping.update','bokun_mapping',Number(after.id),serializeBokunMapping(before),serializeBokunMapping(after)));
        (await db.exec('COMMIT'));
        return json(res,200,{mapping:serializeBokunMapping(after)});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}throw e;}
    }
    if (req.method==='POST' && path==='/api/admin/bokun/sync') {
      const s=(await requirePermission(req,res,'database:view')); if(!s||!requireCsrf(req,res,s))return;
      if(!BOKUN_CONFIG.enabled)return json(res,409,{error:'bokun_disabled'});
      if(!BOKUN_CONFIG.configured)return json(res,409,{error:'bokun_not_configured'});
      await readJson(req).catch(()=>({}));
      const startedRun=(await db.prepare(`INSERT INTO bokun_sync_runs(company_id,transport,trigger_kind,result) VALUES(?,?,'manual','failed')`).run(s.company_id,BOKUN_TRANSPORT.name));
      const runId=Number(startedRun.lastInsertRowid);
      let events;
      try {
        events=await BOKUN_TRANSPORT.fetchEvents();
      } catch(e) {
        (await db.prepare(`UPDATE bokun_sync_runs SET result='failed',detail='api_failure',finished_at=CURRENT_TIMESTAMP WHERE id=?`).run(runId));
        (await writeAudit(s.company_id,s.id,'bokun.sync.failed','bokun_sync_run',runId,null,{detail:'api_failure',transport:BOKUN_TRANSPORT.name}));
        (await notifyAllManagers(s.company_id,s.id,'bokun_sync','Bokun sync failed',`Sync run ${runId} could not reach Bokun. No bookings were changed.`,'Bokun同期に失敗しました',`同期実行 ${runId} はBokunに接続できませんでした。予約は変更されていません。`,'bokun_sync_run',runId,`bokun-sync:${runId}`,'high'));
        return json(res,502,{error:'bokun_api_failure',run:serializeBokunRun((await db.prepare('SELECT * FROM bokun_sync_runs WHERE id=?').get(runId)))});
      }
      const summary=(await applyBokunEvents({
        db,companyId:s.company_id,events,
        mappingFor:async productId=>(await getBokunMapping(s.company_id,String(productId))),
        ensurePeriod:async date=>(await ensureSchedulePeriod(s.company_id,date)),
        onTourWrite:async periodId=>(await markPeriodPostPublishChange(periodId,s.id))
      }));
      const result=summary.errors>0?'partial':'success';
      (await db.prepare(`UPDATE bokun_sync_runs SET result=?,received=?,created_count=?,updated_count=?,cancelled_count=?,duplicate_count=?,error_count=?,detail=NULL,finished_at=CURRENT_TIMESTAMP WHERE id=?`)
        .run(result,summary.received,summary.created,summary.updated,summary.cancelled,summary.duplicates,summary.errors,runId));
      (await writeAudit(s.company_id,s.id,'bokun.sync.run','bokun_sync_run',runId,null,{
        transport:BOKUN_TRANSPORT.name,result,received:summary.received,created:summary.created,
        updated:summary.updated,cancelled:summary.cancelled,duplicates:summary.duplicates,errors:summary.errors
      }));
      if(summary.errors>0){
        (await notifyAllManagers(s.company_id,s.id,'bokun_sync','Bokun sync needs attention',
          `Sync run ${runId}: ${summary.created} created, ${summary.updated} updated, ${summary.cancelled} cancelled, ${summary.duplicates} unchanged, ${summary.errors} unresolved.`,
          'Bokun同期に要対応',
          `同期実行 ${runId}: 作成 ${summary.created}、更新 ${summary.updated}、キャンセル ${summary.cancelled}、変更なし ${summary.duplicates}、未解決 ${summary.errors}。`,
          'bokun_sync_run',runId,`bokun-sync:${runId}`,'high'));
      }
      return json(res,200,{run:serializeBokunRun((await db.prepare('SELECT * FROM bokun_sync_runs WHERE id=?').get(runId))),outcomes:summary.outcomes});
    }

    if (req.method==='GET' && path==='/api/admin/database-status') {
      const s=(await requirePermission(req,res,'database:view')); if(!s)return;
      return json(res,200,(await databaseStatus(s.company_id)));
    }

    // --- Safe delete: staff record (unlinked only) ---
    const staffDelete=path.match(/^\/api\/admin\/staff-records\/(\d+)$/);
    if (staffDelete && req.method==='DELETE') {
      const s=(await requirePermission(req,res,'accounts:manage')); if(!s||!requireCsrf(req,res,s))return;
      const staffId=Number(staffDelete[1]),staff=(await staffRecordById(s.company_id,staffId));
      if(!staff)return json(res,404,{error:'not_found'});
      if(staff.userId!==null)return json(res,409,{error:'staff_has_account',hint:'deactivate_the_linked_account_instead'});
      const refs=[];
      for(const t of ['shifts','tour_assignments','tasks','shift_requests','training_progress','training_tests','transportation_claims','guide_activity_logs','review_records']){
        const count=Number((await db.prepare(`SELECT COUNT(*) c FROM ${t} WHERE staff_id=?`).get(staffId)).c);
        if(count>0)refs.push({table:t,count});
      }
      const cycleCount=Number((await db.prepare('SELECT COUNT(*) c FROM review_cycles WHERE guide_staff_id=?').get(staffId)).c);
      if(cycleCount>0)refs.push({table:'review_cycles',count:cycleCount});
      const workCount=Number((await db.prepare('SELECT COUNT(*) c FROM work_items WHERE assignee_staff_id=?').get(staffId)).c);
      if(workCount>0)refs.push({table:'work_items',count:workCount});
       const auditCount=Number((await db.prepare("SELECT COUNT(*) c FROM audit_log WHERE company_id=? AND entity_type='staff_record' AND entity_id=? AND action<>'staff.create'").get(s.company_id,staffId)).c);
       if(auditCount>0)refs.push({table:'audit_log',column:'entity_id',count:auditCount});
      if(refs.length>0)return json(res,409,{error:'staff_has_references',references:refs});
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        (await writeAudit(s.company_id,s.id,'staff.hard_delete','staff_record',staffId,{staffId,displayName:staff.displayName,role:staff.role},null));
        (await db.prepare('DELETE FROM staff_records WHERE id=? AND company_id=?').run(staffId,s.company_id));
        (await db.exec('COMMIT'));
        return json(res,200,{ok:true,action:'hard_deleted'});
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{};throw e;}
    }

    // --- Safe delete: user account (hard-delete if no RESTRICT refs, deactivate otherwise) ---
    const userDelete=path.match(/^\/api\/admin\/users\/(\d+)$/);
    if (userDelete && req.method==='DELETE') {
      const s=(await requirePermission(req,res,'accounts:manage')); if(!s||!requireCsrf(req,res,s))return;
      const response=await db.savepoint(async()=>{const id=Number(userDelete[1]),target=(await db.prepare('SELECT * FROM users WHERE id=? AND company_id=?').get(id,s.company_id));
      if(!target)return ({statusCode:404,body:{error:'not_found'}});
      if(id===s.id)return ({statusCode:400,body:{error:'cannot_remove_own_manager_access'}});
      const refs=[];
      const linkedStaff=await staffRecordForUser(s.company_id,id);
      if(linkedStaff){
        for(const [table,column] of [['shifts','staff_id'],['tour_assignments','staff_id'],['tasks','staff_id'],['shift_requests','staff_id'],['training_progress','staff_id'],['training_tests','staff_id'],['training_hour_adjustments','staff_id'],['transportation_claims','staff_id'],['guide_activity_logs','staff_id'],['guide_activity_overrides','staff_id'],['guide_level_history','staff_id'],['review_records','staff_id'],['review_cycles','guide_staff_id'],['review_contributions','guide_staff_id'],['work_items','assignee_staff_id']]){
          const count=Number((await db.prepare('SELECT COUNT(*) c FROM '+table+' WHERE '+column+'=?').get(linkedStaff.staffId)).c);
          if(count>0)refs.push({table,column,count});
        }
      }
      for(const [t,column] of [['shifts','user_id'],['tour_assignments','user_id'],['tasks','user_id'],['shift_requests','user_id'],['guide_activity_logs','user_id'],['transportation_claims','user_id'],['training_progress','user_id'],['training_tests','user_id'],['notifications','user_id'],['notice_recipients','user_id'],['line_recipient_links','user_id'],['line_deliveries','user_id'],['files','owner_user_id'],['work_items','assignee_user_id'],['notices','created_by'],['audit_log','actor_user_id']]){
        const count=Number((await db.prepare(`SELECT COUNT(*) c FROM ${t} WHERE ${column}=?`).get(id)).c);
        if(count>0)refs.push({table:t,column,count});
      }
      const reviewCyclesGuide=Number((await db.prepare('SELECT COUNT(*) c FROM review_cycles WHERE guide_id=?').get(id)).c);
      if(reviewCyclesGuide>0)refs.push({table:'review_cycles',column:'guide_id',count:reviewCyclesGuide});
      const reviewCyclesManager=Number((await db.prepare('SELECT COUNT(*) c FROM review_cycles WHERE manager_id=?').get(id)).c);
      if(reviewCyclesManager>0)refs.push({table:'review_cycles',column:'manager_id',count:reviewCyclesManager});
      const reviewContribGuide=Number((await db.prepare('SELECT COUNT(*) c FROM review_contributions WHERE guide_id=?').get(id)).c);
      if(reviewContribGuide>0)refs.push({table:'review_contributions',column:'guide_id',count:reviewContribGuide});
      const reviewEvalManager=Number((await db.prepare('SELECT COUNT(*) c FROM review_evaluations WHERE manager_id=?').get(id)).c);
      if(reviewEvalManager>0)refs.push({table:'review_evaluations',column:'manager_id',count:reviewEvalManager});
      const materialsCreated=Number((await db.prepare('SELECT COUNT(*) c FROM guide_materials WHERE created_by=?').get(id)).c);
      if(materialsCreated>0)refs.push({table:'guide_materials',column:'created_by',count:materialsCreated});
      const materialsUpdated=Number((await db.prepare('SELECT COUNT(*) c FROM guide_materials WHERE updated_by=?').get(id)).c);
      if(materialsUpdated>0)refs.push({table:'guide_materials',column:'updated_by',count:materialsUpdated});
      const beforeUser={id,target_id:id,email:target.email,displayName:target.display_name,role:target.role,isActive:Boolean(target.is_active)};
      if(refs.length>0){
        (void 0);
        try{
          (await db.prepare('UPDATE users SET is_active=0,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(id));
          (await db.prepare('DELETE FROM sessions WHERE user_id=?').run(id));
          const existingStaff=(await staffRecordForUser(s.company_id,id));
          if(existingStaff)(await db.prepare('UPDATE staff_records SET is_active=0,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(existingStaff.staffId));
          (await writeAudit(s.company_id,s.id,'account.deactivate_with_refs','user',id,beforeUser,{reason:'has_references',references:refs,isActive:false}));
          (void 0);
          return ({statusCode:200,body:{ok:true,action:'deactivated',references:refs}});
        }catch(e){try{(void 0);}catch{};throw e;}
      }
      (void 0);
      try{
        (await db.prepare('DELETE FROM sessions WHERE user_id=?').run(id));
        (await db.prepare('DELETE FROM staff_profiles WHERE user_id=?').run(id));
        (await db.prepare('DELETE FROM user_preferences WHERE user_id=?').run(id));
        (await db.prepare('DELETE FROM staff_records WHERE user_id=? AND company_id=?').run(id,s.company_id));
        (await db.prepare('DELETE FROM users WHERE id=? AND company_id=?').run(id,s.company_id));
        (await writeAudit(s.company_id,s.id,'account.hard_delete','user',id,beforeUser,null));
        (void 0);
        return ({statusCode:200,body:{ok:true,action:'hard_deleted'}});
      }catch(e){try{(void 0);}catch{};throw e;}
    });
return json(res,response.statusCode,response.body);
}

    if(path==='/api/admin/staff-rates'&&req.method==='GET'){
      const s=(await requireAuth(req,res));if(!s)return;
      if(s.role!=='manager')return json(res,403,{error:'forbidden'});
      const asOf=url.searchParams.get('asOf')||tokyoDateString();
      if(!/^\d{4}-\d{2}-\d{2}$/.test(asOf)||Number.isNaN(Date.parse(`${asOf}T00:00:00Z`)))return json(res,400,{error:'invalid_date'});
      return json(res,200,(await staffRatesSnapshot(s.company_id,asOf)));
    }
    if(path==='/api/admin/staff-rates'&&req.method==='PATCH'){
      const s=(await requireAuth(req,res));if(!s||!requireCsrf(req,res,s))return;
      if(s.role!=='manager')return json(res,403,{error:'forbidden'});
      const b=await readJson(req),config=(await db.prepare('SELECT version FROM staff_rate_configs WHERE company_id=?').get(s.company_id));
      const expectedVersion=Number(b.expectedVersion);
      if(!Number.isInteger(expectedVersion)||expectedVersion!==Number(config?.version||1))return json(res,409,{error:'version_conflict',current:(await staffRatesSnapshot(s.company_id))});
      const effectiveFrom=String(b.effectiveFrom||tokyoDateString());
      if(!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)||Number.isNaN(Date.parse(`${effectiveFrom}T00:00:00Z`)))return json(res,400,{error:'invalid_effective_from'});
      if(effectiveFrom<tokyoDateString())return json(res,400,{error:'historical_backdating_not_allowed'});
      const allowedCodes=['training','trained','expert','leader'],input=b.rates&&typeof b.rates==='object'?b.rates:{};
      if(Object.keys(input).length===0||Object.keys(input).some(code=>!allowedCodes.includes(code)))return json(res,400,{error:'invalid_rates'});
      const changes=[];
      for(const code of allowedCodes){
        if(input[code]===undefined)continue;
        const raw=typeof input[code]==='object'?input[code]?.hourlyRateYen:input[code];
        const rate=Number(raw);
        if(!Number.isInteger(rate)||rate<0||rate>100000)return json(res,400,{error:'invalid_rate',code});
        changes.push({code,rate});
      }
      const before=(await staffRatesSnapshot(s.company_id,effectiveFrom));
      (await db.exec('BEGIN IMMEDIATE'));
      try{
        for(const change of changes){
          (await db.prepare(`INSERT INTO staff_rate_history(company_id,rate_code,hourly_rate_yen,effective_from,changed_by)
            VALUES(?,?,?,?,?) ON CONFLICT(company_id,rate_code,effective_from) DO UPDATE SET
            hourly_rate_yen=excluded.hourly_rate_yen,changed_by=excluded.changed_by,created_at=CURRENT_TIMESTAMP`)
            .run(s.company_id,change.code,change.rate,effectiveFrom,s.id));
        }
        const updated=(await db.prepare('UPDATE staff_rate_configs SET version=version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND version=?').run(s.id,s.company_id,expectedVersion));
        if(updated.changes!==1)throw new Error('staff_rate_version_conflict');
        const after=(await staffRatesSnapshot(s.company_id,effectiveFrom));
        (await writeAudit(s.company_id,s.id,'staff_rates.update','staff_rate_config',s.company_id,before,after));
        (await db.exec('COMMIT'));
        return json(res,200,after);
      }catch(e){try{(await db.exec('ROLLBACK'));}catch{}if(e.message==='staff_rate_version_conflict')return json(res,409,{error:'version_conflict',current:(await staffRatesSnapshot(s.company_id))});throw e;}
    }

    if(req.method==='GET'&&path==='/api/payroll'){
      const s=(await requirePermission(req,res,'schedule:view_all'));if(!s)return;
      if(s.role!=='manager')return json(res,403,{error:'forbidden'});
      const month=url.searchParams.get('month')||'';
      if(!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month))return json(res,400,{error:'invalid_month'});
      const [y,m]=month.split('-').map(Number);
      const lastDay=new Date(Date.UTC(y,m,0)).getUTCDate();
      const monthStart=`${month}-01`, monthEnd=`${month}-${String(lastDay).padStart(2,'0')}`;
      const shiftRows=(await db.prepare(`SELECT sh.*,COALESCE(u.display_name,srst.display_name) display_name,
          COALESCE(u.role,srst.role) role
        FROM shifts sh
        LEFT JOIN users u ON u.id=sh.user_id
        LEFT JOIN staff_records srst ON srst.id=sh.staff_id
        WHERE sh.company_id=? AND sh.work_date>=? AND sh.work_date<=? AND sh.status<>'cancelled'
        ORDER BY sh.work_date,sh.start_time,display_name`).all(s.company_id,monthStart,monthEnd));
      const userMap=new Map();
      for(const row of shiftRows){
        const userId=row.user_id?Number(row.user_id):null;
        if(!userId)continue;
        const lvl=(await guideLevelForDate(s.company_id,userId,row.work_date));
        let paidMinutes;
        if(row.actual_end_at){
          const endDate=new Date(row.actual_end_at);
          const startMs=(await businessTimeMs(s.company_id,row.work_date,row.start_time));
          paidMinutes=Math.max(0,(endDate.getTime()-startMs)/60000);
        }else{
          const [sh,sm]=String(row.start_time||'0:0').split(':').map(Number);
          const [eh,em]=String(row.end_time||'0:0').split(':').map(Number);
          paidMinutes=Math.max(0,(eh*60+em)-(sh*60+sm));
        }
        const paidHours=paidMinutes/60;
        const levelCode=row.role==='leader'?'leader':(lvl?.code||'');
        const effectiveRate=levelCode?(await staffRateForDate(s.company_id,levelCode,row.work_date)):null;
        const rate=Number(effectiveRate?.hourly_rate_yen??lvl?.visible_hourly_rate_yen??0);
        if(!userMap.has(userId)){
          userMap.set(userId,{userId,displayName:row.display_name,levelCode,rate,hours:0,basePay:0,transport:0,shiftCount:0});
        }
        const entry=userMap.get(userId);
        entry.hours+=paidHours;
        entry.basePay+=paidHours*rate;
        entry.shiftCount+=1;
        if(levelCode&&(levelCode!==entry.levelCode||rate!==entry.rate)){entry.levelCode=levelCode;entry.rate=rate;}
      }
      const transportRows=(await db.prepare(`SELECT user_id,SUM(amount_yen) total_yen
        FROM transportation_claims
        WHERE company_id=? AND claim_date>=? AND claim_date<=? AND status='approved'
        GROUP BY user_id`).all(s.company_id,monthStart,monthEnd));
      const transportMap=new Map(transportRows.map(r=>[Number(r.user_id),Number(r.total_yen)]));
      const guides=[];
      let totalHours=0,totalBase=0,totalTransport=0,pendingReview=0;
      for(const entry of userMap.values()){
        const transport=transportMap.get(entry.userId)||0;
        const base=Math.round(entry.basePay);
        totalHours+=entry.hours;
        totalBase+=base;
        totalTransport+=transport;
        guides.push({
          id:entry.userId,name:entry.displayName,
          level:entry.levelCode==='training'?'training':entry.levelCode==='trained'?'trainingCompleted':'regular',
          levelCode:entry.levelCode,rate:entry.rate,
          hours:Number(entry.hours.toFixed(2)),basePay:base,tours:entry.shiftCount,transport,
          shiftCount:entry.shiftCount
        });
      }
      const pendingRow=(await db.prepare(`SELECT COUNT(*) cnt FROM transportation_claims
        WHERE company_id=? AND claim_date>=? AND claim_date<=? AND status IN ('submitted','correction_requested')
      `).get(s.company_id,monthStart,monthEnd));
      pendingReview=pendingRow?.cnt||0;
      guides.sort((a,b)=>a.name.localeCompare(b.name));
      return json(res,200,{month,guides,pendingReview,
        totals:{hours:Number(totalHours.toFixed(2)),basePay:totalBase,transport:totalTransport,estimatedTotal:totalBase+totalTransport}
      });
    }

    return json(res,404,{error:'not_found'});
  } catch (e) {
    if(e?.kind==='storage'){return json(res,503,{error:'file_service_unavailable'});}
    if(e?.code==='password_busy'){res.setHeader('Retry-After','1');return json(res,503,{error:'temporarily_busy'});}
    const category=errorCategory(e);
    const context={route,method:req.method,...res.operationalUser,category};
    if(category==='validation_error')operationalLog('warn','security_validation_failed',context);
    else if(route.startsWith('/api/shift-requests')&&req.method!=='GET')operationalLog('error','shift_request_persistence_failed',context);
    else if(/(?:material|receipt|photo|logo|evidence)/.test(route))operationalLog('error','file_operation_failed',context);
    else operationalLog('error','unexpected_server_error',context);
    if (e?.message === 'too_large') return json(res,413,{error:'payload_too_large'});
     return json(res,500,{error:'server_error'});
  }
}).catch(error=>{
  operationalLog('error','request_scope_failed',{category:errorCategory(error)});
  if(!res.writableEnded){if(!res.headersSent)json(res,503,{error:'temporarily_busy'});else res.destroy();}
}));

server.on('error',error=>{
  operationalLog('error','server_error',{category:errorCategory(error)});
  if(!shuttingDown)process.exit(1);
});

await privateStorage.assertPrivateBucket();
let sessionMaintenance;
server.listen(PORT,process.env.GUIDEPAY_BIND_HOST||'127.0.0.1',async ()=>{
  sessionMaintenance=startSessionMaintenance(db,{onError:()=>operationalLog('error','session_cleanup_failed',{category:'database_error'})});
  const status=(await databaseStatus(DEFAULT_COMPANY_ID));
  operationalLog('info','migration_result',{category:'complete',schemaVersion:status.schemaVersion,integrity:status.integrity});
  operationalLog('info','server_started',{category:'http',schemaVersion:status.schemaVersion,integrity:status.integrity});
});

let shuttingDown=false;
function gracefulShutdown(signal){
  if(shuttingDown)return;
  shuttingDown=true;
  operationalLog('info','server_shutdown_started',{category:'signal',signal});
   server.close(async error=>{
    if(error)operationalLog('error','server_shutdown_failed',{category:errorCategory(error),signal});
    try{await sessionMaintenance?.stop();(await db.close());}catch(error){operationalLog('error','database_close_failed',{category:errorCategory(error),signal});}
    operationalLog('info','server_stopped',{category:'graceful',signal});
    process.exit(error?1:0);
  });
  try { server.closeIdleConnections?.(); } catch {}
  setTimeout(()=>{operationalLog('error','server_shutdown_failed',{category:'timeout',signal});server.closeAllConnections?.();process.exit(1);},10000).unref();
}
process.on('SIGTERM',()=>gracefulShutdown('SIGTERM'));
process.on('SIGINT',()=>gracefulShutdown('SIGINT'));
