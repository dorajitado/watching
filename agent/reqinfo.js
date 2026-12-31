'use strict';
// 요청 정보: 들어온 요청의 실제 주소 · 넘어온 값 · 헤더 · 응답 코드를 요청 기록에 함께 남긴다.
// 비밀번호 · 토큰 · 쿠키처럼 남기면 안 되는 값은 애플리케이션 안에서 가린 뒤에 보낸다 (수집 서버도 한 번 더 가린다).
//
//   WATCHING_HTTP_DETAIL=0   요청 정보를 남기지 않는다
//   WATCHING_HTTP_BODY=1     보낸 본문(폼 · JSON)의 값도 남긴다. 개인정보가 들어 있기 쉬워 기본은 끔
//   WATCHING_HTTP_MASK=a,b   더 가릴 값의 이름
const ON = process.env.WATCHING_HTTP_DETAIL !== '0';
const BODY = process.env.WATCHING_HTTP_BODY === '1';
const MASK = '***';
const MORE = String(process.env.WATCHING_HTTP_MASK || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
// 이름만 보고 가리는 값 (대소문자 · _ · - 는 따지지 않는다)
const SECRET = /(?<!com|by|tres|sur)pass$|passphrase|passcode|pw$|pwd|passwd|password|secret|token|credential|authoriz|^auth$|authkey|api-?key|access-?key|private-?key|signature|^sig$|session|^sid$|cookie|csrf|xsrf|jwt|bearer|otp|^pin$|pincode|cvc|cvv|card-?(?:no|num)|account-?(?:no|num)|ssn|jumin|resident|주민|비밀번호|비번|카드번호|계좌/i;
const PERSON = /e-?mail|phone|mobile|^tel$|birth|이메일|전화|휴대폰|생년월일/i;
// 같은 이름 · 같은 헤더가 요청마다 되풀이되므로 답을 기억해 둔다 (끝없이 쌓이지 않게 가득 차면 비운다)
const memo = (max, long, f) => { const m = new Map(); return (s) => { if (s.length > long) return f(s); let v = m.get(s); if (v === undefined) { v = f(s); if (m.size >= max) m.clear(); m.set(s, v); } return v; }; };
const secretOf = memo(2000, 64, (s) => { const flat = s.replace(/[_.\[\]]/g, '-'); return SECRET.test(flat) || SECRET.test(flat.replace(/-/g, '')) || PERSON.test(flat) || MORE.includes(s.toLowerCase()); });
const isSecret = (k) => { const s = String(k); return s !== '' && secretOf(s); };
// 이름과 상관없이 모양만 보고 가리는 값: 이메일 · 주민등록번호 · 카드번호 · 휴대폰 번호 · JWT
const MAYBE = /eyJ|@|%40|\d{6}|\d{4}[- ]\d{4}|01\d[- ]?\d/; // 아래 다섯 가지 가운데 하나라도 들어 있을 수 있는 글인가
const maskText = (v) => { const s = String(v).slice(0, 8000); return MAYBE.test(s) ? maskAll(s) : s; };
const maskAll = (s) => s
  .replace(/eyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, MASK)
  .replace(/[\w.+-]{1,64}(?:@|%40)[\w-]{1,63}(?:\.[\w-]{2,63}){1,4}/gi, MASK)
  .replace(/(?<!\d)\d{6}-[1-8]\d{6}(?!\d)/g, MASK)
  .replace(/(?<!\d)(?:\d{4}[- ]){3}\d{3,4}(?!\d)|(?<!\d)\d{15,16}(?!\d)/g, MASK)
  .replace(/(?<!\d)01[016789][- ]?\d{3,4}[- ]?\d{4}(?!\d)/g, MASK);
const plain = (s) => { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; } };

// 주소 속의 비밀: /reset-password/8f3a… 처럼 비밀을 뜻하는 칸 바로 뒤에 오는, 숫자가 섞인 긴 글
const maskPath = (p) => { const s = p.split('/'); return s.map((x, i) => (i && x.length >= 8 && /\d/.test(x) && isSecret(s[i - 1]) ? MASK : x)).join('/'); };
// a=1&token=xyz → a=1&token=***
function maskQuery(q) {
  return String(q).split('&').slice(0, 100).map((kv) => {
    const i = kv.indexOf('=');
    if (i < 0) return maskText(kv);
    return isSecret(plain(kv.slice(0, i))) ? `${kv.slice(0, i)}=${MASK}` : `${kv.slice(0, i)}=${maskText(kv.slice(i + 1))}`;
  }).join('&');
}
function maskUrl(u) {
  let s = String(u || '').slice(0, 8000);
  const h = s.indexOf('#');
  if (h >= 0) s = s.slice(0, h);
  s = s.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i, '$1'); // https://아이디:비밀번호@… 의 앞부분
  const q = s.indexOf('?');
  return (q < 0 ? maskText(maskPath(s)) : `${maskText(maskPath(s.slice(0, q)))}?${maskQuery(s.slice(q + 1))}`).slice(0, 2000);
}
// 본문의 값: 이름이 비밀이면 통째로, 아니면 글자 속의 것만 가린다
function maskValue(v, depth = 0) {
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return maskText(v.length > 500 ? `${v.slice(0, 500)}…` : v);
  if (typeof v !== 'object') return undefined;
  if (Buffer.isBuffer(v)) return `(${v.length}바이트)`;
  if (depth > 5) return '…';
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => maskValue(x, depth + 1));
  const o = {};
  for (const k of Object.keys(v).slice(0, 100)) o[k] = isSecret(k) ? MASK : maskValue(v[k], depth + 1);
  return o;
}

