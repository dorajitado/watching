// 미들웨어 알림 판단: 시계를 흉내 내어, 몇 분에서 몇 시간이 걸리는 상황을 빠르게 확인한다.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { fake } = require('../mw-fake');

const real = Date.now;
let now = real();
const db = new DatabaseSync(':memory:');
const log = [], state = new Map(), firing = new Map();
const S = {
  storage: { db, getSetting: () => null, setSetting() {} }, targets: new Map(), touch() {}, broadcast() {}, ops: { usage() {} }, logs: { startLinks() {}, setLinks() {} }, DATA_DIR: path.join(os.tmpdir(), 'watching-none'),
  alertState: state, firing,
  setAlert(key, on, level, title, detail, target) { if (on === (state.get(key) || false)) return; state.set(key, on); if (on) firing.set(key, {}); else firing.delete(key); log.push({ name: target.name, on, level, title, detail }); },
};
let M;
const fakes = [];
test.before(() => {
  Date.now = () => now;
  const si = global.setInterval; global.setInterval = () => ({ unref() {} }); // 주기 작업은 직접 부른다
  require('../../collector/monitor/mwmon')(S);
  global.setInterval = si;
  M = S.mwmon;
});
test.after(async () => { Date.now = real; for (const f of fakes) await f.close(); });
async function add(name, tpl, o, extra) { const f = await fake(tpl, o); fakes.push(f); assert.equal(M.put({ name, tpl, url: f.url, ...extra }).name, name); return f; }
// n 번 읽는다 (한 번에 10초씩 지난다)
async function run(name, n) { const from = log.length; for (let i = 0; i < n; i++) { now += 10000; await M.poll(S.mws.find((e) => e.name === name)); } return log.slice(from).filter((x) => x.name === name); }

test('조건이 정해 둔 시간만큼 이어져야 울린다. 중간에 풀리면 처음부터 다시 센다', async () => {
  const f = await add('mq', 'rabbitmq', { queues: [['/', 'a', 5000, 0, 1]] });
  assert.deepEqual(await run('mq', 5), []);
  f.o.queues = [['/', 'a', 10, 0, 1]];
  await run('mq', 1);
  f.o.queues = [['/', 'a', 5000, 0, 1]];
  assert.deepEqual(await run('mq', 6), []);
  const r = await run('mq', 1);
  assert.equal(r[0].title, '큐가 밀림');
  assert.equal(r[0].detail, '쌓인 메시지 5,000개 (기준 1,000개 초과)');
});

test('줄별 조건은 줄마다 따로 센다: 번갈아 잠깐씩 비는 큐로는 울리지 않는다', async () => {
  const f = await add('mq2', 'rabbitmq', {});
  for (let i = 0; i < 10; i++) { f.o.queues = [['/', 'a', 5, 0, i % 2], ['/', 'b', 5, 0, (i + 1) % 2]]; assert.deepEqual(await run('mq2', 1), []); }
  f.o.queues = [['/', 'a', 5, 0, 0], ['/', 'b', 5, 0, 1]];
  const r = await run('mq2', 7);
  assert.deepEqual(r.map((x) => [x.title, x.detail.split(' · ')[0]]), [['컨슈머 없음', 'a']]);
});

test('브로커가 줄면 바로 알리고, 돌아오면 해소된다', async () => {
  const f = await add('kf', 'kafka', { brokers: 3 });
  await run('kf', 3);
  f.o.brokers = 2;
  const r = await run('kf', 1);
  assert.equal(r[0].title, '브로커가 줄어듦');
  assert.match(r[0].detail, /지금 2대 \(최근 1시간 안에는 3대\)/);
  f.o.brokers = 3;
  assert.equal((await run('kf', 1))[0].on, false);
});

