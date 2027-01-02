// 대시보드: 수집 서버의 SSE 스트림을 받아 실시간으로 그린다. 외부 라이브러리 없음.
// 구조: 왼쪽에 대상 목록(서버·애플리케이션·게임), 대상을 고르면 그 종류의 전용 메뉴가 나온다.
const C = {
  surface: '#191919', ink: '#efefef', ink2: '#9c9c9c', grid: '#303030', axis: '#474747',
  blue: '#338ced', orange: '#e76624', good: '#0aac23', warn: '#fbb315', serious: '#f18a59', crit: '#dc3c3d',
  series: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23'], // 선이 여럿인 그래프 (색약 검사를 통과한 순서)
};
// 히트맵용 단일 색상 단계 (많을수록 배경에서 멀어진다: 어두운 화면은 밝게, 밝은 화면은 진하게)
const BLUES = ['#0e3d7e', '#0f4a96', '#1757ac', '#1b64be', '#2370cd', '#257de0', '#338ced', '#519ced', '#6aabf1', '#84b9f3', '#9dc8f7', '#b6d5f8', '#cce3fd'];
const SEQ = [...BLUES];
// 그래프(캔버스)는 CSS 색을 저절로 따라오지 않으므로, 화면 모양이 바뀌면 여기서 읽어 온다
function loadColors() {
  const st = getComputedStyle(document.documentElement), v = (n) => st.getPropertyValue('--' + n).trim();
  Object.assign(C, { surface: v('surface'), surface2: v('surface-2'), ink: v('ink'), ink2: v('ink-2'), grid: v('grid'), axis: v('axis'), blue: v('blue'), orange: v('orange'), good: v('good'), warn: v('warn'), serious: v('serious'), crit: v('crit') });
  C.series.splice(0, 6, ...[1, 2, 3, 4, 5, 6].map((i) => v('s' + i)));
  const light = window.look.theme === 'light';
  SEQ.splice(0, SEQ.length, ...(light ? [...BLUES].reverse() : BLUES));
  C.band = light ? 'rgba(20,24,32,0.06)' : 'rgba(239,239,239,0.10)';
}
loadColors();
const zoomed = () => window.look.zoom; // 글자 크기를 키운 배율. 화면 좌표(rect · clientX)를 CSS 길이로 바꿀 때 나눈다
const mouseAt = (e) => { const r = e.target.getBoundingClientRect(); return { x: (e.clientX - r.left) / zoomed(), y: (e.clientY - r.top) / zoomed() }; }; // 그림 안에서 마우스가 있는 자리 (offsetX 는 배율을 켜면 어긋난다)
const WINDOW = 5 * 60 * 1000;
// 실시간 그래프의 가로 길이: 1분(점 하나하나가 보인다) 또는 5분
let LIVE = (() => { try { return localStorage.getItem('watching.live') === '60000' ? 60000 : WINDOW; } catch { return WINDOW; } })();
const apdexT = () => ((META[`app:${cur.name}`] || {}).apdex) || 500; // 만족도의 기준 시간: 이름표 화면에서 바꾼다
const SPIKE_MS = 50;

// 기간: 0 = 실시간(LIVE), 그 밖에는 지금부터 거슬러 올라간 길이(ms). 과거 데이터는 수집 서버의 저장소에서 받아 온다.
// FIXED 가 있으면 "지금부터 거슬러"가 아니라 정해진 시작~끝 구간을 본다 (그때 RANGE 는 그 구간의 길이)
let RANGE = 0;
let FIXED = null;
let H = { key: '', from: 0, to: 0, rows: [] }; // 기간 그래프용 지표
const HIST = {
  cTps: (r) => r.tps, cResp: (r) => r.avg, cAppAct: (r) => r.active,
  cCpu: (r) => r.cpu, cMem: (r) => r.mem, cGpu: (r) => r.gpu, cGpuMem: (r) => r.gpuMem,
  cUrl: (r) => r.ms,
  cIo: (r) => (r.iow == null ? null : r.iow / 1048576), cIoUtil: (r) => r.ioUtil,
  cRx: (r) => r.rx / 1024, cRx2: (r) => r.rx / 1024, cTx: (r) => r.tx / 1024, cTx2: (r) => r.tx / 1024,
};
// 기간을 고르지 않았을 때(실시간) 목록 · 통계 · 그래프가 함께 쓰는 기간. 화면마다 다르면 숫자를 서로 견줄 수 없다
const LIVE_SPAN = WINDOW;
const rangeQuery = () => { if (FIXED) return `from=${FIXED.from}&to=${FIXED.to}`; const to = Date.now(); return `from=${to - (RANGE || LIVE_SPAN)}&to=${to}`; };
// 구간을 짧게: 오늘이면 시각만, 하루 안이면 날짜는 한 번만
const fmtSpan = (a, b) => { const d = (t) => `${new Date(t).getMonth() + 1}/${new Date(t).getDate()} `, h = (t) => (b - a < 600000 ? fmtTime(t) : fmtTime(t).slice(0, 5)), one = d(a) === d(b); return `${one && new Date().toDateString() === new Date(a).toDateString() ? '' : d(a)}${h(a)} ~ ${one ? '' : d(b)}${h(b)}`; };
// 시각은 언제나 초까지 보여 주고, 오늘 일이 아니면 날짜를 앞에 붙인다
const fmtStamp = (t) => { const d = new Date(t); return (d.toDateString() === new Date().toDateString() ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + fmtTime(t); };
// 그래프의 시각: 점 하나가 1분 넘게 모은 값이면(5시간 넘는 기간) 초는 뜻이 없으므로 뺀다
const fmtPoint = (t, win) => (win > 5 * 3600000 ? fmtStamp(t).slice(0, -3) : fmtStamp(t));

const KIND = { net: '네트워크 장비', server: '서버', app: '애플리케이션', db: '데이터베이스', mw: '미들웨어', web: '브라우저', game: '게임', url: 'URL', job: '정기 작업' };
const KIND_ORDER = ['server', 'net', 'app', 'db', 'mw', 'web', 'url', 'job', 'game']; // 화면에 늘어놓는 순서
// ---------- 데이터 ----------
// 대상별 보관함은 "물려받은 것이 없는" 객체로 둔다: constructor 같은 이름의 대상이 와도 자바스크립트의 기본 속성과 섞이지 않는다.
const bare = (o) => Object.assign(Object.create(null), o || {});
const D = { targets: new Map(), servers: bare(), apps: bare(), games: bare(), urls: bare(), webs: bare(), dbs: bare(), nets: bare(), mws: bare(), jobs: bare(), events: [] };
const KEEP_MS = 10 * 60 * 1000; // 화면이 들고 있는 최근 기록 (수집 서버의 "최근 10분"과 같다. 그래프는 그중 최근 5분을 그린다)
const newDb = () => ({ last: null, samples: [] });
const newWeb = () => ({ stats: [] });
const STORE = { net: 'nets', server: 'servers', app: 'apps', game: 'games', url: 'urls', web: 'webs', db: 'dbs', mw: 'mws', job: 'jobs' };
const newMw = () => ({ tpl: '', product: '', url: '', kpis: [], line: null, last: null, spark: [], firing: [] });
const newUrl = () => ({ url: '', checks: [] });
// 알림 기준 (알림 설정 화면에서 정한 값). 화면의 정상·주의·문제 판정에도 같은 기준을 쓴다.
let RULES = null;
let WATCHES = []; // 프로세스·포트 감시 [{id, server, kind, value}]
const loadRules = () => fetch('/api/settings').then((r) => r.json()).then((d) => { RULES = d.rules; WATCHES = d.watches || []; }).catch(() => {});
loadRules();
setInterval(() => { if (!showing('alerts') && !alertDirty) loadRules(); }, 30000); // 알림 설정을 고치는 중에는 고치던 값을 덮어쓰지 않는다
const RULE_DEF = { server: { cpu: 85, mem: 92, disk: 95 }, app: { errRate: 8, slow: 1500, active: 40 }, db: { conn: 90, lock: 1, space: 90, repl: 60 }, game: { fps: 30 }, web: { jsErr: 5, load: 4000, ajaxFail: 20 } };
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
const newJob = () => ({ mode: '', days: [], runs: [], state: 'wait', last: null });
const EMPTY = { job: newJob(), mw: newMw(), net: newDb(), server: newServer(), app: newApp(), game: newGame(), url: newUrl(), web: newWeb(), db: newDb() };
const MAKE = { job: () => newJob(), mw: () => newMw(), net: () => newDb(), server: () => newServer(), app: () => newApp(), game: () => newGame(), url: () => newUrl(), web: () => newWeb(), db: () => newDb() };
const bucket = (kind, name) => (D[STORE[kind]][name] = D[STORE[kind]][name] || MAKE[kind]());

// 대상에 붙인 이름표 · 묶음 · 담당 · 메모 {'server:web-01': {alias, group, owner, memo}}. 이름(name)은 에이전트가 보내는 값이라 바뀌지 않고, 화면에만 이름표로 보여 준다
let META = bare();
const metaOf = (t) => META[`${t.kind}:${t.name}`] || {};
const nameOf = (t) => metaOf(t).alias || t.name;
const findText = (t) => { const m = metaOf(t); return [t.name, m.alias, m.group, m.owner, t.os, t.host, KIND[t.kind]].filter(Boolean).join(' ').toLowerCase(); };
const fmtLast = (t) => { const d = new Date(t), today = new Date().toDateString() === d.toDateString(); return (today ? '' : `${d.getMonth() + 1}월 ${d.getDate()}일 `) + fmtTime(t).slice(0, 5); };

// 지금 보고 있는 것: {kind, name, page}. kind 는 server·app·game 또는 events·add·none
let cur = { kind: 'none', name: '', page: '' };
const curData = (kind) => (cur.kind === kind && D[STORE[kind]][cur.name]) || EMPTY[kind];
const U = () => curData('url');
const A = () => curData('app');
const SV = () => curData('server');
const G = () => curData('game');
const pageId = () => (MENUS[cur.kind] ? `${cur.kind}-${cur.page}` : cur.kind);
const showing = (id) => pageId() === id;
// 답을 기다리는 사이에 대상 · 기간 · 조건이 바뀌었는지 본다. 바뀌었으면 늦게 온 답을 버린다 (엉뚱한 기간의 값이 그려지지 않게).
//   const same = still(); const r = await fetch(…); if (!same()) return;
const still = (more) => { const sig = () => JSON.stringify([cur.kind, cur.name, RANGE, FIXED, more ? more() : 0]), was = sig(); return () => sig() === was; };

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
// 이 칸 안에 적는 중이거나, 적어 두고 아직 저장하지 않은 것이 있는가 (자동으로 다시 그릴 때 지워지지 않게)
const typing = (box) => (box.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) ||
  [...box.querySelectorAll('input, textarea, select')].some((x) => (x.type === 'checkbox' || x.type === 'radio' ? x.checked !== x.defaultChecked : x.tagName === 'SELECT' ? [...x.options].some((o) => o.defaultSelected) && !x.selectedOptions[0]?.defaultSelected : x.value !== x.defaultValue));

// ---------- 공통 도구 ----------
const $ = (id) => document.getElementById(id);
// 이 PC 의 시계가 수집 서버와 다르면 "지금"을 수집 서버의 시각으로 본다.
// 그러지 않으면 시계가 몇 분만 어긋나도 그래프가 비고 멀쩡한 대상이 "연결 안 됨"으로 보인다
const pcNow = Date.now.bind(Date);
let SKEW = 0;
Date.now = () => pcNow() + SKEW;
function syncClock(now) {
  const d = Number(now) - pcNow();
  if (Number.isFinite(d)) SKEW = Math.abs(d) > 2000 ? Math.round(d) : 0;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtMs = (ms) => (ms >= 3600000 ? `${Math.floor(ms / 3600000)}시간${Math.floor((ms % 3600000) / 60000) ? ` ${Math.floor((ms % 3600000) / 60000)}분` : ''}` : ms >= 120000 ? `${Math.floor(ms / 60000)}분${Math.floor((ms % 60000) / 1000) ? ` ${Math.floor((ms % 60000) / 1000)}초` : ''}` : ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : ms > 0 && ms < 9.95 ? `${+ms.toFixed(1)}ms` : `${Math.round(ms)}ms`);
// 1분 · 5분씩 모아 둔 값은 칸을 쪼갤 수 없어, 고른 기간보다 조금 넓게 센다. 그럴 때는 실제로 센 때를 적는다
const spanNote = (s) => (s && s.kept ? `이 기록은 ${fmtStamp(s.kept).slice(0, -3)} 부터만 남아 있어, 그 뒤의 것만 셌습니다` : s && s.wide ? `${s.step / 60000}분 단위로 모은 값이라 ${fmtSpan(s.from, s.to)} 의 것입니다` : '');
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
// 등급의 기호와 이름은 여기 한 곳에서만 정한다 (알림 메일과 같다)
const LV = { ok: ['✓', '정상'], warning: ['!', '주의'], serious: ['▲', '경고'], critical: ['✕', '심각'], off: ['✕', '연결 안 됨'], idle: ['–', '대기'], unknown: ['?', '알 수 없음'] };
const CALM = new Set(['ok', 'idle', 'unknown']); // 확인하러 갈 문제가 아닌 상태
// 알림 기준의 90% 를 넘었지만 아직 알릴 정도는 아닌 값. 등급은 "정상"으로 두고 값 옆에 글자로만 알린다
const NEAR = 0.9;
const nearText = (g, k, v, name) => { const lim = rule(g, k, name); return ruleOn(g, k, name) && v < lim && v >= lim * NEAR ? `기준에 가까움 · ${lim}%부터 알림` : ''; };
// 쓸 수 있는 공간 가운데 얼마나 찼나 (df 와 같은 셈. 수집 서버의 core/disk.js 와 같다)
const diskPct = (d) => { const all = d.avail == null ? d.total : d.used + d.avail; return all > 0 ? (d.used / all) * 100 : 0; };
const diskMeter = (d, name, more) => {
  const pct = diskPct(d), lim = rule('server', 'disk', name), near = nearText('server', 'disk', pct, name);
  return `<div class="meter"><span>${esc(d.name)}${more && d.fs ? ` <span class="note">${esc(d.fs)}</span>` : ''}</span><div class="track"><div class="fill" style="width:${Math.min(100, pct)}%"></div>${lim > 0 && lim <= 100 ? `<i class="limln" style="left:${lim}%" title="알림 기준 ${lim}%"></i>` : ''}</div><span class="t">${fmtBytes(d.used)} / ${fmtBytes(d.total)}${d.avail == null ? '' : ` · 남음 ${fmtBytes(d.avail)}`} (${pct.toFixed(0)}%)</span>${near ? `<span class="near">! ${near}</span>` : ''}</div>`;
};
const kpiTiles = (tiles) =>
  tiles
    // "29.2 Mbps" · "4ms" 처럼 단위가 붙어 온 값은 숫자만 크게, 단위는 작게 (타일마다 크기가 달라 보이지 않게)
    .map(([t, v, u, s, lv, near]) => { const m = /^(-?[\d.,]+) ?([A-Za-z%]+)$/.exec(v); return m ? [t, m[1], m[2] + (u || ''), s, lv, near] : [t, v, u, s, lv, near]; })
    .map(([t, v, u, s, lv, near]) => `<div class="panel kpi${lv && lv !== 'ok' ? ' lv-' + lv : ''}"><h2>${esc(t)}${lv ? `<span class="st ${lv}">${LV[lv][0]} ${LV[lv][1]}</span>` : ''}</h2><div class="v${String(v).length > 8 ? ' long' : ''}">${esc(v)}<small>${esc(u)}</small></div>${near ? `<div class="near">! ${esc(near)}</div>` : ''}<div class="s" title="${esc(s)}">${esc(s).replace(/알림 기준 [^·]+/, '<span class="limtx">$&</span>')}</div></div>`)
    .join('');
const over = (v, limit, lv = 'warning') => (v >= limit ? lv : 'ok');
const alive = (t) => !!t && (t.kind === 'web' || t.kind === 'job' ? true : t.kind === 'mw' ? !!((D.mws[t.name] || EMPTY.mw).last || {}).ok : t.kind === 'url' ? ((D.urls[t.name] || EMPTY.url).checks.at(-1) || {}).ok === true : Date.now() - t.last < Math.max(15, RULES && RULES.silent ? RULES.silent.value : 0) * 1000); // 알림과 같은 기준으로 "끊김"을 말한다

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
  tip.style.left = `${x / zoomed()}px`;
  tip.style.top = `${y / zoomed()}px`;
}
const hideTip = () => (tip.style.display = 'none');

// ---------- 캔버스 공통 ----------
function fit(cv) {
  const r = cv.getBoundingClientRect();
  const z = zoomed(), d = (window.devicePixelRatio || 1) * z;
  const w = Math.round((r.width / z) * d);
  const h = Math.round((r.height / z) * d);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const g = cv.getContext('2d');
  g.setTransform(d, 0, 0, d, 0, 0);
  g.clearRect(0, 0, r.width / z, r.height / z);
  g.font = '12px system-ui, "Segoe UI", sans-serif';
  return { g, w: r.width / z, h: r.height / z };
}

function drawFrame(g, box, now, yMax, yFmt, win = WINDOW, flow = false) {
  const { L, T, R, B, w, h } = box;
  g.lineWidth = 1;
  g.textBaseline = 'middle';
  g.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const y = Math.round(T + ((h - T - B) * i) / 4) + 0.5;
    g.strokeStyle = i === 4 ? C.axis : C.grid;
    g.beginPath(); g.moveTo(L, y); g.lineTo(w - R, y); g.stroke();
    if (i % 2 === 0) { g.fillStyle = C.ink2; const v = yMax * (1 - i / 4), s = yFmt(v); g.fillText(v < 10 && v % 1 && /^\d+$/.test(s) ? String(+v.toFixed(2)) : s, L - 6, y); } // 2.5 를 3 으로 적지 않는다
  }
  // 시간 눈금: 기간 길이에 맞는 간격으로, 현지 시각의 정각에 맞춘다
  g.textAlign = 'center';
  g.textBaseline = 'top';
  g.fillStyle = C.ink2;
  const M = 60000;
  const most = win <= 10 * M ? Math.max(4, Math.min(13, Math.floor((w - L - R) / 62))) : 8; // 글자가 겹치지 않는 만큼만
  const step = [5000, 10000, 30000, M, 2 * M, 5 * M, 10 * M, 30 * M, 60 * M, 180 * M, 360 * M, 720 * M, 1440 * M].find((s) => win / s <= most + 0.1) || 1440 * M;
  const off = new Date().getTimezoneOffset() * M;
  const start = now - win;
  const tick = win <= 1.5 * M ? 1000 : win <= 10 * M ? 10000 : 0;
  if (tick && ((w - L - R) * tick) / win >= 4) {
    g.strokeStyle = C.axis;
    g.beginPath();
    for (let t = Math.ceil(start / tick) * tick; t <= now; t += tick) { const at = L + ((t - start) / win) * (w - L - R), x = flow ? at : Math.round(at) + 0.5; g.moveTo(x, h - B); g.lineTo(x, h - B + (t % (tick * 5) ? 3 : 5)); }
    g.stroke();
  }
  for (let t = Math.ceil((start - off) / step) * step + off; t <= now; t += step) {
    const x = L + ((t - start) / win) * (w - L - R);
    if (x < L + 16 || x > w - R - 16) continue;
    const d = new Date(t);
    g.fillText(step >= 1440 * M ? `${d.getMonth() + 1}/${d.getDate()}` : step < M ? fmtTime(t) : fmtTime(t).slice(0, 5), x, h - B + 5);
  }
}

// ---------- 선 차트 ----------
const charts = [];
// 실시간 그래프는 화면이 흐르듯 이어서 그린다. 0.5초마다 한 번씩만 그리면 뚝뚝 끊겨 보인다.
// 보이는 그래프만, 눈에 띄게 움직일 만큼(0.2픽셀) 시간이 지났을 때만 그리고, 그리는 데 오래 걸리면 그만큼 쉰다.
const calm = matchMedia('(prefers-reduced-motion: reduce)'); // 움직임을 줄여 달라고 설정한 사람에게는 예전처럼 0.5초마다 그린다
const flowSeen = new WeakSet();
const flowEye = new IntersectionObserver((l) => { for (const e of l) if (e.isIntersecting) flowSeen.add(e.target); else flowSeen.delete(e.target); });
const flowing = (cv, draw, isLive, span) => { flowEye.observe(cv); return Object.assign(draw, { flow: { cv, isLive, span, at: 0, rest: 0 } }); };
const flowExtra = []; // 선 차트가 아닌 실시간 그림 (응답시간 분포, 프레임 시간)
function flowTick(t) {
  requestAnimationFrame(flowTick);
  if (calm.matches) return;
  for (const list of [charts, flowExtra]) for (const d of list) {
    const f = d.flow;
    if (!f || !flowSeen.has(f.cv) || t - f.at < f.rest || !f.isLive()) continue;
    const a = performance.now();
    d();
    f.at = t;
    f.rest = Math.max(30, Math.min(250, (0.2 * f.span()) / Math.max(1, f.cv.width)), (performance.now() - a) * 10);
  }
}
requestAnimationFrame(flowTick);
// 새 값은 1초쯤마다 조금 늦게 도착한다. 도착하는 만큼 뒤를 그리면 선 끝이 튀어나오지 않고 오른쪽에서 이어져 들어온다.
// 값이 드물게(5초 넘게 걸려) 오는 그래프는 늦추지 않는다.
function flowDelay() {
  let last = 0, want = 0, have = null, seen = [], tick = 0, who = '';
  return (data) => {
    const now = Date.now(), t = data.length ? data[data.length - 1].t : 0;
    if (who !== `${cur.kind}:${cur.name}`) { who = `${cur.kind}:${cur.name}`; last = 0; have = null; seen = []; } // 다른 대상으로 옮겼다
    if (t !== last) {
      if (last && t > last && now - tick < 1500) { seen.push(now - last); if (seen.length > 10) seen.shift(); } // 다음 값이 오기 직전, 마지막 값이 얼마나 오래된 것이었나
      last = t;
      const most = seen.length ? [...seen].sort((a, b) => a - b)[Math.floor((seen.length - 1) * 0.9)] : t ? now - t + 1000 : 0;
      want = most > 0 && most <= 5000 ? most + 150 : 0;
    }
    if (have == null) have = want;
    // 늦추는 정도가 바뀔 때도 화면이 튀지 않게, 흐르는 속도의 1/4 안에서만 천천히 맞춘다
    const step = Math.min(1000, now - tick) / 4; tick = now;
    have += Math.max(-step, Math.min(step, want - have));
    return now - have;
  };
}
function lineChart(id, getData, opt) {
  const cv = $(id);
  const isPast = () => RANGE && HIST[id] && H.key === `${cur.kind}:${cur.name}`;
  const flowNow = flowDelay();
  let tipKey = '', tipEvt = null;
  let hoverX = null;
  let hoverEvt = null;
  let geo = null; // 지금 그려진 그래프의 시간 범위 (끌어서 확대할 때 쓴다)
  function draw() {
    const { g, w, h } = fit(cv);
    if (!w) return; // 보이지 않는 화면
    // own: 그래프가 자기 데이터와 기간을 직접 들고 있는 경우 (런타임 화면)
    const own = opt.own ? opt.own() : null;
    const hist = own ? own.past : isPast();
    const glide = !hist && !calm.matches, flow = glide && !own, all = flow ? getData() : null;
    const win = own ? own.to - own.from : hist ? H.to - Math.min(H.from, H.rows.length ? H.rows[0].t : H.from) : LIVE; // 첫 칸이 기간보다 조금 먼저 시작하면 거기에 맞춘다
    const now = own ? own.to : hist ? H.to : flow ? flowNow(all) : Date.now();
    const from = now - win - (flow ? 5000 : 0); // 흐를 때는 왼쪽 밖의 값도 조금 남겨, 선이 끝에서 뚝 잘리지 않고 밀려 나가게 한다
    const data = own ? getData().filter((d) => d.v != null) : hist ? H.rows.map((r) => ({ t: r.t, v: HIST[id](r) })).filter((d) => d.v != null) : (all || getData()).filter((d) => d.t >= from);
    const before = opt.ghost ? opt.ghost().filter((d) => d.t >= now - win && d.t <= now) : [];
    const yMax = opt.max || niceCeil(Math.max(opt.min || 1, ...data.map((d) => d.v), ...before.map((d) => d.v)));
    const box = { L: Math.max(40, Math.ceil(Math.max(...[yMax, yMax / 2].map((v) => g.measureText(opt.fmt(v)).width))) + 8), T: 8, R: 10, B: 20, w, h }; // 긴 눈금 글자(예: 19.1 MB)가 잘리지 않게
    const X = (t) => box.L + ((t - (now - win)) / win) * (w - box.L - box.R);
    const Y = (v) => box.T + (1 - Math.min(v, yMax) / yMax) * (h - box.T - box.B);
    drawFrame(g, box, now, yMax, opt.fmt, win, glide);
    geo = { from: now - win, to: now, L: box.L, R: box.R, w };
    const lim = opt.limit ? opt.limit() : 0;
    if (lim > 0 && lim <= yMax) {
      g.save();
      g.setLineDash([4, 4]); g.strokeStyle = C.warn; g.lineWidth = 1;
      g.beginPath(); g.moveTo(box.L, Math.round(Y(lim)) + 0.5); g.lineTo(w - box.R, Math.round(Y(lim)) + 0.5); g.stroke();
      g.setLineDash([]); g.fillStyle = C.ink2; g.font = '12px system-ui'; g.textAlign = 'right'; g.textBaseline = 'bottom';
      g.fillText(opt.limitName || '알림 기준', w - box.R - 2, Y(lim) - 2);
      g.restore();
    }
    // 배포 시점: 그래프에 세로 점선과 버전 이름을 그린다 (그 뒤로 달라졌는지 바로 보인다)
    for (const m of opt.marks ? opt.marks() : []) {
      if (m.t <= now - win || m.t > now) continue;
      const mx = glide ? X(m.t) : Math.round(X(m.t)) + 0.5;
      g.save();
      g.setLineDash([3, 3]); g.strokeStyle = C.ink2; g.lineWidth = 1;
      g.beginPath(); g.moveTo(mx, box.T); g.lineTo(mx, h - box.B); g.stroke();
      g.setLineDash([]); g.fillStyle = C.ink2; g.font = '12px system-ui'; g.textBaseline = 'top'; g.textAlign = mx > w - 90 ? 'right' : 'left';
      g.fillText('배포 ' + m.label, mx + (mx > w - 90 ? -4 : 4), box.T);
      g.restore();
    }
    // 알림이 울린 때: 아래 축에 등급 색 세모로 표시한다
    let near = null;
    for (const m of HIST[id] || own ? alertMarks(now - win, now) : []) {
      const mx = X(m.t), by = h - box.B;
      g.fillStyle = m.level === 'critical' ? C.crit : m.level === 'serious' ? C.serious : C.warn;
      g.beginPath(); g.moveTo(mx, by - 8); g.lineTo(mx - 5, by); g.lineTo(mx + 5, by); g.fill();
      if (hoverX != null && Math.abs(mx - hoverX) < 9 && (!near || Math.abs(mx - hoverX) < Math.abs(X(near.t) - hoverX))) near = m;
    }
    if (before.length) {
      g.save(); g.setLineDash([3, 4]); g.strokeStyle = C.ink2; g.globalAlpha = 0.7; g.lineWidth = 1.5; g.beginPath();
      const hole = Math.max(win / 30, ((before.at(-1).t - before[0].t) / Math.max(1, before.length - 1)) * 4);
      before.forEach((d, i) => (i && d.t - before[i - 1].t <= hole ? g.lineTo(X(d.t), Y(d.v)) : g.moveTo(X(d.t), Y(d.v)))); g.stroke(); g.restore();
    }
    if (!data.length) return;
    g.save();
    if (flow) { g.beginPath(); g.rect(box.L, 0, w - box.L - box.R, h - box.B + 3); g.clip(); }
    // parts: 값을 무엇이 차지하는지 나누어 쌓아 칠한다 (line 인 것은 쌓지 않고 가는 선으로)
    const parts = opt.parts && !own ? opt.parts() : [], pv = (d, p) => (hist ? p.hist(d.src) : p.live(d.src));
    if (parts.length) {
      const src = (hist ? H.rows : (opt.src ? opt.src() : SV().samples).filter((s) => s.t >= from)).map((s) => ({ t: s.t, src: s }));
      const brk = Math.max(win / 40, src.length > 1 ? ((src.at(-1).t - src[0].t) / (src.length - 1)) * 5 : 0);
      const runs = [];
      for (const d of src) { const r = runs.at(-1); if (r && d.t - r.at(-1).t <= brk) r.push(d); else runs.push([d]); }
      for (const run of runs) {
        const base = run.map(() => 0);
        for (const p of parts) {
          const vals = run.map((d) => pv(d, p));
          if (!vals.some((v) => v != null)) continue;
          g.beginPath();
          if (p.line) { let on = false; vals.forEach((v, i) => { if (v == null) { on = false; return; } if (on) g.lineTo(X(run[i].t), Y(v)); else g.moveTo(X(run[i].t), Y(v)); on = true; }); g.strokeStyle = p.color; g.lineWidth = 1.5; g.stroke(); continue; }
          run.forEach((d, i) => { const y = Y(base[i] + (vals[i] || 0)); if (i) g.lineTo(X(d.t), y); else g.moveTo(X(d.t), y); });
          for (let i = run.length - 1; i >= 0; i--) g.lineTo(X(run[i].t), Y(base[i]));
          g.closePath(); g.globalAlpha = 0.55; g.fillStyle = p.color; g.fill(); g.globalAlpha = 1;
          vals.forEach((v, i) => { base[i] += v || 0; });
        }
      }
      if (hoverX != null) data.src = src;
    }
    g.strokeStyle = C.blue;
    g.lineWidth = 2;
    g.lineJoin = 'round';
    g.beginPath();
    // 기록이 끊긴 구간은 잇지 않는다 (없는 값을 있는 것처럼 보이게 하지 않는다)
    const gap = Math.max(win / 40, ((data.at(-1).t - data[0].t) / Math.max(1, data.length - 1)) * 5);
    data.forEach((d, i) => (i && d.t - data[i - 1].t <= gap ? g.lineTo(X(d.t), Y(d.v)) : g.moveTo(X(d.t), Y(d.v))));
    g.stroke();
    // 앞뒤가 끊겨 혼자 있는 값은 선이 되지 못한다: 점으로 찍어 있다는 것을 보인다
    g.fillStyle = C.blue;
    data.forEach((d, i) => { if ((!i || d.t - data[i - 1].t > gap) && (i === data.length - 1 || data[i + 1].t - d.t > gap)) { g.beginPath(); g.arc(X(d.t), Y(d.v), 3, 0, 7); g.fill(); } });
    if (win <= 65000) { g.fillStyle = C.blue; for (const d of data) { g.beginPath(); g.arc(X(d.t), Y(d.v), 2, 0, 7); g.fill(); } } // 1분 화면에서는 1초마다 찍힌 점이 보인다
    g.restore();
    const shown = flow ? data.filter((d) => d.t >= now - win && d.t <= now) : data;
    if (hoverX != null && shown.length) {
      let best = shown[0];
      for (const d of shown) if (Math.abs(X(d.t) - hoverX) < Math.abs(X(best.t) - hoverX)) best = d;
      const x = X(best.t);
      g.strokeStyle = C.axis; g.lineWidth = 1;
      g.beginPath(); g.moveTo(x + 0.5, box.T); g.lineTo(x + 0.5, h - box.B); g.stroke();
      g.fillStyle = C.blue; g.strokeStyle = C.surface; g.lineWidth = 2;
      g.beginPath(); g.arc(x, Y(best.v), 4, 0, 7); g.fill(); g.stroke();
      const key = `${best.t}|${best.v}|${near ? near.t : ''}|${win}`;
      if (tipEvt === hoverEvt && tipKey === key) return; // 가리키는 값이 그대로면 설명도 그대로 둔다
      tipEvt = hoverEvt; tipKey = key;
      showTip(hoverEvt, `<span class="k">${fmtPoint(best.t, win)}</span><br><b>${esc(opt.tip(best.v))}</b>${data.src ? ((s) => (s ? parts.map((p) => [p, pv(s, p)]).filter((q) => q[1] != null).map(([p, v]) => `<br><i class="sw" style="background:${p.color}"></i>${esc(p.label)} ${v.toFixed(1)}%`).join('') : ''))(data.src.reduce((a, b) => (!a || Math.abs(b.t - best.t) < Math.abs(a.t - best.t) ? b : a), null)) : ''}${near ? `<br><span class="st ${esc(near.level)}">${LEVEL[near.level][0]} ${fmtTime(near.t)} 알림</span> ${esc(near.title)}` : ''}`);
    }
  }
  cv.addEventListener('mousemove', (e) => { hoverX = mouseAt(e).x; hoverEvt = e; draw(); });
  cv.addEventListener('mouseleave', () => { hoverX = null; hideTip(); draw(); });
  if (HIST[id] || opt.own) dragZoom(cv, () => geo, opt.pick);
  charts.push(flowing(cv, draw, () => (opt.own ? !opt.own().past : !isPast()), () => (opt.own ? WINDOW : LIVE)));
}
// 그래프를 옆으로 끌면 그 구간만 크게 본다. 고른 구간은 화면 전체의 "기간"이 되어 다른 그래프와 표도 같은 때를 보여 준다.
// pick(시각) 을 주면, 끌지 않고 한 지점을 눌렀을 때 그때로 가는 단추들이 뜬다: [[글, 할 일], …]
function dragZoom(cv, geoOf, pick) {
  cv.classList.add('zoomable');
  cv.title = pick ? '누르면 그때 무엇이 있었는지 볼 수 있습니다 · 옆으로 끌면 그 구간만 크게 봅니다' : '옆으로 끌면 그 구간만 크게 봅니다';
  cv.addEventListener('mousedown', (e) => {
    const g = geoOf();
    if (e.button || !g || NO_RANGE.has(pageId())) return;
    e.preventDefault();
    const r = cv.getBoundingClientRect(), k = r.width / g.w, x0 = r.left + g.L * k, x1 = r.left + (g.w - g.R) * k; // 그림이 줄어 보여도 맞게 잡는다
    const clip = (x) => Math.max(x0, Math.min(x1, x)), from = clip(e.clientX);
    let to = from, sel = null;
    const move = (m) => {
      to = clip(m.clientX);
      if (!sel && Math.abs(to - from) < 6) return;
      if (!sel) { sel = document.body.appendChild(document.createElement('div')); sel.className = 'zoomsel'; sel.style.top = r.top + 'px'; sel.style.height = r.height - 20 * k + 'px'; }
      sel.style.left = Math.min(from, to) + 'px'; sel.style.width = Math.abs(to - from) + 'px';
    };
    const stop = (cancel) => {
      document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); document.removeEventListener('keydown', esc1, true);
      if (sel) sel.remove();
      const T = (x) => g.from + ((x - x0) / (x1 - x0)) * (g.to - g.from);
      if (!cancel && !sel && pick) return pointMenu(e, Math.min(Date.now(), Math.round(T(from))), pick);
      if (cancel || !sel) return;
      zoomTo(T(Math.min(from, to)), T(Math.max(from, to)));
    };
    const up = () => stop(false);
    const esc1 = (k2) => { if (k2.key === 'Escape') { k2.stopPropagation(); stop(true); } };
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', up); document.addEventListener('keydown', esc1, true);
  });
}
let ptMenu = null;
function pointMenu(e, t, pick) {
  if (ptMenu) ptMenu.shut();
  const el = document.body.appendChild(document.createElement('div')), acts = [...pick(t), ['앞뒤 5분만 크게 보기', () => zoomTo(t - 300000, t + 300000)]];
  el.className = 'ptmenu'; el.setAttribute('role', 'menu'); el.setAttribute('aria-label', '이때로 가기');
  el.innerHTML = `<div class="note">${fmtWhen(t)}</div>${acts.map(([l], i) => `<button type="button" role="menuitem" data-i="${i}">${esc(l)}</button>`).join('')}`;
  const w = el.offsetWidth, h = el.offsetHeight;
  el.style.left = Math.max(8, Math.min(innerWidth - w - 8, e.clientX + 8)) + 'px';
  el.style.top = (e.clientY + h + 16 > innerHeight ? Math.max(8, e.clientY - h - 8) : e.clientY + 8) + 'px';
  const out = (x) => { if (!el.contains(x.target)) shut(); }, key = (x) => { if (x.key === 'Escape') { x.stopPropagation(); shut(); } };
  const shut = () => { el.remove(); ptMenu = null; document.removeEventListener('pointerdown', out, true); document.removeEventListener('wheel', shut, true); document.removeEventListener('touchmove', shut, true); document.removeEventListener('keydown', key, true); removeEventListener('hashchange', shut); };
  document.addEventListener('pointerdown', out, true); document.addEventListener('wheel', shut, true); document.addEventListener('touchmove', shut, true); document.addEventListener('keydown', key, true); addEventListener('hashchange', shut);
  el.addEventListener('click', (x) => { const b = x.target.closest('[data-i]'); if (b) { shut(); acts[b.dataset.i][1](); } });
  ptMenu = { shut };
  hideTip();
}
// 그래프의 한 지점에서 갈 수 있는 곳
const PICK = {
  server: (t) => [['이때 돌던 프로세스 보기', () => window.procView.showAt(cur.name, t > Date.now() - 45000 ? 0 : t)]],
  app: (t) => { const two = (page) => () => { const name = cur.name; setPeriod({ from: t - 60000, to: Math.min(Date.now(), t + 60000) }); go('app', name, page); }; return [['이때 들어온 요청 보기', two('tx')], ['이때 난 에러 보기', two('err')]]; },
};
let zoomFrom = null; // 확대하기 전의 기간
function zoomTo(from, to) {
  if (to - from < 60000) { const c = (from + to) / 2; from = c - 30000; to = c + 30000; } // 통계가 1분 단위로 쌓이므로 그보다 짧게는 고르지 않는다
  to = Math.min(to, Date.now());
  from = Math.min(from, to - 60000);
  if (!zoomFrom) zoomFrom = { range: RANGE, fixed: FIXED };
  setPeriod({ from: Math.round(from), to: Math.round(to) }, true);
  go(cur.kind, cur.name, cur.page);
}
// 지금 보는 대상에서 울린 알림 (해소는 빼고). 실시간은 받아 둔 것으로, 지난 기간은 수집 서버에서 읽는다
const EV_MARKS = { key: '', list: [] };
function alertMarks(from, to) {
  if (!cur.name) return [];
  const mine = (e) => e.level !== 'ok' && e.t > from && e.t <= to;
  if (!RANGE) return D.events.filter((e) => e.target && e.target.kind === cur.kind && e.target.name === cur.name && mine(e));
  const key = `${cur.kind}:${cur.name}:${RANGE}:${FIXED ? FIXED.from : Math.floor(Date.now() / 30000)}`;
  if (EV_MARKS.key !== key) {
    if (!EV_MARKS.key.startsWith(`${cur.kind}:${cur.name}:`)) EV_MARKS.list = [];
    EV_MARKS.key = key;
    const end = FIXED ? FIXED.to : Date.now();
    fetch('/api/events?' + new URLSearchParams({ kind: cur.kind, name: cur.name, level: 'problem', from: end - RANGE, to: end, limit: 200 })).then((r) => (r.ok ? r.json() : null)).then((d) => { if (d && EV_MARKS.key === key) { EV_MARKS.list = d.events; redraw(); } }).catch(() => {});
  }
  return EV_MARKS.list.filter(mine);
}

