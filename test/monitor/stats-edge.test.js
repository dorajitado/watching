// 기간의 양 끝이 1분 · 5분 칸의 중간에 걸칠 때: 칸을 통째로 세고, 실제로 센 때(span)를 알리고, 그 시간으로 나눈다 (통계 · 호출 관계도 · 에러 화면의 분모)
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, tx } = require('../helper');

const MIN = 60000, step = (t, name, target, err) => ({ t, name, target, off: 1, el: 5, err: err || null });
const at = (end, more) => tx({ start: end - 10, end, elapsed: 10, ip: '10.0.0.9', steps: [step('api', 'GET /rates', 'pay.example.com'), step('sql', 'SELECT 1', 'shop@db')], ...more });

test('센 것은 알려 준 때(span)에 보낸 것과 한 건도 다르지 않고, 초당 건수는 부풀지 않는다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const base = Math.floor(Date.now() / (5 * MIN)) * 5 * MIN - 10 * MIN, list = [];
  for (let s = 0; s < 360; s += 2) list.push(at(base + s * 1000 + 500, { service: s % 20 ? 'GET /a' : 'GET /bad', error: s % 20 ? null : 'boom' }));
  await c.ingest({ type: 'app', agent: 'shop', now: Date.now(), active: [], tx: list });
  const sent = (a, b) => list.filter((x) => x.end >= a && x.end < b).length;
  for (const [a, b] of [[90, 150], [95, 105], [30, 330], [0, 60], [60, 120]]) {
    const from = base + a * 1000, to = base + b * 1000, get = async (p) => (await c.get(`/api/app/shop/${p}?from=${from}&to=${to}`)).json;
    const d = await get('stats'), m = await get('map'), e = await get('errors'), { m: m1, m5 } = d.span, label = `${a}~${b}`;
    assert.ok(m1.from <= from && m1.to >= to && m1.to - m1.from <= Math.ceil((b - a) / 60 + 1) * MIN, label);
    assert.equal(m1.wide, a % 60 > 0 || b % 60 > 0, `넓혀 셌으면 알린다 ${label}`);
    assert.equal(d.total, sent(from, to));
    assert.deepEqual([d.apis[0].count, d.sqls[0].count, d.callers.reduce((n, x) => n + x.count, 0)], Array(3).fill(sent(m1.from, m1.to)), label);
    assert.deepEqual([d.ipReqs, d.ips[0].count], Array(2).fill(sent(m5.from, m5.to)), label);
    assert.deepEqual(m.span, m1);
    assert.ok(Math.abs(m.edges.find((x) => x.to === 'shop').perSec - 0.5) < 0.001, `초당 ${label}`);
    for (const s of e.services) assert.equal(s.all, s.n, `항상 실패하는 기능은 100% ${label}`);
  }
});

test('1분 안에서 요청이 고르지 않아도 줄마다 실제로 있었던 값만 나온다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const base = Math.floor(Date.now() / (5 * MIN)) * 5 * MIN - 10 * MIN, one = (s, svc, error) => at(base + s * 1000, { service: svc, error, steps: [step('sql', 'SELECT ' + svc, 'shop@db', error)] });
  const list = [...Array.from({ length: 400 }, (_, i) => one(60 + i / 20, '/big', null)), ...Array.from({ length: 50 }, (_, i) => one(90 + i / 10, '/rare', 'boom'))];
  await c.ingest({ type: 'app', agent: 'shop', now: Date.now(), active: [], tx: list });
  const d = (await c.get(`/api/app/shop/stats?from=${base + 85000}&to=${base + 110000}`)).json, sql = (n) => { const x = d.sqls.find((s) => s.sql === 'SELECT ' + n); return [x.count, x.errors]; };
  assert.deepEqual([d.total, d.span.m.wide, sql('/rare'), sql('/big')], [50, true, [50, 50], [400, 0]]);
});

