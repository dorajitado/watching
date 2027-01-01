// 데이터베이스 모니터링: DB 에이전트(agent/db-agent.js)가 보낸 내부 지표 · 세션 · 락 관계 · 느린 쿼리를
// 저장하고, 화면의 요청(실행 계획 보기 · 쿼리 취소 · 세션 끊기)을 에이전트에게 전달한다.
// 그 밖에 대기 이벤트 요약(최근 10분, 메모리), 복제 상태, 테이블 · 인덱스 · 문장 통계(가장 최근 것 한 벌만 저장)를 받는다.
// 에이전트가 보낸 값은 믿지 않는다: 숫자는 숫자로, 글자는 길이를 자르고, 목록은 개수를 제한한다.
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { envSafe } = require('../core/clean');

const SNAP_MS = (Number(process.env.WATCHING_DB_SNAP_DAYS) || 3) * 24 * 3600 * 1000; // 세션 상황을 남겨 두는 기간 (지표의 보관 기간보다 길 수는 없다)
const SNAP_MAX = 100; // 한 번에 남기는 세션 수

module.exports = function createDbmon({ note, storage, touch, broadcast, setAlert, held, pushEvent, checkCustom, ruleOf, hushAlert }) {
  const db = storage.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS db_samples (name TEXT, t REAL, conn REAL, max_conn REAL, tps REAL, qps REAL, hit REAL, active REAL, waiting REAL, idle_tx REAL, rows_read REAL, rows_write REAL, size REAL, down REAL);
    CREATE INDEX IF NOT EXISTS db_samples_i ON db_samples (name, t);
    CREATE TABLE IF NOT EXISTS db_slow (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, t REAL, ms REAL, shape TEXT, sql TEXT, usr TEXT, app TEXT, client TEXT, lock REAL);
    CREATE INDEX IF NOT EXISTS db_slow_i ON db_slow (name, t);
    CREATE TABLE IF NOT EXISTS db_stats (name TEXT PRIMARY KEY, t REAL, body TEXT);
    CREATE TABLE IF NOT EXISTS db_snaps (name TEXT, t REAL, body BLOB, PRIMARY KEY (name, t)) WITHOUT ROWID;
  `);
  for (const col of ['deadlocks REAL', 'temp REAL', 'slow_n REAL', 'rollback REAL', 'lag REAL', 'extra TEXT']) { try { db.exec(`ALTER TABLE db_samples ADD COLUMN ${col}`); } catch { /* 이미 있다 */ } }
  try { db.exec('ALTER TABLE db_slow ADD COLUMN dbn TEXT'); } catch { /* 이미 있다 */ }
  db.exec(`
    CREATE TABLE IF NOT EXISTS db_sizes (name TEXT, day REAL, tbl TEXT, n REAL, size REAL, PRIMARY KEY (name, day, tbl)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS db_param_log (name TEXT, t REAL, param TEXT, old TEXT, new TEXT);
    CREATE TABLE IF NOT EXISTS db_stmt_log (name TEXT, t REAL, k TEXT, sql TEXT, n REAL, ms REAL, PRIMARY KEY (name, t, k)) WITHOUT ROWID;
  `);
  const putSize = db.prepare('INSERT INTO db_sizes VALUES (?, ?, ?, ?, ?) ON CONFLICT(name, day, tbl) DO UPDATE SET n = excluded.n, size = excluded.size');
  const putParam = db.prepare('INSERT INTO db_param_log VALUES (?, ?, ?, ?, ?)');
  const putStmt = db.prepare('INSERT OR REPLACE INTO db_stmt_log VALUES (?, ?, ?, ?, ?, ?)');
  const dayOf = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const keyOf = (sql) => crypto.createHash('sha1').update(sql).digest('hex').slice(0, 12);
  const putStats = db.prepare('INSERT INTO db_stats (name, t, body) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET t = excluded.t, body = excluded.body');
  const getStats = db.prepare('SELECT body FROM db_stats WHERE name = ?');
  const insSample = db.prepare('INSERT INTO db_samples (name, t, conn, max_conn, tps, qps, hit, active, waiting, idle_tx, rows_read, rows_write, size, down, deadlocks, temp, slow_n, rollback, lag, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insSlow = db.prepare('INSERT INTO db_slow (name, t, ms, shape, sql, usr, app, client, lock, dbn) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insSnap = db.prepare('INSERT OR REPLACE INTO db_snaps VALUES (?, ?, ?)');
  const RANK = { lock: 0, 'idle-tx': 1, active: 2, idle: 3 };
  // 그 순간의 세션 상황을 남긴다 (나중에 "그때 무엇이 막고 있었나"를 보려고). 쉬는 세션은 수만 세고(남을 막고 있으면 남긴다), 일하는 세션이 없으면 남기지 않는다
  function keepSnap(name, s) {
    const blocks = new Set(s.sessions.flatMap((x) => x.blockedBy)); // 남을 막고 있는 세션은 빠지면 안 된다. 쉬면서도 락을 쥘 수 있다 (PostgreSQL 의 advisory lock 등)
    const busy = s.sessions.filter((x) => x.state !== 'idle' || blocks.has(x.id));
    if (!busy.length) return;
    const ss = busy.sort((a, b) => blocks.has(b.id) - blocks.has(a.id) || RANK[a.state] - RANK[b.state] || b.runMs - a.runMs).slice(0, SNAP_MAX).map((x) => ({ ...x, sql: x.sql.slice(0, 500) }));
    insSnap.run(name, s.t, zlib.deflateRawSync(JSON.stringify({ ss, idle: s.sessions.length - busy.length, more: busy.length - ss.length })));
  }
  // 값만 다른 같은 문장을 하나로 묶는다. 숫자는 1.5e0 · 0x1f 로도 적힌다.
  // Oracle · SQL Server 는 글자 안의 \ 를 그냥 글자로 보고('C:\'), N'..' 과 q'[..]' 로도 적는다
  const TEXT = { oracle: /\bN?Q'(?:\[.*?\]|\{.*?\}|\(.*?\)|<.*?>|([^\s[{(<]).*?\1)'|\bN?'(?:[^']|'')*'|'(?:[^']|'')*'/gi, mssql: /\bN'(?:[^']|'')*'|'(?:[^']|'')*'/gi };
  const shape = (sql, engine) => String(sql).replace(TEXT[engine] || /'(?:[^'\\]|\\.|'')*'/g, '?').replace(/\b0x[0-9a-f]+\b|\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/gi, '?').replace(/\(\s*\?(\s*,\s*\?)+\s*\)/g, '(?)').replace(/\s+/g, ' ').trim().slice(0, 600);

  // ---------- 에이전트가 보낸 값 다듬기 ----------
  const str = (v, n) => (v == null ? '' : String(v)).slice(0, n);
  const nn = (v) => { const x = Number(v); return Number.isFinite(x) && x >= 0 ? x : 0; }; // 0 이상의 숫자
  const opt = (v) => { if (v == null || v === '') return null; const x = Number(v); return Number.isFinite(x) && x >= 0 ? x : null; }; // 없으면 null
  const arr = (v, n) => (Array.isArray(v) ? v : []).slice(0, n).filter((x) => x && typeof x === 'object');
  const numbers = (o, n) => Object.fromEntries(Object.entries(o && typeof o === 'object' && !Array.isArray(o) ? o : {}).slice(0, n).filter(([k, v]) => /^[a-zA-Z]\w{0,30}$/.test(k) && v != null && Number.isFinite(Number(v))).map(([k, v]) => [k, Number(v)])); // 숫자만 받는다
  const cleanRepl = (r) => {
    if (!r || typeof r !== 'object') return null;
    return {
      role: ['primary', 'replica', 'none', 'unknown'].includes(r.role) ? r.role : 'unknown', lagSec: opt(r.lagSec), source: str(r.source, 80), io: str(r.io, 20), sql: str(r.sql, 20),
      denied: !!r.denied, error: str(r.error, 200), stopped: r.stopped === undefined ? undefined : !!r.stopped,
      replicas: arr(r.replicas, 20).map((x) => ({ name: str(x.name, 60), client: str(x.client, 60), state: str(x.state, 20), sync: str(x.sync, 20), lagSec: opt(x.lagSec), lagBytes: opt(x.lagBytes) })),
    };
  };
  // 어떻게 접속했나 ("설정" 탭). 비밀번호는 에이전트가 처음부터 보내지 않는다. 그래도 접속 주소처럼 보이는 것이 섞여 오면 버린다
  const plain = (v) => { const t = str(v, 80); return /@.*[:/]|:\/\//.test(t) ? '' : t; };
  // 꺼진 채 온 보고가 앞에서 본 그 DB 의 것인가. 주소를 다른 DB 로 바꿨으면 앞 DB 의 버전 · 이름을 이어 쓰면 안 된다.
  // 옛 에이전트는 꺼졌을 때 주소를 보내지 않아(told 가 없다) 종류만 본다
  const where = (x) => { const l = x.link, o = (k) => ((l.opts.find((p) => p[0] === k) || [])[1] || ''); return JSON.stringify(l ? [x.host, l.port, l.db, o('instanceName'), o('sid')] : [x.host]); };
  const sameDb = (now, old) => now.engine === old.engine && (!now.told || where(now) === where(old) || !!(now.link && !old.link && now.host === old.host));
  const cleanLink = (l) => (l && typeof l === 'object' ? { port: nn(l.port) <= 65535 ? nn(l.port) : 0, user: plain(l.user), db: plain(l.db), pw: l.pw === true, opts: (Array.isArray(l.opts) ? l.opts : []).filter((o) => Array.isArray(o) && /^(ssl|sslmode|encrypt|trustServerCertificate|instanceName|sid)$/.test(o[0]) && /^[\w .$=-]{1,60}$/.test(o[1])).slice(0, 8).map(([k, v]) => [k, envSafe(k, String(v))]) } : null);
  const cleanStats = (st, now) => {
    if (st.error) return { t: now, error: str(st.error, 200), tables: [], unused: [], stmts: [], stmtState: 'error', notes: [] };
    return {
      t: now, since: nn(st.since), tablesAt: opt(st.tablesAt), // 테이블을 잰 때 (천천히 모으는 DB 만 보낸다)
      tables: arr(st.tables, 100).map((x) => ({ name: str(x.name, 130), rows: opt(x.rows), size: nn(x.size), idxSize: nn(x.idxSize), seqScan: opt(x.seqScan), seqRows: opt(x.seqRows), idxScan: opt(x.idxScan), idxRows: opt(x.idxRows), dead: opt(x.dead), ins: opt(x.ins), upd: opt(x.upd), del: opt(x.del), vac: opt(x.vac), ana: opt(x.ana) })),
      params: arr(st.params, 80).map((x) => ({ name: str(x.name, 80), value: str(x.value, 300), set: x.set == null ? null : !!x.set, wait: !!x.wait })),
      spaces: arr(st.spaces, 200).map((x) => ({ name: str(x.name, 130), kind: ['data', 'log', 'temp', 'undo'].includes(x.kind) ? x.kind : 'data', used: nn(x.used), size: opt(x.size), max: opt(x.max), note: str(x.note, 40) })),
      unused: arr(st.unused, 50).map((x) => ({ table: str(x.table, 130), name: str(x.name, 130), size: opt(x.size) })),
      stmts: arr(st.stmts, 50).map((x) => ({ sql: str(x.sql, 600), calls: nn(x.calls), totalMs: nn(x.totalMs), avgMs: nn(x.avgMs), maxMs: opt(x.maxMs), rows: nn(x.rows), examined: opt(x.examined), noIndex: opt(x.noIndex), last: opt(x.last), devMs: opt(x.devMs), disk: opt(x.disk), hitPct: opt(x.hitPct), tmp: opt(x.tmp), user: str(x.user, 60), changed: opt(x.changed), lockMs: opt(x.lockMs), errs: opt(x.errs), k: keyOf(str(x.id || x.sql, 600)), dCalls: opt(x.dCalls), dMs: opt(x.dMs) })),
      stmtState: ['ok', 'no-ext', 'no-preload', 'off', 'denied', 'error'].includes(st.stmtState) ? st.stmtState : 'error', stmtError: str(st.stmtError, 200), stmtSec: nn(st.stmtSec),
      notes: (Array.isArray(st.notes) ? st.notes : []).slice(0, 10).map((x) => str(x, 20)),
    };
  };

  const state = new Map(); // 이름 → 마지막으로 받은 것
  const stats = new Map(); // 이름 → 테이블 · 인덱스 · 문장 통계 (가장 최근 것 하나)
  const waitLog = new Map(); // 이름 → [{ t, ticks, list }] 최근 10분
  const WAIT_KEEP = 600000;
  const queue = new Map(); // 이름 → 에이전트에게 줄 요청
  const cmds = new Map(); // 요청 번호 → { name, kind, status, result, t, by }

  const summary = (name, s) => {
    const ss = s.sessions || [];
    return {
      agent: name, t: s.t, engine: s.engine, dbname: s.dbname || '', dbhost: s.dbhost || '', home: s.home || '', ...(s.dbname ? {} : { bases: [...new Set(ss.map((x) => x.db).filter(Boolean))].slice(0, 50) }), down: s.down || '',
      m: s.m || {},
      active: ss.filter((x) => x.state === 'active' || x.state === 'lock').length,
      waiting: ss.filter((x) => x.state === 'lock').length,
      idleTx: ss.filter((x) => x.state === 'idle-tx').length,
      longest: Math.max(0, ...ss.map((x) => (x.own ? 0 : x.runMs || 0))),
      blind: !ss.length && (s.limits || []).includes('process'), // 권한이 없어 세션이 하나도 보이지 않는다
      noLock: !s.down && !ss.some((x) => x.state === 'lock') && ((s.limits || []).includes('locks') || (!ss.length && (s.limits || []).includes('process'))), // 락 관계를 볼 권한이 없다: 0 이 아니라 모르는 것이다
    };
  };

  const fullest = (name) => { const l = ((statsOf(name) || {}).spaces || []).filter((x) => x.max > 0 && x.kind !== 'undo'); return l.length ? Math.max(...l.map((x) => (x.used / x.max) * 100)) : null; };

  function ingest(name, msg) {
    const now = Date.now();
    const s = {
      t: now, engine: /^[a-z][a-z0-9]{1,19}$/.test(msg.engine) ? msg.engine : 'postgresql', version: String(msg.version || '').slice(0, 80), dbname: String(msg.dbname || '').slice(0, 80), dbhost: String(msg.dbhost || '').slice(0, 120), home: String(msg.host || '').slice(0, 120), // home: 에이전트가 있는 서버
      link: cleanLink(msg.link), every: nn(msg.every), told: msg.slowMs !== undefined, control: msg.control !== false, slowMs: nn(msg.slowMs) || 1000, down: msg.down ? String(msg.down).slice(0, 300) : '',
      m: numbers(msg.m, 40), x: numbers(msg.x, 12), // x: 그 DB 에만 있는 지표 (이름과 단위는 화면의 db-engines.js 에)
      sessions: arr(msg.sessions, 500).map((x) => ({
        id: Number(x.id) || 0, user: String(x.user || '').slice(0, 60), app: String(x.app || '').slice(0, 80), client: String(x.client || '').slice(0, 80), ...(x.own ? { own: true } : {}), // own: DB 가 스스로 돌리는 작업
        state: ['active', 'lock', 'idle-tx', 'idle'].includes(x.state) ? x.state : 'idle', wait: String(x.wait || '').slice(0, 100),
        db: str(x.db, 80), port: nn(x.port), since: nn(x.since), idleMs: nn(x.idleMs), started: nn(x.started),
        ...(x.lock && typeof x.lock === 'object' ? { lock: { kind: str(x.lock.kind, 30), mode: str(x.lock.mode, 40), held: str(x.lock.held, 40), obj: str(x.lock.obj, 130), index: str(x.lock.index, 130) } } : {}),
        runMs: nn(x.runMs), xactMs: nn(x.xactMs), sql: String(x.sql || '').slice(0, 1500), blockedBy: (Array.isArray(x.blockedBy) ? x.blockedBy : []).slice(0, 20).map((v) => Number(v) || 0),
      })),
      repl: cleanRepl(msg.repl),
      limits: (Array.isArray(msg.limits) ? msg.limits : []).slice(0, 10).map((x) => str(x, 20)), // 권한이 모자라 못 본 것
    };
    const prev = state.get(name);
    const same = !!prev && sameDb({ ...s, host: s.dbhost }, { ...prev, host: prev.dbhost });
    s.moved = !!s.down && !!prev && (!same || !!prev.moved);
    if (s.down && same) { s.version = prev.version; s.dbname = prev.dbname; s.repl = prev.repl; s.limits = prev.limits; s.x = prev.x; if (!s.told) { s.link = prev.link; s.dbhost = prev.dbhost; s.every = prev.every; s.slowMs = prev.slowMs; s.control = prev.control; s.told = prev.told; } }
    state.set(name, s);
    // 대기 이벤트: 5초치씩 받아 최근 10분만 메모리에 둔다
    if (msg.waits && typeof msg.waits === 'object' && !s.down) {
      const log = waitLog.get(name) || [];
      log.push({ t: now, ticks: Math.min(60, nn(msg.waits.ticks)), list: (Array.isArray(msg.waits.list) ? msg.waits.list : []).slice(0, 30).filter((x) => Array.isArray(x)).map((x) => [str(x[0], 100), Math.min(100000, nn(x[1]))]) });
      while (log.length && (now - log[0].t > WAIT_KEEP || log.length > 200)) log.shift();
      waitLog.set(name, log);
    }
    // 테이블 · 인덱스 · 문장 통계: 가장 최근 것 하나만 둔다 (수집 서버를 다시 켜도 보이게 DB 에도 한 줄)
    if (msg.stats && typeof msg.stats === 'object') {
      const st = cleanStats(msg.stats, now);
      const old = stats.get(name);
      if (st.error && old && !old.error) old.lastError = st.error; // 이번에 실패했으면 앞의 것을 그대로 두고 실패만 적어 둔다
      else {
        if (!st.error) keepTrend(name, now, st, old || statsOf(name));
        stats.set(name, st); try { putStats.run(name, now, JSON.stringify(st)); } catch { /* 저장 실패는 넘어간다 */ } }
    }
    if (note) note('db', name, msg);
    touch('db', name, { engine: s.engine });
    const sum = summary(name, s);
    const m = s.m;
    insSample.run(name, now, m.conn ?? null, m.maxConn ?? null, m.tps ?? null, m.qps ?? null, m.hit ?? null, s.down ? null : sum.active, s.down || sum.noLock ? null : sum.waiting, sum.idleTx, m.rowsRead ?? null, m.rowsWrite ?? null, m.size ?? null, s.down ? 1 : 0, m.deadlocks ?? null, m.tempBytes ?? m.tempFiles ?? null, m.slowLogged ?? null, m.rollback ?? null, s.repl && s.repl.role === 'replica' ? s.repl.lagSec : null, Object.keys(s.x).length ? JSON.stringify(s.x) : null);
    if (m.deadlocks > 0 && !s.down) pushEvent('warning', 'DB 교착 상태(데드락)', `서로가 쥔 락을 기다리다 DB 가 한쪽을 강제로 취소했습니다 (${Math.round(m.deadlocks)}번). 취소된 쪽 애플리케이션은 에러를 받습니다. 두 작업이 테이블을 같은 순서로 고치게 바꾸면 생기지 않습니다`, { kind: 'db', name });
    for (const q of (Array.isArray(msg.slow) ? msg.slow : []).slice(0, 50)) {
      if (!q || !q.sql) continue;
      insSlow.run(name, Number(q.t) || now, Number(q.ms) || 0, shape(q.sql, s.engine), String(q.sql).slice(0, 1500), String(q.user || '').slice(0, 60), String(q.app || '').slice(0, 80), String(q.client || '').slice(0, 80), q.lock ? 1 : 0, str(q.db, 80));
    }
    if (!s.down) keepSnap(name, s);
    broadcast('db', sum);
    const tg = { kind: 'db', name };
    // 직접 만든 조건 (접속이 안 되는 동안에는 값을 알 수 없으므로 앞의 판정을 그대로 둔다)
    if (!s.down) {
      const runs = s.sessions.filter((x) => (x.state === 'active' || x.state === 'lock') && !x.own).map((x) => x.runMs);
      checkCustom('db', name, { conn: m.conn ?? null, connPct: m.maxConn ? (m.conn / m.maxConn) * 100 : null, active: sum.active, waiting: sum.waiting, idleTx: sum.idleTx, longest: runs.length ? Math.max(...runs) / 1000 : 0,
        tps: m.tps ?? null, qps: m.qps ?? null, hit: m.hit ?? null, lagSec: s.repl && s.repl.role === 'replica' ? s.repl.lagSec ?? null : null, sizeGb: m.size != null ? m.size / 1073741824 : null, spacePct: fullest(name) });
    }
    // 알림: 접속 불가, 접속 수가 한도에 가까움, 락 대기가 이어짐
    const R = (k) => ruleOf('db', name, k); // 기준은 "알림 설정"에서 바꾼다
    if (R('down').on || !s.down) setAlert(`db:${name}:down`, !!s.down, 'critical', 'DB 접속 불가', s.down || '', tg);
    // 접속이 안 되는 동안 끈 알림은 말없이 닫는다 (나은 것이 아니므로 "해소" 라고 보내지 않는다)
    if (s.down) for (const k of ['down', 'conn', 'lock', 'repl', 'space']) if (!R(k).on) hushAlert(`db:${name}:${k}`);
    if (!s.down) {
      const pct = m.maxConn ? (m.conn / m.maxConn) * 100 : 0;
      setAlert(`db:${name}:conn`, held(`db:${name}:conn`, R('conn').on && !!m.maxConn && pct >= R('conn').value, R('conn').for), 'serious', 'DB 접속 수가 한도에 가까움', `${m.conn} / ${m.maxConn} (${pct.toFixed(0)}%, 기준 ${R('conn').value}%)`, tg, R('conn').on);
      setAlert(`db:${name}:lock`, held(`db:${name}:lock`, R('lock').on && sum.waiting >= R('lock').value, R('lock').for), 'serious', 'DB 락 대기가 이어짐', `${sum.waiting}개 세션이 다른 세션을 기다리는 중`, tg, R('lock').on);
      // 테이블스페이스 · 데이터 파일이 거의 참. 임시 · UNDO 는 차고 비기를 되풀이하는 자리라 뺀다
      const st = msg.stats && !msg.stats.error ? stats.get(name) : null;
      if (st) {
        const full = (st.spaces || []).filter((x) => x.max > 0 && (x.kind === 'data' || x.kind === 'log') && (x.used / x.max) * 100 >= R('space').value).sort((a, b) => b.used / b.max - a.used / a.max);
        setAlert(`db:${name}:space`, R('space').on && full.length > 0, 'serious', 'DB 저장 공간이 거의 참', full.slice(0, 3).map((x) => `${x.name} ${((x.used / x.max) * 100).toFixed(0)}%`).join(', ') + (full.length > 3 ? ` 외 ${full.length - 3}개` : ''), tg);
      }
      // 복제본일 때: 복제가 멈췄거나 원본보다 많이 뒤처진 채 이어지면 알린다
      const r = s.repl;
      const isRep = !!r && r.role === 'replica';
      const stopped = isRep && (r.stopped !== undefined ? r.stopped : s.engine === 'mysql' ? r.io !== 'Yes' || r.sql !== 'Yes' : r.io === 'stopped');
      const lagging = isRep && !stopped && r.lagSec != null && r.lagSec >= R('repl').value;
      setAlert(`db:${name}:repl`, held(`db:${name}:repl`, R('repl').on && (stopped || lagging), R('repl').for), 'serious', stopped ? 'DB 복제가 멈춤' : 'DB 복제가 뒤처짐',
        stopped ? `원본${r.source ? `(${r.source})` : ''}에서 변경을 받아 오지 못하고 있습니다${r.error ? ' — ' + r.error : ''}` : isRep ? `원본보다 ${Math.round(r.lagSec || 0)}초 늦습니다 (기준 ${R('repl').value}초)` : '', tg, R('repl').on);
    }
  }

  // 오래 두고 견줄 것: 테이블 크기(하루에 하나), 문장별 실행(1분마다), 바뀐 설정
  function keepTrend(name, now, st, old) {
    const day = dayOf(now);
    try {
      db.exec('SAVEPOINT dbtrend');
      for (const t of st.tables) putSize.run(name, day, t.name, t.rows, t.size);
      for (const q of st.stmts) if (q.dCalls > 0) putStmt.run(name, now, q.k, q.sql.slice(0, 300), q.dCalls, q.dMs || 0);
      const was = new Map(((old && old.params) || []).map((p) => [p.name, p.value]));
      for (const p of st.params) {
        if (!was.has(p.name) || was.get(p.name) === p.value) continue;
        putParam.run(name, now, p.name, was.get(p.name), p.value);
        pushEvent('warning', 'DB 설정이 바뀜', `${p.name}: ${was.get(p.name)} → ${p.value}`, { kind: 'db', name });
      }
      db.exec('RELEASE dbtrend');
    } catch (e) { try { db.exec('ROLLBACK TO dbtrend; RELEASE dbtrend'); } catch { /* 이미 되돌렸다 */ } console.error('[watching] DB 추이 저장 실패:', e.message); }
  }
  // 테이블이 얼마나 늘었나: 오늘과 하루 전 · 7일 전을 견준다 (기록이 그만큼 없으면 가장 오래된 날과)
  function growth(name) {
    const days = db.prepare('SELECT DISTINCT day FROM db_sizes WHERE name = ? ORDER BY day').all(name).map((r) => r.day);
    if (days.length < 2) return { days: days.length, by: {} };
    const last = days[days.length - 1], pick = (n) => days.filter((d) => d < last && d >= last - n * 86400000 - 7200000)[0];
    const at = (d) => new Map(db.prepare('SELECT tbl, n, size FROM db_sizes WHERE name = ? AND day = ?').all(name, d).map((r) => [r.tbl, r]));
    const d1 = days[days.length - 2], d7 = pick(7) || days[0], a = at(last), b = at(d1), c = at(d7), by = {};
    for (const [k, v] of a) by[k] = { day: b.has(k) ? v.size - b.get(k).size : null, week: c.has(k) ? v.size - c.get(k).size : null, rows: c.has(k) ? v.n - c.get(k).n : null };
    return { days: days.length, d1, d7, last, by };
  }
  function stmtTrend(name, k, from, to) {
    const step = Math.max(60000, Math.ceil((to - from) / 240 / 60000) * 60000);
    return db.prepare('SELECT CAST(t / ? AS INTEGER) * ? AS t, SUM(n) AS n, SUM(ms) AS ms FROM db_stmt_log WHERE name = ? AND k = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1').all(step, step, name, k, from, to).map((r) => ({ t: r.t, n: r.n / (step / 60000), avg: r.n ? r.ms / r.n : 0 }));
  }

  const take = (name) => {
    const list = queue.get(name);
    if (!list || !list.length) return null;
    queue.delete(name);
    return { cmd: list };
  };
  function request(name, cmd, by) {
    const s = state.get(name);
    if (!s || Date.now() - s.t > 20000) return { error: 'DB 에이전트가 연결돼 있지 않습니다.' };
    if (cmd.kind !== 'explain' && !s.control) return { error: '이 DB 에이전트는 쿼리 취소 · 세션 끊기를 받지 않도록 설정돼 있습니다.' };
    const id = crypto.randomBytes(6).toString('hex');
    const c = { id, name, kind: cmd.kind, status: 'wait', t: Date.now(), by };
    if (cmd.kind === 'explain') c.sql = String(cmd.sql || '').slice(0, 1500);
    else {
      c.pid = Number(cmd.pid) || 0;
      const target = s.sessions.find((x) => x.id === c.pid);
      c.since = nn(cmd.since) || (target ? target.since : 0); // 번호가 다시 쓰였을 때 엉뚱한 세션을 끊지 않게, 화면에서 본 접속의 시각을 함께 보낸다
      c.what = target ? `${target.user}@${target.client} · ${target.sql.slice(0, 120)}` : '';
    }
    cmds.set(id, c);
    queue.set(name, [...(queue.get(name) || []), { id, kind: c.kind, sql: c.sql, pid: c.pid, since: c.since }]);
    if (cmds.size > 200) cmds.delete(cmds.keys().next().value);
    return { id };
  }
  function result(name, msg) {
    const c = cmds.get(String(msg.id || ''));
    if (!c || c.name !== name || c.status !== 'wait') return;
    c.status = msg.ok ? 'done' : 'fail';
    c.result = msg.ok ? msg.result : { error: String(msg.error || '').slice(0, 500) };
    // 세션을 건드린 일은 누가 했는지 알림 기록에 남긴다
    if (c.kind !== 'explain') pushEvent(msg.ok ? 'warning' : 'ok', c.kind === 'terminate' ? 'DB 세션 끊기' : 'DB 쿼리 취소', `${c.by} 님이 세션 ${c.pid} 에 실행 — ${msg.ok ? '성공' : '실패: ' + c.result.error}${c.what ? ' · ' + c.what : ''}`, { kind: 'db', name });
  }

  function view(name, from, to) {
    const s = state.get(name);
    const span = Math.max(60000, to - from);
    const step = Math.max(5000, Math.ceil(span / 240 / 5000) * 5000);
    const extra = Object.keys((s && s.x) || {}).map((k) => `, AVG(json_extract(extra, '$.${k}')) AS x_${k}, MAX(json_extract(extra, '$.${k}')) AS x_${k}Mx, MIN(json_extract(extra, '$.${k}')) AS x_${k}Mn, COUNT(json_extract(extra, '$.${k}')) AS w_x_${k}`).join(''); // 이름은 받을 때 영문자 · 숫자만 남겼다
    const rows = db.prepare(`SELECT CAST(t / ? AS INTEGER) * ? AS t, AVG(conn) AS conn, MAX(max_conn) AS maxConn, AVG(tps) AS tps, AVG(qps) AS qps, AVG(hit) AS hit, MAX(active) AS active, MAX(waiting) AS waiting, MAX(idle_tx) AS idleTx, COUNT(*) AS n, ${['conn', 'tps', 'qps', 'hit', 'active', 'waiting'].map((k) => `COUNT(${k}) AS w_${k}`).join(', ')}, MAX(conn) AS connMx, MAX(tps) AS tpsMx, MAX(qps) AS qpsMx, MIN(hit) AS hitMn, AVG(active) AS activeAv, AVG(waiting) AS waitingAv, MIN(conn) AS connMn, MIN(tps) AS tpsMn, MIN(qps) AS qpsMn, MAX(hit) AS hitMx, MAX(active) AS activeMx, MIN(active) AS activeMn, MAX(waiting) AS waitingMx, MIN(waiting) AS waitingMn,
      AVG(rows_read) AS rowsRead, AVG(rows_write) AS rowsWrite, MAX(size) AS size, MAX(down) AS down, SUM(deadlocks) AS deadlocks, AVG(temp) AS temp, SUM(slow_n) AS slowN, AVG(rollback) AS rollback, MAX(lag) AS lag${extra} FROM db_samples WHERE name = ? AND t >= ? AND t <= ? GROUP BY 1 ORDER BY 1`).all(step, step, name, from, to).map((r) => { const o = {}, wt = {}; for (const k in r) if (k.startsWith('w_')) wt[k.slice(2)] = r[k]; else o[k] = r[k]; return { ...o, wt }; }); // 재지 못한 때(접속 불가 등)는 평균의 무게에서 뺀다
    const slow = db.prepare(`SELECT shape, COUNT(*) AS n, AVG(ms) AS avg, MAX(ms) AS max, SUM(ms) AS total, MAX(t) AS last, SUM(lock) AS locked,
      (SELECT sql FROM db_slow b WHERE b.name = a.name AND b.shape = a.shape AND b.t >= ? AND b.t <= ? ORDER BY ms DESC LIMIT 1) AS sample
      FROM db_slow a WHERE name = ? AND t >= ? AND t <= ? GROUP BY shape ORDER BY total DESC LIMIT 50`).all(from, to, name, from, to);
    const recent = db.prepare('SELECT t, ms, sql, usr AS user, app, client, lock, dbn AS db FROM db_slow WHERE name = ? AND t >= ? AND t <= ? ORDER BY t DESC LIMIT 1000').all(name, from, to);
    // 대기 이벤트: 최근 10분 동안 1초마다 본 것을 합친다 (n / ticks = 그 이유로 기다린 세션의 평균 개수)
    const agg = new Map();
    let ticks = 0;
    const log = (waitLog.get(name) || []).filter((w) => Date.now() - w.t <= WAIT_KEEP);
    for (const w of log) { ticks += w.ticks; for (const [k, n] of w.list) agg.set(k, (agg.get(k) || 0) + n); }
    const waits = { from: log.length ? log[0].t : 0, ticks, list: [...agg].map(([wait, n]) => ({ wait, n })).sort((a, b) => b.n - a.n).slice(0, 15) };
    return { info: s ? { engine: s.engine, version: s.version, dbname: s.dbname, control: s.control, slowMs: s.slowMs } : null, last: s || null, rows, slow, recent, waits, stats: statsOf(name), grow: growth(name),
      paramLog: db.prepare('SELECT t, param, old, new FROM db_param_log WHERE name = ? ORDER BY t DESC LIMIT 50').all(name) };
  }
  // 과거 한 시점의 세션 상황. from · to 를 주면 그 사이에서 가장 심했던 때(락 대기 → 실행 중이 많은 순), at 을 주면 그때와 가장 가까운 때
  function snap(name, { at, from, to }) {
    const cols = 't, conn, active, waiting, idle_tx AS idleTx, down';
    const row = at ? [db.prepare(`SELECT ${cols} FROM db_samples WHERE name = ? AND t <= ? ORDER BY t DESC LIMIT 1`).get(name, at), db.prepare(`SELECT ${cols} FROM db_samples WHERE name = ? AND t > ? ORDER BY t LIMIT 1`).get(name, at)].filter(Boolean).sort((a, b) => Math.abs(a.t - at) - Math.abs(b.t - at))[0]
      : db.prepare(`SELECT ${cols} FROM db_samples WHERE name = ? AND t BETWEEN ? AND ? ORDER BY waiting DESC, active DESC, t LIMIT 1`).get(name, from, to);
    if (!row) return { t: 0 };
    const b = db.prepare('SELECT body FROM db_snaps WHERE name = ? AND t = ?').get(name, row.t);
    let body = null;
    try { if (b) body = JSON.parse(zlib.inflateRawSync(Buffer.from(b.body), { maxOutputLength: 5e6 }).toString()); } catch { /* 깨진 줄은 없는 것으로 */ }
    const beside = (op, dir) => (db.prepare(`SELECT t FROM db_samples WHERE name = ? AND t ${op} ? ORDER BY t ${dir} LIMIT 1`).get(name, row.t) || {}).t || 0;
    const busy = (row.active || 0) + (row.idleTx || 0);
    return { ...row, sessions: body ? body.ss : [], idle: body ? body.idle : null, more: body ? body.more : 0, lost: !body && busy > 0, prev: beside('<', 'DESC'), next: beside('>', 'ASC') };
  }
  function statsOf(name) {
    if (stats.has(name)) return stats.get(name);
    let st = null;
    try { const row = getStats.get(name); if (row) st = JSON.parse(row.body); } catch { /* 깨진 줄은 없는 것으로 */ }
    if (st) stats.set(name, st);
    return st;
  }

  let purged = 0;
  setInterval(() => {
    const cutAt = Date.now() - storage.keepMs; // 보관 기간은 화면에서 바꿀 수 있어 그때그때 읽는다
    if (Date.now() - purged > 600000) { purged = Date.now(); for (const t of ['db_samples', 'db_slow', 'db_stmt_log']) storage.purgeOld(t, ['name'], 't', cutAt); storage.purgeOld('db_sizes', ['name'], 'day', Date.now() - 100 * 86400000); storage.purgeOld('db_param_log', ['name'], 't', Date.now() - 400 * 86400000); storage.purgeOld('db_snaps', ['name'], 't', Date.now() - Math.min(SNAP_MS, storage.keepMs)); }
    for (const c of cmds.values()) if (c.status === 'wait' && Date.now() - c.t > 30000) { c.status = 'fail'; c.result = { error: 'DB 에이전트가 30초 안에 답하지 않았습니다.' }; }
  }, 10000).unref();

  return {
    sameDb,
    // "설정" 탭에 보여 줄 것. 에이전트가 알려 주지 않은 값은 비워 둔다
    info: (name) => { const s = state.get(name); return s ? { down: !!s.down, moved: !!s.moved, told: !!s.told, engine: s.engine, version: s.version, host: s.dbhost, dbname: s.dbname, link: s.link, every: s.every, slowMs: s.told ? s.slowMs : 0, control: s.told ? s.control : null, replica: !!s.repl && s.repl.role === 'replica', spaces: !s.moved && !!((statsOf(name) || {}).spaces || []).some((x) => x.max > 0) } : null; },
    ingest, take, request, result, view, snap, stmtTrend,
    drop(name) { state.delete(name); stats.delete(name); waitLog.delete(name); queue.delete(name); },
    cmd: (id) => cmds.get(id) || null,
    snapshot: () => Object.fromEntries([...state.entries()].map(([name, s]) => [name, { last: summary(name, s), samples: [] }])),
    names: () => db.prepare('SELECT DISTINCT name FROM db_samples WHERE t >= ?').all(Date.now() - storage.keepMs).map((r) => r.name),
  };
};
