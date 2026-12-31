// 웹 요청 기록 읽기: 어느 웹서버의 어떤 형식이든 "누가 · 어떤 주소를 · 결과가 무엇이고 · 얼마나 걸렸나"라는 같은 모양으로 바꾼다.
//  - 형식을 정해 주지 않으면 저절로 알아본다: 접속 기록의 공통 형식 · JSON · 이름=값 (logfields.js)
//  - 직접 정한 형식은 웹서버 설정에 적은 줄을 그대로 받아 읽는 방법을 만든다. 제품 이름은 보지 않고 적는 법만 본다:
//      $이름 (Nginx 등)   %h %>s %D (Apache 등)   #Fields: 이름 이름 (W3C, IIS 등)   <이름> (그 밖의 것: 로그 한 줄에서 값 자리를 <status> 처럼 바꿔 적는다)
//  - 항목의 뜻은 이름으로 안다(ROLES · TIMES). 모르는 이름이면 사용자가 화면에서 고른 것(map)을 쓴다.
// 네트워크도 저장소도 쓰지 않는다. 정규식을 만들어 쓰지 않으므로, 이상한 형식이나 긴 줄에도 읽는 시간이 줄 길이에 비례한다.
const F = require('./logfields');
const { isSecret } = require('../../agent/node/reqinfo.js');

// ---------- 항목 이름 → 뜻 ----------
const ROLES = new Map(Object.entries({
  status: 'status sc_status status_code statuscode response_code http_status http_status_code response_status response_status_code downstreamstatus',
  method: 'method request_method cs_method http_method requestmethod verb',
  path: 'path uri request_uri document_uri cs_uri_stem url request_path requestpath url_path target http_target',
  request: 'request request_line requestline',
  ip: 'ip remote_addr client_ip clientip c_ip remote_ip clienthost client_addr',
  bytes: 'bytes body_bytes_sent bytes_sent sc_bytes size response_size',
}).flatMap(([role, names]) => names.split(' ').map((n) => [n, role])));
// 걸린 시간: 이름만으로 단위가 분명한 것만 (1 = ms). 단위를 알 수 없는 이름(duration · latency …)은 "12ms" 처럼 값에 단위가 있을 때만 읽고, 아니면 사용자가 고르게 둔다
const TIMES = new Map([['request_time', 1000], ['rt', 1000], ['time_taken', 1], ['ms', 1]]);
const UNIT = { ns: 1e-6, us: 1e-3, 'µs': 1e-3, 'μs': 1e-3, ms: 1, s: 1000 };
const TIMELY = /time|duration|latency|elapsed|took/;
const norm = (k) => k.toLowerCase().replace(/[-.]/g, '_');
function msOf(key, v, unit) {
  const x = typeof v === 'number' ? [0, v, ''] : /^\s*(\d+(?:\.\d+)?)\s*(ns|us|µs|μs|ms|s)?\b/.exec(String(v).split(',').at(-1)); // "0.1, 0.2" 는 뒤쪽 서버를 두 번 부른 것: 마지막 것
  if (!x) return null;
  let k = UNIT[x[2]] || UNIT[unit];
  if (!k && !unit) {
    k = TIMES.get(key);
    const tail = /_(ms|millis|milliseconds|us|micros|microseconds|ns|nanos|s|sec|seconds)$/.exec(key);
    if (!k && tail && TIMELY.test(key)) k = UNIT[{ millis: 'ms', milliseconds: 'ms', micros: 'us', microseconds: 'us', nanos: 'ns', sec: 's', seconds: 's' }[tail[1]] || tail[1]];
  }
  const ms = k ? Number(x[1]) * k : NaN;
  return ms >= 0 && ms < 864e5 ? Math.round(ms * 1000) / 1000 : null;
}

