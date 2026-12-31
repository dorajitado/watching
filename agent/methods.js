// 함수 흐름 추적 (Node.js): 요청 하나가 애플리케이션의 어느 함수를 어떤 순서로 거쳤는지 기록한다.
//
// 상용 APM 이 자바에서 하는 것과 같은 방식이다. 모듈을 불러오는 순간 코드를 분석해서(acorn),
// 내 코드(node_modules 가 아닌 파일)의 함수마다 시작과 끝을 알리는 코드를 붙인다. 디스크의 파일은 건드리지 않는다.
//
//   async function place(o) { await save(o); return 1 }
//   → async function place(o) {const $w3=__wf(3);try{ $w3.r(await $w3.s((save(o)))); return $w3.v((1)) ;$w3.v()}finally{$w3.e()}}
//
// - 줄은 하나도 늘리지 않는다: 에러 스택의 줄 번호가 원본과 같다.
// - catch 를 새로 넣지 않는다: 예외가 나는 자리와 모양이 그대로다.
// - await 앞뒤에서 "지금 어느 함수인가"를 맞춰, 동시에 도는 작업이 섞여도 부른 관계가 틀어지지 않는다.
// - 고친 코드가 문법에 맞지 않으면 원래 코드를 그대로 쓴다.
// - 함수를 글자로 바꾸면(fn.toString()) 붙인 것을 뺀 원래 코드가 나온다. 그 글자를 다른 곳(브라우저 · 작업자 스레드 · DB)에서 실행하는 앱이 있기 때문이다.
//
//   WATCHING_METHODS         비워 두면 내 코드를 스스로 찾는다. 파일(lib/*,src/order.js) 이나 함수(OrderRepo.*,placeOrder) 로 직접 정할 수도 있다. 0 이면 끈다
//   WATCHING_METHODS_IGNORE  뺄 것. 파일(lib/util/*) 이나 함수(OrderRepo.create) 이름
const path = require('node:path');
const Module = require('node:module');

const MAX_FILE = 512 * 1024; // 이보다 큰 파일은 번들로 보고 건드리지 않는다
const FN = { FunctionDeclaration: 1, FunctionExpression: 1, ArrowFunctionExpression: 1 };
const LOOP = { ForStatement: 1, ForInStatement: 1, ForOfStatement: 1, WhileStatement: 1, DoWhileStatement: 1 };

