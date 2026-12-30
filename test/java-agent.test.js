// Java 에이전트: 밖으로 나가는 호출을 방식별로 기록하는지 실제 JVM 에 붙여 확인한다. JDK(javac · java)가 없으면 건너뛴다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, until, fakeCollector, freePort } = require('./helper');

const hasJdk = spawnSync('javac', ['-version']).status === 0 && spawnSync('java', ['-version']).status === 0;
const SRC = path.join(__dirname, 'fixtures', 'java');
let fake, child, port, out, log = '';

before(async () => {
  if (!hasJdk) return;
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-java-'));
  const files = ['HttpDemo.java', 'okhttp3/Call.java', 'okhttp3/Request.java', 'okhttp3/HttpUrl.java', 'okhttp3/Response.java', 'okhttp3/internal/connection/RealCall.java'].map((f) => path.join(SRC, f));
  const c = spawnSync('javac', ['-encoding', 'UTF-8', '-d', out, ...files], { encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  fake = await fakeCollector();
  port = await freePort();
  child = spawn('java', ['-javaagent:' + path.join(ROOT, 'agent', 'java', 'watching-agent.jar'), '-Dwatching.url=' + fake.url, '-Dwatching.app=java-http', '-Dwatching.diag=0', '-cp', out, 'HttpDemo', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  assert.ok(await until(() => log.includes('READY'), 20000), '서버가 뜨지 않았습니다: ' + log);
});
after(async () => {
  if (child) { child.kill(); await new Promise((r) => child.once('exit', r)); }
  if (fake) await fake.close();
  if (out) fs.rmSync(out, { recursive: true, force: true });
});

// 그 주소를 한 번 부르고, 에이전트가 보낸 그 요청의 기록을 돌려준다
async function traced(p) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`);
  const body = await r.text();
  const tx = await until(() => fake.got.flatMap((m) => m.tx || []).find((t) => t.service === 'GET ' + p), 15000);
  assert.ok(tx, p + ' 의 기록이 오지 않았습니다. ' + log.slice(-500));
  return { body, tx, api: tx.steps.filter((s) => s.t === 'api') };
}

test('기다리는 호출(send): 걸린 시간과 상태를 기록한다', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  const { body, tx, api } = await traced('/t/send');
  assert.equal(body, '200');
  assert.equal(api.length, 1);
  assert.equal(api[0].name, 'GET /slow/:id');
  assert.equal(api[0].target, '127.0.0.1:' + port);
  assert.equal(api[0].status, 200);
  assert.ok(api[0].el >= 250, '0.3초 걸린 호출: ' + api[0].el);
  assert.ok(tx.apiTime >= 250);
});

test('기다리지 않는 호출(sendAsync): 응답이 올 때까지의 시간을 기록한다', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  const { body, tx, api } = await traced('/t/async');
  assert.equal(body, '200');
  assert.equal(api.length, 1, JSON.stringify(tx.steps));
  assert.equal(api[0].name, 'GET /slow/:id');
  assert.equal(api[0].status, 200);
  assert.ok(api[0].el >= 250, '0.3초 걸린 호출인데 ' + api[0].el + 'ms 로 기록됨');
  assert.ok(tx.apiTime >= 250, '요청의 외부 호출 시간: ' + tx.apiTime);
});

test('sendAsync: 5xx 응답과 연결 실패도 에러로 남긴다', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  const bad = await traced('/t/async-fail');
  assert.equal(bad.api[0].status, 503);
  assert.equal(bad.api[0].err, 'HTTP 503');
  const refused = await traced('/t/async-refused');
  assert.equal(refused.body, 'refused');
  assert.equal(refused.api.length, 1);
  assert.ok(refused.api[0].err, '연결 실패가 에러로 남아야 한다: ' + JSON.stringify(refused.api[0]));
});

test('sendAsync 두 개를 한꺼번에: 각각 따로 기록한다', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  const { body, api } = await traced('/t/async-two');
  assert.equal(body, '200,200');
  assert.equal(api.length, 2);
  for (const s of api) { assert.ok(s.el >= 250, String(s.el)); assert.equal(s.status, 200); }
});

test('OkHttp 의 execute(): 주소 · 시간 · 상태를 기록한다 (OkHttp 와 같은 모양의 대역으로 확인)', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  const { body, api } = await traced('/t/okhttp');
  assert.equal(body, '200');
  assert.equal(api.length, 1);
  assert.equal(api[0].name, 'GET /slow/:id');
  assert.equal(api[0].target, '127.0.0.1:' + port);
  assert.equal(api[0].status, 200);
  assert.ok(api[0].el >= 250, String(api[0].el));
});

test('수집 서버가 꺼져 있던 동안의 요청 기록을 모아 두었다가 다시 보낸다', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  const http = require('node:http');
  const cport = await freePort(), aport = await freePort();
  let out2 = '';
  const app = spawn('java', ['-javaagent:' + path.join(ROOT, 'agent', 'java', 'watching-agent.jar'), '-Dwatching.url=http://127.0.0.1:' + cport, '-Dwatching.app=java-hold', '-Dwatching.diag=0', '-cp', out, 'HttpDemo', String(aport)], { stdio: ['ignore', 'pipe', 'pipe'] });
  app.stdout.on('data', (d) => (out2 += d));
  app.stderr.on('data', (d) => (out2 += d));
  const got = [];
  const s = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { try { got.push(JSON.parse(b)); } catch {} res.writeHead(204).end(); }); });
  try {
    assert.ok(await until(() => out2.includes('READY'), 20000), out2);
    for (let i = 0; i < 3; i++) assert.equal((await fetch(`http://127.0.0.1:${aport}/t/send`)).status, 200);
    await new Promise((r) => setTimeout(r, 3500)); // 이 동안 수집 서버는 없다
    await new Promise((r) => s.listen(cport, '127.0.0.1', r));
    const all = await until(() => { const t = got.flatMap((m) => m.tx || []).filter((t) => t.service === 'GET /t/send'); return t.length >= 3 ? t : null; }, 10000);
    assert.ok(all, '모아 둔 3건이 와야 한다: ' + got.flatMap((m) => m.tx || []).length + ' ' + out2.slice(-300));
    assert.equal(new Set(all.map((t) => t.id)).size, 3, '겹쳐 보내지 않는다');
    const m = got.find((x) => (x.tx || []).length);
    assert.ok(m.now >= all[0].end + 2000, '보낸 시각(now)이 함께 와야 한다');
    assert.ok(m.inst, '어느 프로세스인지(inst)가 함께 와야 한다');
  } finally {
    app.kill(); await new Promise((r) => app.once('exit', r));
    s.closeAllConnections(); if (s.listening) await new Promise((r) => s.close(r));
  }
});

test('JBoss 처럼 켜지는 프로그램: 로그 관리자를 가로채지 않고, 훅 패키지를 모듈 로더에 알리고, 그 뒤에 데이터를 보낸다', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  const c = spawnSync('javac', ['-encoding', 'UTF-8', '-d', out, path.join(SRC, 'JbossLike.java')], { encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  let text = '';
  const p = spawn('java', ['-javaagent:' + path.join(ROOT, 'agent', 'java', 'watching-agent.jar'), '-Dwatching.url=' + fake.url, '-Dwatching.app=jboss-like', '-Djboss.modules.system.pkgs=org.jboss.byteman', '-cp', out, 'JbossLike']);
  p.stdout.on('data', (d) => (text += d)); p.stderr.on('data', (d) => (text += d));
  try {
    assert.ok(await until(() => text.includes('READY'), 20000), text);
    assert.match(text, /MANAGER JbossLike\$Mine/, text);
    assert.match(text, /PKGS org\.jboss\.byteman,watching\.rt/, text);
    assert.ok(await until(() => fake.got.some((m) => m.agent === 'jboss-like'), 15000), '로그 관리자가 자리 잡은 뒤에는 데이터를 보낸다: ' + text);
  } finally {
    p.kill();
    await new Promise((r) => p.once('exit', r));
  }
});
