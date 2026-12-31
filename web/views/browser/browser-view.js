// 브라우저 대상의 화면: 한눈에 보기 · 방문 · 페이지 · 서버 호출 · 화면 에러
// 숫자와 순위는 수집 서버의 요약(/api/web/<이름>/summary)에서, 추이 그래프는 5초마다 오는 실시간 값에서 그린다.
// 브라우저가 보낸 글자(주소·에러 메시지·사용자 아이디 등)는 누구나 보낼 수 있는 값이므로 화면에 넣을 때 모두 esc() 를 거친다.
(function () {
  const W = () => curData('web');
  let S = null; // 지금 대상의 요약
  let sFor = ''; // S 가 어느 대상의 것인지
  // 방문 메뉴의 상태
  const V = { only: '', q: '', sort: 'recent', page: 0, data: null, sid: '', detail: null, forName: '' };

  const period = () => (FIXED || RANGE ? '선택한 기간' : '최근 5분');
  const query = () => {
    if (FIXED) return `from=${FIXED.from}&to=${FIXED.to}`;
    const to = Date.now();
    return `from=${to - (RANGE || WINDOW)}&to=${to}`;
  };
  const api = (path) => fetch(`/api/web/${encodeURIComponent(cur.name)}/${path}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  // 구글이 정한 "사용자 체감 지표" 기준: 좋음 / 보통 / 나쁨
  const rate = (v, good, poor) => (v <= good ? 'ok' : v <= poor ? 'warning' : 'critical');
  const RATE = { ok: '좋음', warning: '보통', critical: '나쁨' };
  const sec = (ms) => (ms >= 1000 ? [(ms / 1000).toFixed(2), 's'] : [Math.round(ms), 'ms']);
  const dur = (ms) => {
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s}초` : s < 3600 ? `${Math.floor(s / 60)}분 ${s % 60}초` : `${Math.floor(s / 3600)}시간 ${Math.floor((s % 3600) / 60)}분`;
  };
  const rk = (key, no, title, bar, sub, big, unit, body, mono = true) =>
    `<details class="rk" data-k="${esc(key)}"><summary><span class="no">${no}</span><div><div class="t${mono ? ' mono' : ''}">${title}</div>${bar}<div class="s">${sub}</div></div><div class="v"><b>${big}</b><span>${unit}</span></div><span class="arrow">›</span></summary><div class="body">${body}</div></details>`;
  const fact = (k, v) => `<div><span>${k}</span><b>${v}</b></div>`;
  const barOf = (ratio, color) => `<div class="trk"><div class="stack" style="width:${Math.max(1, ratio * 100)}%"><i style="flex:1;background:${color}"></i></div></div>`;
  const fold = (rows, n, what) => rows.slice(0, n).join('') + (rows.length > n ? `<details class="more"><summary>나머지 ${rows.length - n}개 ${what} 더 보기</summary>${rows.slice(n).join('')}</details>` : '');
  const chips = (pairs) => pairs.map(([k, n]) => `<span class="mono">${esc(k)}</span> ${n}번`).join(' · ');
  const KIND_ERR = { js: '스크립트 에러', promise: '처리되지 않은 실패 (Promise)', resource: '파일을 불러오지 못함' };
  const NET = { '4g': '빠름 (4g급)', '3g': '보통 (3g급)', '2g': '느림 (2g급)', 'slow-2g': '매우 느림' };
  const RES_KIND = { img: '그림', script: '스크립트', link: '스타일·글꼴', css: '스타일 안의 파일', iframe: '끼워 넣은 화면', video: '영상', audio: '소리' };

  // 로딩 시간이 어디에 쓰였나: 단계가 차례로 이어지는 모양 (시작 위치 = 앞 단계가 끝난 때)
  const PHASES = [
    ['접속 준비', '주소 찾기 · 서버와 연결 · 보안 연결'],
    ['서버 응답 대기', '요청을 보내고 서버가 첫 응답을 줄 때까지 (서버가 느리면 여기가 길어집니다)'],
    ['내려받기', '페이지 내용을 받아 오는 시간'],
    ['화면 구성', '받은 내용을 읽고 스크립트를 실행해 화면을 만드는 시간'],
    ['나머지 파일', '그림 · 글꼴 등 나머지 파일을 받아 마무리하는 시간'],
  ];
  function phaseRows(ph) {
    if (!ph) return '<div class="note">새로 연 화면이 없어 아직 값이 없습니다 (주소만 바뀌는 화면 전환에는 로딩 단계가 없습니다)</div>';
    const total = Math.max(1, ph.reduce((a, b) => a + b, 0));
    const big = ph.indexOf(Math.max(...ph));
    let at = 0;
    return ph.map((v, i) => {
      const row = `<div class="wph" title="${esc(PHASES[i][1])}"><span>${PHASES[i][0]}${i === big ? ' <span class="note">◀ 가장 김</span>' : ''}</span><div class="wft"><i style="margin-left:${(at / total) * 100}%;width:${Math.max(0.6, (v / total) * 100)}%"></i></div><b>${fmtMs(v)}</b><span class="note">${Math.round((v / total) * 100)}%</span></div>`;
      at += v;
      return row;
    }).join('');
  }

  async function loadWeb(force) {
    if (cur.kind !== 'web') return;
    if (showing('web-visits')) return loadVisits(force);
    if (showing('web-paths') || showing('web-releases') || showing('web-settings')) return window.loadWebExtra(force);
    // 펼쳐 놓고 읽는 중이면 자동 갱신으로 접히지 않게 둔다
    if (!force && document.querySelector('.page.on .rk[open]')) return;
    const name = cur.name, same = still(() => cur.page);
    const res = await api(`summary?${query()}`);
    if (!res || !same()) return;
    S = res;
    sFor = name;
    renderWeb();
  }
  setInterval(() => { if (!FIXED) loadWeb(false); }, 5000);

  // ---------- 한눈에 보기 ----------
  function renderDash(d) {
    const t = d.totals, v = d.visit;
    const live = W().stats.at(-1) || {};
    const failRate = t.ajax ? (t.ajaxFail / t.ajax) * 100 : 0;
    const [lv, lu] = sec(t.load);
    const [av, au] = sec(t.ajaxAvg);
    $('wKpis').innerHTML = kpiTiles([
      ['지금 접속 중', live.users || 0, '곳', '화면을 열어 두고 있는 브라우저 탭 수'],
      ['방문', v.count, '곳', `${period()} · 화면을 ${t.pv}번 엶`],
      ['페이지 로딩 시간', t.loads ? lv : '–', t.loads ? lu : '', t.loads ? `평균 · 4번 중 3번은 ${fmtMs(t.loadP75)} 안에 끝남` : '새로 연 화면이 아직 없음', t.loads ? over(t.load, rule('web', 'load')) : undefined],
      ['화면 에러', t.errors, '건', t.errors ? `방문 ${t.sessions}곳 중 ${t.errSessions}곳에서 발생` : '없음', t.errors ? (live.err >= rule('web', 'jsErr') ? 'warning' : undefined) : 'ok'],
      ['서버 호출 응답시간', t.ajax ? av : '–', t.ajax ? au : '', t.ajax ? `평균 · ${t.ajax}건` : '서버 호출 없음'],
      ['서버 호출 실패', t.ajax ? failRate.toFixed(1) : '–', t.ajax ? '%' : '', t.ajax ? `${t.ajax}건 중 ${t.ajaxFail}건` : '', t.ajax >= 10 ? over(failRate, rule('web', 'ajaxFail')) : undefined], // 알림과 같은 조건: 10건 이상일 때만 판정
    ]);
    // 사용자 체감 지표
    const lcpLv = rate(t.lcp, 2500, 4000), inpLv = rate(t.inp, 200, 500), clsLv = rate(t.cls, 0.1, 0.25);
    const vital = (title, has, value, unit, lvl, what, good) =>
      `<div class="panel kpi${has && lvl !== 'ok' ? ' lv-' + lvl : ''}"><h2>${title}${has ? `<span class="st ${lvl}">${LV[lvl][0]} ${RATE[lvl]}</span>` : ''}</h2><div class="v">${has ? value : '–'}<small>${has ? unit : ''}</small></div><div class="s">${what}<br>${has ? `좋음 기준: ${good}` : '아직 측정된 값이 없습니다'}</div></div>`;
    $('wVitals').innerHTML =
      vital('첫 내용이 보일 때까지 <span class="note">FCP</span>', t.fcp > 0, ...sec(t.fcp), rate(t.fcp, 1800, 3000), '빈 화면에서 무엇이라도 보이기까지 기다린 시간', '1.8초 이하') +
      vital('서버의 첫 응답 <span class="note">TTFB</span>', t.ttfbP75 > 0, ...sec(t.ttfbP75), rate(t.ttfbP75, 800, 1800), '주소를 연 뒤 서버가 첫 글자를 보내기까지 걸린 시간', '0.8초 이하') +
      vital('가장 큰 내용이 보일 때까지 <span class="note">LCP</span>', t.lcp > 0, ...sec(t.lcp), lcpLv, '화면의 주요 내용이 뜨기까지 기다린 시간', '2.5초 이하') +
      vital('누른 뒤 반응할 때까지 <span class="note">INP</span>', t.inpN > 0, Math.round(t.inp), 'ms', inpLv, '버튼을 누르거나 입력했을 때 화면이 반응하는 데 걸린 시간', '200ms 이하') +
      vital('화면이 갑자기 밀린 정도 <span class="note">CLS</span>', t.pv > 0, t.cls.toFixed(3), '', clsLv, '읽는 중에 내용이 밀려 잘못 누르게 되는 정도 (0이면 전혀 없음)', '0.1 이하');
    drawVitals(d);
    $('wRageP').hidden = !d.rage.length;
    $('wRage').innerHTML = d.rage.length ? `<table class="rules"><thead><tr><th>누른 것</th><th>화면</th><th class="num">방문</th><th class="num">횟수</th><th class="fit">마지막</th></tr></thead><tbody>${d.rage.slice(0, 8).map((r) => `<tr class="click" data-sid="${esc(r.sid)}" tabindex="0"><td>${esc(r.name)}</td><td class="mono">${esc(r.page)}</td><td class="num">${r.sessions}곳</td><td class="num">${r.count}번</td><td class="fit">${fmtStamp(r.last)}</td></tr>`).join('')}</tbody></table>` : '';
    // 먼저 볼 곳
    const slow = d.pages.filter((p) => p.loads).sort((a, b) => b.load - a.load)[0];
    const todo = [];
    if (d.errors[0]) todo.push(['errors', `가장 많이 난 화면 에러 (${d.errors[0].count}건)`, d.errors[0].message]);
    const fresh = d.errors.filter((e) => (e.first && e.first >= d.from && !e.state) || e.state === 'again');
    if (fresh.length) todo.unshift(['errors', `새로 생겼거나 다시 난 에러 (${fresh.length}가지)`, fresh[0].message]);
    if (d.ajax[0]) todo.push(['ajax', `시간을 가장 많이 쓴 서버 호출 (평균 ${fmtMs(d.ajax[0].avg)}${d.ajax[0].fail ? ` · 실패 ${d.ajax[0].fail}건` : ''})`, d.ajax[0].name]);
    if (slow) todo.push(['pages', `가장 느리게 열린 페이지 (로딩 평균 ${fmtMs(slow.load)})`, slow.page]);
    if (t.errSessions) todo.push(['visits', `에러를 겪은 방문 (${t.errSessions}곳)`, '그 사람이 무엇을 누르다 에러가 났는지 순서대로 봅니다']);
    $('wTodo').innerHTML = todo.length
      ? todo.map(([page, label, what]) => `<div class="wline" data-wgo="${page}" role="button" tabindex="0"><div><div class="note">${esc(label)}</div><div class="${page === 'visits' ? '' : 'mono '}wcut">${esc(what)}</div></div><span class="note">보러 가기 →</span></div>`).join('')
      : '<div class="empty">아직 받은 데이터가 없습니다</div>';
    $('wPhases').innerHTML = phaseRows(d.phases) + (d.phases && d.blocked >= 50 ? `<div class="note" style="margin-top:8px">화면이 굳어 있던 시간: 페이지당 평균 <b>${fmtMs(d.blocked)}</b> (스크립트가 오래 돌아 누르기·스크롤이 먹지 않은 시간)</div>` : '');
    // 누가, 어떻게 들어왔나
    $('wVisit').innerHTML = v.count
      ? fact('방문', `${v.count}곳`) + fact('처음 온 방문 / 다시 온 방문', `${v.newV} / ${v.retV}`) + fact('로그인한 사용자', v.users ? `${v.users}명` : '없음') + fact('평균 머문 시간', dur(v.avgDur)) + fact('방문당 본 화면', `${v.avgPages.toFixed(1)}개`) + fact('한 화면만 보고 나감', `${Math.round(v.bounce)}%`)
      : '';
    const envBlock = (title, list, label) => {
      if (!list || !list.length) return '';
      const sum = Math.max(1, list.reduce((a, [, n]) => a + n, 0));
      return `<div><div class="note" style="margin-bottom:6px">${title}</div>${list.map(([k, n]) => `<div class="wenv"><span title="${esc(k)}">${esc(label ? label(k) : k)}</span>${barOf(n / sum, C.blue)}<b>${Math.round((n / sum) * 100)}%</b></div>`).join('')}</div>`;
    };
    const e = d.env;
    const geoKnown = (e.geo || []).some(([k]) => k !== '-');
    $('wEnv').innerHTML = ((geoKnown ? envBlock('접속 지역 (IP 주소 기준)', e.geo, geoLabel) : '') + envBlock('브라우저 (버전)', e.browser) + envBlock('운영체제', e.os) + envBlock('기기', e.device) + envBlock('화면 크기', e.screen) + envBlock('어디서 들어왔나', e.ref) + envBlock('기기의 시간대', e.tz) + envBlock('통신 상태', e.net, (k) => NET[k] || k) + envBlock('언어', e.lang) + envBlock('배포 버전', e.rel)) || '<div class="note">아직 방문이 없습니다</div>';
    $('wEvents').innerHTML = eventLines(targetEvents('web', cur.name, 8));
    $('wPeriod').textContent = `${period()} · ${fmtStamp(d.from)} ~ ${fmtStamp(d.to)}${d.capped ? ' · 기록이 많아 최근 3만 건만 집계' : ''}`;
  }

  // 체감 지표의 추이: 칸마다 "4번 중 3번이 이 값 안쪽"인 값
  const VT = { lcp: ['가장 큰 내용 (LCP)', 2500, (v) => fmtMs(v)], fcp: ['첫 내용 (FCP)', 1800, (v) => fmtMs(v)], inp: ['누른 뒤 반응 (INP)', 200, (v) => fmtMs(v)], cls: ['화면 밀림 (CLS)', 0.1, (v) => v.toFixed(3)] };
  let vt = 'lcp';
  function drawVitals(d) {
    $('wVtPick').innerHTML = Object.entries(VT).map(([k, [n]]) => `<button class="chip" type="button" data-vt="${k}" aria-pressed="${vt === k}">${n}</button>`).join('');
    const has = d.vitals.filter((x) => x[vt] != null).length;
    $('wVtNote').textContent = has ? `${VT[vt][0]} · ${d.step >= 60000 ? Math.round(d.step / 60000) + '분' : d.step / 1000 + '초'}마다 · 점선이 "좋음" 기준` : '이 기간에는 잰 값이 없습니다';
  }
  const kb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : Math.round(n) + ' B');
  const AF = { sort: 'total', only: '', q: '' }, EF = { only: '', q: '' };
  const chipSet = (attr, list, now) => list.map(([k, t]) => `<button class="chip" type="button" ${attr}="${k}" aria-pressed="${now === k}">${t}</button>`).join('');
  const APH = [['연결 · 기다림', '주소 찾기, 서버와 연결, 차례 기다리기'], ['서버가 처리', '요청을 보내고 첫 응답이 올 때까지. 네트워크를 오가는 시간도 들어 있습니다'], ['응답 받기', '응답 내용을 내려받는 시간']];
  const ajaxPhases = (ph) => { const sum = Math.max(1, ph.reduce((a, b) => a + b, 0)); let at = 0; return ph.map((v, i) => { const h = `<div class="wph" title="${APH[i][1]}"><span>${APH[i][0]}</span><div class="wft"><i style="margin-left:${(at / sum) * 100}%;width:${Math.max(0.6, (v / sum) * 100)}%"></i></div><b>${fmtMs(v)}</b></div>`; at += v; return h; }).join(''); };

  // ---------- 페이지 ----------
  function renderPages(d) {
    const top = Math.max(1, ...d.pages.map((p) => p.views));
    const slow = d.pages.filter((p) => p.loads).sort((a, b) => b.load - a.load)[0];
    const most = d.pages[0];
    $('wPagesVerdict').innerHTML = most
      ? `${period()} 동안 화면을 <b>${d.totals.pv}번</b> 열었고, 가장 많이 본 페이지는 <b class="mono">${esc(most.page)}</b> (${most.views}번)입니다.` +
        (slow ? `<br>가장 느리게 열린 페이지는 <b class="mono">${esc(slow.page)}</b> 로, 로딩에 평균 <b>${fmtMs(slow.load)}</b> 걸렸습니다.` : '<br>새로 연 화면이 없어 로딩 시간은 아직 없습니다 (주소만 바뀌는 화면 전환은 로딩 시간이 없습니다).')
      : '';
    $('wPages').innerHTML = d.pages.length
      ? fold(d.pages.map((p, i) => {
          const sub = `${p.views}번 열림${p.loads ? ` · 로딩 평균 ${fmtMs(p.load)}` : ' · 화면 전환만'}${p.ajax ? ` · 서버 호출 ${p.ajax}건 (평균 ${fmtMs(p.ajaxAvg)})` : ''}${p.errors ? ` · <span class="st critical">✕ 화면 에러 ${p.errors}건</span>` : ''}`;
          const body =
            `<div class="facts">${fact('열린 횟수', p.views + '번') + fact('그중 새로 연 횟수', p.loads + '번') + fact('로딩 평균', p.loads ? fmtMs(p.load) : '–') + fact('서버의 첫 응답 (TTFB)', p.ttfb ? fmtMs(p.ttfb) : '–') + fact('첫 내용이 보일 때까지 (FCP)', p.fcp ? fmtMs(p.fcp) : '–') + fact('가장 큰 내용이 보일 때까지 (LCP)', p.lcp ? fmtMs(p.lcp) : '–') + fact('누른 뒤 반응 (INP)', p.inp ? fmtMs(p.inp) : '–') + fact('화면 밀림 (CLS)', p.cls.toFixed(3)) + fact('불러온 파일', p.ph ? `${Math.round(p.resN)}개 · ${Math.round(p.resKb)}KB` : '–') + fact('화면이 굳은 시간', p.ph ? fmtMs(p.blocked) : '–') + fact('서버 호출', p.ajax ? `${p.ajax}건 · 실패 ${p.ajaxFail}건` : '없음') + fact('화면 에러', p.errors + '건')}</div>` +
            (p.ph ? `<div><div class="note" style="margin-bottom:6px">로딩 시간은 어디에 쓰였나</div>${phaseRows(p.ph)}</div>` : '') +
            (p.res.length ? `<div><div class="note" style="margin-bottom:4px">오래 걸린 파일 <span class="note">이 페이지가 불러온 그림 · 스크립트 · 스타일 중 느린 순</span></div><div class="scroll" style="max-height:260px"><table><thead><tr><th>파일</th><th>종류</th><th class="num">걸린 시간</th><th class="num">크기</th></tr></thead><tbody>${p.res.map((r) => `<tr><td class="mono">${esc(r.n)}</td><td class="fit">${esc(RES_KIND[r.k] || r.k || '–')}</td><td class="num">${fmtMs(r.ms)}</td><td class="num">${r.kb ? r.kb + 'KB' : '–'}</td></tr>`).join('')}</tbody></table></div></div>` : '') +
            `<div class="wlist" data-type="page" data-item="${esc(p.page)}"></div>`;
          return rk(p.page, i + 1, esc(p.page), barOf(p.views / top, C.blue), sub, p.loads ? fmtMs(p.load) : '–', '로딩 평균', body);
        }), 8, '페이지')
      : '<div class="empty">이 기간에 열린 페이지가 없습니다</div>';
  }

  // ---------- 서버 호출 ----------
  function renderAjax(d) {
    const top = Math.max(1, ...d.ajax.map((a) => a.total));
    const a0 = d.ajax[0];
    const worst = [...d.ajax].sort((a, b) => b.fail - a.fail)[0];
    $('wAjaxVerdict').innerHTML = a0
      ? `${period()} 동안 화면에서 서버를 <b>${d.totals.ajax}번</b> 불렀고, 평균 <b>${fmtMs(d.totals.ajaxAvg)}</b> 만에 응답을 받았습니다. 시간을 가장 많이 쓴 호출은 <b class="mono">${esc(a0.name)}</b> (평균 ${fmtMs(a0.avg)})입니다.` +
        (worst && worst.fail ? `<br>실패가 가장 많은 호출은 <b class="mono">${esc(worst.name)}</b> 로, ${worst.count}번 중 <b>${worst.fail}번</b> 실패했습니다.` : '<br><span class="st ok">✓</span> 실패한 호출이 없습니다.')
      : '';
    $('wAjF').innerHTML = chipSet('data-ajs', [['total', '시간을 많이 쓴 순'], ['avg', '평균이 느린 순'], ['count', '많이 부른 순'], ['fail', '실패 많은 순'], ['size', '큰 순']], AF.sort) + chipSet('data-ajo', [['fail', '실패한 것만']], AF.only);
    const rows = d.ajax.filter((a) => (!AF.only || a.fail) && (!AF.q || a.name.toLowerCase().includes(AF.q))).sort((x, y) => (y[AF.sort] || 0) - (x[AF.sort] || 0));
    const topOf = Math.max(1e-9, ...rows.map((a) => a[AF.sort] || 0));
    $('wAjax').innerHTML = rows.length
      ? fold(rows.map((a, i) => {
          const sub = `${a.count}번 호출 · 평균 ${fmtMs(a.avg)} · 가장 느릴 때 ${fmtMs(a.max)}${a.size ? ` · 응답 ${kb(a.size)}` : ''}${a.fail ? ` · <span class="st critical">✕ 실패 ${a.fail}건</span>` : ' · 실패 없음'}`;
          const body =
            `<div class="facts">${fact('호출 수', a.count + '번') + fact('평균', fmtMs(a.avg)) + fact('대부분의 호출 (95%)이 이 안에 끝남', fmtMs(a.p95)) + fact('가장 느렸던 호출', fmtMs(a.max)) + fact('실패', a.fail + '건') + fact('응답 코드', a.status.map(([s, n]) => `${s || '응답 없음'} × ${n}`).join(' · ')) + (a.size == null ? '' : fact('응답 크기 (평균 / 최대)', `${kb(a.size)} / ${kb(a.sizeMax)}`)) + (a.cached ? fact('브라우저가 저장해 둔 답을 씀', a.cached + '번') : '')}</div>` +
            (a.ph ? `<div><div class="note" style="margin-bottom:6px">어디에 시간이 쓰였나 <span class="note">평균</span></div>${ajaxPhases(a.ph)}</div>` : '<div class="note">단계별 시간은 아직 없습니다 (다른 주소의 서버는 응답에 Timing-Allow-Origin 을 적어 줘야 브라우저가 알려 줍니다)</div>') +
            `<div class="note">부른 화면: ${chips(a.pages)}</div>` +
            `<div class="wlist" data-type="ajax" data-item="${esc(a.name)}"></div>`;
          return rk(a.name, i + 1, esc(a.name), barOf((a[AF.sort] || 0) / topOf, a.fail ? C.crit : C.orange), sub, fmtMs(a.avg), '평균', body);
        }), 8, '호출')
      : `<div class="empty">${d.ajax.length ? '조건에 맞는 호출이 없습니다' : '이 기간에 서버 호출이 없습니다'}</div>`;
  }

  // ---------- 화면 에러 ----------
  const CRUMB = { page: '화면', click: '누름', rage: '연달아 누름', custom: '기록', ajax: '서버 호출', ajaxFail: '호출 실패', error: '에러' };
  function renderErrors(d) {
    const top = Math.max(1, ...d.errors.map((e) => e.count));
    const t = d.totals;
    $('wErrVerdict').innerHTML = d.errors.length
      ? `${period()} 동안 화면 에러가 <b>${t.errors}건</b> 났고, 종류는 <b>${d.errors.length}가지</b>입니다. 방문 ${t.sessions}곳 중 <b>${t.errSessions}곳</b>이 에러를 겪었습니다. 가장 많은 것은 <b>${esc(d.errors[0].message)}</b> (${d.errors[0].count}건)입니다.`
      : `<span class="st ok">✓</span> ${period()} 동안 화면 에러가 없습니다 (화면을 연 횟수 ${t.pv}번).`;
    const isNew = (e) => e.first && e.first >= d.from && !e.state, cls = (e) => (e.state === 'again' ? 'again' : e.state === 'done' ? 'done' : e.state === 'hide' ? 'hide' : isNew(e) ? 'new' : '');
    const cnt = (k) => d.errors.filter((e) => cls(e) === k).length;
    $('wErF').innerHTML = chipSet('data-ero', [['', '볼 것'], ['new', `새로 생김 ${cnt('new')}`], ['again', `해결 후 다시 남 ${cnt('again')}`], ['done', `해결함 ${cnt('done')}`], ['hide', `무시함 ${cnt('hide')}`]], EF.only);
    const TAG = { new: '<span class="st warning">! 새로 생김</span> ', again: '<span class="st critical">✕ 해결 후 다시 남</span> ', done: '<span class="st ok">✓ 해결함</span> ', hide: '<span class="st idle">무시함</span> ' };
    const list = d.errors.filter((e) => (EF.only ? cls(e) === EF.only : !['done', 'hide'].includes(cls(e))) && (!EF.q || [e.message, ...e.pages.map((x) => x[0]), ...e.browsers.map((x) => x[0]), ...e.oss.map((x) => x[0])].join(' ').toLowerCase().includes(EF.q)));
    const spk = (b) => { const m = Math.max(1, ...b); return `<span class="spk" title="기간 안에서 언제 많이 났는지">${b.map((v) => `<i class="${v ? '' : 'z'}" style="height:${v ? Math.max(12, (v / m) * 100) : 4}%"></i>`).join('')}</span>`; };
    $('wErrors').innerHTML = list.length
      ? list.map((e, i) => {
          const at = e.orig && e.orig.frames.find((f) => f.o);
          const sub = `${TAG[cls(e)] || ''}${KIND_ERR[e.kind] || '에러'} · 방문 ${e.sessions}곳에서 발생 · 마지막 ${fmtStamp(e.last)}${at ? ` · <span class="mono">${esc(at.o.file)}:${at.o.line}</span>` : ''}`;
          const where = e.src ? `${e.src}${e.line ? ` ${e.line}번째 줄${e.col ? ` ${e.col}번째 글자` : ''}` : ''}` : '';
          const crumbs = (e.crumbs || []).slice().reverse();
          const body =
            `<div class="facts">${fact('발생', e.count + '건') + fact('겪은 방문', e.sessions + '곳') + fact('처음 발생', e.first ? fmtStamp(e.first) + (e.firstRel ? ` (버전 ${esc(e.firstRel)})` : '') : '–') + fact('마지막 발생', fmtStamp(e.last)) + fact('종류', KIND_ERR[e.kind] || '에러')}</div>` +
            `<div class="note">언제 났나 ${spk(e.bars)} <span class="note">왼쪽이 ${fmtStamp(d.from)}</span></div>` +
            `<div class="note">난 화면: ${chips(e.pages)}</div><div class="note">브라우저: ${chips(e.browsers)} · 운영체제: ${chips(e.oss)}${e.rels.length ? ` · 배포 버전: ${chips(e.rels)}` : ''}</div>` +
            (isAdmin() ? `<div class="quick">${e.state === 'done' || e.state === 'hide' ? '<button class="chip" type="button" data-erm="">표시 풀기</button>' : '<button class="chip" type="button" data-erm="done">✓ 해결함으로 표시</button><button class="chip" type="button" data-erm="hide">무시하기</button>'}${e.stateAt ? `<span class="note">${esc(e.stateBy)} · ${fmtStamp(e.stateAt)}</span>` : '<span class="note">해결함으로 표시한 뒤 또 나면 "다시 남"으로 맨 앞에 알려 드립니다</span>'}</div>` : '') +
            (where ? `<div class="note">난 곳: <span class="mono">${esc(where)}</span></div>` : '') +
            (crumbs.length ? `<div><div class="note" style="margin-bottom:4px">에러 직전에 한 일 <span class="note">가장 최근에 난 한 건 기준 · 위가 에러에 가까운 쪽</span></div><div class="tl">${crumbs.map((c) => `<div class="tlr k-${esc(c.k)}"><span class="tlt">${c.ago < 1000 ? '바로 직전' : dur(c.ago) + ' 전'}</span><span class="tlk">${CRUMB[c.k] || '기타'}</span><div class="tlx mono">${esc(c.n)}</div><span></span></div>`).join('')}</div></div>` : '') +
            (e.orig ? origView(e.orig, e.stack) : e.stack ? `<div class="note">어디서 났는지 (스택)</div><pre class="sqlfull" style="margin:0">${esc(e.stack)}</pre>${mapHint(e.stack)}` : '<div class="note">스택 정보가 없습니다 (파일을 못 불러온 경우나, 다른 사이트의 스크립트에서 난 에러는 브라우저가 내용을 알려 주지 않습니다)</div>') +
            `<div class="wlist" data-type="error" data-item="${esc(e.message)}"></div>`;
          return rk(e.message, i + 1, esc(e.message), barOf(e.count / top, C.crit), sub, e.count + '건', `전체의 ${Math.round((e.count / Math.max(1, t.errors)) * 100)}%`, body, false);
        }).join('')
      : `<div class="empty">${d.errors.length ? (EF.only || EF.q ? '조건에 맞는 에러가 없습니다' : '볼 에러가 없습니다. 모두 해결했거나 무시하기로 한 것입니다') : '이 기간에 화면 에러가 없습니다'}</div>`;
  }

  // ---------- 방문 (목록 ↔ 한 건의 흐름) ----------
  // 접속 지역: 수집 서버가 IP 를 나라(도시)로 바꿔 준 값. 'KR|Seoul' · 'LAN'(내부망) · '-'(알 수 없음)
  let regionNames = null;
  const countryName = (cc) => {
    if (cc === 'LAN') return '내부망';
    if (!cc || cc === '-') return '알 수 없음';
    try { regionNames = regionNames || new Intl.DisplayNames(['ko'], { type: 'region' }); return regionNames.of(cc) || cc; } catch { return cc; }
  };
  const geoLabel = (key) => { const [cc, city] = String(key || '-').split('|'); return countryName(cc) + (city ? ' · ' + city : ''); };
  const geoOf = (s) => (s.cc ? geoLabel(s.cc + (s.city ? '|' + s.city : '')) : '');
  window.watchingGeoLabel = geoLabel;
  const who = (s) => (s.user ? `<b>${esc(s.user)}</b>` : '<span class="note">로그인 안 함</span>');
  const SORTS = { recent: '최근 순', long: '오래 머문 순', errors: '에러 많은 순', pages: '많이 본 순' };
  async function loadVisits(force) {
    if (cur.kind !== 'web') return;
    if (V.forName !== cur.name) { Object.assign(V, { only: '', q: '', cc: '', sort: 'recent', page: 0, data: null, sid: '', detail: null, forName: cur.name }); $('wVisQ').value = ''; }
    const span = `${RANGE}|${FIXED ? FIXED.from : ''}`;
    if (V.span !== span) { V.span = span; V.page = 0; } // 기간을 바꾸면 첫 쪽부터
    if (V.sid) { if (force || !V.detail) await loadVisit(); return renderVisits(); }
    // 다음 쪽을 보는 중이거나 검색어를 치는 중이면 자동 갱신으로 밀리지 않게 둔다
    if (!force && (V.page > 0 || document.activeElement === $('wVisQ'))) return;
    const same = still(() => [V.only, V.sort, V.page, V.q, V.cc]);
    const res = await api(`sessions?${query()}&only=${V.only}&sort=${V.sort}&page=${V.page}&q=${encodeURIComponent(V.q)}&cc=${encodeURIComponent(V.cc || '')}`);
    if (!res || !same()) return;
    V.data = res;
    renderVisits();
  }
  async function loadVisit() {
    const name = cur.name, sid = V.sid;
    const res = await api(`session?sid=${encodeURIComponent(sid)}`);
    if (cur.name !== name || V.sid !== sid) return;
    V.detail = res || { missing: true };
  }
  function openVisit(sid) {
    V.forName = cur.name;
    V.sid = sid;
    V.detail = null;
    if (showing('web-visits')) loadVisits(true);
    else go('web', cur.name, 'visits');
  }

  function renderVisitList() {
    const d = V.data;
    for (const b of $('wVisQuick').querySelectorAll('button[data-only]')) b.setAttribute('aria-pressed', b.dataset.only === V.only);
    if (!d) { $('wVisits').innerHTML = '<div class="empty">불러오는 중…</div>'; $('wVisVerdict').innerHTML = ''; return; }
    const cond = { '': '', errors: '에러를 겪은 ', fails: '서버 호출이 실패한 ', users: '로그인한 사용자의 ', rage: '같은 곳을 답답하게 연달아 누른 ' }[V.only] + (V.q ? `"${esc(V.q)}" 에 맞는 ` : '');
    $('wVisVerdict').innerHTML = d.total
      ? `${period()} 동안 ${cond}방문이 <b>${d.total.toLocaleString()}곳</b> 있습니다. 그중 <b>${d.withErr}곳</b>이 화면 에러를 겪었고, 로그인한 사용자의 방문은 ${d.withUser}곳입니다. 줄을 누르면 그 사람이 무엇을 했는지 순서대로 봅니다.`
      : `${period()} 동안 ${cond}방문이 없습니다.`;
    const from = V.page * d.size;
    const pages = Math.max(1, Math.ceil(d.total / d.size));
    const bar = `<div class="listbar"><span class="note">정렬</span>${Object.entries(SORTS).map(([k, label]) => `<button class="chip" type="button" data-sort="${k}" aria-pressed="${V.sort === k}">${label}</button>`).join('')}${V.cc ? `<button class="chip" type="button" data-cc="" aria-pressed="true" title="지역 조건을 풉니다">지역: ${esc(countryName(V.cc))} ✕</button>` : ''}` +
      `<span class="pager"><span class="pg">${d.total ? from + 1 : 0}–${from + d.rows.length}번째 / 조건에 맞는 ${d.total.toLocaleString()}곳</span><button class="chip" type="button" data-pg="-1" ${V.page ? '' : 'disabled'}>‹ 이전</button><span class="pg">${V.page + 1} / ${pages}쪽</span><button class="chip" type="button" data-pg="1" ${V.page + 1 < pages ? '' : 'disabled'}>다음 ›</button></span></div>`;
    const state = (s) => (s.errors ? `<span class="st critical">✕ 에러 ${s.errors}건</span>` : s.ajaxFail ? `<span class="st warning">! 호출 실패 ${s.ajaxFail}건</span>` : '<span class="st ok">✓ 문제 없음</span>') + (s.live ? ' <span class="st ok" title="지금 화면을 열어 두고 있습니다">● 접속 중</span>' : '');
    $('wVisits').innerHTML = bar + (d.rows.length
      ? `<div class="scroll listbox"><table><thead><tr><th>상태</th><th>시작</th><th class="num">머문 시간</th><th>사용자</th><th class="num">본 화면</th><th>들어온 곳 → 나간 곳</th><th class="num">서버 호출</th><th>환경</th><th>접속 지역</th><th>어디서 왔나</th></tr></thead><tbody>${d.rows.map((s) =>
          `<tr class="click" data-sid="${esc(s.sid)}"><td class="fit">${state(s)}${s.replay ? ' <span class="st ok" title="화면 녹화가 있습니다. 줄을 눌러 들어가면 다시 볼 수 있습니다">▶</span>' : ''}</td><td class="fit">${fmtStamp(s.start)}</td><td class="num">${dur(s.last - s.start)}</td><td>${who(s)}${s.ret ? '' : ' <span class="note">처음 옴</span>'}</td><td class="num">${s.pages}개</td><td class="mono">${esc(s.entry)}${s.exit && s.exit !== s.entry ? ` → ${esc(s.exit)}` : ''}</td><td class="num">${s.ajax}건</td><td class="fit">${esc(s.browser)}${s.ver ? ' ' + esc(s.ver) : ''} · ${esc(s.os)} · ${esc(s.device)}</td><td class="fit">${s.cc ? `<button class="chip" type="button" data-cc="${esc(s.cc)}" title="이 지역의 방문만 봅니다">${esc(geoOf(s))}</button>` : '<span class="note">–</span>'}</td><td>${esc(s.ref || '직접 방문')}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">조건에 맞는 방문이 없습니다</div>');
  }

  function renderVisitDetail() {
    const box = $('wVisDetail');
    const d = V.detail;
    if (!d) { box.innerHTML = '<div class="empty">불러오는 중…</div>'; return; }
    const back = '<button class="chip" type="button" data-back>← 방문 목록으로</button>';
    if (d.missing) { box.innerHTML = `<div>${back}</div><div class="panel"><div class="empty">이 방문의 기록을 찾지 못했습니다. 보관 기간이 지났거나, 방문 기록을 남기기 전 버전에서 수집된 데이터입니다.</div></div>`; return; }
    const s = d.session;
    const fail = d.events.filter((e) => e.type === 'ajax' && !e.ok).length;
    const verdict = `${s.user ? `<b>${esc(s.user)}</b> 님의` : '이'} 방문은 <b>${fmtStamp(s.start)}</b>에 시작해 <b>${dur(s.last - s.start)}</b> 동안 화면을 <b>${s.pages}번</b> 열고, 버튼·링크를 ${s.actions}번 눌렀습니다. 서버 호출 ${s.ajax}건 중 ${fail ? `<b>${fail}건</b> 실패` : '실패 없음'}, 화면 에러 ${s.errors ? `<b>${s.errors}건</b>` : '없음'}.${s.live ? ' <span class="st ok">● 지금도 접속 중</span>' : ''}`;
    const facts =
      fact('사용자', s.user ? esc(s.user) : '알 수 없음 (로그인 안 함)') + fact('처음 / 다시 옴', s.ret ? '다시 온 브라우저' : '처음 온 브라우저') + fact('브라우저', `${esc(s.browser)}${s.ver ? ' ' + esc(s.ver) : ''}`) + fact('운영체제 · 기기', `${esc(s.os)} · ${esc(s.device)}`) +
      fact('화면 크기', s.w ? `${s.w}×${s.h}` : '–') + fact('어디서 왔나', esc(s.ref || '직접 방문 (주소 입력 · 즐겨찾기)')) + fact('접속 지역 (IP 주소 기준)', s.cc ? esc(geoOf(s)) : '<span class="note">알 수 없음</span>') + fact('기기의 시간대', esc(s.tz || '–')) + fact('언어', esc(s.lang || '–')) + fact('통신 상태', esc(NET[s.net] || s.net || '–')) + (s.rel ? fact('배포 버전', esc(s.rel)) : '') +
      fact('들어온 화면', `<span class="mono">${esc(s.entry || '–')}</span>`) + fact('마지막 화면', `<span class="mono">${esc(s.exit || '–')}</span>`);
    // 흐름: 화면이 바뀔 때마다 구분선, 오래 멈춘 곳은 따로 표시
    let prev = s.start;
    const clock = (t) => `<span class="tlt" title="시작 후 ${dur(t - s.start)}">${fmtTime(t)}</span>`;
    const lines = d.events.map((e) => {
      const gap = e.t - prev > 60000 ? `<div class="tlgap">— ${dur(e.t - prev)} 동안 아무것도 하지 않음 —</div>` : '';
      prev = e.t;
      const x = e.d || {};
      if (e.type === 'page') return `${gap}<div class="tlr k-page">${clock(e.t)}<span class="tlk">화면</span><div class="tlx"><b class="mono">${esc(e.page)}</b> <span class="note">${x.soft ? '화면 전환 (새로 고침 없이 주소만 바뀜)' : `페이지를 새로 엶${x.nav === 'reload' ? ' (새로 고침)' : x.nav === 'back_forward' ? ' (뒤로 · 앞으로)' : ''}`}</span></div><span class="tlv">${e.ms ? '로딩 ' + fmtMs(e.ms) : ''}</span></div>`;
      if (e.type === 'action') return `${gap}<div class="tlr k-${x.kind === 'custom' ? 'custom' : x.kind === 'rage' ? 'ajaxFail' : 'click'}">${clock(e.t)}<span class="tlk">${x.kind === 'custom' ? '기록' : x.kind === 'rage' ? '연달아 누름' : '누름'}</span><div class="tlx">${esc(e.name)}</div><span class="tlv"></span></div>`;
      if (e.type === 'ajax') return `${gap}<div class="tlr k-${e.ok ? 'ajax' : 'ajaxFail'}">${clock(e.t)}<span class="tlk">${e.ok ? '서버 호출' : '호출 실패'}</span><div class="tlx"><span class="mono">${esc(e.name)}</span> ${e.ok ? `<span class="note">응답 ${x.status}</span>` : `<span class="st critical">✕ ${x.status || '응답 없음'}</span>`}${e.trace ? ` <button class="chip" type="button" data-trace="${esc(e.trace)}">서버 쪽 요청 보기 →</button>` : ''}</div><span class="tlv">${fmtMs(e.ms)}</span></div>`;
      if (e.type === 'error') return `${gap}<div class="tlr k-error">${clock(e.t)}<span class="tlk">에러</span><div class="tlx"><details><summary><span class="st critical">✕</span> ${esc(e.name)} <span class="note">${KIND_ERR[x.kind] || ''}${x.stack ? ' · 눌러서 스택 보기' : ''}</span></summary>${e.orig ? `<div style="margin-top:6px">${origView(e.orig, x.stack)}</div>` : x.stack ? `<pre class="sqlfull" style="margin:6px 0 0">${esc(x.stack)}</pre>` : ''}</details></div><span class="tlv"></span></div>`;
      return '';
    }).join('');
    box.innerHTML =
      `<div class="quick">${back}${d.replay ? `<button class="btn primary" type="button" data-replay="${esc(s.sid)}">▶ 화면 다시 보기</button><span class="note">이 방문의 화면 녹화가 있습니다 (${d.replay >= 1048576 ? (d.replay / 1048576).toFixed(1) + 'MB' : Math.round(d.replay / 1024) + 'KB'})</span>` : '<span class="note">이 방문은 화면 녹화가 없습니다</span>'}</div><div class="verdict">${verdict}</div>` +
      `<div class="panel"><h2>누구인가 <span class="note">브라우저가 알려 준 접속 정보 · 사용자 아이디는 사이트가 넘겨줄 때만 붙습니다</span></h2><div class="facts">${facts}</div></div>` +
      `<div class="panel"><h2>무엇을 했나 <span class="note">위에서 아래로 시간순 · 화면 ${s.pages} · 누름 ${s.actions} · 서버 호출 ${s.ajax} · 에러 ${s.errors}${d.capped ? ' · 기록이 많아 앞의 3,000건만 표시' : ''}</span></h2><div class="tl">${lines || '<div class="empty">기록된 일이 없습니다</div>'}</div><div class="msg"></div></div>`;
  }

  function renderVisits() {
    const detail = !!V.sid;
    $('wVisListWrap').hidden = detail;
    $('wVisDetail').hidden = !detail;
    if (detail) renderVisitDetail();
    else renderVisitList();
  }

  let lastShown = '';
  function renderWeb() {
    const extra = window.renderWebExtra ? window.renderWebExtra() : false; // 이동 경로 · 배포 버전 · 설정은 browser-extra.js 가 그린다
    if (cur.kind !== 'web') { lastShown = ''; return; }
    if (extra) { lastShown = ''; return; }
    if (showing('web-visits')) {
      // 메뉴에 막 들어왔을 때만 불러온다 (그 뒤는 5초마다의 자동 갱신과 버튼이 맡는다)
      const key = cur.name + '/visits';
      if (lastShown !== key) { lastShown = key; renderVisits(); loadVisits(true); }
      return;
    }
    lastShown = '';
    const mine = S && sFor === cur.name;
    const d = mine ? S : null;
    if (!d) {
      for (const id of ['wKpis', 'wVitals', 'wTodo', 'wPhases', 'wVisit', 'wEnv', 'wPages', 'wAjax', 'wErrors']) $(id).innerHTML = ['wKpis', 'wVitals', 'wVisit'].includes(id) ? '' : '<div class="empty">불러오는 중…</div>';
      for (const id of ['wPagesVerdict', 'wAjaxVerdict', 'wErrVerdict']) $(id).innerHTML = '';
      return;
    }
    if (showing('web-dash')) renderDash(d);
    if (showing('web-pages')) renderPages(d);
    if (showing('web-ajax')) renderAjax(d);
    if (showing('web-errors')) renderErrors(d);
  }

  // 줄을 펼치면 그 항목의 낱개 기록을 불러온다
  const LIST_HEAD = {
    page: ['이 페이지를 연 기록 <span class="note">느린 순</span>', ['시각', '로딩', '서버 첫 응답', '첫 내용', '큰 내용이 보임', '환경', '']],
    ajax: ['이 호출의 낱개 기록 <span class="note">느린 순 · 서버 쪽에 트레이서가 붙어 있으면 그 요청으로 넘어갈 수 있습니다</span>', ['시각', '걸린 시간', '연결', '서버', '받기', '크기', '응답', '부른 화면', '환경', '']],
    error: ['최근 발생 <span class="note">최근 순 · "이 방문 보기"로 그 사람이 무엇을 하다 에러가 났는지 봅니다</span>', ['시각', '난 화면', '환경', '']],
  };
  async function fillList(box) {
    if (box.dataset.done) return;
    box.dataset.done = '1';
    box.innerHTML = '<div class="note">불러오는 중…</div>';
    const type = box.dataset.type;
    const rows = (await api(`list?type=${type}&item=${encodeURIComponent(box.dataset.item)}&sort=${type === 'error' ? 'recent' : 'slow'}&${query()}`)) || [];
    const env = (e) => `${esc(e.browser)} · ${esc(e.os)} · ${esc(e.device)}`;
    const visit = (e) => (e.sid ? `<button class="chip" type="button" data-sid="${esc(e.sid)}">이 방문 보기 →</button>` : '');
    const cells = {
      page: (e) => `<td class="fit">${fmtStamp(e.t)}</td><td class="num">${e.ms ? fmtMs(e.ms) : '화면 전환'}</td><td class="num">${e.ms ? fmtMs(e.d.ttfb || 0) : '–'}</td><td class="num">${e.d.fcp ? fmtMs(e.d.fcp) : '–'}</td><td class="num">${e.d.lcp ? fmtMs(e.d.lcp) : '–'}</td><td>${env(e)}</td><td class="fit">${visit(e)}</td>`,
      ajax: (e) => `<td class="fit">${fmtStamp(e.t)}</td><td class="num">${fmtMs(e.ms)}</td>${[0, 1, 2].map((i) => `<td class="num">${e.d.ph ? fmtMs(e.d.ph[i]) : '–'}</td>`).join('')}<td class="num">${e.d.ph ? (e.d.cached ? '저장된 답' : kb(e.d.size)) : '–'}</td><td class="fit">${e.ok ? `<span class="st ok">✓ ${e.d.status}</span>` : `<span class="st critical">✕ ${e.d.status || '응답 없음'}</span>`}</td><td class="mono">${esc(e.page)}</td><td>${env(e)}</td><td class="fit">${e.trace ? `<button class="chip" type="button" data-trace="${esc(e.trace)}">서버 쪽 요청 보기 →</button> ` : ''}${visit(e)}</td>`,
      error: (e) => `<td class="fit">${fmtStamp(e.t)}</td><td class="mono">${esc(e.page)}</td><td>${env(e)}</td><td class="fit">${visit(e)}</td>`,
    };
    const [title, heads] = LIST_HEAD[type];
    box.innerHTML = rows.length
      ? `<div class="note" style="margin-bottom:4px">${title}</div><div class="scroll" style="max-height:300px"><table><thead><tr>${heads.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map((e) => `<tr>${cells[type](e)}</tr>`).join('')}</tbody></table></div><div class="msg"></div>`
      : '<div class="note">낱개 기록이 없습니다</div>';
  }
  for (const id of ['wPages', 'wAjax', 'wErrors']) {
    $(id).addEventListener('toggle', (e) => {
      const box = e.target.open && e.target.classList.contains('rk') && e.target.querySelector('.wlist');
      if (box) fillList(box);
    }, true);
    $(id).addEventListener('click', (e) => {
      const b = e.target.closest('button[data-sid]');
      if (b) openVisit(b.dataset.sid);
    });
  }
  // 브라우저의 서버 호출 -> 서버 쪽에서 그 요청이 어떻게 처리됐는지
  async function openTrace(b) {
    const msg = (b.closest('.wlist') || b.closest('.panel')).querySelector('.msg');
    msg.textContent = '';
    const link = await fetch(`/api/rum/trace/${encodeURIComponent(b.dataset.trace)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const x = link && (await fetch(`/api/tx/${encodeURIComponent(link.id)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null));
    if (!x) { msg.innerHTML = '<span class="note">서버 쪽 기록을 찾지 못했습니다. 그 서버에 트레이서가 붙어 있지 않거나, 보관 기간(' + keepTx() + ')이 지났습니다.</span>'; return; }
    openDrawer([[x.id, x.end, x.elapsed, x.error ? 1 : 0, x.service, x.sqlTime, x.apiTime]], `서버 쪽 요청 · ${link.app}`);
  }
  for (const id of ['wAjax', 'wVisDetail']) {
    $(id).addEventListener('click', (e) => {
      const b = e.target.closest('button[data-trace]');
      if (b) openTrace(b);
    });
  }
  $('wTodo').addEventListener('click', (e) => {
    const b = e.target.closest('[data-wgo]');
    if (!b) return;
    if (b.dataset.wgo === 'visits') Object.assign(V, { forName: cur.name, only: 'errors', q: '', sort: 'recent', page: 0, data: null, sid: '', detail: null });
    go('web', cur.name, b.dataset.wgo);
  });
  $('wGoVisits').addEventListener('click', () => go('web', cur.name, 'visits'));
  $('wErrors').addEventListener('click', (e) => { const b = e.target.closest('[data-wgo]'); if (b) go('web', cur.name, b.dataset.wgo); });
  $('wVisDetail').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-replay]');
    if (b && V.detail) window.openReplay(cur.name, b.dataset.replay, `${V.detail.session.user || '로그인 안 한 방문'} · ${fmtStamp(V.detail.session.start)}`);
  });
  $('wVtPick').addEventListener('click', (e) => { const b = e.target.closest('[data-vt]'); if (b && S) { vt = b.dataset.vt; drawVitals(S); redraw(); } });
  $('wRage').addEventListener('click', (e) => { const r = e.target.closest('[data-sid]'); if (r) openVisit(r.dataset.sid); });
  $('wAjF').addEventListener('click', (e) => { const s = e.target.closest('[data-ajs]'), o = e.target.closest('[data-ajo]'); if (s) AF.sort = s.dataset.ajs; if (o) AF.only = AF.only ? '' : 'fail'; if ((s || o) && S) renderAjax(S); });
  $('wAjQ').addEventListener('input', (e) => { AF.q = e.target.value.trim().toLowerCase(); if (S) renderAjax(S); });
  $('wErF').addEventListener('click', (e) => { const o = e.target.closest('[data-ero]'); if (o && S) { EF.only = o.dataset.ero; renderErrors(S); } });
  $('wErQ').addEventListener('input', (e) => { EF.q = e.target.value.trim().toLowerCase(); if (S) renderErrors(S); });
  $('wErrors').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-erm]');
    if (!b) return;
    const r = await postJson('/api/rum-error', { app: cur.name, name: b.closest('.rk').dataset.k, state: b.dataset.erm });
    if (r.ok) loadWeb(true); else tell(r.error || '표시하지 못했습니다');
  });
  for (const id of ['wRefreshP', 'wRefreshA', 'wRefreshE']) $(id).addEventListener('click', () => loadWeb(true));

  // 방문 목록의 조작
  const relist = (patch) => { Object.assign(V, { page: 0 }, patch); loadVisits(true); };
  $('wVisQuick').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-only]');
    if (b) relist({ only: b.dataset.only });
  });
  $('wVisForm').addEventListener('submit', (e) => { e.preventDefault(); relist({ q: $('wVisQ').value.trim() }); });
  $('wVisits').addEventListener('click', (e) => {
    const g = e.target.closest('button[data-cc]');
    if (g) return relist({ cc: g.dataset.cc });
    const b = e.target.closest('button[data-sort], button[data-pg]');
    if (b) return relist(b.dataset.sort ? { sort: b.dataset.sort } : { page: V.page + Number(b.dataset.pg) });
    const tr = e.target.closest('tr[data-sid]');
    if (tr) openVisit(tr.dataset.sid);
  });
  $('wVisDetail').addEventListener('click', (e) => {
    if (!e.target.closest('button[data-back]')) return;
    V.sid = ''; V.detail = null;
    renderVisits();
    loadVisits(true);
  });

  lineChart('wcVital', () => (S ? S.vitals.filter((x) => x[vt] != null).map((x) => ({ t: x.t, v: x[vt] })) : []), { min: 0.1, fmt: (v) => (vt === 'cls' ? v.toFixed(2) : n0(v)), tip: (v) => VT[vt][2](v), limit: () => VT[vt][1], limitName: '좋음 기준', own: () => (S ? { from: S.from, to: S.to, past: true } : { from: Date.now() - WINDOW, to: Date.now(), past: false }) });
  // 추이 그래프 (실시간은 5초마다 오는 "최근 1분" 값, 기간을 고르면 저장된 값)
  lineChart('wcPv', () => W().stats.map((s) => ({ t: s.t, v: s.pv })), { min: 5, fmt: n0, tip: (v) => `1분에 ${+v.toFixed(1)}번` });
  lineChart('wcLoad', () => W().stats.filter((s) => s.load > 0).map((s) => ({ t: s.t, v: s.load })), { min: 500, fmt: n0, tip: (v) => fmtMs(v), limit: () => rule('web', 'load') });
  lineChart('wcErr', () => W().stats.map((s) => ({ t: s.t, v: s.err })), { min: 5, fmt: n0, tip: (v) => `1분에 ${+v.toFixed(1)}건`, limit: () => rule('web', 'jsErr') });
  lineChart('wcAjax', () => W().stats.filter((s) => s.ajax).map((s) => ({ t: s.t, v: s.ajaxAvg })), { min: 100, fmt: n0, tip: (v) => fmtMs(v) });
  Object.assign(HIST, { wcPv: (r) => r.pv, wcLoad: (r) => r.load, wcErr: (r) => r.err, wcAjax: (r) => r.ajaxAvg });

  const openVisitOf = (name, sid) => { V.forName = name; V.sid = sid || null; V.detail = null; go('web', name, 'visits'); };
  window.WV = { rk, fact, barOf, api, query, period, dur, openVisit, openVisitOf };
  window.renderWeb = renderWeb;
  window.loadWeb = loadWeb;
})();
