// 사용법 안내(collector/ai/guide.js): 질문을 가리는 것, 어느 화면인지, 안내 글이 "대상 추가" 화면과 같은지
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const guide = require('../../collector/ai/guide'), { scrub, maskText } = require('../../collector/ai/mask'), AddGuide = require('../../web/views/admin/add-guide.js'), menu = require('../../web/menu.js');
const ROOT = path.join(__dirname, '..', '..'), T = path.join(ROOT, 'collector/templates');
const list = fs.readdirSync(T).filter((f) => f.endsWith('.json')).map((f) => ({ id: f.slice(0, -5), ...JSON.parse(fs.readFileSync(path.join(T, f), 'utf8')) }));
const project = { port: 7700, external: false, platform: 'linux' }, add = (q, o) => guide.add(q, { list, project, admin: true, ...o });

test('어느 화면인지: 사람들이 묻는 말로 물어도 맞는 화면을 먼저 말하고, 단추도 그 화면을 연다', () => {
  const Q = { '관리 > 알림 설정': ['알림 기준은 어디서 바꿔?', 'CPU 알림 기준을 90%로 바꾸고 싶어', '서버 CPU 알림 기준 변경 방법', '슬랙으로 알림 받으려면 어떻게 해?', '메일로 알림 받는 방법 알려줘', '텔레그램으로 알림 보낼 수 있어?', '점검 시간에 알림 끄는 방법', '디스크 경고 기준 바꾸는 법', 'How do I change alert thresholds?'],
    '"알림 잠시 끄기"': ['배포할 때 알림 잠깐 멈추려면?', '알림 꺼줘'], '이 대상 지우기': ['대상 삭제는 어떻게 해?', '안 쓰는 대상 삭제하려면?', 'How to delete a server?'], '이름표': ['대상 이름 바꾸는 방법'], '> 화면 설정': ['다크 모드로 바꾸려면?', '글자가 작아 글자 크기 키우려면?'],
    '내 계정 · 사용자 관리': ['비밀번호 바꾸는 방법', '2단계 인증 켜는 방법'], '비밀번호 재설정': ['비밀번호 잊어버렸어 어떻게 해?'], 'project.json': ['HTTPS 설정하려면?', '다른 PC에서 대시보드 접속하려면 어떻게 해?'],
    '관리 > 감사 기록': ['누가 설정을 바꿨는지 어디서 봐?', '누가 알림 기준을 바꿨는지 보고 싶어'], '관리 > 사용자': ['프로젝트 만드는 방법', '사용자 추가는 어떻게 해?', '특정 사용자에게 일부 서버만 보이게 하려면?'], '관리 > 수집 서버': ['백업은 어떻게 해?', '데이터 보관 기간은 어떻게 바꿔?', '이중화 설정 방법'], '관리 > 에이전트': ['에이전트 업데이트 어떻게 해?'], '관리 > API 연동': ['API 키는 어디서 만들어?'], '관리 > 사용량': ['사용량은 어디서 봐?'],
    '서버 하나를 고른 뒤 > 감시': ['프로세스가 꺼지면 알림 받으려면?', '포트 감시는 어떻게 설정해?'], '서버 하나를 고른 뒤 > 로그': ['서버 로그는 어떻게 봐?'], '> 세션 · 락': ['DB 쿼리 취소하는 방법'], '> 느린 쿼리': ['느린 쿼리는 어디서 봐?'], 'dbSlowMs|watching.conf': ['느린 쿼리 기준 어떻게 바꿔?'], '브라우저 하나를 고른 뒤 > 설정': ['소스맵 올리는 방법', '화면 다시 보기 켜는 방법'],
    '미들웨어 하나를 고른 뒤 > 알림 기준': ['nginx 알림 기준은 어디서 바꿔?'], '미들웨어 하나를 고른 뒤 > 연결 설정': ['nginx 로그 연결하는 방법'], '더 보기 > 프로파일': ['CPU 많이 쓰는 함수는 어디서 봐?'], '왼쪽 메뉴 > 보고서': ['주간 보고서 메일로 받는 방법'], '왼쪽 메뉴 > 알림 기록': ['알림 기록은 어디서 봐?'] };
  for (const [want, qs] of Object.entries(Q)) for (const q of qs) {
    const r = guide.howTo(q, () => true, true), at = r.data.여는_곳; assert.ok(want.split('|').some((w) => at.includes(w)), `${q}: ${at} (기대 ${want})`);
    const place = guide.PLACES.find((p) => p.where === at); if (place.page) assert.equal(r.ref.kind, place.page, q); else assert.equal(r.ref.go, undefined, `${q}: 다른 화면을 여는 단추를 주지 않는다`);
  }
  for (const q of ['쿠폰은 어떻게 써?', 'zzzz']) { const r = guide.howTo(q, () => true, true); assert.equal(r.data.여는_곳, '', q); assert.match(r.data.안내, /찾지 못했습니다/); }
  const v = guide.howTo('대상 삭제 방법', () => true, false); assert.equal(v.ref.go, undefined); assert.match(v.ref.tell, /관리자에게 부탁/);
  const open = (k) => !['audit', 'system', 'ai'].includes(k), w = (q) => guide.howTo(q, open, false); // 보기 전용 계정
  for (const q of ['데이터 보관 기간은 어떻게 바꿔?', '누가 설정을 바꿨는지 어디서 봐?']) { const r = w(q); assert.equal(r.ref.go, undefined, q); assert.match(r.ref.tell, /관리자에게 부탁/, q); assert.ok(!r.data.여는_곳 && !JSON.stringify(r.data.화면).includes('감사 기록'), q); }
  for (const q of ['알림 기준은 어디서 바꿔?', '사용자 추가는 어떻게 해?']) assert.match(w(q).ref.tell, /관리자에게 부탁/, q);
  for (const q of ['비밀번호 바꾸는 방법', '다크 모드로 바꾸려면?', '보고서 인쇄는 어디서 해?']) assert.equal(w(q).ref.tell, undefined, `${q}: 누구나 할 수 있다`);
});