test('끝이 칸의 경계면 다음 칸의 것은 들어오지 않는다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const base = Math.floor(Date.now() / (5 * MIN)) * 5 * MIN - 10 * MIN;
  await c.ingest({ type: 'app', agent: 'shop', now: Date.now(), active: [], tx: [at(base + 65000)] });
  const d = (await c.get(`/api/app/shop/stats?from=${base}&to=${base + 60000}`)).json, m = (await c.get(`/api/app/shop/map?from=${base}&to=${base + 60000}`)).json;
  assert.deepEqual([d.total, d.apis.length, d.sqls.length, d.callers.length, m.edges.length], [0, 0, 0, 0, 0]);
});

test('몰림 막기: 막은 요청의 합계 · 기능별 · 시간대별이 같다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const from = Date.now() - 20000;
  await c.ingest({ type: 'app', agent: 'shop', now: Date.now(), active: [], tx: [at(Date.now() - 19000)], ctl: 0, blocked: { 'GET /a': 70, 'GET /b': 30 } });
  const d = (await c.get(`/api/app/shop/control?from=${from}&to=${Date.now()}`)).json, sum = (l) => l.reduce((n, x) => n + x.n, 0);
  assert.deepEqual([sum(d.blocked), sum(d.byService)], [100, 100]);
});

test('모두 실패한 URL 의 응답시간은 0ms 가 아니라 없음이다 (보고서 · 기록)', async (t) => {
  const c = await start(); t.after(() => c.stop());
  await c.post('/api/urls', { name: 'dead', url: 'http://127.0.0.1:1/', interval: 10 });
  const { until } = require('../helper');
  await until(async () => (await c.get(`/api/url-checks?name=dead&from=0&to=${Date.now() + 1000}`)).json.list.length > 0, 15000, 500);
  const u = (await c.get(`/api/report?from=${Date.now() - 600000}&to=${Date.now()}`)).json.urls.find((x) => x.name === 'dead');
  assert.deepEqual([u.ms, u.mx, u.up], [null, null, 0]);
});

test('디스크: 남은 양이 이상한 값이면 전체 크기로 세고, 거짓 알림을 내지 않는다', () => {
  const C = require('../../collector/core/clean'), pct = require('../../collector/core/disk');
  for (const avail of [-5, 1e300, 'abc', null, undefined, NaN]) assert.equal(pct(C.shapeServer({ disks: [{ name: '/', total: 1000, used: 500, avail }] }).disks[0]), 50, String(avail));
  assert.equal(pct({ total: 1000, used: 900, avail: 50 }).toFixed(2), '94.74');
  assert.equal(pct({ total: 1000, used: 1000, avail: 0 }), 100);
});

test('예방 점검: 사용률을 세는 법이 바뀐 것을 디스크가 차오르는 것으로 말하지 않는다. 정말 늘면 말한다', async (t) => {
  const { sample } = require('../helper'), DAY = 86400000, c = await start(); t.after(() => c.stop());
  const now = Date.now(), old = { name: '/', total: 100e9, used: 88e9 }, neu = { ...old, avail: 7e9 };
  for (const n of ['flat', 'grow']) await c.ingest(sample(n, { disks: [old] }));
  await c.stop({ keep: true }); const db = c.db(false);
  const put = db.prepare(`INSERT INTO server_roll (name, t, cpu, mem, rx, tx, n, mins, disk) VALUES (?, ?, 1, 1, 0, 0, 300, 5, ?)`);
  for (let h = 160; h > 0; h -= 2) { put.run('flat', now - h * 3600000, h > 72 ? 88 : 92.6); put.run('grow', now - h * 3600000, 92.6 - h / 24); }
  db.prepare("UPDATE targets SET first = ? WHERE name IN ('flat', 'grow')").run(now - 8 * DAY); db.prepare("INSERT OR REPLACE INTO settings (key, json) VALUES ('diskBase', ?)").run(JSON.stringify({ flat: now - 72 * 3600000, grow: now - 9 * DAY })); db.close(); await c.boot();
  for (const n of ['flat', 'grow']) await c.ingest(sample(n, { disks: [neu] }));
  const text = JSON.stringify((await c.get('/api/checkup')).json), of = (n) => (new RegExp(`"name":"${n}"[^]*?디스크[^]*?"detail":"([^"]*)`).exec(text) || [])[0] || text.slice(0, 1500);
  const r = (await c.get('/api/checkup')).json, items = JSON.stringify(r).split('"level"').filter((x) => /디스크/.test(x));
  assert.ok(items.some((x) => /flat/.test(x)) && items.some((x) => /grow/.test(x)), of('flat'));
  const rep = (await c.get(`/api/report?kind=server&from=${now - 7 * DAY}&to=${Date.now()}`)).json, row = (n) => JSON.stringify(rep).split('"go":["server","' + n + '"]')[1].split('"go":["server"')[0];
  assert.match(row('flat'), /세는 법이 바뀌어/); assert.match(row('grow'), /"\+\d\.\d%p"/);
  const past = async (n, from, to) => JSON.stringify((await c.get(`/api/report?kind=server&from=${from}&to=${to}`)).json).split('"go":["server","' + n + '"]')[1].split('"go":["server"')[0], H = 3600000;
  assert.match(await past('flat', now - 150 * H, now - 100 * H), /그대로/, '바꾸기 전끼리는 견준다'); assert.match(await past('flat', now - 60 * H, now), /그대로/, '바꾼 뒤끼리도');
  for (const x of items) { if (/flat/.test(x)) assert.doesNotMatch(x, /가득 찹니다/); if (/"grow"/.test(x)) assert.match(x, /가득 찹니다/); }
});

