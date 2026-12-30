// 밖에서 온 값을 믿을 수 있는 모양으로 다듬는 함수들. 상태가 없어서 따로 떼어 시험할 수 있다.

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
const STR_KEYS = new Set(['dir', 'ip', 'type', 'agent', 'lang', 'os', 'name', 'host', 'release', 'arch', 'cpuModel', 'ips', 'cmds', 'cmd', 'mount', 'fs', 'kernel', 'user', 'model', 'dev', 'id', 'version', 'distro', 'driver', 'kind', 'state', 'vendor', 'runtime', 'gc']);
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
const NUM_KEYS = ['rows', 'status', 'count', 'n', 'size', 'bytes', 'port', 'pid', 'line', 'col', 'ms', 'cpu', 'depth', 'calls', 'affected', 'retries', 'elapsed', 'start', 'end', 'el', 'off', 'p', 'sqlTime', 'sqlCount', 'apiTime'];
function numKeys(o) { if (o && typeof o === 'object') for (const k of NUM_KEYS) if (o[k] != null && typeof o[k] !== 'number') { const n = Number(o[k]); if (typeof o[k] !== 'object' && Number.isFinite(n)) o[k] = n; else delete o[k]; } return o; }

const oneLine = (v, max) => String(v == null ? '' : v).replace(/[\r\n]/g, '').trim().slice(0, max);

function mailAddrs(v) { return String(v || '').split(/[,;\s]+/).filter((a) => /^[^@\s<>]+@[^@\s<>]+$/.test(a)); }

const cleanOrigins = (list) => [...new Set((Array.isArray(list) ? list : []).map((s) => String(s).trim().toLowerCase().replace(/\/+$/, '')).filter((s) => /^(https?:\/\/)?(\*\.)?[a-z0-9.-]{1,100}(:\d{1,5})?$/.test(s)))].slice(0, 30);
const cleanSteps = (list) => (Array.isArray(list) ? list : []).map((s) => ({ k: ['page', 'custom', 'click'].includes(s && s.k) ? s.k : 'page', v: String((s && s.v) || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120) })).filter((s) => s.v).slice(0, 8);

// 에이전트가 보낸 요청 기록 한 건을 믿을 수 있는 모양으로 다듬는다. 고칠 수 없으면 null.
const dec = (s) => { try { return decodeURIComponent(s); } catch { return ''; } }; // 잘못된 % 표기가 와도 예외를 내지 않는다
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
function cleanTx(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const id = typeof x.id === 'string' ? x.id.slice(0, 64) : typeof x.id === 'number' ? String(x.id) : '';
  if (!id) return null;
  const end = num(x.end, Date.now());
  const elapsed = Math.min(86400000, Math.max(0, num(x.elapsed))); // 하루를 넘는 값은 잘못된 값으로 본다
  const steps = (Array.isArray(x.steps) ? x.steps : []).filter((st) => st && typeof st === 'object' && !Array.isArray(st)).slice(0, 500).map((st) => ({
    ...st, t: String(st.t || 'method').slice(0, 20), name: String(st.name == null ? '' : st.name).slice(0, 20000), target: st.target == null ? undefined : String(st.target).slice(0, 200),
    off: Math.max(0, num(st.off)), el: Math.max(0, num(st.el)), err: st.err == null || st.err === false ? null : String(st.err).slice(0, 2000),
  }));
  steps.forEach((st, i) => {
    numKeys(st);
    if (st.p !== undefined && !(Number.isInteger(st.p) && st.p >= 0 && st.p < i)) delete st.p; // 이 구간을 부른 함수의 번호: 반드시 앞에 있다 (서로를 가리켜 화면이 끝없이 돌지 않게)
    if (st.src !== undefined) st.src = String(st.src).slice(0, 300);
  });
  for (const k of ['ip', 'fwd', 'from', 'parent']) if (x[k] != null) x[k] = typeof x[k] === 'string' ? x[k].slice(0, k === 'fwd' ? 500 : 64) : undefined;
  return { ...numKeys({ ...x }), id, service: String(x.service == null ? '(이름 없음)' : x.service).slice(0, 300), start: num(x.start, end - elapsed), end, elapsed,
    error: x.error == null || x.error === false ? null : String(x.error).slice(0, 2000), sqlTime: Math.max(0, num(x.sqlTime)), sqlCount: Math.max(0, num(x.sqlCount)), apiTime: Math.max(0, num(x.apiTime)), steps };
}