test('단추 이름이 화면에 그대로 있다', () => {
  const files = []; const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.(js|html)$/.test(e.name) && e.name !== 'menu.js' && !/roadmap|compare/.test(e.name) && files.push(fs.readFileSync(path.join(d, e.name), 'utf8')))); walk(path.join(ROOT, 'web'));
  const all = files.join('\n');
  for (const w of ['알림 잠시 끄기', '더 보기 ▾', '이 대상 지우기', '이름표 · 묶음 · 메모', '화면 설정', '내 계정 · 사용자 관리', '내 비밀번호 바꾸기', '내 2단계 인증', '2단계 인증 켜기', '비밀번호 재설정', '점검 예약', '+ 점검 시간 추가', '＋ 프로젝트 추가', '정기 메일', '인쇄 · PDF 저장', '받을 곳', '직접 만든 조건']) {
    assert.ok(all.includes(w), w); assert.ok(JSON.stringify([menu.DO, menu.ADMIN_SAY]).includes(w), `안내에 없음: ${w}`);
  }
  for (const k of Object.keys(menu.ASKED)) assert.ok(guide.PLACES.some((p) => p.id === k), k);
});

test('질문 가리기: 추가 · 사용법 · 데이터가 안 옴 · 조사', () => {
  const Q = { add: ['MySQL 어떻게 붙여?', '윈도우 서버도 모니터링 가능해?', '우리 회사 홈페이지가 열리는지 감시하고 싶어', '크론 작업 감시하려면?', '에이전트 설치 명령어 알려줘', '우리 서버에 에이전트 깔고 싶은데', 'How do I add a Postgres database?', '파이썬 플라스크 연결하는 방법'],
    lost: ['nginx 추가했는데 데이터가 안 와', '서버를 추가했는데 목록에 안 보여', '설치했는데 연결 거부라고 나와', '어제부터 web-01 데이터가 안 들어와'],
    how: ['CPU 알림 기준 90으로 올리고 싶어', '슬랙으로 알림 받고 싶어', '메일 알림 설정', '느린 쿼리 기준 바꾸는 법', '느린 쿼리는 어디서 봐?', '비밀번호를 잊어버렸어', '보고서 메일로 보내기', '로그 보관 기간 늘리기', '알림 꺼줘', '에이전트 업데이트', '장애 알림을 메일로 받으려면?', '서버가 죽었을 때 알림 받는 방법', '느려지면 알려주게 설정하는 방법', '백업은 어떻게 해?', '서버 로그는 어떻게 봐?', '알림이 안 와'],
    null: ['주문 데이터가 안 나와 확인해줘', '메모리 사용량을 줄이려면 어떻게 해야 하나?', '이 에러 어떻게 처리해야 하나요?', '서버 설치된 디스크가 얼마나 남았어?', '오늘 새로 등록된 주문이 몇 건이야?', 'DB 에 연결하는 요청이 얼마나 돼?', 'CPU 가 90% 넘었는데 어떻게 하지?', '로그에 connection refused 가 보이는데 연결은 어디로 하는 거야?', '로그인 화면이 안 떠', '알림이 왜 왔어?', '쿼리가 느려서 인덱스를 추가하려고 하는데 어떤 게 좋아?', '안녕'] };
  const kind = (r) => (!r ? 'null' : r.lost ? 'lost' : r.add ? 'add' : 'how');
  for (const [want, qs] of Object.entries(Q)) for (const q of qs) assert.equal(kind(guide.intent(q, list, null)), want, q);
  const prev = { name: 'MySQL', q: 'MySQL 추가하는 방법' }, next = (q, p = prev) => { const r = guide.intent(q, list, p); return r && r.add ? add(r.what, { os: r.os, place: r.place }) : r; };
  for (const [q, re] of [['윈도우야', /윈도우/], ['다른 서버에 있어', /다른 서버/], ['도커로 돌고 있어', /도커 컨테이너 안/]]) { const r = next(q); assert.equal(r.ref.add.db, 'mysql', q); assert.match(r.data.이_안내의_기준, re, q); }
  assert.match(next('자바요', { name: '애플리케이션', q: '윈도우에서 도는 앱 추가' }).data.이_안내의_기준, /윈도우/, '앞에서 말한 PC 를 기억한다');
  for (const q of ['서버 CPU 어때?', 'order-api 에러 보여줘', 'postgres 세션이 몇 개야?', '고마워']) assert.equal(next(q), null, q);
});

