// 수집 서버: 에이전트가 보낸 데이터를 "대상"별로 메모리에 보관하고,
// 대시보드에 SSE로 실시간 전달하며, 임계치 기반 이벤트를 만든다.
//
// 대상(target)은 모니터링하는 것 하나를 뜻한다.
// 에이전트가 있는 종류는 처음 데이터를 보내는 순간 자동으로 등록되고, URL 과 미들웨어는 화면에서 등록한다.
//   server : 서버 에이전트가 설치된 서버 한 대
//   app    : 트레이서가 붙은 애플리케이션 하나
//   game   : 모니터링 스크립트가 들어간 게임 클라이언트 하나
//   web    : 브라우저 스크립트(browser.js)를 넣은 웹사이트 하나
//   url    : 수집 서버가 주기적으로 열어 보는 주소 하나
//   mw     : 수집 서버가 상태 페이지를 읽는 미들웨어 하나 (Nginx · RabbitMQ · Redis 등)
//
// 이 파일은 시작점이다: 모듈을 만들어 서로 잇고, 주기 작업과 HTTP 서버를 켠다. 실제 일은 하위 폴더의 파일들이 한다.
//   core/     시작 설정 · 폴더 위치 · 대상 목록 · 밖에서 온 값 다듬기      http/     로그인 · 권한 검사 · 주소별 처리
//   store/    저장 파일(SQLite) · 문제 기록                              ingest/   에이전트 · OpenTelemetry · 로그 받기
//   monitor/  URL · 정기 작업 · 미들웨어 · DB · 네트워크 · 프로세스       browser/  브라우저 모니터링
//   app/      통계 · 몰림 막기 · 프로파일 · 배포 비교                     alert/    알림 판단과 전송
//   ai/       AI 조사 (LLM 이 조회를 골라 원인을 찾는다)
//   report/   보고서 · 예방 점검      ha/  수집 서버 이중화               ops/      감사 · 사용량 · 백업 · 자기 점검
// 파일마다 맡은 일은 README 의 "수집 서버의 구성"에 있다.
// 예비 서버로 켜야 하면 여기서 멈추고 주 서버를 따라간다. 이어받을 때 이 파일을 처음부터 다시 읽는다 (standby.js)
if (process.env.WATCHING_PARENT && !globalThis.watchingParent) globalThis.watchingParent = setInterval(() => { try { process.kill(Number(process.env.WATCHING_PARENT), 0); } catch { process.exit(0); } }, 1000);
if (!globalThis.watchingActive && require('./ha/standby')(require('./core/config'), () => { globalThis.watchingActive = true; delete require.cache[__filename]; require(__filename); })) return;

const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const cfg = require('./core/config');
const { PORT, HOST, project, tlsFiles, SCHEME, WEB_DIR, DASH_URL, proxy, DATA_DIR } = cfg;
const { badName } = require('./core/clean');
const { sendMail } = require('./alert/mailer');
const storage = require('./store/storage'); // 디스크 저장 (메모리에는 최근 10분만 두고, 그 이전은 여기서 읽는다)

// S: 모듈들이 함께 쓰는 것을 올려 두는 곳. 각 모듈은 만들어질 때 자기 함수와 상태를 여기에 더한다.
const S = { ...cfg, storage, PASS: Symbol('이 모듈이 맡는 주소가 아님') };
const hopIp = (S.hopIp = proxy.ipOf); // 접속 제한 · 감사 기록에 쓰는 주소
const auth = (S.auth = require('./http/auth')(storage, {
  secureOf: proxy.secure, setupFile: require('./core/paths').SETUP_FILE, port: PORT, ipOf: hopIp, resetFile: require('./core/paths').RESET_FILE,
  onReset: (name) => { console.log(`${name} 계정의 비밀번호를 재설정했습니다`); S.ops.auth({ name: '(수집 서버)', role: '' }, 'RESET', name, {}, 200, ''); },
}));
require('./core/core')(S);
require('./core/meta')(S);
S.verOf = (v) => S.sha256(JSON.stringify(v)).slice(0, 12); // 여럿이 함께 고치는 설정의 판 번호
require('./alert/alerts')(S);
const { targets, apps, touch, broadcast, setAlert, held, pushEvent, checkCustom, ruleOf, foreign, txById, traceRoot, firing, alertState, heldSince, servers, games } = S;

// 마지막 안전망: 예상하지 못한 예외가 나도 수집을 멈추지 않는다 (기록만 남긴다). 같은 예외는 1분에 한 번만 적는다.
const crashSeen = new Map();
for (const ev of ['uncaughtException', 'unhandledRejection']) {
  process.on(ev, (e) => {
    const key = String((e && e.stack) || e).split('\n').slice(0, 2).join(' ');
    if (Date.now() - (crashSeen.get(key) || 0) < 60000) return;
    crashSeen.set(key, Date.now());
    if (crashSeen.size > 200) crashSeen.clear();
    console.error(`[수집 서버] 처리하지 못한 예외 (${ev}) — 계속 실행합니다:\n${(e && e.stack) || e}`);
  });
}

