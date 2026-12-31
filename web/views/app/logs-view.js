// 서버 · 애플리케이션 · 미들웨어의 "로그" 화면, 로그 패턴 알림, 요청 상세의 "이 요청이 남긴 로그".
(() => {
  const LV = { error: ['critical', '에러'], warn: ['warning', '경고'], info: ['', '정보'], debug: ['', '디버그'] };
  const LVC = () => ({ error: C.crit, warn: C.warn, info: C.blue, debug: C.axis });
  const st = { q: '', lv: '', src: '', rows: [], data: null, key: '', open: new Set(), paused: false, rules: [], scope: '', around: null, by: '', stat: null };
  const box = () => document.querySelector(`section[data-page="${cur.kind}-logs"] .logsBox`);
  const admin = () => typeof ME !== 'undefined' && ME && ME.role === 'admin';
  const here = () => ['app', 'server', 'mw'].includes(cur.kind) && showing(`${cur.kind}-logs`);

  function skeleton(el) {
    el.innerHTML =
      '<div class="verdict lgLead"></div>' +
      '<div class="panel" style="margin-top:10px">' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
      '<input class="inp lgQ" type="search" placeholder="찾을 말 (띄어 쓰면 모두 든 줄)" aria-label="로그에서 찾기" style="flex:1;min-width:240px">' +
      '<select class="inp lgScope" aria-label="어디에서 찾을지" style="max-width:220px"></select>' +
      '<span class="lgLv" style="display:flex;gap:6px"></span>' +
      '<select class="inp lgSrc" style="max-width:260px;display:none"></select>' +
      '<button class="chip lgPause" title="새 로그가 들어와도 목록을 움직이지 않습니다"></button>' +
      '</div>' +
      '<div class="note" style="margin-top:6px"><b class="mono">-낱말</b> 빼고 찾기 · <b class="mono">"그대로 찾기"</b> · 항목으로 찾기 <b class="mono">status:500</b> <b class="mono">ms&gt;=1000</b> (JSON 로그, 이름=값, 웹 서버 접속 기록을 저절로 알아봅니다)</div>' +
      '<div class="lgHist" style="display:flex;align-items:flex-end;gap:2px;height:64px;margin-top:12px"></div>' +
      '<div class="lgAxis note" style="display:flex;justify-content:space-between;margin-top:2px"></div>' +
      '</div>' +
      '<div class="panel lgFields" style="margin-top:10px" hidden></div>' +
      '<div class="panel" style="margin-top:10px"><div class="lgList"></div><div class="lgMore" style="text-align:center;margin-top:8px"></div></div>' +
      '<div class="panel" style="margin-top:10px"><h2>이 말이 로그에 나오면 알리기 <span class="note">로그 패턴 알림 · 1분 동안 다시 나오지 않으면 해소로 봅니다</span></h2><div class="lgRules"></div></div>';
    const q = el.querySelector('.lgQ');
    let timer;
    q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { st.q = q.value.trim(); load(true); }, 300); });
    el.querySelector('.lgScope').addEventListener('change', (e) => { st.scope = e.target.value; st.src = ''; load(true); });
    q.value = st.q;
    el.querySelector('.lgSrc').addEventListener('change', (e) => { st.src = e.target.value; load(true); });
  }

  const period = () => {
    const to = FIXED ? FIXED.to : Date.now();
    return { from: FIXED ? FIXED.from : to - (RANGE || LIVE_SPAN), to };
  };

  async function load(reset) {
    if (!here()) return;
    const el = box();
    if (!el) return;
    if (!el.firstChild) skeleton(el);
    const { from, to } = period();
    const name = cur.name, kind = cur.kind, same = still(() => [st.q, st.lv, st.src, st.scope]);
    const p = new URLSearchParams({ kind, name, from, to, q: st.q, lv: st.lv, src: st.src, scope: st.scope, limit: 200 });
    const res = await fetch('/api/logs?' + p).catch(() => null);
    const d = res && res.ok ? await res.json() : null;
    if (!d || !same() || (!reset && st.paused)) return;
    st.data = d;
    st.rows = st.data.rows;
    if (reset) { st.open.clear(); st.around = null; }
    render();
    if (reset && st.by) stat();
  }
  // 항목 하나의 값이 무엇이 많은지
  async function stat() {
    if (!st.data) return;
    const { from, to } = st.data, by = st.by, same = still(() => [st.q, st.lv, st.src, st.scope, st.by]);
    st.stat = null;
    const r = await fetch('/api/logs?' + new URLSearchParams({ kind: cur.kind, name: cur.name, from, to, q: st.q, lv: st.lv, src: st.src, scope: st.scope, by })).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (!r || !same()) return;
    st.stat = r; renderFields();
  }
  const quote = (v) => (/[\s"]/.test(String(v)) ? `"${String(v).replace(/"/g, '')}"` : v);
  function addTerm(t) { const el = box(); if (!st.q.split(/\s+/).includes(t)) st.q = (st.q + ' ' + t).trim(); el.querySelector('.lgQ').value = st.q; load(true); }
  function renderFields() {
    const el = box() && box().querySelector('.lgFields');
    if (!el) return;
    const n = new Map(); for (const r of st.rows) for (const k of Object.keys(r.f || {})) n.set(k, (n.get(k) || 0) + 1);
    if (st.by && !n.has(st.by)) n.set(st.by, 0);
    const keys = [...n].sort((a, b) => b[1] - a[1]).slice(0, 24).map((x) => x[0]);
    el.hidden = !keys.length;
    if (!keys.length) return;
    const s = st.by && st.stat, top = s && s.top.length ? s.top[0][1] : 1;
    const html = '<h2>항목별로 보기 <span class="note">로그에 든 항목을 누르면 어떤 값이 많은지 세어 봅니다</span></h2><div class="quick">' + keys.map((k) => `<button class="chip" data-by="${esc(k)}" aria-pressed="${st.by === k}">${esc(k)}</button>`).join('') + '</div>' +
      (!st.by ? '' : !s ? '<div class="note" style="margin-top:8px">세는 중…</div>' : `<div style="margin-top:10px"><b>${esc(s.by)}</b> <span class="note">${s.seen.toLocaleString()}줄 중 ${s.has.toLocaleString()}줄에 있음 · 서로 다른 값 ${s.kinds.toLocaleString()}가지${s.num ? ` · 평균 ${+s.num.avg.toFixed(1)} · 최대 ${+s.num.max.toFixed(1)}` : ''}${s.seen >= 20000 ? ' · 최근 2만 줄만 셌습니다' : ''} · 값을 누르면 그 줄만 봅니다</span></div>
        <div class="lgTop">${s.top.map(([v, c]) => `<button type="button" data-term="${esc(`${s.by}:${quote(v)}`)}"><span class="mono">${esc(String(v))}</span><i><b style="width:${Math.max(1, (c / top) * 100)}%"></b></i><span class="n">${c.toLocaleString()}</span><span class="note">${((c / s.has) * 100).toFixed(c / s.has < 0.1 ? 1 : 0)}%</span></button>`).join('')}</div>`);
    if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; }
  }
  window.keepLogs = (k) => { st.keep = k; st.key = ''; }; // 다른 화면에서 조건을 정해 열 때
  async function more() {
    const last = st.rows.at(-1);
    if (!last) return;
    const { from, to } = st.data, same = still(() => [st.q, st.lv, st.src, st.scope, st.rows.length]);
    const p = new URLSearchParams({ kind: cur.kind, name: cur.name, from, to, q: st.q, lv: st.lv, src: st.src, scope: st.scope, limit: 200, before: last.id });
    const res = await fetch('/api/logs?' + p).catch(() => null);
    const d = res && res.ok ? await res.json() : null;
    if (!d || !same()) return; // 두 번 눌러도 같은 줄이 두 번 붙지 않는다
    st.rows = st.rows.concat(d.rows);
    st.paused = true; // 더 읽는 동안에는 목록이 움직이지 않게 한다
    render();
  }
  async function loadRules() {
    const res = await fetch('/api/log-rules').catch(() => null);
    st.noRules = !!res && res.status === 403; // 일부 대상만 보는 계정
    if (res && res.ok) st.rules = (await res.json()).rules;
    if (here() && res) renderRules();
  }

  const hl = (msg) => {
    // 원래 글에서 찾은 뒤 조각마다 따로 안전하게 바꾼다 (바꾼 뒤에 찾으면 &lt; 같은 표기가 깨진다)
    const words = (st.q.match(/"[^"]+"|\S+/g) || []).filter((w) => !w.startsWith('-') && !/^[\w.\-]+[<>]=?/.test(w)).slice(0, 6).map((w) => w.replace(/^[A-Za-z_][\w.\-]*[:=](?!\/\/)(?=.)/, '').replace(/^"|"$/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean);
    if (!words.length) return esc(msg);
    return String(msg).split(new RegExp('(' + words.join('|') + ')', 'gi')).map((p, i) => (i % 2 ? `<mark style="background:rgba(255,196,0,.35);color:inherit;border-radius:2px">${esc(p)}</mark>` : esc(p))).join('');
  };
  // 접힌 줄에서는 왼쪽 칸에 이미 있는 시각 · 등급을 빼고 할 말부터 보인다 (펼치면 원래 줄 그대로).
  // Spring Boot 기본 모양이면 스레드 이름도 빼고, 남긴 클래스는 짧은 이름만 흐리게 남긴다
  const brief = (line) => {
    const m = /^\[?(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?\]?\s*(?:\[?(?:TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|FATAL|CRITICAL)\]?[\s:]+)?/i.exec(line);
    const rest = m ? line.slice(m[0].length) : line;
    if (!rest.trim()) return hl(line);
    const boot = /^\d+ --- (?:\[[^\]]*\] )*([\w.$\[\]\/]+)\s+: (.*)$/.exec(rest);
    return boot ? `<span class="note">${esc(boot[1].split('.').pop())}</span> ${hl(boot[2])}` : hl(rest);
  };
  const rowHtml = (r, withTx) => {
    const open = st.open.has(r.id);
    const [cls, label] = LV[r.lv] || LV.info;
    return `<div class="lgRow" data-id="${r.id}" style="display:grid;grid-template-columns:var(--lcol,150px 54px minmax(0,1fr) auto);gap:10px;align-items:baseline;padding:4px 0;border-top:1px solid var(--border);cursor:pointer">` +
      `<span class="note mono">${fmtStamp(r.t)}</span>` +
      `<span class="st ${cls}">${label}</span>` +
      `<span class="mono" style="${open ? 'white-space:pre-wrap;word-break:break-all' : 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap'}">${open ? hl(r.msg) : brief(r.msg.split("\n")[0])}${!open && r.msg.includes("\n") ? ` <span class="note">+${r.msg.split("\n").length - 1}줄</span>` : ""}${open && r.src ? `<div class="note" style="margin-top:4px">파일: ${esc(r.src)}</div>` : ''}</span>` +
      `<span>${withTx && st.scope ? `<button class="chip" data-lgo="${r.kind}/${esc(r.name)}" title="이 대상의 로그로 갑니다">${esc(nameOf({ kind: r.kind, name: r.name }))}</button> ` : ''}${withTx && r.tx ? `<button class="chip" data-tx="${r.tx}" title="이 줄을 남긴 요청의 처리 과정을 엽니다">이 줄을 남긴 요청 →</button>` : withTx && r.web && r.f.path ? `<button class="chip" data-findtx="${r.id}" title="이 요청을 처리한 애플리케이션의 기록을 찾아 엽니다">앱에서 보기 →</button>` : ''}</span></div>` +
      (open && withTx ? `<div class="lgOpen">${Object.keys(r.f || {}).length ? `<dl class="kv">${Object.entries(r.f).map(([k, v]) => `<dt>${esc(k)}</dt><dd><button class="lnk mono" data-term="${esc(`${k}:${quote(v)}`)}" title="이 값이 든 줄만 봅니다">${esc(String(v))}</button></dd>`).join('')}</dl>` : ''}<div class="quick"><button class="chip" data-around="${r.id}">앞뒤 줄 보기</button><button class="chip" data-copyline="${r.id}">이 줄 복사</button>${r.src ? `<span class="note mono">${esc(r.src)}</span>` : ''}</div></div>` : '');
  };

  function render() {
    const el = box();
    const d = st.data;
    if (!el || !d) return;
    const count = { error: 0, warn: 0, info: 0, debug: 0 };
    d.hist.forEach((h) => { count[h.lv] = (count[h.lv] || 0) + h.n; });
    const span = periodText();
    const filtered = st.q || st.lv || st.src;
    const lead = el.querySelector('.lgLead');
    let tone = '';
    if (!d.total && !filtered) {
      lead.innerHTML = cur.kind === 'mw'
        ? d.linked ? `<b>${span} 동안 들어온 로그가 없습니다.</b> 이어 둔 파일에 새 줄이 붙으면 나타납니다.`
          : d.hidden ? '<b>이 로그를 보낸 서버를 볼 권한이 없습니다.</b> 관리자에게 물어보세요.'
            : `<b>아직 이어 둔 로그 파일이 없습니다.</b> 이 프로그램이 남기는 로그를 이으면 여기서 바로 찾아볼 수 있습니다. ${admin() ? '<button class="btn" type="button" data-mwlink>로그 잇기</button>' : '관리자가 "연결 설정"에서 이을 수 있습니다.'}`
        : cur.kind === 'app'
        ? `<b>${span} 동안 들어온 로그가 없습니다.</b> 애플리케이션이 화면(콘솔)에 찍는 줄은 Java · Node.js · Python 모두 저절로 들어옵니다. <b>파일에만 남기는 로그</b>는 그 서버에 설치한 서버 에이전트가 읽게 하세요 — <span class="mono">watching.conf</span> 에 <span class="mono">"logs": ["/app/logs/*.log"]</span> 를 넣으면 서버의 "로그" 메뉴에 나옵니다.`
        : `<b>${span} 동안 들어온 로그가 없습니다.</b> 이 서버에서 어떤 파일을 읽을지 정해 주세요 — 에이전트 폴더의 <span class="mono">watching.conf</span> 에 <span class="mono">"logs": ["/var/log/nginx/error.log", "/app/logs/*.log"]</span> 를 넣고 에이전트를 다시 시작하면, 그때부터 새로 붙는 줄이 들어옵니다.`;
    } else {
      tone = count.error ? ' critical' : count.warn ? ' warning' : '';
      lead.innerHTML = `${count.error ? '<span class="st critical">✕ 에러 있음</span>' : count.warn ? '<span class="st warning">! 경고 있음</span>' : '<span class="st ok">✓ 에러 없음</span>'} ` +
        `${span} 동안 ${filtered ? '조건에 맞는 ' : ''}로그 <b>${d.total.toLocaleString()}줄</b> — 에러 <b>${count.error.toLocaleString()}</b> · 경고 <b>${count.warn.toLocaleString()}</b>.` +
        (d.dropped ? ` <span class="note">너무 많이 쏟아져 ${d.dropped.toLocaleString()}줄은 저장하지 않았습니다 (10초에 3,000줄까지).</span>` : '');
    }
    for (const k of ['critical', 'warning']) lead.classList.toggle(k, tone.trim() === k);
    el.querySelector('.lgLv').innerHTML = [['', '전체'], ['error', '에러만'], ['warn+', '경고 이상']].map(([v, t]) => `<button class="chip" data-lv="${v}" aria-pressed="${st.lv === v}">${t}</button>`).join('');
    const pause = el.querySelector('.lgPause');
    pause.style.display = RANGE || FIXED ? 'none' : '';
    pause.textContent = st.paused ? '▶ 다시 따라가기' : '❚❚ 멈추기';
    pause.setAttribute('aria-pressed', st.paused);
    const src = el.querySelector('.lgSrc');
    if (d.srcs.filter((s) => s.src).length > 1) {
      src.style.display = '';
      src.innerHTML = '<option value="">모든 파일</option>' + d.srcs.filter((s) => s.src).map((s) => `<option value="${esc(s.src)}" ${st.src === s.src ? 'selected' : ''}>${esc(s.src.replace(/\\/g, '/').split('/').slice(-2).join('/'))} (${s.n.toLocaleString()})</option>`).join('');
    } else src.style.display = st.src ? '' : 'none';
    // 시간대별 줄 수 (막대 하나 = 한 구간, 색 = 등급)
    const n = Math.max(1, Math.ceil((d.to - d.from) / d.step));
    const buckets = Array.from({ length: n }, () => ({ error: 0, warn: 0, info: 0, debug: 0 }));
    d.hist.forEach((h) => { if (buckets[h.b]) buckets[h.b][h.lv] += h.n; });
    const peak = Math.max(1, ...buckets.map((b) => b.error + b.warn + b.info + b.debug));
    const col = LVC();
    el.querySelector('.lgHist').innerHTML = buckets.map((b, i) => {
      const sum = b.error + b.warn + b.info + b.debug;
      return `<div title="${fmtTime(d.from + i * d.step)} · ${sum}줄${b.error ? ` · 에러 ${b.error}` : ''}${b.warn ? ` · 경고 ${b.warn}` : ''}" style="flex:1;height:100%;display:flex;flex-direction:column-reverse;gap:1px">` +
        ['info', 'debug', 'warn', 'error'].filter((k) => b[k]).map((k) => `<i style="display:block;height:${Math.max(2, (b[k] / peak) * 100)}%;background:${col[k]};border-radius:2px"></i>`).join('') + '</div>';
    }).join('');
    el.querySelector('.lgAxis').innerHTML = `<span>${fmtStamp(d.from)}</span><span><i style="display:inline-block;width:8px;height:8px;background:${col.error};border-radius:2px"></i> 에러 <i style="display:inline-block;width:8px;height:8px;background:${col.warn};border-radius:2px;margin-left:8px"></i> 경고 <i style="display:inline-block;width:8px;height:8px;background:${col.info};border-radius:2px;margin-left:8px"></i> 정보 · 가장 많은 구간 ${peak.toLocaleString()}줄</span><span>${fmtStamp(d.to)}</span>`;
    const sc = el.querySelector('.lgScope'), g = metaOf({ kind: cur.kind, name: cur.name }).group;
    const opts = `<option value="">이 대상에서</option>${g ? `<option value="group">묶음 "${esc(g)}" 전체에서</option>` : ''}<option value="all">모든 대상에서</option>`;
    if (sc.dataset.html !== opts) { sc.dataset.html = opts; sc.innerHTML = opts; }
    sc.value = st.scope;
    renderFields();
    if (d.names && d.names.length > 1) lead.innerHTML += `<div class="quick" style="margin-top:6px"><span class="note">대상별</span>${d.names.slice(0, 12).map((x) => `<button class="chip" data-lgo="${x.kind}/${esc(x.name)}">${esc(nameOf({ kind: x.kind, name: x.name }))} <b>${x.n.toLocaleString()}</b>${x.err ? ` <span class="st critical">에러 ${x.err.toLocaleString()}</span>` : ''}</button>`).join('')}</div>`;
    if (st.around) {
      const a = st.around;
      el.querySelector('.lgList').innerHTML = `<div class="quick" style="margin-bottom:8px"><button class="btn" data-back="1">← 찾은 목록으로</button><span class="note"><b>${esc(nameOf({ kind: a.kind, name: a.name }))}</b>${a.src ? ' · ' + esc(a.src) : ''} 에서 그 줄의 앞뒤 ${a.rows.length - 1}줄 · 위가 먼저 남은 줄</span></div>` + a.rows.map((r) => (r.id === a.id ? '<div class="lgMark">' : '<div>') + rowHtml(r, false) + '</div>').join('');
      el.querySelector('.lgMore').innerHTML = ''; renderRules();
      const mk = el.querySelector('.lgMark'); if (mk && !a.seen) { a.seen = true; mk.scrollIntoView({ block: 'center' }); }
      return;
    }
    el.querySelector('.lgList').innerHTML = st.rows.length
      ? st.rows.map((r) => rowHtml(r, true)).join('')
      : `<div class="empty">${filtered ? '조건에 맞는 줄이 없습니다. 찾을 말을 줄이거나 기간을 넓혀 보세요.' : '아직 로그가 없습니다.'}</div>`;
    el.querySelector('.lgMore').innerHTML = st.rows.length < d.total ? `<button class="chip" data-more="1">더 예전 것 보기 (${st.rows.length.toLocaleString()} / ${d.total.toLocaleString()}줄)</button>` : st.rows.length ? `<span class="note">${st.rows.length.toLocaleString()}줄 모두 표시 · 줄을 누르면 전체 내용이 펼쳐집니다</span>` : '';
    renderRules();
  }

  const EVERY = { app: '모든 애플리케이션', server: '모든 서버', mw: '모든 미들웨어' };
  const LEVEL_NAME = { warning: '주의', serious: '경고', critical: '심각' };
  function renderRules() {
    const el = box();
    if (!el || !el.firstChild) return;
    const mine = st.rules.filter((r) => (r.kind ? r.kind === cur.kind : cur.kind !== 'mw') && (!r.target || r.target === cur.name));
    const list = st.noRules ? '<div class="note">일부 대상만 볼 수 있는 계정에서는 로그 알림 목록을 볼 수 없습니다. 관리자에게 물어보세요.</div>' : mine.length
      ? '<table class="rules"><thead><tr><th>이름</th><th>찾는 말</th><th>범위</th><th>등급</th><th>지금</th><th></th></tr></thead><tbody>' +
        mine.map((r) => {
          const f = r.firing.find((x) => x.kind === cur.kind && x.name === cur.name);
          return `<tr><td>${esc(r.name)}</td><td class="mono">${esc(r.pattern)}${r.regex ? ' <span class="note">정규식</span>' : ''}</td><td>${r.target ? '이 대상만' : r.kind ? EVERY[r.kind] : '모든 대상'}</td><td>${LEVEL_NAME[r.level]}</td>` +
            `<td>${f ? `<span class="st critical">✕ 발생 중</span> <span class="note">${f.n}줄</span>` : '<span class="st ok">✓ 조용함</span>'}</td><td>${admin() ? `<button class="chip" data-del="${r.id}">지우기</button>` : ''}</td></tr>`;
        }).join('') + '</tbody></table>'
      : '<div class="note">아직 정한 것이 없습니다. 예: <span class="mono">OutOfMemory</span>, <span class="mono">Connection refused</span>, <span class="mono">결제 실패</span></div>';
    const form = admin()
      ? '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px">' +
        `<input class="inp lgRP" placeholder="찾을 말 (대소문자 구분 없음)" style="flex:1;min-width:200px" value="${esc((st.q.match(/\S*"[^"]+"|\S+/g) || []).filter((w) => !/^-|^[A-Za-z_][\w.\-]*(?:[<>]=?|[:=])/.test(w)).join(' ').replace(/"/g, ''))}">` +
        '<label class="note" title="정규식으로 찾습니다. 모르면 끄세요."><input type="checkbox" class="lgRR"> 정규식</label>' +
        '<select class="inp lgRL"><option value="warning">주의</option><option value="serious" selected>경고</option><option value="critical">심각</option></select>' +
        `<select class="inp lgRS"><option value="one">${esc(cur.name)} 에서만</option><option value="kind">${EVERY[cur.kind]}에서</option></select>` +
        '<button class="chip lgRAdd">알림 추가</button><span class="note lgRMsg"></span></div>'
      : '<div class="note" style="margin-top:8px">보기 전용 계정은 추가하거나 지울 수 없습니다.</div>';
    const holder = el.querySelector('.lgRules');
    // 같은 대상의 입력 칸은 다시 그리지 않는다 (적던 내용이 지워지지 않게)
    if (holder.querySelector('.lgRList') && !!holder.querySelector('.lgRP') === !!admin()) { holder.querySelector('.lgRList').innerHTML = list; return; }
    holder.innerHTML = `<div class="lgRList">${list}</div>${form}`;
  }
  async function saveRules(next) {
    const res = await postJson('/api/log-rules', { rules: next });
    if (res && res.ok) { st.rules = res.rules; renderRules(); }
    return res;
  }

  document.addEventListener('click', async (e) => {
    const txb = e.target.closest('button[data-tx]');
    if (txb && e.target.closest('.logsBox')) {
      const id = txb.dataset.tx;
      // 서버 로그의 줄이어도 그 요청을 처리한 애플리케이션으로 간다
      const x = await fetch('/api/tx/' + encodeURIComponent(id)).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (!x || !x.agent) return tell('이 요청의 기록이 보관 기간이 지나 지워졌습니다.');
      go('app', x.agent, 'tx');
      return openDrawer([[x.id, x.end, x.elapsed, x.error ? 1 : 0, x.service, x.sqlTime, x.apiTime]], '이 로그를 남긴 요청');
    }
    if (!here() || !e.target.closest('.logsBox')) return;
    if (e.target.closest('[data-mwlink]')) return window.openMwLink();
    const ftx = e.target.closest('button[data-findtx]');
    if (ftx) return window.openLogTx(ftx.dataset.findtx);
    const lv = e.target.closest('button[data-lv]');
    if (lv) { st.lv = lv.dataset.lv; return load(true); }
    if (e.target.closest('.lgPause')) { st.paused = !st.paused; if (!st.paused) return load(true); return render(); }
    if (e.target.closest('button[data-more]')) return more();
    const tm = e.target.closest('[data-term]'), by = e.target.closest('[data-by]'), ar = e.target.closest('[data-around]'), cp = e.target.closest('[data-copyline]'), lgo = e.target.closest('[data-lgo]');
    if (tm) return addTerm(tm.dataset.term);
    if (by) { st.by = st.by === by.dataset.by ? '' : by.dataset.by; st.stat = null; renderFields(); if (st.by) stat(); return; }
    if (lgo) { const i = lgo.dataset.lgo.indexOf('/'), q = st.q, lv = st.lv; go(lgo.dataset.lgo.slice(0, i), lgo.dataset.lgo.slice(i + 1), 'logs'); st.keep = { q, lv }; return; }
    if (e.target.closest('[data-back]')) { st.around = null; return render(); }
    if (cp) { const r = st.rows.find((x) => x.id === Number(cp.dataset.copyline)); if (r) navigator.clipboard.writeText(r.msg).then(() => { cp.textContent = '✓ 복사했습니다'; }, () => { cp.textContent = '복사하지 못했습니다'; }); return; }
    if (ar) {
      const r = await fetch('/api/log-around?id=' + ar.dataset.around).then((x) => x.json()).catch(() => null);
      if (!r || !r.rows) return tell((r && r.error) || '앞뒤 줄을 읽지 못했습니다');
      st.around = r; st.paused = true; return render();
    }
    const del = e.target.closest('button[data-del]');
    if (del) return saveRules(st.rules.filter((r) => r.id !== del.dataset.del));
    if (e.target.closest('.lgRAdd')) {
      const el = box();
      const pattern = el.querySelector('.lgRP').value.trim();
      const msg = el.querySelector('.lgRMsg');
      if (!pattern) { msg.textContent = '찾을 말을 적어 주세요.'; return; }
      const regex = el.querySelector('.lgRR').checked;
      if (regex) { try { new RegExp(pattern); } catch { msg.textContent = '정규식이 올바르지 않습니다. 잘 모르면 "정규식"을 끄세요.'; return; } }
      const one = el.querySelector('.lgRS').value === 'one';
      const before = st.rules.length;
      await saveRules([...st.rules, { name: pattern, pattern, regex, level: el.querySelector('.lgRL').value, kind: cur.kind, target: one ? cur.name : '' }]);
      box().querySelector('.lgRules').innerHTML = '';
      renderRules();
      box().querySelector('.lgRMsg').textContent = st.rules.length > before ? '추가했습니다. 이제부터 들어오는 줄에 적용됩니다.' : '추가하지 못했습니다 (최대 30개).';
      return;
    }
    const row = e.target.closest('.lgRow');
    if (row && !window.getSelection().toString()) {
      const id = Number(row.dataset.id);
      st.open.has(id) ? st.open.delete(id) : st.open.add(id);
      st.paused = st.open.size > 0 || st.paused; // 읽는 동안 목록이 밀리지 않게 한다
      render();
    }
  });

  setInterval(() => {
    if (!here()) { st.key = ''; return; }
    const key = `${cur.kind}|${cur.name}|${RANGE}|${FIXED ? FIXED.from : ''}`;
    if (key !== st.key) { st.key = key; st.q = st.keep ? st.keep.q : ''; st.lv = st.keep ? st.keep.lv : ''; st.keep = null; st.src = ''; st.scope = ''; st.around = null; st.by = ''; st.paused = false; st.data = null; const el = box(); if (el) el.innerHTML = ''; load(true); loadRules(); }
  }, 300);
  setInterval(() => { if (here() && !st.paused && !RANGE && !FIXED) load(false); }, 3000);
  setInterval(() => { if (here()) loadRules(); }, 10000);

})();
