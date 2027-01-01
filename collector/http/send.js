// 화면으로 보내는 것을 가볍게: 화면 파일은 한 번 읽어 압축해 두고 바뀌지 않았으면 다시 보내지 않으며(304), 조회 결과와 실시간 연결도 압축한다.
const fs = require('node:fs');
const zlib = require('node:zlib');
const path = require('node:path');
const crypto = require('node:crypto');

const gzOk = (req) => /\bgzip\b/.test(String((req && req.headers['accept-encoding']) || ''));

// 화면 파일. 파일이 바뀌면(시각 · 크기) 다시 읽으므로 고친 화면은 새로 고침만 하면 나온다
function createStatic(headersOf) {
  const kept = new Map(); // 파일 → { at, size, tag, raw, gz }
  const out = (req, res, file, k) => {
    const h = { ...headersOf(path.extname(file)), 'cache-control': 'no-cache', etag: k.tag, vary: 'accept-encoding' }; // no-cache: 저장해 두되 쓸 때마다 바뀌었는지 묻는다
    if (String(req.headers['if-none-match'] || '').split(',').some((t) => t.trim() === k.tag)) return res.writeHead(304, h).end();
    const gz = k.gz && gzOk(req), body = gz ? k.gz : k.raw;
    if (gz) h['content-encoding'] = 'gzip';
    res.writeHead(200, { ...h, 'content-length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
  return (req, res, file) => fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return res.writeHead(404).end('not found');
    const k = kept.get(file);
    if (k && k.at === st.mtimeMs && k.size === st.size) return out(req, res, file, k);
    fs.readFile(file, (e, raw) => {
      if (e) return res.writeHead(404).end('not found');
      const one = { at: st.mtimeMs, size: st.size, raw, gz: null, tag: `W/"${crypto.createHash('sha256').update(raw).digest('base64url').slice(0, 22)}"` };
      const done = () => { kept.set(file, one); out(req, res, file, one); };
      if (raw.length < 1400 || !/\.(html|js|css|svg|webmanifest|json|txt|md)$/.test(file)) return done();
      zlib.gzip(raw, { level: 9 }, (e2, gz) => { if (!e2 && gz.length < raw.length * 0.9) one.gz = gz; done(); });
    });
  });
}

// 조회 결과(JSON). 작은 것은 그대로, 큰 것만 압축한다 (압축은 다른 스레드에서 한다)
function sendJson(res, code, body) {
  const text = JSON.stringify(body), h = { 'content-type': 'application/json; charset=utf-8' };
  if (text === undefined || text.length < 4000 || !gzOk(res.req)) { res.writeHead(code, h); return void res.end(text); }
  zlib.gzip(text, { level: 5 }, (e, gz) => {
    if (res.destroyed || res.headersSent) return;
    if (e) { res.writeHead(code, h); return void res.end(text); }
    res.writeHead(code, { ...h, 'content-encoding': 'gzip', vary: 'accept-encoding', 'content-length': gz.length });
    res.end(gz);
  });
}

// 실시간 연결(SSE). 글을 모아 두지 않고 그때그때 내보내되, 같은 순간에 온 것은 한 번에 내보낸다
function openStream(req, res) {
  const h = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' };
  if (!gzOk(req)) {
    res.writeHead(200, h);
    res.send = (msg) => res.write(msg);
    res.backlog = () => res.writableLength;
    res.quit = () => res.end();
    return;
  }
  res.writeHead(200, { ...h, 'content-encoding': 'gzip', vary: 'accept-encoding' });
  const gz = zlib.createGzip({ level: 4 });
  let due = false, end = false;
  const stop = () => { end = true; gz.destroy(); };
  gz.on('error', () => { stop(); res.destroy(); });
  res.on('close', stop);
  gz.pipe(res);
  res.send = (msg) => {
    if (end) return;
    gz.write(msg);
    if (due) return;
    due = true;
    setImmediate(() => { due = false; if (!end) gz.flush(zlib.constants.Z_SYNC_FLUSH); });
  };
  res.backlog = () => res.writableLength + gz.writableLength;
  res.quit = () => { if (!end) { end = true; gz.end(); } }; // 남은 것을 내보내고 끝낸다
}

module.exports = { createStatic, sendJson, openStream };
