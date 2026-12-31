// 로그: 서버의 로그 파일(서버 에이전트가 읽어 보냄)과 애플리케이션이 찍은 로그(자동 부착 에이전트가 보냄)를
// 모아 저장하고, 검색하고, 정해 둔 문자열이 나오면 알린다.
//  - 애플리케이션 로그에는 그 줄을 남긴 요청(트랜잭션) 번호가 붙어, 요청 상세에서 바로 볼 수 있다.
//  - 보관: 기본 3일(관리 → 수집 서버에서 바꾼다), 전체 100만 줄까지. 한 줄은 2,000자까지.
const crypto = require('node:crypto');

const F = require('./logfields');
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
  `);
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
        kind: ['app', 'server'].includes(r.kind) ? r.kind : '', // 비어 있으면 모든 대상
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
  const check = (kind, name, line) => {
    for (const m of matchers) {
      if ((m.r.kind && m.r.kind !== kind) || (m.r.target && m.r.target !== name)) continue;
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
          msg: l.msg.replace(/\u0000/g, '').slice(0, MAX_LINE),
        };
        ins.run(line.t, kind, name, line.src, line.lv, line.tx, line.msg);
        saved++;
        check(kind, name, line);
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
  if (canField) db.function('logterm', { deterministic: true, varargs: false }, (msg, key, op, v) => (F.match(msg, { key, op, v }) ? 1 : 0));
  const likeEsc = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);
  function search(p) {
    const where = [];
    const args = [];
    let range = [0, 0];
    if (p.tx) { where.push('tx = ?'); args.push(String(p.tx)); }
    else {
      // targets: 여러 대상을 한 번에 (볼 수 있는 것만 넘어온다). null 이면 전부
      if (p.targets === undefined) { where.push('kind = ? AND name = ?'); args.push(String(p.kind), String(p.name)); }
      else if (p.targets) { const ts = p.targets.slice(0, 400); where.push(ts.length ? `(kind, name) IN (VALUES ${ts.map(() => '(?, ?)').join(', ')})` : '0'); for (const [k, n] of ts) args.push(k, n); }
      range = [Number(p.from) || Date.now() - 900000, Number(p.to) || Date.now()];
      where.push('t >= ? AND t <= ?'); args.push(...range);
    }
    if (LEVELS.includes(p.lv)) { where.push('lv = ?'); args.push(p.lv); }
    else if (p.lv === 'warn+') where.push("lv IN ('error', 'warn')");
    if (p.src) { where.push('src = ?'); args.push(String(p.src)); }
    // 띄어 쓴 낱말은 모두 들어 있어야 한다. 큰따옴표로 묶으면 그대로 찾는다.
    for (const w of (String(p.q || '').slice(0, 200).match(/-?[\w.\-]+(?:>=|<=|[><:=])"[^"]+"|"[^"]+"|\S+/g) || []).slice(0, 6)) {
      const f = canField && !w.startsWith('"') ? F.term(w) : null;
      if (f) { // 항목이 없는 줄에서도 적은 그대로 찾을 수 있게, "이름:값" 이라는 글자가 있는 줄도 함께 찾는다
        const plain = !f.not && f.op === ':' ? "msg LIKE ? ESCAPE '\\' OR " : '';
        where.push(f.not ? `NOT (msg LIKE ? ESCAPE '\\' AND logterm(msg, ?, ?, ?))` : `(${plain}(msg LIKE ? ESCAPE '\\' AND logterm(msg, ?, ?, ?)))`);
        if (plain) args.push(`%${likeEsc(w.replace(/"/g, ''))}%`);
        // 접속 기록의 항목 이름(status 등)은 줄에 글자로 없으므로, 값이 정확할 때는 값으로 · 아니면 거르지 않는다
        args.push(f.op === ':' && !f.v.endsWith('*') ? `%${likeEsc(f.v)}%` : /^(status|bytes|ip|path|method|user|agent|referer)$/i.test(f.key) ? '%' : `%${likeEsc(f.key.split('.').pop())}%`, f.key, f.op, f.v);
        continue;
      }
      const neg = w.startsWith('-') && w.length > 1;
      where.push(`msg ${neg ? 'NOT ' : ''}LIKE ? ESCAPE '\\'`);
      args.push(`%${likeEsc((neg ? w.slice(1) : w).replace(/^"|"$/g, ''))}%`);
    }
    const W = where.join(' AND ');
    const limit = Math.min(500, Math.max(1, Math.round(Number(p.limit)) || 200));
    const before = Math.max(0, Math.round(Number(p.before)) || 0);
    const rows = db.prepare(`SELECT id, t, src, lv, tx, msg, kind, name FROM logs WHERE ${W}${before ? ' AND id < ?' : ''} ORDER BY id DESC LIMIT ?`).all(...args, ...(before ? [before] : []), limit);
    if (p.tx) return { rows: rows.reverse(), total: rows.length };
    for (const r of rows) { const f = F.fieldsOf(r.msg); if (Object.keys(f).length) r.f = f; }
    const [from, to] = range;
    // by: 이 항목의 값이 무엇이 많은지 (조건에 맞는 최근 2만 줄에서)
    if (p.by) {
      const by = new Map(); let n = 0, num = 0, sum = 0, max = -Infinity;
      for (const r of db.prepare(`SELECT msg FROM logs WHERE ${W} ORDER BY id DESC LIMIT 20000`).iterate(...args)) {
        n++;
        const v = F.pick(F.fieldsOf(r.msg), String(p.by)); if (v == null) continue;
        by.set(v, (by.get(v) || 0) + 1);
        if (typeof v === 'number') { num++; sum += v; if (v > max) max = v; }
      }
      const has = [...by.values()].reduce((a, b) => a + b, 0);
      return { by: String(p.by), seen: n, has, kinds: by.size, num: num && num === has ? { avg: sum / num, max } : null, top: [...by].sort((a, b) => b[1] - a[1]).slice(0, 20) };
    }
    const step = Math.max(1000, Math.ceil((to - from) / 60 / 1000) * 1000);
    const hist = db.prepare(`SELECT CAST((t - ?) / ? AS INTEGER) AS b, lv, COUNT(*) AS n FROM logs WHERE ${W} GROUP BY b, lv`).all(from, step, ...args);
    const total = hist.reduce((a, h) => a + h.n, 0);
    const srcs = p.targets !== undefined ? [] : db.prepare('SELECT src, COUNT(*) AS n FROM logs WHERE kind = ? AND name = ? AND t >= ? AND t <= ? GROUP BY src ORDER BY n DESC LIMIT 30').all(args[0], args[1], from, to);
    const names = p.targets === undefined ? undefined : db.prepare(`SELECT kind, name, COUNT(*) AS n, SUM(lv = 'error') AS err FROM logs WHERE ${W} GROUP BY kind, name ORDER BY n DESC LIMIT 50`).all(...args);
    return { rows, total, from, to, step, hist, srcs, names, dropped: dropped.get(`${p.kind}:${p.name}`) || 0 };
  }

  // 한 줄의 앞뒤: 같은 대상 · 같은 파일에서 그 줄 전후로 남은 것
  function around(id, n = 30) {
    const me = db.prepare('SELECT id, t, src, lv, tx, msg, kind, name FROM logs WHERE id = ?').get(id);
    if (!me) return null;
    const get = (cmp, dir) => db.prepare(`SELECT id, t, src, lv, tx, msg, kind, name FROM logs WHERE kind = ? AND name = ? AND src IS ? AND id ${cmp} ? ORDER BY id ${dir} LIMIT ?`).all(me.kind, me.name, me.src, id, n);
    return { me, rows: [...get('<', 'DESC').reverse(), me, ...get('>', 'ASC')] };
  }

  setInterval(() => {
    storage.purgeOld('logs', ['kind', 'name'], 't', Date.now() - storage.keepLogMs);
    const max = db.prepare('SELECT MAX(id) AS m FROM logs').get().m || 0;
    if (max > MAX_ROWS) db.prepare('DELETE FROM logs WHERE id <= ?').run(max - MAX_ROWS);
  }, 600000).unref();

  return {
    ingest,
    around,
    search,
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
