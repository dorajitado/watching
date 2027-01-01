// "수집 서버 관리"(상태 확인 · 살아 있다는 신호 · 백업 · 인증서)와 "알림 잠시 끄기", URL 확인 조건 고치기.
(() => {
  const admin = () => typeof ME !== 'undefined' && ME && ME.role === 'admin';
  const when = (t) => { const d = new Date(t); return (new Date().toDateString() === d.toDateString() ? '' : `${d.getMonth() + 1}월 ${d.getDate()}일 `) + fmtTime(t); };
  const dur = (sec) => (sec < 3600 ? `${Math.max(1, Math.round(sec / 60))}분` : sec < 86400 ? `${Math.round(sec / 3600)}시간` : `${Math.round(sec / 86400)}일`);
  const targetLabel = (k) => { const i = k.indexOf(':'), t = D.targets.get(k); return k.startsWith('group:') ? `묶음 "${k.slice(6)}"` : `${KIND[k.slice(0, i)] || ''} ${t ? nameOf(t) : k.slice(i + 1)}`.trim(); };
  const field = 'display:grid;gap:4px;font-size:12px;color:var(--ink-2)';

  // 값을 적는 창. 저장을 누르면 { 이름: 값 } 을, 취소하면 null 을 돌려준다.
  function openForm(title, body, okLabel = '저장') {
    return new Promise((done) => {
      const back = document.activeElement;
      const w = document.createElement('div');
      w.setAttribute('role', 'dialog'); w.setAttribute('aria-modal', 'true'); w.setAttribute('aria-label', title);
      w.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.55);padding:16px';
      w.innerHTML = `<form style="background:var(--surface);color:var(--ink);border:1px solid var(--border,#444);border-radius:10px;max-width:480px;width:100%;padding:18px;box-shadow:0 12px 40px rgba(0,0,0,.5);display:grid;gap:12px">
        <div style="font-weight:700;font-size:15px">${esc(title)}</div>${body}
        <div style="display:flex;justify-content:flex-end;gap:8px"><button class="btn" type="button" data-a="no">취소</button><button class="btn primary" type="submit">${esc(okLabel)}</button></div></form>`;
      const close = (v) => { document.removeEventListener('keydown', onKey, true); w.remove(); try { if (back) back.focus(); } catch {} done(v); };
      const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); } };
      w.addEventListener('submit', (e) => { e.preventDefault(); const v = {}; for (const el of w.querySelectorAll('[name]')) v[el.name] = el.type === 'checkbox' ? el.checked : el.value; v.picked = [...w.querySelectorAll('.tpick input:checked')].map((x) => x.value); v.days = [...w.querySelectorAll('.days input:checked')].map((x) => Number(x.value)); close(v); });
      w.addEventListener('change', (e) => { if (e.target.name === 'scope') { const p = w.querySelector('.tpick'); if (p) p.hidden = e.target.value !== 'pick'; } });
      w.addEventListener('click', (e) => { e.stopPropagation(); if (e.target === w || e.target.closest('[data-a=no]')) close(null); });
      w.addEventListener('mousedown', (e) => e.stopPropagation());
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(w);
      (w.querySelector('[data-first]') || w.querySelector('input,select')).focus();
    });
  }

  // 대상 고르기: 모든 대상 또는 묶음 · 대상 여러 개
  function pickHtml(sel, label = '어느 대상') {
    const groups = groupsOf([...D.targets.values()]), all = [...D.targets.values()].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || nameOf(a).localeCompare(nameOf(b)));
    const keys = [...groups.map((g) => 'group:' + g), ...all.map((t) => `${t.kind}:${t.name}`)];
    for (const k of sel) if (!keys.includes(k)) keys.push(k); // 지금은 없는 대상도 골라 둔 것은 남긴다
    return `<label style="${field}">${label}<select class="inp" name="scope"><option value="">모든 대상</option><option value="pick"${sel.length ? ' selected' : ''}>골라서 정하기</option></select></label>
      <div class="tpick"${sel.length ? '' : ' hidden'}>${keys.sort((a, b) => sel.includes(b) - sel.includes(a)).map((k) => `<label><input type="checkbox" value="${esc(k)}"${sel.includes(k) ? ' checked' : ''}>${esc(targetLabel(k))}</label>`).join('') || '<span class="note">아직 대상이 없습니다</span>'}</div>`;
  }

  // ---------- 알림 잠시 끄기 (점검 · 배포 중) ----------
  window.renderMute = function () {
    if (typeof D === 'undefined') return;
    const m = D.mute && D.mute.until > Date.now() ? D.mute : null;
    let bar = $('muteBar');
    if (!bar) {
      const first = document.querySelector('section.page');
      if (!first) return;
      bar = document.createElement('div');
      bar.id = 'muteBar'; bar.className = 'mutebar'; bar.setAttribute('role', 'status'); bar.hidden = true;
      first.parentElement.insertBefore(bar, first.parentElement.firstChild);
      bar.addEventListener('click', async (e) => {
        if (!e.target.closest('[data-unmute]')) return;
        const r = await postJson('/api/mute', null, 'DELETE');
        if (r.ok) { D.mute = null; window.renderMute(); }
      });
    }
    bar.hidden = !m;
    const btn = $('muteBtn');
    if (btn) btn.hidden = !admin() || !!m;
    if (!m) return;
    bar.innerHTML = `<b>${m.sched ? '점검 예약 시간이라 알림이 꺼져 있습니다' : '알림을 잠시 꺼 두었습니다'}</b><span>${esc(when(m.until))}까지 ${m.targets.length ? esc(m.targets.map(targetLabel).join(', ')) + ' 의' : '모든 대상의'} 알림을 보내지 않습니다. 알림 기록에는 그대로 남습니다.${m.note ? ' · ' + esc(m.note) : ''}${m.by ? ' · ' + esc(m.by) + ' 님이 끔' : ''}</span>` +
      (admin() ? '<button class="chip" data-unmute type="button">지금 다시 켜기</button>' : '');
  };
  setInterval(window.renderMute, 10000);
  document.addEventListener('click', async (e) => {
    if (!e.target.closest('#muteBtn, [data-tmute]')) return;
    const only = !!e.target.closest('[data-tmute]');
    const here = only && D.targets.has(`${cur.kind}:${cur.name}`) ? [`${cur.kind}:${cur.name}`] : [];
    const v = await openForm('알림 잠시 끄기',
      `<div class="note" style="line-height:1.6">배포나 점검 동안 메일 · 웹훅 알림을 보내지 않습니다. 알림 기록에는 그대로 남고, 끝났을 때 아직 풀리지 않은 문제는 그때 알려 줍니다.</div>
       <label style="${field}">얼마 동안<select class="inp" name="minutes" data-first><option value="15">15분</option><option value="30" selected>30분</option><option value="60">1시간</option><option value="120">2시간</option><option value="240">4시간</option><option value="720">12시간</option></select></label>
       ${pickHtml(here)}
       <label style="${field}">메모 (선택)<input class="inp" name="note" maxlength="100" placeholder="예: 정기 배포"></label>`, '알림 끄기');
    if (!v) return;
    if (v.scope && !v.picked.length) return tell('끌 대상을 하나 이상 골라 주세요');
    const r = await postJson('/api/mute', { minutes: Number(v.minutes), targets: v.scope ? v.picked : [], note: v.note });
    if (!r.ok) return tell(r.error || '끄지 못했습니다');
    D.mute = r.mute;
    window.renderMute();
  });

  // ---------- 점검 예약 (매주 되풀이) ----------
  let SCHED = [], schedOn = [];
  const DAY = '일월화수목금토';
  const schedText = (r) => `${!r.days.length ? '매일' : r.days.join() === '1,2,3,4,5' ? '평일마다' : '매주 ' + [...r.days].sort((a, b) => (a || 7) - (b || 7)).map((d) => DAY[d]).join(' · ')} ${r.at} 부터 ${fmtDur(r.minutes * 60)} 동안`;
  async function loadSched() {
    const r = await fetch('/api/mute-sched').then((x) => (x.ok ? x.json() : null)).catch(() => null);
    $('schedPanel').hidden = !r;
    if (r) { SCHED = r.list; schedOn = r.now.map((x) => x.id); drawSched(); }
  }
  window.loadSched = loadSched;
  function drawSched() {
    $('schedAdd').hidden = !admin();
    $('schedList').innerHTML = SCHED.length
      ? SCHED.map((r, i) => `<div class="srow"><div class="what"><b>${esc(schedText(r))}</b><span class="note">${r.targets.length ? esc(r.targets.slice(0, 4).map(targetLabel).join(', ')) + (r.targets.length > 4 ? ` 외 ${r.targets.length - 4}개` : '') : '모든 대상'}${r.note ? ' · ' + esc(r.note) : ''}</span></div><span class="now">${!r.on ? '<span class="note">꺼 둠</span>' : schedOn.includes(r.id) ? '<span class="st warning">▲ 지금 점검 중</span>' : '<span class="st ok">✓ 켜짐</span>'}</span>${admin() ? `<span class="act"><button class="chip" type="button" data-sched="toggle" data-i="${i}">${r.on ? '끄기' : '켜기'}</button><button class="chip" type="button" data-sched="edit" data-i="${i}">고치기</button><button class="chip" type="button" data-sched="del" data-i="${i}">지우기</button></span>` : ''}</div>`).join('')
      : `<div class="empty">정해 둔 점검 시간이 없습니다${admin() ? '. 매주 같은 때 배포하거나 재시작한다면 추가해 두세요' : ''}</div>`;
  }
  async function saveSched(list) {
    const r = await postJson('/api/mute-sched', { list });
    if (!r.ok) return void tell(r.error || '저장하지 못했습니다');
    SCHED = r.list; schedOn = r.now.map((x) => x.id); drawSched();
  }
  async function editSched(old) {
    const r = old || { days: [], at: '02:00', minutes: 60, targets: [], note: '' }, mins = [15, 30, 60, 120, 180, 240, 360, 480, 720, 1440];
    if (!mins.includes(r.minutes)) mins.push(r.minutes);
    const v = await openForm(old ? '점검 시간 고치기' : '점검 시간 추가',
      `<div style="${field}">요일 · 고르지 않으면 매일<div class="days">${[1, 2, 3, 4, 5, 6, 0].map((d) => `<label><input type="checkbox" value="${d}"${r.days.includes(d) ? ' checked' : ''}><span>${DAY[d]}</span></label>`).join('')}</div></div>
       <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px"><label style="${field}">시작 시각<input class="inp" type="time" name="at" value="${esc(r.at)}" required data-first></label>
       <label style="${field}">얼마 동안<select class="inp" name="minutes">${mins.sort((a, b) => a - b).map((m) => `<option value="${m}"${m === r.minutes ? ' selected' : ''}>${fmtDur(m * 60)}</option>`).join('')}</select></label></div>
       ${pickHtml(r.targets)}
       <label style="${field}">메모 (선택)<input class="inp" name="note" maxlength="100" value="${esc(r.note)}" placeholder="예: 정기 배포"></label>`);
    if (!v) return;
    if (v.scope && !v.picked.length) return tell('끌 대상을 하나 이상 골라 주세요');
    const next = { ...r, on: old ? r.on : true, days: v.days, at: v.at, minutes: Number(v.minutes), targets: v.scope ? v.picked : [], note: v.note };
    saveSched(old ? SCHED.map((x) => (x === old ? next : x)) : [...SCHED, next]);
  }
  document.addEventListener('click', async (e) => {
    if (e.target.closest('#schedAdd')) return editSched(null);
    const b = e.target.closest('[data-sched]'), r = b && SCHED[Number(b.dataset.i)];
    if (!r) return;
    if (b.dataset.sched === 'edit') return editSched(r);
    if (b.dataset.sched === 'toggle') return saveSched(SCHED.map((x) => (x === r ? { ...x, on: !x.on } : x)));
    if (await askConfirm(`"${schedText(r)}" 점검 예약을 지웁니다. 이 시간에도 알림을 보내게 됩니다.`, { title: '점검 예약 지우기', ok: '지우기', danger: true })) saveSched(SCHED.filter((x) => x !== r));
  });

  // ---------- 이름표 · 묶음 · 담당 · 메모 ----------
  document.addEventListener('click', async (e) => {
    if (!e.target.closest('[data-tmeta]')) return;
    const t = D.targets.get(`${cur.kind}:${cur.name}`);
    if (!t) return;
    const m = metaOf(t), groups = groupsOf([...D.targets.values()]);
    const v = await openForm(`"${t.name}" 이름표 · 묶음 · 메모`,
      `<label style="${field}">이름표 · 화면과 알림에 이 이름으로 나옵니다. 비우면 원래 이름을 씁니다<input class="inp" name="alias" maxlength="60" value="${esc(m.alias || '')}" placeholder="예: 주문 서버 1호기" data-first></label>
       <label style="${field}">묶음 · 같은 묶음끼리 골라 볼 수 있습니다<input class="inp" name="group" maxlength="30" list="metaGroups" value="${esc(m.group || '')}" placeholder="예: 운영, 개발" autocomplete="off"><datalist id="metaGroups">${groups.map((g) => `<option value="${esc(g)}"></option>`).join('')}</datalist></label>
       <label style="${field}">담당 · 알림에 함께 적힙니다<input class="inp" name="owner" maxlength="60" value="${esc(m.owner || '')}" placeholder="예: 인프라팀 홍길동 (내선 1234)"></label>
       ${t.kind === 'app' ? `<label style="${field}">만족도(Apdex) 기준 시간 ms · 이 시간 안에 응답하면 "만족"으로 셉니다<input class="inp" name="apdex" type="number" min="50" max="60000" value="${m.apdex || 500}"></label>` : ''}
       <label style="${field}">메모 · 문제가 났을 때 볼 내용<textarea class="inp" name="memo" maxlength="500" rows="3" placeholder="예: 재시작은 배포 담당에게 먼저 알릴 것">${esc(m.memo || '')}</textarea></label>`);
    if (!v) return;
    const r = await postJson('/api/target-meta', { kind: t.kind, name: t.name, ...v });
    if (!r.ok) tell(r.error || '저장하지 못했습니다');
  });

  // ---------- URL 확인 조건 고치기 ----------
  document.addEventListener('click', async (e) => {
    if (!e.target.closest('#uEdit') || cur.kind !== 'url') return;
    const name = cur.name, u = D.urls[name] || {};
    const v = await openForm(`"${name}" 확인 조건`,
      `<label style="${field}">주소<input class="inp" name="url" required value="${esc(u.url || '')}" data-first></label>
       <label style="${field}">확인 주기 (초)<input class="inp" name="interval" type="number" min="10" max="3600" value="${Number(u.interval) || 30}"></label>
       <label style="${field}">느림 기준 (ms) · 이보다 오래 걸리면 "느림"으로 알립니다. 0 이면 보지 않습니다<input class="inp" name="slow" type="number" min="0" max="60000" step="100" value="${Number(u.slowMs) || 0}"></label>
       <label style="${field}">들어 있어야 할 글자 · 응답에 이 글자가 없으면 실패로 봅니다 ("점검 중" 페이지를 잡아냅니다). 비우면 보지 않습니다<input class="inp" name="expect" maxlength="200" value="${esc(u.expect || '')}" placeholder="예: 로그인"></label>`);
    if (!v) return;
    const r = await postJson('/api/urls', { name, url: v.url.trim(), interval: Number(v.interval), slow: Number(v.slow), expect: v.expect, edit: true });
    if (!r.ok) return tell(r.error || '저장하지 못했습니다');
    Object.assign(D.urls[name] || (D.urls[name] = { checks: [] }), { url: v.url.trim(), interval: Number(v.interval) || 30, slowMs: Number(v.slow) || 0, expect: v.expect.trim() });
    if (typeof renderUrl === 'function') renderUrl();
  });

  // ---------- 수집 서버 관리 ----------
  const sent = (r, what) => (r ? `${esc(when(r.t))} · ${r.ok ? `<span class="st ok">✓ ${what} 성공</span>` : `<span class="st critical">✕ 실패 (${esc(r.error || 'HTTP ' + r.status)})</span>`}` : '');
  const opt = (list, cur, label) => list.map((n) => `<option value="${n}"${n === cur ? ' selected' : ''}>${label(n)}</option>`).join('');
  async function loadSystem(force) {
    if (!showing('system')) return;
    const box = $('systemBox');
    if (!force && typing(box)) return; // 적는 중이거나 적어 두고 저장하지 않은 것이 있으면 화면을 갈아엎지 않는다
    const [res, h] = await Promise.all([fetch('/api/upkeep').catch(() => null), fetch('/health').then((r) => r.json()).catch(() => null)]);
    if (!showing('system') || (!force && typing(box))) return;
    if (!res || !res.ok) { box.innerHTML = '<div class="empty">관리자만 볼 수 있습니다</div>'; return; }
    const s = await res.json();
    const lastOk = s.backups[0];
    const todo = [];
    if (!s.heartbeat.url) todo.push('수집 서버가 죽었을 때 알려 줄 곳이 정해져 있지 않습니다');
    if (!s.backup.on) todo.push('자동 백업이 꺼져 있습니다');
    else if (s.backupLast && !s.backupLast.ok) todo.push('마지막 백업이 실패했습니다');
    if (s.beat && !s.beat.ok) todo.push('살아 있다는 신호를 보내지 못하고 있습니다');
    const certDays = s.certUntil ? Math.floor((s.certUntil - Date.now()) / 86400000) : null;
    box.innerHTML =
      `<div class="verdict">수집 서버가 <b>${h ? dur(h.uptime) : '?'}째</b> 켜져 있습니다. ${todo.length ? `<b>확인할 것 ${todo.length}가지:</b> ${todo.map(esc).join(' · ')}` : '백업과 살아 있다는 신호가 모두 정상입니다.'}</div>` +

      `<div class="panel" style="margin-top:10px"><h2>수집 서버가 죽으면 누가 알려 주나 <span class="note">수집 서버는 자기가 죽은 것을 스스로 알릴 수 없습니다. 아래 둘 중 하나를 바깥에 걸어 두세요</span></h2>
        <div style="display:grid;gap:14px">
          <div style="display:grid;gap:6px"><b style="font-size:13px">① 바깥에서 들여다보기 <span class="note">다른 서버나 외부 감시 서비스가 이 주소를 주기적으로 부르고, 응답이 없으면 알립니다</span></b>
            <div><span class="mono" style="user-select:all">${esc(location.origin + s.health)}</span> <span class="note">· 로그인 없이 열리고, 살아 있는지만 알려 줍니다</span></div></div>
          <div style="display:grid;gap:6px"><b style="font-size:13px">② 살아 있다는 신호 보내기 <span class="note">"신호가 끊기면 알려 주는" 서비스에서 받은 주소를 넣으면, 수집 서버가 그 주소를 주기적으로 부릅니다</span></b>
            <div class="quick"><input class="inp" id="sysBeatUrl" type="url" style="flex:1;min-width:280px" placeholder="https://… (비우면 보내지 않습니다)" value="${esc(s.heartbeat.url)}" aria-label="신호를 받을 주소">
              <select class="inp" id="sysBeatEvery" aria-label="보내는 간격">${opt([1, 5, 10, 30], s.heartbeat.every, (n) => `${n}분마다`)}</select>
              <button class="btn primary" data-sys="saveBeat" type="button">저장</button><button class="btn" data-sys="testBeat" type="button">지금 보내 보기</button></div>
            <div class="msg" id="sysBeatMsg">${s.beat ? '마지막 신호 ' + sent(s.beat, '전송') : ''}</div></div>
        </div></div>` +

      `<div class="panel"><h2>백업 <span class="note">기록과 설정이 모두 파일 하나에 있습니다. 그 사본을 하루 한 번 떠 둡니다 · 뜨는 동안에도 수집은 멈추지 않습니다</span></h2>
        <div class="quick"><label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="sysBkOn"${s.backup.on ? ' checked' : ''}> 매일 자동으로</label>
          <select class="inp" id="sysBkHour" aria-label="백업 시각">${opt([...Array(24).keys()], s.backup.hour, (n) => `${n}시`)}</select>
          <span class="note">에 뜨고</span><select class="inp" id="sysBkKeep" aria-label="보관 개수">${opt([1, 3, 7, 14, 30], s.backup.keep, (n) => `최근 ${n}개`)}</select><span class="note">를 남깁니다</span>
          <button class="btn primary" data-sys="saveBackup" type="button">저장</button><button class="btn" data-sys="runBackup" type="button"${s.backupRunning ? ' disabled' : ''}>${s.backupRunning ? '백업 중…' : '지금 백업'}</button>
          <span class="msg" id="sysBkMsg">${s.backupLast && !s.backupLast.ok ? `<span class="st critical">✕ 마지막 백업 실패 (${esc(s.backupLast.error || '')})</span>` : ''}</span></div>
        ${s.backups.length
          ? `<table style="margin-top:10px"><thead><tr><th class="fit">뜬 시각</th><th>파일</th><th class="num">크기</th></tr></thead><tbody>${s.backups.map((b) => `<tr><td class="fit">${esc(when(b.t))}</td><td class="mono">${esc(b.file)}</td><td class="num">${fmtBytes(b.size)}</td></tr>`).join('')}</tbody></table>`
          : `<div class="empty" style="margin-top:10px">아직 백업이 없습니다. ${s.backup.on ? `매일 ${s.backup.hour}시에 자동으로 뜹니다. 지금 떠 두려면 "지금 백업"을 누르세요.` : ''}</div>`}
        <div class="note" style="margin-top:10px;line-height:1.7">백업 폴더: <span class="mono">${esc(s.backupDir)}</span> · 디스크가 고장 나도 남도록 다른 디스크로 옮기려면 <span class="mono">WATCHING_BACKUP_DIR</span> 로 정합니다.<br>
          되살리기: <span id="bkHaNote"></span>수집 서버를 끄고 → 설치 폴더에서 <span class="mono">node collector/restore.js ${esc(lastOk ? lastOk.file : '<파일 이름>')}</span> → 다시 켭니다. 백업이 깨지지 않았는지 먼저 확인하고, 지금까지 쓰던 기록은 지우지 않고 옆에 남겨 둡니다.</div></div>` +

      `<div class="panel"><h2>HTTPS 인증서 만료 알림 <span class="note">인증서가 만료되면 에이전트와 방문자가 접속하지 못합니다. 미리 알려 줍니다</span></h2>
        <div class="quick"><span class="note">만료</span><input class="inp" id="sysCertDays" type="number" min="1" max="90" value="${s.cert.days}" style="width:80px" aria-label="며칠 전부터 알릴지"><span class="note">일 전부터 알립니다 (3일 전부터는 "심각")</span>
          <button class="btn primary" data-sys="saveCert" type="button">저장</button><span class="msg" id="sysCertMsg"></span></div>
        <div class="note" style="margin-top:8px;line-height:1.7">수집 서버의 인증서: ${certDays == null ? 'HTTPS 를 쓰지 않고 있습니다' : `<b>${certDays}일</b> 남음 (${new Date(s.certUntil).toLocaleDateString('ko-KR')} 만료)`}<br>https 로 시작하는 URL 대상의 인증서도 같은 기준으로 알립니다. 남은 날은 각 URL 화면에 나옵니다.</div></div>` +

      (s.tooBig ? `<div class="panel"><h2>받지 않은 전송</h2><div class="note" style="line-height:1.7">한 번에 5MB 가 넘는 전송을 <b>${s.tooBig.n}번</b> 받지 않았습니다 (마지막 ${esc(when(s.tooBig.t))}, ${(s.tooBig.size / 1e6).toFixed(1)}MB, ${esc(s.tooBig.from || '')}). 그 서버의 에이전트를 최신으로 올리면 나눠서 보냅니다.</div></div>` : '');
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-sys]');
    if (!b) return;
    const a = b.dataset.sys;
    const say = (id, html) => { const el = $(id); if (el) el.innerHTML = html; };
    const saved = '<span class="st ok">✓ 저장했습니다</span>';
    if (a === 'saveBeat') {
      const url = $('sysBeatUrl').value.trim();
      if (url && !/^https?:\/\//i.test(url)) return say('sysBeatMsg', '<span class="st critical">✕ http:// 또는 https:// 로 시작하는 주소를 넣으세요</span>');
      const r = await postJson('/api/upkeep', { heartbeat: { url, every: Number($('sysBeatEvery').value) } });
      await loadSystem(true);
      say('sysBeatMsg', r.ok ? saved : `<span class="st critical">✕ ${esc(r.error || '저장 실패')}</span>`);
    } else if (a === 'testBeat') {
      say('sysBeatMsg', '보내는 중…');
      const r = await postJson('/api/heartbeat-test', {});
      say('sysBeatMsg', r.t ? sent(r, '전송') : `<span class="st critical">✕ ${esc(r.error || '실패')}</span>`);
    } else if (a === 'saveBackup') {
      const r = await postJson('/api/upkeep', { backup: { on: $('sysBkOn').checked, hour: Number($('sysBkHour').value), keep: Number($('sysBkKeep').value) } });
      await loadSystem(true);
      say('sysBkMsg', r.ok ? saved : `<span class="st critical">✕ ${esc(r.error || '저장 실패')}</span>`);
    } else if (a === 'runBackup') {
      b.disabled = true; b.textContent = '백업 중…';
      const r = await postJson('/api/backup', {});
      await loadSystem(true);
      const x = r.result || {};
      say('sysBkMsg', x.ok ? `<span class="st ok">✓ 백업했습니다 (${fmtBytes(x.size)}, ${(x.ms / 1000).toFixed(1)}초)</span>` : `<span class="st critical">✕ 백업 실패 (${esc(x.error || r.error || '')})</span>`);
    } else if (a === 'saveCert') {
      const r = await postJson('/api/upkeep', { cert: { days: Number($('sysCertDays').value) } });
      await loadSystem(true);
      say('sysCertMsg', r.ok ? saved : `<span class="st critical">✕ ${esc(r.error || '저장 실패')}</span>`);
    }
  });
  let was = false;
  setInterval(() => { const on = showing('system'); if (on && !was) loadSystem(true); was = on; }, 300);
  setInterval(() => loadSystem(false), 15000);

  // ---------- 지금 켜져 있는 문제: 확인 표시와 담당자 ----------
  // "누가 보고 있나"를 남긴다. 확인한 문제는 풀릴 때까지 다시 알리지 않는다.
  let firing = [];
  function renderFiring() {
    const el = $('firingBox');
    if (!el) return;
    const mine = typeof ME !== 'undefined' && ME ? ME.name : '';
    const open = firing.filter((f) => !f.ack).length;
    const html = !firing.length ? '' :
      '<div class="panel" style="margin-bottom:10px"><h2>지금 켜져 있는 문제 <span class="note">' + firing.length + '건' + (open ? ' · 아직 아무도 확인하지 않은 것 <b>' + open + '건</b>' : ' · 모두 확인됨') + '</span></h2>' +
      '<div class="note" style="margin-bottom:8px">"확인"을 누르면 내가 보고 있다는 표시가 남고, 풀릴 때까지 같은 알림을 다시 보내지 않습니다. 풀리면 목록에서 사라집니다.</div>' +
      '<div class="mstack" style="overflow-x:auto"><table><thead><tr><th class="fit">등급</th><th style="width:22%">대상</th><th style="width:44%">내용</th><th class="fit">이어진 시간</th><th>누가 보고 있나</th><th></th></tr></thead><tbody>' +
      firing.map((f, i) => '<tr><td class="fit"><span class="st ' + f.level + '">' + (LV[f.level] || LV.warning).join(' ') + '</span></td>' +
        '<td>' + (f.target ? '<button class="chip" data-go="' + f.target.kind + '/' + esc(f.target.name) + '">' + (KIND[f.target.kind] || '') + ' · ' + esc(f.target.name) + '</button>' : '<span class="note">수집 서버</span>') + '</td>' +
        '<td class="full" title="' + esc(f.title + ' · ' + (f.detail || '')) + '">' + esc(f.title) + ' <span class="note">' + esc(f.detail || '') + '</span></td><td class="fit">' + fmtAgo(f.since) + '째</td>' +
        '<td>' + (f.ack ? '<b>' + esc(f.ack.owner) + '</b>' + (f.ack.by !== f.ack.owner ? ' <span class="note">(' + esc(f.ack.by) + ' 님이 지정)</span>' : '') + ' <span class="note">' + fmtAgo(f.ack.at) + ' 전' + (f.ack.note ? ' · ' + esc(f.ack.note) : '') + '</span>' : '<span class="note">아직 없음</span>') + '</td>' +
        '<td class="fit" style="text-align:right">' + (f.target ? '<button class="btn" type="button" data-cause="' + i + '" title="이 문제의 원인을 볼 수 있는 화면을 엽니다">원인 보기</button> ' : '') + (f.ack ? '<button class="chip" data-ack="edit" data-i="' + i + '">바꾸기</button> <button class="chip" data-ack="off" data-i="' + i + '" title="확인 표시를 지웁니다. 다시 알림이 갑니다">확인 취소</button>' : '<button class="btn primary" data-ack="on" data-i="' + i + '"' + (mine ? '' : ' disabled') + '>확인</button>') + '</td></tr>').join('') +
      '</tbody></table></div><div class="note" id="ackMsg" style="margin-top:6px"></div></div>';
    if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; }
  }
  // 목록은 app.js 가 받아 온다 (전체 현황 · 왼쪽 목록과 같은 것을 쓴다). 적는 창이 떠 있는 동안에는 바꾸지 않는다
  const take = () => { if (!showing('events') || [...document.querySelectorAll('div[role=dialog]')].some((d) => d.offsetWidth)) return; firing = FIRING.list; renderFiring(); };
  document.addEventListener('firing', take);
  document.addEventListener('page', (e) => { if (e.detail === 'events') take(); });
  document.addEventListener('click', (e) => { const b = e.target.closest('#firingBox [data-cause]'), f = b && firing[Number(b.dataset.cause)]; if (f) { if (RANGE) setPeriod({ range: 0 }); go(f.target.kind, f.target.name, firePage(f)); } });
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('#firingBox [data-ack]');
    if (!b) return;
    const f = firing[Number(b.dataset.i)];
    if (!f) return;
    if (b.dataset.ack === 'off') { await fetch('/api/ack?key=' + encodeURIComponent(f.key), { method: 'DELETE', headers: { 'content-type': 'application/json' } }); return loadFiring(); }
    const me = ME ? ME.name : '';
    const v = await openForm('"' + f.title + '" 확인',
      '<div class="note">' + (f.target ? esc(f.target.name) + ' · ' : '') + esc(f.detail || '') + '</div>' +
      '<label class="note">담당자 · 누가 맡아 보나요<input class="inp" name="owner" data-first maxlength="40" value="' + esc(f.ack ? f.ack.owner : me) + '" style="width:100%;margin-top:4px"></label>' +
      '<label class="note">메모 (선택) · 예: 디스크 정리 중, 30분 안에 끝남<input class="inp" name="note" maxlength="200" value="' + esc(f.ack ? f.ack.note : '') + '" style="width:100%;margin-top:4px"></label>', '확인');
    if (!v) return;
    const r = await postJson('/api/ack', { key: f.key, owner: v.owner, note: v.note });
    await loadFiring();
    if (!r.ok && $('ackMsg')) $('ackMsg').innerHTML = '<span class="st critical">✕ ' + esc(r.error || '저장하지 못했습니다') + '</span>';
  });
})();
