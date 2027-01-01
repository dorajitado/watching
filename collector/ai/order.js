// 나중에 시작한 일을 먼저 시작한 일의 원인으로 잇지 않게 한다. 작은 모델은 "Redis 메모리가 찼습니다. 이로 인해 앱이 느립니다"처럼
// 함께 켜진 알림을 이어 버린다. 켜진 시각은 코드가 견주어 자료와 답에 적는다. 답의 문장은 바로 그 모양("이로 인해 …")만 바꾸고 나머지는 두어,
// 진짜 원인이나 해결 방법을 잃지 않게 한다. DB 와 서버는 기준에 늦게 닿아도 원인일 수 있으므로 미들웨어(캐시 · 큐 등)만 본다.
const GAP = 30000, isSlow = (key) => /^slow:|^anom:app:.*:slow$/.test(key);
// list: 켜진 알림 [{ key, kind, name, since, words }]. 느려진 앱이 모두 먼저인 미들웨어마다 { words, apps, say }
function later(list, clock) {
  const apps = [...new Map(list.filter((x) => x.kind === 'app' && isSlow(x.key)).sort((a, b) => b.since - a.since).map((x) => [x.name, x])).values()].reverse(), mws = [...new Map(list.filter((x) => x.kind === 'mw').sort((a, b) => b.since - a.since).map((x) => [x.name, x])).values()];
  if (!apps.length) return [];
  return mws.filter((x) => apps.every((a) => x.since - a.since >= GAP)).map((x) => ({ words: x.words.filter((w) => w && w.length > 1).map((w) => w.toLowerCase()), apps: apps.map((a) => a.name.toLowerCase()),
    say: `응답시간 알림은 ${apps.slice(0, 3).map((a) => `${a.name} ${clock(a.since)}`).join(', ')}에 먼저 켜졌고 ${x.name} 알림은 ${clock(x.since)}에 켜졌으므로, ${x.name} 때문에 느려졌다고 볼 근거는 없습니다.` }));
}
const SLOW = /응답|지연|느려|느린|느리|성능|속도|타임아웃/, BACK = /^(?:이는|이로 인(?:해|한)|이 때문에|이 문제로|이것이|그 결과|그로 인해|이에 따라)\s/, CLAIM = /(?:습니다|니다|어요|아요)\.?\s*(?:\[R\d+\]\s*)*\.?$/;
const OTHER = /때문|쿼리|인덱스|sql|(?<![가-힣])락(?![가-힣])|배포|타임아웃|아니|아닙|않|없|먼저|별개|따로|수 있|하세요|권장/i; // 다른 원인을 말하거나 단정이 아닌 문장
// 되풀이한 말을 빼서 비게 된 제목을 없앤다
const tidy = (lines) => lines.filter((l, i) => { const h = /^(#{1,4})\s/.exec(l); if (!h) return true; const n = lines.slice(i + 1).find((x) => x.trim()), k = n && /^(#{1,4})\s/.exec(n); return Boolean(n) && !(k && k[1].length <= h[1].length); });
function order(text, lates) {
  if (!lates.length) return text;
  let code = false, fix = false, prev = ''; const told = new Set(), low = (s) => s.toLowerCase(), about = (s) => lates.find((x) => x.words.some((w) => low(s).includes(w)));
  const out = String(text).split('\n').map((l) => {
    if (/^\s*(?:```|~~~)/.test(l)) code = !code;
    if (/^\s*#/.test(l)) { fix = /해결|조치|방법|확인할/.test(l); prev = ''; }
    if (code || fix || /^\s*(?:```|~~~|#|\||$)/.test(l)) return l;
    const m = /^(\s*(?:[-*]\s+|\d+[.)]\s+)?)([\s\S]*)$/.exec(l);
    return m[1] + m[2].split(/(?<=[.!?])\s+(?!\[R)/).map((s) => {
      const on = about(prev) && !OTHER.test(prev) ? about(prev) : BACK.test(s) ? about(s) : null, bad = on && BACK.test(s) && SLOW.test(s) && CLAIM.test(s) && !OTHER.test(s);
      prev = s;
      if (!bad) return s;
      const r = s.match(/\[R\d+\]/g), again = told.has(on); told.add(on);
      return (again ? '켜진 순서로 보면 그 때문에 느려졌다고 볼 근거는 없습니다.' : on.say) + (r ? ' ' + r.join(' ') : '');
    }).join(' ');
  });
  // 바꾸지 않은 답에도 미들웨어와 느린 앱을 함께 말했으면 순서를 덧붙인다
  const more = lates.filter((x) => !told.has(x) && x.words.some((w) => low(text).includes(w)) && SLOW.test(text)).map((x) => `참고: ${x.say}`);
  return [...out, ...(more.length ? ['', ...more] : [])].join('\n');
}
module.exports = { later, order, tidy };
