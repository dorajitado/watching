// 요청 상세의 탭을 만드는 셈: 테이블 뷰 · SQL 모으기 · 값 채우기 · 멀티 트랜잭션 · 스택 접기
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = { window: {}, TREE_ID: '', C: { series: ['#1', '#2'] }, Intl, URL, Blob, setTimeout, esc: (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`), fmtBytes: (v) => `${v} B`, fmtMs: (v) => `${v}ms`, showVal: (v) => v };
for (const f of ['flow-view.js', 'tx-view.js']) vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'views', 'app', f), 'utf8'), ctx);
const V = ctx.window.txView, plain = (v) => JSON.parse(JSON.stringify(v));
const step = (t, name, off, el, o = {}) => ({ t, name, off, el, err: null, ...o });
const tx = (o = {}) => ({ id: 'a1', service: 'GET /x', agent: 'shop', start: 1000000, end: 1000100, elapsed: 100, error: null, sqlTime: 0, sqlCount: 0, apiTime: 0, steps: [], ...o });

test('테이블 뷰: 빈 시간은 앞 단계가 끝난 뒤부터 세고, 함수는 시작한 때부터 센다', () => {
  const t = V.timeline(tx({ steps: [step('method', 'A', 0, 90), step('sql', 'q1', 10, 20, { p: 0 }), step('sql', 'q2', 50, 10, { p: 0 })], stk: [{ off: 25, s: 'x' }] }), [{ t: 1000040, lv: 'info', msg: '로그' }]);
  assert.deepEqual(plain(t.rows.map((r) => [r.k, r.gap === undefined ? null : r.gap, r.d === undefined ? null : r.d])), [['method', 0, 0], ['sql', 10, 1], ['stk', null, null], ['log', null, null], ['sql', 20, 1]]);
  assert.equal(t.tail, 40, '마지막 단계 뒤에 남은 시간');
});

test('겹쳐 부른 단계는 빈 시간이 음수가 되지 않는다', () => {
  const t = V.timeline(tx({ steps: [step('sql', 'a', 0, 50), step('sql', 'b', 5, 10), step('sql', 'c', 20, 5)] }));
  assert.deepEqual(plain(t.rows.map((r) => r.gap)), [0, 0, 0]);
  assert.equal(t.tail, 50);
});

test('SQL 모으기: DB 가 다르면 따로, 묶인 횟수(n)와 행 수 · 실패를 더한다', () => {
  const g = V.group(tx({ steps: [step('sql', 's', 0, 5, { target: 'a', rows: 2 }), step('sql', 's', 5, 15, { target: 'a', rows: 3, n: 4 }), step('sql', 's', 9, 1, { target: 'b', err: 'x' }), step('api', 'GET /u?id=1', 9, 7, { target: 'p', status: 500 })] }), 'sql');
  assert.deepEqual(plain(g.map((r) => [r.on, r.n, r.sum, r.avg, r.max, r.rows, r.err])), [['a', 5, 20, 4, 15, 5, 0], ['b', 1, 1, 1, 1, null, 1]]);
});

test('외부 호출은 물음표 뒤의 값이 달라도 한 줄로 모은다', () => {
  const g = V.group(tx({ steps: [step('api', 'GET /u?id=1', 0, 7, { target: 'p', status: 200 }), step('api', 'GET /u?id=2', 9, 3, { target: 'p', status: 500 })] }), 'api');
  assert.equal(g.length, 1);
  assert.equal(g[0].name, 'GET /u');
  assert.deepEqual(plain([...g[0].st]), [[200, 1], [500, 1]]);
});

test('SQL 에 넣은 값 채우기: 수가 맞을 때만, 따옴표는 두 번 적어 그대로 실행할 수 있게', () => {
  assert.equal(V.fill({ name: 'a = ? AND b = ?', params: ["O'Brien", null] }), "a = 'O''Brien' AND b = NULL");
  assert.equal(V.fill({ name: 'a = $2 AND b = $1 AND c = $12', params: [1, true] }), 'a = true AND b = 1 AND c = $12');
  assert.equal(V.fill({ name: 'max(x, ?) WHERE u = ?', params: ['lee'] }), null, '가려진 상수가 섞여 있으면 엉뚱한 자리에 넣지 않는다');
  assert.equal(V.fill({ name: 'x', raw: "a = '?' AND b = ?", params: [3] }), "a = '?' AND b = 3");
  assert.equal(V.fill({ name: 'a = ?', params: ['$1 ?'] }), "a = '$1 ?'");
  assert.equal(V.fill({ name: 'a = ?' }), null);
});

test('멀티 트랜잭션: 동시에 부른 것은 겹친 시간을 한 번만 빼고, 서로를 가리켜도 멈추지 않는다', () => {
  const r = (id, at, elapsed, parent) => ({ id, at, start: at, elapsed, parent, app: id });
  const c = V.chain([r('a', 0, 100), r('b', 10, 50, 'a'), r('c', 30, 50, 'a'), r('d', 40, 5, 'c')]);
  assert.deepEqual(plain(c.order.map(([v, d]) => [v.id, d, v.own])), [['a', 0, 30], ['b', 1, 50], ['c', 1, 45], ['d', 2, 5]]);
  const x = r('a', 0, 5, 'b'), y = r('b', 1, 5, 'a');
  assert.equal(V.chain([x, y]).order.length, 2);
});

test('스택: 내 코드가 묻히지 않게 라이브러리 줄을 접고, 어떤 모양이 와도 끝난다', () => {
  const lib = Array.from({ length: 20 }, (_, i) => `org.postgresql.core.X.m${i}(X.java:${i})`), all = ['sun.nio.ch.Net.poll(Native Method)', ...lib, 'com.shop.Pay.limit(Pay.java:3)', ...lib].join('\n');
  const h = V.stackHtml(all, false);
  assert.match(h, /라이브러리 19줄 펼치기/);
  assert.match(h, /class="my">com\.shop\.Pay/);
  assert.equal((V.stackHtml(all, true).match(/<span/g) || []).length, 42);
  for (const s of ['', '\n\n', 'com.a.B.c(B.java:1)', '[외부 호출] x\nf(app.js:1)', lib.join('\n')]) assert.ok(V.stackHtml(s, false).length > 0);
  assert.ok(!V.stackHtml('<img src=x onerror=1>', false).includes('<img'));
});

test('내 코드 판정: Java · Node.js · Python 의 라이브러리 줄을 구분한다', () => {
  for (const l of ['com.shop.pay.Pay.limit(Pay.java:3)', 'placeOrder(lib/order-service.js:7)', 'create_order (app.py:14)']) assert.ok(V.mine(l), l);
  for (const l of ['java.net.Socket.read(Unknown Source)', 'com.zaxxer.hikari.pool.X.y(X.java:1)', 'jdk.internal.reflect.A.b(Unknown Source)', '[외부 호출] pay:8080']) assert.ok(!V.mine(l), l);
});

test('내려받는 글자 파일과 SQL 파일', () => {
  const x = tx({ steps: [step('method', 'A.b', 0, 90, { src: 'A.java:3' }), step('sql', 'UPDATE t SET a = ?', 10, 20, { p: 0, target: 'db', params: [7], rows: 1 })] });
  assert.match(V.txt(x), /2\s+\+10ms\s+10ms\s+20ms\s+\[SQL\] UPDATE t SET a = \?\s+\(db\)\s+1행/);
  assert.match(V.sqlFile(x), /UPDATE t SET a = 7;/);
});

test('트리 뷰와 테이블 뷰의 갭은 같은 셈을 쓴다', () => {
  const x = tx({ steps: [step('method', 'a', 0, 90), step('sql', 'q1', 5, 20, { p: 0 }), step('sql', 'q2', 40, 10, { p: 0 }), step('method', 'b', 60, 25, { p: 0 }), step('api', 'GET /y', 62, 20, { p: 3 })] });
  const rows = plain(V.timeline(x).rows.map((r) => r.gap)), nodes = plain(ctx.window.flowView.tree(x).nodes.map((n) => n.gap));
  assert.deepEqual(rows, [0, 5, 15, 10, 2]);
  assert.deepEqual(nodes, rows);
});

test('SQL 받기: 값을 채운 것과 ? 로 둔 것을 따로 받을 수 있고, 값이 새지 않는다', () => {
  const x = tx({ steps: [step('sql', 'SELECT * FROM u WHERE id = ? AND name = ?', 0, 3, { target: 'shop@pg', params: [7, "O'Brien"] })] });
  assert.match(V.sqlFile(x, true), /WHERE id = 7 AND name = 'O''Brien';/);
  const bare = V.sqlFile(x, false);
  assert.match(bare, /WHERE id = \? AND name = \?;/);
  assert.doesNotMatch(bare, /Brien/);
});

test('탭: 보이는 탭은 다섯 이하이고, 나머지 보기는 탭 안의 단추로 모두 남는다. 거치지 않은 요청에는 "거쳐 간 서비스"가 없다', () => {
  const main = (x) => [...V.shell(x, '', '').matchAll(/data-main="\w+"[^>]*>([^<]+)/g)].map((m) => m[1].trim());
  const subs = (x) => { const o = {}; for (const [, name, , m] of V.tabs(x)) (o[m] = o[m] || []).push(name); return o; };
  const steps = [step('method', 'a', 0, 9), step('sql', 'q', 1, 2, { p: 0 })];
  const all = tx({ steps, trace: 't'.repeat(32) });
  assert.deepEqual(main(all), ['한눈에', '실행 순서', 'SQL · 호출 요약', '로그 · 스택'], '몇 곳을 거쳤는지 알기 전에는 "거쳐 간 서비스"를 보이지 않는다');
  assert.deepEqual(plain(subs(all)), { look: ['한눈에'], flow: ['트리', '표'], sum: ['SQL', '함수', 'HTTP 호출'], log: ['로그', '스택'] });
  assert.ok(!main(tx({ steps })).includes('거쳐 간 서비스'));
  assert.deepEqual(main(tx({ sampledOut: true })), ['한눈에', '로그 · 스택']);
  assert.deepEqual(plain(subs(tx({ sampledOut: true }))), { look: ['한눈에'], log: ['로그'] });
});
