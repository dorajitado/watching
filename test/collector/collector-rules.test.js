// 직접 만든 알림 조건 (하나씩 더하고 지우기 · DB · URL · 브라우저 · 네트워크 지표)과, 여럿이 함께 고치는 설정을 덮어쓰지 않는지 확인한다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { start, sleep, until, sample } = require('../helper');

let c, web, slow = 0;
before(async () => {
  c = await start();
  await c.ingest(sample('sv-a'));
  web = http.createServer((q, r) => setTimeout(() => r.end('ok'), slow)).listen(0, '127.0.0.1');
  await new Promise((r) => web.once('listening', r));
});
after(async () => { web.close(); await c.stop(); });
const rules = async () => (await c.get('/api/custom-rules')).json.rules;
const firing = async (name) => (await c.get('/api/firing')).json.firing.filter((f) => f.target && f.target.name === name).map((f) => f.title);
const add = (r) => c.post('/api/custom-rules', { add: { op: '>=', for: 0, level: 'warning', ...r } });

test('조건을 더하거나 지워도 다른 조건은 그대로 남는다', async () => {
  for (const [i, m] of ['cpu', 'mem', 'disk'].entries()) assert.equal((await add({ name: 'r' + i, kind: 'server', metric: m, value: 99 })).status, 200);
  assert.deepEqual((await rules()).map((r) => r.name), ['r0', 'r1', 'r2']);
  const id = (await rules())[1].id;
  assert.equal((await c.post('/api/custom-rules', { del: id })).status, 200);
  assert.deepEqual((await rules()).map((r) => r.name), ['r0', 'r2']);
  assert.equal((await c.post('/api/custom-rules', { del: id })).status, 400, '이미 지운 조건');
  assert.equal((await rules()).length, 2);
});
test('잘못된 조건은 이유와 함께 거절하고, 가진 조건을 지우지 않는다', async () => {
  for (const bad of [{ kind: 'server', metric: 'nope', value: 1 }, { kind: 'server', metric: 'cpu', value: 'x' }, { kind: 'server', metric: 'cpu', value: '' }, { kind: 'constructor', metric: 'name', value: 1 }, null, 'x']) {
    const r = await c.post('/api/custom-rules', { add: bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.ok(r.json.error);
  }
  assert.equal((await c.post('/api/custom-rules', {})).status, 400);
  assert.equal((await rules()).length, 2);
});
test('화면이 쓸 지표 표를 함께 준다', async () => {
  const m = (await c.get('/api/custom-rules')).json.metrics;
  assert.deepEqual(Object.keys(m), ['server', 'app', 'db', 'url', 'web', 'net']);
  for (const list of Object.values(m)) for (const x of list) assert.equal(x.length, 3);
});
test('DB: 락을 기다리는 세션 조건이 울리고, 접속이 끊긴 동안에는 거짓으로 풀리지 않는다', async () => {
  await add({ name: '락 대기', kind: 'db', target: 'orders', metric: 'waiting', value: 1 });
  await add({ name: '접속 많음', kind: 'db', metric: 'connPct', value: 50 });
  const lock = { id: 2, user: 'u', db: 'd', state: 'lock', runMs: 4000, sql: 'update t', blockers: [1] };
  const send = (o) => c.ingest({ type: 'db', agent: 'orders', engine: 'postgres', m: { conn: 60, maxConn: 100, tps: 1 }, sessions: [lock], ...o });
  await send({});
  assert.ok(await until(async () => (await firing('orders')).includes('락 대기') && (await firing('orders')).includes('접속 많음'), 5000), JSON.stringify(await firing('orders')));
  await send({ down: 'connection refused', sessions: [] });
  await sleep(300);
  assert.ok((await firing('orders')).includes('락 대기'), '끊긴 동안에는 알 수 없으므로 그대로');
});
test('URL: 응답시간 조건이 울렸다가 빨라지면 풀린다', async () => {
  await add({ name: '느린 주소', kind: 'url', target: 'site', metric: 'ms', value: 250 });
  slow = 400;
  assert.ok((await c.post('/api/urls', { name: 'site', url: `http://127.0.0.1:${web.address().port}/`, interval: 5 })).status < 300);
  assert.ok(await until(async () => (await firing('site')).includes('느린 주소'), 15000, 300), JSON.stringify(await firing('site')));
  slow = 0;
  assert.ok(await until(async () => !(await firing('site')).includes('느린 주소'), 60000, 1000), '풀림');
});
test('브라우저 · 네트워크 장비 조건', async () => {
  await add({ name: '화면 에러', kind: 'web', target: 'shop', metric: 'err', value: 2 });
  await add({ name: '장비 뜨거움', kind: 'net', target: 'sw', metric: 'temp', value: 60 });
  const now = Date.now();
  const r = await c.req('POST', `/rum?app=shop&key=${c.browserKey}`, { headers: { origin: c.base }, body: { sid: 's-aaaaaaaa', vid: 'v1', events: [1, 2, 3].map((i) => ({ type: 'error', t: now, name: 'E' + i, d: {} })) } });
  assert.ok(r.status < 300, r.text);
  await c.ingest({ type: 'snmp', agent: 'sw', host: '10.0.0.2', ifs: [{ i: 1, name: 'eth0', up: true }], health: { cpu: 10, memPct: 20, temp: 71 } });
  assert.ok(await until(async () => (await firing('sw')).includes('장비 뜨거움'), 5000), JSON.stringify(await firing('sw')));
  assert.ok(await until(async () => (await firing('shop')).includes('화면 에러'), 15000), JSON.stringify(await firing('shop')));
});
test('알림 설정: 내가 연 뒤 다른 사람이 고쳤으면 덮어쓰지 않는다', async () => {
  const a = (await c.get('/api/settings')).json;
  const r1 = await c.post('/api/settings', { ver: a.ver, rules: { ...a.rules, silent: { on: true, value: 40 } } });
  assert.equal(r1.status, 200);
  const r2 = await c.post('/api/settings', { ver: a.ver, rules: { ...a.rules, silent: { on: true, value: 99 } } });
  assert.equal(r2.status, 409); assert.equal(r2.json.stale, true);
  const now = (await c.get('/api/settings')).json;
  assert.equal(now.rules.silent.value, 40);
  assert.equal((await c.post('/api/settings', { ver: now.ver, rules: { ...now.rules, silent: { on: true, value: 50 } } })).status, 200, '새로 불러오면 저장된다');
});
test('대시보드: 내가 연 뒤 다른 사람이 고쳤으면 최신 것을 돌려준다', async () => {
  const w = [{ kind: 'server', name: 'sv-a', metric: 'cpu' }];
  const ver = (await c.get('/api/dashboards')).json.ver;
  const r1 = await c.post('/api/dashboards', { ver, boards: [{ id: 'b1', name: '동료 것', widgets: w }] });
  assert.equal(r1.status, 200, r1.text);
  const r2 = await c.post('/api/dashboards', { ver, boards: [{ id: 'b2', name: '내 것', widgets: w }] });
  assert.equal(r2.status, 409);
  assert.deepEqual((await c.get('/api/dashboards')).json.boards.map((b) => b.name), ['동료 것']);
  assert.equal((await c.post('/api/dashboards', { ver: r1.json.ver, boards: [...r1.json.boards, { id: 'b2', name: '내 것', widgets: w }] })).status, 200);
  assert.equal((await c.get('/api/dashboards')).json.boards.length, 2);
});
