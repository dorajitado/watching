// 테스트용: 한 함수가 CPU 를 계속 쓰는 앱 (상시 프로파일링이 그 함수를 찾아내는지 본다).
const path = require('node:path');
const { createTracer } = require(path.join(__dirname, '..', '..', 'agent', 'node', 'tracer.js'));
createTracer({ agent: 'burn-app', collector: process.env.COLLECTOR, key: '' });
function hotLoopForProfile() { let x = 0; const end = Date.now() + 40; while (Date.now() < end) x += Math.sqrt(x + 1); return x; }
function handleRequest() { return hotLoopForProfile(); }
setInterval(handleRequest, 60);
setTimeout(() => process.exit(0), Number(process.env.STAY_MS || 20000));
