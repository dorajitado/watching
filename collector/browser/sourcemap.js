// 소스맵: 압축(minify)된 스크립트의 "몇 번째 줄 몇 번째 글자"를 원래 파일의 줄로 되돌린다.
//
// 배포할 때 만들어지는 .map 파일을 수집 서버에 올려 두면, 브라우저에서 난 에러의 스택을
// 화면에 보여 줄 때 원래 파일 이름 · 줄 번호 · 함수 이름 · 그 줄의 코드로 바꿔 준다.
// 소스맵에는 원본 코드가 들어 있으므로 올리기는 프로젝트 키나 관리자 계정으로만, 보기는 로그인한 사람만 할 수 있다.
const MAX_SIZE = 30 * 1024 * 1024;
const MAX_PER_APP = 300;

// ---------- 소스맵(v3) 읽기 ----------
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64V = new Int8Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64V[B64.charCodeAt(i)] = i;

// "mappings" 문자열 -> 줄마다 [압축 파일의 글자 위치, 원본 번호, 원본 줄, 원본 글자, 이름 번호] 목록
function decodeMappings(str) {
  const lines = [[]];
  let line = lines[0];
  let genCol = 0, src = 0, oLine = 0, oCol = 0, name = 0;
  let seg = [];
  let value = 0, shift = 0;
  const flush = () => {
    if (!seg.length) return;
    genCol += seg[0];
    if (seg.length >= 4) {
      src += seg[1]; oLine += seg[2]; oCol += seg[3];
      if (seg.length >= 5) { name += seg[4]; line.push([genCol, src, oLine, oCol, name]); } else line.push([genCol, src, oLine, oCol, -1]);
    }
    seg = [];
  };
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c === 44) flush(); // ,
    else if (c === 59) { flush(); line = []; lines.push(line); genCol = 0; } // ;
    else {
      const d = c < 128 ? B64V[c] : -1;
      if (d < 0) throw new Error('mappings 에 알 수 없는 글자가 있습니다');
      value += (d & 31) << shift;
      if (d & 32) shift += 5;
      else { seg.push(value & 1 ? -(value >>> 1) : value >>> 1); value = 0; shift = 0; }
    }
  }
  flush();
  return lines;
}

// 원본 파일 이름을 읽기 좋게: webpack://앱이름/./src/a.js -> src/a.js
const cleanSource = (root, s) => {
  let p = String(s || '');
  if (root && !/^([a-z]+:)?\/\//i.test(p) && !p.startsWith('/')) p = String(root).replace(/\/?$/, '/') + p;
  return p.replace(/^webpack:\/\/[^/]*\//, '').replace(/^(\.\.?\/)+/, '').replace(/\?.*$/, '').slice(0, 300) || '(이름 없음)';
};

function parse(text) {
  const m = JSON.parse(text);
  if (m.sections) throw new Error('여러 개를 묶은 소스맵(sections)은 지원하지 않습니다');
  if (Number(m.version) !== 3 || typeof m.mappings !== 'string' || !Array.isArray(m.sources)) throw new Error('소스맵(version 3) 형식이 아닙니다');
  return { lines: decodeMappings(m.mappings), sources: m.sources.map((s) => cleanSource(m.sourceRoot, s)), names: Array.isArray(m.names) ? m.names : [], contents: Array.isArray(m.sourcesContent) ? m.sourcesContent : [] };
}

// 압축 파일의 (줄, 글자) -> 원본 위치. 줄 · 글자는 스택에 적힌 그대로 1부터 센다.
function lookup(p, line, col) {
  const segs = p.lines[line - 1];
  if (!segs || !segs.length) return null;
  const c = col - 1;
  let lo = 0, hi = segs.length - 1, at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid][0] <= c) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (at < 0) return null;
  const s = segs[at];
  return { src: s[1], file: p.sources[s[1]] || '(이름 없음)', line: s[2] + 1, col: s[3] + 1, name: s[4] >= 0 ? String(p.names[s[4]] || '') : '' };
}

