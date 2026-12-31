// 훑어보기: 모든 주소와 모든 종류의 묶음을 한 번씩 불러, 서버 오류(500)나 코드 오류가 나는 곳이 없는지 본다.
// (값이 맞는지는 다른 테스트가 본다. 여기서는 "어디도 죽지 않는다"만 확인한다.)
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, sleep, sample, tx } = require('../helper');

let c;
before(async () => {
  c = await start();
  await c.ingest(sample('sv'));
  await c.ingest({ type: 'procs', agent: 'sv', list: [{ name: 'node', count: 1, cpu: 1, mem: 1 }], names: { node: 1 }, ports: [80] });
  await c.ingest({ type: 'app', agent: 'app', rel: 'v1', tx: [tx()], active: [], rtInfo: { runtime: 'node', version: '22' }, rt: { heap: 1e6, heapMax: 2e6, lag: 1 }, pools: [{ name: 'main', total: 2, idle: 1, max: 5 }], logs: [{ t: Date.now(), level: 'error', msg: 'boom' }] });
});
after(() => c.stop()); // 끌 때 서버 로그에 코드 오류가 남았으면 여기서 실패한다

const otlpRes = (service) => ({ attributes: [{ key: 'service.name', value: { stringValue: service } }] });

test('모든 종류의 묶음을 받는다', async () => {
  const now = Date.now();
  const batches = [
    { type: 'log', agent: 'sv', lines: [{ file: '/var/log/app.log', t: now, line: 'ERROR something failed' }] },
    { type: 'game', agent: 'game', frames: [16, 17, 40], scene: 'Main', managedMb: 10, logs: [{ level: 'Error', msg: 'oops', t: now }], spikes: [{ t: now, ms: 40 }], events: [{ t: now, name: 'boss' }] },
    { type: 'db', agent: 'db', kind: 'postgres', sessions: 3, active: 1, locks: [], slow: [] },
    { type: 'db-result', agent: 'db', id: 'nope', ok: true, result: {} },
    { type: 'snmp', agent: 'switch', ifs: [{ name: 'eth0', inBps: 10, outBps: 20, up: true }] },
    { type: 'diag', agent: 'app', id: 'nope', ok: true, result: {} },
    { type: 'diag', agent: 'app', auto: true, kind: 'cpu', ok: true, why: '느린 요청', result: { sec: 5, totalMs: 100, top: [{ fn: 'f', file: 'a.js', line: 1, ms: 50, pct: 50 }] } },
    { type: 'no-such-type', agent: 'x' },
    { type: 'server' },
    { type: 'app', agent: 'app', tx: 'nope', active: null, rt: 'nope', pools: 'nope', logs: 'nope' },
    { type: 'game', agent: 'game' },
    { type: 'db', agent: 'db' },
    { type: 'snmp', agent: 'switch' },
    { type: 'log', agent: 'sv' },
  ];
  for (const b of batches) assert.ok([204, 200, 400].includes(await c.ingest(b)), JSON.stringify(b).slice(0, 80));
  const web = { 'content-type': 'text/plain' };
  assert.ok((await c.req('POST', `/rum?app=site&key=${c.browserKey}`, { body: JSON.stringify({ sid: 'a'.repeat(16), vid: 'v1', ua: 'Mozilla/5.0 Chrome/120', events: [{ type: 'page', t: now, page: '/', load: 120 }, { type: 'error', t: now, page: '/', msg: 'x is not defined', stack: 'at f (http://localhost/a.min.js:1:1)' }, { type: 'ajax', t: now, page: '/', url: '/api/x', ms: 30, status: 500 }, { type: 'nope' }, null] }), headers: web })).status < 500);
  assert.ok((await c.req('POST', `/rum/replay?app=site&key=${c.browserKey}&sid=${'a'.repeat(16)}&pv=p1&seq=0`, { body: JSON.stringify([[0, 1, {}]]), headers: web })).status < 500);
  assert.ok((await c.post('/v1/logs', { resourceLogs: [{ resource: otlpRes('otel-app'), scopeLogs: [{ logRecords: [{ timeUnixNano: String(now * 1e6), severityText: 'ERROR', body: { stringValue: 'x' } }] }] }] })).status < 500);
  assert.ok((await c.post('/v1/metrics', { resourceMetrics: [{ resource: otlpRes('otel-app'), scopeMetrics: [{ metrics: [{ name: 'm', gauge: { dataPoints: [{ timeUnixNano: String(now * 1e6), asDouble: 1 }] } }] }] }] })).status < 500);
  assert.equal((await c.req('POST', '/v1/traces', { body: 'x', headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.ok((await c.req('POST', '/sourcemap?app=site&file=/a.min.js&release=v1', { body: JSON.stringify({ version: 3, sources: ['a.js'], names: [], mappings: 'AAAA' }), headers: { 'x-watching-key': c.key, 'content-type': 'application/octet-stream' } })).status < 500);
  await sleep(1500);
  const kinds = new Set((await c.snapshot()).targets.map((t) => t.kind));
  for (const k of ['server', 'app', 'game', 'db', 'net', 'web']) assert.ok(kinds.has(k), k + ' 대상이 등록돼야 한다');
});

test('조회 주소는 어느 것도 서버 오류를 내지 않는다', async () => {
  const paths = ['/', '/app.js', '/login.html', '/browser.js', '/replay.js', '/install/ca.crt', '/install/watching-agent.jar', '/install.ps1',
    '/api/auth/state', '/api/projects', '/api/users', '/api/custom-rules', '/api/db/db', '/api/db-cmd/nope', '/api/net/switch', '/api/report', '/api/dashboards',
    '/api/anomaly?kind=server&name=sv', '/api/audit', '/api/audit?format=csv', '/api/api-keys', '/api/audit-verify', '/api/usage', '/api/usage?days=7',
    '/api/logs?kind=server&name=sv', '/api/logs?kind=app&name=app&q=boom', '/api/logs?kind=mw&name=none', '/api/mw-web?name=none', '/api/log-tx?id=x', '/api/log-sources', '/api/log-rules', '/api/settings', '/api/project', '/api/storage',
    '/api/app/app/runtime', '/api/app/app/otel-metrics', '/api/app/app/releases', '/api/app/app/releases?rel=v1', '/api/app/app/stats', '/api/app/app/tx', '/api/app/app/tx?sort=recent&limit=5&offset=1&service=GET', '/api/app/app/services', '/api/app/app/range',
    '/api/diag/nope', '/api/trace/' + 'a'.repeat(32), '/api/trace/bad', '/api/tx/nope', '/api/rum/trace/nope',
    '/api/web/site/summary', '/api/web/site/list', '/api/web/site/list?type=error', '/api/web/site/sessions', '/api/web/site/session?sid=nope', '/api/web/site/paths', '/api/web/site/releases', '/api/web/site/replay?sid=' + 'a'.repeat(16), '/api/web/site/settings',
    '/api/history?kind=server&name=sv', '/api/history?kind=app&name=app', '/api/history?kind=url&name=x', '/api/history?kind=web&name=site', '/api/history?from=abc&to=def',
    '/api/no-such', '/no-such-file.js', '/api/app/%E0%A4%A/stats'];
  for (const p of paths) {
    const r = await c.get(p);
    assert.ok(r.status < 500, `${p} → ${r.status} ${r.text.slice(0, 120)}`);
  }
});

test('설정을 바꾸는 주소는 어느 것도 서버 오류를 내지 않는다', async () => {
  const calls = [
    ['POST', '/api/my-dashboards', { boards: [{ name: 'b', widgets: [] }] }], ['POST', '/api/dashboards', { boards: [] }], ['POST', '/api/reports', { daily: false }],
    ['POST', '/api/report-send', {}], ['POST', '/api/billing', { price: {} }], ['POST', '/api/diag', { app: 'app', kind: 'snapshot' }], ['POST', '/api/diag', { app: 'nope', kind: 'x' }],
    ['POST', '/api/db-cmd', { name: 'db', kind: 'explain', sql: 'select 1' }], ['POST', '/api/db-cmd', { kind: 'bad' }],
    ['POST', '/api/log-rules', { rules: [{ name: 'r', pattern: 'ERROR', level: 'warning' }] }], ['POST', '/api/log-rules', { rules: 'nope' }],
    ['POST', '/api/custom-rules', { rules: 'nope' }], ['POST', '/api/settings', { rules: 'nope' }], ['POST', '/api/settings', {}],
    ['POST', '/api/mail-test', {}], ['POST', '/api/mail-test', { many: true, mail: { host: '127.0.0.1', port: 9, secure: 'none', from: 'a@b.c', to: 'd@e.f' } }],
    ['POST', '/api/webhook-test', { url: 'http://127.0.0.1:9/x' }], ['POST', '/api/webhook-test', { url: 'nope' }],
    ['POST', '/api/urls', {}], ['POST', '/api/watches', {}], ['POST', '/api/web-origins', {}], ['POST', '/api/web-funnel', { app: 'site', name: 'f', steps: [{ k: 'page', v: '/' }] }], ['POST', '/api/web-funnel', { app: 'nope' }],
    ['POST', '/api/projects', {}], ['POST', '/api/api-keys', {}], ['POST', '/api/users', {}], ['POST', '/api/users/nope/scope', { scope: [] }], ['POST', '/api/auth/password', { current: 'x', next: 'y' }],
    ['DELETE', '/api/projects/nope'], ['DELETE', '/api/api-keys/nope'], ['DELETE', '/api/sourcemaps/999'], ['DELETE', '/api/watches/nope'], ['DELETE', '/api/urls/nope'], ['DELETE', '/api/users/nope'],
    ['POST', '/api/no-such', {}], ['DELETE', '/api/no-such'],
  ];
  for (const [method, p, body] of calls) {
    const r = await c.req(method, p, { body: body || {}, as: c.admin });
    assert.ok(r.status < 500, `${method} ${p} → ${r.status} ${r.text.slice(0, 120)}`);
  }
});

test('대상은 종류와 상관없이 지울 수 있다', async () => {
  const before = (await c.snapshot()).targets;
  for (const t of before) {
    const r = await c.del(`/api/targets/${t.kind}/${encodeURIComponent(t.name)}`);
    assert.equal(r.status, 200, `${t.kind}:${t.name} → ${r.status} ${r.text}`);
  }
  assert.deepEqual((await c.snapshot()).targets, []);
});

test('앱 런타임: 다시 켠 뒤 처음 온 지표만으로도 어떤 언어인지 안다', async () => {
  // rtInfo(가끔만 온다) 없이 rt 만 온 경우: 화면은 rt.lang 으로 Java 인지 Node 인지 가른다
  await c.ingest({ type: 'app', agent: 'jvm-app', tx: [], active: [], rt: { lang: 'java', heap: 1e6, heapMax: 2e6 } });
  const r = (await c.get('/api/app/jvm-app/runtime')).json;
  assert.equal(r.last.rt.lang, 'java');
  assert.equal(r.last.rt.heap, 1e6);
});
