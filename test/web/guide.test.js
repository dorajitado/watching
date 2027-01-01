// 사용자 가이드(web/guide/*.md): 글이 실제 화면과 어긋나면 여기서 걸린다.
//   메뉴 이름 · 단추 이름 · 링크 · 사진 · 기준값을 코드와 견준다. 화면을 더하거나 이름을 바꾸면 가이드도 함께 고쳐야 통과한다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '../..'), WEB = path.join(ROOT, 'web'), DIR = path.join(WEB, 'guide');
const G = require(path.join(WEB, 'views/guide/guide-md.js'));
const M = require(path.join(WEB, 'menu.js'));
const { DEFAULT_RULES } = require(path.join(ROOT, 'collector/alert/rules.js'));
const docs = Object.fromEntries(G.IDS.map((id) => [id, fs.readFileSync(path.join(DIR, id + '.md'), 'utf8')]));
const noCode = (s) => s.replace(/^[ ]*```[\s\S]*?^[ ]*```/gm, '').replace(/`[^`\n]+`/g, '');
const every = (re) => G.IDS.flatMap((id) => [...noCode(docs[id]).matchAll(re)].map((m) => [id, ...m.slice(1)]));
const anchors = every(/^#{1,3}\s.*\{#([\w-]+)\}\s*$/gm).map((x) => x[1]);
const files = (dir, re) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? files(path.join(dir, f.name), re) : re.test(f.name) ? [path.join(dir, f.name)] : []));

test('차례에 적힌 장과 파일이 같다. 장의 주소는 파일 이름이다 (다르면 "다음 장"이 첫 장으로 간다)', () => {
  assert.deepStrictEqual(fs.readdirSync(DIR).filter((f) => f.endsWith('.md')).sort(), G.IDS.map((i) => i + '.md').sort());
  for (const id of G.IDS) assert.match(docs[id], new RegExp(`^# .+ \\{#${id}\\}\\n`), id);
});

test('자리의 주소가 겹치지 않고, 모든 화면에 설명이 있다', () => {
  const dup = anchors.filter((a, i) => anchors.indexOf(a) !== i);
  assert.deepStrictEqual(dup, [], '겹친 주소');
  const pages = [...Object.entries(M.MENUS).flatMap(([k, l]) => l.map(([p]) => `${k}-${p}`)), ...M.ADMIN_MENU.map(([k]) => k), ...M.PAGES.map(([k]) => k).filter((k) => k !== 'guide'), 'wall'];
  assert.deepStrictEqual(pages.filter((p) => !anchors.includes(p)), [], '"사용법" 단추가 갈 곳이 없는 화면');
});

