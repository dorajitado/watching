// 미들웨어 템플릿: 상태 페이지 읽기와 계산을 네트워크 없이 확인한다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { READ, parseProm, compute, wanted, discover } = require('../../collector/monitor/prom');
const createTemplates = require('../../collector/monitor/templates');
const { PAGES } = require('../mw-fake');

const DIR = path.join(__dirname, '..', '..', 'collector', 'templates');
const T = createTemplates([DIR]);

// 템플릿 하나를 두 번(기본 10초 간격) 읽은 결과
function twice(id, a = {}, b = {}, gap = 10000, limits = {}) {
  const tpl = T.get(id), st = new Map(), read = (o) => {
    const data = { m: new Map(), type: new Map() };
    for (const text of Object.values(PAGES[id](o)).filter((x) => !x.startsWith('<'))) for (const [k, v] of READ[tpl.read](text, wanted(tpl)).m) data.m.set(k, v);
    return data;
  };
  const lim = (k) => limits[k] ?? (tpl.alerts.find((x) => x.id === k) || {}).limit;
  return [compute(tpl, read(a), st, 1e12, lim), compute(tpl, read(b), st, 1e12 + gap, lim)];
}
const row = (r, name) => r.rows.find((x) => x.name === name);

test('표준 형식 읽기: 따옴표 · 줄바꿈이 든 라벨, 시각이 붙은 줄, 깨진 줄', () => {
  const d = parseProm('# TYPE a counter\na{x="1",y="q\\"}{,\\n\\\\z",} 3 1767056400000\na{x="2"} NaN\na{x="3" 4\nb 1.5e+3 # {trace_id="k"} 1\nc{} 7\n\n쓰레기\n');
  assert.equal(d.m.get('a').length, 1);
  assert.equal(d.m.get('a')[0].l.y, 'q"}{,\n\\z');
  assert.equal(d.m.get('a')[0].v, 3);
  assert.equal(d.m.get('b')[0].v, 1500);
  assert.equal(d.m.get('c')[0].v, 7);
  assert.equal(d.type.get('a'), 'counter');
});

test('라벨 이름이 __proto__ 같은 것이어도 안전하다', () => {
  const d = parseProm('a{__proto__="x",constructor="y"} 1\n');
  assert.equal(d.m.get('a')[0].v, 1);
  assert.equal({}.x, undefined);
});

test('기본으로 든 템플릿은 모두 올바르고, 제품마다 값이 나온다', () => {
  assert.deepEqual(T.errors(), []);
  assert.equal(T.all().length, 12);
  for (const t of T.all().filter((x) => x.read && !x.pick)) {
    const more = { requests: 31070565, accesses: 51100, req: 9000, hits: 1000, offset: 1100, query: 3000, rn: 200, rt: 9000, gets: 150, getSec: 0.2 }; // 요청이 있었던 10초
    const [, r] = twice(t.id, {}, more);
    for (const c of [...t.kpis, ...t.charts]) assert.notEqual(r.values[c.value], null, `${t.id}: ${c.value} 값이 없음`);
    for (const id of t.need) assert.notEqual(r.values[id], null, `${t.id}: need ${id}`);
    if (t.table) assert.ok(r.rows.length > 0, `${t.id}: 표가 비어 있음`);
    // 알림 글에 memPct 같은 내부 이름이 나오면 안 된다
    for (const a of t.alerts.filter((x) => x.value && !x.text)) assert.ok(t.values[a.value].title || [...t.kpis, ...t.charts].some((x) => x.value === a.value), `${t.id}: 알림 ${a.id} 에 쓰는 ${a.value} 의 이름이 없음`);
  }
});

test('Nginx: 초당 요청과 버려진 연결', () => {
  const [a, b] = twice('nginx', {}, { requests: 31070465 + 500, accepts: 16630948 + 100, handled: 16630948 + 97 });
  assert.equal(a.values.active, 291);
  assert.equal(a.values.req, null); // 처음에는 견줄 값이 없다
  assert.equal(b.values.req, 50);
  assert.equal(b.values.dropped, 3);
});

