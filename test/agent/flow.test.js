// 함수 흐름: API 에서 시작해 어느 함수가 어느 함수와 SQL 을 어떤 순서로 불렀는지 세 언어에서 같은 모양으로 기록하는지,
// 그리고 붙여도 애플리케이션의 결과가 그대로인지 확인한다. 애플리케이션이 화면에 찍는 로그도 여기서 함께 본다.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, until, fakeCollector, freePort, start } = require('../helper');

const FIX = path.join(__dirname, '..', 'fixtures');
const stops = [];
after(async () => { for (const s of stops.reverse()) await s(); });

async function boot(cmd, args, env, cwd) {
  const fake = await fakeCollector(), port = await freePort();
  const child = spawn(cmd, [...args, String(port)], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WATCHING_URL: fake.url, WATCHING_APP: 'flow', WATCHING_PROFILE: '0', PYTHONIOENCODING: 'utf-8', ...env } });
  let log = '';
  child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
  stops.push(async () => { child.kill(); if (child.exitCode === null) await new Promise((r) => child.once('exit', r)); await fake.close(); });
  assert.ok(await until(() => log.includes('READY'), 25000), '서버가 뜨지 않았습니다: ' + log);
  return {
    log: () => log, fake,
    logs: (want) => until(() => { const l = fake.got.flatMap((m) => m.logs || []); return want(l) ? l : null; }, 10000),
    hit: async (p) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`), body = await r.text();
      const tx = await until(() => fake.got.flatMap((m) => m.tx || []).find((t) => t.service === 'GET ' + p), 12000);
      assert.ok(tx, p + ' 의 기록이 오지 않았습니다: ' + log.slice(-600));
      return { status: r.status, body, tx };
    },
  };
}
// 구간 목록 → "a>b>c" 같은 줄 모양. 들여쓰기로 부른 관계를 나타낸다
function draw(tx, name = (s) => s.name.replace(/^.*[.$]/, '')) {
  const dep = [];
  // Node 시험용 앱: 맨 바깥의 요청 콜백과 기다리기만 하는 함수는 빼고 본다
  return tx.steps.map((s, i) => {
    assert.ok(s.p === undefined || (s.p >= 0 && s.p < i), '부른 함수는 앞에 있어야 한다: ' + JSON.stringify(s));
    dep[i] = s.p === undefined ? 0 : dep[s.p] + 1;
    if (/createServer$/.test(s.name) || s.name.startsWith('/')) { dep[i] -= 1; return ''; }
    if (s.name === 'wait') return '';
    return '-'.repeat(dep[i]) + (s.t === 'method' ? name(s) : s.t.toUpperCase()) + (s.n > 1 ? '*' + s.n : '');
  }).filter(Boolean).join(' ');
}

// ---------- Node.js ----------
const node = (env) => boot(process.execPath, ['--require', path.join(ROOT, 'agent', 'node', 'auto.js'), 'app.js'], env, path.join(FIX, 'flow'));
let shared;
const nodeApp = () => (shared ||= node());

test('Node 함수 흐름: A → B → C → D → E → D 를 부른 순서와 관계 그대로 기록한다', async () => {
  const { body, tx } = await (await nodeApp()).hit('/flow');
  assert.equal(body, '8');
  assert.equal(draw(tx), 'a -b --c --d ---c*2 --e ---d ----c*2');
  const by = (n) => tx.steps.find((s) => s.name === n);
  assert.ok(by('b').el >= 9 && by('b').el <= by('a').el + 1, `b ${by('b').el} a ${by('a').el}`);
  assert.match(by('a').src, /app\.js:6$/);
});
test('Node 함수 흐름: 클래스 · private 필드 · 라이브러리가 부르는 콜백 (라이브러리 함수는 나오지 않는다)', async () => {
  const { body, tx } = await (await nodeApp()).hit('/class');
  assert.equal(body, '7');
  assert.equal(draw(tx), 'open -price --add');
  assert.ok(tx.steps.some((s) => s.name === 'Shop.open'));
});
test('Node 함수 흐름: 동시에 도는 함수 안에서 부른 것도 제 부모 아래에 붙는다', async () => {
  const { body, tx } = await (await nodeApp()).hit('/par');
  assert.equal(body, '4,5');
  const at = (n, k = 0) => tx.steps.map((s, i) => [s, i]).filter(([s]) => s.name === n)[k];
  const kids = tx.steps.filter((s) => s.name === 'leaf').map((s) => tx.steps[s.p].name).sort();
  assert.deepEqual(kids, ['left', 'right']);
  assert.equal(at('left')[0].p, at('together')[1]);
  assert.equal(at('right')[0].p, at('together')[1]);
});
test('Node 함수 흐름: 예외는 처음 난 함수에 적고, 바꿔 던진 예외와 삼킨 예외도 앱의 동작은 그대로다', async () => {
  const n = await nodeApp();
  const boom = await n.hit('/boom');
  assert.equal(boom.status, 500);
  assert.equal(boom.body, '주문을 못 했습니다 <- 재고가 없습니다');
  assert.equal(draw(boom.tx), 'boom -deep');
  assert.match(boom.tx.steps.find((s) => s.name === 'deep').err, /재고가 없습니다/);
  assert.match(boom.tx.steps.find((s) => s.name === 'boom').err, /주문을 못 했습니다/);
  assert.match(boom.tx.error, /HTTP 500/);
  const ok = await n.hit('/rescued');
  assert.equal(ok.body, '2,4');
  assert.equal(draw(ok.tx), 'rescued -deep -safe');
  assert.ok(!ok.tx.error, '삼킨 예외 때문에 요청이 실패로 바뀌면 안 된다');
});
test('Node 함수 흐름: 화살표 함수 · 기본값 · 나머지 인자, 그리고 수천 번 불려도 줄 수를 넘기지 않는다', async () => {
  const n = await nodeApp();
  assert.equal((await n.hit('/arrow')).body, '4');
  const m = await n.hit('/many');
  assert.equal(m.body, String(9000 * 3));
  assert.equal(draw(m.tx).replace(/\d+/g, 'N'), 'many -c*N');
  assert.ok(m.tx.steps.at(-1).n > 1000, JSON.stringify(m.tx.steps.at(-1)));
});
test('Node 로그: 요청을 처리하다 찍은 줄에 그 요청 번호가 붙는다', async () => {
  const n = await nodeApp();
  const boom = await n.hit('/boom');
  const l = (await n.logs((v) => v.some((x) => /^실패:/.test(x.msg)))) || [];
  const one = l.find((x) => /^실패: 주문을 못 했습니다/.test(x.msg));
  assert.ok(one && one.lv === 'error' && /^[a-f0-9]{6,32}$/.test(one.tx), JSON.stringify(l));
  assert.ok(boom.tx.id);
});
test('Node: WATCHING_METHODS=0 이면 함수는 기록하지 않고, 모양을 정하면 그것만 기록한다', async () => {
  const off = await (await node({ WATCHING_METHODS: '0' })).hit('/flow');
  assert.equal(off.body, '8');
  assert.equal(off.tx.steps.length, 0);
  const some = await (await node({ WATCHING_METHODS: 'b,d' })).hit('/flow');
  assert.equal(some.body, '8');
  assert.equal(draw(some.tx), 'b -d*2');
});

// 에이전트 파일을 앱과 같은 폴더에 두는 구성 (Dockerfile 에서 COPY 로 함께 넣을 때 흔하다)
function together(files, app) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-same-'));
  stops.unshift(async () => fs.rmSync(dir, { recursive: true, force: true })); // 앱을 끈 다음에 지운다 (stops 는 뒤에서부터 돈다)
  for (const f of files) { const to = path.join(dir, f.replace(/^python\//, '')); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(ROOT, 'agent', f.startsWith('python/') ? f : 'node/' + f), to); }
  fs.cpSync(app, fs.statSync(app).isDirectory() ? dir : path.join(dir, path.basename(app)), { recursive: true });
  return dir;
}
test('Node 함수 흐름: 에이전트 파일이 앱과 같은 폴더에 있어도 앱의 함수가 나온다', async () => {
  const dir = together(['auto.js', 'tracer.js', 'methods.js', 'reqinfo.js', 'mq.js', 'vendor/acorn.js'], path.join(FIX, 'flow'));
  const { body, tx } = await (await boot(process.execPath, ['--require', './auto.js', 'app.js'], {}, dir)).hit('/flow');
  assert.equal(body, '8');
  assert.equal(draw(tx), 'a -b --c --d ---c*2 --e ---d ----c*2');
});

// ---------- Python ----------
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)']).status === 0);
const noPy = !PY && '파이썬 3.12 이상이 없습니다';
test('Node: 붙여도 앱의 결과가 그대로다 (까다로운 문법 · 함수를 글자로 바꿔 브라우저나 작업자 스레드에서 실행하는 코드)', async () => {
  const dir = path.join(FIX, 'odd'), port = await freePort();
  const bare = spawn(process.execPath, ['app.js', String(port)], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  bare.stdout.on('data', (d) => (log += d)); bare.stderr.on('data', (d) => (log += d));
  stops.push(async () => { bare.kill(); if (bare.exitCode === null && bare.signalCode === null) await new Promise((r) => bare.once('exit', r)); });
  assert.ok(await until(() => log.includes('READY'), 15000), log);
  const app = await boot(process.execPath, ['--require', path.join(ROOT, 'agent', 'node', 'auto.js'), 'app.js'], {}, dir);
  for (const p of ['/odd', '/moved']) {
    const want = await (await fetch(`http://127.0.0.1:${port}${p}`)).json(), got = await app.hit(p);
    assert.deepEqual(JSON.parse(got.body), want, p);
    assert.ok(got.tx.steps.some((s) => s.t === 'method'), '함수가 기록되지 않으면 견줄 뜻이 없다');
    if (p === '/moved') assert.deepEqual([want.named, want.worker], [45, 4950]);
    else assert.ok(Object.keys(want).length > 30 && !JSON.stringify(want).includes('ERR '), JSON.stringify(want).slice(0, 400));
  }
});

