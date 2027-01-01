// Oracle · SQL Server 모니터링. 실제 DB 없이 볼 수 있는 것(수집 서버 · 에이전트의 순수 함수 · 접속 실패 때의 간격)을 확인한다.
// 실제 DB 로도 보려면: WATCHING_TEST_DBS='이름=oracle://...,이름=mssql://...' NODE_PATH=<oracledb · tedious 가 있는 node_modules> node --test test/monitor/db-engines.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { start, until, sleep } = require('../helper');

const ROOT = path.join(__dirname, '..', '..'), AGENT = path.join(ROOT, 'agent', 'db-agent.js');
const src = fs.readFileSync(AGENT, 'utf8');
const ses = (id, o = {}) => ({ id, user: 'SHOP', app: 'shop-api', client: 'web1', state: 'active', wait: '', db: 'SHOP', since: 1000, started: Date.now() - 100, runMs: 100, xactMs: 0, sql: 'SELECT 1 FROM dual', blockedBy: [], ...o });
const send = (c, name, o = {}) => c.ingest({ type: 'db', agent: name, engine: 'oracle', version: 'Oracle 19', control: true, slowMs: 1000, m: { conn: 5, maxConn: 100, tps: 2, size: 1000 }, sessions: [], limits: [], slow: [], ...o });
const db = async (c, name) => (await c.get(`/api/db/${name}?from=${Date.now() - 600000}&to=${Date.now() + 1000}`)).json;
const open = async (c, key) => { const db = c.db(); try { return db.prepare('SELECT * FROM incidents WHERE until IS NULL AND key = ?').get(key); } finally { db.close(); } };

test('DB 종류를 그대로 두고, 그 DB 에만 있는 지표를 추이로 남긴다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  await send(c, 'ora', { x: { sga: 5000, execs: 12.5, 'bad key': 1, text: 'x' } });
  await send(c, 'ms', { engine: 'mssql', x: { ple: 300 } });
  await send(c, 'odd', { engine: '<b>x</b>' });
  const o = await db(c, 'ora'), row = o.rows.at(-1);
  assert.equal(o.last.engine, 'oracle');
  assert.deepEqual([row.x_sga, row.x_execs], [5000, 12.5]);
  assert.deepEqual(Object.keys(row).filter((k) => k.startsWith('x_') && !/M[xn]$/.test(k)).sort(), ['x_execs', 'x_sga'], '이름이 이상하거나 숫자가 아닌 것은 버린다');
  assert.equal((await db(c, 'ms')).rows.at(-1).x_ple, 300);
  assert.equal((await db(c, 'odd')).last.engine, 'postgresql');
});

test('느린 쿼리: 그 DB 의 글자 적는 법(N\'..\', q\'[..]\', 끝의 \\)을 알고 값만 다른 문장을 묶는다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const slow = (...l) => l.map((sql) => ({ t: Date.now(), ms: 2000, sql, user: 'u', app: '', client: '' }));
  await send(c, 'ms', { engine: 'mssql', slow: slow("SELECT * FROM t WHERE a=N'김' AND b=1", "SELECT * FROM t WHERE a=N'이''s' AND b=22", "SELECT * FROM t WHERE a='C:\\' AND b=3") });
  await send(c, 'ora', { slow: slow("SELECT * FROM t WHERE a=q'[it's]' AND b=1", "SELECT * FROM t WHERE a='x' AND b=2") });
  for (const [n, k] of [['ms', 3], ['ora', 2]]) {
    const d = await db(c, n);
    assert.deepEqual(d.slow.map((s) => [s.shape, s.n]), [['SELECT * FROM t WHERE a=? AND b=?', k]], n);
  }
});

test('저장 공간: 데이터 · 로그가 90% 넘게 차면 알리고, 임시 · UNDO 는 알리지 않는다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const stats = (used, kind = 'data') => ({ stats: { tables: [], unused: [], stmts: [], stmtState: 'ok', notes: [], params: [], spaces: [{ name: 'USERS', kind, used, size: 100, max: 100 }] } });
  await send(c, 'tmp', stats(99, 'temp')); await send(c, 'undo', stats(99, 'undo')); await send(c, 'ora', stats(95));
  const a = await until(() => open(c, 'db:ora:space'));
  assert.ok(a, '95% 는 알린다'); assert.match(JSON.stringify(a), /USERS 95%/);
  assert.equal(await open(c, 'db:tmp:space'), undefined); assert.equal(await open(c, 'db:undo:space'), undefined);
  await send(c, 'ora', stats(50));
  assert.ok(await until(async () => !(await open(c, 'db:ora:space'))), '비우면 사라진다');
});

