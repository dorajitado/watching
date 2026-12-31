// 로그 찾기: 항목(status:500, ms>=1000), 여러 대상, 앞뒤 줄, 항목별로 많은 값, 보관 기간, 줄에 적힌 시각
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const { start, sample } = require('../helper');
const F = require('../../collector/ingest/logfields');
let c;
before(async () => { c = await start(); }); after(async () => { await c.stop(); });
const send = (type, agent, lines) => c.ingest({ type: 'log', agent, ...(type === 'app' ? { app: true } : {}), lines });
const q = async (kind, name, o, who) => (await c.get('/api/logs?' + new URLSearchParams({ kind, name, ...o }), who)).json;

test('항목 읽기: JSON · 이름=값 · 접속 기록', () => {
  assert.deepEqual({ ...F.fieldsOf('10.0.0.1 - kim [31/Dec/2026:16:00:00 +0900] "GET /order?id=1 HTTP/1.1" 500 1234 "-" "curl/8"') }, { ip: '10.0.0.1', user: 'kim', method: 'GET', path: '/order', status: 500, bytes: 1234, agent: 'curl/8' });
  assert.deepEqual({ ...F.fieldsOf('INFO {"http":{"status":404},"user":"lee","ok":true}') }, { 'http.status': 404, user: 'lee', ok: 'true' });
  assert.deepEqual({ ...F.fieldsOf('done user_id=17 msg="hello there" ms=1500.5 __proto__=x') }, { user_id: 17, msg: 'hello there', ms: 1500.5, ['__proto__']: 'x' });
  assert.equal(F.term('http://a.b/c'), null, '주소는 항목이 아니다'); assert.equal(F.term('12:30:00'), null, '시각은 항목이 아니다'); assert.equal(F.term('ms>=빠름'), null);
  assert.ok(F.match('{"http":{"status":404}}', F.term('status>=400')));
});

test('항목으로 찾고, 많은 값을 세고, 앞뒤 줄을 본다', async () => {
  await c.ingest(sample('web-1')); await c.ingest(sample('web-2'));
  const now = Date.now(), L = (i, msg, src = '/a.log') => ({ t: now - 60000 + i * 100, src, lv: 'info', msg });
  await send('server', 'web-1', [...Array(30)].map((_, i) => L(i, `10.0.0.${i % 3} - - [x] "GET /p${i % 2} HTTP/1.1" ${i % 10 === 0 ? 500 : 200} ${i * 100}`)).concat([L(31, 'status:500 이라고 적힌 줄'), L(32, 'other', '/b.log')]));
  await send('server', 'web-2', [L(1, 'job done ms=2000 user=kim'), L(2, 'job done ms=20 user=lee')]);
  assert.equal((await q('server', 'web-1', { q: 'status:500' })).total, 4, '값이 500 인 줄 3 + 그대로 적힌 줄 1');
  assert.equal((await q('server', 'web-1', { q: 'bytes>=2500' })).total, 5);
  assert.equal((await q('server', 'web-1', { q: '-status:200 -other' })).total, 4);
  assert.equal((await q('server', 'web-2', { q: 'ms>1000' })).total, 1);
  assert.equal((await q('server', 'web-2', { q: 'user:k*' })).total, 1);
  assert.equal((await q('server', 'web-2', { q: 'http://none' })).total, 0);
  const s = await q('server', 'web-1', { by: 'status' }); assert.deepEqual(s.top, [[200, 27], [500, 3]]); assert.equal(s.has, 30); assert.ok(s.num.max === 500);
  const r = await q('server', 'web-1', { q: 'status:500', limit: 1 }); assert.equal(r.rows.length, 1);
  const mid = (await q('server', 'web-1', { q: 'bytes:1500' })).rows[0];
  const a = (await c.get('/api/log-around?id=' + mid.id)).json; assert.equal(a.rows.length, 31, '같은 파일의 줄만'); assert.ok(a.rows.every((x) => x.src === '/a.log')); assert.ok(a.rows[0].id < mid.id && a.rows.at(-1).id > mid.id);
});

