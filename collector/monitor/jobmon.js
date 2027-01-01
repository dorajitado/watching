// 정기 작업 감시: 백업 · 정산 · cron 처럼 "정해진 때에 돌아야 하는 것"이 제때 끝났는지 지켜본다.
// 작업이 끝날 때 작업마다 하나씩 있는 전용 주소를 부르게 하고, 정해 둔 때가 지나도 신호가 없거나 실패로 끝나면 알린다.
//   GET|POST /job/<열쇠>          끝남 (성공)
//   GET|POST /job/<열쇠>/start    시작함 (걸린 시간을 재고, 멈춘 채 끝나지 않는 것을 잡는다)
//   GET|POST /job/<열쇠>/<숫자>   끝남 (명령의 종료 코드. 0 = 성공)
//   GET|POST /job/<열쇠>/fail     끝남 (실패)
const crypto = require('node:crypto');
const { badName, oneLine } = require('../core/clean');

const MIN = Number(process.env.WATCHING_JOB_MIN_MS) || 60000; // 테스트에서 1분을 줄여 쓴다
const { hide } = require('../core/secrets');
const DAY = 86400000;
const EARLY = 5 * 60000; // 예정보다 이만큼 먼저 온 신호는 이번 것으로 본다
const KEEP_MS = 90 * DAY;

