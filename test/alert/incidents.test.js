// 문제별 알림 기록 · 웹훅 여러 곳 · 보낸 기록 · 직접 만든 조건(고치기, 끄기, 묶기, 횟수) · URL 단계별 시간과 멈추기
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { start } = require('../helper');

let c, rx, site, slow = 0, fail = false;
const got = [];
const until = async (f, ms = 12000) => { const t = Date.now(); for (;;) { const v = await f(); if (v) return v; if (Date.now() - t > ms) return v; await new Promise((r) => setTimeout(r, 150)); } };
const sv = (agent, o) => c.ingest({ type: 'server', agent, t: Date.now(), cpu: 10, memTotal: 100, memUsed: 10, disks: [], cores: [], ...o });
const list = async (q = '', who) => (await c.get('/api/incidents?' + q, who)).json;
const rule = (o) => c.post('/api/custom-rules', o);
before(async () => {
  rx = http.createServer((q, r) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => { got.push([q.url, JSON.parse(b).text]); r.writeHead(q.url === '/bad' ? 404 : 200); r.end(); }); });
  await new Promise((r) => rx.listen(0, '127.0.0.1', r));
  site = http.createServer((q, r) => setTimeout(() => { r.writeHead(fail ? 500 : 200); r.end('hello'); }, slow));
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  c = await start();
});
after(async () => { await c.stop(); rx.closeAllConnections(); rx.close(); site.closeAllConnections(); site.close(); });

