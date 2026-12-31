// Watching 서버 에이전트
// 서버 에이전트: 설치된 서버의 자원 사용량을 수집해 수집 서버로 보낸다. (Windows · Linux)
//  - 자원(CPU·메모리·디스크): 2초마다
//  - 프로세스·네트워크: 10초마다
//
// 설정: 이 파일 옆의 watching.conf (JSON) 또는 환경 변수. 환경 변수가 우선한다.
//   { "collector": "http://수집서버:7700", "key": "프로젝트 키", "name": "서버 이름", "autoUpdate": false }
//   더 넣을 수 있는 것: "logs": [로그 파일], "disks": ["/", "/data"], "ca": "인증서 파일" (설치 스크립트를 다시 돌려도 지워지지 않는다)
// 설치: 수집 서버의 /install.sh (리눅스), /install.ps1 (윈도우) 가 이 파일을 내려받아 서비스로 등록한다.
//   WATCHING_URL, WATCHING_KEY, WATCHING_AGENT
// 외부 패키지 없이 이 파일 하나로 동작하므로, 대상 서버에는 Node.js와 이 파일만 있으면 된다.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const crypto = require('node:crypto');

let conf = {};
try {
  conf = JSON.parse(fs.readFileSync(process.env.WATCHING_CONF || path.join(__dirname, 'watching.conf'), 'utf8').replace(/^\uFEFF/, ''));
} catch {
  /* 설정 파일이 없으면 기본값 */
}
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
// 수집 서버 호출. 수집 서버가 자체 서명 인증서를 쓰면 그 인증서 파일을 WATCHING_CA 로 알려 준다.
// (공인 인증서면 아무 설정 없이 https:// 주소만 적으면 된다)
let CA = null;
try {
  const caFile = process.env.WATCHING_CA || conf.ca || '';
  if (caFile) CA = require('node:fs').readFileSync(caFile);
} catch (e) {
  console.error(`[watching] 인증서 파일을 읽을 수 없습니다: ${e.message}`);
}
function callCollector(url, { method = 'GET', headers = {}, body } = {}) {
  if (!CA || !url.startsWith('https:')) return fetch(url, { method, headers, body, signal: AbortSignal.timeout(10000) });
  return new Promise((resolve, reject) => {
    const req = require('node:https').request(url, { method, headers, ca: CA, timeout: 10000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => text }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}
const AGENT = process.env.WATCHING_AGENT || conf.name || os.hostname();
// 버전: 이 파일 내용의 지문. 수집 서버에 올라온 파일과 다르면 새 버전이 있다는 뜻이다.
const fingerprint = (text) => crypto.createHash('sha1').update(text.replace(/\r\n/g, '\n')).digest('hex').slice(0, 7);
const VERSION = fingerprint(fs.readFileSync(__filename, 'utf8'));
const AUTO_UPDATE = process.env.WATCHING_AUTO_UPDATE ? process.env.WATCHING_AUTO_UPDATE === '1' : conf.autoUpdate === true;
const UPDATE_MS = Math.max(10, Number(process.env.WATCHING_UPDATE_SEC || 300)) * 1000;
const RESOURCE_MS = 2000;
const PROCESS_MS = 10000;
const LINUX = process.platform === 'linux';
const WINDOWS = process.platform === 'win32';
const OS_LABEL = WINDOWS ? 'Windows' : LINUX ? 'Linux' : process.platform;
// 윈도우에서 바깥 프로그램을 이름만으로 띄우면(powershell.exe) 지금 폴더나 PATH 에 누가 놓아 둔 같은 이름의 파일이 먼저 실행될 수 있다.
// 에이전트는 SYSTEM 권한으로 돌기 때문에, 항상 윈도우 폴더 안의 전체 경로로 띄우고 작업 폴더도 그곳으로 둔다.
const SYS32 = WINDOWS ? path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32') : '';
const POWERSHELL = WINDOWS ? path.join(SYS32, 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '';
const CHILD_CWD = WINDOWS ? { cwd: SYS32 } : {};

// 서버의 고정 정보 (대시보드의 "시스템 정보"에 표시)
function osName() {
  if (LINUX) {
    try {
      const m = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(fs.readFileSync('/etc/os-release', 'utf8'));
      if (m) return `${m[1]} (커널 ${os.release()})`;
    } catch {
      /* 아래 기본값 사용 */
    }
  }
  return `${typeof os.version === 'function' ? os.version() : OS_LABEL} (${os.release()})`;
}
const INFO = {
  host: os.hostname(),
  release: osName(),
  arch: os.arch(),
  cpuModel: ((os.cpus()[0] || {}).model || '').trim(),
  ips: Object.values(os.networkInterfaces()).flat().filter((i) => i && !i.internal && i.family === 'IPv4').map((i) => i.address).slice(0, 3),
  agent: `${VERSION} · Node.js ${process.version}${AUTO_UPDATE ? ' · 자동 업데이트' : ''}`,
};
let procCount = 0;

let warned = '';
// 수집 서버에 닿지 않는 동안의 서버 지표는 모아 두었다가(최대 600건) 다시 닿으면 원래 시각으로 보낸다. 그래프에 빈 구간이 생기지 않는다.
const heldSamples = [];
let draining = false;
function keepSample(p) {
  if (p.type !== 'server') return;
  heldSamples.push(p);
  if (heldSamples.length > 600) heldSamples.shift();
}
function post(payload) {
  return toCollector('/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-watching-key': KEY },
    body: JSON.stringify({ agent: AGENT, ...payload, now: Date.now() }), // at = 잰 시각, now = 보낸 시각
  });
}
async function drainSamples() {
  if (draining) return;
  draining = true;
  try {
    while (heldSamples.length) {
      const r = await post(heldSamples[0]);
      if (r.status >= 500) break;
      heldSamples.shift();
    }
  } catch {}
  draining = false;
}
function send(payload) {
  if (payload.type === 'server') payload = { ...payload, at: Date.now() };
  if (payload.type === 'server' && heldSamples.length) { keepSample(payload); drainSamples(); return; } // 밀린 것부터 순서대로
  post(payload)
    .then((r) => {
      if (r.status >= 500) keepSample(payload);
      // 키가 틀리면 조용히 버려지지 않도록 한 번만 알린다
      if (r.status === 401 && warned !== '401') {
        warned = '401';
        console.error('수집 서버가 프로젝트 키를 거부했습니다. watching.conf 의 key 를 확인하세요.');
      } else if (r.ok && warned) {
        warned = '';
        console.log('수집 서버 연결됨');
      }
    })
    .catch(() => {
      keepSample(payload);
      // 수집 서버가 내려가 있어도 에이전트는 계속 돈다
      if (warned !== 'down') {
        warned = 'down';
        console.error(`수집 서버에 연결할 수 없습니다: ${URLS.join(', ')} (계속 재시도)`);
      }
    });
}

// ---------- 컨테이너 자원 한도 (cgroup v2) ----------
// 컨테이너 안에서 /proc 의 CPU·메모리는 컨테이너가 아니라 그 밑의 호스트 전체 값이다.
// 한도가 걸려 있으면 그 한도를 "이 서버의 크기"로 보고, 사용량도 컨테이너 것만 잰다.
const CG = '/sys/fs/cgroup';
const readCg = (name) => {
  try {
    return fs.readFileSync(`${CG}/${name}`, 'utf8').trim();
  } catch {
    return null;
  }
};
function cgroupLimits() {
  if (!LINUX) return {};
  const out = {};
  const cpuMax = readCg('cpu.max'); // "쿼터 주기" 또는 "max 주기"
  if (cpuMax && !cpuMax.startsWith('max')) {
    const [quota, period] = cpuMax.split(' ').map(Number);
    if (quota > 0 && period > 0) out.cpus = quota / period;
  }
  const memMax = readCg('memory.max');
  if (memMax && memMax !== 'max') out.mem = Number(memMax);
  return out;
}
const LIMIT = cgroupLimits();
const cgCpuUsec = () => {
  const m = /usage_usec (\d+)/.exec(readCg('cpu.stat') || '');
  return m ? Number(m[1]) : null;
};
let prevCg = LIMIT.cpus ? { t: Date.now(), usec: cgCpuUsec() } : null;

// ---------- CPU ----------
let prevCpus = os.cpus();
function cpuUsage() {
  if (prevCg && prevCg.usec != null) {
    // 한도가 걸린 컨테이너: 쓴 CPU 시간 ÷ (경과 시간 × 한도 코어 수)
    const now = Date.now();
    const usec = cgCpuUsec();
    const elapsedUsec = (now - prevCg.t) * 1000;
    const cpu = usec != null && elapsedUsec > 0 ? Math.min(100, ((usec - prevCg.usec) / elapsedUsec / LIMIT.cpus) * 100) : 0;
    prevCg = { t: now, usec: usec ?? prevCg.usec };
    return { cpu: Math.max(0, cpu), cores: [], cpuCount: LIMIT.cpus };
  }
  const cur = os.cpus();
  let idleAll = 0;
  let totalAll = 0;
  const cores = cur.map((c, i) => {
    const p = prevCpus[i] ? prevCpus[i].times : c.times;
    const idle = c.times.idle - p.idle;
    const total = Object.keys(c.times).reduce((s, k) => s + (c.times[k] - p[k]), 0);
    idleAll += idle;
    totalAll += total;
    return total > 0 ? Math.round((1 - idle / total) * 100) : 0;
  });
  prevCpus = cur;
  return { cpu: totalAll > 0 ? (1 - idleAll / totalAll) * 100 : 0, cores };
}

// ---------- 메모리 ----------
function memUsage() {
  if (LIMIT.mem) {
    const used = Number(readCg('memory.current'));
    if (used > 0) return { memTotal: LIMIT.mem, memUsed: used };
  }
  const total = os.totalmem();
  if (LINUX) {
    // 리눅스의 "free"는 캐시를 뺀 값이라 실제보다 부족해 보인다. MemAvailable 을 쓴다.
    try {
      const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
      if (m) return { memTotal: total, memUsed: total - Number(m[1]) * 1024 };
    } catch {
      /* 아래 기본값 사용 */
    }
  }
  return { memTotal: total, memUsed: total - os.freemem() };
}

// ---------- 디스크 ----------
// 리눅스: / 만 보면 따로 붙인 디스크(/data, /var/lib/… )가 가득 차도 모른다. 붙어 있는 실제 파일 시스템을 모두 잰다.
//   - 가짜 파일 시스템(proc · tmpfs · cgroup …)과 스냅 · 컨테이너 내부용 경로는 뺀다
//   - 같은 디스크가 여러 곳에 붙어 있으면(bind · 컨테이너 볼륨) 한 번만 센다
//   - 네트워크 저장소(NFS · CIFS …)는 서버가 죽으면 용량을 묻는 것만으로 에이전트가 멈출 수 있어 기본으로는 뺀다
// 직접 정하려면 WATCHING_DISKS="/,/data,/mnt/nas" 또는 watching.conf 의 "disks": ["/", "/data"] (윈도우는 "C:,D:"). 정하면 적은 것만 잰다.
const DISKS = (process.env.WATCHING_DISKS ? process.env.WATCHING_DISKS.split(',') : Array.isArray(conf.disks) ? conf.disks : []).map((s) => String(s).trim()).filter(Boolean).slice(0, 16);
const SKIP_FS = /^(proc|sysfs|tmpfs|devtmpfs|devpts|ramfs|rootfs|squashfs|cgroup2?|nsfs|securityfs|debugfs|tracefs|configfs|pstore|bpf|mqueue|hugetlbfs|autofs|binfmt_misc|efivarfs|selinuxfs|rpc_pipefs|nfsd|fusectl|iso9660|udf|cramfs|erofs|nfs4?|cifs|smb3|smbfs|afs|ceph|glusterfs|lustre|9p|fuse\.(lxcfs|gvfsd-fuse|portal|snapfuse|rofiles-fuse|sshfs|glusterfs|ceph|s3fs|rclone))$/;
const SKIP_PATH = /^\/(proc|sys|dev|run|snap)(\/|$)|^\/var\/lib\/(docker|containers|kubelet|containerd|lxcfs|snapd)\/|^\/var\/snap\//;
function linuxMounts() {
  let text;
  try { text = fs.readFileSync('/proc/mounts', 'utf8'); } catch { return ['/']; }
  const seen = new Set();
  const out = [];
  const add = (dir) => {
    try {
      const st = fs.statSync(dir);
      if (!st.isDirectory() || seen.has(st.dev)) return; // 파일 하나만 붙인 것(/etc/hosts 등)과 이미 센 디스크
      if (!(fs.statfsSync(dir).blocks > 0)) return;
      seen.add(st.dev);
      out.push(dir);
    } catch { /* 읽을 수 없는 곳 */ }
  };
  add('/');
  const dirs = [];
  for (const line of text.split('\n')) {
    const f = line.split(' ');
    if (f.length < 3 || SKIP_FS.test(f[2])) continue;
    const dir = f[1].replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))); // 공백은 \040 으로 적혀 있다
    if (dir !== '/' && !SKIP_PATH.test(dir)) dirs.push(dir);
  }
  // 같은 디스크가 여러 곳에 붙어 있으면 짧은 경로(/data)를 대표로 삼는다
  for (const dir of dirs.sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1))) if (out.length < 16) add(dir);
  return out;
}
const winMounts = () =>
  'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => `${l}:\\`).filter((p) => {
    try {
      return fs.statfsSync(p).blocks > 0;
    } catch {
      return false;
    }
  });
