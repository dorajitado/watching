// 수집 서버, 서버 에이전트, 데모 앱을 한 번에 띄우는 실행기.
const { spawn } = require('node:child_process');
const path = require('node:path');

const parts = [
  ['collector', 'collector/server.js'],
  ['agent', 'agent/server-agent.js'],
  ['demo-app', 'demo-app/app.js'],
  ['demo-pay', 'demo-app/pay.js'],
];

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
