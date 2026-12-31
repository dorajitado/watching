// 애플리케이션 연결: 등록 화면이 알려 주는 명령 두 줄(준비 → 앞에 run)을 실제로 실행해, 데이터가 수집 서버까지 가는지 확인한다.
// 윈도우에서는 attach.ps1 + run.cmd, 그 밖에서는 attach.sh + run 을 쓴다. 폴더 이름에는 띄어쓰기를 넣어 둔다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { ROOT, start, until, freePort } = require('../helper');

const WIN = process.platform === 'win32';
let c, dir;
before(async () => {
  c = await start();
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'watching-attach-')), 'my app');
  fs.mkdirSync(dir);
});
after(async () => {
  if (c) await c.stop();
  if (dir) fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

const prepare = (name, key = c.key) => (WIN
  ? spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `& ([scriptblock]::Create((iwr ${c.base}/attach.ps1 -Headers @{'x-watching-key'='${key}'} -UseBasicParsing).Content)) -Name '${name}'`], { cwd: dir, encoding: 'utf8' })
  : spawnSync('sh', ['-c', `curl -fsSL -H "x-watching-key: ${key}" ${c.base}/attach.sh | sh -s -- --name '${name}'`], { cwd: dir, encoding: 'utf8' }));
const clean = { ...process.env, NODE_OPTIONS: '', JAVA_TOOL_OPTIONS: '', PYTHONPATH: '' };

// 준비 명령은 curl 로 받아 실행하는 한 줄이다. curl 이 없는 작은 이미지에서는 시험할 수 없다
const noCurl = !WIN && spawnSync('sh', ['-c', 'command -v curl']).status !== 0 && 'curl 이 없습니다';
test('준비 명령 → run 을 붙여 실행: 코드를 고치지 않은 앱의 요청이 수집 서버에 나타난다', { skip: noCurl }, async () => {
  const r = prepare('attach-api');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(path.join(dir, 'watching', WIN ? 'run.cmd' : 'run')));
  assert.equal(fs.readFileSync(path.join(dir, 'watching', '.gitignore'), 'utf8').trim(), '*', '키가 든 폴더는 git 에 올라가지 않는다');
  if (!WIN) assert.equal(fs.statSync(path.join(dir, 'watching', 'watching.env')).mode & 0o077, 0, '키가 든 파일은 소유자만 읽는다');
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'app.js'), `require('http').createServer((q, r) => { if (q.url === '/bye') { r.end('bye', () => process.exit(0)); return; } r.end('ok'); }).listen(${port}, '127.0.0.1', () => console.log('READY'));`);
  const child = WIN ? spawn('cmd', ['/d', '/s', '/c', '.\\watching\\run node app.js'], { cwd: dir, env: clean, windowsVerbatimArguments: true }) : spawn('./watching/run', ['node', 'app.js'], { cwd: dir, env: clean });
  let log = '';
  child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
  const gone = new Promise((res) => child.once('exit', res));
  try {
    assert.ok(await until(() => log.includes('READY'), 15000), log);
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/orders/7`)).text(), 'ok', '앱은 평소처럼 응답한다');
    assert.ok(await until(() => log.includes('수집 서버에 연결됨'), 10000), log);
    const seen = await until(async () => { const a = (await c.snapshot()).apps['attach-api']; return a && JSON.stringify(a.tx).includes('GET /orders/:id'); }, 10000);
    assert.ok(seen, '요청이 수집 서버에 남는다');
  } finally {
    await fetch(`http://127.0.0.1:${port}/bye`).catch(() => {});
    await gone;
  }
});

