// 운영 기록: 감사 기록(누가 언제 무엇을 바꿨는지)과 사용량(대상별로 얼마나 받았는지, 예상 요금).
const { hide } = require('../core/secrets');
const KEEP_MS = 180 * 24 * 3600 * 1000; // 감사 기록은 6개월 보관

const dec = (s) => { try { return decodeURIComponent(s); } catch { return ''; } }; // 잘못된 % 표기가 와도 예외를 내지 않는다
module.exports = function createOps({ storage }) {
  const db = storage.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, t REAL, usr TEXT, role TEXT, action TEXT, detail TEXT, ip TEXT, ok REAL);
    CREATE INDEX IF NOT EXISTS audit_t ON audit (t);
    CREATE TABLE IF NOT EXISTS usage (day TEXT, kind TEXT, name TEXT, bytes REAL, msgs REAL, PRIMARY KEY (day, kind, name));
  `);
  // 위변조 방지: 줄마다 "앞 줄의 지문 + 이 줄의 내용" 으로 지문(h)을 만든다. 중간의 한 줄을 고치거나 지우면 그 뒤 지문이 모두 맞지 않게 된다.
  try { db.exec('ALTER TABLE audit ADD COLUMN h TEXT'); } catch {}
  const crypto = require('node:crypto');
  const sign = (prev, r) => crypto.createHash('sha256').update([prev, r.t, r.usr, r.role, r.action, r.detail, r.ip, r.ok].join('\u0001')).digest('hex');
  const rawIns = db.prepare('INSERT INTO audit (t, usr, role, action, detail, ip, ok, h) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  let lastH = (db.prepare('SELECT h FROM audit ORDER BY id DESC LIMIT 1').get() || {}).h || '';
  const ins = { run(t, usr, role, action, detail, ip, ok) { const r = { t, usr: String(usr), role: String(role || ''), action, detail, ip, ok }; lastH = sign(lastH, r); rawIns.run(r.t, r.usr, r.role, r.action, r.detail, r.ip, r.ok, lastH); } };
  // 조회 기록: 민감한 화면을 "본" 사실. 같은 사람이 같은 것을 10분 안에 다시 보면 한 번만 남긴다.
  const seen = new Map();
  function viewed(me, action, detail, ip) {
    if (!me || !me.name) return;
    const k = me.name + '\u0000' + action + '\u0000' + detail, now = Date.now();
    if (now - (seen.get(k) || 0) < 600000) return;
    seen.set(k, now);
    if (seen.size > 5000) for (const [x, t] of seen) if (now - t > 600000) seen.delete(x);
    ins.run(now, me.name, me.role, action, clean(detail, 300), clean(ip, 60), 1);
  }
  // 지문을 처음부터 다시 계산해 맞는지 본다. 보관 기간이 지나 지워진 앞부분은 검사하지 않는다(남아 있는 첫 줄부터).
  function verify() {
    const rows = db.prepare('SELECT id, t, usr, role, action, detail, ip, ok, h FROM audit WHERE h IS NOT NULL ORDER BY id').all();
    let prev = null, prevId = 0, bad = null;
    for (const r of rows) {
      if (prev !== null && !bad && (sign(prev, r) !== r.h)) bad = { id: r.id, t: r.t, why: r.id - prevId > 1 ? '앞의 기록이 지워졌거나 이 줄이 고쳐졌습니다' : '이 줄 또는 바로 앞 줄이 고쳐졌습니다' };
      prev = r.h; prevId = r.id;
    }
    const tail = rows.length ? rows[rows.length - 1].h === lastH : true;
    if (!bad && !tail) bad = { id: prevId, t: rows[rows.length - 1].t, why: '마지막 기록 뒤가 지워졌습니다' };
    return { ok: !bad, checked: rows.length, unsigned: db.prepare('SELECT count(*) AS n FROM audit WHERE h IS NULL').get().n, bad };
  }
  const up = db.prepare('INSERT INTO usage (day, kind, name, bytes, msgs) VALUES (?, ?, ?, ?, ?) ON CONFLICT (day, kind, name) DO UPDATE SET bytes = bytes + excluded.bytes, msgs = msgs + excluded.msgs');
  const day = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').slice(0, n);

  // 요청 경로 → 사람이 읽는 말. 비밀번호 · 키 같은 값은 절대 남기지 않는다.
  const names = (list, f) => (Array.isArray(list) ? list.map(f).filter(Boolean).slice(0, 8).join(', ') : '');
  const LABEL = {
    '/api/api-keys': (b) => ['API 키 만들기', clean(b.name, 40)],
    '/api/ai/ask': (b) => ['AI 에게 질문', b.about && b.about.name ? `보고 있던 대상: ${b.about.name}` : ''],
    '/api/ai/settings': (b) => ['AI 조사 설정 변경', `${b.on ? '켬' : '끔'} · ${b.provider || '고르지 않음'} ${(b.set && b.set.model) || ''}${b.set && b.set.key ? ' · 키 바꿈' : ''}`],
    '/api/ai/test': (b) => ['AI 연결 확인', `${b.provider || ''} ${(b.set && b.set.model) || ''}`],
    '/api/ai/models': (b) => ['AI 모델 목록 조회', `${b.provider || ''}`],
    '/api/settings': () => ['알림 설정 변경', '기준값 · 웹훅 · 메일 설정 저장'],
    '/api/custom-rules': (b) => b.add ? ['직접 만든 알림 조건 추가', `${(b.add && b.add.name) || ''} ${(b.add && b.add.target) || '모든 대상'}`] : b.del ? ['직접 만든 알림 조건 삭제', String(b.name || b.del)] : ['직접 만든 알림 조건 변경', `${(b.rules || []).length}개: ${names(b.rules, (r) => r && r.name)}`],
    '/api/log-rules': (b) => ['로그 패턴 알림 변경', `${(b.rules || []).length}개: ${names(b.rules, (r) => r && r.pattern)}`],
    '/api/diag': (b) => ['원격 진단 실행', `${b.app} · ${b.kind}`],
    '/api/db-cmd': (b) => [b.kind === 'explain' ? 'DB 실행 계획 조회' : b.kind === 'terminate' ? 'DB 세션 끊기' : 'DB 쿼리 취소', `${b.name}${b.pid ? ' · 세션 ' + b.pid : ''}${b.sql ? ' · ' + clean(hide(b.sql), 120) : ''}`],
    '/api/rum-error': (b) => ['화면 에러 표시', `${clean(b.app, 60)} · ${clean(b.name, 100)} · ${{ done: '해결함', hide: '무시' }[b.state] || '표시 풀기'}`],
    '/api/keep': (b) => ['보관 기간 변경', clean(JSON.stringify(b), 120)],
    '/api/mail-test': () => ['시험 메일 보내기', ''],
    '/api/ack': (b) => ['알림 확인 · 담당자 지정', `${clean(b.target, 60)} · ${clean(b.title, 80)}${b.owner ? ' · 담당 ' + clean(b.owner, 40) : ''}`],
    '/api/webhook-test': () => ['시험 웹훅 보내기', ''],
    '/api/urls': (b) => ['URL 대상 추가', `${b.name} · ${b.url}`],
    '/api/mw': (b) => [b.edit ? '미들웨어 설정 변경' : '미들웨어 추가', `${clean(b.name, 40)}${b.url ? ' · ' + clean(b.url, 200) : ''}`],
    '/api/jobs': (b) => [b.renew ? '정기 작업 주소 바꾸기' : b.edit ? '정기 작업 설정 변경' : '정기 작업 추가', clean(b.name, 60)],
    '/api/mute-sched': (b) => ['점검 예약 변경', `${(b.list || []).length}개: ${names(b.list, (r) => r && (r.note || r.at))}`],
    '/api/mw-test': (b) => ['미들웨어 연결 확인', clean(b.url, 200)],
    '/api/watches': (b) => ['프로세스 · 포트 감시 추가', `${b.server} · ${b.kind} ${b.value}`],
    '/api/target-meta': (b) => ['대상 이름표 · 묶음 · 메모 변경', `${clean(b.name, 80)}${b.alias ? ' → ' + clean(b.alias, 60) : ''}${b.group ? ' · 묶음 ' + clean(b.group, 30) : ''}${b.owner ? ' · 담당 ' + clean(b.owner, 60) : ''}`],
    '/api/geo-download': () => ['접속 지역 데이터 내려받기', 'db-ip.com'],
    '/api/web-origins': (b) => ['브라우저 허용 주소 변경', names(b.origins, (o) => o)],
    '/api/web-funnel': (b) => ['이동 경로 단계 변경', clean(b.app, 60)],
    '/api/ha': (b) => ['수집 서버 이중화', { invite: '예비 서버 연결 코드 만들기', cancel: '연결 코드 취소', remove: '이중화 끄기', again: '예비 서버를 처음부터 다시 맞추기', switch: '예비 서버로 넘기기' }[b.do] || ''],
    '/api/billing': () => ['요금 단가 변경', ''],
    '/api/control': (b) => ['몰림 막기 설정 변경', `${clean(b.app, 60)} · ${b.on ? '켬' : '끔'}${b.max ? ` · 동시 ${Number(b.max)}건까지` : ''}`],
    '/api/ip-mode': (b) => ['접속 IP 저장 방식 변경', { mask: '끝자리 가림', full: '전체 저장', off: '모으지 않음' }[b.mode] || ''],
    '/api/projects': (b) => ['프로젝트 추가', clean(b.name, 40)],
    '/api/dashboards': (b) => ['사용자 지정 대시보드 저장', names(b.boards, (x) => x && x.name)],
    '/api/reports': (b) => ['보고서 정기 메일 설정 변경', `매일 ${b.daily ? '켬' : '끔'} · 매주 ${b.weekly ? '켬' : '끔'} · 매달 ${b.monthly ? '켬' : '끔'} · ${b.hour}시${Array.isArray(b.kinds) ? ` · ${b.kinds.length}종류` : ''}`],
    '/api/report-send': () => ['보고서 메일 지금 보내기', ''],
  };
  function request(me, method, path, body, ip, ok = true) {
    let action, detail;
    const f = LABEL[path];
    if (f) [action, detail] = f(body || {});
    else if (method === 'DELETE' && path.startsWith('/api/api-keys/')) { action = 'API 키 지우기'; detail = dec(path.slice(14)); }
    else if (method === 'DELETE' && path.startsWith('/api/targets/')) { action = '대상 지우기 (기록 포함)'; detail = dec(path.slice(13)).replace('/', ' · '); }
    else if (method === 'DELETE') { action = '삭제'; detail = dec(path.replace(/^\/api\//, '')); }
    else { action = '변경'; detail = path; }
    ins.run(Date.now(), me.name, me.role, action, clean(String(detail).replace(/\bundefined\b/g, '(비어 있음)'), 300), clean(ip, 60), ok ? 1 : 0);
  }
  // 로그인 · 계정 관련 (auth 모듈의 결과를 보고 남긴다)
  function auth(me, method, path, body, status, ip) {
    const ok = status < 300 ? 1 : 0;
    const who = (me && me.name) || clean(body && body.name, 40) || '(알 수 없음)';
    const role = (me && me.role) || '';
    let action = '', detail = '';
    if (method === 'EXPORT') action = '감사 기록 내보내기';
    else if (path === '/api/auth/login') action = ok ? '로그인' : '로그인 실패';
    else if (path === '/api/auth/logout') action = '로그아웃';
    else if (path === '/api/auth/setup') action = '첫 관리자 계정 만들기';
    else if (path === '/api/auth/password') action = '비밀번호 변경';
    else if (path === '/api/auth/2fa/on') action = '2단계 인증 켜기';
    else if (path === '/api/auth/2fa/off') action = '2단계 인증 끄기';
    else if (path === '/api/auth/2fa/start') action = '2단계 인증 설정 시작';
    else if (path === '/api/auth/2fa/codes') action = '복구 코드 새로 받기';
    else if (method === 'RESET') { action = '비밀번호 재설정 (수집 서버에서 실행)'; detail = path; }
    else if (/^\/api\/users\/[^/]+\/(reset|2fa-off)$/.test(path)) { const reset = path.endsWith('/reset'); action = reset ? '비밀번호 재설정' : '다른 계정의 2단계 인증 끄기'; detail = dec(path.split('/')[3]); }
    else if (path === '/api/users' && method === 'POST') { action = '계정 추가'; detail = `${clean(body.name, 40)} (${body.role === 'admin' ? '관리자' : '보기 전용'})`; }
    else if (path.startsWith('/api/users/') && path.endsWith('/scope')) { action = '볼 수 있는 대상 변경'; const sc = Array.isArray(body.scope) ? body.scope : []; detail = `${dec(path.slice(11, -6))}: ${sc.length ? sc.slice(0, 8).join(', ') + (sc.length > 8 ? ` 외 ${sc.length - 8}` : '') : '전체'}`; }
    else if (path.startsWith('/api/users/') && path.endsWith('/role')) { action = '계정 권한 변경'; detail = `${dec(path.slice(11, -5))} → ${body.role === 'admin' ? '관리자' : '보기 전용'}`; }
    else if (path.startsWith('/api/users/') && method === 'DELETE') { action = '계정 삭제'; detail = dec(path.slice(11)); }
    else return;
    ins.run(Date.now(), who, role, action, clean(detail, 300), clean(ip, 60), ok);
  }

  // ---------- 사용량 ----------
  const buf = new Map();
  function usage(kind, name, bytes) {
    const k = `${kind}\u0000${clean(name, 80)}`;
    const u = buf.get(k) || { bytes: 0, msgs: 0 };
    u.bytes += bytes; u.msgs++;
    buf.set(k, u);
  }
  const flush = () => {
    if (!buf.size) return;
    const d = day(Date.now());
    // 저장 파일이 잠깐 잠겨 있어도(다른 프로그램이 쓰는 중) 열어 둔 묶음을 반드시 닫는다. 닫지 않으면 그 뒤의 모든 저장이 실패한다. 못 쓴 것은 다음에 다시 쓴다.
    try {
      db.exec('BEGIN');
      for (const [k, u] of buf) { const [kind, name] = k.split('\u0000'); up.run(d, kind, name, u.bytes, u.msgs); }
      db.exec('COMMIT');
      buf.clear();
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { }
      if (buf.size > 5000) buf.clear();
    }
  };
  setInterval(flush, 30000).unref();
  setInterval(() => {
    db.prepare('DELETE FROM audit WHERE t < ?').run(Date.now() - KEEP_MS);
    db.prepare('DELETE FROM usage WHERE day < ?').run(day(Date.now() - 400 * 24 * 3600 * 1000));
  }, 3600000).unref();

  const PRICE_DEF = { server: 0, net: 0, app: 0, db: 0, mw: 0, web: 0, game: 0, gb: 0 };
  let price = { ...PRICE_DEF, ...(storage.getSetting('billing') || {}) };
  return {
    request, auth, usage, viewed, verify,
    audit(p) {
      const where = [], args = [];
      if (p.user) { where.push('usr = ?'); args.push(String(p.user)); }
      if (p.q) { where.push("(action LIKE ? OR detail LIKE ?)"); args.push(`%${p.q}%`, `%${p.q}%`); }
      const rows = db.prepare(`SELECT id, t, usr AS user, role, action, detail, ip, ok FROM audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 300`).all(...args);
      return { rows, users: db.prepare('SELECT DISTINCT usr AS user FROM audit ORDER BY 1').all().map((r) => r.user) };
    },
    // 엑셀에서 바로 열리는 CSV (한글이 깨지지 않게 BOM 포함). 조건은 화면과 같고 최대 2만 줄.
    auditCsv(p) {
      const where = [], args = [];
      if (p.user) { where.push('usr = ?'); args.push(String(p.user)); }
      if (p.q) { where.push('(action LIKE ? OR detail LIKE ?)'); args.push(`%${p.q}%`, `%${p.q}%`); }
      const rows = db.prepare(`SELECT t, usr, role, action, detail, ip, ok FROM audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 20000`).all(...args);
      // 값이 = + - @ 로 시작하면 엑셀이 수식으로 실행하지 않게 앞에 ' 를 붙인다
      const cell = (v) => { let s = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
      const two = (n) => String(n).padStart(2, '0');
      const when = (t) => { const d = new Date(t); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; };
      return '\ufeff' + ['언제,누가,권한,무엇을,내용,어디서,결과', ...rows.map((r) => [when(r.t), r.usr, r.role === 'admin' ? '관리자' : r.role === 'viewer' ? '보기 전용' : r.role || '', r.action, r.detail, r.ip, r.ok ? '성공' : '실패'].map(cell).join(','))].join('\r\n') + '\r\n';
    },
    usageView(days) {
      flush();
      const n = Math.min(365, Math.max(1, Number(days) || 30));
      const from = day(Date.now() - (n - 1) * 24 * 3600 * 1000);
      const targets = db.prepare('SELECT kind, name, SUM(bytes) AS bytes, SUM(msgs) AS msgs, COUNT(*) AS days, MAX(day) AS last FROM usage WHERE day >= ? GROUP BY kind, name ORDER BY bytes DESC').all(from);
      const daily = db.prepare('SELECT day, SUM(bytes) AS bytes FROM usage WHERE day >= ? GROUP BY day ORDER BY day').all(from);
      return { days: n, from, targets, daily, price };
    },
    setPrice(p) {
      const next = {};
      for (const k of Object.keys(PRICE_DEF)) next[k] = Math.max(0, Math.min(1e9, Number(p && p[k]) || 0));
      price = next;
      storage.setSetting('billing', price);
      return price;
    },
  };
};