test('문제 하나가 한 줄: 발생 · 해소 · 이어진 시간 · 확인한 사람이 남고, 웹훅은 받는 곳마다 등급과 대상을 따로 본다', async () => {
  const b = `http://127.0.0.1:${rx.address().port}`;
  const saved = (await c.post('/api/settings', { rules: { server: { cpu: { on: true, value: 85, for: 0 } }, webhook: { url: b + '/all', levels: ['critical', 'warning', 'ok'], more: [
    { name: 'DBA', url: b + '/db', levels: ['critical', 'warning', 'ok'], target: 'server:db-1' }, { name: '막힘', url: b + '/bad', levels: ['warning'], target: '' }, { url: 'ftp://x', levels: ['ok'] } ] } } })).json;
  assert.equal(saved.rules.webhook.more.length, 2, '주소가 아닌 것은 버린다');
  await sv('web-1', { cpu: 97 }); await sv('db-1', { cpu: 98 });
  const open = await until(async () => { const l = (await list('state=open')).list; return l.length === 2 && l; });
  const w = open.find((x) => x.target.name === 'web-1');
  assert.equal(w.until, null); assert.match(w.detail, /97%.*기준 85%/);
  const key = (await c.get('/api/firing')).json.firing.find((f) => f.target.name === 'web-1').key;
  assert.equal((await c.post('/api/ack', { key, owner: '김담당', note: '보는 중' })).status, 200);
  await sv('web-1', { cpu: 20 });
  const done = await until(async () => (await list('state=closed&name=web-1')).list[0]);
  assert.ok(done.until >= done.t); assert.equal(done.ack.owner, '김담당'); assert.equal(done.id, w.id, '새 줄이 아니라 같은 줄이 닫힌다');
  assert.equal((await list('q=' + encodeURIComponent('김담당'))).list.length, 1);
  await until(() => got.some(([u]) => u === '/db') && got.filter(([u]) => u === '/all').length >= 3);
  assert.ok(got.filter(([u]) => u === '/db').every(([, t]) => /db-1/.test(t)), '정한 대상의 것만 간다');
  assert.ok(got.some(([u, t]) => u === '/all' && /#\/server\/web-1/.test(t)), '바로 가는 주소가 들어 있다');
  const log = await until(async () => { const l = (await c.get('/api/send-log')).json.list; return l.some((x) => !x.ok && /404/.test(x.error)) && l; });
  assert.ok(log.some((x) => x.ok && /^DBA \(127/.test(x.dest))); assert.ok(!JSON.stringify(log).includes('/db"'), '웹훅 주소 전체는 남기지 않는다');
  const viewer = await c.user('viewer');
  assert.equal((await c.get('/api/send-log', viewer)).status, 403);
  const part = await c.user('viewer', ['server:db-1']);
  assert.ok((await list('', part)).list.every((x) => x.target && x.target.name === 'db-1'), '볼 수 있는 대상의 문제만');
  assert.deepEqual((await c.get('/api/settings', viewer)).json.rules.webhook.more, []);
});

test('직접 만든 조건: 고치고, 끄고, 두 조건을 묶고, 몇 번째인지 센다', async () => {
  let r = await rule({ add: { kind: 'server', target: 'm-1', metric: 'cpu', op: '>=', value: 50, for: 0, level: 'warning', name: '둘 다', and: [{ metric: 'mem', op: '>=', value: 70 }, { metric: '없는것', value: 1 }], join: 'and' } });
  assert.equal(r.status, 200); const id = r.json.rules[0].id; assert.equal(r.json.rules[0].and.length, 1);
  const on = async () => ((await c.get('/api/firing')).json.firing.find((f) => f.title === '둘 다') || null);
  await sv('m-1', { cpu: 60 }); await new Promise((x) => setTimeout(x, 300)); assert.equal(await on(), null, '하나만 맞으면 울리지 않는다');
  await sv('m-1', { cpu: 60, memUsed: 80 }); const f = await until(on); assert.match(f.detail, /CPU.*메모리/);
  r = await rule({ edit: { id, on: false } }); assert.equal(r.json.rules[0].on, false); assert.equal(r.json.rules[0].value, 50, '나머지는 그대로');
  assert.equal(await on(), null, '끄면 알림도 내린다');
  assert.ok((await list('state=open&name=m-1')).list.every((x) => x.title !== '둘 다'), '기록도 닫힌다');
  await rule({ edit: { id, on: true, join: 'or' } }); await sv('m-1', { cpu: 60 }); assert.ok(await until(on), '하나라도 맞으면 울린다');
  await rule({ edit: { id, metric: 'mem', and: [], times: 3, within: 5 } }); // CPU 는 2초 평균으로 보므로 메모리로 시험한다
  for (let i = 0; i < 2; i++) { await sv('m-1', { memUsed: 60 }); await sv('m-1', { memUsed: 60 }); await sv('m-1', { memUsed: 5 }); }
  await new Promise((x) => setTimeout(x, 200)); assert.equal(await on(), null, '두 번째까지는 울리지 않는다');
  await sv('m-1', { memUsed: 60 }); assert.match((await until(on)).detail, /5분 동안 3번/);
  assert.equal((await rule({ edit: { id: 'no', value: 1 } })).status, 400);
});

test('URL: 어느 단계에 시간이 들었는지 남고, 멈추면 알림이 내려가고 다시 시작하면 바로 확인한다', async () => {
  const url = `http://127.0.0.1:${site.address().port}/`; slow = 250;
  await c.post('/api/settings', { rules: { url: { fail: { on: true, value: 1 } } } });
  assert.equal((await c.post('/api/urls', { name: 'home', url, interval: 10, slow: 100 })).status, 200);
  const last = async () => ((await c.snapshot()).urls.home || { checks: [] }).checks.at(-1);
  const x = await until(last); assert.equal(x.ph.length, 5); assert.ok(x.ph[3] >= 230 && x.ph[0] === 0, JSON.stringify(x.ph));
  const open = () => list('state=open&kind=url').then((l) => l.list[0]);
  assert.match((await until(open)).detail, /첫 응답 기다림에 2\d\dms/);
  assert.equal((await c.post('/api/urls', { name: 'home', off: true, edit: true })).status, 200);
  assert.equal(await open(), undefined, '멈추면 알림도 내린다'); assert.equal((await c.snapshot()).urls.home.off, true);
  fail = true; const t = Date.now(); await c.post('/api/urls', { name: 'home', off: false, edit: true });
  const y = await until(async () => { const v = await last(); return v && v.t > t && v; }, 4000); assert.equal(y.ok, false); assert.equal(y.error, 'HTTP 500');
  const bad = await until(async () => { const l = (await c.get('/api/url-checks?name=home&bad=1')).json.list; return l.length === 2 && l; }); assert.equal(bad[0].status, 500); assert.equal(bad[1].slow, true);
  const part = await c.user('viewer', ['server:db-1']); assert.equal((await c.get('/api/url-checks?name=home', part)).status, 403);
});
