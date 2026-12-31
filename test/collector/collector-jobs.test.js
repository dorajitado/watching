// 정기 작업 감시 · 포트 확인 · 점검 예약 · 이름표
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { start, until, sleep, sample, receiver } = require('../helper');

let c, rx;
before(async () => { c = await start({ env: { WATCHING_JOB_MIN_MS: '1000' } }); rx = await receiver(); }); // 1분을 1초로 줄여 본다
after(async () => { await c.stop(); if (rx) await rx.close(); });
const job = async (name) => (await c.snapshot()).jobs[name];
const hit = (token, tail = '', body) => c.req('POST', `/job/${token}${tail}`, { body: body === undefined ? undefined : body });
const firing = async (name, title) => (await c.get('/api/firing')).json.firing.some((f) => f.target && f.target.name === name && f.title === title);

test('정기 작업: 끝났다는 신호를 받으면 정상, 종료 코드가 0 이 아니면 실패로 알리고, 다시 성공하면 풀린다', async () => {
  const r = await c.post('/api/jobs', { name: 'DB 백업', mode: 'every', every: 60, grace: 5 });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.token, /^[a-f0-9]{32}$/);
  assert.equal((await job('DB 백업')).state, 'wait');
  assert.equal((await hit(r.json.token, '/start')).status, 200);
  assert.equal((await job('DB 백업')).state, 'run');
  await sleep(120);
  assert.equal((await hit(r.json.token, '/0')).status, 200);
  let j = await job('DB 백업');
  assert.equal(j.state, 'ok');
  assert.ok(j.last.ms >= 100 && j.last.ms < 5000, `걸린 시간 ${j.last.ms}`);
  assert.equal(JSON.stringify(j).includes(r.json.token), false, '주소는 화면 전체에 뿌리지 않는다');
  await hit(r.json.token, '/3', 'line1\ndisk full');
  j = await job('DB 백업');
  assert.equal(j.state, 'fail'); assert.equal(j.last.code, 3);
  assert.ok(await until(() => firing('DB 백업', '정기 작업 실패')));
  await hit(r.json.token, '/start');
  assert.ok(await firing('DB 백업', '정기 작업 실패'), '다시 도는 중에는 풀지 않는다');
  await hit(r.json.token);
  assert.equal((await job('DB 백업')).state, 'ok');
  assert.ok(await until(async () => !(await firing('DB 백업', '정기 작업 실패'))));
  const d = await c.get('/api/job/' + encodeURIComponent('DB 백업'));
  assert.equal(d.json.history.length, 3); assert.equal(d.json.history[1].note, 'line1\ndisk full'); assert.equal(d.json.token, r.json.token);
  assert.equal((await hit(r.json.token, '/-1')).status, 200, '윈도우의 음수 종료 코드');
  assert.equal((await job('DB 백업')).last.ok, false);
});

test('정기 작업: 정해 둔 때가 지나도 신호가 없으면 알리고, 신호가 오면 풀린다', async () => {
  const { token } = (await c.post('/api/jobs', { name: 'late', mode: 'every', every: 1, grace: 1 })).json;
  assert.ok(await until(async () => (await job('late')).state === 'late', 8000));
  assert.ok(await until(() => firing('late', '정기 작업이 돌지 않음')));
  await hit(token);
  assert.equal((await job('late')).state, 'ok');
  // 시작만 하고 끝나지 않은 것도 잡는다
  await hit(token, '/start');
  assert.ok(await until(async () => (await job('late')).state === 'late', 8000));
  // 오래 돌면 알리기
  const l = (await c.post('/api/jobs', { name: 'long', mode: 'every', every: 600, max: 1 })).json;
  await hit(l.token, '/start');
  assert.ok(await until(async () => (await job('long')).state === 'long', 5000));
  await hit(l.token);
  assert.equal((await job('long')).state, 'ok');
});

