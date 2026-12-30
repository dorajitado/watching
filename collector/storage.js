// 저장소: 수집한 데이터를 디스크(SQLite 파일 하나)에 남긴다. Node.js 내장 모듈만 쓴다.
//
// 보관 기간 (환경 변수로 바꿀 수 있다)
//   WATCHING_KEEP_DAYS      지표·이벤트·통계  (기본 7일)
//   WATCHING_KEEP_TX_HOURS  트랜잭션 한 건 한 건 (기본 6시간)
//   WATCHING_DATA           저장 폴더 (기본 collector/data)
//
// 트랜잭션은 양이 많아 전부를 상세하게 남기지 않는다.
//   - 요약(시각·서비스·응답시간·에러)은 전부 남긴다 → 검색과 통계가 정확하다
//   - 구간 상세(SQL·외부 호출)는 에러, 느린 요청(300ms 이상), 그 밖에는 10건 중 1건만 남긴다
//   - SQL별 통계는 분 단위로 따로 합산해 두므로 표본과 무관하게 정확하다
const fs = require('node:fs');
const { errKey } = require('./errkey');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DIR = process.env.WATCHING_DATA || path.join(__dirname, 'data');
const FILE = path.join(DIR, 'watching.db');
const KEEP_MS = Number(process.env.WATCHING_KEEP_DAYS || 7) * 86400000;
const KEEP_TX_MS = Number(process.env.WATCHING_KEEP_TX_HOURS || 6) * 3600000;
// 장기 보관: 서버·애플리케이션 지표를 5분 평균으로 줄여 오래 둔다 (WATCHING_KEEP_LONG_DAYS, 기본 400일). 1년 전 같은 날과 비교할 수 있다.
const KEEP_LONG_MS = Math.max(KEEP_MS, Number(process.env.WATCHING_KEEP_LONG_DAYS || 400) * 86400000);
const ROLL = 300000;
const SLOW_MS = 300;

fs.mkdirSync(DIR, { recursive: true });
const db = require('./ha-log').capture(new DatabaseSync(FILE));
const pair = require('./ha-net').load();
if (pair) db.ha.start(require('./ha-net').lostPower(pair)); /* 정전 뒤면 처음부터 다시 맞춘다 */ // 예비 서버가 있으면 처음 문장부터 남긴다
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS targets (kind TEXT, name TEXT, first REAL, last REAL, os TEXT, host TEXT, PRIMARY KEY (kind, name));
  CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, t REAL, level TEXT, title TEXT, detail TEXT, tkind TEXT, tname TEXT);
  CREATE TABLE IF NOT EXISTS server_samples (name TEXT, t REAL, cpu REAL, mem REAL, rx REAL, tx REAL, json TEXT);
  CREATE INDEX IF NOT EXISTS server_samples_i ON server_samples (name, t);
  CREATE TABLE IF NOT EXISTS app_stats (name TEXT, t REAL, tps REAL, avg REAL, err REAL, active REAL);
  CREATE TABLE IF NOT EXISTS server_roll (name TEXT, t REAL, cpu REAL, mem REAL, rx REAL, tx REAL, gpu REAL, gpuMem REAL, cpuMax REAL, n REAL, PRIMARY KEY (name, t));
  CREATE TABLE IF NOT EXISTS app_roll (name TEXT, t REAL, reqs REAL, wsum REAL, err REAL, active REAL, secs REAL, PRIMARY KEY (name, t));
  CREATE INDEX IF NOT EXISTS app_stats_i ON app_stats (name, t);
  CREATE TABLE IF NOT EXISTS tx (id TEXT PRIMARY KEY, name TEXT, t_end REAL, elapsed REAL, error TEXT, service TEXT, sql_time REAL, api_time REAL, json TEXT);
  CREATE INDEX IF NOT EXISTS tx_i ON tx (name, t_end);
  CREATE TABLE IF NOT EXISTS app_rt (name TEXT, t REAL, heap REAL, heap_total REAL, rss REAL, lag REAL, lag_max REAL, gc_ms REAL, gc_n REAL, cpu REAL, threads REAL, json TEXT);
  CREATE INDEX IF NOT EXISTS app_rt_i ON app_rt (name, t);
  CREATE TABLE IF NOT EXISTS diag (id TEXT PRIMARY KEY, app TEXT, t REAL, kind TEXT, status TEXT, by_user TEXT, json TEXT);
  CREATE INDEX IF NOT EXISTS diag_i ON diag (app, t);
  CREATE TABLE IF NOT EXISTS _mig (k TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS sql_stats (name TEXT, minute REAL, sql TEXT, target TEXT, n REAL, total REAL, mx REAL, PRIMARY KEY (name, minute, sql));
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, json TEXT);
  CREATE TABLE IF NOT EXISTS url_checks (name TEXT, t REAL, ms REAL, status REAL, ok REAL, error TEXT);
  CREATE INDEX IF NOT EXISTS url_checks_i ON url_checks (name, t);
  CREATE TABLE IF NOT EXISTS game_series (name TEXT, t REAL, json TEXT);
  CREATE INDEX IF NOT EXISTS game_series_i ON game_series (name, t);
  CREATE TABLE IF NOT EXISTS game_items (name TEXT, t REAL, kind TEXT, json TEXT);
  CREATE INDEX IF NOT EXISTS game_items_i ON game_items (name, kind, t);
  CREATE TABLE IF NOT EXISTS rum (id INTEGER PRIMARY KEY, app TEXT, t REAL, type TEXT, name TEXT, page TEXT, ms REAL, ok REAL, sid TEXT, browser TEXT, os TEXT, device TEXT, pv TEXT, trace TEXT, json TEXT);
  CREATE INDEX IF NOT EXISTS rum_i ON rum (app, t);
  CREATE INDEX IF NOT EXISTS rum_pv ON rum (pv);
  CREATE TABLE IF NOT EXISTS tx_links (trace TEXT PRIMARY KEY, tx_id TEXT, app TEXT, t REAL);
  CREATE INDEX IF NOT EXISTS rum_sid ON rum (app, sid, t);
  CREATE TABLE IF NOT EXISTS rum_sessions (app TEXT, sid TEXT, start REAL, last REAL, vid TEXT, ret REAL, usr TEXT, browser TEXT, ver TEXT, os TEXT, device TEXT, w REAL, h REAL, lang TEXT, net TEXT, ref TEXT, tz TEXT, rel TEXT, entry_page TEXT, exit_page TEXT, pages REAL, ajax REAL, ajax_fail REAL, errors REAL, actions REAL, PRIMARY KEY (app, sid));
  CREATE INDEX IF NOT EXISTS rum_sessions_i ON rum_sessions (app, last);
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS sourcemaps (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT, rel TEXT, file TEXT, json TEXT, sources REAL, has_code REAL, size REAL, t REAL, UNIQUE (app, rel, file));
  CREATE TABLE IF NOT EXISTS replay (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT, sid TEXT, pv TEXT, seq REAL, t REAL, size REAL, data TEXT);
  CREATE INDEX IF NOT EXISTS replay_i ON replay (app, sid, t);
