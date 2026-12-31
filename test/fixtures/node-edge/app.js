// 고객 애플리케이션 흉내: 에이전트가 붙어도 똑같이 돌아야 하는 모양들
const http = require('node:http');
const { Worker, isMainThread } = require('node:worker_threads');
if (!isMainThread) { setInterval(() => {}, 1000); console.log('일꾼이 찍은 줄'); return; }
const out = (o) => (s) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify(o)); };
let poll = 0;
// 외부 서비스: 받은 것을 그대로 돌려준다
const echo = http.createServer((q, s) => { let b = ''; q.on('data', (d) => (b += d)).on('end', () => { if (q.url === '/poll') poll++; out({ method: q.method, body: b, type: q.headers['content-type'], x: q.headers['x-app'], trace: q.headers.traceparent })(s); }); });
echo.listen(0, '127.0.0.1', () => {
  const E = `http://127.0.0.1:${echo.address().port}`;
  let started = false;
  const app = http.createServer(async (q, s) => {
    const p = q.url.split('?')[0];
    // 첫 요청이 켜 둔 "계속 새로 고치는 일" (캐시 새로 고침 등)
    if (p === '/start') { if (!started) { started = true; setInterval(() => fetch(E + '/poll').then((r) => r.text()).catch(() => {}), 5); } return s.end('ok'); }
    if (p === '/polled') return out({ poll })(s);
    if (p === '/many') { for (let i = 0; i < 1300; i++) await fetch(E + '/one').then((r) => r.text()); return s.end('ok'); }
    if (p === '/req-init') { // 설정 자리에 Request 객체
      const r = new Request(E + '/x', { method: 'POST', body: '주문', headers: { 'x-app': 'a1' } });
      return out(await (await fetch(E + '/y', r)).json())(s);
    }
    if (p === '/class-init') { // 설정 자리에 클래스로 만든 객체
      class Init { get method() { return 'PUT'; } get body() { return 'z'; } get headers() { return { 'x-app': 'c1' }; } }
      return out(await (await fetch(E + '/y', new Init())).json())(s);
    }
    if (p === '/raw') { s.writeHead(200, ['Set-Cookie', 'a=1', 'Set-Cookie', 'b=2', 'X-Raw', '1']); return s.end('raw'); }
    if (p === '/obj') { s.writeHead(201, 'Made', { 'X-Obj': '1', 'Set-Cookie': ['a=1', 'b=2'] }); return s.end('obj'); }
    if (p === '/own') { s.setHeader('Server-Timing', 'db;dur=5'); return s.end('own'); }
    if (p === '/own2') { s.writeHead(200, { 'server-timing': 'db;dur=6' }); return s.end('own'); }
    if (p === '/hdr') return out(q.headers)(s);
    if (p === '/worker') { new Worker(__filename); return s.end('ok'); }
    s.end('hi');
  });
  app.listen(Number(process.env.PORT), '127.0.0.1', () => { console.log('app up'); console.log(JSON.stringify({ report: 1 })); });
});
