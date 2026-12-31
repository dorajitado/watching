// 알림 기록: 문제 하나를 한 줄로 (언제 생겨 언제 풀렸고 얼마나 이어졌나). 시간순 기록과 바꿔 볼 수 있고, 거르기 · CSV · "그때 보기"가 된다.
(() => {
  'use strict';
  const st = { mode: 'inc', state: '', level: '', kind: '', q: '', days: 7, rows: null, more: false, busy: false, open: 0, now: 0 };
  try { st.mode = localStorage.getItem('wEvMode') || 'inc'; } catch { /* 기본 */ }
  const dur = (ms) => fmtDurShort(ms);
  const fmtDurShort = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}초` : s < 3600 ? `${Math.floor(s / 60)}분${s % 60 ? ` ${s % 60}초` : ''}` : s < 86400 ? `${Math.floor(s / 3600)}시간${Math.floor((s % 3600) / 60) ? ` ${Math.floor((s % 3600) / 60)}분` : ''}` : `${Math.floor(s / 86400)}일 ${Math.floor((s % 86400) / 3600)}시간`; };
  const stateOf = (r) => (r.once ? ['', r.once === 2 ? '· 풀린 때 모름' : '· 한 번 있었던 일'] : r.until == null ? ['critical', '✕ 이어지는 중'] : ['ok', '✓ 풀림']);
  function shell() {
    const p = document.querySelector('section[data-page="events"]');
    if (!p || $('incBox')) return !!p;
    const el = document.createElement('div');
    el.innerHTML = `<div class="quick" id="evMode" role="tablist" style="margin-bottom:10px"><button class="chip" data-evmode="inc">문제별로 보기</button><button class="chip" data-evmode="log">시간순 기록</button><span class="note">문제별: 발생부터 해소까지를 한 줄로 · 시간순: 발생과 해소를 일어난 차례대로</span></div>
      <div class="panel" id="incBox"><h2>알림 기록 <span class="note" id="incSum"></span></h2>
        <form class="quick" id="incBar" style="margin-bottom:10px">
          <select class="inp" name="state" aria-label="상태"><option value="">모든 상태</option><option value="open">이어지는 중</option><option value="closed">풀린 것</option></select>
          <select class="inp" name="level" aria-label="등급"><option value="">모든 등급</option><option value="critical">심각</option><option value="serious">경고</option><option value="warning">주의</option></select>
          <select class="inp" name="kind" aria-label="대상 종류"><option value="">모든 대상</option>${KIND_ORDER.map((k) => `<option value="${k}">${KIND[k]}</option>`).join('')}</select>
          <select class="inp" name="days" aria-label="기간"><option value="1">하루</option><option value="7" selected>7일</option><option value="30">30일</option><option value="0">전체</option></select>
          <input class="inp" name="q" type="search" placeholder="대상 · 내용 · 담당자로 찾기" aria-label="알림 기록에서 찾기" style="min-width:200px;flex:1">
          <button class="btn" type="button" id="incCsv">CSV 로 받기</button>
        </form>
        <div id="incRows" style="overflow-x:auto"></div>
        <div style="margin-top:10px"><button class="btn" id="incMore" type="button" hidden>더 옛날 기록 보기</button></div></div>`;
    p.insertBefore(el, $('firingBox').nextSibling);
    $('incBar').addEventListener('submit', (e) => e.preventDefault());
    $('incBar').addEventListener('change', read);
    let t = 0;
    $('incBar').q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(read, 300); });
    return true;
  }
  function read() { const f = $('incBar'); Object.assign(st, { state: f.state.value, level: f.level.value, kind: f.kind.value, days: Number(f.days.value), q: f.q.value.trim(), open: 0 }); st.rows = null; render(); load(); }
  let no = 0;
  async function load(more) {
    const n = ++no, p = new URLSearchParams({ limit: 100 });
    for (const k of ['state', 'level', 'kind', 'q']) if (st[k]) p.set(k, st[k]);
    if (st.days) p.set('from', Date.now() - st.days * 86400000);
    if (more && st.rows && st.rows.length) p.set('before', st.rows.at(-1).id); else if (st.rows && st.rows.length > 100) p.set('limit', Math.min(1000, st.rows.length));
    const r = await fetch('/api/incidents?' + p).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (n !== no || !r) return;
    st.rows = more ? st.rows.concat(r.list) : r.list; st.more = r.more; st.now = r.now;
    render();
  }
  function detail(r) {
    const span = (r.until || Date.now()) - r.t, tg = r.target;
    return `<tr class="incD"><td colspan="7"><dl class="kv" style="grid-template-columns:max-content 1fr">
      <dt>처음 알린 내용</dt><dd>${esc(r.detail || '–')}</dd>
      ${r.until && !r.once ? `<dt>풀릴 때</dt><dd>${esc(r.last || '–')}</dd>` : ''}
      <dt>시각</dt><dd>${fmtWhen(r.t)}${r.until && !r.once ? ` → ${fmtWhen(r.until)} (${dur(span)})` : ''}</dd>
      ${r.muted ? '<dt>전송</dt><dd>점검 중이라 보내지 않았습니다</dd>' : ''}
      ${r.ack ? `<dt>확인</dt><dd>${esc(r.ack.owner || r.ack.by)} · ${fmtWhen(r.ack.at)}${r.ack.note ? ` · ${esc(r.ack.note)}` : ''}</dd>` : ''}</dl>
      ${tg ? `<div class="quick" style="margin-top:8px"><button class="btn primary" type="button" data-incat="${r.id}">그때의 화면 보기</button><button class="btn" type="button" data-inclike="${r.id}">이 대상의 같은 문제만</button><button class="btn aionly" type="button" data-incai="${r.id}">AI로 원인 분석</button></div>` : ''}</td></tr>`;
  }
  function render() {
    if (!showing('events') || !shell()) return;
    const inc = st.mode !== 'log';
    for (const b of document.querySelectorAll('[data-evmode]')) b.setAttribute('aria-pressed', String((b.dataset.evmode === 'inc') === inc));
    $('incBox').hidden = !inc;
    $('events').closest('.panel').hidden = inc;
    if (!inc) return;
    const el = $('incRows'), rows = st.rows;
    if (!rows) { el.innerHTML = '<div class="empty">불러오는 중…</div>'; $('incMore').hidden = true; return; }
    const on = rows.filter((r) => r.until == null).length, done = rows.filter((r) => r.until != null && !r.once), avg = done.length ? done.reduce((s, r) => s + r.until - r.t, 0) / done.length : 0;
    $('incSum').innerHTML = rows.length ? `${rows.length.toLocaleString()}건${st.more ? ' 넘게' : ''} · ${on ? `<b>${on}건은 아직 이어지는 중</b>` : '모두 풀렸거나 한 번 있었던 일'}${done.length ? ` · 풀리는 데 평균 ${dur(avg)}` : ''}` : '';
    $('incMore').hidden = !st.more;
    el.innerHTML = rows.length ? `<div class="mstack"><table class="incT"><thead><tr><th class="fit">발생</th><th class="fit">상태</th><th class="fit">등급</th><th style="width:20%">대상</th><th>내용</th><th class="fit">이어진 시간</th><th class="fit">확인</th></tr></thead><tbody>${rows.map((r) => {
      const [c, t] = stateOf(r), L = LEVEL[r.level] || LEVEL.warning;
      return `<tr class="hit" tabindex="0" data-inc="${r.id}" aria-expanded="${st.open === r.id}"><td class="fit">${fmtWhen(r.t)}</td><td class="fit"><span class="${c ? 'st ' + c : 'note'}">${t}</span></td><td class="fit"><span class="st ${esc(r.level)}">${L[0]} ${L[1]}</span></td><td>${r.target ? `<span class="note">${esc(KIND[r.target.kind] || '')}</span> ${esc(nameOf(r.target))}` : '<span class="note">수집 서버</span>'}</td><td class="incW"><b>${esc(r.title)}</b> <span class="note">${esc(r.detail || '')}</span></td><td class="fit" data-l="이어진 시간">${r.once ? '–' : dur((r.until || Date.now()) - r.t)}</td><td class="fit" data-l="확인">${r.ack ? esc(r.ack.owner || r.ack.by) : '<span class="note">–</span>'}</td></tr>${st.open === r.id ? detail(r) : ''}`;
    }).join('')}</tbody></table></div>` : `<div class="empty">${st.q || st.level || st.kind || st.state ? '조건에 맞는 문제가 없습니다' : '이 기간에 생긴 문제가 없습니다'}</div>`;
  }
  function csv() {
    const q = (v) => { let s = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; }; // 엑셀이 수식으로 읽지 않게
    const d = (t) => (t ? new Date(t).toLocaleString('sv-SE') : '');
    const lines = [['발생', '해소', '이어진 시간(초)', '상태', '등급', '종류', '대상', '제목', '내용', '풀릴 때', '확인한 사람', '메모']].concat((st.rows || []).map((r) => [d(r.t), r.once ? '' : d(r.until), r.once ? '' : Math.round(((r.until || Date.now()) - r.t) / 1000), stateOf(r)[1].slice(2), (LEVEL[r.level] || LEVEL.warning)[1], r.target ? KIND[r.target.kind] : '', r.target ? r.target.name : '수집 서버', r.title, r.detail, r.last, r.ack ? r.ack.owner || r.ack.by : '', r.ack ? r.ack.note : '']));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + lines.map((l) => l.map(q).join(',')).join('\r\n')], { type: 'text/csv' })); a.download = `알림기록-${new Date().toLocaleDateString('sv-SE')}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  document.addEventListener('click', (e) => {
    const m = e.target.closest('[data-evmode]');
    if (m) { st.mode = m.dataset.evmode; try { localStorage.setItem('wEvMode', st.mode); } catch { /* 이번만 */ } render(); if (st.mode === 'log') renderEvents(); return; }
    if (e.target.id === 'incCsv') return csv();
    if (e.target.id === 'incMore') return load(true);
    const at = e.target.closest('[data-incat]'), like = e.target.closest('[data-inclike]'), ai = e.target.closest('[data-incai]'), r0 = (id) => (st.rows || []).find((x) => x.id === Number(id));
    if (at) { const r = r0(at.dataset.incat); setPeriod({ from: r.t - 5 * 60000, to: Math.min(Date.now(), Math.min(r.until || Date.now(), r.t + 6 * 3600000) + 5 * 60000) }, true); return go(r.target.kind, r.target.name); }
    if (ai) { const r = r0(ai.dataset.incai); return window.askAi('이 알림이 왜 켜졌는지 원인을 찾아 줘', { kind: r.target.kind, name: r.target.name, title: `${r.title} · ${r.detail || ''}`.slice(0, 300), from: r.t - 30 * 60000, to: Math.min(Date.now(), Math.min(r.until || Date.now(), r.t + 6 * 3600000) + 10 * 60000) }); }
    if (like) { const r = r0(like.dataset.inclike), f = $('incBar'); f.kind.value = r.target.kind; f.q.value = r.target.name; f.state.value = ''; f.level.value = ''; f.days.value = '30'; return read(); }
    const row = e.target.closest('[data-inc]');
    if (row) { const id = Number(row.dataset.inc); st.open = st.open === id ? 0 : id; render(); }
  });
  document.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches('[data-inc]')) { e.preventDefault(); e.target.click(); } });
  document.addEventListener('page', (e) => { if (e.detail === 'events') { shell(); render(); load(); } });
  setInterval(() => { if (showing('events') && st.mode !== 'log' && !String(getSelection())) load(); }, 5000);

  // ---------- 보낸 기록 (관리자): 알림이 정말 나갔는지, 실패했으면 왜인지 ----------
  async function sent() {
    if (!showing('alerts') || !isAdmin()) return;
    const page = document.querySelector('section[data-page="alerts"]');
    if (!$('sentBox')) { const el = document.createElement('div'); el.className = 'panel'; el.id = 'sentBox'; el.style.marginTop = '10px'; page.appendChild(el); }
    const r = await fetch('/api/send-log?limit=30').then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (!r) return;
    const bad = r.list.filter((x) => !x.ok).length;
    const html = `<h2>보낸 기록 <span class="note">웹훅 · 메일을 정말 보냈는지 · 최근 30건 · 90일 동안 보관</span></h2>` + (r.list.length
      ? `${bad ? `<div class="verdict warning" style="margin-bottom:8px">! 최근 ${r.list.length}건 중 <b>${bad}건</b>을 보내지 못했습니다. 아래 이유를 확인하세요.</div>` : ''}<div class="mstack" style="overflow-x:auto"><table><thead><tr><th class="fit">시각</th><th class="fit">방법</th><th style="width:24%">받는 곳</th><th>내용</th><th style="width:28%">결과</th></tr></thead><tbody>${r.list.map((x) => `<tr><td class="fit">${fmtWhen(x.t)}</td><td class="fit">${x.way === 'mail' ? '메일' : '웹훅'}</td><td title="${esc(x.dest)}">${esc(x.dest)}</td><td title="${esc(x.what)}">${esc(x.what)}</td><td class="incW">${x.ok ? `<span class="st ok">✓ 보냄</span>${x.error ? ` <span class="note">${esc(x.error)}</span>` : ''}` : `<span class="st critical">✕ 실패</span> ${esc(x.error || '')}${x.retry ? ' <span class="note">· 다시 보내는 중</span>' : ''}`}${x.tries > 1 ? ` <span class="note">· ${x.tries}번째 시도</span>` : ''}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="note">아직 보낸 알림이 없습니다. 위의 "알림 전송"에서 받을 곳을 정하면 여기에 결과가 남습니다.</div>');
    if ($('sentBox').dataset.html !== html) { $('sentBox').dataset.html = html; $('sentBox').innerHTML = html; }
  }
  document.addEventListener('page', (e) => { if (e.detail === 'alerts') setTimeout(sent, 100); });
  setInterval(sent, 10000);
})();