`);
const KEEP_REPLAY_MS = 3 * 24 * 3600 * 1000; // 화면 다시 보기는 3일
const REPLAY_CAP = 300 * 1024 * 1024; // 전체 300MB 를 넘으면 오래된 것부터 지운다
for (const col of ['cc', 'city']) { try { db.exec(`ALTER TABLE rum_sessions ADD COLUMN ${col} TEXT`); } catch {} } // 접속 지역 (IP 주소는 저장하지 않는다)
for (const col of ['trace', 'parent']) { try { db.exec(`ALTER TABLE tx ADD COLUMN ${col} TEXT`); } catch {} } // 여러 서비스를 거친 요청을 잇는 번호
db.exec('CREATE INDEX IF NOT EXISTS tx_trace ON tx (trace)');
for (const col of ['err_key', 'err_title', 'err_at']) { try { db.exec(`ALTER TABLE tx ADD COLUMN ${col} TEXT`); } catch {} } // 같은 예외끼리 묶기 위한 열
const S = {
  target: db.prepare(`INSERT INTO targets VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (kind, name) DO UPDATE SET last = excluded.last, os = COALESCE(excluded.os, os), host = COALESCE(excluded.host, host)`),
  event: db.prepare('INSERT OR REPLACE INTO events VALUES (?, ?, ?, ?, ?, ?, ?)'),
  sample: db.prepare('INSERT INTO server_samples VALUES (?, ?, ?, ?, ?, ?, ?)'),
  stat: db.prepare('INSERT INTO app_stats VALUES (?, ?, ?, ?, ?, ?)'),
  tx: db.prepare('INSERT OR REPLACE INTO tx (id, name, t_end, elapsed, error, service, sql_time, api_time, json, err_key, err_title, err_at, trace, parent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  sql: db.prepare(`INSERT INTO sql_stats VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (name, minute, sql) DO UPDATE SET n = n + excluded.n, total = total + excluded.total, mx = max(mx, excluded.mx)`),
  series: db.prepare('INSERT INTO game_series VALUES (?, ?, ?)'),
  url: db.prepare('INSERT INTO url_checks VALUES (?, ?, ?, ?, ?, ?)'),
  item: db.prepare('INSERT INTO game_items VALUES (?, ?, ?, ?)'),
  rum: db.prepare('INSERT INTO rum (app, t, type, name, page, ms, ok, sid, browser, os, device, pv, trace, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  rumVitals: db.prepare("UPDATE rum SET json = ? WHERE pv = ? AND type = 'page'"),
  link: db.prepare('INSERT OR REPLACE INTO tx_links VALUES (?, ?, ?, ?)'),
  // 방문 한 건: 묶음이 올 때마다 마지막 시각과 개수를 더해 간다
  rumGeo: db.prepare("UPDATE rum_sessions SET cc = ?, city = ? WHERE app = ? AND sid = ? AND (cc IS NULL OR cc = '')"),
  rumSession: db.prepare(`INSERT INTO rum_sessions (app, sid, start, last, vid, ret, usr, browser, ver, os, device, w, h, lang, net, ref, tz, rel, entry_page, exit_page, pages, ajax, ajax_fail, errors, actions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (app, sid) DO UPDATE SET last = max(last, excluded.last),
      usr = CASE WHEN excluded.usr != '' THEN excluded.usr ELSE usr END,
      net = CASE WHEN excluded.net != '' THEN excluded.net ELSE net END,
      entry_page = CASE WHEN entry_page = '' THEN excluded.entry_page ELSE entry_page END,
      exit_page = CASE WHEN excluded.exit_page != '' THEN excluded.exit_page ELSE exit_page END,
      pages = pages + excluded.pages, ajax = ajax + excluded.ajax, ajax_fail = ajax_fail + excluded.ajax_fail, errors = errors + excluded.errors, actions = actions + excluded.actions`),
};
// 브라우저 기록 한 줄 -> 이벤트
const rowRum = (r) => ({ t: r.t, type: r.type, name: r.name, page: r.page, ms: r.ms, ok: r.ok, sid: r.sid, browser: r.browser, os: r.os, device: r.device, pv: r.pv || undefined, trace: r.trace || undefined, d: r.json ? JSON.parse(r.json) : {} });

// ---------- 쓰기: 모아 두었다가 1초마다 한 번에 기록한다 ----------
let queue = [];
const sqlAgg = new Map(); // "앱|분|SQL" -> {name, minute, sql, target, n, total, mx}
const put = (stmt, ...args) => queue.push([stmt, args.map((v) => (v === undefined ? null : v))]);
const beforeFlush = [], onExit = [], onPurge = []; // 다른 모듈(stats.js 등)이 자기 표를 함께 쓰고 지울 때 여기에 함수를 더한다

const api = {
  file: FILE,
  keepMs: KEEP_MS,
  keepTxMs: KEEP_TX_MS,
  put, beforeFlush, onExit, onPurge,

  event: (e) => put(S.event, e.id, e.t, e.level, e.title, e.detail, e.target && e.target.kind, e.target && e.target.name),
  sample: (m) => put(S.sample, m.agent, m.t, m.cpu, m.memTotal ? (m.memUsed / m.memTotal) * 100 : 0, m.netRx, m.netTx, JSON.stringify(m)),
  stat: (name, s) => put(S.stat, name, s.t, s.tps, s.avg, s.err, s.active),
  tx(name, x) {
    const detail = x.error || x.elapsed >= SLOW_MS || x.rum || x.trace || Math.random() < 0.1; // 다른 서비스와 이어진 요청도 상세를 남긴다 // 브라우저와 이어진 요청은 상세를 남긴다
    const ek = errKey(x);
    put(S.tx, x.id, name, x.end, x.elapsed, x.error || null, x.service, x.sqlTime, x.apiTime, detail ? JSON.stringify(x) : null, ek && ek.key, ek && ek.title, ek && ek.at, x.trace || null, x.parent || null);
    const minute = Math.floor(x.end / 60000) * 60000;
    for (const st of x.steps) {
      if (st.t !== 'sql') continue;
      const key = `${name}|${minute}|${st.name}`;
      const a = sqlAgg.get(key) || { name, minute, sql: st.name, target: st.target, n: 0, total: 0, mx: 0 };
      a.n++;
      a.total += st.el;
      a.mx = Math.max(a.mx, st.el);
      sqlAgg.set(key, a);
    }
  },
  // 브라우저 모니터링
  rum: (app, e) => put(S.rum, app, e.t, e.type, e.name, e.page, e.ms, e.ok, e.sid, e.browser, e.os, e.device, e.pv, e.trace, JSON.stringify(e.d || {})),
  rumVitals: (pv, d) => put(S.rumVitals, JSON.stringify(d), pv),
  link: (trace, txId, app, t) => put(S.link, trace, txId, app, t),
  linkOf: (trace) => db.prepare('SELECT tx_id AS id, app FROM tx_links WHERE trace = ?').get(trace),
  rumRecent: (since) => db.prepare('SELECT * FROM rum WHERE t >= ? ORDER BY t').all(since).map((r) => ({ app: r.app, e: rowRum(r) })),
  rumApps: () => db.prepare('SELECT app AS name, min(t) AS first, max(t) AS last FROM rum GROUP BY app').all(),
  rumSession: (s) => put(S.rumSession, s.app, s.sid, s.start, s.last, s.vid, s.ret ? 1 : 0, s.user, s.browser, s.ver, s.os, s.device, s.w, s.h, s.lang, s.net, s.ref, s.tz, s.rel, s.entry, s.exit, s.pages, s.ajax, s.ajaxFail, s.errors, s.actions),
  // 기간에 걸친 방문들 (요약용)
  rumGeo: (app, sid, cc, city) => put(S.rumGeo, cc, city || '', app, sid), // 방문 기록과 같은 순서로 쓴다
  rumSessionRows: (app, from, to, limit) => db.prepare('SELECT * FROM rum_sessions WHERE app = ? AND last >= ? AND start <= ? ORDER BY last DESC LIMIT ?').all(app, from, to, limit),
  // 방문 목록: 조건 · 정렬 · 쪽 나눔
  rumSessionList: (app, from, to, { q, only, sort, limit, offset, cc }) => {
    const where = ['app = ?', 'last >= ?', 'start <= ?'];
    const args = [app, from, to];
    if (only === 'errors') where.push('errors > 0');
    if (only === 'users') where.push("usr != ''");
    if (only === 'fails') where.push('ajax_fail > 0');
    if (cc === '-') where.push("(cc IS NULL OR cc = '')");
    else if (cc) { where.push('cc = ?'); args.push(cc); }
    if (q) {
      const like = '%' + q.replace(/[%_]/g, '') + '%';
      where.push('(usr LIKE ? OR sid LIKE ? OR entry_page LIKE ? OR exit_page LIKE ? OR city LIKE ? OR sid IN (SELECT DISTINCT sid FROM rum WHERE app = ? AND t BETWEEN ? AND ? AND page LIKE ?))');
      args.push(like, like, like, like, like, app, from, to, like);
    }
    const order = { recent: 'last DESC', long: '(last - start) DESC', errors: 'errors DESC, last DESC', pages: 'pages DESC, last DESC' }[sort] || 'last DESC';
    const w = where.join(' AND ');
    const sum = db.prepare(`SELECT count(*) AS n, sum(errors > 0) AS withErr, sum(usr != '') AS withUser FROM rum_sessions WHERE ${w}`).get(...args);
    return { total: sum.n, withErr: sum.withErr || 0, withUser: sum.withUser || 0, rows: db.prepare(`SELECT * FROM rum_sessions WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, limit, offset) };
  },
  // 소스맵
  smPut: (app, rel, file, json, sources, hasCode) => db.prepare('INSERT INTO sourcemaps (app, rel, file, json, sources, has_code, size, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (app, rel, file) DO UPDATE SET json = excluded.json, sources = excluded.sources, has_code = excluded.has_code, size = excluded.size, t = excluded.t').run(app, rel, file, json, sources, hasCode ? 1 : 0, json.length, Date.now()) && db.prepare('SELECT id FROM sourcemaps WHERE app = ? AND rel = ? AND file = ?').get(app, rel, file).id,
  smList: (app) => db.prepare('SELECT id, rel, file, sources, has_code AS hasCode, size, t FROM sourcemaps WHERE app = ? ORDER BY t DESC').all(app),
  smGet: (id) => db.prepare('SELECT * FROM sourcemaps WHERE id = ?').get(Number(id) || 0),
  smDelete: (id) => db.prepare('DELETE FROM sourcemaps WHERE id = ?').run(Number(id) || 0),
  // 화면 다시 보기
  replayPut: (app, sid, pv, seq, data) => db.prepare('INSERT INTO replay (app, sid, pv, seq, t, size, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(app, sid, pv, seq, Date.now(), data.length, data),
  replaySize: (app, sid) => db.prepare('SELECT coalesce(sum(size), 0) AS n FROM replay WHERE app = ? AND sid = ?').get(app, sid).n,
  replayChunks: (app, sid) => db.prepare('SELECT pv, seq, data FROM replay WHERE app = ? AND sid = ? ORDER BY id').all(app, sid),
  replaySids: (app, sids) => (sids.length ? db.prepare(`SELECT sid, sum(size) AS size FROM replay WHERE app = ? AND sid IN (${sids.map(() => '?').join(',')}) GROUP BY sid`).all(app, ...sids) : []),
  replayTotal: () => db.prepare('SELECT coalesce(sum(size), 0) AS n, count(DISTINCT sid) AS sessions FROM replay').get(),
  replayDelete: (app, sid) => db.prepare('DELETE FROM replay WHERE app = ? AND sid = ?').run(app, sid),
  // 이동 경로: 화면과 누른 것만 시간순으로
  rumPathRows: (app, from, to, limit) => db.prepare("SELECT t, type, name, page, sid, json FROM rum WHERE app = ? AND t BETWEEN ? AND ? AND type IN ('page', 'action') ORDER BY t, id LIMIT ?").all(app, from, to, limit),
  rumSessionOne: (app, sid) => db.prepare('SELECT * FROM rum_sessions WHERE app = ? AND sid = ?').get(app, sid),
  rumSessionEvents: (app, sid, limit) => db.prepare('SELECT * FROM rum WHERE app = ? AND sid = ? ORDER BY t, id LIMIT ?').all(app, sid, limit).map(rowRum),
  rumRows: (app, from, to, limit) => db.prepare("SELECT * FROM rum WHERE app = ? AND t BETWEEN ? AND ? AND type != 'action' ORDER BY t DESC LIMIT ?").all(app, from, to, limit).map(rowRum),
  rumList: (app, from, to, type, name, sort, limit) =>
    db.prepare(`SELECT * FROM rum WHERE app = ? AND type = ? AND name = ? AND t BETWEEN ? AND ? ORDER BY ${sort === 'recent' ? 't' : 'ms'} DESC LIMIT ?`).all(app, type, name, from, to, limit).map(rowRum),
  urlCheck: (name, c) => put(S.url, name, c.t, c.ms, c.status, c.ok ? 1 : 0, c.error || null),
  // 설정은 바로 기록한다 (알림 기준, URL 목록)
  getSetting(key) {
    const r = db.prepare('SELECT json FROM settings WHERE key = ?').get(key);
    return r ? JSON.parse(r.json) : null;
  },
  setSetting: (key, value) => db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run(key, JSON.stringify(value)),
  // 대상 하나의 기록을 모두 지운다 (목록에서 빼는 것은 dropTarget). 사용량 · 감사 기록은 남긴다.
  dropData(kind, name) {
    api.flush();
    const T = {
      server: [['server_samples', 'name'], ['server_roll', 'name']],
      app: [['app_stats', 'name'], ['app_roll', 'name'], ['tx', 'name'], ['app_rt', 'name'], ['diag', 'app'], ['profiles', 'app'], ['sql_stats', 'name'], ['svc_stats', 'name'], ['api_stats', 'name'], ['caller_stats', 'name'], ['ip_stats', 'name'], ['block_stats', 'name'], ['tx_links', 'app'], ['app_rel', 'name'], ['otel_metric', 'name']],
      web: [['rum', 'app'], ['rum_sessions', 'app'], ['sourcemaps', 'app'], ['replay', 'app']],
      db: [['db_samples', 'name'], ['db_slow', 'name'], ['db_stats', 'name'], ['db_snaps', 'name']],
      net: [['net_samples', 'name'], ['net_health', 'name'], ['net_traps', 'name']],
      game: [['game_series', 'name'], ['game_items', 'name']],
      url: [['url_checks', 'name']],
      mw: [['mw_samples', 'name']],
    }[kind] || [];
    let rows = 0;
    db.exec('BEGIN');
    try {
      for (const [table, col] of T) { try { rows += Number(db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(name).changes) || 0; } catch { /* 아직 만들어지지 않은 표 */ } }
      try { rows += Number(db.prepare('DELETE FROM logs WHERE kind = ? AND name = ?').run(kind, name).changes) || 0; } catch { }
      rows += Number(db.prepare('DELETE FROM events WHERE tkind = ? AND tname = ?').run(kind, name).changes) || 0;
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return rows;
  },
  dropTarget(kind, name) {
    db.prepare('DELETE FROM targets WHERE kind = ? AND name = ?').run(kind, name);
    if (kind === 'url') db.prepare('DELETE FROM url_checks WHERE name = ?').run(name);
  },
  gameSeries: (name, sec) => put(S.series, name, sec.t, JSON.stringify(sec)),
  gameItem: (name, kind, item, t) => put(S.item, name, t, kind, JSON.stringify(item)),
  targets(list) {
    for (const t of list) put(S.target, t.kind, t.name, t.first, t.last, t.os, t.host);
  },

  flush() {
    for (const f of beforeFlush) f();
    for (const a of sqlAgg.values()) put(S.sql, a.name, a.minute, a.sql, a.target, a.n, a.total, a.mx);
    sqlAgg.clear();
    if (!queue.length) return;
    const batch = queue;
    queue = [];
    // 잘못된 기록 한 건 때문에 같은 묶음의 다른 대상 기록까지 버리지 않는다: 실패한 건만 건너뛴다.
    // 저장 파일 자체를 쓸 수 없을 때(잠김 등)는 묶음을 되돌리고 다음에 다시 쓴다 (너무 쌓이면 오래된 것부터 버린다).
    let bad = 0, lastErr = '';
    try {
      db.exec('BEGIN');
      for (const [stmt, args] of batch) { try { stmt.run(...args); } catch (e) { if (/locked|busy|readonly|disk|full|I\/O/i.test(e.message)) throw e; bad++; lastErr = e.message; } }
      db.exec('COMMIT');
      if (bad) console.error(`저장할 수 없는 기록 ${bad}건을 건너뜀: ${lastErr}`);
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { }
      queue = batch.concat(queue);
      if (queue.length > 200000) queue = queue.slice(-100000);
      console.error(`저장 실패 (${batch.length}건을 다음에 다시 씁니다): ${e.message}`);
    }
  },

  // 5분 평균으로 줄여 두기. 끝난 5분 구간만 만들고, 어디까지 만들었는지 기억해 이어서 한다(처음 켤 때는 남아 있는 원본 전체를 줄인다).
  rollup() {
    const upto = Math.floor(Date.now() / ROLL) * ROLL; // 이 시각 앞까지가 "끝난 구간"
    const since = Number((db.prepare("SELECT json FROM settings WHERE key = 'rollTo'").get() || {}).json) || 0;
    if (upto <= since) return 0;
    api.flush(); // 아직 쓰지 않은 것까지 넣고 줄인다
    db.exec('BEGIN');
    try {
      const a = db.prepare(`INSERT OR REPLACE INTO server_roll (name, t, cpu, mem, rx, tx, gpu, gpuMem, cpuMax, n)
        SELECT name, CAST(t / ${ROLL} AS INTEGER) * ${ROLL}, avg(cpu), avg(mem), avg(rx), avg(tx), avg((SELECT max(json_extract(value, '$.util')) FROM json_each(server_samples.json, '$.gpu'))),
          avg((SELECT max(json_extract(value, '$.memUsed') * 100.0 / nullif(json_extract(value, '$.memTotal'), 0)) FROM json_each(server_samples.json, '$.gpu'))), max(cpu), count(*)
        FROM server_samples WHERE t >= ? AND t < ? GROUP BY 1, 2`).run(since, upto);
      const b = db.prepare(`INSERT OR REPLACE INTO app_roll (name, t, reqs, wsum, err, active, secs)
        SELECT name, CAST(t / ${ROLL} AS INTEGER) * ${ROLL}, sum(tps), sum(avg * tps), sum(err), avg(active), count(*)
        FROM app_stats WHERE t >= ? AND t < ? GROUP BY 1, 2`).run(since, upto);
      db.prepare("INSERT OR REPLACE INTO settings (key, json) VALUES ('rollTo', ?)").run(String(upto));
      db.exec('COMMIT');
      return Number(a.changes) + Number(b.changes);
    } catch (e) { db.exec('ROLLBACK'); console.error('장기 보관용 요약 실패: ' + e.message); return 0; }
  },

  // 보관 기간이 지난 데이터를 지운다
  purge() {
    api.rollup(); // 지우기 전에 먼저 줄여 둔다
    db.prepare('DELETE FROM server_roll WHERE t < ?').run(Date.now() - KEEP_LONG_MS);
    db.prepare('DELETE FROM app_roll WHERE t < ?').run(Date.now() - KEEP_LONG_MS);
    const cut = Date.now() - KEEP_MS;
    const cutTx = Date.now() - KEEP_TX_MS;
    db.exec('BEGIN');
    db.prepare('DELETE FROM events WHERE t < ?').run(cut);
    db.prepare('DELETE FROM server_samples WHERE t < ?').run(cut);
    db.prepare('DELETE FROM app_stats WHERE t < ?').run(cut);
    db.prepare('DELETE FROM app_rt WHERE t < ?').run(cut);
    db.prepare('DELETE FROM diag WHERE t < ?').run(cut);
    db.prepare('DELETE FROM sql_stats WHERE minute < ?').run(cut);
    db.prepare('DELETE FROM game_series WHERE t < ?').run(cut);
    db.prepare('DELETE FROM url_checks WHERE t < ?').run(cut);
    db.prepare('DELETE FROM game_items WHERE t < ?').run(cut);
    db.prepare('DELETE FROM tx WHERE t_end < ?').run(cutTx);
    db.prepare('DELETE FROM rum WHERE t < ?').run(cut);
    db.prepare('DELETE FROM rum_sessions WHERE last < ?').run(cut);
    db.prepare('DELETE FROM replay WHERE t < ?').run(Date.now() - KEEP_REPLAY_MS);
    for (let i = 0; i < 200 && db.prepare('SELECT coalesce(sum(size), 0) AS n FROM replay').get().n > REPLAY_CAP; i++) db.prepare('DELETE FROM replay WHERE id IN (SELECT id FROM replay ORDER BY id LIMIT 200)').run();
    db.prepare('DELETE FROM tx_links WHERE t < ?').run(cutTx);
    for (const f of onPurge) f();
    db.exec('COMMIT');
  },

  // ---------- 읽기 ----------
  // 수집 서버가 다시 뜰 때: 최근 구간을 메모리로 되살린다
  loadRecent(since) {
    const rowTx = (r) =>
      r.json
        ? JSON.parse(r.json)
        : { id: r.id, agent: r.name, service: r.service, start: r.t_end - r.elapsed, end: r.t_end, elapsed: r.elapsed, error: r.error, sqlTime: r.sql_time, sqlCount: 0, apiTime: r.api_time, steps: [], sampledOut: true };
    const lastItems = (kind) =>
      db.prepare('SELECT name, json FROM (SELECT name, t, json FROM game_items WHERE kind = ? ORDER BY t DESC LIMIT 300) ORDER BY t').all(kind).map((r) => ({ name: r.name, item: JSON.parse(r.json) }));
    return {
      // 대상 목록은 데이터가 끊긴 것도 되살린다 (30일 안에 본 것). 꺼진 서버가 재시작 뒤 목록에서 조용히 사라지면 안 된다. 없애려면 화면에서 "이 대상 지우기"를 쓴다.
      targets: db.prepare('SELECT * FROM targets WHERE last >= ?').all(Math.min(since, Date.now() - 30 * 86400000)),
      events: db
        .prepare('SELECT * FROM (SELECT * FROM events ORDER BY id DESC LIMIT 300) ORDER BY id')
        .all()
        .map((r) => ({ id: r.id, t: r.t, level: r.level, title: r.title, detail: r.detail, target: r.tkind ? { kind: r.tkind, name: r.tname } : undefined })),
      samples: db.prepare('SELECT json FROM server_samples WHERE t >= ? ORDER BY t').all(since).map((r) => JSON.parse(r.json)),
      stats: db.prepare('SELECT * FROM app_stats WHERE t >= ? ORDER BY t').all(since),
      tx: db.prepare('SELECT * FROM tx WHERE t_end >= ? ORDER BY t_end').all(since).map((r) => ({ name: r.name, x: rowTx(r) })),
      series: db.prepare('SELECT name, json FROM game_series WHERE t >= ? ORDER BY t').all(since).map((r) => ({ name: r.name, sec: JSON.parse(r.json) })),
      urlChecks: db.prepare('SELECT * FROM url_checks WHERE t >= ? ORDER BY t').all(since).map((r) => ({ name: r.name, c: { t: r.t, ms: r.ms, status: r.status, ok: !!r.ok, error: r.error || undefined } })),
      spikes: lastItems('spikes'),
      logs: lastItems('logs'),
      spans: lastItems('spans'),
      notes: lastItems('notes'),
    };
  },

  // 런타임 지표 (힙 · GC · 이벤트 루프/스레드) 와 커넥션 풀
  rt(name, t, r, pools) {
    db.prepare('INSERT INTO app_rt VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(name, t, r.heap || 0, r.heapTotal || 0, r.rss || 0, r.lag || 0, r.lagMax || 0, r.gcMs || 0, r.gcN || 0, r.cpu || 0, r.threads == null ? null : r.threads, JSON.stringify({ rt: r, pools: pools || [] }));
  },
  rtRows(name, from, to) {
    const bucket = Math.max(5000, Math.ceil((to - from) / 360 / 5000) * 5000);
    return db
      .prepare(`SELECT CAST(t / ? AS INTEGER) * ? AS t, avg(heap) AS heap, max(heap_total) AS heapTotal, avg(rss) AS rss, avg(lag) AS lag, max(lag_max) AS lagMax,
        sum(gc_ms) * 1000.0 / ? AS gcMs, sum(gc_n) AS gcN, avg(cpu) AS cpu, avg(threads) AS threads FROM app_rt WHERE name = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1`)
      .all(bucket, bucket, bucket, name, from, to);
  },
  // 풀별 추이: 사용 중 · 대기 · 획득 대기 시간
  rtPools(name, from, to) {
    const rows = db.prepare('SELECT t, json FROM app_rt WHERE name = ? AND t BETWEEN ? AND ? ORDER BY t').all(name, from, to);
    const step = Math.max(1, Math.ceil(rows.length / 360));
    const out = {};
    rows.forEach((r, i) => {
      let pools = [];
      try { pools = JSON.parse(r.json).pools || []; } catch {}
      for (const p of pools) {
        const a = out[p.name] || (out[p.name] = { name: p.name, max: p.max, points: [], waitMax: 0, peakUse: 0, peakWaiting: 0 });
        const use = Math.max(0, (p.total || 0) - (p.idle || 0));
        a.max = p.max;
        a.waitMax = Math.max(a.waitMax, p.acqMax || 0);
        a.peakUse = Math.max(a.peakUse, use);
        a.peakWaiting = Math.max(a.peakWaiting, p.waiting || 0);
        if (i % step === 0) a.points.push({ t: r.t, use, waiting: p.waiting || 0, wait: p.acqAvg || 0 });
      }
    });
    return Object.values(out);
  },
  rtLast(name) {
    const r = db.prepare('SELECT t, json FROM app_rt WHERE name = ? ORDER BY t DESC LIMIT 1').get(name);
    if (!r) return null;
    try { return { t: r.t, ...JSON.parse(r.json) }; } catch { return null; }
  },
  diagPut: (d) => db.prepare('INSERT OR REPLACE INTO diag VALUES (?, ?, ?, ?, ?, ?, ?)').run(d.id, d.app, d.t, d.kind, d.status, d.by || '', JSON.stringify(d.data || {})),
  diagList: (app) => db.prepare('SELECT id, app, t, kind, status, by_user AS by FROM diag WHERE app = ? ORDER BY t DESC LIMIT 30').all(app),
  diagOne(id) {
    const r = db.prepare('SELECT * FROM diag WHERE id = ?').get(id);
    return r ? { id: r.id, app: r.app, t: r.t, kind: r.kind, status: r.status, by: r.by_user, data: JSON.parse(r.json || '{}') } : null;
  },

  // 추적 번호 하나에 묶인 요청들 (여러 서비스를 거친 흐름)
  traceRows: (trace) => db.prepare('SELECT id, name AS app, service, t_end - elapsed AS start, t_end AS end, elapsed, error, parent FROM tx WHERE trace = ? ORDER BY start LIMIT 300').all(trace),

  txById(id) {
    const r = db.prepare('SELECT * FROM tx WHERE id = ?').get(id);
    if (!r) return null;
    return r.json
      ? JSON.parse(r.json)
      : { id: r.id, service: r.service, start: r.t_end - r.elapsed, end: r.t_end, elapsed: r.elapsed, error: r.error, sqlTime: r.sql_time, sqlCount: 0, apiTime: r.api_time, steps: [], sampledOut: true };
  },

  // 기간 그래프: 구간을 최대 300칸으로 나눠 평균을 낸다
  history(kind, name, from, to) {
    const bucket = Math.max(kind === 'server' ? 2000 : 1000, Math.ceil((to - from) / 300 / 1000) * 1000);
    if (kind === 'web') {
      // 페이지 뷰와 에러는 "1분당" 으로 맞춘다 (실시간 화면의 "최근 1분" 과 같은 단위)
      const b = Math.max(10000, bucket);
      return db
        .prepare(`SELECT CAST(t / ? AS INTEGER) * ? AS t, sum(type = 'page') * 60000.0 / ? AS pv, avg(CASE WHEN type = 'page' AND ms > 0 THEN ms END) AS load,
          sum(type = 'error') * 60000.0 / ? AS err, avg(CASE WHEN type = 'ajax' THEN ms END) AS ajaxAvg
          FROM rum WHERE app = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1`)
        .all(b, b, b, b, name, from, to);
    }
    if (kind === 'url') {
      const b = Math.max(30000, bucket);
      return db
        .prepare('SELECT CAST(t / ? AS INTEGER) * ? AS t, avg(ms) AS ms, avg(ok) * 100 AS up FROM url_checks WHERE name = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1')
        .all(b, b, name, from, to);
    }
    // 원본(초 단위)이 지워진 옛 구간이 걸쳐 있으면 5분 평균으로 줄여 둔 표에서 읽는다
    const old = from < Date.now() - KEEP_MS + ROLL;
    if (old && (kind === 'server' || kind === 'app')) {
      const b = Math.max(ROLL, bucket);
      return kind === 'server'
        ? db.prepare('SELECT CAST(t / ? AS INTEGER) * ? AS t, sum(cpu * n) / sum(n) AS cpu, sum(mem * n) / sum(n) AS mem, sum(rx * n) / sum(n) AS rx, sum(tx * n) / sum(n) AS tx, avg(gpu) AS gpu, avg(gpuMem) AS gpuMem FROM server_roll WHERE name = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1').all(b, b, name, from, to)
        : db.prepare('SELECT CAST(t / ? AS INTEGER) * ? AS t, sum(reqs) * 1.0 / sum(secs) AS tps, CASE WHEN sum(reqs) > 0 THEN sum(wsum) / sum(reqs) END AS avg, sum(err) AS err FROM app_roll WHERE name = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1').all(b, b, name, from, to);
    }
    if (kind === 'server') {
      return db
        .prepare(`SELECT CAST(t / ? AS INTEGER) * ? AS t, avg(cpu) AS cpu, avg(mem) AS mem, avg(rx) AS rx, avg(tx) AS tx,
          avg((SELECT max(json_extract(value, '$.util')) FROM json_each(server_samples.json, '$.gpu'))) AS gpu,
          avg((SELECT max(json_extract(value, '$.memUsed') * 100.0 / nullif(json_extract(value, '$.memTotal'), 0)) FROM json_each(server_samples.json, '$.gpu'))) AS gpuMem,
          avg((SELECT max(json_extract(value, '$.used') * 100.0 / nullif(json_extract(value, '$.total'), 0)) FROM json_each(server_samples.json, '$.disks'))) AS disk,
          avg(json_extract(server_samples.json, '$.io.util')) AS ioUtil
          FROM server_samples WHERE name = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1`)
        .all(bucket, bucket, name, from, to);
    }
    return db
      .prepare(`SELECT CAST(t / ? AS INTEGER) * ? AS t, avg(tps) AS tps, CASE WHEN sum(tps) > 0 THEN sum(avg * tps) / sum(tps) END AS avg, sum(err) AS err,
        CASE WHEN sum(tps) > 0 THEN sum(err) * 100.0 / sum(tps) END AS errRate, avg(active) AS active
        FROM app_stats WHERE name = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1`)
      .all(bucket, bucket, name, from, to);
  },

  // 과거 구간의 요약 숫자와 분포도용 점. 요청이 많으면 에러·느린 요청은 모두 남기고 나머지는 고르게 솎는다.
  appRange(name, from, to, apdexT) {
    const st = db.prepare('SELECT sum(tps) AS reqs, sum(avg * tps) AS w, sum(err) AS errs, count(*) AS secs FROM app_stats WHERE name = ? AND t BETWEEN ? AND ?').get(name, from, to);
    const tx = db
      .prepare(`SELECT count(*) AS n, sum(error IS NOT NULL) AS f, sum(error IS NULL AND elapsed <= ?) AS sat, sum(error IS NULL AND elapsed > ? AND elapsed <= ?) AS tol, min(t_end) AS first
        FROM tx WHERE name = ? AND t_end BETWEEN ? AND ?`)
      .get(apdexT, apdexT, apdexT * 4, name, from, to);
    const MAXP = 5000;
    const every = Math.max(1, Math.ceil((tx.n || 0) / 3500));
    const points = db
      .prepare(`SELECT id, t_end, elapsed, error IS NOT NULL AS err, service, sql_time, api_time FROM tx
        WHERE name = ? AND t_end BETWEEN ? AND ? AND (? = 1 OR error IS NOT NULL OR elapsed >= ? OR abs(random()) % ? = 0) ORDER BY t_end LIMIT ?`)
      .all(name, from, to, every, SLOW_MS * 3, every, MAXP)
      .map((r) => [r.id, r.t_end, r.elapsed, r.err, r.service, r.sql_time, r.api_time]);
    const slow = db
      .prepare('SELECT id, t_end, elapsed, error IS NOT NULL AS err, service, sql_time, api_time FROM tx WHERE name = ? AND t_end BETWEEN ? AND ? ORDER BY elapsed DESC LIMIT 6')
      .all(name, from, to)
      .map((r) => [r.id, r.t_end, r.elapsed, r.err, r.service, r.sql_time, r.api_time]);
    return {
      from, to,
      sum: { reqs: st.reqs || 0, secs: st.secs || 0, avg: st.reqs ? st.w / st.reqs : 0, errs: st.errs || 0, tx: tx.n || 0, txFail: tx.f || 0, apdex: tx.n ? ((tx.sat || 0) + (tx.tol || 0) / 2) / tx.n : null, txFirst: tx.first || null },
      points, slow, sampled: every > 1, every,
    };
  },

  appStats(name, from, to) {
    const services = db
      .prepare(`SELECT service, count(*) AS count, sum(elapsed) AS total, max(elapsed) AS max, count(error) AS errors, sum(sql_time) AS s, sum(api_time) AS a
        FROM tx WHERE name = ? AND t_end BETWEEN ? AND ? GROUP BY service ORDER BY total DESC`)
      .all(name, from, to);
    const p95 = db.prepare('SELECT elapsed FROM tx WHERE name = ? AND service = ? AND t_end BETWEEN ? AND ? ORDER BY elapsed LIMIT 1 OFFSET ?');
    for (const s of services) {
      const r = p95.get(name, s.service, from, to, Math.min(s.count - 1, Math.floor(s.count * 0.95)));
      s.p95 = r ? r.elapsed : s.max;
      s.avg = s.total / s.count;
      s.sqlAvg = s.s / s.count;
      s.apiAvg = s.a / s.count;
    }
    const sqls = db
      .prepare(`SELECT sql, max(target) AS target, sum(n) AS count, sum(total) AS total, max(mx) AS max
        FROM sql_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY sql ORDER BY total DESC LIMIT 50`)
      .all(name, Math.floor(from / 60000) * 60000, to)
      .map((q) => ({ ...q, avg: q.total / q.count }));
    const errors = db
      .prepare(`SELECT COALESCE(err_key, error) AS key, max(error) AS message, COALESCE(max(err_title), max(error)) AS title, max(err_at) AS at, count(DISTINCT error) AS variants,
          count(*) AS count, min(t_end) AS first, max(t_end) AS last, max(service) AS service, count(DISTINCT service) AS services
        FROM tx WHERE name = ? AND t_end BETWEEN ? AND ? AND error IS NOT NULL GROUP BY COALESCE(err_key, error) ORDER BY count DESC LIMIT 30`)
      .all(name, from, to);
    return { from, to, total: services.reduce((n, s) => n + s.count, 0), services, sqls, errors };
  },

  // 조건에 맞는 전체를 대상으로 정렬하고, 그중 한 쪽(offset부터 limit건)만 돌려준다
  searchTx(name, from, to, { service, min, onlyErr, errKey: ek, limit, offset = 0, sort = 'slow' }) {
    let where = 'name = ? AND t_end BETWEEN ? AND ? AND elapsed >= ?';
    const args = [name, from, to, min];
    if (service) {
      where += ' AND service = ?';
      args.push(service);
    }
    if (onlyErr) where += ' AND error IS NOT NULL';
    if (ek) {
      where += ' AND COALESCE(err_key, error) = ?';
      args.push(ek);
    }
    const sum = db.prepare(`SELECT count(*) AS n, sum(error IS NOT NULL) AS f, max(elapsed) AS mx FROM tx WHERE ${where}`).get(...args);
    const total = sum.n;
    const order = { slow: 'elapsed DESC', recent: 't_end DESC', svc: 'service ASC, elapsed DESC', fail: '(error IS NOT NULL) DESC, elapsed DESC' }[sort] || 'elapsed DESC';
    const rows = db
      .prepare(`SELECT id, t_end, elapsed, error IS NOT NULL AS err, service, sql_time, api_time FROM tx WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...args, limit, offset)
      .map((r) => [r.id, r.t_end, r.elapsed, r.err, r.service, r.sql_time, r.api_time]);
    return { total, fails: sum.f || 0, max: sum.mx || 0, rows };
  },

  services: (name, from, to) => db.prepare('SELECT DISTINCT service FROM tx WHERE name = ? AND t_end BETWEEN ? AND ? ORDER BY 1').all(name, from, to).map((r) => r.service),

  info() {
    const size = ['', '-wal'].reduce((n, ext) => n + (fs.existsSync(FILE + ext) ? fs.statSync(FILE + ext).size : 0), 0);
    const one = (sql) => db.prepare(sql).get();
    return {
      file: FILE,
      size,
      keepDays: KEEP_MS / 86400000,
      keepTxHours: KEEP_TX_MS / 3600000,
      keepLongDays: KEEP_LONG_MS / 86400000,
      oldestLong: one('SELECT min(t) AS t FROM (SELECT min(t) AS t FROM server_roll UNION ALL SELECT min(t) FROM app_roll)').t,
      oldest: one('SELECT min(t) AS t FROM (SELECT min(t) AS t FROM server_samples UNION ALL SELECT min(t) FROM app_stats)').t,
      tx: one('SELECT count(*) AS n FROM tx').n,
      samples: one('SELECT count(*) AS n FROM server_samples').n,
    };
  },

  maxEventId: () => db.prepare('SELECT max(id) AS id FROM events').get().id || 0,
  // 알림 기록을 옛날 것까지 찾아본다 (최신부터). before = 이 번호보다 앞의 것, level · 대상 · 글자로 거른다.
  eventsPage(p) {
    const where = ['1 = 1'], args = [];
    if (Number(p.before) > 0) { where.push('id < ?'); args.push(Number(p.before)); }
    if (p.level === 'problem') where.push("level != 'ok'");
    else if (['ok', 'warning', 'serious', 'critical'].includes(p.level)) { where.push('level = ?'); args.push(p.level); }
    if (p.kind && p.name) { where.push('tkind = ? AND tname = ?'); args.push(String(p.kind), String(p.name)); }
    if (p.q) { where.push("(title LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR tname LIKE ? ESCAPE '\\')"); const like = '%' + String(p.q).slice(0, 100).replace(/[\\%_]/g, '\\$&') + '%'; args.push(like, like, like); }
    if (Number(p.from) > 0) { where.push('t >= ?'); args.push(Number(p.from)); }
    if (Number(p.to) > 0) { where.push('t <= ?'); args.push(Number(p.to)); }
    const limit = Math.min(500, Math.max(1, Math.round(Number(p.limit)) || 100));
    return db.prepare(`SELECT * FROM events WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args, limit)
      .map((r) => ({ id: r.id, t: r.t, level: r.level, title: r.title, detail: r.detail, target: r.tkind ? { kind: r.tkind, name: r.tname } : undefined }));
  },
};

api.rollup();
setInterval(() => api.rollup(), ROLL).unref();
api.db = db; // 따로 떨어진 모듈(로그 등)이 자기 테이블을 만들 때 쓴다
module.exports = api;
