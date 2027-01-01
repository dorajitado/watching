// 글 속의 비밀번호 · 토큰 · 키 가리기: 어떤 모양을 가리고 어떤 글을 그대로 두는가, 그리고 화면 · 알림 · 저장 파일 어디에도 남지 않는가.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const H = require('../helper');
const { hide, hideDeep, hideParams, hideRows } = require('../../collector/core/secrets');
const { maskText } = require('../../collector/ai/mask');

const S = 'S3cretPw77';
// V 자리에 비밀번호를 넣는다. 값 자체에 pass 같은 낱말이나 특수문자가 들어 있어 우연히 맞거나 틀리는 일이 없게 여러 값으로 본다
const VALUES = [S, 'Zk81mQ7t', 'q9!Lmx#2'];
const MUST = [`requirepass V`,
  `masterauth V`,
  `--password V`,
  `--password=V`,
  `mysql -uroot -pV`,
  `mysqldump -h db -u root -pV shop`,
  `mysql -uroot -p'V' shop`,
  `curl -u admin:V http://x`,
  `curl -sSuadmin:V http://x`,
  `curl -s "http://x?a=1&b=2" --user "admin:V"`,
  `redis-cli -a V`,
  `redis-cli -h r -a V ping`,
  `PASSWORD V`,
  `비밀번호 V 을 넣으세요`,
  `비번: V`,
  `암호는 V`,
  `비밀번호는 V입니다`,
  `password is V`,
  `"password": "V"`,
  `{"user":"a","password":"V","n":1}`,
  `{\\"password\\":\\"V\\"}`,
  `user:\n  pass: V`,
  `pwd=V`,
  `postgres://u:V@h/db`,
  `postgres://u:V@ss/1@h/db`,
  `redis://:V@h:6379`,
  `X-Api-Key: V`,
  `<password>V</password>`,
  `IDENTIFIED BY 'V'`,
  `IDENTIFIED BY V`,
  `CREATE USER a IDENTIFIED WITH mysql_native_password BY 'V'`,
  `ALTER ROLE a WITH PASSWORD 'V'`,
  `ALTER LOGIN sa WITH PASSWORD = N'V'`,
  `token V`,
  `basicAuth("admin","V")`,
  `login failed: password=V, user=a`,
  `GET /reset?token=V&x=1 HTTP/1.1`,
  `User(name=a, password=V)`,
  `Authorization: Bearer V`,
  `Authorization: Basic ${Buffer.from('admin:' + S).toString('base64')}`,
  `sshpass -p V ssh a@b`,
  `sshpass -pV ssh`,
  `docker login -u a -p V reg.io`,
  `mongosh -u a -p V`,
  `sqlcmd -S . -U sa -P V`,
  `DB_PASSWORD=V node app.js`,
  `spring.datasource.password=V`,
  `-Ddb.password=V`,
  `password => "V"`,
  `'password': 'V'`,
  `password%3DV%26x`,
  `api key V`,
  `client_secret: V`,
  `clientSecret: "V"`,
  `INSERT INTO users (name, password) VALUES ('a', 'V')`,
  `UPDATE u SET password = 'V' WHERE id=1`,
  `<add key="Password" value="V"/>`,
  `<property name="db.password">V</property>`,
  `root:V@tcp(127.0.0.1:3306)/db`,
  `"AUTH" "V"`,
  `CONFIG SET requirepass V`,
  `ACL SETUSER a on >V ~*`,
  `rabbitmqctl add_user a V`,
  `jdbc:mysql://h/db?user=a&password=V&useSSL=false`,
  `jdbc:oracle:thin:scott/V@//h:1521/x`,
  `sqlplus scott/V@x`,
  `Cookie: sid=V; a=b`,
  `Set-Cookie: JSESSIONID=V; Path=/`,
  `PGPASSWORD=V psql`,
  `Server=.;User Id=sa;Password=V;Database=x`,
  `AccountKey=V==;`,
  `["app","--password","V"]`,
  `--db-password "V x"`,
  `access_token=V`,
  `refreshToken=V`,
  `관리자 비밀번호: V`,
  `초기 비밀번호 "V"`,
  `password: V`,
  `secret: V`,
  `snmpwalk -v3 -u a -A V h`,
  `ldapsearch -D x -w V`,
  `password=ab"V`,
  `password=a&V`,
  `password=a,V`,
  `openssl x -passin pass:V`,
  `error: db: password=V`,
  `docker exec d mysql -uroot -pV`,
  `sh -c "app --db-password V"`,
  `password: "V`,
  `the new password is: V`,
  `토큰: V`,
  `auth-pass mymaster V`,
  // 별도 검토에서 새던 것
  "UPDATE `users` SET `password` = 'V' WHERE `id` = 3",
  "SELECT 1 FROM users WHERE `users`.`password` = 'V'",
  "INSERT INTO `users` (`name`, `password`) VALUES ('a', 'V')",
  "UPDATE u SET password = MD5('V') WHERE id = 1",
  "SET PASSWORD FOR 'a'@'%' = 'V'",
  "ALTER USER a IDENTIFIED BY \"n\" REPLACE \"V\"",
  "exec sp_addlogin 'app', 'V'",
  "SELECT 1 FROM t WHERE token IN ('V', 'x')",
  "{\"name\":\"DB_PASSWORD\",\"value\":\"V\"}",
  "- name: DB_PASSWORD\n  value: V",
  "{\"key\":\"password\",\"value\":{\"stringValue\":\"V\"}}",
  "<property name=\"password\"><value>V</value></property>",
  "password: |\n  V\nnext: 1",
  "{\"passWord\":\"V\"}",
  "DB_PASS_1=V",
  "PassWd=V",
  "user%5Bpassword%5D=V&x=1",
  "인증키=V",
  "API 키: V",
  "password=$V",
  "password=@V",
  "{\"password\":\"<V\"}",
  "{\"password\":[\"V\",\"b\"]}",
  "$pw = ConvertTo-SecureString \"V\" -AsPlainText",
  "net user svc V /add",
  "schtasks /create /ru a /rp V",
  "psexec \\\\web -u a -p V cmd",
  "xfreerdp /u:a /p:V /v:h",
  "expdp scott/V@x",
  "smbclient //h/s -U a%V",
  "lftp -u a,V ftp://h",
  "ipmitool -H h -U a -P V power",
  "echo 'root:V' | chpasswd",
  "echo V | docker login -u a --password-stdin",
  "aws configure set aws_secret_access_key V",
  "setx API_TOKEN \"V\"",
  "임시비밀번호[V]",
  "비밀번호(V) 불일치",
  "The password was reset to V",
  "Field error on field 'password': rejected value [V]; codes [x]"];
