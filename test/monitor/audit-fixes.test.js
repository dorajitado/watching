// 화면 점검에서 나온 것들: 알림 기준 · 알림 글 · 보고서가 실제로 들어온 양과 같은지 본다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { start, sleep, until, tx, sample } = require('../helper');

let c, mw, page = '';
const db = (agent, over = {}) => c.ingest({ type: 'db', agent, host: 'box', engine: 'mysql', version: 'MySQL 8', dbname: 'points', dbhost: '127.0.0.1', m: { conn: 5, maxConn: 100, tps: 1, qps: 1, hit: 99, size: 1e6 }, sessions: [], limits: [], ...over });
const firing = async (key) => (await c.get('/api/firing')).json.firing.find((f) => f.key === key);
before(async () => {
  c = await start({ env: { WATCHING_JOB_MIN_MS: '1000' } });
  mw = http.createServer((q, r) => r.end(page)); await new Promise((r) => mw.listen(0, '127.0.0.1', r));
});
after(async () => { mw.close(); await c.stop(); });
const rules = async (fn) => { const x = (await c.get('/api/settings')).json.rules; fn(x); const s = await c.post('/api/settings', { rules: x }); assert.equal(s.status, 200, s.text); };

test('DB 알림 기준을 바꾸면 그 값으로 울리고, 대상마다 따로 정할 수 있고, 끄면 울리지 않는다', async () => {
  await rules((r) => { r.db.conn = { on: true, value: 50, for: 0 }; r.db.lock = { on: true, value: 3, for: 0 }; r.overrides = { 'db:b': { conn: { on: true, value: 70, for: 0 } }, 'db:off': { down: { on: false, value: 0 } } }; });
  const ss = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 2, state: 'lock', runMs: 10, sql: 'x', blockedBy: [1] }));
  for (const n of ['a', 'b']) await db(n, { m: { conn: 60, maxConn: 100 }, sessions: ss(2) });
  assert.ok(await firing('db:a:conn'), '기준 50% 에서 60%'); assert.match((await firing('db:a:conn')).detail, /기준 50%/);
  assert.ok(!(await firing('db:b:conn')), '따로 정한 70% 에서 60%'); assert.ok(!(await firing('db:a:lock')), '기준 3개에서 2개');
  await db('a', { m: { conn: 60, maxConn: 100 }, sessions: ss(3) }); assert.ok(await firing('db:a:lock'), '기준 3개에서 3개');
  await db('off', { down: 'refused' }); assert.ok(!(await firing('db:off:down')), '끈 알림'); await db('a', { down: 'refused' }); assert.ok(await firing('db:a:down'));
  const base = Object.fromEntries((await c.get('/api/db/b/conf')).json.base.map((x) => [x.k, x]));
  assert.deepEqual([base.conn.value, base.conn.own, base.lock.value, base.lock.own], [70, true, 3, false]);
  await rules((r) => { r.db.lock.value = 0; }); assert.equal((await c.get('/api/settings')).json.rules.db.lock.value, 1, '0개는 늘 울리므로 1개로');
});

test('꺼진 문장 통계 · DB 자신의 작업 · 실행 중인 수', async () => {
  await db('m', { stats: { tables: [], unused: [], stmts: [], stmtState: 'off', notes: [] }, sessions: [{ id: 1, state: 'active', runMs: 90000, sql: 'x', blockedBy: [], own: true }, { id: 2, state: 'active', runMs: 1500, sql: 'y', blockedBy: [] }, { id: 3, state: 'lock', runMs: 20, sql: 'z', blockedBy: [2] }] });
  const v = (await c.get('/api/db/m')).json, s = (await c.snapshot()).dbs.m.last;
  assert.equal(v.stats.stmtState, 'off'); assert.equal(v.last.sessions.find((x) => x.id === 1).own, true);
  assert.deepEqual([s.longest, s.active, s.waiting], [1500, 3, 1]);
});

test('에러율 알림: 기능의 실패 건수는 함께 적힌 전체 실패 건수보다 많지 않고, 보낸 것과 같다', async () => {
  await rules((r) => { r.app.errRate = { on: true, value: 5, for: 0 }; });
  const sent = [];
  for (let i = 0; i < 16; i++) { const list = Array.from({ length: 10 }, (_, k) => tx({ service: k < 7 ? 'GET /bad' : 'GET /ok', error: k < 7 ? 'boom' : null })); sent.push(...list); await c.ingest({ type: 'app', agent: 'shop', tx: list }); await sleep(1000); }
  const ev = await c.waitEvent((e) => /에러율/.test(e.title) && /shop/.test(e.target.name)); console.log('#', ev.detail);
  const all = [...ev.detail.matchAll(/(\d+)건/g)].map((m) => Number(m[1])), part = Number(/가장 많은 곳: GET \/bad \((\d+)건 실패\)/.exec((await firing(ev.key || 'x') || ev).detail)[1]);
  assert.ok(all.includes(part) && Math.max(...all) >= part); const d = /(\d+)건 중 (\d+)건/.exec(ev.detail); if (d) assert.equal(part, Number(d[2]));
  assert.ok(part <= sent.filter((x) => x.error).length);
});

