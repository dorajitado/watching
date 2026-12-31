// Node.js 에이전트: 실제 Redis · MongoDB · RabbitMQ · Kafka 를 부르는 앱이 어떻게 추적되는지.
// 라이브러리 폴더(WATCHING_TEST_MQ_LIBS)와 제품이 떠 있을 때만 돈다. 없으면 건너뛴다 (fixtures/mq/app.js 의 주소 참고).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const zlib = require('node:zlib');
const { until } = require('../helper.js');
const { keyShape, redisName } = require('../../agent/node/mq.js');

const LIBS = process.env.WATCHING_TEST_MQ_LIBS;
const ADDR = { REDIS: process.env.REDIS || 'localhost:16379', MONGO: process.env.MONGO || 'localhost:17017', RABBIT: process.env.RABBIT || 'localhost:15673', KAFKA: process.env.KAFKA || 'localhost:19092' };
const RUN = String(Date.now()).slice(-7);
let skip = LIBS ? false : 'WATCHING_TEST_MQ_LIBS 가 없음', app, port, sink, raw = '';
const txs = [];
const open = (a) => new Promise((ok) => { const [h, p] = a.split(':'), s = net.connect(p, h, () => { s.destroy(); ok(true); }); s.on('error', () => ok(false)); });

before(async () => {
  if (skip) return;
  for (const [k, a] of Object.entries(ADDR)) if (!(await open(a))) { skip = `${k} (${a}) 가 떠 있지 않음`; return; }
  sink = http.createServer((req, res) => {
    const b = []; req.on('data', (c) => b.push(c)).on('end', () => {
      let s = Buffer.concat(b); if (req.headers['content-encoding'] === 'gzip') s = zlib.gunzipSync(s);
      raw += s;
      try { const m = JSON.parse(s); for (const x of [].concat(m)) for (const t of x.tx || x.finished || x.transactions || []) txs.push(t); } catch { /* 다른 종류 */ }
      res.setHeader('content-type', 'application/json'); res.end('{}');
    });
  });
  await new Promise((ok) => sink.listen(0, '127.0.0.1', ok));
  app = spawn(process.execPath, ['--require', path.join(__dirname, '..', '..', 'agent', 'node', 'auto.js'), path.join(__dirname, '..', 'fixtures', 'mq', 'app.js')], { env: { ...process.env, ...ADDR, RUN, MQ_LIBS: LIBS, WATCHING_URL: `http://127.0.0.1:${sink.address().port}`, WATCHING_APP: 'mq', NODE_NO_WARNINGS: '1', KAFKAJS_NO_PARTITIONER_WARNING: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; app.stdout.on('data', (d) => { log += d; }); app.stderr.on('data', (d) => { log += d; });
  port = await until(() => (/READY (\d+)/.exec(log) || [])[1], 40000);
  assert.ok(port, '앱이 켜지지 않음: ' + log);
});
after(() => { if (app) app.kill(); if (sink) { sink.closeAllConnections(); sink.close(); } });

const call = async (p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return { status: r.status, body: await r.json() }; };
const find = (svc) => until(() => txs.find((x) => x.service === svc), 6000);
const api = (x) => x.steps.filter((s) => s.t === 'api').map((s) => `${s.kind}|${s.name}|${s.target}`);
const it = (name, fn) => test(name, async (t) => { if (skip) return t.skip(skip); await fn(t); });

test('Redis 키 모양: 번호 · 메일 주소 · 세션 값을 가리고 같은 종류끼리 묶는다', () => {
  assert.equal(keyShape('user:1042'), 'user:?');
  assert.equal(keyShape('user:kim.lee@ex.com:cart'), 'user:?:cart');
  assert.equal(keyShape('sess:Xk3jd82jsKdj9a'), 'sess:?');
  assert.equal(keyShape('lock/3f2504e0-4f89-11d3-9a0c-0305e82c3301'), 'lock/?');
  assert.equal(keyShape('product.list.recent'), 'product.list.recent');
  assert.equal(redisName('eval', ['return SECRET', '1', 'lock:7', 'SECRET']), 'Redis EVAL lock:?');
  assert.equal(redisName('EVAL', ['return SECRET', '0', 'SECRET']), 'Redis EVAL');
  assert.equal(redisName('AUTH', ['pw']), '');
  assert.equal(redisName('echo', ['SECRET']), 'Redis ECHO');
});

it('node-redis: 명령마다 한 줄, 묶음은 한 줄, 값은 남지 않는다', async () => {
  assert.deepEqual(await call('/redis'), { status: 200, body: 'SECRET-VALUE' });
  const x = await find('GET /redis');
  assert.deepEqual(api(x), ['redis|Redis SET user:?:?|' + ADDR.REDIS, 'redis|Redis GET user:?:?|' + ADDR.REDIS, `redis|Redis MULTI (2개)|${ADDR.REDIS}`, 'redis|Redis EVAL lock:?|' + ADDR.REDIS]);
  assert.equal(x.apiCount, 4);
  assert.ok(x.steps.every((s) => s.el > 0 && s.el < 2000 && !s.err));
});
it('node-redis: 실패한 명령은 구간의 에러로 남고 앱에도 그대로 던져진다', async () => {
  const r = await call('/redis-err');
  assert.equal(r.status, 500); assert.match(r.body.error, /WRONGTYPE/);
  const s = (await find('GET /redis-err')).steps.at(-1);
  assert.equal(s.name, 'Redis LPUSH str'); assert.match(s.err, /WRONGTYPE/);
});
it('ioredis: 연결 전에 부른 명령도 한 번만, 묶음 · 콜백 방식도 남는다', async () => {
  assert.deepEqual((await call('/ioredis')).body, [2, 'v', 'v']);
  assert.deepEqual(api(await find('GET /ioredis')), ['Redis SET sess:?', 'Redis PIPELINE (2개)', 'Redis GET p?'].map((n) => `redis|${n}|${ADDR.REDIS}`));
});
it('MongoDB: 명령과 모음 이름만 남고 검색 조건은 남지 않는다. 쓰기 실패는 번호만', async () => {
  assert.equal((await call('/mongo')).body, 1);
  const u = `watchtest.users${RUN}`;
  assert.deepEqual(api(await find('GET /mongo')), [`mongodb|MongoDB insert ${u}|${ADDR.MONGO}`, `mongodb|MongoDB find ${u}|${ADDR.MONGO}`]);
  assert.equal((await call('/mongo-dup')).status, 500);
  assert.equal((await find('GET /mongo-dup')).steps.at(-1).err, 'MongoDB 쓰기 실패 (코드 11000 · 중복된 값)');
});
it('RabbitMQ: 보낸 요청과 받아 처리한 일이 추적 번호 하나로 이어진다', async () => {
  const [ok, seen, mine] = (await call('/rabbit')).body;
  assert.equal(ok, true); assert.deepEqual(seen.sort(), ['mine', 'traceparent']); assert.deepEqual(mine, ['mine'], '앱이 만든 머리글을 고치지 않는다');
  const a = await find('GET /rabbit'), b = await find('RabbitMQ 받기 jobs-' + RUN);
  const at = a.steps.findIndex((s) => s.kind === 'rabbitmq');
  assert.equal(a.steps[at].name, 'RabbitMQ 보내기 jobs-' + RUN); assert.equal(a.steps[at].target, ADDR.RABBIT);
  assert.equal(b.trace, a.trace); assert.equal(b.parent, a.id + at.toString(16).padStart(4, '0'));
  assert.equal(b.error, null); assert.deepEqual(api(b), ['redis|Redis GET job:?|' + ADDR.REDIS]);
});
it('RabbitMQ: 처리하다 난 예외는 실패로 남고, 앱의 원래 동작(잡지 않은 예외)도 그대로다', async () => {
  await call('/rabbit?bad=1');
  assert.ok(await until(() => txs.find((x) => x.service.startsWith('RabbitMQ 받기') && x.error === '작업 실패'), 6000));
  assert.deepEqual((await call('/uncaught')).body, ['작업 실패']);
});
it('Kafka: 보낸 요청과 받아 처리한 일이 이어지고 키 · 본문은 남지 않는다', async () => {
  assert.equal((await call('/kafka')).body, 1);
  const a = await find('GET /kafka'), b = await find('Kafka 받기 orders-' + RUN), at = a.steps.findIndex((s) => s.kind === 'kafka');
  assert.equal(a.steps[at].name, 'Kafka 보내기 orders-' + RUN); assert.equal(a.steps[at].target, ADDR.KAFKA);
  assert.equal(b.trace, a.trace); assert.equal(b.parent, a.id + at.toString(16).padStart(4, '0'));
  assert.deepEqual(api(b), ['redis|Redis GET order:?|' + ADDR.REDIS]);
});
it('한꺼번에 들어온 요청의 구간이 서로 섞이지 않는다', async () => {
  await Promise.all([...'0123456789'].map((n) => call('/mix?n=' + n)));
  const l = await until(() => { const v = txs.filter((x) => x.service === 'GET /mix'); return v.length === 10 && v; }, 6000);
  const seen = new Set();
  for (const x of l) { const k = x.steps.filter((s) => s.kind === 'redis').map((s) => s.name.slice(-1)); assert.equal(api(x).length, 3); assert.equal(k.length, 2); assert.equal(k[0], k[1]); seen.add(k[0]); }
  assert.equal(seen.size, 10);
});
it('값 · 본문 · 검색 조건 · 스크립트는 어디에도 보내지 않는다', () => {
  assert.ok(txs.length > 10);
  assert.doesNotMatch(raw, /SECRET|secret@ex|kim@ex|Xk3jd82/);
  assert.ok(!txs.some((x) => x.steps.some((s) => /boot/.test(s.name))), '요청 밖에서 부른 것은 남지 않는다');
});
