// 이 컴퓨터를 예비 수집 서버로 연결한다. 주 서버의 화면(관리 → 수집 서버 → 이중화)에서 만든 명령을 그대로 붙여 넣으면 된다.
//   node collector/join.js <주 서버 주소> <코드> [--url 이 서버의 주소] [--force]
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('./ha/ha-net');

const args = process.argv.slice(2), opt = (k) => { const i = args.indexOf(k); return i < 0 ? '' : args.splice(i, 2)[1] || ''; };
const myUrl = opt('--url').replace(/\/+$/, ''), force = args.includes('--force');
const [url, code] = args.filter((a) => !a.startsWith('--')).map((a) => a.replace(/\/+$/, ''));
const die = (m) => { console.error(m); process.exit(1); };
if (!/^https?:\/\//.test(url || '') || !/^([A-Z2-9]{5}-){3}[A-Z2-9]{5}$/i.test(code || '')) die('사용법: node collector/join.js <주 서버 주소> <코드>\n주 서버의 화면 "관리 → 수집 서버 → 이중화"에서 만든 명령을 그대로 붙여 넣으세요.');
if (myUrl && !/^https?:\/\/[^\s,]+$/.test(myUrl)) die('--url 에는 http:// 또는 https:// 로 시작하는 주소를 적으세요.');

(async () => {
  if (!force && !net.load() && fs.existsSync(path.join(net.DIR, 'watching.db'))) die(`이 컴퓨터에는 이미 수집 서버의 기록이 있습니다 (${path.join(net.DIR, 'watching.db')}).\n예비 서버가 되면 주 서버의 기록으로 바뀝니다. 그래도 괜찮으면 명령 끝에 --force 를 붙이세요. 지금 기록은 watching-before-standby.db 로 남겨 둡니다.`);
  const cfg = require('./core/config'), CODE = code.toUpperCase();
  const id = crypto.randomBytes(6).toString('hex');
  const hash = crypto.createHash('sha256').update('join:' + CODE).digest('hex').slice(0, 16);
  let res;
  try { res = await net.send(url, '/ha/join', net.seal(CODE, { id, url: myUrl, port: cfg.PORT, scheme: cfg.SCHEME, fp: cfg.tlsFiles ? new crypto.X509Certificate(cfg.tlsFiles.cert).fingerprint256 : '', names: ['localhost', '127.0.0.1', '::1', require('node:os').hostname(), ...cfg.lanIps().map((i) => i.address)] }, 'join'), { headers: { 'x-join': hash }, timeout: 10000 }); } catch (e) {
    die(`주 서버(${url})에 연결하지 못했습니다: ${e.code || e.message}\n주 서버가 다른 컴퓨터의 접속을 받는지("host": "0.0.0.0"), 방화벽이 막지 않는지 확인하세요.`);
  }
  const body = await net.collect(res);
  if (res.statusCode !== 200) { let m = ''; try { m = JSON.parse(body.toString()).error; } catch { /* 글이 아니다 */ } die(`연결하지 못했습니다: ${m || 'HTTP ' + res.statusCode}`); }
  const r = net.unseal(CODE, body, 'joined');
  // 주 서버가 자체 서명 인증서로 HTTPS 를 쓰면, 주 서버가 발급해 준 인증서로 이 서버도 HTTPS 를 켠다 (에이전트가 그대로 믿는다)
  if (r.tls) {
    fs.mkdirSync(cfg.TLS_DIR, { recursive: true });
    for (const [f, text] of [['server.crt', r.tls.cert], ['server.key', r.tls.key], ['ca.crt', r.tls.ca]]) fs.writeFileSync(path.join(cfg.TLS_DIR, f), text, { mode: 0o600 });
  }
  // 에이전트가 어느 쪽으로 보내도 받을 수 있게 프로젝트 키를 주 서버와 같게 맞춘다
  const local = /^https?:\/\/(localhost|127\.|\[::1\])/.test(url);
  const shut = ['127.0.0.1', 'localhost', '::1'].includes(cfg.project.host); // 다른 컴퓨터의 접속을 받지 않게 되어 있으면 에이전트가 찾아올 수 없다
  if (!local && shut) console.log('이 서버가 다른 컴퓨터의 접속을 받도록 collector/project.json 의 "host" 를 "0.0.0.0" 으로 바꿨습니다.');
  fs.writeFileSync(cfg.KEY_FILE, JSON.stringify({ ...cfg.project, ...r.project, ...(local || (cfg.project.host && !shut) ? {} : { host: '0.0.0.0' }), ...(r.tls ? { tls: true } : {}) }, null, 2));
  net.save({ id, role: 'standby', epoch: r.epoch, secret: r.secret, peer: { id: r.id, url }, keepOld: fs.existsSync(path.join(net.DIR, 'watching.db')) });
  console.log(`주 서버(${url})와 연결했습니다. 에이전트에게는 이 서버의 주소를 ${r.you} 로 알려 줍니다.${r.code !== net.codeId() ? '\n! 두 서버의 프로그램 버전이 다릅니다. 같은 버전으로 맞추는 것이 좋습니다.' : ''}${!r.needTls ? '' : r.tlsWhy === 'openssl' ? '\n! 주 서버 컴퓨터에 openssl 이 없어 이 서버의 인증서를 만들어 주지 못했습니다. 이대로는 HTTPS 를 쓰는 에이전트가 이 서버로 옮겨 오지 못합니다.\n  주 서버에 openssl 을 설치하고(리눅스: apt install openssl · 윈도우: Git for Windows) 화면에서 새 코드를 받아 이 명령을 --force 와 함께 다시 실행하세요.' : '\n! 주 서버는 HTTPS 를 쓰는데 이 서버는 쓰지 않습니다. 이 서버에도 인증서를 넣어야 에이전트가 옮겨 오고 다른 PC 에서 화면을 열 수 있습니다 (README 의 HTTPS 참고).'}\n이제 예비 서버로 켭니다. 다음부터는 평소처럼 node collector/server.js 로 켜면 됩니다.`);
  for (const k of Object.keys(require.cache)) delete require.cache[k]; // 방금 바꾼 설정으로 다시 읽는다
  process.argv.splice(1, process.argv.length, path.join(__dirname, 'server.js'));
  require('./server');
})().catch((e) => die('연결하지 못했습니다: ' + e.message));
