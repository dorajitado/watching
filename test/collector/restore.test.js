// 백업으로 되돌리기(collector/restore.js): 실제로 백업을 뜨고, 끄고, 되돌리고, 다시 켜 본다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { start, sample, until } = require('../helper');

let c;
test.before(async () => { c = await start(); });
test.after(() => c.stop({ flush: false }));
const run = (...args) => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'collector', 'restore.js'), ...args], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', WATCHING_PORT: String(c.port), WATCHING_DATA: c.dir, WATCHING_PROJECT_FILE: path.join(c.dir, 'project.json'), WATCHING_BACKUP_DIR: '' } });
  return { code: r.status, out: r.stdout + r.stderr };
};
const names = async () => (await c.snapshot()).targets.map((t) => t.name).sort();

test('켜져 있으면 되돌리지 않고, 끄고 하면 그때로 돌아간다. 쓰던 기록은 남는다', async () => {
  assert.match(run().out, /백업이 없습니다/);
  await c.ingest(sample('old-sv'));
  assert.ok(await until(async () => (await names()).includes('old-sv')));
  await new Promise((r) => setTimeout(r, 1300)); // 디스크에 쓸 시간
  const file = (await c.post('/api/backup', {})).json.result.file;
  await c.ingest(sample('new-sv'));
  assert.deepEqual(await names(), ['new-sv', 'old-sv']);

  const busy = run(file);
  assert.equal(busy.code, 1);
  assert.match(busy.out, /켜져 있습니다/);
  assert.deepEqual(await names(), ['new-sv', 'old-sv'], '거절했으면 아무것도 바뀌지 않는다');

  await c.stop({ keep: true });
  assert.match(run().out, new RegExp(file.replace(/\./g, '\\.')), '있는 백업을 보여 준다');
  assert.match(run('watching-20200101-000000.db').out, /그런 백업이 없습니다/);
  const keyFile = path.join(c.dir, 'project.json'), key = fs.readFileSync(keyFile, 'utf8');
  fs.writeFileSync(keyFile, key.replace(/wk_\w+/, 'wk_changed')); // 그 사이 키가 바뀌었다
  const ok = run('latest');
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /프로젝트 키도 그때 것으로/);
  assert.equal(fs.readFileSync(keyFile, 'utf8'), key);
  const kept = fs.readdirSync(c.dir).filter((f) => f.startsWith('before-restore-'));
  assert.equal(kept.filter((f) => f.endsWith('.project.json')).length, 1);

  await c.boot();
  assert.deepEqual(await names(), ['old-sv'], '백업 뒤에 생긴 것은 없고, 로그인도 그대로 된다');
  const { DatabaseSync } = require('node:sqlite');
  const d = new DatabaseSync(path.join(c.dir, kept.find((f) => /\d\.db$/.test(f))), { readOnly: true });
  assert.equal(d.prepare("SELECT count(*) AS n FROM targets WHERE name = 'new-sv'").get().n, 1, '쓰던 기록에는 나중 것까지 남아 있다');
  d.close();
});

test('깨진 백업이면 아무것도 바꾸지 않는다', async () => {
  await c.stop({ keep: true });
  const bad = path.join(c.dir, 'backup', 'watching-20990101-000000.db'), db = path.join(c.dir, 'watching.db');
  fs.writeFileSync(bad, 'not a database at all, just text '.repeat(200));
  const before = fs.statSync(db).size, r = run('latest');
  assert.equal(r.code, 1);
  assert.match(r.out, /읽을 수 없습니다|깨졌거나/);
  assert.equal(fs.statSync(db).size, before);
  assert.match(run(db).out, /지금 쓰는 기록 파일/);
  await c.boot();
  assert.deepEqual(await names(), ['old-sv']);
});
