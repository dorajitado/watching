// LLM 으로 보내는 글에서 비밀번호 · 인증 정보 · 개인정보를 가린다.
// 에이전트가 한 번 가려서 보내지만, 로그의 줄처럼 애플리케이션이 직접 찍은 글에는 남아 있을 수 있어 보내기 직전에 다시 가린다.
// 이름과 값의 모양으로 찾으므로 사람 이름 · 집 주소처럼 모양이 없는 것은 가리지 못한다 (설정 화면에 적어 둔다).
const net = require('node:net');
const { maskAll, isSecret } = require('../../agent/node/reqinfo');

const { hide } = require('../core/secrets');

const MASK = '***';
const ID = /^(?:[0-9a-f]{12}|[0-9a-f]{32})$/; // 요청 번호 · 추적 번호: 가리면 다시 찾을 수 없다
const KEYS = /\b(?:sk|rk|pk)[-_][\w-]{16,}|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bgh[pousr]_\w{20,}|\bgithub_pat_\w{20,}|\bxox[a-z]-[\w-]{10,}|\bAIza[\w-]{30,}|\bw[kp]_[0-9a-f]{20,}/g;
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const PAIR = /([\w.\-가-힣]{2,40})(["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|[^\s,;&)}\]"']+)/g;
const BLANK = /^['"]?<[가-힣 ]{1,20}>['"]?$/; // <비밀번호> 처럼 사람이 채울 자리는 비밀이 아니다
const KO_SECRET = /비밀번호|암호|인증\s?번호|주민|카드\s?번호|계좌/;
const LAN = /^(?:10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

function maskText(v) {
  const s = String(v);
  if (ID.test(s)) return s;
  return maskAll(hide(s).replace(PEM, MASK).replace(KEYS, MASK)
    .replace(/\b(Bearer|Basic|Digest)\s+[\w.~+/=-]{6,}/gi, `$1 ${MASK}`)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s?#@"']*)@/gi, (all, head, who) => (/^(?:[\w.-]+|<[가-힣]+>):<[가-힣]+>$/.test(who) ? all : `${head}${MASK}@`))
    .replace(PAIR, (all, k, eq, val) => ((isSecret(k) || KO_SECRET.test(k)) && !BLANK.test(val) ? `${k}${eq}${MASK}` : all)))
    // 바깥의 접속 주소는 끝자리를 가린다. 사내 주소는 서버를 찾는 데 필요해 그대로 둔다
    .replace(/(?<![\d.])(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}(?![\d.])/g, (all, head) => (net.isIPv4(all) && !LAN.test(all) ? `${head}.x` : all))
    .replace(/(?<![\w:])[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){2,7}(?![\w:])/gi, (all) => (net.isIPv6(all) && !/^(?:::1$|f[cde])/i.test(all) ? `${all.split(':').slice(0, 3).join(':')}::x` : all));
}

// SQL 에 바로 적힌 값: 'kim' · 991 → ?
// 글자를 적는 법이 DB 마다 다르다: Oracle 의 q'[it's]', PostgreSQL 의 $$..$$, MySQL 의 'it\'s'. 앞에서부터 차례로 읽어야 짝이 어긋나지 않는다.
const TEXT = /\bN?Q'(?:\[[\s\S]*?(?:\]'|$)|\{[\s\S]*?(?:\}'|$)|\([\s\S]*?(?:\)'|$)|<[\s\S]*?(?:>'|$)|([^\s[{(<])[\s\S]*?(?:\1'|$))|(\$(?:[A-Za-z_]\w*)?\$)[\s\S]*?(?:\2|$)|(?:\bN)?'(?:[^']|'')*(?:'|$)/gi;
// 따옴표 앞의 \ 는 MySQL 에서는 글자이고 Oracle · SQL Server 에서는 글자의 끝일 수 있다. 어느 쪽인지 모르므로 첫 글자 값부터 뒤를 모두 뺀다
const cutEscape = (s) => (/\\['"]/.test(s) ? `${s.slice(0, s.search(/['"]|\$\w*\$/))}? …` : s);
const sqlShape = (s) => cutEscape(String(s == null ? '' : s))
  .replace(TEXT, '?')
  .replace(/([=<>(,]\s*)"[^"]*(?:"|$)/g, '$1?')
  .replace(/(?<![\w$?.])-?\d+(?:\.\d+)?\b/g, '?');

// 값 전체를 훑는다. 이름이 비밀이면 값을 통째로, 아니면 글자 속의 것만 가린다
function scrub(v, depth = 0) {
  if (typeof v === 'string') return maskText(v);
  if (v == null || typeof v !== 'object') return v;
  if (depth > 12) return '…';
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
  const o = {};
  for (const [k, x] of Object.entries(v)) o[k] = typeof x === 'string' && (isSecret(k) || KO_SECRET.test(k)) ? MASK : scrub(x, depth + 1);
  return o;
}

module.exports = { scrub, maskText, sqlShape };
