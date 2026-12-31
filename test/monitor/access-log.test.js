// 접속 로그 읽기: 저절로 알아보는 것 · 직접 정한 형식 · 항목을 고른 것 · 웹 요청이 아닌 줄
const { test } = require('node:test');
const assert = require('node:assert/strict');
const W = require('../../collector/ingest/access');
const createTemplates = require('../../collector/monitor/templates');
const path = require('node:path');

const read = (line, format, map) => { const r = W.read(line, { ...(format ? W.compile(format) : {}), map }).a; return r && [r.status, r.method, r.path, r.ms]; };

test('형식을 정하지 않아도 알아본다', () => {
  assert.deepEqual(read('10.0.0.1 - kim [31/Dec/2026:16:00:00 +0900] "GET /order/17?id=1 HTTP/1.1" 500 1234 "-" "curl/8"'), [500, 'GET', '/order/17', null]);
  assert.deepEqual(read('shop.com:443 10.0.0.1 - - [x] "POST /pay HTTP/1.1" 201 -'), [201, 'POST', '/pay', null]);
  assert.deepEqual(read('10.0.0.1 - - [x] "-" 408 0 "-" "-"'), [408, '', '', null], '깨진 요청도 응답은 센다');
  assert.deepEqual(read('{"level":"info","request":{"method":"GET","uri":"/a?b=1"},"status":404,"request_time":0.25}'), [404, 'GET', '/a', 250]);
  assert.deepEqual(read('method=GET path=/a status=200 duration=12ms'), [200, 'GET', '/a', 12], '값에 단위가 있다');
  assert.deepEqual(read('{"log":"1.1.1.1 - - [x] \\"GET /d HTTP/1.1\\" 404 1\\n","stream":"stdout","time":"z"}'), [404, 'GET', '/d', null], '컨테이너가 싼 줄');
  assert.equal(W.read('10.0.0.1 - - [x] "GET /order/17 HTTP/1.1" 200 1').a.route, '/order/:id');
});

test('웹 요청이 아닌 줄은 세지 않는다', () => {
  for (const l of ['ERROR status=500 결제 실패', '2026/12/31 16:00:00 [error] 20#20: *1 connect() failed (111)', '{"status":"ok","path":"/a"}', 'path=/a status=9', '']) assert.equal(W.read(l).a, null, l);
});

test('설정 파일의 형식 줄을 그대로 받는다', () => {
  const ng = `log_format main escape=default '$remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent '\n '"$http_user_agent" up="$upstream_response_time" $request_time';`;
  assert.deepEqual(read('1.1.1.1 - - [x y] "GET /a?x HTTP/1.1" 502 3 "a \\"q\\" b" up="0.1, 0.02" 0.123', ng), [502, 'GET', '/a', 123]);
  assert.deepEqual(read('{"s":"503","u":"/z","t":"0.5"}', `log_format j '{"s":"$status","u":"$uri$is_args$args","t":"$request_time"}';`), [503, '', '/z', 500]);
  assert.deepEqual(read('1.1.1.1 - - [10/Oct/2000:13:55:36 -0700] "GET /a HTTP/1.0" 200 23 1500 "-"', 'LogFormat "%h %l %u %t \\"%r\\" %>s %b %D \\"%{Referer}i\\"" x'), [200, 'GET', '/a', 1.5]);
  assert.deepEqual(read('1.1.1.1 "GET /a?b=c HTTP/1.1" 404 12', '%h "%m %U%q %H" %s %{ms}T'), [404, 'GET', '/a', 12]);
  assert.deepEqual(read('2026-01-01 00:00:00 1.1.1.1 GET /a.aspx q=1 2.2.2.2 500 31', '#Fields: date time s-ip cs-method cs-uri-stem cs-uri-query c-ip sc-status time-taken'), [500, 'GET', '/a.aspx', 31]);
  assert.deepEqual(read('1.1.1.1:22 [x] web app/s1 503 "GET /z HTTP/1.1"', '<ip>:<port> [<t>] <fe> <be>/<srv> <status> "<request>"'), [503, 'GET', '/z', null]);
  assert.throws(() => W.compile('아무 글'), /알아볼 수 없습니다/);
  assert.deepEqual(read('1.1.1.1 - - [x] "GET /old HTTP/1.1" 200 1', ng), [200, 'GET', '/old', null], '형식과 다른 줄은 저절로 알아본다');
});

test('항목의 이름을 모르면 고른 것을 쓴다. 단위를 모르는 시간은 짐작하지 않는다', () => {
  assert.equal(read('{"st":200,"u":"/a"}'), null);
  assert.deepEqual(read('{"st":200,"u":"/a","d":1500000}', '', { status: 'st', path: 'u', ms: 'd', unit: 'ns' }), [200, '', '/a', 1.5]);
  assert.deepEqual(read('{"status":200,"uri":"/a","duration":0.5}'), [200, '', '/a', null]);
});

test('길고 이상한 줄에도 오래 걸리지 않는다', () => {
  const f = W.compile('$a $b $c $d $e $f $g $h "$i" $status'), t = process.hrtime.bigint();
  for (let i = 0; i < 200; i++) { f.parse('a '.repeat(1000)); f.parse('a a a a a a a a "' + '\\"'.repeat(900)); W.read('a '.repeat(1000) + '500 "GET /'); }
  assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 2000);
});

test('기본 템플릿이 알려 주는 형식은 모두 읽을 수 있다', () => {
  const T = createTemplates([path.join(__dirname, '..', '..', 'collector', 'templates')]); let n = 0;
  for (const t of T.all()) for (const k of ['format', 'trace']) if (t.logs && t.logs[k]) { const code = t.logs[k].code, at = code.search(/log_format|LogFormat|#Fields:/); assert.ok(at >= 0, t.id); assert.ok(W.compile(code.slice(at).split(/;\n|\nCustomLog/)[0]).names.length > 5, t.id); n++; }
  assert.ok(n >= 5);
  assert.match(createTemplates.check({ name: 'x', logs: { files: 'a' } }), /logs/);
});
