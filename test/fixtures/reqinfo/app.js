// 요청 정보 시험: 본문을 늦게 읽는 앱. 에이전트가 본문을 베끼느라 앱이 못 읽게 되면 답이 달라진다
const http = require('node:http');
const s = http.createServer(async (req, res) => {
  if (req.url === '/hang') return; // 답하지 않는다
  await new Promise((r) => setTimeout(r, 30));
  let b = ''; for await (const c of req) b += c;
  res.writeHead(201, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(b), location: '/done?token=abc12345' });
  res.end(b);
});
s.listen(Number(process.argv[2]), '127.0.0.1', () => console.log('READY'));