module.exports = function createJobmon(S) {
  const { storage, touch, broadcast, setAlert, hushAlert, ops, START_AT, aliveUntil } = S;
  const db = storage.db;
  db.exec('CREATE TABLE IF NOT EXISTS job_runs (name TEXT, t REAL, ms REAL, ok REAL, code REAL, note TEXT); CREATE INDEX IF NOT EXISTS job_runs_i ON job_runs (name, t);');
  const ins = db.prepare('INSERT INTO job_runs VALUES (?, ?, ?, ?, ?, ?)');
  const recent = db.prepare('SELECT t, ms, ok, code, note FROM job_runs WHERE name = ? AND t BETWEEN ? AND ? ORDER BY t DESC LIMIT ?');
  const clean = () => storage.purgeOld('job_runs', ['name'], 't', Date.now() - KEEP_MS);
  clean();
  setInterval(clean, 6 * 3600000).unref();

  let jobs = (storage.getSetting('jobs') || []).filter((j) => j && j.name && j.token);
  const save = () => storage.setSetting('jobs', jobs);
  const shape = (r) => ({ t: r.t, ms: r.ms, ok: !!r.ok, code: r.code, note: hide(r.note || '') });
  const last = new Map(); // 이름 → 마지막으로 끝난 것
  for (const j of jobs) { const r = recent.get(j.name, 0, 9e15, 1); if (r) last.set(j.name, shape(r)); }
  const newToken = () => crypto.randomBytes(16).toString('hex');

  // ---------- 언제 돌아야 하나 ----------
  const at = (day, hm) => { const d = new Date(day); d.setHours(Number(hm.slice(0, 2)), Number(hm.slice(3)), 0, 0); return d; };
  // now 이전(dir -1) 또는 이후(dir 1)의 가장 가까운 예정 시각
  function slot(j, now, dir) {
    for (let i = 0; i <= 8; i++) {
      const d = new Date(now); d.setDate(d.getDate() + i * dir);
      const s = at(d, j.at);
      if ((!j.days.length || j.days.includes(s.getDay())) && (dir < 0 ? s.getTime() <= now : s.getTime() > now)) return s.getTime();
    }
    return 0;
  }
  // 신호가 오지 않은 채 지나가 버린 예정 시각 (없으면 0). 수집 서버가 꺼져 있던 동안의 것은 "모름"이라 알리지 않는다.
  function missed(j, now) {
    const seen = Math.max((last.get(j.name) || {}).t || 0, j.run || 0), grace = j.grace * MIN;
    const down = (t) => t >= aliveUntil - EARLY && t <= START_AT;
    if (j.mode === 'every') {
      let base = Math.max(seen, j.since);
      if (down(base + j.every * MIN + grace) && START_AT - aliveUntil > 60000) base = START_AT;
      return now > base + j.every * MIN + grace ? base + j.every * MIN : 0;
    }
    const due = slot(j, now - grace, -1);
    return due && due >= j.since && seen < due - EARLY && !(down(due) && START_AT - aliveUntil > 60000) ? due : 0;
  }
  function stateOf(j, now = Date.now()) {
    const l = last.get(j.name);
    if (j.run && j.max && now - j.run > j.max * MIN) return 'long';
    if (missed(j, now)) return 'late'; // 시작만 하고 끝나지 않은 채 다음 때가 지난 것도 여기서 걸린다
    if (j.run) return 'run';
    return l ? (l.ok ? 'ok' : 'fail') : 'wait';
  }
  function view(j, now = Date.now()) {
    const l = last.get(j.name) || null;
    const next = j.mode === 'every' ? Math.max(l ? l.t : 0, j.since) + j.every * MIN : slot(j, now, 1);
    return { agent: j.name, mode: j.mode, every: j.every, at: j.at, days: j.days, grace: j.grace, max: j.max, state: stateOf(j, now), late: missed(j, now), last: l && { ...l, note: l.note.slice(-300) }, run: j.run || 0, next, runs: recent.all(j.name, 0, 9e15, 30).map((r) => [r.t, r.ms, r.ok ? 1 : 0]).reverse() };
  }

  const clock = (t) => new Date(t).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  function check(j) {
    const st = stateOf(j), l = last.get(j.name), tg = { kind: 'job', name: j.name }, lateAt = (S.firing.get(`joblate:${j.name}`) || {}).since || 0;
    setAlert(`joblate:${j.name}`, st === 'late', 'critical', '정기 작업이 돌지 않음', st === 'late' ? `${clock(missed(j, Date.now()))} 에 돌았어야 하는데 끝났다는 신호가 없습니다${l ? ` (마지막으로 끝난 때 ${clock(l.t)})` : ''}` : l && l.t > lateAt ? `${clock(l.t)} 에 다시 돌았습니다` : j.run > lateAt ? `${clock(j.run)} 에 다시 시작했습니다` : st === 'long' ? `${clock(j.run)} 에 시작한 것이 아직 끝나지 않아 "정기 작업이 끝나지 않음" 으로 이어서 알립니다` : '돌 때가 바뀌어 다음 때를 기다립니다', tg);
    // 다시 도는 중에는 앞의 실패를 풀지 않는다 (끝나 봐야 안다)
    if (!j.run) setAlert(`jobfail:${j.name}`, !!l && !l.ok, 'critical', '정기 작업 실패', l ? (l.ok ? `${clock(l.t)} 에 성공했습니다` : `종료 코드 ${l.code == null ? '없음' : l.code}${l.note ? ' · ' + oneLine(l.note.slice(-160), 160) : ''}`) : '', tg);
    setAlert(`joblong:${j.name}`, st === 'long', 'warning', '정기 작업이 끝나지 않음', st === 'long' ? `시작한 지 ${Math.round((Date.now() - j.run) / 60000)}분째입니다 (기준 ${j.max}분)` : '끝났습니다', tg);
  }
  const told = new Map(); // 이름 → 마지막으로 화면에 알린 상태
  const tell = (j) => { const v = view(j); told.set(j.name, v.state); broadcast('job', v); };
  setInterval(() => { for (const j of jobs) { check(j); if (told.get(j.name) !== stateOf(j)) tell(j); } }, Math.min(5000, MIN)).unref();

  // ---------- 신호 받기 ----------
  function signal(j, what, note) {
    const now = Date.now();
    touch('job', j.name, {});
    ops.usage('job', j.name, 0);
    if (what === 'start') { j.run = now; save(); check(j); tell(j); return; }
    const code = /^-?\d{1,10}$/.test(what) ? Number(what) : null, ok = what === '' || code === 0;
    const r = { t: now, ms: j.run ? now - j.run : null, ok, code, note };
    ins.run(j.name, now, r.ms, ok ? 1 : 0, code, note);
    last.set(j.name, r);
    if (j.run) { j.run = 0; save(); }
    check(j); tell(j);
  }
  // 전용 주소로 온 요청이면 처리한다. 주소의 열쇠를 아는 것만 받으므로 로그인이나 프로젝트 키는 필요 없다.
  function route(req, res, url) {
    const m = /^\/job\/([a-f0-9]{32})(?:\/([a-z0-9-]{1,11}))?\/?$/.exec(url.pathname);
    const j = m && jobs.find((x) => x.token.length === m[1].length && crypto.timingSafeEqual(Buffer.from(x.token), Buffer.from(m[1])));
    const what = (m && m[2]) || '';
    if (!j || !['GET', 'HEAD', 'POST', 'PUT'].includes(req.method) || !/^(|start|fail|-?\d+)$/.test(what)) { req.resume(); return S.sendJson(res, 404, { error: '없는 주소입니다. 대시보드의 "정기 작업" 화면에서 주소를 다시 복사하세요.' }); }
    let body = '', big = 0;
    req.setEncoding('utf8');
    req.on('data', (c) => { body = (body + c).slice(-2000); if ((big += c.length) > 5e6) req.destroy(); }); // 끝부분만 남긴다: 실패한 까닭은 보통 마지막 줄에 있다
    req.on('end', () => { signal(j, what, hide(body.replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim())); S.sendJson(res, 200, { ok: true }); });
  }

  // ---------- 등록 · 고치기 ----------
  const int = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) && v !== '' && v != null ? Math.min(hi, Math.max(lo, n)) : d; };
  function put(b) {
    const name = oneLine(b.name, 60), old = jobs.find((j) => j.name === name);
    if (!name || /[/\\]/.test(name) || badName(name)) return { error: '이름을 넣으세요 (/ 는 쓸 수 없습니다)' };
    if (b.renew) { if (!old) return { error: '없는 작업입니다' }; old.token = newToken(); save(); return { name, token: old.token }; }
    if (old && !b.edit) return { error: '같은 이름이 이미 있습니다' };
    if (!old && b.edit) return { error: '없는 작업입니다' };
    if (!old && jobs.length >= 200) return { error: '정기 작업은 200개까지 만들 수 있습니다' };
    const mode = b.mode === 'every' ? 'every' : 'at';
    if (mode === 'at' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.at || ''))) return { error: '시각을 정해 주세요 (예: 02:00)' };
    const c = { mode, every: int(b.every, 1, 60 * 24 * 31, 60), at: mode === 'at' ? b.at : '', days: mode === 'at' ? [...new Set((Array.isArray(b.days) ? b.days : []).map(Number).filter((d) => d >= 0 && d <= 6 && Number.isInteger(d)))].sort() : [], grace: int(b.grace, 0, 1440, 30), max: int(b.max, 0, 10080, 0) };
    if (c.days.length === 7) c.days = [];
    const j = old || { name, token: newToken(), run: 0 };
    Object.assign(j, c, { since: Date.now() }); // 정한 때부터 센다: 예정을 바꾸자마자 "돌지 않음"이라고 하지 않는다
    if (!old) jobs.push(j);
    save();
    touch('job', name, {});
    check(j); tell(j);
    return { name, token: j.token };
  }
  function drop(name) {
    jobs = jobs.filter((j) => j.name !== name);
    save();
    last.delete(name); told.delete(name);
    for (const k of ['joblate', 'jobfail', 'joblong']) hushAlert(`${k}:${name}`);
  }
  S.jobmon = {
    route, put, drop,
    snapshot: () => Object.fromEntries(jobs.map((j) => [j.name, view(j)])),
    // 주소(열쇠)는 관리자에게만 보여 준다
    detail(name, from, to, admin) { const j = jobs.find((x) => x.name === name); return j ? { ...view(j), history: recent.all(name, from, to, 500).map(shape), ...(admin ? { token: j.token } : {}) } : null; },
    list: () => jobs.map((j) => ({ name: j.name, state: stateOf(j) })),
  };
};
