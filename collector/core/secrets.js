// 글 속에 적힌 비밀번호 · 토큰 · 키를 가린다. 로그의 줄 · 에러 문구 · 실행 명령 · SQL 처럼 애플리케이션과 사람이 자유롭게 적은 글에 쓴다.
// 받을 때(저장하기 전)와 예전 기록을 읽을 때 부르므로 화면 · 알림 · 메일 · AI 가 모두 가린 글을 본다.
//  - 이름이나 명령으로 비밀임을 알 수 있는 값만 가린다. "S3cretPw77" 만 덩그러니 적힌 것은 알 수 없다.
//  - 문제를 찾는 데 쓰는 글("password authentication failed", "token expired", 포트 · 개수 · 경로)은 그대로 둔다.
//  - 여러 번 불러도 결과가 같다.
const M = '***';

// ---------- 이름 ----------
const flat = (k) => k.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[_.\s\[\]$]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
const STRONG = /(?<!com|by|tres|sur)pass$|passphrase|passcode|passwd|passwort|password(?!less)|pwd$|(?:^|-|db|user|admin|root|login)pw$|secret(?!ar|ly)|token(?!s|i[sz])|credential|(?:^|-)(?:api|access|private|secret|encrypt(?:ion)?|sign(?:ing)?|master|account|shared(?:-?access)?|license|auth|subscription|webhook|service)-?key$|(?:api|access|private|secret|account|sharedaccess|auth)key$|requirepass|masterauth|비밀번호|비번|암호(?!화)|패스워드|(?:비밀|인증|접근|서명|api)[\s-]?키$|토큰/;
const JOINED = /password|passwd|passphrase|passcode|apikey|secretkey|accesskey|privatekey/; // passWord · pass_word 처럼 가운데를 나눠 적은 것
const WEAK = /^(?:set-)?cookies?$|^(?:j?sess(?:ion)?-?(?:id|key)?|phpsessid|asp-net-sessionid|connect-sid)$|^x?-?auth$|^-?auth$|signature$|^sig$|(?:^|-)otp$|^pin$|jwt|csrf|xsrf|authoriz/;
// 비밀 그 자체가 아니라 비밀에 관한 값: token_count, password_policy, tokenType …
const ABOUT = /-(?:count|limit|length|len|size|name|type|ttl|expir\w*|exp|age|max|min|at|time|date|days|policy|ur[li]|link|path|file|dir|stdin|prompt|resets?|changed?|valid\w*|required|enabled|disabled|status|state|format|encoding|encryption|method|algo\w*|strength|hint|field|column|label|errors?|failures?|attempts?|retries|index|version|issuer|provider|endpoint|used|usage|left|remaining|total|budget|rate|lock-time)$|^(?:no|max|min|num|total|unexpected|invalid|next|count)-|(?:token|key)-ids?$|-(?:java|kt|scala|groovy|m?js|[jt]sx?|py|go|rb|cs|php|html?|sql|service|provider|encoder|filter|manager|handler|controller|utils?|factory|store|repository|validator|generator|helper|client|exception|parser|resolver|interceptor|cache|request|response|refresher|listener|module|impl|test|spec|table|page|form|screen)$/;
const memo = new Map();
function kind(k) {
  let v = memo.get(k);
  if (v === undefined) {
    const f = flat(k).replace(/-?\d{1,2}$/, '');
    v = !f || ABOUT.test(f) ? '' : STRONG.test(f) || JOINED.test(f.replace(/-/g, '')) ? 'strong' : WEAK.test(f) ? 'weak' : '';
    if (memo.size >= 3000) memo.clear();
    memo.set(k, v);
  }
  return v;
}

