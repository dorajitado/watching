// 요청을 처리하다가 바로 예외를 던지는 서비스 (에이전트가 예외를 삼키지 않는지 볼 때 쓴다)
const http = require('http');
process.on('uncaughtException', (e) => console.log('APP uncaughtException:', e.message));
const s = http.createServer((req, res) => { if (req.url === '/boom') throw new Error('handler exploded'); res.end('ok'); });
s.listen(0, '127.0.0.1', async () => {
  const get = (p) => new Promise((r) => { const q = http.get(`http://127.0.0.1:${s.address().port}${p}`, (x) => { x.resume(); x.on('end', () => r(x.statusCode)); }); q.on('error', (e) => r('ERR ' + e.code)); q.setTimeout(1500, () => { q.destroy(); r('TIMEOUT'); }); });
  console.log('ok ->', await get('/ok'));
  console.log('boom ->', await get('/boom'));
  setTimeout(() => process.exit(0), 2500);
});
