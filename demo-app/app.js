// 데모 앱: 트레이서를 붙여 볼 대상이 되는 작은 쇼핑몰 HTTP 서버.
//  - HTTP 요청과 응답시간은 실제이고, DB·결제 API는 지연만 흉내 낸다(시뮬레이션).
//  - 부하 발생기가 스스로 요청을 보내고, 주기적으로 "DB 락 장애"를 재현한다.
const http = require('node:http');
const fs = require('node:fs');
const nodePath = require('node:path');
const { createTracer } = require('../agent/node/tracer');
const reqinfo = require('../agent/node/reqinfo');

const PORT = Number(process.env.DEMO_PORT || 7701);
const tracer = createTracer({ agent: 'demo-shop', collector: process.env.WATCHING_URL || 'http://127.0.0.1:7700' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
// 대부분 빠르고 가끔 느린, 현실적인 지연 분포
const latency = (base, tail = 0.03, tailMul = 8) => base * rand(0.6, 1.4) * (Math.random() < tail ? rand(3, tailMul) : 1);

// ---------- 장애 재현 ----------
// 150초마다 25초 동안 주문 테이블에 락이 걸린 상황을 만든다.
let incident = false;
setInterval(() => {
  incident = true;
  console.log('장애 재현 시작: orders 테이블 락 대기');
  setTimeout(() => {
    incident = false;
    console.log('장애 재현 종료');
  }, 25000);
}, 150000);

// ---------- 흉내 낸 의존 시스템 ----------
const DB = 'shop-db';
const PAY = 'payment-api';

const query = (sql, base, { locked = false } = {}) =>
  tracer.sql(DB, sql, async () => {
    await sleep(latency(base));
    if (locked && incident) await sleep(rand(1500, 6000)); // 락 대기
  });

// 결제는 옆에서 도는 결제 서비스(demo-pay)를 실제로 부른다. 추적 번호(traceparent)를 실어 보내 두 서비스의 기록이 이어지게 한다.
// 결제 서비스가 떠 있지 않으면 예전처럼 지연만 흉내 낸다.
const PAY_URL = process.env.PAY_URL || `http://127.0.0.1:${PORT + 1}`;
const callPayment = () =>
  tracer.api(PAY, 'POST /v1/payments', async (rec) => {
    let res;
    try {
      res = await fetch(`${PAY_URL}/v1/payments`, { method: 'POST', headers: { traceparent: tracer.traceHeader(rec) }, signal: AbortSignal.timeout(15000) });
    } catch {
      await sleep(latency(180, 0.08, 10));
      if (Math.random() < 0.03) throw new Error('결제 승인 시간 초과 (payment-api 504)');
      return;
    }
    rec.status = res.status;
    if (!res.ok) throw new Error(`결제 승인 시간 초과 (payment-api ${res.status})`);
  });

// ---------- 업무 로직 ----------
const routes = {
  '/products': () =>
    tracer.method('ProductService.list', async () => {
      await query('SELECT id, name, price FROM products ORDER BY id LIMIT 20', 12);
    }),

  '/product': () =>
    tracer.method('ProductService.detail', async () => {
      await query('SELECT * FROM products WHERE id = ?', 8);
      await query('SELECT * FROM reviews WHERE product_id = ? LIMIT 10', 15);
    }),

  '/search': () =>
    tracer.method('SearchService.search', async () => {
      // 인덱스를 못 타는 LIKE 검색: 가끔 크게 느려진다
      await query("SELECT * FROM products WHERE name LIKE '%?%'", 60, {});
      if (Math.random() < 0.06) {
        tracer.log('warn', '검색이 인덱스를 타지 못해 전체를 훑습니다 (full scan)');
        await query('SELECT COUNT(*) FROM products /* full scan */', 900);
      }
    }),

  '/cart': () =>
    tracer.method('CartService.view', async () => {
      await query('SELECT * FROM cart_items WHERE user_id = ?', 10);
      await query('SELECT id, price, stock FROM products WHERE id IN (?)', 14);
    }),

  '/order': () =>
    tracer.method('OrderService.place', async () => {
      await query('SELECT stock FROM products WHERE id = ? FOR UPDATE', 12, { locked: true });
      tracer.log('info', `주문 접수: 재고 확인 완료, 결제 승인 요청`);
      try {
        await tracer.method('PaymentClient.approve', callPayment);
      } catch (e) {
        tracer.log('error', `결제 승인 실패: ${e.message}`);
        throw e;
      }
      tracer.log('info', '결제 승인 완료, 주문 저장');
      await query('INSERT INTO orders (user_id, total) VALUES (?, ?)', 18, { locked: true });
      await query('UPDATE products SET stock = stock - 1 WHERE id = ?', 14, { locked: true });
    }),

  '/login': () =>
    tracer.method('AuthService.login', async () => {
      await query('SELECT id, password_hash FROM users WHERE email = ?', 9);
      if (Math.random() < 0.04) {
        tracer.log('warn', '로그인 실패: 비밀번호 불일치');
        throw new Error('인증 실패: 비밀번호 불일치');
      }
      await query('UPDATE users SET last_login = NOW() WHERE id = ?', 7);
    }),
};

// 쇼핑몰 화면 (브라우저 모니터링을 붙여 볼 웹페이지). 수집 서버 주소와 브라우저 키를 채워서 내보낸다.
const COLLECTOR = process.env.WATCHING_URL || 'http://localhost:7700';
const RELEASES = ['1.4.2', '1.5.0']; // 1.5.0 = 쿠폰 계산에 버그가 들어간 "새 배포"
function shopPage(v) {
  const release = RELEASES.includes(v) ? v : RELEASES[0];
  let key = '';
  try { key = JSON.parse(fs.readFileSync(process.env.WATCHING_PROJECT_FILE || nodePath.join(__dirname, '..', 'collector', 'project.json'), 'utf8')).browserKey || ''; } catch {}
  return fs.readFileSync(nodePath.join(__dirname, 'shop.html'), 'utf8').replace('__COLLECTOR__', COLLECTOR.replace('127.0.0.1', 'localhost')).replace('__BROWSER_KEY__', key).replace(/__RELEASE__/g, release);
}

const server = http.createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  // 쇼핑몰 화면이 불러오는 파일 (일부러 조금 느리게 준다: 모니터링의 "오래 걸린 파일"에 나온다)
  if (path.startsWith('/static/')) {
    const files = {
      '/static/banner.svg': [350, 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="60"><rect width="600" height="60" rx="8" fill="#338ced"/><text x="20" y="38" fill="#fff" font-size="20" font-family="sans-serif">연말 할인 · 전 상품 10%</text></svg>'],
      '/static/shop.css': [60, 'text/css', '.banner { display: block; margin: 0 0 14px; max-width: 100%; }'],
      '/static/recommend.js': [140, 'text/javascript', 'window.__recommend = [1, 2, 3];'],
    };
    // 압축된 스크립트 (build-min.js 가 만든다). 소스맵(.map)은 브라우저에 내주지 않고 수집 서버에만 올린다.
    if (path === '/static/shop.min.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(nodePath.join(__dirname, 'static', 'shop.min.js')));
    }
    const f = files[path];
    if (!f) { res.writeHead(404); return res.end(); }
    return setTimeout(() => { res.writeHead(200, { 'content-type': f[1] + '; charset=utf-8', 'cache-control': 'no-store' }); res.end(f[2]); }, f[0] + Math.random() * 80);
  }
  if (path === '/' || path === '/shop' || path.startsWith('/shop/')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(shopPage(new URL(req.url, 'http://localhost').searchParams.get('v')));
  }
  const handler = routes[path];
  if (!handler) return res.writeHead(404).end();
  const was = reqinfo.begin(req);
  tracer
    .transaction(`${req.method} ${path}`, () => {
      res.setHeader('Server-Timing', `watching;desc="${tracer.txId()}"`); // 브라우저 화면의 서버 호출에서 이 요청으로 바로 넘어갈 수 있게 번호를 적어 준다
      return handler().then(() => res.writeHead(200).end('ok'), (e) => { res.writeHead(500).end(e.message); throw e; }); // 답까지 보낸 뒤에 기록을 닫아야 응답 코드가 남는다
    }, req.headers['x-watching-rum'], req.headers.traceparent, { ip: req.socket.remoteAddress, http: () => reqinfo.finish(req, res, was) })
    .catch(() => {});
});

// ---------- 부하 발생기 ----------
const MIX = [
  ['/products', 30],
  ['/product', 28],
  ['/search', 14],
  ['/cart', 12],
  ['/order', 10],
  ['/login', 6],
];
const MIX_TOTAL = MIX.reduce((s, [, w]) => s + w, 0);
function pickRoute() {
  let r = Math.random() * MIX_TOTAL;
  for (const [route, w] of MIX) if ((r -= w) < 0) return route;
  return MIX[0][0];
}

function startLoad() {
  const t0 = Date.now();
  const tick = () => {
    // 초당 12~28건 사이에서 천천히 출렁이는 부하
    const rps = 20 + 8 * Math.sin((Date.now() - t0) / 40000);
    fetch(`http://127.0.0.1:${PORT}${pickRoute()}`).then((r) => r.text()).catch(() => {});
    setTimeout(tick, (1000 / rps) * rand(0.3, 1.7));
  };
  tick();
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`데모 앱 실행: http://localhost:${PORT} (부하 발생기 포함 · 쇼핑몰 화면: http://localhost:${PORT}/shop)`);
  startLoad();
  uploadSourcemaps(0);
});

// 배포 스크립트가 하는 일을 흉내 낸다: 배포 버전마다 소스맵을 수집 서버에 올린다 (프로젝트 키 사용)
function uploadSourcemaps(tries) {
  let key = '', map = '';
  try {
    key = JSON.parse(fs.readFileSync(process.env.WATCHING_PROJECT_FILE || nodePath.join(__dirname, '..', 'collector', 'project.json'), 'utf8')).key || '';
    map = fs.readFileSync(nodePath.join(__dirname, 'static', 'shop.min.js.map'), 'utf8');
  } catch { return; }
  Promise.all(RELEASES.map((rel) => fetch(`${COLLECTOR}/sourcemap?app=demo-shop-web&file=/static/shop.min.js&release=${rel}`, { method: 'POST', headers: { 'x-watching-key': key, 'content-type': 'application/json' }, body: map }).then((r) => { if (!r.ok) throw new Error(String(r.status)); })))
    .then(() => console.log('소스맵을 수집 서버에 올렸습니다 (demo-shop-web · /static/shop.min.js)'))
    .catch(() => { if (tries < 8) setTimeout(() => uploadSourcemaps(tries + 1), 4000); });
}
