// 자동 부착 에이전트: 애플리케이션 코드를 고치지 않고 실행 옵션 한 줄로 붙인다.
//
//   node --require ./auto.js app.js
//
// 애플리케이션이 뜨기 전에 먼저 올라와서 아래를 가로챈다.
//   - 들어오는 HTTP 요청          → 트랜잭션 1건
//   - PostgreSQL 쿼리(pg)          → SQL 구간 (문장, 소요 시간, 행 수, 에러)
//   - MySQL 쿼리(mysql2)           → SQL 구간 (query · execute, 커넥션 · 풀 · promise 방식 모두)
//   - SQL Server(mssql) · Oracle(oracledb) → SQL 구간 (query · batch · execute / execute · executeMany)
//   - 나가는 fetch 호출            → 외부 호출 구간
//   - 나가는 http/https.request    → 외부 호출 구간 (axios, got, node-fetch 등이 이 위에서 돈다)
//
// 설정은 환경 변수로 한다.
//   WATCHING_APP  대시보드에 나올 애플리케이션 이름 (기본: 실행 파일 이름)
//   WATCHING_URL  수집 서버 주소 (기본: http://127.0.0.1:7700)
//   WATCHING_KEY  프로젝트 키 (수집 서버와 다른 서버에서 보낼 때)
// 아래 둘은 기본으로 꺼져 있다. 실제 데이터가 수집 서버로 나가므로 개인정보가 있는 서비스에서는 주의해서 켠다.
//   WATCHING_SQL_PARAMS=1  쿼리의 바인드 값($1, $2 … 에 들어간 실제 값)도 기록
//   WATCHING_SQL_ROWS=5    쿼리 결과의 앞 5행을 미리 보기로 기록 (0 = 끔)
//   WATCHING_SQL_RAW=1     SQL 원문을 그대로 기록 (문장에 적힌 상수 값과 줄바꿈 포함)
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const Module = require('node:module');
const { AsyncResource } = require('node:async_hooks');
const { createTracer } = require('./tracer');

const COLLECTOR = (process.env.WATCHING_URL || 'http://127.0.0.1:7700').replace(/\/$/, '');
const APP = process.env.WATCHING_APP || path.basename(process.argv[1] || 'app', '.js');
const SQL_PARAMS = process.env.WATCHING_SQL_PARAMS === '1';
const SQL_RAW = process.env.WATCHING_SQL_RAW === '1';
const SQL_ROWS = Math.min(20, Math.max(0, Number(process.env.WATCHING_SQL_ROWS || 0)));
// 값 하나를 화면에 보일 짧은 글자로 바꾼다 (긴 값은 자른다)
const cell = (v) => {
  if (v === null || v === undefined) return null;
  const s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return s.length > 80 ? s.slice(0, 80) + '…' : s;
};
// 쿼리 결과에서 기록할 것을 골라 구간 기록에 적는다
function noteResult(rec, result) {
  if (!result) return;
  rec.rows = result.rowCount;
  if (SQL_ROWS && Array.isArray(result.rows) && result.rows.length && result.fields) {
    const cols = result.fields.slice(0, 12).map((f) => f.name);
    rec.preview = { cols, rows: result.rows.slice(0, SQL_ROWS).map((r) => cols.map((c) => cell(r[c]))), more: result.rows.length > SQL_ROWS };
  }
}
const tracer = createTracer({ agent: APP, collector: COLLECTOR, key: process.env.WATCHING_KEY || '' });
// 로그 파일에 요청 번호를 찍고 싶을 때: globalThis.watchingTxId() → 지금 처리 중인 요청의 번호 (없으면 null). 그 번호가 찍힌 로그 줄은 화면에서 요청과 이어진다.
globalThis.watchingTxId = () => tracer.txId();

// ---------- 들어오는 HTTP 요청 ----------
// /products/17 과 /products/18 을 같은 서비스로 묶기 위해 숫자 구간은 :id 로 바꾼다.
const routeOf = (url) =>
  (url || '/')
    .split('?')[0]
    .split('/')
    .map((seg) => (/^\d+$/.test(seg) || /^[0-9a-f-]{24,}$/i.test(seg) ? ':id' : seg))
    .join('/');

