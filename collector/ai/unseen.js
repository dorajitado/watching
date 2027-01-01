const { tidy } = require('./order');
// Watching 이 보지 않는 것을 물었는지 본다. 모니터링은 속도 · 상태 · 로그만 모으고, 저장된 내용이나 사람이 한 일은 모르는데
// 모델은 조회에 안 나왔다는 것만으로 "사라진 것은 아닙니다" 하고 단정하기 쉽다. 이때는 모른다는 말을 답의 처음에 직접 붙이고, 단정한 말은 모른다는 말로 바꾼다.
const DATA = '(?:데이터|자료|테이블|레코드|행|컬럼|회원|고객|주문|상품|게시글|글|파일|정보|내역|이력|row)들?', VALUE = '(?:데이터|금액|잔액|합계|재고|주문|정산|매출|수량|포인트|값|숫자)', P = '(?:[이가은는도을를]|에서)?\\s?(?:(?:다|모두|전부|자꾸|갑자기|일부|일부가|조금|많이|싹|통째로|실제로|계속)\\s?)*';
const GONE = '(?:없어[졌진]|사라[졌진]|지워[졌진]|날아[갔간]|날라[갔간]|날렸|날려|삭제\\s?(?:됐|되었|된|당)|유실|소실|증발|손실)';
const OURS = /(?:모니터링|지표|그래프|대시보드|watching|와칭|알림|로그|요청|기록|서버|에이전트|호스트|버전|네트워크|캐시)\s?(?:의\s?)?(?:데이터|자료|이력|내역|정보|값|파일|숫자)|패킷/i; // Watching 이 모은 기록 이야기
const DB = 'Watching은 DB에 저장된 내용을 보지 않으므로', REST = ' 아래는 Watching이 볼 수 있는 상태만 조사한 것입니다.', REST_EN = ' What follows covers only what Watching can see.';
const LOST = '(?:사라진|없어진|지워진|날아간|(?:삭제|유실|손실|소실)(?:된|[이가]? (?:발생한|일어난|생긴|있었던)|))', LOSE = '(?:사라지|없어지|지워지|날아가|(?:삭제|유실|손실|소실)되)', SUBJ = '(?:(?:데이터|자료|테이블|레코드|행|정보|회원|주문)(?: 자체)?[가이은는의도]?\\s?)?(?:실제로\\s|완전히\\s|영구적으로\\s|모두\\s|전부\\s)*';
const TOPICS = [
  { on: new RegExp(`${DATA}${P}${GONE}|(?:지워진|사라진|없어진|삭제된|날아간)\\s?(?:데이터|자료|테이블|행|레코드)|(?:db|데이터베이스|디비|테이블)(?:가|이)?\\s?초기화\\s?(?:됐|되었|된)|\\bdata\\b.{0,20}(?:gone|missing|lost|deleted|disappear)|(?:lost|deleted|missing)\\s(?:\\w+\\s){0,2}(?:data|rows?|records?)\\b`, 'i'), not: OURS,
    lead: SUBJ, body: [`${LOST}\\s?(?:것|건|게|적|일|)[은이도]?\\s?~`, `${LOSE}지[는도]?\\s?~`, `(?:유실|손실|소실)(?:[은이도]|된 데이터는)?\\s(?:보이지\\s|발견되지\\s|나타나지\\s|확인되지\\s|발생하지\\s|찾을 수\\s|전혀\\s)*~`, `(?:유실|손실|소실|삭제)(?:\\s?(?:의|당한|된))?\\s?(?:흔적|정황|징후|증거|시도)[은는이가도]?\\s(?:보이지\\s|발견되지\\s|나타나지\\s|확인되지\\s|발생하지\\s|찾을 수\\s|전혀\\s)*~`, `(?:사라졌을|없어졌을|지워졌을|날아갔을|(?:삭제|유실|손실|소실)(?:되었을|됐을|될|된|)) 가능성[은이]?\\s(?:거의\\s|매우\\s)?~`, '데이터[는가]\\s(?:모두\\s|현재\\s|여전히\\s|그대로\\s)?(?:안전|무사|온전)~'], know: '데이터가 지워졌는지는',
    ko: `${DB}, 데이터가 실제로 지워졌는지는 알 수 없습니다. DB에서 직접 조회해 보고, 정말 없으면 더 쓰기 전에 백업과 삭제한 기록(감사 로그, 바이너리 로그)을 확인하세요.${REST}`,
    en: `Watching does not read the contents of your database, so it cannot tell whether data was really deleted. Query the database directly and check your backups and audit or binary logs.${REST_EN}` },
  { on: new RegExp(`${VALUE}${P}(?:안\\s?맞|맞지\\s?않|틀[려리렸린]|꼬였|깨졌|중복(?:으로\\s?|돼\\s?|되어\\s?|해서\\s?)?\\s?(?:들어|저장|생|됐|되|입력|기록)|잘못\\s?(?:들어|저장|됐|되|나와|계산))|\\bdata\\b.{0,12}(?:wrong|corrupt|incorrect|duplicat)`, 'i'), not: OURS,
    lead: `(?:${VALUE}(?: 자체)?[가이은는]?\\s?)?(?:실제로\\s)?`, body: ['(?:틀린|잘못된|손상된|깨진|꼬인|중복(?: 저장)?된) (?:것|건|게|적)[은이도]?\\s?~', '(?:손상되|깨지|꼬이|틀리)지[는도]?\\s?~', `${VALUE}[은는이가]\\s(?:모두\\s)?정확~`], know: '값이 맞는지는',
    ko: `${DB}, 값이 맞는지 틀린지는 알 수 없습니다. DB에서 해당 값을 직접 조회해 확인하세요.${REST}`,
    en: `Watching does not read the contents of your database, so it cannot tell whether the values are correct. Query the database directly.${REST_EN}` },
  { on: /해킹|해커|(?:침입|침투)|(?<!안\s?)뚫[렸린]|악성\s?코드|랜섬|바이러스|(?:몰래|무단으?로?)\s?접속|(?:정보|데이터|비밀번호|db)[가이]?\s?유출|\b(?:hacked|breach\w*|intru\w+|malware|ransomware)\b|data.{0,10}leak/i, not: /백신|포트|방화벽|메모리|접속이 안|검사/,
    lead: '(?:서버|시스템|데이터|정보|개인정보|외부)?[가이은는의]?\\s?', body: ['(?:해킹|침입|침투|유출|공격)[을를이가]?\\s?(?:당한|된|받은|발생한|있었던|한)? ?(?:것|건|게|적)[은이도]?\\s?~', '(?:해킹|침입|침투|유출|공격)(?:당하|되|받)지[는도]?\\s?~', '(?:해킹|침입|침투|유출|공격)(?:(?:\\s?(?:의|당한|된))?\\s?(?:흔적|정황|징후|증거|시도))?[은는이가도]?\\s(?:보이지\\s|발견되지\\s|나타나지\\s|확인되지\\s|발생하지\\s|찾을 수\\s|전혀\\s)*~', '(?:서버|시스템|보안)[은는이가]?\\s(?:현재\\s)?안전~'], know: '침입이나 유출이 있었는지는',
    ko: `Watching은 보안 프로그램이 아니어서, 침입이나 정보 유출이 있었는지는 알 수 없습니다. 서버의 로그인 기록과 DB 감사 로그를 확인하고 보안 담당자에게 알리세요.${REST}`,
    en: `Watching is not a security product, so it cannot tell whether there was an intrusion or a leak. Check login records and database audit logs.${REST_EN}` },
  { on: /(?:누가|누구|어떤\s?사람|범인).{0,24}(?:지웠|지운|삭제|drop|truncate|바꿨|바꾼|고쳤|수정|껐|끈|건드|만졌|내렸|재시작|배포|초기화)|(?:지운|삭제한|바꾼|배포한|재시작한|끈)\s?(?:사람|범인)|\bwho\s.{0,12}(?:deleted|changed|removed|stopped|deployed|restarted|dropped)/i, not: /대상|알림|기준|설정|사용자|계정|프로젝트|점검|확인|쿼리|세션|화면|로그|요청|watching/i,
    know: '누가 했는지는',
    ko: `Watching은 서버의 배포와 재시작, DB의 데이터 변경을 누가 했는지는 알 수 없습니다. 배포 도구의 기록, 서버 접속 기록, DB 감사 로그를 확인하세요. Watching의 설정을 바꾼 사람은 관리 > 감사 기록에서 볼 수 있습니다.${REST}`,
    en: `Watching does not record who deployed, restarted a server or changed data. Check your deployment history, server logins and database audit logs. Changes made inside Watching are in its own audit log.${REST_EN}` },
];
// "로그 파일이 지워진 것이 아니라", "DDoS 공격이 아니라"처럼 다른 것을 말한 마디는 두려고, 앞에 무엇이 있는지 본다
const START = /(?:^|[.!?:,])[\s\-*\d)]*(?:(?:따라서|즉|다만|현재|아직|또한|그러나|하지만)\s)*$/;
for (const t of TOPICS) Object.assign(t, t.know === '데이터가 지워졌는지는' ? { free: START, subj: /^\s*(?:데이터|자료|테이블|레코드|행|정보|회원|주문)/ } : t.know === '값이 맞는지는' ? { free: START, subj: new RegExp(`^\\s*${VALUE}`) } : { free: /^(?![\s\S]*(?:메모리|커넥션|연결|세션|스레드)\s*$)(?:|[\s\S]*[가-힣.!?:,\-*]\s*)$/, subj: /^\s*(?:서버|시스템|데이터|정보|개인정보|외부)[가이은는의]?\s/ });
const unseen = (q) => { const s = String(q).normalize('NFC'); return TOPICS.find((t) => t.on.test(s) && !(t.not && t.not.test(s))) || null; };

