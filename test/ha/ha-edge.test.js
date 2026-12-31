// 이중화의 까다로운 경우: 예비 서버 쪽 네트워크만 끊김, 오래된 기록, 정전, 함께 옮겨야 하는 것(소스맵 · 템플릿 · 보관 기간 · 프로젝트 키)
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { start, sleep, until, sample, tx, freePort, ROOT } = require('../helper');

const FAST = { WATCHING_HA_LOST_MS: '1500', WATCHING_HA_LATE_MS: '3000' };
const J = { 'content-type': 'application/json' };
const FAR = { 'x-forwarded-for': '10.1.2.3' }; // 다른 컴퓨터의 에이전트처럼 보낸다
const kids = [], dirs = [], pairs = [], wires = [];
const health = (base) => fetch(base + '/health', { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).catch(() => null);
const role = async (base) => ((await health(base)) || {}).role;
const stop = (c, sig) => new Promise((ok) => { if (!c || c.exitCode != null || c.signalCode) return ok(); c.once('exit', ok); c.kill(sig); });
const query = (dir, sql, ...args) => { const db = new DatabaseSync(path.join(dir, 'watching.db'), { readOnly: true }); try { return db.prepare(sql).all(...args); } finally { db.close(); } };
const conf = (dir, change) => { const f = path.join(dir, 'ha.json'), c = JSON.parse(fs.readFileSync(f, 'utf8')); if (change) { change(c); fs.writeFileSync(f, JSON.stringify(c)); } return c; };
after(async () => {
  for (const k of kids) await stop(k);
  for (const a of pairs) await a.stop({ keep: true, flush: false }).catch(() => {});
  for (const w of wires) { w.closeAllConnections(); w.close(); }
  for (const d of dirs) for (let i = 0; i < 40; i++) { try { fs.rmSync(d, { recursive: true, force: true }); break; } catch { await sleep(250); } }
});
function run(args, b, env = {}) {
  const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...FAST, WATCHING_PORT: String(b.port), WATCHING_DATA: b.dir, WATCHING_PROJECT_FILE: path.join(b.dir, 'project.json'), WATCHING_HOST: '127.0.0.1', NODE_NO_WARNINGS: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.log = ''; child.stdout.on('data', (d) => (child.log += d)); child.stderr.on('data', (d) => (child.log += d));
  kids.push(child); return child;
}
async function pair(envA, before, wrap = (u) => u, more = []) {
  const a = await start({ env: { ...FAST, ...envA } }); pairs.push(a); dirs.push(a.dir);
  if (before) await before(a);
  const b = { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'watching-hx-')), port: await freePort() }; dirs.push(b.dir);
  b.base = `http://127.0.0.1:${b.port}`;
  const [, , url, code] = (await a.post('/api/ha', { do: 'invite' })).json.invite.cmd.split(' ');
  b.child = run(['collector/join.js', wrap(url), code, ...(typeof more === 'function' ? more(b) : more)], b);
  assert.ok(await until(async () => ((await health(b.base)) || {}).phase === 'follow', 15000), b.child.log);
  return { a, b };
}
const far = (b) => ({ ...FAR, 'x-watching-key': JSON.parse(fs.readFileSync(path.join(b.dir, 'project.json'), 'utf8')).key });
const knock = (b, headers = far(b), body = sample('web-1')) => fetch(b.base + '/ingest', { method: 'POST', headers: { ...J, ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(2000) }).then((r) => r.status).catch(() => 0);
const taken = (b, headers, ms = 12000) => until(async () => { await knock(b, headers); return (await role(b.base)) === 'active'; }, ms, 200);

test('소스맵 · 직접 만든 템플릿 · 보관 기간도 예비 서버로 옮겨지고, 프로젝트 키를 쓰는 에이전트가 찾아와도 이어받는다', async () => {
  const old = Date.now() - 30 * 86400000, env = { WATCHING_KEEP_DAYS: '90' };
  const { a, b } = await pair(env, async (a) => {
    fs.mkdirSync(path.join(a.dir, 'templates'), { recursive: true }); fs.writeFileSync(path.join(a.dir, 'templates', 'my.json'), '{"id":"my"}');
    await a.ingest(sample('web-1')); await a.stop({ keep: true });
    const db = a.db(false); db.prepare("INSERT INTO events (t, level, title, detail) VALUES (?, 'ok', '한 달 전 일', '')").run(old); db.close();
    await a.boot(env);
  });
  const map = JSON.stringify({ version: 3, sources: ['a.js'], sourcesContent: ['x'], names: [], mappings: 'AAAA' });
  const up = await a.req('POST', '/sourcemap?app=site&file=/a.min.js&release=v1', { body: map, headers: { 'x-watching-key': a.key } });
  assert.equal(up.status, 200, up.text);
  const again = await a.req('POST', '/sourcemap?app=site&file=/a.min.js&release=v1', { body: map, headers: { 'x-watching-key': a.key } });
  assert.equal(again.json.id, up.json.id, '같은 파일을 다시 올리면 덮어쓴다');
  const { key } = (await a.post('/api/projects', { name: '고객사' })).json;
  assert.ok(await until(() => query(b.dir, 'SELECT id FROM sourcemaps').length === 1 && query(b.dir, "SELECT key FROM settings WHERE key = 'projects'").length === 1), '소스맵이 옮겨지지 않았다');
  assert.ok(await until(() => fs.existsSync(path.join(b.dir, 'templates', 'my.json'))), '템플릿이 옮겨지지 않았다');
  await a.stop({ keep: true, flush: false });
  await sleep(1800);
  for (let i = 0; i < 4; i++) { await knock(b, { ...FAR, 'x-watching-key': 'wrong-key' }); await sleep(300); }
  assert.equal(await role(b.base), 'standby', '모르는 키로는 이어받지 않는다');
  assert.ok(await taken(b, { ...FAR, 'x-watching-key': key }), '프로젝트 키를 쓰는 에이전트가 찾아왔는데 이어받지 않았다');
  await sleep(1500);
  assert.equal(query(b.dir, "SELECT t FROM events WHERE title = '한 달 전 일'").length, 1, '이어받자마자 옛 기록이 지워졌다');
});

// 두 서버 사이에 놓는 선: 끊었다 이을 수 있다
async function wire(port) {
  let up = true;
  const s = http.createServer((q, r) => { if (!up) return; const o = http.request({ host: '127.0.0.1', port, path: q.url, method: q.method, headers: q.headers }, (x) => { r.writeHead(x.statusCode, x.headers); x.pipe(r); }); o.on('error', () => r.destroy()); q.pipe(o); });
  wires.push(s);
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  s.url = `http://127.0.0.1:${s.address().port}`; s.set = (v) => { up = v; s.closeAllConnections(); };
  return s;
}
test('예비 서버의 네트워크만 끊겼다 돌아오면, 계속 받아 온 주 서버가 자리를 지키고 기록이 하나도 사라지지 않는다', async () => {
  const a = await start({ env: FAST }); pairs.push(a); dirs.push(a.dir);
  const b = { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'watching-hx-')), port: await freePort() }; dirs.push(b.dir); b.base = `http://127.0.0.1:${b.port}`;
  const toA = await wire(a.port), toB = await wire(b.port);
  const code = (await a.post('/api/ha', { do: 'invite' })).json.invite.cmd.split(' ').pop();
  b.child = run(['collector/join.js', toA.url, code, '--url', toB.url], b);
  assert.ok(await until(async () => ((await health(b.base)) || {}).phase === 'follow', 15000), b.child.log);
  const sent = [];
  let on = true;
  const feed = (async () => { while (on) { const id = crypto.randomBytes(6).toString('hex'); const r = await a.req('POST', '/ingest', { body: { type: 'app', agent: 'shop', tx: [tx({ id })] }, headers: { ...FAR, 'x-watching-key': a.key } }).catch(() => ({})); if (r.status === 200 || r.status === 204) sent.push(id); await sleep(60); } })();
  await sleep(800);
  toA.set(false); toB.set(false);
  // 예비 서버 컴퓨터에 있는 에이전트는 바로 옆의 예비 서버를 찾아온다
  assert.ok(await taken(b, {}), '이 컴퓨터의 에이전트가 찾아오면 일단 이어받는다');
  assert.equal(await role(a.base), 'active');
  await sleep(1000);
  toA.set(true); toB.set(true);
  assert.ok(await until(async () => ((await health(b.base)) || {}).phase === 'follow', 20000), '예비 서버가 제자리로 돌아오지 않았다: ' + b.child.log);
  assert.equal(await role(a.base), 'active', '멀쩡한 주 서버가 물러났다');
  on = false; await feed; await sleep(2500);
  for (const [who, dir] of [['주 서버', a.dir], ['예비 서버', b.dir]]) { const have = new Set(query(dir, 'SELECT id FROM tx').map((x) => x.id)); assert.equal(sent.filter((id) => !have.has(id)).length, 0, `${who}에서 사라진 기록이 있다 (${sent.length}건 중)`); }
  assert.ok(await a.waitEvent((e) => e.title === '예비 서버가 잠시 따로 움직였습니다'));
});

