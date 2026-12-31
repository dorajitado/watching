// 에이전트가 붙은 서비스에 부담을 주지 않는지: 수집 서버가 꺼지거나 멈췄을 때의 메모리와 종료, 같은 SQL 을 되풀이할 때의 CPU
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, until, freePort, fakeCollector } = require('../helper');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-load-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const TRACER = path.join(ROOT, 'agent', 'node', 'tracer.js');
const env = { ...process.env, WATCHING_PROFILE: '0' };
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)']).status === 0);

test('Node.js: 수집 서버가 꺼져 있어도 SQL 이 많은 앱이 메모리 부족으로 죽지 않고, 켜지면 남은 기록을 보낸다', async () => {
  const port = await freePort(), app = path.join(dir, 'many.js');
  // 문장이 매번 다른 앱(기억해 둔 것을 쓸 수 없다): 요청 3000건 × SQL 100번 × 2000자 = 600MB. 앱의 메모리 한도는 128MB
  fs.writeFileSync(app, `const { createTracer } = require(${JSON.stringify(TRACER)}); const t = createTracer({ agent: 'many', collector: 'http://127.0.0.1:${port}' });
let n = 0; (async () => { while (n < 3000) { await t.transaction('GET /many', async () => { for (let i = 0; i < 100; i++) await t.sql('db', Buffer.alloc(2000, 97 + (i % 26)).toString() + n, async () => {}); }); if (++n % 20 === 0) await new Promise((r) => setTimeout(r, 10)); } console.log('DONE'); setInterval(() => {}, 1000); })();`);
  const k = spawn(process.execPath, ['--max-old-space-size=128', app], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  k.stdout.on('data', (d) => (log += d)); k.stderr.on('data', (d) => (log += d));
  try {
    assert.ok(await until(() => log.includes('DONE') || k.exitCode != null || k.signalCode, 40000) && log.includes('DONE'), '앱이 죽었다: ' + log.slice(0, 600));
    let ids = 0;
    const s = require('node:http').createServer((q, r) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => { assert.ok(b.length < 4e6); ids += JSON.parse(b).tx.length; r.writeHead(204).end(); }); });
    await new Promise((ok) => s.listen(port, '127.0.0.1', ok));
    assert.ok(await until(() => ids >= 50, 15000), `다시 켜진 뒤 받은 요청 ${ids}건`);
    s.closeAllConnections(); s.close();
  } finally { if (k.exitCode == null && k.signalCode == null) { k.kill(); await new Promise((r) => k.once('exit', r)); } }
});

test('Node.js: 수집 서버가 답 없이 멈춰 있어도 앱은 제때 꺼지고, 평소에는 보내던 기록을 마저 보낸다', async () => {
  const hung = net.createServer((s) => { s.on('data', () => {}); s.on('end', () => s.destroy()); s.on('error', () => {}); });
  await new Promise((ok) => hung.listen(0, '127.0.0.1', ok));
  const app = path.join(dir, 'exit.js');
  fs.writeFileSync(app, `const { createTracer } = require(${JSON.stringify(TRACER)}); const t = createTracer({ agent: 'x', collector: process.argv[2] });
t.transaction('GET /x', async () => {}); setTimeout(() => console.log('END'), 1100);`); // 1초에 보내기 시작한 직후 할 일이 끝난다
  const run = async (url) => { const k = spawn(process.execPath, [app, url], { env, stdio: ['ignore', 'pipe', 'ignore'] }); let end = 0; k.stdout.on('data', () => (end = Date.now())); await new Promise((r) => k.once('exit', r)); return Date.now() - end; };
  const ms = await run(`http://127.0.0.1:${hung.address().port}`).finally(() => hung.close());
  assert.ok(ms < 3000, `할 일이 끝나고 ${ms}ms 뒤에야 꺼졌다`);
  const fake = await fakeCollector();
  await run(fake.url);
  assert.equal(fake.got.flatMap((m) => m.tx || []).length, 1);
  await fake.close();
});

test('Python: 같은 SQL 은 한 번만 가리고, 못 보낸 기록은 크기로 막는다', { skip: !PY && '파이썬이 없습니다' }, () => {
  const code = `
import sys, json, time
sys.path.insert(0, sys.argv[1])
import watching_agent as w
w.CFG.update({'url': 'http://127.0.0.1:9', 'hold': 5.0})
q = 'SELECT ' + ', '.join('"item"."price" AS "Item__item_price_col_%d"' % i for i in range(45)) + ' FROM "item" WHERE name = \\'kim\\''
a = w.shape(q, False); t = time.perf_counter()
for i in range(10000): w.shape(q, False)
ms = (time.perf_counter() - t) * 1000
for i in range(3000): w.shape(q + ' AND id = %d /* %d */' % (i, i), False)
for i in range(400):
    tx, tok = w.begin_tx('GET /many')
    tx.steps.extend({'t': 'sql', 'name': 'x' * 2000} for _ in range(100))
    w.end_tx(tx, tok)
held = w._held[0]; n = len(w._finished); ids = 0
while w._finished:
    b = w._take(1000000); ids += len(json.loads(w._pack({'type': 'app', 'tx': b}, b))['tx'])
print(json.dumps({'ms': ms, 'same': a, 'memo': len(w._shapes), 'held': held, 'n': n, 'ids': ids, 'left': w._held[0], 'lost': w._lost}))`;
  const r = spawnSync(PY, ['-c', code, path.join(ROOT, 'agent', 'python')], { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.ok(o.ms < 500, `같은 문장 1만 번에 ${o.ms}ms`); // 매번 가리면 몇 초가 걸린다
  assert.match(o.same, /WHERE name = \?$/); assert.ok(o.memo <= 1000);
  assert.ok(o.held <= 5e6 && o.n > 5 && o.n + o.lost === 400, r.stdout);
  assert.equal(o.ids, o.n); assert.equal(o.left, 0);
});
