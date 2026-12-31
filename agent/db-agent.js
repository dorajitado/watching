// Watching DB 에이전트: 데이터베이스에 직접 접속해 안쪽 상태를 수집한다.
//   - 접속 수, 초당 쿼리, 캐시 적중률, 락 대기 등 내부 지표 (5초마다)
//   - 지금 붙어 있는 세션과, 누가 누구를 막고 있는지 (락 대기 관계)
//   - 오래 도는 쿼리 (기본 1초 이상) → "느린 쿼리"로 기록. 1초마다 세션을 살펴 찾으므로 1~2초짜리는 놓칠 수 있다.
//   - 대시보드의 요청에 따라: 실행 계획 보기(EXPLAIN), 쿼리 취소 · 세션 끊기
//   - 실행 중인 세션이 무엇을 기다리는지 (대기 이벤트), 복제 상태와 지연 (5초마다)
//   - 테이블 · 인덱스 통계 (큰 테이블, 전체를 훑는 테이블, 안 쓰는 인덱스)와 문장 통계 (1초보다 짧은 쿼리까지) — 60초마다
//
// 지원: PostgreSQL (pg 드라이버), MySQL · MariaDB (mysql2 드라이버). 드라이버는 이 파일을 실행하는 곳에 설치돼 있어야 한다.
//
// 설정 (환경 변수 또는 watching.conf)
//   WATCHING_DBS   이름=접속주소 를 쉼표로 나열.  예: shop-db=postgres://monitor:비밀번호@db:5432/shop,points-db=mysql://monitor:비밀번호@mysql:3306/points
//                  MySQL 8 은 TLS 접속을 권한다: 주소 끝에 ?ssl={"rejectUnauthorized":true} (사설 인증서면 false). TLS 없이 "RSA public key" 에러가 나면 화면에 방법이 나온다.
//   WATCHING_URL / WATCHING_KEY   수집 서버 주소와 프로젝트 키
//   WATCHING_CA                   수집 서버가 자체 서명 인증서(HTTPS)를 쓸 때, 그 인증서 파일(PEM) 경로. watching.conf 의 "ca" 도 된다
//   WATCHING_DB_SLOW_MS   이 시간 넘게 도는 쿼리를 느린 쿼리로 기록 (기본 1000)
//   WATCHING_DB_CONTROL=0   쿼리 취소 · 세션 끊기 요청을 받지 않는다 (실행 계획 보기는 계속 된다)
//
// 권한: 읽기 전용 모니터링 계정이면 충분하다. 권한이 모자라면 보이는 것만 보내고, 무엇이 빠졌는지 화면에 알려 준다.
//   PostgreSQL  GRANT pg_monitor TO 계정;                       -- 다른 사용자의 세션 · 복제 상태
//               (문장 통계는 pg_stat_statements 확장이 켜져 있을 때만)
//   MySQL       GRANT PROCESS, REPLICATION CLIENT ON *.* TO 계정;   -- 다른 사용자의 세션 · 열린 트랜잭션 · 복제 상태
//               GRANT REFERENCES ON *.* TO 계정;                    -- 테이블의 이름과 크기 (내용은 읽지 못한다)
//               GRANT SELECT ON mysql.innodb_index_stats TO 계정;   -- (선택) 안 쓰는 인덱스의 크기
//               GRANT SELECT ON performance_schema.* TO 계정;       -- 락 관계(누가 누구를 막는지, 테이블 구조 변경 포함) · 테이블/인덱스 사용 통계 · 문장 통계
// 쿼리 취소 · 세션 끊기를 쓰려면 PostgreSQL pg_signal_backend 역할(슈퍼유저의 세션은 슈퍼유저만 가능), MySQL CONNECTION_ADMIN(또는 SUPER) 권한이 더 필요하다.
const fs = require('node:fs');
const path = require('node:path');
const AGENT_V = (() => { try { return require('node:crypto').createHash('sha1').update(require('node:fs').readFileSync(__filename, 'utf8').replace(/\r\n/g, '\n')).digest('hex').slice(0, 7); } catch { return ''; } })(); // 에이전트의 버전 (파일의 지문)

let conf = {};
try { conf = JSON.parse(fs.readFileSync(process.env.WATCHING_CONF || path.join(__dirname, 'watching.conf'), 'utf8').replace(/^\uFEFF/, '')); } catch {}
// 수집 서버를 두 대로 운영하면 주소를 쉼표로 여럿 적는다. 지금 주소가 받지 못하면(연결 실패 · 5xx) 다음 주소로 넘어간다.
// 수집 서버가 짝의 주소(peers)를 알려 주면 목록에 더하므로, 보통은 하나만 적어도 된다.
const URLS = String(process.env.WATCHING_URL || conf.collector || 'http://127.0.0.1:7700').split(',').map((u) => u.trim().replace(/\/$/, '')).filter(Boolean);
let urlAt = 0;
async function toCollector(path, opt) {
  const at = urlAt;
  const learn = (list) => { for (const u of (Array.isArray(list) ? list : []).slice(0, 4)) if (/^https?:\/\/[^\s,]+$/.test(u) && !URLS.includes(u) && URLS.length < 6) URLS.push(u); };
  const turn = (to) => { if (urlAt === at) urlAt = to && URLS.includes(to) && URLS.indexOf(to) !== at ? URLS.indexOf(to) : (at + 1) % URLS.length; }; // 여러 건이 함께 실패해도 한 칸만 넘어간다
  try {
    const r = await callCollector(URLS[at] + path, opt);
    const text = await r.text();
    if (r.status >= 500) {
      let active = '';
      try { if (r.status === 503) { active = JSON.parse(text).active; learn([active]); } } catch { /* 대기 서버의 답이 아니다 */ }
      turn(active); // 대기 서버가 주 서버의 주소를 알려 주면 바로 그리로 간다
    }
    else if (path === '/ingest' && text.includes('"peers"')) {
      try { learn(JSON.parse(text).peers); } catch { /* 주소가 아닌 답은 넘어간다 */ }
    }
    return { ok: r.ok, status: r.status, text: async () => text, json: async () => JSON.parse(text) };
  } catch (e) { turn(); throw e; }
}
const KEY = process.env.WATCHING_KEY || conf.key || '';
const SLOW_MS = Math.max(100, Number(process.env.WATCHING_DB_SLOW_MS || conf.dbSlowMs || 1000));
const CONTROL = process.env.WATCHING_DB_CONTROL !== '0';
const hostOf = (u) => { try { return new URL(u).hostname.slice(0, 120); } catch { return ''; } }; // 접속한 주소. 계정 · 비밀번호는 보내지 않는다
const LIST = (process.env.WATCHING_DBS ? process.env.WATCHING_DBS.split(/,(?=[^,=:/@]+=\s*\w+:\/\/)/) : Array.isArray(conf.dbs) ? conf.dbs : [])
  .map((s) => String(s).trim()).filter(Boolean)
  .map((s) => { const i = s.indexOf('='); return i > 0 ? { name: s.slice(0, i).trim(), url: s.slice(i + 1).trim() } : null; })
  .filter(Boolean);
if (!LIST.length) {
  console.error('[watching] 모니터링할 DB 가 없습니다. WATCHING_DBS="이름=postgres://계정:비밀번호@호스트:5432/DB이름" 처럼 정해 주세요.');
  process.exit(1);
}

