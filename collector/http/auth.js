// 대시보드 로그인: 계정, 세션, 권한.
//   - 비밀번호는 scrypt 로 해시해서 저장한다 (원문은 어디에도 남기지 않는다).
//   - 세션은 무작위 토큰을 쿠키로 주고, 서버에는 토큰의 해시만 둔다. 7일 뒤 만료.
//   - 권한: admin = 설정 변경과 사용자 관리 가능, viewer = 보기 전용.
//   - 계정이 하나도 없을 때만 "처음 설정"으로 관리자 계정을 만들 수 있고, 그것도 수집 서버가 도는 PC에서만 된다.
const crypto = require('node:crypto');

const TTL = 7 * 86400000;
const MAX_FAILS = 5;
const LOCK_MS = 5 * 60000;

const dec = (s) => { try { return decodeURIComponent(s); } catch { return ''; } }; // 잘못된 % 표기가 와도 예외를 내지 않는다
module.exports = function createAuth(storage, opt = {}) {
  // 쿠키는 포트를 구분하지 않으므로, 한 PC에 수집 서버가 둘 떠도 서로 덮어쓰지 않게 이름에 포트를 넣는다
  const COOKIE = `watching_sid_${opt.port || 0}`;
  let users = storage.getSetting('users') || [];
  const sessions = new Map(Object.entries(storage.getSetting('sessions') || {}));
  const seenAt = new Map(); // 계정 -> 마지막으로 화면을 쓴 때 (저장은 10분에 한 번만)
  const fails = new Map(); // 주소 -> {n, until}

  const saveUsers = () => storage.setSetting('users', users);
  const saveSessions = () => storage.setSetting('sessions', Object.fromEntries(sessions));
  const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
  const hash = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
  const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const find = (name) => users.find((u) => u.name.toLowerCase() === String(name || '').toLowerCase());
  // 볼 수 있는 대상(scope): ['app:shop-api', 'server:*'] 처럼 적는다. 비어 있으면 전체. 관리자는 항상 전체.
  const cleanScope = (v) => [...new Set((Array.isArray(v) ? v : []).map((x) => String(x)).filter((x) => /^(server|net|app|db|web|url|mw|job|game|project):.{1,120}$/.test(x)))].slice(0, 200);
  const scopeOf = (u) => (u.role === 'admin' ? [] : cleanScope(u.scope));
  const pub = (u) => ({ name: u.name, role: u.role, created: u.created, scope: scopeOf(u), seen: Math.max(u.seen || 0, seenAt.get(u.name) || 0), online: Date.now() - (seenAt.get(u.name) || 0) < 90000 });
  const admins = () => users.filter((u) => u.role === 'admin').length;

  function check(name, pw) {
    if (!/^[A-Za-z0-9._@-]{2,40}$/.test(String(name || ''))) return '이름은 영문·숫자·. _ - @ 로 2~40자입니다';
    if (typeof pw !== 'string' || pw.length < 8) return '비밀번호는 8자 이상이어야 합니다';
    if (pw.length > 200) return '비밀번호가 너무 깁니다';
    return null;
  }
  function addUser(name, pw, role) {
    const bad = check(name, pw);
    if (bad) return { error: bad };
    if (find(name)) return { error: '같은 이름의 계정이 이미 있습니다' };
    if (users.length >= 100) return { error: '계정은 100개까지 만들 수 있습니다' };
    const salt = crypto.randomBytes(16).toString('hex');
    const u = { name: String(name), role: role === 'admin' ? 'admin' : 'viewer', salt, hash: hash(pw, salt), created: Date.now() };
    users.push(u);
    saveUsers();
    return { user: pub(u) };
  }

  const tokenOf = (req) => {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`).exec(String(req.headers.cookie || ''));
    return m ? m[1] : null;
  };
  const cookie = (value, age) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${opt.secure ? '; Secure' : ''}`;

  // 요청을 보낸 사람. 로그인하지 않았으면 null
  function userOf(req) {
    const t = tokenOf(req);
    if (!t) return null;
    const s = sessions.get(sha(t));
    if (!s) return null;
    if (s.exp < Date.now()) {
      sessions.delete(sha(t));
      saveSessions();
      return null;
    }
    const u = find(s.user);
    if (u) { const now = Date.now(); seenAt.set(u.name, now); if (now - (u.seen || 0) > 600000) { u.seen = now; saveUsers(); } }
    return u ? { name: u.name, role: u.role, scope: scopeOf(u) } : null;
  }
  function open(res, u) {
    const t = crypto.randomBytes(32).toString('hex');
    sessions.set(sha(t), { user: u.name, exp: Date.now() + TTL });
    saveSessions();
    res.setHeader('set-cookie', cookie(t, TTL / 1000));
  }
  function dropSessions(name, exceptToken) {
    const keep = exceptToken ? sha(exceptToken) : null;
    for (const [k, s] of sessions) if (s.user.toLowerCase() === name.toLowerCase() && k !== keep) sessions.delete(k);
    saveSessions();
  }
  // 만료된 세션 정리
  setInterval(() => {
    let n = 0;
    for (const [k, s] of sessions) if (s.exp < Date.now()) n += sessions.delete(k) ? 1 : 0;
    if (n) saveSessions();
  }, 3600000).unref();

  // 로그인·계정 관련 변경 요청을 처리한다. 처리했으면 [상태, 본문], 해당 없으면 null.
  function handle(req, res, pathname, body, me, local) {
    const ip = req.socket.remoteAddress || '';
    if (pathname === '/api/auth/setup') {
      if (users.length) return [400, { error: '이미 계정이 있습니다. 로그인하세요' }];
      if (!local) return [403, { error: '처음 설정은 수집 서버가 실행 중인 PC에서만 할 수 있습니다' }];
      const r = addUser(body.name, body.password, 'admin');
      if (r.error) return [400, r];
      open(res, r.user);
      return [200, r];
    }
    if (pathname === '/api/auth/login') {
      const f = fails.get(ip);
      if (f && f.until > Date.now()) return [429, { error: `로그인에 여러 번 실패했습니다. ${Math.ceil((f.until - Date.now()) / 60000)}분 뒤에 다시 시도하세요` }];
      const u = find(body.name);
      // 없는 계정이어도 같은 시간이 걸리게 해시를 한 번 계산한다
      const ok = u ? same(hash(body.password || '', u.salt), u.hash) : (hash(body.password || '', 'x'), false);
      if (!ok) {
        const n = ((f && f.n) || 0) + 1;
        fails.set(ip, { n, until: n >= MAX_FAILS ? Date.now() + LOCK_MS : 0 });
        if (n >= MAX_FAILS) fails.get(ip).n = 0;
        return [401, { error: '이름 또는 비밀번호가 맞지 않습니다' }];
      }
      fails.delete(ip);
      open(res, u);
      return [200, { user: pub(u) }];
    }
    if (pathname === '/api/auth/logout') {
      const t = tokenOf(req);
      if (t && sessions.delete(sha(t))) saveSessions();
      res.setHeader('set-cookie', cookie('', 0));
      return [200, {}];
    }
    if (!me) return null;
    if (pathname === '/api/auth/password') {
      const u = find(me.name);
      if (!same(hash(body.current || '', u.salt), u.hash)) return [400, { error: '지금 비밀번호가 맞지 않습니다' }];
      const bad = check(u.name, body.next);
      if (bad) return [400, { error: bad }];
      u.salt = crypto.randomBytes(16).toString('hex');
      u.hash = hash(body.next, u.salt);
      saveUsers();
      dropSessions(u.name, tokenOf(req)); // 다른 기기의 로그인은 끊는다
      return [200, {}];
    }
    if (pathname === '/api/users' && req.method === 'POST') {
      if (me.role !== 'admin') return [403, { error: '관리자만 계정을 만들 수 있습니다' }];
      const r = addUser(body.name, body.password, body.role);
      return [r.error ? 400 : 200, r];
    }
    if (/^\/api\/users\/[^/]+\/scope$/.test(pathname) && req.method === 'POST') {
      if (me.role !== 'admin') return [403, { error: '관리자만 바꿀 수 있습니다' }];
      const u = find(dec(pathname.slice(11, -6)));
      if (!u) return [404, { error: '없는 계정입니다' }];
      if (u.role === 'admin') return [400, { error: '관리자는 항상 모든 대상을 봅니다' }];
      if (!Array.isArray(body.scope)) return [400, { error: '볼 수 있는 대상(scope)은 목록으로 보내야 합니다. 모든 대상을 보게 하려면 빈 목록 [] 을 보내세요' }];
      const wrong = body.scope.filter((x) => !cleanScope([x]).length);
      if (wrong.length) return [400, { error: `알 수 없는 대상 표기입니다: ${wrong.slice(0, 3).map((x) => String(x).slice(0, 40)).join(', ')} — "server:이름", "app:이름", "project:이름" 처럼 적습니다 (종류: server · app · db · net · web · url · game · project)` }];
      if (body.scope.length > 200) return [400, { error: '대상은 200개까지 고를 수 있습니다' }];
      u.scope = cleanScope(body.scope);
      saveUsers();
      return [200, { user: pub(u) }];
    }
    if (/^\/api\/users\/[^/]+\/role$/.test(pathname) && req.method === 'POST') {
      if (me.role !== 'admin') return [403, { error: '관리자만 바꿀 수 있습니다' }];
      const u = find(dec(pathname.slice(11, -5)));
      if (!u) return [404, { error: '없는 계정입니다' }];
      if (!['admin', 'viewer'].includes(body.role)) return [400, { error: '권한은 관리자(admin) 또는 보기 전용(viewer)입니다' }];
      if (u.name === me.name) return [400, { error: '지금 로그인한 계정의 권한은 바꿀 수 없습니다' }];
      if (u.role === 'admin' && body.role !== 'admin' && admins() <= 1) return [400, { error: '마지막 관리자입니다' }];
      u.role = body.role;
      saveUsers();
      return [200, { user: pub(u) }];
    }
    if (pathname.startsWith('/api/users/') && req.method === 'DELETE') {
      if (me.role !== 'admin') return [403, { error: '관리자만 계정을 지울 수 있습니다' }];
      const u = find(dec(pathname.slice(11)));
      if (!u) return [404, { error: '없는 계정입니다' }];
      if (u.name === me.name) return [400, { error: '지금 로그인한 계정은 지울 수 없습니다' }];
      if (u.role === 'admin' && admins() <= 1) return [400, { error: '마지막 관리자 계정은 지울 수 없습니다' }];
      users = users.filter((x) => x !== u);
      saveUsers();
      dropSessions(u.name);
      return [200, {}];
    }
    return null;
  }

  return { userOf, handle, empty: () => users.length === 0, list: () => users.map(pub) };
};
