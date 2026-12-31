// 정기 작업(백업 · 배치 · cron): 제때 끝났는지 보는 화면, 등록 양식, 작업에 붙일 명령.
(() => {
  const DAY = '일월화수목금토';
  const admin = () => !!ME && ME.role === 'admin';
  const span = (min) => (min % 1440 === 0 ? `${min / 1440}일` : min % 60 === 0 ? `${min / 60}시간` : `${min}분`);
  const when = (t) => { const d = new Date(t), n = new Date(), day = Math.round((new Date(d).setHours(0, 0, 0, 0) - n.setHours(0, 0, 0, 0)) / 86400000); return `${{ '-1': '어제', 0: '오늘', 1: '내일' }[day] || `${d.getMonth() + 1}월 ${d.getDate()}일`} ${fmtTime(t).slice(0, 5)}`; };
  const J = (n) => D.jobs[n] || EMPTY.job;
  // "매주 월 · 목 02:00" 처럼 사람이 읽는 예정
  const plan = (j) => (!j.mode ? '' : j.mode === 'every' ? `${span(j.every)}마다` : `${!j.days.length ? '매일' : j.days.join() === '1,2,3,4,5' ? '평일' : '매주 ' + j.days.map((d) => DAY[d]).join(' · ')} ${j.at}`);
  window.jobPlan = plan;
  const STATE = { ok: ['정상', 'ok'], run: ['도는 중', 'ok'], wait: ['첫 신호를 기다리는 중', ''], fail: ['실패', 'critical'], late: ['돌지 않음', 'critical'], long: ['끝나지 않음', 'warning'] };

  // 전체 현황 · 왼쪽 목록이 쓰는 상태 판정과 카드
  window.jobHealth = (t) => {
    const j = J(t.name), st = j.state;
    if (!j.mode || st === 'wait') return { level: 'idle', reasons: ['첫 신호를 기다리는 중'], page: 'conf' };
    if (st === 'late') return { level: 'critical', reasons: [`${when(j.late)} 에 돌았어야 하는데 끝났다는 신호가 없음`], page: 'dash' };
    if (st === 'fail') return { level: 'critical', reasons: [`마지막 실행이 실패함 (${when(j.last.t)}${j.last.code == null ? '' : `, 종료 코드 ${j.last.code}`})`], page: 'dash' };
    if (st === 'long') return { level: 'warning', reasons: [`시작한 지 ${fmtDur((Date.now() - j.run) / 1000)} 지났는데 끝나지 않음`], page: 'dash' };
    return { level: 'ok', reasons: [], page: 'dash' };
  };
  window.jobText = (t) => { const j = J(t.name); return !j.last ? `${plan(j)} 도는 작업입니다. 아래 "설정 · 주소" 메뉴의 명령을 작업 끝에 붙이면 기록이 시작됩니다.` : `${plan(j)} 도는 작업입니다. 마지막으로 ${when(j.last.t)} 에 ${j.last.ok ? '끝났고' : '실패했고'}, 다음은 ${when(j.next)} 입니다.`; };
  window.jobCard = (t) => {
    const j = J(t.name), ms = j.last && j.last.ms;
    return { nums: j.last ? [['마지막으로 끝남', when(j.last.t)], ['걸린 시간', ms == null ? '–' : fmtMs(ms)], ['다음 예정', when(j.next)]] : [], line: (j.runs || []).map((r) => r[1] || 0), what: '걸린 시간', sub: plan(j) };
  };

  // ---------- 한눈에 보기 ----------
  let H = { name: '', list: [], token: '' };
  async function load(name) {
    const r = await fetch(`/api/job/${encodeURIComponent(name)}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (!r || cur.kind !== 'job' || cur.name !== name) return;
    H = { name, list: r.history, token: r.token || '' };
    draw();
  }
  const bars = (runs) => {
    const mx = Math.max(1, ...runs.map((r) => r[1] || 0));
    return `<div class="jobbars" role="img" aria-label="최근 ${runs.length}번 중 ${runs.filter((r) => r[2]).length}번 성공">${runs.map((r) => `<i class="${r[2] ? 'ok' : 'bad'}" style="height:${Math.round(18 + ((r[1] || 0) / mx) * 82)}%" title="${esc(when(r[0]))} · ${r[2] ? '성공' : '실패'}${r[1] == null ? '' : ' · ' + fmtMs(r[1])}"></i>`).join('')}</div>`;
  };
  function drawDash() {
    const j = J(cur.name), l = j.last, runs = j.runs || [], good = runs.filter((r) => r[2]);
    const took = good.map((r) => r[1]).filter((x) => x != null).sort((a, b) => a - b), mid = took.length ? took[took.length >> 1] : null;
    const st = STATE[j.state] || STATE.wait;
    $('jKpis').innerHTML = kpiTiles([
      ['상태', st[0], '', plan(j), st[1]],
      ['마지막으로 끝난 때', l ? when(l.t) : '–', '', l ? (l.ok ? '성공' : `실패${l.code == null ? '' : ` · 종료 코드 ${l.code}`}`) : '아직 신호가 온 적이 없습니다'],
      ['걸린 시간', l && l.ms != null ? fmtMs(l.ms) : '–', '', mid != null ? `보통 ${fmtMs(mid)}` : '시작 신호도 보내면 잽니다'],
      ['다음 예정', j.next ? when(j.next) : '–', '', `${j.grace ? `${span(j.grace)} 더 기다린 뒤` : '바로'} 알립니다`],
    ]);
    $('jRuns').innerHTML = runs.length ? bars(runs) + `<div class="note" style="margin-top:8px">최근 ${runs.length}번 중 ${good.length}번 성공 · 막대가 높을수록 오래 걸린 것입니다</div>` : '<div class="empty">아직 돌아온 신호가 없습니다</div>';
    const list = H.name === cur.name ? H.list : [];
    $('jList').innerHTML = list.length
      ? `<div class="scrollx"><table><thead><tr><th class="fit">시작한 때</th><th class="fit">끝난 때</th><th class="fit">결과</th><th class="num">걸린 시간</th><th class="num">종료 코드</th><th>남긴 말</th></tr></thead><tbody>${list.slice(0, 200).map((r) => `<tr><td class="fit">${r.ms == null ? '–' : esc(when(r.t - r.ms))}</td><td class="fit">${esc(when(r.t))}</td><td class="fit">${r.ok ? '<span class="st ok">✓ 성공</span>' : '<span class="st critical">✕ 실패</span>'}</td><td class="num">${r.ms == null ? '–' : fmtMs(r.ms)}</td><td class="num">${r.code == null ? '–' : r.code}</td><td class="jnote">${esc(r.note)}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">아직 기록이 없습니다</div>';
    $('jEvents').innerHTML = eventLines(targetEvents('job', cur.name, 8));
  }

  // ---------- 작업에 붙일 명령 ----------
  let how = 'cron';
  const HOW = [['cron', '리눅스 cron'], ['sh', '셸 스크립트'], ['ps', '윈도우 PowerShell'], ['code', '프로그램 안에서']];
  let from = ''; // 작업이 도는 곳. 고르기 전에는 수집 서버의 설정에 맞춘다
  const FROM = [['here', '수집 서버와 같은 PC'], ['docker', '도커 컨테이너 안'], ['other', '다른 서버']];
  const place = () => from || (window.signalAddr().external ? 'other' : 'here');
  const urlOf = () => `${window.signalAddr(place()).url}/job/${H.token}`;
  function code(j) {
    const u = urlOf(), [h, m] = (j.at || '02:00').split(':').map(Number);
    if (how === 'cron') return `${j.mode === 'every' ? (j.every < 60 ? `*/${j.every} * * * *` : j.every % 60 === 0 && j.every < 1440 ? `0 */${j.every / 60} * * *` : '0 0 * * *') : `${m} ${h} * * ${j.days && j.days.length ? j.days.join(',') : '*'}`}  /원래/쓰던/명령; curl -fsS -m 10 --retry 3 -o /dev/null ${u}/$?`;
    if (how === 'sh') return `curl -fsS -m 10 -o /dev/null ${u}/start\n/원래/쓰던/명령\ncurl -fsS -m 10 --retry 3 -o /dev/null ${u}/$?`;
    if (how === 'ps') return `Invoke-RestMethod ${u}/start\n& C:\\원래\\쓰던\\명령.exe\nInvoke-RestMethod "${u}/$LASTEXITCODE"`;
    return `작업이 끝나면    GET 또는 POST  ${u}\n실패했으면       POST            ${u}/fail     (본문에 까닭을 적으면 기록에 남습니다)\n시작할 때 (선택)  GET 또는 POST  ${u}/start`;
  }
  const HOW_NOTE = { cron: '명령 뒤에 세미콜론(;)부터 붙이면 됩니다. 끝의 $? 가 성공인지 실패인지 알려 줍니다.', sh: '첫 줄(시작 신호)을 넣으면 걸린 시간을 재고, 도중에 멈춘 것도 알 수 있습니다.', ps: '작업 스케줄러가 부르는 .ps1 파일에 넣으세요. .exe 가 아니라 PowerShell 명령이면 $LASTEXITCODE 대신 0 을 적습니다.', code: '어떤 언어든 이 주소를 한 번 열기만 하면 됩니다.' };
  function drawConf() {
    const j = J(cur.name), box = $('jConf'), known = H.name === cur.name && H.token;
    if (box.contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName)) return; // 적는 중에는 갈아엎지 않는다
    const html = !admin() ? '<div class="panel empty">설정과 신호 주소는 관리자만 볼 수 있습니다</div>' : `
      <div class="panel"><h2>작업 끝에 붙일 명령 <span class="note">${j.last ? '이미 신호를 받고 있습니다' : '이 명령이 한 번 돌면 기록이 시작됩니다'}</span></h2>
        <div class="seg" role="group" aria-label="작업이 도는 곳" style="margin-bottom:8px">${FROM.map(([k, n]) => `<button type="button" data-jfrom="${k}" aria-pressed="${k === place()}">${n}</button>`).join('')}</div>
        <div class="seg" role="group" aria-label="붙일 곳">${HOW.map(([k, n]) => `<button type="button" data-jhow="${k}" aria-pressed="${k === how}">${n}</button>`).join('')}</div>
        <div class="code" style="margin-top:10px"><pre id="jCode">${known ? esc(code(j)) : '불러오는 중…'}</pre><button class="btn" type="button" data-jcopy aria-label="명령 복사">복사</button></div>
        ${place() === 'other' && !window.signalAddr().external ? '<div class="lim"><b>지금 수집 서버는 이 PC 안에서 보낸 신호만 받습니다.</b> 다른 서버의 신호를 받으려면 <span class="mono">collector/project.json</span> 에 <span class="mono">"host": "0.0.0.0"</span> 을 넣고 수집 서버를 다시 켜세요. 그러면 이 명령의 주소도 바뀝니다.</div>' : ''}
        <p class="note">${HOW_NOTE[how]}</p>
        <div class="quick"><button class="btn" type="button" data-jtest>지금 신호 보내 보기</button><button class="btn" type="button" data-jrenew>주소 바꾸기</button><span class="msg" id="jMsg" role="status"></span></div>
        <p class="note">이 주소를 아는 사람은 누구나 "끝났다"는 신호를 보낼 수 있습니다. 다른 곳에 알려졌으면 주소를 바꾸세요.</p></div>
      <div class="panel"><h2>언제 돌아야 하나요?</h2><form id="jobEdit" class="jobform">${fields(j)}<div class="quick"><button class="btn primary" type="submit">저장</button><span class="msg" data-msg role="status"></span></div></form></div>`;
    if (box.dataset.html === html) return;
    box.dataset.html = html; box.innerHTML = html;
  }
  function draw() { if (showing('job-dash')) drawDash(); if (showing('job-conf')) drawConf(); }
  let drawn = '';
  window.renderJob = () => {
    if (cur.kind !== 'job') { drawn = ''; return; }
    if (drawn !== cur.name) { drawn = cur.name; H = { name: '', list: [], token: '' }; $('jConf').dataset.html = ''; load(cur.name); }
    draw();
  };
  window.liveJob = () => load(cur.name);

  // ---------- 양식 (등록 · 고치기 공용) ----------
  function fields(j) {
    const every = j.every || 60, unit = every % 1440 === 0 ? 1440 : every % 60 === 0 ? 60 : 1, mode = j.mode || 'at';
    return `<div class="seg" role="group" aria-label="도는 방식"><button type="button" data-jmode="at" aria-pressed="${mode === 'at'}">정해진 시각에</button><button type="button" data-jmode="every" aria-pressed="${mode === 'every'}">일정한 간격으로</button></div>
      <div class="two" data-when="at"${mode === 'at' ? '' : ' hidden'}><label>시각<input class="inp" type="time" name="at" value="${esc(j.at || '02:00')}"></label>
        <div><span class="note">요일 · 고르지 않으면 매일</span><div class="days">${[1, 2, 3, 4, 5, 6, 0].map((d) => `<label><input type="checkbox" name="day" value="${d}"${(j.days || []).includes(d) ? ' checked' : ''}><span>${DAY[d]}</span></label>`).join('')}</div></div></div>
      <div class="two" data-when="every"${mode === 'every' ? '' : ' hidden'}><label>간격<span class="quick" style="flex-wrap:nowrap"><input class="inp" type="number" min="1" max="999" name="n" value="${every / unit}"><select class="inp" name="unit" aria-label="단위">${[[1, '분'], [60, '시간'], [1440, '일']].map(([v, n]) => `<option value="${v}"${v === unit ? ' selected' : ''}>${n}마다</option>`).join('')}</select></span></label></div>
      <div class="two"><label>끝날 때까지 기다려 줄 시간 (분)<input class="inp" type="number" min="0" max="1440" name="grace" value="${j.grace == null ? 30 : j.grace}"><span class="note">작업이 걸리는 시간보다 넉넉하게. 이만큼 지나도 신호가 없으면 알립니다</span></label>
        <label>너무 오래 돌면 알리기 (분) · 선택<input class="inp" type="number" min="0" max="10080" name="max" value="${j.max || 0}"><span class="note">0 = 보지 않음. 시작 신호를 보낼 때만 잴 수 있습니다</span></label></div>`;
  }
  const read = (f) => ({ mode: f.querySelector('[data-jmode][aria-pressed=true]').dataset.jmode, at: f.elements.at.value, days: [...f.querySelectorAll('[name=day]:checked')].map((x) => Number(x.value)), every: Number(f.elements.n.value) * Number(f.elements.unit.value), grace: f.elements.grace.value, max: f.elements.max.value });
  window.jobAdd = (head, step) => head('정기 작업 연결', '백업 · 정산 · cron 처럼 정해진 때에 도는 것이 제때 끝났는지 지켜봅니다. 작업이 끝날 때 주소 하나를 부르게 하면 됩니다.') +
    `<form id="jobNew" class="jobform" autocomplete="off">${step(1, '어떤 작업인가요?', '<div class="two"><label>이름<input class="inp" name="name" maxlength="60" required placeholder="예: DB 백업"></label></div>')}
      ${step(2, '언제 도나요?', `<div style="margin-top:8px;display:grid;gap:12px">${fields({})}</div>`)}
      <div class="quick" style="margin-top:14px"><button class="btn primary" type="submit">추가하고 명령 보기</button><span class="msg" data-msg role="status"></span></div></form>`;

  document.addEventListener('submit', async (e) => {
    const f = e.target;
    if (f.id !== 'jobNew' && f.id !== 'jobEdit') return;
    e.preventDefault();
    const edit = f.id === 'jobEdit', name = edit ? cur.name : f.elements.name.value.trim(), msg = f.querySelector('[data-msg]');
    const r = await postJson('/api/jobs', { name, ...read(f), edit });
    if (!r.ok) { msg.innerHTML = `<span class="st critical">✕ ${esc(r.error || '저장하지 못했습니다')}</span>`; return; }
    if (edit) { document.activeElement.blur(); msg.innerHTML = '<span class="st ok">✓ 저장했습니다</span>'; return; }
    const t = setInterval(() => { if (D.targets.has(`job:${r.name}`)) { clearInterval(t); if (window.closeAdd) window.closeAdd(); go('job', r.name, 'conf'); } }, 100);
    setTimeout(() => clearInterval(t), 10000);
  });
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.jmode) {
      const f = b.closest('form');
      for (const x of f.querySelectorAll('[data-jmode]')) x.setAttribute('aria-pressed', x === b);
      for (const x of f.querySelectorAll('[data-when]')) x.hidden = x.dataset.when !== b.dataset.jmode;
    } else if (b.dataset.jfrom) { from = b.dataset.jfrom; b.blur(); drawConf(); } else if (b.dataset.jhow) { how = b.dataset.jhow; b.blur(); drawConf(); } else if ('jcopy' in b.dataset) {
      let ok = true;
      const pre = $('jCode');
      try { await navigator.clipboard.writeText(pre.textContent); } catch (err) { const r = document.createRange(); r.selectNodeContents(pre); const s = getSelection(); s.removeAllRanges(); s.addRange(r); try { ok = document.execCommand('copy'); } catch (e2) { ok = false; } }
      b.textContent = ok ? '복사했습니다' : 'Ctrl+C 를 누르세요';
      setTimeout(() => { b.textContent = '복사'; }, 2500);
    } else if ('jtest' in b.dataset) {
      const r = await fetch(`/job/${H.token}`, { method: 'POST', body: '대시보드에서 보낸 시험 신호' }).catch(() => null);
      $('jMsg').innerHTML = r && r.ok ? '<span class="st ok">✓ 받았습니다. "한눈에 보기"에 기록됐습니다</span>' : '<span class="st critical">✕ 보내지 못했습니다</span>';
    } else if ('jrenew' in b.dataset) {
      if (!(await askConfirm('지금 주소는 바로 쓸 수 없게 됩니다. 작업에 붙여 둔 명령도 새 주소로 바꿔야 합니다.', { title: '신호 주소 바꾸기', ok: '바꾸기', danger: true }))) return;
      const r = await postJson('/api/jobs', { name: cur.name, renew: true });
      if (r.ok) { H.token = r.token; drawConf(); $('jMsg').innerHTML = '<span class="st ok">✓ 바꿨습니다. 새 명령으로 고쳐 주세요</span>'; } else tell(r.error || '바꾸지 못했습니다');
    }
  });
})();