test('Apache: 일하는 프로세스 비율은 자리 수(Scoreboard)로 센다', () => {
  const [, b] = twice('apache', {}, { busy: 19, idle: 1, accesses: 51200, kb: 90000 + 10240 });
  assert.equal(b.values.busyPct, 95);
  assert.equal(b.values.req, 20);
  assert.equal(b.values.mb, 1);
});

test('IIS: 401 은 빼고 500 만 세고, 멈춘 앱 풀을 찾는다', () => {
  const [, b] = twice('iis', { req: 1000, e500: 3 }, { req: 1100, e500: 13, stopped: true });
  assert.equal(Math.round(b.values.errPct), 10);
  assert.equal(b.values.stopped, 1);
  assert.equal(b.values.pools, 2);
  assert.equal(row(b, 'admin').lv, 'critical');
  assert.equal(row(b, 'shop').lv, undefined);
});

test('HAProxy: 죽은 서버와 점검 중인 서버를 구별한다', () => {
  const [, b] = twice('haproxy', {}, { state: { was1: 'DOWN', was2: 'MAINT' } });
  assert.equal(b.values.dead, 1);
  assert.equal(b.values.live, 1);
  assert.equal(row(b, 'app / was1').st, '죽음');
  assert.equal(row(b, 'app / was2').st, '점검 중');
});

test('RabbitMQ: 컨슈머 없는 큐와 밀린 큐, 이름에 따옴표가 든 큐, 큐가 하나도 없을 때', () => {
  const [, b] = twice('rabbitmq', {}, { queues: [['/', 'a', 5, 0, 0], ['/', 'b', 2000, 1, 3], ['v', 'c "x"', 0, 0, 0]] });
  assert.equal(b.values.ready, 2005);
  assert.equal(row(b, 'a').st, '컨슈머 없음');
  assert.equal(row(b, 'b').st, '밀림');
  assert.equal(row(b, 'v / c "x"').st, undefined);
  const [e] = twice('rabbitmq', { queues: [] });
  assert.equal(e.values.ready, 0);
  assert.equal(e.rows.length, 0);
});

test('Kafka: 내부 토픽은 빼고, 밀림은 그룹 · 토픽별로 더한다. 밀렸는데 가져가지 않으면 멈춘 것이다', () => {
  const [, b] = twice('kafka', { offset: 1000 }, { offset: 1300, lag: 9000, eaten: 1100 });
  assert.equal(b.values.msg, 30);
  assert.equal(b.values.lag, 9002);
  assert.equal(row(b, 'billing / orders').lv, 'warning');
  assert.equal(row(b, 'billing / orders').st, '밀림');
  assert.equal(row(b, 'billing / orders').v.eat, 14);
  assert.equal(row(twice('kafka', {}, { lag: 9000 })[1], 'billing / orders').st, '멈춤');
  assert.equal(row(b, 'search / orders').lv, undefined);
  assert.equal(b.values.parts, 2); // 내부 토픽의 50개는 세지 않는다
});

test('Redis: 적중률, 한도가 없을 때, 밀려난 값', () => {
  const [, b] = twice('redis', {}, { hits: 980, misses: 120, evicted: 4 });
  assert.equal(b.values.hitPct, 80);
  assert.equal(b.values.memPct, 50);
  assert.equal(b.values.evicted, 4);
  assert.equal(twice('redis', {}, { max: 0 })[1].values.memPct, null); // 한도를 정하지 않은 Redis
});

test('Elasticsearch: 상태 색을 숫자로, 힙은 heap 만', () => {
  assert.equal(twice('elasticsearch', {}, { color: 'red' })[1].values.state, 2);
  assert.equal(twice('elasticsearch')[1].values.state, 0);
  assert.equal(twice('elasticsearch')[1].values.heapPct, 60);
});

test('Docker: 이름 있는 컨테이너만, 다시 시작 감지, 한도 없는 컨테이너', () => {
  const [, b] = twice('docker', {}, { containers: [['web', 105, 2e8, 0], ['api', 3, 9.5e8, 1e9]] });
  assert.equal(b.values.running, 2);
  assert.equal(row(b, 'web').v.cpu, 50);
  assert.equal(row(b, 'web').v.memPct, null);
  assert.equal(row(b, 'web').v.restarts, 0);
  assert.equal(row(b, 'api').v.restarts, 1);
  assert.equal(Math.round(row(b, 'api').v.memPct), 95);
  assert.equal(b.values.restarts, 1);
});