test('권한이 없어 세션이 하나도 안 보이면 "0개"가 아니라 못 본다고 표시한다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  await send(c, 'poor', { limits: ['process'] }); await send(c, 'part', { limits: ['process'], sessions: [ses(3)] }); await send(c, 'ok');
  const last = async (n) => { const s = await c.snapshot(); return (Array.isArray(s.dbs) ? s.dbs.find((d) => (d.name || d.agent) === n) : s.dbs[n]); };
  for (const [n, v] of [['poor', true], ['part', false], ['ok', false]]) { const d = await last(n); assert.equal((d.last || d).blind, v, n); }
});

test('세션 끊기: 화면에서 본 세션이 맞는지 가릴 접속 시각을 에이전트에게 함께 보낸다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  await send(c, 'ora', { sessions: [ses(58, { since: 777000 })] });
  assert.equal((await c.post('/api/db-cmd', { name: 'ora', kind: 'terminate', pid: 58, since: 777000 })).status, 200);
  const r = await c.req('POST', '/ingest', { body: { type: 'db', agent: 'ora', engine: 'oracle', m: {}, sessions: [ses(58, { since: 777000 })], control: true }, headers: { 'x-watching-key': c.key } });
  assert.match(r.text, /"since":777000/);
});

test('테이블: 통계가 없어 모르는 행 수는 0 이 아니라 모름으로 두고, 잰 시각을 함께 준다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const at = Date.now() - 300000, table = (name, rows) => ({ name, rows, size: 9000, idxSize: 0, seqScan: 0, idxScan: 0 });
  await send(c, 'ora', { stats: { tablesAt: at, tables: [table('SHOP.RAW', null), table('SHOP.EMPTY', 0)], unused: [], stmts: [], stmtState: 'ok', notes: [], params: [], spaces: [] } });
  const { stats } = await db(c, 'ora');
  assert.deepEqual(stats.tables.map((x) => x.rows), [null, 0]); assert.equal(stats.tablesAt, at);
});

const cutOut = (from, to) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
test('에이전트: SQL Server 의 실행 계획(XML)을 나무로 바꾸고 제안하는 인덱스를 적는다', () => {
  const plan = new Function(`const num=(v)=>Number(v)||0, cut=(s,n)=>String(s).slice(0,n);${cutOut('function planText', '\n}\n')}\n}\nreturn planText;`)();
  const out = plan('<ShowPlanXML><MissingIndexes><MissingIndexGroup Impact="98.7"><MissingIndex Database="[shop]" Schema="[dbo]" Table="[orders]"><ColumnGroup Usage="EQUALITY"><Column Name="[memo]" ColumnId="3"/></ColumnGroup></MissingIndex></MissingIndexGroup></MissingIndexes>' +
    '<RelOp PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="10" EstimatedTotalSubtreeCost="1.5"><NestedLoops><RelOp PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan" EstimateRows="50000" EstimatedTotalSubtreeCost="1.1"><IndexScan><Object Database="[shop]" Schema="[dbo]" Table="[orders]" Index="[PK]"/></IndexScan></RelOp></NestedLoops></RelOp></ShowPlanXML>');
  assert.match(out, /^Nested Loops \(Inner Join\)/); assert.match(out, /\n {2}-> Clustered Index Scan {2}\[dbo\.orders\.PK\]/); assert.match(out, /Missing Index .*99%.*dbo\.orders \(memo\)/);
});

test('에이전트: 무거울 수 있는 조회는 간격을 지키고, 못 읽은 것을 빈 목록("없다")으로 바꾸지 않는다', async () => {
  const spaced = new Function(`${cutOut('function spaced', '\n}\n')}\n}\nreturn spaced;`)()();
  let n = 0;
  assert.equal(await spaced('a', 60000, async () => ++n, 0), 1); assert.equal(await spaced('a', 60000, async () => ++n, 0), 1); assert.equal(n, 1);
  const bad = () => spaced('b', 60000, async () => { n++; throw new Error('ORA-00942'); }, []);
  await assert.rejects(bad, /00942/); await assert.rejects(bad, /00942/, '쉬는 동안에도 못 읽었다고 한다'); assert.equal(n, 2);
});

