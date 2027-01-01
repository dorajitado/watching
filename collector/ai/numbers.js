// 답에 적힌 큰 수가 조회한 내용에 정말 있는지 견준다. 모델은 숫자를 옮겨 적다 틀리기도 한다 (840만 → 8,400만).
// 1,000 이 안 되는 수와 시각 · 코드 속의 수는 보지 않는다. 단위를 바꾼 것(ms → 초, 바이트 → MB)과 반올림한 것은 맞는 것으로 본다. 만 · 억을 붙인 수는 센 것이므로 단위를 바꿔 보지 않는다.
const UNIT = { 천: 1e3, 만: 1e4, 억: 1e8 };
const STEPS = [1, 1e3, 1e6, 1e9];
const BYTES = [1024, 1024 ** 2, 1024 ** 3]; // 바이트는 1,024 로 나눈 것도 맞는 것으로 본다
// 5,900ms · 9999MB 처럼 단위를 붙여 쓴 수도 본다. abc123 · 12ab 같은 이름 속의 수는 아니다
const RE = /(?<![\w.,:-])(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s?([천만억])?(?:([KMGT]i?B|bytes?|B)(?![\w])|(?:ms|us|ns|s|sec|min|[KMG]?bps|[tqr]ps|rpm)(?![\w])|(?![\w:]|-\d|년))/gi;

function numbers(text) {
  const out = [];
  for (const [all, whole, frac, unit, bytes] of String(text).matchAll(RE)) out.push([Number(whole.replace(/,/g, '') + (frac || '')) * (UNIT[unit] || 1), all.trim(), unit ? [1] : bytes ? [...STEPS, ...BYTES] : STEPS]);
  return out;
}
// seen: 조회 결과와 질문의 글들. 그 안에 없는 수를 적힌 모양 그대로 돌려준다
function strange(answer, seen) {
  const have = new Set();
  seen = seen.map((s) => String(s).replace(/\b(?=[0-9a-f]*[a-f])[0-9a-f]{12,}\b/g, ' ')); // 요청 번호(무작위 글자) 속의 수는 값이 아니다
  for (const s of seen) for (const m of String(s).matchAll(/\d+(?:,\d{3})*(?:\.\d+)?/g)) have.add(Number(m[0].replace(/,/g, '')));
  for (const s of seen) for (const [n] of numbers(s)) have.add(n);
  const list = [...have].filter((n) => n > 0), near = (n, by) => list.some((h) => by.some((k) => Math.abs(h * k - n) <= n * 0.01 || Math.abs(h / k - n) <= n * 0.01));
  const plain = String(answer).replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`]*`/g, ' ');
  return [...new Set(numbers(plain).filter(([n, , by]) => n >= 1000 && !near(n, by)).map(([, s]) => s))].slice(0, 5);
}
// 1초에 몇인지인 값을 "시간당 평균 200건의 명령"처럼 적은 것을 바로잡는다. 지표의 이름과 수가 모두 그 초당 지표와 같을 때만이다.
// "매시간 12분에 도는 배치", "분당 40건으로 제한", "시간당 교착 12건"은 다른 이야기이므로 건드리지 않는다
function perSecond(text, seen) {
  const sec = []; // [지표 이름, 값들]
  for (const s of seen) for (const [, label, body] of String(s).matchAll(/"초당 ([가-힣]{2,10})(?:\([^"]*\))?":\{("최소":[^{}]*)\}/g)) sec.push([label, [...body.replace(/:"[^"]*"/g, ':0').matchAll(/:(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1])).filter((n) => n > 0)]);
  if (!sec.length) return text;
  let code = false;
  return String(text).split('\n').map((l) => {
    if (/^\s*(?:```|~~~)/.test(l)) code = !code;
    if (code || /제한|하세요|합시다|설정/.test(l)) return l;
    return l.replace(/(시간당|분당)(\s(?:평균|최대|최소|약)\s?(?:약\s?)?)(\d[\d,]*(?:\.\d+)?)(\s?[건개]의 )([가-힣]{2,10})/g, (m, u, mid, n, unit, noun) => { const v = Number(n.replace(/,/g, '')); return sec.some(([name, l2]) => noun.startsWith(name) && l2.some((h) => Math.abs(h - v) <= Math.max(h * 0.01, 0.005))) ? `초당${mid}${n}${unit}${noun}` : m; });
  }).join('\n');
}
module.exports = { strange, perSecond };
