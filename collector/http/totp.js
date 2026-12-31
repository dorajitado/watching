// 2단계 인증: 인증 앱(Google Authenticator 등)이 30초마다 보여 주는 6자리 번호를 확인한다 (RFC 6238).
const crypto = require('node:crypto');

const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP = 30000;

const newSecret = () => [...crypto.randomBytes(32)].map((b) => ABC[b & 31]).join(''); // 글자 하나가 5비트, 모두 160비트
function bytesOf(secret) {
  const out = [];
  let acc = 0, bits = 0;
  for (const c of secret) {
    acc = ((acc << 5) | ABC.indexOf(c)) & 0xfff;
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); }
  }
  return Buffer.from(out);
}
function codeAt(secret, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', bytesOf(secret)).update(msg).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}
// 맞으면 그 번호의 순번을, 틀리면 0 을 돌려준다. 시계가 조금 다를 수 있어 앞뒤 30초까지 받고, 한 번 쓴 번호(last 이하)는 다시 받지 않는다.
function verify(secret, code, last = 0, now = Date.now()) {
  const s = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(s)) return 0;
  const at = Math.floor(now / STEP);
  let hit = 0;
  for (const k of [at - 1, at, at + 1]) if (k > last && crypto.timingSafeEqual(Buffer.from(codeAt(secret, k)), Buffer.from(s))) hit = hit || k;
  return hit;
}
const uriOf = (secret, name) => `otpauth://totp/Watching:${encodeURIComponent(name)}?secret=${secret}&issuer=Watching`;

// 복구 코드: 휴대폰을 잃었을 때 번호 대신 한 번씩 쓴다
const newCodes = () => Array.from({ length: 8 }, () => { const s = [...crypto.randomBytes(10)].map((b) => ABC[b & 31]).join(''); return `${s.slice(0, 5)}-${s.slice(5)}`; });
const plainCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z2-7]/g, '');

module.exports = { newSecret, codeAt, verify, uriOf, newCodes, plainCode, STEP };
