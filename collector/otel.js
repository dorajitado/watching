// OpenTelemetry 수신: 표준 에이전트(OTel SDK · Collector)가 보내는 추적 데이터(OTLP/HTTP JSON)를 받아
// 이 솔루션의 요청(트랜잭션) 형식으로 바꾼다. 어떤 언어든 OTel 을 붙인 서비스가 "애플리케이션" 대상으로 나타난다.
//
//   보내는 쪽 설정 (환경 변수)
//     OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=<수집 서버>/v1/traces
//     OTEL_EXPORTER_OTLP_PROTOCOL=http/json            ← JSON 만 받는다 (protobuf 는 받지 않는다)
//     OTEL_EXPORTER_OTLP_HEADERS=x-watching-key=<프로젝트 키>
//     OTEL_SERVICE_NAME=<대시보드에 나올 이름>
const KIND_SERVER = 2, KIND_CLIENT = 3, KIND_PRODUCER = 4, KIND_CONSUMER = 5;

module.exports = function createOtel({ ingest }) {
  // 다른 서비스가 부른 요청을 호출한 쪽 단계에 잇기 위한 표: 호출 구간(span) 번호 → "요청번호+단계번호"
  const links = new Map();
  // 구간 번호 → 그 구간이 속한 요청 번호 (로그를 요청과 잇는 데 쓴다)
  const spanTx = new Map();
  const own = (spanId, txId) => { spanTx.set(spanId, txId); if (spanTx.size > 50000) spanTx.delete(spanTx.keys().next().value); };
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
    if (a['db.system'] || a['db.system.name'] || sql) {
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

  // 받은 묶음 → 서비스별 요청 목록
  function convert(body) {
    const out = new Map(); // 서비스 이름 → tx[]
    let spans = 0;
    for (const rs of body.resourceSpans || []) {
      const res = attrs(rs.resource && rs.resource.attributes);
      const service = String(res['service.name'] || 'otel-service').slice(0, 80);
      const all = [];
      for (const ss of rs.scopeSpans || rs.instrumentationLibrarySpans || []) for (const sp of ss.spans || []) all.push({ ...sp, spanId: hex(sp.spanId), parentSpanId: sp.parentSpanId ? hex(sp.parentSpanId) : '', traceId: hex(sp.traceId) });
      spans += all.length;
      const byId = new Map(all.map((s) => [s.spanId, s]));
      const kids = new Map();
      for (const s of all) if (s.parentSpanId && byId.has(s.parentSpanId)) kids.set(s.parentSpanId, [...(kids.get(s.parentSpanId) || []), s]);
      // 요청의 시작점: 밖에서 들어온 구간(SERVER · CONSUMER)이거나, 이 묶음 안에 부모가 없는 구간
      const roots = all.filter((s) => s.kind === KIND_SERVER || s.kind === KIND_CONSUMER || !s.parentSpanId || !byId.has(s.parentSpanId));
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
        // 아래 구간들을 시작 순서대로 단계로 편다 (다른 요청의 시작점은 건너뛴다)
        const walked = new Set(); // 잘못된 데이터가 서로를 부모로 가리켜도 끝없이 돌지 않게
        const walk = (id) => {
          if (walked.has(id)) return;
          walked.add(id);
          for (const c of (kids.get(id) || []).sort((x, y) => (nano(x.startTimeUnixNano) < nano(y.startTimeUnixNano) ? -1 : 1))) {
            if (c.kind === KIND_SERVER || c.kind === KIND_CONSUMER) continue;
            const st = stepOf(c, attrs(c.attributes), start);
            if (st.t === 'sql') { tx.sqlTime += st.el; tx.sqlCount++; } else if (st.t === 'api') { tx.apiTime += st.el; remember(c.spanId, tx.id + tx.steps.length.toString(16).padStart(4, '0')); }
            own(c.spanId, tx.id);
            if (tx.steps.length < 300) tx.steps.push(st);
            walk(c.spanId);
          }
        };
        own(r.spanId, tx.id);
        walk(r.spanId);
        if (!out.has(service)) out.set(service, []);
        out.get(service).push(tx);
      }
    }
    return { out, spans };
  }

  return {
    txOf: (spanId) => spanTx.get(spanId) || null,
    traces(body) {
      const { out, spans } = convert(body || {});
      let tx = 0;
      for (const [service, list] of out) { tx += list.length; ingest({ type: 'app', agent: service, tx: list, active: [], otel: true }); }
      return { spans, tx, services: [...out.keys()] };
    },
  };
};
