import { database, functions, serverSource } from './helpers.mjs';

export function fixture() {
  const state = database();
  state.sqlite.exec(`
    CREATE TABLE shifts(id INTEGER PRIMARY KEY,company_id INTEGER);
    CREATE TABLE tasks(id INTEGER PRIMARY KEY,company_id INTEGER,shift_id INTEGER,task_date TEXT,start_time TEXT,end_time TEXT,task_type TEXT,title TEXT,note TEXT,status TEXT,version INTEGER);
    CREATE TABLE tours(id INTEGER PRIMARY KEY,company_id INTEGER);
    CREATE TABLE users(id INTEGER PRIMARY KEY,company_id INTEGER,display_name TEXT,role TEXT);
    CREATE TABLE tour_assignments(id INTEGER PRIMARY KEY,tour_id INTEGER,user_id INTEGER,assigned_by INTEGER,assigned_at TEXT,updated_at TEXT);
    CREATE TABLE tour_assignment_reports(tour_assignment_id INTEGER,status TEXT,opened_at TEXT,submitted_at TEXT);
    CREATE TABLE staff_profiles(user_id INTEGER,company_id INTEGER,photo_file_id INTEGER);
    CREATE TABLE files(id INTEGER PRIMARY KEY,company_id INTEGER,purpose TEXT);
    CREATE TABLE tour_type_configs(id INTEGER PRIMARY KEY,company_id INTEGER,key TEXT,display_color TEXT);
    INSERT INTO users VALUES(1,1,'Zoe','guide'),(2,1,'Amy','training_guide'),(3,1,'Manager','manager'),(4,2,'Other','guide');
    INSERT INTO staff_profiles VALUES(1,1,10),(2,1,11);
    INSERT INTO files VALUES(10,1,'profile_photo'),(11,2,'profile_photo');
    INSERT INTO tour_type_configs VALUES(1,1,'custom','#abcdef'),(2,1,'food','#123456'),(3,1,'blank',NULL),(4,2,'food','#ffffff');
    INSERT INTO tour_assignments VALUES(1,1,1,3,'2026-10-01','2026-10-02'),(2,1,2,3,'2026-10-01','2026-10-03'),(3,1,4,3,'2026-10-01','2026-10-04');
    INSERT INTO tour_assignment_reports VALUES(2,'submitted','opened','submitted');
  `);
  const rows = Array.from({ length: 12 }, (_, index) => ({
    id: index + 1, company_id: 1, staff_id: index ? null : 9, user_id: 1, display_name: 'Zoe', role: 'guide',
    work_date: '2026-10-19', start_time: '09:00', end_time: '17:00', location_mode: 'store', note: null, status: 'scheduled', version: 2,
    schedule_period_id: 8, schedule_status: 'published', schedule_published_at: '2026-10-01', created_at: '2026-09-01', updated_at: '2026-10-02',
    actual_end_at: null, actual_end_by: null,
    source: 'manual', entry_source: 'offline', title: 'Tour', tour_type: 'food', tour_type_config_id: index % 3 === 0 ? 1 : index % 3 === 1 ? null : 3,
    tour_date: '2026-10-19', guest_count: 2, meeting_point: 'Station', created_by_name: 'Manager', updated_by_name: 'Manager', archived_at: null,
  }));
  for (const row of rows) {
    state.sqlite.prepare('INSERT INTO shifts VALUES(?,?)').run(row.id, 1);
    state.sqlite.prepare('INSERT INTO tours VALUES(?,?)').run(row.id, 1);
    state.sqlite.prepare("INSERT INTO tasks VALUES(?,1,?,'2026-10-19','10:00','11:00','office','Task',NULL,'scheduled',1)").run(row.id, row.id);
  }
  state.sqlite.exec("INSERT INTO tasks VALUES(99,1,1,'2026-10-19','08:00','09:00','office','Cancelled',NULL,'cancelled',1)");
  const context = functions(serverSource, { db: state.db, PROFILE_PHOTO_PURPOSE: 'profile_photo' });
  return { ...state, context, rows };
}