const n0 = (v) => v.toFixed(0);
// 애플리케이션의 배포 시점 (30초마다 다시 읽는다). 첫 버전은 '배포'가 아니므로 표시하지 않는다
const REL_MARKS = { key: '', at: 0, list: [] };
function relMarks() {
  if (cur.kind !== 'app') return [];
  const k = cur.name;
  if (REL_MARKS.key !== k || Date.now() - REL_MARKS.at > 30000) {
    if (REL_MARKS.key !== k) REL_MARKS.list = [];
    REL_MARKS.key = k; REL_MARKS.at = Date.now();
    fetch(`/api/app/${encodeURIComponent(k)}/releases`).then((r) => (r.ok ? r.json() : null)).then((d) => { if (d && REL_MARKS.key === k) REL_MARKS.list = (d.list || []).slice().sort((a, b) => a.first - b.first).slice(1).map((x) => ({ t: x.first, label: x.rel })); }).catch(() => {});
  }
  return REL_MARKS.list;
}
// 앞날(긴 기간이면 앞주)의 같은 때를 점선으로 겹친다: 지금이 평소와 같은지 바로 보인다
const GHOST = { key: '', at: 0, rows: [], what: '어제' };
function ghost(f) {
  if (cur.kind !== 'app') return [];
  const back = RANGE > 86400000 ? 7 * 86400000 : 86400000, to = FIXED ? FIXED.to : Date.now(), span = RANGE || LIVE;
  if (RANGE > 7 * 86400000) return [];
  const key = `${cur.name}:${RANGE}:${LIVE}:${FIXED ? FIXED.from : ''}`;
  if (GHOST.key !== key || (!FIXED && Date.now() - GHOST.at > 60000)) {
    if (GHOST.key !== key) GHOST.rows = [];
    GHOST.key = key; GHOST.at = Date.now(); GHOST.what = back > 86400000 ? '지난주' : '어제';
    fetch('/api/history?' + new URLSearchParams({ kind: 'app', name: cur.name, from: Math.round(to - span - back), to: Math.round(to - back + (RANGE ? 0 : 120000)) })).then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!d || GHOST.key !== key) return; let l = (Array.isArray(d) ? d : d.rows || []).map((r) => ({ ...r, t: r.t + back })); if (!RANGE && l.length > 60) { const o = []; for (let i = 0; i < l.length; i += 10) { const p = l.slice(i, i + 10), n = p.reduce((a, r) => a + (r.tps || 0), 0); o.push({ t: p[0].t + 5000, tps: n / p.length, avg: n ? p.reduce((a, r) => a + (r.avg || 0) * (r.tps || 0), 0) / n : null }); } l = o; } GHOST.rows = l; $('ghostN').hidden = !l.length; $('ghostN2').hidden = !l.length; for (const e of [$('ghostN'), $('ghostN2')]) e.innerHTML = `<i class="sw" style="background:none;border-top:2px dashed var(--ink-2);height:0;width:14px;border-radius:0;vertical-align:middle"></i> ${GHOST.what} 같은 때`; redraw(); }).catch(() => {});
  }
  return GHOST.rows.map((r) => ({ t: r.t, v: f(r) })).filter((d) => d.v != null);
}
const ghostNow = () => { const l = GHOST.key.startsWith(cur.name + ':') ? GHOST.rows : [], n = Date.now(); let b = null; for (const r of l) if (!b || Math.abs(r.t - n) < Math.abs(b.t - n)) b = r; return b && Math.abs(b.t - n) < 60000 && b.tps != null ? b : null; };
lineChart('cTps', () => A().stats.map((s) => ({ t: s.t, v: s.tps })), { ghost: () => ghost((r) => r.tps), min: 10, fmt: n0, tip: (v) => `${+v.toFixed(1)}건/초`, marks: relMarks, pick: (t) => PICK.app(t) });
lineChart('cResp', () => A().stats.filter((s) => s.tps).map((s) => ({ t: s.t, v: s.avg })), { ghost: () => ghost((r) => (r.tps ? r.avg : null)), min: 100, fmt: n0, tip: (v) => fmtMs(v), limit: () => rule('app', 'slow'), marks: relMarks, pick: (t) => PICK.app(t) });
lineChart('cCpu', () => SV().samples.map((s) => ({ t: s.t, v: s.cpu })), { max: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, limit: () => rule('server', 'cpu'), pick: (t) => PICK.server(t), parts: () => window.serverMore.cpuParts });
// GPU가 여러 장이면 가장 높은 값을 대표로 쓴다
const gpuUtil = (s) => (s && s.gpu && s.gpu.length ? Math.max(...s.gpu.map((g) => g.util || 0)) : null);
const gpuMemPct = (s) => (s && s.gpu && s.gpu.some((g) => g.memTotal) ? Math.max(...s.gpu.map((g) => (g.memTotal ? (g.memUsed / g.memTotal) * 100 : 0))) : null);
const gpuMemOf = (g) => (g.memTotal ? (g.memUsed / g.memTotal) * 100 : 0);
const gpuTop = (s, f) => s.gpu.reduce((a, g) => (f(g) > f(a) ? g : a), s.gpu[0]);
const gpuTemp = (s) => (s && s.gpu && s.gpu.some((g) => g.temp != null) ? Math.max(...s.gpu.map((g) => g.temp || 0)) : null);
lineChart('cGpu', () => SV().samples.filter((s) => gpuUtil(s) != null).map((s) => ({ t: s.t, v: gpuUtil(s) })), { max: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, limit: () => (ruleOn('server', 'gpu') ? rule('server', 'gpu') : undefined) });
lineChart('cGpuMem', () => SV().samples.filter((s) => gpuMemPct(s) != null).map((s) => ({ t: s.t, v: gpuMemPct(s) })), { max: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, limit: () => rule('server', 'gpuMem') });
lineChart('cMem', () => SV().samples.map((s) => ({ t: s.t, v: (s.memUsed / s.memTotal) * 100 })), { max: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, limit: () => rule('server', 'mem'), pick: (t) => PICK.server(t), parts: () => window.serverMore.memParts });
lineChart('cRx', () => SV().samples.map((s) => ({ t: s.t, v: s.netRx / 1024 })), { min: 10, fmt: n0, tip: (v) => `${v.toFixed(1)} KB/s` });
lineChart('cIo', () => SV().samples.filter((s) => s.io).map((s) => ({ t: s.t, v: (s.io.read + s.io.write) / 1048576 })), { min: 1, fmt: (v) => v.toFixed(v < 10 ? 1 : 0), tip: (v) => `${v.toFixed(2)} MB/s` });
lineChart('cIoUtil', () => SV().samples.filter((s) => s.io).map((s) => ({ t: s.t, v: s.io.util })), { min: 100, fmt: n0, tip: (v) => `${v.toFixed(0)}% 바쁨` });
lineChart('cTx', () => SV().samples.map((s) => ({ t: s.t, v: s.netTx / 1024 })), { min: 10, fmt: n0, tip: (v) => `${v.toFixed(1)} KB/s` });
lineChart('cRx2', () => SV().samples.map((s) => ({ t: s.t, v: s.netRx / 1024 })), { min: 10, fmt: n0, tip: (v) => `${v.toFixed(1)} KB/s` });
lineChart('cTx2', () => SV().samples.map((s) => ({ t: s.t, v: s.netTx / 1024 })), { min: 10, fmt: n0, tip: (v) => `${v.toFixed(1)} KB/s` });
lineChart('cUrl', () => U().checks.filter((c) => c.ok).map((c) => ({ t: c.t, v: c.ms })), { min: 100, fmt: n0, tip: (v) => fmtMs(v), src: () => U().checks, parts: () => window.urlView.parts() });
lineChart('gFps', () => G().series.map((s) => ({ t: s.t, v: s.fps })), { min: 60, fmt: n0, tip: (v) => `${v.toFixed(0)} FPS`, limit: () => rule('game', 'fps') });
lineChart('gMem', () => G().series.map((s) => ({ t: s.t, v: s.managedMb })), { min: 100, fmt: n0, tip: (v) => `${v.toFixed(0)} MB` });
lineChart('gFoes', () => G().series.map((s) => ({ t: s.t, v: s.fighting })), { min: 5, fmt: n0, tip: (v) => `${v}마리` });

// ====================================================================
// 애플리케이션
// ====================================================================
// tx 한 건: [id, 종료시각, 응답시간, 에러여부, 서비스, SQL시간, 외부호출시간]

