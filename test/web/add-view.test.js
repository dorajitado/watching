// 대상 추가의 명령: 도커를 고르면 컨테이너로 띄우는 명령이 나오고, 그대로 붙여 넣을 수 있는 모양인지 확인한다
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', 'web', f), 'utf8');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const PROJECT = { port: 7700, key: 'KEY', external: false, addrs: [{ address: '10.1.2.3' }], attach: 1, platform: 'win32' };

// 화면 없이 그린다: 넣은 HTML 의 data-code 칸을 찾아 채워진 명령을 읽는다
function open(kind, project = PROJECT, ...more) {
  const els = {}, on = {};
  const el = (id) => (els[id] = els[id] || {
    id, hidden: true, html: '', pres: [], dataset: {}, value: '',
    set innerHTML(h) { this.html = h; this.pres = [...h.matchAll(/<pre data-code="(\w+)"/g)].map((m) => ({ dataset: { code: m[1] }, textContent: '', parentNode: { classList: { toggle() {} } } })); },
    get innerHTML() { return this.html; },
    querySelectorAll(q) { return q === '[data-code]' ? this.pres : []; },
    querySelector: () => null,
    addEventListener(t, f) { (on[id + ':' + t] = on[id + ':' + t] || []).push(f); },
  });
  const ctx = {
    window: {}, $: el, esc, project, ME: { role: 'admin' }, D: { targets: new Map(), dbs: {}, apps: {}, urls: {} }, KIND: {}, alive: () => true, showing: () => true, health: () => null, go() {}, postJson() {},
    location: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:7700' }, navigator: { userAgent: 'Windows' }, document: { querySelector: () => ({}) }, setInterval() {}, crypto: globalThis.crypto,
    fetch: () => new Promise(() => {}),
  };
  vm.createContext(ctx);
  for (const f of ['add-guide.js', 'add-view.js']) vm.runInContext(read('views/admin/' + f), ctx);
  ctx.window.openAdd(kind, ...more);
  return {
    html: () => els.addGuide.html, warn: () => (els.addWarn ? els.addWarn.html : ''),
    pick(set, v) { const b = { dataset: { set, v } }; on['addGuide:click'][0]({ target: { closest: () => b } }); },
    type(k, value) { on['addGuide:input'][0]({ target: { dataset: { in: k }, value } }); },
    code: (id) => els.addGuide.pres.find((p) => p.dataset.code === id).textContent,
  };
}

test('서버 · DB · 네트워크 장비 · 애플리케이션에서 "도커 컨테이너 안"을 고를 수 있다', () => {
  for (const k of ['server', 'db', 'net', 'app']) assert.match(open(k).html(), /data-set="place" data-v="docker"/, k);
});

test('도커를 고른 DB: 컨테이너 하나를 띄우는 명령과 지우는 명령이 짝이 맞는다', () => {
  const v = open('db');
  v.pick('dbtype', 'maria'); v.pick('place', 'docker'); v.type('db.pw', 'pw1'); v.type('dnet', 'shop_default'); v.type('db.host', 'shop-db');
  const run = v.code('install');
  assert.match(run, /^docker run -d --restart unless-stopped --name watching-db-mariadb-1 --add-host host\.docker\.internal:host-gateway --network shop_default /);
  assert.ok(run.includes("-e 'WATCHING_URL=http://host.docker.internal:7700' -e 'WATCHING_KEY=KEY' -e 'WATCHING_DBS=mariadb-1=mysql://watching:pw1@shop-db:3306/'"), run);
  assert.match(run, /sh -c 'cd && .*npm install --silent mysql2@3; } && wget .* && exec node db-agent\.js'$/);
  assert.equal(v.code('del'), 'docker rm -f watching-db-mariadb-1');
  assert.ok(!/[\s=]\/[a-z]/.test(run), 'Git Bash 가 바꿔 버리는 경로가 없어야 한다');
  // PowerShell 5.1 은 안쪽의 큰따옴표를 지워 버린다. 작은따옴표는 짝이 맞아야 한다
  assert.ok(!run.includes('"') && run.split("'").length % 2 === 1);
});

test('컨테이너 안에서 127.0.0.1 은 자신이므로 PC 의 이름으로 바꾸고, PC 에서 돌릴 때는 그대로 둔다', () => {
  const v = open('db');
  assert.match(v.code('install'), /@127\.0\.0\.1:5432\/postgres/);
  v.pick('place', 'docker');
  assert.match(v.code('install'), /@host\.docker\.internal:5432\/postgres/);
});

test('DB 이름을 적으면 그 DB 만, 비우면 모든 DB 를 보는 주소가 된다', () => {
  const v = open('db');
  v.pick('dbtype', 'mysql');
  assert.match(v.code('install'), /:3306\/\?ssl=/);
  v.type('db.base', 'shop');
  assert.match(v.code('install'), /:3306\/shop\?ssl=/);
  assert.match(v.code('sql'), /GRANT PROCESS, REFERENCES, REPLICATION CLIENT ON \*\.\*/);
  assert.ok(!/GRANT SELECT ON \*\.\*/.test(v.code('sql')), '내용을 읽는 권한은 주지 않는다');
});

test('도커를 고른 서버 · 장비, 자체 서명 인증서, 리눅스에서 막힌 수집 서버', () => {
  const s = open('server'); s.pick('place', 'docker');
  assert.match(s.code('run'), /^curl .*http:\/\/host\.docker\.internal:7700\/install\.sh \| sh -s -- /); // 컨테이너에는 sudo 가 없다
  assert.equal(s.warn(), '');
  const n = open('net', { ...PROJECT, tls: true, selfSigned: true, caSha256: 'abc' }); n.pick('place', 'docker'); n.type('net.host', '10.0.0.1');
  assert.match(n.code('install'), /-e 'WATCHING_SNMP=switch-1=10\.0\.0\.1@public' -e 'WATCHING_CA=ca\.pem'.*sha256sum -c - .*exec node snmp-agent\.js'$/);
  assert.ok(!n.code('install').includes('npm install'));
  const l = open('server', { ...PROJECT, platform: 'linux' }); l.pick('place', 'docker');
  assert.match(l.warn(), /0\.0\.0\.0/);
});

test('AI 조사에서 열면 답이 안내한 곳과 운영체제가 골라져 있다', () => {
  const guide = require('../../collector/ai/guide'), on = (v, set, x) => assert.match(v.html(), new RegExp(`data-set="${set}" data-v="${x}"[^>]*aria-pressed="true"`), `${set}=${x}`);
  for (const [q, place, os] of [['MySQL 추가 방법', 'other', 'unix'], ['윈도우에 깔린 MySQL 추가', 'other', 'win'], ['같은 PC 의 윈도우 MySQL 추가', 'here', 'win'], ['도커로 띄운 MySQL 추가', 'docker', '']]) {
    const a = guide.add(q, { list: [], project: { port: 7700, platform: 'win32' }, admin: true }).ref.add, v = open('db', undefined, '', 'mysql', a); on(v, 'place', place); if (os) on(v, 'os', os);
  }
});