test('오래 꺼져 있던 예비 서버는 주 서버가 켜질 시간을 더 기다린 뒤에 이어받고, 기록이 언제까지의 것인지 알린다', async () => {
  const { a, b } = await pair();
  await stop(b.child); await a.stop({ keep: true, flush: false });
  conf(b.dir, (c) => { c.synced = Date.now() - 2 * 3600000; });
  b.child = run(['collector/server.js'], b, { WATCHING_HA_STALE_MS: '5000' });
  await until(() => health(b.base));
  const t0 = Date.now();
  while (Date.now() - t0 < 3500) { await knock(b); assert.equal(await role(b.base), 'standby', '너무 일찍 이어받았다'); await sleep(250); }
  assert.ok(await taken(b), b.child.log);
  assert.ok(await until(() => query(b.dir, "SELECT detail FROM events WHERE title = '예비 서버가 넘겨받았습니다' AND detail LIKE '%2시간 전까지%'").length === 1), '기록이 오래된 것임을 알리지 않았다');
});

test('돌아온 서버가 기록을 다시 받던 중에 지금의 주 서버까지 죽으면, 예전에 갖고 있던 기록으로 이어받는다', async () => {
  const { a, b } = await pair(null, (a) => a.ingest({ type: 'app', agent: 'shop', tx: [tx({ service: 'GET /예전기록' })] }));
  await sleep(1500); await a.stop({ keep: true });
  await stop(b.child, 'SIGKILL');
  conf(a.dir, (c) => { c.role = 'standby'; c.keepOld = true; }); // 물러나 다시 받으려던 참
  await a.boot({ WATCHING_HA_STALE_MS: '3000' });
  assert.match(await (await fetch(a.base + '/')).text(), /<h1>/);
  assert.ok(await taken(a, undefined, 15000), a.log());
  assert.equal(query(a.dir, "SELECT count(*) AS n FROM tx WHERE service = 'GET /예전기록'")[0].n, 1);
});

