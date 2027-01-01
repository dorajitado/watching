// 수집: 에이전트가 보낸 묶음 하나를 받아 대상별로 보관 · 저장하고, 기준을 넘었는지 본다.
const crypto = require('node:crypto');
const { hideEnv, badName, strict, num, cleanTx, cleanActive, slimSample, shapeServer, shapeProcs } = require('../core/clean');
const { hide, hideDeep } = require('../core/secrets');
const diskPct = require('../core/disk');

module.exports = function createIngest(S) {
  const { foreign, storage, servers, apps, games, txById, newServer, newApp, newGame, getOr, touch, broadcast, txPoint, ruleOf, held, checkWatches, pushEvent, setAlert, traceRoot, logs, releases, dbmon, netmon, checkCustom, stats } = S;

  const USAGE_KIND = { server: 'server', procs: 'server', log: 'server', app: 'app', diag: 'app', profile: 'app', db: 'db', 'db-result': 'db', game: 'game', snmp: 'net' };

  // 대상 → 자동 프로파일을 마지막으로 받은 시각
  const autoDiagAt = new Map();
  const diskBase = storage.getSetting('diskBase') || {};

  // ---------- 서버 ----------
  // 알림 글 뒤에 붙이는 기준: " (기준 85% · 6초 넘게)"
  const basis = (r, unit) => ` (기준 ${r.value}${unit}${r.for ? ` · ${r.for}초 넘게 이어지면` : ''})`;
  const gpuAt = new Map(); // 서버 -> GPU 값이 마지막으로 온 시각
  function checkServer(m) {
    const a = m.agent;
    const tg = { kind: 'server', name: a };
    // 항목 하나: 기준을 넘은 상태가 지속 시간만큼 이어지면 알린다
    const check = (k, value, level, title, detail, sub = '', unit = '%') => {
      const r = ruleOf('server', a, k);
      setAlert(`${k}:${a}${sub}`, held(`${k}:${a}${sub}`, r.on && value >= r.value, r.for), level, title, `${detail}${basis(r, unit)}`, tg, r.on);
    };
    // CPU 는 1초짜리 값이 크게 출렁인다: 앞뒤 2초의 평균으로 판단한다
    const all = servers.get(a).samples, near = all.slice(-2).filter((x) => m.t - x.t < 2500), cpu = near.length ? near.reduce((s, x) => s + x.cpu, 0) / near.length : m.cpu;
    check('cpu', cpu, 'warning', 'CPU 사용률 높음', `${cpu.toFixed(0)}%`);
    const memPct = (m.memUsed / m.memTotal) * 100;
    check('mem', memPct, 'warning', '메모리 사용률 높음', `${memPct.toFixed(0)}%`);
    // GPU: 여러 장이면 가장 높은 값으로 본다
    const gpus = Array.isArray(m.gpu) ? m.gpu : [];
    if (gpus.length) {
      const util = Math.max(...gpus.map((g) => g.util || 0));
      check('gpu', util, 'warning', 'GPU 사용률 높음', `${util.toFixed(0)}%`);
      const gm = Math.max(...gpus.map((g) => (g.memTotal ? (g.memUsed / g.memTotal) * 100 : 0)));
      check('gpuMem', gm, 'warning', 'GPU 메모리 부족', `${gm.toFixed(0)}% 사용`);
      const temp = Math.max(...gpus.map((g) => g.temp || 0));
      check('gpuTemp', temp, 'serious', 'GPU 온도 높음', `${temp.toFixed(0)}℃`, '', '℃');
      gpuAt.set(a, Date.now());
    } else if (Date.now() - (gpuAt.get(a) || gpuAt.set(a, Date.now()).get(a)) > 60000) { // 그래픽 카드를 떼었거나 드라이버가 멈췄다: 1분 넘게 값이 없으면 그 알림은 내린다
      for (const [k, title] of [['gpu', 'GPU 사용률 높음'], ['gpuMem', 'GPU 메모리 부족'], ['gpuTemp', 'GPU 온도 높음']]) if (S.alertState.get(`${k}:${a}`)) setAlert(`${k}:${a}`, false, 'warning', title, 'GPU 값이 더 오지 않음', tg);
    }
    const disks = (m.disks || []).filter((d) => d.total > 0);
    // 에이전트를 바꿔 남은 양을 보내기 시작한 때를 적어 둔다: 그 전의 사용률은 전체 크기로 센 값이라 이어서 견주면 갑자기 는 것처럼 보인다
    if (!diskBase[a] && disks.some((d) => d.avail != null)) { diskBase[a] = Date.now(); storage.setSetting('diskBase', diskBase); }
    for (const d of disks) {
      const pct = diskPct(d);
      check('disk', pct, 'critical', `디스크 여유 공간 부족 (${d.name})`, `${pct.toFixed(0)}% 사용`, `:${d.name}`);
    }
    // 떼어 낸 디스크의 알림이 영원히 켜져 있지 않게
    if (disks.length) for (const [k, f] of S.firing) if (k.startsWith(`disk:${a}:`) && f.target && f.target.name === a && !disks.some((d) => k === `disk:${a}:${d.name}`)) setAlert(k, false, 'critical', f.title, '디스크가 더 보이지 않음 (떼어 냈거나 연결이 풀림)', tg);
    checkCustom('server', a, {
      cpu, mem: memPct, disk: disks.length ? Math.max(...disks.map(diskPct)) : null,
      rx: m.netRx / 1024, tx: m.netTx / 1024, procs: m.procCount != null ? m.procCount : Array.isArray(m.procs) ? m.procs.length : null,
      gpu: gpus.length ? Math.max(...gpus.map((g) => g.util || 0)) : null, gpuTemp: gpus.length ? Math.max(...gpus.map((g) => g.temp || 0)) : null,
      wa: m.cpuX ? m.cpuX[2] : null, st: m.cpuX ? m.cpuX[3] : null, swap: m.memX && m.memX.swT > 0 ? (m.memX.sw / m.memX.swT) * 100 : null, nicErr: Array.isArray(m.nics) ? m.nics.reduce((s, x) => s + (x.err || 0) + (x.drop || 0), 0) : null,
      tw: ((servers.get(a) || {}).procs || {}).states ? servers.get(a).procs.states.tw || 0 : null, cw: ((servers.get(a) || {}).procs || {}).states ? servers.get(a).procs.states.cw || 0 : null, est: ((servers.get(a) || {}).procs || {}).states ? servers.get(a).procs.states.est || 0 : null,
      ioUtil: m.io ? m.io.util : null, inode: (m.disks || []).some((d) => d.inodes) ? Math.max(...m.disks.filter((d) => d.inodes).map((d) => (d.inodesUsed / d.inodes) * 100)) : null,
    });
  }

  // ---------- 애플리케이션 ----------
  // 알림 글에 "어디가 문제인지"를 함께 적는다: 실패가 가장 많은(또는 시간을 가장 많이 쓴) 요청.
  // 앞의 "N건 중 M건"과 같은 초의 같은 요청만 센다. 따로 세면 한 곳의 실패가 전체보다 많게 적힐 수 있다
  function worst(app, secs, total, failed) {
    const by = new Map();
    let n = 0;
    for (const x of secs) for (const [k, v] of (app.svcSecs && app.svcSecs.get(x.t)) || []) {
      const e = by.get(k) || by.set(k, { n: 0, sum: 0, err: 0 }).get(k);
      e.n += v.n; e.sum += v.sum; e.err += v.err; n += v.n;
    }
    if (n < total) return ''; // 수집 서버를 방금 다시 켜서 기능별로는 일부만 알 때
    const top = [...by].filter(([, v]) => !failed || v.err).sort((a, b) => (failed ? b[1].err - a[1].err : b[1].sum - a[1].sum))[0];
    return top ? ` · 가장 많은 곳: ${String(top[0]).slice(0, 80)} (${failed ? `${top[1].err}건 실패` : `평균 ${Math.round(top[1].sum / top[1].n)}ms`})` : '';
  }
  function checkApp(name, app, stat) {
    const tg = { kind: 'app', name };
    const sum = (list) => { const count = list.reduce((s, x) => s + x.tps, 0), errs = list.reduce((s, x) => s + x.err, 0); return { count, errs, errRate: count ? (errs / count) * 100 : 0, avg: count ? list.reduce((s, x) => s + x.avg * x.tps, 0) / count : 0 }; };
    const live = app.stats.slice(-240).filter((x) => !x.late); // 늦게 도착해 끼워 넣은 과거의 초는 지금의 판단에 쓰지 않는다
    const recent = live.slice(-10);
    const { count, errs, errRate, avg } = sum(recent);
    // 알림 판단: 보통은 최근 10초(20건 이상). 요청이 적은 서비스는 10초에 20건이 모이지 않으므로 최근 1분(5건 이상)을 본다.
    // 에러율은 한두 건으로 크게 흔들리므로, 1분으로 볼 때는 실패가 3건 이상일 때만 알린다.
    const wide = count < 20;
    const seen = wide ? live.slice(-60) : recent, w = wide ? sum(seen) : { count, errs, errRate, avg };
    const enough = wide ? w.count >= 5 : true;
    const span = wide ? '최근 1분' : '최근 10초';
    const R = (k) => ruleOf('app', name, k);
    const on = (k, cond) => held(`${k === 'errRate' ? 'err' : k}:${name}`, R(k).on && cond, R(k).for);
    setAlert(`err:${name}`, on('errRate', enough && (!wide || w.errs >= 3) && w.errRate >= R('errRate').value), 'critical', '에러율 급증', `${span} ${w.errRate.toFixed(1)}% (${w.count}건 중 ${w.errs}건 실패)${basis(R('errRate'), '%')}${w.errRate >= R('errRate').value ? worst(app, seen, w.count, true) : ''}`, tg, R('errRate').on);
    setAlert(`slow:${name}`, on('slow', enough && w.avg >= R('slow').value), 'serious', '응답시간 지연', `${span} 평균 ${w.avg.toFixed(0)}ms (${w.count}건)${basis(R('slow'), 'ms')}${w.avg >= R('slow').value ? worst(app, seen, w.count, false) : ''}`, tg, R('slow').on);
    setAlert(`active:${name}`, on('active', stat.active >= R('active').value), 'serious', '액티브 트랜잭션 적체', `${stat.active}건 진행 중${basis(R('active'), '건')}`, tg, R('active').on);
    checkCustom('app', name, { tps: recent.length ? count / recent.length : 0, avg, errRate, errs, active: stat.active });
    // 기능 하나만 보는 조건: 최근 1분의 요청에서 그 기능만 골라 센다 (5초마다)
    const only = S.svcRules(name);
    if (only.length && Date.now() - (app.svcAt || 0) >= 5000) {
      app.svcAt = Date.now();
      const since = Date.now() - 62000, by = new Map(only.map((s) => [s, { n: 0, sum: 0, err: 0 }]));
      for (let i = app.tx.length - 1, late = 0; i >= 0 && late < 200; i--) { const x = app.tx[i]; if (x.end < since) { late++; continue; } const e = by.get(x.service); if (e) { e.n++; e.sum += x.elapsed; if (x.error) e.err++; } }
      for (const [s, e] of by) checkCustom('app', name, { tps: e.n / 60, avg: e.n ? e.sum / e.n : null, errRate: e.n >= 5 || e.err >= 3 ? (e.err / e.n) * 100 : null, errs: e.err }, s);
    }
  }

  // 트레이서가 1초 묶음으로 보내므로 "도착 시각"이 아니라 "종료 시각"의 초 단위로 센다.
  // 묶음이 늦게 도착해도 빠지지 않도록 2초 전 구간을 확정해 내보낸다.
  function addToBucket(app, x) {
    // 늦게 도착한 기록(OpenTelemetry 는 몇 초씩 모아서 보낸다)도 집계에서 빠지지 않게, 이미 마감한 초 대신 지금 초에 넣는다
    // 앞선 시각도 지금 초로 당긴다 (미래의 초에 넣으면 그 초가 올 때까지 집계와 알림이 늦어진다)
    const nowSec = Math.floor(Date.now() / 1000);
    // 수집 서버가 몇 초 멈췄다 돌아왔으면 아직 마감하지 않은 초가 여럿이다: 제 초에 넣는다 (한 초에 몰아넣으면 없던 "가장 바쁠 때"가 생긴다)
    const sec = Math.min(nowSec, Math.max(Math.floor(x.end / 1000), Math.min(nowSec - 1, app.lastSec ? app.lastSec + 1 : nowSec - 15)));
    const b = app.buckets.get(sec) || { count: 0, sum: 0, err: 0, svc: new Map(), iv: [] };
    if (b.iv.length < 20000) b.iv.push(x.start, x.end);
    const e = b.svc.get(x.service) || b.svc.set(x.service, { n: 0, sum: 0, err: 0 }).get(x.service);
    e.n++; e.sum += x.elapsed; if (x.error) e.err++;
    b.count++;
    b.sum += x.elapsed;
    if (x.error) b.err++;
    app.buckets.set(sec, b);
  }

  const instOf = (msg) => String(msg.inst || msg.host || '').replace(/[<>"'&]/g, '').slice(0, 120);

  // 최근 60초 호출 관계
  const topology = (name, app) => S.stats.liveMap(name, app.tx);
  // 이 앱이 도는 서버 이름. 여러 서버에서 돌면 '' (localhost 가 어디인지 하나로 말할 수 없다)
  const appHosts = new Map(); // 앱 → Map(서버 → 마지막으로 본 때)
  function homeOf(name) {
    const m = appHosts.get(name), cut = m ? Math.max(...m.values()) - 60000 : 0, now = m ? [...m].filter(([, t]) => t > cut) : [];
    if (now.length) return now.length === 1 ? now[0][0] : '';
    return (S.targets.get('app:' + name) || {}).host || '';
  }

  // ---------- 게임 ----------
  function ingestGame(name, msg, now) {
    const g = getOr(games, name, newGame);
    const tg = { kind: 'game', name };
    const frames = Array.isArray(msg.frames) ? msg.frames.slice(0, 1000) : [];
    const sum = frames.reduce((s, v) => s + v, 0);
    const sec = {
      t: now,
      fps: sum > 0 ? (frames.length * 1000) / sum : 0,
      avg: frames.length ? sum / frames.length : 0,
      worst: frames.length ? Math.max(...frames) : 0,
      managedMb: msg.managedMb || 0,
      totalMb: msg.totalMb || 0,
      gc: msg.gc || 0,
      fighting: msg.fighting || 0,
      scene: String(msg.scene || ''),
      x: msg.x || 0,
      y: msg.y || 0,
      z: msg.z || 0,
      health: msg.health || 0,
      maxHealth: msg.maxHealth || 0,
    };
    g.series.push(sec);
    storage.gameSeries(name, sec);

    // 프레임별 시각은 묶음의 끝에서부터 거꾸로 계산한다
    const points = [];
    let t = now;
    for (let i = frames.length - 1; i >= 0; i--) {
      points.push([Math.round(t), Math.round(frames[i] * 10) / 10]);
      t -= frames[i];
    }
    points.reverse();
    g.frames.push(...points);

    const spikes = hideDeep((msg.spikes || []).slice(0, 50));
    const logs = hideDeep((msg.logs || []).slice(0, 20));
    const spans = hideDeep((msg.spans || []).slice(0, 20));
    const notes = hideDeep((msg.events || []).slice(0, 50));
    g.spikes.push(...spikes);
    g.logs.push(...logs);
    g.spans.push(...spans);
    g.notes.push(...notes);
    for (const [kind, list] of [['spikes', spikes], ['logs', logs], ['spans', spans], ['notes', notes]]) for (const it of list) storage.gameItem(name, kind, it, it.t || it.end || now);

    for (const l of logs) pushEvent('serious', `게임 ${l.level === 'Exception' ? '예외' : '에러'}`, String(l.msg || '').slice(0, 120), tg);
    g.lowFps = frames.length && sec.fps < S.rules.game.fps.value ? g.lowFps + 1 : 0;
    setAlert(`fps:${name}`, S.rules.game.fps.on && g.lowFps >= 5, 'warning', '프레임 저하', `${sec.scene} · ${sec.fps.toFixed(0)} FPS`, tg);

    broadcast('game', { agent: name, sec, frames: points, spikes, logs, spans, notes });
  }

  // 초당 통계를 확정해 내보낸다 (1초마다 불린다)
  let ticked = 0, waited = false;
  function statTick(now) {
    // 수집 서버가 몇 초 멈췄다 깨면 타이머가 밀려 있던 요청보다 먼저 온다. 그때 초를 마감하면 밀린 것이 모두 한 초에 몰리므로, 밀린 것을 먼저 읽는다.
    // 한 번만 미룬다: 벅차서 자꾸 멈추는 동안에도 통계와 알림은 나가야 한다
    const late = ticked && now - ticked > 2500 && !waited;
    ticked = now; waited = late;
    if (late) return;
    const sec = Math.floor(now / 1000) - 2;
    for (const [name, app] of apps) {
      // 수집 서버가 잠깐 멈췄다 돌아오면 그 사이의 초가 여러 개 밀려 있다. 버리지도 합치지도 않고, 저마다의 초로 차례대로 내보낸다.
      for (const k of [...app.buckets.keys()].filter((k) => k < sec).sort((a, b) => a - b)) closeSec(name, app, k, now, false);
      // 에이전트가 꺼져 아무것도 오지 않는 동안은 "0건"이 아니라 "기록 없음"이다 (보고서가 살아 있던 것으로 세지 않게). OpenTelemetry 는 요청이 없으면 아무 신호도 없어 가릴 수 없다
      const quiet = !app.buckets.has(sec) && now - Math.max(app.active.t, app.lastTx || 0) > 30000 && (S.targets.get('app:' + name) || {}).os !== 'otel';
      closeSec(name, app, sec, now, true, quiet);
    }
  }
  // 꺼질 때 아직 확정하지 않은 마지막 몇 초도 남긴다 (요청 기록에는 있는데 통계에서 빠지지 않게)
  storage.onExit.push(() => { for (const [name, app] of apps) for (const k of [...app.buckets.keys()].sort((a, b) => a - b)) { try { closeSec(name, app, k, Date.now(), false); } catch { /* 나머지 기록은 마저 쓴다 */ } } });
  // 한꺼번에 처리한 가장 많은 수: 그 초에 끝난 요청들이 겹친 정도. 에이전트가 1초마다 보내는 "처리 중" 수는 그 사이에 몰렸다 끝난 것을 놓친다
  function overlap(iv) {
    const ev = []; for (let i = 0; i < iv.length; i += 2) ev.push([iv[i], 1], [Math.max(iv[i + 1], iv[i] + 0.5), -1]);
    ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let n = 0, top = 0; for (const [, d] of ev) { n += d; if (n > top) top = n; } return top;
  }
  function closeSec(name, app, sec, now, last, quiet) {
      const b = app.buckets.get(sec) || { count: 0, sum: 0, err: 0, iv: [] }, svc = b.svc || new Map();
      app.buckets.delete(sec); app.lastSec = Math.max(app.lastSec || 0, sec); if (b.count) app.lastTx = now;
      const stat = {
        t: sec * 1000 + 500,
        tps: b.count,
        avg: b.count ? b.sum / b.count : 0,
        err: b.err,
        active: now - app.active.t < 5000 ? app.active.list.length : 0,
      };
      stat.amx = Math.max(stat.active, overlap(b.iv));
      if (app.users) { for (const [k, t] of app.users) if (now - t > 300000) app.users.delete(k); stat.users = app.users.size; }
      app.stats.push(stat);
      const secs = (app.svcSecs = app.svcSecs || new Map()); // 초마다 기능별로 센 것: 최근 1분만
      if (svc.size) secs.set(stat.t, svc);
      for (const k of secs.keys()) { if (k >= stat.t - 90000) break; secs.delete(k); }
      if (!quiet) storage.stat(name, stat);
      if (last) checkApp(name, app, stat);
      broadcast('stat', { agent: name, ...stat });
  }

  // ---------- 수집 ----------
  // 원격 진단: 관리자가 요청하면 다음 전송의 응답에 실어 에이전트로 보낸다
  S.SKEW_SEC = 30; // 앱 서버의 시계가 이만큼 어긋나면 알린다
  const rtInfo = new Map(), rtInsts = (S.rtInsts = new Map()); // 앱 → 실행 환경 (마지막 것) · 앱 → 인스턴스마다
  // 애플리케이션이 도는 프로세스 번호들: 서버의 프로세스 목록에서 "이것이 그 애플리케이션"이라고 이어 준다
  S.appPids = (name) => { const out = new Set(), i = rtInfo.get(name), a = apps.get(name); if (i && i.pid) out.add(i.pid); for (const k of (a && a.insts ? a.insts.keys() : [])) { const m = /:(\d+)(?::\d+)?$/.exec(k); if (m) out.add(Number(m[1])); } return out; };
  // 그 요청을 처리한 프로세스의 작업 폴더. 함수 위치(src/order.js:12)는 이 폴더를 기준으로 적혀 있어, 붙이면 실제 파일 경로가 된다
  // 서버 에이전트가 프로세스 목록에 이미 담아 보내는 값이라 애플리케이션 에이전트는 더 하는 일이 없다. 서버 에이전트가 없거나 Windows 면 모른다
  S.rootOf = (x) => {
    const m = /^(.+?):(\d+)(?::\d+)?$/.exec(x.inst || '');
    if (!m) return '';
    const info = (rtInsts.get(x.agent) || new Map()).get(x.inst), entry = info && info.entry ? String(info.entry).split(/[\\/]/).pop() : '';
    for (const [name, sv] of servers) {
      if (name !== m[1] && ((sv.samples.slice(-5).reverse().find((s) => s.info) || {}).info || {}).host !== m[1]) continue;
      const d = S.procs.def(name, Number(m[2]), x.start);
      if (d && d.cwd && (!entry || String(d.cmd || '').includes(entry))) return d.cwd;
    }
    return '';
  };
  const diagQueue = new Map(); // 앱 → [{ id, kind, sec, t }]
  function takeDiag(name, msg) {
    const q = diagQueue.get(name), me = msg ? instOf(msg) : '';
    if (!q || !q.length || (msg && msg.boss)) return null;
    // 어느 인스턴스에 시킨 것인지 적혀 있으면 그 인스턴스만 받아 간다
    const mine = q.filter((c) => !c.inst || c.inst === me), rest = q.filter((c) => c.inst && c.inst !== me);
    if (rest.length) diagQueue.set(name, rest); else diagQueue.delete(name);
    return mine.length ? { cmd: mine.map(({ inst, ...c }) => c) } : null;
  }
  setInterval(() => {
    // 90초 안에 결과가 오지 않으면 실패로 닫는다
    for (const [name, q] of diagQueue) if (q.every((c) => Date.now() - c.t > 30000)) diagQueue.delete(name);
  }, 10000).unref();

  function ingest(msg) {
    const now = Date.now();
    const name = String(msg.agent || '').slice(0, 80);
    if (!name || badName(name)) return;
    if (USAGE_KIND[msg.type] && foreign(USAGE_KIND[msg.type], name)) return;
    if (msg.type === 'server') msg = shapeServer(strict(msg));
    else if (msg.type === 'procs') { const { items, defs, ...rest } = msg; msg = { ...shapeProcs(strict(rest)), items, defs }; } // 프로세스 하나하나(items · defs)는 procs.js 가 다듬는다
    switch (msg.type) {
      case 'server': {
        const had = servers.get(name), before = had && had.samples[had.samples.length - 1];
        const same = !msg.info && !!before;
        if (same) msg.info = before.info; // 바뀌지 않는 정보는 에이전트가 30초에 한 번만 보낸다
        touch('server', name, { os: msg.os, host: msg.info && msg.info.host });
        // 에이전트가 잰 시각(at)과 보낸 시각(now)의 차이만큼 과거의 기록이다 (두 값 모두 에이전트의 시계라, 시계가 틀려도 차이는 맞다)
        const heldMs = Number(msg.now) - Number(msg.at);
        const late = Number.isFinite(heldMs) && heldMs > 5000 && heldMs < 86400000;
        const m = { ...msg, agent: name, t: late ? now - heldMs : now };
        delete m.type; delete m.at; delete m.now;
        const sv = getOr(servers, name, newServer);
        if (before && before.info) slimSample(before);
        if (late && sv.samples.length && sv.samples[sv.samples.length - 1].t > m.t) { sv.samples.push(m); sv.samples.sort((a, b) => a.t - b.t); } else sv.samples.push(m);
        storage.sample(m);
        if (!late) checkServer(m); // 지나간 기록으로는 알리지 않는다
        broadcast('server', same ? { ...m, info: undefined } : m); // 화면도 앞의 정보를 기억한다
        break;
      }
      case 'procs':
        touch('server', name);
        getOr(servers, name, newServer).procs = { t: now, list: msg.list || [], names: msg.names, cmds: msg.cmds, ports: msg.ports, conns: msg.conns, states: msg.states };
        S.procs.take(name, msg, now);
        broadcast('procs', { agent: name, ...servers.get(name).procs });
        checkWatches(name);
        break;
      case 'app': {
        if (Array.isArray(msg.logs) && msg.logs.length) logs.ingest('app', name, msg.logs);
        // 트레이서가 1초마다 보내는 묶음: 종료된 트랜잭션 + 진행 중 목록
        touch('app', name, { ...(msg.host ? { host: String(msg.host).slice(0, 80) } : {}), ...(msg.otel ? { os: 'otel' } : {}) });
        if (msg.host) { const m = getOr(appHosts, name, () => new Map()), h = String(msg.host).slice(0, 80); m.delete(h); m.set(h, now); if (m.size > 60) m.delete(m.keys().next().value); }
        if (msg.rel != null) releases.seen(name, msg.rel);
        if (msg.rtInfo && typeof msg.rtInfo === 'object') {
          const i = hideDeep(strict(msg.rtInfo, true)), m = getOr(rtInsts, name, () => new Map());
          if (msg.agentV) i.agentV = String(msg.agentV).replace(/[<>"'&]/g, '').slice(0, 20);
          i.host = String(msg.host || '').replace(/[<>"'&]/g, '').slice(0, 80); i.seen = now;
          rtInfo.set(name, i); m.delete(instOf(msg)); m.set(instOf(msg), i);
          if (m.size > 60) m.delete(m.keys().next().value);
        }
        if (msg.rt && typeof msg.rt === 'object') {
          msg.rt = strict(msg.rt);
          const pools = (Array.isArray(msg.pools) ? msg.pools : []).filter((p) => p && typeof p === 'object').slice(0, 20).map((p) => { const o = { name: String(p.name == null ? '' : p.name).slice(0, 80) }; for (const k of Object.keys(p).slice(0, 20)) if (k !== 'name') o[k] = num(p[k]); return o; });
          storage.rt(name, now, msg.rt, pools, instOf(msg));
          const r = msg.rt;
          const v = { heapMb: (r.heap || 0) / 1048576, heapPct: r.heapMax ? (r.heap / r.heapMax) * 100 : 0, gcMs: (r.gcMs || 0) / 5 };
          if (r.lag != null) v.lag = r.lag;
          if (r.threads != null) v.threads = r.threads;
          if (pools.length) {
            v.poolUse = Math.max(...pools.map((p) => (p.max ? (((p.total || 0) - (p.idle || 0)) / p.max) * 100 : 0)));
            v.poolWait = Math.max(...pools.map((p) => p.acqMax || 0));
          }
          checkCustom('app', name, v);
        }
        const app = getOr(apps, name, newApp);
        const points = [];
        // 앱 서버의 시계가 수집 서버와 다르면 기록 시각을 맞춘다 (now = 에이전트가 보낸 순간의 그쪽 시계). 5초 안쪽은 전송 지연으로 본다.
        const sentAt = Number(msg.now);
        const skew = Number.isFinite(sentAt) && sentAt > 0 && Math.abs(now - sentAt) >= 5000 ? now - sentAt : 0;
        if (Number.isFinite(sentAt) && sentAt > 0) setAlert(`skew:${name}`, Math.abs(skew) >= S.SKEW_SEC * 1000, 'warning', '서버 시계가 맞지 않음', `애플리케이션 서버의 시계가 수집 서버보다 ${Math.round(Math.abs(skew) / 1000)}초 ${skew < 0 ? '빠릅니다' : '느립니다'}. 기록 시각은 자동으로 맞췄지만, 서버의 시간 동기화(NTP)를 확인하세요`, { kind: 'app', name });
        const lateStats = new Map(); // 늦게 도착한 기록(수집 서버가 꺼져 있던 동안의 것)의 초별 합계
        for (const raw of Array.isArray(msg.tx) ? msg.tx.slice(0, 5000) : []) {
          const x = cleanTx(raw);
          if (!x) continue; // 형식이 맞지 않는 기록은 버린다
          x.agent = name;
          x.inst = instOf(msg) || undefined; // 같은 애플리케이션이 여러 대 · 여러 프로세스로 돌 때 어느 것이 처리했는가
          if (!x.rum && S.wanted.delete(x.id)) x.rum = x.id; // 이 요청을 부른 브라우저의 소식이 먼저 와 있다
          // 이미 받은 요청이 다시 온 것이다 (저장까지 했는데 답이 끊겨 에이전트가 같은 묶음을 또 보냈다). 통계에 두 번 더하지 않는다
          const had = txById.get(x.id);
          if (had && had.agent && had.agent !== name) continue; // 다른 애플리케이션의 요청 번호를 덮어쓰지 못한다
          if (had && had.agent === name && had.service === x.service && had.elapsed === x.elapsed) continue;
          if (skew) { x.start += skew; x.end += skew; }
          if (x.end > now + 5000) { const over = x.end - now; x.start -= over; x.end -= over; } // 아직 오지 않은 시각은 없다 (그대로 두면 메모리에서 지워지지 않는다)
          if (typeof x.trace === 'string' && x.trace.length === 32 && !traceRoot.has(x.trace)) { traceRoot.set(x.trace, x.id); if (traceRoot.size > 30000) traceRoot.delete(traceRoot.keys().next().value); }
          if (x.ip && now - x.end < 300000) { const u = app.users || (app.users = new Map()), who = String(x.fwd || '').split(',')[0].trim() || x.ip; u.delete(who); u.set(who, x.end); if (u.size > 50000) u.delete(u.keys().next().value); } // 최근 5분에 다녀간 IP (세기만 하고 저장하지 않는다)
          stats.note(name, x); // 기능 · 외부 호출 · 부른 쪽 · 접속 IP 별 합계 (접속 IP 는 여기서 다듬는다)
          app.tx.push(x);
          storage.tx(name, x);
          txById.set(x.id, x);
          if (x.rum) storage.link(String(x.rum).slice(0, 32), x.id, name, x.end); // 브라우저의 서버 호출과 이어 준다
          if (now - x.end > 15000) { // 한참 지난 기록: 지금의 처리량 · 알림에 섞지 않고 원래 시각의 통계로 남긴다
            const sec = Math.floor(x.end / 1000);
            const b = lateStats.get(sec) || { count: 0, sum: 0, err: 0 };
            b.count++; b.sum += x.elapsed; if (x.error) b.err++;
            lateStats.set(sec, b);
          } else addToBucket(app, x);
          points.push(txPoint(x));
        }
        if (lateStats.size) {
          app.tx.sort((a, b) => a.end - b.end);
          for (const [sec, b] of lateStats) {
            const stat = { t: sec * 1000 + 500, tps: b.count, avg: b.sum / b.count, err: b.err, active: 0, late: true };
            storage.stat(name, stat);
            if (now - stat.t < S.RETENTION_MS) app.stats.push(stat);
          }
          app.stats.sort((a, b) => a.t - b.t);
        }
        if (points.length) broadcast('tx', { agent: name, points });
        // 처리 중인 요청: 같은 이름으로 여러 대(여러 프로세스)가 돌면 각자의 목록을 따로 기억했다가 합친다. 합치지 않으면 마지막에 보낸 쪽 것만 남아 숫자가 오락가락한다.
        if (Array.isArray(msg.active)) { // 밀린 기록만 보내는 전송에는 이 목록이 없다
          const inst = instOf(msg);
          const list = msg.active.filter((a) => a && typeof a === 'object' && !Array.isArray(a)).slice(0, 500).map((a) => { const o = cleanActive(a); if (o.start && skew) o.start += skew; stats.showIp(o); return o; });
          const insts = app.insts || (app.insts = new Map());
          insts.set(inst, { t: now, list });
          for (const [k, v] of insts) if (now - v.t > 5000) insts.delete(k);
          app.active = { t: now, insts: insts.size, list: insts.size > 1 ? [...insts].flatMap(([k, v]) => v.list.map((a) => ({ ...a, inst: k }))).slice(0, 1000) : list };
          broadcast('active', { agent: name, ...app.active });
        }
        break;
      }
      case 'db':
        dbmon.ingest(name, hideDeep(msg));
        break;
      case 'snmp':
        netmon.ingest(name, msg);
        break;
      case 'db-result':
        dbmon.result(name, hideDeep(msg));
        break;
      case 'log': {
        // 서버 에이전트가 읽어 보낸 로그 파일의 새 줄
        touch('server', name, {});
        logs.ingest('server', name, msg.lines);
        break;
      }
      case 'profile':
        // 상시 프로파일링: 에이전트가 주기적으로 떠서 보낸 호출 경로별 CPU 시간
        if (S.profiles.ingest(name, msg)) touch('app', name, {});
        break;
      case 'diag': {
        // 에이전트가 돌려준 진단 결과
        // 느린 요청이 몰려 에이전트가 스스로 뜬 CPU 프로파일 (대상마다 5분에 한 번만 받는다)
        if (msg.auto) {
          const r = msg.result;
          if (msg.kind !== 'cpu' || !msg.ok || !apps.has(name) || !r || !Array.isArray(r.top) || Date.now() - (autoDiagAt.get(name) || 0) < 300000) break;
          autoDiagAt.set(name, Date.now());
          const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
          storage.diagPut({ id: crypto.randomBytes(6).toString('hex'), app: name, t: Date.now(), kind: 'cpu', status: 'done', by: '자동 · ' + String(msg.why || '느린 요청이 몰림').replace(/[\u0000-\u001f<>]/g, '').slice(0, 80),
            data: { sec: num(r.sec), totalMs: num(r.totalMs), top: r.top.slice(0, 40).map((x) => ({ fn: String((x && x.fn) || '').slice(0, 120), file: String((x && x.file) || '').slice(0, 300), line: num(x && x.line), ms: num(x && x.ms), pct: num(x && x.pct) })) } });
          break;
        }
        const d = storage.diagOne(String(msg.id || ''));
        if (d && d.app === name && d.status === 'wait') storage.diagPut({ ...d, status: msg.ok ? 'done' : 'fail', data: msg.ok ? hideDeep(hideEnv(d.kind, msg.result), false) : { error: hide(String(msg.error || '실패').slice(0, 500)) } });
        break;
      }
      case 'game':
        touch('game', name);
        ingestGame(name, msg, now);
        break;
    }
  }

  Object.assign(S, { USAGE_KIND, autoDiagAt, checkServer, checkApp, addToBucket, topology, homeOf, ingestGame, statTick, rtInfo, rtInsts, diagQueue, takeDiag, ingest });
};
