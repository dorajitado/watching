// Node 에이전트가 고객 애플리케이션의 동작을 바꾸지 않는지: 에이전트가 없을 때와 붙였을 때의 결과를 견준다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ROOT, start, sleep, until, fakeCollector, freePort } = require('../helper');

const AUTO = path.join(ROOT, 'agent', 'node', 'auto.js');
const APP = path.join(__dirname, '..', 'fixtures', 'node-edge', 'app.js');
async function boot(agent, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [...(agent ? ['--require', AUTO] : []), APP], { env: { ...process.env, NODE_NO_WARNINGS: '1', PORT: port, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const a = { out: '', err: '', port, stop: () => new Promise((r) => { child.once('exit', r); child.kill(); }) };
  child.stdout.on('data', (d) => (a.out += d));
  child.stderr.on('data', (d) => (a.err += d));
  a.get = (p, headers = {}) => new Promise((ok, no) => http.get({ host: '127.0.0.1', port, path: p, headers }, (r) => { let b = ''; r.on('data', (d) => (b += d)).on('end', () => ok({ status: r.statusCode, msg: r.statusMessage, h: r.headers, raw: r.rawHeaders, body: b })); }).on('error', no));
  assert.ok(await until(() => a.out.includes('report'), 10000), a.out + a.err);
  return a;
}
let plain, app, fake;
before(async () => { fake = await fakeCollector(); plain = await boot(false); app = await boot(true, { WATCHING_APP: 'edge', WATCHING_URL: fake.url }); });
after(async () => { await plain.stop(); await app.stop(); await fake.close(); });
const page = { 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'same-origin' }; // 화면의 스크립트(fetch · XHR)가 부른 요청
const txs = () => fake.got.flatMap((m) => m.tx || []);

test('fetch(주소, Request 객체 · 클래스로 만든 설정): 메서드 · 본문 · 헤더가 그대로 나간다', async () => {
  for (const p of ['/req-init', '/class-init']) {
    const [a, b] = [JSON.parse((await plain.get(p)).body), JSON.parse((await app.get(p)).body)];
    assert.match(b.trace, /^00-/, '추적 번호는 실린다');
    assert.deepEqual({ ...b, trace: undefined }, { ...a, trace: undefined });
    assert.notEqual(b.method, 'GET');
  }
});

test('응답: 화면의 스크립트가 부른 요청에만 Server-Timing 이 붙고, 나머지는 한 글자도 달라지지 않는다', async () => {
  const same = (r) => ({ status: r.status, msg: r.msg, body: r.body, raw: r.raw.filter((v, i, l) => !/^date$/i.test(l[i - (i % 2)])) });
  for (const p of ['/raw', '/obj', '/own', '/own2', '/']) {
    const a = same(await plain.get(p)), b = await app.get(p), c = await app.get(p, page);
    assert.deepEqual(same(b), a, `${p}: 브라우저 화면이 부른 것이 아니면 그대로`);
    assert.match(c.h['server-timing'], /watching;desc="[0-9a-f]{12}"/, p);
    assert.equal(c.status, a.status); assert.equal(c.msg, a.msg);
    assert.deepEqual(c.h['set-cookie'], (await plain.get(p)).h['set-cookie'], `${p}: 쿠키가 여러 개여도 그대로`);
  }
  assert.match((await app.get('/own', page)).h['server-timing'], /^db;dur=5, watching;/, '애플리케이션이 적은 값은 남는다');
  assert.match((await app.get('/own2', page)).h['server-timing'], /^db;dur=6, watching;/);
  assert.match((await app.get('/', { referer: 'http://shop.local/cart', accept: '*/*' })).h['server-timing'] || '', /watching;/, 'http 사이트(브라우저가 sec-fetch-* 를 보내지 않는다)');
  assert.equal((await app.get('/', { 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' })).h['server-timing'], undefined, '페이지를 여는 요청에는 붙이지 않는다');
});

test('한 요청이 외부를 1,300번 불러도 기록이 사라지지 않는다 (앞의 500개와 나머지 개수)', async () => {
  await app.get('/many');
  const x = await until(() => txs().find((t) => t.service === 'GET /many'), 8000);
  assert.ok(x);
  assert.equal(x.steps.length, 500);
  assert.equal(x.steps.filter((s) => s.t === 'api').length + x.moreSteps, 1300);
});

test('요청이 켜 둔 되풀이 작업은 그 요청에 쌓이지 않고, 가짜 추적 번호도 싣지 않는다', async () => {
  await app.get('/start');
  await sleep(1500);
  const n = JSON.parse((await app.get('/polled')).body).poll;
  assert.ok(n > 50, `되풀이 작업은 계속 돈다 (${n}번)`);
  const x = await until(() => txs().find((t) => t.service === 'GET /start'), 5000);
  assert.ok(x.steps.filter((s) => s.t === 'api').length <= 1, `끝난 요청에 ${x.steps.length}개가 붙었다`);
});

test('표준 출력은 애플리케이션의 것이다: 에이전트의 안내는 표준 에러로만 나온다', () => {
  assert.equal(app.out, plain.out);
  assert.match(app.err, /\[watching\] 자동 부착 에이전트 시작/);
  assert.match(app.err, /\[watching\] 수집 서버에 연결됨/);
});

test('일꾼 스레드(worker_threads)가 있어도 한 대로 보이고, 로그가 두 번 가지 않는다', async () => {
  await app.get('/worker');
  await sleep(2500);
  assert.equal(new Set(fake.got.map((m) => m.inst).filter(Boolean)).size, 1);
  const n = fake.got.flatMap((m) => m.logs || []).filter((l) => l.msg.includes('일꾼이 찍은 줄')).length;
  assert.equal(n, 1);
});

test('브라우저가 알려 온 요청 번호로 서버 쪽 요청과 이어지고, 저장해 둔 답을 다시 쓴 것은 잇지 않는다', async () => {
  const c = await start(), a = await boot(true, { WATCHING_APP: 'shop', WATCHING_URL: c.base });
  try {
    const idOf = async () => /desc="([0-9a-f]+)"/.exec((await a.get('/', page)).h['server-timing'])[1];
    const early = await idOf(), late = await idOf();
    const key = JSON.parse(require('node:fs').readFileSync(path.join(c.dir, 'project.json'), 'utf8')).browserKey;
    const tell = (list) => c.req('POST', `/rum?app=web&key=${key}`, { body: { sid: 's1', events: list.map((trace) => ({ type: 'ajax', name: 'GET /', status: 200, ms: 12, ok: true, trace, page: '/' })) }, headers: { 'content-type': 'text/plain' } });
    await tell([early]); // 서버의 기록보다 먼저 온 소식
    await sleep(2500);
    await tell([late, late]);
    await sleep(1500);
    for (const id of [early, late]) {
      const l = await c.get('/api/rum/trace/' + id);
      assert.equal(l.status, 200); assert.equal(l.json.id, id); assert.equal(l.json.app, 'shop');
      assert.ok(Array.isArray((await c.get('/api/tx/' + id)).json.steps));
    }
    const rows = (await c.get(`/api/web/web/list?type=ajax&item=${encodeURIComponent('GET /')}`)).json;
    assert.deepEqual((rows.rows || rows).map((r) => r.trace).filter(Boolean).sort(), [early, late].sort());
  } finally { await a.stop(); await c.stop(); }
});
