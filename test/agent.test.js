// 에이전트: 고객 애플리케이션에 붙는 코드라서, 앱의 동작을 바꾸지 않는지와 개인정보를 가리는지를 확인한다.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, start, sleep, until, fakeCollector, run } = require('./helper');

const AUTO = path.join(ROOT, 'agent', 'auto.js');
// auto.js 는 --require 로 붙이는 파일이라 내보내는 것이 없다. SQL 값 가리기 부분만 떼어 내 시험한다.
const autoSrc = fs.readFileSync(AUTO, 'utf8');
const { shape, PG, MY, MS } = new Function(autoSrc.slice(autoSrc.indexOf('const PG = '), autoSrc.indexOf('function patchPg')) + '\nreturn { shape, PG, MY, MS };')();
const ORA = (q) => shape(String(q).replace(/:(\d+)/g, ':b$1'), {}).replace(/:b(\d+)/g, ':$1');
// [방언, 입력, 기대(문자열이면 정확히 일치), 새면 안 되는 글자들]
const T = [
  // [방언, 입력, 기대(문자열이면 정확히 일치), 새면 안 되는 글자들]
  [PG, `SELECT * FROM t WHERE id = 42 AND name = 'kim'`, `SELECT * FROM t WHERE id = ? AND name = ?`],
  [PG, `SELECT * FROM t WHERE a = $1 AND b = $2 LIMIT 10`, `SELECT * FROM t WHERE a = $1 AND b = $2 LIMIT ?`],
  [PG, `SELECT 'it''s', 'x'`, `SELECT ?, ?`],
  [PG, `SELECT * FROM t WHERE name = 'O\\'Brien' AND x = 1`, null, ['Brien', 'O\\']],
  [MY, `SELECT * FROM t WHERE name = 'O\\'Brien' AND x = 1`, `SELECT * FROM t WHERE name = ? AND x = ?`],
  [MY, `SELECT * FROM t WHERE name = "O\\"Brien" AND x = "y"`, `SELECT * FROM t WHERE name = ? AND x = ?`],
  [MY, `SELECT * FROM t WHERE a = 'x\\\\' AND b = 'secret'`, `SELECT * FROM t WHERE a = ? AND b = ?`],
  [MY, `SELECT * FROM t WHERE p = 'C:\\' AND b = 'secret'`, `SELECT * FROM t WHERE p = ? AND b = ?`], // NO_BACKSLASH_ESCAPES 모드
  [PG, `SELECT * FROM t WHERE p = 'C:\\dir\\' AND b = 'secret'`, `SELECT * FROM t WHERE p = ? AND b = ?`],
  [MS, `SELECT * FROM t WHERE p = N'C:\\dir\\' AND b = N'비밀'`, `SELECT * FROM t WHERE p = ? AND b = ?`],
  [PG, `SELECT * FROM t WHERE a = E'O\\'Brien' AND b = e'x\\\\' AND c = 'z'`, `SELECT * FROM t WHERE a = ? AND b = ? AND c = ?`],
  [PG, `SELECT $$it's secret$$, $fn$ body 'x' $fn$, $1`, `SELECT ?, ?, $1`],
  [PG, `SELECT "col1", "we'ird" FROM "t2" WHERE "a""b" = 'v'`, `SELECT "col1", "we'ird" FROM "t2" WHERE "a""b" = ?`],
  [MY, 'SELECT `col1`, `we\'ird` FROM `t2` WHERE x = 5', 'SELECT `col1`, `we\'ird` FROM `t2` WHERE x = ?'],
  [MS, `SELECT [col 1], [it's] FROM [db2].[dbo].[t] WHERE a = @p1 AND b = 7`, `SELECT [col 1], [it's] FROM [db2].[dbo].[t] WHERE a = @p1 AND b = ?`],
  [PG, `SELECT 1 -- don't leak 'abc'\nFROM t WHERE a = 'v'`, `SELECT ? FROM t WHERE a = ?`],
  [PG, `SELECT /* it's 'x' /* nested */ still */ a FROM t WHERE b = 'v'`, `SELECT a FROM t WHERE b = ?`],
  [PG, `SELECT a /*traceparent='00-abc-def-01'*/ FROM t`, `SELECT a FROM t`],
  [MY, `SELECT /*+ MAX_EXECUTION_TIME(1000) */ a FROM t # it's\nWHERE b = 'v' AND c = a--1`, `SELECT /*+ MAX_EXECUTION_TIME(?) */ a FROM t WHERE b = ? AND c = a--?`],
  [PG, `SELECT arr[1], a - -2, 1.5, 1e10, 0xFF, x'ff', B'0101', U&'d\\0061t' FROM t1`, `SELECT arr[?], a - -?, ?, ?, ?, ?, ?, ? FROM t1`],
  [PG, `INSERT INTO t VALUES ('a', 'unterminated secret`, `INSERT INTO t VALUES (?, ?`],
  [PG, `SELECT 'a\\' , 'b' , 'c\\' , 'secret'`, null, ['secret', 'b']],
  [MY, `SELECT 'a\\' , 'b' , 'c\\' , 'secret'`, null, ['secret']],
  [MY, `SELECT 'a\\' OR x = ' , secretcol, '\\''`, `SELECT ? , secretcol, ?`], // 다르게 읽으면 문자열 밖에 역슬래시가 남는다 → MySQL 식으로 읽은 것이 맞다
  [MY, `SELECT 'a\\' , ' , secretval , ' , 'b\\' , 'c'`, null, ['secretval']], // 두 가지로 다 읽히는 문장: 뒤를 모두 가린다
  [MY, `SELECT * FROM t WHERE a = 'say \\'hi\\'' AND b = 2`, `SELECT * FROM t WHERE a = ? AND b = ?`],
  [PG, `SELECT * FROM t WHERE a = 'x' AND b = 'bad \\' quote`, `SELECT * FROM t WHERE a = ? AND b = ? quote`],
  [PG, `SELECT name FROM t WHERE e = 'kim@x.com'   AND\n\tn = 010`, `SELECT name FROM t WHERE e = ? AND n = ?`],
  [ORA, `SELECT * FROM emp WHERE id = :1 AND n = :name AND x = 'a' AND y = 9`, `SELECT * FROM emp WHERE id = :1 AND n = :name AND x = ? AND y = ?`],
  [PG, `SELECT '' , '''' , 'a' 'b'`, `SELECT ? , ? , ? ?`],
  [PG, `SELECT 5-3, a.b2, t1.c FROM s1.t1`, `SELECT ?-?, a.b2, t1.c FROM s1.t1`],
  [MY, `INSERT INTO t (a) VALUES ('한글 값'), ("둘째 \\"값\\"")`, `INSERT INTO t (a) VALUES (?), (?)`],
];

