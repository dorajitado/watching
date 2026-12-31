// 단위 테스트: 상태가 없는 함수들 (밖에서 온 값 다듬기, 알림 기준의 틀). 서버를 띄우지 않아 바로 끝난다.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const C = require('../../collector/core/clean');
const { DEFAULT_RULES, mergeRules } = require('../../collector/alert/rules');

test('badName: 객체의 기본 속성 이름과 빈 이름은 대상 이름으로 쓰지 못한다', () => {
  for (const n of ['constructor', '__proto__', 'toString', 'hasOwnProperty', '', null, undefined, 5, {}]) assert.equal(C.badName(n), true, String(n));
  for (const n of ['web-01', '한글 서버', 'a']) assert.equal(C.badName(n), false, n);
});

test('strict: 글자가 올 자리가 아닌 곳의 글자는 버리고, 숫자와 정해진 글자 칸은 남긴다', () => {
  const out = C.strict({ type: 'server', agent: 'sv', cpu: 12, cores: ['<img src=x onerror=alert(1)>', 7], memUsed: '<script>', name: 'ok', disks: [{ name: 'C:', total: 10, used: '<b>' }] });
  assert.equal(out.type, 'server');
  assert.equal(out.agent, 'sv');
  assert.equal(out.cpu, 12);
  assert.ok(!JSON.stringify(out).includes('<'), JSON.stringify(out));
  assert.equal(out.disks[0].name, 'C:');
});

test('num · numKeys: 숫자로 읽히는 글자는 숫자로, 아니면 기본값으로', () => {
  assert.equal(C.num('15'), 15);
  assert.equal(C.num('abc'), 0);
  assert.equal(C.num(undefined, 7), 7);
  assert.equal(C.num(Infinity, 3), 3);
  const o = C.numKeys({ rows: '15', status: '200', name: '15' });
  assert.equal(o.rows, 15);
  assert.equal(o.status, 200);
  assert.equal(o.name, '15', '숫자 칸이 아닌 것은 그대로 둔다');
});

test('cleanTx: 번호가 없으면 버리고, 빠진 값은 채우고, 터무니없는 값은 자른다', () => {
  assert.equal(C.cleanTx(null), null);
  assert.equal(C.cleanTx([]), null);
  assert.equal(C.cleanTx({ service: 'x' }), null, '번호 없음');
  const t = C.cleanTx({ id: 42, elapsed: '1e12', end: 1000, error: false, steps: [{ name: 5, off: -3, el: 'x', err: false }, 'bad', null] });
  assert.equal(t.id, '42');
  assert.equal(t.service, '(이름 없음)');
  assert.equal(t.elapsed, 86400000, '하루로 자른다');
  assert.equal(t.error, null);
  assert.equal(t.steps.length, 1);
  assert.deepEqual({ t: t.steps[0].t, name: t.steps[0].name, off: t.steps[0].off, el: t.steps[0].el, err: t.steps[0].err }, { t: 'method', name: '5', off: 0, el: 0, err: null });
  assert.equal(C.cleanTx({ id: 'a', service: 'S'.repeat(999) }).service.length, 300);
});

test('shapeServer: 값이 빠진 지표도 화면이 기대하는 모양이 된다', () => {
  const m = C.shapeServer({ type: 'server', agent: 'sv' });
  assert.deepEqual([m.cpu, m.memTotal, m.memUsed, m.netRx, m.netTx], [0, 0, 0, 0, 0]);
  assert.deepEqual(m.cores, []);
  assert.deepEqual(m.disks, []);
  const g = C.shapeServer({ cpu: -5, cores: [150, 'x', 40], disks: [{ mount: '/', total: '100', used: 30 }, 'bad'], gpu: [{ util: 250 }], load: 'x' });
  assert.equal(g.cpu, 0);
  assert.deepEqual(g.cores, [100, 0, 40]);
  assert.deepEqual(g.disks, [{ mount: '/', name: '/', total: 100, used: 30 }]);
  assert.equal(g.gpu[0].util, 100);
  assert.equal(g.gpu[0].name, 'GPU');
  assert.equal(g.load, null);
});

test('shapeProcs: 실행 중인 프로그램 목록(cmds)은 글자 배열 그대로 남긴다', () => {
  const m = C.shapeProcs({ list: [{ name: 'node', cpu: '3' }, 'bad'], cmds: ['node loadgen.js', 5, 'nginx'], ports: [80], names: { node: 1 } });
  assert.deepEqual(m.cmds, ['node loadgen.js', 'nginx']);
  assert.deepEqual(m.ports, [80]);
  assert.equal(m.list.length, 1);
  assert.equal(m.list[0].cpu, 3);
  const bad = C.shapeProcs({ cmds: 'x', ports: 'x', names: [] });
  assert.equal(bad.cmds, undefined);
  assert.equal(bad.ports, undefined);
  assert.equal(bad.names, undefined);
  assert.deepEqual(bad.list, []);
});

test('oneLine · mailAddrs · dec: 줄바꿈 · 잘못된 주소 · 잘못된 % 표기를 걸러 낸다', () => {
  assert.equal(C.oneLine('a\r\nb  ', 10), 'ab');
  assert.equal(C.oneLine(null, 10), '');
  assert.equal(C.oneLine('abcdef', 3), 'abc');
  assert.deepEqual(C.mailAddrs('a@b.c, bad; d@e.f <x@y>'), ['a@b.c', 'd@e.f']);
  assert.equal(C.dec('%ED%95%9C'), '한');
  assert.equal(C.dec('%E0%A4%A'), '');
});

