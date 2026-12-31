// "내 대시보드"(보고 싶은 그래프만 골라 한 화면에 모으기)와 "보고서"(기간 요약 · 인쇄 · 정기 메일).
(() => {
  const admin = () => typeof ME !== 'undefined' && ME && ME.role === 'admin';
  const METRIC = {
    server: { cpu: ['CPU 사용률', '%', 100], mem: ['메모리 사용률', '%', 100], rx: ['네트워크 수신', 'KB/s'], tx: ['네트워크 송신', 'KB/s'], gpu: ['GPU 사용률', '%', 100] },
    app: { tps: ['초당 요청', '건/초'], avg: ['평균 응답시간', 'ms'], err: ['에러 수', '건'] },
    url: { ms: ['응답시간', 'ms'], up: ['접속 성공률', '%', 100] },
    web: { pv: ['페이지 보기 (1분당)', '회'], load: ['페이지 로딩 시간', 'ms'], err: ['화면 에러 (1분당)', '건'], ajaxAvg: ['서버 호출 평균', 'ms'] },
  };
  const val = (w, r) => (r[w.metric] == null ? null : (w.metric === 'rx' || w.metric === 'tx') ? r[w.metric] / 1024 : r[w.metric]);
  const show = (v, unit) => (v == null ? '–' : unit === 'ms' ? fmtMs(v) : `${v >= 100 ? v.toFixed(0) : v.toFixed(1)}${unit === '%' ? '%' : ' ' + unit}`);

  // ================= 내 대시보드 =================
  // boards = 모두가 함께 보는 대시보드(관리자가 고침), mine = 나만 보는 대시보드(누구나 자기 것을 만들고 고침)
  let boards = null, mine = [], curId = '', editing = false, data = [], span = { from: 0, to: 0 }, draws = [];
  const allB = () => [...(boards || []), ...mine];
  const isMine = (b) => mine.includes(b);
  const canEdit = (b) => !!b && (isMine(b) || admin());
  const board = () => allB().find((b) => b.id === curId) || allB()[0];
  const period = () => { const to = FIXED ? FIXED.to : Date.now(); return { from: FIXED ? FIXED.from : to - (RANGE || 1800000), to }; };
  let ver = ''; // 함께 보는 대시보드의 판 번호: 그 사이에 다른 사람이 고쳤으면 서버가 알려 준다
  async function save(own) {
    const r = await postJson(own ? '/api/my-dashboards' : '/api/dashboards', own ? { boards: mine } : { boards, ver }).catch(() => ({ ok: false }));
    if (r.ok && r.boards) { if (own) mine = r.boards; else { boards = r.boards; ver = r.ver || ''; } return true; }
    await loadBoards(); // 화면이 저장된 것과 달라지지 않게 되돌린다
    tell(r.stale ? '그 사이에 다른 사람이 대시보드를 고쳤습니다. 최신 내용을 불러왔으니 다시 고쳐 주세요.' : `저장하지 못했습니다${r.error ? ` — ${r.error}` : ''}. 방금 고친 것은 되돌렸습니다.`);
    return false;
  }
  async function loadBoards() { const r = await fetch('/api/dashboards').catch(() => null); if (r && r.ok) { const j = await r.json(); boards = j.boards; ver = j.ver || ''; mine = j.mine || []; } }

  function render() {
    const el = $('boardsBox');
    for (const d of draws) { const i = charts.indexOf(d); if (i >= 0) charts.splice(i, 1); }
    draws = [];
    if (!boards) return;
    const b = board();
    const all = [...D.targets.values()].filter((t) => METRIC[t.kind]);
    if (!b) {
      el.innerHTML = '<div class="verdict">보고 싶은 그래프만 골라 한 화면에 모아 두는 곳입니다. 여러 서버의 CPU, 여러 서비스의 응답시간을 나란히 놓고 볼 수 있습니다.</div>' +
        (admin() ? `<div class="panel" style="margin-top:10px"><h2>어떻게 시작할까요?</h2><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" data-bd="auto" ${all.length ? '' : 'disabled'}>추천 구성으로 시작 <span class="note">— 지금 있는 대상 ${all.length}개의 핵심 그래프</span></button><button class="btn" data-bd="new">빈 대시보드 만들기</button><button class="btn" data-bd="newmine">나만 보는 대시보드 만들기</button></div></div>` : '<div class="panel" style="margin-top:10px"><div class="note" style="margin-bottom:8px">함께 보는 대시보드는 아직 없습니다. 나만 보는 대시보드는 직접 만들 수 있습니다.</div><button class="btn primary" data-bd="newmine">나만 보는 대시보드 만들기</button></div>');
      return;
    }
    curId = b.id;
    const p = period();
    el.innerHTML =
      `<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">${allB().map((x) => `<button class="chip" data-bd="open" data-id="${x.id}" aria-pressed="${x.id === b.id}" title="${isMine(x) ? '나만 보는 대시보드' : '모두가 함께 보는 대시보드'}">${esc(x.name)}${isMine(x) ? ' <span class="note">· 나만</span>' : ''}</button>`).join('')}` +
      (admin() ? '<button class="chip" data-bd="new" title="모두가 함께 보는 대시보드">＋ 새 대시보드</button>' : '') + '<button class="chip" data-bd="newmine" title="다른 사람에게는 보이지 않습니다">＋ 나만 보는 대시보드</button><span style="flex:1"></span><button class="chip" data-bd="full" title="메뉴 없이 그래프만 크게 봅니다. Esc 를 누르면 돌아옵니다" aria-pressed="' + window.isWide() + '">' + (window.isWide() ? '크게 보기 끝내기' : '크게 보기') + '</button>' + (canEdit(b) ? `<button class="chip" data-bd="edit" aria-pressed="${editing}">${editing ? '편집 끝내기' : '편집'}</button>` : '') + '</div>' +
      `<div class="note" style="margin:8px 0">${FIXED ? fmtSpan(p.from, p.to) : RANGE ? '위쪽 "기간"에서 고른 구간' : '최근 30분'} · 그래프 제목을 누르면 그 대상의 화면으로 갑니다${FIXED ? '' : ' · 10초마다 새로 고침'}</div>` +
      (editing ? `<div class="panel" style="margin-bottom:10px"><h2>이 대시보드 고치기</h2><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <label class="note">이름 <input class="inp" id="bdName" value="${esc(b.name)}" maxlength="40" style="width:200px"></label>
        <label class="note">대상 <select class="inp" id="bdTarget">${all.map((t) => `<option value="${t.kind}:${esc(t.name)}">${KIND[t.kind]} · ${esc(t.name)}</option>`).join('')}</select></label>
        <label class="note">무엇을 <select class="inp" id="bdMetric"></select></label>
        <label class="note">모양 <select class="inp" id="bdType"><option value="line">그래프 (시간에 따른 변화)</option><option value="num">숫자 (지금 값을 크게)</option></select></label>
        <button class="btn primary" data-bd="add">추가</button><span class="note">칸을 끌어다 놓으면 순서가 바뀝니다</span><span style="flex:1"></span><button class="btn" data-bd="del">이 대시보드 지우기</button></div></div>` : '') +
      (b.widgets.length
        ? `<div class="row c2">${b.widgets.map((w, i) => { const m = METRIC[w.kind][w.metric]; const gone = !D.targets.has(`${w.kind}:${w.name}`); return `<div class="panel bdW" data-w="${i}"${editing ? ' draggable="true"' : ''}${w.wide ? ' style="grid-column:1/-1"' : ''}><h2><a href="#" data-bd="go" data-i="${i}" style="color:inherit;text-decoration:none"><b>${esc(w.name)}</b> · ${m[0]}</a> <span class="note">${m[1]}${gone ? ' · 지금은 없는 대상' : ''}</span><span style="float:right;display:flex;gap:6px;align-items:center">${w.type === 'num' ? '' : `<b class="bdNow" data-i="${i}">–</b>`}${editing ? `<button class="chip" data-bd="wide" data-i="${i}" title="가로로 넓게">${w.wide ? '좁게' : '넓게'}</button><button class="chip" data-bd="up" data-i="${i}" title="앞으로 옮기기" ${i ? '' : 'disabled'}>←</button><button class="chip" data-bd="rm" data-i="${i}" title="이 그래프 빼기">✕</button>` : ''}</span></h2>${w.type === 'num' ? `<div class="bdNum" data-i="${i}" style="padding:6px 0 2px"><div style="font-size:34px;font-weight:700;line-height:1.1" class="bdBig">–</div><div class="note bdSub" style="margin-top:4px">기록을 불러오는 중</div></div>` : `<canvas class="line" id="bdC${i}"></canvas>`}</div>`; }).join('')}</div>`
        : `<div class="empty">아직 그래프가 없습니다.${admin() ? ' "편집"을 누르고 대상과 지표를 골라 추가하세요.' : ''}</div>`);
    b.widgets.forEach((w, i) => {
      if (w.type === 'num') return;
      const m = METRIC[w.kind][w.metric];
      lineChart(`bdC${i}`, () => (data[i] || []), { own: () => ({ from: span.from, to: span.to, past: true }), max: m[2], min: m[2] ? undefined : w.metric === 'avg' || w.metric === 'ms' || w.metric === 'load' || w.metric === 'ajaxAvg' ? 100 : 5, fmt: (v) => v.toFixed(0), tip: (v) => show(v, m[1]) });
      draws.push(charts[charts.length - 1]);
    });
    if (editing && !canEdit(b)) editing = false;
    if (editing) fillMetric();
    refresh();
  }
  function fillMetric() {
    const t = $('bdTarget'), m = $('bdMetric');
    if (!t || !m || !t.value) return;
    const kind = t.value.split(':')[0];
    m.innerHTML = Object.entries(METRIC[kind]).map(([k, v]) => `<option value="${k}">${v[0]} (${v[1]})</option>`).join('');
  }
  async function refresh() {
    const b = board();
    if (!b || !showing('boards')) return;
    const same = still(() => b.widgets.map((w) => w.kind + w.name + w.metric));
    const p = period();
    const rows = await Promise.all(b.widgets.map((w) => fetch(`/api/history?kind=${w.kind}&name=${encodeURIComponent(w.name)}&from=${p.from}&to=${p.to}`).then((r) => (r.ok ? r.json() : [])).catch(() => [])));
    if (board() !== b || !same()) return;
    span = p;
    data = rows.map((list, i) => (Array.isArray(list) ? list : []).map((r) => ({ t: r.t, v: val(b.widgets[i], r) })).filter((d) => d.v != null));
    document.querySelectorAll('#boardsBox .bdNow').forEach((n) => { const i = Number(n.dataset.i), w = b.widgets[i], last = (data[i] || []).at(-1); n.textContent = last ? show(last.v, METRIC[w.kind][w.metric][1]) : '기록 없음'; });
    // 숫자 칸: 지금 값을 크게, 아래에 이 기간의 평균과 최고
    document.querySelectorAll('#boardsBox .bdNum').forEach((n) => {
      const i = Number(n.dataset.i), w = b.widgets[i], u = METRIC[w.kind][w.metric][1], list = data[i] || [], last = list.at(-1);
      n.querySelector('.bdBig').textContent = last ? show(last.v, u) : '–';
      n.querySelector('.bdSub').textContent = list.length ? `이 기간 평균 ${show(list.reduce((a, x) => a + x.v, 0) / list.length, u)} · 최고 ${show(Math.max(...list.map((x) => x.v)), u)}` : '이 기간에 기록이 없습니다';
    });
    draws.forEach((d) => d());
  }
  // 끌어다 놓아 순서 바꾸기 (편집 중일 때만)
  let dragI = -1;
  document.addEventListener('dragstart', (e) => { const p = e.target.closest && e.target.closest('#boardsBox .bdW'); if (!p || !editing) return; dragI = Number(p.dataset.w); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(dragI)); p.style.opacity = '0.5'; });
  document.addEventListener('dragend', (e) => { const p = e.target.closest && e.target.closest('#boardsBox .bdW'); if (p) p.style.opacity = ''; dragI = -1; });
  document.addEventListener('dragover', (e) => { if (dragI >= 0 && e.target.closest && e.target.closest('#boardsBox .bdW')) e.preventDefault(); });
  document.addEventListener('drop', async (e) => {
    const p = e.target.closest && e.target.closest('#boardsBox .bdW');
    if (!p || dragI < 0) return;
    e.preventDefault();
    const to = Number(p.dataset.w), b = board(), from = dragI;
    dragI = -1;
    if (to === from || !canEdit(b)) return;
    b.widgets.splice(to, 0, b.widgets.splice(from, 1)[0]);
    await save(isMine(b));
    render();
  });
  document.addEventListener('change', (e) => {
    if (e.target.id === 'bdTarget') fillMetric();
    if (e.target.id === 'bdName') { const b = board(); if (!canEdit(b)) return; b.name = e.target.value.trim().slice(0, 40) || b.name; const c = document.querySelector('#boardsBox [data-bd="open"][aria-pressed="true"]'); if (c) c.firstChild.textContent = b.name; /* 여기서 다시 그리면 이어서 누른 "추가"가 사라진다 */ return save(isMine(b)).then((ok) => { if (!ok) render(); }); }
  });
  document.addEventListener('click', async (e) => {
    const a = e.target.closest('#boardsBox [data-bd]');
    if (!a) return;
    e.preventDefault();
    const act = a.dataset.bd, b = board(), i = Number(a.dataset.i);
    if (act === 'open') { curId = a.dataset.id; return render(); }
    if (act === 'go') { const w = b.widgets[i]; return go(w.kind, w.name, MENUS[w.kind][0][0]); }
    const own = act === 'newmine' || (act !== 'new' && act !== 'auto' && isMine(b));
    if (act === 'newmine' ? false : (act === 'new' || act === 'auto') ? !admin() : !canEdit(b)) return;
    if (act === 'full') { window.setWide(!window.isWide()); return render(); }
    if (act === 'edit') { editing = !editing; return render(); }
    if (act === 'new' || act === 'auto' || act === 'newmine') {
      if ((own ? mine : boards).length >= 20) return tell('대시보드는 20개까지 만들 수 있습니다. 쓰지 않는 것을 지운 뒤 다시 만들어 주세요.');
      // 누르자마자 생기지 않게, 이름을 정하고 '만들기'를 눌러야 만든다
      let nm = act === 'auto' ? '핵심 지표' : '';
      if (act !== 'auto') { nm = await askConfirm(own ? '나만 보는 대시보드를 만듭니다. 다른 사람에게는 보이지 않습니다.' : '모두가 함께 보는 대시보드를 만듭니다. 만든 뒤 보고 싶은 그래프를 골라 넣을 수 있습니다.', { title: own ? '나만 보는 대시보드' : '새 대시보드', ok: '만들기', input: { label: '대시보드 이름', value: own ? '내 대시보드' : `대시보드 ${boards.length + 1}`, max: 40 } }); if (!nm) return; }
      const nb = { id: 'b' + Date.now().toString(36), name: nm, widgets: [] };
      if (act === 'auto') for (const t of D.targets.values()) {
        if (t.kind === 'server') nb.widgets.push({ kind: 'server', name: t.name, metric: 'cpu' }, { kind: 'server', name: t.name, metric: 'mem' });
        if (t.kind === 'app') nb.widgets.push({ kind: 'app', name: t.name, metric: 'tps' }, { kind: 'app', name: t.name, metric: 'avg' });
        if (t.kind === 'url') nb.widgets.push({ kind: 'url', name: t.name, metric: 'ms' });
        if (t.kind === 'web') nb.widgets.push({ kind: 'web', name: t.name, metric: 'load' });
      }
      (own ? mine : boards).push(nb); curId = nb.id; editing = act !== 'auto';
    } else if (act === 'add') {
      const [kind, ...rest] = $('bdTarget').value.split(':');
      if (b.widgets.length >= 24) return tell('그래프는 한 대시보드에 24개까지 넣을 수 있습니다.');
      b.widgets.push({ kind, name: rest.join(':'), metric: $('bdMetric').value, type: $('bdType').value === 'num' ? 'num' : 'line' });
    } else if (act === 'rm') b.widgets.splice(i, 1);
    else if (act === 'up') b.widgets.splice(i - 1, 0, b.widgets.splice(i, 1)[0]);
    else if (act === 'wide') b.widgets[i].wide = !b.widgets[i].wide;
    else if (act === 'del') { if (!(await askConfirm(`"${b.name}" 대시보드를 지울까요?\n${b.widgets.length ? `안에 넣어 둔 그래프 ${b.widgets.length}개의 구성이 함께 지워집니다. ` : ""}수집된 데이터는 그대로 남습니다.`, { title: '대시보드 지우기', ok: '지우기', danger: true }))) return; if (own) mine = mine.filter((x) => x !== b); else boards = boards.filter((x) => x !== b); curId = ''; editing = false; }
    if (!(await save(own))) return render();
    if (act === 'new' || act === 'auto' || act === 'newmine') curId = (own ? mine : boards).at(-1).id;
    render();
  });

  // ================= 보고서 =================
  const PERIODS = [['y', '어제'], ['d', '최근 24시간'], ['w', '최근 7일'], ['m', '최근 30일']];
  let rp = 'd';
  const rpRange = () => { const now = Date.now(), mid = new Date(new Date().setHours(0, 0, 0, 0)).getTime(); return rp === 'y' ? [mid - 86400000, mid] : [now - (rp === 'w' ? 7 : rp === 'm' ? 30 : 1) * 86400000, now]; };
  // 숫자뿐인 열은 자릿수를 견주기 쉽게 오른쪽으로 맞춘다
  const isNum = (c) => /^[!\s]*(1초에 )?[\d.,]+\s*[a-zA-Z%가-힣]*( \/ [\d.,]+\s*%?)?( 한도 \d+| · 최장 .*)?$/.test(String(c).replace(/<[^>]*>/g, '').trim());
  const tbl = (heads, rows) => { const r = heads.map((_, i) => (i > 0 && rows.every((x) => isNum(x[i])) ? ' class="r"' : '')); return `<table class="rules"><thead><tr>${heads.map((h, i) => `<th${r[i]}>${h}</th>`).join('')}</tr></thead><tbody>${rows.map((x) => `<tr>${x.map((c, i) => `<td${r[i]}>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`; };
  const sec = (title, note, body) => (body ? `<div class="panel" style="margin-top:10px"><h2>${title} <span class="note">${note}</span></h2>${body}</div>` : '');
  const st = (t) => { const d = new Date(t); return `${d.getMonth() + 1}월 ${d.getDate()}일 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const bad = (on, text) => (on ? `<span class="st warning">! ${text}</span>` : text);
  async function loadReport() {
    const el = $('reportBox');
    const [from, to] = rpRange(), want = rp;
    if (!el.innerHTML) el.innerHTML = '<div class="empty">보고서를 만드는 중…</div>';
    const res = await fetch(`/api/report?from=${from}&to=${to}`).catch(() => null);
    if (!showing('report') || want !== rp) return;
    if (!res || !res.ok) { el.innerHTML = `<div class="empty">${res && res.status === 403 ? '일부 대상만 볼 수 있는 계정에서는 전체를 합쳐 보여 주는 보고서를 볼 수 없습니다.' : '보고서를 만들지 못했습니다. 잠시 뒤 다시 시도해 주세요.'}</div>`; return; }
    const r = await res.json();
    if (want !== rp) return;
    const reqs = r.apps.reduce((a, x) => a + x.n, 0), errs = r.apps.reduce((a, x) => a + x.err, 0);
    const n = r.servers.length + r.apps.length + r.dbs.length + r.urls.length;
    el.innerHTML =
      `<div class="noprint" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:10px">${PERIODS.map(([k, l]) => `<button class="chip" data-rp="${k}" aria-pressed="${rp === k}">${l}</button>`).join('')}<span style="flex:1"></span>${admin() ? `<button class="btn" data-rpact="send" ${r.mailReady ? '' : 'disabled title="알림 설정에서 메일을 먼저 설정하세요"'}>지금 메일로 보내기</button>` : ''}<span class="note" id="rpMsg"></span></div>` +
      `<div class="verdict"><b>${st(r.from)} ~ ${st(r.to)}</b> · ${r.verdict.ok ? '<span class="st ok">✓ 큰 문제 없이 지나갔습니다</span>' : '<span class="st warning">! 확인이 필요한 일이 있었습니다</span>'}${r.verdict.worst.length ? ' — ' + r.verdict.worst.map(esc).join(' · ') : ''}</div>` +
      `<div class="row kpis" style="margin-top:10px">${kpiTiles([['살펴본 대상', n, '개', `서버 ${r.servers.length} · 앱 ${r.apps.length} · DB ${r.dbs.length} · URL ${r.urls.length}`], ['처리한 요청', Math.round(reqs).toLocaleString(), '건', '애플리케이션 전체'], ['에러율', reqs ? ((errs / reqs) * 100).toFixed(2) : '0', '%', `에러 ${Math.round(errs).toLocaleString()}건`, reqs && errs / reqs >= 0.05 ? 'warning' : undefined], ['알림', r.alerts.total, '건', `심각 ${r.alerts.by.critical || 0} · 경고 ${r.alerts.by.serious || 0} · 주의 ${r.alerts.by.warning || 0}`, r.alerts.by.critical ? 'critical' : undefined]])}</div>` +
      sec('애플리케이션', '요청을 얼마나 처리했고 얼마나 빨랐는지', r.apps.length && tbl(['이름', '요청 수', '평균 응답', '에러율', '가장 바쁠 때'], r.apps.map((a) => [`<b>${esc(a.name)}</b>`, Math.round(a.n).toLocaleString(), fmtMs(a.avg || 0), bad(a.errRate >= 5, a.errRate.toFixed(2) + '%'), `1초에 ${Math.round(a.peak)}건`]))) +
      sec('서버', '자원을 얼마나 썼는지', r.servers.length && tbl(['이름', '데이터가 온 시간', 'CPU 평균 / 최고', '메모리 평균 / 최고'], r.servers.map((s) => [`<b>${esc(s.name)}</b>`, bad(s.cover < 95, s.cover.toFixed(0) + '%'), `${s.cpu.toFixed(0)}% / ${s.cpuMax.toFixed(0)}%`, `${s.mem.toFixed(0)}% / ${s.memMax.toFixed(0)}%`]))) +
      sec('데이터베이스', '접속 · 느린 쿼리 · 락', r.dbs.length && tbl(['이름', '접속 수 평균 / 최고', '초당 트랜잭션', '느린 쿼리', '락 대기 최고'], r.dbs.map((d) => [`<b>${esc(d.name)}</b>`, `${d.conn.toFixed(0)} / ${d.connMax}${d.lim ? ` <span class="note">한도 ${d.lim}</span>` : ''}`, (d.tps || 0).toFixed(1), bad(d.slow > 0, `${d.slow}번${d.slow ? ' · 최장 ' + fmtMs(d.slowMax) : ''}`), bad(d.waitMax > 0, d.waitMax + '개')]))) +
      sec('URL', '밖에서 접속이 됐는지', r.urls.length && tbl(['이름', '접속 성공률', '평균 응답', '실패'], r.urls.map((u) => [`<b>${esc(u.name)}</b>`, bad(u.up < 99, u.up.toFixed(2) + '%'), fmtMs(u.ms || 0), u.fail + '번']))) +
      sec('시간을 가장 많이 쓴 SQL', '실행 횟수 × 걸린 시간이 큰 순서', r.slow.length && tbl(['애플리케이션', 'SQL', '실행', '평균', '가장 길게'], r.slow.map((s) => [esc(s.app), `<span class="mono" style="word-break:break-all">${esc(s.sql)}</span>`, Math.round(s.n).toLocaleString() + '번', fmtMs(s.avg), fmtMs(s.mx)]))) +
      sec('알림', r.alerts.top.length ? '많이 울린 대상: ' + r.alerts.top.map((t) => `${esc(t.name)} ${t.n}건`).join(' · ') : '', r.alerts.list.length ? tbl(['언제', '대상', '내용'], r.alerts.list.map((e) => [st(e.t), esc(e.tname || ''), `<span class="st ${e.level}">${e.level === 'critical' ? '✕' : '!'}</span> ${esc(e.title)} <span class="note">${esc(e.detail || '')}</span>`])) + (r.alerts.total > r.alerts.list.length ? `<div class="note">최근 ${r.alerts.list.length}건만 보여 줍니다 (전체 ${r.alerts.total}건).</div>` : '') : '<div class="empty">이 기간에는 알림이 없었습니다.</div>') +
      (n ? '' : '<div class="empty" style="margin-top:10px">이 기간에 저장된 데이터가 없습니다.</div>') +
      `<div class="panel noprint" style="margin-top:10px"><h2>정기 메일 <span class="note">정해 둔 시각에 보고서를 메일로 보냅니다 — 받는 주소는 "알림 설정"의 메일 설정을 씁니다</span></h2>` +
      (r.mailReady ? '' : '<div class="note" style="margin-bottom:6px">! 아직 메일이 설정되지 않았습니다. "알림 설정"에서 메일 서버와 받는 주소를 먼저 넣으세요.</div>') +
      `<div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center"><label><input type="checkbox" id="rpDaily" ${r.sched.daily ? 'checked' : ''} ${admin() ? '' : 'disabled'}> 매일 (어제 하루치)</label><label><input type="checkbox" id="rpWeekly" ${r.sched.weekly ? 'checked' : ''} ${admin() ? '' : 'disabled'}> 매주 월요일 (지난 7일치)</label><label><input type="checkbox" id="rpMonthly" ${r.sched.monthly ? 'checked' : ''} ${admin() ? '' : 'disabled'}> 매달 1일 (지난달)</label><label class="note">보내는 시각 <select class="inp" id="rpHour" ${admin() ? '' : 'disabled'}>${[...Array(24)].map((_, h) => `<option value="${h}" ${r.sched.hour === h ? 'selected' : ''}>${h}시</option>`).join('')}</select></label>${admin() ? '<button class="btn primary" data-rpact="sched">저장</button>' : '<span class="note">보기 전용 계정은 바꿀 수 없습니다</span>'}</div></div>`;
  }
  document.addEventListener('click', async (e) => {
    const p = e.target.closest('#reportBox [data-rp]');
    if (p) { rp = p.dataset.rp; return loadReport(); }
    const a = e.target.closest('#reportBox [data-rpact]');
    if (!a) return;
    if (a.dataset.rpact === 'print') return window.print();
    if (a.dataset.rpact === 'send') {
      const [from, to] = rpRange();
      $('rpMsg').textContent = '보내는 중…';
      const r = await postJson('/api/report-send', { from, to });
      $('rpMsg').textContent = r && r.ok ? '✓ 보냈습니다' : `✕ 보내지 못했습니다 (${(r && r.error) || '알 수 없는 오류'})`;
    }
    if (a.dataset.rpact === 'sched') {
      const r = await postJson('/api/reports', { daily: $('rpDaily').checked, weekly: $('rpWeekly').checked, monthly: $('rpMonthly').checked, hour: Number($('rpHour').value) });
      $('rpMsg').textContent = r && r.ok ? '✓ 정기 메일 설정을 저장했습니다' : '✕ 저장하지 못했습니다';
    }
  });

  let key = '', rangeKey = '';
  setInterval(async () => {
    const k = showing('boards') ? 'boards' : showing('report') ? 'report' : '';
    const rk = `${RANGE}:${FIXED ? FIXED.from + '-' + FIXED.to : ''}`;
    if (k === 'boards' && key === 'boards' && rk !== rangeKey) { rangeKey = rk; render(); }
    if (k === key) return;
    key = k; rangeKey = rk;
    if (k === 'boards') { await loadBoards(); render(); }
    if (k === 'report') { $('reportBox').innerHTML = ''; loadReport(); }
  }, 300);
  document.addEventListener('wide', () => { if (showing('boards')) render(); }); // Esc 로 크게 보기를 끝냈을 때 단추 글자도
  setInterval(() => { if (showing('boards') && !FIXED && !editing) refresh(); }, 10000);
})();
