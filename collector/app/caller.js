'use strict';
// 누가 불렀나: 요청의 User-Agent 를 사람이 읽을 말로 바꾼다.
// kind: browser(사람의 브라우저) · app(다른 프로그램) · tool(개발 도구) · check(상태 확인) · bot(검색 로봇)
const { parseUa } = require('../browser/rum');
const PROGRAMS = [
  [/kube-probe/i, 'check', '쿠버네티스 상태 확인'], [/ELB-HealthChecker/i, 'check', 'AWS 로드밸런서 상태 확인'], [/GoogleHC/i, 'check', '구글 로드밸런서 상태 확인'],
  [/UptimeRobot|Pingdom|StatusCake|Watching/i, 'check', '모니터링 상태 확인'],
  [/(Googlebot|bingbot|Yeti|Daum(?:oa)?|Baiduspider|YandexBot|DuckDuckBot|Applebot|facebookexternalhit|Slackbot|Twitterbot|GPTBot|ClaudeBot)/i, 'bot', null],
  [/^PostmanRuntime\/?([\d.]*)/i, 'tool', 'Postman'], [/^insomnia\/?([\d.]*)/i, 'tool', 'Insomnia'], [/^curl\/?([\d.]*)/i, 'tool', 'curl'], [/^Wget\/?([\d.]*)/i, 'tool', 'wget'],
  [/PowerShell\/?([\d.]*)/i, 'tool', 'PowerShell'], [/Apache-HttpClient\/?([\d.]*)/i, 'app', 'Java (Apache HttpClient)'], [/^okhttp\/?([\d.]*)/i, 'app', 'Java · 안드로이드 (OkHttp)'],
  [/^Java-http-client\/?([\d.]*)/i, 'app', 'Java (HttpClient)'], [/^Java\/?([\d._]*)/i, 'app', 'Java'], [/ReactorNetty\/?([\d.]*)/i, 'app', 'Java (Spring WebClient)'],
  [/python-requests\/?([\d.]*)/i, 'app', 'Python (requests)'], [/python-httpx\/?([\d.]*)/i, 'app', 'Python (httpx)'], [/aiohttp\/?([\d.]*)/i, 'app', 'Python (aiohttp)'], [/^Python-urllib\/?([\d.]*)/i, 'app', 'Python (urllib)'],
  [/^axios\/?([\d.]*)/i, 'app', 'Node.js (axios)'], [/^node-fetch/i, 'app', 'Node.js (node-fetch)'], [/^(?:node|undici)$/i, 'app', 'Node.js (fetch)'], [/^got\b/i, 'app', 'Node.js (got)'],
  [/^Go-http-client\/?([\d.]*)/i, 'app', 'Go'], [/^Dart\/?([\d.]*)/i, 'app', 'Flutter (Dart)'], [/CFNetwork/i, 'app', 'iOS 앱'], [/Dalvik\//i, 'app', '안드로이드 앱'], [/UnityPlayer\/?([\d.]*)/i, 'app', 'Unity 게임'], [/^PHP|GuzzleHttp/i, 'app', 'PHP'],
];
function callerOf(ua) {
  const s = String(ua || '').trim();
  if (!s) return { kind: 'app', name: '프로그램 (이름을 밝히지 않음)' };
  for (const [re, kind, name] of PROGRAMS) {
    const m = re.exec(s);
    if (m) return { kind, name: name ? name + (m[1] ? ` ${m[1]}` : '') : `검색 로봇 (${m[1]})` };
  }
  if (/^Mozilla\/|Opera/i.test(s)) { const u = parseUa(s); return { kind: 'browser', name: `${u.browser}${u.ver ? ` ${u.ver}` : ''} · ${u.os} · ${u.device}` }; }
  return { kind: 'app', name: s.slice(0, 60) };
}
module.exports = { callerOf };