test('{메뉴} 는 실제 메뉴이고, [글](#자리) 는 있는 자리다', () => {
  assert.deepStrictEqual(every(/\{([a-z]+(?:\.[a-z]+)?)\}/g).filter(([, k]) => !G.screen(k)), []);
  assert.deepStrictEqual(every(/\]\(#([\w-]+)\)/g).filter(([, a]) => !anchors.includes(a)), []);
});

test('「단추 이름」은 모두 화면에 있는 말이다', () => {
  const src = [...files(WEB, /\.(js|html)$/).filter((f) => !f.includes(path.join('views', 'guide'))), ...files(path.join(ROOT, 'collector/templates'), /\.json$/)].map((f) => fs.readFileSync(f, 'utf8')).join('\n').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  const lost = every(/「([^」]+)」/g).filter(([, t]) => !src.includes(t) && !src.replace(/<[^>]+>/g, '').includes(t));
  assert.deepStrictEqual(lost, []);
});

test('사진이 모두 있고, 적힌 크기가 맞고, 쓰지 않는 사진이 없다', () => {
  const used = every(/^!\[[^\]]+\]\(([\w.-]+)(?: (\d+)x(\d+))?\)$/gm);
  assert.ok(used.length >= 40, `사진 ${used.length}장`);
  for (const [id, f, w, h] of used) {
    const b = fs.readFileSync(path.join(DIR, 'img', f)); // 없으면 여기서 실패한다
    assert.strictEqual(b.toString('latin1', 8, 12), 'WEBP', f);
    const k = b.toString('latin1', 12, 16);
    const size = k === 'VP8X' ? [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1] : k === 'VP8 ' ? [b.readUInt16LE(26) & 16383, b.readUInt16LE(28) & 16383] : [(b.readUInt32LE(21) & 16383) + 1, ((b.readUInt32LE(21) >> 14) & 16383) + 1];
    assert.deepStrictEqual([Number(w), Number(h)], size, `${id}: ${f} 의 크기 (적지 않으면 글이 밀린다)`);
  }
  assert.deepStrictEqual(fs.readdirSync(path.join(DIR, 'img')).filter((f) => !used.some((u) => u[1] === f)), [], '쓰지 않는 사진');
});

test('처음 기준값 표가 실제 기본값과 같다', () => {
  const R = DEFAULT_RULES, t = docs.alerts.split('{#defaults}')[1].split('\n## ')[0];
  const row = (a, b) => { const l = t.split('\n').find((x) => x.startsWith(`| ${a} | ${b}`)); assert.ok(l, `${a} · ${b} 줄이 없다`); return l.split('|').map((x) => x.trim()); };
  const num = (s) => Number(s.replace(/[^\d.]/g, ''));
  const secs = (s) => (s === '바로' ? 0 : num(s));
  for (const [a, b, r] of [['서버', 'CPU', R.server.cpu], ['서버', '메모리', R.server.mem], ['서버', '디스크', R.server.disk], ['서버', 'GPU 메모리', R.server.gpuMem], ['서버', 'GPU 온도', R.server.gpuTemp],
    ['애플리케이션', '에러율', R.app.errRate], ['애플리케이션', '평균 응답', R.app.slow], ['애플리케이션', '처리 중', R.app.active],
    ['데이터베이스', '접속 수', R.db.conn], ['데이터베이스', '락', R.db.lock], ['데이터베이스', '저장 공간', R.db.space], ['데이터베이스', '복제', R.db.repl],
    ['브라우저', '화면 에러', R.web.jsErr], ['브라우저', '페이지', R.web.load], ['브라우저', '서버 호출', R.web.ajaxFail], ['URL', '잇달아', R.url.fail], ['에이전트가 보내는 대상', '데이터', R.silent]]) {
    const c = row(a, b);
    assert.strictEqual(num(c[3]), r.value, `${a} ${b} 기준값`);
    assert.strictEqual(secs(c[4]), r.for || 0, `${a} ${b} 지속 시간`);
    assert.ok(r.on, `${a} ${b} 는 처음부터 켜져 있다고 적었다`);
  }
  assert.strictEqual(num(row('게임', '프레임')[3]), R.game.fps.value);
  assert.ok(!R.server.gpu.on && t.includes(`GPU 사용률(${R.server.gpu.value}%)`));
});

test('미들웨어 표에 모든 제품이 있고 처음 기준이 템플릿과 같다', () => {
  const t = docs.mw.split('{#mw-dash}')[1].split('\n## ')[0].replace(/,(?=\d{3})/g, '');
  for (const f of files(path.join(ROOT, 'collector/templates'), /\.json$/)) {
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!(d.alerts || []).length) continue;
    const l = t.split('\n').find((x) => x.startsWith(`| ${d.name.replace(' 컨테이너', '')} |`));
    assert.ok(l, d.name + ' 줄이 없다');
    for (const a of d.alerts) if (a.limit >= 10) assert.ok(l.includes(String(a.limit)), `${d.name}: ${a.title} ${a.limit}`);
  }
});

test('글을 HTML 로 바꾼 것에 바꾸다 만 표시가 없고, 꺾쇠는 그대로 글자로 나온다', () => {
  for (const id of G.IDS) {
    const h = G.html(docs[id]).replace(/<pre>[\s\S]*?<\/pre>/g, '').replace(/<code>[\s\S]*?<\/code>/g, '');
    assert.doesNotMatch(h, /\*\*|「|\{[a-z.]+\}|\]\(#|!\[/, id);
    assert.strictEqual((h.match(/<ol[ >]|<ul>/g) || []).length, (h.match(/<\/ol>|<\/ul>/g) || []).length, id);
  }
  assert.strictEqual(G.html('a <b onclick="x">'), '<p>a &lt;b onclick=&quot;x&quot;&gt;</p>');
  assert.match(G.html('1. 하나\n   ```\n   명령 <키>\n   ```\n2. 둘'), /^<ol><li>하나<div class="gcode">.*<pre>명령 &lt;키&gt;<\/pre><\/div><\/li><li>둘<\/li><\/ol>$/);
  assert.match(G.html('| a | b |\n|---|---|\n| 1 \\| 2 | `x` |'), /<td>1 \| 2<\/td><td><code>x<\/code><\/td>/);
});

test('표나 사진으로 끊긴 순서는 이어진 번호로 나온다', () => {
  assert.match(G.html('1. 하나\n\n| a |\n|---|\n| b |\n\n2. 둘'), /<ol start="2"><li>둘/);
});

test('찾기와 AI 가 읽는 글에 표의 세로줄과 명령 칸의 기호가 남지 않는다', () => {
  for (const id of G.IDS) for (const s of G.sections(docs[id], id)) { assert.doesNotMatch(s.text, /^\||```/m, `${id}: ${s.title}`); }
  assert.strictEqual(G.plain('| 칸 | 뜻 |\n|---|---|\n| `a` | 하나 |'), '칸 · 뜻\na · 하나');
});

test('비밀 값이 글에 들어 있지 않다', () => {
  for (const id of G.IDS) assert.doesNotMatch(docs[id], /w[kb]_[0-9a-f]{8,}/, id);
});
