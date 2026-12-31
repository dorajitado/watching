// APM 트레이서: 애플리케이션 안에서 트랜잭션과 그 안의 구간(메서드·SQL·외부호출)을
// 기록하고, 1초마다 "종료된 트랜잭션 + 진행 중인 트랜잭션"을 수집 서버로 보낸다.
const { AsyncLocalStorage } = require('node:async_hooks');
const { isMainThread, threadId } = require('node:worker_threads');
const crypto = require('node:crypto');
const os = require('node:os');

const als = new AsyncLocalStorage();

// 수집 서버 호출. 수집 서버가 자체 서명 인증서를 쓰면 그 인증서 파일을 WATCHING_CA 로 알려 준다.
// (공인 인증서면 아무 설정 없이 https:// 주소만 적으면 된다)
let CA = null;
try {
  const caFile = process.env.WATCHING_CA || '';
  if (caFile) CA = require('node:fs').readFileSync(caFile);
} catch (e) {
  console.error(`[watching] 인증서 파일을 읽을 수 없습니다: ${e.message}`);
}
// fetch 를 쓰지 않는 까닭: 답 없이 멈춘 수집 서버로 보내던 연결이 남아 있으면 애플리케이션이 그만큼(최대 10초) 늦게 꺼진다.
// http.request 는 연결을 붙잡지 않게 할 수 있다. 0.5초까지는 기다려(끝날 때 보내던 기록을 마저 보낸다) 그 뒤로는 놓아준다.
const netOf = { 'http:': require('node:http'), 'https:': require('node:https') };
const requestOf = { 'http:': netOf['http:'].request, 'https:': netOf['https:'].request }; // auto.js 가 바꾸기 전의 것
const agentOf = {}; // 애플리케이션이 쓰는 기본 연결 묶음과 섞이지 않게 따로 둔다
function callCollector(url, { method = 'GET', headers = {}, body } = {}, hop = 0) {
  return new Promise((resolve, reject) => {
    const u = new URL(url), pool = agentOf[u.protocol] || (agentOf[u.protocol] = new netOf[u.protocol].Agent({ keepAlive: true }));
    const req = requestOf[u.protocol](u, { method, headers, agent: pool, ...(CA && u.protocol === 'https:' ? { ca: CA } : {}) }, (res) => {
      if ((res.statusCode === 307 || res.statusCode === 308) && res.headers.location && hop < 3) {
        res.resume(); clearTimeout(late); clearTimeout(letGo);
        try { return resolve(callCollector(new URL(res.headers.location, u).href, { method, headers, body }, hop + 1)); } catch (e) { return reject(e); }
      }
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (text += d));
      res.on('error', reject);
      res.on('end', () => { clearTimeout(late); clearTimeout(letGo); resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => text }); });
    });
    const late = setTimeout(() => req.destroy(new Error('timeout')), 10000);
    const letGo = setTimeout(() => { if (req.socket) req.socket.unref(); else req.once('socket', (s) => s.unref()); }, 500);
    late.unref(); letGo.unref();
    req.on('error', (e) => { clearTimeout(late); clearTimeout(letGo); reject(e); });
    req.end(body);
  });
}

// 수집 서버의 주소. 두 대로 운영하면 쉼표로 여럿 적을 수 있다. 수집 서버가 짝(대기 서버)의 주소를 알려 주면 그것도 더한다.
// 지금 쓰는 곳에 닿지 않거나 "나는 대기 서버"라고 답하면 다음 주소로 보낸다.
function collectorList(value) {
  const urls = String(value).split(',').map((u) => u.trim().replace(/\/$/, '')).filter(Boolean);
  let at = 0, missed = 0;
  return {
    now: () => urls[at],
    // 다음 주소로 넘어간다. 모든 주소를 한 바퀴 돌았는데도 받는 곳이 없으면 true
    // (from: 실패한 주소. 겹쳐 보낸 것들이 뒤늦게 실패해도, 이미 옮겨 간 뒤라면 움직이지 않는다)
    // (to: 대기 서버가 알려 준 주 서버의 주소. 다시 켜져서 짝의 주소를 잊은 뒤에도 찾아갈 수 있다)
    next(from, to) { if (urls[at] !== from) return false; if (to) this.learn([to]); const i = urls.indexOf(to); at = i >= 0 && i !== at ? i : (at + 1) % urls.length; return ++missed >= urls.length; },
    ok() { missed = 0; },
    learn(list) { for (const u of (Array.isArray(list) ? list : []).slice(0, 4)) if (/^https?:\/\/[^\s,]+$/.test(u) && !urls.includes(u) && urls.length < 6) urls.push(u); },
  };
}

// ---------- 런타임 지표 (힙 · GC · 이벤트 루프) ----------
// Node.js 는 스레드 하나(이벤트 루프)가 모든 요청을 돌아가며 처리한다. 그래서 JVM 의 "스레드 수" 대신
// "이벤트 루프 지연"(한 작업이 오래 붙잡고 있어 다른 요청이 기다린 시간)을 본다.
const perf = require('node:perf_hooks');
const v8 = require('node:v8');
const LAG_RES = 20; // 재는 간격(ms). 잰 값에 이 간격이 들어 있으므로 빼야 "늦어진 시간"이 된다
const loopLag = perf.monitorEventLoopDelay({ resolution: LAG_RES });
loopLag.enable();
const gcAcc = { n: 0, ms: 0, major: 0 };
try {
  new perf.PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      gcAcc.n++;
      gcAcc.ms += e.duration;
      if (((e.detail && e.detail.kind) || e.kind) === perf.constants.NODE_PERFORMANCE_GC_MAJOR) gcAcc.major++;
    }
  }).observe({ entryTypes: ['gc'] });
} catch {}
let cpuPrev = process.cpuUsage();
let cpuAt = Date.now();
function runtimeSample() {
  const m = process.memoryUsage();
  const hs = v8.getHeapStatistics();
  const now = Date.now();
  const cu = process.cpuUsage();
  const cpu = ((cu.user - cpuPrev.user + cu.system - cpuPrev.system) / 1000 / Math.max(1, now - cpuAt)) * 100; // 코어 하나 기준 %
  cpuPrev = cu;
  cpuAt = now;
  const r = {
    lang: 'node',
    heap: m.heapUsed, heapTotal: m.heapTotal, heapMax: hs.heap_size_limit, rss: m.rss, ext: m.external,
    lag: Math.max(0, loopLag.mean / 1e6 - LAG_RES || 0), lagMax: Math.max(0, loopLag.max / 1e6 - LAG_RES || 0), // ms
    gcN: gcAcc.n, gcMs: gcAcc.ms, gcMajor: gcAcc.major,
    cpu,
    handles: typeof process._getActiveHandles === 'function' ? process._getActiveHandles().length : 0,
    socks: sockets(),
    areas: v8.getHeapSpaceStatistics().filter((s) => s.space_size > 0).map((s) => ({ name: s.space_name, used: s.space_used_size, max: s.space_size })),
    up: process.uptime(),
  };
  loopLag.reset();
  gcAcc.n = 0; gcAcc.ms = 0; gcAcc.major = 0;
  return r;
}
// 에이전트의 버전: 파일 내용의 지문. 수집 서버가 가진 것과 다르면 화면에 "옛 버전"으로 나온다
const AGENT_V = (() => { try { const fs = require('node:fs'), h = crypto.createHash('sha1'); for (const f of ['tracer.js', 'auto.js', 'reqinfo.js', 'methods.js', 'mq.js']) { try { h.update(fs.readFileSync(require('node:path').join(__dirname, f), 'utf8').replace(/\r\n/g, '\n')); } catch { h.update('-'); } } return h.digest('hex').slice(0, 7); } catch { return ''; } })();
const sockets = () => { try { let n = 0; for (const t of process.getActiveResourcesInfo()) if (t === 'TCPSocketWrap') n++; return n; } catch { return undefined; } };
const runtimeInfo = () => ({ lang: 'node', version: process.version, pid: process.pid, arch: process.arch, platform: process.platform, v8: process.versions.v8, entry: process.argv[1] || '' });

