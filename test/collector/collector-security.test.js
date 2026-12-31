// 수집 서버가 밖에서 온 값을 믿지 않는지 확인한다 (화면에 스크립트가 끼어들거나, 이름 하나로 화면이 멈추는 문제).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, sleep, sample } = require('../helper');

let c;
before(async () => { c = await start(); });
after(() => c.stop());

test('숫자가 올 자리에 넣은 HTML 은 저장하지 않는다', async () => {
  await c.ingest({ type: 'server', agent: 'xss-sv', os: 'Linux', cpu: 5, cores: ['<img src=x onerror=alert(1)>', 12, '33'], cpuCount: '<b>4</b>', memTotal: 100, memUsed: 50, disks: [{ name: '/', total: 10, used: '<i>3</i>' }], netRx: 1, netTx: 1, procCount: '<u>9</u>', info: { host: 'web-01' } });
  await c.ingest({ type: 'procs', agent: 'xss-sv', list: [{ name: 'a', cpu: '<img>', mem: 5 }], names: { '<img src=x>': 1, constructor: 2, node: 3 } });
  const sv = (await c.snapshot()).servers['xss-sv'];
  const last = sv.samples.at(-1);
  assert.deepEqual(last.cores, [0, 12, 33]);
  assert.equal(last.cpuCount, null);
  assert.equal(last.procCount, null);
  assert.equal(last.disks[0].used, 0);
  assert.equal(last.info.host, 'web-01');
  assert.equal(sv.procs.list[0].cpu, 0);
  assert.deepEqual(Object.keys(sv.procs.names).sort(), ['img src=x', 'node']);
  assert.ok(!JSON.stringify(sv).includes('onerror'));
});

test('값이 빠진 지표가 와도 화면이 기대하는 모양으로 채운다', async () => {
  assert.equal(await c.ingest({ type: 'server', agent: 'sparse-sv' }), 204);
  assert.equal(await c.ingest({ type: 'procs', agent: 'sparse-sv', list: [{ name: 'x' }, 'bad', null] }), 204);
  const sv = (await c.snapshot()).servers['sparse-sv'];
  const m = sv.samples.at(-1);
  assert.equal(m.cpu, 0);
  assert.deepEqual(m.cores, []);
  assert.deepEqual(m.disks, []);
  assert.deepEqual(sv.procs.list, [{ name: 'x', count: 1, cpu: 0, mem: 0 }]);
});

test('실행 중인 프로그램 목록(cmds · ports · names)은 그대로 전달한다', async () => {
  await c.ingest(sample('procs-sv'));
  await c.ingest({ type: 'procs', agent: 'procs-sv', list: [{ name: 'node', count: 2, cpu: 1.5, mem: 1000 }], names: { node: 2 }, cmds: ['node loadgen.js', 'node shop-api.js', 7], ports: [80, 5432] });
  const p = (await c.snapshot()).servers['procs-sv'].procs;
  assert.deepEqual(p.cmds, ['node loadgen.js', 'node shop-api.js']);
  assert.deepEqual(p.ports, [80, 5432]);
  assert.deepEqual(p.names, { node: 2 });
});

test('constructor · __proto__ 같은 이름은 대상으로 등록하지 않는다', async () => {
  await c.ingest(sample('constructor'));
  await c.ingest(sample('__proto__'));
  await c.ingest({ type: 'app', agent: 'toString', tx: [] });
  const rum = await c.req('POST', `/rum?app=constructor&key=${c.browserKey}`, { body: '{}', headers: { 'content-type': 'text/plain' } });
  assert.equal(rum.status, 400);
  const otlp = await c.post('/v1/traces', { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'constructor' } }] }, scopeSpans: [{ spans: [{ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'GET /x', kind: 2, startTimeUnixNano: String(Date.now() * 1e6), endTimeUnixNano: String((Date.now() + 5) * 1e6) }] }] }] });
  assert.equal(otlp.status, 200);
  const names = (await c.snapshot()).targets.map((t) => t.name);
  for (const bad of ['constructor', '__proto__', 'toString']) assert.ok(!names.includes(bad), bad);
});

test('형식이 잘못된 묶음은 400 으로 거절하고 서버는 계속 돈다', async () => {
  assert.equal((await c.req('POST', '/ingest', { body: '{not json', headers: { 'content-type': 'application/json' } })).status, 400);
  assert.equal(await c.ingest(null), 400);
  assert.equal(await c.ingest({ type: 'app', agent: 'odd-app', tx: [null, 5, 'x', { id: {} }, { id: 'ok1', elapsed: 'abc', steps: 'nope' }], active: 'nope' }), 204);
  const x = await c.get('/api/tx/ok1');
  assert.equal(x.status, 200);
  assert.equal(x.json.elapsed, 0);
  assert.deepEqual(x.json.steps, []);
});

