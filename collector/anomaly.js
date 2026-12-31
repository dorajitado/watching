// 이상 탐지: 기준값을 정하지 않아도 "평소와 다른 움직임"을 찾아 알린다.
// 방법: 대상마다 지난 24시간(최근 10분 제외)의 1분 평균을 평소 값으로 삼고, 최근 3분이 거기서 크게 벗어나면 알린다.
//   - 벗어남의 기준: 평소 평균에서 표준편차의 4배 이상 + 눈에 띄는 차이(응답시간 2배 · CPU 25%p · 요청 수 70% 감소)
//   - 평소 기록이 1시간 치 이상 쌓인 대상만 본다.
//   - 요일·시간대 패턴: 지난 4주의 "같은 요일 같은 시간대(앞뒤 1시간)" 기록이 있으면 그것을 평소 값으로 쓴다.
//     (월요일 아침에 늘 바쁜 서비스를 월요일 아침마다 이상하다고 알리지 않기 위해서다. 5분 평균으로 줄여 둔 장기 보관 표를 읽는다.)
module.exports = function createAnomaly({ storage, setAlert, targets }) {
  const db = storage.db;
  const stat = (rows) => {
    const n = rows.length;
    if (!n) return null;
    const mean = rows.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(rows.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
    return { n, mean, sd };
  };
  const state = new Map(); // 대상 → 마지막 판정 (화면에 보여 준다)
  const WEEK = 7 * 86400000;
  const weekly = (sql, name, now) => { const rows = []; for (let k = 1; k <= 4; k++) rows.push(...db.prepare(sql).all(name, now - k * WEEK - 3600000, now - k * WEEK + 3600000)); return rows; };
  // 평소 값의 바탕이 되는 지난 24시간의 1분 평균. 매번 하루치를 다시 읽지 않고, 지난번 이후의 몇 분만 더 읽어 이어 붙인다.
  const base24 = new Map();
  function dayRows(key, sql, name, now) {
    const to = Math.floor((now - 600000) / 60000) * 60000, from = to - 24 * 3600000;
    let c = base24.get(key);
    if (!c || c.upto < from) base24.set(key, (c = { rows: [], upto: from }));
    if (to > c.upto) { for (const r of db.prepare(sql).all(name, c.upto, to)) c.rows.push(r); c.upto = to; }
    let old = 0;
    while (old < c.rows.length && c.rows[old].m * 60000 < from) old++;
    if (old) c.rows.splice(0, old);
    return c.rows;
  }
  const DAY_LABEL = '지난 24시간', WEEK_LABEL = '지난 4주의 같은 요일·시간대';
  function look(t, now) {
      const curFrom = now - 180000;
      const tg = { kind: t.kind, name: t.name };
      const out = [];
      if (t.kind === 'app') {
        const base = dayRows(`app:${t.name}`, 'SELECT CAST(t / 60000 AS INTEGER) AS m, SUM(avg * tps) / NULLIF(SUM(tps), 0) AS avg, SUM(tps) / 60.0 AS tps FROM app_stats WHERE name = ? AND t >= ? AND t < ? GROUP BY m', t.name, now);
        const cur = db.prepare('SELECT SUM(avg * tps) / NULLIF(SUM(tps), 0) AS avg, SUM(tps) / 180.0 AS tps, COUNT(*) AS n FROM app_stats WHERE name = ? AND t >= ?').get(t.name, curFrom);
        let bAvg = stat(base.filter((r) => r.avg != null).map((r) => r.avg)), bTps = stat(base.map((r) => r.tps || 0));
        const ready = bAvg && bAvg.n >= 60, minutes = bAvg ? bAvg.n : 0; // 요청이 있던 1분만 센다
        const wk = weekly('SELECT wsum / NULLIF(reqs, 0) AS avg, reqs / NULLIF(secs, 0) AS tps FROM app_roll WHERE name = ? AND t >= ? AND t < ?', t.name, now);
        const basis = ready && wk.length >= 20 ? 'week' : 'day';
        if (basis === 'week') { bAvg = stat(wk.filter((r) => r.avg != null).map((r) => r.avg)) || bAvg; bTps = stat(wk.map((r) => r.tps || 0)); }
        const label = basis === 'week' ? WEEK_LABEL : DAY_LABEL;
        const slow = !!(ready && cur.avg != null && cur.avg > bAvg.mean + 4 * bAvg.sd && cur.avg > bAvg.mean * 2 && cur.avg - bAvg.mean > 100);
        const drop = !!(ready && bTps.mean >= 1 && (cur.tps || 0) < bTps.mean - 4 * bTps.sd && (cur.tps || 0) < bTps.mean * 0.3);
        setAlert(`anom:app:${t.name}:slow`, slow, 'warning', '평소와 다름 · 응답이 느려짐', slow ? `최근 3분 평균 ${Math.round(cur.avg)}ms — 평소(${label}) ${Math.round(bAvg.mean)}ms 의 ${(cur.avg / bAvg.mean).toFixed(1)}배` : '평소 수준으로 돌아옴', tg, true);
        setAlert(`anom:app:${t.name}:drop`, drop, 'warning', '평소와 다름 · 요청이 크게 줄어듦', drop ? `최근 3분 1초에 ${(cur.tps || 0).toFixed(1)}건 — 평소(${label}) ${bTps.mean.toFixed(1)}건` : '평소 수준으로 돌아옴', tg, true);
        if (ready) out.push({ what: '평균 응답시간', unit: 'ms', usual: bAvg.mean, sd: bAvg.sd, now: cur.avg, odd: slow }, { what: '초당 요청', unit: '건', usual: bTps.mean, sd: bTps.sd, now: cur.tps || 0, odd: drop });
        state.set(`app:${t.name}`, { ready: !!ready, minutes, basis, label, items: out });
      } else if (t.kind === 'server') {
        const base = dayRows(`server:${t.name}`, 'SELECT CAST(t / 60000 AS INTEGER) AS m, AVG(cpu) AS cpu, AVG(mem) AS mem FROM server_samples WHERE name = ? AND t >= ? AND t < ? GROUP BY m', t.name, now);
        const cur = db.prepare('SELECT AVG(cpu) AS cpu, AVG(mem) AS mem FROM server_samples WHERE name = ? AND t >= ?').get(t.name, curFrom);
        let bCpu = stat(base.map((r) => r.cpu || 0)), bMem = stat(base.map((r) => r.mem || 0));
        const ready = bCpu && bCpu.n >= 60;
        const wk = weekly('SELECT cpu, mem FROM server_roll WHERE name = ? AND t >= ? AND t < ?', t.name, now);
        const basis = ready && wk.length >= 20 ? 'week' : 'day';
        if (basis === 'week') { bCpu = stat(wk.map((r) => r.cpu || 0)); bMem = stat(wk.map((r) => r.mem || 0)); }
        const label = basis === 'week' ? WEEK_LABEL : DAY_LABEL;
        const cpu = !!(ready && cur.cpu != null && cur.cpu > bCpu.mean + 4 * bCpu.sd && cur.cpu - bCpu.mean > 25);
        const mem = !!(ready && cur.mem != null && cur.mem > bMem.mean + 4 * bMem.sd && cur.mem - bMem.mean > 15);
        setAlert(`anom:server:${t.name}:cpu`, cpu, 'warning', '평소와 다름 · CPU 가 평소보다 높음', cpu ? `최근 3분 평균 ${cur.cpu.toFixed(0)}% — 평소(${label}) ${bCpu.mean.toFixed(0)}%` : '평소 수준으로 돌아옴', tg, true);
        setAlert(`anom:server:${t.name}:mem`, mem, 'warning', '평소와 다름 · 메모리가 평소보다 높음', mem ? `최근 3분 평균 ${cur.mem.toFixed(0)}% — 평소(${label}) ${bMem.mean.toFixed(0)}%` : '평소 수준으로 돌아옴', tg, true);
        if (ready) out.push({ what: 'CPU', unit: '%', usual: bCpu.mean, sd: bCpu.sd, now: cur.cpu, odd: cpu }, { what: '메모리', unit: '%', usual: bMem.mean, sd: bMem.sd, now: cur.mem, odd: mem });
        state.set(`server:${t.name}`, { ready: !!ready, minutes: base.length, basis, label, items: out });
      }
  }
  function tick() { const now = Date.now(); for (const t of [...targets.values()]) look(t, now); }
  // 대상을 하나 볼 때마다 다른 일(수신 등)에 차례를 내준다
  let busy = false;
  async function round() {
    if (busy) return;
    busy = true;
    try {
      for (const k of [...base24.keys()]) if (!targets.has(k)) { base24.delete(k); state.delete(k); }
      for (const t of [...targets.values()]) { if (!targets.has(`${t.kind}:${t.name}`)) continue; look(t, Date.now()); await new Promise((r) => setImmediate(r)); }
    } catch (e) { console.error('이상 탐지 실패:', e.message); } finally { busy = false; }
  }
  setInterval(round, 60000).unref();
  setTimeout(round, 5000).unref();
  return { view: (kind, name) => state.get(`${kind}:${name}`) || { ready: false, minutes: 0, items: [] }, tick };
};
