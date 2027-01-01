// 관리 → 수집 서버: 기록을 얼마나 오래 둘지 정한다. 지금 쓰는 용량을 함께 보여 준다.
(() => {
  'use strict';
  const ROWS = [
    ['txHours', '요청 한 건 한 건', '느린 요청의 호출 트리와 SQL 을 열어 볼 수 있는 기간. 용량을 가장 많이 씁니다', [[1, '1시간'], [6, '6시간'], [12, '12시간'], [24, '1일'], [72, '3일'], [168, '7일'], [336, '14일']]],
    ['days', '지표 · 통계 (1초 단위)', 'CPU · 응답시간 그래프, SQL · 기능별 통계, URL · DB · 미들웨어 기록', [[3, '3일'], [7, '7일'], [14, '14일'], [30, '30일'], [60, '60일'], [90, '90일']]],
    ['longDays', '지표 (5분 평균)', '작년 같은 날과 비교할 때 씁니다. 알림 기록도 이 기간만큼 남습니다', [[90, '3개월'], [180, '6개월'], [400, '400일'], [730, '2년'], [1825, '5년']]],
    ['logDays', '로그', '전체 100만 줄을 넘으면 기간이 남았어도 오래된 것부터 지웁니다', [[1, '1일'], [3, '3일'], [7, '7일'], [14, '14일'], [30, '30일'], [90, '90일']]],
    ['replayDays', '화면 다시 보기', '전체 300MB 를 넘으면 오래된 것부터 지웁니다', [[1, '1일'], [3, '3일'], [7, '7일'], [14, '14일'], [30, '30일']]],
    ['maxGB', '전체 용량', '보관 기간이 남았어도 이 용량을 넘으면 오래된 것부터 지웁니다. 요청 한 건 한 건을 먼저 지우고, 5분 평균과 알림 기록은 남깁니다. 백업은 따로 셉니다', [[0, '제한 없음'], [5, '5GB'], [10, '10GB'], [20, '20GB'], [50, '50GB'], [100, '100GB'], [200, '200GB'], [500, '500GB']]],
  ];
  const say = (list, v) => (list.find(([n]) => n === v) || [0, `${+v.toFixed(1)}`])[1];
  window.keepTx = () => { const h = storageInfo ? storageInfo.keepTxHours : 6; return h >= 48 ? `${+(h / 24).toFixed(1)}일` : `${+h.toFixed(1)}시간`; };
  // 수집 서버 자신의 부하: 이것이 벅차면 화면과 알림이 모두 늦어진다
  let SELF = null, drawn = false;
  async function loadSelf() {
    if (typeof isAdmin === 'function' && !isAdmin()) { $('selfBox').hidden = true; return; } // 관리자에게만 주는 값이다
    const r = await fetch('/api/upkeep').then((x) => (x.ok ? x.json() : null)).catch(() => null);
    SELF = r && r.self;
    const box = $('selfBox');
    if (!box || !SELF || !SELF.rows.length) return;
    const l = SELF.rows.at(-1), wide = SELF.rows.slice(-6), lag = Math.max(...wide.map((x) => x.lag)), bad = lag > 1000 ? 'critical' : lag > 300 ? 'warning' : 'ok';
    $('selfNow').innerHTML = `<span class="st ${bad}">${bad === 'ok' ? '✓ 여유 있음' : bad === 'warning' ? '! 가끔 밀림' : '✕ 벅참'}</span> <span class="note">CPU <b>${l.cpu}%</b> (코어 하나 = 100%, 코어 ${SELF.cores}개) · 메모리 <b>${fmtBytes(l.rss)}</b> · 처리가 밀린 시간 <b>${fmtMs(lag)}</b> (최근 1분에서 가장 길게) · Node.js ${esc(SELF.node)}</span>`;
    if (!drawn) {
      drawn = true;
      const own = () => ({ from: Date.now() - 3600000, to: Date.now(), past: true });
      lineChart('selfCpu', () => (SELF ? SELF.rows.map((x) => ({ t: x.t, v: x.cpu })) : []), { own, min: 10, fmt: (v) => v.toFixed(0), tip: (v) => v + '%' });
      lineChart('selfLag', () => (SELF ? SELF.rows.map((x) => ({ t: x.t, v: x.lag })) : []), { own, min: 100, fmt: (v) => v.toFixed(0), tip: (v) => fmtMs(v), limit: () => 1000 });
    }
    redraw();
  }
  setInterval(() => { if (showing('system')) loadSelf(); }, 10000);
  async function load() {
    loadSelf();
    const el = $('keepBox');
    if (!el || !showing('system')) return;
    await loadStorage();
    const s = storageInfo;
    if (!s || !s.keep) { el.innerHTML = ''; return; }
    const days = s.oldest ? Math.max(0.1, (Date.now() - s.oldest) / 86400000) : 0;
    el.innerHTML = `<div class="panel" style="margin-top:10px"><h2>보관 기간과 용량 <span class="note">지금 저장 파일 <b>${fmtBytes(s.size)}</b>${s.space && s.space.disk ? ` · 디스크 남은 자리 <b>${fmtBytes(s.space.disk.free)}</b>` : ''} · 요청 ${s.tx.toLocaleString()}건 · 1초 지표 ${s.samples.toLocaleString()}줄${days >= 1 ? ` · 가장 오래된 1초 지표는 ${Math.floor(days)}일 전` : ''}</span></h2>
      <form id="keepForm"><table><thead><tr><th style="width:24%">무엇을</th><th class="fit">얼마나</th><th>설명</th></tr></thead><tbody>${ROWS.map(([k, name, help, list]) => { const v = s.keep[k], opts = list.some(([n]) => n === v) ? list : [...list, [v, k === 'txHours' ? `${v}시간` : k === 'maxGB' ? `${v}GB` : `${v}일`]].sort((a, b) => a[0] - b[0]); return `<tr><td><b>${name}</b></td><td class="fit">${isAdmin() ? `<select class="inp" name="${k}" aria-label="${name} 보관 기간">${opts.map(([n, t]) => `<option value="${n}" ${n === v ? 'selected' : ''}>${t}</option>`).join('')}</select>` : say(opts, v)}</td><td class="incW note">${help}</td></tr>`; }).join('')}</tbody></table>
      ${isAdmin() ? '<div class="quick" style="margin-top:10px"><button class="btn primary" type="submit">보관 기간 저장</button><span class="msg" id="keepMsg"></span></div>' : ''}</form></div>`;
  }
  document.addEventListener('submit', async (e) => {
    if (e.target.id !== 'keepForm') return;
    e.preventDefault();
    const f = e.target, was = storageInfo.keep, keep = Object.fromEntries(ROWS.map(([k]) => [k, Number(f[k].value)]));
    const cut = ROWS.filter(([k]) => (k === 'maxGB' ? (keep[k] || Infinity) < (was[k] || Infinity) : keep[k] < was[k]));
    if (cut.length && !(await askConfirm(`${cut.map(([k, name, , list]) => `${name}: ${say(list, was[k])} → ${say(list, keep[k])}`).join('\n')}\n\n새 기간이나 용량을 넘는 오래된 기록은 지워지고 되돌릴 수 없습니다.`, { title: '보관을 줄일까요?', ok: '줄이기', danger: true }))) return;
    const r = await postJson('/api/keep', { keep });
    await load();
    if ($('keepMsg')) $('keepMsg').innerHTML = r.ok ? '<span class="st ok">✓ 저장했습니다. 늘린 기간은 지금부터 쌓입니다</span>' : `<span class="st critical">✕ ${esc(r.error || '저장하지 못했습니다')}</span>`;
  });
  document.addEventListener('page', (e) => { if (e.detail === 'system') load(); });
})();
