// 알림을 밖으로 보내는 두 가지 방법: 웹훅과 메일(SMTP).
const { oneLine, mailAddrs } = require('../core/clean');

const { isSlack, slackMessage, slackError } = require('./slack');

// 알림 전송. Slack 주소면 Slack 에 맞춘 글로, 그 밖의 주소에는 한 줄짜리 글로 보낸다 ({"text": "..."})
// Slack 은 웹훅 하나에 1초 한 건쯤만 받는다. 알림이 몰리면 간격을 두고 차례로 보낸다 (넘치면 429 로 버려진다)
const SLACK_GAP = 1100;
const nextAt = new Map(); // 주소 → 다음에 보내도 되는 때
async function slackTurn(url) {
  const now = Date.now(), at = Math.max(now, nextAt.get(url) || 0);
  nextAt.set(url, at + SLACK_GAP);
  if (nextAt.size > 50) for (const [k, v] of nextAt) if (v < now) nextAt.delete(k);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

// Slack 은 틀린 주소를 안내 페이지로 넘긴다. 따라가면 200 이 와서 성공으로 보이므로 따라가지 않는다
async function sendWebhook(url, text, msg) {
  const slack = isSlack(url);
  if (slack && !(msg && msg.test)) await slackTurn(url);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(slack && msg ? slackMessage(msg) : { text }), redirect: slack ? 'manual' : 'follow', signal: AbortSignal.timeout(5000) });
    const out = { t: Date.now(), ok: r.ok, status: r.status };
    if (slack && !r.ok) out.error = slackError(r.status, await r.text().catch(() => ''));
    return out;
  } catch (e) {
    return { t: Date.now(), ok: false, error: e.name === 'TimeoutError' ? '시간 초과(5초)' : (e.cause && e.cause.code) || e.message };
  }
}

// 메일: 외부 라이브러리 없이 SMTP 로 직접 보낸다 (STARTTLS · TLS · 암호화 없음, 로그인은 AUTH LOGIN)
const net = require('node:net');
const tls = require('node:tls');

// html 을 주면 "일반 글 + HTML" 두 벌을 함께 보낸다 (HTML을 못 여는 메일 프로그램은 일반 글을 보여 준다)
function sendMail(m, subject, text, html) {
  return new Promise((resolve) => {
    const to = mailAddrs(m.to);
    const from = mailAddrs(m.from)[0] || mailAddrs(m.user)[0];
    if (!m.host) return resolve({ t: Date.now(), ok: false, error: '메일 서버 주소가 없습니다' });
    if (!from) return resolve({ t: Date.now(), ok: false, error: '보내는 주소가 올바르지 않습니다' });
    if (!to.length) return resolve({ t: Date.now(), ok: false, error: '받는 주소가 올바르지 않습니다' });
    let sock;
    let buf = '';
    let waiter = null;
    let done = false;
    const refused = [];
    const finish = (ok, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve({ t: Date.now(), ok, error, ...(ok && refused.length ? { refused: refused.join(', ').slice(0, 300) } : {}) });
    };
    const timer = setTimeout(() => finish(false, '시간 초과(15초)'), 15000);
    const onData = (d) => {
      buf += d;
      // 응답의 마지막 줄은 "숫자3자리 + 공백"으로 시작한다
      const lines = buf.split('\r\n');
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          const reply = lines.slice(0, i + 1).join('\n');
          buf = lines.slice(i + 1).join('\r\n');
          const w = waiter;
          waiter = null;
          if (w) w(reply);
          return;
        }
      }
    };
    const wire = (so) => { sock = so; so.setEncoding('utf8'); so.on('data', onData); so.on('error', (e) => finish(false, e.code || e.message)); so.on('close', () => finish(false, '연결이 끊겼습니다')); };
    const read = () => new Promise((r) => { waiter = r; });
    const cmd = async (line, expect) => {
      if (line != null) sock.write(line + '\r\n');
      const reply = await read();
      if (!reply.startsWith(String(expect))) throw new Error(reply.split('\n').pop().slice(0, 200));
      return reply;
    };
    const b64 = (v) => Buffer.from(String(v), 'utf8').toString('base64');
    const run = async () => {
      await cmd(null, 220);
      let hello = await cmd('EHLO watching', 250);
      if (m.secure === 'starttls') {
        if (!/STARTTLS/i.test(hello)) throw new Error('이 서버는 STARTTLS 를 지원하지 않습니다');
        await cmd('STARTTLS', 220);
        const plain = sock;
        plain.removeAllListeners('data');
        plain.removeAllListeners('close');
        await new Promise((ok, no) => { const sec = tls.connect({ socket: plain, servername: m.host }, ok); sec.once('error', no); wire(sec); });
        hello = await cmd('EHLO watching', 250);
      }
      if (m.user) {
        if (m.secure === 'none' && !['127.0.0.1', 'localhost', '::1'].includes(m.host)) throw new Error('암호화 없이는 비밀번호를 보내지 않습니다 (보안 방식을 바꾸세요)');
        await cmd('AUTH LOGIN', 334);
        await cmd(b64(m.user), 334);
        // 구글 앱 비밀번호는 "abcd efgh ijkl mnop"처럼 띄어서 보여 주므로, 그대로 붙여 넣어도 되게 공백을 뺀다
        const pass = /(gmail|google)\./i.test(m.host) ? String(m.pass).replace(/\s+/g, '') : m.pass;
        try {
          await cmd(b64(pass), 235);
        } catch (e) {
          throw new Error(/^535/.test(e.message) ? `메일 서버가 계정 또는 비밀번호를 거부했습니다${/(gmail|google)\./i.test(m.host) ? ' — Gmail은 평소 비밀번호가 아니라 16자리 "앱 비밀번호"를 넣어야 합니다' : ''} (${e.message.slice(0, 40)})` : e.message);
        }
      }
      await cmd(`MAIL FROM:<${from}>`, 250);
      // 받는 사람 가운데 한 명의 주소가 틀려도 나머지에게는 보낸다
      const good = [];
      for (const a of to) { try { await cmd(`RCPT TO:<${a}>`, 25); good.push(a); } catch (e) { refused.push(`${a} (${e.message})`); } }
      if (!good.length) throw new Error(`받는 주소를 모두 거부했습니다: ${refused.join(', ').slice(0, 300)}`);
      await cmd('DATA', 354);
      const part = (type, v) => [`Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', b64(v).replace(/(.{76})/g, '$1\r\n')].join('\r\n');
      const bound = 'watching-' + Date.now().toString(36) + Math.random().toString(36).slice(2);
      const head = [`From: Watching <${from}>`, `To: ${to.join(', ')}`, `Subject: =?UTF-8?B?${b64(oneLine(subject, 150))}?=`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0'];
      const msg = html
        ? [...head, `Content-Type: multipart/alternative; boundary="${bound}"`, '', `--${bound}`, part('text/plain', text), `--${bound}`, part('text/html', html), `--${bound}--`].join('\r\n')
        : [...head, part('text/plain', text)].join('\r\n');
      await cmd(msg + '\r\n.', 250);
      sock.write('QUIT\r\n');
      finish(true);
    };
    try {
      wire(m.secure === 'tls' ? tls.connect({ host: m.host, port: m.port, servername: m.host }) : net.connect({ host: m.host, port: m.port }));
    } catch (e) {
      return finish(false, e.message);
    }
    run().catch((e) => finish(false, e.message));
  });
}

module.exports = { sendWebhook, sendMail };
