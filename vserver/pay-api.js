// 가상 서버에서 도는 샘플 결제 서비스 (8081 포트). 쇼핑몰 API 가 주문을 받으면 이 서비스를 부른다.
// 서비스가 둘이라, 주문 하나가 두 애플리케이션을 거치는 모습(멀티 트랜잭션)을 대시보드에서 볼 수 있다.
// 이 파일에도 모니터링 코드는 없다. 추적은 실행 옵션(--require auto.js)으로만 붙는다.
const http = require('node:http');
const mysql = require('mysql2/promise');

const db = mysql.createPool({ uri: process.env.MYSQL_URL, connectionLimit: 3 });
const rand = (a, b) => a + Math.random() * (b - a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup() {
  await db.query(`CREATE TABLE IF NOT EXISTS payments (
    id INT AUTO_INCREMENT PRIMARY KEY, amount INT NOT NULL, state VARCHAR(20) NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, KEY (created_at))`);
  await db.query('DELETE FROM payments WHERE created_at < NOW() - INTERVAL 1 DAY'); // 시험 자료가 끝없이 쌓이지 않게
}

async function readBody(req) {
  let s = '';
  for await (const c of req) s += c;
  return JSON.parse(s || '{}');
}

// 1) 최근 결제가 몰리지 않았는지 본다
async function checkLimit(amount) {
  const [[r]] = await db.query('SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM payments WHERE created_at > NOW() - INTERVAL 1 MINUTE');
  if (amount > 1000000) throw Object.assign(new Error('한도를 넘는 금액입니다'), { status: 400 });
  return r;
}

// 2) 은행 승인을 기다린다 (60~250ms, 2%는 은행 장애)
async function askBank() {
  await wait(rand(60, 250));
  if (Math.random() < 0.02) throw new Error('은행 응답 없음: 승인 시간이 지났습니다');
}

// 3) 결과를 남긴다
async function savePayment(amount, state) {
  const [r] = await db.execute('INSERT INTO payments (amount, state) VALUES (?, ?)', [amount, state]);
  return r.insertId;
}

async function approve(req) {
  const { amount = 0 } = await readBody(req);
  await checkLimit(amount);
  try {
    await askBank();
  } catch (e) {
    await savePayment(amount, '실패');
    throw e;
  }
  return { approved: true, id: await savePayment(amount, '승인') };
}

const routes = {
  'POST /v1/payments': approve,
  'GET /v1/rates': async () => { await wait(rand(20, 90)); return { usd: 1380, jpy: 9.2 }; },
  'GET /v1/tracking': async () => { await wait(rand(60, 250)); return { state: '배송 중' }; },
};

http
  .createServer(async (req, res) => {
    const run = routes[`${req.method} ${req.url.split('?')[0]}`];
    let status = 404, body = { error: 'not found' };
    if (run) {
      try {
        body = await run(req);
        status = 200;
      } catch (e) {
        status = e.status || 500;
        body = { error: e.message };
        console.error(`결제 처리 실패 ${req.method} ${req.url} → ${status}: ${e.message}`);
      }
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  })
  .listen(8081, async () => {
    for (let i = 0; ; i++) {
      try {
        await setup();
        setInterval(() => setup().catch(() => {}), 3600000).unref();
        console.log('결제 서비스 준비 완료: http://localhost:8081');
        return;
      } catch (e) {
        if (i > 30) throw e;
        await wait(1000); // DB 가 뜰 때까지 대기
      }
    }
  });
