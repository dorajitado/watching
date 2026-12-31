// 알림이 끝까지 전달되는지, 수집 서버가 꺼졌다 켜져도 기록이 맞는지, 수집 서버 자신을 돌보는 기능(상태 확인 · 신호 · 백업)을 확인한다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { start, sleep, until, sample, tx, receiver } = require('../helper');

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
  assert.deepEqual(Object.keys(j).sort(), ['ok', 'role', 'storage', 'uptime']);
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

test('일부 대상만 보는 계정: 못 보는 대상의 기록이 아무리 많이 섞여 있어도 끝까지 이어서 읽힌다', async () => {
  const db = new (require('node:sqlite').DatabaseSync)(path.join(c.dir, 'watching.db')), t = Date.now() - 86400000, base = 1e9; // 다른 테스트의 기록과 겹치지 않는 번호
  db.exec('BEGIN');
  const ev = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)'), inc = db.prepare("INSERT INTO incidents (id, key, t, until, level, title, detail, tkind, tname, once, muted) VALUES (?, ?, ?, ?, 'warning', 'x', '', 'server', ?, 0, 0)");
  // 볼 수 있는 것은 7건에 하나씩, 맨 앞에는 못 보는 것만 3,000건
  for (let i = 0; i < 3210; i++) { const name = i < 210 && i % 7 === 0 ? 'pg-mine' : 'pg-other'; ev.run(base + 3210 - i, t, 'warning', 'x', '', 'server', name); inc.run(base + 3210 - i, 'pg' + i, t, t + 1, name); }
  ev.run(base - 1, t, 'warning', 'x', '', 'server', 'pg-mine'); inc.run(base - 1, 'pg-last', t, t + 1, 'pg-mine');
  db.exec('COMMIT'); db.close();
  const who = await c.user('viewer', ['server:pg-mine']);
  for (const [url, key] of [['/api/events', 'events'], ['/api/incidents', 'list']]) {
    for (const limit of [4, 10, 31, 100]) {
      const seen = []; let before = '', more = true, n = 0;
      while (more && n++ < 50) { const r = (await c.get(`${url}?limit=${limit}${before}`, who)).json; seen.push(...r[key]); more = r.more; if (r[key].length) before = '&before=' + r[key].at(-1).id; }
      assert.equal(seen.length, 31, `${url} limit=${limit}`); assert.equal(new Set(seen.map((e) => e.id)).size, 31); assert.ok(seen.every((e) => e.target.name === 'pg-mine'));
    }
  }
  assert.equal((await c.get('/api/events?limit=500', await c.user('viewer', ['server:*']))).json.events.length, 500, '종류 전체를 보는 계정');
  assert.equal((await c.get('/api/events?limit=5', await c.user('viewer', ['db:*']))).json.events.length, 0);
  const proj = (await c.get('/api/events?limit=500', await c.user('viewer', ['project:default']))).json.events;
  assert.ok(proj.length >= 2 && proj.every((e) => e.target && !/^pg-/.test(e.target.name)), '프로젝트로 받은 계정은 그 프로젝트에 있는 대상의 것만');
});

