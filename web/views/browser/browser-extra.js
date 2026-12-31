// 브라우저 모니터링의 나머지 화면: 이동 경로(퍼널 · 이탈), 배포 버전 비교, 설정(허용할 사이트 주소 · 소스맵 · 화면 다시 보기)
// 그리고 소스맵으로 푼 에러 위치를 그리는 origView.
(function () {
  'use strict';
  const { rk, fact, barOf, api, query, period, dur, openVisit } = window.WV;
  const style = document.createElement('style');
  style.textContent = `
  .smhead { margin: 2px 0 6px; }
  pre.smcode { margin: 4px 0 8px; padding: 6px 0; background: var(--surface-2); border-radius: 6px; font: 12px/1.6 ui-monospace, Consolas, monospace; overflow: auto; }
  pre.smcode div { padding: 0 10px 0 0; white-space: pre; }
  pre.smcode .ln { display: inline-block; width: 44px; padding-right: 10px; text-align: right; opacity: .5; user-select: none; }
  pre.smcode .hit { background: rgba(220,60,61,.22); box-shadow: inset 3px 0 0 var(--crit); }
  .smf { display: flex; gap: 10px; align-items: baseline; padding: 3px 0; font-size: 12.5px; }
  .smf .n { flex: none; width: 18px; opacity: .5; text-align: right; }
  .fstep { padding: 10px 0; border-bottom: 1px solid var(--line, #2c2c2c); }
  .fstep:last-child { border-bottom: 0; }
  .fstep .fh { display: flex; gap: 10px; align-items: baseline; margin-bottom: 6px; }
  .fstep .fh b { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fstep .fh .v { margin-left: auto; flex: none; font-size: 18px; font-weight: 600; }
  .fstep .fd { margin-top: 6px; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .wset textarea, .wset input[type=text] { width: 100%; box-sizing: border-box; }
  .wset textarea { min-height: 84px; font: 12.5px/1.5 ui-monospace, Consolas, monospace; }
  .wset .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 8px 0; }
  .wset .row > input[type=text] { flex: 1; min-width: 180px; width: auto; }
  .up { color: var(--crit); } .down { color: var(--good); }`;
  document.head.appendChild(style);

  const bytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + 'MB' : n >= 1024 ? Math.round(n / 1024) + 'KB' : (n || 0) + 'B');
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
  const isAdmin = () => typeof ME !== 'undefined' && ME && ME.role === 'admin';

  // ---------- 소스맵으로 푼 에러 위치 ----------
  function origView(o, raw) {
    const top = o.frames.find((f) => f.o);
    const code = (o.frames.find((f) => f.code) || {}).code;
    const fnName = (f) => f.ofn || (f.fn && f.fn.length > 2 ? f.fn : '');
    return (
      `<div class="smhead"><span class="st ok">✓ 원래 코드 기준</span> 난 곳: <b class="mono">${esc(top.o.file)}</b> <b>${top.o.line}번째 줄</b>${fnName(top) ? ` · 함수 <b class="mono">${esc(fnName(top))}</b>` : ''}` +
      `${o.exact ? '' : ' <span class="st warning">배포 버전이 꼭 맞는 소스맵이 없어 가장 최근 것으로 풀었습니다 — 줄이 어긋날 수 있습니다</span>'}</div>` +
      (code ? `<pre class="smcode">${code.map(([n, text, hit]) => `<div class="${hit ? 'hit' : ''}"><span class="ln">${n}</span>${esc(text)}</div>`).join('')}</pre>` : '<div class="note">이 소스맵에는 원본 코드가 들어 있지 않아 줄 번호만 보여 줍니다.</div>') +
      `<div class="note">어디를 거쳐 왔나 <span class="note">위가 에러가 난 곳, 아래로 갈수록 그것을 부른 쪽</span></div>` +
      o.frames.map((f, i) => (f.o
        ? `<div class="smf"><span class="n">${i + 1}</span><b class="mono">${esc(fnName(f) || '(이름 없는 함수)')}</b><span class="mono">${esc(f.o.file)}:${f.o.line}</span></div>`
        : `<div class="smf note"><span class="n">${i + 1}</span><span class="mono">${esc(f.fn || '(이름 없음)')}</span><span class="mono">${esc(f.file)}:${f.line}:${f.col}</span></div>`)).join('') +
      (raw ? `<details class="more"><summary>압축된 상태의 스택 보기</summary><pre class="sqlfull" style="margin:6px 0 0">${esc(raw)}</pre></details>` : '')
    );
  }
  // 압축된 코드로 보이는데 소스맵이 없을 때의 안내
  const mapHint = (stack) => (/\.min\.js|:\d+:\d{3,}\)?\s*$/m.test(String(stack)) ? `<div class="note">압축된 코드라 줄 번호만으로는 찾기 어렵습니다. <button class="chip" type="button" data-wgo="settings">설정에서 소스맵 올리기 →</button> 를 하면 원래 파일 · 줄 · 코드로 보여 줍니다.</div>` : '');

  const X = { forName: '', paths: null, rels: null, set: null, shown: '', editing: false, funnel: '' };
  const PAGES = ['web-paths', 'web-releases', 'web-settings'];
  const which = () => PAGES.find((p) => showing(p)) || '';

  async function loadWebExtra(force) {
    const page = which(), name = cur.name, same = still(() => [cur.page, X.funnel]);
    if (!page) return;
    if (page === 'web-paths') {
      if (!force && (X.editing || document.querySelector('.page.on .rk[open]'))) return;
      const res = await api(`paths?${query()}&funnel=${encodeURIComponent(X.funnel)}`);
      if (res && same()) { X.paths = res; X.forName = name; renderPaths(); }
    } else if (page === 'web-releases') {
      const res = await api(`releases?${query()}`);
      if (res && same()) { X.rels = res; X.forName = name; renderRels(); }
    } else if (force) {
      const res = await api('settings');
      if (res && cur.name === name) { X.set = res; X.forName = name; renderSettings(true); }
    }
  }
  // 이 파일이 맡은 화면이면 true
  function renderWebExtra() {
    const page = which();
    if (!page) { X.shown = ''; return false; }
    const key = cur.name + '/' + page;
    if (X.shown !== key) {
      X.shown = key; X.editing = false;
      if (X.forName !== cur.name) { X.paths = X.rels = X.set = null; X.funnel = ''; }
      if (page === 'web-paths') renderPaths(); else if (page === 'web-releases') renderRels(); else renderSettings(false);
      loadWebExtra(true);
    }
    return true;
  }

  // ---------- 이동 경로 · 이탈 ----------
  const STEP = { page: '화면', custom: '기록', click: '누름' };
  const stepText = (s) => (s.k === 'page' ? s.v : `${STEP[s.k]}: ${s.v}`);
  const parseSteps = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = /^(기록|누름|화면)\s*[:：]\s*(.+)$/.exec(l);
    return m ? { k: m[1] === '기록' ? 'custom' : m[1] === '누름' ? 'click' : 'page', v: m[2].trim() } : { k: 'page', v: l };
  });
  function renderPaths() {
    const d = X.paths;
    $('wFunnelForm').hidden = !X.editing;
    $('wFunnelEdit').hidden = X.editing || !isAdmin();
    if (!d) { $('wPathVerdict').innerHTML = ''; $('wFunnel').innerHTML = $('wExits').innerHTML = '<div class="empty">불러오는 중…</div>'; return; }
    const st = d.steps, first = st.length ? st[0].count : 0, last = st.length ? st[st.length - 1].count : 0;
    // 가장 많이 빠진 구간
    let worst = -1, worstLoss = 0;
    st.forEach((s, i) => { if (i > 0 && st[i - 1].count - s.count > worstLoss) { worstLoss = st[i - 1].count - s.count; worst = i; } });
    $('wPathVerdict').innerHTML = !d.sessions
      ? `${period()} 동안 방문이 없습니다.`
      : !st.length
        ? `${period()} 동안 방문 <b>${d.sessions}곳</b>이 있었습니다. 단계를 정하면 어디서 빠져나가는지 볼 수 있습니다.`
        : `${period()} 동안 방문 <b>${d.sessions}곳</b> 중 <b>${first}곳</b>이 첫 단계(<span class="mono">${esc(stepText(st[0]))}</span>)에 들어왔고, 마지막 단계까지 <b>${last}곳 (${pct(last, first)}%)</b>이 갔습니다.` +
          (worst > 0 ? ` 가장 많이 빠진 곳은 <b>${worst}단계 → ${worst + 1}단계</b>로, ${st[worst - 1].count}곳 중 <b>${worstLoss}곳 (${pct(worstLoss, st[worst - 1].count)}%)</b>이 다음으로 가지 않았습니다.` : '') +
          ` 화면 하나만 보고 나간 방문은 ${d.single}곳 (${pct(d.single, d.sessions)}%)입니다.`;
    // 저장해 둔 이동 경로가 여러 개면 고르는 줄을 보여 준다 (결제 흐름 · 가입 흐름처럼 따로 볼 수 있다)
    let pick = $('wFunnelPick');
    if (!pick) { pick = document.createElement('div'); pick.id = 'wFunnelPick'; pick.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:10px 0'; $('wPathVerdict').after(pick); }
    const fl = d.funnels || [];
    pick.innerHTML = (fl.length ? '<span class="note">이동 경로</span>' + fl.map((n) => `<button class="chip" type="button" data-funnel="${esc(n)}" aria-pressed="${n === d.funnel}">${esc(n)}</button>`).join('') : '') + (isAdmin() ? `<button class="chip" type="button" data-funnel-new title="결제 흐름 · 가입 흐름처럼 보고 싶은 순서를 하나 더 만듭니다">＋ 이동 경로 추가</button>${fl.length ? `<button class="chip" type="button" data-funnel-del title="지금 보고 있는 이동 경로를 지웁니다">"${esc(d.funnel)}" 지우기</button>` : ''}` : '');
    $('wFunnelNote').textContent = d.auto ? '단계를 정하지 않아, 가장 많이 지나간 순서를 자동으로 골랐습니다' : '정해 둔 단계 · 앞 단계를 거친 방문만 다음 단계로 셉니다';
    $('wFunnel').innerHTML = st.length
      ? st.map((s, i) => {
          const prev = i ? st[i - 1].count : s.count, next = st[i + 1];
          const lost = next ? s.count - next.count : 0;
          return (
            `<div class="fstep"><div class="fh"><span class="note">${i + 1}단계</span><b class="mono" title="${esc(stepText(s))}">${esc(stepText(s))}</b><span class="note">${STEP[s.k]}${i ? ` · 앞 단계의 ${pct(s.count, prev)}%가 넘어옴${s.gap ? ` · 평균 ${dur(s.gap)} 걸림` : ''}` : ''}</span><span class="v">${s.count}곳 <span class="note">${pct(s.count, first)}%</span></span></div>` +
            barOf(first ? s.count / first : 0, C.blue) +
            (next ? `<div class="fd"><span class="${lost ? 'st warning' : 'note'}">${lost ? `▼ ${lost}곳 (${pct(lost, s.count)}%)이 다음 단계로 가지 않음` : '모두 다음 단계로 감'}</span>${(next.dropped || []).length ? `<span class="note">여기서 멈춘 방문:</span>${next.dropped.map((sid, n) => `<button class="chip" type="button" data-sid="${esc(sid)}">방문 ${n + 1} →</button>`).join('')}` : ''}</div>` : '') +
            `</div>`
          );
        }).join('')
      : '<div class="empty">아직 지나간 화면이 없습니다</div>';
    if (!X.editing) {
      $('wFunnelText').value = (d.saved.length ? d.saved : st).map(stepText).join('\n');
      const hint = (title, list, prefix) => (list.length ? `<div class="note" style="margin-top:6px">${title}: ${list.map(([v]) => `<button class="chip" type="button" data-add="${esc(prefix + v)}">${esc(v)}</button>`).join(' ')}</div>` : '');
      $('wFunnelHints').innerHTML = hint('많이 본 화면', d.pages.slice(0, 10).map((p) => [p.page]), '') + hint('남긴 기록 (Watching.event)', d.customs, '기록: ') + hint('많이 누른 것', d.clicks, '누름: ');
    }
    const maxViews = Math.max(1, ...d.pages.map((p) => p.views));
    const byExit = d.pages.slice().sort((a, b) => b.exits / b.views - a.exits / a.views || b.views - a.views);
    $('wExits').innerHTML = byExit.length
      ? byExit.map((p, i) => {
          const rate = pct(p.exits, p.views);
          const body = `<div class="facts">${fact('본 횟수', p.views + '번') + fact('여기로 들어옴', p.entries + '번') + fact('여기서 방문이 끝남', p.exits + '번') + fact('다른 화면으로 감', p.views - p.exits + '번')}</div>` +
            `<div class="note">다음에 간 화면: ${p.next.length ? p.next.map(([n, c]) => `<span class="mono">${esc(n)}</span> ${c}번`).join(' · ') : '없음 (모두 여기서 끝남)'}</div>`;
          return rk(p.page, i + 1, `<span class="mono">${esc(p.page)}</span>`, barOf(p.exits / p.views, rate >= 60 ? C.orange : C.blue), `${p.views}번 봄 · 그중 ${p.exits}번은 여기가 마지막 화면 · 여기로 들어온 방문 ${p.entries}번`, rate + '%', '여기서 나감', body, true);
        }).join('') + (d.capped ? '<div class="note">기록이 많아 앞부분만 계산했습니다. 기간을 줄이면 정확해집니다.</div>' : '')
      : '<div class="empty">아직 지나간 화면이 없습니다</div>';
    void maxViews;
  }
  $('wFunnelEdit').addEventListener('click', () => { X.editing = true; renderPaths(); $('wFunnelText').focus(); });
  $('wFunnelCancel').addEventListener('click', () => { X.editing = false; $('wFunnelMsg').textContent = ''; X.funnel = (X.paths && X.paths.funnel) || ''; renderPaths(); });
  $('wFunnelHints').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-add]');
    if (!b) return;
    const t = $('wFunnelText');
    t.value = (t.value.trim() ? t.value.trim() + '\n' : '') + b.dataset.add;
  });
  const saveFunnel = async (steps) => {
    const res = await postJson('/api/web-funnel', { app: cur.name, steps, name: X.funnel || (X.paths && X.paths.funnel) || '기본' });
    if (res && res.error) { $('wFunnelMsg').textContent = '✕ ' + res.error; return; }
    $('wFunnelMsg').textContent = '';
    X.editing = false;
    loadWebExtra(true);
  };
  $('wFunnelForm').addEventListener('submit', (e) => { e.preventDefault(); saveFunnel(parseSteps($('wFunnelText').value)); });
  $('wFunnelAuto').addEventListener('click', () => saveFunnel([]));
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('#wFunnelPick button');
    if (!b) return;
    if (b.dataset.funnel) { X.funnel = b.dataset.funnel; X.editing = false; return loadWebExtra(true); }
    if (b.hasAttribute('data-funnel-new')) {
      const nm = await askConfirm('이동 경로를 하나 더 만듭니다. 이름을 정한 뒤 단계를 적어 저장하세요.', { title: '이동 경로 추가', ok: '다음', input: { label: '이름 (예: 결제 흐름)', value: '', max: 30 } });
      if (!nm) return;
      X.funnel = String(nm).trim(); X.editing = true; renderPaths(); $('wFunnelText').value = ''; $('wFunnelText').focus();
      return;
    }
    if (b.hasAttribute('data-funnel-del')) {
      const nm = X.paths && X.paths.funnel;
      if (!nm || !(await askConfirm(`"${nm}" 이동 경로를 지울까요?\n정해 둔 단계만 지워지고, 수집된 방문 기록은 그대로 남습니다.`, { title: '이동 경로 지우기', ok: '지우기', danger: true }))) return;
      X.funnel = nm; await saveFunnel([]); X.funnel = '';
      loadWebExtra(true);
    }
  });
  $('wFunnel').addEventListener('click', (e) => { const b = e.target.closest('button[data-sid]'); if (b) openVisit(b.dataset.sid); });

  // ---------- 배포 버전별 비교 ----------
  // 앞 버전과의 차이: worse = 값이 커지면 나쁜 것
  const delta = (now, before, fmt, min) => {
    if (before == null || !isFinite(before) || Math.abs(now - before) < min) return '';
    const up = now > before;
    return ` <span class="${up ? 'up' : 'down'}">${up ? '▲' : '▼'} ${fmt(Math.abs(now - before))}</span>`;
  };
  function renderRels() {
    const d = X.rels;
    if (!d) { $('wRelVerdict').innerHTML = ''; $('wRels').innerHTML = '<div class="empty">불러오는 중…</div>'; return; }
    const rows = d.rows.map((r, i) => ({ ...r, prev: i && r.rel && d.rows[i - 1].rel ? d.rows[i - 1] : null, errRate: r.sessions ? (r.errSessions / r.sessions) * 100 : 0, failRate: r.calls ? (r.ajaxFail / r.calls) * 100 : 0 }));
    const named = rows.filter((r) => r.rel);
    const newest = named[named.length - 1] || rows[rows.length - 1];
    const p1 = (v) => v.toFixed(v < 10 ? 1 : 0) + '%p';
    if (!rows.length) $('wRelVerdict').innerHTML = `${period()} 동안 방문이 없습니다.`;
    else if (!named.length) $('wRelVerdict').innerHTML = `배포 버전이 표시된 방문이 없습니다. 사이트의 스크립트 태그에 <span class="mono">data-release="1.4.2"</span> 처럼 버전을 넣으면, 배포할 때마다 무엇이 달라졌는지 여기서 비교합니다.`;
    else if (!newest.prev) $('wRelVerdict').innerHTML = `${period()} 동안 보인 버전은 <b>${esc(newest.rel || '(버전 표시 없음)')}</b> 하나입니다. 다음 배포가 나오면 앞 버전과 비교합니다.`;
    else {
      const b = newest.prev;
      const worse = newest.errRate - (b.sessions ? (b.errSessions / b.sessions) * 100 : 0);
      const fresh = newest.kinds.filter((k) => k[2]);
      $('wRelVerdict').innerHTML =
        `가장 최근 버전 <b>${esc(newest.rel || '(버전 표시 없음)')}</b>은 앞 버전 <b>${esc(b.rel || '(버전 표시 없음)')}</b>에 비해, 에러를 겪은 방문이 <b>${pct(b.errSessions, b.sessions)}% → ${Math.round(newest.errRate)}%</b>로 ` +
        (Math.abs(worse) < 1 ? '거의 같습니다.' : worse > 0 ? `<span class="st critical">늘었습니다</span>.` : `<span class="st ok">줄었습니다</span>.`) +
        (newest.loads && b.loads ? (Math.abs(newest.load - b.load) < 30 ? ' 로딩 속도는 거의 같습니다.' : ` 로딩은 ${fmtMs(b.load)} → <b>${fmtMs(newest.load)}</b>로 ${newest.load > b.load ? '느려졌습니다' : '빨라졌습니다'}.`) : '') +
        (fresh.length ? ` 앞 버전에 없던 에러가 <b>${fresh.length}가지</b> 새로 생겼습니다: <span class="mono">${esc(fresh[0][0])}</span>${fresh.length > 1 ? ' 외' : ''}.` : ' 새로 생긴 에러 종류는 없습니다.');
    }
    const top = Math.max(1, ...rows.map((r) => r.errRate));
    // 펼쳐 둔 줄은 새 값으로 다시 그려도 펼친 채로 둔다. 처음에는 가장 최근 버전을 펼친다
    const was = X.relsFor === cur.name ? new Set([...$('wRels').querySelectorAll('.rk[open]')].map((x) => x.dataset.k)) : null;
    X.relsFor = cur.name;
    $('wRels').innerHTML = rows.length
      ? rows.slice().reverse().map((r, i) => {
          const b = r.prev, bRate = b && b.sessions ? (b.errSessions / b.sessions) * 100 : null, bFail = b && b.calls ? (b.ajaxFail / b.calls) * 100 : null;
          const body =
            `<div class="facts">` +
            fact('방문', r.sessions + '곳') + fact('화면을 연 횟수', r.pv + '번') +
            fact('에러를 겪은 방문', `${Math.round(r.errRate)}%${delta(r.errRate, bRate, p1, 1)}`) +
            fact('화면 에러', `${r.errors}건`) +
            fact('로딩 평균', r.loads ? `${fmtMs(r.load)}${delta(r.load, b && b.loads ? b.load : null, fmtMs, 30)}` : '–') +
            fact('큰 내용이 보일 때까지', r.lcp ? `${fmtMs(r.lcp)}${delta(r.lcp, b && b.lcp ? b.lcp : null, fmtMs, 30)}` : '–') +
            fact('서버 호출 평균', r.calls ? `${fmtMs(r.ajax)}${delta(r.ajax, b && b.calls ? b.ajax : null, fmtMs, 20)}` : '–') +
            fact('서버 호출 실패', r.calls ? `${r.failRate.toFixed(1)}%${delta(r.failRate, bFail, p1, 1)}` : '–') +
            `</div>` +
            (!r.rel ? '<div class="note">스크립트 태그에 data-release 가 없는 방문입니다. 버전끼리의 비교에서는 뺐습니다.</div>' : b ? `<div class="note">▲▼ 는 앞 버전 <span class="mono">${esc(b.rel || '(버전 표시 없음)')}</span> 과의 차이입니다. 빨간색은 나빠진 것, 초록색은 좋아진 것입니다.</div>` : '<div class="note">이 기간에서 가장 먼저 보인 버전이라 비교할 앞 버전이 없습니다.</div>') +
            (r.kinds.length ? `<div><div class="note" style="margin-bottom:4px">이 버전에서 난 에러</div>${r.kinds.map(([m, n, fresh]) => `<div class="smf"><span class="n">${n}</span><span class="mono" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(m)}</span>${fresh ? '<span class="st critical">앞 버전에 없던 에러</span>' : ''}</div>`).join('')}</div>` : '<div class="note">이 버전에서는 화면 에러가 없었습니다.</div>');
          const freshN = r.kinds.filter((k) => k[2]).length;
          return rk(r.rel || '-', i + 1, `<span class="mono">${esc(r.rel || '(버전 표시 없음)')}</span>${r === newest && named.length > 1 ? ' <span class="note">가장 최근</span>' : ''}`, barOf(r.errRate / top, r.errRate >= 10 ? C.crit : C.blue),
            `방문 ${r.sessions}곳 · 처음 보인 때 ${fmtStamp(r.first)} · 마지막 ${fmtStamp(r.last)}${freshN ? ` · <span class="st critical">새 에러 ${freshN}가지</span>` : ''}`, Math.round(r.errRate) + '%', '에러를 겪은 방문', body, false);
        }).join('')
      : '<div class="empty">이 기간에 방문이 없습니다</div>';
    const newestRow = $('wRels').querySelector('.rk');
    if (was) $('wRels').querySelectorAll('.rk').forEach((x) => { x.open = was.has(x.dataset.k); });
    else if (newestRow) newestRow.open = true;
  }

  // ---------- 설정 ----------
  function renderSettings(fill) {
    const d = X.set, admin = isAdmin();
    document.querySelectorAll('[data-page="web-settings"] textarea, [data-page="web-settings"] input, [data-page="web-settings"] .btn.primary').forEach((el) => { el.disabled = !admin; });
    $('wSetNote').hidden = admin;
    if (!d) { $('wTraffic').innerHTML = $('wMaps').innerHTML = '<div class="empty">불러오는 중…</div>'; return; }
    if (fill) $('wOrigins').value = d.origins.join('\n');
    const limited = d.limited == null ? d.origins.length > 0 : d.limited;
    const row = (t, bad) => `<tr><td class="mono">${esc(t.origin)}</td><td class="fit">${bad ? (d.origins.includes(t.origin) ? '<span class="note">전에 거부됨 (지금은 허용)</span>' : '<span class="st critical">✕ 거부됨</span>') : '<span class="st ok">✓ 받는 중</span>'}</td><td class="num">${t.n}번</td><td class="fit">${fmtStamp(t.last)}</td><td class="fit">${admin && (bad || !limited) && /^https?:/.test(t.origin) && !d.origins.includes(t.origin) ? `<button class="chip" type="button" data-allow="${esc(t.origin)}">허용 목록에 추가</button>` : ''}</td></tr>`;
    const all = [...d.traffic.rejected.map((t) => row(t, true)), ...d.traffic.seen.map((t) => row(t, false))];
    const g = d.geo || {};
    $('wGeoState').innerHTML = g.loaded
      ? `<span class="st ok">✓ 사용 중</span> ${g.kind === 'city' ? '나라와 도시' : '나라'}까지 구분합니다. <span class="note">주소 구간 ${Number(g.rows).toLocaleString()}개 · ${g.at ? fmtStamp(g.at) + '에 받음' : esc(g.file)}${g.at && Date.now() - g.at > 45 * 86400000 ? ' · 받은 지 45일이 넘었습니다. 다시 받으면 더 정확합니다' : ''}</span>${g.proxy ? '' : '<div class="note" style="margin-top:4px">수집 서버 앞에 프록시나 로드밸런서가 있으면 모든 방문이 같은 지역으로 나옵니다. 그럴 때는 수집 서버를 <span class="mono">WATCHING_TRUST_PROXY=1</span> 로 켜야 합니다.</div>'}`
      : `<span class="st warning">꺼짐</span> 지역 데이터가 없어 방문의 접속 지역이 "알 수 없음"(내부망은 "내부망")으로 남습니다. 아래 버튼으로 받으면 그 뒤에 온 방문부터 나라가 기록됩니다.${g.error ? `<div class="note" style="margin-top:4px">읽지 못한 파일: ${esc(g.error)}</div>` : ''}`;
    $('wGeoGet').textContent = g.loaded ? '지역 데이터 다시 받기' : '지역 데이터 받기';
    $('wOriginState').innerHTML = limited
      ? `<span class="st ok">✓ 제한 중</span> ${d.partial ? '관리자가 정한 주소에서' : `목록에 있는 <b>${d.origins.length}곳</b>에서`} 보낸 데이터만 받습니다.`
      : `<span class="st warning">제한 없음</span> 지금은 브라우저 키만 맞으면 어느 사이트에서 보내도 받습니다.`;
    $('wTraffic').innerHTML = all.length
      ? `<div class="note" style="margin-bottom:4px">수집 서버가 켜진 뒤로 데이터를 보낸 주소</div><table><thead><tr><th>보낸 사이트 주소</th><th>상태</th><th class="num">횟수</th><th>마지막</th><th></th></tr></thead><tbody>${all.join('')}</tbody></table>`
      : '<div class="note">수집 서버가 켜진 뒤로 아직 브라우저에서 온 데이터가 없습니다.</div>';
    $('wMaps').innerHTML = d.maps.length
      ? `<table><thead><tr><th>압축된 스크립트</th><th>배포 버전</th><th class="num">원본 파일</th><th>원본 코드</th><th class="num">크기</th><th>올린 때</th><th></th></tr></thead><tbody>${d.maps.map((m) => `<tr><td class="mono">${esc(m.file)}</td><td class="mono">${esc(m.rel || '(모든 버전)')}</td><td class="num">${m.sources}개</td><td class="fit">${m.hasCode ? '<span class="st ok">✓ 포함</span>' : '<span class="note">없음 (줄 번호만)</span>'}</td><td class="num">${bytes(m.size)}</td><td class="fit">${fmtStamp(m.t)}</td><td class="fit">${admin ? `<button class="chip" type="button" data-del="${m.id}">지우기</button>` : ''}</td></tr>`).join('')}</tbody></table>`
      : '<div class="note">올린 소스맵이 없습니다. 압축된 스크립트에서 난 에러는 압축된 줄 번호 그대로 보입니다.</div>';
    $('wMapCmd').textContent = `curl -X POST -H "x-watching-key: <프로젝트 키>" -H "content-type: application/json" --data-binary @app.min.js.map "${d.collector}/sourcemap?app=${encodeURIComponent(cur.name)}&file=/static/app.min.js&release=1.4.2"`;
    $('wReplayInfo').innerHTML = `지금 보관 중인 녹화: 방문 <b>${d.replay.sessions}곳</b> · <b>${bytes(d.replay.n)}</b> <span class="note">(3일 보관, 전체 300MB를 넘으면 오래된 것부터 지웁니다)</span>`;
  }
  const settingsMsg = (id, text, ok) => { $(id).innerHTML = text ? `<span class="st ${ok ? 'ok' : 'critical'}">${ok ? '✓' : '✕'}</span> ${esc(text)}` : ''; };
  $('wGeoGet').addEventListener('click', async () => {
    const btn = $('wGeoGet');
    if (!(await askConfirm('수집 서버가 db-ip.com 에서 지역 데이터(약 10MB)를 내려받습니다. 방문 기록이나 IP 주소를 밖으로 보내지는 않습니다.', { title: '지역 데이터 받기', ok: '받기' }))) return;
    btn.disabled = true;
    settingsMsg('wGeoMsg', '', true);
    $('wGeoMsg').textContent = '받는 중입니다… (1분쯤 걸릴 수 있습니다)';
    const res = await postJson('/api/geo-download', {});
    btn.disabled = false;
    if (!res || res.error) return settingsMsg('wGeoMsg', (res && res.error) || '받지 못했습니다', false);
    settingsMsg('wGeoMsg', '받았습니다. 지금부터 오는 방문에 접속 지역이 기록됩니다.', true);
    const s = await api('settings');
    if (s) { X.set = s; renderSettings(false); }
  });
  const saveOrigins = async (list) => {
    const res = await postJson('/api/web-origins', { origins: list });
    if (!res || res.error) return settingsMsg('wOriginMsg', (res && res.error) || '저장하지 못했습니다', false);
    $('wOrigins').value = res.origins.join('\n');
    const dropped = list.filter((s) => s.trim()).length - res.origins.length;
    settingsMsg('wOriginMsg', dropped > 0 ? `저장했습니다. 형식이 맞지 않는 ${dropped}줄은 뺐습니다.` : res.origins.length ? '저장했습니다. 이제 목록에 있는 주소에서만 받습니다.' : '저장했습니다. 제한이 꺼졌습니다.', true);
    const s = await api('settings');
    if (s) { X.set = s; renderSettings(false); }
  };
  $('wOriginSave').addEventListener('click', () => saveOrigins($('wOrigins').value.split('\n')));
  $('wTraffic').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-allow]');
    if (b) saveOrigins([...$('wOrigins').value.split('\n'), b.dataset.allow]);
  });
  $('wMaps').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-del]');
    if (!b) return;
    await postJson('/api/sourcemaps/' + b.dataset.del, {}, 'DELETE');
    const s = await api('settings');
    if (s) { X.set = s; renderSettings(false); }
  });
  async function uploadMap() {
    const pick = $('wMapPick').files[0], file = $('wMapFile').value.trim();
    if (!pick) return settingsMsg('wMapMsg', '.map 파일을 골라 주세요', false);
    if (!file) return settingsMsg('wMapMsg', '이 소스맵이 어느 스크립트의 것인지 주소를 넣어 주세요 (예: /static/app.min.js)', false);
    if (pick.size > 30 * 1024 * 1024) return settingsMsg('wMapMsg', '파일이 너무 큽니다 (30MB까지)', false);
    settingsMsg('wMapMsg', '', true);
    const res = await fetch(`/sourcemap?app=${encodeURIComponent(cur.name)}&file=${encodeURIComponent(file)}&release=${encodeURIComponent($('wMapRel').value.trim())}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: await pick.text() }).then((r) => r.json()).catch(() => null);
    if (!res || !res.ok) return settingsMsg('wMapMsg', (res && res.error) || '올리지 못했습니다', false);
    settingsMsg('wMapMsg', `올렸습니다. 원본 파일 ${res.sources}개${res.hasCode ? ', 원본 코드 포함' : ' (원본 코드는 들어 있지 않아 줄 번호만 보입니다)'}. 이미 난 에러에도 바로 적용됩니다.`, true);
    $('wMapPick').value = '';
    const s = await api('settings');
    if (s) { X.set = s; renderSettings(false); }
  }
  $('wMapUp').addEventListener('click', uploadMap);
  // 고른 파일 이름으로 스크립트 주소를 짐작해 채워 준다 (app.min.js.map -> /app.min.js)
  $('wMapPick').addEventListener('change', () => { const f = $('wMapPick').files[0]; if (f && !$('wMapFile').value.trim() && /\.map$/i.test(f.name)) $('wMapFile').value = '/' + f.name.replace(/\.map$/i, ''); });
  window.uploadSourcemap = uploadMap;

  window.origView = origView;
  window.mapHint = mapHint;
  window.renderWebExtra = renderWebExtra;
  window.loadWebExtra = loadWebExtra;
})();
