// 상시 프로파일링: 에이전트가 평소에 뜬 호출 경로를 수집 서버가 모아 기간별로 합쳐 주는지,
// 실제 Node.js · Java 프로세스에 붙였을 때 CPU 를 쓰는 함수를 찾아내는지 확인한다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, start, until, fakeCollector, run } = require('../helper');

let c;
before(async () => { c = await start(); });
after(() => c.stop());

const prof = (agent, stacks, over = {}) => ({ type: 'profile', agent, lang: 'node', sec: 5, totalMs: 5000, idleMs: 4000, stacks, ...over });

test('수집 서버: 여러 번 받은 것을 호출 경로별로 합치고, 함수별 자기 시간 · 전체 시간을 낸다', async () => {
  assert.equal(await c.ingest(prof('p-app', [[['main', 'handle', 'parse'], 300], [['main', 'handle', 'query'], 100]])), 204);
  assert.equal(await c.ingest(prof('p-app', [[['main', 'handle', 'parse'], 200], [['main', 'gc'], 50]])), 204);
  const v = (await c.get('/api/app/p-app/profile')).json;
  assert.equal(v.n, 2);
  assert.equal(v.sec, 10);
  assert.equal(v.busyMs, 650);
  assert.deepEqual(v.stacks[0], [['main', 'handle', 'parse'], 500], '같은 경로는 시간을 더한다');
  const by = Object.fromEntries(v.top.map((t) => [t.fn, t]));
  assert.equal(by.parse.self, 500);
  assert.equal(by.handle, undefined, '자기 시간이 없는 함수는 순위에 없다');
  assert.equal(v.top[0].fn, 'parse');
  assert.ok((await c.snapshot()).targets.some((t) => t.kind === 'app' && t.name === 'p-app'), '대상으로 등록된다');
  const empty = (await c.get('/api/app/p-app/profile?from=1&to=2')).json;
  assert.equal(empty.n, 0);
  assert.deepEqual(empty.stacks, []);
});

test('수집 서버: 이상한 모양은 버리고, 너무 깊은 경로는 안쪽만 남긴다', async () => {
  const deep = Array.from({ length: 200 }, (_, i) => 'f' + i);
  await c.ingest(prof('p-bad', [[deep, 10], ['not-array', 5], [['a'], 'x'], [[], 3], [['<img src=x onerror=1>'], 7], [[{ a: 1 }], 2]]));
  const v = (await c.get('/api/app/p-bad/profile')).json;
  const d = v.stacks.find((s) => s[0].includes('f199'));
  assert.equal(d[0].length, 60);
  assert.equal(d[0][0], 'f140');
  assert.ok(v.stacks.every((s) => s[0].every((f) => typeof f === 'string') && typeof s[1] === 'number'));
  assert.equal(await c.ingest({ type: 'profile', agent: 'p-none', stacks: 'x' }), 204);
  assert.ok(!(await c.snapshot()).targets.some((t) => t.name === 'p-none'), '쓸 수 없는 것만 보낸 대상은 등록하지 않는다');
});

test('수집 서버: 못 보는 대상의 프로파일은 주지 않고, 대상을 지우면 함께 지운다', async () => {
  await c.ingest(prof('p-a', [[['x'], 10]]));
  await c.ingest(prof('p-b', [[['y'], 10]]));
  const v = await c.user('viewer', ['app:p-a']);
  assert.equal((await c.get('/api/app/p-a/profile', v)).status, 200);
  assert.equal((await c.get('/api/app/p-b/profile', v)).status, 403);
  assert.equal((await c.del('/api/targets/app/p-b')).status, 200);
  assert.equal((await c.get('/api/app/p-b/profile')).json.n, 0);
});

test('Node.js 에이전트: CPU 를 쓰는 함수를 호출 경로와 함께 찾아낸다', async () => {
  const fake = await fakeCollector();
  const app = run([path.join(__dirname, '..', 'fixtures', 'burn.js')], { env: { COLLECTOR: fake.url, STAY_MS: '14000', WATCHING_PROFILE_EVERY_MS: '5000', WATCHING_PROFILE_SEC: '2' }, ms: 20000 });
  try {
    const p = await until(() => fake.got.find((m) => m.type === 'profile' && m.stacks && m.stacks.length), 13000);
    assert.ok(p, '프로파일이 오지 않았습니다');
    assert.equal(p.lang, 'node');
    assert.equal(p.sec, 2);
    const hot = p.stacks.find((s) => s[0].some((f) => f.startsWith('hotLoopForProfile')));
    assert.ok(hot, '뜨거운 함수가 있어야 한다: ' + JSON.stringify(p.stacks.slice(0, 3)));
    const i = hot[0].findIndex((f) => f.startsWith('hotLoopForProfile'));
    assert.ok(hot[0][i - 1].startsWith('handleRequest'), '부른 쪽이 바깥에 온다: ' + hot[0].join(' > '));
    assert.match(hot[0][i], /burn\.js:\d+\)$/, '파일과 줄이 붙는다');
    const busy = p.stacks.reduce((a, s) => a + s[1], 0);
    assert.ok(busy > 500 && busy <= p.totalMs + 50, `일한 시간 ${busy}ms / 전체 ${p.totalMs}ms`);
    assert.ok(p.idleMs > 0, '쉬는 시간은 따로 센다');
    assert.equal(await c.ingest(p), 204, '수집 서버가 그대로 받는다');
    assert.ok((await c.get('/api/app/burn-app/profile')).json.top.some((t) => t.fn.startsWith('hotLoopForProfile')));
  } finally { await app.catch(() => {}); await fake.close(); }
});

