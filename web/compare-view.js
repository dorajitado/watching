// 개발 항목 > 국내 제품과 비교. 자료는 compare.js 에 있고, 이 파일은 보여 주기만 한다
(() => {
  const box = document.getElementById('cmpBody'), page = document.querySelector('[data-page="roadmap"]');
  if (!box || typeof COMPARE === 'undefined') return;
  const MARK = [['none', '–', '없음'], ['part', '△', '일부'], ['yes', '✓', '있음']];
  const mark = (c) => (c && c[0] >= 0 ? MARK[c[0]] : ['na', '?', '확인 못 함']);
  const cellHtml = (c, who) => { const [cls, icon, label] = mark(c); return `<span class="cc ${cls}" title="${esc(who)}: ${label}${c && c[1] ? ` · ${esc(c[1])}` : ''}"><i>${icon}</i><small>${esc(who)}</small><span class="sr">${label}</span></span>`; };
  // 몇 제품이 갖고 있나 (일부는 반으로 센다)
  const others = (r) => r[2].reduce((n, c) => n + (c && c[0] > 0 ? c[0] / 2 : 0), 0);
  const VIEWS = {
    all: ['전체', () => true],
    gap: ['우리에게 없는 것', (r) => r[1][0] === 0],
    part: ['우리가 일부만 되는 것', (r) => r[1][0] === 1],
    lead: ['우리는 되고 다른 제품에서는 드문 것', (r) => r[1][0] === 2 && others(r) <= 2],
  };
  let view = 'all';

  function render() {
    const all = COMPARE.flatMap(([, list]) => list), n = (v) => all.filter((r) => r[1][0] === v).length;
    const need = all.filter((r) => r[1][0] === 0 && others(r) >= 3).sort((a, b) => others(b) - others(a));
    const head = `<div class="cmpr cmph"><span>기능</span>${['Watching', ...COMPARE_WITH].map((w, i) => `<span class="cc${i ? '' : ' me'}">${esc(w)}</span>`).join('')}</div>`;
    const row = (r) =>
      `<details class="cmpi"><summary class="cmpr"><span class="cmpn">${esc(r[0])}</span><span class="me">${cellHtml(r[1], 'Watching')}</span>${r[2].map((c, i) => cellHtml(c, COMPARE_WITH[i])).join('')}</summary>` +
      `<div class="cmpd">${[['Watching', r[1]], ...COMPARE_WITH.map((w, i) => [w, r[2][i]])].map(([w, c]) => { const [cls, icon, label] = mark(c); return `<div><b>${esc(w)}</b><span class="cc ${cls}"><i>${icon}</i></span><span>${label}${c && c[1] ? ` · ${esc(c[1])}` : ''}${c && c[2] ? ` <a href="${esc(c[2])}" target="_blank" rel="noopener noreferrer">자료 보기</a>` : ''}</span></div>`; }).join('')}</div></details>`;
    const keep = VIEWS[view][1];
    let list;
    if (view === 'all') list = COMPARE.map(([area, rows]) => `<div class="panel"><h2>${esc(area)} <span class="note">${rows.length}가지 중 우리는 ✓ ${rows.filter((r) => r[1][0] === 2).length} · △ ${rows.filter((r) => r[1][0] === 1).length} · – ${rows.filter((r) => r[1][0] === 0).length}</span></h2>${head}${rows.map(row).join('')}</div>`).join('');
    else { const rows = all.filter(keep).sort((a, b) => (view === 'lead' ? others(a) - others(b) : others(b) - others(a))); list = `<div class="panel"><h2>${VIEWS[view][0]} <span class="note">${rows.length}가지 · ${view === 'lead' ? '가진 제품이 적은 순' : '가진 제품이 많은 순'}</span></h2>${head}${rows.map(row).join('')}</div>`; }
    box.innerHTML =
      `<div class="panel"><div class="cmpsum">비교한 <b>${all.length}가지</b> 중 우리는 <b>${n(2)}가지</b>가 되고, ${n(1)}가지는 일부만 되고, ${n(0)}가지는 없습니다.</div>` +
      (need.length ? `<div style="margin-top:6px">국내 제품은 많이 제공하는데 우리에게 없는 것:</div><ul class="cmpneed">${need.map((r) => `<li><b>${esc(r[0])}</b> <span class="note">✓ ${r[2].filter((c) => c && c[0] === 2).length}곳 · △ ${r[2].filter((c) => c && c[0] === 1).length}곳</span></li>`).join('')}</ul>` : '') +
      `<div class="quick" style="margin-top:12px" role="group" aria-label="보기">${Object.entries(VIEWS).map(([k, [label, f]]) => `<button class="chip" type="button" data-cmp="${k}" aria-pressed="${k === view}">${label} ${all.filter(f).length}</button>`).join('')}</div>` +
      `<div class="note" style="margin-top:10px">✓ 있음 · △ 일부 · – 없음 · <b>? 공개 자료에서 확인하지 못함</b> (없다는 뜻이 아닙니다). ✓ 는 그 기능이 있다는 뜻이고, 지원 범위와 깊이는 제품마다 다릅니다. 줄을 누르면 제품별 설명과 근거 자료가 나옵니다. AI 기능은 뺐고, ${COMPARE_DATE} 기준입니다. 엑셈은 맥스게이지 · 인터맥스 · 엑셈원을 합친 것입니다.</div></div>` + list + extras();
  }
  // 기준 목록 밖에서 제품마다 따로 내세우는 기능
  function extras() {
    if (view !== 'all' && view !== 'gap') return '';
    const rows = COMPARE_EXTRA.flatMap(([who, list]) => list.map((x) => [who, ...x])).filter((x) => view === 'all' || x[4][0] === 0);
    return `<div class="panel"><h2>제품마다 따로 내세우는 기능 <span class="note">${rows.length}가지 · 위 목록에 없는 것</span></h2><div class="cmpx">${rows.map(([who, name, note, url, my]) => { const [cls, icon, label] = mark(my); return `<div><span class="cc ${cls}" title="Watching: ${label}"><i>${icon}</i><span class="sr">Watching: ${label}</span></span><div><b>${esc(name)}</b> <span class="note">${esc(who)}</span><div class="note">${esc(note)}${my[1] ? ` · 우리: ${esc(my[1])}` : ''}${url ? ` <a href="${esc(url)}" target="_blank" rel="noopener noreferrer">자료 보기</a>` : ''}</div></div></div>`; }).join('')}</div></div>`;
  }
  page.addEventListener('click', (e) => {
    const t = e.target.closest('button[data-rmv]'), b = e.target.closest('button[data-cmp]');
    if (b) { view = b.dataset.cmp; render(); box.querySelector(`[data-cmp="${view}"]`).focus(); }
    if (!t) return;
    const on = t.dataset.rmv === 'cmp';
    page.querySelectorAll('button[data-rmv]').forEach((x) => x.setAttribute('aria-pressed', x === t));
    page.querySelector('#rmOurs').hidden = on;
    box.hidden = !on;
    if (on && !box.innerHTML) render();
  });
})();
