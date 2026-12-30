// 수집 서버: 에이전트가 보낸 데이터를 "대상"별로 메모리에 보관하고,
// 대시보드에 SSE로 실시간 전달하며, 임계치 기반 이벤트를 만든다.
//
// 대상(target)은 모니터링하는 것 하나를 뜻한다. 종류는 세 가지이고,
// 에이전트가 처음 데이터를 보내는 순간 자동으로 등록된다.
//   server : 서버 에이전트가 설치된 서버 한 대
//   app    : 트레이서가 붙은 애플리케이션 하나
//   game   : 모니터링 스크립트가 들어간 게임 클라이언트 하나
//   web    : 브라우저 스크립트(browser.js)를 넣은 웹사이트 하나
//   url    : 수집 서버가 주기적으로 열어 보는 주소 하나
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.WATCHING_PORT || 7700);

// 프로젝트 키: 처음 실행할 때 만들어 collector/project.json 에 보관한다.
// 다른 서버에서 오는 데이터는 이 키가 맞아야 받는다. (이 PC 안에서 보내는 것은 키 없이 받는다)
const KEY_FILE = path.join(__dirname, 'project.json');
let project;
try {
  project = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
} catch {
  project = { name: 'default', key: 'wk_' + crypto.randomBytes(18).toString('hex') };
  fs.writeFileSync(KEY_FILE, JSON.stringify(project, null, 2));
}
// 브라우저 키: 웹페이지에 넣는 스크립트가 쓰는 키. 페이지 소스에 그대로 보이는 공개 키라서 프로젝트 키와 따로 둔다
// (이 키로는 브라우저 데이터만 보낼 수 있다).
if (!project.browserKey) {
  project.browserKey = 'wb_' + crypto.randomBytes(12).toString('hex');
  fs.writeFileSync(KEY_FILE, JSON.stringify(project, null, 2));
}
// 기본은 이 PC 안에서만 수신. 다른 서버의 에이전트를 받으려면 project.json 에 "host": "0.0.0.0" 을 넣거나
// WATCHING_HOST=0.0.0.0 으로 띄운다.
const HOST = process.env.WATCHING_HOST || project.host || '127.0.0.1';
// HTTPS: 인증서가 있으면 켠다. 켜는 방법은 셋 중 하나.
//   WATCHING_TLS_CERT · WATCHING_TLS_KEY 로 파일 경로를 직접 지정
//   project.json 에 "tls": true  (또는 WATCHING_TLS=1) → 저장 폴더의 tls/server.crt · server.key 를 쓴다 (make-cert.js 가 만든다)
const TLS_DIR = path.join(process.env.WATCHING_DATA || path.join(__dirname, 'data'), 'tls');
const TLS_WANT = !!(process.env.WATCHING_TLS_CERT || process.env.WATCHING_TLS === '1' || project.tls);
const TLS_CERT = process.env.WATCHING_TLS_CERT || path.join(TLS_DIR, 'server.crt');
const TLS_KEY = process.env.WATCHING_TLS_KEY || path.join(TLS_DIR, 'server.key');
let tlsFiles = null;
if (TLS_WANT) {
  try {
    tlsFiles = { cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) };
  } catch (e) {
    console.error(`HTTPS 를 켜라고 했지만 인증서를 읽을 수 없습니다 (${e.message}). 먼저 "node collector/make-cert.js" 를 실행하세요.`);
    process.exit(1);
  }
}
const SCHEME = tlsFiles ? 'https' : 'http';
// 자체 서명 인증서인지와, 설치할 때 인증서가 바뀌지 않았는지 확인할 값 (인증서 파일의 SHA-256)
let tlsInfo = {};
if (tlsFiles) {
  try {
    const x = new (require('node:crypto').X509Certificate)(tlsFiles.cert);
    tlsInfo = { selfSigned: x.issuer === x.subject, caSha256: require('node:crypto').createHash('sha256').update(tlsFiles.cert).digest('hex') };
  } catch {}
}
// 같은 PC 에서 직접 온 요청만 "이 PC" 로 본다. 같은 PC 의 프록시(nginx 등)를 거친 요청은 밖에서 온 것일 수 있으므로 키 · 로그인 검사를 건너뛰지 않는다.
const viaProxy = (req) => !!(req.headers['x-forwarded-for'] || req.headers.forwarded || req.headers['x-real-ip'] || req.headers.via);
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !viaProxy(req);
// 화면의 자바스크립트 객체에서 특별한 뜻을 갖는 이름(constructor, __proto__ …)은 대상 이름으로 받지 않는다
const badName = (n) => typeof n !== 'string' || !n || n in Object.prototype;
// 에이전트가 보낸 수치 묶음을 믿을 수 있는 모양으로 다듬는다: 글자가 올 자리(strKeys)가 아닌 곳의 글자는 숫자로 바꾸고, 바꿀 수 없으면 버린다.
// (숫자 자리에 넣은 HTML 이 화면에 그대로 들어가지 않게 한다. soft 면 글자를 남기되 < > 를 지운다.)
const STR_KEYS = new Set(['type', 'agent', 'os', 'name', 'host', 'release', 'arch', 'cpuModel', 'ips', 'cmds', 'cmd', 'mount', 'fs', 'kernel', 'user', 'model', 'dev', 'id', 'version', 'distro', 'driver', 'kind', 'state', 'vendor', 'runtime', 'gc']);
function strict(v, soft, okStr, depth = 0) {
  if (v == null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') { if (okStr) return v.slice(0, 4000); if (soft) return v.replace(/[<>]/g, '').slice(0, 2000); const n = v.trim() === '' ? NaN : Number(v); return Number.isFinite(n) ? n : null; }
  if (depth > 6 || typeof v !== 'object') return null;
  if (Array.isArray(v)) return v.slice(0, 3000).map((x) => strict(x, soft, okStr, depth + 1));
  const out = {};
  for (const k of Object.keys(v).slice(0, 3000)) { const kk = k.replace(/[<>"'`&]/g, '').slice(0, 200); if (!kk || kk in Object.prototype) continue; out[kk] = strict(v[k], soft, okStr || STR_KEYS.has(k), depth + 1); }
  return out;
}
// 요청 기록에서 숫자여야 하는 값들
const NUM_KEYS = ['rows', 'status', 'count', 'n', 'size', 'bytes', 'port', 'pid', 'line', 'col', 'ms', 'cpu', 'depth', 'calls', 'affected', 'retries', 'elapsed', 'start', 'end', 'el', 'off', 'sqlTime', 'sqlCount', 'apiTime'];
function numKeys(o) { if (o && typeof o === 'object') for (const k of NUM_KEYS) if (o[k] != null && typeof o[k] !== 'number') { const n = Number(o[k]); if (typeof o[k] !== 'object' && Number.isFinite(n)) o[k] = n; else delete o[k]; } return o; }
// ---------- 프로젝트(고객사 · 팀별 묶음) ----------
// 기본 프로젝트(project.json 의 키) 말고도 프로젝트를 더 만들 수 있다. 추가 프로젝트의 키는 해시로만 저장하고, 그 키로 들어온 대상에 프로젝트 꼬리표를 붙인다.
let extraProjects = null; // 저장소가 준비된 뒤에 읽는다
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function projectOfKey(given) {
  const g = Buffer.from(String(given || '')), want = Buffer.from(project.key);
  if (g.length === want.length && crypto.timingSafeEqual(g, want)) return 'default';
  if (!extraProjects || !g.length) return null;
  const h = sha256(g);
  const p = extraProjects.find((x) => x.hash === h);
  return p ? p.id : null;
}
function keyOk(req) { return !!projectOfKey(req.headers['x-watching-key']); }
let ingestKeyed = false; // 프로젝트 키를 달고 온 묶음인가 (같은 PC 의 키 없는 에이전트는 어느 프로젝트의 대상에도 보낼 수 있다)
// 다른 프로젝트가 이미 쓰는 이름인가 (서로의 데이터가 섞이거나 이름을 빼앗기지 않게)
const foreign = (kind, name) => { if (!ingestKeyed) return false; const t = targets.get(`${kind}:${name}`); return !!t && (t.project || 'default') !== (ingestProject || 'default'); };
let ingestProject = null; // 지금 받고 있는 묶음이 어느 프로젝트 키로 왔는지 (touch 가 새 대상에 붙인다)
let projTags = {}; // '종류:이름' → 프로젝트 (다시 켜도 남게 저장한다)
let projTagTimer = null;
function setProj(t, id) {
  if (id) { t.project = id; projTags[`${t.kind}:${t.name}`] = id; } else { t.project = ''; delete projTags[`${t.kind}:${t.name}`]; }
  if (!projTagTimer) projTagTimer = setTimeout(() => { projTagTimer = null; storage.setSetting('targetProjects', projTags); }, 2000);
}
const RETENTION_MS = 10 * 60 * 1000; // 최근 10분 보관
const WEB_DIR = path.join(__dirname, '..', 'web');
const storage = require('./storage');
const auth = require('./auth')(storage, { secure: !!tlsFiles, port: PORT }); // 디스크 저장 (메모리에는 최근 10분만 두고, 그 이전은 여기서 읽는다)

// ---------- 저장소 (메모리, 대상별) ----------
const targets = new Map(); // "종류:이름" -> {kind, name, first, last, os}
const servers = new Map(); // 이름 -> {samples: [], procs: {t, list}}
const apps = new Map(); // 이름 -> {tx: [], stats: [], active: {t, list}, buckets: Map}
const games = new Map(); // 이름 -> {series, frames, spikes, logs, spans, notes, lowFps}
const txById = new Map();
const restoredTraces = []; // 다시 켰을 때 디스크에서 되살린 요청의 추적 번호
const urlChecks = new Map(); // URL 이름 -> [{t, ms, status, ok, error}]
const events = []; // {id, t, level, title, detail, target}

const newServer = () => ({ samples: [], procs: { t: 0, list: [] } });
const newApp = () => ({ tx: [], stats: [], active: { t: 0, list: [] }, buckets: new Map() });
const newGame = () => ({ series: [], frames: [], spikes: [], logs: [], spans: [], notes: [], lowFps: 0 });
function getOr(map, name, make) {
  let v = map.get(name);
  if (!v) map.set(name, (v = make()));
  return v;
}

// 에이전트가 데이터를 보낼 때마다 호출: 처음 보는 대상이면 등록하고 대시보드에 알린다.
function touch(kind, name, extra) {
  const key = `${kind}:${name}`;
  let t = targets.get(key);
  if (badName(name)) return { kind, name, first: 0, last: 0 }; // 등록하지 않는다
  if (!t) {
    t = { kind, name, first: Date.now(), last: 0 };
    targets.set(key, t);
    if (ingestProject && ingestProject !== 'default') setProj(t, ingestProject);
    Object.assign(t, extra);
    t.last = Date.now();
    broadcast('target', t);
    return t;
  }
  Object.assign(t, extra);
  t.last = Date.now();
  return t;
}

function prune() {
  const cut = Date.now() - RETENTION_MS;
  for (const list of urlChecks.values()) while (list.length && list[0].t < cut) list.shift();
  for (const s of servers.values()) while (s.samples.length && s.samples[0].t < cut) s.samples.shift();
  for (const a of apps.values()) {
    while (a.stats.length && a.stats[0].t < cut) a.stats.shift();
    while (a.tx.length && a.tx[0].end < cut) txById.delete(a.tx.shift().id);
  }
  for (const g of games.values()) {
    while (g.series.length && g.series[0].t < cut) g.series.shift();
    let n = 0;
    while (n < g.frames.length && g.frames[n][0] < cut) n++;
    if (n) g.frames.splice(0, n);
    for (const k of ['spikes', 'logs', 'spans', 'notes']) if (g[k].length > 300) g[k].splice(0, g[k].length - 300);
  }
}

// ---------- 재시작 복구: 디스크에 남은 최근 10분을 메모리로 되살린다 ----------
{
  const r = storage.loadRecent(Date.now() - RETENTION_MS);
  for (const t of r.targets) if (!badName(t.name)) targets.set(`${t.kind}:${t.name}`, { kind: t.kind, name: t.name, first: t.first, last: t.last, os: t.os || undefined, host: t.host || undefined });
  events.push(...r.events);
  for (const m of r.samples) getOr(servers, m.agent, newServer).samples.push(m);
  for (const st of r.stats) getOr(apps, st.name, newApp).stats.push({ t: st.t, tps: st.tps, avg: st.avg, err: st.err, active: st.active });
  for (const { name, x } of r.tx) {
    getOr(apps, name, newApp).tx.push(x);
    txById.set(x.id, x);
    if (x && typeof x.trace === 'string' && x.trace.length === 32) restoredTraces.push([x.trace, x.id]);
  }
  for (const { name, sec } of r.series) getOr(games, name, newGame).series.push(sec);
  for (const k of ['spikes', 'logs', 'spans', 'notes']) for (const { name, item } of r[k]) getOr(games, name, newGame)[k].push(item);
  for (const { name, c } of r.urlChecks) getOr(urlChecks, name, () => []).push(c);
  const n = r.samples.length + r.stats.length + r.tx.length + r.series.length;
  if (n) console.log(`저장소에서 최근 10분 복구: 서버 지표 ${r.samples.length} · 트랜잭션 ${r.tx.length} · 이벤트 ${r.events.length}`);
}

// ---------- SSE ----------
const clients = new Set();
// ---------- 대상별 권한: 계정의 scope 가 비어 있으면 전체, 아니면 적힌 대상만 ----------
const scoped = (me) => !!(me && me.role !== 'admin' && me.scope && me.scope.length);
// scope 에는 대상('app:shop-api'), 종류 전체('server:*'), 프로젝트 전체('project:<id>') 를 적을 수 있다
const can = (me, kind, name) => { if (!scoped(me)) return true; if (me.scope.includes(`${kind}:${name}`) || me.scope.includes(`${kind}:*`)) return true; const t = targets.get(`${kind}:${name}`); return !!t && me.scope.includes(`project:${t.project || 'default'}`); };
const EVENT_KIND = { server: 'server', procs: 'server', stat: 'app', tx: 'app', active: 'app', topology: 'app', game: 'game', url: 'url', web: 'web', db: 'db', net: 'net' };
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    if (scoped(res.me)) {
      const d = data || {};
      const tg = event === 'event' ? d.target : event === 'target' || event === 'target-gone' ? d : { kind: EVENT_KIND[event], name: d.agent || d.name };
      if (!tg || !tg.kind || !can(res.me, tg.kind, tg.name)) continue; // 모르는 종류는 보내지 않는다
    }
    res.write(msg);
  }
}

// 분포도에 그릴 최소 정보만 보낸다 (상세는 클릭 시 조회).
const txPoint = (x) => [x.id, x.end, x.elapsed, x.error ? 1 : 0, x.service, x.sqlTime, x.apiTime];

// ---------- 설정: 알림 기준과 URL 목록 (화면에서 바꾸고, 디스크에 저장한다) ----------
// for = 지속 시간(초). 조건이 이 시간 동안 계속될 때만 알린다 (0 = 바로).
const DEFAULT_RULES = {
  server: { cpu: { on: true, value: 85, for: 6 }, mem: { on: true, value: 92, for: 0 }, disk: { on: true, value: 95, for: 0 }, gpu: { on: false, value: 95, for: 6 }, gpuMem: { on: true, value: 95, for: 0 }, gpuTemp: { on: true, value: 85, for: 0 } },
  app: { errRate: { on: true, value: 8, for: 0 }, slow: { on: true, value: 1500, for: 0 }, active: { on: true, value: 40, for: 0 } },
  game: { fps: { on: true, value: 30 } },
  url: { fail: { on: true, value: 2 } },
  web: { jsErr: { on: true, value: 5, for: 0 }, load: { on: true, value: 4000, for: 0 }, ajaxFail: { on: true, value: 20, for: 0 } },
  silent: { on: true, value: 15 },
  overrides: {}, // 대상별 기준: "server:이름" 또는 "app:이름" -> { 항목: {on, value, for} }
  webhook: { url: '', levels: ['critical', 'serious', 'warning', 'ok'] },
  mail: { host: '', port: 587, secure: 'starttls', user: '', pass: '', from: '', to: '' },
  // repeat: 문제가 풀리지 않으면 몇 분마다 다시 알릴지 (0 = 다시 알리지 않음). routes: 대상별 받는 사람 [{ target: 'server:이름' | 'server:*', to, only }]
  notify: { repeat: 0, routes: [] },
};
const oneLine = (v, max) => String(v == null ? '' : v).replace(/[\r\n]/g, '').trim().slice(0, max);
// 저장된 값 위에 기본값의 틀을 씌운다 (모르는 항목은 버리고, 숫자가 아닌 값은 기본값으로)
// keepPass: 화면은 비밀번호를 받지 못하므로, 비워서 보내면 저장된 것을 유지한다
function mergeRules(saved, keepPass) {
  const out = JSON.parse(JSON.stringify(DEFAULT_RULES));
  const take = (dst, src) => {
    if (!src || typeof src !== 'object') return dst;
    if (typeof src.on === 'boolean') dst.on = src.on;
    if (Number.isFinite(Number(src.value)) && Number(src.value) >= 0) dst.value = Number(src.value);
    if ('for' in dst && Number.isFinite(Number(src.for))) dst.for = Math.min(3600, Math.max(0, Math.round(Number(src.for))));
    return dst;
  };
  if (!saved) return out;
  for (const g of ['server', 'app', 'game', 'url', 'web']) for (const k of Object.keys(out[g])) take(out[g][k], saved[g] && saved[g][k]);
  take(out.silent, saved.silent);
  if (out.silent.value < 5) out.silent.value = 5;
  for (const [key, o] of Object.entries(saved.overrides || {}).slice(0, 500)) {
    const g = key.split(':')[0];
    if (!['server', 'app', 'web'].includes(g) || !o || typeof o !== 'object') continue;
    const ov = {};
    for (const k of Object.keys(DEFAULT_RULES[g])) if (o[k]) ov[k] = take({ ...DEFAULT_RULES[g][k] }, o[k]);
    if (Object.keys(ov).length) out.overrides[key.slice(0, 100)] = ov;
  }
  if (saved.notify && typeof saved.notify === 'object') {
    const rp = Math.round(Number(saved.notify.repeat)) || 0;
    out.notify.repeat = rp >= 1 ? Math.min(1440, rp) : 0;
    for (const r of (Array.isArray(saved.notify.routes) ? saved.notify.routes : []).slice(0, 30)) {
      if (!r || typeof r !== 'object') continue;
      const target = oneLine(r.target, 120), to = mailAddrs(oneLine(r.to, 400)).join(', ');
      if (/^(server|net|app|db|web|url|game):.+/.test(target) && to) out.notify.routes.push({ target, to, only: !!r.only });
    }
  }
  if (saved.webhook) {
    const u = String(saved.webhook.url || '').trim();
    out.webhook.url = /^https?:\/\//i.test(u) ? u.slice(0, 500) : '';
    if (Array.isArray(saved.webhook.levels)) out.webhook.levels = out.webhook.levels.filter((l) => saved.webhook.levels.includes(l));
  }
  if (saved.mail) {
    const m = saved.mail;
    out.mail = {
      host: oneLine(m.host, 200),
      port: Number.isInteger(Number(m.port)) && Number(m.port) > 0 && Number(m.port) < 65536 ? Number(m.port) : 587,
      secure: ['starttls', 'tls', 'none'].includes(m.secure) ? m.secure : 'starttls',
      user: oneLine(m.user, 200),
      pass: typeof m.pass === 'string' && m.pass ? m.pass.slice(0, 500) : keepPass || '',
      from: oneLine(m.from, 200),
      to: oneLine(m.to, 500),
    };
  }
  return out;
}
// 화면으로 내보낼 때는 비밀번호를 빼고, 저장돼 있는지만 알려 준다
const publicRules = () => ({ ...rules, mail: { ...rules.mail, pass: '', hasPass: !!rules.mail.pass } });
// 대상에 따로 정한 기준이 있으면 그것을, 없으면 전체 기준을 쓴다
const ruleOf = (kind, name, k) => (rules.overrides[`${kind}:${name}`] || {})[k] || rules[kind][k];
// 조건이 지속 시간만큼 이어졌는지 (끊기면 처음부터 다시 센다)
const heldSince = new Map();
function held(key, on, forSec) {
  if (!on) { heldSince.delete(key); return false; }
  if (!heldSince.has(key)) heldSince.set(key, Date.now());
  return Date.now() - heldSince.get(key) >= (forSec || 0) * 1000 - 500;
}
let rules = mergeRules(storage.getSetting('rules'));
// ---------- 프로세스 · 포트 감시 ----------
// 에이전트가 10초마다 보내는 "실행 중인 프로그램 이름"과 "열려 있는 포트"에 감시 대상이 있는지 본다 (에이전트 쪽 설정 불필요)
let watches = storage.getSetting('watches') || []; // [{id, server, kind: 'proc'|'port', value}]
const procKey = (s) => String(s).toLowerCase().replace(/\.exe$/, '');
function watchHit(w, p) {
  if (w.kind === 'port') return Array.isArray(p.ports) ? p.ports.includes(Number(w.value)) : null;
  if (!p.names) return null; // 판단할 정보가 없음 (오래된 에이전트)
  const key = procKey(w.value);
  if (Object.keys(p.names).some((n) => procKey(n) === key)) return true;
  return (p.cmds || []).some((c) => c.toLowerCase().includes(String(w.value).toLowerCase()));
}
function checkWatches(server) {
  const sv = servers.get(server);
  if (!sv) return;
  for (const w of watches) {
    if (w.server !== server) continue;
    const hit = watchHit(w, sv.procs);
    if (hit === null) continue;
    setAlert(`watch:${w.id}`, !hit, 'critical', w.kind === 'proc' ? `프로세스 중지됨 (${w.value})` : `포트 닫힘 (${w.value})`, w.kind === 'proc' ? '이 이름으로 실행 중인 프로그램이 없습니다' : '이 포트로 접속을 받는 프로그램이 없습니다', { kind: 'server', name: server });
  }
}

let urls = storage.getSetting('urls') || []; // [{name, url, interval(초)}]

// 알림 전송: 설정한 주소로 한 줄짜리 글을 보낸다 (Slack 수신 웹훅 형식: {"text": "..."} )
const LEVEL_LABEL = { ok: '해소', warning: '주의', serious: '경고', critical: '심각' };
let webhookLast = null; // 마지막 전송 결과
async function sendWebhook(url, text) {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(5000) });
    return { t: Date.now(), ok: r.ok, status: r.status };
  } catch (e) {
    return { t: Date.now(), ok: false, error: e.name === 'TimeoutError' ? '시간 초과(5초)' : (e.cause && e.cause.code) || e.message };
  }
}
// 메일: 외부 라이브러리 없이 SMTP 로 직접 보낸다 (STARTTLS · TLS · 암호화 없음, 로그인은 AUTH LOGIN)
const net = require('node:net');
const tls = require('node:tls');
const { buildMail } = require('./mail-template');
const DASH_URL = `${SCHEME}://${['0.0.0.0', '::'].includes(HOST) ? 'localhost' : HOST}:${PORT}`;
let mailLast = null;
// (function 선언이라 위쪽의 설정 읽기에서도 쓸 수 있다 — 저장된 '대상별 받는 사람'이 있으면 시작할 때 바로 불린다)
function mailAddrs(v) { return String(v || '').split(/[,;\s]+/).filter((a) => /^[^@\s<>]+@[^@\s<>]+$/.test(a)); }
// html 을 주면 "일반 글 + HTML" 두 벌을 함께 보낸다 (HTML을 못 여는 메일 프로그램은 일반 글을 보여 준다)
function sendMail(m, subject, text, html) {
  return new Promise((resolve) => {
    const to = mailAddrs(m.to);
    const from = mailAddrs(m.from)[0] || mailAddrs(m.user)[0];
    if (!m.host) return resolve({ t: Date.now(), ok: false, error: '메일 서버 주소가 없습니다' });
    if (!from) return resolve({ t: Date.now(), ok: false, error: '보내는 주소가 올바르지 않습니다' });
    if (!to.length) return resolve({ t: Date.now(), ok: false, error: '받는 주소가 올바르지 않습니다' });
    let sock;
    let buf = '';
    let waiter = null;
    let done = false;
    const finish = (ok, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve({ t: Date.now(), ok, error });
    };
    const timer = setTimeout(() => finish(false, '시간 초과(15초)'), 15000);
    const onData = (d) => {
      buf += d;
      // 응답의 마지막 줄은 "숫자3자리 + 공백"으로 시작한다
      const lines = buf.split('\r\n');
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          const reply = lines.slice(0, i + 1).join('\n');
          buf = lines.slice(i + 1).join('\r\n');
          const w = waiter;
          waiter = null;
          if (w) w(reply);
          return;
        }
      }
    };
    const wire = (so) => { sock = so; so.setEncoding('utf8'); so.on('data', onData); so.on('error', (e) => finish(false, e.code || e.message)); so.on('close', () => finish(false, '연결이 끊겼습니다')); };
    const read = () => new Promise((r) => { waiter = r; });
    const cmd = async (line, expect) => {
      if (line != null) sock.write(line + '\r\n');
      const reply = await read();
      if (!reply.startsWith(String(expect))) throw new Error(reply.split('\n').pop().slice(0, 200));
      return reply;
    };
    const b64 = (v) => Buffer.from(String(v), 'utf8').toString('base64');
    const run = async () => {
      await cmd(null, 220);
      let hello = await cmd('EHLO watching', 250);
      if (m.secure === 'starttls') {
        if (!/STARTTLS/i.test(hello)) throw new Error('이 서버는 STARTTLS 를 지원하지 않습니다');
        await cmd('STARTTLS', 220);
        const plain = sock;
        plain.removeAllListeners('data');
        plain.removeAllListeners('close');
        await new Promise((ok, no) => { const sec = tls.connect({ socket: plain, servername: m.host }, ok); sec.once('error', no); wire(sec); });
        hello = await cmd('EHLO watching', 250);
      }
      if (m.user) {
        if (m.secure === 'none' && !['127.0.0.1', 'localhost', '::1'].includes(m.host)) throw new Error('암호화 없이는 비밀번호를 보내지 않습니다 (보안 방식을 바꾸세요)');
        await cmd('AUTH LOGIN', 334);
        await cmd(b64(m.user), 334);
        // 구글 앱 비밀번호는 "abcd efgh ijkl mnop"처럼 띄어서 보여 주므로, 그대로 붙여 넣어도 되게 공백을 뺀다
        const pass = /(gmail|google)\./i.test(m.host) ? String(m.pass).replace(/\s+/g, '') : m.pass;
        try {
          await cmd(b64(pass), 235);
        } catch (e) {
          throw new Error(/^535/.test(e.message) ? `메일 서버가 계정 또는 비밀번호를 거부했습니다${/(gmail|google)\./i.test(m.host) ? ' — Gmail은 평소 비밀번호가 아니라 16자리 "앱 비밀번호"를 넣어야 합니다' : ''} (${e.message.slice(0, 40)})` : e.message);
        }
      }
      await cmd(`MAIL FROM:<${from}>`, 250);
      for (const a of to) await cmd(`RCPT TO:<${a}>`, 25);
      await cmd('DATA', 354);
      const part = (type, v) => [`Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', b64(v).replace(/(.{76})/g, '$1\r\n')].join('\r\n');
      const bound = 'watching-' + Date.now().toString(36) + Math.random().toString(36).slice(2);
      const head = [`From: Watching <${from}>`, `To: ${to.join(', ')}`, `Subject: =?UTF-8?B?${b64(oneLine(subject, 150))}?=`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0'];
      const msg = html
        ? [...head, `Content-Type: multipart/alternative; boundary="${bound}"`, '', `--${bound}`, part('text/plain', text), `--${bound}`, part('text/html', html), `--${bound}--`].join('\r\n')
        : [...head, part('text/plain', text)].join('\r\n');
      await cmd(msg + '\r\n.', 250);
      sock.write('QUIT\r\n');
      finish(true);
    };
    try {
      wire(m.secure === 'tls' ? tls.connect({ host: m.host, port: m.port, servername: m.host }) : net.connect({ host: m.host, port: m.port }));
    } catch (e) {
      return finish(false, e.message);
    }
    run().catch((e) => finish(false, e.message));
  });
}
// 알림이 몰릴 때 메일이 쏟아지지 않게, 5초 동안 모아서 한 통으로 보낸다
let mailQueue = [];
let mailTimer = null;
// 이 알림을 받을 사람: 기본 받는 주소 + 그 대상에 따로 정한 사람 (only 면 그 사람에게만)
function mailTo(ev) {
  const key = ev.target ? `${ev.target.kind}:${ev.target.name}` : '';
  const hit = (rules.notify.routes || []).filter((r) => key && (r.target === key || r.target === `${ev.target.kind}:*`));
  const base = hit.some((r) => r.only) ? [] : mailAddrs(rules.mail.to);
  return [...new Set([...base, ...hit.flatMap((r) => mailAddrs(r.to))])].sort();
}
function queueMail(ev) {
  const to = mailTo(ev);
  if (!to.length) return;
  mailQueue.push({ ev, to: to.join(', ') });
  if (mailTimer) return;
  mailTimer = setTimeout(() => {
    const all = mailQueue;
    mailQueue = [];
    mailTimer = null;
    // 받는 사람이 같은 알림끼리 한 통으로 묶는다
    const groups = new Map();
    for (const q of all) groups.set(q.to, [...(groups.get(q.to) || []), q.ev]);
    for (const [to, list] of groups) {
      const mail = buildMail(list.slice(0, 30), { dashUrl: DASH_URL });
      sendMail({ ...rules.mail, to }, mail.subject, mail.text, mail.html).then((r) => {
        if (!r.ok && (!mailLast || mailLast.ok)) console.error(`메일 전송 실패: ${r.error}`);
        mailLast = r;
      });
    }
  }, 5000);
}
function notify(ev) {
  const w = rules.webhook;
  if (!w.levels.includes(ev.level)) return;
  const text = `[Watching · ${LEVEL_LABEL[ev.level] || ev.level}] ${ev.target ? ev.target.name + ' · ' : ''}${ev.title}${ev.detail ? ' — ' + ev.detail : ''}`;
  if (rules.mail.host) queueMail(ev);
  if (!w.url) return;
  sendWebhook(w.url, text).then((r) => {
    if (!r.ok && (!webhookLast || webhookLast.ok)) console.error(`알림 전송 실패: ${r.error || 'HTTP ' + r.status}`);
    webhookLast = r;
  });
}

// ---------- 이벤트(알림) ----------
let eventSeq = storage.maxEventId();
function pushEvent(level, title, detail, target) {
  const ev = { id: ++eventSeq, t: Date.now(), level, title, detail, target };
  events.push(ev);
  storage.event(ev);
  notify(ev);
  if (events.length > 300) events.shift();
  broadcast('event', ev);
}
// 상태가 바뀔 때만(발생 ↔ 해소) 이벤트를 남긴다.
const alertState = new Map();
// 수집 서버가 꺼져 있던 동안의 판단:
//  · 수집 서버가 꺼지기 전에 이미 끊겨 있던 대상 → "이미 알린 것"으로 둔다 (켤 때마다 같은 알림이 다시 쏟아지지 않게). 데이터가 다시 오면 해소로 기록된다.
//  · 수집 서버가 꺼질 때까지 살아 있던 대상 → 켠 뒤 정해 둔 시간 안에 돌아오지 않으면 "응답 없음"으로 알린다 (꺼져 있는 사이에 죽은 서버를 놓치지 않게).
const START_AT = Date.now();
const aliveUntil = Math.max(Number(storage.getSetting('aliveAt')) || 0, ...[...targets.values()].map((t) => t.last || 0)); // 수집 서버가 마지막으로 살아 있던 때
for (const t of targets.values()) if (t.kind !== 'url' && t.kind !== 'web' && t.last && aliveUntil - t.last > 60000) alertState.set(`alive:${t.kind}:${t.name}`, true);
setInterval(() => storage.setSetting('aliveAt', Date.now()), 20000).unref();
const firing = new Map(); // 지금 이어지고 있는 알림: key → { level, title, detail, target, since, last }
function setAlert(key, on, level, title, detail, target) {
  if (on && firing.has(key)) { const f = firing.get(key); f.detail = detail; f.level = level; } // 다시 알릴 때 최신 수치를 쓴다
  if (on === (alertState.get(key) || false)) return;
  alertState.set(key, on);
  if (on) firing.set(key, { level, title, detail, target, since: Date.now(), last: Date.now() }); else firing.delete(key);
  pushEvent(on ? level : 'ok', on ? title : `${title} 해소`, detail, target);
}

// 다시 알리기: 문제가 풀리지 않은 채 정해 둔 시간이 지나면 한 번 더 보낸다 (알림 기록에는 남기지 않고 전송만)
setInterval(() => {
  const every = (rules.notify.repeat || 0) * 60000;
  if (!every) return;
  const now = Date.now();
  for (const [k, f] of firing) {
    if (f.target && f.target.kind && !targets.has(`${f.target.kind}:${f.target.name}`)) { firing.delete(k); alertState.delete(k); continue; } // 지운 대상의 알림은 다시 보내지 않는다
    if (now - f.last < every) continue;
    f.last = now;
    notify({ t: now, level: f.level, title: `${f.title} (${Math.round((now - f.since) / 60000)}분째 계속)`, detail: f.detail, target: f.target, repeat: true });
  }
}, 20000);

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
const anomaly = require('./anomaly')({ storage, setAlert, targets });
const otel = require('./otel')({ ingest: (m) => ingest(m) });
let otelMore; // 로그 모듈이 만들어진 뒤에 채운다

// ---------- 보고서 · 사용자 지정 대시보드 ----------
const report = require('./report')({ storage, targets });
const sendReport = (title, from, to) => {
  const m = report.mail(report.build(from, to), title, DASH_URL);
  return sendMail(rules.mail, m.subject, m.text, m.html);
};
setInterval(() => {
  for (const d of report.due(Date.now())) sendReport(d.title, d.from, d.to).then((r) => { if (!r.ok) console.error('보고서 메일 전송 실패: ' + r.error); });
}, 60000).unref();

// ---------- 감사 기록 · 사용량 ----------
const ops = require('./ops')({ storage });
const USAGE_KIND = { server: 'server', procs: 'server', log: 'server', app: 'app', diag: 'app', db: 'db', 'db-result': 'db', game: 'game', snmp: 'net' };

// ---------- 로그 ----------
const traceRoot = new Map(restoredTraces);
const autoDiagAt = new Map(); // 대상 → 자동 프로파일을 마지막으로 받은 시각 // 추적 번호 → 그 요청의 번호 (로그 줄을 요청과 잇는 데 쓴다)
const logs = require('./logs')({ storage, setAlert, txFind: (tok) => (tok.length === 12 ? (txById.has(tok) ? tok : null) : traceRoot.get(tok) || null) });
const releases = require('./releases')({ storage });
otelMore = require('./otel-more')({ storage, logs, touch, skip: (name) => badName(name) || foreign('app', name), txOf: otel.txOf });

// ---------- 데이터베이스 ----------
const dbmon = require('./dbmon')({ storage, touch, broadcast, setAlert, held, pushEvent, checkCustom });
for (const n of dbmon.names()) if (!targets.has(`db:${n}`)) targets.set(`db:${n}`, { kind: 'db', name: n, first: Date.now(), last: 0 });
const netmon = require('./netmon')({ storage, touch, broadcast, setAlert });
for (const n of netmon.names()) if (!targets.has(`net:${n}`)) targets.set(`net:${n}`, { kind: 'net', name: n, first: Date.now(), last: 0 });

// ---------- 브라우저 ----------
const sourcemaps = require('./sourcemap')({ storage });
// 브라우저 키를 쓸 수 있는 사이트 주소 (비어 있으면 어디서든 받는다), 사이트별 이동 경로 단계
let webOrigins = storage.getSetting('webOrigins') || [];
extraProjects = (storage.getSetting('projects') || []).filter((p) => p && p.id && p.hash);
projTags = storage.getSetting('targetProjects') || {};
let webFunnels = storage.getSetting('webFunnels') || {};
// 사이트마다 이동 경로(퍼널)를 여러 개 둘 수 있다: { 사이트: [{ name, steps }] }. 예전에 저장한 것(단계 목록 하나)은 '기본'이라는 이름으로 읽는다.
const funnelsOf = (app) => { const v = webFunnels[app]; if (!Array.isArray(v) || !v.length) return []; return v[0] && Array.isArray(v[0].steps) ? v : [{ name: '기본', steps: v }]; };
const cleanOrigins = (list) => [...new Set((Array.isArray(list) ? list : []).map((s) => String(s).trim().toLowerCase().replace(/\/+$/, '')).filter((s) => /^(https?:\/\/)?(\*\.)?[a-z0-9.-]{1,100}(:\d{1,5})?$/.test(s)))].slice(0, 30);
const cleanSteps = (list) => (Array.isArray(list) ? list : []).map((s) => ({ k: ['page', 'custom', 'click'].includes(s && s.k) ? s.k : 'page', v: String((s && s.v) || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120) })).filter((s) => s.v).slice(0, 8);
// 접속 지역: 방문자 IP 를 나라로 바꾼다 (IP 는 저장하지 않는다). 수집 서버 앞에 프록시 · 로드밸런서가 있으면 WATCHING_TRUST_PROXY=1 로 X-Forwarded-For 를 믿게 한다.
const geo = require('./geo')({ dataDir: process.env.WATCHING_DATA || path.join(__dirname, 'data') });
const TRUST_PROXY = process.env.WATCHING_TRUST_PROXY === '1' || project.trustProxy === true;
const clientIp = (req) => { const f = TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : ''; return f || req.socket.remoteAddress || ''; };
const rum = require('./rum')({ whereIs: (req) => geo.lookup(clientIp(req)), storage, key: project.browserKey, touch, broadcast, setAlert, ruleOf, held, sm: sourcemaps, originList: () => webOrigins, usage: (k, n, b) => ops.usage(k, n, b) });
// 방문자가 없는 동안 다시 떠도 목록에서 사라지지 않게, 기록이 남아 있는 사이트는 대상으로 올려 둔다
for (const a of storage.rumApps()) if (!targets.has(`web:${a.name}`)) targets.set(`web:${a.name}`, { kind: 'web', name: a.name, first: a.first, last: a.last });
// 되살린 대상에 프로젝트 꼬리표를 다시 붙인다 (지워진 프로젝트의 것은 버린다)
for (const [k, id] of Object.entries(projTags)) { const t = targets.get(k); if (t && extraProjects.some((p) => p.id === id)) t.project = id; else if (!extraProjects.some((p) => p.id === id)) delete projTags[k]; }
setInterval(() => rum.tick(), 5000);

// ---------- 직접 만든 알림 조건 ----------
// 기본 항목(위의 rules)으로 부족할 때, 지표·방향·기준값·지속 시간·등급을 골라 만든 조건
const CUSTOM_METRICS = { server: ['cpu', 'mem', 'disk', 'rx', 'tx', 'procs', 'gpu', 'gpuTemp', 'ioUtil', 'inode'], app: ['tps', 'avg', 'errRate', 'errs', 'active', 'heapMb', 'heapPct', 'lag', 'gcMs', 'threads', 'poolUse', 'poolWait'] };
const METRIC_LABEL = { ioUtil: '디스크가 바쁜 정도', inode: '파일 개수 한도(inode) 사용률', cpu: 'CPU 사용률', mem: '메모리 사용률', disk: '디스크 사용률', rx: '네트워크 수신', tx: '네트워크 송신', procs: '실행 중인 프로그램 수', gpu: 'GPU 사용률', gpuTemp: 'GPU 온도', tps: '초당 처리량', avg: '평균 응답시간', errRate: '에러율', errs: '실패한 요청 수', active: '처리 중인 요청', heapMb: '힙 메모리 사용량', heapPct: '힙 메모리 사용률', lag: '이벤트 루프 지연', gcMs: 'GC 에 쓴 시간', threads: '스레드 수', poolUse: 'DB 커넥션 풀 사용률', poolWait: 'DB 커넥션 대기 시간' };
const METRIC_UNIT = { ioUtil: '%', inode: '%', cpu: '%', mem: '%', disk: '%', rx: 'KB/s', tx: 'KB/s', procs: '개', gpu: '%', gpuTemp: '℃', tps: '건/초', avg: 'ms', errRate: '%', errs: '건', active: '건', heapMb: 'MB', heapPct: '%', lag: 'ms', gcMs: 'ms/초', threads: '개', poolUse: '%', poolWait: 'ms' };
const cleanCustom = (list) =>
  (Array.isArray(list) ? list : [])
    .filter((r) => r && CUSTOM_METRICS[r.kind] && CUSTOM_METRICS[r.kind].includes(r.metric) && isFinite(Number(r.value)))
    .slice(0, 50)
    .map((r) => ({
      id: typeof r.id === 'string' && /^[a-f0-9]{10}$/.test(r.id) ? r.id : crypto.randomBytes(5).toString('hex'),
      name: String(r.name || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60) || METRIC_LABEL[r.metric],
      kind: r.kind, target: String(r.target || '').slice(0, 100), metric: r.metric, op: r.op === '<=' ? '<=' : '>=',
      value: Number(r.value), for: Math.max(0, Math.min(3600, Math.round(Number(r.for) || 0))), level: ['warning', 'serious', 'critical'].includes(r.level) ? r.level : 'warning',
    }));
let customRules = cleanCustom(storage.getSetting('customRules'));
const customKey = (r, name) => `custom:${r.id}:${name}`;
function checkCustom(kind, name, values) {
  for (const r of customRules) {
    if (r.kind !== kind || (r.target && r.target !== name) || !(r.metric in values)) continue;
    const v = values[r.metric];
    const hit = v != null && isFinite(v) && (r.op === '<=' ? v <= r.value : v >= r.value);
    const key = customKey(r, name);
    setAlert(key, held(key, hit, r.for), r.level, r.name, `${METRIC_LABEL[r.metric]} ${v == null ? '–' : Number(v.toFixed(1))}${METRIC_UNIT[r.metric]} (기준 ${r.value}${METRIC_UNIT[r.metric]} ${r.op === '<=' ? '이하' : '이상'})`, { kind, name });
  }
}
// 조건을 지우거나 바꾸면 그 조건으로 울리던 알림은 조용히 내린다
function setCustomRules(list) {
  const next = cleanCustom(list);
  const keep = new Set(next.map((r) => JSON.stringify(r)));
  for (const r of customRules) if (!keep.has(JSON.stringify(r))) for (const k of [...alertState.keys()]) if (k.startsWith(`custom:${r.id}:`)) { alertState.delete(k); heldSince.delete(k); }
  customRules = next;
  storage.setSetting('customRules', customRules);
}
const customState = () => customRules.map((r) => ({ ...r, firing: [...alertState].filter(([k, on]) => on && k.startsWith(`custom:${r.id}:`)).map(([k]) => k.slice(`custom:${r.id}:`.length)) }));

// ---------- 서버 ----------
function checkServer(m) {
  const a = m.agent;
  const tg = { kind: 'server', name: a };
  // 항목 하나: 기준을 넘은 상태가 지속 시간만큼 이어지면 알린다
  const check = (k, value, level, title, detail, sub = '') => {
    const r = ruleOf('server', a, k);
    setAlert(`${k}:${a}${sub}`, held(`${k}:${a}${sub}`, r.on && value >= r.value, r.for), level, title, detail, tg);
  };
  check('cpu', m.cpu, 'warning', 'CPU 사용률 높음', `${m.cpu.toFixed(0)}%`);
  const memPct = (m.memUsed / m.memTotal) * 100;
  check('mem', memPct, 'warning', '메모리 사용률 높음', `${memPct.toFixed(0)}%`);
  // GPU: 여러 장이면 가장 높은 값으로 본다
  const gpus = Array.isArray(m.gpu) ? m.gpu : [];
  if (gpus.length) {
    const util = Math.max(...gpus.map((g) => g.util || 0));
    check('gpu', util, 'warning', 'GPU 사용률 높음', `${util.toFixed(0)}%`);
    const gm = Math.max(...gpus.map((g) => (g.memTotal ? (g.memUsed / g.memTotal) * 100 : 0)));
    check('gpuMem', gm, 'warning', 'GPU 메모리 부족', `${gm.toFixed(0)}% 사용`);
    const temp = Math.max(...gpus.map((g) => g.temp || 0));
    check('gpuTemp', temp, 'serious', 'GPU 온도 높음', `${temp.toFixed(0)}℃`);
  }
  for (const d of m.disks || []) {
    const pct = (d.used / d.total) * 100;
    check('disk', pct, 'critical', `디스크 여유 공간 부족 (${d.name})`, `${pct.toFixed(0)}% 사용`, `:${d.name}`);
  }
  checkCustom('server', a, {
    cpu: m.cpu, mem: memPct, disk: (m.disks || []).length ? Math.max(...m.disks.map((d) => (d.used / d.total) * 100)) : null,
    rx: m.netRx / 1024, tx: m.netTx / 1024, procs: m.procCount != null ? m.procCount : Array.isArray(m.procs) ? m.procs.length : null,
    gpu: gpus.length ? Math.max(...gpus.map((g) => g.util || 0)) : null, gpuTemp: gpus.length ? Math.max(...gpus.map((g) => g.temp || 0)) : null,
    ioUtil: m.io ? m.io.util : null, inode: (m.disks || []).some((d) => d.inodes) ? Math.max(...m.disks.filter((d) => d.inodes).map((d) => (d.inodesUsed / d.inodes) * 100)) : null,
  });
}
// ---------- 애플리케이션 ----------
function checkApp(name, app, stat) {
  const tg = { kind: 'app', name };
  const recent = app.stats.slice(-10);
  const count = recent.reduce((s, x) => s + x.tps, 0);
  const errs = recent.reduce((s, x) => s + x.err, 0);
  const errRate = count ? (errs / count) * 100 : 0;
  const avg = count ? recent.reduce((s, x) => s + x.avg * x.tps, 0) / count : 0;
  const R = (k) => ruleOf('app', name, k);
  const on = (k, cond) => held(`${k}:${name}`, R(k).on && cond, R(k).for);
  setAlert(`err:${name}`, on('errRate', count >= 20 && errRate >= R('errRate').value), 'critical', '에러율 급증', `최근 10초 ${errRate.toFixed(1)}%`, tg);
  setAlert(`slow:${name}`, on('slow', count >= 20 && avg >= R('slow').value), 'serious', '응답시간 지연', `최근 10초 평균 ${avg.toFixed(0)}ms`, tg);
  setAlert(`active:${name}`, on('active', stat.active >= R('active').value), 'serious', '액티브 트랜잭션 적체', `${stat.active}건 진행 중`, tg);
  checkCustom('app', name, { tps: recent.length ? count / recent.length : 0, avg, errRate, errs, active: stat.active });
}

// 트레이서가 1초 묶음으로 보내므로 "도착 시각"이 아니라 "종료 시각"의 초 단위로 센다.
// 묶음이 늦게 도착해도 빠지지 않도록 2초 전 구간을 확정해 내보낸다.
function addToBucket(app, x) {
  // 늦게 도착한 기록(OpenTelemetry 는 몇 초씩 모아서 보낸다)도 집계에서 빠지지 않게, 이미 마감한 초 대신 지금 초에 넣는다
  const sec = Math.max(Math.floor(x.end / 1000), Math.floor(Date.now() / 1000) - 1);
  const b = app.buckets.get(sec) || { count: 0, sum: 0, err: 0 };
  b.count++;
  b.sum += x.elapsed;
  if (x.error) b.err++;
  app.buckets.set(sec, b);
}

// 최근 60초 호출 관계
function topology(name, app) {
  const cut = Date.now() - 60000;
  const edges = new Map();
  const add = (from, to, kind, el, err) => {
    const k = `${from}>${to}`;
    const e = edges.get(k) || { from, to, kind, calls: 0, sum: 0, err: 0 };
    e.calls++;
    e.sum += el;
    if (err) e.err++;
    edges.set(k, e);
  };
  for (let i = app.tx.length - 1; i >= 0; i--) {
    const x = app.tx[i];
    if (x.end < cut) break;
    add('사용자', name, 'http', x.elapsed, x.error);
    for (const s of x.steps) if (s.target) add(name, s.target, s.t, s.el, s.err);
  }
  return [...edges.values()].map((e) => ({
    from: e.from,
    to: e.to,
    kind: e.kind,
    perSec: e.calls / 60,
    avg: e.sum / e.calls,
    errRate: (e.err / e.calls) * 100,
  }));
}

// ---------- 게임 ----------
function ingestGame(name, msg, now) {
  const g = getOr(games, name, newGame);
  const tg = { kind: 'game', name };
  const frames = Array.isArray(msg.frames) ? msg.frames.slice(0, 1000) : [];
  const sum = frames.reduce((s, v) => s + v, 0);
  const sec = {
    t: now,
    fps: sum > 0 ? (frames.length * 1000) / sum : 0,
    avg: frames.length ? sum / frames.length : 0,
    worst: frames.length ? Math.max(...frames) : 0,
    managedMb: msg.managedMb || 0,
    totalMb: msg.totalMb || 0,
    gc: msg.gc || 0,
    fighting: msg.fighting || 0,
    scene: String(msg.scene || ''),
    x: msg.x || 0,
    y: msg.y || 0,
    z: msg.z || 0,
    health: msg.health || 0,
    maxHealth: msg.maxHealth || 0,
  };
  g.series.push(sec);
  storage.gameSeries(name, sec);

  // 프레임별 시각은 묶음의 끝에서부터 거꾸로 계산한다
  const points = [];
  let t = now;
  for (let i = frames.length - 1; i >= 0; i--) {
    points.push([Math.round(t), Math.round(frames[i] * 10) / 10]);
    t -= frames[i];
  }
  points.reverse();
  g.frames.push(...points);

  const spikes = (msg.spikes || []).slice(0, 50);
  const logs = (msg.logs || []).slice(0, 20);
  const spans = (msg.spans || []).slice(0, 20);
  const notes = (msg.events || []).slice(0, 50);
  g.spikes.push(...spikes);
  g.logs.push(...logs);
  g.spans.push(...spans);
  g.notes.push(...notes);
  for (const [kind, list] of [['spikes', spikes], ['logs', logs], ['spans', spans], ['notes', notes]]) for (const it of list) storage.gameItem(name, kind, it, it.t || it.end || now);

  for (const l of logs) pushEvent('serious', `게임 ${l.level === 'Exception' ? '예외' : '에러'}`, String(l.msg || '').slice(0, 120), tg);
  g.lowFps = frames.length && sec.fps < rules.game.fps.value ? g.lowFps + 1 : 0;
  setAlert(`fps:${name}`, rules.game.fps.on && g.lowFps >= 5, 'warning', '프레임 저하', `${sec.scene} · ${sec.fps.toFixed(0)} FPS`, tg);

  broadcast('game', { agent: name, sec, frames: points, spikes, logs, spans, notes });
}

// ---------- 주기 작업 ----------
setInterval(() => {
  const now = Date.now();
  const sec = Math.floor(now / 1000) - 2;
  for (const [name, app] of apps) {
    // 수집 서버가 잠깐 멈췄다 돌아오면 그 사이의 초가 여러 개 밀려 있다. 버리지 않고 이번 초에 합친다.
    const b = { count: 0, sum: 0, err: 0 };
    for (const [k, v] of app.buckets) if (k <= sec) { b.count += v.count; b.sum += v.sum; b.err += v.err; app.buckets.delete(k); }
    const stat = {
      t: sec * 1000 + 500,
      tps: b.count,
      avg: b.count ? b.sum / b.count : 0,
      err: b.err,
      active: now - app.active.t < 5000 ? app.active.list.length : 0,
    };
    app.stats.push(stat);
    storage.stat(name, stat);
    checkApp(name, app, stat);
    broadcast('stat', { agent: name, ...stat });
  }
  prune();

  // 연결 끊김 감지
  for (const t of targets.values()) {
    if (t.kind === 'url' || t.kind === 'web') continue; // URL은 수집 서버가 직접 확인하고, 브라우저는 방문자가 없으면 조용한 것이 정상이다
    if (t.kind === 'app' && t.os === 'otel') continue; // OpenTelemetry 앱은 요청이 있을 때만 보낸다. 조용한 것이 정상이다
    // 켜기 전부터 끊겨 있던 대상은 그대로 "끊김"으로 두고, 나머지는 켠 시각부터 센다 (켜자마자 한꺼번에 울리지 않게)
    const silent = rules.silent.on && now - (alertState.get(`alive:${t.kind}:${t.name}`) && t.last < START_AT ? t.last : Math.max(t.last, START_AT)) > rules.silent.value * 1000;
    const tg = { kind: t.kind, name: t.name };
    // 게임은 플레이를 멈추면 끊기는 것이 정상이라 낮은 등급으로 알린다
    if (t.kind === 'game') setAlert(`alive:game:${t.name}`, silent, 'warning', '게임 연결 끊김', `플레이 종료 또는 ${rules.silent.value}초 이상 미수신`, tg);
    else setAlert(`alive:${t.kind}:${t.name}`, silent, 'critical', '에이전트 응답 없음', `${rules.silent.value}초 이상 데이터 미수신`, tg);
  }
}, 1000);

// 디스크 기록: 1초마다 모아서 쓰고, 10분마다 보관 기간이 지난 것을 지운다
let ticks = 0;
setInterval(() => {
  if (++ticks % 5 === 0) storage.targets([...targets.values()]);
  storage.flush();
}, 1000);
storage.purge();
setInterval(() => storage.purge(), 10 * 60 * 1000);
// 종료할 때 아직 쓰지 못한 것을 마저 기록한다
process.on('exit', () => storage.flush());
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));

setInterval(() => {
  for (const [name, app] of apps) broadcast('topology', { agent: name, edges: topology(name, app) });
}, 3000);

// ---------- URL 모니터링: 수집 서버가 주기적으로 주소를 호출해 본다 ----------
const urlLast = new Map(); // 이름 -> 마지막으로 호출한 시각
const urlFails = new Map(); // 이름 -> 연속 실패 횟수
async function checkUrl(u) {
  const t0 = Date.now();
  let c;
  try {
    const r = await fetch(u.url, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
    await r.arrayBuffer().catch(() => {});
    c = { t: Date.now(), ms: Date.now() - t0, status: r.status, ok: r.status < 400 };
    if (!c.ok) c.error = `HTTP ${r.status}`;
  } catch (e) {
    c = { t: Date.now(), ms: Date.now() - t0, status: 0, ok: false, error: e.name === 'TimeoutError' ? '시간 초과(8초)' : (e.cause && e.cause.code) || e.message };
  }
  if (!urls.some((x) => x.name === u.name)) return; // 확인하는 사이에 삭제됨
  touch('url', u.name, { url: u.url });
  getOr(urlChecks, u.name, () => []).push(c);
  storage.urlCheck(u.name, c);
  ops.usage('url', u.name, 0); // URL 은 받은 양이 없으므로 확인 횟수만 센다
  broadcast('url', { agent: u.name, url: u.url, interval: u.interval, ...c });
  const fails = c.ok ? 0 : (urlFails.get(u.name) || 0) + 1;
  urlFails.set(u.name, fails);
  setAlert(`url:${u.name}`, rules.url.fail.on && fails >= rules.url.fail.value, 'critical', 'URL 응답 실패', `${c.error || ''} · 연속 ${fails}회`, { kind: 'url', name: u.name });
}
setInterval(() => {
  const now = Date.now();
  for (const u of urls) {
    if (now - (urlLast.get(u.name) || 0) < (u.interval || 30) * 1000) continue;
    urlLast.set(u.name, now);
    checkUrl(u);
  }
}, 1000);
// 대상 지우기: 목록에서 빼고 그 대상의 기록을 모두 지운다. 에이전트가 아직 데이터를 보내고 있으면 다음 데이터가 올 때 새 대상으로 다시 생긴다.
const DROP_KINDS = ['server', 'app', 'web', 'db', 'net', 'game', 'url'];
function removeTarget(kind, name) {
  const key = `${kind}:${name}`;
  if (!DROP_KINDS.includes(kind) || !targets.has(key)) return null;
  if (kind === 'url') { removeUrl(name); return { rows: storage.dropData(kind, name) }; }
  const rows = storage.dropData(kind, name);
  storage.dropTarget(kind, name);
  targets.delete(key);
  if (kind === 'server') servers.delete(name);
  if (kind === 'app') { apps.delete(name); for (const [id, x] of txById) if (x && x.agent === name) txById.delete(id); rtInfo.delete(name); diagQueue.delete(name); autoDiagAt.delete(name); }
  if (kind === 'game') games.delete(name);
  if (kind === 'web') { rum.drop(name); if (webFunnels && webFunnels[name]) { delete webFunnels[name]; storage.setSetting('webFunnels', webFunnels); } }
  if (kind === 'db') dbmon.drop(name);
  if (kind === 'net') netmon.drop(name);
  for (const [k, f] of firing) if (f && f.target && f.target.kind === kind && f.target.name === name) { firing.delete(k); alertState.delete(k); }
  for (const k of [...heldSince.keys()]) if (String(k).includes(key)) heldSince.delete(k);
  if (projTags && projTags[key]) { delete projTags[key]; storage.setSetting('targetProjects', projTags); }
  broadcast('target-gone', { kind, name });
  return { rows };
}
function removeUrl(name) {
  urls = urls.filter((u) => u.name !== name);
  storage.setSetting('urls', urls);
  storage.dropTarget('url', name);
  targets.delete(`url:${name}`);
  urlChecks.delete(name);
  urlFails.delete(name);
  alertState.delete(`url:${name}`);
  for (const [k, f] of firing) if (f && f.target && f.target.kind === 'url' && f.target.name === name) { firing.delete(k); alertState.delete(k); }
  broadcast('target-gone', { kind: 'url', name });
}

// ---------- 수집 ----------
// 원격 진단: 관리자가 요청하면 다음 전송의 응답에 실어 에이전트로 보낸다
const rtInfo = new Map();
const diagQueue = new Map(); // 앱 → [{ id, kind, sec, t }]
function takeDiag(name) {
  const q = diagQueue.get(name);
  if (!q || !q.length) return null;
  diagQueue.delete(name);
  return { cmd: q };
}
setInterval(() => {
  // 90초 안에 결과가 오지 않으면 실패로 닫는다
  for (const [name, q] of diagQueue) if (q.every((c) => Date.now() - c.t > 30000)) diagQueue.delete(name);
}, 10000).unref();

// 에이전트가 보낸 요청 기록 한 건을 믿을 수 있는 모양으로 다듬는다. 고칠 수 없으면 null.
const dec = (s) => { try { return decodeURIComponent(s); } catch { return ''; } }; // 잘못된 % 표기가 와도 예외를 내지 않는다
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
function cleanTx(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const id = typeof x.id === 'string' ? x.id.slice(0, 64) : typeof x.id === 'number' ? String(x.id) : '';
  if (!id) return null;
  const end = num(x.end, Date.now());
  const elapsed = Math.min(86400000, Math.max(0, num(x.elapsed))); // 하루를 넘는 값은 잘못된 값으로 본다
  const steps = (Array.isArray(x.steps) ? x.steps : []).filter((st) => st && typeof st === 'object' && !Array.isArray(st)).slice(0, 500).map((st) => ({
    ...st, t: String(st.t || 'method').slice(0, 20), name: String(st.name == null ? '' : st.name).slice(0, 20000), target: st.target == null ? undefined : String(st.target).slice(0, 200),
    off: Math.max(0, num(st.off)), el: Math.max(0, num(st.el)), err: st.err == null || st.err === false ? null : String(st.err).slice(0, 2000),
  }));
  for (const st of steps) numKeys(st);
  return { ...numKeys({ ...x }), id, service: String(x.service == null ? '(이름 없음)' : x.service).slice(0, 300), start: num(x.start, end - elapsed), end, elapsed,
    error: x.error == null || x.error === false ? null : String(x.error).slice(0, 2000), sqlTime: Math.max(0, num(x.sqlTime)), sqlCount: Math.max(0, num(x.sqlCount)), apiTime: Math.max(0, num(x.apiTime)), steps };
}
function ingest(msg) {
  const now = Date.now();
  const name = String(msg.agent || '').slice(0, 80);
  if (!name || badName(name)) return;
  if (USAGE_KIND[msg.type] && foreign(USAGE_KIND[msg.type], name)) return;
  if (msg.type === 'server' || msg.type === 'procs') msg = strict(msg);
  if (msg.type === 'server') {
    // 화면이 기대하는 모양을 채운다 (빠진 값이 있어도 화면이 멈추지 않게)
    const o = (x) => x && typeof x === 'object' && !Array.isArray(x);
    for (const k of ['cpu', 'memTotal', 'memUsed', 'netRx', 'netTx']) msg[k] = Math.max(0, num(msg[k]));
    msg.cores = (Array.isArray(msg.cores) ? msg.cores : []).slice(0, 512).map((c) => Math.min(100, Math.max(0, num(c))));
    msg.disks = (Array.isArray(msg.disks) ? msg.disks : []).filter(o).slice(0, 64).map((d) => ({ ...d, name: String(d.name == null ? d.mount || '' : d.name).slice(0, 200), total: Math.max(0, num(d.total)), used: Math.max(0, num(d.used)) }));
    msg.gpu = Array.isArray(msg.gpu) ? msg.gpu.filter(o).slice(0, 32).map((g) => ({ ...g, name: String(g.name == null ? 'GPU' : g.name).slice(0, 120), util: Math.min(100, Math.max(0, num(g.util))), memUsed: Math.max(0, num(g.memUsed)), memTotal: Math.max(0, num(g.memTotal)) })) : undefined;
    msg.info = o(msg.info) ? msg.info : undefined;
    if (msg.load != null && !Array.isArray(msg.load)) msg.load = null;
    msg.os = msg.os == null ? undefined : String(msg.os).slice(0, 40);
  }
  if (msg.type === 'procs') {
    const o = (x) => x && typeof x === 'object' && !Array.isArray(x);
    msg.list = (Array.isArray(msg.list) ? msg.list : []).filter(o).slice(0, 200).map((p) => { const q = { ...p, name: String(p.name == null ? '' : p.name).slice(0, 200), count: Math.max(0, num(p.count, 1)), cpu: Math.max(0, num(p.cpu)), mem: Math.max(0, num(p.mem)) }; for (const k of Object.keys(q)) if (q[k] === null) q[k] = 0; return q; });
    if (msg.names != null && !o(msg.names)) msg.names = undefined;
    if (msg.cmds != null) msg.cmds = Array.isArray(msg.cmds) ? msg.cmds.filter((c) => typeof c === 'string').slice(0, 500) : undefined;
    if (msg.ports != null && !Array.isArray(msg.ports)) msg.ports = undefined;
  }
  switch (msg.type) {
    case 'server': {
      // 디스크 I/O 는 숫자만 받는다 (디스크별 값은 8개까지)
      if (msg.io && typeof msg.io === 'object') { const f = (o) => ({ read: Math.max(0, num(o.read)), write: Math.max(0, num(o.write)), iops: Math.max(0, num(o.iops)), util: Math.min(100, Math.max(0, num(o.util))), ...(o.await != null ? { await: Math.max(0, num(o.await)) } : {}) }); msg.io = { ...f(msg.io), devs: (Array.isArray(msg.io.devs) ? msg.io.devs : []).filter((d) => d && typeof d === 'object').slice(0, 8).map((d) => ({ name: String(d.name == null ? '' : d.name).slice(0, 40), ...f(d) })) }; } else if (msg.io != null) msg.io = null;
      touch('server', name, { os: msg.os, host: msg.info && msg.info.host });
      const m = { ...msg, agent: name, t: now };
      delete m.type;
      getOr(servers, name, newServer).samples.push(m);
      storage.sample(m);
      checkServer(m);
      broadcast('server', m);
      break;
    }
    case 'procs':
      touch('server', name);
      getOr(servers, name, newServer).procs = { t: now, list: msg.list || [], names: msg.names, cmds: msg.cmds, ports: msg.ports };
      broadcast('procs', { agent: name, ...servers.get(name).procs });
      checkWatches(name);
      break;
    case 'app': {
      if (Array.isArray(msg.logs) && msg.logs.length) logs.ingest('app', name, msg.logs);
      // 트레이서가 1초마다 보내는 묶음: 종료된 트랜잭션 + 진행 중 목록
      touch('app', name, { ...(msg.host ? { host: String(msg.host).slice(0, 80) } : {}), ...(msg.otel ? { os: 'otel' } : {}) });
      if (msg.rel != null) releases.seen(name, msg.rel);
      if (msg.rtInfo && typeof msg.rtInfo === 'object') rtInfo.set(name, strict(msg.rtInfo, true));
      if (msg.rt && typeof msg.rt === 'object') {
        msg.rt = strict(msg.rt);
        const pools = (Array.isArray(msg.pools) ? msg.pools : []).filter((p) => p && typeof p === 'object').slice(0, 20).map((p) => { const o = { name: String(p.name == null ? '' : p.name).slice(0, 80) }; for (const k of Object.keys(p).slice(0, 20)) if (k !== 'name') o[k] = num(p[k]); return o; });
        storage.rt(name, now, msg.rt, pools);
        const r = msg.rt;
        const v = { heapMb: (r.heap || 0) / 1048576, heapPct: r.heapMax ? (r.heap / r.heapMax) * 100 : 0, gcMs: (r.gcMs || 0) / 5 };
        if (r.lag != null) v.lag = r.lag;
        if (r.threads != null) v.threads = r.threads;
        if (pools.length) {
          v.poolUse = Math.max(...pools.map((p) => (p.max ? (((p.total || 0) - (p.idle || 0)) / p.max) * 100 : 0)));
          v.poolWait = Math.max(...pools.map((p) => p.acqMax || 0));
        }
        checkCustom('app', name, v);
      }
      const app = getOr(apps, name, newApp);
      const points = [];
      for (const raw of Array.isArray(msg.tx) ? msg.tx.slice(0, 5000) : []) {
        const x = cleanTx(raw);
        if (!x) continue; // 형식이 맞지 않는 기록은 버린다
        x.agent = name;
        if (typeof x.trace === 'string' && x.trace.length === 32 && !traceRoot.has(x.trace)) { traceRoot.set(x.trace, x.id); if (traceRoot.size > 30000) traceRoot.delete(traceRoot.keys().next().value); }
        app.tx.push(x);
        storage.tx(name, x);
        txById.set(x.id, x);
        if (x.rum) storage.link(String(x.rum).slice(0, 32), x.id, name, x.end); // 브라우저의 서버 호출과 이어 준다
        addToBucket(app, x);
        points.push(txPoint(x));
      }
      app.active = { t: now, list: (Array.isArray(msg.active) ? msg.active : []).filter((a) => a && typeof a === 'object' && !Array.isArray(a)).slice(0, 500).map((a) => numKeys({ ...a })) };
      if (points.length) broadcast('tx', { agent: name, points });
      broadcast('active', { agent: name, ...app.active });
      break;
    }
    case 'db':
      dbmon.ingest(name, msg);
      break;
    case 'snmp':
      netmon.ingest(name, msg);
      break;
    case 'db-result':
      dbmon.result(name, msg);
      break;
    case 'log': {
      // 서버 에이전트가 읽어 보낸 로그 파일의 새 줄
      touch('server', name, {});
      logs.ingest('server', name, msg.lines);
      break;
    }
    case 'diag': {
      // 에이전트가 돌려준 진단 결과
      // 느린 요청이 몰려 에이전트가 스스로 뜬 CPU 프로파일 (대상마다 5분에 한 번만 받는다)
      if (msg.auto) {
        const r = msg.result;
        if (msg.kind !== 'cpu' || !msg.ok || !apps.has(name) || !r || !Array.isArray(r.top) || Date.now() - (autoDiagAt.get(name) || 0) < 300000) break;
        autoDiagAt.set(name, Date.now());
        const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
        storage.diagPut({ id: crypto.randomBytes(6).toString('hex'), app: name, t: Date.now(), kind: 'cpu', status: 'done', by: '자동 · ' + String(msg.why || '느린 요청이 몰림').replace(/[\u0000-\u001f<>]/g, '').slice(0, 80),
          data: { sec: num(r.sec), totalMs: num(r.totalMs), top: r.top.slice(0, 40).map((x) => ({ fn: String((x && x.fn) || '').slice(0, 120), file: String((x && x.file) || '').slice(0, 300), line: num(x && x.line), ms: num(x && x.ms), pct: num(x && x.pct) })) } });
        break;
      }
      const d = storage.diagOne(String(msg.id || ''));
      if (d && d.app === name && d.status === 'wait') storage.diagPut({ ...d, status: msg.ok ? 'done' : 'fail', data: msg.ok ? msg.result : { error: String(msg.error || '실패').slice(0, 500) } });
      break;
    }
    case 'game':
      touch('game', name);
      ingestGame(name, msg, now);
      break;
  }
}

// ---------- HTTP ----------
// 대시보드에서는 이 서버가 준 스크립트 파일만 실행된다. 수집된 값에 섞여 들어온 <script> 나 onerror= 같은 것은 브라우저가 실행하지 않는다.
// (화면 다시 보기는 녹화된 사이트의 그림 · 글꼴 · 스타일을 불러오므로 그 셋은 밖의 주소도 허용한다.)
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' http: https:; img-src 'self' data: blob: http: https:; font-src 'self' data: http: https:; media-src 'self' data: blob: http: https:; connect-src 'self'; frame-src 'self' blob: data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };

function sendJson(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function snapshot(me) {
  const out = { now: Date.now(), targets: [...targets.values()], events, servers: {}, apps: {}, games: {}, urls: {}, webs: rum.snapshot(), dbs: dbmon.snapshot(), nets: netmon.snapshot() };
  for (const u of urls) out.urls[u.name] = { url: u.url, interval: u.interval, checks: urlChecks.get(u.name) || [] };
  for (const [n, s] of servers) out.servers[n] = s;
  for (const [n, a] of apps) out.apps[n] = { tx: a.tx.map(txPoint), stats: a.stats, active: a.active, topology: topology(n, a) };
  for (const [n, g] of games) out.games[n] = { series: g.series, frames: g.frames, spikes: g.spikes, logs: g.logs, spans: g.spans, notes: g.notes };
  if (scoped(me)) {
    out.targets = out.targets.filter((t) => can(me, t.kind, t.name));
    out.events = out.events.filter((e) => e.target && can(me, e.target.kind, e.target.name));
    for (const [k, kind] of [['servers', 'server'], ['apps', 'app'], ['games', 'game'], ['urls', 'url'], ['webs', 'web'], ['dbs', 'db'], ['nets', 'net']]) {
      const o = out[k] || {};
      out[k] = Object.fromEntries(Object.entries(o).filter(([n]) => can(me, kind, n)));
    }
  }
  return out;
}

const handler = (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // OpenTelemetry 표준 형식(OTLP/HTTP JSON)의 추적 데이터
  const otlp = req.method === 'POST' && /^\/v1\/(traces|logs|metrics)$/.exec(url.pathname);
  if (otlp) {
    const what = otlp[1];
    if (!isLocal(req) && !keyOk(req)) return sendJson(res, 401, { error: 'invalid project key (x-watching-key 헤더가 필요합니다)' });
    // 추적 · 로그 · 지표를 같은 방식으로 받는다. JSON(http/json) 과 protobuf(http/protobuf — 대부분 OTel 에이전트의 기본값) 를 모두 받는다. gzip 으로 압축해 보내도 된다.
    const ctype = String(req.headers['content-type'] || '');
    const proto = ctype.includes('protobuf');
    if (!proto && !ctype.includes('json')) return sendJson(res, 415, { error: 'OTLP/HTTP 의 JSON 또는 protobuf 형식만 받습니다 (gRPC 는 받지 않습니다). OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf 로 설정하세요.' });
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 5e6) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      try {
        let raw = Buffer.concat(chunks);
        if (String(req.headers['content-encoding'] || '').includes('gzip')) raw = require('node:zlib').gunzipSync(raw, { maxOutputLength: 3e7 });
        const pb = require('./otlp-proto');
        const body = proto ? (what === 'traces' ? pb(raw) : pb[what](raw)) : JSON.parse(raw.toString());
        ingestProject = projectOfKey(req.headers['x-watching-key']) || 'default';
        ingestKeyed = !!req.headers['x-watching-key'];
        let r;
        try { r = what === 'traces' ? otel.traces(body) : otelMore[what](body); } finally { ingestProject = null; ingestKeyed = false; }
        for (const s of r.services) ops.usage('app', s, Math.round(size / r.services.length));
        if (proto) { res.writeHead(200, { 'content-type': 'application/x-protobuf' }); res.end(); } // 빈 응답 = 모두 받음
        else sendJson(res, 200, { partialSuccess: {} });
      } catch (e) {
        sendJson(res, 400, { error: 'bad payload: ' + e.message });
      }
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/ingest') {
    if (!isLocal(req) && !keyOk(req)) return sendJson(res, 401, { error: 'invalid project key' });
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 5e6) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const msg = JSON.parse(Buffer.concat(chunks).toString());
        // 다른 프로젝트가 이미 쓰는 이름으로는 받지 않는다 (서로의 데이터가 섞이지 않게)
        const proj = projectOfKey(req.headers['x-watching-key']) || 'default';
        const tk = msg && USAGE_KIND[msg.type] && targets.get(`${USAGE_KIND[msg.type]}:${String(msg.agent || '').slice(0, 80)}`);
        if (tk && (tk.project || 'default') !== proj && (tk.project || proj !== 'default') && req.headers['x-watching-key']) return sendJson(res, 409, { error: '다른 프로젝트가 이미 쓰고 있는 이름입니다. 대상 이름을 바꿔 주세요.' });
        ingestProject = proj;
        try { ingest(msg); } finally { ingestProject = null; }
        if (msg && USAGE_KIND[msg.type] && msg.agent) ops.usage(USAGE_KIND[msg.type], String(msg.agent), size);
        const back = msg && msg.type === 'app' ? takeDiag(String(msg.agent || '').slice(0, 80)) : msg && msg.type === 'db' ? dbmon.take(String(msg.agent || '').slice(0, 80)) : null;
        if (back) sendJson(res, 200, back);
        else res.writeHead(204).end();
      } catch {
        sendJson(res, 400, { error: 'bad payload' });
      }
    });
    return;
  }

  // 브라우저 모니터링: 웹페이지가 받아 가는 스크립트와, 그 스크립트가 보내는 데이터 (로그인 없이 열려 있다)
  if (url.pathname === '/browser.js') {
    return fs.readFile(path.join(__dirname, '..', 'agent', 'browser.js'), (err, data) => {
      if (err) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=300', 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' });
      res.end(data);
    });
  }
  if (url.pathname === '/replay.js') {
    return fs.readFile(path.join(__dirname, '..', 'agent', 'replay.js'), (err, data) => {
      if (err) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=300', 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' });
      res.end(data);
    });
  }
  if (rum.accept(req, res, url)) return;

  // 소스맵 올리기: 배포 스크립트는 프로젝트 키로, 대시보드에서는 관리자 계정으로.
  //   POST /sourcemap?app=<사이트 이름>&file=<압축된 스크립트의 주소>&release=<배포 버전>   본문 = .map 파일
  if (url.pathname === '/sourcemap' && req.method === 'POST') {
    const byAdmin = () => {
      const u = auth.userOf(req), o = req.headers.origin;
      return !!u && u.role === 'admin' && (isLocal(req) || !!tlsFiles) && String(req.headers['content-type'] || '').startsWith('application/json') && (!o || o === `${SCHEME}://${req.headers.host}`);
    };
    if (!keyOk(req) && !byAdmin()) return sendJson(res, auth.userOf(req) ? 403 : 401, { error: auth.userOf(req) ? '소스맵은 관리자만 올릴 수 있습니다' : '프로젝트 키(x-watching-key)나 관리자 로그인이 필요합니다' });
    const chunks = [];
    let size = 0, over = false;
    req.on('data', (c) => { size += c.length; if (size > sourcemaps.MAX_SIZE) over = true; else chunks.push(c); });
    req.on('end', () => {
      if (over) return sendJson(res, 413, { error: '파일이 너무 큽니다 (30MB까지)' });
      const r = sourcemaps.put(url.searchParams.get('app'), url.searchParams.get('release'), url.searchParams.get('file'), Buffer.concat(chunks).toString());
      sendJson(res, r.ok ? 200 : 400, r);
    });
    return;
  }

  // 설치 파일: 에이전트를 설치할 서버가 받아 간다. 다른 서버에서는 프로젝트 키가 있어야 한다.
  // 수집 서버의 인증서 (공개해도 되는 정보). 에이전트가 자체 서명 인증서를 믿게 할 때 쓴다.
  if (url.pathname === '/install/ca.crt') {
    if (!tlsFiles) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/x-pem-file', 'cache-control': 'no-store' });
    return res.end(tlsFiles.cert);
  }
  if (url.pathname === '/install.sh' || url.pathname === '/install.ps1' || url.pathname.startsWith('/install/')) {
    if (!isLocal(req) && !keyOk(req)) return sendJson(res, 401, { error: 'invalid project key' });
    const name = url.pathname.replace(/^\/(install\/)?/, '');
    if (name === 'watching-agent.jar') {
      // JVM 에이전트 (바이너리)
      return fs.readFile(path.join(__dirname, '..', 'agent', 'java', name), (err, data) => {
        if (err) return res.writeHead(404).end();
        res.writeHead(200, { 'content-type': 'application/java-archive', 'cache-control': 'no-store' });
        res.end(data);
      });
    }
    if (!['install.sh', 'install.ps1', 'server-agent.js', 'tracer.js', 'auto.js', 'db-agent.js', 'snmp-agent.js'].includes(name)) return res.writeHead(404).end();
    fs.readFile(path.join(__dirname, '..', 'agent', name), 'utf8', (err, text) => {
      if (err) return res.writeHead(404).end();
      // 설치 스크립트에는 "이 파일을 받은 주소"를 수집 서버 주소로 채워 준다
      const body = text.replace(/\r\n/g, '\n').replace('__URL__', `${SCHEME}://${req.headers.host}`);
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    });
    return;
  }

  // 대시보드와 조회 API: 로그인해야 열린다.
  // 다른 PC에서는 HTTPS 가 켜져 있을 때만 연다 (암호화 없이 비밀번호가 오가지 않게).
  const local = isLocal(req);
  if (!local && !tlsFiles) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('다른 PC에서 대시보드를 열려면 수집 서버의 HTTPS 를 켜야 합니다.');
  }
  const me = auth.userOf(req) || apiUser(req);
  if (me && me.api && (req.method !== 'GET' || !url.pathname.startsWith('/api/') || url.pathname.startsWith('/api/auth/') || url.pathname.startsWith('/api/api-keys'))) return sendJson(res, 403, { error: 'API 키로는 조회(GET)만 할 수 있습니다' });
  if (url.pathname === '/api/auth/state') return sendJson(res, 200, { setup: auth.empty(), canSetup: local, user: me, tls: !!tlsFiles });
  if (!me && !url.pathname.startsWith('/api/auth/')) {
    if (url.pathname.startsWith('/api/') || url.pathname === '/stream') return sendJson(res, 401, { error: '로그인이 필요합니다' });
    if (!['/login.html', '/login.js', '/manifest.webmanifest', '/icon.svg'].includes(url.pathname)) {
      res.writeHead(302, { location: '/login.html', 'cache-control': 'no-store' });
      return res.end();
    }
  }
  // 일부 대상만 보는 계정: 주소에서 대상을 알아내 허용된 것만 통과시킨다. 전체를 합쳐 보여 주는 화면(보고서 · 사용량 · 이상 탐지)은 막는다.
  if (scoped(me)) {
    const q = url.searchParams, p = url.pathname;
    const pm = /^\/api\/(app|web|db|net)\/([^/]+)/.exec(p);
    let tg = null;
    if (pm) tg = { kind: pm[1], name: dec(pm[2]) };
    else if (p === '/api/history') tg = { kind: ['server', 'url', 'web'].includes(q.get('kind')) ? q.get('kind') : 'app', name: q.get('name') || '' }; // 아래 처리와 같은 방식으로 종류를 정한다
    else if (p === '/api/logs' || p === '/api/anomaly') tg = { kind: q.get('kind') || '', name: q.get('name') || '' };
    else if (['/api/report', '/api/usage', '/api/storage', '/api/custom-rules', '/api/log-rules'].includes(p) || p.startsWith('/api/rum/trace/') || p.startsWith('/api/trace/')) return sendJson(res, 403, { error: '일부 대상만 볼 수 있는 계정에서는 열 수 없는 화면입니다' });
    if (tg && !can(me, tg.kind, tg.name)) return sendJson(res, 403, { error: '이 대상을 볼 권한이 없습니다' });
  }
  if (url.pathname === '/api/projects' && req.method === 'GET') return sendJson(res, 200, { projects: [{ id: 'default', name: project.name && project.name !== 'default' ? project.name : '기본 프로젝트' }, ...extraProjects.map((p) => ({ id: p.id, name: p.name, prefix: p.prefix, created: p.created }))].filter((p) => !scoped(me) || me.scope.includes('project:' + p.id)) });
  if (url.pathname === '/api/users' && req.method === 'GET') return me.role === 'admin' ? sendJson(res, 200, auth.list()) : sendJson(res, 403, { error: '관리자만 볼 수 있습니다' });

  // ---------- 설정 API (이 PC의 대시보드에서만) ----------
  if (url.pathname === '/api/custom-rules' && req.method === 'GET') return sendJson(res, 200, { rules: customState() });
  if (url.pathname.startsWith('/api/db/') && req.method === 'GET') {
    const to = Number(url.searchParams.get('to')) || Date.now();
    return sendJson(res, 200, dbmon.view(dec(url.pathname.slice(8)), Number(url.searchParams.get('from')) || to - 600000, to));
  }
  if (url.pathname.startsWith('/api/db-cmd/') && req.method === 'GET') {
    const c = dbmon.cmd(url.pathname.slice(12));
    return c ? sendJson(res, 200, c) : sendJson(res, 404, { error: 'not found' });
  }
  if (url.pathname.startsWith('/api/net/') && req.method === 'GET') {
    const to = Number(url.searchParams.get('to')) || Date.now();
    return sendJson(res, 200, netmon.view(dec(url.pathname.slice(9)), Number(url.searchParams.get('from')) || to - 1800000, to));
  }
  if (url.pathname === '/api/report' && req.method === 'GET') {
    const to = Number(url.searchParams.get('to')) || Date.now();
    const from = Math.max(to - 31 * 86400000, Number(url.searchParams.get('from')) || to - 86400000);
    return sendJson(res, 200, { ...report.build(from, to), sched: report.sched(), mailReady: !!(rules.mail && rules.mail.host && rules.mail.to) });
  }
  if (url.pathname === '/api/dashboards' && req.method === 'GET') return sendJson(res, 200, { boards: report.boards(), mine: me.api ? [] : report.myBoards(me.name) });
  if (url.pathname === '/api/anomaly' && req.method === 'GET') return sendJson(res, 200, anomaly.view(url.searchParams.get('kind'), url.searchParams.get('name')));
  if (url.pathname === '/api/audit' && req.method === 'GET' && url.searchParams.get('format') === 'csv') {
    if (me.role !== 'admin') return sendJson(res, 403, { error: '관리자만 내보낼 수 있습니다' });
    const p = Object.fromEntries(url.searchParams);
    ops.auth(me, 'EXPORT', '/api/audit', {}, 200, req.socket.remoteAddress);
    const two = (n) => String(n).padStart(2, '0'); const d = new Date();
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="watching-audit-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}.csv"`, 'cache-control': 'no-store' });
    return res.end(ops.auditCsv(p));
  }
  if (url.pathname === '/api/api-keys' && req.method === 'GET') return me.role === 'admin' ? sendJson(res, 200, { keys: apiKeys.map(({ hash, ...k }) => k) }) : sendJson(res, 403, { error: '관리자만 볼 수 있습니다' });
  if (url.pathname === '/api/audit-verify' && req.method === 'GET') return me.role === 'admin' && !me.api ? sendJson(res, 200, ops.verify()) : sendJson(res, 403, { error: '관리자만 볼 수 있습니다' });
  if (url.pathname === '/api/audit' && req.method === 'GET' && me.role === 'admin') ops.viewed(me, '감사 기록 조회', '', req.socket.remoteAddress);
  if (url.pathname === '/api/audit' && req.method === 'GET') return me.role === 'admin' ? sendJson(res, 200, ops.audit(Object.fromEntries(url.searchParams))) : sendJson(res, 403, { error: '관리자만 볼 수 있습니다' });
  if (url.pathname === '/api/usage' && req.method === 'GET') return sendJson(res, 200, ops.usageView(url.searchParams.get('days')));
  if (url.pathname === '/api/logs' && req.method === 'GET') return sendJson(res, 200, logs.search(Object.fromEntries(url.searchParams)));
  if (url.pathname === '/api/log-rules' && req.method === 'GET') return sendJson(res, 200, { rules: logs.rules() });
  if (url.pathname === '/api/settings' && req.method === 'GET') {
    if (me.role === 'admin' && !me.api) return sendJson(res, 200, { rules: publicRules(), urls, watches, webhookLast, mailLast });
    // 관리자가 아닌 계정 · 조회용 API 키: 알림을 보내는 주소(웹훅 · 메일 서버 · 받는 사람)는 가리고, 볼 수 있는 대상의 것만 준다
    const pr = publicRules(), blank = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, typeof v === 'string' ? '' : Array.isArray(v) && k !== 'levels' ? [] : v]));
    pr.webhook = { ...pr.webhook, url: '', hasUrl: !!rules.webhook.url };
    pr.mail = blank(pr.mail);
    pr.notify = { ...pr.notify, routes: [] };
    pr.overrides = Object.fromEntries(Object.entries(pr.overrides || {}).filter(([k]) => { const i = k.indexOf(':'); return can(me, k.slice(0, i), k.slice(i + 1)); }));
    return sendJson(res, 200, { rules: pr, urls: urls.filter((u) => can(me, 'url', u.name)), watches: watches.filter((w) => can(me, 'server', w.server || w.agent || w.target || '')), webhookLast: null, mailLast: null });
  }
  if (req.method === 'POST' || req.method === 'DELETE') {
    // 다른 웹사이트가 이 PC의 브라우저를 통해 설정을 바꾸지 못하게 한다
    const origin = req.headers.origin;
    if (!String(req.headers['content-type'] || '').startsWith('application/json') || (origin && origin !== `${SCHEME}://${req.headers.host}`)) {
      return sendJson(res, 403, { error: 'forbidden' });
    }
    const chunks = [];
    req.on('data', (c) => chunks.length < 64 && chunks.push(c));
    req.on('end', () => (async () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        if (!body || typeof body !== 'object') body = {};
      } catch {
        return sendJson(res, 400, { error: '형식이 잘못되었습니다' });
      }
      const a = auth.handle(req, res, url.pathname, body, me, local);
      if (a) {
        ops.auth(me, req.method, url.pathname, body, a[0], req.socket.remoteAddress);
        return sendJson(res, a[0], a[1]);
      }
      if (!me) return sendJson(res, 401, { error: '로그인이 필요합니다' });
      // 나만 보는 대시보드는 보기 전용 계정도 자기 것을 저장할 수 있다
      if (url.pathname === '/api/my-dashboards' && req.method === 'POST') return sendJson(res, 200, { boards: report.setMyBoards(me.name, body.boards) });
      if (me.role !== 'admin') return sendJson(res, 403, { error: '보기 전용 계정은 설정을 바꿀 수 없습니다' });
      ops.request(me, req.method, url.pathname, body, req.socket.remoteAddress);
      if (url.pathname === '/api/projects' && req.method === 'POST') {
        const name = String(body.name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40);
        if (!name) return sendJson(res, 400, { error: '프로젝트 이름을 적어 주세요' });
        if (extraProjects.length >= 50) return sendJson(res, 400, { error: '프로젝트는 50개까지 만들 수 있습니다' });
        if (name === project.name || extraProjects.some((p) => p.name === name)) return sendJson(res, 400, { error: '같은 이름의 프로젝트가 이미 있습니다' });
        const key = 'wp_' + crypto.randomBytes(24).toString('hex');
        const p = { id: 'p' + crypto.randomBytes(4).toString('hex'), name, hash: sha256(key), prefix: key.slice(0, 9), created: Date.now() };
        extraProjects.push(p);
        storage.setSetting('projects', extraProjects);
        return sendJson(res, 200, { key, project: { id: p.id, name: p.name, prefix: p.prefix, created: p.created } });
      }
      if (url.pathname.startsWith('/api/projects/') && req.method === 'DELETE') {
        const id = dec(url.pathname.slice(14));
        if (!extraProjects.some((p) => p.id === id)) return sendJson(res, 404, { error: '없는 프로젝트입니다' });
        extraProjects = extraProjects.filter((p) => p.id !== id);
        storage.setSetting('projects', extraProjects);
        for (const t of targets.values()) if (t.project === id) { setProj(t, ''); broadcast('target', t); }
        return sendJson(res, 200, {});
      }
      if (url.pathname === '/api/reports') return sendJson(res, 200, { sched: report.setSched(body) });
      if (url.pathname === '/api/dashboards') return sendJson(res, 200, { boards: report.setBoards(body.boards) });
      // 외부 연동용 API 키: 만들 때 한 번만 전체 값을 돌려주고, 저장은 해시로만 한다
      if (url.pathname === '/api/api-keys' && req.method === 'POST') {
        const name = oneLine(body.name, 40);
        if (!name) return sendJson(res, 400, { error: '어디에 쓸 키인지 이름을 적어 주세요' });
        if (apiKeys.length >= 20) return sendJson(res, 400, { error: 'API 키는 20개까지 만들 수 있습니다' });
        const key = 'wk_' + crypto.randomBytes(24).toString('hex');
        const k = { id: crypto.randomBytes(4).toString('hex'), name, prefix: key.slice(0, 9), hash: sha256(key), created: Date.now(), by: me.name, last: 0 };
        apiKeys.push(k); storage.setSetting('apiKeys', apiKeys);
        const { hash, ...pub } = k;
        return sendJson(res, 200, { key, info: pub });
      }
      if (url.pathname.startsWith('/api/api-keys/') && req.method === 'DELETE') {
        const id = dec(url.pathname.slice(14));
        const n = apiKeys.length;
        apiKeys = apiKeys.filter((k) => k.id !== id); storage.setSetting('apiKeys', apiKeys);
        return sendJson(res, n === apiKeys.length ? 404 : 200, n === apiKeys.length ? { error: '없는 키입니다' } : {});
      }
      if (url.pathname === '/api/report-send') {
        const to = Number(body.to) || Date.now();
        const r = await sendReport('보고서', Number(body.from) || to - 86400000, to);
        return sendJson(res, r.ok ? 200 : 400, r.ok ? {} : { error: r.error });
      }
      if (url.pathname === '/api/billing') return sendJson(res, 200, { price: ops.setPrice(body.price) });
      if (url.pathname === '/api/diag') {
        const app = String(body.app || '').slice(0, 80);
        const kind = ['snapshot', 'cpu', 'heap', 'threads', 'histo'].includes(body.kind) ? body.kind : '';
        if (!app || !kind || !apps.has(app)) return sendJson(res, 400, { error: '대상 또는 종류가 잘못되었습니다' });
        const d = { id: crypto.randomBytes(6).toString('hex'), app, t: Date.now(), kind, status: 'wait', by: me.name };
        storage.diagPut(d);
        const q = diagQueue.get(app) || [];
        q.push({ id: d.id, kind, sec: Math.min(30, Math.max(2, Number(body.sec) || 10)), t: d.t });
        diagQueue.set(app, q.slice(-3));
        return sendJson(res, 200, { id: d.id });
      }
      if (url.pathname === '/api/db-cmd') {
        const kind = ['explain', 'cancel', 'terminate'].includes(body.kind) ? body.kind : '';
        if (!kind) return sendJson(res, 400, { error: 'bad kind' });
        const r = dbmon.request(String(body.name || ''), { kind, sql: body.sql, pid: body.pid }, me.name);
        return sendJson(res, r.error ? 409 : 200, r);
      }
      if (url.pathname === '/api/log-rules') {
        logs.setRules(body.rules);
        return sendJson(res, 200, { rules: logs.rules() });
      }
      if (url.pathname === '/api/custom-rules') {
        setCustomRules(body.rules);
        return sendJson(res, 200, { rules: customState() });
      }
      if (url.pathname === '/api/settings') {
        rules = mergeRules(body.rules, rules.mail.pass);
        storage.setSetting('rules', rules);
        return sendJson(res, 200, { rules: publicRules() });
      }
      if (url.pathname === '/api/mail-test') {
        const m = mergeRules({ mail: body.mail || {} }, rules.mail.pass).mail;
        // 실제 알림과 같은 모양으로 보낸다. many = 여러 건이 묶였을 때의 모양
        const now = Date.now();
        const sample = body.many
          ? [
              { level: 'critical', title: '프로세스 중지됨 (nginx)', detail: '이 이름으로 실행 중인 프로그램이 없습니다', target: { kind: 'server', name: 'web-01' }, t: now - 4000 },
              { level: 'serious', title: '응답시간 지연', detail: '최근 10초 평균 2310ms', target: { kind: 'app', name: 'shop-api' }, t: now - 3000 },
              { level: 'warning', title: 'CPU 사용률 높음', detail: '93%', target: { kind: 'server', name: 'web-01' }, t: now - 2000 },
              { level: 'ok', title: '메모리 사용률 높음 해소', detail: '71%', target: { kind: 'server', name: 'db-01' }, t: now - 1000 },
            ]
          : [{ level: 'warning', title: 'CPU 사용률 높음', detail: '93% (기준 85%, 6초 지속)', target: { kind: 'server', name: [...servers.keys()][0] || 'web-01' }, t: now }];
        const mail = buildMail(sample, { dashUrl: DASH_URL, test: true });
        return sendJson(res, 200, await sendMail(m, mail.subject, mail.text, mail.html));
      }
      if (url.pathname === '/api/webhook-test') {
        const target = String(body.url || '').trim();
        if (!/^https?:\/\//i.test(target)) return sendJson(res, 400, { error: 'http:// 또는 https:// 로 시작하는 주소를 넣으세요' });
        return sendJson(res, 200, await sendWebhook(target, '[Watching · 시험] 알림 전송 시험입니다.'));
      }
      if (url.pathname === '/api/urls' && req.method === 'POST') {
        const name = String(body.name || '').trim().slice(0, 40);
        const target = String(body.url || '').trim().slice(0, 500);
        const interval = Math.min(3600, Math.max(10, Number(body.interval) || 30));
        if (!name || /[\/]/.test(name)) return sendJson(res, 400, { error: '이름을 넣으세요 (/ 는 쓸 수 없습니다)' });
        if (!/^https?:\/\//i.test(target)) return sendJson(res, 400, { error: 'http:// 또는 https:// 로 시작하는 주소를 넣으세요' });
        if (urls.some((u) => u.name === name)) return sendJson(res, 400, { error: '같은 이름이 이미 있습니다' });
        urls.push({ name, url: target, interval });
        storage.setSetting('urls', urls);
        return sendJson(res, 200, { name });
      }
      if (url.pathname === '/api/watches' && req.method === 'POST') {
        const server = String(body.server || '').slice(0, 80);
        const kind = body.kind === 'port' ? 'port' : 'proc';
        let value = String(body.value || '').trim().slice(0, 80);
        if (!servers.has(server)) return sendJson(res, 400, { error: '서버를 찾을 수 없습니다' });
        if (kind === 'port') {
          const n = Number(value);
          if (!Number.isInteger(n) || n < 1 || n > 65535) return sendJson(res, 400, { error: '포트는 1~65535 사이의 숫자입니다' });
          value = String(n);
        } else if (!value) return sendJson(res, 400, { error: '프로그램 이름을 넣으세요' });
        if (watches.some((w) => w.server === server && w.kind === kind && w.value.toLowerCase() === value.toLowerCase())) return sendJson(res, 400, { error: '이미 감시 중입니다' });
        if (watches.length >= 200) return sendJson(res, 400, { error: '감시는 200개까지 등록할 수 있습니다' });
        const w = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), server, kind, value };
        watches.push(w);
        storage.setSetting('watches', watches);
        checkWatches(server);
        return sendJson(res, 200, w);
      }
      if (url.pathname === '/api/geo-download') {
        return geo.download().then(() => sendJson(res, 200, geo.status()), (e) => sendJson(res, 502, { error: String(e.message || e).slice(0, 200) }));
      }
      if (url.pathname === '/api/web-origins') {
        webOrigins = cleanOrigins(body.origins);
        storage.setSetting('webOrigins', webOrigins);
        return sendJson(res, 200, { origins: webOrigins });
      }
      if (url.pathname === '/api/web-funnel') {
        const app = String(body.app || '').slice(0, 40);
        if (!rum.has(app)) return sendJson(res, 404, { error: '없는 사이트입니다' });
        const steps = cleanSteps(body.steps);
        const fname = String(body.name || '기본').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 30) || '기본';
        const list = funnelsOf(app).filter((f) => f.name !== fname);
        if (steps.length) { if (list.length >= 10) return sendJson(res, 400, { error: '이동 경로는 사이트마다 10개까지 저장할 수 있습니다' }); list.push({ name: fname, steps }); }
        if (list.length) webFunnels[app] = list; else delete webFunnels[app];
        storage.setSetting('webFunnels', webFunnels);
        return sendJson(res, 200, { steps, name: fname, funnels: list.map((f) => f.name) });
      }
      if (url.pathname.startsWith('/api/sourcemaps/') && req.method === 'DELETE') {
        return sourcemaps.remove(url.pathname.slice(16)) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: '없는 소스맵입니다' });
      }
      if (url.pathname.startsWith('/api/watches/') && req.method === 'DELETE') {
        const id = dec(url.pathname.slice(13));
        watches = watches.filter((w) => w.id !== id);
        storage.setSetting('watches', watches);
        alertState.delete(`watch:${id}`);
        return sendJson(res, 200, {});
      }
      if (url.pathname.startsWith('/api/targets/') && req.method === 'DELETE') {
        const [k, ...rest] = url.pathname.slice(13).split('/');
        const r = removeTarget(k, dec(rest.join('/')));
        return r ? sendJson(res, 200, r) : sendJson(res, 404, { error: '없는 대상입니다' });
      }
      if (url.pathname.startsWith('/api/urls/') && req.method === 'DELETE') {
        removeUrl(dec(url.pathname.slice(10)));
        return sendJson(res, 200, {});
      }
      sendJson(res, 404, { error: 'not found' });
    })().catch((e) => { // 처리 중 예외가 나도 응답 없이 멈춰 있지 않게 한다
      console.error('[수집 서버] 요청 처리 중 예외:', (e && e.stack) || e);
      if (!res.headersSent) sendJson(res, 500, { error: '서버에서 처리하지 못했습니다' }); else res.end();
    }));
    return;
  }

  // "대상 추가" 안내에 쓰는 값
  if (url.pathname === '/api/project') {
    return sendJson(res, 200, { name: project.name, key: me.role === 'admin' ? project.key : '(관리자만 볼 수 있습니다)', port: PORT, host: HOST, external: HOST !== '127.0.0.1', tls: !!tlsFiles, browserKey: project.browserKey, ...tlsInfo });
  }

  if (url.pathname === '/stream') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.me = me;
    res.req = req;
    res.write(`event: init\ndata: ${JSON.stringify(snapshot(me))}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  // 런타임 지표 · 커넥션 풀 · 진단 목록
  const rm = /^\/api\/app\/([^/]+)\/runtime$/.exec(url.pathname);
  if (rm) {
    const name = dec(rm[1]);
    const to = Number(url.searchParams.get('to')) || Date.now();
    const from = Number(url.searchParams.get('from')) || to - RETENTION_MS;
    const diags = storage.diagList(name).map((d) => (d.status === 'wait' && Date.now() - d.t > 90000 ? { ...d, status: 'timeout' } : d));
    return sendJson(res, 200, { info: rtInfo.get(name) || null, last: storage.rtLast(name), rows: storage.rtRows(name, from, to), pools: storage.rtPools(name, from, to), diags });
  }
  if (url.pathname.startsWith('/api/diag/')) {
    const d = storage.diagOne(dec(url.pathname.slice(10)));
    return d ? sendJson(res, 200, d.status === 'wait' && Date.now() - d.t > 90000 ? { ...d, status: 'timeout' } : d) : sendJson(res, 404, { error: 'not found' });
  }
  if (url.pathname.startsWith('/api/trace/')) {
    const id = dec(url.pathname.slice(11));
    if (!/^[0-9a-f]{32}$/.test(id)) return sendJson(res, 400, { error: 'bad trace id' });
    storage.flush();
    return sendJson(res, 200, { trace: id, rows: storage.traceRows(id) });
  }
  if (url.pathname.startsWith('/api/tx/')) {
    const id = dec(url.pathname.slice(8));
    const x = txById.get(id) || storage.txById(id); // 10분이 지난 것은 디스크에서
    if (x && scoped(me) && !can(me, 'app', x.agent || '')) return sendJson(res, 403, { error: '이 대상을 볼 권한이 없습니다' });
    // SQL 의 바인드 값 · 결과 미리 보기처럼 개인정보가 들어 있을 수 있는 요청 상세는 본 사실을 남긴다
    if (x && Array.isArray(x.steps) && x.steps.some((s) => s && (s.params || s.raw || s.result || s.sample || s.preview))) ops.viewed(me, '요청 상세 조회 (SQL 값 포함)', `${x.agent || ''} · ${x.service || ''}`, req.socket.remoteAddress);
    return x ? sendJson(res, 200, x) : sendJson(res, 404, { error: 'not found' });
  }

  // 기간: from·to (ms). 없으면 최근 10분.
  const q = url.searchParams;
  const to = Number(q.get('to')) || Date.now();
  const from = Number(q.get('from')) || to - RETENTION_MS;

  const otm = /^\/api\/app\/([^/]+)\/otel-metrics$/.exec(url.pathname);
  if (otm) { const to = Number(url.searchParams.get('to')) || Date.now(); return sendJson(res, 200, otelMore.view(dec(otm[1]), Number(url.searchParams.get('from')) || to - 1800000, to)); }
  const relm = /^\/api\/app\/([^/]+)\/releases$/.exec(url.pathname);
  if (relm) return sendJson(res, 200, releases.view(dec(relm[1]), url.searchParams.get('rel') || ''));
  // /api/app/<이름>/stats | tx | services
  const m = /^\/api\/app\/([^/]+)\/(stats|tx|services|range)$/.exec(url.pathname);
  if (m) {
    const name = dec(m[1]);
    storage.flush(); // 방금 들어온 것까지 포함해서 읽는다
    if (m[2] === 'stats') return sendJson(res, 200, storage.appStats(name, from, to));
    if (m[2] === 'services') return sendJson(res, 200, storage.services(name, from, to));
    if (m[2] === 'range') return sendJson(res, 200, storage.appRange(name, from, to, Math.max(50, Math.min(10000, Number(q.get('apdex')) || 500))));
    return sendJson(res, 200, storage.searchTx(name, from, to, {
      service: q.get('service') || '',
      min: Number(q.get('min') || 0),
      onlyErr: q.get('error') === '1',
      errKey: q.get('ek') || '',
      limit: Math.max(1, Math.min(500, Number(q.get('limit') || 200))),
      offset: Math.max(0, Number(q.get('offset') || 0)),
      sort: q.get('sort') || 'slow',
    }));
  }

  // 브라우저: /api/web/<이름>/summary | list ,  /api/rum/trace/<번호> = 브라우저의 서버 호출과 이어진 서버 쪽 요청
  const wm = /^\/api\/web\/([^/]+)\/(summary|list|sessions|session|paths|releases|replay|settings)$/.exec(url.pathname);
  if (wm) {
    const name = dec(wm[1]);
    if (wm[2] === 'paths') { const fl = funnelsOf(name); const f = fl.find((x) => x.name === q.get('funnel')) || fl[0]; return sendJson(res, 200, { ...rum.paths(name, from, to, f ? f.steps : []), saved: f ? f.steps : [], funnel: f ? f.name : '', funnels: fl.map((x) => x.name) }); }
    if (wm[2] === 'releases') return sendJson(res, 200, rum.releases(name, from, to));
    if (wm[2] === 'replay') { ops.viewed(me, '화면 다시 보기 조회', `${name} · 방문 ${String(q.get('sid') || '').slice(0, 12)}`, req.socket.remoteAddress); return sendJson(res, 200, rum.replay(name, q.get('sid') || '')); }
    if (wm[2] === 'settings') return sendJson(res, 200, { admin: me.role === 'admin', origins: webOrigins, traffic: rum.traffic(), maps: sourcemaps.list(name), replay: storage.replayTotal(), geo: { ...geo.status(), proxy: TRUST_PROXY }, collector: `${SCHEME}://${req.headers.host}` });
    if (wm[2] === 'summary') return sendJson(res, 200, rum.summary(name, from, to));
    if (wm[2] === 'sessions') return sendJson(res, 200, rum.sessions(name, from, to, { q: q.get('q') || '', only: q.get('only') || '', sort: q.get('sort') || 'recent', page: Number(q.get('page')) || 0, cc: q.get('cc') || '' }));
    if (wm[2] === 'session') { const one = rum.session(name, q.get('sid') || ''); return one ? sendJson(res, 200, one) : sendJson(res, 404, { error: 'not found' }); }
    const type = ['page', 'ajax', 'error'].includes(q.get('type')) ? q.get('type') : 'ajax';
    return sendJson(res, 200, rum.list(name, from, to, { type, item: q.get('item') || '', sort: q.get('sort') }));
  }
  if (url.pathname.startsWith('/api/rum/trace/')) {
    storage.flush();
    const link = storage.linkOf(dec(url.pathname.slice(15)));
    return link ? sendJson(res, 200, link) : sendJson(res, 404, { error: 'not found' });
  }

  // 기간 그래프용 지표: /api/history?kind=server|app&name=&from=&to=
  if (url.pathname === '/api/history') {
    const kind = ['server', 'url', 'web'].includes(q.get('kind')) ? q.get('kind') : 'app';
    return sendJson(res, 200, storage.history(kind, q.get('name') || '', from, to));
  }
  if (url.pathname === '/api/storage') return sendJson(res, 200, storage.info());

  // 정적 파일 (대시보드)
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.join(WEB_DIR, rel);
  if (!file.startsWith(WEB_DIR + path.sep)) return res.writeHead(403).end();
  fs.readFile(file, (err, data) => {
    if (err) return res.writeHead(404).end('not found');
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', ...(path.extname(file) === '.html' ? { 'content-security-policy': CSP, 'cache-control': 'no-cache' } : {}) });
    res.end(data);
  });
};

