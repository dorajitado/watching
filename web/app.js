// 대시보드: 수집 서버의 SSE 스트림을 받아 실시간으로 그린다. 외부 라이브러리 없음.
// 구조: 왼쪽에 대상 목록(서버·애플리케이션·게임), 대상을 고르면 그 종류의 전용 메뉴가 나온다.
const C = {
  surface: '#191919', ink: '#efefef', ink2: '#9c9c9c', grid: '#303030', axis: '#474747',
  blue: '#338ced', orange: '#e76624', good: '#0aac23', warn: '#fbb315', serious: '#f18a59', crit: '#dc3c3d',
};
// 히트맵용 단일 색상 단계 (어두운 배경: 적을수록 어둡고 많을수록 밝게)
const SEQ = ['#0e3d7e', '#0f4a96', '#1757ac', '#1b64be', '#2370cd', '#257de0', '#338ced', '#519ced', '#6aabf1', '#84b9f3', '#9dc8f7', '#b6d5f8', '#cce3fd'];
const WINDOW = 5 * 60 * 1000;
const APDEX_T = 500;
const SPIKE_MS = 50;

// 기간: 0 = 실시간(최근 5분), 그 밖에는 지금부터 거슬러 올라간 길이(ms). 과거 데이터는 수집 서버의 저장소에서 받아 온다.
// FIXED 가 있으면 "지금부터 거슬러"가 아니라 정해진 시작~끝 구간을 본다 (그때 RANGE 는 그 구간의 길이)
let RANGE = 0;
let FIXED = null;
let H = { key: '', from: 0, to: 0, rows: [] }; // 기간 그래프용 지표
const HIST = {
  cTps: (r) => r.tps, cResp: (r) => r.avg,
  cCpu: (r) => r.cpu, cMem: (r) => r.mem, cGpu: (r) => r.gpu, cGpuMem: (r) => r.gpuMem,
  cUrl: (r) => r.ms,
  cRx: (r) => r.rx / 1024, cRx2: (r) => r.rx / 1024, cTx: (r) => r.tx / 1024, cTx2: (r) => r.tx / 1024,
};
const rangeQuery = () => { if (FIXED) return `from=${FIXED.from}&to=${FIXED.to}`; const to = Date.now(); return `from=${to - (RANGE || 600000)}&to=${to}`; };
const fmtStamp = (t) => { const d = new Date(t); return RANGE >= 86400000 || FIXED ? `${d.getMonth() + 1}/${d.getDate()} ${fmtTime(t).slice(0, 5)}` : fmtTime(t); };

const KIND = { server: '서버', app: '애플리케이션', web: '브라우저', game: '게임', url: 'URL' };
// 대상 종류별 전용 메뉴
const MENUS = {
  app: [['dash', '한눈에 보기'], ['tx', '요청 찾기'], ['stats', '통계'], ['err', '에러'], ['map', '호출 관계도']],
  server: [['dash', '한눈에 보기'], ['proc', '프로세스'], ['watch', '감시'], ['disk', '디스크 · 네트워크']],
  game: [['dash', '한눈에 보기'], ['spike', '끊김 분석'], ['span', '구간 기록'], ['log', '에러 로그']],
  url: [['dash', '한눈에 보기']],
  web: [['dash', '한눈에 보기'], ['visits', '방문'], ['paths', '이동 경로'], ['pages', '페이지'], ['ajax', '서버 호출'], ['errors', '화면 에러'], ['releases', '배포 버전'], ['settings', '설정']],
};
// 메뉴마다 "여기서 무엇을 보는가" 한 줄
const MENU_HINT = {
  app: {
    dash: '지금 상태 → 추이 → 원인 순서로 읽습니다. 위쪽 숫자가 정상이면 아래는 보지 않아도 됩니다.',
    tx: '요청 찾기 (트랜잭션 검색) — 느리거나 실패한 요청을 조건으로 찾아, 한 건씩 어느 단계에서 시간이 걸렸는지 봅니다.',
    stats: '통계 — 기능별·SQL별로 얼마나 자주, 얼마나 오래 걸렸는지 순위로 봅니다. 맨 윗줄이 가장 먼저 손볼 곳입니다.',
    err: '에러 — 어떤 종류의 에러가 몇 번 났는지, 그리고 실패한 요청 목록입니다.',
    map: '호출 관계도 (서버맵) — 이 애플리케이션이 호출하는 DB와 외부 서비스, 그 사이의 속도입니다.',
  },
  server: {
    dash: '지금 상태 → 추이 → 자세한 정보 순서로 읽습니다. 위쪽 숫자가 정상이면 아래는 보지 않아도 됩니다.',
    proc: '프로세스 — 이 서버에서 CPU와 메모리를 많이 쓰는 프로그램 순위입니다.',
    watch: '감시 — 꼭 떠 있어야 하는 프로그램과 포트를 올려 두면, 꺼지거나 닫혔을 때 알려 줍니다.',
    disk: '디스크 · 네트워크 — 저장 공간이 얼마나 남았는지, 데이터가 얼마나 오가는지입니다.',
  },
  game: {
    dash: '화면이 얼마나 부드럽게 그려지는지(FPS)와 메모리 사용량입니다.',
    spike: '끊김 분석 — 화면이 끊긴 순간이 맵의 어느 위치였는지 봅니다.',
    span: '구간 기록 — 씬 로딩과 전투 한 판이 얼마나 걸렸는지입니다.',
    log: '에러 로그 — 게임에서 난 예외와 주요 사건입니다.',
  },
  url: { dash: '수집 서버가 이 주소를 주기적으로 열어 보고, 응답했는지와 걸린 시간을 기록합니다.' },
  web: {
    dash: '방문자의 브라우저에서 직접 잰 값입니다. 서버는 빨라도 화면이 느릴 수 있어, 사용자가 실제로 겪는 속도와 에러를 여기서 봅니다.',
    paths: '이동 경로 — 방문자가 정해 둔 단계를 어디까지 따라갔고 어디서 빠져나갔는지, 어느 화면에서 방문이 끝나는지 봅니다.',
    releases: '배포 버전 — 배포할 때마다 에러와 속도가 어떻게 달라졌는지 앞 버전과 비교합니다.',
    settings: '설정 — 데이터를 받을 사이트 주소, 소스맵(압축된 코드의 에러를 원래 줄로), 화면 다시 보기를 관리합니다.',
    visits: '방문 — 한 사람이 사이트에 들어와서 나갈 때까지입니다. 줄을 누르면 그 사람이 본 화면, 누른 것, 서버 호출, 겪은 에러가 시간순으로 나옵니다.',
    pages: '페이지 — 어느 화면을 많이 보는지, 그 화면이 뜨는 데 얼마나 걸리는지입니다.',
    ajax: '서버 호출 (AJAX) — 화면이 서버를 부른 기록입니다. 줄을 펼치면 낱개 기록이 나오고, 서버 쪽에서 그 요청이 어떻게 처리됐는지로 넘어갈 수 있습니다.',
    errors: '화면 에러 — 방문자의 브라우저에서 난 스크립트 에러와, 불러오지 못한 파일입니다. 서버 로그에는 남지 않는 에러입니다.',
  },
};

// ---------- 데이터 ----------
const D = { targets: new Map(), servers: {}, apps: {}, games: {}, urls: {}, webs: {}, events: [] };
const newWeb = () => ({ stats: [] });
const STORE = { server: 'servers', app: 'apps', game: 'games', url: 'urls', web: 'webs' };
const newUrl = () => ({ url: '', checks: [] });
// 알림 기준 (알림 설정 화면에서 정한 값). 화면의 정상·주의·문제 판정에도 같은 기준을 쓴다.
let RULES = null;
let WATCHES = []; // 프로세스·포트 감시 [{id, server, kind, value}]
const loadRules = () => fetch('/api/settings').then((r) => r.json()).then((d) => { RULES = d.rules; WATCHES = d.watches || []; }).catch(() => {});
loadRules();
setInterval(loadRules, 30000);
const RULE_DEF = { server: { cpu: 85, mem: 92, disk: 95 }, app: { errRate: 8, slow: 1500, active: 40 }, game: { fps: 30 }, web: { jsErr: 5, load: 4000, ajaxFail: 20 } };
// 기준값. 꺼 둔 항목은 "기준 없음"(Infinity, FPS는 0)으로 본다.
// 어느 대상의 기준인지: 따로 주지 않으면 지금 보고 있는 대상 (상태 판정 중에는 판정하는 대상)
let RULE_CTX = null;
const ruleObj = (g, k, name) => {
  const n = name || RULE_CTX || (typeof cur !== 'undefined' && cur.kind === g ? cur.name : null);
  const o = RULES && RULES.overrides && n && RULES.overrides[`${g}:${n}`];
  return (o && o[k]) || (RULES && RULES[g] && RULES[g][k]) || null;
};
const rule = (g, k, name) => { const r = ruleObj(g, k, name); return r ? (r.on ? r.value : (k === 'fps' ? 0 : Infinity)) : RULE_DEF[g][k]; };
const ruleOn = (g, k, name) => { const r = ruleObj(g, k, name); return !!(r && r.on); };
const ruleFor = (g, k, name) => { const r = ruleObj(g, k, name); return (r && r.for) || 0; };
const ruleText = (g, k, unit) => { const v = rule(g, k); return Number.isFinite(v) && v > 0 ? `알림 기준 ${v}${unit}` : '알림 꺼짐'; };
const newServer = () => ({ samples: [], procs: { list: [] } });
const newApp = () => ({ tx: [], stats: [], active: { list: [] }, topology: [] });
const newGame = () => ({ series: [], frames: [], spikes: [], logs: [], spans: [], notes: [] });
const EMPTY = { server: newServer(), app: newApp(), game: newGame(), url: newUrl(), web: newWeb() };
const MAKE = { server: () => newServer(), app: () => newApp(), game: () => newGame(), url: () => newUrl(), web: () => newWeb() };
const bucket = (kind, name) => (D[STORE[kind]][name] = D[STORE[kind]][name] || MAKE[kind]());

// 지금 보고 있는 것: {kind, name, page}. kind 는 server·app·game 또는 events·add·none
let cur = { kind: 'none', name: '', page: '' };
const curData = (kind) => (cur.kind === kind && D[STORE[kind]][cur.name]) || EMPTY[kind];
const U = () => curData('url');
const A = () => curData('app');
const SV = () => curData('server');
const G = () => curData('game');
const pageId = () => (MENUS[cur.kind] ? `${cur.kind}-${cur.page}` : cur.kind);
const showing = (id) => pageId() === id;

// ---------- 로그인 ----------
// 로그인이 풀렸으면(401) 어느 요청에서든 로그인 화면으로 보낸다
let ME = null;
const toLogin = () => { location.href = '/login.html' + location.hash; };
{
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (...a) => {
    const r = await nativeFetch(...a);
    if (r.status === 401 && !String(a[0]).startsWith('/api/auth/')) toLogin();
    return r;
  };
}
const isAdmin = () => !!ME && ME.role === 'admin';