// HTTPS 로 받는 서버(https.Server)는 http.Server 와 다른 갈래라서 둘 다 고친다
for (const Server of [http.Server, https.Server]) {
const emit = Server.prototype.emit;
Server.prototype.emit = function (event, req, res) {
  if (event !== 'request') return emit.apply(this, arguments);
  const self = this;
  const args = arguments;
  tracer
    .transaction(`${req.method} ${routeOf(req.url)}`, () =>
      new Promise((resolve, reject) => {
        const tx = tracer.current();
        res.once('finish', () => {
          if (res.statusCode < 500) return resolve();
          // 응답이 5xx 이면 에러로 기록하고, 원인이 된 구간의 메시지를 함께 남긴다
          const cause = [...tx.steps].reverse().find((s) => s.err);
          reject(new Error(`HTTP ${res.statusCode}${cause ? ` · ${cause.err}` : ''}`));
        });
        res.once('close', resolve); // 응답 전에 끊긴 연결
        emit.apply(self, args);
      }),
      req.headers['x-watching-rum'], // 브라우저 에이전트가 붙인 번호
      req.headers.traceparent, // 호출한 쪽 서비스가 붙인 추적 번호
    )
    .catch(() => {});
  return true;
};
}

// ---------- PostgreSQL (pg) ----------
// 값은 보내지 않는다: 문자열·숫자 상수는 ? 로 바꾸고 문장 모양만 남긴다.
const shape = (sql) =>
  String(sql)
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/(?<![$\w])\d+(\.\d+)?\b/g, '?') // $1 같은 자리 표시는 그대로 둔다
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 4000); // 아주 긴 문장만 자른다

function patchPg(pg) {
  const Client = pg.Client;
  const query = Client.prototype.query;
  Client.prototype.query = function (config, ...rest) {
    const text = typeof config === 'string' ? config : config && config.text;
    // 스트림·커서처럼 직접 제출하는 형태나 트랜잭션 밖의 쿼리는 그대로 통과시킨다
    if (!text || typeof (config && config.submit) === 'function' || !tracer.current()) return query.call(this, config, ...rest);
    const target = `${this.database || 'postgres'}@${this.host || 'localhost'}`;
    const args = [config, ...rest];
    const values = Array.isArray(rest[0]) ? rest[0] : config && config.values;
    // 통계에서 같은 문장끼리 묶이도록 이름은 값을 가린 모양으로 두고, 원문은 따로 싣는다
    const raw = SQL_RAW ? String(text).slice(0, 8000) : null;
    const params = SQL_PARAMS && Array.isArray(values) && values.length ? values.slice(0, 30).map(cell) : null;
    const cbAt = args.findIndex((a) => typeof a === 'function');
    if (cbAt >= 0) {
      // 콜백 방식
      const cb = args[cbAt];
      tracer
        .sql(target, shape(text), (rec) =>
          new Promise((resolve, reject) => {
            if (params) rec.params = params;
            if (raw) rec.raw = raw;
            args[cbAt] = (err, result) => {
              noteResult(rec, result);
              if (err) reject(err);
              else resolve();
              cb(err, result);
            };
            query.apply(this, args);
          }),
        )
        .catch(() => {});
      return undefined;
    }
    // 프로미스 방식
    return tracer.sql(target, shape(text), async (rec) => {
      if (params) rec.params = params;
      if (raw) rec.raw = raw;
      const result = await query.apply(this, args);
      noteResult(rec, result);
      return result;
    });
  };

  // 커넥션 풀이 가득 차 기다렸다가 받는 경우, 콜백이 "커넥션을 반납한 다른 요청"의 흐름에서 불린다.
  // 요청한 쪽의 흐름에 묶어 두지 않으면 쿼리가 엉뚱한 트랜잭션에 기록된다.
  const connect = pg.Pool.prototype.connect;
  pg.Pool.prototype.connect = function (cb) {
    // 커넥션 풀 상태(사용 중 · 대기)와 커넥션을 받기까지 기다린 시간을 함께 잰다
    const o = this.options || {};
    // 접속 주소를 connectionString 이나 PG* 환경 변수로 준 경우에도 SQL 구간과 같은 이름(DB@호스트)이 되게 한다
    let cs = {};
    try { if (o.connectionString) { const u = new URL(o.connectionString); cs = { database: decodeURIComponent(u.pathname.slice(1)), host: u.hostname }; } } catch { /* 소켓 경로 등은 기본 이름을 쓴다 */ }
    const name = `${o.database || cs.database || process.env.PGDATABASE || 'postgres'}@${o.host || cs.host || process.env.PGHOST || 'localhost'}`;
    tracer.pool(name, () => ({ max: o.max || 10, total: this.totalCount, idle: this.idleCount, waiting: this.waitingCount }));
    const t0 = Date.now();
    if (typeof cb === 'function') {
      const bound = AsyncResource.bind(cb);
      return connect.call(this, function () {
        tracer.poolWait(name, Date.now() - t0);
        return bound.apply(this, arguments);
      });
    }
    const p = connect.call(this, cb);
    if (p && typeof p.then === 'function') p.then(() => tracer.poolWait(name, Date.now() - t0), () => {});
    return p;
  };
}

