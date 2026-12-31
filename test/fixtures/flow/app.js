// 함수 흐름 시험용 앱: A → B → C → D → E → D
const http = require('node:http');
const lib = require('other-lib');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function a(n) { const r = await b(n); return r + 1; }
async function b(n) { await wait(5); return c(n) + (await d(n)) + (await e(n)); }
function c(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; }
async function d(n) { await wait(3); return c(n) - c(n); }
async function e(n) { return (await d(n)) + 1; }

class Shop {
  #tax = 2;
  static async open(n) { const s = new Shop(); return s.price(n); }
  price(n) { return lib.each([n], (v) => this.add(v))[0]; }
  add(v) { return [v].map((x) => x + this.#tax).reduce((p, q) => p + q, 0); }
}
async function together() { const r = await Promise.all([left(1), right(2)]); return r.join(); }
async function left(n) { await wait(8); return leaf(n); }
async function right(n) { await wait(2); return leaf(n); }
function leaf(n) { for (let i = 0; i < 3; i++) n += i; return n; }
async function boom() { try { await deep(); } catch (x) { throw new Error('주문을 못 했습니다', { cause: x }); } }
async function deep() { await wait(1); throw new Error('재고가 없습니다'); }
async function rescued() { try { await deep(); } catch { return safe(); } }
function safe() { return [1, 2].map((x) => x * 2).join(); }
function* numbers(n) { for (let i = 0; i < n; i++) yield i; }
const arrow = async ({ n = 1 } = {}, ...rest) => { for (const x of numbers(n)) rest.push(x); return rest.length; };
function many(n) { let s = 0; for (let i = 0; i < n; i++) s += c(3); return s; }

const ROUTES = {
  '/flow': async () => a(4), '/class': async () => Shop.open(5), '/par': together, '/boom': boom, '/rescued': rescued,
  '/arrow': async () => arrow({ n: 3 }, 'x'), '/many': async () => many(9000),
};
http.createServer(async (req, res) => {
  try { res.end(String(await ROUTES[req.url]())); } catch (x) { console.error('실패:', x.message); res.statusCode = 500; res.end(x.message + ' <- ' + (x.cause && x.cause.message)); }
}).listen(Number(process.argv[2]), '127.0.0.1', () => console.log('READY'));
