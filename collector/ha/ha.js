// 이중화 — 주 서버 쪽: 예비 서버를 초대하고, 기록을 넘겨주고, 예비 서버의 상태를 지켜본다. 예비 서버 쪽은 standby.js.
//
// 방식: 한 번에 한 대(주 서버)만 데이터를 받는다. 예비 서버는 주 서버의 저장 파일을 1초 간격으로 따라 적기만 한다.
//   - 에이전트는 두 주소를 모두 알고 있어서, 주 서버가 답하지 않으면 예비 서버로 보낸다.
//   - 예비 서버는 "주 서버가 10초 넘게 답이 없고" "에이전트가 자기에게 찾아왔을 때"만 주 서버가 된다.
//     두 서버 사이의 선만 끊긴 것이면 에이전트가 찾아오지 않으므로 넘겨받지 않는다.
//   - 넘겨받을 때마다 차례(epoch)가 1씩 오른다. 예전 주 서버가 돌아오면 차례가 낮으므로 스스로 예비 서버가 된다.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const net = require('./ha-net');

const INVITE_MS = 30 * 60000;
const AGAIN = 87; // "나를 다시 띄워 달라"는 종료 코드
const LATE_MS = Number(process.env.WATCHING_HA_LATE_MS) || 60000; // 예비 서버가 이만큼 소식이 없으면 알린다

