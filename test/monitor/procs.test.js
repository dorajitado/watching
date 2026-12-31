// 서버 > 프로세스: 에이전트가 나눠 보낸 것을 합치고, 1분마다 남긴 기록으로 "그때"를 되짚는다
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const createProcs = require('../../collector/monitor/procs');
const { start, sample } = require('../helper');

const M = 60000, T0 = 1e12 - (1e12 % M);
const make = () => { const db = new DatabaseSync(':memory:'); return { db, p: createProcs({ storage: { db, keepMs: 86400000, purgeOld() {} } }) }; };
const defs = [{ pid: 10, start: 5000, ppid: 1, name: 'java', user: 'app', cmd: 'java -jar shop.jar', ports: [8080] }, { pid: 20, start: 6000, ppid: 10, name: 'node', cmd: 'node a.js' }];
// 순서: 번호, CPU, 메모리(KB), 스레드, 읽기, 쓰기, 파일, 상태, GPU, 스왑
const items = (a, b) => [[10, a, 1000, 5, 100, 200, 7, 'S', 0, 0], [20, b, 2000, 3, null, null, null, 'R', 0, 0]];

test('바뀌지 않는 정보는 한 번만 와도 계속 붙어 있고, 끝난 프로세스는 빠진다', () => {
  const { p } = make();
  assert.equal(p.take('s', { list: [] }, T0), false, '예전 에이전트가 보낸 것은 건드리지 않는다');
  p.take('s', { defs, items: items(10, 1) }, T0);
  p.take('s', { items: items(30, 1) }, T0 + 10000);
  const r = p.live('s').rows;
  assert.deepEqual(r.map((x) => [x.pid, x.name, x.cpu, x.mem]), [[10, 'java', 30, 1024000], [20, 'node', 1, 2048000]]);
  p.take('s', { items: items(5, 1).slice(0, 1) }, T0 + 20000);
  assert.deepEqual(p.live('s').rows.map((x) => x.pid), [10]);
  p.take('s', { items: [[99, 1, 1], 'x', null, [10, 'a', -5]] }, T0 + 30000);
  assert.deepEqual(p.live('s').rows.map((x) => [x.pid, x.cpu, x.mem]), [[10, 0, 0]], '모르는 번호와 이상한 값은 버린다');
});

test('1분마다 평균으로 남기고, 고른 시각에 가장 가까운 것을 돌려준다', () => {
  const { p } = make();
  for (let i = 0; i < 6; i++) p.take('s', { defs: i ? [] : defs, items: items(i < 3 ? 20 : 40, 1) }, T0 + i * 10000);
  for (let i = 0; i < 6; i++) p.take('s', { items: items(80, 1) }, T0 + M + i * 10000);
  p.take('s', { items: items(0, 0) }, T0 + 2 * M);
  const a = p.at('s', T0 + M);
  assert.equal(a.rows.find((r) => r.pid === 10).cpu, 30);
  assert.equal(a.rows.find((r) => r.pid === 10).cmd, 'java -jar shop.jar', '그때 무슨 명령이었는지도 남는다');
  assert.equal(p.at('s', a.next).rows.find((r) => r.pid === 10).cpu, 80);
  assert.equal(p.at('s', T0 + 60 * M).t, 0, '5분 넘게 떨어져 있으면 엉뚱한 때를 보여 주지 않는다');
  assert.deepEqual(p.trail('s', 10, 5000, T0, T0 + 9 * M).map((x) => x[1]), [30, 80]);
  assert.deepEqual(p.trail('s', 10, 7777, T0, T0 + 9 * M).map((x) => x[1]), [null, null], '번호가 같아도 시작 시각이 다르면 다른 프로세스다');
});

test('볼 수 있는 서버의 것만 보이고, 서버를 지우면 기록도 지워진다', async () => {
  const c = await start();
  try {
    await c.ingest(sample('p-a')); await c.ingest(sample('p-b'));
    await c.ingest({ type: 'procs', agent: 'p-a', list: [], names: {}, defs: [{ ...defs[0], name: '<img>' }], items: items(12, 1).slice(0, 1) });
    const r = (await c.get('/api/server/p-a/procs')).json;
    assert.deepEqual([r.rows[0].pid, r.rows[0].cpu, r.memTotal], [10, 12, 8e9]);
    const v = await c.user('viewer', ['server:p-b']);
    assert.equal((await c.get('/api/server/p-a/procs', v)).status, 403);
    assert.equal((await c.get('/api/server/p-b/procs', v)).status, 200);
    assert.equal((await c.get('/api/server/none/procs')).status, 404);
  } finally { await c.stop(); }
});

test('명령줄에 적힌 비밀번호와 토큰은 가려서 보낸다', () => {
  // 에이전트 파일에서 그 함수만 꺼내 시험한다 (파일을 부르면 바로 수집을 시작하므로)
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'agent', 'server-agent.js'), 'utf8').replace(/\r\n/g, '\n');
  const part = src.slice(src.indexOf('const SECRET_ARG'), src.indexOf('\n}\n', src.indexOf('function safeCmd(')) + 2);
  const safe = new Function(part + '\nreturn (l, win) => safeCmd(win ? winArgs(l) : l);')();
  const z = (...a) => safe(a.join('\0'));
  for (const s of [z('app', '--password=Hunter2'), z('app', '--token', 'Hunter2'), z('java', '-Ddb.password=Hunter2', '-jar', 'a.jar'), z('mysql', '-pHunter2'), z('psql', 'postgres://me:Hunter2@db/x'), safe('"C:\\Program Files\\a.exe" --api-key Hunter2 --port 80', true)]) assert.ok(!s.includes('Hunter2') && s.includes('***'), s);
  assert.equal(z('java', '-jar', 'shop.jar', '--port', '80'), 'java -jar shop.jar --port 80', '다른 인자는 그대로다');
});
