// 이중화 — 예비 서버 쪽: 주 서버의 기록을 따라 적으며 기다리다가, 주 서버가 멈추면 이어받는다. 전체 방식은 ha.js 의 설명을 본다.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const net = require('./ha-net');
const { replayer } = require('./ha-log');
const { isLocal, trustedLocal } = require('../core/clean');

const LOST_MS = Number(process.env.WATCHING_HA_LOST_MS) || 10000; // 주 서버가 이만큼 답이 없고
const STALE_MS = Number(process.env.WATCHING_HA_STALE_MS) || 300000; // 이 서버의 기록이 오래된 것이면, 주 서버가 켜질 시간을 이만큼 더 준다
const KNOCK_MS = 15000; // 그 뒤로 에이전트가 찾아왔으면 (최근 이 시간 안에) 이어받는다
const FILE = path.join(net.DIR, 'watching.db');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rm = (f) => { for (const x of ['', '-wal', '-shm']) fs.rmSync(f + x, { force: true }); };

// 켤 때: 예비 서버로 있어야 하면 여기서 기다리고 true. 주 서버로 켜도 되면 goActive 를 부른다
module.exports = function boot(cfg, goActive) {
  const conf = net.load();
  if (!conf) return false;
  net.useKeep(conf);
  if (conf.role === 'standby') { wait(cfg, conf, goActive); return true; }
  // 주 서버였더라도, 꺼져 있는 동안 짝이 이어받았으면 예비 서버가 된다
  net.rpc(conf, { op: 'state' }, { timeout: 2000 }).catch(() => null).then((p) => {
    if (p && p.role === 'active' && (p.epoch > conf.epoch || (p.epoch === conf.epoch && p.id < conf.id))) {
      conf.role = 'standby'; conf.keepOld = true; net.save(conf);
      wait(cfg, conf, goActive);
    } else goActive();
  });
  return true;
};

