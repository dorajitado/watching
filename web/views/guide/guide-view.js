// 사용자 가이드: 왼쪽 메뉴 맨 아래에서 열고, 화면마다의 "사용법" 단추는 그 화면의 설명으로 바로 온다. 글은 web/guide/*.md 에 있다.
(() => {
  const box = $('guideBox');
  let docs = null, secs = [], want = '', at = '', all = false, q = '', spy = [], loading = null;
  const isOn = () => cur.kind === 'guide';
  const chapOf = (id) => (secs.find((s) => s.id === id) || {}).chapter || GuideMd.IDS[0];
  const titleOf = (c) => (secs.find((s) => s.chapter === c) || {}).title || c;

  async function load() {
    if (docs) return true;
    if (!loading) {
      loading = Promise.all(GuideMd.IDS.map((id) => fetch(`guide/${id}.md`).then((r) => { if (r.status === 401) toLogin(); if (!r.ok) throw new Error(r.status); return r.text(); })))
        .then((l) => { docs = Object.fromEntries(GuideMd.IDS.map((id, i) => [id, l[i]])); secs = GuideMd.IDS.flatMap((id) => GuideMd.sections(docs[id], id)); return true; }, () => false)
        .finally(() => { loading = null; });
    }
    return loading;
  }

  const toc = () => GuideMd.CHAPTERS.map(([head, ids]) => `<div class="gdh">${esc(head)}</div>${ids.map((c) => {
    const on = !all && !q && c === at;
    return `<a class="gtc" href="#/guide/${c}"${on ? ' aria-current="page"' : ''}>${esc(titleOf(c))}</a>${on ? secs.filter((s) => s.chapter === c && s.id && s.id !== c).map((s) => `<a class="gts" href="#/guide/${s.id}" data-sec="${s.id}">${esc(s.title)}</a>`).join('') : ''}`;
  }).join('')}`).join('');

  // 찾기: 낱말이 모두 든 절을, 제목에 있는 것부터
  function found() {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return secs.map((s) => {
      const t = s.title.toLowerCase(), b = s.text.toLowerCase();
      return words.every((w) => t.includes(w) || b.includes(w)) ? [words.filter((w) => t.includes(w)).length * 10 + Math.min(5, b.split(words[0]).length - 1), s] : null;
    }).filter(Boolean).sort((a, b) => b[0] - a[0]).slice(0, 30).map(([, s]) => s);
  }
  const mark = (t, words) => esc(t).replace(new RegExp(words.map((w) => esc(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi'), (m) => `<mark>${m}</mark>`);
  function results() {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean), list = found();
    return `<h1>"${esc(q)}" 찾은 결과 <span class="note">${list.length}곳${list.length === 30 ? ' (앞의 30곳)' : ''}</span></h1>` + (list.length ? list.map((s) => {
      const i = Math.max(0, s.text.toLowerCase().indexOf(words.find((w) => s.text.toLowerCase().includes(w)) || '') - 40);
      return `<a class="gres" href="#/guide/${s.id || s.chapter}"><b>${mark(s.title, words)}</b> <span class="note">${esc(s.top)}</span><span class="gsn">${i ? '…' : ''}${mark(s.text.slice(i, i + 170).replace(/\s+/g, ' '), words)}…</span></a>`;
    }).join('') : '<div class="empty">맞는 설명이 없습니다. 낱말을 줄이거나 다른 말로 찾아보세요 (예: 느린 쿼리, 메일, 권한)</div>');
  }
  const near = () => { const i = GuideMd.IDS.indexOf(at), b = GuideMd.IDS[i - 1], n = GuideMd.IDS[i + 1]; return `<div class="gnear noprint">${b ? `<a class="btn" href="#/guide/${b}">← ${esc(titleOf(b))}</a>` : '<span></span>'}${n ? `<a class="btn" href="#/guide/${n}">${esc(titleOf(n))} →</a>` : ''}</div>`; };

  function shell() {
    if ($('guideToc')) return;
    box.innerHTML = `<div class="gwrap"><aside class="gside noprint" aria-label="가이드 차례"><input class="inp" id="guideQ" type="search" placeholder="가이드에서 찾기" aria-label="가이드에서 찾기" autocomplete="off">
      <details id="guideTocBox"><summary>차례</summary><nav id="guideToc"></nav></details>
      <button class="btn" type="button" id="guideAll">전체 인쇄 · PDF 저장</button></aside><article id="guideDoc" tabindex="-1"></article></div>`;
    $('guideTocBox').open = innerWidth > 900;
    matchMedia('(min-width: 901px)').addEventListener('change', (e) => { $('guideTocBox').open = e.matches; }); // 넓은 화면에서는 차례를 접는 단추가 없다
    $('guideQ').addEventListener('input', () => { q = $('guideQ').value.trim(); draw(); });
    $('guideQ').addEventListener('keydown', (e) => { if (e.key === 'Escape' && q) { e.stopPropagation(); q = $('guideQ').value = ''; draw(); } });
    $('guideAll').addEventListener('click', printAll);
  }
  function draw() {
    if (!isOn() || !docs) return;
    shell();
    $('guideToc').innerHTML = toc();
    $('guideDoc').innerHTML = all ? GuideMd.IDS.map((c) => `<section class="gchap">${GuideMd.html(docs[c], { eager: true })}</section>`).join('') : q ? results() : GuideMd.html(docs[at]) + near();
    spy = all || q ? [] : [...$('guideDoc').querySelectorAll('[id^="g-"]')];
    light();
  }
  // 읽고 있는 절을 차례에 표시한다
  function light() {
    if (!spy.length) return;
    const top = scroller.getBoundingClientRect().top + 90;
    const id = (spy.filter((h) => h.getBoundingClientRect().top <= top).at(-1) || spy[0]).id.slice(2);
    for (const a of $('guideToc').querySelectorAll('[data-sec]')) a.classList.toggle('on', a.dataset.sec === id);
  }
  const scroller = document.querySelector('.body');
  scroller.addEventListener('scroll', () => { if (isOn()) light(); }, { passive: true });

  async function show() {
    if ($('guideZoom').open) $('guideZoom').close();
    if (!docs) box.innerHTML = '<div class="empty">가이드를 불러오는 중…</div>';
    const ok = await load();
    if (!isOn()) return;
    if (!ok) { box.innerHTML = '<div class="empty">가이드를 불러오지 못했습니다. <button class="btn" type="button" data-gretry>다시 불러오기</button></div>'; return; }
    const id = secs.some((s) => s.id === want) ? want : GuideMd.IDS[0];
    at = chapOf(id);
    if (q && $('guideQ')) q = $('guideQ').value = '';
    draw();
    if (innerWidth <= 900) $('guideTocBox').open = false;
    const el = id !== at && $('g-' + id);
    if (el) el.scrollIntoView(); else scroller.scrollTop = 0;
  }
  // 모든 장을 한 번에 그려 인쇄 창을 연다. 사진을 다 받은 뒤에 연다
  async function printAll() {
    const b = $('guideAll');
    b.disabled = true; b.textContent = '사진을 모으는 중…';
    all = true; draw();
    await Promise.all([...$('guideDoc').querySelectorAll('img')].map((i) => i.decode().catch(() => {})));
    if (isOn()) window.print();
    all = false; b.disabled = false; b.textContent = '전체 인쇄 · PDF 저장';
    draw();
  }

  // 글 속의 메뉴 이름을 누르면 그 화면을 연다. 대상이 있어야 하는 화면은 방금까지 보던 대상, 없으면 첫 대상으로
  let last = {};
  document.addEventListener('page', () => { if (!isOn() && $('guideZoom').open) $('guideZoom').close(); // 크게 본 채로 뒤로 가면 사진만 남는다
    if (cur.name) last[cur.kind] = cur.name; });
  function openScreen(key) {
    const g = GuideMd.screen(key);
    if (!g) return;
    if (!canOpen(g.kind)) return tell('이 계정으로는 열 수 없는 화면입니다. 관리자에게 문의하세요.');
    if (!MENUS[g.kind]) return go(g.kind, '');
    const list = [...D.targets.values()].filter((t) => t.kind === g.kind).map((t) => t.name).sort((a, b) => a.localeCompare(b));
    if (!list.length) return tell(`아직 연결된 ${KIND[g.kind]} 대상이 없습니다. 왼쪽 아래 "대상 추가"에서 먼저 연결하세요.`);
    go(g.kind, list.includes(last[g.kind]) ? last[g.kind] : list[0], g.page);
  }
  box.addEventListener('click', (e) => {
    const o = e.target.closest('[data-open]'), c = e.target.closest('[data-gcopy]'), z = e.target.closest('[data-gzoom]');
    if (e.target.closest('[data-gretry]')) return show();
    if (o) return openScreen(o.dataset.open);
    if (c) { const t = c.parentElement.querySelector('pre').textContent; (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(() => { c.textContent = '복사됨'; }, () => { getSelection().selectAllChildren(c.parentElement.querySelector('pre')); c.textContent = 'Ctrl+C 를 누르세요'; }).then(() => setTimeout(() => { c.textContent = '복사'; }, 2000)); return; }
    if (z) { const im = z.querySelector('img'), d = $('guideZoom'); d.querySelector('img').src = im.src; d.querySelector('img').alt = im.alt; d.querySelector('p').textContent = im.alt; d.showModal(); return; }
    // 같은 절을 다시 누르면 주소가 그대로라 아무 일도 일어나지 않는다: 그 자리로 다시 옮긴다
    const a = e.target.closest('a[href^="#/guide"]');
    if (a && a.getAttribute('href') === location.hash && !e.ctrlKey && !e.metaKey) { e.preventDefault(); show(); }
  });
  box.addEventListener('keydown', (e) => { const o = e.target.closest('[data-open]'); if (o && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openScreen(o.dataset.open); } });
  $('guideZoom').addEventListener('click', () => $('guideZoom').close());

  window.guideView = {
    read: (id) => { want = id || ''; },
    hash: () => '#/guide' + (want ? '/' + encodeURIComponent(want) : ''),
    show,
  };
})();