// 요청 하나를 처리하다 예외가 나도 그 요청만 실패로 끝낸다
// ---------- 외부 연동 API 키 (읽기 전용) ----------
let apiKeys = storage.getSetting('apiKeys') || [];
let apiKeySave = 0;
function apiUser(req) {
  const h = String(req.headers.authorization || '');
  const key = h.startsWith('Bearer ') ? h.slice(7).trim() : String(req.headers['x-api-key'] || '');
  if (!/^wk_[0-9a-f]{48}$/.test(key)) return null;
  const hash = sha256(key);
  const k = apiKeys.find((x) => x.hash === hash);
  if (!k) return null;
  k.last = Date.now();
  if (k.last - apiKeySave > 60000) { apiKeySave = k.last; storage.setSetting('apiKeys', apiKeys); } // 마지막 사용 시각은 1분에 한 번만 저장
  return { name: 'API 키 · ' + k.name, role: 'viewer', api: true };
}
const safeHandler = (req, res) => {
  try { handler(req, res); } catch (e) {
    const badReq = e instanceof URIError || (e && e.code === 'ERR_INVALID_URL');
    if (!badReq) console.error('[수집 서버] 요청 처리 중 예외:', (e && e.stack) || e);
    try { if (!res.headersSent) res.writeHead(badReq ? 400 : 500, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: badReq ? '주소 형식이 잘못되었습니다' : '서버 오류' })); } catch {}
  }
};
const server = tlsFiles ? https.createServer(tlsFiles, safeHandler) : http.createServer(safeHandler);
// 수집 서버를 실수로 두 번 켠 경우: 두 번째 것이 살아남아 같은 저장 파일을 잠그거나 거짓 알림을 보내지 않게 바로 끝낸다.
server.on('error', (e) => {
  console.error(e && e.code === 'EADDRINUSE' ? `수집 서버를 시작할 수 없습니다: ${PORT}번 포트를 다른 프로그램이 쓰고 있습니다 (수집 서버가 이미 켜져 있는지 확인하세요).` : `수집 서버를 시작할 수 없습니다: ${(e && e.message) || e}`);
  process.exit(1);
});
// 열어 둔 화면(실시간 연결)도 5초마다 다시 확인한다: 계정이 지워졌거나 로그아웃됐으면 끊고, 권한이 바뀌었으면 새 권한을 따른다.
setInterval(() => {
  for (const res of clients) {
    if (!res.req) continue;
    const now = auth.empty() ? null : auth.userOf(res.req) || apiUser(res.req);
    if (now) res.me = now;
    else if (res.me) { clients.delete(res); try { res.end(); } catch { } }
  }
}, 5000).unref();
server.listen(PORT, HOST, () => {
  console.log(`수집 서버 실행: ${SCHEME}://localhost:${PORT} (수신 주소 ${HOST}${tlsFiles ? ' · HTTPS' : ''}${auth.empty() ? ' · 계정 없음: 브라우저에서 관리자 계정을 만드세요' : ''})`);
});
