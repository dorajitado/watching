// 상황판(#/wall): 벽 모니터 · TV 에 띄워 두는 화면. 스크롤 없이 모든 대상을 한 화면에 넣고, 문제가 있는 것을 앞에 크게 색으로 보여 준다.
// 그리고 맨 위의 "화면" 단추: 밝기 · 글자 크기 · 상황판 · 전체 화면.
(() => {
  const RANK = { off: 0, critical: 0, serious: 1, warning: 2, unknown: 3, ok: 3, idle: 4 };
  const box = $('wallBox'), on = () => showing('wall');
  let lock = null, moved = 0;

  // 칸 크기: 남는 자리에 다 들어가면서 가장 크게. 너무 작아지면(글자를 못 읽으면) 정상인 것은 이름만 적은 줄로 줄인다.
  const GAP = 10, MIN_W = 150, MIN_H = 84;
  function grid(n, W, H) {
    let best = null;
    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols), w = (W - GAP * (cols - 1)) / cols, h = (H - GAP * (rows - 1)) / rows;
      const s = Math.min(w / 1.7, h, 300);
      if (w >= MIN_W && h >= MIN_H && (!best || s > best.s)) best = { cols, rows, s, h: Math.min(h, 300) };
    }
    return best;
  }
  const tile = ([t, h], s) => {
    const { nums } = cardData(t, h, true), lv = h.level === 'off' ? 'critical' : h.level, [k, v] = nums[0] || [];
    return `<div class="wt ${lv}${h.reasons.length ? ' has' : ''}" data-go="${t.kind}/${esc(t.name)}" style="--s:${s.toFixed(0)}px"><div class="wn"><b>${esc(nameOf(t))}</b>${badge(h)}</div>${
      h.reasons.length ? `<div class="why">${esc(h.reasons.join(' · '))}</div>` : ''}${
      k ? `<div class="wv"><b>${esc(v)}</b><span>${esc(k)}</span></div><div class="wm">${nums.slice(1).map(([a, b]) => `${esc(a)} <b>${esc(b)}</b>`).join(' · ')}</div>` : h.reasons.length ? '' : `<div class="wm">${KIND[t.kind]}</div>`}</div>`;
  };
  function draw() {
    if (!on()) return;
    const now = Date.now(), live = $('connDot').classList.contains('on');
    const all = [...D.targets.values()].filter((t) => (!window.PROJECT || (t.project || 'default') === window.PROJECT) && (!GROUP || metaOf(t).group === GROUP));
    const hs = all.map((t) => [t, health(t)]).sort((a, b) => RANK[a[1].level] - RANK[b[1].level] || KIND_ORDER.indexOf(a[0].kind) - KIND_ORDER.indexOf(b[0].kind) || nameOf(a[0]).localeCompare(nameOf(b[0])));
    const count = (...l) => hs.filter(([, h]) => l.includes(h.level)).length;
    const own = FIRING.list.filter((f) => !f.target).length, crit = count('off', 'critical'), ser = count('serious'), warn = count('warning'), ok = count('ok'), idle = count('idle');
    const say = !all.length ? ['idle', '지켜보는 대상이 없습니다'] : crit || ser || warn ? [crit ? 'critical' : ser ? 'serious' : 'warning', [crit && `심각 ${crit}`, ser && `경고 ${ser}`, warn && `주의 ${warn}`].filter(Boolean).join(' · ')] : !firingKnown() ? ['idle', '알림 상태를 확인하지 못함'] : own ? [worstOf(FIRING.list.map((f) => f.level)), `수집 서버 알림 ${own}`] : ['ok', '모두 정상'];
    const last = D.events.filter((e) => !GROUP || (e.target && metaOf(e.target).group === GROUP)).slice(-3).reverse();
    const time = new Date(now).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false }), day = new Date(now).toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' });
    if (!box.firstElementChild) box.innerHTML = '<div class="wtop"><div id="wSay"></div><div id="wCnt"></div><div class="wbtn"><button class="btn" type="button" data-wall="full">전체 화면</button><button class="btn" type="button" data-wall="close">상황판 닫기</button></div><div id="wClock"></div></div><div id="wCut" role="alert" hidden></div><div id="wGrid"></div><div id="wLast"></div>';
    $('wSay').className = 'w-' + say[0];
    $('wSay').textContent = say[1];
    $('wCnt').textContent = `${GROUP ? GROUP + ' · ' : ''}전체 ${all.length} · 정상 ${ok}${idle ? ` · 대기 ${idle}` : ''}${own ? ` · 수집 서버 알림 ${own}` : ''}`;
    $('wClock').innerHTML = `<b>${time}</b><span>${day}</span>`;
    // 값이 멈춘 화면을 정상으로 믿는 것이 상황판에서 가장 위험하다: 끊기면 크게 알린다
    $('wCut').hidden = live;
    if (!live) $('wCut').textContent = `수집 서버와 연결이 끊겼습니다. 아래 값은 ${new Date(cutAt || now).toLocaleTimeString('ko-KR', { hour12: false })} 의 것입니다.`;
    box.classList.toggle('stale', !live);
    $('wLast').innerHTML = last.length ? last.map((e) => { const [icon, label] = LEVEL[e.level] || LEVEL.warning; return `<div><span class="st ${esc(e.level)}">${icon} ${label}</span> <span class="note">${fmtWhen(e.t)}</span> ${e.target ? `<b>${esc(nameOf(e.target))}</b> · ` : ''}${esc(e.title)}${e.detail ? ` <span class="note">${esc(e.detail)}</span>` : ''}</div>`; }).join('') : '<div class="note">아직 알림이 없습니다</div>';
    const g = $('wGrid'), W = g.clientWidth, H = g.clientHeight;
    if (!W || !H || !hs.length) { g.innerHTML = ''; return; }
    let list = hs, rest = [], fitTo = grid(list.length, W, H);
    if (!fitTo) { // 다 못 넣으면 문제인 것은 칸으로, 나머지는 이름만
      const top = hs.filter(([, h]) => RANK[h.level] < 3), room = Math.max(1, Math.floor((W + GAP) / (MIN_W + GAP)) * Math.max(1, Math.floor((H * 0.55 + GAP) / (MIN_H + GAP))));
      list = top.slice(0, room); rest = [...top.slice(room), ...hs.filter(([, h]) => RANK[h.level] >= 3)];
      fitTo = list.length ? grid(list.length, W, H * (rest.length ? 0.55 : 1)) || { cols: Math.max(1, Math.floor((W + GAP) / (MIN_W + GAP))), s: MIN_H, h: MIN_H } : null;
    }
    g.innerHTML = (fitTo ? `<div class="wg" style="grid-template-columns:repeat(${fitTo.cols},minmax(0,1fr));grid-auto-rows:${Math.floor(fitTo.h)}px">${list.map((x) => tile(x, fitTo.s)).join('')}</div>` : '')
      + (rest.length ? `<div class="wrest">${rest.map(([t, h]) => `<span class="${h.level === 'off' ? 'critical' : h.level}" data-go="${t.kind}/${esc(t.name)}"><i class="hd ${h.level === 'off' ? 'critical' : h.level}">${LV[h.level][0]}</i>${esc(nameOf(t))}</span>`).join('')}</div>` : '');
    // 칸에 다 들어가지 않으면 무엇이 문제인지부터 남긴다: 덧붙인 값, 그래도 넘치면 큰 숫자를 뺀다 (겹치거나 잘린 숫자는 잘못 읽힌다)
    const over = (els) => els.filter((x) => x.scrollHeight > x.clientHeight + 1), tall = over([...g.querySelectorAll('.wt')]);
    for (const x of tall) x.classList.add('nom');
    for (const x of over(tall)) x.classList.add('nov');
    const r = g.querySelector('.wrest');
    if (r && r.scrollHeight > r.clientHeight + 2) { // 이름만으로도 넘치면 몇 개가 더 있는지는 알 수 있게
      const items = [...r.children], bottom = r.getBoundingClientRect().bottom;
      let cut = items.findIndex((x) => x.getBoundingClientRect().bottom > bottom + 1);
      if (cut > 0) { cut = Math.max(0, cut - 1); items.slice(cut).forEach((x) => x.remove()); r.insertAdjacentHTML('beforeend', `<span class="more">외 ${items.length - cut}개</span>`); }
    }
  }
  let cutAt = 0;
  setInterval(() => {
    const live = $('connDot').classList.contains('on');
    if (live) cutAt = 0; else if (!cutAt) cutAt = Date.now();
    if (!on()) return;
    box.classList.toggle('idle', Date.now() - moved > 4000); // 마우스를 안 쓰면 단추를 숨긴다
    draw();
  }, 1000);
  box.addEventListener('mousemove', () => { moved = Date.now(); box.classList.remove('idle'); });
  addEventListener('resize', draw);
  window.renderWall = draw;

  // 화면이 꺼지지 않게 한다 (브라우저가 허락할 때만)
  async function awake() {
    if (!on()) { if (lock) lock.release().catch(() => {}); lock = null; return; }
    if (document.visibilityState !== 'visible' || !navigator.wakeLock) return;
    try { lock = await navigator.wakeLock.request('screen'); } catch (e) { lock = null; }
  }
  document.addEventListener('visibilitychange', awake);
  document.addEventListener('page', () => {
    if (wide && pageId() !== 'boards') setWide(false); // 그래프를 눌러 다른 화면으로 가면 메뉴를 돌려준다
    document.body.classList.toggle('bare', on() || wide);
    if (on()) { moved = Date.now(); draw(); }
    awake();
  });

  // ---------- 전체 화면 ----------
  let wide = false; // 내 대시보드를 메뉴 없이 크게 보는 중. 전체 화면을 막아 둔 브라우저에서도 창 안에서 크게 본다
  const full = () => { const r = document.documentElement.requestFullscreen; return r ? r.call(document.documentElement).then(() => true, () => false) : Promise.resolve(false); };
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && wide) { wide = false; document.dispatchEvent(new CustomEvent('wide')); }
    document.body.classList.toggle('bare', on() || wide);
    const b = box.querySelector('[data-wall=full]');
    if (b) b.textContent = document.fullscreenElement ? '전체 화면 끝내기' : '전체 화면';
    draw(); redraw();
  });
  window.openWall = () => { full(); go('wall', ''); };
  function setWide(v) {
    if (v === wide) return;
    wide = v;
    document.body.classList.toggle('bare', on() || wide);
    if (v) full(); else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    redraw();
  }
  window.setWide = setWide;
  window.isWide = () => wide;
  const closeWall = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); go('home', ''); };
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-wall]');
    if (!b) return;
    if (b.dataset.wall === 'close') return closeWall();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else full();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || document.fullscreenElement || !$('quick').hidden) return;
    if (on()) closeWall();
    else if (wide) { setWide(false); document.dispatchEvent(new CustomEvent('wide')); }
  });

  // ---------- "화면" 단추 ----------
  const pop = $('lookPop'), btn = $('meName'); // "화면 설정"은 계정 메뉴 안에 있고, 열리는 자리는 계정 단추 아래다
  const seg = (name, now, list) => `<div class="seg" role="group">${list.map(([v, l]) => `<button type="button" data-${name}="${v}" aria-pressed="${String(v) === String(now)}">${l}</button>`).join('')}</div>`;
  function drawPop() {
    const l = window.look.get();
    pop.innerHTML = `<b>화면 밝기</b>${seg('theme', l.theme, [['dark', '어둡게'], ['light', '밝게'], ['auto', 'PC 설정대로']])}<b>글자 크기</b>${seg('size', l.size, [[1, '보통'], [1.15, '크게'], [1.3, '아주 크게']])}
      <button class="btn" type="button" data-lk="wall">상황판 열기</button><span class="note">모든 대상을 한 화면에 크게 띄웁니다. 벽 모니터 · TV 에 켜 두기 좋습니다.</span>`;
  }
  function show(v) {
    pop.hidden = !v;
    if (!v) return;
    drawPop();
    const r = btn.getBoundingClientRect(), z = window.look.zoom;
    pop.style.top = r.bottom / z + 8 + 'px';
    pop.style.left = Math.max(8, Math.min(r.left / z, innerWidth / z - pop.offsetWidth - 8)) + 'px';
  }
  $('lookBtn').addEventListener('click', () => show(true));
  pop.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.lk === 'wall') { show(false); return window.openWall(); }
    window.look.set(b.dataset.theme ? { theme: b.dataset.theme } : { size: Number(b.dataset.size) });
    show(true); // 크기가 바뀌면 자리도 바뀐다
    const same = pop.querySelector(b.dataset.theme ? `[data-theme="${b.dataset.theme}"]` : `[data-size="${b.dataset.size}"]`);
    if (same) same.focus();
  });
  document.addEventListener('mousedown', (e) => { if (!pop.hidden && !e.target.closest('#lookPop, #lookBtn')) show(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) { e.stopPropagation(); show(false); btn.focus(); } }, true);

  // 화면 모양이 바뀌면 그래프도 새 색 · 새 크기로 다시 그린다
  document.addEventListener('look', () => { loadColors(); scatterLegend(); renderSide(); renderPage(); redraw(); document.dispatchEvent(new CustomEvent('page', { detail: pageId() })); });

  window.QUICK_ACTS = [...(window.QUICK_ACTS || []),
    ['상황판 열기', '벽 모니터 tv 전체 화면 대형', () => window.openWall()],
    ['밝은 화면으로 바꾸기', '테마 라이트 모드 흰 배경 밝기', () => window.look.set({ theme: 'light' })],
    ['어두운 화면으로 바꾸기', '테마 다크 모드 검은 배경 밝기', () => window.look.set({ theme: 'dark' })],
    ['글자 크게 보기', '크기 확대 글씨 폰트', () => window.look.set({ size: 1.15 })],
    ['글자 크기 보통으로', '크기 원래대로 글씨 폰트', () => window.look.set({ size: 1 })],
  ];
})();
