// Java 에이전트의 SQL 값 가리기: Node.js 에이전트와 같은 결과를 내는지 견준다. JDK 가 없으면 건너뛴다.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ROOT } = require('../helper');
const { shape, PG, MY, MS, ORA, T } = require('../fixtures/sql-cases');

const skip = !(spawnSync('javac', ['-version']).status === 0) && 'JDK 가 없습니다';
const JAR = path.join(ROOT, 'agent', 'java', 'watching-agent.jar');
const nameOf = (o) => (o === MY ? 'MY' : o === MS ? 'MS' : o === ORA ? 'ORA' : 'PG');
const inNode = (o, sql) => (typeof o === 'function' ? o(sql) : shape(sql, o));
function inJava(list) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-shape-'));
  try {
    const c = spawnSync('javac', ['-encoding', 'UTF-8', '-cp', JAR, '-d', out, path.join(__dirname, '..', 'fixtures', 'java', 'ShapeMain.java')], { encoding: 'utf8' });
    assert.equal(c.status, 0, c.stderr);
    const r = spawnSync('java', ['-cp', out + path.delimiter + JAR, 'ShapeMain'], { input: list.map(([o, q]) => `${nameOf(o)}\t${Buffer.from(q).toString('base64')}\n`).join(''), encoding: 'utf8', maxBuffer: 1e8 });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim().split('\n').map((l) => Buffer.from(l.trim(), 'base64').toString('utf8'));
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
}

test('정해 둔 문장: 기대한 모양이 나오고 값이 새지 않는다', { skip }, () => {
  inJava(T).forEach((got, i) => {
    const [o, sql, want, never] = T[i];
    if (want != null) assert.equal(got, want, sql);
    for (const w of never || []) assert.ok(!got.includes(w), `${sql} → ${got} 에 "${w}" 가 남았다`);
  });
});

test('무작위로 만든 문장 2만 개: Node.js 에이전트와 결과가 같다', { skip }, () => {
  let seed = 20260101;
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
  const W = ["'", "''", "\\'", '\\', '\\\\', '"', '""', '`', '$$', '$a1$', '$1', '--', '-- ', '#', '/*', '*/', '/*+ ', '[', ']', "E'", "N'", "x'", "U&'", "q'[", "]'", "nq'!", "!'", ':1', ':name', ' 12', '0x1F', '1.5e3', '1_000', 'a1', '_', ' ', '\n', '\t', '비밀', ' = ', ',', 'SELECT', '(', ')', '\u3000', '.5'];
  const list = Array.from({ length: 20000 }, () => [[PG, MY, MS, ORA][rnd(4)], Array.from({ length: 1 + rnd(14) }, () => W[rnd(W.length)]).join('')]);
  const bad = [];
  inJava(list).forEach((got, i) => { const want = inNode(...list[i]); if (got !== want) bad.push({ how: nameOf(list[i][0]), sql: list[i][1], node: want, java: got }); });
  assert.equal(bad.length, 0, JSON.stringify(bad.slice(0, 5), null, 1));
});
