// 화면을 빨리 열기 위한 것: 화면 파일 압축 · 304, 조회와 실시간 연결의 압축, 대상이 많을 때 첫 데이터 줄이기
const { test, after, before } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { start, sample, tx, until, sleep } = require('../helper');
const live = require('../../collector/core/live');

let c;
before(async () => { c = await start(); });
after(async () => { await c.stop(); });
const raw = (p, headers = {}, method = 'GET') => new Promise((ok, no) => http.request(c.base + p, { method, headers }, (r) => { const b = []; r.on('data', (d) => b.push(d)); r.on('end', () => ok({ status: r.statusCode, h: r.headers, body: Buffer.concat(b) })); }).on('error', no).end());

test('화면 파일: 압축해서 보내고, 바뀌지 않았으면 304 로 답한다', async () => {
  const cookie = c.admin.cookie, plain = await raw('/app.js', { cookie }), gz = await raw('/app.js', { cookie, 'accept-encoding': 'gzip, br' });
  assert.equal(plain.h['content-encoding'], undefined); assert.equal(gz.h['content-encoding'], 'gzip');
  assert.ok(gz.body.length < plain.body.length / 2.5, `${gz.body.length} / ${plain.body.length}`);
  assert.ok(zlib.gunzipSync(gz.body).equals(plain.body));
  assert.equal(gz.h['cache-control'], 'no-cache'); assert.equal(gz.h.vary, 'accept-encoding'); assert.equal(gz.h['x-content-type-options'], 'nosniff');
  const same = await raw('/app.js', { cookie, 'accept-encoding': 'gzip', 'if-none-match': gz.h.etag });
  assert.equal(same.status, 304); assert.equal(same.body.length, 0);
  assert.equal((await raw('/app.js', { cookie, 'if-none-match': 'W/"other"' })).status, 200);
  const page = await raw('/', { cookie, 'accept-encoding': 'gzip' });
  assert.match(page.h['content-security-policy'], /default-src 'self'/);
  assert.equal((await raw('/', { cookie, 'if-none-match': page.h.etag })).status, 304);
  assert.equal((await raw('/nope.js', { cookie })).status, 404);
  assert.equal((await raw('/../package.json', { cookie })).status, 404);
  assert.notEqual((await raw('/app.js', { 'if-none-match': gz.h.etag })).status, 304, '로그인하지 않은 사람에게는 304 도 주지 않는다');
});

test('조회 결과: 큰 것은 압축해서, 작은 것은 그대로', async () => {
  for (let i = 0; i < 6; i++) await c.ingest({ type: 'app', agent: 'big', active: [], tx: Array.from({ length: 30 }, (_, k) => tx({ id: (i * 100 + k).toString(16).padStart(12, '0') })) });
  await sleep(1200); // 저장은 1초마다 한다
  const q = await raw('/api/app/big/tx?min=0', { cookie: c.admin.cookie, 'accept-encoding': 'gzip' });
  assert.equal(q.h['content-encoding'], 'gzip'); assert.equal(JSON.parse(zlib.gunzipSync(q.body)).total, 180);
  assert.equal((await raw('/api/projects', { cookie: c.admin.cookie, 'accept-encoding': 'gzip' })).h['content-encoding'], undefined);
});

