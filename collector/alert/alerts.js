// 알림: 기준(설정) · 상태가 바뀔 때만 남기는 이벤트 · 웹훅과 메일 전송 · 프로세스/포트 감시 · 직접 만든 조건.
const crypto = require('node:crypto');
const { mergeRules } = require('./rules');
const { sendWebhook, sendMail } = require('./mailer');
const { mailAddrs } = require('../core/clean');
const { buildMail } = require('./mail-template');
const { hide } = require('../core/secrets');

module.exports = function createAlerts(S) {
  const INC = S.storage.incidents;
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
  // 켜짐 · 꺼짐이 바뀐 때를 남긴다
  storage.db.exec('CREATE TABLE IF NOT EXISTS watch_log (id TEXT, t REAL, hit REAL, PRIMARY KEY (id, t)) WITHOUT ROWID');
  const wLast = new Map(storage.db.prepare('SELECT id, t, hit FROM watch_log w WHERE t = (SELECT max(t) FROM watch_log x WHERE x.id = w.id)').all().map((r) => [r.id, r]));
  const wPut = storage.db.prepare('INSERT OR REPLACE INTO watch_log VALUES (?, ?, ?)');
  function turned(w, hit) {
    const l = wLast.get(w.id);
    if (l && !!l.hit === hit) return;
    const r = { id: w.id, t: Date.now(), hit: hit ? 1 : 0, first: !l };
    wLast.set(w.id, r);
    try { wPut.run(r.id, r.t, r.hit); storage.db.prepare('DELETE FROM watch_log WHERE id = ? AND t < ?').run(w.id, Date.now() - 90 * 86400000); } catch { /* 다음에 */ }
  }
  S.watchInfo = (server) => {
    const procs = ((S.procs && S.procs.live(server)) || {}).rows || [], out = {};
    for (const w of S.watches) {
      if (w.server !== server) continue;
      const log = storage.db.prepare('SELECT t, hit FROM watch_log WHERE id = ? ORDER BY t DESC LIMIT 200').all(w.id), offs = [];
      log.forEach((r, i) => { if (!r.hit) offs.push({ from: r.t, to: i ? log[i - 1].t : null }); });
      const hit = procs.filter((p) => (w.kind === 'port' ? (p.ports || []).includes(Number(w.value)) : procKey(p.name) === procKey(w.value) || String(p.cmd || '').toLowerCase().includes(String(w.value).toLowerCase())));
      out[w.id] = { since: log[0] ? log[0].t : 0, first: log.length === 1, offs: offs.slice(0, 5), offs7d: offs.filter((o) => o.from > Date.now() - 7 * 86400000).length, procs: hit.slice(0, 5).map((p) => ({ pid: p.pid, name: p.name, cmd: p.cmd, start: p.start, user: p.user })) };
    }
    return out;
  };
  function checkWatches(server) {
    const sv = servers.get(server);
    if (!sv) return;
    for (const w of S.watches) {
      if (w.server !== server) continue;
      const hit = watchHit(w, sv.procs);
      if (hit === null) continue;
      turned(w, hit);
      setAlert(`watch:${w.id}`, !hit, 'critical', w.kind === 'proc' ? `프로세스 중지됨 (${w.value})` : `포트 닫힘 (${w.value})`, w.kind === 'proc' ? '이 이름으로 실행 중인 프로그램이 없습니다' : '이 포트로 접속을 받는 프로그램이 없습니다', { kind: 'server', name: server });
    }
  }

  const LEVEL_LABEL = { ok: '해소', warning: '주의', serious: '경고', critical: '심각' };
  S.webhookLast = null; // 마지막 전송 결과

  S.mailLast = null;

  // 알림이 몰릴 때 메일이 쏟아지지 않게, 5초 동안 모아서 한 통으로 보낸다
  let mailQueue = [];
  let mailTimer = null;
  // 받을 곳에 정해 둔 대상(server:이름 · server:* · group:묶음, 비면 모두)에 드는 알림인가
  function forTarget(want, target) {
    if (!want) return true;
    if (!target) return false;
    if (want === `${target.kind}:${target.name}` || want === `${target.kind}:*`) return true;
    const m = want.startsWith('group:') ? S.meta.of(target.kind, target.name) : null;
    return !!(m && m.group === want.slice(6));
  }
  // 이 알림을 받을 사람: 기본 받는 주소 + 그 대상에 따로 정한 사람 (only 면 그 사람에게만)
  function mailTo(ev) {
    const key = ev.target ? `${ev.target.kind}:${ev.target.name}` : '';
    const hit = (S.rules.notify.routes || []).filter((r) => key && forTarget(r.target, ev.target));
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
        const log = INC.sent('mail', to, list.map((e) => `${e.target ? (e.target.label || e.target.name) + ' · ' : ''}${e.title}`).join(' / '), list[0].level);
        deliver(() => sendMail(cfg, mail.subject, mail.text, mail.html), (r) => {
          log(r);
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
  const goodTargets = (list) => [...new Set((Array.isArray(list) ? list : []).map(String).filter((x) => /^[a-z]+:.{1,120}$/.test(x)))].slice(0, 200);
  // 대상 목록에 드는가. "group:묶음이름" 이면 그 묶음의 대상 모두
  const covers = (list, target) => { if (!list.length) return true; if (!target) return false; const m = S.meta.of(target.kind, target.name); return list.includes(`${target.kind}:${target.name}`) || !!(m && m.group && list.includes('group:' + m.group)); };
  // 점검 예약: 매주 되풀이되는 시간에는 저절로 끈다 [{ id, on, note, days: [0~6] (비면 매일), at: '02:00', minutes, targets }]
  const cleanSched = (list) => (Array.isArray(list) ? list : []).filter((r) => r && /^([01]\d|2[0-3]):[0-5]\d$/.test(String(r.at))).slice(0, 50).map((r) => {
    const days = [...new Set((Array.isArray(r.days) ? r.days : []).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
    return { id: typeof r.id === 'string' && /^[a-f0-9]{10}$/.test(r.id) ? r.id : crypto.randomBytes(5).toString('hex'), on: r.on !== false, note: String(r.note || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 100), days: days.length === 7 ? [] : days, at: r.at, minutes: Math.min(1440, Math.max(5, Math.round(Number(r.minutes)) || 60)), targets: goodTargets(r.targets), by: String(r.by || '').slice(0, 80) };
  });
  S.muteSched = cleanSched(storage.getSetting('muteSched'));
  const schedSkip = new Map(); // "지금 다시 켜기"를 누른 예약: id → 건너뛴 회차의 시작 시각
  function schedNow(now = Date.now()) {
    const out = [];
    for (const r of S.muteSched) {
      if (!r.on) continue;
      for (const back of [0, 1]) { // 자정을 넘기는 점검은 어제 시작한 것일 수 있다
        const d = new Date(now); d.setDate(d.getDate() - back); d.setHours(Number(r.at.slice(0, 2)), Number(r.at.slice(3)), 0, 0);
        const since = d.getTime(), until = since + r.minutes * 60000;
        if ((!r.days.length || r.days.includes(d.getDay())) && now >= since && now < until && schedSkip.get(r.id) !== since) { out.push({ id: r.id, since, until, targets: r.targets, note: r.note, by: r.by }); break; }
      }
    }
    return out;
  }
  const muted = (target) => (muteOn() && covers(S.mute.targets, target)) || schedNow().some((x) => covers(x.targets, target));
  const muteState = () => {
    if (muteOn()) return S.mute;
    const on = schedNow();
    return on.length ? { since: Math.min(...on.map((x) => x.since)), until: Math.max(...on.map((x) => x.until)), targets: on.some((x) => !x.targets.length) ? [] : [...new Set(on.flatMap((x) => x.targets))], note: on.map((x) => x.note).filter(Boolean).join(' · '), by: on[0].by, sched: true } : null;
  };
  function setMuteSched(list, by) {
    if (!Array.isArray(list)) return { error: '형식이 잘못되었습니다' };
    if (list.some((r) => !r || !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(r.at)))) return { error: '시작 시각을 정해 주세요 (예: 02:00)' };
    const had = new Set(S.muteSched.map((r) => r.id));
    S.muteSched = cleanSched(list.map((r) => (had.has(r.id) ? r : { ...r, by })));
    storage.setSetting('muteSched', S.muteSched);
    muteTick();
    return { list: S.muteSched, now: schedNow() };
  }
  function setMute(minutes, list, note, by) {
    const min = Math.min(7 * 24 * 60, Math.max(1, Math.round(Number(minutes)) || 0));
    S.mute = { since: Date.now(), until: Date.now() + min * 60000, targets: goodTargets(list), note: String(note || '').replace(/[\r\n]/g, ' ').trim().slice(0, 100), by: String(by || '').slice(0, 80) };
    storage.setSetting('mute', S.mute);
    muteTick();
    return S.mute;
  }
  // "지금 다시 켜기": 손으로 끈 것이 있으면 그것을, 없으면 지금 걸린 예약의 이번 회차를 끝낸다 (다음 회차에는 다시 꺼진다)
  function endMute() {
    if (S.mute) { S.mute = null; storage.setSetting('mute', null); } else for (const x of schedNow()) schedSkip.set(x.id, x.since);
    muteTick();
  }
  let muteSeen = 'null';
  function muteTick() {
    if (S.mute && S.mute.until <= Date.now()) { S.mute = null; storage.setSetting('mute', null); }
    const now = JSON.stringify(muteState());
    if (now === muteSeen) return;
    muteSeen = now;
    broadcast('mute', muteState());
    // 점검하는 동안 생겨서 아직 풀리지 않은 문제는 지금 알린다
    for (const f of firing.values()) if (f.heldBack && !muted(f.target)) { delete f.heldBack; f.last = Date.now(); notify({ t: Date.now(), level: f.level, title: `${f.title} (점검이 끝난 뒤에도 계속)`, detail: f.detail, target: f.target, repeat: true }); }
  }
  setInterval(muteTick, 5000).unref();

  function notify(ev) {
    const w = S.rules.webhook;
    const owner = S.ownerOf(ev.target), main = w.levels.includes(ev.level);
    const hooks = [...(w.url && main ? [{ name: '', url: w.url }] : []), ...(w.more || []).filter((h) => h.levels.includes(ev.level) && forTarget(h.target, ev.target))];
    if (!hooks.length && !(main && S.rules.mail.host)) return;
    const text = `[Watching · ${LEVEL_LABEL[ev.level] || ev.level}] ${ev.target ? S.labelOf(ev.target) + ' · ' : ''}${ev.title}${ev.detail ? ' — ' + ev.detail : ''}${owner ? ` · 담당 ${owner}` : ''}\n${new Date(ev.t).toLocaleString('ko-KR')} · ${ev.target ? `${DASH_URL}/#/${ev.target.kind}/${encodeURIComponent(ev.target.name)}` : DASH_URL + '/#/events'}`;
    const msg = { ...ev, label: ev.target ? S.labelOf(ev.target) : '', owner, link: ev.target ? `${DASH_URL}/#/${ev.target.kind}/${encodeURIComponent(ev.target.name)}` : DASH_URL + '/#/events' };
    if (main && S.rules.mail.host) queueMail(ev.target ? { ...ev, target: { ...ev.target, label: S.labelOf(ev.target), owner } } : ev);
    for (const h of hooks) {
      let host = h.url; try { host = new URL(h.url).host; } catch { /* 주소 그대로 */ }
      const log = INC.sent('webhook', h.name ? `${h.name} (${host})` : host, `${ev.target ? S.labelOf(ev.target) + ' · ' : ''}${ev.title}`, ev.level); // 웹훅 주소에는 비밀 값이 들어 있어 서버 이름만 남긴다
      deliver(() => sendWebhook(h.url, text, msg), (r) => {
      log(r);
      if (!r.ok && (!S.webhookLast || S.webhookLast.ok)) console.error(`알림 전송 실패: ${r.error || 'HTTP ' + r.status}${r.retrying ? ' (다시 보냅니다)' : ''}`);
      S.webhookLast = r;
      });
    }
  }

  // ---------- 이벤트(알림) ----------
  let eventSeq = Math.max(storage.maxEventId(), INC.maxId());
  // key: 이어지는 문제(setAlert)의 이름표. 없으면 한 번뿐인 일(설정이 바뀜 · 교착 상태 등)로 남긴다
  function pushEvent(level, title, detail, target, key) {
    title = hide(title); if (detail) detail = hide(detail); // 에러 문구나 로그의 줄이 들어온다
    const ev = { id: ++eventSeq, t: Date.now(), level, title, detail, target };
    if (muted(target)) { ev.muted = true; ev.detail = `${detail || ''}${detail ? ' · ' : ''}점검 중이라 보내지 않음`; } // 점검 중: 기록만 하고 보내지 않는다
    events.push(ev);
    storage.event(ev);
    if (level !== 'ok') INC.add(key || 'once:' + ev.id, ev, !key);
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
  for (const t of targets.values()) if (!['url', 'web', 'mw', 'job'].includes(t.kind) && t.last && aliveUntil - t.last > 60000) alertState.set(`alive:${t.kind}:${t.name}`, true);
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
  INC.settle(firing, aliveUntil || START_AT, () => ++eventSeq);
  let firingSaved = JSON.stringify([...firing]);
  setInterval(() => { const now = JSON.stringify([...firing]); if (now !== firingSaved) { firingSaved = now; storage.setSetting('firing', [...firing]); } }, 3000).unref();
  // 다시 켠 지 10분이 지나도록 확인할 길이 없는 알림(기준이 꺼졌거나 감시를 지운 경우)은 닫는다. 대상이 응답하지 않아 확인하지 못하는 것은 그대로 둔다.
  setTimeout(() => {
    for (const k of unchecked) {
      const f = firing.get(k);
      if (!f || (f.target && alertState.get(`alive:${f.target.kind}:${f.target.name}`))) continue;
      firing.delete(k);
      alertState.delete(k);
      INC.end(k, Date.now(), '수집 서버를 다시 켠 뒤로는 확인되지 않음', null, f.ack);
      pushEvent('ok', `${f.title} 해소`, '수집 서버를 다시 켠 뒤로는 이 문제가 확인되지 않습니다', f.target);
    }
    unchecked.clear();
  }, 600000).unref();
  // calm: 수치로 판단하는 알림. 정상으로 돌아온 것이 이어질 때만 해소한다
  function setAlert(key, on, level, title, detail, target, calm) {
    if (detail && (on || alertState.get(key))) detail = hide(detail);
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
    if (!on) INC.end(key, Date.now(), detail, was && was.level, was && was.ack);
    if (on) firing.set(key, { level, title, detail, target, since: Date.now(), last: Date.now(), ...(muted(target) ? { heldBack: true } : {}) }); else firing.delete(key);
    // 누가 맡아 보던 문제였는지를 해소 기록에 남긴다
    pushEvent(on ? level : 'ok', on ? title : `${title} 해소`, was && was.ack ? `${detail} · 확인: ${was.ack.owner || was.ack.by}` : detail, target, on ? key : undefined);
  }

  // 조건이나 감시를 지우면 그것으로 울리던 알림은 기록 없이 내린다 (남겨 두면 "켜져 있는 문제"에 계속 보이고 다시 알리기도 이어진다)
  function hushAlert(key) { INC.end(key, Date.now(), '조건을 지우거나 바꿔서 닫힘'); for (const m of [alertState, firing, heldSince, calmSince, unchecked]) m.delete(key); }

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
      if (f.target && f.target.kind && !targets.has(`${f.target.kind}:${f.target.name}`)) { hushAlert(k); continue; } // 지운 대상의 알림은 다시 보내지 않는다
      if (now - f.last < every || muted(f.target) || f.ack) continue; // 확인한 문제는 다시 알리지 않는다
      f.last = now;
      notify({ t: now, level: f.level, title: `${f.title} (${Math.round((now - f.since) / 60000)}분째 계속)`, detail: f.detail, target: f.target, repeat: true });
    }
  }, 20000);

  // ---------- 직접 만든 알림 조건 ----------
  // 기본 항목(위의 rules)으로 부족할 때, 지표·방향·기준값·지속 시간·등급을 골라 만든 조건
  const CUSTOM = require('./custom-metrics');
  const metricOf = (kind, id) => (Object.hasOwn(CUSTOM, kind) ? CUSTOM[kind].find((m) => m[0] === id) : null);
  const SVC_M = ['tps', 'avg', 'errRate', 'errs']; // 기능 하나만 볼 때 쓸 수 있는 지표
  const svcOk = (r) => !r.svc || (r.kind === 'app' && r.target && !String(r.target).startsWith('group:') && [r, ...(Array.isArray(r.and) ? r.and : [])].every((x) => x && SVC_M.includes(x.metric)));
  const cleanCustom = (list) =>
    (Array.isArray(list) ? list : [])
      .filter((r) => r && metricOf(r.kind, r.metric) && r.value !== '' && r.value != null && isFinite(Number(r.value)) && svcOk(r))
      .slice(0, 50)
      .map((r) => ({
        // on: 잠시 꺼 두기, and: 함께 보는 조건(모두 · 하나라도), times · within: 몇 분 동안 몇 번 넘으면
        ...(r.on === false ? { on: false } : {}),
        ...(r.svc ? { svc: String(r.svc).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200) } : {}),
        ...(() => { const more = (Array.isArray(r.and) ? r.and : []).filter((x) => x && metricOf(r.kind, x.metric) && x.value !== '' && x.value != null && isFinite(Number(x.value))).slice(0, 4).map((x) => ({ metric: x.metric, op: x.op === '<=' ? '<=' : '>=', value: Number(x.value) })); return more.length ? { and: more, join: r.join === 'or' ? 'or' : 'and' } : {}; })(),
        ...(Math.round(Number(r.times)) > 1 ? { times: Math.min(100, Math.round(Number(r.times))), within: Math.max(1, Math.min(1440, Math.round(Number(r.within) || 10))) } : {}),
        id: typeof r.id === 'string' && /^[a-f0-9]{10}$/.test(r.id) ? r.id : crypto.randomBytes(5).toString('hex'),
        name: String(r.name || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60) || metricOf(r.kind, r.metric)[1],
        kind: r.kind, target: String(r.target || '').slice(0, 100), metric: r.metric, op: r.op === '<=' ? '<=' : '>=',
        value: Number(r.value), for: Math.max(0, Math.min(3600, Math.round(Number(r.for) || 0))), level: ['warning', 'serious', 'critical'].includes(r.level) ? r.level : 'warning',
      }));
  let customRules = cleanCustom(storage.getSetting('customRules'));
  const counts = new Map(); // "몇 번" 조건: 알림 이름표 → { 지금 넘어 있나, 넘은 때들 }
  const inRule = (want, kind, name) => { if (!want || want === name) return true; if (!want.startsWith('group:')) return false; const m = S.meta.of(kind, name); return !!m && m.group === want.slice(6); };
  // 대상 하나에 걸리는 조건 ("설정" 탭). 다른 대상이 울리는지는 넣지 않는다
  S.customRulesOf = (kind, name) => customRules.filter((r) => r.kind === kind && inRule(r.target, kind, name)).map(({ id, target, ...r }) => ({ ...r, own: target === name }));
  // 대상 하나에 지금 쓰이는 기본 알림 기준: [항목, 기준, 이 대상에만 따로 정한 것인가]
  S.baseRulesOf = (kind, name) => {
    const own = S.rules.overrides[`${kind}:${name}`] || {}, t = targets.get(`${kind}:${name}`);
    const out = Object.keys(S.rules[kind] || {}).map((k) => ({ k, ...ruleOf(kind, name, k), own: !!own[k] }));
    // OpenTelemetry 앱은 조용한 것이 정상이라 끊김을 알리지 않고, 처리 중인 요청 수도 보내지 않는다
    if (kind === 'app' && t && t.os === 'otel') return out.filter((r) => r.k !== 'active');
    return [...out, { k: 'silent', ...S.rules.silent, own: false }];
  };
  const customKey = (r, name) => `custom:${r.id}:${name}`;
  S.svcRules = (name) => [...new Set(customRules.filter((r) => r.svc && r.on !== false && r.kind === 'app' && r.target === name).map((r) => r.svc))];
  function checkCustom(kind, name, values, svc = '') {
    for (const r of customRules) {
      if (r.on === false || (r.svc || '') !== svc || r.kind !== kind || !inRule(r.target, kind, name)) continue;
      const all = [r, ...(r.and || [])], has = all.filter((x) => x.metric in values);
      if (!has.length || (has.length < all.length && r.join !== 'or')) continue; // 이번에 오지 않은 값이 있으면 앞의 판정을 그대로 둔다
      const hits = has.map((x) => { const v = values[x.metric]; return v != null && isFinite(v) && (x.op === '<=' ? v <= x.value : v >= x.value); });
      const hit = r.join === 'or' ? hits.some(Boolean) : hits.every(Boolean);
      const key = customKey(r, name);
      let on = held(key, hit, r.for);
      const text = has.map((x) => { const v = values[x.metric], m = metricOf(kind, x.metric); return `${m[1]} ${v == null ? '–' : Number(v.toFixed(1))}${m[2]} (기준 ${x.value}${m[2]} ${x.op === '<=' ? '이하' : '이상'})`; }).join(r.join === 'or' ? ' 또는 ' : ' · ');
      let extra = r.for && on ? ` · ${r.for}초 넘게 이어짐` : '';
      if (r.times) { // 몇 분 동안 몇 번: 조건에 "새로 들어간" 때만 한 번으로 센다
        const now = Date.now(), c = counts.get(key) || counts.set(key, { was: false, at: [] }).get(key);
        const real = hit && (!r.for || (heldSince.has(key) && now - heldSince.get(key) >= r.for * 1000 - 500) || alertState.get(key));
        if (real && !c.was) c.at.push(now);
        c.was = real;
        c.at = c.at.filter((t) => now - t < r.within * 60000).slice(-200);
        on = c.at.length >= r.times;
        extra = ` · 최근 ${r.within}분 동안 ${c.at.length}번`;
      }
      setAlert(key, on, r.level, r.name, (svc ? `${svc} (최근 1분) · ` : '') + text + extra, { kind, name }, true);
    }
  }
  // 조건을 지우거나 바꾸면 그 조건으로 울리던 알림은 조용히 내린다
  function setCustomRules(list) {
    const next = cleanCustom(list);
    const keep = new Set(next.map((r) => JSON.stringify(r)));
    for (const r of customRules) if (!keep.has(JSON.stringify(r))) for (const k of [...alertState.keys()]) if (k.startsWith(`custom:${r.id}:`)) { hushAlert(k); counts.delete(k); }
    customRules = next;
    storage.setSetting('customRules', customRules);
  }
  // 하나씩 더하고 지운다: 화면이 가진 목록이 낡았거나 비어 있어도 다른 조건을 건드리지 않는다
  function addCustomRule(r) {
    const [one] = cleanCustom([{ ...(r && typeof r === 'object' ? r : {}), id: undefined }]);
    if (!one) return { error: r && r.svc ? '기능 하나만 볼 때는 애플리케이션을 하나 고르고, 초당 처리량 · 평균 응답시간 · 에러율 · 실패한 요청 수 중에서 고르세요' : '대상 종류 · 지표 · 기준값(숫자)을 확인해 주세요' };
    if (customRules.length >= 50) return { error: '조건은 50개까지 만들 수 있습니다. 쓰지 않는 것을 지워 주세요' };
    setCustomRules([...customRules, one]);
    return { rule: one };
  }
  function editCustomRule(r) {
    const old = customRules.find((x) => x.id === (r && r.id));
    if (!old) return { error: '이미 지워진 조건입니다' };
    const [one] = cleanCustom([{ ...old, ...r }]);
    if (!one) return { error: r.svc ? '기능 하나만 볼 때는 애플리케이션을 하나 고르고, 초당 처리량 · 평균 응답시간 · 에러율 · 실패한 요청 수 중에서 고르세요' : '지표와 기준값(숫자)을 확인해 주세요' };
    setCustomRules(customRules.map((x) => (x === old ? one : x)));
    return { rule: one };
  }
  function delCustomRule(id) {
    const old = customRules.find((r) => r.id === id);
    if (old) setCustomRules(customRules.filter((r) => r !== old));
    return old || null;
  }
  const customState = () => customRules.map((r) => ({ ...r, firing: [...alertState].filter(([k, on]) => on && k.startsWith(`custom:${r.id}:`)).map(([k]) => k.slice(`custom:${r.id}:`.length)) }));

  // 연결 끊김 감지 (1초마다 불린다)
  let aliveAt = 0, resumedAt = 0;
  function checkAlive(now) {
    if (aliveAt && now - aliveAt > 3000) resumedAt = now; // 1초마다 불려야 하는데 늦었다 = 내가 멈춰 있었다. 이때부터 다시 센다
    aliveAt = now;
    for (const t of targets.values()) {
      if (['url', 'web', 'mw', 'job'].includes(t.kind)) continue; // URL과 미들웨어는 수집 서버가 직접 확인하고, 브라우저는 방문자가 없으면 조용한 것이 정상이다
      if (t.kind === 'app' && t.os === 'otel') continue; // OpenTelemetry 앱은 요청이 있을 때만 보낸다. 조용한 것이 정상이다
      // 켜기 전부터 끊겨 있던 대상은 그대로 "끊김"으로 두고, 나머지는 켠 시각부터 센다 (켜자마자 한꺼번에 울리지 않게)
      const silent = S.rules.silent.on && now - (alertState.get(`alive:${t.kind}:${t.name}`) ? t.last : Math.max(t.last, START_AT, resumedAt)) > S.rules.silent.value * 1000;
      const tg = { kind: t.kind, name: t.name };
      // 게임은 플레이를 멈추면 끊기는 것이 정상이라 낮은 등급으로 알린다
      if (t.kind === 'game') setAlert(`alive:game:${t.name}`, silent, 'warning', '게임 연결 끊김', `플레이 종료 또는 ${S.rules.silent.value}초 이상 미수신`, tg);
      else setAlert(`alive:${t.kind}:${t.name}`, silent, 'critical', '에이전트 응답 없음', `${S.rules.silent.value}초 이상 데이터 미수신`, tg);
    }
  }

  Object.assign(S, { editCustomRule, addCustomRule, delCustomRule, hushAlert, firingList, ackAlert, unackAlert, deliver, muteState, setMute, endMute, schedNow, setMuteSched, publicRules, ruleOf, heldSince, held, procKey, watchHit, checkWatches, LEVEL_LABEL, mailTo, queueMail, notify, pushEvent, alertState, START_AT, aliveUntil, firing, setAlert, cleanCustom, customKey, checkCustom, setCustomRules, customState, checkAlive });
};