// 자체 서명 인증서로 HTTPS 를 쓰고 있으면, 예비 서버의 인증서를 이 서버의 인증서로 발급해 준다.
// 에이전트는 이 서버의 인증서를 믿도록 설치돼 있으므로, 따로 바꾸지 않아도 예비 서버에 접속할 수 있다.
function issue(S, id, names) {
  issue.why = '';
  if (!S.tlsFiles || !S.tlsInfo.selfSigned || !new crypto.X509Certificate(S.tlsFiles.cert).ca) return null;
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'watching-tls-')), f = (n) => path.join(dir, n);
  const clean = [...new Set(names)].filter((n) => typeof n === 'string' && /^[A-Za-z0-9.:_-]{1,100}$/.test(n)).slice(0, 40);
  try {
    fs.writeFileSync(f('ca.key'), S.tlsFiles.key, { mode: 0o600 }); fs.writeFileSync(f('ca.crt'), S.tlsFiles.cert);
    fs.writeFileSync(f('ext'), `basicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\nsubjectAltName=${clean.map((n) => (require('node:net').isIP(n) ? 'IP:' : 'DNS:') + n).join(',')}\n`);
    const run = (args) => { let err; for (const bin of ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe', '/usr/bin/openssl']) { try { return execFileSync(bin, args, { stdio: 'pipe' }); } catch (e) { err = e; } } throw err; };
    run(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', f('key'), '-out', f('csr'), '-subj', `/CN=Watching Standby ${id}`]);
    run(['x509', '-req', '-in', f('csr'), '-CA', f('ca.crt'), '-CAkey', f('ca.key'), '-set_serial', '0x' + crypto.randomBytes(8).toString('hex').replace(/^./, '1'), '-days', '825', '-sha256', '-extfile', f('ext'), '-out', f('crt')]);
    return { cert: fs.readFileSync(f('crt'), 'utf8'), key: fs.readFileSync(f('key'), 'utf8'), ca: String(S.caPem) };
  } catch (e) { issue.why = e.code === 'ENOENT' ? 'openssl' : 'error'; console.error('[이중화] 예비 서버의 인증서를 만들지 못했습니다: ' + (e.code === 'ENOENT' ? '이 컴퓨터에 openssl 이 없습니다' : e.message.split('\n')[0])); return null; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

module.exports = function createHa(S) {
  const { storage, setAlert, pushEvent, project, sendJson, DATA_DIR, SCHEME, PORT, DASH_URL } = S;
  const log = storage.db.ha;
  let conf = net.load();
  let invite = null; // { code, until }
  let seen = null; // 예비 서버가 마지막으로 가져간 때 { t, seq, phase, code, pct }
  let moving = false; // 예비 서버로 넘기는 중이면 새 데이터를 받지 않는다 (에이전트가 들고 있다가 넘어간 쪽에 보낸다)
  const started = Date.now();
  const save = () => { if (conf && conf.role === 'active') conf.run = net.bootId(); net.save(conf); };
  if (conf) save();
  process.on('exit', () => { if (conf && conf.run && !moving) { delete conf.run; try { net.save(conf); } catch { /* 폴더가 없어졌다 */ } } }); // 스스로 끝냈으면 빠진 기록이 없다

  // 넘겨받아서 켜진 것이면 알린다
  if (conf && conf.took) {
    const { why, url, behind } = conf.took, old = behind > 600000 ? ` 이 서버의 기록은 ${behind > 7200000 ? Math.round(behind / 3600000) + '시간' : Math.round(behind / 60000) + '분'} 전까지의 것입니다.` : '';
    delete conf.took; save();
    setTimeout(() => pushEvent(why === 'switch' ? 'warning' : 'critical', why === 'switch' ? '주 서버를 바꿨습니다' : '예비 서버가 넘겨받았습니다',
      why === 'switch' ? `${url} 에서 이 서버로 넘어왔습니다` : `주 서버(${url})가 ${why === 'hand' ? '멈춰 있어 사람이 이 서버로 넘겼습니다' : '답하지 않아 이 서버가 이어서 받습니다'}. ${url} 을 확인하세요${old ? '.' + old : ''}`), 1500);
  }

  // ---------- 짝 맺기 ----------
  const codeHash = (c) => crypto.createHash('sha256').update('join:' + c).digest('hex').slice(0, 16);
  function newInvite() {
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 헷갈리는 글자(I·O·0·1)는 뺀다. 20자 = 100비트
    const code = [...crypto.randomBytes(20)].map((b, i) => (i && i % 5 === 0 ? '-' : '') + abc[b % 32]).join('');
    invite = { code, until: Date.now() + INVITE_MS };
    return invite;
  }
  async function join(req, res) {
    const buf = await net.collect(req, 1e5).catch(() => null);
    if (!buf) return;
    if (!invite || Date.now() > invite.until || req.headers['x-join'] !== codeHash(invite.code)) return sendJson(res, 403, { error: '코드가 맞지 않거나 시간이 지났습니다. 화면에서 새 코드를 만드세요.' });
    let m;
    try { m = net.unseal(invite.code, buf, 'join'); } catch { return sendJson(res, 403, { error: '코드가 맞지 않습니다' }); }
    const via = S.TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() : ''; // 프록시를 거쳐 왔으면 프록시가 적어 준 주소
    const ip = (require('node:net').isIP(via) ? via : String(req.socket.remoteAddress || '')).replace(/^::ffff:/, '');
    // 폴더째 복사해서 이 서버의 인증서까지 가져갔으면, 그 인증서에는 그쪽 주소가 없으므로 새로 발급한다
    const copied = !!m.fp && !!S.tlsFiles && m.fp === new crypto.X509Certificate(S.tlsFiles.cert).fingerprint256, https = m.scheme === 'https' && !copied;
    const url = m.url || `${m.scheme === 'https' || (S.tlsFiles && S.tlsInfo.selfSigned) ? 'https' : 'http'}://${ip.includes(':') ? `[${ip}]` : ip}:${Number(m.port) || 7700}`;
    const secret = crypto.randomBytes(32).toString('hex'), id = (conf && conf.id) || crypto.randomBytes(6).toString('hex');
    if (!log.on) log.start(true);
    conf = { id, role: 'active', epoch: log.epoch, secret, peer: { id: m.id, url }, at: Date.now() };
    save();
    const code = invite.code;
    invite = null; seen = null;
    const tls = https ? null : issue(S, id, [...(Array.isArray(m.names) ? m.names : []), new URL(url).hostname.replace(/^\[|\]$/g, '')]);
    if (!tls && m.scheme !== 'https' && url.startsWith('https:') && !m.url) { conf.peer.url = url.replace('https:', 'http:'); save(); }
    const out = net.seal(code, { tls, needTls: !!S.tlsFiles && !tls && !https, tlsWhy: https ? '' : issue.why, secret, id, epoch: log.epoch, you: conf.peer.url, project: { name: project.name, key: project.key, browserKey: project.browserKey }, code: net.codeId() }, 'joined');
    res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(out);
    S.ops.viewed({ name: '예비 서버', role: '' }, '이중화 연결', url, ip); // 감사 기록
    pushEvent('ok', '예비 서버를 연결했습니다', url);
  }
  function remove() {
    conf = null; seen = null; invite = null;
    log.stop(); net.save(null);
    for (const k of Object.keys(TROUBLE)) trouble(k, false, '');
  }

  // ---------- 예비 서버의 요청 ----------
  let making = null; // 저장 파일의 사본을 만드는 중
  let followed = 0; // 예비 서버가 마지막으로 잘 따라온 때
  // 사본을 다 보낸 뒤에도, 그동안 밀린 것을 예비 서버가 가져갈 때까지는 버리지 않는다. 먼저 버리면 처음부터 다시 받기를 끝없이 되풀이한다
  let holding = false, freeAt = null;
  const free = () => { clearTimeout(freeAt); if (holding) { holding = false; log.hold--; } };
  const wait = (ms) => { clearTimeout(freeAt); freeAt = setTimeout(free, ms); freeAt.unref(); };
  async function handle(m, req, res) {
    if (m.op === 'state') return { role: 'active', id: conf.id, epoch: log.epoch, code: net.codeId(), weak: !!conf.weak };
    if (m.op === 'files') return { list: net.files() };
    if (m.op === 'file') { const f = net.files().some((x) => x.name === m.name) && net.shared(m.name); return f ? { data: fs.readFileSync(f) } : { error: '없는 파일' }; }
    if (m.op === 'log') {
      seen = { t: Date.now(), seq: m.gen === log.gen ? m.seq : -1, phase: m.phase, code: m.code, pct: m.pct || 0, since: (seen && seen.since) || Date.now() };
      const groups = m.phase === 'copy' ? [] : log.since(m.gen, m.seq);
      if (m.phase === 'follow' && groups) { followed = Date.now(); if (!making && (groups.length ? groups[groups.length - 1][0] : m.seq) >= log.seq) free(); }
      return { role: 'active', id: conf.id, epoch: log.epoch, gen: log.gen, seq: log.seq, snap: !groups, groups: groups || [], fast: moving === true, keep: net.keepNow() };
    }
    if (m.op === 'copy') {
      if (making) return { busy: true };
      const tmp = path.join(DATA_DIR, `ha-copy-${Date.now()}.db`);
      if (!holding) { holding = true; log.hold++; } // 사본을 보내는 동안 쌓이는 것을 버리지 않는다
      clearTimeout(freeAt);
      making = tmp;
      const done = () => { if (making !== tmp) return; making = null; wait(15 * 60000); try { fs.rmSync(tmp, { force: true }); } catch { /* 다음에 켤 때 지운다 */ } };
      const err = await new Promise((ok) => {
        let e = '';
        const c = spawn(process.execPath, [path.join(__dirname, '..', 'ops', 'backup-worker.js'), path.join(DATA_DIR, 'watching.db'), tmp], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        c.stderr.on('data', (d) => (e += d)); c.on('error', (x) => ok(x.message)); c.on('exit', (n) => ok(n ? e.trim().split('\n').pop() || `종료 코드 ${n}` : ''));
      });
      if (err) { done(); throw new Error('저장 파일의 사본을 만들지 못했습니다: ' + err); }
      if (res.destroyed) return void done();
      return void net.sendFile(conf, tmp, m.nonce, res, done);
    }
    return { error: '모르는 요청' };
  }
  try { for (const f of fs.readdirSync(DATA_DIR)) if (/^ha-copy-\d+\.db/.test(f)) fs.rmSync(path.join(DATA_DIR, f), { force: true }); } catch { /* 못 지워도 그만 */ }

  function routes(req, res, url) {
    if (!url.pathname.startsWith('/ha/')) return S.PASS;
    if (req.method !== 'POST') return void res.writeHead(404).end();
    if (url.pathname === '/ha/join') return void join(req, res);
    if (url.pathname !== '/ha/rpc' || !conf) return void res.writeHead(403).end();
    return void net.answer(conf, req, res, (m) => handle(m, req, res));
  }

  // ---------- 지켜보기 ----------
  // 차례가 더 높은 쪽이 주 서버다. 같으면(동시에 넘겨받은 드문 경우) 이름이 앞선 쪽.
  const outranks = (p) => p.role === 'active' && (p.epoch > log.epoch || (p.epoch === log.epoch && p.id < conf.id));
  const TROUBLE = { peer: '예비 서버가 따라오지 않습니다', reach: '예비 서버에 접속할 수 없습니다', slow: '예비 서버가 아직 준비되지 않았습니다' };
  const trouble = (k, on, detail) => setAlert('ha:' + k, on, 'serious', TROUBLE[k], detail);
  let miss = 0; // 이 서버에서 예비 서버로 접속해 보기를 연달아 실패한 횟수
  async function look() {
    if (!conf || moving) return;
    const mine = conf;
    const p = await net.rpc(conf, { op: 'state' }, { timeout: 3000 }).catch(() => null);
    if (conf !== mine || moving) return;
    if (p && outranks(p)) {
      if (!p.weak) return stepDown(true);
      // 짝이 자기 컴퓨터의 에이전트만 보고 이어받았다 = 그쪽 네트워크만 끊겼던 것이다. 그동안 계속 받아 온 이 서버가 자리를 지키고, 짝이 물러난다
      log.raise(p.epoch + 1); conf.epoch = log.epoch; save();
      pushEvent('warning', '예비 서버가 잠시 따로 움직였습니다', `${conf.peer.url} 의 네트워크가 끊겼다가 돌아왔습니다. 이 서버가 계속 주 서버로 받습니다`);
    }
    miss = p ? 0 : miss + 1;
    const last = (seen && seen.t) || Math.max(started, conf.at || 0), gone = Date.now() - last > LATE_MS;
    trouble('peer', gone, gone ? `${conf.peer.url} 이 ${Math.round((Date.now() - last) / 60000) || 1}분째 기록을 가져가지 않습니다. 지금 이 서버가 멈추면 이어받을 곳이 없습니다` : '');
    // 예비 서버가 기록은 가져가는데 이쪽에서는 접속이 안 된다 = 에이전트도 못 찾아갈 가능성이 크다. 조용히 두면 막상 멈췄을 때 이어받지 못한다
    trouble('reach', !gone && miss * 5000 >= LATE_MS, `이 서버에서 ${conf.peer.url} 로 접속이 안 됩니다. 에이전트도 찾아가지 못하면 이어받을 수 없습니다. 예비 서버의 방화벽과 "host": "0.0.0.0" 설정을 확인하세요`);
    const ready = Math.max(followed, started, conf.at || 0);
    trouble('slow', !gone && Date.now() - ready > LATE_MS * 15, `${Math.round((Date.now() - ready) / 60000)}분째 기록을 받고 있습니다. 다 받기 전에 이 서버가 멈추면 이어받을 수 없습니다`);
  }
  setInterval(look, 5000).unref();

  // 예비 서버로 물러난다: 이 프로세스가 하던 일을 모두 멈추고, 같은 명령으로 새로 띄운 것에 자리를 내준다.
  // (이 프로세스는 자식이 끝날 때까지 기다리기만 한다. 서비스 · 창 · 컨테이너에서는 계속 같은 프로그램이 도는 것으로 보인다)
  function stepDown(keepOld) {
    if (moving === 'down') return;
    moving = 'down';
    console.log(`[이중화] ${conf.peer.url} 이(가) 주 서버입니다. 이 서버는 예비 서버로 다시 시작합니다.`);
    conf.role = 'standby'; conf.keepOld = keepOld; delete conf.run; delete conf.weak; save();
    storage.flush();
    S.server.close(); S.server.closeAllConnections();
    setTimeout(() => {
      for (const ev of ['exit', 'SIGINT', 'SIGTERM']) process.removeAllListeners(ev);
      storage.db.close();
      if (process.env.WATCHING_PARENT) process.exit(AGAIN); // 이미 한 번 자리를 내준 적이 있다: 바깥 프로세스가 다시 띄운다 (바꿀 때마다 프로세스가 겹쳐 쌓이지 않게)
      let r;
      do r = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, WATCHING_PARENT: String(process.pid) } }); while (r.status === AGAIN);
      process.exit(r.status == null ? 1 : r.status);
    }, 300);
  }

  // 화면에서 "예비 서버로 넘기기": 남은 기록까지 모두 넘긴 뒤 자리를 바꾼다 (주 서버를 점검 · 재부팅할 때)
  async function change() {
    if (!conf || moving) return { error: '지금은 넘길 수 없습니다' };
    if (!seen || seen.phase !== 'follow' || Date.now() - seen.t > 5000) return { error: '예비 서버가 아직 따라오는 중이 아닙니다' };
    moving = true;
    const fail = (error) => { moving = false; return { error }; };
    try {
      for (const f of storage.onExit) f(); // 모아 두던 통계까지 모두 적는다
      storage.flush();
      const end = Date.now() + 10000;
      while (seen.seq < log.seq) { if (Date.now() > end) return fail('예비 서버가 10초 안에 다 받지 못했습니다'); await new Promise((r) => setTimeout(r, 100)); }
      const r = await net.rpc(conf, { op: 'take', epoch: log.epoch + 1 }, { timeout: 5000 });
      if (!r.ok) return fail(r.error || '예비 서버가 받지 않았습니다');
      setTimeout(() => stepDown(false), 500); // 화면에 답을 보낼 시간
      return { ok: true, url: conf.peer.url };
    } catch (e) { return fail('예비 서버에 연결하지 못했습니다: ' + e.message); }
  }

  const cmd = (code) => `node collector/join.js ${['127.0.0.1', 'localhost'].some((h) => DASH_URL.includes('//' + h)) ? `${SCHEME}://localhost:${PORT}` : DASH_URL} ${code}`;
  const view = () => ({
    on: !!conf, me: DASH_URL, epoch: log.epoch, lan: S.HOST !== '127.0.0.1' && S.HOST !== 'localhost', tls: !!S.tlsFiles,
    invite: invite && Date.now() < invite.until ? { cmd: cmd(invite.code), until: invite.until } : null,
    peer: conf && { url: conf.peer.url, at: conf.at || 0, t: seen ? seen.t : 0, live: !!seen && Date.now() - seen.t < 10000, reach: miss < 4, phase: seen ? seen.phase : '', pct: seen ? seen.pct : 0, behind: seen && seen.seq >= 0 ? Math.max(0, log.seq - seen.seq) : null, sameCode: !seen || !seen.code || seen.code === net.codeId() },
  });
  async function act(what) {
    if (what === 'invite') { newInvite(); return view(); }
    if (what === 'cancel') { invite = null; return view(); }
    if (what === 'remove') { remove(); return view(); }
    if (what === 'again' && conf) { log.start(true); return view(); }
    if (what === 'switch') return change();
    return { error: '모르는 요청' };
  }
  S.ha = {
    routes, view, act, on: () => !!conf, busy: () => !!moving,
    peers: (req) => (conf && (!net.loopback(conf.peer.url) || net.fromHere(req)) ? [conf.peer.url] : []), // localhost 라는 주소는 다른 컴퓨터의 에이전트에게는 뜻이 없다
    heard: (req) => { if (conf && conf.weak && !net.fromHere(req)) { delete conf.weak; save(); } }, // 다른 컴퓨터의 에이전트도 옮겨 왔다: 정말 이어받은 것이다
  };
};
