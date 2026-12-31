// 미들웨어 모니터링: 수집 서버를 실제로 띄우고, 가짜 상태 페이지를 읽게 해서 추가 → 값 → 알림 → 권한 → 지우기를 확인한다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { start, until, sleep, freePort } = require('../helper');
const { fake } = require('../mw-fake');

let c;
const fakes = [];
const make = async (p, o) => { const f = await fake(p, o); fakes.push(f); return f; };
const FAST = { interval: 5 }; // 가장 짧은 간격
const last = async (name) => (await c.get(`/api/mw/${encodeURIComponent(name)}`)).json.last;
const wait = (name, ok, ms = 15000) => until(async () => { const l = await last(name); return l && ok(l) ? l : null; }, ms, 300);
const alertOf = (name, title, ms = 25000) => c.waitEvent((e) => e.target && e.target.kind === 'mw' && e.target.name === name && e.title === title, ms);

test.before(async () => { c = await start(); });
test.after(async () => { await Promise.all(fakes.map((f) => f.close().catch(() => {}))); await c.stop(); });

test('제품 목록: 12개이고, 준비 방법과 알림 설명이 들어 있다', async () => {
  const r = await c.get('/api/mw-templates');
  assert.equal(r.json.list.length, 12);
  const rb = r.json.list.find((t) => t.id === 'rabbitmq');
  assert.match(rb.prep.code, /rabbitmq_prometheus/);
  assert.deepEqual(rb.alerts.map((a) => a.id), ['down', 'backlog', 'noconsumer', 'memory', 'diskfull']);
  assert.match(rb.alerts[1].about, /1,000개 초과 · 60초/);
});

test('연결 확인: 빼먹은 http:// 와 경로를 채우고, 틀린 주소는 이유를 말한다', async () => {
  const rb = await make('rabbitmq'), ap = await make('apache'), cu = await make('custom'), rd = await make('redis', { up: 0 });
  const t = async (tpl, url) => (await c.post('/api/mw-test', { tpl, url })).json;
  const ok = await t('rabbitmq', `127.0.0.1:${rb.port}`);
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.url, rb.url + '/metrics');
  assert.equal(ok.rows.n, 3);
  assert.equal(ok.preview[0].value, 17);
  assert.equal((await t('apache', ap.url + '/server-status')).ok, true); // ?auto 를 붙여 준다
  const found = await t('custom', cu.url);
  assert.ok(found.found.some((x) => x.metric === 'app_queue_size'));
  assert.match((await t('rabbitmq', `http://127.0.0.1:${await freePort()}/metrics`)).error, /접속을 거부/);
  assert.match((await t('rabbitmq', rb.url + '/none')).error, /404/);
  assert.match((await t('rabbitmq', cu.url)).error, /RabbitMQ 의 값이 없습니다/);
  assert.match((await t('redis', rd.url)).error, /Redis 에 접속하지 못하고/);
  assert.match((await t('nginx', 'http://me:pw@127.0.0.1/x')).error, /비밀번호를 넣을 수 없습니다/);
  assert.match((await t('nginx', 'file:///etc/passwd')).error, /http/);
  cu.body = '<!doctype html><title>login</title>';
  assert.match((await t('custom', cu.url)).error, /웹 페이지가 왔습니다/);
  cu.status = 403;
  assert.match((await t('custom', cu.url)).error, /막혀 있습니다/);
});

