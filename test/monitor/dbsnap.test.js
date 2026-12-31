// DB 의 지난 시점 다시 보기: 그 순간의 세션과 락을 남기고, 나중에 그대로 꺼내 볼 수 있는지 확인한다.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, sleep } = require('../helper');

let c;
after(async () => { if (c) await c.stop(); });
const ses = (id, state, over = {}) => ({ id, user: 'shop', app: 'api', client: '10.0.0.5', state, wait: '', runMs: 0, xactMs: 0, sql: 'SELECT ' + id, blockedBy: [], ...over });
const send = (sessions, over = {}, name = 'order-db') => c.ingest({ type: 'db', agent: name, engine: 'postgresql', version: '16', m: { conn: 9, maxConn: 100 }, sessions, ...over });
const snap = async (q, as, name = 'order-db') => (await c.get(`/api/db/${name}/snap?${new URLSearchParams(q)}`, as)).json;

test('락이 걸린 순간의 세션을 남기고, 풀린 뒤에도 누가 누구를 막았는지 그대로 돌려준다', async () => {
  c = await start();
  const t0 = Date.now();
  await send([ses(1, 'idle')]); await sleep(30);
  const long = 'UPDATE ' + 'x'.repeat(3000);
  await send([ses(1, 'idle-tx', { xactMs: 9000, sql: long }), ses(2, 'lock', { runMs: 4000, blockedBy: [1] }), ses(3, 'idle')]); await sleep(30);
  await send([ses(4, 'active', { runMs: 50 })]); await sleep(30);
  await send([ses(1, 'idle')]);
  const now = Date.now();
  const worst = await snap({ from: t0 - 1000, to: now });
  assert.equal(worst.waiting, 1);
  assert.deepEqual(worst.sessions.map((s) => [s.id, s.state, s.blockedBy]), [[1, 'idle-tx', []], [2, 'lock', [1]]]);
  assert.equal(worst.idle, 1);
  assert.equal(worst.sessions[0].sql.length, 500, '긴 SQL 은 잘라서 남긴다');
  // 앞뒤로 옮겨 다닌다
  const next = await snap({ at: worst.next });
  assert.deepEqual(next.sessions.map((s) => s.id), [4]);
  const prev = await snap({ at: worst.prev });
  assert.deepEqual([prev.sessions, prev.active, prev.lost], [[], 0, false]);
  const last = await snap({ at: now + 60000 });
  assert.equal(last.next, 0); assert.equal(last.t, (await snap({ at: next.next })).t);
  // 수집 서버를 다시 켜도 남아 있다
  await c.restart();
  assert.equal((await snap({ at: worst.t })).sessions.length, 2);
});

test('세션이 아주 많아도 남을 막고 있는 세션은 빠지지 않고, 기록이 없는 때와 잘못된 요청을 가린다', async () => {
  const many = Array.from({ length: 300 }, (_, i) => ses(100 + i, 'active', { runMs: 1000 + i }));
  await send([...many, ses(7, 'active', { runMs: 1 }), ses(8, 'lock', { blockedBy: [7] })], {}, 'big-db');
  const s = await snap({ at: Date.now() }, undefined, 'big-db');
  assert.equal(s.sessions.length, 100); assert.equal(s.more, 202);
  assert.deepEqual(s.sessions.slice(0, 2).map((x) => x.id), [7, 8]);
  assert.deepEqual(await snap({ at: 1000 }, undefined, 'none-db'), { t: 0 });
  assert.equal((await c.get('/api/db/big-db/snap')).status, 400);
  // 접속하지 못한 때
  await send([], { down: 'connection refused', m: {} }, 'big-db');
  assert.equal((await snap({ at: Date.now() }, undefined, 'big-db')).down, 1);
  // 그 DB 를 볼 권한이 없는 계정
  const other = await c.user('viewer', ['db:order-db']);
  assert.equal((await c.get('/api/db/big-db/snap?at=' + Date.now(), other)).status, 403);
  assert.equal((await c.get('/api/db/order-db/snap?at=' + Date.now(), other)).status, 200);
  // 대상을 지우면 세션 기록도 지워진다
  await sleep(1200);
  const n = () => { const db = c.db(); try { return db.prepare("SELECT count(*) AS n FROM db_snaps WHERE name = 'big-db'").get().n; } finally { db.close(); } };
  assert.ok(n() > 0);
  assert.equal((await c.del('/api/targets/db/big-db')).status, 200);
  await sleep(1200);
  assert.equal(n(), 0);
});

test('쉬고 있지만 남을 막고 있는 세션(커밋을 잊은 접속)은 쉬는 세션으로 묻히지 않는다', async () => {
  await send([ses(21, 'idle'), ses(22, 'lock', { runMs: 5000, blockedBy: [21] }), ses(23, 'idle')], {}, 'forgot-db');
  const s = await snap({ at: Date.now() }, undefined, 'forgot-db');
  assert.deepEqual(s.sessions.map((x) => x.id).sort(), [21, 22]);
  assert.equal(s.idle, 1);
});
