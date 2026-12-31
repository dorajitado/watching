// 로그 한 줄에서 "항목=값"을 꺼낸다: JSON 로그 · key=value · 웹 서버 접속 기록(nginx · Apache). 저장할 때가 아니라 찾을 때 읽으므로 설정이 필요 없다.
// 맨 앞에 사이트 이름:포트 가 붙은 것, 깨진 요청("-")이 적힌 것도 읽는다
const ACCESS = /^(?:\S+:\d+ )?(\S+) \S+ (\S+) \[[^\]]+\] "(?:([A-Z]+) (\S+)[^"]*|[^"]*)" (\d{3}) (\d+|-)(?: "([^"]*)" "([^"]*)")?/;
const KV = /(?:^|[\s,;([{])([A-Za-z_][\w.\-]{0,39})=("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;)\]}]+)/g;
const val = (v) => { const s = String(v); return /^-?\d{1,15}(\.\d+)?$/.test(s) ? Number(s) : s.slice(0, 300); };

function fieldsOf(msg) {
  const out = {}; let n = 0;
  const put = (k, v) => { if (n < 40 && !Object.hasOwn(out, k)) { Object.defineProperty(out, k, { value: v, enumerable: true, configurable: true, writable: true }); n++; } };
  const line = String(msg), a = ACCESS.exec(line);
  if (a) { put('ip', a[1]); if (a[2] !== '-') put('user', a[2]); if (a[3]) { put('method', a[3]); put('path', a[4].split('?')[0]); } else put('path', ''); put('status', Number(a[5])); if (a[6] !== '-') put('bytes', Number(a[6])); if (a[7] && a[7] !== '-') put('referer', a[7]); if (a[8] && a[8] !== '-') put('agent', a[8]); }
  const i = line.indexOf('{'), j = line.lastIndexOf('}');
  if (i >= 0 && j > i) {
    try {
      const walk = (o, pre, deep) => { for (const [k, v] of Object.entries(o)) { const key = (pre + k).slice(0, 60); if (v && typeof v === 'object') { if (deep < 2 && !Array.isArray(v)) walk(v, key + '.', deep + 1); } else if (v != null && v !== '') put(key, typeof v === 'number' ? v : typeof v === 'boolean' ? String(v) : val(v)); } };
      const o = JSON.parse(line.slice(i, j + 1));
      if (o && typeof o === 'object' && !Array.isArray(o)) walk(o, '', 0);
    } catch { /* JSON 이 아니다 */ }
  }
  for (const m of line.slice(0, 4000).matchAll(KV)) put(m[1], val(m[2].replace(/^(["'])(.*)\1$/s, '$2')));
  return out;
}
// 이름은 대소문자를 가리지 않는다. 끝부분만 적어도 된다 (http.status → status)
function pick(f, key) {
  const k = key.toLowerCase();
  for (const x of Object.keys(f)) if (x.toLowerCase() === k) return f[x];
  for (const x of Object.keys(f)) if (x.toLowerCase().endsWith('.' + k)) return f[x];
  return null;
}
// 찾을 말 하나를 읽는다: status:500 · status=500 · ms>=1000 · user:kim* (앞에 - 를 붙이면 빼고)
const TERM = /^(-?)([A-Za-z_][\w.\-]{0,59})(>=|<=|>|<|:|=)(?!\/\/)(.+)$/;
function term(word) {
  const m = TERM.exec(word);
  if (!m) return null;
  const v = m[4].replace(/^"|"$/g, '');
  if (/[<>]/.test(m[3]) && !(v !== '' && isFinite(Number(v)))) return null;
  return { not: !!m[1], key: m[2], op: m[3] === '=' ? ':' : m[3], v };
}
function match(msg, t, f = fieldsOf(msg)) {
  const got = pick(f, t.key);
  if (got == null) return false;
  if (t.op === ':') { const a = String(got).toLowerCase(), b = t.v.toLowerCase(); return b.endsWith('*') ? a.startsWith(b.slice(0, -1)) : a === b; }
  const x = typeof got === 'number' ? got : parseFloat(got), y = Number(t.v);
  return isFinite(x) && (t.op === '>=' ? x >= y : t.op === '<=' ? x <= y : t.op === '>' ? x > y : x < y);
}
module.exports = { val, fieldsOf, pick, term, match };