// ---------- 공통 도구 ----------
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`);
const pad2 = (n) => String(n).padStart(2, '0');
const fmtTime = (t) => {
  const d = new Date(t);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};
const fmtBytes = (b) => {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(b >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
};
function niceCeil(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}
const LV = { ok: ['✓', '정상'], warning: ['!', '주의'], critical: ['✕', '문제'], off: ['✕', '연결 안 됨'], idle: ['–', '쉬는 중'] };
const kpiTiles = (tiles) =>
  tiles
    .map(([t, v, u, s, lv]) => `<div class="panel kpi${lv && lv !== 'ok' ? ' lv-' + lv : ''}"><h2>${esc(t)}${lv ? `<span class="st ${lv}">${LV[lv][0]} ${LV[lv][1]}</span>` : ''}</h2><div class="v${String(v).length > 8 ? ' long' : ''}">${esc(v)}<small>${esc(u)}</small></div><div class="s" title="${esc(s)}">${esc(s)}</div></div>`)
    .join('');
const over = (v, limit, lv = 'warning') => (v >= limit ? lv : 'ok');
const alive = (t) => !!t && (t.kind === 'web' ? true : t.kind === 'url' ? ((D.urls[t.name] || EMPTY.url).checks.at(-1) || {}).ok === true : Date.now() - t.last < 15000);

// ---------- 툴팁 ----------
const tip = $('tip');
function showTip(e, html) {
  tip.innerHTML = html;
  tip.style.display = 'block';
  const r = tip.getBoundingClientRect();
  let x = e.clientX + 14;
  let y = e.clientY + 14;
  if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 14;
  if (y + r.height > innerHeight - 8) y = e.clientY - r.height - 14;
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
}
const hideTip = () => (tip.style.display = 'none');

// ---------- 캔버스 공통 ----------
function fit(cv) {
  const r = cv.getBoundingClientRect();
  const d = window.devicePixelRatio || 1;
  const w = Math.round(r.width * d);
  const h = Math.round(r.height * d);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const g = cv.getContext('2d');
  g.setTransform(d, 0, 0, d, 0, 0);
  g.clearRect(0, 0, r.width, r.height);
  g.font = '11px system-ui, "Segoe UI", sans-serif';
  return { g, w: r.width, h: r.height };
}

function drawFrame(g, box, now, yMax, yFmt, win = WINDOW) {
  const { L, T, R, B, w, h } = box;
  g.lineWidth = 1;
  g.textBaseline = 'middle';
  g.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const y = Math.round(T + ((h - T - B) * i) / 4) + 0.5;
    g.strokeStyle = i === 4 ? C.axis : C.grid;
    g.beginPath(); g.moveTo(L, y); g.lineTo(w - R, y); g.stroke();
    if (i % 2 === 0) { g.fillStyle = C.ink2; g.fillText(yFmt(yMax * (1 - i / 4)), L - 6, y); }
  }
  // 시간 눈금: 기간 길이에 맞는 간격으로, 현지 시각의 정각에 맞춘다
  g.textAlign = 'center';
  g.textBaseline = 'top';
  g.fillStyle = C.ink2;
  const M = 60000;
  const step = [M, 5 * M, 10 * M, 30 * M, 60 * M, 180 * M, 360 * M, 720 * M, 1440 * M].find((s) => win / s <= 8) || 1440 * M;
  const off = new Date().getTimezoneOffset() * M;
  const start = now - win;
  for (let t = Math.ceil((start - off) / step) * step + off; t <= now; t += step) {
    const x = L + ((t - start) / win) * (w - L - R);
    if (x < L + 16 || x > w - R - 16) continue;
    const d = new Date(t);
    g.fillText(step >= 1440 * M ? `${d.getMonth() + 1}/${d.getDate()}` : fmtTime(t).slice(0, 5), x, h - B + 5);
  }
}

// ---------- 선 차트 ----------
const charts = [];
function lineChart(id, getData, opt) {
  const cv = $(id);
  let hoverX = null;
  let hoverEvt = null;
  function draw() {
    const { g, w, h } = fit(cv);
    if (!w) return; // 보이지 않는 화면
    const hist = RANGE && HIST[id] && H.key === `${cur.kind}:${cur.name}`;
    const win = hist ? H.to - H.from : WINDOW;
    const now = hist ? H.to : Date.now();
    const box = { L: 40, T: 8, R: 10, B: 20, w, h };
    const data = hist ? H.rows.map((r) => ({ t: r.t, v: HIST[id](r) })).filter((d) => d.v != null) : getData().filter((d) => d.t >= now - WINDOW);
    const yMax = opt.max || niceCeil(Math.max(opt.min || 1, ...data.map((d) => d.v)));
    const X = (t) => box.L + ((t - (now - win)) / win) * (w - box.L - box.R);
    const Y = (v) => box.T + (1 - Math.min(v, yMax) / yMax) * (h - box.T - box.B);
    drawFrame(g, box, now, yMax, opt.fmt, win);
    const lim = opt.limit ? opt.limit() : 0;
    if (lim > 0 && lim <= yMax) {
      g.save();
      g.setLineDash([4, 4]); g.strokeStyle = C.warn; g.lineWidth = 1;
      g.beginPath(); g.moveTo(box.L, Math.round(Y(lim)) + 0.5); g.lineTo(w - box.R, Math.round(Y(lim)) + 0.5); g.stroke();
      g.setLineDash([]); g.fillStyle = C.ink2; g.font = '11px system-ui'; g.textAlign = 'right'; g.textBaseline = 'bottom';
      g.fillText('알림 기준', w - box.R - 2, Y(lim) - 2);
      g.restore();
    }
    if (!data.length) return;
    g.strokeStyle = C.blue;
    g.lineWidth = 2;
    g.lineJoin = 'round';
    g.beginPath();
    data.forEach((d, i) => (i ? g.lineTo(X(d.t), Y(d.v)) : g.moveTo(X(d.t), Y(d.v))));
    g.stroke();
    if (hoverX != null) {
      let best = data[0];
      for (const d of data) if (Math.abs(X(d.t) - hoverX) < Math.abs(X(best.t) - hoverX)) best = d;
      const x = X(best.t);
      g.strokeStyle = C.axis; g.lineWidth = 1;
      g.beginPath(); g.moveTo(x + 0.5, box.T); g.lineTo(x + 0.5, h - box.B); g.stroke();
      g.fillStyle = C.blue; g.strokeStyle = C.surface; g.lineWidth = 2;
      g.beginPath(); g.arc(x, Y(best.v), 4, 0, 7); g.fill(); g.stroke();
      showTip(hoverEvt, `<span class="k">${hist ? fmtStamp(best.t) : fmtTime(best.t)}</span><br><b>${esc(opt.tip(best.v))}</b>`);
    }
  }
  cv.addEventListener('mousemove', (e) => { hoverX = e.offsetX; hoverEvt = e; draw(); });
  cv.addEventListener('mouseleave', () => { hoverX = null; hideTip(); draw(); });
  charts.push(draw);
}

const n0 = (v) => v.toFixed(0);
lineChart('cTps', () => A().stats.map((s) => ({ t: s.t, v: s.tps })), { min: 10, fmt: n0, tip: (v) => `${+v.toFixed(1)}건/초` });
lineChart('cResp', () => A().stats.filter((s) => s.tps).map((s) => ({ t: s.t, v: s.avg })), { min: 100, fmt: n0, tip: (v) => fmtMs(v), limit: () => rule('app', 'slow') });
lineChart('cCpu', () => SV().samples.map((s) => ({ t: s.t, v: s.cpu })), { max: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, limit: () => rule('server', 'cpu') });
// GPU가 여러 장이면 가장 높은 값을 대표로 쓴다
const gpuUtil = (s) => (s && s.gpu && s.gpu.length ? Math.max(...s.gpu.map((g) => g.util || 0)) : null);
const gpuMemPct = (s) => (s && s.gpu && s.gpu.some((g) => g.memTotal) ? Math.max(...s.gpu.map((g) => (g.memTotal ? (g.memUsed / g.memTotal) * 100 : 0))) : null);
const gpuTemp = (s) => (s && s.gpu && s.gpu.some((g) => g.temp != null) ? Math.max(...s.gpu.map((g) => g.temp || 0)) : null);
lineChart('cGpu', () => SV().samples.filter((s) => gpuUtil(s) != null).map((s) => ({ t: s.t, v: gpuUtil(s) })), { max: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, limit: () => (ruleOn('server', 'gpu') ? rule('server', 'gpu') : undefined) });
lineChart('cGpuMem', () => SV().samples.filter((s) => gpuMemPct(s) != null).map((s) => ({ t: s.t, v: gpuMemPct(s) })), { max: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, limit: () => rule('server', 'gpuMem') });
lineChart('cMem', () => SV().samples.map((s) => ({ t: s.t, v: (s.memUsed / s.memTotal) * 100 })), { max: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, limit: () => rule('server', 'mem') });
lineChart('cRx', () => SV().samples.map((s) => ({ t: s.t, v: s.netRx / 1024 })), { min: 10, fmt: n0, tip: (v) => `${v.toFixed(1)} KB/s` });
lineChart('cTx', () => SV().samples.map((s) => ({ t: s.t, v: s.netTx / 1024 })), { min: 10, fmt: n0, tip: (v) => `${v.toFixed(1)} KB/s` });
lineChart('cRx2', () => SV().samples.map((s) => ({ t: s.t, v: s.netRx / 1024 })), { min: 10, fmt: n0, tip: (v) => `${v.toFixed(1)} KB/s` });
lineChart('cTx2', () => SV().samples.map((s) => ({ t: s.t, v: s.netTx / 1024 })), { min: 10, fmt: n0, tip: (v) => `${v.toFixed(1)} KB/s` });
lineChart('cUrl', () => U().checks.map((c) => ({ t: c.t, v: c.ms })), { min: 100, fmt: n0, tip: (v) => fmtMs(v) });
lineChart('gFps', () => G().series.map((s) => ({ t: s.t, v: s.fps })), { min: 60, fmt: n0, tip: (v) => `${v.toFixed(0)} FPS`, limit: () => rule('game', 'fps') });
lineChart('gMem', () => G().series.map((s) => ({ t: s.t, v: s.managedMb })), { min: 100, fmt: n0, tip: (v) => `${v.toFixed(0)} MB` });
lineChart('gFoes', () => G().series.map((s) => ({ t: s.t, v: s.fighting })), { min: 5, fmt: n0, tip: (v) => `${v}마리` });

// ====================================================================
// 애플리케이션
// ====================================================================
// tx 한 건: [id, 종료시각, 응답시간, 에러여부, 서비스, SQL시간, 외부호출시간]

function appSummary(app) {
  const now = Date.now();
  const s5 = app.stats.slice(-5);
  const cnt5 = s5.reduce((a, s) => a + s.tps, 0);
  const min1 = app.tx.filter((p) => p[1] >= now - 60000);
  const errs = min1.filter((p) => p[3]).length;
  let sat = 0, tol = 0;
  for (const p of min1) {
    if (p[3]) continue;
    if (p[2] <= APDEX_T) sat++;
    else if (p[2] <= APDEX_T * 4) tol++;
  }
  return {
    tps: s5.length ? cnt5 / s5.length : 0,
    avg: cnt5 ? s5.reduce((a, s) => a + s.avg * s.tps, 0) / cnt5 : 0,
    errs, count1: min1.length,
    errRate: min1.length ? (errs / min1.length) * 100 : 0,
    apdex: min1.length ? (sat + tol / 2) / min1.length : null,
    active: app.active.list.length,
    min1,
  };
}
// ---- 과거 구간 보기: 요약 숫자와 분포도도 고른 기간을 따른다 ----
let PAST = { key: '' };
const past = () => (RANGE && cur.kind === 'app' && PAST.key === `app:${cur.name}` ? PAST : null);
const histRows = (kind) => (RANGE && cur.kind === kind && H.key === `${kind}:${cur.name}` && H.rows.length ? H.rows : null);
const agg = (rows, f) => { const v = rows.map(f).filter((x) => x != null && isFinite(x)); return v.length ? { avg: v.reduce((a, b) => a + b, 0) / v.length, max: Math.max(...v), min: Math.min(...v) } : null; };
const periodText = () => (FIXED ? `${fmtStamp(FIXED.from)} ~ ${fmtStamp(FIXED.to)}` : `최근 ${RANGE >= 86400000 ? RANGE / 86400000 + '일' : RANGE / 3600000 + '시간'}`);
async function loadPast() {
  if (!RANGE || cur.kind !== 'app') return;
  const key = `app:${cur.name}`;
  const to = FIXED ? FIXED.to : Date.now();
  const res = await fetch(`/api/app/${encodeURIComponent(cur.name)}/range?from=${to - RANGE}&to=${to}&apdex=${APDEX_T}`).catch(() => null);
  if (!res || !res.ok || key !== `app:${cur.name}`) return;
  PAST = { key, ...(await res.json()) };
  redraw();
}
// 서버 · URL 은 이미 받아 둔 과거 그래프 값으로 요약한다
function pastTiles(kind) {
  const rows = histRows(kind);
  if (!rows) return '';
  const p = periodText();
  if (kind === 'url') {
    const ms = agg(rows, (r) => r.ms), up = agg(rows, (r) => r.up);
    if (!ms) return '';
    return kpiTiles([
      ['응답시간 (평균)', ms.avg >= 1000 ? (ms.avg / 1000).toFixed(2) : ms.avg.toFixed(0), ms.avg >= 1000 ? 's' : 'ms', `${p} · 가장 느렸을 때 ${fmtMs(ms.max)}`],
      ['가용률', up ? up.avg.toFixed(up.avg >= 99.95 || up.avg < 99 ? 0 : 1) : '–', '%', `${p} 동안 확인에 성공한 비율`, up && up.avg < 100 ? 'warning' : 'ok'],
      ['가장 빨랐을 때', fmtMs(ms.min), '', p],
      ['보는 기간', p, '', '지금 값이 아니라 고른 기간의 값입니다'],
    ]);
  }
  const cpu = agg(rows, (r) => r.cpu), mem = agg(rows, (r) => r.mem), rx = agg(rows, (r) => r.rx), tx = agg(rows, (r) => r.tx), gpu = agg(rows, (r) => r.gpu);
  if (!cpu) return '';
  return kpiTiles([
    ['CPU 사용률 (평균)', cpu.avg.toFixed(0), '%', `${p} · 가장 높았을 때 ${cpu.max.toFixed(0)}%`, over(cpu.max, rule('server', 'cpu'))],
    ['메모리 사용률 (평균)', mem ? mem.avg.toFixed(0) : '–', '%', mem ? `${p} · 가장 높았을 때 ${mem.max.toFixed(0)}%` : '', mem ? over(mem.max, rule('server', 'mem')) : undefined],
    ['네트워크 수신 (평균)', rx ? fmtBytes(rx.avg) : '–', '/s', rx ? `가장 많았을 때 ${fmtBytes(rx.max)}/s` : ''],
    ['네트워크 송신 (평균)', tx ? fmtBytes(tx.avg) : '–', '/s', tx ? `가장 많았을 때 ${fmtBytes(tx.max)}/s` : ''],
    ...(gpu ? [['GPU 사용률 (평균)', gpu.avg.toFixed(0), '%', `${p} · 가장 높았을 때 ${gpu.max.toFixed(0)}%`]] : []),
    ['보는 기간', p, '', '지금 값이 아니라 고른 기간의 값입니다'],
  ]);
}
const slowTable = (slow, empty) =>
  slow.length
    ? `<table><thead><tr><th class="fit">시각</th><th>서비스</th><th class="num">응답</th><th class="num">상태</th></tr></thead><tbody>${slow
        .map((p) => `<tr class="click" data-id="${esc(p[0])}"><td class="fit">${fmtStamp(p[1])}</td><td class="mono">${esc(p[4])}</td><td class="num">${fmtMs(p[2])}</td><td class="num">${p[3] ? '<span class="st critical">✕ 에러</span>' : '<span class="st ok">✓</span>'}</td></tr>`)
        .join('')}</tbody></table>`
    : `<div class="empty">${empty}</div>`;
function renderAppKpis() {
  if (!showing('app-dash')) return;
  const P = past();
  if (P) {
    const s = P.sum, p = periodText();
    const tps = s.secs ? s.reqs / s.secs : 0, errRate = s.reqs ? (s.errs / s.reqs) * 100 : 0;
    $('aKpis').innerHTML = kpiTiles([
      ['처리한 요청', s.reqs >= 10000 ? (s.reqs / 10000).toFixed(1) + '만' : Math.round(s.reqs), '건', `${p} · 초당 평균 ${tps.toFixed(1)}건`],
      ['평균 응답시간', s.avg >= 1000 ? (s.avg / 1000).toFixed(2) : s.avg.toFixed(0), s.avg >= 1000 ? 's' : 'ms', `${p} · ${ruleText('app', 'slow', 'ms')}`, over(s.avg, rule('app', 'slow'))],
      ['에러율', errRate.toFixed(1), '%', `${Math.round(s.reqs)}건 중 ${Math.round(s.errs)}건 실패 · ${ruleText('app', 'errRate', '%')}`, s.reqs >= 20 ? over(errRate, rule('app', 'errRate'), 'critical') : 'ok'],
      ['사용자 만족도 (Apdex)', s.apdex == null ? '–' : s.apdex.toFixed(2), '', s.apdex == null ? '요청 한 건씩의 기록은 6시간까지만 남습니다' : `1.00이 만점 · ${APDEX_T / 1000}초 안에 응답한 비율`],
      ['보는 기간', p, '', '지금 값이 아니라 고른 기간의 값입니다'],
    ]);
    $('aSlow').innerHTML = slowTable(P.slow, '이 기간에는 요청 기록이 남아 있지 않습니다 (6시간까지 보관)');
    $('aEvents').innerHTML = eventLines(targetEvents('app', cur.name, 7));
    return;
  }
  const m = appSummary(A());
  $('aKpis').innerHTML = kpiTiles([
    ['초당 처리량 (TPS)', m.tps.toFixed(1), '건/초', '최근 5초 평균 · 많을수록 바쁨'],
    ['평균 응답시간', m.avg >= 1000 ? (m.avg / 1000).toFixed(2) : m.avg.toFixed(0), m.avg >= 1000 ? 's' : 'ms', `최근 5초 · ${ruleText('app', 'slow', 'ms')}`, over(m.avg, rule('app', 'slow'))],
    ['에러율', m.errRate.toFixed(1), '%', `최근 1분 ${m.count1}건 중 ${m.errs}건 실패 · ${ruleText('app', 'errRate', '%')}`, m.count1 >= 20 ? over(m.errRate, rule('app', 'errRate'), 'critical') : 'ok'],
    ['사용자 만족도 (Apdex)', m.apdex == null ? '–' : m.apdex.toFixed(2), '', `1.00이 만점 · ${APDEX_T / 1000}초 안에 응답한 비율`],
    ['지금 처리 중인 요청', m.active, '건', `액티브 트랜잭션 · ${ruleText('app', 'active', '건')}`, over(m.active, rule('app', 'active'))],
  ]);
  // 느린 트랜잭션 (최근 1분, 느린 순)
  const slow = [...m.min1].sort((a, b) => b[2] - a[2]).slice(0, 6);
  $('aSlow').innerHTML = slow.length
    ? `<table><thead><tr><th class="fit">시각</th><th>서비스</th><th class="num">응답</th><th class="num">상태</th></tr></thead><tbody>${slow
        .map((p) => `<tr class="click" data-id="${esc(p[0])}"><td class="fit">${fmtTime(p[1])}</td><td class="mono">${esc(p[4])}</td><td class="num">${fmtMs(p[2])}</td><td class="num">${p[3] ? '<span class="st critical">✕ 에러</span>' : '<span class="st ok">✓</span>'}</td></tr>`)
        .join('')}</tbody></table>`
    : '<div class="empty">최근 1분 동안 트랜잭션 없음</div>';
  $('aEvents').innerHTML = eventLines(targetEvents('app', cur.name, 7));
}
// 대시보드의 서비스 TOP: 수집 서버의 통계를 5초마다 받아 온다
async function loadDashTop() {
  if (!showing('app-dash')) return;
  const name = cur.name;
  const res = await fetch(`/api/app/${encodeURIComponent(name)}/stats?${rangeQuery()}`).catch(() => null);
  if (!res || !res.ok || !showing('app-dash') || cur.name !== name) return;
  const d = await res.json();
  const top = d.services.slice(0, 6);
  const max = Math.max(1, ...top.map((s) => s.total));
  $('aTop').innerHTML = top.length
    ? `<table><thead><tr><th>서비스</th><th style="width:26%">비중</th><th class="num">건수</th><th class="num">평균</th><th class="num">에러</th></tr></thead><tbody>${top
        .map((s) => `<tr><td class="mono">${esc(s.service)}</td><td><div class="mini" style="grid-template-columns:1fr"><div class="track"><div class="fill" style="width:${(s.total / max) * 100}%"></div></div></div></td><td class="num">${s.count}</td><td class="num">${fmtMs(s.avg)}</td><td class="num">${s.errors ? `<span class="st critical">✕ ${s.errors}</span>` : '0'}</td></tr>`)
        .join('')}</tbody></table>`
    : '<div class="empty">집계할 트랜잭션이 없습니다</div>';
}

const BUCKETS = [
  ['1초 미만', 0, 1000, C.blue],
  ['1 ~ 3초', 1000, 3000, C.warn],
  ['3 ~ 8초', 3000, 8000, C.serious],
  ['8초 이상', 8000, Infinity, C.crit],
];
function renderActive() {
  if (!showing('app-dash')) return;
  const list = A().active.list;
  const scale = Math.max(10, list.length);
  $('eq').innerHTML = BUCKETS.map(([label, lo, hi, color]) => {
    const n = list.filter((a) => a.elapsed >= lo && a.elapsed < hi).length;
    return `<div class="bar"><span class="lbl">${label}</span><div class="track"><div class="fill" style="width:${(n / scale) * 100}%;background:${color}"></div></div><span class="n">${n}</span></div>`;
  }).join('');
  const top = [...list].sort((a, b) => b.elapsed - a.elapsed).slice(0, 7);
  $('activeList').innerHTML = top.length
    ? `<table><thead><tr><th style="width:38%">서비스</th><th>현재 구간</th><th class="num">경과</th></tr></thead><tbody>${top
        .map((a) => `<tr><td class="mono">${esc(a.service)}</td><td class="mono" title="${esc(a.step)}">${esc(a.step)}</td><td class="num">${fmtMs(a.elapsed)}</td></tr>`)
        .join('')}</tbody></table>`
    : '<div class="empty">처리 중인 요청 없음</div>';
}

// 응답시간 분포 (분포도 / 히트맵)
const scatter = { cv: $('scatter'), mode: 'scatter', filter: 'all', drag: null, geo: null };
const FILTERS = { all: () => true, err: (p) => p[3], sql: (p) => p[5] >= 300, api: (p) => p[6] >= 500 };

function drawScatter() {
  const { g, w, h } = fit(scatter.cv);
  if (!w) return;
  let now = Date.now();
  const box = { L: 46, T: 10, R: 10, B: 20, w, h };
  const P = past();
  const W = P ? P.to - P.from : WINDOW; // 과거 구간을 볼 때는 그 구간 전체를 그린다
  if (P) now = P.to;
  const pts = (P ? P.points : A().tx).filter((p) => p[1] >= now - W && FILTERS[scatter.filter](p));
  let maxEl = 1000;
  for (const p of pts) if (p[2] > maxEl) maxEl = p[2];
  const yMax = Math.min(niceCeil(maxEl), 10000); // 10초 초과는 맨 위에 붙여 그린다
  const pw = w - box.L - box.R;
  const ph = h - box.T - box.B;
  const X = (t) => box.L + ((t - (now - W)) / W) * pw;
  const Y = (v) => box.T + (1 - Math.min(v, yMax) / yMax) * ph;
  scatter.geo = { box, now, yMax, pw, ph, pts, X, Y };
  drawFrame(g, box, now, yMax, (v) => (v >= 1000 ? `${v / 1000}s` : `${v}ms`), W);

  if (scatter.mode === 'heat') {
    const NX = 60, NY = 20;
    const cells = new Map();
    let peak = 0;
    for (const p of pts) {
      const cx = Math.min(NX - 1, Math.floor(((p[1] - (now - W)) / W) * NX));
      const cy = Math.min(NY - 1, Math.floor((Math.min(p[2], yMax) / yMax) * NY));
      const k = cx * NY + cy;
      const n = (cells.get(k) || 0) + 1;
      cells.set(k, n);
      if (n > peak) peak = n;
    }
    const cw = pw / NX, ch = ph / NY;
    for (const [k, n] of cells) {
      const cx = Math.floor(k / NY), cy = k % NY;
      g.fillStyle = SEQ[Math.min(SEQ.length - 1, Math.floor((Math.sqrt(n) / Math.sqrt(peak)) * SEQ.length))];
      g.fillRect(box.L + cx * cw + 1, box.T + ph - (cy + 1) * ch + 1, cw - 2, ch - 2);
    }
    scatter.geo.heat = { NX, NY, cells, cw, ch };
  } else {
    g.fillStyle = 'rgba(51,140,237,0.75)';
    for (const p of pts) if (!p[3]) g.fillRect(X(p[1]) - 2, Y(p[2]) - 2, 4, 4);
    // 에러는 색과 모양(×)을 함께 바꿔 색만으로 구분하지 않게 한다
    g.strokeStyle = C.crit;
    g.lineWidth = 2;
    g.beginPath();
    for (const p of pts) {
      if (!p[3]) continue;
      const x = X(p[1]), y = Y(p[2]);
      g.moveTo(x - 3.5, y - 3.5); g.lineTo(x + 3.5, y + 3.5);
      g.moveTo(x + 3.5, y - 3.5); g.lineTo(x - 3.5, y + 3.5);
    }
    g.stroke();
  }

  if (scatter.drag) {
    const d = scatter.drag;
    g.fillStyle = 'rgba(239,239,239,0.10)';
    g.strokeStyle = C.ink;
    g.lineWidth = 1;
    const x = Math.min(d.x0, d.x1), y = Math.min(d.y0, d.y1);
    g.fillRect(x, y, Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
    g.strokeRect(x + 0.5, y + 0.5, Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
  }
}

function scatterLegend() {
  $('scatterLegend').innerHTML =
    scatter.mode === 'heat'
      ? `<span>건수 적음</span><span>${SEQ.filter((_, i) => i % 2 === 0).map((c) => `<i class="sw" style="background:${c};border-radius:0"></i>`).join('')}</span><span>많음</span>`
      : `<span><i class="sw" style="background:${C.blue}"></i>정상</span><span><b style="color:${C.crit}">✕</b>에러</span><span>점 하나 = 트랜잭션 1건</span>`;
}

function nearestPoint(mx, my, radius) {
  const { pts, X, Y } = scatter.geo;
  let best = null, bd = radius * radius;
  for (const p of pts) {
    const d = (X(p[1]) - mx) ** 2 + (Y(p[2]) - my) ** 2;
    if (d <= bd) { bd = d; best = p; }
  }
  return best;
}

scatter.cv.addEventListener('mousedown', (e) => {
  scatter.drag = { x0: e.offsetX, y0: e.offsetY, x1: e.offsetX, y1: e.offsetY };
  hideTip();
});
scatter.cv.addEventListener('mousemove', (e) => {
  if (scatter.drag) {
    scatter.drag.x1 = e.offsetX;
    scatter.drag.y1 = e.offsetY;
    return drawScatter();
  }
  const geo = scatter.geo;
  if (!geo) return;
  if (scatter.mode === 'heat' && geo.heat) {
    const { NX, NY, cells, cw, ch } = geo.heat;
    const cx = Math.floor((e.offsetX - geo.box.L) / cw);
    const cy = Math.floor((geo.box.T + geo.ph - e.offsetY) / ch);
    const n = cx >= 0 && cx < NX && cy >= 0 && cy < NY ? cells.get(cx * NY + cy) : 0;
    if (!n) return hideTip();
    const lo = (cy / NY) * geo.yMax, hi = ((cy + 1) / NY) * geo.yMax;
    return showTip(e, `<span class="k">${fmtMs(lo)} ~ ${fmtMs(hi)}</span><br><b>${n}건</b>`);
  }
  const p = nearestPoint(e.offsetX, e.offsetY, 8);
  if (!p) return hideTip();
  showTip(e, `<b>${esc(p[4])}</b><br><span class="k">${fmtTime(p[1])}</span> · ${fmtMs(p[2])}${p[3] ? ` · <span style="color:${C.crit}">✕ 에러</span>` : ''}`);
});
scatter.cv.addEventListener('mouseleave', hideTip);
window.addEventListener('mouseup', (e) => {
  const d = scatter.drag;
  if (!d) return;
  scatter.drag = null;
  // 이동 이벤트 없이 놓는 경우에도 놓은 위치를 끝점으로 쓴다
  const r = scatter.cv.getBoundingClientRect();
  d.x1 = e.clientX - r.left;
  d.y1 = e.clientY - r.top;
  const geo = scatter.geo;
  if (Math.abs(d.x1 - d.x0) < 4 && Math.abs(d.y1 - d.y0) < 4) {
    const p = nearestPoint(d.x0, d.y0, 8);
    if (p) openDrawer([p], '요청 상세');
  } else {
    const x0 = Math.min(d.x0, d.x1), x1 = Math.max(d.x0, d.x1);
    const y0 = Math.min(d.y0, d.y1), y1 = Math.max(d.y0, d.y1);
    const sel = geo.pts.filter((p) => {
      const x = geo.X(p[1]), y = geo.Y(p[2]);
      return x >= x0 && x <= x1 && y >= y0 && y <= y1;
    });
    if (sel.length) openDrawer(sel, `선택한 트랜잭션 ${sel.length}건`);
  }
  drawScatter();
});

document.querySelectorAll('button[data-filter]').forEach((b) =>
  b.addEventListener('click', () => {
    scatter.filter = b.dataset.filter;
    document.querySelectorAll('button[data-filter]').forEach((x) => x.setAttribute('aria-pressed', x === b));
    drawScatter();
  }),
);
document.querySelectorAll('button[data-mode]').forEach((b) =>
  b.addEventListener('click', () => {
    scatter.mode = b.dataset.mode;
    document.querySelectorAll('button[data-mode]').forEach((x) => x.setAttribute('aria-pressed', x === b));
    scatterLegend();
    drawScatter();
  }),
);
scatterLegend();

// 트랜잭션 표 (검색 결과, 에러 목록, 상세 패널이 함께 쓴다)
const GRAY = '#6b6b6b';
const PART = [['DB 쿼리 (SQL)', C.blue], ['외부 호출', C.orange], ['애플리케이션 자체 처리', GRAY]];
const partLegend = `<div class="legend" style="margin:0 0 6px">${PART.map(([n, c]) => `<span><i class="sw" style="background:${c}"></i>${n}</span>`).join('')}</div>`;
// 요청 한 건의 시간 구성 막대. 길이는 목록에서 가장 느린 요청 대비.
const timeBar = (p, max) => {
  const rest = Math.max(0, p[2] - p[5] - p[6]);
  const seg = [[p[5], C.blue], [p[6], C.orange], [rest, GRAY]].filter(([v]) => v > 0);
  return `<div class="stack" style="width:${Math.max(2, (p[2] / max) * 100)}%" title="SQL ${fmtMs(p[5])} · 외부 호출 ${fmtMs(p[6])} · 그 밖 ${fmtMs(rest)}">${seg.map(([v, c]) => `<i style="flex:${v};background:${c}"></i>`).join('')}</div>`;
};
const txTable = (rows, scale, noLegend) => {
  const max = scale || Math.max(1, ...rows.map((p) => p[2]));
  return (noLegend ? '' : partLegend) +
    `<table><thead><tr><th class="fit">결과</th><th class="fit">시각</th><th>기능 (주소)</th><th class="num">걸린 시간</th><th style="width:36%">어디서 시간을 썼나</th></tr></thead><tbody>` +
    rows.map((p) =>
      `<tr class="click${p[0] === selectedTx ? ' sel' : ''}" data-id="${esc(p[0])}"><td class="fit">${p[3] ? '<span class="st critical">✕ 실패</span>' : '<span class="st ok">✓ 성공</span>'}</td><td class="fit note">${fmtTime(p[1])}</td><td class="mono" title="${esc(p[4])}">${esc(p[4])}</td><td class="num dur">${fmtMs(p[2])}</td><td><div class="trk">${timeBar(p, max)}</div></td></tr>`,
    ).join('') + '</tbody></table>';
};

// ---------- 요청 목록: 한 번에 30줄, 정해진 높이 안에서만 스크롤, 정렬 가능 ----------
const LISTS = {};
const PER = 30;
const SORTS = {
  slow: ['느린 순', (a, b) => b[2] - a[2]],
  recent: ['최근 순', (a, b) => b[1] - a[1]],
  svc: ['기능별', (a, b) => a[4].localeCompare(b[4]) || b[2] - a[2]],
  fail: ['실패 먼저', (a, b) => (b[3] ? 1 : 0) - (a[3] ? 1 : 0) || b[2] - a[2]],
};
function listView(id, rows, emptyText, firstSort) {
  const st = (LISTS[id] = LISTS[id] || { sort: firstSort || 'slow', page: 0, sig: '' });
  const sig = `${cur.name}:${rows.length}:${rows.length ? rows[0][0] + rows[rows.length - 1][0] : ''}`;
  if (sig === st.sig && $(id).firstChild) return; // 내용이 같으면 다시 그리지 않는다 (스크롤 유지)
  if (!sig.startsWith(`${cur.name}:`) || !st.sig.startsWith(`${cur.name}:`)) st.page = 0;
  Object.assign(st, { rows, emptyText, sig });
  drawList(id, true);
}
// 두 가지 방식: 화면이 가진 목록을 직접 나누거나(실패한 요청), 수집 서버에 한 쪽씩 요청한다(요청 찾기: st.remote)
function drawList(id, keepScroll) {
  const st = LISTS[id], box = $(id);
  const total = st.remote ? st.total : st.rows.length;
  if (!total) { box.innerHTML = `<div class="empty">${st.emptyText}</div>`; return; }
  const old = box.querySelector('.listbox');
  const top = keepScroll && old ? old.scrollTop : 0;
  const pages = Math.ceil(total / PER);
  st.page = Math.max(0, Math.min(st.page, pages - 1));
  const from = st.page * PER;
  const slice = st.remote ? st.rows : [...st.rows].sort(SORTS[st.sort][1]).slice(from, from + PER);
  const scale = Math.max(1, st.remote ? st.max : Math.max(...st.rows.map((p) => p[2])));
  box.innerHTML =
    `<div class="listbar"><span class="note">정렬</span>${Object.entries(SORTS).map(([k, [label]]) => `<button class="chip" type="button" data-sort="${k}" aria-pressed="${st.sort === k}">${label}</button>`).join('')}${partLegend.replace(' style="margin:0 0 6px"', '')}<span class="sp"></span>` +
    `<span class="pg">${from + 1}–${from + slice.length}번째 / 조건에 맞는 ${total.toLocaleString()}건</span><button class="chip" type="button" data-pg="-1" ${st.page ? '' : 'disabled'}>‹ 이전</button><span class="pg">${st.page + 1} / ${pages.toLocaleString()}쪽</span><button class="chip" type="button" data-pg="1" ${st.page < pages - 1 ? '' : 'disabled'}>다음 ›</button></div>` +
    `<div class="listbox">${txTable(slice, scale, true)}</div>`;
  box.querySelector('.listbox').scrollTop = top;
}
for (const id of ['txResult', 'errList']) {
  $(id).addEventListener('click', (e) => {
    const st = LISTS[id];
    const b = e.target.closest('button[data-sort], button[data-pg]');
    if (!b || !st || b.disabled) return;
    if (b.dataset.sort) { st.sort = b.dataset.sort; st.page = 0; }
    else st.page += Number(b.dataset.pg);
    if (st.remote) st.remote();
    else drawList(id, false);
  });
}

// 상세 패널
let selectedTx = null;
function openDrawer(points, title) {
  const rows = [...points].sort((a, b) => b[2] - a[2]).slice(0, 300);
  $('drawerTitle').textContent = title;
  $('drawerSub').textContent = points.length > 300 ? '느린 순 상위 300건' : '느린 순';
  $('txList').innerHTML = txTable(rows, false);
  $('txList').style.flex = rows.length === 1 ? '0 0 auto' : ''; // 한 건이면 목록이 자리를 차지하지 않게
  $('txList').style.display = rows.length === 1 ? 'none' : ''; // 한 건이면 상세만
  $('drawer').style.top = document.querySelector('header').offsetHeight + 'px';
  $('drawer').classList.add('open');
  document.body.classList.add('drawer-open');
  setTimeout(redraw, 60);
  if (rows.length) loadTx(rows[0][0]);
}
const closeDrawer = () => {
  if (!$('drawer').classList.contains('open')) return;
  $('drawer').classList.remove('open');
  document.body.classList.remove('drawer-open');
  selectedTx = null;
  document.querySelectorAll('tr.sel').forEach((tr) => tr.classList.remove('sel'));
  setTimeout(redraw, 60);
};
$('txList').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (tr) loadTx(tr.dataset.id);
});
$('drawerClose').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeDrawer());
// 검색 결과·에러 목록의 행을 누르면 그 한 건을 상세 패널로 연다
for (const id of ['txResult', 'errList', 'aSlow']) {
  $(id).addEventListener('mousedown', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const p = (id === 'txResult' ? lastSearch : A().tx).find((x) => x[0] === tr.dataset.id);
    if (p) openDrawer([p], '요청 상세');
  });
}

const showVal = (v) => {
  if (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(v)) {
    const d = new Date(v);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${fmtTime(d)}`;
  }
  return v;
};
// SQL 구간의 바인드 값과 결과 미리 보기 (에이전트에서 옵션을 켠 경우에만 들어온다)
function stepData(s, depth) {
  const isSql = s.t === 'sql';
  if (!isSql && !s.params && !s.preview && !s.stack) return '';
  // SQL 구간은 문장 전체를 줄바꿈해서 보여 준다 (위의 막대 줄은 한 줄로 잘려 보인다)
  let h = `<details open class="log" style="margin-left:${depth * 14 + 4}px;border:0;padding:0 0 4px"><summary style="display:block" class="note">${[isSql ? (s.raw ? 'SQL 원문' : 'SQL 전체 (상수는 ?로 가림)') : '', s.params ? '바인드 값' : '', s.preview ? '결과 미리 보기' : '', s.stack ? '예외 스택' : ''].filter(Boolean).join(' · ')}</summary>`;
  if (isSql) h += `<pre class="sqlfull">${esc(s.raw || s.name)}</pre>`;
  if (s.stack) h += `<div class="note">예외 스택</div><pre class="sqlfull" style="color:var(--ink-2)">${esc(s.stack)}</pre>`;
  if (s.params) h += `<div class="mono" style="margin:4px 0">${s.params.map((v, i) => `<span class="note">$${i + 1} =</span> ${v === null ? 'NULL' : esc(showVal(v))}`).join(' &nbsp; ')}</div>`;
  if (s.preview) {
    h += `<div class="scroll"><table><thead><tr>${s.preview.cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${s.preview.rows
      .map((r) => `<tr>${r.map((v) => `<td class="mono" style="max-width:160px" title="${esc(v)}">${v === null ? '<span class="note">NULL</span>' : esc(showVal(v))}</td>`).join('')}</tr>`)
      .join('')}</tbody></table></div>${s.preview.more ? `<div class="note">전체 ${s.rows}행 중 앞 ${s.preview.rows.length}행</div>` : ''}`;
  }
  return h + '</details>';
}
const STEP = { method: ['처리', '#6b6b6b'], sql: ['SQL', C.blue], api: ['외부 호출', C.orange] };
async function loadTx(id) {
  selectedTx = id;
  document.querySelectorAll('tr[data-id]').forEach((tr) => tr.classList.toggle('sel', tr.dataset.id === id));
  const box = $('txDetail');
  const res = await fetch(`/api/tx/${encodeURIComponent(id)}`);
  if (selectedTx !== id) return;
  if (!res.ok) { box.innerHTML = '<div class="empty">보관 기간(6시간)이 지나 상세를 볼 수 없습니다</div>'; return; }
  const x = await res.json();
  const total = Math.max(x.elapsed, 1);
  // 시간 포함 관계로 호출 깊이를 계산한다
  const depth = x.steps.map((s, i) => x.steps.slice(0, i).filter((o) => s.off >= o.off && s.off < o.off + o.el && s.off + s.el <= o.off + o.el).length);
  // 결론: 얼마나 걸렸고, 그 시간을 어디서 썼는가
  const sqlT = x.sqlTime || 0, apiT = x.apiTime || 0;
  const parts = [[PART[0][0], sqlT, C.blue], [PART[1][0], apiT, C.orange], [PART[2][0], Math.max(0, x.elapsed - sqlT - apiT), GRAY]];
  const pct = (v) => Math.round((v / total) * 100);
  const big = [...parts].sort((a, b) => b[1] - a[1])[0];
  const leaf = x.steps.map((s, i) => ({ s, i })).filter((o) => o.s.t === 'sql' || o.s.t === 'api');
  const slow = leaf.length > 1 ? [...leaf].sort((a, b) => b.s.el - a.s.el)[0] : null;
  const failAt = x.steps.map((s, i) => ({ s, i })).filter((o) => o.s.err).pop();
  const cut = (t) => (t.length > 60 ? t.slice(0, 60) + '…' : t);
  let why = `시간의 <b>${pct(big[1])}%</b>를 <b>${big[0]}</b>에 썼습니다.`;
  if (slow && slow.s.el >= total * 0.2) why += ` 가장 오래 걸린 단계는 <span class="mono">${esc(cut(slow.s.name))}</span> (${fmtMs(slow.s.el)})입니다.`;
  if (x.error) why = `<span class="st critical">✕ 실패했습니다</span> — ${esc(x.error)}${failAt ? `<br>실패한 단계: <span class="mono">${esc(cut(failAt.s.name))}</span>` : ''}<br>` + why;
  box.innerHTML =
    `<div class="txhead"><div><b class="mono">${esc(x.service)}</b></div>` +
    `<div style="margin:4px 0 8px"><span class="big">${fmtMs(x.elapsed)}</span> <span class="note">걸렸습니다 · ${fmtTime(x.start)} 시작</span> ${x.error ? '' : '<span class="st ok">✓ 성공</span>'}</div>` +
    `<div>${why}</div>` +
    `<div class="stack big" style="margin-top:10px">${parts.filter((p) => p[1] > 0).map(([n, v, c]) => `<i style="flex:${v};background:${c}" title="${n} ${fmtMs(v)}"></i>`).join('')}</div>` +
    `<div class="parts">${parts.map(([n, v, c]) => `<i class="sw" style="background:${c}"></i><span>${n}${n === PART[0][0] ? ` <span class="note">${x.sqlCount || 0}번 실행</span>` : ''}</span><span class="n">${fmtMs(v)}</span><span class="n note">${pct(v)}%</span>`).join('')}</div>` +
    `<div class="note" style="margin-top:8px">요청 ID ${esc(x.id)}</div></div>` +
    (x.steps.length ? `<h2 style="font-size:12px;color:var(--ink-2);margin:0 0 6px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">단계별 흐름 <span class="note">위에서 아래로 실행된 순서 · 막대 위치 = 시작 시점, 길이 = 걸린 시간</span><button class="chip" type="button" id="stepToggle" style="margin-left:auto">자세한 내용 접기</button></h2>` : '') +
    x.steps.map((s, i) => {
      const [label, color] = STEP[s.t] || STEP.method;
      return `<div class="wf"><div class="nm mono" style="padding-left:${depth[i] * 14}px" title="${esc(s.name)}"><span class="badge" style="background:${color}">${label}</span>${esc(s.name)}</div>` +
        `<div class="tr"><i style="left:${(s.off / total) * 100}%;width:${(s.el / total) * 100}%;background:${s.err ? C.crit : color}"></i></div>` +
        `<div class="ms" title="${s.rows != null ? s.rows + '행' : ''}">${fmtMs(s.el)}</div></div>` +
        (s.rows != null || s.err || s.status || (slow && slow.i === i) ? `<div class="note" style="padding-left:${depth[i] * 14 + 4}px;margin:-2px 0 3px">${s.rows != null ? `${s.rows}행` : ''}${s.status ? `HTTP ${s.status}` : ''}${slow && slow.i === i ? ' <span class="c-warning">◀ 가장 오래 걸린 단계</span>' : ''}${s.err ? ` <span style="color:${C.crit}">✕ ${esc(s.err)}</span>` : ''}</div>` : '') +
        stepData(s, depth[i]);
    }).join('') +
    (x.sampledOut ? '<div class="empty">이 트랜잭션의 구간 상세는 보관되지 않았습니다.<br>10분이 지나면 에러 · 느린 요청(300ms 이상) · 그 밖의 10건 중 1건만 상세를 남깁니다.</div>' : '') +
    (x.error ? `<div class="errbox"><span class="st critical">✕ 에러</span> ${esc(x.error)}</div>` : '');
  const tg = $('stepToggle');
  if (tg) tg.addEventListener('click', () => {
    const all = [...box.querySelectorAll('details.log')];
    const open = all.some((d) => d.open);
    all.forEach((d) => { d.open = !open; });
    tg.textContent = open ? '자세한 내용 펼치기' : '자세한 내용 접기';
  });
}

