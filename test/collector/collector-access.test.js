// 계정 · 권한: 누가 무엇을 볼 수 있고 바꿀 수 있는지 확인한다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, sleep, until, sample, tx } = require('../helper');

let c;
before(async () => {
  c = await start();
  await c.ingest(sample('sv-a'));
  await c.ingest(sample('sv-b'));
  await c.ingest({ type: 'app', agent: 'app-a', tx: [tx()], active: [] });
  await c.ingest({ type: 'app', agent: 'app-b', tx: [tx()], active: [] });
});
after(() => c.stop());

const otlp = (service) => ({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] }, scopeSpans: [{ spans: [{ traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), name: 'GET /x', kind: 2, startTimeUnixNano: String(Date.now() * 1e6), endTimeUnixNano: String((Date.now() + 5) * 1e6) }] }] }] });

test('보기 전용 계정은 설정을 바꿀 수 없다', async () => {
  const v = await c.user('viewer');
  assert.equal((await c.get('/api/settings', v)).status, 200);
  assert.equal((await c.post('/api/urls', { name: 'u', url: 'http://example.com' }, v)).status, 403);
  assert.equal((await c.post('/api/settings', { rules: {} }, v)).status, 403);
  assert.equal((await c.del('/api/targets/server/sv-a', v)).status, 403);
  assert.equal((await c.get('/api/users', v)).status, 403);
  assert.equal((await c.get('/api/audit', v)).status, 403);
  assert.equal((await c.get('/api/project', v)).json.key, '(관리자만 볼 수 있습니다)');
  assert.equal((await c.get('/api/project')).json.key, c.key);
});

test('일부 대상만 보는 계정은 그 대상만 본다 (요청 방식을 바꿔도 같다)', async () => {
  const v = await c.user('viewer', ['server:sv-a', 'app:app-a']);
  const snap = await c.snapshot(v);
  assert.deepEqual(snap.targets.map((t) => t.name).sort(), ['app-a', 'sv-a']);
  assert.deepEqual(Object.keys(snap.servers), ['sv-a']);
  assert.deepEqual(Object.keys(snap.apps), ['app-a']);
  assert.equal((await c.get('/api/app/app-a/runtime', v)).status, 200);
  assert.equal((await c.get('/api/history?kind=server&name=sv-a', v)).status, 200);
  for (const method of ['GET', 'PUT', 'PATCH', 'HEAD']) {
    assert.equal((await c.req(method, '/api/app/app-b/runtime', { as: v })).status, 403, method + ' runtime');
    assert.equal((await c.req(method, '/api/history?kind=server&name=sv-b', { as: v })).status, 403, method + ' history');
    assert.equal((await c.req(method, '/api/history?kind=zzz&name=app-b', { as: v })).status, 403, method + ' history zzz');
  }
  for (const p of ['/api/report', '/api/usage', '/api/storage', '/api/custom-rules', '/api/log-rules', '/api/trace/' + 'a'.repeat(32)]) assert.equal((await c.get(p, v)).status, 403, p);
  assert.equal((await c.get('/api/logs?kind=server&name=sv-b', v)).status, 403);
});

test('다른 대상의 요청 상세는 번호를 알아도 볼 수 없다', async () => {
  const mine = tx(), theirs = tx();
  await c.ingest({ type: 'app', agent: 'app-a', tx: [mine] });
  await c.ingest({ type: 'app', agent: 'app-b', tx: [theirs] });
  const v = await c.user('viewer', ['app:app-a']);
  assert.equal((await c.get('/api/tx/' + mine.id, v)).status, 200);
  assert.equal((await c.get('/api/tx/' + theirs.id, v)).status, 403);
});

test('프로젝트 단위 권한: 등록되지 않은 대상 이름으로는 기록을 볼 수 없다', async () => {
  const v = await c.user('viewer', ['project:default']);
  assert.equal((await c.get('/api/history?kind=server&name=sv-a', v)).status, 200);
  assert.equal((await c.get('/api/history?kind=zzz&name=no-such-target', v)).status, 403);
});

