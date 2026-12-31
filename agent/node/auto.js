// 자동 부착 에이전트: 애플리케이션 코드를 고치지 않고 실행 옵션 한 줄로 붙인다.
//
//   node --require ./auto.js app.js
//
// ESM 애플리케이션(app.mjs, "type": "module", import pg from 'pg')도 같은 옵션으로 붙는다. --import 로 붙여도 된다
// (이때는 주소 형식으로 적는다: node --import ./auto.js app.mjs, 전체 경로면 file:///…/auto.js).
//
// 애플리케이션이 뜨기 전에 먼저 올라와서 아래를 가로챈다.
//   - 들어오는 HTTP 요청          → 트랜잭션 1건
//   - PostgreSQL 쿼리(pg)          → SQL 구간 (문장, 소요 시간, 행 수, 에러)
//   - Redis · MongoDB · RabbitMQ · Kafka 호출과, 메시지를 받아 처리한 일 (mq.js)
//   - MySQL 쿼리(mysql2)           → SQL 구간 (query · execute, 커넥션 · 풀 · promise 방식 모두)
//   - SQL Server(mssql) · Oracle(oracledb) → SQL 구간 (query · batch · execute / execute · executeMany)
//   - 나가는 fetch 호출            → 외부 호출 구간
//   - 나가는 http/https.request    → 외부 호출 구간 (axios, got, node-fetch 등이 이 위에서 돈다)
//
// 설정은 환경 변수로 한다.
//   WATCHING_APP  대시보드에 나올 애플리케이션 이름 (기본: 실행 파일 이름)
//   WATCHING_URL  수집 서버 주소 (기본: http://127.0.0.1:7700)
//   WATCHING_KEY  프로젝트 키 (수집 서버와 다른 서버에서 보낼 때)
//   WATCHING_CLIENT_IP=0  접속한 쪽의 IP 를 보내지 않는다
//   WATCHING_HTTP_DETAIL=0  요청의 주소 · 헤더 · 응답 코드를 남기지 않는다 (WATCHING_HTTP_BODY=1 이면 보낸 본문까지. 자세한 것은 reqinfo.js)
//   WATCHING_CONTROL=0    "몰림 막기"(동시 처리 제한)를 받지 않는다
//   WATCHING_METHODS  함수 흐름을 잴 범위. 비워 두면 내 코드 전부, 0 이면 끔 (자세한 것은 methods.js)
// 아래 둘은 기본으로 꺼져 있다. 실제 데이터가 수집 서버로 나가므로 개인정보가 있는 서비스에서는 주의해서 켠다.
//   WATCHING_SQL_PARAMS=1  쿼리의 바인드 값($1, $2 … 에 들어간 실제 값)도 기록
//   WATCHING_SQL_ROWS=5    쿼리 결과의 앞 5행을 미리 보기로 기록 (0 = 끔)
//   WATCHING_SQL_RAW=1     SQL 원문을 그대로 기록 (문장에 적힌 상수 값과 줄바꿈 포함)
// npm · yarn 같은 실행 도구에는 붙지 않는다 (그 도구가 띄우는 애플리케이션에는 같은 환경 변수로 다시 붙는다)
const LAUNCHER = /(^|[\\/])(npm-cli|npx-cli|npm|npx|yarn|yarnpkg|pnpm|pnpx|corepack|nodemon)(\.c?js)?$|[\\/]node_modules[\\/](npm|yarn|pnpm|corepack|nodemon)[\\/]/;
if (LAUNCHER.test(process.argv[1] || '')) return;

const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const Module = require('node:module');
const { isMainThread } = require('node:worker_threads');
const { AsyncResource } = require('node:async_hooks');
const { createTracer } = require('./tracer');

const COLLECTOR = (process.env.WATCHING_URL || 'http://127.0.0.1:7700').replace(/\/$/, '');
const APP = process.env.WATCHING_APP || path.basename(process.argv[1] || 'app', '.js');
let reqinfo = { begin: () => null, isSecret: () => false };
try { reqinfo = require('./reqinfo.js'); } catch { /* 파일을 손으로 옮기며 빠뜨렸다: 요청 정보만 남지 않는다 */ }
const CLIENT_IP = process.env.WATCHING_CLIENT_IP !== '0'; // 접속한 쪽의 주소도 보낸다 (공인 IP 는 수집 서버가 끝자리를 가리고 저장한다)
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

