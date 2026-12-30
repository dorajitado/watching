// 통계: 요청이 끝날 때마다 기능 · 외부 호출 · 부른 쪽 · 접속 IP 별로 1분씩 모아 둔다.
// 요청 상세는 일부만 남기므로(표본), 합계와 추이는 여기서 따로 더한 값으로 보여 준다. 표본과 무관하게 정확하다.
//   svc     기능(서비스)별          api     외부 호출별 (주소 모양 + 상대)
//   caller  이 애플리케이션을 부른 쪽별   ip      접속 IP 별 (5분씩)
const crypto = require('node:crypto');
const net = require('node:net');

const MIN = 60000;
const KEEP_MS = Number(process.env.WATCHING_KEEP_DAYS || 7) * 86400000;
const OTHER = '(그 밖)'; // 종류가 너무 많을 때 나머지를 한 줄로 모으는 이름
const DIM = {
  svc: { table: 'svc_stats', keys: ['service'], step: MIN, max: 500 },
  sql: { table: 'sql_stats', keys: ['sql'], step: MIN },
  api: { table: 'api_stats', keys: ['api', 'target'], step: MIN, max: 300 },
  caller: { table: 'caller_stats', keys: ['kind', 'caller', 'service'], step: MIN, max: 300 },
  ip: { table: 'ip_stats', keys: ['ip'], step: 5 * MIN, max: 300 },
};

const hash = (keys) => crypto.createHash('sha1').update(JSON.stringify(keys)).digest('hex').slice(0, 12);

