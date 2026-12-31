// OTLP(OpenTelemetry) 추적 데이터의 protobuf 형식을 JSON 형식과 같은 모양의 객체로 푼다.
// 라이브러리 없이 필요한 항목만 읽는다. 모르는 항목은 건너뛴다.
//   ExportTraceServiceRequest{1 resource_spans} · ResourceSpans{1 resource, 2 scope_spans} · Resource{1 attributes}
//   ScopeSpans{2 spans} · Span{1 trace_id, 2 span_id, 4 parent_span_id, 5 name, 6 kind, 7 start, 8 end, 9 attributes, 15 status}
//   Status{2 message, 3 code} · KeyValue{1 key, 2 value} · AnyValue{1 string, 2 bool, 3 int, 4 double, 5 array, 7 bytes}
function fields(buf) {
  const out = [];
  let p = 0;
  const varint = () => {
    let r = 0n, s = 0n;
    for (;;) {
      if (p >= buf.length || s > 63n) throw new Error('잘린 데이터');
      const b = buf[p++];
      r |= BigInt(b & 0x7f) << s;
      if (!(b & 0x80)) return r;
      s += 7n;
    }
  };
  const take = (n) => { if (n < 0 || p + n > buf.length) throw new Error('잘린 데이터'); const v = buf.subarray(p, p + n); p += n; return v; };
  while (p < buf.length) {
    const key = Number(varint());
    const no = key >>> 3, wt = key & 7;
    if (wt === 0) out.push([no, wt, varint()]);
    else if (wt === 1) out.push([no, wt, take(8)]);
    else if (wt === 2) out.push([no, wt, take(Number(varint()))]);
    else if (wt === 5) out.push([no, wt, take(4)]);
    else throw new Error('알 수 없는 형식');
    if (out.length > 200000) throw new Error('항목이 너무 많습니다');
  }
  return out;
}
const str = (b) => b.toString('utf8');
function anyValue(buf, depth = 0) {
  for (const [no, wt, v] of fields(buf)) {
    if (no === 1 && wt === 2) return { stringValue: str(v) };
    if (no === 2 && wt === 0) return { boolValue: v !== 0n };
    if (no === 3 && wt === 0) return { intValue: String(BigInt.asIntN(64, v)) };
    if (no === 4 && wt === 1) return { doubleValue: v.readDoubleLE(0) };
    if (no === 5 && wt === 2 && depth < 4) return { arrayValue: { values: fields(v).filter(([n, w]) => n === 1 && w === 2).slice(0, 50).map(([, , x]) => anyValue(x, depth + 1)) } };
    if (no === 7 && wt === 2) return { stringValue: v.toString('hex') };
  }
  return {};
}
function keyValue(buf) {
  const o = { key: '', value: {} };
  for (const [no, wt, v] of fields(buf)) { if (no === 1 && wt === 2) o.key = str(v); else if (no === 2 && wt === 2) o.value = anyValue(v); }
  return o;
}
function span(buf) {
  const s = { attributes: [] };
  for (const [no, wt, v] of fields(buf)) {
    if (wt === 2) {
      if (no === 1) s.traceId = v.toString('hex');
      else if (no === 2) s.spanId = v.toString('hex');
      else if (no === 4) { if (v.length) s.parentSpanId = v.toString('hex'); }
      else if (no === 5) s.name = str(v);
      else if (no === 9) { if (s.attributes.length < 200) s.attributes.push(keyValue(v)); }
      else if (no === 15) { s.status = {}; for (const [n, w, x] of fields(v)) { if (n === 2 && w === 2) s.status.message = str(x); else if (n === 3 && w === 0) s.status.code = Number(x); } }
    } else if (wt === 0 && no === 6) s.kind = Number(v);
    else if (wt === 1 && no === 7) s.startTimeUnixNano = String(v.readBigUInt64LE(0));
    else if (wt === 1 && no === 8) s.endTimeUnixNano = String(v.readBigUInt64LE(0));
  }
  return s;
}
module.exports = function decodeTraces(buf) {
  const resourceSpans = [];
  for (const [no, wt, rs] of fields(buf)) {
    if (no !== 1 || wt !== 2) continue;
    const one = { resource: { attributes: [] }, scopeSpans: [] };
    for (const [n, w, v] of fields(rs)) {
      if (w !== 2) continue;
      if (n === 1) { for (const [a, b, kv] of fields(v)) if (a === 1 && b === 2) one.resource.attributes.push(keyValue(kv)); }
      else if (n === 2) { const ss = { spans: [] }; for (const [a, b, sp] of fields(v)) if (a === 2 && b === 2) ss.spans.push(span(sp)); one.scopeSpans.push(ss); }
    }
    resourceSpans.push(one);
  }
  return { resourceSpans };
};