// ---------- 함수 흐름 ----------
// 내 코드(node_modules 가 아닌 파일)의 함수가 어떤 순서로 불렸는지 기록한다. WATCHING_METHODS=0 이면 끈다. (methods.js 참고)
if (process.env.WATCHING_METHODS !== '0') {
  try {
    const m = process.env.WATCHING_METHODS || '';
    require('./methods').createMethods({ tracer, only: m === '1' || m === 'auto' ? '' : m, ignore: process.env.WATCHING_METHODS_IGNORE || '', debug: process.env.WATCHING_DEBUG === '1' }).install();
  } catch (e) {
    process.stderr.write('[watching] 함수 흐름 추적을 켜지 못했습니다(요청 · SQL 추적은 그대로 합니다): ' + e.message + '\n');
  }
}

// ---------- 들어오는 HTTP 요청 ----------
// /products/17 과 /products/18 을 같은 서비스로 묶기 위해 숫자 구간은 :id 로 바꾼다.
const routeOf = (url) =>
  (url || '/')
    .split('?')[0]
    .split('/')
    // 뒤쪽 조건: /reset-password/8f3a99bc 처럼 비밀을 뜻하는 칸 뒤의 번호. 기능 이름에 남으면 안 되고, 요청마다 달라 기능이 끝없이 늘어난다
    .map((seg, i, all) => (/^\d+$/.test(seg) || /^[0-9a-f-]{24,}$/i.test(seg) || (i && seg.length >= 8 && /\d/.test(seg) && reqinfo.isSecret(all[i - 1])) ? ':id' : seg))
    .join('/');