test('SQL 값 가리기: 문자열 · 숫자는 ? 로 바꾸고, 따옴표가 섞여도 값이 새지 않는다', () => {
  for (const [o, sql, want, never] of T) {
    const got = typeof o === 'function' ? o(sql) : shape(sql, o);
    if (want != null) assert.equal(got, want, sql);
    for (const w of never || []) assert.ok(!got.includes(w), `${sql} → ${got} 에 "${w}" 가 남았다`);
  }
});

test('SQL 값 가리기: 아주 긴 문장도 금방 끝난다', () => {
  const big = 'INSERT INTO t VALUES ' + Array.from({ length: 200000 }, (_, i) => `(${i}, 'v${i}')`).join(',');
  const t0 = Date.now();
  for (let i = 0; i < 20; i++) shape(big);
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0}ms`);
});

const steps = (got, kind) => got.flatMap((m) => m.tx || []).flatMap((x) => x.steps || []).filter((s) => s.t === kind);

test('요청 처리 중에 난 예외는 에이전트가 붙어 있어도 앱에 그대로 전달된다', async () => {
  const app = path.join(__dirname, 'fixtures', 'throw-app.js');
  const plain = await run([app]);
  const fake = await fakeCollector();
  try {
    const withAgent = await run(['--require', AUTO, app], { env: { WATCHING_APP: 'throw-app', WATCHING_URL: fake.url } });
    const lines = (o) => o.split('\n').filter((l) => /^(ok|boom|APP)/.test(l)).join('|');
    assert.match(plain.out, /APP uncaughtException: handler exploded/);
    assert.equal(lines(withAgent.out), lines(plain.out), '에이전트가 있어도 없어도 앱이 보는 결과가 같아야 한다');
    const all = fake.got.flatMap((m) => m.tx || []);
    assert.ok(all.some((x) => x.service === 'GET /boom' && x.error === 'handler exploded'), '실패한 요청으로 기록한다');
    assert.ok(all.some((x) => x.service === 'GET /ok' && !x.error));
  } finally { await fake.close(); }
});

test('ESM(import) 방식 앱에서도 SQL 과 외부 호출을 기록하고, 값은 가린다', async () => {
  const dir = path.join(__dirname, 'fixtures', 'esm-app');
  const fake = await fakeCollector();
  try {
    const r = await run(['--require', AUTO, 'app.mjs'], { cwd: dir, env: { WATCHING_APP: 'esm-app', WATCHING_URL: fake.url } });
    assert.match(r.out, /\/ -> ok/, r.out);
    assert.match(r.out, /\/undef -> caught: Bind parameters/, '드라이버가 던진 예외가 앱에 전달돼야 한다');
    assert.match(r.out, /\/out -> out ok/);
    const sql = steps(fake.got, 'sql').map((s) => s.name);
    assert.ok(sql.includes('SELECT * FROM users WHERE name = ? AND age = ?'), sql.join(' | '));
    assert.ok(sql.includes('SELECT ? FROM orders WHERE id = $1'));
    assert.ok(sql.includes('SELECT * FROM points WHERE who = ? AND n = ?'));
    assert.ok(!JSON.stringify(fake.got).includes('Brien') && !JSON.stringify(fake.got).includes("kim"), '값이 전송되면 안 된다');
    assert.ok(steps(fake.got, 'api').some((s) => /\/pong/.test(s.name)), 'import { request } 로 부른 외부 호출도 기록한다');
  } finally { await fake.close(); }
});

test('서버 에이전트: 이 PC 의 지표와 프로세스 목록이 수집 서버에 도착한다', async () => {
  const c = await start();
  try {
    const agent = run([path.join(ROOT, 'agent', 'server-agent.js')], { env: { WATCHING_URL: c.base, WATCHING_AGENT: 'e2e-agent', WATCHING_KEY: c.key, WATCHING_AUTO_UPDATE: '0' }, ms: 100000 });
    const sv = await until(async () => { const s = (await c.snapshot()).servers['e2e-agent']; return s && s.samples.length >= 2 && s.procs.list.length ? s : null; }, 24000, 500);
    assert.ok(sv, '지표와 프로세스 목록이 와야 한다');
    const m = sv.samples.at(-1);
    assert.ok(m.cpu >= 0 && m.cpu <= 100);
    assert.ok(m.memTotal > 0 && m.memUsed > 0 && m.memUsed <= m.memTotal);
    assert.ok(m.cores.every((v) => typeof v === 'number') && (m.cores.length >= 1 || fs.existsSync('/.dockerenv'))); // CPU 한도를 준 컨테이너에서는 코어별 값 대신 나눠 받은 양만 잰다
    assert.ok(m.disks.length >= 1 && m.disks.every((d) => d.name && d.total > 0 && d.used >= 0));
    assert.ok(sv.procs.list.every((p) => typeof p.name === 'string' && typeof p.cpu === 'number' && typeof p.mem === 'number'));
    assert.ok(sv.procs.names && Object.keys(sv.procs.names).length > 0, '실행 중인 프로그램 이름이 와야 감시를 걸 수 있다');
    const t = (await c.snapshot()).targets.find((x) => x.name === 'e2e-agent');
    assert.ok(t.os, '운영체제 이름이 등록돼야 한다');
    // 연결 관계: 에이전트가 수집 서버(이 PC 안)에 걸어 둔 연결처럼, 실제로 맺어져 있는 연결이 잡혀야 한다
    const net = require('node:net');
    const srv = net.createServer(() => {}); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const socks = [1, 2, 3].map(() => net.connect(srv.address().port, '127.0.0.1'));
    try {
      const found = await until(async () => { const r = (await c.get('/api/server/e2e-agent/conns')).json; const o = r.known && r.out.find((x) => x.port === srv.address().port); const i = r.known && r.in.find((x) => x.port === srv.address().port); return o && i && o.n >= 3 ? { r, o, i } : null; }, 70000, 1000);
      assert.ok(found, '열어 둔 연결 3개가 나가는 쪽 · 들어오는 쪽에 모두 잡혀야 한다');
      assert.equal(found.o.self, true, '이 PC 안의 연결로 표시된다');
      assert.equal(found.i.n >= 3, true);
    } finally { for (const s of socks) s.destroy(); srv.close(); agent.kill(); }
    await c.stop();
    await agent;
  } catch (e) { await c.stop(); throw e; }
});

test('Node 트레이서: 수집 서버가 꺼져 있던 동안의 요청 기록을 모아 두었다가 다시 보낸다', async () => {
  const http = require('node:http');
  const { freePort } = require('./helper');
  const port = await freePort();
  const app = run([path.join(__dirname, 'fixtures', 'hold.js')], { env: { COLLECTOR: 'http://127.0.0.1:' + port, STAY_MS: '9000' }, ms: 15000 });
  await sleep(3000); // 이 동안 수집 서버는 없다
  const got = [];
  const s = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { try { got.push(JSON.parse(b)); } catch {} res.writeHead(204).end(); }); });
  await new Promise((r) => s.listen(port, '127.0.0.1', r));
  try {
    const all = await until(() => { const t = got.flatMap((m) => m.tx || []); return t.length >= 5 ? t : null; }, 8000);
    assert.ok(all, '모아 둔 5건이 와야 한다: ' + got.flatMap((m) => m.tx || []).length);
    assert.deepEqual(all.map((t) => t.service).sort(), [0, 1, 2, 3, 4].map((i) => 'GET /held/' + i));
    assert.equal(new Set(all.map((t) => t.id)).size, 5, '겹쳐 보내지 않는다');
    const m = got.find((x) => (x.tx || []).length);
    assert.ok(m.now >= all[0].end + 2000, '보낸 시각(now)이 함께 와야 수집 서버가 늦은 기록임을 안다');
    assert.match(m.inst, /:\d+$/);
  } finally { s.closeAllConnections(); await new Promise((r) => s.close(r)); await app; }
});

test('서버 에이전트: 수집 서버가 꺼져 있던 동안의 지표를 잰 시각과 함께 다시 보낸다', async () => {
  const http = require('node:http');
  const { freePort } = require('./helper');
  const port = await freePort();
  const agent = run([path.join(ROOT, 'agent', 'server-agent.js')], { env: { WATCHING_URL: 'http://127.0.0.1:' + port, WATCHING_AGENT: 'hold-sv', WATCHING_AUTO_UPDATE: '0' }, ms: 16000 });
  await sleep(7000);
  const got = [];
  const s = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { try { got.push(JSON.parse(b)); } catch {} res.writeHead(204).end(); }); });
  await new Promise((r) => s.listen(port, '127.0.0.1', r));
  try {
    const old = await until(() => got.find((m) => m.type === 'server' && m.now - m.at > 2500), 8000);
    assert.ok(old, '꺼져 있던 동안 잰 지표가 와야 한다: ' + JSON.stringify(got.filter((m) => m.type === 'server').map((m) => m.now - m.at)));
    const ats = got.filter((m) => m.type === 'server').map((m) => m.at);
    assert.deepEqual(ats, [...ats].sort((a, b) => a - b), '잰 순서대로 보낸다');
  } finally { s.closeAllConnections(); await new Promise((r) => s.close(r)); await agent; }
});
