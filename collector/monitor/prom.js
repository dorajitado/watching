// 미들웨어의 상태 페이지 읽기: 받은 글자를 지표로 바꾸고, 템플릿이 적은 대로 계산한다. 네트워크도 저장소도 쓰지 않으므로 따로 떼어 시험할 수 있다.
//
// 읽을 수 있는 형식 (템플릿의 "read")
//   prometheus    이름{라벨="값"} 숫자     RabbitMQ · HAProxy 와 여러 도우미(exporter)가 쓰는 표준 형식
//   nginx-status  Nginx 의 stub_status 페이지
//   apache-status Apache 의 server-status?auto 페이지
//
// 읽은 결과는 모두 같은 모양이다: { m: Map(지표 이름 → [{ k: 라벨 글자, l: {라벨}, v: 숫자 }]), type: Map(지표 이름 → 종류) }

const LABEL = /\s*([A-Za-z_][\w.]*)\s*=\s*"((?:[^"\\]|\\.)*)"\s*,?/y;
const unq = (s) => (s.includes('\\') ? s.replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c)) : s);

// want: 필요한 지표 이름만 골라 읽는다 (수만 줄짜리 응답에서 몇 개만 쓸 때 빠르게). 없으면 모두 읽는다.
function parseProm(text, want) {
  const m = new Map(), type = new Map();
  for (let at = 0; at < text.length;) {
    let end = text.indexOf('\n', at);
    if (end < 0) end = text.length;
    const line = text.slice(at, end).trim();
    at = end + 1;
    if (!line) continue;
    if (line[0] === '#') { const t = /^#\s*TYPE\s+(\S+)\s+(\S+)/.exec(line); if (t) type.set(t[1], t[2]); continue; }
    const nm = /^[A-Za-z_:][\w:.]*/.exec(line);
    if (!nm || (want && !want.has(nm[0]))) continue;
    let i = nm[0].length, k = '';
    const l = Object.create(null);
    if (line[i] === '{') {
      const from = ++i;
      LABEL.lastIndex = i;
      for (let p; (p = LABEL.exec(line)); i = LABEL.lastIndex) l[p[1]] = unq(p[2]).slice(0, 200);
      while (line[i] === ' ' || line[i] === ',') i++;
      if (line[i] !== '}') continue; // 형식이 깨진 줄
      k = line.slice(from, i++);
    }
    const v = Number(line.slice(i).trim().split(/\s/)[0] || NaN);
    if (!Number.isFinite(v)) continue; // NaN · Inf 는 그릴 수 없다
    const list = m.get(nm[0]);
    if (list) list.push({ k, l, v }); else m.set(nm[0], [{ k, l, v }]);
  }
  return { m, type };
}
const flat = (o) => { const m = new Map(); for (const [k, v] of Object.entries(o)) if (Number.isFinite(v)) m.set(k, [{ k: '', l: Object.create(null), v }]); return { m, type: new Map() }; };

function parseNginx(text) {
  const a = /Active connections:\s*(\d+)/.exec(text), c = /\n\s*(\d+)\s+(\d+)\s+(\d+)/.exec(text), w = /Reading:\s*(\d+)\s*Writing:\s*(\d+)\s*Waiting:\s*(\d+)/.exec(text);
  return a && c && w ? flat({ active: +a[1], accepts: +c[1], handled: +c[2], requests: +c[3], reading: +w[1], writing: +w[2], waiting: +w[3] }) : flat({});
}
function parseApache(text) {
  const o = {};
  for (const line of text.split('\n')) { const p = /^([A-Za-z][\w ]*):\s*(\S+)\s*$/.exec(line); if (p) { if (p[1] === 'Scoreboard') o.Slots = p[2].length; else o[p[1]] = Number(p[2]); } }
  return 'BusyWorkers' in o ? flat(o) : flat({});
}
// Solr 8 은 Prometheus 형식을 직접 내지 않아, 관리 API 의 JSON(/solr/admin/metrics?wt=json)을 같은 모양으로 바꾼다. 코어마다 라벨 core 를 붙인다
function parseSolr(text) {
  const m = new Map(), type = new Map();
  let all;
  try { all = JSON.parse(text).metrics; } catch { return { m, type }; }
  if (!all || typeof all !== 'object') return { m, type };
  const put = (name, v, l = {}) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return;
    const s = { k: Object.entries(l).map(([k, x]) => `${k}="${x}"`).join(','), l: Object.assign(Object.create(null), l), v };
    if (m.has(name)) m.get(name).push(s); else m.set(name, [s]);
  };
  const jvm = all['solr.jvm'] || {}, node = all['solr.node'] || {};
  put('solr_heap_used', jvm['memory.heap.used']); put('solr_heap_max', jvm['memory.heap.max']);
  put('solr_threads', jvm['threads.count']);
  if (jvm['os.processCpuLoad'] >= 0) put('solr_cpu', jvm['os.processCpuLoad'] * 100);
  for (const [k, v] of Object.entries(jvm)) { const g = /^gc\.(.+)\.time$/.exec(k); if (g) put('solr_gc_ms_total', v, { gc: g[1] }); }
  put('solr_disk_free', node['CONTAINER.fs.usableSpace']); put('solr_disk_size', node['CONTAINER.fs.totalSpace']);
  for (const [group, d] of Object.entries(all)) {
    if (!group.startsWith('solr.core.')) continue;
    const l = { core: group.slice(10) };
    put('solr_core_docs', d['SEARCHER.searcher.numDocs'], l); put('solr_core_bytes', d['INDEX.sizeInBytes'], l);
    for (const [kind, word] of [['QUERY', 'queries'], ['UPDATE', 'updates']]) {
      let n = null, bad = null, slow = null;
      for (const [k, v] of Object.entries(d)) {
        const h = k.startsWith(`${kind}./`) && !k.startsWith(`${kind}./admin`) && /\.(requests|errors|requestTimes)$/.exec(k);
        if (!h || /\.(distrib|local)\./.test(k)) continue;
        if (h[1] === 'requests') n = (n || 0) + v;
        else if (h[1] === 'errors') bad = (bad || 0) + v.count;
        else if (v.count > 0) slow = Math.max(slow || 0, v.p95_ms);
      }
      put(`solr_core_${word}_total`, n, l); put(`solr_core_${word}_errors_total`, bad, l);
      if (kind === 'QUERY') put('solr_core_query_p95_ms', slow, l);
    }
  }
  return { m, type };
}
const READ = { prometheus: parseProm, 'nginx-status': parseNginx, 'apache-status': parseApache, 'solr-json': parseSolr };

