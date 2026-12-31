// 도커의 HEALTHCHECK: 수집 서버가 답하면 0, 아니면 1 로 끝난다.
const port = Number(process.env.WATCHING_PORT || 7700);
const ask = (mod) => new Promise((ok) => {
  // 이 컨테이너 안의 자기 자신에게 묻는 것이라 인증서의 이름은 확인하지 않는다
  const r = require(mod).get({ host: '127.0.0.1', port, path: '/health', timeout: 4000, rejectUnauthorized: false }, (res) => { res.resume(); ok(res.statusCode === 200); });
  r.on('timeout', () => r.destroy()).on('error', () => ok(false));
});
(async () => process.exit((await ask('node:http')) || (await ask('node:https')) ? 0 : 1))();
