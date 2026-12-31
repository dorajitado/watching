// 몰림 막기의 까다로운 경우: 요청 하나를 두 번 세거나, 끝난 요청이 자리를 계속 붙잡으면 멀쩡한 손님을 막게 된다. 실제 앱과 실제 Tomcat · FastAPI 로 확인한다.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, pyLib, until, sleep, freePort, start } = require('../helper');

const FIX = path.join(__dirname, '..', 'fixtures');
const stops = [];
let col;
const collector = () => (col ||= start({ env: { WATCHING_SNAP: '0' } }));
after(async () => { for (const s of stops.reverse()) await s(); if (col) await (await col).stop(); });

async function app(cmd, args, name, env = {}) {
  const c = await collector(), port = await freePort();
  const child = spawn(cmd, [...args, String(port)], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WATCHING_URL: c.base, WATCHING_APP: name, WATCHING_PROFILE: '0', PYTHONIOENCODING: 'utf-8', ...env } });
  let log = '';
  child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
  stops.push(async () => { child.kill(); if (child.exitCode === null && child.signalCode === null) await new Promise((r) => child.once('exit', r)); });
  assert.ok(await until(() => log.includes('READY'), 25000), '앱이 뜨지 않았습니다: ' + log);
  const base = `http://127.0.0.1:${port}`;
  await until(() => fetch(base + '/').then(() => true).catch(() => false), 10000);
  const hit = (p) => fetch(base + encodeURI(p)).then(async (r) => ({ status: r.status, body: await r.text() }));
  const burst = async (n, p) => (await Promise.all(Array.from({ length: n }, () => hit(p)))).filter((r) => r.status === 200).length;
  const view = async () => (await c.get(`/api/app/${name}/control?mins=10`)).json;
  const limit = async (conf) => {
    assert.ok(await until(async () => (await view()).support === 'yes', 12000), log.slice(-400));
    assert.equal((await c.post('/api/control', { app: name, on: true, ...conf })).status, 200);
    assert.ok(await until(async () => (await view()).insts.every((i) => i.applied), 12000), '설정이 전해지지 않았습니다');
    await sleep(200);
  };
  // 응답을 끝까지 받지 않고 열어 둔다
  const open = (p) => new Promise((ok, no) => { const q = http.get(base + p, (r) => { r.resume(); ok(q); }); q.on('error', no); });
  // 이름에 그 글자가 든 기록: [{ service, elapsed }]
  const rows = async (part) => { await sleep(1500); return (await c.get(`/api/app/${name}/tx?limit=200`)).json.rows.map((r) => ({ id: r[0], elapsed: r[2], service: r[4] })).filter((r) => r.service.includes(part)); };
  // 그 요청 하나의 상세
  const detail = async (part) => (await c.get('/api/tx/' + (await rows(part))[0].id)).json;
  return { c, url: base, detail, hit, burst, limit, open, rows, view, log: () => log };
}

test('Node: 안쪽 서버로 넘긴 요청은 한 번만 세고, 한글 주소의 규칙도 지키고, 이어 보내는 응답(SSE)은 자리를 붙잡지 않는다', async () => {
  const a = await app(process.execPath, ['--require', path.join(ROOT, 'agent', 'node', 'auto.js'), path.join(FIX, 'busy', 'edge.js')], 'edge-node');
  await a.limit({ max: 4, rules: [{ path: '/주문/*', max: 1 }] });
  assert.equal(await a.burst(9, '/slow'), 4, '요청 하나를 두 번 셌다');
  assert.equal(JSON.parse((await a.hit('/peak')).body).peak, 4);
  assert.equal(await a.burst(4, '/주문/1'), 1, '한글 주소의 규칙이 통하지 않았다');
  const live = await Promise.all(Array.from({ length: 4 }, () => a.open('/sse')));
  await sleep(300);
  assert.equal(await a.burst(9, '/slow'), 4, '열어 둔 SSE 가 자리를 붙잡고 있다');
  for (const q of live) q.destroy();
});

test('Node cluster: 요청을 받지 않는 관리용 프로세스는 나눠 받는 수에 넣지 않는다', async () => {
  const a = await app(process.execPath, ['--require', path.join(ROOT, 'agent', 'node', 'auto.js'), path.join(FIX, 'busy', 'cluster.js')], 'edge-cluster');
  await a.limit({ max: 2 });
  assert.equal((await a.view()).insts.length, 2, '관리용 프로세스까지 셌다');
  assert.ok(await a.burst(12, '/slow') <= 4, '프로세스마다 2건, 모두 4건까지여야 한다');
});

const py = process.platform === 'win32' ? 'python' : 'python3';
const hasPy = spawnSync(py, ['--version']).status === 0;
const LIB = pyLib('fastapi');
const pyApp = (kind, name) => app(py, [path.join(FIX, 'python', 'app_edge.py'), kind], name, { PYTHONPATH: [path.join(ROOT, 'agent', 'python', 'auto'), kind === 'asgi' && LIB].filter(Boolean).join(path.delimiter) });