// ---------- 원격 진단 (스냅샷 · CPU 프로파일 · 힙 덤프) ----------
// 수집 서버가 전송 응답에 실어 보낸 요청을 실행하고 결과를 돌려준다. WATCHING_DIAG=0 이면 받지 않는다.
const DIAG_ON = process.env.WATCHING_DIAG !== '0';
async function runDiag(cmd, activeList) {
  if (cmd.kind === 'snapshot') {
    // 지금 이 순간: 처리 중인 요청과 멈춰 있는 위치, 실행 중인 자바스크립트 스택, 열려 있는 핸들
    let report = null;
    try { report = process.report && process.report.getReport(); } catch {}
    const handles = {};
    if (report) for (const h of report.libuv || []) handles[h.type] = (handles[h.type] || 0) + 1;
    return {
      active: activeList(),
      stack: report && report.javascriptStack ? [report.javascriptStack.message, ...(report.javascriptStack.stack || [])].slice(0, 40) : [],
      handles,
      runtime: runtimeSample(),
      heapSpaces: v8.getHeapSpaceStatistics().map((s) => ({ name: s.space_name, used: s.space_used_size, size: s.space_size })),
    };
  }
  if (cmd.kind === 'cpu') {
    // 몇 초 동안 어떤 함수가 CPU 를 썼는지 (자기 시간 기준 상위)
    const sec = Math.min(30, Math.max(2, Number(cmd.sec) || 10));
    const { Session } = require('node:inspector');
    const session = new Session();
    session.connect();
    const post = (m, p) => new Promise((ok, no) => session.post(m, p, (e, r) => (e ? no(e) : ok(r))));
    try {
      await post('Profiler.enable');
      await post('Profiler.start');
      await new Promise((r) => setTimeout(r, sec * 1000));
      const { profile } = await post('Profiler.stop');
      const self = new Map();
      const dt = profile.timeDeltas || [];
      const byId = new Map(profile.nodes.map((n) => [n.id, n]));
      let total = 0;
      (profile.samples || []).forEach((id, i) => {
        const n = byId.get(id);
        const us = dt[i] || 0;
        total += us;
        if (!n) return;
        const f = n.callFrame;
        const key = `${f.functionName || '(이름 없는 함수)'}|${f.url}|${f.lineNumber + 1}`;
        self.set(key, (self.get(key) || 0) + us);
      });
      const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k, us]) => {
        const [fn, url, line] = k.split('|');
        return { fn, file: url.replace(/^file:\/\/\//, ''), line: Number(line), ms: us / 1000, pct: total ? (us / total) * 100 : 0 };
      });
      return { sec, totalMs: total / 1000, top };
    } finally {
      session.disconnect();
    }
  }
  if (cmd.kind === 'heap') {
    // 힙 덤프는 메모리 내용(개인정보 포함 가능)이 들어 있어 수집 서버로 보내지 않고, 그 서버의 디스크에만 남긴다
    const file = require('node:path').join(os.tmpdir(), `watching-${process.pid}-${Date.now()}.heapsnapshot`);
    const t0 = Date.now();
    v8.writeHeapSnapshot(file);
    return { file, bytes: require('node:fs').statSync(file).size, tookMs: Date.now() - t0, host: os.hostname(), heapSpaces: v8.getHeapSpaceStatistics().map((s) => ({ name: s.space_name, used: s.space_used_size, size: s.space_size })) };
  }
  if (cmd.kind === 'env') return environment();
  throw new Error('모르는 진단 종류: ' + cmd.kind);
}
// 실행 환경: 환경 변수 · 실행 옵션 · 불러온 라이브러리의 버전. 비밀을 뜻하는 값은 여기서 가린 뒤에 보낸다
const ENV_SECRET = /pass(?!ive|enger|age|es\b)|passwd|pwd|(^|[_.\-])pw$|passphrase|secret|token|credential|authoriz|(^|[_.\-])auth$|(api|access|private|encrypt\w*|sign\w*|master|account|storage|license|_|-|\.)key$|^key$|jwt|cookie|session_?id|dsn$|salt$|webhook|access_?key|private_?key/i;
// 이름으로는 모르지만 무작위 키처럼 생긴 값 (글자와 숫자가 섞인 20자 넘는 한 덩어리). 커밋 번호처럼 남겨도 되는 것은 이름으로 가려낸다
const RANDOM = (k, v) => /^[A-Za-z0-9+=_-]{20,}$/.test(v) && /\d.*\d.*\d/.test(v) && /[A-Za-z].*[A-Za-z]/.test(v) && !/sha|commit|revision|digest|hash|version|build|image|host|name|region|zone|node|pod|_id$|\.id$/i.test(k);
// 글 속에 띄어 쓴 비밀: "app --db-password abc" (JAVA_TOOL_OPTIONS · 실행 명령을 담은 환경 변수 등)
const SPACED = /(^|[\s"'=])(--?(?:[\w.\-]*(?:pass(?!ive|enger|age|es\b)|pwd|secret|token|credential|(?:api|access|private)[-_]?key)[\w.\-]*|(?:[\w.\-]*[_.\-])?(?:pw|auth|key))\s+)(?!--|-\w(?:\s|$))("[^"]*"|'[^']*'|\S+)/gi;
const envSafe = (k, v) => (v === '' || (/^(old)?pwd$/i.test(k) && /^(\/|[A-Za-z]:[\\/])/.test(v)) ? v : ENV_SECRET.test(k) || RANDOM(k, String(v)) ? '***' : String(v).slice(0, 2000)
  .replace(/([a-z][\w+.\-]*:\/\/)([^/@\s"']*)@/gi, '$1***@')
  .replace(/\b([\w.\-]*(?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key|accountkey|sharedaccesskey)[\w.\-]*\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;&,"']+)/gi, '$1***')
  .replace(SPACED, '$1$2***')
  .replace(/eyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, '***'));
// 실행 명령의 인자 목록: --password=abc 는 값만, --password abc 처럼 띄어 쓴 것은 다음 칸을 가린다. 주소나 띄어쓰기가 든 글은 = 앞에도 비밀이 있을 수 있어 통째로 본다
function argsSafe(list) {
  let hide = false;
  return list.map((a) => {
    const mine = hide && !/^(--|-\w?$)/.test(a);
    hide = !mine && /^--?[\w.\-]+$/.test(a) && ENV_SECRET.test(a);
    if (mine) return '***';
    const m = /^((?:(?!:\/\/)[^\s=])+)=/.exec(a); // 이름=값
    if (m) return m[0] + envSafe(m[1], a.slice(m[0].length));
    const s = envSafe('', a), i = s.indexOf('=');
    return i > 0 && ENV_SECRET.test(s.slice(0, i)) ? s.slice(0, i + 1) + '***' : s;
  });
}
function environment() {
  const fs = require('node:fs'), path = require('node:path'), libs = new Map();
  const add = (dir, n) => {
    if (libs.has(dir)) { libs.get(dir)[2] += n; return; }
    let j = null; try { j = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch {}
    if (j && j.name) libs.set(dir, [String(j.name), String(j.version || ''), n]);
  };
  for (const f of Object.keys(require.cache || {})) { const i = f.lastIndexOf('node_modules' + path.sep); if (i < 0) continue; const p = f.slice(i + 13).split(path.sep); add(f.slice(0, i + 13) + p.slice(0, p[0][0] === '@' ? 2 : 1).join(path.sep), 1); }
  // import 로 부른 것은 위 목록에 없으므로 package.json 에 적힌 것도 본다
  for (let d = path.dirname(process.argv[1] || process.cwd()), i = 0; i < 6; i++) {
    let j = null; try { j = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')); } catch {}
    if (j) { for (const n of Object.keys(j.dependencies || {}).slice(0, 500)) add(path.join(d, 'node_modules', ...n.split('/')), 0); break; }
    const up = path.dirname(d); if (up === d) break; d = up;
  }
  return { env: Object.entries(process.env).sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(0, 500).map(([k, v]) => [k, envSafe(k, v || '')]), args: argsSafe(process.execArgv.slice(0, 50)), props: Object.entries(process.versions).map(([k, v]) => [k, String(v)]), libs: [...libs.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(0, 2000) };
}

// ---------- 상시 프로파일링 ----------
// 평소에도 1분마다 몇 초씩 "어느 함수가 CPU 를 썼나"를 떠서 호출 경로별 시간으로 돌려준다 (불꽃 그래프의 재료).
// 10ms 간격으로 표본만 뜨므로 애플리케이션이 느려지지 않는다.
async function profileStacks(sec) {
  const { Session } = require('node:inspector');
  const session = new Session();
  session.connect();
  const post = (m, p) => new Promise((ok, no) => session.post(m, p, (e, r) => (e ? no(e) : ok(r))));
  try {
    await post('Profiler.enable');
    await post('Profiler.setSamplingInterval', { interval: 10000 });
    const t0 = performance.now();
    await post('Profiler.start');
    const stall = performance.now() - t0; // 시작할 때 애플리케이션이 멈춘 시간 (메모리에 든 것이 많을수록 길다)
    await new Promise((r) => { const t = setTimeout(r, sec * 1000); if (t.unref) t.unref(); });
    const { profile } = await post('Profiler.stop');
    const byId = new Map(profile.nodes.map((n) => [n.id, n]));
    const parent = new Map();
    for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
    // 라이브러리 코드는 node_modules 부터 남겨, 내 코드와 구분할 수 있게 한다
    // Node 자체의 코드는 node: 로, 이 에이전트의 코드는 watching: 으로 시작하게 적어 내 코드로 잘못 세지 않게 한다
    const here = __dirname.replace(/\\/g, '/').replace(/^\//, '').toLowerCase() + '/';
    const short = (url) => { const u = String(url || '').replace(/^file:\/\/\/?/, '').replace(/\\/g, '/'); if (u.startsWith('node:')) return u; const rel = u.replace(/^\//, ''); if (rel.toLowerCase().startsWith(here) && /^(tracer|auto|methods|mq|reqinfo|browser)\.js$|^vendor\//.test(rel.slice(here.length))) return 'watching:' + rel.slice(here.length); const i = u.lastIndexOf('node_modules/'); return i >= 0 ? u.slice(i).slice(0, 90) : u.split('/').slice(-2).join('/'); };
    const label = (n) => { const f = n.callFrame; return f.url ? `${f.functionName || '(이름 없는 함수)'} (${short(f.url)}:${f.lineNumber + 1})` : f.functionName || '(이름 없는 함수)'; };
    const paths = new Map(); // 노드 → 바깥에서 안쪽으로의 함수 이름 줄
    const pathOf = (id) => {
      if (paths.has(id)) return paths.get(id);
      const out = [];
      for (let cur = id, i = 0; cur != null && i < 200; cur = parent.get(cur), i++) { const n = byId.get(cur); if (n && n.callFrame.functionName !== '(root)') out.push(label(n)); }
      out.reverse();
      paths.set(id, out);
      return out;
    };
    const acc = new Map();
    const dt = profile.timeDeltas || [];
    let total = 0, idle = 0;
    (profile.samples || []).forEach((id, i) => {
      const us = Math.max(0, dt[i] || 0);
      total += us;
      const n = byId.get(id);
      if (!n) return;
      if (n.callFrame.functionName === '(idle)') { idle += us; return; } // 쉬는 시간은 따로 센다
      const key = pathOf(id).slice(-60).join('\n');
      if (key) acc.set(key, (acc.get(key) || 0) + us);
    });
    const stacks = [...acc].sort((a, b) => b[1] - a[1]).slice(0, 200).map(([k, us]) => [k.split('\n'), Math.round(us / 10) / 100]);
    return { sec, totalMs: total / 1000, idleMs: idle / 1000, stacks, stall };
  } finally {
    session.disconnect();
  }
}

// ---------- 함수 흐름 ----------
// methods.js 가 내 코드의 함수마다 붙여 둔 코드가 아래 객체를 부른다. 요청을 처리하는 중이 아니면 아무 일도 하지 않는 NOOP 을 준다.
const FN_STEPS = 300, FN_CALLS = 5000; // 요청 하나에 줄로 남기는 함수 수 · 재는 횟수의 한도
const NOOP = { s: (v) => v, r: (v) => v, v: (v) => v, c() {}, e() {} };
const FUNCS = []; // 번호 → { name, src, file }
// 지금 실행 중인 함수. 비동기 작업을 따라 이어지므로, DB 풀이 나중에 실행한 쿼리나 타이머 안에서 부른 함수도 부른 함수 아래에 붙는다.
const fnAls = new AsyncLocalStorage();
class Frame {
  constructor(tx, node, up, prev) { this.tx = tx; this.node = node; this.up = up; this.prev = prev; this.sync = true; this.ok = false; this.t0 = performance.now(); }
  s(v) { if (this.sync) fnAls.enterWith(this.prev); return v; } // 첫 await 직전: 부른 쪽으로 돌아가므로 그 함수로 돌려놓는다
  back() { this.sync = false; if (fnAls.getStore() !== this) fnAls.enterWith(this); }
  r(v) { this.back(); return v; } // await 뒤: 다시 이 함수다
  v(x) { this.ok = true; if (x instanceof Promise) this.node.tail = true; return x; } // 정상으로 끝났다 (예외면 여기를 지나지 않는다)
  c(e) { if (fnAls.getStore() !== this) this.back(); if (e !== undefined) noteError(this.tx, e); } // catch · finally 안
  e() {
    if (this.sync) fnAls.enterWith(this.prev);
    const tx = this.tx, n = this.node;
    if (tx.closed) return; // 응답이 나간 뒤에도 도는 함수
    n.ms += performance.now() - this.t0;
    n.open--;
    tx.fn = this.up;
    if (!n.rec) return;
    n.rec.el = Math.round(n.ms * 100) / 100;
    if (this.ok) return;
    // 예외로 끝났다: 무슨 예외인지는 잡힌 곳에서 적는다. 바깥으로 이어지는 예외가 아니면 새 예외다.
    const f = tx.failed;
    if (f.length && f[f.length - 1].p !== n.i) f.length = 0;
    f.push(n.rec);
  }
}
// 예외는 처음 난 함수(가장 안쪽)에만 적는다. SQL · 외부 호출이 이미 적은 예외면 또 적지 않는다.
function noteError(tx, e) {
  if (!tx.failed) return;
  const rec = tx.failed[0];
  if (!rec) return;
  tx.failed.length = 0;
  if (e === tx.lastErr || rec.err) return;
  tx.lastErr = e;
  rec.err = say(e).slice(0, 2000);
  if (e && e.stack) rec.stack = stackOf(e);
}
// 예외 스택에서 이 에이전트가 감싸며 생긴 줄은 뺀다: 사용자의 코드에 없는 파일이라 헷갈리기만 한다
const OWN = ['tracer.js', 'auto.js', 'mq.js'].map((f) => __filename.replace(/[^\\/]+$/, f));
const stackOf = (e) => String(e.stack).split('\n').filter((l) => !OWN.some((f) => l.includes(f))).join('\n').slice(0, 3000);
// 예외를 한 줄로. throw null · throw undefined 처럼 아무 값이나 던질 수 있고, 글로 바꾸다 예외가 나는 값도 있다 (여기서 던지면 애플리케이션의 예외가 바뀐다)
const say = (e) => { try { return String((e && e.message) || e); } catch { return '알 수 없는 예외'; } };
let txOpen = 0; // 처리 중인 요청 수. 하나도 없으면 곧바로 돌려보낸다
function enterFunction(id) {
  if (!txOpen) return NOOP;
  const tx = als.getStore();
  if (!tx || tx.closed || ++tx.calls > FN_CALLS) return NOOP;
  const prev = fnAls.getStore();
  const up = prev && prev.tx === tx ? prev : null;
  const box = up ? up.node : tx.top;
  let node = box.last;
  if (node && node.id === id && !node.kids && !node.open && node.rec && !node.rec.err) { node.rec.n = (node.rec.n || 1) + 1; node.open++; } // 같은 함수를 이어서 또 부르면 한 줄에 횟수로 모은다
  else {
    node = { id, rec: null, i: box.i, kids: 0, open: 1, ms: 0, last: null, tail: false };
    if (tx.steps.length < FN_STEPS) {
      const f = FUNCS[id];
      node.rec = { t: 'method', name: f.name, target: f.file, src: f.src, off: Math.max(0, Date.now() - tx.start), el: 0, err: null, p: box.i >= 0 ? box.i : undefined };
      node.i = tx.steps.length;
      tx.steps.push(node.rec);
      tx.nodes.push(node);
      box.kids++;
      box.last = node;
    }
  }
  const f = new Frame(tx, node, up, prev);
  tx.fn = f; // 처리 중 요청 화면에 보일 이름
  fnAls.enterWith(f);
  return f;
}
// 요청이 끝날 때: 약속(Promise)만 돌려주고 먼저 끝난 함수는, 그 함수가 부른 일이 끝난 때까지를 걸린 시간으로 본다
function closeFunctions(tx, error) {
  tx.closed = true;
  if (error) noteError(tx, error);
  const total = Date.now() - tx.start;
  for (let i = tx.nodes.length - 1; i >= 0; i--) {
    const n = tx.nodes[i];
    if (n.open > 0) n.rec.el = Math.max(n.rec.el, total - n.rec.off);
    if (n.tail) { let end = n.rec.off + n.rec.el; for (let k = n.i + 1; k < tx.steps.length; k++) if (tx.steps[k].p === n.i) end = Math.max(end, tx.steps[k].off + tx.steps[k].el); n.rec.el = Math.round((end - n.rec.off) * 100) / 100; }
  }
  tx.nodes = tx.failed = tx.fn = null;
}

// key: 수집 서버의 프로젝트 키. 수집 서버와 다른 서버에서 보낼 때 필요하다.
function createTracer({ agent, collector: where = 'http://127.0.0.1:7700', key = '' }) {
  const urls = collectorList(where);
  const send = (body) => callCollector(`${urls.now()}/ingest`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-watching-key': key }, body });
  let took = false; // 이 프로세스가 요청을 받은 적이 있는가
  const active = new Map(); // 진행 중인 트랜잭션
  const pools = new Map(); // DB 커넥션 풀: 이름 → { stat(), n, sum, max } (획득 대기 시간 누적)
  let tick = 0;
  const running = new Set(); // 실행 중인 진단 요청
  // 느린 요청이 몰리면 CPU 프로파일을 스스로 떠 둔다 (코드에 표시하지 않아도 어떤 함수가 시간을 썼는지 남는다).
  // WATCHING_AUTO_PROFILE_MS: 이 시간(기본 3000ms)을 넘긴 요청이 1분 안에 3건이면 10초 동안 뜬다. 한 번 뜨면 10분은 쉰다. 0 이면 끈다.
  const AUTO_MS = process.env.WATCHING_AUTO_PROFILE_MS === undefined ? 3000 : Number(process.env.WATCHING_AUTO_PROFILE_MS) || 0;
  const AUTO_REST = Number(process.env.WATCHING_AUTO_PROFILE_REST_MS) || 600000;
  const slowAt = [];
  let autoLast = 0;
  function autoProfile(elapsed, service) {
    if (!AUTO_MS || !DIAG_ON || elapsed < AUTO_MS) return;
    const now = Date.now();
    slowAt.push(now);
    while (slowAt.length && slowAt[0] < now - 60000) slowAt.shift();
    if (slowAt.length < 3 || now - autoLast < AUTO_REST || running.has('auto')) return;
    autoLast = now;
    running.add('auto');
    const why = `${AUTO_MS / 1000}초를 넘긴 요청이 1분 안에 ${slowAt.length}건 (마지막: ${service})`;
    runDiag({ kind: 'cpu', sec: 10 }, activeList)
      .then((result) => send(JSON.stringify({ type: 'diag', agent, auto: true, kind: 'cpu', ok: true, why, result })))
      .catch(() => {})
      .finally(() => running.delete('auto'));
  }
  // 상시 프로파일링: WATCHING_PROFILE=0 이면 끈다. WATCHING_PROFILE_EVERY_MS(기본 60초)마다 WATCHING_PROFILE_SEC(기본 5초)씩 뜬다.
  const PROF_ON = process.env.WATCHING_PROFILE !== '0' && DIAG_ON;
  const PROF_EVERY = Math.max(5000, Number(process.env.WATCHING_PROFILE_EVERY_MS) || 60000);
  const PROF_SEC = Math.min(30, Math.max(1, Number(process.env.WATCHING_PROFILE_SEC) || 5));
  if (PROF_ON) {
    // 프로파일러는 켜는 순간 메모리를 한 번 훑느라 애플리케이션이 멈춘다 (100MB 에 50ms 쯤). 멈춘 시간의 3000배는 쉬고, 300MB 가 넘으면 뜨지 않는다.
    // 그사이 CPU 를 거의 쓰지 않았으면(코어 하나의 1% 미만) 볼 것이 없으므로 켜지 않는다.
    // 느린 요청이 몰릴 때 스스로 뜨는 것과 화면에서 직접 뜨는 것은 그대로 된다. WATCHING_PROFILE=1 이면 크기와 상관없이 뜬다.
    const HEAP_MAX = process.env.WATCHING_PROFILE === '1' ? Infinity : 300e6;
    let quietUntil = 0, saidBig = false, cpu0 = process.cpuUsage(), at0 = performance.now();
    const timer = setInterval(() => {
      if (!isMainThread && !took) return;
      const now = performance.now(), used = process.cpuUsage(cpu0), busy = (used.user + used.system) / 1000 / Math.max(1, now - at0);
      cpu0 = process.cpuUsage(); at0 = now;
      if (now < quietUntil || (busy < 0.01 && process.env.WATCHING_PROFILE !== '1')) return;
      const heap = process.memoryUsage().heapUsed;
      if (heap > HEAP_MAX) {
        if (!saidBig) { saidBig = true; console.error(`[watching] 메모리를 많이 써서(${Math.round(heap / 1e6)}MB) 상시 프로파일링은 쉽니다. 켤 때마다 애플리케이션이 잠깐 멈추기 때문입니다. 그래도 켜려면 WATCHING_PROFILE=1 로 실행하세요.`); }
        return;
      }
      if (running.size) return; // 다른 진단(직접 뜨는 CPU 프로파일 등)이 도는 동안은 건너뛴다
      running.add('profile');
      profileStacks(Math.min(PROF_SEC, PROF_EVERY / 1000 / 2))
        .then(({ stall, ...r }) => { quietUntil = performance.now() + stall * 3000; return send(JSON.stringify({ type: 'profile', agent, inst: INST, lang: 'node', ...r })); })
        .catch(() => {})
        .finally(() => running.delete('profile'));
    }, PROF_EVERY);
    if (timer.unref) timer.unref();
  }
  // 오래 걸리는 요청이 지금 어느 함수에서 무엇을 기다리는지 적어 둔다 (액티브 스택).
  // Node.js 는 기다리는 동안 스레드의 스택이 비어 있으므로, 따라가고 있는 함수들을 안쪽부터 적는다.
  // WATCHING_STACK_MS(기본 1000): 이 시간의 1배 · 3배 · 6배 · 10배, 그 뒤로는 10배마다 20번까지. 0 이면 끈다.
  const STACK_MS = process.env.WATCHING_STACK_MS === undefined ? 1000 : Number(process.env.WATCHING_STACK_MS) || 0;
  const stackDue = (n) => (n < 4 ? [1, 3, 6, 10][n] : (n - 2) * 10) * STACK_MS;
  function sampleStacks(now) {
    if (!STACK_MS) return;
    for (const t of active.values()) {
      const off = now - t.start;
      if (t.stackAt >= 20 || off < stackDue(t.stackAt)) continue;
      const lines = [], c = t.current;
      if (c) lines.push(`[${c.t === 'sql' ? 'SQL' : c.t === 'api' ? '외부 호출' : c.t === 'conn' ? 'DB 연결' : '구간'}] ${c.target ? c.target + ' ' : ''}${String(c.name).slice(0, 300)}`);
      for (let f = t.fn; f && lines.length < 50; f = f.up) if (f.node.rec) lines.push(`${f.node.rec.name}(${f.node.rec.src || f.node.rec.target || ''})`);
      if (lines.length) t.stk.push({ off, st: c ? 'WAITING' : 'RUNNABLE', s: lines.join('\n') });
      while (t.stackAt < 20 && off >= stackDue(t.stackAt)) t.stackAt++;
    }
  }
  const activeList = (now = Date.now()) => [...active.values()].map((t) => ({
    id: t.id, service: t.service, elapsed: now - t.start, start: t.start, step: t.current ? `${t.current.t}: ${String(t.current.name).slice(0, 2000)}` : t.fn && t.fn.node.rec ? `method: ${t.fn.node.rec.name}` : '',
    on: t.current ? t.current.target || undefined : undefined, ip: t.ip, fwd: t.fwd, trace: t.parent || t.out ? t.trace : undefined, sqlCount: t.sqlCount, apiCount: t.apiCount, stk: t.stk[t.stk.length - 1],
  }));
  let finished = []; // 아직 보내지 않은 종료 트랜잭션

  // HTTP 요청 하나를 트랜잭션으로 감싼다.
  // rum: 브라우저 에이전트가 요청에 실어 보낸 번호(x-watching-rum 헤더). 있으면 브라우저 화면과 이어 볼 수 있다.
  // parent: 호출한 쪽 서비스가 요청에 실어 보낸 traceparent 헤더(W3C 표준). 있으면 같은 추적 번호를 이어받는다.
  // who.http: 끝났을 때 부르면 요청 정보(주소 · 헤더 · 응답 코드)를 돌려주는 함수 (reqinfo.js)
  // who: { ip, fwd } 접속한 쪽의 주소와 X-Forwarded-For 머리글. 어느 것이 진짜 주소인지는 수집 서버가 가린다. WATCHING_CLIENT_IP=0 이면 보내지 않는다.
  async function transaction(service, handler, rum, parent, who) {
    const up = /^00-([0-9a-f]{32})-([0-9a-f]{16})-/.exec(String(parent || '').trim().toLowerCase());
    const tx = {
      trace: up ? up[1] : crypto.randomBytes(16).toString('hex'), // 여러 서비스를 거치는 요청 전체에 붙는 번호
      parent: up ? up[2] : undefined, // 호출한 쪽의 (요청 ID 12자리 + 구간 번호 4자리)
      out: false, // 다른 서비스를 부르며 번호를 넘겼는가
      rum: rum ? String(rum).slice(0, 32) : undefined,
      ip: who && who.ip ? String(who.ip).slice(0, 64) : undefined,
      fwd: who && who.fwd ? String(who.fwd).slice(-300) : undefined,
      id: crypto.randomBytes(6).toString('hex'),
      service,
      start: Date.now(),
      steps: [],
      current: null,
      sqlTime: 0,
      sqlCount: 0,
      apiTime: 0,
      apiCount: 0,
      dbc: 0, dbcN: 0, // DB 연결을 받기까지 기다린 시간 · 횟수
      stk: [], stackAt: 0,
      more: 0, fn: null, calls: 0, closed: false, failed: [], nodes: [], lastErr: null, top: { i: -1, kids: 0, last: null },
    };
    txOpen++;
    active.set(tx.id, tx); took = true;
    let error = null, thrown = null;
    try {
      return await als.run(tx, handler);
    } catch (e) {
      thrown = e;
      error = say(e);
      throw e;
    } finally {
      txOpen--;
      active.delete(tx.id);
      closeFunctions(tx, thrown);
      const end = Date.now();
      autoProfile(end - tx.start, tx.service);
      finish({
        id: tx.id,
        trace: tx.parent || tx.out ? tx.trace : undefined,
        parent: tx.parent,
        rum: tx.rum,
        ip: tx.ip,
        fwd: tx.fwd,
        http: who && who.http ? who.http() : undefined,
        service: tx.service,
        start: tx.start,
        end,
        elapsed: end - tx.start,
        error,
        sqlTime: r2(tx.sqlTime),
        sqlCount: tx.sqlCount,
        apiTime: r2(tx.apiTime),
        apiCount: tx.apiCount,
        dbc: tx.dbcN ? tx.dbc : undefined,
        dbcN: tx.dbcN || undefined,
        stk: tx.stk.length ? tx.stk : undefined,
        moreSteps: tx.more || undefined, // 500개를 넘어 남기지 못한 구간 수
        steps: tx.steps,
      });
    }
  }

  // ---------- 몰리는 요청 막기 ----------
  // 화면("몰림 막기")에서 정한 수보다 많은 요청이 한꺼번에 들어오면, 넘친 요청은 애플리케이션에 넘기지 않고 안내 화면으로 바로 답한다.
  // 수집 서버와 5분 넘게 끊기면 스스로 푼다 (끄고 싶을 때 끌 수 없는 상태로 남지 않게). WATCHING_CONTROL=0 이면 이 기능을 받지 않는다.
  const CONTROL_ON = process.env.WATCHING_CONTROL !== '0';
  const CONTROL_LOST = Number(process.env.WATCHING_CONTROL_LOST_MS) || 300000;
  let ctl = null, lastOk = Date.now();
  let blocked = new Map(); // 막은 기능 → 건수
  const hit = (pat, path) => (pat.endsWith('*') ? path.startsWith(pat.slice(0, -1)) : path === pat);
  // 규칙은 화면에 한글로 적을 수 있고, 요청의 주소는 %EC%A3%BC 처럼 온다. 둘 다 맞춰 본다
  const plain = (path) => { if (!path.includes('%')) return path; try { return decodeURIComponent(path); } catch { return path; } };
  // 들여보내면 "나갈 때 부를 함수"를, 막아야 하면 false 를, 제한이 없으면 null 을 돌려준다
  function gate(method, route, url) {
    const c = ctl;
    if (!c || !c.on || Date.now() - lastOk > CONTROL_LOST) return null;
    const path = String(url || '/').split('?')[0];
    const text = plain(path);
    if (c.skip.some((s) => hit(s, path) || hit(s, text))) return null;
    const i = c.rules.findIndex((r) => hit(r.path, path) || hit(r.path, route) || hit(r.path, text) || hit(r.path, plain(route)));
    if ((c.max && c.all >= c.max) || (i >= 0 && c.by[i] >= c.rules[i].max)) {
      const name = `${method} ${route}`;
      if (blocked.has(name) || blocked.size < 200) blocked.set(name, (blocked.get(name) || 0) + 1);
      return false;
    }
    c.all++;
    if (i >= 0) c.by[i]++;
    let out = false;
    return () => { if (out) return; out = true; c.all--; if (i >= 0) c.by[i]--; };
  }
  // 막은 요청에 줄 답. 브라우저에는 안내 화면(잠시 뒤 스스로 다시 연다), 그 밖에는 JSON.
  function busyReply(method, accept) {
    const c = ctl || {};
    const wait = (c.retry || 5) + Math.floor(Math.random() * (c.retry || 5)); // 모두가 같은 순간에 다시 오지 않게 흩어 놓는다
    const html = String(accept || '').includes('text/html');
    const body = String((html ? (method === 'GET' || method === 'HEAD' ? c.page : c.stay) : c.json) || '').split('{{s}}').join(String(wait));
    return { status: 503, headers: { 'content-type': html ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8', 'retry-after': String(wait), 'cache-control': 'no-store', 'x-watching-busy': '1' }, body };
  }
  function setControl(c) {
    const list = (v) => (Array.isArray(v) ? v : []);
    ctl = { ...c, rules: list(c.rules).filter((r) => r && r.path && r.max > 0), skip: list(c.skip).map(String), all: 0 };
    ctl.by = ctl.rules.map(() => 0);
  }

  // 요청 하나에 줄로 남기는 구간 수. 넘친 것은 세기만 한다 (수집 서버도 500개까지만 받는다)
  const MAX_STEPS = 500;
  // 트랜잭션 안의 한 구간. type: 'method' | 'sql' | 'api'
  const r2 = (ms) => Math.round(ms * 100) / 100;
  async function step(type, name, target, fn) {
    const tx = als.getStore();
    // 요청이 끝난 뒤에도 도는 일(요청이 켜 둔 타이머 · 뒤에서 도는 작업)은 그 요청의 것이 아니다. 적으면 끝난 요청이 메모리에서 지워지지 않고 계속 커진다
    if (!tx || tx.closed) return fn({});
    const rec = { t: type, name, target, off: Date.now() - tx.start, el: 0, err: null };
    const by = fnAls.getStore(), box = by && by.tx === tx ? by.node : tx.top; // 어느 함수가 불렀는가
    if (box.i >= 0) rec.p = box.i;
    box.kids++;
    box.last = null;
    if (tx.steps.length < MAX_STEPS) tx.steps.push(rec); else tx.more++;
    const outer = tx.current;
    tx.current = rec;
    const t0 = performance.now();
    try {
      return await fn(rec); // 구간 기록을 넘겨 행 수 같은 부가 정보를 적을 수 있게 한다
    } catch (e) {
      rec.err = say(e);
      tx.lastErr = e;
      if (e && e.stack) rec.stack = stackOf(e); // 어디서 난 예외인지
      throw e;
    } finally {
      rec.el = r2(performance.now() - t0);
      if (type === 'sql') {
        tx.sqlTime += rec.el;
        tx.sqlCount++;
      } else if (type === 'api') {
        tx.apiTime += rec.el;
        tx.apiCount++;
      }
      tx.current = outer;
    }
  }

  // 배포 버전: WATCHING_RELEASE, 없으면 실행한 폴더의 package.json version
  let RELEASE = String(process.env.WATCHING_RELEASE || '').slice(0, 60);
  if (!RELEASE) { try { RELEASE = String(JSON.parse(require('fs').readFileSync(require('path').join(process.cwd(), 'package.json'), 'utf8')).version || '').slice(0, 60); } catch {} }
  const logBuf = [];
  // 수집 서버에 닿지 않으면 끝난 요청을 모아 두었다가 다시 보낸다 (애플리케이션 메모리를 지키려고 이 건수까지만).
  // 건수만 세면 SQL 이 많은 요청이 쌓일 때 애플리케이션이 메모리 부족으로 죽는다: 크기로도 막는다. WATCHING_HOLD_MB(기본 20)
  const MAX_HELD = Math.max(0, Number(process.env.WATCHING_HOLD_TX || 20000));
  const MAX_BYTES = Math.max(1, Number(process.env.WATCHING_HOLD_MB) || 20) * 1e6;
  const SEND_BYTES = 1500000, TRY_BYTES = 200000; // 한 번에 보내는 크기 · 닿지 않는 동안 다시 해 볼 때의 크기 (글로 바꾸는 동안 애플리케이션이 멈추므로 작게)
  const SIZE = Symbol('size'); // 이름이 글자가 아니므로 보내는 글에는 들어가지 않는다
  let held = 0; // finished 에 든 것의 크기를 모두 더한 값 (어림)
  const len = (v) => (typeof v === 'string' ? v.length : 0);
  function sizeOf(x) {
    let n = 1000;
    for (const s of x.steps) {
      n += 150 + len(s.name) + len(s.target) + len(s.err) + len(s.stack) + len(s.raw);
      if (s.params) for (const v of s.params) n += 10 + len(v);
      if (s.preview) n += 200 + s.preview.rows.length * s.preview.cols.length * 40;
    }
    if (x.stk) for (const k of x.stk) n += 50 + len(k.s);
    return n;
  }
  function trim() {
    if (held <= MAX_BYTES && finished.length <= MAX_HELD) return;
    let i = 0; // 한도의 9할까지 한꺼번에 덜어 낸다 (한 건 올 때마다 배열을 밀지 않게)
    while (i < finished.length && (held > MAX_BYTES * 0.9 || finished.length - i > MAX_HELD * 0.9)) held -= finished[i++][SIZE];
    finished.splice(0, i); // 오래된 것부터 버린다
    lostTx += i;
  }
  function finish(x) { x[SIZE] = sizeOf(x); held += x[SIZE]; finished.push(x); trim(); }
  function take(max) {
    let i = 0, n = 0;
    while (i < finished.length && i < 2000 && (!i || n + finished[i][SIZE] <= max)) n += finished[i++][SIZE];
    held -= n;
    return finished.splice(0, i);
  }
  const INST = `${os.hostname()}:${process.pid}${isMainThread ? '' : `:${threadId}`}`; // 같은 이름으로 여러 대가 돌 때 서로를 구분한다
  let lostTx = 0, lostSaid = 0;
  function keep(batch) {
    for (const x of batch) held += x[SIZE];
    finished = batch.concat(finished);
    trim();
  }
  setInterval(() => {
    if (lostTx > lostSaid) { console.error(`[watching] 요청 기록 ${lostTx - lostSaid}건을 보내지 못하고 버렸습니다 (수집 서버에 닿지 않음). 애플리케이션에는 영향이 없습니다.`); lostSaid = lostTx; }
  }, 60000).unref();
  // 붙었는지 로그 한 줄로 알린다 (상태가 바뀔 때만)
  let told = '';
  const tell = (state) => {
    if (told === state) return;
    told = state;
    if (state === 'ok') console.error(`[watching] 수집 서버에 연결됨: ${agent} → ${urls.now()}`);
    else if (state === 401) console.error(`[watching] 수집 서버가 프로젝트 키를 거부했습니다. WATCHING_KEY 를 확인하세요 (${urls.now()})`);
    else if (state === 'down') console.error(`[watching] 수집 서버에 닿지 않습니다: ${urls.now()} (계속 다시 시도합니다. 애플리케이션에는 영향이 없습니다)`);
    else console.error(`[watching] 수집 서버가 기록을 받지 않았습니다 (응답 ${state}): ${urls.now()}`);
  };
  // 한 번에 하나만 보낸다. 닿지 않는 수집 서버로 매초 새로 보내면 접속(주소 찾기)이 겹쳐 쌓이는데,
  // Node 는 주소 찾기를 앱과 함께 쓰는 네 자리에서 처리하므로 앱이 다른 서비스를 부를 때까지 느려진다.
  // 실패하면 조금씩 더 쉰다(최대 4초). 그동안의 기록은 모아 두었다가 함께 보낸다.
  let sending = false, failed = 0, restUntil = 0;
  const boss = () => { if (took) return false; const c = require('node:cluster'); return c.isPrimary && Object.keys(c.workers || {}).length > 0; }; // 일꾼만 띄우고 요청은 받지 않는 프로세스인가 (cluster)
  const slim = (x) => {
    const long = x.steps.filter((s) => (s.name && s.name.length > 1000) || s.raw || s.stack || s.preview || s.params);
    if (long.length) { for (const s of long) { s.name = String(s.name || '').slice(0, 1000); delete s.raw; delete s.stack; delete s.preview; delete s.params; } return true; }
    if (x.steps.length <= 20) return false;
    const n = Math.floor(x.steps.length / 2);
    x.moreSteps = (x.moreSteps || 0) + x.steps.length - n;
    x.steps = x.steps.slice(0, n);
    return true;
  };
  const flush = (round) => {
    const now = Date.now();
    if (sending || (!round && now < restUntil)) return;
    if (!isMainThread && !took) return; // 일꾼 스레드(worker_threads): 요청을 직접 받는 스레드만 보낸다. 아니면 같은 앱이 두 벌로 보인다
    sending = true;
    const batch = take(failed ? TRY_BYTES : SEND_BYTES);
    sampleStacks(now);
    const payload = {
      type: 'app',
      agent,
      now, // 보낸 순간의 이 서버 시계 (수집 서버가 시계 차이를 맞추는 데 쓴다)
      inst: INST,
      ...(logBuf.length ? { logs: logBuf.splice(0, 500) } : {}),
      host: os.hostname(), // 어느 서버에서 돌고 있는지 (서버 화면과 연결하는 데 쓴다)
      ...(RELEASE ? { rel: RELEASE } : {}), // 배포 버전 (바뀐 시각을 기준으로 전후를 견준다)
      tx: batch,
      active: activeList(now),
      ctl: CONTROL_ON ? (ctl ? ctl.v : 0) : -1, // 지금 따르는 "몰림 막기" 설정의 번호 (-1 = 받지 않는다)
      ...(boss() ? { boss: true } : {}), // 몇 개의 프로세스가 나눠 받는지 셀 때 뺀다
    };
    const stopped = blocked;
    if (stopped.size) { payload.blocked = Object.fromEntries(stopped); blocked = new Map(); }
    const giveBack = () => { for (const [k, n] of stopped) blocked.set(k, (blocked.get(k) || 0) + n); if (payload.logs && logBuf.length < 1500) logBuf.unshift(...payload.logs); }; // 보내지 못했다: 다음에 함께 보낸다
    // 5초마다 런타임 지표와 커넥션 풀 상태를 함께 보낸다
    if (round === 0 && tick++ % 5 === 0) {
      payload.rt = runtimeSample(); payload.agentV = AGENT_V;
      if (tick === 1 || tick % 60 === 1) payload.rtInfo = runtimeInfo();
      payload.pools = [...pools.entries()].map(([name, p]) => {
        let st = {};
        try { st = p.stat() || {}; } catch {}
        const o = { name, ...st, acqN: p.n, acqAvg: p.n ? p.sum / p.n : 0, acqMax: p.max };
        p.n = 0; p.sum = 0; p.max = 0;
        return o;
      });
    }
    // 수집 서버는 한 번에 5MB 까지 받는다. 넘을 것 같으면 반으로 나눠 다음 차례에 보낸다.
    // 요청 하나가 그만큼 크면(긴 SQL 을 수백 번) 긴 글을 줄이고, 그래도 크면 뒤쪽 구간을 뺀다. 요청 기록 자체는 남긴다.
    let body;
    try {
      for (body = JSON.stringify(payload); Buffer.byteLength(body) > 4e6; body = JSON.stringify(payload)) {
        if (batch.length > 1) keep(batch.splice(Math.ceil(batch.length / 2)));
        else if (batch.length && !slim(batch[0])) batch.pop();
        else if (!batch.length) { delete payload.logs; break; }
      }
    } catch (e) { // 글로 바꿀 수 없는 기록: 버리고 계속한다 (여기서 던지면 그 뒤로 아무것도 보내지 못한다)
      sending = false; lostTx += batch.length;
      return;
    }
    const to = urls.now();
    const miss = () => { sending = false; restUntil = Date.now() + Math.min(4000, 500 * failed++); };
    send(body)
      .then(async (res) => {
        if (res.status >= 500 || res.status === 429) { // 수집 서버가 잠깐 못 받는 상태이거나 대기 서버다: 다음에 다시 보낸다
          let active = '';
          if (res.status === 503) try { active = JSON.parse(await res.text()).active || ''; } catch { /* 대기 서버의 답이 아니다 */ }
          miss();
          if (urls.next(to, active)) tell(res.status);
          giveBack();
          return keep(batch);
        }
        sending = false; failed = 0;
        tell(res.ok ? 'ok' : res.status);
        if (res.ok) { lastOk = Date.now(); urls.ok(); }
        if (finished.length && round < 12) flush(round + 1); // 밀린 것이 있으면 이어서 보낸다
        if (res.status !== 200) return;
        const back = JSON.parse(await res.text());
        if (back.ctl && CONTROL_ON) setControl(back.ctl);
        if (back.peers) urls.learn(back.peers);
        if (!DIAG_ON) return;
        const cmds = (back.cmd || []).slice(0, 3);
        for (const cmd of cmds) {
          if (running.has(cmd.id)) continue;
          running.add(cmd.id);
          const done = (body) =>
            send(JSON.stringify({ type: 'diag', agent, id: cmd.id, ...body })).catch(() => {});
          runDiag(cmd, activeList).then((result) => done({ ok: true, result }), (e) => done({ ok: false, error: e.message || String(e) })).finally(() => setTimeout(() => running.delete(cmd.id), 60000));
        }
      }, () => { miss(); if (urls.next(to)) tell('down'); giveBack(); keep(batch); }) // 닿지 않음: 모아 둔다
      .catch(() => {}); // 답을 읽다 난 문제: 이미 받아 간 기록이므로 다시 보내지 않는다
  };
  setInterval(() => flush(0), 1000).unref();

  return {
    transaction,
    gate,
    busyReply,
    enterFunction,
    defineFunctions(list) { const base = FUNCS.length; for (const f of list) FUNCS.push(f); return base; },
    current: () => { const tx = als.getStore(); return tx && !tx.closed ? tx : undefined; }, // 지금 흐름이 속한 트랜잭션 (없거나 이미 끝났으면 undefined)
    txId: () => { const t = als.getStore(); return t ? t.id : null; }, // 로그 파일에 찍어 두면 그 줄이 요청과 이어진다
    // 로그 한 줄을 수집 서버로 보낸다. 요청을 처리하는 중이면 그 요청 번호가 함께 붙는다.
    log(lv, msg, more) {
      const last = logBuf[logBuf.length - 1];
      if (more && last && Date.now() - last.t < 1000) { if (last.msg.length < 4000) last.msg += '\n' + String(msg).slice(0, 2000); return; } // 앞줄에 이어지는 줄 (예외 스택)
      if (logBuf.length >= 2000) return; // 쏟아질 때는 버린다 (애플리케이션 메모리를 지킨다)
      const tx = als.getStore();
      logBuf.push({ t: Date.now(), lv, msg: String(msg).slice(0, 2000), ...(tx ? { tx: tx.id } : {}) });
    },
    // 다른 서비스를 부를 때 요청에 실을 traceparent 헤더 값. rec 는 그 호출의 구간 기록.
    traceHeader(rec) {
      const tx = als.getStore();
      if (!tx || tx.closed) return '';
      tx.out = true;
      const at = tx.steps.indexOf(rec), i = at < 0 ? 0xffff : at; // 줄로 남기지 못한 호출은 어느 줄에도 붙이지 않는다
      return `00-${tx.trace}-${tx.id}${i.toString(16).padStart(4, '0').slice(-4)}-01`;
    },
    // DB 커넥션 풀 등록. stat() 은 { max, total, idle, waiting } 을 돌려준다.
    pool(name, stat) {
      if (!pools.has(name) && pools.size < 20) pools.set(name, { stat, n: 0, sum: 0, max: 0 });
    },
    // 커넥션을 받기까지 기다린 시간(ms)을 적는다
    poolWait(name, ms) {
      const tx = als.getStore();
      if (tx && !tx.closed) {
        tx.dbc += ms; tx.dbcN++;
        if (ms >= 1) { // 기다림이 눈에 띄면 구간으로도 남긴다
          const by = fnAls.getStore(), box = by && by.tx === tx ? by.node : tx.top;
          const rec = { t: 'conn', name: 'DB 연결 받기', target: name, off: Math.max(0, Date.now() - tx.start - ms), el: ms, err: null };
          if (box.i >= 0) rec.p = box.i;
          box.kids++; box.last = null;
          if (tx.steps.length < MAX_STEPS) tx.steps.push(rec); else tx.more++;
        }
      }
      const p = pools.get(name);
      if (!p) return;
      p.n++;
      p.sum += ms;
      p.max = Math.max(p.max, ms);
    },
    method: (name, fn) => step('method', name, null, fn),
    sql: (target, query, fn) => step('sql', query, target, fn),
    api: (target, url, fn) => step('api', url, target, fn),
  };
}

module.exports = { createTracer };
