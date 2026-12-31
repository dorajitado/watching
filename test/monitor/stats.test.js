// 통계(외부 호출 · 부른 쪽 · 접속 IP · 추이)와 몰림 막기: 수집 서버 쪽
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, tx, until, sleep } = require('../helper');

const stats = async (c, app, q = '', as) => (await c.get(`/api/app/${app}/stats?mins=10${q}`, as)).json;
const send = (c, agent, list, more) => c.ingest({ type: 'app', agent, now: Date.now(), active: [], tx: list, ...more });

test('외부 호출별 통계: 주소의 번호와 ? 뒤를 떼고 묶어 횟수 · 시간 · 실패를 더한다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const api = (name, el, err = null) => ({ t: 'api', name, target: 'pay.example.com', off: 1, el, err });
  await send(c, 'shop', [
    tx({ steps: [api('POST /v1/pay/1001?card=1234', 100), api('POST /v1/pay/1002', 300, 'HTTP 500')] }),
    tx({ steps: [api('POST /v1/pay/1003', 200), api('GET /rates', 10)] }),
  ]);
  const d = await stats(c, 'shop');
  assert.equal(d.apis.length, 2);
  const [a] = d.apis;
  assert.deepEqual([a.api, a.target, a.count, a.total, a.max, a.errors, a.avg], ['POST /v1/pay/:id', 'pay.example.com', 3, 600, 300, 1, 200]);
  assert.ok(!JSON.stringify(d.apis).includes('1234'), '주소에 든 값이 남지 않는다');
});

test('부른 쪽 통계: 다른 서비스 · 웹 브라우저 · 직접 호출을 나누고, 부른 쪽의 기록이 늦게 와도 이름을 찾는다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const up = tx({ service: 'GET /cart' });
  // 불린 쪽(order)이 먼저 끝나 먼저 도착한다
  await send(c, 'order', [tx({ service: 'POST /order', parent: up.id + '0000', trace: 'a'.repeat(32) }), tx({ service: 'GET /mine', rum: 'abc123' }), tx({ service: 'GET /mine', error: 'boom' })]);
  await sleep(700);
  await send(c, 'gateway', [up]);
  const d = await until(async () => { const x = await stats(c, 'order'); return x.callers.some((k) => k.kind === 'app') && x; }, 6000, 300);
  assert.ok(d, '부른 쪽을 찾는다');
  const by = Object.fromEntries(d.callers.map((k) => [k.kind, k]));
  assert.equal(by.app.caller, 'gateway');
  assert.deepEqual(by.app.services.map((s) => s.service), ['POST /order']);
  assert.equal(by.web.count, 1);
  assert.equal(by.direct.count, 1);
  assert.equal(by.direct.errors, 1);
  // 일부 대상만 보는 계정에게는 볼 수 없는 애플리케이션의 이름이 보이지 않는다
  const who = await c.user('viewer', ['app:order']);
  const s = await stats(c, 'order', '', who);
  assert.ok(!JSON.stringify(s).includes('gateway'));
  assert.ok(s.callers.some((k) => k.kind === 'hidden' && k.count === 1));
});

test('접속 IP: 프록시 뒤의 진짜 주소를 찾고, 공인 IP 는 끝자리를 가려 저장한다. 관리자가 방식을 바꿀 수 있다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  await send(c, 'shop', [
    tx({ ip: '10.0.0.5', fwd: '1.2.3.4, 203.0.113.77' }), // 앞의 것은 접속한 사람이 지어낼 수 있다: 우리 프록시가 적은 오른쪽 것을 쓴다
    tx({ ip: '::ffff:203.0.113.78', fwd: '9.9.9.9' }), // 밖에서 바로 온 요청의 머리글은 믿지 않는다
    tx({ ip: '10.0.0.9' }), tx({ ip: '127.0.0.1', fwd: '192.168.0.7:5511' }),
  ]);
  let d = await stats(c, 'shop');
  assert.equal(d.ipMode, 'mask');
  assert.deepEqual(Object.fromEntries(d.ips.map((x) => [x.ip, x.count])), { '203.0.113.*': 2, '10.0.0.9': 1, '192.168.0.7': 1 });
  await c.stop({ keep: true });
  const db = c.db();
  const raw = JSON.stringify([db.prepare('SELECT * FROM ip_stats').all(), db.prepare('SELECT * FROM tx').all()]);
  db.close();
  assert.ok(!raw.includes('203.0.113.77') && !raw.includes('9.9.9.9'), '가리지 않은 주소가 디스크에 남지 않는다');
  await c.boot();
  const viewer = await c.user();
  assert.equal((await c.post('/api/ip-mode', { mode: 'full' }, viewer)).status, 403);
  assert.equal((await c.post('/api/ip-mode', { mode: 'full' })).json.ipMode, 'full');
  await send(c, 'shop2', [tx({ ip: '203.0.113.9' })]);
  assert.equal((await stats(c, 'shop2')).ips[0].ip, '203.0.113.9');
  await c.post('/api/ip-mode', { mode: 'off' });
  await send(c, 'shop3', [tx({ ip: '203.0.113.9' })]);
  assert.deepEqual((await stats(c, 'shop3')).ips, []);
});

