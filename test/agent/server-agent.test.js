// 서버 에이전트: 수집 서버로 보내면 안 되는 값과, 이 PC(윈도우 · 리눅스)에서 실제로 돌려 본 결과를 확인한다.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ROOT, until, fakeCollector } = require('../helper');

const FILE = path.join(ROOT, 'agent', 'server-agent.js');
const src = fs.readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n');

test('명령줄에 적힌 비밀번호 · 토큰은 가리고, 나머지는 그대로 둔다', () => {
  const from = src.indexOf('const SECRET_ARG'), to = src.indexOf('// 리눅스는 /proc 을 직접 읽는다');
  assert.ok(from > 0 && to > from);
  const safeCmd = new Function(src.slice(from, to) + 'return safeCmd;')();
  const S = (...a) => safeCmd(a.join('\0') + '\0');
  for (const [args, want] of [
    [['node', 'app.js', '--password=pw1 x', '--port=80'], 'node app.js --password=*** --port=80'],
    [['node', 'app.js', '--db-password', 'pw1', '--port', '80'], 'node app.js --db-password *** --port 80'],
    [['java', '-Dspring.datasource.password=pw1', '-Xmx1g', '-jar', 'shop.jar'], 'java -Dspring.datasource.password=*** -Xmx1g -jar shop.jar'],
    [['/usr/bin/mysqldump', '-uroot', '-ppw1', 'shop'], '/usr/bin/mysqldump -uroot -p*** shop'],
    [['psql', 'postgres://app:pw1@db:5432/shop?sslmode=on'], 'psql postgres://app:***@db:5432/shop?sslmode=on'],
    [['curl', 'https://api/x?id=3&token=pw1&z=1'], 'curl https://api/x?id=3&token=***&z=1'],
    [['env', 'API_KEY=pw1', 'node', 'a.js'], 'env API_KEY=*** node a.js'],
    [['sh', '-c', 'DB_PASSWORD=pw1 node a.js; PWD_X=pw1 b'], null],
    [['nginx: worker process'], 'nginx: worker process'],
    [['nginx', '-g', 'daemon off;'], 'nginx -g daemon off;'],
    [['node', '--no-passive', '/srv/passenger/app.js', '-p', '8080'], 'node --no-passive /srv/passenger/app.js -p 8080'],
    [['node', '--token'], 'node --token'],
    [['app', '--db-pw', 'pw1', '--api-key', '-pw1', '--port', '80'], 'app --db-pw *** --api-key *** --port 80'],
    [['sh', '-c', 'app --db-password pw1=x --port 80'], 'sh -c app --db-password *** --port 80'],
  ]) {
    const got = S(...args);
    assert.ok(!got.includes('pw1'), got);
    if (want) assert.equal(got, want);
  }
});

test('실제로 돌려 본다: 지표와 프로세스 목록이 오고, 이름의 한글이 깨지지 않는다', { skip: !['win32', 'linux'].includes(os.platform()) && '윈도우 · 리눅스에서만' }, async () => {
  const fake = await fakeCollector();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-sv-'));
  const name = os.platform() === 'win32' ? '주문관리서버.exe' : '주문관리서버';
  fs.copyFileSync(process.execPath, path.join(dir, name));
  fs.chmodSync(path.join(dir, name), 0o755);
  const korean = spawn(path.join(dir, name), ['-e', 'setInterval(() => {}, 1000)', '--', '--password=pw-hidden'], { stdio: 'ignore' });
  const agent = spawn(process.execPath, [FILE], { cwd: dir, stdio: 'ignore', env: { ...process.env, WATCHING_CONF: path.join(dir, 'none.json'), WATCHING_URL: fake.url, WATCHING_NAME: 'sv-test' } });
  try {
    assert.ok(await until(() => fake.got.find((m) => m.type === 'server'), 15000), '지표가 오지 않는다');
    const p = await until(() => fake.got.find((m) => m.type === 'procs' && Object.keys(m.names || {}).some((n) => n.startsWith('주문관리'))), 50000);
    assert.ok(p, '한글 이름의 프로세스를 찾지 못했다: ' + JSON.stringify(fake.got.filter((m) => m.type === 'procs').map((m) => Object.keys(m.names || {}).filter((n) => /[^ -~]/.test(n)))));
    assert.ok(!JSON.stringify(fake.got).includes('pw-hidden'));
  } finally {
    for (const c of [agent, korean]) { c.kill(); await new Promise((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once('exit', r))); }
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
