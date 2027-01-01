// 네트워크 장비(SNMP): 받은 값을 보관하고, 응답이 끊기거나 포트가 내려가면 알린다.
// 장비 자체의 상태(CPU · 메모리 · 저장 공간 · 온도)와 장비가 스스로 보낸 알림(트랩)도 함께 보관한다.
// 에이전트가 보낸 것은 무엇이든 믿지 않는다: 숫자는 숫자로, 글자는 잘라서, 목록은 개수를 제한해서 받는다.
const TRAPS = { // 표준 트랩 → 쉬운 말
  '1.3.6.1.6.3.1.1.5.1': ['coldStart', '장비가 새로 켜졌습니다 (전원이 들어왔거나 재부팅됨)', 'warning'],
  '1.3.6.1.6.3.1.1.5.2': ['warmStart', '장비가 다시 시작했습니다 (설정은 그대로)', 'warning'],
  '1.3.6.1.6.3.1.1.5.3': ['linkDown', '포트가 내려갔습니다', 'serious'],
  '1.3.6.1.6.3.1.1.5.4': ['linkUp', '포트가 올라왔습니다', 'ok'],
  '1.3.6.1.6.3.1.1.5.5': ['authenticationFailure', '누군가 틀린 암호(커뮤니티)로 이 장비를 읽으려 했습니다', 'warning'],
};
const obj = (v) => !!v && typeof v === 'object';
const str = (v, n) => (v == null || typeof v === 'object' ? '' : String(v).slice(0, n));
// 숫자가 아니면 null, 숫자면 범위 안으로
const num = (v, lo, hi) => { const n = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN; return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null; };
function cleanHealth(h) {
  if (!obj(h)) return null;
  const o = { cpu: num(h.cpu, 0, 100), cpuN: num(h.cpuN, 0, 4096) || 0, cpuSrc: h.cpuSrc === 'cisco' ? 'cisco' : 'hr', memUsed: num(h.memUsed, 0, 1e18), memTotal: num(h.memTotal, 0, 1e18), memCache: num(h.memCache, 0, 1e18) || 0, temp: num(h.temp, -100, 300), tempN: num(h.tempN, 0, 1000) || 0 };
  o.memPct = o.memTotal > 0 && o.memUsed != null ? Math.min(100, (o.memUsed / o.memTotal) * 100) : null;
  o.disks = (Array.isArray(h.disks) ? h.disks : []).slice(0, 20).filter(obj).map((d) => ({ name: str(d.name, 60), size: num(d.size, 0, 1e18) || 0, used: num(d.used, 0, 1e18) || 0 })).filter((d) => d.size > 0);
  return o.cpu == null && o.memPct == null && o.temp == null && !o.disks.length ? null : o;
}