// ---------- 이상 탐지 · OpenTelemetry ----------
S.anomaly = require('./alert/anomaly')({ storage, setAlert, targets });
S.otel = require('./ingest/otel')({ ingest: (m) => S.ingest(m), scope: { get: () => [S.ingestProject, S.ingestKeyed], run: (v, f) => { [S.ingestProject, S.ingestKeyed] = v; try { f(); } finally { S.ingestProject = null; S.ingestKeyed = false; } } } });

// ---------- 보고서 · 사용자 지정 대시보드 ----------
const report = (S.report = require('./report/report')({ storage, targets, servers, limit: (kind, name, k) => (S.rules[kind] && S.rules[kind][k] ? ruleOf(kind, name, k) : null) }));
S.sendReport = (title, from, to, what) => {
  const m = report.letter(title, from, to, what, DASH_URL);
  return sendMail(S.rules.mail, m.subject, m.text, m.html);
};
setInterval(() => {
  // 실패하면 알림 메일과 같은 간격으로 다시 보낸다
  for (const d of report.due(Date.now())) for (const kind of report.mailKinds()) S.deliver(() => S.sendReport(d.title, d.from, d.to, { kind, unit: d.unit }), (r) => { if (!r.ok) console.error(`보고서 메일 전송 실패: ${r.error}${r.retrying ? ' (다시 보냅니다)' : ''}`); });
}, 60000).unref();

// ---------- 감사 기록 · 사용량 ----------
const ops = (S.ops = require('./ops/ops')({ storage }));

// ---------- 로그 · 배포 버전 ----------
const logs = (S.logs = require('./ingest/logs')({ storage, setAlert, txFind: (tok) => (tok.length === 12 ? (txById.has(tok) ? tok : null) : traceRoot.get(tok) || null) }));
S.releases = require('./app/releases')({ storage });
S.otelMore = require('./ingest/otel-more')({ storage, logs, touch, skip: (name) => badName(name) || foreign('app', name), txOf: S.otel.txOf });

// ---------- 데이터베이스 · 네트워크 장비 ----------
const dbmon = (S.dbmon = require('./monitor/dbmon')({ note: (...a) => S.agents.note(...a), storage, touch, broadcast, setAlert, held, pushEvent, checkCustom, ruleOf, hushAlert: (k) => S.hushAlert(k) }));
for (const n of dbmon.names()) if (!targets.has(`db:${n}`)) targets.set(`db:${n}`, { kind: 'db', name: n, first: Date.now(), last: 0 });
S.profiles = require('./app/profiles')({ storage });
S.jobflow = require('./app/jobflow')({ storage, pattern: process.env.WATCHING_JOB_PATTERN, done: process.env.WATCHING_JOB_DONE, fail: process.env.WATCHING_JOB_FAIL });
S.procs = require('./monitor/procs')({ storage });
require('./core/agents')(S);
require('./store/keepconf')(S);
const netmon = (S.netmon = require('./monitor/netmon')({ note: (...a) => S.agents.note(...a), storage, touch, broadcast, setAlert, checkCustom }));
for (const n of netmon.names()) if (!targets.has(`net:${n}`)) targets.set(`net:${n}`, { kind: 'net', name: n, first: Date.now(), last: 0 });