// ---------- 계산 ----------
// 라벨 조건: "값" 같다 · "!값" 다르다 · "!" 비어 있지 않다 · "값*" 로 시작한다 · ["a", "b"] 그중 하나
const fits = (v, c) => (Array.isArray(c) ? c.some((x) => fits(v, x)) : c[0] === '!' ? !fits(v, c.slice(1)) : c.endsWith('*') ? v.startsWith(c.slice(0, -1)) : v === c);
function pick(data, spec, tail = '') {
  const name = [].concat(spec.metric).find((n) => data.m.has(n + tail)); // 이름을 여러 개 적으면 있는 것을 쓴다 (도우미의 버전마다 이름이 다르다)
  const list = name ? data.m.get(name + tail) : [];
  return spec.where ? list.filter((s) => Object.entries(spec.where).every(([k, c]) => fits(s.l[k] || '', c))) : list;
}
const RECENT = 300000; // recent · resets 가 세는 기간 (5분)
const AGG = { sum: (a) => a.reduce((x, y) => x + y, 0), max: (a) => a.reduce((x, y) => Math.max(x, y), -Infinity), min: (a) => a.reduce((x, y) => Math.min(x, y), Infinity), avg: (a) => AGG.sum(a) / a.length, count: (a) => a.length };
const keyOf = (l, by) => JSON.stringify(by.map((b) => l[b] || ''));