test('추이: 고른 기능들을 같은 시간 칸으로 나란히 돌려주고, 요청이 없던 칸은 0 으로 둔다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const now = Date.now(), at = (minAgo, service, elapsed) => tx({ service, start: now - minAgo * 60000 - elapsed, end: now - minAgo * 60000, elapsed });
  await send(c, 'shop', [at(3, 'GET /a', 100), at(3, 'GET /a', 300), at(1, 'GET /a', 50), at(1, 'GET /b', 70), at(1, 'GET /c', 7)]);
  const d = await stats(c, 'shop');
  const k = Object.fromEntries(d.services.map((s) => [s.service, s.k]));
  const r = (await c.get(`/api/app/shop/trend?dim=svc&k=${k['GET /a']},${k['GET /b']}&from=${now - 600000}&to=${now}`)).json;
  assert.equal(r.series.length, 2);
  const a = r.series.find((s) => s.k === k['GET /a']).rows, b = r.series.find((s) => s.k === k['GET /b']).rows;
  assert.deepEqual(a.map((x) => x.t), b.map((x) => x.t), '두 줄의 시간 칸이 같다');
  // 요청은 없었지만 연결돼 있던 지금 칸은 0 으로 온다
  const past = (l) => l.filter((x) => x.t < now - 60000 + 1).map((x) => [x.n, x.avg]);
  assert.deepEqual(past(a), [[2, 200], [1, 50]]);
  assert.deepEqual(past(b), [[0, null], [1, 70]]);
  assert.ok(a.filter((x) => x.t > now - 60000).every((x) => x.n === 0 && x.avg === null));
  assert.equal((await c.get('/api/app/shop/trend?dim=evil&k=1&mins=10')).status, 400);
});

test('6시간보다 긴 기간의 기능별 통계는 1분 합계로 만든다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  await send(c, 'shop', [tx({ service: 'GET /now' })]);
  await c.stop({ keep: true });
  const db = c.db(false), old = Math.floor((Date.now() - 20 * 3600000) / 60000) * 60000;
  db.prepare('INSERT INTO svc_stats (name, minute, service, n, total, mx, err, sql_t, api_t) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('shop', old, 'GET /old', 50, 5000, 400, 2, 1000, 0);
  db.close();
  await c.boot();
  const now = Date.now();
  const d = (await c.get(`/api/app/shop/stats?from=${now - 86400000}&to=${now}`)).json;
  assert.equal(d.total, 51);
  assert.equal(d.long, true);
  const o = d.services.find((s) => s.service === 'GET /old');
  assert.deepEqual([o.count, o.avg, o.max, o.errors, o.sqlAvg, o.p95], [50, 100, 400, 2, 20, null]);
});

test('종류가 아주 많은 접속 IP · 외부 주소는 한 줄로 모아 저장 파일이 불어나지 않는다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  await send(c, 'shop', Array.from({ length: 1000 }, (_, i) => tx({ ip: `10.1.${i >> 8}.${i & 255}`, steps: [{ t: 'api', name: 'GET /x' + 'abcdefghij'[i % 10] + i + 'z', target: 'a', off: 0, el: 1, err: null }] })));
  const d = await stats(c, 'shop');
  assert.ok(d.ipTotal <= 602, `저장한 종류 ${d.ipTotal}`); // 5분 칸이 바뀌는 순간이면 두 칸이 된다
  assert.equal(d.ipReqs, 1000, '모두 더한 수는 그대로다');
  assert.ok(d.ips.some((x) => x.ip === '(그 밖)'));
});