// 실패한 까닭: 마지막으로 난 예외의 말. 그것이 'HTTP 500' 뿐이면 어느 호출이 그렇게 답했는지 적는다.
function causeOf(steps) {
  const bad = steps.filter((s) => s.err);
  const told = [...bad].reverse().find((s) => !/^HTTP \d+$/.test(s.err));
  const last = bad[bad.length - 1];
  return told ? told.err : last ? `${last.target || ''} ${last.name} 호출이 ${last.err} 으로 답함` : '';
}
// 연결을 열어 두고 소식을 흘려보내는 응답(SSE)은 처리 중인 자리로 세지 않는다. 화면을 켜 둔 사람 수만큼 자리가 차서 모두가 막히지 않게 한다
const SLOT = Symbol('watching.slot'), SEEN = Symbol('watching.seen');
const writeHead = http.ServerResponse.prototype.writeHead;
// 브라우저 화면의 서버 호출과 이 요청을 잇는 번호. 요청에 헤더를 보태는 대신 응답의 Server-Timing 에 적어 준다
// (요청에 헤더를 보태면, 파일 저장소로 넘겨주는 내려받기처럼 다른 사이트로 옮겨 가는 요청이 브라우저에서 막힌다).
// 화면의 스크립트가 부른 것(fetch · XHR)에만 적는다. WATCHING_RUM_LINK=0 이면 적지 않는다.
const LINK = Symbol('watching.link'), LINK_ON = process.env.WATCHING_RUM_LINK !== '0';
const fromScript = (h) => (h['sec-fetch-dest'] ? h['sec-fetch-dest'] === 'empty' && h['sec-fetch-site'] === 'same-origin' : !!h.referer && !/^(text\/html|text\/css|image\/)/.test(h.accept || '')); // 뒤쪽: http 사이트에서는 브라우저가 sec-fetch-* 를 보내지 않는다
function withLink(res, args, id) {
  const mine = `watching;desc="${id}"`, at = typeof args[1] === 'string' ? 2 : 1, h = args[at];
  const add = (v) => (v ? `${Array.isArray(v) ? v.join(', ') : v}, ${mine}` : mine);
  if (Array.isArray(h)) { // [이름, 값, 이름, 값 …] 또는 [[이름, 값] …]
    args[at] = Array.isArray(h[0]) ? [...h, ['Server-Timing', mine]] : [...h, 'Server-Timing', mine];
  } else if (h && typeof h === 'object') {
    const k = Object.keys(h).find((x) => x.toLowerCase() === 'server-timing');
    args[at] = { ...h, [k || 'Server-Timing']: add(k ? h[k] : res.getHeader('server-timing')) };
  } else { res.setHeader('Server-Timing', add(res.getHeader('server-timing'))); return args.length; }
  return Math.max(args.length, at + 1);
}
http.ServerResponse.prototype.writeHead = function () {
  const id = this[LINK];
  if (id) { this[LINK] = null; try { arguments.length = withLink(this, arguments, id); } catch { /* 잇지 못해도 응답은 그대로 나간다 */ } }
  const r = writeHead.apply(this, arguments);
  const leave = this[SLOT];
  if (leave) {
    this[SLOT] = null;
    if (/^content-type:\s*text\/event-stream/im.test(String(this._header || ''))) leave();
  }
  return r;
};
// HTTPS 로 받는 서버(https.Server)는 http.Server 와 다른 갈래라서 둘 다 고친다
for (const Server of [http.Server, https.Server]) {
const emit = Server.prototype.emit;
Server.prototype.emit = function (event, req, res) {
  if (event !== 'request' || !req || req[SEEN]) return emit.apply(this, arguments); // 받은 요청을 다른 서버 객체에 그대로 넘겨주는 경우: 이미 세고 있다
  req[SEEN] = true;
  // 몰림 막기: 정해 둔 수를 넘겼으면 애플리케이션에 넘기지 않고 안내 화면으로 답한다
  const leave = tracer.gate(req.method, routeOf(req.url), req.url);
  if (leave === false) {
    const r = tracer.busyReply(req.method, req.headers.accept);
    res.writeHead(r.status, r.headers);
    res.end(req.method === 'HEAD' ? undefined : r.body);
    req.resume(); // 보내던 본문은 읽어서 버린다
    return true;
  }
  if (leave) { res[SLOT] = leave; res.once('close', leave); }
  const self = this;
  const args = arguments;
  // 처리 함수가 바로(동기) 던진 예외는 트랜잭션에 에러로 남긴 뒤, 에이전트가 없을 때와 똑같이 밖으로 다시 던진다.
  // (삼키면 애플리케이션의 에러 처리가 돌지 않아 로그도 없이 응답이 멈춘다)
  let ret = true;
  let thrown = null;
  const was = reqinfo.begin(req);
  tracer
    .transaction(`${req.method} ${routeOf(req.url)}`, () =>
      new Promise((resolve, reject) => {
        const tx = tracer.current();
        if (LINK_ON && !tx.rum && fromScript(req.headers)) res[LINK] = tx.id;
        res.once('finish', () => {
          if (res.statusCode < 500) return resolve();
          // 응답이 5xx 이면 에러로 기록하고, 원인이 된 구간의 메시지를 함께 남긴다
          const cause = causeOf(tx.steps);
          reject(new Error(`HTTP ${res.statusCode}${cause ? ` · ${cause}` : ''}`));
        });
        res.once('close', resolve); // 응답 전에 끊긴 연결
        try {
          ret = emit.apply(self, args);
        } catch (e) {
          thrown = [e];
          reject(e);
        }
      }),
      req.headers['x-watching-rum'], // 브라우저 에이전트가 붙인 번호
      req.headers.traceparent, // 호출한 쪽 서비스가 붙인 추적 번호
      { ...(CLIENT_IP ? { ip: req.socket && req.socket.remoteAddress, fwd: req.headers['x-forwarded-for'] } : {}), http: was && (() => reqinfo.finish(req, res, was)) },
    )
    .catch(() => {});
  if (thrown) throw thrown[0];
  return ret;
};
}

