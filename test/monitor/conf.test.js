// "설정" 탭: 저장된 값만, 비밀번호 없이, 볼 수 있는 대상만
const test = require('node:test'), assert = require('node:assert'), path = require('node:path'), fs = require('node:fs'), { spawn } = require('node:child_process');
const H = require('../helper');
let c;
test.before(async () => { c = await H.start(); });
test.after(() => c.stop());
const conf = async (kind, name) => (await c.get(`/api/${kind}/${encodeURIComponent(name)}/conf`)).json;
const app = (o = {}) => c.ingest({ type: 'app', agent: 'shop', host: 'h1', inst: 'h1:1', rel: '1.2.0', tx: [], rt: { heap: 1 }, agentV: 'abc1234', rtInfo: { lang: 'node', version: 'v22' }, ...o });

test('애플리케이션: 저장된 값과 그 대상에 걸리는 기준을 준다. 기준을 바꾸면 따라간다', async () => {
  await app();
  await c.post('/api/custom-rules', { add: { kind: 'app', target: 'shop', metric: 'avg', op: '>=', value: 900, name: '느림' } });
  await c.post('/api/custom-rules', { add: { kind: 'app', target: 'other', metric: 'avg', op: '>=', value: 100, name: '남의 것' } });
  let d = await conf('app', 'shop');
  assert.deepEqual(d.rel, ['1.2.0']); assert.equal(d.agents[0].host, 'h1'); assert.ok(d.first > 0); assert.equal(d.control, null);
  assert.deepEqual(d.rules.map((r) => r.name), ['느림']);
  const s = (await c.get('/api/settings')).json;
  s.rules.app.slow.value = 777; s.rules.silent.value = 44; s.rules.overrides['app:shop'] = { active: { on: false, value: 5, for: 0 } };
  assert.equal((await c.post('/api/settings', { rules: s.rules, ver: s.ver })).status, 200);
  assert.equal((await c.post('/api/control', { app: 'shop', on: true, max: 10 })).status, 200);
  d = await conf('app', 'shop');
  const of = (k) => { const r = d.base.find((x) => x.k === k); return [r.on, r.value, r.own]; };
  assert.deepEqual([of('slow'), of('silent'), of('active')], [[true, 777, false], [true, 44, false], [false, 5, true]]);
  assert.deepEqual([d.control.on, d.control.max], [true, 10]);
});
test('OpenTelemetry 앱에는 "데이터를 보내지 않음" 기준이 없다 (울리지 않는다)', async () => {
  await c.ingest({ type: 'app', agent: 'ot', otel: true, tx: [] });
  const d = await conf('app', 'ot');
  assert.deepEqual([d.base.map((r) => r.k), d.skew], [['errRate', 'slow'], 0]);
});
test('앞 버전으로 되돌리면 되돌린 버전이 나온다', async () => {
  for (const rel of ['1.0.0', '2.0.0']) await c.ingest({ type: 'app', agent: 'roll', rel, tx: [] });
  const db = new (require('node:sqlite').DatabaseSync)(fs.readdirSync(c.dir).filter((f) => f.endsWith('.db')).map((f) => path.join(c.dir, f))[0]);
  db.exec("UPDATE app_rel SET first = first - 90000, last = last - 60000 WHERE name = 'roll'; UPDATE app_rel SET last = last + 50000 WHERE name = 'roll' AND rel = '1.0.0'"); db.close();
  await c.restart();
  assert.deepEqual((await conf('app', 'roll')).rel, ['1.0.0']);
});
test('볼 수 있는 대상만 열리고, 바꾸는 길은 없다. 없는 대상은 404', async () => {
  const mine = await c.user('viewer', ['app:shop']), other = await c.user('viewer', ['app:zzz']);
  const st = async (p, as) => (await c.get(p, as)).status;
  assert.deepEqual([await st('/api/app/shop/conf', mine), await st('/api/app/shop/conf', other), await st('/api/db/any/conf', mine), await st('/api/app/shop/conf', null), await st('/api/app/none/conf')], [200, 403, 403, 401, 404]);
  assert.notEqual((await c.post('/api/app/shop/conf', {})).status, 200);
});
test('DB: 실제 에이전트가 주소 · 포트 · 계정을 보내고, 어떤 주소에서도 비밀번호는 보내지 않는다', async (t) => {
  try { require.resolve('mysql2'); require.resolve('pg'); } catch { return t.skip('mysql2 · pg 가 없다'); }
  const urls = { ok: 'mysql://mon%40a:hunt%40er2@127.0.0.1:1/shop?ssl={"rejectUnauthorized":false,"passphrase":"hunter3","key":"hunter4"}&password=hunter5',
    slash: 'postgres://mon:12/hunter6@127.0.0.1:1/shop', ques: 'postgres://mon:12?hunter6@127.0.0.1:1/shop', hash: 'postgres://mon:12#hunter6@127.0.0.1:1/shop', glue: 'postgres://mon:hunter7@127.0.0.1:1/shop', 'a/b': 'postgres://mon:hunter8@127.0.0.1:1/x' };
  const kid = spawn(process.execPath, [path.join(__dirname, '../../agent/db-agent.js')], { env: { ...process.env, WATCHING_URL: c.base, WATCHING_KEY: c.key, WATCHING_DBS: Object.entries(urls).map((e) => e.join('=')).join(',') }, stdio: 'ignore' });
  try {
    for (const n of ['ok', 'slash', 'ques', 'hash', 'glue']) {
      const r = await H.until(async () => { const x = await c.get(`/api/db/${n}/conf`); return x.json && x.json.db ? x : null; }, 8000);
      assert.ok(r, n);
      assert.ok(!/hunt|"port":12\b/.test(r.text + (await c.get(`/api/db/${n}`)).text), n + r.text);
      if (n === 'ok') assert.deepEqual([r.json.db.host, r.json.db.link], ['127.0.0.1', { port: 1, user: 'mon@a', db: 'shop', pw: true, opts: [['ssl', 'rejectUnauthorized=false']] }]);
      else assert.equal(r.json.db.link, null, n);
    }
  } finally { kid.kill(); }
});
test('DB: 접속 정보는 끊긴 뒤에도, 수집 서버를 다시 켜도 남고, 대상을 지우면 지워진다', async () => {
  const base = { type: 'db', agent: 'd2', engine: 'mysql', dbhost: 'db.local' };
  await c.ingest({ ...base, agentV: 'abc1234', host: 'h9', every: 5, slowMs: 2500, control: false, link: { port: 3306, user: 'mon', db: 'x@h:1/shop', pw: true, opts: [['ssl', '{"key":"hunter2"}'], ['token', 'hunter2'], ['encrypt', 'true']] } });
  await c.ingest({ type: 'db', agent: 'd2', engine: 'mysql', down: '꺼짐' });
  const want = (r) => { assert.deepEqual([r.json.db.host, r.json.db.link, r.json.db.slowMs, r.json.db.control, r.json.agents[0].host], ['db.local', { port: 3306, user: 'mon', db: '', pw: true, opts: [['encrypt', 'true']] }, 2500, false, 'h9']); assert.ok(!r.text.includes('hunter2')); };
  want(await c.get('/api/db/d2/conf'));
  await H.sleep(10500);
  await c.restart();
  want(await c.get('/api/db/d2/conf'));
  assert.equal((await c.del('/api/targets/db/d2')).status, 200);
  await c.ingest({ type: 'db', agent: 'd2', engine: 'mysql', down: '꺼짐' });
  const d = await conf('db', 'd2');
  assert.deepEqual([d.db.link, d.db.host], [null, '']);
});
test('DB: 옛 에이전트가 알려 주지 않은 값은 지어내지 않는다', async () => {
  await c.ingest({ type: 'db', agent: 'd3', engine: 'mysql', down: '꺼짐' });
  const d = (await conf('db', 'd3')).db;
  assert.deepEqual([d.link, d.every, d.slowMs, d.control, d.host], [null, 0, 0, null, '']);
});
test('DB 가 꺼진 채 수집 서버를 다시 켜도 저장된 값이 지워지지 않는다', async () => {
  const db = { type: 'db', agent: 'd4', engine: 'postgresql' }, want = (d) => assert.deepEqual([d.version, d.dbname, d.host, d.replica, d.slowMs], ['PostgreSQL 16', 'x', 'db.local', true, 2500]);
  await c.ingest({ ...db, dbhost: 'db.local', version: 'PostgreSQL 16', dbname: 'x', slowMs: 2500, repl: { role: 'replica' } });
  await H.sleep(10500);
  await c.restart();
  await c.ingest({ ...db, down: '꺼짐' });
  want((await conf('db', 'd4')).db);
  await H.sleep(10500);
  await c.restart();
  want((await conf('db', 'd4')).db);
});
test('지웠다가 다시 추가한 대상에 옛 값이 나오지 않는다', async () => {
  await c.ingest({ type: 'app', agent: 're', rel: '9.9', tx: [] });
  await c.ingest({ type: 'db', agent: 're', engine: 'mysql', agentV: 'old1234', host: 'oldhost', down: 'x' });
  await c.del('/api/targets/app/re'); await c.del('/api/targets/db/re');
  await c.ingest({ type: 'app', agent: 're', tx: [] });
  await c.ingest({ type: 'db', agent: 're', engine: 'mysql', down: 'x' });
  assert.deepEqual((await conf('app', 're')).rel, []);
  assert.ok(!(await conf('db', 're')).agents.some((a) => a.v || a.host));
});
test('꺼져 있는 동안 주소를 다른 DB 로 바꾸면 앞 DB 의 값을 이어 쓰지 않는다 (수집 서버를 다시 켜도)', async () => {
  const L = (o = {}) => ({ port: 1, user: 'u', db: 'x', pw: true, opts: [], ...o }), base = { type: 'db', engine: 'mssql', dbhost: 'a', slowMs: 1000, every: 5, control: true, link: L() };
  const moves = { same: {}, host: { dbhost: 'b' }, port: { link: L({ port: 2 }) }, engine: { engine: 'mysql' }, inst: { link: L({ opts: [['instanceName', 'I2']] }) }, dbn: { link: L({ db: '' }) }, unread: { dbhost: '', link: null } };
  const look = async (when) => { for (const k of Object.keys(moves)) { const d = (await conf('db', 'mv-' + k)).db; assert.deepEqual([d.version, d.dbname, d.replica], k === 'same' ? ['V1', 'olddb', true] : ['', '', false], `${k} ${when}`); if (k === 'unread') assert.deepEqual([d.host, d.link], ['', null]); } };
  const down = async () => { for (const [k, m] of Object.entries(moves)) await c.ingest({ ...base, agent: 'mv-' + k, ...m, down: 'x' }); };
  for (const k of Object.keys(moves)) await c.ingest({ ...base, agent: 'mv-' + k, version: 'V1', dbname: 'olddb', repl: { role: 'replica' } });
  await H.sleep(10500);
  await c.restart(); await down(); await look('다시 켠 뒤');
  for (const k of Object.keys(moves)) await c.ingest({ ...base, agent: 'mv-' + k, version: 'V1', dbname: 'olddb', repl: { role: 'replica' } });
  await down(); await down(); await look('켜진 채');
});
test('주소를 바꾼 DB 를 아직 못 봤으면 앞 DB 의 저장 공간 통계를 그 DB 의 것으로 치지 않는다 (수집 서버를 다시 켜도). 돌아오면 다시 나온다', async () => {
  const L = (port) => ({ port, user: 'u', db: 'x', pw: true, opts: [] }), base = { type: 'db', agent: 'sp', engine: 'mssql', dbhost: 'a', slowMs: 1000, every: 5 };
  const up = { ...base, link: L(1), version: 'V1', stats: { spaces: [{ name: 'f', kind: 'data', used: 1, max: 10 }] } }, sp = async () => (await conf('db', 'sp')).db.spaces;
  await c.ingest(up); assert.equal(await sp(), true);
  await c.ingest({ ...base, link: L(2), down: 'x' }); assert.equal(await sp(), false);
  await H.sleep(10500); await c.restart();
  await c.ingest({ ...base, link: L(2), down: 'x' }); assert.equal(await sp(), false);
  await c.ingest(up); assert.equal(await sp(), true);
});