test('준비 명령: 이름에 띄어쓰기나 따옴표가 있으면 만들지 않고 이유를 말한다', { skip: noCurl }, () => {
  const r = WIN
    ? spawnSync('powershell', ['-NoProfile', '-Command', `& ([scriptblock]::Create((iwr ${c.base}/attach.ps1 -UseBasicParsing).Content)) -Name 'my api' -Dir bad`], { cwd: dir, encoding: 'utf8' })
    : spawnSync('sh', ['-c', `curl -fsSL ${c.base}/attach.sh | sh -s -- --name 'my api' --dir bad`], { cwd: dir, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /my api/);
  assert.ok(!fs.existsSync(path.join(dir, 'bad')));
});

test('attach.sh: 문법이 맞고, 지우는 명령(rm)을 쓰지 않는다', { skip: spawnSync('sh', ['-c', 'exit 0']).status !== 0 && 'sh 가 없습니다' }, () => {
  const f = path.join(ROOT, 'agent', 'install', 'attach.sh');
  assert.equal(spawnSync('sh', ['-n', f]).status, 0);
  assert.ok(!/(^|[\s;&|])rm\s/m.test(fs.readFileSync(f, 'utf8')));
});

test('auto.js: npm 같은 실행 도구에는 붙지 않고, 애플리케이션에만 붙는다', () => {
  const run = (file) => {
    fs.writeFileSync(path.join(dir, file), 'console.log("done"); process.exit(0)');
    return spawnSync(process.execPath, ['--require', path.join(ROOT, 'agent', 'node', 'auto.js'), file], { cwd: dir, encoding: 'utf8', env: { ...clean, WATCHING_URL: c.base, WATCHING_APP: 'launch' } });
  };
  assert.ok(!(run('npm-cli.js').stdout + run('npm-cli.js').stderr).includes('[watching]'));
  assert.ok((run('main.js').stdout + run('main.js').stderr).includes('[watching]'));
});

const hasJdk = spawnSync('jar', ['--version']).status === 0;
test('Java 에이전트의 문지기: 낮은 버전의 JVM 도 읽을 수 있는 형식이다 (Java 8 앱이 에이전트 때문에 죽지 않는다)', { skip: !hasJdk && 'JDK 가 없습니다' }, () => {
  const out = path.join(dir, 'jar');
  fs.mkdirSync(out);
  execFileSync('jar', ['xf', path.join(ROOT, 'agent', 'java', 'watching-agent.jar'), 'META-INF/MANIFEST.MF', 'WatchingBoot.class'], { cwd: out });
  assert.match(fs.readFileSync(path.join(out, 'META-INF', 'MANIFEST.MF'), 'utf8'), /Premain-Class: WatchingBoot/);
  assert.equal(fs.readFileSync(path.join(out, 'WatchingBoot.class')).readUInt16BE(6), 52, 'Java 8 클래스 형식');
});

test('env.sh: 에이전트 파일을 읽을 수 없으면 붙이지 않고 이유를 말한다 (그대로 붙이면 java · node 가 켜지지 않는다)', { skip: spawnSync('sh', ['-c', 'exit 0']).status !== 0 && 'sh 가 없습니다' }, () => {
  const src = fs.readFileSync(path.join(ROOT, 'agent', 'install', 'attach.sh'), 'utf8').replace(/\r/g, '');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-env-'));
  try {
    for (const d of ['auto', 'vendor']) fs.mkdirSync(path.join(home, d));
    const files = ['auto.js', 'tracer.js', 'methods.js', 'reqinfo.js', 'mq.js', 'vendor/acorn.js', 'watching-agent.jar', 'auto/sitecustomize.py', 'watching_agent.py'];
    for (const f of files) fs.writeFileSync(path.join(home, f), '');
    fs.writeFileSync(path.join(home, 'watching.env'), 'WATCHING_APP=env-test\n');
    fs.writeFileSync(path.join(home, 'env.sh'), src.slice(src.indexOf("<<'ENVSH'\n") + 9, src.indexOf('\nENVSH\n') + 1));
    const run = () => spawnSync('sh', ['-c', '. ./env.sh; echo "APP=$WATCHING_APP NODE=$NODE_OPTIONS JAVA=$JAVA_TOOL_OPTIONS PY=$PYTHONPATH"'], { cwd: home, encoding: 'utf8', env: { ...clean, WATCHING_HOME: '.' } });
    const ok = run();
    assert.match(ok.stdout, /APP=env-test NODE=--require .*auto\.js.* JAVA=-javaagent:.*watching-agent\.jar.* PY=.*auto/, ok.stdout + ok.stderr);
    assert.equal(ok.stderr, '');
    for (const f of ['watching-agent.jar', 'methods.js', 'watching.env']) {
      fs.renameSync(path.join(home, f), path.join(home, f + '.off'));
      const r = run();
      assert.equal(r.status, 0);
      assert.match(r.stdout, /APP= NODE= JAVA= PY=\s*$/, f + ': ' + r.stdout);
      assert.ok(r.stderr.includes(f), r.stderr);
      fs.renameSync(path.join(home, f + '.off'), path.join(home, f));
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