// ---------- PostgreSQL (pg) ----------
// 값은 보내지 않는다: 문자열·숫자 상수는 ? 로 바꾸고 문장 모양만 남긴다.
// 정규식 한 줄로는 'O\'Brien'(역슬래시로 따옴표를 적은 값) · 주석 속 따옴표 · $$…$$ 에서 값이 새므로, 앞에서부터 한 글자씩 읽는다.
// o: DB 마다 다른 문법
//   bs      역슬래시가 문자열 안에서 다음 글자를 살리는가 (MySQL 기본값)
//   dq      큰따옴표도 문자열인가 (MySQL). 아니면 이름(식별자)이라 그대로 둔다
//   my      # 주석, "-- " 뒤에 공백이 있어야 주석
//   estr    E'…' 는 항상 역슬래시를 쓴다 (PostgreSQL)
//   dollar  $$…$$ · $tag$…$tag$ 문자열 (PostgreSQL)
//   br      [이름] 식별자 (SQL Server)
//   nest    /* 주석 안의 /* 주석 */ */
//   oq      q'[…]' 문자열 (Oracle)
const PG = { estr: true, dollar: true, nest: true };
const MY = { bs: true, dq: true, my: true };
const MS = { br: true, nest: true };
const ORACLE = { oq: true };
const NUM = /(?<![$\w])(?:0x[0-9a-f]+|\d(?:_?\d)*(?:\.\d+)?(?:e[+-]?\d+)?)(?!\w)/gi; // $1 같은 자리 표시는 그대로 둔다
// 돌려주는 값: out = 값을 가린 문장, open = 끝나지 않은 문자열이 있었거나 문자열 밖에 역슬래시가 남았는가(= 잘못 읽었다), amb = "역슬래시 바로 뒤 따옴표"가 든 첫 문자열의 out 안 위치(없으면 -1)
function scan(s, o, bs) {
  const n = s.length;
  let out = '';
  let from = 0; // 아직 out 으로 옮기지 않은 일반 구간의 시작
  let i = 0;
  let amb = -1;
  let open = false;
  const flush = (to, put) => {
    const seg = s.slice(from, to);
    if (seg.includes('\\')) open = true; // 문자열 밖의 역슬래시는 SQL 에 없다: 문자열이 끝나는 곳을 잘못 읽은 것이다
    out += seg.replace(NUM, '?') + put;
  };
  while (i < n) {
    const c = s[i];
    const d = s[i + 1];
    // 주석은 뺀다 (요청마다 다른 추적 번호 같은 것이 들어 있어 같은 문장이 따로 묶인다). 힌트(/*+ … */)는 남긴다.
    if ((c === '-' && d === '-' && (!o.my || i + 2 >= n || /\s/.test(s[i + 2]))) || (c === '#' && o.my)) {
      let j = s.indexOf('\n', i);
      if (j < 0) j = n;
      flush(i, ' ');
      i = from = j;
      continue;
    }
    if (c === '/' && d === '*') {
      let j = i + 2;
      let depth = 1;
      while (j < n && depth) {
        if (s[j] === '*' && s[j + 1] === '/') { depth--; j += 2; }
        else if (o.nest && s[j] === '/' && s[j + 1] === '*') { depth++; j += 2; }
        else j++;
      }
      if (s[i + 2] === '+' && !depth) { i = j; continue; }
      flush(i, ' ');
      i = from = j;
      continue;
    }
    // 이름(식별자): 따옴표 안의 숫자나 작은따옴표를 값으로 보지 않게 통째로 넘긴다
    const close = c === '`' || (c === '"' && !o.dq) ? c : c === '[' && o.br ? ']' : '';
    if (close) {
      let j = i + 1;
      let ok = false;
      while (j < n) {
        if (s[j] === close) { if (s[j + 1] === close) { j += 2; continue; } ok = true; j++; break; }
        j++;
      }
      flush(i, '');
      if (ok) out += s.slice(i, j);
      else { out += '?'; open = true; j = n; } // 닫히지 않았으면 뒤는 모두 가린다
      i = from = j;
      continue;
    }
    if (c === '$' && o.dollar && !/[\w$]/.test(s[i - 1] || '')) {
      const m = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(s.slice(i, i + 70));
      if (m) {
        let j = s.indexOf(m[0], i + m[0].length);
        if (j < 0) { open = true; j = n; } else j += m[0].length;
        flush(i, '?');
        i = from = j;
        continue;
      }
    }
    if (c === "'" && o.oq) {
      const pm = /(?:^|[^\w$])(n?q)$/i.exec(s.slice(Math.max(from, i - 3), i));
      if (pm && i + 1 < n) {
        const end = { '[': ']', '{': '}', '(': ')', '<': '>' }[d] || d;
        let j = s.indexOf(end + "'", i + 2);
        if (j < 0) { open = true; j = n; } else j += 2;
        flush(i - pm[1].length, '?');
        i = from = j;
        continue;
      }
    }
    if (c === "'" || (c === '"' && o.dq)) {
      // 앞에 붙는 표시도 값의 일부로 본다: E'…' · N'…' · B'…' · X'…' · U&'…'
      const pm = /(?:^|[^\w$])([enbx]|u&)$/i.exec(s.slice(Math.max(from, i - 3), i));
      const st = pm ? i - pm[1].length : i;
      const sure = !!(pm && o.estr && /^e$/i.test(pm[1])); // E'…' 는 역슬래시를 쓰는 것이 확실하다
      const esc = sure || bs;
      flush(st, '');
      let j = i + 1;
      let ok = false;
      while (j < n) {
        const ch = s[j];
        if (ch === '\\' && esc) {
          if (!sure && s[j + 1] === c && amb < 0) amb = out.length;
          j += 2;
          continue;
        }
        if (ch === c) {
          if (!sure && s[j - 1] === '\\' && j - 1 > i && amb < 0) amb = out.length;
          if (s[j + 1] === c) { j += 2; continue; } // '' 는 따옴표 한 글자
          ok = true;
          j++;
          break;
        }
        j++;
      }
      out += '?';
      if (!ok) { open = true; j = n; } // 닫히지 않았으면 뒤는 모두 가린다
      i = from = j;
      continue;
    }
    i++;
  }
  flush(n, '');
  return { out, open, amb };
}
// 같은 문장은 한 번만 가린다: 긴 SQL 을 여러 번 부르는 요청에서 이 일이 애플리케이션의 CPU 를 가장 많이 썼다.
// 값을 문장에 적어 넣는 앱은 문장이 끝없이 늘어나므로, 가득 차면(1000개 또는 200만 글자) 비운다.
const shape = (sql, o = PG) => {
  const s = String(sql), m = o.memo || (o.memo = new Map());
  let v = m.get(s);
  if (v !== undefined) return v;
  v = shapeOf(s, o);
  if (m.size >= 1000 || (o.chars || 0) + s.length > 2e6) { m.clear(); o.chars = 0; }
  if (s.length <= 1e5) { m.set(s, v); o.chars = (o.chars || 0) + s.length; }
  return v;
};
const shapeOf = (sql, o) => {
  const s = String(sql).slice(0, 20000);
  let r = scan(s, o, !!o.bs);
  if (r.amb >= 0) {
    // 'C:\' 처럼 역슬래시 바로 뒤에 따옴표가 오면, 그 DB 가 역슬래시를 어떻게 읽느냐(설정에 따라 다르다)에 따라 문자열이 끝나는 곳이 달라진다.
    // 두 가지로 다 읽어 보고, 한쪽만 말이 되면(따옴표 짝이 맞고 문자열 밖에 역슬래시가 없으면) 그쪽을 쓴다. 가릴 수 없으면 그 문자열부터 뒤를 모두 가린다 (값이 새는 것보다 모양을 잃는 편이 낫다).
    const alt = scan(s, o, !o.bs);
    if (r.open && !alt.open) r = alt;
    else if (r.open === alt.open && r.out !== alt.out) r = { out: r.out.slice(0, r.amb) + '?' };
  }
  return r.out.replace(/\s+/g, ' ').trim().slice(0, 4000); // 아주 긴 문장만 자른다
};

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
      let ret;
      let thrown = null;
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
            // 드라이버가 바로 던진 예외는 구간에 남기고 호출한 쪽으로 그대로 던진다
            try { ret = query.apply(this, args); } catch (e) { thrown = [e]; reject(e); }
          }),
        )
        .catch(() => {});
      if (thrown) throw thrown[0];
      return ret;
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
const shapeMy = (sql) => shape(sql, MY);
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
      let thrown = null;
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
            // 드라이버가 바로 던진 예외(예: 바인드 값에 undefined)는 구간에 남기고 호출한 쪽으로 그대로 던진다.
            // 삼키면 mysql2/promise 의 프로미스가 끝나지 않아 요청이 멈춘다.
            try { ret = orig.apply(this, args); } catch (e) { thrown = [e]; return reject(e); }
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
      if (thrown) throw thrown[0];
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

