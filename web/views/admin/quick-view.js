// 빠른 찾기 (Ctrl+K): 대상 · 메뉴 · 할 일을 이름으로 찾아 바로 간다. 메뉴를 몇 번 눌러 들어가야 하는 화면도 한 번에 연다.
(() => {
  const box = $('quick'), input = $('quickQ'), out = $('quickList');
  let rows = [], at = 0, back = null;
  const recent = (() => { try { return JSON.parse(localStorage.getItem('watching.recent') || '[]').filter((x) => typeof x === 'string'); } catch (e) { return []; } })();
  // 들른 대상을 기억해 두었다가 빈 칸으로 열었을 때 먼저 보여 준다
  window.quickVisit = (kind, name) => {
    if (!name) return;
    const k = `${kind}:${name}`, i = recent.indexOf(k);
    if (i === 0) return;
    if (i > 0) recent.splice(i, 1);
    recent.unshift(k);
    recent.length = Math.min(recent.length, 8);
    try { localStorage.setItem('watching.recent', JSON.stringify(recent)); } catch (e) { /* 이번에만 기억한다 */ }
  };

  const PAGES = [
    ['home', '전체 현황', '처음 화면 홈 요약'], ['boards', '내 대시보드', '화면 만들기 위젯'], ['explore', '지표 탐색', '그래프 겹쳐 보기 비교'], ['report', '보고서', '일간 주간 월간 서버 애플리케이션 DB 알림 예방 점검 인쇄 pdf csv'], ['events', '알림 기록', '이벤트 경보 이력'], ['add', '대상 추가', '서버 등록 에이전트 설치'],
  ];
  // 화면에 적힌 말과 달라도 찾을 수 있게, 흔히 쓰는 다른 말을 함께 둔다
  const ALSO = { tx: '트랜잭션 느린 요청 검색', stats: 'sql 쿼리 순위', err: '예외 exception 실패', map: '토폴로지 연결', logs: 'log', runtime: '힙 gc 스레드 jvm 메모리', prof: 'cpu 함수', rel: '버전', control: '유량 제어 대기실', proc: '프로그램', watch: '프로세스 포트 감시', disk: '용량', sessions: '락 lock 접속', slow: '느린 쿼리 sql', visits: '방문자 리플레이', errors: '자바스크립트 에러' };
  const ADMIN_ALSO = { alerts: '기준값 메일 웹훅 임계치', users: '계정 비밀번호 권한', api: '키 연동', ai: 'llm gpt 제미나이 클로드 로컬 ollama 원인 분석', system: '백업 이중화 인증서', usage: '요금 용량', audit: '감사 접속 기록', roadmap: '기능 목록' };
  const menuOf = (kind) => (MENUS[kind] || []).map(([id, label]) => [id, String(label)]);

  function all() {
    const list = [];
    for (const t of D.targets.values()) {
      const h = health(t);
      list.push({ k: `${t.kind}:${t.name}`, w: 0, icon: badge(h), name: nameOf(t), sub: [KIND[t.kind], nameOf(t) !== t.name ? t.name : '', metaOf(t).group || ''].filter(Boolean).join(' · '), hay: findText(t), run: () => go(t.kind, t.name) });
      for (const [id, label] of menuOf(t.kind).slice(1)) list.push({ w: 2, icon: '', name: `${nameOf(t)} → ${label}`, sub: KIND[t.kind], hay: `${findText(t)} ${label} ${ALSO[id] || ''}`.toLowerCase(), deep: true, run: () => go(t.kind, t.name, id) });
    }
    for (const [id, label, also] of PAGES) if (canOpen(id)) list.push({ w: 1, icon: '', name: label, sub: '화면', hay: `${label} ${also}`.toLowerCase(), run: () => go(id, '') });
    for (const [id, label] of ADMIN_MENU) if (canOpen(id)) list.push({ w: 1, icon: '', name: label, sub: '관리', hay: `${label} 관리 ${ADMIN_ALSO[id] || ''}`.toLowerCase(), run: () => go(id, '') });
    const act = (name, also, run) => list.push({ w: 1, icon: '', name, sub: '할 일', hay: `${name} ${also}`.toLowerCase(), run });
    if (ME && ME.role === 'admin') act('알림 잠시 끄기', '점검 배포 음소거', () => $('muteBtn') && $('muteBtn').click());
    for (const a of window.QUICK_ACTS || []) act(...a);
    return list;
  }
  function find(q) {
    const list = all();
    if (!q) {
      const byKey = new Map(list.filter((x) => x.k).map((x) => [x.k, x]));
      const bad = list.filter((x) => x.k && !CALM.has(health(D.targets.get(x.k)).level)).slice(0, 6);
      const seen = recent.map((k) => byKey.get(k)).filter((x) => x && !bad.includes(x)).slice(0, 5);
      return [...bad.map((x) => ({ ...x, head: '지금 확인이 필요한 대상' })), ...seen.map((x) => ({ ...x, head: '최근에 본 대상' })), ...list.filter((x) => !x.k && !x.deep).map((x) => ({ ...x, head: x.sub === '할 일' ? '할 일' : '화면' }))].slice(0, 24);
    }
    const words = q.toLowerCase().split(/\s+/);
    const score = (x) => { const n = x.name.toLowerCase(); return x.w * 3 + (n === q ? -9 : n.startsWith(words[0]) ? -4 : n.includes(words[0]) ? -2 : 0); };
    const hit = list.filter((x) => words.every((w) => x.hay.includes(w))).map((x) => [score(x), x]).sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name)).map(([, x]) => x).slice(0, 40);
    // 에이전트가 붙이는 요청 번호를 그대로 붙여 넣으면 그 요청을 연다
    if (/^[0-9a-f-]{8,64}$/i.test(q)) hit.push({ icon: '', name: `요청 번호 ${q} 열기`, sub: '호출 트리', run: () => window.openTree(q) });
    return hit;
  }
  function draw() {
    const q = input.value.trim();
    rows = find(q);
    at = Math.min(at, Math.max(0, rows.length - 1));
    let head = '';
    out.innerHTML = rows.length
      ? rows.map((x, i) => {
          const h = x.head && x.head !== head ? `<div class="qh">${esc((head = x.head))}</div>` : '';
          return `${h}<div class="qr" role="option" id="qr${i}" data-i="${i}" aria-selected="${i === at}"><b>${esc(x.name)}</b><span class="note">${esc(x.sub)}</span>${x.icon}</div>`;
        }).join('')
      : `<div class="empty">"${esc(q)}" 와 맞는 것이 없습니다.<br><span class="note">대상 이름 · 묶음 · 메뉴 이름으로 찾습니다. 띄어 써서 좁힐 수 있습니다 (예: web-01 프로세스)</span></div>`;
    input.setAttribute('aria-activedescendant', rows.length ? `qr${at}` : '');
    const on = out.querySelector('[aria-selected=true]');
    if (on) on.scrollIntoView({ block: 'nearest' });
  }
  function open() {
    if (!box.hidden) return;
    back = document.activeElement;
    box.hidden = false;
    input.value = ''; at = 0;
    draw();
    input.focus();
  }
  function close(focus) {
    if (box.hidden) return;
    box.hidden = true;
    if (focus && back && back.isConnected) back.focus();
  }
  const pick = (i) => { const x = rows[i]; if (!x) return; close(); x.run(); };
  window.openQuick = open;
  $('quickBtn').addEventListener('click', open);
  input.addEventListener('input', () => { at = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return; // 한글을 조합하는 중의 Enter 는 글자를 끝내는 것이다
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (rows.length) { at = (at + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length; draw(); } }
    else if (e.key === 'Enter') { e.preventDefault(); pick(at); }
    else if (e.key === 'Tab') e.preventDefault(); // 창 밖으로 나가지 않는다
  });
  out.addEventListener('mousedown', (e) => { const r = e.target.closest('.qr'); e.preventDefault(); if (r) pick(Number(r.dataset.i)); });
  box.addEventListener('mousedown', (e) => { if (e.target === box) close(true); });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyK') { e.preventDefault(); if (box.hidden) { if (!document.querySelector('[aria-modal=true]:not(.qbox)')) open(); } else close(true); return; }
    if (box.hidden) {
      const el = e.target;
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !(el.closest && el.closest('input, textarea, select, [contenteditable]')) && !document.querySelector('[aria-modal=true]:not(.qbox)')) { e.preventDefault(); open(); }
      return;
    }
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(true); }
  }, true);
})();
