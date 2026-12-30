// 몰림 막기 시험용 앱: /slow 는 0.7초 걸리고, /peak 는 한꺼번에 가장 많이 처리한 수를 앱이 직접 세어 알려 준다.
let now = 0, peak = 0, seen = 0;
require('http').createServer((q, r) => {
  const p = q.url.split('?')[0];
  if (p === '/peak') return r.end(JSON.stringify({ now, peak, seen }));
  if (p === '/boom') { r.statusCode = 500; return r.end('x'); }
  if (!/^\/(slow|pay)/.test(p)) return r.end('ok');
  seen++; now++; peak = Math.max(peak, now);
  let done = false;
  const out = () => { if (!done) { done = true; now--; } };
  r.on('close', out);
  setTimeout(() => { out(); r.end('done'); }, 700);
}).listen(+process.argv.at(-1), '127.0.0.1', () => console.log('READY'));