// 트랜잭션 검색
let lastSearch = [];
async function fillServices() {
  const sel = $('fService');
  const keep = sel.value;
  const res = await fetch(`/api/app/${encodeURIComponent(cur.name)}/services?${rangeQuery()}`).catch(() => null);
  const names = res && res.ok ? await res.json() : [...new Set(A().tx.map((p) => p[4]))].sort();
  sel.innerHTML = '<option value="">전체</option>' + names.map((n) => `<option>${esc(n)}</option>`).join('');
  sel.value = names.includes(keep) ? keep : '';
  // 통계·에러 화면에서 기능을 눌러 넘어온 경우
  if (pendingService) { if (names.includes(pendingService)) sel.value = pendingService; pendingService = ''; errFilter = null; showAdv(true); setQuick(''); runSearch(); }
  else if (pendingErr) { pendingErr = false; setQuick(''); runSearch(); }
}
let pendingService = '';
// 통계의 에러 한 종류에서 넘어왔을 때: 그 에러가 난 요청만 찾는다
let errFilter = null, pendingErr = false;
function showErrFilter() {
  let el = $('txErrKey');
  if (!el) { el = document.createElement('div'); el.id = 'txErrKey'; el.className = 'note'; el.style.margin = '6px 0'; $('txQuick').after(el); el.addEventListener('click', (e) => { if (e.target.closest('button')) { errFilter = null; showErrFilter(); runSearch(); } }); }
  el.hidden = !errFilter;
  if (errFilter) el.innerHTML = `이 에러가 난 요청만 보는 중: <b class="mono">${esc(errFilter.title)}</b> <button class="chip" type="button">✕ 조건 풀기</button>`;
}
const showAdv = (on) => { $('txAdv').hidden = !on; $('txAdvBtn').setAttribute('aria-expanded', on); $('txAdvBtn').textContent = on ? '조건 직접 정하기 ▴' : '조건 직접 정하기 ▾'; };
$('txAdvBtn').addEventListener('click', () => showAdv($('txAdv').hidden));
const setQuick = (q) => document.querySelectorAll('#txQuick button[data-q]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.q === q));
$('txQuick').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-q]');
  if (!b) return;
  const q = b.dataset.q;
  $('fErr').checked = q === 'err';
  $('fMin').value = q === 'err' || q === 'all' ? 0 : q;
  $('fService').value = '';
  errFilter = null;
  setQuick(q);
  runSearch();
});
// reset = 조건이 바뀜(첫 쪽부터, 기간도 지금 기준으로 다시 잡음). 쪽·정렬만 바꿀 때는 같은 기간을 유지한다.
async function runSearch(reset = true) {
  if (cur.kind !== 'app') return;
  const st = (LISTS.txResult = LISTS.txResult || { sort: 'slow', page: 0, sig: '' });
  if (reset || !st.range) { st.page = 0; st.range = rangeQuery(); }
  const name = cur.name;
  showErrFilter();
  const q = new URLSearchParams({ service: $('fService').value, min: $('fMin').value || '0', error: $('fErr').checked ? '1' : '0', sort: st.sort, offset: String(st.page * PER), limit: String(PER) });
  if (errFilter) q.set('ek', errFilter.key);
  const res = await fetch(`/api/app/${encodeURIComponent(name)}/tx?${q}&${st.range}`).catch(() => null);
  if (cur.name !== name || cur.page !== 'tx') return;
  if (!res || !res.ok) { $('txResult').innerHTML = '<div class="empty">조회할 수 없습니다</div>'; return; }
  const d = await res.json();
  lastSearch = d.rows;
  const cond = [$('fService').value ? `기능 ${$('fService').value}` : '', Number($('fMin').value) > 0 ? `${fmtMs(Number($('fMin').value))} 이상 걸린 요청` : '', $('fErr').checked ? '실패한 요청만' : ''].filter(Boolean).join(' · ') || '모든 요청';
  $('txCount').textContent = '';
  $('txVerdict').innerHTML = d.total
    ? `<span class="note">${esc(cond)} →</span> <b>${d.total.toLocaleString()}건</b>을 찾았습니다. 가장 오래 걸린 요청은 <b>${fmtMs(d.max)}</b>${d.fails ? `이고, 그중 <b>${d.fails.toLocaleString()}건</b>이 실패했습니다` : '이고, 실패한 요청은 없습니다'}. <span class="note">줄을 누르면 단계별 상세가 열립니다.</span>`
    : `<span class="note">${esc(cond)} → 찾은 요청이 없습니다</span>`;
  Object.assign(st, { rows: d.rows, total: d.total, max: d.max, remote: () => runSearch(false), emptyText: '조건에 맞는 요청이 없습니다. 조건을 낮추거나 위쪽 "기간"을 넓혀 보세요.' });
  drawList('txResult', false);
}
$('txForm').addEventListener('submit', (e) => { e.preventDefault(); setQuick(''); runSearch(); });

// 통계 · 에러 종류 (수집 서버가 계산)
async function loadStats() {
  if (cur.kind !== 'app') return;
  const name = cur.name;
  const res = await fetch(`/api/app/${encodeURIComponent(name)}/stats?${rangeQuery()}`);
  if (!res.ok || cur.name !== name) return;
  const d = await res.json();
  $('stRange').textContent = `${fmtTime(d.from)} ~ ${fmtTime(d.to)} · 총 ${d.total}건`;
  const top = Math.max(1, ...d.services.map((s) => s.total));
  const sumAll = Math.max(1, d.services.reduce((a, s) => a + s.total, 0));
  const s0 = d.services[0], q0 = d.sqls[0];
  const where = s0 && (s0.sqlAvg >= s0.avg * 0.5 ? ' 그 시간의 대부분은 DB 쿼리(SQL)입니다.' : s0.apiAvg >= s0.avg * 0.5 ? ' 그 시간의 대부분은 외부 호출입니다.' : '');
  $('stVerdict').innerHTML = s0
    ? `시간을 가장 많이 쓴 기능은 <b class="mono">${esc(s0.service)}</b> 입니다. 전체 처리 시간의 <b>${Math.round((s0.total / sumAll) * 100)}%</b>를 차지하고, ${s0.count}번 호출되어 평균 ${fmtMs(s0.avg)} 걸렸습니다.${where}` +
      (q0 ? `<br>DB 시간을 가장 많이 쓴 SQL은 ${q0.count}번 실행되어 모두 ${fmtMs(q0.total)} 걸렸습니다 (아래 SQL 통계의 첫 줄).` : '')
    : '';
  const es = d.errors.reduce((a, e) => a + e.count, 0);
  $('errVerdict').innerHTML = d.errors.length
    ? `선택한 기간에 요청 ${d.total}건 중 <b>${es}건</b>이 실패했고, 에러 종류는 <b>${d.errors.length}가지</b>입니다. 가장 많은 것은 <b>${esc(d.errors[0].message)}</b> (${d.errors[0].count}건)입니다.`
    : `<span class="st ok">✓</span> 선택한 기간에 실패한 요청이 없습니다 (요청 ${d.total}건).`;
  const rk = (no, title, bar, sub, big, unit, body, mono = true) =>
    `<details class="rk"><summary><span class="no">${no}</span><div><div class="t${mono ? ' mono' : ''}">${title}</div>${bar}<div class="s">${sub}</div></div><div class="v"><b>${big}</b><span>${unit}</span></div><span class="arrow">›</span></summary><div class="body">${body}</div></details>`;
  const fact = (k, v) => `<div><span>${k}</span><b>${v}</b></div>`;
  const fold = (rows, n, what) => rows.slice(0, n).join('') + (rows.length > n ? `<details class="more"><summary>나머지 ${rows.length - n}개 ${what} 더 보기</summary>${rows.slice(n).join('')}</details>` : '');
  $('stServices').innerHTML = d.services.length
    ? partLegend + fold(d.services.map((s, i) => {
        const own = Math.max(0, s.avg - s.sqlAvg - s.apiAvg);
        const seg = [[s.sqlAvg, C.blue], [s.apiAvg, C.orange], [own, GRAY]].filter(([v]) => v > 0);
        const bar = `<div class="trk"><div class="stack" style="width:${Math.max(1, (s.total / top) * 100)}%">${seg.map(([v, c]) => `<i style="flex:${v};background:${c}"></i>`).join('')}</div></div>`;
        const sub = `${s.count}번 호출 · 한 번에 평균 ${fmtMs(s.avg)}${s.errors ? ` · <span class="st critical">✕ 실패 ${s.errors}건</span>` : ' · 실패 없음'}`;
        const body = `<div class="facts">${fact('호출 수', s.count + '번') + fact('평균', fmtMs(s.avg)) + fact('대부분의 요청 (95%)이 이 안에 끝남', fmtMs(s.p95)) + fact('가장 느렸던 요청', fmtMs(s.max)) + fact('그중 DB 쿼리 평균', fmtMs(s.sqlAvg)) + fact('그중 외부 호출 평균', fmtMs(s.apiAvg)) + fact('실패', s.errors + '건')}</div><div><button class="btn" type="button" data-svc="${esc(s.service)}">이 기능의 요청 보기 →</button></div>`;
        return rk(i + 1, esc(s.service), bar, sub, Math.round((s.total / sumAll) * 100) + '%', '전체 시간 중', body);
      }), 6, '기능')
    : '<div class="empty">집계할 요청이 없습니다</div>';
  const qTop = Math.max(1, ...d.sqls.map((q) => q.total));
  $('stSqls').innerHTML = d.sqls.length
    ? fold(d.sqls.map((q, i) => {
        const bar = `<div class="trk"><div class="stack" style="width:${Math.max(1, (q.total / qTop) * 100)}%"><i style="flex:1;background:${C.blue}"></i></div></div>`;
        const sub = `${q.count}번 실행 · 한 번에 평균 ${fmtMs(q.avg)} · 가장 느릴 때 ${fmtMs(q.max)}${q.target ? ` · ${esc(q.target)}` : ''}`;
        return rk(i + 1, esc(q.sql), bar, sub, fmtMs(q.total), '모두 합친 시간', `<div class="note">SQL 전체 (값이 들어갈 자리는 ?로 가림)</div><pre class="sqlfull" style="margin:0">${esc(q.sql)}</pre>`);
      }), 6, 'SQL')
    : '<div class="empty">기록된 SQL이 없습니다</div>';
  const eTop = Math.max(1, ...d.errors.map((e) => e.count));
  $('errTypes').innerHTML = d.errors.length
    ? d.errors.map((e, i) => {
        const bar = `<div class="trk"><div class="stack" style="width:${Math.max(1, (e.count / eTop) * 100)}%"><i style="flex:1;background:${C.crit}"></i></div></div>`;
        const sub = `${e.at ? `난 곳 <span class="mono">${esc(e.at)}</span> · ` : ''}마지막 발생 ${fmtTime(e.last)} · ${e.services > 1 ? `기능 ${e.services}곳에서 발생` : `난 기능 <span class="mono">${esc(e.service)}</span>`}${e.variants > 1 ? ` · 값만 다른 메시지 ${e.variants}가지를 하나로 묶음` : ''}`;
        const body = `<div class="facts">${fact('발생', e.count + '건') + fact('처음', fmtStamp(e.first)) + fact('마지막', fmtStamp(e.last)) + fact('난 곳', e.at ? esc(e.at) : '스택 없음')}</div><div class="note">가장 최근 메시지${e.variants > 1 ? ' (숫자·이름 같은 값만 다른 것은 같은 에러로 묶었습니다)' : ''}</div><pre class="sqlfull" style="margin:0">${esc(e.message)}</pre><div><button class="btn" type="button" data-errkey="${esc(e.key)}" data-errtitle="${esc(e.title)}">이 에러가 난 요청 보기 →</button></div>`;
        return rk(i + 1, esc(e.title), bar, sub, e.count + '건', `실패의 ${Math.round((e.count / Math.max(1, es)) * 100)}%`, body, false);
      }).join('')
    : '<div class="empty">선택한 기간에 에러가 없습니다</div>';
}
$('stServices').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-svc]');
  if (!b) return;
  pendingService = b.dataset.svc;
  $('fMin').value = 0; $('fErr').checked = false;
  go('app', cur.name, 'tx');
});
$('errTypes').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-errkey]');
  if (!b) return;
  errFilter = { key: b.dataset.errkey, title: b.dataset.errtitle };
  pendingErr = true;
  $('fMin').value = 0; $('fErr').checked = true; $('fService').value = '';
  go('app', cur.name, 'tx');
});
$('stRefresh').addEventListener('click', loadStats);