const findMounts = () => (DISKS.length ? DISKS.map((d) => (WINDOWS && /^[a-z]:$/i.test(d) ? d.toUpperCase() + '\\' : d)) : WINDOWS ? winMounts() : LINUX ? linuxMounts() : ['/']);
let mounts = findMounts();
// 에이전트가 켜진 뒤에 붙인 디스크도 잡히도록 리눅스에서는 1분마다 다시 찾는다
if (LINUX && !DISKS.length) setInterval(() => { mounts = findMounts(); }, 60000).unref();

function diskUsage() {
  const out = [];
  for (const m of mounts) {
    try {
      const s = fs.statfsSync(m);
      const total = s.blocks * s.bsize;
      // inode: 파일 개수의 한도. 용량이 남아도 inode 가 차면 파일을 더 만들 수 없다 (리눅스)
      out.push({ name: WINDOWS ? m.replace(/\\$/, '') : m, total, used: total - s.bfree * s.bsize, ...(s.files > 0 ? { inodes: s.files, inodesUsed: s.files - s.ffree } : {}) });
    } catch {
      /* 분리된 드라이브는 건너뜀 */
    }
  }
  return out;
}

// ---------- 디스크 I/O (리눅스) ----------
// /proc/diskstats 에서 디스크(파티션 · loop · ram 제외)의 읽기 · 쓰기 양과 바쁜 정도를 읽는다.
let ioPrev = null;
let winIo = null; // 윈도우는 PowerShell 수집 때(10초마다) 채운다
function diskIo() {
  if (!LINUX) return winIo && Date.now() - winIo.t < 40000 ? winIo.v : null;
  let text;
  try { text = fs.readFileSync('/proc/diskstats', 'utf8'); } catch { return null; }
  const now = Date.now();
  const cur = { t: now, d: {} };
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 14) continue;
    const dev = f[2];
    if (!/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(dev)) continue;
    // 읽은 양 · 쓴 양(바이트), 읽고 쓴 횟수, 기다린 시간(ms), 일하고 있던 시간(ms)
    cur.d[dev] = { rd: Number(f[5]) * 512, wr: Number(f[9]) * 512, ops: Number(f[3]) + Number(f[7]), wait: Number(f[6]) + Number(f[10]), busy: Number(f[12]) };
  }
  const p = ioPrev;
  ioPrev = cur;
  if (!p || !Object.keys(cur.d).length) return null;
  const dt = Math.max(0.5, (now - p.t) / 1000);
  const devs = [];
  for (const [name, c] of Object.entries(cur.d)) {
    const o = p.d[name];
    if (!o) continue;
    const ops = Math.max(0, c.ops - o.ops);
    devs.push({ name, read: Math.max(0, c.rd - o.rd) / dt, write: Math.max(0, c.wr - o.wr) / dt, iops: ops / dt, util: Math.min(100, Math.max(0, ((c.busy - o.busy) / (dt * 1000)) * 100)), await: ops ? Math.max(0, c.wait - o.wait) / ops : 0 });
  }
  if (!devs.length) return null;
  const sum = (k) => devs.reduce((a, d) => a + d[k], 0);
  // util · await 는 가장 나쁜 디스크의 값 (평균을 내면 한 디스크의 문제가 묻힌다)
  return { read: sum('read'), write: sum('write'), iops: sum('iops'), util: Math.max(...devs.map((d) => d.util)), await: Math.max(...devs.map((d) => d.await)), devs: devs.sort((a, b) => b.util - a.util).slice(0, 8) };
}

