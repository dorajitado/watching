// 호출 관계도 (서버맵): 부른 쪽 → 이 애플리케이션 → 부른 상대 → 그 상대가 또 부른 곳 …
// 애플리케이션마다 자기가 직접 부른 것만 알고 있으므로(topology · /map), 여기서 하나로 잇는다.
// 권한: 볼 수 없는 애플리케이션의 관계는 서버가 아예 주지 않으므로 그 앞에서 저절로 멈춘다.
(() => {
  const HOPS = 5, APPS = 24, MINE = 14, THEIRS = 8, ROWS = 6; // 몇 단계까지 · 몇 개 앱까지 따라가나 / 한 앱이 부른 상대를 몇 곳까지 그리나 (보고 있는 앱, 그 너머의 앱) / 한 상자에 부른 쪽을 몇 줄까지 적나
  const KINDS = { user: '요청 발생', web: '화면에서 부름', app: '애플리케이션', msg: '받은 메시지', unknown: '에이전트가 없는 곳', hidden: '볼 권한이 없음', sql: '데이터베이스', api: '외부 API', redis: 'Redis', mongodb: 'MongoDB', rabbitmq: 'RabbitMQ', kafka: 'Kafka' };
  const VAGUE = new Set(['', 'db', 'DB', '외부 서비스', '(그 밖의 외부 서비스)']); // 어디인지 모르는 이름. 같은 글자여도 같은 곳이라고 말할 수 없다
  const LOCAL = /(^|[@/])(localhost|127(\.\d+){3}|\[?::1\]?|host\.docker\.internal)(:\d+)?$/i; // 부른 서버마다 다른 곳을 가리키는 주소

  // 두 앱이 부른 상대가 같은 곳이면 같은 열쇠가 나온다 → 상자 하나에 선이 여럿 들어온다
  function keyOf(e, i, hostOf) {
    if (e.kind === 'app') return `app|${e.to}`;
    if (e.kind === 'hidden' || VAGUE.has(e.to)) return `${e.kind}|${e.to}|${e.from}|${i}`;
    return LOCAL.test(e.to) ? `${e.kind}|${e.to}|${hostOf(e.from) || 'app:' + e.from}` : `${e.kind}|${e.to}`;
  }

  // edgesOf(앱) → 그 앱의 관계 목록 (모르면 undefined), hostOf(앱) → 그 앱이 도는 서버
  function build(me, edgesOf, hostOf = () => '') {
    const root = `app|${me}`, nodes = new Map([[root, { key: root, name: me, kind: 'me', hop: 0 }]]), links = [], queue = [root];
    const mine = edgesOf(me) || [], callers = mine.filter((e) => e.to === me);
    let less = 0, deeper = 0, opened = 0; // 많아서 못 그린 상대 수 · 뒤가 더 있는데 멈춘 앱 수
    while (queue.length) {
      const at = nodes.get(queue.shift()), out = (edgesOf(at.name) || []).map((e, i) => ({ e, key: '', i })).filter(({ e }) => e.from === at.name && !(at.key === root && e.to === me));
      if (!out.length) continue;
      if (at.hop >= HOPS || opened >= APPS) { deeper++; at.more = true; continue; }
      opened++;
      out.sort((a, b) => b.e.calls - a.e.calls);
      const max = at.key === root ? MINE : THEIRS, top = out.slice(0, max);
      if (at.key === root) less = out.length - top.length; else at.less = out.length - top.length;
      // 많이 부른 곳을 고르되 늘어놓는 순서는 이름순: 3초마다 다시 그릴 때 상자가 자리를 바꾸지 않게
      for (const x of top) x.key = keyOf(x.e, x.i, hostOf);
      top.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      for (const { e, key } of top) {
        // 이 앱을 다시 부르는 것은 왼쪽 "부른 쪽"에 이미 있으면 또 그리지 않는다
        if (key === root && callers.some((c) => c.kind === 'app' && c.from === at.name)) continue;
        if (!nodes.has(key)) { nodes.set(key, { key, name: e.to, kind: e.kind, hop: at.hop + 1 }); if (e.kind === 'app') queue.push(key); }
        links.push({ from: at.key, to: key, e });
      }
    }
    // 서로 부르는 경우: 먼저 찾은 선을 앞으로 가는 선으로, 돌아오게 되는 선은 back 으로 따로 그린다
    const next = new Map();
    const reach = (a, b, seen = new Set()) => a === b || (!seen.has(a) && !!seen.add(a) && (next.get(a) || []).some((n) => reach(n, b, seen)));
    for (const l of links) { l.back = reach(l.to, l.from); if (!l.back) next.set(l.from, [...(next.get(l.from) || []), l.to]); }
    return { root, nodes, links, callers, less, deeper };
  }

  const NW = 210, MW = 170, GAP = 84, SEP = 14, LINE = 14, ROW = 34, PASS = 10; // 상자 너비 · 가운데 상자 너비 · 열 사이 · 위아래 사이 · 글 한 줄 · 부른 쪽 하나(두 줄) · 지나가는 선이 차지하는 높이
  // 상자마다 x · y(가운데) · h, 선마다 지나는 점들을 정한다
  function layout(g) {
    const fwd = g.links.filter((l) => !l.back), col = new Map([...g.nodes.keys()].map((k) => [k, 0]));
    // 부른 앱보다 늘 오른쪽 칸에 (가장 긴 길 기준)
    for (let moved = true; moved;) { moved = false; for (const l of fwd) if (col.get(l.to) <= col.get(l.from)) { col.set(l.to, col.get(l.from) + 1); moved = true; } }
    const cols = [], boxes = new Map(), segs = [];
    const add = (b) => { (cols[b.col] = cols[b.col] || []).push(b); return b; };
    for (const n of g.nodes.values()) {
      const into = g.links.filter((l) => l.to === n.key), rows = Math.min(ROWS, into.length);
      boxes.set(n.key, add({ ...n, into, col: col.get(n.key), h: n.key === g.root ? 48 : into.length < 2 ? 58 : 42 + rows * ROW + (into.length > ROWS ? LINE + 4 : 0), prev: [], nextTo: [] }));
    }
    // 여러 칸을 건너뛰는 선은 사이 칸마다 빈 자리를 잡아 둔다: 선이 남의 상자를 뚫고 지나가지 않게
    for (const l of fwd) {
      let a = boxes.get(l.from); l.via = [];
      const z = boxes.get(l.to);
      for (let c = a.col + 1; c < z.col; c++) { const p = add({ pass: true, col: c, h: PASS, prev: [], nextTo: [] }); l.via.push(p); segs.push([a, p]); a = p; }
      segs.push([a, z]);
    }
    for (const [a, b] of segs) { a.nextTo.push(b); b.prev.push(a); }
    // 이어진 것끼리 가까운 높이에 오도록 순서를 고친다 (선이 덜 엇갈린다)
    const rank = () => cols.forEach((c) => c.forEach((b, i) => { b.i = c.length > 1 ? i / (c.length - 1) : 0.5; }));
    const mean = (l, f) => l.reduce((a, x) => a + f(x), 0) / l.length;
    const sweep = (list, side) => { for (const c of list) { const w = new Map(c.map((b) => [b, b[side].length ? mean(b[side], (x) => x.i) : b.i])); c.sort((a, b) => w.get(a) - w.get(b)); rank(); } };
    rank();
    for (let n = 0; n < 4; n++) { sweep(cols.slice(1), 'prev'); sweep(cols.slice(0, -1).reverse(), 'nextTo'); }
    // 높이: 이어진 것들의 가운데로 끌어당기되 겹치지 않게
    const settle = (c, want) => {
      const y = c.map(want);
      for (let i = 1; i < c.length; i++) y[i] = Math.max(y[i], y[i - 1] + (c[i - 1].h + c[i].h) / 2 + SEP);
      const off = mean(c.map((b, i) => y[i] - want(b)), (v) => v);
      c.forEach((b, i) => { b.next = y[i] - off; });
      for (const b of c) b.y = b.next;
    };
    for (const c of cols) { let y = 0; for (const b of c) { b.y = y + b.h / 2; y += b.h + SEP; } for (const b of c) b.y -= (y - SEP) / 2; }
    for (let n = 0; n < 4; n++) {
      for (const c of cols.slice(1)) settle(c, (b) => (b.prev.length ? mean(b.prev, (x) => x.y) : b.y));
      for (const c of cols.slice(0, -1).reverse()) settle(c, (b) => (b.nextTo.length ? mean(b.nextTo, (x) => x.y) : b.y));
    }
    // 왼쪽: 부른 쪽
    const left = g.callers.slice(0, MINE).map((e, i, l) => ({ e, name: e.from, kind: e.kind, h: 58, y: boxes.get(g.root).y + (i - (l.length - 1) / 2) * (58 + SEP) }));
    const all = [...cols.flat(), ...left], top = Math.min(...all.map((b) => b.y - b.h / 2)), bottom = Math.max(...all.map((b) => b.y + b.h / 2));
    for (const b of all) b.y += 12 - top;
    const x0 = 10 + NW + GAP;
    for (const c of cols) for (const b of c) { b.x = b.col ? x0 + MW + GAP + (b.col - 1) * (NW + GAP) : x0; b.w = b.col ? NW : MW; }
    for (const b of left) { b.x = 10; b.w = NW; }
    // 여러 곳에서 부른 상자: 부른 쪽마다 두 줄씩 적고, 선은 자기 줄에 닿는다. 위에서 오는 선이 윗줄이다
    for (const b of boxes.values()) {
      const from = (l) => (l.back ? 1e6 : 0) + (l.via && l.via.length ? l.via[l.via.length - 1] : boxes.get(l.from)).y;
      b.into.sort((p, q) => from(p) - from(q));
      b.into.forEach((l, i) => { l.y = b.into.length < 2 || b.key === g.root ? b.y : b.y - b.h / 2 + 42 + (i < ROWS ? i * ROW + 14 : ROWS * ROW + 6); });
    }
    const back = g.links.filter((l) => l.back), low = bottom + 12 - top;
    back.forEach((l, i) => { l.lane = low + 14 + i * 10; l.off = 14 + (i % 6) * 6; });
    const H = low + (back.length ? 14 + back.length * 10 : 0) + 12;
    // 상자가 몇 안 되면 그림이 위에 붙지 않게 가운데로
    const pad = Math.max(0, (200 - H) / 2);
    if (pad) { for (const b of all) b.y += pad; for (const l of g.links) { l.y += pad; if (l.back) l.lane += pad; } }
    const last = Math.max(1, cols.length - 1);
    return { boxes, left, links: g.links, W: x0 + MW + GAP + last * NW + (last - 1) * GAP + 10, H: H + pad * 2 };
  }

  const bad = (e) => e.errRate >= 10, tone = (e) => (bad(e) ? C.crit : C.axis), wide = (e) => Math.min(4, 1.5 + e.perSec / 8);
  const rate = (e) => (e.perSec >= 1 ? `초당 ${e.perSec.toFixed(1)}건` : e.perSec * 60 >= 1 ? `분당 ${Math.round(e.perSec * 60)}건` : `모두 ${e.calls.toLocaleString('ko-KR')}건`);
  const cut = (t, n) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
  const nums = (e) => `${rate(e)} · ${fmtMs(e.avg)}${e.errRate >= 0.05 ? `<tspan style="fill:${bad(e) ? C.crit : C.ink2}"> · ${bad(e) ? '✕ ' : ''}실패 ${e.errRate.toFixed(1)}%</tspan>` : ''}`;
  const full = (e) => `모두 ${e.calls.toLocaleString('ko-KR')}번 · 평균 ${fmtMs(e.avg)}${e.errRate ? ` · 실패 ${e.errRate.toFixed(1)}%` : ''}`;
  const tip = (x, y, e) => `<path d="M${x} ${y} l-8 -4 v8 z" fill="${tone(e)}"/>`;
  const curve = (x1, y1, x2, y2) => `C${(x1 + x2) / 2} ${y1} ${(x1 + x2) / 2} ${y2} ${x2} ${y2}`;

  function svgOf(g, l, canOpen) {
    let out = '';
    const me = l.boxes.get(g.root), path = (d, e, more = '') => { out += `<path d="${d}" fill="none" stroke="${tone(e)}" stroke-width="${wide(e)}"${more}/>`; };
    for (const b of l.left) { const x = b.x + b.w; path(`M${x} ${b.y} ${curve(x, b.y, me.x - 7, me.y)}`, b.e); out += tip(me.x, me.y, b.e); }
    for (const k of l.links) {
      const a = l.boxes.get(k.from), z = l.boxes.get(k.to), x = a.x + a.w;
      if (k.back) { // 되돌아가는 호출: 상자 사이와 맨 아래로 돌아가는 점선
        path(`M${x} ${a.y + 8} H${x + k.off} V${k.lane} H${z.x - k.off - 8} V${k.y} H${z.x - 7}`, k.e, ' stroke-dasharray="5 4" stroke-linejoin="round"');
      } else {
        let d = `M${x} ${a.y}`, px = x, py = a.y;
        for (const p of k.via) { d += ` ${curve(px, py, p.x, p.y)} H${p.x + p.w}`; px = p.x + p.w; py = p.y; }
        path(`${d} ${curve(px, py, z.x - 7, k.y)}`, k.e);
      }
      out += tip(z.x, k.y, k.e);
    }
    const box = (b, into) => {
      const jump = b.kind === 'app' && canOpen(b.name), one = into.length === 1, top = b.y - b.h / 2, x = b.x + 10, red = into.some((i) => bad(i.e));
      const title = `${b.name}\n${KINDS[b.kind] || ''}${into.map((i) => `\n${one ? '' : i.who + ' → '}${full(i.e)}`).join('')}${b.more ? '\n이 뒤로 더 이어집니다' : ''}${b.less ? `\n이 앱이 부른 곳이 ${b.less}곳 더 있습니다` : ''}${jump ? '\n누르면 이 애플리케이션의 관계도로 갑니다' : ''}`;
      let s = `<g${jump ? ` data-mapapp="${esc(b.name)}" tabindex="0" role="link" class="jump"` : ''}><title>${esc(title)}</title><rect x="${b.x}" y="${top}" width="${b.w}" height="${b.h}" rx="8" fill="${C.surface2}" stroke="${red ? C.crit : C.axis}"/>` +
        `<text x="${x}" y="${top + 17}" font-weight="600">${esc(cut(b.name, 26))}${jump ? ' →' : ''}</text><text x="${x}" y="${top + 33}" class="el">${KINDS[b.kind] || ''}${one ? '' : ` · ${into.length}곳에서 부름`}${b.more ? ' · 뒤에 더 있음' : ''}</text>`;
      if (one) s += `<text x="${x}" y="${top + 49}" class="el">${nums(into[0].e)}</text>`;
      else {
        into.slice(0, ROWS).forEach((i, n) => { const y = top + 42 + n * ROW; s += `<text x="${x}" y="${y + 12}">${esc(cut(i.who, 28))}</text><text x="${x}" y="${y + 12 + LINE}" class="el">${nums(i.e)}</text>`; });
        if (into.length > ROWS) s += `<text x="${x}" y="${top + 42 + ROWS * ROW + 10}" class="el">그 밖 ${into.length - ROWS}곳</text>`;
      }
      return s + '</g>';
    };
    for (const b of l.left) out += box(b, [{ e: b.e }]);
    for (const b of l.boxes.values()) {
      if (b !== me) out += box(b, b.into.map((k) => ({ e: k.e, who: k.from === k.to ? '자기 자신' : g.nodes.get(k.from).name })));
      else out += `<rect x="${b.x}" y="${b.y - 24}" width="${b.w}" height="48" rx="8" fill="${C.surface2}" stroke="${C.blue || C.axis}" stroke-width="1.5"/><text x="${b.x + b.w / 2}" y="${b.y - 3}" text-anchor="middle" font-weight="600">${esc(cut(b.name, 22))}</text><text x="${b.x + b.w / 2}" y="${b.y + 14}" text-anchor="middle" class="el">이 애플리케이션</text>`;
    }
    if (g.nodes.size === 1) out += `<text x="${me.x + MW + GAP + NW / 2}" y="${me.y + 4}" text-anchor="middle" class="el">부른 DB · 외부 서비스 없음</text>`;
    return out;
  }

  // 그림 아래의 설명
  function notes(g) {
    const l = [], far = [...g.nodes.values()].filter((n) => n.less).length, more = g.callers.length - MINE;
    if (more > 0 || g.less) l.push(`많이 부른 ${MINE}곳까지만 그렸습니다. ${[more > 0 && `부른 쪽 ${more}곳`, g.less && `부른 상대 ${g.less}곳`].filter(Boolean).join(' · ')}이 더 있고, 전체는 "통계" 메뉴의 외부 호출 · 부른 쪽에서 볼 수 있습니다.`);
    if ([...g.nodes.values()].some((n) => n.hop > 1) || g.links.some((k) => k.from !== g.root)) l.push(`다른 애플리케이션에서 나가는 선의 숫자는 그 애플리케이션이 부른 전체입니다. ${g.nodes.get(g.root).name} 때문에 부른 것만 센 값이 아닙니다.`);
    if (g.links.some((k) => k.back)) l.push('점선은 앞쪽으로 되돌아가는 호출입니다.');
    if (g.deeper || far) l.push('뒤에 더 있는 애플리케이션은 상자를 누르면 그곳부터 이어서 볼 수 있습니다.');
    return l.join(' ');
  }

  // ---------- 화면 ----------
  // 지난 기간의 관계는 앱마다 받아 온다. null = 받는 중, 'fail' = 못 받음
  const past = { edges: null, more: null, q: '' };
  const known = (name) => D.targets.has('app:' + name);
  const get = (name) => fetch(`/api/app/${encodeURIComponent(name)}/map?${past.q}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  async function load() {
    past.edges = past.more = null; render();
    // 실시간일 때는 최근 1시간의 것도 받아 둔다: 지금 들어온 요청이 없어도 빈 화면 대신 보여 준다
    past.q = RANGE || FIXED ? rangeQuery() : `from=${Date.now() - 3600000}&to=${Date.now()}`;
    const mark = past.q, same = still(() => cur.page), d = await get(cur.name);
    if (!same() || mark !== past.q) return;
    past.edges = d ? d.edges : 'fail'; render();
  }
  // 그다음 단계들: 한 단계씩, 받는 대로 이어 그린다
  async function loadMore() {
    const more = (past.more = new Map([[cur.name, past.edges]])), same = still(() => cur.page);
    for (let hop = 1, at = [cur.name]; hop < HOPS + 1 && more.size <= APPS; hop++) {
      const next = [...new Set(at.flatMap((n) => (more.get(n) || []).filter((e) => e.from === n && e.kind === 'app' && !more.has(e.to) && known(e.to)).map((e) => e.to)))].slice(0, APPS + 1 - more.size);
      if (!next.length) return;
      const got = await Promise.all(next.map(get));
      if (!same() || past.more !== more) return;
      next.forEach((n, i) => more.set(n, got[i] ? got[i].edges : []));
      at = next;
      render();
    }
  }
  function render() {
    if (!showing('app-map')) return;
    const old = RANGE || FIXED, now = A().topology || [], hour = !old && !now.length && Array.isArray(past.edges) && past.edges.length > 0, edges = old || hour ? past.edges : now, svg = $('topo');
    $('topoN').textContent = `서버맵 · ${old ? periodText() : hour ? '최근 60초에는 요청이 없어 최근 1시간 것을 보여 줍니다' : '최근 60초'} · 상자 안은 호출 수와 평균 시간`;
    const size = (w, h) => { svg.setAttribute('viewBox', `0 0 ${w} ${h}`); svg.style.height = 'auto'; svg.style.aspectRatio = `${w} / ${h}`; svg.style.maxHeight = Math.round(h * 1.15) + 'px'; svg.style.minWidth = Math.round(w * 0.9) + 'px'; };
    const say = (t, t2 = '') => { size(760, 217); $('topoMore').textContent = ''; svg.innerHTML = `<text x="380" y="105" text-anchor="middle" class="el">${t}</text><text x="380" y="127" text-anchor="middle" class="el">${t2}</text>`; };
    if (!edges) return say('불러오는 중…');
    if (edges === 'fail') return say('불러오지 못했습니다', '기간을 다시 눌러 보세요');
    if (!edges.length) return old ? say('고른 기간에 들어온 요청이 없습니다') : say('최근 1시간 동안 들어온 요청이 없습니다', '더 지난 관계는 위쪽 "기간"에서 고르면 보입니다');
    const useOld = old || hour;
    if (useOld && !past.more) loadMore();
    const g = build(cur.name, useOld ? (n) => past.more.get(n) : (n) => (n === cur.name ? now : known(n) && D.apps[n] ? D.apps[n].topology : undefined), (n) => (D.targets.get('app:' + n) || {}).host);
    const l = layout(g);
    size(l.W, l.H);
    svg.innerHTML = svgOf(g, l, known);
    $('topoMore').textContent = notes(g);
  }
  // 관계는 앱마다 따로 도착한다. 몰려 오는 것을 모아 한 번만 그린다
  let wait = 0;
  const soon = () => { if (!wait && showing('app-map')) wait = setTimeout(() => { wait = 0; render(); }, 100); };
  if (typeof $ === 'function') {
    const open = (e) => { const b = e.target.closest('[data-mapapp]'); if (b) { e.preventDefault(); go('app', b.dataset.mapapp, 'map'); } };
    $('topo').addEventListener('click', open);
    $('topo').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') open(e); });
  }
  window.mapView = { load, render, soon, build, layout };
})();
