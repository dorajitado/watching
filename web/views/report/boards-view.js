// "내 대시보드": 보고 싶은 그래프만 골라 한 화면에 모은다. (보고서는 report-view.js)
(() => {
  const admin = () => typeof ME !== 'undefined' && ME && ME.role === 'admin';
  const BASE = {
    server: { cpu: ['CPU 사용률', '%', 100], mem: ['메모리 사용률', '%', 100], rx: ['네트워크 수신', 'KB/s'], tx: ['네트워크 송신', 'KB/s'], gpu: ['GPU 사용률', '%', 100] },
    app: { tps: ['초당 요청', '건/초'], avg: ['평균 응답시간', 'ms'], err: ['에러 수', '건'] },
    url: { ms: ['응답시간', 'ms'], up: ['접속 성공률', '%', 100] },
    web: { pv: ['페이지 보기 (1분당)', '회'], load: ['페이지 로딩 시간', 'ms'], err: ['화면 에러 (1분당)', '건'], ajaxAvg: ['서버 호출 평균', 'ms'] },
  };
  // 지표 탐색과 같은 목록을 쓴다: [이름, 단위, 위쪽 끝, 값을 꺼내는 법, 어디서]
  const METRIC = {};
  for (const [k, m] of Object.entries(BASE)) METRIC[k] = Object.fromEntries(Object.entries(m).map(([n, d]) => [n, [d[0], d[1], d[2]]]));
  const learn = () => { if (!window.XM || learn.done) return; learn.done = 1; for (const [k, m] of Object.entries(window.XM.METRIC)) { METRIC[k] = METRIC[k] || {}; for (const [n, d] of Object.entries(m)) METRIC[k][n] = [d[0], d[1], d[1] === '%' ? 100 : undefined, d[2], d[3]]; } };
  // 미들웨어의 지표는 제품마다 다르다. 비율도 100% 를 넘을 수 있어(CPU 합계) 위쪽 끝을 묶지 않는다
  const mwM = (d) => [d[0], d[1], undefined, d[2], d[3]];
  const mOf = (w) => (w.kind === 'mw' ? mwM(window.XM.metricOf(w)) : METRIC[w.kind][w.metric]);
  const listOf = (kind, name) => (kind === 'mw' ? Object.fromEntries(Object.entries(window.XM.listOf('mw', name)).map(([k, d]) => [k, mwM(d)])) : METRIC[kind]);
  // 그래프가 아닌 칸
  const BLOCK = { alerts: ['최근 알림', '알림 기록', ''], states: ['대상 상태 한눈에', '전체 현황', ''], slowReq: ['느린 요청', '', 'app'], sqlTop: ['시간을 많이 쓴 SQL', '', 'app'], errTop: ['많이 난 에러', '', 'app'], note: ['메모', '', ''] };
  const val0 = (w, r) => (r[w.metric] == null ? null : (w.metric === 'rx' || w.metric === 'tx') ? r[w.metric] / 1024 : r[w.metric]);
  const show = (v, unit) => (v == null ? '–' : unit === 'ms' ? fmtMs(v) : `${v >= 100 || Number.isInteger(+v.toFixed(2)) ? v.toFixed(0) : v.toFixed(1)}${unit === '%' ? '%' : ' ' + unit}`);

  const val = (w, r) => { const m = mOf(w); return m[3] ? m[3](r) : val0(w, r); };
  const srcOf = (w, p) => { const m = mOf(w); return m[4] && window.XM ? window.XM.SRC[m[4]](w, p) : `/api/history?kind=${w.kind}&name=${encodeURIComponent(w.name)}&from=${p.from}&to=${p.to}`; };
  const bHead = (w) => `${esc(BLOCK[w.block][0])}${w.name ? ` <span class="note">${esc(w.name)}</span>` : ''}`;
  const none = (t) => `<div class="empty">${t}</div>`;
  async function fillBlock(w, el, p) {
    const app = w.name && encodeURIComponent(w.name), get = (u) => fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    let h = '';
    if (w.block === 'note') h = `<div style="white-space:pre-wrap;line-height:1.6">${esc(w.text || '') || '<span class="note">편집에서 내용을 적어 주세요</span>'}</div>`;
    if (w.block === 'states') {
      const rank = { critical: 0, serious: 1, off: 2, warning: 3, unknown: 4, idle: 4, ok: 5 }, all = [...D.targets.values()].map((t) => { const s = health(t) || {}; return { t, s: { level: s.level || s[0], text: s.text || (s.reasons || []).join(' · ') || s[1] } }; }), n = (k) => all.filter((x) => k.includes(x.s.level)).length;
      const badOnes = all.filter((x) => rank[x.s.level] < 4).sort((a, b) => rank[a.s.level] - rank[b.s.level]);
      h = `<div style="display:flex;gap:18px;margin-bottom:8px"><span class="st critical">✕ 심각 ${n(['critical'])}</span><span class="st serious">▲ 경고 ${n(['serious'])}</span>${n(['off']) ? `<span class="st off">– 연결 끊김 ${n(['off'])}</span>` : ''}<span class="st warning">! 주의 ${n(['warning'])}</span><span class="st ok">✓ 정상 ${n(['ok'])}</span>${n(['idle']) ? `<span class="note">대기 ${n(['idle'])}</span>` : ''}</div>` + (badOnes.length ? `<table class="rules"><tbody>${badOnes.slice(0, 8).map((x) => `<tr class="click" data-bgo="${esc(x.t.kind)}:${esc(x.t.name)}"><td><b>${esc(x.t.name)}</b> <span class="note">${KIND[x.t.kind]}</span></td><td><span class="st ${x.s.level}">${esc(x.s.text || '')}</span></td></tr>`).join('')}</tbody></table>${badOnes.length > 8 ? `<div class="note">외 ${badOnes.length - 8}곳</div>` : ''}` : `<div class="note">${firingKnown() ? '문제가 있는 대상이 없습니다' : '알림 상태를 확인하지 못했습니다'}</div>`);
    }
    if (w.block === 'alerts') { const r = await get('/api/events?limit=60'), l = ((r && (r.rows || r.list || r.events || r)) || []).map((e) => ({ ...e, tkind: e.tkind || (e.target && e.target.kind), tname: e.tname || (e.target && e.target.name) })).filter((e) => e.t >= p.from && e.t <= p.to).slice(0, 8); h = l.length ? `<table class="rules"><tbody>${l.map((e) => `<tr${e.tname ? ` class="click" data-bgo="${esc(e.tkind)}:${esc(e.tname)}"` : ''}><td class="fit note">${fmtStamp(e.t)}</td><td><span class="st ${esc(e.level === 'resolved' ? 'ok' : e.level)}">${e.level === 'resolved' || e.level === 'ok' ? '✓' : (LEVEL[e.level] || LEVEL.warning)[0]}</span> ${esc(e.title)}</td><td class="note">${esc(e.tname || '')}</td></tr>`).join('')}</tbody></table>` : none('이 기간에는 알림이 없습니다'); }
    if (w.block === 'slowReq') { const r = await get(`/api/app/${app}/tx?sort=slow&limit=8&from=${p.from}&to=${p.to}`), l = ((r && r.rows) || []).map((x) => (Array.isArray(x) ? { id: x[0], end: x[1], elapsed: x[2], error: x[3], service: x[4] } : x)); h = l.length ? `<table class="rules"><tbody>${l.map((x) => `<tr class="click" data-btx="${esc(x.id)}"><td class="fit note">${fmtStamp(x.end || x.t_end || x.t)}</td><td class="mono">${esc(x.service)}</td><td class="num">${fmtMs(x.elapsed)}</td><td class="fit">${x.error ? '<span class="st critical">✕ 실패</span>' : ''}</td></tr>`).join('')}</tbody></table>` : none('이 기간에 요청이 없습니다'); }
    if (w.block === 'sqlTop' || w.block === 'errTop') {
      const r = await get(`/api/app/${app}/stats?from=${p.from}&to=${p.to}`);
      if (w.block === 'sqlTop') { const l = ((r && r.sqls) || []).slice().sort((a, b) => b.total - a.total).slice(0, 6); h = l.length ? `<table class="rules"><tbody>${l.map((x) => `<tr><td class="mono" style="white-space:normal;overflow-wrap:anywhere;max-width:0;width:70%">${esc(String(x.sql).slice(0, 140))}</td><td class="num">${x.count.toLocaleString()}번</td><td class="num">${fmtMs(x.total / x.count)}</td></tr>`).join('')}</tbody></table>${((s) => (s ? `<div class="note">${s}</div>` : ''))(spanNote(r.span && r.span.m))}` : none('이 기간에 SQL 이 없습니다'); }
      else { const l = ((r && r.errors) || []).slice(0, 6); h = l.length ? `<table class="rules"><tbody>${l.map((x) => `<tr><td style="white-space:normal;overflow-wrap:anywhere">${esc(String(x.message || x.error || x.name).slice(0, 160))}</td><td class="num">${x.count}건</td></tr>`).join('')}</tbody></table>` : none('이 기간에 에러가 없습니다'); }
    }
    el.innerHTML = h;
  }

  // ================= 내 대시보드 =================
  // boards = 모두가 함께 보는 대시보드(관리자가 고침), mine = 나만 보는 대시보드(누구나 자기 것을 만들고 고침)
  let boards = null, mine = [], curId = '', editing = false, data = [], span = { from: 0, to: 0 }, draws = [];
  const allB = () => [...(boards || []), ...mine];
  const isMine = (b) => mine.includes(b);
  const canEdit = (b) => !!b && (isMine(b) || admin());
  const board = () => allB().find((b) => b.id === curId) || allB()[0];
  const period = () => { const to = FIXED ? FIXED.to : Date.now(); return { from: FIXED ? FIXED.from : to - (RANGE || LIVE_SPAN), to }; };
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
    learn();
    const b = board();
    const all = [...D.targets.values()].filter((t) => METRIC[t.kind] || t.kind === 'mw');
    if (!b) {
      el.innerHTML = '<div class="verdict">보고 싶은 그래프만 골라 한 화면에 모아 두는 곳입니다. 여러 서버의 CPU, 여러 서비스의 응답시간을 나란히 놓고 볼 수 있습니다.</div>' +
        (admin() ? `<div class="panel" style="margin-top:10px"><h2>어떻게 시작할까요?</h2><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" data-bd="auto" ${all.length ? '' : 'disabled'}>추천 구성으로 시작 <span class="note">— 지금 있는 대상 ${all.length}개의 핵심 그래프</span></button><button class="btn" data-bd="new">빈 대시보드 만들기</button><button class="btn" data-bd="newmine">나만 보는 대시보드 만들기</button></div></div>` : '<div class="panel" style="margin-top:10px"><div class="note" style="margin-bottom:8px">함께 보는 대시보드는 아직 없습니다. 나만 보는 대시보드는 직접 만들 수 있습니다.</div><button class="btn primary" data-bd="newmine">나만 보는 대시보드 만들기</button></div>');
      return;
    }
    curId = b.id;
    el.innerHTML =
      `<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">${allB().map((x) => `<button class="chip" data-bd="open" data-id="${x.id}" aria-pressed="${x.id === b.id}" title="${isMine(x) ? '나만 보는 대시보드' : '모두가 함께 보는 대시보드'}">${esc(x.name)}${isMine(x) ? ' <span class="note">· 나만</span>' : ''}</button>`).join('')}` +
      (admin() ? '<button class="chip" data-bd="new" title="모두가 함께 보는 대시보드">＋ 새 대시보드</button>' : '') + '<button class="chip" data-bd="newmine" title="다른 사람에게는 보이지 않습니다">＋ 나만 보는 대시보드</button><span style="flex:1"></span><button class="chip" data-bd="full" title="메뉴 없이 그래프만 크게 봅니다. Esc 를 누르면 돌아옵니다" aria-pressed="' + window.isWide() + '">' + (window.isWide() ? '크게 보기 끝내기' : '크게 보기') + '</button>' + (canEdit(b) ? `<button class="chip" data-bd="edit" aria-pressed="${editing}">${editing ? '편집 끝내기' : '편집'}</button>` : '') + '</div>' +
      `<div class="note" style="margin:8px 0">${periodText()} · 그래프 제목을 누르면 그 대상의 화면으로 갑니다${FIXED ? '' : ' · 10초마다 새로 고침'}</div>` +
      (editing ? `<div class="panel" style="margin-bottom:10px"><h2>이 대시보드 고치기</h2><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <label class="note">이름 <input class="inp" id="bdName" value="${esc(b.name)}" maxlength="40" style="width:200px"></label>
        <label class="note">대상 <select class="inp" id="bdTarget">${all.map((t) => `<option value="${t.kind}:${esc(t.name)}">${KIND[t.kind]} · ${esc(t.name)}</option>`).join('')}</select></label>
        <label class="note">무엇을 <select class="inp" id="bdMetric"></select></label>
        <label class="note">모양 <select class="inp" id="bdType"><option value="line">그래프 (시간에 따른 변화)</option><option value="num">숫자 (지금 값을 크게)</option></select></label>
        <button class="btn primary" data-bd="add">추가</button>
        <label class="note" style="margin-left:14px">목록 · 메모 칸 <select class="inp" id="bdBlock">${Object.entries(BLOCK).map(([k, v]) => `<option value="${k}">${v[0]}${v[2] ? ' (위에서 고른 애플리케이션)' : ''}</option>`).join('')}</select></label><button class="btn" data-bd="addblock">넣기</button><span class="note">칸을 끌어다 놓으면 순서가 바뀝니다</span><span style="flex:1"></span><button class="btn" data-bd="del">이 대시보드 지우기</button></div></div>` : '') +
      (b.widgets.length
        ? `<div class="row c2">${b.widgets.map((w, i) => { if (w.block) return blockBox(b, w, i); const m = mOf(w); const gone = !D.targets.has(`${w.kind}:${w.name}`); return `<div class="panel bdW" data-w="${i}"${editing ? ' draggable="true"' : ''}${w.wide ? ' style="grid-column:1/-1"' : ''}><h2><a href="#" data-bd="go" data-i="${i}" style="color:inherit;text-decoration:none"><b>${esc(w.name)}</b> · ${m[0]}</a> <span class="note">${m[1]}${gone ? ' · 지금은 없는 대상' : ''}</span><span style="float:right;display:flex;gap:6px;align-items:center">${w.type === 'num' ? '' : `<b class="bdNow" data-i="${i}">–</b>`}${editing ? `<button class="chip" data-bd="wide" data-i="${i}" title="가로로 넓게">${w.wide ? '좁게' : '넓게'}</button><button class="chip" data-bd="up" data-i="${i}" title="앞으로 옮기기" ${i ? '' : 'disabled'}>←</button><button class="chip" data-bd="rm" data-i="${i}" title="이 그래프 빼기">✕</button>` : ''}</span></h2>${w.type === 'num' ? `<div class="bdNum" data-i="${i}" style="padding:6px 0 2px"><div style="font-size:34px;font-weight:700;line-height:1.1" class="bdBig">–</div><div class="note bdSub" style="margin-top:4px">기록을 불러오는 중</div></div>` : `<canvas class="line" id="bdC${i}"></canvas>`}</div>`; }).join('')}</div>`
        : `<div class="empty">아직 그래프가 없습니다.${admin() ? ' "편집"을 누르고 대상과 지표를 골라 추가하세요.' : ''}</div>`);
    b.widgets.forEach((w, i) => {
      if (w.type === 'num' || w.block) return;
      const m = mOf(w);
      lineChart(`bdC${i}`, () => (data[i] || []), { own: () => ({ from: span.from, to: span.to, past: true }), max: m[2], min: m[2] ? undefined : w.metric === 'avg' || w.metric === 'ms' || w.metric === 'load' || w.metric === 'ajaxAvg' ? 100 : 5, fmt: (v) => v.toFixed(0), tip: (v) => show(v, m[1]) });
      draws.push(charts[charts.length - 1]);
    });
    if (editing && !canEdit(b)) editing = false;
    if (editing) fillMetric();
    refresh();
  }
  const blockBox = (b, w, i) => `<div class="panel bdW" data-w="${i}"${editing ? ' draggable="true"' : ''}${w.wide ? ' style="grid-column:1/-1"' : ''}><h2>${bHead(w)}${editing ? `<span class="tools"><button class="chip" data-bd="wide" data-i="${i}">${w.wide ? '좁게' : '넓게'}</button>${i ? `<button class="chip" data-bd="up" data-i="${i}">앞으로</button>` : ''}${w.block === 'note' ? `<button class="chip" data-bd="memo" data-i="${i}">내용 고치기</button>` : ''}<button class="chip" data-bd="rm" data-i="${i}">빼기</button></span>` : ''}</h2><div class="bdBlk" data-i="${i}"><div class="note">불러오는 중…</div></div></div>`;
  function fillMetric() {
    const t = $('bdTarget'), m = $('bdMetric');
    if (!t || !m || !t.value) return;
    const kind = t.value.split(':')[0];
    m.innerHTML = Object.entries(listOf(kind, t.value.slice(kind.length + 1))).map(([k, v]) => `<option value="${k}">${v[0]} (${v[1]})</option>`).join('');
  }
  async function refresh() {
    const b = board();
    if (!b || !showing('boards')) return;
    const same = still(() => b.widgets.map((w) => w.kind + w.name + (w.metric || w.block)));
    const p = period();
    document.querySelectorAll('#boardsBox .bdBlk').forEach((el) => { const w = b.widgets[Number(el.dataset.i)]; if (w && w.block) fillBlock(w, el, p); });
    // 같은 대상의 지표 여러 개는 한 번만 불러온다
    const once = new Map(), pull = (u) => { if (!once.has(u)) once.set(u, fetch(u).then((r) => (r.ok ? r.json() : [])).then((x) => window.XM.rowsOf(x)).catch(() => [])); return once.get(u); };
    const rows = await Promise.all(b.widgets.map((w) => (w.block ? [] : pull(srcOf(w, p)))));
    if (board() !== b || !same()) return;
    span = p;
    data = rows.map((list, i) => (Array.isArray(list) ? list : []).map((r) => cellOf(r, (x) => val(b.widgets[i], x))).filter((d) => d.v != null && isFinite(d.v)));
    document.querySelectorAll('#boardsBox .bdNow').forEach((n) => { const i = Number(n.dataset.i), w = b.widgets[i], last = (data[i] || []).at(-1); n.textContent = last ? show(last.v, mOf(w)[1]) : '값 없음'; });
    // 숫자 칸: 지금 값을 크게, 아래에 이 기간의 평균과 최고
    document.querySelectorAll('#boardsBox .bdNum').forEach((n) => {
      const i = Number(n.dataset.i), w = b.widgets[i], u = mOf(w)[1], list = data[i] || [], last = list.at(-1);
      n.querySelector('.bdBig').textContent = last ? show(last.v, u) : '–';
      n.querySelector('.bdSub').textContent = list.length ? ((st) => `이 기간 평균 ${show(st.avg, u)} · ${st.roughMax ? '칸 평균의 ' : ''}최고 ${show(st.max, u)}`)(window.XM.stats(list)) : '이 기간에 잰 값이 없습니다';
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
  document.addEventListener('click', (e) => {
    const g = e.target.closest('#boardsBox [data-bgo]'), x = e.target.closest('#boardsBox [data-btx]');
    if (g && !editing) { const [k, ...r] = g.dataset.bgo.split(':'); if (D.targets.has(g.dataset.bgo)) go(k, r.join(':'), MENUS[k][0][0]); }
    if (x && !editing) { const row = x; fetch('/api/tx/' + encodeURIComponent(row.dataset.btx)).then((r) => (r.ok ? r.json() : null)).then((t) => { if (t) openDrawer([[t.id, t.end, t.elapsed, t.error ? 1 : 0, t.service, t.sqlTime, t.apiTime]], '느린 요청'); else tell('이 요청의 상세는 보관 기간이 지났습니다'); }); }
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
    } else if (act === 'addblock') {
      if (b.widgets.length >= 24) return tell('칸은 한 대시보드에 24개까지 넣을 수 있습니다.');
      const k = $('bdBlock').value, nw = { block: k };
      if (BLOCK[k][2]) { const [kind, ...rest] = ($('bdTarget').value || '').split(':'); if (kind !== 'app') return tell('이 칸은 애플리케이션의 것입니다. 왼쪽 "대상"에서 애플리케이션을 먼저 골라 주세요.'); nw.name = rest.join(':'); nw.kind = 'app'; }
      if (k === 'note') { const t = await askConfirm('대시보드를 보는 사람에게 남길 말을 적습니다. 예: 담당자 연락처, 장애 때 먼저 볼 것', { title: '메모', ok: '넣기', input: { label: '내용', value: '', max: 1000 } }); if (!t) return; nw.text = t; }
      b.widgets.push(nw);
    } else if (act === 'memo') { const t = await askConfirm('', { title: '메모 고치기', ok: '저장', input: { label: '내용', value: b.widgets[i].text || '', max: 1000 } }); if (!t) return; b.widgets[i].text = t;
    } else if (act === 'rm') b.widgets.splice(i, 1);
    else if (act === 'up') b.widgets.splice(i - 1, 0, b.widgets.splice(i, 1)[0]);
    else if (act === 'wide') b.widgets[i].wide = !b.widgets[i].wide;
    else if (act === 'del') { if (!(await askConfirm(`"${b.name}" 대시보드를 지울까요?\n${b.widgets.length ? `안에 넣어 둔 그래프 ${b.widgets.length}개의 구성이 함께 지워집니다. ` : ""}수집된 데이터는 그대로 남습니다.`, { title: '대시보드 지우기', ok: '지우기', danger: true }))) return; if (own) mine = mine.filter((x) => x !== b); else boards = boards.filter((x) => x !== b); curId = ''; editing = false; }
    if (!(await save(own))) return render();
    if (act === 'new' || act === 'auto' || act === 'newmine') curId = (own ? mine : boards).at(-1).id;
    render();
  });

  let key = '', rangeKey = '';
  setInterval(async () => {
    const k = showing('boards') ? 'boards' : '';
    const rk = `${RANGE}:${FIXED ? FIXED.from + '-' + FIXED.to : ''}`;
    if (k === 'boards' && key === 'boards' && rk !== rangeKey) { rangeKey = rk; render(); }
    if (k === key) return;
    key = k; rangeKey = rk;
    if (k === 'boards') { await loadBoards(); render(); }
  }, 300);
  document.addEventListener('wide', () => { if (showing('boards')) render(); }); // Esc 로 크게 보기를 끝냈을 때 단추 글자도
  setInterval(() => { if (showing('boards') && !FIXED && !editing) refresh(); }, 10000);
})();