// 에러율로 판단해도 될 만큼 모였는가. 알림과 같은 기준이다 (collector/ingest/ingest.js): 요청이 적으면 5건 이상 · 실패 3건 이상
const enoughErrs = (m) => m.count1 >= 20 || (m.count1 >= 5 && m.errs >= 3);
// 최근 것만 고른다. 요청은 온 차례로 쌓이므로 뒤에서부터 훑어 옛것이 이어지면 멈춘다 (10분치를 매번 다 보지 않게)
function recentTx(tx, since) {
  const out = [];
  for (let i = tx.length - 1, old = 0; i >= 0 && old < 2000; i--) if (tx[i][1] >= since) { out.push(tx[i]); old = 0; } else old++;
  return out.reverse();
}
function appSummary(app) {
  const now = Date.now();
  const s5 = app.stats.slice(-5);
  const cnt5 = s5.reduce((a, s) => a + s.tps, 0);
  const min1 = recentTx(app.tx, now - 60000);
  const errs = min1.filter((p) => p[3]).length;
  let sat = 0, tol = 0;
  const AT = apdexT();
  for (const p of min1) {
    if (p[3]) continue;
    if (p[2] <= AT) sat++;
    else if (p[2] <= AT * 4) tol++;
  }
  return {
    tps: s5.length ? cnt5 / s5.length : 0,
    avg: cnt5 ? s5.reduce((a, s) => a + s.avg * s.tps, 0) / cnt5 : 0,
    errs, count1: min1.length, avg1: min1.length ? min1.reduce((a, p) => a + p[2], 0) / min1.length : 0,
    errRate: min1.length ? (errs / min1.length) * 100 : 0,
    apdex: min1.length ? (sat + tol / 2) / min1.length : null,
    active: app.active.list.length,
    min1,
  };
}
// ---- 과거 구간 보기: 요약 숫자와 분포도도 고른 기간을 따른다 ----
let PAST = { key: '' };
const past = () => (RANGE && cur.kind === 'app' && PAST.key === `app:${cur.name}` ? PAST : null);
const histRows = (kind) => (RANGE && cur.kind === kind && H.key === `${kind}:${cur.name}` ? H.rows : null);
// 한 줄은 몇 초~몇 시간을 모은 칸이다. 수집 서버가 그 칸의 진짜 최고(…Mx) · 최저(…Mn) · 평균(…Av)을 함께 주면 그것을 쓴다: 칸 평균끼리 견주면 잠깐 솟은 값이 사라진다
// 모르면 null 을 낸다
const sideOf = (r, sfx) => { const o = {}; for (const k in r) if (k.endsWith(sfx) && k.length > 2 && r[k] != null) o[k.slice(0, -2)] = r[k]; return o; };
const sane = (v) => (v == null || !isFinite(v) ? null : v);
// 칸 하나를 읽는다: 값 v · 진짜 평균 a · 최고 hi · 최저 lo · 평균 낼 때의 무게 w (무엇의 평균인지에 따라 다르다)
const cellOf = (r, f) => ({ t: r.t, v: sane(f(r)), a: sane(f(sideOf(r, 'Av'))), hi: sane(f(sideOf(r, 'Mx'))), lo: sane(f(sideOf(r, 'Mn'))), w: (r.wt && sane(f(r.wt))) || (r.n > 0 ? r.n : 1) });
// 칸들을 합친다. roughMax · roughMin: 진짜 최고 · 최저를 모르는 칸이 있어 칸 평균끼리 견준 것
const sumCells = (cells) => {
  let sum = 0, n = 0, max = -Infinity, min = Infinity, roughMax = false, roughMin = false;
  for (const c of cells) {
    if (c.v == null) continue;
    const a = c.a ?? c.v; sum += a * c.w; n += c.w; max = Math.max(max, c.hi ?? c.v); min = Math.min(min, c.lo ?? c.v);
    if (c.hi == null) roughMax = true;
    if (c.lo == null) roughMin = true;
  }
  return n ? { avg: sum / n, max, min, roughMax, roughMin } : null;
};
const agg = (rows, f) => sumCells(rows.map((r) => cellOf(r, f)));
const periodText = () => (FIXED ? fmtSpan(FIXED.from, FIXED.to) : !RANGE ? `최근 ${LIVE_SPAN / 60000}분` : `최근 ${RANGE >= 86400000 ? RANGE / 86400000 + '일' : RANGE / 3600000 + '시간'}`);
async function loadPast() {
  if (!RANGE || cur.kind !== 'app') return;
  const key = `app:${cur.name}`, same = still();
  const to = FIXED ? FIXED.to : Date.now();
  const res = await fetch(`/api/app/${encodeURIComponent(cur.name)}/range?from=${to - RANGE}&to=${to}&apdex=${apdexT()}`).catch(() => null);
  const d = res && res.ok ? await res.json() : null;
  if (!d || !same()) return;
  PAST = { key, ...d };
  renderAppKpis();
  redraw();
}
// 서버 · URL 은 이미 받아 둔 과거 그래프 값으로 요약한다
const noRecord = () => kpiTiles([['이 기간', '기록 없음', '', `${periodText()} 에는 받은 값이 없습니다`]]);
const loadingTile = () => kpiTiles([['이 기간', '…', '', `${periodText()} 의 값을 불러오는 중`]]);
// 고른 기간의 요약 타일. list = [제목, 값 꺼내기, 단위, 보일 모양, 함께 적을 것('max' | 'min'), 등급 정하기]
// 그래프 기록은 정해 둔 날까지만 남는다(서버 · 애플리케이션만 더 오래). 그보다 긴 기간을 고르면 실제로 어디부터의 값인지 적는다
const periodTile = (short) => {
  const from = FIXED ? FIXED.from : Date.now() - RANGE, kept = storageInfo ? Date.now() - storageInfo.keepDays * 86400000 : 0;
  return ['보는 기간', periodText(), '', short && from < kept - 300000 ? spanNote({ kept }) : '지금 값이 아니라 고른 기간의 값입니다'];
};
// 확인을 한 번이라도 실패했으면 100% 라고 하지 않는다 (반올림하지 않고 버린다)
const upPct = (v) => (v >= 100 ? '100' : (Math.floor(v * 100 + 1e-6) / 100).toFixed(v < 99 ? 1 : 2));
const spanTiles = (rows, list) => {
  const t = list.map(([title, f, unit, fmt, side = 'max', lv]) => {
    const a = agg(rows, f);
    return a && [`${title} (평균)`, fmt(a.avg), unit, `${a[side === 'min' ? 'roughMin' : 'roughMax'] ? '칸 평균이 ' : ''}${side === 'min' ? '가장 낮았을 때' : '가장 높았을 때'} ${fmt(a[side])}${unit}`, lv ? lv(a) : undefined];
  }).filter(Boolean);
  return t.length ? kpiTiles([...t, periodTile(true)]) : noRecord();
};
function pastTiles(kind) {
  if (!RANGE || cur.kind !== kind) return '';
  const rows = histRows(kind);
  if (!rows) return loadingTile(); // 다 불러오기 전에 지금 값을 보여 주면 고른 기간의 값으로 읽힌다
  const p = periodText();
  if (!rows.some((r) => Object.keys(r).some((k) => k !== 't' && r[k] != null))) return noRecord();
  if (kind === 'url') {
    // 칸마다 확인한 횟수가 다르므로 횟수만큼 무겁게 평균 낸다
    const ms = agg(rows, (r) => r.ms), up = agg(rows, (r) => r.up), sum = (f) => rows.reduce((a, r) => a + (f(r) || 0), 0);
    if (up) up.avg = (sum((r) => r.okn) / sum((r) => r.n)) * 100;
    if (ms) ms.avg = sum((r) => r.ms * r.okn) / sum((r) => r.okn);
    if (!up) return '';
    return kpiTiles([
      ['응답시간 (평균)', !ms ? '–' : ms.avg >= 1000 ? (ms.avg / 1000).toFixed(2) : ms.avg.toFixed(0), !ms ? '' : ms.avg >= 1000 ? 's' : 'ms', ms ? `${p} · 성공한 확인만 · 가장 느렸을 때 ${fmtMs(ms.max)}` : `${p} 동안 성공한 확인이 없음`],
      ['가용률', upPct(up.avg), '%', `${p} 동안 확인에 성공한 비율`, up && up.avg < 100 ? 'warning' : 'ok'],
      ['가장 빨랐을 때', ms ? fmtMs(ms.min) : '–', '', p],
      periodTile(true),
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
  $('aSlowN').textContent = `${RANGE ? periodText() : '최근 1분'} · 누르면 단계별 상세`;
  if (RANGE && !P) { $('aKpis').innerHTML = loadingTile(); $('aSlow').innerHTML = ''; return; }
  if (P) {
    const s = P.sum, p = periodText();
    const tps = s.secs ? s.reqs / s.secs : 0, errRate = s.reqs ? (s.errs / s.reqs) * 100 : 0;
    $('aKpis').innerHTML = !s.reqs ? noRecord() : kpiTiles([
      ['처리한 요청', s.reqs >= 10000 ? (s.reqs / 10000).toFixed(1) + '만' : Math.round(s.reqs), '건', `${p} · 기록이 있는 동안 초당 평균 ${tps.toFixed(1)}건`],
      ['평균 응답시간', s.avg >= 1000 ? (s.avg / 1000).toFixed(2) : s.avg.toFixed(0), s.avg >= 1000 ? 's' : 'ms', `${p} · ${ruleText('app', 'slow', 'ms')}`, over(s.avg, rule('app', 'slow'), 'serious')],
      ['에러율', errRate.toFixed(1), '%', `${Math.round(s.reqs)}건 중 ${Math.round(s.errs)}건 실패 · ${ruleText('app', 'errRate', '%')}`, s.reqs >= 20 ? over(errRate, rule('app', 'errRate'), 'critical') : s.errs ? '' : 'ok'],
      ['사용자 만족도 (Apdex)', s.apdex == null ? '–' : s.apdex.toFixed(2), '', s.apdex == null ? `요청 한 건씩의 기록은 ${keepTx()}까지만 남습니다` : `1.00이 만점 · ${apdexT() / 1000}초 안에 응답한 비율`],
      ['보는 기간', p, '', '지금 값이 아니라 고른 기간의 값입니다'],
    ]);
    $('aSlow').innerHTML = slowTable(P.slow, `이 기간에는 요청 기록이 남아 있지 않습니다 (${keepTx()}까지 보관)`);
    $('aEvents').innerHTML = eventLines(targetEvents('app', cur.name, 7));
    return;
  }
  const m = appSummary(A());
  $('aKpis').innerHTML = kpiTiles([
    ['초당 처리량 (TPS)', m.tps.toFixed(1), '건/초', ((y) => (y ? `최근 5초 평균 · ${GHOST.what} 이때 ${y.tps.toFixed(1)}` : '최근 5초 평균 · 많을수록 바쁨'))(ghostNow())],
    // 최근 5초에 요청이 없었으면 최근 1분 평균을, 그것도 없으면 – 를 보인다 (0ms 로 보이면 아주 빠른 줄 안다)
    ((v, span) => ['평균 응답시간', !v ? '–' : v >= 1000 ? (v / 1000).toFixed(2) : v.toFixed(0), !v ? '' : v >= 1000 ? 's' : 'ms', v || m.count1 ? `${span} · ${ruleText('app', 'slow', 'ms')}` : '최근 1분 동안 요청 없음', over(v, rule('app', 'slow'), 'serious')])(m.tps ? m.avg : m.avg1, m.tps ? '최근 5초' : '최근 1분'),
    ['에러율', m.count1 ? m.errRate.toFixed(1) : '–', m.count1 ? '%' : '', m.count1 ? `최근 1분 ${m.count1}건 중 ${m.errs}건 실패 · ${ruleText('app', 'errRate', '%')}` : '최근 1분 동안 요청 없음', enoughErrs(m) ? over(m.errRate, rule('app', 'errRate'), 'critical') : 'ok'],
    ['사용자 만족도 (Apdex)', m.apdex == null ? '–' : m.apdex.toFixed(2), '', `1.00이 만점 · ${apdexT() / 1000}초 안에 응답한 비율`],
    ['지금 처리 중인 요청', m.active, '건', `액티브 트랜잭션 · ${ruleText('app', 'active', '건')}`, over(m.active, rule('app', 'active'), 'serious')],
    ...((u) => (u == null ? [] : [['지금 쓰는 사람', u.toLocaleString('ko-KR'), '명', '최근 5분에 요청을 보낸 접속 IP 의 수']]))((A().stats.at(-1) || {}).users),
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
let topAt = { key: '', t: 0 };
async function loadDashTop() {
  if (!showing('app-dash')) return;
  const name = cur.name, same = still(() => cur.page), key = `${name}|${RANGE}|${FIXED ? FIXED.from : ''}`;
  // 긴 기간의 집계는 값이 천천히 바뀌므로 덜 자주 부른다 (정해 둔 과거 구간은 한 번이면 된다)
  const every = FIXED ? Infinity : RANGE >= 86400000 ? 60000 : RANGE ? 20000 : 0;
  if (topAt.key === key && Date.now() - topAt.t < every) return;
  const res = await fetch(`/api/app/${encodeURIComponent(name)}/stats?${rangeQuery()}`).catch(() => null);
  const d = res && res.ok ? await res.json() : null;
  if (!d || !same()) return;
  topAt = { key, t: Date.now() };
  const top = d.services.slice(0, 6);
  const max = Math.max(1, ...top.map((s) => s.total));
  $('aTop').innerHTML = top.length
    ? `<table><thead><tr><th>기능 · 시간 비중</th><th class="num">건수</th><th class="num">평균</th><th class="num">에러</th></tr></thead><tbody>${top
        .map((s) => `<tr><td class="mono" title="${esc(s.service)}">${esc(s.service)}<div class="track under"><div class="fill" style="width:${(s.total / max) * 100}%"></div></div></td><td class="num">${s.count}</td><td class="num">${fmtMs(s.avg)}</td><td class="num">${s.errors ? `<span class="st critical">✕ ${s.errors}</span>` : '0'}</td></tr>`)
        .join('')}</tbody></table>${RANGE && d.byMin && d.span && d.span.m.kept ? `<div class="note">${spanNote(d.span.m)}</div>` : ''}`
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
  if (window.activeView) window.activeView.card($('activeList'), list);
}

// 응답시간 분포 (분포도 / 히트맵)
const scatter = { cv: $('scatter'), mode: 'scatter', filter: 'all', drag: null, geo: null };
const FILTERS = { all: () => true, err: (p) => p[3], sql: (p) => p[5] >= 300, api: (p) => p[6] >= 500 };

function scatterInsts(every) {
  const set = new Set(); for (const p of every) if (p[15]) set.add(p[15]);
  const l = [...set].sort(), sig = l.join('\n'), el = $('scatterInst');
  if (el.dataset.sig === sig) return;
  el.dataset.sig = sig; el.hidden = l.length < 2;
  if (!set.has(scatter.inst)) scatter.inst = '';
  el.innerHTML = '<option value="">모든 인스턴스</option>' + l.map((x) => `<option value="${esc(x)}"${x === scatter.inst ? ' selected' : ''}>${esc(x)}</option>`).join('');
}
function drawScatter() {
  const { g, w, h } = fit(scatter.cv);
  if (!w) return;
  let now = Date.now();
  const box = { L: 46, T: 10, R: 10, B: 20, w, h };
  const P = past();
  const W = P ? P.to - P.from : LIVE; // 과거 구간을 볼 때는 그 구간 전체를 그린다
  if (P) now = P.to;
  const every = P ? P.points.filter((p) => p[1] >= now - W) : recentTx(A().tx, now - W);
  scatterInsts(every);
  const pts = every.filter((p) => FILTERS[scatter.filter](p) && (!scatter.inst || p[15] === scatter.inst));
  let maxEl = 1000;
  for (const p of pts) if (p[2] > maxEl) maxEl = p[2];
  // 세로 눈금: 고른 값이 있으면 그대로, 자동이면 가장 긴 요청까지. 다만 몇 건만 유난히 길면(1% 미만) 나머지가 바닥에 붙지 않게 10초에서 자른다
  const long = maxEl > 10000 ? pts.filter((p) => p[2] > 10000).length : 0;
  const yMax = scatter.top || (long && long < pts.length * 0.01 ? 10000 : niceCeil(maxEl));
  const over = pts.filter((p) => p[2] > yMax).length, errs = pts.filter((p) => p[3]).length;
  if (scatter.said !== `${pts.length}|${errs}|${over}|${yMax}|${scatter.mode}`) { scatter.said = `${pts.length}|${errs}|${over}|${yMax}|${scatter.mode}`; scatterLegend({ n: pts.length, errs, over, yMax, every: P ? P.every : 1, all: P && P.every > 1 && scatter.filter === 'all' && !scatter.inst ? P.sum : null }); }
  const pw = w - box.L - box.R;
  const ph = h - box.T - box.B;
  const X = (t) => box.L + ((t - (now - W)) / W) * pw;
  const Y = (v) => box.T + (1 - Math.min(v, yMax) / yMax) * ph;
  scatter.geo = { box, now, yMax, pw, ph, pts, X, Y };
  drawFrame(g, box, now, yMax, (v) => (v >= 1000 ? `${v / 1000}s` : `${v}ms`), W, !P && !calm.matches);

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
    g.fillStyle = C.band;
    g.strokeStyle = C.ink;
    g.lineWidth = 1;
    const x = Math.min(d.x0, d.x1), y = Math.min(d.y0, d.y1);
    g.fillRect(x, y, Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
    g.strokeRect(x + 0.5, y + 0.5, Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
  }
}

flowExtra.push(flowing(scatter.cv, drawScatter, () => showing('app-dash') && scatter.mode !== 'heat' && !scatter.drag && !past(), () => LIVE));

function scatterLegend(c = { n: 0, errs: 0, over: 0, yMax: 0 }) {
  const top = c.over ? `<span class="c-warning">▲ ${fmtMs(c.yMax)} 를 넘어 맨 위에 붙인 요청 ${c.over}건</span>` : '';
  $('scatterLegend').innerHTML =
    scatter.mode === 'heat'
      ? `<span>건수 적음</span><span>${SEQ.filter((_, i) => i % 2 === 0).map((c) => `<i class="sw" style="background:${c};border-radius:0"></i>`).join('')}</span><span>많음</span><span>모두 ${(c.all ? c.all.tx : c.n).toLocaleString('ko-KR')}건${c.every > 1 ? ` (그중 ${c.n.toLocaleString('ko-KR')}건을 골라 그림)` : ''}</span>${top}`
      : `<span><i class="sw" style="background:var(--blue)"></i>정상 ${(c.all ? c.all.tx - c.all.txFail : c.n - c.errs).toLocaleString('ko-KR')}건</span><span><b style="color:var(--crit)">✕</b>에러 ${(c.all ? c.all.txFail : c.errs).toLocaleString('ko-KR')}건</span><span>${c.every > 1 ? `그중 ${(c.n - c.errs).toLocaleString('ko-KR')} · ${c.errs.toLocaleString('ko-KR')}개만 골라 점으로 그렸습니다` : '점 하나 = 요청 1건'}</span>${top}`;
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

// 끄는 동안 마우스가 그래프 밖으로 나가도 이어지게, 이동은 화면 전체에서 받고 영역은 그래프 가장자리까지만 잡는다
const scatterTo = (d, e) => {
  const r = scatter.cv.getBoundingClientRect(), z = zoomed();
  d.x1 = Math.max(0, Math.min(r.width, e.clientX - r.left)) / z;
  d.y1 = Math.max(0, Math.min(r.height, e.clientY - r.top)) / z;
};
scatter.cv.addEventListener('mousedown', (e) => {
  if (e.button) return;
  e.preventDefault(); // 밖으로 나갔을 때 글자가 선택되지 않게
  scatter.drag = { x0: mouseAt(e).x, y0: mouseAt(e).y, x1: mouseAt(e).x, y1: mouseAt(e).y };
  hideTip();
});
window.addEventListener('mousemove', (e) => {
  if (!scatter.drag) return;
  if (e.buttons & 1) scatterTo(scatter.drag, e); else scatter.drag = null; // 놓은 것을 받지 못했으면 그만둔다
  drawScatter();
});
scatter.cv.addEventListener('mousemove', (e) => {
  if (scatter.drag) return;
  const geo = scatter.geo;
  if (!geo) return;
  if (scatter.mode === 'heat' && geo.heat) {
    const { NX, NY, cells, cw, ch } = geo.heat;
    const cx = Math.floor((mouseAt(e).x - geo.box.L) / cw);
    const cy = Math.floor((geo.box.T + geo.ph - mouseAt(e).y) / ch);
    const n = cx >= 0 && cx < NX && cy >= 0 && cy < NY ? cells.get(cx * NY + cy) : 0;
    if (!n) return hideTip();
    const lo = (cy / NY) * geo.yMax, hi = ((cy + 1) / NY) * geo.yMax;
    return showTip(e, `<span class="k">${fmtMs(lo)} ~ ${fmtMs(hi)}</span><br><b>${n}건</b>`);
  }
  const p = nearestPoint(mouseAt(e).x, mouseAt(e).y, 8);
  if (!p) return hideTip();
  showTip(e, `<b>${esc(p[4])}</b><br><span class="k">${fmtTime(p[1])}</span> · ${fmtMs(p[2])}${p[3] ? ` · <span style="color:var(--crit)">✕ 에러</span>` : ''}`);
});
scatter.cv.addEventListener('mouseleave', hideTip);
$('scatterInst').addEventListener('change', (e) => { scatter.inst = e.target.value; drawScatter(); });
$('scatterTop').addEventListener('change', (e) => { scatter.top = Number(e.target.value); drawScatter(); });
window.addEventListener('mouseup', (e) => {
  const d = scatter.drag;
  if (!d) return;
  scatter.drag = null;
  // 이동 이벤트 없이 놓는 경우에도 놓은 위치를 끝점으로 쓴다
  scatterTo(d, e);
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
    if (sel.length) openDrawer(sel, `선택한 요청 ${sel.length}건`);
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
const readable = (u) => { try { return decodeURI(u); } catch { return u; } };
// 기능 이름과 앞이 같으면 다른 부분(? 뒤)만 적는다
const shortUrl = (p) => { const path = p[4].replace(/^[A-Z]+ /, ''); return readable(p[9].startsWith(path + '?') ? p[9].slice(path.length) : p[9]); };
// 요청 목록에 더 볼 수 있는 열. 고른 것은 이 브라우저에 기억한다. 자리는 수집 서버가 보내는 줄(searchTx)의 순서다
const XCOL = { sqln: ['SQL 횟수', 10, (v) => `${v}번`], apin: ['외부 호출', 11, (v) => `${v}번`], fetch: ['조회한 행', 12, (v) => `${Number(v).toLocaleString('ko-KR')}행`], cpu: ['CPU', 13, (v) => fmtMs(v)], ip: ['접속 IP', 14, null], inst: ['서버', 15, null], stk: ['스택', 16, (v) => `${v}장`], err: ['에러 내용', 17, null] };
let xcols = (() => { try { return JSON.parse(localStorage.getItem('wTxCols') || '[]').filter((k) => XCOL[k]); } catch { return []; } })();
const xcell = (k, p) => { const [n, i, f] = XCOL[k], v = p[i], no = v == null || v === ''; return `<td class="x ${f ? 'num' : 'fit mono'}${no ? ' none' : ''}" data-l="${n}"${f || no ? '' : ` title="${esc(v)}"`}>${no ? '–' : f ? f(v) : esc(String(v).length > 44 ? String(v).slice(0, 43) + '…' : v)}</td>`; };
const txTable = (rows, scale, noLegend, xs = []) => {
  const max = scale || Math.max(1, ...rows.map((p) => p[2]));
  return (noLegend ? '' : partLegend) +
    `<table class="txlist"><thead><tr><th class="fit">결과</th><th class="fit">시각</th><th${xs.length ? ' style="min-width:170px"' : ''}>기능 (주소)</th><th class="num">걸린 시간</th><th style="width:${xs.length > 3 ? 14 : xs.length ? 24 : 36}%">어디서 시간을 썼나</th>${xs.map((k) => `<th class="${XCOL[k][2] ? 'num' : 'fit'}">${XCOL[k][0]}</th>`).join('')}</tr></thead><tbody>` +
    rows.map((p) =>
      `<tr class="click${p[0] === selectedTx ? ' sel' : ''}" data-id="${esc(p[0])}"><td class="fit">${p[3] ? `<span class="st critical">✕ 실패${p[8] ? ' ' + p[8] : ''}</span>` : p[8] >= 400 ? `<span class="st warning" title="응답 코드 ${p[8]} · 에러가 난 것은 아니지만 요청이 받아들여지지 않았습니다">! ${p[8]}</span>` : '<span class="st ok">✓ 성공</span>'}</td><td class="fit note">${fmtTime(p[1])}</td><td class="mono" title="${esc(p[4])}${p[9] ? `\n${esc(readable(p[9]))}` : ''}">${p[7] ? `<span class="hop" title="다른 서비스까지 이어진 요청입니다">⇄${p[7] > 1 ? ' ' + p[7] : ''}</span>` : ''}${esc(p[4])}${p[9] && !p[4].endsWith(' ' + p[9]) ? `<span class="rurl">${esc(shortUrl(p))}</span>` : ''}</td><td class="num dur">${fmtMs(p[2])}</td><td><div class="trk">${timeBar(p, max)}</div></td>${xs.map((k) => xcell(k, p)).join('')}</tr>`,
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
// 수집 서버가 정렬해 주는 것 (요청 찾기에서만)
const MORE_SORTS = { sql: 'SQL 시간이 긴 순', sqln: 'SQL 횟수가 많은 순', api: '외부 호출이 긴 순', fetch: '많이 조회한 순', cpu: 'CPU 를 많이 쓴 순' };
function listView(id, rows, emptyText, firstSort) {
  const st = (LISTS[id] = LISTS[id] || { sort: firstSort || 'slow', page: 0, sig: '' });
  const sig = `${cur.name}:${rows.length}:${rows.length ? rows[0][0] + rows[rows.length - 1][0] : ''}`;
  if (sig === st.sig && $(id).firstChild && (rows.length || st.emptyText === emptyText)) return; // 내용이 같으면 다시 그리지 않는다 (스크롤 유지)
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
    `<div class="listbar"><span class="note">정렬</span>${Object.entries(SORTS).map(([k, [label]]) => `<button class="chip" type="button" data-sort="${k}" aria-pressed="${st.sort === k}">${label}</button>`).join('')}${st.remote ? `<select class="inp slim" data-more-sort aria-label="다른 정렬"><option value="">다른 정렬…</option>${Object.entries(MORE_SORTS).map(([k, n]) => `<option value="${k}"${st.sort === k ? ' selected' : ''}>${n}</option>`).join('')}</select><details class="colpick"><summary class="chip">열 고르기</summary><div>${Object.entries(XCOL).map(([k, [n]]) => `<label class="check"><input type="checkbox" data-xcol="${k}"${xcols.includes(k) ? ' checked' : ''}> ${n}</label>`).join('')}</div></details><button class="chip" type="button" data-txcsv title="조건에 맞는 요청을 5,000건까지 표 파일로 받습니다">CSV 로 받기</button>` : ''}${partLegend.replace(' style="margin:0 0 6px"', '')}` +
    `<span class="pager"><span class="pg">${from + 1}–${from + slice.length}번째 / 조건에 맞는 ${total.toLocaleString()}건</span><button class="chip" type="button" data-pg="-1" ${st.page ? '' : 'disabled'}>‹ 이전</button><span class="pg">${st.page + 1} / ${pages.toLocaleString()}쪽</span><button class="chip" type="button" data-pg="1" ${st.page < pages - 1 ? '' : 'disabled'}>다음 ›</button></span></div>` +
    `<div class="listbox">${txTable(slice, scale, true, st.remote ? xcols : [])}</div>`;
  box.querySelector('.listbox').scrollTop = top;
}
$('txResult').addEventListener('change', (e) => {
  const st = LISTS.txResult, s = e.target.closest('[data-more-sort]'), c = e.target.closest('[data-xcol]');
  if (s && s.value) { st.sort = s.value; st.page = 0; st.remote(); }
  if (c) { xcols = Object.keys(XCOL).filter((k) => (k === c.dataset.xcol ? c.checked : xcols.includes(k))); try { localStorage.setItem('wTxCols', JSON.stringify(xcols)); } catch { /* 저장할 수 없으면 이번만 */ } drawList('txResult', true); $('txResult').querySelector('.colpick').open = true; }
});
document.addEventListener('click', (e) => { for (const d of document.querySelectorAll('.colpick[open]')) if (!d.contains(e.target) && document.contains(e.target)) d.open = false; });
$('txResult').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-txcsv]'), st = LISTS.txResult;
  if (!b) return;
  b.disabled = true;
  const q = new URLSearchParams(st.asked); q.set('offset', '0'); q.set('limit', '5000');
  const res = await fetch(`/api/app/${encodeURIComponent(cur.name)}/tx?${q}&${st.range}`).catch(() => null);
  b.disabled = false;
  if (!res || !res.ok) return;
  const rows = (await res.json()).rows, C2 = [['시각', (p) => `${fmtStamp(p[1])}`], ['결과', (p) => (p[3] ? '실패' : '성공')], ['응답 코드', (p) => p[8]], ['기능', (p) => p[4]], ['주소', (p) => p[9]], ['걸린 시간(ms)', (p) => p[2]], ['SQL(ms)', (p) => p[5]], ['외부 호출(ms)', (p) => p[6]], ...Object.values(XCOL).map(([n, i]) => [n, (p) => p[i]]), ['요청 ID', (p) => p[0]]];
  const cell = (v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : `"${(/^[=+\-@\t]/.test(v || '') ? "'" : '') + String(v == null ? '' : v).replace(/"/g, '""')}"`);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + [C2.map(([n]) => cell(n)).join(','), ...rows.map((p) => C2.map(([, f]) => cell(f(p))).join(','))].join('\r\n')], { type: 'text/csv' }));
  a.download = `watching-${cur.name}-요청.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});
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
// 주소가 #/tree/요청ID 이면 이 창은 그 요청의 호출 트리만 보여 준다
const TREE_ID = (/^#\/tree\/([^/]+)/.exec(location.hash) || [])[1] || '';
if (TREE_ID) document.body.classList.add('treewin');
function openDrawer(points, title) {
  const rows = [...points].sort((a, b) => b[2] - a[2]).slice(0, 300);
  $('drawerTitle').textContent = title;
  $('drawerSub').textContent = points.length > 300 ? '느린 순 상위 300건' : points.length > 1 ? '느린 순' : '';
  $('txList').innerHTML = txTable(rows, false);
  $('txList').style.display = rows.length === 1 ? 'none' : ''; // 한 건이면 상세만
  $('txSplit').hidden = rows.length === 1;
  $('txDetail').scrollTop = 0;
  $('drawer').classList.remove('sized'); // 새로 열면 목록이 짧을 때 빈칸이 남지 않게 다시 담긴 만큼만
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
  if (tr && e.target.closest('.hop')) window.txView.first('multi'); // ⇄ 표시를 누르면 거친 서비스의 그림부터
  if (tr) loadTx(tr.dataset.id);
});
$('drawerClose').addEventListener('click', () => (TREE_ID ? closeTree() : closeDrawer()));
// 호출 트리만 새 창에서 크게 본다. 창마다 다른 요청을 띄워 두고 견줄 수 있다
// 트리 창에서 대시보드의 메뉴를 새 탭으로 연다. 지난 요청이면 그때(앞뒤 20분)를 본다
function treeTo(app, page, t) {
  const now = Date.now();
  window.open(`/#/app/${encodeURIComponent(app || '')}/${page}${now - t < 240000 ? '' : `?t=${t - 1200000}-${Math.min(now, t + 1200000)}`}`, '_blank');
}
window.openTree = (id, tab) => { const h = '#/tree/' + encodeURIComponent(id) + (tab ? '/' + tab : ''); const w = window.open('/' + h, '_blank', 'popup,width=1280,height=900'); if (!w) location.hash = h; };
// 새 창이면 창을 닫고, 새 창을 막아 같은 자리에서 연 것이면 그 애플리케이션 화면으로 돌아간다
let treeApp = '';
const closeTree = () => { if (window.opener) window.close(); else location.hash = treeApp ? '#/app/' + encodeURIComponent(treeApp) + '/tx' : '#/home'; };
// 목록과 상세 사이의 경계선: 끌거나 화살표 키로 크기를 나눈다. 정한 크기는 다음에 열 때도 쓴다
{
  const bar = $('txSplit'), box = $('drawer'), list = $('txList');
  const room = () => box.getBoundingClientRect().bottom - list.getBoundingClientRect().top; // 목록 + 경계선 + 상세
  const put = (r) => { box.style.setProperty('--listh', (r * 100).toFixed(2) + '%'); bar.setAttribute('aria-valuenow', Math.round(r * 100)); };
  const save = (r) => { try { if (r) localStorage.setItem('wListH', r.toFixed(4)); else localStorage.removeItem('wListH'); } catch { /* 저장할 수 없으면 이번만 */ } };
  let now = 0;
  const size = (px) => { // 어느 쪽도 사라지지 않게: 목록은 한두 줄, 상세는 넉넉히 남긴다
    const all = box.getBoundingClientRect().height, z = all / box.offsetHeight || 1;
    now = Math.max(64 * z, Math.min(room() - 150 * z, px)) / all;
    put(now); box.classList.add('sized');
  };
  const reset = () => { now = 0; box.style.removeProperty('--listh'); box.classList.remove('sized'); bar.setAttribute('aria-valuenow', 42); save(0); };
  try { const r = Number(localStorage.getItem('wListH')); if (r > 0.03 && r < 0.95) put(r); else bar.setAttribute('aria-valuenow', 42); } catch { /* 처음 크기 */ }
  bar.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    const from = e.clientY, h = list.getBoundingClientRect().height;
    let moved = false;
    bar.setPointerCapture(e.pointerId); bar.classList.add('on');
    const move = (v) => { if (!moved && Math.abs(v.clientY - from) < 3) return; moved = true; size(h + v.clientY - from); };
    const end = () => { bar.removeEventListener('pointermove', move); bar.removeEventListener('pointerup', end); bar.removeEventListener('pointercancel', end); bar.classList.remove('on'); if (moved) save(now); };
    bar.addEventListener('pointermove', move); bar.addEventListener('pointerup', end); bar.addEventListener('pointercancel', end);
  });
  bar.addEventListener('dblclick', reset);
  bar.addEventListener('keydown', (e) => {
    const d = { ArrowUp: -40, ArrowDown: 40, Home: -1e5, End: 1e5 }[e.key];
    if (!d) return;
    e.preventDefault(); size(list.getBoundingClientRect().height + d); save(now);
  });
}
// 상세 패널 넓게 보기: 여러 서비스를 거친 깊은 흐름은 좁은 패널에서 이름이 잘린다
const setWide = (on) => {
  $('drawer').classList.toggle('wide', on);
  $('drawerWide').setAttribute('aria-pressed', on);
  $('drawerWide').textContent = on ? '좁게 보기' : '넓게 보기';
};
setWide((() => { try { return localStorage.getItem('wDrawerWide') === '1'; } catch { return false; } })());
$('drawerWide').addEventListener('click', () => {
  const on = !$('drawer').classList.contains('wide');
  setWide(on);
  try { localStorage.setItem('wDrawerWide', on ? '1' : '0'); } catch { /* 저장할 수 없으면 이번만 */ }
});
document.addEventListener('keydown', (e) => { if (e.key !== 'Escape' || !$('drawer').classList.contains('open')) return; if (!window.txView.unpick() && !TREE_ID) closeDrawer(); }); // 그림에서 고른 것이 있으면 먼저 그것만 푼다
// 검색 결과·에러 목록의 행을 누르면 그 한 건을 상세 패널로 연다
for (const id of ['txResult', 'errList', 'aSlow']) {
  $(id).addEventListener('mousedown', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    if (e.target.closest('.hop')) window.txView.first('multi');
    const P = past();
    const p = (id === 'txResult' ? lastSearch : id === 'aSlow' && P ? P.slow : A().tx).find((x) => x[0] === tr.dataset.id);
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
async function loadTx(id) {
  selectedTx = id;
  document.querySelectorAll('tr[data-id]').forEach((tr) => tr.classList.toggle('sel', tr.dataset.id === id));
  const box = $('txDetail'), other = box.dataset.shown !== id;
  const res = await fetch(`/api/tx/${encodeURIComponent(id)}`);
  if (selectedTx !== id) return;
  if (!res.ok) { box.innerHTML = `<div class="empty">이 번호의 요청을 찾을 수 없습니다. 보관 기간(${keepTx()})이 지났거나 번호가 다릅니다</div>`; return; }
  const x = await res.json();
  if (x.id !== id) { selectedTx = id = x.id; } // 추적 번호로 열었다: 그 흐름의 첫 요청이 온다
  if (!TREE_ID) fetch(`/api/work-of/${encodeURIComponent(id)}`).then((r) => (r.ok ? r.json() : null)).then((w) => {
    if (!w || !w.ids.length || selectedTx !== id) return;
    box.querySelectorAll('.workLink').forEach((b) => b.remove());
    box.insertAdjacentHTML('afterbegin', `<div class="workLink quick" style="margin-bottom:8px">${w.ids.map((k) => `<button type="button" class="chip" data-work="${esc(k)}">⇄ 작업 ${esc(k)} 전체 보기</button>`).join('')}</div>`);
    box.querySelector('.workLink').onclick = (e) => { const b = e.target.closest('[data-work]'); if (!b) return; window.workView.pick(b.dataset.work); closeDrawer(); goAt('app', x.agent, 'work', x.start); };
  }).catch(() => {});
  if (TREE_ID) { history.replaceState(null, '', '#/tree/' + encodeURIComponent(id)); document.title = `${x.service} · 요청 상세`; $('drawerSub').textContent = treeApp = x.agent || ''; }
  const total = Math.max(x.elapsed, 1);
  // 결론: 얼마나 걸렸고, 그 시간을 어디서 썼는가
  const sqlT = x.sqlTime || 0, apiT = x.apiTime || 0;
  const dbc = x.dbc >= 1 ? x.dbc : 0;
  // 동시에 부른 것이 있으면 합이 걸린 시간보다 길어진다. 자체 처리는 겹친 시간을 한 번만 빼서 구한다
  const waits = x.moreSteps > 0 ? [] : x.steps.filter((s) => s.t !== 'method').sort((a, b) => a.off - b.off);
  let waited = 0, upTo = 0;
  for (const s of waits) { const a = Math.max(upTo, s.off), b = Math.min(x.elapsed, s.off + s.el); if (b > a) { waited += b - a; upTo = b; } }
  const both = sqlT + apiT + dbc > x.elapsed * 1.02;
  const parts = [[PART[0][0], sqlT, C.blue], [PART[1][0], apiT, C.orange], ...(dbc ? [['DB 연결 기다림', dbc, 'var(--s4)']] : []), [PART[2][0], Math.max(0, x.elapsed - (both && waits.length ? waited : sqlT + apiT + dbc)), GRAY]];
  const pct = (v) => Math.round((v / total) * 100);
  const big = [...parts].sort((a, b) => b[1] - a[1])[0];
  const v = window.flowView.verdict(x);
  const cut = (t) => (t.length > 60 ? t.slice(0, 60) + '…' : t);
  let why = `시간의 <b>${pct(big[1])}%</b>를 <b>${big[0]}</b>에 썼습니다.`;
  if (x.error) why = `<span class="st critical">✕ 실패했습니다</span> — ${esc(x.error)}${v.failed ? `<br>실패한 곳: <span class="mono">${esc(cut(v.failed.s.name))}</span>${v.failed.s.src ? ` <span class="note mono">${esc(v.failed.s.src)}</span>` : ''}` : ''}<br>` + why;
  why += v.html;
  box.innerHTML =
    `<div class="txhead"><div class="txtop"><b class="mono">${esc(x.service)}</b><button class="chip" type="button" data-slim aria-expanded="true">요약 접기</button></div>` +
    `<div style="margin:4px 0 8px"><span class="big">${fmtMs(x.elapsed)}</span> <span class="note">걸렸습니다 · ${fmtTime(x.start)} 시작</span> ${x.error ? '<span class="st critical slimonly">✕ 실패</span>' : '<span class="st ok">✓ 성공</span>'} <span class="slimonly">· 가장 오래 걸린 곳 <b>${esc(big[0])}</b> ${pct(big[1])}%</span></div>` +
    `<div id="txWhy">${why}</div>` +
    `<div class="stack big" style="margin-top:10px">${parts.filter((p) => p[1] > 0).map(([n, v, c]) => `<i style="flex:${v};background:${c}" title="${n} ${fmtMs(v)}"></i>`).join('')}</div>` +
    `<div class="parts">${parts.map(([n, v, c]) => `<i class="sw" style="background:${c}"></i><span>${n}${n === PART[0][0] ? ` <span class="note">${x.sqlCount || 0}번 실행</span>` : ''}</span><span class="n">${fmtMs(v)}</span><span class="n note">${pct(v)}%</span>`).join('')}</div>${both ? '<div class="note" style="margin-top:4px">여러 개를 동시에 불러 합이 걸린 시간보다 깁니다</div>' : ''}` +
    window.txView.facts(x) +
    `<div class="note" style="margin-top:8px">요청 ID ${esc(x.id)}${x.trace ? ` · 추적 번호 <span class="mono">${esc(x.trace)}</span>` : ''}${!x.http && x.ip ? ` · 접속 IP <span class="mono">${esc(x.ip)}</span>` : ''} · <button class="lnk" type="button" id="txLike">이 기능의 다른 요청 보기</button> · <button class="lnk" type="button" id="txStat">이 기능의 통계 보기</button>${TREE_ID ? '' : ` <button class="chip aionly" type="button" data-ai="tx" data-tx="${esc(x.id)}" data-app="${esc(x.agent || '')}">AI로 원인 분석</button>`}</div></div>` +
    window.txView.shell(x, (window.requestView ? window.requestView.info(x) : '') +
    '<div id="traceBox"></div><div id="txLogs"></div>' +
    (x.sampledOut ? '<div class="empty">이 요청의 구간 상세는 보관되지 않았습니다.<br>10분이 지나면 에러 · 느린 요청(300ms 이상) · 그 밖의 10건 중 1건만 상세를 남깁니다.</div>' : '') +
    (x.error ? `<div class="errbox"><span class="st critical">✕ 에러</span> ${esc(x.error)}</div>` : ''), '<div id="txFlow"></div>');
  $('txStat').addEventListener('click', () => window.statsFor(x.agent, 'svc', x.service));
  if (window.requestView) window.requestView.wire(box, x);
  $('txLike').addEventListener('click', () => {
    if (TREE_ID) { try { localStorage.setItem('wLike', JSON.stringify({ s: x.service, t: Date.now() })); } catch { /* 저장할 수 없으면 전체 목록을 연다 */ } return treeTo(x.agent, 'tx', x.start); }
    pendingService = x.service; $('fMin').value = 0; $('fErr').checked = false; closeDrawer(); go('app', x.agent, 'tx');
  });
  const flow = x.steps.length || x.trace ? window.flowView.render(x, $('txFlow')) : null;
  if (other) box.scrollTop = 0; // 앞 요청에서 내려 둔 자리에서 시작하면 맨 위의 줄이 안 보인다
  box.dataset.shown = x.id;
  window.txView.wire(box, x, flow);
  if (x.trace) loadTrace(x, box, flow);
}

// 여러 서비스를 거친 요청: 같은 추적 번호의 요청들을 호출 그림으로 보여 준다 (시간 막대와 표는 "멀티 트랜잭션" 탭에 있다)
async function loadTrace(x, box, flow) {
  const res = await fetch('/api/trace/' + x.trace).catch(() => null);
  if (selectedTx !== x.id) return;
  if (!res || !res.ok) return window.txView.gotTrace(x, []);
  const rows = (await res.json()).rows;
  if (selectedTx !== x.id) return;
  window.txView.gotTrace(x, rows);
  if (rows.length < 2) return;
  const { byId, kids } = window.txView.chain(rows);
  const apps = [...new Set(rows.map((r) => r.app))];
  const color = (a) => C.series[apps.indexOf(a) % 5];
  const worst = [...rows].sort((a, b) => b.own - a.own)[0];
  const failed = rows.filter((r) => r.error);
  const firstFail = failed.length ? [...failed].sort((a, b) => (kids.get(a.id) ? 1 : 0) - (kids.get(b.id) ? 1 : 0))[0] : null;
  const el = box.querySelector('#traceBox');
  if (!el) return;
  el.innerHTML =
    '<div class="txhead" style="margin-top:10px">' +
    `<h2 class="rh">거쳐 간 서비스 <span class="note">서비스 ${apps.length}곳 · 요청 ${rows.length}건을 거쳤습니다</span><button class="chip" type="button" data-multi>차트 · 테이블 · 트리로 자세히 →</button></h2>` +
    `<div style="margin:2px 0 8px">${firstFail ? `<span class="st critical">✕</span> 실패가 시작된 곳은 <b>${esc(firstFail.app)}</b> 입니다. ` : ''}시간을 가장 많이 쓴 곳은 <b>${esc(worst.app)}</b> (자기 시간 ${fmtMs(worst.own)}) 입니다.</div>` +
    '<div class="tmhost"></div></div>';
  el.querySelector('[data-multi]').addEventListener('click', () => window.txView.show('multi'));
  window.requestView.mount(el.querySelector('.tmhost'), rows, x.id, color, window.txView.pickTx);
  // 외부 호출 줄 아래에 받은 쪽 서비스의 흐름을 이어 붙이고, 결론도 서비스 전체를 본 것으로 바꾼다
  // 다른 서비스가 부른 요청이면 맨 처음 요청부터 다시 그린다
  if (flow) (async () => {
    const top = x.parent ? await window.flowView.fromTop(x, $('txFlow'), rows, () => selectedTx === x.id && box.dataset.shown === x.id) : null;
    if (selectedTx !== x.id) return;
    const r = top ? top.done : await flow.join(rows);
    window.txView.joined(x, top && top.flow);
    const h = r.joined && selectedTx === x.id && window.flowView.overallHtml(x, r), w = box.querySelector('#txWhy');
    if (h && w) w.innerHTML = h;
  })();
  const up = x.parent && byId.get(x.parent.slice(0, 12));
  const who = box.querySelector('#txWho');
  if (up && who) who.innerHTML = window.requestView.whoHtml(x, up);
  else if (up) { el.insertAdjacentHTML('afterbegin', `<div style="margin-top:8px"><button class="chip" id="traceUp">← 이 요청을 부른 쪽(${esc(up.app)} · ${esc(up.service)}) 보기</button></div>`); $('traceUp').addEventListener('click', () => window.txView.move(up.id)); }
}

// 트랜잭션 검색
let lastSearch = [];
async function fillServices() {
  const sel = $('fService');
  const keep = sel.value;
  const res = await fetch(`/api/app/${encodeURIComponent(cur.name)}/services?${rangeQuery()}`).catch(() => null);
  const names = res && res.ok ? await res.json() : [...new Set(A().tx.map((p) => p[4]))].sort();
  fetch(`/api/app/${encodeURIComponent(cur.name)}/insts?${rangeQuery()}`).then((r) => (r.ok ? r.json() : [])).then((l) => { const s = $('fInst'), was = window.pendingInst || s.value; $('fInstBox').hidden = l.length < 2; s.innerHTML = '<option value="">전체</option>' + l.map((n) => `<option>${esc(n)}</option>`).join(''); s.value = l.includes(was) ? was : ''; if (window.pendingInst) { window.pendingInst = ''; $('fInstBox').hidden = false; showAdv(true); setQuick(''); runSearch(); } }).catch(() => {});
  sel.innerHTML = '<option value="">전체</option>' + names.map((n) => `<option>${esc(n)}</option>`).join('');
  sel.value = names.includes(keep) ? keep : '';
  // 통계·에러 화면에서 기능을 눌러 넘어온 경우
  if (pendingService) { if (names.includes(pendingService)) sel.value = pendingService; pendingService = ''; errFilter = null; showAdv(true); setQuick(''); runSearch(); }
  else if (pendingErr) { pendingErr = false; setQuick(''); runSearch(); }
}
let pendingService = (() => { // 트리 창에서 "다른 요청 보기"로 넘어왔으면 그 기능
  try { const a = TREE_ID ? null : JSON.parse(localStorage.getItem('wLike')); if (a) localStorage.removeItem('wLike'); return a && Date.now() - a.t < 20000 ? String(a.s) : ''; } catch { return ''; }
})();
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
  pickQuick(b.dataset.q);
  runSearch();
});
function pickQuick(q) {
  $('fErr').checked = q === 'err';
  $('fMin').value = /^\d+$/.test(q) ? q : 0;
  $('fStatus').value = q === '4xx' ? '4xx' : '';
  $('fMulti').checked = q === 'multi';
  window.txView.first(q === 'multi' ? 'multi' : ''); // 멀티 트랜잭션을 찾았으면 줄을 눌렀을 때 그 그림부터 보인다
  $('fMax').value = ''; $('fIp').value = ''; $('fInst').value = ''; $('fStk').checked = false;
  if (q === 'all') $('fText').value = '';
  $('fService').value = '';
  errFilter = null;
  setQuick(q);
}

// reset = 조건이 바뀜(첫 쪽부터, 기간도 지금 기준으로 다시 잡음). 쪽·정렬만 바꿀 때는 같은 기간을 유지한다.
async function runSearch(reset = true) {
  if (cur.kind !== 'app') return;
  const st = (LISTS.txResult = LISTS.txResult || { sort: 'slow', page: 0, sig: '' });
  if (reset || !st.range) { st.page = 0; st.range = rangeQuery(); }
  const name = cur.name;
  showErrFilter();
  const q = new URLSearchParams({ service: $('fService').value, min: $('fMin').value || '0', max: $('fMax').value || '0', ip: $('fIp').value.trim(), inst: $('fInst').value, stack: $('fStk').checked ? '1' : '0', error: $('fErr').checked ? '1' : '0', st: $('fStatus').value, q: $('fText').value.trim(), multi: $('fMulti').checked ? '1' : '0', sort: st.sort, offset: String(st.page * PER), limit: String(PER) });
  if (errFilter) q.set('ek', errFilter.key);
  st.asked = q.toString();
  const same = still(() => [cur.page, st.asked]);
  const res = await fetch(`/api/app/${encodeURIComponent(name)}/tx?${q}&${st.range}`).catch(() => null);
  if (!same()) return;
  if (!res || !res.ok) { $('txResult').innerHTML = '<div class="empty">조회할 수 없습니다</div>'; return; }
  const d = await res.json();
  if (!same()) return;
  lastSearch = d.rows;
  const cond = [$('fService').value ? `기능 ${$('fService').value}` : '', Number($('fMin').value) > 0 ? `${fmtMs(Number($('fMin').value))} 이상 걸린 요청` : '', Number($('fMax').value) > 0 ? `${fmtMs(Number($('fMax').value))} 안에 끝난 요청` : '', $('fIp').value.trim() ? `접속 IP ${$('fIp').value.trim()}` : '', $('fInst').value ? `서버 ${$('fInst').value}` : '', $('fStk').checked ? '액티브 스택이 있는 것' : '', $('fErr').checked ? '실패한 요청만' : '', $('fStatus').value ? `응답 코드 ${$('fStatus').value}` : '', $('fMulti').checked ? '멀티 트랜잭션 (여러 서비스를 거친 요청)' : '', $('fText').value.trim() ? `주소에 "${$('fText').value.trim()}" 이 든 요청` : ''].filter(Boolean).join(' · ') || '모든 요청';
  $('txCount').textContent = '';
  $('txVerdict').innerHTML = d.total
    ? `<span class="note">${esc(periodText())} 동안 · ${esc(cond)} →</span> <b>${d.total.toLocaleString()}건</b>을 찾았습니다. 가장 오래 걸린 요청은 <b>${fmtMs(d.max)}</b>${d.fails ? `이고, 그중 <b>${d.fails.toLocaleString()}건</b>이 실패했습니다` : '이고, 실패한 요청은 없습니다'}. <span class="note">${$('fMulti').checked ? '줄을 누르면 거친 서비스가 그림으로 나옵니다.' : '줄을 누르면 호출 트리(API → 함수 → SQL)가 열립니다.'}</span>`
    : `<span class="note">${esc(periodText())} 동안 · ${esc(cond)} → 찾은 요청이 없습니다</span>`;
  Object.assign(st, { rows: d.rows, total: d.total, max: d.max, remote: () => runSearch(false), emptyText: $('txQuick').querySelector('[data-q="multi"][aria-pressed="true"]') ? '다른 서비스까지 이어진 요청이 없습니다. 부르는 쪽과 받는 쪽 애플리케이션에 모두 에이전트를 붙이면 저절로 이어집니다. 이미 붙였다면 위쪽 "기간"을 넓혀 보세요.' : '조건에 맞는 요청이 없습니다. 조건을 낮추거나 위쪽 "기간"을 넓혀 보세요.' });
  drawList('txResult', false);
}
$('txForm').addEventListener('submit', (e) => { e.preventDefault(); setQuick(''); runSearch(); });
// 주소의 일부로 찾거나, 요청 번호(12자리) · 추적 번호(32자리)를 붙여 넣으면 그 요청을 바로 연다
$('fText').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  e.preventDefault();
  const t = $('fText').value.trim();
  if (/^([0-9a-f]{12}|[0-9a-f]{32})$/i.test(t)) { openDrawer([[t.toLowerCase()]], '요청 상세'); return; }
  runSearch();
});
$('fText').addEventListener('search', () => { if (!$('fText').value) runSearch(); });

// 통계 · 에러 종류 (수집 서버가 계산)
async function loadStats() {
  if (cur.kind !== 'app') return;
  const name = cur.name;
  const same = still(() => cur.page);
  const res = await fetch(`/api/app/${encodeURIComponent(name)}/stats?${rangeQuery()}`).catch(() => null);
  const d = res && res.ok ? await res.json().catch(() => null) : null;
  if (!same()) return;
  if (!d) { // 앞 기간의 숫자가 남아 새 기간의 것처럼 보이지 않게 지운다
    const fail = '<div class="empty">집계를 불러오지 못했습니다. 잠시 뒤 다시 시도해 주세요.</div>';
    if (showing('app-stats')) { if (window.failStats) window.failStats(fail); } else { $('errVerdict').innerHTML = ''; $('errTypes').innerHTML = fail; }
    return;
  }
  if (showing('app-stats')) { if (window.renderStats) window.renderStats(d, name); return; } // 통계 화면은 stats-view.js 가 그린다
  const es = d.errors.reduce((a, e) => a + e.count, 0), all = d.seen ?? d.total, when = esc(periodText()) + (d.long ? ` 가운데 요청 기록이 남아 있는 ${fmtStamp(d.txFrom)}부터` : '');
  const goneTx = (ERRT.gone = d.txFrom >= d.to && d.total > 0); // 고른 기간의 요청 기록이 모두 지워졌다: 실패가 없었던 것이 아니라 알 수 없는 것이다
  $('errVerdict').innerHTML = goneTx ? `${esc(periodText())} 의 요청 기록은 보관 기간(${keepTx()})이 지나 지워졌습니다. 어떤 에러가 났는지 알 수 없습니다.` : d.errors.length
    ? `${when}${d.long ? '' : ' 동안'} 요청 ${all}건 중 <b>${es}건</b>이 실패했고, 에러 종류는 <b>${d.errors.length}가지</b>입니다. 가장 많은 것은 <b>${esc(d.errors[0].message)}</b> (${d.errors[0].count}건)입니다.`
    : `<span class="st ok">✓</span> ${when}${d.long ? '' : ' 동안'} 실패한 요청이 없습니다 (요청 ${all}건).`;
  // 요청 기록이 지워진 앞부분의 실패도 1분 합계에는 남아 있다: "없습니다"로 끝내면 없었던 것으로 읽힌다
  const older = d.errOld || 0;
  if (older > 0) $('errVerdict').innerHTML = (goneTx || d.errors.length ? $('errVerdict').innerHTML : `<span class="st warning">!</span> ${when} 실패한 요청이 없습니다 (요청 ${all}건).`) + ` ${goneTx ? '이 기간에' : '그 앞에'} 실패한 요청이 <b>${older.toLocaleString('ko-KR')}건</b> 있었습니다. 어느 기능이었는지는 "통계"의 기능 표에 있습니다.`;
  const rk = (no, title, bar, sub, big, unit, body, mono = true) =>
    `<details class="rk"><summary><span class="no">${no}</span><div><div class="t${mono ? ' mono' : ''}">${title}</div>${bar}<div class="s">${sub}</div></div><div class="v"><b>${big}</b><span>${unit}</span></div><span class="arrow">›</span></summary><div class="body">${body}</div></details>`;
  const fact = (k, v) => `<div><span>${k}</span><b>${v}</b></div>`;
  const eTop = Math.max(1, ...d.errors.map((e) => e.count));
  $('errTypes').innerHTML = d.errors.length
    ? d.errors.map((e, i) => {
        const bar = `<div class="trk"><div class="stack" style="width:${Math.max(1, (e.count / eTop) * 100)}%"><i style="flex:1;background:var(--crit)"></i></div></div>`;
        const sub = `${e.at ? `난 곳 <span class="mono">${esc(e.at)}</span> · ` : ''}마지막 발생 ${fmtTime(e.last)} · ${e.services > 1 ? `기능 ${e.services}곳에서 발생` : `난 기능 <span class="mono">${esc(e.service)}</span>`}${e.variants > 1 ? ` · 값만 다른 메시지 ${e.variants}가지를 하나로 묶음` : ''}`;
        const body = `<div data-espark="${esc(e.key)}"></div><div data-estack="${esc(e.key)}"></div><div class="facts">${fact('발생', e.count + '건') + fact('처음', fmtStamp(e.first)) + fact('마지막', fmtStamp(e.last)) + fact('난 곳', e.at ? esc(e.at) : '스택 없음')}</div><div class="note">가장 최근 메시지${e.variants > 1 ? ' (숫자·이름 같은 값만 다른 것은 같은 에러로 묶었습니다)' : ''}</div><pre class="sqlfull" style="margin:0">${esc(e.message)}</pre><div><button class="btn" type="button" data-errkey="${esc(e.key)}" data-errtitle="${esc(e.title)}">이 에러가 난 요청 보기 →</button></div>`;
        return rk(i + 1, esc(e.title), bar, sub, e.count + '건', `실패의 ${Math.round((e.count / Math.max(1, es)) * 100)}%`, body, false);
      }).join('')
    : `<div class="empty">${goneTx ? '이 기간의 요청 기록이 남아 있지 않습니다' : '선택한 기간에 에러가 없습니다'}</div>`;
  ERRT.title = Object.fromEntries(d.errors.map((e) => [e.key, e.title]));
  loadErrTrend();
}
// 에러 화면: 고른 기간의 추이 · 기능별 · 종류마다 가장 최근 스택
const ERRT = { title: {}, d: null };
const ERR_C = ['--s5', '--s1', '--s4', '--s3', '--axis'];
async function loadErrTrend() {
  const same = still(() => cur.page), d = await fetch(`/api/app/${encodeURIComponent(cur.name)}/errors?${rangeQuery()}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!d || !same()) return;
  ERRT.d = d;
  const by = new Map(), at = new Map();
  for (const [t, k, n] of d.cells) { by.set(k, (by.get(k) || 0) + n); const c = at.get(t) || at.set(t, new Map()).get(t); c.set(k, n); }
  const top = [...by].sort((a, b) => b[1] - a[1]).slice(0, by.size > 5 ? 4 : 5).map(([k]) => k), rest = [...by.keys()].filter((k) => !top.includes(k));
  const first = Math.floor(d.from / d.step) * d.step, slots = []; for (let t = first; t <= d.to; t += d.step) slots.push(t);
  const total = (t) => [...(at.get(t) || new Map()).values()].reduce((a, b) => a + b, 0), max = Math.max(1, ...slots.map(total)), peak = slots.reduce((a, t) => (total(t) > total(a) ? t : a), slots[0]);
  const span = d.step >= 86400000 ? d.step / 86400000 + '일' : d.step >= 3600000 ? d.step / 3600000 + '시간' : d.step >= 60000 ? d.step / 60000 + '분' : d.step / 1000 + '초', lab = (t) => fmtPoint(t, d.to - d.from);
  const name = (k) => ERRT.title[k] || k.split('|')[1] || k, col = (i) => `var(${ERR_C[i]})`;
  $('errHistN').textContent = `${periodText()} · 막대 하나 = ${span} 동안 실패한 요청 수 · 누르면 그때만 봅니다`;
  $('errHist').innerHTML = by.size
    ? `<div class="hist ek">${slots.map((t) => { const c = at.get(t), n = total(t); return `<button type="button" class="${n ? '' : 'z'}" data-eslot="${t}" title="${esc(lab(t))} 부터 ${span} · 실패 ${n}건${c ? [...c].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `\n${v}건 ${esc(name(k))}`).join('') : ''}" style="height:${n ? Math.max(6, (n / max) * 100) : 2}%">${c ? top.map((k, i) => (c.get(k) ? `<i style="flex:${c.get(k)};background:${col(i)}"></i>` : '')).join('') + (rest.some((k) => c.get(k)) ? `<i style="flex:${rest.reduce((a, k) => a + (c.get(k) || 0), 0)};background:${col(4)}"></i>` : '') : ''}</button>`; }).join('')}</div>` +
      `<div class="legend" style="justify-content:space-between"><span>${lab(first)}</span><span>가장 많이 난 때: ${lab(peak)} (${span} 동안 ${total(peak)}건)</span><span>${RANGE && FIXED ? lab(d.to) : '지금'}</span></div>` +
      `<div class="legend">${top.map((k, i) => `<span><i class="sw" style="background:${col(i)}"></i>${esc(name(k).slice(0, 70))} · ${by.get(k)}건</span>`).join('')}${rest.length ? `<span><i class="sw" style="background:${col(4)}"></i>그 밖의 ${rest.length}가지</span>` : ''}</div>`
    : `<div class="empty">${ERRT.gone ? '이 기간의 요청 기록이 남아 있지 않습니다' : '선택한 기간에 실패한 요청이 없습니다'}</div>`;
  const mx = Math.max(1, ...d.services.map((s) => s.n));
  $('errSvcs').innerHTML = d.services.length
    ? `<table class="txlist"><thead><tr><th>기능 (주소)</th><th style="width:26%">실패</th><th class="num">실패 비율</th><th class="num">종류</th><th class="fit">마지막</th></tr></thead><tbody>${d.services.map((s) => `<tr class="click" tabindex="0" data-esvc="${esc(s.service)}"><td class="mono">${esc(s.service)}</td><td><div class="trk" style="display:inline-block;width:60%;vertical-align:middle"><div class="stack" style="width:${Math.max(2, (s.n / mx) * 100)}%"><i style="flex:1;background:var(--crit)"></i></div></div> <b>${s.n}</b>건</td><td class="num">${((s.n / s.all) * 100).toFixed(1)}% <span class="note">/ ${s.all.toLocaleString('ko-KR')}건</span></td><td class="num">${s.kinds}가지</td><td class="fit note">${fmtStamp(s.last)}</td></tr>`).join('')}</tbody></table>`
    : `<div class="empty">${ERRT.gone ? '이 기간의 요청 기록이 남아 있지 않습니다' : '선택한 기간에 실패한 기능이 없습니다'}</div>`;
  for (const el of document.querySelectorAll('[data-espark]')) {
    const m = new Map(d.cells.filter((c) => c[1] === el.dataset.espark).map((c) => [c[0], c[2]])), mm = Math.max(1, ...m.values());
    el.innerHTML = `<div class="note">언제 났나</div><div class="hist" style="height:36px;max-width:560px">${slots.map((t) => `<i class="${m.get(t) ? '' : 'z'}" style="height:${m.get(t) ? Math.max(10, (m.get(t) / mm) * 100) : 4}%" title="${esc(lab(t))} 부터 ${span} · ${m.get(t) || 0}건"></i>`).join('')}</div>`;
  }
  for (const el of document.querySelectorAll('#errTypes details[open]')) openErr(el);
  if (RANGE) { // 지난 기간의 실패한 요청은 수집 서버에서 받아 온다
    const r = await fetch(`/api/app/${encodeURIComponent(cur.name)}/tx?error=1&sort=recent&limit=1000&${rangeQuery()}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (r && same()) { $('errListN').textContent = `${periodText()}${r.total > r.rows.length ? ` · ${r.total.toLocaleString('ko-KR')}건 중 최근 ${r.rows.length.toLocaleString('ko-KR')}건` : ''}`; listView('errList', r.rows, ERRT.gone ? '이 기간의 요청 기록이 남아 있지 않습니다 (' + keepTx() + '까지 보관)' : '이 기간에 실패한 요청이 없습니다 (요청 기록은 ' + keepTx() + '까지 보관)', 'recent'); }
  }
}
// 에러 종류를 펼치면 가장 최근에 난 요청의 스택을 바로 보여 준다
async function openErr(d) {
  const el = d.querySelector('[data-estack]'), last = el && ERRT.d && ERRT.d.lasts.find((x) => x.k === el.dataset.estack);
  if (!last || el.dataset.id === last.id) return;
  el.dataset.id = last.id;
  const x = await fetch('/api/tx/' + encodeURIComponent(last.id)).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!x || el.dataset.id !== last.id) return;
  const st = (x.steps || []).filter((s) => s && s.stack), s = st.find((y) => y.err && String(x.error).includes(String(y.err).split('\n')[0].slice(0, 200))) || st[0], text = (s && s.stack) || x.stack || '';
  el.innerHTML = `<div class="note">가장 최근에 난 요청 ${fmtStamp(x.end)} · <span class="mono">${esc(x.service)}</span> · ${fmtMs(x.elapsed)}</div>${text ? `<pre class="sqlfull" style="margin:4px 0;max-height:280px;overflow:auto">${text.split('\n').map((l) => (/^\s*at |^\s*File "/.test(l) && /node_modules|node:|site-packages|[/\\]lib[/\\]python|\bjava\.|\bjavax\.|\bjdk\.|org\.springframework|org\.apache|jakarta\.|sun\.reflect/.test(l) ? `<span class="note">${esc(l)}</span>` : esc(l))).join('\n')}</pre>` : '<div class="note">이 에러에는 스택이 남지 않았습니다</div>'}<div class="quick"><button class="btn" type="button" data-etx="${esc(x.id)}">이 요청 자세히 보기</button></div>`;
}
$('errTypes').addEventListener('toggle', (e) => { if (e.target.open) openErr(e.target); }, true);
$('errTypes').addEventListener('click', (e) => { const b = e.target.closest('[data-etx]'); if (b) openDrawer([[b.dataset.etx, 0, 0, 1, '', 0, 0]], '요청 상세'); });
$('errHist').addEventListener('click', (e) => { const b = e.target.closest('[data-eslot]'); if (b && ERRT.d) zoomTo(Number(b.dataset.eslot), Number(b.dataset.eslot) + ERRT.d.step); });
const goErrSvc = (r) => { errFilter = null; pendingErr = true; $('fMin').value = 0; $('fErr').checked = true; $('fService').value = r.dataset.esvc; go('app', cur.name, 'tx'); };
$('errSvcs').addEventListener('click', (e) => { const r = e.target.closest('[data-esvc]'); if (r) goErrSvc(r); });
$('errSvcs').addEventListener('keydown', (e) => { const r = e.key === 'Enter' && e.target.closest('[data-esvc]'); if (r) goErrSvc(r); });
$('errTypes').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-errkey]');
  if (!b) return;
  errFilter = { key: b.dataset.errkey, title: b.dataset.errtitle };
  pendingErr = true;
  $('fMin').value = 0; $('fErr').checked = true; $('fService').value = '';
  go('app', cur.name, 'tx');
});

function renderErrList() {
  if (!showing('app-err')) return;
  if (RANGE) return; // 지난 기간은 loadErrTrend 가 채운다
  $('errListN').textContent = periodText();
  const since = Date.now() - LIVE_SPAN, all = A().tx.filter((p) => p[3] && p[1] >= since);
  listView('errList', all, `${periodText()} 동안 실패한 요청이 없습니다`, 'recent');
}

// ====================================================================
// 서버
// ====================================================================
const svLast = () => SV().samples[SV().samples.length - 1];
const diskTop = (s) => s.disks.reduce((a, d) => (!a || diskPct(d) > diskPct(a) ? d : a), null);
const diskMax = (s) => (s.disks.length ? Math.max(...s.disks.map(diskPct)) : 0);

function renderServer() {
  const sv = svLast();
  if (showing('server-dash')) {
    $('sKpis').innerHTML = pastTiles('server') || (sv
      ? kpiTiles([
          ['CPU 사용률', sv.cpu.toFixed(0), '%', `${sv.cpuCount || sv.cores.length}코어 · ${ruleText('server', 'cpu', '%')}`, over(sv.cpu, rule('server', 'cpu'))],
          ['메모리 사용률', ((sv.memUsed / sv.memTotal) * 100).toFixed(0), '%', `${fmtBytes(sv.memUsed)} / ${fmtBytes(sv.memTotal)} · ${ruleText('server', 'mem', '%')}`, over((sv.memUsed / sv.memTotal) * 100, rule('server', 'mem')), nearText('server', 'mem', (sv.memUsed / sv.memTotal) * 100)],
          ['디스크 사용률', sv.disks.length ? diskMax(sv).toFixed(0) : '–', '%', sv.disks.length ? `가장 많이 찬 ${esc(diskTop(sv).name)} · ${fmtBytes(diskTop(sv).avail == null ? diskTop(sv).total - diskTop(sv).used : diskTop(sv).avail)} 남음 · ${ruleText('server', 'disk', '%')}` : '', sv.disks.length ? over(diskMax(sv), rule('server', 'disk'), 'critical') : undefined, nearText('server', 'disk', diskMax(sv))],
          ['네트워크 수신', fmtBytes(sv.netRx), '/s', ''],
          ['네트워크 송신', fmtBytes(sv.netTx), '/s', ''],
          ...(gpuUtil(sv) != null
            ? [
                ['GPU 사용률', gpuUtil(sv).toFixed(0), '%', `${sv.gpu.length > 1 ? `카드 ${sv.gpu.length}장 중 가장 바쁜 ` : ''}${esc(gpuTop(sv, (g) => g.util || 0).name || 'GPU').replace(/^NVIDIA GeForce /, '')}${gpuTemp(sv) != null ? ` · ${gpuTemp(sv).toFixed(0)}℃` : ''}`, ruleOn('server', 'gpu') ? over(gpuUtil(sv), rule('server', 'gpu')) : gpuTemp(sv) != null && ruleOn('server', 'gpuTemp') ? over(gpuTemp(sv), rule('server', 'gpuTemp')) : undefined],
                ...(gpuMemPct(sv) != null ? [['GPU 메모리', gpuMemPct(sv).toFixed(0), '%', `${sv.gpu.length > 1 ? '가장 많이 찬 카드 · ' : ''}${fmtBytes(gpuTop(sv, gpuMemOf).memUsed)} / ${fmtBytes(gpuTop(sv, gpuMemOf).memTotal)} · ${ruleText('server', 'gpuMem', '%')}`, over(gpuMemPct(sv), rule('server', 'gpuMem'))]] : []),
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
    $('cores').innerHTML = cores.map((c) => Math.min(100, Math.max(0, Number(c) || 0))).map((c) => `<div style="height:${Math.max(2, c)}%" title="${c}%"></div>`).join('');
  }
  if (showing('server-dash')) { renderServerExtra(sv); window.serverMore.dash(sv); }
  if (showing('server-disk')) {
    window.serverMore.nics(sv);
    $('meters').innerHTML = sv && sv.disks.length
      ? sv.disks.map((d) => diskMeter(d, cur.name, true)).join('')
      : '<div class="empty">디스크 정보 없음</div>';
    // 파일 개수 한도(inode): 80% 를 넘은 것만 따로 알린다
    const ino = sv ? sv.disks.filter((d) => d.inodes) : [];
    if (ino.length) $('meters').innerHTML += '<div style="margin-top:10px">' + ino.map((d) => { const pct = (d.inodesUsed / d.inodes) * 100; return `<div class="meter"><span>${esc(d.name)} <span class="note">파일 개수</span></span><div class="track"><div class="fill" style="width:${Math.min(100, pct)}%;${pct >= 80 ? 'background:' + C.warn : ''}"></div></div><span class="t">${d.inodesUsed.toLocaleString()} / ${d.inodes.toLocaleString()} (${pct.toFixed(0)}%)${pct >= 80 ? ' <span class="st warning">! 거의 참</span>' : ''}</span></div>`; }).join('') + '</div>';
    const hasIo = !!(sv && sv.io);
    $('ioRow').style.display = hasIo ? '' : 'none';
    $('ioNote').innerHTML = hasIo ? `지금 읽기 ${(sv.io.read / 1048576).toFixed(2)} MB/s · 쓰기 ${(sv.io.write / 1048576).toFixed(2)} MB/s · 1초에 ${sv.io.iops.toFixed(0)}번 읽고 씀 · 가장 바쁜 디스크 ${sv.io.util.toFixed(0)}%${sv.io.await != null ? ` · 한 번 읽고 쓰는 데 ${sv.io.await < 10 ? sv.io.await.toFixed(1) : sv.io.await.toFixed(0)}ms${sv.io.await >= 50 ? ' <span class="st warning">▲ 느림</span>' : ''}` : ''}` +
      (Array.isArray(sv.io.devs) && sv.io.devs.length > 1 ? '<div style="overflow-x:auto"><table class="rules" style="margin-top:8px"><thead><tr><th>디스크</th><th class="r">읽기</th><th class="r">쓰기</th><th class="r">1초에 읽은 · 쓴 횟수</th><th class="r">바쁜 정도</th>' + (sv.io.await != null ? '<th class="r">한 번에 걸린 시간</th>' : '') + '</tr></thead><tbody>' + sv.io.devs.map((d) => `<tr><td class="mono">${esc(d.name)}</td><td class="r">${(Number(d.read) / 1048576).toFixed(2)} MB/s</td><td class="r">${(Number(d.write) / 1048576).toFixed(2)} MB/s</td><td class="r">${d.rops != null ? `${Number(d.rops).toFixed(0)} · ${Math.max(0, d.iops - d.rops).toFixed(0)}` : Number(d.iops).toFixed(0)}</td><td class="r">${Number(d.util).toFixed(0)}%</td>${sv.io.await != null ? `<td class="r">${Number(d.await || 0).toFixed(1)}ms</td>` : ''}</tr>`).join('') + '</tbody></table></div>' : '') : '';
  }
}
const renderProcs = () => { if (window.procView) window.procView.render(); }; // 화면은 proc-view.js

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
// 실행 중인 명령줄 목록 → 고르기 쉬운 이름. node · java · python 처럼 여러 일을 하는 프로그램은 실행한 파일 이름으로 나눈다
// 돌려주는 것: [{ v: 감시할 말, l: 보이는 이름, n: 개수, sys: 운영체제의 기본 프로그램인가, full }]
function watchNames(cmds) {
  const m = new Map();
  for (const line of cmds) {
    const c = String(line).trim(), exe = (/^"([^"]+)"/.exec(c) || /^(.*?\.exe)(?=\s|$)/i.exec(c) || /^(\S+)/.exec(c) || [])[1] || c, rest = c.slice(c.indexOf(exe) + exe.length);
    const base = exe.split(/[\\/]/).pop().replace(/\.exe$/i, ''), run = /^(node|nodejs|java|javaw|python[\d.]*|pythonw|ruby|php|perl|dotnet|bash|sh|powershell|pwsh)$/i.test(base);
    const file = run ? (/(?:^|[\s"'\\/=])([^\s"'\\/=]+\.(?:c|m)?(?:js|ts|jar|py|rb|php|pl|dll|sh|ps1))(?=["'\s]|$)/i.exec(rest) || /\s-m\s+(\S+)/.exec(rest) || [])[1] : '';
    if (/^-/.test(base)) continue; // 실행 파일 이름 없이 옵션만 남은 줄은 무엇인지 알 수 없다
    const v = file || base, k = v.toLowerCase(), r = m.get(k) || m.set(k, { v, l: file ? `${file} (${base})` : base, n: 0, sys: /^[a-z]:\\windows\\|\\WindowsApps\\|^\[|^\/(usr\/)?lib\/systemd/i.test(exe) || /^(sihost|conhost|csrss|dwm|fontdrvhost|lsass|services|smss|svchost|wininit|winlogon|runtimebroker|taskhostw|dllhost|ctfmon|kthreadd)$/i.test(base), full: c }).get(k);
    r.n++;
  }
  return [...m.values()].sort((a, b) => a.sys - b.sys || a.l.localeCompare(b.l));
}
window.watchNames = watchNames;
let WI = { name: '', at: 0, d: {} }; // 감시 항목마다 언제부터 이 상태인지
function renderWatch() {
  if (!showing('server-watch')) return;
  if (WI.name !== cur.name || Date.now() - WI.at > 10000) { const n = cur.name; WI = { name: n, at: Date.now(), d: WI.name === n ? WI.d : {} }; fetch('/api/watch-info?server=' + encodeURIComponent(n)).then((r) => (r.ok ? r.json() : {})).then((d) => { if (WI.name === n) { WI.d = d; watchSig = ''; renderWatch(); } }).catch(() => {}); }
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
      ? `<table><thead><tr><th class="fit">상태</th><th class="fit">종류</th><th>대상</th><th>지금</th><th class="fit">언제부터</th><th class="fit">최근 7일</th><th class="fit"></th></tr></thead><tbody>${st
          .map(({ w, hit }) => `<tr><td class="fit">${hit === null ? '<span class="st off">… 확인 중</span>' : hit ? '<span class="st ok">✓ 정상</span>' : '<span class="st critical">✕ 꺼짐</span>'}</td><td class="fit">${w.kind === 'port' ? '포트' : '프로그램'}</td><td class="mono">${esc(w.value)}</td><td class="full">${hit === null ? '<span class="note">에이전트의 다음 보고를 기다리는 중</span>' : w.kind === 'port' ? (hit ? '열려 있음' + (((WI.d[w.id] || {}).procs || []).length ? ` — <b>${esc(WI.d[w.id].procs[0].name)}</b> <span class="note">번호 ${WI.d[w.id].procs[0].pid}${WI.d[w.id].procs[0].cmd ? ' · ' + esc(WI.d[w.id].procs[0].cmd.slice(0, 90)) : ''}</span>` : ' (접속을 받는 중)') : '<b>닫혀 있음</b> — 이 포트로 받는 프로그램이 없습니다') : hit ? count(w) : '<b>실행 중인 프로그램이 없습니다</b>'}</td>${((i) => `<td class="fit note">${i.since ? `${fmtStamp(i.since)}${i.first ? '<br>(감시를 시작한 때)' : ''}` : '–'}</td><td class="fit">${i.offs7d ? `<span class="st warning" title="${esc(i.offs.map((o) => `${fmtStamp(o.from)} ~ ${o.to ? fmtStamp(o.to) : '지금'}`).join('\n'))}">! ${i.offs7d}번 꺼짐</span>` : '<span class="note">꺼진 적 없음</span>'}</td>`)(WI.d[w.id] || {})}<td class="fit end"><button class="chip" type="button" data-unwatch="${esc(w.id)}">감시 해제</button></td></tr>`)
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
    const names = kind === 'port' ? options.map((o) => ({ v: o, l: o, n: 1 })) : watchNames(p.cmds && p.cmds.length ? p.cmds : Object.keys(p.names || {}));
    $('watchHint').textContent = !options.length ? '' : kind === 'port' ? `지금 열려 있는 포트 ${options.length}개 — 눌러서 고를 수 있습니다` : `지금 실행 중인 프로그램 ${names.length}종류 — 눌러서 고를 수 있습니다 (마우스를 올리면 전체 명령이 보입니다)`;
    const chip = (o) => `<button class="chip" type="button" data-pick="${esc(o.v)}" title="${esc(o.full || o.l)}">${esc(o.l)}${o.n > 1 ? ` <span class="note">×${o.n}</span>` : ''}</button>`, free = names.filter((o) => !watched.has(String(o.v).toLowerCase())), sys = free.filter((o) => o.sys);
    $('watchPick').innerHTML = free.filter((o) => !o.sys).slice(0, 80).map(chip).join('') + (sys.length ? `<details style="flex-basis:100%"><summary class="note" style="cursor:pointer">운영체제 기본 프로그램 ${sys.length}종류 더 보기</summary><div class="quick" style="margin-top:6px">${sys.map(chip).join('')}</div></details>` : '');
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
    ['FPS', mean('fps').toFixed(0), '', `1초에 그린 화면 수 · 최근 5초 평균 · 높을수록 부드러움 · ${ruleText('game', 'fps', '')}`, mean('fps') < rule('game', 'fps') ? 'warning' : 'ok'],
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
  drawFrame(g, box, now, yMax, (v) => `${v}ms`, WINDOW, !calm.matches);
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
flowExtra.push(flowing(gFrames.cv, drawGameFrames, () => showing('game-dash'), () => WINDOW));
gFrames.cv.addEventListener('mousemove', (e) => {
  const geo = gFrames.geo;
  if (!geo) return;
  let best = null, bd = 100;
  for (const p of geo.pts) {
    const d = (geo.X(p[0]) - mouseAt(e).x) ** 2 + (geo.Y(p[1]) - mouseAt(e).y) ** 2;
    if (d <= bd) { bd = d; best = p; }
  }
  if (!best) return hideTip();
  showTip(e, `<span class="k">${fmtTime(best[0])}</span><br><b>${best[1].toFixed(1)}ms</b>${best[1] >= SPIKE_MS ? ` · <span style="color:var(--crit)">✕ 끊김</span>` : ''}`);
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
    const d = (m.x - mouseAt(e).x) ** 2 + (m.y - mouseAt(e).y) ** 2;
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
const LEVEL = { ok: ['✓', '해소'], warning: LV.warning, serious: LV.serious, critical: LV.critical };
// 알림 기록. 화면에는 최근 300건이 실시간으로 오고, 그보다 옛날 것 · 거른 것 · 찾은 것은 수집 서버에서 가져온다.
const EV = { level: 'all', q: '', rows: null, more: true, busy: false }; // rows = 수집 서버에서 가져온 목록 (null 이면 실시간 목록 그대로)
const fmtWhen = (t) => { const d = new Date(t); return (new Date().toDateString() === d.toDateString() ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + fmtTime(t); };
const evMatch = (e) => (EV.level === 'all' || (EV.level === 'problem' ? e.level !== 'ok' : e.level === EV.level)) && (!EV.q || `${e.title} ${e.detail} ${e.target ? e.target.name : ''}`.toLowerCase().includes(EV.q.toLowerCase()));
function evList() {
  const live = [...D.events].reverse().filter(evMatch);
  if (!EV.rows) return live;
  const top = EV.rows.length ? EV.rows[0].id : 0;
  return live.filter((e) => e.id > top).concat(EV.rows); // 가져온 뒤에 새로 생긴 알림은 위에 붙인다
}
let evNo = 0;
async function evLoad(reset) {
  if (EV.busy && !reset) return;
  const no = ++evNo; // 조건을 연달아 바꾸면 마지막에 고른 것만 보여 준다
  EV.busy = true;
  const have = reset ? [] : evList();
  const p = new URLSearchParams({ limit: '200' });
  if (have.length) p.set('before', have[have.length - 1].id);
  if (EV.level !== 'all') p.set('level', EV.level);
  if (EV.q) p.set('q', EV.q);
  const r = await fetch('/api/events?' + p).then((x) => (x.ok ? x.json() : null)).catch(() => null);
  if (no !== evNo) return;
  EV.busy = false;
  if (!r) return renderEvents();
  EV.rows = have.concat(r.events);
  EV.more = r.more;
  renderEvents();
}
function renderEvents() {
  if (!showing('events')) return;
  const list = evList().slice(0, 2000);
  const oldest = list.length ? list[list.length - 1].t : 0;
  $('evNote').textContent = list.length ? `${list.length.toLocaleString()}건 · ${fmtWhen(oldest)} 부터` : '';
  $('evMore').hidden = !EV.more || EV.busy;
  for (const b of $('evBar').querySelectorAll('[data-ev]')) b.setAttribute('aria-pressed', String(b.dataset.ev === EV.level));
  $('events').innerHTML = list.length
    ? `<table><thead><tr><th class="fit">시각</th><th class="fit">등급</th><th class="fit">대상</th><th>내용</th><th>상세</th><th class="fit"></th></tr></thead><tbody>${list
        .map((e) => {
          const [icon, label] = LEVEL[e.level] || LEVEL.warning;
          const tg = e.target ? `<button class="chip" data-go="${esc(e.target.kind)}/${esc(e.target.name)}">${esc(KIND[e.target.kind] || '')} · ${esc(nameOf(e.target))}</button>` : '<span class="note">수집 서버</span>';
          return `<tr><td class="fit">${fmtWhen(e.t)}</td><td class="fit"><span class="st ${esc(e.level)}">${icon} ${label}</span></td><td class="fit">${tg}</td><td class="full" title="${esc(e.title)}">${esc(e.title)}</td><td class="full" title="${esc(e.detail)}">${esc(e.detail)}</td><td class="fit">${evAttr(e) ? `<button class="chip" type="button"${evAttr(e)}>그때 화면 보기</button>` : ''}</td></tr>`;
        })
        .join('')}</tbody></table>`
    : `<div class="empty">${EV.level !== 'all' || EV.q ? '조건에 맞는 알림이 없습니다' : '발생한 알림이 없습니다'}</div>`;
}
$('evBar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-ev]');
  if (!b) return;
  EV.level = b.dataset.ev; EV.rows = null; EV.more = true;
  renderEvents();
  if (EV.level !== 'all' || EV.q) evLoad(true); // 거르면 옛날 것까지 수집 서버에서 찾는다
});
let evTimer = 0;
$('evQ').addEventListener('input', () => {
  clearTimeout(evTimer);
  evTimer = setTimeout(() => { EV.q = $('evQ').value.trim(); EV.rows = null; EV.more = true; renderEvents(); if (EV.level !== 'all' || EV.q) evLoad(true); }, 300);
});
$('evMore').addEventListener('click', () => evLoad(false));
const goBtn = (sel, ev) => document.addEventListener(ev, (e) => {
  const b = e.target.closest && e.target.closest(sel);
  if (!b) return;
  const [kind, ...rest] = b.dataset.go.split('/');
  go(kind, rest.join('/'));
});
goBtn('#events button[data-go]', 'mousedown');
goBtn('#exRows button[data-go], #firingBox button[data-go]', 'click');

let project = null; // 수집 서버 주소 · 키 (add-view.js 가 읽어 온다)

// ====================================================================
// 대시보드 보조 정보, 전체 현황
// ====================================================================
const fmtDur = (sec) => {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}일${h ? ` ${h}시간` : ''}` : h ? `${h}시간${m ? ` ${m}분` : ''}` : `${m}분`;
};
const targetEvents = (kind, name, n) => D.events.filter((e) => e.target && e.target.kind === kind && e.target.name === name).slice(-n).reverse();
const eventLines = (list, withTarget) =>
  list.length
    ? list.map((e) => {
        const [icon, label] = LEVEL[e.level] || LEVEL.warning;
        const who = withTarget && e.target ? `<span class="note">${esc(nameOf(e.target))}</span> · ` : '';
        const go1 = evAttr(e);
        return `<div class="evl"${go1}${go1 ? ' title="누르면 그때의 화면을 엽니다"' : ''}><time class="note">${fmtWhen(e.t)}</time><span class="st ${esc(e.level)}">${icon} ${label}</span><span title="${esc(e.title)} · ${esc(e.detail)}">${who}${esc(e.title)} <span class="note">${esc(e.detail)}</span></span></div>`;
      }).join('')
    : '<div class="empty">발생한 이벤트 없음</div>';
const miniBar = (pct) => `<div class="mini"><div class="track"><div class="fill" style="width:${Math.min(100, pct)}%"></div></div><span>${pct.toFixed(0)}%</span></div>`;
// 애플리케이션 ↔ 서버 연결: 트레이서가 보낸 호스트 이름과 서버 에이전트의 이름·호스트 이름을 맞춘다
// 같은 컴퓨터에 서버 에이전트가 여러 이름으로 있으면: 이름이 같은 것 → 지금 살아 있는 것 → 가장 최근 것 순으로 고른다
const serverOf = (app) => { if (!app || !app.host) return undefined; const list = [...D.targets.values()].filter((t) => t.kind === 'server' && (t.name === app.host || t.host === app.host)); return list.find((t) => t.name === app.host && alive(t)) || list.filter(alive).sort((a, b) => b.last - a.last)[0] || list.sort((a, b) => b.last - a.last)[0]; };
const appsOn = (sv) => [...D.targets.values()].filter((t) => t.kind === 'app' && t.host && (t.host === sv.name || t.host === sv.host));
const goChip = (t) => `<button class="chip" data-go="${t.kind}/${esc(t.name)}">${esc(nameOf(t))}</button>`;
const hostCell = (app) => { const s = serverOf(app); return s ? goChip(s) : app.host ? (/^[0-9a-f]{12}$/.test(app.host) ? `도커 컨테이너 <span class="note">${esc(app.host)}</span>` : `${esc(app.host)} <span class="note">(서버 에이전트 없음)</span>`) : '–'; };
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
    ['부하 평균', sv && sv.load ? sv.load.map((v) => (v == null ? '–' : v.toFixed(2))).join(' / ') + ' (1 · 5 · 15분)' : ''],
    ['프로세스 수', sv && sv.procCount ? `${sv.procCount}개` : ''],
    ['에이전트', i.agent],
  ].filter(([, v]) => v);
  $('sInfo').innerHTML = kv.length ? kv.map(([k, v]) => `<dt>${k}</dt><dd title="${esc(v)}">${esc(v)}</dd>`).join('') : '<dt>정보</dt><dd>수집 중…</dd>';
  const top = (SV().procs.list || []).slice(0, 5);
  $('sTop').innerHTML = top.length
    ? `<table><thead><tr><th>프로세스</th><th class="num">개수</th><th class="num">CPU</th><th class="num">메모리</th></tr></thead><tbody>${top
        .map((p) => `<tr class="hit" tabindex="0" data-procq="${esc(p.name)}" title="누르면 이 프로그램의 프로세스를 하나하나 봅니다"><td>${esc(p.name)}</td><td class="num">${p.count}</td><td class="num">${p.cpu.toFixed(1)}%</td><td class="num">${fmtBytes(p.mem)}</td></tr>`)
        .join('')}</tbody></table>`
    : '<div class="empty">프로세스 정보 수집 중…</div>';
  $('sDisks').innerHTML = sv && sv.disks.length
    ? sv.disks.map((d) => diskMeter(d, cur.name)).join('')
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
  try { return withAlerts(t, healthRaw(t)); } finally { RULE_CTX = prev; }
}
// ---- 지금 켜진 알림: 수집 서버가 판정한 것을 그대로 쓴다. 화면이 따로 판정하면 알림은 울리는데 "정상"이라고 말하게 된다 ----
const FIRING = { list: [], at: 0, by: new Map() };
const firingKnown = () => FIRING.at > 0 && Date.now() - FIRING.at < 20000;
const WORSE = { warning: 1, serious: 2, critical: 3, off: 4 };
const worstOf = (list) => list.reduce((a, l) => ((WORSE[l] || 0) > (WORSE[a] || 0) ? l : a), 'ok');
// 알림의 이름표 → 원인을 보러 갈 메뉴
const FIRE_PAGE = [[/^watch:/, 'watch'], [/^disk:/, 'disk'], [/^(cpu|mem|gpu|gpuMem):/, 'proc'], [/^anom:server:/, 'proc'], [/^err:/, 'err'], [/^(slow:|anom:app:)/, 'tx'], [/^blocked:/, 'control'], [/^log:/, 'logs'], [/^web:jsErr:/, 'errors'], [/^web:load:/, 'pages'], [/^web:ajaxFail:/, 'ajax'], [/^db:.*:(conn|lock)$/, 'sessions'], [/^fps:/, 'spike']];
const firePage = (f) => { const p = (FIRE_PAGE.find(([re]) => re.test(f.key)) || [])[1]; return p && f.target && (MENUS[f.target.kind] || []).some(([id]) => id === p) ? p : 'dash'; };
const fireText = (f) => (f.detail ? `${f.title} — ${f.detail}` : f.title);
function withAlerts(t, raw) {
  if (!firingKnown()) return raw.level === 'ok' ? { level: 'unknown', reasons: ['알림 상태를 확인하지 못했습니다'], page: 'dash' } : raw;
  const on = [...(FIRING.by.get(`${t.kind}:${t.name}`) || [])].sort((a, b) => (WORSE[b.level] || 0) - (WORSE[a.level] || 0));
  if (raw.level === 'off') return { ...raw, reasons: [...raw.reasons, ...on.filter((f) => !f.key.startsWith('alive:')).map(fireText)] };
  if (on.length) return { level: worstOf([raw.level, ...on.map((f) => f.level)]), reasons: [...on.map(fireText), ...(raw.own || [])], page: firePage(on[0]) };
  // 이 종류들의 기준은 모두 수집 서버가 본다: 켜진 알림이 없으면 문제가 아니다 (알림보다 먼저 · 늦게 바뀌지 않게)
  return ['server', 'app', 'web', 'game'].includes(t.kind) && !CALM.has(raw.level) ? { level: 'ok', reasons: [], page: 'dash' } : raw;
}
let firingNo = 0, firingSoon = 0;
async function loadFiring() {
  const no = ++firingNo, r = await fetch('/api/firing').then((x) => (x.ok ? x.json() : null)).catch(() => null);
  if (!r || no !== firingNo) return;
  FIRING.list = r.firing || []; FIRING.at = Date.now(); FIRING.by = new Map();
  for (const f of FIRING.list) if (f.target) { const k = `${f.target.kind}:${f.target.name}`; if (!FIRING.by.has(k)) FIRING.by.set(k, []); FIRING.by.get(k).push(f); }
  renderSide(); renderHead(); renderHome();
  document.dispatchEvent(new CustomEvent('firing'));
}
// "몇 초 이어지면" 기준: 그만큼 이어졌을 때만 문제로 본다 (알림과 같은 때에 바뀌게).
// 화면을 막 연 때는 언제부터 그랬는지 모르므로 이어진 것으로 본다
const SINCE = new Map(), openedAt = Date.now();
function lasting(key, on, sec) {
  if (!on) { SINCE.delete(key); return false; }
  if (!SINCE.has(key)) SINCE.set(key, Date.now() - openedAt < 5000 ? 0 : Date.now());
  return Date.now() - SINCE.get(key) >= sec * 1000;
}
function healthRaw(t) {
  const out = { level: 'ok', reasons: [], page: 'dash' };
  const add = (level, text, page) => {
    if (!out.reasons.length) out.page = page || 'dash';
    out.reasons.push(text);
    if (level === 'critical' || out.level === 'ok' || (level === 'serious' && out.level === 'warning')) out.level = level;
  };
  if (t.kind === 'job') return window.jobHealth(t);
  if (t.kind === 'url') {
    const c = (D.urls[t.name] || EMPTY.url).checks.at(-1);
    if ((D.urls[t.name] || {}).off) return { level: 'idle', reasons: ['확인을 멈춰 둠'], page: 'dash' };
    if (!c) return { level: 'idle', reasons: ['첫 확인을 기다리는 중'], page: 'dash' };
    const u = D.urls[t.name] || {};
    // 응답은 왔는데 내용이 다르거나 느린 경우를 "응답하지 않음"과 구분해 말한다
    const all = (D.urls[t.name] || EMPTY.url).checks, need = rule('url', 'fail');
    let fails = 0;
    while (fails < all.length && !all[all.length - 1 - fails].ok) fails++;
    if (!c.ok) add(fails >= Math.min(need, all.length) ? 'critical' : 'warning', c.status && c.status < 400 ? `응답은 오지만 ${c.error}` : `응답하지 않음 (${c.error || '실패'})`);
    else if (c.slow) add('serious', `응답이 느림 (${c.ms}ms, 기준 ${u.slowMs || 0}ms)`);
    if (u.certUntil && u.certUntil - Date.now() < 14 * 86400000) add(u.certUntil - Date.now() < 3 * 86400000 ? 'critical' : 'warning', u.certUntil < Date.now() ? '인증서가 만료됨' : `인증서가 ${Math.floor((u.certUntil - Date.now()) / 86400000)}일 뒤 만료`);
    return out;
  }
  if (t.kind === 'web') {
    const s = (D.webs[t.name] || EMPTY.web).stats.at(-1);
    if (!s || (!s.pv && !s.ajax && !s.err)) return { level: 'idle', reasons: [s && s.users ? '최근 1분 동안 움직임 없음' : '지금 방문자 없음'], page: 'dash' };
    const fr = s.ajax ? (s.ajaxFail / s.ajax) * 100 : 0;
    const last = (k, on) => lasting(`web:${t.name}:${k}`, on, ruleFor('web', k));
    if (last('jsErr', s.err >= rule('web', 'jsErr'))) add('serious', `화면 에러 ${s.err}건 (최근 1분, 기준 ${rule('web', 'jsErr')}건)`, 'errors');
    if (last('ajaxFail', s.ajax >= 10 && fr >= rule('web', 'ajaxFail'))) add('serious', `서버 호출 ${s.ajax}건 중 ${s.ajaxFail}건 실패 (기준 ${rule('web', 'ajaxFail')}%)`, 'ajax');
    if (last('load', (s.loads == null ? s.load > 0 : s.loads >= 3) && s.load >= rule('web', 'load'))) add('warning', `페이지 로딩이 느림 (평균 ${fmtMs(s.load)}, 기준 ${fmtMs(rule('web', 'load'))})`, 'pages');
    return out;
  }
  if (t.kind === 'mw') {
    const b = D.mws[t.name] || EMPTY.mw, s = b.last;
    if (!s) return { level: 'idle', reasons: ['첫 확인을 기다리는 중'], page: 'dash' };
    if (!s.ok) { add(b.firing.some((f) => f.id === 'down') || Date.now() - (s.okAt || 0) > 30000 ? 'critical' : 'warning', `읽지 못함 — ${s.error}`); return out; }
    for (const f of b.firing) add(['critical', 'serious'].includes(f.level) ? f.level : 'warning', f.detail ? `${f.title} — ${f.detail}` : f.title);
    return out;
  }
  if (t.kind === 'net' && alive(t)) {
    const s = (D.nets[t.name] || EMPTY.net).last;
    if (!s) return out;
    if (s.down) { add('critical', '장비가 응답하지 않습니다'); return out; }
    if (s.dropped && s.dropped.length) add('serious', `켜져 있던 포트가 내려갔습니다 (${s.dropped.slice(0, 3).join(', ')})`);
    return out;
  }
  if (t.kind === 'db' && alive(t)) {
    const s = (D.dbs[t.name] || EMPTY.db).last;
    if (!s) return out;
    if (s.down) { add('critical', 'DB 에 접속하지 못합니다'); return out; }
    const pct = s.m.maxConn ? (s.m.conn / s.m.maxConn) * 100 : 0;
    if (pct >= rule('db', 'conn')) add('serious', `접속 수가 한도에 가깝습니다 (${s.m.conn} / ${s.m.maxConn})`, 'sessions');
    if (s.waiting && s.waiting >= rule('db', 'lock')) add('serious', `${s.waiting}개 세션이 락을 기다리는 중`, 'sessions');
    if (s.longest >= 30000) { const say = `${fmtMs(s.longest)} 째 도는 쿼리가 있습니다`; add('warning', say, 'sessions'); out.own = [say]; } // 수집 서버의 알림에는 없는 것
    return out;
  }
  if (!alive(t)) {
    return t.kind === 'game'
      ? { level: 'idle', reasons: ['플레이 중이 아님'], page: 'dash' }
      : { level: 'off', reasons: [t.last ? `${fmtAgo(t.last)} 전부터 데이터가 오지 않음` : "수집 서버를 켠 뒤 아직 데이터가 오지 않음"], page: 'dash' };
  }
  if (t.kind === 'server') {
    const s = (D.servers[t.name] || EMPTY.server).samples.at(-1);
    if (!s) return out;
    const mem = (s.memUsed / s.memTotal) * 100;
    // 지속 시간이 있는 항목은, 그 시간 동안의 측정값이 모두 기준을 넘었을 때만 문제로 본다
    const all = (D.servers[t.name] || EMPTY.server).samples;
    const heldFor = (k, fn) => {
      if (!ruleOn('server', k)) return false;
      const need = ruleFor('server', k) * 1000, limit = rule('server', k); // 화면이 가진 것보다 긴 지속 시간은 가진 만큼으로 본다
      // 1초짜리 값은 출렁이므로 이웃한 두 값의 평균으로 본다 (알림과 같은 방식)
      for (let i = all.length - 1; i >= 0; i--) {
        if (i < all.length - 1 && s.t - all[i].t >= need) break;
        const v = fn(all[i]) || 0, p = i && all[i].t - all[i - 1].t < 2500 ? fn(all[i - 1]) || 0 : v;
        if ((k === 'cpu' ? (v + p) / 2 : v) < limit) return false;
      }
      return true;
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
    const last = (k, on) => lasting(`app:${t.name}:${k}`, on, ruleFor('app', k));
    if (last('errRate', enoughErrs(m) && m.errRate >= rule('app', 'errRate'))) add('critical', `요청 ${m.count1}건 중 ${m.errs}건 실패 (에러율 ${m.errRate.toFixed(0)}%, 기준 ${rule('app', 'errRate')}%)`, 'err');
    if (last('slow', m.avg >= rule('app', 'slow'))) add('serious', `응답이 느림 (평균 ${fmtMs(m.avg)}, 기준 ${fmtMs(rule('app', 'slow'))})`, 'tx');
    if (last('active', m.active >= rule('app', 'active'))) add('serious', `처리가 밀림 (처리 중 ${m.active}건, 기준 ${rule('app', 'active')}건)`);
  } else if (t.kind === 'game') {
    const s = (D.games[t.name] || EMPTY.game).series.at(-1);
    if (s && s.fps < rule('game', 'fps')) add('warning', `화면이 끊김 (FPS ${s.fps.toFixed(0)}, 기준 ${rule('game', 'fps')})`, 'spike');
  }
  return out;
}
// 지금 수치를 한 문장으로
function describe(t) {
  if (t.kind === 'job') return window.jobText(t);
  if (t.kind === 'mw') {
    const b = D.mws[t.name] || EMPTY.mw, s = b.last;
    if (!s) return '';
    return s.ok ? `${b.kpis.map((k) => `${k.title} ${mwText(k, s.values)}`).join(' · ')}${b.noCodes ? ' · 에러 응답은 확인하지 못함' : ''}` : `마지막으로 읽은 때 ${s.okAt ? fmtTime(s.okAt) : '없음'} · ${b.url}`;
  }
  if (t.kind === 'net') {
    const s = (D.nets[t.name] || EMPTY.net).last;
    if (!s) return '';
    if (s.down) return `에이전트가 장비에서 값을 읽지 못하고 있습니다 — ${s.down}`;
    return `포트 ${s.total}개 중 ${s.up}개가 연결되어 있고, 받는 양 ${(s.inBps / 1e6).toFixed(1)} Mbps · 보내는 양 ${(s.outBps / 1e6).toFixed(1)} Mbps 입니다.`;
  }
  if (t.kind === 'db') {
    const s = (D.dbs[t.name] || EMPTY.db).last;
    if (!s) return '';
    if (s.down) return `DB 에이전트가 DB 에 접속하지 못하고 있습니다 — ${s.down}`;
    if (s.blind) return 'DB 에이전트의 계정에 권한이 모자라 다른 세션과 쿼리를 볼 수 없습니다. "세션 · 락"에서 줄 권한을 확인하세요.';
    const e = DBE.of(s.engine), rate = `${e.rateName.replace('초당', '1초에')} ${(s.m[e.rate] || 0).toFixed(1)}건`;
    return `접속 ${s.m.conn ?? '?'}개(한도 ${s.m.maxConn ?? '?'}), ${rate}을 처리하고 있습니다. 지금 실행 중인 쿼리는 ${s.active}개${s.waiting ? `이고, 그중 ${s.waiting}개는 락을 기다리고 있습니다` : s.noLock ? '이고, 락을 기다리는 세션은 권한이 없어 볼 수 없습니다' : '이고, 락을 기다리는 세션은 없습니다'}.`;
  }
  if (t.kind === 'url') {
    const u = D.urls[t.name] || EMPTY.url;
    const c = u.checks.at(-1);
    if (!c) return '';
    const up = upPct((u.checks.filter((x) => x.ok).length / u.checks.length) * 100);
    return c.ok ? `${fmtMs(c.ms)} 만에 응답했습니다. 최근 10분 동안 ${u.checks.length}번 확인해 ${up}% 성공했습니다.` : `마지막 확인 ${fmtTime(c.t)} · 최근 10분 성공률 ${up}%`;
  }
  if (t.kind === 'web') {
    const s = (D.webs[t.name] || EMPTY.web).stats.at(-1);
    if (!s) return '방문자가 페이지를 열면 데이터가 들어옵니다.';
    if (!s.pv && !s.ajax && !s.err && !s.users) return '최근 1분 동안 화면을 연 사람이 없습니다. 누가 페이지를 열면 바로 나타납니다.';
    return `최근 1분 동안 화면을 ${s.pv}번 열었고, 서버 호출 ${s.ajax}건${s.ajax ? `의 평균 응답은 ${fmtMs(s.ajaxAvg)}` : ''}, 화면 에러는 ${s.err}건입니다. 지금 화면을 열어 둔 방문은 ${s.users}곳입니다.`;
  }
  if (!alive(t)) return t.kind === 'game' ? '게임을 실행하면 자동으로 연결됩니다.' : `마지막으로 받은 시각 ${fmtTime(t.last)} · 에이전트나 네트워크를 확인하세요.`;
  if (t.kind === 'server') {
    const s = (D.servers[t.name] || EMPTY.server).samples.at(-1);
    return s ? `CPU ${s.cpu.toFixed(0)}% · 메모리 ${((s.memUsed / s.memTotal) * 100).toFixed(0)}%${s.disks.length ? ` · 디스크 ${diskMax(s).toFixed(0)}%` : ''} 사용 중입니다.` : '';
  }
  if (t.kind === 'app') {
    const m = appSummary(D.apps[t.name] || EMPTY.app);
    if (!m.count1) return '최근 1분 동안 들어온 요청이 없습니다.' + (m.tps > 0 ? '' : ' 애플리케이션은 켜져 있습니다.');
    // 호출 관계도와 같은 최근 1분으로만 말한다 (5초와 1분을 섞으면 같은 화면에서 값이 다르게 보인다)
    const fail = m.errs ? `그중 ${m.errs}건이 실패했습니다.` : '실패한 요청은 없습니다.';
    return `최근 1분 동안 ${m.count1.toLocaleString('ko-KR')}건을 처리했고(1초에 ${(m.count1 / 60).toFixed(1)}건), 평균 ${fmtMs(m.avg1)} 만에 응답했습니다. ${fail}`;
  }
  const g = D.games[t.name] || EMPTY.game;
  const s = g.series.at(-1);
  return s ? `FPS ${s.fps.toFixed(0)} · 현재 씬 ${s.scene} · 최근 1분 끊김 ${g.spikes.filter((p) => p.t >= Date.now() - 60000).length}회` : '';
}
// 미들웨어의 값 하나를 글자로: 단위 · "A / B" · 낱말(정상·주의·위험) · 걸린 시간
const mwNum = (v) => (v == null ? '–' : Math.abs(v) >= 100 || Number.isInteger(v) ? Math.round(v).toLocaleString('ko-KR') : v && Math.abs(v) < 0.01 ? '0.01 미만' : v.toFixed(Math.abs(v) >= 10 ? 1 : 2).replace(/\.?0+$/, ''));
function mwText(k, values, bare) {
  const v = values[k.value], of = k.of ? values[k.of] : null;
  if (v == null) return '–';
  if (k.words) return k.words[v] || mwNum(v);
  if (k.fmt === 'dur') return fmtDur(v);
  return `${mwNum(v)}${of ? ` / ${mwNum(of)}` : ''}${bare ? '' : k.unit || ''}`;
}
// 작은 추이 선 (최근 5분)
function spark(values) {
  let v = values;
  if (v.length > 90) { const n = v.length / 90; v = Array.from({ length: 90 }, (_, i) => { const a = values.slice(Math.floor(i * n), Math.max(Math.floor(i * n) + 1, Math.floor((i + 1) * n))); return a.reduce((x, y) => x + y, 0) / a.length; }); } // 1초마다 오는 값을 90칸으로 묶는다
  if (v.length < 2) return '<svg viewBox="0 0 100 28"></svg>';
  const max = Math.max(1, ...v);
  const pts = v.map((y, i) => `${((i / (v.length - 1)) * 100).toFixed(1)},${(26 - (y / max) * 24).toFixed(1)}`).join(' ');
  return `<svg viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="${C.blue}" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>`;
}
// 대상 하나를 한눈에: 숫자 셋 + 최근 5분 추이. 카드와 목록이 함께 쓴다
function cardData(t, h, asList) {
  const since = Date.now() - WINDOW;
  let nums = [], line = [], what = '', sub = '';
  if (t.kind === 'server') {
    const sv = D.servers[t.name] || EMPTY.server;
    const s = sv.samples.at(-1);
    if (s) nums = [['CPU', `${s.cpu.toFixed(0)}%`], ['메모리', `${((s.memUsed / s.memTotal) * 100).toFixed(0)}%`, nearText('server', 'mem', (s.memUsed / s.memTotal) * 100, t.name)], gpuUtil(s) != null && !asList ? ['GPU', `${gpuUtil(s).toFixed(0)}%`] : ['디스크', s.disks.length ? `${diskMax(s).toFixed(0)}%` : '–', nearText('server', 'disk', diskMax(s), t.name)]];
    line = sv.samples.filter((x) => x.t >= since).map((x) => x.cpu); what = 'CPU 사용률';
    const on = appsOn(t).map((a) => a.name);
    sub = [t.os, on.length ? `실행 중인 애플리케이션: ${on.join(', ')}` : ''].filter(Boolean).join(' · ');
  } else if (t.kind === 'app') {
    const a = D.apps[t.name] || EMPTY.app;
    const m = appSummary(a);
    nums = [['초당 처리 (5초)', `${m.tps.toFixed(1)}건`], ['평균 응답 (5초)', m.tps ? fmtMs(m.avg) : '–'], ['에러율 (1분)', `${m.errRate.toFixed(1)}%`]];
    line = a.stats.filter((x) => x.t >= since && x.tps).map((x) => x.avg); what = '평균 응답시간';
    sub = t.host ? `실행 서버: ${serverOf(t) ? nameOf(serverOf(t)) : t.host}` : '';
  } else if (t.kind === 'web') {
    const w = D.webs[t.name] || EMPTY.web;
    const s = w.stats.at(-1);
    if (s) nums = [['화면 연 횟수 (1분)', `${s.pv}번`], ['서버 호출 평균', s.ajax ? fmtMs(s.ajaxAvg) : '–'], ['화면 에러 (1분)', `${s.err}건`]];
    line = w.stats.filter((x) => x.t >= since).map((x) => x.pv); what = '화면을 연 횟수'; sub = s ? `지금 접속 ${s.users}곳` : '';
  } else if (t.kind === 'mw') {
    const b = D.mws[t.name] || EMPTY.mw;
    if (b.last && b.last.ok) nums = b.kpis.slice(0, 3).map((k) => [k.title, mwText({ ...k, of: null }, b.last.values)]); // 카드는 좁아서 "A / B" 의 A 만
    line = b.spark; what = b.line ? b.line.title : ''; sub = `${b.product} · ${t.host || ''}`;
  } else if (t.kind === 'net') {
    const b = D.nets[t.name] || EMPTY.net;
    const s = b.last;
    if (s && !s.down) nums = [['연결된 포트', `${s.up} / ${s.total}`], ['받는 양', `${(s.inBps / 1e6).toFixed(1)} Mbps`], ['보내는 양', `${(s.outBps / 1e6).toFixed(1)} Mbps`]];
    line = b.samples.map((x) => (x.inBps + x.outBps) / 1e6); what = '통신량 (Mbps)'; sub = t.host || 'SNMP';
  } else if (t.kind === 'db') {
    const b = D.dbs[t.name] || EMPTY.db;
    const s = b.last, e = DBE.of(t.engine || (s && s.engine));
    if (s && !s.down) nums = [['접속', s.m.conn == null ? '?' : `${Math.round(s.m.conn)} / ${Math.round(s.m.maxConn)}`], [e.rateName, (s.m[e.rate] || 0).toFixed(1)], ['락 대기', s.blind || s.noLock ? '?' : `${s.waiting}개`]];
    line = b.samples.map((x) => x.active); what = '실행 중인 쿼리 수'; sub = t.engine ? e.name : '';
  } else if (t.kind === 'job') {
    ({ nums, line, what, sub } = window.jobCard(t));
  } else if (t.kind === 'url') {
    const u = D.urls[t.name] || EMPTY.url;
    const c = u.checks.at(-1);
    if (c) nums = [['응답시간', c.ok ? fmtMs(c.ms) : '–'], ['성공률', `${upPct((u.checks.filter((x) => x.ok).length / u.checks.length) * 100)}%`], ['마지막 확인', fmtTime(c.t).slice(0, 5)]];
    line = u.checks.filter((x) => x.ok).map((x) => x.ms); what = '응답시간'; sub = u.url || t.url || '';
  } else {
    const g = D.games[t.name] || EMPTY.game;
    const s = g.series.at(-1);
    if (s && h.level !== 'idle') nums = [['FPS', s.fps.toFixed(0)], ['끊김 (1분)', `${g.spikes.filter((p) => p.t >= Date.now() - 60000).length}회`], ['메모리', `${s.managedMb.toFixed(0)}MB`]];
    line = g.series.filter((x) => x.t >= since).map((x) => x.fps); what = 'FPS'; sub = s ? `현재 씬: ${s.scene}` : '';
  }
  // 끊긴 대상의 0 은 "0건 처리"가 아니라 "모름"이다: 진짜 값처럼 보여 주지 않는다
  if (h.level === 'off') { nums = []; line = []; }
  return { nums, line, what, sub };
}
function targetCard(t, h) {
  const { nums, line, what, sub } = cardData(t, h);
  const why = h.reasons.length ? `<div class="cw c-${h.level === 'off' ? 'critical' : h.level}" title="${esc(h.reasons.join(' · '))}">${esc(h.reasons.join(' · '))}</div>` : `<div class="cw" title="${esc(sub)}">${esc(sub) || '&nbsp;'}</div>`;
  return `<div class="card ${h.level === 'off' ? 'critical' : h.level}" data-go="${t.kind}/${esc(t.name)}" role="button" tabindex="0"><div class="ckind">${KIND[t.kind]}</div><div class="ct"><b title="${esc(t.name)}">${esc(nameOf(t))}</b>${badge(h)}</div>${why}${
    nums.length ? `<div class="cn">${nums.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>${nums.filter((n) => n[2]).map(([k, , near]) => `<div class="near">! ${esc(k)} ${esc(near)}</div>`).join('')}<div>${spark(line)}<div class="note">${esc(what)} · 최근 5분</div></div>` : `<div class="note" style="white-space:normal">${h.level === 'off' ? `${t.last ? `마지막으로 받은 시각 ${fmtLast(t.last)}<br>` : ''}꺼져 있거나 에이전트가 멈췄습니다. 누르면 확인할 것을 알려 드립니다.` : '표시할 수치가 아직 없습니다'}</div>`
  }</div>`;
}

// 전체 현황의 보기: 카드 / 목록, 전체 / 문제만. 대상이 많으면 처음부터 목록으로 연다 (고른 것은 이 브라우저에 기억)
const HOME = { view: '', bad: false };
try { HOME.view = localStorage.getItem('watching.home') || ''; } catch (e) { /* 기본 보기로 연다 */ }
const homeList = (list) => {
  const rows = list.map(([t, h]) => [t, h, cardData(t, h, true)]);
  const head = (rows.find(([, , d]) => d.nums.length) || [, , { nums: [], what: '' }])[2];
  // 미들웨어처럼 제품마다 보여 주는 값이 다르면 머리글 하나로 묶을 수 없다: 칸마다 이름을 붙인다
  const lab = (d) => d.nums.map(([k]) => k).join('|'), mix = rows.some(([, , d]) => d.nums.length && (lab(d) !== lab(head) || d.what !== head.what));
  return `<div class="panel mstack" style="padding:4px 12px"><table class="hlist${mix ? ' mix' : ''}"><thead><tr><th class="fit">상태</th><th>이름</th>${mix ? `<th colspan="${head.nums.length}" style="width:39%">주요 값 <span class="note">제품마다 다릅니다</span></th>` : head.nums.map(([k]) => `<th class="num" style="width:13%">${esc(k)}</th>`).join('')}<th style="width:20%">${mix ? '흐름' : esc(head.what)} <span class="note">5분</span></th></tr></thead><tbody>${rows
    .map(([t, h, d]) => {
      const cls = h.level === 'off' ? 'critical' : h.level, why = h.reasons.join(' · ');
      return `<tr class="click" data-go="${t.kind}/${esc(t.name)}" tabindex="0"><td class="fit">${badge(h)}</td><td class="nmc" title="${esc(why || d.sub)}"><b>${esc(nameOf(t))}</b>${why ? `<span class="note c-${cls}">${esc(why)}</span>` : ''}</td>${head.nums.map((n, i) => `<td class="num"${d.nums.length ? '' : ' data-none'}><i class="nl">${esc((d.nums[i] || n)[0])}</i>${esc((d.nums[i] || [])[1] || '–')}${(d.nums[i] || [])[2] ? `<span class="near" title="${esc(d.nums[i][2])}">! 기준에 가까움</span>` : ''}</td>`).join('')}<td class="ln">${d.line.length > 1 ? spark(d.line) + (mix ? `<span class="note">${esc(d.what)}</span>` : '') : ''}</td></tr>`;
    })
    .join('')}</tbody></table></div>`;
};
$('hBar').addEventListener('mousedown', (e) => {
  const b = e.target.closest('button[data-hv], button[data-hf]');
  if (!b) return;
  if (b.dataset.hv) { HOME.view = b.dataset.hv; try { localStorage.setItem('watching.home', HOME.view); } catch (err) { /* 이번에만 */ } } else HOME.bad = b.dataset.hf === 'bad';
  renderHome();
});
function renderHome() {
  if (!showing('home')) return;
  const now = Date.now();
  const all = [...D.targets.values()].filter((t) => (!window.PROJECT || (t.project || 'default') === window.PROJECT) && (!GROUP || metaOf(t).group === GROUP)).sort((a, b) => nameOf(a).localeCompare(nameOf(b))); // 왼쪽 목록과 같은 대상만
  const of = (k) => all.filter((t) => t.kind === k);
  const ev5 = D.events.filter((e) => e.level !== 'ok' && e.t >= now - WINDOW);
  // ① 지금 문제가 있는가
  const hs = all.map((t) => [t, health(t)]);
  const bad = hs.filter(([, h]) => !CALM.has(h.level)).sort((a, b) => WORSE[b[1].level] - WORSE[a[1].level]);
  const idle = hs.filter(([, h]) => h.level === 'idle').length;
  const worst = ((w) => (w === 'off' ? 'critical' : w))(worstOf(bad.map(([, h]) => h.level)));
  // 대상이 없는 알림(백업 실패 · 수집 서버 과부하 …)은 대상 칸에 나올 자리가 없으므로 맨 위에 따로 적는다
  const own = FIRING.list.filter((f) => !f.target);
  $('hOwn').innerHTML = firingKnown() ? own.map((f) => `<div class="ownfire"><span class="st ${esc(f.level)}">${(LV[f.level] || LV.warning).join(' ')}</span><span><b>수집 서버 · ${esc(f.title)}</b> <span class="note">${esc(f.detail || '')}</span></span><button class="btn" type="button" data-go="events/">알림 기록 보기</button></div>`).join('') : '';
  $('hHero').innerHTML = !all.length
    ? `<div class="hero idle"><div class="mark">＋</div><div><b class="t">아직 지켜보는 대상이 없습니다</b><p>서버·애플리케이션·URL을 추가하면 여기에 상태가 나타납니다.</p><div class="todo"><div data-go="add/">대상 추가하러 가기<span class="go">열기 →</span></div></div></div></div>`
    : !bad.length && !firingKnown()
      ? `<div class="hero idle"><div class="mark">?</div><div><b class="t">알림 상태를 확인하지 못했습니다</b><p>수집 서버에서 켜진 알림의 목록을 받지 못했습니다. 저절로 다시 시도합니다. 그동안은 정상이라고 볼 수 없습니다.</p></div></div>`
    : !bad.length
      ? `<div class="hero ok"><div class="mark">✓</div><div><b class="t">${idle ? '문제가 있는 대상이 없습니다' : '모든 대상이 정상입니다'}</b><p>${all.length}개 대상${idle ? ` 중 ${all.length - idle}개는 정상이고, ${idle}개는 대기(멈춰 두었거나 아직 값이 없음)입니다.` : '을 지켜보고 있고,'} 대상에 켜져 있는 알림이 없습니다. · ${fmtTime(now)} 기준</p></div></div>`
      : `<div class="hero ${worst}"><div class="mark">${LV[worst][0]}</div><div><b class="t">확인이 필요한 대상이 ${bad.length}개 있습니다</b><p>전체 ${all.length}개 중 ${((n) => `${all.length - bad.length - n - idle}개는 정상${idle ? ` · ${idle}개는 대기` : ''}${n ? `이고, ${n}개는 알림 상태를 확인하지 못했습니다` : '입니다'}`)(hs.filter(([, h]) => h.level === 'unknown').length)}. 아래 줄을 누르면 해당 화면으로 이동합니다.</p><div class="todo">${bad
          .map(([t, h]) => `<div data-go="${t.kind}/${esc(t.name)}" role="button" tabindex="0">${badge(h)}<b>${esc(nameOf(t))}</b><span class="note">${KIND[t.kind]}</span><span>${esc(h.reasons.join(' · '))}</span><span class="go">보러 가기 →</span></div>`)
          .join('')}</div></div></div>`;
  // ② 대상별 카드
  const view = HOME.view || (all.length > 12 ? 'list' : 'card');
  if (!bad.length) HOME.bad = false;
  const bar = all.length < 4 ? '' : `<span class="quick" role="group" aria-label="보여 줄 대상"><button class="chip" type="button" data-hf="all" aria-pressed="${!HOME.bad}">전체 ${all.length}</button><button class="chip" type="button" data-hf="bad" aria-pressed="${HOME.bad}" ${bad.length ? '' : 'disabled'}>문제 있는 것만 ${bad.length}</button></span><span class="quick" role="group" aria-label="보는 방식"><span class="note">보기</span><button class="chip" type="button" data-hv="card" aria-pressed="${view === 'card'}">카드</button><button class="chip" type="button" data-hv="list" aria-pressed="${view === 'list'}">목록</button></span>`;
  if ($('hBar').dataset.html !== bar) { $('hBar').dataset.html = bar; $('hBar').innerHTML = bar; }
  const pick = HOME.bad ? bad : hs;
  // 카드는 종류마다 줄을 바꾸지 않고 이어 놓는다 (오른쪽이 비지 않게). 목록은 종류마다 보여 주는 값이 달라 나눈다
  $('hCards').innerHTML = view === 'card' ? (pick.length ? `<div class="cards">${KIND_ORDER.flatMap((k) => pick.filter(([t]) => t.kind === k)).map(([t, h]) => targetCard(t, h)).join('')}</div>` : '') : KIND_ORDER
    .map((k) => {
      const list = pick.filter(([t]) => t.kind === k);
      return list.length ? `<div class="sect">${KIND[k]} <span class="note">${list.length}개 · 누르면 자세히 봅니다</span></div>${homeList(list)}` : '';
    })
    .join('');
  $('hInfo').innerHTML = [
    ['지켜보는 대상', `서버 ${of('server').length} · 애플리케이션 ${of('app').length} · DB ${of('db').length} · 미들웨어 ${of('mw').length} · 네트워크 장비 ${of('net').length} · 브라우저 ${of('web').length} · URL ${of('url').length} · 정기 작업 ${of('job').length} · 게임 ${of('game').length}`],
    ['최근 5분 알림', `${ev5.length}건`],
    ['저장된 데이터', storageInfo ? fmtBytes(storageInfo.size) : '–'],
    ['보관 기간', storageInfo ? `지표 ${storageInfo.keepDays}일 (5분 평균은 ${storageInfo.keepLongDays}일) · 요청 기록 ${storageInfo.keepTxHours}시간` : '–'],
    ['기록 시작', storageInfo && storageInfo.oldest ? fmtStamp(storageInfo.oldest) : '–'],
  ].map(([k, v]) => `<dt>${k}</dt><dd title="${esc(v)}">${esc(v)}</dd>`).join('');
  const row = (t, cells) => `<tr class="click" data-go="${t.kind}/${esc(t.name)}"><td>${esc(t.name)}</td><td class="fit">${stateCell(t)}</td>${cells}</tr>`;
  const sv = of('server');
  $('hServers').innerHTML = sv.length
    ? `<table><thead><tr><th>이름</th><th class="fit">상태</th><th class="fit">운영체제</th><th style="width:17%">CPU</th><th style="width:17%">메모리</th><th class="num">디스크</th><th class="num">수신</th><th class="num">송신</th><th class="num">가동 시간</th><th class="fit">애플리케이션</th></tr></thead><tbody>${sv
        .map((t) => {
          const s = (D.servers[t.name] || EMPTY.server).samples.at(-1);
          if (!s) return row(t, '<td colspan="8" class="note">데이터 없음</td>');
          const disk = s.disks.length ? Math.max(...s.disks.map(diskPct)).toFixed(0) + '%' : '–';
          return row(t, `<td class="fit">${esc(s.os || '')}</td><td>${miniBar(s.cpu)}</td><td>${miniBar((s.memUsed / s.memTotal) * 100)}</td><td class="num">${disk}</td><td class="num">${fmtBytes(s.netRx)}/s</td><td class="num">${fmtBytes(s.netTx)}/s</td><td class="num">${s.uptime ? fmtDur(s.uptime) : '–'}</td><td class="fit">${appsOn(t).map(goChip).join(' ') || '–'}</td>`);
        })
        .join('')}</tbody></table>`
    : '<div class="empty">연결된 서버 없음</div>';
  const ap = of('app');
  $('hApps').innerHTML = ap.length
    ? `<table><thead><tr><th>이름</th><th class="fit">상태</th><th class="fit">실행 서버</th><th class="num">TPS (5초)</th><th class="num">평균 응답 (5초)</th><th class="num">에러율 (1분)</th><th class="num">Apdex</th><th class="num">액티브</th><th class="num">최근 5분 이벤트</th></tr></thead><tbody>${ap
        .map((t) => {
          const m = appSummary(D.apps[t.name] || EMPTY.app);
          const n = ev5.filter((e) => e.target && e.target.kind === 'app' && e.target.name === t.name).length;
          return row(t, `<td class="fit">${hostCell(t)}</td><td class="num">${m.tps.toFixed(1)}</td><td class="num">${m.tps ? fmtMs(m.avg) : '–'}</td><td class="num">${m.errRate.toFixed(1)}%</td><td class="num">${m.apdex == null ? '–' : m.apdex.toFixed(2)}</td><td class="num">${m.active}</td><td class="num">${n}</td>`);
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
          return row(t, `<td class="mono" title="${esc(u.url || t.url)}">${esc(u.url || t.url || '')}</td><td class="num">${c.ok ? fmtMs(c.ms) : '–'}</td><td class="num">${((u.checks.filter((x) => x.ok).length / u.checks.length) * 100).toFixed(0)}%</td><td class="num">${fmtTime(c.t)}</td>`);
        })
        .join('')}</tbody></table>`
    : '<div class="empty">등록된 URL 없음 · "대상 추가"에서 넣을 수 있습니다</div>';
  $('hEvents').innerHTML = eventLines([...D.events].slice(-4).reverse(), true);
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
// 확인 창. 브라우저 기본 창(confirm·alert)은 앱 안 브라우저나 끼워 넣은 화면에서 뜨지 않고 '취소'로 처리되므로 화면 안에 직접 그린다.
// askConfirm('지울까요?', { ok: '지우기', danger: true }) → 누르면 true / 취소·Esc·바깥 누름은 false.  tell('안내') → 확인 버튼 하나.
// opt.input = { label, value, max } 를 주면 글 한 줄을 입력받아 그 글(빈 칸이면 닫히지 않음)을 돌려준다.
function askConfirm(message, opt = {}) {
  return new Promise((done) => {
    const back = document.activeElement;
    const w = document.createElement('div');
    w.setAttribute('role', 'dialog'); w.setAttribute('aria-modal', 'true');
    w.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.55);padding:16px';
    w.innerHTML = `<div style="background:var(--surface);color:var(--ink);border:1px solid var(--border, #444);border-radius:10px;max-width:440px;width:100%;padding:18px 18px 14px;box-shadow:0 12px 40px rgba(0,0,0,.5)">
      ${opt.title ? `<div style="font-weight:700;font-size:15px;margin-bottom:8px">${esc(opt.title)}</div>` : ''}
      <div style="font-size:13.5px;line-height:1.6;white-space:pre-line">${esc(message)}</div>
      ${opt.input ? `<label style="display:block;margin-top:12px;font-size:12px;color:var(--ink-2)">${esc(opt.input.label || '')}<input class="inp" data-in maxlength="${Number(opt.input.max) || 40}" value="${esc(opt.input.value || '')}" style="display:block;width:100%;box-sizing:border-box;margin-top:4px"></label>` : ''}
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px">${opt.only ? '' : `<button class="btn" data-a="no">${esc(opt.cancel || '취소')}</button>`}<button class="btn primary" data-a="yes"${opt.danger ? ' style="background:#c0392b;border-color:#c0392b;color:#fff"' : ''}>${esc(opt.ok || '확인')}</button></div></div>`;
    const close = (v) => { document.removeEventListener('keydown', onKey, true); w.remove(); if (back && back.focus) try { back.focus(); } catch {} done(v); };
    const inp = () => w.querySelector('[data-in]');
    const yes = () => { if (!opt.input) return close(true); const v = inp().value.trim(); if (!v) return inp().focus(); close(v); };
    const onKey = (e) => { if (e.key === 'Enter' && e.target === inp() && !e.isComposing) { e.preventDefault(); return yes(); } if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(false); } else if (e.key === 'Tab') { const bs = [...w.querySelectorAll('input, button')]; const i = bs.indexOf(document.activeElement); e.preventDefault(); bs[(i + (e.shiftKey ? bs.length - 1 : 1)) % bs.length].focus(); } };
    w.addEventListener('click', (e) => { e.stopPropagation(); const a = e.target.closest('[data-a]'); if (a) (a.dataset.a === 'yes' ? yes() : close(false)); else if (e.target === w) close(false); });
    w.addEventListener('mousedown', (e) => e.stopPropagation());
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(w);
    // 되돌릴 수 없는 일은 '취소'에, 그 밖에는 '확인'에 먼저 초점을 둔다
    if (opt.input) { inp().focus(); inp().select(); } else (w.querySelector(opt.danger && !opt.only ? '[data-a=no]' : '[data-a=yes]')).focus();
  });
}
const tell = (message, opt = {}) => askConfirm(message, { ...opt, only: true });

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
        ['상태', u.off ? '멈춤' : c.ok ? (c.slow ? '느림' : '정상') : '실패', '', u.off ? '확인을 멈춰 두었습니다' : c.ok ? (/^tcp:/.test(u.url) ? '포트가 열려 있음' : `HTTP ${c.status}`) : c.error || ''],
        ['응답시간', !c.ok ? '–' : c.ms >= 1000 ? (c.ms / 1000).toFixed(2) : c.ms.toFixed(0), !c.ok ? '' : c.ms >= 1000 ? 's' : 'ms', c.ok ? `마지막 확인 ${fmtTime(c.t)}` : `마지막 확인 ${fmtTime(c.t)} 에 실패해 잰 값이 없음`],
        ['가용률', upPct((okN / u.checks.length) * 100), '%', `최근 10분 ${u.checks.length}회 중 ${okN}회 성공`],
        ['확인 주기', u.interval || 30, '초', '수집 서버가 직접 호출'],
        ['느림 기준', u.slowMs ? u.slowMs : '없음', u.slowMs ? 'ms' : '', /^tcp:/.test(u.url) ? '연결되는지만 봅니다' : u.expect ? `"${u.expect}" 이(가) 있어야 정상` : '내용은 확인하지 않음'],
        ...(u.certUntil ? [['인증서', Math.floor((u.certUntil - Date.now()) / 86400000), '일 남음', `${new Date(u.certUntil).toLocaleDateString('ko-KR')} 만료`]] : []),
        ['주소', u.url || t.url || '', '', ''],
      ])
    : kpiTiles([['상태', '확인 대기 중', '', u.url || t.url || '']]));
  $('uPause').textContent = u.off ? '다시 시작' : '확인 멈추기';
  window.urlView.draw();
  $('uEvents').innerHTML = eventLines(targetEvents('url', cur.name, 8));
}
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
  ['app', 'errRate', '최근 10초 에러율이 기준 이상 (요청이 적은 서비스는 최근 1분)', '%', true],
  ['app', 'slow', '최근 10초 평균 응답시간이 기준 이상 (요청이 적은 서비스는 최근 1분)', 'ms', true],
  ['app', 'active', '처리 중인 요청이 기준 이상', '건', true],
  ['db', 'down', 'DB 에 접속할 수 없음', '', false],
  ['db', 'conn', '접속 수가 한도의 기준 이상', '%', true],
  ['db', 'lock', '락을 기다리는 세션 수가 기준 이상', '개', true],
  ['db', 'space', '저장 공간이 한도의 기준 이상 (Oracle · SQL Server)', '%', false],
  ['db', 'repl', '복제가 멈추거나 원본보다 기준 이상 늦음', '초', true],
  ['game', 'fps', 'FPS가 기준 미만 (5초 지속)', 'FPS', false],
  ['web', 'jsErr', '최근 1분 화면 에러 수가 기준 이상', '건', true],
  ['web', 'load', '최근 1분 평균 페이지 로딩 시간이 기준 이상 (새로 연 화면 3번 이상일 때)', 'ms', true],
  ['web', 'ajaxFail', '최근 1분 서버 호출 실패율이 기준 이상 (10건 이상일 때)', '%', true],
  ['url', 'fail', '연속 실패 횟수가 기준 이상', '회', false],
  ['', 'silent', '에이전트가 기준 시간 넘게 데이터를 보내지 않음', '초', false],
];
const RULE_GROUP = { server: '서버', app: '애플리케이션', db: '데이터베이스', '': '데이터가 끊겼을 때 (서버 · 애플리케이션)', web: '브라우저', game: '게임', url: 'URL' };
const RULE_OPEN = new Map(); // 사용자가 펴거나 접은 종류
const WH_LEVELS = [['critical', '심각'], ['serious', '경고'], ['warning', '주의'], ['ok', '해소']];
let ruleScope = ''; // '' = 전체 기준, 'server:이름' / 'app:이름' = 그 대상만의 기준
function renderRuleRows() {
  const R = RULES;
  if (!R) return;
  const [sk] = ruleScope.split(':');
  const own = (ruleScope && R.overrides && R.overrides[ruleScope]) || {};
  const rows = RULE_ROWS.filter(([g]) => !ruleScope || g === sk);
  $('ruleScopeNote').textContent = ruleScope ? '"따로 정함"을 켠 항목만 이 대상에 다르게 적용되고, 나머지는 전체 기준을 따릅니다.' : '따로 정하지 않은 모든 대상에 적용됩니다.';
  $('ruleHead').innerHTML = `<tr>${ruleScope ? '<th class="fit">따로 정함</th>' : ''}<th class="fit">알림</th><th>조건</th><th>기준값</th><th title="조건이 이 시간 동안 계속될 때만 알립니다. 0 = 넘는 즉시">지속 시간</th></tr>`;
  const row = ([g, k, label, unit, hasFor], hide) => {
    const base = g ? R[g][k] : R[k];
    const mine = own[k];
    const r = mine || base;
    const id = `${g}.${k}`;
    const dis = ruleScope && !mine ? 'disabled' : '';
    return `<tr data-rgr="${g}"${hide ? ' hidden' : ''}>${ruleScope ? `<td class="fit own"><label><input type="checkbox" data-own="${id}" ${mine ? 'checked' : ''} aria-label="${esc(label)} 이 대상만 따로 정함"> <span class="mlab">따로 정함</span></label></td>` : ''}<td class="fit"><input type="checkbox" data-rule="${id}" ${r.on ? 'checked' : ''} ${dis} aria-label="${esc(label)} 알림 사용"></td><td class="cond">${esc(label)}</td><td>${unit ? '<span class="mlab">기준</span> ' : '<span class="note">–</span>'}<input class="inp" type="${unit ? 'number' : 'hidden'}" min="0" data-value="${id}" value="${r.value}" ${dis} aria-label="${esc(label)} 기준값"> <span class="note">${unit}</span></td><td>${hasFor ? `<span class="mlab">지속</span> <input class="inp" type="number" min="0" max="3600" step="1" style="width:84px" data-for="${id}" value="${r.for || 0}" ${dis} aria-label="${esc(label)} 지속 시간"> <span class="note">초${(r.for || 0) === 0 ? ' (즉시)' : ''}</span>` : '<span class="note">–</span>'}</td></tr>`;
  };
  if (ruleScope) { $('ruleRows').innerHTML = rows.map((r) => row(r)).join(''); return; }
  // 종류별로 묶는다. 연결된 대상이 없는 종류는 접어 둔다 (값은 화면에 남아 있어 저장할 때 그대로 간다)
  const have = new Set([...D.targets.values()].map((t) => t.kind));
  $('ruleRows').innerHTML = Object.keys(RULE_GROUP).map((g) => {
    const list = rows.filter((r) => r[0] === g), none = g && !have.has(g), open = RULE_OPEN.has(g) ? RULE_OPEN.get(g) : !none;
    return `<tr class="rgh"><td colspan="4"><button type="button" data-rg="${g}" aria-expanded="${open}"><span class="tw" aria-hidden="true">${open ? '▼' : '▶'}</span>${RULE_GROUP[g]} <span class="note">${list.length}개${none ? ' · 연결된 대상 없음' : ''}</span></button></td></tr>${list.map((r) => row(r, !open)).join('')}`;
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
    if (!['server', 'app', 'db', 'web'].includes(t.kind)) continue;
    const key = `${t.kind}:${t.name}`;
    opts.push([key, `${KIND[t.kind]} · ${t.name}${RULES && RULES.overrides && RULES.overrides[key] ? ' (따로 정함)' : ''}`]);
  }
  if (!opts.some(([v]) => v === ruleScope)) ruleScope = '';
  $('ruleScope').innerHTML = opts.map(([v, label]) => `<option value="${esc(v)}" ${v === ruleScope ? 'selected' : ''}>${esc(label)}</option>`).join('');
}
const sendState = (w) => (w ? `마지막 전송 ${fmtTime(w.t)} · ${w.ok ? `<span class="st ok">✓ 성공</span>${w.refused ? ` <span class="st warning">! 거부된 주소: ${esc(w.refused)}</span>` : ''}` : `<span class="st critical">✕ 실패 (${esc(w.error || 'HTTP ' + w.status)})</span>${w.retrying ? ' · 잠시 뒤 다시 보냅니다' : w.tries > 1 ? ` · ${w.tries}번 시도` : ''}`}${w.ok && w.tries > 1 ? ` · ${w.tries}번째에 성공` : ''}` : '');
// 고치고 아직 저장하지 않은 것이 있으면, 자동으로 다시 불러와 덮어쓰지 않는다
$('ruleRows').addEventListener('click', (e) => {
  const b = e.target.closest('[data-rg]');
  if (!b) return;
  const open = b.getAttribute('aria-expanded') !== 'true', g = b.dataset.rg;
  RULE_OPEN.set(g, open);
  b.setAttribute('aria-expanded', open); b.querySelector('.tw').textContent = open ? '▼' : '▶';
  for (const r of $('ruleRows').querySelectorAll(`[data-rgr="${g}"]`)) r.hidden = !open; // 고치던 값이 남게 다시 그리지 않는다
});
$('alNav').addEventListener('click', (e) => { const b = e.target.closest('[data-at]'); if (b) $(b.dataset.at).scrollIntoView({ block: 'start', behavior: 'smooth' }); });
let alertDirty = false, alertVer = '';
// 저장하지 않은 것이 있으면 저장 단추가 화면 아래에 늘 보인다
function setDirty(on) {
  alertDirty = on;
  $('ruleBar').classList.toggle('on', on);
  if (on && !$('ruleUndo')) $('ruleMsg').innerHTML = NOT_SAVED;
}
const NOT_SAVED = '<span class="st warning">! 저장하지 않은 변경이 있습니다</span> <button class="chip" type="button" id="ruleUndo">고친 것 되돌리기</button>';
$('ruleMsg').addEventListener('click', (e) => { if (e.target.id === 'ruleUndo') loadAlertSettings(); });
document.addEventListener('input', (e) => {
  if (!showing('alerts') || !(e.target.closest('#ruleRows, #whLevels, #nRoutes, #whMore') || /^(whUrl|nRepeat|m(Host|Port|Secure|User|Pass|From|To))$/.test(e.target.id))) return;
  setDirty(true);
});
addEventListener('beforeunload', (e) => { if (alertDirty) e.preventDefault(); });
async function loadAlertSettings() {
  if (window.loadSched) window.loadSched();
  const d = await fetch('/api/settings').then((r) => r.json()).catch(() => null);
  if (!d) { $('ruleRows').innerHTML = '<tr><td colspan="5" class="empty">설정을 읽을 수 없습니다</td></tr>'; return; }
  const R = (RULES = d.rules);
  setDirty(false); alertVer = d.ver || '';
  WATCHES = d.watches || [];
  renderRuleScope();
  renderRuleRows();
  $('whUrl').value = R.webhook.url;
  $('whLevels').innerHTML = WH_LEVELS.map(([v, label]) => `<label><input type="checkbox" data-level="${v}" ${R.webhook.levels.includes(v) ? 'checked' : ''}> ${label}</label>`).join('');
  const m = R.mail || {};
  $('mHost').value = m.host || ''; $('mPort').value = m.port || 587; $('mSecure').value = m.secure || 'starttls';
  $('mUser').value = m.user || ''; $('mFrom').value = m.from || ''; $('mTo').value = m.to || '';
  $('mPass').value = ''; $('mPass').placeholder = m.hasPass ? '저장되어 있음 · 바꿀 때만 입력' : '';
  const nt = R.notify || { repeat: 0, routes: [] };
  if (![...$('nRepeat').options].some((o) => Number(o.value) === nt.repeat)) $('nRepeat').add(new Option(`${nt.repeat}분마다`, nt.repeat));
  $('nRepeat').value = nt.repeat || 0;
  HOOKS = (R.webhook.more || []).map((h) => ({ ...h, levels: [...h.levels] }));
  renderHooks();
  ROUTES = (nt.routes || []).map((r) => ({ ...r }));
  renderRoutes();
  $('ruleMsg').textContent = '';
  $('whMsg').innerHTML = sendState(d.webhookLast);
  $('mailMsg').innerHTML = sendState(d.mailLast);
}
// 웹훅을 더 둔다: 받는 곳마다 등급과 대상을 따로 정한다
let HOOKS = [];
function renderHooks() {
  const opts = [['', '모든 대상'], ...routeTargets()];
  $('whMore').innerHTML = HOOKS.map((h, i) => `<div class="hookRow" data-hook="${i}">
      <input class="inp" data-hk="name" value="${esc(h.name)}" placeholder="이름 (예: DBA 채널)" maxlength="40" style="width:150px" aria-label="이름">
      <input class="inp" data-hk="url" type="url" value="${esc(h.url)}" placeholder="https://hooks.slack.com/services/…" style="flex:1;min-width:220px" aria-label="웹훅 주소">
      <select class="inp" data-hk="target" aria-label="대상">${(opts.some(([v]) => v === h.target) ? opts : [[h.target, h.target + ' (지금 없는 대상)'], ...opts]).map(([v, l]) => `<option value="${esc(v)}" ${v === h.target ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
      <span class="hookLv">${WH_LEVELS.map(([v, l]) => `<label><input type="checkbox" data-hk="lv" value="${v}" ${h.levels.includes(v) ? 'checked' : ''}> ${l}</label>`).join('')}</span>
      <button class="btn" type="button" data-hk="test">시험</button><button class="btn" type="button" data-hk="del" aria-label="이 웹훅 지우기">✕</button><span class="msg" data-hk="msg"></span></div>`).join('');
}
const readHooks = () => { for (const row of document.querySelectorAll('#whMore [data-hook]')) { const h = HOOKS[Number(row.dataset.hook)], g = (k) => row.querySelector(`[data-hk=${k}]`); if (h) Object.assign(h, { name: g('name').value.trim(), url: g('url').value.trim(), target: g('target').value, levels: [...row.querySelectorAll('[data-hk=lv]')].filter((c) => c.checked).map((c) => c.value) }); } return HOOKS; };
$('whMoreAdd').addEventListener('click', () => { readHooks(); if (HOOKS.length >= 10) return tell('웹훅은 10곳까지 더할 수 있습니다.'); HOOKS.push({ name: '', url: '', target: '', levels: ['critical', 'serious', 'warning', 'ok'] }); setDirty(true); renderHooks(); });
$('whMore').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-hk]'), row = b && b.closest('[data-hook]');
  if (!b) return;
  readHooks();
  const i = Number(row.dataset.hook);
  if (b.dataset.hk === 'del') { HOOKS.splice(i, 1); setDirty(true); return renderHooks(); }
  const m = row.querySelector('[data-hk=msg]'); m.textContent = '보내는 중…';
  const r = await postJson('/api/webhook-test', { url: HOOKS[i].url });
  m.innerHTML = r.ok ? '<span class="st ok">✓ 전송 성공</span>' : `<span class="st critical">✕ ${esc(r.error || 'HTTP ' + r.status)}</span>`;
});
// 대상별 받는 사람
let ROUTES = [];
function routeTargets() {
  const kinds = KIND_ORDER;
  const list = groupsOf([...D.targets.values()]).map((g) => [`group:${g}`, `묶음 · ${g}`]);
  for (const k of kinds) {
    const ts = [...D.targets.values()].filter((t) => t.kind === k);
    if (!ts.length) continue;
    list.push([`${k}:*`, `${KIND[k]} 전체`]);
    for (const t of ts) list.push([`${k}:${t.name}`, `${KIND[k]} · ${t.name}`]);
  }
  return list;
}
function renderRoutes() {
  const opts = routeTargets();
  $('nRoutes').innerHTML = ROUTES.length
    ? ROUTES.map((r, i) => {
        const known = opts.some(([v]) => v === r.target);
        return `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center" data-route="${i}">
          <select class="inp" data-rt="target" aria-label="대상">${(known ? opts : [[r.target, r.target + ' (지금 없는 대상)'], ...opts]).map(([v, l]) => `<option value="${esc(v)}" ${v === r.target ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
          <input class="inp" data-rt="to" value="${esc(r.to)}" placeholder="예: dba@example.com (여러 명은 쉼표로)" style="flex:1;min-width:220px" aria-label="받는 주소">
          <label class="note" title="켜면 이 대상의 알림은 위의 기본 받는 주소로는 가지 않습니다"><input type="checkbox" data-rt="only" ${r.only ? 'checked' : ''}> 이 사람에게만</label>
          <button class="btn" type="button" data-rt="del" aria-label="이 줄 지우기">✕</button></div>`;
      }).join('')
    : '<div class="note">아직 없습니다. 예: "데이터베이스 전체"의 알림을 DBA 에게도 보내기.</div>';
}
const readRoutes = () => { for (const row of document.querySelectorAll('#nRoutes [data-route]')) { const r = ROUTES[Number(row.dataset.route)]; if (!r) continue; r.target = row.querySelector('[data-rt=target]').value; r.to = row.querySelector('[data-rt=to]').value.trim(); r.only = row.querySelector('[data-rt=only]').checked; } };
$('nRouteAdd').addEventListener('click', () => { readRoutes(); const o = routeTargets(); if (!o.length) return tell('먼저 모니터링 대상을 하나 이상 추가해 주세요.'); if (ROUTES.length >= 30) return tell('받는 사람은 30줄까지 정할 수 있습니다.'); ROUTES.push({ target: o[0][0], to: '', only: false }); renderRoutes(); const ins = $('nRoutes').querySelectorAll('[data-rt=to]'); ins[ins.length - 1].focus(); });
$('nRoutes').addEventListener('click', (e) => { const b = e.target.closest('[data-rt=del]'); if (!b) return; readRoutes(); ROUTES.splice(Number(b.closest('[data-route]').dataset.route), 1); setDirty(true); renderRoutes(); });
const mailForm = () => ({ host: $('mHost').value.trim(), port: Number($('mPort').value) || 587, secure: $('mSecure').value, user: $('mUser').value.trim(), pass: $('mPass').value, from: $('mFrom').value.trim(), to: $('mTo').value.trim() });
$('ruleScope').addEventListener('change', () => { readRuleRows(); ruleScope = $('ruleScope').value; renderRuleRows(); });
$('ruleRows').addEventListener('change', (e) => { if (e.target.dataset.own) { readRuleRows(); renderRuleRows(); } });
$('ruleSave').addEventListener('click', async () => {
  if (!RULES) return;
  readRuleRows();
  const rules = { ...RULES, webhook: { url: $('whUrl').value.trim(), levels: [...document.querySelectorAll('[data-level]')].filter((c) => c.checked).map((c) => c.dataset.level), more: readHooks().filter((h) => h.url && h.levels.length) }, mail: mailForm(), notify: { repeat: Number($('nRepeat').value) || 0, routes: (readRoutes(), ROUTES.filter((r) => r.to)) } };
  const r = await postJson('/api/settings', { rules, ver: alertVer });
  if (r.ok) await loadAlertSettings();
  else if (r.stale && (await askConfirm('그 사이에 다른 사람이 알림 설정을 바꿨습니다.\n새로 불러오면 지금 화면에서 고친 것은 사라집니다.', { title: '설정이 바뀌었습니다', ok: '새로 불러오기' }))) return loadAlertSettings();
  if (r.ok) { $('ruleBar').classList.add('on'); setTimeout(() => { if (!alertDirty) $('ruleBar').classList.remove('on'); }, 3000); } // 저장됐다는 말이 보이게 잠깐 더 둔다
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
// 가끔 쓰는 것은 왼쪽 목록에 늘어놓지 않고 "관리" 하나로 묶어, 누르면 위쪽 탭으로 나뉜다
const inAdmin = () => ADMIN_MENU.some(([k]) => k === cur.kind);
// 이 계정이 쓸 수 있는 메뉴인가: 감사 기록과 수집 서버는 관리자만, 전체를 합친 화면은 일부 대상만 보는 계정에 보이지 않는다
const canOpen = (k) => (isAdmin() || !['audit', 'system', 'ai'].includes(k)) && !(ME && ME.scope && ME.scope.length && ['report', 'usage', 'audit', 'system', 'api'].includes(k));
const adminMenu = () => ADMIN_MENU.filter(([k]) => canOpen(k));
const SIDE_ICON = {
  home: 'M2.5 7.5 8 3l5.5 4.5v6h-11z',
  boards: 'M2.5 2.5H7V7H2.5zM9 2.5h4.5V7H9zM2.5 9H7v4.5H2.5zM9 9h4.5v4.5H9z',
  report: 'M3.5 2.5h6l3 3v8h-9zM5.8 8h4.4M5.8 10.6h4.4',
  explore: 'M2.5 13.5h11M2.5 13.5v-11M4.5 10.5l3-3.5 2.5 2 3.5-5',
  events: 'M8 2.5A3.5 3.5 0 0 1 11.5 6c0 2.8.8 3.8 1.5 4.6H3C3.7 9.8 4.5 8.8 4.5 6A3.5 3.5 0 0 1 8 2.5zM6.6 12.8a1.5 1.5 0 0 0 2.8 0',
  add: 'M8 3v10M3 8h10',
  guide: 'M8 4.2C6.8 3.2 5 2.8 2.5 2.8v9.4c2.5 0 4.3.4 5.5 1.4 1.2-1 3-1.4 5.5-1.4V2.8C11 2.8 9.2 3.2 8 4.2zM8 4.2v9.4',
  admin: 'M2.5 5h5M11 5h2.5M2.5 11H5M8.5 11h5M9.25 3.25a1.75 1.75 0 1 0 .01 0zM6.75 9.25a1.75 1.75 0 1 0 .01 0z',
};
// ---- 왼쪽 목록에서 찾기 · 접기 ----
let sideQ = '';
// 접어 둔 묶음 (브라우저에 기억)
const GRP_SHUT = new Set((() => { try { return JSON.parse(localStorage.getItem('watching.grpShut')) || []; } catch { return []; } })());
// + 로 만들었지만 아직 대상이 없는 묶음. 서버에는 대상에 적은 묶음만 남으므로 이 브라우저에 기억한다
const GRP_EMPTY = (() => { try { return JSON.parse(localStorage.getItem('watching.grpEmpty')) || {}; } catch { return {}; } })();
const saveEmpty = () => { try { localStorage.setItem('watching.grpEmpty', JSON.stringify(GRP_EMPTY)); } catch { /* 이번만 */ } };
let sideDrag = null; // 끌고 있는 대상. 끄는 동안 목록을 다시 그리면 끌기가 끊긴다
let GROUP = ''; // 골라 둔 묶음 (비면 전체)
try { GROUP = localStorage.getItem('watching.group') || ''; } catch (e) { /* 전체로 연다 */ }
const groupsOf = (list) => [...new Set(list.map((t) => metaOf(t).group).filter(Boolean))].sort((a, b) => a.localeCompare(b));
$('side').addEventListener('change', (e) => {
  if (e.target.id !== 'groupSel') return;
  GROUP = e.target.value === '전체' && e.target.selectedIndex === 0 ? '' : e.target.value;
  try { localStorage.setItem('watching.group', GROUP); } catch (err) { /* 이번에만 */ }
  e.target.blur();
  renderSide(); renderHome();
});
const FOLD = new Set(); // 접어 둔 종류 (이 브라우저에 기억한다)
try { for (const k of JSON.parse(localStorage.getItem('watching.fold') || '[]')) FOLD.add(k); } catch (e) { /* 기억하지 못해도 쓰는 데는 지장이 없다 */ }
$('sideQ').addEventListener('input', () => { sideQ = $('sideQ').value; renderSide(); });
$('sideQ').addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Escape' && sideQ) { e.stopPropagation(); sideQ = $('sideQ').value = ''; renderSide(); }
  if (e.key === 'Enter') { const b = $('sideList').querySelector('button[data-go]:not([data-go="add/"])'); if (sideQ.trim() && b) b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); } // 맨 위 결과로 바로 간다
});
$('side').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-fold]');
  if (!b) return;
  const k = b.dataset.fold;
  if (!FOLD.delete(k)) FOLD.add(k);
  try { localStorage.setItem('watching.fold', JSON.stringify([...FOLD])); } catch (err) { /* 이번에만 접힌다 */ }
  renderSide();
  const again = $('side').querySelector(`button[data-fold="${k}"]`);
  if (again) again.focus();
});
const sideRow = (icon, to, label, on, tag = '') => `<button data-go="${to}/" aria-current="${on}"><svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="${SIDE_ICON[icon]}"/></svg><span class="nm">${label}</span>${tag}</button>`;
function renderSide() {
  if (sideDrag) return;
  if (document.activeElement && ['projSel', 'groupSel'].includes(document.activeElement.id) && !renderSide.force) return; // 프로젝트를 고르는 중에는 목록을 다시 그리지 않는다 (펼친 칸이 닫히지 않게)
  const inProj = [...D.targets.values()].filter((t) => !window.PROJECT || (t.project || 'default') === window.PROJECT); // 프로젝트를 골랐으면 그 프로젝트의 대상만
  const groups = groupsOf(inProj);
  if (GROUP && !groups.includes(GROUP)) GROUP = '';
  const items = inProj.filter((t) => !GROUP || metaOf(t).group === GROUP);
  const groupPick = groups.length ? `<label class="note" style="display:block;padding:2px 4px 6px">묶음<select class="inp" id="groupSel" style="width:100%;margin-top:3px"><option value="">전체</option>${groups.map((g) => `<option ${g === GROUP ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select></label>` : '';
  const projs = typeof PROJECTS === 'function' ? PROJECTS() : [];
  // 프로젝트가 둘 이상일 때만 목록 맨 위에 고르는 칸이 나온다
  const projPick = projs.length > 1 ? `<label class="note" style="display:block;padding:2px 8px 8px">프로젝트<select class="inp" id="projSel" style="width:100%;margin-top:3px"><option value="">전체</option>${projs.map((p) => `<option value="${esc(p.id)}" ${window.PROJECT === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>` : '';
  const lit = firingKnown() ? FIRING.list : [], litTop = worstOf(lit.map((f) => f.level)); // 지금 켜진 알림 수
  let nav = projPick;
  for (const [k, label] of [['home', '전체 현황'], ['boards', '내 대시보드'], ['explore', '지표 탐색'], ['report', '보고서'], ['events', '알림 기록']]) {
    if (canOpen(k)) nav += sideRow(k, k, label, cur.kind === k, k === 'events' && lit.length ? `<span class="tag cnt lv-${litTop}" title="지금 켜져 있는 알림 ${lit.length}건 · 가장 높은 등급은 ${(LV[litTop] || LV.warning)[1]}">${lit.length}건</span>` : '');
  }
  nav += '<div class="sep"></div>' + groupPick;
  // 대상이 많을 때만 찾는 칸이 나온다. 이름 · 별칭 · 묶음 · 운영체제로 찾는다
  $('sideFind').hidden = items.length < 9 && !sideQ;
  const q = sideQ.trim().toLowerCase();
  const hs = new Map(items.map((t) => [t, health(t)]));
  const isBad = (t) => !CALM.has(hs.get(t).level);
  const troubles = items.filter(isBad).length;
  if (!TREE_ID) document.title = (troubles ? `(${troubles}) ` : '') + 'Watching · 실시간 모니터링'; // 다른 탭을 보고 있어도 문제가 몇 개인지 보인다
  let html = '', shownN = 0;
  for (const kind of KIND_ORDER) {
    const all = items.filter((t) => t.kind === kind).sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    if (!all.length && (q || (kind !== 'server' && kind !== 'app'))) continue; // 없는 종류는 자리를 차지하지 않는다
    const list = q ? all.filter((t) => findText(t).includes(q)) : all;
    if (q && !list.length) continue;
    shownN += list.length;
    const folded = !q && all.length > 0 && FOLD.has(kind), badN = all.filter(isBad).length;
    const canDrag = !q && !!ME && ME.role === 'admin';
    html += all.length
      ? `<div class="kindRow" data-drop="${kind}:"><button class="fold" type="button" data-fold="${kind}" aria-expanded="${!folded}" title="${folded ? '펼치기' : '접기'}"><span class="tw" aria-hidden="true">${folded ? '▶' : '▼'}</span>${KIND[kind]} <span class="note">${q ? `${list.length} / ${all.length}` : all.length}</span>${folded && badN ? `<span class="bad c-critical">문제 ${badN}</span>` : ''}</button>${canDrag ? `<button class="grpAdd" type="button" data-addgrp="${kind}" title="묶음 만들기" aria-label="${KIND[kind]} 묶음 만들기">+</button>` : ''}</div>`
      : `<h3>${KIND[kind]}</h3>`;
    if (folded) continue;
    const row = (t) => {
          const h = hs.get(t);
          const cls = h.level === 'off' ? 'critical' : h.level;
          const why = h.level !== 'ok' && h.reasons.length ? `<small class="c-${cls}">${esc(h.reasons[0])}</small>` : '';
          return `<button${canDrag ? ' draggable="true"' : ''} data-go="${kind}/${esc(t.name)}" aria-current="${cur.kind === kind && cur.name === t.name}" title="${LV[h.level][1]}${h.reasons.length ? ' · ' + esc(h.reasons.join(' · ')) : ''}"><i class="hd ${cls}" aria-label="${LV[h.level][1]}">${LV[h.level][0]}</i><span class="nm">${esc(nameOf(t))}${why}</span>${t.os ? `<span class="tag">${esc(t.os)}</span>` : ''}</button>`;
    };
    // 묶음이 있으면 묶음 이름 아래에 모아 보여 준다. 묶음이 없는 대상은 맨 뒤에 그대로 둔다
    const byGroup = (g) => list.filter((t) => (metaOf(t).group || '') === g);
    const used = groupsOf(list), empty = canDrag ? (GRP_EMPTY[kind] || []).filter((g) => !used.includes(g)) : [];
    const inKind = [...used, ...empty].sort((a, b) => a.localeCompare(b));
    html += !list.length && !inKind.length ? '<div class="none">없음</div>' : inKind.map((g) => {
      const members = byGroup(g), key = `${kind}:${g}`, shut = !q && GRP_SHUT.has(key), bad = members.filter(isBad).length;
      return `<div class="grpBox" data-drop="${esc(key)}"><div class="grpRow"><button class="grp" type="button" data-grp="${esc(key)}" aria-expanded="${!shut}"><span class="tw" aria-hidden="true">${shut ? '▶' : '▼'}</span><span class="nm">${esc(g)}</span> <span class="note">${members.length}</span>${shut && bad ? `<span class="bad c-critical">문제 ${bad}</span>` : ''}</button>` +
        (canDrag ? `<button class="grpX" type="button" data-delgrp="${esc(key)}" title="묶음 지우기 (대상은 남습니다)" aria-label="${esc(g)} 묶음 지우기">×</button>` : '') + '</div>' +
        (shut ? '' : `<div class="grpIn">${members.length ? members.map(row).join('') : '<div class="none">여기로 끌어다 놓으세요</div>'}</div>`) + '</div>';
    }).join('') + `<div data-drop="${kind}:">${byGroup('').map(row).join('')}</div>`;
  }
  if (q && !shownN) html += `<div class="none">"${esc(sideQ.trim())}" 와 맞는 대상이 없습니다</div>`;
  html += `<div class="spacer"></div><div class="foot"><div class="sep"></div>${sideRow('add', 'add', '대상 추가', cur.kind === 'add')}${sideRow('admin', adminMenu()[0][0], '관리', inAdmin())}${sideRow('guide', 'guide', '사용자 가이드', cur.kind === 'guide')}</div>`;
  if ($('side').dataset.html === nav + html) return;
  const at = $('side').contains(document.activeElement) ? document.activeElement.dataset.go : null; // 키보드로 고르던 자리는 다시 그려도 그대로 둔다
  $('side').dataset.html = nav + html;
  $('sideNav').innerHTML = nav;
  $('sideList').innerHTML = html;
  if (at) { const el = [...$('side').querySelectorAll('button[data-go]')].find((x) => x.dataset.go === at); if (el) el.focus(); }
}
$('side').addEventListener('mousedown', (e) => {
  const b = e.target.closest('button[data-grp]');
  if (!b) return;
  if (!GRP_SHUT.delete(b.dataset.grp)) GRP_SHUT.add(b.dataset.grp);
  try { localStorage.setItem('watching.grpShut', JSON.stringify([...GRP_SHUT])); } catch { /* 이번만 */ }
  renderSide();
});
// 목록은 주기적으로 다시 그려지므로, 누르는 순간(mousedown)에 바로 반응한다
$('side').addEventListener('mousedown', (e) => {
  const b = e.target.closest('button[data-go]');
  if (!b || (b.draggable && e.isTrusted)) return;
  const [kind, ...rest] = b.dataset.go.split('/');
  go(kind, rest.join('/'));
});
$('side').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-go]');
  if (b && b.draggable) { const [kind, ...rest] = b.dataset.go.split('/'); return go(kind, rest.join('/')); }
  const add = e.target.closest('button[data-addgrp]'), del = e.target.closest('button[data-delgrp]');
  if (add) {
    return addGroup(add.dataset.addgrp);
  } else if (del) {
    const [kind, ...rest] = del.dataset.delgrp.split(':');
    return dropGroup(kind, rest.join(':'));
  } else return;
  saveEmpty(); renderSide();
});
async function addGroup(kind) {
  const g = await askConfirm('만든 뒤에 대상을 끌어다 넣으세요.', { title: `${KIND[kind]} 묶음 만들기`, ok: '만들기', input: { label: '묶음 이름 (30자까지)', max: 30 } });
  if (!g) return;
  if ([...D.targets.values()].some((t) => t.kind === kind && metaOf(t).group === g) || (GRP_EMPTY[kind] || []).includes(g)) return tell(`"${g}" 묶음이 이미 있습니다.`);
  GRP_EMPTY[kind] = [...(GRP_EMPTY[kind] || []), g];
  FOLD.delete(kind); GRP_SHUT.delete(`${kind}:${g}`);
  saveEmpty(); renderSide();
}
// 묶음 지우기: 대상은 지우지 않고 묶음에서만 뺀다
async function dropGroup(kind, group) {
  const members = [...D.targets.values()].filter((t) => t.kind === kind && metaOf(t).group === group);
  if (members.length && !(await askConfirm(`"${group}" 묶음을 지울까요?\n대상 ${members.length}개는 지워지지 않고 묶음에서만 빠집니다.`, { title: '묶음 지우기', ok: '지우기', danger: true }))) return;
  for (const t of members) {
    const key = `${kind}:${t.name}`, r = await postJson('/api/target-meta', { ...META[key], kind, name: t.name, group: '' }).catch(() => ({ ok: false }));
    if (!r.ok) { await tell(r.error || '묶음을 지우지 못했습니다'); return renderSide(); }
    if (r.meta) META[key] = r.meta; else delete META[key];
  }
  GRP_EMPTY[kind] = (GRP_EMPTY[kind] || []).filter((g) => g !== group); saveEmpty();
  renderSide(); renderHead(); renderHome();
}
// 대상을 묶음으로 끌어다 놓기. 종류 제목에 놓으면 묶음에서 뺀다. 같은 종류 안에서만
const dropAt = (e) => { const d = sideDrag && e.target.closest('[data-drop]'); return d && d.dataset.drop.startsWith(`${sideDrag.kind}:`) ? d : null; };
const dropMark = (el) => $('side').querySelectorAll('.dropOn').forEach((x) => { if (x !== el) x.classList.remove('dropOn'); });
$('side').addEventListener('dragstart', (e) => {
  const b = e.target.closest && e.target.closest('button[data-go][draggable="true"]');
  if (!b) return;
  const [kind, ...rest] = b.dataset.go.split('/');
  sideDrag = { kind, name: rest.join('/') };
  e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', sideDrag.name);
});
$('side').addEventListener('dragover', (e) => { const d = dropAt(e); dropMark(d); if (!d) return; e.preventDefault(); d.classList.add('dropOn'); });
$('side').addEventListener('dragend', () => { sideDrag = null; dropMark(null); renderSide(); });
$('side').addEventListener('drop', async (e) => {
  const d = dropAt(e);
  if (!d) return;
  e.preventDefault();
  const { kind, name } = sideDrag, group = d.dataset.drop.slice(kind.length + 1), was = META[`${kind}:${name}`] || {};
  sideDrag = null; dropMark(null);
  if ((was.group || '') === group) return renderSide();
  // 저장은 이름표 · 담당 · 메모까지 통째로 바꾸므로 지금 값을 함께 보낸다
  const r = await postJson('/api/target-meta', { ...was, kind, name, group }).catch(() => ({ ok: false }));
  if (!r.ok) { await tell(r.error || '묶음을 저장하지 못했습니다'); return renderSide(); }
  if (r.meta) META[`${kind}:${name}`] = r.meta; else delete META[`${kind}:${name}`];
  if (group) { GRP_EMPTY[kind] = (GRP_EMPTY[kind] || []).filter((g) => g !== group); saveEmpty(); }
  renderSide(); renderHead(); renderHome();
});
// 목록 · 탭 · 카드는 누르는 순간(mousedown)에 반응하므로, 키보드(Tab → Enter · 스페이스)로도 똑같이 열리게 한다
document.addEventListener('keydown', (e) => {
  if ((e.key !== 'Enter' && e.key !== ' ') || e.repeat || !e.target.matches || !e.target.matches('[data-go], [data-grp], #menu button, #summary button[data-page]')) return;
  e.preventDefault();
  e.target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
});

