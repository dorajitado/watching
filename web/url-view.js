// URL · 포트: 응답시간이 어느 단계에 들었는지 나누어 보여 주고, 고른 기간의 확인 기록과 끊겼던 때를 찾게 한다.
(() => {
  'use strict';
  const PH = [['주소 찾기', 'DNS · 이름을 서버 주소로 바꾸는 시간', 3], ['연결', 'TCP · 서버와 연결을 맺는 시간. 거리와 네트워크 상태에 달려 있습니다', 2], ['보안 연결', 'TLS · https 의 암호화를 맺는 시간', 4], ['첫 응답 기다림', '서버가 요청을 처리하는 시간. 이것이 길면 프로그램이나 DB 가 느린 것입니다', 0], ['내용 받기', '내용을 내려받는 시간. 이것이 길면 내용이 크거나 회선이 느린 것입니다', 1]];
  const KEY = ['dns', 'conn', 'tls', 'wait', 'recv'];
  const isTcp = (u) => /^tcp:/i.test(u.url || '');
  const used = (u) => PH.map((p, i) => [p, i]).filter(([, i]) => (isTcp(u) ? i < 2 : i !== 2 || /^https:/i.test(u.url || '')));
  const parts = () => used(U()).map(([[label, , c], i]) => ({ label, color: C.series[c], live: (x) => (x.ph && x.ok ? x.ph[i] : null), hist: (r) => r[KEY[i]] }));
  const st = { key: '', rows: null, bad: false, more: false };
  const bar = (ph, u) => { const all = ph.reduce((a, b) => a + b, 0) || 1; return `<span class="uph" title="${used(u).map(([[n], i]) => `${n} ${fmtMs(ph[i])}`).join(' · ')}">${used(u).map(([[, , c], i]) => (ph[i] / all > 0.004 ? `<i style="flex:${ph[i]};background:var(--s${c + 1})"></i>` : '')).join('')}</span>`; };

  // 어디에 시간이 들었나: 최근(또는 고른 기간) 평균
  function where(u) {
    const rows = RANGE ? (histRows('url') || []).filter((r) => r.wait != null || r.conn != null).map((r) => KEY.map((k) => r[k] || 0)) : u.checks.filter((x) => x.ok && x.ph).slice(-20).map((x) => x.ph);
    if (!rows.length) return '<div class="note">단계별 시간은 다음 확인부터 나옵니다.</div>';
    const avg = KEY.map((_, i) => rows.reduce((s, r) => s + (r[i] || 0), 0) / rows.length), all = avg.reduce((a, b) => a + b, 0) || 1;
    const list = used(u), top = list.reduce((a, b) => (avg[b[1]] > avg[a[1]] ? b : a));
    return `<div style="margin-bottom:8px"><b>${top[0][0]}</b>에 가장 오래 걸립니다 (${fmtMs(avg[top[1]])}, ${((avg[top[1]] / all) * 100).toFixed(0)}%). <span class="note">${top[0][1].split(' · ').pop()}</span></div><div class="stack big">${list.map(([[n, , c], i]) => (avg[i] > 0 ? `<i style="flex:${avg[i]};background:var(--s${c + 1})" title="${n} ${fmtMs(avg[i])}"></i>` : '')).join('')}</div>
      <div class="parts">${list.map(([[n, help, c], i]) => `<i class="sw" style="background:var(--s${c + 1})"></i><span data-help="${esc(help)}">${n}</span><span class="n">${fmtMs(avg[i])}</span><span class="n note">${((avg[i] / all) * 100).toFixed(0)}%</span>`).join('')}</div>`;
  }
  const row = (x, u) => `<tr><td class="fit">${RANGE ? fmtWhen(x.t) : fmtTime(x.t)}</td><td class="fit">${x.ok ? (x.slow ? '<span class="st serious">▲ 느림</span>' : '<span class="st ok">✓ 정상</span>') : '<span class="st critical">✕ 실패</span>'}</td>${isTcp(u) ? '' : `<td class="num">${x.status || '–'}</td>`}<td class="num">${fmtMs(x.ms)}</td><td style="width:26%">${x.ph ? bar(x.ph, u) : '<span class="note">–</span>'}</td><td class="incW">${x.ok ? (x.hops ? `<span class="note">${x.hops}번 넘어가 ${esc(x.to || '')}</span>` : '') : esc(x.error || '')}</td></tr>`;
  async function load(more) {
    const p = periodRange(), key = `${cur.name}|${p.from}|${p.to}|${st.bad}`;
    if (!more && st.key === key) return;
    if (!more) { st.key = key; st.rows = null; }
    const q = new URLSearchParams({ name: cur.name, from: p.from, to: more && st.rows && st.rows.length ? st.rows.at(-1).t - 1 : p.to, bad: st.bad ? 1 : 0 });
    const r = await fetch('/api/url-checks?' + q).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (st.key !== key || !r) return;
    st.rows = more ? (st.rows || []).concat(r.list) : r.list; st.more = r.more;
    draw();
  }
  function periodRange() { return FIXED ? { from: FIXED.from, to: FIXED.to } : { from: Math.floor((Date.now() - (RANGE || 600000)) / 60000) * 60000, to: Math.ceil(Date.now() / 60000) * 60000 }; }
  function draw() {
    const u = U();
    $('uWhere').innerHTML = where(u);
    const live = !RANGE, rows = live ? [...u.checks].reverse().filter((x) => !st.bad || !x.ok || x.slow).slice(0, 100) : st.rows;
    if (!live) load();
    $('uChecksNote').textContent = live ? '최근 순' : `${periodText()} · 최근 순`;
    $('uMore').hidden = live || !st.more;
    $('uChecks').innerHTML = !rows ? '<div class="empty">불러오는 중…</div>' : rows.length
      ? `<table><thead><tr><th class="fit">시각</th><th class="fit">상태</th>${isTcp(u) ? '' : '<th class="num">HTTP</th>'}<th class="num">응답시간</th><th>단계</th><th>오류</th></tr></thead><tbody>${rows.map((x) => row(x, u)).join('')}</tbody></table>`
      : `<div class="empty">${st.bad ? '실패하거나 느렸던 확인이 없습니다' : '이 기간의 확인 기록이 없습니다'}</div>`;
  }
  document.addEventListener('change', (e) => { if (e.target.id === 'uBad') { st.bad = e.target.checked; st.key = ''; draw(); } });
  document.addEventListener('click', async (e) => {
    if (e.target.id === 'uMore') return load(true);
    if (e.target.id !== 'uPause' || cur.kind !== 'url') return;
    const u = U(), off = !u.off;
    if (off && !(await askConfirm('다시 시작할 때까지 이 주소를 열어 보지 않고, 알림도 보내지 않습니다.', { title: `"${cur.name}" 확인을 멈출까요?`, ok: '멈추기' }))) return;
    const r = await postJson('/api/urls', { name: cur.name, off, edit: true });
    if (!r.ok) return tell(r.error || '저장하지 못했습니다');
    u.off = off; renderUrl(); renderSide(); renderHead();
  });
  window.urlView = { parts, draw };
})();
