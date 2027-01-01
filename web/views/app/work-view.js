// 작업 추적: 로그의 작업 번호로 묶은 흐름. 목록 → 하나를 누르면 단계별 시간
(() => {
  const box = () => document.querySelector('[data-page="app-work"] .workBox');
  const HOUR = 3600000;
  let picked = '', showQuiet = false, last = null;
  const opened = new Set(); // 펼친 단계
  // 흐름을 읽는 데 도움이 안 되는 OTMM 의 부수 작업. 실패한 것은 언제나 보인다
  const QUIET = /^JMS 받기 (EventMessageBean|EventNotificationBean|RecentAccessTrackingBean|LogoutMessageListenerBean|WebSocketsEventNotificationBean|MessageBroadcastMDBean)$/;
  // 업무 단계 (OTMM · DMTS). 위에서부터 먼저 맞는 단계에 넣는다. after: 하위 작업이 시작된 뒤의 것만
  const SUB = /SubJobExecutor|SubmitTransformationJob|SubmitMediaAnalysisJob/;
  const STAGES = [
    { name: '업로드 요청', test: (s) => /\/jobs\/imports/.test(s.service) },
    { name: '변환', test: (s) => /^dmts-/.test(s.app) },
    { name: '하위 작업 실행', test: (s) => SUB.test(s.service) },
    { name: '결과 반영', test: (s) => /CallBack|Callback|AsyncTransformation|SubJobCompletion|ActivityCompletion/.test(s.service) },
    { name: '결과 반영', after: true, test: (s) => /RestartJob/.test(s.service) },
    { name: '가져오기', test: (s) => /JobExecutor|RestartJob/.test(s.service) },
  ];
  // otmm-127, otmm-130 → "otmm 127·130"
  const where = (apps) => {
    const by = new Map();
    for (const a of [...apps].sort()) { const m = /^(.*)-(\d+)$/.exec(a), k = m ? m[1] : a; if (!by.has(k)) by.set(k, []); if (m) by.get(k).push(m[2]); }
    return [...by].map(([k, n]) => (n.length ? `${k} ${n.join('·')}` : k)).join(', ');
  };
  // 단계로 묶는다. 같은 단계 안에서 한 서비스의 앞 · 뒤(하위 작업 전후)는 따로 나눈다. 규칙에 맞는 것이 없으면 '그 밖'
  function stagesOf(steps) {
    const subStart = Math.min(Infinity, ...steps.filter((s) => SUB.test(s.service)).flatMap((s) => s.items.map((x) => x.start)));
    const out = new Map();
    const put = (name, s, items) => {
      if (!items.length) return;
      if (!out.has(name)) out.set(name, { name, steps: [] });
      out.get(name).steps.push({ ...s, items });
    };
    for (const s of steps) {
      for (const [after, items] of [[false, s.items.filter((x) => x.start < subStart)], [true, s.items.filter((x) => x.start >= subStart)]]) {
        const st = STAGES.find((r) => (!r.after || after) && r.test(s));
        put(st ? st.name : '그 밖', s, items);
      }
    }
    return [...out.values()].map((g) => {
      const items = g.steps.flatMap((s) => s.items);
      return { ...g, items, apps: new Set(g.steps.map((s) => s.app)), start: Math.min(...items.map((x) => x.start)), end: Math.max(...items.map((x) => x.end)), bad: items.filter((x) => x.error) };
    }).sort((a, b) => a.start - b.start);
  }
  const STATUS = { done: ['ok', '✓ 완료'], running: ['', '… 진행 중'], check: ['warning', '! 확인 필요'], failed: ['critical', '✕ 실패'] };
  const badge = (j) => { const [cls, text] = STATUS[j.status] || STATUS.check; return `<span class="st ${cls}" title="${esc(j.reason)}">${text}</span>`; };
  // 실시간일 때는 5분으로는 작업이 거의 안 잡히므로 최근 1시간을 본다
  const period = () => (FIXED ? [FIXED.from, FIXED.to] : [Date.now() - (RANGE || HOUR), Date.now()]);
  const get = async (q) => { const r = await fetch(`/api/app/${encodeURIComponent(cur.name)}/work?${q}`).catch(() => null); return r && r.ok ? r.json().catch(() => null) : null; };

  async function load() {
    if (cur.kind !== 'app') return;
    const el = box(), name = cur.name, [from, to] = period();
    el.innerHTML = '<div class="empty">불러오는 중…</div>';
    const d = await get(`from=${from}&to=${to}`);
    if (cur.name !== name || cur.page !== 'work') return;
    if (!d) { el.innerHTML = '<div class="empty">불러오지 못했습니다. 수집 서버를 새 버전으로 다시 시작했는지 확인해 주세요.</div>'; return; }
    const when = !FIXED && !RANGE ? '최근 1시간' : '고른 기간';
    el.innerHTML = `<div class="note" style="margin-bottom:8px">로그에 찍힌 작업 번호로 묶었습니다 · ${when} · ${d.total}건${d.cut ? ' (로그가 많아 최근 것만 봤습니다)' : ''}</div>` +
      (d.jobs.length ? `<div class="workList"><table><thead><tr><th>작업 번호</th><th>시작</th><th>전체 시간</th><th>처리 건</th><th>거친 곳</th><th>상태</th></tr></thead><tbody>${d.jobs.map((j) =>
        `<tr data-job="${esc(j.id)}" tabindex="0"${j.id === picked ? ' class="sel"' : ''}><td><b>${esc(j.id)}</b></td><td>${fmtStamp(j.start)}</td><td>${fmtMs(j.elapsed)}</td><td>${j.count}</td><td>${j.apps.map(esc).join(', ')}</td><td>${badge(j)}${j.reason ? ` <span class="note">${esc(j.reason.slice(0, 60))}</span>` : ''}</td></tr>`).join('')}</tbody></table></div><div class="workOne"></div>`
        : '<div class="empty">이 기간에는 작업 번호가 찍힌 흐름이 없습니다. 위쪽 기간을 넓혀 보세요.</div>');
    if (d.jobs.some((j) => j.id === picked)) open1(picked);
    else if (picked) { el.insertAdjacentHTML('beforeend', '<div class="workOne"></div>'); open1(picked); }
  }

  async function open1(id) {
    picked = id;
    const el = box(), name = cur.name, [from, to] = period();
    el.querySelectorAll('tr[data-job]').forEach((r) => r.classList.toggle('sel', r.dataset.job === id));
    const d = await get(`from=${from}&to=${to}&id=${encodeURIComponent(id)}`);
    if (cur.name !== name || picked !== id) return;
    last = d;
    draw();
  }

  function draw() {
    const at = box().querySelector('.workOne'), d = last;
    if (!at) return;
    if (!d) { at.innerHTML = '<div class="empty">이 기간에서 그 작업 번호를 찾지 못했습니다.</div>'; return; }
    const span = Math.max(1, d.elapsed), pct = (v) => (v / span) * 100;
    const quiet = d.steps.filter((s) => QUIET.test(s.service) && !s.items.some((x) => x.error));
    const rows = showQuiet ? d.steps : d.steps.filter((s) => !quiet.includes(s));
    const bars = (items) => items.map((x) => `<i class="${x.error ? 'bad' : ''}" style="left:${pct(x.start - d.start).toFixed(2)}%;width:${pct(x.elapsed).toFixed(2)}%"></i>`).join('');
    const one = (s) => {
      const bad = s.items.filter((x) => x.error), go = bad[0] || s.items.reduce((a, x) => (x.elapsed > a.elapsed ? x : a));
      return `<button type="button" class="ws sub" data-tx="${esc(go.id)}" title="${esc(bad.length ? bad[0].error : '누르면 가장 오래 걸린 건을 엽니다')}"><span class="wa">${esc(s.app)}</span><span class="wn mono">${esc(s.service)}${s.items.length > 1 ? ` <b>×${s.items.length}</b>` : ''}</span><span class="wb">${bars(s.items)}</span><span class="wt">${bad.length ? '<span class="st critical">✕</span> ' : ''}${fmtMs(go.elapsed)}</span></button>`;
    };
    at.innerHTML = `<h2>작업 ${esc(d.id)} · ${badge(d)} <span class="note">전체 ${fmtMs(d.elapsed)} · ${fmtStamp(d.start)} 시작</span>` +
      (quiet.length ? ` <button type="button" class="chip" data-quiet aria-pressed="${showQuiet}">부수 작업 ${quiet.reduce((a, s) => a + s.items.length, 0)}건 ${showQuiet ? '숨기기' : '보기'}</button>` : '') + '</h2>' +
      (d.reason ? `<div class="note" style="margin-bottom:6px"><b>${esc(d.reason)}</b></div>` : '') +
      '<div class="note" style="margin-bottom:6px">단계를 누르면 그 안의 처리가 펼쳐집니다. 시간은 그 단계의 첫 처리가 시작해서 마지막이 끝날 때까지입니다.</div>' +
      `<div class="workSteps">${stagesOf(rows).map((g) => {
        const open = opened.has(g.name);
        return `<button type="button" class="ws stage" data-stage="${esc(g.name)}" aria-expanded="${open}" title="${esc(g.bad.length ? g.bad[0].error : '')}"><span class="wn"><b>${open ? '▼' : '▶'} ${esc(g.name)}</b> <span class="note">${g.items.length}건</span></span><span class="wa">${esc(where(g.apps))}</span><span class="wb">${bars(g.items)}</span><span class="wt">${g.bad.length ? '<span class="st critical">✕</span> ' : ''}${fmtMs(g.end - g.start)}</span></button>` +
          (open ? g.steps.map(one).join('') : '');
      }).join('')}</div>`;
  }

  document.addEventListener('click', (e) => {
    const inBox = e.target.closest('[data-page="app-work"] .workBox');
    if (!inBox) return;
    const row = e.target.closest('tr[data-job]'), step = e.target.closest('.ws[data-tx]'), stage = e.target.closest('[data-stage]');
    if (row) open1(row.dataset.job);
    else if (stage) { const n = stage.dataset.stage; if (!opened.delete(n)) opened.add(n); draw(); }
    else if (step) openDrawer([[step.dataset.tx, 0, 0, 1, '', 0, 0]], '요청 상세');
    else if (e.target.closest('[data-quiet]')) { showQuiet = !showQuiet; draw(); }
  });
  document.addEventListener('keydown', (e) => { const row = e.key === 'Enter' && e.target.closest && e.target.closest('tr[data-job]'); if (row) open1(row.dataset.job); });

  // show: 요청 상세의 "작업 전체 보기" 에서 그 작업을 골라 연다
  window.workView = { load, pick: (id) => { picked = id; } };
})();