// 그 줄 앞뒤의 원본 코드 몇 줄
function snippet(p, o, around = 3) {
  const text = p.contents[o.src];
  if (typeof text !== 'string') return null;
  const all = text.split(/\r?\n/);
  if (o.line > all.length) return null;
  const from = Math.max(1, o.line - around), to = Math.min(all.length, o.line + around);
  const out = [];
  for (let n = from; n <= to; n++) out.push([n, all[n - 1].slice(0, 300), n === o.line]);
  return out;
}

// 그 줄을 감싼 함수의 이름을 원본 코드에서 찾아본다 (부른 쪽 정보가 없을 때의 차선책)
function enclosing(p, o) {
  const text = p.contents[o.src];
  if (typeof text !== 'string') return '';
  const all = text.split(/\r?\n/);
  for (let n = Math.min(all.length, o.line); n >= Math.max(1, o.line - 80); n--) {
    const m = /\bfunction\s*\*?\s*([\w$]+)\s*\(|([\w$]+)\s*[:=]\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)|^\s*(?:static\s+)?(?:async\s+)?(?!if\b|for\b|while\b|switch\b|catch\b|return\b)([\w$]+)\s*\([^)]*\)\s*\{/.exec(all[n - 1].slice(0, 300));
    if (m) return m[1] || m[2] || m[3] || '';
  }
  return '';
}