// 애플리케이션이 pg · mysql2 를 불러오는 순간에 끼어든다 (require 든 import 든). 실제로 끼어드는 곳은 아래 Module._load.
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
      let ret;
      let thrown = null;
      tracer
        .sql(target, o.shape(text), (rec) =>
          new Promise((resolve, reject) => {
            args[cbAt] = (err, result, ...more) => {
              mark(rec, result);
              if (err) reject(err);
              else resolve();
              cb(err, result, ...more);
            };
            try { ret = orig.apply(this, args); } catch (e) { thrown = [e]; reject(e); }
          }),
        )
        .catch(() => {});
      if (thrown) throw thrown[0];
      return ret;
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
const shapeMs = (sql) => shape(sql, MS);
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
    shape: (q) => shape(String(q).replace(/:(\d+)/g, ':b$1'), ORACLE).replace(/:b(\d+)/g, ':$1'),
    sqlOf: (a) => (typeof a[0] === 'string' ? a[0] : a[0] && typeof a[0].statement === 'string' ? a[0].statement : ''),
    targetOf: (c) => `${c.serviceName || c.dbName || 'oracle'}@${c.hostName || c.dbDomain || 'db'}`,
    paramsOf: (c, a) => (Array.isArray(a[1]) ? a[1] : a[1] && typeof a[1] === 'object' ? Object.values(a[1]).map((v) => (v && typeof v === 'object' && 'val' in v ? v.val : v)) : null),
    note: (rec, r) => { if (r) noteRows(rec, r.rows, r.rowsAffected); },
  };
  wrapSql(P, 'execute', o);
  wrapSql(P, 'executeMany', o);
}