test('Python WSGI: 잘못된 응답(None)을 돌려준 요청도 자리를 돌려준다', { skip: !hasPy && 'Python 이 없습니다' }, async () => {
  const a = await pyApp('wsgi', 'edge-wsgi');
  await a.limit({ max: 3 });
  for (let i = 0; i < 6; i++) await a.hit('/none').catch(() => {});
  assert.equal(await a.burst(7, '/slow'), 3);
});

test('실제 FastAPI: 답한 뒤에 이어지는 일(BackgroundTasks)은 자리도 응답시간도 차지하지 않고, root_path 를 두 번 붙이지 않는다', { skip: (!hasPy || !LIB) && 'test/lib-python 에 FastAPI 가 없습니다' }, async () => {
  const a = await pyApp('asgi', 'edge-asgi');
  await a.limit({ max: 3 });
  for (let i = 0; i < 5; i++) assert.equal((await a.hit('/order')).status, 200, `${i + 1}번째 주문이 막혔다`);
  assert.equal(await a.burst(7, '/slow'), 3);
  const list = await a.rows('order');
  assert.equal(list.length, 5);
  assert.ok(list.every((t) => t.elapsed < 500 && t.service === 'GET /shop/order'), JSON.stringify(list.map((t) => [t.service, t.elapsed])));
});

const hasJdk = spawnSync('javac', ['-version']).status === 0 && spawnSync('java', ['-version']).status === 0;
const TOMCAT = path.join(__dirname, '..', 'lib-java', 'tomcat-embed-core-10.1.31.jar');
test('실제 Tomcat: 비동기 요청은 답이 나갈 때까지 자리를 잡고 한 줄로 기록하며, 이어진 호출과 에러 화면은 새 요청으로 세지 않는다', { skip: !hasJdk ? 'JDK 가 없습니다' : !fs.existsSync(TOMCAT) && 'test/lib-java 에 Tomcat 이 없습니다' }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-tomcat-'));
  stops.unshift(async () => fs.rmSync(out, { recursive: true, force: true }));
  const cp = [out, TOMCAT, path.join(__dirname, '..', 'lib-java', 'jakarta.annotation-api-2.1.1.jar')].join(path.delimiter);
  const built = spawnSync('javac', ['-encoding', 'UTF-8', '-nowarn', '-cp', cp, '-d', out, path.join(FIX, 'java-real', 'TomcatAsync.java'), path.join(FIX, 'java-real', 'org', 'springframework', 'security', 'access', 'AccessDeniedException.java')], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const a = await app('java', ['-javaagent:' + path.join(ROOT, 'agent', 'java', 'watching-agent.jar'), '-Dfile.encoding=UTF-8', '-cp', cp, 'TomcatAsync', out], 'edge-tomcat');
  assert.equal(await a.burst(2, '/later'), 2);
  assert.equal((await a.hit('/bad')).status, 400);
  // 처리 중에 예외가 나면 컨테이너가 나중에 500 으로 답한다: 기록도 500 이어야 한다
  assert.equal((await a.hit('/boom')).status, 500);
  const boom = await a.detail('boom');
  assert.equal(boom.http.st, 500);
  assert.match(boom.error, /주문이 없습니다/);
  // 이미 200 으로 나가기 시작했으면 받은 쪽이 본 그대로 200
  await a.hit('/half').catch(() => {});
  const half = await a.detail('half');
  assert.equal(half.http.st, 200);
  assert.match(half.error, /보내다가 실패/);
  // 바깥의 필터가 403 으로 바꿔 답하는 예외: 모르는 코드를 지어내지 않는다
  assert.equal((await a.hit('/denied')).status, 403);
  assert.equal((await a.detail('denied')).http.st, undefined);
  await a.limit({ max: 3 });
  assert.equal(await a.burst(10, '/later'), 3);
  assert.equal(JSON.parse((await a.hit('/peak')).body).peak, 3, '비동기 요청이 자리를 잡지 않고 모두 들어갔다');
  const live = await Promise.all(Array.from({ length: 3 }, () => a.open('/sse')));
  await sleep(1500);
  assert.equal(await a.burst(10, '/later'), 3, '열어 둔 SSE 가 자리를 붙잡고 있다');
  for (const q of live) q.destroy();
  const list = await a.rows('later');
  assert.equal(list.length, 8, '요청 하나가 두 줄로 남았다');
  assert.ok(list.every((t) => t.elapsed >= 550 && t.elapsed < 3000), JSON.stringify(list.map((t) => t.elapsed)));
  assert.deepEqual((await a.rows('bad')).map((t) => t.service), ['GET /bad']);
  assert.equal((await a.rows('/error')).length, 0);
  // 실제 서블릿 컨테이너에서도 화면의 스크립트가 부른 요청에만 번호를 적는다
  const timing = async (h) => (await fetch(a.url + '/peak', { headers: h })).headers.get('server-timing');
  assert.match(String(await timing({ referer: 'http://shop.local/', accept: 'application/json' })), /^watching;desc="[0-9a-f]{12}"$/);
  assert.equal(await timing({ accept: 'text/html' }), null);
});
