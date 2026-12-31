// Watching 브라우저 에이전트: 웹페이지에 한 줄 넣으면, 방문자의 브라우저에서
// 페이지 로딩 시간 · 화면(자바스크립트) 에러 · 서버 호출(AJAX) 속도를 재서 수집 서버로 보낸다.
//
//   <script src="http(s)://<수집 서버>/browser.js" data-app="내-사이트" data-key="<브라우저 키>"></script>
//
// 옵션 (script 태그의 속성)
//   data-app            대시보드에 나올 이름 (필수)
//   data-key            브라우저 키 (필수. 대시보드의 "대상 추가"에 나온다. 공개되어도 되는 키다)
//   data-trace-origins  서버 쪽 요청과 이어 볼 다른 주소 목록 (쉼표로 구분). 같은 주소(same-origin)는 자동이다.
//                       여기 적은 주소로 가는 요청에만 x-watching-rum 헤더를 보탠다. 그 서버가 이 헤더를 CORS 로 허용해야 한다.
//                       (같은 주소로 가는 요청에는 아무것도 보태지 않는다. 서버의 에이전트가 응답에 적어 준 번호를 읽는다)
//   data-release        배포 버전 (예: 1.4.2). 버전별로 나눠 볼 때 쓴다.
//   data-user           로그인한 사용자 아이디. 페이지를 서버에서 만들 때 넣는다. (아래 setUser 와 같다)
//   data-actions="off"  누른 버튼·링크 기록을 끈다.
//   data-replay="on"    화면 다시 보기(세션 리플레이)를 켠다. 기본은 꺼짐. 입력한 값은 보내지 않는다. "mask" 는 화면의 글자도 모두 가린다.
//                       data-replay-sample="20" 으로 방문 100곳 중 몇 곳을 녹화할지 정한다. (자세한 것은 replay.js 머리말)
//                       data-replay-canvas="on" 이면 캔버스(차트 · 그림)에 그려진 모습도 1초마다 그림으로 남긴다. 기본은 꺼짐.
//
// 페이지에서 부를 수 있는 것
//   Watching.setUser('아이디')   로그인한 뒤에 부른다. 이 방문에 사용자 아이디가 붙는다. 부르지 않으면 누구인지 모른다.
//   Watching.clearUser()         로그아웃할 때
//   Watching.event('결제 완료')  방문의 흐름에 남기고 싶은 일
//
// 보내지 않는 것: 주소의 ? 뒤(검색어 등), 입력한 값, 쿠키, 화면 내용. 주소 안의 숫자는 :id 로 바꾼다.
// 주소의 # 뒤는 "#/" 로 시작할 때만(화면을 # 로 나누는 사이트) 화면 이름으로 보낸다.
// 누른 것은 버튼·링크의 글자만 보낸다. 입력 칸은 칸의 이름만 보내고 내용은 보내지 않는다.
(function () {
  'use strict';
  var me = document.currentScript;
  if (!me || window.__watchingRum) return;
  window.__watchingRum = true;
  var app = me.getAttribute('data-app');
  var key = me.getAttribute('data-key') || '';
  if (!app) return;
  var base = new URL(me.src).origin;
  var endpoint = base + '/rum?app=' + encodeURIComponent(app) + '&key=' + encodeURIComponent(key);
  var traceOrigins = (me.getAttribute('data-trace-origins') || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);

  var rid = function () { return Math.random().toString(16).slice(2, 10) + Math.random().toString(16).slice(2, 10); };
  // 방문 한 번(탭 하나)을 구분하는 임의의 번호. 사람을 식별하는 값이 아니다.
  var sid;
  var ss = function (k, v) { try { if (v === undefined) return sessionStorage.getItem(k) || ''; if (v === null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch (e) {} return ''; };
  var isNewSession = !ss('__w_sid');
  sid = ss('__w_sid') || rid(); ss('__w_sid', sid);
  // 같은 브라우저가 다시 왔는지만 구분하는 임의의 번호 (신규 · 재방문). 이것도 사람을 식별하지 않는다.
  var vid = '', returning = false;
  try {
    vid = localStorage.getItem('__w_vid') || '';
    if (isNewSession) { returning = !!vid; ss('__w_ret', returning ? '1' : '0'); } else returning = ss('__w_ret') === '1';
    if (!vid) { vid = rid(); localStorage.setItem('__w_vid', vid); }
  } catch (e) {}
  // 어디서 들어왔는지: 다른 사이트에서 왔으면 그 사이트의 이름(호스트)만. 방문을 시작할 때 한 번 정한다.
  if (isNewSession) {
    var refHost = '';
    try { var ru = document.referrer && new URL(document.referrer); if (ru && ru.origin !== location.origin) refHost = ru.host; } catch (e) {}
    ss('__w_ref', refHost || '-');
  }
  var ref = ss('__w_ref'); if (ref === '-') ref = '';
  var release = (me.getAttribute('data-release') || '').slice(0, 40);
  var user = (me.getAttribute('data-user') || ss('__w_user') || '').slice(0, 80);
  if (user) ss('__w_user', user);
  var tz = ''; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}

  // 주소에서 ? 뒤를 버리고, 숫자·긴 식별자는 :id 로 바꾼다 (같은 화면끼리 묶이고, 개인 정보가 덜 실린다)
  var shape = function (path) {
    return String(path).split(/[?#]/)[0].replace(/\/(\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{16,})(?=\/|$)/gi, '/:id').slice(0, 200) || '/';
  };
  // # 뒤로 화면을 나누는 사이트 (/admin#/search): "#/" 로 시작하면 그것도 화면 이름에 넣는다. ? 뒤는 여기서도 버린다.
  // 글 안의 위치(#top)나 로그인 값(#access_token=…)은 화면이 아니므로 넣지 않는다.
  var hashPath = function () {
    var h = location.hash.replace(/^#!?/, '').split(/[?#;]/)[0];
    return h.charAt(0) === '/' && h !== '/' && !/[=&]/.test(h) ? '#' + shape(h) : '';
  };
  var pagePath = function () { return (shape(location.pathname) + hashPath()).slice(0, 200); };

  // ---------- 보내기: 5초마다, 그리고 화면을 떠날 때 ----------
  var queue = [];
  var push = function (ev) {
    ev.t = ev.t || Date.now();
    ev.page = ev.page || pagePath();
    if (queue.length < 200) queue.push(ev);
  };
  // 에러가 났을 때 "직전에 무엇을 했는지" 보여 주려고, 최근에 한 일 10개를 기억해 둔다
  var crumbs = [];
  var crumb = function (k, n) { crumbs.push({ t: Date.now(), k: k, n: String(n).slice(0, 120) }); if (crumbs.length > 10) crumbs.shift(); };
  crumb('page', pagePath());
  var lastSent = Date.now();
  var nativeFetch = window.fetch;
  var post = function (body, keep) { return nativeFetch(endpoint, { method: 'POST', body: body, mode: 'no-cors', keepalive: keep, headers: { 'content-type': 'text/plain' } }); };
  function flush() {
    if (!queue.length) return;
    queue.forEach(timing);
    var all = queue, conn = navigator.connection || {};
    var head = { sid: sid, vid: vid, ret: returning, user: user, ref: ref, rel: release, tz: tz, net: conn.effectiveType || '', ua: navigator.userAgent, w: screen.width, h: screen.height, vw: window.innerWidth, vh: window.innerHeight, lang: navigator.language, events: [] };
    queue = [];
    lastSent = Date.now();
    var part = [], size = 0;
    var go = function () {
      if (!part.length) return;
      head.events = part; part = []; size = 0;
      var body = JSON.stringify(head);
      try {
        // text/plain 으로 보내면 브라우저가 사전 확인(preflight) 없이 바로 보낸다
        if (navigator.sendBeacon && navigator.sendBeacon(endpoint, new Blob([body], { type: 'text/plain' }))) return;
        if (nativeFetch) post(body, true).catch(function () { return post(body, false); }).catch(function () {});
      } catch (e) {}
    };
    // 브라우저가 "화면을 떠나도 끝까지" 보내 주는 크기는 64KB 까지다: 넘지 않게 나눠 보낸다 (에러 스택이 쏟아질 때 통째로 사라지지 않게)
    all.forEach(function (ev) {
      var n = new Blob([JSON.stringify(ev)]).size;
      if (size + n > 50000) go();
      part.push(ev); size += n;
    });
    go();
  }
  setInterval(flush, 5000);
  // 화면을 보고 있는 동안 30초마다 "아직 있음" 신호: 머문 시간과 지금 접속자 수가 맞게 나온다 (최대 2시간)
  var pings = 0;
  setInterval(function () {
    if (document.visibilityState === 'visible' && Date.now() - lastSent >= 25000 && pings++ < 240) { push({ type: 'ping' }); flush(); }
  }, 30000);

  // ---------- 페이지 로딩 ----------
  var pv = rid(); // 지금 보고 있는 화면 한 번의 번호
  var vitals = { lcp: 0, cls: 0, inp: 0, fcp: 0, lt: 0, ltMs: 0 };
  var sentVitals = '';
  var observe = function (type, fn, opt) {
    try {
      var o = new PerformanceObserver(function (list) { list.getEntries().forEach(fn); });
      o.observe(Object.assign({ type: type, buffered: true }, opt || {}));
    } catch (e) {}
  };
  observe('paint', function (e) { if (e.name === 'first-contentful-paint') vitals.fcp = Math.round(e.startTime); });
  observe('largest-contentful-paint', function (e) { vitals.lcp = Math.round(e.startTime); });
  observe('layout-shift', function (e) { if (!e.hadRecentInput) vitals.cls = Math.round((vitals.cls + e.value) * 1000) / 1000; });
  // 화면이 굳은 구간 (50ms 넘게 다른 일을 못 한 작업)
  observe('longtask', function (e) { vitals.lt++; vitals.ltMs += Math.round(e.duration); });
  observe('event', function (e) { if (e.interactionId && e.duration > vitals.inp) vitals.inp = Math.round(e.duration); }, { durationThreshold: 40 });

  var pageSent = false;
  function sendPage() {
    if (pageSent) return;
    pageSent = true;
    var n = (performance.getEntriesByType && performance.getEntriesByType('navigation')[0]) || null;
    // 시각은 페이지를 열기 시작한 때로 적는다 (보내는 것은 다 뜬 뒤라, 그대로 두면 그 사이의 서버 호출보다 뒤에 놓인다)
    var ev = { type: 'page', pv: pv, soft: false, t: Math.round(performance.timeOrigin || Date.now()) };
    if (n) {
      ev.ttfb = Math.round(n.responseStart);
      ev.dcl = Math.round(n.domContentLoadedEventEnd);
      ev.load = Math.round(n.loadEventEnd || n.domComplete || 0);
      ev.dns = Math.round(n.domainLookupEnd - n.domainLookupStart);
      ev.conn = Math.round(n.connectEnd - n.connectStart);
      ev.size = n.transferSize || 0;
      ev.nav = n.type; // navigate · reload · back_forward
      // 로딩 시간이 어디에 쓰였나: 접속 준비 → 서버 응답 대기 → 내려받기 → 화면 구성 → 나머지 파일
      var end = ev.load || n.domComplete || 0;
      var r = function (v) { return Math.max(0, Math.round(v)); };
      ev.ph = [r(n.requestStart), r(n.responseStart - n.requestStart), r(n.responseEnd - n.responseStart), r(n.domContentLoadedEventEnd - n.responseEnd), r(end - n.domContentLoadedEventEnd)];
    }
    // 이 화면이 불러온 파일 중 오래 걸린 것 8개 (그림 · 스크립트 · 스타일)
    try {
      var list = performance.getEntriesByType('resource').filter(function (x) { return x.name.indexOf(base) !== 0 && x.initiatorType !== 'fetch' && x.initiatorType !== 'xmlhttprequest' && x.initiatorType !== 'beacon'; });
      ev.resN = list.length;
      ev.resKb = Math.round(list.reduce(function (a, x) { return a + (x.transferSize || 0); }, 0) / 1024);
      ev.res = list.sort(function (a, b) { return b.duration - a.duration; }).slice(0, 8).map(function (x) {
        var u = new URL(x.name, location.href);
        return { n: (u.origin === location.origin ? '' : u.host) + shape(u.pathname), k: x.initiatorType || '', ms: Math.round(x.duration), kb: Math.round((x.transferSize || 0) / 1024) };
      });
    } catch (e) {}
    ev.lt = vitals.lt; ev.ltMs = vitals.ltMs;
    ev.fcp = vitals.fcp; ev.lcp = vitals.lcp; ev.cls = vitals.cls;
    push(ev);
  }
  // 화면을 떠날 때: 그동안 바뀐 LCP · 화면 밀림(CLS) · 반응 지연(INP)을 마저 보낸다
  function sendVitals() {
    var sig = [vitals.lcp, vitals.cls, vitals.inp, vitals.lt].join('/');
    if (!pageSent || sig === sentVitals) return;
    sentVitals = sig;
    push({ type: 'vitals', pv: pv, lcp: vitals.lcp, cls: vitals.cls, inp: vitals.inp, lt: vitals.lt, ltMs: vitals.ltMs });
  }
  if (document.readyState === 'complete') setTimeout(sendPage, 1500);
  else window.addEventListener('load', function () { setTimeout(sendPage, 1500); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'hidden') return;
    sendPage(); sendVitals(); flush();
  });
  // 화면을 떠나면서 끊긴 호출은 실패가 아니다: 떠나는 중인지 적어 둔다 (떠나기를 취소하면 다시 센다)
  var leaving = 0;
  window.addEventListener('beforeunload', function () { leaving = Date.now(); });
  window.addEventListener('pageshow', function () { leaving = 0; });
  window.addEventListener('pagehide', function () { leaving = Date.now(); });
  window.addEventListener('pagehide', function () { sendPage(); sendVitals(); flush(); });

  // 주소만 바뀌는 화면 전환 (SPA): 새 화면으로 센다. 로딩 시간은 없다.
  var lastPath = pagePath();
  function routeChanged() {
    var p = pagePath();
    if (p === lastPath) return;
    sendVitals();
    lastPath = p;
    pv = rid();
    crumb('page', p);
    try { if (window.__watchingReplay && window.__watchingReplay.onRoute) window.__watchingReplay.onRoute(); } catch (e) {} // 화면 다시 보기에도 같은 순간에 남긴다
    vitals.lcp = 0; vitals.cls = 0; vitals.inp = 0; vitals.lt = 0; vitals.ltMs = 0; sentVitals = ''; // 새 화면의 값만 남긴다 (LCP 는 새로 연 화면에서만 잰다)
    push({ type: 'page', pv: pv, soft: true, page: p, lcp: 0, cls: 0 });
  }
  ['pushState', 'replaceState'].forEach(function (k) {
    var orig = history[k];
    history[k] = function () { var r = orig.apply(this, arguments); setTimeout(routeChanged, 0); return r; };
  });
  ['popstate', 'hashchange'].forEach(function (k) { window.addEventListener(k, function () { setTimeout(routeChanged, 0); }); });

  // ---------- 화면 에러 ----------
  var errCount = 0;
  var lastErr = '';
  function sendError(kind, msg, stack, src, line, col) {
    msg = String(msg || '알 수 없는 에러').slice(0, 300);
    if (errCount >= 30 || msg + line === lastErr) return; // 같은 에러가 연달아 나면 한 번만
    lastErr = msg + line;
    errCount++;
    var now = Date.now();
    push({ type: 'error', kind: kind, msg: msg, stack: String(stack || '').slice(0, 2000), src: src ? shape(String(src).replace(location.origin, '')) : '', line: line || 0, col: col || 0,
      crumbs: crumbs.map(function (c) { return { ago: now - c.t, k: c.k, n: c.n }; }) });
    crumb('error', msg);
  }
  window.addEventListener('error', function (e) {
    var el = e.target;
    // 이미지·스크립트·스타일 파일을 불러오지 못한 경우
    if (el && el !== window && (el.src || el.href)) {
      var u = String(el.src || el.href);
      if (u.indexOf(base) === 0) return;
      return sendError('resource', (el.tagName || '').toLowerCase() + ' 파일을 불러오지 못함: ' + shape(u.replace(location.origin, '')), '', u);
    }
    sendError('js', e.message, e.error && e.error.stack, e.filename, e.lineno, e.colno);
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    sendError('promise', (r && r.message) || r, r && r.stack);
  });

  // ---------- 서버 호출 (fetch · XMLHttpRequest) ----------
  function target(url) {
    try {
      var u = new URL(url, location.href);
      if (u.origin === base && (u.pathname === '/rum' || u.pathname === '/browser.js')) return null; // 자기 자신
      return { href: u.href.split('#')[0], name: (u.origin === location.origin ? '' : u.host) + shape(u.pathname), trace: u.origin !== location.origin && traceOrigins.indexOf(u.origin) >= 0, same: u.origin === location.origin };
    } catch (e) { return null; }
  }
  function sendAjax(method, tg, status, t0, trace, failed) {
    var href = tg.href;
    if (failed && leaving && Date.now() - leaving < 5000) return;
    var nm = String(method || 'GET').toUpperCase() + ' ' + tg.name;
    var okay = !failed && status > 0 && status < 400;
    crumb(okay ? 'ajax' : 'ajaxFail', nm + ' → ' + (status || '응답 없음'));
    var ev = { type: 'ajax', name: nm, status: status, ms: Math.round(performance.now() - t0), ok: okay, trace: trace || '' };
    push(ev);
    if (href) waiting.push([ev, href, t0]);
    if (waiting.length > 200) waiting.shift();
  }
  // 호출 한 번이 어디에 시간을 썼는지(연결 · 서버 · 받기)와 받은 크기: 브라우저가 재어 둔 것을 보낼 때 꺼내 붙인다.
  // 다른 주소의 서버가 Timing-Allow-Origin 으로 허락하지 않으면 브라우저가 0 으로만 알려 주므로 붙이지 않는다
  var waiting = [];
  function timing(ev) {
    if (ev.type !== 'ajax') return;
    for (var i = 0; i < waiting.length; i++) {
      if (waiting[i][0] !== ev) continue;
      var w = waiting.splice(i, 1)[0];
      try {
        var list = performance.getEntriesByName(w[1], 'resource'), best = null;
        for (var k = 0; k < list.length; k++) if (list[k].startTime >= w[2] - 2 && (!best || list[k].startTime < best.startTime)) best = list[k];
        if (!best || !best.responseStart) return;
        var r = Math.round;
        ev.ph = [r(best.requestStart - best.startTime), r(best.responseStart - best.requestStart), r(best.responseEnd - best.responseStart)];
        ev.size = best.encodedBodySize || 0; ev.raw = best.decodedBodySize || 0; ev.cached = best.transferSize === 0 && best.decodedBodySize > 0;
      } catch (e) {}
      return;
    }
  }
  // 서버의 에이전트가 응답에 적어 준 요청 번호 (Server-Timing: watching;desc="…")
  function linkOf(v) { var m = /(?:^|,)\s*watching;desc="?([0-9a-f]{8,32})/.exec(v || ''); return m ? m[1] : ''; }
  if (nativeFetch) {
    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
      var tg = target(url);
      if (!tg) return nativeFetch.apply(this, arguments);
      var method = (init && init.method) || (input && input.method) || 'GET';
      var trace = '';
      var args = arguments;
      if (tg.trace) {
        // 서버 쪽 요청 기록과 이어 보기 위한 번호를 함께 보낸다
        trace = rid();
        try {
          var h = new Headers((init && init.headers) || (typeof input !== 'string' && input && input.headers) || undefined);
          h.set('x-watching-rum', trace);
          // 설정 자리에 Request 같은 객체가 올 수도 있다: fetch 가 읽는 이름을 하나씩 옮긴다 (그냥 베끼면 메서드와 본문이 사라진다)
          var o = Object.assign({}, init);
          if (init) ['method', 'body', 'mode', 'credentials', 'cache', 'redirect', 'referrer', 'referrerPolicy', 'integrity', 'keepalive', 'signal', 'duplex', 'priority'].forEach(function (k) { if (!(k in o) && init[k] !== undefined) o[k] = init[k]; });
          o.headers = h;
          args = [input, o];
        } catch (e) { trace = ''; }
      }
      var t0 = performance.now();
      return nativeFetch.apply(this, args).then(
        function (res) { var id = trace; if (tg.same) try { id = linkOf(res.headers.get('server-timing')); } catch (e) {} sendAjax(method, tg, res.status, t0, id, false); return res; },
        function (err) { if (!(err && err.name === 'AbortError')) sendAjax(method, tg, 0, t0, trace, true); throw err; } // 앱이 스스로 취소한 것도 실패가 아니다
      );
    };
  }
  // ---------- 누른 것 (버튼 · 링크) · 사용자 · 직접 남기는 일 ----------
  var actionCount = 0;
  // 같은 곳을 1초 안에 세 번 넘게 누름: 눌러도 아무 일이 없어 답답해한 자리다
  var taps = [], ragedAt = 0;
  function rage(e, label) {
    var now = Date.now();
    taps = taps.filter(function (t) { return now - t[0] < 1000 && t[3] === label && Math.abs(t[1] - e.clientX) < 30 && Math.abs(t[2] - e.clientY) < 30; });
    taps.push([now, e.clientX, e.clientY, label]);
    if (taps.length < 3 || now - ragedAt < 3000) return;
    ragedAt = now; taps = [];
    action('rage', label || '(누를 수 없는 곳)');
  }
  function action(kind, name) {
    name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!name || actionCount++ >= 300) return;
    crumb(kind, name);
    push({ type: 'action', kind: kind, name: name });
  }
  if (me.getAttribute('data-actions') !== 'off') {
    document.addEventListener('click', function (e) {
      var el = e.target && e.target.closest ? e.target.closest('button, a, [role="button"], input, select, textarea, summary, label') : null;
      // 칸을 채우거나 글을 고르느라 여러 번 누르는 것은 답답해서가 아니다
      if (!el) { var bt = e.target && e.target.closest && e.target.closest('p, article, pre, table, canvas, video, svg'); if (!bt) rage(e, ''); return; }
      var tag = el.tagName.toLowerCase();
      var label;
      // 입력 칸은 내용을 읽지 않는다: 칸의 이름만
      if (tag === 'input' || tag === 'select' || tag === 'textarea') {
        var ty = (el.getAttribute('type') || tag).toLowerCase();
        if (ty === 'submit' || ty === 'button') label = el.value || el.name || el.id;
        else label = '[' + (ty === 'password' ? '비밀번호' : '입력') + ' 칸] ' + (el.getAttribute('aria-label') || el.name || el.id || ty);
      } else {
        label = el.getAttribute('aria-label') || el.getAttribute('data-watch-name') || (el.innerText || el.textContent || '').trim() || el.title || el.id || tag;
      }
      action('click', label);
      // 수량 올리기(+)처럼 여러 번 누르라고 만든 단추는 뺀다
      if (!/^(input|select|textarea|label)$/.test(tag) && !/^[+\-−＋<>‹›«»◀▶▲▼]$|더하기|빼기|늘리|줄이|이전|다음|next|prev|plus|minus/i.test(String(label || '').trim())) rage(e, label);
    }, true);
  }
  // ---------- 화면 다시 보기 (옵션): 켜져 있을 때만 녹화 스크립트를 따로 받아 온다 ----------
  var replayMode = me.getAttribute('data-replay');
  if (replayMode === 'on' || replayMode === 'mask') {
    var chosen = ss('__w_rp');
    if (!chosen) { var rate = Number(me.getAttribute('data-replay-sample')); chosen = Math.random() * 100 < (rate >= 0 && me.hasAttribute('data-replay-sample') ? rate : 100) ? '1' : '0'; ss('__w_rp', chosen); }
    if (chosen === '1') {
      window.__watchingReplay = { url: base + '/rum/replay?app=' + encodeURIComponent(app) + '&key=' + encodeURIComponent(key) + '&sid=' + sid, mask: replayMode === 'mask', canvas: me.getAttribute('data-replay-canvas') === 'on', path: pagePath, pv: function () { return pv; }, fetch: nativeFetch };
      var rs = document.createElement('script');
      rs.src = base + '/replay.js'; rs.async = true;
      (document.head || document.documentElement).appendChild(rs);
    }
  }

  window.Watching = {
    setUser: function (id) { user = String(id == null ? '' : id).slice(0, 80); ss('__w_user', user || null); push({ type: 'ping' }); },
    clearUser: function () { user = ''; ss('__w_user', null); },
    event: function (name) { action('custom', name); },
  };

  var XHR = window.XMLHttpRequest;
  if (XHR) {
    var open = XHR.prototype.open;
    var send = XHR.prototype.send;
    XHR.prototype.open = function (method, url) {
      this.__w = { method: method, tg: target(url) };
      return open.apply(this, arguments);
    };
    XHR.prototype.send = function () {
      var w = this.__w;
      if (w && w.tg) {
        var xhr = this;
        var t0 = performance.now();
        var trace = '';
        if (w.tg.trace) { trace = rid(); try { xhr.setRequestHeader('x-watching-rum', trace); } catch (e) { trace = ''; } }
        // 같은 XHR 을 여러 번 쓰는 페이지가 있다: 한 번 끝나면 듣기를 그만둔다 (안 그러면 다음 호출이 두 번, 세 번으로 세어진다)
        var dropped = false, onAbort = function () { dropped = true; };
        xhr.addEventListener('abort', onAbort);
        xhr.addEventListener('loadend', function done() {
          xhr.removeEventListener('loadend', done); xhr.removeEventListener('abort', onAbort);
          if (dropped) return;
          var id = trace;
          if (w.tg.same) try { if (/(^|\n)server-timing:/i.test(xhr.getAllResponseHeaders() || '')) id = linkOf(xhr.getResponseHeader('server-timing')); } catch (e) {}
          sendAjax(w.method, w.tg, xhr.status, t0, id, xhr.status === 0);
        });
      }
      return send.apply(this, arguments);
    };
  }
})();