test('에이전트가 남은 양을 보내기 시작한 때를 기억한다', async (t) => {
  const { sample } = require('../helper'), c = await start(); t.after(() => c.stop()), a = Date.now();
  await c.ingest(sample('sv', {})); await c.ingest(sample('sv', { disks: [{ name: '/', total: 100, used: 88, avail: 7 }] })); await c.restart();
  await c.ingest(sample('sv', { disks: [{ name: '/', total: 100, used: 88, avail: 7 }] }));
  const db = c.db(), v = JSON.parse(db.prepare("SELECT json FROM settings WHERE key = 'diskBase'").get().json); db.close();
  assert.ok(v.sv >= a && v.sv < Date.now() - 500);
});

test('6시간보다 긴 기간의 에러 화면: 분모도 요청 기록이 남아 있는 동안만 센다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const now = Math.floor(Date.now() / MIN) * MIN - MIN, list = Array.from({ length: 100 }, (_, i) => at(now - i * 100, { error: i % 5 ? null : 'boom' }));
  await c.ingest({ type: 'app', agent: 'shop', now: Date.now(), active: [], tx: list });
  await c.stop({ keep: true }); const db = c.db(false); db.prepare("INSERT INTO svc_stats (name, minute, service, n, total, mx, err, sql_t, api_t) SELECT name, ?, service, 300, 3000, 10, 60, 0, 0 FROM svc_stats LIMIT 1").run(now - 480 * MIN); db.close(); await c.boot();
  const q = `from=${now - 500 * MIN}&to=${now + MIN}`, d = (await c.get('/api/app/shop/stats?' + q)).json, e = (await c.get('/api/app/shop/errors?' + q)).json;
  assert.deepEqual([d.total, d.seen, d.errors[0].count, e.services[0].n, e.services[0].all], [400, 100, 20, 20, 100]);
});

test('에러 화면이 말하는 시작 시각은 실제로 센 가장 앞의 기록과 맞는다 (지우기가 몇 분 늦어도, 기록이 모두 지워졌어도)', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const now = Date.now(), H6 = 360 * MIN, late = now - H6 - 5 * MIN;
  await c.ingest({ type: 'app', agent: 'shop', now, active: [], tx: [at(now - 10 * MIN), at(now - 9 * MIN)] });
  await new Promise((r) => setTimeout(r, 1500)); const db = c.db(false); db.exec('PRAGMA busy_timeout = 3000'); assert.equal(Number(db.prepare('UPDATE tx SET t_end = ? WHERE t_end = (SELECT min(t_end) FROM tx)').run(late).changes), 1); db.close(); // 켜면서 지우므로 켜 둔 채로 고친다
  const get = async (a, b) => (await c.get(`/api/app/shop/stats?from=${a}&to=${b}`)).json;
  assert.ok((await get(now - 2 * H6, now)).txFrom <= late, '남아 있는 첫 기록부터');
  const gone = await get(now - 3 * H6, now - 2 * H6); assert.ok(gone.txFrom >= gone.to, '모두 지워진 기간');
});
