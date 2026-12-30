// 같은 예외를 같은 것으로 묶기 위한 열쇠.
// 메시지만으로 묶으면 "주문 1024 를 찾을 수 없음" 과 "주문 1025 를 찾을 수 없음" 이 다른 에러가 된다.
// 그래서 예외 종류 + 값(숫자·따옴표 안의 글자·ID)을 지운 메시지 + 우리 코드에서 난 첫 위치로 묶는다.
const norm = (m) =>
  String(m || '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{20,}/gi, '?')
    .replace(/0x[0-9a-f]+/gi, '?')
    .replace(/(["'`])(?:(?!\1).){0,200}\1/g, '?')
    .replace(/\bHTTP \d{3}\b|\d+(?:[.,:]\d+)*/g, (x) => (x.startsWith('HTTP') ? x : '?')) // "HTTP 500" 의 숫자는 값이 아니라 에러의 종류다
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

function errKey(x) {
  if (!x || !x.error) return null;
  // 중간에 잡혀서 처리된 예외도 구간에 남는다. 요청을 실패하게 한 메시지와 같은 것을 먼저 고른다
  const withStack = (x.steps || []).filter((s) => s && s.stack);
  const st = withStack.find((s) => s.err && String(x.error).includes(String(s.err).split('\n')[0].slice(0, 200))) || withStack[0];
  const lines = String((st && st.stack) || x.stack || '').split('\n');
  const tm = /^([A-Za-z_$][\w$.]*)\s*:/.exec(lines[0] || '');
  const type = tm ? tm[1] : '';
  let at = '';
  for (const l of lines.slice(1)) {
    const m = /^\s*at (?:(.+?) \()?(.+?):(\d+):\d+\)?\s*$/.exec(l);
    if (!m) continue;
    const file = m[2].replace(/\\/g, '/');
    // 라이브러리·Node 내부·모니터링 에이전트 자신의 줄은 건너뛴다
    if (/node_modules\/|^node:|\/internal\/|agent\/(tracer|auto)\.js$|\/(tracer|auto)\.js$|site-packages\/|\/lib\/python\d|\/watching_agent\.py$/.test(file)) continue;
    at = `${m[1] || '(이름 없는 함수)'} · ${file.split('/').slice(-2).join('/')}:${m[3]}`;
    break;
  }
  const msg = norm(x.error);
  return { key: `${type}|${msg}|${at}`.slice(0, 400), title: (type && !msg.startsWith(type) ? type + ': ' : '') + msg, at };
}

module.exports = { errKey, norm };