// 지표 하나를 by 라벨로 묶어 계산한다 → Map(묶음 → 숫자). st 는 지난번에 읽은 값을 기억하는 곳.
//   now    지금 값 그대로 (기본)          rate   1초에 얼마나 늘었나 (계속 늘어나는 수)
//   recent 최근 5분 동안 늘어난 양        resets 최근 5분 동안 0 으로 돌아간 횟수 (= 다시 시작한 횟수)
//   avg    분포 지표의 평균 (_sum / _count)
function calc(spec, id, data, st, now, by) {
  const out = new Map(), kind = spec.calc || 'now', f = (spec.mul || 1) / (spec.div || 1);
  const group = (list, val) => { const g = new Map(); for (const s of list) { const k = keyOf(s.l, by), v = val(s); if (v == null) continue; if (g.has(k)) g.get(k).push(v); else g.set(k, [v]); } return g; };
  if (kind === 'now') {
    const w = spec.weights;
    for (const [k, a] of group(pick(data, spec), (s) => (w ? (s.l[w.label] in w.map ? s.v * w.map[s.l[w.label]] : null) : s.v))) out.set(k, AGG[spec.agg || 'sum'](a) * f);
    return out;
  }
  const old = st.get(id), grown = (list, prev) => group(list, (s) => { const p = prev.get(s.k); return p == null ? null : s.v >= p ? s.v - p : s.v; }); // 줄어들었으면 다시 시작한 것이므로 지금 값만큼 늘었다고 본다. 처음 보는 것은 세지 않는다
  if (kind === 'avg') {
    const sum = pick(data, spec, '_sum'), cnt = pick(data, spec, '_count'), save = { t: now, a: new Map(sum.map((s) => [s.k, s.v])), b: new Map(cnt.map((s) => [s.k, s.v])) };
    if (old) { const a = grown(sum, old.a), b = grown(cnt, old.b); for (const k of group(cnt, () => 0).keys()) { const n = AGG.sum(b.get(k) || [0]); out.set(k, n > 0 ? (AGG.sum(a.get(k) || [0]) / n) * f : null); } }
    st.set(id, save);
    return out;
  }
  const list = pick(data, spec), all = group(list, (s) => s.v);
  if (kind === 'rate') {
    if (old && now > old.t) { const g = grown(list, old.v); for (const k of all.keys()) out.set(k, (AGG.sum(g.get(k) || [0]) / ((now - old.t) / 1000)) * f); }
    st.set(id, { t: now, v: new Map(list.map((s) => [s.k, s.v])) });
    return out;
  }
  // recent · resets: 있었던 일을 5분 동안 기억해 두고 센다. 다시 시작은 묶음의 합계로 본다 (컨테이너가 다시 뜨면 라벨이 달라질 수 있다).
  const log = (old ? old.log : []).filter((e) => now - e.t < RECENT);
  if (kind === 'recent' && old) for (const [k, a] of grown(list, old.v)) { const n = AGG.sum(a); if (n > 0) log.push({ t: now, k, n }); }
  const sums = new Map([...all].map(([k, a]) => [k, AGG.sum(a)]));
  if (kind === 'resets' && old) { for (const [k, v] of sums) if (old.sums.has(k) && v < old.sums.get(k)) log.push({ t: now, k, n: 1 }); for (const [k, v] of old.sums) if (!sums.has(k)) sums.set(k, v); }
  if (sums.size > 5000) sums.clear(); // 이름이 계속 바뀌는 대상에서 기억이 끝없이 늘지 않게 한다
  for (const k of all.keys()) out.set(k, 0);
  for (const e of log) if (all.has(e.k)) out.set(e.k, out.get(e.k) + e.n * f); // 지금 없는 것은 세지 않는다
  st.set(id, { t: now, v: kind === 'recent' ? new Map(list.map((s) => [s.k, s.v])) : null, sums, log });
  return out;
}

// 이미 구한 값들로 만드는 값. a · b 가 하나라도 없으면 없음(null)이다.
function derive(spec, get) {
  if (spec.pct) { const [a, b] = spec.pct.map(get); return a == null || b == null || !(b > 0) ? null : (a / b) * 100; }
  if (spec.per) { const [a, b] = spec.per.map(get); return a == null || b == null || !(b > 0) ? null : (a / b) * (spec.mul || 1); } // a 를 b 로 나눈 값 (예: 걸린 시간 ÷ 횟수 = 평균)
  if (spec.minus) { const [a, b] = spec.minus.map(get); return a == null || b == null ? null : Math.max(0, a - b); }
  if (spec.plus) { const a = spec.plus.map(get); return a.some((x) => x == null) ? null : AGG.sum(a); }
  return undefined;
}
const CMP = { '>': (a, b) => a > b, '>=': (a, b) => a >= b, '<': (a, b) => a < b, '<=': (a, b) => a <= b, '=': (a, b) => a === b };
// 표의 한 줄이 조건에 모두 맞는가. 조건 = [칸, 비교, 숫자 또는 "@알림"(그 알림의 기준값)]
const rowFits = (row, conds, limitOf) => conds.every(([c, op, n]) => { const v = row.v[c], lim = typeof n === 'string' ? limitOf(n.slice(1)) : n; return v != null && lim != null && CMP[op](v, lim); });

