// OpenTelemetry 수신: 표준 에이전트(OTel SDK · Collector)가 보내는 추적 데이터(OTLP/HTTP JSON)를 받아
// 이 솔루션의 요청(트랜잭션) 형식으로 바꾼다. 어떤 언어든 OTel 을 붙인 서비스가 "애플리케이션" 대상으로 나타난다.
//
//   보내는 쪽 설정 (환경 변수)
//     OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=<수집 서버>/v1/traces
//     OTEL_EXPORTER_OTLP_PROTOCOL=http/json            ← JSON 만 받는다 (protobuf 는 받지 않는다)
//     OTEL_EXPORTER_OTLP_HEADERS=x-watching-key=<프로젝트 키>
//     OTEL_SERVICE_NAME=<대시보드에 나올 이름>
const { redisName } = require('../../agent/node/mq.js');
const KIND_SERVER = 2, KIND_CLIENT = 3, KIND_PRODUCER = 4, KIND_CONSUMER = 5;

module.exports = function createOtel({ ingest, scope = { get: () => null, run: (_, f) => f() }, waitMs = 120000 }) {
  // 안쪽 구간(SQL · 외부 호출 등)은 바깥 구간보다 먼저 끝나므로, 묶음이 나뉘면 부모보다 먼저 도착한다. 그것을 따로 "요청"으로 세지 않고 부모가 올 때까지 들고 있는다.
  const pend = new Map(); // 서비스|추적번호 -> { at, service, spans, who }
  let pendN = 0;
  const PEND_MAX = 50000;
  // 다른 서비스가 부른 요청을 호출한 쪽 단계에 잇기 위한 표: 호출 구간(span) 번호 → "요청번호+단계번호"
  const links = new Map();
  // 구간 번호 → 그 구간이 속한 요청 번호 (로그를 요청과 잇는 데 쓴다)
  const spanTx = new Map();
  const own = (spanId, tx, svc) => { spanTx.set(spanId, { tx, svc }); if (spanTx.size > 50000) spanTx.delete(spanTx.keys().next().value); };
  const remember = (spanId, ref) => { links.set(spanId, ref); if (links.size > 20000) links.delete(links.keys().next().value); };

  const val = (v) => (v == null ? undefined : v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue ?? (v.arrayValue ? JSON.stringify(v.arrayValue.values || []) : undefined));
  const attrs = (list) => { const o = {}; for (const a of list || []) o[a.key] = val(a.value); return o; };
  const nano = (v) => { try { return BigInt(String(v || 0)); } catch { return 0n; } };
  const ms = (v) => Number(nano(v) / 1000000n);
  const hex = (id) => { const s = String(id || ''); return /^[0-9a-f]+$/i.test(s) ? s.toLowerCase() : Buffer.from(s, 'base64').toString('hex'); };
  const pathOf = (u) => { try { return new URL(u).pathname; } catch { return String(u || '').split('?')[0]; } };
  const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };

  function stepOf(sp, a, txStart) {
    const off = Math.max(0, ms(sp.startTimeUnixNano) - txStart);
    const el = Math.max(0, ms(sp.endTimeUnixNano) - ms(sp.startTimeUnixNano));
    const err = sp.status && sp.status.code === 2 ? String(sp.status.message || a['exception.message'] || 'error').slice(0, 300) : null;
    const sql = a['db.statement'] || a['db.query.text'];
    const sys = a['db.system'] || a['db.system.name'], mq = a['messaging.system'];
    if (sys === 'redis' || sys === 'mongodb') {
      // 문장에는 값이 들어 있을 수 있어 명령과 키의 모양만 쓴다
      const w = String(sql || sp.name).trim().split(/\s+/), op = String(a['db.operation.name'] || a['db.operation'] || w[0] || ''), coll = a['db.collection.name'] || a['db.mongodb.collection'] || '';
      const name = sys === 'redis' ? redisName(op, sql && w.length > 1 ? w.slice(1, 4) : []) || 'Redis ' + op.toUpperCase() : `MongoDB ${op} ${[a['db.namespace'] || a['db.name'], coll].filter(Boolean).join('.')}`.trim();
      return { t: 'api', kind: sys, name, target: `${a['server.address'] || a['net.peer.name'] || sys}${a['server.port'] || a['net.peer.port'] ? ':' + (a['server.port'] || a['net.peer.port']) : ''}`, off, el, err };
    }
    if (sp.kind === KIND_PRODUCER && (mq === 'kafka' || mq === 'rabbitmq')) return { t: 'api', kind: mq, name: `${mq === 'kafka' ? 'Kafka' : 'RabbitMQ'} 보내기 ${a['messaging.destination.name'] || a['messaging.destination'] || sp.name}`, target: a['server.address'] || a['net.peer.name'] || mq, off, el, err };
    if (sys || sql) {
      const target = `${a['db.name'] || a['db.namespace'] || a['db.system'] || a['db.system.name'] || 'db'}@${a['server.address'] || a['net.peer.name'] || 'db'}`;
      return { t: 'sql', name: String(sql || sp.name).slice(0, 4000), target, off, el, err };
    }
    const method = a['http.request.method'] || a['http.method'];
    if (sp.kind === KIND_CLIENT && (method || a['url.full'] || a['http.url'])) {
      const url = a['url.full'] || a['http.url'] || '';
      return { t: 'api', name: `${method || 'GET'} ${pathOf(url) || sp.name}`, target: a['server.address'] || a['net.peer.name'] || hostOf(url) || 'external', off, el, err, status: Number(a['http.response.status_code'] || a['http.status_code']) || undefined };
    }
    if (sp.kind === KIND_CLIENT || sp.kind === KIND_PRODUCER) return { t: 'api', name: sp.name, target: a['rpc.service'] || a['messaging.destination.name'] || a['server.address'] || a['peer.service'] || 'external', off, el, err };
    return { t: 'method', name: String(sp.name).slice(0, 200), off, el, err };
  }

  // 받은 묶음 → 서비스별 요청 목록. force: 부모를 더 기다리지 않는다
  function convert(body, force) {
    const out = new Map(); // 서비스 이름 → tx[]
    let spans = 0;
    for (const rs of body.resourceSpans || []) {
      const res = attrs(rs.resource && rs.resource.attributes);
      const service = String(res['service.name'] || 'otel-service').slice(0, 80);
      const all = [];
      for (const ss of rs.scopeSpans || rs.instrumentationLibrarySpans || []) for (const sp of ss.spans || []) all.push({ ...sp, spanId: hex(sp.spanId), parentSpanId: sp.parentSpanId ? hex(sp.parentSpanId) : '', traceId: hex(sp.traceId) });
      spans += all.length;
      const at = new Map();
      for (const id of new Set(all.map((s) => s.traceId))) { const k = service + '|' + id, p = pend.get(k); if (p) { all.push(...p.spans); at.set(id, p.at); pend.delete(k); pendN -= p.spans.length; } }
      const byId = new Map(all.map((s) => [s.spanId, s]));
      const kids = new Map();
      for (const s of all) if (s.parentSpanId && byId.has(s.parentSpanId)) kids.set(s.parentSpanId, [...(kids.get(s.parentSpanId) || []), s]);
      // 요청의 시작점: 밖에서 들어온 구간(SERVER · CONSUMER)이거나, 이 묶음 안에 부모가 없는 구간
      const entry = (s) => s.kind === KIND_SERVER || s.kind === KIND_CONSUMER || !s.parentSpanId;
      const held = new Set();
      const under = (s, f) => { const go = [s]; while (go.length) { const x = go.pop(); if (held.has(x)) continue; held.add(x); f(x); for (const c of kids.get(x.spanId) || []) if (!entry(c)) go.push(c); } };
      if (!force) for (const s of all) {
        if (entry(s) || byId.has(s.parentSpanId)) continue;
        const parent = spanTx.get(s.parentSpanId);
        if (parent && parent.svc === service) { under(s, (x) => own(x.spanId, parent.tx, service)); continue; } // 이미 기록한 요청이 끝난 뒤에 이어서 한 일: 새 요청이 아니다
        if (parent || pendN >= PEND_MAX) continue; // 다른 서비스가 부른 것이면 여기가 이 서비스의 시작점이다
        const k = service + '|' + s.traceId;
        let p = pend.get(k);
        if (!p) pend.set(k, (p = { at: at.get(s.traceId) || Date.now(), service, spans: [], who: scope.get() }));
        under(s, (x) => { p.spans.push(x); pendN++; });
      }
      const roots = all.filter((s) => !held.has(s) && (entry(s) || !byId.has(s.parentSpanId)));
      for (const r of roots) {
        const a = attrs(r.attributes);
        // 시각이 비었거나 잘못된 구간은 걸린 시간 0 으로 받는다 (평균이 터무니없이 커지지 않게)
        let start = ms(r.startTimeUnixNano), end = ms(r.endTimeUnixNano);
        if (!end) end = start || Date.now();
        if (!start || start > end) start = end;
        const method = a['http.request.method'] || a['http.method'];
        const route = a['http.route'] || a['url.path'] || a['http.target'];
        const tx = {
          id: r.spanId.slice(0, 12), trace: r.traceId, service: String(method && route ? `${method} ${String(route).split('?')[0]}` : r.name || '(이름 없음)').slice(0, 200),
          start, end, elapsed: Math.max(0, end - start), error: r.status && r.status.code === 2 ? String(r.status.message || a['exception.message'] || `HTTP ${a['http.response.status_code'] || 'error'}`).slice(0, 300) : null,
          sqlTime: 0, sqlCount: 0, apiTime: 0, steps: [], otel: true,
        };
        if (r.parentSpanId && !byId.has(r.parentSpanId)) { tx.parent = links.get(r.parentSpanId) || undefined; tx.from = r.parentSpanId; } // from: 부른 쪽을 찾는 데만 쓴다 (부른 쪽이 나중에 도착할 수 있다)
        const ip = a['client.address'] || a['http.client_ip'] || a['net.sock.peer.addr'] || a['network.peer.address'];
        if (ip) tx.ip = String(ip);
        if (method) { // 규격의 이름이 새것(url.path)과 옛것(http.target) 두 가지다
          const q = a['url.query'], path = a['http.target'] || (a['url.path'] ? String(a['url.path']) + (q ? '?' + q : '') : a['url.full'] || a['http.url'] || route);
          const one = (k) => { const v = a['http.request.header.' + k]; return v == null ? undefined : String(Array.isArray(v) ? v[0] : v); };
          const h = { host: a['server.address'] || a['http.host'] || a['net.host.name'] || one('host'), 'user-agent': a['user_agent.original'] || a['http.user_agent'] || one('user-agent'), referer: one('referer'), 'content-type': one('content-type') };
          for (const k of Object.keys(h)) if (h[k] == null) delete h[k]; else h[k] = String(h[k]);
          if (path) tx.http = { m: String(method), url: String(path), st: Number(a['http.response.status_code'] || a['http.status_code']) || undefined, rl: a['http.response.body.size'] != null ? Number(a['http.response.body.size']) : undefined, h };
        }
        // 아래 구간들을 시작 순서대로 단계로 편다 (다른 요청의 시작점은 건너뛴다)
        const walked = new Set(); // 잘못된 데이터가 서로를 부모로 가리켜도 끝없이 돌지 않게
        const walk = (id) => {
          if (walked.has(id)) return;
          walked.add(id);
          for (const c of (kids.get(id) || []).sort((x, y) => (nano(x.startTimeUnixNano) < nano(y.startTimeUnixNano) ? -1 : 1))) {
            if (c.kind === KIND_SERVER || c.kind === KIND_CONSUMER) continue;
            const st = stepOf(c, attrs(c.attributes), start);
            if (st.t === 'sql') { tx.sqlTime += st.el; tx.sqlCount++; } else if (st.t === 'api') { tx.apiTime += st.el; remember(c.spanId, tx.id + tx.steps.length.toString(16).padStart(4, '0')); }
            own(c.spanId, tx.id, service);
            if (tx.steps.length < 300) tx.steps.push(st);
            walk(c.spanId);
          }
        };
        own(r.spanId, tx.id, service);
        walk(r.spanId);
        if (!out.has(service)) out.set(service, []);
        out.get(service).push(tx);
      }
    }
    return { out, spans };
  }

  function traces(body, force) {
    const { out, spans } = convert(body || {}, force);
    let tx = 0;
    for (const [service, list] of out) { tx += list.length; ingest({ type: 'app', agent: service, tx: list, active: [], otel: true }); }
    return { spans, tx, services: [...out.keys()] };
  }
  // 끝내 부모가 오지 않은 것(부모가 유실됐거나 아주 오래 걸리는 일)은 그것만으로 요청 하나를 만든다
  function late(now = Date.now()) {
    for (const [k, p] of [...pend]) {
      if (now - p.at < waitMs) continue;
      pend.delete(k); pendN -= p.spans.length;
      try { scope.run(p.who, () => traces({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: p.service } }] }, scopeSpans: [{ spans: p.spans }] }] }, true)); } catch (e) { console.error('OpenTelemetry 기록을 처리하지 못했습니다: ' + e.message); }
    }
  }
  setInterval(late, Math.min(5000, waitMs)).unref();

  return { txOf: (spanId) => (spanTx.get(spanId) || {}).tx || null, traces, late };
};
