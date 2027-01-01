// 통계: 요청이 끝날 때마다 기능 · 외부 호출 · 부른 쪽 · 접속 IP 별로 1분씩 모아 둔다.
// 요청 상세는 일부만 남기므로(표본), 합계와 추이는 여기서 따로 더한 값으로 보여 준다. 표본과 무관하게 정확하다.
//   svc     기능(서비스)별          api     외부 호출별 (주소 모양 + 상대)
//   fn      함수(메소드)별, 직접 쓴 시간까지 (5분씩)   use  SQL · 외부 호출 · 함수를 어느 기능이 불렀나 (5분씩)
//   caller  이 애플리케이션을 부른 쪽별   ip      접속 IP 별 (5분씩)
const { callerOf } = require('./caller');
const crypto = require('node:crypto');
const net = require('node:net');

const MIN = 60000;
const OTHER = '(그 밖)'; // 종류가 너무 많을 때 나머지를 한 줄로 모으는 이름
const DIM = {
  svc: { table: 'svc_stats', keys: ['service'], step: MIN, max: 500 },
  sql: { table: 'sql_stats', keys: ['sql'], step: MIN },
  api: { table: 'api_stats', keys: ['api', 'target'], step: MIN, max: 300 },
  fn: { table: 'fn_stats', keys: ['fn', 'src'], step: 5 * MIN, max: 500 },
  use: { table: 'use_stats', keys: ['kind', 'k', 'service'], step: 5 * MIN, max: 2000 },
  caller: { table: 'caller_stats', keys: ['kind', 'caller', 'service'], step: MIN, max: 300 },
  ip: { table: 'ip_stats', keys: ['ip'], step: 5 * MIN, max: 300 },
  // 이름 하나로 모으는 것들은 표 하나(dim_stats)를 함께 쓴다
  inst: { table: 'dim_stats', keys: ['kind', 'val'], step: MIN, max: 100 },     // 처리한 서버(프로세스)
  prog: { table: 'dim_stats', keys: ['kind', 'val'], step: 5 * MIN, max: 100 }, // 부른 프로그램 (브라우저 · 앱 · 도구)
  dom: { table: 'dim_stats', keys: ['kind', 'val'], step: 5 * MIN, max: 100 },  // 요청에 적힌 도메인
  ref: { table: 'dim_stats', keys: ['kind', 'val'], step: 5 * MIN, max: 100 },  // 불러온 화면(Referer)
};
const ONE = ['inst', 'prog', 'dom', 'ref'];
// 불러온 화면: 값이 들 수 있는 물음표 뒤는 버린다
const refOf = (v) => { try { const u = new URL(String(v)); return /^https?:$/.test(u.protocol) ? (u.host + shapeApi(u.pathname)).slice(0, 200) : ''; } catch { return ''; } };

const hash = (keys) => crypto.createHash('sha1').update(JSON.stringify(keys)).digest('hex').slice(0, 12);

// GET /v1/payments/8123?x=1 → GET /v1/payments/:id  (값만 다른 같은 호출을 하나로 묶고, 주소에 든 값은 남기지 않는다)
function shapeApi(name) {
  if (/^(Redis|MongoDB|RabbitMQ|Kafka) /.test(name)) return String(name).slice(0, 300); // 에이전트가 이미 값을 ? 로 가린 이름이다. 주소처럼 ? 에서 자르면 안 된다
  const s = String(name || '').split(/[?#]/)[0];
  return s.split('/').map((seg) => (/^\d+$/.test(seg) || /^[0-9a-f-]{24,}$/i.test(seg) ? ':id' : seg)).join('/').slice(0, 300) || '(이름 없음)';
}

// 주소 하나를 다듬는다: "[::1]:8080" · "10.0.0.1:52011" · "::ffff:10.0.0.1" → 주소만
function cleanIp(v) {
  let s = String(v || '').trim().replace(/^"|"$/g, '');
  const m = /^\[([^\]]+)\](?::\d+)?$/.exec(s);
  if (m) s = m[1];
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) s = s.slice(0, s.indexOf(':'));
  s = s.replace(/%.*$/, '').replace(/^::ffff:(?=\d+\.)/i, '');
  return net.isIP(s) ? s.toLowerCase() : '';
}