// 수집 서버 호출. 수집 서버가 자체 서명 인증서를 쓰면 그 인증서 파일을 WATCHING_CA 로 알려 준다 (서버 에이전트와 같은 설정).
// (공인 인증서면 아무 설정 없이 https:// 주소만 적으면 된다)
let CA = null;
try {
  const caFile = process.env.WATCHING_CA || conf.ca || '';
  if (caFile) CA = require('node:fs').readFileSync(caFile);
} catch (e) {
  console.error(`[watching] 인증서 파일을 읽을 수 없습니다: ${e.message}`);
}
function callCollector(url, { method = 'GET', headers = {}, body, timeout = 10000 } = {}) {
  if (!CA || !url.startsWith('https:')) return fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeout) });
  return new Promise((resolve, reject) => {
    const req = require('node:https').request(url, { method, headers, ca: CA, timeout }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => text, json: async () => JSON.parse(text) }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}
const post = (body) =>
  toCollector('/ingest', { method: 'POST', headers: { 'content-type': 'application/json', 'x-watching-key': KEY }, body: JSON.stringify(body), timeout: 8000 });
const cut = (s, n) => (s == null ? '' : String(s).replace(/\s+/g, ' ').trim().slice(0, n));
const num = (v) => Number(v) || 0;
// 문장 통계에서 이 에이전트(와 다른 모니터링 도구)가 DB 상태를 보려고 던진 조회는 뺀다
const OWN_PG = /\bpg_stat_|\bpg_is_in_recovery\b|\bpg_database_size\b|\bpg_extension\b|\bpg_blocking_pids\b|\bpg_roles\b|\bpg_settings\b|\bpg_locks\b|^(BEGIN|COMMIT|ROLLBACK)$|\bset statement_timeout\b/i;
const OWN_MY = /information_schema|performance_schema|`sys` ?\.|^SHOW (GLOBAL )?(STATUS|VARIABLES|REPLICA STATUS|SLAVE STATUS)|@@`?max_connections/i;
const Q_TIMEOUT = 8000; // DB 가 응답 없이 멈춰도 에이전트가 같이 멈추지 않게, 모든 쿼리에 시간 제한을 둔다
const denied = (e) => /denied|permission|privilege/i.test(`${e && e.code} ${e && e.message}`);
// 권한이 없어 실패한 조회는 매초 다시 두드리지 않고 1분 뒤에 다시 해 본다
function gate() {
  const until = new Map();
  return async (key, fn, fallback) => {
    if ((until.get(key) || 0) > Date.now()) return fallback;
    try { const r = await fn(); until.delete(key); return r; } catch (e) {
      if (e && e.lost) throw e; // 연결이 끊긴 것은 권한 문제가 아니다 → 접속 불가로 처리
      until.set(key, Date.now() + 60000);
      return fallback;
    }
  };
}
// 실행 계획은 읽기만 하는 문장에만 뜬다 (EXPLAIN 자체는 실행하지 않지만, 안전하게 한 번 더 막는다)
const explainable = (sql) => /^\s*(select|with|insert|update|delete|values|table)\b/i.test(sql) && !/;\s*\S/.test(sql);

// 사람이 볼 만한 설정만 가져온다 (비밀번호 · 경로가 든 설정은 넣지 않는다)
const PG_PARAMS = ['max_connections', 'shared_buffers', 'effective_cache_size', 'work_mem', 'maintenance_work_mem', 'wal_buffers', 'max_wal_size', 'min_wal_size', 'checkpoint_timeout', 'checkpoint_completion_target', 'random_page_cost', 'effective_io_concurrency', 'max_worker_processes', 'max_parallel_workers', 'max_parallel_workers_per_gather', 'autovacuum', 'autovacuum_max_workers', 'autovacuum_naptime', 'autovacuum_vacuum_scale_factor', 'autovacuum_analyze_scale_factor', 'statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout', 'deadlock_timeout', 'log_min_duration_statement', 'log_lock_waits', 'track_io_timing', 'wal_level', 'synchronous_commit', 'fsync', 'full_page_writes', 'max_replication_slots', 'max_wal_senders', 'hot_standby', 'ssl', 'timezone', 'default_transaction_isolation', 'shared_preload_libraries', 'jit', 'temp_file_limit'];
const MY_PARAMS = ['max_connections', 'innodb_buffer_pool_size', 'innodb_buffer_pool_instances', 'innodb_log_file_size', 'innodb_redo_log_capacity', 'innodb_log_buffer_size', 'innodb_flush_log_at_trx_commit', 'sync_binlog', 'innodb_flush_method', 'innodb_io_capacity', 'innodb_io_capacity_max', 'innodb_lock_wait_timeout', 'innodb_deadlock_detect', 'innodb_print_all_deadlocks', 'innodb_file_per_table', 'innodb_read_io_threads', 'innodb_write_io_threads', 'thread_cache_size', 'table_open_cache', 'tmp_table_size', 'max_heap_table_size', 'sort_buffer_size', 'join_buffer_size', 'read_buffer_size', 'max_allowed_packet', 'wait_timeout', 'interactive_timeout', 'max_execution_time', 'slow_query_log', 'long_query_time', 'log_bin', 'binlog_format', 'binlog_expire_logs_seconds', 'gtid_mode', 'read_only', 'super_read_only', 'transaction_isolation', 'character_set_server', 'collation_server', 'time_zone', 'performance_schema', 'query_cache_size', 'query_cache_type', 'sql_mode', 'lower_case_table_names'];
const MY_BYTES = new Set(['innodb_buffer_pool_size', 'innodb_log_file_size', 'innodb_redo_log_capacity', 'innodb_log_buffer_size', 'tmp_table_size', 'max_heap_table_size', 'sort_buffer_size', 'join_buffer_size', 'read_buffer_size', 'max_allowed_packet', 'query_cache_size']);
const size = (b) => { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1024 && i < 4) { b /= 1024; i++; } return `${Math.round(b * 10) / 10}${u[i]}`; };
// PostgreSQL 은 "8kB 단위로 16384" 처럼 알려 준다. 읽기 쉬운 크기 · 시간으로 바꾼다
function pgValue(v, unit) {
  const m = /^(\d*)(B|kB|MB|GB)$/.exec(unit || ''), n = Number(v);
  if (n < 0) return cut(v, 200);
  if (m && Number.isFinite(n)) return size(n * (Number(m[1]) || 1) * { B: 1, kB: 1024, MB: 1048576, GB: 1073741824 }[m[2]]);
  if (unit === 'ms' && Number.isFinite(n)) return n && n % 1000 === 0 ? `${n / 1000}초` : `${n}ms`;
  if (unit === 's' && Number.isFinite(n)) return n && n % 60 === 0 ? `${n / 60}분` : `${n}초`;
  if (unit === 'min') return `${v}분`;
  return cut(v, 200) + (unit ? ` ${unit}` : '');
}

// ---------- PostgreSQL ----------
function postgres(db) {
  const { Client } = require('pg');
  let c = null;
  let prev = null;
  let prevStmt = null;
  let own = null; // DB 에 정해진 statement_timeout (이 접속에서 바꾸기 전의 값)
  const limits = new Set(); // 권한이 모자라 못 보는 것
  const soft = gate();
  const connect = async () => {
    if (c) return c;
    const n = new Client({ connectionString: db.url, application_name: 'watching-db-agent', connectionTimeoutMillis: 5000, query_timeout: Q_TIMEOUT });
    n.on('error', () => { if (c === n) c = null; });
    try { await n.connect(); } catch (e) { n.end().catch(() => {}); throw e; } // 실패한 연결의 소켓을 남기지 않는다
    // 에이전트 자신의 쿼리에만 시간 제한을 건다. 그 전에 DB 에 원래 정해진 값을 읽어 둔다 (설정 화면에 우리가 건 값이 나오지 않게)
    try { [own] = (await n.query("SELECT setting, unit, source, boot_val FROM pg_settings WHERE name = 'statement_timeout'")).rows; await n.query('SET statement_timeout = 5000'); } catch (e) { n.end().catch(() => {}); throw e; }
    c = n;
    return c;
  };
  const q = async (sql, args) => {
    const n = await connect();
    try { return (await n.query(sql, args)).rows; } catch (e) {
      // SQL 에러(코드가 5자리)는 연결이 멀쩡한 것. 그 밖의 에러(응답 없음 · 끊김)는 연결을 버리고 다음 번에 새로 맺는다
      if (!e || !/^[0-9A-Z]{5}$/.test(String(e.code || '')) || /^(57P0[123]|08)/.test(String(e.code))) {
        if (c === n) c = null;
        n.end().catch(() => {});
        if (e && typeof e === 'object') e.lost = true;
      }
      throw e;
    }
  };
  return {
    engine: 'postgresql',
    async collect(light) {
      if (light) return { sessions: await this.sessions() };
      const [d] = await q(`SELECT numbackends, xact_commit, xact_rollback, blks_read, blks_hit, tup_returned, tup_fetched, tup_inserted, tup_updated, tup_deleted, deadlocks, temp_bytes, temp_files,
        pg_database_size(datname) AS size, current_setting('max_connections')::int AS max_conn, current_setting('server_version') AS version, datname
        FROM pg_stat_database WHERE datname = current_database()`);
      const sessions = await this.sessions();
      const now = Date.now();
      const m = { conn: num(d.numbackends), maxConn: num(d.max_conn), size: num(d.size) };
      if (prev) {
        const dt = Math.max(0.5, (now - prev.t) / 1000);
        const diff = (k) => Math.max(0, num(d[k]) - num(prev.d[k]));
        m.tps = (diff('xact_commit') + diff('xact_rollback')) / dt;
        m.rollback = diff('xact_rollback') / dt;
        const hit = diff('blks_hit'), read = diff('blks_read');
        m.hit = hit + read > 0 ? (hit / (hit + read)) * 100 : null;
        m.rowsRead = (diff('tup_returned') + diff('tup_fetched')) / dt;
        m.rowsWrite = (diff('tup_inserted') + diff('tup_updated') + diff('tup_deleted')) / dt;
        m.deadlocks = diff('deadlocks');
        m.tempBytes = diff('temp_bytes') / dt;
        m.tempFiles = diff('temp_files');
      }
      prev = { t: now, d };
      const [me] = await soft('role', () => q("SELECT (rolsuper OR pg_has_role(current_user, 'pg_read_all_stats', 'MEMBER')) AS ok FROM pg_roles WHERE rolname = current_user"), [{ ok: true }]);
      if (me && me.ok === false) limits.add('process'); else limits.delete('process');
      return { version: `PostgreSQL ${d.version}`, dbname: d.datname, m, sessions, repl: await this.repl(), limits: [...limits] };
    },
    // 복제: 이 서버가 복제본인지(원본을 따라가는 중), 이 서버를 따라오는 복제본이 있는지
    async repl() {
      try {
        const [r] = await q(`SELECT pg_is_in_recovery() AS rec,
          CASE WHEN NOT pg_is_in_recovery() THEN NULL WHEN pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() THEN 0
            ELSE EXTRACT(EPOCH FROM (now() - pg_last_xact_replay_timestamp())) END AS lag_s`);
        if (r.rec) {
          // 원본과의 연결 상태 (권한이 없으면 비어 보인다)
          const [w] = await soft('walrcv', () => q('SELECT status, sender_host FROM pg_stat_wal_receiver'), [{ status: '', sender_host: '' }]);
          return { role: 'replica', lagSec: r.lag_s == null ? null : Math.max(0, num(r.lag_s)), source: w ? cut(w.sender_host, 80) : '', io: w ? cut(w.status, 20) : 'stopped', replicas: [] };
        }
        const reps = await q(`SELECT application_name, client_addr::text AS client, state, sync_state, EXTRACT(EPOCH FROM replay_lag) AS lag_s,
          pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS lag_bytes FROM pg_stat_replication`);
        return {
          role: reps.length ? 'primary' : 'none',
          replicas: reps.slice(0, 20).map((x) => ({ name: cut(x.application_name, 60), client: cut(x.client, 60), state: cut(x.state, 20), sync: cut(x.sync_state, 20), lagSec: x.lag_s == null ? null : Math.max(0, num(x.lag_s)), lagBytes: x.lag_bytes == null ? null : Math.max(0, num(x.lag_bytes)) })),
        };
      } catch (e) {
        if (e && e.lost) throw e;
        return { role: 'unknown', error: cut(e.message, 200) };
      }
    },
    // 테이블 · 인덱스 통계와 문장 통계 (60초마다)
    async stats() {
      const out = { tables: [], unused: [], stmts: [], stmtState: 'no-preload', notes: [] };
      const [since] = await q('SELECT EXTRACT(EPOCH FROM stats_reset) * 1000 AS t FROM pg_stat_database WHERE datname = current_database()');
      out.since = since && since.t ? num(since.t) : 0;
      const tables = await q(`SELECT s.schemaname AS sch, s.relname AS name, GREATEST(s.n_live_tup, c.reltuples::bigint) AS n_rows, s.n_tup_ins AS ins, s.n_tup_upd AS upd, s.n_tup_del AS del, EXTRACT(EPOCH FROM GREATEST(s.last_vacuum, s.last_autovacuum)) * 1000 AS vac, EXTRACT(EPOCH FROM GREATEST(s.last_analyze, s.last_autoanalyze)) * 1000 AS ana, pg_total_relation_size(s.relid) AS size, pg_indexes_size(s.relid) AS idx_size,
        s.seq_scan, s.seq_tup_read, COALESCE(s.idx_scan, 0) AS idx_scan, COALESCE(s.idx_tup_fetch, 0) AS idx_rows, s.n_dead_tup
        FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid WHERE s.schemaname !~ '^pg_(toast_)?temp' ORDER BY size DESC LIMIT 100`);
      out.params = await soft('params', async () => (await q('SELECT name, setting, unit, source, boot_val, pending_restart FROM pg_settings WHERE name = ANY($1)', [PG_PARAMS])).map((p) => (p.name === 'statement_timeout' && own ? { ...p, ...own } : p)).map((p) => ({ name: p.name, value: pgValue(p.setting, p.unit), set: !/^(default|override)$/.test(p.source) && p.setting !== p.boot_val, wait: !!p.pending_restart })), []);
      out.tables = tables.map((t) => ({
        name: t.sch === 'public' ? t.name : `${t.sch}.${t.name}`, rows: num(t.n_rows), size: num(t.size), idxSize: num(t.idx_size),
        seqScan: num(t.seq_scan), seqRows: num(t.seq_tup_read), idxScan: num(t.idx_scan), idxRows: num(t.idx_rows), dead: num(t.n_dead_tup),
        ins: num(t.ins), upd: num(t.upd), del: num(t.del), vac: num(t.vac) || null, ana: num(t.ana) || null,
      }));
      // 한 번도 쓰이지 않은 인덱스 (기본 키 · 중복 방지(UNIQUE) 인덱스는 읽지 않아도 역할이 있으므로 뺀다)
      const unused = await q(`SELECT s.schemaname AS sch, s.relname AS tbl, s.indexrelname AS name, pg_relation_size(s.indexrelid) AS size
        FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid
        WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary AND s.schemaname !~ '^pg_(toast_)?temp' ORDER BY 4 DESC LIMIT 50`);
      out.unused = unused.map((x) => ({ table: x.sch === 'public' ? x.tbl : `${x.sch}.${x.tbl}`, name: x.name, size: num(x.size) }));
      // 문장 통계: pg_stat_statements 확장이 이미 켜져 있을 때만
      try {
        const [e] = await q("SELECT (SELECT COUNT(*) FROM pg_extension WHERE extname = 'pg_stat_statements') AS ext, current_setting('shared_preload_libraries') AS pre");
        const pre = /pg_stat_statements/.test(e.pre || '');
        if (!num(e.ext)) out.stmtState = pre ? 'no-ext' : 'no-preload';
        else {
          const sel = (total, avg, max, dev) => `SELECT s.queryid::text AS id, s.query, s.calls, s.${total} AS total_ms, s.${avg} AS avg_ms, s.${max} AS max_ms, s.rows, s.${dev} AS dev_ms, s.shared_blks_hit AS hit, s.shared_blks_read AS disk, s.temp_blks_written AS tmp, pg_get_userbyid(s.userid) AS usr
            FROM pg_stat_statements s WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) ORDER BY s.${total} DESC LIMIT 80`;
          let rows;
          try { rows = await q(sel('total_exec_time', 'mean_exec_time', 'max_exec_time', 'stddev_exec_time')); } catch (e2) {
            if (e2.lost || e2.code !== '42703') throw e2;
            rows = await q(sel('total_time', 'mean_time', 'max_time', 'stddev_time')); // PostgreSQL 12 이하
          }
          const now = Date.now();
          const cur = new Map();
          out.stmts = rows.filter((x) => !OWN_PG.test(x.query || '')).slice(0, 50).map((x) => {
            const k = x.id || x.query;
            const o = prevStmt && prevStmt.map.get(k);
            cur.set(k, { calls: num(x.calls), ms: num(x.total_ms) });
            return {
              sql: cut(x.query, 600), calls: num(x.calls), totalMs: num(x.total_ms), avgMs: num(x.avg_ms), maxMs: num(x.max_ms), rows: num(x.rows), devMs: num(x.dev_ms), disk: num(x.disk), hitPct: num(x.hit) + num(x.disk) > 0 ? (num(x.hit) / (num(x.hit) + num(x.disk))) * 100 : null, tmp: num(x.tmp), user: cut(x.usr, 60),
              dCalls: o ? Math.max(0, num(x.calls) - o.calls) : null, dMs: o ? Math.max(0, num(x.total_ms) - o.ms) : null,
            };
          });
          out.stmtSec = prevStmt ? Math.round((now - prevStmt.t) / 1000) : 0;
          prevStmt = { t: now, map: cur };
          out.stmtState = 'ok';
        }
      } catch (e) {
        if (e && e.lost) throw e;
        out.stmtState = !/pg_stat_statements must be loaded/i.test(e.message) ? 'error' : 'no-preload';
        out.stmtError = cut(e.message, 200);
      }
      return out;
    },
    async sessions() {
      const sess = await q(`SELECT pid, usename, application_name, client_addr::text AS client, state, wait_event_type, wait_event,
        EXTRACT(EPOCH FROM (now() - query_start)) * 1000 AS run_ms, EXTRACT(EPOCH FROM (now() - xact_start)) * 1000 AS xact_ms,
        EXTRACT(EPOCH FROM query_start) * 1000 AS started, EXTRACT(EPOCH FROM backend_start) * 1000 AS since, EXTRACT(EPOCH FROM state_change) * 1000 AS changed, datname, client_port, query, pg_blocking_pids(pid) AS blocked_by
        FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`);
      // 무엇을 놓고 기다리나: 기다리는 세션이 있을 때만 락 목록을 본다. 행 락은 "상대의 트랜잭션이 끝나기"를 기다리는 모양이라, 함께 쥔 tuple 락에서 테이블을 찾는다
      const stuck = sess.filter((s) => s.wait_event_type === 'Lock').map((s) => s.pid);
      const locks = stuck.length ? await soft('pglocks', () => q(`SELECT w.pid, w.locktype, w.mode, COALESCE(w.relation, t.relation)::regclass::text AS rel, (SELECT h.mode FROM pg_locks h WHERE h.granted AND h.pid = ANY(pg_blocking_pids(w.pid)) AND h.relation = COALESCE(w.relation, t.relation) ORDER BY CASE WHEN h.mode LIKE '%Exclusive%' THEN 0 ELSE 1 END LIMIT 1) AS held
        FROM pg_locks w LEFT JOIN LATERAL (SELECT relation FROM pg_locks t WHERE t.pid = w.pid AND t.locktype = 'tuple' LIMIT 1) t ON true WHERE NOT w.granted AND w.pid = ANY($1::int[])`, [stuck]), []) : [];
      const lockOf = new Map(locks.map((l) => [l.pid, { kind: l.locktype === 'transactionid' || l.locktype === 'tuple' ? 'row' : cut(l.locktype, 30), mode: cut(l.mode, 40), held: cut(l.held, 40), obj: cut(l.rel, 130), index: '' }]));
      return sess.map((s) => ({
        lock: lockOf.get(s.pid), db: cut(s.datname, 80), since: num(s.since), port: num(s.client_port) > 0 ? num(s.client_port) : 0, idleMs: s.state !== 'active' && s.changed ? Math.max(0, Date.now() - num(s.changed)) : 0,
        id: s.pid, user: s.usename || '', app: s.application_name || '', client: s.client || 'local',
        state: s.state === 'active' ? (s.wait_event_type === 'Lock' ? 'lock' : 'active') : s.state === 'idle in transaction' || s.state === 'idle in transaction (aborted)' ? 'idle-tx' : 'idle',
        wait: s.wait_event_type ? `${s.wait_event_type}: ${s.wait_event}` : '',
        runMs: s.state === 'active' ? Math.max(0, num(s.run_ms)) : 0,
        xactMs: s.xact_ms == null ? 0 : Math.max(0, num(s.xact_ms)),
        started: num(s.started), sql: cut(s.query, 1500), blockedBy: (s.blocked_by || []).map(Number),
      }));
    },
    async explain(sql) {
      if (!explainable(sql)) throw new Error('실행 계획은 SELECT · INSERT · UPDATE · DELETE 한 문장에만 볼 수 있습니다.');
      let rows;
      try {
        rows = await q('EXPLAIN ' + sql);
      } catch (e) {
        // $1 같은 자리 표시가 들어 있는 문장은 값 없이 일반 계획으로 본다 (PostgreSQL 16 이상)
        if (!/\$\d/.test(sql)) throw e;
        try { rows = await q('EXPLAIN (GENERIC_PLAN) ' + sql); } catch { throw new Error('이 문장에는 값 자리($1 …)가 있어 계획을 볼 수 없습니다 (PostgreSQL 16 이상이면 됩니다): ' + e.message); }
      }
      return { text: rows.map((r) => r['QUERY PLAN']).join('\n') };
    },
    async kill(id, mode) {
      const [r] = await q(`SELECT ${mode === 'terminate' ? 'pg_terminate_backend' : 'pg_cancel_backend'}($1::int) AS ok`, [id]);
      if (!r.ok) throw new Error('DB 가 요청을 받아들이지 않았습니다 (세션이 이미 끝났거나 권한이 없습니다).');
      return { ok: true };
    },
  };
}

// ---------- MySQL · MariaDB ----------
function mysql(db) {
  const my = require('mysql2/promise');
  // 접속 주소에 DB 이름이 있으면 그 DB 만, 없으면 MySQL 이 스스로 쓰는 것을 뺀 모든 DB 를 본다. 여럿을 볼 때는 테이블 이름 앞에 DB 이름을 붙인다
  const one = /^[a-z]+:\/\/[^/?#]*\/[^?#]/i.test(db.url);
  const SYS = "('mysql', 'sys', 'performance_schema', 'information_schema')";
  const mine = (col) => (one ? `${col} = DATABASE()` : `${col} NOT IN ${SYS}`);
  const named = (schema, name) => (one ? name : `${schema}.${name}`);
  let c = null;
  let prev = null;
  let prevStmt = null;
  const limits = new Set(); // 권한이 모자라 못 보는 것
  const soft = gate();
  // information_schema 는 볼 권한이 없는 테이블을 에러 없이 빼고 준다. 하나도 안 보이면, 정말 없는지 권한이 없는지 InnoDB 의 목록(PROCESS 권한)으로 가린다
  async function hiddenTables() {
    const [d] = one ? await q('SELECT DATABASE() AS n') : [];
    for (const t of ['INNODB_TABLES', 'INNODB_SYS_TABLES']) { // MySQL 8 · MariaDB
      try {
        const rows = await q(`SELECT NAME AS n FROM information_schema.${t} WHERE NAME LIKE '%/%' AND SUBSTRING_INDEX(NAME, '/', 1) ${d ? '= ?' : `NOT IN ${SYS}`} LIMIT 1`, d ? [d.n] : []);
        return rows.length > 0;
      } catch (e) { if (e.lost) throw e; }
    }
    return false;
  }
  // DB 를 여럿 볼 때는 테이블 수만큼 무거워질 수 있어 1분에 한 번만 잰다
  let sized = { t: 0, size: 0 };
  async function sizeNow() {
    if (!one && Date.now() - sized.t < 60000) return sized.size;
    const [sz] = await q(`SELECT COALESCE(SUM(data_length + index_length), 0) AS size FROM information_schema.tables WHERE ${mine('table_schema')}`);
    const hidden = num(sz.size) === 0 && await hiddenTables();
    if (hidden) limits.add('tables'); else limits.delete('tables');
    sized = { t: Date.now(), size: hidden ? null : num(sz.size) };
    return sized.size;
  }
  const connect = async () => {
    if (c) return c;
    let n;
    try { n = await my.createConnection({ uri: db.url, connectTimeout: 5000 }); } catch (e) {
      // MySQL 8 의 기본 로그인 방식은 암호화되지 않은 연결에서 처음 로그인할 때 막힌다. 영어 원문 대신 할 일을 알려 준다
      if (/caching_sha2_password|RSA public key/i.test(e.message || '')) throw new Error('MySQL 8 계정은 비밀번호를 암호화해서 보내야 합니다. 접속 주소 끝에 ?ssl={"rejectUnauthorized":true} 를 붙여 TLS 로 접속하세요 (DB 가 사설 인증서를 쓰면 true 대신 false). TLS 를 쓸 수 없는 믿을 수 있는 내부망이라면 ?allowPublicKeyRetrieval=true 를 붙이면 됩니다.');
      throw e;
    }
    n.on('error', () => { if (c === n) c = null; });
    c = n;
    return c;
  };
  const q = async (sql, args) => {
    const n = await connect();
    try { return (await n.query({ sql, values: args, timeout: Q_TIMEOUT }))[0]; } catch (e) {
      // 연결이 끊겼거나 응답이 없으면 버리고 다음 번에 새로 연결한다
      if (e && (e.fatal || /closed|CONNECTION_LOST|ECONNRESET|EPIPE|ETIMEDOUT|PROTOCOL_SEQUENCE_TIMEOUT/i.test(`${e.code} ${e.message}`))) { if (c === n) c = null; try { n.destroy(); } catch {} e.lost = true; }
      throw e;
    }
  };
  // 락 관계를 볼 수 있는 곳을 차례로 찾는다 (버전 · 권한에 따라 다르다)
  const LOCK_SQL = [
    // MySQL 8 이상
    'SELECT r.PROCESSLIST_ID AS waiting_pid, b.PROCESSLIST_ID AS blocking_pid, rl.LOCK_TYPE AS kind, rl.LOCK_MODE AS mode, bl.LOCK_MODE AS held, rl.OBJECT_NAME AS obj, rl.INDEX_NAME AS idx FROM performance_schema.data_lock_waits w LEFT JOIN performance_schema.data_locks rl ON rl.ENGINE = w.ENGINE AND rl.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID LEFT JOIN performance_schema.data_locks bl ON bl.ENGINE = w.ENGINE AND bl.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID JOIN performance_schema.threads r ON r.THREAD_ID = w.REQUESTING_THREAD_ID JOIN performance_schema.threads b ON b.THREAD_ID = w.BLOCKING_THREAD_ID',
    'SELECT waiting_pid, blocking_pid, locked_type AS kind, waiting_lock_mode AS mode, blocking_lock_mode AS held, locked_table AS obj, locked_index AS idx FROM sys.innodb_lock_waits',
    // MariaDB · MySQL 5.7
    'SELECT r.trx_mysql_thread_id AS waiting_pid, b.trx_mysql_thread_id AS blocking_pid, rl.lock_type AS kind, rl.lock_mode AS mode, bl.lock_mode AS held, rl.lock_table AS obj, rl.lock_index AS idx FROM information_schema.INNODB_LOCK_WAITS w LEFT JOIN information_schema.INNODB_LOCKS rl ON rl.lock_id = w.requested_lock_id LEFT JOIN information_schema.INNODB_LOCKS bl ON bl.lock_id = w.blocking_lock_id JOIN information_schema.INNODB_TRX r ON r.trx_id = w.requesting_trx_id JOIN information_schema.INNODB_TRX b ON b.trx_id = w.blocking_trx_id',
  ];
  // 테이블 구조 변경(DDL) 락: 기다리는 쪽(PENDING)과 같은 테이블의 락을 이미 쥔 쪽(GRANTED)
  const MDL_SQL = `SELECT r.PROCESSLIST_ID AS waiting_pid, b.PROCESSLIST_ID AS blocking_pid, 'ddl' AS kind, p.LOCK_TYPE AS mode, g.LOCK_TYPE AS held, p.OBJECT_NAME AS obj, '' AS idx FROM performance_schema.metadata_locks p
    JOIN performance_schema.metadata_locks g ON g.OBJECT_TYPE = p.OBJECT_TYPE AND g.OBJECT_SCHEMA <=> p.OBJECT_SCHEMA AND g.OBJECT_NAME <=> p.OBJECT_NAME AND g.LOCK_STATUS = 'GRANTED' AND g.OWNER_THREAD_ID <> p.OWNER_THREAD_ID
    JOIN performance_schema.threads r ON r.THREAD_ID = p.OWNER_THREAD_ID JOIN performance_schema.threads b ON b.THREAD_ID = g.OWNER_THREAD_ID
    WHERE p.LOCK_STATUS = 'PENDING' AND p.OBJECT_TYPE = 'TABLE' LIMIT 200`;
  let lockSql = null;
  const lockWaits = () => soft('locks', async () => {
    if (lockSql) { try { return await q(lockSql); } catch (e) { if (e.lost) throw e; lockSql = null; } }
    let last;
    for (const sql of LOCK_SQL) {
      try { const r = await q(sql); lockSql = sql; limits.delete('locks'); return r; } catch (e) { if (e.lost) throw e; last = e; }
    }
    limits.add('locks');
    throw last;
  }, []);
  return {
    engine: 'mysql',
    async collect(light) {
      if (light) return { sessions: await this.sessions() };
      const st = Object.fromEntries((await q("SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Threads_running','Questions','Com_commit','Com_rollback','Innodb_buffer_pool_read_requests','Innodb_buffer_pool_reads','Slow_queries','Innodb_row_lock_current_waits','Innodb_rows_read','Innodb_rows_inserted','Innodb_rows_updated','Innodb_rows_deleted','Created_tmp_disk_tables','Innodb_deadlocks')")).map((r) => [r.Variable_name, num(r.Value)]));
      const [v] = await q('SELECT @@max_connections AS max_conn, @@version AS version, DATABASE() AS dbname, CONNECTION_ID() AS me');
      const size = await sizeNow();
      // 교착(데드락) 횟수: MariaDB 는 상태 값에, MySQL 은 InnoDB 지표 표에 있다 (PROCESS 권한이 있어야 보인다)
      if (st.Innodb_deadlocks == null) { const [d] = await soft('dead', () => q("SELECT `COUNT` AS n FROM information_schema.INNODB_METRICS WHERE NAME = 'lock_deadlocks'"), []); if (d) st.Innodb_deadlocks = num(d.n); }
      const sessions = await this.sessions();
      const now = Date.now();
      const m = { conn: st.Threads_connected, maxConn: num(v.max_conn), size, running: st.Threads_running };
      if (prev) {
        const dt = Math.max(0.5, (now - prev.t) / 1000);
        const diff = (k) => Math.max(0, num(st[k]) - num(prev.st[k]));
        m.qps = diff('Questions') / dt;
        m.tps = (diff('Com_commit') + diff('Com_rollback')) / dt;
        m.rollback = diff('Com_rollback') / dt;
        const req = diff('Innodb_buffer_pool_read_requests'), disk = diff('Innodb_buffer_pool_reads');
        m.hit = req > 0 ? ((req - disk) / req) * 100 : null;
        m.rowsRead = diff('Innodb_rows_read') / dt;
        m.rowsWrite = (diff('Innodb_rows_inserted') + diff('Innodb_rows_updated') + diff('Innodb_rows_deleted')) / dt;
        m.slowLogged = diff('Slow_queries');
        m.tempFiles = diff('Created_tmp_disk_tables');
        if (st.Innodb_deadlocks != null) m.deadlocks = diff('Innodb_deadlocks');
      }
      prev = { t: now, st };
      return { version: `${/maria/i.test(v.version) ? 'MariaDB' : 'MySQL'} ${v.version}`, dbname: v.dbname || '', m, sessions, repl: await this.repl(sessions), limits: [...limits] };
    },
    async sessions() {
      const sess = await q('SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE, INFO FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID()');
      const waits = [...await lockWaits()];
      // 테이블 구조 변경(DDL) 때문에 생긴 대기는 다른 곳에 있다. 그런 세션이 보일 때만 찾아본다
      if (sess.some((s) => /metadata lock/i.test(s.STATE || ''))) waits.push(...await soft('mdl', () => q(MDL_SQL), []));
      // 열어 둔 트랜잭션 (쉬고 있어도 락을 쥐고 있을 수 있다). PROCESS 권한이 없으면 볼 수 없다
      const trx = await soft('trx', async () => { try { const r = await q('SELECT trx_mysql_thread_id AS id, TIMESTAMPDIFF(MICROSECOND, trx_started, NOW(6)) / 1000 AS ms FROM information_schema.INNODB_TRX'); limits.delete('process'); return r; } catch (e) { if (!e.lost) limits.add('process'); throw e; } }, []);
      const open = new Map(trx.map((t) => [num(t.id), Math.max(0, num(t.ms))]));
      const now = Date.now();
      const blocked = new Map(), lockOf = new Map();
      for (const w of waits) {
        const a = num(w.waiting_pid), b = num(w.blocking_pid);
        if (!a || !b || a === b) continue;
        if (!lockOf.has(a) && w.obj != null) lockOf.set(a, { kind: /^(record|row)$/i.test(w.kind) ? 'row' : cut(String(w.kind || '').toLowerCase(), 30), mode: cut(w.mode, 40), held: cut(w.held, 40), obj: cut(String(w.obj).replace(/`/g, ''), 130), index: cut(w.idx, 130) });
        const list = blocked.get(a) || [];
        if (!list.includes(b)) list.push(b);
        blocked.set(a, list);
      }
      return sess.filter((s) => s.USER !== 'event_scheduler' && s.USER !== 'system user' && s.COMMAND !== 'Daemon' && !/^Binlog Dump/.test(s.COMMAND || '')).map((s) => {
        const busy = s.COMMAND !== 'Sleep';
        const by = blocked.get(num(s.ID)) || [];
        const mdl = /metadata lock/i.test(s.STATE || '');
        return {
          lock: by.length ? lockOf.get(num(s.ID)) : undefined, db: cut(s.DB, 80), port: num((/:(\d+)$/.exec(s.HOST || '') || [])[1]), idleMs: busy ? 0 : num(s.TIME) * 1000,
          id: num(s.ID), user: s.USER || '', app: '', client: cut(s.HOST, 60), state: by.length || (busy && mdl) ? 'lock' : busy ? 'active' : open.has(num(s.ID)) ? 'idle-tx' : 'idle',
          wait: !busy ? '' : by.length && !mdl ? 'Lock: row' : cut(s.STATE, 80), runMs: busy ? num(s.TIME) * 1000 : 0, xactMs: open.get(num(s.ID)) || 0, started: busy ? now - num(s.TIME) * 1000 : 0, sql: cut(s.INFO, 1500), blockedBy: by,
        };
      });
    },
    // 복제: 이 서버가 복제본인지, 이 서버에 붙어 있는 복제본이 있는지
    async repl() {
      try {
        let rows;
        try { rows = await q('SHOW REPLICA STATUS'); } catch (e) {
          if (e.lost || denied(e)) throw e;
          rows = await q('SHOW SLAVE STATUS'); // MySQL 8.0.21 이하 · MariaDB
        }
        // 이 서버에서 변경 기록(binlog)을 받아 가는 접속 = 복제본
        const dumps = await soft('dump', () => q("SELECT HOST FROM information_schema.PROCESSLIST WHERE COMMAND LIKE 'Binlog Dump%'"), []);
        const replicas = dumps.slice(0, 20).map((x) => ({ name: '', client: cut(x.HOST, 60), state: 'streaming', sync: '', lagSec: null, lagBytes: null }));
        if (rows.length) {
          const r = rows[0];
          const pick = (...ks) => { for (const k of ks) if (r[k] != null) return r[k]; return null; };
          const lag = pick('Seconds_Behind_Source', 'Seconds_Behind_Master');
          return {
            role: 'replica', lagSec: lag == null ? null : num(lag), source: cut(pick('Source_Host', 'Master_Host'), 80),
            io: cut(pick('Replica_IO_Running', 'Slave_IO_Running'), 20), sql: cut(pick('Replica_SQL_Running', 'Slave_SQL_Running'), 20),
            error: cut(pick('Last_SQL_Error', 'Last_IO_Error', 'Last_Error'), 200), replicas,
          };
        }
        return { role: replicas.length ? 'primary' : 'none', replicas };
      } catch (e) {
        if (e && e.lost) throw e;
        return { role: 'unknown', denied: denied(e), error: cut(e.message, 200) };
      }
    },
    // 테이블 · 인덱스 통계와 문장 통계 (60초마다)
    async stats() {
      const out = { tables: [], unused: [], stmts: [], stmtState: 'denied', notes: [] };
      const [up] = await q("SHOW GLOBAL STATUS LIKE 'Uptime'");
      out.params = await soft('params', async () => {
        const rows = await q('SHOW GLOBAL VARIABLES WHERE Variable_name IN (?)', [MY_PARAMS]);
        // 기본값에서 바꾼 것인지는 MySQL 8 의 variables_info 만 안다 (MariaDB · 옛 버전은 표시하지 않는다)
        const src = await soft('varinfo', () => q('SELECT VARIABLE_NAME AS n, VARIABLE_SOURCE AS s FROM performance_schema.variables_info WHERE VARIABLE_NAME IN (?)', [MY_PARAMS]), null);
        const by = src && new Map(src.map((x) => [x.n, x.s]));
        return rows.map((r) => ({ name: r.Variable_name, value: MY_BYTES.has(r.Variable_name) ? size(num(r.Value)) : cut(r.Value, 200), set: by ? by.has(r.Variable_name) && by.get(r.Variable_name) !== 'COMPILED' : null, wait: false }));
      }, []);
      out.since = up ? Date.now() - num(up.Value) * 1000 : 0;
      const tables = await q(`SELECT table_schema AS db, table_name AS name, table_rows AS n_rows, data_length + index_length AS size, index_length AS idx_size FROM information_schema.tables WHERE ${mine('table_schema')} AND table_type = 'BASE TABLE' ORDER BY 4 DESC LIMIT 100`);
      if (!tables.length && await hiddenTables()) out.notes.push('tables');
      // 인덱스 없이 읽은 행 수(index_name 이 비어 있는 줄)와 인덱스로 읽은 행 수. performance_schema 를 볼 권한이 필요하다
      let io = null;
      try { io = (await q(`SELECT OBJECT_SCHEMA AS db, OBJECT_NAME AS tbl, INDEX_NAME AS idx, COUNT_READ AS n_read, COUNT_STAR AS n_all, COUNT_INSERT AS ins, COUNT_UPDATE AS upd, COUNT_DELETE AS del FROM performance_schema.table_io_waits_summary_by_index_usage WHERE ${mine('OBJECT_SCHEMA')} LIMIT 5000`)).map((r) => ({ ...r, tbl: named(r.db, r.tbl) })); } catch (e) {
        if (e.lost) throw e;
        out.notes.push('usage');
      }
      const use = new Map();
      for (const r of io || []) {
        const u = use.get(r.tbl) || { seq: 0, idx: 0, ins: 0, upd: 0, del: 0 };
        u.ins += num(r.ins); u.upd += num(r.upd); u.del += num(r.del);
        if (r.idx == null) u.seq += num(r.n_read); else u.idx += num(r.n_read);
        use.set(r.tbl, u);
      }
      out.tables = tables.map((t) => {
        const name = named(t.db, t.name), u = use.get(name);
        return { name, rows: num(t.n_rows), size: num(t.size), idxSize: num(t.idx_size), seqScan: null, seqRows: u ? u.seq : null, idxScan: null, idxRows: u ? u.idx : null, dead: null, ins: u ? u.ins : null, upd: u ? u.upd : null, del: u ? u.del : null };
      });
      if (io) {
        // 켜진 뒤로 한 번도 쓰이지 않은 인덱스 (기본 키 · 중복 방지(UNIQUE) 인덱스는 뺀다)
        const plain = new Set((await q(`SELECT DISTINCT table_schema AS db, table_name AS tbl, index_name AS idx FROM information_schema.statistics WHERE ${mine('table_schema')} AND non_unique = 1 LIMIT 5000`)).map((r) => `${named(r.db, r.tbl)}\n${r.idx}`));
        let sizes = new Map();
        try { sizes = new Map((await q(`SELECT database_name AS db, table_name AS tbl, index_name AS idx, stat_value * @@innodb_page_size AS size FROM mysql.innodb_index_stats WHERE ${mine('database_name')} AND stat_name = 'size'`)).map((r) => [`${named(r.db, r.tbl)}\n${r.idx}`, num(r.size)])); } catch (e) { if (e.lost) throw e; }
        out.unused = io.filter((r) => r.idx != null && r.idx !== 'PRIMARY' && num(r.n_all) === 0 && plain.has(`${r.tbl}\n${r.idx}`))
          .map((r) => ({ table: r.tbl, name: r.idx, size: sizes.has(`${r.tbl}\n${r.idx}`) ? sizes.get(`${r.tbl}\n${r.idx}`) : null }))
          .sort((a, b) => (b.size || 0) - (a.size || 0)).slice(0, 50);
      }
      // 문장 통계: 1초보다 짧은 쿼리까지 DB 가 직접 세어 둔 것
      try {
        const rows = await q(`SELECT ${one ? 'DIGEST' : "CONCAT(COALESCE(SCHEMA_NAME, ''), ' ', DIGEST)"} AS id, DIGEST_TEXT AS query, COUNT_STAR AS calls, SUM_TIMER_WAIT / 1e9 AS total_ms, AVG_TIMER_WAIT / 1e9 AS avg_ms, MAX_TIMER_WAIT / 1e9 AS max_ms,
          SUM_ROWS_EXAMINED AS examined, SUM_ROWS_SENT AS sent, SUM_NO_INDEX_USED AS no_index, UNIX_TIMESTAMP(LAST_SEEN) * 1000 AS last_seen, SUM_ROWS_AFFECTED AS changed, SUM_LOCK_TIME / 1e9 AS lock_ms, SUM_CREATED_TMP_DISK_TABLES AS tmp, SUM_ERRORS AS errs
          FROM performance_schema.events_statements_summary_by_digest WHERE ${one ? mine('SCHEMA_NAME') : `(SCHEMA_NAME IS NULL OR ${mine('SCHEMA_NAME')})`} AND DIGEST_TEXT IS NOT NULL ORDER BY SUM_TIMER_WAIT DESC LIMIT 80`);
        const now = Date.now();
        const cur = new Map();
        out.stmts = rows.filter((x) => !OWN_MY.test(x.query || '')).slice(0, 50).map((x) => {
          const k = x.id || x.query;
          const o = prevStmt && prevStmt.map.get(k);
          cur.set(k, { calls: num(x.calls), ms: num(x.total_ms) });
          return {
            sql: cut(x.query, 600), calls: num(x.calls), totalMs: num(x.total_ms), avgMs: num(x.avg_ms), maxMs: num(x.max_ms), rows: num(x.sent), examined: num(x.examined), noIndex: num(x.no_index), last: num(x.last_seen), changed: num(x.changed), lockMs: num(x.lock_ms), tmp: num(x.tmp), errs: num(x.errs),
            dCalls: o ? Math.max(0, num(x.calls) - o.calls) : null, dMs: o ? Math.max(0, num(x.total_ms) - o.ms) : null,
          };
        });
        out.stmtSec = prevStmt ? Math.round((now - prevStmt.t) / 1000) : 0;
        prevStmt = { t: now, map: cur };
        out.stmtState = 'ok';
      } catch (e) {
        if (e.lost) throw e;
        out.stmtState = denied(e) ? 'denied' : 'error';
        out.stmtError = cut(e.message, 200);
      }
      return out;
    },
    async explain(sql) {
      if (!explainable(sql)) throw new Error('실행 계획은 SELECT · INSERT · UPDATE · DELETE 한 문장에만 볼 수 있습니다.');
      if (/\?/.test(sql.replace(/'(?:[^'\\]|\\.)*'/g, ''))) throw new Error('이 문장에는 값 자리(?)가 있어 계획을 볼 수 없습니다. 값이 채워진 문장으로 다시 시도하세요.');
      let text;
      try { text = (await q('EXPLAIN FORMAT=TREE ' + sql))[0].EXPLAIN; } catch { text = null; }
      const rows = await q('EXPLAIN ' + sql);
      return { text, rows };
    },
    async kill(id, mode) {
      try { await q(`KILL ${mode === 'terminate' ? 'CONNECTION' : 'QUERY'} ${Math.trunc(Number(id)) || 0}`); } catch (e) {
        if (e.lost) throw e;
        if (e.code === 'ER_NO_SUCH_THREAD') throw new Error('그 세션은 이미 끝났습니다.');
        if (denied(e) || e.code === 'ER_KILL_DENIED_ERROR') throw new Error('DB 에이전트의 계정에 다른 사용자의 세션을 끊을 권한이 없습니다 (CONNECTION_ADMIN 권한이 필요합니다).');
        throw e;
      }
      return { ok: true };
    },
  };
}