test('몰림 막기: 설정을 에이전트에 한 번만 실어 보내고, 막은 건수를 기록하고 알린다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const raw = async (more) => { const r = await c.req('POST', '/ingest', { body: { type: 'app', agent: 'shop', inst: 'h:1', now: Date.now(), tx: [], active: [], ...more } }); return r.json; };
  await raw({ ctl: 0 });
  assert.equal((await c.post('/api/control', { app: 'shop', on: true })).status, 400, '수를 적지 않으면 켤 수 없다');
  assert.equal((await c.post('/api/control', { app: 'nope', on: true, max: 5 })).status, 404);
  const viewer = await c.user();
  assert.equal((await c.post('/api/control', { app: 'shop', on: true, max: 5 }, viewer)).status, 403);
  const set = (await c.post('/api/control', { app: 'shop', on: true, max: 5, rules: [{ path: '/pay/*', max: 2 }, { path: 'bad', max: 1 }], title: '<b>잠시만요</b>' })).json.conf;
  const got = (await raw({ ctl: 0 })).ctl;
  assert.equal(got.v, set.v);
  assert.deepEqual(got.rules, [{ path: '/pay/*', max: 2 }]);
  assert.ok(got.page.includes('&lt;b&gt;잠시만요') && got.page.includes('{{s}}'), '적은 글은 글자로만 들어간다');
  assert.equal(JSON.parse(got.json.replace('{{s}}', '7')).retryAfter, 7);
  assert.equal(await raw({ ctl: set.v }), null, '이미 같은 설정이면 보내지 않는다');
  await raw({ ctl: set.v, blocked: { 'GET /pay/:id': 12, x: -5 } });
  const v = await until(async () => { const x = (await c.get('/api/app/shop/control?mins=10')).json; return x.blocked.length && x; });
  assert.deepEqual(v.byService, [{ service: 'GET /pay/:id', n: 12 }]);
  assert.equal(v.support, 'yes');
  assert.equal(v.insts[0].applied, true);
  assert.ok(await c.waitEvent((e) => e.title === '몰림 막기로 요청을 막는 중'));
  await c.post('/api/control', { app: 'shop', on: false, max: 5 });
  assert.equal((await raw({ ctl: set.v })).ctl.on, false, '끄면 끄라는 설정이 간다');
  await c.restart();
  assert.equal((await c.get('/api/app/shop/control?mins=10')).json.conf.max, 5, '다시 켜도 설정이 남는다');
});

test('같은 기록을 두 번 받아도 한 번만 센다 (응답을 못 받은 에이전트가 다시 보낸 경우)', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const list = [tx({ service: 'GET /once' }), tx({ service: 'GET /once', error: 'x' })];
  await send(c, 'shop', list); await send(c, 'shop', list);
  const d = await stats(c, 'shop'), s = d.services.find((x) => x.service === 'GET /once');
  assert.deepEqual([s.count, s.errors, d.total], [2, 1, 2]);
  assert.equal(d.callers.reduce((n, x) => n + x.count, 0), 2);
});

test('IPv6 접속 주소는 줄여 쓴 것도 앞 세 마디만 남긴다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  await send(c, 'shop', [tx({ ip: '2001:db8::1' }), tx({ ip: '2001:db8:0:5::9' }), tx({ ip: '::ffff:10.0.0.3' })]);
  const ips = (await stats(c, 'shop')).ips.map((x) => x.ip);
  assert.ok(!JSON.stringify(ips).includes('::1') && !JSON.stringify(ips).includes('::9'), JSON.stringify(ips));
  assert.equal(ips.length, 2, JSON.stringify(ips)); assert.ok(ips.includes('10.0.0.3'));
});

test('통계 종류에 이상한 이름을 넣으면 400 으로 답한다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  await send(c, 'shop', [tx()]);
  for (const dim of ['__proto__', 'constructor', 'toString', 'nope']) assert.equal((await c.get(`/api/app/shop/trend?dim=${dim}&k=a`)).status, 400, dim);
});