test('어디에서 도는지: 질문에 적은 대로 안내하고, 적지 않았으면 그렇다고 밝히고 윈도우에서 다른 단계를 함께 준다', () => {
  const win = add('윈도우 서버 추가').data, any = add('서버 추가').data, box = add('도커로 띄운 MySQL 추가').data;
  assert.match(win.단계.join(), /PowerShell/); assert.ok(!win.윈도우면_달라지는_단계);
  assert.match(any.단계.join(), /터미널/); assert.match(any.이_안내의_기준, /짐작/); assert.match(any.윈도우면_달라지는_단계.join(), /관리자 권한 PowerShell/);
  assert.match(box.단계.join(), /도커가 있는 PC/); assert.match(box.더.join('\n'), /docker logs watching-db-mysql-1[\s\S]*docker rm -f/);
  assert.match(add('수집 서버와 같은 PC 에서 도는 자바 앱 추가').data.이_안내의_기준, /같은 PC/);
  assert.deepEqual(Object.keys(add('윈도우 자바 앱').data.언어별_다시_켜는_명령['Java · Spring']), ['윈도우']);
  assert.match(add('PHP 앱 추가').data.먼저_말할_것, /php.*아직 없습니다/); assert.equal(add('MySQL 백업 작업 추가').ref.add.kind, 'job');
});

test('안내 글: 기본값이 있고, 고를 것과 단추가 할 일로 적히고, 명령이 가운데에서 잘리지 않는다', () => {
  const s = (q) => JSON.stringify(add(q).data, null, 1);
  for (const [k, d] of Object.entries(AddGuide.DB)) { const x = s(d.name); assert.ok(x.includes(`비워 두면 ${d.port}`), k); if (d.base) assert.ok(x.includes(`비워 두면 ${d.base}`), k); }
  for (const [q, l] of [['URL', ['(기본 30)', '기본 3000', '3. \\"추가\\" 단추를 누릅니다']], ['정기 작업', ['기본 02:00', '기본 30', '\\"추가하고 명령 보기\\" 단추를 누릅니다']], ['네트워크 장비', ['기본 public']], ['서버', ['기본 꺼짐', '가운데 고릅니다']], ['nginx', ['누르면 바로 지켜보기', 'watching.conf', '연결이 너무 많음']]]) for (const w of l) assert.ok(s(q).includes(w), `${q}: ${w}`);
  const game = add('게임').data.단계; assert.equal(game.length, 4); assert.match(game[0], /^1\. .*WatchingAgent\.cs/); assert.match(game[3], /^4\. 연결 확인/);
  const more = add('자바').data.더.join('\n'); for (const w of ['ExecStart=/설치한폴더/watching/run /usr/bin/java -jar app.jar', '공개 저장소에는 올리지 마세요']) assert.ok(more.includes(w), w);
  assert.ok(add('MySQL').data.더.join('\n').includes('WATCHING_DB_SLOW_MS'));
  for (const q of ['서버', '자바', '데이터베이스', ...Object.values(AddGuide.DB).map((d) => d.name), 'URL', '정기 작업', '게임', ...list.map((t) => t.name)]) for (const room of [2500, 4000]) { const all = add(q).data, x = guide.slim(all, room); assert.deepEqual(x.단계, all.단계, `${q} ${room}: 단계는 줄이지 않는다`); assert.ok(JSON.stringify(x).length <= room, `${q} ${room} ${JSON.stringify(x).length}`); }
});

