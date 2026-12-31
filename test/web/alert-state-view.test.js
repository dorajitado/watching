// 화면의 상태 판정: 수집 서버에 켜진 알림이 있으면 "정상"이라고 하지 않는다 / 요청 상세의 보이는 탭은 다섯을 넘지 않는다
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', 'web', f), 'utf8');
const src = read('app.js'), from = src.indexOf('const FIRING = {'), to = src.indexOf('let firingNo');
assert.ok(from > 0 && to > from, 'app.js 에서 판정 부분을 찾지 못했다');
const load = () => vm.runInNewContext(`const CALM = new Set(['ok', 'idle', 'unknown']); const MENUS = { server: [['dash'], ['proc'], ['disk']], app: [['dash'], ['tx'], ['err']], db: [['dash'], ['sessions']] };\n${src.slice(from, to)}\n({ FIRING, withAlerts, set(list) { FIRING.at = Date.now(); FIRING.by = new Map(); for (const f of list) { const k = f.target.kind + ':' + f.target.name; FIRING.by.set(k, [...(FIRING.by.get(k) || []), f]); } } })`);
const ok = { level: 'ok', reasons: [], page: 'dash' };
const f = (key, level, kind, name) => ({ key, level, title: key, detail: '', target: { kind, name } });
const plain = (v) => JSON.parse(JSON.stringify(v));

test('켜진 알림이 있으면 그 등급이 되고, 풀리면 정상으로 돌아온다', () => {
  const v = load(), sv = { kind: 'server', name: 'web' };
  v.set([f('custom:1:web', 'warning', 'server', 'web'), f('disk:web:/', 'critical', 'server', 'web'), f('slow:shop', 'serious', 'app', 'shop')]);
  assert.deepEqual(plain(v.withAlerts(sv, ok)), { level: 'critical', reasons: ['disk:web:/', 'custom:1:web'], page: 'disk' });
  assert.equal(v.withAlerts({ kind: 'app', name: 'shop' }, ok).level, 'serious', '경고는 경고로');
  assert.equal(v.withAlerts({ kind: 'app', name: 'pay' }, ok).level, 'ok', '다른 대상에는 번지지 않는다');
  v.set([]);
  assert.equal(v.withAlerts(sv, ok).level, 'ok');
  assert.equal(v.withAlerts(sv, { level: 'warning', reasons: ['x'], page: 'proc' }).level, 'ok', '화면이 알림보다 먼저 바뀌지 않는다');
});

test('알림 목록을 받지 못했으면 정상이라고 하지 않고, 끊긴 대상은 끊긴 것으로 남는다', () => {
  const v = load(), t = { kind: 'server', name: 'web' };
  assert.equal(v.withAlerts(t, ok).level, 'unknown');
  v.set([f('alive:server:web', 'critical', 'server', 'web')]);
  v.FIRING.at = Date.now() - 60000;
  assert.equal(v.withAlerts(t, ok).level, 'unknown', '오래된 목록은 믿지 않는다');
  v.set([f('alive:server:web', 'critical', 'server', 'web')]);
  assert.deepEqual(plain(v.withAlerts(t, { level: 'off', reasons: ['끊김'], page: 'dash' })), { level: 'off', reasons: ['끊김'], page: 'dash' });
});

test('요청 상세: 보이는 탭은 다섯 이하이고, 서비스가 하나면 "거쳐 간 서비스"가 없다', () => {
  const ctx = { window: {}, TREE_ID: '', C: { series: [] }, Intl, URL, Blob, setTimeout, esc: String, fmtBytes: String, fmtMs: String, showVal: String };
  vm.runInNewContext(read('views/app/tx-view.js'), ctx);
  const x = { id: 'a', trace: 't', steps: [{ t: 'sql', name: 'q', off: 0, el: 1 }, { t: 'api', kind: 'redis', name: 'Redis GET', off: 1, el: 1 }] };
  const mains = [...ctx.window.txView.shell(x, '', '').matchAll(/data-main="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(mains, ['look', 'flow', 'sum', 'log']);
  for (const id of ['look', 'all', 'step', 'tree', 'multi', 'stk', 'fn', 'sql', 'api', 'mq', 'log']) assert.ok(ctx.window.txView.shell(x, '', '').includes(`data-pane="${id}"`), id + ' 칸이 있어야 한다');
});
