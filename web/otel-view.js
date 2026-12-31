// "런타임 · 진단" 화면 아래의 OpenTelemetry 지표 목록: 표준 에이전트가 보낸 지표를 이름 · 지금 값 · 추이로 보여 준다.
(() => {
  let key = '', q = '';
  const num = (v) => (v == null ? '–' : Math.abs(v) >= 1e9 ? (v / 1e9).toFixed(2) + 'G' : Math.abs(v) >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : Math.abs(v) >= 1e4 ? (v / 1e3).toFixed(1) + 'k' : Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(2));
  const spark = (pts) => {
    if (pts.length < 2) return '<span class="note">점 1개</span>';
    const vs = pts.map((p) => p[1]), lo = Math.min(...vs), hi = Math.max(...vs), t0 = pts[0][0], t1 = pts[pts.length - 1][0];
    const xy = pts.map((p) => `${(((p[0] - t0) / (t1 - t0 || 1)) * 158 + 1).toFixed(1)},${(23 - ((p[1] - lo) / (hi - lo || 1)) * 22).toFixed(1)}`).join(' ');
    return `<svg width="160" height="24" viewBox="0 0 160 24" role="img" aria-label="최저 ${num(lo)}, 최고 ${num(hi)}"><title>최저 ${num(lo)} · 최고 ${num(hi)}</title><polyline points="${xy}" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.75"/></svg>`;
  };
  async function load() {
    const el = $('rtOtel'), name = cur.name;
    if (!el || !showing('app-runtime')) return;
    const same = still(() => cur.page);
    const to = FIXED ? FIXED.to : Date.now(), from = FIXED ? FIXED.from : to - (RANGE || LIVE_SPAN);
    const res = await fetch(`/api/app/${encodeURIComponent(name)}/otel-metrics?from=${from}&to=${to}`).catch(() => null);
    const d = res && res.ok ? await res.json() : null;
    if (!d || !same()) return;
    el.hidden = !d.metrics.length; // 표준 에이전트를 쓰지 않는 애플리케이션에는 아예 보이지 않는다
    if (!d.metrics.length) return;
    const list = d.metrics.filter((m) => !q || m.metric.toLowerCase().includes(q.toLowerCase()));
    const keep = el.querySelector('.otQ') === document.activeElement;
    const body = list.length ? '<table class="rules"><thead><tr><th>지표 이름</th><th>지금 값</th><th>추이</th></tr></thead><tbody>' + list.slice(0, 100).map((m) => `<tr><td class="mono">${esc(m.metric)}</td><td><b>${num(m.last)}</b> <span class="note">${esc(m.unit)}</span></td><td>${spark(m.points)}</td></tr>`).join('') + '</tbody></table>' + (list.length > 100 ? `<div class="note">앞의 100개만 보입니다 (전체 ${list.length}개). 이름으로 찾아 좁혀 보세요.</div>` : '') : '<div class="empty">찾는 이름의 지표가 없습니다.</div>';
    if (keep) { el.querySelector('.otList').innerHTML = body; return; }
    el.innerHTML = `<h2>OpenTelemetry 지표 <span class="note">표준 에이전트가 보낸 지표 ${d.metrics.length}개 · 계속 늘어나기만 하는 값은 1초당 늘어난 양으로 바꿔 보여 줍니다</span></h2><input class="inp otQ" type="search" placeholder="지표 이름으로 찾기 (예: jvm.memory, http.server)" value="${esc(q)}" style="width:320px;margin-bottom:8px"><div class="otList">${body}</div>`;
  }
  document.addEventListener('input', (e) => { if (e.target.classList && e.target.classList.contains('otQ')) { q = e.target.value.trim(); load(); } });
  setInterval(() => {
    if (!showing('app-runtime')) { key = ''; return; }
    const k = cur.name + ':' + RANGE + ':' + (FIXED ? FIXED.from : '');
    if (k !== key) { key = k; q = ''; const el = $('rtOtel'); if (el) { el.hidden = true; el.innerHTML = ''; } load(); }
  }, 300);
  setInterval(load, 10000);
})();
