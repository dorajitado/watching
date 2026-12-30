// 일꾼 둘을 띄우는 앱 (Node cluster). 관리용 프로세스는 요청을 받지 않는다
const cluster = require('cluster'), http = require('http'), port = +process.argv.at(-1);
if (cluster.isPrimary) {
  let up = 0;
  for (let i = 0; i < 2; i++) cluster.fork().on('listening', () => { if (++up === 2) console.log('READY'); });
  process.on('SIGTERM', () => process.exit());
} else {
  http.createServer((q, r) => (q.url === '/slow' ? setTimeout(() => r.end('done'), 600) : r.end('ok'))).listen(port, '127.0.0.1');
  process.on('disconnect', () => process.exit());
}
