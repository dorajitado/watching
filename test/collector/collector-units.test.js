// 수집 서버의 부품을 하나씩 확인한다: 저장소의 요약, OpenTelemetry, 메일 보내기.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-unit-'));
process.env.WATCHING_DATA = dir;
const storage = require('../../collector/store/storage');
process.on('exit', () => { try { storage.db.close(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
const M5 = 300000;

test('5분 요약: 늦게 도착한 지표도 요약에 들어가고, 디스크 값이 긴 기간에도 보인다', () => {
  const t0 = Math.floor((Date.now() - 40 * 60000) / M5) * M5;
  const put = (t, cpu) => storage.sample({ agent: 'u-sv', t, cpu, memTotal: 100, memUsed: 50, disks: [{ name: '/', total: 100, used: 80 }], cores: [] });
  for (let i = 0; i < 60; i++) put(t0 + i * 1000, 10);
  storage.flush(); storage.rollup();
  for (let i = 60; i < 120; i++) put(t0 + i * 1000, 90); // 끊겼다 이어져 뒤늦게 온 1분
  storage.flush(); storage.rollup();
  const r = storage.serverTotals('u-sv', t0 - 1, t0 + M5);
  assert.equal(Math.round(r.cpu), 50, '늦게 온 것까지 평균에 들어간다');
  assert.equal(r.mins, 2);
  const h = storage.history('server', 'u-sv', Date.now() - 7 * 86400000, Date.now()).filter((x) => x.t && x.cpu != null);
  assert.ok(h.length && h.some((x) => Math.round(x.disk) === 80), JSON.stringify(h.slice(0, 2)));
});

test('분포도: 요청이 아주 많아도 기간의 뒤쪽이 빠지지 않고, 건수 · 실패는 모두 센다', () => {
  const now = Date.now(), from = now - 3600000;
  for (let i = 0; i < 40000; i++) storage.tx('u-app', { id: 'x' + i, service: i % 4 ? 'GET /a' : 'GET /b', start: 0, end: from + i * 90, elapsed: i % 100 === 0 ? 5000 : 50, error: i % 200 === 0 ? 'boom' : null, sqlTime: 0, apiTime: 0, steps: [] });
  storage.flush();
  const r = storage.appRange('u-app', from - 1, now, 500);
  assert.equal(r.sum.tx, 40000); assert.equal(r.sum.txFail, 200);
  assert.ok(r.points.length <= 7000, String(r.points.length));
  assert.ok(r.points.at(-1)[1] > now - 60000, '가장 최근 1분의 점이 있어야 한다');
  assert.ok(r.points.every((p, i) => !i || p[1] >= r.points[i - 1][1]), '시간 순서');
  assert.ok(Math.abs(r.sum.apdex - 0.99) < 0.01, String(r.sum.apdex));
  const s = storage.searchTx('u-app', from - 1, now, { min: 0, limit: 10, sort: 'slow' });
  assert.equal(s.total, 40000);
  assert.equal(Math.round(s.rows ? s.rows[0].elapsed ?? s.rows[0][2] : 5000), 5000);
  const p = storage.p95s('u-app', from - 1, now, 40000);
  assert.equal(p.get('GET /a'), 50);
});

test('OpenTelemetry: 안쪽 구간이 먼저 와도 요청이 하나로 묶인다', () => {
  const got = [];
  const o = require('../../collector/ingest/otel')({ ingest: (m) => got.push(...m.tx.map((t) => ({ ...t, app: m.agent }))), waitMs: 50 });
  const T = 'a'.repeat(32), ns = (ms) => String(BigInt(Date.now() + ms) * 1000000n);
  const span = (id, parent, name, kind, a, b) => ({ traceId: T, spanId: id.repeat(16), parentSpanId: parent ? parent.repeat(16) : undefined, name, kind, startTimeUnixNano: ns(a), endTimeUnixNano: ns(b), attributes: kind === 3 ? [{ key: 'db.system', value: { stringValue: 'mysql' } }, { key: 'db.statement', value: { stringValue: 'SELECT 1' } }] : [] });
  const send = (...spans) => o.traces({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'otel-a' } }] }, scopeSpans: [{ spans }] }] });
  send(span('3', '2', 'q', 3, -80, -70)); // SQL
  send(span('2', '1', 'work', 1, -90, -60)); // 안쪽 일
  assert.equal(got.length, 0, '부모가 오기 전에는 요청으로 세지 않는다');
  send(span('1', null, 'GET /x', 2, -100, -50));
  assert.equal(got.length, 1, JSON.stringify(got.map((g) => g.service)));
  assert.equal(got[0].sqlCount, 1, '먼저 온 SQL 이 요청 안에 들어 있다');
  send(span('4', '1', 'after', 1, -45, -40)); // 요청이 끝난 뒤에 이어서 한 일
  assert.equal(got.length, 1, '새 요청으로 세지 않는다');
  send({ ...span('6', '5', 'lost', 1, -30, -20), traceId: 'b'.repeat(32) }); // 부모가 끝내 오지 않는 것
  o.late(Date.now() + 1000);
  assert.equal(got.length, 2, '기다리다 부모가 없으면 그것만으로 남긴다');
});

