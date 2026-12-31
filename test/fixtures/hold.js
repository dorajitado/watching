// 테스트용: 트레이서로 요청을 몇 건 기록하고 잠시 살아 있는다 (수집 서버가 꺼져 있는 동안의 기록을 다시 보내는지 본다).
const path = require('node:path');
const { createTracer } = require(path.join(__dirname, '..', '..', 'agent', 'node', 'tracer.js'));
const tracer = createTracer({ agent: 'hold-app', collector: process.env.COLLECTOR, key: '' });
(async () => {
  for (let i = 0; i < 5; i++) await tracer.transaction('GET /held/' + i, async () => { await new Promise((r) => setTimeout(r, 20)); });
  setTimeout(() => process.exit(0), Number(process.env.STAY_MS || 9000));
})();