const KEEP = ['password authentication failed for user "app"',
  "Access denied for user 'root'@'localhost' (using password: YES)",
  '(using password: NO)',
  'token expired',
  'Token: expired',
  'password: required',
  'Invalid password: must contain 8 characters',
  'token expires in 30m',
  'Unexpected token: }',
  "SyntaxError: Unexpected token 'export'",
  'tokens: 512',
  'max_tokens=4096',
  'token_count=12',
  'token_type=bearer',
  'password_policy=strict',
  '비밀번호가 틀렸습니다',
  '비밀번호: 틀림',
  '비밀번호 <비밀번호> 를 넣으세요',
  "IDENTIFIED BY '<비밀번호>'",
  'docker run -p 8080:80 nginx',
  'docker run --name mysql -p3306:3306 mysql:8',
  'docker run -u 1000:1000 curlimages/curl http://x',
  'ssh -p 2222 host',
  'mysql -h db -P3306 -u root -p',
  'curl -u admin:$PASSWORD http://x',
  '--password $DB_PASSWORD',
  '--password ${DB}',
  'psql --no-password -h x',
  'PASS src/foo1.test.js',
  '--- PASS: TestFoo1 (0.00s)',
  'pass: 10 fail: 2',
  'compass=north1',
  'bypass=true1',
  'primary_key=id1',
  'cache_key=user:1234',
  'key=abc123',
  'SELECT * FROM u WHERE password = ?',
  'SET password = $1',
  'SELECT password, token FROM u',
  'PWD=/home/a1',
  'sshd: Failed password for root from 10.0.0.1 port 22 ssh2',
  'http://h:8080/path?email=a@b.com',
  'http://h:8080/x',
  'password method scram-sha-256',
  'password_encryption=scram-sha-256',
  'secret db-cred-2 not found',
  'session opened for user root',
  'Basic authentication failed',
  'Bearer authentication failed',
  'OutOfMemoryError at com.a.Token.java:12',
  'token_url=http://x/1',
  'requirepass is not set',
  'the --password option is required',
  'Authorization: failed',
  'userId=991 elapsed=1200ms',
  'GET /api/order/12 200 31ms',
  'passwordless login',
  'AUTH failed for user a1',
  'ps -ef | grep mysql',
  '암호화 방식 aes256',
  'author=kim1',
  'keyword: abc1234',
  'signal 15 received',
  'password reset for user2 done',
  'passenger=12',
  'cookie: missing',
  'git commit -a fix1',
  '2027-01-01 12:00:00 INFO tokenizer: loaded 32000',
  // 별도 검토에서 지워지던 것
  "level=info method=POST path=/oauth/token status=500 ms=1234",
  "\"POST /oauth/token HTTP/1.1\" 500 31",
  "refresh token userId=1234 issued",
  "비밀번호 userId=kim01 오류",
  "no token clientIp=10.0.0.1",
  "token = self.get_token(user_id=3)",
  "password = request.form['password']",
  "비밀번호: 8자 이상 입력하세요",
  "[password: size must be between 8 and 20]",
  "인증번호 오류 (40012)",
  "AUTH SUCCESS user1234",
  "token_type=Bearer expires_in=3600",
  "CREATE TABLE u (password VARCHAR(255) NOT NULL)",
  "Jan  1 10:00:00 web passwd[22]: pam_unix(passwd:chauthtok): password changed for kim",
  "secretKeyRef: {name: db-secret, key: password}",
  "Credentials: [PROTECTED]; Authenticated: true",
  "Unrecognized token 'abc123def': was expecting",
  "GPIO pin: 1234",
  "usage: app --password PASSWORD [--token TOKEN]",
  "usage: app --password <password>",
  "{\"credentials\":{\"user\":\"a\",\"n\":1}}"];
const fill = (c, v) => c.replace(/(?<![A-Z_])V(?![a-zA-Z])/g, () => v);

