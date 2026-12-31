// 요청 정보와 멀티 트랜잭션 그림을 만드는 화면 코드: 나쁜 값 · 되풀이 · 끊긴 기록에서도 바르게 그리는지 본다
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = { window: {}, TREE_ID: '', C: { crit: '#c00', axis: '#999', orange: '#e60', blue: '#06c' }, Intl, URLSearchParams, decodeURIComponent,
  esc: (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`), fmtMs: (v) => `${Math.round(v)}ms`, fmtBytes: (v) => `${v} B` };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'request-view.js'), 'utf8'), ctx);
const V = ctx.window.requestView;
const row = (id, app, start, elapsed, o = {}) => ({ id: id.padEnd(12, '0'), app, service: `GET /${app}`, start, end: start + elapsed, elapsed, error: '', sqlTime: 0, apiTime: 0, st: 200, ...o });
const EVIL = '<img src=x onerror=alert(1)>"\'';

test('부른 순서대로 묶고, 같은 곳을 여러 번 부르면 상자 하나로 센다', () => {
  const a = row('a', 'web', 0, 100, { apiTime: 90 }), kid = (i, o) => row('b' + i, 'stock', 10 + i * 10, 10, { parent: a.id + '0001', sqlTime: 5, ...o });
  const g = V.group([a, kid(1), kid(2), kid(3, { error: '재고 없음', st: 500 }), row('c', 'pay', 60, 40, { parent: a.id + '0002' })]);
  assert.equal(g.length, 1);
  assert.deepEqual([...g[0].kids].map((k) => [k.app, k.rows.length, k.fails.length]), [['stock', 3, 1], ['pay', 1, 0]]);
  assert.equal(g[0].own, 30); // 100 - (10+10+10+40)
  assert.deepEqual([...g[0].leaf].map((l) => l.name), [], '부른 곳의 기록이 다 있으면 외부 서비스를 따로 적지 않는다');
  assert.equal(g[0].kids[0].leaf[0].el, 15);
});

test('부모 기록이 없거나 서로를 가리키는 잘못된 기록이 와도 멈추지 않는다', () => {
  assert.equal(V.group([row('a', 'x', 0, 5, { parent: 'ffffffffffff0000' })]).length, 1);
  const a = row('a', 'x', 0, 5), b = row('b', 'y', 1, 5); a.parent = b.id + '0000'; b.parent = a.id + '0000';
  const g = V.group([a, b, row('c', 'z', 2, 1)]);
  assert.ok(g.length >= 1);
  assert.doesNotThrow(() => V.map([a, b], a.id, () => '#000', 500));
  assert.match(V.map([a, b], a.id, () => '#000', 500), /data-tx="a0+"/, '서로를 가리켜도 그림에서 빠지지 않는다');
});

test('상자는 서로 겹치지 않고, 세 서비스는 좁은 패널에도 한눈에 들어온다', () => {
  const rows = [row('a', 'gw', 0, 200)];
  for (let i = 0; i < 6; i++) rows.push(row('b' + i, 'svc' + i, i, 20, { parent: rows[0].id + '0000', sqlTime: i % 2 ? 5 : 0 }));
  for (let i = 0; i < 4; i++) rows.push(row('c' + i, 'deep' + i, i, 5, { parent: rows[2].id + '0000' }));
  const html = V.map(rows, rows[0].id, () => '#000', 490);
  const at = [...html.matchAll(/class="tb[^"]*" style="left:([\d.]+)px;top:([\d.]+)px;width:([\d.]+)px;height:([\d.]+)px"/g)].map((m) => m.slice(1).map(Number));
  assert.equal(at.length, rows.length);
  for (const [i, p] of at.entries()) for (const q of at.slice(i + 1)) assert.ok(p[0] + p[2] <= q[0] || q[0] + q[2] <= p[0] || p[1] + p[3] <= q[1] || q[1] + q[3] <= p[1], `${p} / ${q}`);
  assert.ok(Math.max(...at.map((p) => p[0] + p[2])) <= 490);
});

test('화면에 넣는 글에 코드가 섞여 와도 그대로 글자로 보인다', () => {
  const x = { id: 'a'.repeat(12), ip: EVIL, cc: EVIL, by: { kind: 'app', name: EVIL, web: EVIL, page: EVIL, sid: EVIL }, http: { m: EVIL, url: '/' + EVIL + '?' + encodeURIComponent(EVIL) + '=' + encodeURIComponent(EVIL), st: 302, to: EVIL, rt: EVIL, rl: 3, body: JSON.stringify({ [EVIL]: [EVIL] }), h: { host: EVIL, referer: EVIL, accept: EVIL } } };
  for (const h of [V.info(x), V.info({ ...x, http: { ...x.http, body: 'a=' + EVIL } }), V.info({ ...x, http: { ...x.http, body: '(' + EVIL + ')' } }), V.whoHtml(x, { id: EVIL, app: EVIL, service: EVIL }), V.whoHtml({ ...x, by: {} }, null), V.map([row('a', EVIL, 0, 1, { service: EVIL, error: EVIL })], '', () => '#000', 400)]) assert.ok(!h.includes('<img'), h.slice(0, 200));
});

test('요청 정보: 푼 값 · 가린 값 · 끊긴 요청을 사람 말로 적고, curl 은 따옴표를 지킨다', () => {
  const x = { id: 'a'.repeat(12), http: { m: 'POST', url: '/%EC%A3%BC%EB%AC%B8?q=%ED%82%A4+%EB%B3%B4%EB%93%9C&token=***&bad=%E0%A4%A', st: 404, h: { host: 'shop.test', 'content-type': 'application/json' }, body: '{"name":"it\'s"}' } };
  const h = V.info(x);
  assert.match(h, /\/주문/); assert.match(h, /키 보드/); assert.match(h, /가림/); assert.match(h, /없는 주소/); assert.match(h, /%E0%A4%A/);
  assert.match(V.info({ id: 'b', http: { m: 'GET', url: '/', h: {}, cut: true } }), /답을 받기 전에 끊김/);
  assert.equal(V.curl(x), `curl -X POST 'http://shop.test${x.http.url}' -H 'content-type: application/json' --data '{"name":"it'\\''s"}'`);
  assert.match(V.info({ id: 'c' }), /WATCHING_HTTP_DETAIL/);
  assert.equal(V.info({ id: 'c', otel: true }), '');
});

test('호출 그림에서 고른 상자의 요약: 보던 요청이면 옮겨 가는 단추가 없고, 다른 요청이면 단추로만 간다', () => {
  const EVIL = '"><img src=x onerror=1>', rows = [{ id: 'a', app: 'shop', service: 'POST /orders', elapsed: 380 }, { id: EVIL, app: EVIL, service: EVIL, elapsed: 250, error: EVIL, st: 500 }];
  assert.doesNotMatch(V.pickLine(rows, 'a', 'a', () => '#000'), /data-go/);
  const h = V.pickLine(rows, 'a', EVIL, () => '#000');
  assert.match(h, /data-go/); assert.match(h, /실패 500/); assert.doesNotMatch(h, /<img/);
  assert.equal(V.pickLine(rows, 'a', 'none', () => '#000'), '');
});
