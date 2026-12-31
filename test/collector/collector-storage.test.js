// 저장과 재시작: 데이터가 남는지, 저장 파일에 문제가 생겨도 이어지는지, 다시 켰을 때 알림이 맞는지 확인한다.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ROOT, start, sleep, until, sample, tx, run } = require('../helper');

const rows = (c, sql, ...args) => { const d = c.db(); try { return d.prepare(sql).all(...args); } finally { d.close(); } };

test('다시 켜도 대상 · 최근 지표 · 요청 · 계정 · 설정이 남는다', async () => {
  const c = await start();
  try {
    const x = tx({ service: 'GET /keep' });
    await c.ingest(sample('keep-sv', { cpu: 41 }));
    await c.ingest({ type: 'app', agent: 'keep-app', tx: [x] });
    await c.post('/api/settings', { rules: { server: { cpu: { on: true, value: 77, for: 3 } } } });
    await c.restart();
    const snap = await c.snapshot(); // 같은 로그인 쿠키가 그대로 통해야 한다
    assert.ok(snap.targets.some((t) => t.name === 'keep-sv') && snap.targets.some((t) => t.name === 'keep-app'));
    assert.equal(snap.servers['keep-sv'].samples.at(-1).cpu, 41);
    assert.equal((await c.get('/api/tx/' + x.id)).json.service, 'GET /keep');
    assert.deepEqual((await c.get('/api/settings')).json.rules.server.cpu, { on: true, value: 77, for: 3 });
  } finally { await c.stop(); }
});

test('저장 파일이 잠겨 있던 동안의 기록도 잠금이 풀리면 빠짐없이 저장한다', async () => {
  const c = await start();
  try {
    await c.ingest(sample('lock-sv'));
    await until(() => rows(c, 'SELECT count(*) n FROM server_samples WHERE name = ?', 'lock-sv')[0].n === 1, 4000);
    const lock = c.db(false);
    lock.exec('BEGIN IMMEDIATE');
    let sent = 1;
    try {
      for (let i = 0; i < 10; i++) { assert.equal(await c.ingest(sample('lock-sv', { cpu: i })), 204, '잠겨 있어도 수신은 계속한다'); sent++; await sleep(300); }
    } finally { lock.exec('ROLLBACK'); lock.close(); }
    const n = await until(() => { const v = rows(c, 'SELECT count(*) n FROM server_samples WHERE name = ?', 'lock-sv')[0].n; return v === sent ? v : 0; }, 6000);
    assert.equal(n, sent, '잠긴 동안 받은 것까지 모두 저장돼야 한다');
    assert.match(c.log(), /저장 실패/, '저장하지 못한 사실을 로그에 남긴다');
    // 그 뒤에도 평소처럼 저장된다
    await c.ingest(sample('lock-sv'));
    assert.ok(await until(() => rows(c, 'SELECT count(*) n FROM server_samples WHERE name = ?', 'lock-sv')[0].n === sent + 1, 4000));
  } finally { await c.stop(); }
});

test('같은 포트로 수집 서버를 한 번 더 켜면 안내를 내고 바로 끝난다', async () => {
  const c = await start();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-test-dup-'));
  try {
    const r = await run([path.join(ROOT, 'collector', 'server.js')], { env: { WATCHING_PORT: String(c.port), WATCHING_DATA: dir, WATCHING_PROJECT_FILE: path.join(dir, 'project.json') }, ms: 8000 });
    assert.equal(r.code, 1);
    assert.match(r.out, /포트를 다른 프로그램이 쓰고 있습니다/);
    assert.equal(await c.ingest(sample('still-ok')), 204, '먼저 켠 서버는 그대로 동작한다');
  } finally { await c.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('수집 서버가 꺼져 있던 사이: 살아 있다가 돌아오지 않은 대상만 알린다', async () => {
  const c = await start();
  try {
    await c.post('/api/settings', { rules: { silent: { on: true, value: 5 } } });
    await c.ingest(sample('rs-alive')); // 수집 서버가 꺼질 때까지 살아 있던 서버
    await c.ingest(sample('rs-dead')); // 그보다 훨씬 전부터 끊겨 있던 서버
    await c.stop({ keep: true });
    // "20분 전에 수집 서버가 꺼졌고, rs-dead 는 3시간 전부터 끊겨 있었다"로 고친다
    const now = Date.now(), down = now - 20 * 60000;
    const d = c.db(false);
    d.prepare('UPDATE targets SET last = ? WHERE name = ?').run(down - 3000, 'rs-alive');
    d.prepare('UPDATE targets SET last = ? WHERE name = ?').run(now - 3 * 3600000, 'rs-dead');
    d.prepare('INSERT OR REPLACE INTO settings (key, json) VALUES (?, ?)').run('aliveAt', String(down));
    d.prepare('DELETE FROM events').run();
    d.close();
    await c.boot();
    const names = (await c.snapshot()).targets.map((t) => t.name);
    assert.ok(names.includes('rs-alive') && names.includes('rs-dead'), '10분 넘게 끊긴 대상도 목록에 남는다');
    const ev = await c.waitEvent((e) => e.title === '에이전트 응답 없음' && e.target.name === 'rs-alive', 12000);
    assert.ok(ev, '꺼져 있는 사이에 죽은 서버는 알려야 한다');
    await sleep(1500);
    assert.ok(!(await c.events()).some((e) => e.target && e.target.name === 'rs-dead'), '원래 끊겨 있던 서버는 다시 알리지 않는다');
    await c.ingest(sample('rs-dead'));
    assert.ok(await c.waitEvent((e) => e.title === '에이전트 응답 없음 해소' && e.target.name === 'rs-dead', 4000), '돌아오면 해소로 남긴다');
  } finally { await c.stop(); }
});

test('잘못된 기록 한 건이 같은 초의 다른 기록까지 버리게 하지 않는다', async () => {
  // 저장 모듈을 직접 불러 확인한다 (이 테스트 파일은 따로 실행되므로 임시 폴더를 쓴다)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-test-st-'));
  const r = await run(['-e', `
    const s = require(${JSON.stringify(path.join(ROOT, 'collector', 'store', 'storage.js'))});
    const t = Date.now();
    s.sample({ agent: 'good-1', t, cpu: 1, memUsed: 1, memTotal: 2, netRx: 0, netTx: 0 });
    s.urlCheck('bad', { t, ms: {}, status: [], ok: true });   // 저장할 수 없는 값
    s.sample({ agent: 'good-2', t, cpu: 2, memUsed: 1, memTotal: 2, netRx: 0, netTx: 0 });
    s.flush();
    console.log('names=' + s.history('server', 'good-1', t - 1000, t + 1000).length + ',' + s.history('server', 'good-2', t - 1000, t + 1000).length);
  `], { env: { WATCHING_DATA: dir } });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.match(r.out, /names=1,1/, r.out);
  assert.match(r.out, /건너뜀/);
});