test('Python 함수 흐름과 로그: 부른 순서 · SQL 을 부른 함수 · 예외가 난 함수, logging 과 print', { skip: noPy }, async () => {
  const app = await boot(PY, [path.join(ROOT, 'agent', 'python', 'watching_run.py'), path.join(FIX, 'python', 'app_flow.py')]);
  const f = await app.hit('/flow');
  assert.equal(f.body, '20');
  assert.equal(draw(f.tx).replace(/^do_GET /, ''), draw(f.tx).startsWith('do_GET') ? '-a --b ---c ---d ----SQL ----c ---e ----d -----SQL -----c' : 'a -b --c --d ---SQL ---c --e ---d ----SQL ----c');
  const b = await app.hit('/boom');
  assert.equal(b.status, 500);
  assert.equal(b.body, '재고가 없습니다');
  const bad = b.tx.steps.filter((s) => s.err);
  assert.deepEqual(bad.map((s) => s.name.replace(/^.*\./, '')), ['deep'], JSON.stringify(b.tx.steps));
  const l = await app.logs((v) => v.some((x) => /주문 실패/.test(x.msg)));
  assert.ok(l, '로그가 오지 않았습니다');
  const pick = (re) => l.filter((x) => re.test(x.msg));
  assert.equal(pick(/주문을 시작합니다/).length, 1, 'logging 줄이 두 번 들어오면 안 된다');
  assert.equal(pick(/주문을 시작합니다/)[0].tx, b.tx.id);
  assert.equal(pick(/그냥 찍은 줄/)[0].lv, 'info');
  const e = pick(/주문 실패/);
  assert.equal(e.length, 1);
  assert.equal(e[0].lv, 'error');
  assert.match(e[0].msg, /Traceback[\s\S]*in deep[\s\S]*ValueError: 재고가 없습니다/);
  assert.match(app.log(), /그냥 찍은 줄/, '화면에는 원래대로 찍혀야 한다');
});

