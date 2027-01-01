// "설정" 탭의 값: 대상이 지금 어떻게 붙어 있나를 바뀔 때만 저장한다. 에이전트나 수집 서버가 꺼졌다 켜져도 마지막 값을 보여 주기 위해서다.
module.exports = (S) => {
  const db = S.storage.db;
  db.exec('CREATE TABLE IF NOT EXISTS target_conf (kind TEXT, name TEXT, json TEXT, PRIMARY KEY (kind, name))');
  const put = db.prepare('INSERT OR REPLACE INTO target_conf VALUES (?, ?, ?)'), get = db.prepare('SELECT json FROM target_conf WHERE kind = ? AND name = ?');
  const wrote = new Map();
  const ALIVE = 30000; // 이만큼 조용한 인스턴스는 꺼진 것으로 본다
  // DB 가 꺼져 있으면 에이전트도 버전 · DB 이름 같은 것을 모른다. 같은 DB 의 저장된 값으로 채운다 (빈 값이 저장된 것을 덮어쓰지 않게)
  function fill({ down, told, ...now }, old) {
    if (!down || !old) return now;
    if (!S.dbmon.sameDb({ ...now, told }, old)) return { ...now, moved: true, spaces: false }; // moved: 새 주소의 DB 를 아직 한 번도 못 봤다 (저장 공간 통계는 앞 DB 의 것이다)
    for (const k of Object.keys(now)) if (now[k] === '' || now[k] === 0 || now[k] === null || ((k === 'replica' || k === 'spaces') && !now[k])) now[k] = old[k] === undefined ? now[k] : old[k];
    return old.moved ? { ...now, moved: true, spaces: false } : now;
  }
  function live(kind, name) {
    let as = S.agents.list((k, n) => k === kind && n === name).filter((a) => a.live);
    if (kind === 'app' && as.length > 1) { const now = Date.now(), on = new Set(S.storage.rtInsts(name, now - ALIVE, now).map((i) => i.inst)), some = as.filter((a) => on.has(a.inst)); if (some.length) as = some; }
    const agents = as.map((a) => ({ inst: a.inst || '', host: a.host || '', v: a.v || '', rt: a.rt || '', set: a.set })).sort((a, b) => a.inst.localeCompare(b.inst));
    const raw = kind === 'db' ? S.dbmon.info(name) : null, info = raw && fill(raw, raw.down ? (saved(kind, name) || {}).db : null);
    return agents.length || info ? { agents, ...(info ? { db: info } : {}) } : null;
  }
  const saved = (kind, name) => { const r = get.get(kind, name); try { return r ? JSON.parse(r.json) : null; } catch { return null; } };
  // 지금 값. 끊긴 부분은 저장된 마지막 값으로 채운다
  // 수집 서버를 막 켰을 때는 이름만 있고 버전 · 실행 환경은 아직 모른다. 그때도 저장된 것을 쓴다
  const agentsOf = (now, old) => (now.some((a) => a.v || a.rt) || !(old || []).length ? now : old);
  function view(kind, name) {
    const now = live(kind, name) || { agents: [] }, old = saved(kind, name) || {};
    const agents = agentsOf(now.agents, old.agents).map((a) => { const l = S.agents.latest(a.set); return { ...a, state: !a.v || !l ? 'unknown' : a.v === l ? 'latest' : 'old' }; });
    return { agents, ...(kind === 'db' ? { db: now.db || old.db || null } : {}) };
  }
  function keep() {
    for (const t of S.targets.values()) {
      if (t.kind !== 'app' && t.kind !== 'db') continue;
      const c = live(t.kind, t.name), k = `${t.kind}:${t.name}`;
      if (!c) continue;
      const old = c.agents.some((a) => a.v || a.rt) && (t.kind !== 'db' || c.db) ? null : saved(t.kind, t.name);
      const json = JSON.stringify(old ? { ...old, ...c, agents: agentsOf(c.agents, old.agents) } : c);
      if (wrote.get(k) === json) continue;
      put.run(t.kind, t.name, json);
      wrote.set(k, json);
    }
  }
  setInterval(keep, 10000).unref();
  S.keepconf = { view, drop: (kind, name) => { wrote.delete(`${kind}:${name}`); db.prepare('DELETE FROM target_conf WHERE kind = ? AND name = ?').run(kind, name); } };
};
