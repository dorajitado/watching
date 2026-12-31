// 계정 보안: 로그인 잠금, 비밀번호 재설정, 2단계 인증, 비밀 파일의 권한
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { start } = require('../helper');
const totp = require('../../collector/http/totp');

let c;
test.before(async () => { c = await start(); });
test.after(() => c.stop());
const at = (name, password, more = {}) => c.req('POST', '/api/auth/login', { body: { name, password, ...more } });
const cookie = (r) => ({ cookie: (r.headers.get('set-cookie') || '').split(';')[0] });
const cli = (...a) => spawnSync(process.execPath, [path.join(__dirname, '../../collector/reset-password.js'), ...a], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', WATCHING_DATA: c.dir } });

test('RFC 6238 의 예와 같은 번호를 만든다', () => {
  const s = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(totp.codeAt(s, 1), '287082');
  assert.equal(totp.codeAt(s, Math.floor(20000000000 / 30)), '353130');
  assert.ok(totp.verify(s, '287082', 0, 59000) === 1 && !totp.verify(s, '287082', 1, 59000), '한 번 쓴 번호는 다시 받지 않는다');
});

// 주소를 바꿔 가며 보려고 로그인 모듈을 직접 부른다
function auths() {
  const kv = {}, a = require('../../collector/http/auth')({ getSetting: (k) => kv[k], setSetting: (k, v) => { kv[k] = v; } }, { ipOf: (r) => r.ip });
  const res = { setHeader() {} };
  a.handle({ ip: 'x' }, res, '/api/auth/setup', { name: 'boss', password: 'boss-pass-1' }, null, true);
  return (ip, name, password) => a.handle({ ip }, res, '/api/auth/login', { name, password }, null, false)[0];
}
test('로그인 잠금: 틀린 계정만 막고, 같은 주소의 다른 사람과 다른 주소의 본인은 막지 않는다', () => {
  const login = auths();
  for (let i = 0; i < 5; i++) assert.equal(login('A', 'nobody', 'x'), 401);
  assert.equal(login('A', 'nobody', 'x'), 429);
  assert.equal(login('A', 'boss', 'boss-pass-1'), 200);
  for (let i = 0; i < 5; i++) login('A', 'boss', 'x');
  assert.equal(login('A', 'BOSS', 'boss-pass-1'), 429, '맞는 비밀번호여도 잠긴 동안은 막는다');
  assert.equal(login('B', 'boss', 'boss-pass-1'), 200);
});
test('로그인 잠금: 한 주소가 계정을 바꿔 가며 찌르면 막는다', () => {
  const login = auths();
  for (let i = 0; i < 50; i++) assert.equal(login('A', 'guess' + i, 'x'), 401);
  assert.equal(login('A', 'guess-next', 'x'), 429);
  assert.equal(login('B', 'boss', 'boss-pass-1'), 200);
});

test('관리자의 비밀번호 재설정: 임시 비밀번호로는 새 비밀번호를 정해야 들어온다', async () => {
  const v = await c.user('viewer');
  assert.equal((await c.post(`/api/users/${c.admin.name}/reset`, {}, v)).status, 403);
  assert.equal((await c.post(`/api/users/${c.admin.name}/reset`)).status, 400, '내 계정은 여기서 못 바꾼다');
  const r = await c.post(`/api/users/${v.name}/reset`);
  assert.equal(r.status, 200);
  assert.equal((await c.get('/api/settings', v)).status, 401, '열려 있던 로그인은 끊긴다');
  assert.equal((await at(v.name, v.password)).status, 401);
  const ask = await at(v.name, r.json.password);
  assert.deepEqual([ask.status, ask.json.need, ask.headers.get('set-cookie')], [401, ['next'], null]);
  assert.equal((await at(v.name, r.json.password, { next: r.json.password })).status, 400);
  assert.equal((await at(v.name, r.json.password, { next: 'short' })).status, 400);
  assert.equal((await at(v.name, r.json.password, { next: 'brand-new-pass' })).status, 200);
  assert.equal((await at(v.name, 'brand-new-pass')).status, 200);
  assert.ok(!(await c.get('/api/audit')).text.includes(r.json.password), '감사 기록에 비밀번호가 남지 않는다');
});

test('2단계 인증: 켜고, 번호나 복구 코드로 들어오고, 끈다', async () => {
  const v = await c.user('viewer');
  assert.equal((await c.post('/api/auth/2fa/start', { current: 'x' }, v)).status, 400);
  const s = (await c.post('/api/auth/2fa/start', { current: v.password }, v)).json;
  assert.equal((await at(v.name, v.password)).status, 200, '확인을 마치기 전에는 켜지지 않는다');
  const now = () => Math.floor(Date.now() / totp.STEP);
  assert.equal((await c.post('/api/auth/2fa/on', { code: 'abc' }, v)).status, 400);
  const on = await c.post('/api/auth/2fa/on', { code: totp.codeAt(s.secret, now() - 1) }, v);
  assert.equal(on.status, 200);
  assert.equal(on.json.codes.length, 8);
  const ask = await at(v.name, v.password);
  assert.deepEqual([ask.status, ask.json.need, ask.headers.get('set-cookie')], [401, ['code'], null]);
  assert.equal((await at(v.name, 'wrong')).json.need, undefined, '비밀번호가 틀리면 2단계 인증을 쓰는지 알려 주지 않는다');
  const code = totp.codeAt(s.secret, now());
  assert.equal((await at(v.name, v.password, { code })).status, 200);
  assert.equal((await at(v.name, v.password, { code })).status, 401, '같은 번호를 다시 쓸 수 없다');
  assert.equal((await at(v.name, v.password, { code: on.json.codes[0].toLowerCase() })).status, 200);
  assert.equal((await at(v.name, v.password, { code: on.json.codes[0] })).status, 401, '복구 코드도 한 번만');
  const list = (await c.get('/api/users')).text;
  assert.ok(!list.includes(s.secret) && JSON.parse(list).find((u) => u.name === v.name).twofa === true);
  // 다시 켜도 남아 있다
  await c.restart();
  const me = cookie(await at(v.name, v.password, { code: on.json.codes[1] }));
  assert.equal((await c.post('/api/auth/2fa/off', { current: v.password, code: '000000' }, me)).status, 400);
  assert.equal((await c.post('/api/auth/2fa/off', { current: v.password, code: on.json.codes[2] }, me)).status, 200);
  assert.equal((await at(v.name, v.password)).status, 200);
});

test('2단계 인증: 번호를 계속 틀려도 잠기고, 관리자가 꺼 줄 수 있다', async () => {
  const v = await c.user('viewer');
  const s = (await c.post('/api/auth/2fa/start', { current: v.password }, v)).json;
  await c.post('/api/auth/2fa/on', { code: totp.codeAt(s.secret, Math.floor(Date.now() / totp.STEP)) }, v);
  for (let i = 0; i < 5; i++) assert.equal((await at(v.name, v.password, { code: 'zzzzzz' })).status, 401);
  assert.equal((await at(v.name, v.password, { code: 'zzzzzz' })).status, 429);
  assert.equal((await c.post(`/api/users/${v.name}/2fa-off`)).status, 200);
  assert.equal((await at(v.name, v.password)).status, 200, '꺼 주면 잠금도 풀린다');
});

test('수집 서버에서 재설정: 켜져 있어도 꺼져 있어도 된다', async () => {
  assert.ok(cli().stdout.includes(c.admin.name));
  assert.equal(cli('no-such').status, 1);
  const live = cli(c.admin.name);
  const pw = /임시 비밀번호: (\S+)/.exec(live.stdout)[1];
  assert.match(live.stdout, /적용했습니다/);
  assert.equal((await c.get('/api/users')).status, 401);
  assert.equal((await at(c.admin.name, pw, { next: 'admin-pass-2' })).status, 200);
  await c.stop({ keep: true });
  const off = cli(c.admin.name);
  assert.match(off.stdout, /켜면 바로 적용/);
  await c.boot();
  const r = await at(c.admin.name, /임시 비밀번호: (\S+)/.exec(off.stdout)[1], { next: 'admin-pass-3' });
  assert.equal(r.status, 200);
  c.admin = { ...c.admin, password: 'admin-pass-3', ...cookie(r) };
  assert.ok((await c.get('/api/audit')).text.includes('수집 서버에서 실행'));
  assert.ok(!fs.existsSync(path.join(c.dir, 'reset-password.json')));
});

test('비밀 파일은 수집 서버를 돌리는 계정만 읽는다', { skip: process.platform === 'win32' }, async () => {
  await c.stop({ keep: true });
  fs.chmodSync(path.join(c.dir, 'project.json'), 0o644);
  fs.chmodSync(path.join(c.dir, 'watching.db'), 0o644);
  await c.boot();
  for (const f of fs.readdirSync(c.dir).filter((x) => /^watching\.db|^project\.json$/.test(x))) assert.equal(fs.statSync(path.join(c.dir, f)).mode & 0o077, 0, f);
  await c.post('/api/backup');
  const dir = path.join(c.dir, 'backup'), files = fs.readdirSync(dir);
  assert.ok(files.length >= 2);
  for (const f of files) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o077, 0, f);
});
