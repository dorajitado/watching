// 지금 처리 중인 요청(액티브 트랜잭션): 목록 전부, 어디서 멈춰 있는지, 그때의 스택
// 끝난 요청을 보는 상세(tx-view.js)와 같은 서랍을 쓰고, 보고 있던 요청이 끝나면 그 상세로 넘어간다.
(() => {
  const st = { app: '', list: [], pick: '', band: '', q: '', gone: null, timer: null };
  const BAND = { a: ['1초 미만', 0, 1000], b: ['1 ~ 3초', 1000, 3000], c: ['3 ~ 8초', 3000, 8000], d: ['8초 이상', 8000, Infinity] };
  const sorted = (l) => [...l].sort((a, b) => b.elapsed - a.elapsed);
  const bandOf = (v) => Object.keys(BAND).find((k) => v >= BAND[k][1] && v < BAND[k][2]);
  // 에이전트가 보내는 "api: POST /payments" 를 종류와 내용으로 나눈다
  const where = (s) => { const m = /^(sql|api|conn|method): ?([\s\S]*)$/.exec(s || ''); return m ? [{ sql: 'SQL', api: '외부 호출', conn: 'DB 연결', method: '함수' }[m[1]], m[2], m[1]] : ['', s || '', '']; };
  const tone = (v) => (v >= 8000 ? 'c-critical' : v >= 3000 ? 'c-warning' : '');
  // 같은 곳에 여러 건이 멈춰 있으면 그곳이 원인일 때가 많다
  function jam(list) {
    const m = new Map();
    for (const a of list) if (a.elapsed >= 1000 && a.step) { const k = `${a.on || ''}\n${a.step}`; m.set(k, (m.get(k) || 0) + 1); }
    const top = [...m].sort((a, b) => b[1] - a[1])[0];
    return top && top[1] >= 3 && top[1] >= list.length * 0.4 ? { n: top[1], on: top[0].split('\n')[0], step: top[0].split('\n').slice(1).join('\n') } : null;
  }
  const row = (a, wide) => `<tr data-act="${esc(a.id)}" class="${a.id === st.pick && wide ? 'sel' : ''}" title="누르면 지금 어디에 있는지 자세히 봅니다"><td class="mono" title="${esc(a.service)}">${esc(a.service)}</td><td class="mono" title="${esc(a.step)}"><span class="note">${esc([where(a.step)[0], a.on].filter(Boolean).join(' · '))}</span> ${esc(where(a.step)[1] || '–')}</td>${wide ? `<td class="fit note">${a.start ? fmtTime(a.start) : '–'}</td><td class="fit mono note">${esc(a.ip || '–')}</td>` : ''}<td class="num ${tone(a.elapsed)}">${fmtMs(a.elapsed)}</td></tr>`;
  // 처리 중인 요청들이 지금 어디에 있는가 (액티브 스테이터스)
  const PLACE = [['sql', 'SQL', 'var(--blue)'], ['api', '외부 호출', 'var(--orange)'], ['conn', 'DB 연결 대기', 'var(--s4)'], ['method', '함수', 'var(--fl-fn)'], ['', '코드 실행', 'var(--axis)']];
  function places(list) {
    const n = new Map();
    for (const a of list) { const k = where(a.step)[2]; n.set(k, (n.get(k) || 0) + 1); }
    const got = PLACE.filter(([k]) => n.get(k));
    return `<div class="stack" style="height:10px;margin:2px 0 6px" role="img" aria-label="${got.map(([k, l]) => `${l} ${n.get(k)}건`).join(', ')}">${got.map(([k, l, c]) => `<i style="flex:${n.get(k)};background:${c}" title="${l} ${n.get(k)}건"></i>`).join('')}</div><div class="legend" style="margin-bottom:8px"><span class="note">지금 있는 곳</span>${got.map(([k, l, c]) => `<span><i class="sw" style="background:${c}"></i>${l} <b>${n.get(k)}</b></span>`).join('')}</div>`;
  }
  // 대시보드의 칸: 가장 오래 걸리고 있는 7건
  function card(box, list) {
    const top = sorted(list).slice(0, 7), j = jam(list);
    box.innerHTML = top.length
      ? places(list) + (j ? `<div class="hint c-warning" style="margin-bottom:6px">! ${j.n}건이 같은 곳에서 기다립니다: <span class="mono">${esc((j.on ? j.on + ' ' : '') + where(j.step)[1].slice(0, 90))}</span></div>` : '') +
        `<table><thead><tr><th style="width:38%">기능</th><th>지금 있는 곳</th><th class="num">지난 시간</th></tr></thead><tbody>${top.map((a) => row(a)).join('')}</tbody></table><button class="chip" type="button" data-allact style="margin-top:8px">${list.length}건 모두 보기 · 스택 보기</button>`
      : '<div class="empty">처리 중인 요청 없음</div>';
    box.onclick = (e) => { const tr = e.target.closest('[data-act]'); if (tr) open(tr.dataset.act); else if (e.target.closest('[data-allact]')) open(''); };
  }
  function open(id) {
    st.app = cur.name; st.pick = id || (sorted(A().active.list)[0] || {}).id || ''; st.gone = null;
    openDrawer([], '지금 처리 중인 요청');
    selectedTx = null;
    $('txList').style.display = ''; $('txList').style.flex = '0 1 auto';
    $('txList').innerHTML = `<div class="quick gtbar">${[['', '전체'], ...Object.entries(BAND).map(([k, v]) => [k, v[0]])].map(([k, n]) => `<button class="chip" type="button" data-band="${k}">${n} <span class="n"></span></button>`).join('')}<input type="search" placeholder="기능 · SQL · IP 로 찾기" aria-label="처리 중인 요청에서 찾기"></div><div class="acts"></div>`;
    const input = $('txList').querySelector('input');
    input.value = st.q;
    input.oninput = () => { st.q = input.value.trim(); draw(); };
    $('txDetail').innerHTML = '';
    draw();
  }
  const live = () => $('drawer').classList.contains('open') && !!$('txList').querySelector('.acts');
  function draw() {
    if (!live()) return;
    if (cur.kind !== 'app' || cur.name !== st.app) return closeDrawer();
    const all = A().active.list, q = st.q.toLowerCase();
    const list = sorted(all).filter((a) => (!st.band || bandOf(a.elapsed) === st.band) && (!q || `${a.service} ${a.step} ${a.on || ''} ${a.ip || ''} ${a.id}`.toLowerCase().includes(q)));
    $('drawerSub').textContent = `${st.app} · ${all.length}건`;
    $('txList').querySelectorAll('[data-band]').forEach((b) => { const k = b.dataset.band; b.setAttribute('aria-pressed', st.band === k); b.querySelector('.n').textContent = k ? all.filter((a) => bandOf(a.elapsed) === k).length : all.length; });
    $('txList').querySelector('.acts').innerHTML = list.length ? `<table><thead><tr><th style="width:30%">기능</th><th>지금 있는 곳</th><th class="fit">시작</th><th class="fit">접속 IP</th><th class="num">지난 시간</th></tr></thead><tbody>${list.slice(0, 300).map((a) => row(a, true)).join('')}</tbody></table>${list.length > 300 ? `<div class="lim">오래 걸리는 300건만 보입니다 (모두 ${list.length}건)</div>` : ''}` : `<div class="empty">${all.length ? '조건에 맞는 요청이 없습니다' : '지금 처리 중인 요청이 없습니다'}</div>`;
    if (selectedTx) return; // 끝난 요청의 상세를 보고 있다
    const a = all.find((v) => v.id === st.pick);
    if (a) { st.last = a; return detail(a); }
    if (st.pick && st.last && st.last.id === st.pick) return ended(st.pick);
    if (!st.pick) $('txDetail').innerHTML = '';
  }
  function detail(a) {
    const s = a.stk ? a.stk.s.split('\n') : [], own = s.find(window.txView.mine), box = $('txDetail'), keep = box.querySelector('.sts') ? box.querySelector('.sts').scrollTop : 0;
    if (String(getSelection()) && box.contains(getSelection().anchorNode)) return; // 글자를 고르는 중에는 다시 그리지 않는다
    box.innerHTML = `<div class="txhead"><div><b class="mono">${esc(a.service)}</b></div><div style="margin:4px 0 8px"><span class="big ${tone(a.elapsed)}">${fmtMs(a.elapsed)}</span> <span class="note">째 처리하고 있습니다${a.start ? ` · ${fmtTime(a.start)} 시작` : ''}</span></div>` +
      `<div>${a.step ? (where(a.step)[2] && where(a.step)[2] !== 'method' ? `지금 <b>${esc([a.on, where(a.step)[0]].filter(Boolean).join(' '))}</b> 의 응답을 기다리고 있습니다.` : '지금 애플리케이션 코드를 실행하고 있습니다.') : '지금 있는 곳을 알 수 없습니다.'}${own ? ` 부른 코드는 <b class="mono">${esc(own)}</b> 입니다.` : ''}</div>${a.step ? `<pre class="sqlfull" style="margin-top:8px">${esc(where(a.step)[1])}</pre>` : ''}` +
      `<div class="txfacts">${[['SQL', a.sqlCount != null ? `${a.sqlCount + (where(a.step)[2] === 'sql' ? 1 : 0)}번` : null], ['외부 호출', a.apiCount != null ? `${a.apiCount + (where(a.step)[2] === 'api' ? 1 : 0)}번` : null], ['접속 IP', a.ip], ['스레드', a.th], ['서버', a.inst], ['요청 ID', a.id]].filter((v) => v[1]).map(([k, v]) => `<span><i>${k}</i> <b class="mono">${esc(v)}</b></span>`).join('')}</div></div>` +
      (a.stk ? `<h2 class="rh">지금의 스택 <span class="note">요청이 시작되고 ${fmtMs(a.stk.off)} 뒤에 뜬 것 · ${esc(window.txView.stateOf(a.stk))} · 위쪽이 가장 안쪽</span></h2><pre class="sts">${window.txView.stackHtml(a.stk.s, st.all)}</pre>` : `<div class="empty">아직 떠 둔 스택이 없습니다<br><span class="note">1초를 넘기면 코드의 어디에 있는지 스택을 떠서 여기에 보여 줍니다</span></div>`);
    if (keep) box.querySelector('.sts').scrollTop = keep;
  }
  // 보고 있던 요청이 끝났다: 기록이 들어오는 대로 상세를 연다
  function ended(id) {
    if (st.gone === id) return;
    st.gone = id;
    let left = 6;
    $('txDetail').innerHTML = '<div class="empty">요청이 끝났습니다. 상세를 불러옵니다…</div>';
    const ask = async () => {
      if (!live() || st.pick !== id || selectedTx) return;
      const r = await fetch('/api/tx/' + encodeURIComponent(id)).catch(() => null);
      if (!live() || st.pick !== id || selectedTx) return;
      if (r && r.ok) return loadTx(id);
      if (--left > 0) st.timer = setTimeout(ask, 1000); else $('txDetail').innerHTML = '<div class="empty">요청이 끝났지만 기록을 찾지 못했습니다</div>';
    };
    clearTimeout(st.timer);
    st.timer = setTimeout(ask, 800);
  }
  $('txList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-band]'), tr = e.target.closest('[data-act]');
    if (b) { st.band = b.dataset.band; draw(); } else if (tr) { selectedTx = null; st.gone = null; st.pick = tr.dataset.act; st.last = null; draw(); }
  });
  $('txDetail').addEventListener('click', (e) => { if (e.target.closest('[data-more]') && live() && !selectedTx) { st.all = true; draw(); } });
  window.activeView = { card, open, draw, jam, bandOf };
})();
