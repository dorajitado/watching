// 교차 검증: 양을 아는 요청 · 확인 · 디스크를 실제로 만들고, 브라우저로 연 화면의 값이 원본과 같은지, 같은 값이 화면마다 같은지 본다.
// 가짜 기록이 아니라 실제 애플리케이션 · 서버 에이전트 · 수집 서버 · 브라우저로 한다. 브라우저(playwright)가 없으면 화면을 보는 시험은 건너뛴다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { ROOT, start, sleep, until, freePort } = require('../helper');

let chromium; try { ({ chromium } = require('playwright')); } catch {}
const AUTO = path.join(ROOT, 'agent', 'node', 'auto.js'), MIN = 60000, SHOTS = process.env.CROSS_SHOTS; // CROSS_SHOTS=폴더 : 화면 사진을 남긴다
let c, browser, ctx, dir, seen = [], kids = [], site, siteUp = true, live = null, error = null;
const get = (port, p) => new Promise((ok) => http.get({ host: '127.0.0.1', port, path: p, agent: false }, (r) => r.resume().on('end', () => ok(r.statusCode))).on('error', () => ok(0)));
const run = (args, env) => { const k = spawn(process.execPath, args, { env: { ...process.env, NODE_NO_WARNINGS: '1', WATCHING_URL: c.base, WATCHING_KEY: c.key, ...env }, stdio: 'ignore' }); kids.push(k); return k; };
// 화면을 열어 글자를 읽는다
async function look(hash, sel, ready, name) {
  const p = await ctx.newPage();
  try {
    await p.goto(`${c.base}/#/${hash}`);
    await p.waitForFunction(([s, r]) => { const e = document.querySelector(s); return e && new RegExp(r).test(e.textContent); }, [sel, ready], { timeout: 20000 });
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, name + '.png') });
    return await p.evaluate((s) => ((e) => e.innerText || e.textContent)(document.querySelector(s)).replace(/\s+/g, ' '), sel);
  } finally { await p.close(); }
}
const num = (re, text) => { const m = re.exec(text); assert.ok(m, `화면에서 찾지 못함 ${re}: ${text.slice(0, 400)}`); return Number(m[1].replace(/,/g, '')); };

before(async () => {
  c = await start(); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-'));
  fs.writeFileSync(path.join(dir, 'app.js'), `const http=require('http');http.createServer((q,s)=>setTimeout(()=>{s.writeHead(q.url.startsWith('/bad')?500:200);s.end('x')},20)).listen(process.env.PORT,'127.0.0.1');`);
  const port = await freePort();
  run(['--require', AUTO, path.join(dir, 'app.js')], { PORT: port, WATCHING_APP: 'shop' });
  run([path.join(ROOT, 'agent', 'server-agent.js')], { WATCHING_AGENT: 'sv', WATCHING_DISKS: '/' });
  site = http.createServer((q, r) => (siteUp ? setTimeout(() => r.end('ok'), 400) : (r.writeHead(500), r.end()))); // 정상일 때 400ms, 고장나면 바로 500
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  await c.post('/api/urls', { name: 'site', url: `http://127.0.0.1:${site.address().port}/`, interval: 10 });
  assert.ok(await until(() => get(port, '/warm').then((s) => s === 200), 10000));
  if (chromium) {
    browser = await chromium.launch(); ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
    const [n, v] = c.admin.cookie.split(/=(.*)/); await ctx.addCookies([{ name: n, value: v, url: c.base }]);
  }
  // 1분 칸의 가운데에서 시작해 다음 칸의 가운데까지: 0.5초마다 정상 4건 · 실패 1건
  await sleep((MIN + 25000 - (Date.now() % MIN)) % MIN);
  for (let i = 0; i < 156; i++) {
    const t = Date.now();
    for (const p of ['/ok', '/ok', '/ok', '/ok', '/bad']) get(port, p).then((s) => seen.push({ t: Date.now(), p, s }));
    if (i === 90) siteUp = false;
    if (i === 134 && browser) Promise.all([look('app/shop/dash', '#aKpis', '최근 1분 \\d', 'dash-live'), look('app/shop/map', '#topo', '초당', 'map-live'), look('home', '.page.on', '초당 처리[^]*shop', 'home-live'), look('app/shop/dash', '#summary', '최근 1분', 'sum-live')]).then((x) => { live = x; }, (e) => { error = e; });
    await sleep(Math.max(0, 500 - (Date.now() - t)));
  }
}, { timeout: 180000 });
after(async () => { if (browser) await browser.close(); for (const k of kids) k.kill(); site.closeAllConnections(); site.close(); fs.rmSync(dir, { recursive: true, force: true }); await c.stop(); });

