// 긴 기간의 최고값 · 모르는 값 · 멈춘 대상: 넣은 양을 알고 화면에 나온 것과 견준다
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { start, sleep, tx, sample } = require('../helper');
let chromium; try { ({ chromium } = require('playwright')); } catch {}
const skip = !chromium && 'playwright 없음', H = 3600000;
let c, browser, ctx, shift;
const dbMsg = (agent, over = {}) => ({ type: 'db', agent, host: 'box', engine: 'mysql', version: 'MySQL 8', dbname: 'points', dbhost: '127.0.0.1', m: { conn: 10, maxConn: 100, tps: 0, qps: 7, hit: 99, size: 1e6 }, sessions: [], limits: [], ...over });
before(async () => {
  shift = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'watching-peak-')), 'shift.js');
  fs.writeFileSync(shift, 'const o=Number(process.env.SHIFT_MS||0),R=Date;globalThis.Date=class extends R{constructor(...a){a.length?super(...a):super(R.now()+o)}static now(){return R.now()+o}};');
  c = await start({ env: { NODE_OPTIONS: `--require ${shift}`, SHIFT_MS: String(-3 * H) } });
  for (const cpu of [10, 10, 90, 10, 10]) { await c.ingest(sample('sv', { cpu })); await sleep(1100); }
  for (const conn of [10, 80, 10]) { await c.ingest(dbMsg('pts', { m: { conn, maxConn: 100, tps: 0, qps: 7, hit: 99, size: 1e6 } })); await sleep(1100); }
  await c.ingest(dbMsg('blind', { limits: ['locks'] }));
  await c.ingest({ type: 'snmp', agent: 'sw', host: '10.0.0.2', ifs: [{ i: 1, name: 'eth0', up: true }] });
  // 한꺼번에 5개를 처리한 앱. 점유가 끝난 뒤에 한 묶음으로 온다
  const at = Date.now() - 3 * H;
  await c.ingest({ type: 'app', agent: 'shop', host: 'box', tx: Array.from({ length: 5 }, (_, i) => tx({ service: 'GET /a', start: at - 400 + i, end: at - i, elapsed: 400, steps: [{ t: 'sql', name: 'SELECT 1', target: 'points@127.0.0.1', off: 1, el: 2 }] })) });
  await c.ingest({ type: 'app', agent: 'shop', host: 'box', tx: [tx({ start: at - 50, end: at, steps: [] })] });
  await sleep(3500);
  await c.restart({ NODE_OPTIONS: '', SHIFT_MS: '0' });
  c.admin = await c.login(c.admin.name, c.admin.password);
  if (!chromium) return;
  browser = await chromium.launch(); ctx = await browser.newContext(); const [k, v] = c.admin.cookie.split(/=(.*)/); await ctx.addCookies([{ name: k, value: v, url: c.base }]);
}, { timeout: 90000 });
after(async () => { if (browser) await browser.close(); await c.stop(); fs.rmSync(path.dirname(shift), { recursive: true, force: true }); });
async function open(hash, ready, days) {
  const p = await ctx.newPage(); await p.setViewportSize({ width: 1500, height: 950 }); await p.goto(`${c.base}/#/${hash}`); await p.waitForFunction(() => document.querySelector('.page.on')); await sleep(800);
  if (days) await p.evaluate((r) => document.querySelector(`[data-range="${r}"]`).click(), days * 24 * H);
  const read = async () => (await p.evaluate(() => document.querySelector('.page.on').innerText)).replace(/\s+/g, ' ');
  try { await p.waitForFunction((r) => new RegExp(r).test(document.querySelector('.page.on').innerText.replace(/\s+/g, ' ')), ready, { timeout: 12000 }); } catch { assert.fail(`${hash} 에 ${ready} 가 없다: ${(await read()).slice(0, 700)}`); } finally { var t = await read(); await p.close(); }
  return t;
}
test('7일 화면의 서버 CPU 최고는 넣은 값 그대로 90% 이고, 평균으로 뭉개지지 않는다', { skip }, async () => {
  await open('server/sv/dash', 'CPU 사용률 \\(평균\\)[^]*?26%[^]*?가장 높았을 때 90%', 7);
});
test('7일 화면의 DB 접속 수 최고는 80개다', { skip }, async () => { const d = await open('db/pts/dash', '접속 수 \\(평균\\)[^]*?33개 가장 높았을 때 80개', 7); assert.match(d, /초당 쿼리 \(평균\) 7\.0건/); });
test('끊긴 DB: 모르는 것을 "부른 앱이 없습니다"라고 하지 않고, 에이전트가 끊기기 전에 본 DB 는 부른 앱을 보여 준다', { skip }, async () => {
  const d = await open('db/pts/dash', '멈춤'); assert.doesNotMatch(d, /첫 데이터를 기다리는|부른 애플리케이션이 없습니다/); assert.match(d, /짝지을 수 없습니다/);
  const at = Date.now(); await c.ingest({ type: 'app', agent: 'shop', host: 'box', tx: [tx({ service: 'GET /a', start: at - 50, end: at, steps: [{ t: 'sql', name: 'SELECT 1', target: 'live@127.0.0.1', off: 1, el: 2 }] })] });
  await c.ingest(dbMsg('live', { dbname: 'live' })); await c.ingest(dbMsg('live', { dbname: 'live', down: 'refused' })); await open('db/live/dash', '이 DB 를 부르는 애플리케이션[^]*?live@127.0.0.1');
});
test('같은 값은 어느 화면에서나 같다: 7일의 CPU 는 지표 탐색 · 내 대시보드도 평균 26 · 최저 10 · 최고 90 이다', { skip }, async () => {
  const p = await ctx.newPage(); await p.goto(`${c.base}/#/explore`); await p.waitForFunction(() => document.querySelector('.page.on #exTarget')); await sleep(600);
  await p.evaluate((r) => document.querySelector(`[data-range="${r}"]`).click(), 7 * 24 * H);
  await p.selectOption('#exTarget', 'server:sv'); await p.selectOption('#exMetric', 'cpu'); await p.click('[data-ex=add]');
  await p.waitForFunction(() => /26\.0%\s+10\.0%\s+90\.0%/.test(document.querySelector('#exRows').innerText), null, { timeout: 8000 }).catch(async () => assert.fail(await p.locator('#exRows').innerText()));
  await c.post('/api/dashboards', { boards: [{ name: 'x', widgets: [{ kind: 'server', name: 'sv', metric: 'cpu', type: 'num' }, { kind: 'db', name: 'pts', metric: 'conn', type: 'num' }] }] });
  await p.goto(`${c.base}/#/boards`); await p.waitForFunction(() => document.querySelectorAll('.bdSub').length === 2 && [...document.querySelectorAll('.bdSub')].every((x) => x.textContent));
  await p.evaluate((r) => document.querySelector(`[data-range="${r}"]`).click(), 7 * 24 * H);
  await p.waitForFunction(() => /평균 26% · 최고 90%/.test(document.querySelector('.bdSub').textContent), null, { timeout: 8000 }).catch(async () => assert.fail((await p.locator('.bdSub').allInnerTexts()).join()));
  assert.match((await p.locator('.bdSub').allInnerTexts())[1], /평균 33\.3 개 · 최고 80 개/); await p.close();
});
test('세션 화면도 볼 권한이 없는 락 대기를 0 이라고 하지 않는다', { skip }, async () => {
  await c.ingest(dbMsg('blind', { limits: ['locks'] })); const d = await open('db/blind/sessions', '그중 락 대기'); assert.match(d, /그중 락 대기 \? — 볼 권한 없음/);
});
test('칸을 합칠 때 평균의 무게: 요청이 많은 칸의 응답시간이 더 무겁고, 처리량은 초의 수만큼이다', async () => {
  const d = c.db(false), t0 = Math.floor((Date.now() - 2 * H) / 300000) * 300000, q = d.prepare("INSERT INTO app_stats (name, t, tps, avg, err, active) VALUES ('w', ?, ?, ?, ?, 1)");
  q.run(t0 + 500, 90, 100, 0); q.run(t0 + 60500, 10, 1000, 10); d.close();
  const rows = (await c.get(`/api/history?kind=app&name=w&from=${t0 - 1000}&to=${t0 + 120000}`)).json, sum = (k) => rows.reduce((a, r) => a + r[k] * r.wt[k], 0) / rows.reduce((a, r) => a + r.wt[k], 0);
  assert.deepEqual([rows.length, sum('avg'), sum('errRate'), sum('tps')], [2, 190, 10, 50]);
});
test('되돌린 옛 버전도 저장 파일을 열 수 있게 app_stats 의 열을 늘리지 않는다', () => {
  assert.equal(c.db().prepare("SELECT count(*) AS n FROM pragma_table_info('app_stats')").get().n, 6);
});
test('DB 기준을 비우거나 0 으로 저장하면 기본값이 되고, 비율은 100% 를 넘지 않는다', async () => {
  const r = (await c.get('/api/settings')).json.rules, was = JSON.parse(JSON.stringify(r)); r.db.conn.value = ''; r.db.repl.value = 0; r.db.space.value = 150; r.overrides = { 'db:pts': { conn: { on: true, value: 0, for: 0 } } };
  await c.post('/api/settings', { rules: r }); const n = (await c.get('/api/settings')).json.rules; await c.post('/api/settings', { rules: was });
  assert.deepEqual([n.db.conn.value, n.db.repl.value, n.db.space.value, n.overrides['db:pts'].conn.value], [90, 60, 100, 90]);
});
test('접속이 안 되는 DB 의 접속 수 알림을 끄면 바로 지워진다', async () => {
  const set = async (on) => { const r = (await c.get('/api/settings')).json.rules; r.db.conn = { on, value: 50, for: 0 }; await c.post('/api/settings', { rules: r }); }, on = async () => (await c.get('/api/firing')).json.firing.some((f) => f.key === 'db:full:conn');
  await set(true); await c.ingest(dbMsg('full', { m: { conn: 90, maxConn: 100 } })); assert.ok(await on()); await c.ingest(dbMsg('full', { down: 'refused' })); assert.ok(await on());
  await set(false); await c.ingest(dbMsg('full', { down: 'refused' })); assert.ok(!(await on()));
  const ev = (await c.events()).filter((e) => e.target && e.target.name === 'full'); assert.ok(ev.every((e) => e.title.trim() !== '해소' && e.level !== 'ok'), JSON.stringify(ev)); // 나은 것이 아니므로 해소라고 하지 않는다
});
test('동시 처리 최고: 한 묶음으로 온 요청 5개가 겹친 수를 안다', async () => {
  const r = c.db().prepare("SELECT max(n) AS n FROM app_peaks WHERE name = 'shop'").get(); assert.ok(r.n >= 5, JSON.stringify(r));
});
test('락을 볼 권한이 없으면 0개가 아니라 볼 수 없다고 한다: DB 화면 · 보고서', { skip }, async () => {
  const now = Date.now(), r = (await c.get(`/api/report?kind=all&from=${now - 24 * H}&to=${now}`)).json, d = Object.fromEntries(r.dbs.map((x) => [x.name, x]));
  assert.equal(d.blind.waitMax, null); assert.equal(d.pts.waitMax, 0); assert.equal(d.pts.qps, 7); assert.ok(d.pts.query);
  await c.ingest(dbMsg('blind', { limits: ['locks'] })); await open('db/blind/dash', '락 대기 [^]{0,8}\\? 권한이 없어 볼 수 없음');
});
test('일부러 멈춰 둔 URL 은 보고서에서 끊긴 대상으로 세지 않는다', async () => {
  await c.post('/api/urls', { name: 'paused', url: 'http://127.0.0.1:1/', interval: 10 }); await sleep(2000);
  const worst = async () => { const d = c.db(false); d.exec("DELETE FROM url_checks WHERE name = 'paused'"); d.close(); return (await c.get(`/api/report?kind=all&from=${Date.now() - 60000}`)).json.verdict.worst.join(); }, count = async () => Number(/대상 (\d+)개/.exec(await worst())[1]); // 기간 안에 확인한 기록이 없게 한다
  const n = await count();
  assert.equal((await c.post('/api/urls', { name: 'paused', edit: true, off: true })).status, 200); assert.equal(await count(), n - 1, '멈추기 전에는 셌고, 멈춘 뒤에는 세지 않는다');
});
test('프로세스: 이름을 아직 모르는 것이 있으면 몇 개인지 알린다', async () => {
  await c.ingest(sample('sv'));
  await c.ingest({ type: 'procs', agent: 'sv', list: [], items: [[1, 1, 100, 1, 0, 0, 1, 'S', 0], [2, 1, 100, 1, 0, 0, 1, 'S', 0]], defs: [{ pid: 1, start: 1, ppid: 0, name: 'init' }] });
  const r = await c.get('/api/server/sv/procs'); assert.match(r.text, /"lack":1/);
});
test('네트워크: 응답이 없던 때를 0bps 로 평균에 넣지 않는다', async () => {
  const d = c.db(false), t = Date.now() - 60000; const q = d.prepare('INSERT INTO net_samples VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  q.run('sw', t, 1000, 2000, 1, 1, 0, 0); q.run('sw', t + 1000, 0, 0, 0, 1, 0, 1); d.close();
  const now = Date.now(), r = (await c.get(`/api/report?kind=net&from=${t - 1000}&to=${now}`)).text; assert.match(r, /1\.0 ?[Kk]bps|1,?000 ?bps/); assert.doesNotMatch(r, /500 ?bps/);
});
test('수집 서버가 잠깐 멈췄다 깨도 없던 "가장 바쁠 때" 가 생기지 않는다', { skip: process.platform === 'win32' && '윈도우에는 SIGSTOP 이 없다', timeout: 40000 }, async () => {
  let sent = 0, on = true, fail = 0; const all = [], one = () => { const at = Date.now(); all.push(c.ingest({ type: 'app', agent: 'stall', host: 'box', tx: Array.from({ length: 5 }, (_, i) => tx({ start: at - 20, end: at - i })) }).then((st) => { assert.equal(st, 204); sent += 5; }, () => { fail++; })); };
  const timer = setInterval(() => on && one(), 250); await sleep(3000); const pid = c.pid(); process.kill(pid, 'SIGSTOP'); await sleep(6000); process.kill(pid, 'SIGCONT'); await sleep(3000); on = false; clearInterval(timer); await Promise.all(all); await sleep(4000);
  const r = c.db().prepare("SELECT sum(tps) AS n, max(tps) AS top FROM app_stats WHERE name = 'stall'").get(), raw = c.db().prepare("SELECT count(*) AS n FROM tx WHERE name = 'stall'").get().n; assert.equal(r.n, raw); assert.ok(raw >= sent); assert.ok(r.top <= 30, `1초에 20건씩 보냈는데 최고 ${r.top}건`);
});
test('수집 서버가 벅차 자꾸 멈추는 동안에도 통계와 실시간 값이 나간다', { skip: process.platform === 'win32' && '윈도우에는 SIGSTOP 이 없다', timeout: 60000 }, async () => {
  const pid = c.pid(), t0 = Date.now(); let on = true; const timer = setInterval(() => { const at = Date.now(); if (on) c.ingest({ type: 'app', agent: 'busy', host: 'box', tx: [tx({ start: at - 20, end: at })] }).catch(() => {}); }, 200);
  for (let i = 0; i < 6; i++) { process.kill(pid, 'SIGSTOP'); await sleep(2000); process.kill(pid, 'SIGCONT'); await sleep(900); }
  const n = (await c.snapshot()).apps.busy.stats.filter((x) => x.tps > 0).length; on = false; clearInterval(timer); // 멈춤이 아직 이어지는 때에 본다
  assert.ok(n >= 3, `멈춤이 되풀이되는 17초 동안 나간 초 ${n}개`);
});
test('브라우저: 아무도 보지 않은 때도 0 으로 세어 1분당 평균을 내고, 로딩 최고는 진짜 최고다 · 접속되지 않은 DB 를 0 이라고 하지 않는다', async () => {
  const d = c.db(false), t0 = Math.floor(Date.now() / 60000) * 60000 - H, col = d.prepare("SELECT name FROM pragma_table_info('rum')").all().map((x) => x.name); assert.ok(col.includes('ms'));
  const q = d.prepare("INSERT INTO rum (app, t, type, ms) VALUES ('site', ?, 'page', ?)"); for (let i = 0; i < 10; i++) q.run(t0 + i * 100, i === 3 ? 900 : 100);
  for (let i = 0; i < 5; i++) d.prepare("INSERT INTO db_samples (name, t, waiting, active, down) VALUES ('dead', ?, NULL, NULL, 1)").run(t0 + i * 1000); d.close(); await c.ingest(dbMsg('dead', { down: 'refused' }));
  const rows = (await c.get(`/api/history?kind=web&name=site&from=${t0 - 1000}&to=${t0 + H - 1}`)).json, pv = rows.reduce((a, r) => a + r.pvAv * r.wt.pv, 0) / rows.reduce((a, r) => a + r.wt.pv, 0); assert.ok(Math.abs(pv - 10 / 60) < 0.01, `1분당 ${pv}`); assert.equal(Math.max(...rows.map((r) => r.loadMx || 0)), 900);
  const rep = (await c.get(`/api/report?kind=db&from=${t0 - 1000}&to=${Date.now()}`)).json, row = JSON.stringify(rep.sections).match(/\[\{"v":"dead".*?\]\]?/)[0]; assert.doesNotMatch(row, /트랜잭션 0|"0개"|볼 권한 없음/);
});
test('수집 서버를 꺼도 마지막 몇 초의 요청이 통계에서 빠지지 않고, 옛 버전이 만든 5분 요약도 최고값을 되찾는다', async () => {
  const at = Date.now(); await c.ingest({ type: 'app', agent: 'last', host: 'box', tx: Array.from({ length: 9 }, () => tx({ start: at - 20, end: at })) });
  await c.stop({ keep: true }); const fsd = new (require('node:sqlite').DatabaseSync)(path.join(c.dir, 'watching.db'));
  fsd.exec('UPDATE server_roll SET cpuHi = NULL, cpuLo = NULL, rxHi = NULL'); fsd.close();
  await c.boot(); c.admin = await c.login(c.admin.name, c.admin.password);
  assert.equal(c.db().prepare("SELECT sum(tps) AS n FROM app_stats WHERE name = 'last'").get().n, 9);
  for (let i = 0; ; i++) { const r = c.db().prepare("SELECT max(rxHi) AS rx, min(cpuLo) AS lo FROM server_roll WHERE name = 'sv'").get(); if (r.rx === 1000 && r.lo === 10) break; assert.ok(i < 60, JSON.stringify(r)); await sleep(300); }
});
