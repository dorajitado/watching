// 호출 관계도: 여러 앱의 관계를 하나로 잇기 · 같은 상대는 상자 하나 · 서로 부르는 경우 · 자리 잡기
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

const window = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../web/views/app/map-view.js'), 'utf8'), { window, C: {}, fmtMs: String, esc: String });
const { build, layout } = window.mapView;

const e = (from, to, kind = 'sql', calls = 10) => ({ from, to, kind, calls, perSec: calls / 60, avg: 1, errRate: 0 });
const user = (to) => e('사용자', to, 'user');
const make = (apps, me, host) => { const g = build(me, (n) => apps[n], host && ((n) => host[n])); return { g, l: layout(g) }; };
const lines = (g) => Array.from(g.links, (k) => `${g.nodes.get(k.from).name}>${g.nodes.get(k.to).name}${k.back ? ' (되돌아감)' : ''}`).sort();
const named = (l, name) => [...l.boxes.values()].filter((b) => b.name === name);
// 상자끼리 겹치지 않고, 건너뛰는 선은 남의 상자를 지나지 않는다
function clean(l) {
  const list = [...l.boxes.values(), ...l.left];
  for (const a of list) {
    assert.ok(Number.isFinite(a.x + a.y) && a.x >= 0 && a.x + a.w <= l.W && a.y - a.h / 2 >= 0 && a.y + a.h / 2 <= l.H, `${a.name} 이 그림 밖`);
    for (const b of list) if (a !== b) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || Math.abs(a.y - b.y) >= (a.h + b.h) / 2, `${a.name} 과 ${b.name} 이 겹침`);
    for (const k of l.links) for (const p of k.via || []) assert.ok(p.x !== a.x || Math.abs(a.y - p.y) >= a.h / 2, `선이 ${a.name} 을 지나감`);
  }
}

test('부른 앱이 부른 DB 까지 이어지고, 두 앱이 함께 쓰는 DB 는 상자 하나에 선이 둘', () => {
  const { g, l } = make({
    shop: [user('shop'), e('shop', 'shop@db'), e('shop', 'pay', 'app'), e('shop', 'points@mysql')],
    pay: [e('shop', 'pay', 'app'), e('pay', 'points@mysql')],
  }, 'shop');
  assert.deepStrictEqual(lines(g), ['pay>points@mysql', 'shop>pay', 'shop>points@mysql', 'shop>shop@db']);
  assert.strictEqual(named(l, 'points@mysql').length, 1);
  const p = named(l, 'points@mysql')[0];
  assert.strictEqual(p.into.length, 2);
  assert.notStrictEqual(p.into[0].y, p.into[1].y, '선은 저마다 자기 줄에 닿는다');
  assert.ok(p.x > named(l, 'pay')[0].x, '부른 앱보다 오른쪽');
  clean(l);
});

test('localhost 는 서버마다 다른 곳이다: 같은 서버의 앱끼리만 상자를 합친다', () => {
  const apps = { a: [e('a', 'b', 'app'), e('a', 'x@localhost')], b: [e('b', 'x@localhost')] };
  assert.strictEqual(named(make(apps, 'a', { a: 's1', b: 's2' }).l, 'x@localhost').length, 2);
  assert.strictEqual(named(make(apps, 'a', { a: 's1', b: 's1' }).l, 'x@localhost').length, 1);
  assert.strictEqual(named(make(apps, 'a').l, 'x@localhost').length, 2, '어느 서버인지 모르면 합치지 않는다');
});

test('이름을 모르는 상대와 볼 수 없는 앱은 합치지 않고, 그 뒤를 잇지도 않는다', () => {
  const H = '볼 수 없는 애플리케이션';
  const { g, l } = make({ a: [e('a', 'b', 'app'), e('a', H, 'hidden'), e('a', 'DB')], b: [e('b', H, 'hidden'), e('b', 'DB')], [H]: [e(H, '비밀@db')] }, 'a');
  assert.strictEqual(named(l, H).length, 2);
  assert.strictEqual(named(l, 'DB').length, 2);
  assert.ok(![...g.nodes.values()].some((n) => n.name === '비밀@db'));
  clean(l);
});

