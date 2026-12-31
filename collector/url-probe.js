// 주소를 한 번 열어 보고, 시간이 어디에 들었는지 나누어 잰다.
// ph: [주소 찾기(DNS), 연결(TCP), 보안 연결(TLS), 첫 응답 기다림, 내용 받기] (ms). 다른 주소로 넘어가면(3xx) 넘어간 곳의 것까지 더한다.
// 사람이 처음 들어올 때와 같게, 매번 새로 연결한다.
const http = require('node:http'), https = require('node:https'), net = require('node:net'), zlib = require('node:zlib');

const LIMIT = 8000, MAX_BODY = 5e6;
const STAGE = ['주소를 찾다가(DNS)', '연결을 맺다가', '보안 연결(TLS)을 맺다가', '첫 응답을 기다리다가', '내용을 받다가'];
const WHY = {
  ENOTFOUND: '주소를 찾을 수 없습니다', EAI_AGAIN: '이름 서버(DNS)가 답하지 않습니다', ECONNREFUSED: '포트가 닫혀 있습니다', EHOSTUNREACH: '서버에 닿지 않습니다', ENETUNREACH: '서버에 닿지 않습니다', ETIMEDOUT: '연결되지 않습니다(시간 초과)',
  ECONNRESET: '서버가 연결을 끊었습니다', EPROTO: '보안 연결(TLS) 방식이 맞지 않습니다', CERT_HAS_EXPIRED: '인증서가 만료됐습니다', CERT_NOT_YET_VALID: '인증서가 아직 유효하지 않습니다', DEPTH_ZERO_SELF_SIGNED_CERT: '자체 서명한 인증서입니다', SELF_SIGNED_CERT_IN_CHAIN: '자체 서명한 인증서입니다',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: '인증서를 확인할 수 없습니다(중간 인증서가 빠짐)', UNABLE_TO_GET_ISSUER_CERT_LOCALLY: '인증서를 확인할 수 없습니다(중간 인증서가 빠짐)', ERR_TLS_CERT_ALTNAME_INVALID: '인증서가 이 주소의 것이 아닙니다',
};
const say = (e) => { const c = e.code || (e.errors && e.errors[0] && e.errors[0].code); return WHY[c] ? `${WHY[c]} (${c})` : c || e.message || '알 수 없는 오류'; };

function open(url, left, ph, at) {
  return new Promise((resolve, reject) => {
    const x = new URL(url), tls = x.protocol === 'https:';
    if (x.username || x.password) return reject(new Error('주소에 아이디 · 비밀번호를 넣을 수 없습니다'));
    let mark = performance.now(), stage = net.isIP(x.hostname.replace(/^\[|\]$/g, '')) ? 1 : 0, over = false;
    at.stage = stage;
    const step = (to) => { if (to <= stage) return; const now = performance.now(); ph[stage] += now - mark; mark = now; at.stage = stage = to; }; // 그 단계에 든 시간을 적고 다음으로
    const req = (tls ? https : http).get(x, { agent: false, headers: { 'user-agent': 'Watching-URL-Check', accept: '*/*', 'accept-encoding': 'gzip, deflate, br', connection: 'close' } });
    const timer = setTimeout(() => { over = true; req.destroy(new Error('timeout')); }, Math.max(1, left()));
    const end = (f, v) => { clearTimeout(timer); if (v instanceof Error) { ph[stage] += performance.now() - mark; if (over) v = Object.assign(new Error(`시간 초과(${LIMIT / 1000}초) — ${STAGE[stage]} 멈췄습니다`), { late: true }); } f(v); };
    req.on('socket', (s) => { s.once('lookup', () => step(1)); s.once('connect', () => step(tls ? 2 : 3)); if (tls) s.once('secureConnect', () => step(3)); });
    req.on('error', (e) => end(reject, e));
    req.on('response', (r) => {
      step(4);
      at.status = r.statusCode;
      const next = r.statusCode >= 300 && r.statusCode < 400 && r.headers.location;
      if (next || /text\/event-stream|multipart\/x-mixed-replace/i.test(r.headers['content-type'] || '')) { req.on('error', () => {}); r.destroy(); return end(resolve, { status: r.statusCode, next: next && new URL(next, x).href, text: '', size: 0 }); } // 끝나지 않는 응답은 머리글까지만
      const parts = []; let size = 0, done = false;
      const fin = () => {
        if (done) return; done = true;
        ph[4] += performance.now() - mark;
        const raw = Buffer.concat(parts), how = String(r.headers['content-encoding'] || '').toLowerCase(), opt = { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: MAX_BODY * 4 };
        let text = '';
        try { text = (how === 'gzip' || how === 'x-gzip' ? zlib.gunzipSync(raw, opt) : how === 'deflate' ? zlib.inflateSync(raw, opt) : how === 'br' ? zlib.brotliDecompressSync(raw, { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH, maxOutputLength: MAX_BODY * 4 }) : raw).toString(); } catch { return end(reject, Object.assign(new Error('압축된 내용이 깨져 있습니다'), { broken: true })); }
        clearTimeout(timer); resolve({ status: r.statusCode, text, size });
      };
      r.on('data', (c) => { parts.push(c); size += c.length; if (size > MAX_BODY) { req.on('error', () => {}); fin(); r.destroy(); } });
      r.on('end', () => (r.complete ? fin() : null));
      const cut = () => { if (done) return; done = true; end(reject, over ? new Error('timeout') : Object.assign(new Error('내용을 받는 도중에 끊겼습니다'), { broken: true })); };
      r.on('error', cut); r.on('close', () => { if (!r.complete) cut(); });
    });
  });
}

