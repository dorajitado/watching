// 가상 서버에서 도는 샘플 쇼핑몰 API. 실제 PostgreSQL 에 연결해 실제 쿼리를 실행한다.
// 이 파일에는 모니터링 코드가 한 줄도 없다. 추적은 실행 옵션(--require auto.js)으로만 붙는다.
const http = require('node:http');
const { Pool } = require('pg');
const mysql = require('mysql2/promise');
const axios = require('axios');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const PAYMENT = process.env.PAYMENT_URL || 'http://payment-api:8081';
// 적립금은 별도의 MySQL 에 있다
const points = mysql.createPool({ uri: process.env.MYSQL_URL, connectionLimit: 5 });
// http.request 로 직접 부르는 옛 방식의 호출 (배송 조회)
const httpGet = (url) =>
  new Promise((resolve, reject) => {
    http
      .request(url, { method: 'GET' }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => (res.statusCode < 400 ? resolve(body) : reject(Object.assign(new Error('배송 조회 실패'), { code: 502 }))));
      })
      .on('error', reject)
      .end();
  });

async function setup() {
  await pool.query(`CREATE TABLE IF NOT EXISTS products (
    id serial PRIMARY KEY, name text NOT NULL, category text NOT NULL, price int NOT NULL, stock int NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS reviews (
    id serial PRIMARY KEY, product_id int NOT NULL, rating int NOT NULL, body text NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS orders (
    id serial PRIMARY KEY, product_id int NOT NULL, qty int NOT NULL, amount int NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);
  await points.query(`CREATE TABLE IF NOT EXISTS point_ledger (
    id INT AUTO_INCREMENT PRIMARY KEY, member_id INT NOT NULL, amount INT NOT NULL, reason VARCHAR(40) NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, KEY (member_id))`);
  const [[seeded]] = await points.query('SELECT count(*) AS n FROM point_ledger');
  if (!seeded.n) {
    const rowsToAdd = Array.from({ length: 2000 }, (_, i) => [1 + (i % 100), 100 + ((i * 37) % 900), i % 3 ? '구매 적립' : '후기 적립']);
    await points.query('INSERT INTO point_ledger (member_id, amount, reason) VALUES ?', [rowsToAdd]);
  }
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM products');
  if (rows[0].n === 0) {
    await pool.query(`INSERT INTO products (name, category, price, stock)
      SELECT (ARRAY['바람막이','등산화','배낭','텐트','침낭','랜턴','보온병','장갑'])[1 + g % 8] || ' ' || g,
             (ARRAY['의류','신발','가방','캠핑'])[1 + g % 4], 5000 + (g * 137) % 90000, 500
      FROM generate_series(1, 200) g`);
    await pool.query(`INSERT INTO reviews (product_id, rating, body)
      SELECT 1 + g % 200, 1 + g % 5, '후기 ' || g || ' 번째. 배송이 빠르고 품질이 좋습니다.' FROM generate_series(1, 10000) g`);
  }
}

const routes = {
  // 목록: 분류별 상품
  'GET /products': async (q) => {
    const { rows } = await pool.query('SELECT id, name, price, stock FROM products WHERE category = $1 ORDER BY id LIMIT 20', [q.get('category') || '의류']);
    return [200, rows];
  },
  // 상세: 상품 + 후기 + 평점 (쿼리 3개)
  'GET /products/:id': async (q, id) => {
    const p = await pool.query('SELECT id, name, category, price, stock FROM products WHERE id = $1', [id]);
    if (!p.rows.length) return [404, { error: '없는 상품' }];
    const r = await pool.query('SELECT rating, body FROM reviews WHERE product_id = $1 ORDER BY id DESC LIMIT 10', [id]);
    const a = await pool.query('SELECT round(avg(rating), 2) AS rating, count(*)::int AS reviews FROM reviews WHERE product_id = $1', [id]);
    return [200, { ...p.rows[0], ...a.rows[0], recent: r.rows }];
  },
  // 검색: 색인 없는 부분 일치 검색 (후기까지 뒤져서 느리다)
  'GET /search': async (q) => {
    const { rows } = await pool.query(
      `SELECT p.id, p.name, count(r.id)::int AS hits FROM products p JOIN reviews r ON r.product_id = p.id
       WHERE p.name ILIKE $1 OR r.body ILIKE $1 GROUP BY p.id ORDER BY hits DESC LIMIT 10`,
      [`%${q.get('q') || '텐트'}%`],
    );
    return [200, rows];
  },
  // 주문: 재고 행을 잠그고 → 결제 → 재고 차감 → 주문 기록. 인기 상품은 잠금 대기가 생긴다.
  'POST /orders': async (q) => {
    const id = Number(q.get('product') || 1);
    const qty = Number(q.get('qty') || 1);
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const p = await db.query('SELECT price, stock FROM products WHERE id = $1 FOR UPDATE', [id]);
      if (!p.rows.length) throw Object.assign(new Error('없는 상품'), { code: 404 });
      if (p.rows[0].stock < qty) await db.query('UPDATE products SET stock = 500 WHERE id = $1', [id]); // 재입고
      const amount = p.rows[0].price * qty;
      const pay = await fetch(`${PAYMENT}/v1/payments`, { method: 'POST', body: JSON.stringify({ amount }) });
      if (!pay.ok) {
        console.error(`결제 승인 실패: 결제사 응답 ${pay.status} · 상품 ${id} · 금액 ${amount}원`);
        throw Object.assign(new Error('결제 승인 실패'), { code: 502 });
      }
      await db.query('UPDATE products SET stock = stock - $2 WHERE id = $1', [id, qty]);
      const o = await db.query('INSERT INTO orders (product_id, qty, amount) VALUES ($1, $2, $3) RETURNING id, created_at', [id, qty, amount]);
      await db.query('COMMIT');
      console.log(`주문 완료: 주문번호 ${o.rows[0].id} · 상품 ${id} × ${qty} · ${amount}원`);
      return [201, o.rows[0]];
    } catch (e) {
      await db.query('ROLLBACK');
      throw e;
    } finally {
      db.release();
    }
  },
  // 적립금: MySQL 조회 2개 (query 와 execute) + 환율은 axios 로 외부 호출
  'GET /points': async (q) => {
    const member = Number(q.get('member') || 1);
    const [[sum]] = await points.query('SELECT COALESCE(SUM(amount), 0) AS balance, COUNT(*) AS entries FROM point_ledger WHERE member_id = ?', [member]);
    const [recent] = await points.execute('SELECT amount, reason, created_at FROM point_ledger WHERE member_id = ? ORDER BY id DESC LIMIT 5', [member]);
    const rate = await axios.get(`${PAYMENT}/v1/rates`, { validateStatus: () => true });
    return [200, { member, ...sum, recent, rateStatus: rate.status }];
  },
  // 적립: MySQL 쓰기
  'POST /points': async (q) => {
    const member = Number(q.get('member') || 1);
    const [r] = await points.execute('INSERT INTO point_ledger (member_id, amount, reason) VALUES (?, ?, ?)', [member, 50, '출석 적립']);
    return [201, { id: r.insertId }];
  },
  // 배송 조회: http.request 로 외부 호출
  'GET /shipping': async () => [200, JSON.parse(await httpGet(`${PAYMENT}/v1/tracking`))],
  // 매출 보고서: 무거운 집계 쿼리
  'GET /reports/sales': async () => {
    const s = await pool.query(
      `SELECT p.category, count(*)::int AS orders, sum(o.amount)::bigint AS amount
       FROM orders o JOIN products p ON p.id = o.product_id GROUP BY p.category ORDER BY amount DESC`,
    );
    const r = await pool.query('SELECT count(*)::int AS pairs FROM reviews a JOIN reviews b ON a.rating = b.rating WHERE a.product_id <= 20');
    return [200, { byCategory: s.rows, ...r.rows[0] }];
  },
  // 버그가 있는 기능: 없는 컬럼을 조회해서 실제 DB 에러가 난다
  'GET /coupons': async () => {
    const { rows } = await pool.query('SELECT id, name, discount_rate FROM products WHERE price > $1', [50000]);
    return [200, rows];
  },
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const m = /^\/products\/(\d+)$/.exec(url.pathname);
    const handler = routes[`${req.method} ${m ? '/products/:id' : url.pathname}`];
    let status = 404;
    let body = { error: 'not found' };
    if (handler) {
      try {
        [status, body] = await handler(url.searchParams, m && Number(m[1]));
      } catch (e) {
        status = e.code > 0 && e.code < 600 ? e.code : 500;
        if (status >= 500) console.warn(`요청 실패 ${req.method} ${url.pathname} → ${status}: ${e.message}`);
        body = { error: e.message };
      }
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  })
  .listen(8080, async () => {
    for (let i = 0; ; i++) {
      try {
        await setup();
        console.log('쇼핑몰 API 준비 완료: http://localhost:8080');
        return;
      } catch (e) {
        if (i > 30) throw e;
        await new Promise((r) => setTimeout(r, 1000)); // DB 가 뜰 때까지 대기
      }
    }
  });