// ---------- MySQL (mysql2) ----------
// MySQL 은 큰따옴표 문자열도 쓰므로 그것까지 가린다. 자리 표시(?)는 원래 ? 라서 그대로 남는다.
const shapeMy = (sql) => shape(String(sql).replace(/"(?:[^"\\]|\\.)*"/g, '?'));
function noteMysql(rec, rows, fields) {
  if (Array.isArray(rows)) {
    rec.rows = rows.length;
    const first = rows[0];
    if (SQL_ROWS && first && typeof first === 'object' && !Array.isArray(first) && Array.isArray(fields)) {
      const cols = fields.filter((f) => f && f.name).slice(0, 12).map((f) => f.name);
      if (cols.length) rec.preview = { cols, rows: rows.slice(0, SQL_ROWS).map((r) => cols.map((c) => cell(r[c]))), more: rows.length > SQL_ROWS };
    }
  } else if (rows && typeof rows.affectedRows === 'number') {
    rec.rows = rows.affectedRows; // INSERT · UPDATE · DELETE
  }
}
function patchMysql(core) {
  // query 와 execute 를 실제로 가진 원형을 찾는다 (버전에 따라 부모 클래스에 있다)
  let proto = core.Connection && core.Connection.prototype;
  while (proto && !Object.prototype.hasOwnProperty.call(proto, 'query')) proto = Object.getPrototypeOf(proto);
  if (!proto) throw new Error('Connection.query 를 찾지 못했습니다');
  for (const name of ['query', 'execute']) {
    const orig = proto[name];
    if (typeof orig !== 'function') continue;
    proto[name] = function (sql, values) {
      // 풀은 미리 만든 명령 객체(sql · values · onResult 를 가진)를 넘긴다
      const isCmd = sql && typeof sql === 'object' && 'onResult' in sql;
      const text = typeof sql === 'string' ? sql : sql && sql.sql;
      if (!text || !tracer.current()) return orig.apply(this, arguments);
      const args = [...arguments];
      const vals = isCmd ? sql.values : Array.isArray(values) ? values : sql && sql.values;
      const c = this.config || {};
      const target = `${c.database || 'mysql'}@${c.host || 'localhost'}`;
      let ret;
      tracer
        .sql(target, shapeMy(text), (rec) =>
          new Promise((resolve, reject) => {
            if (SQL_PARAMS && Array.isArray(vals) && vals.length) rec.params = vals.slice(0, 30).map(cell);
            if (SQL_RAW) rec.raw = String(text).slice(0, 8000);
            const done = (err, rows, fields) => {
              noteMysql(rec, rows, fields);
              if (err) reject(err);
              else resolve();
            };
            const wrap = (cb) => function (err, rows, fields) { done(err, rows, fields); return cb.apply(this, arguments); };
            const at = args.findIndex((a) => typeof a === 'function');
            if (isCmd && typeof sql.onResult === 'function') sql.onResult = wrap(sql.onResult);
            else if (!isCmd && at >= 0) args[at] = wrap(args[at]);
            ret = orig.apply(this, args);
            if ((isCmd && typeof sql.onResult !== 'function') || (!isCmd && at < 0)) {
              // 콜백 없이 이벤트로 받는 방식 (스트림)
              const em = isCmd ? sql : ret;
              let n = 0;
              const emit = em.emit;
              em.emit = function (ev, a) {
                if (ev === 'result') n++;
                else if (ev === 'error') done(a);
                else if (ev === 'end') { rec.rows = n; done(null); }
                return emit.apply(this, arguments);
              };
            }
          }),
        )
        .catch(() => {});
      return ret;
    };
  }
  // 풀이 가득 차 기다렸다가 받은 커넥션의 콜백을, 요청한 쪽의 흐름에 묶어 둔다 (pg 와 같은 이유)
  const Pool = core.Pool && core.Pool.prototype;
  if (Pool && typeof Pool.getConnection === 'function') {
    const getConnection = Pool.getConnection;
    Pool.getConnection = function (cb) {
      const pc = this.config || {};
      const cc = pc.connectionConfig || {};
      const name = `${cc.database || 'mysql'}@${cc.host || 'localhost'}`;
      tracer.pool(name, () => {
        const total = this._allConnections ? this._allConnections.length : 0;
        return { max: pc.connectionLimit || 10, total, idle: this._freeConnections ? this._freeConnections.length : 0, waiting: this._connectionQueue ? this._connectionQueue.length : 0 };
      });
      const t0 = Date.now();
      if (typeof cb !== 'function') return getConnection.call(this, cb);
      const bound = AsyncResource.bind(cb);
      return getConnection.call(this, function () {
        tracer.poolWait(name, Date.now() - t0);
        return bound.apply(this, arguments);
      });
    };
  }
}