test('서로 부르는 앱: 끝없이 이어지지 않고, 되돌아가는 선은 따로 그린다', () => {
  const { g, l } = make({
    a: [e('d', 'a', 'app'), e('a', 'b', 'app')], b: [e('b', 'c', 'app'), e('b', 'b', 'app')], c: [e('c', 'b', 'app'), e('c', 'd', 'app'), e('c', 'a', 'app')], d: [e('d', 'a', 'app')],
  }, 'a');
  assert.deepStrictEqual(lines(g), ['a>b', 'b>b (되돌아감)', 'b>c', 'c>a (되돌아감)', 'c>b (되돌아감)', 'c>d'], '왼쪽에 이미 있는 d→a 는 또 그리지 않는다');
  clean(l);
});

test('깊고 넓은 관계: 정한 만큼만 그리고 상자가 겹치지 않는다', () => {
  const apps = {};
  for (let i = 0; i < 40; i++) {
    const me = 'app' + i, out = [e(me, `db${i % 7}@pg`), e(me, 'cache:6379', 'redis')];
    for (const j of [i + 1, i * 2 + 1, i * 3 + 2, i - 5]) if (j >= 0 && j < 40 && j !== i) out.push(e(me, 'app' + j, 'app', 100 - j));
    apps[me] = out;
  }
  const t = performance.now(), { g, l } = make(apps, 'app0');
  assert.ok(performance.now() - t < 300);
  assert.ok(g.deeper > 0);
  assert.ok(g.nodes.size <= 60, String(g.nodes.size));
  clean(l);
  const line = {}; for (let i = 0; i < 20; i++) line['n' + i] = [e('n' + i, 'n' + (i + 1), 'app')];
  const deep = make(line, 'n0');
  assert.strictEqual(deep.g.nodes.size, 6);
  assert.strictEqual(deep.g.deeper, 1);
});

test('많이 부른 것부터 고르되, 부른 횟수가 바뀌어도 상자 자리는 그대로다', () => {
  const at = (n) => { const { g, l } = make({ a: [e('a', 'x@h', 'sql', n), e('a', 'y@h', 'sql', 50), e('a', 'z@h', 'sql', 70)] }, 'a'); clean(l); return [...l.boxes.values()].map((b) => `${b.name}:${b.y}`).join(); };
  assert.strictEqual(at(1), at(99));
  const many = make({ a: Array.from({ length: 20 }, (_, i) => e('a', `d${i}@h`, 'sql', i)) }, 'a');
  assert.strictEqual(many.g.less, 6);
  assert.ok(!many.g.nodes.has('sql|d0@h') && many.g.nodes.has('sql|d19@h'));
  clean(many.l);
});

const bad = (from, to, calls, kind = 'sql') => ({ ...e(from, to, kind, calls), errRate: 100 });

test('부른 쪽이 많은 상자: 실패하는 쪽과 가장 많이 부른 쪽은 숨기지 않는다', () => {
  const apps = { hub: [] };
  for (let i = 1; i <= 9; i++) { apps.hub.push(e('hub', 's' + i, 'app')); apps['s' + i] = [i === 1 ? bad('s1', 'x@h', 1) : e('s' + i, 'x@h', 'sql', i)]; }
  const { g, l } = make(apps, 'hub'), b = named(l, 'x@h')[0];
  // hub 가 부르는 앱은 9곳이고 모두 그려진다. x@h 는 여섯 줄까지
  assert.strictEqual(b.into.length, 9);
  assert.deepStrictEqual(Array.from(b.into.slice(0, 6), (k) => g.nodes.get(k.from).name).sort(), ['s1', 's5', 's6', 's7', 's8', 's9']);
  clean(l);
});