function wait(cfg, conf, goActive) {
  const { PORT, HOST, tlsFiles, SCHEME, project } = cfg;
  const code = net.codeId();
  let db = null, rep = null; // 따라 적고 있는 저장 파일
  let phase = 'start', pct = 0, error = ''; // start | copy | follow | refused
  let lastOk = Date.now(), knock = 0, own = 0, primary = 0, applied = 0, stop = false, epoch = conf.epoch || 0;

  function open() {
    if (!fs.existsSync(FILE)) return false;
    try {
      db = new DatabaseSync(FILE);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000');
      rep = replayer(db);
      return !!rep.state;
    } catch { close(); return false; }
  }
  function close() { try { if (db) db.close(); } catch { /* 이미 닫혔다 */ } db = rep = null; }

  // 저장 파일을 통째로 받아 온다
  async function copy() {
    phase = 'copy'; pct = 0;
    const tmp = path.join(net.DIR, 'watching-new.db');
    rm(tmp);
    const beat = setInterval(() => net.rpc(conf, { op: 'log', phase: 'copy', pct, code }).then(() => { lastOk = Date.now(); }, () => {}), 2000); // 받는 동안에도 살아 있다고 알린다
    try {
      const s = await net.rpc(conf, { op: 'copy' }, { stream: true, timeout: 600000 });
      await net.receiveFile(conf, s, tmp, (n, total) => { pct = total ? Math.min(99, Math.round((n / total) * 100)) : 0; });
      if (stop) return; // 받는 사이에 이 서버가 이어받았다
      close();
      // 이 서버가 주 서버였을 때의 기록이면 버리지 않고 하나 남겨 둔다
      if (conf.keepOld && fs.existsSync(FILE)) { const old = path.join(net.DIR, 'watching-before-standby.db'); rm(old); for (const x of ['', '-wal', '-shm']) if (fs.existsSync(FILE + x)) fs.renameSync(FILE + x, old + x); }
      rm(FILE);
      fs.renameSync(tmp, FILE);
      if (conf.keepOld) { delete conf.keepOld; net.save(conf); }
      if (!open()) throw new Error('받은 저장 파일을 열지 못했습니다');
    } finally { clearInterval(beat); rm(tmp); }
  }

  // 저장 파일 밖의 것(직접 만든 템플릿 · 접속 지역 데이터)도 주 서버와 같게 맞춘다
  let sharedAt = 0;
  async function share() {
    sharedAt = Date.now();
    const { list } = await net.rpc(conf, { op: 'files' });
    if (!Array.isArray(list)) return; // 예전 버전의 주 서버
    const mine = new Map(net.files().map((f) => [f.name, f]));
    for (const f of list) {
      const have = mine.get(f.name), to = net.shared(f.name);
      mine.delete(f.name);
      if (!to || (have && have.size === f.size && have.m === f.m)) continue;
      const { data } = await net.rpc(conf, { op: 'file', name: f.name }, { timeout: 60000 });
      if (!data) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to + '.tmp', data); fs.utimesSync(to + '.tmp', f.m, f.m); fs.renameSync(to + '.tmp', to);
    }
    for (const name of mine.keys()) if (name.startsWith('templates/')) fs.rmSync(net.shared(name), { force: true }); // 주 서버에서 지운 템플릿
  }

  // 이어받아도 되는가. 주 서버가 답이 없고, 에이전트가 찾아왔어야 한다
  const older = () => !rep && !!conf.keepOld && fs.existsSync(FILE); // 주 서버였을 때의 기록은 있는데, 지금 주 서버의 것은 아직 받지 못했다
  function mayTake() {
    if (conf.removed || !(rep || older())) return '';
    // 방금까지 따라오던 것이면 바로, 이 서버가 오래 꺼져 있었거나 예전 기록뿐이면 주 서버가 켜질 시간을 준 뒤에
    const fresh = rep && (applied || !conf.synced || Date.now() - conf.synced < 600000);
    if (Date.now() - lastOk <= (fresh ? LOST_MS : Math.max(LOST_MS, STALE_MS))) return '';
    return Date.now() - knock < KNOCK_MS ? 'auto' : Date.now() - own < KNOCK_MS ? 'own' : '';
  }

  async function follow() {
    if (!conf.keepOld) open();
    while (!stop) {
      let more = false;
      try {
        const st = rep ? rep.state : { gen: '', seq: 0 };
        const r = await net.rpc(conf, { op: 'log', gen: st.gen, seq: st.seq, phase: rep ? 'follow' : 'start', code });
        if (r.role !== 'active') { error = '짝도 예비 서버로 켜져 있습니다'; await sleep(1000); continue; }
        lastOk = Date.now(); error = '';
        if (conf.removed) { delete conf.removed; net.save(conf); }
        if (epoch !== r.epoch) { epoch = conf.epoch = r.epoch; net.save(conf); }
        primary = r.seq;
        if (r.keep && JSON.stringify(r.keep) !== JSON.stringify(conf.keep)) { conf.keep = r.keep; net.save(conf); }
        if (r.snap || !rep) { await copy(); more = true; } else {
          try { rep.apply(r.groups); } catch (e) { console.error(`[이중화] 따라 적다가 어긋나 처음부터 다시 맞춥니다: ${e.message}`); close(); more = true; continue; }
          phase = 'follow'; applied = Date.now();
          if (applied - (conf.synced || 0) > 60000) { conf.synced = applied; net.save(conf); }
          if (applied - sharedAt > 60000) share().catch(() => { /* 다음에 다시 */ });
          more = rep.state.seq < r.seq;
          if (r.fast) { await sleep(40); more = true; } // 넘겨받기 직전: 남은 것을 쉬지 않고 받는다
        }
      } catch (e) {
        error = e.message;
        if (e.status === 403) { phase = 'refused'; if (!conf.removed) { conf.removed = true; net.save(conf); } }
      }
      if (more) continue;
      const why = !stop && mayTake();
      if (why && take(why)) return;
      await sleep(phase === 'refused' ? 5000 : 1000);
    }
  }

  // 주 서버가 받아 주는 키인가: 기본 키와, 화면에서 만든 프로젝트 키들 (저장 파일에 있다)
  function keyOk(given) {
    if (!given) return false;
    if (given === project.key) return true;
    try { const row = db && db.prepare("SELECT json FROM settings WHERE key = 'projects'").get(), h = crypto.createHash('sha256').update(String(given)).digest('hex'); return !!row && JSON.parse(row.json).some((p) => p && p.hash === h); } catch { return false; }
  }

  // 이어받기: 차례를 하나 올리고, 이 프로세스에서 그대로 수집 서버를 켠다
  function take(why) {
    if (stop || (!rep && !(older() && open()))) return false;
    stop = true;
    epoch += 1;
    db.prepare('UPDATE ha_state SET epoch = ?, gen = ? WHERE id = 1').run(epoch, crypto.randomBytes(8).toString('hex'));
    close();
    const last = applied || conf.synced || 0;
    delete conf.keepOld;
    // weak: 이 컴퓨터의 에이전트만 찾아왔다. 이쪽 네트워크만 끊긴 것일 수 있어, 주 서버가 살아 있었던 것으로 드러나면 물러난다 (ha.js 의 look)
    Object.assign(conf, { role: 'active', epoch, weak: why === 'own', at: Date.now(), took: { t: Date.now(), why: why === 'own' ? 'auto' : why, url: conf.peer.url, behind: last ? Date.now() - last : 0 } });
    net.useKeep(conf);
    net.save(conf);
    console.log(`[이중화] ${why === 'auto' || why === 'own' ? `주 서버(${conf.peer.url})가 답하지 않아` : '요청을 받아'} 이 서버가 주 서버가 됩니다.`);
    server.close(() => goActive());
    server.closeAllConnections();
    return true;
  }

  // ---------- 예비 서버가 여는 화면과 주소 ----------
  const json = (res, n, body) => { res.writeHead(n, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${s}초` : s < 3600 ? `${Math.round(s / 60)}분` : `${Math.round(s / 3600)}시간`; };
  const sitting = (req) => isLocal(req) && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || ''); // 이 서버 앞에 앉아 있는 사람
  function page(req, res) {
    const lost = Date.now() - lastOk > LOST_MS;
    const [cls, head, text] = phase === 'refused' ? ['bad', '이 서버는 이중화에서 빠졌습니다', '주 서버가 이 예비 서버를 더 이상 인정하지 않습니다. 다시 쓰려면 주 서버의 화면에서 새 코드를 만들어 연결하세요.']
      : lost ? ['bad', `주 서버가 ${ago(lastOk)}째 답하지 않습니다`, rep ? '에이전트가 이 서버를 찾아오면 곧 자동으로 이어받습니다.' : older() ? '주 서버의 기록을 받던 중이었습니다. 지금 이어받으면 이 서버가 예전에 갖고 있던 기록부터 이어집니다.' : '아직 기록을 다 받지 못해 이어받을 수 없습니다.']
      : phase === 'copy' ? ['busy', `주 서버의 기록을 받는 중입니다 (${pct}%)`, '다 받으면 그때부터 1초 간격으로 따라 적습니다.']
      : phase === 'follow' ? ['ok', '주 서버를 잘 따라가고 있습니다', '주 서버가 멈추면 이 서버가 이어서 받습니다. 화면은 주 서버에서 보세요.'] : ['busy', '주 서버에 연결하는 중입니다', ''];
    const hand = lost && (rep || older()) && phase !== 'refused' ? (sitting(req) ? '<form method="post" action="/ha/take"><button>지금 이 서버가 이어받기</button><p>주 서버가 정말 멈췄을 때만 누르세요. 둘 다 켜져 있으면 나중에 한쪽 기록이 버려집니다.</p></form>' : `<p>기다리지 않고 바로 넘기려면 이 서버에서 직접 <b>http${tlsFiles ? 's' : ''}://localhost:${PORT}</b> 를 여세요.</p>`) : '';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" });
    res.end(`<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="5"><title>Watching · 예비 서버</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0b0b;color:#eee;font:15px/1.7 system-ui,"Malgun Gothic",sans-serif;word-break:keep-all}main{max-width:460px;margin:16px;padding:26px 28px;background:#1a1a1a;border:1px solid #333;border-left:4px solid #888;border-radius:12px}
main.ok{border-left-color:#0ca30c}main.bad{border-left-color:#e34948}main.busy{border-left-color:#3987e5}h1{font-size:19px;margin:4px 0 8px}small,p{color:#aaa}p{margin:6px 0}a{color:#6aa9f0}button{margin-top:12px;padding:9px 16px;border:0;border-radius:8px;background:#2f80ed;color:#fff;font:inherit;font-weight:700;cursor:pointer}</style>
<main class="${cls}"><small>Watching · 예비 서버</small><h1>${esc(head)}</h1><p>${esc(text)}</p><p>주 서버: <a href="${esc(conf.peer.url)}">${esc(conf.peer.url)}</a>${applied ? `<br>마지막으로 따라 적은 때: ${ago(applied)} 전` : ''}${error && !lost ? `<br>${esc(error)}` : ''}</p>${hand}</main></html>`);
  }
  const handler = (req, res) => {
    const p = new URL(req.url, 'http://localhost').pathname;
    if (p === '/health') return json(res, req.url.includes('active=1') ? 503 : 200, { ok: true, role: 'standby', phase: phase === 'follow' && Date.now() - lastOk > LOST_MS ? 'lost' : phase, behind: rep ? Math.max(0, primary - rep.state.seq) : null });
    if (p === '/ha/rpc' && req.method === 'POST') {
      return net.answer(conf, req, res, async (m) => {
        if (m.op === 'state') return { role: 'standby', id: conf.id, epoch, code };
        if (m.op === 'take') {
          if (m.epoch !== epoch + 1 || phase !== 'follow' || !rep) return { ok: false, error: '예비 서버가 아직 준비되지 않았습니다' };
          setTimeout(() => take('switch'), 50);
          return { ok: true };
        }
        return { role: 'standby' };
      });
    }
    if (p === '/ha/take' && req.method === 'POST') {
      const from = req.headers.origin && new URL(req.headers.origin).host;
      if (!sitting(req) || from !== req.headers.host) return json(res, 403, { error: '이 서버에서 직접 열었을 때만 할 수 있습니다' });
      if (!(rep || older()) || conf.removed || Date.now() - lastOk <= LOST_MS) return json(res, 409, { error: '주 서버가 살아 있어 넘겨받지 않았습니다' });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', refresh: '3;url=/' }); res.end('<meta charset="utf-8">이 서버가 주 서버가 됩니다. 잠시 뒤 화면이 열립니다.');
      return void setTimeout(() => take('hand'), 200);
    }
    if (req.method === 'POST' && (p === '/ingest' || p.startsWith('/v1/'))) {
      // 에이전트가 찾아왔다는 것은 에이전트 자리에서도 주 서버가 보이지 않는다는 뜻이다 (프로젝트 키가 맞고, 여기서도 주 서버를 놓친 뒤에 온 것만 센다)
      // 이 컴퓨터의 에이전트가 찾아온 것은 따로 센다: 이 컴퓨터의 네트워크만 끊겨도 찾아온다
      if (Date.now() - lastOk > LOST_MS / 2 && (trustedLocal(req) || keyOk(req.headers['x-watching-key']))) { if (net.fromHere(req)) own = Date.now(); else knock = Date.now(); }
      req.resume();
    }
    if (req.method === 'GET' && (p === '/' || p === '/login.html')) return page(req, res);
    return json(res, 503, { error: 'standby', ...(net.loopback(conf.peer.url) && !net.fromHere(req) ? {} : { active: conf.peer.url }) }); // 다시 켜져서 이 주소밖에 모르는 에이전트가 주 서버를 찾아가게 한다
  };
  const safe = (req, res) => { try { handler(req, res); } catch { try { res.writeHead(400).end(); } catch { /* 이미 답했다 */ } } };
  const server = tlsFiles ? https.createServer(tlsFiles, safe) : http.createServer(safe);
  let retry = 0;
  server.on('error', (e) => {
    // 이중화로 자리를 바꾼 뒤에는 실제로 도는 것이 자식 프로세스다. 바깥 것이 갑자기 꺼지면 1초쯤 뒤에 따라 꺼지므로, 바로 다시 켰을 때는 잠깐 기다린다
    if (e && e.code === 'EADDRINUSE' && retry++ < 6) return void setTimeout(() => server.listen(PORT, HOST), 500);
    console.error(e && e.code === 'EADDRINUSE' ? `예비 서버를 시작할 수 없습니다: ${PORT}번 포트를 다른 프로그램이 쓰고 있습니다.` : '예비 서버를 시작하지 못했습니다: ' + e.message);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => { console.log(`수집 서버 실행 (예비): ${SCHEME}://localhost:${PORT} · 주 서버 ${conf.peer.url} 을(를) 따라갑니다`); follow(); });
}