const runAgent = (c, dbs, mods, log) => { const p = spawn(process.execPath, [AGENT], { env: { ...process.env, ...(mods ? { NODE_PATH: mods } : {}), WATCHING_URL: c.base, WATCHING_KEY: c.key, WATCHING_DBS: dbs }, stdio: ['ignore', 'pipe', 'pipe'] }); const add = (d) => { log.text += d; }; p.stdout.on('data', add); p.stderr.on('data', add); return p; };
test('에이전트: 비밀번호가 틀리면 계정이 잠기지 않게 접속 시도를 띄엄띄엄 하고, 이유를 계속 알린다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const mods = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-mods-')); t.after(() => fs.rmSync(mods, { recursive: true, force: true }));
  fs.mkdirSync(path.join(mods, 'oracledb')); // 가짜 드라이버: 접속할 때마다 한 줄 적고 거절한다
  fs.writeFileSync(path.join(mods, 'oracledb', 'index.js'), "module.exports={OUT_FORMAT_OBJECT:1,getConnection:async()=>{console.log('TRY');throw Object.assign(new Error('ORA-01017: invalid username/password; logon denied'),{code:'ORA-01017'})}};");
  const log = { text: '' }, a = runAgent(c, 'ora=oracle://u:pw-secret@db1:1521/X', mods, log); t.after(() => a.kill());
  const last = await until(async () => { const l = (await db(c, 'ora')).last; return l && l.down && l; }, 9000);
  assert.ok(last, log.text); assert.match(last.down, /비밀번호가 맞지 않습니다/);
  await sleep(6000);
  assert.equal((log.text.match(/TRY/g) || []).length, 1, log.text);
  const d = await db(c, 'ora'); assert.ok(d.last.down && Date.now() - d.last.t < 9000, '쉬는 동안에도 접속 불가를 알린다');
  assert.ok(!log.text.includes('pw-secret') && !JSON.stringify(d).includes('pw-secret'), '비밀번호는 남지 않는다');
});

test('에이전트: 드라이버가 안쪽 에러에 담은 진짜 이유를 꺼내 우리말로 알린다', async (t) => {
  const c = await start(); t.after(() => c.stop());
  const mods = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-mods-')); t.after(() => fs.rmSync(mods, { recursive: true, force: true }));
  fs.mkdirSync(path.join(mods, 'oracledb'));
  fs.writeFileSync(path.join(mods, 'oracledb', 'index.js'), "module.exports={OUT_FORMAT_OBJECT:1,getConnection:async()=>{throw Object.assign(new Error('Could not connect (sequence)'),{code:'ESOCKET',cause:new AggregateError([new Error('connect ECONNREFUSED ::1:1521'),new Error('connect ECONNREFUSED 127.0.0.1:1521')],'Could not connect (sequence)')})}};");
  const log = { text: '' }, a = runAgent(c, 'ora=oracle://u:p@localhost:1521/X', mods, log); t.after(() => a.kill());
  const last = await until(async () => { const l = (await db(c, 'ora')).last; return l && l.down && l; }, 9000);
  assert.ok(last, log.text); assert.match(last.down, /^DB 가 접속을 받지 않습니다/);
});

test('실제 DB (WATCHING_TEST_DBS 를 준 경우)', { skip: !process.env.WATCHING_TEST_DBS }, async (t) => {
  const c = await start(); t.after(() => c.stop());
  const log = { text: '' }, a = runAgent(c, process.env.WATCHING_TEST_DBS, null, log); t.after(() => a.kill());
  for (const name of process.env.WATCHING_TEST_DBS.split(/,(?=[^,=]+=\w+:\/\/)/).map((x) => x.split('=')[0])) {
    const d = await until(async () => { const v = await db(c, name); return v && v.last && v.stats && v; }, 30000, 500);
    assert.ok(d, `${name}: ${log.text}`); assert.equal(d.last.down, '', name); assert.deepEqual(d.last.limits, [], name);
    assert.ok(d.last.m.conn > 0 && d.last.m.maxConn > 0 && d.last.m.size > 0, name);
    assert.equal(d.stats.stmtState, 'ok', name); assert.ok(d.stats.spaces.length && d.stats.params.length, name);
  }
});