test('알림을 보내는 주소는 관리자에게만 보인다', async () => {
  const secret = 'http://127.0.0.1:9/hook-secret';
  assert.equal((await c.post('/api/settings', { rules: { webhook: { url: secret }, mail: { host: 'smtp.example.com', to: 'ops@example.com', user: 'u', pass: 'pw-secret' } } })).status, 200);
  const admin = (await c.get('/api/settings')).json;
  assert.equal(admin.rules.webhook.url, secret);
  assert.equal(admin.rules.mail.host, 'smtp.example.com');
  assert.equal(admin.rules.mail.pass, '', '비밀번호는 관리자 화면으로도 내보내지 않는다');
  assert.equal(admin.rules.mail.hasPass, true);
  const v = await c.user('viewer');
  const viewer = await c.get('/api/settings', v);
  assert.equal(viewer.json.rules.webhook.url, '');
  assert.equal(viewer.json.rules.webhook.hasUrl, true);
  assert.equal(viewer.json.rules.mail.host, '');
  assert.equal(viewer.json.rules.mail.to, '');
  assert.ok(!viewer.text.includes('hook-secret') && !viewer.text.includes('pw-secret') && !viewer.text.includes('ops@example.com'));
  await c.post('/api/settings', { rules: {} });
});

test('API 키는 조회만 할 수 있고, 알림 주소는 보이지 않는다', async () => {
  const made = await c.post('/api/api-keys', { name: '테스트 연동' });
  assert.equal(made.status, 200);
  const h = { authorization: 'Bearer ' + made.json.key };
  assert.equal((await c.req('GET', '/api/history?kind=server&name=sv-a', { headers: h })).status, 200);
  assert.equal((await c.req('POST', '/api/urls', { body: { name: 'k', url: 'http://example.com' }, headers: h })).status, 403);
  assert.equal((await c.req('GET', '/api/api-keys', { headers: h })).status, 403);
  assert.equal((await c.req('GET', '/', { headers: h })).status, 403);
  assert.equal((await c.req('GET', '/api/settings', { headers: h })).json.rules.webhook.url, '');
  assert.equal((await c.req('GET', '/api/history?kind=server&name=sv-a', { headers: { authorization: 'Bearer wk_' + '0'.repeat(48) } })).status, 401);
  const listed = (await c.get('/api/api-keys')).json.keys;
  assert.ok(listed.length === 1 && !('hash' in listed[0]) && !JSON.stringify(listed).includes(made.json.key));
});

test('계정을 지우면 열려 있던 화면도 끊긴다', async () => {
  const v = await c.user('viewer');
  const closed = c.streamClosed(v, 12000);
  await sleep(400);
  assert.equal((await c.del('/api/users/' + v.name)).status, 200);
  assert.equal(await closed, 'closed');
  assert.equal((await c.get('/api/settings', v)).status, 401);
});

test('프로젝트: 다른 프로젝트가 쓰는 대상 이름은 가져갈 수 없다', async () => {
  const p = await c.post('/api/projects', { name: '결제팀' });
  assert.equal(p.status, 200);
  const K = { 'x-watching-key': p.json.key };
  // 새 프로젝트 키로 처음 온 대상은 그 프로젝트의 것이 된다
  assert.equal(await c.ingest(sample('pay-sv'), K), 204);
  const t = (await c.snapshot()).targets.find((x) => x.name === 'pay-sv');
  assert.equal(t.project, p.json.project.id);
  // 기본 프로젝트의 대상 이름으로는 보낼 수 없고, 그 반대도 같다
  assert.equal(await c.ingest(sample('sv-a'), K), 409);
  assert.equal(await c.ingest(sample('pay-sv'), { 'x-watching-key': c.key }), 409);
  // OpenTelemetry 경로로도 가로챌 수 없다
  assert.equal((await c.req('POST', '/v1/traces', { body: otlp('app-a'), headers: K })).status, 200);
  assert.equal((await c.req('POST', '/v1/traces', { body: otlp('pay-otel'), headers: K })).status, 200);
  const after = (await c.snapshot()).targets;
  assert.ok(!after.find((x) => x.kind === 'app' && x.name === 'app-a').project, '기본 프로젝트의 대상은 그대로여야 한다');
  assert.equal(after.find((x) => x.name === 'pay-otel').project, p.json.project.id);
  assert.equal(await c.ingest({ type: 'app', agent: 'app-a', tx: [tx()] }, { 'x-watching-key': c.key }), 204);
  // 프로젝트 단위 권한 계정은 자기 프로젝트의 대상만 본다
  const v = await c.user('viewer', ['project:' + p.json.project.id]);
  assert.deepEqual((await c.snapshot(v)).targets.map((x) => x.name).sort(), ['pay-otel', 'pay-sv']);
  assert.equal((await c.get('/api/history?kind=server&name=sv-a', v)).status, 403);
});

