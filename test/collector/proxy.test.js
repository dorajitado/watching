// 프록시 뒤의 수집 서버와, 다른 컴퓨터에서 하는 처음 설정
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { start, sample } = require('../helper');
const create = require('../../collector/core/proxy');

const via = (over = {}) => ({ 'x-forwarded-for': '198.51.100.7', 'x-forwarded-proto': 'https', ...over });
const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers: { host: 'w.example', ...headers } });

test('믿는 프록시에서 온 것만 X-Forwarded-* 를 읽는다', () => {
  const p = create({ trust: '1' });
  assert.equal(p.ipOf(req('::ffff:172.18.0.3', via({ 'x-forwarded-for': '6.6.6.6, 198.51.100.7' }))), '198.51.100.7', '왼쪽은 지어낼 수 있으므로 맨 오른쪽');
  assert.equal(p.originOf(req('10.0.0.2', via({ 'x-forwarded-host': 'mon.example' }))), 'https://mon.example');
  assert.equal(p.originOf(req('10.0.0.2', via({ 'x-forwarded-host': 'a"$(id)' }))), 'https://w.example');
  const out = req('203.0.113.9', via());
  assert.deepEqual([p.ipOf(out), p.secure(out), p.allowed(out)], ['203.0.113.9', false, false], '밖에서 바로 와서 지어낸 헤더');
  const only = create({ trust: '203.0.113.0/24, 2001:db8::1' });
  assert.ok(only.secure(out) && only.secure(req('2001:db8::1', via())) && !only.secure(req('10.0.0.2', via())));
  assert.ok(!create({ trust: undefined }).secure(req('127.0.0.1', via())));
  assert.throws(() => create({ trust: 'nginx' }), /알아볼 수 없습니다/);
});

test('프록시가 HTTPS 를 맡으면 대시보드가 열린다. 처음 설정에는 코드가 필요하다', async (t) => {
  const c = await start({ setup: false, env: { WATCHING_TRUST_PROXY: '1' } });
  t.after(() => c.stop());
  const at = (method, p, body, h) => c.req(method, p, { body, headers: { ...via(), ...h } });
  assert.equal((await at('GET', '/login.html')).status, 200);
  const plain = await at('GET', '/login.html', undefined, { 'x-forwarded-proto': 'http' });
  assert.equal(plain.status, 403);
  assert.match(plain.text, /X-Forwarded-Proto/);
  assert.equal((await at('GET', '/api/auth/state')).json.canSetup, false);
  const code = /설정 코드: (\S+)/.exec(c.log())[1], me = { name: 'admin', password: 'admin-pass-1' };
  assert.equal((await at('POST', '/api/auth/setup', me)).status, 403);
  assert.equal((await at('POST', '/api/auth/setup', { ...me, setup: 'AAAAA-AAAAA' })).status, 403);
  const host = new URL(c.base).host;
  assert.equal((await at('POST', '/api/auth/setup', { ...me, setup: code }, { origin: 'https://evil.example' })).status, 403);
  const ok = await at('POST', '/api/auth/setup', { ...me, setup: code }, { origin: `https://${host}` });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('set-cookie'), /; Secure/);
  assert.ok(!fs.existsSync(path.join(c.dir, 'setup-code.json')), '쓴 코드는 남기지 않는다');
  assert.equal((await at('POST', '/api/auth/setup', { ...me, name: 'b', setup: code })).status, 400);
  const cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.equal((await at('GET', '/api/project', undefined, { cookie })).json.publicUrl, `https://${host}`);
  assert.ok((await at('GET', '/api/audit', undefined, { cookie })).text.includes('198.51.100.7'), '감사 기록에는 진짜 접속 주소가 남는다');
  // 프록시를 거친 데이터는 이 PC 에서 온 것으로 치지 않는다: 키가 있어야 한다
  assert.equal((await at('POST', '/ingest', sample('s1'))).status, 401);
  assert.equal((await at('POST', '/ingest', sample('s1'), { 'x-watching-key': c.key })).status, 204);
  assert.ok((await at('GET', '/install.sh', undefined, { 'x-watching-key': c.key })).text.includes(`https://${host}`));
});

test('설정 코드를 계속 틀리면 막는다. 믿는 프록시를 정하지 않으면 까닭을 알려 준다', async (t) => {
  const c = await start({ setup: false, env: { WATCHING_TRUST_PROXY: '1' } });
  t.after(() => c.stop());
  for (let i = 0; i < 5; i++) await c.req('POST', '/api/auth/setup', { body: { name: 'admin', password: 'admin-pass-1', setup: 'x' }, headers: via() });
  assert.equal((await c.req('POST', '/api/auth/setup', { body: { name: 'admin', password: 'admin-pass-1', setup: 'x' }, headers: via() })).status, 429);
  const d = await start();
  const r = await d.req('GET', '/', { headers: via() });
  assert.equal(r.status, 403);
  assert.match(r.text, /WATCHING_TRUST_PROXY=1/);
  await d.stop();
});
