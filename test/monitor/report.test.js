// 종류별 보고서: 종류 · 기간 · 대상을 골랐을 때 맞는 숫자가 나오는지, 메일로도 같은 내용이 가는지.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');
const { start, until, sample, tx } = require('../helper');
const { KINDS, shiftOf } = require('../../collector/report/report-kinds');

const DAY = 86400000, mid = (n = 0) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime(); };
let c, smtp, mails = [];
before(async () => {
  c = await start();
  await c.ingest(sample('sv-a')); await c.ingest(sample('sv-b'));
  await c.ingest({ type: 'app', agent: 'app-a', tx: [tx()], active: [] });
  await c.stop({ keep: true });
  // 어제 · 그제의 요약을 넣는다. 오늘 0시 정각의 줄은 어제 보고서에 들어가면 안 된다
  const db = new DatabaseSync(c.dir + '/watching.db');
  const s = db.prepare('INSERT OR REPLACE INTO server_roll (name, t, cpu, mem, rx, tx, cpuMax, n, disk, memMax, mins) VALUES (?, ?, ?, ?, 0, 0, ?, 300, ?, ?, 5)'), a = db.prepare('INSERT OR REPLACE INTO app_roll (name, t, reqs, wsum, err, active, secs, peak, mins) VALUES (?, ?, ?, ?, ?, 0, 300, 5, 5)');
  for (let t = mid(-2); t < mid(0); t += 300000) { const y = t >= mid(-1), hot = t === mid(-1) + 3600000; s.run('sv-a', t, y ? 40 : 20, 50, hot ? 99 : 45, 60, 55); s.run('sv-b', t, 10, 30, 12, 97, 31); a.run('app-a', t, 100, 100 * (y ? 200 : 100), y ? 10 : 0); }
  s.run('sv-a', mid(0), 100, 100, 100, 100, 100); a.run('app-a', mid(0), 1e6, 1, 1e6);
  const i = db.prepare('INSERT INTO incidents (id, key, t, until, level, title, detail, tkind, tname, once) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  i.run(900001, 'x1', mid(-1) + 1000, mid(-1) + 61000, 'critical', 'CPU 사용률 높음', '<img src=x onerror=1>', 'server', 'sv-a', 0); i.run(900002, 'x2', mid(-1) + 5000, mid(-1) + 185000, 'warning', '에러율 급증', '', 'app', 'app-a', 0); i.run(900003, 'x3', mid(0), mid(0) + 1, 'critical', '오늘 것', '', 'server', 'sv-a', 0);
  db.prepare("INSERT OR REPLACE INTO settings VALUES ('rollTo', ?)").run(String(mid(0)));
  db.prepare("UPDATE targets SET first = ? WHERE kind IN ('server', 'app')").run(mid(-30));
  db.close();
  await c.boot();
  smtp = net.createServer((k) => {
    let data = null, buf = ''; k.on('error', () => {}); k.write('220 test\r\n');
    k.on('data', (d) => { buf += d; for (let i2; (i2 = buf.indexOf('\r\n')) >= 0;) { const l = buf.slice(0, i2); buf = buf.slice(i2 + 2);
      if (data) { if (l === '.') { mails.push(data.join('\r\n')); data = null; k.write('250 ok\r\n'); } else data.push(l); } else if (/^DATA/i.test(l)) { data = []; k.write('354 go\r\n'); } else if (/^QUIT/i.test(l)) { k.end('221 bye\r\n'); } else k.write('250 ok\r\n'); } });
  });
  await new Promise((r) => smtp.listen(0, '127.0.0.1', r));
});
after(async () => { smtp.close(); await c.stop(); });

const rep = async (kind, from, to, more = '') => { const r = await c.get(`/api/report?kind=${kind}&from=${from}&to=${to}${more}`); assert.equal(r.status, 200, r.text); return r.json; };
const cell = (x) => (x && typeof x === 'object' ? x.v : x), row = (r, title, name) => r.sections.find((s) => s.title === title).rows.find((x) => cell(x[0]) === name);

test('모든 종류가 열리고, 대상이 없으면 비었다고 알린다', async () => {
  for (const k of Object.keys(KINDS)) { const r = await rep(k, mid(-1), mid(0), '&unit=day'); assert.equal(r.title, KINDS[k]); if (k !== 'all') assert.ok(Array.isArray(r.sections) && Array.isArray(r.tiles), k); }
  for (const k of ['db', 'web', 'url', 'net', 'mw']) assert.equal((await rep(k, mid(-1), mid(0))).empty, true, k);
  assert.equal((await rep('nope', mid(-1), mid(0))).kind, 'all', '모르는 종류는 종합으로');
});

test('서버 일간: 어제 것만 세고(오늘 0시 정각은 빼고) 그제와 견준다', async () => {
  const r = await rep('server', mid(-1), mid(0), '&unit=day'), a = row(r, '서버별 자원 사용', 'sv-a'), b = row(r, '서버별 자원 사용', 'sv-b');
  assert.equal(a[2].v, '40%'); assert.equal(a[2].d, 100, '그제 20% → 어제 40%');
  assert.equal(a[3].v, '40%', '튄 값(5분 한 칸의 99%)은 빠진다'); assert.equal(a[4].v, '99%'); assert.match(a[4].note, / 01:00$/);
  assert.equal(a[1].v, '100%'); assert.equal(a[8].v, '1건', '어제 생긴 문제만');
  assert.equal(b[7].lv, 'critical', '디스크 97%'); assert.equal(cell(r.sections[0].rows[0][0]), 'sv-b', '여유가 적은 서버가 먼저');
  assert.ok(!r.ok && r.worst.some((x) => x.includes('sv-b') && x.includes('디스크')));
  assert.equal(r.sections.find((s) => s.type === 'grid').heads.length, 24);
  const one = await rep('server', mid(-1), mid(0), '&unit=day&name=sv-a');
  assert.equal(one.tiles[0][1], '1'); assert.ok(!JSON.stringify(one.sections).includes('sv-b')); assert.ok(one.sections.some((s) => s.title === '시간별 사용량'));
});

test('애플리케이션 일간: 요청 수 · 평균 · 에러율이 맞다', async () => {
  const r = await rep('app', mid(-1), mid(0), '&unit=day'), a = row(r, '애플리케이션별', 'app-a');
  assert.equal(a[2].v, '28,800'); assert.equal(a[3].v, '200ms'); assert.equal(a[3].d, 100); assert.equal(a[5].v, '10.00%'); assert.equal(a[5].lv, 'warning');
  assert.ok(r.worst.some((x) => x.includes('실패')) && r.worst.some((x) => x.includes('느려짐')));
});

test('알림 보고서: 기간 안의 문제만, 이어진 시간까지', async () => {
  const r = await rep('alert', mid(-1), mid(0), '&unit=day');
  assert.equal(r.tiles[0][1], '2'); assert.equal(r.tiles[2][1], '2분', '1분과 3분의 평균'); assert.equal(r.sections.at(-1).rows.length, 2);
  assert.equal((await rep('all', mid(-1), mid(0), '&unit=day')).kind, 'all');
});

test('앞 기간: 어제 · 지난주 · 지난달의 같은 만큼', () => {
  const T = (s) => new Date(s).getTime(), f = (a, b, u) => shiftOf(T(a), T(b), u);
  assert.deepEqual(f('2026-12-31 00:00', '2026-12-31 15:00', 'day'), [T('2026-12-30 00:00'), T('2026-12-30 15:00')]);
  assert.deepEqual(f('2026-12-28 00:00', '2026-12-31 15:00', 'week'), [T('2026-12-21 00:00'), T('2026-12-24 15:00')]);
  assert.deepEqual(f('2026-11-01 00:00', '2026-12-01 00:00', 'month'), [T('2026-10-01 00:00'), T('2026-11-01 00:00')], '30일인 달도 31일인 지난달 전체와');
  assert.deepEqual(f('2026-03-01 00:00', '2026-03-31 09:00', 'month'), [T('2026-02-01 00:00'), T('2026-03-01 00:00')], '이번 달과 겹치지 않는다');
  assert.deepEqual(f('2026-12-31 10:00', '2026-12-31 12:00', ''), [T('2026-12-31 08:00'), T('2026-12-31 10:00')]);
});

test('권한: 일부 대상만 보는 계정은 어떤 종류도 못 열고, 보기 전용은 메일을 보내지 못한다', async () => {
  const s = await c.user('viewer', ['server:sv-a']), v = await c.user('viewer');
  for (const k of Object.keys(KINDS)) assert.equal((await c.get(`/api/report?kind=${k}&name=sv-b`, s)).status, 403, k);
  assert.equal((await c.get('/api/report?kind=server', v)).status, 200);
  assert.equal((await c.post('/api/report-send', { kind: 'server' }, v)).status, 403);
  assert.equal((await c.post('/api/reports', { daily: true }, v)).status, 403);
});

test('메일: 고른 종류 · 기간 · 대상의 보고서가 가고, 단추는 같은 보고서를 연다', async () => {
  const st = (await c.get('/api/settings')).json;
  assert.equal((await c.post('/api/settings', { rules: { ...st.rules, mail: { host: '127.0.0.1', port: smtp.address().port, secure: 'none', user: '', pass: '', from: 'watching@test.local', to: 'ops@test.local' } } })).status, 200);
  const r = await c.post('/api/report-send', { kind: 'server', name: 'sv-a', unit: 'day', from: mid(-1), to: mid(0) });
  assert.equal(r.status, 200, r.text);
  assert.ok(await until(() => mails.length === 1, 4000));
  const m = mails[0], word = (s) => s.replace(/=\?utf-8\?b\?([^?]+)\?=\s*/gi, (_, b) => Buffer.from(b, 'base64').toString()), subject = word(/^Subject: ((?:.*\r\n[ \t])*.*)/im.exec(m)[1]);
  const body = [...m.matchAll(/base64\r\n(?:.*\r\n)*?\r\n([A-Za-z0-9+/=\r\n]+)/g)].map((x) => Buffer.from(x[1].replace(/\s/g, ''), 'base64').toString()).join('\n');
  assert.match(subject, /일간 서버 보고서 · sv-a/);
  assert.match(body, /서버별 자원 사용/); assert.ok(!body.includes('<img src=x')); assert.ok(body.includes('&lt;img src=x'));
  const d = new Date(mid(-1)); assert.ok(body.includes(`k=server&amp;u=day&amp;d=${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}&amp;n=sv-a`), '단추 주소');
});

test('정기 메일: 보낼 종류를 고르고, 모르는 종류는 버린다', async () => {
  assert.deepEqual((await c.post('/api/reports', { daily: true, hour: 9, kinds: ['server', 'app', '__proto__', 'nope'] })).json.sched.kinds, ['server', 'app']);
  assert.deepEqual((await c.post('/api/reports', { daily: false, hour: 9 })).json.sched.kinds, ['server', 'app'], '안 보내면 그대로');
  assert.deepEqual((await c.post('/api/reports', { daily: false, hour: 9, kinds: [] })).json.sched.kinds, ['all'], '다 끄면 종합');
  const saved = {}, report = require('../../collector/report/report')({ storage: { getSetting: (k) => saved[k], setSetting: (k, v) => { saved[k] = v; } }, targets: new Map([['server:a', { kind: 'server', name: 'a' }]]) });
  report.setSched({ daily: true, hour: 0, kinds: ['server', 'web', 'alert'] });
  assert.deepEqual(report.mailKinds(), ['server', 'alert'], '대상이 없는 종류는 빈 메일이 가지 않게 뺀다');
});
