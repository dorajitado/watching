// 이중화하는 두 수집 서버 사이의 통신과 설정 파일(저장 폴더의 ha.json).
// 주고받는 내용에는 저장 파일 전체가 들어가므로, HTTPS 를 켜지 않았어도 짝을 맺을 때 나눈 비밀 값으로 모두 암호화하고 서로를 확인한다.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const v8 = require('node:v8');
const crypto = require('node:crypto');

const DIR = process.env.WATCHING_DATA || path.join(__dirname, 'data');
const FILE = path.join(DIR, 'ha.json');

// ha.json: { id, role: active|standby, epoch, secret, peer: { id, url }, me }
function load() {
  try { const c = JSON.parse(fs.readFileSync(FILE, 'utf8')); return c && c.secret && c.peer && c.peer.url ? c : null; } catch { return null; }
}
function save(conf) {
  if (!conf) { try { fs.rmSync(FILE, { force: true }); } catch { /* 없으면 그만 */ } return; }
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(conf, null, 2), { mode: 0o600 });
  fs.renameSync(FILE + '.tmp', FILE);
}

const keyOf = (secret) => Buffer.from(crypto.hkdfSync('sha256', String(secret), 'watching-ha', 'v1', 32));
function seal(secret, obj, aad) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', keyOf(secret), iv);
  c.setAAD(Buffer.from(aad));
  const body = Buffer.concat([c.update(v8.serialize(obj)), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
function unseal(secret, buf, aad) { // 비밀 값이 다르거나 내용이 바뀌었으면 예외
  const d = crypto.createDecipheriv('aes-256-gcm', keyOf(secret), buf.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(buf.subarray(12, 28));
  return v8.deserialize(Buffer.concat([d.update(buf.subarray(28)), d.final()]));
}

// 두 서버의 프로그램이 같은 버전인지 견줄 값
let code = '';
function codeId() {
  if (!code) {
    const h = crypto.createHash('sha1');
    for (const f of fs.readdirSync(__dirname).filter((x) => x.endsWith('.js')).sort()) h.update(f).update(fs.readFileSync(path.join(__dirname, f), 'utf8').replace(/\r\n/g, '\n'));
    code = h.digest('hex').slice(0, 12);
  }
  return code;
}

const agents = { 'http:': new http.Agent({ keepAlive: true }), 'https:': new https.Agent({ keepAlive: true, rejectUnauthorized: false }) }; // 인증서 대신 비밀 값으로 상대를 확인한다
function send(url, p, buf, { headers = {}, timeout = 5000 } = {}) {
  return new Promise((ok, no) => {
    const u = new URL(p, url), req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', agent: agents[u.protocol], timeout, headers: { 'content-type': 'application/octet-stream', 'content-length': buf.length, ...headers } }, ok);
    req.on('timeout', () => req.destroy(new Error('응답이 없습니다')));
    req.on('error', no);
    req.end(buf);
  });
}
const collect = (stream, max = 200e6) => new Promise((ok, no) => {
  const list = []; let n = 0;
  stream.on('data', (d) => { n += d.length; if (n > max) stream.destroy(new Error('너무 큽니다')); else list.push(d); });
  stream.on('end', () => ok(Buffer.concat(list)));
  stream.on('error', no); stream.on('close', () => no(new Error('연결이 끊겼습니다')));
});
// 짝에게 묻는다. 답은 이 물음에 대한 것인지 nonce 로 확인한다. stream 이면 답을 읽지 않고 그대로 돌려준다
async function rpc(conf, msg, opt = {}) {
  const nonce = crypto.randomBytes(12).toString('hex');
  const res = await send(conf.peer.url, '/ha/rpc', seal(conf.secret, { ...msg, from: conf.id, nonce }, 'ask'), opt);
  if (res.statusCode !== 200) { res.resume(); throw Object.assign(new Error(res.statusCode === 403 ? '짝으로 인정하지 않습니다' : `HTTP ${res.statusCode}`), { status: res.statusCode }); }
  if (opt.stream) return { res, nonce };
  return unseal(conf.secret, await collect(res), 'answer:' + nonce);
}
// 받은 물음을 처리한다. handle(msg) 이 돌려준 것을 암호화해 답한다 (undefined 면 스스로 답한 것)
async function answer(conf, req, res, handle) {
  let msg;
  try { msg = unseal(conf.secret, await collect(req, 1e6), 'ask'); } catch { return void res.writeHead(403).end(); }
  try {
    const out = await handle(msg);
    if (out !== undefined) { const b = seal(conf.secret, out, 'answer:' + msg.nonce); res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': b.length }); res.end(b); }
  } catch (e) { console.error('[이중화] 짝의 요청을 처리하지 못했습니다: ' + e.message); if (!res.headersSent) res.writeHead(500); res.end(); }
}

// 저장 파일 전체를 흘려보내고 받는다: 압축 → 암호화, 맨 끝에 확인 값(16바이트)
function sendFile(conf, file, nonce, res, done) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', keyOf(conf.secret), iv), gz = require('node:zlib').createGzip({ level: 1 });
  c.setAAD(Buffer.from('file:' + nonce));
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-size': String(fs.statSync(file).size) });
  res.write(iv);
  const src = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  const fail = () => { src.destroy(); res.destroy(); done(); };
  src.on('error', fail); gz.on('error', fail); res.on('error', fail);
  res.on('close', () => { src.destroy(); done(); });
  src.pipe(gz).pipe(c).pipe(res, { end: false });
  c.on('end', () => res.end(c.getAuthTag()));
}
function receiveFile(conf, { res, nonce }, dest, progress) {
  return new Promise((ok, no) => {
    const total = Number(res.headers['x-size']) || 0, out = fs.createWriteStream(dest), gun = require('node:zlib').createGunzip();
    let head = Buffer.alloc(0), tail = Buffer.alloc(0), d = null, n = 0, over = false;
    const fail = (e) => { if (over) return; over = true; res.destroy(); gun.destroy(); out.destroy(); no(e); };
    gun.on('data', (b) => { n += b.length; progress(n, total); });
    gun.on('error', fail); out.on('error', fail); res.on('error', fail);
    res.on('close', () => { if (!res.complete) fail(new Error('받는 도중에 끊겼습니다')); });
    res.setTimeout(30000, () => fail(new Error('받는 도중에 멈췄습니다')));
    gun.pipe(out);
    res.on('data', (b) => {
      if (!d) {
        head = Buffer.concat([head, b]);
        if (head.length < 12) return;
        d = crypto.createDecipheriv('aes-256-gcm', keyOf(conf.secret), head.subarray(0, 12));
        d.setAAD(Buffer.from('file:' + nonce));
        b = head.subarray(12);
      }
      tail = Buffer.concat([tail, b]); // 마지막 16바이트는 확인 값이라 남겨 둔다
      if (tail.length > 16) { const now = tail.subarray(0, tail.length - 16); tail = Buffer.from(tail.subarray(tail.length - 16)); if (!gun.write(d.update(now))) { res.pause(); gun.once('drain', () => res.resume()); } }
    });
    res.on('end', () => { if (over) return; try { d.setAuthTag(tail); gun.end(d.final()); } catch { fail(new Error('받은 파일이 온전하지 않습니다')); } });
    out.on('finish', () => { if (!over) { over = true; ok(n); } });
  });
}
module.exports = { FILE, DIR, load, save, seal, unseal, rpc, answer, send, collect, sendFile, receiveFile, codeId };
