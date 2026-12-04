const initializedDbs = new WeakSet<object>();

async function hasColumn(db: D1Database, table: string, column: string): Promise<boolean> {
  const info = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return info.results.some((col) => col.name === column);
}

export async function ensureSchema(db: D1Database): Promise<void> {
  if (!db || initializedDbs.has(db)) return;

  const check = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='custom_drill_groups'")
    .first();
  if (check) {
    initializedDbs.add(db);
    return;
  }

  const statements: string[] = [
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT CHECK(role IN ('admin', 'user')) NOT NULL DEFAULT 'user',
      name TEXT NOT NULL,
      grade TEXT NOT NULL,
      level INTEGER NOT NULL DEFAULT 1,
      exp INTEGER NOT NULL DEFAULT 0,
      streak INTEGER NOT NULL DEFAULT 0,
      last_study_date TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS system_settings (
      id TEXT PRIMARY KEY,
      endpoint TEXT NOT NULL,
      api_key TEXT NOT NULL,
      model TEXT NOT NULL,
      duplicate_prevention_mode TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS daily_records (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      date TEXT NOT NULL,
      study_minutes INTEGER NOT NULL DEFAULT 0,
      total_questions INTEGER NOT NULL DEFAULT 0,
      correct_answers INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS chat_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      topic TEXT NOT NULL,
      chat_history TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS custom_drill_sets (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      subject TEXT NOT NULL,
      topic TEXT NOT NULL,
      questions TEXT NOT NULL,
      is_public INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
  ];

  for (const sql of statements) {
    await db.prepare(sql).run();
  }

  if (!(await hasColumn(db, 'users', 'status'))) {
    await db.prepare("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled'))").run();
  }
  if (!(await hasColumn(db, 'users', 'profile'))) {
    await db.prepare("ALTER TABLE users ADD COLUMN profile TEXT NOT NULL DEFAULT '{}'").run();
  }

  const platformStatements: string[] = [
    `CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS group_members (
      group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY(group_id,user_id)
    )`,
    `CREATE TABLE IF NOT EXISTS courses (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', audience TEXT NOT NULL DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS tests (
      id TEXT PRIMARY KEY, course_id TEXT REFERENCES courses(id), title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('draft','published','closed')),
      mode TEXT NOT NULL CHECK(mode IN ('exam','practice')), pass_percent INTEGER NOT NULL,
      questions TEXT NOT NULL, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS assignments (
      id TEXT PRIMARY KEY, test_id TEXT NOT NULL REFERENCES tests(id), user_id TEXT NOT NULL REFERENCES users(id),
      snapshot TEXT NOT NULL, due_at TEXT, max_attempts INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL,
      UNIQUE(test_id,user_id)
    )`,
    `CREATE TABLE IF NOT EXISTS attempts (
      id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL REFERENCES assignments(id),
      status TEXT NOT NULL CHECK(status IN ('in_progress','submitted')),
      answers TEXT NOT NULL DEFAULT '{}', score INTEGER, total INTEGER NOT NULL,
      passed INTEGER, started_at TEXT NOT NULL, submitted_at TEXT
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS one_open_attempt ON attempts(assignment_id) WHERE status='in_progress'`,
    `CREATE INDEX IF NOT EXISTS assignments_user ON assignments(user_id)`,
    `CREATE INDEX IF NOT EXISTS attempts_assignment ON attempts(assignment_id)`,
    `CREATE TRIGGER IF NOT EXISTS keep_last_admin BEFORE UPDATE OF role,status ON users
      WHEN OLD.role='admin' AND OLD.status='active' AND (NEW.role!='admin' OR NEW.status!='active')
      AND (SELECT COUNT(*) FROM users WHERE role='admin' AND status='active') <= 1
      BEGIN SELECT RAISE(ABORT, 'LAST_ADMIN'); END`,
  ];

  for (const sql of platformStatements) {
    await db.prepare(sql).run();
  }

  if (!(await hasColumn(db, 'tests', 'time_limit_minutes'))) {
    await db.prepare("ALTER TABLE tests ADD COLUMN time_limit_minutes INTEGER NOT NULL DEFAULT 0 CHECK(time_limit_minutes BETWEEN 0 AND 480)").run();
  }

  const drillStatements: string[] = [
    `CREATE TABLE IF NOT EXISTS drill_units (
      id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id),
      subject TEXT NOT NULL, name TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0,
      UNIQUE(course_id,subject,name)
    )`,
    `CREATE TABLE IF NOT EXISTS learning_drills (
      id TEXT PRIMARY KEY, unit_id TEXT NOT NULL REFERENCES drill_units(id), title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','archived')),
      target_count INTEGER NOT NULL DEFAULT 5, questions TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS learning_drills_unit ON learning_drills(unit_id,status)`,
    `CREATE TABLE IF NOT EXISTS drill_assignments (
      id TEXT PRIMARY KEY, drill_id TEXT NOT NULL REFERENCES learning_drills(id),
      user_id TEXT NOT NULL REFERENCES users(id), snapshot TEXT NOT NULL,
      target_date TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL,
      UNIQUE(drill_id,user_id)
    )`,
    `CREATE INDEX IF NOT EXISTS drill_assignments_user ON drill_assignments(user_id,active)`,
    `CREATE TABLE IF NOT EXISTS drill_sessions (
      id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL REFERENCES drill_assignments(id),
      snapshot TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'all' CHECK(mode IN ('all','mistakes')),
      completed INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS one_open_drill_session ON drill_sessions(assignment_id) WHERE completed=0`,
    `CREATE TABLE IF NOT EXISTS drill_answers (
      session_id TEXT NOT NULL REFERENCES drill_sessions(id), question_id TEXT NOT NULL,
      choice INTEGER NOT NULL, correct INTEGER NOT NULL, study_seconds INTEGER NOT NULL,
      answered_at TEXT NOT NULL, PRIMARY KEY(session_id,question_id)
    )`,
    `CREATE INDEX IF NOT EXISTS drill_sessions_assignment ON drill_sessions(assignment_id)`,
    `CREATE VIEW IF NOT EXISTS study_daily_totals AS
      SELECT user_id || ':' || date AS id,user_id,date,ROUND(SUM(study_minutes),1) AS study_minutes,
      SUM(total_questions) AS total_questions,SUM(correct_answers) AS correct_answers FROM (
        SELECT user_id,date,study_minutes,total_questions,correct_answers FROM daily_records
        UNION ALL
        SELECT da.user_id,substr(a.answered_at,1,10),a.study_seconds/60.0,1,a.correct
        FROM drill_answers a JOIN drill_sessions s ON s.id=a.session_id JOIN drill_assignments da ON da.id=s.assignment_id
      ) GROUP BY user_id,date`,
    `INSERT OR IGNORE INTO courses(id,name,description,audience)
      SELECT 'legacy-drills','既存のドリル','旧問題集から引き継いだ教材',''
      WHERE EXISTS(SELECT 1 FROM custom_drill_sets)`,
    `INSERT OR IGNORE INTO drill_units(id,course_id,subject,name,sort_order)
      SELECT lower(hex(randomblob(16))),'legacy-drills',subject,topic,0 FROM custom_drill_sets GROUP BY subject,topic`,
    `INSERT OR IGNORE INTO learning_drills(id,unit_id,title,status,target_count,questions,created_at)
      SELECT 'legacy-'||d.id,u.id,d.title,'draft',MAX(1,json_array_length(d.questions)),
      COALESCE((SELECT json_group_array(json_object(
        'id','q-'||q.key,'text',COALESCE(json_extract(q.value,'$.questionText'),''),
        'choices',json(COALESCE(json_extract(q.value,'$.choices'),'[]')),
        'answer',COALESCE((SELECT CAST(c.key AS INTEGER) FROM json_each(json_extract(q.value,'$.choices')) c WHERE c.value=json_extract(q.value,'$.correctAnswer') LIMIT 1),-1),
        'points',1,'category',d.topic,'explanation',COALESCE(json_extract(q.value,'$.explanation'),''),
        'hint1',COALESCE(json_extract(q.value,'$.hint1'),''),'hint2',COALESCE(json_extract(q.value,'$.hint2'),'')
      )) FROM json_each(d.questions) q),'[]'),d.created_at
      FROM custom_drill_sets d JOIN drill_units u ON u.course_id='legacy-drills' AND u.subject=d.subject AND u.name=d.topic
      WHERE json_valid(d.questions)`,
    `CREATE TABLE IF NOT EXISTS ai_policy (id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL DEFAULT 'shared' CHECK(mode IN ('shared','personal','hybrid','disabled')), daily_limit INTEGER NOT NULL DEFAULT 30, concurrency_limit INTEGER NOT NULL DEFAULT 2, max_output_tokens INTEGER NOT NULL DEFAULT 8000)`,
    `INSERT OR IGNORE INTO ai_policy(id) VALUES(1)`,
    `CREATE TABLE IF NOT EXISTS personal_ai (user_id TEXT PRIMARY KEY REFERENCES users(id), source TEXT NOT NULL DEFAULT 'shared' CHECK(source IN ('shared','personal')), endpoint TEXT NOT NULL DEFAULT 'https://api.openai.com/v1', model TEXT NOT NULL DEFAULT '', encrypted_key TEXT NOT NULL DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS ai_requests (id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),source TEXT NOT NULL,day TEXT NOT NULL,started_at TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',tokens INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX IF NOT EXISTS ai_requests_limits ON ai_requests(user_id,source,day,status,started_at)`,
    `CREATE TABLE IF NOT EXISTS learning_skills(id TEXT PRIMARY KEY,subject TEXT NOT NULL,name TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',example TEXT NOT NULL DEFAULT '',foundation INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS skill_prerequisites(skill_id TEXT NOT NULL REFERENCES learning_skills(id),prerequisite_id TEXT NOT NULL REFERENCES learning_skills(id),PRIMARY KEY(skill_id,prerequisite_id),CHECK(skill_id!=prerequisite_id))`,
  ];

  for (const sql of drillStatements) {
    await db.prepare(sql).run();
  }

  if (!(await hasColumn(db, 'drill_units', 'skill_id'))) {
    await db.prepare("ALTER TABLE drill_units ADD COLUMN skill_id TEXT REFERENCES learning_skills(id)").run();
  }

  const adaptiveStatements: string[] = [
    `CREATE TABLE IF NOT EXISTS drill_support(session_id TEXT NOT NULL REFERENCES drill_sessions(id),question_id TEXT NOT NULL,hint_level INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(session_id,question_id))`,
    `CREATE TABLE IF NOT EXISTS learning_returns(user_id TEXT NOT NULL REFERENCES users(id),session_id TEXT NOT NULL REFERENCES drill_sessions(id),return_session_id TEXT NOT NULL REFERENCES drill_sessions(id),PRIMARY KEY(user_id,session_id))`,
    `INSERT OR IGNORE INTO courses VALUES('foundation-math','基礎から学ぶ数学','数の意味から一次方程式まで、基礎へ戻るための教材','基礎を確認したい学習者')`,
    `INSERT OR IGNORE INTO learning_skills VALUES('foundation-count','数学','数とたし算','数を合わせる意味を確認します。','りんごが2個あり、3個もらうと、2+3=5個です。','1')`,
    `INSERT OR IGNORE INTO drill_units(id,course_id,subject,name,sort_order,skill_id) VALUES('unit-foundation-count','foundation-math','数学','数とたし算','0','foundation-count')`,
    `INSERT OR IGNORE INTO learning_drills(id,unit_id,title,status,target_count,questions,created_at) VALUES('foundation-count','unit-foundation-count','数とたし算・基礎確認','published','5','[{"id":"q-0","text":"2 + 1 はいくつですか？","choices":["3","4","2","6"],"answer":0,"points":1,"category":"数とたし算","explanation":"2個と1個を合わせると3個です。","hint1":"数を合わせる意味を確認します。","hint2":"りんごが2個あり、3個もらうと、2+3=5個です。","skillIds":["foundation-count"]},{"id":"q-1","text":"3 + 2 はいくつですか？","choices":["6","4","8","5"],"answer":3,"points":1,"category":"数とたし算","explanation":"3個と2個を合わせると5個です。","hint1":"数を合わせる意味を確認します。","hint2":"りんごが2個あり、3個もらうと、2+3=5個です。","skillIds":["foundation-count"]},{"id":"q-2","text":"4 + 3 はいくつですか？","choices":["6","10","7","8"],"answer":2,"points":1,"category":"数とたし算","explanation":"4個と3個を合わせると7個です。","hint1":"数を合わせる意味を確認します。","hint2":"りんごが2個あり、3個もらうと、2+3=5個です。","skillIds":["foundation-count"]},{"id":"q-3","text":"5 + 4 はいくつですか？","choices":["12","9","10","8"],"answer":1,"points":1,"category":"数とたし算","explanation":"5個と4個を合わせると9個です。","hint1":"数を合わせる意味を確認します。","hint2":"りんごが2個あり、3個もらうと、2+3=5個です。","skillIds":["foundation-count"]},{"id":"q-4","text":"6 + 5 はいくつですか？","choices":["11","12","10","14"],"answer":0,"points":1,"category":"数とたし算","explanation":"6個と5個を合わせると11個です。","hint1":"数を合わせる意味を確認します。","hint2":"りんごが2個あり、3個もらうと、2+3=5個です。","skillIds":["foundation-count"]}]','2026-09-13T00:00:00.000Z')`,
    `INSERT OR IGNORE INTO learning_skills VALUES('foundation-subtract','数学','ひき算','残りや違いを求めます。','5個から2個取ると、5−2=3個です。','1')`,
    `INSERT OR IGNORE INTO skill_prerequisites VALUES('foundation-subtract','foundation-count')`,
    `INSERT OR IGNORE INTO drill_units(id,course_id,subject,name,sort_order,skill_id) VALUES('unit-foundation-subtract','foundation-math','数学','ひき算','1','foundation-subtract')`,
    `INSERT OR IGNORE INTO learning_drills(id,unit_id,title,status,target_count,questions,created_at) VALUES('foundation-subtract','unit-foundation-subtract','ひき算・基礎確認','published','5','[{"id":"q-0","text":"5 − 1 はいくつですか？","choices":["4","5","3","7"],"answer":0,"points":1,"category":"ひき算","explanation":"5個から1個取ると4個残ります。","hint1":"残りや違いを求めます。","hint2":"5個から2個取ると、5−2=3個です。","skillIds":["foundation-subtract"]},{"id":"q-1","text":"6 − 2 はいくつですか？","choices":["5","3","7","4"],"answer":3,"points":1,"category":"ひき算","explanation":"6個から2個取ると4個残ります。","hint1":"残りや違いを求めます。","hint2":"5個から2個取ると、5−2=3個です。","skillIds":["foundation-subtract"]},{"id":"q-2","text":"7 − 3 はいくつですか？","choices":["3","7","4","5"],"answer":2,"points":1,"category":"ひき算","explanation":"7個から3個取ると4個残ります。","hint1":"残りや違いを求めます。","hint2":"5個から2個取ると、5−2=3個です。","skillIds":["foundation-subtract"]},{"id":"q-3","text":"8 − 4 はいくつですか？","choices":["7","4","5","3"],"answer":1,"points":1,"category":"ひき算","explanation":"8個から4個取ると4個残ります。","hint1":"残りや違いを求めます。","hint2":"5個から2個取ると、5−2=3個です。","skillIds":["foundation-subtract"]},{"id":"q-4","text":"9 − 5 はいくつですか？","choices":["4","5","3","7"],"answer":0,"points":1,"category":"ひき算","explanation":"9個から5個取ると4個残ります。","hint1":"残りや違いを求めます。","hint2":"5個から2個取ると、5−2=3個です。","skillIds":["foundation-subtract"]}]','2026-09-13T00:00:00.000Z')`,
    `INSERT OR IGNORE INTO learning_skills VALUES('foundation-negative','数学','負の数と数直線','0より小さい数を数直線で考えます。','0から左へ3進むと−3。−3より右にある−1の方が大きい数です。','1')`,
    `INSERT OR IGNORE INTO skill_prerequisites VALUES('foundation-negative','foundation-subtract')`,
    `INSERT OR IGNORE INTO drill_units(id,course_id,subject,name,sort_order,skill_id) VALUES('unit-foundation-negative','foundation-math','数学','負の数と数直線','2','foundation-negative')`,
    `INSERT OR IGNORE INTO learning_drills(id,unit_id,title,status,target_count,questions,created_at) VALUES('foundation-negative','unit-foundation-negative','負の数と数直線・基礎確認','published','5','[{"id":"q-0","text":"0から数直線を左へ2進んだ数はいくつですか？","choices":["-2","-1","-3","1"],"answer":0,"points":1,"category":"負の数と数直線","explanation":"左は負の方向なので、答えは-2です。","hint1":"0より小さい数を数直線で考えます。","hint2":"0から左へ3進むと−3。−3より右にある−1の方が大きい数です。","skillIds":["foundation-negative"]},{"id":"q-1","text":"0から数直線を左へ3進んだ数はいくつですか？","choices":["-2","-4","0","-3"],"answer":3,"points":1,"category":"負の数と数直線","explanation":"左は負の方向なので、答えは-3です。","hint1":"0より小さい数を数直線で考えます。","hint2":"0から左へ3進むと−3。−3より右にある−1の方が大きい数です。","skillIds":["foundation-negative"]},{"id":"q-2","text":"0から数直線を左へ4進んだ数はいくつですか？","choices":["-5","-1","-4","-3"],"answer":2,"points":1,"category":"負の数と数直線","explanation":"左は負の方向なので、答えは-4です。","hint1":"0より小さい数を数直線で考えます。","hint2":"0から左へ3進むと−3。−3より右にある−1の方が大きい数です。","skillIds":["foundation-negative"]},{"id":"q-3","text":"0から数直線を左へ5進んだ数はいくつですか？","choices":["-2","-5","-4","-6"],"answer":1,"points":1,"category":"負の数と数直線","explanation":"左は負の方向なので、答えは-5です。","hint1":"0より小さい数を数直線で考えます。","hint2":"0から左へ3進むと−3。−3より右にある−1の方が大きい数です。","skillIds":["foundation-negative"]},{"id":"q-4","text":"0から数直線を左へ6進んだ数はいくつですか？","choices":["-6","-5","-7","-3"],"answer":0,"points":1,"category":"負の数と数直線","explanation":"左は負の方向なので、答えは-6です。","hint1":"0より小さい数を数直線で考えます。","hint2":"0から左へ3進むと−3。−3より右にある−1の方が大きい数です。","skillIds":["foundation-negative"]}]','2026-09-13T00:00:00.000Z')`,
    `INSERT OR IGNORE INTO learning_skills VALUES('foundation-signed','数学','正負の数の加減','正と負の数を足したり引いたりします。','−2+5は、−2から右へ5進むので3。−2−(−5)も−2+5=3です。','1')`,
    `INSERT OR IGNORE INTO skill_prerequisites VALUES('foundation-signed','foundation-negative')`,
    `INSERT OR IGNORE INTO drill_units(id,course_id,subject,name,sort_order,skill_id) VALUES('unit-foundation-signed','foundation-math','数学','正負の数の加減','3','foundation-signed')`,
    `INSERT OR IGNORE INTO learning_drills(id,unit_id,title,status,target_count,questions,created_at) VALUES('foundation-signed','unit-foundation-signed','正負の数の加減・基礎確認','published','5','[{"id":"q-0","text":"−2 + 6 を計算してください。","choices":["4","5","3","7"],"answer":0,"points":1,"category":"正負の数の加減","explanation":"−2から右へ6進むので4です。","hint1":"正と負の数を足したり引いたりします。","hint2":"−2+5は、−2から右へ5進むので3。−2−(−5)も−2+5=3です。","skillIds":["foundation-signed"]},{"id":"q-1","text":"−3 + 7 を計算してください。","choices":["5","3","7","4"],"answer":3,"points":1,"category":"正負の数の加減","explanation":"−3から右へ7進むので4です。","hint1":"正と負の数を足したり引いたりします。","hint2":"−2+5は、−2から右へ5進むので3。−2−(−5)も−2+5=3です。","skillIds":["foundation-signed"]},{"id":"q-2","text":"−4 + 8 を計算してください。","choices":["3","7","4","5"],"answer":2,"points":1,"category":"正負の数の加減","explanation":"−4から右へ8進むので4です。","hint1":"正と負の数を足したり引いたりします。","hint2":"−2+5は、−2から右へ5進むので3。−2−(−5)も−2+5=3です。","skillIds":["foundation-signed"]},{"id":"q-3","text":"−5 + 9 を計算してください。","choices":["7","4","5","3"],"answer":1,"points":1,"category":"正負の数の加減","explanation":"−5から右へ9進むので4です。","hint1":"正と負の数を足したり引いたりします。","hint2":"−2+5は、−2から右へ5進むので3。−2−(−5)も−2+5=3です。","skillIds":["foundation-signed"]},{"id":"q-4","text":"−6 + 10 を計算してください。","choices":["4","5","3","7"],"answer":0,"points":1,"category":"正負の数の加減","explanation":"−6から右へ10進むので4です。","hint1":"正と負の数を足したり引いたりします。","hint2":"−2+5は、−2から右へ5進むので3。−2−(−5)も−2+5=3です。","skillIds":["foundation-signed"]}]','2026-09-13T00:00:00.000Z')`,
    `INSERT OR IGNORE INTO learning_skills VALUES('foundation-equation','数学','等式と一次方程式','等式の両辺に同じ操作をして未知数を求めます。','x+3=5 の両辺から3を引くと x=2 です。','1')`,
    `INSERT OR IGNORE INTO skill_prerequisites VALUES('foundation-equation','foundation-signed')`,
    `INSERT OR IGNORE INTO drill_units(id,course_id,subject,name,sort_order,skill_id) VALUES('unit-foundation-equation','foundation-math','数学','等式と一次方程式','4','foundation-equation')`,
    `INSERT OR IGNORE INTO learning_drills(id,unit_id,title,status,target_count,questions,created_at) VALUES('foundation-equation','unit-foundation-equation','等式と一次方程式・基礎確認','published','5','[{"id":"q-0","text":"x + 1 = 3 の x はいくつですか？","choices":["2","3","1","5"],"answer":0,"points":1,"category":"等式と一次方程式","explanation":"両辺から1を引くと x = 2 です。","hint1":"等式の両辺に同じ操作をして未知数を求めます。","hint2":"x+3=5 の両辺から3を引くと x=2 です。","skillIds":["foundation-equation"]},{"id":"q-1","text":"x + 2 = 5 の x はいくつですか？","choices":["4","2","6","3"],"answer":3,"points":1,"category":"等式と一次方程式","explanation":"両辺から2を引くと x = 3 です。","hint1":"等式の両辺に同じ操作をして未知数を求めます。","hint2":"x+3=5 の両辺から3を引くと x=2 です。","skillIds":["foundation-equation"]},{"id":"q-2","text":"x + 3 = 7 の x はいくつですか？","choices":["3","7","4","5"],"answer":2,"points":1,"category":"等式と一次方程式","explanation":"両辺から3を引くと x = 4 です。","hint1":"等式の両辺に同じ操作をして未知数を求めます。","hint2":"x+3=5 の両辺から3を引くと x=2 です。","skillIds":["foundation-equation"]},{"id":"q-3","text":"x + 4 = 9 の x はいくつですか？","choices":["8","5","6","4"],"answer":1,"points":1,"category":"等式と一次方程式","explanation":"両辺から4を引くと x = 5 です。","hint1":"等式の両辺に同じ操作をして未知数を求めます。","hint2":"x+3=5 の両辺から3を引くと x=2 です。","skillIds":["foundation-equation"]},{"id":"q-4","text":"x + 5 = 11 の x はいくつですか？","choices":["6","7","5","9"],"answer":0,"points":1,"category":"等式と一次方程式","explanation":"両辺から5を引くと x = 6 です。","hint1":"等式の両辺に同じ操作をして未知数を求めます。","hint2":"x+3=5 の両辺から3を引くと x=2 です。","skillIds":["foundation-equation"]}]','2026-09-13T00:00:00.000Z')`,
    `CREATE TABLE IF NOT EXISTS custom_drill_groups(drill_id TEXT NOT NULL REFERENCES custom_drill_sets(id) ON DELETE CASCADE,group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,PRIMARY KEY(drill_id,group_id))`,
    `CREATE TRIGGER IF NOT EXISTS prevent_skill_cycle BEFORE INSERT ON skill_prerequisites
      WHEN NEW.skill_id IN (
        WITH RECURSIVE ancestors(id) AS (
          SELECT NEW.prerequisite_id UNION SELECT p.prerequisite_id FROM skill_prerequisites p JOIN ancestors a ON p.skill_id=a.id
        ) SELECT id FROM ancestors
      ) BEGIN SELECT RAISE(ABORT,'SKILL_CYCLE'); END`,
  ];

  for (const sql of adaptiveStatements) {
    await db.prepare(sql).run();
  }

  if (!(await hasColumn(db, 'ai_policy', 'total_daily_limit'))) {
    await db.prepare("ALTER TABLE ai_policy ADD COLUMN total_daily_limit INTEGER NOT NULL DEFAULT 1000").run();
  }

  initializedDbs.add(db);
}
