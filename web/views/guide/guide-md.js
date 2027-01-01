// 사용자 가이드의 글(web/guide/*.md)을 읽는 곳. 화면(guide-view.js) · AI 조사(collector/ai/guide.js) · PDF(docs/make-pdf.js)가 같은 글을 함께 쓴다.
// 화면(DOM)을 직접 만지지 않는다. 서버에서도 읽히기 때문이다.
//
// 글 쓰는 법 (마크다운의 일부만 쓴다)
//   # 장 제목 {#장}  ·  ## 절 {#절}  ·  ### 작은 제목     {#…} 는 주소(#/guide/…)이고 겹치면 안 된다. 장의 주소는 파일 이름과 같아야 한다. 화면 설명은 그 화면의 이름을 쓴다 (app-tx, db-slow, alerts …)
//   {app.tx} {alerts}      메뉴의 이름. web/menu.js 에서 읽으므로 이름이 바뀌어도 글이 어긋나지 않고, 누르면 그 화면이 열린다
//   「저장」                 화면에 적힌 단추 · 칸의 이름. 실제로 화면에 있는 말이어야 한다 (test 브랜치의 test/web/guide.test.js 가 본다)
//   [글](#절)               가이드 안의 다른 곳으로
//   ![설명](이름.webp 1360x860)   web/guide/img 의 사진
//   > 알아두기   >! 조심할 것   | 표 |   - 목록   1. 순서   ``` 명령 ```
((root, make) => { if (typeof module === 'object' && module.exports) module.exports = make(require('../../menu.js')); else root.GuideMd = make(root); })(typeof self === 'undefined' ? this : self, (given) => {
  // 차례. 앞의 것부터 읽으면 처음 쓰는 사람이 순서대로 배운다
  const CHAPTERS = [
    ['처음', ['start', 'basics', 'add']],
    ['모니터링 방법', ['monitor', 'trouble']],
    ['화면 설명', ['overview', 'app', 'server', 'db', 'mw', 'web', 'etc']],
    ['설정과 운영', ['alerts', 'ai', 'manage', 'ops', 'words']],
  ];
  const IDS = CHAPTERS.flatMap(([, l]) => l);
  const KIND_KO = { app: '애플리케이션', server: '서버', game: '게임', url: 'URL', job: '정기 작업', db: '데이터베이스', net: '네트워크 장비', mw: '미들웨어', web: '브라우저' };
  // 브라우저에서는 menu.js 의 이름들이 전역 const 라 window 에 없다: 부를 때 읽는다
  const menu = () => (given && given.MENUS ? given : { MENUS, ADMIN_MENU, PAGES, MORE_TABS });
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  // {app.tx} → { label, go }. 없는 이름이면 null
  function screen(key) {
    const m = menu(), [kind, page] = key.split('.');
    if (page) {
      const hit = (m.MENUS[kind] || []).find(([id]) => id === page);
      return hit && { label: hit[1], full: `${KIND_KO[kind]} > ${(m.MORE_TABS[kind] || []).includes(page) ? '더 보기 > ' : ''}${hit[1]}`, kind, page };
    }
    const a = m.ADMIN_MENU.find(([id]) => id === key), p = m.PAGES.find(([id]) => id === key);
    return a ? { label: `관리 > ${a[1]}`, full: `관리 > ${a[1]}`, kind: key, page: '' } : p ? { label: p[1], full: p[1], kind: key, page: '' } : null;
  }

  // 한 줄 안의 꾸밈. 코드(`…`) 안은 건드리지 않는다
  function inline(s) {
    return s.split(/(`[^`]+`)/).map((x, i) => {
      if (i % 2) return `<code>${esc(x.slice(1, -1))}</code>`;
      return esc(x)
        .replace(/\[([^\]]+)\]\(#([\w-]+)\)/g, (_, t, id) => `<a href="#/guide/${id}">${t}</a>`)
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`)
        .replace(/\{([a-z]+(?:\.[a-z]+)?)\}/g, (all, k) => { const g = screen(k); return g ? `<a class="gopen" role="button" tabindex="0" data-open="${k}" title="이 화면 열기: ${esc(g.full)}">${esc(g.label)}</a>` : all; })
        .replace(/「([^」]+)」/g, '<span class="gui">$1</span>')
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    }).join('');
  }

  const HEAD = /^(#{1,3})\s+(.+?)(?:\s+\{#([\w-]+)\})?\s*$/;
  const IMG = /^!\[([^\]]*)\]\(([\w.-]+)(?:\s+(\d+)x(\d+))?\)\s*$/;
  const cells = (l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  // 글 → HTML. opt.img: 사진이 있는 주소
  function html(md, opt = {}) {
    const L = String(md).replace(/\r/g, '').split('\n'), out = [], img = opt.img || 'guide/img/';
    let i = 0;
    const isBlock = (l) => !l.trim() || HEAD.test(l) || IMG.test(l) || /^(```|>|\||\s*[-*]\s|\s*\d+\.\s)/.test(l);
    // 목록: 들여 쓴 줄은 그 항목 안에 넣는다 (명령이나 사진, 안쪽 목록)
    function list() {
      const num = /^\s*\d+\.\s/.test(L[i]), from = num ? parseInt(L[i], 10) : 1, re = num ? /^\d+\.\s+(.*)$/ : /^[-*]\s+(.*)$/, items = [];
      while (i < L.length && re.test(L[i])) {
        const head = re.exec(L[i++])[1], sub = [];
        while (i < L.length && (/^\s{2,}\S/.test(L[i]) || (!L[i].trim() && /^\s{2,}\S/.test(L[i + 1] || '')))) sub.push(L[i++].replace(/^ {2,3}/, ''));
        items.push(`<li>${inline(head)}${sub.length ? html(sub.join('\n'), opt) : ''}</li>`);
        if (!(L[i] || '').trim() && re.test(L[i + 1] || '')) i++;
      }
      out.push(num ? `<ol${from > 1 ? ` start="${from}"` : ''}>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
    }
    while (i < L.length) {
      const l = L[i];
      if (!l.trim()) { i++; continue; }
      let m;
      if (/^```/.test(l)) {
        const body = [];
        for (i++; i < L.length && !/^```/.test(L[i]); i++) body.push(L[i]);
        i++;
        out.push(`<div class="gcode"><button class="chip" type="button" data-gcopy>복사</button><pre>${esc(body.join('\n'))}</pre></div>`);
      } else if ((m = HEAD.exec(l))) {
        const n = m[1].length;
        out.push(`<h${n}${m[3] ? ` id="g-${m[3]}"` : ''}>${inline(m[2])}${m[3] && n > 1 ? `<a class="ganchor" href="#/guide/${m[3]}" aria-label="이 자리의 주소">#</a>` : ''}</h${n}>`); i++;
      } else if ((m = IMG.exec(l))) {
        out.push(`<figure><button type="button" class="gimg" data-gzoom aria-label="크게 보기"><img src="${img}${m[2]}" alt="${esc(m[1])}" loading="${opt.eager ? 'eager' : 'lazy'}"${m[3] ? ` width="${m[3]}" height="${m[4]}"` : ''}></button><figcaption>${inline(m[1])}</figcaption></figure>`); i++;
      } else if (/^>/.test(l)) {
        const warn = /^>!/.test(l), body = [];
        for (; i < L.length && /^>/.test(L[i]); i++) body.push(L[i].replace(/^>!?\s?/, ''));
        out.push(`<div class="gdn${warn ? ' warn' : ''}">${html(body.join('\n'), opt)}</div>`);
      } else if (/^\|/.test(l)) {
        const rows = [];
        for (; i < L.length && /^\|/.test(L[i]); i++) rows.push(L[i]);
        const body = rows.filter((r) => !/^\|[\s:|-]+\|?\s*$/.test(r)).map(cells);
        out.push(`<div class="gdt"><table><thead><tr>${body[0].map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${body.slice(1).map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      } else if (/^([-*]|\d+\.)\s/.test(l)) list();
      else {
        const body = [l.trim()];
        for (i++; i < L.length && !isBlock(L[i]); i++) body.push(L[i].trim());
        out.push(`<p>${inline(body.join(' '))}</p>`);
      }
    }
    return out.join('\n');
  }

  // 글 → 읽을 수 있는 글자 (찾기 · AI). 메뉴 이름은 어디에 있는지까지 적는다
  const plain = (s) => String(s).replace(/!\[[^\]]*\]\([^)]*\)\n?/g, '').replace(/^\s*```\w*\n?/gm, '').replace(/^\|[\s:|-]+\|\s*\n/gm, '').replace(/^\|\s*(.*?)\s*\|\s*$/gm, (_, r) => r.replace(/\s*(?<!\\)\|\s*/g, ' · ')).replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\{([a-z]+(?:\.[a-z]+)?)\}/g, (all, k) => { const g = screen(k); return g ? g.full : all; }).replace(/「([^」]+)」/g, '"$1"').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/^>!?\s?/gm, '').replace(/^###\s+/gm, '').replace(/`([^`\n]+)`/g, '$1').replace(/^\|[\s:|-]+\|\s*$\n?/gm, '').replace(/\n{2,}/g, '\n').trim();
  // 장 하나를 절로 나눈다: [{ id, chapter, title, top, text }]. 첫 절은 장의 머리글이다
  function sections(md, chapter) {
    const out = []; let cur = null, top = '', fence = false;
    for (const l of String(md).replace(/\r/g, '').split('\n')) {
      if (/^\s*```/.test(l)) fence = !fence;
      const m = !fence && HEAD.exec(l);
      if (m && m[1].length < 3) { if (m[1].length === 1) top = m[2]; cur = { id: m[3] || '', chapter, title: m[2], top, lines: [] }; out.push(cur); } else if (cur) cur.lines.push(l);
    }
    return out.map(({ lines, ...x }) => ({ ...x, title: plain(x.title), text: plain(lines.join('\n')) }));
  }
  return { CHAPTERS, IDS, screen, html, plain, sections, esc };
});