// ---------- 값 ----------
// 비밀이 아니라 상태나 자리 표시인 값
const EMPTY_I = /^(?:\*{2,}|x{4,}|null|nil|none|undefined|true|false|yes|no|empty|redacted|filtered|hidden|masked|removed|\?+|%s|\[(?:redacted|filtered|hidden|masked|removed|secret)\]?|(?:new|old|excluded|values|[a-z]\w{0,3}|user|users|input|form|req\.body|body|this|self)\.\w*(?:pass|pw|token|secret|key)\w*|ConvertTo-SecureString|chauthtok|Read-Host|Get-Credential)$/i;
const EMPTY_C = /^(?:\$\d{1,2}|\$\{[A-Za-z_][\w.:-]*\}|\$\([^)]*\)|\$[A-Z][A-Z0-9_]{2,}|%[A-Z][A-Z0-9_]{2,}%|\{\{?\s*[A-Za-z_.]*\s*\}?\}?|%\([a-z_]+\)s|:[a-z_]+\d?|@[a-zA-Z_]+\d?|<[가-힣A-Za-z _-]{1,40}>|[A-Z_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|KEY))$/;
const EMPTY = { test: (v) => EMPTY_I.test(v) || EMPTY_C.test(v) };
const PROSE = /^(?:on|off|ok|blank|unset|missing|invalid|incorrect|wrong|bad|weak|expired?s?|requires?d?|is|are|was|were|must|should|can|can't|cannot|could|may|will|not|no|too|for|from|and|or|of|in|the|a|an|to|by|as|at|with|without|has|have|had|does|do|did|if|when|then|this|that|it|your|you|please|failed|fail|failure|failing|denied|rejected|refused|mismatch\w*|match\w*|changed?|updated?|created?|reset|saved|set|sent|issued|renewed|refreshed|revoked|deleted|string|number|integer|object|text|varchar\S*|char\S*|default|optional|options?|argument|parameter|values?|field|column|accepted|valid|verified|verification|validation|authentication|login|unknown|errors?|success\w*|unexpected|unsupported|empty|absent|stored|used|using|same|different|more|least|at-least|new|old|short|long|expected|found|available|protected|need\w*|size|length|between|minimum|maximum|end|eof|only|first|second|still|already|never|also|but|see|check|use|enter|type|retry|again)[).,:;!?\]]*$/i;
const tidy = (v) => v.replace(/^\\{0,7}["']|\\{0,7}["']$/g, '');
const KOREAN = /^[가-힣ㄱ-ㅎ\s.,!?~()]+$/;
// 사람이 읽는 낱말 · 숫자 · 파일 · 주소가 아니라 지어낸 값처럼 생겼는가
function random(v) {
  v = v.replace(/[.,:;!?)\]]+$/, '');
  if (v.length < 6 || EMPTY.test(v)) return false;
  if (/^[\w.-]+(?:=|\()[^=]|^HTTP\/|^(?:https?:|\/|\.{1,2}\/|[A-Za-z]:\\)|^v?\d+(?:\.\d+)+\w*$|^\d+(?:\.\d+)?[a-z%]{1,7}$|^\d{4}-\d\d-\d\d|^(?:sha|md5|bcrypt|scram|argon|pbkdf|aes|rsa|hmac|oauth|utf|base)[\w-]*$|\.[a-z]{1,5}(?::\d+)*$|^[\w.-]+:\d+$/i.test(v)) return false;
  return /[A-Za-z]/.test(v) && (/\d/.test(v) || /[!#$%^&*+=~]/.test(v));
}
const Q2 = '"(?:[^"\\\\]|\\\\.)*(?:"|$)', Q1 = "'(?:[^'\\\\]|\\\\.|'')*(?:'|$)", QE = '\\\\"(?:\\\\\\\\\\\\"|[^"\\\\]|\\\\(?!")[^"])*(?:\\\\"|$)';
// 따옴표 없는 값: 쉼표 · & · ; 는 뒤에 다른 "이름=" 이 오거나 글이 끝날 때만 값의 끝이다 (비밀번호에 그 글자가 들어 있을 수 있다)
const U = '(?:[^\\s"\'<>)}\\]&;,\\\\]|["\')}\\]<>](?=\\w)|[&;,](?![\\s"\'&;,]|$|[\\w.\\-\\[\\]%]{1,60}\\s?[=:])|\\\\(?!["nrt]))+';
const V = `(?:\\[(?=["'])(?:${Q2}|${Q1}|[\\s,])*\\]|\\$?\\{[^}\\s"']{2,}\\}|<[\\w가-힣 -]{1,40}>|\\\\\\\\\\\\"[^"\\\\]*(?:\\\\\\\\\\\\"|$)|${QE}|${Q2}|${Q1}|${U})`;
// 가린 뒤에도 따옴표의 짝이 맞아 JSON 과 이름=값 을 그대로 읽을 수 있게 한다
function star(v, quoted) {
  if (/^\[["']/.test(v)) return `[${v[1]}${M}${v[1]}]`;
  const q = (/^(?:\\{0,7}"|')/.exec(v) || [''])[0];
  if (q) return v.length > q.length && v.endsWith(q) ? q + M + q : q + M;
  return quoted ? `"${M}"` : M;
}

const VALUE = new RegExp(V, 'y');
const PAIR = new RegExp(`((?:[A-Za-z_$][\\w.\\-$\\[\\]]{0,79}|[가-힣]{2,10}(?:\\s?키)?|API\\s?키))(\\\\{0,7}["'\`]\\]?|%22|%5D)?(\\s{0,3}(?:LIKE\\b|=>|->|:=|={1,3}|:|%3[DA]|!=|<>)\\s{0,3}(?:%22)?)(N(?='))?`, 'gi');
function pair(how, k, kq, eq, n, v) {
  if (/^[{[]/.test(v) && !/^\[\\?["']/.test(v) && (/:/.test(eq) || /^[{[]+\s*(?:$|\\?["'])/.test(v))) return null; // 값이 묶음이다: 안에서 다시 찾는다
  const bare = tidy(v), spoken = /:\s/.test(eq) && bare === v;
  if (spoken && /\[\d+\]$/.test(k)) return null; // 프로그램 이름: passwd[22]: …
  if (/^pw$/i.test(k) && /^\d{1,4}(?:px)?$/.test(bare)) return null; // 너비
  if (!bare || EMPTY.test(bare) || (KOREAN.test(bare) && bare === v) || /^[|>][+-]?$/.test(bare)) return null;
  if (how === 'weak') {
    if (/otp|pin$/i.test(k) ? !/^\d{4,8}$/.test(bare) || (/pin$/i.test(k) && !/=/.test(eq)) : !(bare.length >= 12 && random(bare))) return null;
  } else if (spoken) { // "password: incorrect" 처럼 사람이 쓴 문장일 수 있다
    if (PROSE.test(bare)) return null;
    if (/^(?:pass|PASS|Pass)$/.test(k) && (/^\d{1,6}$/.test(bare) || k !== 'pass')) return null; // 시험 결과: pass: 10
    if (/^(?:tokens?|토큰)$/i.test(k) && !(bare.length >= 8 && (/\d/.test(bare) || bare.length >= 16))) return null; // Unexpected token: x
  }
  if (/^pass$/i.test(k) && /^\d{1,4}$/.test(bare)) return null;
  if (!/["'`]/.test(kq || '') && /^\s+=\s/.test(eq) && /^(?:(?:await|new|function|async|typeof|self|this|null)\b|[A-Za-z_][\w.]*(?:\((?!.*["'])|\[["'\d]))/.test(v)) return null; // 프로그램의 코드: token = self.get_token(user)
  if (/^\d{1,3}[가-힣]/.test(bare)) return null; // 비밀번호: 8자 이상
  if (/^(?:old)?pwd$/i.test(k) && /^(?:~|[A-Za-z]:)?(?:[\\/][\w. @+-]*)*$/.test(bare)) return null; // 지금 폴더
  return `${k}${kq || ''}${eq}${n || ''}${star(v, !!kq && /["']/.test(kq) && !/=/.test(eq))}`;
}
// 찾은 자리의 이름이 비밀이 아니면 그 이름 바로 뒤에서 다시 찾는다 ("user:\n pass: x", "error: password=x" 의 뒤쪽을 놓치지 않게)
function pairs(s) {
  let out = '', last = 0, m;
  PAIR.lastIndex = 0;
  while ((m = PAIR.exec(s))) {
    const how = kind(m[1]);
    VALUE.lastIndex = PAIR.lastIndex; // 값은 이름이 비밀일 때만 읽는다
    const v = how && VALUE.exec(s), r = v ? pair(how, m[1], m[2], m[3], m[4], v[0]) : null;
    if (r === null) { PAIR.lastIndex = m.index + m[1].length + (m[2] || '').length + 1; continue; }
    out += s.slice(last, m.index) + r;
    last = PAIR.lastIndex = VALUE.lastIndex;
  }
  return last ? out + s.slice(last) : s;
}

// ---------- 모양만으로 아는 것 ----------
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const KEYS = /\b(?:sk|rk|pk)[-_][\w-]{16,}|\bwhsec_\w{16,}|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bgh[pousr]_\w{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{16,}|\bnpm_\w{30,}|\bhf_\w{20,}|\bxox[a-z]-[\w-]{10,}|\bAIza[\w-]{30,}|\bya29\.[\w-]{20,}|\bGOCSPX-[\w-]{16,}|\bSG\.[\w-]{16,}\.[\w-]{16,}|\bw[kp]_[0-9a-f]{20,}|\b\d{8,10}:AA[\w-]{30,}|\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g;
const HOOK = /(hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/webhooks\/\d+\/)[\w\/-]+/gi;
const basic = (b) => { try { return /^[\x20-\x7e]*:[\x20-\x7e]*$/.test(Buffer.from(b, 'base64').toString('latin1')); } catch { return false; } };

// ---------- 명령 ----------
const FLAG = new RegExp(`(^|[\\s"'=\`(,\\[])(--?)([\\w.\\-]{2,60})(["'],\\s*|["']?\\s+)(?!["']?-(?:-|\\w?(?:\\s|$)))(${V})`, 'g');
// 명령마다 비밀번호를 받는 한 글자 옵션. glue: 붙여 적는 것(-pabc)만, both: 띄어 쓴 것도
const LINE = '[^\\n|]*?', VAL = V;
const CLI = [
  ['(?:mysql|mariadb|mycli)[\\w-]*', '-p', 'glue'], ['7z[ar]?|unrar|rar', '-p', 'glue'],
  ['sshpass|useradd|usermod|twine|rabbitmqadmin', '-p', 'both'], ['redis-cli|valkey-cli|keydb-cli', '-a', 'both'],
  ['mongo(?:sh|dump|restore|export|import|stat|top)?', '-p', 'both'], ['(?:docker|podman|nerdctl|helm|oras|crane|skopeo|az|oc|argocd)\\s[^\\n|]*?\\blogin\\b', '-p', 'both'],
  ['sqlcmd|bcp|osql|tsql', '-P', 'both'], ['ldap(?:search|modify|add|delete|whoami|passwd)', '-w', 'both'], ['zip|unzip|mosquitto_(?:pub|sub)', '-P', 'both'],
  ['ipmitool', '-P', 'both'], ['psexec(?:64)?', '-p', 'both'], ['schtasks', '/[rR][pP]', 'both'], ['ConvertTo-SecureString', '(?:-String)?', 'both'],
  ['snmp(?:get|walk|bulkwalk|bulkget|set|trap)', '-[AXc]', 'both'],
].map(([cmd, flag, how]) => ({ cmd: new RegExp(`(?:^|[^\\w.-])(?:${cmd})(?:\\.exe)?(?=["']?[\\s,])`), flag: new RegExp(`([\\s"'](?:${flag}))(${how === 'glue' ? '' : '["\']?,?\\s*=?'})(${VAL})`, 'g') }));
const PORTS = /^[\d.]+:[\d:]+(?:\/\w+)?$/;
const WEB = /(?:^|[^\w.\/-])(?:curl|wget|xh|https?|ab|wrk|hey|https?ie)(?:\.exe)?(?=["']?[\s,])/; // 아이디:비밀번호 를 받는 명령
const LOGIN = /([\s"'](?:-[a-zA-Z]{0,8}[uUaA]|--(?:proxy-)?user|--auth|--proxy-auth)(?:["'],?)?[\s=]*["']?)([^\s:"'\/]{1,80}):("[^"\n]*"|'[^'\n]*'|[^\s"']+)/g;
// 한 줄에서, 그 명령이 나온 뒤쪽만 본다 (파이프 뒤는 다른 명령이다)
const after = (s, cmd, f) => s.split(/(\n|\s\|\s|\s&&\s|;\s)/).map((part) => { const m = cmd.exec(part); if (!m) return part; const i = m.index + m[0].length; return part.slice(0, i) + f(part.slice(i)); }).join('');
function commands(s) {
  s = s.replace(FLAG, (all, a, dash, k, gap, v) => {
    const bare = tidy(v);
    return kind(k) === 'strong' && !/^no-/.test(k) && !EMPTY.test(bare) && !PROSE.test(bare) && !/^[가-힣[(]/.test(bare) ? `${a}${dash}${k}${gap}${star(v)}` : all;
  });
  for (const c of CLI) if (c.cmd.test(s)) s = after(s, c.cmd, (t) => t.replace(c.flag, (all, a, gap, v) => (EMPTY.test(tidy(v)) || PORTS.test(tidy(v)) || (/^-/.test(v) && /\s$/.test(gap)) || PROSE.test(tidy(v)) ? all : `${a}${gap}${star(v)}`)));
  if (WEB.test(s)) s = after(s, WEB, (t) => t.replace(LOGIN, (all, a, u, v) => (EMPTY.test(tidy(v)) ? all : `${a}${u}:${star(v)}`)));
  return s
    .replace(/(\b(?:add_user|change_password|authenticate_user)\s+(?:-\S+\s+)*\S+\s+)('[^']*'|"[^"]*"|[^\s-]\S*)/g, (all, a, v) => a + star(v))
    .replace(/(\bhtpasswd\s+-\w*b\w*\s+(?:\S+\s+){1,2})(\S+)/g, `$1${M}`)
    .replace(/(\s-pass(?:in|out)?\s+pass:)\S+/g, `$1${M}`)
    .replace(/(\b(?:net\s+user|net1\s+user)\s+[^\s\/]+\s+)(?!\*)([^\s\/]\S*)/gi, `$1${M}`)
    .replace(/(\b(?:smbclient|rpcclient|smbmap|net)\b[^\n|]*?\s-U\s*["']?[^\s%"']+%)[^\s"']+/g, `$1${M}`)
    .replace(/(\blftp\b[^\n|]*?\s-u\s*["']?[^\s,"']+,)[^\s"']+/g, `$1${M}`)
    .replace(/(\becho\s+(?:-\w\s+)?["']?[\w.-]+:)[^\s"']+(?=["']?\s*\|\s*(?:sudo\s+)?chpasswd)/g, `$1${M}`)
    .replace(/(\bvault\s+login\s+(?:-\S+\s+)*(?:token=)?)([^\s=-][^\s=]*)(?=\s|$)/g, `$1${M}`)
    .replace(/(\bsetx\s+(\w+)\s+)("[^"]*"|\S+)/gi, (all, a, k, v) => (kind(k) === 'strong' ? a + star(v) : all))
    .replace(/(\bnet\s+use\s+(?:\S+\s+)?\\\\\S+\s+)(?![\/*])\S+/gi, `$1${M}`)
    .replace(/(\becho\s+(?:-\w\s+)?["']?)[^\s"'|]+(?=["']?\s*\|\s*(?:sudo\s+-S|[^|\n]*--?(?:password-)?stdin))/g, `$1${M}`)
    .replace(/(\s\/p:)("[^"]*"|\S+)/g, `$1${M}`)
    .replace(/(\baws\s+configure\s+set\s+\S*(?:secret|token)\S*\s+)\S+/g, `$1${M}`)
    .replace(/(\b(?:sqlplus|expdp|impdp|exp|imp|rman|sqlldr)\s+(?:-\w+\s+|target\s+|userid=)*["']?[\w$#]+\/|\bjdbc:oracle:\w+:[\w$#]+\/)("[^"]*"|[^\s@"']+)/gi, `$1${M}`);
}

// ---------- 설정 파일 · SQL · 문장 ----------
const WORD = 'password|passwd|passphrase|passcode|pwd|api[ _-]?key|secret[ _-]?key|access[ _-]?(?:key|token)|token|비밀번호|비번|암호|패스워드|토큰|비밀키';
const SAID = new RegExp(`((?:^|[^\\w가-힣/.\\-]|[가-힣])(?<!(?:unexpected|unrecognized|illegal|invalid|unknown|next) )(${WORD})(?:입니다|는|은|이|가|를|을)?(?:\\s+(?:(?:(?:was|is|has been)\\s+)?(?:(?:re)?set|changed) to|is|was|to|값은|as)\\s*:?)?\\s+)("[^"\\n]{1,200}"|'[^'\\n]{1,200}'|\`[^\`\\n]{1,200}\`|[!-~]+)`, 'gi');
const CONF = new RegExp(`((?:^|[\\s"'])(?:requirepass|masterauth|primaryauth|auth[-_]pass(?:\\s+\\S+(?=\\s+\\S))?|authpass)["']?\\s+)(${V})`, 'gi');
const SQLPW = /(\bIDENTIFIED\s+(?:WITH\s+\S+\s+)?(?:BY|AS)\s+(?:PASSWORD\s+|VALUES\s+)?|\bPASSWORD(?:\s*=\s*|\s*\(\s*|\s+))(N?)('(?:[^'\\]|\\.|'')*(?:'|$)|"(?:[^"\\]|\\.)*(?:"|$))/gi;
const SQLBARE = /(\bIDENTIFIED\s+(?:WITH\s+\S+\s+)?BY\s+)(?!VALUES\b|PASSWORD\b|RANDOM\b)([^\s"'<*;]+)/gi;
const INSERT = /(\b(?:INSERT|REPLACE)\s+(?:IGNORE\s+)?INTO\s+[^\s(]{1,200}\s*\()([^()]{1,4000})(\)\s*VALUES\s*)([\s\S]*)/i;
// 이름과 값을 따로 적은 것: { "name": "DB_PASSWORD", "value": "…" } · YAML 의 name / value · <add key="…" value="…">
const NAMED = new RegExp(`((?:\\b|\\\\?["'])(?:name|key)(?:\\\\?["'])?\\s*[:=]\\s*(?:\\\\?["'])?)([\\w.\\- ]{2,80}?)((?:\\\\?["'])?\\s*,?\\s*(?:\\\\?["'])?value(?:\\\\?["'])?\\s*[:=]\\s*(?:\\{\\s*\\\\?["']\\w+\\\\?["']\\s*:\\s*)?)(${V})`, 'gi');
function phrases(s) {
  return s
    .replace(CONF, (all, a, v) => (EMPTY.test(tidy(v)) || PROSE.test(tidy(v)) || KOREAN.test(tidy(v)) ? all : a + star(v)))
    .replace(SQLPW, (all, a, n, v) => { const b = tidy(v); return !b || EMPTY.test(b) ? all : a + n + star(v); })
    .replace(SQLBARE, (all, a, v) => (EMPTY.test(v) ? all : a + M))
    .replace(/(\bPASSWORD\s+FOR\s+\S+\s*=\s*(?:PASSWORD\s*\(\s*)?)('(?:[^'\\]|\\.|'')*(?:'|$)|"[^"]*")/gi, (all, a, v) => a + star(v))
    .replace(/(\bIDENTIFIED\s[^\n;]*?\bREPLACE\s+)("[^"]*"|'[^']*'|[^\s;]+)/gi, (all, a, v) => a + star(v))
    .replace(/(\bsp_(?:addlogin|password|addlinkedsrvlogin|addapprole)\b)([^\n;]*)/gi, (all, a, rest) => a + rest.replace(/'(?:[^']|'')*'/g, `'${M}'`))
    .replace(/([\w.`"\[\]]{1,80})(\s+(?:NOT\s+)?IN\s*\()([^()]{1,2000})(?=\))/gi, (all, k, mid, list) => (kind(k.replace(/[`"\[\]]/g, '')) === 'strong' ? k + mid + list.replace(/'(?:[^']|'')*'/g, `'${M}'`) : all))
    .replace(/((?:비밀번호|비번|암호|패스워드|토큰|password|passwd)\s?[\[(]\s?)([!-~]{6,}?)(?=\s?[\])](?:\W|$))/gi, (all, a, v) => (random(v) ? a + M : all))
    .replace(SAID, (all, a, w, v) => {
      const b = v.replace(/^["'`]|["'`]$/g, ''), quoted = b.length !== v.length;
      if (!random(b) && !(quoted && !/token|토큰|key|키/i.test(w) && /^\S{4,}$/.test(b) && !EMPTY.test(b) && !PROSE.test(b) && !/^[가-힣]+$/.test(b))) return all;
      if (/token|토큰/i.test(w) && !quoted && (b.length < 8 || /^[a-z]+(?:[-_.][a-z0-9]+)+$/.test(b))) return all; // 쿠버네티스의 이름 같은 것
      return quoted ? a + v[0] + M + v.at(-1) : a + M + (/[.,:;!?)\]]+$/.exec(v) || [''])[0];
    })
    .replace(/((?:인증\s?번호|인증\s?코드|(?:verification|one[- ]time|login|otp)\s(?:code|password)|\botp)(?:는|은|가|이|\s+is)?\s?[\s:=\[(]{1,3})(\d{4,8})(?!\d)/gi, `$1${M}`)
    .replace(/(<([\w:.-]{0,40}(?:password|passwd|secret|token|api-?key)[\w.-]{0,20})(?:\s[^<>]{0,200})?>(?:<!\[CDATA\[)?)([^<\s][^<]{0,400})(?=<\/|$)/gi, (all, a, k, v) => (kind(k) && !EMPTY.test(v.trim()) ? a + M : all))
    .replace(/(<(?:property|entry|param|constructor-arg)\s[^<>]*(?:name|key)\s*=\s*"([^"]{1,80})"[^<>]*>\s*<value>)([^<]{1,400})/gi, (all, a, k, v) => (kind(k) === 'strong' && !EMPTY.test(v.trim()) ? a + M : all))
    .replace(/(^[ \t-]*([\w.-]{2,60}):[ \t]*[|>][+-]?[ \t]*\n[ \t]+)([^\n]+)/gm, (all, a, k, v) => (kind(k) === 'strong' ? a + M : all))
    .replace(/(\bfield '([\w.\[\]]{1,80})': rejected value \[)([^\n]*?)(?=\]; |\]$)/g, (all, a, k, v) => (kind(k) === 'strong' && v && v !== 'null' ? a + M : all)) // Spring 의 입력 검사
    .replace(NAMED, (all, a, k, mid, v) => { const b = tidy(v); return kind(k) === 'strong' && b && !EMPTY.test(b) ? a + k + mid + star(v) : all; })
    .replace(/((?:key|name)\s*=\s*"([^"]{1,80})"\s*>)([^"<]{1,400})/gi, (all, a, k, v) => (kind(k) === 'strong' && !EMPTY.test(v.trim()) ? a + M : all))
    .replace(/(\b(?:with|set)?BasicAuth(?:entication)?\(\s*(?:"[^"]*"|'[^']*'|[\w.]+)\s*,\s*)("[^"]*"|'[^']*')/gi, (all, a, v) => a + star(v))
    .replace(/(^|\s)("auth")((?:\s+"(?:[^"\\]|\\.)*"){1,2})/gi, `$1$2 "${M}"`) // redis MONITOR
    .replace(/(\bAUTH\s+(?:default\s+)?)([!-~]{6,})/g, (all, a, v) => (random(v) ? a + M : all))
    .replace(/((?:\bSETUSER|^\s*user\s+\S+\s+(?:on|off))\s[^\n]*?[\s"]>|^\s*user\s+\S+\s+(?:on|off)\s+>)([^\s"]+)/gi, `$1${M}`)
    .replace(INSERT, (all, a, cols, mid, rest) => (cols.split(',').some((c) => kind(c.replace(/[`"\[\]\s]/g, '')) === 'strong') ? a + cols + mid + rest.replace(/'(?:[^'\\]|\\.|'')*(?:'|$)/g, (v) => (v.length > 2 && v !== "'?'" ? `'${M}'` : v)) : all));
}

// ---------- 주소 ----------
const LINK = /([a-z][a-z0-9+.-]{1,30}:\/\/)([^\s\/?#"'<>@:]*):([^\s"'<>]{1,300})@(?=[\w.\[$%-])/gi;
function links(s) {
  return s.replace(LINK, (all, head, who, pw) => (/^\d{1,5}[\/?#,;)]/.test(pw) || EMPTY.test(pw) ? all : `${head}${who}:${M}@`))
    .replace(/(\bhttps?:\/\/)([^\s\/?#"'<>@:]{16,})@/gi, (all, head, t) => (random(t) ? `${head}${M}@` : all))
    .replace(/(^|[\s"'=])([\w.-]{1,60}):([^\s"'@\/]+)@(?=(?:tcp|unix)\()/g, `$1$2:${M}@`)
    .replace(HOOK, `$1${M}`);
}

// 아래 글자가 하나도 없으면 볼 것이 없다 (대부분의 줄)
const MAYBE = /pass|pw|secret|token|key|auth|cred|cookie|sess|sig|otp|pin|identified|setuser|basic|bearer|jwt|[cx]srf|비밀|비번|암호|패스|토큰|인증|:\/\/|@(?:tcp|unix)\(|hooks\.|[srp]k[-_]|whsec|AKIA|ASIA|gh[pousr]_|glpat|npm_|hf_|xox|AIza|ya29|GOCSPX|SG\.|w[kp]_|:AA|eyJ|-----BEGIN|jdbc|sqlplus|expdp|impdp|rman|sqlldr|_user|net1?\s+user|smb|rpcclient|lftp|code|BasicAuth|AUTH|키|schtasks|sp_|\/p:|vault\s+login|net\s+use|stdin|sudo\s+-S|(?:on|off)\s.*>|\s["']?--?[a-z]/i;

// 규칙의 묶음마다, 그 묶음이 볼 것이 있는 줄인가
const CMD = /\s["']?-|\s\/[pr]|jdbc|sqlplus|expdp|impdp|\bexp\b|\bimp\b|rman|sqlldr|add_user|_password|authenticate_user|net1?\s|setx|vault|\becho\b|\baws\b|["']-|^-|[=`(,[]--?\w/i;
const TALK = /pass|pwd|secret|token|key|키|auth|비밀|비번|암호|패스|토큰|인증|otp|code|identified|setuser|^\s*user\s|credential|sp_/im;

function hide(v) {
  const s = String(v == null ? '' : v);
  if (s.length < 6 || !MAYBE.test(s)) return s;
  let o = s.replace(PEM, M).replace(KEYS, M);
  o = o.replace(/\b(Bearer\s+)(?!\w+=[^\s=])([\w.~+\/=-]{8,})/gi, (all, a, t) => (/\d/.test(t) || t.length >= 24 ? a + M : all))
    .replace(/\b(Basic\s+)([A-Za-z0-9+\/]{6,}={0,2})/gi, (all, a, t) => (basic(t) ? a + M : all))
    .replace(/(\bauthorization["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+)(?!\*\*\*)[^\s"']+/gi, `$1${M}`)
    .replace(/(\bauthorization["']?\s*[:=]\s*["']?)(Digest|AWS4-HMAC-SHA256|Negotiate|NTLM|ApiKey|Token|Key)\s+[^\n]*?(?=\\?["']?\s*$|["']\s+-|["'][,}])/gim, `$1$2 ${M}`)
    .replace(/(\b(?:set-)?cookie["']?\s*:\s*["']?)(?=[^\s=;"']{1,80}=)[^\n"']+/gi, `$1${M}`);
  if (/:\/\/|@|hooks\.|webhooks/.test(o)) o = links(o);
  if (CMD.test(o)) o = commands(o);
  if (/[:=]|%3[DA]|->|\blike\b/i.test(o)) o = pairs(o);
  return TALK.test(o) ? phrases(o) : o;
}
// 같은 글이 되풀이되는 곳(SQL · 주소 · 실행 명령)
const seen = new Map();
function hideSame(v) {
  if (typeof v !== 'string' || v.length > 4000) return hide(v);
  let o = seen.get(v);
  if (o === undefined) { o = hide(v); if (seen.size >= 2000) seen.clear(); seen.set(v, o); }
  return o;
}
// 묶음 속의 글을 모두. names 면 이름이 비밀인 값은 전체를 가린다
function hideDeep(v, names = true, depth = 0) {
  if (typeof v === 'string') return hide(v);
  if (v == null || typeof v !== 'object' || depth > 8) return v;
  if (Array.isArray(v)) return v.map((x) => hideDeep(x, names, depth + 1));
  const o = {};
  for (const k of Object.keys(v)) o[k] = names && typeof v[k] === 'string' && v[k] && kind(k) === 'strong' && !EMPTY.test(v[k]) ? M : hideDeep(v[k], names, depth + 1);
  return o;
}

// SQL 에 따로 실어 보낸 값: "password = ?" 의 그 자리와, INSERT 의 비밀 칸. 자리를 확실히 알 수 없으면 글자 값을 모두 가린다
const MARK = /\?|\$(\d{1,3})\b|%s|%\((\w+)\)s|:(\w+)|@(\w+)/g;
function hideParams(sql, list) {
  if (!Array.isArray(list) || !list.length || !/pass|pw|secret|token|key|cred|비밀|암호/i.test(sql)) return list;
  // 글자 값과 주석, ::형식 은 자리 표시가 아니다 (길이는 그대로 둔다)
  const q = String(sql).replace(/'(?:[^'\\]|\\.|'')*'|--[^\n]*|\/\*[\s\S]*?\*\/|::\w+|@@\w+|:=/g, (x) => ' '.repeat(x.length));
  const marks = [...q.matchAll(MARK)], named = marks.some((m) => m[2] || m[3] || m[4]), numbered = marks.some((m) => m[1]);
  const at = new Set();
  const col = (c) => kind(c.replace(/[`"\[\]\s]/g, '').split('.').pop()) === 'strong';
  let any = false;
  marks.forEach((m, i) => {
    const before = /([\w.`"\[\]가-힣]{1,80})\s*(?:=|<>|!=|\bLIKE\b|\bIN\s*\()\s*(?:N|[\w.]{1,40}\(\s*|[?\s,]+)*$/i.exec(q.slice(Math.max(0, m.index - 200), m.index));
    if (before && col(before[1])) { any = true; at.add(m[1] ? Number(m[1]) - 1 : i); }
  });
  const ins = INSERT.exec(q), cols = ins ? ins[2].split(',').map(col) : [];
  if (!any && !cols.includes(true)) return list;
  const sure = !named && (numbered || marks.length === list.length) && (!cols.includes(true) || (!numbered && list.length % cols.length === 0 && !/[\w)]\s*\(|\bON\b|\bSELECT\b/i.test(ins[4]) && (ins[4].match(MARK) || []).length === list.length));
  return list.map((v, i) => (v != null && v !== '' && (sure ? at.has(i) || cols[i % cols.length] : typeof v === 'string') ? M : v));
}
// 요청의 한 구간 (SQL · 외부 호출). 받을 때와 예전 기록을 읽을 때
function hideStep(st) {
  const sql = String(typeof st.raw === 'string' ? st.raw : st.name || ''), o = { ...st };
  for (const k of ['name', 'raw', 'stack', 'err', 'target']) if (typeof o[k] === 'string') o[k] = k === 'name' || k === 'target' ? hideSame(o[k]) : hide(o[k]);
  if (o.preview) o.preview = hideRows(o.preview);
  if (Array.isArray(o.params)) o.params = hideParams(sql, o.params).map((v) => (typeof v === 'string' ? hide(v) : v));
  return o;
}

// SQL 이 돌려준 줄의 미리 보기 { cols, rows }: 비밀 칸의 값
function hideRows(p) {
  if (!p || !Array.isArray(p.cols) || !Array.isArray(p.rows)) return p;
  const at = p.cols.map((c) => kind(String(c)) === 'strong');
  return { ...p, rows: p.rows.map((r) => (Array.isArray(r) ? r.map((v, i) => (at[i] && v != null && v !== '' ? M : typeof v === 'string' ? hide(v) : v)) : r)) };
}

module.exports = { hide, hideSame, hideDeep, hideParams, hideRows, hideStep, kind };