test('가리기: 사람이 채울 자리는 그대로 두고, 진짜 비밀은 가린다', () => {
  for (const d of Object.values(AddGuide.DB)) assert.equal(maskText(d.sql('<비밀번호>')), d.sql('<비밀번호>'), d.name);
  assert.equal(maskText('postgres://watching:<비밀번호>@10.0.0.5/app'), 'postgres://watching:<비밀번호>@10.0.0.5/app');
  for (const x of ["PASSWORD = 'hunter2'", 'password=<hunter2>', 'postgres://u:hunter2@h/db', '비밀번호: hunter2']) assert.ok(!maskText(x).includes('hunter2'), x);
  assert.equal(scrub({ password: 'hunter2' }).password, '***');
});

test('연결 상태: 화면과 같은 기준으로, 멈춰 둔 것 · 기다리는 것 · 답은 했지만 실패한 것을 구분한다', () => {
  const now = Date.now(), T2 = (kind, name, ago = 0) => [`${kind}:${name}`, { kind, name, last: now - ago * 1000 }], u = (c) => [{ t: now, ms: 1, ...c }];
  const x = guide.connections({
    rules: { silent: { value: 10 } }, rejected: { t: now - 7200e3, from: '10.0.0.9', key: false }, agents: { list: () => [] }, urls: [{ name: 'off', off: true }, { name: 'e404' }],
    urlChecks: new Map([['off', u({ ok: false, status: 0, error: 'x' })], ['e404', u({ ok: false, status: 404, error: 'HTTP 404' })], ['text', u({ ok: false, status: 200, error: '내용이 다릅니다' })], ['dead', u({ ok: false, status: 0, error: 'ECONNREFUSED' })]]),
    targets: new Map([T2('server', 's20', 20), T2('server', 's12', 12), T2('db', 'down', 30), T2('db', 'blind'), T2('url', 'off'), T2('url', 'e404'), T2('url', 'text'), T2('url', 'dead'), T2('url', 'new'), T2('job', 'j'), T2('mw', 'm')]),
    dbmon: { snapshot: () => ({ down: { last: { down: 'ECONNREFUSED' } }, blind: { last: { blind: true } } }) }, netmon: { snapshot: () => ({}) }, jobmon: { snapshot: () => ({ j: { state: 'wait' } }) }, mwmon: { snapshot: () => ({ m: { last: null } }) },
  }, { role: 'admin' }, () => true, { port: 7700 }, String).data, by = Object.fromEntries(x.대상.map((r) => [r.이름, r]));
  assert.equal(by.s20.상태, '문제 있음', '화면은 15초부터 끊김이다'); assert.equal(by.s12.상태, '정상');
  assert.match(by.down.까닭, /DB에 접속하지 못/); assert.match(by.blind.까닭, /권한/);
  assert.equal(by.off.상태, '멈춰 둠'); assert.match(by.e404.까닭, /응답했지만.*404/); assert.match(by.text.까닭, /응답했지만.*내용이/); assert.match(by.dead.까닭, /받지 못했습니다/);
  for (const k of ['new', 'j', 'm']) assert.equal(by[k].상태, '기다리는 중', k);
  assert.equal(x.문제_있는_대상_수, 6); assert.match(x.거부한_데이터, /이미 풀린 것일 수/);
});

// 기대: null(조사) · lost · how(있으면 여는 곳) · add(있으면 종류/제품)
const of = (r, q) => !r ? 'null' : r.lost ? 'lost' : r.add ? `add ${kindOf(r.what)}` : `how ${guide.howTo(q, () => true, true).data.여는_곳 || '모름'}`;
const kindOf = (what) => { const a = add(what).ref.add || {}; return a.tpl ? `tpl/${a.tpl}` : [a.kind, a.db || a.sample].filter(Boolean).join('/'); };
const ask = (sets, prev) => { const bad = []; for (const [want, qs] of Object.entries(sets)) for (const q of qs) { const got = of(guide.intent(q, list, prev), q); if (!(want === 'null' ? got === 'null' : got.startsWith(want) || (want.startsWith('how ') && got.startsWith('how') && got.includes(want.slice(4))))) bad.push(`${q} → ${got} (기대 ${want})`); } assert.deepEqual(bad, []); };