test('진단: 예전에 가려지지 않은 채 저장된 실행 명령도 보여 줄 때 가린다', async () => {
  const db = new (require('node:sqlite').DatabaseSync)(path.join(c.dir, 'watching.db')), put = (id, status, data) => db.prepare("INSERT INTO diag VALUES (?, 'py-app', ?, 'env', ?, '', ?)").run(id, Date.now(), status, JSON.stringify(data));
  put('aaaa', 'done', { env: [['A', '1']], props: [], args: ['python', 'app.py', '--db-password', 'pw1234'], libs: [['flask', '3.0', 1]] }); put('bbbb', 'fail', { error: '실패한 까닭' }); db.close();
  assert.deepEqual((await c.get('/api/diag/aaaa')).json.data, { env: [['A', '1']], props: [], args: ['python', 'app.py', '--db-password', '***'], libs: [['flask', '3.0', 1]] });
  assert.equal((await c.get('/api/diag/bbbb')).json.data.error, '실패한 까닭');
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
  assert.ok(await until(() => /너무 큰 전송/.test(c.log()), 3000), '로그에도 남긴다'); // 응답이 로그보다 먼저 닿을 수 있다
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

test('알림 확인 · 담당자: 볼 수 있는 사람만 표시하고, 풀리면 해소 기록에 누가 맡았는지 남는다', async () => {
  for (const n of ['ack-a', 'ack-b']) await c.ingest(full(n));
  const list = await until(async () => { const r = await c.get('/api/firing'); const f = (r.json.firing || []).filter((x) => x.target && x.target.name.startsWith('ack-')); return f.length === 2 ? f : null; }, 5000);
  assert.ok(list, '켜져 있는 문제 두 건이 보여야 한다');
  assert.equal(list[0].ack, null);
  const a = list.find((x) => x.target.name === 'ack-a'), b = list.find((x) => x.target.name === 'ack-b');
  const v = await c.user('viewer', ['server:ack-a']);
  const seen = (await c.get('/api/firing', v)).json.firing;
  assert.deepEqual(seen.map((x) => x.target.name), ['ack-a'], '못 보는 대상의 문제는 주지 않는다');
  assert.equal((await c.post('/api/ack', { key: b.key, owner: 'x' }, v)).status, 403, '못 보는 대상의 문제는 확인 처리할 수 없다');
  assert.equal((await c.post('/api/ack', { key: 'no-such-key' }, v)).status, 404);
  const r = await c.post('/api/ack', { key: a.key, owner: '김운영<b>', note: '디스크 정리 중' }, v);
  assert.equal(r.status, 200, '보기 전용 계정도 볼 수 있는 대상은 확인할 수 있다');
  assert.equal(r.json.ack.owner, '김운영<b>');
  assert.equal(r.json.ack.by, v.name);
  const after1 = (await c.get('/api/firing')).json.firing.find((x) => x.key === a.key);
  assert.equal(after1.ack.note, '디스크 정리 중');
  assert.equal((await c.del('/api/ack?key=' + encodeURIComponent(b.key))).status, 200);
  await c.post('/api/ack', { key: a.key }, c.admin); // 담당자를 비우면 누른 사람
  assert.equal((await c.get('/api/firing')).json.firing.find((x) => x.key === a.key).ack.owner, c.admin.name);
  await c.ingest(sample('ack-a'));
  const ok = await until(async () => (await c.get('/api/events?level=ok&q=ack-a')).json.events.find((e) => e.target.name === 'ack-a'), 5000);
  assert.ok(ok && ok.detail.includes(`확인: ${c.admin.name}`), '해소 기록에 맡았던 사람이 남는다: ' + (ok && ok.detail));
  assert.ok(!(await c.get('/api/firing')).json.firing.some((x) => x.key === a.key), '풀린 문제는 목록에서 사라진다');
});

test('예방 점검: 디스크가 차는 속도로 남은 날을 내고, 알림 받을 곳 · 백업이 없으면 조치 필요로 올린다', async () => {
  const { slopePerDay } = require('../../collector/report/checkup');
  const DAY = 86400000, t0 = Date.now() - 6 * DAY;
  // 하루에 2% 포인트씩 느는 디스크
  const pts = Array.from({ length: 30 }, (_, i) => ({ t: t0 + (i * 6 * DAY) / 29, v: 70 + (2 * (i * 6)) / 29 }));
  assert.ok(Math.abs(slopePerDay(pts) - 2) < 0.01);
  assert.equal(slopePerDay(pts.slice(0, 3)), null, '점이 너무 적으면 추세를 말하지 않는다');
  assert.equal(slopePerDay([{ t: 1, v: 1 }, { t: 2, v: 2 }, { t: 3, v: 3 }, { t: 4, v: 4 }, { t: 5, v: 5 }, { t: 6, v: 6 }]), null, '기간이 너무 짧으면 말하지 않는다');
  assert.equal(slopePerDay(pts.map((p) => ({ t: t0 + (p.t - t0) / 6, v: p.v }))), null, '하루치 변화만으로는 남은 날을 말하지 않는다');

  const c2 = await start();
  try {
    await c2.ingest({ type: 'server', agent: 'ck-full', cpu: 10, memUsed: 95, memTotal: 100, disks: [{ name: '/', used: 93, total: 100 }, { name: '/data', used: 10, total: 100 }] });
    await c2.ingest({ type: 'server', agent: 'ck-fine', cpu: 5, memUsed: 30, memTotal: 100, disks: [{ name: 'C:', used: 40, total: 100 }] });
    await c2.ingest({ type: 'app', agent: 'ck-app', tx: Array.from({ length: 40 }, (_, i) => tx({ error: i < 8 ? 'boom' : null })), active: [] });
    // 초당 통계와 지표가 저장될 때까지 기다린다 (다른 테스트와 함께 돌면 늦어질 수 있어 시간을 정해 두지 않는다)
    const r = await until(async () => { const x = (await c2.get('/api/checkup')).json; return x.items.some((i) => /요청 40건 중/.test(i.title)) && x.items.some((i) => /디스크\(\/\)/.test(i.title)) && x.items.some((i) => i.target && i.target.name === 'ck-fine' && /디스크/.test(i.title)) ? x : null; }, 15000, 300);
    assert.ok(r, '점검 결과에 서버 · 애플리케이션 항목이 나와야 한다');
    const find = (name, re) => r.items.find((i) => (name ? i.target && i.target.name === name : !i.target) && re.test(i.title));
    assert.equal(find('ck-full', /디스크\(\/\)가 93% 찼습니다/).level, 'fail');
    assert.ok(find('ck-full', /디스크/).todo, '무엇을 하면 되는지가 붙는다');
    assert.equal(find('ck-full', /메모리/).level, 'fail');
    assert.equal(find('ck-fine', /디스크 여유 충분/).level, 'ok');
    assert.equal(find('ck-fine', /메모리 여유 충분/).level, 'ok');
    assert.equal(find('ck-app', /요청 40건 중 20% 가 실패/).level, 'fail');
    assert.equal(find(null, /알림을 받을 곳이 정해져 있지 않습니다/).level, 'fail');
    assert.equal(find(null, /수집 서버가 죽었을 때 알려 줄 장치가 없습니다/).level, 'warn');
    assert.ok(find(null, /백업이 하나도 없습니다/));
    assert.equal(r.fail, r.items.filter((i) => i.level === 'fail').length);
    assert.equal(r.items[0].level, 'fail', '조치가 필요한 것이 맨 위에 온다');
    assert.ok(r.items.findIndex((i) => i.level === 'ok') > r.items.findIndex((i) => i.level === 'warn'));
    // 일부 대상만 보는 계정: 자기 대상의 항목만, 모니터링 자체 항목은 없다
    const v = await c2.user('viewer', ['server:ck-fine']);
    const mine = (await c2.get('/api/checkup', v)).json;
    assert.ok(mine.items.length > 0 && mine.items.every((i) => i.target && i.target.name === 'ck-fine'), JSON.stringify(mine.items.map((i) => i.title)));
    // 알림 받을 곳을 정하면 그 항목이 정상으로 바뀐다
    await c2.post('/api/settings', { rules: { webhook: { url: 'http://127.0.0.1:1/hook', levels: ['critical'] } } });
    const after = (await c2.get('/api/checkup')).json;
    assert.equal(after.items.find((i) => /알림 전송 설정됨/.test(i.title)).level, 'ok');
    // 받을 곳이 있어도 보낼 등급이 다 꺼져 있으면 나가는 알림이 없다
    await c2.post('/api/settings', { rules: { webhook: { url: 'http://127.0.0.1:1/hook', levels: [] } } });
    assert.equal((await c2.get('/api/checkup')).json.items.find((i) => /보낼 등급이 모두 꺼져 있습니다/.test(i.title)).level, 'fail');
  } finally { await c2.stop(); }
});
