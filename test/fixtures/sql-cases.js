// SQL 값 가리기의 시험 문장. Node.js 에이전트와 Java 에이전트가 함께 쓴다 (두 결과가 같아야 한다).
const fs = require('node:fs');
const path = require('node:path');
const AUTO = path.join(__dirname, '..', '..', 'agent', 'node', 'auto.js');
// auto.js 는 --require 로 붙이는 파일이라 내보내는 것이 없다. SQL 값 가리기 부분만 떼어 내 시험한다.
const autoSrc = fs.readFileSync(AUTO, 'utf8');
const { shape, PG, MY, MS, ORACLE } = new Function(autoSrc.slice(autoSrc.indexOf('const PG = '), autoSrc.indexOf('function patchPg')) + '\nreturn { shape, PG, MY, MS, ORACLE };')();
const ORA = (q) => shape(String(q).replace(/:(\d+)/g, ':b$1'), ORACLE).replace(/:b(\d+)/g, ':$1');
const T = [
  // [방언, 입력, 기대(문자열이면 정확히 일치), 새면 안 되는 글자들]
  [PG, `SELECT * FROM t WHERE id = 42 AND name = 'kim'`, `SELECT * FROM t WHERE id = ? AND name = ?`],
  [PG, `SELECT * FROM t WHERE a = $1 AND b = $2 LIMIT 10`, `SELECT * FROM t WHERE a = $1 AND b = $2 LIMIT ?`],
  [PG, `SELECT 'it''s', 'x'`, `SELECT ?, ?`],
  [PG, `SELECT * FROM t WHERE name = 'O\\'Brien' AND x = 1`, null, ['Brien', 'O\\']],
  [MY, `SELECT * FROM t WHERE name = 'O\\'Brien' AND x = 1`, `SELECT * FROM t WHERE name = ? AND x = ?`],
  [MY, `SELECT * FROM t WHERE name = "O\\"Brien" AND x = "y"`, `SELECT * FROM t WHERE name = ? AND x = ?`],
  [MY, `SELECT * FROM t WHERE a = 'x\\\\' AND b = 'secret'`, `SELECT * FROM t WHERE a = ? AND b = ?`],
  [MY, `SELECT * FROM t WHERE p = 'C:\\' AND b = 'secret'`, `SELECT * FROM t WHERE p = ? AND b = ?`], // NO_BACKSLASH_ESCAPES 모드
  [PG, `SELECT * FROM t WHERE p = 'C:\\dir\\' AND b = 'secret'`, `SELECT * FROM t WHERE p = ? AND b = ?`],
  [MS, `SELECT * FROM t WHERE p = N'C:\\dir\\' AND b = N'비밀'`, `SELECT * FROM t WHERE p = ? AND b = ?`],
  [PG, `SELECT * FROM t WHERE a = E'O\\'Brien' AND b = e'x\\\\' AND c = 'z'`, `SELECT * FROM t WHERE a = ? AND b = ? AND c = ?`],
  [PG, `SELECT $$it's secret$$, $fn$ body 'x' $fn$, $1`, `SELECT ?, ?, $1`],
  [PG, `SELECT "col1", "we'ird" FROM "t2" WHERE "a""b" = 'v'`, `SELECT "col1", "we'ird" FROM "t2" WHERE "a""b" = ?`],
  [MY, 'SELECT `col1`, `we\'ird` FROM `t2` WHERE x = 5', 'SELECT `col1`, `we\'ird` FROM `t2` WHERE x = ?'],
  [MS, `SELECT [col 1], [it's] FROM [db2].[dbo].[t] WHERE a = @p1 AND b = 7`, `SELECT [col 1], [it's] FROM [db2].[dbo].[t] WHERE a = @p1 AND b = ?`],
  [PG, `SELECT 1 -- don't leak 'abc'\nFROM t WHERE a = 'v'`, `SELECT ? FROM t WHERE a = ?`],
  [PG, `SELECT /* it's 'x' /* nested */ still */ a FROM t WHERE b = 'v'`, `SELECT a FROM t WHERE b = ?`],
  [PG, `SELECT a /*traceparent='00-abc-def-01'*/ FROM t`, `SELECT a FROM t`],
  [MY, `SELECT /*+ MAX_EXECUTION_TIME(1000) */ a FROM t # it's\nWHERE b = 'v' AND c = a--1`, `SELECT /*+ MAX_EXECUTION_TIME(?) */ a FROM t WHERE b = ? AND c = a--?`],
  [PG, `SELECT arr[1], a - -2, 1.5, 1e10, 0xFF, x'ff', B'0101', U&'d\\0061t' FROM t1`, `SELECT arr[?], a - -?, ?, ?, ?, ?, ?, ? FROM t1`],
  [PG, `INSERT INTO t VALUES ('a', 'unterminated secret`, `INSERT INTO t VALUES (?, ?`],
  [PG, `SELECT 'a\\' , 'b' , 'c\\' , 'secret'`, null, ['secret', 'b']],
  [MY, `SELECT 'a\\' , 'b' , 'c\\' , 'secret'`, null, ['secret']],
  [MY, `SELECT 'a\\' OR x = ' , secretcol, '\\''`, `SELECT ? , secretcol, ?`], // 다르게 읽으면 문자열 밖에 역슬래시가 남는다 → MySQL 식으로 읽은 것이 맞다
  [MY, `SELECT 'a\\' , ' , secretval , ' , 'b\\' , 'c'`, null, ['secretval']], // 두 가지로 다 읽히는 문장: 뒤를 모두 가린다
  [MY, `SELECT * FROM t WHERE a = 'say \\'hi\\'' AND b = 2`, `SELECT * FROM t WHERE a = ? AND b = ?`],
  [PG, `SELECT * FROM t WHERE a = 'x' AND b = 'bad \\' quote`, `SELECT * FROM t WHERE a = ? AND b = ? quote`],
  [PG, `SELECT name FROM t WHERE e = 'kim@x.com'   AND\n\tn = 010`, `SELECT name FROM t WHERE e = ? AND n = ?`],
  [ORA, `SELECT * FROM emp WHERE id = :1 AND n = :name AND x = 'a' AND y = 9`, `SELECT * FROM emp WHERE id = :1 AND n = :name AND x = ? AND y = ?`],
  [ORA, `SELECT q'[O'Brien]', nq'{x'y}', q'!a'b!' FROM t WHERE id = :2`, `SELECT ?, ?, ? FROM t WHERE id = :2`],
  [PG, `SELECT 1_000, 2020_x, a FROM t`, `SELECT ?, 2020_x, a FROM t`],
  [PG, `SELECT '' , '''' , 'a' 'b'`, `SELECT ? , ? , ? ?`],
  [PG, `SELECT 5-3, a.b2, t1.c FROM s1.t1`, `SELECT ?-?, a.b2, t1.c FROM s1.t1`],
  [MY, `INSERT INTO t (a) VALUES ('한글 값'), ("둘째 \\"값\\"")`, `INSERT INTO t (a) VALUES (?), (?)`],
];
module.exports = { shape, PG, MY, MS, ORA, T };