test('cleanOrigins: 허용 주소는 소문자 · 끝의 / 없이, 형식이 틀린 것은 버린다', () => {
  const out = C.cleanOrigins(['HTTPS://Shop.Example.com/', 'https://shop.example.com', 'javascript:alert(1)', '*.example.com', 'http://localhost:7701', '', 5]);
  assert.ok(out.includes('https://shop.example.com'));
  assert.ok(out.includes('http://localhost:7701'));
  assert.equal(out.filter((o) => o === 'https://shop.example.com').length, 1, '겹치는 것은 하나로');
  assert.ok(!out.some((o) => o.includes('javascript')));
  assert.deepEqual(C.cleanOrigins('nope'), []);
});

test('isLocal: 같은 PC 의 요청만, 프록시를 거친 것은 아니다', () => {
  const req = (addr, headers = {}) => ({ socket: { remoteAddress: addr }, headers });
  assert.equal(C.isLocal(req('127.0.0.1')), true);
  assert.equal(C.isLocal(req('::1')), true);
  assert.equal(C.isLocal(req('10.0.0.5')), false);
  assert.equal(C.isLocal(req('127.0.0.1', { 'x-forwarded-for': '1.2.3.4' })), false);
  assert.equal(C.isLocal(req('127.0.0.1', { via: '1.1 proxy' })), false);
});

test('mergeRules: 모르는 항목은 버리고, 숫자가 아닌 값은 기본값을 쓴다', () => {
  assert.deepEqual(mergeRules(null), DEFAULT_RULES);
  const before = JSON.stringify(DEFAULT_RULES);
  const r = mergeRules({ server: { cpu: { on: false, value: '70', for: 99999 }, mem: { value: 'abc' }, nope: { on: true, value: 1 } }, hacked: true, webhook: { url: ' http://x/y\r\n', levels: ['critical', 'nope'] }, mail: { to: 'a@b.c, bad' } });
  assert.deepEqual(r.server.cpu, { on: false, value: 70, for: 3600 });
  assert.equal(r.server.mem.value, DEFAULT_RULES.server.mem.value);
  assert.equal(r.server.nope, undefined);
  assert.equal(r.hacked, undefined);
  assert.ok(!/[\r\n]/.test(r.webhook.url));
  assert.ok(!r.webhook.levels.includes('nope'));
  assert.equal(JSON.stringify(DEFAULT_RULES), before, '기본값 자체는 바뀌지 않는다');
});

test('mergeRules: 화면이 비밀번호를 비워 보내면 저장된 것을 유지한다', () => {
  const r = mergeRules({ mail: { host: 'smtp.example.com', pass: '' } }, 'kept-secret');
  assert.equal(r.mail.pass, 'kept-secret');
  assert.equal(mergeRules({ mail: { pass: 'new-one' } }, 'kept-secret').mail.pass, 'new-one');
});

test('strict: 런타임 지표의 언어 표시(lang)는 글자로 남긴다', () => {
  const rt = C.strict({ lang: 'java', heap: 100, gc: 'G1', cpu: '<b>' });
  assert.equal(rt.lang, 'java');
  assert.equal(rt.heap, 100);
  assert.equal(rt.cpu, null, '숫자 칸의 글자는 여전히 버린다');
});

test('정기 보고서: 보낼 시각에 꺼져 있었으면 켜진 뒤에 보낸다 (하루에 한 번만)', () => {
  const saved = {};
  const report = require('../../collector/report/report')({ storage: { getSetting: (k) => saved[k], setSetting: (k, v) => { saved[k] = v; } }, targets: new Map() });
  const at = (d, h) => new Date(2026, 11, d, h, 30).getTime(); // 2026년 12월 d일 h시 30분. 12월 28일이 월요일
  report.setSched({ daily: true, weekly: true, hour: 9 }, at(27, 13));
  assert.deepEqual(report.due(at(27, 14)), [], '켜자마자 지난 기간의 보고서를 보내지 않는다');
  assert.deepEqual(report.due(at(30, 8)).map((x) => x.title).sort(), ['일일 보고서', '주간 보고서'], '어제 9시 · 지난 월요일 9시 것을 아직 안 보냈다');
  assert.deepEqual(report.due(at(30, 8)), [], '같은 것을 두 번 보내지 않는다');
  const late = report.due(at(30, 13)); // 9시에 꺼져 있다가 13시에 켜짐
  assert.deepEqual(late.map((x) => x.title), ['일일 보고서']);
  assert.equal(late[0].to, new Date(2026, 11, 30).getTime(), '어제 하루치');
  assert.equal(late[0].to - late[0].from, 86400000);
  assert.deepEqual(report.due(at(30, 23)), []);
  assert.deepEqual(report.due(at(31, 9)).map((x) => x.title), ['일일 보고서']);
});

test('errKey: "HTTP 500" 의 숫자는 지우지 않고, 값으로 들어간 숫자만 지운다', () => {
  const { errKey, norm } = require('../../collector/app/errkey');
  assert.equal(norm('HTTP 500'), 'HTTP 500');
  assert.equal(norm('주문 1024 · HTTP 502'), '주문 ? · HTTP 502');
  assert.notEqual(errKey({ error: 'HTTP 500' }).key, errKey({ error: 'HTTP 404' }).key);
  const py = errKey({ error: 'ValueError: x', steps: [{ t: 'method', stack: 'ValueError: x\n    at dispatch (site-packages/flask/app.py:9:1)\n    at pay (/srv/app.py:6:1)' }] });
  assert.match(py.at, /^pay · /, '프레임워크가 아니라 애플리케이션의 줄을 가리킨다');
});
