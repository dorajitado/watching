// 사용법 안내: AI 가 "어떻게 추가해?", "알림 기준은 어디서 바꿔?" 같은 질문에 답할 때 읽는 글.
// 글을 따로 적어 두지 않고 제품이 이미 가진 것을 그대로 읽는다. 그래서 화면이나 문서를 고치면 답도 함께 바뀐다.
//   대상 추가      web/views/admin/add-guide.js (화면과 같은 파일) · 미들웨어는 템플릿(collector/templates)
//   그 밖의 사용법  docs/guide.html · README.md · web/menu.js (화면마다의 설명)
// 프로젝트 키 · 비밀번호는 여기에 들어오지 않는다: 빈칸 표시로 명령을 만들고, 키가 든 명령은 화면에서 복사하게 한다.
const fs = require('node:fs'), path = require('node:path');
const AddGuide = require('../../web/views/admin/add-guide.js');
const { AGENT_UPDATE, ADMIN_SAY, MENUS, MORE_SAY, MENU_HINT, ADMIN_MENU, PAGE_DESC, PAGES, ALSO, ADMIN_ALSO } = require('../../web/menu.js');

const { KINDS, DB, SAMPLES, MW_WORDS, JOB_HOW, JOB_NOTE, jobCode } = AddGuide;
const ROOT = path.join(__dirname, '..', '..');
const KEY = '<프로젝트 키>', PW = '<비밀번호>', ADDR = '<수집 서버 주소>';
// 답에 그대로 옮겨 적어도 말이 되게, 표시가 아니라 문장으로 적는다
const COPY = '이 명령은 "대상 추가" 화면에서 복사합니다.', HIDDEN = '이 명령은 관리자에게만 보입니다.';
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);