module.exports = function createStats({ storage, txById, txOfSpan, geo }) {
  const db = storage.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS svc_stats (name TEXT, minute REAL, service TEXT, n REAL, total REAL, mx REAL, err REAL, sql_t REAL, api_t REAL, PRIMARY KEY (name, minute, service));
    CREATE TABLE IF NOT EXISTS api_stats (name TEXT, minute REAL, api TEXT, target TEXT, n REAL, total REAL, mx REAL, err REAL, PRIMARY KEY (name, minute, api, target));
    CREATE TABLE IF NOT EXISTS fn_stats (name TEXT, minute REAL, fn TEXT, src TEXT, n REAL, total REAL, mx REAL, err REAL, own REAL, txs REAL, PRIMARY KEY (name, minute, fn, src));
    CREATE TABLE IF NOT EXISTS use_stats (name TEXT, minute REAL, kind TEXT, k TEXT, service TEXT, n REAL, total REAL, mx REAL, err REAL, PRIMARY KEY (name, minute, kind, k, service));
    CREATE TABLE IF NOT EXISTS caller_stats (name TEXT, minute REAL, kind TEXT, caller TEXT, service TEXT, n REAL, total REAL, mx REAL, err REAL, PRIMARY KEY (name, minute, kind, caller, service));
    CREATE TABLE IF NOT EXISTS ip_stats (name TEXT, minute REAL, ip TEXT, cc TEXT, n REAL, total REAL, mx REAL, err REAL, PRIMARY KEY (name, minute, ip));
    CREATE TABLE IF NOT EXISTS peers (name TEXT, target TEXT, app TEXT, t REAL, PRIMARY KEY (name, target, app));
    CREATE TABLE IF NOT EXISTS dim_stats (name TEXT, minute REAL, kind TEXT, val TEXT, n REAL, total REAL, mx REAL, err REAL, PRIMARY KEY (name, minute, kind, val));
  `);
  for (const col of ['sqln', 'apin', 'sq', 'fetchn', 'cpu']) { try { db.exec(`ALTER TABLE svc_stats ADD COLUMN ${col} REAL`); } catch { /* 이미 있다 */ } } // SQL · 외부 호출 횟수, 걸린 시간의 제곱 합(표준편차), 읽은 행, CPU
  const sum = 'n = n + excluded.n, total = total + excluded.total, mx = max(mx, excluded.mx), err = err + excluded.err';
  const INS = {
    svc: db.prepare(`INSERT INTO svc_stats (name, minute, service, n, total, mx, err, sql_t, api_t, sqln, apin, sq, fetchn, cpu) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ${sum}, ${['sql_t', 'api_t', 'sqln', 'apin', 'sq', 'fetchn', 'cpu'].map((c) => `${c} = COALESCE(${c}, 0) + excluded.${c}`).join(', ')}`),
    api: db.prepare(`INSERT INTO api_stats VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ${sum}`),
    fn: db.prepare(`INSERT INTO fn_stats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ${sum}, own = own + excluded.own, txs = txs + excluded.txs`),
    use: db.prepare(`INSERT INTO use_stats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ${sum}`),
    caller: db.prepare(`INSERT INTO caller_stats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ${sum}`),
    one: db.prepare(`INSERT INTO dim_stats VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ${sum}`),
    ip: db.prepare(`INSERT INTO ip_stats (name, minute, ip, n, total, mx, err, cc) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ${sum}`),
  };

  // ---------- 접속 IP ----------
  // 공인 IP 는 누구인지 알아볼 수 있는 정보라, 처음에는 끝자리를 가린 채로만 저장한다. 관리자가 화면에서 바꿀 수 있다.
  //   mask 끝자리를 가림 (기본)   full 그대로 저장   off 모으지 않음
  // 회사 안에서만 쓰는 사설 IP(10.x · 192.168.x 등)는 가리지 않는다.
  let ipMode = ['mask', 'full', 'off'].includes(storage.getSetting('ipMode')) ? storage.getSetting('ipMode') : 'mask';
  // IPv6 는 '::' 로 줄여 쓴 주소가 있어 여덟 칸으로 편 뒤에 앞의 세 칸만 남긴다 (그대로 자르면 2001::1234 처럼 짧은 주소가 다 보인다)
  function maskIp(ip) {
    if (net.isIPv4(ip)) return ip.replace(/\d+$/, '*');
    const [a, b] = ip.split('::'), head = a ? a.split(':') : [], tail = b ? b.split(':') : [];
    const all = b === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
    return all.slice(0, 3).join(':') + ':*';
  }
  // 프록시 · 로드밸런서를 거친 요청이면 X-Forwarded-For 에서 진짜 주소를 찾는다.
  // 이 머리글은 누구나 지어낼 수 있으므로, 바로 앞 상대가 안쪽 주소(우리 프록시)일 때만 믿고, 오른쪽(우리 프록시가 적은 쪽)부터 본다.
  function pickIp(peer, fwd) {
    const p = cleanIp(peer);
    if (!fwd || (p && !geo.isPrivate(p))) return p;
    const list = String(fwd).split(',').slice(-20).map(cleanIp).filter(Boolean);
    for (let i = list.length - 1; i >= 0; i--) if (!geo.isPrivate(list[i])) return list[i];
    return list[0] || p;
  }
  const ccCache = new Map();
  function countryOf(ip) {
    if (ccCache.has(ip)) return ccCache.get(ip);
    const g = geo.lookup(ip);
    const cc = (g && g.cc) || '';
    if (!cc) return ''; // 지역 데이터를 아직 받지 않았을 수 있으므로 "모름"은 기억하지 않는다
    if (ccCache.size > 20000) ccCache.clear();
    ccCache.set(ip, cc);
    return cc;
  }

  // ---------- 더하기 ----------
  let agg = new Map();
  const seen = new Map(); // "종류|앱|분" → 본 것들. 종류가 한없이 늘지 않게 한다 (예: 주소마다 다른 외부 호출, 수많은 접속 IP)
  function add(dim, name, t, keys, el, err, extra) {
    const D = DIM[dim];
    const minute = Math.floor(t / D.step) * D.step;
    const sk = `${dim}|${name}|${minute}`;
    let set = seen.get(sk);
    if (!set) seen.set(sk, (set = new Set()));
    let id = keys.join('\u0001');
    if (!set.has(id)) {
      if (set.size >= D.max) { keys = D.table === 'dim_stats' ? [keys[0], OTHER] : dim === 'caller' ? [keys[0], keys[1], OTHER] : keys.map((_, i) => (i ? '' : OTHER)); id = keys.join('\u0001'); }
      set.add(id);
    }
    const k = `${sk}|${id}`;
    let a = agg.get(k);
    if (!a) agg.set(k, (a = { dim, name, minute, keys, n: 0, total: 0, mx: 0, err: 0, x: null }));
    a.n++; a.total += el; if (el > a.mx) a.mx = el; if (err) a.err++;
    if (dim === 'svc') { a.x = a.x || extra.map(() => 0); extra.forEach((v, i) => { a.x[i] += v; }); } else if (extra !== undefined) a.x = extra;
  }

  // ---------- 함수별 · 누가 부르나 ----------
  // 요청 하나에 구간이 수십 개라 글자를 이어 열쇠를 만들지 않고, 앱 · 5분마다 만든 상자 안에서 이름 → 자리 → 부른 기능 순으로 바로 찾아 더한다.
  const boxes = new Map(); // 앱 → 5분 → 상자. 그 5분 동안 그대로 두고 숫자만 비워 쓴다
  let dirty = [], turn = 0;
  const cell = () => ({ n: 0, total: 0, mx: 0, err: 0 });
  const plus = (c, n, el, err) => { c.n += n; c.total += el; if (el > c.mx * n) c.mx = el / n; if (err) c.err++; };
  function boxOf(name, t) {
    const minute = Math.floor(t / DIM.fn.step) * DIM.fn.step;
    let m = boxes.get(name); if (!m) boxes.set(name, (m = new Map()));
    let b = m.get(minute); if (!b) m.set(minute, (b = { name, minute, fn: new Map(), sql: new Map(), api: new Map(), fns: 0, uses: 0 }));
    return b;
  }
  function count(b, kind, a, src, service, n, el, err, own) {
    let m = b[kind].get(a); if (!m) { if (kind === 'fn' && b.fns >= DIM.fn.max) { a = OTHER; src = ''; m = b.fn.get(a); } if (!m) b[kind].set(a, (m = new Map())); }
    let c = m.get(src);
    if (!c) {
      if (kind === 'fn' && a !== OTHER && ++b.fns > DIM.fn.max) return count(b, kind, OTHER, '', service, n, el, err, own);
      m.set(src, (c = { ...cell(), b, kind, a, src, own: 0, txs: 0, turn: 0, on: false, by: new Map(), k: hash(kind === 'sql' ? [a] : [a, src]) }));
    }
    if (!c.on) { c.on = true; dirty.push(c); }
    if (kind === 'fn') { plus(c, n, el, err); c.own += own; if (c.turn !== turn) { c.turn = turn; c.txs++; } }
    let u = c.by.get(service);
    if (!u) { if (b.uses >= DIM.use.max) service = OTHER; else b.uses++; u = c.by.get(service); if (!u) c.by.set(service, (u = cell())); }
    plus(u, n, el, err);
  }
  function noteSteps(name, x) {
    const steps = x.steps, len = steps.length;
    if (!len) return;
    const b = boxOf(name, x.end), kids = new Float64Array(len);
    turn++;
    for (let i = 0; i < len; i++) { const s = steps[i]; if (s.p >= 0 && s.p < len) kids[s.p] += s.el; }
    for (let i = 0; i < len; i++) {
      const s = steps[i], n = s.n || 1;
      if (s.t === 'method') count(b, 'fn', s.name.length > 200 ? s.name.slice(0, 200) : s.name, s.target ? String(s.target).slice(0, 200) : '', x.service, n, s.el, s.err, Math.max(0, s.el - kids[i]));
      else if (s.t === 'sql') count(b, 'sql', s.name, '', x.service, n, s.el, s.err, 0);
      else if (s.t === 'api') { const api = shapeApi(s.name), to = String(s.target || ''); add('api', name, x.end, [api, to], s.el, !!s.err); count(b, 'api', api, to, x.service, n, s.el, s.err, 0); }
    }
  }
  function flushSteps() {
    const list = dirty; dirty = [];
    for (const c of list) {
      const { name, minute } = c.b;
      c.on = false;
      if (c.kind === 'fn' && c.n) { storage.put(INS.fn, name, minute, c.a, c.src, c.n, c.total, c.mx, c.err, c.own, c.txs); c.n = c.total = c.mx = c.err = c.own = c.txs = 0; c.turn = 0; }
      for (const [service, u] of c.by) if (u.n) { storage.put(INS.use, name, minute, c.kind, c.k, service, u.n, u.total, u.mx, u.err); u.n = u.total = u.mx = u.err = 0; }
    }
    const old = Date.now() - 3 * DIM.fn.step;
    for (const [name, m] of boxes) { if (m.size > 1) for (const t of m.keys()) if (t < old) m.delete(t); if (!m.size) boxes.delete(name); }
  }

  // ---------- 부른 쪽 ----------
  // 부른 쪽의 요청은 불린 쪽보다 늦게 끝난다. 그래서 바로는 누구인지 알 수 없고, 부른 쪽의 기록이 도착하면 그때 이름을 붙인다.
  const WAIT = [1500, 8000, 40000]; // 다시 찾아보는 때. 마지막까지 못 찾으면 "모르는 곳"
  const wait = WAIT.map(() => []);
  const whoIs = (ref) => {
    const own = txById.get(ref.slice(0, 12));
    if (own && own.agent) return own.agent;
    const viaSpan = txOfSpan && txOfSpan(ref); // OpenTelemetry 로 들어온 쪽이 부른 경우
    const x = viaSpan && txById.get(viaSpan);
    return x ? x.agent : null;
  };
  // 어느 주소가 우리가 보는 어느 애플리케이션인지: 부른 쪽의 구간(주소)과 그 요청을 받은 애플리케이션이 이어질 때 배워 둔다
  const peers = new Map(); // "앱|주소" → Map(받은 앱 → 마지막으로 본 때)
  const putPeer = db.prepare('INSERT INTO peers VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET t = excluded.t');
  for (const r of db.prepare('SELECT * FROM peers').all()) { const k = `${r.name}|${r.target}`; (peers.get(k) || peers.set(k, new Map()).get(k)).set(r.app, r.t); }
  function learn(ref, callee, now) {
    const own = txById.get(ref.slice(0, 12)), s = own && own.agent && own.steps && ref.length > 12 && own.steps[parseInt(ref.slice(12), 16)];
    if (!s || s.t !== 'api' || s.kind || !s.target) return; // 메시지 큐는 큐가 상대다
    const k = `${own.agent}|${s.target}`, m = peers.get(k) || peers.set(k, new Map()).get(k);
    if (m.size > 20 || now - (m.get(callee) || 0) < 3600000) return;
    m.set(callee, now); storage.put(putPeer, own.agent, String(s.target), callee, now);
  }
  // 한 주소(게이트웨이 등) 뒤에 여러 애플리케이션이 있으면 하나로 말할 수 없으므로 주소 그대로 둔다
  const peerOf = (name, target) => { const m = peers.get(`${name}|${target}`), cut = Date.now() - 7 * 86400000, l = m ? [...m].filter(([, t]) => t > cut) : []; return l.length === 1 ? l[0][0] : null; };
  const refIn = (x) => (typeof x.parent === 'string' && x.parent ? x.parent : '');
  function settle(w, app) { if (app) learn(w.ref, w.name, Date.now()); add('caller', w.name, w.t, app ? ['app', app, w.service] : ['unknown', '', w.service], w.el, w.err); }
  function tick(now = Date.now()) {
    for (let i = 0; i < WAIT.length; i++) {
      const q = wait[i];
      let n = 0;
      while (n < q.length && now - q[n].at >= WAIT[i]) {
        const w = q[n++];
        const app = whoIs(w.ref);
        if (app || i === WAIT.length - 1) settle(w, app); else wait[i + 1].push(w);
      }
      if (n) q.splice(0, n);
    }
  }

  // 끝난 요청 한 건을 통계에 더한다. 요청 기록(x)에는 다듬은 접속 IP 만 남긴다.
  function note(name, x) {
    const el = x.elapsed, err = !!x.error;
    add('svc', name, x.end, [x.service], el, err, [x.sqlTime, x.apiTime, x.sqlCount || 0, x.steps.reduce((n, s) => n + (s.t === 'api' ? s.n || 1 : 0), 0), el * el, x.fetchN || 0, x.cpu || 0]);
    if (x.inst) add('inst', name, x.end, ['inst', x.inst], el, err);
    const h = x.http && x.http.h;
    if (h) {
      if (h['user-agent']) add('prog', name, x.end, ['prog', callerOf(h['user-agent']).name.replace(/ \d[\d._]*(?= ·|$)/, '').slice(0, 100)], el, err); // 버전까지 나누면 줄이 너무 많아진다
      if (h.host) add('dom', name, x.end, ['dom', String(h.host).toLowerCase().slice(0, 100)], el, err);
      const from = refOf(h.referer);
      if (from) add('ref', name, x.end, ['ref', from], el, err);
    }
    noteSteps(name, x);
    const ref = typeof x.parent === 'string' && x.parent ? x.parent : typeof x.from === 'string' ? x.from : '';
    if (ref) {
      const w = { name, service: x.service, t: x.end, el, err, ref: ref.slice(0, 32), at: Date.now() };
      if (wait[0].length > 100000) settle(w, null); else wait[0].push(w);
    } else add('caller', name, x.end, [x.rum ? 'web' : 'direct', '', x.service], el, err);
    delete x.from;
    if (showIp(x)) add('ip', name, x.end, [x.ip], el, err, x.cc || '');
  }
  // 에이전트가 보낸 접속 주소를 화면에 보일 모양으로 바꾼다 (설정에 따라 끝자리를 가리거나 버린다)
  function showIp(x) {
    const real = ipMode === 'off' ? '' : pickIp(x.ip, x.fwd);
    delete x.fwd; delete x.ip;
    if (!real) return false;
    const priv = geo.isPrivate(real);
    x.ip = priv || ipMode === 'full' ? real : maskIp(real);
    x.cc = (priv ? '' : countryOf(real)) || undefined;
    return true;
  }

  function flush() {
    tick();
    if (!agg.size) return;
    const list = agg;
    agg = new Map();
    for (const a of list.values()) {
      const base = [a.name, a.minute, ...a.keys, a.n, a.total, a.mx, a.err];
      storage.put(INS[a.dim] || INS.one, ...base, ...(a.dim === 'svc' ? a.x : a.dim === 'ip' ? [a.x || ''] : []));
    }
    if (seen.size > 5000) { const old = Date.now() - 20 * MIN; for (const k of seen.keys()) if (Number(k.slice(k.lastIndexOf('|') + 1)) < old) seen.delete(k); }
  }
  storage.beforeFlush.push(flush, flushSteps);
  storage.onExit.push(() => { for (const q of wait) for (const w of q.splice(0)) settle(w, whoIs(w.ref)); });
  storage.onPurge.push(() => { for (const d of ['svc', 'api', 'fn', 'use', 'caller', 'ip', 'inst']) storage.purgeOld(DIM[d].table, ['name'], 'minute', Date.now() - storage.keepMs); });

  // 지운 대상의 것이 뒤늦게 다시 적히지 않게, 아직 쓰지 않은 것도 버린다
  function drop(name) {
    for (const [k, m] of peers) { if (k.startsWith(name + '|')) peers.delete(k); else m.delete(name); }
    db.prepare('DELETE FROM peers WHERE name = ? OR app = ?').run(name, name);
    for (const q of wait) for (let i = q.length - 1; i >= 0; i--) if (q[i].name === name) q.splice(i, 1);
    for (const [k, a] of agg) if (a.name === name) agg.delete(k);
    boxes.delete(name); dirty = dirty.filter((c) => c.b.name !== name);
  }

  // ---------- 읽기 ----------
  const last = (list, of) => [...list.filter((r) => of(r) !== OTHER), ...list.filter((r) => of(r) === OTHER)]; // "(그 밖)"은 여럿을 모은 줄이라 순위에 넣지 않고 맨 뒤에 둔다
  const SUM = 'sum(n) AS count, sum(total) AS total, max(mx) AS max, sum(err) AS errors';
  const lo = (dim, from) => Math.floor(from / DIM[dim].step) * DIM[dim].step;
  const at = (dim, from, to) => { const p = storage.span(from, to, DIM[dim].step); return [p.from, p.to - 1]; }; // 걸친 칸까지 통째로
  const done = (dim, r) => ({ ...r, avg: r.count ? r.total / r.count : 0, k: hash(DIM[dim].keys.map((c) => r[c])) });
  function view(name, from, to) {
    const apis = db.prepare(`SELECT api, target, ${SUM} FROM api_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY api, target ORDER BY total DESC LIMIT 100`).all(name, ...at('api', from, to)).map((r) => done('api', r));
    const fns = db.prepare(`SELECT fn, src, ${SUM}, sum(own) AS own, sum(txs) AS txs FROM fn_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY fn, src ORDER BY own DESC LIMIT 200`).all(name, ...at('fn', from, to)).map((r) => done('fn', r));
    const more = db.prepare('SELECT 1 FROM ip_stats WHERE name = ? AND minute BETWEEN ? AND ? AND ip = ? LIMIT 1').get(name, ...at('ip', from, to), OTHER);
    const rows = db.prepare(`SELECT kind, caller, service, ${SUM} FROM caller_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY kind, caller, service ORDER BY count DESC LIMIT 1000`).all(name, ...at('caller', from, to));
    const by = new Map();
    for (const r of rows) {
      const id = `${r.kind}\u0001${r.caller}`;
      const c = by.get(id) || { kind: r.kind, caller: r.caller, count: 0, total: 0, max: 0, errors: 0, services: [], k: hash([r.kind, r.caller]) };
      c.count += r.count; c.total += r.total; c.max = Math.max(c.max, r.max); c.errors += r.errors;
      if (c.services.length < 20) c.services.push({ service: r.service, count: r.count, avg: r.total / r.count, errors: r.errors });
      by.set(id, c);
    }
    const callers = [...by.values()].map((c) => ({ ...c, avg: c.total / c.count })).sort((a, b) => b.count - a.count).slice(0, 100);
    const ips = db.prepare(`SELECT ip, max(cc) AS cc, ${SUM} FROM ip_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY ip ORDER BY count DESC LIMIT 200`).all(name, ...at('ip', from, to)).map((r) => done('ip', r));
    const ipAll = db.prepare('SELECT count(DISTINCT ip) AS n, sum(n) AS reqs FROM ip_stats WHERE name = ? AND minute BETWEEN ? AND ?').get(name, ...at('ip', from, to));
    const ones = {};
    for (const d of ONE) ones[d] = last(db.prepare(`SELECT kind, val, ${SUM} FROM dim_stats WHERE name = ? AND minute BETWEEN ? AND ? AND kind = ? GROUP BY val ORDER BY count DESC LIMIT 100`).all(name, ...at(d, from, to), d).map((r) => done(d, r)), (r) => r.val);
    return { span: { m: storage.span(from, to, MIN), m5: storage.span(from, to, 5 * MIN) }, ones, fns: last(fns, (r) => r.fn), apis: last(apis, (r) => r.api), callers, ips: last(ips, (r) => r.ip), ipTotal: (ipAll.n || 0) - (more ? 1 : 0), ipMore: !!more, ipReqs: ipAll.reqs || 0, ipMode }; // ipMore: 너무 많아 다 세지 못했다
  }
  // 이 SQL · 외부 호출 · 함수를 어느 기능이 불렀나
  function users(name, kind, k, from, to) {
    return last(db.prepare(`SELECT service, ${SUM} FROM use_stats WHERE name = ? AND minute BETWEEN ? AND ? AND kind = ? AND k = ? GROUP BY service ORDER BY total DESC LIMIT 30`).all(name, ...at('use', from, to), kind, k).map((r) => ({ ...r, avg: r.count ? r.total / r.count : 0 })), (r) => r.service);
  }
  // ---------- 호출 관계도 ----------
  // 부른 쪽 → 이 애플리케이션 → 부른 상대. 한 줄: { from, to, kind, calls, perSec, avg, errRate }
  const MSG = /^(RabbitMQ|Kafka) 받기 /, PRODUCT = /^(Redis|MongoDB|RabbitMQ|Kafka) /;
  const comer = (kind, caller, service) => { const m = MSG.exec(service); return m ? [`${m[1]} 메시지`, 'msg'] : kind === 'app' ? [caller, 'app'] : kind === 'web' ? ['브라우저 화면', 'web'] : kind === 'unknown' ? ['다른 서비스', 'unknown'] : ['사용자', 'user']; };
  function edgesOf(name, secs) {
    const m = new Map();
    const put = (side, who, kind, n, sum, err) => { const k = `${side}|${kind}|${who}`, e = m.get(k) || m.set(k, { from: side ? name : who, to: side ? who : name, kind, calls: 0, sum: 0, err: 0 }).get(k); e.calls += n; e.sum += sum; e.err += err; };
    return {
      come: (kind, caller, service, n, sum, err) => { const [who, k] = comer(kind, caller, service); put(0, who, k, n, sum, err); },
      go: (t, target, prod, n, sum, err) => { const app = t === 'api' && !prod ? peerOf(name, target) : null; put(1, app || target || (t === 'sql' ? 'DB' : '외부 서비스'), app ? 'app' : prod || t, n, sum, err); },
      list: () => [...m.values()].sort((a, b) => b.calls - a.calls).map(({ sum, err, ...e }) => ({ ...e, perSec: e.calls / secs, avg: e.calls ? sum / e.calls : 0, errRate: e.calls ? (err / e.calls) * 100 : 0 })),
    };
  }
  // 지금: 메모리에 있는 최근 요청들로
  function liveMap(name, list) {
    const cut = Date.now() - 60000, e = edgesOf(name, 60);
    for (let i = list.length - 1; i >= 0; i--) {
      const x = list[i];
      if (x.end < cut) break;
      const ref = refIn(x), app = ref && whoIs(ref);
      e.come(app ? 'app' : ref ? 'unknown' : x.rum ? 'web' : 'direct', app || '', x.service, 1, x.elapsed, x.error ? 1 : 0);
      for (const s of x.steps) if (s.t === 'sql' || s.t === 'api') e.go(s.t, s.target, s.kind, s.n || 1, s.el, s.err ? 1 : 0); // 함수(method)의 target 은 내 코드의 클래스다: 부른 상대가 아니다
    }
    return e.list();
  }
  // 지난 기간: 1분 합계로
  function pastMap(name, from, to) {
    const p = storage.span(from, to, MIN), e = edgesOf(name, Math.max(1, (p.to - Math.max(p.from, p.kept)) / 1000)); // 센 만큼의 시간으로 나눈다 (보관 기간이 지나 지워진 날은 뺀다)
    for (const r of db.prepare(`SELECT kind, caller, service, ${SUM} FROM caller_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY kind, caller, service`).all(name, ...at('caller', from, to))) e.come(r.kind, r.caller, r.service, r.count, r.total, r.errors);
    // DB 마다의 합계(sql_dbs)를 쓴다. 그 표가 없던 때의 1분이나 덜 적힌 1분은 SQL 마다의 합계(sql_stats)에서 읽는다
    const has = 'WHERE name = ?1 AND minute BETWEEN ?2 AND ?3', part = `SELECT d.minute FROM (SELECT minute, sum(n) AS n FROM sql_dbs ${has} GROUP BY minute) d LEFT JOIN (SELECT minute, sum(n) AS n FROM sql_stats ${has} GROUP BY minute) s ON s.minute = d.minute WHERE s.n IS NULL OR d.n > s.n - 0.5`;
    for (const r of db.prepare(`WITH ok AS MATERIALIZED (${part}) SELECT target, ${SUM} FROM sql_dbs ${has} AND minute IN (SELECT minute FROM ok) GROUP BY target UNION ALL SELECT target, ${SUM} FROM sql_stats ${has} AND minute NOT IN (SELECT minute FROM ok) GROUP BY target`).all(name, ...at('sql', from, to))) e.go('sql', r.target, null, r.count, r.total, r.errors || 0);
    for (const r of db.prepare(`SELECT api, target, ${SUM} FROM api_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY api, target`).all(name, ...at('api', from, to))) { const p = PRODUCT.exec(r.api); e.go('api', r.api === OTHER ? '(그 밖의 외부 서비스)' : r.target, p && p[1].toLowerCase(), r.count, r.total, r.errors); }
    return e.list();
  }
  // 요청 한 건 한 건은 6시간만 남으므로, 그보다 긴 기간의 기능별 합계는 1분 합계로 만든다 (95% 값은 알 수 없다)
  function services(name, from, to) {
    return last(db.prepare(`SELECT service, ${SUM}, sum(sql_t) AS s, sum(api_t) AS a, sum(sqln) AS sn, sum(apin) AS an, sum(sq) AS sq, sum(fetchn) AS fn, sum(cpu) AS cp, sum(CASE WHEN sq IS NULL THEN 0 ELSE n END) AS nn, sum(CASE WHEN sq IS NULL THEN 0 ELSE total END) AS nt FROM svc_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY service ORDER BY total DESC`).all(name, ...at('svc', from, to))
      .map((r) => ({ service: r.service, count: r.count, total: r.total, max: r.max, errors: r.errors, avg: r.total / r.count, sqlAvg: r.s / r.count, apiAvg: r.a / r.count, p95: null, ...(r.nn ? { sqlN: r.sn / r.nn, apiN: r.an / r.nn, fetchN: r.fn / r.nn, cpu: r.cp ? r.cp / r.nn : null, dev: Math.sqrt(Math.max(0, r.sq / r.nn - (r.nt / r.nn) ** 2)) } : {}) })), (r) => r.service);
  }

  // 고른 것들의 추이: 같은 시간 칸으로 나눠 나란히 돌려준다. ks = 위 목록에 붙여 준 짧은 번호
  function trend(name, dim, ks, from, to) {
    if (!Object.hasOwn(DIM, dim)) return null;
    const D = DIM[dim];
    const cols = dim === 'caller' ? ['kind', 'caller'] : D.keys;
    const want = new Set((ks || []).slice(0, 6));
    const step = Math.max(D.step, Math.ceil((to - from) / 120 / D.step) * D.step);
    const a = lo(dim, from);
    const known = db.prepare(`SELECT DISTINCT ${cols.join(', ')} FROM ${D.table} WHERE name = ? AND minute BETWEEN ? AND ?`).all(name, a, to);
    const err = 'COALESCE(sum(err), 0)';
    const q = db.prepare(`SELECT CAST(minute / ? AS INTEGER) * ? AS t, sum(n) AS n, sum(total) AS total, max(mx) AS max, ${err} AS err FROM ${D.table} WHERE name = ? AND minute BETWEEN ? AND ? AND ${cols.map((c) => c + ' = ?').join(' AND ')} GROUP BY 1`);
    // 요청이 없던 칸은 0 으로 채운다. 다만 애플리케이션이 아예 기록을 보내지 않은 때는 비워 둔다 (없는 값을 0 으로 보이지 않게)
    const first = Math.floor(a / step) * step;
    const alive = new Set(['svc_stats', 'app_stats'].flatMap((x) => db.prepare(`SELECT DISTINCT CAST(${x === 'app_stats' ? 't' : 'minute'} / ? AS INTEGER) * ? AS t FROM ${x} WHERE name = ? AND ${x === 'app_stats' ? 't' : 'minute'} BETWEEN ? AND ?`).all(step, step, name, first, to).map((r) => r.t)));
    const series = [];
    for (const r of known) {
      const keys = cols.map((c) => r[c]), k = hash(keys);
      if (!want.has(k)) continue;
      const got = new Map(q.all(step, step, name, a, to, ...keys).map((x) => [x.t, x]));
      for (const t of got.keys()) alive.add(t);
      series.push({ k, got });
    }
    const ts = [...alive].sort((x, y) => x - y);
    return { from, to, step, series: series.map(({ k, got }) => ({ k, rows: ts.map((t) => { const x = got.get(t); return x ? { t, n: x.n, avg: x.n ? x.total / x.n : null, max: x.max, err: x.err } : { t, n: 0, avg: null, max: null, err: 0 }; }) })) };
  }

  return {
    note, showIp, tick, drop, view, users, services, trend, pickIp, maskIp, hash,
    hashOf: (dim, r) => hash(DIM[dim].keys.map((c) => r[c])),
    liveMap, pastMap, peerOf,
    ipMode: () => ipMode,
    setIpMode(m) { if (!['mask', 'full', 'off'].includes(m)) return ipMode; ipMode = m; storage.setSetting('ipMode', m); return ipMode; },
  };
};
module.exports.shapeApi = shapeApi;
module.exports.cleanIp = cleanIp;