test('다시 시작해서 숫자가 0 부터 세어져도 음수가 나오지 않는다', () => {
  const [, b] = twice('nginx', {}, { requests: 100, accepts: 10, handled: 10 });
  assert.equal(b.values.req, 10);
  assert.equal(b.values.dropped, 0);
});

test('직접 입력: 있는 지표를 종류와 단위까지 알아본다', () => {
  const list = discover(parseProm(PAGES.custom({})['/metrics']));
  const by = Object.fromEntries(list.map((x) => [x.metric, x]));
  assert.deepEqual([by.app_orders_total.calc, by.app_queue_size.calc, by.http_request_duration_seconds.calc], ['rate', 'now', 'avg']);
  assert.equal(by.app_heap_bytes.unit, 'MB');
  assert.equal(by.http_request_duration_seconds.unit, 'ms');
  assert.ok(!list.some((x) => /_bucket$|_sum$|_count$/.test(x.metric)));
  assert.equal(list.at(-1).metric, 'go_goroutines'); // 어디에나 있는 지표는 맨 뒤
});

test('템플릿을 잘못 적으면 그 파일만 건너뛰고 이유를 알려 준다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-tpl-'));
  const ok = { name: '우리 서버', read: 'prometheus', path: '/metrics', values: { a: { metric: 'x' } }, charts: [{ value: 'a', title: 'A' }] };
  const w = (f, o) => fs.writeFileSync(path.join(dir, f), typeof o === 'string' ? o : JSON.stringify(o));
  w('ours.json', '\ufeff' + JSON.stringify(ok)); // 윈도우 메모장이 붙이는 표시가 있어도 읽는다
  w('broken.json', '{ "name": ');
  w('chart.json', { ...ok, charts: [{ value: 'zz', title: 'A' }] });
  w('alert.json', { ...ok, alerts: [{ id: 'h', title: 'H', value: 'a', op: '~', limit: 1 }] });
  w('sql.json', { ...ok, values: { "a') --": { metric: 'x' } }, charts: [{ value: "a') --", title: 'A' }] });
  w('nginx.json', { ...ok, name: '바꾼 Nginx' }); // 같은 이름이면 직접 만든 것을 쓴다
  const log = console.error; console.error = () => {};
  try {
    const t = createTemplates([DIR, dir]);
    assert.equal(t.get('ours').name, '우리 서버');
    assert.equal(t.get('nginx').name, '바꾼 Nginx');
    assert.deepEqual(t.errors().map((e) => e.file).sort(), ['alert.json', 'broken.json', 'chart.json', 'sql.json']);
    assert.ok(t.get('redis'));
  } finally { console.error = log; fs.rmSync(dir, { recursive: true, force: true }); }
});

// 아래 표본은 Docker 로 띄운 실제 제품에서 떠 온 응답이다 (템플릿이 쓰는 줄만 남김)
// Nginx 1.30.9 · Apache 2.4.72 · HAProxy 3.4.11 · RabbitMQ 4.4.2 · Redis 8.12.2 (redis_exporter 1.101.1)
const REAL = path.join(__dirname, '..', 'fixtures', 'middleware');
function real(id, files, before) { // before: 10초 전에 읽은 것으로 칠 글
  const tpl = T.get(id), st = new Map(), lim = (k) => (tpl.alerts.find((x) => x.id === k) || {}).limit;
  const read = (texts) => { const m = new Map(); for (const t of texts) for (const [k, v] of READ[tpl.read](t, wanted(tpl)).m) m.set(k, v); return { m, type: new Map() }; };
  if (before) compute(tpl, read([before]), st, 1e12 - 10000, lim);
  return compute(tpl, read(files.map((f) => fs.readFileSync(path.join(REAL, f), 'utf8').replace(/\r/g, ''))), st, 1e12, lim);
}