test('이어서 묻기: 다른 대상을 물으면 새로 안내하고, 장애를 물으면 조사한다', () => {
  ask({ 'add server': ['서버는 어떻게 추가해?', '그럼 서버는요?'], 'add url': ['URL 도 추가하고 싶어'], 'add net': ['스위치는 어떻게 추가해?'], 'add web': ['브라우저 추가하는 방법'], 'add app': ['애플리케이션 추가 방법'], 'add db/mysql': ['윈도우야', '윈도우 서버야', '도커로 돌고 있어'], lost: ['그래도 안 돼요'], how: ['알림 기준은 어디서 바꿔?'],
    null: ['서버가 느려졌어', '서버가 죽었어', '서버 에러가 계속 나', 'mysql 이 느려졌어', '고마워', '결제가 안돼요'] }, { name: 'MySQL', q: 'MySQL 추가 방법' });
  assert.equal(guide.intent('윈도우야', list, { name: 'MySQL', q: 'MySQL 추가 방법' }).os, 'windows');
});

test('무엇을 추가하는지: "서버"와 "server"는 다른 이름이 없을 때만 서버다', () => {
  const Q = { server: ['Windows Server 2019 추가하는 방법', 'How do I add a server?', 'web server 추가', '게임 서버 추가', '다른 서버 추가하는 방법', 'install the agent on my server'], net: ['서버실 스위치 추가하는 방법'], db: ['DB 서버 추가하는 방법'], 'db/mssql': ['SQL Server 추가', 'ms sql 붙이기'], url: ['서버 인증서 만료 감시 추가'], job: ['서버에서 도는 배치 작업 추가'], 'db/mysql': ['수집 서버와 같은 PC 의 MySQL'], web: ['리액트 사이트 추가하려면'], 'tpl/apache': ['아파치 서버 추가하는 방법'] };
  for (const [want, qs] of Object.entries(Q)) for (const q of qs) assert.equal(kindOf(q), want, q);
});

test('처음 묻는 말: 사용법은 맞는 화면으로, 우리 서비스의 장애는 조사로', () => {
  ask({
    'how 관리 > 알림 설정': ['알림이 안 와요', '메일 서버 설정은 어디서 하나요', '메일 서버 어디서 설정해', '디스크 80% 되면 알림 오게 하려면', '응답시간 3초 넘으면 알림 받게 해줘', '알림 기준 어디서 고쳐요?', '앱 알림 기준은 어디서 바꿔?'], 'how 화면 오른쪽 위 "알림 잠시': ['알림 안 오게 하려면'],
    'how 데이터베이스': ['db 비밀번호 바꾸는 방법', 'mysql 비밀번호 바꿨는데 어떻게 해'], 'how 지우는 방법': ['에이전트 지우는 방법'], 'how project.json': ['프로젝트 키 바꾸는 방법'], 'how 수집 서버': ['로그 오래 보관하고 싶어'], 'how 로그': ['서버 로그 연결하는 방법'], 'how 화면 설정': ['다크모드 있나요'], 'how 관리 > AI': ['gpt 키 어디에 넣어요'], 'how API': ['API 토큰 만들기'], 'how 2단계 인증 "끄기"': ['인증 앱을 잃어버렸어요', '휴대폰을 잃어버렸는데 어떻게 로그인해요?'],
    'how 화면에서 정하지 않고': ['느린 쿼리로 잡는 시간을 0.5초로 바꾸는 방법'], 'how 감사': ['로그인 기록은 어디서 봐?', '감사 로그 어디 있어?'], 'how 모름': ['요금제 결제 카드 바꾸는 방법', '인덱스 추가하는 방법'], 'how 관리 > 알림': ['인증서 만료 알림 받는 방법', 'CPU 90% 넘으면 문자나 메일 오게 하고 싶어', '텔레그램 연동 방법', 'SMTP 설정 어디서 해요'], 'how 관리 > 사용자': ['협력사에는 자기네 서버만 보이게 할 수 있어?'], 'how "최근 알림 기록"': ['URL 확인을 잠깐 멈추는 방법'], 'how 데이터베이스 하나를 고른 뒤 > 설정': ['DB 설정은 어디서 봐?', 'mysql 설정 값 확인하는 방법'], 'how 애플리케이션 하나를 고른 뒤 > 설정': ['앱 설정은 어디서 확인해?'], 'how 에러': ['에러 목록 어디서 봐?'], 'how 애플리케이션 하나를 고른 뒤 > 로그': ['에러 로그 어디서 봐?', '에러로그 어디서 확인해?', '에러 로그 보는 법', '로그 어디서 봐?'], 'how 게임 하나를 고른 뒤 > 에러 로그': ['게임 에러 로그 어디서 봐?'], 'how 서버 하나를 고른 뒤 > 로그': ['서버 에러 로그 어디서 봐?'], 'how 화면 에러': ['방문자 화면 에러는 어디서 확인해', '브라우저 에러는 어디서 봐'], 'how 런타임': ['힙 메모리 그래프는 어디서 봐'], 'how 디스크': ['디스크 용량은 어디서 봐'], 'how 배포': ['배포 전후 비교 화면'],
    'add server': ['맥북도 모니터링 돼?', 'GPU 서버도 지켜볼 수 있나요'], 'add db/pg': ['AWS RDS 포스트그레스 연결'],
    'add app/java': ['스프링부트 연동하고 싶어요'], 'add db/oracle': ['오라클도 되나요?'], 'add web': ['프론트엔드 에러도 모니터링할 수 있어?'],
    lost: ['nginx 추가했는데 그래프가 비어 있어', '에이전트 설치했는데 목록에 없어요', '서버 데이터 끊겼어요', '추가한 서버가 안 보여요', '갑자기 데이터가 안 와요'],
    null: ['장바구니 추가가 안 돼요', '상품 등록이 안 돼', '게시판 글 등록이 안돼', '상품 목록이 안 나와요', '주문 목록이 안 떠', 'redis 연결 실패 에러가 나', '결제 서버 연결 실패', '비밀번호 변경 요청이 느려', '사용자 추가 API 에서 에러가 나', '대시보드 API 가 느려', '회원가입 안 됨', '외부 API 연동이 계속 실패', '홈페이지가 안 떠', '비밀번호 재설정 메일이 안 가', '사용자 추가하다가 튕긴대요', '메일이 안 보내져', '보고서가 안 만들어져', 'DB 락 걸린 거 있어?', '서버 상태 알려줘'],
  });
});

