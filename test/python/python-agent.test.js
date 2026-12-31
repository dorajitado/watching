// Python 에이전트: 실제 파이썬 프로세스에 실행 옵션으로만 붙여, 요청 · SQL · 외부 호출 · 예외 · 프로파일을 기록하는지 확인한다.
// 파이썬(3.8 이상)이 없으면 건너뛴다.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, until, fakeCollector, freePort } = require('../helper');

const PY = ['python3', 'python'].find((p) => { const r = spawnSync(p, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)']); return r.status === 0; });
const skip = !PY && '파이썬이 없습니다';
const AGENT = path.join(ROOT, 'agent', 'python');
const FIX = path.join(__dirname, '..', 'fixtures', 'python');
const stops = [];
after(async () => { for (const s of stops) await s(); });

// how: 'run' = watching_run.py 로 실행, 'path' = PYTHONPATH 만 주고 평소대로 실행
async function boot(file, how, env = {}, py = PY) {
  const fake = await fakeCollector();
  const port = await freePort();
  const args = how === 'run' ? [path.join(AGENT, 'watching_run.py'), path.join(FIX, file), String(port)] : [path.join(FIX, file), String(port)];
  const child = spawn(py, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8', WATCHING_URL: fake.url, WATCHING_APP: 'py-' + how, ...(how === 'path' ? { PYTHONPATH: path.join(AGENT, 'auto') } : {}), ...env } });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  stops.push(async () => { child.kill(); await new Promise((r) => child.once('exit', r)); await fake.close(); });
  assert.ok(await until(() => log.includes('READY'), 20000), '서버가 뜨지 않았습니다: ' + log);
  const hit = async (p, service) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`).catch(() => null);
    const body = r ? await r.text() : null;
    const tx = await until(() => fake.got.flatMap((m) => m.tx || []).find((t) => t.service === (service || 'GET ' + p)), 10000);
    assert.ok(tx, p + ' 의 기록이 오지 않았습니다. ' + log.slice(-500));
    return { status: r && r.status, body, tx, sql: tx.steps.filter((s) => s.t === 'sql'), api: tx.steps.filter((s) => s.t === 'api') };
  };
  return { hit, fake, port, log: () => log };
}

test('http.server + sqlite3: 요청과 SQL 을 기록하고, 문장의 값은 가린다', { skip }, async () => {
  const { hit, fake } = await boot('app_http.py', 'run');
  const u = await hit('/users/17', 'GET /users/:id');
  assert.equal(u.body, '3');
  assert.equal(u.tx.error, null);
  assert.equal(u.sql.length, 2, JSON.stringify(u.tx.steps));
  assert.equal(u.sql[0].name, 'SELECT name FROM users WHERE name = ? OR id < ?');
  assert.equal(u.sql[0].target, 'sqlite@:memory:');
  assert.equal(u.sql[1].name, 'UPDATE users SET name = ? WHERE id = ?');
  assert.equal(u.sql[1].rows, 1, 'UPDATE 가 바꾼 행 수');
  assert.equal(u.tx.sqlCount, 2);
  assert.ok(!JSON.stringify(u.tx).includes('secret-kim'));
  const m = fake.got.find((x) => x.type === 'app');
  assert.equal(m.agent, 'py-run');
  assert.match(m.inst, /:\d+$/);
  const rt = await until(() => fake.got.find((x) => x.rt), 8000);
  assert.equal(rt.rt.lang, 'python');
  assert.ok(rt.rt.rss > 1e6 && rt.rt.threads >= 1, JSON.stringify(rt.rt));
  assert.equal(rt.rtInfo.lang, 'python');
});

test('밖으로 나가는 호출(urllib): 주소 · 시간 · 상태를 기록하고, 추적 번호를 넘겨 받는 쪽과 이어진다', { skip }, async () => {
  const { hit, fake, port } = await boot('app_http.py', 'run');
  const c = await hit('/call');
  assert.equal(c.api.length, 1, JSON.stringify(c.tx.steps));
  assert.equal(c.api[0].name, 'GET /slow/:id');
  assert.equal(c.api[0].target, '127.0.0.1:' + port);
  assert.equal(c.api[0].status, 200);
  assert.ok(c.api[0].el >= 250 && c.tx.apiTime >= 250, JSON.stringify(c.api[0]));
  assert.ok(!JSON.stringify(c.tx).includes('secret'), '주소의 ? 뒤는 보내지 않는다');
  const nth = c.tx.steps.indexOf(c.api[0]).toString(16).padStart(4, '0'); // 몇 번째 구간이 부른 것인지도 함께 간다
  assert.equal(c.body, `00-${c.tx.trace}-${c.tx.id}${nth}-01`, '받는 쪽에 traceparent 가 갔다');
  const callee = await until(() => fake.got.flatMap((m) => m.tx || []).find((t) => t.service === 'GET /slow/:id' && t.trace === c.tx.trace), 8000);
  assert.ok(callee, '받는 쪽 요청이 같은 추적 번호로 기록된다');
  assert.equal(callee.parent, c.tx.id + nth);

  const f = await hit('/call-fail');
  assert.equal(f.api[0].status, 503);
  assert.equal(f.api[0].err, 'HTTP 503');
  assert.equal(f.tx.error, null, '앱이 처리한 실패는 요청의 에러가 아니다');
  const r = await hit('/call-refused');
  assert.equal(r.api.length, 1, JSON.stringify(r.tx.steps));
  assert.ok(r.api[0].err, '연결 실패가 에러로 남는다');
});

test('예외와 5xx: 에러로 남기고, 애플리케이션의 동작은 에이전트가 없을 때와 같다', { skip }, async () => {
  const { hit } = await boot('app_http.py', 'run');
  const b = await hit('/boom');
  assert.match(b.tx.error, /ValueError: 일부러 낸 예외/);
  const s = await hit('/bad-sql');
  assert.equal(s.status, 500);
  assert.match(s.sql[0].err, /no such table/);
  assert.ok(s.sql[0].stack.includes('OperationalError'));
  assert.match(s.tx.error, /^HTTP 500 · .*no such table/);
  const ok = await hit('/users/17', 'GET /users/:id');
  assert.equal(ok.status, 200, '예외 뒤에도 서버는 계속 돈다');
});

test('PYTHONPATH 만으로 붙이기 + WSGI(wsgiref): 요청 하나를 한 번만 기록한다', { skip }, async () => {
  const { hit, fake } = await boot('app_wsgi.py', 'path');
  const i = await hit('/items/42', 'GET /items/:id');
  assert.equal(i.body, 'item');
  assert.equal(i.sql.length, 1);
  assert.equal(i.sql[0].name, 'SELECT ?');
  const e = await hit('/other');
  assert.match(e.tx.error, /^HTTP 500/);
  const o = await hit('/oops');
  assert.match(o.tx.error, /RuntimeError: wsgi 예외/);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(fake.got.flatMap((m) => m.tx || []).filter((t) => t.service === 'GET /items/:id').length, 1);
  assert.equal(fake.got.find((m) => m.type === 'app').agent, 'py-path');
});

test('앱의 예외 · 응답 모양 · 속도를 바꾸지 않는다: 글로 바꿀 수 없는 예외, Content-Length, 아주 자주 불리는 작은 함수', { skip }, async () => {
  const { hit, fake, port } = await boot('app_load.py', 'path');
  const plain = spawn(PY, [path.join(FIX, 'app_load.py'), String(await freePort())], { stdio: ['ignore', 'pipe', 'inherit'] });
  const pport = plain.spawnargs.at(-1);
  stops.push(async () => { plain.kill(); await new Promise((r) => plain.once('exit', r)); });
  await until(async () => (await fetch(`http://127.0.0.1:${pport}/`).catch(() => null))?.ok, 10000);
  assert.equal((await hit('/broken')).body, 'Broken', '앱의 except 가 받는 예외가 그대로여야 한다');
  const head = async (p, q, h = {}) => { const r = await fetch(`http://127.0.0.1:${p}${q}`, { headers: h }); await r.text(); return r.headers; };
  assert.equal((await head(port, '/')).get('content-length'), (await head(pport, '/')).get('content-length'));
  assert.equal((await head(port, '/')).get('server-timing'), null);
  const link = (await head(port, '/', { referer: 'http://shop.local/', accept: '*/*' })).get('server-timing');
  assert.match(link, /^watching;desc="[0-9a-f]{12}"$/);
  // 50만 번 불리는 한 줄짜리 함수: 처음 2만 번만 재고 그 뒤로는 손대지 않는다
  const ms = async (p) => Number(await (await fetch(`http://127.0.0.1:${p}/hot`)).text());
  const first = await ms(port), again = Math.min(await ms(port), await ms(port)), bare = Math.min(await ms(pport), await ms(pport));
  assert.ok(first < bare * 3 + 150 && again < bare * 1.6 + 40, `에이전트 없이 ${bare}ms, 처음 ${first}ms, 그다음 ${again}ms`);
  // 도중에 재기를 그만둔 뒤에도 함수의 관계가 어긋나지 않는다
  const a = await hit('/after');
  const names = a.tx.steps.filter((x) => x.t === 'method').map((x) => x.name + '<' + (x.p === undefined ? '' : a.tx.steps[x.p].name));
  // 함수 흐름은 Python 3.12 부터 잰다. 그 아래에서는 함수 없이 요청만 남는다
  const flow = spawnSync(PY, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)']).status === 0;
  assert.deepEqual(names.filter((n) => /^(outer|inner|scan|tail)/.test(n)), flow ? ['outer<app', 'inner<outer', 'scan<inner', 'tail<inner'] : []);
  assert.ok(fake.got.length);
});

test('SQL 값 가리기와 큰 묶음 나눠 보내기 (Python)', { skip }, () => {
  const code = `
import sys, json
sys.path.insert(0, sys.argv[1])
import watching_agent as w
w.CFG.update({'url': 'http://127.0.0.1:9'})
S = lambda q, dq=True: w.shape(q, dq)
batch = [{'id': str(i), 'steps': [{'name': '가' * 300, 't': 'sql'}] * 100} for i in range(200)]
sent, rounds = [], 0
w._finished[:] = batch
while w._finished:
    b = w._finished[:2000]; del w._finished[:len(b)]
    body = w._pack({'tx': b}, b); rounds += 1
    assert len(body) <= w.MAX_BODY, len(body)
    sent += [x['id'] for x in json.loads(body)['tx']]
one = [{'id': 'x', 'steps': [{'name': '나' * 9000, 't': 'sql'} for _ in range(500)]}]
body = w._pack({'tx': one}, one)
print(json.dumps({'my': S("SELECT 'a' # secret\\nFROM t"), 'tag': S("SELECT $a1$it's secret$a1$, 1", False), 'pgop': S("SELECT a #> '{x}' FROM t", False),
  'sent': len(set(sent)), 'n': len(sent), 'rounds': rounds, 'one': len(json.loads(body)['tx']), 'size': len(body)}))`;
  const r = spawnSync(PY, ['-c', code, AGENT], { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o.my, 'SELECT ? FROM t'); assert.equal(o.tag, 'SELECT ?, ?'); assert.equal(o.pgop, 'SELECT a #> ? FROM t');
  assert.equal(o.sent, 200); assert.equal(o.n, 200); assert.ok(o.rounds > 1);
  assert.equal(o.one, 1); assert.ok(o.size <= 4e6);
});

test('상시 프로파일: 시간을 쓴 함수를 호출 경로와 함께 보내고, 기다리는 스레드는 쉬는 것으로 센다', { skip }, async () => {
  const { fake, port } = await boot('app_http.py', 'run', { WATCHING_PROFILE_EVERY_MS: '2000', WATCHING_PROFILE_STEP_MS: '20' });
  const t = setInterval(() => fetch(`http://127.0.0.1:${port}/burn`).catch(() => {}), 150);
  try {
    const p = await until(() => fake.got.find((m) => m.type === 'profile' && (m.stacks || []).some((s) => s[0].some((f) => f.startsWith('hot_loop_for_profile')))), 12000);
    assert.ok(p, '프로파일이 오지 않았습니다: ' + JSON.stringify(fake.got.filter((m) => m.type === 'profile').slice(0, 1)).slice(0, 600));
    assert.equal(p.lang, 'python');
    const hot = p.stacks.find((s) => s[0].some((f) => f.startsWith('hot_loop_for_profile')));
    const i = hot[0].findIndex((f) => f.startsWith('hot_loop_for_profile'));
    assert.match(hot[0][i], /^hot_loop_for_profile \(python\/app_http\.py:\d+\)$/);
    assert.ok(hot[0][i - 1].startsWith('do_GET'), hot[0].join(' > '));
    assert.ok(p.idleMs > 0, '연결을 기다리는 주 스레드는 쉬는 시간으로 센다');
    assert.ok(!p.stacks.some((s) => s[0].some((f) => f.includes('watching_agent'))), '에이전트 자신의 코드는 넣지 않는다');
  } finally { clearInterval(t); }
});

test('WATCHING_PROFILE=0 이면 프로파일을 보내지 않는다', { skip }, async () => {
  const { hit, fake } = await boot('app_http.py', 'run', { WATCHING_PROFILE: '0', WATCHING_PROFILE_EVERY_MS: '2000' });
  await hit('/users/17', 'GET /users/:id');
  await new Promise((r) => setTimeout(r, 3500));
  assert.ok(!fake.got.some((m) => m.type === 'profile'));
});

// 실제 프레임워크: test/lib-python (가상 환경)에 Flask · requests · FastAPI · uvicorn 을 받아 두었을 때만 돈다 (받는 법: README 의 "테스트")
const fs = require('node:fs');
const VPY = [process.env.WATCHING_TEST_PY, path.join(__dirname, '..', 'lib-python', 'Scripts', 'python.exe'), path.join(__dirname, '..', 'lib-python', 'bin', 'python')].find((p) => p && fs.existsSync(p));
const has = (mods) => !!VPY && spawnSync(VPY, ['-c', 'import ' + mods]).status === 0;

test('실제 Flask + requests: 요청 하나를 한 번만, 경로 · SQL · 외부 호출 · 예외를 기록한다', { skip: !has('flask, requests') && 'test/lib-python 에 Flask · requests 가 없습니다' }, async () => {
  const { hit, fake, port } = await boot('app_flask.py', 'path', {}, VPY);
  const o = await hit('/orders/7', 'GET /orders/:id');
  assert.equal(o.body, '200');
  assert.equal(o.sql.length, 2, JSON.stringify(o.tx.steps));
  assert.equal(o.sql[1].name, 'INSERT INTO o VALUES (?, ?)');
  assert.equal(o.api.length, 1, JSON.stringify(o.tx.steps));
  assert.equal(o.api[0].name, 'GET /slow/:id');
  assert.equal(o.api[0].target, '127.0.0.1:' + port);
  assert.equal(o.api[0].status, 200);
  assert.ok(o.api[0].el >= 250, String(o.api[0].el));
  assert.ok(!JSON.stringify(o.tx).includes('secret'));
  const callee = await until(() => fake.got.flatMap((m) => m.tx || []).find((t) => t.service === 'GET /slow/:id' && t.trace === o.tx.trace), 8000);
  assert.ok(callee, 'requests 로 부른 쪽이 같은 추적 번호로 이어진다');
  const r = await hit('/refused');
  assert.equal(r.body, 'handled');
  assert.equal(r.api.length, 1, JSON.stringify(r.tx.steps));
  assert.ok(r.api[0].err, 'https 연결 실패가 에러로 남는다');
  const b = await hit('/boom');
  assert.equal(b.status, 500);
  assert.equal(b.tx.error, 'ValueError: flask 예외', 'Flask 가 500 화면으로 바꾼 예외도 무엇이었는지 남긴다');
  assert.ok(b.tx.steps.some((s) => s.stack && /at boom \(.*app_flask\.py:\d+:1\)/.test(s.stack)), JSON.stringify(b.tx.steps));
  await new Promise((r2) => setTimeout(r2, 1500));
  assert.equal(fake.got.flatMap((m) => m.tx || []).filter((t) => t.service === 'GET /orders/:id').length, 1);
});

test('실제 FastAPI(uvicorn): async · 스레드 풀 처리 함수 모두 요청과 SQL 을 기록한다', { skip: !has('fastapi, uvicorn') && 'test/lib-python 에 FastAPI · uvicorn 이 없습니다' }, async () => {
  const { hit } = await boot('app_fastapi.py', 'path', {}, VPY);
  const a = await hit('/items/5', 'GET /items/:id');
  assert.equal(a.body, '{"n":5}');
  assert.ok(a.tx.elapsed >= 180, String(a.tx.elapsed));
  assert.equal(a.sql.length, 1);
  assert.equal(a.sql[0].name, 'SELECT ?');
  const s2 = await hit('/sync/5', 'GET /sync/:id');
  assert.equal(s2.sql.length, 1, '스레드 풀로 넘어간 처리에서도 SQL 이 그 요청에 붙는다: ' + JSON.stringify(s2.tx.steps));
  const b = await hit('/boom');
  assert.equal(b.status, 500);
  assert.ok(b.tx.error, JSON.stringify(b.tx.error));
});

test('실제 httpx · aiohttp: 비동기 외부 호출을 하나씩, 동시에 부른 것도 빠짐없이 기록한다', { skip: !has('fastapi, uvicorn, httpx, aiohttp') && 'test/lib-python 에 httpx · aiohttp 가 없습니다' }, async () => {
  const { hit, fake, port } = await boot('app_async.py', 'path', {}, VPY);
  const t = await hit('/together');
  assert.equal(t.body, '[200,200,200]');
  assert.equal(t.api.length, 3, '동시에 부른 셋이 모두 남는다: ' + JSON.stringify(t.tx.steps));
  for (const s of t.api) { assert.equal(s.name, 'GET /slow/:id'); assert.equal(s.target, '127.0.0.1:' + port); assert.equal(s.status, 200); assert.ok(s.el >= 180, String(s.el)); }
  assert.ok(await until(() => fake.got.flatMap((m) => m.tx || []).filter((x) => x.service === 'GET /slow/:id' && x.trace === t.tx.trace).length === 3, 8000), '부른 쪽 셋이 같은 추적 번호로 이어진다');
  for (const p of ['/aio', '/plain']) {
    const o = await hit(p);
    assert.equal(o.body, '200');
    assert.equal(o.api.length, 1, p + JSON.stringify(o.tx.steps));
    assert.equal(o.api[0].status, 200);
    assert.ok(o.api[0].el >= 180, p + ' ' + o.api[0].el);
  }
  const r = await hit('/refused');
  assert.equal(r.body, '"handled"');
  assert.equal(r.api.length, 1);
  assert.ok(r.api[0].err, '연결 실패가 에러로 남는다');
});