const NO_RANGE = new Set(['guide', 'agents', 'home', 'wall', 'events', 'add', 'report', 'alerts', 'users', 'api', 'ai', 'system', 'usage', 'audit', 'roadmap', 'none', 'app-rel', 'app-conf', 'db-conf', 'server-proc', 'server-watch', 'server-conns', 'game-dash', 'game-spike', 'game-span', 'game-log', 'mw-rules', 'mw-conf', 'mw-file', 'web-settings', 'job-dash', 'job-conf']);
// 데이터가 끊긴 대상에서 무엇을 확인할지. 쓰는 사람이 "연결 안 됨"을 보고 멈춰 서지 않게 한다
let offKey = '';
function offHelp(t) {
  const off = !!t && ['server', 'app', 'db', 'net'].includes(t.kind) && health(t).level === 'off';
  const s = off && t.kind === 'server' ? (D.servers[t.name] || EMPTY.server).samples.at(-1) : null;
  const win = off && /windows/i.test(t.os || (s && s.os) || '');
  const key = off ? `${t.kind}:${t.name}:${win}` : '';
  $('offHelp').closest('.body').classList.toggle('stale', off && !RANGE);
  if (key === offKey) return; // 펼쳐 놓고 읽는 동안 다시 그리지 않는다
  offKey = key;
  if (!off) { $('offHelp').innerHTML = ''; return; }
  const code = (x) => `<code>${esc(x)}</code>`;
  const svc = { server: 'watching-agent', db: 'watching-db', net: 'watching-snmp' }[t.kind];
  const check = t.kind === 'app'
    ? ['<b>애플리케이션이 켜져 있나요?</b> 꺼져 있다면 켜는 것만으로 다시 연결됩니다.', `<b>실행 명령에 에이전트가 들어 있나요?</b> Java 는 ${code('-javaagent:')}, Node.js 는 ${code('--require')} 가 있어야 합니다. 배포하면서 실행 명령이 바뀌면 자주 빠집니다.`]
    : t.kind === 'server' && win
      ? ['<b>서버가 켜져 있나요?</b>', `<b>에이전트가 실행 중인가요?</b> 그 서버의 PowerShell 에서 ${code('Get-ScheduledTask WatchingAgent')} 로 확인하고, 멈췄으면 ${code('Start-ScheduledTask WatchingAgent')} 로 켭니다.`]
      : [`<b>${t.kind === 'server' ? '서버' : t.kind === 'db' ? 'DB 와 에이전트를 설치한 서버' : '장비와 에이전트를 설치한 서버'}가 켜져 있나요?</b>`, `<b>에이전트가 실행 중인가요?</b> 에이전트를 설치한 서버에서 ${code('systemctl status ' + svc)} 로 확인하고, 멈췄으면 ${code('sudo systemctl restart ' + svc)} 로 켭니다.`];
  $('offHelp').innerHTML = `<b>데이터가 끊겼을 때 확인할 것</b> <span class="note">그 아래 숫자는 끊기기 전 마지막 값입니다</span><ol>${check.map((x) => `<li>${x}</li>`).join('')}<li><b>수집 서버에 닿나요?</b> 그 서버에서 ${code('curl ' + location.origin + '/health')} 를 실행해 응답이 없으면 방화벽이나 주소를 확인합니다.</li></ol><div class="note" style="margin-top:8px">더 이상 쓰지 않는 대상이면 오른쪽 위 "더 보기"에서 지울 수 있습니다.</div>`;
}
const PAGE_TITLE = { guide: '사용자 가이드', agents: '에이전트', api: 'API 연동', boards: '내 대시보드', explore: '지표 탐색', report: '보고서', usage: '사용량', audit: '감사 기록', system: '수집 서버 관리', home: '전체 현황', users: '사용자', roadmap: '개발 항목', alerts: '알림 설정', events: '알림 기록', add: '대상 추가', none: '대상 없음' };
const NEXT = { sessions: '세션 · 락 보기', watch: '감시 목록 보기', err: '에러 원인 보기', tx: '느린 요청 찾기', proc: '어떤 프로그램인지 보기', disk: '디스크 보기', spike: '끊긴 위치 보기', errors: '화면 에러 보기', ajax: '서버 호출 보기', pages: '느린 페이지 보기' };
function renderHead() {
  const t = D.targets.get(`${cur.kind}:${cur.name}`);
  const admin = inAdmin();
  $('title').textContent = admin ? '관리' : PAGE_TITLE[cur.kind] || (t ? nameOf(t) : cur.name);
  $('zoomBack').hidden = !zoomFrom || NO_RANGE.has(pageId());
  $('range').hidden = NO_RANGE.has(pageId()); // 기간이 적용되지 않는 화면에는 기간 버튼을 두지 않는다
  offHelp(t);
  $('guideLink').hidden = ['guide', 'none', 'roadmap'].includes(cur.kind); // 개발용 목록은 가이드에 없다
  $('guideLink').href = '#/guide/' + pageId();
  $('titleKind').textContent = KIND[cur.kind] || '';
  let link = '';
  if (t && t.kind === 'app') link = `<span class="note">실행 서버</span> ${hostCell(t)}`;
  if (t && t.kind === 'server') { const on = appsOn(t); link = `<span class="note">이 서버의 애플리케이션</span> ${on.length ? on.map(goChip).join(' ') : '<span class="note">없음</span>'}`; }
  const mt = t ? metaOf(t) : {};
  if (t) link = [mt.alias ? `<span class="note">원래 이름</span> <span class="mono">${esc(t.name)}</span>` : '', link, mt.group ? `<span class="note">묶음</span> ${esc(mt.group)}` : '', mt.owner ? `<span class="note">담당</span> ${esc(mt.owner)}` : ''].filter(Boolean).join('<span class="note"> · </span>') + (mt.memo ? `<span class="tmemo">${esc(mt.memo)}</span>` : '');
  if (t && ME && ME.role === 'admin' && STORE[t.kind]) link += ' <button class="btn" type="button" data-tmenu aria-haspopup="menu" aria-expanded="false" title="이름 · 묶음 · 메모 바꾸기, 알림 잠시 끄기, 대상 지우기">더 보기 ▾</button>';
  if (t) link += ' <button class="btn aionly" type="button" data-ai="target" title="AI 가 이 대상의 데이터를 조회해 원인을 찾습니다">AI로 원인 분석</button>';
  if ($('titleState').dataset.html !== link) { $('titleState').dataset.html = link; $('titleState').innerHTML = link; }
  const menu = admin ? adminMenu() : MENUS[cur.kind] || [];
  // 가끔 쓰는 탭은 "더 보기"로 묶는다. 그 탭을 보고 있으면 단추에 그 이름이 나온다
  const few = admin ? [] : MORE_TABS[cur.kind] || [], inFew = menu.find(([id]) => few.includes(id) && id === cur.page);
  const tabs = menu.filter(([id]) => !few.includes(id)).map(([id, label]) => `<button data-${admin ? 'go' : 'page'}="${id}" aria-current="${(admin ? cur.kind : cur.page) === id}">${label}</button>`).join('')
    + (few.length ? `<button type="button" data-more aria-haspopup="menu" aria-expanded="false" aria-current="${!!inFew}">${inFew ? inFew[1] : '더 보기'} ▾</button>` : '');
  if ($('menu').dataset.html !== tabs) {
    const focus = $('menu').contains(document.activeElement);
    $('menu').dataset.html = tabs;
    $('menu').innerHTML = tabs;
    if (focus && $('menu').querySelector('[aria-current="true"]')) $('menu').querySelector('[aria-current="true"]').focus();
  }
  $('menu').style.display = menu.length > 1 ? '' : 'none';
  $('menuHint').textContent = (admin ? PAGE_DESC[cur.kind] : (MENU_HINT[cur.kind] || {})[cur.page]) || '';
  // 한 줄 요약: 상태 → 이유 → 지금 수치 → 다음에 볼 곳
  let sum = '';
  if (t) {
    const h = health(t);
    const cls = h.level === 'off' ? 'critical' : h.level;
    const next = ['warning', 'serious', 'critical'].includes(h.level) && NEXT[h.page] && h.page !== cur.page ? `<button class="btn" data-page="${h.page}">${NEXT[h.page]} →</button>` : '';
    sum = `<div class="sum ${cls}"><span class="big c-${cls}">${LV[h.level][0]} ${LV[h.level][1]}</span><span class="txt">${h.reasons.length ? `<b>${esc(h.reasons.join(' · '))}</b><br>` : ''}${esc(describe(t))}</span>${next}</div>`;
  } else if (PAGE_DESC[cur.kind] && !admin) sum = `<div class="sum plain"><span class="txt">${PAGE_DESC[cur.kind]}</span></div>`;
  if ($('summary').dataset.html !== sum) { $('summary').dataset.html = sum; $('summary').innerHTML = sum; }
}
document.addEventListener('click', async (e) => {
  if (!e.target.closest('button[data-deltarget]')) return;
  const kind = cur.kind, name = cur.name, t = D.targets.get(`${kind}:${name}`);
  if (!t) return;
  const live = kind !== 'url' && kind !== 'web' && kind !== 'mw' && kind !== 'job' && alive(t);
  const ok = await askConfirm(
    `"${name}" (${KIND[kind] || kind})을(를) 목록에서 빼고, 지금까지 쌓인 기록을 모두 지웁니다. 지운 기록은 되돌릴 수 없습니다.` +
      (live ? '\n\n이 대상은 지금도 데이터를 보내고 있습니다. 에이전트(또는 스크립트)를 먼저 끄지 않으면 곧 새 대상으로 다시 나타납니다.' : kind === 'web' ? '\n\n사이트에 스크립트가 남아 있으면 다음 방문 때 다시 나타납니다.' : ''),
    { title: '이 대상 지우기', ok: '지우기', danger: true },
  );
  if (!ok) return;
  const res = await postJson(`/api/targets/${kind}/${encodeURIComponent(name)}`, {}, 'DELETE');
  if (!res || res.error) return tell((res && res.error) || '지우지 못했습니다');
});
// 상세 패널 위에서 휠을 굴리면 패널 안만 움직인다. 패널이 끝에 닿았거나 스크롤할 것이 없을 때 뒤 화면이 대신 움직이지 않게 한다.
$('drawer').addEventListener('wheel', (e) => {
  if (e.ctrlKey) return; // 확대 · 축소는 그대로 둔다
  const dy = e.deltaY, dx = e.deltaX;
  for (let n = e.target; n && n !== document.body; n = n.parentElement) {
    if (n.nodeType !== 1) continue;
    const st = getComputedStyle(n);
    if (dy && /auto|scroll/.test(st.overflowY) && n.scrollHeight > n.clientHeight + 1 && (dy < 0 ? n.scrollTop > 0 : n.scrollTop + n.clientHeight < n.scrollHeight - 1)) return;
    if (dx && /auto|scroll/.test(st.overflowX) && n.scrollWidth > n.clientWidth + 1 && (dx < 0 ? n.scrollLeft > 0 : n.scrollLeft + n.clientWidth < n.scrollWidth - 1)) return;
    if (n === $('drawer')) break;
  }
  e.preventDefault();
}, { passive: false });
// 폼에서 Enter 를 눌러도 화면이 새로 열리지 않게 한다 (버튼으로 처리한다)
for (const id of ['mailForm', 'userForm', 'pwForm']) if ($(id)) $(id).addEventListener('submit', (e) => e.preventDefault());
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
    const z = zoomed();
    box.style.left = Math.max(8, Math.min(r.left / z, innerWidth / z - box.offsetWidth - 8)) + 'px';
    box.style.top = Math.min(r.bottom / z + 6, innerHeight / z - box.offsetHeight - 8) + 'px';
  };
  const hide = () => { box.style.display = 'none'; };
  b.addEventListener('mouseenter', show); b.addEventListener('focus', show); b.addEventListener('click', show);
  b.addEventListener('mouseleave', hide); b.addEventListener('blur', hide);
});
$('menu').addEventListener('mousedown', (e) => {
  const more = e.target.closest('[data-more]');
  if (more) {
    e.preventDefault();
    const on = $('moreMenu').hidden;
    $('moreMenu').innerHTML = (MENUS[cur.kind] || []).filter(([id]) => (MORE_TABS[cur.kind] || []).includes(id)).map(([id, label]) => `<button type="button" role="menuitem" data-page="${id}"${id === cur.page ? ' aria-current="true"' : ''}>${label}<small>${MORE_SAY[id] || ''}</small></button>`).join('');
    popMenu($('moreMenu'), more, on);
    if (on) $('moreMenu').querySelector('button').focus();
    return;
  }
  const b = e.target.closest('button');
  if (b && b.dataset.go) go(b.dataset.go, '');
  else if (b) go(cur.kind, cur.name, b.dataset.page);
});

