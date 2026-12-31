// 수집 서버용 자체 서명 인증서를 만든다 (HTTPS 를 켤 때 한 번 실행).
//
//   node collector/make-cert.js [추가 이름 또는 IP ...]
//
// 만들어지는 파일 (저장 폴더의 tls 아래):
//   server.key  개인 키 — 밖으로 내보내지 않는다
//   server.crt  인증서 — 에이전트를 설치할 서버에 복사해 WATCHING_CA 로 알려 준다
// 인증서에는 localhost, 이 PC의 이름, 이 PC의 IP 주소가 들어간다. 에이전트가 다른 이름이나 주소로 접속한다면 인자로 더 적는다.
// openssl 프로그램이 필요하다 (Git for Windows 에 들어 있다).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
require('./core/private'); // 열쇠 파일은 나만 읽게 만든다

const DIR = path.join(require('./core/paths').DATA_DIR, 'tls');
const names = new Set(['localhost', '127.0.0.1', '::1', os.hostname(), 'host.docker.internal', ...process.argv.slice(2)]);
for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (!a.internal && a.family === 'IPv4') names.add(a.address);
const san = [...names].filter(Boolean).map((n) => (net.isIP(n) ? `IP:${n}` : `DNS:${n}`)).join(',');

const candidates = ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe', '/usr/bin/openssl'];
fs.mkdirSync(DIR, { recursive: true });
const key = path.join(DIR, 'server.key');
const crt = path.join(DIR, 'server.crt');
let done = false;
let last = '';
for (const bin of candidates) {
  try {
    execFileSync(bin, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '825', '-keyout', key, '-out', crt, '-subj', '/CN=Watching Collector', '-addext', `subjectAltName=${san}`, '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign'], { stdio: 'pipe' });
    done = true;
    break;
  } catch (e) {
    last = e.code === 'ENOENT' ? 'openssl 을 찾지 못했습니다' : String(e.stderr || e.message).trim().split('\n').pop();
  }
}
if (!done) {
  console.error(`인증서를 만들지 못했습니다: ${last}`);
  process.exit(1);
}
console.log(`인증서를 만들었습니다 (825일 유효)\n  ${crt}\n  ${key}\n들어간 이름: ${[...names].join(', ')}\n\n켜는 방법: collector/project.json 에 "tls": true 를 넣거나 WATCHING_TLS=1 로 수집 서버를 다시 띄웁니다.`);
