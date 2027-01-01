// 보고서(기간 요약)와 사용자 지정 대시보드 저장.
// 보고서: 고른 기간 동안 대상마다 얼마나 일했고 문제가 있었는지 한 장으로 정리한다. 화면에서 보거나, 매일 · 매주 메일로 받는다.
const { hideDeep } = require('../core/secrets');
const createKinds = require('./report-kinds');
const { KINDS, shiftOf } = createKinds;
const { upText } = require('../core/pct');

module.exports = function createReport({ storage, targets, servers, limit }) {
  const db = storage.db;
  const kinds = db ? createKinds({ storage, targets, servers, limit }) : null;
  const one = (sql, ...a) => db.prepare(sql).get(...a) || {};
  const all = (sql, ...a) => hideDeep(db.prepare(sql).all(...a), false); // 가리기 전에 저장한 에러 · SQL · 알림이 있을 수 있다
  const has = (t) => !!one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t).name;

  // to 는 들어가지 않는다 (어제 = 어제 0시부터 오늘 0시 앞까지)
  function build(from, to, unit) {
    const out = one1(from, to - 1), len = to - from, floor = Date.now() - storage.keepMs, [pf, pt] = shiftOf(from, to, unit);
    Object.assign(out, { kind: 'all', title: KINDS.all, to, pf, pt });
    // 앞의 같은 기간과 견준다 (어제 · 지난주 · 지난달의 같은 만큼). 그때의 기록이 남아 있을 때만 (없는데 0과 견주면 "크게 늘었다"가 된다)
    const before = one1(pf, pt - 1);
    const pick = (list, name) => list.find((x) => x.name === name);
    const cmp = (a, b, keys) => { for (const x of a) { const o = pick(b, x.name); x.prev = o && (o.cover == null || o.cover >= 50) ? Object.fromEntries(keys.map((k) => [k, o[k]])) : null; } };
    cmp(out.apps, before.apps, ['n', 'avg', 'errRate']); cmp(out.servers, before.servers, ['cpu', 'mem']); cmp(out.dbs, before.dbs, ['conn', 'slow']); cmp(out.urls, before.urls, ['up', 'ms']);
    out.alerts.prev = pf >= floor ? before.alerts.total : null;
    // 추이: 하루 이하면 1시간, 길면 하루씩
    const step = len <= 2 * 86400000 ? 3600000 : 86400000, off = new Date(from).getTimezoneOffset() * 60000;
    const cell = (t) => Math.floor((t - off) / step) * step + off, bars = new Map();
    for (let t = cell(from); t < to; t += step) bars.set(t, { t, n: 0, err: 0, w: 0, alerts: 0 });
    const addTo = (r) => { const b = bars.get(cell(r.t)); if (b) { b.n += r.n || 0; b.w += r.w || 0; b.err += r.err || 0; } };
    const edge = Math.max(from, floor + 3600000); // 이보다 앞은 5분 요약에서, 뒤는 1분 합계에서 센다 (겹쳐 세지 않게)
    if (edge < to) all('SELECT MIN(minute) AS t, SUM(n) AS n, SUM(total) AS w, SUM(err) AS err FROM svc_stats WHERE minute BETWEEN ? AND ? GROUP BY CAST((minute - ?) / ? AS INTEGER)', edge, to, off, step).forEach(addTo);
    if (edge > from) all('SELECT MIN(t) AS t, SUM(reqs) AS n, SUM(wsum) AS w, SUM(err) AS err FROM app_roll WHERE t >= ? AND t < ? GROUP BY CAST((t - ?) / ? AS INTEGER)', from, Math.min(edge, to), off, step).forEach(addTo);
    for (const e of all("SELECT t FROM events WHERE t BETWEEN ? AND ? AND level NOT IN ('resolved', 'ok')", from, to)) { const b = bars.get(cell(e.t)); if (b) b.alerts++; }
    out.trend = { step, rows: [...bars.values()].map((b) => ({ t: b.t, n: Math.round(b.n), err: Math.round(b.err), avg: b.n ? b.w / b.n : null, alerts: b.alerts })) };
    out.services = all('SELECT name AS app, service, SUM(n) AS n, SUM(total) AS total, MAX(mx) AS mx, SUM(err) AS err FROM svc_stats WHERE minute BETWEEN ? AND ? GROUP BY name, service ORDER BY total DESC LIMIT 10', from, to).map((r) => ({ ...r, avg: r.n ? r.total / r.n : 0, errRate: r.n ? (r.err / r.n) * 100 : 0 }));
    const old = new Map(all('SELECT name AS app, service, SUM(n) AS n, SUM(total) AS total FROM svc_stats WHERE minute BETWEEN ? AND ? GROUP BY name, service', pf, pt - 1).map((r) => [r.app + '\0' + r.service, r.n ? r.total / r.n : null]));
    for (const s of out.services) s.prevAvg = old.get(s.app + '\0' + s.service) || null;
    // 나머지 종류는 종류별 보고서와 같은 표를 그대로 싣는다 (두 보고서의 숫자가 다르지 않게)
    out.more = [];
    for (const kind of ['web', 'mw', 'net']) {
      const r = kinds.build(kind, '', from, to, unit), t = r.sections.find((x) => x.type === 'table');
      if (r.empty || !t) continue;
      out.more.push({ kind, label: KINDS[kind], n: t.rows.length, heads: t.heads, rows: t.rows });
      out.verdict.worst.push(...r.worst);
    }
    const jobs = has('job_runs') ? all('SELECT name, COUNT(*) AS n, SUM(ok = 0) AS fail, AVG(ms) AS ms, MAX(t) AS last FROM job_runs WHERE t >= ? AND t < ? GROUP BY name ORDER BY name', from, to) : [];
    if (jobs.length) out.more.push({ kind: 'job', label: '정기 작업', n: jobs.length, heads: [['이름', 0], ['끝난 횟수', 1], ['실패', 1], ['평균 걸린 시간', 1], ['마지막', 1]], rows: jobs.map((j) => [{ v: j.name, go: ['job', j.name] }, `${j.n}번`, { v: `${j.fail || 0}번`, lv: j.fail ? 'warning' : undefined }, ms(j.ms), stamp(j.last)]) });
    for (const j of jobs) if (j.fail) out.verdict.worst.push(`${j.name} 정기 작업이 ${j.fail}번 실패`);
    const games = all("SELECT name, COUNT(*) AS n, AVG(json_extract(json, '$.fps')) AS fps, MIN(json_extract(json, '$.fps')) AS low FROM game_series WHERE t >= ? AND t < ? GROUP BY name ORDER BY name", from, to);
    if (games.length) out.more.push({ kind: 'game', label: '게임', n: games.length, heads: [['이름', 0], ['평균 FPS', 1], ['가장 낮은 FPS', 1]], rows: games.map((g) => [{ v: g.name, go: ['game', g.name] }, Number(g.fps || 0).toFixed(0), Number(g.low || 0).toFixed(0)]) });
    // 등록돼 있는데 이 기간의 기록이 하나도 없는 것: 말없이 빠지면 "문제 없음"으로 읽힌다
    const seen = new Set([...[['server', out.servers], ['app', out.apps], ['db', out.dbs], ['url', out.urls]].flatMap(([k, l]) => l.map((x) => `${k}:${x.name}`)), ...out.more.flatMap((m) => m.rows.map((r) => `${m.kind}:${r[0].v}`))]);
    out.silent = [...targets.values()].filter((t) => (t.first || 0) < to && !seen.has(`${t.kind}:${t.name}`)).map((t) => ({ kind: t.kind, name: t.name })).sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    // 늘 값이 와야 하는 것만 문제로 친다 (방문이 없는 사이트, 그 기간에 차례가 없던 작업, 켜지 않은 게임은 문제가 아니다)
    const offUrls = new Set((storage.getSetting('urls') || []).filter((u) => u.off).map((u) => u.name)); // 일부러 멈춰 둔 주소
    const gone = out.silent.filter((t) => ['server', 'app', 'db', 'url', 'net', 'mw'].includes(t.kind) && (targets.get(`${t.kind}:${t.name}`) || {}).os !== 'otel' && !(t.kind === 'url' && offUrls.has(t.name)) && !(out.keptFrom && t.kind !== 'server' && t.kind !== 'app'));
    if (gone.length) out.verdict.worst.push(`기록이 하나도 없는 대상 ${gone.length}개 (${gone.slice(0, 3).map((t) => t.name).join(', ')}${gone.length > 3 ? ' …' : ''})`);
    out.verdict.ok = out.verdict.ok && !out.verdict.worst.length;
    const all4 = out.verdict.worst;
    out.verdict.worst = all4.length > 6 ? [...all4.slice(0, 6), `이 밖에 ${all4.length - 6}건`] : all4;
    out.webErrs = has('rum_errs') ? all("SELECT app, name, COUNT(*) AS n, COUNT(DISTINCT sid) AS sids FROM rum WHERE type = 'error' AND t BETWEEN ? AND ? GROUP BY app, name ORDER BY n DESC LIMIT 5", from, to) : [];
    return out;
  }
  function one1(from, to) {
    // 등록되기 전의 시간은 빼고 센다 (기간 중간에 추가한 대상을 '안 보냈다'고 하지 않도록)
    const cover = (table, name, first) => { const f = Math.max(from, first || 0, kept); const m = Math.max(1, Math.round((to - f) / 60000)); return Math.min(100, ((one(`SELECT COUNT(DISTINCT CAST(t / 60000 AS INTEGER)) AS n FROM ${table} WHERE name = ? AND t BETWEEN ? AND ?`, name, f, to).n || 0) / m) * 100); };
    const kept = Date.now() - storage.keepMs; // DB · URL · SQL 의 기록은 여기까지만 남아 있다 (서버 · 애플리케이션은 요약이 더 오래 남는다)
    const out = { from, to, servers: [], apps: [], dbs: [], urls: [], slow: [], keptFrom: from < kept - 3600000 ? kept : 0 };
    const part = (mins, first) => Math.min(100, (mins / Math.max(1, Math.round((to - Math.max(from, first || 0)) / 60000))) * 100);
    for (const t of targets.values()) {
      if (t.kind === 'server') {
        const r = storage.serverTotals(t.name, from, to);
        if (r.n) out.servers.push({ name: t.name, cover: part(r.mins, t.first), cpu: r.cpu, cpuMax: r.cpuMax, mem: r.mem, memMax: r.memMax });
      } else if (t.kind === 'app') {
        const r = storage.appTotals(t.name, from, to);
        if (r.secs) out.apps.push({ name: t.name, cover: part(r.mins, t.first), n: r.reqs, avg: r.avg, err: r.err, errRate: r.reqs ? (r.err / r.reqs) * 100 : 0, peak: r.peak });
      } else if (t.kind === 'db' && has('db_samples')) {
        const r = one('SELECT AVG(conn) AS conn, MAX(conn) AS connMax, MAX(max_conn) AS lim, AVG(tps) AS tps, AVG(qps) AS qps, MAX(waiting) AS waitMax, SUM(down) AS down, COUNT(*) AS n FROM db_samples WHERE name = ? AND t BETWEEN ? AND ?', t.name, from, to);
        const s = one('SELECT COUNT(*) AS n, MAX(ms) AS mx FROM db_slow WHERE name = ? AND t BETWEEN ? AND ?', t.name, from, to);
        if (r.n) out.dbs.push({ name: t.name, cover: cover('db_samples', t.name, t.first), conn: Number(r.conn) || 0, connMax: Number(r.connMax) || 0, lim: Number(r.lim) || 0, tps: Number(r.tps) || 0, waitMax: r.waitMax, qps: r.qps, query: r.qps != null, never: r.down >= r.n, downPct: ((r.down || 0) / r.n) * 100, slow: s.n || 0, slowMax: s.mx || 0 });
      } else if (t.kind === 'url') {
        const r = one('SELECT AVG(ok) * 100 AS up, AVG(CASE WHEN ok THEN ms END) AS ms, MAX(CASE WHEN ok THEN ms END) AS mx, COUNT(*) AS n, SUM(ok = 0) AS fail FROM url_checks WHERE name = ? AND t BETWEEN ? AND ?', t.name, from, to);
        if (r.n) out.urls.push({ name: t.name, up: r.up, ms: r.ms, mx: r.mx, n: r.n, fail: r.fail || 0 });
      }
    }
    // 저장된 값이 비었거나 숫자가 아니어도 보고서가 깨지지 않게 숫자로 맞춘다
    for (const list of [out.servers, out.apps, out.dbs, out.urls]) for (const o of list) for (const k of Object.keys(o)) if (k !== 'name' && !(o[k] == null && ['ms', 'mx', 'waitMax'].includes(k))) o[k] = Number(o[k]) || 0; // 응답시간이 없는 것(모두 실패)은 0ms 가 아니다
    // 시간을 가장 많이 쓴 SQL (애플리케이션이 본 것)
    out.slow = all("SELECT name AS app, sql, group_concat(DISTINCT nullif(target, '')) AS target, SUM(n) AS n, SUM(total) AS total, MAX(mx) AS mx FROM sql_stats WHERE minute BETWEEN ? AND ? GROUP BY name, sql ORDER BY total DESC LIMIT 5", from, to).map((r) => ({ ...r, sql: String(r.sql).slice(0, 300), target: [...new Set(String(r.target || '').split(','))].filter(Boolean).sort().join(', '), avg: r.n ? r.total / r.n : 0 }));
    const ev = all('SELECT t, level, title, detail, tkind, tname FROM events WHERE t BETWEEN ? AND ? ORDER BY t DESC', from, to);
    const fired = ev.filter((e) => e.level !== 'resolved' && e.level !== 'ok');
    const by = {};
    for (const e of fired) by[e.level] = (by[e.level] || 0) + 1;
    const top = {};
    for (const e of fired) if (e.tname) top[`${e.tkind}:${e.tname}`] = (top[`${e.tkind}:${e.tname}`] || 0) + 1;
    out.alerts = { total: fired.length, by, top: Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, n]) => ({ kind: k.split(':')[0], name: k.slice(k.indexOf(':') + 1), n })), list: fired.slice(0, 40) };
    // 한 줄 결론
    const worst = [];
    for (const a of out.apps) if (a.errRate >= 5) worst.push(`${a.name} 에러율 ${a.errRate.toFixed(1)}%`);
    for (const s of out.servers) if (s.cover < 95) worst.push(`${s.name} 서버가 기간의 ${pctOf(100 - s.cover)} 동안 데이터를 보내지 않음`);
    for (const u of out.urls) if (u.up < 99) worst.push(`${u.name} 접속 성공률 ${upText(u.up)}`);
    for (const d of out.dbs) if (d.downPct > 0) worst.push(`${d.name} DB 접속 불가 발생`);
    out.verdict = { ok: !worst.length && !(by.critical || by.serious), worst };
    return out;
  }

  // ---------- 메일 본문 ----------
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const stamp = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const pctOf = (v) => (v > 0 && v < 1 ? '1% 미만' : v > 99 && v < 100 ? '99% 이상' : v.toFixed(0) + '%'); // 0.06% 를 0%, 99.94% 를 100% 라고 하지 않는다
  const keptText = (r) => (r.keptFrom ? `기능 · SQL · DB · URL 기록은 ${stamp(r.keptFrom)} 부터 남아 있어 그 뒤의 것만 셌습니다.` : '');
  const ms = (v) => (v == null ? '–' : v >= 1000 ? (v / 1000).toFixed(2) + '초' : Math.round(v) + 'ms');
  // 앞 기간보다 얼마나 달라졌는지 (5% 안쪽은 같은 것으로 본다)
  const diff = (now, was) => { if (!was || !now) return ''; const p = Math.round((now / was - 1) * 100); return Math.abs(p) < 5 ? '' : ` <span style="color:#667;font-size:12px">${p > 0 ? '▲' : '▼'}${Math.abs(p)}%</span>`; };
  function mail(r, title, dashUrl, link = `${dashUrl}/#/report/`) {
    const th = 'style="text-align:left;padding:6px 10px;font-size:12px;color:#667;border-bottom:1px solid #dde"';
    const td = 'style="padding:6px 10px;font-size:13px;border-bottom:1px solid #eef"';
    const table = (heads, rows) => (rows.length ? `<table cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;margin:6px 0 18px"><tr>${heads.map((h) => `<th ${th}>${h}</th>`).join('')}</tr>${rows.map((c) => `<tr>${c.map((x) => `<td ${td}>${x}</td>`).join('')}</tr>`).join('')}</table>` : '');
    const sec = (name, body) => (body ? `<h3 style="font-size:14px;margin:14px 0 2px">${name}</h3>${body}` : '');
    const head = r.verdict.ok ? '✓ 큰 문제 없이 지나갔습니다' : `! 확인이 필요한 일이 있었습니다`;
    const html = `<div style="font-family:system-ui,'Malgun Gothic',sans-serif;max-width:720px;margin:0 auto;color:#223">
<div style="border-top:4px solid ${r.verdict.ok ? '#2e9d5b' : '#d98a00'};padding:16px 0 6px"><div style="font-size:12px;color:#667">Watching · ${esc(title)} · ${stamp(r.from)} ~ ${stampEnd(r.to)}</div>
<div style="font-size:20px;font-weight:700;margin-top:4px">${head}</div>
<div style="font-size:13px;color:#445;margin-top:6px">알림 ${r.alerts.total}건${r.verdict.worst.length ? ' · ' + r.verdict.worst.map(esc).join(' · ') : ''}${keptText(r) ? `<br>${keptText(r)}` : ''}</div></div>
${sec('애플리케이션', table(['이름', '요청 수', '평균 응답', '에러율', '가장 바쁠 때'], r.apps.map((a) => [esc(a.name), Math.round(a.n).toLocaleString() + diff(a.n, a.prev && a.prev.n), ms(a.avg) + diff(a.avg, a.prev && a.prev.avg), a.errRate.toFixed(2) + '%', `1초에 ${Math.round(a.peak)}건`])))}
${sec('서버', table(['이름', '데이터가 온 시간', 'CPU 평균 / 최고', '메모리 평균 / 최고'], r.servers.map((s) => [esc(s.name), pctOf(s.cover), `${s.cpu.toFixed(0)}% / ${s.cpuMax.toFixed(0)}%`, `${s.mem.toFixed(0)}% / ${s.memMax.toFixed(0)}%`])))}
${sec('데이터베이스', table(['이름', '접속 수 평균 / 최고', '초당 처리', '느린 쿼리', '락 대기 최고'], r.dbs.map((d) => [esc(d.name), d.never ? '접속되지 않음' : `${d.conn.toFixed(0)} / ${d.connMax}${d.lim ? ' (한도 ' + d.lim + ')' : ''}`, d.never ? '–' : d.query ? `쿼리 ${d.qps.toFixed(1)}건` : `트랜잭션 ${(d.tps || 0).toFixed(1)}건`, `${d.slow}번${d.slow ? ' · 최장 ' + ms(d.slowMax) : ''}`, d.never ? '–' : d.waitMax == null ? '볼 권한 없음' : d.waitMax + '개'])))}
${sec('시간을 많이 쓴 기능', table(['애플리케이션', '기능', '요청 수', '평균', '앞 기간 평균'], r.services.slice(0, 5).map((s) => [esc(s.app), esc(s.service), Math.round(s.n).toLocaleString(), ms(s.avg), s.prevAvg ? ms(s.prevAvg) : '–'])))}
${sec('URL', table(['이름', '접속 성공률', '평균 응답', '실패'], r.urls.map((u) => [esc(u.name), upText(u.up), ms(u.ms), u.fail + '번'])))}
${r.more.map((m) => sec(m.label, table(m.heads.map((h) => h[0]), m.rows.map((x) => x.map((c) => esc(c && typeof c === 'object' ? c.v : c)))))).join('\n')}
${r.silent.length ? sec('이 기간에 기록이 없는 대상', `<div style="font-size:13px;margin:6px 0 18px">${r.silent.map((t) => esc(t.name)).join(', ')}</div>`) : ''}
${sec('시간을 가장 많이 쓴 SQL', table(['애플리케이션', 'SQL', '실행', '평균'], r.slow.map((s) => [esc(s.app), `<code style="font-size:12px">${esc(s.sql.slice(0, 120))}</code>`, Math.round(s.n).toLocaleString() + '번', ms(s.avg)])))}
${sec('알림', table(['언제', '대상', '내용'], r.alerts.list.slice(0, 15).map((e) => [stamp(e.t), esc(e.tname || ''), esc(e.title) + (e.detail ? ` <span style="color:#667">— ${esc(e.detail)}</span>` : '')])))}
<div style="margin:18px 0"><a href="${esc(link)}" style="background:#2f6fde;color:#fff;text-decoration:none;padding:9px 16px;border-radius:6px;font-size:13px">대시보드에서 자세히 보기</a></div>
<div style="font-size:11px;color:#889">이 메일은 Watching 의 보고서 설정에 따라 자동으로 보낸 것입니다.</div></div>`;
    const text = [`Watching ${title} (${stamp(r.from)} ~ ${stampEnd(r.to)})`, head, `알림 ${r.alerts.total}건`, ...r.verdict.worst, ...(keptText(r) ? [keptText(r)] : []),
      ...r.apps.map((a) => `[앱] ${a.name}: 요청 ${Math.round(a.n)} · 평균 ${ms(a.avg)} · 에러율 ${a.errRate.toFixed(2)}%`),
      ...r.servers.map((s) => `[서버] ${s.name}: CPU ${s.cpu.toFixed(0)}% (최고 ${s.cpuMax.toFixed(0)}%) · 메모리 ${s.mem.toFixed(0)}%`),
      ...r.dbs.map((d) => `[DB] ${d.name}: ${d.never ? '접속되지 않음' : `접속 ${d.conn.toFixed(0)}`} · 느린 쿼리 ${d.slow}번`),
      ...r.urls.map((u) => `[URL] ${u.name}: 접속 성공률 ${upText(u.up)} · 평균 ${ms(u.ms)} · 실패 ${u.fail}번`),
      ...r.more.flatMap((m) => m.rows.map((x) => `[${m.label}] ${x.map((c, i) => `${i ? m.heads[i][0] + ' ' : ''}${c && typeof c === 'object' ? c.v : c}`).join(' · ')}`)),
      ...(r.silent.length ? [`기록이 없는 대상: ${r.silent.map((t) => t.name).join(', ')}`] : []), link].join('\n');
    return { subject: `[Watching] ${title} · ${r.verdict.ok ? '정상' : '확인 필요'} · 알림 ${r.alerts.total}건`, text, html };
  }

  // 종류별 보고서의 메일: 화면과 같은 내용을 표로 보낸다. 막대는 메일에서 깨지기 쉬워 빼고, 날짜별 칸은 열이 많으면(시간별 · 월간) 화면으로 넘긴다.
  const stampEnd = (t) => (t === new Date(t).setHours(0, 0, 0, 0) ? stamp(t - 60000).replace(/\d\d:\d\d$/, '24:00') : stamp(t)); // 하루의 끝은 24시로 적는다
  const LEAD = { critical: '#c62828', warning: '#a65f00' };
  function mailDoc(r, title, link) {
    const cell = (c) => { const o = c && typeof c === 'object' ? c : { v: c }; const d = o.d != null && Math.abs(o.d) >= 5 ? ` <span style="color:#667;font-size:12px">${o.d > 0 ? '▲' : '▼'}${Math.abs(o.d)}%</span>` : ''; const v = esc(o.v); return `<span style="${o.lv ? `color:${LEAD[o.lv] || '#223'};font-weight:600;` : ''}${o.mono ? 'font-family:Consolas,monospace;font-size:12px;' : ''}">${o.lv ? '! ' : ''}${v}</span>${d}${o.note ? ` <span style="color:#667;font-size:12px">${esc(o.note)}</span>` : ''}`; };
    const box = (h, body, note) => `<h3 style="font-size:14px;margin:18px 0 2px">${esc(h)}${note ? ` <span style="font-weight:400;font-size:12px;color:#667">${esc(note)}</span>` : ''}</h3>${body}`;
    const tb = (heads, rows) => `<table cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;margin:6px 0 4px"><tr>${heads.map(([h, n]) => `<th style="text-align:${n ? 'right' : 'left'};padding:6px 8px;font-size:12px;color:#667;border-bottom:1px solid #dde">${esc(h)}</th>`).join('')}</tr>${rows.map((row) => `<tr>${row.map((c, i) => `<td style="text-align:${heads[i] && heads[i][1] ? 'right' : 'left'};padding:6px 8px;font-size:13px;border-bottom:1px solid #eef;vertical-align:top;word-break:break-word">${cell(c)}</td>`).join('')}</tr>`).join('')}</table>`;
    const parts = r.sections.map((s) => {
      if (s.type === 'table') return box(s.title, s.rows.length ? tb(s.heads, s.rows.slice(0, 15)) + (s.rows.length > 15 ? `<div style="font-size:12px;color:#667">15줄까지만 담았습니다. 나머지 ${s.rows.length - 15}줄은 대시보드에 있습니다.</div>` : '') : `<div style="font-size:13px;color:#667;margin:6px 0">${esc(s.empty || '')}</div>`, s.note);
      if (s.type === 'grid' && s.heads.length <= 8) return box(s.title, tb([['이름', 0], ...s.heads.map((h) => [h, 1])], s.rows.map((x) => [x.name, ...x.cells.map((c) => (c ? { v: c.v, lv: c.lv } : '–'))])), s.note);
      return '';
    }).join('');
    const head = r.empty ? '이 기간에 받은 데이터가 없습니다' : r.ok ? '✓ 큰 문제 없이 지나갔습니다' : '! 확인이 필요한 일이 있었습니다', good = r.ok && !r.empty;
    const html = `<div style="font-family:system-ui,'Malgun Gothic',sans-serif;max-width:820px;margin:0 auto;color:#223">
<div style="border-top:4px solid ${good ? '#2e9d5b' : '#d98a00'};padding:16px 0 6px"><div style="font-size:12px;color:#667">Watching · ${esc(title)}${r.name ? ' · ' + esc(r.name) : ''} · ${stamp(r.from)} ~ ${stampEnd(r.to)}</div>
<div style="font-size:20px;font-weight:700;margin-top:4px">${head}</div>${r.worst.length ? `<div style="font-size:13px;color:#445;margin-top:6px;line-height:1.7">${r.worst.map(esc).join('<br>')}</div>` : ''}</div>
${r.tiles.length ? `<table cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;margin:10px 0"><tr>${r.tiles.map(([t, v, u, s]) => `<td style="padding:10px;border:1px solid #dde;vertical-align:top;width:${Math.floor(100 / r.tiles.length)}%"><div style="font-size:12px;color:#667">${esc(t)}</div><div style="font-size:20px;font-weight:700">${esc(v)}<span style="font-size:12px;font-weight:400"> ${esc(u)}</span></div><div style="font-size:12px;color:#667">${esc(s)}</div></td>`).join('')}</tr></table>` : ''}
${parts}
<div style="margin:20px 0"><a href="${esc(link)}" style="background:#2f6fde;color:#fff;text-decoration:none;padding:9px 16px;border-radius:6px;font-size:13px">대시보드에서 자세히 보기</a></div>
<div style="font-size:11px;color:#889">이 메일은 Watching 의 보고서 화면에서 보낸 것입니다.</div></div>`;
    const plain = (c) => { const o = c && typeof c === 'object' ? c : { v: c }; return `${o.v}${o.note ? ` (${o.note})` : ''}`; }, main = r.sections.find((s) => s.type === 'table');
    const text = [`Watching ${title}${r.name ? ' · ' + r.name : ''} (${stamp(r.from)} ~ ${stampEnd(r.to)})`, head, ...r.worst, ...r.tiles.map(([t, v, u, s]) => `${t}: ${v}${u} (${s})`), ...(main ? main.rows.slice(0, 15).map((x) => x.map((c, i) => (i ? `${main.heads[i][0]} ${plain(c)}` : `[${plain(c)}]`)).join(' · ')) : []), link].join('\n');
    return { subject: `[Watching] ${title}${r.name ? ' · ' + r.name : ''} · ${r.empty ? '데이터 없음' : r.ok ? '정상' : '확인 필요'}`, text, html };
  }
  const ymd = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  // 메일의 단추: 같은 종류 · 같은 기간의 보고서가 바로 열리는 주소
  const linkOf = (dash, { kind, name, unit, from, to }) => `${dash}/#/report?k=${kind || 'all'}${unit ? `&u=${unit}&d=${ymd(from)}` : `&t=${from}-${to}`}${name ? '&n=' + encodeURIComponent(name) : ''}`;
  // 보낼 메일 하나. kind 를 안 주면 종합 보고서
  function letter(title, from, to, { kind = 'all', name = '', unit = '' } = {}, dash) {
    const link = linkOf(dash, { kind, name, unit, from, to });
    if (kind === 'all') return mail(build(from, to, unit), title.replace('보고서', '종합 보고서'), dash, link);
    return mailDoc(kinds.build(kind, name, from, to, unit), title.replace('보고서', KINDS[kind] + ' 보고서'), link);
  }
  const cleanKinds = (l) => { const k = Object.keys(KINDS).filter((x) => Array.isArray(l) && l.includes(x)); return k.length ? k : ['all']; };

  // ---------- 설정: 정기 메일 · 사용자 지정 대시보드 ----------
  const SCHED_DEF = { daily: false, weekly: false, hour: 9, lastDaily: '', lastWeekly: '', kinds: ['all'] };
  let sched = { ...SCHED_DEF, ...(storage.getSetting('reportSched') || {}) };
  const METRICS = {
    server: ['cpu', 'mem', 'disk', 'ioUtil', 'us', 'sy', 'wa', 'st', 'swap', 'cache', 'gpu', 'gpuMem', 'rx', 'tx'], app: ['tps', 'avg', 'err', 'errRate', 'active', 'heap', 'rss', 'lag', 'gcMs', 'pcpu', 'threads'],
    db: ['conn', 'dactive', 'waiting', 'dtps', 'qps', 'hit'], url: ['ms', 'up'], web: ['pv', 'load', 'err', 'ajaxAvg'], net: ['inBps', 'outBps'],
  };
  // 그래프가 아닌 칸: 목록과 메모. 대상이 필요한 것(slowReq · sqlTop)은 이름이 있어야 한다
  const BLOCKS = { alerts: 0, states: 0, note: 0, slowReq: 1, sqlTop: 1, errTop: 1 };
  const blockOf = (w) => ({ block: w.block, ...(BLOCKS[w.block] ? { kind: 'app', name: String(w.name).slice(0, 80) } : {}), ...(w.block === 'note' ? { text: String(w.text || '').slice(0, 1000) } : {}), wide: !!w.wide });
  const cleanBoards = (list) => (Array.isArray(list) ? list : []).slice(0, 20).map((b, i) => ({
    id: String((b && b.id) || '').replace(/[^a-z0-9]/gi, '').slice(0, 16) || `b${Date.now().toString(36)}${i}`,
    name: String((b && b.name) || '').trim().slice(0, 40) || '이름 없는 대시보드',
    widgets: (Array.isArray(b && b.widgets) ? b.widgets : []).slice(0, 24).filter((w) => w && (Object.hasOwn(BLOCKS, w.block || '') ? !BLOCKS[w.block] || w.name : (w.kind === 'mw' ? /^[a-zA-Z][A-Za-z0-9]{0,30}$/.test(w.metric || '') : Object.hasOwn(METRICS, w.kind || '') && METRICS[w.kind].includes(w.metric)) && w.name)).map((w) => (w.block ? blockOf(w) : { kind: w.kind, name: String(w.name).slice(0, 80), metric: w.metric, wide: !!w.wide, ...(w.type === 'num' ? { type: 'num' } : {}) })),
  }));
  let boards = cleanBoards(storage.getSetting('dashboards'));
  return {
    build, mail, letter,
    kind: (k, name, from, to, unit) => (Object.hasOwn(KINDS, k) && k !== 'all' ? kinds.build(k, name, from, to, unit) : build(from, to, unit)),
    // 정기 메일로 보낼 종류. 등록된 대상이 하나도 없는 종류는 빈 보고서가 가지 않게 뺀다
    mailKinds: () => cleanKinds(sched.kinds).filter((k) => k === 'all' || k === 'alert' || [...targets.values()].some((t) => t.kind === k)),
    sched: () => sched,
    setSched(p, now = Date.now()) {
      const was = { ...sched };
      sched = { ...sched, daily: !!(p && p.daily), weekly: !!(p && p.weekly), monthly: !!(p && p.monthly), hour: Math.min(23, Math.max(0, Math.round(Number(p && p.hour)) || 0)), kinds: cleanKinds(p && p.kinds ? p.kinds : sched.kinds) };
      // 방금 켠 것은 다음 때부터 보낸다 (켜자마자 지난주 · 지난달 것이 날아가지 않게)
      const key = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
      for (const [k, last, ok] of [['daily', 'lastDaily', () => true], ['weekly', 'lastWeekly', (d) => d.getDay() === 1], ['monthly', 'lastMonthly', (d) => d.getDate() === 1]]) {
        if (!sched[k] || was[k]) continue;
        for (let i = 0; i < 32; i++) { const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i); if (ok(d) && d.getTime() + sched.hour * 3600000 <= now) { sched[last] = key(d); break; } }
      }
      storage.setSetting('reportSched', sched);
      return sched;
    },
    // 1분마다 불린다. 보낼 때가 됐으면 [{title, from, to}] 를 돌려준다.
    due(now) {
      // 가장 최근의 "보낼 때"를 찾는다. 그 시각에 수집 서버가 꺼져 있었더라도, 켜진 뒤 아직 보내지 않았으면 보낸다.
      // (일일: 오늘 또는 어제, 주간: 가장 최근 월요일, 월간: 가장 최근 1일)
      const latest = (ok) => {
        const d = new Date(now);
        for (let i = 0; i < 32; i++) {
          const day = new Date(d.getFullYear(), d.getMonth(), d.getDate() - i);
          if (day.getTime() + sched.hour * 3600000 <= now && ok(day)) return day;
        }
        return null;
      };
      const key = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
      const out = [];
      const daily = sched.daily && latest(() => true);
      if (daily && sched.lastDaily !== key(daily)) { sched.lastDaily = key(daily); out.push({ title: '일일 보고서', unit: 'day', from: daily.getTime() - 86400000, to: daily.getTime() }); }
      const weekly = sched.weekly && latest((d) => d.getDay() === 1);
      if (weekly && sched.lastWeekly !== key(weekly)) { sched.lastWeekly = key(weekly); out.push({ title: '주간 보고서', unit: 'week', from: weekly.getTime() - 7 * 86400000, to: weekly.getTime() }); }
      // 매달 1일: 지난달 1일 0시 ~ 이번 달 1일 0시
      const monthly = sched.monthly && latest((d) => d.getDate() === 1);
      if (monthly && sched.lastMonthly !== key(monthly)) { sched.lastMonthly = key(monthly); out.push({ title: '월간 보고서', unit: 'month', from: new Date(monthly.getFullYear(), monthly.getMonth() - 1, 1).getTime(), to: monthly.getTime() }); }
      if (out.length) storage.setSetting('reportSched', sched);
      return out;
    },
    boards: () => boards,
    // 나만 보는 대시보드: 계정마다 따로 저장한다
    myBoards: (user) => cleanBoards(storage.getSetting('dashboards:' + user)),
    setMyBoards(user, list) { const b = cleanBoards(list); storage.setSetting('dashboards:' + user, b); return b; },
    setBoards(list) { boards = cleanBoards(list); storage.setSetting('dashboards', boards); return boards; },
  };
};
