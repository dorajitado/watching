// 브라우저 모니터링 수신부: 웹페이지에 넣은 browser.js 가 보낸 데이터를 받아
// 메모리(최근 10분)와 디스크에 보관하고, 5초마다 요약을 만들어 대시보드로 보낸다.
//
// 브라우저에서 오는 데이터는 누구나 보낼 수 있는 공개 경로로 들어온다. 그래서
//   - 브라우저 키(공개 키)가 맞아야 받고  - 크기·개수·이름 길이를 제한하고  - 받은 글자는 모두 잘라서 보관한다.
const { hideDeep } = require('../core/secrets');

const RETENTION_MS = 10 * 60 * 1000;
const MAX_BODY = 300 * 1024;
const MAX_PER_MIN = 3000; // 주소(IP) 하나가 1분에 보낼 수 있는 이벤트 수
const MAX_APPS = 50;

// 아래에서 쓰는 글은 길어야 2,000자다. 공개된 키로 받는 것이라 가리기 전에 줄여, 일부러 길게 보낸 글에 느려지지 않게 한다
const short = (v, d = 0) => (typeof v === 'string' ? v.slice(0, 4000) : !v || typeof v !== 'object' || d > 6 ? v : Array.isArray(v) ? v.map((x) => short(x, d + 1)) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, short(x, d + 1)])));
const cut = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').slice(0, n);
const num = (v, max = 600000) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(max, Number(v))) : 0);