// ---------- 프로세스 · 네트워크 ----------
let net = { rx: 0, tx: 0 }; // bytes/sec
// ---------- GPU ----------
// NVIDIA: 드라이버에 딸린 nvidia-smi 를 한 번 띄워 두고 2초마다 한 줄씩 받는다 (윈도우·리눅스 공통).
// 그 밖의 윈도우 그래픽 카드: 프로세스 수집 때 성능 카운터로 사용률·메모리만 읽는다 (온도·전력 없음).
const gpuMap = new Map(); // 번호 -> {name, util, memUsed, memTotal, temp, power, fan, t}
let winGpus = null; // 성능 카운터로 읽은 값 {list:[{name, util, memUsed}], t}
let nvidia = false;
function watchNvidia() {
  if (process.env.WATCHING_GPU_SMI === '0') return; // nvidia-smi 를 쓰지 않고 운영체제가 주는 값만 본다
  // 윈도우: 드라이버가 깔아 두는 자리에 있을 때만 그 전체 경로로 띄운다. 리눅스: PATH 에서 찾는다.
  const smi = WINDOWS
    ? [path.join(SYS32, 'nvidia-smi.exe'), path.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe')].find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } })
    : 'nvidia-smi';
  if (!smi) return; // NVIDIA 드라이버 없음
  let child;
  try {
    child = spawn(smi, ['--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,fan.speed', '--format=csv,noheader,nounits', '-l', '2'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], ...CHILD_CWD });
  } catch {
    return;
  }
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      const f = line.split(',').map((x) => x.trim());
      if (f.length < 8 || !/^\d+$/.test(f[0])) continue;
      const num = (x) => (Number.isFinite(parseFloat(x)) ? parseFloat(x) : null);
      nvidia = true;
      gpuMap.set(f[0], { name: f[1], util: num(f[2]) || 0, memUsed: (num(f[3]) || 0) * 1048576, memTotal: (num(f[4]) || 0) * 1048576, temp: num(f[5]), power: num(f[6]), fan: num(f[7]), t: Date.now() });
    }
  });
  child.on('error', () => {}); // nvidia-smi 없음 = NVIDIA 카드 없음
  child.on('close', () => { if (nvidia) setTimeout(watchNvidia, 60000).unref(); });
}
watchNvidia();
// 리눅스의 AMD 카드: 드라이버가 /sys 에 내놓는 값을 읽는다 (프로그램을 따로 깔 필요가 없다).
// 인텔 내장 그래픽은 사용률을 /sys 에 내놓지 않아 읽지 못한다.
const SYSFS = process.env.WATCHING_SYSFS || '/sys';
const GPU_VENDOR = { '0x1002': 'AMD', '0x10de': 'NVIDIA', '0x8086': 'Intel' };
function sysGpus() {
  if (process.platform !== 'linux') return [];
  let cards;
  try { cards = fs.readdirSync(SYSFS + '/class/drm').filter((n) => /^card\d+$/.test(n)).sort((a, b) => a.slice(4) - b.slice(4)); } catch { return []; }
  const out = [];
  for (const c of cards) {
    const d = SYSFS + '/class/drm/' + c + '/device';
    const rd = (f) => { try { return fs.readFileSync(d + '/' + f, 'utf8').trim(); } catch { return null; } };
    const n = (f, div = 1) => { const v = parseFloat(rd(f)); return Number.isFinite(v) ? v / div : null; };
    const vendor = (rd('vendor') || '').toLowerCase();
    if (vendor === '0x10de' && nvidia) continue; // nvidia-smi 가 이미 읽고 있다
    const util = n('gpu_busy_percent');
    if (util == null) continue;
    let hw = null;
    try { hw = fs.readdirSync(d + '/hwmon').find((x) => /^hwmon\d+$/.test(x)); } catch { }
    const h = (f, div = 1) => (hw ? n('hwmon/' + hw + '/' + f, div) : null);
    const fanNow = h('fan1_input'), fanMax = h('fan1_max'), pwm = h('pwm1'), pwmMax = h('pwm1_max');
    const label = rd('product_name') || ((GPU_VENDOR[vendor] || 'GPU') + (rd('device') ? ' (' + String(rd('device')).replace(/^0x/, '') + ')' : ''));
    out.push({
      name: String(label).slice(0, 60), util: Math.max(0, Math.min(100, util)),
      memUsed: n('mem_info_vram_used') || 0, memTotal: n('mem_info_vram_total') || 0,
      temp: h('temp1_input', 1000), power: h('power1_average', 1e6) ?? h('power1_input', 1e6),
      fan: fanNow != null && fanMax ? Math.min(100, (fanNow / fanMax) * 100) : pwm != null ? Math.min(100, (pwm / (pwmMax || 255)) * 100) : null,
    });
  }
  return out.slice(0, 16);
}

