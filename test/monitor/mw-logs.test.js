// 미들웨어에 로그 잇기: 실제 수집 서버로 잇기 → 에러가 많은 주소 → 앱의 요청 → 5xx 알림 → 권한 → 다시 켠 뒤를 확인한다
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, sample, tx, until } = require('../helper');
const { fake } = require('../mw-fake');

let c, f;
const SRC = '/log/access.log';
const line = (method, path, st, extra = '', t = Date.now()) => ({ t, src: SRC, lv: 'info', msg: `1.1.1.1 - - [x] "${method} ${path} HTTP/1.1" ${st} 10 "-" "ua"${extra}` });
const send = (lines, agent = 'sv') => c.ingest({ type: 'log', agent, lines });
const link = (logs, name = 'web') => c.post('/api/mw', { edit: true, name, logs });
const L = (o) => ({ kind: 'server', name: 'sv', src: SRC, ...o });
const web = async (o, who) => (await c.get('/api/mw-web?' + new URLSearchParams({ name: 'web', ...o }), who)).json;
const logs = async (o, who) => (await c.get('/api/logs?' + new URLSearchParams({ kind: 'mw', name: 'web', ...o }), who)).json;

before(async () => {
  c = await start(); f = await fake('nginx');
  await c.ingest(sample('sv'));
  assert.equal((await c.post('/api/mw', { name: 'web', tpl: 'nginx', url: f.url + '/stub_status' })).status, 200);
});
after(async () => { await f.close(); await c.stop(); });

test('잇기 전에 받은 줄도 센다. 주소별로 묶고, 에러가 많은 것부터 보여 준다', async () => {
  assert.equal((await web()).linked, 0);
  await send([line('GET', '/order/1', 500), line('GET', '/order/2', 502), line('GET', '/order/3', 200), line('GET', '/none', 404), line('GET', '/error-list', 200),
    { t: Date.now(), src: '/log/error.log', lv: 'error', msg: '2026/12/31 [error] connect() failed' }, { t: Date.now(), src: '/log/other.log', lv: 'error', msg: '남의 에러' }]);
  const src = (await c.get('/api/log-sources')).json.list.find((s) => s.src === SRC);
  assert.deepEqual([src.n, src.web], [5, 5]);
  assert.equal((await link([L(), L({ src: '/log/err*.log' })])).status, 200);
  const d = await web();
  assert.deepEqual([d.sum.n, d.sum.e5, d.sum.e4], [5, 2, 1]);
  assert.deepEqual(d.top.map((t) => [t.route, t.n, t.e5, t.e4]), [['/order/:id', 3, 2, 0], ['/none', 1, 0, 1]]);
  assert.deepEqual(d.top[0].codes.map((x) => x[0]).sort(), [500, 502]);
  assert.deepEqual(d.errs.map((e) => e.src), ['/log/error.log'], '이은 파일의 것만, 접속 기록은 빼고');
  assert.equal((await web({ sort: 'slow' })).top.length, 0);
});

test('등급은 응답 코드로 정한다: 5xx 에러 · 4xx 경고 · 주소에 error 가 들었을 뿐인 것은 정보', async () => {
  const lv = async (q) => (await logs({ q })).rows.map((r) => r.lv);
  assert.deepEqual(await lv('status>=500'), ['error', 'error']);
  assert.deepEqual(await lv('status:404'), ['warn']);
  assert.deepEqual(await lv('route:/error-list'), ['info']);
  assert.equal((await logs({ q: 'route:/order/:id status>=400' })).total, 2);
  assert.equal((await logs({ lv: 'error' })).total, 3);
  assert.deepEqual((await logs({})).srcs.map((s) => s.src).sort(), [SRC, '/log/error.log']);
});

test('형식을 정하면 이미 받은 줄도 다시 읽어 걸린 시간이 나온다. 잘못된 형식은 저장하지 않는다', async () => {
  await send([line('GET', '/slow', 200, ' 1.5'), line('GET', '/slow', 200, ' 0.5')]);
  assert.equal((await web()).sum.timed, 0);
  const format = `log_format x '$remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent "$http_referer" "$http_user_agent" $request_time';`;
  const t = (await c.post('/api/log-format-test', L({ format }))).json;
  assert.deepEqual([t.ok, t.seen, t.web, t.own, t.timed], [true, 7, 7, 2, 2]);
  assert.equal((await link([L({ format: '아무 글' })])).status, 400);
  assert.equal((await link([L({ format }), L({ src: '/log/err*.log' })])).status, 200);
  const d = await until(async () => { const x = await web({ sort: 'slow' }); return x.sum.timed === 2 && x; });
  assert.deepEqual([d.top[0].route, d.top[0].ms, d.top[0].mx], ['/slow', 1000, 1500]);
  assert.equal((await logs({ q: 'ms>=1000' })).total, 1);
});

