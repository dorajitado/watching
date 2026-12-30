// APM 트레이서: 애플리케이션 안에서 트랜잭션과 그 안의 구간(메서드·SQL·외부호출)을
// 기록하고, 1초마다 "종료된 트랜잭션 + 진행 중인 트랜잭션"을 수집 서버로 보낸다.
const { AsyncLocalStorage } = require('node:async_hooks');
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
function callCollector(url, { method = 'GET', headers = {}, body } = {}) {
  if (!CA || !url.startsWith('https:')) return fetch(url, { method, headers, body, signal: AbortSignal.timeout(10000) });
  return new Promise((resolve, reject) => {
    const req = require('node:https').request(url, { method, headers, ca: CA, timeout: 10000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => text }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

// ---------- 런타임 지표 (힙 · GC · 이벤트 루프) ----------
// Node.js 는 스레드 하나(이벤트 루프)가 모든 요청을 돌아가며 처리한다. 그래서 JVM 의 "스레드 수" 대신
// "이벤트 루프 지연"(한 작업이 오래 붙잡고 있어 다른 요청이 기다린 시간)을 본다.
const perf = require('node:perf_hooks');
const v8 = require('node:v8');
const loopLag = perf.monitorEventLoopDelay({ resolution: 20 });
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
    lag: loopLag.mean / 1e6 || 0, lagMax: loopLag.max / 1e6 || 0, // ms
    gcN: gcAcc.n, gcMs: gcAcc.ms, gcMajor: gcAcc.major,
    cpu,
    handles: typeof process._getActiveHandles === 'function' ? process._getActiveHandles().length : 0,
    up: process.uptime(),
  };
  loopLag.reset();
  gcAcc.n = 0; gcAcc.ms = 0; gcAcc.major = 0;
  return r;
}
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
  throw new Error('모르는 진단 종류: ' + cmd.kind);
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
    await post('Profiler.start');
    await new Promise((r) => { const t = setTimeout(r, sec * 1000); if (t.unref) t.unref(); });
    const { profile } = await post('Profiler.stop');
    const byId = new Map(profile.nodes.map((n) => [n.id, n]));
    const parent = new Map();
    for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
    // 라이브러리 코드는 node_modules 부터 남겨, 내 코드와 구분할 수 있게 한다
    const short = (url) => { const u = String(url || '').replace(/^file:\/\/\/?/, '').replace(/\\/g, '/'); const i = u.lastIndexOf('node_modules/'); return i >= 0 ? u.slice(i).slice(0, 90) : u.split('/').slice(-2).join('/'); };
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
    return { sec, totalMs: total / 1000, idleMs: idle / 1000, stacks };
  } finally {
    session.disconnect();
  }
}

