// Watching DB 에이전트: 데이터베이스에 직접 접속해 안쪽 상태를 수집한다.
//   - 접속 수, 초당 쿼리, 캐시 적중률, 락 대기 등 내부 지표 (5초마다)
//   - 지금 붙어 있는 세션과, 누가 누구를 막고 있는지 (락 대기 관계)
//   - 오래 도는 쿼리 (기본 1초 이상) → "느린 쿼리"로 기록. 1초마다 세션을 살펴 찾으므로 1~2초짜리는 놓칠 수 있다.
//   - 대시보드의 요청에 따라: 실행 계획 보기(EXPLAIN), 쿼리 취소 · 세션 끊기
//   - 실행 중인 세션이 무엇을 기다리는지 (대기 이벤트), 복제 상태와 지연 (5초마다)
//   - 테이블 · 인덱스 통계 (큰 테이블, 전체를 훑는 테이블, 안 쓰는 인덱스)와 문장 통계 (1초보다 짧은 쿼리까지) — 60초마다
//
// 지원: PostgreSQL (pg 드라이버), MySQL · MariaDB (mysql2), Oracle 12.1 이상 (oracledb), SQL Server 2014 이상 (tedious). 드라이버는 이 파일을 실행하는 곳에 설치돼 있어야 한다.
// 새 DB 를 더하는 자리는 아래의 ENGINES 다.
//
// DB 에 주는 부담: DB 마다 접속은 하나, 조회는 하나씩 차례로 하고 모두 시간 제한이 있다. 1초마다는 세션만 가볍게 본다.
//   Oracle · SQL Server 의 무거울 수 있는 조회(테이블 크기 · 문장 통계)는 오래 걸리면 그 200배를 쉰다. 문장의 글은 한 번만 읽어 기억해 둔다.
//
// 설정 (환경 변수 또는 watching.conf)
//   WATCHING_DBS   이름=접속주소 를 쉼표로 나열.  예: shop-db=postgres://monitor:비밀번호@db:5432/shop,points-db=mysql://monitor:비밀번호@mysql:3306/points
//                  MySQL 8 은 TLS 접속을 권한다: 주소 끝에 ?ssl={"rejectUnauthorized":true} (사설 인증서면 false). TLS 없이 "RSA public key" 에러가 나면 화면에 방법이 나온다.
//                  Oracle      oracle://계정:비밀번호@주소:1521/서비스이름      (서비스 이름 대신 SID 면 끝에 ?sid=ORCL). PDB 는 그 PDB 의 서비스를, RAC 는 인스턴스마다 하나씩 적는다
//                  SQL Server  mssql://계정:비밀번호@주소:1433/DB이름?trustServerCertificate=true      (DB 이름을 비우면 모든 DB. 이름 있는 인스턴스는 ?instanceName=SQLEXPRESS)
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
//   Oracle      GRANT CREATE SESSION, SELECT_CATALOG_ROLE TO 계정;    -- DB 의 상태를 보는 뷰 (테이블의 내용은 읽지 못한다)
//   SQL Server  GRANT VIEW SERVER STATE, VIEW ANY DEFINITION, CONNECT ANY DATABASE TO 계정;
// 쿼리 취소 · 세션 끊기를 쓰려면 PostgreSQL pg_signal_backend 역할(슈퍼유저의 세션은 슈퍼유저만 가능), MySQL CONNECTION_ADMIN(또는 SUPER), Oracle ALTER SYSTEM, SQL Server ALTER ANY CONNECTION 권한이 더 필요하다.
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
const EVERY = 5; // 전체를 모아 보내는 간격(초)
// 화면의 "설정" 탭: 어디에 어떤 계정으로 붙었나. 비밀번호는 넣지 않고(있다는 것만), 접속 옵션은 아래에 적힌 것만 보낸다.
// 주소의 경로나 ? 뒤에 @ 나 :// 가 있으면 비밀번호 속의 / ? # 를 그대로 적어 주소가 엉뚱하게 나뉜 것일 수 있다. 그때는 아무것도 보내지 않는다.
const LINK_OPTS = ['ssl', 'sslmode', 'encrypt', 'trustServerCertificate', 'instanceName', 'sid'], PORTS = { postgres: 5432, postgresql: 5432, mysql: 3306, mariadb: 3306, oracle: 1521, mssql: 1433, sqlserver: 1433 };
function parted(u) { const x = new URL(u), rest = x.pathname + x.search + x.hash; let un = rest; try { un = decodeURIComponent(rest); } catch { /* 그대로 본다 */ } return !x.hostname || /@|:\/\//.test(rest + un) ? null : x; }
const hostOf = (u) => { try { const x = parted(u); return x ? x.hostname.slice(0, 120) : ''; } catch { return ''; } }; // 접속한 주소. 계정 · 비밀번호는 보내지 않는다
function linkOf(u) {
  try {
    const x = parted(u), q = x && x.searchParams;
    if (!x) return null;
    const opts = [];
    for (const k of LINK_OPTS) {
      let v = q.get(k);
      if (!v) continue;
      if (v.trim()[0] === '{') { try { const o = JSON.parse(v); v = typeof o.rejectUnauthorized === 'boolean' ? `rejectUnauthorized=${o.rejectUnauthorized}` : 'true'; } catch { continue; } } // 인증서 · 키가 들어 있을 수 있어 검사 여부만 보낸다
      if (/^[\w .$=-]{1,60}$/.test(v)) opts.push([k, v]);
    }
    const un = (v) => { try { return decodeURIComponent(v); } catch { return ''; } };
    return { port: q.get('instanceName') ? 0 : Number(x.port) || PORTS[x.protocol.slice(0, -1).toLowerCase()] || 0, user: un(x.username).slice(0, 80), db: un(x.pathname.slice(1)).slice(0, 80), pw: !!(x.password || q.get('password')), opts };
  } catch { return null; }
}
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
const denied = (e) => /denied|permission|privilege|ORA-00942|ORA-01031|ORA-04043/i.test(`${e && e.code} ${e && e.message}`);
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
  // 테이블 수만큼 무거워질 수 있어 1분에 한 번만 잰다
  let sized = { t: 0, size: 0 };
  async function sizeNow() {
    if (Date.now() - sized.t < 60000) return sized.size;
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
    try { await n.query('SET SESSION information_schema_stats_expiry = 0'); } catch { /* MariaDB · 옛 MySQL 에는 없다 */ } // MySQL 8 은 테이블 크기와 행 수를 하루 묵은 값으로 준다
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
        // 꺼져 있으면 아래 표는 에러 없이 늘 비어 있다 (MariaDB 는 기본이 꺼짐)
        const [ps] = await q('SELECT @@performance_schema AS v');
        if (!num(ps.v)) out.stmtState = 'off';
        const rows = out.stmtState === 'off' ? [] : await q(`SELECT ${one ? 'DIGEST' : "CONCAT(COALESCE(SCHEMA_NAME, ''), ' ', DIGEST)"} AS id, DIGEST_TEXT AS query, COUNT_STAR AS calls, SUM_TIMER_WAIT / 1e9 AS total_ms, AVG_TIMER_WAIT / 1e9 AS avg_ms, MAX_TIMER_WAIT / 1e9 AS max_ms,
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
        if (out.stmtState !== 'off') out.stmtState = 'ok';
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

// ---------- Oracle · SQL Server 가 같이 쓰는 것 ----------
// 이 에이전트가 던진 조회라는 표시. 문장 통계에서 자기 자신을 뺄 때 쓴다 (문장 앞의 주석은 DB 가 떼어 내기도 해서 첫 낱말 뒤에 넣는다)
const TAG = '/*watching*/';
const tagged = (sql) => sql.replace(/^\s*(SELECT|WITH)\b/i, `$1 ${TAG}`);
// 값만 다른 같은 문장을 하나로: 글자 · 숫자 값을 ? 로 (N'..' 은 SQL Server 의 유니코드 글자, q'[..]' 는 Oracle 의 다른 따옴표)
const shape = (sql) => cut(sql, 6000).replace(/\bN?Q'(?:\[.*?\]|\{.*?\}|\(.*?\)|<.*?>|([^\s[{(<]).*?\1)'/gi, '?').replace(/(?:\bN)?'(?:[^']|'')*'/gi, '?').replace(/\b0x[0-9a-f]+\b|(?<![\w:@$#])\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/gi, '?').replace(/\(\s*\?(\s*,\s*\?)+\s*\)/g, '(?)');
const lru = (max) => { const m = new Map(); return { get: (k) => m.get(k), has: (k) => m.has(k), set: (k, v) => { m.delete(k); m.set(k, v); if (m.size > max) m.delete(m.keys().next().value); } }; };
// 테이블이 많은 DB 에서 무거워질 수 있는 조회: 정한 간격보다 자주 하지 않고, 오래 걸렸으면 그 200배를 쉰다 (DB 가 쓰는 시간이 0.5% 를 넘지 않게). 그 사이에는 앞의 결과를 쓴다
function spaced() {
  const kept = new Map();
  const run = async (key, every, fn, fallback) => {
    const k = kept.get(key) || { v: fallback, got: false, next: 0, err: null };
    if (Date.now() >= k.next) {
      const t = Date.now();
      try { k.v = await fn(); k.got = true; k.at = t; k.err = null; } catch (e) { if (e && e.lost) throw e; k.err = e; }
      k.next = Date.now() + Math.max(k.err && !k.err.timeout ? 60000 : every, (Date.now() - t) * 200);
      kept.set(key, k);
    }
    if (k.err && !k.got) throw k.err; // 한 번도 읽지 못했으면 "없다"가 아니라 "못 읽었다"로 알린다
    return k.v;
  };
  run.at = (key) => (kept.get(key) || {}).at || null; // 지금 쓰는 값을 언제 읽었나
  return run;
}
// 앞의 값과 견주어 1초에 얼마나 늘었는지
function rates() {
  let prev = null;
  return (cur) => {
    const old = prev, now = Date.now();
    prev = { t: now, cur };
    const dt = old ? Math.max(0.5, (now - old.t) / 1000) : 0;
    const diff = (k) => (old && cur[k] != null && old.cur[k] != null ? Math.max(0, cur[k] - old.cur[k]) : null);
    return { diff, rate: (k) => { const d = diff(k); return d == null ? null : d / dt; } };
  };
}
// 문장 통계: 앞에 보낸 것과의 차이를 붙인다
function deltas() {
  let prev = null;
  return (rows) => {
    const now = Date.now(), map = new Map(), sec = prev ? Math.round((now - prev.t) / 1000) : 0;
    const list = rows.map((r) => { const o = prev && prev.map.get(r.id); map.set(r.id, { calls: r.calls, ms: r.totalMs }); return { ...r, dCalls: o ? Math.max(0, r.calls - o.calls) : null, dMs: o ? Math.max(0, r.totalMs - o.ms) : null }; });
    prev = { t: now, map };
    return { list, sec };
  };
}
// 문장의 글: 한 번 읽은 것은 기억하고, 보관함에 없던 것은 1분 동안 다시 묻지 않는다
function textCache() {
  const got = lru(1000), none = lru(1000);
  return { get: (k) => got.get(k), set: (k, v) => got.set(k, v), miss: (k) => { if (!got.has(k)) none.set(k, Date.now()); }, need: (k) => !!k && !got.has(k) && !(Date.now() - none.get(k) < 60000) };
}
const slots = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join(', ');
const GONE = '그 세션은 이미 끝났습니다.';
const NO_PLAN = 'DB 가 이 문장의 실행 계획을 더 이상 갖고 있지 않습니다. 그 문장이 다시 실행된 뒤에 눌러 주세요.';

// ---------- Oracle (12.1 이상) ----------
// 접속한 서비스가 가리키는 DB(PDB) 하나, 인스턴스 하나를 본다. RAC 는 인스턴스마다 하나씩 적는다.
// Diagnostics Pack 라이선스가 있어야 볼 수 있는 것(V$ACTIVE_SESSION_HISTORY · DBA_HIST_*)은 조회하지 않는다.
const ORA_PARAMS = ['processes', 'sessions', 'sga_target', 'sga_max_size', 'pga_aggregate_target', 'pga_aggregate_limit', 'memory_target', 'memory_max_target', 'db_cache_size', 'shared_pool_size', 'log_buffer', 'db_block_size', 'open_cursors', 'session_cached_cursors', 'cursor_sharing', 'optimizer_mode', 'optimizer_features_enable', 'optimizer_adaptive_plans', 'optimizer_index_cost_adj', 'parallel_max_servers', 'parallel_degree_policy', 'undo_retention', 'undo_management', 'fast_start_mttr_target', 'statistics_level', 'control_management_pack_access', 'compatible', 'recyclebin', 'audit_trail', 'result_cache_mode', 'db_file_multiblock_read_count', 'filesystemio_options', 'disk_asynch_io', 'cpu_count', 'resource_manager_plan', 'commit_logging', 'commit_wait', 'ddl_lock_timeout', 'deferred_segment_creation', 'job_queue_processes', 'inmemory_size'];
const ORA_BYTES = new Set(['sga_target', 'sga_max_size', 'pga_aggregate_target', 'pga_aggregate_limit', 'memory_target', 'memory_max_target', 'db_cache_size', 'shared_pool_size', 'log_buffer', 'db_block_size', 'inmemory_size']);
const ORA_MODE = { 2: 'SS', 3: 'SX', 4: 'S', 5: 'SSX', 6: 'X' };
const ORA_STAT = { 'user commits': 'commit', 'user rollbacks': 'rollback', 'execute count': 'execs', 'parse count (hard)': 'hardParse', 'physical reads cache': 'disk', 'consistent gets from cache': 'cr', 'db block gets from cache': 'cu', 'redo size': 'redo', 'enqueue deadlocks': 'dead', 'physical writes direct temporary tablespace': 'temp', 'table scan rows gotten': 'scanRows', 'table fetch by rowid': 'idRows', 'physical read total bytes': 'readBytes' };
function oracle(db) {
  const ora = require('oracledb');
  const u = new URL(db.url);
  const sid = u.searchParams.get('sid'), plain = (v) => decodeURIComponent(v).replace(/[()=\s]/g, '');
  const connectString = `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${plain(u.hostname).replace(/^\[|\]$/g, '')})(PORT=${u.port || 1521}))(CONNECT_DATA=${sid ? `(SID=${plain(sid)})` : `(SERVICE_NAME=${plain(u.pathname.slice(1))})`}))`;
  const limits = new Set(), soft = gate(), slow = spaced(), rate = rates(), delta = deltas();
  const texts = textCache(), refs = lru(1000), objects = lru(500), users = lru(1000);
  let c = null, info = null;
  const connect = async () => {
    if (c) return c;
    const n = await ora.getConnection({ user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), connectString, transportConnectTimeout: 5, connectTimeout: 5, stmtCacheSize: 50 });
    n.callTimeout = Q_TIMEOUT; n.module = 'watching-db-agent';
    c = n; info = null;
    return c;
  };
  const drop = (n) => { if (c === n) c = null; n.close({ drop: true }).catch(() => {}); };
  // heavy: 시간 제한에 걸려도 접속이 끊긴 것으로 보지 않는다
  const q = async (sql, binds = [], heavy) => {
    const n = await connect();
    try {
      const r = await n.execute(tagged(sql), binds, { outFormat: ora.OUT_FORMAT_ARRAY, fetchArraySize: 500, prefetchRows: 100 });
      const names = (r.metaData || []).map((m) => m.name.toLowerCase());
      return (r.rows || []).map((row) => Object.fromEntries(names.map((k, i) => [k, row[i]])));
    } catch (e) {
      e.timeout = /NJS-123|DPI-1067|ORA-01013|ORA-03156/.test(e.message);
      if ((e.timeout && !heavy) || /NJS-(003|018|500|501|503|510|521)\b|DPI-1010|DPI-1080|ORA-(00028|01012|01089|01092|02396|03113|03114|03135|12\d{3})\b/.test(e.message)) { drop(n); e.lost = true; }
      throw e;
    }
  };
  // 이름이 여럿인 조회는 자리 수를 고정한다: 개수만큼 다른 문장이 생겨 DB 의 문장 보관함(shared pool)을 어지르지 않게
  const byIds = async (ids, make) => { const out = []; for (let i = 0; i < ids.length; i += 50) { const part = ids.slice(i, i + 50); out.push(...await q(make(slots(50, (k) => `:${k + 1}`)), Array.from({ length: 50 }, (_, k) => part[k] ?? null))); } return out; };
  const USERS = "SELECT username FROM dba_users WHERE oracle_maintained = 'N'";
  async function about() {
    if (info) return info;
    const n = await connect();
    const [me] = await q("SELECT SYS_CONTEXT('USERENV','CON_NAME') AS con, SYS_CONTEXT('USERENV','DB_NAME') AS db, SYS_CONTEXT('USERENV','INSTANCE') AS inst FROM dual");
    const lim = await soft('limit', () => q("SELECT name, value FROM v$parameter WHERE name IN ('sessions', 'processes')"), []);
    info = { version: `Oracle ${n.oracleServerVersionString || ''}`.trim(), dbname: me.con && me.con !== 'CDB$ROOT' ? me.con : me.db, inst: num(me.inst), max: lim.length ? Math.min(...lim.map((x) => num(x.value)).filter(Boolean)) : null };
    return info;
  }
  return {
    engine: 'oracle',
    async collect(light) {
      if (light) return { sessions: await this.sessions(true) };
      const me = await about();
      if (me.max == null) info = null; // 권한을 나중에 주면 다시 읽는다
      const sessions = await this.sessions();
      const st = Object.fromEntries((await soft('sysstat', () => q(`SELECT name, value FROM v$sysstat WHERE name IN (${slots(Object.keys(ORA_STAT).length, (i) => `:${i + 1}`)})`, Object.keys(ORA_STAT)), [])).map((r) => [ORA_STAT[r.name], num(r.value)]));
      const [n] = await soft('count', () => q('SELECT COUNT(*) AS n FROM v$session'), [{ n: null }]);
      const mem = await soft('mem', () => q("SELECT 'sga' AS k, SUM(value) AS v FROM v$sga UNION ALL SELECT 'pga', value FROM v$pgastat WHERE name = 'total PGA allocated'"), []);
      // PDB 안에서 v$pgastat 은 그 PDB 의 것만 준다. 프로세스마다의 합을 먼저 쓴다
      const [pga] = await soft('pga', () => q('SELECT SUM(pga_alloc_mem) AS v FROM v$process'), [{ v: null }]);
      if (pga && pga.v != null) { const i = mem.find((x) => x.k === 'pga'); if (i) i.v = pga.v; else mem.push({ k: 'pga', v: pga.v }); }
      const r = rate(st), logical = (r.diff('cr') || 0) + (r.diff('cu') || 0);
      const spaces = await this.spaces().catch((e) => { if (e.lost) throw e; return []; });
      const m = {
        conn: n.n, maxConn: me.max, size: spaces.length ? spaces.filter((x) => x.kind === 'data').reduce((a, x) => a + x.used, 0) : null,
        tps: r.rate('commit') == null ? null : r.rate('commit') + r.rate('rollback'), rollback: r.rate('rollback'), hit: logical > 0 ? Math.max(0, 1 - r.diff('disk') / logical) * 100 : null,
        rowsRead: r.rate('scanRows') == null ? null : r.rate('scanRows') + (r.rate('idRows') || 0), deadlocks: r.diff('dead'), tempBytes: r.rate('temp'),
      };
      const x = { execs: r.rate('execs'), hardParse: r.rate('hardParse'), redo: r.rate('redo'), readBytes: r.rate('readBytes'), ...Object.fromEntries(mem.map((k) => [k.k, num(k.v)])) };
      return { version: me.version, dbname: me.dbname, m, x, sessions, repl: await this.repl(), limits: [...limits] };
    },
    async sessions(light) {
      const { inst } = await about();
      let rows;
      try {
        // 가볍게 볼 때는 일하는 세션만 본다
        rows = await q(`SELECT * FROM (SELECT s.sid, s.username, s.program, s.module, s.machine, s.port, s.status, s.state, s.event, s.wait_class, s.p1, s.p2, s.blocking_session AS bs, s.blocking_instance AS bi, s.blocking_session_status AS bst,
          s.last_call_et AS call_s, (SYSDATE - s.sql_exec_start) * 86400 AS exec_s, (SYSDATE - s.logon_time) * 86400 AS since_s, NVL(s.sql_id, s.prev_sql_id) AS sql_id, s.row_wait_obj# AS obj, s.schemaname${light ? '' : ', s.taddr, (SYSDATE - t.start_date) * 86400 AS tx_s'}
          FROM v$session s ${light ? '' : 'LEFT JOIN v$transaction t ON t.addr = s.taddr '}WHERE s.type = 'USER' AND s.username IS NOT NULL AND s.sid <> SYS_CONTEXT('USERENV', 'SID')${light ? " AND s.status = 'ACTIVE'" : ''}
          ORDER BY ${light ? '' : "CASE WHEN s.status = 'ACTIVE' THEN 0 WHEN s.taddr IS NOT NULL THEN 1 ELSE 2 END, "}s.last_call_et DESC) WHERE ROWNUM <= 500`);
        limits.delete('process');
      } catch (e) {
        if (e.lost || !denied(e)) throw e;
        limits.add('process'); // 계정에 권한이 없다: 접속은 되므로 접속 불가로 알리지 않는다
        return [];
      }
      const need = [...new Set(rows.map((s) => s.sql_id).filter(texts.need))];
      for (const r of await soft('text', () => byIds(need, (b) => `SELECT sql_id, DBMS_LOB.SUBSTR(sql_fulltext, 1000, 1) AS txt FROM v$sqlstats WHERE sql_id IN (${b})`), [])) { const t = cut(r.txt, 1500); texts.set(r.sql_id, t); refs.set(t, r.sql_id); }
      need.forEach(texts.miss);
      const LOCK = /^enq: |^library cache (lock|pin)|^row cache lock/;
      const isLock = (s) => s.status === 'ACTIVE' && s.state === 'WAITING' && LOCK.test(s.event || '') && (s.bst === 'VALID' || /^enq: T[XM] /.test(s.event));
      const target = (s) => (/^enq: TM /.test(s.event) ? num(s.p2) : num(s.obj));
      const objs = [...new Set(rows.filter(isLock).map(target).filter((id) => id > 0 && !objects.has(id)))];
      if (objs.length) for (const o of await soft('obj', () => byIds(objs, (b) => `SELECT object_id AS id, owner, object_name AS name FROM dba_objects WHERE object_id IN (${b})`), [])) objects.set(num(o.id), `${o.owner}.${o.name}`);
      const now = Date.now();
      return rows.map((s) => {
        const lock = isLock(s), ddl = /^library cache|^row cache/.test(s.event || '');
        // 메시지를 기다리며 쉬는 작업은 일하는 것으로 세지 않는다. DBMS_SESSION.SLEEP 은 문장이 도는 중이다
        const busy = s.status === 'ACTIVE' && !(s.state === 'WAITING' && s.wait_class === 'Idle' && !/^PL\/SQL lock timer/.test(s.event));
        // 문장을 시작한 시각을 쓴다. 다만 결과를 조금씩 받아 가는 문장은 시작한 지 오래라 "지금 부른 지"보다 훨씬 크다
        const run = s.exec_s != null && num(s.exec_s) <= num(s.call_s) + 4 ? num(s.exec_s) : num(s.call_s);
        return {
          id: num(s.sid), ...(s.username === 'SYS' && /\((J|M|W|P|SMCO)[0-9A-Z]*\)$/.test(s.program || '') ? { own: true } : {}), user: s.username || '', app: cut(s.module || s.program, 80), client: cut(s.machine, 80), port: num(s.port), db: cut(s.schemaname, 80),
          state: lock ? 'lock' : busy ? 'active' : s.taddr ? 'idle-tx' : 'idle', wait: busy && s.state === 'WAITING' ? cut(`${s.wait_class}: ${s.event}`, 100) : '',
          runMs: busy ? Math.max(0, Math.round(run * 1000)) : 0, started: busy ? now - Math.round(run * 1000) : 0, xactMs: s.tx_s == null ? 0 : Math.max(0, Math.round(num(s.tx_s) * 1000)),
          since: now - Math.round(num(s.since_s) * 1000), idleMs: busy ? 0 : num(s.call_s) * 1000, sql: texts.get(s.sql_id) || '',
          // 다른 인스턴스(RAC)의 세션이 막고 있으면 이 목록에 없는 번호로 남긴다
          blockedBy: lock && s.bst === 'VALID' ? [num(s.bi) && num(s.bi) !== inst ? num(s.bi) * 1000000 + num(s.bs) : num(s.bs)].filter((b) => b !== num(s.sid)) : [],
          lock: lock ? { kind: ddl ? 'ddl' : /^enq: TX - row/.test(s.event) ? 'row' : /^enq: TM/.test(s.event) ? 'table' : 'object', mode: ddl ? '' : ORA_MODE[num(s.p1) & 0xffff] || '', held: '', obj: objects.get(target(s)) || '', index: '' } : undefined,
        };
      });
    },
    // 복제 (Data Guard)
    async repl() {
      try {
        const [d] = await soft('dbrole', () => q('SELECT database_role AS role FROM v$database'), []);
        if (!d) return { role: 'unknown', denied: true, error: '' };
        if (/STANDBY/.test(d.role)) {
          const lags = await q("SELECT name, EXTRACT(DAY FROM TO_DSINTERVAL(value)) * 86400 + EXTRACT(HOUR FROM TO_DSINTERVAL(value)) * 3600 + EXTRACT(MINUTE FROM TO_DSINTERVAL(value)) * 60 + EXTRACT(SECOND FROM TO_DSINTERVAL(value)) AS sec FROM v$dataguard_stats WHERE name IN ('apply lag', 'transport lag')");
          const lag = lags.find((l) => l.name === 'apply lag');
          const [p] = await soft('mrp', () => q("SELECT COUNT(*) AS n FROM v$managed_standby WHERE process LIKE 'MRP%'"), [{ n: 1 }]);
          return { role: 'replica', lagSec: lag && lag.sec != null ? num(lag.sec) : null, source: '', stopped: num(p.n) === 0, replicas: [] };
        }
        const reps = await soft('dest', () => q("SELECT a.destination, a.db_unique_name AS name, a.status, a.error, a.transmit_mode FROM v$archive_dest a WHERE a.target = 'STANDBY' AND a.status <> 'INACTIVE'"), []);
        return { role: reps.length ? 'primary' : 'none', replicas: reps.slice(0, 20).map((x) => ({ name: cut(x.name, 60), client: cut(x.destination, 60), state: x.status === 'VALID' ? 'streaming' : cut(x.status, 20), sync: /SYNC/.test(x.transmit_mode) && !/ASYNC/.test(x.transmit_mode) ? 'sync' : 'async', lagSec: null, lagBytes: null })) };
      } catch (e) { if (e.lost) throw e; return { role: 'unknown', denied: denied(e), error: cut(e.message, 200) }; }
    },
    // 테이블스페이스 (1분마다)
    spaces() {
      return slow('spaces', 60000, async () => (await q('SELECT u.tablespace_name AS name, t.contents AS kind, u.used_space * t.block_size AS used, u.tablespace_size * t.block_size AS max, (SELECT SUM(f.bytes) FROM dba_data_files f WHERE f.tablespace_name = u.tablespace_name) AS size_now FROM dba_tablespace_usage_metrics u JOIN dba_tablespaces t ON t.tablespace_name = u.tablespace_name', [], true))
        .map((s) => ({ name: s.name, kind: { TEMPORARY: 'temp', UNDO: 'undo' }[s.kind] || 'data', used: num(s.used), size: s.size_now == null ? null : num(s.size_now), max: num(s.max) })).sort((a, b) => b.used / b.max - a.used / a.max), []);
    },
    async stats() {
      const out = { tables: [], unused: [], stmts: [], stmtState: 'denied', notes: [] };
      const tryIt = async (note, fn) => { try { return await fn(); } catch (e) { if (e.lost) throw e; out.notes.push(note); return []; } };
      const [up] = await soft('up', () => q('SELECT (SYSDATE - startup_time) * 86400 AS s FROM v$instance'), []);
      out.since = up ? Date.now() - num(up.s) * 1000 : 0;
      out.params = await soft('params', async () => (await q(`SELECT name, display_value AS v, value, isdefault FROM v$parameter WHERE name IN (${slots(ORA_PARAMS.length, (i) => `:${i + 1}`)})`, ORA_PARAMS)).map((p) => ({ name: p.name, value: ORA_BYTES.has(p.name) ? size(num(p.value)) : cut(p.v, 200), set: p.isdefault === 'FALSE', wait: false })), []);
      out.spaces = await tryIt('spaces', () => this.spaces());
      // 크기는 세그먼트(디스크에서 차지한 자리)를 더해야 알 수 있어, 테이블이 많으면 무겁다 → 10분마다
      out.tables = await tryIt('tables', () => slow('tables', 600000, async () => {
        const rows = await q(`SELECT x.*, t.num_rows, (SYSDATE - t.last_analyzed) * 86400 AS ana FROM (SELECT * FROM (SELECT owner, tbl, SUM(bytes) AS total, SUM(ix) AS idx FROM (
            SELECT s.owner, s.segment_name AS tbl, s.bytes, 0 AS ix FROM dba_segments s WHERE s.segment_type LIKE 'TABLE%' AND s.owner IN (${USERS})
            UNION ALL SELECT i.table_owner, i.table_name, s.bytes, s.bytes FROM dba_segments s JOIN dba_indexes i ON i.owner = s.owner AND i.index_name = s.segment_name WHERE s.segment_type LIKE 'INDEX%' AND s.owner IN (${USERS})
            UNION ALL SELECT l.owner, l.table_name, s.bytes, 0 FROM dba_segments s JOIN dba_lobs l ON l.owner = s.owner AND l.segment_name = s.segment_name WHERE s.segment_type LIKE 'LOB%' AND s.owner IN (${USERS})
          ) WHERE tbl NOT LIKE 'BIN$%' GROUP BY owner, tbl ORDER BY 3 DESC) WHERE ROWNUM <= 100) x LEFT JOIN dba_tables t ON t.owner = x.owner AND t.table_name = x.tbl`, [], true);
        // 어떻게 읽었나: 보관함에 남아 있는 문장들의 실행 계획과 실행 횟수로 센다
        const reads = new Map();
        for (const r of await soft('reads', () => q(`SELECT NVL(i.table_owner, p.object_owner) AS owner, NVL(i.table_name, p.object_name) AS name, SUM(DECODE(p.operation, 'TABLE ACCESS', s.executions, 0)) AS seq, SUM(DECODE(p.operation, 'INDEX', s.executions, 0)) AS idx
          FROM v$sql_plan p JOIN v$sql s ON s.sql_id = p.sql_id AND s.child_number = p.child_number LEFT JOIN dba_indexes i ON p.operation = 'INDEX' AND i.owner = p.object_owner AND i.index_name = p.object_name
          WHERE (p.operation = 'INDEX' OR (p.operation = 'TABLE ACCESS' AND p.options LIKE '%FULL%')) AND p.object_owner IN (${USERS}) GROUP BY NVL(i.table_owner, p.object_owner), NVL(i.table_name, p.object_name)`, [], true), null) || []) reads.set(`${r.owner}.${r.name}`, r);
        const read = (t, k) => num((reads.get(`${t.owner}.${t.tbl}`) || {})[k]);
        const now = Date.now();
        return rows.map((t) => ({ name: `${t.owner}.${t.tbl}`, rows: t.num_rows == null ? null : num(t.num_rows), // 통계를 낸 적이 없으면 0 이 아니라 모르는 것이다 (세어 보면 DB 에 짐이 된다)
           size: num(t.total), idxSize: num(t.idx), seqScan: read(t, 'seq'), seqRows: null, idxScan: read(t, 'idx'), idxRows: null, dead: null, ana: t.ana == null ? null : now - num(t.ana) * 1000 })).sort((a, b) => b.size - a.size);
      }, []));
      out.tablesAt = slow.at('tables');
      // 쓰이지 않은 인덱스 (12.2 이상). 만든 지 하루가 안 된 것은 아직 판단하지 않는다
      out.unused = await tryIt('usage', () => slow('unused', 600000, async () => {
        const used = new Set((await q('SELECT owner, name FROM dba_index_usage WHERE total_access_count > 0', [], true)).map((x) => `${x.owner}.${x.name}`));
        const list = (await q(`SELECT i.owner, i.table_owner, i.table_name AS tbl, i.index_name AS name FROM dba_indexes i WHERE i.owner IN (${USERS}) AND i.uniqueness = 'NONUNIQUE' AND i.index_type NOT LIKE 'LOB%'`, [], true)).filter((x) => !used.has(`${x.owner}.${x.name}`));
        const info = new Map(list.length ? (await q(`SELECT o.owner, o.object_name AS name, SYSDATE - o.created AS days FROM dba_objects o WHERE o.object_type = 'INDEX' AND o.owner IN (${USERS})`, [], true)).map((o) => [`${o.owner}.${o.name}`, num(o.days)]) : []);
        const bytes = new Map(list.length ? (await q(`SELECT owner, segment_name AS name, SUM(bytes) AS n FROM dba_segments WHERE segment_type LIKE 'INDEX%' AND owner IN (${USERS}) GROUP BY owner, segment_name`, [], true)).map((o) => [`${o.owner}.${o.name}`, num(o.n)]) : []);
        return list.filter((x) => info.get(`${x.owner}.${x.name}`) >= 1).map((x) => ({ table: `${x.table_owner}.${x.tbl}`, name: x.name, size: bytes.get(`${x.owner}.${x.name}`) ?? null })).sort((a, b) => (b.size || 0) - (a.size || 0)).slice(0, 50);
      }, []));
      try {
        const own = new Set((await slow('system', 3600000, () => q("SELECT username FROM dba_users WHERE oracle_maintained = 'Y'"), [])).map((x) => x.username));
        out.stmts = await slow('stmts', 55000, async () => {
          // 값만 다른 문장은 DB 가 같은 서명(force_matching_signature)을 준다
          const rows = await q(`SELECT * FROM (SELECT DECODE(force_matching_signature, 0, sql_id, TO_CHAR(force_matching_signature)) AS id, MAX(sql_id) KEEP (DENSE_RANK LAST ORDER BY last_active_time, sql_id) AS sql_id, SUM(executions) AS calls, SUM(elapsed_time) / 1000 AS ms,
            SUM(rows_processed) AS n_rows, SUM(disk_reads) AS disk, SUM(buffer_gets) AS gets, SUM(concurrency_wait_time + application_wait_time) / 1000 AS lock_ms, SUM(direct_writes) AS tmp, (SYSDATE - MAX(last_active_time)) * 86400 AS ago
            FROM v$sqlstats GROUP BY DECODE(force_matching_signature, 0, sql_id, TO_CHAR(force_matching_signature)) ORDER BY 4 DESC) WHERE ROWNUM <= 200`, [], true);
          const text = new Map((await byIds(rows.map((r) => r.sql_id), (b) => `SELECT s.sql_id, DBMS_LOB.SUBSTR(s.sql_fulltext, 1000, 1) AS txt, (SELECT MIN(v.parsing_schema_name) FROM v$sql v WHERE v.sql_id = s.sql_id) AS usr FROM v$sqlstats s WHERE s.sql_id IN (${b})`)).map((t) => [t.sql_id, t]));
          for (const r of rows) { const t = text.get(r.sql_id); if (t && t.usr) users.set(String(r.id), t.usr); else if (t) t.usr = users.get(String(r.id)); } // 누가 돌렸는지는 문장이 보관함에서 밀려나면 사라져, 알게 된 것을 기억해 둔다. 끝내 모르는 것은 DB 가 스스로 돌린 것이다
          const now = Date.now();
          const list = rows.map((r) => ({ r, t: text.get(r.sql_id) })).filter(({ t }) => t && t.txt && t.usr && !own.has(t.usr) && !t.txt.includes(TAG)).slice(0, 50).map(({ r, t }) => {
            const sql = shape(t.txt).slice(0, 600), calls = num(r.calls), hit = num(r.gets) > 0 ? Math.max(0, 1 - num(r.disk) / num(r.gets)) * 100 : null;
            refs.set(sql, r.sql_id);
            return { id: String(r.id), sql, calls, totalMs: num(r.ms), avgMs: calls ? num(r.ms) / calls : num(r.ms), maxMs: null, rows: num(r.n_rows), disk: num(r.disk), hitPct: hit, tmp: num(r.tmp), lockMs: num(r.lock_ms), user: cut(t.usr, 60), last: now - num(r.ago) * 1000 };
          });
          const d = delta(list); out.stmtSec = d.sec;
          return d.list;
        }, null);
        out.stmtState = 'ok';
      } catch (e) { if (e.lost) throw e; out.stmtState = denied(e) ? 'denied' : 'error'; out.stmtError = cut(e.message, 200); }
      return out;
    },
    // DB 가 실제로 쓴 실행 계획을 보관함에서 꺼낸다 (테이블을 읽을 권한이 없어도 되고, 새로 만들지도 않는다)
    async explain(sql) {
      let id = refs.get(sql);
      if (!id) { // 에이전트를 다시 켠 뒤라면 최근 문장에서 같은 것을 찾는다
        const want = shape(sql).slice(0, 600);
        const hit = (await q('SELECT * FROM (SELECT sql_id, DBMS_LOB.SUBSTR(sql_fulltext, 1000, 1) AS txt FROM v$sqlstats ORDER BY last_active_time DESC) WHERE ROWNUM <= 1000', [], true)).find((r) => shape(r.txt).slice(0, 600) === want);
        if (hit) id = hit.sql_id;
      }
      const rows = id ? await q("SELECT plan_table_output AS line FROM TABLE(DBMS_XPLAN.DISPLAY_CURSOR(:1, NULL, 'TYPICAL'))", [id]) : [];
      const text = rows.map((r) => r.line || '').join('\n');
      if (!id || /cannot be found|NOTE: cannot fetch plan/i.test(text)) throw new Error(NO_PLAN);
      return { text, actual: true };
    },
    async kill(id, mode, since) {
      // 세션 번호는 다시 쓰인다. 화면에서 본 그 접속이 맞는지 접속한 때로 확인한다
      const [s] = await q("SELECT serial# AS serial, (SYSDATE - logon_time) * 86400 AS s FROM v$session WHERE sid = :1 AND type = 'USER'", [id]);
      if (!s || !since || Math.abs(Date.now() - num(s.s) * 1000 - since) > 3000) throw new Error(GONE);
      const n = await connect(), who = `${Math.trunc(id)}, ${Math.trunc(num(s.serial))}`;
      try { await n.execute(mode === 'terminate' ? `ALTER SYSTEM KILL SESSION '${who}' IMMEDIATE` : `ALTER SYSTEM CANCEL SQL '${who}'`); } catch (e) {
        if (/ORA-0?0031\b/.test(e.message)) return { ok: true }; // 표시해 두었고, 되돌리기가 끝나면 사라진다
        if (/ORA-0?0030\b|ORA-0?0026\b/.test(e.message)) throw new Error(GONE);
        if (/ORA-01031/.test(e.message)) throw new Error('DB 에이전트의 계정에 세션을 끊을 권한이 없습니다 (ALTER SYSTEM 권한이 필요합니다).');
        if (/ORA-0?(2000|2065|0900)\b/.test(e.message) && mode !== 'terminate') throw new Error('쿼리만 취소하기는 Oracle 18c 이상에서 됩니다. 세션 끊기를 쓰세요.');
        throw e;
      }
      return { ok: true };
    },
  };
}

// ---------- SQL Server (2014 이상) ----------
const MS_COUNT = { 'User Connections': 'conn', 'Batch Requests/sec': 'batch', 'Transactions/sec': 'tran', 'Number of Deadlocks/sec': 'dead', 'Buffer cache hit ratio': 'hit', 'Buffer cache hit ratio base': 'hitBase', 'Page life expectancy': 'ple', 'SQL Compilations/sec': 'compiles', 'Memory Grants Pending': 'grants', 'Total Server Memory (KB)': 'mem', 'Page reads/sec': 'reads', 'Page writes/sec': 'writes', 'Log Bytes Flushed/sec': 'log' };
const MS_PARAMS = ['max server memory (MB)', 'min server memory (MB)', 'max degree of parallelism', 'cost threshold for parallelism', 'max worker threads', 'user connections', 'optimize for ad hoc workloads', 'fill factor (%)', 'blocked process threshold (s)', 'remote query timeout (s)', 'query wait (s)', 'query governor cost limit', 'min memory per query (KB)', 'network packet size (B)', 'recovery interval (min)', 'priority boost', 'lightweight pooling', 'locks', 'nested triggers', 'backup compression default', 'clr enabled', 'xp_cmdshell', 'remote admin connections', 'default trace enabled', 'contained database authentication', 'tempdb metadata memory-optimized', 'show advanced options'];
const MS_DB_PARAMS = ['recovery_model_desc', 'compatibility_level', 'is_read_committed_snapshot_on', 'is_auto_shrink_on', 'is_auto_close_on', 'is_auto_update_stats_on', 'page_verify_option_desc'];
const MS_SLEEP = /^(BROKER_RECEIVE_WAITFOR|SP_SERVER_DIAGNOSTICS_SLEEP|XE_LIVE_TARGET_TVF|TRACEWRITE)$/; // 메시지를 기다리며 쉬는 요청
function mssql(db) {
  const { Connection, Request, TYPES } = require('tedious');
  const u = new URL(db.url), opt = (k) => u.searchParams.get(k), one = decodeURIComponent(u.pathname.slice(1)), host = u.hostname.replace(/^\[|\]$/g, ''), trust = opt('trustServerCertificate') === 'true';
  const limits = new Set(), soft = gate(), slow = spaced(), rate = rates(), delta = deltas();
  const texts = textCache(), refs = lru(1000), objects = lru(500);
  let c = null, info = null, seen = new Map();
  const connect = async () => {
    if (c) return c;
    const n = new Connection({
      server: host, authentication: { type: 'default', options: { userName: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } },
      options: { ...(opt('instanceName') ? { instanceName: opt('instanceName') } : { port: Number(u.port) || 1433 }), database: one || 'master', encrypt: opt('encrypt') !== 'false', trustServerCertificate: trust, ...(trust && require('node:net').isIP(host) ? { serverName: 'sqlserver' } : {}), // 인증서의 이름을 확인하지 않을 때, 이름 자리에 IP 를 넣지 않는다
        connectTimeout: 5000, requestTimeout: Q_TIMEOUT, appName: 'watching-db-agent', readOnlyIntent: opt('readOnlyIntent') === 'true' },
    });
    n.on('error', () => { if (c === n) c = null; });
    n.on('end', () => { if (c === n) c = null; });
    let first = null; // "그 DB 를 열 수 없다"가 먼저 오고 "로그인 실패"가 뒤에 온다. 까닭은 앞의 것이다
    n.on('errorMessage', (m) => { first ||= m; });
    await new Promise((ok, no) => n.connect((e) => { if (!e) return ok(); n.close(); if (first && first.number === 4060) e.message = first.message; no(e); }));
    // 이 접속이 다른 일을 막거나 기다리게 하지 않게: 락을 잡지 않고 읽고, 2초 넘게 기다리지 않고, 교착이 나면 이쪽이 물러난다
    try { await new Promise((ok, no) => n.execSqlBatch(new Request('SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SET LOCK_TIMEOUT 2000; SET DEADLOCK_PRIORITY LOW;', (e) => (e ? no(e) : ok())))); } catch (e) { n.close(); throw e; }
    c = n; info = null;
    return c;
  };
  const q = async (sql, args = [], heavy) => {
    const n = await connect();
    try {
      return await new Promise((ok, no) => {
        const rows = [], r = new Request(tagged(sql), (e) => (e ? no(e) : ok(rows)));
        for (const [name, type, v] of args) r.addParameter(name, TYPES[type], v);
        r.on('row', (cols) => rows.push(Object.fromEntries(cols.map((x) => [x.metadata.colName, x.value]))));
        n.execSql(r);
      });
    } catch (err) {
      const e = err && err.errors && err.errors[0] ? err.errors[0] : err; // 여러 에러가 함께 오면 첫 번째가 까닭이다
      e.timeout = e.code === 'ETIMEOUT';
      // SQL 에러(번호가 있는 것)는 연결이 멀쩡한 것
      if ((e.timeout && !heavy) || (!e.timeout && !e.number) || n.closed) { if (c === n) c = null; n.close(); e.lost = true; }
      throw e;
    }
  };
  const quoted = (name) => `[${String(name).replace(/]/g, ']]')}]`;
  // 그 DB 안에서 실행한다 (이름 · 통계 함수는 지금 DB 의 것만 답한다)
  const inDb = (name, sql, heavy) => q(`EXEC ${quoted(name)}.sys.sp_executesql N'${tagged(sql).replace(/'/g, "''")}'`, [], heavy);
  async function about() {
    if (info) return info;
    const [v] = await q("SELECT CAST(SERVERPROPERTY('ProductVersion') AS varchar(40)) AS ver, CAST(SERVERPROPERTY('ProductMajorVersion') AS varchar(10)) AS major, CAST(SERVERPROPERTY('Edition') AS varchar(60)) AS ed, CAST(SERVERPROPERTY('IsHadrEnabled') AS int) AS hadr, @@MAX_CONNECTIONS AS max_conn, (SELECT CAST(value_in_use AS int) FROM sys.configurations WHERE name = 'user connections') AS cap");
    const year = { 11: 2012, 12: 2014, 13: 2016, 14: 2017, 15: 2019, 16: 2022, 17: 2025 }[parseInt(v.ver, 10)] || '';
    info = { version: `SQL Server ${year} ${v.ver} ${v.ed || ''}`.replace(/\s+/g, ' ').trim(), hadr: num(v.hadr), max: num(v.cap) || num(v.max_conn) };
    return info;
  }
  // 볼 DB 들: 접속 주소에 적힌 하나, 없으면 SQL Server 가 스스로 쓰는 것을 뺀 모두
  async function bases() {
    const rows = await q(`SELECT name, HAS_DBACCESS(name) AS ok FROM sys.databases WHERE state = 0 AND ${one ? 'name = DB_NAME()' : 'database_id > 4'} ORDER BY name`);
    const list = rows.filter((d) => num(d.ok)).map((d) => d.name);
    return { list: list.slice(0, 50), hidden: rows.length - list.length };
  }
  const each = async (fn) => { const { list } = await bases(), out = []; for (const name of list) { try { out.push(...(await fn(name))); } catch (e) { if (e.lost) throw e; } } return out; };
  const named = (base, sch, name) => [one ? '' : base, one && sch === 'dbo' ? '' : sch, name].filter(Boolean).join('.');
  // 필요한 문장의 글만 가져온다 (같은 문장을 매초 다시 읽지 않게 기억해 둔다)
  const keyOf = (s) => (s.h ? `${s.h.toString('hex')}:${num(s.so)}:${s.eo == null ? -1 : num(s.eo)}` : '');
  async function loadTexts(list) {
    const need = [...new Map(list.filter((s) => texts.need(keyOf(s))).map((s) => [keyOf(s), s])).values()];
    for (let i = 0; i < need.length; i += 20) {
      const part = need.slice(i, i + 20), args = [];
      for (let k = 0; k < 20; k++) { const s = part[k]; args.push([`h${k}`, 'VarBinary', s ? s.h : null], [`s${k}`, 'Int', s ? num(s.so) : 0], [`e${k}`, 'Int', s && s.eo != null ? num(s.eo) : -1]); }
      const rows = await soft('text', () => q(`SELECT v.i, CASE WHEN t.text LIKE '%sys.plan[_]persist[_]%' THEN 1 ELSE 0 END AS inner_job, SUBSTRING(t.text, v.s / 2 + 1, CASE WHEN v.e < v.s THEN 4000 ELSE (v.e - v.s) / 2 + 1 END) AS txt FROM (VALUES ${slots(20, (k) => `(${k}, @h${k}, @s${k}, @e${k})`)}) v(i, h, s, e) CROSS APPLY sys.dm_exec_sql_text(v.h) t WHERE v.h IS NOT NULL`, args), []);
      for (const r of rows) texts.set(keyOf(part[r.i]), r.inner_job ? TAG : cut(r.txt, 4000)); // 쿼리 저장소가 스스로 도는 문장은 뺀다
      part.forEach((s) => texts.miss(keyOf(s)));
    }
  }
  // 락이 걸린 자리(KEY: 5:7205… · OBJECT: 5:1234…)를 테이블 이름으로
  async function lockTarget(res) {
    const m = /^(KEY|PAGE|RID|OBJECT|HOBT|EXTENT|METADATA|APPLICATION|DATABASE):?\s*(?:(\d+)(?::(\d+))?)?/.exec(res || '');
    if (!m) return { kind: 'object', obj: '', index: '' };
    const kind = { KEY: 'row', RID: 'row', PAGE: 'page', OBJECT: 'table', HOBT: 'table', METADATA: 'ddl' }[m[1]] || 'object', k = `${m[1]}:${m[2]}:${m[3]}`;
    if (!['KEY', 'OBJECT', 'HOBT'].includes(m[1]) || !m[3]) return { kind, obj: '', index: '' };
    if (!objects.has(k)) {
      const [d] = await soft('dbn', () => q('SELECT name FROM sys.databases WHERE database_id = @d', [['d', 'Int', Number(m[2])]]), []);
      const [o] = d ? await soft('obj', () => inDb(d.name, m[1] === 'OBJECT' ? `SELECT OBJECT_SCHEMA_NAME(${m[3]}) AS sch, OBJECT_NAME(${m[3]}) AS name, NULL AS idx` : `SELECT OBJECT_SCHEMA_NAME(p.object_id) AS sch, OBJECT_NAME(p.object_id) AS name, i.name AS idx FROM sys.partitions p JOIN sys.indexes i ON i.object_id = p.object_id AND i.index_id = p.index_id WHERE p.hobt_id = ${m[3]}`), []) : [];
      if (!o || !o.name) return { kind, obj: '', index: '' };
      objects.set(k, { obj: named(d.name, o.sch, o.name), index: o.idx || '' });
    }
    return { kind, ...objects.get(k) };
  }
  return {
    engine: 'mssql',
    async collect(light) {
      if (light) return { sessions: await this.sessions(true) };
      const me = await about();
      const [p] = await q("SELECT HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER STATE') AS ok, DB_NAME() AS name");
      if (num(p.ok)) limits.delete('process'); else limits.add('process');
      const sessions = await this.sessions();
      const keys = Object.keys(MS_COUNT);
      const st = {};
      for (const r of await soft('perf', () => q(`SELECT RTRIM(counter_name) AS k, RTRIM(instance_name) AS i, cntr_value AS v FROM sys.dm_os_performance_counters WHERE counter_name IN (${slots(keys.length, (i) => `@k${i}`)}) AND instance_name IN ('', '_Total', @db)`, [...keys.map((k, i) => [`k${i}`, 'NVarChar', k]), ['db', 'NVarChar', one || '_Total']]), [])) {
        const k = MS_COUNT[r.k] || MS_COUNT[keys.find((x) => x.toLowerCase() === r.k.toLowerCase())];
        if (k === 'tran' || k === 'log' ? r.i.toLowerCase() === (one || '_Total').toLowerCase() : r.i === '' || r.i === '_Total') st[k] = num(r.v);
      }
      const r = rate(st);
      const [f] = await soft('size', () => q(`SELECT SUM(CAST(size AS bigint)) * 8192 AS size${one ? '' : ', (SELECT COUNT(*) FROM sys.databases WHERE database_id > 4) AS dbs'} FROM ${one ? 'sys.database_files' : 'sys.master_files WHERE database_id > 4'}`), [{ size: null }]);
      if (!one && f.dbs != null && num(f.dbs) === 0) { f.size = 0; limits.add('nodb'); } else limits.delete('nodb'); // 볼 수 없는 것이 아니라 사용자가 만든 DB 가 없다
      const [t] = await soft('tempdb', () => q('SELECT SUM(CAST(user_object_reserved_page_count + internal_object_reserved_page_count + version_store_reserved_page_count AS bigint)) * 8192 AS used FROM tempdb.sys.dm_db_file_space_usage'), [{ used: null }]);
      const m = { conn: st.conn ?? null, maxConn: me.max, size: f.size == null ? null : num(f.size), qps: r.rate('batch'), tps: r.rate('tran'), hit: st.hitBase ? (st.hit / st.hitBase) * 100 : null, deadlocks: r.diff('dead'), tempBytes: t.used == null ? null : num(t.used) };
      const x = { ple: st.ple, compiles: r.rate('compiles'), grants: st.grants, mem: st.mem == null ? null : st.mem * 1024, reads: r.rate('reads'), writes: r.rate('writes'), log: r.rate('log') };
      return { version: me.version, dbname: one ? p.name : '', m, x, sessions, repl: await this.repl(), limits: [...limits] };
    },
    async sessions(light) {
      let rows;
      try { rows = await q(`SELECT TOP 500 s.session_id AS id, s.login_name AS usr, s.program_name AS app, s.host_name AS host, c.client_net_address AS addr, c.client_tcp_port AS port, DB_NAME(COALESCE(r.database_id, s.database_id)) AS db,
        DATEDIFF(SECOND, s.login_time, GETDATE()) AS since_s, DATEDIFF(SECOND, s.last_request_end_time, GETDATE()) AS idle_s, s.open_transaction_count AS trans, r.request_id AS req, r.status AS rstat, r.wait_type AS wt, r.wait_resource AS res, r.blocking_session_id AS bs,
        r.total_elapsed_time AS ms, COALESCE(r.sql_handle, c.most_recent_sql_handle) AS h, r.statement_start_offset AS so, r.statement_end_offset AS eo, r.command AS cmd, r.plan_handle AS ph${light ? '' : ', (SELECT MAX(DATEDIFF(SECOND, a.transaction_begin_time, GETDATE())) FROM sys.dm_tran_session_transactions x JOIN sys.dm_tran_active_transactions a ON a.transaction_id = x.transaction_id WHERE x.session_id = s.session_id AND s.open_transaction_count > 0) AS tx_s'}
        FROM sys.dm_exec_sessions s ${light ? 'JOIN' : 'LEFT JOIN'} sys.dm_exec_requests r ON r.session_id = s.session_id LEFT JOIN sys.dm_exec_connections c ON c.session_id = s.session_id AND c.parent_connection_id IS NULL AND c.net_transport <> 'Session'
        WHERE s.is_user_process = 1 AND s.session_id <> @@SPID ORDER BY CASE WHEN r.session_id IS NOT NULL THEN 0 WHEN s.open_transaction_count > 0 THEN 1 ELSE 2 END, r.total_elapsed_time DESC`); } catch (e) {
        if (e.lost || !denied(e)) throw e;
        limits.add('process'); // 계정에 권한이 없다: 접속은 되므로 접속 불가로 알리지 않는다
        return [];
      }
      await loadTexts(rows);
      const now = Date.now(), was = seen, out = new Map();
      seen = new Map();
      for (const s of rows) {
        const busy = s.req != null && !MS_SLEEP.test(s.wt || '') && s.rstat !== 'background', lock = busy && /^LCK_/.test(s.wt || '');
        const key = keyOf(s), full = texts.get(key) || '', sql = cut(full, 1500);
        let run = 0;
        if (busy) {
          // 여러 문장을 묶은 배치 · 프로시저의 걸린 시간은 묶음 전체의 것이다. 그 안의 문장은 우리가 처음 본 때부터 잰다
          const part = num(s.so) > 0, o = was.get(s.id), first = o && o.key === key && num(s.ms) >= o.ms ? o.first : now;
          seen.set(s.id, { key, first, ms: num(s.ms) });
          run = part ? Math.min(num(s.ms), now - first) : num(s.ms);
        }
        if (sql && s.ph) refs.set(sql, { ph: s.ph, so: num(s.so), eo: s.eo == null ? -1 : num(s.eo) });
        const target = lock ? await lockTarget(s.res) : null;
        const x = {
          id: num(s.id), user: s.usr || '', app: cut(s.app, 80), client: cut(s.addr && s.addr !== '<local machine>' ? s.addr : s.host || 'local', 80), port: num(s.port), db: cut(s.db, 80),
          state: lock ? 'lock' : busy ? 'active' : num(s.trans) > 0 ? 'idle-tx' : 'idle', wait: !busy ? '' : s.wt ? cut(s.wt, 100) : s.rstat === 'runnable' ? 'RUNNABLE' : '',
          runMs: Math.max(0, run), started: busy ? now - run : 0, xactMs: num(s.trans) > 0 ? num(s.tx_s) * 1000 : 0, since: now - num(s.since_s) * 1000, idleMs: busy ? 0 : Math.max(0, num(s.idle_s)) * 1000,
          sql: sql || (busy ? cut(s.cmd, 60) : ''), blockedBy: lock && num(s.bs) > 0 && num(s.bs) !== num(s.id) ? [num(s.bs)] : [], // 음수는 주인 없는 분산 트랜잭션 등 특별한 뜻
          lock: target ? { ...target, mode: s.wt.replace(/^LCK_M_/, '').replace(/_(LOW_PRIORITY|ABORT_BLOCKERS)$/, ''), held: '' } : undefined,
        };
        const old = out.get(x.id); // 한 접속이 여러 요청을 함께 돌리면(MARS) 막힌 것, 오래된 것을 보인다
        if (!old || (x.state === 'lock' && old.state !== 'lock')) out.set(x.id, x);
      }
      return [...out.values()];
    },
    // 복제 (Always On 가용성 그룹)
    async repl() {
      if (!num((await about()).hadr)) return { role: 'none', replicas: [] };
      try {
        const rows = await q(`SELECT ar.replica_server_name AS name, d.name AS db, rs.is_local AS mine, rs.is_primary_replica AS pri, rs.synchronization_state_desc AS st, rs.is_suspended AS sus, rs.suspend_reason_desc AS why, ar.availability_mode_desc AS mode, CAST(rs.log_send_queue_size + rs.redo_queue_size AS bigint) * 1024 AS lag_b,
          DATEDIFF(SECOND, rs.last_commit_time, pr.last_commit_time) AS lag_s, rs.log_send_queue_size + rs.redo_queue_size AS q
          FROM sys.dm_hadr_database_replica_states rs JOIN sys.availability_replicas ar ON ar.replica_id = rs.replica_id JOIN sys.databases d ON d.database_id = rs.database_id
          LEFT JOIN sys.dm_hadr_database_replica_states pr ON pr.group_database_id = rs.group_database_id AND pr.is_primary_replica = 1${one ? ' WHERE rs.database_id = DB_ID()' : ''}`);
        const mine = rows.filter((r) => r.mine), lag = (r) => (num(r.q) === 0 ? 0 : r.lag_s == null ? null : Math.max(0, num(r.lag_s))); // 밀린 것이 없으면 시각 차이는 그저 한가했던 시간이다
        if (!mine.length) return { role: 'none', replicas: [] };
        if (!mine.some((r) => r.pri)) { const bad = mine.find((r) => r.sus || /NOT SYNCHRONIZING/.test(r.st)), lags = mine.map(lag).filter((v) => v != null); return { role: 'replica', lagSec: lags.length ? Math.max(...lags) : null, source: '', stopped: !!bad, error: bad ? cut(`${bad.db}: ${bad.st}${bad.why ? ` (${bad.why})` : ''}`, 200) : '', replicas: [] }; }
        return { role: 'primary', replicas: rows.filter((r) => !r.mine).slice(0, 20).map((r) => ({ name: cut(r.name, 60), client: cut(r.db, 60), state: /^SYNCHRONIZ/.test(r.st) && !r.sus ? 'streaming' : cut(r.st, 20), sync: /^SYNCHRONOUS/.test(r.mode) ? 'sync' : 'async', lagSec: lag(r), lagBytes: r.lag_b == null ? null : num(r.lag_b) })) };
      } catch (e) { if (e.lost) throw e; return { role: 'unknown', denied: denied(e), error: cut(e.message, 200) }; }
    },
    // 데이터 · 로그 파일이 얼마나 찼나 (1분마다). 저절로 커지는 파일은 정해 둔 최대와 디스크에 남은 자리 가운데 작은 쪽까지다
    async spaces() {
      return slow('spaces', 60000, async () => {
        const rows = await each(async (name) => (await inDb(name, "SELECT f.file_id AS id, f.name, f.type_desc AS kind, CAST(f.size AS bigint) * 8192 AS size, CAST(FILEPROPERTY(f.name, 'SpaceUsed') AS bigint) * 8192 AS used, f.max_size AS cap, f.growth, (SELECT v.available_bytes FROM sys.dm_os_volume_stats(DB_ID(), f.file_id) v) AS free, d.log_reuse_wait_desc AS why FROM sys.database_files f JOIN sys.databases d ON d.database_id = DB_ID() WHERE f.type IN (0, 1)", true)).map((f) => ({ ...f, base: name })));
        return rows.map((f) => {
          const now = num(f.size), limit = [num(f.cap) > 0 ? num(f.cap) * 8192 : Infinity, f.free != null ? now + num(f.free) : Infinity];
          const max = num(f.growth) === 0 ? now : Math.min(...limit);
          return { name: `${f.base}.${f.name}`, kind: f.kind === 'LOG' ? 'log' : 'data', used: num(f.used), size: now, max: Number.isFinite(max) ? Math.max(max, now) : null, note: f.kind === 'LOG' && f.why !== 'NOTHING' ? cut(f.why, 40) : '' };
        }).sort((a, b) => b.used / (b.max || Infinity) - a.used / (a.max || Infinity)).slice(0, 100);
      }, []);
    },
    async stats() {
      const out = { tables: [], unused: [], stmts: [], stmtState: 'denied', notes: [] };
      const tryIt = async (note, fn) => { try { return await fn(); } catch (e) { if (e.lost) throw e; out.notes.push(note); return []; } };
      const [up] = await soft('up', () => q('SELECT DATEDIFF(SECOND, sqlserver_start_time, GETDATE()) AS s FROM sys.dm_os_sys_info'), []);
      out.since = up ? Date.now() - num(up.s) * 1000 : 0;
      out.params = await soft('params', async () => {
        const conf = (await q(`SELECT name, CAST(value AS bigint) AS v, CAST(value_in_use AS bigint) AS now FROM sys.configurations WHERE name IN (${slots(MS_PARAMS.length, (i) => `@p${i}`)})`, MS_PARAMS.map((p, i) => [`p${i}`, 'NVarChar', p]))).map((p) => ({ name: p.name, value: String(p.now), set: null, wait: String(p.v) !== String(p.now) && !(p.name === 'min server memory (MB)' && num(p.v) === 0) })); // 최소 메모리 0 은 늘 16 으로 적용된다
        const dbs = await q(`SELECT TOP 7 name, ${MS_DB_PARAMS.join(', ')} FROM sys.databases WHERE ${one ? 'name = DB_NAME()' : 'database_id > 4'} ORDER BY name`);
        return [...conf, ...dbs.flatMap((d) => MS_DB_PARAMS.map((k) => ({ name: `[${d.name}] ${k}`, value: typeof d[k] === 'boolean' ? (d[k] ? 'on' : 'off') : String(d[k]), set: null, wait: false })))];
      }, []);
      out.spaces = await tryIt('spaces', () => this.spaces());
      const { list, hidden } = await bases();
      // 볼 수 없는 테이블은 에러 없이 빠진 채로 온다. "없다"와 "못 본다"를 가린다
      const [can] = await q("SELECT HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW ANY DEFINITION') AS def, HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER STATE') AS st");
      if (!num(can.def) || !num(can.st) || hidden || !list.length && one) out.notes.push('tables');
      out.tables = await slow('tables', 300000, async () => (await each(async (name) => (await inDb(name, `SELECT TOP 100 t.*, (SELECT MAX(STATS_DATE(z.object_id, z.stats_id)) FROM sys.stats z WHERE z.object_id = t.object_id) AS ana, u.seq, u.idx AS idx_use FROM (SELECT o.object_id, SCHEMA_NAME(o.schema_id) AS sch, o.name, SUM(CASE WHEN p.index_id < 2 THEN p.row_count ELSE 0 END) AS n_rows, SUM(p.reserved_page_count) * 8192 AS size, SUM(CASE WHEN p.index_id > 1 THEN p.reserved_page_count ELSE 0 END) * 8192 AS ix
          FROM sys.dm_db_partition_stats p JOIN sys.objects o ON o.object_id = p.object_id WHERE o.type = 'U' AND o.is_ms_shipped = 0 GROUP BY o.object_id, o.schema_id, o.name) t
          LEFT JOIN (SELECT object_id, SUM(CASE WHEN index_id < 2 THEN user_scans ELSE 0 END) AS seq, SUM(user_seeks + user_lookups + CASE WHEN index_id > 1 THEN user_scans ELSE 0 END) AS idx FROM sys.dm_db_index_usage_stats WHERE database_id = DB_ID() GROUP BY object_id) u ON u.object_id = t.object_id ORDER BY t.size DESC`, true))
        .map((t) => ({ name: named(name, t.sch, t.name), rows: num(t.n_rows), size: num(t.size), idxSize: num(t.ix), seqScan: num(t.seq), seqRows: null, idxScan: num(t.idx_use), idxRows: null, dead: null, ana: t.ana ? new Date(t.ana).getTime() : null })))).sort((a, b) => b.size - a.size).slice(0, 100), []);
      out.tablesAt = slow.at('tables');
      out.unused = await slow('unused', 300000, async () => (await each(async (name) => (await inDb(name, `SELECT TOP 50 OBJECT_SCHEMA_NAME(i.object_id) AS sch, OBJECT_NAME(i.object_id) AS tbl, i.name, (SELECT SUM(p.reserved_page_count) * 8192 FROM sys.dm_db_partition_stats p WHERE p.object_id = i.object_id AND p.index_id = i.index_id) AS size
          FROM sys.indexes i JOIN sys.objects o ON o.object_id = i.object_id AND o.type = 'U' AND o.is_ms_shipped = 0 LEFT JOIN sys.dm_db_index_usage_stats u ON u.database_id = DB_ID() AND u.object_id = i.object_id AND u.index_id = i.index_id
          WHERE i.index_id > 1 AND i.is_unique = 0 AND i.is_disabled = 0 AND i.is_hypothetical = 0 AND COALESCE(u.user_seeks + u.user_scans + u.user_lookups, 0) = 0 ORDER BY 4 DESC`, true)).map((x) => ({ table: named(name, x.sch, x.tbl), name: x.name, size: x.size == null ? null : num(x.size) })))).sort((a, b) => (b.size || 0) - (a.size || 0)).slice(0, 50), []);
      try {
        out.stmts = await slow('stmts', 55000, async () => {
          // 값만 다른 문장은 DB 가 같은 지문(query_hash)을 준다
          const rows = (await q(`SELECT TOP 200 x.*, (SELECT TOP 1 CAST(a.value AS int) FROM sys.dm_exec_plan_attributes(x.ph) a WHERE a.attribute = 'dbid') AS dbid, DB_ID() AS here FROM (SELECT query_hash AS id, sql_handle AS h, plan_handle AS ph, statement_start_offset AS so, statement_end_offset AS eo, ROW_NUMBER() OVER (PARTITION BY query_hash ORDER BY last_execution_time DESC) AS rn,
            SUM(execution_count) OVER (PARTITION BY query_hash) AS calls, SUM(total_elapsed_time) OVER (PARTITION BY query_hash) / 1000.0 AS ms, MAX(max_elapsed_time) OVER (PARTITION BY query_hash) / 1000.0 AS max_ms, SUM(total_rows) OVER (PARTITION BY query_hash) AS n_rows,
            SUM(total_physical_reads) OVER (PARTITION BY query_hash) AS disk, SUM(total_logical_reads) OVER (PARTITION BY query_hash) AS gets, DATEDIFF(SECOND, MAX(last_execution_time) OVER (PARTITION BY query_hash), GETDATE()) AS ago
            FROM sys.dm_exec_query_stats WHERE query_hash <> 0x0) x WHERE x.rn = 1 ORDER BY x.ms DESC OPTION (MAXDOP 1)`, [], true)).filter((r) => !one || num(r.dbid) === num(r.here));
          await loadTexts(rows);
          const now = Date.now();
          const d = delta(rows.map((r) => ({ r, t: texts.get(keyOf(r)) })).filter(({ t }) => t && !t.includes(TAG)).slice(0, 50).map(({ r, t }) => {
            const sql = shape(t).slice(0, 600), calls = num(r.calls);
            refs.set(sql, { ph: r.ph, so: num(r.so), eo: num(r.eo) });
            return { id: r.id.toString('hex'), sql, calls, totalMs: num(r.ms), avgMs: calls ? num(r.ms) / calls : 0, maxMs: num(r.max_ms), rows: num(r.n_rows), disk: num(r.disk), hitPct: num(r.gets) > 0 ? Math.max(0, 1 - num(r.disk) / num(r.gets)) * 100 : null, last: now - num(r.ago) * 1000 };
          }));
          out.stmtSec = d.sec;
          return d.list;
        }, null);
        out.stmtState = 'ok';
      } catch (e) { if (e.lost) throw e; out.stmtState = denied(e) ? 'denied' : 'error'; out.stmtError = cut(e.message, 200); }
      return out;
    },
    async explain(sql) {
      let ref = refs.get(sql);
      if (!ref) {
        const want = shape(sql).slice(0, 600);
        const rows = await q('SELECT TOP 500 sql_handle AS h, plan_handle AS ph, statement_start_offset AS so, statement_end_offset AS eo FROM sys.dm_exec_query_stats ORDER BY last_execution_time DESC', [], true);
        await loadTexts(rows);
        ref = rows.find((r) => shape(texts.get(keyOf(r)) || '').slice(0, 600) === want);
      }
      const [r] = ref ? await q('SELECT query_plan AS xml FROM sys.dm_exec_text_query_plan(@h, @s, @e)', [['h', 'VarBinary', ref.ph], ['s', 'Int', num(ref.so)], ['e', 'Int', num(ref.eo)]]) : [];
      if (!r || !r.xml) throw new Error(NO_PLAN);
      return { text: planText(r.xml), actual: true };
    },
    async kill(id, mode, since) {
      if (mode !== 'terminate') throw new Error('SQL Server 에는 쿼리만 취소하는 명령이 없습니다. 세션 끊기를 쓰세요.');
      const [s] = await q('SELECT DATEDIFF(SECOND, login_time, GETDATE()) AS s FROM sys.dm_exec_sessions WHERE session_id = @i AND is_user_process = 1', [['i', 'Int', id]]);
      if (!s || !since || Math.abs(Date.now() - num(s.s) * 1000 - since) > 3000) throw new Error(GONE);
      try { await q(`KILL ${Math.trunc(id)}`); } catch (e) {
        if (e.number === 6106) throw new Error(GONE);
        if (e.number === 6102 || denied(e)) throw new Error('DB 에이전트의 계정에 세션을 끊을 권한이 없습니다 (ALTER ANY CONNECTION 권한이 필요합니다).');
        throw e;
      }
      return { ok: true };
    },
  };
}
// SQL Server 의 실행 계획(XML)을 들여쓴 글로
function planText(xml) {
  const un = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x?[0-9a-f]+;/gi, ' ').replace(/&amp;/g, '&'), bare = (s) => un(s || '').replace(/[[\]]/g, '');
  const lines = [], stack = [], missing = [];
  let miss = null, group = '';
  for (const [, close, tag, raw, self] of xml.matchAll(/<(\/?)([\w:]+)((?:\s+[\w:]+="[^"]*")*)\s*(\/?)>/g)) {
    const a = (k) => (new RegExp(`\\s${k}="([^"]*)"`).exec(raw) || [])[1];
    if (tag === 'RelOp') {
      if (close) { stack.pop(); continue; }
      const op = a('PhysicalOp'), log = a('LogicalOp'), n = { depth: stack.length, op: un(op) + (log && log !== op ? ` (${un(log)})` : ''), obj: '', rows: num(a('EstimateRows')), cost: num(a('EstimatedTotalSubtreeCost')) };
      lines.push(n); if (!self) stack.push(n);
    } else if (tag === 'Object' && !close && stack.length) { const n = stack[stack.length - 1]; if (!n.obj) n.obj = [bare(a('Schema')), bare(a('Table')), bare(a('Index'))].filter(Boolean).join('.'); }
    else if (tag === 'MissingIndexGroup' && !close) miss = { impact: num(a('Impact')), cols: {} };
    else if (tag === 'MissingIndex' && !close && miss) miss.table = `${bare(a('Schema'))}.${bare(a('Table'))}`;
    else if (tag === 'ColumnGroup' && !close) group = a('Usage');
    else if (tag === 'Column' && !close && miss) (miss.cols[group] ||= []).push(bare(a('Name')));
    else if (tag === 'MissingIndexGroup' && close && miss) { missing.push(miss); miss = null; }
  }
  return lines.map((n) => `${'  '.repeat(n.depth)}${n.depth ? '-> ' : ''}${n.op}${n.obj ? `  [${n.obj}]` : ''}  (예상 ${Math.round(n.rows).toLocaleString('en-US')}행, 비용 ${n.cost.toFixed(4)})`).join('\n') +
    missing.map((x) => { const k = [...(x.cols.EQUALITY || []), ...(x.cols.INEQUALITY || [])], inc = x.cols.INCLUDE || []; return `\n\nMissing Index (SQL Server 의 제안, 예상 효과 ${x.impact.toFixed(0)}%): ${x.table} (${k.join(', ')})${inc.length ? ` INCLUDE (${inc.join(', ')})` : ''}`; }).join('');
}

// ---------- 지원하는 DB ----------
// 새 DB 를 더하려면 collect · stats · explain · kill 을 갖춘 함수를 만들고 여기에 한 줄을 더한다. 화면의 이름 · 안내는 web/views/db/db-engines.js 에 있다
const ENGINES = [
  { scheme: /^postgres(ql)?:/i, pkg: 'pg', make: postgres },
  { scheme: /^(mysql|mariadb):/i, pkg: 'mysql2', make: mysql },
  { scheme: /^oracle:/i, pkg: 'oracledb', make: oracle },
  { scheme: /^(mssql|sqlserver):/i, pkg: 'tedious', make: mssql },
];

// ---------- 주기 실행 ----------
for (const db of LIST) {
  const kind = ENGINES.find((x) => x.scheme.test(db.url));
  if (!kind) { console.error(`[watching] ${db.name}: 지원하지 않는 접속 주소입니다 (postgres:// · mysql:// · oracle:// · mssql:// 로 시작해야 합니다).`); continue; }
  let driver;
  try { driver = kind.make(db); } catch (e) {
    console.error(e.code === 'MODULE_NOT_FOUND' ? `[watching] ${db.name}: DB 드라이버가 없습니다. 이 폴더에서 "npm install ${kind.pkg}" 를 실행하세요.` : `[watching] ${db.name}: 접속 주소를 읽을 수 없습니다. 비밀번호에 @ / : # 같은 글자가 있으면 %40 처럼 바꿔 적어야 합니다.`);
    continue;
  }
  const long = new Map(); // 오래 도는 쿼리: 세션+시작 시각 → 가장 길게 본 시간
  let failed = '';
  let resting = null; // 접속에 실패하면 잠시 쉰다: { until, body, times }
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
    const light = Date.now() - heavyAt < EVERY * 1000 - 500;
    if (!light) heavyAt = Date.now();
    try { await step(light); } finally { busy = false; }
  };
  const step = async (light) => {
    let body;
    if (resting && Date.now() < resting.until) {
      if (light) return;
      body = resting.body;
    } else try {
      const d = await driver.collect(light);
      resting = null;
      if (failed) { console.log(`[watching] ${db.name}: 다시 연결됐습니다.`); failed = ''; }
      // 기준보다 오래 도는 쿼리를 따라가다가, 끝났으면(목록에서 사라지면) 느린 쿼리로 보고한다
      const seen = new Set();
      for (const s of d.sessions) {
        if (s.state === 'idle' || s.state === 'idle-tx' || s.runMs < SLOW_MS || !s.sql || s.own) continue; // own: DB 가 스스로 돌린 작업(통계 모으기 등). 길어도 문제가 아니다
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
      body = { type: 'db', agent: db.name, agentV: AGENT_V, host: require('node:os').hostname(), node: process.version, engine: driver.engine, dbhost: hostOf(db.url), link: linkOf(db.url), every: EVERY, control: CONTROL, slowMs: SLOW_MS, ...d, stats, slow: slow.splice(0, 50), waits: { ticks: waitTicks, list: [...waitAgg].sort((a, b) => b[1] - a[1]).slice(0, 30) } };
      waitAgg = new Map();
      waitTicks = 0;
    } catch (e) {
      const inner = [...((e.cause && e.cause.errors) || e.errors || []), e.cause].map((x) => x && x.message).filter((m) => m && !String(e.message).includes(m)); // tedious 는 진짜 이유를 안쪽 에러에 담는다 ("Could not connect (sequence)")
      const raw = [e.message || String(e), inner[0]].filter(Boolean).join(' — ').replace(/\s*\(CONNECTION_ID=[^)]*\)|\s*Help: https:\S+/g, ''); // 매번 달라지는 번호는 뺀다
      // 흔한 접속 실패는 무슨 뜻인지 먼저 말해 준다
      const why = /ECONNREFUSED|NJS-511|ORA-12541/.test(`${e.code} ${raw}`) ? 'DB 가 접속을 받지 않습니다 (꺼져 있거나 주소 · 포트가 다릅니다)'
        : /ENOTFOUND|EAI_AGAIN|NJS-530/.test(`${e.code} ${raw}`) ? 'DB 주소를 찾을 수 없습니다'
        : /ETIMEDOUT|ETIMEOUT|timeout|NJS-510/i.test(`${e.code} ${raw}`) ? 'DB 가 응답하지 않습니다 (시간 초과)'
        : /Access denied for user .* to database|ER_DBACCESS_DENIED/i.test(`${e.code} ${raw}`) ? '비밀번호는 맞지만 이 계정에 그 DB 를 열 권한이 없습니다 (접속 주소 끝의 DB 이름을 지우면 됩니다)'
        : /password authentication failed|Access denied for user|ER_ACCESS_DENIED/i.test(`${e.code} ${raw}`) ? '계정 이름이나 비밀번호가 맞지 않습니다'
        : /ORA-01017|ELOGIN|Login failed for user/.test(`${e.code} ${raw}`) ? (/Cannot open database/i.test(raw) ? '비밀번호는 맞지만 이 계정에 그 DB 를 열 권한이 없거나 그런 DB 가 없습니다' : '계정 이름이나 비밀번호가 맞지 않습니다')
        : /ORA-28000/.test(raw) ? '계정이 잠겨 있습니다 (ALTER USER 계정 ACCOUNT UNLOCK;)'
        : /ORA-28001/.test(raw) ? '계정의 비밀번호 기한이 지났습니다'
        : /ORA-01045/.test(raw) ? '계정에 접속할 권한이 없습니다 (GRANT CREATE SESSION TO 계정;)'
        : /ORA-12514|NJS-518/.test(raw) ? '그런 서비스 이름이 없습니다 (접속 주소 끝의 이름을 확인하세요. SID 라면 ?sid=이름 으로 적습니다)'
        : /ORA-12505|NJS-517/.test(raw) ? '그런 SID 가 없습니다'
        : /NJS-138/.test(raw) ? 'Oracle 12.1 보다 낮은 버전은 지원하지 않습니다'
        : /NJS-533|ORA-12660/.test(raw) ? '이 DB 는 Oracle 의 네트워크 암호화(NNE)를 꼭 쓰도록 돼 있어 접속할 수 없습니다'
        : /self.signed|unable to (verify|get)|certificate/i.test(raw) ? 'DB 가 사설 인증서를 씁니다 (SQL Server 는 접속 주소 끝에 ?trustServerCertificate=true 를 붙이세요)'
        : /insecure transport/i.test(raw) ? '이 DB 는 암호화된 접속만 받습니다 (접속 주소 끝에 ?ssl={"rejectUnauthorized":false} 를 붙이세요)'
        : '';
      const msg = why ? `${why} — ${raw}` : raw;
      if (failed !== msg) { console.error(`[watching] ${db.name}: DB 에 접속하지 못했습니다 — ${msg}`); failed = msg; }
      heavyAt = Date.now(); // 가볍게 살피다 실패했어도 바로 알린다 (다음 5초 차례까지 기다리지 않는다)
      body = { type: 'db', agent: db.name, agentV: AGENT_V, host: require('node:os').hostname(), node: process.version, engine: driver.engine, dbhost: hostOf(db.url), link: linkOf(db.url), every: EVERY, control: CONTROL, slowMs: SLOW_MS, down: msg.slice(0, 300) };
      // 비밀번호가 틀린 채 자꾸 두드리면 DB 가 계정을 잠근다 (Oracle 은 기본 10번). 세 번 뒤에는 한 시간에 한 번만 해 본다
      const login = /password authentication failed|Access denied for user|ER_ACCESS_DENIED|ORA-01017|ORA-28000|ORA-28001|ELOGIN/i.test(`${e.code} ${raw}`), times = login ? ((resting && resting.times) || 0) + 1 : 0;
      resting = { until: Date.now() + (login ? (times > 3 ? 3600000 : 60000) : 4000), body, times };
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
            out = { ok: true, result: await driver.kill(Number(cmd.pid), cmd.kind, Number(cmd.since) || 0) };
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
