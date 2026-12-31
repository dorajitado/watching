// 대시보드 로그인: 계정, 세션, 권한.
//   - 비밀번호는 scrypt 로 해시해서 저장한다 (원문은 어디에도 남기지 않는다).
//   - 세션은 무작위 토큰을 쿠키로 주고, 서버에는 토큰의 해시만 둔다. 7일 뒤 만료.
//   - 권한: admin = 설정 변경과 사용자 관리 가능, viewer = 보기 전용.
//   - 계정이 하나도 없을 때만 "처음 설정"으로 관리자 계정을 만들 수 있다. 다른 컴퓨터에서는 수집 서버가 켜질 때 적어 준 설정 코드를 넣어야 한다.
//   - 비밀번호를 잊으면: 다른 관리자가 임시 비밀번호를 만들어 주거나, 수집 서버에서 node collector/reset-password.js 를 실행한다.
//   - 2단계 인증: 계정마다 켠다. 켜면 비밀번호 다음에 인증 앱의 번호(또는 한 번 쓰는 복구 코드)를 묻는다.
const crypto = require('node:crypto');
const fs = require('node:fs');
const totp = require('./totp');
const { qr } = require('./qr');

const TTL = 7 * 86400000;
// 로그인 실패는 "주소 + 계정" 으로 센다. 주소로만 세면 같은 회사 · 같은 프록시의 다른 사람까지 막힌다.
const MAX_FAILS = 5; // 이만큼 틀리면 1분, 그 뒤로 틀릴 때마다 2 · 4 · 8 · 15분 막는다
const LOCK_MS = 60000, LOCK_MAX = 15 * 60000, FORGET_MS = 30 * 60000;
// 한 주소가 계정을 바꿔 가며 찔러 보는 것은 넉넉한 한도로 따로 막는다
const IP_FAILS = 50, IP_MS = 5 * 60000;
const TEMP_MS = 24 * 3600000; // 임시 비밀번호를 쓸 수 있는 시간

