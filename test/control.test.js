// 몰림 막기: 진짜 앱에 에이전트를 붙이고 요청을 한꺼번에 보내, 앱이 정한 수보다 많이 처리하지 않는지(앱이 직접 센 값으로) 확인한다.
// 막힌 요청이 안내 화면을 받는지, 자리가 새지 않는지, 수집 서버가 없어지면 스스로 풀리는지도 함께 본다.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, until, sleep, freePort, start, fakeCollector } = require('./helper');

const FIX = path.join(__dirname, 'fixtures');
const stops = [];
let col;
const collector = () => (col ||= start({ env: { WATCHING_SNAP: '0' } }));
after(async () => { for (const s of stops.reverse()) await s(); if (col) await (await col).stop(); });

async function app(cmd, args, env, url) {
  const port = await freePort();
  const child = spawn(cmd, [...args, String(port)], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WATCHING_URL: url, WATCHING_PROFILE: '0', PYTHONIOENCODING: 'utf-8', ...env } });
  let log = '';
  child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
  const stop = async () => { child.kill(); if (child.exitCode === null && child.signalCode === null) await new Promise((r) => child.once('exit', r)); };
  stops.push(stop);
  assert.ok(await until(() => log.includes('READY'), 25000), '앱이 뜨지 않았습니다: ' + log);
  await until(() => fetch(`http://127.0.0.1:${port}/`).then(() => true).catch(() => false), 10000);
  const hit = async (p, headers = {}, method = 'GET') => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers }); return { status: r.status, body: await r.text(), retry: r.headers.get('retry-after'), busy: r.headers.get('x-watching-busy'), type: r.headers.get('content-type') || '', cache: r.headers.get('cache-control') || '' }; };
  return { hit, stop, port, log: () => log, burst: (n, p = '/slow', h, m) => Promise.all(Array.from({ length: n }, () => hit(p, h, m))), peak: async () => JSON.parse((await hit('/peak')).body) };
}
const count = (list, code) => list.filter((r) => r.status === code).length;

