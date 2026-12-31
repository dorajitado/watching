// 수집 → 화면 · 조회 API · 알림까지 이어지는 흐름을 확인한다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { start, sleep, until, sample, tx } = require('../helper');

let c;
before(async () => { c = await start(); });
after(() => c.stop());

const otlp = (service) => ({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] }, scopeSpans: [{ spans: [{ traceId: 'e'.repeat(32), spanId: 'f'.repeat(16), name: 'GET /x', kind: 2, startTimeUnixNano: String(Date.now() * 1e6), endTimeUnixNano: String((Date.now() + 5) * 1e6) }] }] }] });

test('서버 지표: 처음 보낸 순간 대상으로 등록되고 화면에 나온다', async () => {
  assert.equal(await c.ingest(sample('web-01', { cpu: 37, info: { host: 'web-01.local' } })), 204);
  const snap = await c.snapshot();
  const t = snap.targets.find((x) => x.name === 'web-01');
  assert.equal(t.kind, 'server');
  assert.equal(t.os, 'Linux');
  assert.equal(t.host, 'web-01.local');
  const m = snap.servers['web-01'].samples.at(-1);
  assert.equal(m.cpu, 37);
  assert.equal(m.disks[0].name, '/');
  const hist = await until(async () => { const r = await c.get('/api/history?kind=server&name=web-01'); return r.json && JSON.stringify(r.json).includes('37') ? r : null; }, 5000);
  assert.ok(hist, '기간 조회에서도 읽혀야 한다');
});

test('애플리케이션: 요청 상세 · 통계 · 요청 찾기에서 같은 요청이 보인다', async () => {
  const ok = tx({ service: 'GET /orders', elapsed: 40 });
  const slow = tx({ service: 'GET /report', elapsed: 2400, sqlTime: 2100, steps: [{ t: 'sql', name: 'SELECT * FROM big WHERE day = ?', target: 'shop@db', off: 10, el: 2100, rows: '15' }] });
  const bad = tx({ service: 'POST /pay', elapsed: 90, error: 'card declined' });
  assert.equal(await c.ingest({ type: 'app', agent: 'shop-api', host: 'web-01', tx: [ok, slow, bad], active: [{ id: 'a1', service: 'GET /long', elapsed: '1200' }] }), 204);
  const snap = await c.snapshot();
  const app = snap.apps['shop-api'];
  assert.equal(app.tx.length, 3);
  assert.equal(app.active.list[0].elapsed, 1200, '숫자로 바뀌어야 한다');
  assert.equal(snap.targets.find((x) => x.name === 'shop-api').host, 'web-01');
  const one = (await c.get('/api/tx/' + slow.id)).json;
  assert.equal(one.service, 'GET /report');
  assert.equal(one.steps[0].rows, 15);
  assert.equal(one.agent, 'shop-api');
  // 통계는 저장된 기록에서 만든다 (저장은 1초마다 모아서 한다)
  const stats = await until(async () => { const t = (await c.get('/api/app/shop-api/stats')).text; return t.includes('GET /report') && t.includes('SELECT * FROM big'); });
  assert.ok(stats, '통계에 서비스와 SQL 이 나와야 한다');
  const errs = (await c.get('/api/app/shop-api/tx?error=1')).text;
  assert.ok(errs.includes(bad.id) && !errs.includes(ok.id), '에러만 찾기');
  const slowOnly = (await c.get('/api/app/shop-api/tx?min=1000')).text;
  assert.ok(slowOnly.includes(slow.id) && !slowOnly.includes(bad.id), '느린 것만 찾기');
  assert.equal((await c.get('/api/tx/no-such-id')).status, 404);
  // 초당 통계가 만들어지는지 (2초 뒤에 확정한다)
  const stat = await until(async () => (await c.snapshot()).apps['shop-api'].stats.find((s) => s.tps === 3), 6000);
  assert.ok(stat, '세 건이 한 초의 통계로 잡혀야 한다');
  assert.equal(stat.err, 1);
});

