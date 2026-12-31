// 보고서(기간 요약)와 사용자 지정 대시보드 저장.
// 보고서: 고른 기간 동안 대상마다 얼마나 일했고 문제가 있었는지 한 장으로 정리한다. 화면에서 보거나, 매일 · 매주 메일로 받는다.
module.exports = function createReport({ storage, targets }) {
  const db = storage.db;
  const one = (sql, ...a) => db.prepare(sql).get(...a) || {};
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const has = (t) => !!one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t).name;

  function build(from, to) {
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
        const r = one('SELECT AVG(conn) AS conn, MAX(conn) AS connMax, MAX(max_conn) AS lim, AVG(tps) AS tps, MAX(waiting) AS waitMax, SUM(down) AS down, COUNT(*) AS n FROM db_samples WHERE name = ? AND t BETWEEN ? AND ?', t.name, from, to);
        const s = one('SELECT COUNT(*) AS n, MAX(ms) AS mx FROM db_slow WHERE name = ? AND t BETWEEN ? AND ?', t.name, from, to);
        if (r.n) out.dbs.push({ name: t.name, cover: cover('db_samples', t.name, t.first), conn: Number(r.conn) || 0, connMax: Number(r.connMax) || 0, lim: Number(r.lim) || 0, tps: Number(r.tps) || 0, waitMax: r.waitMax || 0, downPct: ((r.down || 0) / r.n) * 100, slow: s.n || 0, slowMax: s.mx || 0 });
      } else if (t.kind === 'url') {
        const r = one('SELECT AVG(ok) * 100 AS up, AVG(ms) AS ms, MAX(ms) AS mx, COUNT(*) AS n, SUM(ok = 0) AS fail FROM url_checks WHERE name = ? AND t BETWEEN ? AND ?', t.name, from, to);
        if (r.n) out.urls.push({ name: t.name, up: r.up, ms: r.ms, mx: r.mx, n: r.n, fail: r.fail || 0 });
      }
    }
    // 저장된 값이 비었거나 숫자가 아니어도 보고서가 깨지지 않게 숫자로 맞춘다
    for (const list of [out.servers, out.apps, out.dbs, out.urls]) for (const o of list) for (const k of Object.keys(o)) if (k !== 'name') o[k] = Number(o[k]) || 0;
    // 시간을 가장 많이 쓴 SQL (애플리케이션이 본 것)
    out.slow = all('SELECT name AS app, sql, target, SUM(n) AS n, SUM(total) AS total, MAX(mx) AS mx FROM sql_stats WHERE minute BETWEEN ? AND ? GROUP BY name, sql ORDER BY total DESC LIMIT 5', from, to).map((r) => ({ ...r, sql: String(r.sql).slice(0, 300), avg: r.n ? r.total / r.n : 0 }));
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
    for (const s of out.servers) if (s.cover < 95) worst.push(`${s.name} 서버가 기간의 ${(100 - s.cover).toFixed(0)}% 동안 데이터를 보내지 않음`);
    for (const u of out.urls) if (u.up < 99) worst.push(`${u.name} 접속 성공률 ${u.up.toFixed(1)}%`);
    for (const d of out.dbs) if (d.downPct > 0) worst.push(`${d.name} DB 접속 불가 발생`);
    out.verdict = { ok: !worst.length && !(by.critical || by.serious), worst: worst.slice(0, 4) };
    return out;
  }

  // ---------- 메일 본문 ----------
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const stamp = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const ms = (v) => (v == null ? '–' : v >= 1000 ? (v / 1000).toFixed(2) + '초' : Math.round(v) + 'ms');
  function mail(r, title, dashUrl) {
    const th = 'style="text-align:left;padding:6px 10px;font-size:12px;color:#667;border-bottom:1px solid #dde"';
    const td = 'style="padding:6px 10px;font-size:13px;border-bottom:1px solid #eef"';
    const table = (heads, rows) => (rows.length ? `<table cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;margin:6px 0 18px"><tr>${heads.map((h) => `<th ${th}>${h}</th>`).join('')}</tr>${rows.map((c) => `<tr>${c.map((x) => `<td ${td}>${x}</td>`).join('')}</tr>`).join('')}</table>` : '');
    const sec = (name, body) => (body ? `<h3 style="font-size:14px;margin:14px 0 2px">${name}</h3>${body}` : '');
    const head = r.verdict.ok ? '✓ 큰 문제 없이 지나갔습니다' : `! 확인이 필요한 일이 있었습니다`;
    const html = `<div style="font-family:system-ui,'Malgun Gothic',sans-serif;max-width:720px;margin:0 auto;color:#223">
<div style="border-top:4px solid ${r.verdict.ok ? '#2e9d5b' : '#d98a00'};padding:16px 0 6px"><div style="font-size:12px;color:#667">Watching · ${esc(title)} · ${stamp(r.from)} ~ ${stamp(r.to)}</div>
<div style="font-size:20px;font-weight:700;margin-top:4px">${head}</div>
<div style="font-size:13px;color:#445;margin-top:6px">알림 ${r.alerts.total}건${r.verdict.worst.length ? ' · ' + r.verdict.worst.map(esc).join(' · ') : ''}</div></div>
${sec('애플리케이션', table(['이름', '요청 수', '평균 응답', '에러율', '가장 바쁠 때'], r.apps.map((a) => [esc(a.name), Math.round(a.n).toLocaleString(), ms(a.avg), a.errRate.toFixed(2) + '%', `1초에 ${Math.round(a.peak)}건`])))}
${sec('서버', table(['이름', '데이터가 온 시간', 'CPU 평균 / 최고', '메모리 평균 / 최고'], r.servers.map((s) => [esc(s.name), s.cover.toFixed(0) + '%', `${s.cpu.toFixed(0)}% / ${s.cpuMax.toFixed(0)}%`, `${s.mem.toFixed(0)}% / ${s.memMax.toFixed(0)}%`])))}
${sec('데이터베이스', table(['이름', '접속 수 평균 / 최고', '초당 트랜잭션', '느린 쿼리', '락 대기 최고'], r.dbs.map((d) => [esc(d.name), `${d.conn.toFixed(0)} / ${d.connMax}${d.lim ? ' (한도 ' + d.lim + ')' : ''}`, (d.tps || 0).toFixed(1), `${d.slow}번${d.slow ? ' · 최장 ' + ms(d.slowMax) : ''}`, d.waitMax + '개'])))}
${sec('URL', table(['이름', '접속 성공률', '평균 응답', '실패'], r.urls.map((u) => [esc(u.name), u.up.toFixed(2) + '%', ms(u.ms), u.fail + '번'])))}
${sec('시간을 가장 많이 쓴 SQL', table(['애플리케이션', 'SQL', '실행', '평균'], r.slow.map((s) => [esc(s.app), `<code style="font-size:12px">${esc(s.sql.slice(0, 120))}</code>`, Math.round(s.n).toLocaleString() + '번', ms(s.avg)])))}
${sec('알림', table(['언제', '대상', '내용'], r.alerts.list.slice(0, 15).map((e) => [stamp(e.t), esc(e.tname || ''), esc(e.title) + (e.detail ? ` <span style="color:#667">— ${esc(e.detail)}</span>` : '')])))}
<div style="margin:18px 0"><a href="${esc(dashUrl)}/#/report/" style="background:#2f6fde;color:#fff;text-decoration:none;padding:9px 16px;border-radius:6px;font-size:13px">대시보드에서 자세히 보기</a></div>
<div style="font-size:11px;color:#889">이 메일은 Watching 의 보고서 설정에 따라 자동으로 보낸 것입니다.</div></div>`;
    const text = [`Watching ${title} (${stamp(r.from)} ~ ${stamp(r.to)})`, head, `알림 ${r.alerts.total}건`, ...r.verdict.worst,
      ...r.apps.map((a) => `[앱] ${a.name}: 요청 ${Math.round(a.n)} · 평균 ${ms(a.avg)} · 에러율 ${a.errRate.toFixed(2)}%`),
      ...r.servers.map((s) => `[서버] ${s.name}: CPU ${s.cpu.toFixed(0)}% (최고 ${s.cpuMax.toFixed(0)}%) · 메모리 ${s.mem.toFixed(0)}%`),
      ...r.dbs.map((d) => `[DB] ${d.name}: 접속 ${d.conn.toFixed(0)} · 느린 쿼리 ${d.slow}번`), `${dashUrl}/#/report/`].join('\n');
    return { subject: `[Watching] ${title} · ${r.verdict.ok ? '정상' : '확인 필요'} · 알림 ${r.alerts.total}건`, text, html };
  }

  // ---------- 설정: 정기 메일 · 사용자 지정 대시보드 ----------
  const SCHED_DEF = { daily: false, weekly: false, hour: 9, lastDaily: '', lastWeekly: '' };
  let sched = { ...SCHED_DEF, ...(storage.getSetting('reportSched') || {}) };
  const METRICS = { server: ['cpu', 'mem', 'rx', 'tx', 'gpu'], app: ['tps', 'avg', 'err'], url: ['ms', 'up'], web: ['pv', 'load', 'err', 'ajaxAvg'] };
  const cleanBoards = (list) => (Array.isArray(list) ? list : []).slice(0, 20).map((b, i) => ({
    id: String((b && b.id) || '').replace(/[^a-z0-9]/gi, '').slice(0, 16) || `b${Date.now().toString(36)}${i}`,
    name: String((b && b.name) || '').trim().slice(0, 40) || '이름 없는 대시보드',
    widgets: (Array.isArray(b && b.widgets) ? b.widgets : []).slice(0, 24).filter((w) => w && METRICS[w.kind] && METRICS[w.kind].includes(w.metric) && w.name).map((w) => ({ kind: w.kind, name: String(w.name).slice(0, 80), metric: w.metric, wide: !!w.wide, ...(w.type === 'num' ? { type: 'num' } : {}) })),
  }));
  let boards = cleanBoards(storage.getSetting('dashboards'));
  return {
    build, mail,
    sched: () => sched,
    setSched(p, now = Date.now()) {
      const was = { ...sched };
      sched = { ...sched, daily: !!(p && p.daily), weekly: !!(p && p.weekly), monthly: !!(p && p.monthly), hour: Math.min(23, Math.max(0, Math.round(Number(p && p.hour)) || 0)) };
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
      if (daily && sched.lastDaily !== key(daily)) { sched.lastDaily = key(daily); out.push({ title: '일일 보고서', from: daily.getTime() - 86400000, to: daily.getTime() }); }
      const weekly = sched.weekly && latest((d) => d.getDay() === 1);
      if (weekly && sched.lastWeekly !== key(weekly)) { sched.lastWeekly = key(weekly); out.push({ title: '주간 보고서', from: weekly.getTime() - 7 * 86400000, to: weekly.getTime() }); }
      // 매달 1일: 지난달 1일 0시 ~ 이번 달 1일 0시
      const monthly = sched.monthly && latest((d) => d.getDate() === 1);
      if (monthly && sched.lastMonthly !== key(monthly)) { sched.lastMonthly = key(monthly); out.push({ title: '월간 보고서', from: new Date(monthly.getFullYear(), monthly.getMonth() - 1, 1).getTime(), to: monthly.getTime() }); }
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
