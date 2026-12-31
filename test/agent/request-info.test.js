// 요청 정보(주소 · 넘어온 값 · 헤더 · 응답 코드): 같은 요청을 여섯 가지 실제 서버에 보내, 어느 언어에서나 똑같이 남고 똑같이 가려지는지 본다.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, until, fakeCollector, freePort, pyLib, start, tx, sleep } = require('../helper');
const reqinfo = require('../../agent/node/reqinfo');

const FIX = path.join(__dirname, '..', 'fixtures', 'reqinfo');
const JAR = path.join(ROOT, 'agent', 'java', 'watching-agent.jar');
const LIB = path.join(__dirname, '..', 'lib-java');
const hasJdk = spawnSync('javac', ['-version']).status === 0 && spawnSync('java', ['-version']).status === 0;
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)']).status === 0);
const vpy = [path.join(__dirname, '..', 'lib-python', 'Scripts', 'python.exe'), path.join(__dirname, '..', 'lib-python', 'bin', 'python')].find((f) => fs.existsSync(f));
const tomcat = fs.existsSync(LIB) ? fs.readdirSync(LIB).filter((f) => /tomcat|annotation-api/.test(f)).map((f) => path.join(LIB, f)) : [];
const stops = [];
after(async () => { for (const s of stops) await s(); });

// 보내는 주소 → 남아야 하는 주소
const URLS = [
  ['/orders/17?coupon=NEW&page=2', '/orders/17?coupon=NEW&page=2'],
  ['/login?user=kim&password=hunter22&next=/home', '/login?user=kim&password=***&next=/home'],
  ['/a?accessToken=k1&api_key=k2&userPw=k3&card-no=k4&sid=k5&compass=n&author=lee', '/a?accessToken=***&api_key=***&userPw=***&card-no=***&sid=***&compass=n&author=lee'],
  ['/a?q=kim%40test.co.kr&m=010-1234-5678&c=1234-5678-9012-3456&r=900101-1234567&n=20261231001', '/a?q=***&m=***&c=***&r=***&n=20261231001'],
  ['/reset-password/8f3a99bc77/ok', '/reset-password/***/ok'],
  ['/%EC%A3%BC%EB%AC%B8?%EB%B9%84%EB%B0%80%EB%B2%88%ED%98%B8=1&x', '/%EC%A3%BC%EB%AC%B8?%EB%B9%84%EB%B0%80%EB%B2%88%ED%98%B8=***&x'],
];
const SECRETS = /hunter22|k[1-5]\b|1234567|5678-9012|9012-3456|8f3a99|topsecret|s3cr3t|abc12345|test\.co\.kr/;

// 시각과 무작위 번호에는 비밀과 같은 숫자가 우연히 들어갈 수 있으므로 빼고 본다
const CHANCE = new Set(['id', 'trace', 'parent', 'span', 'start', 'end', 'elapsed', 'at', 'ms']);
const textOf = (fake) => JSON.stringify(fake.got.flatMap((m) => m.tx || []), (k, v) => (CHANCE.has(k) && (typeof v === 'number' || /^[0-9a-f]+$/.test(v)) ? undefined : v));

