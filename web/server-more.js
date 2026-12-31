// 서버 > 한눈에 보기 · 디스크 · 네트워크: CPU 와 메모리를 무엇에 썼는지, 랜카드 · 디스크 하나하나가 어떤지 보여 준다.
(() => {
  'use strict';
  const MBs = (v) => (v >= 1048576 ? `${(v / 1048576).toFixed(v >= 10485760 ? 0 : 1)} MB/s` : v >= 1024 ? `${(v / 1024).toFixed(0)} KB/s` : `${Math.round(v)} B/s`);
  const p1 = (v) => (v == null ? '–' : `${v < 10 ? (+v.toFixed(1)) : v.toFixed(0)}%`);
  const CPU = [['us', '프로그램', 0], ['sy', '운영체제', 1], ['wa', '디스크 대기', 3], ['st', '빼앗긴 시간', 4]];
  // 그래프를 나누어 칠할 때 쓰는 값: 실시간 한 점(live)과 지난 기간의 한 줄(hist)에서 꺼내는 법
  const part = (label, i, live, hist) => ({ label, color: C.series[i], live, hist });
  const cpuParts = CPU.map(([k, label, c], i) => part(label, c, (s) => (s.cpuX ? s.cpuX[i] : null), (r) => r[k]));
  const memParts = [
    part('쓰는 중', 0, (s) => (s.memTotal ? (s.memUsed / s.memTotal) * 100 : null), (r) => r.mem),
    part('파일 캐시', 2, (s) => (s.memX && s.memTotal ? Math.min(100 - (s.memUsed / s.memTotal) * 100, (s.memX.cache / s.memTotal) * 100) : null), (r) => (r.cache == null ? null : Math.min(100 - r.mem, r.cache))),
    { ...part('스왑 사용률', 1, (s) => (s.memX && s.memX.swT ? (s.memX.sw / s.memX.swT) * 100 : null), (r) => r.swap), line: true },
  ];

  // 숫자를 읽을 줄 몰라도 되게, 눈에 띄는 것만 말로 풀어 준다. [등급, 글, 갈 메뉴]
  function reasons(sv, samples) {
    const out = [], near = samples.slice(-10), avg = (f) => { const v = near.map(f).filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };
    const wa = avg((s) => s.cpuX && s.cpuX[2]), st = avg((s) => s.cpuX && s.cpuX[3]), th = avg((s) => s.cpuX && s.cpuX[4]), sy = avg((s) => s.cpuX && s.cpuX[1]);
    if (wa >= 15) out.push(['warning', `CPU 가 디스크를 기다리느라 <b>${p1(wa)}</b>를 놀고 있습니다. CPU 를 늘려도 빨라지지 않습니다 — 디스크를 많이 쓰는 프로그램을 찾으세요.`, 'disk']);
    if (st >= 5) out.push(['warning', `가상 서버가 CPU 차례를 <b>${p1(st)}</b> 빼앗기고 있습니다. 같은 물리 서버의 다른 가상 서버가 바쁘다는 뜻입니다.`, '']);
    if (th >= 5) out.push(['warning', `컨테이너가 CPU 한도에 걸려 <b>${p1(th)}</b>의 시간 동안 멈춰 있었습니다. 한도를 늘리거나 일을 줄여야 합니다.`, 'proc']);
    if (sy >= 30) out.push(['warning', `CPU 의 <b>${p1(sy)}</b>를 운영체제가 쓰고 있습니다. 보통은 프로그램이 대부분을 씁니다 — 연결이나 작은 파일 읽기가 지나치게 잦을 때 이렇게 됩니다.`, 'conns']);
    const io = avg((s) => s.memX && (s.memX.in || 0) + (s.memX.out || 0)), sw = sv.memX && sv.memX.swT ? (sv.memX.sw / sv.memX.swT) * 100 : 0;
    if (io > 1048576 && sw >= 5) out.push(['warning', `메모리가 모자라 디스크(스왑)로 1초에 <b>${fmtBytes(io)}</b>를 옮기고 있습니다. 서버가 크게 느려지는 원인입니다.`, 'proc']);
    const bad = (sv.nics || []).filter((n) => (n.err || 0) + (n.drop || 0) > 0);
    if (bad.length) out.push(['warning', `네트워크 <b>${esc(bad[0].name)}</b> 에서 패킷이 깨지거나 버려지고 있습니다 (1초에 ${+(bad[0].err + bad[0].drop).toFixed(1)}개).`, 'disk']);
    const full = (sv.nics || []).find((n) => n.mbps > 0 && (Math.max(n.rx, n.tx) * 8) / 1e6 / n.mbps >= 0.8);
    if (full) out.push(['warning', `네트워크 <b>${esc(full.name)}</b> 가 낼 수 있는 속도의 80% 넘게 쓰고 있습니다.`, 'conns']);
    const cw = ((SV().procs || {}).states || {}).cw || 0;
    if (cw >= 100) out.push(['warning', `상대는 끊었는데 이쪽 프로그램이 닫지 않은 연결이 <b>${cw}개</b> 있습니다. 프로그램이 연결을 돌려주지 않는 버그일 때 이렇게 됩니다.`, 'conns']);
    return out;
  }
  const kv = (rows) => rows.filter((r) => r[1] != null && r[1] !== '').map(([k, v, t]) => `<dt${t ? ` data-help="${esc(t)}"` : ''}>${k}</dt><dd>${v}</dd>`).join('');
  function dash(sv) {
    const el = $('sSplit');
    if (!el) return;
    const past = !!RANGE;
    if (!sv || (!sv.cpuX && !sv.memX)) { el.innerHTML = sv ? '<div class="note">CPU 와 메모리를 나누어 보려면 이 서버의 에이전트를 새 버전으로 바꿔 주세요 (관리 → 에이전트).</div>' : ''; return; }
    const c = sv.cpuX || [], x = sv.memX || {}, rs = past ? [] : reasons(sv, SV().samples);
    const bar = (parts) => `<div class="splitbar">${parts.filter((p) => p[1] > 0.4).map((p) => `<i style="width:${p[1]}%;background:${C.series[p[2]]}" title="${p[0]} ${p1(p[1])}"></i>`).join('')}</div>`;
    const memPct = (v) => (sv.memTotal ? (v / sv.memTotal) * 100 : 0);
    const left = Math.max(0, sv.memTotal - sv.memUsed);
    el.innerHTML = rs.map(([lv, t, page]) => `<div class="verdict ${lv}" style="margin-bottom:8px">! ${t}${page ? ` <button class="chip" data-svgo="${page}">${{ disk: '디스크 보기', proc: '프로세스 보기', conns: '연결 보기' }[page]} →</button>` : ''}</div>`).join('') +
      `<div class="row c2">` +
      (c.length ? `<div class="panel"><h2>CPU 를 무엇에 쓰나 <span class="note">지금 · 모든 코어를 합쳐</span></h2>${bar(CPU.map(([, l, col], i) => [l, c[i] || 0, col]))}<dl class="kv">${kv([
        ['<i class="sw" style="background:' + C.series[0] + '"></i>프로그램 (user)', p1(c[0]), '실행 중인 프로그램이 쓴 시간입니다. 대부분이 여기여야 정상입니다.'],
        ['<i class="sw" style="background:' + C.series[1] + '"></i>운영체제 (system)', p1(c[1]), '파일 읽기, 네트워크, 프로세스 전환처럼 운영체제가 대신 해 준 일에 쓴 시간입니다.'],
        ...(/^Win/i.test(sv.os || '') ? [] : [['<i class="sw" style="background:' + C.series[3] + '"></i>디스크 대기 (iowait)', p1(c[2]), 'CPU 는 놀고 있는데 디스크가 끝나기를 기다린 시간입니다. 사용률에는 들어가지 않습니다. 높으면 병목은 CPU 가 아니라 디스크입니다.'],
        ['<i class="sw" style="background:' + C.series[4] + '"></i>빼앗긴 시간 (steal)', p1(c[3]), '가상 서버가 쓰려고 했지만 물리 서버가 다른 가상 서버에 차례를 준 시간입니다.']]),
        ...(c[4] != null ? [['한도에 걸려 멈춤', p1(c[4]), '컨테이너의 CPU 한도를 다 써서 다음 차례까지 멈춘 시간의 비율입니다.']] : []),
      ])}</dl></div>` : '') +
      (x.cache != null ? `<div class="panel"><h2>메모리를 무엇에 쓰나 <span class="note">지금 · 전체 ${fmtBytes(sv.memTotal)}</span></h2>${bar([['쓰는 중', memPct(sv.memUsed), 0], ['파일 캐시', Math.min(memPct(left), memPct(x.cache)), 2]])}<dl class="kv">${kv([
        ['<i class="sw" style="background:' + C.series[0] + '"></i>쓰는 중', `${fmtBytes(sv.memUsed)} <span class="note">${p1(memPct(sv.memUsed))}</span>`, '프로그램이 실제로 쓰고 있어 비울 수 없는 메모리입니다.'],
        ['<i class="sw" style="background:' + C.series[2] + '"></i>파일 캐시', `${fmtBytes(x.cache)} <span class="note">모자라면 바로 비워 줍니다</span>`, '파일을 빨리 읽으려고 남는 메모리에 잡아 둔 것입니다. 많아도 문제가 아닙니다.'],
        ['더 쓸 수 있는 양', fmtBytes(left)],
        ['<i class="sw" style="background:' + C.series[1] + '"></i>스왑', x.swT ? `${fmtBytes(x.sw)} / ${fmtBytes(x.swT)} <span class="note">${p1((x.sw / x.swT) * 100)}</span>` : '없음', '메모리가 모자랄 때 대신 쓰는 디스크 공간입니다. 훨씬 느립니다.'],
        ['스왑으로 옮긴 양', x.in != null && x.swT ? `꺼냄 ${MBs(x.in)} · 넣음 ${MBs(x.out)}` : null, '계속 0 보다 크면 메모리가 모자란 것입니다. 윈도우는 파일을 읽을 때도 "꺼냄"이 조금 올라갑니다.'],
        ['디스크까지 가서 읽은 횟수', x.flt != null ? `${x.flt}번/초` : null, '필요한 내용이 메모리에 없어 디스크에서 읽어 온 횟수(major page fault)입니다.'],
      ])}</dl></div>` : '') + '</div>';
  }
  // 카드 하나의 추이. 표의 줄을 누르면 바뀐다
  let N = null, nicPick = '', nicBusy = false;
  const nicRows = (i) => () => (N && N.name === cur.name ? N.nics[nicPick] || [] : []).map((r) => ({ t: r[0], v: r[i] / 1024 }));
  const nicOwn = () => (N ? { from: N.from, to: N.to, past: true } : { from: Date.now() - 1800000, to: Date.now(), past: true });
  for (const [id, i] of [['cNicRx', 1], ['cNicTx', 2]]) lineChart(id, nicRows(i), { own: nicOwn, min: 10, fmt: (v) => (v >= 10 || !v ? Math.round(v).toLocaleString('ko-KR') : v.toFixed(1)), tip: (v) => MBs(v * 1024) });
  async function loadNics() {
    if (nicBusy || !showing('server-disk')) return;
    const name = cur.name, same = still(() => cur.page), to = FIXED ? FIXED.to : Date.now(), from = FIXED ? FIXED.from : to - (RANGE || 1800000);
    nicBusy = true;
    const d = await fetch(`/api/server/${encodeURIComponent(name)}/nics?from=${from}&to=${to}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    nicBusy = false;
    if (!d || !same()) return;
    N = { ...d, name, from: Math.max(d.from, from) };
    drawNic();
  }
  function drawNic() {
    const ok = N && N.name === cur.name && Object.keys(N.nics).length > 0;
    $('nicChart').hidden = !ok;
    if (!ok) return;
    if (!N.nics[nicPick]) nicPick = Object.entries(N.nics).map(([k, l]) => [k, l.reduce((a, r) => a + r[1] + r[2], 0)]).sort((a, b) => b[1] - a[1])[0][0];
    $('nicName').textContent = nicPick;
    $('nicWhen').textContent = 'KB/s · ' + (FIXED ? '고른 기간' : RANGE > 86400000 ? '최근 하루' : RANGE ? '고른 기간' : '최근 30분');
    document.querySelectorAll('#nicBox tr[data-nic]').forEach((tr) => { const on = tr.dataset.nic === nicPick; tr.classList.toggle('sel', on); tr.querySelector('button').setAttribute('aria-pressed', on); });
    redraw();
  }
  let nicAt = '';
  setInterval(() => { if (!showing('server-disk')) { nicAt = ''; return; } const k = `${cur.name}|${RANGE}|${FIXED ? FIXED.from + '-' + FIXED.to : Math.floor(Date.now() / 10000)}`; if (k !== nicAt) { nicAt = k; loadNics(); } }, 400);
  document.addEventListener('click', (e) => { const tr = e.target.closest('#nicBox tr[data-nic]'); if (tr) { nicPick = tr.dataset.nic; drawNic(); $('nicChart').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } });
  function nics(sv) {
    const el = $('nicBox');
    if (!el) return;
    const list = (sv && sv.nics) || [];
    if (!list.length) { el.innerHTML = ''; return; }
    const busy = list.filter((n) => n.rx || n.tx), show = busy.length ? list : list.slice(0, 4);
    el.innerHTML = `<div class="panel" style="margin-top:12px"><h2 data-help="랜카드(네트워크 어댑터) 하나하나의 지금 값입니다. 깨짐 · 버림이 계속 늘면 케이블, 스위치, 드라이버를 의심하세요.">네트워크 어댑터 <span class="note">지금 · 줄을 누르면 아래에 그 카드의 추이가 나옵니다</span></h2><div style="overflow-x:auto"><table class="rules"><thead><tr><th>이름</th><th class="r">받는 양</th><th class="r">보내는 양</th><th class="r">패킷 (받음 · 보냄)</th><th class="r">깨짐 · 버림</th><th class="r">속도</th><th class="r">쓰는 비율</th></tr></thead><tbody>` +
      show.map((n) => { const use = n.mbps > 0 ? ((Math.max(n.rx, n.tx) * 8) / 1e6 / n.mbps) * 100 : null, bad = (n.err || 0) + (n.drop || 0); return `<tr data-nic="${esc(n.name)}" class="${n.name === nicPick ? 'sel' : ''}" style="cursor:pointer"><td class="mono"><button class="linky" type="button" aria-pressed="${n.name === nicPick}">${esc(n.name)}</button></td><td class="r">${MBs(n.rx)}</td><td class="r">${MBs(n.tx)}</td><td class="r">${(n.rp || 0).toLocaleString()} · ${(n.tp || 0).toLocaleString()}<span class="note">/초</span></td><td class="r">${bad > 0 ? `<span class="st warning">! ${+(n.err || 0).toFixed(1)} · ${+(n.drop || 0).toFixed(1)}</span>` : '없음'}</td><td class="r">${n.mbps ? (n.mbps >= 1000 ? `${+(n.mbps / 1000).toFixed(1)} Gbps` : `${n.mbps} Mbps`) : '–'}</td><td class="r">${use == null ? '–' : use < 0.1 ? '0%' : p1(use)}</td></tr>`; }).join('') + '</tbody></table></div></div>';
  }
  const ST = [['est', '맺어져 있음', '지금 통신할 수 있는 연결입니다.'], ['listen', '기다리는 포트', '접속을 받으려고 열어 둔 포트입니다.'], ['tw', '닫힌 뒤 정리 중', 'TIME_WAIT. 끊은 연결을 잠시 기억해 두는 상태로, 정상입니다. 수만 개면 새 연결을 만들 포트가 모자랄 수 있습니다.'], ['cw', '닫지 않음', 'CLOSE_WAIT. 상대는 끊었는데 이쪽 프로그램이 아직 닫지 않은 연결입니다. 계속 늘면 프로그램의 버그입니다.'], ['fin', '닫는 중', '서로 끊는 인사를 나누는 중입니다.'], ['syn', '맺는 중', '연결을 시도했지만 아직 답을 받지 못했습니다. 많으면 상대가 응답하지 않는 것입니다.']];
  const states = (s) => (s ? `<div class="stTiles">${ST.map(([k, l, h]) => { const n = s[k] || 0, warn = (k === 'cw' && n >= 100) || (k === 'syn' && n >= 50) || (k === 'tw' && n >= 20000); return `<div data-help="${esc(h)}"><span>${l}</span><b class="${warn ? 'st warning' : ''}">${warn ? '! ' : ''}${n.toLocaleString()}</b></div>`; }).join('')}</div>` : '');

  document.addEventListener('click', (e) => { const b = e.target.closest('[data-svgo]'); if (b) go('server', cur.name, b.dataset.svgo); });
  window.serverMore = { cpuParts, memParts, dash, nics, states, MBs };
})();
