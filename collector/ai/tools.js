// 에이전트가 쓸 수 있는 조회. 모두 읽기만 한다. 설정이나 서버를 바꾸는 것은 여기에 두지 않는다.
// 화면이 쓰는 조회 주소를 그대로 부른다(ask). 그래서 질문한 사람이 볼 수 없는 대상은 여기서도 나오지 않는다.
// 이미 모아 둔 데이터만 읽고, 운영 서버나 DB 에는 접속하지 않는다.
const { sqlShape } = require('./mask');
const guide = require('./guide');

const KINDS = { app: '애플리케이션', server: '서버', db: '데이터베이스', web: '웹사이트(방문자 브라우저)', url: 'URL 확인', mw: '미들웨어', net: '네트워크 장비', job: '정기 작업', game: '게임' };
const LEVEL = { warning: '주의', serious: '경고', critical: '심각', good: '해소', info: '알림' };
const HOUR = 3600000, enc = encodeURIComponent;

// ---------- 모델에게 알려 줄 조회 목록 ----------
const str = (description, more) => ({ type: 'string', description, ...more });
const RANGE = { from: str('시작 시각. "YYYY-MM-DD HH:mm" 또는 "YYYY-MM-DD HH:mm:ss". 비우면 기본 기간'), to: str('끝 시각. 같은 형식. 비우면 기본 기간') };
const APP = { name: str('애플리케이션 이름') };
const tool = (name, description, properties = {}, required = []) => ({ name, description, parameters: { type: 'object', properties, required } });
const DEFS = [
  tool('overview', '지금 켜져 있는 알림, 하루 안의 배포, 볼 수 있는 대상 목록, 애플리케이션이 부르는 곳(DB · 외부 서비스)과 최근 속도. 어디부터 볼지 모를 때 가장 먼저 쓴다.'),
  tool('alerts', '기간에 켜졌던 알림의 기록: 언제 켜져 언제 풀렸는지.', { ...RANGE, kind: str('대상 종류', { enum: Object.keys(KINDS) }), name: str('대상 이름'), text: str('제목이나 내용에서 찾을 말') }),
  tool('metrics', '대상 하나의 지표 추이. 항목마다 가장 작은 값 · 평균 · 가장 큰 값과 그 시각, 시간순 값을 준다. 언제부터 나빠졌는지 볼 때 쓴다.', { kind: str('대상 종류', { enum: ['app', 'server', 'db', 'web', 'url', 'mw', 'net', 'job'] }), name: str('대상 이름'), ...RANGE }, ['kind', 'name']),
  tool('app_stats', '애플리케이션의 기능 · SQL · 외부 호출 · 부른 쪽 순위. 시간을 많이 쓴 순서다.', { ...APP, ...RANGE }, ['name']),
  tool('app_errors', '애플리케이션에서 난 에러의 종류, 횟수, 처음과 마지막 시각, 난 기능.', { ...APP, ...RANGE }, ['name']),
  tool('find_requests', '조건에 맞는 요청을 찾는다. 결과의 요청 번호를 request_detail 에 넣으면 단계별 시간을 볼 수 있다.', { ...APP, ...RANGE, service: str('기능 이름. app_stats 에 나온 그대로'), min_ms: { type: 'number', description: '이 시간(밀리초)보다 오래 걸린 것만' }, only_error: { type: 'boolean', description: '실패한 것만' }, status: str('응답 코드. 500 또는 5xx'), text: str('주소 · 기능 · 에러에서 찾을 말'), sort: str('slow 느린 순, recent 최근 순', { enum: ['slow', 'recent'] }) }, ['name']),
  tool('request_detail', '요청 하나가 어느 단계(함수 · SQL · 외부 호출)에서 시간을 썼는지와 그 요청이 남긴 로그.', { id: str('요청 번호. find_requests 에 나온 것') }, ['id']),
  tool('logs', '로그의 줄을 찾는다. 최근 것부터 준다. query 는 띄어 쓴 낱말이 모두 든 줄을 찾고, 낱말 앞에 - 를 붙이면 그 말이 없는 줄, status>=500 처럼 항목으로도 찾는다.', { kind: str('대상 종류', { enum: ['app', 'server', 'mw'] }), name: str('대상 이름'), ...RANGE, query: str('찾을 말'), level: str('warn 은 경고와 에러', { enum: ['error', 'warn'] }) }, ['kind', 'name']),
  tool('database', '데이터베이스의 상태: 접속 수, 락 대기, 느린 쿼리 순위, 기다린 이유, 거의 찬 저장 공간, 그 기간에서 가장 심했던 때의 세션(누가 누구를 막았는지).', { name: str('데이터베이스 이름'), ...RANGE, at: str('이 시각의 세션을 본다. 비우면 가장 심했던 때') }, ['name']),
  tool('server_processes', '서버에서 CPU 와 메모리를 많이 쓴 프로그램.', { name: str('서버 이름'), at: str('이 시각의 것. 비우면 지금') }, ['name']),
  tool('releases', '애플리케이션의 배포 기록과, 마지막 배포 앞뒤의 속도 · 에러 비교, 배포 무렵에만 남은 로그.', { ...APP }, ['name']),
  tool('runtime', '애플리케이션 프로세스의 상태: 메모리, GC, 이벤트 루프 지연, 스레드, DB 커넥션 풀이 가득 찼는지.', { ...APP, ...RANGE }, ['name']),
  tool('add_guide', 'Watching 에 지켜볼 것을 추가하는 방법: 순서, 명령, 필요한 권한, 안 될 때 확인할 것. "추가" · "설치" · "연결" · "붙이는" 방법을 물으면 쓴다. 종류를 몰라도 쓸 수 있다.', { what: str('추가하려는 것. 예: MySQL, nginx, Java, 서버. 질문에 적힌 말 그대로'), os: str('실행하는 PC', { enum: ['linux', 'windows'] }), place: str('어디에서 도는지. same 은 수집 서버와 같은 PC', { enum: ['same', 'other', 'docker'] }) }, ['what']),
  tool('connections', '대상마다 데이터가 들어오고 있는지, 마지막으로 받은 때, 안 들어오는 까닭. 수집 서버가 거부한 데이터. "추가했는데 데이터가 안 온다", "목록에 안 나온다"고 하면 add_guide 와 함께 쓴다.'),
  tool('how_to', 'Watching 의 사용법을 설명서와 화면 설명에서 찾는다: 알림 기준 · 메일 · Slack, 로그 연결, 에이전트 업데이트, 사용자, 보관 기간, 어느 화면에서 하는지.', { question: str('찾을 말. 예: 알림 기준 바꾸기') }, ['question']),
  tool('web_summary', '웹사이트 방문자가 겪은 속도, 느린 페이지, 화면 에러, 서버 호출.', { name: str('웹사이트 이름'), ...RANGE }, ['name']),
];