test('대상 지우기: 관리자만, 기록까지 지운다', async () => {
  await c.ingest(sample('del-sv'));
  await until(async () => { const d = c.db(); const n = d.prepare('SELECT count(*) n FROM server_samples WHERE name = ?').get('del-sv').n; d.close(); return n > 0; }, 4000);
  assert.equal((await c.req('DELETE', '/api/targets/server/del-sv', { body: {} })).status, 401);
  assert.equal((await c.del('/api/targets/server/no-such')).status, 404);
  assert.equal((await c.del('/api/targets/bogus/del-sv')).status, 404);
  const r = await c.del('/api/targets/server/del-sv');
  assert.equal(r.status, 200);
  assert.ok(r.json.rows >= 1);
  assert.ok(!(await c.snapshot()).targets.some((t) => t.name === 'del-sv'));
  const d = c.db();
  assert.equal(d.prepare('SELECT count(*) n FROM server_samples WHERE name = ?').get('del-sv').n, 0);
  d.close();
  const audit = (await c.get('/api/audit')).text;
  assert.ok(audit.includes('del-sv'), '감사 기록에 남아야 한다');
});

test('로그인: 틀린 비밀번호는 거절하고, 로그아웃하면 세션이 끝난다', async () => {
  const v = await c.user('viewer');
  assert.equal((await c.login(v.name, 'wrong-password')).status, 401);
  assert.equal((await c.get('/api/settings', v)).status, 200);
  assert.equal((await c.post('/api/auth/logout', {}, v)).status, 200);
  assert.equal((await c.get('/api/settings', v)).status, 401);
  assert.equal((await c.post('/api/auth/setup', { name: 'second-admin', password: 'x'.repeat(12) }, null)).status, 400, '계정이 있으면 처음 설정을 다시 할 수 없다');
});

test('잘못 적은 권한 범위는 저장하지 않는다 (조용히 버리면 전체 보기가 된다)', async () => {
  const v = await c.user('viewer', ['server:sv-a']);
  const set = (scope) => c.post(`/api/users/${v.name}/scope`, { scope });
  for (const bad of [['sever:sv-a'], ['server:sv-a', 'nope'], 'server:sv-a', null, [''], [5]]) {
    const r = await set(bad);
    assert.equal(r.status, 400, JSON.stringify(bad) + ' → ' + r.text);
  }
  assert.deepEqual((await c.snapshot(v)).targets.map((t) => t.name), ['sv-a'], '범위가 그대로여야 한다');
  // 맞게 적은 것과, 일부러 비운 것(전체 보기)은 저장된다
  assert.equal((await set(['app:app-a'])).status, 200);
  assert.deepEqual((await c.snapshot(v)).targets.map((t) => t.name), ['app-a']);
  assert.equal((await set([])).status, 200);
  assert.ok((await c.snapshot(v)).targets.length > 1);
});

test('볼 수 있는 DB 라면 세션 되짚기와 문장 추이도 열리고, 남의 서버의 네트워크 카드는 막힌다', async () => {
  await c.ingest({ type: 'db', agent: 'db-mine', engine: 'postgresql', version: '16', dbname: 'shop', dbhost: 'pg', m: { conn: 1, maxConn: 10 }, sessions: [] });
  const v = await c.user('viewer', ['db:db-mine', 'server:sv-a']);
  for (const p of ['/api/db/db-mine', '/api/db/db-mine/snap?at=' + Date.now(), '/api/db/db-mine/stmt?k=abc', '/api/server/sv-a/nics']) assert.equal((await c.get(p, v)).status, 200, p);
  for (const p of ['/api/db/other/stmt?k=abc', '/api/server/sv-b/nics']) assert.equal((await c.get(p, v)).status, 403, p);
  const last = (await c.snapshot(v)).dbs['db-mine'].last;
  assert.deepEqual([last.dbname, last.dbhost], ['shop', 'pg']);
});

