// 애플리케이션의 "배포 비교": 버전이 바뀐 시각을 기준으로 바뀌기 전과 후를 같은 길이로 견준다. 결론을 먼저 말한다.
(() => {
  let pick = '', key = '';
  const dur = (ms) => (ms >= 3600000 ? `${(ms / 3600000).toFixed(ms >= 36000000 ? 0 : 1)}시간` : `${Math.round(ms / 60000)}분`);
  const pct = (a, b) => (a == null || b == null || !b ? null : ((a - b) / b) * 100);
  const diff = (a, b, unit, worseUp = true) => {
    if (a == null || b == null) return '<span class="note">비교할 기록 없음</span>';
    const d = a - b, p = pct(a, b);
    if (Math.abs(d) < (unit === 'ms' ? 5 : 0.05) || (p != null && Math.abs(p) < 5)) return '<span class="note">거의 같음</span>';
    const bad = worseUp ? d > 0 : d < 0;
    return `<span class="st ${bad ? 'warning' : 'ok'}">${d > 0 ? '▲' : '▼'} ${unit === 'ms' ? fmtMs(Math.abs(d)) : Math.abs(d).toFixed(1) + unit}${p != null && isFinite(p) ? ` (${p > 0 ? '+' : ''}${p.toFixed(0)}%)` : ''}</span>`;
  };
  async function load() {
    const el = $('appRelBox'), name = cur.name;
    if (!el || !showing('app-rel')) return;
    const same = still(() => [cur.page, pick]);
    const res = await fetch(`/api/app/${encodeURIComponent(name)}/releases?rel=${encodeURIComponent(pick)}`).catch(() => null);
    const d = res && res.ok ? await res.json() : null;
    if (!d || !same()) return;
    if (!d.list.length) {
      el.innerHTML = '<div class="verdict">아직 버전 정보가 들어오지 않았습니다.</div><div class="panel" style="margin-top:10px"><h2>버전을 알려 주는 방법</h2><div class="note">애플리케이션을 실행할 때 버전을 환경 변수로 주면 됩니다. Node.js 는 주지 않으면 package.json 의 version 을 씁니다. 버전이 바뀐 것이 보이면 그 시각을 기준으로 바뀌기 전과 후를 자동으로 견줍니다.</div><pre class="code" style="margin-top:8px">WATCHING_RELEASE=1.5.0 ./watching/run 평소에 쓰던 실행 명령</pre><div class="note" style="margin-top:6px">윈도우 PowerShell: <span class="mono">$env:WATCHING_RELEASE="1.5.0"; .\\watching\\run 평소에 쓰던 실행 명령</span></div></div>';
      return;
    }
    const c = d.compare;
    let verdict;
    if (!c) verdict = `지금 버전은 <b>${esc(d.list[0].rel)}</b> 입니다. 아직 버전이 바뀐 적이 없어 견줄 것이 없습니다. <span class="note">${fmtStamp(d.list[0].first)}부터 이 버전</span>`;
    else {
      const slow = pct(c.after.avg, c.before.avg), eb = c.before.errRate || 0, ea = c.after.errRate || 0;
      const bad = [];
      if (slow != null && slow >= 20 && c.after.avg - c.before.avg >= 20) bad.push(`평균 응답이 ${slow.toFixed(0)}% 느려졌습니다`);
      if (ea - eb >= 1) bad.push(`에러율이 ${eb.toFixed(1)}% → ${ea.toFixed(1)}% 로 올랐습니다`);
      const good = slow != null && slow <= -20 ? `평균 응답이 ${Math.abs(slow).toFixed(0)}% 빨라졌습니다` : '';
      verdict = (!c.after.reqs || !c.before.reqs ? '<span class="st warning">!</span> 견줄 요청이 부족합니다'
        : bad.length ? `<span class="st critical">✕ ${esc(c.rel)} 배포 뒤 나빠졌습니다</span> — ${bad.join(', ')}`
          : `<span class="st ok">✓ ${esc(c.rel)} 배포 뒤 문제없습니다</span>${good ? ' — ' + good : ' — 응답시간과 에러율이 이전 버전과 비슷합니다'}`) +
        ` <span class="note">${esc(c.prev)} → ${esc(c.rel)} · ${fmtStamp(c.at)}에 바뀜 · 앞뒤 ${dur(c.window)}씩 비교${c.short ? ' · 아직 새 버전이 돈 시간이 짧아 참고용입니다' : ''}</span>`;
    }
    const row = (label, f, unit, worseUp) => `<tr><td>${label}</td><td>${f(c.before)}</td><td><b>${f(c.after)}</b></td><td>${diff(unit === 'ms' ? c.after.avg : unit === '%' ? c.after.errRate : c.after.reqs / (c.window / 1000), unit === 'ms' ? c.before.avg : unit === '%' ? c.before.errRate : c.before.reqs / (c.window / 1000), unit === '%' ? '%p' : unit, worseUp)}</td></tr>`;
    el.innerHTML = `<div class="verdict">${verdict}</div>` +
      `<div style="display:flex;gap:6px;flex-wrap:wrap;margin:10px 0;align-items:center"><span class="note">버전</span>${d.list.map((r, i) => `<button class="chip" data-rel="${esc(r.rel)}" aria-pressed="${c ? r.rel === c.rel : i === 0}" title="${fmtStamp(r.first)} ~ ${fmtStamp(r.last)}" ${i === d.list.length - 1 ? 'disabled' : ''}>${esc(r.rel)}</button>`).join('')}<span class="note">버전을 누르면 그 버전과 바로 앞 버전을 견줍니다</span></div>` +
      (c ? `<div class="panel"><h2>전체 <span class="note">바뀌기 전 ${dur(c.window)} / 바뀐 뒤 ${dur(c.window)}</span></h2><table class="rules"><thead><tr><th></th><th>이전 (${esc(c.prev)})</th><th>새 버전 (${esc(c.rel)})</th><th>달라진 정도</th></tr></thead><tbody>` +
        row('평균 응답시간', (x) => (x.avg == null ? '–' : fmtMs(x.avg)), 'ms', true) +
        row('에러율', (x) => (x.errRate == null ? '–' : x.errRate.toFixed(1) + '%'), '%', true) +
        row('초당 요청', (x) => (x.reqs / (c.window / 1000)).toFixed(1) + '건', '건', false) + '</tbody></table></div>' +
        (c.services
          ? `<div class="panel" style="margin-top:10px"><h2>기능별 <span class="note">느려진 것부터 · ${c.services.length}개</span></h2><table class="rules"><thead><tr><th>기능</th><th>이전 평균</th><th>새 버전 평균</th><th>달라진 정도</th><th>에러 (이전 → 새 버전)</th></tr></thead><tbody>${c.services.map((s) => `<tr><td class="mono">${esc(s.service)}${!s.b ? ' <span class="st ok">새로 생김</span>' : !s.a ? ' <span class="note">호출 없음</span>' : ''}</td><td>${s.b ? fmtMs(s.b.avg) : '–'}</td><td>${s.a ? `<b>${fmtMs(s.a.avg)}</b>` : '–'}</td><td>${s.a && s.b ? diff(s.a.avg, s.b.avg, 'ms') : ''}</td><td>${s.b ? s.b.err : '–'} → ${s.a ? (s.a.err > (s.b ? s.b.err : 0) ? `<span class="st warning">${s.a.err}</span>` : s.a.err) : '–'}</td></tr>`).join('')}</tbody></table></div>`
          : '<div class="note" style="margin-top:10px">기능별 비교는 요청 한 건 한 건이 남아 있는 구간(최근 몇 시간)에서 바뀐 버전만 볼 수 있습니다. 이 버전은 그보다 전에 바뀌어 전체 숫자만 견줍니다.</div>') : '');
  }
  document.addEventListener('click', (e) => { const b = e.target.closest('#appRelBox [data-rel]'); if (b && !b.disabled) { pick = b.dataset.rel; load(); } });
  setInterval(() => {
    if (!showing('app-rel')) { key = ''; return; }
    const k = cur.name;
    if (k !== key) { key = k; pick = ''; $('appRelBox').innerHTML = '<div class="empty">불러오는 중…</div>'; load(); }
  }, 300);
  setInterval(load, 15000);
})();
