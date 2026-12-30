// 상시 프로파일링: 에이전트가 평소에도 주기적으로 조금씩 뜬 "어느 함수가 CPU 를 썼나"를 모아 두고,
// 고른 기간의 것을 합쳐 불꽃 그래프(호출 경로별 시간)와 함수 순위로 돌려준다.
//  - 한 번에 받는 것: 호출 경로(바깥 → 안쪽 함수 이름의 줄) 와 그 경로에서 쓴 시간(ms)
//  - 보관: 7일. 한 번에 경로 200개, 경로 하나는 60단계까지.
const KEEP_MS = 7 * 24 * 3600 * 1000;
const MAX_STACKS = 200;
const MAX_DEPTH = 60;
const MAX_FRAME = 200;
const MAX_ROWS_PER_VIEW = 3000;

module.exports = function createProfiles({ storage }) {
  const db = storage.db;
  db.exec('CREATE TABLE IF NOT EXISTS profiles (app TEXT, t REAL, lang TEXT, inst TEXT, sec REAL, total_ms REAL, idle_ms REAL, json TEXT); CREATE INDEX IF NOT EXISTS profiles_i ON profiles (app, t);');
  const ins = db.prepare('INSERT INTO profiles VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const num = (v, max) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0; };
  const frame = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').slice(0, MAX_FRAME);

  // 받은 것을 모양에 맞게 다듬어 저장한다. 저장했으면 true.
  function ingest(app, msg) {
    if (!msg || !Array.isArray(msg.stacks)) return false;
    const stacks = [];
    for (const s of msg.stacks.slice(0, MAX_STACKS)) {
      if (!Array.isArray(s) || !Array.isArray(s[0])) continue;
      const ms = num(s[1], 3600000);
      const f = s[0].slice(-MAX_DEPTH).map(frame).filter(Boolean); // 깊으면 안쪽(실제로 시간을 쓴 쪽)을 남긴다
      if (ms && f.length) stacks.push([f, Math.round(ms * 100) / 100]);
    }
    const sec = num(msg.sec, 3600), total = num(msg.totalMs, 86400000);
    if (!sec || (!stacks.length && !total)) return false;
    ins.run(app, Date.now(), msg.lang === 'java' || msg.lang === 'python' ? msg.lang : 'node', frame(msg.inst).slice(0, 80), sec, total, num(msg.idleMs, 86400000), JSON.stringify(stacks));
    return true;
  }

  // 기간 안의 것을 합친다. 호출 경로가 같은 것은 시간을 더한다.
  function view(app, from, to) {
    const rows = db.prepare('SELECT t, lang, sec, total_ms, idle_ms, json FROM profiles WHERE app = ? AND t BETWEEN ? AND ? ORDER BY t DESC LIMIT ?').all(app, from, to, MAX_ROWS_PER_VIEW);
    const merged = new Map();
    let sec = 0, total = 0, idle = 0, lang = '', first = 0, last = 0;
    for (const r of rows) {
      sec += r.sec; total += r.total_ms; idle += r.idle_ms; lang = lang || r.lang;
      last = last || r.t; first = r.t;
      let list = [];
      try { list = JSON.parse(r.json); } catch { /* 깨진 줄은 건너뛴다 */ }
      for (const [f, ms] of list) { const k = f.join('\n'); merged.set(k, (merged.get(k) || 0) + ms); }
    }
    const all = [...merged].sort((a, b) => b[1] - a[1]);
    const busy = all.reduce((a, x) => a + x[1], 0);
    // 함수별: 자기 시간(그 함수 안에서 쓴 시간)과 전체 시간(그 함수가 부른 것까지)
    const self = new Map(), incl = new Map();
    for (const [k, ms] of all) {
      const f = k.split('\n');
      self.set(f[f.length - 1], (self.get(f[f.length - 1]) || 0) + ms);
      for (const name of new Set(f)) incl.set(name, (incl.get(name) || 0) + ms);
    }
    const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, 50).map(([fn, ms]) => ({ fn, self: Math.round(ms * 10) / 10, total: Math.round((incl.get(fn) || 0) * 10) / 10 }));
    return {
      n: rows.length, lang, sec, totalMs: Math.round(total), idleMs: Math.round(idle), busyMs: Math.round(busy), first, last,
      stacks: all.slice(0, 600).map(([k, ms]) => [k.split('\n'), Math.round(ms * 10) / 10]),
      top,
    };
  }

  setInterval(() => { try { db.prepare('DELETE FROM profiles WHERE t < ?').run(Date.now() - KEEP_MS); } catch { /* 다음에 다시 */ } }, 3600000).unref();
  return { ingest, view, drop: (app) => db.prepare('DELETE FROM profiles WHERE app = ?').run(app) };
};