test('못 받은 앱 · 받는 중인 앱 · 너무 많아 묻지 않은 앱은 "부른 곳이 없는 앱"과 구별된다', () => {
  const { g } = make({ a: ['b', 'c', 'd', 'x'].map((n) => e('a', n, 'app')), b: 'fail', c: 'wait', d: 'skip', x: [] }, 'a');
  const of = (n) => g.nodes.get('app|' + n);
  assert.deepStrictEqual([of('b').state, of('c').state, of('d').more, of('x').state, of('x').more], ['fail', 'wait', true, undefined, undefined]);
  assert.strictEqual(g.deeper, 1);
});

test('많아서 줄인 상대 수를 앱마다 알고, 실패하는 상대는 적게 불러도 남긴다', () => {
  const list = Array.from({ length: 12 }, (_, i) => (i ? e('b', `d${i}@h`, 'sql', i + 10) : bad('b', 'd0@h', 1)));
  const { g } = make({ a: [e('a', 'b', 'app')], b: list }, 'a');
  assert.strictEqual(g.nodes.get('app|b').less, 4);
  assert.ok(g.nodes.has('sql|d0@h'));
});

test('자기 자신을 부른 것은 한 번만 센다', () => {
  const twice = (n) => [{ ...e(n, n, 'app', 4), avg: 0 }, { ...e(n, n, 'app', 4), avg: 1.3 }];
  const far = make({ a: [e('a', 'b', 'app')], b: [e('a', 'b', 'app'), ...twice('b')] }, 'a');
  assert.deepStrictEqual(lines(far.g), ['a>b', 'b>b (되돌아감)']);
  assert.strictEqual(far.g.links.find((k) => k.back).e.avg, 1.3);
  assert.strictEqual(make({ a: twice('a') }, 'a').g.callers.length, 1);
  // 6번은 닿지도 못했다: 받은 쪽은 4번뿐이지만 부른 쪽의 10번 · 60% 실패를 보여야 한다
  const lost = make({ a: [{ ...e('a', 'a', 'app', 4), avg: 100 }, { ...e('a', 'a', 'app', 10), avg: 41, errRate: 60 }] }, 'a').g.callers;
  assert.deepStrictEqual([lost.length, lost[0].calls, lost[0].errRate], [1, 10, 60]);
});

test('그 서버 안만 가리키는 주소는 여러 모양이다', () => {
  for (const at of ['x@localhost', 'localhost:6379', '127.0.0.1:80', 'x@/var/run/postgresql', '/tmp/redis.sock', 'localhost:9092,localhost:9093', 'x@.', 'x@.\\SQLEXPRESS', 'x@(local)', '[::1]:80', 'unix:/tmp/a']) {
    const r = make({ a: [e('a', 'b', 'app'), e('a', at)], b: [e('b', at)] }, 'a', { a: 's1', b: 's2' });
    assert.strictEqual(named(r.l, at).length, 2, at);
  }
  for (const at of ['x@db', 'x@mylocalhost', 'x@localhost.example.com', 'shop@10.0.0.1', 'api.shop.com/v1', 'x@db.local']) assert.strictEqual(named(make({ a: [e('a', 'b', 'app'), e('a', at)], b: [e('b', at)] }, 'a', { a: 's1', b: 's2' }).l, at).length, 1, at);
});

test('뒤가 없는 상자도 이웃과 붙어 있다 (한 칸이 통째로 비지 않는다)', () => {
  const apps = { a: [] };
  for (let i = 1; i < 9; i++) { apps.a.push(e('a', 's' + i, 'app')); apps['s' + i] = i === 3 ? [] : [e('s' + i, 'x@h')]; }
  const ys = [...make(apps, 'a').l.boxes.values()].filter((b) => b.kind === 'app').map((b) => b.y).sort((p, q) => p - q);
  for (let i = 1; i < ys.length; i++) assert.ok(ys[i] - ys[i - 1] < 90, ys.join());
});