test('접속 기록에서 앱의 요청으로: 번호가 있으면 그 요청, 없으면 비슷한 것, 앱이 받지 않았으면 없음', async () => {
  const now = Date.now(), trace = 'ab'.repeat(16);
  const T = (o) => tx({ start: now - 100, end: now, elapsed: 100, ...o });
  const a = T({ service: 'GET /pay', trace }), b = T({ service: 'GET /cart' });
  await c.ingest({ type: 'app', agent: 'shop', tx: [a, b], active: [] });
  await send([line('GET', '/pay', 500, ` 0.1 00-${trace}-${'ab'.repeat(8)}-01`, now), line('GET', '/v1/cart', 200, ' 0.1', now), line('GET', '/pay', 502, ` 0.1 00-${'cd'.repeat(16)}-${'cd'.repeat(8)}-01`, now), line('GET', '/nowhere', 200, ' 0.1', now)]);
  const of = async (q) => (await c.get('/api/log-tx?id=' + (await logs({ q })).rows[0].id)).json;
  const x = await of(trace); assert.equal(x.exact, true); assert.deepEqual([x.list[0].app, x.list[0].p[0]], ['shop', a.id]);
  const y = await of('path:/v1/cart'); assert.equal(y.exact, false); assert.deepEqual(y.list.map((r) => r.p[0]), [b.id], '앞부분을 떼고 넘긴 주소');
  assert.deepEqual((await of('status:502 path:/pay')).list, [], '추적 번호가 있는데 기록이 없으면 비슷한 것을 대신 보여 주지 않는다');
  assert.deepEqual((await of('path:/nowhere')).list, []);
  assert.equal((await c.get('/api/log-tx?id=999999')).status, 404);
});

test('권한: 웹서버만 볼 수 있는 계정에게는 서버의 로그가 나오지 않고, 보기 전용은 바꿀 수 없다', async () => {
  const part = await c.user('viewer', ['mw:web']), both = await c.user('viewer', ['mw:web', 'server:sv']), other = await c.user('viewer', ['server:sv']);
  const d = await web({}, part); assert.deepEqual([d.linked, d.hidden, d.sum], [0, 2, undefined]);
  const l = await logs({ links: '[]' }, part); assert.deepEqual([l.total, l.linked, l.hidden], [0, 0, 2]);
  assert.deepEqual((await c.get('/api/mw/web', part)).json.logs, []);
  const id = (await logs({ q: 'path:/pay status:500' })).rows[0].id;
  assert.equal((await c.get('/api/log-tx?id=' + id, part)).status, 404);
  assert.deepEqual((await c.get('/api/log-tx?id=' + id, both)).json.list, [], '앱을 볼 수 없으면 앱의 요청도 나오지 않는다');
  assert.ok((await web({}, both)).sum.n > 0);
  assert.equal((await c.get('/api/mw-web?name=web', other)).status, 403);
  assert.equal((await c.get('/api/log-sources', both)).status, 403);
  assert.equal((await c.post('/api/log-format-test', L(), both)).status, 403);
});

test('5xx 가 많으면 웹서버의 알림이 켜지고, 이 웹서버에만 거는 로그 알림도 된다', async () => {
  await c.post('/api/log-rules', { rules: [{ name: 'boom', pattern: 'boom', kind: 'mw', target: 'web', level: 'warning' }] });
  await send([...Array(20)].map((_, i) => line('GET', '/boom', i % 2 ? 500 : 200, ' 0.1')));
  assert.ok(await c.waitEvent((e) => e.target.kind === 'mw' && /서버 에러\(5xx\)/.test(e.title), 20000));
  assert.ok(await c.waitEvent((e) => e.target.kind === 'mw' && /boom/.test(e.title)));
  const v = (await c.get('/api/mw/web')).json; assert.ok(v.alerts.some((a) => a.id === 'http5xx' && a.edit && a.limit === 5)); assert.ok(v.firing.some((a) => a.id === 'http5xx'));
});

test('다시 켜도 이어져 있고, 서버를 지우면 그 기록도 없어진다', async () => {
  const n = (await web()).sum.n;
  await c.restart();
  assert.equal((await web()).sum.n, n); assert.equal((await logs({ q: 'ms>=1000' })).total, 1);
  assert.equal((await c.del('/api/targets/server/sv')).status, 200);
  assert.equal((await web()).sum.n, 0);
});