async function probe(u) {
  const t0 = performance.now(), ph = [0, 0, 0, 0, 0], at = { stage: 0, status: 0 }, left = () => LIMIT - (performance.now() - t0);
  const out = (o) => ({ t: Date.now(), ms: Math.round(performance.now() - t0), status: 0, ...o, ph: ph.map((v) => +v.toFixed(1)) });
  let url = u.url, hops = 0;
  try {
    for (;;) {
      const r = await open(url, left, ph, at);
      if (r.next) { if (++hops > 10) return out({ status: r.status, ok: false, error: '다른 주소로 넘기기를 되풀이합니다(10번 넘음)', hops }); if (!/^https?:/i.test(r.next)) return out({ status: r.status, ok: false, error: `열 수 없는 주소로 넘깁니다 (${r.next.slice(0, 80)})`, hops }); url = r.next; continue; }
      const c = out({ status: r.status, ok: r.status < 400, size: r.size, ...(hops ? { hops, to: url.split('?')[0].slice(0, 200) } : {}) });
      if (!c.ok) c.error = `HTTP ${r.status}`;
      else if (u.expect && !r.text.includes(u.expect)) { c.ok = false; c.error = `내용이 다릅니다 ("${u.expect.slice(0, 40)}" 이(가) 없음)`; }
      else if (u.slow && c.ms >= u.slow) c.slow = true;
      return c;
    }
  } catch (e) {
    const got = at.stage === 4 && at.status > 0 && at.status < 400;
    return out({ status: 0, ok: false, error: got && e.late ? '내용을 8초 안에 다 받지 못했습니다' : e.late || e.broken ? e.message : say(e), ...(hops ? { hops } : {}) });
  }
}

// 포트가 열려 있는지: 연결이 맺어지면 바로 끊는다 (아무것도 보내지 않는다)
function knock(u) {
  return new Promise((resolve) => {
    const m = /^tcp:\/\/\[?([^\]]+?)\]?:(\d+)$/i.exec(u.url), t0 = performance.now();
    let found = net.isIP(m[1]) ? 0 : null;
    const sock = net.connect({ host: m[1], port: Number(m[2]) });
    const end = (error) => {
      sock.destroy();
      const all = performance.now() - t0, ms = Math.round(all), dns = found == null ? all : found;
      resolve({ t: Date.now(), ms, status: 0, ok: !error, ...(error ? { error } : u.slow && ms >= u.slow ? { slow: true } : {}), ph: [dns, all - dns, 0, 0, 0].map((v) => +v.toFixed(1)) });
    };
    sock.setTimeout(LIMIT, () => end(`시간 초과(${LIMIT / 1000}초) — ${STAGE[found == null ? 0 : 1]} 멈췄습니다`));
    sock.once('lookup', () => { if (found == null) found = performance.now() - t0; });
    sock.once('connect', () => end(''));
    sock.once('error', (e) => end(say(e)));
  });
}

module.exports = { probe: (u) => (/^tcp:/i.test(u.url) ? knock(u) : probe(u)) };