function post(port, p, { headers = {}, body = '' } = {}) {
  return new Promise((ok, no) => {
    const q = http.request({ port, host: '127.0.0.1', method: 'POST', path: p, headers: { 'user-agent': 'curl/8.4.0', referer: 'https://shop.test/cart?token=s3cr3t&a=1', authorization: 'Bearer s3cr3t', cookie: 'SID=s3cr3t', 'x-request-id': 'r-77', 'x-not-kept': 's3cr3t', 'content-length': Buffer.byteLength(body), ...headers } }, (r) => {
      let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => ok({ status: r.statusCode, body: b }));
    });
    q.on('error', no); q.end(body);
  });
}
async function boot(cmd, args, env) {
  const fake = await fakeCollector(), port = await freePort();
  const child = spawn(cmd, args.map((a) => String(a).replace('{port}', port).replace('{url}', fake.url)), { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_NO_WARNINGS: '1', PYTHONIOENCODING: 'utf-8', WATCHING_URL: fake.url, WATCHING_APP: 'req', WATCHING_KEY: '', WATCHING_DIAG: '0', ...env } });
  let log = ''; child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
  stops.push(async () => { const gone = new Promise((r) => child.once('exit', r)); child.kill(); await gone; await fake.close(); });
  assert.ok(await until(() => log.includes('READY'), 25000), '서버가 뜨지 않았습니다: ' + log);
  await sleep(300);
  return { port, fake, got: (f) => until(() => fake.got.flatMap((m) => m.tx || []).find((t) => t.http && f(t)), 7000), log: () => log };
}
function javaOut(main, cp) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-req-'));
  stops.push(async () => fs.rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const c = spawnSync('javac', ['-encoding', 'UTF-8', '-nowarn', '-cp', [out, ...cp].join(path.delimiter), '-d', out, path.join(FIX, main + '.java')], { encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  return [out, ...cp].join(path.delimiter);
}
const java = (main, cp = []) => () => ['java', ['-javaagent:' + JAR, '-cp', javaOut(main, cp), main, '{port}']];
const agentPy = path.join(ROOT, 'agent', 'python');
const KINDS = [
  { name: 'Node.js (http)', cmd: () => [process.execPath, ['--require', path.join(ROOT, 'agent', 'node', 'auto.js'), path.join(FIX, 'app.js'), '{port}']], out: true, json: true },
  { name: 'Java (HttpServer)', skip: !hasJdk && 'JDK 가 없습니다', cmd: java('ReqHttp'), out: true, form: false },
  { name: 'Java (실제 Tomcat)', len: false, skip: (!hasJdk && 'JDK 가 없습니다') || (!tomcat.length && 'test/lib-java 에 Tomcat 이 없습니다'), cmd: java('ReqTomcat', tomcat), out: true },
  { name: 'Python (http.server)', skip: !PY && '파이썬이 없습니다', cmd: () => [PY, [path.join(agentPy, 'watching_run.py'), path.join(FIX, 'app_http.py'), '{port}']], form: false },
  { name: 'Python (실제 Flask)', skip: !(vpy && pyLib('flask')) && 'test/lib-python 에 Flask 가 없습니다', cmd: () => [vpy, [path.join(agentPy, 'watching_run.py'), path.join(FIX, 'app_flask.py'), '{port}']], out: true, json: true },
  { name: 'Python (실제 FastAPI)', skip: !(vpy && pyLib('fastapi')) && 'test/lib-python 에 FastAPI 가 없습니다', cmd: () => [vpy, [path.join(agentPy, 'watching_run.py'), path.join(FIX, 'app_fastapi.py'), '{port}']], out: true, json: true },
];

for (const k of KINDS) test(`${k.name}: 주소 · 헤더 · 응답 코드를 남기고 비밀은 가린다`, { skip: k.skip, concurrency: false }, async () => {
  const [cmd, args] = k.cmd();
  const plain = await boot(cmd, args, {});
  for (const [send, want] of URLS) {
    const r = await post(plain.port, send, { body: 'x=1&memo=topsecret', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(r.status, 201);
    assert.ok(r.body.startsWith('x=1&memo=topsecret'), '애플리케이션이 본문을 그대로 받아야 한다');
    const x = await plain.got((t) => t.http.url === want);
    assert.ok(x, `${send}\n  → ${want} 이어야 하는데: ${plain.fake.got.flatMap((m) => m.tx || []).map((t) => t.http && t.http.url).join('\n  ')}\n${plain.log().slice(-600)}`);
    const h = x.http;
    assert.equal(h.m, 'POST'); assert.equal(h.st, 201);
    assert.equal(h.h['user-agent'], 'curl/8.4.0'); assert.equal(h.h['x-request-id'], 'r-77'); assert.equal(h.h.host, '127.0.0.1:' + plain.port);
    assert.equal(h.h.referer, 'https://shop.test/cart?token=***&a=1'); assert.equal(h.h.authorization, '***'); assert.equal(h.h.cookie, '***');
    assert.equal(h.h['x-not-kept'], undefined);
    assert.equal(h.body, undefined, '본문은 켜야만 남긴다');
    if (k.out) { assert.match(h.rt, /^text\/plain/); assert.equal(h.to, '/done?token=***'); if (k.len !== false) assert.equal(h.rl, 18); }
  }
  const all = textOf(plain.fake);
  assert.ok(all.includes('/orders/17') && all.includes('curl/8.4.0'), '볼 글이 있어야 한다');
  assert.ok(!SECRETS.test(all), '새어 나간 값: ' + (SECRETS.exec(all) || [])[0]);

  // 본문까지 남기기로 했을 때
  const more = await boot(cmd, args, { WATCHING_HTTP_BODY: '1', WATCHING_HTTP_MASK: 'nickname' });
  const f = await post(more.port, '/f?z=9&nickname=hong', { body: 'item=book&password=hunter22&nickname=hong', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(f.status, 201);
  const fx = await more.got((t) => t.http.url === '/f?z=9&nickname=***');
  assert.ok(fx, '더 가릴 이름(WATCHING_HTTP_MASK)이 들어야 한다: ' + more.log().slice(-400));
  if (k.form !== false) assert.match(fx.http.body, /item=book&password=\*\*\*/);
  if (k.json) {
    const j = await post(more.port, '/j', { body: JSON.stringify({ item: '책', userPw: 'hunter22', list: [{ email: 'a@test.co.kr', n: 2 }] }), headers: { 'content-type': 'application/json' } });
    assert.match(j.body, /hunter22/, '애플리케이션은 가리지 않은 본문을 받는다');
    const jx = await more.got((t) => t.http.url === '/j');
    assert.deepEqual(JSON.parse(jx.http.body), { item: '책', userPw: '***', list: [{ email: '***', n: 2 }] });
    await post(more.port, '/big', { body: JSON.stringify({ a: 'z'.repeat(90000) }), headers: { 'content-type': 'application/json' } });
    const bx = await more.got((t) => t.http.url === '/big');
    assert.match(bx.http.body, /커서 값은 남기지 않습니다/);
  }
  if (/^Java/.test(k.name)) { // 본문을 읽지 않는 대신 까닭을 남긴다
    const j = await post(more.port, '/j', { body: '{"userPw":"hunter22"}', headers: { 'content-type': 'application/json' } });
    assert.match(j.body, /hunter22/);
    assert.equal((await more.got((t) => t.http.url === '/j')).http.body, '(21바이트 · application/json · Java 에이전트는 폼으로 보낸 값만 남깁니다)');
  }
  const all2 = textOf(more.fake);
  assert.ok(!SECRETS.test(all2), '새어 나간 값: ' + (SECRETS.exec(all2) || [])[0]);

  // 끄면 아무것도 남기지 않는다
  const off = await boot(cmd, args, { WATCHING_HTTP_DETAIL: '0' });
  await post(off.port, '/off?a=1');
  const o = await until(() => off.fake.got.flatMap((m) => m.tx || []).find((t) => /\/off/.test(t.service)), 12000);
  assert.ok(o); assert.equal(o.http, undefined);
});

test('Node.js: 답을 받기 전에 부른 쪽이 끊으면 그렇게 남는다', async () => {
  const a = await boot(process.execPath, ['--require', path.join(ROOT, 'agent', 'node', 'auto.js'), path.join(FIX, 'app.js'), '{port}'], {});
  const q = http.request({ port: a.port, host: '127.0.0.1', method: 'GET', path: '/hang' }); q.on('error', () => {}); q.end();
  await sleep(300); q.destroy();
  const x = await a.got((t) => t.http.url === '/hang');
  assert.equal(x.http.cut, true); assert.equal(x.http.st, undefined);
});

test('가림 규칙: 빠른 길이 가려야 할 것을 놓치지 않는다 (무작위 글로 대조)', () => {
  const bits = ['eyJ', 'abcdefgh', '.', '@', '%40', 'a', 'kr', '-', ' ', '010', '1234', '123456', '1', '8', '5678', '01', '9', 'x', '=', '12345678', '4']; let seed = 7, hit = 0;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  for (let i = 0; i < 60000; i++) { let s = ''; for (let k = 2 + rnd(9); k > 0; k--) s += bits[rnd(bits.length)]; const w = reqinfo.maskAll(s); if (w !== s) hit++; assert.equal(reqinfo.maskText(s), w, s); }
  assert.ok(hit > 3000, `가려진 예가 충분해야 한다: ${hit}`);
});

test('가림 규칙: 아주 긴 글도 금방 끝난다', () => {
  const t = Date.now();
  for (const s of ['a'.repeat(2e5), 'a.'.repeat(1e5), '1'.repeat(2e5), 'a@'.repeat(1e5), '1234-'.repeat(4e4), 'eyJ' + 'a.'.repeat(1e5)]) { reqinfo.maskText(s); reqinfo.maskUrl('/x?' + s); reqinfo.maskUrl('/' + s); }
  assert.ok(Date.now() - t < 1500, `${Date.now() - t}ms`);
});

test('수집 서버: 가리지 않고 온 요청 정보도 가려 저장하고, 응답 코드 · 주소 · 이어진 요청으로 찾는다', async () => {
  const c = await start();
  try {
    const T = 'a'.repeat(31), mk = (id, o) => tx({ id, ...o });
    const h = (url, st, x = {}) => ({ m: 'GET', url, st, h: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36', authorization: 'Bearer s3cr3t', 'x-evil': 's3cr3t' }, ...x });
    await c.ingest({ type: 'app', agent: 'pay', active: [], tx: [mk('b00000000001', { service: 'POST /pay', trace: T + '1', parent: 'a000000000010000', http: h('/pay?orderId=7', 200) })] });
    await c.ingest({ type: 'app', agent: 'shop', active: [], tx: [
      mk('a00000000001', { service: 'GET /orders/:id', trace: T + '1', http: h('/orders/17?token=s3cr3t&q=100%25', 200) }),
      mk('a00000000002', { service: 'GET /orders/:id', trace: T + '2', http: h('/orders/18', 404) }),
      mk('a00000000003', { service: 'GET /x_y', http: h('/x_y', 503, { body: '{"password":"s3cr3t","a":1}', url: '/x_y' }) }),
      mk('a00000000004', { service: 'GET /xzy', http: 'nonsense' }),
      mk('a00000000005', { service: 'GET /bad', http: { m: {}, url: ['x'], st: 'NaN', h: [1] } }),
    ] });
    const find = async (q) => (await c.get('/api/app/shop/tx?' + q)).json;
    const ids = async (q) => (await find(q)).rows.map((r) => r[0]).sort();
    assert.deepEqual(await ids('st=4xx'), ['a00000000002']);
    assert.deepEqual(await ids('st=503'), ['a00000000003']);
    assert.deepEqual(await ids('st=9xx'), await ids(''), '모르는 응답 코드 조건은 무시한다');
    assert.deepEqual(await ids('q=' + encodeURIComponent('/orders/17')), ['a00000000001']);
    assert.deepEqual(await ids('q=x_y'), ['a00000000003'], '_ 는 아무 글자가 아니라 글자 그대로 찾는다');
    assert.deepEqual(await ids('q=' + encodeURIComponent('100%25')), ['a00000000001']);
    assert.deepEqual(await ids('multi=1'), ['a00000000001']);
    const all = await find('');
    assert.equal(all.total, 5);
    assert.equal(all.rows.find((r) => r[0] === 'a00000000001')[7], 2, '이어진 서비스 수');
    assert.equal(all.rows.find((r) => r[0] === 'a00000000002')[7], 0);
    const x = (await c.get('/api/tx/a00000000001')).json;
    assert.equal(x.http.url, '/orders/17?token=***&q=100%25'); assert.equal(x.http.h.authorization, '***'); assert.equal(x.http.h['x-evil'], undefined);
    assert.deepEqual(x.by, { kind: 'browser', name: 'Chrome 120 · Windows · PC' });
    assert.equal((await c.get('/api/tx/a00000000003')).json.http.body, '{"password":"***","a":1}');
    assert.equal((await c.get('/api/tx/a00000000005')).json.http, undefined);
    const tr = (await c.get('/api/trace/' + T + '1')).json.rows;
    assert.deepEqual(tr.map((r) => [r.app, r.st, r.url]).sort(), [['pay', 200, '/pay?orderId=7'], ['shop', 200, '/orders/17?token=***&q=100%25']]);
  } finally { await c.stop(); }
});