const sent = (from, to, p) => seen.filter((x) => x.t >= from && x.t <= to && (!p || x.p === p)).length;
// 보낸 쪽과 받은 쪽의 시계 차이(몇 ms)로 끝의 한 묶음(5건)까지는 다를 수 있다
const near = (got, want, msg) => assert.ok(Math.abs(got - want) <= 5, `${msg}: 화면 ${got} · 보낸 것 ${want}`);

test('기간을 고른 화면: 요청 수 · 초당 건수 · 실패 비율이 보낸 것과 같고 서로 같다', { skip: !chromium && 'playwright 없음', timeout: 120000 }, async () => {
  await sleep(6000);
  const mid = Math.floor(seen[seen.length - 1].t / MIN) * MIN, from = mid - 30000, to = mid + 30000, q = `?from=${from}&to=${to}`, want = sent(from, to), perSec = want / 60, t = `?t=${from}-${to}`;
  assert.ok(want > 250, '양이 충분하다: ' + want);
  const stats = (await c.get(`/api/app/shop/stats${q}`)).json, err = (await c.get(`/api/app/shop/errors${q}`)).json;
  near(stats.total, want, '통계'); near(stats.callers.reduce((a, x) => a + x.count, 0), sent(stats.span.m.from, stats.span.m.to), '부른 쪽');
  const bad = err.services.find((s) => /bad/.test(s.service));
  near(bad.n, sent(from, to, '/bad'), '실패 수'); assert.equal(bad.all, bad.n, '항상 실패하는 기능의 분모');
  const map = await look('app/shop/map' + t, '.page.on', '초당', 'map-past'), e = await look('app/shop/err' + t, '.page.on', '실패 비율[^]*bad', 'err-past'), d = await look('app/shop/dash' + t, '#aKpis', '처리한 요청 *[\\d,]', 'dash-past');
  console.log('# 관계도:', map, '\n# 에러:', e.slice(0, 500), '\n# 대시보드:', d, '\n# 보낸 것', want, perSec);
  near(num(/처리한 요청 ?([\d,]+)/, d), want, '대시보드');
  const wide = sent(mid - MIN, mid + MIN), rate = wide / ((Math.min(Date.now(), mid + MIN) - (mid - MIN)) / 1000);
  assert.match(map, /1분 단위로 모은 값이라 [\d:]+ ~ [\d:]+ 의 것입니다/);
  assert.ok(Math.abs(num(/초당 ([\d.]+)건/, map) - rate) <= 0.2, `관계도 ${map} · 보낸 것 초당 ${rate}`);
  const tab = await look('app/shop/stats' + t, '.page.on', '어느 기능이', 'stats-past'); assert.match(tab, /요청 600건/);
  assert.match(e, /bad[^%]*100(\.0)?%/);
});