// 템플릿이 적은 값과 표를 모두 구한다
function compute(tpl, data, st, now, limitOf = () => null) {
  let rows = [];
  if (tpl.table) {
    const T = tpl.table, map = new Map();
    for (const c of T.cols) {
      if (!c.metric) continue;
      for (const [k, v] of calc(c, 't.' + c.id, data, st, now, T.by)) {
        if (!map.has(k)) { const names = JSON.parse(k).filter((x) => x && x !== '/'); map.set(k, { name: names.join(' / ').slice(0, 160) || '(이름 없음)', v: {} }); }
        map.get(k).v[c.id] = v;
      }
    }
    rows = [...map.values()];
    for (const r of rows) for (const c of T.cols) { if (!c.metric) r.v[c.id] = derive(c, (x) => r.v[x]); if (r.v[c.id] === undefined) r.v[c.id] = c.zero ? 0 : null; }
    for (const r of rows) { const s = (T.states || []).find((x) => rowFits(r, x.if, limitOf)); if (s) { r.lv = s.level; r.st = s.text; } }
  }
  const values = {};
  for (const [id, spec] of Object.entries(tpl.values)) {
    let v;
    if (spec.rows) v = tpl.table && rows.length ? rows.filter((r) => rowFits(r, spec.rows, limitOf)).length : null;
    else if (spec.metric) { v = calc(spec, 'v.' + id, data, st, now, []).get('[]'); if (v === undefined) v = spec.zero && data.m.size ? 0 : null; } else v = derive(spec, (x) => values[x]);
    values[id] = v == null || !Number.isFinite(v) ? null : v;
  }
  return { values, rows };
}

// 템플릿이 쓰는 지표 이름 모두 (필요한 줄만 읽기 위해)
function wanted(tpl) {
  const s = new Set(tpl.up ? [].concat(tpl.up) : []);
  for (const c of [...Object.values(tpl.values), ...(tpl.table ? tpl.table.cols : [])]) for (const n of c.metric ? [].concat(c.metric) : []) for (const x of c.calc === 'avg' ? [n + '_sum', n + '_count'] : [n]) s.add(x);
  return s;
}

// 직접 입력: 그 주소에 어떤 지표가 있는지 훑어, 고를 수 있는 목록으로 만든다
function discover(data) {
  const seen = new Map();
  for (const [name, list] of data.m) {
    if (/_(bucket|created)$/.test(name)) continue;
    const base = name.replace(/_(sum|count)$/, ''), bt = data.type.get(base);
    if (base !== name && (bt === 'histogram' || bt === 'summary')) { if (data.m.has(base + '_count')) seen.set(base, { metric: base, type: '분포', calc: 'avg', n: list.length }); continue; }
    if (data.type.get(name) === 'summary') { if (!seen.has(name)) seen.set(name, { metric: name, type: '분포', calc: 'avg', n: list.length }); continue; }
    const cnt = data.type.get(name) === 'counter' || data.type.get(name.replace(/_total$/, '')) === 'counter' || (!data.type.has(name) && name.endsWith('_total'));
    seen.set(name, { metric: name, type: cnt ? '늘어나는 수' : '지금 값', calc: cnt ? 'rate' : 'now', n: list.length, now: cnt ? undefined : AGG.sum(list.map((s) => s.v)) });
  }
  const dull = (n) => /^(go_|process_|promhttp_|python_|scrape_|jvm_info|nodejs_version)/.test(n); // 어느 프로그램에나 있는 것은 뒤로 보낸다
  return [...seen.values()].sort((a, b) => dull(a.metric) - dull(b.metric)).slice(0, 1000).map((x) => ({ ...x, ...unitOf(x) }));
}
// 이름으로 단위를 정한다: _bytes 는 MB, _seconds 의 평균은 ms
function unitOf({ metric, calc: c }) {
  const n = metric.replace(/_total$/, ''), byte = /_bytes$/.test(n), sec = /_seconds$/.test(n);
  if (c === 'rate') return byte ? { unit: 'KB/초', div: 1024 } : { unit: sec ? '초/초' : '건/초' };
  if (byte) return { unit: 'MB', div: 1048576 };
  if (sec && c === 'avg') return { unit: 'ms', mul: 1000 };
  return { unit: sec ? '초' : '' };
}

module.exports = { READ, parseProm, parseNginx, parseApache, calc, compute, wanted, discover, unitOf, rowFits, CMP, fits };
