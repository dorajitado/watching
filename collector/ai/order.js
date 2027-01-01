// 나중에 시작한 일을 먼저 시작한 일의 원인으로 잇지 않게 한다. 작은 모델은 "Redis 메모리가 찼습니다. 이로 인해 앱이 느립니다"처럼
// 함께 켜진 알림을 이어 버린다. 켜진 시각은 코드가 견주어 자료에 적어 주고, 답에 그런 문장이 남으면 시각을 적은 문장으로 바꾼다.
// DB 와 서버는 기준에 늦게 닿아도 원인일 수 있으므로 대상으로 삼지 않는다. 미들웨어(캐시 · 큐 등)의 알림만 본다.
const GAP = 30000;
// list: 켜진 알림 [{ kind, name, since, words }]. 먼저 켜진 애플리케이션이 있는 미들웨어마다 { words, say }
function later(list, clock) {
  const apps = list.filter((x) => x.kind === 'app').sort((a, b) => a.since - b.since), seen = new Set();
  return list.filter((x) => x.kind === 'mw').sort((a, b) => a.since - b.since).filter((x) => !seen.has(x.name) && seen.add(x.name)).flatMap((x) => {
    const first = apps[0]; if (!first || x.since - first.since < GAP) return [];
    return [{ words: x.words.filter((w) => w && w.length > 1).map((w) => w.toLowerCase()), say: `${first.name} 알림이 ${clock(first.since)}에 먼저 켜졌고 ${x.name} 알림은 ${clock(x.since)}에 켜졌으므로, ${x.name} 때문에 애플리케이션이 느려졌다고 볼 근거는 없습니다.` }];
  });
}
const SLOW = /응답|지연|느려|느린|느리|성능|속도|타임아웃|서비스[가-힣]* (?:영향|장애|문제)/, LINK = /이로 인(?:해|한)|이 때문|그 결과|그로 인|이에 따라|유발|초래|일으|원인[이으]|동반|이어지|이어졌|이어질|영향을|때문에|(?:으로|로) 인(?:해|한)|가득 차|꽉 차/, BACK = /^(?:따라서 |또한 |그리고 )?(?:이는|이로|이것|이러한|이런|이 때문|이 문제|이 현상|그 결과|그로|이에)/;
const FREE = /아니|아닙|아닌|않|없|어렵|먼저|별개|별도|무관|따로|유발할 수|일으킬 수|이어질 수|쿼리|인덱스|sql|(?<![가-힣])락(?![가-힣])|배포(?!.{0,12}맞물려)/i;
// 되풀이한 말을 빼서 비게 된 제목을 없앤다
const tidy = (lines) => lines.filter((l, i) => { const h = /^(#{1,4})\s/.exec(l); if (!h) return true; const n = lines.slice(i + 1).find((x) => x.trim()), k = n && /^(#{1,4})\s/.exec(n); return Boolean(n) && !(k && k[1].length <= h[1].length); });
function unlink(text, lates) {
  if (!lates.length) return text;
  let code = false, topic = null, gone = false; const told = new Set(), out = [];
  for (const l of String(text).split('\n')) {
    if (/^\s*(?:```|~~~)/.test(l)) code = !code;
    if (code || /^\s*(?:```|~~~|#|$)/.test(l)) { out.push(l); continue; }
    const m = /^(\s*(?:[-*]\s+|\d+[.)]\s+)?)([\s\S]*)$/.exec(l), parts = m[2].split(/(?<=[.!?])\s+(?!\[R)|(?<=[.!?]\s?(?:\[R\d+\]\s?)+)\s+(?!\[R)/);
    let cut = false;
    const kept = parts.flatMap((s) => {
      const low = s.toLowerCase(), here = lates.find((x) => x.words.some((w) => low.includes(w))), on = here || (BACK.test(s) ? topic : null);
      const bad = on && SLOW.test(s) && LINK.test(s) && !FREE.test(s);
      topic = here || on; // "이로 인해"가 가리키는 것은 바로 앞 문장이다
      if (!bad) return [s];
      if (told.has(on)) { cut = gone = true; return []; }
      told.add(on); const r = s.match(/\[R\d+\]/g); return [on.say + (r ? ' ' + r.join(' ') : '')];
    });
    if (kept.length || !cut) out.push(m[1] + kept.join(' '));
  }
  return (gone ? tidy(out) : out).join('\n');
}
module.exports = { later, unlink, tidy };
