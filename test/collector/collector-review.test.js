// 코드 검토에서 찾은 문제가 다시 생기지 않는지 확인한다 (권한 · 재시작 뒤의 알림 · 사라진 장치 · 멈춤 뒤의 알림).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { start, sleep, until, sample, tx } = require('../helper');

let c;
before(async () => {
  c = await start();
  await c.ingest(sample('sv-a'));
  await c.ingest({ type: 'app', agent: 'app-a', tx: [tx()], active: [] });
  await c.ingest({ type: 'app', agent: 'app-b', tx: [tx()], active: [] });
});
after(() => c.stop());
const firing = async (s = c) => (await s.get('/api/firing')).json.firing;

test('요청 하나의 로그: 볼 수 없는 대상의 줄은 빼고 준다', async () => {
  const id = 'abc123abc123';
  for (const a of ['app-a', 'app-b']) await c.ingest({ type: 'app', agent: a, tx: [], active: [], logs: [{ t: Date.now(), src: 'x', lv: 'error', tx: id, msg: 'secret of ' + a }] });
  await sleep(1300);
  const all = (await c.get('/api/logs?tx=' + id)).json.rows.map((r) => r.name).sort();
  assert.deepEqual(all, ['app-a', 'app-b']);
  const v = await c.user('viewer', ['app:app-a']);
  const mine = await c.get('/api/logs?tx=' + id, v);
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.json.rows.map((r) => r.name), ['app-a']);
});

test('같은 이름의 값을 두 번 보내 다른 대상을 읽지 못한다', async () => {
  const v = await c.user('viewer', ['app:app-a']);
  const r = await c.get('/api/logs?kind=app&name=app-a&kind=app&name=app-b', v);
  assert.ok(r.status === 403 || r.json.rows.every((x) => x.name === 'app-a'), r.text.slice(0, 200));
});

test('이름에 / 가 든 대상: 앞부분이 같은 다른 대상의 권한으로 열리지 않는다', async () => {
  const mk = (n) => c.ingest({ type: 'snmp', agent: n, host: '10.0.0.1', ifs: [{ i: 1, name: 'eth0', up: true }] });
  await mk('core'); await mk('core/sw1');
  const v = await c.user('viewer', ['net:core']);
  assert.equal((await c.get('/api/net/core', v)).status, 200);
  assert.equal((await c.get('/api/net/' + encodeURIComponent('core/sw1'), v)).status, 403);
  assert.equal((await c.get('/api/net/core/sw1', v)).status, 403);
});

test('숫자 칸에 글자를 넣어도 조회가 깨지지 않는다', async () => {
  for (const q of ['limit=abc', 'offset=-5', 'min=zz', 'limit=1e99', 'from=abc&to=xyz', 'limit=']) assert.equal((await c.get('/api/app/app-a/tx?' + q)).status, 200, q);
  assert.equal((await c.get('/api/logs?kind=app&name=app-a&limit=zz&before=yy')).status, 200);
});

test('떼어 낸 디스크의 알림은 풀리고, 크기가 0인 디스크가 섞여도 다른 디스크를 본다', async () => {
  const full = { name: '/data', total: 100e9, used: 99e9 }, root = { name: '/', total: 100e9, used: 10e9 };
  await until(async () => { await c.ingest(sample('sv-disk', { disks: [root, { name: '/empty', total: 0, used: 0 }, full] })); return (await firing()).some((f) => f.target.name === 'sv-disk'); }, 9000, 500);
  assert.ok((await firing()).some((f) => f.target.name === 'sv-disk' && /디스크/.test(f.title)), '가득 찬 디스크는 알린다');
  await until(async () => { await c.ingest(sample('sv-disk', { disks: [root] })); return !(await firing()).some((f) => f.target.name === 'sv-disk'); }, 9000, 500);
  assert.deepEqual((await firing()).filter((f) => f.target.name === 'sv-disk'), [], '없어진 디스크의 알림이 남지 않는다');
});

test('중간에 끊기는 페이지는 머리글이 200 이어도 실패로 본다', async () => {
  const s = http.createServer((req, res) => { res.writeHead(200, { 'content-length': '1000' }); res.write('half'); setTimeout(() => res.destroy(), 50); });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  try {
    assert.equal((await c.post('/api/urls', { name: 'cut', url: `http://127.0.0.1:${s.address().port}/`, interval: 10 })).status, 200);
    const last = await until(async () => { const u = (await c.snapshot()).urls.cut; const x = u && (u.last || (u.checks || u).at(-1)); return x && x; }, 9000, 300);
    assert.ok(last, '확인 결과가 있어야 한다');
    assert.ok(!last.ok, JSON.stringify(last));
    assert.match(String(last.error), /끊겼습니다/);
  } finally { s.closeAllConnections(); s.close(); }
});