// ---------- 브라우저 ----------
const sourcemaps = (S.sourcemaps = require('./browser/sourcemap')({ storage }));
// 브라우저 키를 쓸 수 있는 사이트 주소 (비어 있으면 어디서든 받는다), 사이트별 이동 경로 단계
S.webOrigins = storage.getSetting('webOrigins') || [];
S.webFunnels = storage.getSetting('webFunnels') || {};
// 사이트마다 이동 경로(퍼널)를 여러 개 둘 수 있다: { 사이트: [{ name, steps }] }. 예전에 저장한 것(단계 목록 하나)은 '기본'이라는 이름으로 읽는다.
S.funnelsOf = (app) => { const v = S.webFunnels[app]; if (!Array.isArray(v) || !v.length) return []; return v[0] && Array.isArray(v[0].steps) ? v : [{ name: '기본', steps: v }]; };
// 접속 지역: 방문자 IP 를 나라로 바꾼다 (IP 는 저장하지 않는다)
const geo = (S.geo = require('./browser/geo')({ dataDir: DATA_DIR }));
const clientIp = (req) => (proxy.trusted(req) ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '') || req.socket.remoteAddress || '';
// 브라우저의 서버 호출과 서버 쪽 요청 잇기: 에이전트가 응답의 Server-Timing 에 적은 요청 번호를 브라우저가 알려 온다.
// 이은 요청은 상세(구간)를 남긴다. 요청 기록보다 브라우저의 소식이 먼저 오면 기록이 올 때까지 기억해 둔다.
const wanted = (S.wanted = new Map());
const claim = (id) => {
  const x = txById.get(id);
  if (x) { if (x.rum) return false; x.rum = id; storage.txKeep(x); storage.link(id, id, x.agent, x.end); return true; }
  if (wanted.has(id) || storage.linkOf(id)) return false;
  wanted.set(id, Date.now());
  if (wanted.size > 5000) wanted.delete(wanted.keys().next().value);
  return true;
};
const rum = (S.rum = require('./browser/rum')({ checkCustom, claim, ipOf: hopIp, whereIs: (req) => geo.lookup(clientIp(req)), storage, key: project.browserKey, touch, broadcast, setAlert, ruleOf, held, sm: sourcemaps, originList: () => S.webOrigins, usage: (k, n, b) => ops.usage(k, n, b) }));
// 방문자가 없는 동안 다시 떠도 목록에서 사라지지 않게, 기록이 남아 있는 사이트는 대상으로 올려 둔다
for (const a of storage.rumApps()) if (!targets.has(`web:${a.name}`)) targets.set(`web:${a.name}`, { kind: 'web', name: a.name, first: a.first, last: a.last });
S.retag();
setInterval(() => rum.tick(), 5000);

S.stats = require('./app/stats')({ storage, txById, txOfSpan: S.otel.txOf, geo });
require('./ingest/ingest')(S);
require('./monitor/urlmon')(S);
require('./ops/upkeep')(S);
S.checkup = require('./report/checkup')(S);
require('./monitor/mwmon')(S);
require('./monitor/mwlogs')(S);
require('./monitor/jobmon')(S);
require('./app/control')(S);

// 대상 지우기: 목록에서 빼고 그 대상의 기록을 모두 지운다. 에이전트가 아직 데이터를 보내고 있으면 다음 데이터가 올 때 새 대상으로 다시 생긴다.
const DROP_KINDS = ['server', 'app', 'web', 'db', 'net', 'game', 'url', 'mw', 'job'];
S.removeTarget = function removeTarget(kind, name) {
  const key = `${kind}:${name}`;
  if (!DROP_KINDS.includes(kind) || !targets.has(key)) return null;
  S.meta.drop(kind, name);
  if (kind === 'url') { removeUrl(name); return { rows: storage.dropData(kind, name) }; }
  const rows = storage.dropData(kind, name);
  storage.dropTarget(kind, name);
  targets.delete(key);
  if (kind === 'server') { servers.delete(name); S.procs.drop(name); }
  if (kind === 'app') { apps.delete(name); for (const [id, x] of txById) if (x && x.agent === name) txById.delete(id); rtInfo.delete(name); S.rtInsts.delete(name); diagQueue.delete(name); autoDiagAt.delete(name); }
  if (kind === 'app') { S.control.drop(name); S.stats.drop(name); }
  if (kind === 'game') games.delete(name);
  if (kind === 'web') { rum.drop(name); sourcemaps.drop(name); if (S.webFunnels && S.webFunnels[name]) { delete S.webFunnels[name]; storage.setSetting('webFunnels', S.webFunnels); } }
  if (kind === 'db') dbmon.drop(name);
  if (kind === 'app') S.releases.drop(name);
  S.agents.drop(kind, name);
  S.keepconf.drop(kind, name);
  if (kind === 'net') netmon.drop(name);
  if (kind === 'mw') S.removeMw(name);
  S.logs.forget();
  if (kind === 'job') S.jobmon.drop(name);
  for (const [k, f] of firing) if (f && f.target && f.target.kind === kind && f.target.name === name) { firing.delete(k); alertState.delete(k); }
  for (const k of [...heldSince.keys()]) if (String(k).includes(key)) heldSince.delete(k);
  if (S.projTags && S.projTags[key]) { delete S.projTags[key]; storage.setSetting('targetProjects', S.projTags); }
  broadcast('target-gone', { kind, name });
  return { rows };
};
const { rtInfo, diagQueue, autoDiagAt, removeUrl, topology } = S;

require('./http/http-access')(S);
require('./ai/agent')(S);
require('./ha/ha')(S);
require('./http/http-agent')(S);
require('./http/http-read')(S);
require('./http/http-admin')(S);

// ---------- 주기 작업 ----------
setInterval(() => {
  const now = Date.now();
  S.statTick(now);
  S.prune();
  S.checkAlive(now);
}, 1000);

