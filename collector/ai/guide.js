// 사용법 안내: AI 가 "어떻게 추가해?", "알림 기준은 어디서 바꿔?" 같은 질문에 답할 때 읽는 글.
// 글을 따로 적어 두지 않고 제품이 이미 가진 것을 그대로 읽는다. 그래서 화면이나 문서를 고치면 답도 함께 바뀐다.
//   대상 추가      web/views/admin/add-guide.js (화면과 같은 파일) · 미들웨어는 템플릿(collector/templates)
//   그 밖의 사용법  web/guide/*.md (화면의 "사용자 가이드"와 같은 글) · README.md · web/menu.js (화면마다의 설명)
// 프로젝트 키 · 비밀번호는 여기에 들어오지 않는다: 빈칸 표시로 명령을 만들고, 키가 든 명령은 화면에서 복사하게 한다.
const fs = require('node:fs'), path = require('node:path');
const AddGuide = require('../../web/views/admin/add-guide.js'), GuideMd = require('../../web/views/guide/guide-md.js');
const { AGENT_UPDATE, ADMIN_SAY, MENUS, MORE_TABS, MORE_SAY, DO, ASKED, HOW_MORE, ADMIN_DOES, MENU_HINT, ADMIN_MENU, PAGE_DESC, PAGES, ALSO, ADMIN_ALSO } = require('../../web/menu.js');

const { KINDS, URL_HOW, DB, SAMPLES, MW_WORDS, JOB_HOW, JOB_NOTE, jobCode } = AddGuide;
const ROOT = path.join(__dirname, '..', '..');
const KEY = '<프로젝트 키>', PW = '<비밀번호>', ADDR = '<수집 서버 주소>';
// 답에 그대로 옮겨 적어도 말이 되게, 표시가 아니라 문장으로 적는다
const COPY = '이 명령은 "대상 추가" 화면에서 복사합니다.', HIDDEN = '이 명령은 관리자에게만 보입니다.';
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
// 명령이 가운데에서 잘리면 틀린 명령이 된다: 줄이 끝나는 곳에서 자른다
const clipLines = (s, n) => { if (s.length <= n) return s; const at = s.lastIndexOf('\n', n); return `${s.slice(0, at > 0 ? at : n)}\n(나머지는 "대상 추가" 화면에 있습니다)`; };