test('이름이나 명령으로 비밀임을 알 수 있는 값은 가린다', () => {
  for (const c of MUST) for (const v of VALUES) {
    const t = fill(c, v), o = hide(t);
    assert.notEqual(o, t, t);
    assert.ok(!o.includes(v), `${t} => ${o}`);
    assert.equal(hide(o), o, `두 번 불러도 같다: ${o}`);
    assert.ok(!maskText(t).includes(v), `AI: ${t} => ${maskText(t)}`);
  }
});
test('문제를 찾는 데 쓰는 글은 그대로 둔다', () => {
  for (const c of KEEP) assert.equal(hide(c), c);
});
test('가린 뒤에도 JSON 과 이름=값 으로 읽을 수 있다', () => {
  const o = JSON.parse(hide(JSON.stringify({ user: 'a', password: S + '"\\x', pin: 1, api_key: 12345, nested: { token: S }, url: `http://u:${S}@h/x`, ms: 12 })));
  assert.deepEqual(o, { user: 'a', password: '***', pin: 1, api_key: '***', nested: { token: '***' }, url: 'http://u:***@h/x', ms: 12 });
  assert.equal(hide(`GET /reset?token=${S}&page=2 HTTP/1.1" 200 31`), 'GET /reset?token=***&page=2 HTTP/1.1" 200 31');
  assert.equal(hide(`level=info password=${S} ms=12`), 'level=info password=*** ms=12');
});
// JSON 로그 안의 글에 규칙이 걸렸을 때, 글을 닫는 따옴표를 넘어 뒤의 항목까지 지우면 안 된다
test('빈칸 없는 JSON 의 글에서 비밀만 가리고 뒤의 항목은 남긴다', () => {
  for (const t of ['{"level":"info","msg":"token expired","status":401,"n":1}','{"msg":"password changed","status":200}','{"msg":"access token refreshed","ms":3}','{"msg":"password mismatch","u":1}','msg="password changed",status=200','{"msg":"rabbitmq token is","x1":"b2"}','{\\"msg\\":\\"token expired\\",\\"status\\":401}','{"name":"auth_token_latency","value":12.4}','{"key":"password_checks","value":17}','{"metric":{"name":"password_reset_requests","value":17}}','{"name":"auth_token","value":12.4}','token_requests=12','password_checks=120','secrets_loaded=3','{"token":12}','{"errors":{"password":["The password must be at least 8 characters."]}}','image "registry.io/auth-token:v1.22.3"','msbuild /p:Configuration=Release','password: status=fail code=17','data.get("password")','{"password":{"type":"string","minLength":8}}','Basic auth','{"password":{"required":true}}']) assert.equal(hide(t), t);
  for (const t of ["INSERT INTO member (id, pw, nm) VALUES ('a','@','b')","INSERT INTO m (id, user_pw) VALUES (1,'@')","SELECT 1 FROM m WHERE pw IN ('V')",'{"name":"user_pw","value":"V"}',"HASHBYTES('SHA2_256','V')",'{"password":{"old":"V"}}','{"secret":{"value":"V"}}','{"tokens":{"access":"V"}}',"define('DB_PASSWORD','V')","발급된 API 키 V",
'{"cmd":"rabbitmqctl add_user a V","status":200}','{"cmd":"net user a V","status":200}','{"cmd":"vault login V","status":200}','{"cmd":"aws configure set aws_secret_access_key V","status":200}','{"cmd":"xfreerdp /u:a /p:V","status":200}','{"cmd":"htpasswd -b f a V","status":200}','{"cmd":"openssl x -passin pass:V","status":200}','{"msg":"password is V","status":200}','{"cmd":"echo V | docker login --password-stdin","status":200}','{"cmd":"curl -u a:V","status":200}','{"cmd":"mysql -uroot -pV","status":200}','{"cmd":"app --password V","status":200}','{"cmd":"sshpass -p V","status":200}','{"cmd":"setx API_TOKEN V","status":200}','{"cmd":"net use \\\\\\\\h\\\\s V","status":200}','{"cmd":"sqlplus scott/V","status":200}','{"cmd":"AUTH V","status":200}','{"cmd":"CREATE USER a IDENTIFIED BY V","status":200}','{"cmd":"requirepass V","status":200}','{"cmd":"lftp -u a,V","status":200}','{"cmd":"SETUSER a on >V","status":200}']) for (const v of VALUES) {
    const src = t.includes('@') ? t.replace('@', () => v) : fill(t, v), o = hide(src);
    assert.notEqual(src, t); assert.ok(!o.includes(v), `${src} => ${o}`);
    assert.equal(hide(o), o);
    if (t.startsWith('{')) { const j = JSON.parse(o); if (t.includes('"status":200')) assert.equal(j.status, 200, o); }
  }
});
test('어떤 글이든 JSON 로그에 담겨 오면, 가린 뒤에도 JSON 이고 뒤의 항목이 남는다', () => {
  const bad = [];
  for (const k of KEEP) for (const wrap of [(j) => j, (j) => `2027-01-01 10:00:00 INFO [main] ${j}`, (j) => `2027-01-01 INFO body=${j} ms=12`]) {
    const t = wrap(JSON.stringify({ msg: k, status: 200, path: '/a' })), o = hide(t); if (o !== t) bad.push(`지워짐 ${t} => ${o}`);
  }
  // 이름=값 모양의 로그와, 잘려서 JSON 으로 읽을 수 없는 것
  for (const k of KEEP.filter((x) => !/["\n]/.test(x))) for (const t of [`level=info msg="${k}" status=200 path=/a`, `{"msg":"${k.replace(/\\/g, '')}","status":200,"path":"/a","x":{`]) { const o = hide(t); if (o !== t) bad.push(`지워짐 ${t} => ${o}`); }
  for (const c of MUST) for (const v of VALUES) {
    const o = hide(JSON.stringify({ msg: fill(c, v), status: 200, path: '/a' }));
    if (o.includes(v)) bad.push('샘 ' + o);
    try { const j = JSON.parse(o); if (j.status !== 200 || j.path !== '/a') bad.push('없어짐 ' + o); } catch { bad.push('깨짐 ' + o); }
  }
  assert.deepEqual(bad, []);
});
test('함수로 감싸거나 이름과 값을 따로 적은 비밀번호도 가리고, 곁의 값은 남긴다', () => {
  for (const f of ["SELECT * FROM Member WHERE UserId='kim' AND Password = HASHBYTES('SHA2_256', '@')","WHERE Password=HASHBYTES('SHA2_256', N'@') AND x='keepme'","UPDATE m SET password = ENCRYPTBYPASSPHRASE('k','@') WHERE id='keepme'","SET pw = FN_ENC('SHA256','@')","WHERE password = CONVERT(VARCHAR(64), HASHBYTES('SHA2_256', '@'), 2)","WHERE password = SHA2('@',256)","WHERE password = MD5(CONCAT('@', salt))","WHERE password = crypt('@', password)","WHERE PWDCOMPARE('@', password) = 1","password <> MD5('@')","password = HASHBYTES('SHA2_256', '@",'password = encoder.encode("@")',"WHERE HASHBYTES('SHA2_256','@') = password","pgp_sym_decrypt(col, '@')","AES_ENCRYPT('a','@')",
'{"value":"@","name":"password"}','{"name":"password","type":"text","value":"@"}','{"password":{"value":"@}mQ7t"}}','{"a":1,"password":"@"} {"msg":"token expired","status":200}','x {"password":"@\\"\\\\y"} y {"token":"@"}']) for (const v of VALUES) {
    const a = f.replace(/@/g, () => v);
    for (const src of [a, JSON.stringify({ sql: a, status: 200 })]) {
      const o = hide(src);
      assert.ok(!o.includes(v), `${src} => ${o}`); assert.equal(hide(o), o);
      if (src.includes('keepme')) assert.ok(o.includes('keepme'), o);
      if (src !== a) assert.equal(JSON.parse(o).status, 200);
    }
  }
  assert.equal(hide("WHERE Password = HASHBYTES('SHA2_256', 'Zk81mQ7t')"), "WHERE Password = HASHBYTES('SHA2_256', '***')");
  for (const k of ['password = data.get("password")','String password = System.getenv("DB_PASSWORD");','{"errors":{"password":"비밀번호는 8자 이상이어야 합니다"}}','password_fail=2','{"errors":{"password":"The password must be at least 8 characters."}}']) assert.equal(hide(k), k);
});
test('방식의 이름이나 함수처럼 생긴 비밀번호도 가린다', () => {
  for (const f of ["password = MD5('@')","password = SHA2('@', 256) AND id='keepme'","Password = HASHBYTES('SHA2_256','@')","WHERE password IN (MD5('@'))","password = (SELECT MD5('@'))","password = [dbo].[fn_enc]('@')",'password = "SCH"."ENC"(\'@\')',"WHERE MD5('@') = password","password = 'salt' || MD5('@')","password = 'a' + '@' AND id='keepme'","password = MD5('a') || '@'",'{"url?password=@":1}',"login failed password=@ for user \"keepme\" from 10.0.0.1","DB_PASSWORD=@\nNAME='keepme'","(password=@, user=\"keepme\")","password = HASHBYTES(\n 'SHA2_256',\n '@')","WHERE pw NOT IN ('@','b')"]) for (const v of ['Zk81mQ7t','shadow1234','Desert2024','mypassword','my-secret','hexagon1','rawdata1','rc4cat77','binary1x','sha256cat','Zk8(mQ7t','q9!Lmx#2','Zk8(1mQ7t)x']) {
    const a = f.replace(/@/g, () => v);
    for (const src of [a, JSON.stringify({ sql: a, status: 200 })]) {
      const o = hide(src);
      assert.ok(!o.includes(v), `${src} => ${o}`); assert.equal(hide(o), o);
      if (src.includes('keepme')) assert.ok(o.includes('keepme'), o);
    }
  }
});
test('줄을 맞추느라 빈칸이 긴 설정에서도 가린다', () => {
  for (const pad of [1, 9, 13, 20, 36]) for (const q of ['"', '']) for (const eq of ['=', ':']) {
    const o = hide(`Name${' '.repeat(pad)}${eq} ${q}db-password${q}\nValue${' '.repeat(pad)}${eq} ${q}${S}${q}\nkey_vault_id = azurerm_key_vault.main.id`);
    assert.ok(!o.includes(S) && o.includes('azurerm_key_vault.main.id'), o);
  }
});
test('SQL 에 따로 실은 값과 미리 보기에서 비밀 칸만 가린다', () => {
  assert.deepEqual(hideParams('UPDATE users SET name = ?, password = ? WHERE id = ?', ['kim', S, '7']), ['kim', '***', '7']);
  assert.deepEqual(hideParams('INSERT INTO users (name, password) VALUES (?, ?), (?, ?)', ['a', S, 'b', S]), ['a', '***', 'b', '***']);
  assert.deepEqual(hideParams('UPDATE u SET password = $2 WHERE email = $1', ['a', S]), ['a', '***']);
  assert.deepEqual(hideParams('SELECT id, password FROM users WHERE name = ?', ['kim']), ['kim']);
  // 자리를 잘못 세거나 이름으로 적은 것
  assert.deepEqual(hideParams("UPDATE u SET org=?::uuid, at='10:20:30', password=? WHERE id=?", ['u', S, '3']), ['u', '***', '3']);
  assert.deepEqual(hideParams('UPDATE u SET password=%s WHERE id=%s', [S, '3']), ['***', '3']);
  assert.ok(!hideParams('UPDATE u SET password=@pw WHERE id=@id', [S, '3']).includes(S));
  assert.ok(!hideParams('UPDATE u SET password=:pw WHERE id=:id', ['3', S]).includes(S));
  assert.deepEqual(hideParams('INSERT INTO u (id, password) SELECT ?, ?', ['a', S]), ['***', '***']);
  assert.deepEqual(hideParams('ALTER USER a IDENTIFIED BY ?', [S]), ['***']);
  assert.deepEqual(hideRows({ cols: ['id', 'password'], rows: [['1', S]] }), { cols: ['id', 'password'], rows: [['1', '***']] });
  assert.deepEqual(hideDeep({ a: [{ password: S, tokens: 5, n: 1 }] }), { a: [{ password: '***', tokens: 5, n: 1 }] });
});
test('일부러 길게 만든 줄에도 오래 걸리지 않는다', () => {
  for (const a of ['password ', '-p ', '"', '\\"', 'a:', 'password="', '=', 'http://a:', 'mysql -p', 'key="', '&a', '<password>', "INSERT INTO a (", " '", 'curl ', '비밀번호 ', 'a.', '"auth" "', 'curl -u a:', 'token=,']) {
    const s = 'password ' + a.repeat(Math.ceil(8000 / a.length)), t = process.hrtime.bigint();
    hide(s);
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    assert.ok(ms < 400, `${JSON.stringify(a)} ${ms.toFixed(0)}ms`);
  }
});

const line = `login failed: password=${S} status=401 mysql -uroot -p${S} ; curl -u admin:${S} http://x --password ${S}`;
const err = `connect postgres://app:${S}@db/x failed (password=${S})`;
const sql = `UPDATE users SET password = '${S}' WHERE id = 1`;
async function everywhere(c, from, id) {
  const q = `from=${from}&to=${Date.now() + 60000}`;
  const urls = ['/api/logs?kind=app&name=shop&' + q, '/api/logs?kind=server&name=web-01&' + q, '/api/logs?' + q, '/api/logs?by=password&' + q, '/api/web/shop-web/paths?' + q, '/api/events', '/api/incidents', '/api/firing', '/api/log-rules', '/api/app/shop/tx?' + q, '/api/app/shop/errors?' + q, '/api/app/shop/services?' + q,
    '/api/app/shop/stats?dim=sql&' + q, '/api/app/shop/stats?dim=error&' + q, `/api/tx/${id}`, '/api/trace/' + 'a'.repeat(32), '/api/server/web-01/procs', '/api/db/main', '/api/db/main/stmt?k=x', '/api/job/backup', '/api/job/backup?' + q, '/api/report?' + q, '/api/checkup?' + q, '/api/web/shop-web/list?type=error&' + q, '/api/web/shop-web/summary?' + q];
  const bad = [];
  let all = '';
  for (const u of urls) { const r = await c.get(u); if (r.status !== 200) bad.push(`${u} ${r.status} ${r.text.slice(0, 80)}`); all += r.text; if (r.text.includes(S)) bad.push(u + ' ' + r.text.slice(Math.max(0, r.text.indexOf(S) - 60), r.text.indexOf(S) + 20)); }
  const text = JSON.stringify(await c.snapshot());
  if (text.includes(S)) bad.push('/stream ' + text.slice(Math.max(0, text.indexOf(S) - 80), text.indexOf(S) + 20));
  return { bad, all };
}

test('잘린 긴 JSON 과 여러 겹의 JSON 도 오래 걸리지 않고 가린다', () => {
  const body = JSON.stringify({ items: Array.from({ length: 300 }, (_, i) => ({ id: i, name: `상품 ${i}`, token: `tok${i}`, url: `/a?x=${i}` })) });
  const big = JSON.stringify({ level: 'info', password: S, body });
  let deep = `{"password":"${S}"}`;
  while (deep.length < 60000) deep = JSON.stringify({ body: deep, password: S, a: 'token "b' });
  const list = [big, big.slice(0, 8000), big.repeat(4).slice(0, 60000), deep, deep.slice(0, 8000), deep.slice(0, -3)];
  for (const a of ['{"a":', '{"a":"', '[{"a":1},', '{"a":{"token":"x"},"b":"', 'password = f("a",', 'password = "a" + ', 'password IN (', '{"', '"{', '\\"{\\"']) list.push(a.repeat(Math.floor(60000 / a.length)));
  for (const s of list) {
    const t = process.hrtime.bigint(), o = hide(s), ms = Number(process.hrtime.bigint() - t) / 1e6;
    assert.ok(ms < 300, `${s.slice(0, 40)} ${ms.toFixed(0)}ms`); // 고치기 전에는 몇 초가 걸렸다
  }
  assert.ok(!hide(big.slice(0, 8000)).includes(S));
});

test('긴 글에서도 앞에 적힌 칸 이름을 잊지 않고, 어느 자리에 있든 가린다', () => {
  const rows = (n) => `INSERT INTO member (id, email, password, name) VALUES ${Array.from({ length: n }, (_, i) => `(${i}, 'user${i}@shop.kr', 'Zk${1000 + i}mQ7t', 'kim${i}')`).join(', ')}`;
  assert.equal((hide(rows(330)).match(/Zk\d+mQ7t/g) || []).length, 0);
  assert.ok(rows(330).length > 15000 && rows(330).length < 20000);
  assert.equal((hide(`SELECT 1 FROM t WHERE token IN (${Array.from({ length: 700 }, (_, i) => `'Zk${1000 + i}mQ7t'`).join(', ')})`).match(/Zk\d+mQ7t/g) || []).length, 0);
  for (const end of ['', ')']) assert.ok(!hide(`SELECT 1 FROM t WHERE token IN ('${S}', 'Zk81mQ7t'${end}`).includes('Zk81'), '잘린 목록');
  const word = (n) => 'order done for user kim '.repeat(Math.ceil(n / 24)).slice(0, n - 1) + ' ';
  const key = `-----BEGIN RSA PRIVATE KEY-----\n${'MIIEowQkFzZTY0bGluZQ\n'.repeat(60)}-----END RSA PRIVATE KEY-----`;
  for (const at of [4000, 8000, 64000]) for (let d = -40; d < 4; d += 2) for (const t of [`password=${S} x`, `"password": "${S}", `, `mysql -u root -p${S} shop`, `mysql://app:${S}@10.0.0.5/x `, `Bearer ${S}abcd99 `]) {
    if (at === 64000 && !t.startsWith('password=')) continue; // 이보다 긴 글은 나눠 본다
    const o = hide(word(at + d) + t + word(300)); assert.ok(!o.includes(S) && !o.includes(S.slice(4)), `${at + d} ${t}`);
  }
  for (const at of [7000, 63500]) assert.ok(!hide(word(at) + key + word(300)).includes('QkFzZTY0'));
  for (const n of [7999, 20000, 64001, 150000]) { const t = 'key ' + word(n); assert.equal(hide(t), t); }
});
test('어떤 글에도 멈추지 않는다: 가려야 하는 글의 앞부분 뒤에 조각을 되풀이해 본다', () => {
  // 정규식이 한 글을 여러 가지로 나눠 읽으면 몇 백 글자에도 끝나지 않는다. 그때도 시험이 멈추지 않게 시간 제한을 두고 따로 돌린다
  const vm = require('node:vm'), file = path.join(__dirname, '../../collector/core/secrets.js');
  const ctx = vm.createContext({ module: { exports: {} }, require, Buffer });
  vm.runInContext(fs.readFileSync(file, 'utf8') + ';globalThis.H = module.exports', ctx);
  const run = (s) => {
    ctx.S = s;
    try { vm.runInContext('H.hide(S); H.hideStep({ t: "sql", name: S, raw: S, params: ["a", "b"] })', ctx, { timeout: 1500 }); } catch (e) { assert.fail(`${s.length}자에 멈춤: ${JSON.stringify(s.slice(0, 120))} ${e.message}`); }
  };
  // 실제로 멈췄던 것: '' 가 든 평범한 SQL, \\ 에서 잘린 JSON, 빈칸이 긴 XML
  run(`INSERT INTO posts (title, code) VALUES('x', 'I don${"''t think it".repeat(40)}')`);
  run(`${JSON.stringify({ m: 'x', body: JSON.stringify(Array.from({ length: 400 }, (_, i) => ({ token: i }))) }).slice(0, 7000).replace(/[^\\]*$/, '')}`);
  run('<property name="' + ' '.repeat(7900) + 'x');
  run('UPDATE u SET password = ' + '?, '.repeat(60) + 'zz ?');
  for (const f of ['NN(', 'NVL(', 'N(', 'f(']) run(`SELECT id FROM users WHERE password = ${f.repeat(45)} x ?`);
  for (const f of ['authorization: AWS4-HMAC-SHA256 a(\t', 'passwd(', 'token is\n']) run(f + f.slice(-1).repeat(9000) + f.repeat(900));
  for (const f of ['name=', 'key : ', 'name:a value ']) { const t = 'code ' + f + ' '.repeat(20000), at = process.hrtime.bigint(); hide(t); const ms = Number(process.hrtime.bigint() - at) / 1e6; assert.ok(ms < 60, `${f} ${ms.toFixed(0)}ms`); }
  assert.equal(hide(`갱신 토큰[${'aB3'.repeat(100)}] 만료`), '갱신 토큰[***] 만료');
  let seed = 7;
  const R = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return Math.floor((seed / 0x80000000) * n); };
  const heads = [...MUST.map((m) => m.replace(/V/g, 'Zk81')), "code VALUES('", "MD5('a') = password", "'salt' || MD5('a')", 'SELECT 1 FROM u WHERE password IN (?, ?)'];
  const bits = ["''", "'a'", "\\'", '\\"', '\\', '"', "'", ' ', '\n', ', ', '?, ', '(', ')', 'f(', 'f( ', '[', ']', '{', '}', '<', '>', '<a>', '=', '= ', ':', ',', '.', 'a', 'a.', 'a ', '1', '$1', '-', '--', '/', '@', '|', ' || ', '+', '&', '*', 'password ', 'password=', 'key', 'name', 'value', 'token ', 'cookie:', 'N'];
  for (let i = 0; i < 2500; i++) {
    const h = heads[R(heads.length)], n = [150, 600, 3000][R(3)], pump = R(2) ? bits[R(bits.length)] : bits[R(bits.length)] + bits[R(bits.length)];
    run('code ' + h.slice(0, R(h.length + 1)) + pump.repeat(Math.ceil(n / pump.length)) + ['', '!', "'", ')', ' = password', '"', ' x'][R(7)]);
  }
});

test('받은 비밀번호는 화면 · 알림 · 저장 파일 어디에도 남지 않는다. 가리기 전에 저장한 기록도 가려서 보여 준다', { timeout: 90000 }, async () => {
  const hooks = [], hook = http.createServer((q, r) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => { hooks.push(b); r.end('ok'); }); });
  await new Promise((ok) => hook.listen(0, '127.0.0.1', ok));
  const c = await H.start();
  try {
    const from = Date.now() - 600000;
    await c.post('/api/log-rules', { rules: [{ pattern: 'login failed', level: 'serious', on: true }] });
    await c.post('/api/settings', { rules: { webhook: { url: `http://127.0.0.1:${hook.address().port}/x`, levels: ['critical', 'serious', 'warning', 'ok'] } } });
    const now = Date.now();
    await c.ingest({ type: 'server', agent: 'web-01', cpu: 1, memTotal: 100, memUsed: 10 });
    await c.ingest({ type: 'log', agent: 'web-01', lines: [{ t: now, src: '/var/log/a.log', lv: 'error', msg: line }] });
    await c.ingest({ type: 'procs', agent: 'web-01', list: [], cmds: [`redis-cli -a ${S}`], defs: [{ pid: 7, start: now - 1000, name: 'curl', cmd: `curl -u admin:${S} http://x` }], items: [[7, 1, 100, 1, 0, 0, 1, 'S', 0, 0, 0]] });
    await c.ingest({ type: 'app', agent: 'shop', now, logs: [{ t: now, src: 'console', lv: 'error', msg: line }], active: [{ id: 'act1', service: 'GET /a', elapsed: 5, step: sql }],
      tx: [{ id: 'sec-new-1', service: 'POST /login', start: now - 500, end: now, elapsed: 500, error: err, trace: 'a'.repeat(32), steps: [{ t: 'sql', name: sql, raw: sql, off: 0, el: 400, err }, { t: 'sql', name: 'UPDATE users SET password = ?', params: [S], off: 400, el: 10, preview: { cols: ['password'], rows: [[S]] } }] }] });
    const otel = await c.req('POST', '/v1/logs', { body: { resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'otel-app' } }] }, scopeLogs: [{ logRecords: [{ timeUnixNano: String(now) + '000000', body: { kvlistValue: { values: [{ key: 'event', value: { stringValue: 'login' } }, { key: 'password', value: { stringValue: S } }] } } }] }] }] } });
    assert.equal(otel.status, 200);
    const ol = await c.get(`/api/logs?kind=app&name=otel-app&from=${from}&to=${now + 60000}`);
    assert.equal(ol.json.rows[0].msg, '{"event":"login","password":"***"}');
    await c.ingest({ type: 'db', agent: 'main', engine: 'mysql', m: { conn: 1 }, sessions: [{ id: 1, state: 'active', runMs: 9, sql }], slow: [{ t: now, ms: 3000, sql }], stats: { tables: [], params: [{ name: 'primary_conninfo', value: `host=a password=${S}` }], stmts: [{ sql, calls: 1, totalMs: 1, avgMs: 1, rows: 1 }], stmtState: 'ok' } });
    await c.ingest({ type: 'db', agent: 'down', engine: 'mysql', down: err });
    const rum = await c.req('POST', `/rum?app=shop-web&key=${c.browserKey}`, { body: { sid: 's1', events: [{ type: 'page', page: '/', t: now }, { type: 'error', page: '/', t: now, msg: err, stack: err, crumbs: [{ k: 'log', n: `token=${S}` }] }] } });
    assert.ok(rum.status < 300, rum.text);
    // 가리면서 로그의 항목이 없어지면 안 된다
    await c.ingest({ type: 'log', agent: 'web-02', lines: [1, 2, 3].map((i) => ({ t: now, src: 'a', lv: 'info', msg: `method=POST path=/oauth/token status=500 ms=${i}` })) });
    assert.equal((await c.get(`/api/logs?kind=server&name=web-02&q=status:500&from=${from}&to=${now + 60000}`)).json.total, 3);
    await c.post('/api/urls', { name: 'site', url: 'http://u:Mon1tor77@127.0.0.1:9/', interval: 60 });
    const viewer = await c.user('viewer');
    for (const u of ['/api/settings']) assert.ok(!(await c.get(u, viewer)).text.includes('Mon1tor77'), u);
    assert.ok(!JSON.stringify(await c.snapshot(viewer)).includes('Mon1tor77'), '보기 전용 계정의 첫 화면');
    assert.ok((await c.get('/api/settings')).text.includes('Mon1tor77'), '관리자의 설정은 바뀌지 않는다');
    await c.del('/api/urls/site');
    const job = await c.post('/api/jobs', { name: 'backup', mode: 'every', every: 60 });
    const token = (job.json && (job.json.token || (job.json.job || {}).token)) || '';
    assert.ok(token, job.text);
    await c.req('POST', `/job/${token}/1`, { body: `mysqldump -uroot -p${S} failed`, headers: { 'content-type': 'text/plain' } });
    await H.sleep(2500);
    let r = await everywhere(c, from, 'sec-new-1');
    assert.deepEqual(r.bad, []);
    for (const t of ['mysql -uroot -p***', 'postgres://app:***@db/x', "password = '***'", '-u admin:***']) assert.ok(r.all.includes(t), `화면에 가린 글이 보인다: ${t}`);

    assert.ok(hooks.some((b) => b.includes('login failed') && b.includes('***')) && !hooks.join().includes(S), '웹훅으로도 가린 글이 나간다');
    const dir = c.dir;
    await c.stop({ keep: true });
    const files = fs.readdirSync(dir).filter((f) => /\.db/.test(f));
    for (const f of files) assert.ok(!fs.readFileSync(path.join(dir, f)).includes(S), `저장 파일 ${f}`);
    // 예전 수집 서버가 가리지 않고 저장해 둔 기록
    const db = c.db(false);
    db.prepare("UPDATE logs SET msg = ?").run(line);
    db.prepare('UPDATE tx SET id = ?, error = ?, err_title = ?, json = ?').run('sec-old-1', err, err, JSON.stringify({ id: 'sec-old-1', service: 'POST /login', start: now - 500, end: now, elapsed: 500, error: err, trace: 'a'.repeat(32), steps: [{ t: 'sql', name: sql, off: 0, el: 400, err }, { t: 'sql', name: 'UPDATE users SET password = ?', params: [S], off: 1, el: 1, preview: { cols: ['password'], rows: [[S]] } }] }));
    db.prepare('UPDATE events SET detail = ?').run(line);
    db.prepare('UPDATE incidents SET detail = ?, last = ?').run(line, line);
    db.prepare('UPDATE job_runs SET note = ?').run(line);
    db.prepare('UPDATE db_slow SET sql = ?').run(sql);
    db.prepare('UPDATE sql_stats SET sql = ? || rowid').run(sql);
    db.close();
    await c.boot();
    c.admin = await c.login(c.admin.name, c.admin.password);
    r = await everywhere(c, from, 'sec-old-1');
    assert.deepEqual(r.bad, []);
    assert.ok(r.all.includes('-p***'));
  } finally { await c.stop(); hook.close(); }
});

