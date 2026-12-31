// 화면 다시 보기(세션 리플레이) 재생기.
// 녹화된 화면 구조를 "스크립트가 전혀 실행되지 않는 틀(sandbox iframe)" 안에 다시 만들고, 바뀐 부분을 시간순으로 적용한다.
// 녹화 데이터는 공개 키로 누구나 보낼 수 있는 값이므로 믿지 않는다:
//  - 화면은 innerHTML 이 아니라 요소를 하나씩 만들어 붙이고, script · iframe · object 등은 만들지 않는다
//  - on* 속성, javascript: 주소는 버린다
//  - 틀 위에 투명한 막을 덮어 링크나 버튼이 눌리지 않게 한다
(function () {
  'use strict';
  const SVG = 'http://www.w3.org/2000/svg';
  const BLOCK = new Set(['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'base', 'meta', 'noscript', 'template', 'portal', 'applet', 'audio', 'video', 'source', 'track']);
  const URL_ATTR = new Set(['href', 'src', 'poster', 'action', 'formaction', 'xlink:href', 'background', 'data', 'ping', 'manifest']);
  const style = document.createElement('style');
  style.textContent = `
  .rp-back { position: fixed; inset: 0; z-index: 200; background: rgba(0,0,0,.72); display: flex; align-items: center; justify-content: center; }
  .rp { width: min(1500px, calc(96vw / var(--z, 1))); height: min(940px, calc(94vh / var(--z, 1))); background: var(--surface, #191919); color: var(--ink, #efefef); border: 1px solid var(--line, #333); border-radius: 10px; display: flex; flex-direction: column; overflow: hidden; }
  .rp-head { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-bottom: 1px solid var(--line, #333); }
  .rp-head .rp-url { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: var(--surface-2, #222); border-radius: 6px; padding: 4px 10px; font-size: 12px; }
  .rp-main { flex: 1; min-height: 0; display: flex; }
  .rp-stage { flex: 1; min-width: 0; position: relative; display: flex; align-items: center; justify-content: center; background: #0c0c0c; overflow: hidden; }
  .rp-hold { position: relative; flex: none; box-shadow: 0 0 0 1px #444; background: #fff; }
  .rp-wrap { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
  .rp-wrap iframe { display: block; border: 0; width: 100%; height: 100%; background: #fff; }
  .rp-over { position: absolute; inset: 0; overflow: hidden; }
  .rp-cur { position: absolute; left: 0; top: 0; width: 18px; height: 18px; margin: -2px 0 0 -2px; transition: transform .08s linear; pointer-events: none; display: none; }
  .rp-cur svg { display: block; filter: drop-shadow(0 1px 2px rgba(0,0,0,.6)); }
  .rp-hit { position: absolute; width: 36px; height: 36px; margin: -18px 0 0 -18px; border-radius: 50%; border: 3px solid #e76624; background: rgba(231,102,36,.25); animation: rp-hit .6s ease-out forwards; pointer-events: none; }
  @keyframes rp-hit { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.5); opacity: 0; } }
  .rp-toast { position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%); max-width: 80%; background: rgba(20,20,20,.92); color: #fff; border-radius: 6px; padding: 6px 12px; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; opacity: 0; transition: opacity .2s; pointer-events: none; }
  .rp-toast.on { opacity: 1; }
  .rp-toast.err { background: #dc3c3d; }
  .rp-msg { position: absolute; color: #bbb; font-size: 14px; text-align: center; padding: 20px; }
  .rp-side { width: 280px; flex: none; border-left: 1px solid var(--line, #333); display: flex; flex-direction: column; }
  .rp-side > .note { padding: 8px 12px; border-bottom: 1px solid var(--line, #333); }
  .rp-list { flex: 1; overflow: auto; }
  .rp-it { display: flex; gap: 8px; width: 100%; text-align: left; background: none; border: 0; border-left: 3px solid transparent; color: inherit; font: inherit; font-size: 12.5px; padding: 6px 10px; cursor: pointer; }
  .rp-it:hover { background: var(--surface-2, #222); }
  .rp-it.now { border-left-color: #338ced; background: var(--surface-2, #222); }
  .rp-it .t { flex: none; width: 38px; color: var(--ink-2, #999); font-variant-numeric: tabular-nums; }
  .rp-it .x { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rp-it.k7 .x { color: var(--crit, #ff7b7c); }
  .rp-ctl { display: flex; align-items: center; gap: 12px; padding: 10px 14px; border-top: 1px solid var(--line, #333); flex-wrap: wrap; }
  .rp-time { font-size: 12.5px; font-variant-numeric: tabular-nums; min-width: 96px; }
  .rp-bar { flex: 1; min-width: 200px; height: 18px; position: relative; cursor: pointer; }
  .rp-bar::before { content: ''; position: absolute; left: 0; right: 0; top: 7px; height: 4px; border-radius: 2px; background: var(--surface-2, #333); }
  .rp-fill { position: absolute; left: 0; top: 7px; height: 4px; border-radius: 2px; background: #338ced; }
  .rp-knob { position: absolute; top: 3px; width: 12px; height: 12px; margin-left: -6px; border-radius: 50%; background: #fff; box-shadow: 0 0 0 2px #338ced; }
  .rp-mark { position: absolute; top: 2px; width: 2px; height: 14px; margin-left: -1px; background: #e76624; opacity: .85; }
  .rp-mark.k7 { background: #dc3c3d; width: 3px; }
  .rp-mark.k0, .rp-mark.k8 { background: #bbb; }
  .rp-foot { padding: 0 14px 10px; }
  @media (max-width: 900px) { .rp-side { display: none; } }`;
  document.head.appendChild(style);

  const clock = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const safeUrl = (v) => /^(https?:\/\/|data:image\/|#)/i.test(String(v).trim());
  let P = null;

  function setAttr(el, name, v) {
    if (name === '_v') { try { el.value = '\u25cf'.repeat(Math.min(60, Number(v) || 0)); } catch {} return; }
    if (name === '_t') { try { el.value = String(v); } catch {} return; }
    if (name === '_c') { try { el.checked = !!v; } catch {} return; }
    const low = String(name).toLowerCase();
    if (!/^[a-z_:][\w:.-]*$/i.test(name) || low.startsWith('on') || low === 'srcdoc' || low === 'srcset' || low === 'target' || low === 'autofocus' || low === 'http-equiv') return;
    if (low === 'action' || low === 'formaction' || low === 'ping') return; // 다시 보기 화면은 어디로도 보내지 않는다
    if (URL_ATTR.has(low) && !safeUrl(v)) return;
    if (low === 'style' && /javascript:|expression\(|@import/i.test(String(v))) return;
    try { el.setAttribute(name, String(v)); } catch {}
  }
  // 녹화된 조각 -> 실제 요소. 만들 수 없는 것은 빈 상자로 바꾼다.
  function make(n, doc, depth = 0) {
    if (!n || typeof n !== 'object' || depth > 400) return null;
    if (typeof n.x === 'string') { const t = doc.createTextNode(n.x); P.nodes.set(n.i, t); return t; }
    let tag = String(n.t || '');
    let bad = !/^[a-zA-Z][a-zA-Z0-9-]*$/.test(tag) || BLOCK.has(tag.toLowerCase());
    if (tag.toLowerCase() === 'link' && !(n.a && String(n.a.rel).toLowerCase() === 'stylesheet')) bad = true;
    let el;
    try { el = bad ? doc.createElement('div') : n.s ? doc.createElementNS(SVG, tag) : doc.createElement(tag.toLowerCase()); } catch { el = doc.createElement('div'); bad = true; }
    if (!bad) {
      for (const k of Object.keys(n.a || {})) setAttr(el, k, n.a[k]);
      for (const c of Array.isArray(n.c) ? n.c : []) { const child = make(c, doc, depth + 1); if (child) el.appendChild(child); }
    }
    // 마우스를 올렸을 때의 모양: 재생 화면에는 진짜 마우스가 없으므로 :hover 규칙을 .w-hover 로 바꿔 두고, 녹화된 마우스 위치의 요소에 그 표시를 붙인다
    if (!bad && tag.toLowerCase() === 'style') { for (const t of el.childNodes) if (t.nodeType === 3 && t.nodeValue.includes(':hover')) t.nodeValue = hoverCss(t.nodeValue); }
    P.nodes.set(n.i, el);
    return el;
  }
  const hoverCss = (css) => String(css).replace(/:hover\b/g, '.w-hover');
  function hover(x, y) {
    const doc = P.frame.contentDocument;
    let el = null;
    try { el = doc.elementFromPoint(x, y); } catch {}
    const next = new Set();
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) next.add(n);
    for (const n of P.hovered || []) if (!next.has(n)) { try { n.classList.remove('w-hover'); } catch {} }
    for (const n of next) { try { n.classList.add('w-hover'); } catch {} }
    P.hovered = next;
  }
  const EXTRA_CSS = '[data-w-box]{position:relative;overflow:hidden}[data-w-box]::after{content:attr(data-w-box) " · 녹화하지 않음";position:absolute;left:6px;bottom:6px;font:12px/1.4 sans-serif;color:#fff;background:#000a;padding:2px 7px;border-radius:4px;white-space:nowrap}[data-w-box][data-w-state]::after{content:attr(data-w-box) " · " attr(data-w-state)}';

  function fit() {
    if (!P) return;
    const stage = P.el.querySelector('.rp-stage');
    const s = Math.min((stage.clientWidth - 24) / P.w, (stage.clientHeight - 24) / P.h, 1);
    P.scale = s > 0 ? s : 1;
    const hold = P.el.querySelector('.rp-hold'), wrap = P.el.querySelector('.rp-wrap');
    hold.style.width = P.w * P.scale + 'px'; hold.style.height = P.h * P.scale + 'px';
    wrap.style.width = P.w + 'px'; wrap.style.height = P.h + 'px';
    wrap.style.transform = `scale(${P.scale})`;
  }
  function toast(text, err) {
    const t = P.el.querySelector('.rp-toast');
    t.textContent = text; t.className = 'rp-toast on' + (err ? ' err' : '');
    clearTimeout(P.toastTimer);
    P.toastTimer = setTimeout(() => { if (P) t.classList.remove('on'); }, 2500);
  }

  // 녹화된 일 하나를 화면에 적용한다. quiet = 건너뛰며 빠르게 적용하는 중 (눌림 표시 · 알림을 띄우지 않는다)
  function apply(e, quiet) {
    const frame = P.frame, doc = frame.contentDocument, kind = e[1];
    if (kind === 0) {
      const d = e[2] || {};
      doc.open(); doc.write((d.dt ? '<!DOCTYPE html>' : '') + '<html><head></head><body></body></html>'); doc.close();
      P.nodes = new Map();
      const root = make(d.node, doc);
      if (root && root.nodeType === 1 && root.localName === 'html') doc.replaceChild(root, doc.documentElement);
      { const st = doc.createElement('style'); st.textContent = EXTRA_CSS; (doc.head || doc.documentElement).appendChild(st); P.hovered = null; }
      if (/^https?:\/\//i.test(d.base || '')) { const b = doc.createElement('base'); b.setAttribute('href', d.base); const head = doc.head || doc.documentElement; head.insertBefore(b, head.firstChild); }
      P.w = Math.max(200, Math.min(4000, Number(d.w) || 1280)); P.h = Math.max(200, Math.min(4000, Number(d.h) || 800));
      fit();
      try { frame.contentWindow.scrollTo(Number(d.sx) || 0, Number(d.sy) || 0); } catch {}
      P.url.textContent = String(d.path || '');
      P.masked = !!d.mask;
    } else if (kind === 1) {
      const d = e[2] || {};
      for (const id of d.r || []) { const n = P.nodes.get(id); if (n && n.parentNode) n.parentNode.removeChild(n); }
      for (const a of d.a || []) {
        const parent = P.nodes.get(a.p);
        if (!parent || parent.nodeType !== 1) continue;
        const before = a.b ? P.nodes.get(a.b) : null;
        const n = make(a.n, doc);
        if (n) parent.insertBefore(n, before && before.parentNode === parent ? before : null);
      }
      for (const [id, name, v] of d.at || []) { const n = P.nodes.get(id); if (!n || n.nodeType !== 1) continue; if (v == null) { try { n.removeAttribute(name); } catch {} } else setAttr(n, name, v); }
      for (const [id, v] of d.tx || []) { const n = P.nodes.get(id); if (n && n.nodeType === 3) n.nodeValue = n.parentNode && n.parentNode.nodeName === 'STYLE' ? hoverCss(v) : String(v); }
    } else if (kind === 2 || kind === 3) {
      P.cursor.style.display = 'block';
      P.cursor.style.transform = `translate(${Number(e[2]) || 0}px, ${Number(e[3]) || 0}px)`;
      P.xy = [Number(e[2]) || 0, Number(e[3]) || 0];
      if (!quiet) hover(P.xy[0], P.xy[1]);
      if (kind === 3 && !quiet) {
        const hit = document.createElement('div');
        hit.className = 'rp-hit'; hit.style.left = e[2] + 'px'; hit.style.top = e[3] + 'px';
        P.over.appendChild(hit);
        setTimeout(() => hit.remove(), 650);
        if (e[4]) toast('누름: ' + e[4]);
      }
    } else if (kind === 4) {
      try { if (!e[2]) frame.contentWindow.scrollTo(Number(e[3]) || 0, Number(e[4]) || 0); else { const n = P.nodes.get(e[2]); if (n && n.nodeType === 1) { n.scrollLeft = Number(e[3]) || 0; n.scrollTop = Number(e[4]) || 0; } } } catch {}
    } else if (kind === 5) {
      P.w = Math.max(200, Math.min(4000, Number(e[2]) || P.w)); P.h = Math.max(200, Math.min(4000, Number(e[3]) || P.h));
      fit();
    } else if (kind === 6) {
      const n = P.nodes.get(e[2]);
      if (n && n.nodeType === 1) setAttr(n, e[3] === 'c' ? '_c' : e[3] === 't' ? '_t' : '_v', e[4]);
    } else if (kind === 7) {
      if (!quiet) toast('✕ 에러: ' + e[2], true);
    } else if (kind === 8) {
      P.url.textContent = String(e[2] || '');
    } else if (kind === 9) {
      if (!quiet) toast(e[2] === 'toobig' ? '화면이 너무 커서 녹화하지 않았습니다' : '녹화가 여기서 끝났습니다 (크기 또는 시간 제한)');
    }
  }

  // 쉬는 구간(아무 일도 없던 시간)을 줄인 재생 시간표를 만든다
  function timeline() {
    const ev = P.events, vt = new Array(ev.length);
    let at = 0;
    for (let i = 0; i < ev.length; i++) {
      if (i > 0) { const gap = Math.max(0, ev[i][0] - ev[i - 1][0]); at += P.skip && gap > 2000 ? 700 : gap; }
      vt[i] = at;
    }
    P.vt = vt; P.total = Math.max(1, at);
  }
  function run(quiet) {
    while (P.idx < P.events.length && P.vt[P.idx] <= P.cur) { try { apply(P.events[P.idx], quiet); } catch (err) { /* 한 조각이 잘못돼도 계속 재생한다 */ } P.idx++; }
  }
  function seek(v) {
    v = Math.max(0, Math.min(P.total, v));
    if (v < P.cur) { P.idx = 0; P.over.querySelectorAll('.rp-hit').forEach((x) => x.remove()); }
    P.cur = v;
    run(true);
    if (P.xy) hover(P.xy[0], P.xy[1]);
    draw();
  }
  function draw() {
    const ratio = P.cur / P.total;
    P.el.querySelector('.rp-fill').style.width = ratio * 100 + '%';
    P.el.querySelector('.rp-knob').style.left = ratio * 100 + '%';
    const i = Math.max(0, Math.min(P.events.length - 1, P.idx - 1));
    const real = P.events[i][0] - P.events[0][0] + (P.idx < P.events.length ? Math.min(P.cur - P.vt[i], P.events[Math.min(P.events.length - 1, i + 1)][0] - P.events[i][0]) : 0);
    P.el.querySelector('.rp-time').textContent = `${clock(real)} / ${clock(P.events[P.events.length - 1][0] - P.events[0][0])}`;
    P.el.querySelector('[data-play]').textContent = P.playing ? '❚❚ 멈춤' : P.idx >= P.events.length ? '↺ 처음부터' : '▶ 재생';
    let now = null;
    for (const b of P.items) { if (b.i < P.idx) now = b.el; b.el.classList.remove('now'); }
    if (now) { now.classList.add('now'); if (P.playing) now.scrollIntoView({ block: 'nearest' }); }
  }
  function tick(ts) {
    if (!P || !P.playing) return;
    P.cur = Math.min(P.total, P.cur + Math.min(200, ts - P.lastTs) * P.speed);
    P.lastTs = ts;
    run(false);
    if (P.idx >= P.events.length && P.cur >= P.total) P.playing = false;
    draw();
    if (P.playing) requestAnimationFrame(tick);
  }
  function play(on) {
    if (on && P.idx >= P.events.length) seek(0);
    P.playing = on;
    P.lastTs = performance.now();
    draw();
    if (on) requestAnimationFrame(tick);
  }
  function marks() {
    const LABEL = { 0: (e) => '화면을 엶 ' + ((e[2] && e[2].path) || ''), 8: (e) => '화면 전환 ' + e[2], 3: (e) => '누름' + (e[4] ? ': ' + e[4] : ''), 7: (e) => '✕ 에러: ' + e[2], 9: () => '녹화 끝' };
    const bar = [], list = [];
    P.items = [];
    P.events.forEach((e, i) => {
      if (!LABEL[e[1]]) return;
      bar.push(`<i class="rp-mark k${e[1]}" style="left:${(P.vt[i] / P.total) * 100}%"></i>`);
      if (list.length < 400) list.push([i, e]);
    });
    P.el.querySelector('.rp-marks').innerHTML = bar.slice(0, 600).join('');
    const box = P.el.querySelector('.rp-list');
    box.textContent = '';
    for (const [i, e] of list) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'rp-it k' + e[1];
      const t = document.createElement('span'); t.className = 't'; t.textContent = clock(e[0] - P.events[0][0]);
      const x = document.createElement('span'); x.className = 'x'; x.textContent = LABEL[e[1]](e); x.title = x.textContent;
      b.append(t, x);
      b.addEventListener('click', () => seek(Math.max(0, P.vt[i] - (e[1] === 3 ? 400 : 0) + 1)));
      box.appendChild(b);
      P.items.push({ i, el: b });
    }
  }

  function close() {
    if (!P) return;
    P.playing = false;
    removeEventListener('resize', fit);
    removeEventListener('keydown', P.onKey, true);
    P.el.remove();
    P = null;
  }

  async function openReplay(name, sid, title) {
    close();
    const el = document.createElement('div');
    el.className = 'rp-back';
    el.innerHTML = `<div class="rp" role="dialog" aria-label="화면 다시 보기">
      <div class="rp-head"><b>화면 다시 보기</b><span class="note rp-title"></span><span class="rp-url mono"></span><button class="chip" type="button" data-x>닫기 (Esc)</button></div>
      <div class="rp-main">
        <div class="rp-stage"><div class="rp-msg">녹화를 불러오는 중…</div><div class="rp-hold" hidden><div class="rp-wrap"><iframe sandbox="allow-same-origin" title="녹화된 화면" tabindex="-1"></iframe><div class="rp-over"><div class="rp-cur"><svg width="18" height="18" viewBox="0 0 18 18"><path d="M2 1l13 7.5-5.6 1.3L12.6 16l-2.3 1-3.1-6.2L3 14.5z" fill="#fff" stroke="#111" stroke-width="1.2"/></svg></div></div></div></div><div class="rp-toast"></div></div>
        <div class="rp-side"><div class="note">무슨 일이 있었나 · 누르면 그 시점으로 갑니다</div><div class="rp-list"></div></div>
      </div>
      <div class="rp-ctl"><button class="chip" type="button" data-play>▶ 재생</button><span class="rp-time mono">0:00 / 0:00</span><div class="rp-bar"><div class="rp-fill"></div><div class="rp-marks"></div><div class="rp-knob"></div></div>
        <span class="quick"><button class="chip" type="button" data-speed="1" aria-pressed="true">1배</button><button class="chip" type="button" data-speed="2" aria-pressed="false">2배</button><button class="chip" type="button" data-speed="4" aria-pressed="false">4배</button></span>
        <label class="note"><input type="checkbox" data-skip checked> 아무 일 없는 구간 건너뛰기</label></div>
      <div class="note rp-foot">입력한 값은 녹화되지 않아 ●로 보입니다. 영상은 내용 없이 자리와 재생 상태만, 캔버스는 사이트가 켰을 때만 그림으로 남고, 끼워 넣은 다른 화면은 다시 보이지 않습니다. 눈금: <span style="color:#e76624">누름</span> · <span style="color:#dc3c3d">에러</span> · 화면 이동</div>
    </div>`;
    document.body.appendChild(el);
    el.querySelector('.rp-title').textContent = title || '';
    P = { el, frame: el.querySelector('iframe'), over: el.querySelector('.rp-over'), cursor: el.querySelector('.rp-cur'), url: el.querySelector('.rp-url'), nodes: new Map(), events: [], items: [], idx: 0, cur: 0, total: 1, vt: [], speed: 1, skip: true, playing: false, w: 1280, h: 800, scale: 1 };
    const mine = P;
    P.onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } else if (e.key === ' ' && e.target === document.body) { e.preventDefault(); play(!P.playing); } };
    addEventListener('keydown', P.onKey, true);
    addEventListener('resize', fit);
    el.addEventListener('click', (e) => {
      if (e.target === el || e.target.closest('[data-x]')) return close();
      if (!P.events.length) return;
      if (e.target.closest('[data-play]')) return play(!P.playing);
      const sp = e.target.closest('[data-speed]');
      if (sp) { P.speed = Number(sp.dataset.speed); el.querySelectorAll('[data-speed]').forEach((b) => b.setAttribute('aria-pressed', b === sp)); return; }
      const bar = e.target.closest('.rp-bar');
      if (bar) { const r = bar.getBoundingClientRect(); seek(((e.clientX - r.left) / r.width) * P.total); }
    });
    el.querySelector('[data-skip]').addEventListener('change', (e) => {
      if (!P.events.length) return;
      const i = Math.max(0, P.idx - 1);
      P.skip = e.target.checked;
      timeline(); marks();
      P.cur = P.vt[i];
      draw();
    });
    const res = await fetch(`/api/web/${encodeURIComponent(name)}/replay?sid=${encodeURIComponent(sid)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (P !== mine) return;
    const events = ((res && res.events) || []).filter((e) => Array.isArray(e) && typeof e[0] === 'number');
    const first = events.findIndex((e) => e[1] === 0);
    const msg = el.querySelector('.rp-msg');
    if (first < 0) { msg.textContent = events.some((e) => e[1] === 9 && e[2] === 'toobig') ? '이 화면은 너무 커서 녹화하지 않았습니다.' : '이 방문에는 화면 녹화가 없습니다. (녹화는 사이트의 스크립트에 data-replay="on" 이 있을 때만 남고, 3일 동안 보관합니다)'; return; }
    P.events = events.slice(first);
    msg.remove();
    el.querySelector('.rp-hold').hidden = false;
    timeline(); marks();
    seek(0);
    if (res.full) toast('이 방문은 녹화 크기 제한에 닿아 뒷부분이 없습니다');
    play(true);
  }
  window.openReplay = openReplay;
})();
