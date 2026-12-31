// 보고서 > 예방 점검: 아직 장애는 아니지만 그대로 두면 문제가 될 것을 최근 7일의 추세로 찾아 보여 준다.
// 조치가 필요한 것부터, 항목마다 "왜 문제인지"와 "무엇을 하면 되는지"를 함께 적는다.
(() => {
  'use strict';
  let mode = 'report', data = null, loading = false;
  const LV = { fail: ['critical', '✕ 조치 필요'], warn: ['warning', '! 주의'], info: ['', '– 판단할 수 없음'], ok: ['ok', '✓ 정상'] };
  const st = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

  const item = (i) => `<div style="display:grid;grid-template-columns:104px minmax(0,1fr);gap:12px;padding:10px 0;border-top:1px solid var(--border)">
      <div><span class="st ${LV[i.level][0]}">${LV[i.level][1]}</span></div>
      <div><div><b>${esc(i.title)}</b> <span class="note">${esc(i.area)}${i.target ? ` · <a href="#" data-ck-go="${esc(i.target.kind)}|${esc(i.target.name)}">${esc(i.target.name)}</a>` : ''}</span></div>
        ${i.detail ? `<div class="note" style="margin-top:3px;line-height:1.6">${esc(i.detail)}</div>` : ''}
        ${i.todo ? `<div style="margin-top:4px">→ ${esc(i.todo)}</div>` : ''}</div></div>`;

  function render() {
    const el = $('checkupBox');
    if (!el) return;
    if (!data) { el.innerHTML = '<div class="empty">점검하는 중…</div>'; return; }
    const d = data, act = d.items.filter((i) => i.level === 'fail' || i.level === 'warn'), info = d.items.filter((i) => i.level === 'info'), ok = d.items.filter((i) => i.level === 'ok');
    el.innerHTML =
      `<div class="verdict">${d.fail ? `<span class="st critical">✕ 조치가 필요한 것이 ${d.fail}개 있습니다</span>` : d.warn ? `<span class="st warning">! 미리 살펴볼 것이 ${d.warn}개 있습니다</span>` : '<span class="st ok">✓ 지금 추세로는 걱정할 것이 없습니다</span>'}
        · 점검한 ${d.items.length}개 항목 중 조치 필요 <b>${d.fail}</b> · 주의 <b>${d.warn}</b> · 정상 <b>${d.ok}</b>${d.info ? ` · 판단할 수 없음 ${d.info}` : ''} <span class="note">최근 ${d.days}일 기준 · ${st(d.at)} 점검</span></div>` +
      (act.length ? `<div class="panel" style="margin-top:10px"><h2>먼저 볼 것 <span class="note">위에서부터 급한 순서입니다</span></h2>${act.map(item).join('')}</div>` : '') +
      (info.length ? `<div class="panel" style="margin-top:10px"><h2>판단할 수 없는 것 <span class="note">데이터가 없어 점검하지 못했습니다</span></h2>${info.map(item).join('')}</div>` : '') +
      (ok.length ? `<details class="panel" style="margin-top:10px"${act.length ? '' : ' open'}><summary style="cursor:pointer"><b>정상 ${ok.length}개</b> <span class="note">눌러서 펼치기</span></summary>${ok.map(item).join('')}</details>` : '') +
      '<div class="note" style="margin-top:8px">예방 점검은 지금 켜져 있는 알림과 별개로, 최근 7일의 평균 · 최고 · 늘어나는 속도를 보고 앞으로 문제가 될 것을 찾습니다. 문서로 남기려면 "인쇄 · PDF 저장"을 누르세요.</div>';
  }

  async function load() {
    if (loading) return;
    loading = true;
    const r = await fetch('/api/checkup').then((x) => (x.ok ? x.json() : null)).catch(() => null);
    loading = false;
    if (r) { data = r; render(); } else if (!data) $('checkupBox').innerHTML = '<div class="empty">점검 결과를 불러오지 못했습니다.</div>';
  }

  function show() {
    for (const b of document.querySelectorAll('#reportTabs [data-rtab]')) b.setAttribute('aria-pressed', String(b.dataset.rtab === mode));
    $('reportBox').style.display = mode === 'report' ? '' : 'none';
    $('checkupBox').style.display = mode === 'checkup' ? '' : 'none';
    if (mode === 'checkup') { render(); load(); }
  }

  document.addEventListener('click', (e) => {
    const t = e.target.closest('#reportTabs [data-rtab]');
    if (t) { mode = t.dataset.rtab; return show(); }
    if (e.target.closest('#reportTabs [data-ckprint]')) return window.print();
    const a = e.target.closest('#checkupBox [data-ck-go]');
    if (a) { e.preventDefault(); const [k, ...n] = a.dataset.ckGo.split('|'); go(k, n.join('|'), 'dash'); }
  });
  let was = false;
  setInterval(() => { const on = showing('report'); if (on && !was) show(); was = on; }, 300);
})();