const dec = (s) => { try { return decodeURIComponent(s); } catch { return ''; } }; // 잘못된 % 표기가 와도 예외를 내지 않는다
module.exports = function createAuth(storage, opt = {}) {
  // 쿠키는 포트를 구분하지 않으므로, 한 PC에 수집 서버가 둘 떠도 서로 덮어쓰지 않게 이름에 포트를 넣는다
  const COOKIE = `watching_sid_${opt.port || 0}`;
  let users = storage.getSetting('users') || [];
  const sessions = new Map(Object.entries(storage.getSetting('sessions') || {}));
  const seenAt = new Map(); // 계정 -> 마지막으로 화면을 쓴 때 (저장은 10분에 한 번만)
  const fails = new Map(); // 주소|계정 -> {n, at, until}
  const ipFails = new Map(); // 주소 -> {n, from}
  const pending = new Map(); // 계정 -> 아직 켜지 않은 2단계 인증의 열쇠 {secret, t}
  const ipOf = opt.ipOf || ((req) => req.socket.remoteAddress || '');

  const saveUsers = () => storage.setSetting('users', users);
  const saveSessions = () => storage.setSetting('sessions', Object.fromEntries(sessions));
  const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
  const hash = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
  const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const find = (name) => users.find((u) => u.name.toLowerCase() === String(name || '').toLowerCase());
  // 볼 수 있는 대상(scope): ['app:shop-api', 'server:*'] 처럼 적는다. 비어 있으면 전체. 관리자는 항상 전체.
  const cleanScope = (v) => [...new Set((Array.isArray(v) ? v : []).map((x) => String(x)).filter((x) => /^(server|net|app|db|web|url|mw|job|game|project):.{1,120}$/.test(x)))].slice(0, 200);
  const scopeOf = (u) => (u.role === 'admin' ? [] : cleanScope(u.scope));
  const pub = (u) => ({ name: u.name, role: u.role, created: u.created, scope: scopeOf(u), twofa: !!u.totp, temp: !!u.temp, seen: Math.max(u.seen || 0, seenAt.get(u.name) || 0), online: Date.now() - (seenAt.get(u.name) || 0) < 90000 });
  const admins = () => users.filter((u) => u.role === 'admin').length;

  // ---------- 틀린 횟수 ----------
  const keyOf = (ip, name) => `${ip}|${String(name || '').toLowerCase().slice(0, 40)}`;
  function blocked(ip, name) {
    const now = Date.now(), f = fails.get(keyOf(ip, name)), g = ipFails.get(ip);
    const until = Math.max((f && f.until) || 0, g && g.n >= IP_FAILS ? g.from + IP_MS : 0);
    return until > now ? [429, { error: `여러 번 틀려 잠시 막았습니다. ${Math.ceil((until - now) / 60000)}분 뒤에 다시 시도하세요` }] : null;
  }
  function failed(ip, name) {
    const now = Date.now(), k = keyOf(ip, name), old = fails.get(k), g = ipFails.get(ip);
    const n = (old && now - old.at < FORGET_MS ? old.n : 0) + 1;
    fails.set(k, { n, at: now, until: n >= MAX_FAILS ? now + Math.min(LOCK_MAX, LOCK_MS * 2 ** (n - MAX_FAILS)) : 0 });
    if (g && now - g.from < IP_MS) g.n++; else ipFails.set(ip, { n: 1, from: now });
  }
  const unlock = (name) => { for (const k of fails.keys()) if (k.endsWith('|' + name.toLowerCase())) fails.delete(k); };
  const forgive = (ip, name) => fails.delete(keyOf(ip, name));
  setInterval(() => {
    const now = Date.now();
    for (const [k, f] of fails) if (now - f.at > FORGET_MS) fails.delete(k);
    for (const [k, g] of ipFails) if (now - g.from > IP_MS) ipFails.delete(k);
    for (const [k, p] of pending) if (now - p.t > 15 * 60000) pending.delete(k);
  }, 60000).unref();

  // 설정 코드: 계정이 생길 때까지 같은 것을 쓴다 (수집 서버를 다시 켜도 바뀌지 않는다)
  let code = '';
  function setupCode() {
    if (code) return code;
    try { code = JSON.parse(fs.readFileSync(opt.setupFile, 'utf8')).code || ''; } catch { /* 처음이다 */ }
    if (!code) { code = totp.newCodes()[0]; fs.writeFileSync(opt.setupFile, JSON.stringify({ code }), { mode: 0o600 }); }
    return code;
  }

  // ---------- 비밀번호 바꾸기 ----------
  function setPassword(u, pw, temp) {
    u.salt = crypto.randomBytes(16).toString('hex');
    u.hash = hash(pw, u.salt);
    if (temp) u.temp = Date.now() + TEMP_MS; else delete u.temp;
  }
  // 수집 서버에서 실행한 reset-password.js 가 남긴 것을 적용한다. 그 폴더에 쓸 수 있는 사람은 저장 파일도 고칠 수 있으므로 따로 확인하지 않는다.
  function takeReset() {
    if (!opt.resetFile || !fs.existsSync(opt.resetFile)) return;
    let r = null;
    try { r = JSON.parse(fs.readFileSync(opt.resetFile, 'utf8')); } catch (e) { return console.error(`비밀번호 재설정 파일을 읽지 못했습니다: ${e.message}`); }
    try { fs.rmSync(opt.resetFile); } catch (e) { return console.error(`비밀번호 재설정 파일을 지우지 못해 적용하지 않았습니다: ${e.message}`); } // 남아 있으면 같은 일을 되풀이한다
    const u = r && find(r.name);
    if (!u || !(r.until > Date.now()) || !/^[0-9a-f]{64}$/.test(r.hash) || !/^[0-9a-f]{32}$/.test(r.salt)) return console.error('비밀번호 재설정: 없는 계정이거나 시간이 지나 적용하지 않았습니다');
    Object.assign(u, { salt: r.salt, hash: r.hash, temp: r.until });
    delete u.totp;
    saveUsers();
    dropSessions(u.name);
    unlock(u.name);
    if (opt.onReset) opt.onReset(u.name);
  }
  setInterval(takeReset, 2000).unref();

  // 인증 앱의 번호나 복구 코드가 맞는지 본다. 맞으면 "쓴 것으로 적는 함수"를, 틀리면 null 을 돌려준다.
  function checkCode(u, code) {
    const step = totp.verify(u.totp.secret, code, u.totp.last);
    if (step) return () => { u.totp.last = step; };
    const h = sha(totp.plainCode(code)), i = u.totp.codes.indexOf(h);
    return i < 0 ? null : () => { u.totp.codes.splice(i, 1); };
  }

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
  const cookie = (req, value, age) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${opt.secureOf && opt.secureOf(req) ? '; Secure' : ''}`;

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
    return u ? { name: u.name, role: u.role, scope: scopeOf(u), twofa: !!u.totp } : null;
  }
  function open(req, res, u) {
    const t = crypto.randomBytes(32).toString('hex');
    sessions.set(sha(t), { user: u.name, exp: Date.now() + TTL });
    saveSessions();
    res.setHeader('set-cookie', cookie(req, t, TTL / 1000));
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
    const ip = ipOf(req);
    if (pathname === '/api/auth/setup') {
      if (users.length) return [400, { error: '이미 계정이 있습니다. 로그인하세요' }];
      if (!local) {
        const stop = blocked(ip, '(처음 설정)');
        if (stop) return stop;
        if (!opt.setupFile || !same(sha(totp.plainCode(body.setup)), sha(totp.plainCode(setupCode())))) { failed(ip, '(처음 설정)'); return [403, { error: '설정 코드가 맞지 않습니다. 수집 서버의 로그에 적힌 코드를 넣으세요' }]; }
      }
      const r = addUser(body.name, body.password, 'admin');
      if (r.error) return [400, r];
      if (opt.setupFile) fs.rmSync(opt.setupFile, { force: true });
      open(req, res, r.user);
      return [200, r];
    }
    if (pathname === '/api/auth/login') {
      takeReset();
      const stop = blocked(ip, body.name);
      if (stop) return stop;
      const u = find(body.name);
      // 없는 계정이어도 같은 시간이 걸리게 해시를 한 번 계산한다
      const ok = u ? same(hash(body.password || '', u.salt), u.hash) : (hash(body.password || '', 'x'), false);
      if (!ok) { failed(ip, body.name); return [401, { error: '이름 또는 비밀번호가 맞지 않습니다' }]; }
      if (u.temp && u.temp < Date.now()) return [401, { error: '임시 비밀번호의 기간(24시간)이 지났습니다. 관리자에게 다시 받으세요' }];
      // 비밀번호가 맞은 다음에만 더 필요한 것(새 비밀번호 · 인증 번호)을 알려 준다. 로그인은 모두 갖춰 다시 보내야 열린다.
      const need = [...(u.temp ? ['next'] : []), ...(u.totp ? ['code'] : [])];
      if (need.some((k) => !body[k])) return [401, { need, error: '' }, false];
      const used = u.totp ? checkCode(u, body.code) : null;
      if (u.totp && !used) { failed(ip, body.name); return [401, { need, error: '인증 번호가 맞지 않습니다. 앱에 지금 보이는 번호를 넣으세요' }]; }
      if (u.temp) {
        const bad = check(u.name, body.next) || (body.next === body.password ? '임시 비밀번호와 다른 것으로 정해 주세요' : null);
        if (bad) return [400, { need, error: bad }, false];
        setPassword(u, body.next);
      }
      if (used) used();
      if (used || need.length) saveUsers();
      forgive(ip, u.name);
      open(req, res, u);
      return [200, { user: pub(u), codesLeft: u.totp ? u.totp.codes.length : undefined }];
    }
    if (pathname === '/api/auth/logout') {
      const t = tokenOf(req);
      if (t && sessions.delete(sha(t))) saveSessions();
      res.setHeader('set-cookie', cookie(req, '', 0));
      return [200, {}];
    }
    if (!me) return null;
    // 로그인한 채로 자기 비밀번호를 다시 확인하는 일. 자리를 비운 화면에서 비밀번호를 찔러 보지 못하게 로그인과 같이 센다.
    const mine = /^\/api\/auth\/(password|2fa\/(start|on|off|codes))$/.exec(pathname);
    if (mine) {
      const u = find(me.name), op = mine[2] || 'password';
      if (!u || me.api) return [403, { error: '계정으로 로그인해야 합니다' }];
      if (op === 'on') {
        const p = pending.get(u.name);
        if (!p) return [400, { error: '시간이 지났습니다. 처음부터 다시 해 주세요' }];
        const step = totp.verify(p.secret, body.code);
        if (!step) return [400, { error: '번호가 맞지 않습니다. 앱에 지금 보이는 번호를 넣으세요. 계속 틀리면 휴대폰과 수집 서버의 시각이 맞는지 보세요' }];
        pending.delete(u.name);
        const codes = totp.newCodes();
        u.totp = { secret: p.secret, last: step, codes: codes.map((c) => sha(totp.plainCode(c))) };
        saveUsers();
        dropSessions(u.name, tokenOf(req));
        return [200, { codes }];
      }
      const stop = blocked(ip, u.name);
      if (stop) return stop;
      if (!same(hash(body.current || '', u.salt), u.hash)) { failed(ip, u.name); return [400, { error: '지금 비밀번호가 맞지 않습니다' }]; }
      if (op === 'password') {
        const bad = check(u.name, body.next);
        if (bad) return [400, { error: bad }];
        setPassword(u, body.next);
        saveUsers();
        dropSessions(u.name, tokenOf(req)); // 다른 기기의 로그인은 끊는다
        return [200, {}];
      }
      if (op === 'start') {
        if (u.totp) return [400, { error: '이미 켜져 있습니다' }];
        const secret = totp.newSecret();
        pending.set(u.name, { secret, t: Date.now() });
        return [200, { secret, qr: qr(totp.uriOf(secret, u.name)) }, false];
      }
      // 끄기 · 복구 코드 새로 받기: 비밀번호를 아는 것만으로는 안 되고 인증 번호도 맞아야 한다
      if (!u.totp) return [400, { error: '2단계 인증이 꺼져 있습니다' }];
      const used = checkCode(u, body.code);
      if (!used) { failed(ip, u.name); return [400, { error: '인증 번호가 맞지 않습니다' }]; }
      used();
      forgive(ip, u.name);
      let codes;
      if (op === 'off') delete u.totp;
      else { codes = totp.newCodes(); u.totp.codes = codes.map((c) => sha(totp.plainCode(c))); }
      saveUsers();
      return [200, { codes }];
    }
    if (pathname === '/api/users' && req.method === 'POST') {
      if (me.role !== 'admin') return [403, { error: '관리자만 계정을 만들 수 있습니다' }];
      const r = addUser(body.name, body.password, body.role);
      return [r.error ? 400 : 200, r];
    }
    // 다른 사람의 비밀번호 재설정(임시 비밀번호를 한 번 보여 준다) · 2단계 인증 끄기(휴대폰을 잃은 사람)
    const help = /^\/api\/users\/([^/]+)\/(reset|2fa-off)$/.exec(pathname);
    if (help && req.method === 'POST') {
      if (me.role !== 'admin') return [403, { error: '관리자만 할 수 있습니다' }];
      const u = find(dec(help[1]));
      if (!u) return [404, { error: '없는 계정입니다' }];
      if (u.name === me.name) return [400, { error: '내 계정은 아래의 "내 비밀번호 바꾸기"와 "2단계 인증"에서 바꾸세요' }];
      let password;
      if (help[2] === 'reset') { password = totp.newCodes()[0]; setPassword(u, password, true); }
      else if (!u.totp) return [400, { error: '이 계정은 2단계 인증을 쓰지 않습니다' }];
      else delete u.totp;
      saveUsers();
      dropSessions(u.name);
      unlock(u.name);
      return [200, { password, user: pub(u) }];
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

  // 이름으로 지금의 권한을 본다 (요청이 끝난 뒤에도 이어지는 일에서 쓴다). 지워진 계정이면 null
  const who = (name) => { const u = find(name); return u ? { name: u.name, role: u.role, scope: scopeOf(u) } : null; };

  return { userOf, who, handle, takeReset, setupCode, empty: () => users.length === 0, list: () => users.map(pub) };
};