// 스택 한 줄 -> { fn, url, line, col }.  크롬: "at fn (주소:줄:글자)" · 파이어폭스/사파리: "fn@주소:줄:글자"
function parseFrame(text) {
  const m = /((?:https?|file|webpack-internal|blob:https?):\/\/[^\s()]+?):(\d+):(\d+)\)?\s*$/.exec(text);
  if (!m) return null;
  const head = text.slice(0, m.index);
  const fn = (/^\s*at\s+(?:async\s+)?(.*?)\s*\(?$/.exec(head) || /^\s*(.*?)@$/.exec(head) || [])[1] || '';
  return { fn: fn.replace(/^new\s+/, '').slice(0, 120), url: m[1], line: Number(m[2]), col: Number(m[3]) };
}
const pathOf = (url) => { try { return new URL(url).pathname; } catch { return String(url).split(/[?#]/)[0]; } };

module.exports = function createSourcemaps({ storage }) {
  const cache = new Map(); // 올린 소스맵 번호 -> 읽어 둔 내용 (최근에 쓴 것부터, 모두 합쳐 원본 크기 64MB 까지)
  const CACHE_BYTES = 64 * 1024 * 1024; const sizes = new Map(); let held = 0;
  const forget = (id) => { held -= sizes.get(id) || 0; sizes.delete(id); cache.delete(id); };
  const load = (id) => {
    if (cache.has(id)) { const v = cache.get(id); cache.delete(id); cache.set(id, v); return v; }
    const row = storage.smGet(id);
    if (!row) return null;
    let p = null;
    try { p = parse(row.json); } catch { p = null; }
    cache.set(id, p); sizes.set(id, row.json.length); held += row.json.length;
    while (cache.size > 1 && (held > CACHE_BYTES || cache.size > 200)) forget(cache.keys().next().value);
    return p;
  };
  const known = new Map(); // 앱 -> 올린 소스맵 목록 (자주 묻기 때문에 기억해 둔다)
  const listOf = (app) => {
    if (!known.has(app)) known.set(app, storage.smList(app));
    return known.get(app);
  };

  // 저장. 돌려주는 값: { ok, error?, id?, sources? }
  function put(app, rel, file, text) {
    app = String(app || '').trim(); rel = String(rel || '').trim().slice(0, 40);
    file = String(file || '').trim().split(/[?#]/)[0].slice(0, 300);
    if (!/^[\w.\- \u3131-\uD79D]{1,40}$/.test(app)) return { ok: false, error: '사이트 이름이 올바르지 않습니다' };
    if (!file) return { ok: false, error: '스크립트 주소를 넣어 주세요 (예: /static/app.min.js)' };
    if (/^https?:\/\//i.test(file)) file = pathOf(file);
    if (!file.startsWith('/')) file = '/' + file;
    if (!text || text.length > MAX_SIZE) return { ok: false, error: text ? '파일이 너무 큽니다 (30MB까지)' : '내용이 비어 있습니다' };
    let p;
    try { p = parse(text); } catch (e) { return { ok: false, error: '소스맵을 읽지 못했습니다: ' + (e instanceof SyntaxError ? 'JSON 형식이 아닙니다' : e.message) }; }
    const mine = listOf(app);
    if (mine.length >= MAX_PER_APP && !mine.some((m) => m.rel === rel && m.file === file)) return { ok: false, error: `소스맵은 사이트마다 ${MAX_PER_APP}개까지 올릴 수 있습니다. 오래된 것을 지워 주세요` };
    const id = storage.smPut(app, rel, file, text, p.sources.length, p.contents.some((c) => typeof c === 'string'));
    known.delete(app);
    forget(id);
    return { ok: true, id, sources: p.sources.length, hasCode: p.contents.some((c) => typeof c === 'string') };
  }
  function remove(id) {
    const row = storage.smGet(id);
    if (!row) return false;
    storage.smDelete(id);
    known.delete(row.app);
    forget(id);
    return true;
  }
  // 사이트를 지웠을 때: 목록도 다시 읽는다
  function drop(app) { for (const m of known.get(app) || []) forget(m.id); known.delete(app); }

  // 이 스크립트(주소)에 맞는 소스맵: 같은 배포 버전이 먼저, 없으면 가장 최근에 올린 것
  function pick(app, rel, url) {
    const path = pathOf(url);
    const fits = listOf(app).filter((m) => m.file === path || path.endsWith(m.file));
    if (!fits.length) return null;
    const exact = rel && fits.find((m) => m.rel === rel);
    return exact ? { ...exact, exact: true } : { ...fits[0], exact: !rel && !fits[0].rel };
  }

  // 스택 전체를 원래 위치로. 올린 소스맵이 하나도 맞지 않으면 null.
  function resolve(app, rel, stack) {
    if (!stack || !listOf(app).length) return null;
    const frames = [];
    let mapped = 0, codeShown = false, usedRel = null, exact = true;
    for (const raw of String(stack).split('\n').slice(0, 30)) {
      const f = parseFrame(raw);
      if (!f) continue;
      const frame = { fn: f.fn, file: pathOf(f.url), line: f.line, col: f.col };
      const m = pick(app, rel, f.url);
      const p = m && load(m.id);
      const o = p && lookup(p, f.line, f.col);
      if (o) {
        mapped++;
        usedRel = m.rel; if (!m.exact) exact = false;
        frame.o = { file: o.file, line: o.line, col: o.col, name: o.name };
        frame.guess = enclosing(p, o);
        // 코드는 맨 위(에러가 난 곳) 한 군데만 싣는다
        if (!codeShown) { const code = snippet(p, o); if (code) { frame.code = code; codeShown = true; } }
      }
      frames.push(frame);
    }
    // 압축된 함수 이름 대신 원래 이름: 그 함수를 부른 자리(바로 아래 프레임)에 적힌 이름이 원래 함수 이름이다
    frames.forEach((f, i) => { const caller = frames[i + 1]; f.ofn = (caller && caller.o && caller.o.name) || f.guess || ''; delete f.guess; });
    return mapped ? { frames, mapped, rel: usedRel, exact } : null;
  }

  // 에러 기록 하나를 풀기: 스택이 없으면 "난 곳(파일 · 줄 · 글자)" 한 군데만 푼다
  const resolveError = (app, d) => {
    if (!d) return null;
    const stack = d.stack || (d.src && d.line ? `at http://x${String(d.src).startsWith('/') ? '' : '/'}${d.src}:${d.line}:${d.col || 1}` : '');
    return resolve(app, d.rel || '', stack);
  };
  return { drop, put, remove, resolve, resolveError, list: (app) => listOf(app), has: (app) => listOf(app).length > 0, MAX_SIZE };
};
module.exports.parse = parse;
module.exports.lookup = lookup;
module.exports.parseFrame = parseFrame;