test('여러 대상에서 한 번에 찾는다. 볼 수 없는 대상의 것은 나오지 않는다', async () => {
  const all = await q('server', 'web-1', { scope: 'all', q: 'done' }); assert.equal(all.total, 2); assert.deepEqual(all.names.map((x) => [x.name, x.n]), [['web-2', 2]]);
  await c.post('/api/target-meta', { kind: 'server', name: 'web-1', group: '운영' });
  assert.equal((await q('server', 'web-1', { scope: 'group', q: 'done' })).total, 0);
  await c.post('/api/target-meta', { kind: 'server', name: 'web-2', group: '운영' });
  assert.equal((await q('server', 'web-1', { scope: 'group', q: 'done' })).total, 2);
  const part = await c.user('viewer', ['server:web-1']);
  assert.equal((await q('server', 'web-1', { scope: 'all', q: 'done' }, part)).total, 0);
  const id = all.rows[0].id; assert.equal((await c.get('/api/log-around?id=' + id, part)).status, 404);
  assert.equal((await q('server', 'web-1', { scope: 'all', targets: 'x' }, part)).total, 32, '넘겨준 targets 는 무시한다');
});

test('보관 기간: 화면에서 바꾸면 저장되고, 이상한 값은 범위 안으로 맞춘다', async () => {
  const k = async (keep) => (await c.post('/api/keep', { keep })).json.keep;
  assert.deepEqual(await k({ txHours: 48, days: 14, logDays: 7 }), { days: 14, txHours: 48, longDays: 400, logDays: 7, replayDays: 3, maxGB: 0 });
  assert.deepEqual(await k({ txHours: 9999, days: -1, logDays: 'x', replayDays: 999 }), { days: 14, txHours: 336, longDays: 400, logDays: 7, replayDays: 30, maxGB: 0 });
  assert.equal((await c.get('/api/storage')).json.keepTxHours, 336);
  const v = await c.user('viewer'); assert.equal((await c.post('/api/keep', { keep: { days: 1 } }, v)).status, 403);
});

test('서버 에이전트: 줄에 적힌 시각을 쓴다 (시간대가 있거나 없거나, 접속 기록, syslog)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wlog-')), file = path.join(dir, 'a.log'); fs.writeFileSync(file, 'old\n');
  const p = spawn(process.execPath, [path.join(__dirname, '..', '..', 'agent', 'server-agent.js')], { env: { ...process.env, WATCHING_URL: c.base, WATCHING_AGENT: 'log-sv', WATCHING_LOG_FILES: file, WATCHING_KEY: '' }, stdio: 'ignore' });
  try {
    const until = async (f) => { const t = Date.now(); for (;;) { const v = await f(); if (v || Date.now() - t > 15000) return v; await new Promise((r) => setTimeout(r, 200)); } };
    await until(async () => (await c.snapshot()).servers['log-sv']); await new Promise((r) => setTimeout(r, 2500));
    const at = Math.floor((Date.now() - 600000) / 1000) * 1000, d = new Date(at), z = (n) => String(n).padStart(2, '0');
    const loc = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`, M = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
    fs.appendFileSync(file, [`${d.toISOString()} iso`, `${loc},250 local`, `1.1.1.1 - - [${z(d.getUTCDate())}/${M[d.getUTCMonth()]}/${d.getUTCFullYear()}:${z(d.getUTCHours())}:${z(d.getUTCMinutes())}:${z(d.getUTCSeconds())} +0000] "GET / HTTP/1.1" 200 1`, `${M[d.getMonth()]} ${String(d.getDate()).padStart(2)} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())} host sshd: sys`, '1999-01-01 00:00:00 too old', 'no time'].join('\n') + '\n');
    const rows = await until(async () => { const r = (await q('server', 'log-sv', { from: at - 60000 })).rows; return r.length === 6 && r; });
    const t = Object.fromEntries(rows.map((r) => [r.msg.split(' ').at(-1), r.t]));
    assert.equal(t.iso, at); assert.equal(t.local, at + 250); assert.equal(t['1'], at); assert.equal(t.sys, at); assert.ok(Date.now() - t.old < 20000 && Date.now() - t.time < 20000);
  } finally { p.kill(); }
});