function gpuNow() {
  const fresh = Date.now() - 15000;
  const list = [...gpuMap.entries()].filter(([, g]) => g.t >= fresh).sort((a, b) => a[0] - b[0]).map(([, { t, ...g }]) => g).concat(sysGpus());
  if (list.length) return list;
  if (winGpus && winGpus.t >= Date.now() - 45000 && winGpus.list.length) return winGpus.list.map((g) => ({ name: g.name, util: g.util, memUsed: g.memUsed, memTotal: g.memTotal || 0, temp: null, power: null, fan: null }));
  return undefined;
}

// 윈도우 성능 카운터는 카드를 번호(LUID)로만 알려 준다. 전용 메모리를 전혀 쓰지 않는 것은 실제 카드가 아니라 소프트웨어 그리기 장치이므로 뺀다.
function winAdapters(ga, gn) {
  const cards = [].concat(ga || []).filter((x) => x && x.l).map((x) => ({ l: String(x.l), util: Math.max(0, Math.min(100, Number(x.u) || 0)), memUsed: Number(x.m) || 0 })).filter((x) => x.memUsed > 0).sort((a, b) => (a.l < b.l ? -1 : 1));
  const names = [].concat(gn || []).map((x) => (x && typeof x === 'object' ? { n: String(x.n || ''), m: Number(x.m) > 0 ? Number(x.m) : 0 } : { n: String(x || ''), m: 0 })).filter((x) => x.n && !/Basic (Render|Display)|Remote Display|Virtual/i.test(x.n));
  // 카운터의 카드 번호와 이름을 짝지을 방법이 없어, 카드가 한 장이거나 모두 같은 모델일 때만 이름과 전체 메모리를 붙인다
  const same = names.length > 0 && names.every((x) => x.n === names[0].n && x.m === names[0].m);
  const one = cards.length === 1 && names.length === 1;
  return cards.map((c, i) => ({ name: one ? names[0].n : same ? names[0].n + ' #' + (i + 1) : cards.length === 1 ? 'GPU' : 'GPU ' + (i + 1), util: c.util, memUsed: c.memUsed, memTotal: one || same ? names[0].m : 0 }));
}

