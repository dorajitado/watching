// 서버의 프로세스 하나하나: 지금의 목록과, 1분마다 남기는 지난 기록 ("그때 CPU 를 쓴 게 무엇이었나").
//  - 에이전트는 바뀌지 않는 것(이름 · 명령 · 사용자 …)을 새로 뜬 것만 보내고, 바뀌는 것(CPU · 메모리 …)은 10초마다 보낸다. 여기서 합친다.
//  - 지난 기록은 1분에 한 번, CPU · 메모리를 많이 쓴 것만 그 1분의 평균으로 남긴다.
const { hideSame } = require('../core/secrets');
const MAX = 600, TOP_CPU = 20, TOP_MEM = 12, MINUTE = 60000;

module.exports = function createProcs({ storage }) {
  const db = storage.db;
  db.exec(`CREATE TABLE IF NOT EXISTS proc_hist (name TEXT, t REAL, n REAL, json TEXT);
    CREATE INDEX IF NOT EXISTS proc_hist_i ON proc_hist (name, t);
    CREATE TABLE IF NOT EXISTS proc_defs (name TEXT, pid INTEGER, start REAL, seen REAL, json TEXT, PRIMARY KEY (name, pid, start));`);
  const insHist = db.prepare('INSERT INTO proc_hist VALUES (?, ?, ?, ?)');
  const insDef = db.prepare('INSERT INTO proc_defs VALUES (?, ?, ?, ?, ?) ON CONFLICT(name, pid, start) DO UPDATE SET seen = excluded.seen, json = excluded.json');
  const now = new Map(); // 서버 → { t, defs: Map(번호 → 고정 정보), rows, acc: Map(번호:시작 → 이번 1분의 합), minute }

  const num = (v, max = 1e15) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0; };
  const orNull = (v, max) => (v == null ? null : num(v, max));
  const str = (v, max) => (typeof v === 'string' && v ? v.replace(/[\u0000-\u001f]/g, ' ').slice(0, max) : undefined);
  const pid = (v) => { const n = Math.round(Number(v)); return n > 0 && n < 4294967296 ? n : 0; };

  const safe = (d) => (d.cmd ? { ...d, cmd: hideSame(d.cmd) } : d); // 예전에 적어 둔 명령
  function cleanDef(d) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
    const id = pid(d.pid);
    if (!id) return null;
    return {
      pid: id, start: Math.round(num(d.start, 1e14)), ppid: pid(d.ppid), name: str(d.name, 200) || '?', user: typeof d.user === 'string' ? d.user.slice(0, 120) : undefined, cmd: hideSame(str(d.cmd, 2000)) || undefined, exe: str(d.exe, 300), cwd: str(d.cwd, 300),
      svc: str(d.svc, 300), ctr: str(d.ctr, 64), ports: Array.isArray(d.ports) ? d.ports.map((p) => Math.round(num(p, 65535))).filter(Boolean).slice(0, 20) : undefined,
    };
  }

  // 에이전트가 보낸 것을 합친다. 예전 에이전트는 이 내용을 보내지 않는다(그때는 아무것도 하지 않는다).
  function take(name, msg, t = Date.now()) {
    if (!Array.isArray(msg.items)) return false;
    let s = now.get(name);
    if (!s) now.set(name, s = { t: 0, defs: new Map(), rows: [], acc: new Map(), minute: 0 });
    for (const d of (Array.isArray(msg.defs) ? msg.defs : []).slice(0, MAX)) { const c = cleanDef(d); if (c) s.defs.set(c.pid, c); }
    const rows = [], alive = new Map(); let lack = 0;
    for (const it of msg.items.slice(0, MAX)) {
      if (!Array.isArray(it)) continue;
      const d = s.defs.get(pid(it[0]));
      if (!d) { lack++; continue; }
      if (alive.has(d.pid)) continue; // 수집 서버가 막 켜졌다: 1분 안에 전체가 다시 온다
      alive.set(d.pid, d);
      rows.push({ ...d, cpu: num(it[1], 100), mem: num(it[2]) * 1024, thr: num(it[3], 1e7), rd: orNull(it[4]), wr: orNull(it[5]), fds: orNull(it[6], 1e9), st: /^[RSDZTIX]$/.test(it[7]) ? it[7] : '', gpu: num(it[8], 100), swap: it[9] == null ? null : num(it[9]) * 1024, conns: num(it[10], 1e7) });
    }
    s.defs = alive; s.rows = rows; s.t = t; s.lack = lack;
    // 1분 동안의 평균을 모아, 분이 바뀌면 남긴다
    const minute = Math.floor(t / MINUTE);
    if (s.minute && minute !== s.minute) keep(name, s);
    s.minute = minute;
    s.acc.n = (s.acc.n || 0) + 1;
    for (const r of rows) {
      const k = r.pid + ':' + r.start, a = s.acc.get(k) || { d: s.defs.get(r.pid), cpu: 0, mem: 0, io: 0 };
      a.cpu += r.cpu; a.mem = Math.max(a.mem, r.mem); a.io += (r.rd || 0) + (r.wr || 0);
      s.acc.set(k, a);
    }
    return true;
  }
  function keep(name, s) {
    const n = s.acc.n || 1, all = [...s.acc.values()], t = (s.minute + 1) * MINUTE;
    s.acc = new Map();
    const pick = new Set([...[...all].sort((a, b) => b.cpu - a.cpu).slice(0, TOP_CPU).filter((a) => a.cpu / n >= 0.05), ...[...all].sort((a, b) => b.mem - a.mem).slice(0, TOP_MEM)]);
    if (!pick.size) return;
    try {
      db.exec('SAVEPOINT procs');
      for (const a of pick) insDef.run(name, a.d.pid, a.d.start, t, JSON.stringify(a.d));
      insHist.run(name, t, all.length, JSON.stringify([...pick].map((a) => [a.d.pid, a.d.start, Math.round((a.cpu / n) * 100) / 100, Math.round(a.mem / 1024), Math.round(a.io / n)])));
      db.exec('RELEASE procs');
    } catch { try { db.exec('ROLLBACK TO procs'); db.exec('RELEASE procs'); } catch { /* 저장 파일이 잠겨 있으면 이 1분은 건너뛴다 */ } }
  }

  const live = (name) => { const s = now.get(name); return s && s.rows.length ? { t: s.t, rows: s.rows, lack: s.lack || 0 } : null; };
  // 그 시각에 돌던 프로세스의 바뀌지 않는 정보. 번호는 다시 쓰이므로 그 시각보다 먼저 뜬 것 가운데 가장 나중 것을 고른다
  const oldDef = db.prepare('SELECT json FROM proc_defs WHERE name = ? AND pid = ? AND start <= ? AND seen >= ? ORDER BY start DESC LIMIT 1');
  function def(name, p, t) {
    const s = now.get(name), d = s && s.defs.get(p);
    if (d && d.start <= t + 5000) return d;
    const r = oldDef.get(name, p, t + 5000, t - 5 * MINUTE);
    return r ? safe(JSON.parse(r.json)) : null;
  }
  // 고른 시각에 가장 가까운 기록 (앞뒤 5분 안). 없으면 그 앞 · 뒤의 기록이 언제인지 알려 준다
  function at(name, t) {
    const a = db.prepare('SELECT * FROM proc_hist WHERE name = ? AND t <= ? ORDER BY t DESC LIMIT 1').get(name, t), b = db.prepare('SELECT * FROM proc_hist WHERE name = ? AND t > ? ORDER BY t LIMIT 1').get(name, t);
    const near = [a, b].filter(Boolean).sort((x, y) => Math.abs(x.t - t) - Math.abs(y.t - t))[0];
    const first = db.prepare('SELECT min(t) AS t FROM proc_hist WHERE name = ?').get(name).t;
    if (!near || Math.abs(near.t - t) > 5 * MINUTE) return { t: 0, rows: [], first, prev: a ? a.t : 0, next: b ? b.t : 0 };
    const def = db.prepare('SELECT json FROM proc_defs WHERE name = ? AND pid = ? AND start = ?');
    const rows = JSON.parse(near.json).map(([p, start, cpu, mem, io]) => { const d = def.get(name, p, start); return { pid: p, start, name: '?', ...(d ? safe(JSON.parse(d.json)) : {}), cpu, mem: mem * 1024, io }; });
    return { t: near.t, n: near.n, rows, first, prev: (db.prepare('SELECT max(t) AS t FROM proc_hist WHERE name = ? AND t < ?').get(name, near.t) || {}).t || 0, next: (db.prepare('SELECT min(t) AS t FROM proc_hist WHERE name = ? AND t > ?').get(name, near.t) || {}).t || 0 };
  }
  // 프로세스 하나의 흐름: 많이 쓴 1분만 남아 있으므로 빈 곳은 "적게 썼다"는 뜻이다
  function trail(name, p, start, from, to) {
    const out = [];
    for (const r of db.prepare('SELECT t, json FROM proc_hist WHERE name = ? AND t BETWEEN ? AND ? ORDER BY t LIMIT 1500').all(name, from, to)) {
      const x = JSON.parse(r.json).find((v) => v[0] === p && v[1] === start);
      out.push(x ? [r.t, x[2], x[3] * 1024, x[4]] : [r.t, null, null, null]);
    }
    return out;
  }
  const purge = () => { const cut = Date.now() - storage.keepMs; storage.purgeOld('proc_hist', ['name'], 't', cut); storage.purgeOld('proc_defs', ['name'], 'seen', cut); };
  setInterval(() => { try { purge(); } catch { /* 다음에 다시 */ } }, 3600000).unref();
  return { take, live, def, at, trail, purge, drop: (name) => now.delete(name) };
};
