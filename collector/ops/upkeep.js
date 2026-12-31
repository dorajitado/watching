// 수집 서버 자신을 돌보는 일: 상태 확인 주소, 살아 있다는 신호 보내기, 백업, 인증서 만료 확인.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { oneLine } = require('../core/clean');

module.exports = function createUpkeep(S) {
  const { storage, setAlert, tlsInfo, DATA_DIR, KEY_FILE } = S;
  const STARTED = Date.now();
  const BACKUP_DIR = process.env.WATCHING_BACKUP_DIR || path.join(DATA_DIR, 'backup');
  const DEF = { heartbeat: { url: '', every: 1 }, backup: { on: true, keep: 3, hour: 4 }, cert: { days: 14 } };
  const clean = (p) => {
    const o = JSON.parse(JSON.stringify(DEF));
    if (!p || typeof p !== 'object') return o;
    const n = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
    if (p.heartbeat) { const u = oneLine(p.heartbeat.url, 500); o.heartbeat = { url: /^https?:\/\//i.test(u) ? u : '', every: n(p.heartbeat.every, 1, 60, 1) }; }
    if (p.backup) o.backup = { on: p.backup.on !== false, keep: n(p.backup.keep, 1, 30, 3), hour: n(p.backup.hour, 0, 23, 4) };
    if (p.cert) o.cert = { days: n(p.cert.days, 1, 90, 14) };
    return o;
  };
  let cfg = clean(storage.getSetting('upkeep'));
  let lastBackup = storage.getSetting('backupLast') || null; // { t, ok, file, size, ms, error }

  // ---------- 상태 확인 주소 (/health): 로그인 없이 열린다. 바깥의 감시 도구가 수집 서버가 살아 있는지 볼 때 쓴다 ----------
  function health() {
    let db = true;
    try { storage.getSetting('aliveAt'); } catch { db = false; }
    return { ok: db, storage: db ? 'ok' : 'error', uptime: Math.round((Date.now() - STARTED) / 1000) };
  }

  // ---------- 수집 서버 자신의 부하: 10초마다 재어 1시간을 둔다 ----------
  const self = [];
  let cpu0 = process.cpuUsage(), at0 = Date.now(), lagMax = 0, tick0 = Date.now(), slow = 0;
  setInterval(() => { const n = Date.now(); lagMax = Math.max(lagMax, n - tick0 - 500); tick0 = n; }, 500).unref();
  setInterval(() => {
    const now = Date.now(), c = process.cpuUsage(cpu0);
    self.push({ t: now, cpu: Math.round(((c.user + c.system) / 10 / Math.max(1, now - at0)) * 10) / 10, rss: process.memoryUsage().rss, lag: Math.max(0, lagMax) });
    if (self.length > 360) self.shift();
    slow = lagMax > 1000 ? slow + 1 : 0;
    // 1분 내내 1초 넘게 밀리면 받는 양이 처리할 수 있는 양을 넘은 것이다
    if (slow >= 6 || (S.selfSlow && !slow)) { S.selfSlow = slow >= 6; setAlert('self:slow', S.selfSlow, 'serious', '수집 서버가 벅찹니다', `처리가 ${(lagMax / 1000).toFixed(1)}초씩 밀리고 있습니다. 화면과 알림이 늦어질 수 있습니다`, undefined); }
    cpu0 = process.cpuUsage(); at0 = now; lagMax = 0;
  }, 10000).unref();

  // ---------- 살아 있다는 신호: 정해 둔 주소를 주기적으로 부른다 ----------
  // 수집 서버가 죽으면 스스로는 알릴 수 없다. 바깥 서비스(신호가 끊기면 알려 주는 것)에 주기적으로 신호를 보내 둔다.
  let beat = null; // { t, ok, status | error }
  async function sendBeat() {
    const url = cfg.heartbeat.url;
    if (!url) return null;
    let r;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      r = { t: Date.now(), ok: res.ok, status: res.status };
    } catch (e) {
      r = { t: Date.now(), ok: false, error: e.name === 'TimeoutError' ? '시간 초과(8초)' : (e.cause && e.cause.code) || e.message };
    }
    if (!r.ok && (!beat || beat.ok)) console.error(`살아 있다는 신호를 보내지 못했습니다: ${r.error || 'HTTP ' + r.status}`);
    beat = r;
    return r;
  }
  let beatAt = 0;
  setInterval(() => {
    if (!cfg.heartbeat.url || Date.now() - beatAt < cfg.heartbeat.every * 60000 - 1000) return;
    beatAt = Date.now();
    sendBeat();
  }, 5000).unref();

  // ---------- 백업 ----------
  // 기록과 설정이 모두 저장 파일 하나에 있다. 그 사본과 프로젝트 키 파일을 백업 폴더에 둔다 (별도 프로세스라 수집은 멈추지 않는다).
  const stamp = (t) => { const d = new Date(t), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
  function backups() {
    try {
      return fs.readdirSync(BACKUP_DIR).filter((f) => /^watching-\d{8}-\d{6}\.db$/.test(f)).map((f) => { const st = fs.statSync(path.join(BACKUP_DIR, f)); return { file: f, size: st.size, t: st.mtimeMs }; }).sort((a, b) => b.t - a.t);
    } catch { return []; }
  }
  let running = null;
  function backup() {
    if (running) return running;
    const t0 = Date.now();
    const name = `watching-${stamp(t0)}.db`;
    const dest = path.join(BACKUP_DIR, name);
    running = new Promise((resolve) => {
      let err = '';
      try { fs.mkdirSync(BACKUP_DIR, { recursive: true }); } catch (e) { return resolve({ t: t0, ok: false, error: `백업 폴더를 만들 수 없습니다 (${e.message})` }); }
      try { // 백업하다가 디스크를 다 채우면 수집까지 멈춘다
        const st = fs.statfsSync(BACKUP_DIR), free = st.bavail * st.bsize, need = fs.statSync(path.join(DATA_DIR, 'watching.db')).size * 1.05 + 200 * 1048576;
        if (free < need) return resolve({ t: t0, ok: false, error: `디스크에 자리가 모자랍니다 (${(need / 1e9).toFixed(1)}GB 필요, ${(free / 1e9).toFixed(1)}GB 남음). 보관 개수를 줄이거나 WATCHING_BACKUP_DIR 로 다른 디스크를 정하세요` });
      } catch { /* 남은 자리를 알 수 없는 디스크면 그냥 뜬다 */ }
      const child = spawn(process.execPath, [path.join(__dirname, 'backup-worker.js'), path.join(DATA_DIR, 'watching.db'), dest], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      child.stderr.on('data', (d) => (err += d));
      child.on('error', (e) => resolve({ t: t0, ok: false, error: e.message }));
      child.on('exit', (code) => {
        if (code !== 0) { try { fs.rmSync(dest, { force: true }); } catch {} return resolve({ t: t0, ok: false, error: (err.trim().split('\n').pop() || `종료 코드 ${code}`).slice(0, 300) }); }
        // 프로젝트 키도 함께 둔다 (키가 없으면 되살린 뒤 에이전트가 모두 거부된다)
        try { if (KEY_FILE && fs.existsSync(KEY_FILE)) fs.copyFileSync(KEY_FILE, path.join(BACKUP_DIR, name.replace(/\.db$/, '.project.json'))); } catch {}
        // 오래된 것은 지운다
        for (const old of backups().slice(cfg.backup.keep)) for (const f of [old.file, old.file.replace(/\.db$/, '.project.json')]) { try { fs.rmSync(path.join(BACKUP_DIR, f), { force: true }); } catch {} }
        let size = 0;
        try { size = fs.statSync(dest).size; } catch {}
        resolve({ t: t0, ok: true, file: name, size, ms: Date.now() - t0 });
      });
    }).then((r) => {
      running = null;
      if (!r.ok) console.error(`백업 실패: ${r.error}`);
      lastBackup = r;
      storage.setSetting('backupLast', r);
      setAlert('backup', !r.ok, 'serious', '백업 실패', r.error || '', undefined);
      return r;
    });
    return running;
  }
  // 하루 한 번, 정해 둔 시각에. 그 시각에 꺼져 있었으면 켜진 뒤(10분 지나서) 뜬다.
  setInterval(() => {
    if (!cfg.backup.on || running) return;
    const now = Date.now(), last = (lastBackup && lastBackup.t) || 0;
    const dueToday = new Date(now).getHours() === cfg.backup.hour && now - last > 3600000 * 2;
    const overdue = now - last > 36 * 3600000 && now - STARTED > 600000;
    if (dueToday || overdue) backup();
  }, 60000).unref();

  // ---------- 수집 서버의 HTTPS 인증서 만료 ----------
  function certCheck() {
    if (!tlsInfo || !tlsInfo.notAfter) return;
    const days = Math.floor((tlsInfo.notAfter - Date.now()) / 86400000);
    setAlert('cert:collector', days <= cfg.cert.days, days <= 3 ? 'critical' : 'warning', '수집 서버 인증서 만료 임박', days < 0 ? '이미 만료됐습니다. 에이전트와 화면이 접속하지 못합니다' : `${days}일 뒤 만료됩니다. 만료되면 에이전트와 화면이 접속하지 못합니다`, undefined);
  }
  setTimeout(certCheck, 5000).unref();
  setInterval(certCheck, 3600000).unref();

  const view = () => ({
    ...cfg, health: '/health', beat, self: { cores: require('node:os').cpus().length, started: STARTED, pid: process.pid, node: process.version, rows: self },
    backupDir: BACKUP_DIR, backupLast: lastBackup, backupRunning: !!running, backups: backups(),
    certUntil: (tlsInfo && tlsInfo.notAfter) || 0, tooBig: S.tooBig || null,
  });
  function set(p) {
    cfg = clean({ ...cfg, ...(p && typeof p === 'object' ? p : {}) });
    storage.setSetting('upkeep', cfg);
    beatAt = 0;
    certCheck();
    return view();
  }
  Object.assign(S, { health, upkeep: { view, set, backup, sendBeat, days: () => cfg.cert.days } });
};
