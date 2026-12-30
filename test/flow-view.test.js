// 호출 트리 화면: 부른 순서 · 안쪽에 든 SQL/외부 호출 수 · 함수별 합계가 맞는가
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const window = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../web/flow-view.js'), 'utf8'), {
  window, esc, C: { blue: '#00f', orange: '#f80', crit: '#f00' }, fmtMs: (v) => `${v}ms`, showVal: String,
  localStorage: { getItem: () => null, setItem() {} }, document: { body: { classList: { contains: () => false } } },
});
const { tree, byFn } = window.flowView;

// API 하나가 함수 셋을 부르고, 함수마다 DB 를 부른다. 셋째 함수는 외부 호출까지 하고 실패한다
const m = (name, p, off, el, more) => ({ t: 'method', name, src: `${name}.js:1`, p, off, el, ...more });
const sql = (name, p, off, el, more) => ({ t: 'sql', name, target: 'shop@pg', p, off, el, ...more });
const order = () => ({
  id: 'a', service: 'POST /orders', elapsed: 100, steps: [
    m('checkUser', -1, 0, 10), sql('SELECT * FROM users', 0, 1, 8),
    m('takeStock', -1, 10, 30), sql('SELECT qty', 2, 11, 5), sql('UPDATE stock', 2, 16, 20, { n: 3 }),
    m('pay', -1, 40, 58, { err: '한도 초과' }), m('saveBill', 5, 41, 10), sql('INSERT bill', 6, 42, 9), { t: 'api', name: 'POST /pay', target: 'pay:80', p: 5, off: 52, el: 45 },
  ],
});
const at = (t, name) => t.nodes.find((n) => n.s.name === name);
const plain = (v) => JSON.parse(JSON.stringify(v)); // vm 안에서 만든 값은 원형이 달라 그대로 견줄 수 없다

test('함수마다 안에서 부른 SQL · 외부 호출 수를 따로 센다', () => {
  const t = tree(order());
  assert.deepStrictEqual(plain(t.top.map((n) => n.s.name)), ['checkUser', 'takeStock', 'pay']);
  assert.deepStrictEqual(plain(at(t, 'checkUser').c), { rows: 1, sql: 1, api: 0, bad: false });
  assert.deepStrictEqual(plain(at(t, 'takeStock').c), { rows: 2, sql: 4, api: 0, bad: false }, '같은 SQL 3번은 3번으로 센다');
  assert.deepStrictEqual(plain(at(t, 'pay').c), { rows: 3, sql: 1, api: 1, bad: true }, '함수의 함수가 부른 것까지, 실패 표시도');
});

test('함수별 합계: 직접 부른 것만 세고, 여러 번 불린 함수는 한 줄로 모은다', () => {
  const x = order();
  x.steps.push(m('checkUser', -1, 98, 2), sql('SELECT * FROM users', 9, 98, 1));
  const t = tree(x), list = byFn([{ x, t, id: 'r' }]);
  const of = (name) => list.find((r) => r.name === name);
  assert.strictEqual(of('checkUser').n, 2);
  assert.strictEqual(of('checkUser').sql, 2);
  assert.strictEqual(of('checkUser').sqlMs, 9);
  assert.strictEqual(of('takeStock').sql, 4);
  assert.strictEqual(of('pay').sql, 0, 'saveBill 이 부른 SQL 은 saveBill 의 것이다');
  assert.strictEqual(of('saveBill').sql, 1);
  assert.strictEqual(of('pay').api, 1);
  for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].sum >= list[i].sum, '시간을 많이 쓴 함수가 먼저');
});

test('구간이 없거나 부른 쪽 번호가 어긋난 기록도 트리가 만들어진다', () => {
  assert.strictEqual(tree({ id: 'e', service: 'x', elapsed: 5, steps: [] }).top.length, 0);
  const t = tree({ id: 'e', service: 'x', elapsed: 5, steps: [m('a', 7, 0, 1), sql('b', 1, 0, 1), m('c', undefined, 0, 1)] });
  assert.strictEqual(t.nodes.length, 3);
});
