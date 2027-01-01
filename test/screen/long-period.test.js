// 하루가 넘는 기간: 수집 서버의 시계를 지난날로 돌려 양을 아는 요청을 보내고, 7일 · 30일 화면이 그 양과 맞는지 · 지워진 앞부분을 숨기지 않는지 본다
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { start, sleep, tx, sample } = require('../helper');

let chromium; try { ({ chromium } = require('playwright')); } catch {}
const skip = !chromium && 'playwright 없음', DAY = 86400000;
let c, browser, ctx, shift;
const past = (d) => ({ NODE_OPTIONS: `--require ${shift}`, SHIFT_MS: String(-d * DAY) });
// n 건 가운데 bad 건 실패. 9일 전 20(2) · 3일 전 30(3) → 7일이면 30건, 30일이면 50건이지만 기능별 기록은 7일 것만 남는다
async function load(d, n, bad, conn) {
  const at = Date.now() - d * DAY;
  await c.ingest({ type: 'app', agent: 'shop', host: 'box', tx: Array.from({ length: n }, (_, i) => tx({ service: 'GET /a', start: at - 100, end: at, elapsed: 100, error: i < bad ? 'boom' : null })) });
  await c.ingest(sample('sv', { cpu: 20 }));
  await c.ingest({ type: 'db', agent: 'pts', host: 'box', engine: 'mysql', version: 'MySQL 8', dbname: 'points', dbhost: '127.0.0.1', m: { conn, maxConn: 100, tps: 1, qps: 1, hit: 99, size: 1e6 }, sessions: [], limits: [] });
  await sleep(2500);
}
before(async () => {
  if (!chromium) return;
  shift = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'watching-shift-')), 'shift.js');
  fs.writeFileSync(shift, 'const o=Number(process.env.SHIFT_MS||0),R=Date;globalThis.Date=class extends R{constructor(...a){a.length?super(...a):super(R.now()+o)}static now(){return R.now()+o}};');
  c = await start({ env: past(9) }); await load(9, 20, 2, 10);
  await c.restart(past(3)); await load(3, 30, 3, 50);
  await c.restart({ NODE_OPTIONS: '', SHIFT_MS: '0' });
  c.admin = await c.login(c.admin.name, c.admin.password);
  browser = await chromium.launch(); ctx = await browser.newContext(); const [k, v] = c.admin.cookie.split(/=(.*)/); await ctx.addCookies([{ name: k, value: v, url: c.base }]);
}, { timeout: 90000 });
after(async () => { if (!chromium) return; await browser.close(); await c.stop(); fs.rmSync(path.dirname(shift), { recursive: true, force: true }); });

async function open(hash, days, ready) {
  const p = await ctx.newPage(); await p.setViewportSize({ width: 1500, height: 950 }); await p.goto(`${c.base}/#/${hash}`);
  await p.waitForFunction(() => document.querySelector('.page.on')); await sleep(800);
  await p.evaluate((r) => document.querySelector(`[data-range="${r}"]`).click(), days * DAY);
  await p.waitForFunction((r) => new RegExp(r).test(document.querySelector('.page.on').innerText), ready, { timeout: 15000 });
  const t = (await p.evaluate(() => document.querySelector('.page.on').innerText)).replace(/\s+/g, ' '); await p.close(); return t;
}

test('통계 · 관계도: 건수가 보낸 것과 같고, 기간의 끝에 날짜가 있고, 지워진 앞부분을 알린다', { skip }, async () => {
  const w = await open('app/shop/stats', 7, '요청 \\d+건'); console.log('#', /\d+\/\d+ [^요]*요청 [^건]*건/.exec(w)[0]);
  assert.match(w, /\d+\/\d+ \d\d:\d\d ~ \d+\/\d+ \d\d:\d\d · 요청 30건/); assert.doesNotMatch(w, /부터만 남아/);
  const m = await open('app/shop/stats', 30, '요청 \\d+건'); assert.match(m, /요청 30건/); assert.match(m, /이 기록은 \d+\/\d+ \d\d:\d\d 부터만 남아 있어/);
  assert.match(await open('app/shop/map', 30, '상자 안은'), /부터만 남아 있어/);
});
test('앱 대시보드: 30일은 50건 중 5건 실패이고, 가장 느렸던 요청의 기간이 맞다', { skip }, async () => {
  const d = await open('app/shop/dash', 30, '처리한 요청'); assert.match(d, /50건 중 5건 실패/); assert.match(d, /가장 느렸던 요청 최근 30일/); assert.match(d, /기록이 있는 동안 초당 평균/);
});
test('에러 화면: 요청 기록이 지워진 때의 실패를 "없습니다"로 끝내지 않는다', { skip }, async () => {
  for (const [days, want] of [[7, 3], [30, 5]]) { const e = await open('app/shop/err', days, '실패한 요청이'); assert.match(e, new RegExp(`그 앞에 실패한 요청이 ${want}건 있었습니다`)); assert.doesNotMatch(e, /^✓/); }
});
test('DB: 에이전트가 끊긴 뒤 수집 서버가 다시 켜져도 남은 기록을 보여 주고, 어디부터의 값인지 적는다', { skip }, async () => {
  const d = await open('db/pts/dash', 30, '접속 수 \\(평균\\)'); assert.doesNotMatch(d, /첫 데이터/); assert.match(d, /접속 수 \(평균\)[^\d]*[35]0개/); assert.match(d, /보는 기간 최근 30일 이 기록은 .* 부터만/);
});
test('보고서: 거의 안 온 서버를 0% · 100% 라고 하지 않고, 값이 없는 추이에 1건이라고 쓰지 않는다', { skip }, async () => {
  const p = await ctx.newPage(); await p.goto(`${c.base}/#/report`); await p.waitForSelector('.page.on .rtitle'); const read = async () => (await p.evaluate(() => document.querySelector('.page.on').innerText)).replace(/\s+/g, ' ');
  const now = Date.now(), r = (await c.get(`/api/report?kind=all&from=${now - 7 * DAY}&to=${now}`)).json; assert.ok(r.verdict.worst.some((x) => /기간의 99% 이상 동안/.test(x)), r.verdict.worst.join());
  const day = await read(); assert.doesNotMatch(day, /요청 수 [^가]* 가장 많을 때 1건/); assert.match(day, /전체 에러율 –/); // 오늘은 요청이 없었다
  assert.deepEqual(await p.evaluate('[99.97,100,99.999,98.44].map(upPct)'), ['99.97', '100', '99.99', '98.4']); // 한 번이라도 실패했으면 100% 가 아니다
  await p.close();
});
