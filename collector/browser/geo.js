// 접속 지역: 방문자의 IP 주소를 나라(와 도시)로 바꾼다.
//   - IP 주소 자체는 어디에도 저장하지 않는다. 바꾼 결과(나라 코드 · 도시 이름)만 방문 기록에 남긴다.
//   - 지역 데이터는 DB-IP 의 무료판(IP to Country Lite, CC BY 4.0)을 쓴다. 관리자가 화면에서 "지역 데이터 받기"를 눌러야 내려받는다.
//     직접 넣을 수도 있다: <데이터 폴더>/geo/ 아래에 dbip-country-lite-*.csv(.gz) 또는 dbip-city-lite-*.csv(.gz).
//   - 파일 형식: 시작IP,끝IP,나라코드   또는   시작IP,끝IP,대륙,나라코드,지방,도시,위도,경도
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const net = require('node:net');

const SOURCE = 'https://download.db-ip.com/free/';
const MAX_FILE = 400 * 1024 * 1024; // 풀어 놓은 크기

module.exports = function createGeo({ dataDir }) {
  const dir = path.join(dataDir, 'geo');
  let v4 = null; // { start: Uint32Array, end: Uint32Array, cc: Uint16Array, city: Int32Array|null }
  let v6 = []; // [시작(BigInt), 끝(BigInt), 나라 번호, 도시 번호] — 시작 순
  let names = []; // 나라 코드 표
  let cities = []; // 도시 이름 표
  let info = { loaded: false, rows: 0, file: '', kind: '', at: 0, error: '' };
  let busy = false;

  const v4num = (ip) => { const p = ip.split('.'); return ((+p[0] << 24) | (+p[1] << 16) | (+p[2] << 8) | +p[3]) >>> 0; };
  function v6num(ip) {
    let s = ip;
    const pct = s.indexOf('%');
    if (pct >= 0) s = s.slice(0, pct);
    const dot = s.lastIndexOf('.');
    if (dot >= 0) { // 끝이 IPv4 모양인 주소
      const cut = s.lastIndexOf(':');
      const n = v4num(s.slice(cut + 1));
      s = s.slice(0, cut + 1) + (n >>> 16).toString(16) + ':' + (n & 0xffff).toString(16);
    }
    const [head, tail] = s.split('::');
    const a = head ? head.split(':') : [];
    const b = tail != null && tail !== '' ? tail.split(':') : [];
    const mid = tail != null ? new Array(Math.max(0, 8 - a.length - b.length)).fill('0') : [];
    let n = 0n;
    for (const h of [...a, ...mid, ...b]) n = (n << 16n) | BigInt(parseInt(h || '0', 16) || 0);
    return n;
  }

  // 사설망 · 자기 자신 · 예약 주소
  function isPrivate(ip) {
    if (net.isIPv4(ip)) {
      const n = v4num(ip), a = n >>> 24, b = (n >>> 16) & 255;
      return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
    }
    const low = ip.toLowerCase();
    return low === '::1' || low === '::' || low.startsWith('fe80:') || low.startsWith('fc') || low.startsWith('fd');
  }

  function parse(text, file) {
    const s4 = [], e4 = [], c4 = [], t4 = [];
    const six = [];
    const ccIdx = new Map(), cityIdx = new Map();
    const ccs = [], cts = [''];
    cityIdx.set('', 0);
    let hasCity = false, bad = 0, rows = 0;
    let at = 0;
    while (at < text.length) {
      let nl = text.indexOf('\n', at);
      if (nl < 0) nl = text.length;
      const line = text.slice(at, nl).trim();
      at = nl + 1;
      if (!line) continue;
      // 도시 이름에 쉼표가 들어가면 따옴표로 감싸여 있다
      const f = line.includes('"') ? line.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((x) => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')) : line.split(',');
      const a = f[0], b = f[1];
      let cc, city = '';
      if (f.length >= 6) { cc = f[3]; city = f[5] || ''; hasCity = true; } else cc = f[2];
      if (!a || !b || !/^[A-Z]{2}$/.test(cc || '')) { if (++bad > 1000 && bad > rows) throw new Error('지역 데이터 형식이 아닙니다'); continue; }
      let ci = ccIdx.get(cc);
      if (ci == null) { ci = ccs.length; ccs.push(cc); ccIdx.set(cc, ci); }
      let ti = 0;
      if (city) { ti = cityIdx.get(city); if (ti == null) { ti = cts.length; cts.push(city.slice(0, 60)); cityIdx.set(city, ti); } }
      if (net.isIPv4(a) && net.isIPv4(b)) { s4.push(v4num(a)); e4.push(v4num(b)); c4.push(ci); t4.push(ti); } else if (a.includes(':') && b.includes(':')) six.push([v6num(a), v6num(b), ci, ti]);
      else { bad++; continue; }
      rows++;
    }
    if (rows < 1000) throw new Error('지역 데이터가 너무 작습니다 (' + rows + '줄)');
    // 파일은 시작 주소 순으로 되어 있지만, 아니어도 되게 정렬한다
    const order = s4.map((_, i) => i).sort((x, y) => s4[x] - s4[y]);
    v4 = { start: Uint32Array.from(order, (i) => s4[i]), end: Uint32Array.from(order, (i) => e4[i]), cc: Uint16Array.from(order, (i) => c4[i]), city: hasCity ? Int32Array.from(order, (i) => t4[i]) : null };
    v6 = six.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
    names = ccs; cities = cts;
    let at2 = 0;
    try { at2 = fs.statSync(file).mtimeMs; } catch {}
    info = { loaded: true, rows, file: path.basename(file), kind: hasCity ? 'city' : 'country', at: at2, error: '' };
  }

  function readFile(file) {
    let buf = fs.readFileSync(file);
    if (file.endsWith('.gz')) buf = zlib.gunzipSync(buf, { maxOutputLength: MAX_FILE });
    return buf.toString('utf8');
  }

  // 폴더에서 가장 좋은 파일을 골라 읽는다 (도시판이 있으면 도시판, 같은 종류면 이름이 가장 뒤인 것 = 가장 최근 달)
  function load() {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => /\.csv(\.gz)?$/i.test(f)); } catch { }
    if (!files.length) { info = { ...info, loaded: false, error: '' }; return false; }
    files.sort((a, b) => (/city/i.test(b) - /city/i.test(a)) || (a < b ? 1 : -1));
    for (const f of files) {
      try { parse(readFile(path.join(dir, f)), path.join(dir, f)); return true; } catch (e) { info = { ...info, error: `${f}: ${e.message}` }; }
    }
    return false;
  }

  function find(ip) {
    if (net.isIPv4(ip)) {
      if (!v4) return null;
      const n = v4num(ip);
      let lo = 0, hi = v4.start.length - 1, hit = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (v4.start[mid] <= n) { hit = mid; lo = mid + 1; } else hi = mid - 1; }
      if (hit < 0 || v4.end[hit] < n) return null;
      return [v4.cc[hit], v4.city ? v4.city[hit] : 0];
    }
    if (!v6.length) return null;
    const n = v6num(ip);
    let lo = 0, hi = v6.length - 1, hit = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (v6[mid][0] <= n) { hit = mid; lo = mid + 1; } else hi = mid - 1; }
    if (hit < 0 || v6[hit][1] < n) return null;
    return [v6[hit][2], v6[hit][3]];
  }

  // 결과: { cc: 'KR', city: 'Seoul' } · 내부망은 { cc: 'LAN' } · 모르면 null
  function lookup(raw) {
    try {
      let ip = String(raw || '').trim();
      if (ip.toLowerCase().startsWith('::ffff:') && ip.includes('.')) ip = ip.slice(7);
      if (!net.isIP(ip)) return null;
      if (isPrivate(ip)) return { cc: 'LAN', city: '' };
      if (!info.loaded) return null;
      const r = find(ip);
      return r && names[r[0]] !== 'ZZ' ? { cc: names[r[0]], city: cities[r[1]] || '' } : null; // ZZ = 데이터에 나라가 없는 구간
    } catch { return null; }
  }

  // DB-IP 무료판(나라)을 내려받아 넣는다. 이번 달 파일이 아직 없으면 지난달 것을 받는다.
  async function download() {
    if (busy) throw new Error('이미 받는 중입니다');
    busy = true;
    try {
      const now = new Date();
      const months = [0, 1, 2].map((back) => { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; });
      let last = '';
      for (const m of months) {
        const name = `dbip-country-lite-${m}.csv.gz`;
        let res;
        try { res = await fetch(SOURCE + name, { signal: AbortSignal.timeout(120000) }); } catch (e) { last = '내려받는 곳에 연결하지 못했습니다 (' + (e.cause && e.cause.code ? e.cause.code : e.message) + ')'; continue; }
        if (!res.ok) { last = `내려받는 곳이 ${res.status} 로 답했습니다`; continue; }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 100000 || buf.length > 200 * 1024 * 1024) { last = '받은 파일 크기가 이상합니다'; continue; }
        const text = zlib.gunzipSync(buf, { maxOutputLength: MAX_FILE }).toString('utf8');
        const keep = { v4, v6, names, cities, info };
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, name);
        try { parse(text, file); } catch (e) { ({ v4, v6, names, cities, info } = keep); throw e; } // 형식이 다르면 쓰던 것을 그대로 둔다
        fs.writeFileSync(file, buf);
        for (const old of fs.readdirSync(dir)) if (/^dbip-country-lite-.*\.csv\.gz$/.test(old) && old !== name) { try { fs.unlinkSync(path.join(dir, old)); } catch {} }
        info.at = Date.now();
        return status();
      }
      throw new Error(last || '받지 못했습니다');
    } finally {
      busy = false;
    }
  }

  const status = () => ({ ...info, busy, source: 'DB-IP (IP to Country Lite, CC BY 4.0)', sourceUrl: 'https://db-ip.com' });

  load();
  return { lookup, isPrivate, status, download, load };
};
