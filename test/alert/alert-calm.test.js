// 알림이 되풀이되지 않는지: 기준 근처에서 오르내리는 값, 울리는 중에 지운 감시와 조건
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, sleep, until, sample, tx } = require('../helper');

let c;
before(async () => { c = await start({ env: { WATCHING_CALM_MS: '2500' } }); });
after(() => c.stop());
const of = async (name) => (await c.events()).filter((e) => e.target && e.target.name === name);
const firing = async (name) => (await c.get('/api/firing')).json.firing.filter((f) => f.target && f.target.name === name);

test('기준 근처에서 오르내리는 값은 한 번만 알리고, 계속 정상일 때 한 번만 해소한다', async () => {
  for (const mem of [7.9e9, 2e9, 7.9e9, 2e9, 7.9e9, 2e9]) { await c.ingest(sample('wave', { memUsed: mem })); await sleep(300); }
  assert.deepEqual((await of('wave')).map((e) => e.title), ['메모리 사용률 높음'], '오르내릴 때마다 알림이 갔다');
  const f = await firing('wave');
  assert.equal(f.length, 1); assert.match(f[0].detail, /9\d%/, '기준을 넘었을 때의 값을 보여 준다: ' + f[0].detail);
  const ok = await until(async () => { await c.ingest(sample('wave', { memUsed: 2e9 })); return (await of('wave')).some((e) => e.level === 'ok'); }, 8000, 500);
  assert.ok(ok, '계속 정상인데 해소되지 않았다');
  assert.equal((await of('wave')).length, 2);
  assert.equal((await firing('wave')).length, 0);
});

test('처리 중인 요청 수가 기준을 넘나드는 애플리케이션도 한 번만 알린다', async () => {
  const busy = (n) => Array.from({ length: n }, (_, i) => ({ id: 'a' + i, service: 'GET /long', elapsed: 900 }));
  for (let i = 0; i < 4; i++) for (const n of [60, 60, 60, 5, 5, 5]) { await c.ingest({ type: 'app', agent: 'wave-api', tx: [tx()], active: busy(n) }); await sleep(450); } // 판단은 1초마다 한다
  const ev = (await of('wave-api')).filter((e) => /적체/.test(e.title));
  assert.equal(ev.length, 1, ev.map((e) => e.title + ' ' + e.detail).join(' / '));
});

test('지속 시간이 있는 조건은 잠깐 내려갔다 다시 넘어도 해소되지 않고, 처음 알릴 때는 지속 시간을 다 채운다', async () => {
  const rule = { kind: 'server', target: 'long', metric: 'cpu', op: '>=', value: 50, for: 3, level: 'serious', name: 'CPU 오래 높음' };
  assert.equal((await c.post('/api/custom-rules', { rules: [rule] })).status, 200);
  const put = (cpu) => c.ingest(sample('long', { cpu })), mine = async () => (await of('long')).filter((e) => /오래/.test(e.title));
  const t0 = Date.now();
  assert.ok(await until(async () => { await put(70); return (await mine()).length; }, 9000, 400));
  assert.ok(Date.now() - t0 >= 2400, '지속 시간을 채우기 전에 알렸다');
  await put(10); await sleep(500);
  for (let i = 0; i < 8; i++) { await put(70); await sleep(500); } // 다시 넘은 뒤 4초: 해소 시간(2.5초)보다 길다
  assert.equal((await mine()).length, 1, '계속 높은데 해소됐다');
});

test('울리는 중인 조건과 감시를 지우면 켜져 있는 문제에서도 사라진다', async () => {
  assert.equal((await firing('long')).length, 1);
  await c.post('/api/custom-rules', { rules: [] });
  assert.deepEqual((await firing('long')).map((f) => f.title), [], '지운 조건이 남아 있다');
  await c.ingest(sample('guard'));
  const w = (await c.post('/api/watches', { server: 'guard', kind: 'proc', value: 'nginx' })).json; await c.ingest({ type: 'procs', agent: 'guard', list: [], names: { node: 1 }, ports: [80] });
  assert.ok(await until(async () => (await firing('guard')).length === 1, 4000), JSON.stringify(w));
  const id = (await c.get('/api/settings')).json.watches.find((x) => x.server === 'guard').id;
  assert.equal((await c.del('/api/watches/' + id)).status, 200);
  assert.deepEqual((await firing('guard')).map((f) => f.title), [], '지운 감시가 남아 있다');
});