// ---------- 주기 실행 ----------
for (const db of LIST) {
  let driver;
  try {
    driver = /^postgres(ql)?:/i.test(db.url) ? postgres(db) : /^(mysql|mariadb):/i.test(db.url) ? mysql(db) : null;
  } catch (e) {
    console.error(`[watching] ${db.name}: DB 드라이버가 없습니다 (${e.message}). PostgreSQL 은 "npm install pg", MySQL 은 "npm install mysql2" 가 필요합니다.`);
    continue;
  }
  if (!driver) { console.error(`[watching] ${db.name}: 지원하지 않는 접속 주소입니다 (postgres:// 또는 mysql:// 로 시작해야 합니다).`); continue; }
  const long = new Map(); // 오래 도는 쿼리: 세션+시작 시각 → 가장 길게 본 시간
  let failed = '';
  let heavyAt = 0;
  const slow = [];
  let busy = false;
  let waitAgg = new Map(); // 실행 중인 세션이 무엇을 기다렸나 (1초마다 본 것을 모아 5초마다 보낸다)
  let waitTicks = 0;
  let statsAt = 0;
  const tick = async () => {
    if (busy) return;
    busy = true;
    // 1초마다 세션만 가볍게 살피고, 5초마다 전체를 모아 보낸다. (횟수가 아니라 시간으로 센다: DB 가 응답이 없어 한 번이 오래 걸려도 보고가 밀리지 않게)
    const light = Date.now() - heavyAt < 4500;
    if (!light) heavyAt = Date.now();
    try { await step(light); } finally { busy = false; }
  };
  const step = async (light) => {
    let body;
    try {
      const d = await driver.collect(light);
      if (failed) { console.log(`[watching] ${db.name}: 다시 연결됐습니다.`); failed = ''; }
      // 기준보다 오래 도는 쿼리를 따라가다가, 끝났으면(목록에서 사라지면) 느린 쿼리로 보고한다
      const seen = new Set();
      for (const s of d.sessions) {
        if (s.state === 'idle' || s.state === 'idle-tx' || s.runMs < SLOW_MS || !s.sql) continue;
        const k = `${s.id}:${s.sql.slice(0, 300)}`;
        const old = long.get(k);
        if (old && s.runMs + 1500 < old.ms) slow.push({ ...old, t: Date.now() }); // 같은 세션이 같은 문장을 새로 시작했다 → 앞의 것은 끝난 것
        seen.add(k);
        long.set(k, { t: s.started, ms: s.runMs, sql: s.sql, user: s.user, app: s.app, client: s.client, db: s.db, lock: s.state === 'lock' || (long.get(k) || {}).lock });
      }
      for (const [k, v] of long) if (!seen.has(k)) { slow.push({ ...v, t: Date.now() }); long.delete(k); } // 시각은 끝난 때 (오래 돈 쿼리가 '최근' 목록에서 빠지지 않게)
      // 대기 이벤트: 실행 중인 세션마다 "지금 무엇을 기다리나"를 센다. 기다리는 것이 없으면 일하는 중(CPU)
      waitTicks++;
      for (const s of d.sessions) {
        if (s.state !== 'active' && s.state !== 'lock') continue;
        const k = s.wait || 'CPU';
        if (waitAgg.size < 200 || waitAgg.has(k)) waitAgg.set(k, (waitAgg.get(k) || 0) + 1);
      }
      if (light) return;
      // 테이블 · 인덱스 · 문장 통계는 천천히 (60초마다). 여기서 난 에러는 (연결이 끊긴 것이 아니면) 접속 불가로 치지 않는다
      let stats;
      if (Date.now() - statsAt >= 60000) {
        statsAt = Date.now();
        try { stats = await driver.stats(); } catch (e) { if (e && e.lost) throw e; stats = { error: cut(e.message || String(e), 200) }; }
      }
      body = { type: 'db', agent: db.name, agentV: AGENT_V, host: require('node:os').hostname(), node: process.version, engine: driver.engine, dbhost: hostOf(db.url), control: CONTROL, slowMs: SLOW_MS, ...d, stats, slow: slow.splice(0, 50), waits: { ticks: waitTicks, list: [...waitAgg].sort((a, b) => b[1] - a[1]).slice(0, 30) } };
      waitAgg = new Map();
      waitTicks = 0;
    } catch (e) {
      const raw = e.message || String(e);
      // 흔한 접속 실패는 무슨 뜻인지 먼저 말해 준다
      const why = /ECONNREFUSED/.test(`${e.code} ${raw}`) ? 'DB 가 접속을 받지 않습니다 (꺼져 있거나 주소 · 포트가 다릅니다)'
        : /ENOTFOUND|EAI_AGAIN/.test(`${e.code} ${raw}`) ? 'DB 주소를 찾을 수 없습니다'
        : /ETIMEDOUT|timeout/i.test(`${e.code} ${raw}`) ? 'DB 가 응답하지 않습니다 (시간 초과)'
        : /Access denied for user .* to database|ER_DBACCESS_DENIED/i.test(`${e.code} ${raw}`) ? '비밀번호는 맞지만 이 계정에 그 DB 를 열 권한이 없습니다 (접속 주소 끝의 DB 이름을 지우면 됩니다)'
        : /password authentication failed|Access denied for user|ER_ACCESS_DENIED/i.test(`${e.code} ${raw}`) ? '계정 이름이나 비밀번호가 맞지 않습니다'
        : /insecure transport/i.test(raw) ? '이 DB 는 암호화된 접속만 받습니다 (접속 주소 끝에 ?ssl={"rejectUnauthorized":false} 를 붙이세요)'
        : '';
      const msg = why ? `${why} — ${raw}` : raw;
      if (failed !== msg) { console.error(`[watching] ${db.name}: DB 에 접속하지 못했습니다 — ${msg}`); failed = msg; }
      heavyAt = Date.now(); // 가볍게 살피다 실패했어도 바로 알린다 (다음 5초 차례까지 기다리지 않는다)
      body = { type: 'db', agent: db.name, engine: driver.engine, down: msg.slice(0, 300) };
    }
    try {
      const res = await post(body);
      if (res.status === 401 && failed !== '401') { console.error('[watching] 수집 서버가 프로젝트 키를 거부했습니다. WATCHING_KEY 를 확인하세요.'); failed = '401'; }
      if (res.status !== 200) return;
      for (const cmd of ((await res.json()).cmd || []).slice(0, 3)) {
        let out;
        try {
          if (cmd.kind === 'explain') out = { ok: true, result: await driver.explain(String(cmd.sql || '')) };
          else if (cmd.kind === 'cancel' || cmd.kind === 'terminate') {
            if (!CONTROL) throw new Error('이 DB 에이전트는 쿼리 취소 · 세션 끊기를 받지 않도록 설정돼 있습니다 (WATCHING_DB_CONTROL=0).');
            out = { ok: true, result: await driver.kill(Number(cmd.pid), cmd.kind) };
          } else throw new Error('모르는 요청: ' + cmd.kind);
        } catch (e) {
          out = { ok: false, error: (e.message || String(e)).slice(0, 500) };
        }
        post({ type: 'db-result', agent: db.name, id: cmd.id, ...out }).catch(() => {});
      }
    } catch { /* 수집 서버가 꺼져 있으면 다음 차례에 다시 보낸다 */ }
  };
  tick();
  setInterval(tick, 1000);
  console.log(`[watching] DB 에이전트 시작: ${db.name} (${driver.engine}) → ${URLS.join(', ')}`);
}