// 헤더는 이유를 찾는 데 쓰이는 것만 남긴다. authorization 과 cookie 는 "있었다"는 것만 알 수 있게 가려서 남긴다
const KEEP = ['host', 'user-agent', 'referer', 'origin', 'content-type', 'content-length', 'accept', 'accept-language', 'accept-encoding', 'x-requested-with', 'x-request-id', 'x-correlation-id', 'x-forwarded-proto', 'x-forwarded-host', 'if-none-match', 'range', 'cache-control'];
const HIDE = ['authorization', 'cookie', 'x-api-key'];
const urlHead = memo(500, 300, (s) => maskUrl(s).slice(0, 500)), textHead = memo(500, 300, (s) => maskText(s).slice(0, 500));
function headersOf(h) {
  const o = {};
  for (const k of KEEP) if (h[k] != null && h[k] !== '') o[k] = (k === 'referer' || k === 'origin' ? urlHead : textHead)(String(h[k]));
  for (const k of HIDE) if (h[k]) o[k] = MASK;
  return o;
}

// 보낸 본문을 글로 (WATCHING_HTTP_BODY=1). 형식을 아는 것만, 값을 가려서
const BODY_MAX = 65536;
function bodyText(type, buf, size) {
  type = String(type || '').toLowerCase();
  if (!size) return undefined;
  if (size > buf.length) return `(${size.toLocaleString()}바이트 · 커서 값은 남기지 않습니다)`;
  if (/[/+]json/.test(type)) { try { const s = JSON.stringify(maskValue(JSON.parse(buf.toString('utf8')))); return s.length > 4000 ? `${s.slice(0, 4000)}…` : s; } catch { return `(${size.toLocaleString()}바이트 · JSON 으로 읽을 수 없습니다)`; } }
  if (type.includes('x-www-form-urlencoded')) return maskQuery(buf.toString('utf8')).slice(0, 4000);
  return `(${size.toLocaleString()}바이트${type ? ` · ${type.split(';')[0].slice(0, 60)}` : ''})`;
}
// 요청이 들어왔을 때: 주소를 적어 두고(애플리케이션이 req.url 을 바꿀 수 있다), 본문을 남기기로 했으면 지나가는 것을 함께 받아 둔다.
// 'data' 를 듣기 시작하면 애플리케이션이 받을 준비를 하기 전에 본문이 흘러가 버리므로, 쌓이는 자리(push)에서 베낀다
const KEPT = Symbol('watching.body');
function begin(req) {
  if (!ON) return null;
  if (BODY && typeof req.push === 'function') {
    const kept = (req[KEPT] = { list: [], len: 0, size: 0 }), push = req.push;
    req.push = function (chunk, enc) {
      try { if (chunk != null) { const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc); kept.size += b.length; if (kept.size <= BODY_MAX) { kept.list.push(Buffer.from(b)); kept.len += b.length; } } } catch { /* 본문은 그대로 간다 */ }
      return push.apply(this, arguments);
    };
  }
  return { url: req.url };
}
const SENT = { type: /^content-type:[ \t]*(.*?)\r?$/im, len: /^content-length:[ \t]*(.*?)\r?$/im, to: /^location:[ \t]*(.*?)\r?$/im };
// 끝났을 때. 가리는 일은 여기서 한다
function finish(req, res, was) {
  if (!ON || !was) return undefined;
  try {
    const h = req.headers || {};
    const o = { m: String(req.method || 'GET').slice(0, 16), url: maskUrl(was.url), st: res.headersSent ? res.statusCode : undefined, h: headersOf(h) };
    // writeHead(200, { … }) 로 준 헤더는 getHeader 로 읽을 수 없다: 실제로 내보낸 글에서 찾는다
    const sent = typeof res._header === 'string' ? res._header.slice(0, 16384) : '', head = (n, re) => { const v = (re.exec(sent) || [])[1]; return v !== undefined ? v : res.headersSent ? undefined : res.getHeader(n); };
    const type = head('content-type', SENT.type), len = head('content-length', SENT.len), to = head('location', SENT.to);
    if (type) o.rt = String(type).slice(0, 120);
    if (len != null && Number.isFinite(Number(len))) o.rl = Number(len);
    if (to) o.to = maskUrl(to);
    if (req.route && typeof req.route.path === 'string') o.route = `${req.baseUrl || ''}${req.route.path}`.slice(0, 300); // Express 가 고른 경로
    if (!res.writableEnded) o.cut = true; // 답을 받기 전에 부른 쪽이 연결을 끊었다
    const k = req[KEPT];
    if (k) { o.body = bodyText(h['content-type'], Buffer.concat(k.list), k.size); req[KEPT] = null; }
    return o;
  } catch { return undefined; }
}

module.exports = { maskAll, ON, BODY, MASK, KEEP, HIDE, begin, bodyText, isSecret, maskText, maskUrl, maskQuery, maskValue, headersOf, finish };