let prevNet = null;
let prevProc = null; // {t, cpu: Map(pid -> 누적 CPU초)}

// 수집한 원시값(누적 바이트, 프로세스별 누적 CPU초)을 증가분으로 바꿔 보낸다.
// 맺어져 있는 TCP 연결을 "누구와 · 어느 포트로 · 어느 방향" 으로 묶는다 (연결 관계 화면의 재료).
// 내 포트가 받는 중인 포트면 들어온 연결(in), 아니면 내가 건 연결(out)이다.
function foldConns(list, listening) {
  const acc = new Map();
  const mine = new Set(['::1']);
  for (const list2 of Object.values(os.networkInterfaces())) for (const i of list2 || []) mine.add(i.address);
  for (const c of list) {
    const dir = listening.has(c.lport) ? 'in' : 'out';
    const port = dir === 'in' ? c.lport : c.rport;
    // 이 서버 안에서 임시 포트끼리 맺은 연결(프로그램이 내부 통신용으로 만든 쌍)은 뺀다: 받는 포트가 없어 무엇인지 알 수 없는 잡음이다
    if (dir === 'out' && !listening.has(c.rport) && (mine.has(c.rip) || c.rip.startsWith('127.'))) continue;
    const k = dir + '|' + c.rip + '|' + port;
    const e = acc.get(k);
    if (e) e.n++; else acc.set(k, { dir, ip: c.rip, port, n: 1 });
  }
  return [...acc.values()].sort((a, b) => b.n - a.n).slice(0, 200);
}
// /proc/net/tcp 의 주소 (16진수, 4바이트씩 뒤집혀 있다) → 보통 쓰는 표기
function procAddr(hex) {
  const le = (h) => [6, 4, 2, 0].map((i) => parseInt(h.slice(i, i + 2), 16));
  if (hex.length === 8) return le(hex).join('.');
  if (hex.length !== 32) return '';
  if (hex.slice(0, 24).toUpperCase() === '0000000000000000FFFF0000') return le(hex.slice(24)).join('.'); // IPv6 로 적힌 IPv4
  const words = [0, 8, 16, 24].map((i) => le(hex.slice(i, i + 8)));
  const groups = words.flatMap((w) => [((w[0] << 8) | w[1]).toString(16), ((w[2] << 8) | w[3]).toString(16)]);
  return groups.join(':').replace(/\b(?:0:){2,}0\b|\b(?:0:)+0\b/, ':').replace(/:{3,}/, '::');
}

function report(now, rx, tx, procs, extra = {}) {
  if (prevNet) {
    const sec = (now - prevNet.t) / 1000;
    net = { rx: Math.max(0, (rx - prevNet.rx) / sec), tx: Math.max(0, (tx - prevNet.tx) / sec) };
  }
  prevNet = { t: now, rx, tx };

  procCount = procs.length;
  const cpuNow = new Map();
  const ncpu = LIMIT.cpus || os.cpus().length;
  const list = [];
  for (const p of procs) {
    cpuNow.set(p.pid, p.cpuSec);
    let cpu = 0;
    if (prevProc && prevProc.cpu.has(p.pid)) {
      const sec = (now - prevProc.t) / 1000;
      cpu = Math.max(0, ((p.cpuSec - prevProc.cpu.get(p.pid)) / sec / ncpu) * 100);
    }
    list.push({ name: p.name, cpu, mem: p.mem, gpu: p.gpu || 0 });
  }
  const first = !prevProc;
  prevProc = { t: now, cpu: cpuNow };
  if (first) return; // 첫 회는 증가분이 없어 보내지 않음

  // 같은 이름의 프로세스는 합쳐서 본다
  const byName = new Map();
  for (const p of list) {
    const g = byName.get(p.name) || { name: p.name, cpu: 0, mem: 0, gpu: 0, count: 0 };
    g.gpu = Math.min(100, g.gpu + p.gpu);
    g.cpu += p.cpu;
    g.mem += p.mem;
    g.count++;
    byName.set(p.name, g);
  }
  const all = [...byName.values()].sort((a, b) => b.cpu - a.cpu || b.mem - a.mem);
  const top = all.slice(0, 12);
  // CPU는 적게 쓰지만 GPU를 많이 쓰는 프로그램도 빠지지 않게 한다
  for (const p of all.filter((x) => x.gpu >= 1).sort((a, b) => b.gpu - a.gpu).slice(0, 4)) if (!top.includes(p)) top.push(p);
  // 감시용: 실행 중인 프로그램 이름 전체(이름 -> 개수), 명령줄(리눅스), 열려 있는 포트
  const names = {};
  for (const g of all) names[g.name] = g.count;
  send({ type: 'procs', list: top, names, cmds: extra.cmds, ports: extra.ports, conns: extra.conns });
}