test('컨테이너가 사라지면 알리고, 10분이 지나면 목록에서 뺀다. 잠깐 떴다 없어진 것은 세지 않는다', async () => {
  const web = ['web', 1, 2e8, 0], db1 = ['db', 1, 2e8, 0];
  const f = await add('host', 'docker', { containers: [web, db1] });
  assert.deepEqual(await run('host', 31), []);
  f.o.containers = [web, db1, ['job', 1, 1e8, 0]]; // 배치 컨테이너
  await run('host', 3);
  f.o.containers = [web];
  const r = await run('host', 4);
  assert.deepEqual(r.map((x) => [x.title, x.detail]), [['컨테이너가 사라짐', 'db']]);
  const end = await run('host', 62);
  assert.equal(end.length, 1);
  assert.equal(end[0].on, false);
  assert.match(end[0].detail, /10분이 지나/);
});

test('컨테이너가 다시 시작하면 알리고, 5분 뒤 저절로 풀린다. 메모리는 한도가 있는 것만 본다', async () => {
  const f = await add('host2', 'docker', { containers: [['web', 100, 2e8, 0], ['api', 200, 2e8, 1e9]] });
  await run('host2', 2);
  f.o.containers = [['web', 100, 2e8, 0], ['api', 1, 9.9e8, 1e9]];
  const r = await run('host2', 1);
  assert.deepEqual(r.map((x) => [x.title, x.detail.split(' · ')[0]]), [['컨테이너가 다시 시작됨', 'api']]);
  const more = await run('host2', 31);
  assert.deepEqual(more.map((x) => [x.title, x.on]), [['메모리가 거의 참', true], ['컨테이너가 다시 시작됨', false]]);
});

test('Elasticsearch: 주의가 위험으로 바뀌면 위험을 알리고 주의는 푼다', async () => {
  const f = await add('es', 'elasticsearch', { color: 'yellow', unassigned: 2 });
  assert.deepEqual((await run('es', 7)).map((x) => x.title), ['클러스터 주의 (yellow)']);
  f.o.color = 'red';
  assert.deepEqual((await run('es', 1)).map((x) => [x.title, x.on]), [['클러스터 위험 (red)', true], ['클러스터 주의 (yellow)', false]]);
});

test('읽지 못하는 동안에는 다른 알림을 판단하지 않고, 접속이 안 되는 도우미도 "응답 없음"이다', async () => {
  const f = await add('rd', 'redis', { used: 1e9 });
  await run('rd', 7);
  f.o.up = 0;
  const r = await run('rd', 3);
  assert.deepEqual(r.map((x) => x.title), ['응답 없음']);
  assert.match(r[0].detail, /도우미는 켜져 있지만 Redis 에 접속하지 못하고/);
  f.o.up = 1; f.o.used = 1e8;
  assert.deepEqual((await run('rd', 1)).map((x) => [x.title, x.on]).sort(), [['메모리가 거의 참', false], ['응답 없음', false]]);
});

test('주소를 바꾸면 지난 값과 견주지 않는다', async () => {
  const a = await add('ngx', 'nginx', { requests: 1e9 }), b = await fake('nginx', { requests: 5 });
  fakes.push(b);
  await run('ngx', 2);
  M.put({ edit: true, name: 'ngx', url: b.url });
  await run('ngx', 1);
  assert.equal(M.view('ngx', now - 60000, now).last.values.req, null);
  assert.ok(a.hits > 0);
});

test('일주일치 기록도 빠르게 읽는다', () => {
  const ins = db.prepare('INSERT INTO mw_samples VALUES (?, ?, 1, ?)');
  db.exec('BEGIN');
  for (let i = 0; i < 60480; i++) ins.run('ngx', now - i * 10000, JSON.stringify({ active: i % 300, req: 5, waiting: 1, dropped: i % 1000 ? 0 : 9 }));
  db.exec('COMMIT');
  const t0 = real(), v = M.view('ngx', now - 7 * 86400000, now), ms = real() - t0;
  assert.ok(v.points.length <= 365);
  assert.ok(v.points.some((p) => p.v.dropped === 9)); // 잠깐 있었던 일이 평균에 묻히지 않는다
  assert.ok(ms < 1500, `${ms}ms`);
});