// 애플리케이션이 require('pg') · require('mysql2') 하는 순간에 끼어든다
// ---------- SQL Server (mssql) · Oracle (oracledb) ----------
// 두 드라이버 모두 "SQL 을 받아 콜백 또는 프로미스로 결과를 주는 메서드" 모양이라 같은 틀로 감싼다.
function wrapSql(proto, method, o) {
  const orig = proto && proto[method];
  if (typeof orig !== 'function' || orig.__watching) return;
  const wrapped = function (...args) {
    const text = o.sqlOf(args);
    if (!text || !tracer.current()) return orig.apply(this, args);
    let target = 'db';
    try { target = o.targetOf(this) || 'db'; } catch {}
    const raw = SQL_RAW ? String(text).slice(0, 8000) : null;
    let params = null;
    try { const v = SQL_PARAMS && o.paramsOf ? o.paramsOf(this, args) : null; if (v && v.length) params = v.slice(0, 30).map(cell); } catch {}
    const mark = (rec, result) => {
      if (params) rec.params = params;
      if (raw) rec.raw = raw;
      try { o.note(rec, result); } catch {}
    };
    const cbAt = args.findIndex((a) => typeof a === 'function');
    if (cbAt >= 0) {
      const cb = args[cbAt];
      tracer
        .sql(target, o.shape(text), (rec) =>
          new Promise((resolve, reject) => {
            args[cbAt] = (err, result, ...more) => {
              mark(rec, result);
              if (err) reject(err);
              else resolve();
              cb(err, result, ...more);
            };
            orig.apply(this, args);
          }),
        )
        .catch(() => {});
      return undefined;
    }
    return tracer.sql(target, o.shape(text), async (rec) => {
      mark(rec);
      const result = await orig.apply(this, args);
      mark(rec, result);
      return result;
    });
  };
  wrapped.__watching = true;
  proto[method] = wrapped;
}
const noteRows = (rec, rows, affected) => {
  if (Array.isArray(rows) && (rows.length || affected == null)) {
    rec.rows = rows.length;
    if (SQL_ROWS > 0 && rows.length) {
      const first = rows[0];
      if (Array.isArray(first)) rec.preview = { cols: first.map((_, i) => 'col' + (i + 1)), rows: rows.slice(0, SQL_ROWS).map((r) => r.slice(0, 20).map(cell)) };
      else if (first && typeof first === 'object') { const cols = Object.keys(first).slice(0, 20); rec.preview = { cols, rows: rows.slice(0, SQL_ROWS).map((r) => cols.map((c) => cell(r[c]))) }; }
    }
  } else if (affected != null) rec.rows = affected;
};
// SQL Server: @이름 자리 표시는 그대로 두고 값만 가린다
const shapeMs = (sql) => shape(String(sql).replace(/N'/g, "'"));
function patchMssql(sql) {
  const P = sql.Request && sql.Request.prototype;
  const o = {
    shape: shapeMs,
    sqlOf: (a) => (typeof a[0] === 'string' ? a[0] : ''),
    targetOf: (req) => { const c = (req.parent && (req.parent.config || (req.parent.parent && req.parent.parent.config))) || {}; return `${c.database || 'mssql'}@${c.server || 'localhost'}`; },
    paramsOf: (req) => Object.values(req.parameters || {}).map((p) => p.value),
    note: (rec, r) => { if (r) noteRows(rec, r.recordset, Array.isArray(r.rowsAffected) ? r.rowsAffected.reduce((x, y) => x + y, 0) : null); },
  };
  wrapSql(P, 'query', o);
  wrapSql(P, 'batch', o);
  wrapSql(P, 'execute', { ...o, shape: (name) => 'EXEC ' + String(name).slice(0, 200) });
}
function patchOracle(ora) {
  const P = ora.Connection && ora.Connection.prototype;
  const o = {
    // :1 같은 자리 표시는 그대로 둔다
    shape: (q) => shape(String(q).replace(/:(\d+)/g, ':b$1')).replace(/:b(\d+)/g, ':$1'),
    sqlOf: (a) => (typeof a[0] === 'string' ? a[0] : a[0] && typeof a[0].statement === 'string' ? a[0].statement : ''),
    targetOf: (c) => `${c.serviceName || c.dbName || 'oracle'}@${c.hostName || c.dbDomain || 'db'}`,
    paramsOf: (c, a) => (Array.isArray(a[1]) ? a[1] : a[1] && typeof a[1] === 'object' ? Object.values(a[1]).map((v) => (v && typeof v === 'object' && 'val' in v ? v.val : v)) : null),
    note: (rec, r) => { if (r) noteRows(rec, r.rows, r.rowsAffected); },
  };
  wrapSql(P, 'execute', o);
  wrapSql(P, 'executeMany', o);
}

const load = Module._load;
let pgDone = false;
let myDone = false;
let msDone = false;
let oraDone = false;
Module._load = function (request, parent) {
  const exported = load.apply(this, arguments);
  if (request === 'pg' && !pgDone) {
    pgDone = true;
    try {
      patchPg(exported);
    } catch (e) {
      console.error(`[watching] pg 연결 실패: ${e.message}`);
    }
  }
  if ((request === 'mysql2' || request === 'mysql2/promise') && !myDone) {
    myDone = true;
    try {
      // promise 방식만 불러 쓰는 애플리케이션도 안쪽에서는 기본 커넥션을 쓰므로, 기본 모듈을 고친다
      patchMysql(request === 'mysql2' ? exported : load.call(this, 'mysql2', parent, false));
    } catch (e) {
      console.error(`[watching] mysql2 연결 실패: ${e.message}`);
    }
  }
  if (request === 'mssql' && !msDone) {
    msDone = true;
    try { patchMssql(exported); } catch (e) { console.error(`[watching] mssql 연결 실패: ${e.message}`); }
  }
  if (request === 'oracledb' && !oraDone) {
    oraDone = true;
    try { patchOracle(exported); } catch (e) { console.error(`[watching] oracledb 연결 실패: ${e.message}`); }
  }
  return exported;
};

// ---------- 나가는 fetch 호출 ----------
const nativeFetch = globalThis.fetch;
globalThis.fetch = function (input, init) {
  const raw = typeof input === 'string' ? input : input && (input.url || String(input));
  // 수집 서버로 보내는 자기 자신의 전송은 기록하지 않는다
  if (!raw || raw.startsWith(COLLECTOR) || !tracer.current()) return nativeFetch.apply(this, arguments);
  let u;
  try {
    u = new URL(raw);
  } catch {
    return nativeFetch.apply(this, arguments);
  }
  const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
  return tracer.api(u.host, `${method} ${routeOf(u.pathname)}`, async (rec) => {
    // 받는 쪽 서비스가 같은 추적 번호로 이어 붙일 수 있게 표준 헤더(traceparent)를 싣는다
    let res;
    try {
      const h = new Headers((init && init.headers) || (input && typeof input === 'object' && input.headers) || undefined);
      if (!h.has('traceparent')) h.set('traceparent', tracer.traceHeader(rec));
      res = await nativeFetch.call(this, input, { ...(init || {}), headers: h });
    } catch (e) {
      if (!(e instanceof TypeError) || !/header/i.test(e.message)) throw e;
      res = await nativeFetch.apply(this, arguments);
    }
    rec.status = res.status;
    if (res.status >= 500) rec.err = `HTTP ${res.status}`;
    return res;
  });
};

// ---------- 나가는 http.request / https.request ----------
// Node 의 fetch 는 이 길을 거치지 않으므로 두 번 기록되지 않는다.
for (const [mod, scheme, port] of [[http, 'http:', 80], [https, 'https:', 443]]) {
  const request = mod.request;
  const traced = function (...args) {
    if (!tracer.current()) return request.apply(this, args);
    let host = '';
    let pathName = '/';
    let method = 'GET';
    try {
      const a = args[0];
      const o = typeof args[1] === 'object' && args[1] ? args[1] : null;
      if (typeof a === 'string' || a instanceof URL) {
        const u = new URL(a);
        host = u.host;
        pathName = u.pathname;
      } else if (a && typeof a === 'object') {
        const h = String(a.hostname || a.host || 'localhost').replace(/:\d+$/, '');
        const p = Number(a.port || a.defaultPort || port);
        host = p === port ? h : `${h}:${p}`;
        pathName = String(a.path || '/').split('?')[0];
        if (a.method) method = a.method;
      }
      if (o && o.method) method = o.method;
    } catch {
      return request.apply(this, args);
    }
    // 수집 서버로 보내는 전송은 기록하지 않는다
    if (!host || COLLECTOR.startsWith(`${scheme}//${host}`)) return request.apply(this, args);
    let req;
    tracer
      .api(host, `${String(method).toUpperCase()} ${routeOf(pathName)}`, (rec) =>
        new Promise((resolve, reject) => {
          req = request.apply(this, args);
          try {
            if (!req.getHeader('traceparent')) req.setHeader('traceparent', tracer.traceHeader(rec));
          } catch {}
          // 듣는 쪽을 새로 붙이면 애플리케이션의 동작이 달라질 수 있어서(응답 자동 버림, 처리 안 된 에러),
          // 이벤트가 나가는 길목만 지켜본다
          const emit = req.emit;
          req.emit = function (ev, a) {
            if (ev === 'response') {
              rec.status = a.statusCode;
              if (a.statusCode >= 500) rec.err = `HTTP ${a.statusCode}`;
              resolve();
            } else if (ev === 'error') reject(a);
            else if (ev === 'close') resolve(); // 응답 없이 끊긴 연결
            return emit.apply(this, arguments);
          };
        }),
      )
      .catch(() => {});
    return req;
  };
  mod.request = traced;
  mod.get = function (...args) {
    const req = traced.apply(this, args);
    req.end();
    return req;
  };
}

// ---------- 로그 ----------
// console 로 찍는 줄을 그대로 두면서 수집 서버로도 보낸다. 요청을 처리하다 찍은 줄에는 그 요청 번호가 붙어
// 요청 상세에서 "이 요청이 남긴 로그"로 보인다. WATCHING_LOGS=0 이면 보내지 않는다.
if (process.env.WATCHING_LOGS !== '0') {
  const util = require('node:util');
  for (const [fn, lv] of [['log', 'info'], ['info', 'info'], ['warn', 'warn'], ['error', 'error'], ['debug', 'debug']]) {
    const orig = console[fn];
    console[fn] = function (...args) {
      try {
        const msg = util.format(...args);
        if (!msg.startsWith('[watching]')) tracer.log(lv, msg);
      } catch { /* 로그 수집 때문에 애플리케이션이 죽으면 안 된다 */ }
      return orig.apply(this, args);
    };
  }
}

console.log(`[watching] 자동 부착 에이전트 시작: ${APP} → ${COLLECTOR}`);