test('주소에 적힌 비밀번호는 보기 전용 계정의 첫 화면에도, 실시간으로 바뀌는 값에도 나가지 않는다', { timeout: 60000 }, async () => {
  const c = await H.start();
  const streams = [];
  const listen = (as) => new Promise((ok) => { const o = { text: '' }; const rq = http.get(c.base + '/stream', { headers: { cookie: as.cookie } }, (r) => { r.setEncoding('utf8'); r.on('data', (d) => { o.text += d; ok(o); }); }); rq.on('error', () => {}); streams.push(rq); });
  const secrets = ['UrlPass77', 'UrlTok77', 'MwTok77'], has = (t) => secrets.filter((x) => t.includes(x));
  try {
    const viewer = await c.user('viewer'), some = await c.user('viewer', ['url:site', 'mw:mid']);
    const [a, v, w] = [await listen(c.admin), await listen(viewer), await listen(some)];
    const url = 'http://kim:UrlPass77@127.0.0.1:9/?token=UrlTok77';
    assert.equal((await c.post('/api/urls', { name: 'site', url, interval: 10 })).status, 200);
    const m = await c.post('/api/mw', { name: 'mid', tpl: 'nginx', url: 'http://127.0.0.1:9/status?token=MwTok77' });
    assert.equal(m.status, 200, m.text);
    await H.until(() => a.text.includes('event: url\n') && v.text.includes('event: url\n') && w.text.includes('event: url\n'), 15000);
    assert.equal((await c.post('/api/urls', { name: 'site', url, interval: 20, edit: true })).status, 200);
    await H.until(() => [a, v, w].every((o) => o.text.includes('event: url-conf') && o.text.includes('event: mw-conf')), 5000);
    for (const [who, o, as] of [['보기 전용', v, viewer], ['일부 대상만', w, some]]) {
      assert.deepEqual(has(o.text), [], who);
      assert.ok(o.text.includes('http://kim:***@127.0.0.1:9/?token=***'), who + ' 는 가린 주소를 본다');
      assert.deepEqual(has(JSON.stringify(await c.snapshot(as))), [], who);
      for (const u of ['/api/settings', '/api/mw/mid', '/api/agents', '/api/mw-templates']) assert.deepEqual(has((await c.get(u, as)).text), [], `${who} ${u}`);
    }
    const snap = await c.snapshot();
    assert.equal(snap.urls.site.url, url, '고칠 수 있는 관리자에게는 그대로');
    assert.ok(snap.mws.mid.url.includes('MwTok77'));
    assert.ok(a.text.includes('UrlPass77'));
  } finally { for (const r of streams) r.destroy(); await c.stop(); }
});