test('프로세스 감시: 프로그램이 사라지면 알리고, 돌아오면 해소로 남긴다', async () => {
  await c.ingest(sample('watch-sv'));
  await c.ingest({ type: 'procs', agent: 'watch-sv', list: [{ name: 'nginx', count: 1, cpu: 0, mem: 1 }], names: { nginx: 1 }, cmds: ['nginx: master process'], ports: [80] });
  assert.equal((await c.post('/api/watches', { server: 'no-such', kind: 'proc', value: 'nginx' })).status, 400);
  assert.equal((await c.post('/api/watches', { server: 'watch-sv', kind: 'port', value: '99999' })).status, 400);
  const w = await c.post('/api/watches', { server: 'watch-sv', kind: 'proc', value: 'nginx' });
  const p = await c.post('/api/watches', { server: 'watch-sv', kind: 'port', value: '80' });
  assert.equal(w.status, 200);
  assert.equal(p.status, 200);
  assert.equal((await c.post('/api/watches', { server: 'watch-sv', kind: 'proc', value: 'NGINX' })).status, 400, '같은 감시는 두 번 등록되지 않는다');
  const mine = (e) => e.target && e.target.name === 'watch-sv';
  assert.ok(!(await c.events()).some(mine), '정상일 때는 알림이 없다');
  await c.ingest({ type: 'procs', agent: 'watch-sv', list: [], names: { sshd: 1 }, cmds: ['sshd'], ports: [22] });
  const ev = (await c.events()).filter(mine);
  assert.deepEqual(ev.map((e) => e.title).sort(), ['포트 닫힘 (80)', '프로세스 중지됨 (nginx)']);
  assert.ok(ev.every((e) => e.level === 'critical'));
  await c.ingest({ type: 'procs', agent: 'watch-sv', list: [], names: { nginx: 1 }, cmds: [], ports: [80] });
  const titles = (await c.events()).filter(mine).map((e) => e.title);
  assert.ok(titles.includes('프로세스 중지됨 (nginx) 해소') && titles.includes('포트 닫힘 (80) 해소'));
  assert.equal((await c.del('/api/watches/' + w.json.id)).status, 200);
});

test('기준을 넘으면 알리고(지속 시간 없음), 내려오면 해소로 남긴다', async () => {
  await c.ingest(sample('hot-sv', { memUsed: 7.9e9 }));
  const up = (await c.events()).find((e) => e.target && e.target.name === 'hot-sv');
  assert.equal(up.title, '메모리 사용률 높음');
  assert.equal(up.level, 'warning');
  await c.ingest(sample('hot-sv', { memUsed: 7.9e9 }));
  assert.equal((await c.events()).filter((e) => e.target && e.target.name === 'hot-sv').length, 1, '같은 상태가 이어지면 다시 알리지 않는다');
  await c.ingest(sample('hot-sv', { memUsed: 2e9 }));
  assert.ok((await c.events()).some((e) => e.target && e.target.name === 'hot-sv' && e.title === '메모리 사용률 높음 해소' && e.level === 'ok'));
  await c.ingest(sample('full-sv', { disks: [{ name: '/', total: 100, used: 10 }, { name: '/data', total: 100, used: 99 }] }));
  const disk = (await c.events()).find((e) => e.target && e.target.name === 'full-sv');
  assert.equal(disk.title, '디스크 여유 공간 부족 (/data)');
});

test('데이터가 끊기면 "응답 없음"으로 알린다 (요청이 있을 때만 보내는 OpenTelemetry 앱은 제외)', async () => {
  assert.equal((await c.post('/api/settings', { rules: { silent: { on: true, value: 5 } } })).status, 200);
  await c.ingest(sample('quiet-sv'));
  assert.equal((await c.post('/v1/traces', otlp('otel-svc'))).status, 200);
  const ev = await c.waitEvent((e) => e.title === '에이전트 응답 없음' && e.target.name === 'quiet-sv', 12000);
  assert.ok(ev, '5초쯤 뒤에 알림이 와야 한다');
  assert.equal(ev.level, 'critical');
  await sleep(1500);
  const all = await c.events();
  assert.ok(!all.some((e) => e.target && e.target.name === 'otel-svc'), 'OpenTelemetry 앱은 조용해도 알리지 않는다');
  await c.ingest(sample('quiet-sv'));
  assert.ok(await c.waitEvent((e) => e.title === '에이전트 응답 없음 해소' && e.target.name === 'quiet-sv', 4000), '데이터가 다시 오면 해소');
  await c.post('/api/settings', { rules: {} });
});

