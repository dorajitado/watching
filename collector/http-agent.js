// 에이전트 · 브라우저 스크립트 · 설치 프로그램이 쓰는 주소 (프로젝트 키로 확인하고, 로그인은 필요 없다).
const fs = require('node:fs');
const path = require('node:path');
const { isLocal, trustedLocal } = require('./clean');

module.exports = function createAgentRoutes(S) {
  const { tlsFiles, SCHEME, projectOfKey, keyOk, auth, targets, otel, otelMore, ops, USAGE_KIND, logs, dbmon, sourcemaps, rum, takeDiag, ingest, sendJson, PASS } = S;

  // 처리했으면 그 결과를, 이 파일이 맡는 주소가 아니면 PASS 를 돌려준다
  function agentRoutes(req, res, url) {
    // 상태 확인: 로그인 없이 열린다 (바깥의 감시 도구 · 로드밸런서용). 살아 있는지만 알려 주고 다른 정보는 주지 않는다.
    if (url.pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) { const h = { ...S.health(), role: 'active' }; return sendJson(res, h.ok ? 200 : 503, h); }
    // 정기 작업(백업 · 배치)이 끝났다는 신호. 작업마다 다른 주소를 아는 것만 받는다.
    if (url.pathname.startsWith('/job/')) { if (S.ha.busy()) { req.resume(); return sendJson(res, 503, { error: 'moving' }); } S.jobmon.route(req, res, url); return; }
    // 예비 서버로 넘기는 몇 초 동안은 받지 않는다 (에이전트가 들고 있다가 넘어간 쪽에 보낸다)
    if (req.method === 'POST' && S.ha.busy()) { req.resume(); return sendJson(res, 503, { error: 'moving' }); }
    // OpenTelemetry 표준 형식(OTLP/HTTP JSON)의 추적 데이터
    const otlp = req.method === 'POST' && /^\/v1\/(traces|logs|metrics)$/.exec(url.pathname);
    if (otlp) {
      const what = otlp[1];
      if (!trustedLocal(req) && !keyOk(req)) return sendJson(res, 401, { error: 'invalid project key (x-watching-key 헤더가 필요합니다)' });
      // 추적 · 로그 · 지표를 같은 방식으로 받는다. JSON(http/json) 과 protobuf(http/protobuf — 대부분 OTel 에이전트의 기본값) 를 모두 받는다. gzip 으로 압축해 보내도 된다.
      const ctype = String(req.headers['content-type'] || '');
      const proto = ctype.includes('protobuf');
      if (!proto && !ctype.includes('json')) return sendJson(res, 415, { error: 'OTLP/HTTP 의 JSON 또는 protobuf 형식만 받습니다 (gRPC 는 받지 않습니다). OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf 로 설정하세요.' });
      const chunks = [];
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size > 5e6) req.destroy(); else chunks.push(c); });
      req.on('end', () => {
        try {
          let raw = Buffer.concat(chunks);
          if (String(req.headers['content-encoding'] || '').includes('gzip')) raw = require('node:zlib').gunzipSync(raw, { maxOutputLength: 3e7 });
          const pb = require('./otlp-proto');
          const body = proto ? (what === 'traces' ? pb(raw) : pb[what](raw)) : JSON.parse(raw.toString());
          S.ingestProject = projectOfKey(req.headers['x-watching-key']) || 'default';
          S.ingestKeyed = !!req.headers['x-watching-key'];
          let r;
          try { r = what === 'traces' ? otel.traces(body) : otelMore[what](body); } finally { S.ingestProject = null; S.ingestKeyed = false; }
          for (const s of r.services) ops.usage('app', s, Math.round(size / r.services.length));
          if (proto) { res.writeHead(200, { 'content-type': 'application/x-protobuf' }); res.end(); } // 빈 응답 = 모두 받음
          else sendJson(res, 200, { partialSuccess: {} });
        } catch (e) {
          sendJson(res, 400, { error: 'bad payload: ' + e.message });
        }
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/ingest') {
      // 같은 PC 의 에이전트는 키 없이 받는다. 다만 웹페이지가 브라우저를 시켜 보낸 것은 같은 PC 에서 와도 키가 있어야 한다.
      if (!trustedLocal(req) && !keyOk(req)) {
        S.rejected = { t: Date.now(), from: String(req.socket.remoteAddress || '').replace(/^::ffff:/, ''), key: !!req.headers['x-watching-key'] }; // "대상 추가" 화면에서 왜 안 나타나는지 알려 준다
        return sendJson(res, 401, { error: 'invalid project key' });
      }
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 50e6) req.destroy(); // 끝없이 보내는 것은 끊는다
        else if (size > 5e6) chunks.length = 0; // 받지 않되, 끝까지 읽고 이유를 돌려준다
        else chunks.push(c);
      });
      req.on('end', () => {
        if (size > 5e6) {
          S.tooBig = { t: Date.now(), n: ((S.tooBig && S.tooBig.n) || 0) + 1, size, from: req.socket.remoteAddress };
          if (S.tooBig.n === 1 || S.tooBig.n % 100 === 0) console.error(`너무 큰 전송을 받지 않았습니다 (${(size / 1e6).toFixed(1)}MB, ${req.socket.remoteAddress}). 한 번에 5MB 까지 받습니다. 에이전트를 최신으로 올리면 나눠서 보냅니다. (지금까지 ${S.tooBig.n}번)`);
          return sendJson(res, 413, { error: '한 번에 5MB 까지 받습니다. 나눠서 보내세요.' });
        }
        try {
          const msg = JSON.parse(Buffer.concat(chunks).toString());
          // 다른 프로젝트가 이미 쓰는 이름으로는 받지 않는다 (서로의 데이터가 섞이지 않게)
          const proj = projectOfKey(req.headers['x-watching-key']) || 'default';
          const tk = msg && USAGE_KIND[msg.type] && targets.get(`${USAGE_KIND[msg.type]}:${String(msg.agent || '').slice(0, 80)}`);
          if (tk && (tk.project || 'default') !== proj && (tk.project || proj !== 'default') && req.headers['x-watching-key']) return sendJson(res, 409, { error: '다른 프로젝트가 이미 쓰고 있는 이름입니다. 대상 이름을 바꿔 주세요.' });
          S.ingestProject = proj;
          try { ingest(msg); } finally { S.ingestProject = null; }
          if (msg && USAGE_KIND[msg.type] && msg.agent) ops.usage(USAGE_KIND[msg.type], String(msg.agent), size);
          let back = msg && msg.type === 'app' ? takeDiag(String(msg.agent || '').slice(0, 80), msg) : msg && msg.type === 'db' ? dbmon.take(String(msg.agent || '').slice(0, 80)) : null;
          if (msg && msg.type === 'app' && typeof msg.agent === 'string' && targets.has('app:' + msg.agent.slice(0, 80))) { const ctl = S.control.exchange({ ...msg, agent: msg.agent.slice(0, 80) }); if (ctl) back = { ...back, ctl }; } // 몰림 막기 설정이 바뀌었으면 실어 보낸다
          S.ha.heard(req);
          const peers = S.ha.peers(req);
          if (peers.length) back = { ...back, peers }; // 예비 서버의 주소. 이 서버가 답하지 않으면 에이전트가 그쪽으로 보낸다
          if (back) sendJson(res, 200, back);
          else res.writeHead(204).end();
        } catch {
          sendJson(res, 400, { error: 'bad payload' });
        }
      });
      return;
    }

    // 브라우저 모니터링: 웹페이지가 받아 가는 스크립트와, 그 스크립트가 보내는 데이터 (로그인 없이 열려 있다)
    if (url.pathname === '/browser.js') {
      return fs.readFile(path.join(__dirname, '..', 'agent', 'browser.js'), (err, data) => {
        if (err) return res.writeHead(404).end();
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=300', 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' });
        res.end(data);
      });
    }
    if (url.pathname === '/replay.js') {
      return fs.readFile(path.join(__dirname, '..', 'agent', 'replay.js'), (err, data) => {
        if (err) return res.writeHead(404).end();
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=300', 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' });
        res.end(data);
      });
    }
    if (rum.accept(req, res, url)) return;

    // 소스맵 올리기: 배포 스크립트는 프로젝트 키로, 대시보드에서는 관리자 계정으로.
    //   POST /sourcemap?app=<사이트 이름>&file=<압축된 스크립트의 주소>&release=<배포 버전>   본문 = .map 파일
    if (url.pathname === '/sourcemap' && req.method === 'POST') {
      const byAdmin = () => {
        const u = auth.userOf(req), o = req.headers.origin;
        return !!u && u.role === 'admin' && (isLocal(req) || !!tlsFiles) && String(req.headers['content-type'] || '').startsWith('application/json') && (!o || o === `${SCHEME}://${req.headers.host}`);
      };
      const proj = projectOfKey(req.headers['x-watching-key']);
      if (!proj && !byAdmin()) return sendJson(res, auth.userOf(req) ? 403 : 401, { error: auth.userOf(req) ? '소스맵은 관리자만 올릴 수 있습니다' : '프로젝트 키(x-watching-key)나 관리자 로그인이 필요합니다' });
      const owner = targets.get(`web:${String(url.searchParams.get('app') || '').trim()}`);
      if (proj && owner && (owner.project || 'default') !== proj) return sendJson(res, 403, { error: '다른 프로젝트의 사이트입니다. 그 프로젝트의 키를 쓰세요' });
      const chunks = [];
      let size = 0, over = false;
      req.on('data', (c) => { size += c.length; if (size > sourcemaps.MAX_SIZE) over = true; else chunks.push(c); });
      req.on('end', () => {
        if (over) return sendJson(res, 413, { error: '파일이 너무 큽니다 (30MB까지)' });
        const r = sourcemaps.put(url.searchParams.get('app'), url.searchParams.get('release'), url.searchParams.get('file'), Buffer.concat(chunks).toString());
        sendJson(res, r.ok ? 200 : 400, r);
      });
      return;
    }

    // 설치 파일: 에이전트를 설치할 서버가 받아 간다. 다른 서버에서는 프로젝트 키가 있어야 한다.
    // 수집 서버의 인증서 (공개해도 되는 정보). 에이전트가 자체 서명 인증서를 믿게 할 때 쓴다.
    if (url.pathname === '/install/ca.crt') {
      if (!tlsFiles) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'application/x-pem-file', 'cache-control': 'no-store' });
      return res.end(S.caPem);
    }
    if (['/install.sh', '/install.ps1', '/attach.sh', '/attach.ps1'].includes(url.pathname) || url.pathname.startsWith('/install/')) {
      if (!isLocal(req) && !keyOk(req)) return sendJson(res, 401, { error: 'invalid project key' });
      const name = url.pathname.replace(/^\/(install\/)?/, '');
      if (name === 'watching-agent.jar') {
        // JVM 에이전트 (바이너리)
        return fs.readFile(path.join(__dirname, '..', 'agent', 'java', name), (err, data) => {
          if (err) return res.writeHead(404).end();
          res.writeHead(200, { 'content-type': 'application/java-archive', 'cache-control': 'no-store' });
          res.end(data);
        });
      }
      // Python 에이전트: 파일 세 개 (sitecustomize.py 는 받는 쪽에서 auto/ 폴더에 둔다)
      const PY = { 'python/watching_agent.py': 'python/watching_agent.py', 'python/watching_run.py': 'python/watching_run.py', 'python/sitecustomize.py': 'python/auto/sitecustomize.py' };
      if (!PY[name] && !['install.sh', 'install.ps1', 'attach.sh', 'attach.ps1', 'server-agent.js', 'tracer.js', 'auto.js', 'methods.js', 'reqinfo.js', 'mq.js', 'vendor/acorn.js', 'db-agent.js', 'snmp-agent.js'].includes(name)) return res.writeHead(404).end();
      fs.readFile(path.join(__dirname, '..', 'agent', PY[name] || name), 'utf8', (err, text) => {
        if (err) return res.writeHead(404).end();
        // 설치 스크립트에는 "이 파일을 받은 주소"를 수집 서버 주소로 채워 준다
        const body = text.replace(/\r\n/g, '\n').replace('__URL__', () => `${SCHEME}://${req.headers.host}`).replace('__PEERS__', () => S.ha.peers().join(','))
          .replace('__KEY__', (m) => (keyOk(req) ? String(req.headers['x-watching-key']) : m)); // 맞는 키로 받아 간 경우에만 그 키를 채워 준다
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end(body);
      });
      return;
    }
    return PASS;
  }

  Object.assign(S, { agentRoutes });
};