test('기간을 고르지 않은 화면: 대시보드 · 관계도 · 첫 화면의 최근 값이 보낸 것과 같고, 기간이 적혀 있다', { skip: !chromium && 'playwright 없음' }, async () => {
  await until(() => live || error, 20000); if (error) throw error;
  const [d, m, h, s] = live; console.log('# 지금:', d, '\n#', m, '\n#', h.slice(0, 900), '\n#', s);
  const about = (got, want, by, msg) => assert.ok(Math.abs(got - want) <= by, `${msg}: 화면 ${got} · 보낸 것 ${want}`);
  about(num(/최근 1분 (\d+)건 중/, d), 600, 20, '최근 1분 건수'); about(num(/에러율[^\d]*([\d.]+) ?%/, d), 20, 0.5, '에러율');
  about(num(/초당 처리량 \(TPS\) ?([\d.]+)/, d), 10, 2.1, 'TPS'); about(num(/초당 ([\d.]+)건/, m), 10, 0.5, '관계도'); about(num(/모두 (\d+)번/, m), 600, 30, '관계도 건수');
  about(num(/초당 처리 \(5초\) ?([\d.]+)/, h), 10, 2.1, '첫 화면'); assert.match(h, /평균 응답 \(5초\)/); assert.match(h, /에러율 \(1분\)/);
  assert.match(s, /최근 1분 동안 [\d,]+건을 처리했고\(1초에 (9|10)\./); assert.match(m.length ? d : '', /최근 5초/);
});

test('디스크: 대시보드 · 목록 · 서버 화면 · 기록 · 보고서가 df 와 같다', { timeout: 60000 }, async () => {
  const [, , used, avail] = execFileSync('df', ['-B1', '/'], { encoding: 'utf8' }).split('\n')[1].split(/\s+/).map(Number), want = (used / (used + avail)) * 100;
  const sv = (await c.snapshot()).servers.sv.samples.at(-1).disks[0];
  assert.ok(Math.abs((sv.used / (sv.used + sv.avail)) * 100 - want) < 1);
  const h = (await c.get(`/api/history?kind=server&name=sv&from=${Date.now() - 600000}&to=${Date.now()}`)).json, rows = h.rows || h;
  assert.ok(Math.abs(rows.at(-1).disk - want) < 1, `기록 ${rows.at(-1).disk} · df ${want}`);
  if (!chromium) return;
  for (const [hash, sel] of [['server/sv/dash', '.page.on'], ['server/sv/disk', '.page.on']]) {
    const t = await look(hash, sel, '디스크[^]*%', hash.replace(/\//g, '-')); console.log('#', hash, t.slice(0, 400));
    const shown = /남음 [^(]*\((\d+)%\)/.exec(t) || /디스크 사용률[^%]*?(\d+) ?%/.exec(t);
    assert.ok(shown && Math.abs(shown[1] - want) <= 1, `${hash}: ${shown && shown[1]} · df ${want.toFixed(1)}`);
  }
});

test('URL: 실패한 확인은 응답시간에 섞이지 않는다 (지금 화면 · 기간 · 보고서가 같다)', { timeout: 90000 }, async () => {
  const q = `name=site&from=${Date.now() - 600000}&to=${Date.now()}`;
  await until(async () => (await c.get('/api/url-checks?' + q)).json.list.filter((x) => !x.ok).length >= 2, 40000, 1000);
  const list = (await c.get(`/api/url-checks?${q.replace(/to=\d+/, 'to=' + Date.now())}`)).json.list, ok = list.filter((x) => x.ok), want = ok.reduce((a, x) => a + x.ms, 0) / ok.length;
  assert.ok(ok.length >= 3 && want >= 400);
  const h = (await c.get(`/api/history?kind=url&${q.replace(/to=\d+/, 'to=' + Date.now())}`)).json, rows = (h.rows || h).filter((r) => r.ms != null);
  for (const r of rows) assert.ok(r.ms >= 395, `기록의 평균 ${r.ms}`);
  const r = (await c.get(`/api/report?from=${Date.now() - 600000}&to=${Date.now()}`)).json; console.log('# 보고서', JSON.stringify(r.urls));
  assert.ok(Math.abs(r.urls[0].ms - want) < 20 && r.urls[0].mx >= 395, '보고서의 평균 응답');
  const db = c.db(), rep = db.prepare('SELECT count(*) AS n FROM url_checks WHERE name = ? AND ok = 0').get('site').n; db.close();
  assert.ok(rep >= 2);
  if (!chromium) return;
  const now = await look('url/site/dash', '#uKpis', '응답시간', 'url-live'), past = await look(`url/site/dash?t=${Date.now() - 600000}-${Date.now()}`, '#uKpis', '평균', 'url-past');
  console.log('#', now, '\n#', past);
  const all = (await c.get(`/api/url-checks?${q.replace(/to=\d+/, 'to=' + Date.now())}`)).json.list, up = (all.filter((x) => x.ok).length / all.length) * 100;
  assert.ok(Math.abs(num(/가용률[^\d]*(\d+)/, past) - up) <= 5, `가용률 ${past} · 원본 ${up}`);
  assert.match(now, /응답시간 –/); assert.ok(num(/응답시간 \(평균\)[^\d]*(\d+)/, past) >= 395, past);
});

test('상황판: 문제가 있는 칸의 글자가 겹치거나 잘리지 않는다', { skip: !chromium && 'playwright 없음', timeout: 60000 }, async () => {
  const { sample } = require('../helper');
  const names = Array.from({ length: 30 }, (_, i) => 'server-with-long-name-' + i);
  for (const size of [[1500, 1000], [1280, 720], [1920, 1080]]) {
    for (const n of names) await c.ingest(sample(n, { cpu: 99, memUsed: 7.9e9, disks: [{ name: '/', total: 100e9, used: 97e9, avail: 1e9 }] }));
    const p = await ctx.newPage(); await p.setViewportSize({ width: size[0], height: size[1] });
    await p.goto(c.base + '/#/wall'); await p.waitForSelector('.wt.critical .why'); await sleep(1200);
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `wall-${size[0]}.png`) });
    const r = await p.evaluate(() => [...document.querySelectorAll('.wt')].map((t) => { const k = [...t.children].filter((x) => x.offsetHeight), b = t.getBoundingClientRect(); return { out: k.some((x) => x.getBoundingClientRect().bottom > b.bottom), hit: k.some((x, i) => i && x.getBoundingClientRect().top < k[i - 1].getBoundingClientRect().bottom - 1), squeezed: k.some((x) => !x.matches('.why') && x.scrollHeight > x.clientHeight + 2) }; }));
    await p.close();
    assert.ok(r.length >= 20); assert.deepEqual(r.filter((x) => x.out || x.hit || x.squeezed), [], `${size}`);
  }
});