test('OpenTelemetry: Redis · MongoDB · 메시지 큐는 이름만 남기고 값은 버린다', () => {
  const got = [];
  const o = require('../../collector/ingest/otel')({ ingest: (m) => got.push(...m.tx), waitMs: 50 });
  const now = Date.now(), ns = (t) => String(BigInt(t) * 1000000n), at = (o2) => Object.entries(o2).map(([key, v]) => ({ key, value: typeof v === 'number' ? { intValue: String(v) } : { stringValue: v } }));
  let n = 1;
  const span = (name, kind, attrs, parent = '1') => ({ traceId: 'c'.repeat(32), spanId: String(++n).padStart(16, '0'), parentSpanId: parent.padStart(16, '0'), name, kind, startTimeUnixNano: ns(now - 50), endTimeUnixNano: ns(now - 40), attributes: at(attrs) });
  const root = { ...span('POST /order', 2, { 'http.request.method': 'POST' }), spanId: '1'.padStart(16, '0'), parentSpanId: undefined, startTimeUnixNano: ns(now - 100), endTimeUnixNano: ns(now) };
  o.traces({ resourceSpans: [{ resource: { attributes: at({ 'service.name': 'shop' }) }, scopeSpans: [{ spans: [root,
    span('SET', 3, { 'db.system': 'redis', 'db.statement': 'SET user:1042 비밀값', 'server.address': 'cache', 'server.port': 6379 }),
    span('find users', 3, { 'db.system': 'mongodb', 'db.operation': 'find', 'db.name': 'shop', 'db.mongodb.collection': 'users', 'db.statement': '{"mail":"비밀값"}', 'net.peer.name': 'mongo' }),
    span('orders send', 4, { 'messaging.system': 'kafka', 'messaging.destination.name': 'orders' }),
    span('mail send', 4, { 'messaging.system': 'rabbitmq', 'messaging.destination.name': 'mail', 'server.address': 'mq' }),
  ] }] }] });
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].steps.map((s) => [s.t, s.kind, s.name, s.target]).sort((a, b) => (a[1] < b[1] ? -1 : 1)), [
    ['api', 'kafka', 'Kafka 보내기 orders', 'kafka'], ['api', 'mongodb', 'MongoDB find shop.users', 'mongo'], ['api', 'rabbitmq', 'RabbitMQ 보내기 mail', 'mq'], ['api', 'redis', 'Redis SET user:?', 'cache:6379']]);
  assert.ok(!JSON.stringify(got).includes('비밀값'));
});