// ---------- 다듬기 ----------
const r2 = (v) => (typeof v === 'number' ? (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 100) / 100) : v);
const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; };
const drop = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));

// 길면 가장 긴 목록부터 줄인다. 잘린 글이 아니라 온전한 JSON 으로 남긴다
function fit(data, max) {
  let text = JSON.stringify(data);
  for (let i = 0; text.length > max && i < 40; i++) {
    let best = null, size = 0;
    const walk = (v) => { if (!v || typeof v !== 'object') return; if (Array.isArray(v) && v.length > 1) { const n = JSON.stringify(v).length; if (n > size && !v.some((x) => Array.isArray(x) && x.length > 1 && JSON.stringify(x).length > n * 0.6)) { size = n; best = v; } } for (const x of Object.values(v)) walk(x); };
    walk(data);
    if (!best) break;
    best.length = Math.max(1, Math.floor(best.length * 0.7));
    data.줄임 = '내용이 길어 목록의 뒷부분을 뺐습니다. 기간이나 조건을 좁히면 더 볼 수 있습니다';
    text = JSON.stringify(data);
  }
  return text.length > max ? { 오류: '내용이 너무 깁니다. 기간이나 조건을 좁혀 주세요' } : data;
}

const UNIT = {
  app: { tps: '초당 요청(건/초)', avg: '평균 응답(ms)', err: '에러 수(칸마다 센 수)', errRate: '에러율(%)', active: '처리 중인 요청' },
  server: { cpu: 'CPU(%)', mem: '메모리(%)', disk: '가장 찬 디스크(%)', ioUtil: '디스크 사용률(%)', iow: '디스크 읽고 쓴 양(바이트/초)', wa: 'CPU 의 입출력 대기(%)', st: '가상 머신에 빼앗긴 CPU(%)', swap: '스왑(%)', rx: '받은 양(바이트/초)', tx: '보낸 양(바이트/초)', gpu: 'GPU(%)', gpuMem: 'GPU 메모리(%)' },
  db: { conn: '접속 수', maxConn: '접속 한도', tps: '초당 트랜잭션', qps: '초당 쿼리', hit: '캐시 적중률(%)', active: '실행 중 세션', waiting: '락 대기 세션', idleTx: '트랜잭션을 연 채 쉬는 세션', deadlocks: '교착(칸마다 센 수)', slowN: '느린 쿼리(칸마다 센 수)', lag: '복제 지연(초)', down: '응답 없음', rowsRead: '읽은 줄/초', rowsWrite: '쓴 줄/초' },
  web: { pv: '분당 페이지 뷰', load: '화면 뜨는 시간(ms)', err: '분당 화면 에러', ajaxAvg: '서버 호출 평균(ms)' },
  url: { ms: '응답시간(ms)', mx: '가장 긴 응답(ms)', up: '성공률(%)' },
  net: { inBps: '받은 양(bps)', outBps: '보낸 양(bps)', up: '켜진 포트', down: '응답 없음', errs: '포트 에러(칸마다 센 수)' },
};
// 그 DB 에만 있는 지표 (Oracle · SQL Server). 화면의 이름은 web/views/db/db-engines.js 에 있다. 여기에 없는 것은 받은 이름 그대로 준다
const DB_MORE = { execs: '초당 SQL 실행', hardParse: '초당 하드 파싱', redo: '리두 발생량(바이트/초)', readBytes: '디스크 읽기(바이트/초)', sga: 'SGA 메모리(바이트)', pga: 'PGA 메모리(바이트)', ple: '페이지가 메모리에 머무는 시간(초)', compiles: '초당 컴파일', reads: '초당 페이지 읽기', writes: '초당 페이지 쓰기', log: '로그 쓰기(바이트/초)', mem: '쓰는 메모리(바이트)', grants: '메모리를 기다리는 쿼리' };
const dbUnits = (rows) => ({ ...UNIT.db, ...Object.fromEntries(Object.keys(rows[0] || {}).filter((k) => k.startsWith('x_') && !/M[xn]$/.test(k)).map((k) => [k, DB_MORE[k.slice(2)] || k.slice(2)])) });
const suffix = (o, s) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k + s, v]));
// 시간순 값을 요약하고 24칸으로 줄인다. 잠깐 튄 값이 사라지지 않게 가장 큰 값과 시각은 줄이기 전의 것으로 적는다
const COUNT = /칸마다 센 수/; // 평균을 내면 뜻이 없는 것: 합계로 준다
function series(rows, names, at) {
  const keys = Object.keys(names).filter((k) => rows.some((r) => Number.isFinite(Number(r[k])) && r[k] != null));
  if (!keys.length) return { 안내: '이 기간에 기록이 없습니다' };
  const 요약 = {};
  for (const k of keys) {
    // 칸마다 함께 온 진짜 최고(…Mx) · 최저(…Mn) · 평균(…Av) · 무게(wt)를 쓴다. 화면의 숫자와 같은 셈이다 (web/app.js 의 sumCells)
    const v = rows.filter((r) => r[k] != null).map((r) => [Number(r[k + 'Mx'] ?? r[k]), r.t, Number(r[k + 'Mn'] ?? r[k]), Number(r[k + 'Av'] ?? r[k]), Number((r.wt && r.wt[k]) || r.n) || 1, Number(r[k])]);
    const top = v.reduce((a, b) => (b[0] > a[0] ? b : a));
    if (COUNT.test(names[k])) { 요약[names[k]] = { 합계: r2(v.reduce((a, b) => a + b[0], 0)), 가장_많은_칸: r2(top[0]), 그_시각: at(top[1]) }; continue; }
    요약[names[k]] = { 최소: r2(Math.min(...v.map((x) => x[2]))), 평균: r2(v.reduce((a, b) => a + b[3] * b[4], 0) / v.reduce((a, b) => a + b[4], 0)), 최대: r2(top[0]), 최대_기준: rows.some((r) => r[k] != null && r[k + 'Mx'] == null) ? '여러 초를 묶은 칸의 평균 가운데 가장 큰 것 (순간값은 더 컸을 수 있음)' : undefined, 최대_시각: at(top[1]), 마지막: r2(v[v.length - 1][5]) };
  }
  const main = keys.filter((k) => rows.some((r) => Number(r[k]))).slice(0, 8), n = Math.max(1, Math.ceil(rows.length / 24)), 줄 = [];
  for (let i = 0; i < rows.length; i += n) {
    const part = rows.slice(i, i + n);
    줄.push([at(part[0].t), ...main.map((k) => { const v = part.filter((r) => r[k] != null).map((r) => Number(r[k])); return v.length ? r2(v.reduce((a, b) => a + b, 0) / (COUNT.test(names[k]) ? 1 : v.length)) : null; })]);
  }
  const has = rows.filter((r) => keys.some((k) => r[k] != null)), sec = keys.some((k) => /초당|\/초/.test(names[k]));
  const cell = rows.reduce((m, r, i) => (i && r.t > rows[i - 1].t ? Math.min(m, r.t - rows[i - 1].t) : m), HOUR), end = has[has.length - 1].t + (rows.length > 1 ? cell : 0); // 줄의 시각은 칸이 시작한 때다
  return { 자료가_있는_때: `${at(has[0].t)} ~ ${at(Math.max(has[has.length - 1].t, Math.min(end, Date.now())))} (이 밖의 시간은 기록이 없어 알 수 없습니다)`, ...(sec ? { 단위: '"초당"과 "/초"는 1초에 몇인지입니다. 시간당이나 분당이 아닙니다' } : {}), 요약, 추이: { 열: ['시각', ...main.map((k) => names[k])], 줄 } };
}