// 대상과 메뉴를 바꾼다. 주소(#/종류/이름/메뉴)에도 남겨 새로 고쳐도 같은 자리가 열리고, 브라우저의 뒤로 가기로 앞 화면에 돌아간다.
let opened = false; // 첫 화면을 연 뒤인가. 첫 화면과 뒤로 가기로 연 화면은 기록을 새로 쌓지 않는다
window.addEventListener('popstate', () => {
  if (/^#\/tree\//.test(location.hash) !== !!TREE_ID) return location.reload(); // 트리 창과 대시보드는 여는 방식이 다르다
  if (!opened) return;
  opened = false;
  try { pickInitial(); } finally { opened = true; }
});
function go(kind, name, page) {
  const menu = MENUS[kind], wasPage = pageId();
  cur = { kind, name: menu ? name || '' : '', page: menu ? (menu.some(([id]) => id === page) ? page : menu[0][0]) : '' };
  const hash = kind === 'report' && window.reportView ? window.reportView.hash() : kind === 'guide' ? window.guideView.hash() : '#/' + [cur.kind, cur.name, cur.page].filter(Boolean).map(encodeURIComponent).join('/') + (RANGE && !NO_RANGE.has(pageId()) ? '?' + (FIXED ? `t=${FIXED.from}-${FIXED.to}` : `last=${RANGE / 60000}m`) : ''); // 주소를 그대로 보내면 받은 사람도 같은 때를 본다
  if (window.quickVisit && menu) window.quickVisit(kind, name);
  if (location.hash !== hash) history[opened ? 'pushState' : 'replaceState'](null, '', hash);
  closeDrawer();
  hideTip();
  const id = pageId();
  document.querySelectorAll('.page').forEach((s) => s.classList.toggle('on', s.dataset.page === id));
  document.querySelector('.body').classList.toggle('fit', id === 'app-tx'); // 목록 화면은 화면 높이에 맞춘다
  document.querySelector('.body').scrollTop = 0;
  fillLive();
  renderSide();
  renderHead();
  loadHistory();
  if (id === 'alerts' && !alertDirty) loadAlertSettings(); // 고치다 만 것이 있으면 다른 화면에 다녀와도 그대로 둔다
  if (id === 'users') loadUsers();
  if (id === 'app-tx') { fillServices(); lastSearch = []; $('txCount').textContent = ''; runSearch(); }
  if (id === 'app-stats' || id === 'app-err') loadStats();
  if (id === 'app-work' && window.workView) window.workView.load();
  if (id === 'app-map' && window.mapView) window.mapView.load();
  if (id === 'app-dash' && window.appRun) window.appRun.load();
  if (id === 'app-dash') { $('aTop').innerHTML = ''; topAt.key = ''; loadDashTop(); }
  if (cur.kind === 'web' && typeof loadWeb === 'function') loadWeb(true);
  if (kind === 'guide') window.guideView.show();
  if (window.renderTwofa) window.renderTwofa();
  if (cur.kind === 'mw' && window.loadMw) window.loadMw(true);
  if (id === 'add' && window.openCatalog) window.openCatalog();
  if (id === 'report' && window.reportView) window.reportView.load();
  renderPage();
  redraw();
  if (wasPage !== id) document.dispatchEvent(new CustomEvent('page', { detail: id })); // 화면에 새로 들어왔을 때 한 번
}

// 기간이 선택되어 있으면 저장소에서 그 기간의 지표를 받아 온다
async function loadHistory() {
  if (!RANGE || !['server', 'app', 'url', 'web'].includes(cur.kind)) return;
  const key = `${cur.kind}:${cur.name}`, same = still();
  const to = FIXED ? FIXED.to : Date.now();
  const res = await fetch(`/api/history?kind=${cur.kind}&name=${encodeURIComponent(cur.name)}&from=${to - RANGE}&to=${to}`).catch(() => null);
  const rows = res && res.ok ? await res.json().catch(() => null) : null;
  if (!rows || !same()) return;
  H = { key, from: to - RANGE, to, rows };
  if (cur.kind === 'server') renderServer(); else if (cur.kind === 'url') renderUrl();
  redraw();
  loadPast();
}
// 기간을 바꾼다: {range: 길이} = 지금부터 거슬러 (0 = 실시간), {from, to} = 정해진 구간. zoom = 그래프를 끌어서 고른 것
function setPeriod(p, zoom) {
  const was = `${RANGE}:${FIXED ? FIXED.from : ''}`;
  FIXED = p.from ? { from: p.from, to: p.to } : null;
  RANGE = p.from ? p.to - p.from : p.range || 0;
  if (was !== `${RANGE}:${FIXED ? FIXED.from : ''}`) { H = { ...H, key: '' }; PAST = { key: '' }; } // 앞 기간의 값이 새 기간의 것처럼 보이지 않게
  if (!zoom) zoomFrom = null;
  $('zoomBack').hidden = !zoomFrom || NO_RANGE.has(pageId());
  const known = !FIXED && document.querySelector(`button[data-range="${RANGE}"]${RANGE ? '' : `[data-live="${LIVE}"]`}`);
  document.querySelectorAll('button[data-range]').forEach((x) => x.setAttribute('aria-pressed', x === known));
  $('rangeCustom').setAttribute('aria-pressed', !known);
  $('rangeCustom').textContent = FIXED ? fmtSpan(FIXED.from, FIXED.to) : known ? '직접 지정' : `최근 ${fmtDur(RANGE / 1000)}`;
  $('rangeNow').textContent = `${known ? (RANGE || LIVE === WINDOW ? '최근 ' : '') + known.textContent : $('rangeCustom').textContent} ▾`;
}
$('zoomBack').addEventListener('click', () => {
  const z = zoomFrom;
  if (!z) return;
  setPeriod(z.fixed || { range: z.range });
  go(cur.kind, cur.name, cur.page);
});
// 그 일이 있던 때의 화면을 연다 (앞 20분 ~ 뒤 20분). 방금 일어난 일이면 실시간으로 연다
function goAt(kind, name, page, t) {
  const now = Date.now();
  if (now - t < 240000) setPeriod({ range: 0 }); else setPeriod({ from: t - 1200000, to: Math.min(now, t + 1200000) });
  go(kind, name, page);
}
// 알림의 내용에 맞는 메뉴 (모르면 한눈에 보기)
const pageOfEvent = (e) => (e.target.kind === 'app' && /에러/.test(e.title) ? 'err' : e.target.kind === 'web' && /에러/.test(e.title) ? 'errors' : e.target.kind === 'web' && /호출/.test(e.title) ? 'ajax' : 'dash');
const evAttr = (e) => (e.target && D.targets.has(`${e.target.kind}:${e.target.name}`) ? ` data-at="${e.t}" data-to="${esc(e.target.kind)}/${pageOfEvent(e)}/${esc(e.target.name)}"` : '');
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-at][data-to]');
  if (!b) return;
  const [kind, page, ...rest] = b.dataset.to.split('/');
  goAt(kind, rest.join('/'), page, Number(b.dataset.at));
});
$('range').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-range]');
  if (!b) return;
  showRangePop(false);
  if (b.dataset.live) { LIVE = Number(b.dataset.live); try { localStorage.setItem('watching.live', String(LIVE)); } catch { /* 이번만 */ } }
  setPeriod({ range: Number(b.dataset.range) });
  go(cur.kind, cur.name, cur.page); // 지금 화면을 새 기간으로 다시 불러온다
});
setInterval(() => { if (!FIXED) loadHistory(); }, 15000); // 정해 둔 과거 구간은 다시 받아 올 필요가 없다

