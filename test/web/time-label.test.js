// 화면에 적는 시각: 초가 빠지거나, 지난 날의 일인데 날짜가 빠지면 어느 때의 값인지 알 수 없다
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const pick = (re) => { const m = re.exec(src); assert.ok(m, '화면 코드에서 찾지 못했습니다: ' + re); return m[0]; };
const F = vm.runInNewContext([pick(/^const pad2 = .*$/m), pick(/^const fmtTime = [^]*?^};$/m), pick(/^const fmtSpan = .*$/m), pick(/^const fmtStamp = .*$/m), pick(/^const fmtPoint = .*$/m), '({ fmtTime, fmtSpan, fmtStamp, fmtPoint })'].join('\n'), { Date });
const noon = (days = 0) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(12, 48, 7, 0); return d.getTime(); };
const md = (t) => `${new Date(t).getMonth() + 1}/${new Date(t).getDate()} `;

test('고른 구간의 값에도 초가 나온다. 오늘이 아니면 날짜가 앞에 붙는다', () => {
  assert.equal(F.fmtStamp(noon()), '12:48:07');
  assert.equal(F.fmtStamp(noon(-1)), md(noon(-1)) + '12:48:07');
  assert.equal(F.fmtPoint(noon(), 60000), '12:48:07');
  assert.equal(F.fmtPoint(noon(-1), 3600000), md(noon(-1)) + '12:48:07');
});

test('점 하나가 1분 넘게 모은 값인 긴 기간에서는 초를 적지 않는다', () => {
  assert.equal(F.fmtPoint(noon(), 86400000), '12:48');
  assert.equal(F.fmtPoint(noon(-1), 7 * 86400000), md(noon(-1)) + '12:48');
});

test('구간의 이름: 짧으면 초까지, 길면 분까지', () => {
  assert.equal(F.fmtSpan(noon(), noon() + 60000), '12:48:07 ~ 12:49:07');
  assert.equal(F.fmtSpan(noon(), noon() + 3600000), '12:48 ~ 13:48');
  assert.equal(F.fmtSpan(noon(-1), noon(-1) + 60000), md(noon(-1)) + '12:48:07 ~ 12:49:07');
});