test('정전으로 마지막 몇 초를 잃은 주 서버가 다시 켜지면, 예비 서버가 처음부터 다시 맞춰 두 서버가 같아진다', async () => {
  const { a, b } = await pair();
  const copy = path.join(a.dir, 'before.db');
  { const db = new DatabaseSync(path.join(a.dir, 'watching.db'), { readOnly: true }); db.prepare('VACUUM INTO ?').run(copy); db.close(); }
  await a.ingest({ type: 'app', agent: 'shop', tx: [tx({ service: 'GET /잃어버린' })] });
  assert.ok(await until(() => query(b.dir, "SELECT id FROM tx WHERE service = 'GET /잃어버린'").length === 1));
  const alive = conf(a.dir).run; // 켜져 있는 동안의 표시. 제대로 끄면 지워지고, 정전이면 남는다
  assert.ok(alive, '켜져 있는 동안의 표시가 없다');
  await a.stop({ keep: true, flush: false });
  for (const x of ['-wal', '-shm']) fs.rmSync(path.join(a.dir, 'watching.db' + x), { force: true });
  fs.copyFileSync(copy, path.join(a.dir, 'watching.db'));
  conf(a.dir, (c) => { c.run = typeof alive === 'number' ? alive - 100000 : 'other-boot'; });
  await a.boot(FAST);
  await a.ingest({ type: 'app', agent: 'shop', tx: [tx({ service: 'GET /다시켠뒤' })] });
  const list = (d) => query(d, 'SELECT service FROM tx ORDER BY id').map((x) => x.service).join();
  assert.ok(await until(() => { try { return list(b.dir).includes('다시켠뒤') && list(a.dir) === list(b.dir); } catch { return false; } }, 15000, 300), `주 ${list(a.dir)} / 예비 ${list(b.dir)}`);
});