test('정기 작업: 주소를 아는 것만 받고, 값과 권한을 검사한다', async () => {
  const { token } = (await c.post('/api/jobs', { name: 'guard', mode: 'at', at: '02:00', days: [1, 1, 9], grace: 10 })).json;
  assert.deepEqual((await job('guard')).days, [1]);
  assert.equal((await hit('0'.repeat(32))).status, 404);
  assert.equal((await hit(token, '/what')).status, 404);
  assert.equal((await c.post('/api/jobs', { name: 'x', mode: 'at', at: '25:00' })).status, 400);
  assert.equal((await c.post('/api/jobs', { name: 'a/b', mode: 'every' })).status, 400);
  assert.equal((await c.post('/api/jobs', { name: 'constructor', mode: 'every' })).status, 400);
  assert.equal((await c.post('/api/jobs', { name: 'guard', mode: 'every' })).status, 400, '같은 이름');
  const viewer = await c.user('viewer');
  assert.equal((await c.post('/api/jobs', { name: 'v', mode: 'every' }, viewer)).status, 403);
  const seen = await c.get('/api/job/guard', viewer);
  assert.equal(seen.status, 200); assert.equal(seen.json.token, undefined, '주소는 관리자만 본다');
  const only = await c.user('viewer', ['job:late']);
  assert.equal((await c.get('/api/job/guard', only)).status, 403);
  assert.deepEqual(Object.keys((await c.snapshot(only)).jobs), ['late']);
  const nt = (await c.post('/api/jobs', { name: 'guard', renew: true })).json.token;
  assert.notEqual(nt, token);
  assert.equal((await hit(token)).status, 404); assert.equal((await hit(nt)).status, 200);
  assert.equal((await c.del('/api/targets/job/guard')).status, 200);
  assert.equal((await hit(nt)).status, 404);
  assert.equal(await job('guard'), undefined);
});

test('포트 확인: 열려 있으면 정상, 닫히면 실패로 알린다', async () => {
  const srv = net.createServer((s) => s.on('error', () => {})); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  assert.equal((await c.post('/api/urls', { name: 'bad', url: 'tcp://127.0.0.1' })).status, 400);
  assert.equal((await c.post('/api/urls', { name: 'bad', url: 'tcp://127.0.0.1:99999' })).status, 400);
  assert.equal((await c.post('/api/urls', { name: 'db-port', url: `tcp://127.0.0.1:${port}`, interval: 10 })).status, 200);
  const lastOf = async () => ((await c.snapshot()).urls['db-port'] || { checks: [] }).checks.at(-1);
  assert.ok(await until(async () => (await lastOf() || {}).ok === true));
  await new Promise((r) => srv.close(r));
  assert.equal((await c.post('/api/urls', { name: 'shut', url: `tcp://127.0.0.1:${port}`, interval: 10 })).status, 200);
  const shut = await until(async () => ((await c.snapshot()).urls.shut || { checks: [] }).checks.at(-1));
  assert.equal(shut.ok, false); assert.match(shut.error, /^포트가 닫혀 있습니다/);
});

test('점검 예약: 정한 시간에는 저절로 끄고, 묶음으로도 고를 수 있으며, "지금 다시 켜기"는 이번만 건너뛴다', async () => {
  await c.post('/api/settings', { rules: { webhook: { url: rx.url + '/sched', levels: ['critical', 'serious', 'warning', 'ok'] } } });
  await c.ingest(sample('sc-a')); await c.ingest(sample('sc-b'));
  assert.equal((await c.post('/api/target-meta', { kind: 'server', name: 'sc-a', alias: '주문 서버', group: '운영', owner: '홍길동' })).status, 200);
  const now = new Date(Date.now() - 60000), at = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const viewer = await c.user('viewer');
  assert.equal((await c.post('/api/mute-sched', { list: [] }, viewer)).status, 403);
  assert.equal((await c.post('/api/mute-sched', { list: [{ at: '9시' }] })).status, 400);
  const other = [(now.getDay() + 3) % 7];
  let r = await c.post('/api/mute-sched', { list: [{ at, days: other, minutes: 30 }] });
  assert.equal(r.json.now.length, 0, '오늘이 아닌 요일');
  r = await c.post('/api/mute-sched', { list: [{ at, days: [now.getDay()], minutes: 30, targets: ['group:운영'], note: '정기 배포' }] });
  assert.equal(r.json.now.length, 1);
  const m = (await c.snapshot()).mute;
  assert.equal(m.sched, true); assert.equal(m.note, '정기 배포'); assert.deepEqual(m.targets, ['group:운영']);
  const full = (n) => sample(n, { disks: [{ name: '/', total: 100e9, used: 99e9 }] });
  await c.ingest(full('sc-a')); await c.ingest(full('sc-b'));
  const texts = () => rx.at('/sched').map((h) => JSON.parse(h.body).text).join('\n');
  assert.ok(await until(() => /sc-b/.test(texts()), 5000));
  assert.doesNotMatch(texts(), /주문 서버|sc-a/, '점검 중인 묶음은 보내지 않는다');
  assert.equal((await c.del('/api/mute')).status, 200);
  assert.equal((await c.snapshot()).mute, null);
  assert.ok(await until(() => /주문 서버/.test(texts()), 5000), '다시 켜면 풀리지 않은 문제를 알린다');
  assert.match(texts(), /홍길동/, '담당도 함께');
  assert.equal((await c.get('/api/mute-sched')).json.list.length, 1, '예약 자체는 남는다');
});
