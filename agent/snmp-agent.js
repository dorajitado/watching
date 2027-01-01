#!/usr/bin/env node
// 네트워크 장비 에이전트: 스위치 · 라우터 · 방화벽을 SNMP(v2c · v3)로 읽어 수집 서버로 보낸다.
// 장비에 설치할 것은 없다. 장비에 닿을 수 있는 서버 한 곳에서 실행한다. 외부 패키지 없음.
//
//   WATCHING_SNMP="core-sw=192.168.0.1,edge-rt=10.0.0.2:161@mycommunity"   이름=주소[:포트][@커뮤니티]  (커뮤니티 기본값 public)
//   WATCHING_URL / WATCHING_KEY                                           수집 서버 주소 · 프로젝트 키
//   WATCHING_CA=/경로/ca.pem                                              수집 서버가 자체 서명 인증서(HTTPS)를 쓸 때, 그 인증서 파일
//   WATCHING_SNMP_EVERY=10                                                몇 초마다 읽을지 (최소 5)
//
// SNMP v3 (암호로 보호되는 방식) — WATCHING_SNMP 에 적은 장비 중 v3 로 읽을 것만 추가로 적는다:
//   WATCHING_SNMP_V3="core-sw=사용자:sha256:인증암호:aes:암호화암호,edge-rt=사용자:sha:인증암호"
//       이름=사용자[:인증방식:인증암호[:aes:암호화암호]]
//       인증방식: sha(SHA-1) · sha256 · md5 · sha224 · sha384 · sha512      암호화방식: aes (AES-128) 만 지원
//       암호에 , : % 가 들어 있으면 %2C %3A %25 로 적는다. 암호는 8자 이상.
//   WATCHING_SNMP_FILE=devices.json    환경변수 대신 파일로 적을 수도 있다 (암호를 환경변수에 두기 싫을 때):
//       [{ "name": "core-sw", "host": "192.168.0.1", "port": 161, "community": "public",
//          "user": "monitor", "auth": "sha256", "authPass": "...", "priv": "aes", "privPass": "...", "trapFrom": "192.168.0.254" }]
//   암호는 로그에 찍지 않고 수집 서버로도 보내지 않는다.
//
// 장비가 스스로 보내는 알림(트랩) 받기 — 기본은 꺼져 있다:
//   WATCHING_SNMP_TRAP_PORT=162            이 UDP 포트로 v1 · v2c 트랩을 받는다 (리눅스에서 1024 아래 포트는 관리자 권한 필요)
//   WATCHING_SNMP_TRAP_COMMUNITY=...       트랩의 커뮤니티. 비우면 그 장비의 커뮤니티와 같아야 받는다
//   WATCHING_SNMP_TRAP_FROM="core-sw=192.168.0.254"   트랩이 장비 주소와 다른 주소에서 올 때 (이름=보내는주소)
//   등록된 장비 주소에서 온, 커뮤니티가 맞는 트랩만 받는다. 포트 내려감/올라옴 트랩이 오면 그 장비를 바로 다시 읽는다.
const dgram = require('dgram');
const crypto = require('crypto');
const AGENT_V = (() => { try { return require('node:crypto').createHash('sha1').update(require('node:fs').readFileSync(__filename, 'utf8').replace(/\r\n/g, '\n')).digest('hex').slice(0, 7); } catch { return ''; } })(); // 에이전트의 버전 (파일의 지문)
// 설치 스크립트로 설치하면 환경변수 대신 같은 폴더의 watching.conf 를 읽는다:
//   { "collector": "...", "key": "...", "snmp": ["core-sw=192.168.0.1@public"], "snmpV3": ["core-sw=사용자:sha256:…"], "snmpDevices": [{…}], "snmpTrapPort": 162 }
let conf = {};
try { conf = JSON.parse(require('fs').readFileSync(process.env.WATCHING_CONF || require('path').join(__dirname, 'watching.conf'), 'utf8').replace(/^\uFEFF/, '')) || {}; } catch { /* 설정 파일 없이 환경변수만 쓰는 경우 */ }
const listOf = (env, v) => (env ? String(env).split(',') : Array.isArray(v) ? v.map(String) : String(v || '').split(',')).map((s) => s.trim()).filter(Boolean);
// 수집 서버를 두 대로 운영하면 주소를 쉼표로 여럿 적는다. 지금 주소가 받지 못하면(연결 실패 · 5xx) 다음 주소로 넘어간다.
// 수집 서버가 짝의 주소(peers)를 알려 주면 목록에 더하므로, 보통은 하나만 적어도 된다.
const URLS = String(process.env.WATCHING_URL || conf.collector || 'http://127.0.0.1:7700').split(',').map((u) => u.trim().replace(/\/$/, '')).filter(Boolean);
let urlAt = 0;
async function toCollector(path, opt) {
  const at = urlAt;
  const learn = (list) => { for (const u of (Array.isArray(list) ? list : []).slice(0, 4)) if (/^https?:\/\/[^\s,]+$/.test(u) && !URLS.includes(u) && URLS.length < 6) URLS.push(u); };
  const turn = (to) => { if (urlAt === at) urlAt = to && URLS.includes(to) && URLS.indexOf(to) !== at ? URLS.indexOf(to) : (at + 1) % URLS.length; }; // 여러 건이 함께 실패해도 한 칸만 넘어간다
  try {
    const r = await callCollector(URLS[at] + path, opt);
    const text = await r.text();
    if (r.status >= 500) {
      let active = '';
      try { if (r.status === 503) { active = JSON.parse(text).active; learn([active]); } } catch { /* 대기 서버의 답이 아니다 */ }
      turn(active); // 대기 서버가 주 서버의 주소를 알려 주면 바로 그리로 간다
    }
    else if (path === '/ingest' && text.includes('"peers"')) {
      try { learn(JSON.parse(text).peers); } catch { /* 주소가 아닌 답은 넘어간다 */ }
    }
    return { ok: r.ok, status: r.status, text: async () => text, json: async () => JSON.parse(text) };
  } catch (e) { turn(); throw e; }
}
const KEY = process.env.WATCHING_KEY || conf.key || '';
const EVERY = Math.max(5, Number(process.env.WATCHING_SNMP_EVERY || conf.snmpEvery) || 10) * 1000;
// 수집 서버 호출. 수집 서버가 자체 서명 인증서를 쓰면 그 인증서 파일을 WATCHING_CA 로 알려 준다 (서버 에이전트와 같은 설정).
// (공인 인증서면 아무 설정 없이 https:// 주소만 적으면 된다)
let CA = null;
try {
  const caFile = process.env.WATCHING_CA || conf.ca || '';
  if (caFile) CA = require('node:fs').readFileSync(caFile);
} catch (e) {
  console.error(`[watching] 인증서 파일을 읽을 수 없습니다: ${e.message}`);
}
function callCollector(url, { method = 'GET', headers = {}, body, timeout = 10000 } = {}) {
  if (!CA || !url.startsWith('https:')) return fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeout) });
  return new Promise((resolve, reject) => {
    const req = require('node:https').request(url, { method, headers, ca: CA, timeout }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => text, json: async () => JSON.parse(text) }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}
const TRAP_PORT = Number(process.env.WATCHING_SNMP_TRAP_PORT || conf.snmpTrapPort) || 0;
const TRAP_COMM = process.env.WATCHING_SNMP_TRAP_COMMUNITY || conf.snmpTrapCommunity || '';

// ---------- 장비 설정 읽기 ----------
// 인증방식 이름 → [해시, 서명 길이(바이트)]  (RFC 3414 · RFC 7860)
const AUTH = { md5: ['md5', 12], sha: ['sha1', 12], sha1: ['sha1', 12], sha224: ['sha224', 16], sha256: ['sha256', 24], sha384: ['sha384', 32], sha512: ['sha512', 48] };
const alg = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
// v3 설정을 확인한다. 잘못되면 이유(암호는 빼고)를 문자열로 돌려준다
function v3of(c) {
  if (!c.user) return '사용자 이름이 없습니다';
  const v = { user: String(c.user), auth: null, authPass: '', priv: false, privPass: '' };
  if (c.authPass) {
    v.auth = AUTH[alg(c.auth) || 'sha'];
    if (!v.auth) return `모르는 인증방식 "${String(c.auth).slice(0, 20)}" (sha · sha256 · md5 · sha224 · sha384 · sha512 중 하나)`;
    if (String(c.authPass).length < 8) return '인증암호는 8자 이상이어야 합니다';
    v.authPass = String(c.authPass);
  }
  if (c.privPass) {
    if (!v.auth) return '암호화를 쓰려면 인증암호도 있어야 합니다';
    if (!['aes', 'aes128'].includes(alg(c.priv) || 'aes')) return `지원하지 않는 암호화방식 "${String(c.priv).slice(0, 20)}" (aes 만 지원)`;
    if (String(c.privPass).length < 8) return '암호화암호는 8자 이상이어야 합니다';
    v.priv = true; v.privPass = String(c.privPass);
  }
  return v;
}
const devices = listOf(process.env.WATCHING_SNMP, conf.snmp).map((s) => {
  const m = s.match(/^([^=]+)=([^:@]+)(?::(\d+))?(?:@(.+))?$/);
  if (!m) { console.error(`[watching] 형식이 잘못된 장비 설정: ${s.split('@')[0]}  (이름=주소[:포트][@커뮤니티])`); return null; }
  return { name: m[1].trim(), host: m[2], port: Number(m[3]) || 161, community: m[4] || 'public', prev: null };
}).filter(Boolean);
if (process.env.WATCHING_SNMP_FILE || Array.isArray(conf.snmpDevices)) {
  try {
    const list = process.env.WATCHING_SNMP_FILE ? JSON.parse(require('fs').readFileSync(process.env.WATCHING_SNMP_FILE, 'utf8')) : conf.snmpDevices;
    for (const c of Array.isArray(list) ? list : []) {
      if (!c || !c.name || !c.host) { console.error('[watching] 장비 파일에 name · host 가 없는 항목이 있어 건너뜁니다'); continue; }
      const d = { name: String(c.name).trim(), host: String(c.host), port: Number(c.port) || 161, community: c.community ? String(c.community) : c.user ? '' : 'public', prev: null, trapFrom: c.trapFrom };
      if (c.user) { const v = v3of(c); if (typeof v === 'string') { console.error(`[watching] ${d.name}: SNMP v3 설정 오류 — ${v}. 이 장비는 건너뜁니다`); continue; } d.v3 = v; }
      const at = devices.findIndex((x) => x.name === d.name);
      if (at >= 0) devices[at] = d; else devices.push(d);
    }
  } catch (e) { console.error(`[watching] 장비 파일(WATCHING_SNMP_FILE)을 읽지 못했습니다: ${e.code || 'JSON 형식 오류'}`); }
}
for (const s of listOf(process.env.WATCHING_SNMP_V3, conf.snmpV3)) {
  const eq = s.indexOf('='), name = eq > 0 ? s.slice(0, eq).trim() : '', p = eq > 0 ? s.slice(eq + 1).split(':').map(dec) : [];
  const at = devices.findIndex((d) => d.name === name);
  if (at < 0) { console.error(`[watching] WATCHING_SNMP_V3 의 "${name || '?'}" 은(는) WATCHING_SNMP 에 없는 이름입니다`); continue; }
  const v = v3of({ user: p[0], auth: p[1], authPass: p[2], priv: p[3], privPass: p[4] });
  if (typeof v === 'string') { console.error(`[watching] ${name}: SNMP v3 설정 오류 — ${v}. 이 장비는 건너뜁니다`); devices.splice(at, 1); continue; }
  devices[at].v3 = v;
}
if (!devices.length) { console.error('[watching] WATCHING_SNMP 가 비어 있습니다. 예: WATCHING_SNMP="core-sw=192.168.0.1"'); process.exit(1); }
const secOf = (d) => (!d.v3 ? 'v2c' : d.v3.priv ? 'v3 authPriv' : d.v3.auth ? 'v3 authNoPriv' : 'v3 noAuthNoPriv');

// ---------- BER 인코딩 · 디코딩 (SNMP 가 쓰는 만큼만) ----------
const len = (n) => (n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]));
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const int = (n) => { const b = []; do { b.unshift(n & 255); n = Math.floor(n / 256); } while (n > 0); if (b[0] & 0x80) b.unshift(0); return tlv(0x02, Buffer.from(b)); };
const octs = (b) => tlv(0x04, Buffer.isBuffer(b) ? b : Buffer.from(String(b)));
const oidEnc = (oid) => { const p = oid.split('.').map(Number); const b = [p[0] * 40 + p[1]]; for (const v of p.slice(2)) { const t = [v & 127]; let x = Math.floor(v / 128); while (x > 0) { t.unshift((x & 127) | 128); x = Math.floor(x / 128); } b.push(...t); } return tlv(0x06, Buffer.from(b)); };
function read(buf, pos) {
  const tag = buf[pos]; let l = buf[pos + 1]; let p = pos + 2;
  if (l & 0x80) { const n = l & 127; l = 0; for (let i = 0; i < n; i++) l = l * 256 + buf[p++]; }
  if (!(p + l <= buf.length)) throw new Error('잘린 SNMP 메시지');
  return { tag, start: p, end: p + l };
}
function value(buf, f) {
  const b = buf.subarray(f.start, f.end);
  if (f.tag === 0x04) return b.toString('utf8').replace(/\0+$/, '');
  if (f.tag === 0x06) { const out = [Math.floor(b[0] / 40), b[0] % 40]; let v = 0; for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 127); if (!(b[i] & 128)) { out.push(v); v = 0; } } return out.join('.'); }
  if ([0x02, 0x41, 0x42, 0x43, 0x46, 0x47].includes(f.tag)) { // 정수 · 카운터 · 게이지 · 시간 (64비트 카운터는 근삿값이면 충분)
    let v = 0; for (const x of b) v = v * 256 + x;
    return f.tag === 0x02 && b.length && b[0] & 0x80 ? v - 2 ** (8 * b.length) : v; // 정수만 음수가 있다 (예: 영하 온도)
  }
  return null; // noSuchObject · endOfMibView 등
}
// 요청 PDU 만들기 · 응답 PDU 읽기 (v2c 와 v3 가 같이 쓴다)
const pduOf = (id, tag, oids, extra) => tlv(tag, Buffer.concat([int(id), int(extra ? extra[0] : 0), int(extra ? extra[1] : 0), tlv(0x30, Buffer.concat(oids.map((o) => tlv(0x30, Buffer.concat([oidEnc(o), Buffer.from([0x05, 0x00])])))))]));
function bindsRead(buf, vb, val) {
  const out = []; let p = vb.start;
  while (p < vb.end && out.length < 2000) { const one = read(buf, p); const o = read(buf, one.start); const v = read(buf, o.end); out.push([value(buf, o), v.tag >= 0x80 ? null : val(buf, v)]); p = one.end; }
  return out;
}
function pduRead(buf, pd) {
  const rid = read(buf, pd.start), es = read(buf, rid.end), ei = read(buf, es.end);
  return { tag: pd.tag, id: value(buf, rid), err: value(buf, es), out: bindsRead(buf, read(buf, ei.end), value) };
}
// 한 번 보내고 답을 기다린다 (1.5초 간격으로 세 번까지). parse 가 undefined 를 돌려주면 내 답이 아니므로 계속 기다린다
function udp(dev, msg, parse) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    let tries = 0;
    const done = (fn, v) => { clearInterval(timer); try { sock.close(); } catch {} fn(v); };
    const send = () => sock.send(msg, dev.port, dev.host, (e) => e && done(reject, e));
    const timer = setInterval(() => (++tries >= 3 ? done(reject, Object.assign(new Error(dev.v3 ? '응답 없음 (주소 · v3 사용자와 암호 · 방화벽 UDP 161 확인)' : '응답 없음 (주소 · 커뮤니티 · 방화벽 UDP 161 확인)'), { timeout: true })) : send()), 1500);
    sock.on('error', (e) => done(reject, e));
    sock.on('message', (buf) => { let r; try { r = parse(buf); } catch (e) { return done(reject, e); } if (r !== undefined) done(resolve, r); });
    send();
  });
}
let reqId = Math.floor(Math.random() * 1e6);
const failed = (r) => { if (r.err) throw new Error(r.err === 16 || r.err === 6 ? `장비가 이 사용자에게 읽기를 허락하지 않음 (장비의 접근 권한 · 요구하는 보안 수준 확인, error-status ${r.err})` : '장비가 오류를 돌려줌 (error-status ' + r.err + ')'); return r.out; };
function requestV2(dev, pduTag, oids, extra) {
  const id = ++reqId & 0x7fffffff;
  const msg = tlv(0x30, Buffer.concat([int(1), octs(dev.community), pduOf(id, pduTag, oids, extra)]));
  return udp(dev, msg, (buf) => {
    const top = read(buf, 0); let p = read(buf, top.start).end; p = read(buf, p).end; // version, community
    const r = pduRead(buf, read(buf, p));
    return r.id === id ? failed(r) : undefined;
  });
}