test('OpenTelemetry 지표: 여러 대의 누적값을 섞지 않고, 늘어난 양만 보내는 방식도 맞게 센다', () => {
  const o = require('../../collector/ingest/otel-more')({ storage, logs: { ingest() {} }, touch() {}, txOf: () => null });
  const now = Date.now(), ns = (t) => String(BigInt(t) * 1000000n);
  const send = (inst, t, v, over = {}) => o.metricsIn ? o.metricsIn(body(inst, t, v, over)) : o.metrics(body(inst, t, v, over));
  const body = (inst, t, v, { temporality = 2, start = now - 600000, name = 'reqs' } = {}) => ({ resourceMetrics: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'm-app' } }, { key: 'service.instance.id', value: { stringValue: inst } }] },
    scopeMetrics: [{ metrics: [{ name, unit: '1', sum: { isMonotonic: true, aggregationTemporality: temporality, dataPoints: [{ startTimeUnixNano: ns(start), timeUnixNano: ns(t), asInt: String(v) }] } }] }] }] });
  // 두 대가 각각 1초에 10건 · 30건
  for (let i = 0; i < 4; i++) { send('A', now - 40000 + i * 10000, 1000 + i * 100); send('B', now - 40000 + i * 10000, 900000 + i * 300); }
  const rows = storage.db.prepare("SELECT inst, v FROM otel_metric WHERE name = 'm-app' AND metric = 'reqs'").all();
  assert.deepEqual([...new Set(rows.map((r) => `${r.inst}:${Math.round(r.v)}`))].sort(), ['A:10', 'B:30']);
  send('A', now - 10000, 50, { temporality: 1, start: now - 20000, name: 'delta' });
  assert.equal(Math.round(storage.db.prepare("SELECT v FROM otel_metric WHERE metric = 'delta'").get().v), 5, '10초 동안 50건 = 초당 5건');
});

test('메일: 받는 사람 한 명의 주소가 틀려도 나머지에게는 보낸다', async () => {
  const got = [];
  const s = net.createServer((k) => {
    let data = false; k.write('220 hi\r\n');
    k.on('error', () => {});
    k.on('data', (b) => { for (const l of b.toString().split('\r\n').filter(Boolean)) {
      if (data) { if (l === '.') { data = false; k.write('250 ok\r\n'); } continue; }
      if (/^DATA/.test(l)) { data = true; k.write('354 go\r\n'); } else if (/^RCPT TO:<bad/.test(l)) k.write('550 no such user\r\n');
      else { if (/^RCPT/.test(l)) got.push(l); if (/^QUIT/.test(l)) k.end('221 bye\r\n'); else k.write('250 ok\r\n'); }
    } });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { sendMail } = require('../../collector/alert/mailer');
  const m = { host: '127.0.0.1', port: s.address().port, secure: 'none', from: 'w@example.com' };
  const r = await sendMail({ ...m, to: 'bad@example.com, good@example.com' }, '제목', '내용');
  assert.equal(r.ok, true, JSON.stringify(r)); assert.match(r.refused, /bad@example.com/); assert.equal(got.length, 1);
  const z = await sendMail({ ...m, to: 'bad@example.com' }, '제목', '내용');
  assert.equal(z.ok, false); assert.match(z.error, /거부/);
  s.close();
});

test('알림 메일의 단추는 그 알림이 난 대상의, 알림이 난 때의 화면을 연다', () => {
  const { buildMail } = require('../../collector/alert/mail-template');
  const t = Date.now() - 3600000;
  const m = buildMail([{ level: 'critical', title: '응답시간 지연', detail: '평균 3초', target: { kind: 'app', name: '주문 서비스' }, t }], { dashUrl: 'http://mon.test:7700' });
  const s = JSON.stringify(m);
  assert.ok(s.includes('http://mon.test:7700/#/app/' + encodeURIComponent('주문 서비스') + '/dash?at=' + t), s.slice(0, 300));
});
