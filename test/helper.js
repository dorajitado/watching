// 테스트 도우미: 수집 서버를 임시 폴더 · 빈 포트로 띄우고, 관리자 계정을 만들어 준다.
// 실제 수집 서버(7700)와 그 데이터 · 프로젝트 키는 건드리지 않는다.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const J = { 'content-type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((ok, no) => {
    const s = net.createServer();
    s.once('error', no);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); });
  });
}

// 조건이 참이 될 때까지 기다린다 (시간 안에 안 되면 마지막 값을 돌려준다)
async function until(fn, ms = 8000, step = 150) {
  const end = Date.now() + ms;
  let v;
  for (;;) {
    v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
}

function launch(dir, port, env) {
  return new Promise((ok, no) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'collector', 'server.js')], {
      cwd: ROOT,
      env: { ...process.env, WATCHING_PORT: String(port), WATCHING_DATA: dir, WATCHING_PROJECT_FILE: path.join(dir, 'project.json'), WATCHING_HOST: '127.0.0.1', NODE_NO_WARNINGS: '1', WATCHING_CALM_MS: '0', ...env }, // 해소를 기다리는 시간은 따로 시험한다 (alert-calm.test.js)
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => no(new Error('수집 서버가 10초 안에 켜지지 않았습니다:\n' + out)), 10000);
    const seen = (d) => { out += d; child.log = out; if (out.includes('수집 서버 실행')) { clearTimeout(timer); ok(child); } };
    child.stdout.on('data', seen);
    child.stderr.on('data', seen);
    child.once('exit', (code) => { clearTimeout(timer); child.code = code; no(Object.assign(new Error('수집 서버가 바로 꺼졌습니다:\n' + out), { code, out })); });
  });
}

function kill(child) {
  return new Promise((ok) => {
    if (!child || child.exitCode != null || child.signalCode != null) return ok(); // 신호로 끝난 것은 exitCode 가 null 이다
    child.once('exit', () => ok());
    child.kill();
  });
}

// 수집 서버 하나를 띄운다. opt.setup === false 면 관리자 계정을 만들지 않는다.
async function start(opt = {}) {
  const dir = opt.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'watching-test-'));
  const port = opt.port || (await freePort());
  let child = await launch(dir, port, opt.env);
  const base = `http://127.0.0.1:${port}`;
  const project = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
  const c = { dir, port, base, key: project.key, browserKey: project.browserKey, admin: opt.admin || null };

  c.req = async (method, p, { body, as, headers } = {}) => {
    const h = { ...(body !== undefined ? J : {}), ...(as ? { cookie: as.cookie } : {}), ...headers };
    const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), redirect: 'manual' });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text, headers: r.headers };
  };
  c.get = (p, as = c.admin, headers) => c.req('GET', p, { as, headers });
  c.post = (p, body = {}, as = c.admin) => c.req('POST', p, { body, as });
  c.del = (p, as = c.admin) => c.req('DELETE', p, { body: {}, as });
  // 에이전트처럼 보낸다 (같은 PC 에서는 키 없이도 받는다)
  c.ingest = async (msg, headers) => (await c.req('POST', '/ingest', { body: msg, headers })).status;

  c.login = async (name, password) => {
    const r = await c.req('POST', '/api/auth/login', { body: { name, password } });
    return { name, password, cookie: (r.headers.get('set-cookie') || '').split(';')[0], status: r.status };
  };
  // 계정을 만들고 로그인한다. scope 를 주면 그 대상만 보는 계정이 된다.
  c.user = async (role = 'viewer', scope) => {
    const name = 't' + crypto.randomBytes(4).toString('hex'), password = crypto.randomBytes(12).toString('hex');
    const r = await c.post('/api/users', { name, password, role });
    if (r.status !== 200) throw new Error('계정 만들기 실패: ' + r.text);
    if (scope) await c.post(`/api/users/${name}/scope`, { scope });
    return c.login(name, password);
  };
  // 화면이 처음 받는 전체 상태 (/stream 의 첫 묶음)
  c.snapshot = (as = c.admin) => new Promise((ok, no) => {
    const rq = http.get(base + '/stream', { headers: { cookie: as.cookie } }, (r) => {
      if (r.statusCode !== 200) { rq.destroy(); return no(new Error('stream ' + r.statusCode)); }
      let b = '';
      r.on('data', (d) => { b += d; const i = b.indexOf('\n\n'); if (i > 0) { rq.destroy(); ok(JSON.parse(b.slice(b.indexOf('data: ') + 6, i))); } });
    });
    rq.on('error', (e) => (e.code === 'ECONNRESET' ? null : no(e)));
  });
  // 실시간 연결을 열어 두고, 서버가 끊으면 'closed' 를 돌려준다
  c.streamClosed = (as, ms) => new Promise((ok) => {
    const rq = http.get(base + '/stream', { headers: { cookie: as.cookie } }, (r) => { r.on('data', () => {}); r.on('end', () => ok('closed')); r.on('close', () => ok('closed')); });
    rq.on('error', () => ok('closed'));
    setTimeout(() => { rq.destroy(); ok('open'); }, ms).unref();
  });
  c.events = async () => (await c.snapshot()).events;
  c.waitEvent = (test, ms = 12000) => until(async () => (await c.events()).find(test), ms, 300);
  // 저장 파일을 직접 연다 (서버가 꺼져 있을 때 고치거나, 켜져 있을 때 읽는 용도)
  c.db = (readOnly = true) => new (require('node:sqlite').DatabaseSync)(path.join(dir, 'watching.db'), { readOnly });

  c.pid = () => child.pid;
  c.stop = async ({ keep = false, flush = true } = {}) => {
    if (flush) await sleep(1300); // 1초마다 디스크에 쓰므로 한 번 쓸 시간을 준다
    await kill(child);
    const bug = /(ReferenceError|TypeError|SyntaxError|RangeError)[^\n]*/.exec(child.log || '');
    if (bug && !opt.allowErrors) throw new Error('수집 서버 로그에 코드 오류가 남았습니다: ' + bug[0]);
    if (!keep) for (let i = 0; i < 10; i++) { try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(200); } }
  };
  // 꺼 둔 서버를 같은 폴더 · 같은 포트로 다시 켠다
  c.boot = async (env) => { child = await launch(dir, port, { ...opt.env, ...env }); };
  c.restart = async (env) => {
    await c.stop({ keep: true });
    await c.boot(env);
  };
  c.log = () => child.log || '';

  if (opt.setup !== false && !c.admin) {
    const name = 'admin', password = crypto.randomBytes(12).toString('hex');
    const r = await c.req('POST', '/api/auth/setup', { body: { name, password } });
    if (r.status !== 200) throw new Error('관리자 계정 만들기 실패: ' + r.text);
    c.admin = { name, password, cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
  }
  return c;
}

