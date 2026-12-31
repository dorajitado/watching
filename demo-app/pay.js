// 데모 결제 서비스: 데모 쇼핑몰(demo-shop)이 주문할 때 부르는 두 번째 서비스.
// 여러 서비스를 거치는 요청이 추적 번호 하나로 이어지는 것(분산 추적)을 보여 주기 위한 것이다.
// DB 와 카드사 호출은 지연만 흉내 낸다.
const http = require('node:http');
const { createTracer } = require('../agent/node/tracer');
const reqinfo = require('../agent/node/reqinfo');

const PORT = Number(process.env.PAY_PORT || Number(process.env.DEMO_PORT || 7701) + 1);
const tracer = createTracer({ agent: 'demo-pay', collector: process.env.WATCHING_URL || 'http://127.0.0.1:7700' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

const approve = () =>
  tracer.method('PaymentService.approve', async () => {
    await tracer.sql('pay-db', 'SELECT id, limit_amount FROM merchants WHERE id = ?', () => sleep(rand(4, 12)));
    await tracer.api('card-gateway', 'POST /authorize', async (rec) => {
      await sleep(rand(90, 220) * (Math.random() < 0.08 ? rand(3, 9) : 1));
      if (Math.random() < 0.03) { rec.status = 504; throw new Error('카드사 응답 없음 (card-gateway 504)'); }
      rec.status = 200;
    });
    await tracer.sql('pay-db', 'INSERT INTO payments (order_id, amount, status) VALUES (?, ?, ?)', () => sleep(rand(5, 15)));
  });

http
  .createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/payments') return res.writeHead(404).end();
    const was = reqinfo.begin(req);
    tracer
      .transaction('POST /v1/payments', () => approve().then(() => res.writeHead(200).end('approved'), (e) => { res.writeHead(504).end('timeout'); throw e; }), undefined, req.headers.traceparent, { ip: req.socket.remoteAddress, http: () => reqinfo.finish(req, res, was) })
      .catch(() => {});
  })
  .listen(PORT, '127.0.0.1', () => console.log(`데모 결제 서비스 실행: http://localhost:${PORT}`));