// ---------- 로그 · 지표 (같은 방식으로 필요한 항목만) ----------
//   LogsData{1 resource_logs{1 resource, 2 scope_logs{2 log_records}}} · LogRecord{1 time, 2 severity_number, 3 severity_text, 5 body, 6 attributes, 9 trace_id, 10 span_id, 11 observed_time}
//   MetricsData{1 resource_metrics{1 resource, 2 scope_metrics{2 metrics}}} · Metric{1 name, 3 unit, 5 gauge, 7 sum, 9 histogram}
//   Gauge{1 data_points} · Sum{1 data_points, 2 temporality, 3 is_monotonic} · Histogram{1 data_points}
//   NumberDataPoint{3 time, 4 as_double, 6 as_int, 7 attributes} · HistogramDataPoint{3 time, 4 count, 5 sum, 9 attributes}
const resourceOf = (v) => { const r = { attributes: [] }; for (const [a, b, kv] of fields(v)) if (a === 1 && b === 2) r.attributes.push(keyValue(kv)); return r; };
function logRecord(buf) {
  const o = { attributes: [] };
  for (const [no, wt, v] of fields(buf)) {
    if (wt === 1 && no === 1) o.timeUnixNano = String(v.readBigUInt64LE(0));
    else if (wt === 1 && no === 11) o.observedTimeUnixNano = String(v.readBigUInt64LE(0));
    else if (wt === 0 && no === 2) o.severityNumber = Number(v);
    else if (wt === 2 && no === 3) o.severityText = str(v);
    else if (wt === 2 && no === 5) o.body = anyValue(v);
    else if (wt === 2 && no === 6) { if (o.attributes.length < 50) o.attributes.push(keyValue(v)); }
    else if (wt === 2 && no === 9) { if (v.length) o.traceId = v.toString('hex'); }
    else if (wt === 2 && no === 10) { if (v.length) o.spanId = v.toString('hex'); }
  }
  return o;
}
function numberPoint(buf) {
  const o = { attributes: [] };
  for (const [no, wt, v] of fields(buf)) {
    if (wt === 1 && no === 2) o.startTimeUnixNano = String(v.readBigUInt64LE(0));
    if (wt === 1 && no === 3) o.timeUnixNano = String(v.readBigUInt64LE(0));
    else if (wt === 1 && no === 4) o.asDouble = v.readDoubleLE(0);
    else if (wt === 1 && no === 6) o.asInt = String(v.readBigInt64LE(0));
    else if (wt === 2 && no === 7) { if (o.attributes.length < 20) o.attributes.push(keyValue(v)); }
  }
  return o;
}
function histPoint(buf) {
  const o = { attributes: [] };
  for (const [no, wt, v] of fields(buf)) {
    if (wt === 1 && no === 2) o.startTimeUnixNano = String(v.readBigUInt64LE(0));
    if (wt === 1 && no === 3) o.timeUnixNano = String(v.readBigUInt64LE(0));
    else if (wt === 1 && no === 4) o.count = String(v.readBigUInt64LE(0));
    else if (wt === 1 && no === 5) o.sum = v.readDoubleLE(0);
    else if (wt === 2 && no === 9) { if (o.attributes.length < 20) o.attributes.push(keyValue(v)); }
  }
  return o;
}
function metric(buf) {
  const m = {};
  const points = (v, f) => fields(v).filter(([a, b]) => a === 1 && b === 2).slice(0, 2000).map(([, , x]) => f(x));
  for (const [no, wt, v] of fields(buf)) {
    if (wt !== 2) continue;
    if (no === 1) m.name = str(v);
    else if (no === 3) m.unit = str(v);
    else if (no === 5) m.gauge = { dataPoints: points(v, numberPoint) };
    else if (no === 7) { m.sum = { dataPoints: points(v, numberPoint) }; for (const [a, b, x] of fields(v)) { if (b === 0 && a === 2) m.sum.aggregationTemporality = Number(x); else if (b === 0 && a === 3) m.sum.isMonotonic = x !== 0n; } }
    else if (no === 9) { m.histogram = { dataPoints: points(v, histPoint) }; for (const [a, b, x] of fields(v)) if (b === 0 && a === 2) m.histogram.aggregationTemporality = Number(x); }
  }
  return m;
}
const outer = (buf, listKey, scopeKey, itemKey, item) => {
  const list = [];
  for (const [no, wt, r] of fields(buf)) {
    if (no !== 1 || wt !== 2) continue;
    const one = { resource: { attributes: [] }, [scopeKey]: [] };
    for (const [n, w, v] of fields(r)) {
      if (w !== 2) continue;
      if (n === 1) one.resource = resourceOf(v);
      else if (n === 2) { const s = { [itemKey]: [] }; for (const [a, b, x] of fields(v)) if (a === 2 && b === 2) s[itemKey].push(item(x)); one[scopeKey].push(s); }
    }
    list.push(one);
  }
  return { [listKey]: list };
};
module.exports.logs = (buf) => outer(buf, 'resourceLogs', 'scopeLogs', 'logRecords', logRecord);
module.exports.metrics = (buf) => outer(buf, 'resourceMetrics', 'scopeMetrics', 'metrics', metric);
