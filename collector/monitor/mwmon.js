// 미들웨어 모니터링: Nginx · RabbitMQ · Redis 같은 프로그램의 상태 페이지를 수집 서버가 주기적으로 읽는다.
// 무엇을 읽고 어떻게 보여 주고 언제 알릴지는 제품별 템플릿(templates/*.json)에 있다. 이 파일은 모든 제품이 함께 쓰는 공통 부분이다.
const crypto = require('node:crypto');
const path = require('node:path');
const { READ, CMP, compute, wanted, discover, unitOf, rowFits } = require('./prom');
const { badName, oneLine } = require('../core/clean');
const { hide } = require('../core/secrets');

const TIMEOUT = 5000, MAX_BYTES = 20e6, MAX_ROWS = 100;
const LEVELS = ['warning', 'serious', 'critical'];
const DOWN = { id: 'down', title: '응답 없음', for: 15, level: 'critical', about: '상태 페이지를 읽을 수 없음' };
// 접속 로그를 이어 둔 것에만 있는 알림. 상태 페이지가 아니라 로그로 판단한다
const HTTP_MIN = 10, HTTP_SPAN = 60000;
const HTTP5 = { id: 'http5xx', title: '서버 에러(5xx)가 많음', op: '>', limit: 5, unit: '%', for: 0, level: 'serious', about: `최근 1분에 나간 응답 중 5xx 의 비율 (요청이 ${HTTP_MIN}건 이상일 때)` };
const WHY = {
  ECONNREFUSED: '접속을 거부했습니다 (프로그램이 꺼져 있거나 포트가 다릅니다)', ENOTFOUND: '그런 이름의 서버를 찾을 수 없습니다', EAI_AGAIN: '그런 이름의 서버를 찾을 수 없습니다',
  EHOSTUNREACH: '그 서버까지 갈 수 없습니다', ENETUNREACH: '그 서버까지 갈 수 없습니다', ETIMEDOUT: '응답이 없습니다 (방화벽을 확인하세요)', UND_ERR_CONNECT_TIMEOUT: '응답이 없습니다 (방화벽을 확인하세요)', ECONNRESET: '접속이 끊겼습니다', UND_ERR_SOCKET: '접속이 끊겼습니다',
  DEPTH_ZERO_SELF_SIGNED_CERT: '자체 서명 인증서라 믿을 수 없습니다', SELF_SIGNED_CERT_IN_CHAIN: '자체 서명 인증서라 믿을 수 없습니다', UNABLE_TO_VERIFY_LEAF_SIGNATURE: '인증서를 확인할 수 없습니다', CERT_HAS_EXPIRED: '인증서가 만료됐습니다',
};
const n1 = (v) => (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10).toLocaleString('ko-KR');