// ---------- SNMP v3 (USM: 사용자 이름 + 암호로 서명 · 암호화) ----------
// 암호 → 장비마다 다른 키 (RFC 3414 A.2). 암호를 1MB 가 될 때까지 되풀이해 해시한 뒤 장비의 엔진 ID 와 섞는다
const kuCache = new Map();
function localKey(hash, pass, engine) {
  const ck = hash + '\0' + pass;
  let ku = kuCache.get(ck);
  if (!ku) {
    const h = crypto.createHash(hash), src = Buffer.from(pass), block = Buffer.alloc(64);
    for (let n = 0, i = 0; n < 1048576; n += 64) { for (let j = 0; j < 64; j++) block[j] = src[i++ % src.length]; h.update(block); }
    ku = h.digest(); kuCache.set(ck, ku);
  }
  return crypto.createHash(hash).update(Buffer.concat([ku, engine, ku])).digest();
}
const ivOf = (boots, time, salt) => { const iv = Buffer.alloc(16); iv.writeUInt32BE(boots >>> 0, 0); iv.writeUInt32BE(time >>> 0, 4); salt.copy(iv, 8, 0, 8); return iv; };
// level: 0 = 서명 없음(엔진 ID 알아내기), 1 = 서명, 3 = 서명 + 암호화
function v3msg(dev, id, scoped, level, user) {
  const u = dev.usm || { engine: Buffer.alloc(0), boots: 0, time: 0, at: Date.now() };
  const boots = level ? u.boots : 0, time = level ? u.time + Math.floor((Date.now() - u.at) / 1000) : 0; // 장비 시계를 따라간다 (150초 넘게 어긋나면 장비가 거절)
  let data = scoped, salt = Buffer.alloc(0);
  if (level & 2) {
    salt = crypto.randomBytes(8);
    const c = crypto.createCipheriv('aes-128-cfb', u.privKey, ivOf(boots, time, salt));
    data = octs(Buffer.concat([c.update(scoped), c.final()]));
  }
  const macLen = level ? dev.v3.auth[1] : 0;
  const global = tlv(0x30, Buffer.concat([int(id), int(65507), octs(Buffer.from([level | 4])), int(3)])); // 4 = 문제가 있으면 이유를 알려 달라
  const pre = Buffer.concat([octs(u.engine), int(boots), int(time), octs(user)]);
  const usm = Buffer.concat([pre, octs(Buffer.alloc(macLen)), octs(salt)]);
  const sec = octs(tlv(0x30, usm));
  const body = Buffer.concat([int(3), global, sec, data]);
  const msg = tlv(0x30, body);
  if (level) { // 서명 자리를 0 으로 채운 메시지 전체를 HMAC 한 뒤 그 자리에 써 넣는다
    const at = msg.length - body.length + 3 + global.length + (sec.length - usm.length) + pre.length + 2;
    crypto.createHmac(dev.v3.auth[0], u.authKey).update(msg).digest().copy(msg, at, 0, macLen);
  }
  return msg;
}
function v3read(dev, buf) {
  const top = read(buf, 0), ver = read(buf, top.start), g = read(buf, ver.end);
  const mid = read(buf, g.start), max = read(buf, mid.end), fl = read(buf, max.end);
  const sec = read(buf, g.end), us = read(buf, sec.start);
  const eng = read(buf, us.start), bo = read(buf, eng.end), ti = read(buf, bo.end), un = read(buf, ti.end), au = read(buf, un.end), pr = read(buf, au.end);
  const flags = buf[fl.start], u = dev.usm;
  const m = { id: value(buf, mid), engine: Buffer.from(buf.subarray(eng.start, eng.end)), boots: value(buf, bo), time: value(buf, ti), authed: false, pdu: null };
  if (flags & 1 && u && u.authKey && au.end - au.start === dev.v3.auth[1]) {
    const copy = Buffer.from(buf); copy.fill(0, au.start, au.end);
    m.authed = crypto.timingSafeEqual(crypto.createHmac(dev.v3.auth[0], u.authKey).update(copy).digest().subarray(0, dev.v3.auth[1]), buf.subarray(au.start, au.end));
  }
  let d = read(buf, sec.end), body = buf;
  if (flags & 2) {
    if (!m.authed || !u.privKey || pr.end - pr.start !== 8) return m; // 풀 수 없는 내용
    const dc = crypto.createDecipheriv('aes-128-cfb', u.privKey, ivOf(m.boots, m.time, buf.subarray(pr.start, pr.end)));
    body = Buffer.concat([dc.update(buf.subarray(d.start, d.end)), dc.final()]); d = read(body, 0);
  }
  const ctxEngine = read(body, d.start), ctxName = read(body, ctxEngine.end);
  m.pdu = pduRead(body, read(body, ctxName.end));
  return m;
}
const mine = (dev, id) => (buf) => { let m; try { m = v3read(dev, buf); } catch { return undefined; } return m.id === id ? m : undefined; };
// 장비의 엔진 ID · 재부팅 횟수 · 시계를 물어본다 (v3 는 이것을 알아야 서명할 수 있다)
async function discover(dev) {
  const id = ++reqId & 0x7fffffff;
  const scoped = tlv(0x30, Buffer.concat([octs(''), octs(''), pduOf(id, 0xa0, [])]));
  const r = await udp(dev, v3msg(dev, id, scoped, 0, ''), mine(dev, id));
  if (!r.engine.length) throw new Error('장비가 SNMP v3 엔진 ID 를 알려 주지 않음 (v3 가 켜져 있는지 확인)');
  const v = dev.v3, u = { engine: r.engine, boots: r.boots, time: r.time, at: Date.now() };
  if (v.auth) u.authKey = localKey(v.auth[0], v.authPass, r.engine);
  if (v.priv) u.privKey = localKey(v.auth[0], v.privPass, r.engine).subarray(0, 16);
  dev.usm = u;
}
const REPORT = { 1: 'v3 보안 수준이 장비 설정과 다름 (장비가 인증 · 암호화를 요구하는지 확인)', 2: 'v3 시간 정보가 장비와 맞지 않음 (다음 회차에 다시 맞춤)', 3: 'v3 사용자 이름이 장비에 없음', 4: 'v3 엔진 ID 가 바뀜 (다음 회차에 다시 알아냄)', 5: 'v3 인증암호 또는 인증방식이 장비와 다름', 6: 'v3 암호화암호 또는 암호화방식이 장비와 다름' };
async function requestV3(dev, pduTag, oids, extra, again) {
  if (!dev.usm) await (dev.finding || (dev.finding = discover(dev).finally(() => { dev.finding = null; })));
  const u = dev.usm;
  if (!u) throw new Error('v3 연결을 다시 맺는 중 (다음 회차에 다시 시도)');
  const v = dev.v3, level = v.auth ? (v.priv ? 3 : 1) : 0, id = ++reqId & 0x7fffffff;
  const scoped = tlv(0x30, Buffer.concat([octs(u.engine), octs(''), pduOf(id, pduTag, oids, extra)]));
  const r = await udp(dev, v3msg(dev, id, scoped, level, v.user), (buf) => {
    const m = mine(dev, id)(buf);
    if (!m || !m.pdu) return undefined;
    return m.pdu.tag === 0xa8 || m.authed || !level ? m : undefined; // 서명이 맞지 않는 응답은 버린다 (거절 이유를 알리는 Report 는 서명 없이 오기도 한다)
  }).catch((e) => { throw e.timeout && level === 3 && !u.ok ? new Error('장비가 v3 요청에 답하지 않음 (주소 · 사용자는 맞음 — 암호화암호나 암호화방식이 다를 가능성이 큼)') : e; }); // 엔진 ID 는 받았는데 암호화한 요청에만 답이 없는 경우
  if (r.pdu.tag === 0xa8) { // Report: 장비가 요청을 받아들이지 않은 이유
    const oid = String((r.pdu.out[0] || [])[0] || ''), n = oid.startsWith('1.3.6.1.6.3.15.1.1.') ? Number(oid.split('.')[9]) : 0;
    if (n === 2 && r.authed && !again) { u.boots = r.boots; u.time = r.time; u.at = Date.now(); return requestV3(dev, pduTag, oids, extra, true); } // 시계를 다시 맞추고 한 번만 더
    if (dev.usm === u) dev.usm = null;
    if (n === 4 && !again) return requestV3(dev, pduTag, oids, extra, true);
    throw new Error(REPORT[n] || `장비가 v3 요청을 거절함 (${oid.slice(0, 60)})`);
  }
  if (r.authed && (r.boots > u.boots || (r.boots === u.boots && r.time > u.time + Math.floor((Date.now() - u.at) / 1000)))) { u.boots = r.boots; u.time = r.time; u.at = Date.now(); }
  u.ok = true;
  return failed(r.pdu);
}
const request = (dev, pduTag, oids, extra) => (dev.v3 ? requestV3(dev, pduTag, oids, extra) : requestV2(dev, pduTag, oids, extra));