test('보기 전용 계정: 바꾸는 일은 관리자만 한다고 말한다', () => {
  for (const q of ['서버 포트 감시 설정하는 방법', 'nginx 알림 기준은 어디서 바꿔?', 'nginx 로그 연결하는 방법', 'DB 쿼리 취소하는 방법', '보고서를 매주 메일로 받는 방법', '소스맵 올리는 방법']) { assert.match(guide.howTo(q, () => true, false).ref.tell || '', /관리자/, q); assert.ok(!guide.howTo(q, () => true, true).ref.tell, q); }
  assert.match(guide.howTo('URL 확인 주기 바꾸는 방법', () => true, false).ref.tell, /관리자/); assert.ok(!guide.howTo('사용량은 어디서 봐?', () => true, false).ref.tell);
  assert.ok(!guide.howTo('느린 쿼리는 어디서 봐?', () => true, false).ref.tell);
});

test('포트 감시와 로그 파일: 화면과 같은 값을 알려 준다', () => {
  const x = add('TCP 포트 감시 추가').data.포트를_볼_때; for (const w of Object.values(AddGuide.URL_HOW.tcp)) assert.ok(x.includes(w), w);
  assert.match(JSON.stringify(guide.howTo('서버 로그 연결하는 방법', () => true, true).data), /watching\.conf/);
  for (const [k, t] of Object.entries(menu.AGENT_UPDATE)) if (['db', 'net'].includes(k)) assert.match(t, /docker rm -f/, k);
});

// 이름이 나온다고 이어서 묻는 것이 아니다: 이름과 곳을 빼고 남는 말이 있으면 조사다
test('로그아웃과 로그인은 로그가 아니다', () => { for (const q of ['로그아웃은 어디서 해?', '로그인 세션 시간 바꾸는 방법']) assert.equal(guide.howTo(q, () => true, true).data.여는_곳, '', q); });

