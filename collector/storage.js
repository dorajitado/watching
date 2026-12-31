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
  PRAGMA journal_size_limit = 67108864;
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
// 자주 묻는 값은 JSON 을 뜯지 않고 바로 읽게 열로 따로 둔다 (ext = 1 이면 채워진 줄, 옛 줄은 비어 있어 JSON 에서 읽는다)
for (const col of ['disk', 'io', 'gpu', 'gpuMem', 'ext']) { try { db.exec(`ALTER TABLE server_samples ADD COLUMN ${col} REAL`); } catch {} }
for (const col of ['disk', 'ioUtil', 'memMax', 'mins']) { try { db.exec(`ALTER TABLE server_roll ADD COLUMN ${col} REAL`); } catch {} }
for (const col of ['peak', 'mins']) { try { db.exec(`ALTER TABLE app_roll ADD COLUMN ${col} REAL`); } catch {} }
// 요청이 수십만 건이어도 에러 · 느린 요청만 바로 찾게 한다
db.exec(`CREATE INDEX IF NOT EXISTS tx_err ON tx (name, t_end) WHERE error IS NOT NULL;
  CREATE INDEX IF NOT EXISTS tx_el ON tx (name, elapsed, t_end);
  CREATE INDEX IF NOT EXISTS tx_links_t ON tx_links (t);`);