// 파워셸이 글자를 이 PC 의 옛 문자표(한국어 윈도우는 949)로 내보내면 한글 이름의 프로그램이 깨진다: UTF-8 로 내보내게 한다
const PS_SCRIPT =
  'try{[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false}catch{};' +
  '$p=@(Get-Process|Select-Object Id,ProcessName,CPU,WorkingSet64);' +
  '$n=@(Get-NetAdapterStatistics -ErrorAction SilentlyContinue|Select-Object ReceivedBytes,SentBytes);' +
  // 프로그램별 GPU 사용률: 엔진별 값을 프로세스 번호로 합산한다. 엔진 종류별 합계 중 가장 큰 값이 전체 사용률(작업 관리자와 같은 방식).
  // 성능 카운터 읽기가 몇 초 걸리므로 $doGpu 일 때만(30초에 한 번) 읽는다. 메모리·이름은 NVIDIA가 아닐 때만 필요하다.
  '$l=$null;try{$l=@(Get-NetTCPConnection -State Listen -ErrorAction Stop|ForEach-Object{$_.LocalPort}|Sort-Object -Unique)}catch{};' +
  // 맺어져 있는 연결: "내 주소|내 포트|상대 주소|상대 포트"
  '$e=$null;try{$e=@(Get-NetTCPConnection -State Established -ErrorAction Stop|ForEach-Object{"$($_.LocalAddress)|$($_.LocalPort)|$($_.RemoteAddress)|$($_.RemotePort)"})}catch{};' +
  '$g=$null;$a=@{};$mm=@{};$v=@();if($doGpu){$g=@{};' +
  '$cs=(Get-Counter \'\\GPU Engine(*)\\Utilization Percentage\' -ErrorAction SilentlyContinue).CounterSamples;' +
  'foreach($c in $cs){if($c.InstanceName -match \'pid_(\\d+)_luid_(0x[0-9a-f]+_0x[0-9a-f]+)_.*engtype_(.+)$\'){$g[$matches[1]]+=$c.CookedValue;$k=$matches[2].ToLower();if(-not $a.ContainsKey($k)){$a[$k]=@{}};$a[$k][$matches[3]]+=$c.CookedValue}};' +
  'if($needAdapter){foreach($r in @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory -ErrorAction SilentlyContinue)){if($r.Name -match \'luid_(0x[0-9a-f]+_0x[0-9a-f]+)_\'){$mm[$matches[1].ToLower()]=$r.DedicatedUsage}};' +
  // 카드 이름과 전체 메모리 크기는 드라이버가 레지스트리에 적어 둔 값을 읽는다 (관리자 권한이 필요 없다)
  '$v=@(Get-ItemProperty \'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*\' -ErrorAction SilentlyContinue|Where-Object{$_.DriverDesc}|ForEach-Object{@{n=$_.DriverDesc;m=$_.\'HardwareInformation.qwMemorySize\'}});' +
  'if(-not $v.Count){$v=@(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue|ForEach-Object{@{n=$_.Name;m=0}})}}};' +
  // 카드별: 엔진 종류별 합계 중 가장 큰 값이 그 카드의 사용률
  '$ga=@($a.Keys|ForEach-Object{@{l=$_;u=($a[$_].Values|Measure-Object -Maximum).Maximum;m=$mm[$_]}});' +
  // 디스크별 읽기 · 쓰기 속도 (_Total 은 뺀다). 윈도우의 이 값에는 대기 시간이 초 단위로만 있어 쓰지 않는다.
  '$d=@(Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -ErrorAction SilentlyContinue|Where-Object{$_.Name -ne \'_Total\'}|Select-Object Name,DiskReadBytesPersec,DiskWriteBytesPersec,DiskTransfersPersec,PercentIdleTime);' +
  '@{p=$p;n=$n;l=$l;e=$e;g=$g;ga=$ga;gn=$v;gd=$doGpu;d=$d}|ConvertTo-Json -Compress -Depth 3';

let winRuns = 0;
let winBusy = false; // 앞서 부른 파워셸이 아직 끝나지 않았다
let procGpu = {}; // 프로세스 번호 -> GPU 사용률 (마지막으로 읽은 값)
function collectWindows() {
  if (winBusy) return; // 느린 PC 에서 파워셸이 쌓이지 않게 한 번에 하나만
  winBusy = true;
  const doGpu = winRuns++ % 3 === 1; // 두 번째 수집부터 30초마다
  execFile(
    POWERSHELL,
    ['-NoProfile', '-NonInteractive', '-Command', '$doGpu=$' + doGpu + ';$needAdapter=$' + !nvidia + ';' + PS_SCRIPT],
    { maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 45000, killSignal: 'SIGKILL', ...CHILD_CWD }, // 성능 카운터가 멈추면 끝나지 않는다
    (err, stdout) => {
      winBusy = false;
      if (err) return;
      let data;
      try {
        data = JSON.parse(stdout.replace(/^\uFEFF/, ''));
      } catch {
        return;
      }
      const rx = (data.n || []).reduce((s, a) => s + (a.ReceivedBytes || 0), 0);
      const tx = (data.n || []).reduce((s, a) => s + (a.SentBytes || 0), 0);
      const wd = (Array.isArray(data.d) ? data.d : data.d ? [data.d] : []).map((x) => ({ name: String(x.Name || '').slice(0, 40), read: Number(x.DiskReadBytesPersec) || 0, write: Number(x.DiskWriteBytesPersec) || 0, iops: Number(x.DiskTransfersPersec) || 0, util: Math.min(100, Math.max(0, 100 - (Number(x.PercentIdleTime) || 0))) }));
      if (wd.length) { const sum = (k) => wd.reduce((a, x) => a + x[k], 0); winIo = { t: Date.now(), v: { read: sum('read'), write: sum('write'), iops: sum('iops'), util: Math.max(...wd.map((x) => x.util)), devs: wd.sort((a, b) => b.util - a.util).slice(0, 8) } }; }
      if (data.g) procGpu = data.g;
      const g = procGpu;
      if (data.gd && !nvidia) winGpus = { list: winAdapters(data.ga, data.gn), t: Date.now() };
      const procs = (data.p || []).map((p) => ({ pid: p.Id, name: p.ProcessName, cpuSec: p.CPU || 0, mem: p.WorkingSet64 || 0, gpu: Math.min(100, g[p.Id] || 0) }));
      let conns;
      if (Array.isArray(data.e) && Array.isArray(data.l)) {
        conns = foldConns(data.e.map((x) => String(x).split('|')).filter((p) => p.length === 4).map((p) => ({ lport: Number(p[1]), rip: p[2].replace(/^::ffff:/i, ''), rport: Number(p[3]) })), new Set(data.l.map(Number)));
      }
      report(Date.now(), rx, tx, procs, { ports: Array.isArray(data.l) ? data.l : undefined, conns });
    },
  );
}