test('Python 함수 흐름: 에이전트 파일이 앱과 같은 폴더에 있어도 앱의 함수가 나온다', { skip: noPy }, async () => {
  const dir = together(['python/watching_agent.py', 'python/watching_run.py'], path.join(FIX, 'python', 'app_flow.py'));
  const f = await (await boot(PY, ['watching_run.py', 'app_flow.py'], {}, dir)).hit('/flow');
  assert.equal(f.body, '20');
  assert.match(draw(f.tx), /-*a -+b -+c -+d -+SQL -+c -+e -+d -+SQL -+c$/);
  assert.ok(!f.tx.steps.some((s) => /watching_/.test(s.src || '')), '에이전트 자신의 함수는 나오지 않는다');
});

// ---------- Java ----------
const hasJdk = spawnSync('javac', ['-version']).status === 0 && spawnSync('java', ['-version']).status === 0;
test('Java 함수 흐름과 로그: 부른 순서 · 짧은 getter 제외 · 예외가 난 함수, java.util.logging 두 줄 모양', { skip: !hasJdk && 'JDK 가 없습니다' }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-flow-'));
  stops.unshift(async () => fs.rmSync(out, { recursive: true, force: true }));
  const c = spawnSync('javac', ['-encoding', 'UTF-8', '-g', '-d', out, path.join(FIX, 'java', 'FlowDemo.java')], { encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  const enc = ['-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8', '-Dstderr.encoding=UTF-8', '-Dsun.stdout.encoding=UTF-8', '-Dsun.stderr.encoding=UTF-8'];
  const app = await boot('java', ['-javaagent:' + path.join(ROOT, 'agent', 'java', 'watching-agent.jar'), '-Xverify:all', ...enc, '-Dwatching.diag=0', '-cp', out, 'FlowDemo']);
  const inner = (tx) => draw(tx).replace(/(^| )-*(lambda\$main\$0|main\$0|0)\b/, '').trim();
  const f = await app.hit('/flow');
  assert.equal(f.body, '19');
  assert.match(inner(f.tx).replace(/(^| )-+/g, '$1'), /^a b c d c e d c( reply)?$/, draw(f.tx));
  assert.ok(!f.tx.steps.some((s) => /getBase/.test(s.name)), 'getter 는 남기지 않는다');
  assert.match(f.tx.steps.find((s) => /\.a$/.test(s.name)).src, /FlowDemo\.java:14$/);
  const m = await app.hit('/mix');
  assert.equal(m.body, '11,10,0,0');
  assert.ok(!m.tx.error, '안에서 잡은 예외로 요청이 실패가 되면 안 된다');
  const b = await app.hit('/boom');
  assert.equal(b.status, 500);
  assert.deepEqual(b.tx.steps.filter((s) => s.err).map((s) => s.name.replace(/^.*\./, '')), ['deep']);
  const l = await app.logs((v) => v.some((x) => /주문 실패/.test(x.msg)));
  assert.ok(l, '로그가 오지 않았습니다: ' + app.log().slice(-500));
  const e = l.find((x) => /주문 실패/.test(x.msg));
  assert.equal(e.lv, 'error', e.msg);
  assert.equal(e.tx, b.tx.id);
  assert.match(e.msg, /IllegalStateException: 재고가 없습니다[\s\S]*at .*deep/);
  assert.ok(l.some((x) => /주문을 시작합니다/.test(x.msg) && x.lv === 'info' && x.tx === b.tx.id), JSON.stringify(l.slice(0, 5)));
});

// ---------- 수집 서버 ----------
test('수집 서버: 부른 함수 번호가 이상하면(뒤쪽 · 자기 자신 · 음수 · 글자) 지우고 나머지는 저장한다', async () => {
  const c = await start();
  stops.push(() => c.stop());
  const now = Date.now(), step = (p) => ({ t: 'method', name: 'f', off: 0, el: 1.25, src: 'a.js:1', ...(p === undefined ? {} : { p }) });
  assert.equal(await c.ingest({ type: 'app', agent: 'x', now, tx: [{ id: 'abcdefabcdef', service: 'GET /p', start: now - 50, end: now, elapsed: 50, steps: [step(), step(0), step(2), step(9), step(-1), step('0"><img>'), step(1)] }], active: [] }), 204);
  const x = await until(async () => { const r = await c.get('/api/tx/abcdefabcdef'); return r.status === 200 ? r.json : null; });
  assert.deepEqual(x.steps.map((s) => s.p), [undefined, 0, undefined, undefined, undefined, undefined, 1]);
  assert.equal(x.steps[0].el, 1.25);
  assert.equal(x.steps[0].src, 'a.js:1');
});