test('네트워크 카드별 추이: 10초마다 적는 값으로 카드마다 따로 나온다', async () => {
  const nics = [{ name: 'eth0', rx: 1000, tx: 200, rp: 1, tp: 1, err: 0, drop: 0, mbps: 1000 }, { name: 'eth1', rx: 5, tx: 6, rp: 0, tp: 0, err: 1, drop: 2, mbps: 100 }];
  await c.ingest(sample('nic-sv', { nics }));
  const r = await until(async () => { const j = (await c.get('/api/server/nic-sv/nics')).json; return j.nics.eth0 ? j : null; });
  assert.deepEqual(r.nics.eth0[0].slice(1), [1000, 200, 0]);
  assert.deepEqual(r.nics.eth1[0].slice(1), [5, 6, 3]);
  assert.deepEqual((await c.get('/api/server/none/nics')).json.nics, {});
});

test('호출 관계도: 일부 대상만 보는 계정에는 볼 수 없는 애플리케이션의 이름이 나오지 않는다', async () => {
  const id = 'aabbccddeeff', t = Date.now();
  await c.ingest({ type: 'app', agent: 'map-front', active: [], tx: [tx({ id, start: t - 60, end: t, elapsed: 60, trace: 'f'.repeat(32), steps: [{ t: 'api', name: 'POST /pay', target: 'pay-host:80', off: 1, el: 40, err: null }, { t: 'api', kind: 'redis', name: 'Redis GET cart:?', target: 'cache:6379', off: 45, el: 1, err: null }] })] });
  await c.ingest({ type: 'app', agent: 'map-secret', active: [], tx: [tx({ start: t - 40, end: t - 10, elapsed: 30, trace: 'f'.repeat(32), parent: id + '0', service: 'POST /pay' })] });
  const now = async (as, app) => (await c.snapshot(as)).apps[app].topology;
  const full = await until(async () => { const l = await now(c.admin, 'map-front'); return l.some((e) => e.to === 'map-secret') ? l : null; }, 9000, 300);
  assert.ok(full, '받는 주소가 어느 애플리케이션인지 알게 되면 그 이름으로 보인다');
  assert.ok(full.some((e) => e.kind === 'redis' && e.to === 'cache:6379'));
  for (const [mine, other] of [['map-front', 'map-secret'], ['map-secret', 'map-front']]) {
    const v = await c.user('viewer', ['app:' + mine]);
    const seen = JSON.stringify(await now(v, mine));
    assert.ok(seen.includes('hidden') && !seen.includes(other), seen);
    const past = await until(async () => { const r = (await c.get(`/api/app/${mine}/map?from=${t - 120000}&to=${t + 120000}`, v)).json.edges; return r.some((e) => e.kind === 'hidden') ? r : null; }, 9000, 300);
    assert.ok(past && !JSON.stringify(past).includes(other), JSON.stringify(past));
    assert.equal((await c.get(`/api/app/${other}/map`, v)).status, 403);
  }
});

test('감사 기록: 거절된 변경은 실패로, 된 변경은 성공으로 남는다', async () => {
  assert.equal((await c.post('/api/diag', {})).status, 400);
  assert.equal((await c.post('/api/projects', { name: '감사 시험' })).status, 200);
  const { rows } = (await c.get('/api/audit')).json;
  const no = rows.find((r) => r.action === '원격 진단 실행'), yes = rows.find((r) => r.action === '프로젝트 추가' && r.detail === '감사 시험');
  assert.equal(no.ok, 0);
  assert.ok(!no.detail.includes('undefined'), no.detail);
  assert.equal(yes.ok, 1);
  assert.equal((await c.get('/api/audit-verify')).json.ok, true);
});
