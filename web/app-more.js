// 애플리케이션 "한눈에 보기" 의 실행 환경 줄: 처리 중인 요청 추이 · 프로세스 CPU · 메모리.
// 느려졌을 때 요청이 밀린 것인지, CPU 나 메모리가 모자란 것인지를 다른 메뉴로 가지 않고 본다.
(() => {
  const MB = 1048576;
  let R = null, busy = false;
  const mine = () => R && R.name === cur.name;
  const own = () => (R ? { from: R.from, to: R.to, past: R.past } : { from: Date.now() - 300000, to: Date.now(), past: false });
  const lang = () => ((R && ((R.info && R.info.lang) || (R.last && R.last.rt && R.last.rt.lang))) || '');
  const memOf = (r) => (lang() === 'python' ? r.rss : r.heap);
  const rows = (f) => () => (mine() ? R.rows.map((r) => ({ t: r.t, v: f(r) })) : []);
  lineChart('cAppAct', () => A().stats.map((s) => ({ t: s.t, v: s.active || 0 })), { min: 5, fmt: n0, tip: (v) => `${Math.round(v)}건 처리 중`, limit: () => rule('app', 'active'), pick: (t) => PICK.app(t) });
  lineChart('cAppCpu', rows((r) => r.cpu), { min: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, own });
  lineChart('cAppMem', rows((r) => memOf(r) / MB), { min: 50, fmt: n0, tip: (v) => `${v.toFixed(0)} MB 사용`, own });

  async function load() {
    if (!showing('app-dash') || busy) return;
    const name = cur.name, same = still(() => cur.page), to = FIXED ? FIXED.to : Date.now(), from = FIXED ? FIXED.from : to - (RANGE || LIVE);
    busy = true;
    const d = await fetch(`/api/app/${encodeURIComponent(name)}/runtime?from=${from}&to=${to}&inst=`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    busy = false;
    if (!d || !same()) return;
    R = { name, from, to, past: !!(RANGE || FIXED), ...d };
    draw();
  }
  function draw() {
    const has = mine() && R.rows.length > 0, l = has ? R.rows.at(-1) : null, rt = (R && R.last && R.last.rt) || {};
    $('aRunCpu').hidden = $('aRunMem').hidden = !has;
    $('aRun').className = 'row ' + (has ? 'c3' : '');
    if (!has) return;
    const kind = { java: '힙 메모리', python: '프로세스 메모리' }[lang()] || '힙 메모리', max = rt.heapMax && !R.past ? rt.heapMax : 0, use = max ? (l.heap / max) * 100 : 0;
    $('aRunCpuN').textContent = R.past ? '% · 프로세스' : `지금 ${Math.round(l.cpu)}% · 프로세스`;
    $('aRunMemN').innerHTML = `${kind} · MB${R.past ? '' : ` · 지금 ${Math.round(memOf(l) / MB).toLocaleString('ko-KR')}${max ? ` / 한도 ${Math.round(max / MB).toLocaleString('ko-KR')} <span class="${use >= 85 ? 'c-warning' : ''}">(${use >= 85 ? '! ' : ''}${use.toFixed(0)}%)</span>` : ''}`}`;
    redraw();
  }
  setInterval(() => { if (!RANGE && !FIXED) load(); }, 5000);
  document.addEventListener('click', (e) => { if (e.target.closest('[data-runmore]')) go('app', cur.name, 'runtime'); });
  window.appRun = { load };
})();
