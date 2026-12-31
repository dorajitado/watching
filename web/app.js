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
// 구간을 짧게: 오늘이면 시각만, 하루 안이면 날짜는 한 번만
const fmtSpan = (a, b) => { const d = (t) => `${new Date(t).getMonth() + 1}/${new Date(t).getDate()} `, h = (t) => fmtTime(t).slice(0, 5), one = d(a) === d(b); return `${one && new Date().toDateString() === new Date(a).toDateString() ? '' : d(a)}${h(a)} ~ ${one ? '' : d(b)}${h(b)}`; };
const fmtStamp = (t) => { const d = new Date(t); return RANGE >= 86400000 || FIXED ? `${d.getMonth() + 1}/${d.getDate()} ${fmtTime(t).slice(0, 5)}` : fmtTime(t); };

const KIND = { net: '네트워크 장비', server: '서버', app: '애플리케이션', db: '데이터베이스', mw: '미들웨어', web: '브라우저', game: '게임', url: 'URL', job: '정기 작업' };
const KIND_ORDER = ['server', 'net', 'app', 'db', 'mw', 'web', 'url', 'job', 'game']; // 화면에 늘어놓는 순서
// 대상 종류별 전용 메뉴
const MENUS = {
  app: [['dash', '한눈에 보기'], ['tx', '요청 찾기'], ['stats', '통계'], ['err', '에러'], ['map', '호출 관계도'], ['logs', '로그'], ['runtime', '런타임 · 진단'], ['prof', '프로파일'], ['rel', '배포 비교'], ['control', '몰림 막기']],
  server: [['dash', '한눈에 보기'], ['proc', '프로세스'], ['watch', '감시'], ['disk', '디스크 · 네트워크'], ['conns', '연결'], ['logs', '로그']],
  game: [['dash', '한눈에 보기'], ['spike', '끊김 분석'], ['span', '구간 기록'], ['log', '에러 로그']],
  url: [['dash', '한눈에 보기']],
  job: [['dash', '한눈에 보기'], ['conf', '설정 · 주소']],
  db: [['dash', '한눈에 보기'], ['sessions', '세션 · 락'], ['slow', '느린 쿼리']],
  net: [['dash', '한눈에 보기']],
  mw: [['dash', '한눈에 보기'], ['rules', '알림 기준'], ['conf', '연결 설정'], ['file', '템플릿']],
  web: [['dash', '한눈에 보기'], ['visits', '방문'], ['paths', '이동 경로'], ['pages', '페이지'], ['ajax', '서버 호출'], ['errors', '화면 에러'], ['releases', '배포 버전'], ['settings', '설정']],
};
// 메뉴마다 "여기서 무엇을 보는가" 한 줄
const MENU_HINT = {
  app: {
    dash: '지금 상태 → 추이 → 원인 순서로 읽습니다. 위쪽 숫자가 정상이면 아래는 보지 않아도 됩니다.',
    tx: '요청 찾기 (트랜잭션 검색) — 느리거나 실패한 요청을 조건으로 찾아, 한 건씩 어느 단계에서 시간이 걸렸는지 봅니다.',
    stats: '통계 — 기능 · SQL · 외부 호출 · 부른 쪽 · 접속 IP 별로 얼마나 자주, 얼마나 오래 걸렸는지 순위로 봅니다. 맨 윗줄이 가장 먼저 볼 곳입니다.',
    control: '몰림 막기 (동시 처리 제한) — 사람이 한꺼번에 몰려도 서비스가 멈추지 않게, 정한 수까지만 처리하고 나머지는 안내 화면으로 보냅니다.',
    err: '에러 — 어떤 종류의 에러가 몇 번 났는지, 그리고 실패한 요청 목록입니다.',
    map: '호출 관계도 (서버맵) — 이 애플리케이션이 호출하는 DB와 외부 서비스, 그 사이의 속도입니다.',
    logs: '로그 — 애플리케이션이 찍은 줄을 찾아봅니다. 요청을 처리하다 찍은 줄은 그 요청으로 바로 넘어갈 수 있습니다.',
    runtime: '런타임 · 진단 — 애플리케이션 프로세스 자체의 건강 상태입니다. 메모리, GC, 이벤트 루프(또는 스레드), DB 커넥션 풀을 보고, 느릴 때 안을 떠 봅니다.',
  },
  server: {
    dash: '지금 상태 → 추이 → 자세한 정보 순서로 읽습니다. 위쪽 숫자가 정상이면 아래는 보지 않아도 됩니다.',
    proc: '프로세스 — 이 서버에서 CPU와 메모리를 많이 쓰는 프로그램 순위입니다.',
    watch: '감시 — 꼭 떠 있어야 하는 프로그램과 포트를 올려 두면, 꺼지거나 닫혔을 때 알려 줍니다.',
    disk: '디스크 · 네트워크 — 저장 공간이 얼마나 남았는지, 데이터가 얼마나 오가는지입니다.',
    conns: '연결 — 이 서버가 지금 누구와 연결을 맺고 있는지입니다. 이 서버가 부르는 곳(DB · 다른 서버)과 이 서버를 부르는 쪽을 나눠 봅니다.',
    logs: '로그 — 이 서버의 로그 파일에 새로 붙는 줄을 찾아봅니다. 정해 둔 말이 나오면 알려 줍니다.',
  },
  game: {
    dash: '화면이 얼마나 부드럽게 그려지는지(FPS)와 메모리 사용량입니다.',
    spike: '끊김 분석 — 화면이 끊긴 순간이 맵의 어느 위치였는지 봅니다.',
    span: '구간 기록 — 씬 로딩과 전투 한 판이 얼마나 걸렸는지입니다.',
    log: '에러 로그 — 게임에서 난 예외와 주요 사건입니다.',
  },
  net: { dash: '장비가 응답하는지 → 통신량 추이 → 포트별 상태 순서로 읽습니다. 켜져 있던 포트가 내려가면 맨 위에 나옵니다.' },
  mw: {
    dash: '수집 서버가 이 프로그램의 상태 페이지를 주기적으로 읽어 보여 줍니다. 위쪽 숫자가 정상이면 아래는 보지 않아도 됩니다.',
    rules: '알림 기준 — 어느 수치를 넘으면 알릴지 정합니다. 처음 값은 템플릿이 정해 둔 것입니다.',
    conf: '연결 설정 — 읽을 주소와 읽는 간격을 바꿉니다.',
    file: '템플릿 — 이 화면을 만든 파일입니다. 새 프로그램은 이런 파일을 하나 더 넣으면 목록에 나타납니다.',
  },
  job: {
    dash: '정해진 때에 돌아야 하는 작업이 제때 끝났는지 봅니다. 돌지 않거나 실패하면 알려 줍니다.',
    conf: '설정 · 주소 — 작업 끝에 붙일 명령과, 언제 돌아야 하는지를 정합니다.',
  },
  url: { dash: '수집 서버가 이 주소를 주기적으로 열어 보고, 응답했는지와 걸린 시간을 기록합니다.' },
  db: {
    dash: '지금 상태 → 추이 → 복제 → 테이블 · 인덱스 순서로 읽습니다. 접속 수가 한도에 가깝거나 락 대기가 있으면 위쪽에 먼저 나옵니다.',
    sessions: '세션 · 락 — 지금 DB 에 붙어 있는 접속과, 누가 누구를 막고 있는지입니다. 막고 있는 쿼리를 여기서 취소할 수 있습니다. 아래에는 실행 중인 세션이 무엇을 기다렸는지가 나옵니다.',
    slow: '느린 쿼리 — 오래 걸린 문장을 같은 것끼리 묶어 시간을 많이 쓴 순서로 보여 줍니다. 실행 계획으로 왜 느린지 확인합니다. 아래에는 DB 가 직접 센 문장 통계(1초보다 짧은 쿼리 포함)가 나옵니다.',
  },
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
const LV = { ok: ['✓', '정상'], warning: ['!', '주의'], serious: ['!', '경고'], critical: ['✕', '심각'], off: ['✕', '연결 안 됨'], idle: ['–', '대기'] };
const kpiTiles = (tiles) =>
  tiles
    // "29.2 Mbps" · "4ms" 처럼 단위가 붙어 온 값은 숫자만 크게, 단위는 작게 (타일마다 크기가 달라 보이지 않게)
    .map(([t, v, u, s, lv]) => { const m = /^(-?[\d.,]+) ?([A-Za-z%]+)$/.exec(v); return m ? [t, m[1], m[2] + (u || ''), s, lv] : [t, v, u, s, lv]; })
    .map(([t, v, u, s, lv]) => `<div class="panel kpi${lv && lv !== 'ok' ? ' lv-' + lv : ''}"><h2>${esc(t)}${lv ? `<span class="st ${lv}">${LV[lv][0]} ${LV[lv][1]}</span>` : ''}</h2><div class="v${String(v).length > 8 ? ' long' : ''}">${esc(v)}<small>${esc(u)}</small></div><div class="s" title="${esc(s)}">${esc(s)}</div></div>`)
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
  g.font = '11px system-ui, "Segoe UI", sans-serif';
  return { g, w: r.width / z, h: r.height / z };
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
  let geo = null; // 지금 그려진 그래프의 시간 범위 (끌어서 확대할 때 쓴다)
  function draw() {
    const { g, w, h } = fit(cv);
    if (!w) return; // 보이지 않는 화면
    // own: 그래프가 자기 데이터와 기간을 직접 들고 있는 경우 (런타임 화면)
    const own = opt.own ? opt.own() : null;
    const hist = own ? own.past : RANGE && HIST[id] && H.key === `${cur.kind}:${cur.name}`;
    const win = own ? own.to - own.from : hist ? H.to - Math.min(H.from, H.rows.length ? H.rows[0].t : H.from) : WINDOW; // 첫 칸이 기간보다 조금 먼저 시작하면 거기에 맞춘다
    const now = own ? own.to : hist ? H.to : Date.now();
    const box = { L: 40, T: 8, R: 10, B: 20, w, h };
    const data = own ? getData().filter((d) => d.v != null) : hist ? H.rows.map((r) => ({ t: r.t, v: HIST[id](r) })).filter((d) => d.v != null) : getData().filter((d) => d.t >= now - WINDOW);
    const yMax = opt.max || niceCeil(Math.max(opt.min || 1, ...data.map((d) => d.v)));
    const X = (t) => box.L + ((t - (now - win)) / win) * (w - box.L - box.R);
    const Y = (v) => box.T + (1 - Math.min(v, yMax) / yMax) * (h - box.T - box.B);
    drawFrame(g, box, now, yMax, opt.fmt, win);
    geo = { from: now - win, to: now, L: box.L, R: box.R, w };
    const lim = opt.limit ? opt.limit() : 0;
    if (lim > 0 && lim <= yMax) {
      g.save();
      g.setLineDash([4, 4]); g.strokeStyle = C.warn; g.lineWidth = 1;
      g.beginPath(); g.moveTo(box.L, Math.round(Y(lim)) + 0.5); g.lineTo(w - box.R, Math.round(Y(lim)) + 0.5); g.stroke();
      g.setLineDash([]); g.fillStyle = C.ink2; g.font = '11px system-ui'; g.textAlign = 'right'; g.textBaseline = 'bottom';
      g.fillText('알림 기준', w - box.R - 2, Y(lim) - 2);
      g.restore();
    }
    // 배포 시점: 그래프에 세로 점선과 버전 이름을 그린다 (그 뒤로 달라졌는지 바로 보인다)
    for (const m of opt.marks ? opt.marks() : []) {
      if (m.t <= now - win || m.t > now) continue;
      const mx = Math.round(X(m.t)) + 0.5;
      g.save();
      g.setLineDash([3, 3]); g.strokeStyle = C.ink2; g.lineWidth = 1;
      g.beginPath(); g.moveTo(mx, box.T); g.lineTo(mx, h - box.B); g.stroke();
      g.setLineDash([]); g.fillStyle = C.ink2; g.font = '11px system-ui'; g.textBaseline = 'top'; g.textAlign = mx > w - 90 ? 'right' : 'left';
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
    if (!data.length) return;
    g.strokeStyle = C.blue;
    g.lineWidth = 2;
    g.lineJoin = 'round';
    g.beginPath();
    // 기록이 끊긴 구간은 잇지 않는다 (없는 값을 있는 것처럼 보이게 하지 않는다)
    const gap = Math.max(win / 40, ((data.at(-1).t - data[0].t) / Math.max(1, data.length - 1)) * 5);
    data.forEach((d, i) => (i && d.t - data[i - 1].t <= gap ? g.lineTo(X(d.t), Y(d.v)) : g.moveTo(X(d.t), Y(d.v))));
    g.stroke();
    if (hoverX != null) {
      let best = data[0];
      for (const d of data) if (Math.abs(X(d.t) - hoverX) < Math.abs(X(best.t) - hoverX)) best = d;
      const x = X(best.t);
      g.strokeStyle = C.axis; g.lineWidth = 1;
      g.beginPath(); g.moveTo(x + 0.5, box.T); g.lineTo(x + 0.5, h - box.B); g.stroke();
      g.fillStyle = C.blue; g.strokeStyle = C.surface; g.lineWidth = 2;
      g.beginPath(); g.arc(x, Y(best.v), 4, 0, 7); g.fill(); g.stroke();
      showTip(hoverEvt, `<span class="k">${hist ? fmtStamp(best.t) : fmtTime(best.t)}</span><br><b>${esc(opt.tip(best.v))}</b>${near ? `<br><span class="st ${esc(near.level)}">${LEVEL[near.level][0]} ${fmtTime(near.t)} 알림</span> ${esc(near.title)}` : ''}`);
    }
  }
  cv.addEventListener('mousemove', (e) => { hoverX = mouseAt(e).x; hoverEvt = e; draw(); });
  cv.addEventListener('mouseleave', () => { hoverX = null; hideTip(); draw(); });
  if (HIST[id] || opt.own) dragZoom(cv, () => geo);
  charts.push(draw);
}
// 그래프를 옆으로 끌면 그 구간만 크게 본다. 고른 구간은 화면 전체의 "기간"이 되어 다른 그래프와 표도 같은 때를 보여 준다.
function dragZoom(cv, geoOf) {
  cv.classList.add('zoomable');
  cv.title = '옆으로 끌면 그 구간만 크게 봅니다';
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
      if (cancel || !sel) return;
      const T = (x) => g.from + ((x - x0) / (x1 - x0)) * (g.to - g.from);
      zoomTo(T(Math.min(from, to)), T(Math.max(from, to)));
    };
    const up = () => stop(false);
    const esc1 = (k2) => { if (k2.key === 'Escape') { k2.stopPropagation(); stop(true); } };
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', up); document.addEventListener('keydown', esc1, true);
  });
}
let zoomFrom = null; // 확대하기 전의 기간
function zoomTo(from, to) {
  if (to - from < 60000) { const c = (from + to) / 2; from = c - 30000; to = c + 30000; } // 1분보다 짧게는 기록이 성겨서 볼 것이 없다
  to = Math.min(to, Date.now());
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
lineChart('cTps', () => A().stats.map((s) => ({ t: s.t, v: s.tps })), { min: 10, fmt: n0, tip: (v) => `${+v.toFixed(1)}건/초`, marks: relMarks });
lineChart('cResp', () => A().stats.filter((s) => s.tps).map((s) => ({ t: s.t, v: s.avg })), { min: 100, fmt: n0, tip: (v) => fmtMs(v), limit: () => rule('app', 'slow'), marks: relMarks });
lineChart('cCpu', () => SV().samples.map((s) => ({ t: s.t, v: s.cpu })), { max: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, limit: () => rule('server', 'cpu') });
// GPU가 여러 장이면 가장 높은 값을 대표로 쓴다
const gpuUtil = (s) => (s && s.gpu && s.gpu.length ? Math.max(...s.gpu.map((g) => g.util || 0)) : null);
const gpuMemPct = (s) => (s && s.gpu && s.gpu.some((g) => g.memTotal) ? Math.max(...s.gpu.map((g) => (g.memTotal ? (g.memUsed / g.memTotal) * 100 : 0))) : null);
const gpuMemOf = (g) => (g.memTotal ? (g.memUsed / g.memTotal) * 100 : 0);
const gpuTop = (s, f) => s.gpu.reduce((a, g) => (f(g) > f(a) ? g : a), s.gpu[0]);
const gpuTemp = (s) => (s && s.gpu && s.gpu.some((g) => g.temp != null) ? Math.max(...s.gpu.map((g) => g.temp || 0)) : null);
lineChart('cGpu', () => SV().samples.filter((s) => gpuUtil(s) != null).map((s) => ({ t: s.t, v: gpuUtil(s) })), { max: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, limit: () => (ruleOn('server', 'gpu') ? rule('server', 'gpu') : undefined) });
lineChart('cGpuMem', () => SV().samples.filter((s) => gpuMemPct(s) != null).map((s) => ({ t: s.t, v: gpuMemPct(s) })), { max: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, limit: () => rule('server', 'gpuMem') });
lineChart('cMem', () => SV().samples.map((s) => ({ t: s.t, v: (s.memUsed / s.memTotal) * 100 })), { max: 100, fmt: n0, tip: (v) => `${v.toFixed(1)}%`, limit: () => rule('server', 'mem') });
lineChart('cRx', () => SV().samples.map((s) => ({ t: s.t, v: s.netRx / 1024 })), { min: 10, fmt: n0, tip: (v) => `${v.toFixed(1)} KB/s` });
lineChart('cIo', () => SV().samples.filter((s) => s.io).map((s) => ({ t: s.t, v: (s.io.read + s.io.write) / 1048576 })), { min: 1, fmt: (v) => v.toFixed(v < 10 ? 1 : 0), tip: (v) => `${v.toFixed(2)} MB/s` });
lineChart('cIoUtil', () => SV().samples.filter((s) => s.io).map((s) => ({ t: s.t, v: s.io.util })), { min: 100, fmt: n0, tip: (v) => `${v.toFixed(0)}% 바쁨` });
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

// 에러율로 판단해도 될 만큼 모였는가. 알림과 같은 기준이다 (collector/ingest.js): 요청이 적으면 5건 이상 · 실패 3건 이상
const enoughErrs = (m) => m.count1 >= 20 || (m.count1 >= 5 && m.errs >= 3);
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
const agg = (rows, f) => { const v = rows.map(f).filter((x) => x != null && isFinite(x)); return v.length ? { avg: v.reduce((a, b) => a + b, 0) / v.length, max: Math.max(...v), min: Math.min(...v) } : null; };
const periodText = () => (FIXED ? fmtSpan(FIXED.from, FIXED.to) : `최근 ${RANGE >= 86400000 ? RANGE / 86400000 + '일' : RANGE / 3600000 + '시간'}`);
async function loadPast() {
  if (!RANGE || cur.kind !== 'app') return;
  const key = `app:${cur.name}`, same = still();
  const to = FIXED ? FIXED.to : Date.now();
  const res = await fetch(`/api/app/${encodeURIComponent(cur.name)}/range?from=${to - RANGE}&to=${to}&apdex=${APDEX_T}`).catch(() => null);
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
const spanTiles = (rows, list) => {
  const t = list.map(([title, f, unit, fmt, side = 'max', lv]) => {
    const a = agg(rows, f);
    return a && [`${title} (평균)`, fmt(a.avg), unit, `${side === 'min' ? '가장 낮았을 때' : '가장 높았을 때'} ${fmt(a[side])}${unit}`, lv ? lv(a) : undefined];
  }).filter(Boolean);
  return t.length ? kpiTiles([...t, ['보는 기간', periodText(), '', '지금 값이 아니라 고른 기간의 값입니다']]) : noRecord();
};
function pastTiles(kind) {
  if (!RANGE || cur.kind !== kind) return '';
  const rows = histRows(kind);
  if (!rows) return loadingTile(); // 다 불러오기 전에 지금 값을 보여 주면 고른 기간의 값으로 읽힌다
  const p = periodText();
  if (!rows.some((r) => Object.keys(r).some((k) => k !== 't' && r[k] != null))) return noRecord();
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
  if (RANGE && !P) { $('aKpis').innerHTML = loadingTile(); $('aSlow').innerHTML = ''; return; }
  if (P) {
    const s = P.sum, p = periodText();
    const tps = s.secs ? s.reqs / s.secs : 0, errRate = s.reqs ? (s.errs / s.reqs) * 100 : 0;
    $('aKpis').innerHTML = !s.reqs ? noRecord() : kpiTiles([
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
    // 최근 5초에 요청이 없었으면 최근 1분 평균을, 그것도 없으면 – 를 보인다 (0ms 로 보이면 아주 빠른 줄 안다)
    ((v, span) => ['평균 응답시간', !v ? '–' : v >= 1000 ? (v / 1000).toFixed(2) : v.toFixed(0), !v ? '' : v >= 1000 ? 's' : 'ms', v || m.count1 ? `${span} · ${ruleText('app', 'slow', 'ms')}` : '최근 1분 동안 요청 없음', over(v, rule('app', 'slow'))])(m.tps ? m.avg : m.avg1, m.tps ? '최근 5초' : '최근 1분'),
    ['에러율', m.count1 ? m.errRate.toFixed(1) : '–', m.count1 ? '%' : '', m.count1 ? `최근 1분 ${m.count1}건 중 ${m.errs}건 실패 · ${ruleText('app', 'errRate', '%')}` : '최근 1분 동안 요청 없음', enoughErrs(m) ? over(m.errRate, rule('app', 'errRate'), 'critical') : 'ok'],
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
    g.fillStyle = C.band;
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
      : `<span><i class="sw" style="background:var(--blue)"></i>정상</span><span><b style="color:var(--crit)">✕</b>에러</span><span>점 하나 = 트랜잭션 1건</span>`;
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
  scatter.drag = { x0: mouseAt(e).x, y0: mouseAt(e).y, x1: mouseAt(e).x, y1: mouseAt(e).y };
  hideTip();
});
scatter.cv.addEventListener('mousemove', (e) => {
  if (scatter.drag) {
    scatter.drag.x1 = mouseAt(e).x;
    scatter.drag.y1 = mouseAt(e).y;
    return drawScatter();
  }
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
window.addEventListener('mouseup', (e) => {
  const d = scatter.drag;
  if (!d) return;
  scatter.drag = null;
  // 이동 이벤트 없이 놓는 경우에도 놓은 위치를 끝점으로 쓴다
  const r = scatter.cv.getBoundingClientRect();
  d.x1 = (e.clientX - r.left) / zoomed();
  d.y1 = (e.clientY - r.top) / zoomed();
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
    `<table class="txlist"><thead><tr><th class="fit">결과</th><th class="fit">시각</th><th>기능 (주소)</th><th class="num">걸린 시간</th><th style="width:36%">어디서 시간을 썼나</th></tr></thead><tbody>` +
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
    `<div class="listbar"><span class="note">정렬</span>${Object.entries(SORTS).map(([k, [label]]) => `<button class="chip" type="button" data-sort="${k}" aria-pressed="${st.sort === k}">${label}</button>`).join('')}${partLegend.replace(' style="margin:0 0 6px"', '')}` +
    `<span class="pager"><span class="pg">${from + 1}–${from + slice.length}번째 / 조건에 맞는 ${total.toLocaleString()}건</span><button class="chip" type="button" data-pg="-1" ${st.page ? '' : 'disabled'}>‹ 이전</button><span class="pg">${st.page + 1} / ${pages.toLocaleString()}쪽</span><button class="chip" type="button" data-pg="1" ${st.page < pages - 1 ? '' : 'disabled'}>다음 ›</button></span></div>` +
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
// 주소가 #/tree/요청ID 이면 이 창은 그 요청의 호출 트리만 보여 준다
const TREE_ID = (/^#\/tree\/([^/]+)/.exec(location.hash) || [])[1] || '';
if (TREE_ID) document.body.classList.add('treewin');
function openDrawer(points, title) {
  const rows = [...points].sort((a, b) => b[2] - a[2]).slice(0, 300);
  $('drawerTitle').textContent = title;
  $('drawerSub').textContent = points.length > 300 ? '느린 순 상위 300건' : points.length > 1 ? '느린 순' : '';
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
$('drawerClose').addEventListener('click', () => (TREE_ID ? closeTree() : closeDrawer()));
// 호출 트리만 새 창에서 크게 본다. 창마다 다른 요청을 띄워 두고 견줄 수 있다
window.openTree = (id) => { const w = window.open('/#/tree/' + encodeURIComponent(id), '_blank', 'popup,width=1280,height=900'); if (!w) location.hash = '#/tree/' + encodeURIComponent(id); };
// 새 창이면 창을 닫고, 새 창을 막아 같은 자리에서 연 것이면 그 애플리케이션 화면으로 돌아간다
let treeApp = '';
const closeTree = () => { if (window.opener) window.close(); else location.hash = treeApp ? '#/app/' + encodeURIComponent(treeApp) + '/tx' : '#/home'; };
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
document.addEventListener('keydown', (e) => e.key === 'Escape' && !TREE_ID && closeDrawer());
// 검색 결과·에러 목록의 행을 누르면 그 한 건을 상세 패널로 연다
for (const id of ['txResult', 'errList', 'aSlow']) {
  $(id).addEventListener('mousedown', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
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
  const box = $('txDetail');
  const res = await fetch(`/api/tx/${encodeURIComponent(id)}`);
  if (selectedTx !== id) return;
  if (!res.ok) { box.innerHTML = '<div class="empty">보관 기간(6시간)이 지나 상세를 볼 수 없습니다</div>'; return; }
  const x = await res.json();
  if (TREE_ID) { history.replaceState(null, '', '#/tree/' + encodeURIComponent(id)); document.title = `${x.service} · 호출 트리`; $('drawerSub').textContent = treeApp = x.agent || ''; }
  const total = Math.max(x.elapsed, 1);
  // 결론: 얼마나 걸렸고, 그 시간을 어디서 썼는가
  const sqlT = x.sqlTime || 0, apiT = x.apiTime || 0;
  const parts = [[PART[0][0], sqlT, C.blue], [PART[1][0], apiT, C.orange], [PART[2][0], Math.max(0, x.elapsed - sqlT - apiT), GRAY]];
  const pct = (v) => Math.round((v / total) * 100);
  const big = [...parts].sort((a, b) => b[1] - a[1])[0];
  const v = window.flowView.verdict(x);
  const cut = (t) => (t.length > 60 ? t.slice(0, 60) + '…' : t);
  let why = `시간의 <b>${pct(big[1])}%</b>를 <b>${big[0]}</b>에 썼습니다.`;
  if (x.error) why = `<span class="st critical">✕ 실패했습니다</span> — ${esc(x.error)}${v.failed ? `<br>실패한 곳: <span class="mono">${esc(cut(v.failed.s.name))}</span>${v.failed.s.src ? ` <span class="note mono">${esc(v.failed.s.src)}</span>` : ''}` : ''}<br>` + why;
  why += v.html;
  box.innerHTML =
    `<div class="txhead"><div><b class="mono">${esc(x.service)}</b></div>` +
    `<div style="margin:4px 0 8px"><span class="big">${fmtMs(x.elapsed)}</span> <span class="note">걸렸습니다 · ${fmtTime(x.start)} 시작</span> ${x.error ? '' : '<span class="st ok">✓ 성공</span>'}</div>` +
    `<div id="txWhy">${why}</div>` +
    `<div class="stack big" style="margin-top:10px">${parts.filter((p) => p[1] > 0).map(([n, v, c]) => `<i style="flex:${v};background:${c}" title="${n} ${fmtMs(v)}"></i>`).join('')}</div>` +
    `<div class="parts">${parts.map(([n, v, c]) => `<i class="sw" style="background:${c}"></i><span>${n}${n === PART[0][0] ? ` <span class="note">${x.sqlCount || 0}번 실행</span>` : ''}</span><span class="n">${fmtMs(v)}</span><span class="n note">${pct(v)}%</span>`).join('')}</div>` +
    `<div class="note" style="margin-top:8px">요청 ID ${esc(x.id)}${x.ip ? ` · 접속 IP <span class="mono">${esc(x.ip)}</span>` : ''}</div></div>` +
    '<div id="traceBox"></div><div id="txFlow"></div><div id="txLogs"></div>' +
    (x.sampledOut ? '<div class="empty">이 트랜잭션의 구간 상세는 보관되지 않았습니다.<br>10분이 지나면 에러 · 느린 요청(300ms 이상) · 그 밖의 10건 중 1건만 상세를 남깁니다.</div>' : '') +
    (x.error ? `<div class="errbox"><span class="st critical">✕ 에러</span> ${esc(x.error)}</div>` : '');
  const flow = x.steps.length || x.trace ? window.flowView.render(x, $('txFlow')) : null;
  if (x.trace) loadTrace(x, box, flow);
  if (window.loadTxLogs) window.loadTxLogs(x, box);
}

// 여러 서비스를 거친 요청: 같은 추적 번호의 요청들을 한 시간 축 위에 나란히 보여 준다
async function loadTrace(x, box, flow) {
  const res = await fetch('/api/trace/' + x.trace).catch(() => null);
  if (!res || !res.ok || selectedTx !== x.id) return;
  const rows = (await res.json()).rows;
  if (rows.length < 2) return;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const kids = new Map();
  const roots = [];
  for (const r of rows) {
    const p = r.parent ? byId.get(r.parent.slice(0, 12)) : null;
    if (p) (kids.get(p.id) || kids.set(p.id, []).get(p.id)).push(r);
    else roots.push(r);
  }
  const order = [];
  const walk = (r, d) => { order.push([r, d]); (kids.get(r.id) || []).forEach((k) => walk(k, d + 1)); };
  roots.forEach((r) => walk(r, 0));
  const t0 = Math.min(...rows.map((r) => r.start));
  const span = Math.max(1, Math.max(...rows.map((r) => r.end)) - t0);
  const apps = [...new Set(rows.map((r) => r.app))];
  const color = (a) => C.series[apps.indexOf(a) % 5];
  // 자기 시간 = 걸린 시간 - 불러낸 서비스들이 쓴 시간. 어느 서비스가 실제로 느렸는지 가린다.
  const own = (r) => Math.max(0, r.elapsed - (kids.get(r.id) || []).reduce((a, k) => a + k.elapsed, 0));
  const worst = [...rows].sort((a, b) => own(b) - own(a))[0];
  const failed = rows.filter((r) => r.error);
  const firstFail = failed.length ? [...failed].sort((a, b) => (kids.get(a.id) ? 1 : 0) - (kids.get(b.id) ? 1 : 0))[0] : null;
  const el = box.querySelector('#traceBox');
  if (!el) return;
  el.innerHTML =
    '<div class="txhead" style="margin-top:10px">' +
    `<h2 style="font-size:12px;color:var(--ink-2);margin:0 0 4px">여러 서비스를 거친 흐름 <span class="note">이 요청은 서비스 ${apps.length}곳 · 요청 ${rows.length}건으로 이어져 있습니다 · 줄을 누르면 그 서비스에서 본 상세로 바뀝니다</span></h2>` +
    `<div style="margin:2px 0 8px">${firstFail ? `<span class="st critical">✕</span> 실패가 시작된 곳은 <b>${esc(firstFail.app)}</b> 입니다. ` : ''}시간을 가장 많이 쓴 곳은 <b>${esc(worst.app)}</b> (자기 시간 ${fmtMs(own(worst))}) 입니다.</div>` +
    order.map(([r, d]) =>
      `<div class="wf tracerow" data-tx="${esc(r.id)}" style="cursor:pointer;${r.id === x.id ? 'background:var(--surface-2);border-radius:4px' : ''}" title="${esc(r.app)} · ${esc(r.service)}${r.error ? ' · ' + esc(r.error) : ''}">` +
      `<div class="nm" style="padding-left:${d * 14}px"><span class="badge" style="background:${color(r.app)}">${esc(r.app)}</span><span class="mono">${esc(r.service)}</span>${r.id === x.id ? ' <span class="note">← 지금 보는 요청</span>' : ''}</div>` +
      `<div class="tr"><i style="left:${((r.start - t0) / span) * 100}%;width:${(r.elapsed / span) * 100}%;background:${r.error ? C.crit : color(r.app)}"></i></div>` +
      `<div class="ms">${fmtMs(r.elapsed)}</div></div>`).join('') +
    '</div>';
  el.querySelectorAll('.tracerow').forEach((row) => row.addEventListener('click', () => loadTx(row.dataset.tx)));
  // 외부 호출 줄 아래에 받은 쪽 서비스의 흐름을 이어 붙이고, 결론도 서비스 전체를 본 것으로 바꾼다
  if (flow) flow.join(rows).then((r) => { const h = r.joined && selectedTx === x.id && window.flowView.overallHtml(x, r), w = box.querySelector('#txWhy'); if (h && w) w.innerHTML = h; });
  const up = x.parent && byId.get(x.parent.slice(0, 12));
  if (up) el.insertAdjacentHTML('afterbegin', `<div style="margin-top:8px"><button class="chip" id="traceUp">← 이 요청을 부른 쪽(${esc(up.app)} · ${esc(up.service)}) 보기</button></div>`);
  if (up) $('traceUp').addEventListener('click', () => loadTx(up.id));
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
  st.asked = q.toString();
  const same = still(() => [cur.page, st.asked]);
  const res = await fetch(`/api/app/${encodeURIComponent(name)}/tx?${q}&${st.range}`).catch(() => null);
  if (!same()) return;
  if (!res || !res.ok) { $('txResult').innerHTML = '<div class="empty">조회할 수 없습니다</div>'; return; }
  const d = await res.json();
  if (!same()) return;
  lastSearch = d.rows;
  const cond = [$('fService').value ? `기능 ${$('fService').value}` : '', Number($('fMin').value) > 0 ? `${fmtMs(Number($('fMin').value))} 이상 걸린 요청` : '', $('fErr').checked ? '실패한 요청만' : ''].filter(Boolean).join(' · ') || '모든 요청';
  $('txCount').textContent = '';
  $('txVerdict').innerHTML = d.total
    ? `<span class="note">${esc(cond)} →</span> <b>${d.total.toLocaleString()}건</b>을 찾았습니다. 가장 오래 걸린 요청은 <b>${fmtMs(d.max)}</b>${d.fails ? `이고, 그중 <b>${d.fails.toLocaleString()}건</b>이 실패했습니다` : '이고, 실패한 요청은 없습니다'}. <span class="note">줄을 누르면 호출 트리(API → 함수 → SQL)가 열립니다.</span>`
    : `<span class="note">${esc(cond)} → 찾은 요청이 없습니다</span>`;
  Object.assign(st, { rows: d.rows, total: d.total, max: d.max, remote: () => runSearch(false), emptyText: '조건에 맞는 요청이 없습니다. 조건을 낮추거나 위쪽 "기간"을 넓혀 보세요.' });
  drawList('txResult', false);
}
$('txForm').addEventListener('submit', (e) => { e.preventDefault(); setQuick(''); runSearch(); });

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
  const es = d.errors.reduce((a, e) => a + e.count, 0);
  $('errVerdict').innerHTML = d.errors.length
    ? `선택한 기간에 요청 ${d.total}건 중 <b>${es}건</b>이 실패했고, 에러 종류는 <b>${d.errors.length}가지</b>입니다. 가장 많은 것은 <b>${esc(d.errors[0].message)}</b> (${d.errors[0].count}건)입니다.`
    : `<span class="st ok">✓</span> 선택한 기간에 실패한 요청이 없습니다 (요청 ${d.total}건).`;
  const rk = (no, title, bar, sub, big, unit, body, mono = true) =>
    `<details class="rk"><summary><span class="no">${no}</span><div><div class="t${mono ? ' mono' : ''}">${title}</div>${bar}<div class="s">${sub}</div></div><div class="v"><b>${big}</b><span>${unit}</span></div><span class="arrow">›</span></summary><div class="body">${body}</div></details>`;
  const fact = (k, v) => `<div><span>${k}</span><b>${v}</b></div>`;
  const eTop = Math.max(1, ...d.errors.map((e) => e.count));
  $('errTypes').innerHTML = d.errors.length
    ? d.errors.map((e, i) => {
        const bar = `<div class="trk"><div class="stack" style="width:${Math.max(1, (e.count / eTop) * 100)}%"><i style="flex:1;background:var(--crit)"></i></div></div>`;
        const sub = `${e.at ? `난 곳 <span class="mono">${esc(e.at)}</span> · ` : ''}마지막 발생 ${fmtTime(e.last)} · ${e.services > 1 ? `기능 ${e.services}곳에서 발생` : `난 기능 <span class="mono">${esc(e.service)}</span>`}${e.variants > 1 ? ` · 값만 다른 메시지 ${e.variants}가지를 하나로 묶음` : ''}`;
        const body = `<div class="facts">${fact('발생', e.count + '건') + fact('처음', fmtStamp(e.first)) + fact('마지막', fmtStamp(e.last)) + fact('난 곳', e.at ? esc(e.at) : '스택 없음')}</div><div class="note">가장 최근 메시지${e.variants > 1 ? ' (숫자·이름 같은 값만 다른 것은 같은 에러로 묶었습니다)' : ''}</div><pre class="sqlfull" style="margin:0">${esc(e.message)}</pre><div><button class="btn" type="button" data-errkey="${esc(e.key)}" data-errtitle="${esc(e.title)}">이 에러가 난 요청 보기 →</button></div>`;
        return rk(i + 1, esc(e.title), bar, sub, e.count + '건', `실패의 ${Math.round((e.count / Math.max(1, es)) * 100)}%`, body, false);
      }).join('')
    : '<div class="empty">선택한 기간에 에러가 없습니다</div>';
}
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
  if (!edges.length) { svg.innerHTML = `<text x="320" y="125" text-anchor="middle" class="el">${RANGE || FIXED ? '고른 기간에 다른 서비스나 DB 를 부른 요청이 없습니다' : '최근 60초 동안 다른 서비스나 DB 를 부른 요청이 없습니다'}</text>${RANGE || FIXED ? '' : '<text x="320" y="147" text-anchor="middle" class="el">지난 관계는 위쪽 "기간"에서 1시간을 누르면 보입니다</text>'}`; return; }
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
    out += `<rect x="${p.x - NW / 2}" y="${p.y - NH / 2}" width="${NW}" height="${NH}" rx="8" fill="${C.surface2}" stroke="${C.axis}"/>`;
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
  if (showing('server-dash')) renderServerExtra(sv);
  if (showing('server-disk')) {
    $('meters').innerHTML = sv && sv.disks.length
      ? sv.disks.map((d) => `<div class="meter"><span>${esc(d.name)}</span><div class="track"><div class="fill" style="width:${Math.min(100, (d.used / d.total) * 100)}%"></div></div><span class="t">${fmtBytes(d.used)} / ${fmtBytes(d.total)} (${((d.used / d.total) * 100).toFixed(0)}%)</span></div>`).join('')
      : '<div class="empty">디스크 정보 없음</div>';
    // 파일 개수 한도(inode): 80% 를 넘은 것만 따로 알린다
    const ino = sv ? sv.disks.filter((d) => d.inodes) : [];
    if (ino.length) $('meters').innerHTML += '<div style="margin-top:10px">' + ino.map((d) => { const pct = (d.inodesUsed / d.inodes) * 100; return `<div class="meter"><span>${esc(d.name)} <span class="note">파일 개수</span></span><div class="track"><div class="fill" style="width:${Math.min(100, pct)}%;${pct >= 80 ? 'background:' + C.warn : ''}"></div></div><span class="t">${d.inodesUsed.toLocaleString()} / ${d.inodes.toLocaleString()} (${pct.toFixed(0)}%)${pct >= 80 ? ' <span class="st warning">! 거의 참</span>' : ''}</span></div>`; }).join('') + '</div>';
    const hasIo = !!(sv && sv.io);
    $('ioRow').style.display = hasIo ? '' : 'none';
    $('ioNote').innerHTML = hasIo ? `지금 읽기 ${(sv.io.read / 1048576).toFixed(2)} MB/s · 쓰기 ${(sv.io.write / 1048576).toFixed(2)} MB/s · 1초에 ${sv.io.iops.toFixed(0)}번 읽고 씀 · 가장 바쁜 디스크 ${sv.io.util.toFixed(0)}%${sv.io.await != null ? ` · 한 번 읽고 쓰는 데 ${sv.io.await < 10 ? sv.io.await.toFixed(1) : sv.io.await.toFixed(0)}ms${sv.io.await >= 50 ? ' <span class="st warning">▲ 느림</span>' : ''}` : ''}` +
      (Array.isArray(sv.io.devs) && sv.io.devs.length > 1 ? '<div style="overflow-x:auto"><table class="rules" style="margin-top:8px"><thead><tr><th>디스크</th><th class="r">읽기</th><th class="r">쓰기</th><th class="r">1초에 읽고 쓴 횟수</th><th class="r">바쁜 정도</th>' + (sv.io.await != null ? '<th class="r">한 번에 걸린 시간</th>' : '') + '</tr></thead><tbody>' + sv.io.devs.map((d) => `<tr><td class="mono">${esc(d.name)}</td><td class="r">${(Number(d.read) / 1048576).toFixed(2)} MB/s</td><td class="r">${(Number(d.write) / 1048576).toFixed(2)} MB/s</td><td class="r">${Number(d.iops).toFixed(0)}</td><td class="r">${Number(d.util).toFixed(0)}%</td>${sv.io.await != null ? `<td class="r">${Number(d.await || 0).toFixed(1)}ms</td>` : ''}</tr>`).join('') + '</tbody></table></div>' : '') : '';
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
          .map(({ w, hit }) => `<tr><td class="fit">${hit === null ? '<span class="st off">… 확인 중</span>' : hit ? '<span class="st ok">✓ 정상</span>' : '<span class="st critical">✕ 꺼짐</span>'}</td><td class="fit">${w.kind === 'port' ? '포트' : '프로그램'}</td><td class="mono">${esc(w.value)}</td><td class="full">${hit === null ? '<span class="note">에이전트의 다음 보고를 기다리는 중</span>' : w.kind === 'port' ? (hit ? '열려 있음 (접속을 받는 중)' : '<b>닫혀 있음</b> — 이 포트로 받는 프로그램이 없습니다') : hit ? count(w) : '<b>실행 중인 프로그램이 없습니다</b>'}</td><td class="fit end"><button class="chip" type="button" data-unwatch="${esc(w.id)}">감시 해제</button></td></tr>`)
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
const LEVEL = { ok: ['✓', '해소'], warning: ['▲', '주의'], serious: ['▲', '경고'], critical: ['✕', '심각'] };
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
    if (!c) return { level: 'idle', reasons: ['첫 확인을 기다리는 중'], page: 'dash' };
    const u = D.urls[t.name] || {};
    // 응답은 왔는데 내용이 다르거나 느린 경우를 "응답하지 않음"과 구분해 말한다
    const all = (D.urls[t.name] || EMPTY.url).checks, need = rule('url', 'fail');
    let fails = 0;
    while (fails < all.length && !all[all.length - 1 - fails].ok) fails++;
    if (!c.ok) add(fails >= Math.min(need, all.length) ? 'critical' : 'warning', c.status && c.status < 400 ? `응답은 오지만 ${c.error}` : `응답하지 않음 (${c.error || '실패'})`);
    else if (c.slow) add('warning', `응답이 느림 (${c.ms}ms, 기준 ${u.slowMs || 0}ms)`);
    if (u.certUntil && u.certUntil - Date.now() < 14 * 86400000) add(u.certUntil - Date.now() < 3 * 86400000 ? 'critical' : 'warning', u.certUntil < Date.now() ? '인증서가 만료됨' : `인증서가 ${Math.floor((u.certUntil - Date.now()) / 86400000)}일 뒤 만료`);
    return out;
  }
  if (t.kind === 'web') {
    const s = (D.webs[t.name] || EMPTY.web).stats.at(-1);
    if (!s || (!s.pv && !s.ajax && !s.err)) return { level: 'idle', reasons: [s && s.users ? '최근 1분 동안 움직임 없음' : '지금 방문자 없음'], page: 'dash' };
    const fr = s.ajax ? (s.ajaxFail / s.ajax) * 100 : 0;
    const last = (k, on) => lasting(`web:${t.name}:${k}`, on, ruleFor('web', k));
    if (last('jsErr', s.err >= rule('web', 'jsErr'))) add('warning', `화면 에러 ${s.err}건 (최근 1분, 기준 ${rule('web', 'jsErr')}건)`, 'errors');
    if (last('ajaxFail', s.ajax >= 10 && fr >= rule('web', 'ajaxFail'))) add('warning', `서버 호출 ${s.ajax}건 중 ${s.ajaxFail}건 실패 (기준 ${rule('web', 'ajaxFail')}%)`, 'ajax');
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
    if (s.dropped && s.dropped.length) add('critical', `켜져 있던 포트가 내려갔습니다 (${s.dropped.slice(0, 3).join(', ')})`);
    return out;
  }
  if (t.kind === 'db' && alive(t)) {
    const s = (D.dbs[t.name] || EMPTY.db).last;
    if (!s) return out;
    if (s.down) { add('critical', 'DB 에 접속하지 못합니다'); return out; }
    const pct = s.m.maxConn ? (s.m.conn / s.m.maxConn) * 100 : 0;
    if (pct >= 90) add('critical', `접속 수가 한도에 가깝습니다 (${s.m.conn} / ${s.m.maxConn})`, 'sessions');
    if (s.waiting) add('warning', `${s.waiting}개 세션이 락을 기다리는 중`, 'sessions');
    if (s.longest >= 30000) add('warning', `${fmtMs(s.longest)} 째 도는 쿼리가 있습니다`, 'sessions');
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
    // 지속 시간이 있는 항목은, 그 시간 동안의 측정값이 모두 기준을 넘었을 때만 문제로 본다 (측정은 2초마다)
    const all = (D.servers[t.name] || EMPTY.server).samples;
    const heldFor = (k, fn) => {
      if (!ruleOn('server', k)) return false;
      const n = Math.max(1, Math.min(all.length, Math.ceil(ruleFor('server', k) / 2))); // 화면이 가진 것보다 긴 지속 시간은 가진 만큼으로 본다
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
    const last = (k, on) => lasting(`app:${t.name}:${k}`, on, ruleFor('app', k));
    if (last('errRate', enoughErrs(m) && m.errRate >= rule('app', 'errRate'))) add('critical', `요청 ${m.count1}건 중 ${m.errs}건 실패 (에러율 ${m.errRate.toFixed(0)}%, 기준 ${rule('app', 'errRate')}%)`, 'err');
    if (last('slow', m.avg >= rule('app', 'slow'))) add('warning', `응답이 느림 (평균 ${fmtMs(m.avg)}, 기준 ${fmtMs(rule('app', 'slow'))})`, 'tx');
    if (last('active', m.active >= rule('app', 'active'))) add('warning', `처리가 밀림 (처리 중 ${m.active}건, 기준 ${rule('app', 'active')}건)`);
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
    return s.ok ? `${b.kpis.map((k) => `${k.title} ${mwText(k, s.values)}`).join(' · ')}` : `마지막으로 읽은 때 ${s.okAt ? fmtTime(s.okAt) : '없음'} · ${b.url}`;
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
    const rate = s.engine === 'mysql' ? `1초에 쿼리 ${(s.m.qps || 0).toFixed(1)}건` : `1초에 트랜잭션 ${(s.m.tps || 0).toFixed(1)}건`;
    return `접속 ${s.m.conn}개(한도 ${s.m.maxConn}), ${rate}을 처리하고 있습니다. 지금 실행 중인 쿼리는 ${s.active}개, 락을 기다리는 세션은 ${s.waiting}개입니다.`;
  }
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
    // 요청이 뜸하면 '1초에 0.0건 · 평균 0ms' 가 되므로, 그때는 최근 1분을 기준으로 말한다
    const fail = m.errs ? `그중 ${m.errs}건이 실패했습니다.` : '실패한 요청은 없습니다.';
    if (m.tps < 0.1 || !m.avg) return `최근 1분 동안 ${m.count1}건을 처리했고, 평균 ${fmtMs(m.avg1)} 만에 응답했습니다. ${fail}`;
    return `1초에 ${m.tps.toFixed(1)}건을 처리하고, 평균 ${fmtMs(m.avg)} 만에 응답합니다. 최근 1분 동안 ${m.count1}건을 처리했고, ${fail}`;
  }
  const g = D.games[t.name] || EMPTY.game;
  const s = g.series.at(-1);
  return s ? `FPS ${s.fps.toFixed(0)} · 현재 씬 ${s.scene} · 최근 1분 끊김 ${g.spikes.filter((p) => p.t >= Date.now() - 60000).length}회` : '';
}
// 미들웨어의 값 하나를 글자로: 단위 · "A / B" · 낱말(정상·주의·위험) · 걸린 시간
const mwNum = (v) => (v == null ? '–' : Math.abs(v) >= 100 || Number.isInteger(v) ? Math.round(v).toLocaleString('ko-KR') : v.toFixed(Math.abs(v) >= 10 ? 1 : 2).replace(/\.?0+$/, ''));
function mwText(k, values, bare) {
  const v = values[k.value], of = k.of ? values[k.of] : null;
  if (v == null) return '–';
  if (k.words) return k.words[v] || mwNum(v);
  if (k.fmt === 'dur') return fmtDur(v);
  return `${mwNum(v)}${of ? ` / ${mwNum(of)}` : ''}${bare ? '' : k.unit || ''}`;
}
// 작은 추이 선 (최근 5분)
function spark(values) {
  const v = values.slice(-90);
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
    if (s) nums = [['CPU', `${s.cpu.toFixed(0)}%`], ['메모리', `${((s.memUsed / s.memTotal) * 100).toFixed(0)}%`], gpuUtil(s) != null && !asList ? ['GPU', `${gpuUtil(s).toFixed(0)}%`] : ['디스크', s.disks.length ? `${diskMax(s).toFixed(0)}%` : '–']];
    line = sv.samples.filter((x) => x.t >= since).map((x) => x.cpu); what = 'CPU 사용률';
    const on = appsOn(t).map((a) => a.name);
    sub = [t.os, on.length ? `실행 중인 애플리케이션: ${on.join(', ')}` : ''].filter(Boolean).join(' · ');
  } else if (t.kind === 'app') {
    const a = D.apps[t.name] || EMPTY.app;
    const m = appSummary(a);
    nums = [['초당 처리', `${m.tps.toFixed(1)}건`], ['평균 응답', fmtMs(m.avg)], ['에러율', `${m.errRate.toFixed(1)}%`]];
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
    const s = b.last;
    if (s && !s.down) nums = [['접속', `${Math.round(s.m.conn)} / ${Math.round(s.m.maxConn)}`], [s.engine === 'mysql' ? '초당 쿼리' : '초당 트랜잭션', (s.engine === 'mysql' ? s.m.qps || 0 : s.m.tps || 0).toFixed(1)], ['락 대기', `${s.waiting}개`]];
    line = b.samples.map((x) => x.active); what = '실행 중인 쿼리 수'; sub = t.engine === 'mysql' ? 'MySQL' : t.engine ? 'PostgreSQL' : '';
  } else if (t.kind === 'job') {
    ({ nums, line, what, sub } = window.jobCard(t));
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
  // 끊긴 대상의 0 은 "0건 처리"가 아니라 "모름"이다: 진짜 값처럼 보여 주지 않는다
  if (h.level === 'off') { nums = []; line = []; }
  return { nums, line, what, sub };
}
function targetCard(t, h) {
  const { nums, line, what, sub } = cardData(t, h);
  const why = h.reasons.length ? `<div class="cw c-${h.level === 'off' ? 'critical' : h.level}" title="${esc(h.reasons.join(' · '))}">${esc(h.reasons.join(' · '))}</div>` : `<div class="cw" title="${esc(sub)}">${esc(sub) || '&nbsp;'}</div>`;
  return `<div class="card ${h.level === 'off' ? 'critical' : h.level}" data-go="${t.kind}/${esc(t.name)}" role="button" tabindex="0"><div class="ct"><b title="${esc(t.name)}">${esc(nameOf(t))}</b>${badge(h)}</div>${why}${
    nums.length ? `<div class="cn">${nums.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div><div>${spark(line)}<div class="note">${esc(what)} · 최근 5분</div></div>` : `<div class="note" style="white-space:normal">${h.level === 'off' ? `${t.last ? `마지막으로 받은 시각 ${fmtLast(t.last)}<br>` : ''}꺼져 있거나 에이전트가 멈췄습니다. 누르면 확인할 것을 알려 드립니다.` : '표시할 수치가 아직 없습니다'}</div>`
  }</div>`;
}

// 전체 현황의 보기: 카드 / 목록, 전체 / 문제만. 대상이 많으면 처음부터 목록으로 연다 (고른 것은 이 브라우저에 기억)
const HOME = { view: '', bad: false };
try { HOME.view = localStorage.getItem('watching.home') || ''; } catch (e) { /* 기본 보기로 연다 */ }
const homeList = (list) => {
  const rows = list.map(([t, h]) => [t, h, cardData(t, h, true)]);
  const head = (rows.find(([, , d]) => d.nums.length) || [, , { nums: [], what: '' }])[2];
  return `<div class="panel" style="padding:4px 12px"><table class="hlist"><thead><tr><th class="fit">상태</th><th>이름</th>${head.nums.map(([k]) => `<th class="num" style="width:13%">${esc(k)}</th>`).join('')}<th style="width:20%">${esc(head.what)} <span class="note">5분</span></th></tr></thead><tbody>${rows
    .map(([t, h, d]) => {
      const cls = h.level === 'off' ? 'critical' : h.level, why = h.reasons.join(' · ');
      return `<tr class="click" data-go="${t.kind}/${esc(t.name)}" tabindex="0"><td class="fit">${badge(h)}</td><td class="nmc" title="${esc(why || d.sub)}"><b>${esc(nameOf(t))}</b>${why ? `<span class="note c-${cls}">${esc(why)}</span>` : ''}</td>${head.nums.map((_, i) => `<td class="num">${esc((d.nums[i] || [])[1] || '–')}</td>`).join('')}<td>${d.line.length > 1 ? spark(d.line) : ''}</td></tr>`;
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
  const down = all.filter((t) => !alive(t)).length;
  const ev5 = D.events.filter((e) => e.level !== 'ok' && e.t >= now - WINDOW);
  // ① 지금 문제가 있는가
  const hs = all.map((t) => [t, health(t)]);
  const bad = hs.filter(([, h]) => h.level !== 'ok' && h.level !== 'idle');
  const worst = bad.some(([, h]) => h.level === 'critical' || h.level === 'off') ? 'critical' : bad.length ? 'warning' : 'ok';
  $('hHero').innerHTML = !all.length
    ? `<div class="hero idle"><div class="mark">＋</div><div><b class="t">아직 지켜보는 대상이 없습니다</b><p>서버·애플리케이션·URL을 추가하면 여기에 상태가 나타납니다.</p><div class="todo"><div data-go="add/">대상 추가하러 가기<span class="go">열기 →</span></div></div></div></div>`
    : !bad.length
      ? `<div class="hero ok"><div class="mark">✓</div><div><b class="t">모든 대상이 정상입니다</b><p>${all.length}개 대상을 지켜보고 있고, 알림 기준을 넘은 항목이 없습니다. · ${fmtTime(now)} 기준</p></div></div>`
      : `<div class="hero ${worst}"><div class="mark">${worst === 'critical' ? '✕' : '!'}</div><div><b class="t">확인이 필요한 대상이 ${bad.length}개 있습니다</b><p>전체 ${all.length}개 중 ${all.length - bad.length}개는 정상입니다. 아래 줄을 누르면 해당 화면으로 이동합니다.</p><div class="todo">${bad
          .map(([t, h]) => `<div data-go="${t.kind}/${esc(t.name)}">${badge(h)}<b>${esc(nameOf(t))}</b><span class="note">${KIND[t.kind]}</span><span>${esc(h.reasons.join(' · '))}</span><span class="go">보러 가기 →</span></div>`)
          .join('')}</div></div></div>`;
  // ② 대상별 카드
  const view = HOME.view || (all.length > 12 ? 'list' : 'card');
  if (!bad.length) HOME.bad = false;
  const bar = all.length < 4 ? '' : `<span class="quick" role="group" aria-label="보여 줄 대상"><button class="chip" type="button" data-hf="all" aria-pressed="${!HOME.bad}">전체 ${all.length}</button><button class="chip" type="button" data-hf="bad" aria-pressed="${HOME.bad}" ${bad.length ? '' : 'disabled'}>문제 있는 것만 ${bad.length}</button></span><span class="quick" role="group" aria-label="보는 방식"><span class="note">보기</span><button class="chip" type="button" data-hv="card" aria-pressed="${view === 'card'}">카드</button><button class="chip" type="button" data-hv="list" aria-pressed="${view === 'list'}">목록</button></span>`;
  if ($('hBar').dataset.html !== bar) { $('hBar').dataset.html = bar; $('hBar').innerHTML = bar; }
  const pick = HOME.bad ? bad : hs;
  $('hCards').innerHTML = KIND_ORDER
    .map((k) => {
      const list = pick.filter(([t]) => t.kind === k);
      return list.length ? `<div class="sect">${KIND[k]} <span class="note">${list.length}개 · 누르면 자세히 봅니다</span></div>${view === 'list' ? homeList(list) : `<div class="cards">${list.map(([t, h]) => targetCard(t, h)).join('')}</div>`}` : '';
    })
    .join('');
  $('hInfo').innerHTML = [
    ['지켜보는 대상', `서버 ${of('server').length} · 애플리케이션 ${of('app').length} · DB ${of('db').length} · 미들웨어 ${of('mw').length} · 브라우저 ${of('web').length} · URL ${of('url').length} · 정기 작업 ${of('job').length} · 게임 ${of('game').length}`],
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
        ['상태', c.ok ? (c.slow ? '느림' : '정상') : '실패', '', c.ok ? (/^tcp:/.test(u.url) ? '포트가 열려 있음' : `HTTP ${c.status}`) : c.error || ''],
        ['응답시간', c.ms >= 1000 ? (c.ms / 1000).toFixed(2) : c.ms.toFixed(0), c.ms >= 1000 ? 's' : 'ms', `마지막 확인 ${fmtTime(c.t)}`],
        ['가용률', ((okN / u.checks.length) * 100).toFixed(0), '%', `최근 10분 ${u.checks.length}회 중 ${okN}회 성공`],
        ['확인 주기', u.interval || 30, '초', '수집 서버가 직접 호출'],
        ['느림 기준', u.slowMs ? u.slowMs : '없음', u.slowMs ? 'ms' : '', /^tcp:/.test(u.url) ? '연결되는지만 봅니다' : u.expect ? `"${u.expect}" 이(가) 있어야 정상` : '내용은 확인하지 않음'],
        ...(u.certUntil ? [['인증서', Math.floor((u.certUntil - Date.now()) / 86400000), '일 남음', `${new Date(u.certUntil).toLocaleDateString('ko-KR')} 만료`]] : []),
        ['주소', u.url || t.url || '', '', ''],
      ])
    : kpiTiles([['상태', '확인 대기 중', '', u.url || t.url || '']]));
  const rows = [...u.checks].reverse().slice(0, 60);
  $('uChecks').innerHTML = rows.length
    ? `<table><thead><tr><th class="fit">시각</th><th class="fit">상태</th><th class="num">HTTP</th><th class="num">응답시간</th><th>오류</th></tr></thead><tbody>${rows
        .map((x) => `<tr><td class="fit">${fmtTime(x.t)}</td><td class="fit">${x.ok ? (x.slow ? '<span class="st serious">▲ 느림</span>' : '<span class="st ok">✓ 정상</span>') : '<span class="st critical">✕ 실패</span>'}</td><td class="num">${x.status || '–'}</td><td class="num">${fmtMs(x.ms)}</td><td>${esc(x.ok ? '' : x.error || '')}</td></tr>`)
        .join('')}</tbody></table>`
    : '<div class="empty">아직 확인 기록이 없습니다</div>';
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
    return `<tr>${ruleScope ? `<td class="fit own"><label><input type="checkbox" data-own="${id}" ${mine ? 'checked' : ''} aria-label="${esc(label)} 이 대상만 따로 정함"> <span class="mlab">따로 정함</span></label></td>` : ''}<td class="fit"><input type="checkbox" data-rule="${id}" ${r.on ? 'checked' : ''} ${dis} aria-label="${esc(label)} 알림 사용"></td><td class="cond">${ruleScope ? '' : `<span class="note">${RULE_GROUP[g]}</span> · `}${esc(label)}</td><td><span class="mlab">기준</span> <input class="inp" type="number" min="0" data-value="${id}" value="${r.value}" ${dis} aria-label="${esc(label)} 기준값"> <span class="note">${unit}</span></td><td>${hasFor ? `<span class="mlab">지속</span> <input class="inp" type="number" min="0" max="3600" step="1" style="width:84px" data-for="${id}" value="${r.for || 0}" ${dis} aria-label="${esc(label)} 지속 시간"> <span class="note">초${(r.for || 0) === 0 ? ' (즉시)' : ''}</span>` : '<span class="note">–</span>'}</td></tr>`;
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
const sendState = (w) => (w ? `마지막 전송 ${fmtTime(w.t)} · ${w.ok ? `<span class="st ok">✓ 성공</span>${w.refused ? ` <span class="st warning">! 거부된 주소: ${esc(w.refused)}</span>` : ''}` : `<span class="st critical">✕ 실패 (${esc(w.error || 'HTTP ' + w.status)})</span>${w.retrying ? ' · 잠시 뒤 다시 보냅니다' : w.tries > 1 ? ` · ${w.tries}번 시도` : ''}`}${w.ok && w.tries > 1 ? ` · ${w.tries}번째에 성공` : ''}` : '');
// 고치고 아직 저장하지 않은 것이 있으면, 자동으로 다시 불러와 덮어쓰지 않는다
let alertDirty = false, alertVer = '';
const NOT_SAVED = '<span class="st warning">! 아직 저장하지 않았습니다</span> <button class="chip" type="button" id="ruleUndo">고친 것 되돌리기</button>';
$('ruleMsg').addEventListener('click', (e) => { if (e.target.id === 'ruleUndo') loadAlertSettings(); });
document.addEventListener('input', (e) => {
  if (!showing('alerts') || !(e.target.closest('#ruleRows, #whLevels, #nRoutes') || /^(whUrl|nRepeat|m(Host|Port|Secure|User|Pass|From|To))$/.test(e.target.id))) return;
  if (!alertDirty) $('ruleMsg').innerHTML = NOT_SAVED;
  alertDirty = true;
});
addEventListener('beforeunload', (e) => { if (alertDirty) e.preventDefault(); });
async function loadAlertSettings() {
  if (window.loadSched) window.loadSched();
  const d = await fetch('/api/settings').then((r) => r.json()).catch(() => null);
  if (!d) { $('ruleRows').innerHTML = '<tr><td colspan="5" class="empty">설정을 읽을 수 없습니다</td></tr>'; return; }
  const R = (RULES = d.rules);
  alertDirty = false; alertVer = d.ver || '';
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
  ROUTES = (nt.routes || []).map((r) => ({ ...r }));
  renderRoutes();
  $('ruleMsg').textContent = '';
  $('whMsg').innerHTML = sendState(d.webhookLast);
  $('mailMsg').innerHTML = sendState(d.mailLast);
}
// 대상별 받는 사람
let ROUTES = [];
function routeTargets() {
  const kinds = KIND_ORDER;
  const list = [];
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
$('nRoutes').addEventListener('click', (e) => { const b = e.target.closest('[data-rt=del]'); if (!b) return; readRoutes(); ROUTES.splice(Number(b.closest('[data-route]').dataset.route), 1); alertDirty = true; $('ruleMsg').innerHTML = NOT_SAVED; renderRoutes(); });
const mailForm = () => ({ host: $('mHost').value.trim(), port: Number($('mPort').value) || 587, secure: $('mSecure').value, user: $('mUser').value.trim(), pass: $('mPass').value, from: $('mFrom').value.trim(), to: $('mTo').value.trim() });
$('ruleScope').addEventListener('change', () => { readRuleRows(); ruleScope = $('ruleScope').value; renderRuleRows(); });
$('ruleRows').addEventListener('change', (e) => { if (e.target.dataset.own) { readRuleRows(); renderRuleRows(); } });
$('ruleSave').addEventListener('click', async () => {
  if (!RULES) return;
  readRuleRows();
  const rules = { ...RULES, webhook: { url: $('whUrl').value.trim(), levels: [...document.querySelectorAll('[data-level]')].filter((c) => c.checked).map((c) => c.dataset.level) }, mail: mailForm(), notify: { repeat: Number($('nRepeat').value) || 0, routes: (readRoutes(), ROUTES.filter((r) => r.to)) } };
  const r = await postJson('/api/settings', { rules, ver: alertVer });
  if (r.ok) await loadAlertSettings();
  else if (r.stale && (await askConfirm('그 사이에 다른 사람이 알림 설정을 바꿨습니다.\n새로 불러오면 지금 화면에서 고친 것은 사라집니다.', { title: '설정이 바뀌었습니다', ok: '새로 불러오기' }))) return loadAlertSettings();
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
const ADMIN_MENU = [['alerts', '알림 설정'], ['users', '사용자'], ['api', 'API 연동'], ['system', '수집 서버'], ['usage', '사용량'], ['audit', '감사 기록'], ['roadmap', '개발 항목']];
const inAdmin = () => ADMIN_MENU.some(([k]) => k === cur.kind);
// 이 계정이 쓸 수 있는 메뉴인가: 감사 기록과 수집 서버는 관리자만, 전체를 합친 화면은 일부 대상만 보는 계정에 보이지 않는다
const canOpen = (k) => (isAdmin() || !['audit', 'system'].includes(k)) && !(ME && ME.scope && ME.scope.length && ['report', 'usage', 'audit', 'system', 'api'].includes(k));
const adminMenu = () => ADMIN_MENU.filter(([k]) => canOpen(k));
const SIDE_ICON = {
  home: 'M2.5 7.5 8 3l5.5 4.5v6h-11z',
  boards: 'M2.5 2.5H7V7H2.5zM9 2.5h4.5V7H9zM2.5 9H7v4.5H2.5zM9 9h4.5v4.5H9z',
  report: 'M3.5 2.5h6l3 3v8h-9zM5.8 8h4.4M5.8 10.6h4.4',
  explore: 'M2.5 13.5h11M2.5 13.5v-11M4.5 10.5l3-3.5 2.5 2 3.5-5',
  events: 'M8 2.5A3.5 3.5 0 0 1 11.5 6c0 2.8.8 3.8 1.5 4.6H3C3.7 9.8 4.5 8.8 4.5 6A3.5 3.5 0 0 1 8 2.5zM6.6 12.8a1.5 1.5 0 0 0 2.8 0',
  add: 'M8 3v10M3 8h10',
  admin: 'M2.5 5h5M11 5h2.5M2.5 11H5M8.5 11h5M9.25 3.25a1.75 1.75 0 1 0 .01 0zM6.75 9.25a1.75 1.75 0 1 0 .01 0z',
};
// ---- 왼쪽 목록에서 찾기 · 접기 ----
let sideQ = '';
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
  if (document.activeElement && ['projSel', 'groupSel'].includes(document.activeElement.id) && !renderSide.force) return; // 프로젝트를 고르는 중에는 목록을 다시 그리지 않는다 (펼친 칸이 닫히지 않게)
  const now = Date.now();
  const inProj = [...D.targets.values()].filter((t) => !window.PROJECT || (t.project || 'default') === window.PROJECT); // 프로젝트를 골랐으면 그 프로젝트의 대상만
  const groups = groupsOf(inProj);
  if (GROUP && !groups.includes(GROUP)) GROUP = '';
  const items = inProj.filter((t) => !GROUP || metaOf(t).group === GROUP);
  const groupPick = groups.length ? `<label class="note" style="display:block;padding:2px 4px 6px">묶음<select class="inp" id="groupSel" style="width:100%;margin-top:3px"><option value="">전체</option>${groups.map((g) => `<option ${g === GROUP ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select></label>` : '';
  const projs = typeof PROJECTS === 'function' ? PROJECTS() : [];
  // 프로젝트가 둘 이상일 때만 목록 맨 위에 고르는 칸이 나온다
  const projPick = projs.length > 1 ? `<label class="note" style="display:block;padding:2px 8px 8px">프로젝트<select class="inp" id="projSel" style="width:100%;margin-top:3px"><option value="">전체</option>${projs.map((p) => `<option value="${esc(p.id)}" ${window.PROJECT === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>` : '';
  const recent = D.events.filter((e) => e.level !== 'ok' && e.t >= now - WINDOW).length;
  let nav = projPick;
  for (const [k, label] of [['home', '전체 현황'], ['boards', '내 대시보드'], ['explore', '지표 탐색'], ['report', '보고서'], ['events', '알림 기록']]) {
    if (canOpen(k)) nav += sideRow(k, k, label, cur.kind === k, k === 'events' && recent ? `<span class="tag cnt" title="최근 5분 동안 난 알림">${recent}건</span>` : '');
  }
  nav += '<div class="sep"></div>' + groupPick;
  // 대상이 많을 때만 찾는 칸이 나온다. 이름 · 별칭 · 묶음 · 운영체제로 찾는다
  $('sideFind').hidden = items.length < 9 && !sideQ;
  const q = sideQ.trim().toLowerCase();
  const hs = new Map(items.map((t) => [t, health(t)]));
  const isBad = (t) => !['ok', 'idle'].includes(hs.get(t).level);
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
    html += all.length
      ? `<button class="fold" type="button" data-fold="${kind}" aria-expanded="${!folded}" title="${folded ? '펼치기' : '접기'}"><span class="tw" aria-hidden="true">${folded ? '▶' : '▼'}</span>${KIND[kind]} <span class="note">${q ? `${list.length} / ${all.length}` : all.length}</span>${folded && badN ? `<span class="bad c-critical">문제 ${badN}</span>` : ''}</button>`
      : `<h3>${KIND[kind]}</h3>`;
    if (folded) continue;
    html += list.length
      ? list.map((t) => {
          const h = hs.get(t);
          const cls = h.level === 'off' ? 'critical' : h.level;
          const why = h.level !== 'ok' && h.reasons.length ? `<small class="c-${cls}">${esc(h.reasons[0])}</small>` : '';
          return `<button data-go="${kind}/${esc(t.name)}" aria-current="${cur.kind === kind && cur.name === t.name}" title="${LV[h.level][1]}${h.reasons.length ? ' · ' + esc(h.reasons.join(' · ')) : ''}"><i class="hd ${cls}" aria-label="${LV[h.level][1]}">${LV[h.level][0]}</i><span class="nm">${esc(nameOf(t))}${why}</span>${t.os ? `<span class="tag">${esc(t.os)}</span>` : ''}</button>`;
        }).join('')
      : '<div class="none">없음</div>';
  }
  if (q && !shownN) html += `<div class="none">"${esc(sideQ.trim())}" 와 맞는 대상이 없습니다</div>`;
  html += `<div class="spacer"></div><div class="foot"><div class="sep"></div>${sideRow('add', 'add', '대상 추가', cur.kind === 'add')}${sideRow('admin', adminMenu()[0][0], '관리', inAdmin())}</div>`;
  if ($('side').dataset.html === nav + html) return;
  const at = $('side').contains(document.activeElement) ? document.activeElement.dataset.go : null; // 키보드로 고르던 자리는 다시 그려도 그대로 둔다
  $('side').dataset.html = nav + html;
  $('sideNav').innerHTML = nav;
  $('sideList').innerHTML = html;
  if (at) { const el = [...$('side').querySelectorAll('button[data-go]')].find((x) => x.dataset.go === at); if (el) el.focus(); }
}
// 목록은 주기적으로 다시 그려지므로, 누르는 순간(mousedown)에 바로 반응한다
$('side').addEventListener('mousedown', (e) => {
  const b = e.target.closest('button[data-go]');
  if (!b) return;
  const [kind, ...rest] = b.dataset.go.split('/');
  go(kind, rest.join('/'));
});
// 목록 · 탭 · 카드는 누르는 순간(mousedown)에 반응하므로, 키보드(Tab → Enter · 스페이스)로도 똑같이 열리게 한다
document.addEventListener('keydown', (e) => {
  if ((e.key !== 'Enter' && e.key !== ' ') || e.repeat || !e.target.matches || !e.target.matches('[data-go], #menu button, #summary button[data-page]')) return;
  e.preventDefault();
  e.target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
});

const NO_RANGE = new Set(['home', 'wall', 'events', 'add', 'report', 'alerts', 'users', 'api', 'system', 'usage', 'audit', 'roadmap', 'none', 'app-rel', 'server-proc', 'server-watch', 'server-conns', 'game-dash', 'game-spike', 'game-span', 'game-log', 'mw-rules', 'mw-conf', 'mw-file', 'web-settings', 'job-dash', 'job-conf']);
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
const PAGE_TITLE = { api: 'API 연동', boards: '내 대시보드', explore: '지표 탐색', report: '보고서', usage: '사용량', audit: '감사 기록', system: '수집 서버 관리', home: '전체 현황', users: '사용자', roadmap: '개발 항목', alerts: '알림 설정', events: '알림 기록', add: '대상 추가', none: '대상 없음' };
const PAGE_DESC = {
  events: '알림 기준을 넘은 순간(발생)과 정상으로 돌아온 순간(해소)이 시간순으로 남습니다.',
  alerts: '어느 수치를 넘으면 문제로 볼지 정합니다. 여기서 정한 기준이 화면의 정상 · 주의 · 문제 표시에도 그대로 쓰입니다.',
  add: '지켜볼 대상을 추가합니다. 고르면 준비할 것과 추가하는 방법이 나옵니다.',
  roadmap: '상용 제품이 제공하는 기능과 지금 만들어진 기능을 나란히 놓고 봅니다.',
};
const NEXT = { sessions: '세션 · 락 보기', watch: '감시 목록 보기', err: '에러 원인 보기', tx: '느린 요청 찾기', proc: '어떤 프로그램인지 보기', disk: '디스크 보기', spike: '끊긴 위치 보기', errors: '화면 에러 보기', ajax: '서버 호출 보기', pages: '느린 페이지 보기' };
function renderHead() {
  const t = D.targets.get(`${cur.kind}:${cur.name}`);
  const admin = inAdmin();
  $('title').textContent = admin ? '관리' : PAGE_TITLE[cur.kind] || (t ? nameOf(t) : cur.name);
  $('zoomBack').hidden = !zoomFrom || NO_RANGE.has(pageId());
  $('range').hidden = NO_RANGE.has(pageId()); // 기간이 적용되지 않는 화면에는 기간 버튼을 두지 않는다
  offHelp(t);
  $('titleKind').textContent = KIND[cur.kind] || '';
  let link = '';
  if (t && t.kind === 'app') link = `<span class="note">실행 서버</span> ${hostCell(t)}`;
  if (t && t.kind === 'server') { const on = appsOn(t); link = `<span class="note">이 서버의 애플리케이션</span> ${on.length ? on.map(goChip).join(' ') : '<span class="note">없음</span>'}`; }
  const mt = t ? metaOf(t) : {};
  if (t) link = [mt.alias ? `<span class="note">원래 이름</span> <span class="mono">${esc(t.name)}</span>` : '', link, mt.group ? `<span class="note">묶음</span> ${esc(mt.group)}` : '', mt.owner ? `<span class="note">담당</span> ${esc(mt.owner)}` : ''].filter(Boolean).join('<span class="note"> · </span>') + (mt.memo ? `<span class="tmemo">${esc(mt.memo)}</span>` : '');
  if (t && ME && ME.role === 'admin' && STORE[t.kind]) link += ' <button class="btn" type="button" data-tmenu aria-haspopup="menu" aria-expanded="false" title="이름 · 묶음 · 메모 바꾸기, 알림 잠시 끄기, 대상 지우기">더 보기 ▾</button>';
  if ($('titleState').dataset.html !== link) { $('titleState').dataset.html = link; $('titleState').innerHTML = link; }
  const menu = admin ? adminMenu() : MENUS[cur.kind] || [];
  const tabs = menu.map(([id, label]) => `<button data-${admin ? 'go' : 'page'}="${id}" aria-current="${(admin ? cur.kind : cur.page) === id}">${label}</button>`).join('');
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
  const hash = '#/' + [cur.kind, cur.name, cur.page].filter(Boolean).map(encodeURIComponent).join('/') + (RANGE && !NO_RANGE.has(pageId()) ? '?' + (FIXED ? `t=${FIXED.from}-${FIXED.to}` : `last=${RANGE / 60000}m`) : ''); // 주소를 그대로 보내면 받은 사람도 같은 때를 본다
  if (window.quickVisit && menu) window.quickVisit(kind, name);
  if (location.hash !== hash) history[opened ? 'pushState' : 'replaceState'](null, '', hash);
  closeDrawer();
  hideTip();
  const id = pageId();
  document.querySelectorAll('.page').forEach((s) => s.classList.toggle('on', s.dataset.page === id));
  document.querySelector('.body').classList.toggle('fit', id === 'app-tx'); // 목록 화면은 화면 높이에 맞춘다
  document.querySelector('.body').scrollTop = 0;
  renderSide();
  renderHead();
  loadHistory();
  if (id === 'alerts' && !alertDirty) loadAlertSettings(); // 고치다 만 것이 있으면 다른 화면에 다녀와도 그대로 둔다
  if (id === 'users') loadUsers();
  if (id === 'app-tx') { fillServices(); lastSearch = []; $('txCount').textContent = ''; runSearch(); }
  if (id === 'app-stats' || id === 'app-err') loadStats();
  if (id === 'app-dash') { $('aTop').innerHTML = ''; topAt.key = ''; loadDashTop(); }
  if (cur.kind === 'web' && typeof loadWeb === 'function') loadWeb(true);
  if (cur.kind === 'mw' && window.loadMw) window.loadMw(true);
  if (id === 'add' && window.openCatalog) window.openCatalog();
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
  const known = !FIXED && document.querySelector(`button[data-range="${RANGE}"]`);
  document.querySelectorAll('button[data-range]').forEach((x) => x.setAttribute('aria-pressed', x === known));
  $('rangeCustom').setAttribute('aria-pressed', !known);
  $('rangeCustom').textContent = FIXED ? fmtSpan(FIXED.from, FIXED.to) : known ? '직접 지정' : `최근 ${fmtDur(RANGE / 1000)}`;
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
  setPeriod({ range: Number(b.dataset.range) });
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
$('rangeCustom').addEventListener('click', () => showRangePop($('rangePop').hidden));
$('rangeClose').addEventListener('click', () => showRangePop(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('rangePop').hidden) { showRangePop(false); $('rangeCustom').focus(); } });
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
  renderAppKpis(); renderActive(); renderErrList(); renderTopology();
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
  if (['wall', 'events', 'add', 'roadmap', 'alerts', 'users', 'usage', 'audit', 'system', 'boards', 'explore', 'report', 'api'].includes(kind)) return go(kind, '');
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
  $('userList').innerHTML = `<table><thead><tr><th>이름</th><th>권한</th><th>볼 수 있는 대상</th><th>만든 날</th><th class="fit"></th></tr></thead><tbody>${list
    .map((u) => `<tr><td><b>${esc(u.name)}</b>${u.name === ME.name ? ' <span class="note">(나)</span>' : ''}</td><td>${ROLE[u.role]}</td><td>${u.role === 'admin' ? '<span class="note">전체 (관리자)</span>' : `${u.scope && u.scope.length ? `<b>${u.scope.length}곳만</b> <span class="note" title="${esc(u.scope.join(', '))}">${esc(u.scope.slice(0, 3).map(scopeLabel).join(', '))}${u.scope.length > 3 ? ' …' : ''}</span>` : '전체'} <button class="chip" type="button" data-scope="${esc(u.name)}">바꾸기</button>`}</td><td>${new Date(u.created).toLocaleDateString('ko-KR')}</td><td class="fit">${u.name === ME.name ? '' : `<button class="btn" type="button" data-deluser="${esc(u.name)}">삭제</button>`}</td></tr>`)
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
  const sb = e.target.closest('[data-scope]');
  if (sb) { const old = $('scopeEd'); if (old) old.remove(); const u = USERS.find((x) => x.name === sb.dataset.scope); if (u) $('userListPanel').after(scopeEditor(u)); return; }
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

function connect() {
  const es = new EventSource('/stream');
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
    D.targets = new Map(d.targets.map((t) => [`${t.kind}:${t.name}`, t]));
    D.servers = bare(d.servers); D.apps = bare(d.apps); D.games = bare(d.games); D.urls = bare(d.urls); D.webs = bare(d.webs); D.dbs = bare(d.dbs); D.nets = bare(d.nets); D.mws = bare(d.mws); D.jobs = bare(d.jobs); D.events = d.events; D.mute = d.mute || null; META = bare(d.meta); if (window.renderMute) window.renderMute();
    // 수집 서버와 다시 이어진 것이면 보던 화면을 그대로 두고 값만 새로 그린다 (채우던 칸 · 열어 둔 요청 상세가 사라지지 않게)
    const stay = opened && cur.kind !== 'none' && (!MENUS[cur.kind] || D.targets.has(`${cur.kind}:${cur.name}`));
    if (!stay) { opened = false; pickInitial(); opened = true; }
    else { renderSide(); renderHead(); if (!showing('add')) { loadHistory(); renderPage(); redraw(); } }
  });
  on('target', (t) => seen(t.kind, t.name, t));
  on('server', (m) => { seen('server', m.agent, { os: m.os, host: m.info && m.info.host }); bucket('server', m.agent).samples.push(m); if (isCur('server', m.agent)) renderServer(); });
  on('procs', (p) => { seen('server', p.agent); bucket('server', p.agent).procs = p; if (isCur('server', p.agent)) { renderProcs(); renderWatch(); } });
  on('tx', (d) => { seen('app', d.agent); bucket('app', d.agent).tx.push(...d.points); if (isCur('app', d.agent)) renderErrList(); });
  on('active', (d) => { seen('app', d.agent); bucket('app', d.agent).active = d; if (isCur('app', d.agent)) renderActive(); });
  on('stat', (d) => { bucket('app', d.agent).stats.push(d); if (isCur('app', d.agent)) renderAppKpis(); });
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
  on('meta', (m) => { const k = `${m.kind}:${m.name}`; if (m.meta) META[k] = m.meta; else delete META[k]; renderSide(); renderHead(); renderHome(); });
  on('mute', (m) => { D.mute = m; if (window.renderMute) window.renderMute(); });
  on('url', (c) => { seen('url', c.agent); const u = bucket('url', c.agent); u.url = c.url; u.interval = c.interval; u.slowMs = c.slowMs || 0; u.expect = c.expect || ''; if (c.certUntil) u.certUntil = c.certUntil; u.checks.push(c); if (isCur('url', c.agent)) renderUrl(); });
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
  on('db', (d) => { seen('db', d.agent, { engine: d.engine }); const b = bucket('db', d.agent); b.last = d; b.samples.push(d); if (b.samples.length > 120) b.samples.shift(); });
  on('target-gone', (t) => { D.targets.delete(`${t.kind}:${t.name}`); delete META[`${t.kind}:${t.name}`]; delete D[STORE[t.kind]][t.name]; if (isCur(t.kind, t.name)) go('home', ''); else renderSide(); });
  on('event', (e) => { D.events.push(e); renderEvents(); if (window.watchingNotify) window.watchingNotify(e); });
}

setInterval(() => {
  $('clock').textContent = fmtTime(Date.now());
  renderGameKpis();
  redraw();
}, 500);
// 상태 점과 "응답 없음" 표시는 2초마다 갱신
setInterval(() => { renderSide(); renderHead(); renderHome(); }, 2000);
setInterval(loadDashTop, 5000);
setInterval(prune, 5000); // 애플리케이션이 하나도 없어도 오래된 값은 치운다
window.addEventListener('resize', redraw);

renderSide();
renderHead();
// 트리 창은 실시간 연결을 맺지 않는다: 한 브라우저가 같은 서버에 열 수 있는 연결은 몇 개뿐이라, 여러 창을 띄우면 대시보드가 멈춘다
if (!TREE_ID) connect();
else window.addEventListener('load', () => { $('drawerTitle').textContent = '호출 트리'; $('drawer').classList.add('open'); loadTx(decodeURIComponent(TREE_ID)); });
