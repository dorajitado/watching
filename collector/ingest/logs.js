// 로그: 서버의 로그 파일(서버 에이전트가 읽어 보냄)과 애플리케이션이 찍은 로그(자동 부착 에이전트가 보냄)를
// 모아 저장하고, 검색하고, 정해 둔 문자열이 나오면 알린다.
//  - 애플리케이션 로그에는 그 줄을 남긴 요청(트랜잭션) 번호가 붙어, 요청 상세에서 바로 볼 수 있다.
//  - 웹 요청 기록(접속 로그)인 줄은 주소 · 응답 코드 · 걸린 시간을 따로 뽑아 web_hits 에 두고, 등급도 응답 코드로 정한다 (access.js).
//  - 보관: 기본 3일(관리 → 수집 서버에서 바꾼다), 전체 100만 줄까지. 한 줄은 2,000자까지.
const crypto = require('node:crypto');

const F = require('./logfields');
const W = require('./access');
const { hide, hideDeep } = require('../core/secrets');
const MAX_ROWS = 1000000;
const MAX_LINE = 8000; // 여러 줄로 묶인 예외 스택까지 담는다
const LEVELS = ['error', 'warn', 'info', 'debug'];
const ALERT_LEVELS = ['warning', 'serious', 'critical'];

module.exports = function createLogs({ storage, setAlert, txFind }) {
  const db = storage.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, t REAL, kind TEXT, name TEXT, src TEXT, lv TEXT, tx TEXT, msg TEXT);
    CREATE INDEX IF NOT EXISTS logs_i ON logs (kind, name, t);
    CREATE INDEX IF NOT EXISTS logs_t ON logs (t);
    CREATE INDEX IF NOT EXISTS logs_tx ON logs (tx) WHERE tx IS NOT NULL;
    CREATE TABLE IF NOT EXISTS web_hits (id INTEGER PRIMARY KEY, t REAL, kind TEXT, name TEXT, src TEXT, st INTEGER, method TEXT, route TEXT, ms REAL);
    CREATE INDEX IF NOT EXISTS web_hits_i ON web_hits (kind, name, t);
  `);
  const insHit = db.prepare('INSERT OR REPLACE INTO web_hits VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const delHit = db.prepare('DELETE FROM web_hits WHERE id = ?'), setLv = db.prepare('UPDATE logs SET lv = ? WHERE id = ?');

  // ---------- 다른 대상의 화면에 이어 둔 로그 ----------
  // links: [{ mw: 이어 둔 미들웨어, kind, name, src(파일. * 를 쓸 수 있다), format, map }]. 형식은 그 파일을 읽는 모든 곳에서 함께 쓴다
  let links = [];
  const plans = new Map(); // 대상 + 파일 → { how: 읽는 방법, mws: 이어 둔 미들웨어들 }
  const glob = (p) => { const re = new RegExp('^' + p.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 's'); return (v) => re.test(v); };
  const howOf = (l) => { let c = null; if (l.format) { try { c = W.compile(l.format); } catch { /* 저장할 때 걸러진다 */ } } return c || l.map ? { ...(c || {}), map: l.map } : null; };
  const PLAIN = { how: null, mws: [] };
  function planOf(kind, name, src) {
    if (!links.length) return PLAIN;
    const key = `${kind}|${name}|${src}`;
    let p = plans.get(key);
    if (!p) {
      const mine = links.filter((l) => l.kind === kind && l.name === name && l.fits(src));
      if (plans.size > 2000) plans.clear();
      plans.set(key, (p = mine.length ? { how: (mine.find((l) => l.how) || {}).how || null, mws: [...new Set(mine.map((l) => l.mw))] } : PLAIN));
    }
    return p;
  }
  const WEBBY = /[1-5]\d\d/; // 응답 코드가 있을 수 없는 줄은 풀어 보지 않는다
  const webOf = (msg, how) => (WEBBY.test(msg) ? W.read(msg, how) : null);
  // 등급은 응답 코드로 정한다. 줄이 스스로 적은 등급이 있거나 애플리케이션이 붙여 보낸 등급이면 그대로 둔다
  const lvOf = (kind, w, lv) => (w && w.a && kind === 'server' && (w.own || !W.saysLevel(w.f)) ? W.levelOf(w.a.status) : lv);
  const putHit = (id, t, kind, name, src, a) => insHit.run(id, t, kind, name, src, a.status, a.method, a.route, a.ms);
  function setLinks(list) {
    const sign = (l) => JSON.stringify([l.kind, l.name, l.src, l.format || '', l.map || null]), had = new Set(links), byKey = new Map(links.map((l) => [l.mw + sign(l), l])), signs = new Set(links.map(sign));
    // 바뀌지 않은 것은 그대로 둔다 (다시 읽던 중이면 끝까지 읽게)
    links = list.map((l) => byKey.get(l.mw + sign(l)) || { ...l, fits: glob(l.src), how: howOf(l) });
    plans.clear();
    return links.filter((l) => !had.has(l) && !signs.has(sign(l)));
  }
  // 새로 잇거나 형식을 바꾸면 이미 받아 둔 줄도 다시 읽는다. 다른 일을 막지 않게 조금씩 나눠 한다
  const REDO = 100000, STEP = 1000;
  let redoing = 0;
  function reread(list) {
    for (const l of list) {
      let before = Number.MAX_SAFE_INTEGER, n = 0;
      const [w, a] = linkSql([l]);
      const next = () => {
        if (!links.includes(l)) { redoing--; return; } // 그사이 또 바꿨다
        const rows = db.prepare(`SELECT id, t, kind, name, src, lv, msg FROM logs WHERE ${w} AND id < ? ORDER BY id DESC LIMIT ${STEP}`).all(...a, before);
        db.exec('BEGIN');
        try {
          for (const r of rows) {
            const web = webOf(r.msg, planOf(r.kind, r.name, r.src).how), lv = lvOf(r.kind, web, r.lv);
            if (web && web.a) putHit(r.id, r.t, r.kind, r.name, r.src, web.a); else delHit.run(r.id);
            if (lv !== r.lv) setLv.run(lv, r.id);
          }
          db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); redoing--; throw e; }
        n += rows.length;
        if (rows.length < STEP || n >= REDO) { redoing--; seen = null; return; }
        before = rows.at(-1).id;
        setTimeout(next, 5).unref();
      };
      redoing++;
      setTimeout(next, 0).unref();
    }
  }
  const globSql = (p) => p.replace(/[[?]/g, '[$&]');
  const linkSql = (list) => (list.length ? [`(${list.map((l) => (l.src.includes('*') ? '(kind = ? AND name = ? AND src GLOB ?)' : '(kind = ? AND name = ? AND src = ?)')).join(' OR ')})`, list.flatMap((l) => [l.kind, l.name, l.src.includes('*') ? globSql(l.src) : l.src])] : ['0', []]);

  // 지금까지 로그를 보내 온 파일들: 화면에서 고를 수 있게
  let seen = null;
  function sources() {
    if (!seen) {
      seen = new Map(db.prepare('SELECT kind, name, src, COUNT(*) AS n, MAX(t) AS last FROM logs GROUP BY kind, name, src').all().map((r) => [`${r.kind}|${r.name}|${r.src}`, { ...r, web: 0 }]));
      for (const r of db.prepare('SELECT kind, name, src, COUNT(*) AS n FROM web_hits GROUP BY kind, name, src').all()) { const s = seen.get(`${r.kind}|${r.name}|${r.src}`); if (s) s.web = r.n; }
    }
    return [...seen.values()].filter((s) => Date.now() - s.last < storage.keepLogMs);
  }
  const ins = db.prepare('INSERT INTO logs (t, kind, name, src, lv, tx, msg) VALUES (?, ?, ?, ?, ?, ?, ?)');

  // ---------- 패턴 알림 ----------
  const cleanRules = (list) =>
    (Array.isArray(list) ? list : []).slice(0, 30).map((r) => {
      const pattern = String((r && r.pattern) || '').replace(/[\u0000-\u001f]/g, '').slice(0, 200);
      const regex = !!(r && r.regex);
      if (!pattern) return null;
      if (regex) { try { new RegExp(pattern, 'i'); } catch { return null; } }
      return {
        id: typeof r.id === 'string' && /^[a-f0-9]{10}$/.test(r.id) ? r.id : crypto.randomBytes(5).toString('hex'),
        name: String(r.name || pattern).replace(/[\u0000-\u001f]/g, '').slice(0, 60),
        pattern,
        regex,
        level: ALERT_LEVELS.includes(r.level) ? r.level : 'serious',
        kind: ['app', 'server', 'mw'].includes(r.kind) ? r.kind : '', // 비어 있으면 모든 대상
        target: String(r.target || '').slice(0, 100),
        on: r.on !== false,
      };
    }).filter(Boolean);
  let rules = cleanRules(storage.getSetting('logRules'));
  let matchers = [];
  const compile = () => {
    matchers = rules.filter((r) => r.on).map((r) => {
      const re = r.regex ? new RegExp(r.pattern, 'i') : null;
      const low = r.pattern.toLowerCase();
      return { r, test: (msg) => (re ? re.test(msg) : msg.toLowerCase().includes(low)) };
    });
  };
  compile();
  // 규칙·대상별: 마지막으로 걸린 시각과 최근 1분 동안 걸린 횟수
  const hits = new Map();
  const fits = (r, kind, name) => !(r.kind ? r.kind !== kind : kind === 'mw') && (!r.target || r.target === name);
  const check = (kind, name, line) => {
    for (const m of matchers) {
      if (!fits(m.r, kind, name)) continue;
      if (!m.test(line.msg)) continue;
      const key = `log:${m.r.id}:${kind}:${name}`;
      const h = hits.get(key) || { n: 0, first: Date.now(), rule: m.r, kind, name };
      h.n++;
      h.last = Date.now();
      h.sample = line.msg.slice(0, 160);
      hits.set(key, h);
      setAlert(key, true, m.r.level, `로그 패턴 "${m.r.name}"`, h.sample, { kind, name });
    }
  };
  // 1분 동안 다시 나오지 않으면 해소로 본다
  setInterval(() => {
    for (const [key, h] of hits) {
      if (Date.now() - h.last < 60000) continue;
      setAlert(key, false, h.rule.level, `로그 패턴 "${h.rule.name}"`, `1분 동안 다시 나오지 않음 (그동안 ${h.n}줄)`, { kind: h.kind, name: h.name });
      hits.delete(key);
    }
  }, 5000).unref();

  // ---------- 받기 ----------
  // 한 대상이 로그를 쏟아내도 저장소가 넘치지 않게 10초에 3,000줄까지만 받는다
  const quota = new Map();
  const dropped = new Map();
  // 로그 파일의 줄에 요청 번호(12자리)나 추적 번호(32자리)가 찍혀 있으면 그 요청과 잇는다.
  // 애플리케이션이 로그에 번호를 찍어야 한다: Node.js 자동 부착에서는 globalThis.watchingTxId() 가 지금 요청의 번호를 돌려준다.
  const findTx = (msg) => {
    if (!txFind) return null;
    const m = String(msg).match(/\b[a-f0-9]{32}\b|\b[a-f0-9]{12}\b/g);
    if (!m) return null;
    for (const tok of m.slice(0, 6)) { const id = txFind(tok); if (id) return id; }
    return null;
  };
  function ingest(kind, name, lines) {
    if (!Array.isArray(lines) || !lines.length) return 0;
    const now = Date.now();
    let q = quota.get(`${kind}:${name}`);
    if (!q || now - q.t > 10000) quota.set(`${kind}:${name}`, (q = { t: now, n: 0 }));
    let saved = 0;
    db.exec('BEGIN');
    try {
      for (const l of lines.slice(0, 1000)) {
        if (!l || typeof l.msg !== 'string' || !l.msg.trim()) continue;
        if (q.n >= 3000) { dropped.set(`${kind}:${name}`, (dropped.get(`${kind}:${name}`) || 0) + 1); continue; }
        q.n++;
        const line = {
          t: Number.isFinite(l.t) && l.t - now < 60000 && now - l.t < 86400000 ? Math.min(l.t, now) : now,
          src: String(l.src || '').slice(0, 200),
          lv: LEVELS.includes(l.lv) ? l.lv : 'info',
          tx: typeof l.tx === 'string' && /^[a-f0-9]{6,32}$/.test(l.tx) ? l.tx : findTx(l.msg),
          msg: hide(l.msg.replace(/\u0000/g, '').slice(0, MAX_LINE)).slice(0, MAX_LINE), // 저장하기 전에 가린다: 화면 · 알림 · AI 가 모두 이 글을 본다
        };
        const plan = planOf(kind, name, line.src), web = webOf(line.msg, plan.how);
        line.lv = lvOf(kind, web, line.lv);
        const id = Number(ins.run(line.t, kind, name, line.src, line.lv, line.tx, line.msg).lastInsertRowid);
        if (web && web.a) putHit(id, line.t, kind, name, line.src, web.a);
        if (seen) { const k = `${kind}|${name}|${line.src}`, s = seen.get(k) || { kind, name, src: line.src, n: 0, web: 0 }; s.n++; s.last = line.t; if (web && web.a) s.web++; seen.set(k, s); }
        saved++;
        check(kind, name, line);
        for (const m of plan.mws) check('mw', m, line);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return saved;
  }

  // ---------- 찾기 ----------
  // 항목으로 찾기(status:500, ms>=1000)는 줄을 풀어 보아야 안다. 낱말로 먼저 거른 뒤 남은 줄에만 쓴다
  const canField = typeof db.function === 'function';
  if (canField) db.function('logterm', { varargs: false }, (kind, name, src, msg, key, op, v) => (F.match(msg, { key, op, v }, W.read(msg, planOf(kind, name, src).how).f) ? 1 : 0));
  const likeEsc = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);
  function search(p) {
    const where = [];
    const args = [];
    let range = [0, 0];
    if (p.tx) { where.push('tx = ?'); args.push(String(p.tx)); }
    else {
      // links: 이어 둔 파일들에서 / targets: 여러 대상을 한 번에 (볼 수 있는 것만 넘어온다). null 이면 전부
      if (p.links) { const [w, a] = linkSql(p.links); where.push(w); args.push(...a); }
      else if (p.targets === undefined) { where.push('kind = ? AND name = ?'); args.push(String(p.kind), String(p.name)); }
      else if (p.targets) { const ts = p.targets.slice(0, 400); where.push(ts.length ? `(kind, name) IN (VALUES ${ts.map(() => '(?, ?)').join(', ')})` : '0'); for (const [k, n] of ts) args.push(k, n); }
      range = [Number(p.from) || Date.now() - 900000, Number(p.to) || Date.now()];
      where.push('t >= ? AND t <= ?'); args.push(...range);
    }
    const all = [where.join(' AND '), [...args]]; // 찾을 말로 거르기 전
    if (LEVELS.includes(p.lv)) { where.push('lv = ?'); args.push(p.lv); }
    else if (p.lv === 'warn+') where.push("lv IN ('error', 'warn')");
    if (p.src) { where.push('src = ?'); args.push(String(p.src)); }
    // 띄어 쓴 낱말은 모두 들어 있어야 한다. 큰따옴표로 묶으면 그대로 찾는다.
    for (const w of (String(p.q || '').slice(0, 200).match(/-?[\w.\-]+(?:>=|<=|[><:=])"[^"]+"|"[^"]+"|\S+/g) || []).slice(0, 6)) {
      const f = canField && !w.startsWith('"') ? F.term(w) : null;
      if (f) { // 항목이 없는 줄에서도 적은 그대로 찾을 수 있게, "이름:값" 이라는 글자가 있는 줄도 함께 찾는다
        const plain = !f.not && f.op === ':' ? "msg LIKE ? ESCAPE '\\' OR " : '';
        where.push(f.not ? `NOT (msg LIKE ? ESCAPE '\\' AND logterm(kind, name, src, msg, ?, ?, ?))` : `(${plain}(msg LIKE ? ESCAPE '\\' AND logterm(kind, name, src, msg, ?, ?, ?)))`);
        if (plain) args.push(`%${likeEsc(w.replace(/"/g, ''))}%`);
        // 접속 기록의 항목 이름(status 등)은 줄에 글자로 없으므로, 값이 정확할 때는 값으로 · 아니면 거르지 않는다
        args.push(f.op === ':' && !f.v.endsWith('*') && !/^(route|ms)$/i.test(f.key) ? `%${likeEsc(f.v)}%` : links.length || /^(status|bytes|ip|path|route|method|user|agent|referer|ms)$/i.test(f.key) ? '%' : `%${likeEsc(f.key.split('.').pop())}%`, f.key, f.op, f.v);
        continue;
      }
      const neg = w.startsWith('-') && w.length > 1;
      where.push(`msg ${neg ? 'NOT ' : ''}LIKE ? ESCAPE '\\'`);
      args.push(`%${likeEsc((neg ? w.slice(1) : w).replace(/^"|"$/g, ''))}%`);
    }
    const Q = where.join(' AND ');
    const limit = Math.min(500, Math.max(1, Math.round(Number(p.limit)) || 200));
    const before = Math.max(0, Math.round(Number(p.before)) || 0);
    const rows = db.prepare(`SELECT id, t, src, lv, tx, msg, kind, name FROM logs WHERE ${Q}${before ? ' AND id < ?' : ''} ORDER BY id DESC LIMIT ?`).all(...args, ...(before ? [before] : []), limit);
    if (p.tx) return { rows: rows.reverse(), total: rows.length };
    for (const r of rows) { r.msg = hide(r.msg); const { f, a } = W.read(r.msg, planOf(r.kind, r.name, r.src).how); if (a && a.route === a.path) delete f.route; if (Object.keys(f).length) r.f = f; if (a) r.web = 1; }
    const [from, to] = range;
    // by: 이 항목의 값이 무엇이 많은지 (조건에 맞는 최근 2만 줄에서)
    if (p.by) {
      const by = new Map(); let n = 0, num = 0, sum = 0, max = -Infinity;
      for (const r of db.prepare(`SELECT kind, name, src, msg FROM logs WHERE ${Q} ORDER BY id DESC LIMIT 20000`).iterate(...args)) {
        n++;
        const v = F.pick(W.read(hide(r.msg), planOf(r.kind, r.name, r.src).how).f, String(p.by)); if (v == null) continue;
        by.set(v, (by.get(v) || 0) + 1);
        if (typeof v === 'number') { num++; sum += v; if (v > max) max = v; }
      }
      const has = [...by.values()].reduce((a, b) => a + b, 0);
      return { by: String(p.by), seen: n, has, kinds: by.size, num: num && num === has ? { avg: sum / num, max } : null, top: [...by].sort((a, b) => b[1] - a[1]).slice(0, 20) };
    }
    const step = Math.max(1000, Math.ceil((to - from) / 60 / 1000) * 1000);
    const hist = db.prepare(`SELECT CAST((t - ?) / ? AS INTEGER) AS b, lv, COUNT(*) AS n FROM logs WHERE ${Q} GROUP BY b, lv`).all(from, step, ...args);
    const total = hist.reduce((a, h) => a + h.n, 0);
    const srcs = p.targets !== undefined ? [] : db.prepare(`SELECT src, COUNT(*) AS n FROM logs WHERE ${all[0]} GROUP BY src ORDER BY n DESC LIMIT 30`).all(...all[1]);
    const names = p.targets === undefined ? undefined : db.prepare(`SELECT kind, name, COUNT(*) AS n, SUM(lv = 'error') AS err FROM logs WHERE ${Q} GROUP BY kind, name ORDER BY n DESC LIMIT 50`).all(...args);
    return { rows, total, from, to, step, hist, srcs, names, dropped: droppedOf(p.links || [p]) };
  }
  const droppedOf = (list) => [...new Set(list.map((l) => `${l.kind}:${l.name}`))].reduce((n, k) => n + (dropped.get(k) || 0), 0);

  // ---------- 웹 요청 합계 ----------
  // 이어 둔 파일들에서: 요청 수 · 실패 · 시간대별 · 주소별 (에러 많은 순 · 느린 순 · 많이 온 순), 그리고 접속 기록이 아닌 에러 줄
  const SORT = { err: ['HAVING e5 + e4 > 0', 'e5 DESC, e4 DESC, n DESC'], slow: ['HAVING ms IS NOT NULL', 'ms DESC'], many: ['', 'n DESC'] };
  function web(list, from, to, sort) {
    const [w, a] = linkSql(list), Q = `${w} AND t >= ? AND t <= ?`, args = [...a, from, to];
    const SUMS = 'COUNT(*) AS n, COALESCE(SUM(st >= 500), 0) AS e5, COALESCE(SUM(st >= 400 AND st < 500), 0) AS e4';
    const step = Math.max(1000, Math.ceil((to - from) / 60 / 1000) * 1000);
    const sum = db.prepare(`SELECT ${SUMS}, AVG(ms) AS ms, COUNT(ms) AS timed FROM web_hits WHERE ${Q}`).get(...args);
    const hist = sum.n ? db.prepare(`SELECT CAST((t - ?) / ? AS INTEGER) AS b, ${SUMS} FROM web_hits WHERE ${Q} GROUP BY b`).all(from, step, ...args) : [];
    const [having, order] = SORT[sort] || SORT.err;
    const top = sum.n ? db.prepare(`SELECT method, route, ${SUMS}, AVG(ms) AS ms, MAX(ms) AS mx, MAX(CASE WHEN st >= 500 THEN id END) AS bad, MAX(CASE WHEN st >= 400 THEN id END) AS odd, MAX(id) AS last FROM web_hits WHERE ${Q} GROUP BY method, route ${having} ORDER BY ${order} LIMIT 10`).all(...args) : [];
    const codes = db.prepare(`SELECT st, COUNT(*) AS n FROM web_hits WHERE ${Q} AND method = ? AND route = ? AND st >= 400 GROUP BY st ORDER BY st >= 500 DESC, n DESC LIMIT 4`);
    for (const x of top) x.codes = x.e4 + x.e5 ? codes.all(...args, x.method, x.route).map((c) => [c.st, c.n]) : [];
    const errs = db.prepare(`SELECT id, t, src, lv, msg, kind, name FROM logs WHERE ${Q} AND lv = 'error' AND NOT EXISTS (SELECT 1 FROM web_hits h WHERE h.id = logs.id) ORDER BY id DESC LIMIT 5`).all(...args);
    const any = sum.n > 0 || list.some((l) => { const [w1, a1] = linkSql([l]); return db.prepare(`SELECT 1 AS x FROM web_hits WHERE ${w1} LIMIT 1`).get(...a1); });
    return { from, to, step, sum, hist, top, errs, any, busy: redoing > 0, dropped: droppedOf(list) };
  }

  // 방금까지의 응답 수와 5xx 수 (알림에 쓴다)
  const webRate = (list, from) => { const [w, a] = linkSql(list); return db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(st >= 500), 0) AS e5 FROM web_hits WHERE ${w} AND t >= ?`).get(...a, from); };

  // 형식 확인: 저장하지 않고, 받아 둔 최근 줄을 그 형식으로 읽어 본다
  function tryFormat(l) {
    let how;
    try { how = l.format ? W.compile(l.format) : {}; } catch (e) { return { ok: false, error: e.message }; }
    const [w, a] = linkSql([l]), rows = db.prepare(`SELECT msg FROM logs WHERE ${w} ORDER BY id DESC LIMIT 200`).all(...a);
    if (!rows.length) return { ok: false, error: '이 파일에서 받은 줄이 아직 없습니다' };
    const got = rows.map((r) => W.read(r.msg, { ...how, map: l.map })), web = got.filter((x) => x.a), keys = new Map();
    for (const g of got) for (const k of Object.keys(g.f)) keys.set(k, (keys.get(k) || 0) + 1);
    return { ok: web.length > 0, seen: rows.length, web: web.length, own: l.format ? got.filter((x) => x.own).length : null, timed: web.filter((x) => x.a.ms != null).length, keys: [...keys].sort((x, y) => y[1] - x[1]).slice(0, 40).map((x) => x[0]), rows: web.slice(0, 3).map((x) => x.a), line: rows[0].msg.slice(0, 500), ...(web.length ? {} : { error: '응답 코드와 주소를 찾지 못했습니다. 접속 기록이 맞다면 아래에서 형식이나 항목을 정해 주세요' }) };
  }
  const cleanMap = (m) => { const o = {}; for (const k of ['status', 'path', 'ms']) if (m && typeof m[k] === 'string' && m[k].trim()) o[k] = m[k].trim().slice(0, 60); if (o.ms && W.UNITS.includes(m.unit)) o.unit = m.unit; return Object.keys(o).length ? o : null; };
  // 화면에서 온 이음 하나 → 다듬은 것 또는 { error }
  function cleanLink(l) {
    if (!l || !['server', 'app'].includes(l.kind) || typeof l.name !== 'string' || !l.name || typeof l.src !== 'string') return { error: '어느 로그 파일인지 고르세요' };
    const format = String(l.format || '').trim().slice(0, 4000);
    if (format) { try { W.compile(format); } catch (e) { return { error: e.message }; } }
    return { kind: l.kind, name: l.name.slice(0, 100), src: l.src.replace(/[\u0000-\u001f]/g, '').slice(0, 200), format, map: cleanMap(l.map) };
  }

  const one = (id) => { const r = db.prepare('SELECT id, t, src, lv, tx, msg, kind, name FROM logs WHERE id = ?').get(id); if (r) r.a = W.read(r.msg, planOf(r.kind, r.name, r.src).how).a; return r || null; };

  // 한 줄의 앞뒤: 같은 대상 · 같은 파일에서 그 줄 전후로 남은 것
  function around(id, n = 30) {
    const me = db.prepare('SELECT id, t, src, lv, tx, msg, kind, name FROM logs WHERE id = ?').get(id);
    if (!me) return null;
    const get = (cmp, dir) => db.prepare(`SELECT id, t, src, lv, tx, msg, kind, name FROM logs WHERE kind = ? AND name = ? AND src IS ? AND id ${cmp} ? ORDER BY id ${dir} LIMIT ?`).all(me.kind, me.name, me.src, id, n);
    return { me, rows: [...get('<', 'DESC').reverse(), me, ...get('>', 'ASC')] };
  }

  setInterval(() => {
    for (const t of ['logs', 'web_hits']) storage.purgeOld(t, ['kind', 'name'], 't', Date.now() - storage.keepLogMs);
    seen = null;
    const max = db.prepare('SELECT MAX(id) AS m FROM logs').get().m || 0;
    if (max > MAX_ROWS) for (const t of ['logs', 'web_hits']) db.prepare(`DELETE FROM ${t} WHERE id <= ?`).run(max - MAX_ROWS);
  }, 600000).unref();

  return {
    ingest,
    setLinks: (list) => reread(setLinks(list)),
    startLinks: setLinks, // 켤 때: 이미 읽어 둔 것이므로 다시 읽지 않는다
    // 가리기 전에 저장한 줄이 있을 수 있어 읽을 때 한 번 더 가린다
    web: (...a) => hideDeep(web(...a), false), tryFormat: (...a) => hideDeep(tryFormat(...a), false), one: (id) => hideDeep(one(id), false),
    sources, webRate, cleanLink,
    forget: () => { seen = null; },
    around: (...a) => hideDeep(around(...a), false),
    search: (p) => hideDeep(search(p), false),
    rulesOf: (kind, name) => rules.filter((r) => fits(r, kind, name)).map((r) => ({ name: r.name, pattern: r.pattern, regex: r.regex, level: r.level, on: r.on, own: !!r.target })),
    rules: () => rules.map((r) => ({ ...r, firing: [...hits.entries()].filter(([k]) => k.startsWith(`log:${r.id}:`)).map(([, h]) => ({ kind: h.kind, name: h.name, n: h.n, sample: h.sample })) })),
    setRules(list) {
      const next = cleanRules(list);
      // 지운 규칙이 "발생 중"으로 남지 않게 해소시킨다
      for (const [key, h] of hits) {
        if (next.some((r) => r.id === h.rule.id && r.on)) continue;
        setAlert(key, false, h.rule.level, `로그 패턴 "${h.rule.name}"`, '규칙이 꺼지거나 지워짐', { kind: h.kind, name: h.name });
        hits.delete(key);
      }
      rules = next;
      storage.setSetting('logRules', rules);
      compile();
    },
    has: (kind, name) => !!db.prepare('SELECT 1 AS x FROM logs WHERE kind = ? AND name = ? LIMIT 1').get(kind, name),
  };
};
