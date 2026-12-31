// 자바스크립트의 까다로운 문법들. 에이전트를 붙여도 결과가 글자 하나까지 같아야 한다
module.exports = async function all() {
  const out = {}; const put = async (k, f) => { try { out[k] = await f(); } catch (e) { out[k] = 'ERR ' + e.name + ': ' + e.message; } };
  const id = (x) => x;
  await put('finallyWins', () => { function f() { try { return id(1); } finally { return id(2); } } return f(); });
  await put('argsAlias', () => { function f(a) { arguments[0] = 9; id(a); return a; } return f(1); });
  await put('newTarget', () => { function F() { id(0); return { t: new.target === F }; } return [new F().t, F().t]; });
  await put('superCall', () => { class A { hi(x) { return id('A' + x); } } class B extends A { hi(x) { const f = () => super.hi(x); return id(f() + 'B'); } } return new B().hi(1); });
  await put('getter', () => { const o = { get a() { return id(3); }, set a(v) { id(v); this.b = v; } }; o.a = 5; return [o.a, o.b]; });
  await put('gen', () => { function* g(n) { for (let i = 0; i < n; i++) { const x = yield id(i); if (x) return x; } } const it = g(3); return [it.next(), it.next(), it.next('끝'), it.next()]; });
  await put('asyncGen', async () => { async function* g() { yield await id(1); yield id(2); } const r = []; for await (const x of g()) r.push(x); return r; });
  await put('hoist', () => { return inner(2); function inner(n) { return n ? id(n) + inner(n - 1) : 0; } });
  await put('varScope', () => { function f() { if (id(true)) { var z = 4; } return z; } return f(); });
  await put('closureLoop', () => { const fs = []; for (let i = 0; i < 3; i++) fs.push(() => id(i)); return fs.map((f) => f()); });
  await put('label', () => { function f() { a: for (let i = 0; i < 5; i++) { for (;;) { id(i); if (i === 3) break a; continue a; } } return 'ok'; } return f(); });
  await put('asiReturn', () => { function f() { id(1); return
    id(2); } return f() === undefined; });
  await put('comma', () => { const f = (a) => (id(a), a + 1); return f(1); });
  await put('objArrow', () => { const f = (a) => ({ a: id(a) }); return f(1); });
  await put('curry', () => { const f = (a) => (b) => (c) => id(a + b + c); return f(1)(2)(3); });
  await put('defaults', () => { function f(a = id(1), { b = id(2), ...r } = {}, ...z) { return [a, id(b), r, z]; } return [f(), f(5, { b: 6, c: 7 }, 8, 9), f.length]; });
  await put('tagged', () => { const t = (s, ...v) => s.raw.join('|') + v.map(id); return t`a${1}\n${2}b`; });
  await put('awaitForms', async () => { async function f(p) { const a = await p, b = (await p) + (await id(1)), c = [await p, ...(await id([4, 5]))], d = `${await p}!`; if (await id(false)) return 0; return { a, b, c, d, e: await (await id(async () => id('안')))() }; } return f(Promise.resolve(3)); });
  await put('awaitReject', async () => { async function f() { try { await Promise.reject(new TypeError('안됨')); } catch ({ message }) { return id(message); } finally { await id(0); } } return f(); });
  await put('thenable', async () => { async function f() { return { then(ok) { ok(id('t')); } }; } return f(); });
  await put('throwNonError', async () => { async function f() { id(1); throw 'text'; } try { await f(); } catch (e) { return typeof e + e; } });
  await put('overflow', () => { let d = 0; function f() { d++; return id(f()); } try { f(); } catch (e) { return [e instanceof RangeError, d > 1000]; } });
  await put('stackLine', () => { function bad() {
    id(1);
    throw new Error('줄'); } try { bad(); } catch (e) { return e.stack.split('\n')[1].replace(/.*odd\.js:(\d+).*/, '$1'); } });
  await put('names', () => { const a = () => id(1); const o = { b() { return id(1); }, c: async () => id(1) }; class D { static e = () => id(1); } return [a.name, o.b.name, o.c.name, D.e.name, o.c.constructor.name]; });
  await put('text', () => { const a = async (x) => { /* 설명 */ return await id(x); }; function b(q) { 'use strict'; for (const z of q) id(z); return; } return [a.toString(), String(b), `${put}`.length, Function.prototype.toString.name, Function.prototype.toString.toString(), Math.max.toString()]; });
  await put('strict', () => { function f() { 'use strict'; id(1); return this === undefined; } return f(); });
  await put('blockFn', () => { function f() { id(1); { function g() { return id('g'); } } return typeof g; } return f(); });
  await put('dupVar', () => { function f(x) { id(x); var x; var y = 1; var y; return [x, y]; } return f(7); });
  await put('priv', () => { class P { #n = 1; #inc() { return id(++this.#n); } static s() { return id('s'); } run() { return this.#inc() + this.#inc(); } } return [new P().run(), P.s()]; });
  await put('iife', () => (function () { return id([this === undefined, typeof arguments]); })());
  await put('delegate', async () => { const r = await Promise.all([3, 1, 2].map(async (n) => { await new Promise((k) => setTimeout(k, n)); return id(n); })); return r; });
  await put('order', async () => { const l = []; const f = async (n) => { l.push(n + 'a'); await null; l.push(n + 'b'); await null; l.push(n + 'c'); }; await Promise.all([f(1), f(2)]); return l; });
  await put('returnPromiseOrder', async () => { const l = []; async function f() { id(0); return Promise.resolve(1); } f().then(() => l.push('f')); Promise.resolve().then(() => l.push(1)).then(() => l.push(2)).then(() => l.push(3)).then(() => l.push(4)); await new Promise((r) => setTimeout(r, 5)); return l; });
  return out;
};
