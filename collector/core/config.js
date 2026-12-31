// 시작할 때 한 번 정해지는 값: 포트 · 수신 주소 · 프로젝트 키 · HTTPS 인증서 · 폴더 위치.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { lock, lockDir } = require('./private');

const PORT = Number(process.env.WATCHING_PORT || 7700);

// 프로젝트 키: 처음 실행할 때 만들어 collector/project.json 에 보관한다.
// 다른 서버에서 오는 데이터는 이 키가 맞아야 받는다. (이 PC 안에서 보내는 것은 키 없이 받는다)
const { KEY_FILE, DATA_DIR, WEB_DIR, AGENT_DIR } = require('./paths');
let project;
try {
  project = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
} catch {
  project = { name: 'default', key: 'wk_' + crypto.randomBytes(18).toString('hex') };
  fs.writeFileSync(KEY_FILE, JSON.stringify(project, null, 2));
}
// 브라우저 키: 웹페이지에 넣는 스크립트가 쓰는 키. 페이지 소스에 그대로 보이는 공개 키라서 프로젝트 키와 따로 둔다
// (이 키로는 브라우저 데이터만 보낼 수 있다).
if (!project.browserKey) {
  project.browserKey = 'wb_' + crypto.randomBytes(12).toString('hex');
  fs.writeFileSync(KEY_FILE, JSON.stringify(project, null, 2));
}
for (const d of [DATA_DIR, path.join(DATA_DIR, 'tls'), process.env.WATCHING_BACKUP_DIR || path.join(DATA_DIR, 'backup')]) lockDir(d);
lock(KEY_FILE);
// 기본은 이 PC 안에서만 수신. 다른 서버의 에이전트를 받으려면 project.json 에 "host": "0.0.0.0" 을 넣거나
// WATCHING_HOST=0.0.0.0 으로 띄운다.
const HOST = process.env.WATCHING_HOST || project.host || '127.0.0.1';
// HTTPS: 인증서가 있으면 켠다. 켜는 방법은 셋 중 하나.
//   WATCHING_TLS_CERT · WATCHING_TLS_KEY 로 파일 경로를 직접 지정
//   project.json 에 "tls": true  (또는 WATCHING_TLS=1) → 저장 폴더의 tls/server.crt · server.key 를 쓴다 (make-cert.js 가 만든다)
const TLS_DIR = path.join(DATA_DIR, 'tls');
const TLS_WANT = !!(process.env.WATCHING_TLS_CERT || process.env.WATCHING_TLS === '1' || project.tls);
const TLS_CERT = process.env.WATCHING_TLS_CERT || path.join(TLS_DIR, 'server.crt');
const TLS_KEY = process.env.WATCHING_TLS_KEY || path.join(TLS_DIR, 'server.key');
let tlsFiles = null;
if (TLS_WANT) {
  try {
    tlsFiles = { cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) };
  } catch (e) {
    console.error(`HTTPS 를 켜라고 했지만 인증서를 읽을 수 없습니다 (${e.message}). 먼저 "node collector/make-cert.js" 를 실행하세요.`);
    process.exit(1);
  }
}
const SCHEME = tlsFiles ? 'https' : 'http';
// 자체 서명 인증서인지와, 설치할 때 인증서가 바뀌지 않았는지 확인할 값 (인증서 파일의 SHA-256)
let tlsInfo = {};
let caPem = null; // 에이전트에게 믿으라고 줄 인증서. 예비 서버의 인증서는 주 서버가 발급한 것이라, 그 주 서버의 인증서(ca.crt)를 준다
if (tlsFiles) {
  try { if (!process.env.WATCHING_TLS_CERT) caPem = fs.readFileSync(path.join(TLS_DIR, 'ca.crt')); } catch { /* 스스로 만든 인증서면 그 자체를 준다 */ }
  try {
    const x = new (require('node:crypto').X509Certificate)(tlsFiles.cert);
    tlsInfo = { notAfter: Date.parse(x.validTo) || 0, selfSigned: !!caPem || x.issuer === x.subject, caSha256: require('node:crypto').createHash('sha256').update(caPem || tlsFiles.cert).digest('hex') };
  } catch {}
  caPem = caPem || tlsFiles.cert;
}
const RETENTION_MS = 10 * 60 * 1000; // 최근 10분 보관
// 알림 메일 · 보고서에 넣는 대시보드 주소
// 모든 주소로 받게 켰으면(0.0.0.0) 이 PC 의 네트워크 주소를 쓴다 (localhost 는 다른 PC 에서 열리지 않는다).
// 도메인이나 프록시를 쓰면 WATCHING_PUBLIC_URL (또는 project.json 의 publicUrl) 로 정한다.
const VIRTUAL = /vethernet|wsl|docker|virtual|vmware|^br-|^veth/i; // 가상 장치의 주소는 다른 PC 에서 닿지 않으므로 뒤로 보낸다
const IN_DOCKER = process.env.WATCHING_DOCKER === '1'; // 컨테이너 안의 주소는 밖에서 닿지 않아 안내에 쓰지 않는다
const lanIps = () => (IN_DOCKER ? [] : Object.entries(require('node:os').networkInterfaces()).flatMap(([name, list]) => (list || []).filter((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')).map((i) => ({ name, address: i.address }))).sort((a, b) => VIRTUAL.test(a.name) - VIRTUAL.test(b.name)));
const lanIp = () => (lanIps()[0] || { address: 'localhost' }).address;
const DASH_URL = String(process.env.WATCHING_PUBLIC_URL || project.publicUrl || `${SCHEME}://${['0.0.0.0', '::'].includes(HOST) ? lanIp() : HOST}:${PORT}`).replace(/\/+$/, '');
// 알림 전송이 실패하면 이 간격으로 다시 보낸다 (기본 10초 · 1분 · 5분 뒤)
const RETRY_MS = String(process.env.WATCHING_RETRY_MS || '10000,60000,300000').split(',').map(Number).filter((n) => n >= 0);
// 앞에 있는 프록시 (proxy.js 의 설명을 본다)
// WATCHING_ALLOW_HTTP=1: 암호화 없이도 다른 컴퓨터에서 대시보드를 열게 한다. 비밀번호가 그대로 오가므로, 포트를 이 컴퓨터에만 연 도커처럼 밖에서 닿지 않을 때만 쓴다.
let proxy;
try { proxy = require('./proxy')({ trust: process.env.WATCHING_TRUST_PROXY || project.trustProxy, tls: tlsFiles, allowHttp: process.env.WATCHING_ALLOW_HTTP === '1' }); } catch (e) { console.error(e.message); process.exit(1); }

module.exports = { PORT, HOST, project, KEY_FILE, TLS_DIR, caPem, tlsFiles, SCHEME, tlsInfo, DATA_DIR, WEB_DIR, AGENT_DIR, RETENTION_MS, DASH_URL, RETRY_MS, proxy, lanIps };