// 표의 한 열을 끝까지 읽는다 (GetBulk)
async function walk(dev, base) {
  const out = new Map(); let next = base;
  for (let round = 0; round < 40; round++) {
    const rows = await request(dev, 0xa5, [next], [0, 25]);
    let more = false;
    for (const [oid, v] of rows) { if (!oid.startsWith(base + '.') || v == null) return out; out.set(oid.slice(base.length + 1), v); next = oid; more = true; }
    if (!more) break;
  }
  return out;
}

// ---------- 장비 자체의 상태: CPU · 메모리 · 저장 공간 · 온도 ----------
// 장비가 답하지 않는 항목은 그냥 빠진다. 없는 항목은 10분 동안 다시 묻지 않아 장비에 부담을 주지 않는다.
const HR_CPU = '1.3.6.1.2.1.25.3.3.1.2', HR_STO = '1.3.6.1.2.1.25.2.3.1', HR_TYPE = '1.3.6.1.2.1.25.2.1';
const CISCO_CPU = '1.3.6.1.4.1.9.9.109.1.1.1.1.8', SENSOR = '1.3.6.1.2.1.99.1.1.1';
const RECHECK = 10 * 60000;
async function probe(dev, key, fn) {
  const c = dev.caps || (dev.caps = {});
  if (c[key] > Date.now()) return null;
  let r = null, broke = false;
  try { r = await fn(); } catch { broke = true; }
  if (r != null) { c[key] = 0; c[key + 'Ok'] = true; } else if (!(broke && c[key + 'Ok'])) c[key] = Date.now() + (c[key + 'Ok'] ? 60000 : RECHECK); // 잘 되던 항목: 한 번 실패하면 다음 회차에, 값이 비어 오면(재부팅 직후 등) 1분 뒤에 다시 묻는다
  return r;
}
const u32 = (v) => (v < 0 ? v + 2 ** 32 : v) || 0; // 아주 큰 값이 음수로 넘어온 경우
const avgPct = (m) => { const v = [...m.values()].filter((x) => typeof x === 'number' && x >= 0 && x <= 100); return v.length ? { cpu: v.reduce((a, x) => a + x, 0) / v.length, cpuN: v.length } : null; };
async function temps(dev) {
  const c = dev.caps;
  if (!c.sens || Date.now() > c.sensAt) { // 어떤 센서가 온도(섭씨)인지는 가끔만 다시 확인한다
    const type = await walk(dev, SENSOR + '.1');
    const idx = [...type].filter(([, t]) => t === 8).map(([i]) => i).slice(0, 16);
    const meta = idx.length ? await request(dev, 0xa0, idx.flatMap((i) => [`${SENSOR}.2.${i}`, `${SENSOR}.3.${i}`])) : [];
    c.sens = idx.map((i, k) => ({ i, scale: (meta[k * 2] || [])[1] || 9, prec: (meta[k * 2 + 1] || [])[1] || 0 }));
    c.sensAt = Date.now() + RECHECK;
  }
  if (!c.sens.length) return null;
  const r = await request(dev, 0xa0, c.sens.flatMap((s) => [`${SENSOR}.4.${s.i}`, `${SENSOR}.5.${s.i}`]));
  const out = [];
  c.sens.forEach((s, k) => {
    const v = (r[k * 2] || [])[1], st = (r[k * 2 + 1] || [])[1];
    if (typeof v !== 'number' || (st != null && st !== 1)) return; // 값이 없거나 센서가 정상이 아님
    const deg = v * 10 ** (3 * (s.scale - 9) - s.prec);
    if (deg > -60 && deg < 200) out.push(deg);
  });
  return out.length ? out : null;
}
async function health(dev) {
  const h = {};
  const [cpu, sto, temp] = await Promise.all([
    probe(dev, 'cpu', async () => avgPct(await walk(dev, HR_CPU))),
    probe(dev, 'sto', async () => { const [type, descr, unit, size, used] = await Promise.all([2, 3, 4, 5, 6].map((c) => walk(dev, `${HR_STO}.${c}`))); return size.size ? { type, descr, unit, size, used } : null; }),
    probe(dev, 'temp', () => temps(dev)), // ENTITY-SENSOR-MIB — 실제 장비로는 아직 확인하지 못함
  ]);
  if (cpu) Object.assign(h, cpu, { cpuSrc: 'hr' });
  else { const c = await probe(dev, 'cisco', async () => avgPct(await walk(dev, CISCO_CPU))); if (c) Object.assign(h, c, { cpuSrc: 'cisco' }); } // 표준 값이 없을 때만 시스코 방식(5분 평균) — 실제 장비로는 아직 확인하지 못함
  if (sto) {
    let ram = null, cache = 0, shared = 0; const disks = [];
    for (const [i, sz] of sto.size) {
      const unit = u32(sto.unit.get(i)) || 1, size = u32(sz) * unit, used = u32(sto.used.get(i)) * unit, type = String(sto.type.get(i) || ''), name = String(sto.descr.get(i) || '');
      if (!(size > 0)) continue;
      if (type === HR_TYPE + '.2') { ram = ram || { size: 0, used: 0 }; ram.size += size; ram.used += used; } // 메모리(RAM)
      else if (type === HR_TYPE + '.1' && /^(memory buffers|cached memory)$/i.test(name)) cache += used; // 리눅스 계열: 언제든 비울 수 있는 캐시
      else if (type === HR_TYPE + '.1' && /^shared memory$/i.test(name)) shared += used; // 캐시로 세지만 비울 수 없는 것 (tmpfs 등)
      else if ([4, 9, 10].some((t) => type === `${HR_TYPE}.${t}`)) disks.push({ name: name.slice(0, 60), size, used }); // 디스크 · 플래시 · 네트워크 디스크
    }
    if (ram) { cache = Math.max(0, cache - shared); if (cache >= ram.used) cache = 0; h.memTotal = ram.size; h.memUsed = ram.used - cache; h.memCache = cache; }
    if (disks.length) h.disks = disks.sort((a, b) => b.used / b.size - a.used / a.size).slice(0, 20);
  }
  if (temp) { h.temp = Math.max(...temp); h.tempN = temp.length; }
  return Object.keys(h).length ? h : null;
}

