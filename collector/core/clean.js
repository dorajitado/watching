// 밖에서 온 값을 믿을 수 있는 모양으로 다듬는 함수들. 상태가 없어서 따로 떼어 시험할 수 있다.
const { hide, hideSame, hideParams, hideRows } = require('./secrets');

// 같은 PC 에서 직접 온 요청만 "이 PC" 로 본다. 같은 PC 의 프록시(nginx 등)를 거친 요청은 밖에서 온 것일 수 있으므로 키 · 로그인 검사를 건너뛰지 않는다.
const viaProxy = (req) => !!(req.headers['x-forwarded-for'] || req.headers.forwarded || req.headers['x-real-ip'] || req.headers.via);
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !viaProxy(req);
// 화면의 자바스크립트 객체에서 특별한 뜻을 갖는 이름(constructor, __proto__ …)은 대상 이름으로 받지 않는다
// 브라우저가 웹페이지 대신 보낸 요청인지: 다른 사이트의 페이지가 이 PC 의 브라우저로 보낸 POST 에는 Origin 이 붙는다 (에이전트는 붙이지 않는다)
const fromWebPage = (req) => !!req.headers.origin || (!!req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'none');
// 키 없이 받아도 되는 요청: 이 PC 의 프로그램(에이전트)이 직접 보낸 것만
const trustedLocal = (req) => isLocal(req) && !fromWebPage(req);
const badName = (n) => typeof n !== 'string' || !n || n in Object.prototype;
// 에이전트가 보낸 수치 묶음을 믿을 수 있는 모양으로 다듬는다: 글자가 올 자리(strKeys)가 아닌 곳의 글자는 숫자로 바꾸고, 바꿀 수 없으면 버린다.
// (숫자 자리에 넣은 HTML 이 화면에 그대로 들어가지 않게 한다. soft 면 글자를 남기되 < > 를 지운다.)
const STR_KEYS = new Set(['prog', 'dir', 'ip', 'type', 'agent', 'lang', 'os', 'name', 'host', 'release', 'arch', 'cpuModel', 'ips', 'cmds', 'cmd', 'mount', 'fs', 'kernel', 'user', 'model', 'dev', 'id', 'version', 'distro', 'driver', 'kind', 'state', 'vendor', 'runtime', 'gc', 'agentV', 'platform', 'entry', 'v8', 'vm', 'impl']);
function strict(v, soft, okStr, depth = 0) {
  if (v == null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') { if (okStr) return v.slice(0, 4000); if (soft) return v.replace(/[<>]/g, '').slice(0, 2000); const n = v.trim() === '' ? NaN : Number(v); return Number.isFinite(n) ? n : null; }
  if (depth > 6 || typeof v !== 'object') return null;
  if (Array.isArray(v)) return v.slice(0, 3000).map((x) => strict(x, soft, okStr, depth + 1));
  const out = {};
  for (const k of Object.keys(v).slice(0, 3000)) { const kk = k.replace(/[<>"'`&]/g, '').slice(0, 200); if (!kk || kk in Object.prototype) continue; out[kk] = strict(v[k], soft, okStr || STR_KEYS.has(k), depth + 1); }
  return out;
}
// 요청 기록에서 숫자여야 하는 값들
const NUM_KEYS = ['rows', 'status', 'count', 'n', 'size', 'bytes', 'port', 'pid', 'line', 'col', 'ms', 'cpu', 'depth', 'calls', 'affected', 'retries', 'elapsed', 'start', 'end', 'el', 'off', 'p', 'sqlTime', 'sqlCount', 'apiTime', 'apiCount', 'mem', 'dbc', 'dbcN', 'fetchN', 'fetch', 'cu', 'mu', 'fe', 'moreSteps'];
function numKeys(o) { if (o && typeof o === 'object') for (const k of NUM_KEYS) if (o[k] != null && typeof o[k] !== 'number') { const n = Number(o[k]); if (typeof o[k] !== 'object' && Number.isFinite(n)) o[k] = n; else delete o[k]; } return o; }

// 설정값 하나를 남겨도 되는 모양으로: 비밀을 뜻하는 이름이면 값 전체를, 주소 속의 계정이나 "password=…" 는 그 부분만 가린다
const ENV_SECRET = /pass(?!ive|enger|age|es\b)|passwd|pwd|(^|[_.\-])pw$|passphrase|secret|token|credential|authoriz|(^|[_.\-])auth$|(api|access|private|encrypt\w*|sign\w*|master|account|storage|license|_|-|\.)key$|^key$|jwt|cookie|session_?id|dsn$|salt$|webhook|access_?key|private_?key/i;
// 글 속에 띄어 쓴 비밀: "app --db-password abc" (JAVA_TOOL_OPTIONS · 실행 명령을 담은 환경 변수 등)
const SPACED = /(^|[\s"'=])(--?(?:[\w.\-]*(?:pass(?!ive|enger|age|es\b)|pwd|secret|token|credential|(?:api|access|private)[-_]?key)[\w.\-]*|(?:[\w.\-]*[_.\-])?(?:pw|auth|key))\s+)(?!--|-\w(?:\s|$))("[^"]*"|'[^']*'|\S+)/gi;
function envSafe(k, v) {
  if (v === '' || v === '***') return v;
  if (/^(old)?pwd$/i.test(k) && /^(\/|[A-Za-z]:[\\/])/.test(v)) return v; // 지금 폴더
  if (ENV_SECRET.test(k) || (/^[A-Za-z0-9+=_-]{20,}$/.test(v) && /\d.*\d.*\d/.test(v) && /[A-Za-z].*[A-Za-z]/.test(v) && !/sha|commit|revision|digest|hash|version|build|image|host|name|region|zone|node|pod|_id$|\.id$/i.test(k))) return '***'; // 이름으로는 모르지만 무작위 키처럼 생긴 값 (글자와 숫자가 섞인 20자 넘는 한 덩어리). 커밋 번호처럼 남겨도 되는 것은 이름으로 가려낸다
  return String(v).replace(/([a-z][\w+.\-]*:\/\/)([^/@\s"']*)@/gi, '$1***@').replace(/\b([\w.\-]*(?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key|accountkey|sharedaccesskey)[\w.\-]*\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;&,"']+)/gi, '$1***').replace(SPACED, '$1$2***').replace(/eyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, '***');
}
// 실행 명령의 인자 목록: --password=abc 는 값만, --password abc 처럼 띄어 쓴 것은 다음 칸을 가린다. 주소나 띄어쓰기가 든 글은 = 앞에도 비밀이 있을 수 있어 통째로 본다
function argsSafe(list) {
  let hide = false;
  return list.map((a) => {
    const mine = hide && !/^(--|-\w?$)/.test(a);
    hide = !mine && /^--?[\w.\-]+$/.test(a) && ENV_SECRET.test(a);
    if (mine) return '***';
    const m = /^((?:(?!:\/\/)[^\s=])+)=/.exec(a); // 이름=값
    if (m) return m[0] + envSafe(m[1], a.slice(m[0].length));
    const s = envSafe('', a), i = s.indexOf('=');
    return i > 0 && ENV_SECRET.test(s.slice(0, i)) ? s.slice(0, i + 1) + '***' : s;
  });
}
// 환경 변수 · 설정값의 비밀은 에이전트가 가려서 보내지만, 옛 에이전트나 빠뜨린 것이 있어도 남지 않게 저장할 때와 보여 줄 때 한 번 더 가린다
const hideEnv = (kind, r) => {
  if (kind !== 'env' || !r || typeof r !== 'object') return r;
  const pairs = (l) => (Array.isArray(l) ? l : []).slice(0, 1500).filter(Array.isArray).map(([k, v]) => [String(k).slice(0, 200), hide(envSafe(String(k), String(v == null ? '' : v).slice(0, 2000)))]);
  return { env: pairs(r.env), props: pairs(r.props), args: argsSafe((Array.isArray(r.args) ? r.args : []).slice(0, 200).map((a) => String(a).slice(0, 1000))).map(hide), libs: (Array.isArray(r.libs) ? r.libs : []).slice(0, 3000).filter(Array.isArray).map((l) => [String(l[0]).slice(0, 200), String(l[1] == null ? '' : l[1]).slice(0, 60), Number(l[2]) || 0]) };
};
const oneLine = (v, max) => String(v == null ? '' : v).replace(/[\r\n]/g, '').trim().slice(0, max);

function mailAddrs(v) { return String(v || '').split(/[,;\s]+/).filter((a) => /^[^@\s<>]+@[^@\s<>]+$/.test(a)); }

const cleanOrigins = (list) => [...new Set((Array.isArray(list) ? list : []).map((s) => String(s).trim().toLowerCase().replace(/\/+$/, '')).filter((s) => /^(https?:\/\/)?(\*\.)?[a-z0-9.-]{1,100}(:\d{1,5})?$/.test(s)))].slice(0, 30);
const cleanSteps = (list) => (Array.isArray(list) ? list : []).map((s) => ({ k: ['page', 'custom', 'click'].includes(s && s.k) ? s.k : 'page', v: String((s && s.v) || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120) })).filter((s) => s.v).slice(0, 8);

// 에이전트가 보낸 요청 기록 한 건을 믿을 수 있는 모양으로 다듬는다. 고칠 수 없으면 null.
const dec = (s) => { try { return decodeURIComponent(s); } catch { return ''; } }; // 잘못된 % 표기가 와도 예외를 내지 않는다
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const req = require('../../agent/node/reqinfo.js');
// 요청 정보(주소 · 헤더 · 응답 코드): 아는 칸만 받고, 에이전트가 가린 것을 한 번 더 가린다 (옛 에이전트나 직접 만든 연동이 그대로 보냈을 수 있다)
const ANYH = new Set([...req.KEEP, ...req.HIDE]);
function cleanHttp(h) {
  if (!h || typeof h !== 'object' || Array.isArray(h)) return undefined;
  const o = { m: String(h.m || '').slice(0, 16), url: req.maskUrl(typeof h.url === 'string' ? h.url : '') };
  if (!o.url) return undefined;
  const st = Math.round(num(h.st));
  if (st >= 100 && st <= 999) o.st = st;
  if (typeof h.rt === 'string') o.rt = h.rt.slice(0, 120);
  if (h.rl != null && num(h.rl, -1) >= 0) o.rl = num(h.rl);
  if (typeof h.to === 'string') o.to = req.maskUrl(h.to);
  if (typeof h.route === 'string') o.route = h.route.slice(0, 300);
  if (h.cut === true) o.cut = true;
  if (typeof h.body === 'string' && h.body) {
    let b = h.body.slice(0, 4100);
    if (/^[[{]/.test(b)) { try { b = JSON.stringify(req.maskValue(JSON.parse(b))); } catch { b = req.maskText(b); } } else b = /^\(/.test(b) ? b : req.maskQuery(b);
    o.body = b;
  }
  if (h.h && typeof h.h === 'object' && !Array.isArray(h.h)) {
    o.h = {};
    for (const k of Object.keys(h.h).slice(0, 60)) {
      const n = k.toLowerCase(), v = h.h[k];
      if (!ANYH.has(n) || (typeof v !== 'string' && typeof v !== 'number')) continue;
      o.h[n] = req.HIDE.includes(n) ? req.MASK : (n === 'referer' || n === 'origin' ? req.maskUrl(v) : req.maskText(v)).slice(0, 500);
    }
  }
  return o;
}
// 떠 둔 스택 (액티브 스택): [{ off: 요청 시작부터 몇 ms, st: 스레드 상태, w: 기다리는 잠금, s: 스택 글 }]
function cleanStack(v) {
  if (!v || typeof v !== 'object' || typeof v.s !== 'string') return null;
  const o = { off: Math.max(0, num(v.off)), s: v.s.slice(0, 12000) };
  if (typeof v.st === 'string') o.st = v.st.slice(0, 30);
  if (typeof v.w === 'string') o.w = v.w.slice(0, 300);
  return o;
}
// 처리 중인 요청 한 건
function cleanActive(a) {
  const o = { id: String(a.id == null ? '' : a.id).slice(0, 64), service: String(a.service == null ? '' : a.service).slice(0, 300), elapsed: Math.max(0, num(a.elapsed)), step: hideSame(String(a.step == null ? '' : a.step).slice(0, 2100)) };
  for (const k of ['start', 'sqlCount', 'apiCount']) if (a[k] != null) o[k] = Math.max(0, num(a[k]));
  for (const [k, max] of [['on', 200], ['ip', 64], ['fwd', 500], ['trace', 32], ['th', 120]]) if (typeof a[k] === 'string' && a[k]) o[k] = a[k].slice(0, max);
  const stk = cleanStack(a.stk);
  if (stk) o.stk = stk;
  return o;
}
function cleanTx(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const id = typeof x.id === 'string' ? x.id.slice(0, 64) : typeof x.id === 'number' ? String(x.id) : '';
  if (!id) return null;
  const end = num(x.end, Date.now());
  const elapsed = Math.min(86400000, Math.max(0, num(x.elapsed))); // 하루를 넘는 값은 잘못된 값으로 본다
  const steps = (Array.isArray(x.steps) ? x.steps : []).filter((st) => st && typeof st === 'object' && !Array.isArray(st)).slice(0, 500).map((st) => ({
    ...st, t: String(st.t || 'method').slice(0, 20), name: hideSame(String(st.name == null ? '' : st.name).slice(0, 20000)), target: st.target == null ? undefined : hideSame(String(st.target).slice(0, 200)),
    off: Math.max(0, num(st.off)), el: Math.max(0, num(st.el)), err: st.err == null || st.err === false ? null : hide(String(st.err).slice(0, 2000)),
  }));
  steps.forEach((st, i) => {
    numKeys(st);
    const sql = typeof st.raw === 'string' ? st.raw : st.name;
    for (const k of ['raw', 'stack']) if (typeof st[k] === 'string') st[k] = hide(st[k]);
    if (st.preview) st.preview = hideRows(st.preview);
    if (st.p !== undefined && !(Number.isInteger(st.p) && st.p >= 0 && st.p < i)) delete st.p; // 이 구간을 부른 함수의 번호: 반드시 앞에 있다 (서로를 가리켜 화면이 끝없이 돌지 않게)
    if (st.kind !== undefined && !['redis', 'mongodb', 'rabbitmq', 'kafka'].includes(st.kind)) delete st.kind;
    if (st.src !== undefined) st.src = String(st.src).slice(0, 300);
    if (st.params !== undefined) st.params = Array.isArray(st.params) ? st.params.slice(0, 50).map((v) => (v == null || typeof v === 'number' || typeof v === 'boolean' ? v : String(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 400))) : undefined;
    if (st.params) st.params = hideParams(sql, st.params).map((v) => (typeof v === 'string' ? hide(v) : v));
  });
  const stk = (Array.isArray(x.stk) ? x.stk : []).slice(0, 20).map(cleanStack).filter(Boolean);
  for (const k of ['ip', 'fwd', 'from', 'parent']) if (x[k] != null) x[k] = typeof x[k] === 'string' ? x[k].slice(0, k === 'fwd' ? 500 : 64) : undefined;
  const http = cleanHttp(x.http);
  return { ...numKeys({ ...x }), http, stk: stk.length ? stk : undefined, th: typeof x.th === 'string' ? x.th.slice(0, 120) : undefined, inst: undefined, id, service: hideSame(String(x.service == null ? '(이름 없음)' : x.service).slice(0, 300)), start: num(x.start, end - elapsed), end, elapsed,
    error: x.error == null || x.error === false ? null : hide(String(x.error).slice(0, 2000)), sqlTime: Math.max(0, num(x.sqlTime)), sqlCount: Math.max(0, num(x.sqlCount)), apiTime: Math.max(0, num(x.apiTime)), steps };
}

// 서버 지표 한 건을 화면이 기대하는 모양으로 채운다 (빠진 값이 있어도 화면이 멈추지 않게)
function shapeServer(msg) {
  const o = (x) => x && typeof x === 'object' && !Array.isArray(x);
  for (const k of ['memTotal', 'memUsed', 'netRx', 'netTx']) msg[k] = Math.round(Math.max(0, num(msg[k])));
  msg.cpu = Math.round(Math.max(0, num(msg.cpu)) * 100) / 100; // 1초마다 오므로 필요 없는 소수점은 버린다
  msg.cores = (Array.isArray(msg.cores) ? msg.cores : []).slice(0, 512).map((c) => Math.min(100, Math.max(0, num(c))));
  msg.disks = (Array.isArray(msg.disks) ? msg.disks : []).filter(o).slice(0, 64).map(({ avail, ...d }) => ({ ...d, name: String(d.name == null ? d.mount || '' : d.name).slice(0, 200), total: Math.max(0, num(d.total)), used: Math.max(0, num(d.used)), ...(Number.isFinite(avail) && avail >= 0 && num(d.used) + avail <= num(d.total) * 1.01 ? { avail } : {}), ...(d.fs == null ? {} : { fs: String(d.fs).slice(0, 20) }) }));
  msg.gpu = Array.isArray(msg.gpu) ? msg.gpu.filter(o).slice(0, 32).map((g) => ({ ...g, name: String(g.name == null ? 'GPU' : g.name).slice(0, 120), util: Math.min(100, Math.max(0, num(g.util))), memUsed: Math.max(0, num(g.memUsed)), memTotal: Math.max(0, num(g.memTotal)) })) : undefined;
  // CPU 를 무엇에 썼나 [프로그램, 운영체제, 디스크 대기, 뺏긴 시간, 한도에 걸려 멈춘 시간] · 메모리의 캐시와 스왑 · 랜카드별 통신량
  msg.cpuX = Array.isArray(msg.cpuX) ? msg.cpuX.slice(0, 5).map((v) => Math.min(100, Math.max(0, num(v)))) : undefined;
  if (o(msg.memX)) { const x = {}; for (const k of ['cache', 'sw', 'swT', 'in', 'out', 'flt']) if (msg.memX[k] != null) x[k] = Math.max(0, num(msg.memX[k])); msg.memX = x; } else msg.memX = undefined;
  msg.nics = Array.isArray(msg.nics) ? msg.nics.filter(o).slice(0, 12).map((x) => { const n = { name: String(x.name == null ? '' : x.name).slice(0, 60) }; for (const k of ['rx', 'tx', 'rp', 'tp', 'err', 'drop', 'mbps']) if (x[k] != null) n[k] = Math.max(0, num(x[k])); return n; }) : undefined;
  msg.info = o(msg.info) ? msg.info : undefined;
  if (msg.load != null && !Array.isArray(msg.load)) msg.load = null;
  msg.os = msg.os == null ? undefined : String(msg.os).slice(0, 40);
  // 디스크 I/O 는 숫자만 받는다 (디스크별 값은 8개까지)
  if (msg.io && typeof msg.io === 'object') { const f = (o) => ({ read: Math.max(0, num(o.read)), write: Math.max(0, num(o.write)), iops: Math.max(0, num(o.iops)), ...(o.rops != null ? { rops: Math.max(0, num(o.rops)) } : {}), util: Math.min(100, Math.max(0, num(o.util))), ...(o.await != null ? { await: Math.max(0, num(o.await)) } : {}) }); msg.io = { ...f(msg.io), devs: (Array.isArray(msg.io.devs) ? msg.io.devs : []).filter((d) => d && typeof d === 'object').slice(0, 8).map((d) => ({ name: String(d.name == null ? '' : d.name).slice(0, 40), ...f(d) })) }; } else if (msg.io != null) msg.io = null;
  return msg;
}
// 프로세스 목록 한 건
function shapeProcs(msg) {
  const o = (x) => x && typeof x === 'object' && !Array.isArray(x);
  msg.list = (Array.isArray(msg.list) ? msg.list : []).filter(o).slice(0, 200).map((p) => { const q = { ...p, ...(typeof p.cmd === 'string' ? { cmd: hideSame(p.cmd) } : {}), name: String(p.name == null ? '' : p.name).slice(0, 200), count: Math.max(0, num(p.count, 1)), cpu: Math.max(0, num(p.cpu)), mem: Math.max(0, num(p.mem)) }; for (const k of Object.keys(q)) if (q[k] === null) q[k] = 0; return q; });
  if (msg.names != null && !o(msg.names)) msg.names = undefined;
  if (msg.cmds != null) msg.cmds = Array.isArray(msg.cmds) ? msg.cmds.filter((c) => typeof c === 'string').slice(0, 500).map(hideSame) : undefined;
  if (msg.ports != null && !Array.isArray(msg.ports)) msg.ports = undefined;
  // 맺어져 있는 연결: { dir: 'in' | 'out', ip, port, n }
  msg.conns = Array.isArray(msg.conns)
    ? msg.conns.filter((c) => o(c) && (c.dir === 'in' || c.dir === 'out') && typeof c.ip === 'string' && /^[0-9a-fA-F:.]{2,45}$/.test(c.ip)).slice(0, 200)
      .map((c) => ({ dir: c.dir, ip: c.ip, port: Math.min(65535, Math.max(0, Math.round(num(c.port)))), prog: typeof c.prog === 'string' && c.prog ? c.prog.slice(0, 80) : undefined, n: Math.max(1, Math.round(num(c.n, 1))) }))
    : undefined;
  if (o(msg.states)) { const s = {}; for (const k of ['est', 'syn', 'fin', 'tw', 'cw', 'listen']) if (msg.states[k] != null) s[k] = Math.max(0, Math.round(num(msg.states[k]))); msg.states = s; } else msg.states = undefined;
  return msg;
}

// 지나간 1초에는 그래프와 "얼마나 이어졌나"에 쓰는 값만 남긴다 (1초마다 쌓이므로 메모리와 화면을 열 때 받는 양을 줄인다)
function slimSample(m) {
  for (const k of ['info', 'cores', 'cpuCount', 'os', 'uptime', 'load', 'procCount', 'nics']) delete m[k];
  if (m.io) delete m.io.devs;
}

module.exports = { envSafe, argsSafe, hideEnv, slimSample, viaProxy, isLocal, fromWebPage, trustedLocal, badName, STR_KEYS, strict, NUM_KEYS, numKeys, oneLine, mailAddrs, cleanOrigins, cleanSteps, dec, num, cleanTx, cleanActive, shapeServer, shapeProcs };