module.exports = function createMwmon(S) {
  const { storage, targets, touch, broadcast, setAlert, alertState, firing, ops, DATA_DIR } = S;
  const db = storage.db;
  db.exec('CREATE TABLE IF NOT EXISTS mw_samples (name TEXT, t REAL, ok REAL, body TEXT); CREATE INDEX IF NOT EXISTS mw_samples_i ON mw_samples (name, t);');
  const ins = db.prepare('INSERT INTO mw_samples VALUES (?, ?, ?, ?)');
  const clean = () => storage.purgeOld('mw_samples', ['name'], 't', Date.now() - storage.keepMs);
  setInterval(clean, 3600000).unref();

  const templates = require('./templates')([path.join(__dirname, '..', 'templates'), path.join(DATA_DIR, 'templates')]);
  S.mws = storage.getSetting('mws') || []; // [{ name, tpl, url, interval(초), alerts: { 알림: { on, limit, for, level } }, conds: [직접 더한 조건], picks: [직접 고른 지표], seq }]
  const save = () => storage.setSetting('mws', S.mws);
  for (const e of S.mws) if (!targets.has(`mw:${e.name}`)) targets.set(`mw:${e.name}`, { kind: 'mw', name: e.name, first: Date.now(), last: 0 });

  // 이 프로그램이 남기는 로그: 어느 대상의 어느 파일인지 이어 두면(e.logs) 이 대상의 화면에서 본다. 줄은 그 서버의 에이전트가 보내고, 여기서는 가리키기만 한다
  const linksOf = () => S.mws.flatMap((e) => (e.logs || []).map((l) => ({ ...l, mw: e.name })));
  S.logs.startLinks(linksOf());

  const live = new Map(); // 이름 → { st: 계산에 쓰는 지난 값, at: 마지막으로 읽기 시작한 때, busy, last: 마지막 결과, spark: 카드에 그릴 최근 값, hold: 조건이 이어진 시간, seen: 표에 있던 이름들 }
  const newLive = () => ({ st: new Map(), at: 0, busy: false, last: null, spark: [], hold: new Map(), seen: new Map() });
  const liveOf = (name) => { let v = live.get(name); if (!v) live.set(name, (v = newLive())); return v; };

  // ---------- 템플릿 ----------
  // "직접 입력"은 사용자가 고른 지표로 그 자리에서 템플릿을 만든다
  function tplOf(e) {
    const t = templates.get(e.tpl);
    if (!t || !t.pick) return t;
    const values = {}, charts = [];
    for (const p of e.picks || []) { const u = unitOf(p); values[p.id] = { metric: p.metric, calc: p.calc, mul: u.mul, div: u.div }; charts.push({ value: p.id, title: p.title, unit: u.unit }); }
    return { ...t, values, kpis: charts.slice(0, 4), charts, alerts: [] };
  }
  // 값의 이름과 단위: 그래프나 숫자 칸에 있으면 그것을, 없으면 값에 적어 둔 title 을 쓴다
  const namesOf = (tpl) => [...tpl.charts, ...(tpl.kpis || []), ...Object.entries(tpl.values).filter(([, s]) => s.title).map(([value, s]) => ({ value, title: s.title, unit: s.unit }))];
  const labelOf = (tpl, id) => namesOf(tpl).find((c) => c.value === id) || { title: id, unit: '' };
  // 이 대상에 쓰는 알림 목록: 응답 없음 + 템플릿이 정한 것(사용자가 바꾼 값 적용) + 직접 더한 조건
  function alertsOf(e, tpl) {
    const own = (a) => { const o = (e.alerts || {})[a.id] || {}; return { ...a, on: o.on !== false, limit: a.limit != null && !a.fixed && Number.isFinite(o.limit) ? o.limit : a.limit, for: Number.isFinite(o.for) ? o.for : a.for || 0, level: LEVELS.includes(o.level) ? o.level : a.level || 'warning', base: { limit: a.limit, for: a.for || 0, level: a.level || 'warning' } }; };
    return [own(DOWN), ...((e.logs || []).length ? [own(HTTP5)] : []), ...(tpl && tpl.alerts ? tpl.alerts.map(own) : []), ...(e.conds || []).filter((c) => tpl && tpl.values && tpl.values[c.value]).map((c) => ({ ...own(c), mine: true }))]
      .map((a) => { if (!a.value || !tpl) return a; const l = labelOf(tpl, a.value); return { ...a, label: l.title, unit: a.unit != null ? a.unit : l.unit || '' }; });
  }
  const limitFrom = (list) => (id) => { const a = list.find((x) => x.id === id); return a ? a.limit : null; };

  // ---------- 읽기 ----------
  // 사람이 적은 주소를 다듬는다: http:// 를 빼먹었거나 경로 없이 적었으면 채워 준다
  function fixUrl(raw, tpl) {
    let s = oneLine(raw, 500).trim();
    if (!s) return { error: '주소를 넣으세요' };
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s;
    let u;
    try { u = new URL(s); } catch { return { error: '주소 모양이 잘못되었습니다' }; }
    if (!/^https?:$/.test(u.protocol)) return { error: 'http:// 또는 https:// 로 시작하는 주소를 넣으세요' };
    if (u.username || u.password) return { error: '주소에 계정 · 비밀번호를 넣을 수 없습니다. 수집 서버의 IP 만 허용하는 방법을 쓰세요' };
    if (u.pathname === '/' && !u.search) { const d = new URL(tpl.path, u); u.pathname = d.pathname; u.search = d.search; }
    if (tpl.read === 'apache-status' && !/[?&]auto\b/.test(u.search)) u.search = '?auto';
    u.hash = '';
    return { url: u.href };
  }
  async function getText(url) {
    try {
      const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT), headers: { accept: 'text/plain;version=0.0.4, text/plain;q=0.9, */*;q=0.1' } });
      if (!r.ok) { r.body && r.body.cancel().catch(() => {}); return { error: r.status === 401 || r.status === 403 ? `접근이 막혀 있습니다 (HTTP ${r.status}). 수집 서버의 IP 를 허용했는지 확인하세요. 어떤 IP 로 접속했는지는 그 서버의 접속 로그에 찍혀 있습니다` : r.status === 404 ? '그 주소에 페이지가 없습니다 (HTTP 404). 경로를 확인하세요' : `HTTP ${r.status} 로 답했습니다` }; }
      const parts = [];
      let bytes = 0;
      for await (const c of r.body || []) { bytes += c.length; if (bytes > MAX_BYTES) return { error: '응답이 너무 큽니다 (20MB 넘음)' }; parts.push(c); }
      return { text: Buffer.concat(parts).toString('utf8'), bytes };
    } catch (e) {
      const code = (e.cause && (e.cause.code || (e.cause.errors && e.cause.errors[0] && e.cause.errors[0].code))) || e.code;
      return { slow: e.name === 'TimeoutError', error: e.name === 'TimeoutError' ? `${TIMEOUT / 1000}초 안에 답하지 않았습니다 (방화벽이나 주소를 확인하세요)` : WHY[code] || hide(String(code || e.message)).slice(0, 120) };
    }
  }
  // 상태 페이지를 읽어 지표로 바꾼다 → { data, bytes, partial } 또는 { error }
  async function read(tpl, url, all) {
    const u = new URL(url), base = new URL(tpl.path, u).pathname, prefix = u.pathname.endsWith(base) ? u.pathname.slice(0, -base.length) : '';
    const got = await Promise.all([url, ...(tpl.more || []).map((p) => u.origin + prefix + p)].map(getText));
    if (got[0].slow && tpl.how === 'helper') return { error: `${TIMEOUT / 1000}초 안에 답하지 않았습니다. 도우미가 ${tpl.name} 에 접속하지 못해 기다리는 중일 수 있습니다 (도우미에 적은 ${tpl.name} 주소를 먼저 보고, 그다음 도우미 주소와 방화벽을 확인하세요)` };
    if (got[0].error) return { error: got[0].error };
    const want = all ? null : wanted(tpl), data = { m: new Map(), type: new Map() };
    got.forEach((g, i) => {
      if (g.error) return;
      const d = READ[tpl.read](g.text, want);
      g.found = d.m.size;
      for (const [k, v] of d.m) if (!i || !data.m.has(k)) data.m.set(k, v);
      for (const [k, v] of d.type) if (!data.type.has(k)) data.type.set(k, v);
    });
    if (!data.m.size && !data.type.size) {
      const html = /^\s*<(!doctype|html|\?xml)/i.test(got[0].text);
      return { error: html ? `지표가 아니라 웹 페이지가 왔습니다. 주소가 ${tpl.path} 로 끝나는지 확인하세요` : tpl.read === 'prometheus' ? '이 주소에는 읽을 수 있는 지표가 없습니다' : `${tpl.name} 의 상태 페이지가 아닙니다. 주소가 ${tpl.path} 로 끝나는지 확인하세요` };
    }
    const up = tpl.up ? data.m.get([].concat(tpl.up).find((n) => data.m.has(n))) : null;
    if (up && !up.some((s) => s.v > 0)) return { error: `도우미는 켜져 있지만 ${tpl.name} 에 접속하지 못하고 있습니다`, bytes: got[0].bytes };
    return { data, bytes: got.reduce((a, g) => a + (g.bytes || 0), 0), partial: got.slice(1).some((g) => g.error) };
  }
  const lacking = (tpl, values) => (tpl.need || []).filter((id) => values[id] == null).map((id) => [].concat(tpl.values[id].metric || id)[0]);
  // 값은 왔는데 이름이 비어 걸러진 것인가: 새 Docker(29~)에서 옛 cAdvisor 는 컨테이너마다 값을 주면서 이름은 비워 둔다
  function lackText(tpl, names, data) {
    if (tpl.unnamed) {
      const u = tpl.unnamed, re = new RegExp(u.id), n = (data.m.get(u.metric) || []).filter((x) => !x.l.name && re.test(x.l.id || '')).length;
      return n ? u.text.replace('{n}', n) : u.none;
    }
    return `${tpl.how === 'helper' ? '도우미는 응답하지만' : '지표는 왔지만'} ${tpl.name} 의 값이 없습니다 (${names.join(', ')}). ${tpl.name} 이(가) 꺼져 있거나 다른 프로그램의 주소일 수 있습니다`;
  }

  async function readOnce(e, L) {
    const tpl = tplOf(e);
    if (!tpl) return { ok: false, error: `템플릿 파일이 없습니다 (${e.tpl}.json)` };
    const r = await read(tpl, e.url);
    if (r.error) return { ok: false, error: r.error, bytes: r.bytes };
    const { values, rows } = compute(tpl, r.data, L.st, Date.now(), limitFrom(alertsOf(e, tpl)));
    const lack = lacking(tpl, values);
    if (lack.length) return { ok: false, error: lackText(tpl, lack, r.data), bytes: r.bytes };
    return { ok: true, values, rows, partial: r.partial, bytes: r.bytes };
  }

  // ---------- 알림 ----------
  const keyOf = (name, id) => (id === 'down' ? `alive:mw:${name}` : `mw:${name}:${id}`);
  const hush = (name, id) => { const k = keyOf(name, id); alertState.delete(k); firing.delete(k); }; // 기준을 끄거나 지우면 울리던 알림도 조용히 내린다
  const list5 = (a) => `${a.slice(0, 5).join(', ')}${a.length > 5 ? ` 외 ${a.length - 5}개` : ''}`;
  function judge(e, tpl, r, now) {
    const L = liveOf(e.name), all = alertsOf(e, tpl), limitOf = limitFrom(all), tg = { kind: 'mw', name: e.name };
    // 조건이 정해 둔 시간만큼 이어졌나. 이미 울리고 있던 알림은 (다시 켠 직후라도) 조건이 맞는 동안 그대로 둔다.
    const held = (k, on, sec) => { if (!on) { L.hold.delete(k); return false; } if (!L.hold.has(k)) L.hold.set(k, now); return now - L.hold.get(k) >= sec * 1000 - 500; };
    if (r.ok && tpl.table && !r.partial) {
      for (const x of r.rows) { const s = L.seen.get(x.name); if (s) s.last = now; else L.seen.set(x.name, { first: now, last: now }); }
      for (const [k, s] of L.seen) if (now - s.last > 600000) L.seen.delete(k); // 없어진 지 10분이 지나면 일부러 지운 것으로 본다
    }
    for (const a of all) {
      if (!a.on) { hush(e.name, a.id); L.hold.delete(a.id); continue; }
      const key = keyOf(e.name, a.id), was = !!alertState.get(key);
      let on, detail;
      if (a.id === 'down') { on = !r.ok; detail = r.ok ? '다시 읽을 수 있습니다' : r.error; }
      else if (a.id === HTTP5.id) {
        const w = S.logs.webRate(e.logs, now - HTTP_SPAN), p = w.n ? (w.e5 / w.n) * 100 : 0;
        on = w.n >= HTTP_MIN && p > a.limit;
        detail = on ? `최근 1분 응답 ${w.n.toLocaleString('ko-KR')}건 중 ${w.e5.toLocaleString('ko-KR')}건 (${n1(p)}%, 기준 ${n1(a.limit)}% 초과)` : '지금은 기준 아래입니다';
        const ripe = held(a.id, on, a.for);
        setAlert(key, on && (ripe || was), a.level, a.title, detail, tg, true);
        continue;
      } else if (!r.ok) continue; // 읽지 못한 동안에는 판단하지 않는다
      else if (a.rows) {
        if (r.partial) continue;
        const bad = r.rows.filter((x) => rowFits(x, a.rows, limitOf)).map((x) => x.name), set = new Set(bad);
        for (const k of L.hold.keys()) if (k.startsWith(a.id + '|') && !set.has(k.slice(a.id.length + 1))) L.hold.delete(k);
        const ripe = bad.filter((n) => held(`${a.id}|${n}`, true, a.for));
        on = ripe.length > 0 || (was && bad.length > 0);
        setAlert(key, on, a.level, a.title, on ? `${list5(ripe.length ? ripe : bad)}${a.text ? ' · ' + a.text : ''}` : '지금은 해당하는 것이 없습니다', tg, true);
        continue;
      } else if (a.gone) {
        if (r.partial) continue;
        const lost = [...L.seen].filter(([, s]) => now - s.last >= Math.max(1, a.for) * 1000 && s.last - s.first >= 300000).map(([k]) => k); // 잠깐 떴다 사라지는 것(5분 미만)은 세지 않는다
        setAlert(key, lost.length > 0, a.level, a.title, lost.length ? list5(lost) : '다시 나타났거나, 없어진 지 10분이 지나 목록에서 뺐습니다', tg);
        continue;
      } else {
        const v = r.values[a.value];
        if (v == null) continue;
        if (a.op === 'drop') {
          if (!L.peak) L.peak = db.prepare(`SELECT t, json_extract(body, '$.${a.value}') AS v FROM mw_samples WHERE name = ? AND t > ? AND ok = 1`).all(e.name, now - 3600000).filter((x) => x.v != null);
          L.peak = L.peak.filter((x) => now - x.t < 3600000);
          L.peak.push({ t: now, v });
          const top = L.peak.reduce((m, x) => Math.max(m, x.v), v);
          on = v < top;
          detail = `지금 ${n1(v)}${a.unit}${on ? ` (최근 1시간 안에는 ${n1(top)}${a.unit})` : ''}`;
        } else {
          on = CMP[a.op](v, a.limit);
          detail = a.text ? (on ? a.text : `지금은 정상입니다`) : `${a.label} ${n1(v)}${a.unit} (기준 ${n1(a.limit)}${a.unit} ${{ '>': '초과', '>=': '이상', '<': '미만', '<=': '이하', '=': '' }[a.op]})`;
        }
      }
      const ripe = held(a.id, on, a.for);
      setAlert(key, on && (ripe || was), a.level, a.title, detail, tg, a.id !== 'down' && a.op !== 'drop');
    }
  }
  const firingOf = (name, list) => list.filter((a) => alertState.get(keyOf(name, a.id))).map((a) => ({ id: a.id, title: a.title, level: a.level, detail: (firing.get(keyOf(name, a.id)) || {}).detail || '' }));

  // 나쁜 것부터, 그다음은 템플릿이 정한 칸이 큰 순서로
  function order(tpl, rows) {
    const rank = { critical: 3, serious: 2, warning: 1 }, k = tpl.table && tpl.table.sort;
    return [...rows].sort((a, b) => (rank[b.lv] || 0) - (rank[a.lv] || 0) || (b.v[k] || 0) - (a.v[k] || 0) || a.name.localeCompare(b.name)).slice(0, MAX_ROWS);
  }

  async function poll(e) {
    const L = liveOf(e.name);
    if (L.busy) return;
    L.busy = true;
    try {
      const r = await readOnce(e, L), now = Date.now();
      if (!S.mws.includes(e) || live.get(e.name) !== L) return; // 읽는 사이에 지웠거나 고쳤다
      const tpl = tplOf(e);
      if (r.ok) touch('mw', e.name, { os: tpl.name, host: new URL(e.url).hostname });
      ins.run(e.name, now, r.ok ? 1 : 0, r.ok ? JSON.stringify(Object.fromEntries(Object.entries(r.values).map(([k, v]) => [k, v == null ? null : Math.round(v * 1000) / 1000]))) : null);
      ops.usage('mw', e.name, r.bytes || 0);
      judge(e, tpl || { values: {}, charts: [], alerts: [] }, r, now);
      L.last = { t: now, ok: r.ok, error: r.error || '', values: r.values || {}, rows: r.ok ? order(tpl, r.rows) : [], total: r.ok ? r.rows.length : 0, partial: !!r.partial, okAt: r.ok ? now : (L.last && L.last.okAt) || 0 };
      const line = tpl && tpl.charts && tpl.charts[0] ? L.last.values[tpl.charts[0].value] : null;
      if (line != null) { L.spark.push(line); while (L.spark.length > sparkMax(e.interval)) L.spark.shift(); }
      broadcast('mw', { agent: e.name, ...L.last, firing: firingOf(e.name, alertsOf(e, tpl)) });
    } catch (err) {
      console.error(`미들웨어 읽기 실패 (${e.name}):`, (err && err.stack) || err);
    } finally { L.busy = false; }
  }
  setInterval(() => {
    const now = Date.now();
    for (const e of S.mws) { const L = liveOf(e.name); if (now - L.at >= e.interval * 1000 - 200 && !L.busy) { L.at = now; poll(e); } }
  }, 1000);

  // ---------- 추가 · 고치기 · 지우기 ----------
  const cleanAlerts = (src, old = {}) => {
    const out = { ...old };
    for (const [id, a] of Object.entries(src && typeof src === 'object' ? src : {}).slice(0, 60)) {
      if (!/^[a-z][A-Za-z0-9]{0,30}$/.test(id) || id in Object.prototype || !a || typeof a !== 'object') continue;
      const o = {};
      if (a.on === false) o.on = false;
      if (a.limit !== '' && a.limit != null && Number.isFinite(Number(a.limit))) o.limit = Number(a.limit);
      if (a.for !== '' && a.for != null && Number.isFinite(Number(a.for))) o.for = Math.min(3600, Math.max(0, Math.round(Number(a.for))));
      if (LEVELS.includes(a.level)) o.level = a.level;
      out[id] = o;
    }
    return out;
  };
  const cleanConds = (src, tpl) => (Array.isArray(src) ? src : []).filter((c) => c && tpl.values[c.value] && ['>', '<'].includes(c.op) && c.limit !== '' && c.limit != null && Number.isFinite(Number(c.limit))).slice(0, 20).map((c) => ({
    id: /^c[a-f0-9]{8}$/.test(c.id) ? c.id : 'c' + crypto.randomBytes(4).toString('hex'),
    title: oneLine(c.title, 60).trim() || `${labelOf(tpl, c.value).title} ${c.op === '>' ? '높음' : '낮음'}`,
    value: c.value, op: c.op, limit: Number(c.limit), for: Math.min(3600, Math.max(0, Math.round(Number(c.for)) || 0)), level: LEVELS.includes(c.level) ? c.level : 'warning',
  }));
  function cleanPicks(src, e) {
    const old = e.picks || [], out = [];
    for (const p of Array.isArray(src) ? src : []) {
      if (!p || typeof p.metric !== 'string' || !/^[A-Za-z_:][\w:.]{0,200}$/.test(p.metric) || !['now', 'rate', 'avg'].includes(p.calc) || out.length >= 8 || out.some((x) => x.metric === p.metric)) continue;
      const had = old.find((x) => x.metric === p.metric && x.calc === p.calc);
      out.push({ id: had ? had.id : `v${(e.seq = (e.seq || 0) + 1)}`, metric: p.metric, calc: p.calc, title: oneLine(p.title, 60).trim() || p.metric });
    }
    return out;
  }
  // 새로 더하거나 고친다 → { name } 또는 { error }
  function put(body) {
    const name = oneLine(body.name, 40).trim(), old = S.mws.find((x) => x.name === name);
    if (!name || name.includes('/') || badName(name)) return { error: '이름을 넣으세요 (/ 는 쓸 수 없습니다)' };
    if (body.edit === true ? !old : old) return { error: old ? '같은 이름이 이미 있습니다' : '없는 대상입니다' };
    const tpl = templates.get(String(old ? old.tpl : body.tpl || ''));
    if (!tpl || !tpl.read) return { error: '없는 템플릿입니다' };
    const e = old ? { ...old } : { name, tpl: tpl.id, url: '', interval: tpl.interval || 10, alerts: {}, conds: [], picks: [] };
    if (!old || body.url != null) { const u = fixUrl(body.url, tpl); if (u.error) return u; e.url = u.url; }
    if (body.interval != null) e.interval = Math.min(3600, Math.max(5, Math.round(Number(body.interval)) || 10));
    if (tpl.pick && (!old || body.picks != null)) { e.picks = cleanPicks(body.picks, e); if (!e.picks.length) return { error: '볼 지표를 하나 이상 고르세요' }; }
    if (body.alerts != null) e.alerts = cleanAlerts(body.alerts, e.alerts);
    if (body.conds != null) e.conds = cleanConds(body.conds, tplOf(e));
    if (body.logs != null) {
      const list = (Array.isArray(body.logs) ? body.logs : []).slice(0, 10).map(S.logs.cleanLink), wrong = list.find((l) => l.error);
      if (wrong) return { error: wrong.error };
      e.logs = list.filter((l, i) => list.findIndex((x) => x.kind === l.kind && x.name === l.name && x.src === l.src) === i);
    }
    if (old) {
      const keep = new Set(alertsOf(e, tplOf(e)).map((a) => a.id));
      for (const a of alertsOf(old, tplOf(old))) if (!keep.has(a.id)) hush(name, a.id);
      if (e.url !== old.url) live.delete(name); // 다른 프로그램을 읽게 됐으므로 지난 값과 비교하지 않는다
      S.mws = S.mws.map((x) => (x === old ? e : x));
    } else {
      S.mws = [...S.mws, e];
      const u = new URL(e.url);
      touch('mw', name, { os: tpl.name, host: u.hostname });
    }
    save();
    if (body.logs != null) S.logs.setLinks(linksOf());
    liveOf(name).at = 0; // 바로 읽는다
    broadcast('mw-conf', { agent: name, ...conf(e) });
    return { name };
  }
  function removeMw(name) {
    const e = S.mws.find((x) => x.name === name);
    if (e) for (const a of alertsOf(e, tplOf(e))) hush(name, a.id);
    S.mws = S.mws.filter((x) => x.name !== name);
    save();
    S.logs.setLinks(linksOf());
    live.delete(name);
  }

  // 연결 확인: 저장하지 않고 한 번 읽어 본다
  async function test(body) {
    const tpl = templates.get(String(body.tpl || ''));
    if (!tpl || !tpl.read) return { ok: false, error: '없는 템플릿입니다' };
    const u = fixUrl(body.url, tpl);
    if (u.error) return { ok: false, error: u.error };
    const r = await read(tpl, u.url, true);
    if (r.error) return { ok: false, error: r.error, url: u.url };
    if (tpl.pick) { const found = discover(r.data); return found.length ? { ok: true, url: u.url, count: r.data.m.size, found } : { ok: false, url: u.url, error: '이 주소에는 읽을 수 있는 지표가 없습니다' }; }
    const { values, rows } = compute(tpl, r.data, new Map(), Date.now(), limitFrom(alertsOf({}, tpl)));
    const lack = lacking(tpl, values);
    if (lack.length) return { ok: false, error: lackText(tpl, lack, r.data), url: u.url };
    return {
      ok: true, url: u.url, count: r.data.m.size,
      preview: (tpl.kpis || []).map((k) => ({ title: k.title, unit: k.unit || '', words: k.words, fmt: k.fmt, value: values[k.value], of: k.of ? values[k.of] : null })),
      rows: tpl.table && !r.partial ? { title: tpl.table.title, n: rows.length } : null,
      note: r.partial ? `${tpl.table ? tpl.table.title : '일부'}은(는) 읽지 못했습니다. ${tpl.name} 버전이 낮으면 제공하지 않을 수 있습니다` : '',
    };
  }

  // ---------- 화면에 줄 것 ----------
  const sparkMax = (sec) => Math.max(5, Math.ceil(300 / sec)); // 카드의 작은 선은 최근 5분
  const conf = (e) => { const tpl = tplOf(e); return { tpl: e.tpl, product: tpl ? tpl.name : e.tpl, url: e.url, interval: e.interval, kpis: (tpl && tpl.kpis) || [], line: tpl && tpl.charts && tpl.charts[0] ? { value: tpl.charts[0].value, title: tpl.charts[0].title } : null,
    charts: ((tpl && tpl.charts) || []).map((c) => ({ value: c.value, title: c.title, unit: c.unit || '' })), // 지표 탐색 · 내 대시보드에서 고를 것
    noCodes: !!(tpl && tpl.noCodes) && !(e.logs || []).length }; }; // noCodes: 응답 코드가 없는 상태 주소이고 접속 로그도 잇지 않았다. 에러 응답이 나도 알 수 없다
  const rawOf = (t, admin) => ({ id: t.id, ...(t.own ? { own: true } : {}), name: t.name, cat: t.cat || 'etc', how: t.how || 'easy', desc: t.desc || '', port: t.port, path: t.path, prep: t.prep, logs: t.logs, limit: t.limit, guide: t.guide, pick: !!t.pick, kpis: t.kpis || [], charts: t.charts || [], table: t.table ? { title: t.table.title } : null, alerts: t.read ? alertsOf({}, t.pick ? { ...t, values: {}, charts: [], alerts: [] } : t).map((a) => ({ id: a.id, title: a.title, level: a.level, for: a.for, about: aboutOf(a) })) : [] });
  function aboutOf(a) {
    const wait = a.for ? ` · ${a.for}초 이상 이어질 때` : '';
    if (a.about || a.text) return (a.about || a.text) + wait;
    if (a.gone) return `목록에서 없어짐${wait}`;
    if (a.op === 'drop') return `${a.label}이(가) 최근 1시간 안의 가장 큰 값보다 줄어듦${wait}`;
    return `${a.label} ${n1(a.limit)}${a.unit} ${{ '>': '초과', '>=': '이상', '<': '미만', '<=': '이하', '=': '' }[a.op]}${wait}`;
  }
  const publicTable = (t) => (t ? { title: t.title, name: t.name || '이름', ok: t.ok || '정상', states: !!(t.states || []).length, cols: t.cols.filter((c) => !c.hide).map((c) => ({ id: c.id, title: c.title || c.id, unit: c.unit || '' })) } : null);

  Object.assign(S, {
    removeMw,
    mwmon: {
      put, test, poll,
      catalog: (admin) => ({ list: templates.all().map((t) => rawOf(t)), errors: admin ? templates.errors() : [] }),
      snapshot: () => Object.fromEntries(S.mws.map((e) => { const L = live.get(e.name); return [e.name, { ...conf(e), last: (L && L.last) || null, spark: L ? L.spark : [], firing: firingOf(e.name, alertsOf(e, tplOf(e))) }]; })),
      // 켜진 알림이 실제로는 언제부터였는지 셈할 때 쓴다: 알림마다 켜지기까지 기다리는 시간(초)과, 지켜보기 시작한 때
      waits(name) {
        const e = S.mws.find((x) => x.name === name);
        return e ? { every: e.interval, first: db.prepare('SELECT MIN(t) AS t FROM mw_samples WHERE name = ?').get(name).t, alerts: Object.fromEntries(alertsOf(e, tplOf(e)).map((a) => [keyOf(name, a.id), a.for || 0])) } : null;
      },
      view(name, from, to) {
        const e = S.mws.find((x) => x.name === name);
        if (!e) return null;
        const tpl = tplOf(e), L = live.get(name), list = alertsOf(e, tpl);
        let points = [];
        if (tpl) {
          const b = Math.max(1000, Math.ceil((to - from) / 360 / 1000) * 1000), ids = Object.keys(tpl.values); // 그래프 하나에 360점쯤이면 충분하다
          const peak = (s) => !!s.rows || s.calc === 'recent' || s.calc === 'resets' || (s.minus || s.plus || []).some((id) => peak(tpl.values[id])); // 잠깐 생겼다 없어지는 수는 평균을 내면 보이지 않으므로 가장 큰 값을 쓴다
          const cols = ids.map((id) => `${peak(tpl.values[id]) ? 'MAX' : 'AVG'}(json_extract(body, '$.${id}')) AS "${id}", MAX(json_extract(body, '$.${id}')) AS "${id}|x", MIN(json_extract(body, '$.${id}')) AS "${id}|m", AVG(json_extract(body, '$.${id}')) AS "${id}|a", COUNT(json_extract(body, '$.${id}')) AS "${id}|w"`).join(', ');
          points = db.prepare(`SELECT CAST(t / ${b} AS INTEGER) * ${b} AS _t, MIN(ok) AS _ok${cols ? ', ' + cols : ''} FROM mw_samples WHERE name = ? AND t BETWEEN ? AND ? GROUP BY 1 ORDER BY 1`).all(name, from, to).map(({ _t, _ok, ...all }) => { const o = { '|x': {}, '|m': {}, '|a': {}, '|w': {} }, v = {}; for (const k in all) { const side = o[k.slice(-2)]; if (side) side[k.slice(0, -2)] = all[k]; else v[k] = all[k]; } return { t: _t, ok: _ok, v, vMx: o['|x'], vMn: o['|m'], vAv: o['|a'], wt: { v: o['|w'] } }; });
        }
        return {
          name, ...conf(e), missing: !tpl, picks: e.picks || [], cat: (tpl && tpl.cat) || 'etc', logs: e.logs || [], logTip: (tpl && tpl.logs) || null,
          charts: tpl ? tpl.charts || [] : [], table: tpl ? publicTable(tpl.table) : null, limit: (tpl && tpl.limit) || '',
          values: tpl ? Object.keys(tpl.values).filter((id) => namesOf(tpl).some((c) => c.value === id)).map((id) => { const l = labelOf(tpl, id); return { id, title: l.title, unit: l.unit || '' }; }) : [],
          alerts: list.map((a) => ({ id: a.id, title: a.title, on: a.on, value: a.value, op: a.op, limit: a.limit, unit: a.unit || '', for: a.for, level: a.level, mine: !!a.mine, base: a.base, edit: a.limit != null && !a.fixed, about: aboutOf(a) })),
          file: `${e.tpl}.json`, raw: (templates.get(e.tpl) || {}).raw || '', last: (L && L.last) || null, firing: firingOf(name, list), points,
        };
      },
    },
  });
};