test('배포 버전 비교: 방문이 많아도 모든 기록으로 센다', async () => {
  const now = Date.now(), H = { origin: c.base };
  for (const [rel, n] of [['v1', 3], ['v2', 5]]) for (let i = 0; i < n; i++) {
    const r = await c.req('POST', `/rum?app=shop&key=${c.browserKey}`, { headers: H, body: { sid: `${rel}-${i}-aaaaaaaa`, vid: `${rel}-${i}`, rel, events: [
      { type: 'page', t: now, name: '/', ms: rel === 'v1' ? 100 : 300, d: {} }, { type: 'error', t: now, name: 'TypeError: x', d: {} }] } });
    assert.ok(r.status < 300, r.text);
  }
  await sleep(1300);
  const r = await c.get('/api/web/shop/releases');
  assert.equal(r.status, 200, r.text);
  const list = r.json.rows;
  const of = (k) => list.find((x) => x.rel === k);
  assert.equal(of('v1').sessions, 3); assert.equal(of('v2').sessions, 5);
  assert.equal(of('v2').errors, 5);
});

test('다시 켠 뒤: 아직 내려가 있는 포트와 실패 중인 주소의 알림이 거짓으로 풀리지 않는다', async () => {
  const s = await start();
  try {
    const send = (up) => s.ingest({ type: 'snmp', agent: 'sw', host: '10.0.0.2', ifs: [{ i: 1, name: 'eth0', up: true }, { i: 2, name: 'eth1', up }] });
    await send(true); await send(false);
    await s.post('/api/urls', { name: 'dead', url: 'http://127.0.0.1:9/', interval: 10 });
    const both = async () => { const f = await firing(s); return f.some((x) => x.target.name === 'sw') && f.some((x) => x.target.name === 'dead'); };
    const ok = await until(async () => { await send(false); return both(); }, 25000, 1000);
    assert.ok(ok, JSON.stringify(await firing(s)));
    const t = Date.now();
    await s.restart();
    for (let i = 0; i < 7; i++) { await send(false); await sleep(1000); }
    const bad = (await s.events()).filter((e) => e.t > t && /해소/.test(e.title) && ['sw', 'dead'].includes(e.target && e.target.name));
    assert.deepEqual(bad.map((e) => e.title), []);
    assert.ok(await both(), '계속 켜져 있어야 한다');
    await send(true);
    assert.ok(await until(async () => !(await firing(s)).some((x) => x.target.name === 'sw'), 8000), '포트가 살아나면 풀린다');
  } finally { await s.stop(); }
});

test('수집 서버가 잠깐 멈췄다 돌아와도 멀쩡한 서버를 "응답 없음"으로 알리지 않는다', async () => {
  // 신호 파일이 생기면 8초 동안 멈추는 장치를 끼워 켠다 (PC 가 잠들었다 깨어난 것과 같다)
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'watching-test-')), pre = path.join(dir, 'freeze.js'), flag = path.join(dir, 'go');
  fs.writeFileSync(pre, `const fs = require('fs'); if (/server\\.js$/.test(process.argv[1] || '')) setInterval(() => { if (fs.existsSync(${JSON.stringify(flag)})) { fs.rmSync(${JSON.stringify(flag)}); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8000); } }, 100).unref();`);
  const s = await start({ env: { NODE_OPTIONS: `--require "${pre.replace(/\\/g, '/')}"` } });
  let live = true;
  try {
    await s.post('/api/settings', { rules: { silent: { on: true, value: 5 } } });
    const loop = (async () => { while (live) { s.ingest(sample('sv-live')).catch(() => {}); await sleep(1000); } })();
    await sleep(2500);
    fs.writeFileSync(flag, '1');
    await sleep(12500);
    live = false; await loop;
    const ev = (await s.events()).filter((e) => /응답 없음/.test(e.title));
    assert.deepEqual(ev.map((e) => e.title), []);
    assert.ok(await s.waitEvent((e) => e.title === '에이전트 응답 없음', 12000), '정말로 끊기면 알린다');
  } finally { live = false; await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