test('도우미가 답을 못 하고 있으면, 도우미보다 제품 주소를 먼저 보라고 안내한다', async () => {
  const hang = require('node:http').createServer(() => {}); // 붙기만 하고 답하지 않는다 (실제 redis_exporter 가 틀린 주소를 찾는 동안의 모습)
  await new Promise((r) => hang.listen(0, '127.0.0.1', r));
  const t = async (tpl) => (await c.post('/api/mw-test', { tpl, url: `127.0.0.1:${hang.address().port}` })).json.error;
  const [redis, nginx] = await Promise.all([t('redis'), t('nginx')]);
  hang.closeAllConnections(); hang.close();
  assert.match(redis, /도우미가 Redis 에 접속하지 못해/);
  assert.match(nginx, /안에 답하지 않았습니다 \(방화벽이나 주소를/);
});

test('추가하면 바로 읽고, 표와 그래프가 나온다. 컨슈머가 없어지면 알리고 돌아오면 해소된다', async () => {
  const f = await make('rabbitmq');
  assert.equal((await c.post('/api/mw', { name: 'mq', tpl: 'rabbitmq', url: f.url, ...FAST, alerts: { noconsumer: { for: 0 } } })).status, 200);
  const l = await wait('mq', (x) => x.ok);
  assert.equal(l.values.ready, 17);
  assert.equal(l.rows.length, 3);
  const snap = await c.snapshot();
  assert.ok(snap.targets.some((t) => t.kind === 'mw' && t.name === 'mq' && t.os === 'RabbitMQ'));
  assert.equal(snap.mws.mq.product, 'RabbitMQ');
  f.o.queues = [['/', 'order.created', 50, 0, 0], ['/', 'mail.send', 0, 0, 0]];
  const ev = await alertOf('mq', '컨슈머 없음');
  assert.ok(ev, '컨슈머 없음 알림이 와야 한다');
  assert.equal(ev.level, 'serious');
  assert.match(ev.detail, /^order\.created · /); // 쌓인 것이 없는 mail.send 는 빠진다
  f.o.queues = [['/', 'order.created', 0, 0, 2]];
  assert.ok(await alertOf('mq', '컨슈머 없음 해소'));
  const v = (await c.get('/api/mw/mq')).json;
  assert.ok(v.points.length >= 2);
  assert.equal(v.charts.length, 8);
});

test('꺼지면 "응답 없음"을 알리고, 그동안 다른 알림은 건드리지 않는다. 다시 켜지면 해소된다', async () => {
  const f = await make('nginx');
  await c.post('/api/mw', { name: 'web1', tpl: 'nginx', url: f.url, ...FAST, alerts: { down: { for: 0 }, conn: { limit: 100, for: 0 } } });
  assert.ok(await alertOf('web1', '연결이 너무 많음')); // 291 > 100
  await f.stop();
  const down = await alertOf('web1', '응답 없음', 30000);
  assert.equal(down.level, 'critical');
  assert.match(down.detail, /접속을 거부|접속이 끊/);
  assert.ok(!(await c.events()).some((e) => e.target && e.target.name === 'web1' && e.title === '연결이 너무 많음 해소'));
  await f.start();
  assert.ok(await alertOf('web1', '응답 없음 해소'));
});

test('기준을 끄면 울리던 알림이 조용히 내려가고, 직접 더한 조건은 울린다', async () => {
  const f = await make('redis', { used: 1e9 });
  await c.post('/api/mw', { name: 'cache', tpl: 'redis', url: f.url, ...FAST, alerts: { mem: { for: 0 } } });
  assert.ok(await alertOf('cache', '메모리가 거의 참'));
  assert.equal((await c.post('/api/mw', { edit: true, name: 'cache', alerts: { mem: { on: false } }, conds: [{ title: '접속 많음', value: 'clients', op: '>', limit: 10, for: 0, level: 'serious' }, { value: '없는값', op: '>', limit: 1 }] })).status, 200);
  const ev = await alertOf('cache', '접속 많음');
  assert.equal(ev.level, 'serious');
  assert.match(ev.detail, /접속 18개 \(기준 10개 초과\)/);
  const v = (await c.get('/api/mw/cache')).json;
  assert.deepEqual(v.alerts.map((a) => [a.id.startsWith('c') && a.mine ? 'own' : a.id, a.on]), [['down', true], ['mem', false], ['evicted', true], ['rejected', true], ['link', true], ['own', true]]);
  assert.deepEqual(v.firing.length, 1);
  assert.ok(!(await c.events()).some((e) => e.title === '메모리가 거의 참 해소'));
});

test('직접 입력: 고른 지표만 그리고, 나중에 바꿔도 같은 지표의 기록은 이어진다', async () => {
  const f = await make('custom');
  assert.equal((await c.post('/api/mw', { name: 'ours', tpl: 'custom', url: f.url, picks: [] })).status, 400);
  await c.post('/api/mw', { name: 'ours', tpl: 'custom', url: f.url, ...FAST, picks: [{ metric: 'app_queue_size', calc: 'now', title: '대기 수' }, { metric: 'app_orders_total', calc: 'rate', title: '주문' }] });
  assert.ok(await wait('ours', (l) => l.ok && l.values.v1 === 7));
  f.o.orders = 1010;
  assert.ok(await wait('ours', (l) => l.values.v2 > 50));
  await c.post('/api/mw', { edit: true, name: 'ours', picks: [{ metric: 'app_heap_bytes', calc: 'now', title: '힙' }, { metric: 'app_queue_size', calc: 'now', title: '대기 수' }] });
  const l = await wait('ours', (x) => x.values.v3 === 100);
  assert.equal(l.values.v1, 7);
  assert.equal('v2' in l.values, false);
});

test('오래된 RabbitMQ 처럼 큐 목록이 없으면 나머지만 보여 주고, 큐 알림은 판단하지 않는다', async () => {
  const f = await make('rabbitmq', { old: true });
  assert.match((await c.post('/api/mw-test', { tpl: 'rabbitmq', url: f.url })).json.note, /큐 목록/);
  await c.post('/api/mw', { name: 'oldmq', tpl: 'rabbitmq', url: f.url, ...FAST });
  const l = await wait('oldmq', (x) => x.ok);
  assert.equal(l.partial, true);
  assert.equal(l.values.ready, 17);
});

test('권한: 보기 전용은 바꿀 수 없고, 일부만 보는 계정에는 다른 미들웨어가 보이지 않는다', async () => {
  const viewer = await c.user('viewer'), only = await c.user('viewer', ['mw:mq']);
  for (const p of ['/api/mw', '/api/mw-test']) assert.equal((await c.post(p, { name: 'x', tpl: 'nginx', url: 'http://127.0.0.1' }, viewer)).status, 403);
  assert.equal((await c.get('/api/mw/web1', viewer)).status, 200);
  assert.equal((await c.get('/api/mw/mq', only)).status, 200);
  assert.equal((await c.get('/api/mw/web1', only)).status, 403);
  const s = await c.snapshot(only);
  assert.deepEqual(Object.keys(s.mws), ['mq']);
  assert.equal((await c.get('/api/mw/' + encodeURIComponent('없는것'))).status, 404);
});

test('잘못된 입력은 거절한다', async () => {
  const p = async (b) => (await c.post('/api/mw', { name: 'z', tpl: 'nginx', url: 'http://127.0.0.1:1', ...b })).status;
  assert.equal(await p({ name: '' }), 400);
  assert.equal(await p({ name: 'a/b' }), 400);
  assert.equal(await p({ name: 'constructor' }), 400);
  assert.equal(await p({ name: 'mq' }), 400); // 같은 이름
  assert.equal(await p({ tpl: '../project' }), 400);
  assert.equal(await p({ tpl: 'tomcat' }), 400); // 안내만 있는 템플릿
  assert.equal(await p({ url: 'javascript:alert(1)' }), 400);
  assert.equal((await c.post('/api/mw', { edit: true, name: '없는것', interval: 30 })).status, 400);
});

test('직접 만든 템플릿 파일을 넣으면 다시 켜지 않아도 목록에 나온다', async () => {
  fs.mkdirSync(path.join(c.dir, 'templates'), { recursive: true });
  fs.writeFileSync(path.join(c.dir, 'templates', 'ours.json'), JSON.stringify({ name: '주문 서버', read: 'prometheus', path: '/metrics', values: { q: { metric: 'app_queue_size' } }, charts: [{ value: 'q', title: '대기' }] }));
  fs.writeFileSync(path.join(c.dir, 'templates', 'bad.json'), '{');
  const r = await until(async () => { const j = (await c.get('/api/mw-templates')).json; return j.list.some((t) => t.id === 'ours') ? j : null; }, 8000);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].file, 'bad.json');
  assert.equal((await c.get('/api/mw-templates', await c.user('viewer'))).json.errors.length, 0); // 관리자에게만
});

test('다시 켜도 목록과 알림이 이어진다. 풀리지 않은 문제를 "해소"로 적지 않는다', async () => {
  const f = fakes.find((x) => x.o.used === 1e9);
  await c.restart();
  assert.ok(await wait('cache', (l) => l.ok));
  await sleep(1500);
  assert.ok(!(await c.events()).some((e) => e.title === '접속 많음 해소'));
  assert.deepEqual((await c.get('/api/mw/cache')).json.firing.length, 1);
  await f.close();
});

test('지우면 목록 · 기록 · 알림이 모두 없어진다', async () => {
  assert.equal((await c.del('/api/targets/mw/mq')).status, 200);
  const s = await c.snapshot();
  assert.ok(!s.targets.some((t) => t.name === 'mq'));
  assert.equal((await c.get('/api/mw/mq')).status, 404);
  await sleep(1500);
  const db = c.db();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mw_samples WHERE name = 'mq'").get().n, 0);
  db.close();
});
