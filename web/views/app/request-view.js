// 요청 상세의 두 가지: 요청 정보(어떤 주소 · 값 · 헤더로 불렸고 무엇으로 답했나, 누가 불렀나) 와
// 멀티 트랜잭션 호출 그림(여러 서비스를 거친 요청을 상자와 선으로)
(() => {
  const SAY = {
    200: '정상', 201: '만들어짐', 202: '접수됨', 204: '정상 (내용 없음)', 206: '일부만 보냄', 301: '다른 주소로 이동', 302: '다른 주소로 이동', 303: '다른 주소로 이동', 304: '바뀐 것 없음', 307: '다른 주소로 이동', 308: '다른 주소로 이동',
    400: '잘못된 요청', 401: '로그인이 필요함', 403: '권한이 없음', 404: '없는 주소', 405: '허용하지 않는 방식', 408: '요청이 너무 늦게 옴', 409: '다른 작업과 충돌', 410: '없어진 주소', 413: '보낸 내용이 너무 큼', 415: '받을 수 없는 형식', 422: '값이 맞지 않음', 429: '너무 많이 부름',
    500: '서버 에러', 501: '지원하지 않는 기능', 502: '뒤쪽 서버의 답이 잘못됨', 503: '지금은 처리할 수 없음', 504: '뒤쪽 서버의 답을 기다리다 포기',
  };
  const say = (st) => SAY[st] || ['', '', '정상', '이동', '요청이 잘못됨', '서버 에러'][Math.floor(st / 100)] || '';
  const level = (st) => (st >= 500 ? 'critical' : st >= 400 ? 'warning' : 'ok');
  const open = (s) => { try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch { return String(s); } };
  const HID = '<span class="hid" title="비밀번호 · 토큰 · 개인정보로 보이는 값은 애플리케이션 안에서 가린 뒤에 보냅니다">가림</span>';
  const val = (v) => (v === '' ? '<span class="note">(빈 값)</span>' : esc(String(v)).split('***').join(HID));
  const pairs = (q) => String(q).split('&').filter(Boolean).map((kv) => { const i = kv.indexOf('='); return i < 0 ? [open(kv), ''] : [open(kv.slice(0, i)), open(kv.slice(i + 1))]; });
  const table = (rows) => `<table class="kvt"><tbody>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${val(v)}</td></tr>`).join('')}</tbody></table>`;
  // {"a":{"b":1}} → [["a.b", 1]] : 표 한 장으로 읽히게 편다
  function flat(v, at = '', out = []) {
    if (out.length >= 200) return out;
    if (v && typeof v === 'object') { const ks = Object.keys(v); if (!ks.length) out.push([at || '(내용)', Array.isArray(v) ? '[]' : '{}']); for (const k of ks) flat(v[k], Array.isArray(v) ? `${at}[${k}]` : at ? `${at}.${k}` : k, out); } else out.push([at || '(내용)', v === null ? 'null' : v]);
    return out;
  }
  let names;
  const country = (cc) => { if (!cc) return ''; try { names = names || new Intl.DisplayNames(['ko'], { type: 'region' }); return names.of(cc) || cc; } catch { return cc; } };

  // ---------- 누가 불렀나 ----------
  const WHO = { browser: '사람의 브라우저', app: '다른 프로그램', tool: '개발 도구', check: '상태 확인', bot: '검색 로봇' };
  function whoHtml(x, up) {
    const h = (x.http && x.http.h) || {}, by = x.by || {}, ip = x.ip ? `접속 IP <span class="mono">${esc(x.ip)}</span>${x.cc ? ` · ${esc(country(x.cc))}` : ''}` : '';
    if (up) return `<button class="lnk" type="button" data-up="${esc(up.id)}"><span class="badge">${esc(up.app)}</span><span class="mono">${esc(up.service)}</span></button> <span class="note">서비스가 불렀습니다 · 누르면 그 요청으로 갑니다</span>`;
    if (x.parent) return `다른 서비스 <span class="note">(추적 번호를 넘겨받았지만 부른 쪽의 기록은 없습니다${ip ? ` · ${ip}` : ''})</span>`;
    const lines = [];
    if (by.web) lines.push(`<button class="lnk" type="button" data-web="${esc(by.web)}" data-sid="${esc(by.sid || '')}"><span class="mono">${esc(by.page || by.web)}</span></button> <span class="note">화면에서 불렀습니다 · 누르면 그 방문의 흐름을 봅니다</span>`);
    else if (h.referer) lines.push(`<span class="mono">${val(open(h.referer))}</span> <span class="note">화면에서 불렀습니다</span>`);
    if (by.name) lines.push(`${by.kind && !lines.length ? `${WHO[by.kind]} · ` : ''}${esc(by.name)}`);
    if (ip) lines.push(ip);
    return lines.join('<br>') || '<span class="note">알 수 없음</span>';
  }

  // 같은 요청을 다시 보내 볼 수 있는 명령. 가려진 값은 *** 로 남으므로 직접 채워 넣는다
  function curl(x) {
    const h = x.http.h || {}, q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`, proto = h['x-forwarded-proto'] || 'http';
    const out = [`curl -X ${x.http.m} ${q(`${proto}://${h.host || 'localhost'}${x.http.url}`)}`];
    for (const k of ['content-type', 'accept', 'authorization', 'x-api-key', 'x-requested-with']) if (h[k]) out.push(`-H ${q(`${k}: ${h[k]}`)}`);
    if (x.http.body && !/^\(/.test(x.http.body)) out.push(`--data ${q(x.http.body)}`);
    return out.join(' ');
  }

  function info(x) {
    const r = x.http;
    if (!r) {
      if (x.sampledOut || x.otel) return '';
      return '<div class="txhead"><h2 class="rh">요청 정보</h2><div class="note">이 요청에는 주소 · 값 · 헤더가 없습니다. 이 애플리케이션의 에이전트가 예전 것이거나 <span class="mono">WATCHING_HTTP_DETAIL=0</span> 으로 꺼져 있습니다. 등록 명령을 다시 실행하고 애플리케이션을 켜면 남습니다.</div></div>';
    }
    const i = r.url.indexOf('?'), path = open(i < 0 ? r.url : r.url.slice(0, i)), qs = i < 0 ? [] : pairs(r.url.slice(i + 1)), h = r.h || {};
    const heads = Object.entries(h).filter(([k]) => k !== 'host');
    let body = '';
    if (r.body) {
      if (/^\(/.test(r.body)) body = `<span class="note">${esc(r.body.replace(/^\(|\)$/g, ''))}</span>`;
      else if (/^[[{]/.test(r.body)) { try { body = table(flat(JSON.parse(r.body))); } catch { body = `<pre class="rb">${val(r.body)}</pre>`; } } else body = table(pairs(r.body));
    }
    const size = r.rl != null ? fmtBytes(r.rl) : '';
    const rows = [
      ['응답', r.st ? `<span class="st ${level(r.st)}">${r.st >= 400 ? (r.st >= 500 ? '✕' : '!') : '✓'} ${r.st}</span> ${esc(say(r.st))}${r.to ? ` → <span class="mono">${val(open(r.to))}</span>` : ''}${r.rt || size ? ` <span class="note">${esc([(r.rt || '').split(';')[0], size].filter(Boolean).join(' · '))}</span>` : ''}` : r.cut ? '<span class="st warning">! 답을 받기 전에 끊김</span> <span class="note">부른 쪽이 기다리다 연결을 닫았습니다</span>' : '<span class="note">응답 코드가 남지 않았습니다</span>'],
      ['주소', `<span class="mono"><b>${esc(r.m)}</b> ${h.host ? `<span class="note">${esc(h.host)}</span>` : ''}${val(path)}</span>`],
      ['누가 불렀나', `<span id="txWho">${whoHtml(x, null)}</span>`],
      ...(qs.length ? [['넘어온 값', table(qs)]] : []),
      ...(body ? [['보낸 본문', body]] : []),
    ];
    // 트리 창은 트리를 보려고 띄운다: 한 줄로 접어 둔다
    const [head, tail] = TREE_ID ? [`<details class="txhead reqinfo"><summary>요청 정보 <span class="mono">${esc(r.m)} ${esc(h.host || '')}${val(path)}</span>${r.st ? ` → <span class="st ${level(r.st)}">${r.st}</span> ${esc(say(r.st))}` : ''}</summary>`, '</details>'] : ['<div class="txhead reqinfo">', '</div>'];
    return `${head}<h2 class="rh">${TREE_ID ? '' : '요청 정보 '}<button class="chip" type="button" id="reqCurl" title="같은 요청을 터미널에서 다시 보내 볼 수 있는 명령입니다. 가려진 값은 *** 로 남아 있어 직접 채워 넣어야 합니다">curl 로 복사</button></h2>` +
      `<dl class="rq">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>` +
      (heads.length ? `<details class="rhd"><summary>헤더 ${heads.length}개 보기</summary>${table(heads)}</details>` : '') + tail;
  }
  function wire(box, x) {
    const b = box.querySelector('#reqCurl');
    if (b) b.addEventListener('click', async () => {
      const text = curl(x); let ok = false;
      try { await navigator.clipboard.writeText(text); ok = true; } catch { // http 로 연 화면에는 클립보드 기능이 없다
        const t = document.createElement('textarea'); t.value = text; t.style.cssText = 'position:fixed;opacity:0'; document.body.append(t); t.select();
        try { ok = document.execCommand('copy'); } catch { /* 아래에서 알린다 */ } t.remove();
      }
      b.textContent = ok ? '✓ 복사했습니다' : '복사하지 못했습니다'; setTimeout(() => { b.textContent = 'curl 로 복사'; }, 1800);
    });
    const who = box.querySelector('#txWho');
    if (who) who.addEventListener('click', (e) => {
      const u = e.target.closest('[data-up]'), w = e.target.closest('[data-web]');
      if (u) window.txView.move(u.dataset.up);
      else if (w && TREE_ID) window.open(`/#/web/${encodeURIComponent(w.dataset.web)}/visits`, '_blank');
      else if (w) { closeDrawer(); window.WV.openVisitOf(w.dataset.web, w.dataset.sid); }
    });
  }

  // ---------- 멀티 트랜잭션 호출 그림 ----------
  // rows: 같은 추적 번호의 요청들. 한 서비스가 같은 서비스의 같은 기능을 여러 번 부른 것은 상자 하나로 묶는다(×N)
  function group(rows) {
    const byId = new Map(rows.map((r) => [r.id, r])), kids = new Map(), roots = [];
    for (const r of rows) { const p = r.parent && byId.get(r.parent.slice(0, 12)); if (p && p !== r) (kids.get(p.id) || kids.set(p.id, []).get(p.id)).push(r); else roots.push(r); }
    const seen = new Set();
    const pack = (list) => {
      const m = new Map();
      for (const r of list) { if (seen.has(r.id)) continue; seen.add(r.id); const k = r.app + '\n' + r.service; (m.get(k) || m.set(k, []).get(k)).push(r); }
      return [...m.values()].map((rs) => {
        const below = rs.flatMap((r) => kids.get(r.id) || []), sum = (k) => rs.reduce((a, r) => a + (r[k] || 0), 0);
        const inKids = below.reduce((a, r) => a + r.elapsed, 0), n = { app: rs[0].app, service: rs[0].service, rows: rs, el: sum('elapsed'), fails: rs.filter((r) => r.error), kids: pack(below), leaf: [] };
        n.own = Math.max(0, n.el - inKids);
        // 이 서비스가 부른 것 가운데 기록이 없는 곳: DB 와, 에이전트를 붙이지 않은 바깥 서비스
        const got = rs.filter((r) => r.leaf);
        if (got.length) { // 상대별로 모은 기록이 있으면 어느 DB · 어느 서버인지까지 적는다
          const by = new Map();
          for (const r of got) for (const l of r.leaf) { const k = l.k + l.on, v = by.get(k) || by.set(k, { kind: l.k === 'sql' ? 'db' : 'ext', prod: { redis: 'Redis', mongodb: 'MongoDB', rabbitmq: 'RabbitMQ', kafka: 'Kafka' }[l.kind], name: l.on, el: 0, n: 0, err: 0, max: 0, top: '' }).get(k); v.el += l.sum; v.n += l.n; v.err += l.err; if (l.max >= v.max) { v.max = l.max; v.top = l.top; } }
          n.leaf = [...by.values()].sort((a, b) => b.el - a.el).slice(0, 8);
          return n;
        }
        if (sum('sqlTime') > 0) n.leaf.push({ kind: 'db', name: 'DB', el: sum('sqlTime') });
        const out = sum('apiTime') - inKids;
        if (sum('apiTime') > 0 && (!below.length || out > Math.max(20, inKids * 0.2))) n.leaf.push({ kind: 'ext', name: below.length ? '그 밖의 외부 서비스' : '외부 서비스', el: Math.max(0, out) });
        return n;
      });
    };
    const out = pack(roots.sort((a, b) => a.start - b.start));
    for (const r of rows) if (!seen.has(r.id)) out.push(...pack([r])); // 서로를 부모로 가리키는 잘못된 기록도 빠뜨리지 않는다
    return out;
  }
  // avail: 그릴 수 있는 폭. 좁은 패널에서도 처음부터 끝 서비스까지 보이게 상자 폭을 맞추고, 그래도 안 되면 옆으로 넘긴다
  function map(rows, sel, color, avail, leaf = true) {
    const tree = group(rows), total = Math.max(1, Math.max(...rows.map((r) => r.end)) - Math.min(...rows.map((r) => r.start)));
    const all = [], ends2 = []; let deep = 0;
    // key: 나무에서의 자리(/0/1/). 고른 상자와 이어진 길을 찾는 데 쓴다. to: 상자를 누르면 볼 요청 (실패한 것, 없으면 가장 오래 걸린 것)
    (function each(l, d, up) { l.forEach((n, i) => { n.d = d; n.key = `${up}${i}/`; n.to = (n.fails[0] || [...n.rows].sort((p, q) => q.elapsed - p.elapsed)[0]).id; if (!leaf) n.leaf = []; deep = Math.max(deep, d); all.push(n); each(n.kids, d + 1, n.key); }); })(tree, 0, '/');
    // 자리가 넉넉하면 DB · 외부 서비스도 따로 상자로 그리고, 좁으면 서비스 상자의 아랫줄에 적는다
    const GX = avail < 700 ? 26 : 56, GY = 12, LW = 168, LH = 46, ends = Math.max(0, ...all.filter((n) => n.leaf.length).map((n) => n.d + 1)), apart = ends && avail >= (deep + 1) * 150 + deep * GX + (ends > deep ? GX + LW : 0) + 6;
    const W = Math.max(138, Math.min(230, Math.floor((avail - 6 - deep * GX - (apart && ends > deep ? GX + LW : 0)) / (deep + 1)))), H = 72, high = (n) => H + (n.leaf.length && !apart ? 19 : 0);
    const worst = [...all].sort((x, y) => y.own - x.own)[0], boxes = [], lines = [];
    let y = 0;
    const put = (n) => { // 아래 것을 먼저 놓고, 그 가운데에 자신을 놓는다
      const h = high(n), x = n.d * (W + GX), from = y, ys = n.kids.map((k) => [put(k), k]);
      if (apart) n.leaf.forEach((f, i) => { const key = `${n.key}L${i}/`; ys.push([y + LH / 2, { fails: f.err ? [1] : [], key }]); ends2.push({ f, x: x + W + GX, y, key, to: n.to }); y += LH + GY; });
      let top = ys.length ? Math.max(from, (ys[0][0] + ys.at(-1)[0]) / 2 - h / 2) : from;
      y = Math.max(y, top + h + GY);
      boxes.push({ n, x, y: top, h });
      for (const [ky, k] of ys) lines.push({ x1: x + W, y1: top + h / 2, x2: x + W + GX, y2: ky, bad: k.fails.length, key: k.key });
      return top + h / 2;
    };
    tree.forEach(put);
    boxes.sort((a, b) => a.x - b.x || a.y - b.y); // 키보드(Tab)로도 부르는 순서대로 옮겨 다닌다
    const w = Math.max((deep + 1) * W + deep * GX, ...ends2.map((e) => e.x + LW)), h = Math.max(H, y - GY), pct = (v) => Math.max(2, Math.min(100, (v / total) * 100));
    const arrow = (l) => { const m = (l.x1 + l.x2) / 2, c = l.bad ? C.crit : C.axis; return `<g data-key="${l.key}"><path d="M${l.x1} ${l.y1} C${m} ${l.y1} ${m} ${l.y2} ${l.x2 - 7} ${l.y2}" fill="none" stroke="${c}" stroke-width="1.5"/><path d="M${l.x2} ${l.y2} l-8 -4 v8 z" fill="${c}"/></g>`; };
    const boxHtml = ({ n, x, y: t, h: bh }) => {
      const st = n.rows.length === 1 ? n.rows[0].st : (n.fails[0] || {}).st, here = n.rows.some((r) => r.id === sel);
      const mark = n.fails.length ? `<span class="st critical">✕ ${n.rows.length > 1 ? `${n.fails.length}건 실패` : st || '실패'}</span>` : st >= 400 ? `<span class="st warning">! ${st}</span>` : '';
      const tip = `${n.app} · ${n.service}${n.fails.length ? ' · ' + n.fails[0].error : ''}\n걸린 시간 ${fmtMs(n.el)} · 그중 이 서비스가 쓴 시간 ${fmtMs(n.own)}${n.leaf.map((f) => ` · ${f.name} ${fmtMs(f.el)}`).join('')}`;
      return `<button type="button" class="tb${n.fails.length ? ' bad' : ''}${here ? ' on' : ''}" style="left:${x}px;top:${t}px;width:${W}px;height:${bh}px" data-key="${n.key}" data-ids="${esc(n.rows.map((r) => r.id).join(' '))}" data-tx="${esc(n.to)}" title="${esc(tip)}">` +
        `<span class="t1"><span class="badge" style="background:${color(n.app)}">${esc(n.app)}</span>${n.rows.length > 1 ? `<span class="xn">×${n.rows.length}</span>` : ''}${mark}${here ? '<span class="now" title="위쪽에 열려 있는 요청입니다">보는 중</span>' : ''}</span><span class="t2 mono">${esc(n.service)}</span>` +
        `<span class="t3"><span class="tbar"><i style="width:${pct(n.el)}%"></i><i style="width:${pct(n.own)}%;background:${n === worst ? C.orange : C.blue}"></i></span><b>${fmtMs(n.el)}</b></span>` +
        (n.leaf.length && !apart ? `<span class="t4">${n.leaf.map((f) => `${esc(f.name)} <b>${fmtMs(f.el)}</b>`).join(' · ')}</span>` : '') + '</button>';
    };
    const endHtml = ({ f, x, y: t, key, to }) => `<button type="button" class="tleaf${f.err ? ' bad' : ''}" data-key="${key}" data-tx="${esc(to)}" data-k="${f.kind === 'db' ? 'sql' : 'api'}" data-to="${esc(f.name)}" style="left:${x}px;top:${t}px;width:${LW}px;height:${LH}px" title="${esc(`${f.kind === 'db' ? 'DB' : f.prod || '외부 서비스'} ${f.name}${f.n ? `\n${f.n}번 불러 ${fmtMs(f.el)}${f.err ? ` · ${f.err}번 실패` : ''}\n가장 오래 걸린 것 ${fmtMs(f.max)}: ${f.top}` : ''}`)}">` +
      `<svg width="18" height="20" viewBox="0 0 18 20" aria-hidden="true">${f.kind === 'db' ? '<ellipse cx="9" cy="4" rx="7" ry="2.6"/><path d="M2 4v12c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6V4M2 10c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6"/>' : '<circle cx="9" cy="10" r="7"/><path d="M2 10h14M9 3c2.6 2.2 2.6 11.8 0 14M9 3c-2.6 2.2-2.6 11.8 0 14"/>'}</svg>` +
      `<span><span class="mono">${esc(f.name)}</span><span class="note">${f.n ? `${f.n}번 · ` : ''}<b>${fmtMs(f.el)}</b>${f.err ? ` · <span class="st critical">✕ ${f.err}번 실패</span>` : ''}</span></span></button>`;
    return `<div class="tmap"><div class="tmi" style="width:${w}px;height:${h}px"><svg width="${w}" height="${h}" aria-hidden="true">${lines.map(arrow).join('')}</svg>${boxes.map(boxHtml).join('')}${ends2.map(endHtml).join('')}</div></div>` +
      `<div class="legend"><span><i class="sw" style="background:var(--line)"></i>걸린 시간</span><span><i class="sw" style="background:${C.blue}"></i>그 서비스가 스스로 쓴 시간</span><span><i class="sw" style="background:${C.orange}"></i>가장 오래 걸린 곳</span></div>`;
  }
  // 패널을 넓히거나 창 크기를 바꾸면 폭에 맞춰 다시 그린다
  // 돌려주는 것: zoom(배율 | 'fit') · leaf(DB · 외부 서비스를 보일지)
  const eyes = new WeakMap(); // 그림이 놓인 자리 → 폭을 지켜보는 것
  function mount(host, rows, sel, color, pick) {
    if (eyes.has(host)) eyes.get(host).disconnect();
    let w = 0, z = 1, leaf = true, pin = null;
    // 고른 상자에 테두리를 두르고, dim 이면 그 상자와 이어지지 않은 것을 흐리게 한다
    const mark = () => {
      const i = host.querySelector('.tmi');
      if (!i) return;
      const all = [...i.querySelectorAll('[data-key]')], box = pin && all.find((b) => b.dataset.ids && b.dataset.ids.split(' ').includes(pin.id));
      const leafOf = box && pin.on != null ? all.find((b) => b.dataset.k === pin.k && b.dataset.to === pin.on && b.dataset.key.startsWith(box.dataset.key) && b.dataset.key.slice(box.dataset.key.length).startsWith('L')) : null, at = leafOf || box;
      i.classList.toggle('dim', !!(at && pin.dim));
      for (const b of all) { b.classList.toggle('pick', b === at); b.classList.toggle('rel', !!at && (b.dataset.key.startsWith(at.dataset.key) || at.dataset.key.startsWith(b.dataset.key))); if (b.tagName === 'BUTTON') b.setAttribute('aria-pressed', b === at); }
    };
    const draw = () => {
      if (!host.isConnected) { if (eyes.has(host)) eyes.get(host).disconnect(); return; }
      const cw = host.clientWidth; if (!cw || Math.abs(cw - w) < 8) return;
      w = cw; host.innerHTML = map(rows, sel, color, w, leaf);
      host.querySelector('.tmi').style.zoom = z;
      mark();
      const on = host.querySelector('.tb.on'), m = host.querySelector('.tmap');
      if (on) { m.scrollLeft = Math.max(0, on.offsetLeft - 20); m.scrollTop = Math.max(0, on.offsetTop - 60); }
    };
    host.addEventListener('click', (e) => { const t = e.target.closest('[data-tx]'); if (dragged && e.detail) return; if (t) pick(t.dataset.tx, t.dataset.k ? { k: t.dataset.k, on: t.dataset.to } : null); else if (e.target.closest('.tmap')) pick(null); }); // 빈 곳은 선택 풀기. 키보드로 누른 것(detail 0)은 끌기와 헷갈리지 않는다
    // 빈 곳을 잡고 끌면 그림이 움직인다
    let from = null, dragged = false;
    host.addEventListener('pointerdown', (e) => { const m = e.target.closest('.tmap'); dragged = false; if (!m || e.button || e.pointerType === 'touch') return; from = { x: e.clientX, y: e.clientY, l: m.scrollLeft, t: m.scrollTop, m }; });
    host.addEventListener('pointermove', (e) => { if (!from) return; if (!(e.buttons & 1)) { from = null; return; } const dx = e.clientX - from.x, dy = e.clientY - from.y; if (!dragged && Math.abs(dx) + Math.abs(dy) < 5) return; if (!dragged) host.setPointerCapture(e.pointerId); /* 그림 밖으로 나가도 이어서 끈다 */ dragged = true; from.m.scrollLeft = from.l - dx; from.m.scrollTop = from.t - dy; });
    for (const n of ['pointerup', 'pointercancel']) host.addEventListener(n, () => { from = null; });
    draw();
    const eye = new ResizeObserver(draw); eye.observe(host); eyes.set(host, eye);
    const again = () => { w = 0; draw(); };
    const api = {
      onzoom: null, // Ctrl+휠로 배율이 바뀌면 부른다
      zoom(to) {
        const m = host.querySelector('.tmap'), i = host.querySelector('.tmi');
        if (!i) return z;
        z = to === 'fit' ? Math.min(1, (m.clientWidth - 6) / i.offsetWidth) : Math.max(0.3, Math.min(2, to));
        i.style.zoom = z;
        return z;
      },
      leaf(on) { leaf = on; again(); },
      pin(v) { pin = v; mark(); }, // { id, k, on, dim } 고른 요청(과 그 요청이 부른 DB · 외부 서비스)
    };
    // Ctrl(⌘)+휠: 마우스가 가리키는 곳을 그대로 두고 키우거나 줄인다
    host.addEventListener('wheel', (e) => {
      const m = e.target.closest('.tmap');
      if (!m || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const b = m.getBoundingClientRect(), k = b.width / m.offsetWidth || 1, px = (e.clientX - b.left) / k, py = (e.clientY - b.top) / k, was = z;
      api.zoom(z * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
      m.scrollLeft = (m.scrollLeft + px) * (z / was) - px; m.scrollTop = (m.scrollTop + py) * (z / was) - py;
      if (api.onzoom) api.onzoom(z);
    }, { passive: false });
    return api;
  }

  window.requestView = { country, info, wire, whoHtml, map, mount, group, curl, say, level };
})();