// require('pg') 는 이름 그대로 들어오지만, ESM 의 import pg from 'pg' 는 Node 가 파일의 전체 경로
// (…/node_modules/pg/lib/index.js)로 불러온다. 그래서 이름과 경로 둘 다로 알아본다.
const PKG = /[\\/]node_modules[\\/](pg|mysql2|mssql|oracledb)[\\/](?!.*[\\/]node_modules[\\/])(.*)$/;
const load = Module._load;
let pgDone = false;
let myDone = false;
let msDone = false;
let oraDone = false;
let onSonic = null; // 로그 수집이 켜져 있으면 아래에서 채운다
// Redis · MongoDB · RabbitMQ · Kafka (mq.js). WATCHING_MQ=0 이면 끈다
let onMq = null;
if (process.env.WATCHING_MQ !== '0') { try { onMq = require('./mq.js')(tracer); } catch { /* 파일을 손으로 옮기며 빠뜨렸다: 이 호출들만 남지 않는다 */ } }
Module._load = function (request, parent) {
  const exported = load.apply(this, arguments);
  if (onMq && exported && typeof request === 'string') { try { onMq(request, parent, exported); } catch (e) { console.error(`[watching] ${request.slice(-60)} 연결 실패: ${e.message}`); } }
  if (request === 'sonic-boom' && onSonic && typeof exported === 'function') return onSonic(exported);
  if (typeof request !== 'string' || !exported || (pgDone && myDone && msDone && oraDone)) return exported;
  const at = path.isAbsolute(request) ? PKG.exec(request) : null; // 경로로 들어온 경우: [, 패키지 이름, 패키지 안의 파일]
  const pkg = at ? at[1] : '';
  const obj = typeof exported === 'object' || typeof exported === 'function';
  if (!pgDone && (request === 'pg' || pkg === 'pg') && obj && exported.Client && exported.Pool) {
    pgDone = true;
    try {
      patchPg(exported);
    } catch (e) {
      console.error(`[watching] pg 연결 실패: ${e.message}`);
    }
  }
  const myFile = pkg === 'mysql2' ? at[2].replace(/\\/g, '/') : '';
  if (!myDone && (request === 'mysql2' || request === 'mysql2/promise' || request === 'mysql2/promise.js' || myFile === 'index.js' || myFile === 'promise.js')) {
    myDone = true;
    try {
      // promise 방식만 불러 쓰는 애플리케이션도 안쪽에서는 기본 커넥션을 쓰므로, 기본 모듈을 고친다
      const core = request === 'mysql2' || myFile === 'index.js' ? exported : at ? load.call(this, request.slice(0, at.index) + '/node_modules/mysql2', null, false) : load.call(this, 'mysql2', parent, false);
      patchMysql(core);
    } catch (e) {
      console.error(`[watching] mysql2 연결 실패: ${e.message}`);
    }
  }
  if (!msDone && (request === 'mssql' || pkg === 'mssql') && obj && exported.Request) {
    msDone = true;
    try { patchMssql(exported); } catch (e) { console.error(`[watching] mssql 연결 실패: ${e.message}`); }
  }
  if (!oraDone && (request === 'oracledb' || pkg === 'oracledb') && obj && exported.Connection) {
    oraDone = true;
    try { patchOracle(exported); } catch (e) { console.error(`[watching] oracledb 연결 실패: ${e.message}`); }
  }
  return exported;
};