test('URL 모니터링: 등록하면 확인을 시작하고, 지우면 알림도 함께 사라진다', async () => {
  let status = 200;
  const site = http.createServer((req, res) => { res.writeHead(status).end('ok'); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${site.address().port}/health`;
  try {
    assert.equal((await c.post('/api/urls', { name: 'bad/name', url })).status, 400);
    assert.equal((await c.post('/api/urls', { name: 'ftp', url: 'ftp://x' })).status, 400);
    assert.equal((await c.post('/api/urls', { name: '상태 확인', url, interval: 10 })).status, 200);
    assert.equal((await c.post('/api/urls', { name: '상태 확인', url })).status, 400, '같은 이름은 안 된다');
    const first = await until(async () => { const u = (await c.snapshot()).urls['상태 확인']; return u && u.checks.length ? u.checks[0] : null; }, 6000);
    assert.ok(first && first.ok && first.status === 200, '첫 확인이 성공으로 기록돼야 한다');
    assert.ok((await c.snapshot()).targets.some((t) => t.kind === 'url' && t.name === '상태 확인'));
    assert.equal((await c.del('/api/targets/url/' + encodeURIComponent('상태 확인'))).status, 200);
    const snap = await c.snapshot();
    assert.ok(!snap.urls['상태 확인'] && !snap.targets.some((t) => t.kind === 'url'));
    assert.equal((await c.get('/api/settings')).json.urls.length, 0);
    // 설정 화면의 지우기 버튼이 쓰는 주소로도 지워진다
    assert.equal((await c.post('/api/urls', { name: 'second', url, interval: 10 })).status, 200);
    assert.equal((await c.del('/api/urls/second')).status, 200);
    assert.equal((await c.get('/api/settings')).json.urls.length, 0);
  } finally {
    status = 500;
    site.closeAllConnections();
    site.close();
  }
});

test('직접 만든 알림 조건: 기준을 넘으면 정한 등급으로 알린다', async () => {
  const r = await c.post('/api/custom-rules', { rules: [{ name: '수신 폭주', kind: 'server', target: 'net-sv', metric: 'rx', op: '>=', value: 500, for: 0, level: 'serious' }, { kind: 'server', metric: 'no-such-metric', value: 1 }] });
  assert.equal(r.status, 200);
  assert.equal(r.json.rules.length, 1, '모르는 지표는 버린다');
  await c.ingest(sample('net-sv', { netRx: 100 * 1024 }));
  assert.ok(!(await c.events()).some((e) => e.title === '수신 폭주'));
  await c.ingest(sample('net-sv', { netRx: 900 * 1024 }));
  const ev = (await c.events()).find((e) => e.title === '수신 폭주');
  assert.ok(ev && ev.level === 'serious' && ev.target.name === 'net-sv');
  await c.ingest(sample('other-sv', { netRx: 900 * 1024 }));
  assert.equal((await c.events()).filter((e) => e.title === '수신 폭주').length, 1, '다른 대상에는 적용하지 않는다');
  await c.post('/api/custom-rules', { rules: [] });
});

test('브라우저 키: 맞는 키만 받고, 허용한 사이트 주소에서 온 것만 받는다', async () => {
  const body = JSON.stringify({ sid: 's'.repeat(16), items: [] });
  const send = (key, origin) => c.req('POST', `/rum?app=shop-web&key=${key}`, { body, headers: { 'content-type': 'text/plain', ...(origin ? { origin } : {}) } });
  assert.equal((await send('wb_' + '0'.repeat(24))).status, 401);
  assert.notEqual((await send(c.browserKey, 'https://shop.example.com')).status, 403);
  assert.equal((await c.post('/api/web-origins', { origins: ['https://shop.example.com', 'not a url'] })).json.origins.length, 1);
  assert.notEqual((await send(c.browserKey, 'https://shop.example.com')).status, 403);
  assert.equal((await send(c.browserKey, 'https://evil.example')).status, 403);
  await c.post('/api/web-origins', { origins: [] });
});

test('에이전트 설치 파일: 주소가 채워져 내려가고, 목록에 없는 파일은 주지 않는다', async () => {
  const sh = await c.req('GET', '/install.sh');
  assert.equal(sh.status, 200);
  assert.ok(sh.text.includes(`http://127.0.0.1:${c.port}`) && !sh.text.includes('__URL__'));
  assert.equal((await c.req('GET', '/install/server-agent.js')).status, 200);
  assert.equal((await c.req('GET', '/install/..%2fcollector%2fproject.json')).status, 404);
  assert.equal((await c.req('GET', '/install/browser.js')).status, 404);
  assert.equal((await c.req('GET', '/install.sh', { headers: { 'x-forwarded-for': '203.0.113.9' } })).status, 401, '밖에서는 프로젝트 키가 있어야 한다');
});

test('요청이 적은 서비스도 느려지면 알린다 (10초에 20건이 안 되면 최근 1분을 본다)', async () => {
  const send = (name, n, over) => c.ingest({ type: 'app', agent: name, tx: Array.from({ length: n }, () => tx(over)), active: [] });
  // 5초짜리 요청 10건: 예전에는 20건이 안 된다는 이유로 알리지 않았다
  await send('quiet-api', 10, { service: 'GET /slow', elapsed: 5000 });
  const slow = await c.waitEvent((e) => e.title === '응답시간 지연' && e.target.name === 'quiet-api', 8000);
  assert.ok(slow, '느린 요청 10건이면 알려야 한다');
  assert.match(slow.detail, /최근 1분/);
  // 한두 건으로는 알리지 않는다 (느린 요청 2건, 실패 2건)
  await send('tiny-api', 2, { service: 'GET /slow', elapsed: 5000, error: 'boom' });
  await sleep(4000);
  assert.ok(!(await c.events()).some((e) => e.target && e.target.name === 'tiny-api'), '2건으로는 알리지 않는다');
  // 실패가 3건 이상이면 에러율도 알린다
  await send('err-api', 6, { service: 'POST /pay', elapsed: 50, error: 'card declined' });
  assert.ok(await c.waitEvent((e) => e.title === '에러율 급증' && e.target.name === 'err-api', 8000));
});

test('서버의 연결 관계: 상대 주소를 아는 서버 이름으로 풀어 주고, 이상한 값은 버리며, 못 보는 서버의 이름은 감춘다', async () => {
  await c.ingest({ type: 'server', agent: 'cn-web', cpu: 1, memUsed: 1, memTotal: 2, info: { ips: ['10.0.0.5'] } });
  await c.ingest({ type: 'server', agent: 'cn-db', cpu: 1, memUsed: 1, memTotal: 2, info: { ips: ['10.0.0.9'] } });
  assert.equal((await c.get('/api/server/cn-web/conns')).json.known, false, '아직 연결 정보를 보내지 않은 서버');
  await c.ingest({ type: 'procs', agent: 'cn-web', list: [], conns: [
    { dir: 'out', ip: '10.0.0.9', port: 5432, n: 8 }, { dir: 'out', ip: '8.8.8.8', port: 443, n: 2 }, { dir: 'in', ip: '127.0.0.1', port: 8080, n: 4 },
    { dir: 'out', ip: '<img src=x onerror=1>', port: 1, n: 1 }, { dir: 'sideways', ip: '1.1.1.1', port: 1, n: 1 }, 'x', { dir: 'in', ip: '10.0.0.9', port: 'abc', n: -5 },
  ] });
  const r = (await c.get('/api/server/cn-web/conns')).json;
  assert.equal(r.known, true);
  assert.deepEqual(r.out, [{ dir: 'out', ip: '10.0.0.9', port: 5432, n: 8, self: false, server: 'cn-db', svc: 'PostgreSQL' }, { dir: 'out', ip: '8.8.8.8', port: 443, n: 2, self: false, svc: 'HTTPS' }]);
  assert.deepEqual(r.in, [{ dir: 'in', ip: '127.0.0.1', port: 8080, n: 4, self: true, server: 'cn-web', svc: 'HTTP' }, { dir: 'in', ip: '10.0.0.9', port: 0, n: 1, self: false, server: 'cn-db' }]);
  assert.equal((await c.get('/api/server/no-such/conns')).status, 404);
  const v = await c.user('viewer', ['server:cn-web']);
  const mine = await c.get('/api/server/cn-web/conns', v);
  assert.equal(mine.status, 200);
  assert.equal(mine.json.out[0].server, undefined, '볼 권한이 없는 서버는 이름 없이 주소만 나온다');
  assert.equal((await c.get('/api/server/cn-db/conns', v)).status, 403);
});

test('지표 탐색용 기간 조회: 서버는 디스크 · 디스크 바쁨, 애플리케이션은 에러율 · 처리 중 요청이 함께 온다', async () => {
  await c.ingest(sample('ex-sv', { disks: [{ name: '/', total: 100e9, used: 40e9 }, { name: '/data', total: 10e9, used: 9e9 }], io: { read: 0, write: 0, iops: 1, util: 35 } }));
  const sv = await until(async () => { const r = await c.get('/api/history?kind=server&name=ex-sv'); return r.json && r.json.length ? r.json : null; }, 5000);
  assert.ok(sv, '서버 기록이 조회돼야 한다');
  assert.equal(Math.round(sv.at(-1).disk), 90, '가장 많이 찬 디스크의 사용률');
  assert.equal(Math.round(sv.at(-1).ioUtil), 35);
  const now = Date.now();
  await c.ingest({ type: 'app', agent: 'ex-app', tx: [tx({ end: now, elapsed: 20 }), tx({ end: now, elapsed: 20 }), tx({ end: now, elapsed: 20 }), tx({ end: now, elapsed: 20, error: 'boom' })], active: [] });
  const ap = await until(async () => { const r = await c.get('/api/history?kind=app&name=ex-app'); const row = r.json && r.json.find((x) => x.tps > 0); return row || null; }, 8000);
  assert.ok(ap, '애플리케이션 기록이 조회돼야 한다');
  assert.equal(Math.round(ap.errRate), 25, '4건 중 1건 실패 = 25%');
  assert.ok('active' in ap);
});

test('애플리케이션 연결 스크립트: 주소를 채워 주고, 키는 맞는 키로 받아 간 경우에만 채운다', async () => {
  for (const f of ['/attach.sh', '/attach.ps1']) {
    const ok = await c.req('GET', f, { headers: { 'x-watching-key': c.key } });
    assert.equal(ok.status, 200, f);
    assert.ok(ok.text.includes(`http://127.0.0.1:${c.port}`) && !ok.text.includes('__URL__'), f + ' 주소');
    assert.ok(ok.text.includes(c.key) && !ok.text.includes('__KEY__'), f + ' 키');
    const none = await c.req('GET', f); // 같은 PC 에서는 키 없이도 받을 수 있지만, 그때 키를 알려 주지는 않는다
    assert.ok(!none.text.includes(c.key) && none.text.includes('__KEY__'), f + ' 키 없이');
    const far = await c.req('GET', f, { headers: { 'x-forwarded-for': '203.0.113.9', 'x-watching-key': 'wrong' } });
    assert.equal(far.status, 401, f + ' 틀린 키');
  }
  for (const f of ['auto.js', 'tracer.js', 'methods.js', 'reqinfo.js', 'mq.js', 'vendor/acorn.js', 'watching-agent.jar', 'python/watching_agent.py', 'python/watching_run.py', 'python/sitecustomize.py']) assert.equal((await c.req('GET', '/install/' + f)).status, 200, f + ' 는 연결 스크립트가 받아 가는 파일이다');
});

test('거부한 데이터: 등록 화면이 "왜 안 나타나는지" 알려 줄 수 있게 남기고, 관리자에게만 보인다', async () => {
  const r = await c.req('POST', '/ingest', { body: '{}', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9', 'x-watching-key': 'wrong' } });
  assert.equal(r.status, 401);
  const p = (await c.get('/api/project')).json;
  assert.ok(p.rejected && p.rejected.key === true && p.now - p.rejected.t < 5000, JSON.stringify(p.rejected));
  assert.equal(p.attach, 1);
  assert.ok(Array.isArray(p.addrs));
});

test('에이전트 목록: 서버 에이전트가 30초에 한 번 보내는 버전을 기억해 최신 · 옛 버전을 가른다', async () => {
  const file = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../agent/server-agent.js'), 'utf8');
  const v = require('node:crypto').createHash('sha1').update(file.replace(/\r\n/g, '\n')).digest('hex').slice(0, 7);
  await c.ingest(sample('ver-new', { info: { host: 'ver-new', agent: `${v} · Node.js v22.1.0 · 자동 업데이트` } }));
  await c.ingest(sample('ver-new', {})); // 버전이 없는 지표가 이어서 와도 잊지 않는다
  await c.ingest(sample('ver-old', { info: { host: 'ver-old', agent: '0000000 · Node.js v20.0.0' } }));
  await c.ingest(sample('ver-none', {}));
  const of = Object.fromEntries((await c.get('/api/agents')).json.agents.filter((a) => a.kind === 'server').map((a) => [a.name, a]));
  assert.deepEqual([of['ver-new'].state, of['ver-new'].v, of['ver-new'].rt, of['ver-new'].auto], ['latest', v, 'Node.js v22.1.0', true]);
  assert.deepEqual([of['ver-old'].state, of['ver-old'].v, of['ver-old'].auto], ['old', '0000000', false]);
  assert.equal(of['ver-none'].state, 'unknown', '버전을 보내지 않은 에이전트');
});
