// 화면 점검에서 나온 것들을 브라우저로 본다: 정해진 양을 보내고, 화면의 값 · 이동 · 안내가 그것과 맞는지 확인한다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { start, sleep, until, tx, sample } = require('../helper');

let chromium; try { ({ chromium } = require('playwright')); } catch {}
const skip = !chromium && 'playwright 없음';
let c, browser, ctx, mw, n = 0, timer, lock = 1;
const sql = (target, name) => ({ t: 'sql', name, target, off: 1, el: 5 });
const db = (agent, over = {}) => c.ingest({ type: 'db', agent, host: 'box', engine: 'mysql', version: 'MySQL 8', dbname: 'points', dbhost: '127.0.0.1', m: { conn: 5, maxConn: 100, tps: 1, qps: 1, hit: 99, size: 1e6 }, sessions: [], limits: [], slow: [], ...over });
const ses = () => [{ id: 1, state: 'active', runMs: 90000, sql: 'stats', blockedBy: [], own: true, user: 'SYS' }, { id: 2, state: 'active', runMs: 2000, sql: 'UPDATE a', blockedBy: [], user: 'app' }, ...Array.from({ length: lock }, (_, i) => ({ id: 3 + i, state: 'lock', runMs: 1000, sql: 'UPDATE b', blockedBy: [2], user: 'app' }))];
async function open(hash, ready, fn, w = 1500) {
  const p = await ctx.newPage(); await p.setViewportSize({ width: w, height: 950 }); const bad = []; p.on('pageerror', (e) => bad.push(e.message));
  try {
    await p.goto(`${c.base}/#/${hash}`);
    await p.waitForFunction((r) => { const e = document.querySelector('.page.on'); return e && new RegExp(r).test(document.body.innerText); }, ready, { timeout: 15000 });
    const text = (s) => p.evaluate((q) => document.querySelector(q).innerText.replace(/\s+/g, ' '), s);
    const r = await fn(p, text); assert.deepEqual(bad, []); return r;
  } finally { await p.close(); }
}
before(async () => {
  if (!chromium) return;
  c = await start();
  mw = http.createServer((q, r) => { n += 20; r.end(`Active connections: 7 \nserver accepts handled requests\n ${n} ${n} ${n} \nReading: 0 Writing: 1 Waiting: 6 \n`); }); await new Promise((r) => mw.listen(0, '127.0.0.1', r));
  await c.post('/api/mw', { name: 'ng', tpl: 'nginx', url: `http://127.0.0.1:${mw.address().port}/stub_status` });
  await c.ingest(sample('web-1', { disks: [{ name: '/', total: 100e9, used: 40e9, avail: 60e9 }, { name: '/data', total: 100e9, used: 80e9, avail: 20e9 }] }));
  await c.ingest({ type: 'snmp', agent: 'sw', host: '1.1.1.1', ifs: [{ i: 1, name: 'p1', up: true, inBps: 1000, outBps: 2000, errs: 0 }] });
  const beat = async () => {
    await db('points-db', { sessions: ses() }); await db('other-pts', { host: 'else' }); await db('all-ms', { engine: 'mssql', dbname: '', limits: ['nodb'], m: { conn: 1, maxConn: 100, size: 0 } });
    await db('maria', { dbname: 'x', stats: { tables: [], unused: [], stmts: [], stmtState: 'off', notes: [] } });
    await db('all-my', { dbname: '', dbhost: 'db9', sessions: [{ id: 9, state: 'idle', db: 'stock', sql: '', blockedBy: [] }] });
  };
  await beat(); timer = setInterval(beat, 2000);
  // 정확히 30건(3건 실패). SQL 은 points@127.0.0.1 로 30번, stock@db9 로 30번, nowhere@h 로 30번
  await c.ingest({ type: 'app', agent: 'shop', host: 'box', tx: Array.from({ length: 30 }, (_, i) => tx({ service: 'GET /a', elapsed: 100, error: i < 3 ? 'boom' : null, steps: [sql('points@127.0.0.1', 'SELECT 1'), sql('stock@db9', 'SELECT 2'), sql('nowhere@h', 'SELECT 3')] })) });
  browser = await chromium.launch(); ctx = await browser.newContext(); const [k, v] = c.admin.cookie.split(/=(.*)/); await ctx.addCookies([{ name: k, value: v, url: c.base }]);
  await sleep(6000);
}, { timeout: 60000 });
after(async () => { if (!chromium) return; clearInterval(timer); await browser.close(); mw.close(); mw.closeAllConnections(); await c.stop(); });

