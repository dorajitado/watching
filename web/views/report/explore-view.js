// "지표 탐색": 보고 싶은 대상과 지표를 직접 골라 한 그래프에 겹쳐 본다.
// 단위가 같은 것끼리 한 그래프에 모으고(축은 하나), 단위가 다르면 그래프를 따로 그린다.
(() => {
  'use strict';
  const MAX = 6;
  const COLORS = C.series;
  const MB = 1048576;
  // [이름, 단위, 값을 꺼내는 법, 어디서(h = 기간 지표, rt = 런타임, db, net), 알림 조건으로 만들 때의 지표 이름]
  const METRIC = {
    server: {
      cpu: ['CPU 사용률', '%', (r) => r.cpu, 'h', 'cpu'], mem: ['메모리 사용률', '%', (r) => r.mem, 'h', 'mem'], disk: ['디스크 사용률 (가장 많이 찬 것)', '%', (r) => r.disk, 'h', 'disk'],
      ioUtil: ['디스크가 바쁜 정도', '%', (r) => r.ioUtil, 'h', 'ioUtil'], us: ['CPU · 프로그램(user)', '%', (r) => r.us, 'h'], sy: ['CPU · 운영체제(system)', '%', (r) => r.sy, 'h'], wa: ['CPU · 디스크 대기(iowait)', '%', (r) => r.wa, 'h', 'wa'], st: ['CPU · 빼앗긴 시간(steal)', '%', (r) => r.st, 'h', 'st'], swap: ['스왑 사용률', '%', (r) => r.swap, 'h', 'swap'], cache: ['메모리 중 파일 캐시', '%', (r) => r.cache, 'h'],
      gpu: ['GPU 사용률', '%', (r) => r.gpu, 'h', 'gpu'], gpuMem: ['GPU 메모리 사용률', '%', (r) => r.gpuMem, 'h'],
      rx: ['네트워크 수신', 'KB/s', (r) => (r.rx == null ? null : r.rx / 1024), 'h', 'rx'], tx: ['네트워크 송신', 'KB/s', (r) => (r.tx == null ? null : r.tx / 1024), 'h', 'tx'],
    },
    app: {
      tps: ['초당 처리량', '건/초', (r) => r.tps, 'h', 'tps'], avg: ['평균 응답시간', 'ms', (r) => r.avg, 'h', 'avg'], errRate: ['에러율', '%', (r) => r.errRate, 'h', 'errRate'],
      active: ['처리 중인 요청', '건', (r) => r.active, 'h', 'active'],
      heap: ['힙 메모리 사용량', 'MB', (r) => (r.heap ? r.heap / MB : null), 'rt', 'heapMb'], rss: ['프로세스 메모리', 'MB', (r) => (r.rss ? r.rss / MB : null), 'rt'],
      lag: ['이벤트 루프 지연 (Node.js)', 'ms', (r) => r.lag, 'rt', 'lag'], gcMs: ['메모리 정리(GC)에 쓴 시간', 'ms/초', (r) => r.gcMs, 'rt'],
      pcpu: ['프로세스 CPU', '%', (r) => r.cpu, 'rt'], threads: ['스레드 수 (Java)', '개', (r) => r.threads, 'rt', 'threads'],
    },
    db: {
      conn: ['연결 수', '개', (r) => r.conn, 'db', 'conn'], dactive: ['실행 중인 세션', '개', (r) => r.active, 'db', 'active'], waiting: ['락을 기다리는 세션', '개', (r) => r.waiting, 'db', 'waiting'],
      dtps: ['초당 트랜잭션', '건/초', (r) => r.tps, 'db', 'tps'], qps: ['초당 쿼리', '건/초', (r) => r.qps, 'db', 'qps'], hit: ['캐시 적중률', '%', (r) => r.hit, 'db', 'hit'],
    },
    url: { ms: ['응답시간', 'ms', (r) => r.ms, 'h', 'ms'], up: ['접속 성공률', '%', (r) => r.up, 'h'] },
    web: {
      pv: ['페이지 보기 (1분당)', '회', (r) => r.pv, 'h', 'pv'], load: ['페이지 로딩 시간', 'ms', (r) => r.load, 'h', 'load'],
      err: ['화면 에러 (1분당)', '건', (r) => r.err, 'h', 'err'], ajaxAvg: ['서버 호출 평균', 'ms', (r) => r.ajaxAvg, 'h', 'ajaxAvg'],
    },
    net: { inBps: ['받는 양', 'Mbps', (r) => (r.inBps == null ? null : r.inBps / 1e6), 'net', 'inMbps'], outBps: ['보내는 양', 'Mbps', (r) => (r.outBps == null ? null : r.outBps / 1e6), 'net', 'outMbps'] },
  };
  // 미들웨어는 제품마다 지표가 다르다: 템플릿이 정한 그래프를 그대로 고를 수 있게 한다
  const mwOf = (c) => [c.title, c.unit, (r) => (r.v ? r.v[c.value] : null), 'mw'];
  const listOf = (kind, name) => (kind === 'mw' ? Object.fromEntries((((D.mws[name] || {}).charts) || []).map((c) => [c.value, mwOf(c)])) : METRIC[kind] || {});
  const metricOf = (s) => (s.kind === 'mw' ? listOf('mw', s.name)[s.metric] || mwOf({ value: s.metric, title: s.metric, unit: '' }) : (METRIC[s.kind] || {})[s.metric]);
  const has = (kind) => kind === 'mw' || !!METRIC[kind];
  const rowsOf = (x) => (Array.isArray(x) ? x : (x && (x.rows || x.points)) || []);
  const SRC = {
    mw: (s, p) => `/api/mw/${encodeURIComponent(s.name)}?from=${p.from}&to=${p.to}`,
    h: (s, p) => `/api/history?kind=${s.kind}&name=${encodeURIComponent(s.name)}&from=${p.from}&to=${p.to}`,
    rt: (s, p) => `/api/app/${encodeURIComponent(s.name)}/runtime?from=${p.from}&to=${p.to}`,
    db: (s, p) => `/api/db/${encodeURIComponent(s.name)}?from=${p.from}&to=${p.to}`,
    net: (s, p) => `/api/net/${encodeURIComponent(s.name)}?from=${p.from}&to=${p.to}`,
  };
  window.XM = { stats: (pts) => stats(pts), METRIC, SRC, listOf, metricOf, has, rowsOf }; // 내 대시보드도 같은 지표 목록을 쓴다
  const KEY = 'watching.explore';
  const def = metricOf;
  let list = [];
  try { list = JSON.parse(localStorage.getItem(KEY) || '[]').filter((s) => s && def(s) && typeof s.name === 'string').slice(0, MAX); } catch (e) { list = []; }
  // 색은 "몇 번째 줄인가"가 아니라 그 지표에 붙는다: 하나를 지워도 남은 것의 색이 바뀌지 않는다
  const slotOf = () => { for (let i = 0; i < MAX; i++) if (!list.some((s) => s.c === i)) return i; return 0; };
  list.forEach((s, i) => { if (!(s.c >= 0 && s.c < MAX) || list.findIndex((x) => x.c === s.c) !== i) { s.c = -1; s.c = slotOf(); } });
  const keep = () => { try { localStorage.setItem(KEY, JSON.stringify(list.map(({ kind, name, metric, c }) => ({ kind, name, metric, c })))); } catch (e) { /* 저장하지 못해도 화면은 그대로 쓴다 */ } };
  const idOf = (s) => `${s.kind}:${s.name}:${s.metric}`;
  const label = (s) => `${s.name} · ${def(s)[0]}`;
  const num = (v, u) => (v == null || !isFinite(v) ? '–' : u === 'ms' ? fmtMs(v) : `${Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)}${u === '%' ? '%' : ' ' + u}`);
  const period = () => { const to = FIXED ? FIXED.to : Date.now(); return { from: FIXED ? FIXED.from : to - (RANGE || LIVE_SPAN), to }; };
  let span = period(), data = new Map(), groups = [], hover = null;

  const stats = (pts) => {
    if (!pts || !pts.length) return null;
    return { ...sumCells(pts), last: pts[pts.length - 1].v, n: pts.length };
  };

  function draw(gi) {
    const grp = groups[gi], cv = document.getElementById(`exC${gi}`);
    if (!grp || !cv) return;
    const { g, w, h } = fit(cv);
    if (!w) return;
    const box = { L: 46, T: 8, R: 10, B: 20, w, h };
    const win = span.to - span.from;
    const all = grp.items.flatMap((s) => data.get(idOf(s)) || []);
    const pct = grp.unit === '%';
    const yMax = pct ? Math.max(100, niceCeil(Math.max(0, ...all.map((d) => d.v)))) : niceCeil(Math.max(1, ...all.map((d) => d.v)));
    const X = (t) => box.L + ((t - span.from) / win) * (w - box.L - box.R);
    const Y = (v) => box.T + (1 - Math.min(v, yMax) / yMax) * (h - box.T - box.B);
    drawFrame(g, box, span.to, yMax, (v) => (yMax >= 10 ? v.toFixed(0) : v.toFixed(1)), win);
    for (const s of grp.items) {
      const pts = data.get(idOf(s)) || [];
      if (!pts.length) continue;
      g.strokeStyle = COLORS[s.c]; g.lineWidth = 2; g.lineJoin = 'round';
      g.beginPath();
      // 기록이 끊긴 구간은 잇지 않는다 (없는 값을 있는 것처럼 보이게 하지 않는다)
      const gap = Math.max(win / 60, (pts.length > 1 ? (pts[pts.length - 1].t - pts[0].t) / (pts.length - 1) : win) * 4);
      pts.forEach((d, i) => (i && d.t - pts[i - 1].t <= gap ? g.lineTo(X(d.t), Y(d.v)) : g.moveTo(X(d.t), Y(d.v))));
      g.stroke();
      if (pts.length === 1) { g.fillStyle = COLORS[s.c]; g.beginPath(); g.arc(X(pts[0].t), Y(pts[0].v), 3, 0, 7); g.fill(); }
    }
    if (hover && hover.t >= span.from && hover.t <= span.to) {
      const x = X(hover.t);
      g.strokeStyle = C.axis; g.lineWidth = 1;
      g.beginPath(); g.moveTo(Math.round(x) + 0.5, box.T); g.lineTo(Math.round(x) + 0.5, h - box.B); g.stroke();
      for (const s of grp.items) {
        const p = near(data.get(idOf(s)), hover.t, win);
        if (!p) continue;
        g.fillStyle = COLORS[s.c]; g.strokeStyle = C.surface; g.lineWidth = 2;
        g.beginPath(); g.arc(X(p.t), Y(p.v), 4, 0, 7); g.fill(); g.stroke();
      }
    }
  }
  function near(pts, t, win) {
    if (!pts || !pts.length) return null;
    let best = pts[0];
    for (const p of pts) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
    return Math.abs(best.t - t) <= win / 30 ? best : null;
  }
  const redraw = () => groups.forEach((_, i) => draw(i));

  let gone = []; // 지워진 대상을 골라 두었던 것: 빈 그래프로 남겨 두지 않고 빼면서 알려 준다
  function dropGone() {
    if (!D.targets.size) return; // 아직 대상 목록을 받기 전
    const out = list.filter((s) => !D.targets.has(`${s.kind}:${s.name}`));
    if (!out.length) return;
    gone = [...new Set([...gone, ...out.map((s) => s.name)])];
    list = list.filter((s) => !out.includes(s));
    keep();
  }
  function render() {
    const el = $('exploreBox');
    if (!el) return;
    dropGone();
    const targets = [...D.targets.values()].filter((t) => has(t.kind)).sort((a, b) => (KIND[a.kind] + a.name).localeCompare(KIND[b.kind] + b.name));
    // 단위가 같은 지표끼리 한 그래프에 모은다
    groups = [];
    for (const s of list) { const u = def(s)[1]; let grp = groups.find((x) => x.unit === u); if (!grp) groups.push((grp = { unit: u, items: [] })); grp.items.push(s); }
    const full = list.length >= MAX;
    el.innerHTML =
      '<div class="verdict">보고 싶은 수치를 직접 골라 겹쳐 보는 곳입니다. 예: 느려진 시각에 서버 CPU와 DB 연결 수가 함께 올랐는지. 단위가 같은 것은 한 그래프에, 다른 것은 아래에 따로 그립니다.</div>' +
      (gone.length ? `<div class="lim">지워진 대상의 지표를 뺐습니다: ${gone.map(esc).join(', ')}</div>` : '') +
      `<div class="panel" style="margin-top:10px"><h2>무엇을 볼까요 <span class="note">${list.length} / ${MAX}개</span></h2>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <label class="note">대상 <select class="inp" id="exTarget" ${targets.length ? '' : 'disabled'}>${targets.map((t) => `<option value="${t.kind}:${esc(t.name)}">${KIND[t.kind]} · ${esc(t.name)}</option>`).join('')}</select></label>
          <label class="note">지표 <select class="inp" id="exMetric"></select></label>
          <button class="btn primary" data-ex="add" ${full || !targets.length ? 'disabled' : ''}>겹쳐 보기</button>
          ${full ? '<span class="note">한 번에 6개까지 겹칠 수 있습니다. 하나를 빼고 추가하세요.</span>' : ''}
          <span style="flex:1"></span>
          ${list.length ? '<button class="btn" data-ex="csv" title="지금 보이는 수치를 표 파일로 받습니다">CSV 로 받기</button><button class="btn" data-ex="clear">모두 빼기</button>' : ''}
        </div>
        <div class="note" style="margin-top:8px">${periodText()} · 기간을 바꾸려면 위쪽 "기간"을 누르세요</div>
      </div>` +
      (list.length
        ? groups.map((grp, gi) => `<div class="panel" style="margin-top:10px"><h2>${grp.items.length === 1 ? esc(label(grp.items[0])) : `${grp.items.length}개 지표`} <span class="note">단위 ${esc(grp.unit)}</span></h2>
            <div style="height:240px"><canvas id="exC${gi}" style="height:100%" aria-label="${esc(grp.items.map(label).join(', '))} 그래프"></canvas></div>${grp.items.length > 1 ? `<div class="legend">${grp.items.map((s) => `<span><i style="display:inline-block;width:12px;height:3px;border-radius:2px;background:${COLORS[s.c]}"></i>${esc(label(s))}</span>`).join('')}</div>` : ''}</div>`).join('') +
          `<div class="panel" style="margin-top:10px"><h2>이 기간의 수치</h2><div style="overflow-x:auto"><table><thead><tr><th>지표</th><th class="fit" style="text-align:right">지금</th><th class="fit" style="text-align:right">평균</th><th class="fit" style="text-align:right">최저</th><th class="fit" style="text-align:right">최고</th><th></th></tr></thead>
            <tbody id="exRows"></tbody></table></div></div>`
        : `<div class="empty" style="margin-top:10px">${targets.length ? `위에서 대상과 지표를 고르고 "겹쳐 보기"를 누르세요.<div class="quick" style="justify-content:center;margin-top:12px"><span class="note">바로 해 보기</span>${samples().map((x, i) => `<button class="chip" type="button" data-ex="sample" data-i="${i}">${esc(x[0])}</button>`).join('')}</div>` : '아직 지켜보는 대상이 없습니다. 먼저 대상을 추가하세요.'}</div>`);
    fillMetric();
    groups.forEach((_, gi) => {
      const cv = document.getElementById(`exC${gi}`);
      dragZoom(cv, () => ({ from: span.from, to: span.to, L: 46, R: 10, w: cv.clientWidth }));
      cv.addEventListener('mousemove', (e) => {
        const w = cv.getBoundingClientRect().width / zoomed(), win = span.to - span.from;
        hover = { t: span.from + Math.max(0, Math.min(1, (mouseAt(e).x - 46) / (w - 56))) * win };
        redraw();
        const lines = list.map((s) => { const pt = near(data.get(idOf(s)), hover.t, win); return pt ? `<span style="color:${COLORS[s.c]}">●</span> ${esc(label(s))} <b>${esc(num(pt.v, def(s)[1]))}</b>` : ''; }).filter(Boolean);
        if (lines.length) showTip(e, `<span class="k">${fmtPoint(hover.t, span.to - span.from)}</span><br>${lines.join('<br>')}`); else hideTip();
      });
      cv.addEventListener('mouseleave', () => { hover = null; hideTip(); redraw(); });
    });
    renderRows();
    redraw();
  }
  // 처음 온 사람이 바로 눌러 볼 조합. 지금 데이터가 오는 대상으로만 만든다
  function samples() {
    const live = [...D.targets.values()].filter(alive), sv = live.filter((t) => t.kind === 'server').slice(0, MAX), ap = live.find((t) => t.kind === 'app'), db = live.find((t) => t.kind === 'db');
    const of = (t, m) => ({ kind: t.kind, name: t.name, metric: m });
    const host = ap && sv.find((t) => t.name === ap.host || t.host === ap.host) || sv[0];
    return [
      sv.length > 1 && [`서버 ${sv.length}대의 CPU 견주기`, sv.map((t) => of(t, 'cpu'))],
      ap && [`${ap.name} 이 느려질 때 서버도 바빴나`, [of(ap, 'avg'), ...(host ? [of(host, 'cpu')] : []), ...(db ? [of(db, 'dactive')] : [])]],
      ap && [`${ap.name} 의 요청 수와 에러율`, [of(ap, 'tps'), of(ap, 'errRate')]],
      !ap && sv.length === 1 && [`${sv[0].name} 의 CPU 와 메모리`, [of(sv[0], 'cpu'), of(sv[0], 'mem')]],
    ].filter(Boolean);
  }
  function renderRows() {
    const tb = document.getElementById('exRows');
    if (!tb) return;
    const admin = typeof ME !== 'undefined' && ME && ME.role === 'admin';
    tb.innerHTML = list.map((s, i) => {
      const m = def(s), st = stats(data.get(idOf(s))), u = m[1];
      const gone = !D.targets.has(`${s.kind}:${s.name}`);
      const canRule = admin && m[4];
      return `<tr><td><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${COLORS[s.c]};margin-right:8px"></span><button class="chip" data-go="${s.kind}/${esc(s.name)}" title="이 대상의 화면으로">${KIND[s.kind]} · ${esc(s.name)}</button> ${esc(m[0])}${gone ? ' <span class="note">(지워진 대상)</span>' : ''}</td>
        ${st ? `<td class="fit" style="text-align:right"><b>${esc(num(st.last, u))}</b></td><td class="fit" style="text-align:right">${esc(num(st.avg, u))}</td><td class="fit" style="text-align:right">${esc(num(st.min, u))}${st.roughMin ? '<div class="note">칸 평균 가운데</div>' : ''}</td><td class="fit" style="text-align:right">${esc(num(st.max, u))}${st.roughMax ? '<div class="note">칸 평균 가운데</div>' : ''}</td>` : '<td colspan="4" class="note">이 기간에 기록이 없습니다</td>'}
        <td class="fit" style="text-align:right">${canRule && st ? `<button class="chip" data-ex="rule" data-i="${i}" title="이 지표가 기준을 넘으면 알리는 조건을 만듭니다">알림 만들기</button> ` : ''}<button class="chip" data-ex="del" data-i="${i}" aria-label="${esc(label(s))} 빼기">빼기</button></td></tr>`;
    }).join('');
  }
  function fillMetric() {
    const t = $('exTarget'), m = $('exMetric');
    if (!t || !m || !t.value) return;
    const kind = t.value.split(':')[0], name = t.value.slice(kind.length + 1);
    m.innerHTML = Object.entries(listOf(kind, name)).map(([k, v]) => `<option value="${k}" ${list.some((s) => s.kind === kind && s.name === name && s.metric === k) ? 'disabled' : ''}>${v[0]} (${v[1]})</option>`).join('');
    const first = [...m.options].find((o) => !o.disabled);
    if (first) m.value = first.value;
  }

  async function refresh() {
    if (!showing('explore')) return;
    const p = period(), mine = list.slice(), same = still();
    // 같은 주소는 한 번만 부른다 (한 대상의 지표 여러 개는 한 번의 조회로 온다)
    const urls = new Map();
    for (const s of mine) { const u = SRC[def(s)[3]](s, p); if (!urls.has(u)) urls.set(u, fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null)); }
    const got = new Map(await Promise.all([...urls].map(async ([u, pr]) => [u, await pr])));
    if (!same() || mine.length !== list.length || mine.some((s, i) => s !== list[i])) return; // 그 사이에 목록이 바뀌었다
    span = p;
    data = new Map(mine.map((s) => {
      const m = def(s), body = got.get(SRC[m[3]](s, p));
      const rows = rowsOf(body);
      return [idOf(s), rows.map((r) => cellOf(r, m[2])).filter((d) => d.v != null && isFinite(d.v))];
    }));
    renderRows();
    redraw();
  }

  function csv() {
    const ts = [...new Set(list.flatMap((s) => (data.get(idOf(s)) || []).map((d) => d.t)))].sort((a, b) => a - b);
    const maps = list.map((s) => new Map((data.get(idOf(s)) || []).map((d) => [d.t, d.v])));
    const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
    const out = [['시각', ...list.map((s) => `${label(s)} (${def(s)[1]})`)].map(q).join(',')];
    for (const t of ts) out.push([q(stamp(t)), ...maps.map((m) => (m.has(t) ? +m.get(t).toFixed(3) : ''))].join(','));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + out.join('\r\n')], { type: 'text/csv' }));
    a.download = `watching-${stamp(span.from).replace(/[: ]/g, '-')}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // 알림 조건으로: 알림 설정 화면의 "직접 만드는 조건" 칸을 채워서 보여 준다 (저장은 사용자가 누른다)
  function toRule(s) {
    const m = def(s), st = stats(data.get(idOf(s)));
    // 기준값: 이 기간 최고값보다 조금 높게 (지금 상태에서는 울리지 않는 값에서 시작)
    const base = st ? st.max * 1.1 : 0;
    window.newRule({ kind: s.kind, target: s.name, metric: m[4], value: m[1] === '%' ? Math.min(100, Math.ceil(base)) : base >= 10 ? Math.ceil(base) : +base.toFixed(1) },
      `"${label(s)}" 로 채웠습니다. 기준값은 이 기간 최고(${num(st ? st.max : null, m[1])})보다 조금 높게 넣었습니다. 확인하고 추가를 누르세요.`);
  }

  document.addEventListener('change', (e) => { if (e.target.id === 'exTarget') fillMetric(); });
  document.addEventListener('click', (e) => {
    const a = e.target.closest('#exploreBox [data-ex]');
    if (!a) return;
    e.preventDefault();
    const act = a.dataset.ex, i = Number(a.dataset.i);
    if (act === 'add') {
      const t = $('exTarget').value, kind = t.split(':')[0], name = t.slice(kind.length + 1), metric = $('exMetric').value;
      if (!listOf(kind, name)[metric] || list.length >= MAX || list.some((s) => s.kind === kind && s.name === name && s.metric === metric)) return;
      list.push({ kind, name, metric, c: slotOf() });
    } else if (act === 'del') list.splice(i, 1);
    else if (act === 'clear') list = [];
    else if (act === 'sample') { const x = samples()[i]; if (!x) return; list = []; for (const s of x[1].slice(0, MAX)) list.push({ ...s, c: slotOf() }); }
    else if (act === 'csv') return csv();
    else if (act === 'rule') return toRule(list[i]);
    keep(); render(); refresh();
  });

  // 다른 화면에서 "이 지표를 탐색에서 보기"로 넘어올 때 쓴다
  window.exploreAdd = (kind, name, metric) => {
    if (listOf(kind, name)[metric] && list.length < MAX && !list.some((s) => s.kind === kind && s.name === name && s.metric === metric)) { list.push({ kind, name, metric, c: slotOf() }); keep(); }
    go('explore', '');
  };

  let shown = false, rangeKey = '';
  setInterval(() => {
    const on = showing('explore');
    const rk = `${RANGE}:${FIXED ? FIXED.from + '-' + FIXED.to : ''}:${D.targets.size}`;
    if (on && (!shown || rk !== rangeKey)) { rangeKey = rk; render(); refresh(); }
    shown = on;
  }, 400);
  setInterval(() => { if (showing('explore') && !FIXED && !hover) refresh(); }, 5000);
  addEventListener('resize', () => { if (showing('explore')) redraw(); });
})();
