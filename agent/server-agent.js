// Watching 서버 에이전트
// 서버 에이전트: 설치된 서버의 자원 사용량을 수집해 수집 서버로 보낸다. (Windows · Linux)
//  - 자원(CPU·메모리·디스크): 2초마다
//  - 프로세스·네트워크: 10초마다
//
// 설정: 이 파일 옆의 watching.conf (JSON) 또는 환경 변수. 환경 변수가 우선한다.
//   { "collector": "http://수집서버:7700", "key": "프로젝트 키", "name": "서버 이름", "autoUpdate": false }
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
const COLLECTOR = (process.env.WATCHING_URL || conf.collector || 'http://127.0.0.1:7700').replace(/\/$/, '');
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
function send(payload) {
  callCollector(`${COLLECTOR}/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-watching-key': KEY },
    body: JSON.stringify({ agent: AGENT, ...payload }),
  })
    .then((r) => {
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
      // 수집 서버가 내려가 있어도 에이전트는 계속 돈다
      if (warned !== 'down') {
        warned = 'down';
        console.error(`수집 서버에 연결할 수 없습니다: ${COLLECTOR} (계속 재시도)`);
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
const mounts = WINDOWS
  ? 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => `${l}:\\`).filter((p) => {
      try {
        return fs.statfsSync(p).blocks > 0;
      } catch {
        return false;
      }
    })
  : ['/'];

function diskUsage() {
  const out = [];
  for (const m of mounts) {
    try {
      const s = fs.statfsSync(m);
      const total = s.blocks * s.bsize;
      out.push({ name: WINDOWS ? m.replace('\\', '') : m, total, used: total - s.bfree * s.bsize });
    } catch {
      /* 분리된 드라이브는 건너뜀 */
    }
  }
  return out;
}

// ---------- 프로세스 · 네트워크 ----------
let net = { rx: 0, tx: 0 }; // bytes/sec
// ---------- GPU ----------
// NVIDIA: 드라이버에 딸린 nvidia-smi 를 한 번 띄워 두고 2초마다 한 줄씩 받는다 (윈도우·리눅스 공통).
// 그 밖의 윈도우 그래픽 카드: 프로세스 수집 때 성능 카운터로 사용률·메모리만 읽는다 (온도·전력 없음).
const gpuMap = new Map(); // 번호 -> {name, util, memUsed, memTotal, temp, power, fan, t}
let winGpu = null; // 성능 카운터로 읽은 값 {util, memUsed, t}
let nvidia = false;
function watchNvidia() {
  let child;
  try {
    child = spawn('nvidia-smi', ['--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,fan.speed', '--format=csv,noheader,nounits', '-l', '2'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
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
function gpuNow() {
  const fresh = Date.now() - 15000;
  const list = [...gpuMap.values()].filter((g) => g.t >= fresh).map(({ t, ...g }) => g);
  if (list.length) return list;
  if (winGpu && winGpu.t >= Date.now() - 45000) return [{ name: winGpu.name || 'GPU', util: winGpu.util, memUsed: winGpu.memUsed, memTotal: 0, temp: null, power: null, fan: null }];
  return undefined;
}

let prevNet = null;
let prevProc = null; // {t, cpu: Map(pid -> 누적 CPU초)}

// 수집한 원시값(누적 바이트, 프로세스별 누적 CPU초)을 증가분으로 바꿔 보낸다.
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
  send({ type: 'procs', list: top, names, cmds: extra.cmds, ports: extra.ports });
}

const PS_SCRIPT =
  '$p=@(Get-Process|Select-Object Id,ProcessName,CPU,WorkingSet64);' +
  '$n=@(Get-NetAdapterStatistics -ErrorAction SilentlyContinue|Select-Object ReceivedBytes,SentBytes);' +
  // 프로그램별 GPU 사용률: 엔진별 값을 프로세스 번호로 합산한다. 엔진 종류별 합계 중 가장 큰 값이 전체 사용률(작업 관리자와 같은 방식).
  // 성능 카운터 읽기가 몇 초 걸리므로 $doGpu 일 때만(30초에 한 번) 읽는다. 메모리·이름은 NVIDIA가 아닐 때만 필요하다.
  '$l=$null;try{$l=@(Get-NetTCPConnection -State Listen -ErrorAction Stop|ForEach-Object{$_.LocalPort}|Sort-Object -Unique)}catch{};' +
  '$g=$null;$e=@{};$m=0;$v=\'\';if($doGpu){$g=@{};' +
  '$cs=(Get-Counter \'\\GPU Engine(*)\\Utilization Percentage\' -ErrorAction SilentlyContinue).CounterSamples;' +
  'foreach($c in $cs){if($c.InstanceName -match \'pid_(\\d+)_.*engtype_(.+)$\'){$g[$matches[1]]+=$c.CookedValue;$e[$matches[2]]+=$c.CookedValue}};' +
  'if($needAdapter){$m=((Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory -ErrorAction SilentlyContinue)|Measure-Object DedicatedUsage -Maximum).Maximum;' +
  '$v=(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue|Select-Object -First 1).Name}};' +
  '$u=0;if($e.Count){$u=($e.Values|Measure-Object -Maximum).Maximum};' +
  '@{p=$p;n=$n;l=$l;g=$g;gu=$u;gm=$m;gn=$v;ge=$e.Count}|ConvertTo-Json -Compress -Depth 3';

let winRuns = 0;
let procGpu = {}; // 프로세스 번호 -> GPU 사용률 (마지막으로 읽은 값)
function collectWindows() {
  const doGpu = winRuns++ % 3 === 1; // 두 번째 수집부터 30초마다
  execFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', '$doGpu=$' + doGpu + ';$needAdapter=$' + !nvidia + ';' + PS_SCRIPT],
    { maxBuffer: 16 * 1024 * 1024, windowsHide: true },
    (err, stdout) => {
      if (err) return;
      let data;
      try {
        data = JSON.parse(stdout);
      } catch {
        return;
      }
      const rx = (data.n || []).reduce((s, a) => s + (a.ReceivedBytes || 0), 0);
      const tx = (data.n || []).reduce((s, a) => s + (a.SentBytes || 0), 0);
      if (data.g) procGpu = data.g;
      const g = procGpu;
      if (data.ge && !nvidia) winGpu = { name: data.gn, util: Math.min(100, data.gu || 0), memUsed: data.gm || 0, t: Date.now() };
      const procs = (data.p || []).map((p) => ({ pid: p.Id, name: p.ProcessName, cpuSec: p.CPU || 0, mem: p.WorkingSet64 || 0, gpu: Math.min(100, g[p.Id] || 0) }));
      report(Date.now(), rx, tx, procs, { ports: Array.isArray(data.l) ? data.l : undefined });
    },
  );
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
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim().slice(0, 160);
      if (cmd && cmds.size < 300) cmds.add(cmd);
    } catch {
      /* 읽는 사이 종료된 프로세스 */
    }
  }
  // 받는 중(LISTEN)인 포트: /proc/net/tcp 의 상태 0A
  let ports;
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      for (const line of fs.readFileSync(f, 'utf8').split('\n').slice(1)) {
        const c = line.trim().split(/\s+/);
        if (c[3] !== '0A') continue;
        ports = ports || new Set();
        ports.add(parseInt(c[1].slice(c[1].lastIndexOf(':') + 1), 16));
      }
      ports = ports || new Set();
    } catch {
      /* 이 파일 없음 */
    }
  }
  report(Date.now(), rx, tx, procs, { cmds: [...cmds], ports: ports ? [...ports].sort((a, b) => a - b) : undefined });
}

const collectProcesses = WINDOWS ? collectWindows : LINUX ? collectLinux : () => {};

// ---------- 자동 업데이트 (설정에서 켠 경우에만) ----------
// 수집 서버에 올라온 에이전트가 지금 것과 다르면 내려받아 자기 파일을 바꾸고 다시 시작한다.
async function checkUpdate() {
  let next;
  try {
    const r = await callCollector(`${COLLECTOR}/install/server-agent.js`, { headers: { 'x-watching-key': KEY } });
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

// ---------- 주기 실행 ----------
setInterval(() => {
  const { cpu, cores, cpuCount } = cpuUsage();
  send({ type: 'server', os: OS_LABEL, cpu, cores, cpuCount: cpuCount || cores.length, ...memUsage(), disks: diskUsage(), netRx: net.rx, netTx: net.tx, info: INFO, uptime: os.uptime(), load: LINUX ? os.loadavg() : null, procCount, gpu: gpuNow() });
}, RESOURCE_MS);

collectProcesses();
setTimeout(collectProcesses, 3000); // 첫 증가분을 빨리 얻기 위해 한 번 더
setInterval(collectProcesses, PROCESS_MS);

console.log(`서버 에이전트 시작: ${AGENT} (${OS_LABEL}) → ${COLLECTOR} · 디스크 ${mounts.join(', ')}${LIMIT.cpus || LIMIT.mem ? ` · 컨테이너 한도 CPU ${LIMIT.cpus || '없음'} / 메모리 ${LIMIT.mem ? Math.round(LIMIT.mem / 1048576) + 'MB' : '없음'}` : ''}${KEY ? '' : ' · 프로젝트 키 없음(같은 PC 전용)'}`);
