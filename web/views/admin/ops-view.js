// 관리 메뉴의 "사용량"(대상별 데이터 양 · 예상 요금)과 "감사 기록"(누가 언제 무엇을 했는지).
(() => {
  const admin = () => typeof ME !== 'undefined' && ME && ME.role === 'admin';
  const won = (v) => Math.round(v).toLocaleString() + '원';
  let days = 30;
  let auditQ = { user: '', q: '' };

  async function loadUsage(auto) {
    const res = await fetch('/api/usage?days=' + days).catch(() => null);
    if (!res || !res.ok || !showing('usage')) return;
    const d = await res.json();
    const el = $('usageBox');
    const total = d.targets.reduce((a, t) => a + t.bytes, 0);
    const byKind = {};
    d.targets.forEach((t) => { byKind[t.kind] = (byKind[t.kind] || 0) + 1; });
    const gb = total / 1073741824;
    const p = d.price;
    const hasPrice = Object.values(p).some((v) => v > 0);
    const cost = ['server', 'net', 'app', 'db', 'mw', 'web', 'game'].reduce((a, k) => a + (byKind[k] || 0) * (p[k] || 0), 0) + gb * (p.gb || 0);
    const peak = Math.max(1, ...d.daily.map((x) => x.bytes));
    const price = el.querySelector('.usPrice');
    if (auto && price && typing(price)) return; // 단가를 적는 중에는 화면을 갈아엎지 않는다
    el.innerHTML =
      `<div class="verdict">최근 <b>${d.days}일</b> 동안 대상 <b>${d.targets.length}개</b>에서 <b>${fmtBytes(total)}</b> 를 받았습니다 — 서버 ${byKind.server || 0} · 네트워크 장비 ${byKind.net || 0} · 애플리케이션 ${byKind.app || 0} · 데이터베이스 ${byKind.db || 0} · 미들웨어 ${byKind.mw || 0} · 브라우저 ${byKind.web || 0} · URL ${byKind.url || 0} · 정기 작업 ${byKind.job || 0} · 게임 ${byKind.game || 0}.` +
      (hasPrice ? ` 아래 단가로 계산한 이 기간의 예상 요금은 <b>${won(cost)}</b> 입니다.` : '') + '</div>' +
      `<div style="display:flex;gap:6px;margin:10px 0">${[7, 30, 90].map((n) => `<button class="chip" data-days="${n}" aria-pressed="${days === n}">최근 ${n}일</button>`).join('')}</div>` +
      '<div class="panel"><h2>날짜별 받은 데이터 양 <span class="note">막대 하나 = 하루</span></h2>' +
      `<div style="display:flex;align-items:flex-end;gap:2px;height:90px">${d.daily.map((x) => `<div title="${x.day} · ${fmtBytes(x.bytes)}" style="flex:1;max-width:28px;height:${Math.max(2, (x.bytes / peak) * 100)}%;background:var(--blue);border-radius:2px 2px 0 0"></div>`).join('') || '<div class="note">아직 기록이 없습니다.</div>'}</div>` +
      (d.daily.length ? `<div class="note" style="display:flex;justify-content:space-between"><span>${d.daily[0].day}</span><span>가장 많은 날 ${fmtBytes(peak)}</span><span>${d.daily.at(-1).day}</span></div>` : '') + '</div>' +
      '<div class="panel" style="margin-top:10px"><h2>대상별 사용량 <span class="note">많이 보낸 순서</span></h2>' +
      (d.targets.length
        ? '<table class="rules"><thead><tr><th>종류</th><th>이름</th><th class="r">받은 양</th><th>비중</th><th class="r">보낸 횟수</th><th class="r">보낸 날 수</th><th class="r">마지막</th></tr></thead><tbody>' +
          d.targets.map((t) => `<tr><td>${KIND[t.kind] || t.kind}</td><td><b>${esc(t.name)}</b></td><td class="r">${fmtBytes(t.bytes)}</td><td><div class="stack" style="width:140px;display:inline-flex;vertical-align:middle"><i style="flex:${Math.max(0.5, (t.bytes / (total || 1)) * 100)};background:var(--blue)"></i><i style="flex:${100 - (t.bytes / (total || 1)) * 100};background:var(--surface-2)"></i></div> ${((t.bytes / (total || 1)) * 100).toFixed(0)}%</td><td class="r">${t.msgs.toLocaleString()}</td><td class="r">${t.days}일</td><td class="r">${t.last}</td></tr>`).join('') + '</tbody></table>'
        : '<div class="empty">아직 기록이 없습니다. 에이전트가 데이터를 보내면 30초 안에 나타납니다.</div>') +
      '<div class="note" style="margin-top:6px">브라우저 모니터링이 보낸 데이터도 들어 있습니다. URL 확인과 정기 작업은 받은 양이 없어 횟수만 셉니다.</div></div>' +
      '<div class="panel usPrice" style="margin-top:10px"><h2>요금 계산 <span class="note">단가를 넣으면 위 사용량으로 예상 요금을 계산합니다 (0 = 계산 안 함)</span></h2>' +
      '<div style="display:flex;gap:14px;flex-wrap:wrap;align-items:flex-end">' +
      [['server', '서버 1대'], ['net', '네트워크 장비 1대'], ['app', '애플리케이션 1개'], ['db', '데이터베이스 1개'], ['mw', '미들웨어 1개'], ['web', '브라우저(사이트) 1개'], ['game', '게임 1개'], ['gb', '데이터 1GB']].map(([k, label]) => `<label class="note">${label}<br><input class="inp" data-price="${k}" type="number" min="0" step="100" value="${p[k] || 0}" style="width:130px" ${admin() ? '' : 'disabled'}> 원</label>`).join('') +
      (admin() ? '<button class="chip" data-saveprice="1">단가 저장</button>' : '<span class="note">보기 전용 계정은 바꿀 수 없습니다</span>') + '<span class="note usMsg"></span></div>' +
      (hasPrice ? `<table class="rules" style="margin-top:10px"><tbody>${[['server', '서버'], ['net', '네트워크 장비'], ['app', '애플리케이션'], ['db', '데이터베이스'], ['mw', '미들웨어'], ['web', '브라우저'], ['game', '게임']].filter(([k]) => p[k] > 0).map(([k, label]) => `<tr><td>${label}</td><td>${byKind[k] || 0}개 × ${won(p[k])}</td><td><b>${won((byKind[k] || 0) * p[k])}</b></td></tr>`).join('')}${p.gb > 0 ? `<tr><td>데이터</td><td>${gb.toFixed(3)} GB × ${won(p.gb)}</td><td><b>${won(gb * p.gb)}</b></td></tr>` : ''}<tr><td><b>합계</b></td><td>최근 ${d.days}일</td><td><b>${won(cost)}</b></td></tr></tbody></table>` : '') + '</div>';
  }

  async function loadAudit() {
    const el = $('auditBox');
    if (!admin()) { el.innerHTML = '<div class="verdict">감사 기록은 관리자만 볼 수 있습니다.</div>'; return; }
    const res = await fetch('/api/audit?' + new URLSearchParams(auditQ)).catch(() => null);
    if (!res || !res.ok || !showing('audit')) return;
    const d = await res.json();
    if (el.contains(document.activeElement) && document.activeElement.classList.contains('auQ')) { el.querySelector('.auList').innerHTML = list(d); return; }
    el.innerHTML =
      '<div class="verdict">누가 언제 로그인했고 무엇을 바꾸거나 실행했는지 남깁니다. 지울 수 없고 6개월 동안 보관합니다. <span class="note">비밀번호 · 키 같은 값은 기록하지 않습니다. 감사 기록 · SQL 값이 든 요청 상세 · 화면 다시 보기는 "본" 사실도 남깁니다.</span></div>' +
      '<div class="auVerify note" style="margin-top:8px">기록이 고쳐지지 않았는지 확인하는 중…</div>' +
      `<div style="display:flex;gap:8px;margin:10px 0;flex-wrap:wrap"><select class="inp auUser"><option value="">모든 사용자</option>${d.users.map((u) => `<option ${auditQ.user === u ? 'selected' : ''}>${esc(u)}</option>`).join('')}</select><input class="inp auQ" type="search" placeholder="찾을 말 (예: 세션 끊기, 로그인 실패)" value="${esc(auditQ.q)}" style="flex:1;min-width:220px"></div>` +
      `<div class="panel auList">${list(d)}</div>` +
      '<div style="margin-top:10px"><a class="btn auCsv" href="#">엑셀용 파일로 내보내기 (CSV)</a> <span class="note">지금 고른 조건 그대로, 최근 2만 줄까지. 내보낸 사실도 감사 기록에 남습니다.</span></div>';
    verifyLine();
  }
  // 위변조 검사 결과를 한 줄로 (결론 먼저)
  async function verifyLine() {
    const v = await fetch('/api/audit-verify').then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const el = document.querySelector('#auditBox .auVerify');
    if (!el || !v) return;
    el.className = 'auVerify';
    el.innerHTML = v.ok
      ? `<span class="st ok">✓ 고쳐진 흔적 없음</span> <span class="note">기록 ${v.checked.toLocaleString()}줄의 지문을 다시 계산해 모두 맞았습니다.${v.unsigned ? ` 지문 기능이 생기기 전의 ${v.unsigned.toLocaleString()}줄은 검사 대상이 아닙니다.` : ''}</span>`
      : `<span class="st critical">✕ 기록이 고쳐졌거나 지워졌습니다</span> <span class="note">${esc(fmtStamp(v.bad.t))} 무렵 (기록 번호 ${v.bad.id}): ${esc(v.bad.why)}</span>`;
  }
  const list = (d) => (d.rows.length
    ? '<table class="rules"><thead><tr><th>언제</th><th>누가</th><th>무엇을</th><th>내용</th><th>어디서</th></tr></thead><tbody>' +
      d.rows.map((r) => `<tr><td style="white-space:nowrap">${fmtStamp(r.t)}</td><td><b>${esc(r.user)}</b> <span class="note">${r.role === 'admin' ? '관리자' : r.role === 'viewer' ? '보기 전용' : ''}</span></td><td>${r.ok ? '' : '<span class="st critical">✕</span> '}${esc(r.action)}</td><td class="mono" style="max-width:520px;word-break:break-all">${esc(r.detail)}</td><td class="note mono">${esc(String(r.ip).replace('::ffff:', '').replace(/^::1$/, '이 PC').replace(/^127\.0\.0\.1$/, '이 PC'))}</td></tr>`).join('') + '</tbody></table>' + (d.rows.length >= 300 ? '<div class="note">최근 300건까지 보여 줍니다. 더 예전 것은 찾을 말로 좁혀 보세요.</div>' : '')
    : '<div class="empty">조건에 맞는 기록이 없습니다.</div>');

  document.addEventListener('click', async (e) => {
    const dbtn = e.target.closest('#usageBox button[data-days]');
    if (dbtn) { days = Number(dbtn.dataset.days); document.activeElement.blur(); return loadUsage(); }
    if (e.target.closest('#usageBox button[data-saveprice]')) {
      const price = {};
      document.querySelectorAll('#usageBox input[data-price]').forEach((i) => { price[i.dataset.price] = Number(i.value) || 0; });
      const r = await postJson('/api/billing', { price });
      document.activeElement.blur();
      await loadUsage();
      const m = document.querySelector('#usageBox .usMsg');
      if (m) m.textContent = r && r.ok ? ' 저장했습니다.' : ' 저장하지 못했습니다.';
    }
  });
  // 내보내기: 지금 고른 조건을 주소에 실어 내려받는다
  document.addEventListener('click', (e) => { const a = e.target.closest('a.auCsv'); if (a) a.href = '/api/audit?' + new URLSearchParams({ format: 'csv', ...auditQ }); }, true);
  document.addEventListener('change', (e) => { if (e.target.classList.contains('auUser')) { auditQ.user = e.target.value; loadAudit(); } });
  let timer;
  document.addEventListener('input', (e) => { if (e.target.classList.contains('auQ')) { clearTimeout(timer); timer = setTimeout(() => { auditQ.q = e.target.value.trim(); loadAudit(); }, 300); } });

  // ---------- 좁은 화면의 대상 목록 서랍 ----------
  document.addEventListener('click', (e) => {
    if (e.target.closest('#navBtn')) return document.body.classList.toggle('nav-open');
    if (e.target.closest('#navShade')) document.body.classList.remove('nav-open');
  });
  // 목록은 누르는 순간(mousedown)에 이동하므로, 닫는 것도 같은 때에 한다
  document.addEventListener('mousedown', (e) => { if (e.target.closest('#side button')) document.body.classList.remove('nav-open'); }, true);

  // ---------- 평소와 비교 (이상 탐지) : 서버 · 애플리케이션의 한눈에 보기 맨 위 한 줄 ----------
  async function loadAnomaly() {
    const kind = showing('app-dash') ? 'app' : showing('server-dash') ? 'server' : '';
    if (!kind) return;
    const el = document.querySelector(`.anomLine[data-kind="${kind}"]`);
    const res = await fetch(`/api/anomaly?kind=${kind}&name=${encodeURIComponent(cur.name)}`).catch(() => null);
    if (!res || !res.ok || !el) return;
    const a = await res.json();
    const f = (v, u) => (v == null ? '–' : u === 'ms' ? fmtMs(v) : `${v.toFixed(u === '%' ? 0 : 1)}${u}`);
    el.innerHTML = a.ready
      ? '<b>평소와 비교</b> <span title="평소 값: 지난 4주의 같은 요일·시간대 기록이 있으면 그것을, 없으면 지난 24시간을 씁니다. 최근 3분이 거기서 크게 벗어나면 기준값 없이도 알립니다">ⓘ</span> <span class="note">' + esc(a.label || '지난 24시간') + ' 기준</span> · ' + a.items.map((i) => `${i.what} 최근 3분 평균 <b>${f(i.now, i.unit)}</b> / 평소 ${f(i.usual, i.unit)} ${i.odd ? '<span class="st warning">! 평소와 다름</span>' : '<span class="st ok">✓</span>'}`).join(' · ')
      : `<b>평소와 비교</b> · 평소 값을 배우는 중입니다 — ${cur.kind === 'app' ? '요청이 들어온 시간이 모두 합쳐 1시간이 되면' : '기록이 1시간 치 쌓이면'} 시작합니다 (지금 ${a.minutes}분)`;
  }
  setInterval(loadAnomaly, 20000);
  let anomKey = '';
  setInterval(() => { const k = pageId() + ':' + cur.name; if (k !== anomKey) { anomKey = k; loadAnomaly(); } }, 400);

  let key = '';
  setInterval(() => {
    const k = showing('usage') ? 'usage' : showing('audit') ? 'audit' : '';
    if (k === key) return;
    key = k;
    if (k === 'usage') loadUsage();
    if (k === 'audit') loadAudit();
  }, 300);
  setInterval(() => { if (showing('usage')) loadUsage(true); if (showing('audit')) loadAudit(); }, 15000);
})();
