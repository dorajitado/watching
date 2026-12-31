// 수집 서버 앞에 프록시(nginx · Caddy · 로드밸런서)가 있을 때, 진짜 접속 주소와 HTTPS 여부를 프록시가 적어 준 것에서 읽는다.
//   WATCHING_TRUST_PROXY=1                       같은 컴퓨터나 사설망(10.x · 172.16~31.x · 192.168.x 등)에 있는 프록시를 믿는다
//   WATCHING_TRUST_PROXY=10.0.0.5,203.0.113.0/24 적은 주소에서 온 것만 믿는다
//   project.json 의 "trustProxy" 에 같은 값(true 또는 글자)을 적어도 된다
// 믿는 프록시에서 온 요청이 아니면 X-Forwarded-* 는 누구나 지어낼 수 있으므로 읽지 않는다.
const net = require('node:net');
const { isLocal, viaProxy } = require('./clean');

const PRIVATE = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', '::1/128', 'fc00::/7', 'fe80::/10'];
const bare = (a) => String(a || '').replace(/^::ffff:(?=\d+\.)/, '');
const last = (v) => String(v || '').split(',').pop().trim();

module.exports = function createProxy({ trust, tls, allowHttp }) {
  const want = trust === true || trust === '1' ? PRIVATE : String(trust || '').split(',').map((s) => s.trim()).filter((s) => s && s !== '0' && s !== 'false');
  const list = new net.BlockList();
  for (const w of want) {
    const [ip, bits] = w.split('/'), v = net.isIP(ip);
    if (!v || (bits !== undefined && !(/^\d+$/.test(bits) && Number(bits) <= (v === 4 ? 32 : 128)))) throw new Error(`WATCHING_TRUST_PROXY 의 주소를 알아볼 수 없습니다: ${w}`);
    list.addSubnet(ip, bits === undefined ? (v === 4 ? 32 : 128) : Number(bits), v === 4 ? 'ipv4' : 'ipv6');
  }
  const peerOf = (req) => bare(req.socket.remoteAddress);
  const trusted = (req) => { const a = peerOf(req), v = net.isIP(a); return want.length > 0 && v > 0 && list.check(a, v === 4 ? 'ipv4' : 'ipv6'); };
  // 접속 제한 · 감사 기록에 쓰는 주소: 프록시가 적어 준 맨 오른쪽 것 (왼쪽은 방문자가 지어낼 수 있다)
  const ipOf = (req) => { const a = trusted(req) ? bare(last(req.headers['x-forwarded-for'])) : ''; return net.isIP(a) ? a : peerOf(req); };
  // 브라우저에서 여기까지 암호화되어 왔는가
  const secure = (req) => !!tls || (trusted(req) && last(req.headers['x-forwarded-proto']).toLowerCase() === 'https');
  // 브라우저가 연 주소
  function originOf(req) {
    const fwd = trusted(req) ? last(req.headers['x-forwarded-host']) : '';
    const host = /^[A-Za-z0-9.\-_:[\]]{1,255}$/.test(fwd) ? fwd : req.headers.host;
    return `${secure(req) ? 'https' : 'http'}://${host}`;
  }
  // 대시보드를 열어 줘도 되는가: 이 PC 에서 열었거나, 암호화됐거나, 암호화 없이 써도 된다고 정했거나
  const allowed = (req) => isLocal(req) || secure(req) || !!allowHttp;
  const why = (req) => (!viaProxy(req) ? '다른 PC에서 대시보드를 열려면 수집 서버의 HTTPS 를 켜야 합니다.'
    : !want.length ? '프록시를 거쳐 온 요청입니다. 수집 서버를 WATCHING_TRUST_PROXY=1 로 켜면 프록시 뒤에서 열 수 있습니다.'
    : !trusted(req) ? `믿기로 한 프록시가 아닌 곳(${peerOf(req)})에서 왔습니다. WATCHING_TRUST_PROXY 에 이 주소를 더하세요.`
    : '프록시가 HTTPS 로 받았다고 알려 주지 않았습니다. 프록시가 HTTPS 로 받고 X-Forwarded-Proto 헤더에 https 를 넣어 보내야 합니다.');
  return { on: want.length > 0, trusted, ipOf, secure, originOf, allowed, why };
};
