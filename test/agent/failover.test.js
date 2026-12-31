// 수집 서버가 둘일 때의 에이전트: 뒤늦은 실패에 휘둘리지 않는지, 자체 서명 인증서를 쓰는 HTTPS 수집 서버에 붙는지 확인한다.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { ROOT, until, sleep, freePort } = require('../helper');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-fo-'));
const kids = [], servers = [];
after(async () => {
  for (const k of kids) if (k.exitCode == null && k.signalCode == null) { k.kill(); await new Promise((r) => k.once('exit', r)); }
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  fs.rmSync(dir, { recursive: true, force: true });
});
const listen = (s) => new Promise((ok) => { servers.push(s); s.listen(0, '127.0.0.1', () => ok(s.address().port)); });
const read = (req) => new Promise((ok) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { try { ok(JSON.parse(b)); } catch { ok(null); } }); });

test('Node.js: 첫 수집 서버가 답 없이 멈춰 여러 전송이 뒤늦게 실패해도, 옮겨 간 둘째에 그대로 머문다', async () => {
  let open = 0, most = 0; // 첫째에 동시에 매달린 전송 수
  const slow = []; // 첫째: 받아 놓고 3.5초 뒤에 끊는다 (죽은 서버에 붙으려 할 때와 같다)
  const a = await listen(http.createServer((req) => { slow.push(Date.now()); most = Math.max(most, ++open); setTimeout(() => { open--; req.socket.destroy(); }, 3500); }));
  const got = [];
  const b = await listen(http.createServer(async (req, res) => { const m = await read(req); if (m) got.push({ t: Date.now(), n: (m.tx || []).length }); res.writeHead(204).end(); }));
  const app = path.join(dir, 'app.js');
  fs.writeFileSync(app, "const { createTracer } = require(process.argv[2]); const t = createTracer({ agent: 'fo', collector: process.argv[3] }); setInterval(() => t.transaction('GET /x', async () => {}), 100);");
  const k = spawn(process.execPath, [app, path.join(ROOT, 'agent', 'node', 'tracer.js'), `http://127.0.0.1:${a},http://127.0.0.1:${b}`], { stdio: 'ignore', env: { ...process.env, WATCHING_PROFILE: '0' } });
  kids.push(k);
  assert.ok(await until(() => got.length, 12000), '둘째로 옮겨 가지 않았다');
  const moved = Date.now();
  await sleep(6500);
  assert.equal(slow.filter((t) => t > moved + 200).length, 0, '옮겨 간 뒤에 다시 첫째로 돌아갔다');
  assert.equal(most, 1, `답 없는 수집 서버에 전송이 ${most}개 겹쳤다 (앱의 주소 찾기를 막는다)`);
  assert.ok(got.length >= 6, `둘째가 받은 횟수 ${got.length}`);
  const n = got.reduce((s, g) => s + g.n, 0);
  assert.ok(n >= 80, `옮겨 가는 동안의 기록도 남아 있어야 한다 (${n}건)`);
});

const hasJdk = spawnSync('javac', ['-version']).status === 0 && spawnSync('java', ['-version']).status === 0;
const cert = (() => {
  for (const bin of ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe']) {
    try {
      execFileSync(bin, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-subj', '/CN=t', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'pipe' });
      return { key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) };
    } catch { /* 다음 것 */ }
  }
  return null;
})();
test('Java: 자체 서명 인증서를 쓰는 수집 서버에 WATCHING_CA 로 붙고, 없으면 까닭을 알려 준다', { skip: (!hasJdk && 'JDK 가 없습니다') || (!cert && 'openssl 이 없습니다') }, async () => {
  const got = [];
  const port = await listen(https.createServer(cert, async (req, res) => { const m = await read(req); if (m) got.push(m); res.writeHead(204).end(); }));
  fs.writeFileSync(path.join(dir, 'Idle.java'), 'public class Idle { public static void main(String[] a) throws Exception { Thread.sleep(60000); } }');
  assert.equal(spawnSync('javac', ['-d', dir, path.join(dir, 'Idle.java')]).status, 0);
  const run = (ca) => { const k = spawn('java', ['-javaagent:' + path.join(ROOT, 'agent', 'java', 'watching-agent.jar'), '-Dwatching.url=https://127.0.0.1:' + port, '-Dwatching.app=tls-app', '-Dstderr.encoding=UTF-8', '-Dsun.stderr.encoding=UTF-8', '-cp', dir, 'Idle'], { env: { ...process.env, WATCHING_CA: ca } }); k.log = ''; k.stderr.setEncoding('utf8'); k.stderr.on('data', (d) => (k.log += d)); kids.push(k); return k; };
  const bad = run('');
  assert.ok(await until(() => /WATCHING_CA/.test(bad.log), 20000), bad.log);
  assert.equal(got.length, 0);
  const good = run(path.join(dir, 'c.pem'));
  assert.ok(await until(() => got.some((m) => m.agent === 'tls-app'), 20000), good.log);
  assert.ok(await until(() => /수집 서버에 연결됨/.test(good.log), 5000), good.log);
});