test('Node.js 에이전트: WATCHING_PROFILE=0 이면 뜨지 않는다', async () => {
  const fake = await fakeCollector();
  const app = run([path.join(__dirname, '..', 'fixtures', 'burn.js')], { env: { COLLECTOR: fake.url, STAY_MS: '8000', WATCHING_PROFILE_EVERY_MS: '5000', WATCHING_PROFILE_SEC: '1', WATCHING_PROFILE: '0' }, ms: 12000 });
  await app.catch(() => {});
  assert.ok(fake.got.length > 0, '다른 데이터는 온다');
  assert.ok(!fake.got.some((m) => m.type === 'profile'));
  await fake.close();
});

const hasJdk = spawnSync('javac', ['-version']).status === 0 && spawnSync('java', ['-version']).status === 0;
test('Java 에이전트: 실행 중인 메서드를 찾아내고, 연결을 기다리는 스레드는 쉬는 것으로 센다', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-prof-'));
  const cc = spawnSync('javac', ['-encoding', 'UTF-8', '-d', out, path.join(__dirname, '..', 'fixtures', 'java', 'BurnDemo.java')], { encoding: 'utf8' });
  assert.equal(cc.status, 0, cc.stderr);
  const fake = await fakeCollector();
  const child = spawn('java', ['-javaagent:' + path.join(ROOT, 'agent', 'java', 'watching-agent.jar'), '-Dwatching.url=' + fake.url, '-Dwatching.app=java-burn', '-Dwatching.profile.every=3000', '-Dwatching.profile.step=50', '-cp', out, 'BurnDemo', '25000'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  try {
    const p = await until(() => fake.got.find((m) => m.type === 'profile' && m.stacks && m.stacks.length), 20000);
    assert.ok(p, '프로파일이 오지 않았습니다. ' + log.slice(-400));
    assert.equal(p.lang, 'java');
    const hot = p.stacks.find((s) => s[0].includes('BurnDemo.hotLoopForProfile'));
    assert.ok(hot, JSON.stringify(p.stacks.slice(0, 3)));
    assert.equal(hot[0][hot[0].indexOf('BurnDemo.hotLoopForProfile') - 1], 'BurnDemo.handleRequest');
    assert.ok(hot[1] > 1000, '거의 내내 그 메서드에 있었다: ' + hot[1]);
    // 소켓의 accept 만 본다: 켜지는 중에 잡히면 클래스를 읽는 ClassReader.accept 가 섞인다.
    // 막 들어가는 순간(아직 쉬기 전)이 표본 한둘에 잡힐 수는 있다. 기다리는 시간을 세었다면 수천 ms 가 된다
    const waiting = p.stacks.filter((s) => s[0].some((f) => /Socket\w*\.\w*accept/i.test(f))).reduce((a, s) => a + s[1], 0);
    assert.ok(waiting <= 200, `연결을 기다리는 스레드는 경로에 넣지 않는다: ${waiting}ms`);
    assert.ok(p.idleMs > 0, '기다린 시간은 쉬는 시간으로 센다');
    assert.ok(!p.stacks.some((s) => s[0].some((f) => f.startsWith('WatchingAgent'))), '에이전트 자신의 스레드는 세지 않는다');
    assert.equal(await c.ingest(p), 204);
    assert.equal((await c.get('/api/app/java-burn/profile')).json.lang, 'java');
  } finally {
    child.kill(); await new Promise((r) => child.once('exit', r));
    await fake.close(); fs.rmSync(out, { recursive: true, force: true });
  }
});

test('프로파일의 이름: 내 코드 · Node 자체 · 모니터링 에이전트를 가려 적는다', async () => {


  const fake = await fakeCollector();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w-prof-')), file = path.join(dir, 'app.js');
  fs.writeFileSync(file, "const http = require('http');\nfunction mine() { let x = 0; for (let i = 0; i < 3e6; i++) x += Math.sqrt(i); return x; }\nconst s = http.createServer((q, r) => { mine(); r.end('ok'); }).listen(0, () => setInterval(() => http.get({ port: s.address().port }, (r) => r.resume()), 15));\n");
  // V8 이 mine 을 부르는 쪽에 합쳐 버리면(에이전트가 없어도 때에 따라 생긴다) 이름이 나오지 않는다: 이름을 적는 방식만 보려고 합치기를 끈다
  const child = spawn(process.execPath, ['--no-turbo-inlining', '--require', path.join(__dirname, '..', '..', 'agent', 'node', 'auto.js'), file], { env: { ...process.env, WATCHING_URL: fake.url, WATCHING_KEY: 'k', WATCHING_APP: 'prof', WATCHING_PROFILE_EVERY_MS: '5000', WATCHING_PROFILE_SEC: '1' }, stdio: 'ignore' });
  try {
    let p;
    for (let i = 0; i < 80 && !(p = fake.got.find((m) => m.type === 'profile')); i++) await new Promise((r) => setTimeout(r, 250));
    assert.ok(p, '프로파일이 오지 않았습니다');
    const names = [...new Set(p.stacks.flatMap(([f]) => f))];
    assert.ok(names.some((n) => /^mine \(.*app\.js:2\)$/.test(n)), names.join('\n'));
    const own = names.filter((n) => /(auto|tracer|methods)\.js:/.test(n));
    assert.ok(own.length && own.every((n) => n.includes('(watching:')), own.join('\n'));
    assert.ok(!names.some((n) => /\((process|internal|undici)\//.test(n)), names.join('\n'));
  } finally { child.kill(); await fake.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