function renderErrList() {
  if (!showing('app-err')) return;
  const all = A().tx.filter((p) => p[3]);
  listView('errList', all, '최근 10분 동안 실패한 요청이 없습니다', 'recent');
  // 최근 10분을 30초씩 나눠 실패 수를 센다
  const now = Date.now(), step = 30000, n = 20;
  const end = Math.ceil(now / step) * step;
  const cnt = new Array(n).fill(0);
  for (const p of all) { const i = n - 1 - Math.floor((end - p[1]) / step); if (i >= 0 && i < n) cnt[i]++; }
  const max = Math.max(1, ...cnt);
  const peak = cnt.indexOf(Math.max(...cnt));
  $('errHist').innerHTML =
    `<div class="hist">${cnt.map((c, i) => `<i class="${c ? '' : 'z'}" style="height:${c ? Math.max(6, (c / max) * 100) : 2}%" title="${fmtTime(end - (n - i) * step)} ~ ${fmtTime(end - (n - 1 - i) * step)} · 실패 ${c}건"></i>`).join('')}</div>` +
    `<div class="legend" style="justify-content:space-between"><span>${fmtTime(end - n * step).slice(0, 5)}</span><span>${all.length ? `가장 많이 난 때: ${fmtTime(end - (n - peak) * step).slice(0, 5)} 무렵 (30초 동안 ${cnt[peak]}건) · 막대에 마우스를 올리면 시각과 건수가 나옵니다` : '실패한 요청 없음'}</span><span>지금</span></div>`;
}

// 서버맵
function renderTopology() {
  if (!showing('app-map')) return;
  const edges = A().topology;
  const svg = $('topo');
  if (!edges.length) { svg.innerHTML = `<text x="320" y="125" text-anchor="middle" class="el">호출 데이터 수집 중…</text>`; return; }
  const level = new Map([['사용자', 0]]);
  for (let pass = 0; pass < 4; pass++) for (const e of edges) if (level.has(e.from) && !level.has(e.to)) level.set(e.to, level.get(e.from) + 1);
  const cols = [];
  for (const [n, l] of level) (cols[l] = cols[l] || []).push(n);
  const NW = 128, NH = 44, W = 640, H = 250;
  const pos = new Map();
  cols.forEach((names, l) => {
    const x = cols.length === 1 ? W / 2 : 24 + NW / 2 + (l * (W - 48 - NW)) / (cols.length - 1);
    names.forEach((n, i) => pos.set(n, { x, y: (H * (i + 1)) / (names.length + 1) }));
  });
  const kindOf = new Map(edges.map((e) => [e.to, e.kind]));
  const LABEL = { http: '애플리케이션', sql: '데이터베이스', api: '외부 API' };
  let out = '';
  for (const e of edges) {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) continue;
    const bad = e.errRate >= 10;
    const x1 = a.x + NW / 2, x2 = b.x - NW / 2;
    const mx = (x1 + x2) / 2, my = (a.y + b.y) / 2;
    out += `<line x1="${x1}" y1="${a.y}" x2="${x2 - 6}" y2="${b.y}" stroke="${bad ? C.crit : C.axis}" stroke-width="${Math.min(5, 1.5 + e.perSec / 8)}"/>`;
    out += `<path d="M${x2} ${b.y} l-8 -4 v8 z" fill="${bad ? C.crit : C.axis}"/>`;
    out += `<text x="${mx}" y="${my - 16}" text-anchor="middle" class="el">${e.perSec.toFixed(1)}/s · ${fmtMs(e.avg)}</text>`;
    if (e.errRate >= 0.05) out += `<text x="${mx}" y="${my - 3}" text-anchor="middle" class="el" style="fill:${bad ? C.crit : C.ink2}">${bad ? '✕ ' : ''}에러 ${e.errRate.toFixed(1)}%</text>`;
  }
  for (const [n, p] of pos) {
    const kind = n === '사용자' ? '요청 발생' : LABEL[kindOf.get(n)] || '';
    out += `<rect x="${p.x - NW / 2}" y="${p.y - NH / 2}" width="${NW}" height="${NH}" rx="8" fill="#222" stroke="${C.axis}"/>`;
    out += `<text x="${p.x}" y="${p.y - 3}" text-anchor="middle" font-weight="600">${esc(n)}</text>`;
    out += `<text x="${p.x}" y="${p.y + 13}" text-anchor="middle" class="el">${esc(kind)}</text>`;
  }
  svg.innerHTML = out;
}

// ====================================================================
// 서버
// ====================================================================
const svLast = () => SV().samples[SV().samples.length - 1];
const diskMax = (s) => (s.disks.length ? Math.max(...s.disks.map((d) => (d.used / d.total) * 100)) : 0);

function renderServer() {
  const sv = svLast();
  if (showing('server-dash')) {
    $('sKpis').innerHTML = pastTiles('server') || (sv
      ? kpiTiles([
          ['CPU 사용률', sv.cpu.toFixed(0), '%', `${sv.cpuCount || sv.cores.length}코어 · ${ruleText('server', 'cpu', '%')}`, over(sv.cpu, rule('server', 'cpu'))],
          ['메모리 사용률', ((sv.memUsed / sv.memTotal) * 100).toFixed(0), '%', `${fmtBytes(sv.memUsed)} / ${fmtBytes(sv.memTotal)} · ${ruleText('server', 'mem', '%')}`, over((sv.memUsed / sv.memTotal) * 100, rule('server', 'mem'))],
          ['디스크 사용률', sv.disks.length ? diskMax(sv).toFixed(0) : '–', '%', sv.disks.length ? `가장 많이 찬 디스크 · ${ruleText('server', 'disk', '%')}` : '', sv.disks.length ? over(diskMax(sv), rule('server', 'disk'), 'critical') : undefined],
          ['네트워크 수신', fmtBytes(sv.netRx), '/s', ''],
          ['네트워크 송신', fmtBytes(sv.netTx), '/s', ''],
          ...(gpuUtil(sv) != null
            ? [
                ['GPU 사용률', gpuUtil(sv).toFixed(0), '%', `${esc(sv.gpu[0].name || 'GPU').replace(/^NVIDIA GeForce /, '')}${gpuTemp(sv) != null ? ` · ${gpuTemp(sv).toFixed(0)}℃` : ''}`, ruleOn('server', 'gpu') ? over(gpuUtil(sv), rule('server', 'gpu')) : gpuTemp(sv) != null && ruleOn('server', 'gpuTemp') ? over(gpuTemp(sv), rule('server', 'gpuTemp')) : undefined],
                ...(gpuMemPct(sv) != null ? [['GPU 메모리', gpuMemPct(sv).toFixed(0), '%', `${fmtBytes(sv.gpu[0].memUsed)} / ${fmtBytes(sv.gpu[0].memTotal)} · ${ruleText('server', 'gpuMem', '%')}`, over(gpuMemPct(sv), rule('server', 'gpuMem'))]] : []),
              ]
            : [['운영체제', sv.os || '–', '', '']]),
        ])
      : kpiTiles([['서버', '대기 중', '', '에이전트의 데이터를 기다리는 중']]));
    const hasGpu = gpuUtil(sv) != null;
    if (($('gpuBlock').style.display !== 'none') !== hasGpu) { $('gpuBlock').style.display = hasGpu ? '' : 'none'; setTimeout(redraw, 30); }
    if (hasGpu) {
      $('gpuFacts').innerHTML = `<table><thead><tr><th>이름</th><th style="width:22%">사용률</th><th style="width:26%">메모리</th><th class="num">온도</th><th class="num">전력</th><th class="num">팬</th></tr></thead><tbody>${sv.gpu
        .map((g) => `<tr><td>${esc(g.name || 'GPU')}</td><td>${miniBar(g.util || 0)}</td><td>${g.memTotal ? `${miniBar((g.memUsed / g.memTotal) * 100)} <span class="note">${fmtBytes(g.memUsed)} / ${fmtBytes(g.memTotal)}</span>` : fmtBytes(g.memUsed)}</td><td class="num">${g.temp != null ? g.temp.toFixed(0) + '℃' : '–'}</td><td class="num">${g.power != null ? g.power.toFixed(0) + 'W' : '–'}</td><td class="num">${g.fan != null ? g.fan.toFixed(0) + '%' : '–'}</td></tr>`)
        .join('')}</tbody></table>`;
    }
    const cores = sv ? sv.cores : [];
    $('coresPanel').style.display = cores.length ? '' : 'none';
    $('cores').innerHTML = cores.map((c) => `<div style="height:${Math.max(2, c)}%" title="${c}%"></div>`).join('');
  }
  if (showing('server-dash')) renderServerExtra(sv);
  if (showing('server-disk')) {
    $('meters').innerHTML = sv && sv.disks.length
      ? sv.disks.map((d) => `<div class="meter"><span>${esc(d.name)}</span><div class="track"><div class="fill" style="width:${Math.min(100, (d.used / d.total) * 100)}%"></div></div><span class="t">${fmtBytes(d.used)} / ${fmtBytes(d.total)} (${((d.used / d.total) * 100).toFixed(0)}%)</span></div>`).join('')
      : '<div class="empty">디스크 정보 없음</div>';
  }
}
function renderProcs() {
  if (!showing('server-proc')) return;
  const list = SV().procs.list || [];
  const sv = svLast();
  const memTotal = sv ? sv.memTotal : 0;
  const cpuMax = Math.max(1, ...list.map((p) => p.cpu));
  const memMax = Math.max(1, ...list.map((p) => p.mem));
  const bar = (v, max, text) => `<div class="mini" style="grid-template-columns:1fr 64px"><div class="track"><div class="fill" style="width:${Math.min(100, (v / max) * 100)}%"></div></div><span>${text}</span></div>`;
  const byMem = [...list].sort((a, b) => b.mem - a.mem)[0];
  const hasGpu = gpuUtil(sv) != null && list.some((p) => p.gpu != null);
  const byGpu = hasGpu ? [...list].sort((a, b) => (b.gpu || 0) - (a.gpu || 0))[0] : null;
  $('procVerdict').innerHTML = list.length
    ? `CPU를 가장 많이 쓰는 프로그램은 <b>${esc(list[0].name)}</b> (${list[0].cpu.toFixed(1)}%)이고, 메모리를 가장 많이 쓰는 프로그램은 <b>${esc(byMem.name)}</b> (${fmtBytes(byMem.mem)}${memTotal ? `, 전체의 ${((byMem.mem / memTotal) * 100).toFixed(0)}%` : ''})입니다.${byGpu && byGpu.gpu >= 1 ? ` GPU는 <b>${esc(byGpu.name)}</b>이(가) ${byGpu.gpu.toFixed(0)}% 쓰고 있습니다.` : ''}`
    : '';
  $('procs').innerHTML = list.length
    ? `<table><thead><tr><th>프로그램 (프로세스)</th><th class="num">실행 개수</th><th style="width:${hasGpu ? 22 : 28}%">CPU 사용</th><th style="width:${hasGpu ? 22 : 28}%">메모리 사용</th>${hasGpu ? '<th style="width:22%" title="30초마다 갱신">GPU 사용</th>' : ''}</tr></thead><tbody>${list
        .map((p) => `<tr><td>${esc(p.name)}</td><td class="num">${p.count}</td><td>${bar(p.cpu, cpuMax, p.cpu.toFixed(1) + '%')}</td><td>${bar(p.mem, memMax, fmtBytes(p.mem))}</td>${hasGpu ? `<td>${(p.gpu || 0) >= 0.5 ? bar(p.gpu, 100, p.gpu.toFixed(0) + '%') : '<span class="note">–</span>'}</td>` : ''}</tr>`)
        .join('')}</tbody></table>`
    : '<div class="empty">프로세스 정보 수집 중…</div>';
}

// ---------- 프로세스 · 포트 감시 ----------
const procKey = (s) => String(s).toLowerCase().replace(/\.exe$/, '');
// true = 떠 있음, false = 없음, null = 아직 판단할 정보가 없음
function watchHit(w, p) {
  if (!p) return null;
  if (w.kind === 'port') return Array.isArray(p.ports) ? p.ports.includes(Number(w.value)) : null;
  if (!p.names) return null;
  const key = procKey(w.value);
  if (Object.keys(p.names).some((n) => procKey(n) === key)) return true;
  return (p.cmds || []).some((c) => c.toLowerCase().includes(String(w.value).toLowerCase()));
}
let watchSig = '';
function renderWatch() {
  if (!showing('server-watch')) return;
  const p = SV().procs || {};
  const mine = WATCHES.filter((w) => w.server === cur.name);
  const st = mine.map((w) => ({ w, hit: watchHit(w, p) }));
  const bad = st.filter((x) => x.hit === false);
  const old = p.list && p.list.length && !p.names;
  $('watchVerdict').innerHTML = old
    ? '이 서버의 에이전트가 프로그램·포트 목록을 보내지 않습니다. 에이전트를 최신 버전으로 바꾸면 감시가 시작됩니다.'
    : !mine.length
      ? '아직 감시하는 것이 없습니다. 꼭 떠 있어야 하는 프로그램이나 포트를 아래에서 추가하세요.'
      : bad.length
        ? `<span class="st critical">✕ 문제</span> 감시 중인 ${mine.length}개 가운데 <b>${bad.length}개</b>가 꺼져 있습니다: ${bad.map((x) => `<b>${esc(x.w.kind === 'port' ? '포트 ' + x.w.value : x.w.value)}</b>`).join(', ')}`
        : `<span class="st ok">✓ 정상</span> 감시 중인 <b>${mine.length}개</b>가 모두 떠 있습니다.`;
  const count = (w) => { const k = procKey(w.value); const n = Object.entries(p.names || {}).filter(([name]) => procKey(name) === k).reduce((s, [, c]) => s + c, 0); return n ? `${n}개 실행 중` : '실행 중 (명령줄에서 찾음)'; };
  const sig = JSON.stringify([cur.name, st.map((x) => [x.w.id, x.hit, x.w.kind === 'proc' && x.hit ? count(x.w) : ''])]);
  if (sig !== watchSig || !$('watchList').firstChild) {
    watchSig = sig;
    $('watchList').innerHTML = mine.length
      ? `<table><thead><tr><th class="fit">상태</th><th class="fit">종류</th><th>대상</th><th>지금</th><th class="fit"></th></tr></thead><tbody>${st
          .map(({ w, hit }) => `<tr><td class="fit">${hit === null ? '<span class="st off">… 확인 중</span>' : hit ? '<span class="st ok">✓ 정상</span>' : '<span class="st critical">✕ 꺼짐</span>'}</td><td class="fit">${w.kind === 'port' ? '포트' : '프로그램'}</td><td class="mono">${esc(w.value)}</td><td>${hit === null ? '<span class="note">에이전트의 다음 보고를 기다리는 중</span>' : w.kind === 'port' ? (hit ? '열려 있음 (접속을 받는 중)' : '<b>닫혀 있음</b> — 이 포트로 받는 프로그램이 없습니다') : hit ? count(w) : '<b>실행 중인 프로그램이 없습니다</b>'}</td><td class="fit"><button class="chip" type="button" data-unwatch="${esc(w.id)}">감시 해제</button></td></tr>`)
          .join('')}</tbody></table>`
      : '<div class="empty">감시 중인 프로그램·포트가 없습니다</div>';
  }
  // 추가 양식: 지금 실행 중인 것을 후보로 보여 준다
  const kind = $('watchKind').value;
  const watched = new Set(mine.filter((w) => w.kind === kind).map((w) => w.value.toLowerCase()));
  const options = kind === 'port' ? (p.ports || []).map(String) : [...(p.cmds || []), ...Object.keys(p.names || {}).sort((a, b) => a.localeCompare(b))];
  const optSig = kind + ':' + options.join(',') + ':' + [...watched].join(',');
  if ($('watchOptions').dataset.sig !== optSig) {
    $('watchOptions').dataset.sig = optSig;
    $('watchLabel').textContent = kind === 'port' ? '포트 번호' : '프로그램 이름';
    $('watchValue').placeholder = kind === 'port' ? '예: 5432' : p.cmds ? '예: nginx 또는 명령줄의 일부 (shop-api.js)' : '예: nginx';
    $('watchOptions').innerHTML = options.map((o) => `<option value="${esc(o)}">`).join('');
    const pick = kind === 'port' ? options : p.cmds && p.cmds.length ? p.cmds : (p.list || []).map((x) => x.name);
    $('watchHint').textContent = !options.length ? '' : kind === 'port' ? `지금 열려 있는 포트 ${options.length}개 — 눌러서 고를 수 있습니다` : `지금 실행 중인 프로그램 ${p.cmds && p.cmds.length ? p.cmds.length + "개 (명령줄)" : options.length + "종류"} — 눌러서 고를 수 있습니다`;
    $('watchPick').innerHTML = pick.filter((o) => !watched.has(String(o).toLowerCase())).slice(0, 24).map((o) => `<button class="chip" type="button" data-pick="${esc(o)}">${esc(o)}</button>`).join('');
  }
}
$('watchKind').addEventListener('change', () => { $('watchValue').value = ''; $('watchMsg').textContent = ''; renderWatch(); });
$('watchPick').addEventListener('click', (e) => { const b = e.target.closest('[data-pick]'); if (b) { $('watchValue').value = b.dataset.pick; $('watchValue').focus(); } });
$('watchForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await postJson('/api/watches', { server: cur.name, kind: $('watchKind').value, value: $('watchValue').value });
  $('watchMsg').textContent = r.ok ? '추가했습니다' : r.error || '추가하지 못했습니다';
  if (r.ok) { $('watchValue').value = ''; await loadRules(); $('watchOptions').dataset.sig = ''; renderWatch(); renderSide(); }
});
$('watchList').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-unwatch]');
  if (!b) return;
  await postJson('/api/watches/' + encodeURIComponent(b.dataset.unwatch), {}, 'DELETE');
  await loadRules(); $('watchOptions').dataset.sig = ''; renderWatch(); renderSide();
});

