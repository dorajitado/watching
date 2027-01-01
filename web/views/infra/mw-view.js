// 미들웨어: 추가할 제품 고르기 → 준비 · 주소 · 연결 확인 → 추가, 그리고 대상 화면(대시보드 · 알림 기준 · 연결 설정 · 템플릿).
// 제품마다 다른 것은 모두 수집 서버의 템플릿 파일(collector/templates/*.json)에 있고, 이 파일은 그것을 그리기만 한다.
(() => {
  const CATS = [['all', '전체'], ['web', '웹서버'], ['queue', '메시지 큐'], ['data', '캐시 · 저장소'], ['cont', '컨테이너'], ['etc', '직접 입력']];
  const HOW = { easy: '주소만 입력', helper: '도우미 설치 필요', have: '지금도 됩니다' };
  const LEVEL_KO = { warning: '주의', serious: '경고', critical: '심각' };
  const OP_KO = { '>': '초과', '>=': '이상', '<': '미만', '<=': '이하', '=': '' };
  const how = (h) => `<em class="how ${esc(h)}">${HOW[h] || HOW.easy}</em>`;
  const admin = () => !!ME && ME.role === 'admin';
  const good = (t) => `<span class="st ok">✓ ${esc(t)}</span>`, bad = (t) => `<span class="st critical">✕ ${esc(t)}</span>`;
  const axis = (v) => (v >= 1e8 ? `${+(v / 1e8).toFixed(1)}억` : v >= 1e4 ? `${+(v / 1e4).toFixed(1)}만` : v < 10 ? String(+v.toFixed(1)) : v.toFixed(0));
  const levelSelect = (v, attr) => `<select class="inp" ${attr} aria-label="등급">${Object.entries(LEVEL_KO).map(([k, n]) => `<option value="${k}"${k === v ? ' selected' : ''}>${n}</option>`).join('')}</select>`;

  // ====================================================================
  // 추가할 제품 고르기
  // ====================================================================
  let CAT = null, cat = 'all', asked = false; // CAT: 수집 서버가 가진 템플릿 목록
  let setup = null; // 지금 추가하고 있는 제품: { t, res(연결 확인 결과), picks(직접 입력에서 고른 지표) }
  async function loadCatalog() {
    const r = await fetch('/api/mw-templates').then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (r) CAT = r;
    renderCatalog();
  }
  window.openCatalog = () => { setup = null; asked = true; if (window.closeAdd) window.closeAdd(); showSetup(); loadCatalog(); };
  $('addCats').innerHTML = CATS.map(([c, n]) => `<button class="chip" type="button" data-cat="${c}" aria-pressed="${c === cat}">${n}</button>`).join('');
  // 기본 종류(서버 · 애플리케이션 …)도 같은 칸으로 찾는다: "java" 를 치면 애플리케이션이 나온다
  function drawBase() {
    const h = cat !== 'all' || !window.baseCards ? '' : window.baseCards($('addQ').value.trim().toLowerCase());
    if ($('addKinds').dataset.h !== h) { $('addKinds').dataset.h = h; $('addKinds').innerHTML = h; }
    $('addBase').hidden = !h;
  }
  function renderCatalog() {
    if (!showing('add') || setup) return;
    drawBase();
    if (!CAT) { if (!asked) { asked = true; loadCatalog(); } $('addCat').innerHTML = '<div class="empty">제품 목록을 불러오는 중…</div>'; return; }
    const q = $('addQ').value.trim().toLowerCase();
    const hit = CAT.list.filter((t) => (cat === 'all' || t.cat === cat) && (!q || `${t.name} ${t.desc} ${AddGuide.MW_WORDS[t.id] || ''} ${(CATS.find((c) => c[0] === t.cat) || ['', ''])[1]}`.toLowerCase().includes(q)));
    const html = CATS.slice(1).map(([c, n]) => {
      const l = hit.filter((t) => t.cat === c).sort((a, b) => a.name.localeCompare(b.name, 'en'));
      return l.length ? `<h3 class="sect">${n}</h3><div class="kinds cat">${l.map((t) => `<button type="button" data-tpl="${esc(t.id)}"><b>${esc(t.name)}</b><span>${esc(t.desc)}</span>${how(t.how)}</button>`).join('')}</div>` : '';
    }).join('') || ($('addBase').hidden ? '<div class="panel empty">찾는 이름이 없습니다. "직접 입력"으로 주소만 넣어도 됩니다.</div>' : '');
    const err = (CAT.errors || []).length ? `<div class="lim">읽지 못한 템플릿 파일이 있습니다 — ${CAT.errors.map((e) => `<b class="mono">${esc(e.file)}</b> ${esc(e.error)}`).join(' · ')}</div>` : '';
    $('addCat').innerHTML = !html ? err : `${html}${err}<div class="note" style="margin-top:10px"><b>주소만 입력</b> 프로그램이 상태 주소를 스스로 제공합니다. &nbsp; <b>도우미 설치 필요</b> 상태를 바꿔 주는 작은 프로그램(exporter)을 하나 띄워야 합니다.</div>`;
  }
  window.renderCatalog = renderCatalog;
  $('addQ').addEventListener('input', () => { if ($('addQ').value && cat !== 'all') setCat('all'); else renderCatalog(); });
  function setCat(c) { cat = c; for (const b of $('addCats').children) b.setAttribute('aria-pressed', b.dataset.cat === c); renderCatalog(); }
  $('addCats').addEventListener('click', (e) => { const b = e.target.closest('[data-cat]'); if (b) setCat(b.dataset.cat); });
  $('addCat').addEventListener('click', (e) => { const b = e.target.closest('[data-tpl]'); if (b) openTpl(b.dataset.tpl); });
  // 제품 하나의 추가 화면을 연다 (목록에서 누르거나, AI 의 답에 붙은 단추로)
  window.openTpl = async (id) => {
    if (!CAT) await loadCatalog();
    const t = CAT && showing('add') && CAT.list.find((x) => x.id === id);
    if (!t) return;
    setup = { t, res: null, picks: null };
    showSetup();
    document.querySelector('.body').scrollTop = 0;
  };

  // ====================================================================
  // 준비 → 주소 → 확인 → 추가
  // ====================================================================
  // 안내 글의 빈칸 중 이미 아는 것은 채워 준다
  function filled(code) {
    const p = project || {};
    const url = window.collectorAddr ? window.collectorAddr() : '', name = (/^https?:\/\/([^/:]+)/.exec(url) || ['', ''])[1];
    // Nginx 의 allow 처럼 IP 만 받는 설정이 있다. 이름(localhost 등)을 넣어 주면 그 프로그램이 켜지지 않는다
    const host = /^\d+(\.\d+){3}$/.test(name) ? name : /(^|\.)localhost$/.test(name) ? '127.0.0.1' : '';
    return code.replaceAll('<프로젝트 키>', p.key || '<프로젝트 키>').replaceAll('<수집 서버 주소>', url || '<수집 서버 주소>').replaceAll('<수집 서버 IP>', host || '<수집 서버 IP>');
  }
  const freeName = (base) => { const b = base.toLowerCase().replace(/[^a-z0-9가-힣]+/g, '-').replace(/^-|-$/g, '') || 'target'; for (let i = 1; ; i++) if (!D.targets.has(`mw:${b}-${i}`)) return `${b}-${i}`; };
  function showSetup() {
    const s = setup, box = $('addSetup');
    $('addPick').hidden = !!s;
    box.hidden = !s;
    if (!s) { box.innerHTML = ''; return; }
    const t = s.t;
    if (t.guide) {
      box.innerHTML = `<div class="panel guide"><h2>${esc(t.name)} ${how(t.how)}</h2><p>${esc(t.guide.text)}</p>${t.guide.code ? `<pre>${esc(filled(t.guide.code))}</pre>` : ''}<div class="quick">${t.guide.go ? `<button class="btn primary" type="button" data-base="${esc(t.guide.go)}">${esc(KIND[t.guide.go] || '')} 추가 방법 보기</button>` : ''}<button class="btn" type="button" data-back>목록으로</button></div></div>`;
      return;
    }
    let n = 0;
    const addr = AddGuide.mwAddr(t);
    box.innerHTML = `<div class="row c2 set"><form class="panel guide" id="mwForm" autocomplete="off"><h2>${esc(t.name)}${t.pick ? '' : ' 추가'} ${how(t.how)}</h2>
      ${t.prep ? `<div class="stp"><b>${++n}. 준비</b><div>${esc(t.prep.text)}</div><pre>${esc(filled(t.prep.code))}</pre></div>` : ''}
      <div class="stp"><b>${++n}. 주소 입력</b><label>이름<input class="inp" id="mwName" maxlength="40" value="${esc(freeName(t.pick ? 'app' : t.id))}"></label><label>주소<input class="inp mono" id="mwUrl" maxlength="500" placeholder="${esc(addr)}" spellcheck="false"></label><span class="note">${esc(AddGuide.mwNote(t))}</span></div>
      <div class="stp"><b>${++n}. 확인</b><div class="quick"><button class="btn primary" type="submit" id="mwCheck">연결 확인</button><span id="mwRes" role="status"><span class="note">추가하기 전에 값이 읽히는지 먼저 봅니다</span></span></div><div id="mwPrev"></div></div>
      ${t.limit ? `<div class="lim">${esc(t.limit)}</div>` : ''}
      <div class="quick" style="margin-top:14px"><button class="btn primary" type="button" id="mwAdd" disabled>추가</button><button class="btn" type="button" data-back>취소</button><span id="mwAddMsg" role="status"></span></div></form>
      <div class="row"><div class="panel" id="mwSees"></div><div class="panel"><h2>알림 <span class="note">바로 켜집니다. 나중에 바꿀 수 있습니다</span></h2>${t.alerts.map((a) => `<label class="ck"><input type="checkbox" data-al="${esc(a.id)}" checked><span>${esc(a.title)}</span><span class="note">${esc(a.about)} · ${LEVEL_KO[a.level]}</span></label>`).join('')}${t.pick ? '<div class="note" style="margin-top:8px">고른 지표의 알림은 추가한 뒤 "알림 기준"에서 만듭니다</div>' : ''}</div></div></div>`;
    renderSees();
    if (!admin()) { $('mwCheck').disabled = true; $('mwRes').innerHTML = '<span class="note">관리자 계정으로 로그인해야 추가할 수 있습니다</span>'; }
    $('mwUrl').focus();
  }
  // 오른쪽 위: 어떤 그래프가 나오는지 (직접 입력이면 찾은 지표 고르기)
  const pickList = (found, on) => `<input class="inp" data-pickq type="search" placeholder="이름으로 찾기 (${found.length}개)" style="width:100%;margin-bottom:6px" aria-label="지표 찾기"><div class="picks">${found.map((f, i) => `<label class="ck" data-nm="${esc(f.metric.toLowerCase())}"><input type="checkbox" data-pick="${i}"${on.has(f.metric) ? ' checked' : ''}><span class="mono">${esc(f.metric)}</span><span class="note">${esc(f.type)}${f.now != null ? ` · 지금 ${mwNum(f.now / (f.div || 1))}${esc(f.unit)}` : f.calc === 'rate' ? ' · 1초에 늘어난 양으로 그림' : ' · 평균으로 그림'}</span></label>`).join('')}</div>`;
  function renderSees() {
    const { t, res } = setup, el = $('mwSees');
    if (!t.pick) { el.innerHTML = `<h2>이렇게 보입니다 <span class="note">템플릿이 정해 둔 것</span></h2><ul class="gl">${t.charts.map((c) => `<li>${esc(c.title)} <span class="note">${esc(c.unit || '')}</span></li>`).join('')}${t.table ? `<li>${esc(t.table.title)} <span class="note">표</span></li>` : ''}</ul>`; return; }
    el.innerHTML = `<h2>찾은 지표 <span class="note" id="mwPickN"></span></h2>${res && res.ok ? pickList(res.found, setup.picks) : '<div class="empty">연결 확인을 누르면 지표 목록이 나옵니다</div>'}`;
    countPicks();
  }
  function countPicks() {
    if (!$('mwPickN')) return;
    $('mwPickN').textContent = setup.picks ? `볼 것을 8개까지 고르세요 · ${setup.picks.size}개 고름` : '볼 것을 고르세요';
    $('mwAdd').disabled = !(setup.res && setup.res.ok && setup.picks.size > 0);
  }
  // 체크 상자로 고른 것을 모은다. 8개가 넘으면 마지막에 누른 것을 되돌린다
  function togglePick(box, found, set) {
    const f = found[Number(box.dataset.pick)];
    if (box.checked && set.size >= 8) { box.checked = false; return tell('지표는 8개까지 고를 수 있습니다.'); }
    if (box.checked) set.add(f.metric); else set.delete(f.metric);
  }
  function filterPicks(input) { const q = input.value.trim().toLowerCase(); for (const l of input.parentNode.querySelectorAll('[data-nm]')) l.hidden = !!q && !l.dataset.nm.includes(q); }
  const picksOf = (found, set) => found.filter((f) => set.has(f.metric)).map((f) => ({ metric: f.metric, calc: f.calc, title: f.metric }));

  $('addSetup').addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = setup;
    if (!s || !admin()) return;
    s.res = null;
    $('mwAdd').disabled = true; $('mwCheck').disabled = true; $('mwPrev').innerHTML = '';
    $('mwRes').innerHTML = '<span class="note">확인 중… (최대 5초)</span>';
    const url = $('mwUrl').value;
    const r = await postJson('/api/mw-test', { tpl: s.t.id, url }).catch(() => ({ ok: false, error: '수집 서버에 연결하지 못했습니다' }));
    if (setup !== s || !$('mwCheck')) return; // 그사이 다른 화면으로 갔다
    $('mwCheck').disabled = false;
    if ($('mwUrl').value !== url) { $('mwRes').innerHTML = '<span class="note">주소를 바꿨습니다. 다시 확인하세요</span>'; return; }
    s.res = r;
    if (!r.ok) { $('mwRes').innerHTML = bad(r.error || '확인하지 못했습니다'); if (s.t.pick) { s.picks = null; renderSees(); } return; }
    s.url = r.url;
    $('mwUrl').value = r.url; // 빠진 http:// 나 경로를 채운 주소
    $('mwRes').innerHTML = good(`연결됨 · 지표 ${r.count.toLocaleString('ko-KR')}종을 읽었습니다`);
    if (s.t.pick) { s.picks = new Set(); renderSees(); return; }
    $('mwPrev').innerHTML = `<div class="prev">${r.preview.map((p) => `<div><span>${esc(p.title)}</span><b>${p.value == null ? '<span class="note">추가한 뒤에 나옵니다</span>' : esc(mwText({ ...p, value: 'v', of: 'o' }, { v: p.value, o: p.of }))}</b></div>`).join('')}${r.rows ? `<div><span>${esc(r.rows.title)}</span><b>${r.rows.n}개</b></div>` : ''}</div>${r.note ? `<div class="lim">${esc(r.note)}</div>` : ''}`;
    $('mwAdd').disabled = false;
    $('mwAdd').focus();
  });
  $('addSetup').addEventListener('input', (e) => {
    if (e.target.matches('[data-pickq]')) return filterPicks(e.target);
    if (e.target.id !== 'mwUrl' || !setup || !setup.res) return;
    setup.res = null; // 주소를 고치면 다시 확인해야 추가할 수 있다
    $('mwAdd').disabled = true; $('mwPrev').innerHTML = '';
    $('mwRes').innerHTML = '<span class="note">주소를 바꿨습니다. 다시 확인하세요</span>';
  });
  $('addSetup').addEventListener('change', (e) => { if (e.target.matches('[data-pick]') && setup.res) { togglePick(e.target, setup.res.found, setup.picks); countPicks(); } });
  $('addSetup').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if ('back' in b.dataset) { setup = null; showSetup(); renderCatalog(); return; }
    if (b.dataset.base) { const from = setup.t.id; setup = null; showSetup(); $('addQ').value = ''; setCat('all'); window.openAdd(b.dataset.base, from === 'tomcat' ? 'tomcat' : ''); return; }
    if (b.id !== 'mwAdd' || !setup || !setup.res || !setup.res.ok) return;
    const s = setup, name = $('mwName').value.trim(), alerts = {};
    for (const c of document.querySelectorAll('#addSetup [data-al]')) if (!c.checked) alerts[c.dataset.al] = { on: false };
    b.disabled = true;
    const r = await postJson('/api/mw', { name, tpl: s.t.id, url: s.url, alerts, ...(s.t.pick ? { picks: picksOf(s.res.found, s.picks) } : {}) });
    if (setup !== s) return;
    if (!r.ok) { b.disabled = false; $('mwAddMsg').innerHTML = bad(r.error || '추가하지 못했습니다'); return; }
    seen('mw', r.name, {}); // 실시간 알림이 먼저 오지 않았어도 바로 열 수 있게
    go('mw', r.name);
  });

  // ====================================================================
  // 대상 화면
  // ====================================================================
  let V = null, range = { from: 0, to: 0 }; // V: 지금 보고 있는 대상의 설정과 기록 (/api/mw/<이름>)
  // 그래프 칸 8개를 미리 만들어 두고, 템플릿이 정한 만큼만 보인다
  const slots = Array.from({ length: 8 }, (_, i) => {
    const box = document.createElement('div');
    box.className = 'panel';
    box.hidden = true;
    box.innerHTML = `<h2></h2><canvas class="line" id="cMw${i}" role="img"></canvas>`;
    $('mwCharts').append(box);
    const s = { box, h: box.firstChild, cv: box.lastChild, c: null, opt: { own: () => ({ ...range, past: true }), fmt: axis, tip: (v) => (s.c ? `${mwNum(v)}${s.c.unit || ''}` : ''), limit: () => (s.c && s.c.limit) || 0 } };
    lineChart(`cMw${i}`, () => (V && s.c ? V.points.map((p) => ({ t: p.t, v: p.v[s.c.value] })) : []), s.opt);
    return s;
  });
  function layCharts() {
    slots.forEach((s, i) => {
      const c = V && V.charts[i];
      s.box.hidden = !c;
      s.c = null;
      if (!c) return;
      const a = V.alerts.find((x) => x.on && x.value === c.value && x.limit > 0 && /[<>]/.test(x.op || ''));
      s.c = { ...c, limit: a ? a.limit : 0 };
      s.opt.min = c.unit === '%' ? Math.max(10, a ? a.limit * 1.2 : 0) : 1; // 비율은 기준선이 늘 보이게. 100 으로 묶지 않는다 (CPU 합계는 100% 를 넘는다)
      const h = `${esc(c.title)} <span class="note">${esc(c.unit || '')}${a ? `${c.unit ? ' · ' : ''}알림 기준 ${mwNum(a.limit)}${esc(c.unit || '')} ${OP_KO[a.op]}` : ''}</span>`;
      if (s.h.innerHTML !== h) s.h.innerHTML = h;
      s.cv.setAttribute('aria-label', `${c.title} 추이`);
    });
  }
  const isMw = () => cur.kind === 'mw';
  let wants = 0, redo = false; // redo: 설정 화면(알림 기준 · 연결 설정 · 템플릿)도 다시 그려야 한다. 늦게 온 답은 버리므로 다음 답이 이어받는다
  async function load(fresh) {
    if (!isMw()) return;
    const name = cur.name, my = ++wants;
    if (fresh) redo = true;
    if (fresh && (!V || V.name !== name)) { V = null; $('mwKpis').innerHTML = ''; $('mwTable').innerHTML = ''; $('mwNote').innerHTML = ''; layCharts(); $('mwLogConf').innerHTML = ''; for (const id of ['mwRules', 'mwConf', 'mwFile']) $(id).innerHTML = '<div class="empty">불러오는 중…</div>'; }
    const to = FIXED ? FIXED.to : Date.now(), from = FIXED ? FIXED.from : to - (RANGE || 1800000);
    const d = await fetch(`/api/mw/${encodeURIComponent(name)}?from=${from}&to=${to}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (my !== wants || !isMw() || cur.name !== name || !d) return;
    V = d; range = { from, to };
    layCharts();
    renderDash();
    if (redo) { redo = false; renderRules(); renderConf(); renderFile(); window.mwLogs.drawConf(); }
    window.mwLogs.render();
    redraw();
  }
  window.loadMw = (fresh) => { if (window.mwLogs) window.mwLogs.load(fresh); return load(fresh); };
  window.mwNow = () => (V && isMw() && V.name === cur.name ? V : null);
  // 실시간으로 온 값: 기간을 정하지 않았을 때만 그래프 끝에 이어 붙인다
  window.liveMw = (d) => {
    if (!V || V.name !== d.agent) return;
    V.last = d; V.firing = d.firing;
    if (!RANGE && !FIXED) { V.points.push({ t: d.t, ok: d.ok ? 1 : 0, v: d.values }); const to = Date.now(); range = { from: to - 1800000, to }; while (V.points.length && V.points[0].t < range.from) V.points.shift(); }
    renderDash();
  };
  setInterval(() => { if (isMw() && !FIXED && (RANGE || !V)) load(); }, 15000);
  setInterval(() => { if (V && isMw() && !RANGE && !FIXED) { const to = Date.now(); range = { from: to - 1800000, to }; } }, 1000);

  const set = (id, html) => { const el = $(id); if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; } };
  function renderDash() {
    if (!showing('mw-dash') || !V) return;
    const l = V.last, b = D.mws[V.name] || EMPTY.mw;
    if (V.missing) { set('mwNote', `<div class="lim">이 대상이 쓰는 템플릿 파일(<span class="mono">templates/${esc(V.file)}</span>)이 없어졌습니다. 파일을 되돌려 놓으면 다시 읽습니다.</div>`); return; }
    const hot = new Map(V.alerts.filter((a) => a.value && V.firing.some((f) => f.id === a.id)).map((a) => [a.value, a.level]));
    const old = (RANGE || FIXED) && spanTiles(V.points, b.kpis.filter((k) => !k.words && k.fmt !== 'dur').map((k) => [k.title, (r) => (r.v ? r.v[k.value] : null), k.unit || '', (v) => mwNum(v)])); // 기간을 고르면 지금 값이 아니라 그 기간의 값
    set('mwKpis', old ? old : l && l.ok ? kpiTiles(b.kpis.map((k) => { const lv = hot.get(k.value); const [v, u] = k.words || k.fmt ? [mwText(k, l.values), ''] : [mwText(k, l.values, true), l.values[k.value] == null ? '' : k.unit || '']; return [k.title, v, u, k.note || '', lv ? (lv === 'critical' ? 'critical' : 'warning') : undefined]; })) : '');
    set('mwNote', l && l.ok && l.partial && V.table ? `<div class="lim">${esc(V.table.title)}을(를) 읽지 못했습니다. ${esc(V.product)} 버전이 낮으면 제공하지 않을 수 있습니다. 그동안 이 목록으로 판단하는 알림은 쉽니다.</div>` : '');
    $('mwBlind').hidden = !(l && l.ok && V.noCodes && !(V.logs || []).length);
    const T = V.table;
    $('mwTable').hidden = !T || !(l && l.ok);
    if (!T || !(l && l.ok)) return;
    const st = (r) => (r.st ? `<span class="st ${esc(r.lv)}">${(LV[r.lv] || LV.warning)[0]} ${esc(r.st)}</span>` : `<span class="st ok">✓ ${esc(T.ok)}</span>`);
    set('mwTable', `<h2>${esc(T.title)} <span class="note">${RANGE || FIXED ? '지금 상태 · ' : ''}${l.total.toLocaleString('ko-KR')}개${l.total > l.rows.length ? ` 중 앞의 ${l.rows.length}개` : ''}</span></h2>${l.rows.length ? `<div class="scroll"><table><thead><tr><th>${esc(T.name)}</th>${T.states ? '<th class="fit">상태</th>' : ''}${T.cols.map((c) => `<th class="num">${esc(c.title)}</th>`).join('')}</tr></thead><tbody>${l.rows.map((r) => `<tr><td title="${esc(r.name)}"><b>${esc(r.name)}</b></td>${T.states ? `<td class="fit">${st(r)}</td>` : ''}${T.cols.map((c) => `<td class="num">${r.v[c.id] == null ? '–' : `${mwNum(r.v[c.id])}${esc(c.unit)}`}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : `<div class="empty">지금은 ${esc(T.title)}에 아무것도 없습니다</div>`}`);
  }

  // ---------- 알림 기준 ----------
  let conds = []; // 고치고 있는 "직접 더한 조건"
  function renderRules() {
    if (!V || V.missing) { $('mwRules').innerHTML = ''; return; }
    conds = V.alerts.filter((a) => a.mine).map((a) => ({ ...a }));
    const dis = admin() ? '' : ' disabled';
    const lit = (id) => (V.firing.some((f) => f.id === id) ? ' <span class="st warning">! 지금 울리는 중</span>' : '');
    $('mwRules').innerHTML = `<div class="panel"><h2>템플릿이 정한 알림 <span class="note">끄거나 숫자를 바꿀 수 있습니다</span></h2><div class="scroll"><table class="rules"><thead><tr><th class="fit">켜기</th><th>알림</th><th>기준값</th><th>이만큼 이어지면</th><th>등급</th></tr></thead><tbody>${V.alerts.filter((a) => !a.mine).map((a) => `<tr data-al="${esc(a.id)}"><td class="fit"><input type="checkbox" data-f="on"${a.on ? ' checked' : ''}${dis} aria-label="${esc(a.title)} 켜기"></td><td><b>${esc(a.title)}</b>${lit(a.id)}<div class="note">${esc(a.about)}</div></td><td>${a.edit ? `<input class="inp" type="number" step="any" data-f="limit" value="${a.limit}"${dis} aria-label="기준값"> <span class="note">${esc(a.unit)} ${OP_KO[a.op] || ''}</span>` : '<span class="note">–</span>'}</td><td><input class="inp" type="number" min="0" max="3600" data-f="for" value="${a.for}"${dis} aria-label="지속 시간(초)"> <span class="note">초</span></td><td>${levelSelect(a.level, `data-f="level"${dis}`)}</td></tr>`).join('')}</tbody></table></div></div>
      <div class="panel" style="margin-top:12px"><h2>직접 더한 조건 <span class="note">이 대상에만 쓰입니다</span></h2><div id="mwConds"></div>${dis ? '' : '<button class="btn" type="button" data-addcond style="margin-top:8px">＋ 조건 더하기</button>'}</div>
      ${dis ? '<p class="note">바꾸려면 관리자 계정으로 로그인하세요.</p>' : '<div class="quick" style="margin-top:12px"><button class="btn primary" type="button" data-saverules>저장</button><button class="btn" type="button" data-resetrules>처음 값으로</button><span id="mwRuleMsg" role="status"></span></div>'}`;
    renderConds();
  }
  function renderConds() {
    const dis = admin() ? '' : ' disabled';
    $('mwConds').innerHTML = conds.length ? `<div class="scroll"><table class="rules"><thead><tr><th>이름</th><th>값</th><th>조건</th><th>이만큼 이어지면</th><th>등급</th><th class="fit"></th></tr></thead><tbody>${conds.map((c, i) => { const u = (V.values.find((v) => v.id === c.value) || {}).unit || ''; return `<tr data-cond="${i}"><td><input class="inp" data-f="title" maxlength="60" value="${esc(c.title)}" placeholder="비우면 자동으로 정합니다"${dis} aria-label="이름"></td><td><select class="inp" data-f="value"${dis} aria-label="값">${V.values.map((v) => `<option value="${esc(v.id)}"${v.id === c.value ? ' selected' : ''}>${esc(v.title)}</option>`).join('')}</select></td><td style="white-space:nowrap"><input class="inp" type="number" step="any" data-f="limit" value="${esc(c.limit)}"${dis} aria-label="기준값"> <span class="note">${esc(u)}</span> <select class="inp" data-f="op"${dis} aria-label="방향"><option value=">"${c.op !== '<' ? ' selected' : ''}>초과</option><option value="<"${c.op === '<' ? ' selected' : ''}>미만</option></select></td><td><input class="inp" type="number" min="0" max="3600" data-f="for" value="${esc(c.for)}"${dis} aria-label="지속 시간(초)"> <span class="note">초</span></td><td>${levelSelect(c.level, `data-f="level"${dis}`)}</td><td class="fit">${dis ? '' : '<button class="btn" type="button" data-delcond aria-label="이 조건 지우기">✕</button>'}</td></tr>`; }).join('')}</tbody></table></div>` : '<div class="note">아직 없습니다. 예: "초당 요청이 1 미만으로 떨어지면"</div>';
  }
  const field = (row, f) => row.querySelector(`[data-f="${f}"]`);
  function readConds() { for (const row of document.querySelectorAll('#mwConds [data-cond]')) { const c = conds[Number(row.dataset.cond)]; for (const f of ['title', 'value', 'op', 'limit', 'for', 'level']) c[f] = field(row, f).value; } }
  async function send(body, msg) {
    const name = V.name, r = await postJson('/api/mw', { edit: true, name, ...body });
    if (!r.ok) { $(msg).innerHTML = bad(r.error || '저장하지 못했습니다'); return false; }
    await load(true);
    if ($(msg)) $(msg).innerHTML = good(`저장했습니다 (${fmtTime(Date.now())})`);
    return true;
  }
  $('mwRules').addEventListener('change', (e) => { if (e.target.dataset.f === 'value' && e.target.closest('[data-cond]')) { readConds(); renderConds(); } });
  $('mwRules').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || !V) return;
    if ('addcond' in b.dataset) { readConds(); if (conds.length >= 20) return tell('조건은 20개까지 만들 수 있습니다.'); conds.push({ title: '', value: V.values[0] && V.values[0].id, op: '>', limit: '', for: 60, level: 'warning' }); renderConds(); return; }
    if ('delcond' in b.dataset) { readConds(); conds.splice(Number(b.closest('[data-cond]').dataset.cond), 1); renderConds(); return; }
    if ('resetrules' in b.dataset) {
      for (const row of document.querySelectorAll('#mwRules [data-al]')) { const a = V.alerts.find((x) => x.id === row.dataset.al); field(row, 'on').checked = true; if (field(row, 'limit')) field(row, 'limit').value = a.base.limit; field(row, 'for').value = a.base.for; field(row, 'level').value = a.base.level; }
      $('mwRuleMsg').innerHTML = '<span class="note">저장을 눌러야 적용됩니다</span>';
      return;
    }
    if (!('saverules' in b.dataset)) return;
    readConds();
    if (conds.some((c) => c.limit === '')) { $('mwRuleMsg').innerHTML = bad('직접 더한 조건에 기준값을 넣으세요'); return; }
    const alerts = {};
    for (const row of document.querySelectorAll('#mwRules [data-al]')) {
      const lim = field(row, 'limit');
      if (lim && lim.value === '') { $('mwRuleMsg').innerHTML = bad('기준값이 비어 있습니다'); return; }
      alerts[row.dataset.al] = { on: field(row, 'on').checked, for: field(row, 'for').value, level: field(row, 'level').value, ...(lim ? { limit: lim.value } : {}) };
    }
    await send({ alerts, conds: conds.map(({ id, title, value, op, limit, for: f, level }) => ({ id, title, value, op, limit, for: f, level })) }, 'mwRuleMsg');
  });

  // ---------- 연결 설정 ----------
  let found = null, chosen = null; // 직접 입력: 다시 찾은 지표와 고른 것
  function renderConf() {
    found = null;
    if (!V) return;
    const dis = admin() ? '' : ' disabled', every = [...new Set([5, 10, 30, 60, 300, V.interval])].sort((a, b) => a - b);
    $('mwConf').innerHTML = `<div class="panel guide"><h2>연결 <span class="note">${esc(V.product)}</span></h2><div class="stp"><label>주소<input class="inp mono" id="mwcUrl" maxlength="500" spellcheck="false" value="${esc(V.url)}"${dis}></label><label>읽는 간격<select class="inp" id="mwcEvery"${dis}>${every.map((s) => `<option value="${s}"${s === V.interval ? ' selected' : ''}>${s < 60 ? `${s}초` : `${s / 60}분`}마다</option>`).join('')}</select></label></div>
      ${V.picks.length ? `<div class="stp"><b>보고 있는 지표</b><div id="mwcPicks">${V.picks.map((p) => `<div class="ck"><span class="mono">${esc(p.metric)}</span><span class="note">${{ rate: '1초에 늘어난 양', avg: '평균', now: '지금 값' }[p.calc]}</span></div>`).join('')}</div>${dis ? '' : '<div><button class="btn" type="button" data-refind>지표 다시 고르기</button></div>'}</div>` : ''}
      ${V.limit ? `<div class="lim">${esc(V.limit)}</div>` : ''}
      ${dis ? '<p class="note">바꾸려면 관리자 계정으로 로그인하세요.</p>' : '<div class="quick" style="margin-top:12px"><button class="btn primary" type="button" data-saveconf>확인하고 저장</button><span id="mwConfMsg" role="status"></span></div>'}</div>`;
  }
  $('mwConf').addEventListener('input', (e) => { if (e.target.matches('[data-pickq]')) filterPicks(e.target); });
  $('mwConf').addEventListener('change', (e) => { if (e.target.matches('[data-pick]') && found) togglePick(e.target, found, chosen); });
  $('mwConf').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || !V) return;
    const msg = $('mwConfMsg'), url = $('mwcUrl').value, name = V.name;
    if (!('refind' in b.dataset) && !('saveconf' in b.dataset)) return;
    b.disabled = true;
    msg.innerHTML = '<span class="note">확인 중… (최대 5초)</span>';
    const r = await postJson('/api/mw-test', { tpl: V.tpl, url }).catch(() => ({ ok: false }));
    if (!V || V.name !== name || !b.isConnected) return;
    b.disabled = false;
    if (!r.ok) { msg.innerHTML = bad(r.error || '확인하지 못했습니다'); return; }
    if ('refind' in b.dataset) { found = r.found; chosen = new Set(V.picks.map((p) => p.metric).filter((m) => found.some((f) => f.metric === m))); $('mwcPicks').innerHTML = pickList(found, chosen); msg.innerHTML = '<span class="note">고른 뒤 "확인하고 저장"을 누르세요 (8개까지)</span>'; return; }
    const same = (p) => { const o = V.picks.find((x) => x.metric === p.metric); return o ? { ...p, title: o.title } : p; };
    await send({ url: r.url, interval: Number($('mwcEvery').value), ...(found ? { picks: picksOf(found, chosen).map(same) } : {}) }, 'mwConfMsg');
  });

  // ---------- 템플릿 ----------
  function renderFile() {
    if (!V) return;
    $('mwFile').innerHTML = `<div class="panel guide"><h2>${esc(V.product)} 템플릿 <span class="note mono">templates/${esc(V.file)}</span></h2><p class="note">이 화면은 아래 파일 하나로 만들어집니다. 새 프로그램은 이런 파일을 <span class="mono">collector/data/templates</span> 폴더에 하나 더 넣으면 "대상 추가" 목록에 나타나고, 코드는 고치지 않습니다. 적는 방법은 <a href="#/guide/mw-file">사용자 가이드의 "템플릿"</a>에 있습니다.</p><pre>${esc(V.raw || '파일이 없습니다')}</pre></div>`;
  }
})();