test('앱의 문장은 관계도와 같은 최근 1분이고, 관계도의 DB 상자로 그 DB 에 간다', { skip }, async () => {
  await open('app/shop/map', '최근 1분 동안', async (p, text) => {
    await p.waitForSelector('#topo [data-mapkind=db]');
    const all = await p.evaluate(() => document.body.innerText.replace(/\s+/g, ' ')); console.log('#', /최근 1분 동안[^.]*\.[^.]*\.[^.]*\./.exec(all)[0]);
    assert.match(all, /최근 1분 동안 30건을 처리했고\(1초에 0\.5건\), 평균 100ms 만에 응답했습니다\. 그중 3건이 실패/); assert.doesNotMatch(all, /최근 5초 동안 1초에/);
    assert.match(await text('.page.on'), /더 긴 기간은/);
    const jumps = await p.evaluate(() => [...document.querySelectorAll('#topo [data-mapkind=db]')].map((e) => [e.querySelector('text').textContent, e.dataset.mapapp])); console.log('#', JSON.stringify(jumps));
    assert.deepEqual(jumps.sort(), [['points@127.0.0.1 →', 'points-db'], ['stock@db9 →', 'all-my']]); // 다른 서버의 같은 이름(other-pts) · 이름을 모르는 SQL Server(all-ms)로 잘못 가지 않는다
    await p.focus('#topo [data-mapapp=points-db]'); await p.keyboard.press('Enter'); await p.waitForFunction(() => location.hash.startsWith('#/db/points-db'));
    await p.waitForSelector('[data-dbapp-map=shop]'); assert.match(await text('.page.on .dbCallers'), /shop.*points@127\.0\.0\.1.*30건/);
    await p.click('[data-dbapp-map=shop]'); await p.waitForFunction(() => /#\/app\/shop\/map/.test(location.hash));
  });
});

test('DB: 위 문장 · 숫자 칸 · 목록의 실행 중 수가 같고, 새 값이 오면 함께 바뀐다', { skip }, async () => {
  await open('db/points-db/dash', '지금 실행 중인 쿼리는 3개', async (p, text) => {
    await p.waitForFunction(() => /락 대기/.test((document.querySelector('.page.on .dbKpis') || {}).innerText || ''));
    const read = async () => { const t = await p.evaluate(() => document.body.innerText.replace(/\s+/g, ' ')); return [/실행 중인 쿼리는 (\d+)개(?:이고, 그중 (\d+)개는 락)?/.exec(t).slice(1).map(Number), [Number(/실행 중인 쿼리[^\d]*(\d+) ?개/.exec(await text('.page.on .dbKpis'))[1]), Number(/락 대기 [^\d]*(\d+) ?개 다른/.exec(await text('.page.on .dbKpis'))[1])]]; };
    assert.deepEqual(await read(), [[3, 1], [3, 1]]); assert.match(await text('.page.on .dbKpis'), /가장 오래된 것 2\.0/); // DB 자신의 90초짜리 작업은 빼고
    lock = 2; await p.waitForFunction(() => /실행 중인 쿼리는 4개/.test(document.body.innerText)); await sleep(700); assert.deepEqual(await read(), [[4, 2], [4, 2]], '새 값이 온 뒤 바로 같아진다');
  });
  await open('db/points-db/sessions', '지금 붙어 있는 세션', async (p, text) => { const t = await text('.page.on'); assert.match(t, /4개 — 실행 중 4\(그중 락 대기 2\)/); assert.match(t, /DB 자체 작업/); await p.click('[data-sesst=active]'); assert.equal(await p.locator('.page.on [data-ses]').count(), 4); });
  await open('db/maria/slow', 'performance_schema', async (p, text) => assert.match(await text('.page.on'), /performance_schema\)가 꺼져 있습니다/));
  await open('db/all-ms/dash', '사용자가 만든 DB 가 아직 없음', async () => {});
});

test('서버 · 첫 화면 · 사용량 · 미들웨어 · 보고서', { skip }, async () => {
  await open('server/web-1/dash', '가장 많이 찬', async (p, text) => assert.match(await text('#sKpis'), /80 ?%.*가장 많이 찬 \/data · 18\.6 GB 남음/));
  await open('home', '지켜보는 대상', async (p, text) => assert.match(await text('#hInfo'), /미들웨어 1 · 네트워크 장비 1 ·/));
  await open('mw/ng/dash', '지금 연결', async (p, text) => { assert.match(await text('.page.on'), /에러 응답\(404 · 502 등\)은 확인하지 못하고/); });
  await open('report', '살펴본 대상', async (p, text) => { const t = await text('#reportBox'), m = /살펴본 대상 (\d+) ?개 (서버[^가-힣]*.*?) 처리한/.exec(t); console.log('#', m[2]); assert.equal(m[2].replace(/ · 기록 없음 \d+/, '').match(/\d+/g).reduce((a, x) => a + +x, 0), +m[1]); assert.match(t, /미들웨어 1 · 네트워크 장비 1/); });
});

test('알림 설정: DB 기준을 화면에서 바꿔 저장한다', { skip }, async () => {
  await open('alerts', 'DB 에 접속할 수 없음', async (p) => {
    const v = p.locator('[data-value="db.conn"]'); assert.equal(await v.inputValue(), '90'); await v.fill('77'); await p.locator('[data-rule="db.repl"]').uncheck();
    await p.click('#ruleSave'); await sleep(800);
  });
  const r = (await c.get('/api/settings')).json.rules.db; assert.deepEqual([r.conn.value, r.repl.on, r.down.on], [77, false, true]);
});

test('지표 탐색 · 내 대시보드: 미들웨어 지표를 골라 그리고, 값이 미들웨어 화면과 같다', { skip }, async () => {
  await open('explore', '무엇을 볼까요', async (p, text) => {
    await p.selectOption('#exTarget', 'mw:ng'); const names = await p.locator('#exMetric option').allInnerTexts(); console.log('#', names.join(' | ')); assert.ok(names.some((x) => /지금 연결/.test(x)));
    await p.selectOption('#exMetric', 'active'); await p.click('[data-ex=add]'); await p.waitForFunction(() => /지금 연결[^]*7\.00 개/.test(document.querySelector('#exRows').innerText));
  });
  await c.post('/api/dashboards', { boards: [{ name: 'x', widgets: [{ kind: 'mw', name: 'ng', metric: 'active', type: 'num' }, { kind: 'mw', name: 'ng', metric: 'req' }, { kind: 'mw', name: 'gone', metric: 'req' }] }] });
  await open('boards', '지금 연결', async (p, text) => { await p.waitForFunction(() => /7 개/.test(document.querySelector('.bdBig').innerText)); assert.match(await text('.page.on'), /지금은 없는 대상/); });
});