// 에이전트가 보내는 것과 같은 모양의 서버 지표 한 건
const sample = (agent, over = {}) => ({ type: 'server', agent, os: 'Linux', cpu: 12, cores: [10, 14], memTotal: 8e9, memUsed: 2e9, disks: [{ name: '/', total: 100e9, used: 40e9 }], netRx: 1000, netTx: 2000, ...over });
// 끝난 요청 한 건
const tx = (over = {}) => {
  const end = Date.now();
  return { id: crypto.randomBytes(6).toString('hex'), service: 'GET /orders', start: end - 40, end, elapsed: 40, error: null, sqlTime: 12, sqlCount: 1, apiTime: 0, steps: [{ t: 'sql', name: 'SELECT * FROM orders WHERE id = ?', target: 'shop@db', off: 5, el: 12 }], ...over };
};

// 데이터를 받아 주기만 하는 가짜 수집 서버 (에이전트 테스트용)
function fakeCollector() {
  return new Promise((ok) => {
    const got = [];
    const s = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => { try { got.push(JSON.parse(b)); } catch {} res.writeHead(204).end(); });
    });
    s.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${s.address().port}`, got, close: () => new Promise((r) => { s.closeAllConnections(); s.close(r); }) }));
  });
}

// 요청을 받아 적어 두는 작은 서버. reply(req, 몇 번째) 가 { status, body, wait } 를 정한다.
function receiver(reply = () => ({})) {
  return new Promise((ok) => {
    const hits = [];
    const s = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => {
        hits.push({ method: req.method, url: req.url, body: b });
        const r = reply(req, hits.filter((h) => h.url === req.url).length) || {};
        setTimeout(() => { res.writeHead(r.status || 200, { 'content-type': 'text/html; charset=utf-8' }); res.end(r.body || 'ok'); }, r.wait || 0);
      });
    });
    s.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${s.address().port}`, hits, at: (p) => hits.filter((h) => h.url === p), close: () => new Promise((r) => { s.closeAllConnections(); s.close(r); }) }));
  });
}

// 프로그램 하나를 실행하고 끝날 때까지 기다린다
function run(args, { env, cwd, ms = 20000 } = {}) {
  let child; // 돌려주는 약속에 kill() 을 붙여, 볼일이 끝나면 시간을 다 채우지 않고 끝낼 수 있게 한다
  const done = new Promise((ok) => {
    child = spawn(process.execPath, args, { cwd: cwd || ROOT, env: { ...process.env, NODE_NO_WARNINGS: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill(), ms);
    child.once('exit', (code) => { clearTimeout(timer); ok({ code, out }); });
  });
  done.kill = () => child.kill();
  return done;
}

// 실제 Python 패키지를 받아 둔 폴더 (README 의 "테스트"). 가상 환경 안의 자리가 윈도우와 리눅스에서 다르다
function pyLib(pkg) {
  const v = path.join(__dirname, 'lib-python'), lib = path.join(v, 'lib');
  const inLib = fs.existsSync(lib) ? fs.readdirSync(lib).filter((d) => d.startsWith('python')).map((d) => path.join(lib, d, 'site-packages')) : [];
  return [path.join(v, 'Lib', 'site-packages'), ...inLib, v].find((d) => fs.existsSync(path.join(d, pkg)));
}

module.exports = { receiver, pyLib, ROOT, start, sleep, until, sample, tx, fakeCollector, run, freePort };
