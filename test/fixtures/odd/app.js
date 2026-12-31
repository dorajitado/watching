// 에이전트가 코드를 고쳐 써도 결과가 그대로여야 하는 앱: 까다로운 문법(odd.js)과, 함수의 글자를 다른 곳에서 실행하는 코드
const http = require('node:http');
const vm = require('node:vm');
const { Worker } = require('node:worker_threads');
const odd = require('./odd');

// Puppeteer · Playwright 의 page.evaluate 처럼 함수를 글자로 보내 다른 곳에서 돌린다
const page = { evaluate: async (fn, ...a) => vm.runInNewContext(`(${fn})(...a)`, { a, JSON, Math }) };
function sum(n) { let s = 0; for (let i = 0; i < n; i++) s += Math.max(i, 0); return s; }
const inWorker = (fn, arg) => new Promise((ok, no) => {
  const w = new Worker(`const f = ${fn.toString()}; require('node:worker_threads').parentPort.postMessage(f(${arg}))`, { eval: true, execArgv: [], env: {} });
  w.on('message', ok); w.on('error', no);
});

http.createServer(async (req, res) => {
  const out = req.url === '/odd' ? await odd() : {
    evaluate: await page.evaluate(async (x) => { const f = (y) => JSON.stringify(y); return f({ x }); }, 7).catch(String),
    named: await page.evaluate(sum, 10).catch(String), worker: await inWorker(sum, 100).catch(String), text: String(sum),
  };
  res.end(JSON.stringify(out));
}).listen(Number(process.argv.at(-1)), '127.0.0.1', () => console.log('READY'));
