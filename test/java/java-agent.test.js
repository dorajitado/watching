// Java 에이전트: 밖으로 나가는 호출을 방식별로 기록하는지 실제 JVM 에 붙여 확인한다. JDK(javac · java)가 없으면 건너뛴다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, until, fakeCollector, freePort } = require('../helper');

const hasJdk = spawnSync('javac', ['-version']).status === 0 && spawnSync('java', ['-version']).status === 0;
const SRC = path.join(__dirname, '..', 'fixtures', 'java');
let fake, child, port, out, log = '';

before(async () => {
  if (!hasJdk) return;
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-java-'));
  const files = ['HttpDemo.java', 'okhttp3/Call.java', 'okhttp3/Request.java', 'okhttp3/HttpUrl.java', 'okhttp3/Response.java', 'okhttp3/internal/connection/RealCall.java'].map((f) => path.join(SRC, f));
  const c = spawnSync('javac', ['-encoding', 'UTF-8', '-d', out, ...files], { encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  fake = await fakeCollector();
  port = await freePort();
  child = spawn('java', ['-javaagent:' + path.join(ROOT, 'agent', 'java', 'watching-agent.jar'), '-Dwatching.url=' + fake.url, '-Dwatching.app=java-http', '-Dwatching.diag=0', '-cp', out, 'HttpDemo', String(port), '--db.password=hidden-pw-1'], { stdio: ['ignore', 'pipe', 'pipe'] });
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

test('브라우저 화면의 스크립트가 부른 요청에는 응답에 요청 번호(Server-Timing)를 적고, 다른 요청에는 적지 않는다', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  const hit = (headers) => new Promise((ok, no) => require('node:http').get({ host: '127.0.0.1', port, path: '/t/send', headers }, (r) => { r.resume(); r.on('end', () => ok(r.headers['server-timing'])); }).on('error', no));
  const v = await hit({ 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'same-origin' });
  const id = (/^watching;desc="([0-9a-f]{12})"$/.exec(v) || [])[1];
  assert.ok(id, String(v));
  assert.ok(await until(() => fake.got.flatMap((m) => m.tx || []).find((t) => t.id === id), 8000), '적어 준 번호의 요청 기록이 온다');
  assert.equal(await hit({}), undefined);
  assert.equal(await hit({ 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' }), undefined);
});

test('실행 명령에 적은 비밀번호는 보내지 않는다 (실행한 클래스 이름만)', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  const m = await until(() => fake.got.find((g) => g.rtInfo), 15000);
  assert.equal(m.rtInfo.entry, 'HttpDemo');
  assert.ok(!JSON.stringify(fake.got).includes('hidden-pw-1'));
});

// 부른 쪽의 n번째 외부 호출을 받은 쪽의 기록이, 같은 추적 번호와 그 구간 번호를 달고 왔는가
const calleeOf = (tx, step) => until(() => fake.got.flatMap((m) => m.tx || []).find((t) => t.trace === tx.trace && t.parent === tx.id + tx.steps.indexOf(step).toString(16).padStart(4, '0')), 8000);

test('부른 서비스에 추적 번호를 넘겨 한 흐름으로 이어진다: JDK HttpClient (보내는 내용은 그대로)', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  for (const [p, want] of [['jdk-post', 'POST|본문|a1|'], ['jdk-delete', 'DELETE||null|']]) {
    const { body, tx } = await traced('/t/' + p);
    assert.ok(body.startsWith(want), body);
    const api = tx.steps.filter((x) => x.t === 'api');
    assert.equal(api.length, 1, JSON.stringify(tx.steps));
    assert.match(tx.trace, /^[0-9a-f]{32}$/);
    assert.ok(body.includes('[00-' + tx.trace + '-' + tx.id), body);
    assert.ok(await calleeOf(tx, api[0]), p + ': 받은 쪽 기록이 이어지지 않는다');
  }
  const own = await traced('/t/jdk-own');
  assert.ok(own.body.endsWith('|[own-value]'), '애플리케이션이 직접 넣은 값은 그대로 둔다: ' + own.body);
});

test('HttpURLConnection: 본문을 보내는 호출도 한 번만, 응답까지의 시간과 상태로 기록하고 추적 번호를 넘긴다', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  const one = async (how) => { const r = await traced('/t/url-' + how); const api = r.tx.steps.filter((x) => x.t === 'api'); assert.equal(api.length, 1, how + JSON.stringify(r.tx.steps)); return { ...r, api: api[0] }; };
  const get = await one('get');
  assert.equal(get.body, 'ok'); assert.equal(get.api.name, 'GET /slow/:id'); assert.equal(get.api.status, 200); assert.ok(get.api.el >= 250);
  assert.ok(await calleeOf(get.tx, get.api));
  const post = await one('post');
  assert.ok(post.body.startsWith('POST|보냄|a2|[00-' + post.tx.trace), post.body); assert.equal(post.api.name, 'POST /echo'); assert.equal(post.api.status, 200);
  assert.ok(await calleeOf(post.tx, post.api));
  const conn = await one('connect');
  assert.ok(conn.body.startsWith('GET||null|[00-' + conn.tx.trace), conn.body); assert.equal(conn.api.status, 200);
  // 4xx · 5xx 는 예외로 오지만 받은 응답이다. 예외의 글에 든 주소(? 뒤 포함)를 남기지 않는다
  const no = await one('404'); assert.match(no.body, / 404$/); assert.equal(no.api.status, 404); assert.equal(no.api.err, null);
  const bad = await one('503'); assert.match(bad.body, / 503$/); assert.equal(bad.api.status, 503); assert.equal(bad.api.err, 'HTTP 503');
  assert.ok(!JSON.stringify(fake.got).includes('secret-q'));
  assert.ok(get.tx.apiTime < 2000 && post.tx.apiTime <= post.tx.elapsed + 5, JSON.stringify([post.tx.apiTime, post.tx.elapsed]));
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