// ---------- HTML → 글 ----------
const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', nbsp: ' ', '#39': "'" };
const plain = (h) => String(h).replace(/<\/(button|option)>\s*(?=<\1)/g, ' · ').replace(/<(?:\/label|span|input|select)\b[^>]*>/g, ' ').replace(/<(?:br|\/p|\/li|\/tr|\/h\d|\/div|\/pre|\/ol|\/ul)\b[^>]*>/gi, '\n').replace(/<\/t[dh]>/gi, ' | ').replace(/<[^>]*>/g, '').replace(/&(lt|gt|amp|quot|nbsp|#39);/g, (_, k) => ENT[k])
  .replace(/[ \t]+/g, ' ').replace(/(?: \|)? *\n\s*/g, '\n').trim();

// ---------- 질문에서 무엇을 추가하려는지 찾기 ----------
const low = (s) => String(s || '').toLowerCase();
const has = (q, w) => (/^[\x20-\x7e]+$/.test(w) ? new RegExp(`(?<![a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`).test(q) : q.includes(w));
const LANG = { java: ['java', '자바', 'spring', '스프링', 'jsp', 'jar', 'kotlin', '코틀린'], node: ['node', 'nodejs', 'node.js', '노드', 'express', 'nest', 'nestjs', 'next.js'], python: ['python', '파이썬', 'flask', 'django', 'fastapi', 'gunicorn', 'uvicorn'], tomcat: ['tomcat', '톰캣'] };
// 이름이 분명한 것(제품 · 언어)이 먼저고, "서버" · "사이트" 같은 넓은 말은 나중이다. 도커는 다른 제품을 띄운 곳일 때가 많아 맨 나중에 본다
function pick(text, list) {
  const q = low(text), hits = [];
  for (const [k, d] of Object.entries(DB)) for (const w of [low(d.name), ...d.words.split(' ')]) if (w !== 'sql' && w !== 'server' && has(q, w)) hits.push({ kind: 'db', db: k, name: d.name, w: 400 + w.length });
  for (const t of list) for (const w of [low(t.name), t.id, ...(MW_WORDS[t.id] || '').split(' ')].filter((x) => x.length > 1)) if (has(q, w)) hits.push(t.guide && t.guide.go === 'app' ? { kind: 'app', sample: SAMPLES[t.id] ? t.id : undefined, name: t.name, w: 300 + w.length } : { tpl: t.id, name: t.name, w: (t.id === 'docker' ? 60 : 300) + w.length });
  for (const [k, words] of Object.entries(LANG)) for (const w of words) if (has(q, w)) hits.push({ kind: 'app', sample: k, name: SAMPLES[k][0], w: 200 + w.length });
  for (const [k, name, , , words] of KINDS) for (const w of [low(name), k, ...words.split(' ')]) if (w.length && has(q, w)) hits.push({ kind: k, name, w: (w === low(name) ? 100 : 50) + (k === 'server' ? 0 : 10) + w.length });
  hits.sort((a, b) => b.w - a.w);
  return hits[0] || null;
}

// ---------- 대상 추가 안내 ----------
// 화면의 안내를 그대로 만들되, 그리는 방법만 글로 바꿔 단계마다 나눠 담는다
function read(kind, { sample, db, os, place, project, admin }) {
  const steps = [], more = [];
  let intro = '';
  const ui = {
    seg: (key, now, l) => ` ${l.map((x) => x[1]).join(' · ')} 가운데 고릅니다. `,
    code: (id) => `\u0001${id}\u0002`,
    field: (label, key, v, attr, note) => (key === 'addr' ? '' : ` "${label}" 칸을 채웁니다${note ? ` (${note})` : ''}. `), // 수집 서버 주소는 화면이 채워 준다
    step: (n, title, body, note = '') => { steps.push([title, note, body]); return ''; },
    more: (title, body) => { more.push([title, body]); return ''; },
    head: (title, note) => { intro = note || ''; return ''; },
  };
  const S = { kind, place, os, addr: ADDR, name: '', cmd: '', sample: SAMPLES[sample] ? sample : 'java', auto: false, bg: true, db: { type: db || 'pg', host: '', port: '', base: '', pw: PW }, dnet: '', net: { host: '', comm: '' }, was: new Set() };
  const P = () => ({ ...project, key: KEY, browserKey: KEY, caSha256: '', selfSigned: false, addrs: [], attach: 1 });
  const G = AddGuide.create(S, { P, esc: (s) => String(s == null ? '' : s), ui });
  const rest = plain(G.VIEWS[kind]()), codes = G.CODES[kind] ? G.CODES[kind]() : {};
  // 주소의 비밀번호 자리는 글자가 바뀌어 들어가므로(%3C…) 그것도 본다
  const secret = (c) => c.includes(KEY) || c.includes(encodeURIComponent(PW));
  const fill = (h) => plain(h).replace(/\u0001(\w+)\u0002/g, (_, id) => (codes[id] == null ? '' : secret(codes[id]) ? ` ${admin ? COPY : HIDDEN} ` : `\n${codes[id]}\n`)).replace(/((?:이 명령은|명령은)[^.]*\.)(?:\s*\1)+/g, '$1').replace(/ +/g, ' ').trim();
  const rows = (h) => [...h.matchAll(/<tr><td>([\s\S]*?)<\/td><td>([\s\S]*?)<\/td><\/tr>/g)].map((m) => ({ 증상: fill(m[1]), 할_일: fill(m[2]) }));
  const fix = more.filter(([t]) => /안 될 때/.test(t)).flatMap(([, h]) => rows(h));
  return {
    소개: fill(intro), 단계: steps.map(([t, note, body], i) => `${i + 1}. ${fill(t)}${note ? ` (${fill(note)})` : ''}${fill(body) ? `: ${fill(body)}` : ''}`), 내용: rest, 주의: steps.some(([, , b]) => b.includes('addWarn')) ? plain(G.warn()) : '',
    잘_안_될_때: fix, 더: more.filter(([t]) => !/안 될 때/.test(t)).map(([t, h]) => `${fill(t)}: ${clip(fill(h), 300)}`),
    codes, secret,
  };
}

const ASK = '대상 추가는 관리자만 할 수 있습니다. 관리자에게 부탁하세요.'; // 모델이 빠뜨려도 화면이 답 앞에 늘 보여 준다
// what: 질문이나 이름 · list: 미들웨어 템플릿 · project: { port, external, platform }
function add(what, { list, os, place, project, admin }) {
  const hit = pick(what, list), out = {};
  const who = admin ? '' : '대상 추가는 관리자만 할 수 있습니다. 이 사람은 보기 전용이라 명령이 보이지 않습니다. 순서만 짧게 알려 주고 관리자에게 부탁하라고 하세요. 단추를 누르거나 명령을 복사하라고 하지 마세요';
  if (!hit) {
    return { ref: { kind: 'add', name: '', label: '대상 추가', go: admin ? '대상 추가 화면 열기' : undefined, tell: admin ? undefined : ASK }, say: '추가할 수 있는 대상', data: {
      안내: '무엇을 추가할지 분명하지 않습니다. 아래에서 고를 수 있는 것을 짧게 보여 주고 어떤 것인지 물어보세요', 권한: who,
      여는_곳: '왼쪽 아래 "＋ 대상 추가"', 추가할_수_있는_것: KINDS.map(([, n, d, how]) => `${n}: ${d} (${how})`), 데이터베이스_종류: Object.values(DB).map((d) => d.name).join(' · '), 미들웨어: list.map((t) => t.name).join(' · '),
    } };
  }
  const where = `왼쪽 아래 "＋ 대상 추가" > ${hit.tpl ? hit.name : KINDS.find((k) => k[0] === hit.kind)[1]}`;
  const KEYED = admin ? '복사하라고 적힌 명령에는 프로젝트 키가 들어 있어 여기에 없습니다. 만들어 내지 말고, 답 아래의 "대상 추가 화면 열기" 단추를 눌러 복사하라고 알려 주세요' : '';
  const go = admin ? '대상 추가 화면 열기' : undefined, tell = admin ? undefined : ASK;
  if (hit.tpl) {
    const t = list.find((x) => x.id === hit.tpl), step = [];
    const g = t.guide;
    if (g) Object.assign(out, { 안내글: g.text, 설정: g.code });
    else {
      if (t.prep) step.push(`준비: ${t.prep.text}`);
      step.push(`주소 입력: 이름과 주소를 넣습니다. 예: ${AddGuide.mwAddr(t)}. ${AddGuide.mwNote(t)}`, '확인: "연결 확인"을 누르면 값이 읽히는지 보여 줍니다. 읽히면 "추가"가 켜집니다. 안 되면 그 이유가 그 자리에 나옵니다');
    }
    return { ref: { kind: 'add', name: '', add: { tpl: t.id }, label: `대상 추가 · ${t.name}`, go, tell }, say: `${t.name} 추가 방법`, data: {
      대상: t.name, 볼_수_있는_것: t.desc, 권한: who, 여는_곳: where, ...out, 단계: step.map((s, i) => `${i + 1}. ${s}`), ...(t.prep ? { 준비할_때_넣는_설정: t.prep.code } : {}), 제한: t.limit,
      로그도_보려면: t.logs ? '추가한 뒤 그 대상의 "연결 설정" 메뉴에서 로그 파일을 고릅니다. 그 서버에 서버 에이전트가 있어야 합니다' : '',
    } };
  }
  const o = { sample: hit.sample, db: hit.db, os: os === 'windows' ? 'win' : 'unix', place: { same: 'here', docker: 'docker' }[place] || 'other', project, admin };
  const r = read(hit.kind, o), kindName = KINDS.find((k) => k[0] === hit.kind)[1];
  if (hit.kind === 'app') {
    out.언어별_다시_켜는_명령 = Object.fromEntries(Object.entries(SAMPLES).filter(([k]) => !hit.sample || k === hit.sample).map(([k, v]) => [v[0], { 리눅스: read('app', { ...o, sample: k, os: 'unix' }).codes.run, 윈도우: read('app', { ...o, sample: k, os: 'win' }).codes.run }]));
    if (!hit.sample) out.되물을_것 = '어떤 언어인지 적혀 있지 않습니다. 순서는 모두 같고 다시 켜는 명령만 다릅니다. 순서와 언어별 명령을 먼저 보여 준 뒤, 어떤 언어로 만든 애플리케이션인지 마지막에 물어보세요';
  }
  if (hit.kind === 'db' && !hit.db) {
    out.계정_만드는_SQL = Object.fromEntries(Object.values(DB).map((d) => [d.name, d.sql(PW)]));
    out.되물을_것 = '어떤 DB 인지 적혀 있지 않습니다. 순서를 먼저 짧게 보여 준 뒤 어떤 DB 인지 물어보세요';
    r.단계 = r.단계.map((s) => s.replace(`\n${DB.pg.sql(PW)}\n`, ' DB 마다 다릅니다. 계정_만드는_SQL 을 보세요 ').replace(DB.pg.sql(PW), 'DB 마다 다릅니다. 계정_만드는_SQL 을 보세요'));
  }
  if (hit.kind === 'job') out.추가한_뒤_작업에_붙일_명령 = Object.fromEntries(JOB_HOW.map(([k, n]) => [n, `${jobCode(k, '<추가하면 화면에 나오는 주소>', {})}\n(${JOB_NOTE[k]})`]));
  const text = r.단계.join('\n') + r.내용;
  return { ref: { kind: 'add', name: '', add: { kind: hit.kind, db: hit.db, sample: hit.sample }, label: `대상 추가 · ${hit.name}`, go, tell }, say: `${hit.name} 추가 방법`, data: {
    대상: hit.name === kindName ? kindName : `${kindName} (${hit.name})`, 권한: who, 여는_곳: where, 소개: r.소개, 단계: r.단계, 내용: r.내용, ...out, 주의: r.주의, 비밀번호_자리: hit.kind === 'db' ? `SQL 의 ${PW} 자리에는 정한 비밀번호를 넣습니다.${admin ? ' 화면의 SQL 에는 이미 채워져 있습니다' : ''}` : '', 키가_든_명령: text.includes(COPY) ? KEYED : '', 잘_안_될_때: r.잘_안_될_때, 더: r.더,
  } };
}

// ---------- 그 밖의 사용법 ----------
// 문서를 제목마다 나눈다. 배포한 곳에 문서가 없으면 화면 설명만으로 답한다
// 키 자리가 빈 명령은 그대로 실행할 수 없으므로 어디에서 복사하는지로 바꾼다
const noKey = (s) => s.replace(/\\\n\s*/g, ' ').split('\n').map((l) => (/<(?:키|프로젝트 키)>/.test(l) ? COPY : l)).join('\n');
let DOCS = null;
function docs() {
  if (DOCS) return DOCS;
  const out = [], put = (from, title, body) => { if (body.length > 20 && !/의 구성$|^(폴더|문서|목차)$|아직 확인되지 않은/.test(title)) out.push({ title, body: clip(noKey(body), 1600), from }); };
  const file = (f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { return ''; } };
  const h = file('docs/guide.html').replace(/^[\s\S]*?<body[^>]*>/, '').split(/(?=<h[23]\b)/);
  let top = '';
  for (const x of h.slice(1)) { const m = /^<h([23])[^>]*>([\s\S]*?)<\/h\1>([\s\S]*)$/.exec(x); if (!m) continue; const t = plain(m[2]).replace(/^\d+\.\s*/, ''); if (m[1] === '2') top = t; put('설치 안내', m[1] === '2' ? t : `${top} > ${t}`, plain(m[3])); }
  let fence = false, cur = null; top = '';
  for (const l of file('README.md').split('\n')) {
    if (/^```/.test(l)) fence = !fence;
    const m = !fence && /^(#{2,3})\s+(.+)/.exec(l);
    if (m) { if (cur) put('README', cur.t, cur.b.join('\n').trim()); if (m[1].length === 2) top = m[2]; cur = { t: m[1].length === 2 ? m[2] : `${top} > ${m[2]}`, b: [] }; } else if (cur) cur.b.push(l);
  }
  if (cur) put('README', cur.t, cur.b.join('\n').trim());
  return (DOCS = out);
}
const KIND_KO = { app: '애플리케이션', server: '서버', game: '게임', url: 'URL', job: '정기 작업', db: '데이터베이스', net: '네트워크 장비', mw: '미들웨어', web: '브라우저' };
const PLACES = [
  ...PAGES.map(([id, n, also]) => ({ page: id, title: n, where: `왼쪽 메뉴 > ${n}`, body: PAGE_DESC[id] || '', also })),
  ...ADMIN_MENU.map(([id, n]) => ({ page: id, title: n, where: `왼쪽 아래 관리 > ${n}`, body: [PAGE_DESC[id] || ADMIN_SAY[id] || '', id === 'agents' ? `바꾸는 방법: ${Object.entries(AGENT_UPDATE).map(([k, x]) => `${{ server: '서버', node: 'Node.js 애플리케이션', java: 'Java 애플리케이션', python: 'Python 애플리케이션', db: 'DB', net: '네트워크 장비' }[k]}: ${x}`).join(' / ')} 등록 명령은 "대상 추가" 화면에 있습니다.` : ''].filter(Boolean).join(' '), also: ADMIN_ALSO[id] || '' })),
  ...Object.entries(MENUS).flatMap(([k, l]) => l.map(([id, n]) => ({ title: `${KIND_KO[k]} ${n}`, where: `왼쪽 목록에서 ${KIND_KO[k]} 하나를 고른 뒤 > ${n}`, body: (MENU_HINT[k] || {})[id] || MORE_SAY[id] || '', also: ALSO[id] || '' }))),
];

// 같은 뜻의 다른 말을 화면에 적힌 말로 바꾼다
const SAME = [[/어플리케이션|어플|(?<![가-힣])앱/g, '애플리케이션'], [/알람|노티/g, '알림'], [/임계치|임계값|기준값/g, '기준'], [/슬랙/g, 'slack'], [/이메일|이멜/g, '메일'], [/비번|패스워드/g, '비밀번호'], [/디비/g, 'db'], [/올라마/g, 'ollama'], [/에스에스엘/g, 'https'], [/업뎃|버전업/g, '업데이트']];
const STOP = /^(?:방법|알려|알려줘|알려주세요|어떻게|어디|어디서|어디에|어디에서|무엇|뭐야|하는|하려면|하고|싶어|해줘|해야|있어|있나요|되나요|돼|이거|그거|watching|는|은|를|을|the|how|to|좀|제발|수|할)$/;
const words = (q) => { let s = low(q); for (const [re, to] of SAME) s = s.replace(re, to); return [...new Set(s.split(/[^0-9a-z가-힣]+/).filter((w) => w && !STOP.test(w)))]; };
// 우리말은 조사가 붙어 낱말이 그대로 맞지 않는다: 두 글자씩 잘라 견준다
const parts = (w) => (/^[0-9a-z]+$/.test(w) ? [w] : [...w].length < 2 ? [] : [...w].slice(0, -1).map((c, i) => c + [...w][i + 1]));
function find(q, list, n) {
  const want = [...new Set(words(q).flatMap(parts))], said = words(q).join(''), text = list.map((d) => [low(`${d.title} ${d.also || ''}`), low(d.body)]);
  const rare = new Map(want.map((g) => [g, Math.log(1 + list.length / (1 + text.filter(([t, b]) => t.includes(g) || b.includes(g)).length))]));
  return list.map((d, i) => [want.reduce((s, g) => s + rare.get(g) * ((text[i][0].includes(g) ? 3 : 0) + Math.min(3, text[i][1].split(g).length - 1) * 0.6), said.includes(low(d.title).replace(/ /g, '')) ? 6 : 0), d]) // 화면의 이름을 그대로 말했으면 그 화면이 먼저다
   .filter(([s]) => s > 2).sort((a, b) => b[0] - a[0]).slice(0, n).map(([, d]) => d);
}
function howTo(q, open) {
  const places = PLACES.filter((p) => !p.page || open(p.page)), at = find(q, places, 4), doc = find(q, docs(), 3), first = at.find((p) => p.page && p.page !== 'roadmap');
  return { ref: first ? { kind: first.page, name: '', label: first.title, go: `${first.title} 화면 열기` } : { kind: 'home', name: '', label: '전체 현황' }, say: `사용법 "${clip(q, 40)}"`, data: {
    여는_곳: at.length ? at[0].where : '', 화면: at.map((p) => `${p.where}${p.body ? `: ${p.body}` : ''}`), 설명서: doc.map((d) => ({ 제목: d.title, 내용: d.body })),
    안내: at.length || doc.length ? '여기에 적힌 것으로만 답하고, 없는 단추나 설정을 지어내지 마세요. 모자라면 모른다고 하고 가장 가까운 화면을 알려 주세요' : '맞는 설명을 찾지 못했습니다. 아래의 화면과 설명서 제목 가운데 가까운 것을 알려 주고, 확실하지 않다고 말하세요',
    ...(at.length || doc.length ? {} : { 화면_이름: places.filter((p) => p.page).map((p) => p.where).join(' · '), 설명서_제목: docs().map((d) => d.title).join(' · ') }),
  } };
}

// 명령 칸의 모양을 맞춘다. 모델은 "* ```", "설명: ```", "명령```" 처럼 글과 붙여 열고 닫기도 해서, 그대로 두면 칸과 글이 뒤바뀐다.
// 여는 줄과 닫는 줄을 따로 두고, 칸 안의 들여쓰기를 없앤다. 닫히지 않는 칸과 한 줄 안에서 열고 닫은 것은 건드리지 않는다
function fences(text) {
  const L = String(text).split('\n'), out = [];
  for (let i = 0; i < L.length; i++) {
    const m = /^([^`]*)```([\w.+-]*)\s*$/.exec(L[i]);
    let end = -1;
    if (m) for (let k = i + 1; k < L.length && end < 0; k++) if (/^[^`]*```\s*$/.test(L[k])) end = k;
    if (end < 0) { out.push(L[i]); continue; }
    const tail = L[end].replace(/```\s*$/, ''), body = [...L.slice(i + 1, end), ...(tail.trim() ? [tail] : [])], pad = Math.min(...body.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length), 99);
    if (m[1].replace(/^\s*(?:(?:[-*•]|\d+[.)])(?:\s+|$))+/, '').trim()) out.push(m[1].trimEnd());
    out.push('```' + m[2], ...body.map((l) => l.slice(pad)), '```');
    i = end;
  }
  return out.join('\n');
}

// 사용법 답 다듬기: 명령 칸에는 실행할 것만 남긴다. "화면에서 복사합니다" 같은 안내가 명령 칸에 들어가면 그대로 복사되므로 밖으로 꺼낸다
const TELL = /(?:화면에서|단추).{0,12}복사|관리자에게만 보입니다|칸을 채웁니다|가운데 고릅니다/;
// "리눅스: ./watching/run …" 처럼 칸 안에 붙은 이름표도 꺼낸다
const TAG = /^\s*(?:[-*•]\s+)?((?:[가-힣]|Linux|Windows|macOS|Java|Node\.js|Python|Tomcat)[^:"'`=]{0,30}):(?:\s+(\S.*))?$/i;
const unmix = (text) => text.replace(/^```([^\n`]*)\n([\s\S]*?)\n?```$/gm, (all, lang, body) => {
  const out = []; let run = [], moved = false;
  const flush = () => { if (run.some((l) => l.trim())) out.push(`\`\`\`${lang}`, ...run, '```'); run = []; };
  for (const l of body.split('\n')) {
    const t = TELL.test(l) ? [0, l.trim().replace(/^(?:#|--|\/\/)\s*/, '')] : TAG.exec(l);
    if (!t) { run.push(l); continue; }
    moved = true; flush(); out.push(t[0] === 0 ? t[1] : `${t[1].trim()}:`);
    if (t[2]) run.push(t[2]);
  }
  flush();
  return moved ? out.join('\n') : all;
}).replace(/(`+)([^`\n]+)\1/g, (all, q, x) => (TELL.test(x) ? x.trim() : all));

// ---------- 어떤 질문인가 ----------
// 로컬 모델은 어느 조회를 쓸지 고르는 힘이 약해, 사용법 질문인지 여기서 먼저 가려 필요한 안내를 챙겨 준다
const LOST = /(?:데이터|값|기록|수치|목록|화면|연결|수집|로그|아무것도|대시보드).{0,14}(?:안|못)\s?(?:와|오|온|옴|떠|뜨|뜬|나|보|들어|되|돼|됨|잡|받)|(?:안|못)\s?(?:떠|뜨|나와|나오|보여|보이|들어와|잡혀)|연결.{0,5}(?:안|끊|실패)|(?:오지|뜨지|나오지|보이지|들어오지|나타나지|되지)\s?않|no data/;
const ADD = /추가(?!된|한|로\s?확인)|추가하|붙이|붙여|붙일|설치|등록|연동|모니터링하|연결\s?(?:방법|하려|하고|하는|해|은|을)|어떻게.{0,12}(?:연결|모니터링)|install|set ?up|\badd\b/;
const ADDED = /추가|붙였|붙인|설치|등록|연동|연결/;
const CAUSE = /왜|원인|이유|고치|고쳐|해결|느려|느린|느리|장애|급증|죽었|멈췄|높아|올라갔/;
const HOW = /방법|사용법|쓰는\s?법|하는\s?법|하려면|어떻게.{0,16}(?:설정|바꾸|바꿔|변경|받|보내|켜|끄|꺼|만들|봐|보나|보는|봐야|쓰|써|지우|삭제|하지|해요|하나|업데이트|올리)|어디서.{0,14}(?:설정|바꾸|바꿔|변경|켜|끄|꺼|봐|보|하|만들)|어디에\s?있|설정.{0,8}(?:하고|알려|어디)|무엇을 할 수|뭘 할 수|뭐 할 수|how (?:do|can|to)/;
function intent(q, list, prev) {
  const s = low(q), hit = pick(s, list);
  if (LOST.test(s) && !/느려|느린|느리/.test(s) && (hit || ADDED.test(s) || /데이터|목록|수집/.test(s))) return { lost: true, add: !!hit };
  if (prev && hit && s.length < 60 && !CAUSE.test(s)) return { add: true }; // "어떤 언어인가요?" 에 "자바요"라고 답한 것
  if (CAUSE.test(s)) return null;
  if (ADD.test(s) && (hit || /대상|무엇|무얼|뭐|뭘/.test(s) || words(s).every((w) => ADD.test(w))) && !/알림|기준|사용자|계정|조건/.test(s)) return { add: true };
  return HOW.test(s) || ADD.test(s) ? { how: true } : null;
}

// ---------- 연결 상태 ----------
// 추가했는데 데이터가 안 오는 까닭을 실제 상태에서 찾는다. 이미 받아 둔 상태만 읽고, 그쪽에 접속해 보지 않는다
function connections(S, me, can, project, at) {
  const now = Date.now(), quiet = Math.max(60, (S.rules.silent && S.rules.silent.value) || 0) * 1000, ago = (t) => { const m = Math.round((now - t) / 60000); return m < 1 ? '방금' : m < 120 ? `${m}분 전` : m < 2880 ? `${Math.round(m / 60)}시간 전` : `${Math.round(m / 1440)}일 전`; };
  const info = new Map(S.agents.list(can).map((a) => [`${a.kind}:${a.name}`, a])), dbs = S.dbmon.snapshot(), nets = S.netmon.snapshot(), mws = S.mwmon.snapshot(), jobs = S.jobmon.snapshot();
  const rows = [...S.targets.values()].filter((t) => can(t.kind, t.name)).map((t) => {
    const a = info.get(`${t.kind}:${t.name}`) || {}, L = ((t.kind === 'db' ? dbs : t.kind === 'net' ? nets : t.kind === 'mw' ? mws : jobs)[t.name] || {}).last;
    let bad = '', last = t.last;
    if (t.kind === 'mw') { last = L ? L.t : 0; bad = !L ? '아직 한 번도 읽지 못했습니다' : L.ok ? '' : `수집 서버가 상태 주소를 읽지 못했습니다: ${L.error || '이유 없음'}`; }
    else if (t.kind === 'url') { const c = (S.urlChecks.get(t.name) || []).at(-1); last = c ? c.t : 0; bad = c && !c.ok ? `주소가 응답하지 않습니다: ${c.error || c.status || ''}` : ''; }
    else if (t.kind === 'job') { const j = jobs[t.name] || {}; last = L ? L.t : 0; bad = !L ? '작업이 신호를 보낸 적이 없습니다. 작업 끝에 명령을 붙였는지 보세요' : { fail: '마지막 실행이 실패했습니다', late: '제때 신호가 오지 않았습니다', long: '너무 오래 돌고 있습니다' }[j.state] || ''; }
    else if (t.kind === 'web') bad = '';
    else if (now - t.last > quiet) bad = t.kind === 'app' ? '데이터가 끊겼습니다. 애플리케이션이 꺼졌거나 run 을 붙이지 않고 다시 켠 것일 수 있습니다' : '데이터가 끊겼습니다. 그 PC 나 그곳의 프로그램이 꺼졌거나, 수집 서버에 닿지 못하는 것일 수 있습니다';
    else if (L && L.down) bad = `프로그램은 살아 있지만 ${t.kind === 'db' ? 'DB' : '장비'}에 접속하지 못합니다: ${L.down}`;
    else if (t.kind === 'db' && L && (L.limits || []).length) bad = '데이터는 오지만 모니터링 계정의 권한이 모자라 일부가 비어 있습니다';
    return { bad, row: Object.fromEntries(Object.entries({ 종류: KIND_KO[t.kind], 이름: t.name, 상태: bad ? '문제 있음' : '정상', 까닭: clip(bad, 300), 마지막_수신: last ? `${at(last)} (${ago(last)})` : '없음', 도는_곳: a.host, 실행_환경: a.rt, 에이전트_버전: a.state === 'old' ? '옛 버전. 관리 > 에이전트에서 업데이트 방법을 볼 수 있습니다' : '' }).filter(([, v]) => v)) };
  }).sort((x, y) => !!y.bad - !!x.bad);
  const r = me.role === 'admin' && S.rejected && now - S.rejected.t < 86400000 ? S.rejected : null;
  return { ref: { kind: 'agents', name: '', label: '에이전트' }, say: '연결 상태', data: {
    수집_서버: { 포트: project.port, 다른_PC_의_데이터: project.external ? '받습니다. 방화벽에서 이 포트가 열려 있어야 합니다' : '받지 않습니다. 이 PC 안에서 온 것만 받습니다. 다른 서버에서 보내려면 collector/project.json 에 "host": "0.0.0.0" 을 넣고 수집 서버를 다시 켜야 합니다' },
    거부한_데이터: r ? `${at(r.t)} (${ago(r.t)}) ${r.from} 에서 온 데이터를 거부했습니다. ${r.key ? '프로젝트 키가 맞지 않습니다' : '프로젝트 키가 없습니다'}. "대상 추가" 화면에서 명령을 다시 복사해 실행해야 합니다` : me.role === 'admin' ? '하루 안에 없음' : undefined,
    읽는_법: '찾는 대상이 아래에 없으면 데이터가 한 번도 도착하지 않은 것입니다. 이때는 add_guide 의 "잘_안_될_때"를 순서대로 확인하게 합니다',
    문제_있는_대상_수: rows.filter((x) => x.bad).length, 대상: rows.length ? rows.map((x) => x.row) : '없음',
  } };
}

module.exports = { fences, unmix, add, howTo, intent, connections, KEY };
