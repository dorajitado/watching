// 네트워크 장비(SNMP) 화면: 응답 여부 · 장비 상태 결론 → 통신량 · CPU · 메모리 추이 → 포트별 상태 → 저장 공간 → 장비가 보낸 알림(트랩).
(() => {
  const bps = (v) => (v >= 1e9 ? (v / 1e9).toFixed(2) + ' Gbps' : v >= 1e6 ? (v / 1e6).toFixed(1) + ' Mbps' : v >= 1e3 ? (v / 1e3).toFixed(0) + ' Kbps' : Math.round(v || 0) + ' bps');
  const bpsAxis = (v) => (v >= 1e9 ? +(v / 1e9).toFixed(1) + 'G' : v >= 1e6 ? +(v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? +(v / 1e3).toFixed(1) + 'K' : String(Math.round(v)));
  const dur = (ms) => { const d = Math.floor(ms / 86400000), h = Math.floor((ms % 86400000) / 3600000), m = Math.floor((ms % 3600000) / 60000); return d ? `${d}일 ${h}시간` : h ? `${h}시간 ${m}분` : `${m}분`; };
  let view = { from: 0, to: 0, rows: [], health: [] };
  const pct = (v) => (v >= 10 ? Math.round(v) : +v.toFixed(1));
  const HOT = 90; // 이 % 를 넘으면 화면에서 주의로 표시한다 (알림을 보내지는 않는다)
  // 이 화면에만 필요한 칸은 여기서 만든다: CPU · 메모리 그래프, 저장 공간, 장비가 보낸 알림
  const ifsEl = $('netIfs');
  const hcEl = document.createElement('div'); hcEl.className = 'row c2'; hcEl.id = 'netHealthCharts'; hcEl.style.display = 'none';
  hcEl.innerHTML = '<div class="panel"><h2>CPU 사용률 <span class="note">% · 장비가 얼마나 바쁜지</span></h2><canvas class="line" id="cNetCpu"></canvas></div><div class="panel"><h2>메모리 사용률 <span class="note">% · 장비가 쓰고 있는 메모리</span></h2><canvas class="line" id="cNetMem"></canvas></div>';
  ifsEl.parentNode.insertBefore(hcEl, ifsEl);
  const diskEl = document.createElement('div'); diskEl.className = 'panel'; diskEl.id = 'netDisks'; diskEl.style.display = 'none';
  const trapEl = document.createElement('div'); trapEl.className = 'panel'; trapEl.id = 'netTraps'; trapEl.style.display = 'none';
  ifsEl.after(diskEl, trapEl);
  const fill = (el, html) => { el.innerHTML = html; el.style.display = html ? '' : 'none'; };
  const own = () => ({ from: view.from, to: view.to, past: true });
  lineChart('cNetIn', () => view.rows.map((r) => ({ t: r.t, v: r.inBps })), { own, min: 1e4, fmt: bpsAxis, tip: bps });
  lineChart('cNetOut', () => view.rows.map((r) => ({ t: r.t, v: r.outBps })), { own, min: 1e4, fmt: bpsAxis, tip: bps });
  const p100 = { own, max: 100, fmt: (v) => v.toFixed(0), tip: (v) => `${v.toFixed(1)}%` };
  lineChart('cNetCpu', () => view.health.map((r) => ({ t: r.t, v: r.cpu })), p100);
  lineChart('cNetMem', () => view.health.map((r) => ({ t: r.t, v: r.mem })), p100);
  // 장비 상태: 결론 한 줄 + 타일. 장비가 이 값을 알려 주지 않으면 아무것도 그리지 않는다
  function healthHtml(h, live) {
    if (!h) return '';
    const worst = h.disks && h.disks.length ? h.disks.reduce((a, d) => (d.used / d.size > a.used / a.size ? d : a)) : null, wp = worst ? (worst.used / worst.size) * 100 : null;
    const bad = [h.cpu >= HOT ? `CPU 사용률이 <b>${pct(h.cpu)}%</b> 로 거의 한계입니다` : '', h.memPct >= HOT ? `메모리를 <b>${pct(h.memPct)}%</b> 쓰고 있습니다` : '', wp >= HOT ? `저장 공간 <b>${esc(worst.name)}</b> 이(가) <b>${pct(wp)}%</b> 찼습니다` : ''].filter(Boolean);
    const ok = [h.cpu != null ? `CPU ${pct(h.cpu)}%` : '', h.memPct != null ? `메모리 ${pct(h.memPct)}%` : '', wp != null ? `저장 공간 ${pct(wp)}%` : '', h.temp != null ? `온도 ${pct(h.temp)}°C` : ''].filter(Boolean);
    const tiles = [];
    if (h.cpu != null) tiles.push(['CPU 사용률', pct(h.cpu), '%', h.cpuSrc === 'cisco' ? '시스코 방식 · 5분 평균 · 실제 장비 검증 전' : h.cpuN > 1 ? `코어 ${h.cpuN}개 평균` : '장비가 얼마나 바쁜지', h.cpu >= HOT ? 'warning' : undefined]);
    if (h.memPct != null) tiles.push(['메모리', pct(h.memPct), '%', `${fmtBytes(h.memUsed)} / ${fmtBytes(h.memTotal)}${h.memCache ? ' · 캐시 제외' : ''}`, h.memPct >= HOT ? 'warning' : undefined]);
    if (worst) tiles.push(['저장 공간', pct(wp), '%', `${h.disks.length > 1 ? '가장 많이 찬 곳 ' : ''}${worst.name} · ${fmtBytes(worst.used)} / ${fmtBytes(worst.size)}`, wp >= HOT ? 'warning' : undefined]);
    if (h.temp != null) tiles.push(['온도', pct(h.temp), '°C', `${h.tempN > 1 ? `센서 ${h.tempN}개 중 가장 높은 값` : '장비 안의 온도 센서'} · 실제 장비 검증 전`]);
    return `<div class="verdict" style="margin-top:10px">${bad.length ? `<span class="st warning">! 장비가 힘들어함</span> ${bad.join(' · ')}. 계속되면 통신이 느려지거나 끊길 수 있습니다.` : live ? `<span class="st ok">✓ 장비 상태 여유 있음</span> ${ok.join(' · ')}` : `<span class="note">끊기기 전 마지막 값</span> ${ok.join(' · ')}`}</div>` +
      `<div class="row kpis" style="margin-top:10px">${kpiTiles(tiles)}</div>`;
  }
  function disksHtml(h) {
    if (!h || !h.disks || !h.disks.length) return '';
    return `<h2>저장 공간 <span class="note">많이 찬 순서 · ${HOT}% 넘으면 주의</span></h2><table class="rules"><thead><tr><th>이름</th><th>찬 정도</th><th class="r">쓴 양</th><th class="r">전체</th></tr></thead><tbody>${h.disks.map((d) => { const p = Math.min(100, (d.used / d.size) * 100); return `<tr><td><b>${esc(d.name)}</b></td><td><div class="stack" style="width:140px;display:inline-flex;vertical-align:middle"><i style="flex:${p};background:${p >= HOT ? C.warn : C.blue}"></i><i style="flex:${100 - p};background:var(--surface-2)"></i></div> ${pct(p)}%${p >= HOT ? ' <span class="st warning">!</span>' : ''}</td><td class="r">${fmtBytes(d.used)}</td><td class="r">${fmtBytes(d.size)}</td></tr>`; }).join('')}</tbody></table>`;
  }
  // 장비가 스스로 보낸 알림(트랩). 아는 종류는 쉬운 말로, 모르는 종류는 온 그대로 보여 준다
  const stamp = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${fmtTime(t)}`; };
  function trapsHtml(list) {
    if (!Array.isArray(list) || !list.length) return '';
    return `<h2>장비가 보낸 알림(트랩) <span class="note">장비가 스스로 알려 온 일 · 최근 것부터 ${list.length}건</span></h2><table class="rules"><thead><tr><th>시각</th><th>무슨 일</th><th>함께 온 값</th></tr></thead><tbody>${list.map((x) => {
      const lv = ['ok', 'warning', 'serious', 'critical'].includes(x.lv) ? x.lv : '';
      const what = x.what ? `${lv ? `<span class="st ${lv}">${lv === 'ok' ? '✓' : '!'}</span> ` : ''}<b>${esc(x.what)}</b>${x.port ? ` — <b>${esc(x.port)}</b>` : ''} <span class="note">${esc(x.kind || '')}</span>` : `<b>이름을 모르는 알림</b> <span class="note">${esc(x.oid || '')}</span>`;
      const vars = (Array.isArray(x.vars) ? x.vars : []).filter(Array.isArray).map((v) => `${esc(v[0])} = ${esc(v[1])}`).join('<br>');
      return `<tr><td style="white-space:nowrap">${esc(stamp(x.t))}</td><td>${what}</td><td class="note" style="overflow-wrap:anywhere">${vars || '–'}</td></tr>`;
    }).join('')}</tbody></table>`;
  }
  let showDown = true, openPort = null, PV = { rows: [], info: null, from: 0, to: 0 };
  // 포트 하나의 추이: 표에서 줄을 누르면 표 위에 펼쳐진다
  const portEl = document.createElement('div'); portEl.className = 'panel'; portEl.id = 'netPort'; portEl.hidden = true;
  portEl.innerHTML = '<h2><span id="netPortT"></span><span class="tools"><button class="chip" type="button" id="netPortX">닫기</button></span></h2><div class="note" id="netPortS" style="margin-bottom:8px"></div><div class="row c2" style="margin:0"><div><div class="note">받는 양 (초당 비트)</div><canvas class="line" id="cPortIn" style="height:130px"></canvas></div><div><div class="note">보내는 양 (초당 비트)</div><canvas class="line" id="cPortOut" style="height:130px"></canvas></div><div><div class="note">에러 · 버린 패킷 (칸마다 합계)</div><canvas class="line" id="cPortErr" style="height:110px"></canvas></div><div><div class="note">초당 패킷 수</div><canvas class="line" id="cPortPps" style="height:110px"></canvas></div></div>';
  ifsEl.parentNode.insertBefore(portEl, ifsEl);
  const pOwn = () => ({ from: PV.from, to: PV.to, past: true }), capOf = () => (PV.info && PV.info.speed ? PV.info.speed : 0);
  lineChart('cPortIn', () => PV.rows.map((r) => ({ t: r.t, v: r.inBps })), { own: pOwn, min: 1e4, fmt: bpsAxis, tip: bps, limit: capOf, limitName: '속도 한도' });
  lineChart('cPortOut', () => PV.rows.map((r) => ({ t: r.t, v: r.outBps })), { own: pOwn, min: 1e4, fmt: bpsAxis, tip: bps, limit: capOf, limitName: '속도 한도' });
  lineChart('cPortErr', () => PV.rows.map((r) => ({ t: r.t, v: r.errs + r.drops })), { own: pOwn, min: 5, fmt: (v) => v.toFixed(0), tip: (v) => v + '개' });
  lineChart('cPortPps', () => PV.rows.map((r) => ({ t: r.t, v: r.pps })), { own: pOwn, min: 10, fmt: (v) => v.toFixed(0), tip: (v) => v.toFixed(0) + '개/초' });
  async function loadPort(scroll) {
    if (openPort == null) { portEl.hidden = true; return; }
    const i = openPort, same = still(() => openPort), r = await fetch(`/api/net/${encodeURIComponent(cur.name)}?port=${i}&from=${view.from}&to=${view.to}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (!r || !same()) return;
    PV = { ...r, from: view.from, to: view.to };
    const f = r.info || {}, top = Math.max(0, ...r.rows.map((x) => Math.max(x.inMx, x.outMx)));
    portEl.hidden = false;
    $('netPortT').innerHTML = `포트 <b>${esc(f.name || String(i))}</b>${f.alias ? ` <span class="note">${esc(f.alias)}</span>` : ''}`;
    $('netPortS').innerHTML = r.rows.length ? `이 기간에 가장 많이 쓴 때 <b>${bps(top)}</b>${f.speed ? ` (한도의 ${((top / f.speed) * 100).toFixed(top / f.speed < 0.1 ? 1 : 0)}%)` : ''} · 에러 <b>${r.rows.reduce((a, x) => a + x.errs, 0)}</b>개 · 버린 패킷 <b>${r.rows.reduce((a, x) => a + x.drops, 0)}</b>개${r.rows.some((x) => x.down) ? ' · <span class="st serious">! 꺼진 적 있음</span>' : ''}` : '이 기간에 이 포트로 오간 것이 없습니다';
    redraw();
    if (scroll) portEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  portEl.addEventListener('click', (e) => { if (e.target.id === 'netPortX') { openPort = null; loadPort(); } });
  ifsEl.addEventListener('click', (e) => { const r = e.target.closest('tr[data-port]'); if (r) { openPort = Number(r.dataset.port); loadPort(true); } });
  ifsEl.addEventListener('keydown', (e) => { const r = e.key === 'Enter' && e.target.closest('tr[data-port]'); if (r) { openPort = Number(r.dataset.port); loadPort(true); } });
  async function load() {
    if (!showing('net-dash')) return;
    const same = still(() => cur.page);
    const to = FIXED ? FIXED.to : Date.now(), from = FIXED ? FIXED.from : to - (RANGE || 1800000);
    const res = await fetch(`/api/net/${encodeURIComponent(cur.name)}?from=${from}&to=${to}`).catch(() => null);
    const d = res && res.ok ? await res.json() : null;
    if (!d || !same()) return;
    view = { from, to, rows: d.rows || [], health: Array.isArray(d.health) ? d.health : [] };
    hcEl.style.display = view.health.some((r) => r.cpu != null || r.mem != null) ? '' : 'none';
    fill(trapEl, trapsHtml(d.traps));
    const s = d.last;
    const box = $('netBox');
    if (!s) { box.innerHTML = '<div class="empty">아직 받은 값이 없습니다.</div>'; fill(diskEl, ''); return; }
    if (s.down) { box.innerHTML = `<div class="verdict"><span class="st critical">✕ 응답 없음</span> 에이전트가 이 장비(${esc(s.host || '')})에서 값을 읽지 못하고 있습니다 — ${esc(s.down)}</div>`; $('netIfs').innerHTML = ''; fill(diskEl, ''); redraw(); return; }
    const downs = s.ifs.filter((f) => !f.up), busy = s.ifs.filter((f) => f.speed && Math.max(f.inBps, f.outBps) / f.speed >= 0.8);
    box.innerHTML =
      `<div class="verdict"${(s.dropped && s.dropped.length) || busy.length ? "" : " hidden"}>${s.dropped && s.dropped.length ? `<span class="st serious">! 포트 내려감</span> 켜져 있던 포트 <b>${s.dropped.map(esc).join(', ')}</b> 가 내려갔습니다. 케이블 · 상대 장비를 확인하세요.` : busy.length ? `<span class="st warning">! 거의 꽉 참</span> <b>${busy.map((f) => esc(f.name)).join(', ')}</b> 포트가 속도 한도의 80% 넘게 쓰고 있습니다.` : ""}</div>` +
      `<div class="row kpis" style="margin-top:10px">${RANGE ? spanTiles(view.rows, [['받는 양', (r) => r.inBps, '', bps], ['보내는 양', (r) => r.outBps, '', bps], ['연결된 포트', (r) => r.up, '개', (v) => v.toFixed(0), 'min'], ['통신 에러', (r) => r.errs, '건', (v) => v.toFixed(v < 10 && v % 1 ? 1 : 0), 'max', (a) => (a.max > 0 ? 'warning' : 'ok')]]) : kpiTiles([['받는 양', bps(s.inBps), '', '모든 포트 합계'], ['보내는 양', bps(s.outBps), '', '모든 포트 합계'], ['연결된 포트', `${s.up}/${s.total}`, '개', downs.length ? `꺼진 포트 ${downs.length}개` : '모두 연결됨', s.dropped && s.dropped.length ? 'serious' : undefined], ['통신 에러', s.errs, '건', '방금 읽은 간격 동안', s.errs > 0 ? 'warning' : undefined], ['켜진 지', dur(s.uptime), '', '장비가 마지막으로 켜진 뒤']])}</div>` + healthHtml(s.health, alive(D.targets.get('net:' + cur.name)));
    fill(diskEl, disksHtml(s.health));
    const max = Math.max(1, ...s.ifs.map((f) => Math.max(f.inBps, f.outBps)));
    const list = s.ifs.filter((f) => showDown || f.up).sort((a, b) => b.inBps + b.outBps - (a.inBps + a.outBps));
    $('netIfs').innerHTML = `<h2>포트 (인터페이스) <span class="note">${RANGE ? '지금 상태 · ' : ''}통신량이 많은 순서 · 줄을 누르면 추이가 나옵니다 · ${esc(s.sysName || '')} ${esc(s.host || '')}</span><label class="note" style="float:right"><input type="checkbox" id="netShowDown" ${showDown ? 'checked' : ''}> 꺼진 포트도 보기</label></h2>` +
      (list.length ? `<table class="rules"><thead><tr><th>이름</th><th>상태</th><th class="r">속도 한도</th><th style="padding-left:28px">받는 양</th><th>보내는 양</th><th class="r">한도의</th><th class="r">이 기간 최고</th><th class="r">에러</th><th class="r">버림</th></tr></thead><tbody>${list.map((f) => `<tr class="click" data-port="${f.i}" tabindex="0" title="누르면 이 포트의 추이가 나옵니다"><td><b>${esc(f.name)}</b>${f.alias ? `<div class="note">${esc(f.alias)}</div>` : ''}</td><td>${f.off ? '<span class="note">관리자가 끔</span>' : f.up ? '<span class="st ok">✓ 연결됨</span>' : (s.dropped || []).includes(f.name) ? '<span class="st serious">! 내려감</span>' : '<span class="note">꺼짐</span>'}</td><td class="r">${f.speed ? bps(f.speed) : '–'}</td>${[f.inBps, f.outBps].map((v, i) => `<td${i ? '' : ' style="padding-left:28px"'}><div class="stack" style="width:110px;display:inline-flex;vertical-align:middle"><i style="flex:${(v / max) * 100};background:var(--blue)"></i><i style="flex:${100 - (v / max) * 100};background:var(--surface-2)"></i></div> ${bps(v)}${f.speed && v / f.speed >= 0.8 ? ' <span class="st warning">!</span>' : ''}</td>`).join('')}${((h) => `<td class="r">${f.speed ? ((Math.max(f.inBps, f.outBps) / f.speed) * 100).toFixed(1) + '%' : '–'}</td><td class="r">${h ? bps(Math.max(h.inMx, h.outMx)) : '–'}</td><td class="r">${h && h.errs ? `<span class="st warning">${h.errs}</span>` : '–'}</td><td class="r">${h && h.drops ? `<span class="st warning">${h.drops}</span>` : '–'}</td>`)((d.ports || []).find((x) => x.i === f.i))}</tr>`).join('')}</tbody></table>` : '<div class="empty">보여 줄 포트가 없습니다.</div>') +
      `<div class="note" style="margin-top:6px">${esc(s.descr)}${s.sec ? ` · 읽는 방식: SNMP ${esc(s.sec === 'v3 authPriv' ? 'v3 (암호로 확인 + 내용 암호화)' : s.sec === 'v3 authNoPriv' ? 'v3 (암호로 확인, 내용은 암호화 안 함)' : s.sec === 'v3 noAuthNoPriv' ? 'v3 (암호 없음)' : 'v2c (암호화 없음)')}` : ''}</div>`;
    if (loadPort.of !== cur.name) { loadPort.of = cur.name; openPort = null; }
    loadPort();
    redraw();
  }
  document.addEventListener('change', (e) => { if (e.target.id === 'netShowDown') { showDown = e.target.checked; load(); } });
  let key = '';
  setInterval(() => { const k = showing('net-dash') ? `${cur.name}:${RANGE}:${FIXED ? FIXED.from : ''}` : ''; if (k !== key) { key = k; if (k) { $('netBox').innerHTML = ''; $('netIfs').innerHTML = ''; fill(diskEl, ''); fill(trapEl, ''); hcEl.style.display = 'none'; view = { from: 0, to: 0, rows: [], health: [] }; load(); } } }, 300);
  setInterval(() => { if (showing('net-dash') && !FIXED) load(); }, 10000);
})();