// 명령줄에 적힌 비밀번호 · 토큰은 보내지 않는다: --password=abc, --token abc, -Ddb.password=abc, mysql -pabc, ://계정:비밀번호@
const SECRET_ARG = /pass(?!ive|enger|age|es\b)|passwd|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential/i;
function safeCmd(line) {
  const args = line.split('\0').filter(Boolean);
  // 이름을 바꿔 쓰는 프로그램(nginx: worker process …)은 한 덩어리로 온다
  const list = args.length === 1 && / /.test(args[0]) ? args[0].split(/\s+/) : args;
  const db = /(^|[\\/])(mysql|mariadb)[\w-]*$/.test(list[0] || '');
  const out = [];
  for (let i = 0; i < list.length; i++) {
    let a = list[i].replace(/(:\/\/[^\s:/@]*):[^\s@]+@/g, '$1:***@');
    const eq = a.search(/[=:]/);
    if (db && /^-p./.test(a)) a = '-p***';
    else if (eq > 0 && SECRET_ARG.test(a.slice(0, eq)) && a.slice(eq, eq + 3) !== '://') a = a.slice(0, eq + 1) + '***';
    else if (/^--?[\w.-]+$/.test(a) && SECRET_ARG.test(a) && list[i + 1] && !list[i + 1].startsWith('-')) { out.push(a, '***'); i++; continue; }
    else a = a.replace(/([?&;,\s][\w.-]*(?:password|passwd|pwd|secret|token|api_?key)[\w.-]*=)[^&;,\s]+/gi, '$1***');
    out.push(a);
  }
  return out.join(' ').trim();
}

// 리눅스는 /proc 을 직접 읽는다 (외부 명령 불필요).
const CLK_TCK = 100; // 리눅스의 CPU 시간 단위(초당 100)
const PAGE = 4096;
function collectLinux() {
  let rx = 0;
  let tx = 0;
  try {
    for (const line of fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2)) {
      const [name, rest] = line.split(':');
      if (!rest || name.trim() === 'lo') continue;
      const f = rest.trim().split(/\s+/);
      rx += Number(f[0]);
      tx += Number(f[8]);
    }
  } catch {
    /* 네트워크 통계 없음 */
  }
  const procs = [];
  const cmds = new Set();
  let pids = [];
  try {
    pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  } catch {
    return;
  }
  for (const pid of pids) {
    try {
      // 형식: pid (이름) 상태 ... 14번째 utime, 15번째 stime, 24번째 rss(페이지)
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const open = stat.indexOf('(');
      const close = stat.lastIndexOf(')');
      const f = stat.slice(close + 2).split(' ');
      procs.push({
        pid: Number(pid),
        name: stat.slice(open + 1, close),
        cpuSec: (Number(f[11]) + Number(f[12])) / CLK_TCK,
        mem: Number(f[21]) * PAGE,
      });
      // 리눅스는 프로그램 이름이 node·java 처럼 같은 경우가 많아 명령줄도 함께 본다
      const cmd = safeCmd(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')).slice(0, 160);
      if (cmd && cmds.size < 300) cmds.add(cmd);
    } catch {
      /* 읽는 사이 종료된 프로세스 */
    }
  }
  // 받는 중(LISTEN)인 포트: /proc/net/tcp 의 상태 0A
  let ports;
  const est = []; // 맺어져 있는 연결 (상태 01)
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      for (const line of fs.readFileSync(f, 'utf8').split('\n').slice(1)) {
        const c = line.trim().split(/\s+/);
        if (c[3] === '01' && c[1] && c[2]) {
          const li = c[1].lastIndexOf(':'), ri = c[2].lastIndexOf(':');
          const rip = procAddr(c[2].slice(0, ri));
          if (rip) est.push({ lport: parseInt(c[1].slice(li + 1), 16), rip, rport: parseInt(c[2].slice(ri + 1), 16) });
        }
        if (c[3] !== '0A') continue;
        ports = ports || new Set();
        ports.add(parseInt(c[1].slice(c[1].lastIndexOf(':') + 1), 16));
      }
      ports = ports || new Set();
    } catch {
      /* 이 파일 없음 */
    }
  }
  report(Date.now(), rx, tx, procs, { cmds: [...cmds], ports: ports ? [...ports].sort((a, b) => a - b) : undefined, conns: ports ? foldConns(est, ports) : undefined });
}

const collectProcesses = WINDOWS ? collectWindows : LINUX ? collectLinux : () => {};

// ---------- 자동 업데이트 (설정에서 켠 경우에만) ----------
// 수집 서버에 올라온 에이전트가 지금 것과 다르면 내려받아 자기 파일을 바꾸고 다시 시작한다.
async function checkUpdate() {
  let next;
  try {
    const r = await toCollector('/install/server-agent.js', { headers: { 'x-watching-key': KEY } });
    if (!r.ok) return;
    next = (await r.text()).replace(/\r\n/g, '\n');
  } catch {
    return;
  }
  if (fingerprint(next) === VERSION || next.length < 2000) return;
  try {
    new (require('node:vm').Script)(next, { filename: 'server-agent.js' }); // 문법이 깨진 파일로 바꾸지 않는다
  } catch {
    return console.error('새 에이전트 파일이 올바르지 않아 업데이트를 건너뜁니다.');
  }
  try {
    fs.writeFileSync(__filename + '.new', next);
    fs.copyFileSync(__filename, __filename + '.bak'); // 이전 버전은 남겨 둔다
    fs.renameSync(__filename + '.new', __filename);
  } catch (e) {
    return console.error(`업데이트 실패 (파일 쓰기 권한 확인): ${e.message}`);
  }
  console.log(`새 버전 ${fingerprint(next)} 으로 교체했습니다. 다시 시작합니다.`);
  // systemd 는 종료하면 알아서 다시 띄운다. 그 밖의 환경에서는 직접 새로 띄우고 물러난다.
  if (!process.env.INVOCATION_ID) spawn(process.execPath, [__filename], { detached: true, stdio: 'inherit', windowsHide: true }).unref();
  process.exit(0);
}
if (AUTO_UPDATE) setInterval(checkUpdate, UPDATE_MS);
// 설치 스크립트가 남긴 번호표가 있으면 지금 프로세스 번호로 고쳐 둔다 (삭제할 때 쓴다)
try {
  const pidFile = path.join(__dirname, 'agent.pid');
  if (fs.existsSync(pidFile)) fs.writeFileSync(pidFile, String(process.pid));
} catch {}