test('대시보드는 이 서버의 스크립트 파일만 실행하게 한다 (CSP)', async () => {
  const page = await c.req('GET', '/login.html');
  assert.equal((await c.req('GET', '/look.js')).status, 200, '로그인 화면이 쓰는 밝기 설정 파일은 로그인 전에도 열린다');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') || '', /script-src 'self'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(page.text), '인라인 스크립트가 없어야 한다');
  assert.ok(!/\son\w+\s*=/i.test(page.text), '인라인 이벤트 처리기가 없어야 한다');
  assert.equal((await c.req('GET', '/login.js')).status, 200);
  const index = await c.get('/');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(index.text));
  assert.ok(!/\son(click|submit|error|load)\s*=/i.test(index.text));
});

test('로그인하지 않으면 조회 API 는 401, 화면은 로그인으로 보낸다', async () => {
  assert.equal((await c.req('GET', '/api/settings')).status, 401);
  assert.equal((await c.req('GET', '/stream')).status, 401);
  const home = await c.req('GET', '/');
  assert.equal(home.status, 302);
  assert.equal(home.headers.get('location'), '/login.html');
});

test('웹 폴더 밖의 파일은 주지 않는다', async () => {
  for (const p of ['/..%2fcollector%2fproject.json', '/%2e%2e/collector/server.js', '/..\\collector\\project.json']) {
    const r = await c.get(p);
    assert.ok([400, 403, 404].includes(r.status), `${p} → ${r.status}`);
    assert.ok(!r.text.includes('wk_'));
  }
});

test('프록시를 거쳐 온 요청은 같은 PC 로 보지 않는다 (키가 있어야 받는다)', async () => {
  assert.equal(await c.ingest(sample('proxy-sv')), 204);
  assert.equal(await c.ingest(sample('proxy-sv'), { 'x-forwarded-for': '203.0.113.5' }), 401);
  assert.equal(await c.ingest(sample('proxy-sv'), { 'x-forwarded-for': '203.0.113.5', 'x-watching-key': c.key }), 204);
  assert.equal(await c.ingest(sample('proxy-sv'), { 'x-forwarded-for': '203.0.113.5', 'x-watching-key': 'wk_' + '0'.repeat(36) }), 401);
});

test('다른 사이트가 보낸 설정 변경 요청은 받지 않는다', async () => {
  const noJson = await c.req('POST', '/api/urls', { body: 'name=x', as: c.admin, headers: { 'content-type': 'text/plain' } });
  assert.equal(noJson.status, 403);
  const otherOrigin = await c.req('POST', '/api/urls', { body: { name: 'x', url: 'http://example.com' }, as: c.admin, headers: { origin: 'http://evil.example' } });
  assert.equal(otherOrigin.status, 403);
  await sleep(50);
  assert.equal((await c.get('/api/settings')).json.urls.length, 0);
});

test('다른 웹페이지가 이 PC 의 브라우저를 시켜 보낸 데이터는 키 없이 받지 않는다', async () => {
  // 브라우저는 다른 사이트로 보내는 POST 에 Origin 을 붙인다. 같은 PC 에서 와도 에이전트가 보낸 것이 아니다.
  const page = { origin: 'http://evil.example', 'content-type': 'text/plain' };
  assert.equal((await c.req('POST', '/ingest', { body: JSON.stringify(sample('fake-sv')), headers: page })).status, 401);
  assert.equal(await c.ingest(sample('fake-sv'), { origin: 'http://evil.example' }), 401);
  assert.equal(await c.ingest(sample('fake-sv'), { 'sec-fetch-site': 'cross-site' }), 401);
  assert.equal((await c.req('POST', '/v1/traces', { body: { resourceSpans: [] }, headers: { origin: 'http://evil.example' } })).status, 401);
  await sleep(50);
  assert.ok(!(await c.snapshot()).targets.some((t) => t.name === 'fake-sv'), '가짜 서버가 생기면 안 된다');
  // 에이전트(Origin 없음)와, 키를 아는 쪽은 그대로 받는다
  assert.equal(await c.ingest(sample('real-sv')), 204);
  assert.equal(await c.ingest(sample('real-sv'), { origin: 'http://evil.example', 'x-watching-key': c.key }), 204);
});

test('잘게 나뉘어 온 설정 요청도 끝까지 읽고, 너무 큰 요청은 413 으로 거절한다', async () => {
  const http = require('node:http');
  const send = (text, pieces) => new Promise((ok, no) => {
    const rq = http.request(c.base + '/api/urls', { method: 'POST', headers: { 'content-type': 'application/json', cookie: c.admin.cookie } }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => ok({ status: r.statusCode, text: b })); });
    rq.on('error', no);
    const step = Math.ceil(text.length / pieces);
    let i = 0;
    const next = () => { if (i >= text.length) return rq.end(); rq.write(text.slice(i, i + step)); i += step; setTimeout(next, 2); };
    next();
  });
  const body = JSON.stringify({ name: 'chunked', url: 'http://127.0.0.1:9/', interval: 60, pad: 'x'.repeat(4000) });
  const r = await send(body, 150);
  assert.equal(r.status, 200, r.text);
  assert.ok((await c.get('/api/settings')).json.urls.some((u) => u.name === 'chunked'));
  await c.del('/api/urls/chunked');
  const big = await send(JSON.stringify({ name: 'big', url: 'http://127.0.0.1:9/', pad: 'x'.repeat(2.1e6) }), 20);
  assert.equal(big.status, 413);
});