const IF = '1.3.6.1.2.1.2.2.1', IFX = '1.3.6.1.2.1.31.1.1.1';
async function poll(dev) {
  const sys = await request(dev, 0xa0, ['1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.3.0', '1.3.6.1.2.1.1.5.0', '1.3.6.1.2.1.25.1.1.0']);
  const none = () => new Map(), extra = Promise.all([IF + '.13', IF + '.19', IFX + '.7', IFX + '.11', IFX + '.18', IF + '.7'].map((o) => walk(dev, o).catch(none))); // 버린 패킷 · 패킷 수 · 포트에 적어 둔 설명 · 관리자가 켜 둔 것인지. 없는 장비도 있다
  const [descr, oper, speed, inErr, outErr, name, hcIn, hcOut, hiSpeed, hw] = await Promise.all([walk(dev, IF + '.2'), walk(dev, IF + '.8'), walk(dev, IF + '.5'), walk(dev, IF + '.14'), walk(dev, IF + '.20'), walk(dev, IFX + '.1'), walk(dev, IFX + '.6'), walk(dev, IFX + '.10'), walk(dev, IFX + '.15'), health(dev).catch(() => null)]);
  const in32 = hcIn.size ? null : await walk(dev, IF + '.10'), out32 = hcOut.size ? null : await walk(dev, IF + '.16');
  const [inDrop, outDrop, inPkt, outPkt, alias, admin] = await extra;
  const now = Date.now(), cur = new Map(), ifs = [];
  for (const [i, d] of descr) {
    const rx = (hcIn.size ? hcIn : in32).get(i) || 0, tx = (hcOut.size ? hcOut : out32).get(i) || 0, ie = inErr.get(i) || 0, oe = outErr.get(i) || 0;
    const dr = (inDrop.get(i) || 0) + (outDrop.get(i) || 0), ip = inPkt.get(i) || 0, op = outPkt.get(i) || 0;
    cur.set(i, { rx, tx, ie, oe, dr, ip, op });
    const p = dev.prev && dev.prev.map.get(i), dt = p ? (now - dev.prev.t) / 1000 : 0;
    const rate = (a, b) => (p && dt > 0 && a >= b ? ((a - b) * 8) / dt : 0); // 카운터가 되돌아가면(재부팅 · 넘침) 그 회차는 0
    ifs.push({ i: Number(i), name: String(name.get(i) || d).slice(0, 60), up: oper.get(i) === 1, speed: (hiSpeed.get(i) || 0) * 1e6 || speed.get(i) || 0, inBps: p ? rate(rx, p.rx) : 0, outBps: p ? rate(tx, p.tx) : 0, errs: p ? Math.max(0, ie - p.ie) + Math.max(0, oe - p.oe) : 0,
      drops: p ? Math.max(0, dr - p.dr) : 0, inPps: p ? rate(ip, p.ip) / 8 : 0, outPps: p ? rate(op, p.op) / 8 : 0, alias: String(alias.get(i) || '').slice(0, 80) || undefined, off: admin.get(i) === 2 || undefined });
  }
  dev.prev = { t: now, map: cur };
  // 켜진 지: 장비 전체가 켜진 시간(hrSystemUptime)을 알려 주면 그것을, 아니면 SNMP 기능이 켜진 시간(sysUpTime)을 쓴다
  return { descr: String(sys[0][1] || '').slice(0, 200), uptime: (((sys[3] || [])[1] || sys[1][1] || 0)) * 10, sysName: String(sys[2][1] || ''), sec: secOf(dev), ifs: ifs.slice(0, 200), ...(hw ? { health: hw } : {}) };
}
async function send(body) {
  try {
    const r = await toCollector('/ingest', { method: 'POST', headers: { 'content-type': 'application/json', ...(KEY ? { 'x-watching-key': KEY } : {}) }, body: JSON.stringify(body), timeout: 5000 });
    if (r.status === 401) console.error('[watching] 수집 서버가 키를 거부했습니다 (WATCHING_KEY 확인)');
  } catch (e) { if (!send.warned) { send.warned = true; console.error('[watching] 수집 서버에 보내지 못했습니다: ' + e.message); } }
}
// 장비 한 대를 읽어 보낸다. 읽는 중에 또 부르면(트랩) 끝난 뒤 한 번 더 읽는다
async function pollOne(dev, byTrap) {
  if (dev.busy) { if (byTrap) dev.kick = true; return; }
  dev.busy = true;
  try { await send({ type: 'snmp', agent: dev.name, host: dev.host, agentV: AGENT_V, from: require('os').hostname(), node: process.version, ...(await poll(dev)) }); dev.bad = false; }
  catch (e) { if (!dev.bad) console.error(`[watching] ${dev.name} (${dev.host}): ${e.message}`); dev.bad = true; dev.prev = null; dev.usm = null; await send({ type: 'snmp', agent: dev.name, host: dev.host, down: e.message }); }
  dev.busy = false;
  if (dev.kick) { dev.kick = false; pollOne(dev, true); }
}
async function tick() { for (const dev of devices) await pollOne(dev); }

