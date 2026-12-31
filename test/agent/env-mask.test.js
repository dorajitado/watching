// 실행 환경(환경 변수 · 설정값)에서 비밀이 새지 않는지: 수집 서버 · Node.js · Python · Java 가 같은 규칙을 따르는지
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const ROOT = path.join(__dirname, '..', '..');
const X = 'zq7' + 'Kd93mvLw2Pxe81TnQa5'; // 시험용으로 지은 값
const HIDE = { DB_PW: 'abc', DB_PASS: 'abc', MYSQL_PWD: 'abc', PGPASSWORD: 'abc', PW: 'abc', 'spring.datasource.password': 'abc', JWT_SECRET: 'abc', AWS_ACCESS_KEY_ID: 'abc', AWS_SECRET_ACCESS_KEY: 'abc', API_KEY: 'abc', GH_TOKEN: 'abc', SENTRY_DSN: 'abc', PASSPHRASE: 'abc', COOKIE_SALT: 'abc', AUTH: 'abc', SLACK_WEBHOOK: 'abc', SOMETHING: X };
const KEEP = { PWD: '/app', OLDPWD: '/home', PATH: '/usr/bin:/bin', JAVA_HOME: '/opt/java', PORT: '8080', DB_HOST: 'db.local', DB_USER: 'app', NODE_ENV: 'production', GIT_COMMIT: '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567', KEYBOARD: 'ko', PASSENGERS: '3', AUTHOR: 'kim', MONKEY: 'x', HOSTNAME: 'shop-6f7d8c9b5d-x2k4z9',  TZ: 'Asia/Seoul' };
const PART = { DATABASE_URL: ['postgres://app:pw1234@db:5432/shop', 'postgres://***@db:5432/shop'], CONN: ['Server=db;User Id=app;Password=pw1234;Port=1', 'Server=db;User Id=app;Password=***;Port=1'],
  START_CMD: ['python app.py --db-password pw1234 --port 80', 'python app.py --db-password *** --port 80'], RUN_LINE: ['app --api-key "pw 1234" --verbose', 'app --api-key *** --verbose'], FLAGS_ONLY: ['app --use-token --port 80 --passive x', 'app --use-token --port 80 --passive x'] };
// 실행 명령의 인자: [받은 것, 남길 것]
const ARGS = [
  [['python', 'app.py', '--db-password', 'pw1', '--port', '80'], ['python', 'app.py', '--db-password', '***', '--port', '80']],
  [['app', '--db-password=pw1=x', '--db-pw', 'pw1', '-key', '-pw1abc', '--host', 'db'], ['app', '--db-password=***', '--db-pw', '***', '-key', '***', '--host', 'db']],
  [['app', '--use-token', '--port', '80', '--token'], ['app', '--use-token', '--port', '80', '--token']],
  [['app', 'postgres://app:pw1@db/shop?sslmode=on'], ['app', 'postgres://***@db/shop?sslmode=on']],
  [['app', 'postgres://app:pw1=x@db/shop', '--url=postgres://app:pw1=x@db/shop'], ['app', 'postgres://***@db/shop', '--url=postgres://***@db/shop']],
  [['sh', '-c', 'app --db-password pw1=x --port 80'], ['sh', '-c', 'app --db-password *** --port 80']],
  [['app', '--db[password]=pw1', '--max=3'], ['app', '--db[password]=***', '--max=3']],
];
const checkArgs = (f, who) => ARGS.forEach(([a, want]) => assert.deepEqual(f(a), want, who));
function check(got, who) {
  for (const k of Object.keys(HIDE)) assert.equal(got[k], '***', `${who}: ${k} 를 가려야 한다`);
  for (const [k, v] of Object.entries(KEEP)) assert.equal(got[k], v, `${who}: ${k} 는 남긴다`);
  for (const [k, [, v]] of Object.entries(PART)) assert.equal(got[k], v, `${who}: ${k} 는 비밀만 가린다`);
}
const ALL = { ...HIDE, ...KEEP, ...Object.fromEntries(Object.entries(PART).map(([k, v]) => [k, v[0]])) };
const each = (f) => Object.fromEntries(Object.entries(ALL).map(([k, v]) => [k, f(k, v)]));

