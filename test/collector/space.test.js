// 저장 용량 지키기와 에이전트 자동 업데이트의 서명
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { start, run, until, sleep, tx, sample, ROOT } = require('../helper');

async function fill(c, n, ago) {
  const pad = 'x'.repeat(3000);
  for (let i = 0; i < n; i += 500) await c.ingest({ type: 'app', agent: 'big', now: Date.now(), tx: Array.from({ length: Math.min(500, n - i) }, (_, k) => { const end = Date.now() - ago + (i + k) * 10; return tx({ start: end - 900, end, elapsed: 900, steps: [{ t: 'sql', name: 'SELECT ' + pad, target: 'db', off: 5, el: 12 }] }); }) }, { 'x-watching-key': c.key });
}
const count = (c, where = '1') => { const d = c.db(); const n = d.prepare(`SELECT count(*) AS n FROM tx WHERE ${where}`).get().n; d.close(); return n; };

test('전체 용량: 넘으면 오래된 요청부터 지우고, 최근 것과 지표는 남긴다', async (t) => {
  const c = await start();
  t.after(() => c.stop());
  await fill(c, 30000, 3 * 3600000);
  await fill(c, 1000, 60000);
  await c.ingest(sample('sv'));
  assert.ok(await until(() => count(c) >= 31000, 15000));
  const before = (await c.get('/api/storage')).json.space.used;
  assert.ok(before > 0.05e9, String(before));
  const v = await c.user('viewer');
  assert.equal((await c.post('/api/keep', { keep: { maxGB: 0.1 } }, v)).status, 403);
  // 화면에서 정할 수 있는 가장 작은 값이 0.1GB 라, 지금 쓰는 양이 그보다 크게 채워 둔다
  assert.ok(before > 0.1e9, `채운 양이 모자랍니다: ${before}`);
  assert.equal((await c.post('/api/keep', { keep: { maxGB: 0.1 } })).json.keep.maxGB, 0.1);
  const s = await until(async () => { const x = (await c.get('/api/storage')).json.space; return x.used <= 0.1e9 ? x : null; }, 15000);
  assert.ok(s, '정한 용량 아래로 내려가야 한다');
  assert.equal(s.stuck, false);
  assert.ok(count(c, `t_end > ${Date.now() - 600000}`) >= 1000, '최근 요청은 남는다');
  assert.ok(count(c) > 10000, '필요한 만큼만 지운다');
  assert.equal((await c.post('/api/keep', { keep: { maxGB: 0 } })).json.keep.maxGB, 0, '다시 제한 없음으로');
});

test('디스크가 거의 차면 알리고, 더 커지지 않게 막는다', async (t) => {
  const c = await start({ env: { WATCHING_DISK_LOW_MB: '100000000' } });
  t.after(() => c.stop());
  assert.ok(await c.waitEvent((e) => /디스크가 거의 찼습니다/.test(e.title) && e.level === 'critical'));
  assert.ok((await c.get('/api/storage')).json.space.hold > 0);
});

// 에이전트 파일의 사본을 조금 바꿔 "예전 버전"으로 두고, 수집 서버의 것으로 바뀌는지 본다
async function updating(c, conf, url = c.base.replace('127.0.0.1', '127.0.0.2')) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-up-')), file = path.join(dir, 'server-agent.js');
  const src = fs.readFileSync(path.join(ROOT, 'agent', 'server-agent.js'), 'utf8');
  fs.writeFileSync(file, src + '\n// old\n');
  fs.writeFileSync(path.join(dir, 'watching.conf'), JSON.stringify({ collector: url, key: c.key, name: 'up', autoUpdate: true, ...conf }));
  const out = await run([file], { env: { WATCHING_UPDATE_SEC: '10', INVOCATION_ID: 'test', NO_PROXY: '127.0.0.2', no_proxy: '127.0.0.2' }, ms: 14000 });
  const r = { log: JSON.stringify(out), updated: fs.readFileSync(file, 'utf8') === src.replace(/\r\n/g, '\n'), conf: JSON.parse(fs.readFileSync(path.join(dir, 'watching.conf'), 'utf8')) };
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}
test('자동 업데이트: 설치할 때 받은 열쇠로 서명을 확인한다', { skip: process.platform !== 'linux' }, async (t) => {
  const c = await start({ env: { WATCHING_HOST: '0.0.0.0' } });
  t.after(() => c.stop());
  const sh = (await c.req('GET', '/install.sh', { headers: { 'x-watching-key': c.key } })).text;
  const updateKey = /UPDATE_KEY="([^"]+)"/.exec(sh)[1];
  assert.ok(updateKey.length > 40 && !sh.includes('__UPDATE_KEY__'));
  assert.ok((await c.req('GET', '/install.ps1', { headers: { 'x-watching-key': c.key } })).text.includes(updateKey));
  const other = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const [good, bad, none, old] = await Promise.all([updating(c, { updateKey, logs: ['/x.log'] }), updating(c, { updateKey: other }), updating(c, {}), updating(c, { updateKey, updateAt: Date.now() + 86400000 })]);
  assert.ok(good.updated, good.log);
  assert.ok(good.conf.updateAt > 0 && good.conf.logs[0] === '/x.log' && good.conf.updateKey === updateKey, '다른 설정은 그대로 둔다');
  assert.ok(!bad.updated && /서명이 맞지 않습니다/.test(bad.log), bad.log);
  assert.ok(!none.updated && /열쇠가 없습니다/.test(none.log), none.log);
  assert.ok(!old.updated && /예전에 서명한/.test(old.log), old.log);
  // 다시 켜도 열쇠는 그대로다
  await c.restart();
  assert.ok((await c.req('GET', '/install.sh', { headers: { 'x-watching-key': c.key } })).text.includes(updateKey));
});