// key: 수집 서버의 프로젝트 키. 수집 서버와 다른 서버에서 보낼 때 필요하다.
function createTracer({ agent, collector = 'http://127.0.0.1:7700', key = '' }) {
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
      .then((result) => callCollector(`${collector}/ingest`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-watching-key': key }, body: JSON.stringify({ type: 'diag', agent, auto: true, kind: 'cpu', ok: true, why, result }) }))
      .catch(() => {})
      .finally(() => running.delete('auto'));
  }
  // 상시 프로파일링: WATCHING_PROFILE=0 이면 끈다. WATCHING_PROFILE_EVERY_MS(기본 60초)마다 WATCHING_PROFILE_SEC(기본 5초)씩 뜬다.
  const PROF_ON = process.env.WATCHING_PROFILE !== '0' && DIAG_ON;
  const PROF_EVERY = Math.max(5000, Number(process.env.WATCHING_PROFILE_EVERY_MS) || 60000);
  const PROF_SEC = Math.min(30, Math.max(1, Number(process.env.WATCHING_PROFILE_SEC) || 5));
  if (PROF_ON) {
    const timer = setInterval(() => {
      if (running.size) return; // 다른 진단(직접 뜨는 CPU 프로파일 등)이 도는 동안은 건너뛴다
      running.add('profile');
      profileStacks(Math.min(PROF_SEC, PROF_EVERY / 1000 / 2))
        .then((r) => callCollector(`${collector}/ingest`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-watching-key': key }, body: JSON.stringify({ type: 'profile', agent, inst: INST, lang: 'node', ...r }) }))
        .catch(() => {})
        .finally(() => running.delete('profile'));
    }, PROF_EVERY);
    if (timer.unref) timer.unref();
  }
  const activeList = (now = Date.now()) => [...active.values()].map((t) => ({ id: t.id, service: t.service, elapsed: now - t.start, step: t.current ? `${t.current.t}: ${t.current.name}` : '' }));
  let finished = []; // 아직 보내지 않은 종료 트랜잭션

  // HTTP 요청 하나를 트랜잭션으로 감싼다.
  // rum: 브라우저 에이전트가 요청에 실어 보낸 번호(x-watching-rum 헤더). 있으면 브라우저 화면과 이어 볼 수 있다.
  // parent: 호출한 쪽 서비스가 요청에 실어 보낸 traceparent 헤더(W3C 표준). 있으면 같은 추적 번호를 이어받는다.
  async function transaction(service, handler, rum, parent) {
    const up = /^00-([0-9a-f]{32})-([0-9a-f]{16})-/.exec(String(parent || '').trim().toLowerCase());
    const tx = {
      trace: up ? up[1] : crypto.randomBytes(16).toString('hex'), // 여러 서비스를 거치는 요청 전체에 붙는 번호
      parent: up ? up[2] : undefined, // 호출한 쪽의 (요청 ID 12자리 + 구간 번호 4자리)
      out: false, // 다른 서비스를 부르며 번호를 넘겼는가
      rum: rum ? String(rum).slice(0, 32) : undefined,
      id: crypto.randomBytes(6).toString('hex'),
      service,
      start: Date.now(),
      steps: [],
      current: null,
      sqlTime: 0,
      sqlCount: 0,
      apiTime: 0,
    };
    active.set(tx.id, tx);
    let error = null;
    try {
      return await als.run(tx, handler);
    } catch (e) {
      error = e.message || String(e);
      throw e;
    } finally {
      active.delete(tx.id);
      const end = Date.now();
      autoProfile(end - tx.start, tx.service);
      finished.push({
        id: tx.id,
        trace: tx.parent || tx.out ? tx.trace : undefined,
        parent: tx.parent,
        rum: tx.rum,
        service: tx.service,
        start: tx.start,
        end,
        elapsed: end - tx.start,
        error,
        sqlTime: tx.sqlTime,
        sqlCount: tx.sqlCount,
        apiTime: tx.apiTime,
        steps: tx.steps,
      });
    }
  }

  // 트랜잭션 안의 한 구간. type: 'method' | 'sql' | 'api'
  async function step(type, name, target, fn) {
    const tx = als.getStore();
    if (!tx) return fn();
    const rec = { t: type, name, target, off: Date.now() - tx.start, el: 0, err: null };
    tx.steps.push(rec);
    const outer = tx.current;
    tx.current = rec;
    const t0 = Date.now();
    try {
      return await fn(rec); // 구간 기록을 넘겨 행 수 같은 부가 정보를 적을 수 있게 한다
    } catch (e) {
      rec.err = e.message || String(e);
      if (e && e.stack) rec.stack = String(e.stack).slice(0, 3000); // 어디서 난 예외인지
      throw e;
    } finally {
      rec.el = Date.now() - t0;
      if (type === 'sql') {
        tx.sqlTime += rec.el;
        tx.sqlCount++;
      } else if (type === 'api') {
        tx.apiTime += rec.el;
      }
      tx.current = outer;
    }
  }

  // 배포 버전: WATCHING_RELEASE, 없으면 실행한 폴더의 package.json version
  let RELEASE = String(process.env.WATCHING_RELEASE || '').slice(0, 60);
  if (!RELEASE) { try { RELEASE = String(JSON.parse(require('fs').readFileSync(require('path').join(process.cwd(), 'package.json'), 'utf8')).version || '').slice(0, 60); } catch {} }
  const logBuf = [];
  // 수집 서버에 닿지 않으면 끝난 요청을 모아 두었다가 다시 보낸다 (애플리케이션 메모리를 지키려고 이 건수까지만).
  const MAX_HELD = Math.max(0, Number(process.env.WATCHING_HOLD_TX || 20000));
  const INST = `${os.hostname()}:${process.pid}`; // 같은 이름으로 여러 대가 돌 때 서로를 구분한다
  let lostTx = 0, lostSaid = 0;
  function keep(batch) {
    finished = batch.concat(finished);
    if (finished.length > MAX_HELD) lostTx += finished.splice(0, finished.length - MAX_HELD).length; // 오래된 것부터 버린다
  }
  setInterval(() => {
    if (lostTx > lostSaid) { console.error(`[watching] 요청 기록 ${lostTx - lostSaid}건을 보내지 못하고 버렸습니다 (수집 서버에 닿지 않음). 애플리케이션에는 영향이 없습니다.`); lostSaid = lostTx; }
  }, 60000).unref();
  // 붙었는지 로그 한 줄로 알린다 (상태가 바뀔 때만)
  let told = '';
  const tell = (state) => {
    if (told === state) return;
    told = state;
    if (state === 'ok') console.log(`[watching] 수집 서버에 연결됨: ${agent} → ${collector}`);
    else if (state === 401) console.error(`[watching] 수집 서버가 프로젝트 키를 거부했습니다. WATCHING_KEY 를 확인하세요 (${collector})`);
    else if (state === 'down') console.error(`[watching] 수집 서버에 닿지 않습니다: ${collector} (계속 다시 시도합니다. 애플리케이션에는 영향이 없습니다)`);
    else console.error(`[watching] 수집 서버가 기록을 받지 않았습니다 (응답 ${state}): ${collector}`);
  };
  const flush = (round) => {
    const now = Date.now();
    const batch = finished.splice(0, 2000);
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
    };
    // 5초마다 런타임 지표와 커넥션 풀 상태를 함께 보낸다
    if (round === 0 && tick++ % 5 === 0) {
      payload.rt = runtimeSample();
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
    let body = JSON.stringify(payload);
    while (body.length > 3e6 && batch.length > 1) {
      finished = batch.splice(Math.ceil(batch.length / 2)).concat(finished);
      body = JSON.stringify(payload);
    }
    callCollector(`${collector}/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-watching-key': key },
      body,
    })
      .then(async (res) => {
        tell(res.ok ? 'ok' : res.status);
        if (res.status >= 500 || res.status === 429) return keep(batch); // 수집 서버가 잠깐 못 받는 상태: 다음에 다시 보낸다
        if (finished.length && round < 4) flush(round + 1); // 밀린 것이 있으면 이어서 보낸다
        if (!DIAG_ON || res.status !== 200) return;
        const cmds = (JSON.parse(await res.text()).cmd || []).slice(0, 3);
        for (const cmd of cmds) {
          if (running.has(cmd.id)) continue;
          running.add(cmd.id);
          const done = (body) =>
            callCollector(`${collector}/ingest`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-watching-key': key }, body: JSON.stringify({ type: 'diag', agent, id: cmd.id, ...body }) }).catch(() => {});
          runDiag(cmd, activeList).then((result) => done({ ok: true, result }), (e) => done({ ok: false, error: e.message || String(e) })).finally(() => setTimeout(() => running.delete(cmd.id), 60000));
        }
      })
      .catch(() => { tell('down'); keep(batch); }); // 닿지 않음: 모아 둔다
  };
  setInterval(() => flush(0), 1000).unref();

  return {
    transaction,
    current: () => als.getStore(), // 지금 흐름이 속한 트랜잭션 (없으면 undefined)
    txId: () => { const t = als.getStore(); return t ? t.id : null; }, // 로그 파일에 찍어 두면 그 줄이 요청과 이어진다
    // 로그 한 줄을 수집 서버로 보낸다. 요청을 처리하는 중이면 그 요청 번호가 함께 붙는다.
    log(lv, msg) {
      if (logBuf.length >= 2000) return; // 쏟아질 때는 버린다 (애플리케이션 메모리를 지킨다)
      const tx = als.getStore();
      logBuf.push({ t: Date.now(), lv, msg: String(msg).slice(0, 2000), ...(tx ? { tx: tx.id } : {}) });
    },
    // 다른 서비스를 부를 때 요청에 실을 traceparent 헤더 값. rec 는 그 호출의 구간 기록.
    traceHeader(rec) {
      const tx = als.getStore();
      if (!tx) return '';
      tx.out = true;
      const i = Math.max(0, tx.steps.indexOf(rec));
      return `00-${tx.trace}-${tx.id}${i.toString(16).padStart(4, '0').slice(-4)}-01`;
    },
    // DB 커넥션 풀 등록. stat() 은 { max, total, idle, waiting } 을 돌려준다.
    pool(name, stat) {
      if (!pools.has(name) && pools.size < 20) pools.set(name, { stat, n: 0, sum: 0, max: 0 });
    },
    // 커넥션을 받기까지 기다린 시간(ms)을 적는다
    poolWait(name, ms) {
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
