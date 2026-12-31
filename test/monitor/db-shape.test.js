// 느린 쿼리: 값만 다른 같은 문장은 숫자를 어떻게 적었든 하나로 묶는다 (수집 서버와 화면이 같은 규칙을 쓴다)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const rule = (file) => { // 파일에 적힌 숫자 규칙을 그대로 꺼낸다
  const m = /\.replace\(\/((?:\\\$\\d\+\|)?\\b0x.*?)\/gi, '\?'\)/.exec(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.ok(m, file);
  return (s) => s.replace(new RegExp(m[1], 'gi'), '?');
};

for (const file of ['collector/monitor/dbmon.js', 'web/views/db/db-more.js']) {
  test(`${file}: 정수 · 소수 · 지수 · 16진수를 값으로 보고, 이름 속의 숫자는 두어야 한다`, () => {
    const f = rule(file);
    for (const v of ['3', '1.56', '1.5661234e0', '2E-7', '3e+10', '0x1F']) assert.equal(f(`SELECT SLEEP(${v})`), 'SELECT SLEEP(?)', v);
    assert.equal(f('SELECT c1, t2.e3 FROM order_2024 LIMIT 5'), 'SELECT c1, t2.e3 FROM order_2024 LIMIT ?');
  });
}