// ====================================================================
// 게임
// ====================================================================
const fmtPos = (p) => `(${p.x.toFixed(0)}, ${p.y.toFixed(0)}, ${p.z.toFixed(0)})`;

function renderGameKpis() {
  if (!showing('game-dash')) return;
  const now = Date.now();
  const gm = G();
  const last = gm.series[gm.series.length - 1];
  if (!last || now - last.t > 5000) {
    $('gKpis').innerHTML = kpiTiles([['게임', '대기 중', '', last ? `마지막 수신 ${fmtTime(last.t)}` : '플레이를 시작하면 연결됩니다']]);
    return;
  }
  const s5 = gm.series.filter((s) => s.t >= now - 5000);
  const s60 = gm.series.filter((s) => s.t >= now - 60000);
  const mean = (k) => s5.reduce((a, s) => a + s[k], 0) / s5.length;
  $('gKpis').innerHTML = kpiTiles([
    ['FPS (초당 화면 수)', mean('fps').toFixed(0), '', `최근 5초 평균 · 높을수록 부드러움 · ${ruleText('game', 'fps', '')}`, mean('fps') < rule('game', 'fps') ? 'warning' : 'ok'],
    ['평균 프레임 시간', mean('avg').toFixed(1), 'ms', '최근 5초'],
    ['최악 프레임', Math.max(...s5.map((s) => s.worst)).toFixed(0), 'ms', '최근 5초'],
    ['끊김', gm.spikes.filter((p) => p.t >= now - 60000).length, '회', `최근 1분 · ${SPIKE_MS}ms 이상`],
    ['관리 힙', last.managedMb.toFixed(0), 'MB', `전체 할당 ${last.totalMb.toFixed(0)} MB`],
    ['GC', s60.reduce((a, s) => a + s.gc, 0), '회', '최근 1분'],
    ['현재 씬', last.scene, '', `위치 ${fmtPos(last)}${last.maxHealth ? ` · 체력 ${last.health}/${last.maxHealth}` : ''}`],
  ]);
}

// 프레임 시간 분포
const gFrames = { cv: $('gFrames'), geo: null };
function drawGameFrames() {
  const { g, w, h } = fit(gFrames.cv);
  if (!w) return;
  const now = Date.now();
  const box = { L: 46, T: 10, R: 10, B: 20, w, h };
  const pts = G().frames.filter((p) => p[0] >= now - WINDOW);
  let maxMs = 50;
  for (const p of pts) if (p[1] > maxMs) maxMs = p[1];
  const yMax = Math.min(niceCeil(maxMs), 500); // 0.5초 초과는 맨 위에 붙여 그린다
  const X = (t) => box.L + ((t - (now - WINDOW)) / WINDOW) * (w - box.L - box.R);
  const Y = (v) => box.T + (1 - Math.min(v, yMax) / yMax) * (h - box.T - box.B);
  gFrames.geo = { pts, X, Y };
  drawFrame(g, box, now, yMax, (v) => `${v}ms`);
  g.setLineDash([4, 4]);
  g.strokeStyle = C.axis;
  for (const ref of [16.7, 33.3]) {
    if (ref > yMax) continue;
    const y = Math.round(Y(ref)) + 0.5;
    g.beginPath(); g.moveTo(box.L, y); g.lineTo(w - box.R, y); g.stroke();
  }
  g.setLineDash([]);
  g.fillStyle = 'rgba(51,140,237,0.7)';
  for (const p of pts) if (p[1] < SPIKE_MS) g.fillRect(X(p[0]) - 1, Y(p[1]) - 1, 2, 2);
  g.strokeStyle = C.crit;
  g.lineWidth = 2;
  g.beginPath();
  for (const p of pts) {
    if (p[1] < SPIKE_MS) continue;
    const x = X(p[0]), y = Y(p[1]);
    g.moveTo(x - 3.5, y - 3.5); g.lineTo(x + 3.5, y + 3.5);
    g.moveTo(x + 3.5, y - 3.5); g.lineTo(x - 3.5, y + 3.5);
  }
  g.stroke();
}
gFrames.cv.addEventListener('mousemove', (e) => {
  const geo = gFrames.geo;
  if (!geo) return;
  let best = null, bd = 100;
  for (const p of geo.pts) {
    const d = (geo.X(p[0]) - e.offsetX) ** 2 + (geo.Y(p[1]) - e.offsetY) ** 2;
    if (d <= bd) { bd = d; best = p; }
  }
  if (!best) return hideTip();
  showTip(e, `<span class="k">${fmtTime(best[0])}</span><br><b>${best[1].toFixed(1)}ms</b>${best[1] >= SPIKE_MS ? ` · <span style="color:${C.crit}">✕ 끊김</span>` : ''}`);
});
gFrames.cv.addEventListener('mouseleave', hideTip);

// 끊김 위치 (위에서 본 지도: x-z 평면)
const gMap = { cv: $('gMap'), marks: [] };
function drawGameMap() {
  const { g, w, h } = fit(gMap.cv);
  if (!w) return;
  const now = Date.now();
  const gm = G();
  const last = gm.series[gm.series.length - 1];
  gMap.marks = [];
  if (!last) {
    g.fillStyle = C.ink2; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('게임 데이터 대기 중', w / 2, h / 2);
    return;
  }
  const trail = gm.series.filter((s) => s.t >= now - WINDOW && s.scene === last.scene);
  const spikes = gm.spikes.filter((p) => p.t >= now - WINDOW && p.scene === last.scene);
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const p of [...trail, ...spikes, last]) {
    x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
    z0 = Math.min(z0, p.z); z1 = Math.max(z1, p.z);
  }
  const span = Math.max(x1 - x0, z1 - z0, 40); // 최소 40m 범위
  const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
  const scale = (Math.min(w, h) - 44) / span;
  const X = (x) => w / 2 + (x - cx) * scale;
  const Y = (z) => h / 2 - (z - cz) * scale; // 북쪽(+z)이 위
  const bar = niceCeil(span / 5);
  g.strokeStyle = C.axis; g.lineWidth = 1;
  g.beginPath(); g.moveTo(12, h - 12.5); g.lineTo(12 + bar * scale, h - 12.5); g.stroke();
  g.fillStyle = C.ink2; g.textAlign = 'left'; g.textBaseline = 'bottom';
  g.fillText(`${bar}m`, 12, h - 16);
  g.strokeStyle = C.ink2; g.lineWidth = 1.5; g.lineJoin = 'round';
  g.beginPath();
  trail.forEach((p, i) => (i ? g.lineTo(X(p.x), Y(p.z)) : g.moveTo(X(p.x), Y(p.z))));
  g.stroke();
  g.strokeStyle = C.crit; g.lineWidth = 2;
  g.beginPath();
  for (const p of spikes) {
    const x = X(p.x), y = Y(p.z);
    gMap.marks.push({ x, y, p });
    g.moveTo(x - 4, y - 4); g.lineTo(x + 4, y + 4);
    g.moveTo(x + 4, y - 4); g.lineTo(x - 4, y + 4);
  }
  g.stroke();
  g.fillStyle = C.good; g.strokeStyle = C.surface; g.lineWidth = 2;
  g.beginPath(); g.arc(X(last.x), Y(last.z), 5, 0, 7); g.fill(); g.stroke();
}
gMap.cv.addEventListener('mousemove', (e) => {
  let best = null, bd = 144;
  for (const m of gMap.marks) {
    const d = (m.x - e.offsetX) ** 2 + (m.y - e.offsetY) ** 2;
    if (d <= bd) { bd = d; best = m.p; }
  }
  if (!best) return hideTip();
  showTip(e, `<span class="k">${fmtTime(best.t)}</span> · <b>${best.ms.toFixed(0)}ms</b><br><span class="k">위치</span> ${fmtPos(best)}`);
});
gMap.cv.addEventListener('mouseleave', hideTip);

const SPAN_KIND = { scene: '씬 로딩', fight: '전투', boss: '보스전' };
function renderGameLists() {
  const gm = G();
  if (showing('game-span')) {
    const spans = [...gm.spans].reverse().slice(0, 150);
    $('gSpans').innerHTML = spans.length
      ? `<table><thead><tr><th class="fit">시각</th><th class="fit">종류</th><th>이름</th><th>내용</th><th class="num">소요</th></tr></thead><tbody>${spans
          .map((s) => `<tr><td class="fit">${fmtTime(s.end)}</td><td class="fit">${esc(SPAN_KIND[s.kind] || s.kind)}</td><td>${esc(s.name)}</td><td title="${esc(s.detail)}">${esc(s.detail)}</td><td class="num">${fmtMs(s.ms)}</td></tr>`)
          .join('')}</tbody></table>`
      : '<div class="empty">기록된 구간 없음</div>';
  }
  if (showing('game-spike')) {
    const spikes = [...gm.spikes].reverse().slice(0, 150);
    $('gSpikes').innerHTML = spikes.length
      ? `<table><thead><tr><th class="fit">시각</th><th>씬</th><th>위치</th><th class="num">프레임</th></tr></thead><tbody>${spikes
          .map((p) => `<tr><td class="fit">${fmtTime(p.t)}</td><td>${esc(p.scene)}</td><td>${fmtPos(p)}</td><td class="num">${p.ms.toFixed(0)}ms</td></tr>`)
          .join('')}</tbody></table>`
      : '<div class="empty">끊김 없음</div>';
  }
  if (showing('game-log')) {
    const rows = [...gm.logs.map((l) => ({ t: l.t, log: l })), ...gm.notes.map((n) => ({ t: n.t, note: n }))].sort((a, b) => b.t - a.t).slice(0, 150);
    $('gLogs').innerHTML = rows.length
      ? rows.map((r) =>
          r.log
            ? `<details class="log"><summary><time class="note">${fmtTime(r.t)}</time><span class="st ${r.log.level === 'Exception' ? 'critical' : 'serious'}">${r.log.level === 'Exception' ? '✕ 예외' : '▲ 에러'}</span><span>${esc(r.log.msg)}</span></summary><pre>${esc(r.log.msg)}\n${esc(r.log.stack)}</pre></details>`
            : `<div class="gnote"><time class="note">${fmtTime(r.t)}</time><span class="note">${esc(r.note.kind)}</span><span>${esc(r.note.text)}</span></div>`,
        ).join('')
      : '<div class="empty">에러 로그와 이벤트 없음</div>';
  }
}

// ====================================================================
// 공통: 이벤트, 대상 추가
// ====================================================================
const LEVEL = { ok: ['✓', '해소'], warning: ['▲', '주의'], serious: ['▲', '경고'], critical: ['✕', '심각'] };
function renderEvents() {
  if (!showing('events')) return;
  const list = [...D.events].reverse().slice(0, 200);
  $('events').innerHTML = list.length
    ? `<table><thead><tr><th class="fit">시각</th><th class="fit">등급</th><th class="fit">대상</th><th>내용</th><th>상세</th></tr></thead><tbody>${list
        .map((e) => {
          const [icon, label] = LEVEL[e.level] || LEVEL.warning;
          const tg = e.target ? `<button class="chip" data-go="${esc(e.target.kind)}/${esc(e.target.name)}">${esc(KIND[e.target.kind] || '')} · ${esc(e.target.name)}</button>` : '';
          return `<tr><td class="fit">${fmtTime(e.t)}</td><td class="fit"><span class="st ${esc(e.level)}">${icon} ${label}</span></td><td class="fit">${tg}</td><td>${esc(e.title)}</td><td title="${esc(e.detail)}">${esc(e.detail)}</td></tr>`;
        })
        .join('')}</tbody></table>`
    : '<div class="empty">발생한 이벤트 없음</div>';
}
$('events').addEventListener('mousedown', (e) => {
  const b = e.target.closest('button[data-go]');
  if (!b) return;
  const [kind, ...rest] = b.dataset.go.split('/');
  go(kind, rest.join('/'));
});

let project = null;
let addKind = 'server';
function renderAdd() {
  if (!showing('add')) return;
  document.querySelectorAll('button[data-add]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.add === addKind));
  const p = project || { port: 7700, key: '(수집 서버에서 읽는 중)', external: false };
  const url = `${p.tls ? 'https' : 'http'}://<수집 서버 주소>:${p.port}`;
  const ext = p.external
    ? ''
    : `<p class="note">지금 수집 서버는 이 PC 안에서만 데이터를 받습니다. 다른 서버에서 보내려면 <span class="mono">collector/project.json</span> 에 <span class="mono">"host": "0.0.0.0"</span> 을 넣고 수집 서버를 다시 띄워야 합니다. 같은 PC에서 보내는 경우는 지금 그대로 됩니다.</p>`
    + (p.tls
      ? '<p class="note">수집 서버가 HTTPS 로 떠 있습니다. 자체 서명 인증서라면 에이전트를 둘 서버에 인증서 파일(<span class="mono">collector/data/tls/server.crt</span>)을 복사하고 환경 변수 <span class="mono">WATCHING_CA</span> 로 그 경로를 알려 줘야 합니다. 아래 한 줄 설치 명령은 공인 인증서일 때만 그대로 됩니다.</p>'
      : '<p class="note">지금은 암호화 없이(HTTP) 받습니다. 다른 서버에서 보낼 때 암호화하려면 <span class="mono">node collector/make-cert.js</span> 로 인증서를 만들고 <span class="mono">project.json</span> 에 <span class="mono">"tls": true</span> 를 넣은 뒤 다시 띄웁니다.</p>');
  const done = '<li>데이터가 들어오기 시작하면 왼쪽 목록에 저절로 나타납니다. 화면에서 따로 등록할 것은 없습니다.</li>';
  const guides = {
    server:
      `<h2>서버 추가 <span class="note">명령 한 줄로 설치하고 서비스로 등록합니다 · Node.js 20 이상이 설치되어 있어야 합니다</span></h2>` +
      `<p><b>리눅스</b> — 서비스(systemd)로 등록되어 재부팅 후에도 자동으로 뜹니다.</p><pre>${esc(p.tls && p.selfSigned
        ? `curl -fsSLk ${url}/install/ca.crt -o /tmp/watching-ca.pem && echo "${p.caSha256}  /tmp/watching-ca.pem" | sha256sum -c - && curl -fsSL --cacert /tmp/watching-ca.pem -H "x-watching-key: ${p.key}" ${url}/install.sh | sudo sh -s -- --key ${p.key} --ca /tmp/watching-ca.pem`
        : `curl -fsSL -H "x-watching-key: ${p.key}" ${url}/install.sh | sudo sh -s -- --key ${p.key}`)}</pre>` +
      (p.tls && p.selfSigned ? '<p class="note">수집 서버가 자체 서명 인증서를 쓰고 있어, 위 명령은 먼저 인증서를 받아 이 화면에 적힌 확인값과 같은지 검사한 다음(다르면 거기서 멈춥니다) 그 인증서로만 암호화 연결을 맺습니다.</p>' : '') +
      '<p class="note">Node.js 가 없는 서버라면 명령 끝에 <span class="mono">--install-node</span> 를 붙이세요. nodejs.org 에서 받아 설치 폴더 안에만 둡니다 (x64 · arm64, glibc 리눅스).</p>' +
      `<p><b>윈도우</b> — 관리자 권한 PowerShell에서 실행합니다. 시작 작업으로 등록되어 부팅할 때 자동으로 뜹니다.</p><pre>${esc(`$k = '${p.key}'; & ([scriptblock]::Create((iwr ${url}/install.ps1 -Headers @{'x-watching-key'=$k} -UseBasicParsing).Content)) -Key $k`)}</pre>` +
      `<ol><li>서버 이름을 정하려면 끝에 <span class="mono">--name 이름</span> (윈도우는 <span class="mono">-Name 이름</span>)을 붙입니다. 생략하면 호스트 이름을 씁니다.</li>` +
      `<li>수집 서버에 새 에이전트가 올라오면 스스로 교체하게 하려면 <span class="mono">--auto-update</span> (윈도우는 <span class="mono">-AutoUpdate</span>)를 붙입니다. 기본은 꺼져 있습니다.</li>` +
      `<li>삭제는 같은 명령 끝에 <span class="mono">--uninstall</span> (윈도우는 <span class="mono">-Uninstall</span>)입니다.</li>${done}</ol>${ext}`,
    app:
      `<h2>애플리케이션 추가 <span class="note">지금은 Node.js 애플리케이션만 지원합니다</span></h2>` +
      `<p><b>방법 1 · 자동 부착 (코드 수정 없음)</b> — HTTP 요청, PostgreSQL 쿼리(pg), fetch 외부 호출을 자동으로 추적합니다.</p><ol>` +
      `<li><span class="mono">agent/auto.js</span> 와 <span class="mono">agent/tracer.js</span> 를 애플리케이션 서버로 복사합니다.</li>` +
      `<li>실행 명령에 옵션 하나를 추가합니다.<pre>${esc(`WATCHING_APP=<애플리케이션 이름> WATCHING_URL=${url} WATCHING_KEY=${p.key} \\\n  node --require ./auto.js app.js`)}</pre></li></ol>` +
      `<p><b>방법 2 · 직접 표시</b> — 자동으로 잡히지 않는 구간을 코드에서 직접 감쌉니다.</p><ol>` +
      `<li><span class="mono">agent/tracer.js</span> 파일을 애플리케이션 프로젝트로 복사합니다.</li>` +
      `<li>시작할 때 트레이서를 만듭니다. <span class="mono">agent</span> 에 적은 이름이 왼쪽 목록에 나오는 이름입니다.<pre>${esc(
        `const { createTracer } = require('./tracer');\nconst tracer = createTracer({\n  agent: '<애플리케이션 이름>',\n  collector: '${url}',\n  key: '${p.key}',\n});`,
      )}</pre></li>` +
      `<li>요청 하나를 트랜잭션으로 감싸고, 그 안의 SQL·외부 호출을 구간으로 표시합니다.<pre>${esc(
        `await tracer.transaction('GET /orders', async () => {\n  await tracer.sql('주문DB', 'SELECT * FROM orders WHERE user_id = ?', () => db.query(...));\n  await tracer.api('결제API', 'POST /v1/payments', () => fetch(...));\n});`,
      )}</pre></li>${done}</ol>` +
      `<p class="note">상용 제품처럼 코드 수정 없이 붙는 방식(자동 계측)과 Java 등 다른 언어는 아직 지원하지 않습니다.</p>${ext}`,
    game:
      `<h2>게임 추가 <span class="note">지금은 Unity 프로젝트만 지원합니다</span></h2><ol>` +
      `<li>Wind Island 프로젝트에 들어 있는 <span class="mono">Assets/WindIsland/Scripts/Watching/WatchingAgent.cs</span> 를 대상 프로젝트로 복사합니다.</li>` +
      `<li>파일 위쪽의 수집 서버 주소(<span class="mono">Url</span>)와 이름(<span class="mono">agent</span>)을 맞춥니다.</li>` +
      `<li>에디터에서 플레이를 시작합니다. 스크립트는 저절로 시작하고, 에디터와 개발 빌드에서만 동작합니다.</li>${done}</ol>` +
      `<p class="note">이 스크립트는 Wind Island의 전투·적 클래스를 참조합니다. 다른 게임에 넣을 때는 그 부분을 지우거나 그 게임의 것으로 바꿔야 합니다.</p>`,
  };
  guides.web =
    `<h2>브라우저 추가 <span class="note">웹페이지에 스크립트 한 줄을 넣습니다. 방문자의 브라우저에서 로딩 속도 · 화면 에러 · 서버 호출을 잽니다.</span></h2><ol>` +
    `<li>모든 페이지의 <span class="mono">&lt;head&gt;</span> 안, 될 수 있으면 맨 위에 아래 한 줄을 넣습니다. <span class="mono">data-app</span> 에 적은 이름이 왼쪽 목록에 나오는 이름입니다.<pre>${esc(`<script src="${url.replace('<수집 서버 주소>', '<방문자의 브라우저에서 열리는 수집 서버 주소>')}/browser.js" data-app="<사이트 이름>" data-key="${p.browserKey || ''}"></script>`)}</pre></li>` +
    `<li>페이지를 열면 5초쯤 뒤 왼쪽 목록에 나타납니다. 화면에서 따로 등록할 것은 없습니다.</li>` +
    `<li>그 사이트의 서버에 트레이서(애플리케이션)가 붙어 있으면, 화면의 서버 호출에서 서버 쪽 요청 기록으로 바로 넘어갈 수 있습니다. 같은 주소의 서버는 자동이고, 다른 주소의 API 서버는 <span class="mono">data-trace-origins="https://api.example.com"</span> 을 덧붙입니다.</li></ol>` +
    `<p class="note"><b>브라우저 키</b>(<span class="mono">wb_</span>로 시작)는 페이지 소스에 그대로 보이는 공개 키입니다. 이 키로는 브라우저 데이터만 보낼 수 있고, 서버·애플리케이션용 프로젝트 키와는 다릅니다.</p>` +
    `<p class="note"><b>보내지 않는 것</b>: 주소의 ? 뒤(검색어 등), 입력한 값, 쿠키, 화면 내용, 방문자의 IP 주소. 주소 안의 숫자는 <span class="mono">:id</span> 로 바꿔 보냅니다. 누른 것은 버튼·링크의 글자만 보내고, 입력 칸은 칸의 이름만 보냅니다.</p>` +
    `<p class="note"><b>누가 겪은 문제인지 보려면</b>: 로그인한 뒤 페이지에서 <span class="mono">Watching.setUser('아이디')</span> 를 부르면 그 방문에 아이디가 붙어, "방문" 메뉴에서 아이디로 찾을 수 있습니다. 부르지 않으면 누구인지 모릅니다. 아이디는 개인정보이므로 필요할 때만 쓰고, 이메일·전화번호 대신 회원 번호를 권합니다.</p>` +
    `<p class="note"><b>그 밖의 옵션</b>: <span class="mono">data-release="1.4.2"</span> 배포 버전별로 나눠 보기 · <span class="mono">data-actions="off"</span> 누른 것 기록 끄기 · <span class="mono">Watching.event('결제 완료')</span> 방문의 흐름에 남기고 싶은 일 기록 · <span class="mono">data-replay="on"</span> 화면 다시 보기 녹화 (입력값은 ●로만 남음)</p><p class="note"><b>붙인 뒤에 할 것</b>: 그 사이트의 "설정" 메뉴에서 데이터를 받을 사이트 주소를 정해 두면 다른 사이트가 브라우저 키를 가져다 써도 받지 않습니다. 스크립트를 압축해 배포한다면 같은 메뉴에서 소스맵을 올려 두세요.</p>` +
    `<p class="note"><b>이 PC에서 바로 해 보기</b>: 데모 쇼핑몰 화면 <a href="http://localhost:7701/shop" target="_blank" rel="noopener">http://localhost:7701/shop</a> 에 이미 들어 있습니다. 열어서 "자동 둘러보기"를 켜면 <span class="mono">demo-shop-web</span> 이 나타납니다.</p>` +
    (p.external ? (p.tls ? '' : '<p class="note">사이트가 https 라면 수집 서버도 https 여야 브라우저가 스크립트를 받아 갑니다.</p>') : '<p class="note">지금 수집 서버는 이 PC 안에서만 받습니다. 다른 사람의 브라우저에서 보내게 하려면 수집 서버를 바깥에 열어야 합니다 (<span class="mono">project.json</span> 의 <span class="mono">"host": "0.0.0.0"</span>).</p>');
  guides.url =
    `<h2>URL 추가 <span class="note">수집 서버가 이 주소를 주기적으로 호출합니다. 대상 쪽에 설치할 것은 없습니다.</span></h2>` +
    `<form class="search" id="urlForm"><label>이름<input class="inp" id="urlName" maxlength="40" placeholder="예: 쇼핑몰 메인" required></label>` +
    `<label>주소<input class="inp" id="urlAddr" type="url" style="min-width:340px" placeholder="https://example.com/health" required></label>` +
    `<label>확인 주기 (초)<input class="inp" id="urlEvery" type="number" min="10" max="3600" value="30"></label>` +
    `<button class="btn primary" type="submit">추가</button><span class="msg" id="urlMsg"></span></form>` +
    `<p class="note">응답 코드가 400 이상이거나 8초 안에 응답이 없으면 실패로 기록합니다. 연속 실패가 알림 기준을 넘으면 이벤트가 발생합니다.</p>`;
  $('addGuide').innerHTML = guides[addKind];
  const form = $('urlForm');
  if (form) form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('urlName').value.trim();
    const r = await postJson('/api/urls', { name, url: $('urlAddr').value.trim(), interval: Number($('urlEvery').value) });
    if (!r.ok) { $('urlMsg').innerHTML = `<span class="st critical">✕ ${esc(r.error || '추가 실패')}</span>`; return; }
    $('urlMsg').innerHTML = '<span class="st ok">✓ 추가했습니다. 첫 확인을 기다리는 중…</span>';
    D.urls[name] = { url: $('urlAddr').value.trim(), interval: Number($('urlEvery').value), checks: [] };
    const wait = setInterval(() => { if (D.targets.has(`url:${name}`)) { clearInterval(wait); go('url', name); } }, 300);
    setTimeout(() => clearInterval(wait), 15000);
  });
}
$('addKinds').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-add]');
  if (!b) return;
  addKind = b.dataset.add;
  renderAdd();
});
fetch('/api/project').then((r) => r.json()).then((p) => { project = p; renderAdd(); }).catch(() => {});

