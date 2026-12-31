// 수집 서버 이중화: 예비 서버가 따라오는지, 주 서버가 죽으면 이어받는지, 예전 주 서버가 돌아와도 둘이 싸우지 않는지 확인한다.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start, sleep, until, sample, tx, freePort, ROOT } = require('../helper');

const FAST = { WATCHING_HA_LOST_MS: '1500', WATCHING_HA_LATE_MS: '3000' };
let a, b, extra; // b: 예비 서버 { child, dir, port, base }
const J = { 'content-type': 'application/json' };
const health = (base, q = '') => fetch(base + '/health' + q).then(async (r) => ({ status: r.status, ...(await r.json()) })).catch(() => null);
const role = async (base) => ((await health(base)) || {}).role;
function runStandby(args, dir, port) {
  const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...FAST, WATCHING_PORT: String(port), WATCHING_DATA: dir, WATCHING_PROJECT_FILE: path.join(dir, 'project.json'), WATCHING_HOST: '127.0.0.1', NODE_NO_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.log = '';
  child.stdout.on('data', (d) => (child.log += d)); child.stderr.on('data', (d) => (child.log += d));
  return child;
}
const stop = (c) => new Promise((ok) => { if (!c || c.exitCode != null || c.signalCode) return ok(); c.once('exit', ok); c.kill(); });
const gone = (base) => until(async () => (await health(base)) === null, 8000, 200);
after(async () => {
  if (b) { await stop(b.child); await gone(b.base); }
  if (a) await a.stop({ flush: false });
  // 자리를 바꾸며 다시 켜진 프로세스는 부모가 끝난 것을 보고 몇 초 뒤에 꺼진다: 그때까지 기다렸다가 폴더를 지운다
  for (const d of [a && a.dir, b && b.dir, extra].filter(Boolean)) for (let i = 0; i < 40; i++) { try { fs.rmSync(d, { recursive: true, force: true }); break; } catch { await sleep(250); } }
});
const ha = async (what) => (await a.post('/api/ha', { do: what })).json;
const count = (dir, sql, ...args) => { const db = new (require('node:sqlite').DatabaseSync)(path.join(dir, 'watching.db'), { readOnly: true }); try { return db.prepare(sql).get(...args).n; } finally { db.close(); } };
const all = (dir) => { // 두 저장 파일의 모든 표가 같은지
  const db = new (require('node:sqlite').DatabaseSync)(path.join(dir, 'watching.db'), { readOnly: true }), out = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    const cols = db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name);
    out[name] = db.prepare(`SELECT * FROM ${name} ORDER BY ${cols.join(',')}`).all().map((r) => JSON.stringify(r)).join('\n');
  }
  db.close();
  return out;
};

