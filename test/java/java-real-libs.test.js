// Java 에이전트: 실제 OkHttp(3.x · 4.x)와 Apache HttpClient(4.x · 5.x)에 붙여 밖으로 나가는 호출을 기록하는지 확인한다.
// 라이브러리 파일은 저장소에 없다. test/lib-java/ 에 받아 두었을 때만 돈다 (받는 법: README 의 "테스트").
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, until, fakeCollector, freePort } = require('../helper');

const LIB = path.join(__dirname, '..', 'lib-java');
const SRC = path.join(__dirname, '..', 'fixtures', 'java-real');
const hasJdk = spawnSync('javac', ['-version']).status === 0 && spawnSync('java', ['-version']).status === 0;
const jars = (...names) => names.map((n) => path.join(LIB, n));
const SETS = {
  okhttp4: jars('okhttp-4.12.0.jar', 'okio-jvm-3.6.0.jar', 'kotlin-stdlib-1.9.10.jar'),
  okhttp3: jars('okhttp-3.14.9.jar', 'okio-1.17.2.jar'),
  apache: jars('httpclient-4.5.14.jar', 'httpcore-4.4.16.jar', 'commons-logging-1.2.jar', 'commons-codec-1.11.jar', 'httpclient5-5.3.1.jar', 'httpcore5-5.2.4.jar', 'httpcore5-h2-5.2.4.jar', 'slf4j-api-1.7.36.jar'),
};
const skip = (set) => (!hasJdk ? 'JDK 가 없습니다' : !SETS[set].every((f) => fs.existsSync(f)) ? 'test/lib-java 에 라이브러리가 없습니다' : false);
const stops = [];
after(async () => { for (const s of stops) await s(); });