test('정기 작업의 해소 글: 때가 비거나 지난 때를 적지 않는다', async () => {
  const tk = (await c.post('/api/jobs', { name: 'never', mode: 'every', every: 1, grace: 1 })).json;
  assert.ok(await c.waitEvent((e) => e.title === '정기 작업이 돌지 않음' && e.target.name === 'never', 15000));
  await fetch(`${c.base}/job/${tk.token}/start`, { method: 'POST' });
  const ev = await c.waitEvent((e) => e.title === '정기 작업이 돌지 않음 해소'); console.log('#', ev.detail);
  assert.match(ev.detail, /^\S.*\d\d:\d\d 에 다시 시작했습니다/);
});

test('에이전트 관리: 화면과 같은 기준으로 끊김을 말한다', { timeout: 60000 }, async () => {
  await rules((r) => { r.silent.value = 15; }); await c.ingest(sample('sv')); await sleep(1000);
  const live = async () => { const a = (await c.get('/api/agents')).json.agents; return JSON.stringify(a.find((x) => x.name === 'sv' || x.agent === 'sv')); };
  const first = await live(); await sleep(17000); const then = await live(); console.log('#', first, then);
  assert.match(first, /"alive":true|"on":true|"live":true/); assert.match(then, /"alive":false|"on":false|"live":false/);
});

test('Docker: 값은 왔는데 이름이 비어 있으면 그 까닭을 말한다', async () => {
  const id = 'a'.repeat(64), url = `http://127.0.0.1:${mw.address().port}/metrics`, go = async (p) => { page = p; return (await c.post('/api/mw-test', { tpl: 'docker', url })).json; };
  let r = await go(`# TYPE container_last_seen gauge\ncontainer_last_seen{id="/system.slice/docker.service",name=""} 1\ncontainer_last_seen{id="/system.slice/docker-${id}.scope",image="",name=""} 1\nmachine_cpu_cores 4\n`);
  assert.match(r.error, /컨테이너 1개의 값은 왔지만 이름이 비어/); assert.doesNotMatch(r.error, /꺼져 있거나/);
  r = await go('# TYPE container_last_seen gauge\ncontainer_last_seen{id="/",name=""} 1\nmachine_cpu_cores 4\n'); assert.match(r.error, /실행 중인 Docker 컨테이너가 보이지 않습니다/);
});

test('종합 보고서: 다른 종류와 기록이 없는 대상도 센다', async () => {
  page = 'Active connections: 1 \nserver accepts handled requests\n 10 10 20 \nReading: 0 Writing: 1 Waiting: 0 \n';
  await c.post('/api/mw', { name: 'ng', tpl: 'nginx', url: `http://127.0.0.1:${mw.address().port}/stub_status` });
  await c.post('/api/mw', { name: 'dead', tpl: 'nginx', url: 'http://127.0.0.1:9/stub_status' });
  await c.ingest({ type: 'snmp', agent: 'sw', host: '1.1.1.1', ifs: [{ i: 1, name: 'p1', up: true, inBps: 1000, outBps: 2000, errs: 0 }] });
  await sleep(3000);
  const to = Date.now() + 1000, q = `from=${to - 3600000}&to=${to}`, r = (await c.get(`/api/report?kind=all&${q}`)).json, by = Object.fromEntries(r.more.map((m) => [m.kind, m]));
  console.log('#', JSON.stringify([r.more.map((m) => [m.kind, m.n]), r.silent, r.verdict]));
  assert.equal(by.mw.n, 2); assert.equal(by.net.n, 1); const own = (await c.get(`/api/report?kind=mw&${q}`)).json.sections.find((x) => x.type === 'table'); assert.deepEqual(by.mw.rows.map((x) => x[0].v), own.rows.map((x) => x[0].v));
  assert.equal(r.verdict.ok, false); assert.ok(r.verdict.worst.some((w) => /dead/.test(w)), r.verdict.worst.join());
  const snap = await c.snapshot(); const reg = ['servers', 'apps', 'dbs', 'nets', 'mws', 'jobs'].reduce((a, k) => a + Object.keys(snap[k] || {}).length, 0);
  assert.equal(r.servers.length + r.apps.length + r.dbs.length + r.urls.length + r.more.reduce((a, m) => a + m.n, 0) + r.silent.length, reg, '등록된 대상이 모두 어딘가에 있다');
  assert.equal(snap.mws.ng.noCodes, true); assert.ok(snap.mws.ng.charts.length > 1);
  const b = (await c.post('/api/dashboards', { boards: [{ name: 'x', widgets: [{ kind: 'mw', name: 'ng', metric: 'req' }, { kind: 'mw', name: 'ng', metric: '$.x' }] }] })).json.boards[0]; assert.deepEqual(b.widgets.map((w) => w.metric), ['req']);
});