module.exports = function createNetmon({ note, storage, touch, broadcast, setAlert, checkCustom = () => {} }) {
  const db = storage.db;
  db.exec('CREATE TABLE IF NOT EXISTS net_samples (name TEXT, t REAL, in_bps REAL, out_bps REAL, up REAL, total REAL, errs REAL, down REAL); CREATE INDEX IF NOT EXISTS net_samples_i ON net_samples (name, t);');
  db.exec('CREATE TABLE IF NOT EXISTS net_health (name TEXT, t REAL, cpu REAL, mem REAL, temp REAL); CREATE INDEX IF NOT EXISTS net_health_i ON net_health (name, t);');
  db.exec('CREATE TABLE IF NOT EXISTS net_traps (name TEXT, t REAL, oid TEXT, body TEXT); CREATE INDEX IF NOT EXISTS net_traps_i ON net_traps (name, t);');
  // 포트마다 1분 평균. 아무것도 오가지 않은 포트는 남기지 않는다 (포트가 수백 개인 장비도 가볍게)
  db.exec('CREATE TABLE IF NOT EXISTS net_ports (name TEXT, t REAL, i REAL, n REAL, in_bps REAL, out_bps REAL, in_mx REAL, out_mx REAL, errs REAL, drops REAL, pps REAL, down REAL, PRIMARY KEY (name, i, t)) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS net_ports_t ON net_ports (name, t);');
  const insP = db.prepare('INSERT INTO net_ports VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (name, i, t) DO UPDATE SET in_bps = (in_bps * n + excluded.in_bps) / (n + 1), out_bps = (out_bps * n + excluded.out_bps) / (n + 1), in_mx = max(in_mx, excluded.in_mx), out_mx = max(out_mx, excluded.out_mx), pps = (pps * n + excluded.pps) / (n + 1), errs = errs + excluded.errs, drops = drops + excluded.drops, down = max(down, excluded.down), n = n + 1');
  function keepPorts(name, now, ifs, seen) {
    const t = Math.floor(now / 60000) * 60000;
    db.exec('BEGIN');
    try { for (const f of ifs) if (f.inBps || f.outBps || f.errs || f.drops || (!f.up && seen.has(f.i))) insP.run(name, t, f.i, f.inBps, f.outBps, f.inBps, f.outBps, f.errs, f.drops, f.inPps + f.outPps, f.up ? 0 : 1); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  const ins = db.prepare('INSERT INTO net_samples VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insH = db.prepare('INSERT INTO net_health VALUES (?, ?, ?, ?, ?)');
  const insT = db.prepare('INSERT INTO net_traps VALUES (?, ?, ?, ?)');
  const trimT = db.prepare('DELETE FROM net_traps WHERE name = ? AND t < (SELECT t FROM net_traps WHERE name = ? ORDER BY t DESC LIMIT 1 OFFSET 2000)');
  const last = new Map(), wasUp = new Map(), trapRate = new Map();
  // 켜져 있던 포트와 내려간 포트를 저장해 둔다. 수집 서버를 다시 켜도 아직 내려가 있는 포트의 알림이 거짓으로 풀리지 않는다
  const ports = storage.getSetting('netPorts') || {}; // 장비 -> { up: [번호], dropped: [이름] }
  for (const [n, p] of Object.entries(ports)) wasUp.set(n, new Set(p.up || []));
  const savePorts = (name, s) => { const now = { up: [...(wasUp.get(name) || [])].sort((a, b) => a - b), dropped: s.dropped }; if (JSON.stringify(now) !== JSON.stringify(ports[name])) { ports[name] = now; storage.setSetting('netPorts', ports); } };
  setInterval(() => { for (const t of ['net_samples', 'net_health', 'net_traps', 'net_ports']) storage.purgeOld(t, ['name'], 't', Date.now() - storage.keepMs); }, 3600000).unref();

  // 장비가 스스로 보낸 알림(트랩) 한 건을 보관한다
  function trapIn(name, m) {
    const t = obj(m.trap) ? m.trap : {}, now = Date.now();
    const r = trapRate.get(name) || { t: now, n: 0 }; // 장비마다 1분에 60건까지만 받는다
    if (now - r.t > 60000) { r.t = now; r.n = 0; }
    trapRate.set(name, r);
    if (++r.n > 60) return;
    const oid = str(t.oid, 120).replace(/[^0-9.]/g, '');
    const vars = (Array.isArray(t.vars) ? t.vars : []).slice(0, 20).filter(Array.isArray).map((v) => [str(v[0], 120), str(v[1], 200)]);
    const known = TRAPS[oid];
    let port = '';
    if (known && (known[0] === 'linkDown' || known[0] === 'linkUp')) { // 어느 포트인지: 트랩에 실린 번호(ifIndex)를 마지막으로 읽은 포트 이름과 맞춘다
      const iv = vars.find((v) => v[0].startsWith('1.3.6.1.2.1.2.2.1.1.')), idx = iv ? Number(iv[1]) : NaN, dv = vars.find((v) => v[0].startsWith('1.3.6.1.2.1.2.2.1.2.') || v[0].startsWith('1.3.6.1.2.1.31.1.1.1.1.'));
      const f = last.get(name) && last.get(name).ifs.find((x) => x.i === idx);
      port = f ? f.name : dv && dv[1] ? dv[1].slice(0, 60) : Number.isFinite(idx) ? `${idx}번 포트` : '';
    }
    insT.run(name, now, oid, JSON.stringify({ kind: known ? known[0] : '', what: known ? known[1] : '', lv: known ? known[2] : '', port, v: num(t.v, 1, 3) || 2, from: str(t.from, 60), vars }));
    if (r.n % 50 === 0) trimT.run(name, name);
  }

  return {
    names: () => db.prepare('SELECT DISTINCT name FROM net_samples').all().map((r) => r.name),
    drop(name) { last.delete(name); wasUp.delete(name); trapRate.delete(name); if (ports[name]) { delete ports[name]; storage.setSetting('netPorts', ports); } },
    ingest(name, m) {
      if (!obj(m)) return;
      if (m.trap) return trapIn(name, m);
      const now = Date.now(), tg = { kind: 'net', name };
      const host = str(m.host, 80);
      if (note) note('net', name, m);
      touch('net', name, host ? { host } : undefined);
      const ifs = (Array.isArray(m.ifs) ? m.ifs : []).slice(0, 200).filter(obj).map((f) => ({ i: Number(f.i) || 0, name: str(f.name, 60), up: !!f.up, speed: Number(f.speed) || 0, inBps: Number(f.inBps) || 0, outBps: Number(f.outBps) || 0, errs: Number(f.errs) || 0, drops: Number(f.drops) || 0, inPps: Number(f.inPps) || 0, outPps: Number(f.outPps) || 0, alias: str(f.alias, 80) || undefined, off: !!f.off || undefined }));
      const s = { agent: name, t: now, host, down: m.down ? str(m.down, 200) || '응답 없음' : null, descr: str(m.descr, 200), uptime: Number(m.uptime) || 0, sysName: str(m.sysName, 80), ifs,
        sec: ['v2c', 'v3 noAuthNoPriv', 'v3 authNoPriv', 'v3 authPriv'].includes(m.sec) ? m.sec : '', health: m.down ? null : cleanHealth(m.health),
        inBps: ifs.reduce((a, f) => a + f.inBps, 0), outBps: ifs.reduce((a, f) => a + f.outBps, 0), up: ifs.filter((f) => f.up).length, total: ifs.length, errs: ifs.reduce((a, f) => a + f.errs, 0) };
      // 지난번에 켜져 있던 포트가 꺼졌는지
      const prev = wasUp.get(name) || new Set();
      const downNow = s.down ? [] : ifs.filter((f) => !f.up && prev.has(f.i)).map((f) => f.name);
      const before = (ports[name] && ports[name].dropped) || [];
      // 장비가 답하지 않는 동안에는 포트가 어떤지 알 수 없으므로 앞서 알던 것을 그대로 둔다
      s.dropped = s.down ? before : [...new Set([...before, ...downNow])].filter((n) => ifs.some((f) => f.name === n && !f.up));
      if (!s.down) wasUp.set(name, new Set([...prev, ...ifs.filter((f) => f.up).map((f) => f.i)]));
      savePorts(name, s);
      last.set(name, s);
      if (!s.down) try { keepPorts(name, now, ifs, wasUp.get(name) || new Set()); } catch { /* 이번 1분은 비워 둔다 */ }
      ins.run(name, now, s.inBps, s.outBps, s.up, s.total, s.errs, s.down ? 1 : 0);
      if (s.health && (s.health.cpu != null || s.health.memPct != null || s.health.temp != null)) insH.run(name, now, s.health.cpu, s.health.memPct, s.health.temp);
      setAlert(`net:${name}:down`, !!s.down, 'critical', '네트워크 장비 응답 없음', s.down || '다시 응답함', tg);
      setAlert(`net:${name}:port`, s.dropped.length > 0, 'serious', '켜져 있던 포트가 내려감', s.dropped.length ? s.dropped.slice(0, 6).join(', ') : '모두 다시 올라옴', tg);
      if (!s.down) checkCustom('net', name, { inMbps: s.inBps / 1e6, outMbps: s.outBps / 1e6, cpu: s.health ? s.health.cpu : null, mem: s.health ? s.health.memPct : null, temp: s.health ? s.health.temp : null, errs: s.errs, drops: ifs.reduce((a, f) => a + f.drops, 0) });
      broadcast('net', s);
    },
    snapshot() { const o = {}; for (const [n, s] of last) o[n] = { last: s, samples: [] }; return o; },
    port(name, i, from, to) {
      const b = Math.max(60000, Math.ceil((to - from) / 300 / 60000) * 60000);
      return { port: i, info: ((last.get(name) || {}).ifs || []).find((f) => f.i === i) || null,
        rows: db.prepare('SELECT CAST(t / ? AS INTEGER) * ? AS t, AVG(in_bps) AS inBps, AVG(out_bps) AS outBps, MAX(in_mx) AS inMx, MAX(out_mx) AS outMx, SUM(errs) AS errs, SUM(drops) AS drops, AVG(pps) AS pps, MAX(down) AS down FROM net_ports WHERE name = ? AND i = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1').all(b, b, name, i, from - 60000, to) };
    },
    view(name, from, to) {
      const b = Math.max(10000, Math.ceil((to - from) / 300 / 1000) * 1000);
      const traps = db.prepare('SELECT t, oid, body FROM net_traps WHERE name = ? AND t BETWEEN ? AND ? ORDER BY t DESC LIMIT 100').all(name, from, to).map((r) => { let o = {}; try { o = JSON.parse(r.body) || {}; } catch {} return { t: r.t, oid: r.oid, ...o }; });
      return { last: last.get(name) || null,
        rows: db.prepare('SELECT CAST(t / ? AS INTEGER) * ? AS t, AVG(CASE WHEN down THEN NULL ELSE in_bps END) AS inBps, AVG(CASE WHEN down THEN NULL ELSE out_bps END) AS outBps, MAX(in_bps) AS inBpsMx, MAX(out_bps) AS outBpsMx, MIN(CASE WHEN down THEN NULL ELSE in_bps END) AS inBpsMn, MIN(CASE WHEN down THEN NULL ELSE out_bps END) AS outBpsMn, MIN(CASE WHEN down THEN NULL ELSE up END) AS up, AVG(CASE WHEN down THEN NULL ELSE up END) AS upAv, MIN(CASE WHEN down THEN NULL ELSE up END) AS upMn, MAX(CASE WHEN down THEN NULL ELSE up END) AS upMx, MAX(down) AS down, SUM(NOT coalesce(down, 0)) AS n, SUM(errs) AS errs FROM net_samples WHERE name = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1').all(b, b, name, from, to),
        health: db.prepare('SELECT CAST(t / ? AS INTEGER) * ? AS t, AVG(cpu) AS cpu, AVG(mem) AS mem, MAX(temp) AS temp FROM net_health WHERE name = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1').all(b, b, name, from, to),
        // 이 기간의 포트별 합계: 지금 한산해도 그때 바빴던 포트가 보인다
        ports: db.prepare('SELECT i, AVG(in_bps) AS inBps, AVG(out_bps) AS outBps, MAX(in_mx) AS inMx, MAX(out_mx) AS outMx, SUM(errs) AS errs, SUM(drops) AS drops FROM net_ports WHERE name = ? AND t BETWEEN ? AND ? GROUP BY i').all(name, from - 60000, to),
        traps };
    },
  };
};