// ====================================================================
// 대시보드 보조 정보, 전체 현황
// ====================================================================
const fmtDur = (sec) => {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}일 ${h}시간` : h ? `${h}시간 ${m}분` : `${m}분`;
};
const targetEvents = (kind, name, n) => D.events.filter((e) => e.target && e.target.kind === kind && e.target.name === name).slice(-n).reverse();
const eventLines = (list, withTarget) =>
  list.length
    ? list.map((e) => {
        const [icon, label] = LEVEL[e.level] || LEVEL.warning;
        const who = withTarget && e.target ? `<span class="note">${esc(e.target.name)}</span> · ` : '';
        return `<div class="evl"><time class="note">${fmtTime(e.t)}</time><span class="st ${esc(e.level)}">${icon} ${label}</span><span title="${esc(e.title)} · ${esc(e.detail)}">${who}${esc(e.title)} <span class="note">${esc(e.detail)}</span></span></div>`;
      }).join('')
    : '<div class="empty">발생한 이벤트 없음</div>';
const miniBar = (pct) => `<div class="mini"><div class="track"><div class="fill" style="width:${Math.min(100, pct)}%"></div></div><span>${pct.toFixed(0)}%</span></div>`;
// 애플리케이션 ↔ 서버 연결: 트레이서가 보낸 호스트 이름과 서버 에이전트의 이름·호스트 이름을 맞춘다
const serverOf = (app) => app && app.host && [...D.targets.values()].find((t) => t.kind === 'server' && (t.name === app.host || t.host === app.host));
const appsOn = (sv) => [...D.targets.values()].filter((t) => t.kind === 'app' && t.host && (t.host === sv.name || t.host === sv.host));
const goChip = (t) => `<button class="chip" data-go="${t.kind}/${esc(t.name)}">${esc(t.name)}</button>`;
const hostCell = (app) => { const s = serverOf(app); return s ? goChip(s) : app.host ? `${esc(app.host)} <span class="note">(서버 에이전트 없음)</span>` : '–'; };
const stateCell = (t) => badge(health(t));

function renderServerExtra(sv) {
  const i = (sv && sv.info) || {};
  const kv = [
    ['호스트 이름', i.host],
    ['운영체제', i.release],
    ['CPU', i.cpuModel ? `${i.cpuModel}` : ''],
    ['코어 · 구조', sv ? `${sv.cpuCount || sv.cores.length}코어 · ${i.arch || '–'}` : ''],
    ['IP 주소', (i.ips || []).join(', ')],
    ['가동 시간', sv && sv.uptime ? fmtDur(sv.uptime) : ''],
    ['부하 평균', sv && sv.load ? sv.load.map((v) => v.toFixed(2)).join(' / ') + ' (1 · 5 · 15분)' : ''],
    ['프로세스 수', sv && sv.procCount ? `${sv.procCount}개` : ''],
    ['에이전트', i.agent],
  ].filter(([, v]) => v);
  $('sInfo').innerHTML = kv.length ? kv.map(([k, v]) => `<dt>${k}</dt><dd title="${esc(v)}">${esc(v)}</dd>`).join('') : '<dt>정보</dt><dd>수집 중…</dd>';
  const top = (SV().procs.list || []).slice(0, 5);
  $('sTop').innerHTML = top.length
    ? `<table><thead><tr><th>프로세스</th><th class="num">개수</th><th class="num">CPU</th><th class="num">메모리</th></tr></thead><tbody>${top
        .map((p) => `<tr><td>${esc(p.name)}</td><td class="num">${p.count}</td><td class="num">${p.cpu.toFixed(1)}%</td><td class="num">${fmtBytes(p.mem)}</td></tr>`)
        .join('')}</tbody></table>`
    : '<div class="empty">프로세스 정보 수집 중…</div>';
  $('sDisks').innerHTML = sv && sv.disks.length
    ? sv.disks.map((d) => `<div class="meter"><span>${esc(d.name)}</span><div class="track"><div class="fill" style="width:${Math.min(100, (d.used / d.total) * 100)}%"></div></div><span class="t">${fmtBytes(d.used)} / ${fmtBytes(d.total)}</span></div>`).join('')
    : '<div class="empty">디스크 정보 없음</div>';
  $('sEvents').innerHTML = eventLines(targetEvents('server', cur.name, 7));
}

// ---------- 상태 판정: 모든 화면이 같은 기준으로 정상·주의·문제를 말한다 ----------
const fmtAgo = (t) => { const s = Math.max(0, (Date.now() - t) / 1000); return s < 60 ? `${s.toFixed(0)}초` : s < 3600 ? `${Math.floor(s / 60)}분` : `${Math.floor(s / 3600)}시간`; };
const badge = (h) => `<span class="st ${h.level === 'off' ? 'critical' : h.level}">${LV[h.level][0]} ${LV[h.level][1]}</span>`;
// level: ok | warning | critical | off(데이터가 안 옴) | idle(게임을 안 하는 중)
// reasons: 사람이 읽는 이유, page: 원인을 보러 갈 메뉴
function health(t) {
  const prev = RULE_CTX;
  RULE_CTX = t.name;
  try { return healthRaw(t); } finally { RULE_CTX = prev; }
}
function healthRaw(t) {
  const out = { level: 'ok', reasons: [], page: 'dash' };
  const add = (level, text, page) => {
    if (!out.reasons.length) out.page = page || 'dash';
    out.reasons.push(text);
    if (level === 'critical' || out.level === 'ok') out.level = level;
  };
  if (t.kind === 'url') {
    const c = (D.urls[t.name] || EMPTY.url).checks.at(-1);
    if (!c) return { level: 'idle', reasons: ['첫 확인을 기다리는 중'], page: 'dash' };
    if (!c.ok) add('critical', `응답하지 않음 (${c.error || '실패'})`);
    return out;
  }
  if (t.kind === 'web') {
    const s = (D.webs[t.name] || EMPTY.web).stats.at(-1);
    if (!s || (!s.pv && !s.ajax && !s.err)) return { level: 'idle', reasons: [s && s.users ? '최근 1분 동안 움직임 없음' : '지금 방문자 없음'], page: 'dash' };
    const fr = s.ajax ? (s.ajaxFail / s.ajax) * 100 : 0;
    if (s.err >= rule('web', 'jsErr')) add('warning', `화면 에러 ${s.err}건 (최근 1분, 기준 ${rule('web', 'jsErr')}건)`, 'errors');
    if (s.ajax >= 10 && fr >= rule('web', 'ajaxFail')) add('warning', `서버 호출 ${s.ajax}건 중 ${s.ajaxFail}건 실패 (기준 ${rule('web', 'ajaxFail')}%)`, 'ajax');
    if (s.load > 0 && s.load >= rule('web', 'load')) add('warning', `페이지 로딩이 느림 (평균 ${fmtMs(s.load)}, 기준 ${fmtMs(rule('web', 'load'))})`, 'pages');
    return out;
  }
  if (!alive(t)) {
    return t.kind === 'game'
      ? { level: 'idle', reasons: ['플레이 중이 아님'], page: 'dash' }
      : { level: 'off', reasons: [`${fmtAgo(t.last)} 전부터 데이터가 오지 않음`], page: 'dash' };
  }
  if (t.kind === 'server') {
    const s = (D.servers[t.name] || EMPTY.server).samples.at(-1);
    if (!s) return out;
    const mem = (s.memUsed / s.memTotal) * 100;
    // 지속 시간이 있는 항목은, 그 시간 동안의 측정값이 모두 기준을 넘었을 때만 문제로 본다 (측정은 2초마다)
    const all = (D.servers[t.name] || EMPTY.server).samples;
    const heldFor = (k, fn) => {
      if (!ruleOn('server', k)) return false;
      const n = Math.max(1, Math.ceil(ruleFor('server', k) / 2));
      const last = all.slice(-n);
      return last.length === n && last.every((x) => (fn(x) || 0) >= rule('server', k));
    };
    const memOf = (x) => (x.memUsed / x.memTotal) * 100;
    if (heldFor('cpu', (x) => x.cpu)) add('warning', `CPU ${s.cpu.toFixed(0)}% 사용 중 (기준 ${rule('server', 'cpu')}%)`, 'proc');
    if (heldFor('mem', memOf)) add('warning', `메모리 ${mem.toFixed(0)}% 사용 중 (기준 ${rule('server', 'mem')}%)`, 'proc');
    if (heldFor('gpu', gpuUtil)) add('warning', `GPU ${gpuUtil(s).toFixed(0)}% 사용 중 (기준 ${rule('server', 'gpu')}%)`, 'proc');
    if (heldFor('gpuMem', gpuMemPct)) add('warning', `GPU 메모리 ${gpuMemPct(s).toFixed(0)}% 사용 중 (기준 ${rule('server', 'gpuMem')}%)`, 'proc');
    if (heldFor('gpuTemp', gpuTemp)) add('warning', `GPU 온도 ${gpuTemp(s).toFixed(0)}℃ (기준 ${rule('server', 'gpuTemp')}℃)`, 'dash');
    for (const w of WATCHES) if (w.server === t.name && watchHit(w, (D.servers[t.name] || EMPTY.server).procs) === false) add('critical', w.kind === 'proc' ? `프로그램 ${w.value} 이(가) 꺼져 있습니다` : `포트 ${w.value} 이(가) 닫혀 있습니다`, 'watch');
    if (s.disks.length && heldFor('disk', diskMax)) add('critical', `디스크 ${diskMax(s).toFixed(0)}% 참 (기준 ${rule('server', 'disk')}%)`, 'disk');
  } else if (t.kind === 'app') {
    const m = appSummary(D.apps[t.name] || EMPTY.app);
    if (m.count1 >= 20 && m.errRate >= rule('app', 'errRate')) add('critical', `요청 ${m.count1}건 중 ${m.errs}건 실패 (에러율 ${m.errRate.toFixed(0)}%, 기준 ${rule('app', 'errRate')}%)`, 'err');
    if (m.avg >= rule('app', 'slow')) add('warning', `응답이 느림 (평균 ${fmtMs(m.avg)}, 기준 ${fmtMs(rule('app', 'slow'))})`, 'tx');
    if (m.active >= rule('app', 'active')) add('warning', `처리가 밀림 (처리 중 ${m.active}건, 기준 ${rule('app', 'active')}건)`);
  } else if (t.kind === 'game') {
    const s = (D.games[t.name] || EMPTY.game).series.at(-1);
    if (s && s.fps < rule('game', 'fps')) add('warning', `화면이 끊김 (FPS ${s.fps.toFixed(0)}, 기준 ${rule('game', 'fps')})`, 'spike');
  }
  return out;
}
// 지금 수치를 한 문장으로
function describe(t) {
  if (t.kind === 'url') {
    const u = D.urls[t.name] || EMPTY.url;
    const c = u.checks.at(-1);
    if (!c) return '';
    const up = ((u.checks.filter((x) => x.ok).length / u.checks.length) * 100).toFixed(0);
    return c.ok ? `${fmtMs(c.ms)} 만에 응답했습니다. 최근 10분 동안 ${u.checks.length}번 확인해 ${up}% 성공했습니다.` : `마지막 확인 ${fmtTime(c.t)} · 최근 10분 성공률 ${up}%`;
  }
  if (t.kind === 'web') {
    const s = (D.webs[t.name] || EMPTY.web).stats.at(-1);
    if (!s) return '방문자가 페이지를 열면 데이터가 들어옵니다.';
    return `최근 1분 동안 화면을 ${s.pv}번 열었고, 서버 호출 ${s.ajax}건${s.ajax ? `의 평균 응답은 ${fmtMs(s.ajaxAvg)}` : ''}, 화면 에러는 ${s.err}건입니다. 지금 화면을 열어 둔 방문은 ${s.users}곳입니다.`;
  }
  if (!alive(t)) return t.kind === 'game' ? '게임을 실행하면 자동으로 연결됩니다.' : `마지막으로 받은 시각 ${fmtTime(t.last)} · 에이전트나 네트워크를 확인하세요.`;
  if (t.kind === 'server') {
    const s = (D.servers[t.name] || EMPTY.server).samples.at(-1);
    return s ? `CPU ${s.cpu.toFixed(0)}% · 메모리 ${((s.memUsed / s.memTotal) * 100).toFixed(0)}%${s.disks.length ? ` · 디스크 ${diskMax(s).toFixed(0)}%` : ''} 사용 중입니다.` : '';
  }
  if (t.kind === 'app') {
    const m = appSummary(D.apps[t.name] || EMPTY.app);
    return `1초에 ${m.tps.toFixed(1)}건을 처리하고, 평균 ${fmtMs(m.avg)} 만에 응답합니다. 최근 1분 동안 ${m.count1}건 중 ${m.errs}건이 실패했습니다.`;
  }
  const g = D.games[t.name] || EMPTY.game;
  const s = g.series.at(-1);
  return s ? `FPS ${s.fps.toFixed(0)} · 현재 씬 ${s.scene} · 최근 1분 끊김 ${g.spikes.filter((p) => p.t >= Date.now() - 60000).length}회` : '';
}
// 작은 추이 선 (최근 5분)
function spark(values) {
  const v = values.slice(-90);
  if (v.length < 2) return '<svg viewBox="0 0 100 28"></svg>';
  const max = Math.max(1, ...v);
  const pts = v.map((y, i) => `${((i / (v.length - 1)) * 100).toFixed(1)},${(26 - (y / max) * 24).toFixed(1)}`).join(' ');
  return `<svg viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="${C.blue}" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>`;
}
function targetCard(t, h) {
  const since = Date.now() - WINDOW;
  let nums = [], line = [], what = '', sub = '';
  if (t.kind === 'server') {
    const sv = D.servers[t.name] || EMPTY.server;
    const s = sv.samples.at(-1);
    if (s) nums = [['CPU', `${s.cpu.toFixed(0)}%`], ['메모리', `${((s.memUsed / s.memTotal) * 100).toFixed(0)}%`], gpuUtil(s) != null ? ['GPU', `${gpuUtil(s).toFixed(0)}%`] : ['디스크', s.disks.length ? `${diskMax(s).toFixed(0)}%` : '–']];
    line = sv.samples.filter((x) => x.t >= since).map((x) => x.cpu); what = 'CPU 사용률';
    const on = appsOn(t).map((a) => a.name);
    sub = [t.os, on.length ? `실행 중인 애플리케이션: ${on.join(', ')}` : ''].filter(Boolean).join(' · ');
  } else if (t.kind === 'app') {
    const a = D.apps[t.name] || EMPTY.app;
    const m = appSummary(a);
    nums = [['초당 처리', `${m.tps.toFixed(1)}건`], ['평균 응답', fmtMs(m.avg)], ['에러율', `${m.errRate.toFixed(1)}%`]];
    line = a.stats.filter((x) => x.t >= since && x.tps).map((x) => x.avg); what = '평균 응답시간';
    sub = t.host ? `실행 서버: ${t.host}` : '';
  } else if (t.kind === 'web') {
    const w = D.webs[t.name] || EMPTY.web;
    const s = w.stats.at(-1);
    if (s) nums = [['화면 연 횟수 (1분)', `${s.pv}번`], ['서버 호출 평균', s.ajax ? fmtMs(s.ajaxAvg) : '–'], ['화면 에러 (1분)', `${s.err}건`]];
    line = w.stats.filter((x) => x.t >= since).map((x) => x.pv); what = '화면을 연 횟수'; sub = s ? `지금 접속 ${s.users}곳` : '';
  } else if (t.kind === 'url') {
    const u = D.urls[t.name] || EMPTY.url;
    const c = u.checks.at(-1);
    if (c) nums = [['응답시간', fmtMs(c.ms)], ['성공률', `${((u.checks.filter((x) => x.ok).length / u.checks.length) * 100).toFixed(0)}%`], ['마지막 확인', fmtTime(c.t).slice(0, 5)]];
    line = u.checks.map((x) => x.ms); what = '응답시간'; sub = u.url || t.url || '';
  } else {
    const g = D.games[t.name] || EMPTY.game;
    const s = g.series.at(-1);
    if (s && h.level !== 'idle') nums = [['FPS', s.fps.toFixed(0)], ['끊김 (1분)', `${g.spikes.filter((p) => p.t >= Date.now() - 60000).length}회`], ['메모리', `${s.managedMb.toFixed(0)}MB`]];
    line = g.series.filter((x) => x.t >= since).map((x) => x.fps); what = 'FPS'; sub = s ? `현재 씬: ${s.scene}` : '';
  }
  const why = h.reasons.length ? `<div class="cw c-${h.level === 'off' ? 'critical' : h.level}" title="${esc(h.reasons.join(' · '))}">${esc(h.reasons.join(' · '))}</div>` : `<div class="cw" title="${esc(sub)}">${esc(sub) || '&nbsp;'}</div>`;
  return `<div class="card ${h.level === 'off' ? 'critical' : h.level}" data-go="${t.kind}/${esc(t.name)}" role="button" tabindex="0"><div class="ct"><b>${esc(t.name)}</b>${badge(h)}</div>${why}${
    nums.length ? `<div class="cn">${nums.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}</div><div>${spark(line)}<div class="note">${what} · 최근 5분</div></div>` : '<div class="note">표시할 수치가 아직 없습니다</div>'
  }</div>`;
}

function renderHome() {
  if (!showing('home')) return;
  const now = Date.now();
  const all = [...D.targets.values()].sort((a, b) => a.name.localeCompare(b.name));
  const of = (k) => all.filter((t) => t.kind === k);
  const down = all.filter((t) => !alive(t)).length;
  const ev5 = D.events.filter((e) => e.level !== 'ok' && e.t >= now - WINDOW);
  // ① 지금 문제가 있는가
  const hs = all.map((t) => [t, health(t)]);
  const bad = hs.filter(([, h]) => h.level !== 'ok' && h.level !== 'idle');
  const worst = bad.some(([, h]) => h.level !== 'warning') ? 'critical' : bad.length ? 'warning' : 'ok';
  $('hHero').innerHTML = !all.length
    ? `<div class="hero idle"><div class="mark">＋</div><div><b class="t">아직 지켜보는 대상이 없습니다</b><p>서버·애플리케이션·URL을 추가하면 여기에 상태가 나타납니다.</p><div class="todo"><div data-go="add/">대상 추가하러 가기<span class="go">열기 →</span></div></div></div></div>`
    : !bad.length
      ? `<div class="hero ok"><div class="mark">✓</div><div><b class="t">모든 대상이 정상입니다</b><p>${all.length}개 대상을 지켜보고 있고, 알림 기준을 넘은 항목이 없습니다. · ${fmtTime(now)} 기준</p></div></div>`
      : `<div class="hero ${worst}"><div class="mark">${worst === 'critical' ? '✕' : '!'}</div><div><b class="t">확인이 필요한 대상이 ${bad.length}개 있습니다</b><p>전체 ${all.length}개 중 ${all.length - bad.length}개는 정상입니다. 아래 줄을 누르면 해당 화면으로 이동합니다.</p><div class="todo">${bad
          .map(([t, h]) => `<div data-go="${t.kind}/${esc(t.name)}">${badge(h)}<b>${esc(t.name)}</b><span class="note">${KIND[t.kind]}</span><span>${esc(h.reasons.join(' · '))}</span><span class="go">보러 가기 →</span></div>`)
          .join('')}</div></div></div>`;
  // ② 대상별 카드
  $('hCards').innerHTML = ['server', 'app', 'web', 'url', 'game']
    .map((k) => {
      const list = hs.filter(([t]) => t.kind === k);
      return list.length ? `<div class="sect">${KIND[k]} <span class="note">${list.length}개 · 카드를 누르면 자세히 봅니다</span></div><div class="cards">${list.map(([t, h]) => targetCard(t, h)).join('')}</div>` : '';
    })
    .join('');
  $('hInfo').innerHTML = [
    ['지켜보는 대상', `서버 ${of('server').length} · 애플리케이션 ${of('app').length} · 브라우저 ${of('web').length} · URL ${of('url').length} · 게임 ${of('game').length}`],
    ['최근 5분 알림', `${ev5.length}건`],
    ['저장된 데이터', storageInfo ? fmtBytes(storageInfo.size) : '–'],
    ['보관 기간', storageInfo ? `지표 ${storageInfo.keepDays}일 · 요청 기록 ${storageInfo.keepTxHours}시간` : '–'],
    ['기록 시작', storageInfo && storageInfo.oldest ? fmtStamp(storageInfo.oldest) : '–'],
  ].map(([k, v]) => `<dt>${k}</dt><dd title="${esc(v)}">${esc(v)}</dd>`).join('');
  const row = (t, cells) => `<tr class="click" data-go="${t.kind}/${esc(t.name)}"><td>${esc(t.name)}</td><td class="fit">${stateCell(t)}</td>${cells}</tr>`;
  const sv = of('server');
  $('hServers').innerHTML = sv.length
    ? `<table><thead><tr><th>이름</th><th class="fit">상태</th><th class="fit">운영체제</th><th style="width:17%">CPU</th><th style="width:17%">메모리</th><th class="num">디스크</th><th class="num">수신</th><th class="num">송신</th><th class="num">가동 시간</th><th class="fit">애플리케이션</th></tr></thead><tbody>${sv
        .map((t) => {
          const s = (D.servers[t.name] || EMPTY.server).samples.at(-1);
          if (!s) return row(t, '<td colspan="8" class="note">데이터 없음</td>');
          const disk = s.disks.length ? Math.max(...s.disks.map((d) => (d.used / d.total) * 100)).toFixed(0) + '%' : '–';
          return row(t, `<td class="fit">${esc(s.os || '')}</td><td>${miniBar(s.cpu)}</td><td>${miniBar((s.memUsed / s.memTotal) * 100)}</td><td class="num">${disk}</td><td class="num">${fmtBytes(s.netRx)}/s</td><td class="num">${fmtBytes(s.netTx)}/s</td><td class="num">${s.uptime ? fmtDur(s.uptime) : '–'}</td><td class="fit">${appsOn(t).map(goChip).join(' ') || '–'}</td>`);
        })
        .join('')}</tbody></table>`
    : '<div class="empty">연결된 서버 없음</div>';
  const ap = of('app');
  $('hApps').innerHTML = ap.length
    ? `<table><thead><tr><th>이름</th><th class="fit">상태</th><th class="fit">실행 서버</th><th class="num">TPS</th><th class="num">평균 응답</th><th class="num">에러율 (1분)</th><th class="num">Apdex</th><th class="num">액티브</th><th class="num">최근 5분 이벤트</th></tr></thead><tbody>${ap
        .map((t) => {
          const m = appSummary(D.apps[t.name] || EMPTY.app);
          const n = ev5.filter((e) => e.target && e.target.kind === 'app' && e.target.name === t.name).length;
          return row(t, `<td class="fit">${hostCell(t)}</td><td class="num">${m.tps.toFixed(1)}</td><td class="num">${fmtMs(m.avg)}</td><td class="num">${m.errRate.toFixed(1)}%</td><td class="num">${m.apdex == null ? '–' : m.apdex.toFixed(2)}</td><td class="num">${m.active}</td><td class="num">${n}</td>`);
        })
        .join('')}</tbody></table>`
    : '<div class="empty">연결된 애플리케이션 없음</div>';
  const gm = of('game');
  $('hGames').innerHTML = gm.length
    ? `<table><thead><tr><th>이름</th><th class="fit">상태</th><th>현재 씬</th><th class="num">FPS</th><th class="num">최악 프레임</th><th class="num">끊김 (1분)</th><th class="num">관리 힙</th></tr></thead><tbody>${gm
        .map((t) => {
          const g = D.games[t.name] || EMPTY.game;
          const s = g.series.at(-1);
          if (!s) return row(t, '<td colspan="5" class="note">데이터 없음</td>');
          return row(t, `<td>${esc(s.scene)}</td><td class="num">${s.fps.toFixed(0)}</td><td class="num">${s.worst.toFixed(0)}ms</td><td class="num">${g.spikes.filter((p) => p.t >= now - 60000).length}회</td><td class="num">${s.managedMb.toFixed(0)} MB</td>`);
        })
        .join('')}</tbody></table>`
    : '<div class="empty">연결된 게임 없음 · 플레이를 시작하면 나타납니다</div>';
  const ur = of('url');
  $('hUrls').innerHTML = ur.length
    ? `<table><thead><tr><th>이름</th><th class="fit">상태</th><th>주소</th><th class="num">응답시간</th><th class="num">가용률 (10분)</th><th class="num">마지막 확인</th></tr></thead><tbody>${ur
        .map((t) => {
          const u = D.urls[t.name] || EMPTY.url;
          const c = u.checks.at(-1);
          if (!c) return row(t, '<td colspan="4" class="note">확인 대기 중</td>');
          return row(t, `<td class="mono" title="${esc(u.url || t.url)}">${esc(u.url || t.url || '')}</td><td class="num">${fmtMs(c.ms)}</td><td class="num">${((u.checks.filter((x) => x.ok).length / u.checks.length) * 100).toFixed(0)}%</td><td class="num">${fmtTime(c.t)}</td>`);
        })
        .join('')}</tbody></table>`
    : '<div class="empty">등록된 URL 없음 · "대상 추가"에서 넣을 수 있습니다</div>';
  $('hEvents').innerHTML = eventLines([...D.events].slice(-10).reverse(), true);
}
$('titleState').addEventListener('mousedown', (e) => {
  const b = e.target.closest('button[data-go]');
  if (!b) return;
  const [kind, ...rest] = b.dataset.go.split('/');
  go(kind, rest.join('/'));
});
document.querySelector('[data-page="home"]').addEventListener('mousedown', (e) => {
  const tr = e.target.closest('[data-go]');
  if (!tr) return;
  const [kind, ...rest] = tr.dataset.go.split('/');
  go(kind, rest.join('/'));
});

// ====================================================================
// URL 모니터링
// ====================================================================
const postJson = (path, body, method = 'POST') =>
  fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).then(async (r) => ({ ok: r.ok, ...(await r.json().catch(() => ({}))) }));

function renderUrl() {
  if (!showing('url-dash')) return;
  const u = U();
  const t = D.targets.get(`url:${cur.name}`) || {};
  const c = u.checks.at(-1);
  const okN = u.checks.filter((x) => x.ok).length;
  $('uKpis').innerHTML = pastTiles('url') || (c
    ? kpiTiles([
        ['상태', c.ok ? '정상' : '실패', '', c.ok ? `HTTP ${c.status}` : c.error || ''],
        ['응답시간', c.ms >= 1000 ? (c.ms / 1000).toFixed(2) : c.ms.toFixed(0), c.ms >= 1000 ? 's' : 'ms', `마지막 확인 ${fmtTime(c.t)}`],
        ['가용률', ((okN / u.checks.length) * 100).toFixed(0), '%', `최근 10분 ${u.checks.length}회 중 ${okN}회 성공`],
        ['확인 주기', u.interval || 30, '초', '수집 서버가 직접 호출'],
        ['주소', u.url || t.url || '', '', ''],
      ])
    : kpiTiles([['상태', '확인 대기 중', '', u.url || t.url || '']]));
  const rows = [...u.checks].reverse().slice(0, 60);
  $('uChecks').innerHTML = rows.length
    ? `<table><thead><tr><th class="fit">시각</th><th class="fit">상태</th><th class="num">HTTP</th><th class="num">응답시간</th><th>오류</th></tr></thead><tbody>${rows
        .map((x) => `<tr><td class="fit">${fmtTime(x.t)}</td><td class="fit">${x.ok ? '<span class="st ok">✓ 정상</span>' : '<span class="st critical">✕ 실패</span>'}</td><td class="num">${x.status || '–'}</td><td class="num">${fmtMs(x.ms)}</td><td>${esc(x.ok ? '' : x.error || '')}</td></tr>`)
        .join('')}</tbody></table>`
    : '<div class="empty">아직 확인 기록이 없습니다</div>';
  $('uEvents').innerHTML = eventLines(targetEvents('url', cur.name, 8));
}
// 삭제는 두 번 눌러야 한다 (실수 방지)
let delArmed = 0;
$('uDelete').addEventListener('click', async () => {
  if (cur.kind !== 'url') return;
  if (Date.now() - delArmed > 4000) {
    delArmed = Date.now();
    $('uDelete').textContent = '한 번 더 누르면 삭제됩니다';
    setTimeout(() => { $('uDelete').textContent = '이 URL 삭제'; }, 4000);
    return;
  }
  delArmed = 0;
  $('uDelete').textContent = '이 URL 삭제';
  await postJson(`/api/urls/${encodeURIComponent(cur.name)}`, null, 'DELETE');
});

// ====================================================================
// 알림 설정
// ====================================================================
// [묶음, 항목, 설명, 단위, 지속 시간을 정할 수 있는가]
const RULE_ROWS = [
  ['server', 'cpu', 'CPU 사용률이 기준 이상', '%', true],
  ['server', 'mem', '메모리 사용률이 기준 이상', '%', true],
  ['server', 'disk', '디스크 사용률이 기준 이상', '%', true],
  ['server', 'gpu', 'GPU 사용률이 기준 이상 — 게임·AI 작업 중에는 높은 것이 정상이라 기본은 꺼짐', '%', true],
  ['server', 'gpuMem', 'GPU 메모리 사용률이 기준 이상', '%', true],
  ['server', 'gpuTemp', 'GPU 온도가 기준 이상', '℃', true],
  ['app', 'errRate', '최근 10초 에러율이 기준 이상', '%', true],
  ['app', 'slow', '최근 10초 평균 응답시간이 기준 이상', 'ms', true],
  ['app', 'active', '처리 중인 요청이 기준 이상', '건', true],
  ['game', 'fps', 'FPS가 기준 미만 (5초 지속)', 'FPS', false],
  ['web', 'jsErr', '최근 1분 화면 에러 수가 기준 이상', '건', true],
  ['web', 'load', '최근 1분 평균 페이지 로딩 시간이 기준 이상 (새로 연 화면 3번 이상일 때)', 'ms', true],
  ['web', 'ajaxFail', '최근 1분 서버 호출 실패율이 기준 이상 (10건 이상일 때)', '%', true],
  ['url', 'fail', '연속 실패 횟수가 기준 이상', '회', false],
  ['', 'silent', '에이전트가 기준 시간 넘게 데이터를 보내지 않음', '초', false],
];
const RULE_GROUP = { server: '서버', app: '애플리케이션', web: '브라우저', game: '게임', url: 'URL', '': '서버 · 애플리케이션' };
const WH_LEVELS = [['critical', '심각'], ['serious', '경고'], ['warning', '주의'], ['ok', '해소']];
let ruleScope = ''; // '' = 전체 기준, 'server:이름' / 'app:이름' = 그 대상만의 기준
function renderRuleRows() {
  const R = RULES;
  if (!R) return;
  const [sk, ...rest] = ruleScope.split(':');
  const sn = rest.join(':');
  const own = (ruleScope && R.overrides && R.overrides[ruleScope]) || {};
  const rows = RULE_ROWS.filter(([g]) => !ruleScope || g === sk);
  $('ruleScopeNote').textContent = ruleScope ? '"따로 정함"을 켠 항목만 이 대상에 다르게 적용되고, 나머지는 전체 기준을 따릅니다.' : '따로 정하지 않은 모든 대상에 적용됩니다.';
  $('ruleHead').innerHTML = `<tr>${ruleScope ? '<th class="fit">따로 정함</th>' : ''}<th class="fit">알림</th><th>조건</th><th>기준값</th><th title="조건이 이 시간 동안 계속될 때만 알립니다. 0 = 넘는 즉시">지속 시간</th></tr>`;
  $('ruleRows').innerHTML = rows.map(([g, k, label, unit, hasFor]) => {
    const base = g ? R[g][k] : R[k];
    const mine = own[k];
    const r = mine || base;
    const id = `${g}.${k}`;
    const dis = ruleScope && !mine ? 'disabled' : '';
    return `<tr>${ruleScope ? `<td class="fit"><input type="checkbox" data-own="${id}" ${mine ? 'checked' : ''} aria-label="${esc(label)} 이 대상만 따로 정함"></td>` : ''}<td class="fit"><input type="checkbox" data-rule="${id}" ${r.on ? 'checked' : ''} ${dis} aria-label="${esc(label)} 알림 사용"></td><td>${ruleScope ? '' : `<span class="note">${RULE_GROUP[g]}</span> · `}${esc(label)}</td><td><input class="inp" type="number" min="0" data-value="${id}" value="${r.value}" ${dis} aria-label="${esc(label)} 기준값"> <span class="note">${unit}</span></td><td>${hasFor ? `<input class="inp" type="number" min="0" max="3600" step="1" style="width:84px" data-for="${id}" value="${r.for || 0}" ${dis} aria-label="${esc(label)} 지속 시간"> <span class="note">초${(r.for || 0) === 0 ? ' (즉시)' : ''}</span>` : '<span class="note">–</span>'}</td></tr>`;
  }).join('');
}
// 화면에 적힌 값을 RULES 에 옮긴다 (대상을 바꾸거나 저장하기 직전에)
function readRuleRows() {
  const R = RULES;
  if (!R || !$('ruleRows').firstChild) return;
  const [sk] = ruleScope.split(':');
  const q = (attr, id) => document.querySelector(`[data-${attr}="${id}"]`);
  const own = {};
  for (const [g, k, , , hasFor] of RULE_ROWS) {
    if (ruleScope && g !== sk) continue;
    const id = `${g}.${k}`;
    if (!q('rule', id)) continue;
    const v = { on: q('rule', id).checked, value: Number(q('value', id).value) };
    if (hasFor) v.for = Number(q('for', id).value) || 0;
    if (ruleScope) { if (q('own', id).checked) own[k] = v; }
    else if (g) R[g][k] = v;
    else R[k] = v;
  }
  if (ruleScope) {
    R.overrides = R.overrides || {};
    if (Object.keys(own).length) R.overrides[ruleScope] = own;
    else delete R.overrides[ruleScope];
  }
}
function renderRuleScope() {
  const opts = [['', '전체 (기본 기준)']];
  for (const t of [...D.targets.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))) {
    if (!['server', 'app', 'web'].includes(t.kind)) continue;
    const key = `${t.kind}:${t.name}`;
    opts.push([key, `${KIND[t.kind]} · ${t.name}${RULES && RULES.overrides && RULES.overrides[key] ? ' (따로 정함)' : ''}`]);
  }
  if (!opts.some(([v]) => v === ruleScope)) ruleScope = '';
  $('ruleScope').innerHTML = opts.map(([v, label]) => `<option value="${esc(v)}" ${v === ruleScope ? 'selected' : ''}>${esc(label)}</option>`).join('');
}
const sendState = (w) => (w ? `마지막 전송 ${fmtTime(w.t)} · ${w.ok ? '<span class="st ok">✓ 성공</span>' : `<span class="st critical">✕ 실패 (${esc(w.error || 'HTTP ' + w.status)})</span>`}` : '');
async function loadAlertSettings() {
  const d = await fetch('/api/settings').then((r) => r.json()).catch(() => null);
  if (!d) { $('ruleRows').innerHTML = '<tr><td colspan="5" class="empty">설정을 읽을 수 없습니다</td></tr>'; return; }
  const R = (RULES = d.rules);
  WATCHES = d.watches || [];
  renderRuleScope();
  renderRuleRows();
  $('whUrl').value = R.webhook.url;
  $('whLevels').innerHTML = WH_LEVELS.map(([v, label]) => `<label><input type="checkbox" data-level="${v}" ${R.webhook.levels.includes(v) ? 'checked' : ''}> ${label}</label>`).join('');
  const m = R.mail || {};
  $('mHost').value = m.host || ''; $('mPort').value = m.port || 587; $('mSecure').value = m.secure || 'starttls';
  $('mUser').value = m.user || ''; $('mFrom').value = m.from || ''; $('mTo').value = m.to || '';
  $('mPass').value = ''; $('mPass').placeholder = m.hasPass ? '저장되어 있음 · 바꿀 때만 입력' : '';
  $('ruleMsg').textContent = '';
  $('whMsg').innerHTML = sendState(d.webhookLast);
  $('mailMsg').innerHTML = sendState(d.mailLast);
}
const mailForm = () => ({ host: $('mHost').value.trim(), port: Number($('mPort').value) || 587, secure: $('mSecure').value, user: $('mUser').value.trim(), pass: $('mPass').value, from: $('mFrom').value.trim(), to: $('mTo').value.trim() });
$('ruleScope').addEventListener('change', () => { readRuleRows(); ruleScope = $('ruleScope').value; renderRuleRows(); });
$('ruleRows').addEventListener('change', (e) => { if (e.target.dataset.own) { readRuleRows(); renderRuleRows(); } });
$('ruleSave').addEventListener('click', async () => {
  if (!RULES) return;
  readRuleRows();
  const rules = { ...RULES, webhook: { url: $('whUrl').value.trim(), levels: [...document.querySelectorAll('[data-level]')].filter((c) => c.checked).map((c) => c.dataset.level) }, mail: mailForm() };
  const r = await postJson('/api/settings', { rules });
  if (r.ok) await loadAlertSettings();
  $('ruleMsg').innerHTML = r.ok ? `<span class="st ok">✓ 저장했습니다 (${fmtTime(Date.now())})</span>` : `<span class="st critical">✕ ${esc(r.error || '저장 실패')}</span>`;
  if (r.ok) { renderSide(); renderHead(); }
});
$('whTest').addEventListener('click', async () => {
  $('whMsg').textContent = '보내는 중…';
  const r = await postJson('/api/webhook-test', { url: $('whUrl').value.trim() });
  $('whMsg').innerHTML = r.ok ? '<span class="st ok">✓ 전송 성공</span>' : `<span class="st critical">✕ 전송 실패 (${esc(r.error || 'HTTP ' + r.status)})</span>`;
});
$('mailTest').addEventListener('click', async () => {
  $('mailMsg').textContent = '보내는 중… (최대 15초)';
  const r = await postJson('/api/mail-test', { mail: mailForm() });
  $('mailMsg').innerHTML = r.ok ? '<span class="st ok">✓ 전송 성공 — 받은편지함을 확인하세요</span>' : `<span class="st critical">✕ 전송 실패 (${esc(r.error || '알 수 없는 오류')})</span>`;
});

// ====================================================================
// 대상 목록과 화면 전환
// ====================================================================
function renderSide() {
  const now = Date.now();
  const items = [...D.targets.values()];
  let html = `<button data-go="home/" aria-current="${cur.kind === 'home'}"><span class="nm">전체 현황</span></button>`;
  for (const kind of ['server', 'app', 'web', 'url', 'game']) {
    const list = items.filter((t) => t.kind === kind).sort((a, b) => a.name.localeCompare(b.name));
    if (!list.length && (kind === 'game' || kind === 'url' || kind === 'web')) continue; // 없는 종류는 자리를 차지하지 않는다
    html += `<h3>${KIND[kind]} ${list.length ? `<span class="note">${list.length}</span>` : ''}</h3>`;
    html += list.length
      ? list.map((t) => {
          const h = health(t);
          const cls = h.level === 'off' ? 'critical' : h.level;
          const why = h.level !== 'ok' && h.reasons.length ? `<small class="c-${cls}">${esc(h.reasons[0])}</small>` : '';
          return `<button data-go="${kind}/${esc(t.name)}" aria-current="${cur.kind === kind && cur.name === t.name}" title="${LV[h.level][1]}${h.reasons.length ? ' · ' + esc(h.reasons.join(' · ')) : ''}"><i class="hd ${cls}" aria-label="${LV[h.level][1]}">${LV[h.level][0]}</i><span class="nm">${esc(t.name)}${why}</span>${t.os ? `<span class="tag">${esc(t.os)}</span>` : ''}</button>`;
        }).join('')
      : '<div class="none">없음</div>';
  }
  const recent = D.events.filter((e) => e.level !== 'ok' && e.t >= now - WINDOW).length;
  html += `<div class="spacer"></div><div class="sep"></div><h3>관리</h3>`;
  html += `<button data-go="events/" aria-current="${cur.kind === 'events'}"><span class="nm">알림 기록</span>${recent ? `<span class="tag">최근 5분 ${recent}건</span>` : ''}</button>`;
  html += `<button data-go="alerts/" aria-current="${cur.kind === 'alerts'}"><span class="nm">알림 설정</span></button>`;
  html += `<button data-go="add/" aria-current="${cur.kind === 'add'}"><span class="nm">＋ 대상 추가</span></button>`;
  html += `<button data-go="users/" aria-current="${cur.kind === 'users'}"><span class="nm">사용자</span>${ME ? `<span class="tag">${esc(ME.name)}</span>` : ''}</button>`;
  html += `<button data-go="roadmap/" aria-current="${cur.kind === 'roadmap'}"><span class="nm">개발 항목</span></button>`;
  if ($('side').dataset.html !== html) { $('side').dataset.html = html; $('side').innerHTML = html; }
}
// 목록은 주기적으로 다시 그려지므로, 누르는 순간(mousedown)에 바로 반응한다
$('side').addEventListener('mousedown', (e) => {
  const b = e.target.closest('button[data-go]');
  if (!b) return;
  const [kind, ...rest] = b.dataset.go.split('/');
  go(kind, rest.join('/'));
});

const PAGE_TITLE = { home: '전체 현황', users: '사용자', roadmap: '개발 항목', alerts: '알림 설정', events: '알림 기록', add: '대상 추가', none: '대상 없음' };
const PAGE_DESC = {
  events: '알림 기준을 넘은 순간(발생)과 정상으로 돌아온 순간(해소)이 시간순으로 남습니다.',
  alerts: '어느 수치를 넘으면 문제로 볼지 정합니다. 여기서 정한 기준이 화면의 정상 · 주의 · 문제 표시에도 그대로 쓰입니다.',
  add: '지켜볼 대상을 추가합니다. 종류를 고르면 그 종류의 설치 방법이 아래에 나옵니다.',
  roadmap: '상용 제품이 제공하는 기능과 지금 만들어진 기능을 나란히 놓고 봅니다.',
};
const NEXT = { watch: '감시 목록 보기', err: '에러 원인 보기', tx: '느린 요청 찾기', proc: '어떤 프로그램인지 보기', disk: '디스크 보기', spike: '끊긴 위치 보기', errors: '화면 에러 보기', ajax: '서버 호출 보기', pages: '느린 페이지 보기' };
function renderHead() {
  const t = D.targets.get(`${cur.kind}:${cur.name}`);
  $('title').textContent = PAGE_TITLE[cur.kind] || cur.name;
  $('titleKind').textContent = KIND[cur.kind] || '';
  let link = '';
  if (t && t.kind === 'app') link = `<span class="note">실행 서버</span> ${hostCell(t)}`;
  if (t && t.kind === 'server') { const on = appsOn(t); link = `<span class="note">이 서버의 애플리케이션</span> ${on.length ? on.map(goChip).join(' ') : '<span class="note">없음</span>'}`; }
  if ($('titleState').dataset.html !== link) { $('titleState').dataset.html = link; $('titleState').innerHTML = link; }
  const menu = MENUS[cur.kind] || [];
  $('menu').innerHTML = menu.map(([id, label]) => `<button data-page="${id}" aria-current="${cur.page === id}">${label}</button>`).join('');
  $('menu').style.display = menu.length > 1 ? '' : 'none';
  $('menuHint').textContent = (MENU_HINT[cur.kind] || {})[cur.page] || '';
  // 한 줄 요약: 상태 → 이유 → 지금 수치 → 다음에 볼 곳
  let sum = '';
  if (t) {
    const h = health(t);
    const cls = h.level === 'off' ? 'critical' : h.level;
    const next = (h.level === 'warning' || h.level === 'critical') && NEXT[h.page] && h.page !== cur.page ? `<button class="btn" data-page="${h.page}">${NEXT[h.page]} →</button>` : '';
    sum = `<div class="sum ${cls}"><span class="big c-${cls}">${LV[h.level][0]} ${LV[h.level][1]}</span><span class="txt">${h.reasons.length ? `<b>${esc(h.reasons.join(' · '))}</b><br>` : ''}${esc(describe(t))}</span>${next}</div>`;
  } else if (PAGE_DESC[cur.kind]) sum = `<div class="sum plain"><span class="txt">${PAGE_DESC[cur.kind]}</span></div>`;
  if ($('summary').dataset.html !== sum) { $('summary').dataset.html = sum; $('summary').innerHTML = sum; }
}
$('summary').addEventListener('mousedown', (e) => {
  const b = e.target.closest('button[data-page]');
  if (b) go(cur.kind, cur.name, b.dataset.page);
});
// 패널 제목 옆 "?" : 이 그림을 어떻게 읽는지
document.querySelectorAll('h2[data-help]').forEach((h2) => {
  const b = document.createElement('button');
  b.className = 'help'; b.type = 'button'; b.textContent = '?'; b.setAttribute('aria-label', '이 항목 읽는 법');
  const note = h2.querySelector('.tools');
  h2.insertBefore(b, note);
  const box = $('helpBox');
  const show = () => {
    box.textContent = h2.dataset.help;
    box.style.display = 'block';
    const r = b.getBoundingClientRect();
    box.style.left = Math.max(8, Math.min(r.left, innerWidth - box.offsetWidth - 8)) + 'px';
    box.style.top = Math.min(r.bottom + 6, innerHeight - box.offsetHeight - 8) + 'px';
  };
  const hide = () => { box.style.display = 'none'; };
  b.addEventListener('mouseenter', show); b.addEventListener('focus', show); b.addEventListener('click', show);
  b.addEventListener('mouseleave', hide); b.addEventListener('blur', hide);
});
$('menu').addEventListener('mousedown', (e) => {
  const b = e.target.closest('button[data-page]');
  if (b) go(cur.kind, cur.name, b.dataset.page);
});

// 대상과 메뉴를 바꾼다. 주소(#/종류/이름/메뉴)에도 남겨 새로 고쳐도 같은 자리가 열린다.
function go(kind, name, page) {
  const menu = MENUS[kind];
  cur = { kind, name: menu ? name : '', page: menu ? (menu.some(([id]) => id === page) ? page : menu[0][0]) : '' };
  const hash = '#/' + [cur.kind, cur.name, cur.page].filter(Boolean).map(encodeURIComponent).join('/');
  if (location.hash !== hash) history.replaceState(null, '', hash);
  closeDrawer();
  hideTip();
  const id = pageId();
  document.querySelectorAll('.page').forEach((s) => s.classList.toggle('on', s.dataset.page === id));
  document.querySelector('.body').classList.toggle('fit', id === 'app-tx'); // 목록 화면은 화면 높이에 맞춘다
  document.querySelector('.body').scrollTop = 0;
  renderSide();
  renderHead();
  loadHistory();
  if (id === 'alerts') loadAlertSettings();
  if (id === 'users') loadUsers();
  if (id === 'app-tx') { fillServices(); lastSearch = []; $('txCount').textContent = ''; runSearch(); }
  if (id === 'app-stats' || id === 'app-err') loadStats();
  if (id === 'app-dash') { $('aTop').innerHTML = ''; loadDashTop(); }
  if (cur.kind === 'web' && typeof loadWeb === 'function') loadWeb(true);
  renderPage();
  redraw();
}

// 기간이 선택되어 있으면 저장소에서 그 기간의 지표를 받아 온다
async function loadHistory() {
  if (!RANGE || !['server', 'app', 'url', 'web'].includes(cur.kind)) return;
  const key = `${cur.kind}:${cur.name}`;
  const to = FIXED ? FIXED.to : Date.now();
  const res = await fetch(`/api/history?kind=${cur.kind}&name=${encodeURIComponent(cur.name)}&from=${to - RANGE}&to=${to}`).catch(() => null);
  if (!res || !res.ok || key !== `${cur.kind}:${cur.name}`) return;
  H = { key, from: to - RANGE, to, rows: await res.json() };
  redraw();
  loadPast();
}
$('range').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-range]');
  if (!b) return;
  RANGE = Number(b.dataset.range);
  FIXED = null;
  $('rangeCustom').textContent = '직접 지정';
  $('rangeCustom').setAttribute('aria-pressed', false);
  showRangePop(false);
  document.querySelectorAll('button[data-range]').forEach((x) => x.setAttribute('aria-pressed', x === b));
  go(cur.kind, cur.name, cur.page); // 지금 화면을 새 기간으로 다시 불러온다
});
setInterval(() => { if (!FIXED) loadHistory(); }, 15000); // 정해 둔 과거 구간은 다시 받아 올 필요가 없다

// ---- 기간 직접 지정 ----
const toLocal = (t) => { const d = new Date(t - new Date(t).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
const dayStart = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
function showRangePop(on) {
  const pop = $('rangePop');
  pop.hidden = !on;
  $('rangeCustom').setAttribute('aria-expanded', on);
  if (!on) return;
  const r = $('rangeCustom').getBoundingClientRect();
  pop.style.top = r.bottom + 8 + 'px';
  pop.style.left = Math.max(8, Math.min(r.left, innerWidth - 316)) + 'px';
  const now = Date.now();
  $('rFrom').value = toLocal(FIXED ? FIXED.from : now - (RANGE || 3600000));
  $('rTo').value = toLocal(FIXED ? FIXED.to : now);
  $('rFrom').max = $('rTo').max = toLocal(now);
  if (storageInfo && storageInfo.oldest) $('rFrom').min = $('rTo').min = toLocal(storageInfo.oldest);
  $('rangeKeep').textContent = storageInfo
    ? `그래프와 통계는 ${storageInfo.keepDays}일, 요청 한 건 한 건은 ${storageInfo.keepTxHours}시간까지 보관합니다.${storageInfo.oldest ? ` 기록은 ${fmtStamp(storageInfo.oldest)}부터 있습니다.` : ''}`
    : '';
  $('rangeMsg').textContent = '';
  $('rFrom').focus();
}
$('rangeCustom').addEventListener('click', () => showRangePop($('rangePop').hidden));
$('rangeClose').addEventListener('click', () => showRangePop(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('rangePop').hidden) { showRangePop(false); $('rangeCustom').focus(); } });
document.addEventListener('mousedown', (e) => { if (!$('rangePop').hidden && !e.target.closest('#rangePop, #rangeCustom')) showRangePop(false); });
$('rangePreset').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-preset]');
  if (!b) return;
  const now = Date.now();
  const [from, to] = {
    today: [dayStart(now), now],
    yesterday: [dayStart(now) - 86400000, dayStart(now)],
    '3h': [now - 3 * 3600000, now],
    '3d': [now - 3 * 86400000, now],
  }[b.dataset.preset];
  $('rFrom').value = toLocal(from);
  $('rTo').value = toLocal(to);
  $('rangeMsg').textContent = '';
});
$('rangeApply').addEventListener('click', () => {
  const from = new Date($('rFrom').value).getTime();
  let to = new Date($('rTo').value).getTime();
  const fail = (m) => { $('rangeMsg').innerHTML = `<span class="st critical">✕ ${m}</span>`; };
  if (!from || !to) return fail('시작과 끝을 모두 정해 주세요');
  to = Math.min(to, Date.now());
  if (from >= to) return fail('시작이 끝보다 앞서야 합니다');
  if (to - from < 60000) return fail('1분 이상으로 정해 주세요');
  if (storageInfo && to < Date.now() - storageInfo.keepDays * 86400000) return fail(`${storageInfo.keepDays}일보다 오래된 기록은 지워져서 볼 수 없습니다`);
  FIXED = { from, to };
  RANGE = to - from;
  document.querySelectorAll('button[data-range]').forEach((x) => x.setAttribute('aria-pressed', false));
  $('rangeCustom').setAttribute('aria-pressed', true);
  $('rangeCustom').textContent = `${fmtStamp(from)} ~ ${fmtStamp(to)}`;
  showRangePop(false);
  go(cur.kind, cur.name, cur.page);
});

// 저장소 상태 (전체 현황에 표시)
let storageInfo = null;
const loadStorage = () => fetch('/api/storage').then((r) => r.json()).then((d) => { storageInfo = d; }).catch(() => {});
loadStorage();
setInterval(loadStorage, 10000);

// 지금 보이는 화면의 내용을 다시 그린다 (각 함수가 자기 화면일 때만 동작)
function renderPage() {
  renderAppKpis(); renderActive(); renderErrList(); renderTopology();
  renderServer(); renderProcs(); renderWatch();
  renderGameKpis(); renderGameLists();
  renderEvents(); renderAdd(); renderHome(); renderUrl();
  if (typeof renderWeb === 'function') renderWeb();
  if (typeof renderRoadmap === 'function') renderRoadmap();
}
function redraw() {
  if (showing('app-dash') && !scatter.drag) drawScatter();
  if (showing('game-dash')) drawGameFrames();
  if (showing('game-spike')) drawGameMap();
  charts.forEach((d) => d());
}

// 처음 열 때: 주소에 적힌 자리, 없으면 첫 애플리케이션 → 첫 서버 → 첫 게임
function pickInitial() {
  const [kind, name, page] = location.hash.replace(/^#\//, '').split('/').map(decodeURIComponent);
  if (['events', 'add', 'roadmap', 'alerts', 'users'].includes(kind)) return go(kind, '');
  if (MENUS[kind] && D.targets.has(`${kind}:${name}`)) return go(kind, name, page);
  go('home', '');
}

// ====================================================================
// 스트림
// ====================================================================
function prune() {
  const cut = Date.now() - WINDOW - 5000;
  for (const s of Object.values(D.servers)) while (s.samples.length && s.samples[0].t < cut) s.samples.shift();
  for (const a of Object.values(D.apps)) {
    while (a.stats.length && a.stats[0].t < cut) a.stats.shift();
    let i = 0;
    while (i < a.tx.length && a.tx[i][1] < cut) i++;
    if (i) a.tx.splice(0, i);
  }
  for (const u of Object.values(D.urls)) while (u.checks.length && u.checks[0].t < cut) u.checks.shift();
  for (const w of Object.values(D.webs)) while (w.stats.length && w.stats[0].t < cut) w.stats.shift();
  for (const g of Object.values(D.games)) {
    while (g.series.length && g.series[0].t < cut) g.series.shift();
    let n = 0;
    while (n < g.frames.length && g.frames[n][0] < cut) n++;
    if (n) g.frames.splice(0, n);
    for (const k of ['spikes', 'logs', 'spans', 'notes']) if (g[k].length > 300) g[k].splice(0, g[k].length - 300);
  }
}

// 데이터가 올 때마다 그 대상의 "마지막 수신 시각"을 갱신한다 (목록의 상태 점에 쓰인다)
function seen(kind, name, extra) {
  const key = `${kind}:${name}`;
  let t = D.targets.get(key);
  const fresh = !t;
  if (!t) D.targets.set(key, (t = { kind, name, last: 0 }));
  Object.assign(t, extra);
  t.last = Date.now();
  if (fresh) { renderSide(); if (cur.kind === 'none') go(kind, name); }
  return t;
}
const isCur = (kind, name) => cur.kind === kind && cur.name === name;

// ---------- 사용자 ----------
const ROLE = { admin: '관리자', viewer: '보기 전용' };
const say = (id, ok, text) => { $(id).innerHTML = text ? `<span class="st ${ok ? 'ok' : 'critical'}">${ok ? '✓' : '✕'} ${esc(text)}</span>` : ''; };
async function loadMe() {
  const s = await fetch('/api/auth/state').then((r) => r.json()).catch(() => null);
  if (!s) return;
  if (!s.user) return toLogin();
  ME = s.user;
  $('meBox').hidden = false;
  $('meName').textContent = `${ME.name} · ${ROLE[ME.role]}`;
  document.body.classList.toggle('viewer', !isAdmin());
  renderSide();
}
async function loadUsers() {
  $('userAddPanel').hidden = !isAdmin();
  if (!isAdmin()) {
    $('userList').innerHTML = `<div class="note">${ME ? `<b>${esc(ME.name)}</b> · ${ROLE[ME.role]} 계정으로 들어와 있습니다. ` : ''}계정 목록과 추가는 관리자만 할 수 있습니다.</div>`;
    return;
  }
  const list = await fetch('/api/users').then((r) => (r.ok ? r.json() : [])).catch(() => []);
  $('userList').innerHTML = `<table><thead><tr><th>이름</th><th>권한</th><th>만든 날</th><th class="fit"></th></tr></thead><tbody>${list
    .map((u) => `<tr><td><b>${esc(u.name)}</b>${u.name === ME.name ? ' <span class="note">(나)</span>' : ''}</td><td>${ROLE[u.role]}</td><td>${new Date(u.created).toLocaleDateString('ko-KR')}</td><td class="fit">${u.name === ME.name ? '' : `<button class="btn" type="button" data-deluser="${esc(u.name)}">삭제</button>`}</td></tr>`)
    .join('')}</tbody></table>`;
}
$('meName').addEventListener('click', () => go('users', ''));
$('logout').addEventListener('click', async () => { await postJson('/api/auth/logout', {}); toLogin(); });
$('userAdd').addEventListener('click', async () => {
  const r = await postJson('/api/users', { name: $('uNewName').value.trim(), password: $('uNewPw').value, role: $('uNewRole').value });
  say('userMsg', r.ok, r.ok ? `${r.user.name} 계정을 만들었습니다` : r.error || '만들지 못했습니다');
  if (r.ok) { $('uNewName').value = ''; $('uNewPw').value = ''; loadUsers(); }
});
$('userList').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-deluser]');
  if (!b || !confirm(`${b.dataset.deluser} 계정을 삭제할까요? 이 계정의 로그인은 바로 끊깁니다.`)) return;
  const r = await postJson('/api/users/' + encodeURIComponent(b.dataset.deluser), {}, 'DELETE');
  say('userMsg', r.ok, r.ok ? '삭제했습니다' : r.error || '삭제하지 못했습니다');
  loadUsers();
});
$('pwSave').addEventListener('click', async () => {
  if ($('pwNew').value !== $('pwNew2').value) return say('pwMsg', false, '새 비밀번호 두 개가 서로 다릅니다');
  const r = await postJson('/api/auth/password', { current: $('pwCur').value, next: $('pwNew').value });
  say('pwMsg', r.ok, r.ok ? '비밀번호를 바꿨습니다' : r.error || '바꾸지 못했습니다');
  if (r.ok) for (const id of ['pwCur', 'pwNew', 'pwNew2']) $(id).value = '';
});
loadMe();

function connect() {
  const es = new EventSource('/stream');
  const on = (name, fn) => es.addEventListener(name, (e) => fn(JSON.parse(e.data)));
  const setConn = (ok) => {
    $('connDot').className = `dot ${ok ? 'on' : 'off'}`;
    $('connText').textContent = ok ? '수집 서버 연결됨' : '연결 끊김 · 재시도 중';
  };
  es.onopen = () => setConn(true);
  es.onerror = () => setConn(false);
  on('init', (d) => {
    D.targets = new Map(d.targets.map((t) => [`${t.kind}:${t.name}`, t]));
    D.servers = d.servers; D.apps = d.apps; D.games = d.games; D.urls = d.urls || {}; D.webs = d.webs || {}; D.events = d.events;
    pickInitial();
  });
  on('target', (t) => seen(t.kind, t.name, t));
  on('server', (m) => { seen('server', m.agent, { os: m.os, host: m.info && m.info.host }); bucket('server', m.agent).samples.push(m); if (isCur('server', m.agent)) renderServer(); });
  on('procs', (p) => { seen('server', p.agent); bucket('server', p.agent).procs = p; if (isCur('server', p.agent)) { renderProcs(); renderWatch(); } });
  on('tx', (d) => { seen('app', d.agent); bucket('app', d.agent).tx.push(...d.points); if (isCur('app', d.agent)) renderErrList(); });
  on('active', (d) => { seen('app', d.agent); bucket('app', d.agent).active = d; if (isCur('app', d.agent)) renderActive(); });
  on('stat', (d) => { bucket('app', d.agent).stats.push(d); prune(); if (isCur('app', d.agent)) renderAppKpis(); });
  on('topology', (d) => { bucket('app', d.agent).topology = d.edges; if (isCur('app', d.agent)) renderTopology(); });
  on('game', (d) => {
    seen('game', d.agent);
    const gm = bucket('game', d.agent);
    gm.series.push(d.sec);
    gm.frames.push(...d.frames);
    gm.spikes.push(...d.spikes);
    gm.logs.push(...d.logs);
    gm.spans.push(...d.spans);
    gm.notes.push(...d.notes);
    if (isCur('game', d.agent) && (d.spikes.length || d.logs.length || d.spans.length || d.notes.length)) renderGameLists();
  });
  on('url', (c) => { seen('url', c.agent); const u = bucket('url', c.agent); u.url = c.url; u.interval = c.interval; u.checks.push(c); if (isCur('url', c.agent)) renderUrl(); });
  on('web', (d) => { seen('web', d.agent); bucket('web', d.agent).stats.push(d); });
  on('target-gone', (t) => { D.targets.delete(`${t.kind}:${t.name}`); delete D[STORE[t.kind]][t.name]; if (isCur(t.kind, t.name)) go('home', ''); else renderSide(); });
  on('event', (e) => { D.events.push(e); renderEvents(); });
}

setInterval(() => {
  $('clock').textContent = fmtTime(Date.now());
  renderGameKpis();
  redraw();
}, 500);
// 상태 점과 "응답 없음" 표시는 2초마다 갱신
setInterval(() => { renderSide(); renderHead(); renderHome(); }, 2000);
setInterval(loadDashTop, 5000);
window.addEventListener('resize', redraw);

renderSide();
renderHead();
connect();