test('길목에서 엿들은 물음을 되풀이해 보내도 받지 않는다', async () => {
  const { a, b } = await pair();
  const heard = [];
  const spy = http.createServer((q, r) => { const parts = []; q.on('data', (d) => parts.push(d)); q.on('end', () => { const body = Buffer.concat(parts); heard.push(body); const o = http.request({ host: '127.0.0.1', port: a.port, path: q.url, method: 'POST', headers: q.headers }, (x) => { r.writeHead(x.statusCode, x.headers); x.pipe(r); }); o.on('error', () => r.destroy()); o.end(body); }); });
  wires.push(spy); await new Promise((ok) => spy.listen(0, '127.0.0.1', ok));
  await stop(b.child); conf(b.dir, (c) => { c.peer.url = `http://127.0.0.1:${spy.address().port}`; });
  b.child = run(['collector/server.js'], b);
  assert.ok(await until(() => heard.length > 3, 10000)); await stop(b.child);
  for (const body of heard.slice(0, 4)) { const r = await fetch(a.base + '/ha/rpc', { method: 'POST', body }); assert.equal(r.status, 409); }
});

test('자리를 바꾼 뒤 바깥 프로세스만 갑자기 죽어도 안쪽 프로세스가 남지 않고, 바로 다시 켜면 이어서 따라간다', async () => {
  const { a, b } = await pair();
  assert.equal((await a.post('/api/ha', { do: 'switch' })).status, 200);
  assert.ok(await until(async () => (await role(b.base)) === 'active' && ((await health(a.base)) || {}).phase === 'follow', 15000), b.child.log);
  const li = await fetch(b.base + '/api/auth/login', { method: 'POST', headers: J, body: JSON.stringify({ name: a.admin.name, password: a.admin.password }) });
  const cookie = (li.headers.get('set-cookie') || '').split(';')[0];
  assert.equal((await fetch(b.base + '/api/ha', { method: 'POST', headers: { ...J, cookie }, body: JSON.stringify({ do: 'switch' }) })).status, 200);
  assert.ok(await until(async () => (await role(a.base)) === 'active' && ((await health(b.base)) || {}).phase === 'follow', 15000), b.child.log);
  await stop(b.child, 'SIGKILL'); // 서비스 관리자가 아는 것은 바깥 프로세스뿐이다
  b.child = run(['collector/server.js'], b);
  assert.ok(await until(async () => b.child.exitCode == null && /예비/.test(b.child.log) && ((await health(b.base)) || {}).phase === 'follow', 12000), `다시 켜지지 않았다 (${b.child.exitCode}): ${b.child.log.slice(-400)}`);
  await stop(b.child, 'SIGKILL');
  assert.ok(await until(async () => !(await health(b.base)), 5000), '끈 뒤에도 누군가 그 자리에서 답한다');
});