test('수집 서버', () => { const m = require('../../collector/core/clean'); check(each(m.envSafe), '수집 서버'); checkArgs(m.argsSafe, '수집 서버'); for (const [, w] of ARGS) assert.deepEqual(m.argsSafe(w), w, '이미 가린 것은 그대로 둔다'); });
test('Node.js 에이전트', () => {
  const src = fs.readFileSync(path.join(ROOT, 'agent/node/tracer.js'), 'utf8'), a = src.indexOf('const ENV_SECRET ='), b = src.indexOf('function environment()');
  assert.ok(a > 0 && b > a); const m = new Function(src.slice(a, b) + ';return { envSafe, argsSafe };')(); check(each(m.envSafe), 'Node.js'); checkArgs(m.argsSafe, 'Node.js');
});
test('Python 에이전트', (t) => {
  const py = process.platform === 'win32' ? 'python' : 'python3', dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wenv-')), f = path.join(dir, 'r.py');
  fs.writeFileSync(f, `import sys, json\nsys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'agent/python'))})\nimport watching_agent as w\nd = json.loads(sys.stdin.read())\nprint(json.dumps({'env': {k: w._env_safe(k, v) for k, v in d['env'].items()}, 'args': [w._args_safe(a) for a in d['args']]}))\n`);
  const r = spawnSync(py, ['-B', f], { input: JSON.stringify({ env: ALL, args: ARGS.map((x) => x[0]) }), encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  if (r.error) return t.skip('Python 이 없습니다');
  assert.equal(r.status, 0, r.stderr); const got = JSON.parse(r.stdout); check(got.env, 'Python'); assert.deepEqual(got.args, ARGS.map((x) => x[1]), 'Python');
});
test('Python: 진단 화면으로 가는 실행 명령에 띄어 쓴 비밀번호가 남지 않는다', (t) => {
  const py = process.platform === 'win32' ? 'python' : 'python3', dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wenv-')), f = path.join(dir, 'app.py');
  fs.writeFileSync(f, `import sys, json\nsys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'agent/python'))})\nimport watching_agent as w\nprint(json.dumps(w._diag_env()['args']) if hasattr(sys, 'orig_argv') else 'old')\n`);
  const r = spawnSync(py, ['-B', f, '--db-password', 'pw1234', '--port', '80'], { encoding: 'utf8' });
  if (r.error || r.stdout.trim() === 'old') return t.skip('Python 3.10 이상이 없습니다');
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(JSON.parse(r.stdout).slice(-4), ['--db-password', '***', '--port', '80']);
});
test('Java 에이전트', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wenv-')), f = path.join(dir, 'EnvT.java'), J = (s) => JSON.stringify(s);
  fs.writeFileSync(f, `public class EnvT { public static void main(String[] a) throws Exception { java.lang.reflect.Method m = Class.forName("WatchingAgent").getDeclaredMethod("envSafe", String.class, String.class); m.setAccessible(true); String[][] v = {${Object.entries(ALL).map(([k, v]) => `{${J(k)}, ${J(v)}}`).join(',')}}; for (String[] x : v) System.out.println(x[0] + "\\t" + m.invoke(null, x[0], x[1])); } }`);
  const r = spawnSync('java', ['-cp', path.join(ROOT, 'agent/java/watching-agent.jar'), f], { encoding: 'utf8' });
  if (r.error) return t.skip('Java 가 없습니다');
  assert.equal(r.status, 0, r.stderr); check(Object.fromEntries(r.stdout.trim().split(/\r?\n/).map((l) => l.split('\t'))), 'Java');
});
