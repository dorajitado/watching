// 몰림 막기가 헷갈리기 쉬운 앱: 요청을 안쪽 서버로 넘기는 앱(emit), 한글 주소, 끊지 않고 이어 보내는 응답(SSE)
const http = require('http');
let now = 0, peak = 0;
const inner = http.createServer((q, r) => {
  const p = decodeURIComponent(q.url.split('?')[0]);
  if (p === '/peak') { const s = JSON.stringify({ now, peak }); peak = 0; return r.end(s); }
  if (p === '/sse') { r.writeHead(200, { 'content-type': 'text/event-stream' }); return r.write('data: 1\n\n'); }
  if (!/^\/(slow|주문)/.test(p)) return r.end('ok');
  now++; peak = Math.max(peak, now);
  setTimeout(() => { now--; r.end('done'); }, 600);
});
http.createServer((q, r) => inner.emit('request', q, r)).listen(+process.argv.at(-1), '127.0.0.1', () => console.log('READY'));