// 디스크 기록: 1초마다 모아서 쓰고, 10분마다 보관 기간이 지난 것을 지운다
let ticks = 0;
setInterval(() => {
  if (++ticks % 5 === 0) storage.targets([...targets.values()]);
  storage.flush();
}, 1000);
storage.purge();
S.space = require('./store/space')({ storage, setAlert: S.setAlert, dir: DATA_DIR });
S.sign = require('./core/sign')(storage);
setInterval(() => storage.purge(), 10 * 60 * 1000);
// 종료할 때 아직 쓰지 못한 것을 마저 기록한다
process.on('exit', () => { for (const f of storage.onExit) f(); storage.flush(); });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));

setInterval(() => {
  for (const [name, app] of apps) broadcast('topology', { agent: name, home: S.homeOf(name), edges: topology(name, app) });
}, 3000);

// ---------- HTTP ----------
// 대시보드에서는 이 서버가 준 스크립트 파일만 실행된다. 수집된 값에 섞여 들어온 <script> 나 onerror= 같은 것은 브라우저가 실행하지 않는다.
// (화면 다시 보기는 녹화된 사이트의 그림 · 글꼴 · 스타일을 불러오므로 그 셋은 밖의 주소도 허용한다.)
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' http: https:; img-src 'self' data: blob: http: https:; font-src 'self' data: http: https:; media-src 'self' data: blob: http: https:; connect-src 'self'; frame-src 'self' blob: data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.md': 'text/markdown; charset=utf-8', '.webp': 'image/webp' };

const webFile = require('./http/send').createStatic((ext) => ({ 'content-type': MIME[ext] || 'application/octet-stream', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', ...(ext === '.html' ? { 'content-security-policy': CSP } : {}) }));

const handler = (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // 0) 짝이 되는 수집 서버 (서로 나눈 비밀 값으로 확인한다)
  if (S.ha.routes(req, res, url) !== S.PASS) return;
  // 1) 에이전트 · 브라우저 스크립트 · 설치 파일 (프로젝트 키로 확인한다)
  if (S.agentRoutes(req, res, url) !== S.PASS) return;
  // 2) 여기부터는 로그인이 필요하다. 권한 검사는 http-access.js 한 곳에서 한다.
  const who = S.enter(req, res, url);
  if (!who || who.ok !== true) return;
  // 3) 설정을 바꾸는 요청과 조회 요청
  if (req.method === 'POST' || req.method === 'DELETE') return S.adminRoutes(req, res, url, who.me, who.local);
  if (S.readRoutes(req, res, url, who.me) !== S.PASS) return;

  // 정적 파일 (대시보드)
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.join(WEB_DIR, rel);
  if (!file.startsWith(WEB_DIR + path.sep)) return res.writeHead(403).end();
  webFile(req, res, file);
};

// 요청 하나를 처리하다 예외가 나도 그 요청만 실패로 끝낸다
const safeHandler = (req, res) => {
  try { handler(req, res); } catch (e) {
    const badReq = e instanceof URIError || (e && e.code === 'ERR_INVALID_URL');
    if (!badReq) console.error('[수집 서버] 요청 처리 중 예외:', (e && e.stack) || e);
    try { if (!res.headersSent) res.writeHead(badReq ? 400 : 500, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: badReq ? '주소 형식이 잘못되었습니다' : '서버 오류' })); } catch {}
  }
};
const server = S.server = tlsFiles ? https.createServer(tlsFiles, safeHandler) : http.createServer(safeHandler);
// 수집 서버를 실수로 두 번 켠 경우: 두 번째 것이 살아남아 같은 저장 파일을 잠그거나 거짓 알림을 보내지 않게 바로 끝낸다.
let retry = 0;
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE' && S.ha.on() && retry++ < 6) return void setTimeout(() => server.listen(PORT, HOST), 500);
  console.error(e && e.code === 'EADDRINUSE' ? `수집 서버를 시작할 수 없습니다: ${PORT}번 포트를 다른 프로그램이 쓰고 있습니다 (수집 서버가 이미 켜져 있는지 확인하세요).` : `수집 서버를 시작할 수 없습니다: ${(e && e.message) || e}`);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`수집 서버 실행: ${SCHEME}://localhost:${PORT} (수신 주소 ${HOST}${tlsFiles ? ' · HTTPS' : ''}${auth.empty() ? ' · 계정 없음: 브라우저에서 관리자 계정을 만드세요' : ''})`);
  if (auth.empty() && (proxy.on || !['127.0.0.1', 'localhost', '::1'].includes(HOST))) console.log(`다른 컴퓨터나 도커 밖에서 처음 설정할 때 넣을 설정 코드: ${auth.setupCode()}`);
});