// 단정하는 말끝. 그 밖의 말이 이어지면("아니라고 할 수 없습니다", "없는지 확인하세요") 단정이 아니므로 건드리지 않는다
const ENDS = [
  ['(?:아닙니다|아니에요|아니예요|없습니다|없었습니다|없어요|않았습니다|않습니다|않았어요|낮습니다|희박합니다|합니다|(?:아닌|없는|않은|낮은|한) (?:것으로|듯) ?(?:보입니다|합니다|판단됩니다|확인됩니다))', '알 수 없습니다'],
  ['(?:아니며|없으며|없었으며|않았으며|않으며|보이지 않으며|낮으며|하며|(?:아닌|없는|않은) 것으로 보이며)', '알 수 없으며'], ['(?:아니고|없고|없었고|않았고|낮고|하고)', '알 수 없고'],
  ['(?:아니지만|없지만|없었지만|않았지만|낮지만|하지만)', '알 수 없지만'], ['아니라', '알 수 없지만'], ['(?:아니나|아니었으나|없으나|없었으나|않으나|않았으나|낮으나)', '알 수 없으나'], ['(?:아니므로|없으므로|않았으므로|하므로)', '알 수 없으므로'],
];
const RULES = new Map(TOPICS.filter((t) => t.body).map((t) => [t, ENDS.map(([e, to]) => [new RegExp(`(?<![가-힣])${t.lead}(?:${t.body.map((b) => b.replace('~', e)).join('|')})(?=[\\s,.!?)\\[]|$)`, 'g'), to])]));
// "해킹의 징후보다는 배포 문제" : 아닌 쪽으로 기울인 말
const LEAN = [/(?<![가-힣])(?:해킹|침입|침투|유출|공격)(?:의|이라기|이)?\s?(?:흔적|정황|징후|증거|문제)?보다는?(?=\s)/g, '침입이나 유출이 있었는지는 알 수 없지만,'];
// 해킹 · 침입을 말한 뒤 바로 부정하면 말이 어떻든 아닌 쪽으로 기울인 것이다. 그 마디만 모른다는 말로 바꾸고 앞뒤의 근거는 둔다
const LEANED = /(?<![가-힣])(?<!(?:메모리|커넥션|연결|세션|스레드) )(?:해킹|해커|침입|침투|유출|악성\s?코드)(?!\s?(?:탐지|방지|차단|여부))(?:[가-힣\s]{0,12}?|[^,.!?\n]{0,30}?(?:흔적|증거|징후|정황|시도|근거)[은는이가을를의]?\s?(?:[가-힣]+\s){0,2}?)(?:보다는|아닌|아니라|아니고|아니며|아닙니다|없이|없는|없고|없었고|없으며|없었으며|없지만|없으나|없습니다|없었습니다|않은|않고|않았고|않으며|않았으며|않지만|않았지만|않으나|않았으나|않습니다|않았습니다)(?![가-힣])(?:\s(?:것으로|듯)\s?[가-힣]+)?(?=([,.!?]|\s*\[R|\s*$)?)/g;
const level = (s, t) => s.replace(LEANED, (m, end) => (/알\s?수|여부|확인하|직접|의심|되면|면\s/.test(m) ? m : `${t.know} 알 수 ${end === undefined || end === ',' ? '없지만' : '없습니다'}`)).replace(/(알 수 없지만)(,?)\s*/g, '$1$2 ');
const NO = "\\b(?:no|not|never|\\w+n't)\\b[^.!?\\n]{0,30}\\b", EN = { '데이터가 지워졌는지는': new RegExp(`${NO}(?:deleted|lost|missing|gone|removed|loss)\\b`, 'i'), '침입이나 유출이 있었는지는': new RegExp(`${NO}(?:hack\\w*|breach\\w*|intru\\w+|leak\\w*|compromised)\\b`, 'i') };
// 붙이는 안내와 거의 같은 문장인지: 두 글자씩 끊어 겹치는 정도를 본다
const pairs = (s) => { const t = s.toLowerCase().replace(/[^가-힣a-z0-9]/g, ''); return new Set(Array.from({ length: Math.max(0, t.length - 1) }, (_, i) => t.slice(i, i + 2))); };
const same = (a, b) => { const y = pairs(b); return pairs(a).size >= 6 && a.split(/,\s*/).every((c) => { const x = pairs(c); let n = 0; for (const k of x) if (y.has(k)) n++; return n >= x.size * 0.8; }); };
// 답의 처음에 모른다는 말을 붙이고, 단정한 말을 바꾼다. 빼는 것은 모델이 되풀이한 같은 안내뿐이다. 첫 줄이 제목이면 그 아래에 붙인다
function admit(text, t, q) {
  let code = false; const note = /[가-힣]/.test(q) ? t.ko : t.en, lines = note.split(/(?<=\.)\s+/);
  const again = (s) => !/\[R\d+\]|\d/.test(s) && /지워|삭제|유실|보안|침입|유출|해킹|누가|조회해|백업|감사|값이|조사한 것/.test(s) && (s.replace(/[\s.]/g, '') === `${t.know}알 수 없습니다`.replace(/[\s.]/g, '') || lines.some((n) => same(s, n)) || (/^(?:현재 )?(?:Watching|와칭)/i.test(s) && /알 수 (?:는 )?없습니다\.?$/.test(s)));
  const all = String(text).split('\n'), body = all.flatMap((l) => {
    if (/^\s*(?:```|~~~)/.test(l)) { code = !code; return [l]; }
    if (code || /^\s*(?:#|$)/.test(l)) return [l];
    let s = l; if (RULES.has(t)) for (const [re, to] of RULES.get(t)) s = s.replace(re, (m, ...r) => (t.free.test(s.slice(0, r.find((x) => typeof x === 'number'))) || t.subj.test(m) ? (/^\s/.exec(m) || [''])[0] + `${t.know} ${to}` : m));
    if (!/[가-힣]/.test(s) && EN[t.know]) s = s.split(/(?<=[,;])(?=\s)|(?=\s(?:but|and|because|so)\s)|(?<=[.!?])(?=\s)/).map((c) => (EN[t.know].test(c) && !/cannot|can't|unable|whether|unknown/i.test(c) ? c.replace(/^(\s*(?:[-*]\s+)?(?:(?:but|and|because|so)\s)?)[\s\S]*?([,;.!?]?)$/, '$1Watching cannot tell this$2') : c)).join('');
    if (t.know.startsWith('침입')) s = level(s.replace(...LEAN), t);
    const m = /^(\s*(?:[-*>]\s+|\d+[.)]\s+)?)([\s\S]*)$/.exec(s), parts = m[2].split(/(?<=[.!?])\s+(?!\[R)/), kept = /^\s*\d/.test(m[1]) ? parts : parts.filter((p) => !again(p));
    return kept.length === parts.length ? [s] : kept.length ? [m[1] + kept.join(' ')] : [];
  });
  const out = body, left = out.some((l) => l.trim());
  const i = out.findIndex((l) => l.trim()), head = i >= 0 && /^#{1,4}\s/.test(out[i]);
  out.splice(head ? i + 1 : Math.max(0, i), 0, left ? note : note.replace(/\s(?:아래는 |What follows )[^.]*\.$/, ''), '');
  return (out.length < all.length + 2 ? tidy(out) : out).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
module.exports = { unseen, admit };