// /order/17 과 /order/18 은 같은 주소로 센다 (에이전트가 요청 이름을 짓는 것과 같은 규칙이라 앱의 요청과도 맞는다)
const pathOf = (v) => { let s = String(v); const i = s.search(/[?#]/); if (i >= 0) s = s.slice(0, i); if (s[0] !== '/') { s = s.replace(/^[a-z][a-z0-9+.\-]*:\/\//i, ''); const j = s.indexOf('/'); s = j < 0 ? '' : s.slice(j); } return s.slice(0, 500); };
const routeOf = (path) => path.split('/').map((s, i, all) => (/^\d+$/.test(s) || /^[0-9a-f-]{24,}$/i.test(s) || (i && s.length >= 8 && /\d/.test(s) && isSecret(all[i - 1])) ? ':id' : s)).join('/').slice(0, 200);

// 항목들 → { status, method, path, route, ip, bytes, ms }. 웹 요청이 아니면 null
function toAccess(f, map) {
  const got = {}, sure = {}; let ms = null, sureMs = false;
  for (const key of Object.keys(f)) {
    const full = norm(key), last = norm(key.split('.').pop());
    for (const n of full === last ? [full] : [full, last]) {
      const role = ROLES.get(n);
      if (role && (got[role] === undefined || (n === full && !sure[role]))) { got[role] = f[key]; sure[role] = n === full; }
    }
    if (!sureMs) { const v = msOf(last, f[key]); if (v != null && (TIMES.has(last) || TIMELY.test(last)) && !/upstream|connect|local|iso/.test(last)) { ms = v; sureMs = TIMES.has(last); } }
  }
  if (map) {
    for (const k of ['status', 'path']) if (map[k]) { got[k] = F.pick(f, map[k]); if (k === 'path') got.request = undefined; }
    if (map.ms) { const v = F.pick(f, map.ms); ms = v == null ? null : msOf(norm(map.ms), v, map.unit); }
  }
  const status = Number(got.status);
  if (!Number.isInteger(status) || status < 100 || status > 599) return null;
  let method = got.method, path = got.path;
  if (got.request != null && path == null) { const m = /^([A-Z]+) (\S+)/.exec(String(got.request)); if (m) { method = method || m[1]; path = m[2]; } else path = ''; } // 깨진 요청("-" · 엉뚱한 글자)도 응답은 나갔으므로 센다
  // GET /x 처럼 방식과 주소를 한 칸에 적은 것
  if (path != null) { const m = /^([A-Z]+) (\S+)/.exec(String(path)); if (m) { method = method || m[1]; path = m[2]; } }
  if (path == null) return null;
  path = pathOf(path);
  const bytes = Number(got.bytes);
  return { status, method: /^[A-Za-z]{1,16}$/.test(method || '') ? String(method).toUpperCase() : '', path, route: routeOf(path), ip: got.ip == null ? '' : String(got.ip).slice(0, 60), bytes: got.bytes != null && Number.isFinite(bytes) ? bytes : null, ms };
}

// ---------- 직접 정한 형식 ----------
const PCT = { h: 'remote_addr', a: 'client_ip', l: 'ident', u: 'user', r: 'request', s: 'status', b: 'bytes', B: 'bytes', O: 'bytes_sent', I: 'bytes_in', D: 'time_us', T: 'time_s', U: 'path', q: 'query', m: 'method', H: 'protocol', v: 'vhost', V: 'vhost', p: 'port', t: 'time', X: 'conn', k: 'keepalive', f: 'file', P: 'pid', L: 'log_id' };
const QUERYISH = /^(query|args|query_string|is_args|cs_uri_query)$/;
// 형식 글 → [글자 또는 { name }]
function tokens(text) {
  let s = String(text || '').trim();
  const out = [];
  if (/^#?\s*Fields:/i.test(s)) { s.replace(/^#?\s*Fields:\s*/i, '').split(/\s+/).filter(Boolean).forEach((n, i) => { if (i) out.push(' '); out.push({ name: n }); }); return out; }
  // 설정 파일의 줄을 통째로 붙여 넣은 것: 따옴표 안의 형식만 꺼낸다
  if (/^log_?format\s/i.test(s)) {
    const parts = [...s.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g)].map((m) => (m[1] !== undefined ? m[1] : m[2]));
    s = (/^log_/i.test(s) ? parts.join('') : parts[0] || '').replace(/\\(["'\\])/g, '$1').replace(/\\t/g, '\t');
  } else if (/\\"/.test(s)) s = s.replace(/^"([\s\S]*)"$/, '$1').replace(/\\"/g, '"');
  const RE = /\$\{?[a-z_]\w*/i.test(s) ? /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g
    : /<[A-Za-z][\w.\-]*>/.test(s) ? /<([A-Za-z][\w.\-]*)>/g
      : /%(?:[<>]|!?\d{3}(?:,\d{3})*)*(?:\{([^}]+)\}\^?([A-Za-z]{1,2})|([A-Za-z%]))/g;
  let at = 0;
  for (const m of s.matchAll(RE)) {
    if (m.index > at) out.push(s.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[0][0] !== '%') { out.push({ name: m[1] || m[2] }); continue; }
    if (m[3] === '%') { out.push('%'); continue; }
    if (m[3]) out.push({ name: PCT[m[3]] || m[3], box: m[3] === 't' });
    else if (m[2] === 'T') out.push({ name: `time_${m[1]}` });
    else if (m[2] === 't') out.push({ name: 'time' });
    else out.push({ name: `${m[2] === 'o' ? 'resp.' : m[2] === 'i' ? 'req.' : ''}${m[1].toLowerCase()}` });
  }
  if (at < s.length) out.push(s.slice(at));
  // 이어진 글자는 하나로, 사이에 글자가 없는 두 항목은 하나로 (주소 + 물음표 뒤). 주소가 섞여 있으면 주소로 본다
  const list = [];
  for (const x of out) {
    const prev = list.at(-1);
    if (typeof x === 'string' && typeof prev === 'string') list[list.length - 1] = prev + x;
    else if (typeof x === 'object' && prev && typeof prev === 'object') { if (!QUERYISH.test(norm(x.name)) && ROLES.get(norm(x.name)) === 'path') prev.name = x.name; }
    else list.push(x);
  }
  return list;
}
const CUT = 1900; // 서버 에이전트는 한 줄을 2,000자에서 자른다
function compile(text) {
  const list = tokens(text), names = list.filter((x) => x.name).map((x) => x.name);
  if (names.length < 2) throw new Error('형식을 알아볼 수 없습니다. 웹서버 설정의 로그 형식 줄을 그대로 붙여 넣거나, 로그 한 줄에서 값 자리를 <status> 처럼 바꿔 적으세요');
  function parse(line) {
    const out = {}; let at = 0;
    const put = (k, v) => { if (v !== '' && v !== '-' && !Object.hasOwn(out, k)) Object.defineProperty(out, k, { value: F.val(v), enumerable: true, configurable: true, writable: true }); };
    for (let i = 0; i < list.length; i++) {
      const x = list[i];
      if (typeof x === 'string') { if (!line.startsWith(x, at)) return null; at += x.length; continue; }
      const next = list[i + 1], before = i ? list[i - 1].at(-1) : '';
      if (x.box && line[at] === '[') { const e = line.indexOf(']', at); if (e < 0) return null; put(x.name, line.slice(at + 1, e)); at = e + 1; continue; }
      if (next === undefined) { put(x.name, line.slice(at).trim()); at = line.length; break; }
      let e = at;
      for (;;) {
        e = line.indexOf(next, e);
        if (e < 0) break;
        if (before === '"' && next[0] === '"') { let b = 0; while (line[e - 1 - b] === '\\') b++; if (b % 2) { e++; continue; } } // 값 안의 \"
        else if (next[0] === ' ' && e > at && line[e - 1] === ',') { e++; continue; } // "0.1, 0.2" 처럼 여러 번 부른 것
        break;
      }
      if (e < 0) { if (line.length < CUT) return null; put(x.name, line.slice(at)); break; } // 너무 길어 뒤가 잘린 줄은 읽은 데까지
      put(x.name, line.slice(at, e)); at = e;
    }
    return out;
  }
  return { names, parse };
}

// ---------- 줄 하나 읽기 ----------
// 컨테이너가 한 겹 싸서 남긴 줄은 벗긴다: {"log":"…","stream":"stdout"} · 2026-12-31T00:00:00Z stdout F …
function unwrap(line) {
  if (line.startsWith('{"log":"')) { try { const o = JSON.parse(line); if (typeof o.log === 'string' && o.stream) return o.log.trimEnd(); } catch { /* 싼 것이 아니다 */ } }
  const m = /^\d{4}-\d\d-\d\dT\S+ std(?:out|err) [FP] /.exec(line);
  return m ? line.slice(m[0].length) : line;
}
// how: { parse, map } (사용자가 정한 것. 없으면 저절로) → { f: 보여 주고 찾을 항목들, a: 웹 요청이면 그 내용 }
function read(msg, how) {
  const line = unwrap(String(msg)), mine = how && how.parse ? how.parse(line) : null;
  const f = mine || F.fieldsOf(line), a = toAccess(f, how && how.map);
  if (!a) return { f, a: null, own: !!mine };
  const add = {};
  for (const k of ['ip', 'method', 'path', 'route', 'status', 'bytes', 'ms']) if (a[k] !== '' && a[k] != null) add[k] = a[k];
  return { f: { ...add, ...f, ...add }, a, own: !!mine };
}
// 응답 코드로 정하는 등급: 5xx 는 서버가 실패한 것, 4xx 는 부른 쪽이 잘못한 것
const levelOf = (status) => (status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info');
// 줄이 스스로 등급을 적었으면(JSON 의 level 등) 그것을 따른다
const saysLevel = (f) => ['level', 'lvl', 'severity', 'loglevel'].some((k) => F.pick(f, k) != null);

module.exports = { compile, read, toAccess, routeOf, pathOf, levelOf, saysLevel, UNITS: Object.keys(UNIT) };