class Miss extends Error {} // 모델이 고쳐서 다시 부를 수 있는 잘못

// ctx: { ask(주소) → { status, json }, me, tz(분), win: { from, to }, S }
async function run(name, a, ctx) {
  const def = DEFS.find((d) => d.name === name);
  if (!def) throw new Miss(`없는 조회입니다: ${clip(name, 40)}. 쓸 수 있는 것: ${DEFS.map((d) => d.name).join(', ')}`);
  for (const k of def.parameters.required) if (a[k] == null || a[k] === '') throw new Miss(`${k} 값이 필요합니다`);
  const { S, me, tz } = ctx, now = Date.now();
  const text = (k, n = 200) => (a[k] == null || typeof a[k] === 'object' ? '' : String(a[k]).trim().slice(0, n));

  // ---------- 시각 ----------
  const at = (t) => (t > 0 ? new Date(t + tz * 60000).toISOString().slice(0, 19).replace('T', ' ') : '');
  const when = (k) => {
    const s = text(k, 40);
    if (!s) return 0;
    const m = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?/.exec(s);
    if (!m) throw new Miss(`${k} 는 "2026-01-31 09:30" 처럼 적어 주세요`);
    return Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - tz * 60000;
  };
  let from = when('from'), to = when('to'), note;
  if (!to) to = from ? Math.min(now, Math.max(ctx.win.to, from + HOUR)) : ctx.win.to;
  if (!from) from = a.to ? to - (ctx.win.to - ctx.win.from) : ctx.win.from;
  if (from >= to) throw new Miss('from 이 to 보다 앞이어야 합니다');
  const most = (name === 'metrics' || name === 'alerts' ? 168 : 24) * HOUR; // 넓은 기간을 훑느라 수집이 늦어지지 않게
  if (to - from > most) { from = to - most; note = `한 번에 ${most / HOUR}시간까지만 볼 수 있어 뒤쪽만 봤습니다`; }
  const span = `from=${Math.round(from)}&to=${Math.round(to)}`, 기간 = `${at(from)} ~ ${at(to)}`;

  // ---------- 대상 ----------
  const label = (kind, n) => { const m = S.meta.of(kind, n); return (m && m.alias) || n; };
  function target(kind, n) {
    if (S.targets.has(`${kind}:${n}`) && S.can(me, kind, n)) return n;
    // 볼 수 없는 대상도 없는 대상과 똑같이 답한다: 있다는 것을 알리지 않게
    const near = [...S.targets.values()].filter((t) => t.kind === kind && S.can(me, t.kind, t.name)).slice(0, 30).map((t) => t.name);
    throw new Miss(`${KINDS[kind] || '대상'} "${clip(n, 60)}" 이(가) 없습니다.${near.length ? ` 볼 수 있는 이름: ${near.join(', ')}` : ' 볼 수 있는 대상이 없습니다.'}`);
  }
  const get = async (path) => {
    const r = await ctx.ask(path);
    if (r.status >= 400 || !r.json) throw new Miss((r.json && r.json.error) || '조회하지 못했습니다');
    return r.json;
  };
  const see = (kind, n, page, what, more) => ({ kind, name: n, page, from: Math.round(from), to: Math.round(to), label: `${label(kind, n)} ${what}`, ...more });
  const give = (say, ref, data) => ({ say, ref, data: drop({ 안내: note, ...data }) });

  // ---------- 사용법 ----------
  if (['add_guide', 'connections', 'how_to'].includes(name)) {
    const admin = me.role === 'admin', p = await get('/api/project'), project = { port: p.port, external: p.external, platform: p.platform, tls: p.tls };
    const list = S.mwmon.catalog(false).list.map((t) => (t.own ? guide.ownTemplate(t) : t));
    const x = name === 'add_guide' ? guide.add(text('what', 500), { list, os: text('os', 20), place: text('place', 20), project, admin })
      : name === 'how_to' ? guide.howTo(text('question', 500), (k) => (admin || !['audit', 'system', 'ai'].includes(k)) && !(S.scoped(me) && ['report', 'usage', 'audit', 'system', 'api'].includes(k)), admin)
      : guide.connections(S, me, (k, n) => S.can(me, k, n), project, at);
    // 추가 방법과 사용법은 제품의 글뿐이라 가릴 것이 없다. 가리면 계정을 만드는 SQL 이 틀린 명령이 된다
    return { ...give(x.say, x.ref, { 답하는_법: name === 'connections' ? '' : '"결론" · "근거" · "해결 방법" 제목을 쓰지 않습니다. 여는_곳을 먼저 말하고, 할 일을 번호 순서로 짧게 적습니다', ...x.data }), ours: name !== 'connections' };
  }

  if (name === 'overview') {
    const { firing } = await get('/api/firing');
    const list = [...S.targets.values()].filter((t) => S.can(me, t.kind, t.name)), seen = {};
    for (const t of list) (seen[KINDS[t.kind] || t.kind] ||= []).push(drop({ 이름: t.name, 별명: label(t.kind, t.name) !== t.name ? label(t.kind, t.name) : '', 마지막_수신: ['url', 'job'].includes(t.kind) ? '' : at(t.last) }));
    const calls = [];
    for (const t of list.filter((x) => x.kind === 'app').slice(0, 40)) { const app = S.apps.get(t.name); if (app) for (const e of S.seeEdges(me, S.topology(t.name, app)).slice(0, 12)) calls.push(drop({ 부르는_쪽: e.from, 불리는_쪽: e.to, 종류: e.kind, 횟수: e.calls, 평균_ms: r2(e.avg), 에러율: r2(e.errRate) })); }
    // 배포 뒤에 켜진 알림이 있으면 함께 적어, 시각을 견주지 못하는 작은 모델도 알아보게 한다
    const 최근_배포 = list.filter((x) => x.kind === 'app').map((t) => ({ t, r: S.releases.latest(t.name, now - 24 * HOUR) })).filter((x) => x.r).sort((x, y) => y.r.at - x.r.at).slice(0, 10)
      .map(({ t, r }) => drop({ 애플리케이션: t.name, 버전: `${r.prev} → ${r.rel}`, 시각: at(r.at), 배포_뒤_1시간_안에_켜진_알림: firing.filter((f) => f.target && f.target.kind === 'app' && f.target.name === t.name && f.since >= r.at && f.since < r.at + HOUR).slice(0, 3).map((f) => `${at(f.since)} ${f.title}`) }));
    return give('전체 상태와 켜진 알림', { kind: 'home', label: '전체 현황' }, {
      켜진_알림: firing.length ? firing.slice(0, 25).map((f) => drop({ 등급: LEVEL[f.level] || f.level, 제목: f.title, 내용: clip(f.detail, 300), 대상: f.target && `${KINDS[f.target.kind]} ${f.target.name}`, 언제부터: at(f.since) })) : '없음',
      하루_안의_배포: 최근_배포.length ? 최근_배포 : '없음',
      대상: Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, v.sort((x, y) => x.이름.localeCompare(y.이름)).slice(0, 60)])), 대상_수: list.length, 최근_호출_관계: calls,
    });
  }

  if (name === 'alerts') {
    const kind = text('kind', 20), n = text('name');
    if (n && kind) target(kind, n);
    const r = await get(`/api/incidents?limit=30&${span}&kind=${enc(kind)}&name=${enc(n)}&q=${enc(text('text', 100))}`);
    return give(`알림 기록${n ? ' · ' + n : ''}`, { kind: 'events', label: '알림 기록' }, { 기간, 알림: r.list.length ? r.list.map((x) => drop({ 등급: LEVEL[x.level] || x.level, 제목: x.title, 내용: clip(x.detail, 300), 대상: x.target && `${KINDS[x.target.kind]} ${x.target.name}`, 켜진_때: at(x.t), 풀린_때: x.until ? at(x.until) : x.once ? '' : '아직 켜져 있음' })) : '없음', 더_있음: r.more || undefined });
  }

  if (name === 'metrics') {
    const kind = text('kind', 20); if (!def.parameters.properties.kind.enum.includes(kind)) throw new Miss('지표를 볼 수 없는 종류입니다');
    const n = target(kind, text('name'));
    const ref = see(kind, n, 'dash', '추이'), say = `${n} 지표`;
    if (kind === 'db') { const { rows } = await get(`/api/db/${enc(n)}?${span}`); return give(say, ref, { 기간, ...series(rows, dbUnits(rows), at) }); }
    if (kind === 'net') { const v = await get(`/api/net/${enc(n)}?${span}`); return give(say, ref, { 기간, ...series(v.rows, UNIT.net, at), 장비: series(v.health, { cpu: 'CPU(%)', mem: '메모리(%)', temp: '온도(°C)' }, at).요약 }); }
    if (kind === 'job') { const v = await get(`/api/job/${enc(n)}?${span}`); return give(say, ref, { 기간, 상태: v.state, 실행_기록: v.history.slice(0, 40).map((h) => drop({ 시각: at(h.t), 걸린_ms: h.ms, 결과: h.ok ? '성공' : '실패', 종료_코드: h.code, 메모: clip(h.note, 200) })) }); }
    if (kind === 'mw') {
      const v = await get(`/api/mw/${enc(n)}?${span}`), names = Object.fromEntries(v.values.map((x) => [x.id, x.title + (x.unit ? `(${x.unit})` : '')]));
      return give(say, ref, { 기간, 제품: v.file.replace(/\.json$/, ''), ...series(v.points.map((p) => ({ t: p.t, ok_: p.ok, ...p.v, ...suffix(p.vMx, 'Mx'), ...suffix(p.vMn, 'Mn'), ...suffix(p.vAv, 'Av'), wt: (p.wt || {}).v })), { ok_: '응답함(1) · 안 함(0)', ...names }, at) });
    }
    return give(say, ref, { 기간, ...series(await get(`/api/history?kind=${kind}&name=${enc(n)}&${span}`), UNIT[kind], at) });
  }

  if (name === 'app_stats' || name === 'app_errors') {
    const n = target('app', text('name')), d = await get(`/api/app/${enc(n)}/stats?${span}`);
    // 요청 기록은 통계보다 먼저 지워진다. 지워진 때를 "에러가 없었다"고 말하지 않도록 화면과 같이 밝힌다
    const gone = d.txFrom >= d.to && d.total > 0, 기록이_남은_때 = gone ? '이 기간의 요청 기록은 보관 기간이 지나 지워졌습니다' : d.long ? `${at(d.txFrom)}부터. 그 앞의 에러 내용 · SQL · 외부 호출은 지워져 여기에 없습니다` : '';
    if (name === 'app_errors') return give(`${n} 에러`, see('app', n, 'err', '에러'), { 기간, 기록이_남은_때, 내용이_지워진_앞의_실패_수: (!gone && d.errOld) || undefined, 전체_요청: gone ? d.total : d.seen ?? d.total, ...(gone ? {} : { 기능별: (await get(`/api/app/${enc(n)}/errors?${span}`)).services.slice(0, 12).map((s) => ({ 기능: s.service, 요청: s.all, 에러: s.n })) }), 에러: gone ? '알 수 없음 (기록이 지워짐)' : d.errors.length ? d.errors.slice(0, 20).map((e) => drop({ 내용: clip(e.message, 400), 횟수: e.count, 처음: at(e.first), 마지막: at(e.last), 기능: e.service, 예: e.id })) : d.errOld ? '요청 기록이 남아 있는 동안에는 없음' : '없음' });
    const by = (x) => (x.count || 0) * (x.avg || 0), sort = (l) => [...(l || [])].sort((x, y) => by(y) - by(x));
    return give(`${n} 통계`, see('app', n, 'stats', '통계'), {
      기간, 기록이_남은_때, 전체_요청: d.total,
      기능: sort(d.services).slice(0, 15).map((s) => drop({ 기능: s.service, 횟수: s.count, 평균_ms: r2(s.avg), p95_ms: r2(s.p95), 최대_ms: r2(s.max), 에러: s.errors, 그중_SQL_평균_ms: r2(s.sqlAvg), 그중_외부호출_평균_ms: r2(s.apiAvg) })),
      SQL: sort(d.sqls).slice(0, 12).map((s) => drop({ SQL: clip(sqlShape(s.sql), 400), 곳: s.target, 횟수: s.count, 평균_ms: r2(s.avg), 최대_ms: r2(s.max), 에러: s.errors })),
      외부_호출: sort(d.apis).slice(0, 8).map((s) => drop({ 호출: clip(s.name || s.api || s.url, 200), 곳: s.target, 횟수: s.count, 평균_ms: r2(s.avg), 최대_ms: r2(s.max), 에러: s.errors })),
      부른_쪽: (d.callers || []).filter((c) => c.kind !== 'hidden').slice(0, 6).map((c) => drop({ 이름: clip(c.caller, 100), 횟수: c.count, 평균_ms: r2(c.avg), 에러: c.errors })),
    });
  }

  if (name === 'find_requests') {
    const n = target('app', text('name')), ms = Number(a.min_ms);
    const r = await get(`/api/app/${enc(n)}/tx?${span}&limit=15&service=${enc(text('service', 300))}&min=${ms > 0 ? Math.round(ms) : 0}&error=${a.only_error === true || a.only_error === 'true' ? 1 : 0}&st=${enc(text('status', 5))}&q=${enc(text('text'))}&sort=${text('sort') === 'recent' ? 'recent' : 'slow'}`);
    return give(`${n} 요청 찾기`, see('app', n, 'tx', '요청 찾기'), { 기간, 맞는_요청: r.total, 그중_실패: r.fails, 요청: r.rows.map(([id, end, el, err, svc, sql, api, , st, , sqln]) => drop({ 번호: id, 끝난_시각: at(end), 걸린_ms: el, 기능: svc, SQL_ms: r2(sql), SQL_수: sqln, 외부호출_ms: r2(api), 응답_코드: st, 실패: err ? '예' : '' })) });
  }

  if (name === 'request_detail') {
    const id = text('id', 40);
    if (!/^(?:[0-9a-f]{12}|[0-9a-f]{32})$/.test(id)) throw new Miss('요청 번호는 find_requests 에 나온 것을 그대로 넣어 주세요');
    const x = await get(`/api/tx/${id}`), l = await get(`/api/logs?tx=${x.id}`);
    // 바인드 값 · 결과 · 본문은 보내지 않는다
    const all = (x.steps || []).map((s, i) => ({ s, i })), top = new Set([...all].sort((p, q) => (q.s.el || 0) - (p.s.el || 0)).slice(0, 40).map((p) => p.i));
    const 단계 = all.filter((p) => top.has(p.i)).map(({ s }) => drop({ 종류: s.t, 이름: clip(s.t === 'sql' ? sqlShape(s.name) : s.name, 400), 곳: s.target, 시작_ms: s.off, 걸린_ms: s.el, 읽은_줄: s.rows, 응답_코드: s.status, 에러: s.err ? clip(typeof s.err === 'string' ? s.err : '예', 400) : '' }));
    from = x.start - 600000; to = Math.min(now, x.end + 600000);
    return give(`요청 ${x.id} 상세`, see('app', x.agent, 'tx', `요청 ${x.id}`, { tx: x.id }), {
      요청: drop({ 번호: x.id, 애플리케이션: x.agent, 기능: x.service, 시작: at(x.start), 걸린_ms: x.elapsed, 에러: clip(typeof x.error === 'string' ? x.error : x.error && x.error.message, 600), SQL_ms: r2(x.sqlTime), SQL_수: x.sqlCount, 외부호출_ms: r2(x.apiTime), 주소: x.http && clip(x.http.url, 300), 응답_코드: x.http && x.http.st }),
      단계, 단계_수: all.length, 로그: l.rows.slice(0, 20).map((r) => ({ 시각: at(r.t), 등급: r.lv, 줄: clip(r.msg, 500) })),
    });
  }

  if (name === 'logs') {
    const kind = text('kind', 20); if (!['app', 'server', 'mw'].includes(kind)) throw new Miss('kind 는 app, server, mw 가운데 하나입니다');
    const n = target(kind, text('name')), lv = text('level') === 'error' ? 'error' : text('level') === 'warn' ? 'warn+' : '';
    const r = await get(`/api/logs?kind=${kind}&name=${enc(n)}&${span}&limit=40&lv=${enc(lv)}&q=${enc(text('query'))}`);
    return give(`${n} 로그${text('query') ? ` "${clip(text('query'), 40)}"` : ''}`, see(kind, n, 'logs', '로그'), { 기간, 맞는_줄: r.total, 줄: r.rows.length ? r.rows.map((x) => drop({ 시각: at(x.t), 등급: x.lv, 파일: x.src, 요청_번호: x.tx, 줄: clip(x.msg, 400) })) : '없음' });
  }

  if (name === 'database') {
    const n = target('db', text('name')), t = when('at'), d = await get(`/api/db/${enc(n)}?${span}`), s = await get(`/api/db/${enc(n)}/snap?${t ? `at=${t}` : span}`);
    const rank = (x) => (s.sessions.some((y) => (y.blockedBy || []).includes(x.id)) ? 0 : (x.blockedBy || []).length ? 1 : 2);
    const m = (d.last && d.last.m) || {}, blind = !!d.last && !d.last.down && !d.last.sessions.length && d.last.limits.includes('process');
    const full = ((d.stats && d.stats.spaces) || []).filter((x) => x.max > 0 && x.used / x.max >= 0.8).sort((x, y) => y.used / y.max - x.used / x.max);
    return give(`${n} 데이터베이스`, see('db', n, 'sessions', '세션 · 락', { at: s.t || undefined }), {
      기간, 제품: d.info && `${d.info.engine} ${d.info.version}`, 지금: drop({ 접속: m.conn, 접속_한도: m.maxConn, 초당_쿼리: r2(m.qps), 캐시_적중률: r2(m.hit) }), ...(({ 자료가_있는_때, 단위, 요약 }) => ({ 자료가_있는_때, 단위, 기간_요약: 요약 }))(series(d.rows, dbUnits(d.rows), at)),
      권한_부족: blind ? '모니터링 계정의 권한이 모자라 다른 세션과 락을 볼 수 없습니다. 세션과 락이 0 으로 보여도 없다는 뜻이 아닙니다' : '',
      거의_찬_저장_공간: full.slice(0, 8).map((x) => ({ 이름: x.name, 종류: { data: '데이터', log: '로그', temp: '임시', undo: 'UNDO' }[x.kind], 사용률: r2((x.used / x.max) * 100) })),
      느린_쿼리: d.slow.slice(0, 8).map((q) => drop({ SQL: clip(sqlShape(q.shape || q.sample), 500), 횟수: q.n, 평균_ms: r2(q.avg), 최대_ms: r2(q.max), 락을_기다린_횟수: q.locked })),
      최근_10분에_기다린_이유: d.waits.list.slice(0, 8).map((w) => ({ 이유: w.wait, 평균_세션_수: r2(w.n / (d.waits.ticks || 1)) })),
      설정_변경: d.paramLog.filter((p) => p.t >= to - 7 * 86400000 && p.t <= to).slice(0, 10).map((p) => ({ 시각: at(p.t), 이름: p.param, 전: clip(p.old, 80), 후: clip(p.new, 80) })),
      [t ? '그때의_세션' : '가장_심했던_때의_세션']: s.t ? { 시각: at(s.t), 락_대기: s.waiting, 실행_중: s.active, 세션: [...(s.sessions || [])].sort((x, y) => rank(x) - rank(y)).slice(0, 15).map((x) => drop({ 번호: x.id, 사용자: x.user, 프로그램: x.app, 상태: x.state, 기다리는_것: x.wait, 실행_ms: x.runMs, 트랜잭션_ms: x.xactMs, 쉰_ms: x.idleMs, SQL: clip(sqlShape(x.sql), 300), 이_세션을_막은_세션: x.blockedBy, 락: x.lock && `${x.lock.mode || ''} ${x.lock.obj || ''}`.trim() })) } : '기록 없음',
    });
  }

  if (name === 'server_processes') {
    const n = target('server', text('name')), t = when('at'), r = await get(`/api/server/${enc(n)}/procs${t ? `?at=${t}` : ''}`);
    if (t) { from = t - 1200000; to = Math.min(now, t + 1200000); }
    const rows = r.rows || [], pick = new Set([...[...rows].sort((x, y) => (y.cpu || 0) - (x.cpu || 0)).slice(0, 12), ...[...rows].sort((x, y) => (y.mem || 0) - (x.mem || 0)).slice(0, 5)]);
    return give(`${n} 프로세스`, see('server', n, 'proc', '프로세스'), { 시각: at(r.t), CPU_수: r.cpuCount, 메모리_GB: r2(r.memTotal / 1e9), 프로세스: pick.size ? [...pick].map((p) => drop({ 번호: p.pid, 이름: p.name, 명령: clip(p.cmd, 200), 사용자: p.user, CPU: r2(p.cpu), 메모리_MB: r2((p.mem || 0) / 1e6), 애플리케이션: (r.apps || {})[p.pid] })) : '이때의 기록이 없습니다' });
  }

  if (name === 'releases') {
    const n = target('app', text('name')), r = await get(`/api/app/${enc(n)}/releases`), c = r.compare;
    const side = (x) => x && drop(Object.fromEntries(Object.entries(x).filter(([, v]) => typeof v === 'number').map(([k, v]) => [k, r2(v)])));
    // 배포 무렵의 로그. 늘 나오는 줄 말고 드물게 나온 줄을 고른다: 스키마를 바꾼 기록 같은 것은 INFO 한 줄로만 남는다
    const near = [];
    if (c) {
      const kinds = new Map();
      for (const [a0, b0] of [[-60000, 30000], [-300000, -60000], [30000, 180000]]) {
        const l = await get(`/api/logs?kind=app&name=${enc(n)}&from=${c.at + a0}&to=${Math.min(now, c.at + b0)}&limit=300`);
        for (const x of l.rows) { const k = String(x.msg).replace(/[0-9a-f]{8,}|\d+/gi, '#').slice(0, 120), v = kinds.get(k); if (v) v.n++; else kinds.set(k, { x, n: 1 }); }
      }
      const rank = ({ x, n: many }) => many + (x.tx ? 5 : 0) - (/error|warn|fatal/i.test(x.lv || '') ? 3 : 0);
      near.push(...[...kinds.values()].sort((p, q) => rank(p) - rank(q) || Math.abs(p.x.t - c.at) - Math.abs(q.x.t - c.at)).slice(0, 15).sort((p, q) => p.x.t - q.x.t).map(({ x, n: many }) => drop({ 시각: at(x.t), 등급: x.lv, 줄: clip(x.msg, 300), 비슷한_줄: many > 1 ? many : undefined })));
    }
    return give(`${n} 배포`, { ...see('app', n, 'rel', '배포 비교'), from: undefined, to: undefined }, {
      배포: r.list.length ? r.list.slice(0, 10).map((x) => ({ 버전: x.rel, 처음_본_때: at(x.first), 마지막으로_본_때: at(x.last) })) : '버전 기록이 없습니다',
      비교: c && { 버전: c.rel, 앞_버전: c.prev, 바뀐_때: at(c.at), 견준_길이_분: Math.round(c.window / 60000), 짧음: c.short || undefined, 앞: side(c.before), 뒤: side(c.after), 많이_느려진_기능: (c.services || []).filter((s) => s.a && s.b && s.a.avg > s.b.avg * 1.3).slice(0, 8).map((s) => ({ 기능: s.service, 앞_평균_ms: r2(s.b.avg), 뒤_평균_ms: r2(s.a.avg), 앞_에러: s.b.err, 뒤_에러: s.a.err })) },
      배포_무렵의_로그: near,
    });
  }

  if (name === 'runtime') {
    const n = target('app', text('name')), r = await get(`/api/app/${enc(n)}/runtime?${span}`), mb = (rows) => rows.map((x) => ({ ...x, heap: x.heap && x.heap / 1e6, heapTotal: x.heapTotal && x.heapTotal / 1e6, rss: x.rss && x.rss / 1e6 }));
    const pools = Array.isArray(r.pools) ? r.pools : Object.values(r.pools || {});
    return give(`${n} 런타임`, see('app', n, 'runtime', '런타임'), { 기간, ...series(mb(r.rows), { heap: '쓰는 메모리(MB)', heapTotal: '잡아 둔 메모리(MB)', rss: '프로세스 메모리(MB)', cpu: 'CPU(%)', lag: '이벤트 루프 지연(ms)', lagMax: '가장 긴 지연(ms)', gcMs: '초당 GC(ms)', threads: '스레드', fds: '열린 파일' }, at), 커넥션_풀: pools.slice(0, 8).map((p) => drop({ 이름: p.name, 한도: p.max, 가장_많이_쓴_수: p.peakUse, 가장_많이_기다린_수: p.peakWaiting, 가장_오래_기다린_ms: r2(p.waitMax) })) });
  }

  const n = target('web', text('name')), w = await get(`/api/web/${enc(n)}/summary?${span}`), T = w.totals;
  return give(`${n} 방문자 화면`, see('web', n, 'dash', '한눈에 보기'), {
    기간, 방문: w.visit.count, 페이지_뷰: T.pv, 화면_뜨는_시간_ms: r2(T.load), p75_ms: r2(T.loadP75), LCP_p75_ms: r2(T.lcp), 화면_에러: T.errors, 서버_호출: { 횟수: T.ajax, 실패: T.ajaxFail, 평균_ms: r2(T.ajaxAvg), p95_ms: r2(T.ajaxP95) },
    페이지: w.pages.slice(0, 10).map((p) => drop({ 페이지: p.page, 조회: p.views, 뜨는_시간_ms: r2(p.load), 서버_응답_ms: r2(p.ttfb), 에러: p.errors })),
    호출: w.ajax.slice(0, 10).map((c) => drop({ 호출: clip(c.name, 200), 횟수: c.count, 평균_ms: r2(c.avg), p95_ms: r2(c.p95), 실패: c.fail })),
    에러: (w.errors || []).slice(0, 10).map((e) => drop({ 내용: clip(e.message, 300), 횟수: e.count, 마지막: at(e.last) })),
  });
}

module.exports = { DEFS, KINDS, Miss, run, fit };