// ---------- 트랩 받기: 장비가 스스로 보내는 알림 (v1 · v2c) ----------
const LINK = ['1.3.6.1.6.3.1.1.5.3', '1.3.6.1.6.3.1.1.5.4']; // 포트 내려감 · 올라옴
// 트랩에 실려 온 값을 사람이 읽을 글자로
function shown(buf, f) {
  const b = buf.subarray(f.start, f.end);
  if (f.tag === 0x40) return [...b].join('.'); // IP 주소
  if (f.tag === 0x04) return (b.every((x) => x === 9 || x === 10 || x === 13 || (x >= 32 && x !== 127)) ? b.toString('utf8') : [...b].map((x) => x.toString(16).padStart(2, '0')).join(':')).slice(0, 200);
  const v = value(buf, f);
  return v == null ? '' : String(v).slice(0, 200);
}
const warned = new Set();
const warnOnce = (k, text) => { if (warned.size < 50 && !warned.has(k)) { warned.add(k); console.error('[watching] ' + text); } };
function onTrap(buf, from, sock) {
  const top = read(buf, 0), ver = read(buf, top.start), vn = value(buf, ver);
  if (vn !== 0 && vn !== 1) return; // v3 트랩은 받지 않는다
  const com = read(buf, ver.end), pd = read(buf, com.end);
  let dev = devices.find((d) => d.ips.has(from.address)), oid = '', uptime = 0, vars = [];
  if (vn === 1 && (pd.tag === 0xa7 || pd.tag === 0xa6)) { // v2c 트랩 · 인폼
    const rid = read(buf, pd.start), es = read(buf, rid.end), ei = read(buf, es.end);
    for (const [o, v] of bindsRead(buf, read(buf, ei.end), shown)) {
      if (o === '1.3.6.1.2.1.1.3.0') uptime = Number(v) || 0; else if (o === '1.3.6.1.6.3.1.1.4.1.0') oid = String(v); else vars.push([o, v == null ? '' : v]);
    }
  } else if (vn === 0 && pd.tag === 0xa4) { // v1 트랩: 정해진 종류 번호를 v2 의 이름표로 바꾼다
    const ent = read(buf, pd.start), addr = read(buf, ent.end), gen = read(buf, addr.end), spec = read(buf, gen.end), ts = read(buf, spec.end);
    const g = value(buf, gen);
    oid = g >= 0 && g <= 5 ? '1.3.6.1.6.3.1.1.5.' + (g + 1) : `${value(buf, ent)}.0.${value(buf, spec)}`;
    uptime = value(buf, ts) || 0;
    vars = bindsRead(buf, read(buf, ts.end), shown).map(([o, v]) => [o, v == null ? '' : v]);
    if (!dev) dev = devices.find((d) => d.ips.has(shown(buf, addr)));
  } else return;
  if (!dev) return warnOnce('src:' + from.address, `등록되지 않은 주소 ${from.address} 에서 온 트랩을 버렸습니다 (WATCHING_SNMP 의 장비 주소와 다르면 WATCHING_SNMP_TRAP_FROM="이름=${from.address}" 로 알려 주세요)`);
  const community = buf.subarray(com.start, com.end).toString();
  if (!(TRAP_COMM ? community === TRAP_COMM : dev.community && community === dev.community)) return warnOnce('com:' + dev.name, `${dev.name}: 커뮤니티가 맞지 않는 트랩을 버렸습니다 (WATCHING_SNMP_TRAP_COMMUNITY 확인)`);
  if (pd.tag === 0xa6) { const ack = Buffer.from(buf); ack[com.end] = 0xa2; sock.send(ack, from.port, from.address, () => {}); } // 인폼은 받았다고 답해 줘야 장비가 다시 보내지 않는다
  const now = Date.now();
  if (!dev.trapAt || now - dev.trapAt > 10000) { dev.trapAt = now; dev.trapN = 0; }
  if (++dev.trapN > 30) return; // 한 장비가 쏟아내면 10초에 30건까지만 전한다
  send({ type: 'snmp', agent: dev.name, host: dev.host, trap: { oid: oid.slice(0, 120), v: vn + 1, from: from.address, uptime: uptime * 10, vars: vars.slice(0, 20).map(([o, v]) => [String(o).slice(0, 120), String(v).slice(0, 200)]) } });
  if (LINK.includes(oid)) { clearTimeout(dev.trapTimer); dev.trapTimer = setTimeout(() => pollOne(dev, true), 500); } // 포트 상태가 바뀌었다니 기다리지 않고 바로 다시 읽는다
}
for (const d of devices) d.ips = new Set([d.host, ...(d.trapFrom ? [].concat(d.trapFrom).map(String) : [])]);
if (TRAP_PORT) {
  for (const s of String(process.env.WATCHING_SNMP_TRAP_FROM || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const [n, ip] = s.split('=').map((x) => x.trim()), d = devices.find((x) => x.name === n);
    if (d && ip) d.ips.add(ip); else console.error(`[watching] WATCHING_SNMP_TRAP_FROM 의 "${s.slice(0, 60)}" 을(를) 알 수 없습니다 (이름=보내는주소)`);
  }
  for (const d of devices) require('dns').lookup(d.host, { all: true }, (e, list) => { if (!e) for (const a of list) d.ips.add(a.address); }); // 이름으로 적은 장비의 실제 주소
  const sock = dgram.createSocket('udp4');
  sock.on('message', (buf, from) => { try { onTrap(buf, from, sock); } catch {} }); // 깨진 트랩은 조용히 버린다
  sock.on('error', (e) => console.error(`[watching] 트랩 포트 ${TRAP_PORT} 문제: ${e.message}`));
  sock.bind(TRAP_PORT, () => console.log(`[watching] UDP ${TRAP_PORT} 포트에서 장비 알림(트랩)을 받습니다`));
}
console.log(`[watching] 네트워크 장비 ${devices.length}대를 ${EVERY / 1000}초마다 읽습니다: ${devices.map((d) => `${d.name}(${d.host}, ${secOf(d)})`).join(', ')}`);
tick(); setInterval(tick, EVERY);