const fromJson = {
  gpu: "(SELECT max(json_extract(value, '$.util')) FROM json_each(server_samples.json, '$.gpu'))",
  gpuMem: "(SELECT max(json_extract(value, '$.memUsed') * 100.0 / nullif(json_extract(value, '$.memTotal'), 0)) FROM json_each(server_samples.json, '$.gpu'))",
  disk: "(SELECT max(json_extract(value, '$.used') * 100.0 / nullif(json_extract(value, '$.total'), 0)) FROM json_each(server_samples.json, '$.disks'))",
  io: "json_extract(server_samples.json, '$.io.util')",
};
const col = (k) => `CASE WHEN ext = 1 THEN server_samples.${k} ELSE ${fromJson[k]} END`;
const extra = (m) => {
  const top = (list, f) => { let v = null; for (const x of Array.isArray(list) ? list : []) { const n = f(x); if (Number.isFinite(n) && (v == null || n > v)) v = n; } return v; };
  return [top(m.disks, (d) => (d && d.total > 0 ? (d.used / d.total) * 100 : NaN)), m.io && Number.isFinite(m.io.util) ? m.io.util : null, top(m.gpu, (g) => (g ? g.util : NaN)), top(m.gpu, (g) => (g && g.memTotal > 0 ? (g.memUsed / g.memTotal) * 100 : NaN)), 1];
};
// 표에 들어 있는 이름들. 색인의 맨 앞 열만 건너뛰며 읽으므로 줄이 많아도 빠르다.
function keysOf(table, cols) {
  const out = [];
  const walk = (i, pre) => {
    if (i === cols.length) { out.push(pre); return; }
    const where = cols.slice(0, i).map((c) => c + ' = ?');
    let v = db.prepare(`SELECT min(${cols[i]}) AS v FROM ${table}${where.length ? ' WHERE ' + where.join(' AND ') : ''}`).get(...pre).v;
    const next = db.prepare(`SELECT min(${cols[i]}) AS v FROM ${table} WHERE ${[...where, cols[i] + ' > ?'].join(' AND ')}`);
    while (v != null) { walk(i + 1, [...pre, v]); v = next.get(...pre, v).v; }
  };
  walk(0, []);
  return out;
}
// 보관 기간이 지난 줄 지우기. "시각 < 언제" 만으로 지우면 표를 처음부터 끝까지 읽느라 몇 초씩 멈춘다. 색인이 이름부터 시작하므로 이름마다 지운다.
function purgeOld(table, cols, tCol, cut) {
  const del = db.prepare(`DELETE FROM ${table} WHERE ${cols.map((c) => c + ' = ?').join(' AND ')} AND ${tCol} < ?`);
  let n = 0;
  for (const k of keysOf(table, cols)) n += Number(del.run(...k, cut).changes) || 0;
  return n;
}
let rolledTo = Number((db.prepare("SELECT json FROM settings WHERE key = 'rollTo'").get() || {}).json) || 0; // 여기 앞까지는 5분 요약이 있다
const lateRoll = new Map(); // 이미 요약한 구간에 뒤늦게 들어온 기록 → 그 구간만 다시 요약한다
const markLate = (kind, name, t) => { if (t < rolledTo) { const b = Math.floor(t / ROLL) * ROLL; lateRoll.set(`${kind}|${b}|${name}`, [kind, name, b]); } };
const MIX = '(((rowid * 2654435761) & 4294967295) >> 11)'; // 고르게 뽑기: 줄 번호와 내용에 규칙이 있어도 치우치지 않게 섞는다
const SEC = 'CAST(t / 1000 AS INTEGER)', MINUTE = 'CAST(t / 60000 AS INTEGER)', SLOT = `CAST(t / ${ROLL} AS INTEGER) * ${ROLL}`;
// 늦게 도착한 기록은 같은 초에 줄이 하나 더 생긴다. 그래서 "몇 초 동안인가"는 줄 수가 아니라 서로 다른 초의 수로 센다.
const ROLL_COLS = {
  server: `avg(cpu) AS cpu, avg(mem) AS mem, avg(rx) AS rx, avg(tx) AS tx, avg(${col('gpu')}) AS gpu, avg(${col('gpuMem')}) AS gpuMem, max(cpu) AS cpuMax, count(*) AS n, avg(${col('disk')}) AS disk, avg(${col('io')}) AS ioUtil, max(mem) AS memMax, count(DISTINCT ${MINUTE}) AS mins`,
  app: `sum(tps) AS reqs, sum(avg * tps) AS wsum, sum(err) AS err, sum(active) * 1.0 / count(DISTINCT ${SEC}) AS active, count(DISTINCT ${SEC}) AS secs, max(tps) AS peak, count(DISTINCT ${MINUTE}) AS mins`,
};
const ROLL_NAMES = { server: 'cpu, mem, rx, tx, gpu, gpuMem, cpuMax, n, disk, ioUtil, memMax, mins', app: 'reqs, wsum, err, active, secs, peak, mins' };
const RAW = { server: 'server_samples', app: 'app_stats' }, ROLLED = { server: 'server_roll', app: 'app_roll' };
const rollInto = Object.fromEntries(['server', 'app'].map((k) => [k, db.prepare(`INSERT OR REPLACE INTO ${ROLLED[k]} (name, t, ${ROLL_NAMES[k]}) SELECT name, ${SLOT}, ${ROLL_COLS[k]} FROM ${RAW[k]} WHERE name = ? AND t >= ? AND t < ? GROUP BY 1, 2`)]));
// 긴 기간을 읽을 때: 요약이 있는 곳까지는 요약에서, 아직 요약하지 않은 마지막 몇 분은 원본에서 (둘을 같은 모양으로 이어 붙인다). 물음표 순서: 이름, 부터, 까지
const rolledRows = (kind) => `(SELECT t, ${ROLL_NAMES[kind]} FROM ${ROLLED[kind]} WHERE name = ?1 AND t BETWEEN ?2 AND ?3 AND t < ?4 UNION ALL SELECT ${SLOT}, ${ROLL_COLS[kind]} FROM ${RAW[kind]} WHERE name = ?1 AND t >= max(?2, ?4) AND t <= ?3 GROUP BY 1)`;
const S = {
  target: db.prepare(`INSERT INTO targets VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (kind, name) DO UPDATE SET last = excluded.last, os = COALESCE(excluded.os, os), host = COALESCE(excluded.host, host)`),
  event: db.prepare('INSERT OR REPLACE INTO events VALUES (?, ?, ?, ?, ?, ?, ?)'),
  sample: db.prepare('INSERT INTO server_samples (name, t, cpu, mem, rx, tx, json, disk, io, gpu, gpuMem, ext) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  stat: db.prepare('INSERT INTO app_stats VALUES (?, ?, ?, ?, ?, ?)'),
  tx: db.prepare(`INSERT INTO tx (id, name, t_end, elapsed, error, service, sql_time, api_time, json, err_key, err_title, err_at, trace, parent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET t_end = excluded.t_end, elapsed = excluded.elapsed, error = excluded.error, service = excluded.service, sql_time = excluded.sql_time, api_time = excluded.api_time, json = excluded.json,
      err_key = excluded.err_key, err_title = excluded.err_title, err_at = excluded.err_at, trace = excluded.trace, parent = excluded.parent WHERE name = excluded.name`),
  sql: db.prepare(`INSERT INTO sql_stats VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (name, minute, sql) DO UPDATE SET n = n + excluded.n, total = total + excluded.total, mx = max(mx, excluded.mx)`),
  series: db.prepare('INSERT INTO game_series VALUES (?, ?, ?)'),
  url: db.prepare('INSERT INTO url_checks VALUES (?, ?, ?, ?, ?, ?)'),
  item: db.prepare('INSERT INTO game_items VALUES (?, ?, ?, ?)'),
  rum: db.prepare('INSERT INTO rum (app, t, type, name, page, ms, ok, sid, browser, os, device, pv, trace, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  rumVitals: db.prepare("UPDATE rum SET json = ? WHERE pv = ? AND type = 'page'"),
  link: db.prepare('INSERT OR REPLACE INTO tx_links VALUES (?, ?, ?, ?)'),
  txKeep: db.prepare('UPDATE tx SET json = ? WHERE id = ? AND json IS NULL'),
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
const OTHER_SQL = '(그 밖)', sqlSeen = new Map(); // 앱|분 -> 본 SQL 들. 1분에 1,000종류를 넘는 나머지는 한 줄로 모은다
function sqlName(name, minute, sql) {
  const k = name + '|' + minute;
  let set = sqlSeen.get(k);
  if (!set) { sqlSeen.set(k, (set = new Set())); if (sqlSeen.size > 2000) sqlSeen.delete(sqlSeen.keys().next().value); }
  if (set.has(sql)) return sql;
  if (set.size >= 1000) return OTHER_SQL;
  set.add(sql);
  return sql;
}
const sqlAgg = new Map(); // "앱|분|SQL" -> {name, minute, sql, target, n, total, mx}
const put = (stmt, ...args) => queue.push([stmt, args.map((v) => (v === undefined ? null : v))]);
const beforeFlush = [], onExit = [], onPurge = []; // 다른 모듈(stats.js 등)이 자기 표를 함께 쓰고 지울 때 여기에 함수를 더한다

const api = {
  file: FILE,
  keepMs: KEEP_MS,
  keepTxMs: KEEP_TX_MS,
  put, beforeFlush, onExit, onPurge, keysOf, purgeOld,

  event: (e) => put(S.event, e.id, e.t, e.level, e.title, e.detail, e.target && e.target.kind, e.target && e.target.name),
  sample: (m) => { markLate('server', m.agent, m.t); put(S.sample, m.agent, m.t, m.cpu, m.memTotal ? (m.memUsed / m.memTotal) * 100 : 0, m.netRx, m.netTx, JSON.stringify(m), ...extra(m)); },
  stat: (name, s) => { markLate('app', name, s.t); put(S.stat, name, s.t, s.tps, s.avg, s.err, s.active); },
  tx(name, x) {
    const detail = x.error || x.elapsed >= SLOW_MS || x.rum || x.trace || Math.random() < 0.1; // 다른 서비스와 이어진 요청도 상세를 남긴다 // 브라우저와 이어진 요청은 상세를 남긴다
    const ek = errKey(x);
    put(S.tx, x.id, name, x.end, x.elapsed, x.error || null, x.service, x.sqlTime, x.apiTime, detail ? JSON.stringify(x) : null, ek && ek.key, ek && ek.title, ek && ek.at, x.trace || null, x.parent || null);
    const minute = Math.floor(x.end / 60000) * 60000;
    for (const st of x.steps) {
      if (st.t !== 'sql') continue;
      const sql = sqlName(name, minute, st.name), key = `${name}|${minute}|${sql}`;
      const a = sqlAgg.get(key) || { name, minute, sql, target: sql === OTHER_SQL ? '' : st.target, n: 0, total: 0, mx: 0 };
      a.n++;
      a.total += st.el;
      a.mx = Math.max(a.mx, st.el);
      sqlAgg.set(key, a);
    }
  },
  // 브라우저 모니터링
  rum: (app, e) => put(S.rum, app, e.t, e.type, e.name, e.page, e.ms, e.ok, e.sid, e.browser, e.os, e.device, e.pv, e.trace, JSON.stringify(e.d || {})),
  rumVitals: (pv, d) => put(S.rumVitals, JSON.stringify(d), pv),
  txKeep: (x) => put(S.txKeep, JSON.stringify(x), x.id), // 상세를 남기지 않은 요청의 상세를 뒤늦게 남긴다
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
  // 배포 버전별 합계 (버전은 방문에 적혀 있다)
  rumReleases(app, from, to) {
    const V = "coalesce(s.rel, '')", J = `FROM rum r JOIN rum_sessions s ON s.app = r.app AND s.sid = r.sid WHERE r.app = ? AND r.t BETWEEN ? AND ?`;
    return {
      sessions: db.prepare(`SELECT ${V} AS rel, count(*) AS sessions, sum(errors > 0) AS errSessions, min(start) AS first, max(last) AS last FROM rum_sessions s WHERE app = ? AND last >= ? AND start <= ? GROUP BY 1 ORDER BY max(last) DESC LIMIT 200`).all(app, from, to),
      events: db.prepare(`SELECT ${V} AS rel, sum(r.type = 'page') AS pv, avg(CASE WHEN r.type = 'page' AND r.ms > 0 THEN r.ms END) AS load, sum(r.type = 'page' AND r.ms > 0) AS loads,
        avg(CASE WHEN r.type = 'page' AND json_extract(r.json, '$.lcp') > 0 AND NOT coalesce(json_extract(r.json, '$.soft'), 0) THEN json_extract(r.json, '$.lcp') END) AS lcp,
        avg(CASE WHEN r.type = 'ajax' THEN r.ms END) AS ajax, sum(r.type = 'ajax') AS calls, sum(r.type = 'ajax' AND NOT coalesce(r.ok, 0)) AS ajaxFail, sum(r.type = 'error') AS errors ${J} AND r.type != 'action' GROUP BY 1`).all(app, from, to),
      kinds: db.prepare(`SELECT ${V} AS rel, r.name AS name, count(*) AS n ${J} AND r.type = 'error' GROUP BY 1, 2`).all(app, from, to),
    };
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
      job: [['job_runs', 'name']],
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
    const since = rolledTo;
    if (upto <= since && !lateRoll.size) return 0;
    api.flush(); // 아직 쓰지 않은 것까지 넣고 줄인다
    const late = [...lateRoll];
    let n = 0;
    db.exec('BEGIN');
    try {
      for (const [, [kind, name, b]] of late) n += Number(rollInto[kind].run(name, b, b + ROLL).changes);
      if (upto > since) {
        for (const kind of ['server', 'app']) for (const [name] of keysOf(RAW[kind], ['name'])) n += Number(rollInto[kind].run(name, since, upto).changes);
        db.prepare("INSERT OR REPLACE INTO settings (key, json) VALUES ('rollTo', ?)").run(String(upto));
      }
      db.exec('COMMIT');
      rolledTo = Math.max(since, upto);
      for (const [k] of late) lateRoll.delete(k);
      return n;
    } catch (e) { db.exec('ROLLBACK'); console.error('장기 보관용 요약 실패: ' + e.message); return 0; }
  },
  rebuild: (kind, name, from = Math.ceil((Date.now() - KEEP_MS) / ROLL + 1) * ROLL, to = rolledTo) => Number(rollInto[kind].run(name, from, to).changes),
  // 예전 버전이 만든 요약에는 디스크 값과 몇 가지가 없다. 원본이 남아 있는 7일 치를 조금씩(한 번에 한 시간) 다시 요약한다.
  refill() {
    if (db.prepare("SELECT 1 FROM _mig WHERE k = 'roll2'").get()) return;
    const start = (Math.ceil((Date.now() - KEEP_MS) / ROLL) + 1) * ROLL, jobs = [];
    for (const kind of ['server', 'app']) for (const [name] of keysOf(RAW[kind], ['name'])) for (let t = start; t < rolledTo; t += 12 * ROLL) jobs.push([kind, name, t, Math.min(t + 12 * ROLL, rolledTo)]);
    const step = () => {
      const j = jobs.pop();
      try { if (j) rollInto[j[0]].run(...j.slice(1)); else db.prepare("INSERT OR REPLACE INTO _mig VALUES ('roll2')").run(); } catch { /* 저장 파일이 잠겨 있으면 다음에 켤 때 다시 */ return; }
      if (j) setTimeout(step, 40).unref();
    };
    step();
  },

  // 보관 기간이 지난 데이터를 지운다
  purge() {
    api.rollup(); // 지우기 전에 먼저 줄여 둔다
    const cut = Date.now() - KEEP_MS;
    const cutTx = Date.now() - KEEP_TX_MS;
    db.exec('BEGIN');
    try {
    db.prepare('DELETE FROM events WHERE t < ?').run(Date.now() - KEEP_LONG_MS); // 알림 기록은 양이 적다. 월간 보고서와 지난 일을 찾아볼 수 있게 오래 둔다
    for (const t of ['server_roll', 'app_roll']) purgeOld(t, ['name'], 't', Date.now() - KEEP_LONG_MS);
    for (const t of ['server_samples', 'app_stats', 'app_rt', 'game_series', 'url_checks']) purgeOld(t, ['name'], 't', cut);
    purgeOld('diag', ['app'], 't', cut); purgeOld('sql_stats', ['name'], 'minute', cut); purgeOld('game_items', ['name', 'kind'], 't', cut);
    purgeOld('tx', ['name'], 't_end', cutTx); purgeOld('rum', ['app'], 't', cut); purgeOld('rum_sessions', ['app'], 'last', cut);
    db.prepare('DELETE FROM replay WHERE t < ?').run(Date.now() - KEEP_REPLAY_MS);
    for (let i = 0; i < 200 && db.prepare('SELECT coalesce(sum(size), 0) AS n FROM replay').get().n > REPLAY_CAP; i++) db.prepare('DELETE FROM replay WHERE id IN (SELECT id FROM replay ORDER BY id LIMIT 200)').run();
    db.prepare('DELETE FROM tx_links WHERE t < ?').run(cutTx);
    for (const f of onPurge) f();
    db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); console.error('오래된 기록 지우기 실패 (다음에 다시 합니다): ' + e.message); }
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
      ? { ...JSON.parse(r.json), agent: r.name }
      : { id: r.id, agent: r.name, service: r.service, start: r.t_end - r.elapsed, end: r.t_end, elapsed: r.elapsed, error: r.error, sqlTime: r.sql_time, sqlCount: 0, apiTime: r.api_time, steps: [], sampledOut: true };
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
    // 원본(초 단위)이 지워진 옛 구간이 걸쳐 있거나, 한 칸이 5분에 가까운 긴 기간이면 5분 평균으로 줄여 둔 표에서 읽는다
    const old = from < Date.now() - KEEP_MS + ROLL || bucket >= 240000;
    if (old && (kind === 'server' || kind === 'app')) {
      const b = Math.max(ROLL, bucket);
      const head = `SELECT CAST(t / ${b} AS INTEGER) * ${b} AS t`, tail = `FROM ${rolledRows(kind)} GROUP BY 1 ORDER BY 1`;
      return (kind === 'server'
        ? db.prepare(`${head}, sum(cpu * n) / sum(n) AS cpu, sum(mem * n) / sum(n) AS mem, sum(rx * n) / sum(n) AS rx, sum(tx * n) / sum(n) AS tx, avg(gpu) AS gpu, avg(gpuMem) AS gpuMem, avg(disk) AS disk, avg(ioUtil) AS ioUtil ${tail}`)
        : db.prepare(`${head}, sum(reqs) * 1.0 / sum(secs) AS tps, CASE WHEN sum(reqs) > 0 THEN sum(wsum) / sum(reqs) END AS avg, sum(err) AS err, CASE WHEN sum(reqs) > 0 THEN sum(err) * 100.0 / sum(reqs) END AS errRate, sum(active * secs) / sum(secs) AS active ${tail}`)
      ).all(name, from, to, rolledTo);
    }
    if (kind === 'server') {
      return db
        .prepare(`SELECT CAST(t / ? AS INTEGER) * ? AS t, avg(cpu) AS cpu, avg(mem) AS mem, avg(rx) AS rx, avg(tx) AS tx,
          avg(${col('gpu')}) AS gpu, avg(${col('gpuMem')}) AS gpuMem, avg(${col('disk')}) AS disk, avg(${col('io')}) AS ioUtil
          FROM server_samples WHERE name = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1`)
        .all(bucket, bucket, name, from, to);
    }
    return db
      .prepare(`SELECT CAST(t / ? AS INTEGER) * ? AS t, sum(tps) * 1.0 / count(DISTINCT ${SEC}) AS tps, CASE WHEN sum(tps) > 0 THEN sum(avg * tps) / sum(tps) END AS avg, sum(err) AS err,
        CASE WHEN sum(tps) > 0 THEN sum(err) * 100.0 / sum(tps) END AS errRate, sum(active) * 1.0 / count(DISTINCT ${SEC}) AS active
        FROM app_stats WHERE name = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1`)
      .all(bucket, bucket, name, from, to);
  },

  // 과거 구간의 요약 숫자와 분포도용 점. 요청이 많으면 에러·느린 요청은 모두 남기고 나머지는 고르게 솎는다.
  appRange(name, from, to, apdexT) {
    const st = api.appTotals(name, from, to);
    const tx = api.txCount(name, from, to);
    // 요청이 아주 많으면 만족도(Apdex)는 고르게 뽑은 3만 건으로 셈한다. 건수와 실패는 언제나 모두 센다.
    const part = Math.max(1, Math.ceil(tx.n / 30000));
    const sat = db
      .prepare(`SELECT count(*) AS n, sum(error IS NULL AND elapsed <= ?) AS sat, sum(error IS NULL AND elapsed > ? AND elapsed <= ?) AS tol FROM tx INDEXED BY tx_i WHERE name = ? AND t_end BETWEEN ? AND ?${part > 1 ? ` AND ${MIX} % ${part} = 0` : ''}`)
      .get(apdexT, apdexT, apdexT * 4, name, from, to);
    const COLS = 'id, t_end, elapsed, error IS NOT NULL AS err, service, sql_time, api_time';
    const row = (r) => [r.id, r.t_end, r.elapsed, r.err, r.service, r.sql_time, r.api_time];
    const every = Math.max(1, Math.ceil(tx.n / 3500));
    let points;
    if (every === 1) points = db.prepare(`SELECT ${COLS} FROM tx INDEXED BY tx_i WHERE name = ? AND t_end BETWEEN ? AND ? ORDER BY t_end`).all(name, from, to).map(row);
    else {
      // 갈래마다 고르게 솎아 모은다. (앞에서부터 잘라 담으면 요청이 많을 때 기간의 뒤쪽이 통째로 빠진다)
      const got = new Map();
      const pick = (sql, n, want) => { const k = Math.max(1, Math.ceil(n / want)); for (const r of db.prepare(`SELECT ${COLS} FROM tx ${sql} AND ${MIX} % ${k} = 0`).all(name, from, to)) got.set(r.id, row(r)); };
      const slowN = db.prepare('SELECT count(*) AS n FROM tx INDEXED BY tx_el WHERE name = ? AND t_end BETWEEN ? AND ? AND elapsed >= ' + SLOW_MS * 3).get(name, from, to).n;
      pick('INDEXED BY tx_i WHERE name = ? AND t_end BETWEEN ? AND ?', tx.n, 3000);
      if (tx.f) pick('INDEXED BY tx_err WHERE name = ? AND t_end BETWEEN ? AND ? AND error IS NOT NULL', tx.f, 1500);
      if (slowN) pick(`INDEXED BY tx_el WHERE name = ? AND t_end BETWEEN ? AND ? AND elapsed >= ${SLOW_MS * 3}`, slowN, 1500);
      points = [...got.values()].sort((a, b) => a[1] - b[1]);
    }
    const slow = db.prepare(`SELECT ${COLS} FROM tx INDEXED BY ${tx.n > 20000 ? 'tx_el' : 'tx_i'} WHERE name = ? AND t_end BETWEEN ? AND ? ORDER BY elapsed DESC LIMIT 6`).all(name, from, to).map(row);
    return {
      from, to,
      sum: { reqs: st.reqs, secs: st.secs, avg: st.avg, errs: st.err, tx: tx.n, txFail: tx.f, apdex: sat.n ? ((sat.sat || 0) + (sat.tol || 0) / 2) / sat.n : null, txFirst: tx.first || null },
      points, slow, sampled: every > 1, every,
    };
  },

  // 기간의 합계. 하루가 넘거나 원본이 지워진 옛 구간이 걸치면 5분 요약에서 읽는다 (빠르고, 오래전 것도 들어간다)
  appTotals(name, from, to) {
    const long = to - from > 86400000 || from < Date.now() - KEEP_MS + ROLL;
    const r = long
      ? db.prepare(`SELECT sum(reqs) AS reqs, sum(wsum) AS w, sum(err) AS err, sum(secs) AS secs, max(coalesce(peak, reqs / secs)) AS peak, sum(coalesce(mins, 5)) AS mins FROM ${rolledRows('app')}`).get(name, from, to, rolledTo)
      : db.prepare(`SELECT sum(tps) AS reqs, sum(avg * tps) AS w, sum(err) AS err, count(DISTINCT ${SEC}) AS secs, max(tps) AS peak, count(DISTINCT ${MINUTE}) AS mins FROM app_stats WHERE name = ? AND t BETWEEN ? AND ?`).get(name, from, to);
    return { reqs: r.reqs || 0, err: r.err || 0, secs: r.secs || 0, mins: r.mins || 0, peak: r.peak || 0, avg: r.reqs ? r.w / r.reqs : 0 };
  },
  serverTotals(name, from, to) {
    return db.prepare(`SELECT sum(cpu * n) / sum(n) AS cpu, max(cpuMax) AS cpuMax, sum(mem * n) / sum(n) AS mem, max(coalesce(memMax, mem)) AS memMax, sum(n) AS n, sum(coalesce(mins, 5)) AS mins FROM ${rolledRows('server')}`).get(name, from, to, rolledTo);
  },
  // 요청 건수 · 실패 건수 · 가장 이른 것: 색인만 읽어 수십만 건이어도 바로 나온다
  txCount(name, from, to) {
    const a = db.prepare('SELECT count(*) AS n, min(t_end) AS first FROM tx INDEXED BY tx_i WHERE name = ? AND t_end BETWEEN ? AND ?').get(name, from, to);
    const b = db.prepare('SELECT count(*) AS n FROM tx INDEXED BY tx_err WHERE name = ? AND t_end BETWEEN ? AND ? AND error IS NOT NULL').get(name, from, to);
    return { n: a.n || 0, f: b.n || 0, first: a.first };
  },
  // 기능별 "느린 5%" 값을 고르게 뽑은 4만 건으로 어림한다. 뽑힌 것이 20건이 안 되는 기능은 알 수 없음(null)으로 둔다.
  p95s(name, from, to, n) {
    const by = new Map();
    for (const r of db.prepare(`SELECT service, elapsed FROM tx INDEXED BY tx_i WHERE name = ? AND t_end BETWEEN ? AND ? AND ${MIX} % ${Math.max(1, Math.ceil(n / 40000))} = 0`).all(name, from, to)) { const a = by.get(r.service); if (a) a.push(r.elapsed); else by.set(r.service, [r.elapsed]); }
    return new Map([...by].filter(([, a]) => a.length >= 20).map(([k, a]) => [k, a.sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * 0.95))]]));
  },

  // light: 요청이 많아 하나하나 세면 오래 걸릴 때 (기능별 합계는 부르는 쪽이 1분 합계로 만든다)
  appStats(name, from, to, light) {
    const services = light ? [] : db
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
      .map((q) => ({ ...q, avg: q.total / q.count }))
      .sort((a, b) => (a.sql === OTHER_SQL) - (b.sql === OTHER_SQL)); // 여럿을 모은 줄은 맨 뒤에
    const errors = db
      .prepare(`SELECT COALESCE(err_key, error) AS key, max(error) AS message, COALESCE(max(err_title), max(error)) AS title, max(err_at) AS at, count(DISTINCT error) AS variants,
          count(*) AS count, min(t_end) AS first, max(t_end) AS last, max(service) AS service, count(DISTINCT service) AS services
        FROM tx INDEXED BY tx_err WHERE name = ? AND t_end BETWEEN ? AND ? AND error IS NOT NULL GROUP BY COALESCE(err_key, error) ORDER BY count DESC LIMIT 30`)
      .all(name, from, to);
    return { from, to, total: services.reduce((n, s) => n + s.count, 0), services, sqls, errors };
  },

  // 조건에 맞는 전체를 대상으로 정렬하고, 그중 한 쪽(offset부터 limit건)만 돌려준다
  searchTx(name, from, to, { service, min, onlyErr, errKey: ek, limit, offset = 0, sort = 'slow' }) {
    let where = 'name = ? AND t_end BETWEEN ? AND ?';
    const args = [name, from, to];
    if (min > 0) { where += ' AND elapsed >= ?'; args.push(min); }
    if (service) {
      where += ' AND service = ?';
      args.push(service);
    }
    if (onlyErr) where += ' AND error IS NOT NULL';
    if (ek) {
      where += ' AND COALESCE(err_key, error) = ?';
      args.push(ek);
    }
    const plain = !service && !onlyErr && !ek && !(min > 0), c = plain ? api.txCount(name, from, to) : null;
    const big = !!c && c.n > 20000; // 조건 없이 아주 많을 때는 색인만으로 센다
    const sum = big
      ? { n: c.n, f: c.f, mx: (db.prepare(`SELECT elapsed AS mx FROM tx INDEXED BY tx_el WHERE ${where} ORDER BY elapsed DESC LIMIT 1`).get(...args) || {}).mx }
      : db.prepare(`SELECT count(*) AS n, sum(error IS NOT NULL) AS f, max(elapsed) AS mx FROM tx${onlyErr ? ' INDEXED BY tx_err' : ''} WHERE ${where}`).get(...args);
    const total = sum.n;
    const order = { slow: 'elapsed DESC', recent: 't_end DESC', svc: 'service ASC, elapsed DESC', fail: '(error IS NOT NULL) DESC, elapsed DESC' }[sort] || 'elapsed DESC';
    const rows = db
      .prepare(`SELECT id, t_end, elapsed, error IS NOT NULL AS err, service, sql_time, api_time FROM tx${onlyErr ? ' INDEXED BY tx_err' : big && order === 'elapsed DESC' ? ' INDEXED BY tx_el' : big && order === 't_end DESC' ? ' INDEXED BY tx_i' : ''} WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...args, limit, offset)
      .map((r) => [r.id, r.t_end, r.elapsed, r.err, r.service, r.sql_time, r.api_time]);
    return { total, fails: sum.f || 0, max: sum.mx || 0, rows };
  },

  services: (name, from, to) => db.prepare('SELECT DISTINCT service FROM tx WHERE name = ? AND t_end BETWEEN ? AND ? ORDER BY 1').all(name, from, to).map((r) => r.service),

  info() {
    const size = ['', '-wal'].reduce((n, ext) => n + (fs.existsSync(FILE + ext) ? fs.statSync(FILE + ext).size : 0), 0);
    const one = (sql) => db.prepare(sql).get();
    const oldest = (tables) => { let v = null; for (const t of tables) for (const [name] of keysOf(t, ['name'])) { const x = db.prepare(`SELECT min(t) AS t FROM ${t} WHERE name = ?`).get(name).t; if (x != null && (v == null || x < v)) v = x; } return v; };
    return {
      file: FILE,
      size,
      keepDays: KEEP_MS / 86400000,
      keepTxHours: KEEP_TX_MS / 3600000,
      keepLongDays: KEEP_LONG_MS / 86400000,
      oldestLong: oldest(['server_roll', 'app_roll']),
      oldest: oldest(['server_samples', 'app_stats']),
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
api.refill();
onExit.push(() => { if (lateRoll.size) api.rollup(); });
setInterval(() => api.rollup(), ROLL).unref();
api.db = db; // 따로 떨어진 모듈(로그 등)이 자기 테이블을 만들 때 쓴다
module.exports = api;