test('코드 한 줄로 예비 서버를 연결하면 저장 파일이 똑같아지고, 에이전트에게 예비 서버의 주소를 알려 준다', async () => {
  a = await start({ env: FAST });
  await a.ingest(sample('web-1')); await a.ingest({ type: 'app', agent: 'shop', tx: [tx()] });
  assert.equal((await a.get('/api/ha')).json.on, false);
  const viewer = await a.user('viewer');
  assert.equal((await a.get('/api/ha', viewer)).status, 403);
  assert.equal((await a.post('/api/ha', { do: 'invite' }, viewer)).status, 403);
  const { invite } = await ha('invite');
  const [, , url, code] = invite.cmd.split(' ');
  assert.match(code, /^([A-Z2-9]{5}-){3}[A-Z2-9]{5}$/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-ha-')), port = await freePort();
  // 틀린 코드
  const bad = runStandby(['collector/join.js', url, 'AAAAA-AAAAA-AAAAA-AAAAA'], dir, port);
  await until(() => bad.exitCode != null); assert.equal(bad.exitCode, 1); assert.match(bad.log, /코드가 맞지 않/);
  b = { dir, port, base: `http://127.0.0.1:${port}`, child: runStandby(['collector/join.js', url, code], dir, port) };
  assert.ok(await until(async () => ((await health(b.base)) || {}).phase === 'follow'), b.child.log);
  // 코드는 한 번만 쓸 수 있다
  const again = runStandby(['collector/join.js', url, code, '--force'], (extra = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-ha-'))), await freePort());
  await until(() => again.exitCode != null); assert.equal(again.exitCode, 1);
  const r = await a.req('POST', '/ingest', { body: sample('web-1') });
  assert.deepEqual(r.json.peers, [b.base]);
  // 쓴 것이 1~2초 안에 똑같이 옮겨진다
  await a.ingest({ type: 'db', agent: 'pg', m: { conn: 3 }, sessions: [{ id: 1, state: 'active', sql: 'SELECT 1' }] });
  await a.post('/api/upkeep', { cert: { days: 21 } });
  await a.ingest({ type: 'app', agent: 'shop', tx: [tx({ error: 'Error: 실패', service: 'GET /복제' })], logs: [{ t: Date.now(), lv: 'error', msg: '로그도 옮겨진다' }] });
  assert.ok(await until(() => count(b.dir, "SELECT count(*) AS n FROM tx WHERE service = 'GET /복제'") === 1));
  const same = await until(() => { const x = all(a.dir), y = all(b.dir); const diff = Object.keys(x).filter((k) => x[k] !== y[k]); return diff.length ? null : Object.keys(x).length; }, 10000, 200);
  assert.ok(same > 20, '모든 표가 같아야 한다');
  const v = (await a.get('/api/ha')).json;
  assert.equal(v.peer.live, true); assert.equal(v.peer.sameCode, true); assert.equal(v.peer.phase, 'follow');
});

test('예비 서버는 데이터를 받지 않고, 비밀 값을 모르면 기록을 가져갈 수 없다', async () => {
  assert.equal((await fetch(b.base + '/ingest', { method: 'POST', body: JSON.stringify(sample('x')) })).status, 503);
  assert.equal((await health(b.base, '?active=1')).status, 503); assert.equal((await health(a.base, '?active=1')).status, 200);
  const page = await (await fetch(b.base + '/')).text(); assert.match(page, /주 서버를 잘 따라가고 있습니다/); assert.doesNotMatch(page, /<form/);
  for (const base of [a.base, b.base]) assert.equal((await fetch(base + '/ha/rpc', { method: 'POST', body: Buffer.alloc(80, 7) })).status, 403);
  assert.equal((await fetch(b.base + '/ha/take', { method: 'POST', headers: { origin: b.base } })).status, 409, '주 서버가 살아 있으면 넘겨받지 않는다');
  assert.equal((await fetch(b.base + '/ha/take', { method: 'POST', headers: { origin: 'http://evil.example' } })).status, 403);
});

test('주 서버가 죽어도 에이전트가 찾아오기 전에는 가만히 있고, 찾아오면 이어받는다. 계정과 기록이 그대로다', async () => {
  await a.stop({ keep: true, flush: false }); // 갑자기 죽는다
  await sleep(3000);
  assert.equal(await role(b.base), 'standby', '에이전트가 찾아오지 않으면 넘겨받지 않는다');
  assert.match(await (await fetch(b.base + '/')).text(), /지금 이 서버가 이어받기/);
  assert.ok(await until(async () => { await fetch(b.base + '/ingest', { method: 'POST', headers: J, body: JSON.stringify(sample('web-1')) }).catch(() => {}); return (await role(b.base)) === 'active'; }), b.child.log);
  const r = await until(async () => { const x = await fetch(b.base + '/ingest', { method: 'POST', headers: J, body: JSON.stringify(sample('web-1')) }).catch(() => null); return x && x.status === 200 ? x.json() : null; });
  assert.deepEqual(r.peers, [`http://localhost:${a.port}`]);
  const li = await fetch(b.base + '/api/auth/login', { method: 'POST', headers: J, body: JSON.stringify({ name: a.admin.name, password: a.admin.password }) });
  assert.equal(li.status, 200, '주 서버에서 만든 계정으로 들어간다');
  b.cookie = li.headers.get('set-cookie').split(';')[0];
  const up = await (await fetch(b.base + '/api/upkeep', { headers: { cookie: b.cookie } })).json();
  assert.equal(up.cert.days, 21);
  assert.ok(await until(() => count(b.dir, "SELECT count(*) AS n FROM events WHERE title = '예비 서버가 넘겨받았습니다'") === 1));
});

test('예전 주 서버가 돌아오면 스스로 예비 서버가 되고, 화면에서 다시 넘길 수 있다', async () => {
  await fetch(b.base + '/ingest', { method: 'POST', headers: J, body: JSON.stringify({ type: 'app', agent: 'shop', tx: [tx({ service: 'GET /넘어간뒤' })] }) });
  await a.boot(FAST);
  assert.ok(await until(async () => ((await health(a.base)) || {}).phase === 'follow', 10000), a.log());
  assert.ok(await until(() => count(a.dir, "SELECT count(*) AS n FROM tx WHERE service = 'GET /넘어간뒤'") === 1));
  assert.ok(fs.existsSync(path.join(a.dir, 'watching-before-standby.db')), '예전 기록은 하나 남겨 둔다');
  // 점검하려고 다시 넘긴다: 기록이 하나도 빠지지 않는다
  await fetch(b.base + '/ingest', { method: 'POST', headers: J, body: JSON.stringify({ type: 'app', agent: 'shop', tx: [tx({ service: 'GET /마지막' })] }) });
  const sw = await (await fetch(b.base + '/api/ha', { method: 'POST', headers: { ...J, cookie: b.cookie }, body: '{"do":"switch"}' })).json();
  assert.equal(sw.ok, true, JSON.stringify(sw));
  assert.ok(await until(async () => (await role(a.base)) === 'active', 10000), a.log());
  assert.equal(count(a.dir, "SELECT count(*) AS n FROM tx WHERE service = 'GET /마지막'"), 1);
  assert.ok(await until(async () => ((await health(b.base)) || {}).phase === 'follow', 15000), b.child.log);
});

test('이중화를 끄면 예비 서버는 다시는 넘겨받지 않는다', async () => {
  const me = await a.login(a.admin.name, a.admin.password);
  assert.equal((await a.post('/api/ha', { do: 'remove' }, me)).json.on, false);
  assert.ok(await until(async () => ((await health(b.base)) || {}).phase === 'refused', 8000));
  await a.stop({ keep: true, flush: false });
  for (let i = 0; i < 12; i++) { await fetch(b.base + '/ingest', { method: 'POST', headers: J, body: JSON.stringify(sample('web-1')) }).catch(() => {}); await sleep(300); }
  assert.equal(await role(b.base), 'standby');
  assert.doesNotMatch(b.child.log + a.log(), /ReferenceError|TypeError|SyntaxError/);
});