// 그 라이브러리로 컴파일해 에이전트를 붙여 띄우고, 주소 하나를 불러 그 요청의 기록을 돌려주는 함수를 준다
async function boot(set, main) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-real-'));
  const cp = [out, ...SETS[set]].join(path.delimiter);
  const c = spawnSync('javac', ['-encoding', 'UTF-8', '-nowarn', '-cp', cp, '-d', out, path.join(SRC, main + '.java')], { encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  const fake = await fakeCollector();
  const port = await freePort();
  const child = spawn('java', ['-javaagent:' + path.join(ROOT, 'agent', 'java', 'watching-agent.jar'), '-Dwatching.url=' + fake.url, '-Dwatching.app=real-' + set, '-Dwatching.diag=0', '-cp', cp, main, String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  stops.push(async () => { child.kill(); await new Promise((r) => child.once('exit', r)); await fake.close(); fs.rmSync(out, { recursive: true, force: true }); });
  assert.ok(await until(() => log.includes('READY'), 20000), '서버가 뜨지 않았습니다: ' + log);
  return async (p) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`);
    const body = await r.text();
    const tx = await until(() => fake.got.flatMap((m) => m.tx || []).find((t) => t.service === 'GET ' + p), 15000);
    assert.ok(tx, p + ' 의 기록이 오지 않았습니다. ' + log.slice(-500));
    const api = tx.steps.filter((s) => s.t === 'api');
    // 부른 쪽의 그 구간 번호를 달고 온, 받은 쪽의 기록
    const callee = (s) => until(() => fake.got.flatMap((m) => m.tx || []).find((t) => t.trace === tx.trace && t.parent === tx.id + tx.steps.indexOf(s).toString(16).padStart(4, '0')), 8000);
    return { body, tx, api, port, callee };
  };
}

for (const set of ['okhttp4', 'okhttp3']) {
  test(`실제 ${set === 'okhttp4' ? 'OkHttp 4.12' : 'OkHttp 3.14'}: execute 와 enqueue 를 한 번씩만, 응답이 올 때까지의 시간으로 기록한다`, { skip: skip(set) }, async () => {
    const hit = await boot(set, 'OkDemo');
    const ex = await hit('/t/execute');
    assert.equal(ex.body, '200');
    assert.equal(ex.api.length, 1, JSON.stringify(ex.tx.steps));
    assert.equal(ex.api[0].name, 'GET /slow/:id');
    assert.equal(ex.api[0].target, '127.0.0.1:' + ex.port);
    assert.equal(ex.api[0].status, 200);
    assert.ok(ex.api[0].el >= 250, String(ex.api[0].el));
    assert.ok(await ex.callee(ex.api[0]), 'execute: 받은 쪽 기록이 같은 흐름으로 이어지지 않는다');

    const en = await hit('/t/enqueue');
    assert.equal(en.body, '200');
    assert.equal(en.api.length, 1, JSON.stringify(en.tx.steps));
    assert.equal(en.api[0].name, 'GET /slow/:id');
    assert.equal(en.api[0].status, 200);
    assert.ok(en.api[0].el >= 250, 'enqueue 는 바로 돌아오지만 0.3초 걸린 호출로 남아야 한다: ' + en.api[0].el);
    assert.ok(en.tx.apiTime >= 250, '요청의 외부 호출 시간: ' + en.tx.apiTime);
    assert.ok(await en.callee(en.api[0]), 'enqueue: 받은 쪽 기록이 같은 흐름으로 이어지지 않는다');

    const bad = await hit('/t/enqueue-fail');
    assert.equal(bad.body, '503');
    assert.equal(bad.api[0].status, 503);
    assert.equal(bad.api[0].err, 'HTTP 503');

    const refused = await hit('/t/enqueue-refused');
    assert.equal(refused.body, 'failed');
    assert.equal(refused.api.length, 1);
    assert.ok(refused.api[0].err, '연결 실패가 에러로 남아야 한다: ' + JSON.stringify(refused.api[0]));

    const two = await hit('/t/enqueue-two');
    assert.equal(two.body, '200,200');
    assert.equal(two.api.length, 2);
    assert.deepEqual(two.api.map((s) => s.name), ['GET /slow/:id', 'GET /slow/:id']);
    for (const s of two.api) { assert.ok(await two.callee(s), '동시에 보낸 두 호출이 저마다 제 줄에 이어져야 한다'); assert.equal(s.status, 200); assert.ok(s.el >= 250, String(s.el)); }
  });
}

test('실제 Apache HttpClient 4.5 · 5.3: 주소 · 시간 · 상태 · 실패를 기록하고, 주소의 ? 뒤는 남기지 않는다', { skip: skip('apache') }, async () => {
  const hit = await boot('apache', 'ApacheDemo');
  for (const v of ['a4', 'a5']) {
    const ok = await hit('/t/' + v);
    assert.equal(ok.body, '200', v);
    assert.equal(ok.api.length, 1, v + ' ' + JSON.stringify(ok.tx.steps));
    assert.equal(ok.api[0].name, 'GET /slow/:id', v);
    assert.equal(ok.api[0].target, '127.0.0.1:' + ok.port, v);
    assert.equal(ok.api[0].status, 200, v);
    assert.ok(ok.api[0].el >= 250, v + ' ' + ok.api[0].el);
    assert.ok(ok.tx.apiTime >= 250, v);
    assert.ok(await ok.callee(ok.api[0]), v + ': 받은 쪽 기록이 같은 흐름으로 이어지지 않는다');
    assert.ok(!JSON.stringify(ok.tx).includes('secret'), v + ': 주소의 ? 뒤(검색어 등)는 보내지 않는다');

    // 요청 객체 하나를 두 번 쓴다: 두 번째에 첫 번째의 추적 번호가 남아 있으면 안 된다
    const again = await hit('/t/' + v + '-reuse');
    assert.equal(again.body, '200,200,clean', v);
    assert.equal(again.api.length, 2, v);
    for (const s of again.api) assert.ok(await again.callee(s), v + ': 다시 쓴 요청 객체');

    const bad = await hit('/t/' + v + '-fail');
    assert.equal(bad.body, '503', v);
    assert.equal(bad.api[0].name, 'POST /fail', v);
    assert.equal(bad.api[0].status, 503, v);
    assert.equal(bad.api[0].err, 'HTTP 503', v);

    const refused = await hit('/t/' + v + '-refused');
    assert.equal(refused.body, 'refused', v);
    assert.equal(refused.api.length, 1, v);
    assert.ok(refused.api[0].err, v + ': 연결 실패가 에러로 남아야 한다');
  }
});