// ---------- 나가는 fetch 호출 ----------
const nativeFetch = globalThis.fetch;
// fetch(주소, 설정) 의 설정을 베낀다. 설정 자리에 Request 나 클래스로 만든 객체를 넣어도 되는데, 그런 값은 { ...init } 으로 옮겨지지 않는다
// (메서드와 본문이 사라져 POST 가 GET 이 된다). fetch 가 읽는 이름을 하나씩 꺼내 옮긴다.
const FETCH_KEYS = ['method', 'body', 'mode', 'credentials', 'cache', 'redirect', 'referrer', 'referrerPolicy', 'integrity', 'keepalive', 'signal', 'duplex', 'priority', 'window', 'dispatcher'];
const options = (init) => {
  const o = { ...(init || {}) };
  if (init) for (const k of FETCH_KEYS) if (!(k in o) && init[k] !== undefined) o[k] = init[k];
  return o;
};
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
  const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
  return tracer.api(u.host, `${method} ${routeOf(u.pathname)}`, async (rec) => {
    // 받는 쪽 서비스가 같은 추적 번호로 이어 붙일 수 있게 표준 헤더(traceparent)를 싣는다
    let res;
    try {
      const h = new Headers((init && init.headers) || (input && typeof input === 'object' && input.headers) || undefined);
      if (!h.has('traceparent')) h.set('traceparent', tracer.traceHeader(rec));
      res = await nativeFetch.call(this, input, { ...options(init), headers: h });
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
    let thrown = null;
    tracer
      .api(host, `${String(method).toUpperCase()} ${routeOf(pathName)}`, (rec) =>
        new Promise((resolve, reject) => {
          // 잘못된 인자로 바로 던진 예외는 구간에 남기고 호출한 쪽으로 그대로 던진다
          try { req = request.apply(this, args); } catch (e) { thrown = [e]; return reject(e); }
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
    if (thrown) throw thrown[0];
    return req;
  };
  mod.request = traced;
  mod.get = function (...args) {
    const req = traced.apply(this, args);
    req.end();
    return req;
  };
}

// import { request } from 'node:http' 처럼 이름으로 꺼내 쓰는 ESM 애플리케이션에도 위에서 바꾼 request · get 이 보이게 한다
try { Module.syncBuiltinESMExports(); } catch { /* 없는 버전이면 넘어간다 */ }

// ---------- 로그 ----------
// console 로 찍는 줄을 그대로 두면서 수집 서버로도 보낸다. 요청을 처리하다 찍은 줄에는 그 요청 번호가 붙어
// 요청 상세에서 "이 요청이 남긴 로그"로 보인다. WATCHING_LOGS=0 이면 보내지 않는다.
// 일꾼 스레드(worker_threads)가 찍은 줄은 주 스레드의 화면으로 나오므로 주 스레드에서만 받는다 (두 번 보내지 않게).
if (process.env.WATCHING_LOGS !== '0' && isMainThread) {
  const util = require('node:util');
  let direct = 0; // console 이 화면에 쓰는 중
  for (const [fn, lv] of [['log', 'info'], ['info', 'info'], ['warn', 'warn'], ['error', 'error'], ['debug', 'debug']]) {
    const orig = console[fn];
    console[fn] = function (...args) {
      try {
        const msg = util.format(...args);
        if (!msg.startsWith('[watching]')) tracer.log(lv, msg);
      } catch { /* 로그 수집 때문에 애플리케이션이 죽으면 안 된다 */ }
      direct++;
      try { return orig.apply(this, args); } finally { direct--; }
    };
  }
  // console 을 거치지 않고 화면에 바로 쓰는 로거(winston · NestJS · morgan 등)의 줄도 받는다. pino 의 JSON 줄은 내용만 뽑는다.
  const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]/g, MORE = /^(\s+\S|Caused by:|[}\])])/;
  const LEVEL = /(?:^|[^A-Za-z가-힣])(fatal|error|warn(?:ing)?|info|log|http|verbose|debug|trace|silly)(?![A-Za-z가-힣])/i;
  const lvOf = (v) => (/^(fatal|error)$/i.test(v) ? 'error' : /^warn/i.test(v) ? 'warn' : /^(debug|trace|silly|verbose)$/i.test(v) ? 'debug' : 'info');
  const line = (raw) => {
    const m = raw.replace(ANSI, '').trimEnd();
    if (!m || m.startsWith('[watching]')) return;
    if (m[0] === '{' && m.endsWith('}')) {
      try {
        const o = JSON.parse(m), n = o.level, text = o.msg !== undefined ? o.msg : o.message;
        if (text !== undefined && n !== undefined) {
          const e = o.err || o.error;
          return tracer.log(typeof n === 'number' ? (n >= 50 ? 'error' : n >= 40 ? 'warn' : n >= 30 ? 'info' : 'debug') : lvOf(String(n)), String(text) + (e && e.stack ? '\n' + e.stack : ''));
        }
      } catch { /* JSON 이 아니면 그대로 */ }
    }
    if (MORE.test(m)) return tracer.log('info', m, true);
    const lv = LEVEL.exec(m.slice(0, 200));
    tracer.log(lv ? lvOf(lv[1]) : 'info', m);
  };
  const rest = new Map(); // 아직 줄이 끝나지 않은 조각
  const look = (key, data) => {
    try {
      const text = (rest.get(key) || '') + (typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : '');
      const lines = text.split('\n');
      rest.set(key, lines.pop().slice(-4000));
      for (const l of lines) line(l);
    } catch { /* 로그 수집 때문에 애플리케이션이 죽으면 안 된다 */ }
  };
  for (const name of ['stdout', 'stderr']) {
    try {
      const st = process[name], write = st.write;
      st.write = function (data) { if (!direct) look(name, data); return write.apply(this, arguments); };
    } catch { /* 화면이 없는 프로세스 */ }
  }
  // pino 는 파일 번호(1 · 2)에 바로 쓴다: 쓰는 도구(sonic-boom)가 만들어질 때 끼어든다
  const make = (T, args, nt) => {
    const o = Reflect.construct(T, args, nt);
    try { if (o.fd === 1 || o.fd === 2) { const w = o.write, k = 'fd' + o.fd; o.write = function (data) { look(k, data); return w.apply(this, arguments); }; } } catch { /* 모양이 다르면 그대로 둔다 */ }
    return o;
  };
  const wrapped = new WeakMap();
  onSonic = (Boom) => wrapped.get(Boom) || (wrapped.set(Boom, new Proxy(Boom, { construct: make, apply: (T, self, args) => make(T, args, T) })), wrapped.get(Boom));
}

// 표준 출력은 애플리케이션의 것이다 (결과를 파일이나 다른 명령으로 넘기는 프로그램이 있다). 안내는 표준 에러로 쓴다
if (isMainThread) console.error(`[watching] 자동 부착 에이전트 시작: ${APP} → ${COLLECTOR}`);
