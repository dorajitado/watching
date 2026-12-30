// 가상 서버 안에서 사용자와 결제사를 흉내 낸다. (모니터링 대상이 아니라 볼거리를 만드는 도구)
//  - 가짜 결제사: 8081 포트. 60~250ms 뒤 승인, 2%는 장애(500)
//  - 가짜 사용자: 쇼핑몰 API(8080)에 초당 6~10건 요청
const http = require('node:http');

const rand = (a, b) => a + Math.random() * (b - a);
const pick = (list) => list[Math.floor(Math.random() * list.length)];

http
  .createServer((req, res) => {
    req.resume();
    setTimeout(() => {
      res.writeHead(Math.random() < 0.02 ? 500 : 200, { 'content-type': 'application/json' });
      res.end('{"approved":true}');
    }, rand(60, 250));
  })
  .listen(8081);

const API = 'http://127.0.0.1:8080';
// 웹 서버의 접속 로그처럼 파일에도 한 줄씩 남긴다 (서버 에이전트가 이 파일을 읽어 수집 서버로 보낸다)
const fs = require('node:fs');
try { fs.mkdirSync('/var/log/shop', { recursive: true }); } catch {}
const access = (line) => fs.appendFile('/var/log/shop/access.log', line + '\n', () => {});
const hit = (method, path) => {
  const t0 = Date.now();
  return fetch(API + path, { method })
    .then((r) => { access(`${new Date().toISOString()} ${r.status >= 500 ? 'ERROR' : r.status >= 400 ? 'WARN' : 'INFO'} ${method} ${path} ${r.status} ${Date.now() - t0}ms`); return r.arrayBuffer(); })
    .catch((e) => access(`${new Date().toISOString()} ERROR ${method} ${path} 연결 실패: ${e.message}`));
};

function one() {
  const r = Math.random();
  if (r < 0.08) return hit('GET', `/points?member=${1 + Math.floor(rand(0, 100))}`);
  if (r < 0.1) return hit('POST', `/points?member=${1 + Math.floor(rand(0, 100))}`);
  if (r < 0.16) return hit('GET', '/shipping');
  if (r < 0.34) return hit('GET', `/products?category=${encodeURIComponent(pick(['의류', '신발', '가방', '캠핑']))}`);
  if (r < 0.7) return hit('GET', `/products/${1 + Math.floor(rand(0, 200))}`);
  if (r < 0.82) return hit('GET', `/search?q=${encodeURIComponent(pick(['텐트', '배낭', '품질', '배송', '랜턴']))}`);
  // 주문의 절반은 인기 상품 3개에 몰린다 → 같은 재고 행을 두고 잠금 대기가 생긴다
  if (r < 0.95) return hit('POST', `/orders?product=${Math.random() < 0.5 ? 1 + Math.floor(rand(0, 3)) : 1 + Math.floor(rand(0, 200))}&qty=${1 + Math.floor(rand(0, 3))}`);
  if (r < 0.985) return hit('GET', '/reports/sales');
  return hit('GET', '/coupons');
}

(function loop() {
  one();
  setTimeout(loop, rand(100, 170));
})();
