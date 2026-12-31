// Watching 화면 다시 보기(세션 리플레이) 녹화기. browser.js 가 data-replay 옵션이 켜져 있을 때만 불러온다.
//
//   <script src=".../browser.js" data-app="내-사이트" data-key="..." data-replay="on"></script>
//
//   data-replay="on"         화면을 녹화한다. 입력한 값은 보내지 않는다 (글자 수만큼 ● 로 보인다).
//   data-replay="mask"       화면의 글자도 모두 ● 로 바꿔서 보낸다 (모양과 움직임만 남는다).
//   data-replay-sample="20"  방문 100곳 중 몇 곳을 녹화할지 (기본 100)
//
// 페이지의 요소에 붙이는 표시
//   data-private       이 안의 글자는 항상 ● 로 바꾼다 (이름 · 주소 · 주문 내역 등)
//                      속성에 적힌 값도 보내지 않는다: 설명 글(title · alt · placeholder · aria-label …)과 value 는 지우고,
//                      data-* 는 이름만 남기고(열림/닫힘 같은 화면 상태 낱말은 그대로), 링크 주소는 # 로, 그림 주소는 ? 뒤를 뗀다.
//                      data-replay="mask" 일 때는 화면 전체가 이렇게 된다.
//   data-noreplay      이 안은 아예 녹화하지 않는다 (같은 크기의 빈 상자로 보인다)
//   data-replay-show   이 안의 입력 칸은 값을 그대로 보낸다 (검색어처럼 숨길 필요가 없는 칸).
//                      비밀번호 칸은 그래도 보내지 않는다 ("비밀번호 보기"를 눌러 글자가 보이는 동안에도). 카드 번호 · 인증 번호 칸도 마찬가지다.
//
// 글을 써넣는 자리(contenteditable: 게시글 편집기 · 채팅 입력창)도 입력 칸으로 보고 글자를 ● 로 바꾼다.
//
// 녹화하는 것: 화면의 구조와 바뀐 부분, 마우스 움직임 · 누른 위치 · 스크롤 · 창 크기.
// 녹화하지 않는 것: 입력한 값, 비밀번호, 숨은 입력 칸, 스크립트, 쿠키, 끼워 넣은 다른 화면(iframe) · 영상 · 캔버스의 내용.
(function () {
  'use strict';
  var cfg = window.__watchingReplay;
  if (!cfg || window.__watchingReplayOn || !window.MutationObserver || !window.WeakMap) return;
  window.__watchingReplayOn = true;

  var MAX_SNAPSHOT = 1200000; // 화면 하나가 이보다 크면 녹화하지 않는다
  var MAX_TOTAL = 8000000; // 방문 한 건에서 보내는 전체 크기
  var MAX_MS = 20 * 60 * 1000; // 화면 하나를 녹화하는 최대 시간
  var ids = new WeakMap();
  var nextId = 1, seq = 0, stopped = false, started = Date.now();
  var sent = 0;
  try { sent = Number(sessionStorage.getItem('__w_rpb')) || 0; } catch (e) {}
  var buf = [], bufSize = 0;

  // ---------- 가리기 ----------
  var near = function (node, sel) { var el = node && (node.nodeType === 1 ? node : node.parentElement); return el && el.closest ? el.closest(sel) : null; };
  var blocked = function (node) { return !!near(node, '[data-noreplay]'); };
  // 글을 써넣는 자리(편집기 · 채팅 입력창)인가: 입력 칸과 똑같이 가린다
  var editable = function (node) { var el = near(node, '[contenteditable]'); return !!el && String(el.getAttribute('contenteditable')).toLowerCase() !== 'false' && !near(node, '[data-replay-show]'); };
  var hideText = function (node) { return cfg.mask || !!near(node, '[data-private], .w-private') || editable(node); };
  var dots = function (s) { return String(s).replace(/[^\s]/g, '\u25cf'); };
  // 한 번이라도 비밀번호 칸이었던 칸. "비밀번호 보기"를 누르면 type 이 text 로 바뀌므로, 지금의 type 만 보면 비밀번호가 새 나간다.
  var secrets = new WeakSet();
  var SECRET_AC = /password|one-time-code|\bcc-/i, SECRET_NAME = /pass-?_?(word|wd|code)|passwd|pwd|\bpin\b|cvc|cvv|card-?_?(no|num)|otp|jumin|\bssn\b|비밀번호|주민|카드\s?번호|인증\s?번호/i;
  var isSecret = function (el) {
    if (secrets.has(el)) return true;
    var say = [el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder')].join(' ');
    if (/^password$/i.test(el.type || '') || SECRET_AC.test(el.getAttribute('autocomplete') || '') || SECRET_NAME.test(say)) { secrets.add(el); return true; }
    return false;
  };
  // 입력 칸의 값을 그대로 보내도 되는가: 사이트가 data-replay-show 로 표시한 칸만, 비밀번호 · 숨은 칸은 절대 아님
  var showValue = function (el) { return !isSecret(el) && !cfg.mask && !!near(el, '[data-replay-show]') && !/^hidden$/i.test(el.type || '') && !near(el, '[data-private], .w-private'); };

  var abs = function (u) { try { var x = new URL(u, document.baseURI); return /^(https?:|data:image\/)/.test(x.href) ? x.href : ''; } catch (e) { return ''; } };
  var URL_ATTR = { href: 1, src: 1, poster: 1, action: 1, 'xlink:href': 1, background: 1 };
  // 가린 영역에서 지우는 속성 (사람이 읽는 글이나 값이 들어가는 것)
  var TEXT_ATTR = { title: 1, alt: 1, placeholder: 1, label: 1, summary: 1, abbr: 1, download: 1, cite: 1, datetime: 1, content: 1, value: 1, ping: 1, longdesc: 1, 'aria-label': 1, 'aria-description': 1, 'aria-valuetext': 1, 'aria-placeholder': 1, 'aria-roledescription': 1, 'aria-braillelabel': 1, 'aria-brailleroledescription': 1 };
  // 가린 영역에서도 그대로 두는 data-* 값: 화면 상태를 나타내는 정해진 낱말뿐이다 (스타일이 이 값을 보고 모양을 정한다)
  var STATE = {};
  ('true false open closed on off active inactive checked unchecked indeterminate selected disabled expanded collapsed visible hidden show hide ' +
    'top bottom left right start end center horizontal vertical row column light dark none auto both single multiple first last odd even ' +
    'default primary secondary tertiary success warning danger error info outline ghost link solid xs sm md lg xl small medium large ' +
    'loading idle pending complete empty entering entered exiting exited delayed-open instant-open').split(' ').forEach(function (w) { STATE[w] = 1; });
  // 속성 하나를 보낼 값으로 바꾼다. 보내지 않을 것은 null. (처음 화면과 바뀐 부분이 같은 규칙을 쓴다)
  function attrOut(node, an, av) {
    var low = String(an).toLowerCase(), name = node.nodeName;
    if (low.indexOf('on') === 0 || low === 'srcdoc' || low === 'srcset' || low === 'integrity' || low === 'nonce') return null;
    var isField = name === 'INPUT' || name === 'TEXTAREA' || name === 'SELECT';
    var isButton = name === 'INPUT' && /^(button|submit|reset)$/i.test(node.type);
    if (isField && (low === 'value' || low === 'checked') && !isButton) return null;
    if (name === 'OPTION' && low === 'selected') return null;
    var hide = hideText(node);
    if (hide) {
      if (low === 'value' && isButton) return dots(av); // 버튼에 적힌 글자
      if (TEXT_ATTR[low]) return null;
      if (low.indexOf('data-') === 0) return STATE[String(av).toLowerCase()] ? av : '';
      if (low === 'action' || low === 'formaction') return null;
      if (low === 'href' || low === 'xlink:href') {
        if (av.charAt(0) === '#') return av.length > 60000 ? null : av; // 같은 문서 안의 조각(아이콘 등)을 가리키는 것
        if (/^(a|area)$/i.test(name)) return '#'; // 링크: 주소는 보내지 않고 링크 모양만 남긴다
      }
    }
    if (URL_ATTR[low]) {
      av = abs(av);
      if (!av) return null;
      if (hide && av.indexOf('data:') !== 0) av = av.replace(/\?[^#]*/, ''); // 그림 · 스타일 주소는 모양에 필요하므로 ? 뒤(값이 실리는 곳)만 뗀다
    }
    return av.length > 60000 ? null : av;
  }
  var NO_TAG = { SCRIPT: 1, NOSCRIPT: 1, BASE: 1, META: 1, TEMPLATE: 1, HEAD_SCRIPT: 1 };
  var BOX_TAG = { IFRAME: 1, FRAME: 1, OBJECT: 1, EMBED: 1, CANVAS: 1, VIDEO: 1, AUDIO: 1 };

  // 스타일 파일의 내용을 그대로 싣는다 (다시 볼 때 원래 사이트에 접속하지 않아도 같은 모양이 나오게)
  function cssOf(sheet) {
    try {
      var rules = sheet.cssRules, out = '';
      for (var i = 0; i < rules.length && out.length < 400000; i++) out += rules[i].cssText + '\n';
      var base = sheet.href || document.baseURI;
      return out.replace(/url\((['"]?)(?!data:|https?:|\/\/|#)([^'")]+)\1\)/g, function (m, q, u) { try { return 'url("' + new URL(u, base).href + '")'; } catch (e) { return m; } });
    } catch (e) { return null; } // 다른 사이트의 스타일 파일은 내용을 읽을 수 없다
  }

  // ---------- 캔버스 · 영상 ----------
  // 캔버스: data-replay-canvas="on" 일 때만, 그려진 모습을 1초마다 그림으로 남긴다 (바뀌었을 때만 보낸다).
  // 영상 · 소리: 내용은 보내지 않고 자리와 대표 그림(poster), 재생 중인지 · 몇 초째인지만 남긴다.
  var canvases = [], canvasBytes = 0, MAX_CANVAS = 3000000, MAX_ONE_CANVAS = 300000;
  function shot(node) {
    try {
      if (!node.width || !node.height) return '';
      var d = node.toDataURL('image/webp', 0.5);
      if (d.indexOf('data:image/webp') !== 0) d = node.toDataURL('image/jpeg', 0.5);
      return d.length <= MAX_ONE_CANVAS ? d : '';
    } catch (e) { return null; } // 다른 사이트의 그림이 섞인 캔버스는 읽을 수 없다
  }
  function canvasNode(node, id) {
    if (!cfg.canvas || cfg.mask || hideText(node)) return null;
    var d = shot(node);
    if (!d) return null;
    var r = node.getBoundingClientRect();
    canvasBytes += d.length;
    canvases.push({ n: node, id: id, last: d });
    var a = { src: d, 'data-w-canvas': '1', width: String(Math.round(r.width)), height: String(Math.round(r.height)) };
    if (node.className && typeof node.className === 'string') a['class'] = node.className;
    if (node.id) a.id = node.id;
    if (node.getAttribute('style')) a.style = node.getAttribute('style');
    return { i: id, t: 'img', a: a, c: [] };
  }
  setInterval(function () {
    if (stopped || !canvases.length) return;
    var at = [];
    for (var i = canvases.length - 1; i >= 0; i--) {
      var c = canvases[i];
      if (!c.n.isConnected || ids.get(c.n) !== c.id) { canvases.splice(i, 1); continue; }
      if (canvasBytes > MAX_CANVAS) continue;
      var d = shot(c.n);
      if (d === null) { canvases.splice(i, 1); continue; }
      if (d && d !== c.last) { c.last = d; canvasBytes += d.length; at.push([c.id, 'src', d]); }
    }
    if (at.length) add([Date.now(), 1, { at: at }]);
  }, 1000);
  var clock = function (s) { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2); };
  var mediaState = function (node) { return (node.ended ? '끝까지 봄' : node.paused ? '멈춤' : '재생 중') + ' · ' + clock(node.currentTime) + (isFinite(node.duration) && node.duration ? ' / ' + clock(node.duration) : ''); };
  function mediaNode(node, id) {
    var b = box(node, id, node.nodeName === 'VIDEO' ? '영상' : '소리');
    b.a['data-w-state'] = mediaState(node);
    var poster = node.nodeName === 'VIDEO' && !hideText(node) ? abs(node.getAttribute('poster') || '') : '';
    if (poster) b.a.style += ';background:#000 url("' + poster.replace(/["\\\n]/g, '') + '") center/contain no-repeat';
    return b;
  }
  ['play', 'pause', 'ended', 'seeked'].forEach(function (type) {
    document.addEventListener(type, function (e) {
      var n = e.target, id = n && ids.get(n);
      if (stopped || !id || (n.nodeName !== 'VIDEO' && n.nodeName !== 'AUDIO') || blocked(n)) return;
      add([Date.now(), 1, { at: [[id, 'data-w-state', mediaState(n)]] }]);
    }, true);
  });

  function box(node, id, why) {
    var r = node.getBoundingClientRect ? node.getBoundingClientRect() : { width: 0, height: 0 };
    return { i: id, t: 'div', a: { 'data-w-box': why, style: 'display:inline-block;box-sizing:border-box;width:' + Math.round(r.width) + 'px;height:' + Math.round(r.height) + 'px;background:repeating-linear-gradient(45deg,#8883,#8883 8px,#8881 8px,#8881 16px);border:1px dashed #888' }, c: [] };
  }

  // 화면의 한 부분을 보낼 수 있는 모양으로 바꾼다. 보내지 않을 것은 null.
  function ser(node) {
    var id, type = node.nodeType;
    if (type === 3) {
      var p = node.parentNode, tag = p && p.nodeName;
      if (tag === 'SCRIPT' || tag === 'NOSCRIPT') return null;
      id = nextId++; ids.set(node, id);
      var text = String(node.nodeValue || '').slice(0, 20000);
      return { i: id, x: tag === 'STYLE' ? text : tag === 'TEXTAREA' || hideText(node) ? dots(text) : text };
    }
    if (type !== 1) return null;
    var name = node.nodeName;
    if (NO_TAG[name]) return null;
    id = nextId++; ids.set(node, id);
    if (node.hasAttribute('data-noreplay')) return box(node, id, '녹화하지 않는 영역');
    if (name === 'CANVAS') return canvasNode(node, id) || box(node, id, '캔버스');
    if (name === 'VIDEO' || name === 'AUDIO') return mediaNode(node, id);
    if (BOX_TAG[name]) return box(node, id, name === 'IFRAME' || name === 'FRAME' ? '다른 문서를 넣은 틀' : name.toLowerCase());
    if (name === 'LINK') {
      if (!/\bstylesheet\b/i.test(node.rel || '')) { ids.delete(node); return null; }
      var css = node.sheet && cssOf(node.sheet);
      if (css != null) return { i: id, t: 'style', a: {}, c: [{ i: nextId++, x: css }] };
      var href = abs(node.getAttribute('href') || '');
      return href ? { i: id, t: 'link', a: { rel: 'stylesheet', href: href } } : null;
    }
    var out = { i: id, t: node.localName || name.toLowerCase(), a: {}, c: [] };
    if (node.namespaceURI === 'http://www.w3.org/2000/svg') out.s = 1;
    var isField = name === 'INPUT' || name === 'TEXTAREA' || name === 'SELECT';
    var at = node.attributes;
    for (var k = 0; k < at.length; k++) {
      var av = attrOut(node, at[k].name, at[k].value);
      if (av != null) out.a[at[k].name] = av;
    }
    if (isField) {
      var show = showValue(node);
      if (name === 'INPUT' && /^(checkbox|radio)$/i.test(node.type)) { if (show) out.a._c = node.checked ? 1 : 0; }
      else if (name === 'INPUT' && /^(button|submit|reset|hidden|file|image)$/i.test(node.type)) { /* 값이 없다 */ }
      else if (show) out.a._t = String(node.value || '').slice(0, 500);
      else if (node.value) out.a._v = Math.min(60, String(node.value).length);
      if (name === 'TEXTAREA') return out;
    }
    if (name === 'STYLE' && !node.firstChild && node.sheet) { var made = cssOf(node.sheet); if (made) out.c.push({ i: nextId++, x: made }); return out; }
    for (var c = node.firstChild; c; c = c.nextSibling) { var s = ser(c); if (s) out.c.push(s); }
    return out;
  }
  var forget = function (node) { ids.delete(node); for (var c = node.firstChild; c; c = c.nextSibling) forget(c); };

  // ---------- 보내기 ----------
  function add(ev) {
    if (stopped) return;
    var s = JSON.stringify(ev);
    buf.push(s); bufSize += s.length + 1;
    if (bufSize > 600000) send(false);
  }
  function stop(why) {
    if (stopped) return;
    add([Date.now(), 9, why]);
    send(false);
    stopped = true;
    if (mo) mo.disconnect();
  }
  function send(leaving) {
    if (!buf.length) return;
    var body = '[' + buf.join(',') + ']';
    buf = []; bufSize = 0;
    sent += body.length;
    try { sessionStorage.setItem('__w_rpb', String(sent)); } catch (e) {}
    var url = cfg.url + '&pv=' + encodeURIComponent(cfg.pv()) + '&seq=' + seq++;
    try {
      if (leaving && body.length < 60000 && navigator.sendBeacon && navigator.sendBeacon(url, new Blob([body], { type: 'text/plain' }))) return;
      // 사이트의 fetch 가 아니라 원래 fetch 를 쓴다 (녹화 전송이 "서버 호출"로 세어지지 않게)
      (cfg.fetch || fetch)(url, { method: 'POST', body: body, mode: 'no-cors', keepalive: body.length < 60000, headers: { 'content-type': 'text/plain' } }).catch(function () {});
    } catch (e) {}
  }
  setInterval(function () {
    if (stopped) return;
    if (sent + bufSize > MAX_TOTAL) return stop('size');
    if (Date.now() - started > MAX_MS) return stop('time');
    send(false);
  }, 4000);
  addEventListener('pagehide', function () { send(true); });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') send(true); });

  // ---------- 처음 화면 전체 ----------
  // 화면 이름은 browser.js 와 같은 규칙으로 만든다 (? 뒤는 버리고, 숫자는 :id 로, "#/" 로 나눈 화면도 화면으로 본다)
  var curPath = function () { try { return cfg.path ? String(cfg.path()) : location.pathname; } catch (e) { return location.pathname; } };
  var lastPath = curPath();
  var pathCheck = function () { var p = curPath(); if (p !== lastPath) { lastPath = p; add([Date.now(), 8, p]); } };
  function snapshot() {
    var root = ser(document.documentElement);
    var ev = [Date.now(), 0, { w: innerWidth, h: innerHeight, sx: Math.round(scrollX), sy: Math.round(scrollY), base: location.origin + location.pathname, path: curPath(), dt: !!document.doctype, mask: cfg.mask ? 1 : 0, node: root }];
    if (JSON.stringify(ev).length > MAX_SNAPSHOT) { buf = []; bufSize = 0; add([Date.now(), 9, 'toobig']); send(false); stopped = true; return false; }
    add(ev);
    send(false);
    return true;
  }

  // ---------- 바뀐 부분 ----------
  var mo = null;
  function onMutations(records) {
    if (stopped) return;
    var rm = [], at = [], tx = [], addedParents = [], seenParent = new WeakMap(), fresh = new WeakMap();
    for (var r = 0; r < records.length; r++) {
      var m = records[r], target = m.target;
      if (m.type === 'childList') {
        for (var i = 0; i < m.removedNodes.length; i++) {
          var gone = m.removedNodes[i], gid = ids.get(gone);
          if (gid) rm.push(gid);
          forget(gone);
        }
        if (m.addedNodes.length && ids.has(target) && !seenParent.has(target)) { seenParent.set(target, 1); addedParents.push(target); }
      } else if (m.type === 'attributes') {
        var tid = ids.get(target), an = m.attributeName, low = String(an).toLowerCase();
        if (low === 'type' && target.nodeName === 'INPUT' && target.type === 'password') secrets.add(target); // 나중에 비밀번호 칸이 된 것
        if (!tid || blocked(target) || low.indexOf('on') === 0 || low === 'srcdoc' || low === 'srcset') continue;
        if (low === 'data-noreplay') continue;
        var v = target.getAttribute(an);
        if (v != null) { v = attrOut(target, an, v); if (v == null) continue; } // 가린 영역의 속성 값은 바뀔 때도 보내지 않는다
        at.push([tid, an, v]);
      } else if (m.type === 'characterData') {
        var cid = ids.get(target);
        if (!cid || blocked(target)) continue;
        var pt = target.parentNode && target.parentNode.nodeName;
        var text = String(target.nodeValue || '').slice(0, 20000);
        tx.push([cid, pt === 'STYLE' ? text : pt === 'TEXTAREA' || hideText(target) ? dots(text) : text]);
      }
    }
    // 새로 생긴 것: 부모마다 뒤에서부터 보낸다 (그래야 "어느 것 앞에 끼울지"를 재생기가 항상 안다)
    var adds = [];
    for (var p = 0; p < addedParents.length; p++) {
      var parent = addedParents[p];
      if (!parent.isConnected || !ids.has(parent) || blocked(parent) || BOX_TAG[parent.nodeName] || parent.nodeName === 'TEXTAREA') continue;
      var before = 0;
      for (var c = parent.lastChild; c; c = c.previousSibling) {
        var known = ids.get(c);
        if (known) { before = known; continue; }
        if (fresh.has(c)) continue;
        var s = ser(c);
        if (!s) continue;
        fresh.set(c, 1);
        adds.push({ p: ids.get(parent), b: before, n: s });
        before = s.i;
      }
    }
    if (!rm.length && !adds.length && !at.length && !tx.length) return;
    var ev = { };
    if (rm.length) ev.r = rm;
    if (adds.length) ev.a = adds;
    if (at.length) ev.at = at;
    if (tx.length) ev.tx = tx;
    pathCheck();
    add([Date.now(), 1, ev]);
  }

  // ---------- 마우스 · 스크롤 · 입력 ----------
  var lastMove = 0, lastScroll = 0, scrollTimer = 0;
  var labelOf = function (el) {
    if (cfg.mask || !el || !el.closest) return '';
    var b = el.closest('button, a, [role=button], input[type=submit], input[type=button], label, summary');
    if (!b || near(b, '[data-private], .w-private, [data-noreplay]')) return '';
    return String(b.innerText || b.value || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  };
  // 화면 내용이 바뀌지 않는 이동도 놓치지 않는다 (pushState 로 옮긴 것은 browser.js 가 알려 준다)
  cfg.onRoute = function () { if (!stopped) pathCheck(); };
  ['popstate', 'hashchange'].forEach(function (k) { window.addEventListener(k, function () { setTimeout(function () { if (!stopped) pathCheck(); }, 0); }); });
  document.addEventListener('mousemove', function (e) { var t = Date.now(); if (t - lastMove < 60) return; lastMove = t; add([t, 2, e.clientX, e.clientY]); }, true);
  document.addEventListener('click', function (e) {
    pathCheck();
    add([Date.now(), 3, e.clientX, e.clientY, labelOf(e.target)]);
  }, true);
  document.addEventListener('touchstart', function (e) { var p = e.touches && e.touches[0]; if (p) add([Date.now(), 2, Math.round(p.clientX), Math.round(p.clientY)]); }, { capture: true, passive: true });
  var scrolled = function (target) {
    if (target === document || target === document.documentElement || target === document.body) return add([Date.now(), 4, 0, Math.round(scrollX), Math.round(scrollY)]);
    var id = ids.get(target);
    if (id && !blocked(target)) add([Date.now(), 4, id, Math.round(target.scrollLeft), Math.round(target.scrollTop)]);
  };
  document.addEventListener('scroll', function (e) {
    var t = Date.now(), target = e.target;
    clearTimeout(scrollTimer);
    if (t - lastScroll >= 100) { lastScroll = t; scrolled(target); } else scrollTimer = setTimeout(function () { lastScroll = Date.now(); scrolled(target); }, 110);
  }, true);
  addEventListener('resize', function () { add([Date.now(), 5, innerWidth, innerHeight]); });
  var typed = function (e) {
    var el = e.target, id = el && ids.get(el);
    if (!id || blocked(el)) return;
    var show = showValue(el);
    if (el.nodeName === 'INPUT' && /^(checkbox|radio)$/i.test(el.type)) { if (show) add([Date.now(), 6, id, 'c', el.checked ? 1 : 0]); return; }
    if (show) add([Date.now(), 6, id, 't', String(el.value || '').slice(0, 500)]);
    else add([Date.now(), 6, id, 'n', Math.min(60, String(el.value || '').length)]);
  };
  document.addEventListener('input', typed, true);
  document.addEventListener('change', typed, true);
  addEventListener('error', function (e) { if (e && e.message) add([Date.now(), 7, String(e.message).slice(0, 200)]); });
  addEventListener('unhandledrejection', function (e) { var r = e && e.reason; add([Date.now(), 7, String((r && r.message) || r || '').slice(0, 200)]); });

  // ---------- 시작 ----------
  function start() {
    if (sent > MAX_TOTAL) return;
    if (!snapshot()) return;
    mo = new MutationObserver(onMutations);
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