test('이어서 묻기: 어느 안내 뒤에도 짧은 장애를 가로채지 않는다', () => {
  const inc = ['redis 메모리 꽉 찼어', 'nginx 502 떠', 'mysql 락 걸렸어', 'DB 커넥션 부족해', '사이트가 안 열려', '서버 재부팅됐어', '서버 CPU 100% 야', '톰캣 계속 재시작함', '배치가 안 돌았어', 'api 타임아웃 나', '카프카 랙 쌓여', 'mysql 이 이상해', 'java cpu spike', '도커 컨테이너가 자꾸 재시작돼', '윈도우 서버 CPU 100% 찍었어', '도커 컨테이너 상태 점검해줘', '서버 메모리 부족', '스위치 포트 내려갔어', '홈페이지 접속 불가', 'DB 용량 얼마 남았어', 'redis 상태', '다른 서버도 느린가', 'windows server cpu high', 'redis down', '리눅스 서버 부하 심해'];
  for (const [name, q] of [['MySQL', 'MySQL 추가 방법'], ['Java · Spring', '자바 앱 추가'], ['서버', '서버 추가'], ['Nginx', 'nginx 추가']]) {
    ask({ null: inc, 'add tpl/redis': ['redis', 'redis 는?', '그럼 redis 는 어떻게 해?'], 'add db/oracle': ['그럼 오라클은요?'], 'add app/python': ['장고로 만들었어', '장고로 만들었고 도커로 띄웠어'], 'add db/mssql': ['아 mssql 이었어'], 'add server': ['DB 말고 서버'] }, { name, q });
    if (name !== 'Nginx' && name !== '서버') for (const w of ['윈도우요', '윈도우 서버에서 쓰고 있어요', '도커로 띄웠어요', '다른 서버에 있습니다', '우분투 22.04 입니다', '이 PC 에 깔려 있어요', 'docker 로 돌려']) assert.equal(kindOf(guide.intent(w, list, { name, q }).what), name === 'MySQL' ? 'db/mysql' : 'app/java', `${name} → ${w}`);
  }
});

test('사람이 붙인 이름: "web-02 서버"는 브라우저가 아니라 서버다', () => {
  const Q = { server: ['web-02 서버 추가하는 방법', 'web-01 서버에 에이전트 설치 방법', 'web-server-03 추가', 'web01 서버 등록하고 싶어', 'db-01 서버 등록하려면', 'api-01 서버 추가 방법', 'app-02 서버 모니터링하려면', 'job-runner 서버 추가하는 법', '주문-web 서버 등록', 'prod-db-1 서버 추가'], 'db/mysql': ['mysql-01 추가하는 방법'], 'tpl/redis': ['redis-prod 추가'], 'tpl/nginx': ['web-01 서버의 nginx 추가'], 'app/java': ['spring-boot 앱 추가'], 'db/mssql': ['sql-server 추가'] };
  for (const [want, qs] of Object.entries(Q)) for (const q of qs) { assert.ok(guide.intent(q, list, null).add, q); assert.equal(kindOf(q), want, q); }
  assert.deepEqual(guide.intent('web-01 데이터가 안 들어와', list, null), { lost: true });
});

test('사용량 · 알림 기준 · 인증서: 물은 값이 실제로 있는 화면을 말한다', () => {
  const Q = { 'server.proc': ['메모리 많이 쓰는 프로세스 어디서 봐?'], 'server.dash': ['메모리 어디서 봐?', '서버 메모리 어디서 봐?', '메모리 얼마나 쓰는지 어디서 봐?', '서버 자원 사용량 어디서 봐?', '메모리 제일 많이 쓰는 서버 어디서 봐', 'CPU 사용량 어디서 봐?', '서버 CPU 사용량 어디서 봐?', '서버 메모리 사용량은 어디서 봐?', '메모리 사용량 확인하는 방법'], 'server.disk': ['네트워크 사용량은 어디서 봐?', '디스크 사용량 어디서 봐?'], 'mw.dash': ['redis 메모리 어디서 봐?', 'redis 메모리 사용량은 어디서 봐?'], 'app.runtime': ['힙 사용량 어디서 봐', '앱 메모리 사용량 어디서 봐?'], usage: ['사용량은 어디서 봐?', '대상별 사용량 어디서 봐'],
    alerts: ['디스크 알림 기준은 어디서 바꿔?', '로그 알림은 어디서 설정해?', '디스크 용량 알림은 어디서 설정해?', '디스크 사용률 기준값 어디서 바꿔', '에러 로그 나오면 알림 받는 방법', '서버 메모리 사용량 알림 기준 바꾸는 방법', '인증서 만료 알림 기준'], 'mw.rules': ['nginx 알림 기준은 어디서 바꿔?'], audit: ['누가 알림 기준을 바꿨는지 보고 싶어'], 'url.dash': ['SSL 인증서 언제 끝나는지 어디서 봐?', '인증서 만료일은 어디서 봐?'], events: ['지난 알림은 어디서 봐?'], 'app.stats': ['통계는 어디서 봐?'], 'db.sessions': ['DB 세션 어디서 봐?'] };
  for (const [id, qs] of Object.entries(Q)) for (const q of qs) { assert.ok(guide.intent(q, list, null).how, q); assert.equal(guide.howTo(q, () => true, true).data.여는_곳, guide.PLACES.find((p) => p.id === id).where, q); }
  for (const q of ['DB 로그 어디서 봐', '에이전트 로그 어디서 봐', 'DB 통계 어디서 봐']) assert.doesNotMatch(guide.howTo(q, () => true, true).data.여는_곳, /애플리케이션/, q);
});