const hasJdk = spawnSync('javac', ['-version']).status === 0 && spawnSync('java', ['-version']).status === 0;
const py = process.platform === 'win32' ? 'python' : 'python3';
const hasPy = spawnSync(py, ['--version']).status === 0;
const LIB = [path.join(__dirname, 'lib-python', 'Lib', 'site-packages'), path.join(__dirname, 'lib-python')].find((d) => fs.existsSync(path.join(d, 'fastapi')));
const pyEnv = (asgi) => ({ PYTHONPATH: [path.join(ROOT, 'agent', 'python', 'auto'), asgi && LIB].filter(Boolean).join(path.delimiter) });
let classes;
function javaDir() {
  if (classes) return classes;
  classes = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-busy-'));
  stops.unshift(async () => fs.rmSync(classes, { recursive: true, force: true }));
  const c = spawnSync('javac', ['-encoding', 'UTF-8', '-d', classes, path.join(FIX, 'java', 'BusyDemo.java')], { encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  return classes;
}
const LANG = {
  Node: { cmd: process.execPath, args: () => ['--require', path.join(ROOT, 'agent', 'auto.js'), path.join(FIX, 'busy', 'app.js')], env: () => ({}) },
  Java: { skip: !hasJdk && 'JDK 가 없습니다', cmd: 'java', args: () => ['-javaagent:' + path.join(ROOT, 'agent', 'java', 'watching-agent.jar'), '-Xverify:all', '-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8', '-Dstderr.encoding=UTF-8', '-cp', javaDir(), 'BusyDemo'], env: () => ({}) },
  'Python http.server': { skip: !hasPy && 'Python 이 없습니다', cmd: py, args: () => [path.join(FIX, 'python', 'app_busy.py'), 'http'], env: () => pyEnv() },
  'Python WSGI': { skip: !hasPy && 'Python 이 없습니다', cmd: py, args: () => [path.join(FIX, 'python', 'app_busy.py'), 'wsgi'], env: () => pyEnv() },
  'Python ASGI': { skip: (!hasPy || !LIB) && 'uvicorn 이 없습니다', cmd: py, args: () => [path.join(FIX, 'python', 'app_busy.py'), 'asgi'], env: () => pyEnv(true) },
};

for (const [lang, L] of Object.entries(LANG)) {
  test(`${lang}: 정한 수만 들여보내고, 넘친 요청은 안내 화면으로 바로 답한다`, { skip: L.skip || false }, async () => {
    const c = await collector(), name = 'busy-' + lang.replace(/\W/g, '').toLowerCase();
    const a = await app(L.cmd, L.args(), { ...L.env(), WATCHING_APP: name }, c.base);
    const view = async () => (await c.get(`/api/app/${name}/control?mins=10`)).json;
    assert.ok(await until(async () => (await view()).support === 'yes', 12000), '에이전트가 지원을 알리지 않았습니다: ' + a.log().slice(-400));
    // 켜기 전: 모두 들어간다
    assert.equal(count(await a.burst(8), 200), 8);
    assert.equal((await a.peak()).peak, 8);
    // 5건으로 제한, 결제는 따로 2건
    assert.equal((await c.post('/api/control', { app: name, on: true, max: 5, rules: [{ path: '/pay', max: 2 }], title: '잠시 <쉬는> 중', retry: 4 })).status, 200);
    assert.ok(await until(async () => (await view()).insts.every((i) => i.applied), 12000), '설정이 전해지지 않았습니다');
    await sleep(300);
    const before = await a.peak();
    const t0 = Date.now();
    const jobs = Array.from({ length: 20 }, () => a.hit('/slow', { accept: 'text/html' }).then((r) => ({ ...r, ms: Date.now() - t0 })));
    await sleep(350);
    const health = await a.hit('/health'); // 꽉 찬 동안에도 상태 확인은 통과한다
    const got = await Promise.all(jobs), after1 = await a.peak();
    assert.equal(count(got, 200), 5, JSON.stringify(got.map((r) => r.status)));
    assert.equal(count(got, 503), 15);
    assert.equal(health.status, 200);
    assert.equal(after1.seen - before.seen, 5, '막은 요청이 앱까지 들어갔다');
    assert.equal(after1.now, 0);
    const no = got.find((r) => r.status === 503);
    assert.ok(no.ms < 650, `막은 요청은 기다리지 않고 바로 답해야 한다 (${no.ms}ms)`);
    assert.match(no.type, /text\/html/); assert.match(no.body, /잠시 &lt;쉬는&gt; 중/); assert.match(no.body, /http-equiv="refresh"/);
    assert.ok(!no.body.includes('{{s}}')); assert.equal(no.busy, '1'); assert.match(no.cache, /no-store/);
    assert.ok(Number(no.retry) >= 4 && Number(no.retry) <= 9, 'Retry-After ' + no.retry);
    // 화면이 아닌 호출에는 JSON, 보내기(POST)에는 자동으로 다시 보내지 않는 화면
    const api = (await a.burst(8, '/slow', { accept: 'application/json' })).find((r) => r.status === 503);
    assert.equal(JSON.parse(api.body).error, 'busy');
    const post = (await a.burst(8, '/slow', { accept: 'text/html' }, 'POST')).find((r) => r.status === 503);
    assert.ok(!/http-equiv="refresh"/.test(post.body)); assert.match(post.body, /처리되지 않았습니다/);
    // 기능별 한도
    const pay = await a.burst(5, '/pay');
    assert.equal(count(pay, 200), 2);
    // 자리가 새지 않는다: 실패한 요청 뒤에도, 여러 번 되풀이해도 늘 5건이 들어간다
    for (let i = 0; i < 6; i++) await a.hit('/boom').catch(() => {});
    assert.equal(count(await a.burst(9), 200), 5);
    // 막은 건수와 알림
    const total = 15 + 3 + 3 + 3 + 4;
    assert.ok(await until(async () => (await view()).byService.reduce((n, s) => n + s.n, 0) === total, 9000), JSON.stringify((await view()).byService));
    assert.ok((await view()).byService.some((s) => s.service === 'GET /pay' && s.n === 3));
    assert.ok(await c.waitEvent((e) => /몰림 막기로 요청을 막는 중/.test(e.title || e.msg || JSON.stringify(e))), '알림이 없습니다');
    // 끄면 다시 모두 들어간다
    await c.post('/api/control', { app: name, on: false });
    assert.ok(await until(async () => (await view()).insts.every((i) => i.applied), 12000));
    await sleep(300);
    assert.equal(count(await a.burst(8), 200), 8);
    await a.stop();
  });
}

for (const lang of ['Node', 'Java', 'Python http.server']) {
  const L = LANG[lang];
  test(`${lang}: 수집 서버와 오래 끊기면 스스로 풀고, WATCHING_CONTROL=0 이면 설정을 받지 않는다`, { skip: L.skip || false }, async () => {
    const c = await start({ env: { WATCHING_SNAP: '0' } });
    stops.push(() => c.stop({ flush: false }).catch(() => {}));
    const name = 'gone', off = 'never';
    const [a, b] = await Promise.all([app(L.cmd, L.args(), { ...L.env(), WATCHING_APP: name, WATCHING_CONTROL_LOST_MS: '3000' }, c.base), app(L.cmd, L.args(), { ...L.env(), WATCHING_APP: off, WATCHING_CONTROL: '0' }, c.base)]);
    const view = async (n) => (await c.get(`/api/app/${n}/control?mins=10`)).json;
    for (const n of [name, off]) {
      assert.ok(await until(async () => (await view(n)).insts.length, 12000));
      assert.equal((await c.post('/api/control', { app: n, on: true, max: 1 })).status, 200);
    }
    assert.ok(await until(async () => (await view(name)).insts.every((i) => i.applied), 12000));
    await sleep(300);
    assert.equal(count(await a.burst(4), 200), 1);
    assert.ok(await until(async () => (await view(off)).support === 'off', 12000));
    assert.equal(count(await b.burst(4), 200), 4);
    await c.stop({ flush: false });
    await sleep(3600);
    assert.equal(count(await a.burst(4), 200), 4, '수집 서버가 없어졌는데도 계속 막고 있다');
    await Promise.all([a.stop(), b.stop()]);
  });

  test(`${lang}: 수집 서버 주소를 둘 적으면, 첫째가 꺼졌을 때 둘째로 보낸다`, { skip: L.skip || false }, async () => {
    const one = await fakeCollector(), two = await fakeCollector();
    stops.push(() => two.close());
    const a = await app(L.cmd, L.args(), { ...L.env(), WATCHING_APP: 'pair' }, `${one.url},${two.url}`);
    const has = (f, p) => until(() => f.got.flatMap((m) => m.tx || []).some((t) => t.service === 'GET ' + p), 12000);
    await a.hit('/one');
    assert.ok(await has(one, '/one'), '첫째로 오지 않았습니다');
    assert.ok(!two.got.length, '첫째가 살아 있는데 둘째로 보냈다');
    await one.close();
    await a.hit('/two');
    assert.ok(await has(two, '/two'), '둘째로 넘어가지 않았습니다: ' + a.log().slice(-400));
    await a.stop();
  });
}
