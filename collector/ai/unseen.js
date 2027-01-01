// Watching 이 보지 않는 것을 물었는지 본다. 모니터링은 속도 · 상태 · 로그만 모으고, 저장된 내용이나 사람이 한 일은 모르는데
// 모델은 조회에 안 나왔다는 것만으로 "사라진 것은 아닙니다" 하고 단정하기 쉽다. 이때는 모른다는 말을 답의 처음에 직접 붙이고, 단정한 말은 뺀다.
const DATA = '(?:데이터(?!\\s?(?:수집|전송|센터))|자료|테이블|레코드|행이|row|컬럼|회원|고객|주문|상품|게시글|글이|파일|정보|내역|이력)', GONE = '(?:없어[졌진]|사라[졌진]|지워[졌진]|날아[갔간]|날라[갔간]|날렸|삭제\\s?(?:됐|되었|된|당)|유실|소실|증발|손실)';
const WATCHED = /(?:모니터링|지표|그래프|대시보드|watching|와칭|알림|로그|요청|기록).{0,6}(?:데이터|자료|이력|내역|정보)|(?:서버|에이전트|호스트|버전)\s?(?:정보|자료|이력|내역)|(?:지표|그래프|알림|로그|에이전트)[이가은는]?\s/i; // Watching 이 모은 기록 이야기
const TOPICS = [
  { on: new RegExp(`${DATA}.{0,14}${GONE}|${GONE}.{0,4}\\s?${DATA}|data.{0,20}(?:gone|missing|lost|deleted|disappear)|(?:lost|deleted|missing).{0,12}data`, 'i'), not: WATCHED,
    deny: new RegExp(`(?:${DATA}|data)[^,\\n]{0,24}?(?:${GONE}[가-힣]*|사라지|없어지|지워지|날아가|삭제(?:되|하)?|lost|deleted|gone)`, 'i'),
    ko: 'Watching은 DB에 저장된 내용을 보지 않으므로, 데이터가 실제로 지워졌는지는 알 수 없습니다. DB에서 직접 조회해 보고, 정말 없으면 더 쓰기 전에 백업과 삭제한 기록(감사 로그, 바이너리 로그)을 확인하세요. 아래는 Watching이 볼 수 있는 상태만 조사한 것입니다.',
    en: 'Watching does not read the contents of your database, so it cannot tell whether data was really deleted. Query the database directly and check your backups and audit or binary logs. What follows covers only what Watching can see.' },
  { on: /(?:데이터|금액|잔액|합계|재고|주문|정산|수량|포인트)[가-힣]*\s?.{0,8}(?:안\s?맞|맞지\s?않|틀[려리렸린]|꼬였|깨졌|중복(?!\s?(?:호출|요청|전송|실행))|잘못\s?(?:들어|저장|됐|되))|data.{0,12}(?:wrong|corrupt|incorrect|duplicat)/i, not: WATCHED,
    deny: /(?:데이터|금액|잔액|합계|재고|주문|정산|수량|포인트)[^,\n]{0,24}?(?:오류|손상|중복|틀[가-힣]*|깨[가-힣]*|잘못[가-힣]*)/,
    ko: 'Watching은 DB에 저장된 내용을 보지 않으므로, 값이 맞는지 틀린지는 알 수 없습니다. DB에서 해당 값을 직접 조회해 확인하세요. 아래는 Watching이 볼 수 있는 상태만 조사한 것입니다.',
    en: 'Watching does not read the contents of your database, so it cannot tell whether the values are correct. Query the database directly. What follows covers only what Watching can see.' },
  { on: /해킹|해커|침입|침투|뚫[렸린]|악성\s?코드|랜섬|바이러스|(?:정보|데이터|비밀번호|db)[가-힣]*\s?(?:가\s?)?유출|hacked|breach|intru|malware|leaked/i,
    deny: /(?:해킹|침입|침투|공격|악성\s?코드|랜섬웨어|바이러스|유출|breach|hack|intrusion)[가-힣]*/i,
    ko: 'Watching은 보안 프로그램이 아니어서, 침입이나 정보 유출이 있었는지는 알 수 없습니다. 서버의 로그인 기록과 DB 감사 로그를 확인하고 보안 담당자에게 알리세요. 아래는 Watching이 볼 수 있는 상태만 조사한 것입니다.',
    en: 'Watching is not a security product, so it cannot tell whether there was an intrusion or a leak. Check login records and database audit logs. What follows covers only what Watching can see.' },
  { on: /(?:누가|누구|어떤\s?사람|범인).{0,24}(?:지웠|지운|삭제|바꿨|바꾼|고쳤|수정|껐|끈|건드|만졌|내렸|재시작|배포)|who\s.{0,12}(?:deleted|changed|removed|stopped|deployed)/i, not: /(?:대상|알림|기준|설정|사용자|계정|프로젝트|점검)/,
    deny: null,
    ko: 'Watching은 서버나 DB에서 누가 무엇을 했는지 기록하지 않으므로, 한 사람은 알 수 없습니다. 배포 도구의 기록, 서버 접속 기록, DB 감사 로그를 확인하세요. 아래는 Watching이 볼 수 있는 상태만 조사한 것입니다.',
    en: 'Watching does not record who did what on your servers or databases, so it cannot name the person. Check your deployment history, server logins and database audit logs. What follows covers only what Watching can see.' },
];
const unseen = (q) => { const s = String(q).normalize('NFC'); return TOPICS.find((t) => t.on.test(s) && !(t.not && t.not.test(s))) || null; };