// DB 드라이버(pg)는 설치할 때 받는 것이라 여기에는 없다. 옮겨 가는지만 보면 되므로 접속이 늘 실패하는 것을 대신 둔다
fs.mkdirSync(path.join(dir, 'node_modules', 'pg'), { recursive: true });
fs.writeFileSync(path.join(dir, 'node_modules', 'pg', 'index.js'), "const E = require('events'); class Client extends E { connect() { return Promise.reject(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' })); } query() { return Promise.reject(new Error('not connected')); } end() { return Promise.resolve(); } } module.exports = { Client, Pool: Client };");

// 서버 · DB · 네트워크 장비 에이전트: 지켜볼 DB · 장비에 닿지 않아도 "닿지 않음"을 보내므로, 진짜 DB 없이 옮겨 가는지 볼 수 있다
for (const [name, file, env] of [
  ['서버', 'server-agent.js', { WATCHING_AGENT: 'fo-server' }],
  ['DB', 'db-agent.js', { WATCHING_DBS: 'fo-db=postgres://u:p@127.0.0.1:1/x' }],
  ['네트워크 장비', 'snmp-agent.js', { WATCHING_SNMP: 'fo-sw=127.0.0.1@public' }],
]) {
  test(`${name} 에이전트: 첫 수집 서버가 꺼져 있거나 예비 서버(503)면 다음 주소로 보낸다`, async () => {
    const dead = await freePort(), got = [];
    const standby = await listen(http.createServer((req, res) => { req.resume(); res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"standby"}'); }));
    const live = await listen(http.createServer(async (req, res) => { const m = await read(req); if (m) got.push(m); res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); }));
    const k = spawn(process.execPath, [path.join(ROOT, 'agent', file)], { cwd: dir, env: { ...process.env, ...env, NODE_PATH: path.join(dir, 'node_modules'), WATCHING_URL: [dead, standby, live].map((p) => 'http://127.0.0.1:' + p).join(',') } });
    k.log = ''; k.stdout.on('data', (d) => (k.log += d)); k.stderr.on('data', (d) => (k.log += d)); kids.push(k);
    assert.ok(await until(() => got.length >= 2, 40000), `받는 서버로 오지 않았다: ${k.log.slice(-400)}`);
  });
}

// 자리가 바뀐 뒤 다시 켜진 에이전트는 예전 주소밖에 모른다. 대기 서버가 알려 준 주소로 찾아가야 한다.
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['--version']).status === 0);
const APP = "const { createTracer } = require(process.argv[2]); const t = createTracer({ agent: 'fo-app', collector: process.env.WATCHING_URL }); setInterval(() => t.transaction('GET /x', async () => {}), 200);";
for (const [name, skip, make] of [
  ['Node.js 앱', false, () => { const f = path.join(dir, 'app.js'); fs.writeFileSync(f, APP); return [process.execPath, [f, path.join(ROOT, 'agent', 'node', 'tracer.js')], {}]; }],
  ['Python 앱', !PY && 'Python 이 없습니다', () => { const f = path.join(dir, 'app.py'); fs.writeFileSync(f, 'import time\ntime.sleep(60)\n'); return [PY, [path.join(ROOT, 'agent', 'python', 'watching_run.py'), f], { WATCHING_APP: 'fo-py' }]; }],
  ['Java 앱', !hasJdk && 'JDK 가 없습니다', () => { fs.writeFileSync(path.join(dir, 'Idle.java'), 'public class Idle { public static void main(String[] a) throws Exception { Thread.sleep(60000); } }'); const c = spawnSync('javac', ['-d', dir, path.join(dir, 'Idle.java')]); assert.equal(c.status, 0); return ['java', ['-javaagent:' + path.join(ROOT, 'agent', 'java', 'watching-agent.jar'), '-cp', dir, 'Idle'], { WATCHING_APP: 'fo-java' }]; }],
  ['서버 에이전트', false, () => [process.execPath, [path.join(ROOT, 'agent', 'server-agent.js')], { WATCHING_AGENT: 'fo-server' }]],
  ['DB 에이전트', false, () => [process.execPath, [path.join(ROOT, 'agent', 'db-agent.js')], { WATCHING_DBS: 'fo-db=postgres://u:p@127.0.0.1:1/x', NODE_PATH: path.join(dir, 'node_modules') }]],
]) {
  test(`${name}: 예비 서버의 주소만 알아도, 예비 서버가 알려 준 주 서버로 찾아간다`, { skip }, async () => {
    const got = [];
    const live = await listen(http.createServer(async (req, res) => { const m = await read(req); if (m) got.push(m); res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); }));
    const standby = await listen(http.createServer((req, res) => { req.resume(); res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'standby', active: 'http://127.0.0.1:' + live })); }));
    const [cmd, args, env] = make();
    const k = spawn(cmd, args, { cwd: dir, env: { ...process.env, ...env, WATCHING_PROFILE: '0', WATCHING_URL: 'http://127.0.0.1:' + standby } });
    k.log = ''; k.stdout.on('data', (d) => (k.log += d)); k.stderr.on('data', (d) => (k.log += d)); kids.push(k);
    assert.ok(await until(() => got.length >= 2, 30000), `주 서버로 오지 않았다: ${k.log.slice(-400)}`);
    k.kill();
  });
}