// ---- 기간 직접 지정 ----
const toLocal = (t) => { const d = new Date(t - new Date(t).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 19); };
const dayStart = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
function showRangePop(on) {
  const pop = $('rangePop');
  pop.hidden = !on;
  $('rangeCustom').setAttribute('aria-expanded', on);
  if (!on) return;
  const r = $('rangeCustom').getBoundingClientRect();
  const z = zoomed();
  pop.style.top = r.bottom / z + 8 + 'px';
  pop.style.left = Math.max(8, Math.min(r.left / z, innerWidth / z - 316)) + 'px';
  const now = Date.now();
  $('rFrom').value = toLocal(FIXED ? FIXED.from : now - (RANGE || 3600000));
  $('rTo').value = toLocal(FIXED ? FIXED.to : now);
  $('rFrom').max = $('rTo').max = toLocal(now);
  if (storageInfo && storageInfo.oldest) $('rFrom').min = $('rTo').min = toLocal(storageInfo.oldest);
  $('rangeKeep').textContent = storageInfo
    ? `그래프와 통계는 ${storageInfo.keepDays}일, 요청 한 건 한 건은 ${storageInfo.keepTxHours}시간까지 보관합니다. 서버·애플리케이션 그래프는 그 뒤에도 5분 평균으로 ${storageInfo.keepLongDays}일 동안 볼 수 있습니다.${storageInfo.oldest ? ` 기록은 ${fmtStamp(storageInfo.oldest)}부터 있습니다.` : ''}`
    : '';
  $('rangeMsg').textContent = '';
  $('rFrom').focus();
}
// 좁은 화면: 기간 단추들은 "최근 5분 ▾" 하나로 접혀 있고, 누르면 펼쳐진다
const openRanges = (on) => { $('rangeList').classList.toggle('open', on); $('rangeNow').setAttribute('aria-expanded', on); };
$('rangeNow').addEventListener('click', () => openRanges(!$('rangeList').classList.contains('open')));
document.addEventListener('click', (e) => { if (!e.target.closest('#rangeNow') && $('rangeList').classList.contains('open')) openRanges(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('rangeList').classList.contains('open')) { openRanges(false); $('rangeNow').focus(); } });
$('rangeCustom').addEventListener('click', () => showRangePop($('rangePop').hidden));
$('rangeClose').addEventListener('click', () => showRangePop(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('rangePop').hidden) { showRangePop(false); ($('rangeCustom').offsetWidth ? $('rangeCustom') : $('rangeNow')).focus(); } });
// ---- 대상의 "더 보기" 메뉴 ----
const closeTMenu = () => { if ($('tMenu').hidden) return; $('tMenu').hidden = true; const b = document.querySelector('[data-tmenu]'); if (b) b.setAttribute('aria-expanded', 'false'); };
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-tmenu]');
  if (!b) { if (!e.target.closest('#tMenu') || e.target.closest('#tMenu button')) closeTMenu(); return; }
  if (!$('tMenu').hidden) return closeTMenu();
  $('tMenu').innerHTML = '<button type="button" role="menuitem" data-tmeta>이름표 · 묶음 · 메모</button><button type="button" role="menuitem" data-tmute>이 대상의 알림 잠시 끄기</button><hr><button type="button" role="menuitem" class="danger" data-deltarget>이 대상 지우기</button>';
  $('tMenu').hidden = false;
  b.setAttribute('aria-expanded', 'true');
  const r = b.getBoundingClientRect();
  const z = zoomed();
  $('tMenu').style.top = r.bottom / z + 6 + 'px';
  $('tMenu').style.left = Math.max(8, Math.min(r.right / z - 220, innerWidth / z - 232)) + 'px';
  $('tMenu').querySelector('button').focus();
});
$('tMenu').addEventListener('keydown', (e) => {
  const list = [...$('tMenu').querySelectorAll('button')], i = list.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length].focus(); }
  if (e.key === 'Escape') { e.stopPropagation(); closeTMenu(); const b = document.querySelector('[data-tmenu]'); if (b) b.focus(); }
});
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
  if (storageInfo && to < Date.now() - (storageInfo.keepLongDays || storageInfo.keepDays) * 86400000) return fail(`${storageInfo.keepLongDays || storageInfo.keepDays}일보다 오래된 기록은 지워져서 볼 수 없습니다`);
  setPeriod({ from, to });
  showRangePop(false);
  go(cur.kind, cur.name, cur.page);
});

