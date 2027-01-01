// 호출 관계도의 값: 같은 SQL 을 두 DB 에 보낼 때 · 지금과 지난 기간이 같은가 · 통계 화면과 같은가 · 예전 저장 파일 옮기기
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const H = require('../helper');
const { start, until, tx } = H;
let c;
before(async () => { c = await start(); });
after(async () => { await c.stop(); });
const pick = (l, kind) => l.filter((e) => e.kind === kind).map((e) => [e.to, e.calls, Math.round(e.avg * 10) / 10, Math.round(e.errRate)]).sort();
const q1 = (target, el, err = null) => ({ t: 'sql', name: 'SELECT * FROM t WHERE id = ?', target, off: 1, el, err });
const send = (agent, steps, host) => c.ingest({ type: 'app', agent, host, active: [], tx: steps.map((s) => tx({ steps: [s] })) });
const map = async (name) => (await c.get(`/api/app/${name}/map?from=${Date.now() - 600000}&to=${Date.now() + 1000}`)).json;

test('같은 SQL 을 두 DB 에 보내면 지금도 지난 기간도 DB 마다 따로 센다', async () => {
  await send('two-db', [...Array(7).fill(q1('shop@db1', 10)), ...Array(9).fill(q1('shop@db2', 30, '접속 실패'))]);
  const want = [['shop@db1', 7, 10, 0], ['shop@db2', 9, 30, 100]];
  assert.deepEqual(pick((await c.snapshot()).apps['two-db'].topology, 'sql'), want);
  const past = await until(async () => { const r = pick((await map('two-db')).edges, 'sql'); return r.length === 2 ? r : null; });
  assert.deepEqual(past, want);
  const s = (await c.get(`/api/app/two-db/stats?from=${Date.now() - 600000}&to=${Date.now() + 1000}`)).json.sqls;
  assert.deepEqual(s.map((x) => [x.target, x.count, x.errors]), [['shop@db1, shop@db2', 16, 9]], '통계는 SQL 하나로 모으되 DB 를 모두 적는다');
});

test('어느 서버에서 도는지: 한 대면 그 이름, 여러 대면 비운다', async () => {
  await send('one-home', [q1('x@localhost', 1)], 'sv1');
  await send('two-homes', [q1('x@localhost', 1)], 'sv1'); await send('two-homes', [q1('x@localhost', 1)], 'sv2');
  const a = (await c.snapshot()).apps;
  assert.deepEqual([a['one-home'].home, a['two-homes'].home], ['sv1', '']);
  assert.deepEqual([(await map('one-home')).home, (await map('two-homes')).home], ['sv1', '']);
});

test('예전 버전이 적은 1분은 그대로 읽고, 새로 적는 1분은 DB 마다 나눈다. 저장 파일의 모양은 예전 버전도 열 수 있다', async () => {
  const d = await start();
  try {
    await d.stop({ keep: true });
    const db = d.db(false), m = Math.floor(Date.now() / 60000) * 60000 - 120000, put = db.prepare('INSERT INTO sql_stats (name, minute, sql, target, n, total, mx) VALUES (?, ?, ?, ?, ?, ?, ?)');
    db.exec('DROP TABLE sql_dbs');
    for (let i = 0; i < 50; i++) put.run('old', m, 'q' + i, i ? 'a@h' : null, 2, 20, 15);
    db.close();
    await d.boot();
    const of = async () => (await d.get(`/api/app/old/map?from=${m}&to=${Date.now() + 1000}`)).json.edges.filter((e) => e.kind === 'sql').map((e) => [e.to, e.calls]).sort();
    assert.deepEqual(await of(), [['DB', 2], ['a@h', 98]]);
    await d.ingest({ type: 'app', agent: 'old', active: [], tx: [tx({ steps: [q1('a@h', 5)] }), tx({ steps: [q1('b@h', 5)] })] });
    const want = [['DB', 2], ['a@h', 99], ['b@h', 1]];
    assert.deepEqual(await until(async () => { const r = await of(); return r.length === 3 ? r : null; }), want);
    await d.stop({ keep: true });
    const back = d.db(false); // 되돌린 예전 버전이 그사이 적은 것: sql_dbs 에는 없다. 그 1분은 sql_stats 를 믿는다
    back.prepare('INSERT INTO sql_stats (name, minute, sql, target, n, total, mx, err, rows) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (name, minute, sql) DO UPDATE SET n = n + excluded.n').run('old', m, 'q1', 'a@h', 5, 50, 15, 0, 0);
    back.close();
    await d.boot();
    assert.deepEqual(await of(), [['DB', 2], ['a@h', 104], ['b@h', 1]]);
  } finally { await d.stop(); }
});