// GET /v1/payments/8123?x=1 → GET /v1/payments/:id  (값만 다른 같은 호출을 하나로 묶고, 주소에 든 값은 남기지 않는다)
function shapeApi(name) {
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
    CREATE TABLE IF NOT EXISTS caller_stats (name TEXT, minute REAL, kind TEXT, caller TEXT, service TEXT, n REAL, total REAL, mx REAL, err REAL, PRIMARY KEY (name, minute, kind, caller, service));
    CREATE TABLE IF NOT EXISTS ip_stats (name TEXT, minute REAL, ip TEXT, cc TEXT, n REAL, total REAL, mx REAL, err REAL, PRIMARY KEY (name, minute, ip));
  `);
  const sum = 'n = n + excluded.n, total = total + excluded.total, mx = max(mx, excluded.mx), err = err + excluded.err';
  const INS = {
    svc: db.prepare(`INSERT INTO svc_stats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ${sum}, sql_t = sql_t + excluded.sql_t, api_t = api_t + excluded.api_t`),
    api: db.prepare(`INSERT INTO api_stats VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ${sum}`),
    caller: db.prepare(`INSERT INTO caller_stats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ${sum}`),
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
      if (set.size >= D.max) { keys = dim === 'caller' ? [keys[0], keys[1], OTHER] : keys.map((_, i) => (i ? '' : OTHER)); id = keys.join('\u0001'); }
      set.add(id);
    }
    const k = `${sk}|${id}`;
    let a = agg.get(k);
    if (!a) agg.set(k, (a = { dim, name, minute, keys, n: 0, total: 0, mx: 0, err: 0, x: null }));
    a.n++; a.total += el; if (el > a.mx) a.mx = el; if (err) a.err++;
    if (dim === 'svc') { a.x = a.x || [0, 0]; a.x[0] += extra[0]; a.x[1] += extra[1]; } else if (extra !== undefined) a.x = extra;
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
  function settle(w, app) { add('caller', w.name, w.t, app ? ['app', app, w.service] : ['unknown', '', w.service], w.el, w.err); }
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
    add('svc', name, x.end, [x.service], el, err, [x.sqlTime, x.apiTime]);
    for (const st of x.steps) if (st.t === 'api') add('api', name, x.end, [shapeApi(st.name), String(st.target || '')], st.el, !!st.err);
    const ref = typeof x.parent === 'string' && x.parent ? x.parent : typeof x.from === 'string' ? x.from : '';
    if (ref) {
      const w = { name, service: x.service, t: x.end, el, err, ref: ref.slice(0, 32), at: Date.now() };
      if (wait[0].length > 100000) settle(w, null); else wait[0].push(w);
    } else add('caller', name, x.end, [x.rum ? 'web' : 'direct', '', x.service], el, err);
    const real = ipMode === 'off' ? '' : pickIp(x.ip, x.fwd);
    delete x.fwd; delete x.from; delete x.ip;
    if (!real) return;
    const priv = geo.isPrivate(real);
    x.ip = priv || ipMode === 'full' ? real : maskIp(real);
    add('ip', name, x.end, [x.ip], el, err, priv ? '' : countryOf(real));
  }

  function flush() {
    tick();
    if (!agg.size) return;
    const list = agg;
    agg = new Map();
    for (const a of list.values()) {
      const base = [a.name, a.minute, ...a.keys, a.n, a.total, a.mx, a.err];
      storage.put(INS[a.dim], ...base, ...(a.dim === 'svc' ? a.x : a.dim === 'ip' ? [a.x || ''] : []));
    }
    if (seen.size > 5000) { const old = Date.now() - 20 * MIN; for (const k of seen.keys()) if (Number(k.slice(k.lastIndexOf('|') + 1)) < old) seen.delete(k); }
  }
  storage.beforeFlush.push(flush);
  storage.onExit.push(() => { for (const q of wait) for (const w of q.splice(0)) settle(w, whoIs(w.ref)); });
  storage.onPurge.push(() => { for (const d of ['svc', 'api', 'caller', 'ip']) db.prepare(`DELETE FROM ${DIM[d].table} WHERE minute < ?`).run(Date.now() - KEEP_MS); });

  // 지운 대상의 것이 뒤늦게 다시 적히지 않게, 아직 쓰지 않은 것도 버린다
  function drop(name) {
    for (const q of wait) for (let i = q.length - 1; i >= 0; i--) if (q[i].name === name) q.splice(i, 1);
    for (const [k, a] of agg) if (a.name === name) agg.delete(k);
  }

  // ---------- 읽기 ----------
  const last = (list, of) => [...list.filter((r) => of(r) !== OTHER), ...list.filter((r) => of(r) === OTHER)]; // "(그 밖)"은 여럿을 모은 줄이라 순위에 넣지 않고 맨 뒤에 둔다
  const SUM = 'sum(n) AS count, sum(total) AS total, max(mx) AS max, sum(err) AS errors';
  const lo = (dim, from) => Math.floor(from / DIM[dim].step) * DIM[dim].step;
  const done = (dim, r) => ({ ...r, avg: r.count ? r.total / r.count : 0, k: hash(DIM[dim].keys.map((c) => r[c])) });
  function view(name, from, to) {
    const apis = db.prepare(`SELECT api, target, ${SUM} FROM api_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY api, target ORDER BY total DESC LIMIT 100`).all(name, lo('api', from), to).map((r) => done('api', r));
    const more = db.prepare('SELECT 1 FROM ip_stats WHERE name = ? AND minute BETWEEN ? AND ? AND ip = ? LIMIT 1').get(name, lo('ip', from), to, OTHER);
    const rows = db.prepare(`SELECT kind, caller, service, ${SUM} FROM caller_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY kind, caller, service ORDER BY count DESC LIMIT 1000`).all(name, lo('caller', from), to);
    const by = new Map();
    for (const r of rows) {
      const id = `${r.kind}\u0001${r.caller}`;
      const c = by.get(id) || { kind: r.kind, caller: r.caller, count: 0, total: 0, max: 0, errors: 0, services: [], k: hash([r.kind, r.caller]) };
      c.count += r.count; c.total += r.total; c.max = Math.max(c.max, r.max); c.errors += r.errors;
      if (c.services.length < 20) c.services.push({ service: r.service, count: r.count, avg: r.total / r.count, errors: r.errors });
      by.set(id, c);
    }
    const callers = [...by.values()].map((c) => ({ ...c, avg: c.total / c.count })).sort((a, b) => b.count - a.count).slice(0, 100);
    const ips = db.prepare(`SELECT ip, max(cc) AS cc, ${SUM} FROM ip_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY ip ORDER BY count DESC LIMIT 200`).all(name, lo('ip', from), to).map((r) => done('ip', r));
    const ipAll = db.prepare('SELECT count(DISTINCT ip) AS n, sum(n) AS reqs FROM ip_stats WHERE name = ? AND minute BETWEEN ? AND ?').get(name, lo('ip', from), to);
    return { apis: last(apis, (r) => r.api), callers, ips: last(ips, (r) => r.ip), ipTotal: (ipAll.n || 0) - (more ? 1 : 0), ipMore: !!more, ipReqs: ipAll.reqs || 0, ipMode }; // ipMore: 너무 많아 다 세지 못했다
  }
  // 요청 한 건 한 건은 6시간만 남으므로, 그보다 긴 기간의 기능별 합계는 1분 합계로 만든다 (95% 값은 알 수 없다)
  function services(name, from, to) {
    return last(db.prepare(`SELECT service, ${SUM}, sum(sql_t) AS s, sum(api_t) AS a FROM svc_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY service ORDER BY total DESC`).all(name, lo('svc', from), to)
      .map((r) => ({ service: r.service, count: r.count, total: r.total, max: r.max, errors: r.errors, avg: r.total / r.count, sqlAvg: r.s / r.count, apiAvg: r.a / r.count, p95: null })), (r) => r.service);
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
    const err = dim === 'sql' ? '0' : 'sum(err)';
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
    note, tick, drop, view, services, trend, pickIp, maskIp, hash,
    hashOf: (dim, r) => hash(DIM[dim].keys.map((c) => r[c])),
    ipMode: () => ipMode,
    setIpMode(m) { if (!['mask', 'full', 'off'].includes(m)) return ipMode; ipMode = m; storage.setSetting('ipMode', m); return ipMode; },
  };
};
module.exports.shapeApi = shapeApi;
module.exports.cleanIp = cleanIp;
