// 누가 들어올 수 있는지 한 곳에서 정한다: 로그인 · API 키 · 일부 대상만 보는 계정의 검사.
const { isLocal, dec } = require('./clean');

module.exports = function createAccess(S) {
  const { tlsFiles, sha256, storage, auth, clients, scoped, can } = S;

  function sendJson(res, code, body) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  // ---------- 외부 연동 API 키 (읽기 전용) ----------
  S.apiKeys = storage.getSetting('apiKeys') || [];
  let apiKeySave = 0;
  function apiUser(req) {
    const h = String(req.headers.authorization || '');
    const key = h.startsWith('Bearer ') ? h.slice(7).trim() : String(req.headers['x-api-key'] || '');
    if (!/^wk_[0-9a-f]{48}$/.test(key)) return null;
    const hash = sha256(key);
    const k = S.apiKeys.find((x) => x.hash === hash);
    if (!k) return null;
    k.last = Date.now();
    if (k.last - apiKeySave > 60000) { apiKeySave = k.last; storage.setSetting('apiKeys', S.apiKeys); } // 마지막 사용 시각은 1분에 한 번만 저장
    return { name: 'API 키 · ' + k.name, role: 'viewer', api: true };
  }

  // 대시보드와 조회 API 로 들어오는 요청을 검사한다. 통과하면 { ok, me, local } 을 돌려주고, 막았으면 여기서 응답을 끝낸다.
  function enter(req, res, url) {
    // 대시보드와 조회 API: 로그인해야 열린다.
    // 다른 PC에서는 HTTPS 가 켜져 있을 때만 연다 (암호화 없이 비밀번호가 오가지 않게).
    const local = isLocal(req);
    if (!local && !tlsFiles) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('다른 PC에서 대시보드를 열려면 수집 서버의 HTTPS 를 켜야 합니다.');
    }
    const me = auth.userOf(req) || apiUser(req);
    if (me && me.api && (req.method !== 'GET' || !url.pathname.startsWith('/api/') || url.pathname.startsWith('/api/auth/') || url.pathname.startsWith('/api/api-keys'))) return sendJson(res, 403, { error: 'API 키로는 조회(GET)만 할 수 있습니다' });
    if (url.pathname === '/api/auth/state') return sendJson(res, 200, { setup: auth.empty(), canSetup: local, user: me, tls: !!tlsFiles });
    if (!me && !url.pathname.startsWith('/api/auth/')) {
      if (url.pathname.startsWith('/api/') || url.pathname === '/stream') return sendJson(res, 401, { error: '로그인이 필요합니다' });
      if (!['/login.html', '/login.js', '/look.js', '/manifest.webmanifest', '/icon.svg'].includes(url.pathname)) {
        res.writeHead(302, { location: '/login.html', 'cache-control': 'no-store' });
        return res.end();
      }
    }
    // 일부 대상만 보는 계정: 주소에서 대상을 알아내 허용된 것만 통과시킨다. 전체를 합쳐 보여 주는 화면(보고서 · 사용량 · 이상 탐지)은 막는다.
    if (scoped(me)) {
      const q = url.searchParams, p = url.pathname;
      // 이름에 / 가 든 대상이 있다. 조회 쪽이 이름으로 읽는 것과 똑같이 읽어야 다른 대상의 권한으로 통과하지 않는다
      const pm = /^\/api\/(app|web|server)\/([^/]+)/.exec(p) || /^\/api\/(db)\/([^/]+)\/snap$/.exec(p) || /^\/api\/(db|net|mw|job)\/(.+)$/.exec(p);
      let tg = null;
      if (pm) tg = { kind: pm[1], name: dec(pm[2]) };
      else if (p === '/api/history') tg = { kind: ['server', 'url', 'web'].includes(q.get('kind')) ? q.get('kind') : 'app', name: q.get('name') || '' }; // 아래 처리와 같은 방식으로 종류를 정한다
      else if (p === '/api/logs' && q.get('tx')) tg = null; // 요청 하나의 로그: 여러 대상에 걸칠 수 있어 조회한 뒤 줄마다 거른다
      else if (p === '/api/logs' || p === '/api/anomaly') tg = { kind: q.get('kind') || '', name: q.get('name') || '' };
      else if (['/api/report', '/api/usage', '/api/storage', '/api/custom-rules', '/api/log-rules'].includes(p) || p.startsWith('/api/rum/trace/') || p.startsWith('/api/trace/')) return sendJson(res, 403, { error: '일부 대상만 볼 수 있는 계정에서는 열 수 없는 화면입니다' });
      if (tg && !can(me, tg.kind, tg.name)) return sendJson(res, 403, { error: '이 대상을 볼 권한이 없습니다' });
    }
    return { ok: true, me, local };
  }

  // 열어 둔 화면(실시간 연결)도 5초마다 다시 확인한다: 계정이 지워졌거나 로그아웃됐으면 끊고, 권한이 바뀌었으면 새 권한을 따른다.
  setInterval(() => {
    for (const res of clients) {
      if (!res.req) continue;
      const now = auth.empty() ? null : auth.userOf(res.req) || apiUser(res.req);
      if (now) res.me = now;
      else if (res.me) { clients.delete(res); try { res.end(); } catch { } }
    }
  }, 5000).unref();

  Object.assign(S, { sendJson, apiUser, enter });
};