test('몰림 막기: 대상을 지우면 앱의 막기도 풀리고, 앱이 사라지면 "막는 중" 알림도 풀린다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const raw = async (agent, more) => (await c.req('POST', '/ingest', { body: { type: 'app', agent, inst: 'h:1', now: Date.now(), tx: [], active: [], ...more } })).json;
  for (const agent of ['shop', 'pay']) { await raw(agent, { ctl: 0 }); assert.equal((await c.post('/api/control', { app: agent, on: true, max: 5 })).status, 200); }
  const v = (await raw('shop', { ctl: 0 })).ctl.v;
  assert.equal(await raw('shop', { ctl: v }), null);
  // 막던 앱이 그대로 사라졌다: 더 막는 것이 없으므로 알림도 풀려야 한다
  await raw('pay', { ctl: v, blocked: { 'GET /pay': 3 } });
  assert.ok(await c.waitEvent((e) => e.title === '몰림 막기로 요청을 막는 중'));
  assert.equal((await c.del('/api/targets/app/shop')).status, 200);
  assert.deepEqual((await raw('shop', { ctl: v })).ctl, { v: 0, on: false }, '지운 앱이 계속 막고 있다');
  assert.ok(await c.waitEvent((e) => e.title === '몰림 막기로 요청을 막는 중 해소', 80000), '알림이 풀리지 않았다');
});

test('함수별 통계: 스스로 쓴 시간을 따로 더하고, 함수 · SQL · 외부 호출을 부른 기능을 알려 준다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const fn = (name, off, el, p, more) => ({ t: 'method', name, target: 'order.js', off, el, err: null, ...(p == null ? {} : { p }), ...more });
  const steps = () => [
    fn('place', 0, 100),                                                                  // 0: 스스로 100 - 60 - 30 = 10
    fn('check', 0, 60, 0, { n: 3 }),                                                      // 1: 세 번 불려 60, 스스로 60 - 50 = 10
    { t: 'sql', name: 'SELECT 1 FROM t WHERE id = ?', target: 'db', off: 1, el: 50, err: null, p: 1 },
    { t: 'api', name: 'POST /pay/77', target: 'pay', off: 61, el: 30, err: 'HTTP 500', p: 0 },
  ];
  await send(c, 'shop', [tx({ service: 'POST /order', steps: steps() }), tx({ service: 'POST /order', steps: steps() }), tx({ service: 'GET /retry', steps: steps() })]);
  const d = await stats(c, 'shop');
  const by = Object.fromEntries(d.fns.map((r) => [r.fn, r]));
  assert.deepEqual([by.place.src, by.place.count, by.place.total, by.place.own, by.place.txs], ['order.js', 3, 300, 30, 3]);
  assert.deepEqual([by.check.count, by.check.total, by.check.own, by.check.max], [9, 180, 30, 20]);
  const users = async (dim, k, as) => (await c.get(`/api/app/shop/users?mins=10&dim=${dim}&k=${k}`, as)).json;
  for (const [dim, k, each] of [['fn', by.check.k, 3], ['sql', d.sqls[0].k, 1], ['api', d.apis[0].k, 1]]) {
    const l = await users(dim, k);
    assert.deepEqual(l.map((r) => [r.service, r.count]), [['POST /order', 2 * each], ['GET /retry', each]], dim);
    assert.equal(l[0].errors, dim === 'api' ? 2 : 0);
  }
  assert.deepEqual(await users('fn', 'nothing'), []);
  assert.deepEqual(await users("x' OR 1=1 --", by.check.k), []);
  const tr = (await c.get(`/api/app/shop/trend?mins=10&dim=fn&k=${by.place.k}`)).json;
  assert.equal(tr.series[0].rows.reduce((a, r) => a + r.n, 0), 3);
  // 볼 권한이 없는 계정은 읽지 못하고, 대상을 지우면 함께 지워진다
  const other = await c.user('viewer', ['app:other']);
  assert.notEqual((await c.get(`/api/app/shop/users?mins=10&dim=fn&k=${by.check.k}`, other)).status, 200);
  await c.del('/api/targets/app/shop');
  const db = c.db();
  try { for (const n of ['fn_stats', 'use_stats']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${n}`).get().n, 0, n); } finally { db.close(); }
});