// "사라진 것은 아니며" · "유실은 없습니다" · "데이터는 안전합니다"는 단정이다. "지워졌는지는 알 수 없습니다", "로그에서 보이지 않습니다"는 남긴다
const NOT = /아니|아닙|아닌|않|없|낮습|낮다|\b(?:not|no|never)\b|n't\b/i, OPEN = /알\s?수|확인|모르|모릅|판단|단정|보지\s?(?:않|못)|볼\s?수|직접|조회|로그|발견|보이지|나오지|나타나|찾지|않도록|마세요|마십|주의|쿼리|cannot|can't|whether|logs?\b|found|seen/i;
const SAFE = /(?:데이터|자료|정보|시스템|보안)[가-힣]*\s[^,\n]{0,12}?(?:안전(?:합|하며|하고|한)|무사|온전|그대로\s?(?:있|남|존재|보존)|정상적으로\s?(?:있|남|존재|보존|저장))|\b(?:is|are) (?:safe|intact)\b/i;
function denies(t, s) {
  if (!t.deny || OPEN.test(s)) return false;
  const m = t.deny.exec(s);
  return SAFE.test(s) || Boolean(m && NOT.test(/[가-힣]/.test(s) ? s.slice(m.index + m[0].length - 1) : s));
}
// 답의 처음에 모른다는 말을 붙이고, 단정한 마디를 뺀다. 첫 줄이 제목이면 그 아래에 붙인다
function admit(text, t, q) {
  let code = false; const out = [];
  for (const l of String(text).split('\n')) {
    if (/^\s*(?:```|~~~)/.test(l)) code = !code;
    if (code || /^\s*(?:```|~~~|#)/.test(l)) { out.push(l); continue; }
    const m = /^(\s*(?:[-*]\s+|\d+[.)]\s+)?)([\s\S]*)$/.exec(l), parts = m[2].split(/(?<=[,.!?])\s+/), kept = parts.filter((p) => !denies(t, p));
    if (kept.length === parts.length) { out.push(l); continue; }
    const rest = kept.join(' ').trim(); if (rest.replace(/\[R\d+\]|[\s*_.,]/g, '')) out.push(m[1] + rest);
  }
  const left = out.some((l) => l.trim() && !/^\s*#/.test(l)), say = (/[가-힣]/.test(q) ? t.ko : t.en).replace(left ? /$^/ : /\s(?:아래는 |What follows )[^.]*\.$/, ''), i = out.findIndex((l) => l.trim()), head = i >= 0 && /^#{1,4}\s/.test(out[i]);
  out.splice(head ? i + 1 : Math.max(0, i), 0, say, '');
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
module.exports = { unseen, admit };