// 브라우저가 스스로 밝힌 문자열(User-Agent)에서 브라우저·운영체제·기기 종류만 뽑는다
function parseUa(ua) {
  ua = String(ua || '');
  const pick = (list) => (list.find(([re]) => re.test(ua)) || [null, '기타'])[1];
  // 주 버전 번호: 특정 버전에서만 나는 문제를 찾을 때 쓴다
  const ver = (/(?:Edg|OPR|SamsungBrowser|Whale|Firefox)\/(\d+)/.exec(ua) || /Chrome\/(\d+)/.exec(ua) || /Version\/(\d+)/.exec(ua) || [])[1] || '';
  return {
    ver,
    browser: pick([[/Edg\//, 'Edge'], [/OPR\/|Opera/, 'Opera'], [/SamsungBrowser/, 'Samsung Internet'], [/Whale\//, 'Whale'], [/Firefox\//, 'Firefox'], [/Chrome\//, 'Chrome'], [/Safari\//, 'Safari']]),
    os: pick([[/Windows NT/, 'Windows'], [/Android/, 'Android'], [/iPhone|iPad|iPod/, 'iOS'], [/Mac OS X/, 'macOS'], [/Linux/, 'Linux']]),
    device: /iPad|Tablet/.test(ua) ? '태블릿' : /Mobi|Android|iPhone/.test(ua) ? '모바일' : 'PC',
  };
}

const pct = (list, p) => {
  if (!list.length) return 0;
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};
const avg = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
const top = (map, n) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);

const MAX_REPLAY_CHUNK = 1.5 * 1024 * 1024; // 화면 다시 보기: 한 번에 받는 크기
const MAX_REPLAY_SESSION = 12 * 1024 * 1024; // 방문 한 건의 녹화 크기
const MAX_REPLAY_PER_MIN = 30 * 1024 * 1024; // 주소(IP) 하나가 1분에 보낼 수 있는 녹화 크기

module.exports = function createRum({ storage, key, touch, broadcast, setAlert, ruleOf, held, sm, originList = () => [], usage = () => {}, whereIs = () => null, claim = () => true, ipOf = (req) => req.socket.remoteAddress, checkCustom = () => {} }) {
  // ---------- 브라우저 키를 쓸 수 있는 사이트 주소 ----------
  // 브라우저 키는 페이지 소스에 보이는 공개 키라서, 허용 목록을 두면 다른 사이트가 그 키로 보내는 것을 막을 수 있다.
  // (브라우저가 붙여 주는 Origin 을 본다. 브라우저가 아닌 프로그램은 이 값을 꾸밀 수 있으므로 완전한 차단은 아니다)
  const traffic = { seen: new Map(), rejected: new Map() };
  const note = (map, origin) => { const x = map.get(origin) || { n: 0, last: 0 }; x.n++; x.last = Date.now(); map.set(origin, x); if (map.size > 30) map.delete(map.keys().next().value); };
  function originOk(origin) {
    const list = originList();
    if (!list.length) return true;
    let u;
    try { u = new URL(origin); } catch { return false; }
    return list.some((raw) => {
      const e = String(raw).toLowerCase();
      if (e.includes('://')) { const [scheme, host] = e.split('://'); if (u.protocol !== scheme + ':') return false; return matchHost(host, u); }
      return matchHost(e, u);
    });
  }
  const matchHost = (e, u) => (e.startsWith('*.') ? u.hostname === e.slice(2) || u.hostname.endsWith(e.slice(1)) : e.includes(':') ? u.host === e : u.hostname === e);

  const webs = new Map(); // 이름 -> { ev: [], stats: [], live: Map(방문 번호 -> 마지막 신호 시각) }
  const get = (name) => {
    let w = webs.get(name);
    if (!w) webs.set(name, (w = { ev: [], stats: [], live: new Map() }));
    return w;
  };
  for (const { app, e } of storage.rumRecent(Date.now() - RETENTION_MS)) get(app).ev.push(e);

  const quota = new Map(); // IP -> [분, 개수]
  function allow(ip, n) {
    const minute = Math.floor(Date.now() / 60000);
    const q = quota.get(ip);
    if (!q || q[0] !== minute) { quota.set(ip, [minute, n]); if (quota.size > 5000) quota.clear(); return true; }
    q[1] += n;
    return q[1] <= MAX_PER_MIN;
  }

  // 화면 에러 한 가지마다: 언제 처음 났는지, "해결함"으로 표시했는지. 해결했다고 한 뒤에 또 나면 "다시 남"이 된다
  const edb = storage.db;
  edb.exec("CREATE TABLE IF NOT EXISTS rum_errs (app TEXT, name TEXT, first REAL, last REAL, n REAL, rel TEXT, state TEXT DEFAULT '', at REAL, who TEXT, PRIMARY KEY (app, name))");
  const upErr = edb.prepare('INSERT INTO rum_errs (app, name, first, last, n, rel) VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT(app, name) DO UPDATE SET last = max(last, excluded.last), n = n + 1');
  const errs = {
    seen(app, name, t, rel) { try { upErr.run(app, name, t, t, rel || ''); } catch { /* 다음에 */ } },
    of(app) {
      const m = new Map(edb.prepare('SELECT * FROM rum_errs WHERE app = ?').all(app).map((r) => [r.name, r]));
      return (name) => { const r = m.get(name); return r ? { first: r.first, firstRel: r.rel || '', state: r.state === 'done' && r.last > r.at ? 'again' : r.state || '', stateAt: r.at || 0, stateBy: r.who || '' } : { first: null, state: '' }; };
    },
    mark(app, name, state, who) { return edb.prepare('UPDATE rum_errs SET state = ?, at = ?, who = ? WHERE app = ? AND name = ?').run(state, Date.now(), who, app, name).changes > 0; },
  };
  // 이 표가 생기기 전의 기록에서 처음 난 때를 채운다 (한 번만)
  if (!edb.prepare('SELECT 1 FROM rum_errs LIMIT 1').get()) edb.exec("INSERT OR IGNORE INTO rum_errs (app, name, first, last, n, rel) SELECT app, name, min(t), max(t), count(*), '' FROM rum WHERE type = 'error' GROUP BY app, name");
  if (storage.onPurge) storage.onPurge.push(() => edb.prepare("DELETE FROM rum_errs WHERE last < ? AND state != 'hide'").run(Date.now() - storage.keepMs * 4));

  function ingest(app, body, place) {
    const now = Date.now();
    const list = Array.isArray(body.events) ? hideDeep(short(body.events.slice(0, 200))) : [];
    if (!list.length) return 0;
    const w = get(app);
    const { ver, ...env } = parseUa(body.ua);
    const sid = cut(body.sid, 32).replace(/[^\w-]/g, '');
    const count = { pages: 0, ajax: 0, ajaxFail: 0, errors: 0, actions: 0, rage: 0 };
    let entry = '', exit = '', oldest = Infinity;
    // 브라우저의 시계는 믿지 않는다: 묶음 안에서의 앞뒤 간격만 쓰고, 기준은 받은 시각이다
    const newest = Math.max(...list.map((e) => num(e && e.t, 1e14)));
    let n = 0;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const t = now - Math.min(60000, Math.max(0, newest - num(raw.t, 1e14)));
      const page = cut(raw.page, 200) || '/';
      const base = { t, page, sid, ...env };
      if (t < oldest) oldest = t;
      if (raw.type === 'ping') { n++; continue; } // "아직 보고 있음" 신호: 기록하지 않고 방문의 마지막 시각만 늘린다
      if (!entry) entry = page;
      exit = page;
      let e = null;
      if (raw.type === 'page') {
        const soft = !!raw.soft;
        e = { ...base, type: 'page', name: page, ms: soft ? 0 : num(raw.load), ok: 1, pv: cut(raw.pv, 32),
          d: { soft, ttfb: num(raw.ttfb), dcl: num(raw.dcl), load: num(raw.load), fcp: num(raw.fcp), lcp: num(raw.lcp), cls: num(raw.cls, 100), inp: 0, size: num(raw.size, 1e10), nav: cut(raw.nav, 20),
            ph: Array.isArray(raw.ph) ? raw.ph.slice(0, 5).map((v) => num(v)) : undefined,
            res: Array.isArray(raw.res) ? raw.res.slice(0, 8).map((r) => ({ n: cut(r && r.n, 200), k: cut(r && r.k, 20), ms: num(r && r.ms), kb: num(r && r.kb, 1e7) })) : undefined,
            resN: num(raw.resN, 1e5), resKb: num(raw.resKb, 1e7), lt: num(raw.lt, 1e5), ltMs: num(raw.ltMs, 1e7) } };
        count.pages++;
      } else if (raw.type === 'vitals') {
        // 화면을 떠날 때 오는 보충 값: 같은 화면(pv)의 기록에 덮어쓴다
        const pv = cut(raw.pv, 32);
        const p = pv && w.ev.findLast((x) => x.type === 'page' && x.pv === pv);
        if (p) {
          if (num(raw.lcp)) p.d.lcp = num(raw.lcp);
          p.d.cls = num(raw.cls, 100);
          p.d.inp = num(raw.inp);
          p.d.lt = num(raw.lt, 1e5); p.d.ltMs = num(raw.ltMs, 1e7);
          storage.rumVitals(pv, p.d);
        }
        n++;
        continue;
      } else if (raw.type === 'ajax') {
        count.ajax++; if (!raw.ok) count.ajaxFail++;
        let trace = cut(raw.trace, 32).replace(/[^0-9a-f]/gi, '');
        if (trace.length === 12 && !claim(trace)) trace = ''; // 서버의 에이전트가 응답에 적어 준 번호. 이미 이은 번호면 브라우저가 저장해 둔 답을 다시 쓴 것이다
        e = { ...base, type: 'ajax', name: cut(raw.name, 240) || '?', ms: num(raw.ms), ok: raw.ok ? 1 : 0, trace, d: { status: num(raw.status, 999), ...(Array.isArray(raw.ph) ? { ph: raw.ph.slice(0, 3).map((v) => num(v)), size: num(raw.size, 1e10), raw: num(raw.raw, 1e10), ...(raw.cached ? { cached: 1 } : {}) } : {}) } };
      } else if (raw.type === 'action') {
        e = { ...base, type: 'action', name: cut(raw.name, 80) || '?', ms: 0, ok: 1, d: { kind: ['custom', 'rage'].includes(raw.kind) ? raw.kind : 'click' } };
        if (raw.kind === 'rage') count.rage++; else count.actions++;
      } else if (raw.type === 'error') {
        count.errors++;
        e = { ...base, type: 'error', name: cut(raw.msg, 300) || '알 수 없는 에러', ms: 0, ok: 0,
          d: { kind: ['js', 'promise', 'resource'].includes(raw.kind) ? raw.kind : 'js', stack: String(raw.stack || '').slice(0, 2000), src: cut(raw.src, 200), line: num(raw.line, 1e7), col: num(raw.col, 1e7),
            crumbs: Array.isArray(raw.crumbs) ? raw.crumbs.slice(-10).map((c) => ({ ago: num(c && c.ago, 3.6e6), k: cut(c && c.k, 12), n: cut(c && c.n, 120) })) : [], rel: cut(body.rel, 40) } };
      }
      if (!e) continue;
      w.ev.push(e);
      if (e.type === 'error') errs.seen(app, e.name, t, e.d.rel);
      storage.rum(app, e);
      n++;
    }
    if (n && sid) {
      w.live.set(sid, now);
      storage.rumSession({ app, sid, start: Number.isFinite(oldest) ? oldest : now, last: now, vid: cut(body.vid, 32), ret: !!body.ret, user: cut(body.user, 80), ...env, ver,
        w: num(body.w, 20000), h: num(body.h, 20000), lang: cut(body.lang, 12), net: cut(body.net, 12), ref: cut(body.ref, 100), tz: cut(body.tz, 40), rel: cut(body.rel, 40), entry, exit, ...count });
      if (place && place.cc) storage.rumGeo(app, sid, cut(place.cc, 3), cut(place.city, 60)); // 나라 · 도시만 남긴다. IP 주소는 저장하지 않는다
    }
    return n;
  }

  // 공개 수신 경로. 처리했으면 true.
  function accept(req, res, url) {
    const isReplay = url.pathname === '/rum/replay';
    if (url.pathname !== '/rum' && !isReplay) return false;
    const cors = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
    if (req.method !== 'POST') { res.writeHead(405, cors).end(); return true; }
    const app = String(url.searchParams.get('app') || '').trim();
    const given = Buffer.from(String(url.searchParams.get('key') || ''));
    const want = Buffer.from(key);
    const keyOk = given.length === want.length && require('node:crypto').timingSafeEqual(given, want);
    if (!keyOk) { res.writeHead(401, cors).end(); return true; }
    const origin = String(req.headers.origin || '').slice(0, 200);
    if (!originOk(origin)) { note(traffic.rejected, origin || '(주소 없음)'); res.writeHead(403, cors).end(); return true; }
    if (origin) note(traffic.seen, origin);
    if (!/^[\w.\- \u3131-\uD79D]{1,40}$/.test(app) || app in Object.prototype || (!webs.has(app) && webs.size >= MAX_APPS)) { res.writeHead(400, cors).end(); return true; }
    const chunks = [];
    let size = 0;
    if (isReplay) return acceptReplay(req, res, url, app, cors);
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const count = Array.isArray(body.events) ? Math.min(200, body.events.length) : 0;
        if (!count || !allow(ipOf(req), count)) { res.writeHead(count ? 429 : 204, cors).end(); return; }
        if (ingest(app, body, whereIs(req))) { touch('web', app); usage('web', app, chunks.reduce((a, c) => a + c.length, 0)); }
        res.writeHead(204, cors).end();
      } catch {
        res.writeHead(400, cors).end();
      }
    });
    return true;
  }

  // ---------- 화면 다시 보기: 녹화 조각 받기 ----------
  const replayBytes = new Map(); // 방문 -> 지금까지 받은 크기
  const replayQuota = new Map(); // IP -> [분, 크기]
  function acceptReplay(req, res, url, app, cors) {
    const sid = cut(url.searchParams.get('sid'), 32).replace(/[^\w-]/g, '');
    const pv = cut(url.searchParams.get('pv'), 32).replace(/[^\w-]/g, '');
    const seq = num(url.searchParams.get('seq'), 1e6);
    if (!sid) { res.writeHead(400, cors).end(); return true; } // 녹화 조각이 첫 측정값보다 먼저 올 수 있으므로, 처음 보는 사이트 이름이어도 받는다
    const id = app + '|' + sid;
    if (!replayBytes.has(id)) { replayBytes.set(id, storage.replaySize(app, sid)); if (replayBytes.size > 5000) replayBytes.delete(replayBytes.keys().next().value); }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > MAX_REPLAY_CHUNK) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      try {
        const minute = Math.floor(Date.now() / 60000), ip = ipOf(req);
        const q = replayQuota.get(ip);
        if (!q || q[0] !== minute) { replayQuota.set(ip, [minute, size]); if (replayQuota.size > 5000) replayQuota.clear(); } else q[1] += size;
        if (replayQuota.get(ip)[1] > MAX_REPLAY_PER_MIN || replayBytes.get(id) + size > MAX_REPLAY_SESSION) { res.writeHead(413, cors).end(); return; }
        const text = Buffer.concat(chunks).toString();
        const list = JSON.parse(text);
        if (!Array.isArray(list) || !list.length || list.length > 20000 || !list.every((e) => Array.isArray(e) && typeof e[0] === 'number' && typeof e[1] === 'number')) { res.writeHead(400, cors).end(); return; }
        storage.replayPut(app, sid, pv, seq, text);
        replayBytes.set(id, replayBytes.get(id) + text.length);
        res.writeHead(204, cors).end();
      } catch {
        res.writeHead(400, cors).end();
      }
    });
    return true;
  }
  // 한 방문의 녹화 전체 (시간순)
  function replay(name, sid) {
    const events = [];
    let size = 0;
    for (const c of storage.replayChunks(name, sid)) {
      size += c.data.length;
      try { for (const e of JSON.parse(c.data)) events.push(e); } catch {}
    }
    events.sort((a, b) => a[0] - b[0]);
    return { events, size, full: size >= MAX_REPLAY_SESSION * 0.98 };
  }

  // ---------- 이동 경로 · 이탈 ----------
  // steps: [{ k: 'page' | 'custom' | 'click', v }] = 순서대로 거쳐야 하는 단계. 비어 있으면 많이 지나간 순서를 추천한다.
  function paths(name, from, to, steps) {
    storage.flush();
    const LIMIT = 80000;
    const rows = storage.rumPathRows(name, from, to, LIMIT);
    const by = new Map(); // 방문 -> [{ k, v, t }]
    for (const r of rows) {
      if (!r.sid) continue;
      let a = by.get(r.sid);
      if (!a) by.set(r.sid, (a = []));
      if (r.type === 'page') { if (!a.length || a[a.length - 1].k !== 'page' || a[a.length - 1].v !== r.page) a.push({ k: 'page', v: r.page, t: r.t }); }
      else { let kind = 'click'; try { if (JSON.parse(r.json || '{}').kind === 'custom') kind = 'custom'; } catch {} a.push({ k: kind, v: r.name, t: r.t }); }
    }
    const of = (map, k, make) => { let v = map.get(k); if (!v) map.set(k, (v = make())); return v; };
    const pages = new Map(), customs = new Map(), clicks = new Map();
    let single = 0;
    for (const a of by.values()) {
      const seq = a.filter((e) => e.k === 'page');
      if (seq.length === 1) single++;
      seq.forEach((e, i) => {
        const p = of(pages, e.v, () => ({ page: e.v, views: 0, entries: 0, exits: 0, next: new Map() }));
        p.views++;
        if (i === 0) p.entries++;
        if (i === seq.length - 1) p.exits++; else p.next.set(seq[i + 1].v, (p.next.get(seq[i + 1].v) || 0) + 1);
      });
      for (const e of a) if (e.k === 'custom') customs.set(e.v, (customs.get(e.v) || 0) + 1); else if (e.k === 'click') clicks.set(e.v, (clicks.get(e.v) || 0) + 1);
    }
    const top = (m, n) => [...m].sort((x, y) => y[1] - x[1]).slice(0, n);
    // 단계를 정하지 않았으면: 가장 많이 들어온 화면에서 시작해, 다음으로 가장 많이 간 화면을 따라간다
    let auto = false;
    if (!steps || !steps.length) {
      auto = true; steps = [];
      let at = [...pages.values()].sort((x, y) => y.entries - x.entries)[0];
      while (at && steps.length < 4) {
        steps.push({ k: 'page', v: at.page });
        const next = top(at.next, 5).find(([p]) => !steps.some((s) => s.v === p));
        at = next && pages.get(next[0]);
      }
    }
    const hit = (s, e) => e.k === s.k && (s.k === 'page' && s.v.endsWith('*') ? e.v.startsWith(s.v.slice(0, -1)) : e.v === s.v);
    const counts = steps.map(() => 0), gap = steps.map(() => []), dropped = steps.map(() => []);
    for (const [sid, a] of by) {
      let i = 0, last = 0;
      for (const e of a) {
        if (i >= steps.length) break;
        if (hit(steps[i], e)) { counts[i]++; if (i > 0) gap[i].push(e.t - last); last = e.t; i++; }
      }
      // i 번째 단계에서 멈춘 방문 (앞 단계까지는 왔다)
      if (i > 0 && i < steps.length && dropped[i].length < 6) dropped[i].push(sid);
    }
    const avg = (xs) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : 0);
    return {
      sessions: by.size, single, capped: rows.length >= LIMIT, auto,
      steps: steps.map((s, i) => ({ k: s.k, v: s.v, count: counts[i], gap: avg(gap[i]), dropped: dropped[i] })),
      pages: [...pages.values()].sort((x, y) => y.views - x.views).slice(0, 40).map((p) => ({ page: p.page, views: p.views, entries: p.entries, exits: p.exits, next: top(p.next, 4) })),
      customs: top(customs, 12), clicks: top(clicks, 12),
    };
  }

  // ---------- 배포 버전별 비교 ----------
  function releases(name, from, to) {
    storage.flush();
    const of = (map, k, make) => { let v = map.get(k); if (!v) map.set(k, (v = make())); return v; };
    const make = (rel) => ({ rel, first: Infinity, last: 0, sessions: 0, errSessions: 0, pv: 0, load: 0, loads: 0, lcp: 0, ajax: 0, calls: 0, ajaxFail: 0, errors: 0, kinds: new Map() });
    const rels = new Map();
    // 방문이 많아도 일부만 보고 비교하지 않게, 버전별 합계는 저장소에서 바로 낸다
    const g = storage.rumReleases(name, from, to);
    for (const s of g.sessions) Object.assign(of(rels, s.rel, () => make(s.rel)), s);
    for (const e of g.events) if (rels.has(e.rel)) Object.assign(rels.get(e.rel), e);
    for (const k of g.kinds) if (rels.has(k.rel)) rels.get(k.rel).kinds.set(k.name, k.n);
    // 버전 표시가 있는 것끼리만 시간순으로 비교한다. 표시 없는 방문은 맨 앞에 따로 두고 비교에서 뺀다.
    const list = [...rels.values()].sort((x, y) => (x.rel ? 1 : 0) - (y.rel ? 1 : 0) || x.first - y.first);
    return {
      rows: list.map((r, i) => {
        const before = i > 0 && r.rel && list[i - 1].rel ? list[i - 1].kinds : null;
        return { rel: r.rel, first: r.first, last: r.last, sessions: r.sessions, errSessions: r.errSessions, pv: r.pv, load: r.load || 0, loads: r.loads, lcp: r.lcp || 0, ajax: r.ajax || 0, calls: r.calls, ajaxFail: r.ajaxFail, errors: r.errors,
          kinds: [...r.kinds].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([m, n]) => [m, n, before ? !before.has(m) : false]) };
      }),
    };
  }

  // 알림 글에 "어디가 문제인지"를 함께 적는다
  const often = (list, f, label = '가장 많은 것') => {
    const by = new Map();
    for (const e of list) { const k = String(f(e) || ''); if (k) by.set(k, (by.get(k) || 0) + 1); }
    const top = [...by].sort((a, b) => b[1] - a[1])[0];
    return top ? ` · ${label}: ${top[0].slice(0, 80)}${top[1] > 1 ? ` (${top[1]}번)` : ''}` : '';
  };
  // 5초마다: 최근 1분의 요약을 만들어 내보내고 알림 기준을 본다
  function tick() {
    const now = Date.now();
    for (const [name, w] of webs) {
      while (w.ev.length && w.ev[0].t < now - RETENTION_MS) w.ev.shift();
      while (w.stats.length && w.stats[0].t < now - RETENTION_MS) w.stats.shift();
      for (const [s, t] of w.live) if (t < now - RETENTION_MS) w.live.delete(s);
      const min = w.ev.filter((e) => e.t >= now - 60000);
      const pages = min.filter((e) => e.type === 'page');
      const loads = pages.filter((e) => e.ms > 0).map((e) => e.ms);
      const ajax = min.filter((e) => e.type === 'ajax');
      const stat = {
        t: now,
        pv: pages.length,
        load: avg(loads), loads: loads.length,
        err: min.filter((e) => e.type === 'error').length,
        ajax: ajax.length,
        ajaxFail: ajax.filter((e) => !e.ok).length,
        ajaxAvg: avg(ajax.map((e) => e.ms)),
        users: [...w.live.values()].filter((t) => t >= now - 90000).length, // 화면을 열어 둔 방문 (30초마다 신호가 온다)
      };
      w.stats.push(stat);
      broadcast('web', { agent: name, ...stat });
      const tg = { kind: 'web', name };
      const R = (k) => ruleOf('web', name, k);
      const on = (k, cond) => held(`web:${k}:${name}`, R(k).on && cond, R(k).for);
      const failRate = stat.ajax ? (stat.ajaxFail / stat.ajax) * 100 : 0;
      checkCustom('web', name, { pv: stat.pv, users: stat.users, load: loads.length ? stat.load : null, err: stat.err, ajaxAvg: ajax.length ? stat.ajaxAvg : null, ajaxFail: ajax.length ? failRate : null });
      setAlert(`web:jsErr:${name}`, on('jsErr', stat.err >= R('jsErr').value), 'serious', '화면 에러 급증', `최근 1분 ${stat.err}건 (기준 ${R('jsErr').value}건)${stat.err >= R('jsErr').value ? often(min.filter((e) => e.type === 'error'), (e) => e.name) : ''}`, tg, R('jsErr').on);
      setAlert(`web:load:${name}`, on('load', loads.length >= 3 && stat.load >= R('load').value), 'warning', '페이지 로딩 지연', `최근 1분 평균 ${Math.round(stat.load)}ms (기준 ${R('load').value}ms)${stat.load >= R('load').value ? often(pages.filter((e) => e.ms > 0).sort((a, b) => b.ms - a.ms).slice(0, 1), (e) => e.page || e.name, '가장 느린 화면') : ''}`, tg, R('load').on);
      setAlert(`web:ajaxFail:${name}`, on('ajaxFail', stat.ajax >= 10 && failRate >= R('ajaxFail').value), 'serious', '서버 호출 실패 증가', `최근 1분 ${stat.ajax}건 중 ${stat.ajaxFail}건 실패 (기준 ${R('ajaxFail').value}%)${failRate >= R('ajaxFail').value ? often(ajax.filter((e) => !e.ok), (e) => e.name) : ''}`, tg, R('ajaxFail').on);
    }
  }

  // 기간 요약: 화면의 순위·분포에 쓴다
  function summary(name, from, to) {
    storage.flush();
    const LIMIT = 30000;
    const rows = storage.rumRows(name, from, to, LIMIT);
    const pages = new Map(), calls = new Map(), errors = new Map();
    const sessions = new Map(); // sid -> 환경
    const errSessions = new Set();
    const of = (map, k, make) => { let v = map.get(k); if (!v) map.set(k, (v = make())); return v; };
    const all = { load: [], ttfb: [], lcp: [], cls: [], inp: [], fcp: [], ajax: [], ph: [], lt: [] };
    // 체감 지표 · 에러의 추이: 기간을 최대 48칸으로 나눈다
    const step = Math.max(10000, Math.ceil((to - from) / 48 / 10000) * 10000), slots = new Map(), slot = (t) => of(slots, Math.floor((t - from) / step), () => ({ lcp: [], inp: [], cls: [], fcp: [] }));
    let pv = 0, ajaxFail = 0, errCount = 0;
    for (const e of rows) {
      if (e.sid && !sessions.has(e.sid)) sessions.set(e.sid, e);
      const pg = of(pages, e.page, () => ({ page: e.page, views: 0, load: [], ttfb: [], lcp: [], cls: [], inp: [], fcp: [], errors: 0, rage: 0, ajax: [], ajaxFail: 0, ph: [], res: new Map(), resN: [], resKb: [], lt: [] }));
      if (e.type === 'page') {
        pv++; pg.views++;
        const d = e.d || {};
        if (e.ms > 0) { pg.load.push(e.ms); all.load.push(e.ms); pg.ttfb.push(d.ttfb || 0); all.ttfb.push(d.ttfb || 0); }
        const sl = slot(e.t);
        if (d.fcp > 0 && !d.soft) { pg.fcp.push(d.fcp); all.fcp.push(d.fcp); sl.fcp.push(d.fcp); }
        if (d.lcp > 0 && !d.soft) { pg.lcp.push(d.lcp); all.lcp.push(d.lcp); sl.lcp.push(d.lcp); }
        if (d.cls != null) { pg.cls.push(d.cls); all.cls.push(d.cls); sl.cls.push(d.cls); }
        if (d.inp > 0) { pg.inp.push(d.inp); all.inp.push(d.inp); sl.inp.push(d.inp); }
        if (d.ph && e.ms > 0) { pg.ph.push(d.ph); all.ph.push(d.ph); pg.resN.push(d.resN || 0); pg.resKb.push(d.resKb || 0); pg.lt.push(d.ltMs || 0); all.lt.push(d.ltMs || 0); }
        for (const r of d.res || []) { const x = of(pg.res, r.n, () => ({ n: r.n, k: r.k, ms: [], kb: 0 })); x.ms.push(r.ms); x.kb = Math.max(x.kb, r.kb); }
      } else if (e.type === 'ajax') {
        pg.ajax.push(e.ms); all.ajax.push(e.ms);
        const c = of(calls, e.name, () => ({ name: e.name, ms: [], fail: 0, status: new Map(), pages: new Map(), linked: 0, ph: [], size: [], sizeMax: 0, cached: 0 }));
        c.ms.push(e.ms);
        if (!e.ok) { c.fail++; pg.ajaxFail++; ajaxFail++; }
        if (e.trace) c.linked++;
        if (e.d && e.d.ph) { c.ph.push(e.d.ph); c.size.push(e.d.size || 0); c.sizeMax = Math.max(c.sizeMax, e.d.size || 0); if (e.d.cached) c.cached++; }
        const st = (e.d && e.d.status) || 0;
        c.status.set(st, (c.status.get(st) || 0) + 1);
        c.pages.set(e.page, (c.pages.get(e.page) || 0) + 1);
      } else if (e.type === 'error') {
        errCount++; pg.errors++;
        if (e.sid) errSessions.add(e.sid);
        const d = e.d || {};
        const x = of(errors, e.name, () => ({ message: e.name, kind: d.kind, count: 0, last: 0, sids: new Set(), pages: new Map(), browsers: new Map(), oss: new Map(), rels: new Map(), bars: new Map(), stack: d.stack, src: d.src, line: d.line, col: d.col, crumbs: d.crumbs || [], rel: d.rel || '' }));
        x.count++;
        if (e.t > x.last) x.last = e.t;
        if (e.sid) x.sids.add(e.sid);
        x.pages.set(e.page, (x.pages.get(e.page) || 0) + 1);
        x.browsers.set(e.browser, (x.browsers.get(e.browser) || 0) + 1);
        x.oss.set(e.os, (x.oss.get(e.os) || 0) + 1);
        if (d.rel) x.rels.set(d.rel, (x.rels.get(d.rel) || 0) + 1);
        const bi = Math.floor((e.t - from) / step); x.bars.set(bi, (x.bars.get(bi) || 0) + 1);
      }
    }
    // 방문(세션) 단위의 숫자와 접속 환경
    const srows = storage.rumSessionRows(name, from, to, 20000);
    const env = { browser: new Map(), os: new Map(), device: new Map(), screen: new Map(), ref: new Map(), net: new Map(), tz: new Map(), rel: new Map(), lang: new Map(), geo: new Map() };
    const bump = (k, v) => env[k].set(v, (env[k].get(v) || 0) + 1);
    const users = new Set();
    let newV = 0, bounce = 0, durSum = 0, pageSum = 0;
    for (const s of srows) {
      bump('browser', (s.browser || '기타') + (s.ver ? ' ' + s.ver : '')); bump('os', s.os || '기타'); bump('device', s.device || '기타');
      if (s.w) bump('screen', `${s.w}×${s.h}`);
      bump('ref', s.ref || '직접 방문');
      if (s.net) bump('net', s.net); if (s.tz) bump('tz', s.tz); if (s.rel) bump('rel', s.rel); if (s.lang) bump('lang', s.lang);
      bump('geo', s.cc ? s.cc + (s.city ? '|' + s.city : '') : '-');
      if (s.usr) users.add(s.usr);
      if (!s.ret) newV++;
      if (s.pages <= 1) bounce++;
      durSum += s.last - s.start; pageSum += s.pages;
    }
    // 답답해서 연달아 누른 자리
    const rages = new Map();
    for (const r of storage.rumRage(name, from, to)) { const x = of(rages, r.name + '|' + r.page, () => ({ name: r.name, page: r.page, count: 0, sids: new Set(), sid: r.sid, last: r.t })); x.count++; x.sids.add(r.sid); }
    const states = errs.of(name), cells = Math.ceil((to - from) / step);
    const phAvg = (list) => (list.length ? [0, 1, 2, 3, 4].map((i) => avg(list.map((p) => p[i] || 0))) : null);
    return {
      from, to, capped: rows.length >= LIMIT,
      visit: { count: srows.length, newV, retV: srows.length - newV, users: users.size, avgDur: srows.length ? durSum / srows.length : 0, avgPages: srows.length ? pageSum / srows.length : 0, bounce: srows.length ? (bounce / srows.length) * 100 : 0 },
      phases: phAvg(all.ph), blocked: avg(all.lt),
      step, vitals: [...slots].sort((a, b) => a[0] - b[0]).map(([i, s]) => ({ t: from + (i + 0.5) * step, lcp: s.lcp.length ? pct(s.lcp, 0.75) : null, inp: s.inp.length ? pct(s.inp, 0.75) : null, cls: s.cls.length ? pct(s.cls, 0.75) : null, fcp: s.fcp.length ? pct(s.fcp, 0.75) : null })),
      rage: [...rages.values()].map((r) => ({ name: r.name, page: r.page, count: r.count, sessions: r.sids.size, sid: r.sid, last: r.last })).sort((a, b) => b.sessions - a.sessions || b.count - a.count).slice(0, 20),
      totals: {
        pv, sessions: sessions.size, loads: all.load.length, load: avg(all.load), loadP75: pct(all.load, 0.75), ttfb: avg(all.ttfb),
        lcp: pct(all.lcp, 0.75), cls: pct(all.cls, 0.75), inp: pct(all.inp, 0.75), inpN: all.inp.length, fcp: pct(all.fcp, 0.75), ttfbP75: pct(all.ttfb, 0.75),
        errors: errCount, errSessions: errSessions.size, ajax: all.ajax.length, ajaxFail, ajaxAvg: avg(all.ajax), ajaxP95: pct(all.ajax, 0.95),
      },
      pages: [...pages.values()]
        .map((p) => ({ page: p.page, views: p.views, loads: p.load.length, load: avg(p.load), ttfb: avg(p.ttfb), lcp: pct(p.lcp, 0.75), cls: pct(p.cls, 0.75), inp: pct(p.inp, 0.75), fcp: pct(p.fcp, 0.75), errors: p.errors, ajax: p.ajax.length, ajaxAvg: avg(p.ajax), ajaxFail: p.ajaxFail,
          ph: phAvg(p.ph), resN: avg(p.resN), resKb: avg(p.resKb), blocked: avg(p.lt),
          res: [...p.res.values()].map((r) => ({ n: r.n, k: r.k, count: r.ms.length, ms: avg(r.ms), kb: r.kb })).sort((a, b) => b.ms - a.ms).slice(0, 8) }))
        .sort((a, b) => b.views - a.views || b.ajax - a.ajax)
        .slice(0, 100),
      ajax: [...calls.values()]
        .map((c) => ({ name: c.name, count: c.ms.length, total: c.ms.reduce((a, b) => a + b, 0), avg: avg(c.ms), p95: pct(c.ms, 0.95), max: Math.max(...c.ms), fail: c.fail, linked: c.linked, ph: c.ph.length ? [0, 1, 2].map((i) => avg(c.ph.map((p) => p[i] || 0))) : null, size: c.size.length ? avg(c.size) : null, sizeMax: c.sizeMax, cached: c.cached, status: top(c.status, 5), pages: top(c.pages, 3) }))
        .sort((a, b) => b.total - a.total)
        .slice(0, 100),
      errors: [...errors.values()]
        .map((x) => ({ message: x.message, kind: x.kind, count: x.count, last: x.last, sessions: x.sids.size, pages: top(x.pages, 3), browsers: top(x.browsers, 4), oss: top(x.oss, 4), rels: top(x.rels, 4), bars: Array.from({ length: cells }, (_, i) => x.bars.get(i) || 0), ...states(x.message), stack: x.stack, src: x.src, line: x.line, col: x.col, crumbs: x.crumbs, orig: sm ? sm.resolveError(name, { stack: x.stack, src: x.src, line: x.line, col: x.col, rel: x.rel }) : null }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 100),
      maps: sm ? sm.list(name).length : 0,
      env: Object.fromEntries(Object.entries(env).map(([k, m]) => [k, top(m, k === 'geo' ? 12 : 6)])),
    };
  }

  // 한 항목의 낱개 기록 (느린 순 또는 최근 순)
  const mark = (app, name, state, who) => errs.mark(app, name, state, who);
  function list(name, from, to, { type, item, sort }) {
    storage.flush();
    return storage.rumList(name, from, to, type, item, sort === 'recent' ? 'recent' : 'slow', 40);
  }

  // 방문 목록과 방문 한 건의 흐름
  const shapeSession = (s) => s && ({ sid: s.sid, start: s.start, last: s.last, user: s.usr, ret: !!s.ret, browser: s.browser, ver: s.ver, os: s.os, device: s.device, w: s.w, h: s.h, lang: s.lang, net: s.net, ref: s.ref, tz: s.tz, rel: s.rel, cc: s.cc || '', city: s.city || '',
    entry: s.entry_page, exit: s.exit_page, pages: s.pages, ajax: s.ajax, ajaxFail: s.ajax_fail, errors: s.errors, actions: s.actions, rage: s.rage || 0, live: (webs.get(s.app) || { live: new Map() }).live.get(s.sid) >= Date.now() - 90000 });
  function sessions(name, from, to, { q, only, sort, page, cc }) {
    storage.flush();
    const SIZE = 30;
    const r = storage.rumSessionList(name, from, to, { q: cut(q, 80), only, sort, cc: /^([A-Z]{2}|LAN|-)$/.test(cc || '') ? cc : '', limit: SIZE, offset: Math.max(0, (page | 0)) * SIZE });
    const rec = new Map(storage.replaySids(name, r.rows.map((x) => x.sid)).map((x) => [x.sid, x.size]));
    return { total: r.total, withErr: r.withErr, withUser: r.withUser, size: SIZE, rows: r.rows.map((x) => ({ ...shapeSession(x), replay: rec.get(x.sid) || 0 })) };
  }
  function session(name, sid) {
    storage.flush();
    const s = storage.rumSessionOne(name, sid);
    if (!s) return null;
    const MAX = 3000;
    const events = storage.rumSessionEvents(name, sid, MAX);
    if (sm) for (const e of events) if (e.type === 'error') { const o = sm.resolveError(name, { ...e.d, rel: (e.d && e.d.rel) || s.rel }); if (o) e.orig = o; }
    return { session: shapeSession(s), events, capped: events.length >= MAX, replay: storage.replaySize(name, sid) };
  }

  return {
    drop(name) { webs.delete(name); },
    accept,
    tick,
    summary,
    list,
    sessions,
    session,
    replay,
    paths,
    releases,
    traffic: () => ({ seen: [...traffic.seen].map(([o, x]) => ({ origin: o, ...x })), rejected: [...traffic.rejected].map(([o, x]) => ({ origin: o, ...x })) }),
    mark,
    has: (name) => webs.has(name),
    snapshot: () => Object.fromEntries([...webs].map(([n, w]) => [n, { stats: w.stats }])),
  };
};

module.exports.parseUa = parseUa;