test('실제 제품의 응답: Nginx · Apache', () => {
  // 자리를 20개로 줄이고 넘치게 했을 때의 응답: 224개를 받아 202개만 처리했다 → 22개를 버림
  const n = real('nginx', ['nginx.txt'], 'Active connections: 1 \nserver accepts handled requests\n 100 100 120 \nReading: 0 Writing: 1 Waiting: 0 \n').values;
  assert.deepEqual([n.active, n.waiting, n.req, n.dropped], [2, 1, 20, 22]);
  const a = real('apache', ['apache.txt']).values;
  assert.deepEqual([a.busy, a.idle, a.slots, a.busyPct], [1, 74, 400, 0.25]);
});

test('실제 제품의 응답: HAProxy 는 죽은 서버 한 대를 찾는다', () => {
  const r = real('haproxy', ['haproxy.txt']);
  assert.deepEqual([r.values.dead, r.values.live, r.values.all], [1, 1, 2]);
  assert.equal(row(r, 'app / was2').v.down, 1);
  assert.equal(row(r, 'app / was1').v.down, 0);
});

test('실제 제품의 응답: RabbitMQ 는 큐별로 나누고, 컨슈머 없는 큐를 찾는다', () => {
  const r = real('rabbitmq', ['rabbitmq.txt', 'rabbitmq-queues.txt']);
  assert.deepEqual([r.values.ready, r.values.unacked, r.values.consumers, r.values.conn], [7, 2, 1, 1]);
  assert.deepEqual(row(r, 'orders').v, { ready: 3, unacked: 2, consumers: 1 });
  assert.equal(row(r, 'shop / stock').st, '컨슈머 없음');
  assert.ok(!row(r, 'mail').st);
});

test('실제 제품의 응답: Redis 는 메모리 한도와 밀려난 값을 읽는다', () => {
  const before = 'redis_evicted_keys_total 0\nredis_keyspace_hits_total 0\nredis_keyspace_misses_total 0\nredis_commands_processed_total 33\nredis_memory_used_bytes 1e6\nredis_up 1\n';
  const r = real('redis', ['redis.txt'], before).values;
  assert.deepEqual([r.max, r.clients, r.hitPct, r.evicted, r.cmds], [20, 2, 75, 93, 30]);
  assert.equal(r.memPct.toFixed(1), '99.6');
});

// 실제 Redis 7 · MongoDB 7 · Kafka 3.9 · RabbitMQ 3.13 에 10초 동안 40번씩 부하를 주고 앞뒤로 뜬 응답
test('실제 제품에 부하를 준 앞뒤: 초당 건수와 평균 시간이 맞게 나온다', () => {
  const load = (id) => real(id, [`${id}-load-2.txt`], fs.readFileSync(path.join(REAL, `${id}-load-1.txt`), 'utf8').replace(/\r/g, ''));
  const k = load('kafka'), q = load('rabbitmq'), m = load('mongodb'), r = load('redis');
  assert.deepEqual([k.values.msg, k.values.eat, k.values.lag], [4, 4, 0]);
  assert.equal(row(k, 'gdemo / orders-demo').v.eat, 4);
  assert.deepEqual([q.values.pub, q.values.ack, q.values.alDisk], [4, 4, 0]);
  assert.ok(q.values.disk > 1 && q.values.memPct < 100);
  assert.deepEqual([m.values.wn, m.values.queue], [4, 0]);
  assert.ok(m.values.readMs > 0.01 && m.values.readMs < 10, String(m.values.readMs));
  assert.equal(row(m, 'insert').v.n, 4);
  assert.ok(r.values.keys >= 10 && r.values.link === null, '원본 Redis 에는 복제 연결 값이 없다');
  assert.ok(row(r, 'get').v.calls >= 4 && row(r, 'get').v.avg < 5);
});

test('Redis: 명령별 평균 시간과 끊어진 복제본', () => {
  const [, b] = twice('redis', {}, { gets: 110, getSec: 0.3, link: 0 });
  assert.equal(row(b, 'get').v.avg.toFixed(1), '20.0');
  assert.equal(row(b, 'get').st, '느림');
  assert.equal(b.values.link, 0);
});