test('실시간 연결: 압축해도 값이 바로바로 온다', async () => {
  const got = []; let first = 0;
  const rq = http.get(c.base + '/stream', { headers: { cookie: c.admin.cookie, 'accept-encoding': 'gzip' } }, (r) => {
    assert.equal(r.headers['content-encoding'], 'gzip');
    const un = zlib.createGunzip(); r.pipe(un); un.setEncoding('utf8'); let buf = '';
    un.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n\n')) >= 0) { got.push([/^event: (\w+)/.exec(buf)[1], Date.now(), buf.slice(0, i)]); buf = buf.slice(i + 2); } });
    un.on('error', () => {}); r.on('error', () => {});
  });
  rq.on('error', () => {});
  await until(() => got.length, 3000); assert.equal(got[0][0], 'init');
  for (let i = 0; i < 3; i++) { first = Date.now(); await c.ingest(sample('gz-' + i)); const g = await until(() => got.find((x) => x[0] === 'server' && x[2].includes(`gz-${i}`)), 2000, 10); assert.ok(g, i + '번째가 오지 않았다'); assert.ok(g[1] - first < 300, `${g[1] - first}ms`); }
  rq.destroy();
  // 연결이 끊긴 뒤에도 수집은 계속된다
  await sleep(100); assert.equal(await c.ingest(sample('gz-9')), 204);
});

test('로그아웃하면 압축한 연결도 끊긴다', async () => {
  const u = await c.user('viewer');
  let closed = false;
  const rq = http.get(c.base + '/stream', { headers: { cookie: u.cookie, 'accept-encoding': 'gzip' } }, (r) => { r.resume(); r.on('end', () => (closed = true)); r.on('close', () => (closed = true)); });
  rq.on('error', () => { closed = true; });
  await sleep(300); await c.del('/api/users/' + u.name);
  assert.ok(await until(() => closed, 8000));
});

test('대상이 많을 때: 보는 대상만 모두, 나머지는 최근 1분과 드문드문', () => {
  const now = Date.now(), S = (n) => ({ samples: Array.from({ length: n }, (_, i) => ({ t: now - (n - 1 - i) * 1000 })) });
  const servers = new Map(Array.from({ length: 40 }, (_, i) => ['s' + i, S(600)])), T = (n) => ({ tx: Array.from({ length: n }, (_, i) => ({ id: i, end: now - (n - 1 - i) * (600000 / n), error: i % 500 ? undefined : 'x' })) });
  const apps = new Map([['a', T(20000)], ['b', T(200000)]]);
  const p = live.pick(servers, apps, 'server:s3', now);
  assert.equal(p.samplesOf('s3', servers.get('s3')).length, 600);
  const few = p.samplesOf('s4', servers.get('s4'));
  assert.ok(few.length < 160 && few.length > 100, String(few.length)); assert.equal(few.at(-1).t, now); assert.equal(few.filter((s) => now - s.t <= 60000).length, 61);
  for (let i = 1; i < few.length; i++) assert.ok(few[i].t > few[i - 1].t && few[i].t - few[i - 1].t <= 11000);
  const a = p.txOf('a', apps.get('a')); assert.ok(a.length < 2300); assert.equal(a.filter((x) => x.error).length, 40, '실패는 모두');
  const b = live.pick(servers, apps, 'app:b', now).txOf('b', apps.get('b'));
  assert.ok(b.length <= 61000, String(b.length)); assert.equal(b.filter((x) => x.error).length, 400);
  assert.equal(live.pick(new Map([['x', S(600)]]), new Map([['y', T(9000)]]), '', now).txOf('y', T(9000)).length, 9000, '적으면 모두');
  assert.deepEqual(live.fewSamples([{ t: now - 9e6 }], now), [{ t: now - 9e6 }], '오래전에 끊긴 서버의 마지막 값은 남긴다');
  assert.deepEqual(live.fewSamples([], now), []);
});

test('대상을 열 때 마저 받는 조회는 볼 수 있는 대상만 준다', async () => {
  await c.ingest(sample('live-a')); await c.ingest(sample('live-b'));
  const v = await c.user('viewer', ['server:live-a']);
  assert.equal((await c.get('/api/server/live-a/live', v)).json.samples.length, 1);
  assert.equal((await c.get('/api/server/live-b/live', v)).status, 403);
  assert.equal((await c.get('/api/server/nope/live')).status, 404);
  assert.equal((await c.get('/api/app/big/live')).json.tx.length, 180);
  assert.deepEqual(Object.keys((await c.snapshot(v)).servers), ['live-a']);
});
