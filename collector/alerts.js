// 알림: 기준(설정) · 상태가 바뀔 때만 남기는 이벤트 · 웹훅과 메일 전송 · 프로세스/포트 감시 · 직접 만든 조건.
const crypto = require('node:crypto');
const { mergeRules } = require('./rules');
const { sendWebhook, sendMail } = require('./mailer');
const { mailAddrs } = require('./clean');
const { buildMail } = require('./mail-template');

module.exports = function createAlerts(S) {
  const { storage, targets, servers, events, broadcast, DASH_URL, RETRY_MS } = S;

  // 화면으로 내보낼 때는 비밀번호를 빼고, 저장돼 있는지만 알려 준다
  const publicRules = () => ({ ...S.rules, mail: { ...S.rules.mail, pass: '', hasPass: !!S.rules.mail.pass } });
  // 대상에 따로 정한 기준이 있으면 그것을, 없으면 전체 기준을 쓴다
  const ruleOf = (kind, name, k) => (S.rules.overrides[`${kind}:${name}`] || {})[k] || S.rules[kind][k];
  // 조건이 지속 시간만큼 이어졌는지 (끊기면 처음부터 다시 센다)
  const heldSince = new Map();
  function held(key, on, forSec) {
    if (!on) { heldSince.delete(key); return false; }
    if (alertState.get(key)) return true; // 이미 알린 문제는 잠깐 내려갔다 다시 넘어도 이어지는 것으로 본다
    if (!heldSince.has(key)) heldSince.set(key, unchecked.has(key) ? 0 : Date.now()); // 다시 켜기 전부터 이어지던 문제는 처음부터 세지 않는다 ("해소"와 같은 알림이 잇달아 가지 않게)
    return Date.now() - heldSince.get(key) >= (forSec || 0) * 1000 - 500;
  }
  S.rules = mergeRules(storage.getSetting('rules'));

  // ---------- 프로세스 · 포트 감시 ----------
  // 에이전트가 10초마다 보내는 "실행 중인 프로그램 이름"과 "열려 있는 포트"에 감시 대상이 있는지 본다 (에이전트 쪽 설정 불필요)
  S.watches = storage.getSetting('watches') || []; // [{id, server, kind: 'proc'|'port', value}]
  const procKey = (s) => String(s).toLowerCase().replace(/\.exe$/, '');
  function watchHit(w, p) {
    if (w.kind === 'port') return Array.isArray(p.ports) ? p.ports.includes(Number(w.value)) : null;
    if (!p.names) return null; // 판단할 정보가 없음 (오래된 에이전트)
    const key = procKey(w.value);
    if (Object.keys(p.names).some((n) => procKey(n) === key)) return true;
    return (p.cmds || []).some((c) => c.toLowerCase().includes(String(w.value).toLowerCase()));
  }
  function checkWatches(server) {
    const sv = servers.get(server);
    if (!sv) return;
    for (const w of S.watches) {
      if (w.server !== server) continue;
      const hit = watchHit(w, sv.procs);
      if (hit === null) continue;
      setAlert(`watch:${w.id}`, !hit, 'critical', w.kind === 'proc' ? `프로세스 중지됨 (${w.value})` : `포트 닫힘 (${w.value})`, w.kind === 'proc' ? '이 이름으로 실행 중인 프로그램이 없습니다' : '이 포트로 접속을 받는 프로그램이 없습니다', { kind: 'server', name: server });
    }
  }

  const LEVEL_LABEL = { ok: '해소', warning: '주의', serious: '경고', critical: '심각' };
  S.webhookLast = null; // 마지막 전송 결과

  S.mailLast = null;

  // 알림이 몰릴 때 메일이 쏟아지지 않게, 5초 동안 모아서 한 통으로 보낸다
  let mailQueue = [];
  let mailTimer = null;
  // 이 알림을 받을 사람: 기본 받는 주소 + 그 대상에 따로 정한 사람 (only 면 그 사람에게만)
  function mailTo(ev) {
    const key = ev.target ? `${ev.target.kind}:${ev.target.name}` : '';
    const hit = (S.rules.notify.routes || []).filter((r) => key && (r.target === key || r.target === `${ev.target.kind}:*`));
    const base = hit.some((r) => r.only) ? [] : mailAddrs(S.rules.mail.to);
    return [...new Set([...base, ...hit.flatMap((r) => mailAddrs(r.to))])].sort();
  }
  function queueMail(ev) {
    const to = mailTo(ev);
    if (!to.length) return;
    mailQueue.push({ ev, to: to.join(', ') });
    if (mailTimer) return;
    mailTimer = setTimeout(() => {
      const all = mailQueue;
      mailQueue = [];
      mailTimer = null;
      // 받는 사람이 같은 알림끼리 한 통으로 묶는다
      const groups = new Map();
      for (const q of all) groups.set(q.to, [...(groups.get(q.to) || []), q.ev]);
      for (const [to, list] of groups) {
        const mail = buildMail(list.slice(0, 30), { dashUrl: DASH_URL });
        const cfg = { ...S.rules.mail, to };
        deliver(() => sendMail(cfg, mail.subject, mail.text, mail.html), (r) => {
          if (!r.ok && (!S.mailLast || S.mailLast.ok)) console.error(`메일 전송 실패: ${r.error}${r.retrying ? ' (다시 보냅니다)' : ''}`);
          S.mailLast = r;
        });
      }
    }, 5000);
  }
  // 전송이 실패하면 간격을 두고 다시 보낸다 (받는 쪽이 잠깐 죽어 있어도 알림을 잃지 않게). 주소 · 형식이 틀린 경우(4xx)는 다시 보내도 같으므로 그만둔다.
  function deliver(send, done, n = 0) {
    send().then((r) => {
      r.tries = n + 1;
      r.retrying = !r.ok && n < RETRY_MS.length && !(r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429);
      done(r);
      if (r.retrying) setTimeout(() => deliver(send, done, n + 1), RETRY_MS[n]).unref();
    });
  }

  // ---------- 점검 중 알림 끄기 ----------
  // 배포 · 점검 동안 알림을 보내지 않는다. 알림 기록에는 그대로 남고, 끝났을 때도 풀리지 않은 문제는 그때 한 번 보낸다.
  S.mute = storage.getSetting('mute') || null; // { until, targets: ['server:이름'] (비면 전체), note, by, since }
  const muteOn = () => !!S.mute && S.mute.until > Date.now();
  const muted = (target) => muteOn() && (!S.mute.targets.length || (!!target && S.mute.targets.includes(`${target.kind}:${target.name}`)));
  const muteState = () => (muteOn() ? S.mute : null);
  function setMute(minutes, list, note, by) {
    const min = Math.min(7 * 24 * 60, Math.max(1, Math.round(Number(minutes)) || 0));
    S.mute = { since: Date.now(), until: Date.now() + min * 60000, targets: [...new Set((Array.isArray(list) ? list : []).map(String).filter((x) => /^[a-z]+:.{1,120}$/.test(x)))].slice(0, 200), note: String(note || '').replace(/[\r\n]/g, ' ').trim().slice(0, 100), by: String(by || '').slice(0, 80) };
    storage.setSetting('mute', S.mute);
    broadcast('mute', S.mute);
    return S.mute;
  }
  function endMute() {
    if (!S.mute) return;
    S.mute = null;
    storage.setSetting('mute', null);
    broadcast('mute', null);
    // 점검하는 동안 생겨서 아직 풀리지 않은 문제는 지금 알린다
    for (const f of firing.values()) if (f.heldBack) { delete f.heldBack; f.last = Date.now(); notify({ t: Date.now(), level: f.level, title: `${f.title} (점검이 끝난 뒤에도 계속)`, detail: f.detail, target: f.target, repeat: true }); }
  }
  setInterval(() => { if (S.mute && S.mute.until <= Date.now()) endMute(); }, 5000).unref();

  function notify(ev) {
    const w = S.rules.webhook;
    if (!w.levels.includes(ev.level)) return;
    const text = `[Watching · ${LEVEL_LABEL[ev.level] || ev.level}] ${ev.target ? ev.target.name + ' · ' : ''}${ev.title}${ev.detail ? ' — ' + ev.detail : ''}`;
    if (S.rules.mail.host) queueMail(ev);
    if (!w.url) return;
    const to = w.url;
    deliver(() => sendWebhook(to, text), (r) => {
      if (!r.ok && (!S.webhookLast || S.webhookLast.ok)) console.error(`알림 전송 실패: ${r.error || 'HTTP ' + r.status}${r.retrying ? ' (다시 보냅니다)' : ''}`);
      S.webhookLast = r;
    });
  }

  // ---------- 이벤트(알림) ----------
  let eventSeq = storage.maxEventId();
  function pushEvent(level, title, detail, target) {
    const ev = { id: ++eventSeq, t: Date.now(), level, title, detail, target };
    if (muted(target)) { ev.muted = true; ev.detail = `${detail || ''}${detail ? ' · ' : ''}점검 중이라 보내지 않음`; } // 점검 중: 기록만 하고 보내지 않는다
    events.push(ev);
    storage.event(ev);
    if (!ev.muted) notify(ev);
    if (events.length > 300) events.shift();
    broadcast('event', ev);
  }
  // 상태가 바뀔 때만(발생 ↔ 해소) 이벤트를 남긴다.
  const alertState = new Map();
  // 기준값 근처에서 오르내리는 수치는 "발생 ↔ 해소"가 몇 초마다 되풀이된다. 그래서 수치로 판단하는 알림은 이 시간 동안 계속 정상일 때만 해소로 본다 (알리는 것은 늦추지 않는다)
  const CALM_MS = process.env.WATCHING_CALM_MS ? Number(process.env.WATCHING_CALM_MS) || 0 : 30000;
  const calmSince = new Map(); // key → 기준 아래로 내려온 때
  // 수집 서버가 꺼져 있던 동안의 판단:
  //  · 수집 서버가 꺼지기 전에 이미 끊겨 있던 대상 → "이미 알린 것"으로 둔다 (켤 때마다 같은 알림이 다시 쏟아지지 않게). 데이터가 다시 오면 해소로 기록된다.
  //  · 수집 서버가 꺼질 때까지 살아 있던 대상 → 켠 뒤 정해 둔 시간 안에 돌아오지 않으면 "응답 없음"으로 알린다 (꺼져 있는 사이에 죽은 서버를 놓치지 않게).
  const START_AT = Date.now();
  const aliveUntil = Math.max(Number(storage.getSetting('aliveAt')) || 0, ...[...targets.values()].map((t) => t.last || 0)); // 수집 서버가 마지막으로 살아 있던 때
  for (const t of targets.values()) if (t.kind !== 'url' && t.kind !== 'web' && t.kind !== 'mw' && t.last && aliveUntil - t.last > 60000) alertState.set(`alive:${t.kind}:${t.name}`, true);
  setInterval(() => storage.setSetting('aliveAt', Date.now()), 20000).unref();
  const firing = new Map(); // 지금 이어지고 있는 알림: key → { level, title, detail, target, since, last }
  // 켜져 있던 알림은 저장해 두었다가 다시 켤 때 되살린다. 그래야 꺼져 있는 사이에 풀린 문제가 "해소"로 기록된다 (되살리지 않으면 "심각"만 남는다).
  const unchecked = new Set(); // 되살린 뒤 아직 한 번도 다시 확인하지 못한 알림
  for (const [k, f] of storage.getSetting('firing') || []) {
    if (!f || typeof f !== 'object' || (f.target && !targets.has(`${f.target.kind}:${f.target.name}`))) continue;
    firing.set(k, f);
    alertState.set(k, true);
    unchecked.add(k);
  }
  let firingSaved = JSON.stringify([...firing]);
  setInterval(() => { const now = JSON.stringify([...firing]); if (now !== firingSaved) { firingSaved = now; storage.setSetting('firing', [...firing]); } }, 3000).unref();
  // 다시 켠 지 10분이 지나도록 확인할 길이 없는 알림(기준이 꺼졌거나 감시를 지운 경우)은 닫는다. 대상이 응답하지 않아 확인하지 못하는 것은 그대로 둔다.
  setTimeout(() => {
    for (const k of unchecked) {
      const f = firing.get(k);
      if (!f || (f.target && alertState.get(`alive:${f.target.kind}:${f.target.name}`))) continue;
      firing.delete(k);
      alertState.delete(k);
      pushEvent('ok', `${f.title} 해소`, '수집 서버를 다시 켠 뒤로는 이 문제가 확인되지 않습니다', f.target);
    }
    unchecked.clear();
  }, 600000).unref();
  // calm: 수치로 판단하는 알림. 정상으로 돌아온 것이 이어질 때만 해소한다
  function setAlert(key, on, level, title, detail, target, calm) {
    // 앱과 웹사이트는 최근 1분을 모아 판단하므로, 켠 직후의 빈 1분을 보고 "해소"라고 하지 않는다
    if (!on && unchecked.has(key) && target && (target.kind === 'app' || target.kind === 'web') && Date.now() - START_AT < 65000) return;
    if (unchecked.size) unchecked.delete(key);
    if (on || !calm || !alertState.get(key)) calmSince.delete(key);
    else {
      if (!calmSince.has(key)) calmSince.set(key, Date.now());
      if (Date.now() - calmSince.get(key) < CALM_MS) return;
      calmSince.delete(key);
    }
    if (on && firing.has(key)) { const f = firing.get(key); f.detail = detail; f.level = level; } // 다시 알릴 때 최신 수치를 쓴다
    if (on === (alertState.get(key) || false)) return;
    alertState.set(key, on);
    const was = on ? null : firing.get(key);
    if (on) firing.set(key, { level, title, detail, target, since: Date.now(), last: Date.now(), ...(muted(target) ? { heldBack: true } : {}) }); else firing.delete(key);
    // 누가 맡아 보던 문제였는지를 해소 기록에 남긴다
    pushEvent(on ? level : 'ok', on ? title : `${title} 해소`, was && was.ack ? `${detail} · 확인: ${was.ack.owner || was.ack.by}` : detail, target);
  }

  // 조건이나 감시를 지우면 그것으로 울리던 알림은 기록 없이 내린다 (남겨 두면 "켜져 있는 문제"에 계속 보이고 다시 알리기도 이어진다)
  function hushAlert(key) { for (const m of [alertState, firing, heldSince, calmSince, unchecked]) m.delete(key); }

  // ---------- 알림 확인 · 담당자 ----------
  // "내가 보고 있다"는 표시. 확인한 문제는 풀릴 때까지 다시 알리지 않는다 (기록과 해소 알림은 그대로).
  const text = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
  const firingList = () => [...firing].map(([key, f]) => ({ key, level: f.level, title: f.title, detail: f.detail, target: f.target, since: f.since, ack: f.ack || null })).sort((a, b) => b.since - a.since);
  function ackAlert(key, by, owner, note) {
    const f = firing.get(String(key));
    if (!f) return null;
    f.ack = { by: text(by, 40), owner: text(owner, 40) || text(by, 40), note: text(note, 200), at: Date.now() };
    return f.ack;
  }
  function unackAlert(key) { const f = firing.get(String(key)); if (!f) return false; delete f.ack; f.last = Date.now(); return true; }

  // 다시 알리기: 문제가 풀리지 않은 채 정해 둔 시간이 지나면 한 번 더 보낸다 (알림 기록에는 남기지 않고 전송만)
  setInterval(() => {
    const every = (S.rules.notify.repeat || 0) * 60000;
    if (!every) return;
    const now = Date.now();
    for (const [k, f] of firing) {
      if (f.target && f.target.kind && !targets.has(`${f.target.kind}:${f.target.name}`)) { firing.delete(k); alertState.delete(k); continue; } // 지운 대상의 알림은 다시 보내지 않는다
      if (now - f.last < every || muted(f.target) || f.ack) continue; // 확인한 문제는 다시 알리지 않는다
      f.last = now;
      notify({ t: now, level: f.level, title: `${f.title} (${Math.round((now - f.since) / 60000)}분째 계속)`, detail: f.detail, target: f.target, repeat: true });
    }
  }, 20000);

  // ---------- 직접 만든 알림 조건 ----------
  // 기본 항목(위의 rules)으로 부족할 때, 지표·방향·기준값·지속 시간·등급을 골라 만든 조건
  const CUSTOM_METRICS = { server: ['cpu', 'mem', 'disk', 'rx', 'tx', 'procs', 'gpu', 'gpuTemp', 'ioUtil', 'inode'], app: ['tps', 'avg', 'errRate', 'errs', 'active', 'heapMb', 'heapPct', 'lag', 'gcMs', 'threads', 'poolUse', 'poolWait'] };
  const METRIC_LABEL = { ioUtil: '디스크가 바쁜 정도', inode: '파일 개수 한도(inode) 사용률', cpu: 'CPU 사용률', mem: '메모리 사용률', disk: '디스크 사용률', rx: '네트워크 수신', tx: '네트워크 송신', procs: '실행 중인 프로그램 수', gpu: 'GPU 사용률', gpuTemp: 'GPU 온도', tps: '초당 처리량', avg: '평균 응답시간', errRate: '에러율', errs: '실패한 요청 수', active: '처리 중인 요청', heapMb: '힙 메모리 사용량', heapPct: '힙 메모리 사용률', lag: '이벤트 루프 지연', gcMs: 'GC 에 쓴 시간', threads: '스레드 수', poolUse: 'DB 커넥션 풀 사용률', poolWait: 'DB 커넥션 대기 시간' };
  const METRIC_UNIT = { ioUtil: '%', inode: '%', cpu: '%', mem: '%', disk: '%', rx: 'KB/s', tx: 'KB/s', procs: '개', gpu: '%', gpuTemp: '℃', tps: '건/초', avg: 'ms', errRate: '%', errs: '건', active: '건', heapMb: 'MB', heapPct: '%', lag: 'ms', gcMs: 'ms/초', threads: '개', poolUse: '%', poolWait: 'ms' };
  const cleanCustom = (list) =>
    (Array.isArray(list) ? list : [])
      .filter((r) => r && CUSTOM_METRICS[r.kind] && CUSTOM_METRICS[r.kind].includes(r.metric) && isFinite(Number(r.value)))
      .slice(0, 50)
      .map((r) => ({
        id: typeof r.id === 'string' && /^[a-f0-9]{10}$/.test(r.id) ? r.id : crypto.randomBytes(5).toString('hex'),
        name: String(r.name || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60) || METRIC_LABEL[r.metric],
        kind: r.kind, target: String(r.target || '').slice(0, 100), metric: r.metric, op: r.op === '<=' ? '<=' : '>=',
        value: Number(r.value), for: Math.max(0, Math.min(3600, Math.round(Number(r.for) || 0))), level: ['warning', 'serious', 'critical'].includes(r.level) ? r.level : 'warning',
      }));
  let customRules = cleanCustom(storage.getSetting('customRules'));
  const customKey = (r, name) => `custom:${r.id}:${name}`;
  function checkCustom(kind, name, values) {
    for (const r of customRules) {
      if (r.kind !== kind || (r.target && r.target !== name) || !(r.metric in values)) continue;
      const v = values[r.metric];
      const hit = v != null && isFinite(v) && (r.op === '<=' ? v <= r.value : v >= r.value);
      const key = customKey(r, name);
      setAlert(key, held(key, hit, r.for), r.level, r.name, `${METRIC_LABEL[r.metric]} ${v == null ? '–' : Number(v.toFixed(1))}${METRIC_UNIT[r.metric]} (기준 ${r.value}${METRIC_UNIT[r.metric]} ${r.op === '<=' ? '이하' : '이상'})`, { kind, name }, true);
    }
  }
  // 조건을 지우거나 바꾸면 그 조건으로 울리던 알림은 조용히 내린다
  function setCustomRules(list) {
    const next = cleanCustom(list);
    const keep = new Set(next.map((r) => JSON.stringify(r)));
    for (const r of customRules) if (!keep.has(JSON.stringify(r))) for (const k of [...alertState.keys()]) if (k.startsWith(`custom:${r.id}:`)) hushAlert(k);
    customRules = next;
    storage.setSetting('customRules', customRules);
  }
  const customState = () => customRules.map((r) => ({ ...r, firing: [...alertState].filter(([k, on]) => on && k.startsWith(`custom:${r.id}:`)).map(([k]) => k.slice(`custom:${r.id}:`.length)) }));

  // 연결 끊김 감지 (1초마다 불린다)
  function checkAlive(now) {
    for (const t of targets.values()) {
      if (t.kind === 'url' || t.kind === 'web' || t.kind === 'mw') continue; // URL과 미들웨어는 수집 서버가 직접 확인하고, 브라우저는 방문자가 없으면 조용한 것이 정상이다
      if (t.kind === 'app' && t.os === 'otel') continue; // OpenTelemetry 앱은 요청이 있을 때만 보낸다. 조용한 것이 정상이다
      // 켜기 전부터 끊겨 있던 대상은 그대로 "끊김"으로 두고, 나머지는 켠 시각부터 센다 (켜자마자 한꺼번에 울리지 않게)
      const silent = S.rules.silent.on && now - (alertState.get(`alive:${t.kind}:${t.name}`) && t.last < START_AT ? t.last : Math.max(t.last, START_AT)) > S.rules.silent.value * 1000;
      const tg = { kind: t.kind, name: t.name };
      // 게임은 플레이를 멈추면 끊기는 것이 정상이라 낮은 등급으로 알린다
      if (t.kind === 'game') setAlert(`alive:game:${t.name}`, silent, 'warning', '게임 연결 끊김', `플레이 종료 또는 ${S.rules.silent.value}초 이상 미수신`, tg);
      else setAlert(`alive:${t.kind}:${t.name}`, silent, 'critical', '에이전트 응답 없음', `${S.rules.silent.value}초 이상 데이터 미수신`, tg);
    }
  }

  Object.assign(S, { hushAlert, firingList, ackAlert, unackAlert, deliver, muteState, setMute, endMute, publicRules, ruleOf, heldSince, held, procKey, watchHit, checkWatches, LEVEL_LABEL, mailTo, queueMail, notify, pushEvent, alertState, START_AT, aliveUntil, firing, setAlert, CUSTOM_METRICS, METRIC_LABEL, METRIC_UNIT, cleanCustom, customKey, checkCustom, setCustomRules, customState, checkAlive });
};