// ---------- HTML → 글 ----------
const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', nbsp: ' ', '#39': "'" };
const plain = (h) => String(h).replace(/<\/(button|option)>\s*(?=<\1)/g, ' · ').replace(/<(?:\/label|span|input|select)\b[^>]*>/g, ' ').replace(/<(?:br|\/p|\/li|\/tr|\/h\d|\/div|\/pre|\/ol|\/ul)\b[^>]*>/gi, '\n').replace(/<\/t[dh]>/gi, ' | ').replace(/<[^>]*>/g, '').replace(/&(lt|gt|amp|quot|nbsp|#39);/g, (_, k) => ENT[k])
  .replace(/[ \t]+/g, ' ').replace(/\( /g, '(').replace(/(?: \|)? *\n\s*/g, '\n').trim();

// 입력 칸 · 고르는 단추 · 체크 칸을 사람이 할 일로 바꾼다. 그대로 글로 만들면 이름표만 남아, 고를 것이 이미 정해진 사실처럼 읽힌다
const attrOf = (t, k) => (new RegExp(`(?:^|\\s)${k}="([^"]*)"`).exec(t) || [])[1] || '';
const hint = (v, ph) => (v !== '' ? `기본 ${v}` : !ph ? '' : /비워|예:/.test(ph) ? ph : `비워 두면 ${ph}`);
const notes = (...l) => { const x = l.filter(Boolean); return x.length ? ` (${x.join(' · ')})` : ''; };
const forms = (h) => String(h)
  .replace(/<div class="quick"[^>]*>((?:<button class="chip"[^>]*data-set="[^>]*>[^<]*<\/button>)+)<\/div>/g, (_, b) => `${[...b.matchAll(/>([^<]+)<\/button>/g)].map((m) => `"${m[1]}"`).join(' · ')} 가운데 고릅니다.\n`)
  .replace(/<div class="seg"[^>]*>([\s\S]*?)<\/div>/g, (_, b) => ` ${[...b.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => `"${m[1]}"`).join(' · ')} 가운데 고릅니다.\n`)
  .replace(/<div class="days">[\s\S]*?<\/div>/g, ' ')
  .replace(/<label class="ck"><input type="checkbox"([^>]*)><span>([\s\S]*?)<\/span>/g, (_, a, t) => `\n선택: "${t}" (${/\bchecked\b/.test(a) ? '기본 켜짐' : '기본 꺼짐. 원할 때만 켭니다'}) `)
  .replace(/<label>([^<]*?)\s*(?:<span class="note">([^<]*)<\/span>)?(?:<span class="quick"[^>]*>)?<input([^>]*)>(?:<select[^>]*>([\s\S]*?)<\/select><\/span>)?(?:<span class="note">([^<]*)<\/span>)?<\/label>/g, (_, t, n1, a, sel, n2) => {
    const ph = attrOf(a, 'placeholder'), v = attrOf(a, 'value'), ex = /\brequired\b/.test(a) ? (ph ? (/예:/.test(ph) ? ph : `예: ${ph}`) : '') : hint(v, ph);
    const opts = sel ? [...sel.matchAll(/<option([^>]*)>([^<]*)</g)] : [], unit = opts.map((m) => m[2] + (/selected/.test(m[1]) ? '(기본)' : '')).join(' · ');
    return `\n"${t.trim()}" 칸을 채웁니다${notes((n1 || '').replace(/비워 두면 회색 글자를 씁니다/, ''), ex, unit && `단위: ${unit}`, n2)}. `;
  });

// ---------- 질문에서 무엇을 추가하려는지 찾기 ----------
const low = (s) => String(s || '').toLowerCase();
const has = (q, w) => (/^[\x20-\x7e]+$/.test(w) ? new RegExp(`(?<![a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`).test(q) : q.includes(w));
const LANG = { java: ['java', '자바', 'spring', '스프링', 'jsp', 'jar', 'kotlin', '코틀린'], node: ['node', 'nodejs', 'node.js', '노드', 'express', 'nest', 'nestjs', 'next.js'], python: ['python', '파이썬', 'flask', '플라스크', 'django', '장고', 'fastapi', 'gunicorn', 'uvicorn'], tomcat: ['tomcat', '톰캣'] };
const NOT_YET = /(?<![a-z])(?:php|golang|go(?![a-z])|ruby|rails|rust|c#|\.net(?![a-z])|asp\.net)|닷넷|루비|라라벨/; // 붙이는 방법이 없는 언어
// 어디에서 도는지 적혀 있으면 그 안내를 준다. 여러 번 말했으면 나중에 한 말을 따른다
const last = (q, l) => l.map(([v, re]) => [v, Math.max(-1, ...[...q.matchAll(re)].map((m) => m.index))]).filter(([, i]) => i >= 0).sort((a, b) => b[1] - a[1]).map(([v]) => v)[0];
const osOf = (q) => last(low(q), [['windows', /윈도우|윈도|windows|powershell|파워셸|파워쉘/g], ['linux', /리눅스|linux|우분투|ubuntu|centos|데비안|debian|macos|맥북|맥에/g]]);
const PLACE_WORDS = /윈도우|윈도|windows|리눅스|linux|우분투|ubuntu|centos|데비안|debian|macos|맥북|도커|컨테이너|docker|container|(?:다른|같은|이|내)\s?(?:pc|피시|컴퓨터|서버|곳)|원격/g;
const placeOf = (q) => last(low(q), [['docker', /도커|컨테이너|docker|container/g], ['same', /같은\s?(?:pc|피시|컴퓨터|서버|곳)|이\s?pc|이\s?컴퓨터|내\s?(?:pc|컴퓨터)|same (?:pc|server|machine)/g], ['other', /다른\s?(?:pc|피시|컴퓨터|서버|곳)|원격|another (?:pc|server|machine)/g]]);
// "web-02", "api01", "job-runner"는 사람이 붙인 이름이다. 그 안의 web · api 로 종류를 짐작하지 않는다
const nameless = (q) => q.replace(/(?<![a-z0-9])(?:web|was|db|api|app|job|batch|net|url|http|host|srv|svc|rum|game|gpu|dev|prod|stg|test)(?:[-_][a-z0-9]+)+|(?<![a-z0-9])(?:web|was|db|api|app|job|batch|net|host|srv|dev|prod|test)\d+(?![a-z0-9])|(?<![a-z0-9])[a-z0-9가-힣]+[-_](?:web|was|db|api|app|job|batch|svc|srv|\d+)(?![a-z0-9])(?=\s?(?:서버|server))/g, (w) => (/server/.test(w) ? ' server ' : ' '));
// 이름이 분명한 것(제품 · 언어)이 먼저고, "서버" · "사이트" 같은 넓은 말은 나중이다. 도커는 다른 제품을 띄운 곳일 때가 많아 맨 나중에 본다
function pick(text, list) {
  // 어디에서 도는지 말한 것은 무엇을 추가하는지가 아니다
  const q = nameless(low(text)).replace(/ms sql|sql-server/g, 'mssql').replace(/\S+\s?말고/g, ' ').replace(/(?:같은|다른)\s?서버(?!\s?(?:도|를)?\s?(?:추가|등록|연결))|수집\s?서버|서버\s?실|same server|another server/g, ' '), hits = [];
  for (const [k, d] of Object.entries(DB)) for (const w of [low(d.name), ...d.words.split(' ')]) if (w !== 'sql' && w !== 'server' && has(q, w)) hits.push({ kind: 'db', db: k, name: d.name, w: 400 + w.length });
  for (const t of list) for (const w of [low(t.name), t.id, ...(MW_WORDS[t.id] || '').split(' ')].filter((x) => x.length > 1)) if (has(q, w)) hits.push(t.guide && t.guide.go === 'app' ? { kind: 'app', sample: SAMPLES[t.id] ? t.id : undefined, name: t.name, w: 300 + w.length } : { tpl: t.id, name: t.name, w: (t.id === 'docker' ? 60 : 300) + w.length });
  for (const [k, words] of Object.entries(LANG)) for (const w of words) if (has(q, w)) hits.push({ kind: 'app', sample: k, name: SAMPLES[k][0], w: 200 + w.length });
  for (const [k, name, , , words] of KINDS) for (const w of [low(name), k, ...words.split(' ')]) if (w.length && !(k === 'db' && (w === 'server' || w === 'sql')) && has(q, w)) hits.push({ kind: k, name, w: k === 'server' ? 30 + w.length : (w === low(name) ? 100 : ['서비스', 'api', '사이트'].includes(w) ? 20 : 50) + 10 + w.length }); // "서버"는 어디에나 붙는 말이라 다른 것이 있으면 그것이 먼저다
  if (/(?:게임|웹|web|game|메일|파일|개발|운영|test|테스트)\s?(?:서버|server)(?!에서)/.test(q)) hits.push({ kind: 'server', name: '서버', w: 150 });
  const other = NOT_YET.exec(q);
  if (other) hits.push({ kind: 'app', name: '애플리케이션', no: other[0], w: 250 });
  if (/백업|배치|크론|(?<![a-z])cron|정기\s?작업|스케줄/.test(q)) hits.push({ kind: 'job', name: '정기 작업', w: 450 }); // "MySQL 백업 작업"은 MySQL 이 아니라 그 작업이다
  hits.sort((a, b) => b.w - a.w);
  return hits[0] || null;
}

// 직접 만든 템플릿은 고객이 쓴 글이라 비밀번호가 어떤 모양으로든 들어 있을 수 있다. 가리려 하지 않고, 이름과 포트만 두고 나머지는 화면에서 보게 한다
const ownTemplate = (t) => ({ id: t.id, own: true, name: t.name, cat: t.cat, how: t.how, port: t.port, path: String(t.path || '').split('?')[0], pick: t.pick, desc: '', alerts: [], ...(t.guide && t.guide.go === 'app' ? { guide: { go: 'app', text: OWN } } : t.guide || t.prep ? { prep: { text: OWN } } : {}) });
const OWN = '직접 만든 템플릿이라 준비하는 방법은 여기에 없습니다. "대상 추가" 화면에서 이 제품을 고르면 나옵니다';

// ---------- 대상 추가 안내 ----------
// 화면의 안내를 그대로 만들되, 그리는 방법만 글로 바꿔 단계마다 나눠 담는다
function read(kind, { sample, db, os, place, project, admin }) {
  const steps = [], more = [], nameHint = { app: '비워 두면 실행 명령에서 짐작한 이름' };
  let intro = '';
  const ui = {
    seg: (key, now, l) => ` ${l.map((x) => `"${x[1]}"`).join(' · ')} 가운데 고릅니다. `,
    code: (id) => `\u0001${id}\u0002`,
    field: (label, key, v, attr, note) => (key === 'addr' ? '' : ` "${label}" 칸을 채웁니다${notes(/회색 글자/.test(note || '') ? '' : note, key === 'db.pw' ? '' : key === 'cmd' ? `예: ${attrOf(attr, 'placeholder')}` : key === 'name' && nameHint[kind] || hint(v || '', attrOf(attr, 'placeholder')))}. `), // 수집 서버 주소는 화면이 채워 준다
    step: (n, title, body, note = '') => { steps.push([title, note, body]); return ''; },
    more: (title, body) => { more.push([title, body]); return ''; },
    head: (title, note) => { intro = note || ''; return ''; },
  };
  const S = { kind, place, os, addr: ADDR, name: '', cmd: '', sample: SAMPLES[sample] ? sample : 'java', auto: false, bg: true, db: { type: db || 'pg', host: '', port: '', base: '', pw: PW }, dnet: '', net: { host: '', comm: 'public' }, was: new Set() };
  const P = () => ({ ...project, key: KEY, browserKey: KEY, caSha256: '', selfSigned: false, addrs: [], attach: 1 });
  const G = AddGuide.create(S, { P, esc: (s) => String(s == null ? '' : s), ui });
  let page = G.VIEWS[kind]();
  // 단계 상자 대신 번호 목록으로 적은 종류(게임): 연결 확인보다 앞의 단계다
  page = page.replace(/<ol>([\s\S]*?)<\/ol>/g, (_, l) => { steps.unshift(...[...l.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => [m[1], '', ''])); return ''; });
  page = page.replace(/<button[^>]*type="submit"[^>]*>([\s\S]*?)<\/button>/g, (_, t) => { steps.push([`"${t}" 단추를 누릅니다`, '', '']); return ''; });
  const rest = plain(forms(page)), codes = G.CODES[kind] ? G.CODES[kind]() : {};
  // 주소의 비밀번호 자리는 글자가 바뀌어 들어가므로(%3C…) 그것도 본다
  const secret = (c) => c.includes(KEY) || c.includes(encodeURIComponent(PW));
  const fill = (h) => plain(forms(h)).replace(/\u0001(\w+)\u0002/g, (_, id) => (codes[id] == null ? '' : secret(codes[id]) ? ` ${admin ? COPY : HIDDEN} ` : `\n${codes[id]}\n`)).replace(/((?:이 명령은|명령은)[^.]*\.)(?:\s*\1)+/g, '$1').replace(/ +/g, ' ').trim();
  const rows = (h) => [...h.matchAll(/<tr><td>([\s\S]*?)<\/td><td>([\s\S]*?)<\/td><\/tr>/g)].map((m) => ({ 증상: fill(m[1]), 할_일: fill(m[2]) }));
  const isFix = ([t, h]) => /안 될 때/.test(t) && rows(h).length, fix = more.filter(isFix).flatMap(([, h]) => rows(h));
  return {
    소개: fill(intro), 단계: steps.map(([t, note, body], i) => `${i + 1}. ${fill(t)}${note ? ` (${fill(note)})` : ''}${fill(body) ? `: ${fill(body)}` : ''}`), 내용: rest, 주의: steps.some(([, , b]) => b.includes('addWarn')) ? plain(G.warn()) : '',
    잘_안_될_때: fix, 더: more.filter((x) => !isFix(x)).map(([t, h]) => `${fill(t)}: ${clipLines(fill(h), 1500)}`),
    codes, secret,
  };
}

const ASK = '대상 추가는 관리자만 할 수 있습니다. 관리자에게 부탁하세요.'; // 모델이 빠뜨려도 화면이 답 앞에 늘 보여 준다
// what: 질문이나 이름 · list: 미들웨어 템플릿 · project: { port, external, platform }
function add(what, { list, os, place, project, admin }) {
  const hit = pick(what, list), out = {};
  os = osOf(what) || os; place = placeOf(what) || place; // 모델이 고른 것보다 사람이 적은 말이 먼저다
  const who = admin ? '' : '대상 추가는 관리자만 할 수 있습니다. 이 사람은 보기 전용이라 명령이 보이지 않습니다. 순서만 짧게 알려 주고 관리자에게 부탁하라고 하세요. 단추를 누르거나 명령을 복사하라고 하지 마세요';
  if (!hit) {
    return { ref: { kind: 'add', name: '', label: '대상 추가', go: admin ? '대상 추가 화면 열기' : undefined, tell: admin ? undefined : ASK }, say: '추가할 수 있는 대상', data: {
      안내: '무엇을 추가할지 분명하지 않습니다. 아래에서 고를 수 있는 것을 짧게 보여 주고 어떤 것인지 물어보세요. 질문에 적힌 제품이 아래에 없으면 바로 붙이는 방법이 없다고 먼저 말하세요. Prometheus 형식의 주소가 있는 제품은 미들웨어의 직접 입력으로 붙일 수 있습니다', 권한: who,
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
      step.push(`주소 입력: 이름과 주소를 넣습니다. 예: ${AddGuide.mwAddr(t)}. ${AddGuide.mwNote(t)}`, '확인: "연결 확인"을 누르면 값이 읽히는지 보여 줍니다. 안 되면 그 이유가 그 자리에 나옵니다', '추가: 값이 읽히면 "추가" 단추가 켜집니다. 누르면 바로 지켜보기 시작합니다');
    }
    return { ref: { kind: 'add', name: '', add: { tpl: t.id }, label: `대상 추가 · ${t.name}`, go, tell }, say: `${t.name} 추가 방법`, data: {
      대상: t.name, 볼_수_있는_것: t.desc, 권한: who, 여는_곳: where, ...out, 단계: step.map((s, i) => `${i + 1}. ${s}`), ...(t.prep ? { 준비할_때_넣는_설정: t.prep.code } : {}), 제한: t.limit,
      로그도_보려면: t.logs ? '추가한 뒤 그 대상의 "연결 설정" 메뉴에서 로그 파일을 고릅니다. 그 서버에 서버 에이전트가 있어야 하고, 에이전트 폴더의 watching.conf 에 읽을 파일을 적고 에이전트를 다시 시작해야 목록에 나옵니다' : '', ...(t.logs ? { 로그_설정_watching_conf: `"logs": ${JSON.stringify(t.logs.files || [])}` } : {}),
      처음부터_켜지는_알림: (t.alerts || []).map((a) => a.title).join(' · '),
    } };
  }
  // 어디에서 도는지 적혀 있지 않으면 리눅스 · 다른 서버로 안내하되 그렇다고 밝히고, 윈도우에서 달라지는 단계를 함께 준다
  const asks = ['server', 'app', 'db', 'net'].includes(hit.kind), box = place === 'docker';
  const o = { sample: hit.sample, db: hit.db, os: os === 'windows' ? 'win' : 'unix', place: { same: 'here', docker: 'docker' }[place] || 'other', project, admin };
  const r = read(hit.kind, o), kindName = KINDS.find((k) => k[0] === hit.kind)[1];
  if (hit.no) out.먼저_말할_것 = `${hit.no} 로 만든 애플리케이션을 붙이는 방법은 아직 없습니다. 지원하는 것은 소개에 적힌 언어뿐입니다. 이 말을 답의 맨 처음에 하세요. 대신 그 서버(서버)와 주소(URL · 포트)는 지켜볼 수 있습니다`;
  if (asks) out.이_안내의_기준 = `${{ here: '수집 서버와 같은 PC', docker: '도커 컨테이너 안', other: '다른 서버' }[o.place]}${box ? '' : ` · ${o.os === 'win' ? '윈도우' : '리눅스'}`}${place && (os || box) ? '' : '. 질문에 적혀 있지 않아 짐작한 것이 있으니, 어느 경우의 안내인지 밝히세요. 화면에서 바꿔 고를 수 있습니다'}`;
  if (asks && !os && !box) { const w = read(hit.kind, { ...o, os: 'win' }).단계.filter((x) => !r.단계.includes(x)); if (w.length) out.윈도우면_달라지는_단계 = w; }
  if (hit.kind === 'app') {
    out.언어별_다시_켜는_명령 = Object.fromEntries(Object.entries(SAMPLES).filter(([k]) => !hit.sample || k === hit.sample).map(([k, v]) => [v[0], Object.fromEntries([['리눅스', 'unix'], ['윈도우', 'win']].filter(([, x]) => (box ? x === 'unix' : !os || x === o.os)).map(([n, x]) => [n, read('app', { ...o, sample: k, os: x }).codes.run]))]));
    if (!hit.sample && !hit.no) out.되물을_것 = '어떤 언어인지 적혀 있지 않습니다. 순서는 모두 같고 다시 켜는 명령만 다릅니다. 순서와 언어별 명령을 먼저 보여 준 뒤, 어떤 언어로 만든 애플리케이션인지 마지막에 물어보세요';
  }
  if (hit.kind === 'db' && !hit.db) {
    out.계정_만드는_SQL = Object.fromEntries(Object.values(DB).map((d) => [d.name, d.sql(PW)]));
    out.되물을_것 = '어떤 DB 인지 적혀 있지 않습니다. 순서를 먼저 짧게 보여 준 뒤 어떤 DB 인지 물어보세요';
    r.단계 = r.단계.map((s) => s.replace(`\n${DB.pg.sql(PW)}\n`, ' DB 마다 다릅니다. 계정_만드는_SQL 을 보세요 ').replace(DB.pg.sql(PW), 'DB 마다 다릅니다. 계정_만드는_SQL 을 보세요'));
  }
  if (hit.kind === 'url') out.포트를_볼_때 = `1번에서 "포트 (TCP)"를 고릅니다. ${URL_HOW.tcp.how} 주소는 ${URL_HOW.tcp.addr} 처럼 적고, "들어 있어야 할 글자" 칸은 없습니다. ${URL_HOW.tcp.fail}`;
  if (hit.kind === 'job') out.추가한_뒤_작업에_붙일_명령 = Object.fromEntries(JOB_HOW.map(([k, n]) => [n, `${jobCode(k, '<추가하면 화면에 나오는 주소>', {})}\n(${JOB_NOTE[k]})`]));
  const text = r.단계.join('\n') + r.내용;
  return { ref: { kind: 'add', name: '', add: { kind: hit.kind, db: hit.db, sample: hit.sample, ...(asks ? { os: o.os, place: o.place } : {}) }, label: `대상 추가 · ${hit.name}`, go, tell }, say: `${hit.name} 추가 방법`, data: {
    대상: hit.name === kindName ? kindName : `${kindName} (${hit.name})`, 권한: who, 여는_곳: where, 소개: r.소개, 단계: r.단계, 내용: r.내용, ...out, 주의: r.주의, 계정_SQL_의_빈자리: hit.kind === 'db' ? `SQL 의 ${PW} 자리에는 정한 비밀번호를 넣습니다.${admin ? ' 화면의 SQL 에는 이미 채워져 있습니다' : ''}` : '', 키가_든_명령: text.includes(COPY) ? KEYED : '', 잘_안_될_때: r.잘_안_될_때, 더: r.더,
  } };
}

// ---------- 그 밖의 사용법 ----------
// 문서를 제목마다 나눈다. 배포한 곳에 문서가 없으면 화면 설명만으로 답한다
// 키 자리가 빈 명령은 그대로 실행할 수 없으므로 어디에서 복사하는지로 바꾼다
const noKey = (s) => s.replace(/\\\n\s*/g, ' ').split('\n').map((l) => (/<(?:키|프로젝트 키)>/.test(l) ? COPY : l)).join('\n');
let DOCS = null;
function docs() {
  if (DOCS) return DOCS;
  const out = [], put = (from, title, body, head) => { if (body.length > 20 && !/의 구성$|^(폴더|문서|목차)$|아직 확인하지 못한/.test(title)) out.push({ title, body: clip(noKey(body), 1600), from, head, also: head && same(head) }); };
  const file = (f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { return ''; } };
  // 장의 짧은 머리글은 답이 되지 못하면서 "서버" 같은 제목만으로 앞자리를 차지한다. 용어 표도 제목으로는 찾지 않는다
  for (const c of GuideMd.IDS) for (const x of GuideMd.sections(file(`web/guide/${c}.md`), c)) if (x.title !== x.top || x.text.length > 300) put('사용자 가이드', c === 'words' || x.title === x.top ? x.top : `${x.top} > ${x.title}`, x.text, c === 'words' ? '' : x.title);
  let fence = false, cur = null, top = '';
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
  ...DO.map(([n, where, body, asked, page, adminOnly]) => ({ id: '', page, title: n, where, body, asked, adminOnly, also: '' })),
  ...PAGES.map(([id, n, also]) => ({ id, page: id, title: n, where: `왼쪽 메뉴 > ${n}`, body: PAGE_DESC[id] || ADMIN_SAY[id] || '', also })),
  ...ADMIN_MENU.map(([id, n]) => ({ id, page: id, title: n, where: `왼쪽 아래 관리 > ${n}`, body: [PAGE_DESC[id], ADMIN_SAY[id], id === 'agents' ? `바꾸는 방법: ${Object.entries(AGENT_UPDATE).map(([k, x]) => `${{ server: '서버', node: 'Node.js 애플리케이션', java: 'Java 애플리케이션', python: 'Python 애플리케이션', db: 'DB', net: '네트워크 장비' }[k]}: ${x}`).join(' / ')} 등록 명령은 "대상 추가" 화면에 있습니다.` : ''].filter(Boolean).join(' '), also: ADMIN_ALSO[id] || '' })),
  ...Object.entries(MENUS).flatMap(([k, l]) => l.map(([id, n]) => ({ id: `${k}.${id}`, kind: k, title: `${KIND_KO[k]} ${n}`, name: n, where: `왼쪽 목록에서 ${KIND_KO[k]} 하나를 고른 뒤 > ${(MORE_TABS[k] || []).includes(id) ? '더 보기 > ' : ''}${n}`, body: [(MENU_HINT[k] || {})[id] || MORE_SAY[id] || '', HOW_MORE[`${k}.${id}`]].filter(Boolean).join(' '), also: ALSO[id] || '' }))),
];
// "지금 상태 → 추이 → 자세한 정보 순서로 읽습니다"를 탭 이름으로 읽는 모델이 있다
for (const p of PLACES) p.body = String(p.body || '').replace(/^([^.]*?→[^.]*?) 순서로 읽습니다\./, (_, l) => `이 화면 하나를 위에서 아래로 읽습니다: ${l.split(/\s*→\s*/).join(', ')}. 탭 이름이 아니라 놓인 순서입니다.`);
for (const p of PLACES) if (p.id) p.asked = ASKED[p.id] || '';

// 같은 뜻의 다른 말을 화면에 적힌 말로 바꾼다
const SAME = [[/(알림|메일|slack|슬랙)(?:이|은|가|도)?\s?(?:안|못)\s?(?:와|오(?!게|도록)|옴|왔|옵|받)/g, '$1 미도착'], [/어플리케이션|어플|(?<![가-힣])앱/g, '애플리케이션'], [/알람|노티/g, '알림'], [/임계치|임계값|기준값/g, '기준'], [/슬랙/g, 'slack'], [/이메일|이멜/g, '메일'], [/비번|패스워드/g, '비밀번호'], [/디비/g, 'db'], [/올라마/g, 'ollama'], [/에러로그/g, '에러 로그'], [/그라파나/g, 'grafana'], [/어둡/g, '어두운'], [/에스에스엘/g, 'https'], [/업뎃|버전업/g, '업데이트'], [/바꿀|바꿔/g, '바꾸'], [/만드(?=는|려|나)/g, '만들'], [/리포트/g, '보고서'], [/투팩터|2fa|two.?factor/g, '2단계'], [/피시|컴퓨터/g, 'pc'], [/(?:꺼|닫히|죽|내려가)(?:지|졌|질|진|으|었|을|은|면)/g, '다운'], [/ssl/g, 'https'], [/텔레그람/g, '텔레그램'],
  // 영어로 물어도 찾는다
  [/alerts?|notifications?/g, '알림'], [/thresholds?/g, '기준'], [/passwords?/g, '비밀번호'], [/backups?/g, '백업'], [/reports?/g, '보고서'], [/dashboards?/g, '대시보드'], [/retention/g, '보관 기간'], [/slow quer(?:y|ies)/g, '느린 쿼리'], [/(?:delete|remove)/g, '삭제'], [/targets?/g, '대상'], [/(?:change|edit)/g, '바꾸'], [/users?|accounts?/g, '사용자'], [/updates?|upgrades?/g, '업데이트'], [/agents?/g, '에이전트'], [/e-?mails?/g, '메일'], [/dark mode/g, '다크'], [/reset/g, '재설정'], [/back(?:ing)? up/g, '백업'], [/servers?/g, '서버'], [/process(?:es)?/g, '프로세스'], [/logs?(?![a-z])/g, '로그']];
const STOP = /^(?:방법|알려|알려줘|알려주세요|어떻게|어디|어디서|어디에|어디에서|무엇|뭐야|하는|하려면|하고|싶어|해줘|해야|있어|있나요|되나요|돼|이거|그거|watching|는|은|를|을|the|how|to|좀|제발|수|할|does|what|where|can|you|my|설정|설정하는|바꾸|바꾸는|바꾸려면|켜는|만드는|보는|보려면|가능|가능해|주세요|무슨|어떤)$/;
const same = (q) => { let s = low(q); for (const [re, to] of SAME) s = s.replace(re, to); return s; };
const words = (q) => { const s = same(q); return [...new Set(s.split(/[^0-9a-z가-힣]+/).filter((w) => w && !STOP.test(w)))]; };
const COMMON = new Set(['바꾸', '꾸기', '꾸고', '하기', '하는', '하고', '싶어', '으로', '에서', '려면', '하려', '어디', '디서', '어떻', '떻게', '는법', '방법', '설정', '확인', '보기', '있어', '수있', '해줘', '에게', '한테']); // 어느 화면에나 나오는 글자
// 우리말은 조사가 붙어 낱말이 그대로 맞지 않는다: 두 글자씩 잘라 견준다
const parts = (w) => (/^[0-9a-z]+$/.test(w) ? [w] : [...w].length < 2 ? [] : [...w].slice(0, -1).map((c, i) => c + [...w][i + 1]));
// 질문에 어느 종류의 대상인지 적혀 있으면 그 종류의 메뉴가 먼저고, 없으면 모두에게 쓰는 화면이 먼저다
const KIND_SAID = { app: /애플리케이션|자바|java|node|파이썬|python|톰캣|tomcat/, server: /서버(?!\s?(?:호출|맵))/, db: /db|데이터베이스|쿼리|postgres|mysql|maria|oracle|mssql|sql server/, mw: /미들웨어|nginx|apache|아파치|redis|레디스|kafka|카프카|rabbitmq|haproxy|iis|mongo|몽고|elastic|엘라스틱/, web: /브라우저|사이트|방문자|웹페이지|화면 다시/, job: /정기 작업|배치|크론|cron/, net: /네트워크 장비|스위치|라우터/, game: /게임|유니티|unity/, url: /url|주소/ };
const login = (s) => s.replace(/로그(?=인|아웃)/g, '로긴').replace(/메모리/g, '메머리'); // 로그인은 로그가 아니고, 메모리는 메모가 아니다
function find(q, list, n) {
  const s = same(q), want = [...new Set(words(q).flatMap(parts))].filter((g) => !COMMON.has(g)), said = s.replace(/[^0-9a-z가-힣]/g, ''), raw = low(q).replace(/[^0-9a-z가-힣]/g, ''), text = list.map((d) => [low(`${d.title} ${d.also || ''}`), low(d.body)]);
  const rare = new Map(want.map((g) => [g, Math.log(1 + list.length / (1 + text.filter(([t, b]) => t.includes(g) || b.includes(g)).length))])), kinds = Object.keys(KIND_SAID).filter((k) => KIND_SAID[k].test(s));
  // 사람들이 묻는 말이 모두 들어 있으면 낱말이 몇 개 겹친 것보다 확실하다. 길게 맞은 것이 먼저다
  const asked = (d) => Math.max(0, ...(d.asked || '').split('|').filter(Boolean).map((p) => {
    const [, flag, text] = /^([+!?^]*)(.*)$/.exec(p), mine = kinds.includes(d.kind);
    if ((flag.includes('!') && !mine) || (flag.includes('?') && kinds.length && !mine)) return 0;
    const ok = text.includes('~') ? new RegExp((flag.includes('^') ? '^\\s*' : '') + login(text).replace(/~/g, '\\S{0,2}\\s?')).test(login(s)) : text.split(' ').every((w) => login(s).includes(login(w.replace(/_/g, ' '))));
    return ok ? (flag.includes('++') ? 200 : flag.includes('+') ? 100 : 20) + text.length + (flag.includes('!') ? 20 : 0) : 0;
  }));
  return list.map((d, i) => {
    const title = low(d.name || d.title).replace(/[^0-9a-z가-힣]/g, ''), hit = asked(d);
    const head = low(d.head || '').replace(/[^0-9a-z가-힣]/g, ''), named = head.length > 4 && raw.includes(head); // 가이드의 절 제목을 그대로 물었다 ("알림이 안 와요")
    let p = want.reduce((x, g) => x + rare.get(g) * ((text[i][0].includes(g) ? 3 : 0) + Math.min(3, text[i][1].split(g).length - 1) * 0.6), 0) + (title.length > 1 && said.includes(title) ? 6 : 0); // 화면의 이름을 그대로 말했으면 그 화면이 먼저다
    if (d.kind) p *= kinds.includes(d.kind) ? 1.4 : hit ? 1 : 0.5;
    return [p + hit + (named ? 6 : 0), d, hit, named || !!p && title.length > 1 && said.includes(title) && (!d.kind || (title.length > 2 && d.kind !== 'game') || kinds.includes(d.kind)) && title !== '대상추가' && title !== '사용량'];
  }).filter(([p]) => p > 4).sort((a, b) => !!(b[2] || b[3]) - !!(a[2] || a[3]) || b[2] - a[2] || b[0] - a[0]).slice(0, n); // 묻는 말이나 화면의 이름이 맞은 것이 낱말만 겹친 것보다 먼저다
}
// "iowait 가 뭐야?": 가이드의 용어 표에서 그 말의 줄만 준다
let TERMS = null;
const ASKS = '(?:\\s*\\))?\\s*(?:은|는|이|가|란|이란|을|를)?\\s*(?:\\?|$|뭐(?:야|예|에|지|냐|죠|\\?|$)|뭔(?:가|지|데)|무엇(?:인|이)|(?:무슨\\s*)?(?:뜻|말(?:이|인))|의미|설명|알려)'; // 말 바로 뒤에서 뜻을 물을 때만. "뭐부터 봐야 해?"는 뜻을 묻는 말이 아니다
function terms(q) {
  if (!TERMS) {
    let md = ''; try { md = fs.readFileSync(path.join(ROOT, 'web/guide/words.md'), 'utf8'); } catch { /* 가이드가 없는 배포 */ }
    TERMS = [...md.matchAll(/^\|\s*([^|]+?)\s*\|\s*(.+?)\s*\|$/gm)].map((m) => [GuideMd.plain(m[1]), GuideMd.plain(m[2])]).filter(([a]) => a !== '말' && !/^-+$/.test(a)).map(([a, b]) => {
      const w = low(a).split(/[(),·]/).map((x) => x.trim()).filter(Boolean).map((x) => x.replace(/[.*+?^${}|[\]\\]/g, '\\$&').replace(/[\s_]+/g, '[\\s_]*')).join('|');
      return [`${a}: ${b}`, new RegExp(`(?<![0-9a-z가-힣])(?:${w})${ASKS}|what(?:'s| is| does)\\s+(?:an? |the )?(?:${w})(?![a-z])`)];
    });
  }
  const hit = TERMS.filter(([, re]) => re.test(low(q).trim())).map(([t]) => t);
  return hit.length ? [{ title: '용어', body: hit.join('\n') }] : [];
}
function howTo(q, open, admin = true) {
  const places = PLACES.filter((p) => (!p.page || open(p.page)) && (admin || !p.adminOnly)), got = find(q, places, 4), doc = [...terms(q), ...find(q, docs(), 4).map(([, d]) => d)];
  // 맞다고 볼 근거가 약하면 그 화면이라고 말하지 않는다
  const sure = got.length && (got[0][2] || got[0][3]), at = got.map(([, d]) => d), first = sure ? at[0] : null;
  const shut = !admin && PLACES.find((p) => p.adminOnly && find(q, [p], 1).some(([, , hit]) => hit)); // 관리자만 하는 일을 보기 전용인 사람이 물었다
  const hidden = !shut && PLACES.find((p) => p.page && !open(p.page) && find(q, [p], 1).some(([, , hit]) => hit)); // 이 계정에는 없는 화면의 일이다
  const change = !admin && first && (ADMIN_MENU.some(([k]) => k === first.id && k !== 'usage') || ADMIN_DOES.includes(first.id) || (first.id === 'report' && /메일|매일|매주|매월|정기/.test(q)) || (first.id === 'db.sessions' && /취소|끊|중지|종료|죽|강제|푸는/.test(q))); // 볼 수는 있어도 바꾸지는 못한다
  const page = first && !shut && !hidden && first.page && !(first.page === 'add' && !admin) ? first.page : '', tell = shut || (first && first.page === 'add' && !admin) ? '이 일은 관리자만 할 수 있습니다. 관리자에게 부탁하세요.' : hidden ? '이 계정으로는 이 일을 하는 화면을 열 수 없습니다. 관리자에게 부탁하세요.' : change ? '바꾸는 일은 관리자만 할 수 있습니다. 관리자에게 부탁하세요.' : undefined;
  return { ref: page ? { kind: page, name: '', label: (PLACES.find((p) => p.id === page) || first).title, go: `${(PLACES.find((p) => p.id === page) || first).title} 화면 열기`, tell } : { kind: 'home', name: '', label: '전체 현황', tell }, say: `사용법 "${clip(q, 40)}"`, data: {
    여는_곳: shut ? shut.where : hidden ? '' : first ? first.where : '', 권한: tell || '', 화면: (shut ? [shut, ...at] : at).map((p) => `${p.where}${p.body ? `: ${p.body}` : ''}`), 설명서: doc.map((d) => ({ 제목: d.title, 내용: d.body })),
    안내: hidden ? '이 계정에는 이 일을 하는 화면이 없습니다. 관리자에게 부탁하라고 하고, 설명서에 있는 것만 알려 주세요' : first ? '여는_곳이 이 질문에 맞는 화면입니다. 여기에 적힌 것으로만 답하고, 없는 단추나 설정을 지어내지 마세요. 적혀 있지 않은 것은 모른다고 하세요' : '꼭 맞는 화면을 찾지 못했습니다. 아래의 화면과 설명서에 답이 있으면 그것으로 답하고, 없으면 그 기능이 있는지 확인하지 못했다고 먼저 말한 뒤 가까운 화면을 알려 주세요',
    ...(at.length || doc.length ? {} : { 화면_이름: places.filter((p) => p.id && p.page).map((p) => p.where).join(' · '), 설명서_제목: docs().map((d) => d.title).join(' · ') }),
  } };
}

// 자리가 모자라면 덜 급한 것부터 뺀다. 단계와 명령은 줄이지 않는다: 가운데가 빠진 순서는 틀린 안내가 된다
const LESS = ['더', '볼_수_있는_것', '처음부터_켜지는_알림', '설명서', '잘_안_될_때', '화면', '윈도우면_달라지는_단계'];
function slim(data, max) {
  const d = { ...data }, size = () => JSON.stringify(d).length;
  for (const k of LESS) {
    if (typeof d[k] === 'string' && size() > max) delete d[k];
    while (Array.isArray(d[k]) && d[k].length && size() > max) { d[k] = d[k].slice(0, -1); d.줄임 = '자리가 모자라 덜 급한 것을 뺐습니다. 나머지는 여는_곳의 화면에 있습니다'; }
    if (Array.isArray(d[k]) && !d[k].length) delete d[k];
  }
  return d;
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
// 모델이 자료의 이름(여는_곳)이나 화면이 그리지 않는 꾸밈(*기울임*, [주소](주소))을 그대로 적기도 한다.
// 별표는 SQL(ON *.*) · 경로(*.log) · 크론에도 쓰이므로, 앞이 빈칸이고 안이 우리말 글일 때만 꾸밈으로 본다
const TOOL = { overview: '전체 현황', alerts: '알림 기록', metrics: '지표', app_stats: '애플리케이션 통계', app_errors: '애플리케이션 에러', find_requests: '요청 찾기', request_detail: '요청 상세', logs: '로그', database: '데이터베이스', server_processes: '서버 프로세스', releases: '배포 기록', runtime: '프로세스 상태', add_guide: '대상 추가 안내', connections: '관리 > 에이전트', how_to: '사용법 안내', web_summary: '웹사이트 요약 정보' };
// 모델이 조회 도구의 이름을 화면 이름처럼 쓰면 사람이 아는 말로 바꾼다. 고객의 테이블이나 명령 이름일 수도 있으므로
// "화면 · 메뉴 · 도구"가 뒤따르거나, 도구에만 있는 이름(밑줄)에 조사가 붙고 조회한 내용에는 없던 때만 바꾼다
const TOOLED = new RegExp(`(?<![\\w./-]|[A-Za-z]\\s)(\`|"|'|\\*\\*|)(${Object.keys(TOOL).join('|')})\\1(?![\\w./-])(\\s?(?:화면|메뉴|탭|도구|조회|결과)|\\s?(?:에서|으로|로|를|는|가|의)(?![가-힣]))?`, 'g');
const ONLY = /^(?:add_guide|how_to|find_requests|request_detail)$/, SCREEN = /화면|메뉴|탭|도구|조회|결과/; // 도구에만 있는 이름. app_errors 같은 것은 고객의 테이블 이름일 수 있다
const untool = (s, seen) => s
  .replace(new RegExp(`^(\\s*(?:[-*]\\s+|#{1,4}\\s+)?)([\`*"']*)(${Object.keys(TOOL).join('|')})\\2(\\s*:?\\s*)$`), (m, a, q, n, z) => (q || n.includes('_') ? `${a}${q.includes('*') ? '**' : ''}${n === 'connections' ? '연결 상태' : TOOL[n]}${q.includes('*') ? '**' : ''}${z}` : m)) // 한 줄이 도구 이름뿐
  .replace(TOOLED, (m, q, n, next = '') => {
    if (SCREEN.test(next)) return (n === 'connections' && /조회|결과|도구/.test(next) ? '연결 상태' : TOOL[n]) + next;
    if (!n.includes('_') || new RegExp(`(?<!"조회":")\\b${n}\\b`).test(seen)) return m;
    return ONLY.test(n) ? TOOL[n] + next.trim() : next && q !== '`' ? TOOL[n] + next.trim() : m;
  });
function neat(text, seen) {
  const keys = [...new Set([...seen.matchAll(/"([가-힣]+(?:_[가-힣]+)+)":/g)].map((m) => m[1]))].sort((a, b) => b.length - a.length);
  const fix = (s) => untool(s, seen).replace(/^(\s*)\*\*\s*(#{1,4}\s[^*\n]+?)\s*\*\*\s*$/, '$1$2').split(/(`[^`]*`)/).map((x, i) => (i % 2 ? (keys.includes(x.slice(1, -1)) ? x.slice(1, -1).replace(/_/g, ' ') : x) : keys.reduce((y, k) => y.replace(new RegExp(`(?<![가-힣_])${k}(?!_)`, 'g'), k.replace(/_/g, ' ')), x)
    .replace(/\[([^\[\]]+)\]\((https?:\/\/[^\s()]+)\)/g, (_, t, u) => (t === u ? u : `${t} (${u})`))
    .replace(/(^|\s)\*(?=[가-힣])([^*\n]*[가-힣.!?)])\*(?=$|[\s.,:!?)]|[가-힣])/g, '$1$2'))).join('');
  let code = '';
  return text.split('\n').map((l) => { const f = /^\s*(```|~~~)/.exec(l); if (f && (!code || code === f[1])) { code = code ? '' : f[1]; return l; } return code || /^(?: {4}|\t)(?!\s*(?:[-*+]|\d+[.)])\s+\S*[가-힣*`])/.test(l) ? l : fix(l); }).join('\n');
}
// 안내에 이어서 하는 말(고맙다는 인사, 안내한 명령이나 칸을 묻는 것). 장애가 아니므로 자료를 미리 모으지 않는다
const chatty = (q) => { const s = same(q).trim(); return !TROUBLE.test(s) && (/^(?:(?:(?:네|넵|예|응|오케이|ok)[\s,.!]+)?(?:고마[워웠]|고맙|감사(?:합|해|드)|알겠|thank)[^\n]{0,24}|(?:네|넵|예|응|오케이|ok|감사)[\s.,!~]*)$/i.test(s) || /npm|[뭘뭐]\s?(?:을\s?)?넣|무엇을 넣|칸에|비밀번호[는은] (?:뭐|뭘|무엇|어떤)|명령[을이어]?\s?(?:을\s)?(?:실행|입력|쳤)/.test(s)); };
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
const LOST = /(?:데이터|값|기록|수치|목록|화면|연결|수집|로그|아무것도|대시보드).{0,14}(?:안|못)\s?(?:와|오|온|옴|떠|뜨|뜬|나|보|들어|되|돼|됨|잡|받)|(?:안|못)\s?(?:떠|뜨|나와|나오|보여|보이|들어와|잡혀)|연결.{0,5}(?:안|끊|실패|거부)|(?:오지|뜨지|나오지|보이지|들어오지|나타나지|되지)\s?않|(?:데이터|연결).{0,5}끊|목록에\s?(?:없|사라)|안\s?보임|반응이?\s?없|비어\s?(?:있|보)|텅\s?비|no data|nothing|refused|시간 초과/;
const ADD = /추가(?!된|됐|되|한|로\s?확인)|붙이|붙여|붙일|설치(?!된|됐|되)|등록(?!된|됐|되)|연동|모니터링\s?(?:하|할|가능|방법|되)|감시\s?(?:하|할|방법)|지켜(?:보(?:려|고|는|게)|볼 수)|모니터링\s?(?:돼|됨)|연결\s*$|지원(?:해|하|되|돼)|연결\s?(?:방법|하려|하고|하는\s?(?:방법|법)|해|은|을|할)|어떻게.{0,12}(?:연결|모니터링)|모니터링\s*$|깔(?:고|아|려|면)|도\s?(?:볼 수 있|되나|돼|될까|됩니까|가능)|까는\s?법|스크립트.{0,6}넣(?!었)|모니터링 계정|install|set ?up|monitor|\badd\b/;
const ADDED = /추가|깔았|붙였|붙인|설치|등록|연동|연결|added|installed/, DID = /(?:추가|설치|등록|연동|연결)\s?(?:했|한|하고(?!\s?싶))|붙였|붙인|깔았|added|installed/;
// 까닭을 묻는 말. 뒤의 것은 "느려지면 알려 줘"처럼 설정을 말할 때도 쓰여, 사용법의 낱말이 있으면 사용법으로 본다
const WHY = /왜|원인|이유|고치|고쳐|해결|why/, TROUBLE = /느려|느린|느리|장애|급증|죽었|멈췄|높아|올라갔|에러|오류|넘었|처리해|실패|튕|타임아웃|안\s가(?![능져])|다운(?!면|되면)|slow/;
// 지금의 값을 묻는 말: 사용법이 아니라 조사다
const STATE = /어때|얼마나|얼마야|몇\s?(?:건|개|명|번|초|퍼센트|%)|보여\s?(?:줘|주)|정리해|알아봐|봐\s?줘|확인해|(?<!수\s?)있(?:어|나|니|었|습)|how (?:many|much)/;
const WAY = /방법|알림 기준\s*$|(?:비교|찾는|보는) 화면|뭘 볼 수|무엇을 볼 수|어디야|어디로 가|어디\s?있|사용법|하는\s?법|[가-힣]는\s?법|어디서|어디에서|어디에|어디로|어떻게|how (?:do|can|to)|where/;
// 사용법에 나오는 것과, 그것으로 하려는 일
const THING = /알림|대기 화면|호출 관계|그래프만|smtp|배포 전후|에러 목록|인증 애플|토큰|그룹|로그.{0,4}오래|watching.{0,4}데이터|데이터.{0,3}watching|접속하|로그 (?:파일|연결|추가|보관)|로그는|녹화|gpt|클로드|제미나이|동시 접속|락 걸린|password|알려\s?(?:주게|주도록)|면.{0,12}알려\s?줘|휴대폰|핸드폰|기준|점검 (?:시간|예약)|보고서|대시보드|위젯|보관|백업|이중화|에이전트|사용자|계정|비밀번호|권한|2단계|인증서|https|소스맵|프로젝트|api 키|감사|템플릿|slack|웹훅|메일|텔레그램|(?<!(?:메모리|cpu|디스크|gpu)\s?)사용량|요금|다크|어두운|테마|글자|다시 보기|리플레이|상황판|느린 쿼리|보이게|쿼리 취소|실행 계획|프로세스|포트 감시|몰림|프로파일|대상|이름|ai |llm|ollama|모델/;
const DO_IT = /바꾸|잃어|묶|보관하|변경|올리|올려|내리|낮추|늘리|늘려|줄이|켜|끄|꺼|끌|멈추|중지|설정|만들|추가|등록|지우|지워|삭제|없애|받(?:고|으|을|게|는)|보내|잊|까먹|초기화|재설정|업데이트|공유|하려면|려면|싶|할 수|수 있|되나|가능|바뀌|누가|보이게/;
const SEEK = /(?:어디서|어디에서|어디에|어디로).{0,14}(?:설정|바꾸|켜|끄|꺼|봐|보|하|만들|확인|있|넣|고치|고쳐|정해)|어떻게\s?(?:봐|보[나는면]|써|쓰|설정|바꾸|만들|켜|끄)|무엇을 할 수|뭘 할 수|뭐 할 수|where/;
// "redis", "그럼 redis 는요?", "윈도우야"처럼 이름과 곳을 빼면 남는 말이 없는가. 남는 말이 있으면("redis 메모리 꽉 찼어") 이어서 묻는 것이 아니다
const FILL = /^(?:그럼|그러면|그리고|그냥|아|아니|아뇨|네|예|응|음|저는|저희는|우리는|이건|그건|는|은|는요|은요|이|가|도|도요|를|을|의|에|에서|에요|로|으로|으로요|로요|야|이야|요|이요|이에요|예요|이예요|입니다|이고|인데|인데요|임|쪽|위에|안에|거기|버전|컴포즈|compose|깔|거야|거예요|만들었고|띄웠고|돌리는|중|중이야|중이에요|였어|이었어|였어요|이었어요|쓰는|쓰고|써|써요|쓰|써서|씁니다|사용|돌고|돌아|돌아가|돌아가요|돌아갑니다|돌려|돌리고|돌아가는|있어|있어요|있음|있습니다|있는|있고|띄워|띄웠어|띄웠어요|띄운|띄우고|깔려|깔린|만든|만들었어|만들었어요|설치된|설치돼|설치되어|올려|올린|올라가|어떻게|어떻게요|어떻게해|어떻게해요|해|해요|하려고|하려면|하고|할|싶어|싶어요|방법|방법이야|방법이에요|방법인가요|같은|똑같이|똑같아|똑같나요|방법은|방법은요|알려줘|알려줘요|알려주세요|부탁해|좀|것|거|거야|건|경우|경우는|is|it|on|in|a|the|and|what|about|for|using|running|runs|[\d.]+)+$/;
function bare(q, list) {
  const words = [...Object.values(DB).flatMap((d) => [low(d.name), ...d.words.split(' ')]), ...list.flatMap((t) => [low(t.name), t.id, ...(MW_WORDS[t.id] || '').split(' ')]), ...Object.values(LANG).flat(), 'php', 'golang', 'ruby', '루비', '닷넷', 'rust', ...KINDS.flatMap(([k, n, , , w]) => [low(n), k, ...w.split(' ')]), '부트', 'boot', '컴퓨터', 'pc', '피시'].filter((w) => w && w.length > 1).sort((a, b) => b.length - a.length);
  let x = low(q).replace(/\S+\s?말고/g, ' ').replace(PLACE_WORDS, ' ');
  for (const w of words) x = x.split(w).join(' ');
  return x.split(/[^a-z0-9가-힣.]+/).filter(Boolean).every((w) => FILL.test(w));
}
// prev: 바로 앞에서 대상 추가를 안내했으면 { name, q }. 이어서 "윈도우야", "도커로 돌고 있어"라고만 답해도 그 대상의 안내를 다시 준다
function intent(q, list, prev) {
  const s = same(q), hit = pick(q, list), os = osOf(q), place = placeOf(q);
  const add = (more) => ({ add: true, what: q, ...more });
  const thing = THING.test(s), way = WAY.test(s), why = WHY.test(s) && !(thing && /어디|방법/.test(s)), state = STATE.test(s) && !/방법|[가-힣]는\s?법|어디/.test(s), trouble = TROUBLE.test(s);
  if (/미도착/.test(s) && !/데이터/.test(s)) return { how: true }; // 알림이 안 온다: 받을 곳을 정했는지가 먼저다
  // 데이터가 안 온다: 우리 서비스의 화면이나 기능이 안 된다는 말("상품 목록이 안 나와요")과 가린다
  const gone = (LOST.test(s) || (DID.test(s) && /데이터가?\s?(?:(?:전혀|하나도|아예)\s?)?없(?!어[졌진])/.test(s))) && !/느려|느린|느리|로그인|로그에|원인/.test(s), ours = /^(?:아무것도|데이터|목록)|(?:대상|에이전트|모니터링|수집|대시보드|watching|목록에|화면에|아무것도)|(?:까지|부터|갑자기|이제|지금|왜)\s*데이터|데이터.{0,6}(?:안\s?(?:들어|와|오|올)|끊)/.test(s);
  const lost = gone && (DID.test(s) || ours || (hit && hit.w > 50 && (hit.w >= 200 ? /데이터|값|연결.{0,4}안|안\s?(?:보|떠|잡)/ : /데이터|값|연결.{0,4}안/).test(s) && !/에러|화면/.test(s)) || (hit && /연결\s?(?:실패|거부)(?:라고|로)/.test(s)));
  // 바로 앞의 안내에 이어서 물은 것. 다른 대상의 이름을 말했으면 새 질문이다
  const rest = low(q).replace(PLACE_WORDS, ' '), other = pick(rest, list), fresh = other && !(other.kind === 'server' && (os || place) && !ADD.test(s));
  const carry = () => { const was = pick(prev.name, list) || {}, near = !fresh || (other.kind && other.kind === was.kind); return { what: fresh ? q : `${prev.name} ${q}`, os: os || (near ? osOf(prev.q) : undefined), place: place || (near ? placeOf(prev.q) : undefined) }; };
  if (/데이터가?\s?(?:다\s?|모두\s?|전부\s?)?(?:없어[졌진]|사라|날아|지워졌|삭제됐)/.test(s)) return null; // 안 오는 것이 아니라 있던 것이 없어졌다: 조사한다
  if (lost) return { lost: true, ...(hit && (fresh || !prev) ? add() : prev ? add(carry()) : {}) };
  const asks = STATE.test(s.replace(/(?:깔려|설치돼|설치되어|띄워|돌고|쓰고|있는 데|서버에|에|안에)\s?있(?:어|습)\S*/g, ''));
  if (prev && s.length < 60 && !why && !asks && (!trouble || /^연결\s?(?:실패|거부)/.test(s)) && !(thing && !(ADD.test(s) && other))) {
    if (/^(?:그래도|아직도?|여전히|근데|그런데|해\s?봤는데|했는데)?\s*(?:연결이?\s?)?안\s?(?:되|돼|됨)|^(?:그래도|아직도?|여전히)\s*안\s?(?:나|보|떠|와)|^연결\s?(?:실패|거부)\S*\s*(?:떠|나와|나|뜸|뜨)/.test(s)) return { lost: true, ...add(carry()) };
    if ((fresh || os || place) && (ADD.test(s) || bare(q, list))) return add(carry());
  }
  if (prev && /(?:추가|등록|연결|설치)\s?(?:하려|할래|할게|할 거|하고\s?싶|해\s?줘|방법|하는|해야)|도\s?(?:추가|등록|연결)\s*$/.test(s) && !hit && nameless(low(q)) !== low(q) && !trouble) return add({ what: prev.name }); // "web-03 도 추가하려고"
  if (why || /로그에.*보이/.test(s)) return null;
  if (/^(?:느린 요청|에러 로그)\S*\s*(?:찾는|보는)\s*(?:방)?법/.test(s)) return { how: true };
  if (trouble && !way && !/알림|기준|느린 쿼리|되면|싶|려면|수 있/.test(s)) return null; // "사용자 추가 API 에서 에러가 나"
  // "장바구니 추가가 안 돼요": 우리 서비스의 기능이다
  if (/안\s?(?:돼|되|됨)|안\s?\S{1,4}[져짐]|(?:하|누르)면.{0,8}(?:에러|느려)/.test(s) && (!thing || /안\s?\S{1,4}[져짐]/.test(s)) && !way) return null;
  const setting = /알림|기준|사용자|계정|조건|프로세스|포트 감시|보고서|대시보드|소스맵|템플릿|프로젝트|업데이트|api 키|점검|이름|권한|삭제|지우|로그|비밀번호.{0,8}(?:바꾸|바뀌|변경|잊|잃|재설정|초기화)/.test(s);
  if (thing && !(hit && ADD.test(s) && !setting) && !(ADD.test(s) && /대상|에이전트/.test(s) && !DO_IT.test(s.replace(/추가|등록|설치|하려면|려면|싶|할 수|수 있/g, ''))) && (way || (DO_IT.test(s) && !state) || /(?:있나요?|있어요?|있습니까|되나요?)\??$/.test(s) && /다크|테마|글자|이중화|보고서|백업|2단계|상황판|리플레이|텔레그램|웹훅/.test(s)) && !(state && !way && !/있나|있어|있습/.test(s))) return { how: true };
  if (state && !/수\s?있|가능|지원/.test(s)) return null;
  if (trouble && !way && !(hit && ADD.test(s) && /수\s?있/.test(s))) return null;
  if (ADD.test(s) && !DID.test(s) && (hit || /대상|에이전트|무엇|무얼|뭐|뭘|추가할 수 있|지원(?:해|하|되)/.test(s) || words(s).every((w) => ADD.test(w)))) return add();
  if (trouble && !SEEK.test(s)) return null;
  if (/방법|사용법|[가-힣]는\s?법|how (?:do|can|to)/.test(s) ? !/줄이/.test(s) : (SEEK.test(s) || /(?:화면|메뉴|설정|보고|보려|비교)\S*(?:\s\S+)?\s*(?:어디야|어디로 가|어디\s?있)/.test(s) || /(?:비교|찾는|보는) 화면\s*\??$/.test(s)) && !/refused|에러가 보|보이는데/.test(s)) return { how: true };
  return null;
}

// ---------- 연결 상태 ----------
// 추가했는데 데이터가 안 오는 까닭을 실제 상태에서 찾는다. 이미 받아 둔 상태만 읽고, 그쪽에 접속해 보지 않는다
function connections(S, me, can, project, at) {
  const now = Date.now(), quiet = Math.max(15, (S.rules.silent && S.rules.silent.value) || 0) * 1000, ago = (t) => { const m = Math.round((now - t) / 60000); return m < 1 ? '방금' : m < 120 ? `${m}분 전` : m < 2880 ? `${Math.round(m / 60)}시간 전` : `${Math.round(m / 1440)}일 전`; };
  const info = new Map(S.agents.list(can).map((a) => [`${a.kind}:${a.name}`, a])), dbs = S.dbmon.snapshot(), nets = S.netmon.snapshot(), mws = S.mwmon.snapshot(), jobs = S.jobmon.snapshot(), off = new Set((S.urls || []).filter((u) => u.off).map((u) => u.name));
  const rows = [...S.targets.values()].filter((t) => can(t.kind, t.name)).map((t) => {
    const a = info.get(`${t.kind}:${t.name}`) || {}, L = ((t.kind === 'db' ? dbs : t.kind === 'net' ? nets : t.kind === 'mw' ? mws : jobs)[t.name] || {}).last;
    let bad = '', wait = '', last = t.last;
    if (t.kind === 'mw') { last = L ? L.t : 0; if (!L) wait = '추가한 뒤 아직 첫 값을 읽지 않았습니다. 곧 읽습니다'; bad = !L || L.ok ? '' : `수집 서버가 상태 주소를 읽지 못했습니다: ${L.error || '이유 없음'}`; }
    else if (t.kind === 'url') { const c = (S.urlChecks.get(t.name) || []).at(-1); last = c ? c.t : 0; if (off.has(t.name)) wait = '사람이 확인을 멈춰 두었습니다. 그 대상 화면에서 다시 시작할 수 있습니다'; else if (!c) wait = '추가한 뒤 아직 첫 확인을 하지 않았습니다'; else if (!c.ok) bad = c.status >= 400 ? `주소는 응답했지만 실패 코드입니다: HTTP ${c.status}` : c.status ? `주소는 응답했지만 확인에 실패했습니다: ${c.error || ''}` : `주소에서 응답을 받지 못했습니다: ${c.error || '이유 없음'}`; }
    else if (t.kind === 'job') { const j = jobs[t.name] || {}; last = L ? L.t : 0; if (j.state === 'wait') wait = '추가한 뒤 아직 신호를 받지 않았습니다. 작업 끝에 명령을 붙였으면 다음에 돌 때 들어옵니다'; else if (j.state === 'run') wait = '지금 돌고 있습니다'; bad = { fail: '마지막 실행이 실패했습니다', late: '제때 신호가 오지 않았습니다', long: '너무 오래 돌고 있습니다' }[j.state] || ''; }
    else if (t.kind === 'web') bad = '';
    else if (L && L.down) bad = now - t.last > quiet ? `지켜보는 프로그램의 데이터가 끊겼습니다. 끊기기 전에도 ${t.kind === 'db' ? 'DB' : '장비'}에 접속하지 못했습니다: ${L.down}` : `지켜보는 프로그램은 살아 있지만 ${t.kind === 'db' ? 'DB' : '장비'}에 접속하지 못합니다: ${L.down}`;
    else if (now - t.last > quiet) bad = t.kind === 'app' ? '데이터가 끊겼습니다. 애플리케이션이 꺼졌거나 run 을 붙이지 않고 다시 켠 것일 수 있습니다' : '데이터가 끊겼습니다. 그 PC 나 그곳의 프로그램이 꺼졌거나, 수집 서버에 닿지 못하는 것일 수 있습니다';
    else if (t.kind === 'db' && L && (L.blind || (L.limits || []).length)) bad = '데이터는 오지만 모니터링 계정의 권한이 모자라 일부가 비어 있습니다';
    return { bad, wait, row: Object.fromEntries(Object.entries({ 종류: KIND_KO[t.kind], 이름: t.name, 상태: bad ? '문제 있음' : t.kind === 'url' && off.has(t.name) ? '멈춰 둠' : wait ? '기다리는 중' : '정상', 까닭: clip(bad || wait, 300), 마지막_수신: last ? `${at(last)} (${ago(last)})` : '없음', 도는_곳: a.host, 실행_환경: a.rt, 에이전트_버전: a.state === 'old' ? '옛 버전. 관리 > 에이전트에서 업데이트 방법을 볼 수 있습니다' : '' }).filter(([, v]) => v)) };
  }).sort((x, y) => !!y.bad - !!x.bad);
  const r = me.role === 'admin' && S.rejected && now - S.rejected.t < 86400000 ? S.rejected : null;
  return { ref: { kind: 'agents', name: '', label: '에이전트' }, say: '연결 상태', data: {
    수집_서버: { 포트: project.port, 다른_PC_의_데이터: project.external ? '받습니다. 방화벽에서 이 포트가 열려 있어야 합니다' : '받지 않습니다. 이 PC 안에서 온 것만 받습니다. 다른 서버에서 보내려면 collector/project.json 에 "host": "0.0.0.0" 을 넣고 수집 서버를 다시 켜야 합니다' },
    거부한_데이터: r ? `${at(r.t)} (${ago(r.t)}) ${r.from} 에서 온 데이터를 마지막으로 거부했습니다. ${r.key ? '프로젝트 키가 맞지 않았습니다' : '프로젝트 키가 없었습니다'}. 그 뒤에 명령을 다시 실행했으면 이미 풀린 것일 수 있습니다. 아직 데이터가 안 오면 "대상 추가" 화면에서 명령을 다시 복사해 실행합니다` : me.role === 'admin' ? '하루 안에 없음' : undefined,
    읽는_법: '찾는 대상이 아래에 없으면 데이터가 한 번도 도착하지 않은 것입니다. 이때는 대상 추가 안내의 "잘_안_될_때"를 순서대로 확인하게 합니다',
    새로_추가하는_곳: '왼쪽 아래 "＋ 대상 추가" (관리자가 합니다). "설정" 화면에서는 추가하지 않습니다',
    문제_있는_대상_수: rows.filter((x) => x.bad).length, 대상: rows.length ? rows.map((x) => x.row) : '없음',
  } };
}

module.exports = { MW_WORDS, chatty, pick, neat, ownTemplate, fences, unmix, add, howTo, intent, connections, slim, KEY, osOf, placeOf, PLACES, forms };