test('있던 데이터가 없어졌다는 말은 장애다: 추가 안내를 하지 않는다', () => {
  ask({ null: ['DB 데이터가 없어졌어', 'MySQL 데이터가 없어졌어', 'DB 에 데이터가 없어졌어요', '앱 화면에 데이터가 없어요', '웹사이트에 데이터가 없다고 나와요', '데이터가 없어서 에러 나', '데이터가 다 날아갔어'], lost: ['스위치 등록했는데 데이터가 없어'] });
  ask({ 'add db/maria': ['마리아디비도 같은 방법이야?'], 'add server': ['web-03 도 추가하려고'] }, { name: '서버', q: '서버 추가' });
});

test('추가 안내 뒤: 이름과 "추가 · 등록"이 나와도 하려는 말이 아니면 조사다', () => {
  ask({ null: ['web-01 에서 회원 등록이 이상해', 'web-01 에 디스크 추가했더니 이상해', 'api-01 에 등록 요청이 몰려'], 'add server': ['web-03 도 추가하려고', 'web-03 도 등록해줘'] }, { name: '서버', q: '서버 추가 방법' });
  assert.ok(guide.intent('서버 등록했는데 데이터가 하나도 없어', list, null).lost);
  // 사용자 가이드의 절 제목을 그대로 묻거나 다른 말로 물으면 그 절이 먼저다
  for (const [q, t] of [['알림이 안 와요', '상황별로 찾기 > 알림이 안 와요'], ['메일이 안 옴', '상황별로 찾기 > 알림이 안 와요'], ['서비스가 느려요', '상황별로 찾기 > 서비스가 느려요'], ['연결이 안 될 때', '대상 추가하기 > 연결이 안 될 때'], ['데이터 저장 폴더를 바꾸려면?', '운영하기 > 포트, 저장 폴더 같은 설정 바꾸기'], ['지난 시간 데이터는 어떻게 봐?', '화면 기본 사용법 > 기간 고르기: 지난 시간 보기'], ['윈도우 에이전트 옵션 알려줘', '대상 추가하기 > 서버']]) {
    const l = guide.howTo(q, () => true, true).data.설명서.map((d) => d.제목);
    assert.equal(l[0], t, q); assert.ok(!l.some((x) => /외부 수신/.test(x)), '"외부 수신"은 관계없다');
  }
  for (const [q, re] of [['수집 서버 포트 바꾸는 방법', /WATCHING_PORT/], ['예비 서버 연결하는 방법', /예비 서버 연결하기/], ['에이전트 자동 업데이트 켜는 방법', /--auto-update/]]) assert.match(JSON.stringify(guide.howTo(q, () => true, true).data.설명서), re, q);
  // 용어를 물으면 그 말의 줄을 준다. 다른 질문에는 끼어들지 않는다
  for (const [q, re] of [['iowait 가 뭐야?', /^iowait: /], ['TPS 가 뭐야?', /^TPS: /], ['갭이 뭐야?', /^갭: /], ['데드락이 뭐야?', /^교착 상태/], ['apdex 가 뭔가요?', /^Apdex/], ['DB 락이 뭐야?', /^락: /], ['힙이 뭐야?', /^힙 메모리/], ['time wait 무슨 뜻이야?', /^TIME_WAIT/], ['iowait 설명해줘', /^iowait/]]) { const d = guide.howTo(q, () => true, true).data.설명서[0]; assert.equal(d.제목, '용어', q); assert.match(d.내용, re, q); }
  for (const q of ['로그 어디서 봐?', '응답시간이 느린데 뭐부터 봐야 해?', '대상 추가할 때 무엇이 필요해?', '에러율이 갑자기 올랐는데 무슨 일이야?', '에이전트 설치가 안 되는데 뭐가 문제야?', '수집 서버 백업은 뭐로 해?']) assert.notEqual(guide.howTo(q, () => true, true).data.설명서[0].제목, '용어', q);
  assert.ok(!JSON.stringify(guide.howTo('이 가이드에서 아직 확인하지 못한 것', () => true, true).data.설명서).includes('아직 확인하지 못한 것'));
});

test('화면 안내는 읽는 순서를 탭 이름처럼 보이게 적지 않는다', () => {
  for (const p of guide.PLACES) assert.doesNotMatch(p.body, /→[^.]*순서로 읽습니다/, p.id);
  assert.match(guide.PLACES.find((p) => p.id === 'server.dash').body, /이 화면 하나를 위에서 아래로 읽습니다: 지금 상태, 추이, 자세한 정보\. 탭 이름이 아니라/);
});
