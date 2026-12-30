// 수집 서버, 서버 에이전트, 데모 앱을 한 번에 띄우는 실행기.
// 데모(쇼핑몰 · 결제)를 띄우지 않으려면 셋 중 하나:
//   node start.js --no-demo   |   WATCHING_DEMO=0   |   collector/project.json 에 "demo": false
// 명령줄 > 환경 변수 > project.json 순으로 따른다. 아무것도 없으면 데모를 띄운다.
const { spawn } = require('node:child_process');
const path = require('node:path');

function demoOn() {
  const off = (v) => /^(0|false|off|no)$/i.test(String(v).trim());
  if (process.argv.includes('--no-demo')) return false;
  if (process.argv.includes('--demo')) return true;
  if (process.env.WATCHING_DEMO !== undefined && process.env.WATCHING_DEMO !== '') return !off(process.env.WATCHING_DEMO);
  try { return require('node:fs').existsSync(path.join(__dirname, 'collector/project.json')) ? JSON.parse(require('node:fs').readFileSync(path.join(__dirname, 'collector/project.json'), 'utf8')).demo !== false : true; } catch { return true; }
}
const DEMO = demoOn();
const parts = [
  ['collector', 'collector/server.js'],
  ['agent', 'agent/server-agent.js'],
  ...(DEMO ? [['demo-app', 'demo-app/app.js'], ['demo-pay', 'demo-app/pay.js']] : []),
];
console.log(DEMO ? '[start]     데모 쇼핑몰 · 결제를 함께 띄웁니다 (끄려면: node start.js --no-demo)' : '[start]     데모 없이 수집 서버와 이 PC의 서버 에이전트만 띄웁니다');

const children = parts.map(([name, file], i) => {
  const child = spawn(process.execPath, [path.join(__dirname, file)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  const tag = `[${name}]`.padEnd(12);
  const pipe = (stream, out) =>
    stream.on('data', (buf) => {
      for (const line of buf.toString().split(/\r?\n/)) if (line) out.write(`${tag}${line}\n`);
    });
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code) => {
    console.log(`${tag}종료 (code ${code})`);
    if (i === 0) shutdown(); // 수집 서버가 죽으면 전체 종료
  });
  return child;
});

function shutdown() {
  for (const c of children) if (!c.killed) c.kill();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
