// 쿠폰 계산 (원본 코드). 배포할 때 build-min.js 가 한 줄로 압축해 static/shop.min.js 로 만든다.
// 브라우저에는 압축된 파일만 나가고, 이 파일과 소스맵(.map)은 수집 서버에만 올린다.
var RATES = { WELCOME: 0.1, VIP: 0.2 };

function findRate(code) {
  var rate = RATES[code];
  if (rate === undefined) throw new Error('쓸 수 없는 쿠폰입니다: ' + code);
  return rate;
}

function sumItems(cart) {
  var total = 0;
  for (var i = 0; i < cart.items.length; i++) total += cart.items[i].price;
  return total;
}

function applyCoupon(code, cart) {
  var rate = findRate(code);
  var total = sumItems(cart);
  return Math.round(total * (1 - rate));
}

window.ShopCoupon = { apply: applyCoupon };
