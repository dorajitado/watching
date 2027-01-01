// 보고서: 종류(종합 · 서버 · 애플리케이션 · DB · 브라우저 · URL · 네트워크 장비 · 미들웨어 · 알림 · 예방 점검)를 먼저 고르고,
// 기간(일간 · 주간 · 월간 · 직접 지정)과 대상을 골라 본다. 같은 내용을 인쇄 · PDF, 메일, CSV 로 받는다.
(() => {
  'use strict';
  const admin = () => typeof ME !== 'undefined' && ME && ME.role === 'admin';
  const KINDS = [['all', '종합', '모든 대상을 한 장으로'], ['server', '서버', 'CPU · 메모리 · 디스크'], ['app', '애플리케이션', '요청 · 응답 · 에러 · SQL'], ['db', '데이터베이스', '접속 · 느린 쿼리 · 락'], ['web', '브라우저', '방문 · 화면 에러'], ['url', 'URL', '접속 성공률'], ['net', '네트워크 장비', '트래픽 · 끊김'], ['mw', '미들웨어', '응답한 비율'], ['alert', '알림', '생긴 문제와 풀린 시간'], ['checkup', '예방 점검', '앞으로 문제가 될 것']];
  const UNITS = [['day', '일간'], ['week', '주간'], ['month', '월간'], ['free', '직접 지정']];
  const nameKind = (k) => (KINDS.find((x) => x[0] === k) || KINDS[0])[1], isKind = (k) => KINDS.some((x) => x[0] === k);
  const DAY = 86400000, mid = (t) => new Date(t).setHours(0, 0, 0, 0);
  const s = { k: 'all', u: 'day', d: mid(Date.now()), n: '', from: 0, to: 0 };
  try { const o = JSON.parse(localStorage.getItem('wReport') || '{}'); if (isKind(o.k)) s.k = o.k; if (['day', 'week', 'month'].includes(o.u)) s.u = o.u; } catch { /* 처음 값으로 */ }
  let R = null, seq = 0, sched = null, mailReady = false;

  // ---------- 기간 ----------
  // 고른 날이 든 일 · 주(월요일부터) · 달의 처음과 끝. 아직 끝나지 않았으면 지금까지
  function span() {
    if (s.u === 'free') return [s.from, s.to, s.to];
    const d = new Date(s.d), y = d.getFullYear(), m = d.getMonth(), n = d.getDate(), w = (d.getDay() + 6) % 7;
    const [a, b] = s.u === 'day' ? [new Date(y, m, n), new Date(y, m, n + 1)] : s.u === 'week' ? [new Date(y, m, n - w), new Date(y, m, n - w + 7)] : [new Date(y, m, 1), new Date(y, m + 1, 1)];
    return [a.getTime(), Math.min(b.getTime(), Date.now()), b.getTime()];
  }
  const WD = '일월화수목금토', p2 = (n) => String(n).padStart(2, '0'), ymd = (t) => { const d = new Date(t); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
  const md = (t) => { const d = new Date(t); return `${d.getMonth() + 1}월 ${d.getDate()}일(${WD[d.getDay()]})`; }, local = (t) => `${ymd(t)}T${p2(new Date(t).getHours())}:${p2(new Date(t).getMinutes())}`;
  const open = () => s.u !== 'free' && span()[2] > Date.now(); // 아직 끝나지 않은 기간인가
  function label() {
    const [a, b, e] = span(), y = new Date(a).getFullYear(), year = y === new Date().getFullYear() ? '' : y + '년 ';
    if (s.u === 'free') return `${st(a)} ~ ${st(b)}`;
    if (s.u === 'day') return year + md(a);
    if (s.u === 'week') return `${year}${md(a)} ~ ${md(e - 1)}`;
    return `${y}년 ${new Date(a).getMonth() + 1}월`;
  }
  const step = (n) => { const d = new Date(s.d); s.d = Math.min(mid(Date.now()), (s.u === 'day' ? new Date(d.getFullYear(), d.getMonth(), d.getDate() + n) : s.u === 'week' ? new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7 * n) : new Date(d.getFullYear(), d.getMonth() + n, 1)).getTime()); };
  const hash = () => '#/report?k=' + s.k + (s.k === 'checkup' ? '' : (s.u === 'free' ? `&t=${s.from}-${s.to}` : open() ? `&u=${s.u}` : `&u=${s.u}&d=${ymd(s.d)}`) + (s.n ? '&n=' + encodeURIComponent(s.n) : ''));
  // 주소에 적힌 종류 · 기간 · 대상 (메일의 단추, 받은 주소, 뒤로 가기)
  function read(q) {
    if (!isKind(q.get('k'))) return;
    s.k = q.get('k'); s.n = q.get('n') || '';
    const t = /^(\d{12,14})-(\d{12,14})$/.exec(q.get('t') || ''), d = /^(\d{4})-(\d\d)-(\d\d)$/.exec(q.get('d') || '');
    if (t && +t[2] > +t[1]) { s.u = 'free'; s.from = +t[1]; s.to = +t[2]; } else if (['day', 'week', 'month'].includes(q.get('u'))) { s.u = q.get('u'); s.d = d ? Math.min(mid(Date.now()), new Date(+d[1], d[2] - 1, +d[3]).getTime()) : mid(Date.now()); }
  }

  // ---------- 위쪽: 종류 · 기간 · 대상 ----------
  const listOf = (k) => [...D.targets.values()].filter((t) => t.kind === k).sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  const solid = (k) => ['all', 'alert', 'checkup'].includes(k);
  function top() {
    const list = solid(s.k) ? [] : listOf(s.k);
    if (s.n && !list.some((t) => t.name === s.n)) s.n = '';
    $('reportTabs').innerHTML =
      `<div class="rkinds" role="group" aria-label="보고서 종류">${KINDS.map(([k, l, d]) => { const n = solid(k) ? null : listOf(k).length; return `<button type="button" class="rkind${n === 0 ? ' none' : ''}" data-rk="${k}" aria-pressed="${s.k === k}"><b>${l}${n ? ` <span class="tag cnt">${n}</span>` : ''}</b><span>${n === 0 ? '등록된 대상 없음' : d}</span></button>`; }).join('')}</div>` +
      `<div class="rbar">${s.k === 'checkup' ? '<span class="note">최근 7일의 추세로 찾습니다. 기간은 고르지 않습니다.</span>' : `<div class="quick" role="group" aria-label="기간">${UNITS.map(([k, l]) => `<button type="button" class="chip" data-ru="${k}" aria-pressed="${s.u === k}">${l}</button>`).join('')}</div>` +
        (s.u === 'free'
          ? `<span class="rstep"><input class="inp" type="datetime-local" id="rpFrom" aria-label="시작" value="${local(s.from)}"> ~ <input class="inp" type="datetime-local" id="rpTo" aria-label="끝" value="${local(s.to)}"><button type="button" class="btn" data-rfree>보기</button></span>`
          : `<span class="rstep"><button type="button" class="chip" data-rstep="-1" aria-label="앞 기간" title="앞 기간">◀</button><label class="rday" title="날짜를 골라 바로 가기"><b>${label()}</b>${open() ? `<span class="note">${{ day: '오늘', week: '이번 주', month: '이번 달' }[s.u]} 지금까지</span>` : ''}<input type="date" id="rpDay" aria-label="날짜 고르기" max="${ymd(Date.now())}" value="${ymd(s.d)}"></label><button type="button" class="chip" data-rstep="1" aria-label="다음 기간" title="다음 기간" ${open() ? 'disabled' : ''}>▶</button></span>`) +
        (list.length > 1 ? `<label class="note">대상 <select class="inp" id="rpName"><option value="">전체 (${list.length})</option>${list.map((t) => `<option value="${esc(t.name)}" ${t.name === s.n ? 'selected' : ''}>${esc(nameOf(t))}</option>`).join('')}</select></label>` : '')}
        <span class="ract"><span class="note" id="rpMsg" role="status"></span>${s.k !== 'checkup' && s.k !== 'all' ? '<button type="button" class="btn" data-rpact="csv" title="표의 내용을 엑셀에서 열 수 있는 파일로 받습니다">CSV 로 받기</button>' : ''}${admin() && s.k !== 'checkup' ? `<button type="button" class="btn" data-rpact="send" ${mailReady ? '' : 'disabled title="알림 설정에서 메일을 먼저 설정하세요"'}>지금 메일로 보내기</button>` : ''}<button type="button" class="btn" data-rpact="print">인쇄 · PDF 저장</button></span></div>`;
  }

  // ---------- 종합 보고서 (수집 서버가 대상별 숫자를 준다) ----------
  // 숫자뿐인 열은 자릿수를 견주기 쉽게 오른쪽으로 맞춘다
  const isNum = (c) => /^–$|^[!\s]*(1초에 )?[\d.,]+\s*[a-zA-Z%가-힣]*( \/ [\d.,]+\s*%?)?( 한도 \d+| · 최장 .*)?$/.test(String(c).replace(/<[^>]*>/g, '').trim());
  const tbl = (heads, rows) => { const r = heads.map((_, i) => (i > 0 && rows.every((x) => isNum(x[i])) ? ' class="r"' : '')); return `<table class="rules"><thead><tr>${heads.map((h, i) => `<th${r[i]}>${h}</th>`).join('')}</tr></thead><tbody>${rows.map((x) => `<tr>${x.map((c, i) => `<td${r[i]}>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`; };
  const sec = (title, note, body) => (body ? `<div class="panel" style="margin-top:10px"><h2>${title} <span class="note">${note}</span></h2>${body}</div>` : '');
  const more = (k, l) => `</span><button type="button" class="btn noprint" data-rk="${k}" style="margin-left:auto">${l} 보고서 →</button><span>`;
  const st = (t) => { const d = new Date(t); return `${d.getMonth() + 1}월 ${d.getDate()}일 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const bad = (on, text) => (on ? `<span class="st warning">! ${text}</span>` : text);
  // 앞의 같은 기간과 견준 변화 (5% 안쪽은 같은 것으로 본다). up = 늘면 나쁜 값인지
  const diff = (now, was, up) => { if (!was || now == null) return ''; const p = Math.round((now / was - 1) * 100); return Math.abs(p) < 5 ? '' : ` <span class="note" style="white-space:nowrap${up && p >= 30 ? ';color:var(--crit-ink)' : ''}" title="앞의 같은 기간보다">${p > 0 ? '▲' : '▼'}${Math.abs(p)}%</span>`; };
  const pctOf = (v) => (v > 0 && v < 1 ? '1% 미만' : v > 99 && v < 100 ? '99% 이상' : v.toFixed(0) + '%'); // 0.06% 를 0%, 99.94% 를 100% 라고 하지 않는다
  const barsOf = (rows, k, step, color, unit) => { const top = Math.max(0, ...rows.map((r) => r[k] || 0)), m = top || 1, lab = (t) => { const d = new Date(t); return step >= 86400000 ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getDate()}일 ${d.getHours()}시`; }; return `<div><div style="display:flex;align-items:flex-end;gap:2px;height:80px">${rows.map((r) => `<div title="${lab(r.t)} · ${k === 'avg' ? fmtMs(r[k] || 0) : (r[k] || 0).toLocaleString() + unit}" style="flex:1;height:${r[k] ? Math.max(2, (r[k] / m) * 100) : 1}%;background:${r[k] ? color : 'var(--line)'};border-radius:2px 2px 0 0"></div>`).join('')}</div><div class="note" style="display:flex;justify-content:space-between"><span>${lab(rows[0].t)}</span><span>${!top ? '이 기간에는 없음' : k === 'avg' ? '가장 느릴 때 ' + fmtMs(m) : '가장 많을 때 ' + m.toLocaleString() + unit}</span><span>${lab(rows.at(-1).t)}</span></div></div>`; };
  function allHtml(r) {
    const reqs = r.apps.reduce((a, x) => a + x.n, 0), errs = r.apps.reduce((a, x) => a + x.err, 0);
    const n = r.servers.length + r.apps.length + r.dbs.length + r.urls.length + r.more.reduce((a, m) => a + m.n, 0);
    return (
      `<div class="row kpis" style="margin-top:10px">${kpiTiles([['살펴본 대상', n, '개', `서버 ${r.servers.length} · 앱 ${r.apps.length} · DB ${r.dbs.length} · URL ${r.urls.length}${r.more.map((m) => ` · ${m.label} ${m.n}`).join('')}${r.silent.length ? ` · 기록 없음 ${r.silent.length}` : ''}`], ['처리한 요청', Math.round(reqs).toLocaleString(), '건', '애플리케이션 전체'], ['에러율', reqs ? ((errs / reqs) * 100).toFixed(2) : '–', reqs ? '%' : '', !reqs ? '요청이 없었음' : `에러 ${Math.round(errs).toLocaleString()}건`, reqs && errs / reqs >= 0.05 ? 'warning' : undefined], ['알림', r.alerts.total, '건', `심각 ${r.alerts.by.critical || 0} · 경고 ${r.alerts.by.serious || 0} · 주의 ${r.alerts.by.warning || 0}`, r.alerts.by.critical ? 'critical' : undefined]])}</div>` +
      (r.trend && r.trend.rows.some((x) => x.n || x.alerts) ? `<div class="panel" style="margin-top:10px"><h2>${r.trend.step >= 86400000 ? '날짜별' : '시간별'} 추이 <span class="note">막대에 마우스를 올리면 값이 나옵니다</span></h2><div class="row c2" style="margin:0"><div><div class="note">요청 수</div>${barsOf(r.trend.rows, 'n', r.trend.step, 'var(--blue)', '건')}</div><div><div class="note">평균 응답시간</div>${barsOf(r.trend.rows, 'avg', r.trend.step, 'var(--blue)', '')}</div><div><div class="note">실패한 요청</div>${barsOf(r.trend.rows, 'err', r.trend.step, 'var(--crit)', '건')}</div><div><div class="note">알림</div>${barsOf(r.trend.rows, 'alerts', r.trend.step, 'var(--crit)', '건')}</div></div></div>` : '') +
      sec('시간을 많이 쓴 기능', '요청 수 × 걸린 시간이 큰 순서 · 1분 단위로 모은 값', r.services && r.services.length && tbl(['애플리케이션', '기능', '요청 수', '평균', '앞 기간 평균', '가장 길게', '실패'], r.services.map((s) => [esc(s.app), `<span class="mono">${esc(s.service)}</span>`, Math.round(s.n).toLocaleString(), fmtMs(s.avg) + diff(s.avg, s.prevAvg, true), s.prevAvg ? fmtMs(s.prevAvg) : '–', fmtMs(s.mx), bad(s.errRate >= 5, s.errRate.toFixed(1) + '%')]))) +
      sec('방문자가 겪은 화면 에러', '많이 난 순서', r.webErrs && r.webErrs.length && tbl(['사이트', '에러', '횟수', '방문'], r.webErrs.map((x) => [esc(x.app), esc(x.name), x.n + '건', x.sids + '곳']))) +
      sec('애플리케이션', '요청을 얼마나 처리했고 얼마나 빨랐는지' + more('app', '애플리케이션'), r.apps.length && tbl(['이름', '요청 수', '평균 응답', '에러율', '가장 바쁠 때'], r.apps.map((a) => [`<b>${esc(a.name)}</b>`, Math.round(a.n).toLocaleString() + diff(a.n, a.prev && a.prev.n), fmtMs(a.avg || 0) + diff(a.avg, a.prev && a.prev.avg, true), bad(a.errRate >= 5, a.errRate.toFixed(2) + '%'), `1초에 ${Math.round(a.peak)}건`]))) +
      sec('서버', '자원을 얼마나 썼는지' + more('server', '서버'), r.servers.length && tbl(['이름', '데이터가 온 시간', 'CPU 평균 / 최고', '메모리 평균 / 최고'], r.servers.map((s) => [`<b>${esc(s.name)}</b>`, bad(s.cover < 95, pctOf(s.cover)), `${s.cpu.toFixed(0)}% / ${s.cpuMax.toFixed(0)}%`, `${s.mem.toFixed(0)}% / ${s.memMax.toFixed(0)}%`]))) +
      sec('데이터베이스', '접속 · 느린 쿼리 · 락' + more('db', '데이터베이스'), r.dbs.length && tbl(['이름', '접속 수 평균 / 최고', '초당 처리', '느린 쿼리', '락 대기 최고'], r.dbs.map((d) => [`<b>${esc(d.name)}</b>`, d.never ? '접속되지 않음' : `${d.conn.toFixed(0)} / ${d.connMax}${d.lim ? ` <span class="note">한도 ${d.lim}</span>` : ''}`, d.never ? '–' : d.query ? `쿼리 ${d.qps.toFixed(1)}건` : `트랜잭션 ${(d.tps || 0).toFixed(1)}건`, bad(d.slow > 0, `${d.slow}번${d.slow ? ' · 최장 ' + fmtMs(d.slowMax) : ''}`), d.never ? '–' : d.waitMax == null ? '볼 권한 없음' : bad(d.waitMax > 0, d.waitMax + '개')]))) +
      sec('URL', '밖에서 접속이 됐는지' + more('url', 'URL'), r.urls.length && tbl(['이름', '접속 성공률', '평균 응답', '실패'], r.urls.map((u) => [`<b>${esc(u.name)}</b>`, bad(u.up < 99, upPct(u.up) + '%'), u.ms == null ? '–' : fmtMs(u.ms), u.fail + '번']))) +
      r.more.map((m) => sec(m.label, isKind(m.kind) ? more(m.kind, m.label) : '', PART.table(m))).join('') +
      sec('이 기간에 기록이 없는 대상', '등록돼 있지만 값이 하나도 오지 않았습니다. 방문이 없던 사이트와 차례가 없던 작업도 여기에 나옵니다', r.silent.length && PART.table({ heads: [['종류', 0], ['이름', 0]], rows: r.silent.map((t) => [KIND[t.kind] || t.kind, { v: t.name, go: [t.kind, t.name] }]) })) +
      sec('시간을 가장 많이 쓴 SQL', '실행 횟수 × 걸린 시간이 큰 순서', r.slow.length && tbl(['애플리케이션', 'SQL', '실행', '평균', '가장 길게'], r.slow.map((s) => [esc(s.app), `<span class="mono" style="word-break:break-all">${esc(s.sql)}</span>`, Math.round(s.n).toLocaleString() + '번', fmtMs(s.avg), fmtMs(s.mx)]))) +
      sec('알림', r.alerts.top.length ? '많이 울린 대상: ' + r.alerts.top.map((t) => `${esc(t.name)} ${t.n}건`).join(' · ') : '', r.alerts.list.length ? tbl(['언제', '대상', '내용'], r.alerts.list.map((e) => [st(e.t), esc(e.tname || ''), `<span class="st ${e.level}">${(LEVEL[e.level] || LEVEL.warning)[0]}</span> ${esc(e.title)} <span class="note">${esc(e.detail || '')}</span>`])) + (r.alerts.total > r.alerts.list.length ? `<div class="note">최근 ${r.alerts.list.length}건만 보여 줍니다 (전체 ${r.alerts.total}건).</div>` : '') : '<div class="empty">이 기간에는 알림이 없었습니다.</div>') +
      (n ? '' : '<div class="empty" style="margin-top:10px">이 기간에 저장된 데이터가 없습니다.</div>')
    );
  }

  // ---------- 종류별 보고서: 표 · 막대 · 날짜별 칸 ----------
  const LVI = { critical: '✕', warning: '!' };
  const alias = (k, n) => { const t = D.targets.get(`${k}:${n}`); return t ? nameOf(t) : n; };
  function cellHtml(c) {
    const o = c && typeof c === 'object' ? c : { v: c }, lv = LVI[o.lv] ? o.lv : '';
    let h = esc(o.go ? alias(o.go[0], o.go[1]) : o.v);
    if (o.go && D.targets.has(`${o.go[0]}:${o.go[1]}`)) h = `<a href="#" data-rgo="${esc(o.go[0])}|${esc(o.go[1])}"><b>${h}</b></a>`;
    if (o.mono) h = `<span class="mono">${h}</span>`;
    if (lv) h = `<span class="st ${lv}">${LVI[lv]} ${h}</span>`;
    if (o.d != null && Math.abs(o.d) >= 5) h += ` <span class="note rd${o.up && o.d >= 30 ? ' bad' : ''}" title="앞 기간보다">${o.d > 0 ? '▲' : '▼'}${Math.abs(o.d)}%</span>`;
    return h + (o.note ? ` <span class="note">${esc(o.note)}</span>` : '');
  }
  const stEnd = (t) => (t === mid(t) ? st(t - 60000).replace(/\d\d:\d\d$/, '24:00') : st(t)); // 하루의 끝은 다음 날 0시가 아니라 24시로 적는다
  const when = (t, step) => { const d = new Date(t); return step >= DAY ? `${d.getMonth() + 1}/${d.getDate()}(${WD[d.getDay()]})` : `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}시`; };
  function bars(x, step) {
    const m = Math.max(...x.rows.map((r) => r.v || 0)), hi = x.rows.find((r) => r.v === m && m > 0), n = x.rows.length, ev = Math.max(1, Math.ceil(n / 8));
    const tick = (t) => { const d = new Date(t); return step >= DAY ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getHours()}시`; };
    return `<div class="rbars"><div><b>${esc(x.name)}</b> <span class="note">${hi ? `가장 높을 때 ${esc(hi.s)} · ${when(hi.t, step)}` : '이 기간에는 없었습니다'}</span></div><div class="rb" role="img" aria-label="${esc(x.name)} 추이">${x.rows.map((r) => `<i title="${when(r.t, step)} · ${r.v == null ? '기록 없음' : esc(r.s)}" class="${r.v == null ? 'no' : ''}"><u style="height:${r.v ? Math.max(2, (r.v / m) * 100) : 0}%;background:var(--${x.tone === 'crit' ? 'crit' : 'blue'})"></u></i>`).join('')}</div><div class="rx">${x.rows.map((r, i) => `<span>${i % ev ? '' : tick(r.t)}</span>`).join('')}</div></div>`;
  }
  const PART = {
    table: (x) => (x.rows.length ? `<div class="rtw"><table class="rules rt"><thead><tr>${x.heads.map(([h, n]) => `<th${n ? ' class="r"' : ''}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${x.rows.map((r) => `<tr>${r.map((c, i) => `<td${x.heads[i] && x.heads[i][1] ? ' class="r"' : ''}>${cellHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : `<div class="empty">${esc(x.empty || '')}</div>`),
    // 날짜가 많으면(월간) 날만 적어 한 화면에 들어가게 한다. 마우스를 올리면 온전한 날짜가 나온다
    grid: (x) => `<div class="rtw"><table class="rgrid" style="min-width:${104 + x.heads.length * 25}px"><thead><tr><th class="rn"></th>${x.heads.map((h, i) => `<th title="${esc(h)}">${esc(x.heads.length > 14 && i && !/\/1$/.test(h) ? h.replace(/^\d+\//, '').replace(/^\d+일 /, '').replace(/시$/, '') : h)}</th>`).join('')}</tr></thead><tbody>${x.rows.map((r) => `<tr><th>${esc(alias(s.k, r.name))}</th>${r.cells.map((c, i) => (c ? `<td class="${LVI[c.lv] ? c.lv : ''}" title="${esc(x.heads[i])} · ${esc(c.v)}" style="--k:${Math.round(Math.min(1, Math.max(0, Number(c.k) || 0)) * 70)}%">${LVI[c.lv] ? LVI[c.lv] : ''}${esc(c.v)}</td>` : '<td class="no" title="기록 없음">·</td>')).join('')}</tr>`).join('')}</tbody></table></div>`,
    bars: (x) => `<div class="rcharts">${x.charts.map((c) => bars(c, x.step)).join('')}</div>`,
  };
  function docHtml(r) {
    if (r.empty) return `<div class="panel" style="margin-top:10px"><div class="empty">${listOf(s.k).length ? '이 기간에 저장된 데이터가 없습니다. 앞뒤 기간을 골라 보세요.' : `등록된 ${nameKind(s.k)} 대상이 없습니다. <button type="button" class="btn noprint" data-radd>대상 추가하기</button>`}</div></div>`;
    return `<div class="row kpis" style="margin-top:10px">${kpiTiles(r.tiles.map(([t, v, u, n, lv]) => [t, v, u, n, lv || undefined]))}</div>` +
      r.sections.map((x) => (PART[x.type] ? `<div class="panel" style="margin-top:10px"><h2>${esc(x.title)} <span class="note">${esc(x.note || '')}</span></h2>${PART[x.type](x)}</div>` : '')).join('');
  }

  // ---------- 정기 메일 ----------
  function schedHtml() {
    const no = admin() ? '' : 'disabled', have = (k) => k === 'all' || k === 'alert' || listOf(k).length;
    return `<div class="panel noprint" style="margin-top:10px"><h2>정기 메일 <span class="note">정해 둔 시각에 보고서를 메일로 보냅니다. 받는 주소는 "알림 설정"의 메일 설정을 씁니다</span></h2>` +
      (mailReady ? '' : '<div class="note" style="margin-bottom:6px">! 아직 메일이 설정되지 않았습니다. "알림 설정"에서 메일 서버와 받는 주소를 먼저 넣으세요.</div>') +
      `<div class="rsched"><span class="note">언제</span><div><label><input type="checkbox" id="rpDaily" ${sched.daily ? 'checked' : ''} ${no}> 매일 (어제 하루치)</label><label><input type="checkbox" id="rpWeekly" ${sched.weekly ? 'checked' : ''} ${no}> 매주 월요일 (지난주)</label><label><input type="checkbox" id="rpMonthly" ${sched.monthly ? 'checked' : ''} ${no}> 매달 1일 (지난달)</label><label class="note">보내는 시각 <select class="inp" id="rpHour" ${no}>${[...Array(24)].map((_, h) => `<option value="${h}" ${sched.hour === h ? 'selected' : ''}>${h}시</option>`).join('')}</select></label></div>
      <span class="note">무엇을</span><div>${KINDS.filter(([k]) => k !== 'checkup' && (have(k) || (sched.kinds || []).includes(k))).map(([k, l]) => `<label><input type="checkbox" data-rpkind="${k}" ${(sched.kinds || ['all']).includes(k) ? 'checked' : ''} ${no}> ${l}</label>`).join('')}<span class="note">고른 종류마다 메일이 한 통씩 갑니다</span></div></div>` +
      (admin() ? '<div style="margin-top:10px;display:flex;gap:10px;align-items:center"><button type="button" class="btn primary" data-rpact="sched">저장</button><span class="note" id="rpSaved" role="status"></span></div>' : '<div class="note" style="margin-top:8px">보기 전용 계정은 바꿀 수 없습니다</div>') + '</div>';
  }

  // ---------- 불러와서 그리기 ----------
  // push: 사람이 종류 · 기간 · 대상을 고른 경우. 다른 메뉴처럼 브라우저의 뒤로 가기로 앞에 보던 보고서로 돌아간다
  async function load(push) {
    if (!showing('report')) return;
    const el = $('reportBox'), my = ++seq;
    try { localStorage.setItem('wReport', JSON.stringify({ k: s.k, u: s.u === 'free' ? 'day' : s.u })); } catch { /* 저장할 수 없으면 이번만 */ }
    top();
    if (location.hash !== hash()) history[push === true ? 'pushState' : 'replaceState'](null, '', hash());
    el.hidden = s.k === 'checkup';
    window.checkupView.show(s.k === 'checkup');
    if (s.k === 'checkup') return;
    const [from, to] = span();
    if (!el.innerHTML) el.innerHTML = '<div class="empty">보고서를 만드는 중…</div>'; else el.classList.add('wait');
    const res = await fetch(`/api/report?kind=${s.k}&from=${from}&to=${to}&unit=${s.u === 'free' ? '' : s.u}${s.n ? '&name=' + encodeURIComponent(s.n) : ''}`).catch(() => null), r = res && res.ok ? await res.json().catch(() => null) : null;
    if (my !== seq) return; // 그 사이에 다른 것을 골랐다
    el.classList.remove('wait');
    if (!showing('report')) return;
    if (!r) { R = null; el.innerHTML = `<div class="empty">${res && res.status === 403 ? '일부 대상만 볼 수 있는 계정에서는 전체를 합쳐 보여 주는 보고서를 볼 수 없습니다.' : '보고서를 만들지 못했습니다. 잠시 뒤 다시 시도해 주세요.'}</div>`; return; }
    R = r; sched = r.sched || {}; mailReady = !!r.mailReady;
    top();
    const v = r.verdict || { ok: r.ok, worst: r.worst }, title = `${nameKind(s.k)} ${{ day: '일간', week: '주간', month: '월간', free: '기간' }[s.u]} 보고서`;
    el.innerHTML =
      `<div class="rtitle"><b>${title}</b>${s.n ? ` · ${esc(alias(s.k, s.n))}` : ''} <span class="note">${st(r.from)} ~ ${stEnd(r.to)}${r.pf && s.u !== 'free' ? ` · 견준 앞 기간 ${st(r.pf)} ~ ${stEnd(r.pt)}` : r.pf ? ' · 바로 앞의 같은 길이와 견줌' : ''}</span></div>` +
      (r.empty ? '' : `<div class="verdict">${v.ok ? '<span class="st ok">✓ 큰 문제 없이 지나갔습니다</span>' : '<span class="st warning">! 확인이 필요한 일이 있었습니다</span>'}${v.worst.length ? ' — ' + v.worst.map(esc).join(' · ') : ''}</div>`) +
      (r.keptFrom ? `<div class="note" style="margin-top:6px">! ${r.kind === 'all' ? `서버 · 애플리케이션의 요약과 알림은 전체 기간의 값이지만, 기능 · SQL · DB · URL 기록은 ${st(r.keptFrom)} 부터 남아 있어 그 뒤의 것만 셌습니다.` : `이 종류의 기록은 ${st(r.keptFrom)} 부터 남아 있어, 그 앞의 날은 비어 있습니다.`} 보관 기간은 "수집 서버 관리"에서 늘릴 수 있습니다.</div>` : '') +
      (r.kind === 'all' ? allHtml(r) : docHtml(r)) + schedHtml();
  }

  function csv() {
    if (!R || !R.sections) return;
    const q = (v) => `"${(/^[=+\-@\t]/.test(v) ? "'" : '') + String(v == null ? '' : v).replace(/"/g, '""')}"`, one = (c) => { const o = c && typeof c === 'object' ? c : { v: c }; return `${o.v}${o.note ? ` (${o.note})` : ''}`; }, out = [[`${R.title} 보고서`, st(R.from), st(R.to)].map(q).join(','), ''];
    for (const [t, v, u, n] of R.tiles) out.push([t, `${v}${u}`, n].map(q).join(','));
    for (const x of R.sections) {
      out.push('', q(x.title));
      if (x.type === 'table') out.push(x.heads.map((h) => q(h[0])).join(','), ...x.rows.map((r) => r.map((c) => q(one(c))).join(',')));
      if (x.type === 'grid') out.push(['', ...x.heads].map(q).join(','), ...x.rows.map((r) => [q(r.name), ...r.cells.map((c) => q(c ? c.v : ''))].join(',')));
      if (x.type === 'bars') out.push(['', ...x.charts.map((c) => c.name)].map(q).join(','), ...x.charts[0].rows.map((r, i) => [q(when(r.t, x.step)), ...x.charts.map((c) => q(c.rows[i].s))].join(',')));
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + out.join('\r\n')], { type: 'text/csv' }));
    a.download = `watching-${nameKind(s.k)}-보고서-${ymd(R.from)}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  document.addEventListener('click', async (e) => {
    if (!e.target.closest('[data-page=report]')) return;
    const t = (sel) => e.target.closest(sel);
    let b = t('[data-rk]');
    if (b) { if (s.k !== b.dataset.rk) { s.k = b.dataset.rk; s.n = ''; $('reportBox').innerHTML = ''; document.querySelector('.body').scrollTop = 0; } await load(true); const on = document.querySelector('#reportTabs [aria-pressed=true]'); if (on && document.activeElement === document.body) on.focus({ preventScroll: true }); return; }
    if ((b = t('[data-ru]'))) { if (b.dataset.ru === 'free' && s.u !== 'free') { const [f, to] = span(); s.from = f; s.to = to; } else if (b.dataset.ru !== 'free' && b.dataset.ru !== s.u) s.d = mid(Math.min(Date.now(), span()[1] - 1)); s.u = b.dataset.ru; return load(true); } // 보던 기간의 끝이 든 날 · 주 · 달로
    if ((b = t('[data-rstep]'))) { step(Number(b.dataset.rstep)); return load(true); }
    if (t('[data-rfree]')) {
      const f = new Date($('rpFrom').value).getTime(), to = Math.min(Date.now(), new Date($('rpTo').value).getTime());
      if (!(to - f >= 60000)) { $('rpMsg').textContent = '! 끝이 시작보다 뒤여야 합니다'; return; }
      if (to - f > 31 * DAY) { $('rpMsg').textContent = '! 한 번에 31일까지 볼 수 있습니다'; return; }
      s.from = f; s.to = to; return load(true);
    }
    if (t('[data-radd]')) return go('add', '');
    if ((b = t('[data-rgo]'))) { e.preventDefault(); const [k, ...n] = b.dataset.rgo.split('|'), [f, to] = span(); if (typeof setPeriod === 'function' && to - f >= 60000) setPeriod({ from: f, to }); return go(k, n.join('|')); }
    if (!(b = t('[data-rpact]'))) return;
    const act = b.dataset.rpact;
    if (act === 'print') return window.print();
    if (act === 'csv') return csv();
    if (act === 'send') {
      const [from, to] = span();
      $('rpMsg').textContent = '보내는 중…';
      const r = await postJson('/api/report-send', { from, to, kind: s.k, name: s.n, unit: s.u === 'free' ? '' : s.u });
      if ($('rpMsg')) $('rpMsg').textContent = r && r.ok ? '✓ 보냈습니다' : `✕ 보내지 못했습니다 (${(r && r.error) || '알 수 없는 오류'})`;
    }
    if (act === 'sched') {
      const kinds = [...document.querySelectorAll('[data-rpkind]:checked')].map((x) => x.dataset.rpkind);
      if (!kinds.length) { $('rpSaved').textContent = '! 보낼 종류를 하나 이상 고르세요'; return; }
      const r = await postJson('/api/reports', { daily: $('rpDaily').checked, weekly: $('rpWeekly').checked, monthly: $('rpMonthly').checked, hour: Number($('rpHour').value), kinds });
      if (r && r.sched) sched = r.sched;
      if ($('rpSaved')) $('rpSaved').textContent = r && r.ok ? '✓ 정기 메일 설정을 저장했습니다' : '✕ 저장하지 못했습니다';
    }
  });
  document.addEventListener('change', (e) => {
    if (e.target.id === 'rpName') { s.n = e.target.value; load(true); }
    if (e.target.id === 'rpDay' && e.target.value) { const [y, m, d] = e.target.value.split('-').map(Number); s.d = Math.min(mid(Date.now()), new Date(y, m - 1, d).getTime()); load(true); }
  });
  document.addEventListener('click', (e) => { const l = e.target.closest('.rday'); if (l && $('rpDay') && $('rpDay').showPicker) { e.preventDefault(); try { $('rpDay').showPicker(); } catch { /* 열 수 없으면 직접 적는다 */ } } });

  window.reportView = { hash, read, load };
})();
