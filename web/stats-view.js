// 애플리케이션의 "통계" 화면: 기능 · SQL · 외부 호출 · 부른 쪽 · 접속 IP 를 많이 쓴 순서로 보고, 고른 것들의 추이를 한 그래프에서 견준다.
(() => {
  'use strict';
  const MAX = 5;
  const COLORS = C.series; // 지표 탐색과 같은 순서 (색약 검사를 통과한 묶음)
  const TABS = [['svc', '기능'], ['sql', 'SQL'], ['api', '외부 호출'], ['caller', '부른 쪽'], ['ip', '접속 IP']];
  const METRIC = [['n', '1분당 횟수', '회'], ['avg', '평균 시간', 'ms'], ['err', '1분당 실패', '건']];
  const st = { app: '', tab: 'svc', metric: 'n', d: null, sel: {}, touched: {}, trend: null, open: new Set(), hover: null };
  const box = () => $('statsBox');
  const here = () => showing('app-stats');
  const pct = (a, b) => (b ? (a / b) * 100 : 0);
  const pctText = (v) => (v > 0 && v < 1 ? '1% 미만' : `${Math.round(v)}%`);
  const cnt = (n) => Number(n || 0).toLocaleString('ko-KR');
  let regions = null;
  const country = (cc) => { if (!cc || cc === 'LAN') return ''; try { regions = regions || new Intl.DisplayNames(['ko'], { type: 'region' }); return regions.of(cc) || cc; } catch { return cc; } };
  const CALLER = {
    app: (c) => c.caller, web: () => '웹 브라우저', direct: () => '직접 접속',
    unknown: () => '추적하지 않는 서비스', hidden: () => '볼 권한이 없는 애플리케이션',
  };
  const CALLER_WHY = {
    app: '이 서비스가 요청에 추적 번호를 실어 보내서 알아냈습니다.',
    web: '브라우저 모니터링 스크립트를 넣은 웹페이지가 부른 것입니다.',
    direct: '추적 번호가 없는 요청입니다. 브라우저로 바로 연 화면, 휴대폰 앱, 상태 확인 도구, 에이전트를 붙이지 않은 서비스가 여기에 들어갑니다.',
    unknown: '추적 번호는 있지만 부른 쪽이 이 수집 서버로 기록을 보내지 않습니다. 그쪽에도 에이전트를 붙이면 이름이 나옵니다.',
    hidden: '이 계정으로는 볼 수 없는 애플리케이션이 부른 것입니다.',
  };

  // 탭마다: 목록 · 이름 · 크기를 재는 값 · 결론 문장
  const DIM = {
    svc: { rows: (d) => d.services, title: (r) => r.service, size: (r) => r.total, mono: true, what: '기능', empty: '이 기간에 집계할 요청이 없습니다' },
    sql: { rows: (d) => d.sqls, title: (r) => r.sql, size: (r) => r.total, mono: true, what: 'SQL', empty: '이 기간에 기록된 SQL이 없습니다' },
    api: { rows: (d) => d.apis, title: (r) => r.api, size: (r) => r.total, mono: true, what: '외부 호출', empty: '이 기간에 다른 서비스를 부른 기록이 없습니다' },
    caller: { rows: (d) => d.callers, title: (r) => CALLER[r.kind](r), size: (r) => r.count, mono: false, what: '부른 쪽', empty: '이 기간에 들어온 요청이 없습니다' },
    ip: { rows: (d) => d.ips, title: (r) => r.ip, size: (r) => r.count, mono: true, what: '접속 IP', empty: '이 기간에 모은 접속 IP가 없습니다' },
  };

  function verdict(d) {
    const rows = DIM[st.tab].rows(d) || [], a = rows[0];
    if (!a) return '';
    const total = rows.reduce((s, r) => s + DIM[st.tab].size(r), 0);
    const share = pctText(pct(DIM[st.tab].size(a), total));
    if (st.tab === 'svc') {
      const why = a.sqlAvg >= a.avg * 0.5 ? ' 그 시간의 대부분은 DB 쿼리(SQL)입니다.' : a.apiAvg >= a.avg * 0.5 ? ' 그 시간의 대부분은 외부 호출입니다.' : '';
      return `시간을 가장 많이 쓴 기능은 <b class="mono">${esc(a.service)}</b> 입니다. 전체 처리 시간의 <b>${share}</b>를 차지하고, ${cnt(a.count)}번 호출되어 평균 ${fmtMs(a.avg)} 걸렸습니다.${why}`;
    }
    if (st.tab === 'sql') return `DB 시간의 <b>${share}</b>를 한 SQL이 썼습니다. ${cnt(a.count)}번 실행되어 모두 ${fmtMs(a.total)} 걸렸습니다. ${a.avg < 20 && a.count > 1000 ? '한 번은 빠르지만 너무 자주 부릅니다. 부르는 횟수를 줄이면 효과가 큽니다.' : '아래 첫 줄이 가장 먼저 손볼 곳입니다.'}`;
    if (st.tab === 'api') {
      const bad = [...rows].filter((r) => r.errors).sort((x, y) => y.errors - x.errors)[0];
      return `외부 호출에 쓴 시간의 <b>${share}</b>는 <b>${esc(a.target || '알 수 없는 곳')}</b> 의 <b class="mono">${esc(a.api)}</b> 입니다. ${cnt(a.count)}번 불러 평균 ${fmtMs(a.avg)} 기다렸습니다.` +
        (bad ? `<br><span class="st critical">✕</span> 가장 많이 실패한 곳은 <b>${esc(bad.target)}</b> 의 <b class="mono">${esc(bad.api)}</b> 입니다 (${cnt(bad.count)}번 중 ${cnt(bad.errors)}번).` : ' 실패한 호출은 없습니다.');
    }
    if (st.tab === 'caller') return `요청의 <b>${share}</b>는 <b>${esc(DIM.caller.title(a))}</b>${a.kind === 'direct' ? '한 것' : '에서 온 것'}입니다 (${cnt(a.count)}번).` + (rows.length > 1 ? ` 이 애플리케이션을 부르는 곳은 모두 ${rows.length}곳입니다.` : '');
    const top = pct(a.count, d.ipReqs);
    return `접속 IP ${cnt(d.ipTotal)}개${d.ipMore ? ' 이상' : ''} 가운데 <b class="mono">${esc(a.ip)}</b>${/[013678]$/.test(a.ip) ? '이' : '가'} 가장 많아, 요청의 <b>${pctText(top)}</b>를 보냈습니다 (${cnt(a.count)}번).` +
      (a.ip !== '(그 밖)' && d.ipTotal >= 5 && top >= 50 && a.count >= 300 ? ' 한 곳에 이만큼 몰리면 자동으로 긁어 가는 프로그램이거나 앞단의 프록시일 수 있습니다.' : '');
  }

  const fact = (k, v) => `<div><span>${k}</span><b>${v}</b></div>`;
  const failText = (r) => (r.errors ? ` · <span class="st critical">✕ 실패 ${cnt(r.errors)}건</span>` : ' · 실패 없음');
  function parts(r, total) { // 한 줄의 막대 조각 · 설명 · 오른쪽 숫자 · 펼친 내용
    const facts = (more = '') => `<div class="facts">${fact('횟수', cnt(r.count) + '번')}${fact('평균', fmtMs(r.avg))}${fact('가장 느렸던 때', fmtMs(r.max))}${r.errors == null ? '' : fact('실패', `${cnt(r.errors)}건 (${pctText(pct(r.errors, r.count))})`)}${more}</div>`;
    if (st.tab === 'svc') {
      const own = Math.max(0, r.avg - r.sqlAvg - r.apiAvg);
      return {
        seg: [[r.sqlAvg, C.blue], [r.apiAvg, C.orange], [own, GRAY]], sub: `${cnt(r.count)}번 호출 · 한 번에 평균 ${fmtMs(r.avg)}${failText(r)}`, big: pctText(pct(r.total, total)), unit: '전체 시간 중',
        body: facts(fact('대부분(95%)이 이 안에 끝남', r.p95 == null ? '긴 기간은 계산 안 함' : fmtMs(r.p95)) + fact('그중 DB 쿼리 평균', fmtMs(r.sqlAvg)) + fact('그중 외부 호출 평균', fmtMs(r.apiAvg))) +
          `<div><button class="btn" type="button" data-st="find" data-svc="${esc(r.service)}">이 기능의 요청 찾아보기</button></div>`,
      };
    }
    if (st.tab === 'sql') return { seg: [[1, C.blue]], sub: `${cnt(r.count)}번 실행 · 한 번에 평균 ${fmtMs(r.avg)} · 가장 느릴 때 ${fmtMs(r.max)}${r.target ? ` · ${esc(r.target)}` : ''}`, big: fmtMs(r.total), unit: '모두 합친 시간', body: `<div class="note">SQL 전체 (값이 들어갈 자리는 ?로 가림)</div><pre class="sqlfull" style="margin:0">${esc(r.sql)}</pre>` };
    if (st.tab === 'api') return { seg: [[1, C.orange]], sub: `<b>${esc(r.target || '알 수 없는 곳')}</b> · ${cnt(r.count)}번 · 한 번에 평균 ${fmtMs(r.avg)}${failText(r)}`, big: fmtMs(r.total), unit: '모두 합친 시간', body: facts(fact('부른 곳', esc(r.target || '알 수 없음'))) };
    if (st.tab === 'caller') return {
      seg: [[1, C.blue]], sub: `${cnt(r.count)}번 · 응답까지 평균 ${fmtMs(r.avg)}${failText(r)}`, big: pctText(pct(r.count, total)), unit: '전체 요청 중',
      body: `<div class="note">${CALLER_WHY[r.kind]}</div>${facts()}<div class="note">무엇을 불렀나 (많이 부른 순)</div><div style="overflow-x:auto"><table><thead><tr><th>기능</th><th class="fit r">횟수</th><th class="fit r">평균</th><th class="fit r">실패</th></tr></thead><tbody>${r.services.map((s) => `<tr><td class="mono">${esc(s.service)}</td><td class="fit r">${cnt(s.count)}</td><td class="fit r">${fmtMs(s.avg)}</td><td class="fit r">${s.errors ? `<span class="st critical">${cnt(s.errors)}</span>` : '0'}</td></tr>`).join('')}</tbody></table></div>` +
        (r.kind === 'app' ? `<div><button class="btn" type="button" data-st="app" data-name="${esc(r.caller)}">${esc(r.caller)} 화면으로</button></div>` : ''),
    };
    const where = country(r.cc) || (isInside(r.ip) ? '내부망' : '');
    return { seg: [[1, C.blue]], sub: `${where ? esc(where) + ' · ' : ''}${cnt(r.count)}번 · 응답까지 평균 ${fmtMs(r.avg)}${failText(r)}`, big: pctText(pct(r.count, total)), unit: '전체 요청 중', body: facts() };
  }
  const isInside = (ip) => /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd]|fe80:)/i.test(ip);

  function picks() { // 추이에 그릴 것: 사용자가 고른 것, 고르지 않았으면 위에서 셋
    const rows = DIM[st.tab].rows(st.d) || [];
    const has = new Set(rows.map((r) => r.k));
    let m = st.sel[st.tab];
    if (!m || !st.touched[st.tab]) { m = new Map(rows.filter((r) => r.ip !== '(그 밖)').slice(0, 3).map((r, i) => [r.k, i])); st.sel[st.tab] = m; }
    return [...m].filter(([k]) => has.has(k)).map(([k, c]) => ({ k, c, row: rows.find((r) => r.k === k) }));
  }

  function render() {
    const el = box(), d = st.d;
    if (!el || !d) return;
    const dim = DIM[st.tab], rows = dim.rows(d);
    const old = rows === undefined; // 수집 서버가 아직 예전 버전이다
    const list = rows || [], total = Math.max(1, st.tab === 'ip' ? d.ipReqs : list.reduce((a, r) => a + dim.size(r), 0)), top = Math.max(1, ...list.map(dim.size));
    const on = new Map(old ? [] : picks().map((p) => [p.k, p.c]));
    const row = (r, i) => {
      const p = parts(r, total), c = on.get(r.k);
      return `<details class="rk pick" data-k="${esc(r.k)}"${st.open.has(st.tab + r.k) ? ' open' : ''}><summary><input type="checkbox" data-st="pick" data-k="${esc(r.k)}" ${c == null ? '' : `checked style="accent-color:${COLORS[c]}"`} aria-label="${esc(dim.title(r)).slice(0, 80)} 추이 그리기" title="체크하면 위 그래프에 그립니다"><span class="no">${i + 1}</span><div><div class="t${dim.mono ? ' mono' : ''}">${esc(dim.title(r))}</div><div class="trk"><div class="stack" style="width:${Math.max(1, (dim.size(r) / top) * 100)}%">${p.seg.filter(([v]) => v > 0).map(([v, x]) => `<i style="flex:${v};background:${x}"></i>`).join('')}</div></div><div class="s">${p.sub}</div></div><div class="v"><b>${p.big}</b><span>${p.unit}</span></div><span class="arrow">›</span></summary><div class="body">${p.body}</div></details>`;
    };
    const HEAD = {
      svc: ['어느 기능이 시간을 많이 쓰나', '걸린 시간을 모두 더해 큰 순서'], sql: ['어느 SQL이 DB 시간을 많이 쓰나', '걸린 시간을 모두 더해 큰 순서'],
      api: ['어느 외부 호출이 시간을 많이 쓰나', '걸린 시간을 모두 더해 큰 순서'], caller: ['누가 이 애플리케이션을 부르나', '많이 부른 순서'], ip: ['어디에서 접속하나', '요청이 많은 순서'],
    }[st.tab];
    const moreAt = 10;
    const notes = [];
    if (d.long && st.tab === 'svc') notes.push('6시간보다 긴 기간은 1분마다 더해 둔 값으로 보여 줍니다.');
    if (st.tab === 'ip' && !old) {
      notes.push(d.ipMode === 'mask' ? '인터넷에서 온 IP는 개인을 알아볼 수 있는 정보라 끝자리를 가리고 저장합니다(*).' : d.ipMode === 'full' ? '접속 IP를 가리지 않고 저장하고 있습니다.' : '접속 IP를 모으지 않고 있습니다.');
      if (list.some((r) => !isInside(r.ip) && !r.cc && /[.:]/.test(r.ip))) notes.push('나라 이름은 브라우저 대상의 "설정"에서 접속 지역 데이터를 받으면 나옵니다.');
    }
    el.innerHTML = `<div class="verdict">${old ? '' : verdict(d)}</div>
      <div class="stbar"><span class="seg" role="group" aria-label="통계 종류">${TABS.map(([id, n]) => `<button type="button" data-st="tab" data-id="${id}" aria-pressed="${id === st.tab}">${n}</button>`).join('')}</span>
        <span class="note">${fmtStamp(d.from)} ~ ${fmtTime(d.to)} · 요청 ${cnt(d.total)}건</span><span style="flex:1"></span>
        <button class="chip" type="button" data-st="csv" ${list.length ? '' : 'disabled'} title="지금 보이는 순위를 표 파일로 받습니다">CSV 로 받기</button><button class="chip" type="button" data-st="reload">새로 고침</button></div>
      ${old ? '<div class="empty">수집 서버를 새 버전으로 다시 켜면 이 통계가 모이기 시작합니다.</div>' : !list.length ? `<div class="empty">${dim.empty}${st.tab === 'ip' && d.ipMode !== 'off' ? '. 에이전트를 새 버전으로 바꾸면 모입니다.' : ''}</div>` : `
      <div class="panel"><h2>추이 견주기 <span class="note">아래 목록에서 체크한 ${dim.what} · ${MAX}개까지</span><span class="tools"><span class="seg" role="group" aria-label="그릴 값">${METRIC.filter(([id]) => !(id === 'err' && st.tab === 'sql')).map(([id, n]) => `<button type="button" data-st="metric" data-id="${id}" aria-pressed="${id === st.metric}">${n}</button>`).join('')}</span></span></h2>
        <div style="height:200px"><canvas id="stTrend" style="height:100%" aria-label="고른 ${dim.what}의 추이 그래프"></canvas></div><div class="legend" id="stLegend"></div></div>
      <div class="panel"><h2>${HEAD[0]} <span class="note">${HEAD[1]} · 줄을 누르면 자세히</span></h2>${st.tab === 'svc' ? partLegend : ''}
        ${list.slice(0, moreAt).map(row).join('')}${list.length > moreAt ? `<details class="more"${st.open.has(st.tab + '+') ? ' open' : ''} data-more><summary>나머지 ${list.length - moreAt}개 더 보기</summary>${list.slice(moreAt).map((r, i) => row(r, i + moreAt)).join('')}</details>` : ''}
        ${st.tab === 'ip' && d.ipTotal > list.length ? `<div class="note" style="margin-top:8px">많은 순서로 ${cnt(list.length)}개만 보여 줍니다 (모두 ${cnt(d.ipTotal)}개${d.ipMore ? ' 이상' : ''}).</div>` : ''}</div>`}
      ${notes.length ? `<div class="note">${notes.join(' ')}</div>` : ''}
      ${st.tab === 'ip' && !old && d.admin ? `<div class="stbar"><span class="note">인터넷에서 온 IP 저장</span><span class="seg" role="group" aria-label="접속 IP 저장 방식">${[['mask', '끝자리 가림'], ['full', '전체 저장'], ['off', '모으지 않음']].map(([id, n]) => `<button type="button" data-st="ipmode" data-id="${id}" aria-pressed="${id === d.ipMode}">${n}</button>`).join('')}</span><span class="note">모든 애플리케이션에 함께 적용되고, 바꾼 뒤에 들어온 요청부터 달라집니다.</span></div>` : ''}`;
    const cv = $('stTrend');
    if (cv) {
      cv.addEventListener('mousemove', (e) => { st.hover = mouseAt(e).x; draw(); tipAt(e); });
      cv.addEventListener('mouseleave', () => { st.hover = null; hideTip(); draw(); });
      draw();
    }
  }

  // ---------- 추이 그래프 ----------
  function lines() {
    const t = st.trend;
    if (!t || t.tab !== st.tab) return [];
    const per = t.step / 60000;
    return picks().map((p) => {
      const s = t.series.find((x) => x.k === p.k);
      let rows = s ? s.rows : [];
      if (rows.length > 3 && rows.at(-1).t + t.step > Date.now()) rows = rows.slice(0, -1); // 아직 모으는 중인 마지막 칸은 낮게 보이므로 뺀다
      return { ...p, pts: rows.map((r) => ({ t: r.t + t.step / 2, v: st.metric === 'avg' ? r.avg : st.metric === 'err' ? r.err / per : r.n / per })) };
    });
  }
  const unit = () => METRIC.find(([id]) => id === st.metric)[2];
  const val = (v) => (v == null ? '–' : st.metric === 'avg' ? fmtMs(v) : `${v >= 10 || v === Math.round(v) ? cnt(Math.round(v)) : v.toFixed(1)}${unit()}`);
  const nameOf = (r) => { const s = DIM[st.tab].title(r); return s.length > 60 ? s.slice(0, 60) + '…' : s; };
  let geom = null;
  function draw() {
    const cv = $('stTrend'), t = st.trend;
    if (!cv) return;
    const { g, w, h } = fit(cv);
    if (!w || !t) return;
    const ls = lines(), B = { L: 46, T: 8, R: 10, B: 20, w, h };
    // 1분 칸은 기간이 시작되기 조금 전부터일 수 있다. 축을 그 칸에 맞춰, 선이 축 밖으로 나가지 않게 한다
    const ts = ls.flatMap((l) => l.pts.map((p) => p.t)), from = Math.min(t.from, ...ts.map((x) => x - t.step / 2)), to = Math.max(t.to, ...ts), win = to - from;
    const yMax = niceCeil(Math.max(1, ...ls.flatMap((l) => l.pts.map((p) => p.v || 0))));
    const X = (x) => B.L + ((x - from) / win) * (w - B.L - B.R), Y = (v) => B.T + (1 - v / yMax) * (h - B.T - B.B);
    drawFrame(g, B, to, yMax, (v) => (st.metric === 'avg' && yMax >= 1000 ? (v / 1000).toFixed(1) + 's' : yMax >= 10 ? cnt(Math.round(v)) : v.toFixed(1)), win);
    for (const l of ls) {
      g.strokeStyle = g.fillStyle = COLORS[l.c]; g.lineWidth = 2; g.lineJoin = 'round';
      let prev = null;
      g.beginPath();
      for (const p of l.pts) { if (p.v == null) { prev = null; continue; } if (prev && p.t - prev.t <= t.step * 1.5) g.lineTo(X(p.t), Y(p.v)); else g.moveTo(X(p.t), Y(p.v)); prev = p; }
      g.stroke();
      // 앞뒤가 비어 선이 되지 못한 점
      l.pts.forEach((p, i) => { const near = (q) => q && q.v != null && Math.abs(q.t - p.t) <= t.step * 1.5; if (p.v != null && !near(l.pts[i - 1]) && !near(l.pts[i + 1])) { g.beginPath(); g.arc(X(p.t), Y(p.v), 3, 0, 7); g.fill(); } });
    }
    geom = { B, w, win, X, Y };
    if (st.hover != null) {
      const at = slot();
      if (at != null) {
        g.strokeStyle = C.axis; g.lineWidth = 1; g.beginPath(); g.moveTo(Math.round(X(at)) + 0.5, B.T); g.lineTo(Math.round(X(at)) + 0.5, h - B.B); g.stroke();
        for (const l of ls) { const p = l.pts.find((q) => q.t === at); if (!p || p.v == null) continue; g.fillStyle = COLORS[l.c]; g.strokeStyle = C.surface; g.lineWidth = 2; g.beginPath(); g.arc(X(p.t), Y(p.v), 4, 0, 7); g.fill(); g.stroke(); }
      }
    }
    const lg = $('stLegend');
    if (lg && st.hover == null) lg.innerHTML = ls.length ? ls.map((l) => `<span class="${DIM[st.tab].mono ? 'mono' : ''}"><i class="sw" style="background:${COLORS[l.c]}"></i>${esc(nameOf(l.row))}</span>`).join('') : '아래 목록에서 하나 이상 체크하세요';
  }
  function slot() { // 마우스와 가장 가까운 시간 칸
    const ts = [...new Set(lines().flatMap((l) => l.pts.map((p) => p.t)))];
    if (!ts.length || !geom) return null;
    return ts.reduce((a, b) => (Math.abs(geom.X(b) - st.hover) < Math.abs(geom.X(a) - st.hover) ? b : a));
  }
  function tipAt(e) {
    const at = slot();
    if (at == null) return hideTip();
    const s = st.trend.step;
    showTip(e, `<span class="k">${fmtTime(at - s / 2).slice(0, 5)} ~ ${fmtTime(at + s / 2).slice(0, 5)}</span><br>` + lines().map((l) => { const p = l.pts.find((q) => q.t === at); return `<span style="color:${COLORS[l.c]}">●</span> ${esc(nameOf(l.row))} <b>${p ? val(p.v) : '–'}</b>`; }).join('<br>'));
  }
  let asked = 0;
  async function loadTrend() {
    if (!st.d || !here() || DIM[st.tab].rows(st.d) === undefined) return;
    const tab = st.tab, ks = picks().map((p) => p.k), no = ++asked;
    if (!ks.length) { st.trend = { tab, from: st.d.from, to: st.d.to, step: 60000, series: [] }; return draw(); }
    const r = await fetch(`/api/app/${encodeURIComponent(st.app)}/trend?dim=${tab}&k=${ks.join(',')}&from=${st.d.from}&to=${st.d.to}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (!r || no !== asked || !st.d) return;
    st.trend = { ...r, tab };
    draw();
  }

  function csv() {
    const d = st.d, rows = DIM[st.tab].rows(d) || [], r1 = (v) => (v == null ? '' : Math.round(v * 10) / 10);
    const COLS = {
      svc: [['기능', (r) => r.service], ['호출 수', (r) => r.count], ['합친 시간(ms)', (r) => r1(r.total)], ['평균(ms)', (r) => r1(r.avg)], ['95%(ms)', (r) => r1(r.p95)], ['최대(ms)', (r) => r1(r.max)], ['DB 평균(ms)', (r) => r1(r.sqlAvg)], ['외부 호출 평균(ms)', (r) => r1(r.apiAvg)], ['실패', (r) => r.errors]],
      sql: [['SQL', (r) => r.sql], ['DB', (r) => r.target], ['실행 수', (r) => r.count], ['합친 시간(ms)', (r) => r1(r.total)], ['평균(ms)', (r) => r1(r.avg)], ['최대(ms)', (r) => r1(r.max)]],
      api: [['부른 곳', (r) => r.target], ['호출', (r) => r.api], ['호출 수', (r) => r.count], ['합친 시간(ms)', (r) => r1(r.total)], ['평균(ms)', (r) => r1(r.avg)], ['최대(ms)', (r) => r1(r.max)], ['실패', (r) => r.errors]],
      caller: [['부른 쪽', (r) => DIM.caller.title(r)], ['요청 수', (r) => r.count], ['평균(ms)', (r) => r1(r.avg)], ['최대(ms)', (r) => r1(r.max)], ['실패', (r) => r.errors]],
      ip: [['접속 IP', (r) => r.ip], ['나라', (r) => country(r.cc) || (isInside(r.ip) ? '내부망' : '')], ['요청 수', (r) => r.count], ['평균(ms)', (r) => r1(r.avg)], ['최대(ms)', (r) => r1(r.max)], ['실패', (r) => r.errors]],
    }[st.tab];
    // 엑셀이 계산식으로 읽을 수 있는 첫 글자(= + - @)는 글자로 읽히게 앞에 ' 를 붙인다
    const q = (v) => { if (typeof v === 'number') return v; const s = String(v == null ? '' : v); return `"${(/^[=+\-@\t]/.test(s) ? "'" : '') + s.replace(/"/g, '""')}"`; };
    const stamp = (t) => { const x = new Date(t); return `${x.getFullYear()}${pad2(x.getMonth() + 1)}${pad2(x.getDate())}-${pad2(x.getHours())}${pad2(x.getMinutes())}`; };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + [COLS.map(([n]) => q(n)).join(','), ...rows.map((r) => COLS.map(([, f]) => q(f(r))).join(','))].join('\r\n')], { type: 'text/csv' }));
    a.download = `watching-${st.app}-${TABS.find(([id]) => id === st.tab)[1].replace(/ /g, '')}-${stamp(d.from)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  document.addEventListener('change', (e) => {
    const c = e.target.closest('#statsBox [data-st="pick"]');
    if (!c) return;
    const m = new Map(picks().map((p) => [p.k, p.c]));
    if (!c.checked) m.delete(c.dataset.k);
    else {
      if (m.size >= MAX) { c.checked = false; showTip({ clientX: c.getBoundingClientRect().left, clientY: c.getBoundingClientRect().top }, `한 번에 ${MAX}개까지 견줄 수 있습니다. 하나를 끄고 고르세요.`); setTimeout(hideTip, 2500); return; }
      const used = new Set(m.values());
      m.set(c.dataset.k, [0, 1, 2, 3, 4].find((i) => !used.has(i)));
    }
    st.touched[st.tab] = true;
    st.sel[st.tab] = m;
    const slotNo = m.get(c.dataset.k);
    c.style.accentColor = slotNo == null ? '' : COLORS[slotNo];
    loadTrend();
  });
  document.addEventListener('toggle', (e) => {
    const r = e.target;
    if (!(r instanceof HTMLDetailsElement) || !r.closest('#statsBox')) return;
    const id = st.tab + (r.hasAttribute('data-more') ? '+' : r.dataset.k);
    if (r.open) st.open.add(id); else st.open.delete(id);
  }, true);
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('#statsBox button[data-st]');
    if (!b) return;
    const act = b.dataset.st;
    if (act === 'tab') { st.tab = b.dataset.id; if (st.tab === 'sql' && st.metric === 'err') st.metric = 'n'; render(); loadTrend(); box().querySelector(`[data-st="tab"][data-id="${st.tab}"]`).focus(); } // 다시 그려도 누르던 자리가 남게 한다
    else if (act === 'metric') { st.metric = b.dataset.id; box().querySelectorAll('[data-st="metric"]').forEach((x) => x.setAttribute('aria-pressed', x === b)); draw(); }
    else if (act === 'reload') loadStats();
    else if (act === 'csv') csv();
    else if (act === 'app') go('app', b.dataset.name, 'dash');
    else if (act === 'find') { pendingService = b.dataset.svc; $('fMin').value = 0; $('fErr').checked = false; go('app', cur.name, 'tx'); }
    else if (act === 'ipmode') {
      if (b.dataset.id === 'full' && !(await askConfirm('접속 IP를 가리지 않고 저장할까요? 개인을 알아볼 수 있는 정보라, 저장하려면 개인정보 처리방침에 적어 두는 것이 안전합니다.', { ok: '전체 저장' }))) return;
      const r = await postJson('/api/ip-mode', { mode: b.dataset.id });
      if (r && r.ipMode) { st.d.ipMode = r.ipMode; render(); }
    }
  });
  window.addEventListener('resize', () => { if (here()) draw(); });

  // app.js 의 loadStats 가 받아 온 데이터로 그린다
  window.failStats = (html) => { st.d = null; st.trend = null; if (box()) box().innerHTML = html; };
  window.renderStats = (d, name) => {
    if (st.app !== name) Object.assign(st, { app: name, sel: {}, touched: {}, open: new Set(), trend: null });
    st.d = d;
    render();
    loadTrend();
  };
})();
