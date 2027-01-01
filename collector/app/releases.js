// 배포 버전별 비교(애플리케이션): 에이전트가 알려 준 버전(rel)이 바뀐 시각을 기억해 두고, 바뀌기 전과 후를 같은 길이로 견준다.
//   버전은 실행할 때 WATCHING_RELEASE 로 주거나, 없으면 package.json 의 version 을 쓴다.
module.exports = function createReleases({ storage }) {
  const db = storage.db;
  db.exec('CREATE TABLE IF NOT EXISTS app_rel (name TEXT, rel TEXT, first REAL, last REAL, PRIMARY KEY (name, rel))');
  const up = db.prepare('INSERT INTO app_rel (name, rel, first, last) VALUES (?, ?, ?, ?) ON CONFLICT (name, rel) DO UPDATE SET last = excluded.last');
  const lastSeen = new Map(); // 1초마다 쓰지 않게 30초에 한 번만 기록
  const running = new Map(); // 앱 → 버전 → 마지막으로 들은 때
  function seen(name, rel) {
    rel = String(rel == null ? '' : rel).replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60);
    if (!rel) return;
    const k = name + '\u0000' + rel, now = Date.now();
    let on = running.get(name);
    if (!on) running.set(name, (on = new Map()));
    on.set(rel, now);
    if (now - (lastSeen.get(k) || 0) < 30000) return;
    lastSeen.set(k, now);
    up.run(name, rel, now, now);
  }
  // 가장 최근의 배포 하나: since 뒤에 버전이 바뀐 적이 없으면 null
  const two = db.prepare('SELECT rel, first FROM app_rel WHERE name = ? ORDER BY first DESC LIMIT 2');
  const latest = (name, since) => { const [cur, prev] = two.all(name); return cur && prev && cur.first >= since ? { rel: cur.rel, prev: prev.rel, at: cur.first } : null; };
  // 지금 돌고 있는 버전 (나눠 배포하는 중이면 여럿). 꺼져 있으면 마지막으로 돌던 것
  const lastRel = db.prepare('SELECT rel FROM app_rel WHERE name = ? ORDER BY last DESC, first DESC LIMIT 1');
  function current(name) {
    const on = running.get(name) || new Map(), top = Math.max(0, ...on.values());
    for (const [rel, t] of on) if (top - t > 30000) on.delete(rel);
    if (on.size) return [...on.keys()];
    const r = lastRel.get(name);
    return r ? [r.rel] : [];
  }
  const total = (name, from, to) => {
    const r = db.prepare('SELECT sum(tps) AS reqs, sum(avg * tps) AS w, sum(err) AS errs FROM app_stats WHERE name = ? AND t >= ? AND t < ?').get(name, from, to);
    const reqs = r.reqs || 0;
    return { from, to, reqs, avg: reqs ? r.w / reqs : null, errs: r.errs || 0, errRate: reqs ? ((r.errs || 0) / reqs) * 100 : null };
  };
  function view(name, pick) {
    storage.flush();
    const list = db.prepare('SELECT rel, first, last FROM app_rel WHERE name = ? ORDER BY first DESC LIMIT 30').all(name);
    const out = { list, compare: null };
    const i = Math.max(0, list.findIndex((r) => r.rel === pick));
    const cur = list[i], prev = list[i + 1];
    if (!cur || !prev) return out;
    // 견주는 길이: 새 버전이 돈 시간과 이전 버전이 돈 시간 중 짧은 쪽, 5분 ~ 24시간
    const now = Date.now(), T = cur.first;
    const end = Math.min(now, list[i - 1] ? list[i - 1].first : now);
    const w = Math.max(300000, Math.min(86400000, end - T, T - prev.first));
    const before = total(name, T - w, T), after = total(name, T, T + w);
    // 기능별 비교는 요청 한 건 한 건이 남아 있는 구간에서만 가능하다
    let services = null;
    if (T - w >= now - storage.keepTxMs) {
      const a = storage.appStats(name, T - w, T), b = storage.appStats(name, T, T + w);
      const A = new Map((a.services || a).map((s) => [s.service, s])), B = new Map((b.services || b).map((s) => [s.service, s]));
      services = [...new Set([...A.keys(), ...B.keys()])].map((s) => {
        const x = A.get(s), y = B.get(s);
        return { service: s, b: x ? { n: x.count, avg: x.avg, p95: x.p95, err: x.errors } : null, a: y ? { n: y.count, avg: y.avg, p95: y.p95, err: y.errors } : null };
      }).sort((p, q) => ((q.a ? q.a.avg : 0) - (q.b ? q.b.avg : 0)) - ((p.a ? p.a.avg : 0) - (p.b ? p.b.avg : 0))).slice(0, 60);
    }
    out.compare = { rel: cur.rel, prev: prev.rel, at: T, window: w, before, after, services, short: Math.min(end - T, T - prev.first) < 300000 };
    return out;
  }
  setInterval(() => db.prepare('DELETE FROM app_rel WHERE last < ?').run(Date.now() - 400 * 86400000), 3600000).unref();
  const drop = (name) => { running.delete(name); for (const k of lastSeen.keys()) if (k.startsWith(name + '\u0000')) lastSeen.delete(k); };
  return { seen, view, latest, current, drop };
};
