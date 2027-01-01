// OpenTelemetry 의 로그(/v1/logs)와 지표(/v1/metrics) 수신.
//   로그  → 로그 검색에 그대로 들어간다 (추적 번호가 있으면 그 줄을 남긴 요청과 이어진다).
//   지표  → 서비스별 · 지표 이름별로 시간 순서대로 저장해 "런타임 · 진단" 화면에 보여 준다 (7일 보관).
//           계속 늘어나기만 하는 값(누적 합계)은 "1초당 늘어난 양"으로 바꿔 저장한다.
module.exports = function createOtelMore({ storage, logs, touch, skip = null, txOf = () => null }) {
  const db = storage.db;
  db.exec(`CREATE TABLE IF NOT EXISTS otel_metric (name TEXT, metric TEXT, t REAL, v REAL, unit TEXT);
    CREATE INDEX IF NOT EXISTS otel_metric_i ON otel_metric (name, metric, t);`);
  // inst: 같은 이름으로 도는 여러 대를 구분하는 값,  agg: 여러 대의 값을 합치는 방법 (sum 더하기 · avg 평균)
  for (const c of ['inst', 'agg']) { try { db.exec(`ALTER TABLE otel_metric ADD COLUMN ${c} TEXT`); } catch { /* 이미 있다 */ } }
  const ins = db.prepare('INSERT INTO otel_metric (name, metric, t, v, unit, inst, agg) VALUES (?, ?, ?, ?, ?, ?, ?)');
  // 묶음 값은 { 이름: 값 } 으로 편다: 이름과 값이 붙어 있어야 읽기 쉽고, 비밀번호 같은 이름의 값을 가릴 수 있다
  const open = (v, d = 0) => (v == null || d > 8 ? undefined : v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue ?? (v.arrayValue ? arr(v.arrayValue.values).map((x) => open(x, d + 1)) : v.kvlistValue ? Object.fromEntries(arr(v.kvlistValue.values).filter((x) => x && x.key != null).map((x) => [String(x.key), open(x.value, d + 1)])) : undefined));
  const val = (v) => { const x = open(v); return x && typeof x === 'object' ? JSON.stringify(x) : x; };
  const attrs = (list) => { const o = {}; for (const a of Array.isArray(list) ? list : []) if (a && a.key != null) o[a.key] = val(a.value); return o; };
  const ms = (v) => { try { return Number(BigInt(String(v || 0)) / 1000000n); } catch { return 0; } };
  const hex = (id) => { const s = String(id || ''); return /^[0-9a-f]+$/i.test(s) ? s.toLowerCase() : Buffer.from(s, 'base64').toString('hex'); };
  const svc = (res) => String(attrs(res && res.attributes)['service.name'] || 'unknown-service').slice(0, 80);
  const arr = (x) => (Array.isArray(x) ? x : []);
  const level = (n, text) => { n = Number(n) || 0; const t = String(text || '').toLowerCase(); return n >= 17 || /err|fatal|crit/.test(t) ? 'error' : n >= 13 || /warn/.test(t) ? 'warn' : (n && n <= 8) || /debug|trace/.test(t) ? 'debug' : 'info'; };

  function logsIn(body) {
    const services = [];
    let n = 0;
    for (const rl of arr(body && body.resourceLogs)) {
      const name = svc(rl.resource), lines = [];
      for (const sl of arr(rl.scopeLogs)) for (const r of arr(sl.logRecords)) {
        if (!r || typeof r !== 'object') continue;
        const b = val(r.body);
        const msg = String(b == null ? '' : b);
        if (!msg.trim()) continue;
        const a = attrs(r.attributes);
        const ex = a['exception.stacktrace'] ? '\n' + String(a['exception.stacktrace']).slice(0, 6000) : '';
        lines.push({ t: ms(r.timeUnixNano) || ms(r.observedTimeUnixNano) || Date.now(), src: 'OpenTelemetry', lv: level(r.severityNumber, r.severityText), tx: (r.spanId && txOf(hex(r.spanId))) || undefined, msg: msg + ex });
      }
      if (!lines.length || (skip && skip(name))) continue;
      touch('app', name);
      n += logs.ingest('app', name, lines) || 0;
      services.push(name);
    }
    return { services, lines: n };
  }

  const prev = new Map(); // 누적 합계의 직전 값 (서비스 · 지표별)
  const known = new Map(); // 서비스 → 지표 이름 집합 (서비스마다 300개까지만 받는다)
  function metricsIn(body) {
    const services = [];
    let n = 0;
    const now = Date.now();
    db.exec('BEGIN');
    try {
      for (const rm of arr(body && body.resourceMetrics)) {
        const name = svc(rm.resource);
        if (skip && skip(name)) continue;
        let set = known.get(name);
        if (!set) known.set(name, (set = new Set(db.prepare('SELECT DISTINCT metric FROM otel_metric WHERE name = ?').all(name).map((r) => r.metric))));
        let any = false;
        const ra = attrs(rm.resource && rm.resource.attributes);
        const id = String(ra['service.instance.id'] || [ra['host.name'] || ra['container.id'] || '', ra['process.pid'] || ''].filter(Boolean).join(':')).slice(0, 120);
        for (const sm of arr(rm.scopeMetrics)) for (const m of arr(sm.metrics)) {
          if (!m || !m.name) continue;
          const kind = m.gauge ? 'gauge' : m.sum ? 'sum' : m.histogram ? 'hist' : '';
          if (!kind) continue;
          // 같은 지표의 여러 줄(속성별)은 한 값으로 합친다: 합계형은 더하고, 그 밖에는 평균
          const pts = arr((m.gauge || m.sum || m.histogram).dataPoints).filter((p) => p && typeof p === 'object');
          if (!pts.length) continue;
          let v, t = 0, t0 = Infinity;
          for (const p of pts) { const x = ms(p.startTimeUnixNano); if (x && x < t0) t0 = x; }
          const inst = id || (Number.isFinite(t0) ? String(t0) : ''); // 구분할 이름이 없으면 세기 시작한 시각으로 구분한다 (프로세스마다 다르다)
          const src = m.sum || m.histogram || {}, delta = Number(src.aggregationTemporality) === 1 || src.aggregationTemporality === 'AGGREGATION_TEMPORALITY_DELTA'; // 지난번 이후의 양만 보내는 방식
          const key = [name, m.name, inst].join('\u0000');
          if (kind === 'hist') {
            let c = 0, s = 0;
            for (const p of pts) { c += Number(p.count) || 0; s += Number(p.sum) || 0; t = Math.max(t, ms(p.timeUnixNano)); }
            if (delta) { if (!c) continue; v = s / c; }
            else {
              const o = prev.get(key);
              prev.set(key, { c, s });
              if (!o || c <= o.c) continue; // 이번 주기에 새로 잰 것의 평균
              v = (s - o.s) / (c - o.c);
            }
          } else {
            const nums = pts.map((p) => { t = Math.max(t, ms(p.timeUnixNano)); return p.asDouble != null ? Number(p.asDouble) : Number(p.asInt); }).filter(Number.isFinite);
            if (!nums.length) continue;
            v = kind === 'sum' ? nums.reduce((a, b) => a + b, 0) : nums.reduce((a, b) => a + b, 0) / nums.length;
            if (kind === 'sum' && m.sum.isMonotonic && delta) {
              const o = prev.get(key), from = Number.isFinite(t0) ? t0 : o ? o.t : 0; // 이 양이 쌓인 동안의 길이로 나눈다
              prev.set(key, { t: t || now });
              if (!from || (t || now) <= from) continue;
              v = v / (((t || now) - from) / 1000);
            } else if (kind === 'sum' && m.sum.isMonotonic) {
              const o = prev.get(key);
              prev.set(key, { v, t: t || now });
              if (!o || v < o.v || (t || now) <= o.t) continue;
              v = (v - o.v) / (((t || now) - o.t) / 1000);
            }
          }
          if (!Number.isFinite(v)) continue;
          const metric = String(m.name).slice(0, 120);
          if (!set.has(metric)) { if (set.size >= 300) continue; set.add(metric); }
          const tt = t && Math.abs(t - now) < 3600000 ? t : now;
          const unit = kind === 'sum' && m.sum.isMonotonic ? `${String(m.unit || '').slice(0, 16)}/초` : String(m.unit || '').slice(0, 20);
          ins.run(name, metric, tt, v, unit, inst, kind === 'sum' ? 'sum' : 'avg');
          if (prev.size > 50000) prev.delete(prev.keys().next().value);
          n++; any = true;
        }
        if (any) { touch('app', name); services.push(name); }
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return { services, points: n };
  }
  setInterval(() => storage.purgeOld('otel_metric', ['name', 'metric'], 't', Date.now() - storage.keepMs), 3600000).unref();

  function view(name, from, to) {
    const list = db.prepare('SELECT metric, max(unit) AS unit, count(*) AS n, max(t) AS last FROM otel_metric WHERE name = ? AND t BETWEEN ? AND ? GROUP BY metric ORDER BY metric LIMIT 300').all(name, from, to);
    const bucket = Math.max(1000, Math.ceil((to - from) / 60 / 1000) * 1000);
    const q = db.prepare("SELECT t, CASE WHEN max(agg) = 'sum' THEN sum(v) ELSE avg(v) END AS v FROM (SELECT CAST(t / ? AS INTEGER) * ? AS t, avg(v) AS v, max(agg) AS agg FROM otel_metric WHERE name = ? AND metric = ? AND t BETWEEN ? AND ? GROUP BY 1, inst) GROUP BY 1 ORDER BY 1");
    return { from, to, metrics: list.map((m) => { const pts = q.all(bucket, bucket, name, m.metric, from, to); return { metric: m.metric, unit: m.unit || '', last: pts.length ? pts[pts.length - 1].v : null, lastT: m.last, points: pts.map((p) => [p.t, p.v]) }; }) };
  }
  return { logs: logsIn, metrics: metricsIn, view };
};