// 붙이는 코드의 앞뒤 표시. 이 사이를 지우면 원래 코드와 글자 하나까지 같다
const OPEN = '/*<w*/', SHUT = '/*w>*/';
const strip = (s) => (s.includes(OPEN) ? s.replace(/\/\*<w\*\/.*?\/\*w>\*\//gs, '') : s);

const globs = (v) => String(v || '').split(/[,;\s]+/).filter(Boolean).map((p) => new RegExp('^' + p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*+/g, '.*') + '$'));

function createMethods({ tracer, cwd = process.cwd(), only = '', ignore = '', debug = false }) {
  let acorn = null;
  const root = cwd.replace(/\\/g, '/').replace(/\/$/, '') + '/';
  // 빼는 것은 에이전트의 파일뿐이다. 폴더째 빼면, 에이전트를 앱과 같은 폴더에 둔 경우 앱의 함수가 하나도 나오지 않는다
  const own = new Set(['auto.js', 'tracer.js', 'methods.js', 'mq.js', 'vendor/acorn.js', 'server-agent.js', 'db-agent.js', 'snmp-agent.js'].map((f) => path.join(__dirname, f).replace(/\\/g, '/').toLowerCase()));
  const parts = String(only || '').split(/[,;\s]+/).filter(Boolean), isFile = (p) => /[\\/]|\.[cm]?[jt]s$|^\*+$/.test(p);
  const want = globs(parts.filter(isFile).join()), wantFn = globs(parts.filter((p) => !isFile(p)).join());
  const skip = globs(ignore);
  const stat = { files: 0, functions: 0, failed: 0 };

  const rel = (file) => { const f = file.replace(/\\/g, '/'); return f.toLowerCase().startsWith(root.toLowerCase()) ? f.slice(root.length) : f; };
  function mine(file) {
    const f = String(file).replace(/\\/g, '/');
    if (f.includes('/node_modules/') || own.has(f.toLowerCase()) || f.startsWith('node:')) return false;
    const r = rel(f);
    if (skip.some((g) => g.test(r))) return false;
    return wantFn.length > 0 || !want.length || want.some((g) => g.test(r));
  }

  // 함수의 이름: 선언한 이름, 넣어 둔 변수 · 속성 이름, 클래스 안이면 클래스.함수
  const keyOf = (k, computed) => (computed ? '' : k.type === 'Identifier' ? k.name : k.type === 'PrivateIdentifier' ? '#' + k.name : k.type === 'Literal' ? String(k.value) : '');
  function memberName(m, file) {
    const out = [];
    for (let n = m; n; n = n.object) {
      if (n.type === 'MemberExpression') out.unshift(keyOf(n.property, n.computed) || '?');
      else { out.unshift(n.type === 'Identifier' ? n.name : n.type === 'ThisExpression' ? 'this' : '?'); break; }
    }
    const s = out.filter((x) => x !== 'prototype');
    if (s[0] === 'module' && s[1] === 'exports') s.splice(0, 2, ...(s.length > 2 ? [] : [path.basename(file).replace(/\.\w+$/, '')]));
    else if (s[0] === 'exports' || s[0] === 'this') s.shift();
    return s.join('.');
  }
  // app.post('/orders', async (req, res) => …) 처럼 이름 없이 넘긴 함수는 부른 모양으로 이름을 짓는다
  function callName(call) {
    const c = call.callee;
    const n = c.type === 'MemberExpression' ? memberName(c, '') : c.type === 'Identifier' ? c.name : '';
    const a = call.arguments[0];
    const first = a && a.type === 'Literal' && typeof a.value === 'string' ? `("${a.value.slice(0, 60)}")` : '';
    return n ? n + first : '';
  }

  function transform(code, file, sourceType) {
    if (!acorn) acorn = require('./vendor/acorn');
    const opt = { ecmaVersion: 'latest', sourceType, allowHashBang: true, locations: false };
    if (sourceType === 'script') { opt.allowReturnOutsideFunction = true; opt.allowAwaitOutsideFunction = false; }
    const ast = acorn.parse(code, opt);
    const lines = [0];
    for (let i = code.indexOf('\n'); i >= 0; i = code.indexOf('\n', i + 1)) lines.push(i + 1);
    const lineAt = (pos) => { let a = 0, b = lines.length - 1; while (a < b) { const m = (a + b + 1) >> 1; if (lines[m] <= pos) a = m; else b = m - 1; } return a + 1; };
    const src = rel(file);
    const starts = [], ends = []; // [자리, 차례, 글자]
    let order = 0;
    const put = (list, pos, text) => list.push([pos, order++, text]);
    const defs = [];

    // 이 함수 안에서(안쪽 함수까지) 무언가를 부르거나 되풀이하는가. 하는 일이 없는 함수는 재지 않는다
    const works = (node) => {
      let hit = false;
      const go = (n) => {
        if (hit || !n || typeof n !== 'object') return;
        if (Array.isArray(n)) { for (const x of n) go(x); return; }
        if (typeof n.type !== 'string') return;
        if (n.type === 'CallExpression' || n.type === 'NewExpression' || n.type === 'TaggedTemplateExpression' || n.type === 'AwaitExpression' || LOOP[n.type]) { hit = true; return; }
        for (const k in n) if (k !== 'type' && k !== 'start' && k !== 'end') { const v = n[k]; if (v && typeof v === 'object') go(v); }
      };
      go(node.body);
      return hit;
    };

    // ctx: { w: 이 안에서 쓸 변수 이름 (없으면 null), own: 이 함수 자신을 재고 있는가 }
    function fn(node, name, ctx, viaCall) {
      let inner = { w: ctx.w, own: false };
      const quiet = viaCall && (/(^|\.)use$/.test(name) || node.params.some((p) => p.type === 'Identifier' && p.name === 'next')); // 미들웨어는 줄만 늘린다
      const record = !node.generator && works(node) && name && (!wantFn.length || want.some((g) => g.test(rel(file))) || wantFn.some((g) => g.test(name))) && !quiet && (!viaCall || node.async || !ctx.w) && !skip.some((g) => g.test(name));
      const block = node.body.type === 'BlockStatement';
      let head = '', tail = '';
      if (record) {
        const id = defs.length;
        const w = `$w${id}`;
        defs.push({ name: name.slice(0, 200), src: `${src}:${lineAt(node.start)}`, file: src });
        head = `const ${w}=__wf(__WB+${id});try{`;
        tail = `finally{${w}.e()}`;
        inner = { w, own: true };
      }
      if (head) {
        if (block) {
          const b = node.body.body;
          let at = node.body.start + 1, semi = '';
          for (const s of b) { if (s.type === 'ExpressionStatement' && s.directive !== undefined) { at = s.end; semi = ';'; } else break; }
          put(starts, at, semi + head);
          put(ends, node.body.end - 1, `;${inner.w}.v()}${tail}`);
        } else {
          const arrow = code.lastIndexOf('=>', node.body.start - 1) + 2;
          put(starts, arrow, `{${head}return ${inner.w}.v((`);
          put(ends, node.end, `))}${tail}}`);
        }
      }
      for (const p of node.params) walk(p, ctx, null);
      if (block) for (const s of node.body.body) walk(s, inner, node.body); else walk(node.body, inner, node);
    }

    function walk(node, ctx, parent) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const n of node) walk(n, ctx, parent); return; }
      if (typeof node.type !== 'string') return;
      if (FN[node.type]) return fn(node, (node.id && node.id.name) || '', ctx, false);
      const w = ctx.own ? ctx.w : null;
      switch (node.type) {
        case 'ClassDeclaration': case 'ClassExpression': {
          const cname = (node.id && node.id.name) || (parent && parent.type === 'VariableDeclarator' && parent.id.name) || path.basename(file).replace(/\.\w+$/, '');
          walk(node.superClass, ctx, node);
          for (const m of node.body.body) {
            const at = { w: ctx.w, own: false };
            if (m.computed) walk(m.key, ctx, m);
            if (m.type === 'MethodDefinition') {
              const k = keyOf(m.key, m.computed);
              if (m.kind === 'method' && k) fn(m.value, `${cname}.${k}`, { w: null, own: false }, false);
              else walk(m.value.body, { w: null, own: false }, m.value);
            } else if (m.type === 'PropertyDefinition') {
              if (m.value && FN[m.value.type]) fn(m.value, `${cname}.${keyOf(m.key, m.computed) || '?'}`, { w: null, own: false }, false);
              else walk(m.value, at, m);
            } else if (m.type === 'StaticBlock') walk(m.body, at, m);
          }
          return;
        }
        case 'VariableDeclarator':
          if (node.init && FN[node.init.type]) { walk(node.id, ctx, node); return fn(node.init, (node.init.id && node.init.id.name) || (node.id.type === 'Identifier' ? node.id.name : ''), ctx, false); }
          break;
        case 'AssignmentExpression':
          if (FN[node.right.type]) { walk(node.left, ctx, node); return fn(node.right, (node.right.id && node.right.id.name) || (node.left.type === 'Identifier' ? node.left.name : node.left.type === 'MemberExpression' ? memberName(node.left, file) : ''), ctx, false); }
          break;
        case 'Property':
          if (node.value && FN[node.value.type]) { if (node.computed) walk(node.key, ctx, node); return node.kind === 'init' ? fn(node.value, keyOf(node.key, node.computed), ctx, false) : walk(node.value.body, { w: null, own: false }, node.value); }
          break;
        case 'ExportDefaultDeclaration':
          if (FN[node.declaration.type]) return fn(node.declaration, (node.declaration.id && node.declaration.id.name) || path.basename(file).replace(/\.\w+$/, ''), ctx, false);
          break;
        case 'CallExpression': case 'NewExpression':
          walk(node.callee, ctx, node);
          for (const a of node.arguments) { if (FN[a.type] && !(a.id && a.id.name)) fn(a, node.type === 'NewExpression' ? '' : callName(node), ctx, true); else walk(a, ctx, node); }
          return;
        case 'AwaitExpression':
          if (w) {
            put(starts, node.start, `${w}.r(`); put(ends, node.end, ')');
            put(starts, node.argument.start, `${w}.s((`); put(ends, node.argument.end, '))');
          }
          return walk(node.argument, ctx, node);
        case 'ReturnStatement':
          if (w) {
            if (node.argument) { put(starts, node.argument.start, `${w}.v((`); put(ends, node.argument.end, '))'); }
            else put(starts, node.start + 6, ` void ${w}.v()`);
          }
          return walk(node.argument, ctx, node);
        case 'CatchClause':
          if (w) put(starts, node.body.start + 1, `${w}.c(${node.param && node.param.type === 'Identifier' ? node.param.name : ''});`);
          break;
        case 'TryStatement':
          if (w && node.finalizer) put(starts, node.finalizer.start + 1, `${w}.c();`);
          break;
        case 'ForOfStatement':
          if (w && node.await && node.body.type === 'BlockStatement') put(starts, node.body.start + 1, `${w}.c();`);
          break;
      }
      for (const k in node) if (k !== 'type' && k !== 'start' && k !== 'end' && k !== 'parent') { const v = node[k]; if (v && typeof v === 'object') walk(v, ctx, node); }
    }
    for (const s of ast.body) walk(s, { w: null, own: false }, ast);
    if (!defs.length) return null;

    // 같은 자리에서는 닫는 것을 먼저(안쪽부터), 여는 것을 나중에(바깥부터) 넣는다
    const base = tracer.defineFunctions(defs);
    const all = [...ends.map((e) => [e[0], 0, -e[1], e[2]]), ...starts.map((s) => [s[0], 1, s[1], s[2]])].sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    let out = '', from = 0;
    for (let i = 0; i < all.length;) {
      const pos = all[i][0];
      let text = '';
      for (; i < all.length && all[i][0] === pos; i++) text += all[i][3];
      out += code.slice(from, pos) + OPEN + text + SHUT;
      from = pos;
    }
    out += code.slice(from);
    return { code: out.replace(/__WB\+(\d+)/g, (_, i) => String(base + Number(i))), count: defs.length };
  }

  function instrument(code, file, sourceType) {
    if (typeof code !== 'string' || !code || code.length > MAX_FILE || !mine(file)) return code;
    if (code.length > 5000 && code.length / (code.split('\n').length || 1) > 400) return code; // 압축된 번들
    if (code.includes('__wf(')) return code;
    try {
      const r = transform(code, file, sourceType);
      if (!r) return code;
      if (sourceType === 'module') acorn.parse(r.code, { ecmaVersion: 'latest', sourceType, allowHashBang: true });
      else new (require('node:vm').Script)(`(function(exports,require,module,__filename,__dirname){${r.code.replace(/^#!.*/, '')}\n})`, { filename: file });
      stat.files++; stat.functions += r.count;
      return r.code;
    } catch (e) {
      stat.failed++;
      if (debug) process.stderr.write(`[watching] 함수 흐름을 재지 못하는 파일(원래대로 실행): ${rel(file)} — ${e.message}\n`);
      return code;
    }
  }

  function install() {
    Object.defineProperty(globalThis, '__wf', { value: tracer.enterFunction, enumerable: false });
    const shown = Function.prototype.toString = new Proxy(Function.prototype.toString, { apply: (to, self, args) => strip(Reflect.apply(to, self === shown ? to : self, args)) });
    const compile = Module.prototype._compile;
    Module.prototype._compile = function (content, filename, format) {
      const c = format === 'module' ? content : instrument(typeof content === 'string' ? content : content && String(content), filename, 'script');
      return compile.call(this, c, filename, format);
    };
    // import 로 읽는 모듈: Node.js 22.15 · 23.5 부터 있는 정식 연결 지점을 쓴다
    if (typeof Module.registerHooks === 'function') {
      Module.registerHooks({
        load(url, context, next) {
          const r = next(url, context);
          if (!r || r.format !== 'module' || r.source == null || !url.startsWith('file:')) return r;
          const text = typeof r.source === 'string' ? r.source : Buffer.from(r.source.buffer || r.source, r.source.byteOffset || 0, r.source.byteLength).toString('utf8');
          const out = instrument(text, require('node:url').fileURLToPath(url), 'module');
          return out === text ? r : { ...r, source: out };
        },
      });
    }
  }
  return { install, instrument, mine, strip, stat };
}

module.exports = { createMethods };