// ---------- 로그 파일 ----------
// watching.conf 의 "logs": ["/var/log/nginx/error.log", "/app/logs/*.log"] 또는 환경 변수 WATCHING_LOG_FILES(쉼표로 구분).
// 에이전트가 켜진 뒤 새로 붙는 줄만 보낸다 (지난 기록은 보내지 않는다). 파일 이름의 * 는 같은 폴더 안에서만 풀린다.
const LOG_PATTERNS = (process.env.WATCHING_LOG_FILES ? process.env.WATCHING_LOG_FILES.split(',') : Array.isArray(conf.logs) ? conf.logs : []).map((s) => String(s).trim()).filter(Boolean).slice(0, 20);
const tails = new Map(); // 파일 경로 → { pos, rest }
let logsReady = false;
function logFiles() {
  const out = [];
  for (const p of LOG_PATTERNS) {
    const base = path.basename(p);
    if (!base.includes('*')) { out.push(p); continue; }
    const re = new RegExp('^' + base.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    try { for (const f of fs.readdirSync(path.dirname(p))) if (re.test(f)) out.push(path.join(path.dirname(p), f)); } catch {}
  }
  return out.slice(0, 50);
}
const levelOf = (line) => (/\b(ERROR|FATAL|SEVERE|CRIT(ICAL)?|EMERG|PANIC)\b|\[error\]|Exception\b/i.test(line) ? 'error' : /\bWARN(ING)?\b|\[warn\]/i.test(line) ? 'warn' : /\b(DEBUG|TRACE)\b/i.test(line) ? 'debug' : 'info');
const CONT = /^(\s+\S|Caused by:|\.\.\. \d+ more|Traceback \(most recent|[}\])])/;
function readLogs() {
  const lines = [];
  for (const file of logFiles()) {
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    let tl = tails.get(file);
    if (!tl) {
      // 에이전트가 켜질 때 이미 있던 파일은 끝에서부터, 그 뒤에 새로 생긴 파일은 처음부터 읽는다
      tails.set(file, (tl = { pos: logsReady ? 0 : st.size, rest: '' }));
      if (!logsReady) continue;
    }
    if (st.size < tl.pos) { tl.pos = 0; tl.rest = ''; tl.dec = null; } // 파일이 새로 만들어졌다 (로테이션)
    if (st.size === tl.pos) continue;
    const len = Math.min(st.size - tl.pos, 262144);
    const buf = Buffer.alloc(len);
    try { const fd = fs.openSync(file, 'r'); fs.readSync(fd, buf, 0, len, tl.pos); fs.closeSync(fd); } catch { continue; }
    tl.pos += len;
    // 한글 한 글자가 읽는 경계에 걸려도 깨지지 않게 이어서 푼다
    const parts = (tl.rest + (tl.dec || (tl.dec = new (require('node:string_decoder').StringDecoder)('utf8'))).write(buf)).split(/\r?\n/);
    tl.rest = parts.pop().slice(0, 4000);
    const now = Date.now();
    // 여러 줄 로그 묶기: 들여쓴 줄 · 'at …' · 'Caused by:' · '... 12 more' 같은 이어지는 줄은 바로 앞 줄(예외의 첫 줄)에 붙여 한 건으로 보낸다
    let last = null;
    for (const msg of parts) {
      if (!msg.trim()) continue;
      if (last && CONT.test(msg) && last.n < 80 && last.msg.length < 7000) { last.msg += '\n' + msg.slice(0, 500); last.n++; continue; }
      last = { t: now, src: file, lv: levelOf(msg), msg: msg.slice(0, 2000), n: 1 };
      lines.push(last);
    }
    for (const l of lines) delete l.n;
  }
  logsReady = true;
  for (let i = 0; i < lines.length; i += 500) send({ type: 'log', lines: lines.slice(i, i + 500) });
}
if (LOG_PATTERNS.length) { readLogs(); setInterval(readLogs, 2000); }

// ---------- 주기 실행 ----------
setInterval(() => {
  const { cpu, cores, cpuCount } = cpuUsage();
  send({ type: 'server', os: OS_LABEL, cpu, cores, cpuCount: cpuCount || cores.length, ...memUsage(), disks: diskUsage(), io: diskIo(), netRx: net.rx, netTx: net.tx, info: INFO, uptime: os.uptime(), load: LINUX ? os.loadavg() : null, procCount, gpu: gpuNow() });
}, RESOURCE_MS);

collectProcesses();
setTimeout(collectProcesses, 3000); // 첫 증가분을 빨리 얻기 위해 한 번 더
setInterval(collectProcesses, PROCESS_MS);

console.log(`서버 에이전트 시작: ${AGENT} (${OS_LABEL}) → ${URLS.join(', ')} · 디스크 ${mounts.join(', ')}${LIMIT.cpus || LIMIT.mem ? ` · 컨테이너 한도 CPU ${LIMIT.cpus || '없음'} / 메모리 ${LIMIT.mem ? Math.round(LIMIT.mem / 1048576) + 'MB' : '없음'}` : ''}${KEY ? '' : ' · 프로젝트 키 없음(같은 PC 전용)'}`);
