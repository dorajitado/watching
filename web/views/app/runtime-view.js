// 애플리케이션의 "런타임 · 진단" 화면.
//  - 런타임 지표: 힙 메모리, GC, 이벤트 루프 지연(Node.js) 또는 스레드 수(Java), 프로세스 CPU
//  - DB 커넥션 풀: 사용 중 · 대기 · 연결을 받기까지 기다린 시간
//  - 진단: 지금 상태 스냅샷 / 스레드 덤프, CPU 프로파일, 힙 덤프 (관리자가 원격으로 실행)
(() => {
  let R = null; // 마지막으로 받은 데이터 { name, from, to, past, info, last, rows, pools, diags }
  let openDiag = null, INST = '', shown = null, find = '';
  const MB = 1048576;
  const mb = (v) => (v == null ? '–' : (v / MB >= 1024 ? (v / MB / 1024).toFixed(2) + ' GB' : Math.round(v / MB) + ' MB'));
  const isJava = () => !!(R && ((R.info && R.info.lang === 'java') || (R.last && R.last.rt && R.last.rt.lang === 'java')));
  const isPy = () => !!(R && ((R.info && R.info.lang === 'python') || (R.last && R.last.rt && R.last.rt.lang === 'python')));
  const own = () => (R ? { from: R.from, to: R.to, past: R.past } : { from: Date.now() - LIVE_SPAN, to: Date.now(), past: false });
  const series = (f) => () => (R && R.name === cur.name ? R.rows.map((r) => ({ t: r.t, v: f(r) })) : []);
  const n1 = (v) => String(Math.round(v));

  lineChart('cRtHeap', series((r) => (isPy() ? r.rss : r.heap) / MB), { min: 50, fmt: n1, tip: (v) => `${v.toFixed(0)} MB 사용`, own });
  lineChart('cRtLag', series((r) => (isJava() || isPy() ? r.threads : r.lagMax)), { min: 20, fmt: n1, tip: (v) => (isJava() || isPy() ? `스레드 ${Math.round(v)}개` : `가장 길게 ${v.toFixed(1)} ms 멈춤`), own });
  lineChart('cRtGc', series((r) => (isPy() ? r.gcN : r.gcMs)), { min: 10, fmt: n1, tip: (v) => (isPy() ? `${Math.round(v)}번` : `1초에 ${v.toFixed(1)} ms`), own });
  lineChart('cRtCpu', series((r) => r.cpu), { min: 100, fmt: n1, tip: (v) => `${v.toFixed(1)}%`, own });

  async function load() {
    if (!showing('app-runtime')) return;
    const name = cur.name, same = still(() => cur.page);
    const to = FIXED ? FIXED.to : Date.now();
    const from = FIXED ? FIXED.from : to - (RANGE || LIVE_SPAN);
    const res = await fetch(`/api/app/${encodeURIComponent(name)}/runtime?from=${from}&to=${to}&inst=${encodeURIComponent(INST)}`).catch(() => null);
    const d = res && res.ok ? await res.json() : null;
    if (!d || !same() || d.inst !== INST) return;
    R = { name, from, to, past: !!(RANGE || FIXED), ...d };
    render();
    redraw();
  }

  function verdict(rt, pools) {
    if (!rt) return '';
    const bad = [];
    const heapPct = rt.heapMax ? (rt.heap / rt.heapMax) * 100 : 0;
    if (heapPct >= 85) bad.push(`힙 메모리를 한도의 <b>${heapPct.toFixed(0)}%</b>까지 쓰고 있습니다. 더 차면 메모리 부족으로 죽을 수 있습니다.`);
    if (!isJava() && rt.lagMax >= 200) bad.push(`이벤트 루프가 <b>${Math.round(rt.lagMax)} ms</b> 동안 멈췄습니다. 그동안 다른 요청이 모두 기다렸습니다. 아래 "CPU 프로파일"로 어떤 함수가 붙잡고 있는지 확인하세요.`);
    if (rt.gcMs / 5 >= 100) bad.push(`메모리 정리(GC)에 1초당 <b>${Math.round(rt.gcMs / 5)} ms</b>를 쓰고 있습니다. 객체를 너무 많이 만들고 있습니다.`);
    if (isJava() && rt.deadlocked) bad.push(`<b>교착 상태(데드락)</b>인 스레드가 ${rt.deadlocked}개 있습니다. 아래 "스레드 덤프"로 서로 무엇을 기다리는지 확인하세요.`);
    for (const p of pools) {
      const use = Math.max(0, (p.total || 0) - (p.idle || 0));
      if (p.waiting > 0) bad.push(`DB 커넥션 풀 <b>${esc(p.name)}</b> 이 가득 차서 요청 <b>${p.waiting}건</b>이 연결을 기다리고 있습니다 (${use}/${p.max} 사용 중).`);
      else if ((p.acqMax || 0) >= 200) bad.push(`DB 커넥션 풀 <b>${esc(p.name)}</b> 에서 연결을 받는 데 최대 <b>${Math.round(p.acqMax)} ms</b> 걸렸습니다. 풀이 모자라거나 DB 접속이 느립니다.`);
    }
    return bad.length ? `<span class="st warning">! 확인 필요</span> ${bad.join('<br>')}` : ''; // 문제가 없으면 맨 위 한 줄 요약으로 충분하다
  }

  function poolRows(pools) {
    const now = (R.last && R.last.pools) || [];
    if (!R.pools.length && !now.length) {
      return '<div class="empty">커넥션 풀이 아직 보이지 않습니다.<br>자동 부착 에이전트(auto.js)를 쓰는 애플리케이션이 PostgreSQL(pg) · MySQL(mysql2) 풀로 쿼리를 보내기 시작하면 나타납니다.</div>';
    }
    const names = [...new Set([...now.map((p) => p.name), ...R.pools.map((p) => p.name)])];
    return names.map((name) => {
      const p = now.find((x) => x.name === name) || {};
      const h = R.pools.find((x) => x.name === name) || { points: [], waitMax: 0, peakUse: 0, peakWaiting: 0, max: p.max };
      const max = p.max || h.max || 1;
      const use = Math.max(0, (p.total || 0) - (p.idle || 0));
      const lv = p.waiting > 0 ? 'critical' : use >= max ? 'warning' : 'ok';
      const pts = h.points;
      const spark = pts.length > 1
        ? `<svg viewBox="0 0 200 28" preserveAspectRatio="none" style="width:100%;height:28px;display:block"><polyline fill="none" stroke="${C.blue}" stroke-width="1.5" points="${pts.map((q, i) => `${(i / (pts.length - 1)) * 200},${27 - (Math.min(q.use, max) / max) * 26}`).join(' ')}"/></svg>`
        : '';
      return `<div style="display:grid;grid-template-columns:minmax(140px,1.1fr) minmax(160px,1.4fr) minmax(120px,1fr) minmax(0,1.2fr);gap:14px;align-items:center;padding:9px 0;border-top:1px solid var(--border)">` +
        `<div><b class="mono">${esc(name)}</b><div class="note">최대 ${max}개</div></div>` +
        `<div><div style="display:flex;justify-content:space-between"><span>사용 중 <b>${use}</b> / ${max}</span><span class="st ${lv}">${lv === 'critical' ? `✕ 대기 ${p.waiting}건` : lv === 'warning' ? '! 가득 참' : '✓ 여유'}</span></div>` +
        `<div class="stack" style="margin-top:4px"><i style="flex:${use};background:${lv === 'ok' ? C.blue : C.warn}"></i><i style="flex:${Math.max(0, max - use)};background:var(--surface-2)"></i></div></div>` +
        `<div><div>받기까지 <b>${fmtMs(p.acqAvg || 0)}</b> <span class="note">평균</span></div><div class="note">이 기간 최대 ${fmtMs(h.waitMax || 0)} · 가장 많이 쓴 때 ${h.peakUse}개${h.peakWaiting ? ` · 대기 최대 ${h.peakWaiting}건` : ''}</div></div>` +
        `<div title="사용 중인 연결 수의 추이">${spark}</div></div>`;
    }).join('');
  }

  const DIAG = {
    node: [['snapshot', '지금 무엇을 하고 있나', '처리 중인 요청, 실행 중인 코드 위치, 메모리 구역을 즉시 떠 봅니다'], ['cpu', 'CPU 프로파일 (10초)', '10초 동안 어떤 함수가 CPU 를 썼는지 순위로 봅니다'], ['heap', '힙 덤프', '메모리 전체를 그 서버의 파일로 저장합니다 (잠깐 멈출 수 있습니다)']],
    java: [['threads', '스레드 덤프', '모든 스레드가 지금 어디서 무엇을 기다리는지 떠 봅니다'], ['histo', '메모리를 많이 쓰는 클래스', '어떤 종류의 객체가 힙을 차지하는지 순위로 봅니다'], ['heap', '힙 덤프', '메모리 전체를 그 서버의 파일로 저장합니다 (잠깐 멈출 수 있습니다)']],
  };
  DIAG.python = [['threads', '스레드 덤프', '모든 스레드가 지금 어디서 무엇을 하는지 떠 봅니다'], ['histo', '메모리를 많이 쓰는 종류', '어떤 종류의 객체가 많은지 셉니다. 객체가 아주 많으면 애플리케이션이 잠깐(1초 안팎) 멈출 수 있습니다']];
  for (const l of Object.values(DIAG)) l.push(['env', '설정 · 라이브러리', '환경 변수, 실행 옵션, 실제로 불러온 라이브러리와 버전을 봅니다. 비밀번호 · 키는 애플리케이션 안에서 가린 뒤에 보냅니다']);
  const KIND_NAME = { snapshot: '지금 상태 스냅샷', cpu: 'CPU 프로파일', heap: '힙 덤프', threads: '스레드 덤프', histo: '클래스별 메모리', env: '설정 · 라이브러리', class: '클래스 찾기' };
  const WHO = { python: 'Python', java: 'Java', node: 'Node.js' };
  // 여러 대로 도는 애플리케이션: 대마다 한 줄. 누르면 그 한 대만 본다
  function insts() {
    const l = R.insts || [], el = $('rtInsts');
    if (l.length < 2 && !INST) { el.innerHTML = ''; return; }
    const live = l.filter((i) => i.last), avg = (f) => { const a = live.map((i) => f(i.last) || 0); return a.reduce((x, y) => x + y, 0) / Math.max(1, a.length); };
    const cpu = avg((r) => r.cpu), odd = live.filter((i) => live.length > 1 && i.last.cpu > 30 && i.last.cpu > cpu * 2);
    el.innerHTML = `<div class="panel" style="margin-bottom:12px"><h2>대마다 보기 <span class="note">${live.length}대가 보내는 중 · 누르면 그 한 대만 봅니다${INST ? '' : ' · 아래 그래프는 한 대의 평균입니다'}</span>${INST ? ' <button class="chip" data-rtinst="">← 모두 보기</button>' : ''}</h2>
      ${odd.length ? `<div class="verdict warning">! ${odd.map((i) => `<b class="mono">${esc(i.inst)}</b>`).join(', ')} 만 CPU 를 다른 대보다 두 배 넘게 쓰고 있습니다. 요청이 한쪽으로 몰렸거나 그 대에만 문제가 있습니다.</div>` : ''}
      <table class="rules"><thead><tr><th>인스턴스</th><th>서버</th><th class="num">CPU</th><th class="num">${isPy() ? '메모리' : '힙 메모리'}</th><th class="num">스레드</th><th class="num">GC</th><th class="num">켜진 지</th><th class="fit">상태</th></tr></thead><tbody>${l.map((i) => { const r = i.last || {}; return `<tr class="click${i.inst === INST ? ' on' : ''}" data-rtinst="${esc(i.inst)}" tabindex="0"><td class="mono">${esc(i.inst)}</td><td>${esc((i.info && i.info.host) || '–')}</td><td class="num">${(i.last ? r.cpu || 0 : i.cpu || 0).toFixed(0)}%</td><td class="num">${mb(isPy() ? (i.last ? r.rss : i.rss) : i.last ? r.heap : i.heap)}</td><td class="num">${Math.round((i.last ? r.threads : i.threads) || 0) || '–'}</td><td class="num">${isPy() ? `${r.gcN || 0}번` : `${Math.round((r.gcMs || 0) / 5)} ms/초`}</td><td class="num">${r.up ? upText(r.up) : '–'}</td><td class="fit"><span class="st ${i.last ? 'ok' : 'idle'}">${i.last ? '● 보내는 중' : '멈춤 ' + fmtTime(i.t)}</span></td></tr>`; }).join('')}</tbody></table></div>`;
  }
  const upText = (s) => (s >= 86400 ? `${Math.floor(s / 86400)}일 ${Math.floor((s % 86400) / 3600)}시간` : s >= 3600 ? `${Math.floor(s / 3600)}시간 ${Math.floor((s % 3600) / 60)}분` : s >= 60 ? `${Math.floor(s / 60)}분` : `${Math.round(s)}초`);
  // 메모리 구역의 뜻 (JVM · V8 이 쓰는 이름 그대로는 알기 어렵다)
  const AREA = [[/Eden/i, '새 객체가 처음 만들어지는 곳'], [/Survivor/i, '한두 번 살아남은 객체'], [/Old Gen|Tenured/i, '오래 살아남은 객체. 정리한 뒤에도 계속 늘면 누수'], [/Metaspace/i, '클래스 정보. 계속 늘면 클래스가 새는 것'], [/Compressed Class/i, '클래스 정보(압축)'], [/Code/i, '기계어로 바꾼 코드'], [/^old_space$/, '오래 살아남은 객체. 계속 늘면 누수'], [/^new_space$/, '새 객체'], [/large_object/, '큰 객체'], [/^code/, '기계어로 바꾼 코드'], [/trusted|read_only|shared/, '엔진이 쓰는 곳']];
  function more(rt) {
    const el = $('rtMore');
    if (!rt || R.past) { el.innerHTML = ''; return; }
    const java = isJava(), areas = (rt.areas || []).filter((a) => a && a.used > 0).sort((a, b) => b.used - a.used).slice(0, 10);
    const n = (v) => (v == null ? null : Math.round(v).toLocaleString());
    const rows = [
      ...(java && rt.run != null ? [['스레드', `실행 중 <b>${rt.run}</b> · 기다림 <b>${rt.waitN}</b> · <span class="${rt.blocked ? 'st warning' : ''}">락에 막힘 <b>${rt.blocked}</b></span>`]] : []),
      ...(java ? [['뒤에서 도는 스레드', rt.daemon == null ? null : `${n(rt.daemon)}개 <span class="note">(데몬 — 이것만 남으면 프로그램이 끝납니다)</span>`], ['불러온 클래스', rt.classes == null ? null : `${n(rt.classes)}개`], ['힙 밖의 메모리', rt.nonHeap == null ? null : `${mb(rt.nonHeap)} <span class="note">(클래스 · 코드)</span>`]] : []),
      ['열린 파일 · 소켓', rt.fds == null ? null : `${n(rt.fds)}개 <span class="note">계속 늘기만 하면 닫지 않는 곳이 있습니다</span>`],
      ...(rt.lang === 'node' ? [['열린 연결 (TCP)', rt.socks == null ? null : `${n(rt.socks)}개`], ['열린 핸들', rt.handles == null ? null : `${n(rt.handles)}개 <span class="note">연결 · 타이머 · 파일</span>`], ['힙 밖의 메모리', rt.ext == null ? null : `${mb(rt.ext)} <span class="note">(Buffer 등)</span>`], ['이벤트 루프 평균 지연', rt.lag == null ? null : `${rt.lag.toFixed(1)} ms`]] : []),
    ].filter((r) => r[1] != null);
    el.innerHTML = (areas.length ? `<div class="panel"><h2>메모리 구역 <span class="note">어디에 얼마나 찼는지</span></h2><div class="rtA">${areas.map((a) => { const p = a.max ? Math.min(100, (a.used / a.max) * 100) : 0, say = (AREA.find(([re]) => re.test(a.name)) || [0, ''])[1]; return `<span title="${esc(say)}"><b class="mono">${esc(a.name)}</b>${say ? `<div class="note">${say}</div>` : ''}</span><i><b style="width:${p}%${a.fixed && p >= 90 ? ';background:' + C.warn : ''}"></b></i><span>${mb(a.used)} <span class="note">/ ${mb(a.max)}${a.fixed === 0 ? ' 확보' : ''}</span></span>`; }).join('')}</div></div>` : '') +
      (rows.length ? `<div class="panel"><h2>안쪽 상태</h2><dl class="kv">${rows.map(([k, x]) => `<dt>${k}</dt><dd>${x}</dd>`).join('')}</dl></div>` : '');
  }
  const STATUS = { wait: ['warning', '… 실행 중'], done: ['ok', '✓ 완료'], fail: ['critical', '✕ 실패'], timeout: ['critical', '✕ 응답 없음'] };

  function render() {
    const rt = R.last && R.last.rt;
    const pools = (R.last && R.last.pools) || [];
    const java = isJava();
    insts(); more(rt);
    if (!rt) {
      $('rtLead').style.display = '';
      $('rtLead').className = 'verdict';
      $('rtLead').innerHTML = '런타임 지표가 아직 들어오지 않았습니다. 에이전트를 최신 버전으로 바꾸면 5초마다 들어옵니다.';
      $('rtKpis').innerHTML = '';
    } else {
      const stale = Date.now() - R.last.t > 20000;
      $('rtLead').className = 'verdict';
      $('rtLead').innerHTML = stale ? `<span class="st critical">✕ 멈춤</span> 마지막 런타임 지표가 ${fmtTime(R.last.t)} 에 들어온 뒤로 끊겼습니다. 아래 숫자는 그때 값입니다.` : verdict(rt, pools);
      $('rtLead').style.display = $('rtLead').innerHTML ? '' : 'none';
      const heapPct = rt.heapMax ? (rt.heap / rt.heapMax) * 100 : 0;
      if (R.past) {
        $('rtLead').style.display = 'none'; // 지금 상태에 대한 말이라 지난 기간에는 맞지 않는다
        const int = (v) => String(Math.round(v)), memo = (f) => (r) => { const v = f(r); return v == null ? null : v / MB; };
        $('rtKpis').innerHTML = spanTiles(R.rows, [
          isPy() ? ['메모리 (RSS)', memo((r) => r.rss), ' MB', int] : ['힙 메모리', memo((r) => r.heap), ' MB', int],
          java || isPy() ? ['스레드', (r) => r.threads, '개', int] : ['이벤트 루프 지연', (r) => r.lagMax, 'ms', int],
          isPy() ? ['GC', (r) => r.gcN, '번', int] : ['GC', (r) => r.gcMs, 'ms/초', int],
          ['프로세스 CPU', (r) => r.cpu, '%', int],
        ]);
      } else if (isPy()) $('rtKpis').innerHTML = kpiTiles([
        ['메모리 (RSS)', mb(rt.rss).split(' ')[0], mb(rt.rss).split(' ')[1], '운영체제가 본 이 프로세스의 메모리'],
        ['스레드', rt.threads, '개', '계속 늘기만 하면 스레드가 새고 있는 것입니다'],
        ['GC', rt.gcN || 0, '번', '최근 5초 동안 메모리 정리가 돈 횟수'],
        ['프로세스 CPU', (rt.cpu || 0).toFixed(0), '%', '코어 하나를 다 쓰면 100%'],
      ]);
      else $('rtKpis').innerHTML = kpiTiles([
        ['힙 메모리', mb(rt.heap).split(' ')[0], mb(rt.heap).split(' ')[1], `한도 ${mb(rt.heapMax)} 의 ${heapPct.toFixed(0)}%`, over(heapPct, 85)],
        java ? ['스레드', rt.threads, '개', `가장 많았을 때 ${rt.threadsPeak || rt.threads}개${rt.deadlocked ? ` · 교착 ${rt.deadlocked}개` : ''}`, rt.deadlocked ? 'critical' : 'ok'] : ['이벤트 루프 지연', Math.round(rt.lagMax), 'ms', `최근 5초 중 가장 길게 멈춘 시간 · 평균 ${rt.lag.toFixed(1)}ms`, over(rt.lagMax, 200)],
        ['GC', Math.round((rt.gcMs || 0) / 5), 'ms/초', `최근 5초 동안 ${rt.gcN || 0}번${rt.gcMajor ? ` (큰 정리 ${rt.gcMajor}번)` : ''}`, over((rt.gcMs || 0) / 5, 100)],
        ['프로세스 CPU', rt.cpu.toFixed(0), '%', '코어 하나를 다 쓰면 100%'],
        ['전체 메모리 (RSS)', mb(rt.rss).split(' ')[0], mb(rt.rss).split(' ')[1], '운영체제가 본 이 프로세스의 메모리'],
      ]);
    }
    const py = isPy();
    if ($('rtH1')) $('rtH1').innerHTML = py ? '메모리 (RSS) <span class="note">MB · 계속 오르기만 하면 메모리 누수를 의심합니다</span>' : '힙 메모리 <span class="note">MB · 계속 오르기만 하면 메모리 누수를 의심합니다</span>';
    if ($('rtH3')) $('rtH3').innerHTML = py ? 'GC 횟수 <span class="note">번 · 메모리 정리가 돈 횟수</span>' : 'GC 에 쓴 시간 <span class="note">1초당 ms · 메모리 정리 때문에 멈춘 시간</span>';
    $('rtH2').innerHTML = java || py ? '스레드 수 <span class="note">개 · 계속 늘기만 하면 스레드가 새고 있는 것입니다</span>' : '이벤트 루프 지연 <span class="note">ms · 높으면 모든 요청이 함께 느려집니다</span>';
    $('rtPools').innerHTML = poolRows(pools);
    const admin = typeof ME !== 'undefined' && ME && ME.role === 'admin';
    const busy = R.diags.some((d) => d.status === 'wait');
    $('rtDiagBtns').innerHTML = DIAG[py ? 'python' : java ? 'java' : 'node'].map(([k, label, tip]) => `<button class="chip" data-diag="${k}" title="${esc(tip)}" ${admin && !busy && rt ? '' : 'disabled'}>${label}</button>`).join('') +
      (java ? `<span style="display:inline-flex;gap:6px"><input class="inp" id="rtCls" placeholder="클래스 이름 (어느 jar 에서 왔나)" aria-label="클래스 찾기" style="width:230px" value="${esc(find)}" ${admin && rt ? '' : 'disabled'}><button class="chip" data-diag="class" ${admin && !busy && rt ? '' : 'disabled'}>클래스 찾기</button></span>` : '') + (admin ? '' : '<span class="note" style="align-self:center">보기 전용 계정은 실행할 수 없습니다</span>') + (busy ? '<span class="note" style="align-self:center">실행 중입니다…</span>' : '');
    $('rtDiagList').innerHTML = R.diags.length
      ? '<table class="rules"><thead><tr><th>언제</th><th>종류</th><th>상태</th><th>실행한 사람</th><th></th></tr></thead><tbody>' +
        R.diags.map((d) => `<tr><td>${fmtStamp(d.t)}</td><td>${KIND_NAME[d.kind] || d.kind}</td><td><span class="st ${STATUS[d.status][0]}">${STATUS[d.status][1]}</span></td><td>${esc(d.by || '')}</td><td>${d.status === 'done' || d.status === 'fail' ? `<button class="chip" data-view="${d.id}">${openDiag === d.id ? '닫기' : '결과 보기'}</button>` : d.status === 'timeout' ? '<span class="note">에이전트가 답하지 않았습니다 (버전이 낮거나 WATCHING_DIAG=0)</span>' : ''}</td></tr>`).join('') + '</tbody></table>'
      : '<div class="note">아직 실행한 진단이 없습니다. 위 버튼을 누르면 몇 초 안에 결과가 여기에 나타납니다.</div>';
    const i = R.info;
    $('rtInfo').innerHTML = i
      ? [['언어', i.lang === 'java' ? 'Java (JVM)' : i.lang === 'python' ? 'Python' : 'Node.js'], ['버전', i.version], ['프로세스 ID', i.pid], ['실행 파일', i.entry], ['플랫폼', `${i.platform || ''} ${i.arch || ''}`], ['켜진 지', rt ? upText(rt.up) : '–'], ['서버', i.host], ['에이전트', i.agentV], ...(i.vm ? [['JVM', i.vm]] : []), ...(i.gc ? [['GC 방식', i.gc]] : [])]
        .filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `<div style="display:flex;gap:12px;padding:3px 0"><span class="note" style="width:110px">${k}</span><span class="mono">${esc(String(v))}</span></div>`).join('')
      : '<div class="note">실행 환경 정보는 에이전트가 시작한 뒤 1분 안에 들어옵니다.</div>';
  }

  const bar = (pct, color) => `<div class="stack" style="width:160px;display:inline-flex;vertical-align:middle"><i style="flex:${Math.max(0.5, pct)};background:${color || C.blue}"></i><i style="flex:${Math.max(0, 100 - pct)};background:var(--surface-2)"></i></div>`;
  const shortFile = (f) => String(f || '').replace(/\\/g, '/').split('/').slice(-3).join('/');
  function diagHtml(d) {
    const x = d.data || {};
    if (d.status === 'fail') return `<div class="errbox"><span class="st critical">✕ 실패</span> ${esc(x.error || '')}</div>`;
    if (d.kind === 'cpu') {
      const top = x.top || [];
      const idle = top.find((t) => t.fn === '(idle)');
      const work = top.filter((t) => !['(idle)', '(program)', '(garbage collector)'].includes(t.fn));
      return `<div class="verdict" style="margin:8px 0">${Number(x.sec) || 0}초 동안 CPU 를 ${idle ? `<b>${(100 - idle.pct).toFixed(0)}%</b> 썼고 나머지는 쉬었습니다.` : '계속 썼습니다.'} ${work[0] ? `가장 많이 쓴 함수는 <b class="mono">${esc(work[0].fn)}</b> (${work[0].pct.toFixed(1)}%) 입니다.` : ''}</div>` +
        '<table class="rules"><thead><tr><th>#</th><th>함수</th><th>위치</th><th>쓴 시간</th><th>비중</th></tr></thead><tbody>' +
        work.slice(0, 25).map((t, i) => `<tr><td>${i + 1}</td><td class="mono">${esc(t.fn)}</td><td class="mono note" title="${esc(t.file)}">${esc(shortFile(t.file))}${t.file ? ':' + (Number(t.line) || 0) : ''}</td><td>${fmtMs(t.ms)}</td><td>${bar(t.pct)} ${t.pct.toFixed(1)}%</td></tr>`).join('') + '</tbody></table>';
    }
    if (d.kind === 'heap') {
      return `<div class="verdict" style="margin:8px 0">힙 덤프를 서버 <b>${esc(x.host || '')}</b> 의 파일로 저장했습니다 (${fmtBytes(x.bytes || 0)}, ${fmtMs(x.tookMs || 0)} 걸림).<br><span class="mono">${esc(x.file || '')}</span><br><span class="note">메모리 내용에 개인정보가 들어 있을 수 있어 수집 서버로 가져오지 않습니다. ${String(x.file || '').endsWith('.hprof') ? 'Eclipse MAT 나 VisualVM 으로 엽니다.' : '크롬 개발자 도구 → Memory → Load 로 엽니다.'}</span></div>` + spaces(x.heapSpaces);
    }
    if (d.kind === 'threads') {
      const th = x.threads || [];
      const by = {};
      th.forEach((t) => { by[t.state] = (by[t.state] || 0) + 1; });
      const NAME = { RUNNABLE: '실행 중', BLOCKED: '락을 기다림', WAITING: '기다림', TIMED_WAITING: '시간 정해 기다림', NEW: '시작 전', TERMINATED: '끝남' };
      const blocked = th.filter((t) => t.state === 'BLOCKED');
      return `<div class="verdict" style="margin:8px 0">스레드 <b>${th.length}개</b> — ${Object.entries(by).map(([s, n]) => `${esc(NAME[s] || s)} ${Number(n) || 0}`).join(' · ')}.` +
        (x.deadlocked && x.deadlocked.length ? `<br><span class="st critical">✕ 교착 상태</span> 스레드 ${x.deadlocked.map((n) => `<b class="mono">${esc(n)}</b>`).join(', ')} 가 서로의 락을 기다리며 영원히 멈춰 있습니다.` : blocked.length ? `<br><span class="st warning">! 락 대기</span> ${blocked.length}개 스레드가 다른 스레드가 쥔 락을 기다리고 있습니다.` : '') + '</div>' +
        [...th].sort((a, b) => (b.state === 'BLOCKED') - (a.state === 'BLOCKED') || (b.state === 'RUNNABLE') - (a.state === 'RUNNABLE')).map((t) =>
          `<details class="log" data-th="${esc(t.state)}" style="padding:4px 0"><summary style="display:grid;grid-template-columns:var(--tcol,120px minmax(140px,240px) minmax(0,1fr));gap:10px;align-items:baseline;cursor:pointer"><span class="st ${t.state === 'BLOCKED' ? 'critical' : t.state === 'RUNNABLE' ? 'ok' : ''}">${esc(NAME[t.state] || t.state)}</span><b class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.name)}</b><span class="note" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${t.lock ? `기다리는 락: ${esc(t.lock)}${t.owner ? ` (쥐고 있는 스레드: ${esc(t.owner)})` : ''} · ` : ''}${esc((t.stack || [])[0] || '')}</span></summary>${t.id ? `<div class="note" style="padding:4px 0">번호 <b class="mono">${esc(String(t.id))}</b>${t.cpuMs >= 0 ? ` · 지금까지 CPU ${fmtMs(t.cpuMs)}` : ''}${t.blockedN != null ? ` · 락에 막힌 횟수 ${Number(t.blockedN).toLocaleString()} · 기다린 횟수 ${Number(t.waitedN).toLocaleString()}` : ''}${t.daemon ? ' · 뒤에서 도는 스레드(데몬)' : ''}</div>` : ''}<pre class="sqlfull">${esc((t.stack || []).join('\n'))}</pre></details>`).join('');
    }
    if (d.kind === 'env') {
      const f = find.toLowerCase(), hit = (r) => !f || r.join(' ').toLowerCase().includes(f), tb = (title, l, note = '') => { const s = (l || []).filter(hit); return (l || []).length ? `<details class="log" ${title.startsWith('라이브러리') || f ? 'open' : ''}><summary style="display:block;cursor:pointer;padding:6px 0"><b>${title}</b> <span class="note">${s.length}${f ? ' / ' + l.length : ''}개${note}</span></summary><table class="rules envT"><tbody>${s.slice(0, 1000).map((r) => `<tr><td class="mono">${esc(r[0])}</td><td class="mono">${r[1] === '***' ? '<span class="note">가림</span>' : esc(r[1] || '–')}</td>${r.length > 2 ? `<td class="num note">${r[2] ? (isJava() ? `클래스 ${r[2].toLocaleString()}개 사용` : '사용 중') : '불러오지 않음'}</td>` : ''}</tr>`).join('')}</tbody></table></details>` : ''; };
      return `<div class="verdict" style="margin:8px 0">라이브러리 <b>${(x.libs || []).length}개</b>, 환경 변수 ${(x.env || []).length}개, 설정값 ${(x.props || []).length}개입니다. 비밀번호 · 키 · 토큰으로 보이는 값은 가렸습니다.</div><input class="inp" id="rtFind" placeholder="이름이나 값으로 거르기 (예: log4j)" aria-label="거르기" style="min-width:260px;margin-bottom:6px" value="${esc(find)}">` +
        tb('라이브러리와 버전', x.libs, isJava() ? ' · 실제로 클래스를 불러온 것만' : '') + tb('실행 옵션', (x.args || []).map((a) => { const i = a.indexOf('='); return i > 0 ? [a.slice(0, i), a.slice(i + 1)] : [a, '']; })) + tb(isJava() ? '시스템 설정값 (-D)' : '구성 요소 · 설정', x.props) + tb('환경 변수', x.env);
    }
    if (d.kind === 'class') {
      const l = x.list || [], jars = [...new Set(l.map((c) => c.jar))];
      return `<div class="verdict" style="margin:8px 0">이름에 <b class="mono">${esc(x.q || '')}</b> 이(가) 든 클래스 <b>${Number(x.total) || 0}개</b>${l.length < x.total ? ` (앞의 ${l.length}개만 보여 줍니다)` : ''}${jars.length ? ` · ${jars.length === 1 ? '모두 <b class="mono">' + esc(jars[0]) + '</b> 에서 왔습니다' : `파일 ${jars.length}곳에서 왔습니다`}` : '. 아직 불러오지 않았거나 이름이 다릅니다'}.</div>` + (l.length ? `<table class="rules envT"><thead><tr><th>클래스</th><th>들어 있는 파일</th><th>불러온 것</th></tr></thead><tbody>${l.map((c) => `<tr><td class="mono">${esc(c.name)}</td><td class="mono">${esc(c.jar)}</td><td class="mono note">${esc(c.loader)}</td></tr>`).join('')}</tbody></table>` : '');
    }
    if (d.kind === 'histo') {
      const rows = x.classes || [];
      const total = x.totalBytes || rows.reduce((a, r) => a + r.bytes, 0) || 1;
      return `<div class="verdict" style="margin:8px 0">힙에 살아 있는 객체 <b>${fmtBytes(total)}</b> 중 가장 많이 차지하는 것은 <b class="mono">${esc((rows[0] || {}).name || '')}</b> 입니다.</div>` +
        '<table class="rules"><thead><tr><th>#</th><th>클래스</th><th>객체 수</th><th>크기</th><th>비중</th></tr></thead><tbody>' +
        rows.slice(0, 30).map((r, i) => `<tr><td>${i + 1}</td><td class="mono">${esc(r.name)}</td><td>${(Number(r.count) || 0).toLocaleString()}</td><td>${fmtBytes(r.bytes)}</td><td>${bar((r.bytes / total) * 100)} ${((r.bytes / total) * 100).toFixed(1)}%</td></tr>`).join('') + '</tbody></table>';
    }
    // snapshot (Node.js)
    const act = x.active || [];
    return `<div class="verdict" style="margin:8px 0">그 순간 처리 중이던 요청은 <b>${act.length}건</b>입니다.${act.length ? ` 가장 오래된 것은 <b class="mono">${esc([...act].sort((a, b) => b.elapsed - a.elapsed)[0].service)}</b> (${fmtMs([...act].sort((a, b) => b.elapsed - a.elapsed)[0].elapsed)} 째) 입니다.` : ' 요청이 없는데도 느리다면 아래 실행 위치를 보세요.'}</div>` +
      (act.length ? '<table class="rules"><thead><tr><th>요청</th><th>지금 멈춰 있는 단계</th><th>지난 시간</th></tr></thead><tbody>' + [...act].sort((a, b) => b.elapsed - a.elapsed).slice(0, 30).map((a) => `<tr><td class="mono">${esc(a.service)}</td><td class="mono note">${esc(a.step || '(애플리케이션 코드 실행 중)')}</td><td>${fmtMs(a.elapsed)}</td></tr>`).join('') + '</tbody></table>' : '') +
      
      `<div class="note">열려 있는 것 (연결 · 타이머 등): ${Object.entries(x.handles || {}).map(([k, n]) => `${esc(k)} ${Number(n) || 0}`).join(' · ') || '–'}</div>` + spaces(x.heapSpaces);
  }
  const spaces = (list) => (list && list.length
    ? '<div class="note" style="margin-top:10px">메모리 구역별 사용량</div><table class="rules"><tbody>' + list.filter((s) => s.size > 0).map((s) => `<tr><td class="mono">${esc(s.name)}</td><td>${fmtBytes(s.used)} / ${fmtBytes(s.size)}</td><td>${bar((s.used / s.size) * 100)}</td></tr>`).join('') + '</tbody></table>'
    : '');

  async function showDiag(id) {
    openDiag = openDiag === id ? null : id;
    if (!openDiag) { $('rtDiagView').innerHTML = ''; shown = null; render(); return; }
    const res = await fetch('/api/diag/' + id).catch(() => null);
    if (!res || !res.ok) { const e = res ? await res.json().catch(() => ({})) : {}; $('rtDiagView').innerHTML = `<div class="note" style="margin-top:10px">${esc(e.error || '결과를 읽지 못했습니다')}</div>`; return; }
    const d = shown = await res.json();
    if (d.kind === 'env') find = '';
    $('rtDiagView').innerHTML = `<h2 style="margin-top:14px">${KIND_NAME[d.kind] || d.kind} <span class="note">${fmtStamp(d.t)} 실행</span></h2>` + diagHtml(d);
    render();
  }

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-diag]');
    if (b && !b.disabled && showing('app-runtime')) {
      if (b.dataset.diag === 'heap' && !(await askConfirm('힙 덤프는 메모리가 클수록 애플리케이션이 몇 초 동안 멈출 수 있고, 그 서버의 디스크에 큰 파일을 만듭니다. 실행할까요?', { title: '힙 덤프', ok: '실행', danger: true }))) return;
      b.disabled = true;
      const res = await postJson('/api/diag', { app: cur.name, kind: b.dataset.diag, sec: 10, inst: INST || undefined, q: b.dataset.diag === 'class' ? $('rtCls').value : undefined });
      if (res && res.ok && res.id) { await load(); waitFor(res.id); } else { b.disabled = false; if (res && res.error) tell(res.error); }
      return;
    }
    const ri = e.target.closest('[data-rtinst]');
    if (ri && showing('app-runtime')) { INST = INST === ri.dataset.rtinst ? '' : ri.dataset.rtinst; load(); return; }
    const v = e.target.closest('button[data-view]');
    if (v && showing('app-runtime')) showDiag(v.dataset.view);
  });
  document.addEventListener('input', (e) => {
    if (e.target.id === 'rtCls') find = e.target.value;
    if (e.target.id !== 'rtFind' || !shown) return;
    find = e.target.value;
    $('rtDiagView').innerHTML = `<h2 style="margin-top:14px">${KIND_NAME[shown.kind]} <span class="note">${fmtStamp(shown.t)} 실행</span></h2>` + diagHtml(shown);
    const i = $('rtFind'); i.focus(); i.setSelectionRange(find.length, find.length);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'rtCls') document.querySelector('button[data-diag="class"]').click(); });
  // 결과가 오면 저절로 펼친다
  async function waitFor(id) {
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const res = await fetch('/api/diag/' + id).catch(() => null);
      if (!res || !res.ok) return;
      const d = await res.json();
      if (d.status !== 'wait') { await load(); if (d.status !== 'timeout') { openDiag = null; showDiag(id); } return; }
    }
  }

  let lastKey = '';
  setInterval(() => {
    if (!showing('app-runtime')) { lastKey = ''; return; }
    const key = `${cur.name}|${RANGE}|${FIXED ? FIXED.from : ''}`;
    if (key !== lastKey) { if (lastKey.split('|')[0] !== cur.name) { INST = ''; find = ''; } lastKey = key; R = null; openDiag = null; shown = null; $('rtDiagView').innerHTML = ''; load(); }
  }, 300);
  setInterval(() => { if (showing('app-runtime') && !FIXED) load(); }, 5000);
})();
