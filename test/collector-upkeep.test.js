// 알림이 끝까지 전달되는지, 수집 서버가 꺼졌다 켜져도 기록이 맞는지, 수집 서버 자신을 돌보는 기능(상태 확인 · 신호 · 백업)을 확인한다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { start, sleep, until, sample, tx } = require('./helper');

// 요청을 받아 적어 두는 작은 서버. reply(req, 몇 번째) 가 { status, body, wait } 를 정한다.
function receiver(reply = () => ({})) {
  return new Promise((ok) => {
    const hits = [];
    const s = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => {
        hits.push({ method: req.method, url: req.url, body: b });
        const r = reply(req, hits.filter((h) => h.url === req.url).length) || {};
        setTimeout(() => { res.writeHead(r.status || 200, { 'content-type': 'text/html; charset=utf-8' }); res.end(r.body || 'ok'); }, r.wait || 0);
      });
    });
    s.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${s.address().port}`, hits, at: (p) => hits.filter((h) => h.url === p), close: () => new Promise((r) => { s.closeAllConnections(); s.close(r); }) }));
  });
}
const full = (name) => sample(name, { disks: [{ name: '/', total: 100e9, used: 99e9 }] }); // 디스크 99%
const LEVELS = ['critical', 'serious', 'warning', 'ok'];

let c, rx;
before(async () => {
  rx = await receiver((req, n) => (req.url === '/flaky' ? { status: n === 1 ? 503 : 200 } : req.url === '/gone' ? { status: 404 } : req.url === '/maint' ? { body: '<h1>점검 중입니다</h1>' } : req.url === '/slow' ? { wait: 500, body: '로그인' } : {}));
  c = await start({ env: { WATCHING_RETRY_MS: '400,400' } });
});
after(async () => { await c.stop(); await rx.close(); });
const hook = (p, more = {}) => c.post('/api/settings', { rules: { webhook: { url: p ? rx.url + p : '', levels: LEVELS }, ...more } });

test('웹훅: 받는 쪽이 한 번 실패(503)해도 다시 보내서 전달한다', async () => {
  await hook('/flaky');
  assert.equal(await c.ingest(full('retry-01')), 204);
  assert.ok(await until(() => rx.at('/flaky').length >= 2, 6000), '다시 보내야 한다: ' + rx.at('/flaky').length + '번');
  assert.match(JSON.parse(rx.at('/flaky')[1].body).text, /retry-01/);
  await sleep(1000);
  assert.equal(rx.at('/flaky').length, 2, '성공한 뒤에는 더 보내지 않는다');
  const last = (await c.get('/api/settings')).json.webhookLast;
  assert.equal(last.ok, true);
  assert.equal(last.tries, 2);
});

test('웹훅: 주소가 틀린 경우(404)는 다시 보내지 않는다', async () => {
  await hook('/gone');
  await c.ingest(full('retry-02'));
  assert.ok(await until(() => rx.at('/gone').length >= 1, 4000));
  await sleep(1500);
  assert.equal(rx.at('/gone').length, 1);
});

test('알림 잠시 끄기: 기록은 남기고 보내지 않는다. 끝나면 풀리지 않은 문제를 알린다', async () => {
  await hook('/mute');
  const viewer = await c.user('viewer');
  assert.equal((await c.post('/api/mute', { minutes: 10 }, viewer)).status, 403, '보기 전용 계정은 끌 수 없다');
  const on = await c.post('/api/mute', { minutes: 10, note: '정기 배포' });
  assert.equal(on.status, 200);
  assert.ok((await c.snapshot()).mute.until > Date.now());
  await c.ingest(full('mute-01'));
  const ev = await c.waitEvent((e) => e.target && e.target.name === 'mute-01' && e.level !== 'ok');
  assert.ok(ev, '알림 기록에는 남아야 한다');
  assert.match(ev.detail, /점검 중이라 보내지 않음/);
  await sleep(1200);
  assert.equal(rx.at('/mute').length, 0, '끈 동안에는 보내지 않는다');
  assert.equal((await c.del('/api/mute')).status, 200);
  assert.ok(await until(() => rx.at('/mute').length >= 1, 4000), '다시 켜면 풀리지 않은 문제를 알린다');
  assert.match(JSON.parse(rx.at('/mute')[0].body).text, /mute-01.*점검이 끝난 뒤에도 계속/);
  assert.equal((await c.snapshot()).mute, null);
});

test('알림 잠시 끄기: 고른 대상만 끌 수 있다', async () => {
  await hook('/mute2');
  await c.ingest(sample('mute-a'));
  await c.ingest(sample('mute-b'));
  await c.post('/api/mute', { minutes: 10, targets: ['server:mute-a'] });
  await c.ingest(full('mute-a'));
  await c.ingest(full('mute-b'));
  assert.ok(await until(() => rx.at('/mute2').length >= 1, 4000));
  await sleep(800);
  const texts = rx.at('/mute2').map((h) => JSON.parse(h.body).text).join('\n');
  assert.match(texts, /mute-b/);
  assert.doesNotMatch(texts, /mute-a/);
  await c.del('/api/mute');
});

test('다시 켠 뒤: 꺼져 있던 사이에 풀린 문제는 "해소"로 남고, 그대로인 문제는 다시 알리지 않는다', async () => {
  await hook('');
  await c.ingest(full('rs-fixed'));
  await c.ingest(full('rs-still'));
  assert.ok(await c.waitEvent((e) => e.target && e.target.name === 'rs-still' && e.level !== 'ok'));
  await sleep(3500); // 켜져 있는 알림을 저장할 시간
  await c.restart();
  await c.ingest(sample('rs-fixed')); // 꺼져 있는 동안 디스크를 비웠다
  await c.ingest(full('rs-still'));
  const ok = await c.waitEvent((e) => e.target && e.target.name === 'rs-fixed' && e.level === 'ok');
  assert.ok(ok, '"해소"가 기록돼야 한다');
  assert.match(ok.title, /해소/);
  await sleep(500);
  const still = (await c.events()).filter((e) => e.target && e.target.name === 'rs-still');
  assert.equal(still.length, 1, '같은 문제를 다시 알리면 안 된다: ' + JSON.stringify(still.map((e) => e.title)));
});

test('상태 확인 주소(/health): 로그인 없이 열리고, 살아 있는지만 알려 준다', async () => {
  const r = await fetch(c.base + '/health');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.deepEqual(Object.keys(j).sort(), ['ok', 'storage', 'uptime']);
});

test('살아 있다는 신호: 정해 둔 주소를 부른다', async () => {
  const viewer = await c.user('viewer');
  assert.equal((await c.get('/api/upkeep', viewer)).status, 403);
  assert.equal((await c.post('/api/heartbeat-test', {})).status, 400, '주소가 없으면 안내한다');
  const set = await c.post('/api/upkeep', { heartbeat: { url: rx.url + '/beat', every: 1 } });
  assert.equal(set.json.heartbeat.url, rx.url + '/beat');
  const t = await c.post('/api/heartbeat-test', {});
  assert.equal(t.json.ok, true);
  assert.ok(await until(() => rx.at('/beat').length >= 2, 8000), '저장하면 주기적으로도 보낸다');
  assert.equal(rx.at('/beat')[0].method, 'GET');
  assert.equal((await c.post('/api/upkeep', { heartbeat: { url: 'javascript:alert(1)' } })).json.heartbeat.url, '', 'http(s) 주소만 받는다');
});

test('백업: 온전한 사본과 프로젝트 키를 남기고, 정해 둔 개수만 보관한다', async () => {
  await c.post('/api/upkeep', { backup: { on: true, keep: 1, hour: 4 } });
  const a = await c.post('/api/backup', {});
  assert.equal(a.json.result.ok, true, JSON.stringify(a.json.result));
  const file = path.join(c.dir, 'backup', a.json.result.file);
  assert.ok(fs.statSync(file).size > 0);
  const db = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true });
  assert.ok(db.prepare('SELECT count(*) AS n FROM settings').get().n > 0, '설정이 들어 있어야 한다');
  assert.ok(db.prepare("SELECT count(*) AS n FROM targets WHERE name = 'rs-still'").get().n === 1, '대상이 들어 있어야 한다');
  db.close();
  assert.ok(fs.existsSync(file.replace(/\.db$/, '.project.json')), '프로젝트 키도 함께 둔다');
  await sleep(1100);
  const b = await c.post('/api/backup', {});
  assert.equal(b.json.result.ok, true);
  assert.deepEqual(b.json.backups.map((x) => x.file), [b.json.result.file], '오래된 것은 지운다');
  assert.equal(fs.readdirSync(path.join(c.dir, 'backup')).length, 2, '사본 하나와 그 키 파일만 남는다');
});

test('알림 기록: 옛날 것까지 나눠서 읽고, 등급 · 글자로 거른다. 못 보는 대상의 것은 주지 않는다', async () => {
  const p1 = (await c.get('/api/events?limit=2')).json;
  assert.equal(p1.events.length, 2);
  assert.equal(p1.more, true);
  assert.ok(p1.events[0].id > p1.events[1].id, '최신부터');
  const p2 = (await c.get(`/api/events?limit=2&before=${p1.events[1].id}`)).json;
  assert.ok(p2.events.every((e) => e.id < p1.events[1].id));
  const oks = (await c.get('/api/events?level=ok')).json.events;
  assert.ok(oks.length >= 1 && oks.every((e) => e.level === 'ok'));
  const found = (await c.get('/api/events?q=rs-fix')).json.events;
  assert.ok(found.length >= 2 && found.every((e) => e.target.name === 'rs-fixed'));
  assert.equal((await c.get('/api/events?q=rs_fix')).json.events.length, 0, '_ 는 아무 글자가 아니라 글자 그대로 찾는다');
  const scoped = await c.user('viewer', ['server:rs-fixed']);
  const mine = (await c.get('/api/events', scoped)).json.events;
  assert.ok(mine.length >= 2 && mine.every((e) => e.target && e.target.name === 'rs-fixed'));
});

test('앱 서버의 시계가 틀려도: 집계가 늦지 않고 기록이 제자리에 찍힌다', async () => {
  const now = Date.now();
  // 20초 빠른 서버
  const a = tx({ start: now + 20000 - 40, end: now + 20000 });
  await c.ingest({ type: 'app', agent: 'clock-fast', now: now + 20000, tx: [a], active: [] });
  const got = (await c.get('/api/tx/' + a.id)).json;
  assert.ok(Math.abs(got.end - now) < 3000, '수집 서버 시각으로 맞춰야 한다: ' + (got.end - now));
  assert.ok(await until(async () => ((await c.snapshot()).apps['clock-fast'].stats || []).some((s) => s.tps > 0), 4000), '몇 초 안에 집계돼야 한다 (20초 뒤가 아니라)');
  // 15분 느린 서버
  const b = tx({ start: now - 900000 - 40, end: now - 900000 });
  await c.ingest({ type: 'app', agent: 'clock-slow', now: Date.now() - 900000, tx: [b], active: [] });
  assert.ok(Math.abs((await c.get('/api/tx/' + b.id)).json.end - Date.now()) < 3000);
  const point = (await c.snapshot()).apps['clock-slow'].tx.find((p) => p[0] === b.id);
  assert.ok(point && Date.now() - point[1] < 5000, '분포도에 지금 시각으로 찍혀야 한다');
  const ev = await c.waitEvent((e) => e.target && e.target.name === 'clock-slow' && /시계/.test(e.title));
  assert.match(ev.detail, /900초 느립니다/);
});

test('늦게 도착한 기록(수집 서버가 꺼져 있던 동안의 것): 원래 시각으로 남기고, 지금의 알림에는 섞지 않는다', async () => {
  const end = Date.now() - 60000;
  const old = Array.from({ length: 12 }, () => tx({ start: end - 5000, end, elapsed: 5000 }));
  await c.ingest({ type: 'app', agent: 'late-app', now: Date.now(), tx: old });
  assert.ok(Math.abs((await c.get('/api/tx/' + old[0].id)).json.end - end) < 1000, '원래 시각 그대로');
  await sleep(3500);
  assert.ok(!(await c.events()).some((e) => e.target && e.target.name === 'late-app' && /지연/.test(e.title)), '지나간 기록으로 알리면 안 된다');
  const sv = Date.now();
  await c.ingest({ ...sample('late-sv', { cpu: 55 }), at: sv - 40000, now: sv }); // 40초 전에 잰 값
  const m = (await c.snapshot()).servers['late-sv'].samples.at(-1);
  assert.ok(Math.abs(m.t - (Date.now() - 40000)) < 3000, '서버 지표도 잰 시각으로 들어간다');
  assert.equal(m.at, undefined);
});

test('같은 이름의 앱이 여러 대에서 돌 때: 처리 중인 요청을 합쳐서 보여 준다', async () => {
  const busy = Array.from({ length: 45 }, (_, i) => ({ id: 'b' + i, service: 'GET /stuck', elapsed: 30000 }));
  for (let i = 0; i < 3; i++) {
    await c.ingest({ type: 'app', agent: 'twin', host: 'web-a', inst: 'web-a:1', tx: [], active: busy });
    await c.ingest({ type: 'app', agent: 'twin', host: 'web-b', inst: 'web-b:1', tx: [], active: [] });
    const act = (await c.snapshot()).apps.twin.active;
    assert.equal(act.list.length, 45, '한가한 쪽이 보낸 뒤에도 45건이 보여야 한다');
    assert.equal(act.insts, 2);
  }
  assert.ok(await c.waitEvent((e) => e.target && e.target.name === 'twin' && /적체/.test(e.title), 6000), '적체 알림이 울려야 한다');
});

test('너무 큰 전송(5MB 초과): 조용히 끊지 않고 이유를 돌려준다', async () => {
  const r = await c.req('POST', '/ingest', { body: JSON.stringify({ type: 'app', agent: 'big', tx: [], pad: 'x'.repeat(6e6) }), headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 413);
  assert.match(r.json.error, /5MB/);
  assert.match(c.log(), /너무 큰 전송/);
});

test('URL: 정상 코드로 뜨는 "점검 중" 페이지와 느린 응답을 잡아낸다', async () => {
  await hook('', { url: { fail: { on: true, value: 1 } } });
  assert.equal((await c.post('/api/urls', { name: 'maint', url: rx.url + '/maint', interval: 10, expect: '로그인' })).status, 200);
  assert.equal((await c.post('/api/urls', { name: 'slow', url: rx.url + '/slow', interval: 10, slow: 200, expect: '로그인' })).status, 200);
  const bad = await c.waitEvent((e) => e.target && e.target.name === 'maint' && e.level !== 'ok');
  assert.equal(bad.title, 'URL 응답 실패');
  assert.match(bad.detail, /내용이 다릅니다/);
  const slow = await c.waitEvent((e) => e.target && e.target.name === 'slow' && e.level !== 'ok');
  assert.equal(slow.title, 'URL 응답 느림');
  assert.match(slow.detail, /기준 200ms/);
  const snap = await c.snapshot();
  assert.equal(snap.urls.slow.slowMs, 200);
  assert.equal(snap.urls.slow.checks.at(-1).ok, true, '느린 것은 실패가 아니다');
  // 고치기
  assert.equal((await c.post('/api/urls', { name: 'slow', url: rx.url + '/slow', interval: 10, slow: 0, edit: true })).status, 200);
  assert.equal((await c.get('/api/settings')).json.urls.find((u) => u.name === 'slow').slow, 0);
  assert.equal((await c.post('/api/urls', { name: 'slow', url: rx.url + '/slow' })).status, 400, 'edit 없이 같은 이름은 거절');
});