// 저장소 상태 (전체 현황에 표시)
let storageInfo = null;
const loadStorage = () => fetch('/api/storage').then((r) => (r.ok ? r.json() : null)).then((d) => { storageInfo = d && typeof d.size === 'number' ? d : null; }).catch(() => {}); // 일부 대상만 보는 계정은 볼 수 없다 (그때는 – 로 둔다)
loadStorage();
setInterval(loadStorage, 10000);

// 지금 보이는 화면의 내용을 다시 그린다 (각 함수가 자기 화면일 때만 동작)
function renderPage() {
  renderAppKpis(); renderActive(); renderErrList(); if (window.mapView) window.mapView.render();
  renderServer(); renderProcs(); renderWatch();
  renderGameKpis(); renderGameLists();
  renderEvents(); if (window.renderAdd) window.renderAdd(); renderHome(); if (window.renderWall) window.renderWall(); renderUrl(); if (window.renderJob) window.renderJob();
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
  const [path, query] = location.hash.replace(/^#\//, '').split('?');
  const [kind, name, page] = path.split('/').map((x) => { try { return decodeURIComponent(x); } catch (e) { return ''; } });
  const q = new URLSearchParams(query || ''), t = /^(\d{12,14})-(\d{12,14})$/.exec(q.get('t') || ''), last = Number((/^(\d{1,6})m$/.exec(q.get('last') || '') || [])[1]), at = Number(q.get('at'));
  if (at > 1e12 && MENUS[kind] && D.targets.has(`${kind}:${name}`)) return goAt(kind, name, page, at); // 알림 메일의 단추: 그때의 화면
  if (t && +t[2] > +t[1]) setPeriod({ from: +t[1], to: +t[2] });
  else if (last) setPeriod({ range: last * 60000 });
  else if (MENUS[kind]) setPeriod({ range: 0 });
  if (kind === 'report' && window.reportView) window.reportView.read(q); // 종류 · 기간 · 대상까지 적힌 주소
  if (kind === 'guide') { window.guideView.read(name); return go(kind, ''); } // 어느 절인지까지 적힌 주소
  if (['wall', 'events', 'add', 'roadmap', 'alerts', 'users', 'usage', 'audit', 'system', 'agents', 'boards', 'explore', 'report', 'api', 'ai'].includes(kind)) return go(kind, '');
  if (MENUS[kind] && D.targets.has(`${kind}:${name}`)) return go(kind, name, page);
  go('home', '');
}

// ====================================================================
// 스트림
// ====================================================================
function prune() {
  const cut = Date.now() - KEEP_MS - 5000;
  if (D.events.length > 1000) D.events.splice(0, D.events.length - 1000);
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
  if (typeof name !== 'string' || !name || name in Object.prototype || !STORE[kind]) return;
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
  if (window.renderMute) window.renderMute(); // 관리자에게만 보이는 "알림 잠시 끄기"
  renderSide(); // 누구인지 알았으니, 그 계정이 쓸 수 있는 메뉴로 다시 그린다
  renderHead();
  if (cur.kind === 'mw' && window.loadMw) window.loadMw(true); // 주소로 바로 연 화면은 누구인지 알기 전에 그려졌을 수 있다
}
// ---------- 계정별로 볼 수 있는 대상 고르기 ----------
let USERS = [];
const scopeLabel = (s) => { const i = s.indexOf(':'); const k = s.slice(0, i), n = s.slice(i + 1); if (k === 'project') { const p = (typeof PROJECTS === 'function' ? PROJECTS() : []).find((x) => x.id === n); return `프로젝트 ${p ? p.name : n}`; } return n === '*' ? `${KIND[k] || k} 전체` : n; };
function scopeEditor(u) {
  const have = new Set(u.scope || []);
  const groups = {};
  for (const t of D.targets.values()) (groups[t.kind] = groups[t.kind] || []).push(t.name);
  for (const s of have) { const i = s.indexOf(':'); const k = s.slice(0, i), n = s.slice(i + 1); if (n !== '*' && !(groups[k] || []).includes(n)) (groups[k] = groups[k] || []).push(n); }
  const kinds = Object.keys(KIND).filter((k) => groups[k] && groups[k].length);
  const box = document.createElement('div');
  box.className = 'panel';
  box.id = 'scopeEd';
  box.style.marginTop = '10px';
  const projs = typeof PROJECTS === 'function' ? PROJECTS() : [];
  box.innerHTML = `<h2>${esc(u.name)} 계정이 볼 수 있는 대상 <span class="note">아무것도 고르지 않으면 전체를 봅니다. "전체"를 고르면 나중에 추가되는 대상도 포함됩니다.</span></h2>` +
    (projs.length > 1 ? `<div style="margin:8px 0"><b>프로젝트 단위로</b><div style="display:flex;flex-wrap:wrap;gap:4px 14px;margin:4px 0 0 22px">${projs.map((p) => `<label><input type="checkbox" data-sc="project:${esc(p.id)}" ${have.has('project:' + p.id) ? 'checked' : ''}> ${esc(p.name)} 의 모든 대상</label>`).join('')}</div></div>` : '') +
    (kinds.length ? kinds.map((k) => `<div style="margin:8px 0"><label style="font-weight:600"><input type="checkbox" data-sc="${k}:*" ${have.has(k + ':*') ? 'checked' : ''}> ${esc(KIND[k])} 전체</label><div style="display:flex;flex-wrap:wrap;gap:4px 14px;margin:4px 0 0 22px">${groups[k].sort().map((n) => `<label><input type="checkbox" data-sc="${esc(k + ':' + n)}" ${have.has(k + ':' + n) ? 'checked' : ''}> ${esc(n)}</label>`).join('')}</div></div>`).join('') : '<div class="empty">아직 대상이 없습니다.</div>') +
    '<div style="margin-top:10px;display:flex;gap:8px;align-items:center"><button class="btn primary" type="button" data-scsave>저장</button><button class="btn" type="button" data-sccancel>취소</button><span class="note scSum"></span></div>';
  const sum = () => { const n = box.querySelectorAll('[data-sc]:checked').length; box.querySelector('.scSum').textContent = n ? `고른 ${n}곳만 봅니다. 보고서 · 사용량처럼 전체를 합친 화면은 열리지 않습니다.` : '전체를 봅니다.'; };
  box.addEventListener('change', sum);
  box.addEventListener('click', async (e) => {
    if (e.target.closest('[data-sccancel]')) return box.remove();
    if (!e.target.closest('[data-scsave]')) return;
    const r = await postJson(`/api/users/${encodeURIComponent(u.name)}/scope`, { scope: [...box.querySelectorAll('[data-sc]:checked')].map((x) => x.dataset.sc) });
    say('userMsg', r.ok, r.ok ? `${u.name} 계정이 볼 수 있는 대상을 바꿨습니다. 그 계정이 화면을 새로 고치면 적용됩니다.` : r.error || '바꾸지 못했습니다');
    if (r.ok) { box.remove(); loadUsers(); }
  });
  sum();
  return box;
}
async function loadUsers() {
  $('userAddPanel').hidden = !isAdmin();
  if (!isAdmin()) {
    $('userList').innerHTML = `<div class="note">${ME ? `<b>${esc(ME.name)}</b> · ${ROLE[ME.role]} 계정으로 들어와 있습니다. ` : ''}계정 목록과 추가는 관리자만 할 수 있습니다.</div>`;
    return;
  }
  const list = await fetch('/api/users').then((r) => (r.ok ? r.json() : [])).catch(() => []);
  USERS = list;
  $('userList').innerHTML = `<table><thead><tr><th>이름</th><th style="width:128px">권한</th><th>볼 수 있는 대상</th><th>만든 날</th><th>마지막 접속</th><th>2단계 인증</th><th class="fit"></th></tr></thead><tbody>${list
    .map((u) => `<tr><td><b>${esc(u.name)}</b>${u.name === ME.name ? ' <span class="note">(나)</span>' : ''}</td><td>${u.name === ME.name ? ROLE[u.role] : `<select class="inp" data-role="${esc(u.name)}" aria-label="${esc(u.name)} 계정의 권한">${['viewer', 'admin'].map((k) => `<option value="${k}" ${u.role === k ? 'selected' : ''}>${ROLE[k]}</option>`).join('')}</select>`}</td><td>${u.role === 'admin' ? '<span class="note">전체 (관리자)</span>' : `${u.scope && u.scope.length ? `<b>${u.scope.length}곳만</b> <span class="note" title="${esc(u.scope.join(', '))}">${esc(u.scope.slice(0, 3).map(scopeLabel).join(', '))}${u.scope.length > 3 ? ' …' : ''}</span>` : '전체'} <button class="chip" type="button" data-scope="${esc(u.name)}">바꾸기</button>`}</td><td>${new Date(u.created).toLocaleDateString('ko-KR')}</td><td class="note">${u.online ? '<span class="st ok">● 지금 접속 중</span>' : u.seen ? fmtStamp(u.seen) : '접속한 적 없음'}</td><td>${u.twofa ? '<span class="st ok">✓ 켜짐</span>' : '<span class="note">꺼짐</span>'}${u.twofa && u.name !== ME.name ? ` <button class="chip" type="button" data-help="2fa-off" data-u="${esc(u.name)}">끄기</button>` : ''}</td><td class="fit">${u.name === ME.name ? '' : `<button class="btn" type="button" data-help="reset" data-u="${esc(u.name)}">비밀번호 재설정</button> <button class="btn" type="button" data-deluser="${esc(u.name)}">삭제</button>`}</td></tr>`)
    .join('')}</tbody></table>`;
}
// ---- 단추 아래에 펼쳐지는 작은 메뉴 (계정 · 탭의 "더 보기") ----
function popMenu(box, btn, on) {
  box.hidden = !on;
  btn.setAttribute('aria-expanded', on);
  if (!on) return;
  const r = btn.getBoundingClientRect(), z = zoomed();
  box.style.top = r.bottom / z + 6 + 'px';
  box.style.left = Math.max(8, Math.min(r.left / z, innerWidth / z - box.offsetWidth - 8)) + 'px';
}
const POPS = [['meMenu', () => $('meName')], ['moreMenu', () => document.querySelector('[data-more]')]];
const shutPops = (back) => { for (const [id, btn] of POPS) if (!$(id).hidden) { const b = btn(); $(id).hidden = true; if (b) { b.setAttribute('aria-expanded', 'false'); if (back) b.focus(); } } };
$('meName').addEventListener('click', () => { const on = $('meMenu').hidden; $('meMute').hidden = $('muteBtn').hidden; popMenu($('meMenu'), $('meName'), on); if (on) $('meMenu').querySelector('button').focus(); });
$('meMenu').addEventListener('click', (e) => { if (e.target.closest('button')) shutPops(); });
$('meGo').addEventListener('click', () => go('users', ''));
$('meMute').addEventListener('click', () => $('muteBtn').click());
$('moreMenu').addEventListener('click', (e) => { const b = e.target.closest('button[data-page]'); if (b) { shutPops(); go(cur.kind, cur.name, b.dataset.page); } });
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#meMenu, #meName, #moreMenu, [data-more]')) shutPops(); });
addEventListener('resize', () => shutPops());
document.addEventListener('keydown', (e) => {
  const box = POPS.map(([id]) => $(id)).find((x) => !x.hidden);
  if (!box) return;
  if (e.key === 'Escape') { e.stopPropagation(); return shutPops(true); }
  if (e.key === 'Tab') return shutPops();
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  const list = [...box.querySelectorAll('button')].filter((b) => b.offsetWidth), i = list.indexOf(document.activeElement);
  if (list.length) list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length].focus();
}, true);
$('logout').addEventListener('click', async () => { await postJson('/api/auth/logout', {}); toLogin(); });
$('userAdd').addEventListener('click', async () => {
  const r = await postJson('/api/users', { name: $('uNewName').value.trim(), password: $('uNewPw').value, role: $('uNewRole').value });
  say('userMsg', r.ok, r.ok ? `${r.user.name} 계정을 만들었습니다` : r.error || '만들지 못했습니다');
  if (r.ok) { $('uNewName').value = ''; $('uNewPw').value = ''; loadUsers(); }
});
$('userList').addEventListener('change', async (e) => {
  const s = e.target.closest('[data-role]');
  if (!s) return;
  const up = s.value === 'admin';
  if (!(await askConfirm(up ? `${s.dataset.role} 계정을 관리자로 바꿀까요?\n모든 대상을 보고, 설정을 바꾸고, 계정을 지울 수 있게 됩니다.` : `${s.dataset.role} 계정을 보기 전용으로 바꿀까요?\n설정을 더는 바꿀 수 없게 됩니다.`, { title: '권한 바꾸기', ok: '바꾸기' }))) return loadUsers();
  const r = await postJson(`/api/users/${encodeURIComponent(s.dataset.role)}/role`, { role: s.value });
  say('userMsg', r.ok, r.ok ? `${s.dataset.role} 계정의 권한을 바꿨습니다` : r.error || '바꾸지 못했습니다');
  loadUsers();
});
$('userList').addEventListener('click', async (e) => {
  const sb = e.target.closest('[data-scope]');
  if (sb) { const old = $('scopeEd'); if (old) old.remove(); const u = USERS.find((x) => x.name === sb.dataset.scope); if (u) $('userListPanel').after(scopeEditor(u)); return; }
  const hb = e.target.closest('[data-help]');
  if (hb) {
    const n = hb.dataset.u, reset = hb.dataset.help === 'reset';
    if (!(await askConfirm(reset ? `${n} 계정의 비밀번호를 재설정할까요?\n지금 비밀번호는 바로 못 쓰게 되고, 로그인도 끊깁니다.` : `${n} 계정의 2단계 인증을 끌까요?\n휴대폰을 잃은 사람이 맞는지 먼저 확인하세요. 비밀번호만으로 들어올 수 있게 됩니다.`, { title: reset ? '비밀번호 재설정' : '2단계 인증 끄기', ok: reset ? '재설정' : '끄기', danger: true }))) return;
    const r = await postJson(`/api/users/${encodeURIComponent(n)}/${hb.dataset.help}`, {});
    say('userMsg', r.ok, r.ok ? (reset ? `${n} 계정의 임시 비밀번호:` : `${n} 계정의 2단계 인증을 껐습니다`) : r.error || '바꾸지 못했습니다');
    if (r.ok && reset) $('userMsg').insertAdjacentHTML('beforeend', ` <b class="mono" style="user-select:all">${esc(r.password)}</b> <span class="note">지금만 보입니다. 본인에게 전하세요. 24시간 안에 로그인하면 새 비밀번호를 정하게 됩니다.</span>`);
    return loadUsers();
  }
  const b = e.target.closest('[data-deluser]');
  if (!b || !(await askConfirm(`${b.dataset.deluser} 계정을 삭제할까요?\n이 계정의 로그인은 바로 끊깁니다.`, { title: '계정 삭제', ok: '삭제', danger: true }))) return;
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

// 대상이 많으면 처음에는 지금 보는 대상의 기록만 모두 온다. 다른 대상을 열면 그때 마저 받는다
let FULL = { server: true, app: true, had: new Set() };
const openKey = () => { const m = /^#\/(server|app)\/([^/?]+)/.exec(location.hash); try { return m ? `${m[1]}:${decodeURIComponent(m[2])}` : ''; } catch { return ''; } };
async function fillLive() {
  const kind = cur.kind, name = cur.name, key = `${kind}:${name}`, full = FULL;
  if (!['server', 'app'].includes(kind) || full[kind] || full.had.has(key) || !D.targets.has(key)) return;
  full.had.add(key);
  const res = await fetch(`/api/${kind}/${encodeURIComponent(name)}/live`).catch(() => null), d = res && res.ok ? await res.json().catch(() => null) : null;
  if (full !== FULL) return; // 그새 다시 연결됐다: 새로 받은 것을 쓴다
  if (!d) return void full.had.delete(key);
  const b = bucket(kind, name);
  if (kind === 'server') { const last = d.samples.length ? d.samples.at(-1).t : 0; b.samples = [...d.samples, ...b.samples.filter((s) => s.t > last)]; }
  else { const ids = new Set(d.tx.map((p) => p[0])); b.tx = [...d.tx, ...b.tx.filter((p) => !ids.has(p[0]))].sort((x, y) => x[1] - y[1]); }
  redraw();
}

function connect() {
  const es = new EventSource('/stream?open=' + encodeURIComponent(openKey()));
  const on = (name, fn) => es.addEventListener(name, (e) => fn(JSON.parse(e.data)));
  const setConn = (ok) => {
    $('connDot').className = `dot ${ok ? 'on' : 'off'}`;
    $('connText').textContent = $('connDot').title = ok ? '수집 서버 연결됨' : '연결 끊김 · 재시도 중';
    $('connText').className = ok ? 'ok' : ''; // 좁은 창에서는 연결됐을 때만 글자를 줄인다
  };
  es.onopen = () => setConn(true);
  es.onerror = () => {
    setConn(false);
    // 서버가 오류로 답하면(다시 켜는 중의 503 등) 브라우저는 다시 잇기를 그만둔다. 그때는 직접 새로 잇는다
    if (es.readyState !== EventSource.CLOSED) return;
    es.close();
    setTimeout(() => { loadMe(); connect(); }, 3000);
  };
  on('init', (d) => {
    syncClock(d.now);
    FULL = { server: true, app: true, ...d.full, had: new Set([d.open]) }; // 아직 다시 켜지 않은 이전 수집 서버는 늘 모두 보낸다
    D.targets = new Map(d.targets.map((t) => [`${t.kind}:${t.name}`, t]));
    D.servers = bare(d.servers); D.apps = bare(d.apps); D.games = bare(d.games); D.urls = bare(d.urls); D.webs = bare(d.webs); D.dbs = bare(d.dbs); D.nets = bare(d.nets); D.mws = bare(d.mws); D.jobs = bare(d.jobs); D.events = d.events; D.mute = d.mute || null; META = bare(d.meta); if (window.renderMute) window.renderMute();
    // 수집 서버와 다시 이어진 것이면 보던 화면을 그대로 두고 값만 새로 그린다 (채우던 칸 · 열어 둔 요청 상세가 사라지지 않게)
    const stay = opened && cur.kind !== 'none' && (!MENUS[cur.kind] || D.targets.has(`${cur.kind}:${cur.name}`));
    if (!stay) { opened = false; pickInitial(); opened = true; }
    else { fillLive(); renderSide(); renderHead(); if (!showing('add')) { loadHistory(); renderPage(); redraw(); } }
  });
  on('target', (t) => seen(t.kind, t.name, t));
  on('server', (m) => { if (cur.kind === 'server' && cur.name === m.agent) setTimeout(renderHead, 0); if (!m.info) m.info = (bucket('server', m.agent).samples.at(-1) || {}).info; seen('server', m.agent, { os: m.os, host: m.info && m.info.host }); bucket('server', m.agent).samples.push(m); if (isCur('server', m.agent)) renderServer(); });
  on('procs', (p) => { seen('server', p.agent); bucket('server', p.agent).procs = p; if (isCur('server', p.agent)) { renderProcs(); renderWatch(); } });
  on('tx', (d) => { seen('app', d.agent); bucket('app', d.agent).tx.push(...d.points); if (isCur('app', d.agent)) renderErrList(); });
  on('active', (d) => { seen('app', d.agent); bucket('app', d.agent).active = d; if (isCur('app', d.agent)) { renderActive(); window.activeView.draw(); } });
  on('stat', (d) => { bucket('app', d.agent).stats.push(d); if (isCur('app', d.agent)) renderAppKpis(); });
  on('topology', (d) => { Object.assign(bucket('app', d.agent), { topology: d.edges, home: d.home }); if (window.mapView) window.mapView.soon(); });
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
  on('meta', (m) => { const k = `${m.kind}:${m.name}`; if (m.meta) META[k] = m.meta; else delete META[k]; renderSide(); renderHead(); renderHome(); });
  on('mute', (m) => { D.mute = m; if (window.renderMute) window.renderMute(); });
  on('url', (c) => { seen('url', c.agent); const u = bucket('url', c.agent); u.url = c.url; u.interval = c.interval; u.slowMs = c.slowMs || 0; u.expect = c.expect || ''; u.off = false; if (c.certUntil) u.certUntil = c.certUntil; u.checks.push(c); if (isCur('url', c.agent)) renderUrl(); });
  on('url-conf', (c) => { Object.assign(bucket('url', c.agent), { url: c.url, interval: c.interval, slowMs: c.slowMs, expect: c.expect, off: c.off }); renderSide(); if (isCur('url', c.agent)) { renderUrl(); renderHead(); } });
  on('web', (d) => { seen('web', d.agent); bucket('web', d.agent).stats.push(d); });
  on('net', (d) => { seen('net', d.agent, { host: d.host }); const b = bucket('net', d.agent); b.last = d; b.samples.push(d); if (b.samples.length > 120) b.samples.shift(); });
  on('mw', (d) => {
    if (d.ok) seen('mw', d.agent);
    const b = bucket('mw', d.agent);
    b.last = d; b.firing = d.firing;
    const v = d.ok && b.line ? d.values[b.line.value] : null;
    if (v != null) { b.spark.push(v); while (b.spark.length > Math.max(5, Math.ceil(300 / (b.interval || 10)))) b.spark.shift(); }
    if (isCur('mw', d.agent) && window.liveMw) window.liveMw(d);
  });
  on('job', (j) => { seen('job', j.agent); Object.assign(bucket('job', j.agent), j); if (isCur('job', j.agent) && window.liveJob) window.liveJob(); });
  on('mw-conf', (d) => { const b = bucket('mw', d.agent); if (b.url && b.url !== d.url) b.spark = []; Object.assign(b, d); });
  on('db', (d) => { seen('db', d.agent, { engine: d.engine }); const b = bucket('db', d.agent); b.last = d; b.samples.push(d); if (b.samples.length > 120) b.samples.shift();  if (isCur('db', d.agent) && window.liveDb) window.liveDb(); });
  on('target-gone', (t) => { D.targets.delete(`${t.kind}:${t.name}`); delete META[`${t.kind}:${t.name}`]; delete D[STORE[t.kind]][t.name]; if (isCur(t.kind, t.name)) go('home', ''); else renderSide(); });
  on('event', (e) => { D.events.push(e); clearTimeout(firingSoon); firingSoon = setTimeout(loadFiring, 150); renderEvents(); if (window.watchingNotify) window.watchingNotify(e); });
}

setInterval(() => {
  $('clock').textContent = fmtTime(Date.now());
  renderGameKpis();
  redraw();
}, 500);
// 상태 점과 "응답 없음" 표시는 2초마다 갱신
setInterval(() => { renderSide(); renderHead(); renderHome(); }, 2000);
if (!TREE_ID) { loadFiring(); setInterval(loadFiring, 5000); }
setInterval(loadDashTop, 5000);
setInterval(prune, 5000); // 애플리케이션이 하나도 없어도 오래된 값은 치운다
window.addEventListener('resize', redraw);

renderSide();
renderHead();
// 트리 창은 실시간 연결을 맺지 않는다: 한 브라우저가 같은 서버에 열 수 있는 연결은 몇 개뿐이라, 여러 창을 띄우면 대시보드가 멈춘다
// 첫 데이터가 뒤따르는 스크립트(각 메뉴의 화면)보다 먼저 오면 아직 없는 함수를 부르게 되므로, 모두 읽은 뒤에 연결한다
if (!TREE_ID) document.addEventListener('DOMContentLoaded', connect);
else window.addEventListener('load', () => { $('drawerTitle').textContent = '요청 상세'; $('drawer').classList.add('open'); loadTx(decodeURIComponent(TREE_ID)); });