// 서버 지표 한 건을 화면이 기대하는 모양으로 채운다 (빠진 값이 있어도 화면이 멈추지 않게)
function shapeServer(msg) {
  const o = (x) => x && typeof x === 'object' && !Array.isArray(x);
  for (const k of ['cpu', 'memTotal', 'memUsed', 'netRx', 'netTx']) msg[k] = Math.max(0, num(msg[k]));
  msg.cores = (Array.isArray(msg.cores) ? msg.cores : []).slice(0, 512).map((c) => Math.min(100, Math.max(0, num(c))));
  msg.disks = (Array.isArray(msg.disks) ? msg.disks : []).filter(o).slice(0, 64).map((d) => ({ ...d, name: String(d.name == null ? d.mount || '' : d.name).slice(0, 200), total: Math.max(0, num(d.total)), used: Math.max(0, num(d.used)) }));
  msg.gpu = Array.isArray(msg.gpu) ? msg.gpu.filter(o).slice(0, 32).map((g) => ({ ...g, name: String(g.name == null ? 'GPU' : g.name).slice(0, 120), util: Math.min(100, Math.max(0, num(g.util))), memUsed: Math.max(0, num(g.memUsed)), memTotal: Math.max(0, num(g.memTotal)) })) : undefined;
  msg.info = o(msg.info) ? msg.info : undefined;
  if (msg.load != null && !Array.isArray(msg.load)) msg.load = null;
  msg.os = msg.os == null ? undefined : String(msg.os).slice(0, 40);
  // 디스크 I/O 는 숫자만 받는다 (디스크별 값은 8개까지)
  if (msg.io && typeof msg.io === 'object') { const f = (o) => ({ read: Math.max(0, num(o.read)), write: Math.max(0, num(o.write)), iops: Math.max(0, num(o.iops)), util: Math.min(100, Math.max(0, num(o.util))), ...(o.await != null ? { await: Math.max(0, num(o.await)) } : {}) }); msg.io = { ...f(msg.io), devs: (Array.isArray(msg.io.devs) ? msg.io.devs : []).filter((d) => d && typeof d === 'object').slice(0, 8).map((d) => ({ name: String(d.name == null ? '' : d.name).slice(0, 40), ...f(d) })) }; } else if (msg.io != null) msg.io = null;
  return msg;
}
// 프로세스 목록 한 건
function shapeProcs(msg) {
  const o = (x) => x && typeof x === 'object' && !Array.isArray(x);
  msg.list = (Array.isArray(msg.list) ? msg.list : []).filter(o).slice(0, 200).map((p) => { const q = { ...p, name: String(p.name == null ? '' : p.name).slice(0, 200), count: Math.max(0, num(p.count, 1)), cpu: Math.max(0, num(p.cpu)), mem: Math.max(0, num(p.mem)) }; for (const k of Object.keys(q)) if (q[k] === null) q[k] = 0; return q; });
  if (msg.names != null && !o(msg.names)) msg.names = undefined;
  if (msg.cmds != null) msg.cmds = Array.isArray(msg.cmds) ? msg.cmds.filter((c) => typeof c === 'string').slice(0, 500) : undefined;
  if (msg.ports != null && !Array.isArray(msg.ports)) msg.ports = undefined;
  // 맺어져 있는 연결: { dir: 'in' | 'out', ip, port, n }
  msg.conns = Array.isArray(msg.conns)
    ? msg.conns.filter((c) => o(c) && (c.dir === 'in' || c.dir === 'out') && typeof c.ip === 'string' && /^[0-9a-fA-F:.]{2,45}$/.test(c.ip)).slice(0, 200)
      .map((c) => ({ dir: c.dir, ip: c.ip, port: Math.min(65535, Math.max(0, Math.round(num(c.port)))), n: Math.max(1, Math.round(num(c.n, 1))) }))
    : undefined;
  return msg;
}

module.exports = { viaProxy, isLocal, fromWebPage, trustedLocal, badName, STR_KEYS, strict, NUM_KEYS, numKeys, oneLine, mailAddrs, cleanOrigins, cleanSteps, dec, num, cleanTx, shapeServer, shapeProcs };
