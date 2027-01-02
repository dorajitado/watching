// 요청 상세의 탭들. 보이는 탭은 다섯 (한눈에 · 실행 순서 · 거쳐 간 서비스 · SQL · 호출 요약 · 로그 · 스택), 그 안에서 보는 방법을 바꾼다
// "한눈에" 탭(요청 정보 · 호출 그림)은 request-view.js, "트리 뷰"는 flow-view.js 가 그린다.
(() => {
  const ms = (v) => (v == null ? '–' : v >= 1000 ? `${(v / 1000).toFixed(2)}s` : v >= 10 ? `${Math.round(v)}ms` : v >= 0.05 ? `${Math.round(v * 10) / 10}ms` : v > 0 ? '<0.1ms' : '0ms');
  const kb = (v) => fmtBytes(v * 1024);
  const cnt = (n) => Number(n).toLocaleString('ko-KR');
  const KIND = { method: ['함수', 'var(--fl-fn)'], sql: ['SQL', 'var(--blue)'], api: ['외부 호출', 'var(--orange)'], conn: ['DB 연결', 'var(--s4)'], stk: ['스택', 'var(--s5)'], log: ['로그', 'var(--axis)'], http: ['요청', 'var(--fl-api)'], redis: ['Redis', 'var(--orange)'], mongodb: ['MongoDB', 'var(--orange)'], rabbitmq: ['RabbitMQ', 'var(--orange)'], kafka: ['Kafka', 'var(--orange)'] };
  // 외부 호출 가운데 HTTP 가 아닌 것(Redis · MongoDB · 메시지 큐)은 제품 이름으로 부른다. 이름표가 있으니 문장에서는 제품 이름을 뺀다
  const kk = (s) => (s.kind && KIND[s.kind] ? s.kind : s.t);
  const nameOf = (s) => (kk(s) === s.t ? s.name : String(s.name).replace(/^(Redis|MongoDB|RabbitMQ|Kafka) /, ''));
  const badge = (k) => `<span class="badge" style="background:${(KIND[k] || KIND.method)[1]}">${(KIND[k] || KIND.method)[0]}</span>`;
  const clock = (t) => { const d = new Date(t), p = (n, w = 2) => String(n).padStart(w, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`; };
  const day = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

  // ---------- 셈 (화면과 떼어 시험한다) ----------
  // 일어난 순서대로 한 줄씩. gap: 앞 단계가 끝난 뒤(함수는 시작한 뒤) 이 단계가 시작할 때까지 기록이 없는 시간
  function timeline(x, logs) {
    const ev = x.steps.map((s, i) => ({ k: s.t, off: s.off, el: s.el, s, i }));
    (x.stk || []).forEach((v) => ev.push({ k: 'stk', off: v.off, stk: v }));
    for (const r of logs || []) ev.push({ k: 'log', off: Math.max(0, r.t - x.start), log: r });
    ev.sort((a, b) => a.off - b.off);
    const depth = [];
    x.steps.forEach((s, i) => { depth[i] = s.p !== undefined && s.p < i ? depth[s.p] + 1 : 0; });
    let last = 0;
    for (const e of ev) {
      if (!e.s) continue;
      e.d = depth[e.i];
      e.gap = Math.max(0, e.off - last);
      last = Math.max(last, e.k === 'method' ? e.off : e.off + e.el);
    }
    return { rows: ev, tail: Math.max(0, x.elapsed - last) };
  }

  // 같은 SQL · 같은 주소끼리 모은다
  function group(x, kind) {
    const m = new Map();
    x.steps.forEach((s, i) => {
      if (kind === 'mq' ? kk(s) === s.t : kind === 'api' ? s.t !== 'api' || kk(s) !== 'api' : s.t !== kind) return;
      const name = kind === 'api' ? String(s.name).split('?')[0] : s.name, key = `${s.target || ''}\n${name}`;
      const r = m.get(key) || m.set(key, { on: s.target || '', name, n: 0, sum: 0, max: 0, rows: null, fe: 0, err: 0, st: new Map(), list: [] }).get(key);
      const w = Math.max(1, s.n || 1);
      r.n += w; r.sum += s.el; r.max = Math.max(r.max, s.el);
      if (s.rows != null) r.rows = (r.rows || 0) + s.rows;
      if (s.fe) r.fe += s.fe;
      if (s.err) r.err++;
      if (s.status) r.st.set(s.status, (r.st.get(s.status) || 0) + 1);
      r.list.push(i);
    });
    const out = [...m.values()];
    for (const r of out) r.avg = r.sum / r.n;
    return out.sort((a, b) => b.sum - a.sum);
  }

  // SQL 의 ? · $1 자리에 실제로 넣은 값을 채운다. 수가 맞지 않으면(글자로 적힌 값도 ? 로 가려져 있다) 채우지 않고 null
  function fill(s) {
    const v = s.params, text = String(s.raw || s.name);
    if (!Array.isArray(v) || !v.length) return s.raw ? text : null;
    const lit = (p) => (p === null ? 'NULL' : typeof p === 'number' || typeof p === 'boolean' ? String(p) : `'${String(p).replace(/'/g, "''")}'`);
    if (/\$\d/.test(text)) return text.replace(/\$(\d+)/g, (m, n) => (n >= 1 && n <= v.length ? lit(v[n - 1]) : m));
    // 따옴표 안의 ? 는 자리 표시가 아니다
    const parts = text.split(/('(?:[^']|'')*')/), marks = parts.reduce((a, p, i) => a + (i % 2 ? 0 : p.split('?').length - 1), 0);
    if (marks !== v.length) return null;
    let k = 0;
    return parts.map((p, i) => (i % 2 ? p : p.replace(/\?/g, () => lit(v[k++])))).join('');
  }

  // 멀티 트랜잭션: 부른 순서대로 줄을 세우고, 서비스가 스스로 쓴 시간을 구한다 (동시에 부른 것은 겹치는 시간을 한 번만 뺀다)
  function chain(rows) {
    const byId = new Map(rows.map((r) => [r.id, r])), kids = new Map(), roots = [];
    for (const r of rows) {
      if (r.at === undefined) r.at = r.start;
      const p = r.parent ? byId.get(String(r.parent).slice(0, 12)) : null;
      if (p && p !== r) (kids.get(p.id) || kids.set(p.id, []).get(p.id)).push(r); else roots.push(r);
    }
    for (const r of rows) {
      let used = 0, to = r.at;
      for (const k of [...(kids.get(r.id) || [])].sort((a, b) => a.at - b.at)) { const a = Math.max(k.at, to), b = Math.min(k.at + k.elapsed, r.at + r.elapsed); if (b > a) { used += b - a; to = b; } }
      r.own = Math.max(0, r.elapsed - used);
      r.net = r.viaEl != null ? Math.max(0, r.viaEl - r.elapsed) : null;
    }
    const order = [], seen = new Set();
    const walk = (r, d) => { if (seen.has(r.id)) return; seen.add(r.id); order.push([r, d]); (kids.get(r.id) || []).sort((a, b) => a.at - b.at).forEach((k) => walk(k, d + 1)); };
    roots.sort((a, b) => a.at - b.at).forEach((r) => walk(r, 0));
    rows.forEach((r) => walk(r, 0)); // 서로를 가리키는 잘못된 기록도 빠뜨리지 않는다
    const t0 = Math.min(...rows.map((r) => r.at)), t1 = Math.max(...rows.map((r) => r.at + r.elapsed));
    return { order, kids, roots, byId, t0, span: Math.max(1, t1 - t0) };
  }

  // 스택 한 줄이 내 코드인가. 라이브러리 · 실행 환경의 줄은 흐리게 보인다
  const LIB = /\(<generated>\)|^(java|javax|jdk|sun|com\.sun|jakarta|org\.(springframework|apache|hibernate|postgresql|mariadb|jboss|wildfly|undertow|xnio|eclipse|slf4j|h2|mybatis|thymeleaf|aspectj|quartz|redisson|mongodb)|io\.(netty|undertow|lettuce|micrometer|r2dbc|smallrye|quarkus|grpc)|com\.(zaxxer|mysql|microsoft|fasterxml|google|squareup|netflix|alibaba|rabbitmq)|oracle|okhttp3|okio|redis|reactor|rx|kotlin|kotlinx|scala|groovy|ch\.qos|net\.sf|ognl|feign|redis\.clients)\.|\((node:|[a-z0-9_.\-]+\/[^)]*(gunicorn|flask|werkzeug|django|starlette|uvicorn|asyncio)|<frozen|(flask|werkzeug|django|starlette|uvicorn|gunicorn|fastapi|requests|urllib3|sqlalchemy|pymysql|psycopg2?|anyio|httpx|httpcore|aiohttp|sqlite3|threading|socket|ssl|http|concurrent|selectors|socketserver)[/.]|\/usr\/(local\/)?lib\/|\/bin\/(gunicorn|uvicorn|celery|uwsgi|flask|python[\d.]*):)/;
  const mine = (line) => !LIB.test(line) && !/^\[/.test(line);

  // 라이브러리 줄이 길게 이어지면 가장 안쪽 두 줄만 남기고 접는다 (내 코드가 화면 밖으로 밀려나지 않게)
  function stackHtml(text, all) {
    const lines = text.split('\n'), cls = (l) => (mine(l) ? 'my' : /^\[/.test(l) ? 'wait' : ''), one = (l) => `<span class="${cls(l)}">${esc(l)}</span>`, out = [];
    for (let i = 0; i < lines.length;) {
      let j = i;
      while (j < lines.length && !cls(lines[j])) j++;
      if (all || j - i <= 5 || !lines.some(mine)) { for (const end = Math.max(j, i + 1); i < end; i++) out.push(one(lines[i])); continue; }
      const keep = i ? 0 : 2; // 맨 안쪽은 무엇을 기다리는지 보여 주므로 두 줄 남긴다
      for (let k = 0; k < keep; k++) out.push(one(lines[i + k]));
      out.push(`<button class="more" type="button" data-more>… 라이브러리 ${j - i - keep}줄 펼치기</button>`);
      i = j;
    }
    return out.join('\n');
  }
  const NET = /(Net\.poll|socketRead0|EPoll\.wait|KQueue\.poll|WEPoll\.wait|NioSocketImpl|SocketDispatcher|accept0|FileDispatcherImpl)/;
  const stateOf = (v) => (v.st === 'RUNNABLE' && NET.test(v.s.split('\n').slice(0, 4).join('\n')) ? '네트워크 응답을 기다리는 중' : { RUNNABLE: '실행 중', WAITING: '기다리는 중', TIMED_WAITING: '정해진 시간만큼 기다리는 중', BLOCKED: '잠금을 기다리는 중' }[v.st] || v.st || '');

  // ---------- 공통 부품 ----------
  // 통계 화면의 그 항목으로 가는 버튼 (누르는 일은 아래 wire 에서 한꺼번에 받는다)
  const toStats = (x, tab, q, text, app) => `<button class="lnk" type="button" data-app="${esc(app || x.agent)}" data-stat="${tab}" data-q="${esc(String(q).slice(0, 200))}">${text}</button>`;
  function save(name, text, type = 'text/plain') {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  async function copy(b, text) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch { // http 로 연 화면에는 클립보드 기능이 없다
      const t = document.createElement('textarea'); t.value = text; t.style.cssText = 'position:fixed;opacity:0'; document.body.append(t); t.select();
      try { ok = document.execCommand('copy'); } catch { /* 아래에서 알린다 */ } t.remove();
    }
    const was = b.dataset.was || (b.dataset.was = b.textContent);
    b.textContent = ok ? '✓ 복사했습니다' : '복사하지 못했습니다';
    setTimeout(() => { b.textContent = was; }, 1800);
  }
  const fileOf = (x, ext) => `watching-${String(x.service).replace(/[^\w가-힣]+/g, '_').replace(/^_|_$/g, '').slice(0, 40)}-${x.id}.${ext}`;

  // 제목을 누르면 정렬되고 줄을 누르면 펼쳐지는 표. 좁은 곳에서는 줄마다 이름 한 줄 + 값 한 줄로 바뀐다
  // cols: { t: 제목, v(r): 정렬 · 내려받기에 쓰는 값, h(r): 보이는 모양, main: 이름 칸, num, tip }
  function grid(host, cols, rows, o = {}) {
    let by = o.sort === undefined ? -1 : o.sort, desc = true;
    const open = new Set();
    const draw = () => {
      const list = by < 0 ? rows : [...rows].sort((a, b) => { const p = cols[by].v(a), q = cols[by].v(b), c = p == null ? (q == null ? 0 : -1) : q == null ? 1 : typeof p === 'number' && typeof q === 'number' ? p - q : String(p).localeCompare(String(q), 'ko'); return desc ? -c : c; });
      host.innerHTML = `<div class="gtw"><table class="gt"><thead><tr>${cols.map((c, i) => `<th class="${c.num ? 'num' : ''}${c.main ? ' main' : ''}" aria-sort="${by === i ? (desc ? 'descending' : 'ascending') : 'none'}"><button type="button" data-by="${i}"${c.tip ? ` title="${esc(c.tip)}"` : ''}>${c.t}${by === i ? (desc ? ' ▾' : ' ▴') : ''}</button></th>`).join('')}</tr></thead><tbody>${list.map((r) => {
        const at = rows.indexOf(r);
        return `<tr data-row="${at}" class="${o.cls ? o.cls(r) : ''}${o.more ? ' can' : ''}">${cols.map((c) => { const v = c.v(r); return `<td class="${c.num ? 'num' : ''}${c.main ? ' main' : ''}${v == null || v === '' ? ' none' : ''}" data-l="${esc(c.t)}">${c.h ? c.h(r) : v == null || v === '' ? '–' : esc(v)}</td>`; }).join('')}</tr>` + (open.has(at) ? `<tr class="gtm"><td colspan="${cols.length}">${o.more(r)}</td></tr>` : '');
      }).join('')}</tbody></table></div>`;
    };
    host.onclick = (e) => {
      const h = e.target.closest('[data-by]');
      if (h) { const i = Number(h.dataset.by); if (by === i) desc = !desc; else { by = i; desc = !!cols[i].num; } return draw(); }
      const c = e.target.closest('[data-copy]');
      if (c) return copy(c, host.querySelector(`#${c.dataset.copy}`).textContent);
      if (e.target.closest('button, a, .gtm') || String(getSelection())) return;
      const tr = e.target.closest('tr[data-row]');
      if (!tr) return;
      const i = Number(tr.dataset.row);
      if (o.pick) return o.pick(rows[i]);
      if (o.more) { open.has(i) ? open.delete(i) : open.add(i); draw(); }
    };
    draw();
    const cell = (v) => { const s = v == null ? '' : typeof v === 'number' ? String(Math.round(v * 100) / 100) : String(v); return `"${(/^[=+\-@]/.test(s) && typeof v !== 'number' ? "'" + s : s).replace(/"/g, '""')}"`; };
    return { csv: () => [cols.map((c) => cell(c.t)), ...rows.map((r) => cols.map((c) => cell(c.v(r))))].map((l) => l.join(',')).join('\r\n') };
  }

  // ---------- 탭 ----------
  // 다른 요청으로 옮겨도 보던 탭을 그대로 둔다 (같은 자리를 견주기 쉽게). 새 창은 트리를 크게 보려고 연 것이다
  const memo = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch { return null; } };
  let last = TREE_ID ? location.hash.split('/')[3] || 'tree' : memo('wTxTab') || 'look'; // 새 창은 열 때 보던 탭으로
  const st = { x: null, box: null, logs: null, trace: null, made: null, flow: null };
  const count = (x, k) => x.steps.reduce((a, s) => a + ((k === 'mq' ? kk(s) !== s.t : kk(s) === k) ? s.n || 1 : 0), 0);
  const prods = (x) => [...new Set(x.steps.map(kk))].filter((k) => ['redis', 'mongodb', 'rabbitmq', 'kafka'].includes(k)).map((k) => KIND[k][0]);
  function tabs(x) {
    const t = [['look', '한눈에', null, 'look']];
    if (x.steps.length || x.trace) t.push(['tree', '트리', null, 'flow', '트리 뷰: 부른 관계대로 — API → 함수 → SQL → 외부 호출']);
    if (x.steps.length) t.push(['step', '표', x.steps.length + (x.moreSteps || 0), 'flow', '테이블 뷰: 실행된 순서대로 한 줄씩']);
    if (x.trace && (st.trace ? st.trace.length > 1 : last === 'multi')) t.push(['multi', '거쳐 간 서비스', st.trace ? st.trace.length : null, 'multi']);
    if (x.steps.length) t.push(['sql', 'SQL', count(x, 'sql'), 'sum', 'SQL 요약'], ['fn', '함수', st.flow ? st.flow.fns().filter((r) => !r.top).length : count(x, 'method'), 'sum', '메소드 요약'], ['api', 'HTTP 호출', count(x, 'api'), 'sum', 'HTTP Call 요약'], ...(prods(x).length ? [['mq', prods(x).join(' · '), count(x, 'mq'), 'sum']] : []));
    t.push(['log', '로그', st.logs ? st.logs.length : null, 'log', '트랜잭션 로그: 이 요청이 남긴 로그']);
    if (!x.sampledOut) t.push(['stk', '스택', (x.stk || []).length, 'log', '액티브 스택: 처리하는 동안 멈춰 있던 코드 자리']);
    return t;
  }
  // 보이는 탭: [이름표, 이름, 풍선 도움말]. 탭 안의 화면이 여럿이면 탭 아래에 바꾸는 단추가 나온다
  const MAIN = [['look', '한눈에', '요청 정보와 레코드 요약'], ['flow', '실행 순서', '트리 뷰 · 테이블 뷰'], ['multi', '거쳐 간 서비스', '멀티 트랜잭션'], ['sum', 'SQL · 호출 요약', 'SQL · 메소드 · HTTP Call 요약'], ['log', '로그 · 스택', '트랜잭션 로그 · 액티브 스택']];
  const mainOf = (x, id) => (tabs(x).find((t) => t[0] === id) || [])[3] || 'look';
  const seen = {}; // 탭마다 마지막으로 보던 화면
  function bar(x) {
    const list = tabs(x), now = mainOf(x, last);
    return MAIN.filter(([m]) => list.some((t) => t[3] === m)).map(([m, name, tip]) => {
      const n = m === 'multi' ? list.find((t) => t[3] === m)[2] : null, on = m === now;
      return `<button type="button" role="tab" data-main="${m}" title="${tip}" aria-selected="${on}"${on ? '' : ' tabindex="-1"'}>${name}${n == null ? '' : ` <span class="n">${cnt(n)}</span>`}</button>`;
    }).join('') + (TREE_ID ? '' : '<button type="button" class="twin" data-win title="이 요청만 새 창에서 크게 봅니다 (지금 보는 탭으로 열립니다)">⧉ 새 창에서 크게 보기</button>');
  }
  function subbar(x) {
    const now = mainOf(x, last), list = tabs(x).filter((t) => t[3] === now);
    return list.length < 2 ? '' : `<span class="seg" role="group" aria-label="보는 방법">${list.map(([id, name, n, , tip]) => `<button type="button" data-tab="${id}" aria-pressed="${id === last}"${tip ? ` title="${tip}"` : ''} class="${n === 0 ? 'zero' : ''}">${name}${n == null ? '' : ` <span class="n">${cnt(n)}</span>`}</button>`).join('')}</span>`;
  }

  // 요청 상세의 뼈대. look · tree: 바로 그려 두는 "한눈에" · "트리 뷰" 탭의 내용
  function shell(x, look, tree = '') {
    st.x = x; st.logs = null; st.trace = null; st.flow = null; st.picked = st.pinned = st.clear = null; st.made = new Set(['look', 'tree']);
    if (!tabs(x).some(([id]) => id === last)) last = 'look';
    return backBtn(x) + `<div class="txtabs" role="tablist" aria-label="요청 상세">${bar(x)}</div><div class="txsub quick gtbar">${subbar(x)}</div>` + ['look', 'all', 'step', 'tree', 'multi', 'stk', 'fn', 'sql', 'api', 'mq', 'log'].map((id) => `<div class="txpane" role="tabpanel" data-pane="${id}"${id === last || (id === 'all' && last === 'look') ? '' : ' hidden'}>${id === 'look' ? look : id === 'tree' ? tree : ''}</div>`).join('');
  }
  const pane = (id) => st.box.querySelector(`[data-pane="${id}"]`);
  function show(id, keep = true) { // keep: 사람이 고른 탭만 다음을 위해 기억한다
    if (id === 'all') id = 'look'; // 레코드 요약은 "한눈에"의 아래쪽에 있다
    const moved = mainOf(st.x, last) !== mainOf(st.x, id);
    last = id;
    seen[mainOf(st.x, id)] = id;
    if (!TREE_ID && keep) memo('wTxTab', id);
    retab();
    st.box.querySelectorAll('.txpane').forEach((p) => { p.hidden = p.dataset.pane !== id && !(id === 'look' && p.dataset.pane === 'all'); });
    for (const k of id === 'look' ? ['look', 'all'] : [id]) if (!st.made.has(k)) { st.made.add(k); PANE[k](pane(k), st.x); }
    if (moved && st.slim) st.slim();
  }
  function retab() {
    const b = st.box && st.box.querySelector('.txtabs');
    if (!b) return;
    const s = st.box.querySelector('.txsub'), at = document.activeElement, main = b.contains(at), tab = s.contains(at) && at.dataset.tab;
    b.innerHTML = bar(st.x); s.innerHTML = subbar(st.x); s.hidden = !s.firstChild;
    const f = main ? b.querySelector('[aria-selected="true"]') : tab ? s.querySelector(`[data-tab="${tab}"]`) : null;
    if (f) f.focus();
  }
  const open1 = (m) => { const l = tabs(st.x).filter((t) => t[3] === m).map((t) => t[0]); show(l.includes(seen[m]) ? seen[m] : l[0]); };
  function wire(box, x, flow) {
    st.box = box; st.flow = flow;
    retab();
    const b = box.querySelector('.txtabs'), high = () => box.style.setProperty('--tabh', `${b.offsetHeight - 13}px`); // 트리의 버튼 줄이 탭 바로 아래에 붙게 한다
    high(); new ResizeObserver(high).observe(b);
    b.addEventListener('click', (e) => { if (e.target.closest('[data-win]')) return window.openTree(st.x.id, last); const t = e.target.closest('[data-main]'); if (t) open1(t.dataset.main); });
    box.querySelector('.txsub').addEventListener('click', (e) => { const t = e.target.closest('[data-tab]'); if (t) show(t.dataset.tab); });
    b.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const l = [...b.querySelectorAll('[data-main]')], i = l.indexOf(document.activeElement), n = l[(i + (e.key === 'ArrowRight' ? 1 : -1) + l.length) % l.length];
      if (i < 0 || !n) return;
      open1(n.dataset.main);
    });
    const head = box.querySelector('.txhead'), slim = box.querySelector('[data-slim]');
    if (slim) {
      // "한눈에"가 아닌 탭에서는 요약을 한 줄로 접어, 고른 내용이 바로 보이게 한다 (단추로 다시 펼 수 있다)
      const set = (on) => { head.classList.toggle('slim', on); slim.setAttribute('aria-expanded', !on); slim.textContent = on ? '요약 펼치기' : '요약 접기'; };
      st.slim = () => set(mainOf(x, last) !== 'look' || memo('wTxSlim') === '1');
      st.slim();
      slim.addEventListener('click', () => { const on = !head.classList.contains('slim'); if (mainOf(x, last) === 'look') memo('wTxSlim', on ? '1' : '0'); set(on); });
    }
    const back = box.querySelector('[data-back]');
    if (back) back.onclick = () => { const b = trail.pop(); mt = b.mt; last = b.tab; loadTx(b.id); };
    box.onclick = (e) => { const f = e.target.closest('[data-path-copy]'); if (f) return copy(f, f.dataset.pathCopy); const s = e.target.closest('[data-stat]'); if (s) window.statsFor(s.dataset.app || x.agent, s.dataset.stat, s.dataset.q); };
    box.querySelectorAll('[data-totab]').forEach((t) => t.addEventListener('click', () => show(t.dataset.totab)));
    { const y = box.scrollTop; show(last, false); box.scrollTop = y; } // 보던 탭을 여느라 맨 위의 결론이 밀려 올라가지 않게
    loadLogs(x);
  }
  const empty = (title, why) => `<div class="empty">${title}${why ? `<br><span class="note">${why}</span>` : ''}</div>`;

  // ---------- 맨 위의 자원 요약 ----------
  function facts(x) {
    const f = [];
    if (x.cpu != null) f.push(['CPU', ms(x.cpu), '이 요청을 처리한 스레드가 CPU 를 실제로 쓴 시간입니다. 걸린 시간보다 훨씬 작으면 대부분 기다린 것입니다']);
    if (x.mem) f.push(['메모리 할당', kb(x.mem), '이 요청을 처리하며 새로 만든 객체의 크기입니다. 크면 GC 가 자주 일어납니다']);
    if (x.dbc >= 1) f.push(['DB 연결 대기', ms(x.dbc), '커넥션 풀에서 연결을 받기까지 기다린 시간입니다. 길면 풀이 모자란 것입니다']);
    if (x.fetchN) f.push(['조회한 행', `${cnt(x.fetchN)}행`, x.fetch >= 0.1 ? `결과를 읽는 데 ${ms(x.fetch)}` : '애플리케이션이 DB 에서 읽어 간 줄의 수']);
    if (x.inst) f.push(['서버', x.inst, '이 요청을 처리한 서버(프로세스)입니다']);
    return f.length ? `<div class="txfacts">${f.map(([k, v, t]) => `<span title="${esc(t)}"><i>${k}</i> <b>${esc(v)}</b></span>`).join('')}</div>` : '';
  }

  // ---------- 테이블 뷰 ----------
  const see = { only: '', q: '', logs: false, res: memo('wStepRes') === '1', abs: false, dg: memo('wStepDg') !== '0' };
  // 위쪽 그림: 어떤 단계가 언제부터 얼마나 걸렸나. 종류마다 한 줄이고, 누르면 표의 그 줄로 간다
  function diagram(x) {
    const all = Math.max(1, x.elapsed), pct = (v) => Math.max(0, Math.min(100, (v / all) * 100)), box = (s) => { const l = pct(s.off); return `left:${Math.min(l, 99.7)}%;width:${Math.min(100 - l, pct(s.el))}%`; };
    const depth = []; x.steps.forEach((s, i) => { depth[i] = s.p !== undefined && s.p < i && x.steps[s.p].t === 'method' ? depth[s.p] + 1 : 0; });
    const tip = (s, i) => esc(`${i + 1}번 · ${(KIND[kk(s)] || KIND.method)[0]} · ${String(nameOf(s)).slice(0, 160)}\n+${ms(s.off)} 시작 · ${ms(s.el)} 걸림${s.err ? '\n✕ ' + String(s.err).slice(0, 160) : ''}`);
    const list = x.steps.map((s, i) => [s, i]), DEEP = 4;
    const lane = (k, name, l, h) => (l.length ? `<div class="dgl"><span>${name}</span><div style="height:${h}px">${l.sort((a, b) => b[0].el - a[0].el).slice(0, 600).map(([s, i]) => `<button type="button" tabindex="-1" data-to="${i}" title="${tip(s, i)}" style="${box(s)};background:${s.err ? 'var(--crit)' : KIND[k][1]}${k === 'method' ? `;top:${depth[i] * 8}px;height:7px` : ''}"></button>`).join('')}</div></div>` : '');
    const fn = list.filter(([s, i]) => s.t === 'method' && depth[i] < DEEP);
    return `<div class="dg">${lane('method', '함수', fn, (Math.max(0, ...fn.map(([, i]) => depth[i])) + 1) * 8)}${['conn', 'sql', 'api'].map((k) => lane(k, KIND[k][0], list.filter(([s]) => s.t === k), 14)).join('')}` +
      ((x.stk || []).length ? `<div class="dgl"><span>액티브 스택</span><div style="height:14px">${x.stk.map((v, i) => `<button type="button" class="dot" tabindex="-1" data-tos="${i}" title="+${ms(v.off)} 에 뜬 스택" style="left:${pct(v.off)}%"></button>`).join('')}</div></div>` : '') +
      `<div class="dgl ax"><span></span><div>${[0, 0.25, 0.5, 0.75, 1].map((v) => `<i>${ms(all * v)}</i>`).join('')}</div></div></div>`;
  }
  function stepPane(el, x) {
    const has = { res: x.steps.some((s) => s.cu != null || s.mu != null), sql: x.steps.some((s) => s.t === 'sql'), par: x.steps.some((s) => s.t === 'sql' && (s.params || s.raw)), fn: x.steps.some((s) => s.t === 'method') };
    const nodes = window.flowView.tree(x).nodes, open = new Set();
    const chip = (k, v, t, on, tip = '') => `<button class="chip" type="button" data-${k}="${v}" aria-pressed="${on}"${tip ? ` title="${tip}"` : ''}>${t}</button>`;
    el.innerHTML = '<div class="quick gtbar"><span class="gtb"></span><input type="search" placeholder="SQL · 주소 · 함수 이름으로 찾기" aria-label="테이블 뷰에서 찾기"><span class="fright"><button class="chip" type="button" data-down="txt" title="이 표를 글자 파일로 받습니다">TXT 받기</button>' + (has.sql ? (has.par ? '<button class="chip" type="button" data-down="sql" title="실행한 SQL 을 순서대로, 넣은 값(바인드 값)까지 채워 받습니다. 그대로 DB 도구에서 돌려 볼 수 있습니다">SQL 받기 (값 채움)</button>' : '') + '<button class="chip" type="button" data-down="sql0" title="실행한 SQL 을 순서대로 받습니다. 넣은 값은 ? 로 둡니다">SQL 받기' + (has.par ? ' (값 빼고)' : '') + '</button>' : '') + '</span></div><div class="dgbox"></div><div class="stbox"></div>';
    const input = el.querySelector('input'), box = el.querySelector('.stbox');
    input.value = see.q;
    const pick = (e) => (!see.only || (see.only === 'nofn' ? e.k !== 'method' : see.only === 'bad' ? !!(e.s && e.s.err) || (e.log && e.log.lv === 'error') : e.k === see.only)) && (!see.q || textOf(e).toLowerCase().includes(see.q.toLowerCase()));
    const textOf = (e) => (e.s ? `${e.s.name} ${e.s.target || ''} ${e.s.src || ''} ${e.s.err || ''}` : e.log ? e.log.msg : e.stk.s);
    const draw = () => {
      const t = timeline(x, see.logs ? st.logs : null), hot = Math.max(10, x.elapsed * 0.1), res = see.res && has.res;
      el.querySelector('.gtb').innerHTML = [['', '전체'], ...(has.fn ? [['nofn', '함수 빼고']] : []), ...(has.sql ? [['sql', 'SQL 만']] : []), ['bad', '실패만']].map(([v, n]) => chip('only', v, n, see.only === v)).join('') + '<i class="sep"></i>' +
        chip('tog', 'logs', '로그 함께', see.logs) + (has.res ? chip('tog', 'res', 'CPU · 메모리', see.res, '그 단계가 시작될 때까지 이 요청이 쓴 양의 합계') : '') + chip('tog', 'abs', '실제 시각', see.abs) + chip('tog', 'dg', '그림', see.dg, '위쪽의 시간 그림을 보이거나 숨깁니다');
      el.querySelector('.dgbox').innerHTML = see.dg ? diagram(x) : '';
      const at = (off) => (see.abs ? clock(x.start + off) : `+${ms(off)}`);
      const head = `<tr><th class="num">번호</th><th class="num">${see.abs ? '시각' : '시작'}</th><th class="num" title="앞 단계가 끝나고 이 단계가 시작할 때까지 기록이 없는 시간입니다. 길면 그 사이의 코드가 오래 걸린 것입니다">갭</th><th class="num" title="이 단계가 걸린 시간">경과</th>${res ? '<th class="num">CPU 누적</th><th class="num">메모리 누적</th>' : ''}<th>내용</th></tr>`;
      const line = (no, off, gap, el2, s, html, cls, id, d = 0) => `<tr class="${cls}"${id == null ? '' : ` data-i="${id}"`}><td class="num note">${no}</td><td class="num mono">${at(off)}</td><td class="num${gap >= hot ? ' c-warning' : gap >= 1 ? '' : ' none'}">${gap >= 0.05 ? ms(gap) : ''}</td><td class="num${el2 >= hot && cls !== 's-method can' ? ' b' : ''}">${el2 == null ? '' : ms(el2)}</td>${res ? `<td class="num">${s && s.cu != null ? ms(s.cu) : ''}</td><td class="num">${s && s.mu != null ? kb(s.mu) : ''}</td>` : ''}<td class="what"${d ? ` style="padding-left:${8 + Math.min(8, d) * 10}px"` : ''}>${html}</td></tr>`;
      const h = x.http || {}, rows = t.rows.filter(pick), plain = !see.only && !see.q;
      let out = plain ? line('', 0, 0, null, null, `${badge('http')}<span class="mono">시작 · ${esc(h.m ? `${h.m} ${h.url}` : x.service)}</span>`, 's-edge') : '';
      let no = 0;
      for (const e of t.rows) {
        if (e.s) no++;
        if (!pick(e)) continue;
        if (e.s) {
          const s = e.s, n = nodes[e.i];
          out += line(no, e.off, e.gap, e.el, s, `${badge(kk(s))}<span class="mono nm${s.err ? ' bad' : ''}">${esc(nameOf(s))}</span>${s.n > 1 ? ` <span class="note">${s.n}번</span>` : ''} <span class="note">${esc([s.t === 'method' ? s.src : s.target, s.rows != null ? `${cnt(s.rows)}행` : '', s.status ? `HTTP ${s.status}` : ''].filter(Boolean).join(' · '))}</span>${s.err ? `<div class="st critical">✕ ${esc(String(s.err).slice(0, 300))}</div>` : ''}`, `s-${s.t} can`, e.i, e.d);
          if (open.has(e.i)) out += `<tr class="gtm"><td colspan="${res ? 7 : 5}">${window.flowView.detail(n, x)}${filled(s, e.i)}</td></tr>`;
        } else if (e.stk) {
          const top = e.stk.s.split('\n').find(mine) || e.stk.s.split('\n')[0];
          out += line('', e.off, 0, null, null, `${badge('stk')}<button class="lnk mono" type="button" id="sk${(x.stk || []).indexOf(e.stk)}" data-tostk="${(x.stk || []).indexOf(e.stk)}">${esc(top)}</button> <span class="note">에 있었습니다</span>`, 's-stk');
        } else out += line('', e.off, 0, null, null, `${badge('log')}<span class="mono ${e.log.lv === 'error' ? 'bad' : ''}">${esc(e.log.msg.slice(0, 500))}</span>`, 's-log');
      }
      if (plain) out += line('', x.elapsed, t.tail, null, null, `${badge('http')}<span class="mono">끝 · ${h.st ? `HTTP ${h.st}` : x.error ? '실패' : '성공'}</span>`, 's-edge');
      box.innerHTML = rows.length || plain ? `<div class="gtw"><table class="stt"><thead>${head}</thead><tbody>${out}</tbody></table></div>${x.moreSteps > 0 ? `<div class="lim">앞의 ${cnt(x.steps.length)}개까지만 보입니다. ${cnt(x.moreSteps)}개가 더 있었습니다.</div>` : ''}${x.cutFn > 0 ? `<div class="lim">함수가 많아 아주 짧게 끝난 ${cnt(x.cutFn)}개는 빼고 보여 줍니다. SQL과 오래 걸린 함수는 남아 있습니다.</div>` : ''}` : empty('조건에 맞는 단계가 없습니다');
    };
    const filled = (s, i) => { const f = s.t === 'sql' ? fill(s) : null; return f && f !== (s.raw || s.name) ? `<div class="note">넣은 값을 채운 SQL <button class="chip" type="button" data-copy="fs${i}">복사</button></div><pre class="sqlfull" id="fs${i}">${esc(f)}</pre>` : ''; };
    input.addEventListener('input', () => { see.q = input.value.trim(); draw(); });
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (b) {
        if (b.dataset.only !== undefined) { see.only = b.dataset.only; return draw(); }
        if (b.dataset.tog) { see[b.dataset.tog] = !see[b.dataset.tog]; memo('wStepRes', see.res ? '1' : '0'); memo('wStepDg', see.dg ? '1' : '0'); return draw(); }
        if (b.dataset.to !== undefined || b.dataset.tos !== undefined) { // 그림에서 고른 단계의 줄로 간다. 걸러 내어 안 보이면 거르기를 푼다
          const at = b.dataset.to !== undefined ? `tr[data-i="${b.dataset.to}"]` : `tr:has(#sk${b.dataset.tos})`;
          if (!box.querySelector(at)) { see.only = ''; see.q = input.value = ''; draw(); }
          const tr = box.querySelector(at);
          tr.scrollIntoView({ block: 'center' }); tr.classList.remove('flash'); void tr.offsetWidth; tr.classList.add('flash');
          return;
        }
        if (b.dataset.tostk) { stkAt = Number(b.dataset.tostk); st.made.delete('stk'); return show('stk'); }
        if (b.dataset.copy) return copy(b, el.querySelector('#' + b.dataset.copy).textContent);
        if (b.dataset.down === 'txt') return save(fileOf(x, 'txt'), txt(x));
        if (b.dataset.down === 'sql') return save(fileOf(x, 'sql'), sqlFile(x, true));
        if (b.dataset.down === 'sql0') return save(fileOf(x, 'sql'), sqlFile(x, false));
        return;
      }
      const tr = e.target.closest('tr[data-i]');
      if (!tr || String(getSelection())) return;
      const i = Number(tr.dataset.i);
      open.has(i) ? open.delete(i) : open.add(i);
      draw();
    });
    st.redrawSteps = () => { if (see.logs) draw(); };
    draw();
  }
  function txt(x) {
    const t = timeline(x, st.logs), pad = (s, n) => String(s).padStart(n), h = x.http || {};
    const out = [`${x.service}  (${x.agent || ''}${x.inst ? ' · ' + x.inst : ''})`, `${day(x.start)} ${clock(x.start)} 시작 · ${ms(x.elapsed)} 걸림 · ${x.error ? '실패: ' + x.error : '성공'}`, ...(h.url ? [`${h.m} ${h.url}${h.st ? ` → ${h.st}` : ''}`] : []), `요청 ID ${x.id}${x.trace ? ` · 추적 번호 ${x.trace}` : ''}`, '', `${pad('번호', 4)} ${pad('시작', 10)} ${pad('갭', 10)} ${pad('경과', 10)}  내용`, '-'.repeat(100)];
    let no = 0;
    for (const e of t.rows) {
      if (e.s) out.push(`${pad(++no, 6)} ${pad('+' + ms(e.off), 12)} ${pad(e.gap >= 0.05 ? ms(e.gap) : '', 11)} ${pad(ms(e.el), 12)}  ${'  '.repeat(e.d)}[${(KIND[kk(e.s)] || KIND.method)[0]}] ${nameOf(e.s)}${e.s.target && e.k !== 'method' ? `  (${e.s.target})` : e.s.src ? `  (${e.s.src})` : ''}${e.s.rows != null ? `  ${e.s.rows}행` : ''}${e.s.err ? `  ✕ ${e.s.err}` : ''}`);
      else if (e.log) out.push(`${' '.repeat(6)} ${pad('+' + ms(e.off), 12)} ${' '.repeat(24)}  [로그] ${e.log.msg}`);
      else out.push(`${' '.repeat(6)} ${pad('+' + ms(e.off), 12)} ${' '.repeat(24)}  [스택]`, ...e.stk.s.split('\n').map((l) => ' '.repeat(48) + l));
    }
    return out.join('\r\n');
  }
  // full: 넣은 값을 채운다. 아니면 ? 로 둔 채 적는다
  function sqlFile(x, full = true) {
    const out = [`-- ${x.service} · ${day(x.start)} ${clock(x.start)} · 요청 ID ${x.id}`, ''];
    x.steps.forEach((s, i) => {
      if (s.t !== 'sql') return;
      const f = full ? fill(s) : null;
      out.push(`-- ${i + 1}번 · +${ms(s.off)} · ${ms(s.el)}${s.target ? ` · ${s.target}` : ''}${s.rows != null ? ` · ${s.rows}행` : ''}${s.err ? ` · 실패: ${String(s.err).replace(/\s+/g, ' ')}` : ''}`);
      if (full && !f && s.params) out.push(`-- 넣은 값: ${s.params.map((v) => (v === null ? 'NULL' : JSON.stringify(v))).join(', ')}`);
      out.push(`${(f || (full && s.raw) || s.name).replace(/;\s*$/, '')};`, '');
    });
    return out.join('\r\n');
  }

  // ---------- SQL · 외부 호출 ----------
  function sumPane(el, x, kind) {
    const rows = group(x, kind), sql = kind === 'sql', mq = kind === 'mq', what = sql ? 'SQL' : mq ? prods(x).join(' · ') + ' 호출' : 'HTTP 호출';
    if (!rows.length) { el.innerHTML = empty(sql ? '이 요청은 SQL 을 부르지 않았습니다' : '이 요청은 다른 서비스를 부르지 않았습니다', sql ? '' : '멀티 트랜잭션으로 이어진 호출도 여기에 나옵니다'); return; }
    const total = Math.max(0.01, rows.reduce((a, r) => a + r.sum, 0)), top = rows[0], loop = sql ? [...rows].sort((a, b) => b.n - a.n)[0] : null;
    const say = `${what} ${rows.length}가지를 모두 <b>${cnt(rows.reduce((a, r) => a + r.n, 0))}번</b> 불러 <b>${ms(total)}</b> 걸렸습니다${rows.length > 1 ? `. 맨 위 하나가 그중 ${Math.round((top.sum / total) * 100)}%입니다` : ''}.${loop && loop.n >= 5 ? `<br><span class="c-warning">! 같은 SQL 을 ${loop.n}번 되풀이했습니다.</span> 한 번에 묶어 조회하면 빨라질 수 있습니다.` : ''}`;
    el.innerHTML = `<div class="gtsay"><div>${say}</div><span class="fright"><button class="chip" type="button" data-csv>CSV 로 받기</button></span></div><div class="gth"></div>`;
    const joined = (r) => { const t = sql || !st.trace ? null : st.trace.find((v) => v.up === x.id && r.list.includes(v.via)); return t ? `<button class="lnk" type="button" data-go="${esc(t.id)}">${esc(t.app)} · ${esc(t.service)} 에서 본 상세 →</button>` : ''; };
    const cols = [
      { t: sql ? 'SQL' : mq ? '무엇을' : '주소', main: true, v: (r) => r.name, h: (r) => `<span class="mono nm">${esc(r.name)}</span><div class="under"><div class="fill" style="width:${(r.sum / total) * 100}%;background:${sql ? 'var(--blue)' : 'var(--orange)'}"></div></div>` },
      { t: sql ? 'DB' : '원격 서버', v: (r) => r.on, h: (r) => `<span class="mono">${esc(r.on || '–')}</span>` }, // 표에서는 이름만, 줄을 펼치면 DB 로 가는 단추
      { t: '횟수', num: true, v: (r) => r.n, h: (r) => (r.n >= 5 && sql ? `<span class="c-warning">${cnt(r.n)}번</span>` : `${cnt(r.n)}번`) },
      { t: '합계', num: true, v: (r) => r.sum, h: (r) => `<b>${ms(r.sum)}</b>` },
      { t: '평균', num: true, v: (r) => r.avg, h: (r) => ms(r.avg) },
      { t: '최대', num: true, v: (r) => r.max, h: (r) => ms(r.max) },
      ...(sql ? [{ t: '행 수', num: true, tip: '조회는 애플리케이션이 읽어 간 줄, 변경은 바뀐 줄의 수', v: (r) => r.rows, h: (r) => (r.rows == null ? '–' : `${cnt(r.rows)}행`) }, ...(rows.some((r) => r.fe >= 0.1) ? [{ t: '읽는 시간', num: true, tip: '조회 결과를 한 줄씩 읽어 오는 데 걸린 시간', v: (r) => r.fe, h: (r) => ms(r.fe) }] : [])]
        : mq ? [] : [{ t: '응답', v: (r) => [...r.st.keys()].join(' '), h: (r) => [...r.st].map(([s, n]) => `<span class="st ${s >= 500 ? 'critical' : s >= 400 ? 'warning' : 'ok'}">${s}</span>${r.st.size > 1 ? ` ${n}번` : ''}`).join(' · ') || '–' }]),
      { t: '실패', num: true, v: (r) => r.err, h: (r) => (r.err ? `<span class="st critical">${r.err}번</span>` : '0') },
    ];
    const more = (r) => {
      const s0 = x.steps[r.list[0]], id = `gm${r.list[0]}`, samples = r.list.slice(0, 20).map((i) => x.steps[i]);
      const slow = r.list.map((i) => x.steps[i]).sort((a, b) => b.el - a.el)[0];
      return `${joined(r)}${sql && window.dbLinks ? window.dbLinks(slow.target, x.start + slow.off + slow.el / 2) : ''}${toStats(x, mq ? 'api' : kind, r.name, sql ? '이 SQL 의 통계 보기 →' : '이 호출의 통계 보기 →')}${sql ? `<div class="note">${s0.raw ? 'SQL 원문' : 'SQL 전체 (적힌 값은 ?로 가림)'} <button class="chip" type="button" data-copy="${id}">복사</button></div><pre class="sqlfull" id="${id}">${esc(s0.raw || s0.name)}</pre>` : ''}` +
        `<table class="ffacts"><tbody>${samples.map((s) => `<tr><td class="note">+${ms(s.off)}</td><td>${ms(s.el)}${s.rows != null ? ` · ${cnt(s.rows)}행` : ''}${s.status ? ` · HTTP ${s.status}` : ''}${s.params ? ` · <span class="mono">${s.params.map((v) => (v === null ? 'NULL' : esc(showVal(v)))).join(', ')}</span>` : ''}${s.err ? ` · <span class="st critical">✕ ${esc(String(s.err).slice(0, 200))}</span>` : ''}</td></tr>`).join('')}</tbody></table>${r.list.length > 20 ? `<div class="note">나머지 ${r.list.length - 20}번은 테이블 뷰에서 볼 수 있습니다</div>` : ''}`;
    };
    const g = grid(el.querySelector('.gth'), cols, rows, { sort: 3, more, cls: (r) => (r.err ? 'bad' : '') });
    el.querySelector('[data-csv]').onclick = () => save(fileOf(x, `${kind}.csv`), g.csv(), 'text/csv');
    el.onclick = (e) => { const b = e.target.closest('[data-go]'); if (b) move(b.dataset.go); };
  }

  // ---------- 메소드 요약 ----------
  // 함수마다 몇 번 불렸고 얼마나 걸렸나. 다른 서비스로 이어진 요청이면 그 서비스의 함수까지 함께 센다
  function fnPane(el, x) {
    const rows = st.flow ? st.flow.fns() : [], many = !!st.flow && st.flow.many();
    if (!rows.some((r) => !r.top)) { el.innerHTML = empty('기록된 함수가 없습니다', '에이전트를 새 버전으로 바꾸면 코드를 고치지 않고도 함수가 기록됩니다 (Java 11 이상 · Node.js · Python 3.12 이상)'); return; }
    const total = Math.max(0.01, rows.reduce((a, r) => a + r.sum, 0)), top = rows[0], call = (n, v) => (n ? `${ms(v)} · ${cnt(n)}번` : '–');
    const why = top.sqlMs >= top.apiMs && top.sqlMs >= top.self ? '대부분 SQL 을 기다린 시간' : top.apiMs >= top.self ? '대부분 외부 호출을 기다린 시간' : '대부분 함수 자체의 처리';
    el.innerHTML = `<div class="gtsay"><div>함수 <b>${rows.filter((r) => !r.top).length}개</b>가 불렸습니다${many ? ' (이어진 서비스의 함수 포함)' : ''}. 시간을 가장 많이 쓴 곳은 <b class="mono">${esc(top.name)}</b> (${ms(top.sum)}, ${Math.round((top.sum / total) * 100)}%)이고, ${why}입니다.<br><span class="note">줄을 누르면 트리 뷰에서 그 자리를 보여 줍니다</span></div><span class="fright"><button class="chip" type="button" data-csv>CSV 로 받기</button></span></div><div class="gth"></div>`;
    const cols = [
      { t: '함수', main: true, v: (r) => r.name, h: (r) => `${many ? `<span class="badge" style="background:var(--fl-api)">${esc(r.app || '')}</span>` : ''}<span class="mono nm">${esc(r.name)}</span> <span class="note">${esc(r.src)}</span><div class="under"><div class="fill" style="width:${(r.sum / total) * 100}%;background:${r.sqlMs >= r.apiMs && r.sqlMs >= r.self ? 'var(--blue)' : r.apiMs >= r.self ? 'var(--orange)' : 'var(--fl-fn)'}"></div></div>` },
      { t: '횟수', num: true, v: (r) => r.n, h: (r) => `${cnt(r.n)}번` },
      { t: '합계', num: true, tip: '안에서 부른 함수와 SQL 까지 모두 포함한 시간', v: (r) => r.el, h: (r) => ms(r.el) },
      { t: '평균', num: true, v: (r) => r.avg, h: (r) => ms(r.avg) },
      { t: '최대', num: true, v: (r) => r.max, h: (r) => ms(r.max) },
      { t: '직접 쓴 시간', num: true, tip: '안에서 부른 다른 함수의 시간을 뺀 것. 이 값이 큰 함수부터 살펴보세요', v: (r) => r.sum, h: (r) => `<b>${ms(r.sum)}</b>` },
      { t: '그중 SQL', num: true, v: (r) => (r.sql ? r.sqlMs : null), h: (r) => call(r.sql, r.sqlMs) },
      { t: '그중 외부 호출', num: true, v: (r) => (r.api ? r.apiMs : null), h: (r) => call(r.api, r.apiMs) },
    ];
    const say = el.querySelector('.gtsay > div');
    if (say) say.insertAdjacentHTML('beforeend', '<br>' + toStats(x, 'fn', top.name, '이 함수의 전체 통계 보기 →', top.app));
    const g = grid(el.querySelector('.gth'), cols, rows, { sort: 5, cls: () => 'can', pick: (r) => { show('tree'); st.flow.find(r.id); } });
    el.querySelector('[data-csv]').onclick = () => save(fileOf(x, 'method.csv'), g.csv(), 'text/csv');
  }

  // ---------- 멀티 트랜잭션 ----------
  // 고른 요청: { trace, id, k, on: 고른 DB · 외부 서비스, hand: 사람이 골랐나 }
  let mt = null;
  const full = new Map(); // 요청 ID → 상세 (고를 때마다 다시 받지 않게)
  const getTx = async (id) => {
    if (st.x && st.x.id === id) return st.x;
    if (!full.has(id)) { const r = await fetch('/api/tx/' + encodeURIComponent(id)).catch(() => null), v = r && r.ok ? await r.json() : null; if (!v) return null; if (full.size > 60) full.clear(); full.set(id, v); }
    return full.get(id);
  };
  const toOf = (s) => String(s.target || (s.t === 'sql' ? 'DB' : s.name || '외부 서비스'));
  // 그림 · 표 · 막대에서 요청이나 DB 를 골랐다. 다른 탭의 그림에서 골라도 이 탭으로 와서 보여 준다
  function pickTx(id, to) {
    if (!st.x) return;
    // 빈 곳이나 고른 것을 다시 누르면 선택을 푼다
    if (!id || (last === 'multi' && mt && mt.hand && mt.trace === st.x.trace && mt.id === id && mt.k === (to ? to.k : '') && mt.on === (to ? to.on : null))) { unpick(); return; }
    mt = { trace: st.x.trace, id, k: to ? to.k : '', on: to ? to.on : null, hand: true };
    if (last !== 'multi') show('multi', false);
    if (st.picked) st.picked(true);
  }
  // 사람이 고른 것이 있으면 풀고 true. Esc 가 상세를 닫기 전에 먼저 부른다
  function unpick() {
    if (last !== 'multi' || !mt || !mt.hand || !st.clear) return false;
    mt = { trace: st.x.trace, id: null, k: '', on: null, hand: false };
    st.clear();
    return true;
  }
  // 단추를 눌러 다른 요청으로 옮긴다. 돌아올 때 보던 탭으로 오게 적어 둔다. tab: 옮긴 뒤 처음 보일 탭 (없으면 보던 탭)
  function move(id, tab) {
    if (st.x && st.x.id !== id) trail.push({ to: id, id: st.x.id, name: st.x.service, mt, tab: last });
    if (tab) last = tab;
    st.box.scrollTop = 0;
    return loadTx(id);
  }
  // "상세 전체 보기"로 옮겨 온 길. 맨 위가 지금 요청이면 돌아가는 단추를 보인다
  let trail = [];
  const backBtn = (x) => {
    while (trail.length && trail.at(-1).to !== x.id) trail.pop(); // 목록 등에서 다른 요청을 열었으면 길이 끊긴 것
    const b = trail.at(-1);
    return b ? `<button class="chip txback" type="button" data-back>← 이전 요청으로 <span class="mono">${esc(b.name)}</span></button>` : '';
  };
  // 고른 요청 하나의 분석: 걸린 시간을 어디서 썼고, 어떤 함수 · SQL · 외부 호출을 했나
  async function nodeInfo(host, x, r, up, c, color) {
    const mine2 = mt, y = await getTx(r.id);
    if (mt !== mine2 || !host.isConnected) return;
    const here = r.id === x.id, same = c.order.map(([v]) => v).filter((v) => v.app === r.app && v.service === r.service && String(v.parent || '').slice(0, 12) === String(r.parent || '').slice(0, 12));
    const pct = (v) => Math.max(0, Math.min(100, (v / Math.max(1, r.elapsed)) * 100)), h = (y && y.http) || {};
    const v = y ? window.flowView.verdict(y).html.replace(/<div class="fway">.*$/, '') : '';
    const facts = [['스스로 쓴 시간', ms(r.own)], ['SQL', r.sqlCount || r.sqlTime ? `${ms(r.sqlTime)}${r.sqlCount ? ` · ${cnt(r.sqlCount)}번` : ''}` : '없음'], ['외부 호출', r.apiCount || r.apiTime ? `${ms(r.apiTime)}${r.apiCount ? ` · ${cnt(r.apiCount)}번` : ''}` : '없음'], ['오가며 기다린 시간', r.net == null ? null : ms(r.net)], ['시작', `+${ms(r.at - c.t0)}`], ['서버', r.inst]];
    host.innerHTML = `<div class="mtd"><div class="mhd"><span class="badge" style="background:${color(r.app)}">${esc(r.app)}</span><b class="mono">${esc(r.service)}</b><b class="big2">${ms(r.elapsed)}</b>${r.error ? `<span class="st critical">✕ 실패${r.st ? ' ' + r.st : ''}</span>` : r.st >= 400 ? `<span class="st warning">! ${r.st}</span>` : `<span class="st ok">✓ 성공${r.st ? ' ' + r.st : ''}</span>`}` +
      `<button class="btn" type="button" data-whole="${esc(r.id)}">${here ? '이 요청의 "한눈에" 보기' : '이 요청의 상세 전체 보기'} →</button></div>` +
      `<div class="note">${up ? `<b>${esc(up.app)}</b> 의 <span class="mono">${esc(up.service)}</span> 가 불렀습니다` : '이 흐름의 첫 요청입니다'}${h.url ? ` · <span class="mono">${esc(`${h.m} ${(h.h || {}).host || ''}${h.url}`)}</span>` : ''}</div>` +
      (same.length > 1 ? `<div class="quick gtbar mts"><span class="note">같은 기능을 ${same.length}번 불렀습니다</span>${same.slice(0, 30).map((s, i) => `<button class="chip" type="button" data-same="${esc(s.id)}" aria-pressed="${s.id === r.id}">${i + 1}번째 · ${ms(s.elapsed)}${s.error ? ' ✕' : ''}</button>`).join('')}${same.length > 30 ? `<span class="note">외 ${same.length - 30}번은 "테이블"에서 볼 수 있습니다</span>` : ''}</div>` : '') +
      (r.error ? `<div class="mte"><span class="st critical">✕</span> ${esc(String(r.error).slice(0, 400))}</div>` : '') +
      (v ? `<div class="mtv">${v.replace(/^\s*(<br>)?/, '')}</div>` : '') +
      `<div class="txfacts">${facts.filter((f) => f[1]).map(([k, t]) => `<span><i>${k}</i> <b>${esc(t)}</b></span>`).join('')}</div><div class="quick gtbar mtk"></div><div class="mtg"></div></div>`;
    const box = host.querySelector('.mtg'), bar2 = host.querySelector('.mtk');
    if (!y) { box.innerHTML = empty('이 요청의 단계 기록을 찾지 못했습니다', '보관 기간이 지났을 수 있습니다'); return; }
    if (!y.steps.length) { box.innerHTML = y.sampledOut ? empty('이 요청의 단계는 보관되지 않았습니다', '10분이 지나면 에러 · 느린 요청(300ms 이상) · 그 밖의 10건 중 1건만 단계까지 남깁니다') : empty('이 요청 안에서 기록된 함수 · SQL · 외부 호출이 없습니다'); return; }
    const t = window.flowView.tree(y), deep = new Map(), to = new Map();
    for (const n of t.nodes) {
      deep.set(n, n.up ? deep.get(n.up) + 1 : 0);
      if (n.s.t === 'sql' || n.s.t === 'api') { const k = n.s.t + '|' + toOf(n.s), g = to.get(k) || { k: n.s.t, on: toOf(n.s), n: 0, el: 0 }; g.n += n.s.n || 1; g.el += n.s.el; to.set(k, g); }
    }
    const list = [...to.values()].sort((a, b) => b.el - a.el), LIM = 200;
    const steps = () => {
      const one = mt.on != null && (to.get(mt.k + '|' + mt.on) || (list.some((g) => g.k === mt.k) ? { k: mt.k, on: null } : null)); // 상대 이름이 없는 예전 기록은 종류로만 거른다
      bar2.innerHTML = `<span class="note">이 요청이 한 일</span><button class="chip" type="button" data-to2="" aria-pressed="${!one}">전체 ${cnt(t.nodes.length)}단계</button>` + list.slice(0, 8).map((g, i) => `<button class="chip" type="button" data-to2="${i}" aria-pressed="${!!one && one.k === g.k && (one.on === null || one.on === g.on)}">${g.k === 'sql' ? 'SQL' : '외부'} · <span class="mono">${esc(g.on.length > 40 ? g.on.slice(0, 40) + '…' : g.on)}</span> ${cnt(g.n)}번 · ${ms(g.el)}</button>`).join('');
      let rows = one ? t.nodes.filter((n) => n.s.t === one.k && (one.on === null || toOf(n.s) === one.on)) : t.nodes;
      const many = rows.length;
      if (many > LIM) { const keep = new Set([...rows].sort((a, b) => (b.s.err ? 1 : 0) - (a.s.err ? 1 : 0) || b.s.el - a.s.el).slice(0, LIM)); rows = rows.filter((n) => keep.has(n)); }
      grid(box, [
        { t: '한 일 (실행된 순서)', main: true, v: (n) => n.s.name, h: (n) => `<div style="padding-left:${one ? 0 : Math.min(8, deep.get(n)) * 14}px">${badge(kk(n.s))}<span class="mono nm">${esc(nameOf(n.s))}</span>${n.s.n > 1 ? ` <span class="note">${n.s.n}번</span>` : ''} <span class="note">${esc([n.s.t === 'method' ? n.s.src : one && one.on ? '' : n.s.target, n.s.rows != null ? `${cnt(n.s.rows)}행` : '', n.s.status ? `HTTP ${n.s.status}` : ''].filter(Boolean).join(' · '))}</span>${n.s.err ? `<div class="st critical">✕ ${esc(String(n.s.err).slice(0, 200))}</div>` : ''}</div><div class="under"><div class="fill" style="margin-left:${Math.min(99, pct(n.s.off))}%;width:${Math.max(0.6, Math.min(100 - pct(n.s.off), pct(n.s.el)))}%;background:${n.s.err ? 'var(--crit)' : KIND[n.s.t][1]}"></div></div>` },
        { t: '시작', num: true, v: (n) => n.s.off, h: (n) => `+${ms(n.s.off)}` },
        { t: '걸린 시간', num: true, v: (n) => n.s.el, h: (n) => `<b>${ms(n.s.el)}</b>` },
      ], rows, { more: (n) => window.flowView.detail(n, y), cls: (n) => (n.s.err ? 'bad' : '') });
      box.insertAdjacentHTML('beforeend', `<div class="note" style="margin-top:6px">줄을 누르면 SQL 전체 · 넣은 값 · 소스 위치가 펼쳐집니다.${many > LIM ? ` ${cnt(many)}단계 가운데 오래 걸린 ${LIM}단계만 보입니다.` : ''}</div>`);
    };
    bar2.onclick = (e) => { const b = e.target.closest('[data-to2]'); if (!b) return; const g = list[b.dataset.to2]; Object.assign(mt, { k: g && b.dataset.to2 !== '' ? g.k : '', on: g && b.dataset.to2 !== '' ? g.on : null }); steps(); if (st.pinned) st.pinned(); };
    steps();
  }
  const cut = { leaf: true, bad: false, view: memo('wMtView') || 'map' };
  const hidden = new Set((memo('wMtHide') ?? '접속 IP,시작 시각,요청 ID').split(',').filter(Boolean)); // 테이블에서 숨긴 칸
  function multiPane(el, x) {
    const rows = st.trace;
    if (!rows) { el.innerHTML = '<div class="empty">불러오는 중…</div>'; st.made.delete('multi'); return; }
    if (rows.length < 2) { el.innerHTML = empty('이어진 다른 서비스의 기록이 없습니다', '이 요청이 부른(또는 이 요청을 부른) 서비스에도 에이전트를 붙이면 여기에 함께 나옵니다. 메시지 큐로 보낸 일은 받은 쪽이 처리를 끝내면 나옵니다'); return; }
    const c = chain(rows), apps = [...new Set(rows.map((r) => r.app))], color = (a) => C.series[apps.indexOf(a) % 5], pct = (v) => Math.max(0, Math.min(100, (v / c.span) * 100));
    const worst = [...rows].sort((a, b) => b.own - a.own)[0], bad = rows.filter((r) => r.error);
    const first = bad.length ? [...bad].sort((a, b) => (c.kids.get(a.id) || []).filter((k) => k.error).length - (c.kids.get(b.id) || []).filter((k) => k.error).length || b.at - a.at)[0] : null;
    el.innerHTML =
      `<div class="gtsay"><div>서비스 <b>${apps.length}곳</b>에서 요청 <b>${rows.length}건</b>을 처리했고, 처음부터 끝까지 <b>${ms(c.span)}</b> 걸렸습니다.<br>${first ? `<span class="st critical">✕</span> 실패가 시작된 곳은 <b>${esc(first.app)}</b> 의 <span class="mono">${esc(first.service)}</span> 입니다. ` : ''}가장 오래 일한 곳은 <b>${esc(worst.app)}</b> (${ms(worst.own)}) 입니다.</div></div>` +
      `<div class="quick gtbar"><span class="note">추적 번호 <span class="mono" id="mtId">${esc(x.trace)}</span></span><button class="chip" type="button" data-copyid>복사</button></div>` +
      `<div class="quick gtbar"><span class="seg" role="group" aria-label="보는 방법">${[['map', '차트'], ['table', '테이블'], ['tree', '트리']].map(([v, n]) => `<button type="button" data-view="${v}">${n}</button>`).join('')}</span><span class="fright"><span data-on="map"><button class="chip" type="button" data-z="-" aria-label="작게">−</button><button class="chip" type="button" data-z="1" title="원래 크기로">100%</button><button class="chip" type="button" data-z="+" aria-label="크게">+</button><button class="chip" type="button" data-z="fit" title="전체가 한눈에 들어오게">맞춤</button></span>` +
      `<button class="chip" type="button" data-cut="leaf" data-on="map tree">DB · 외부 서비스</button>${bad.length ? '<button class="chip" type="button" data-cut="bad" data-on="tree">실패만</button>' : ''}<details class="colpick" data-on="table"><summary>보일 칸</summary><div></div></details><button class="chip" type="button" data-csv data-on="table">CSV 로 받기</button></span></div>` +
      '<div data-show="map"><div class="tmhost"></div><div class="note">상자나 DB 를 누르면 이어진 것만 밝아지고, 아래에 그곳에서 한 일이 나옵니다. 다시 누르거나 빈 곳을 누르면 선택이 풀립니다. 빈 곳을 잡고 끌면 움직이고, Ctrl+휠로 크기를 바꿉니다.</div></div><div data-show="table"><div class="gth"></div><div class="note" style="margin-top:6px">제목을 누르면 정렬되고, 줄을 누르면 아래에 그 요청이 한 일이 나옵니다.</div></div><div data-show="tree"><div class="mtc"></div></div><div class="mtdh"></div>';
    let eye = null, g = null;
    const zoomed = (v) => { cut.z = v; el.querySelector('[data-z="1"]').textContent = `${Math.round(v * 100)}%`; };
    // 처음에는 먼저 볼 곳(실패가 시작된 곳, 없으면 가장 오래 일한 곳)을 골라 둔다. 같은 흐름에서 사람이 고른 것은 그대로 둔다
    if (!mt || mt.trace !== x.trace || !c.byId.has(mt.id)) mt = { trace: x.trace, id: (first || worst).id, k: '', on: null, hand: false };
    st.pinned = () => { if (eye) eye.pin({ id: mt.id, k: mt.k, on: mt.on, dim: mt.hand }); if (cut.view === 'tree') chart(); el.querySelectorAll('.gth tr[data-row]').forEach((tr) => tr.classList.toggle('sel', c.order[tr.dataset.row][0].id === mt.id)); };
    st.clear = () => { st.pinned(); el.querySelector('.mtdh').innerHTML = '<div class="note" style="margin-top:10px">선택을 풀었습니다. 상자 · DB · 줄을 누르면 그곳에서 한 일이 여기에 나옵니다.</div>'; };
    st.picked = async (go) => {
      if (!c.byId.has(mt.id)) return;
      st.pinned();
      const host = el.querySelector('.mtdh'), r = c.byId.get(mt.id), up = r.parent && c.byId.get(String(r.parent).slice(0, 12));
      await nodeInfo(host, x, r, up && up !== r ? up : null, c, color);
      const d = host.firstElementChild, box = st.box;
      if (!d || !go || !box || el.hidden) return;
      // 그림 아래에 가려 있으면 그림과 함께 보일 만큼만 끌어올린다
      const b = box.getBoundingClientRect(), z = b.height / box.offsetHeight || 1, over = d.getBoundingClientRect().top - (b.top + b.height * 0.55);
      if (over > 0) box.scrollBy({ top: over / z, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      d.classList.add('flash');
    };
    const view = () => {
      el.querySelectorAll('[data-view]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.view === cut.view));
      el.querySelectorAll('[data-show]').forEach((b) => { b.hidden = b.dataset.show !== cut.view; });
      el.querySelectorAll('[data-on]').forEach((b) => { b.hidden = !b.dataset.on.split(' ').includes(cut.view); });
      el.querySelectorAll('[data-cut]').forEach((b) => b.setAttribute('aria-pressed', cut[b.dataset.cut]));
      if (cut.view === 'map' && !eye) { eye = window.requestView.mount(el.querySelector('.tmhost'), rows, x.id, color, pickTx); cut.z = 1; /* 앞 요청의 배율을 이어 쓰지 않는다 */ eye.onzoom = zoomed; if (!cut.leaf) eye.leaf(false); st.pinned(); }
      if (cut.view === 'tree') chart();
      if (cut.view === 'table') table();
    };
    const chart = () => {
      el.querySelector('.mtc').innerHTML = `<div class="mtr mth"><span></span><span class="ax">${[0, 0.25, 0.5, 0.75, 1].map((v) => `<i>${ms(c.span * v)}</i>`).join('')}</span><span></span></div>` + c.order.filter(([r]) => !cut.bad || r.error).map(([r, d]) => {
        const here = r.id === mt.id, tip = `${r.app} · ${r.service}\n+${ms(r.at - c.t0)} 시작 · ${ms(r.elapsed)} 걸림 · 스스로 쓴 시간 ${ms(r.own)}${r.net >= 1 ? ` · 오가며 기다린 시간 ${ms(r.net)}` : ''}${r.moved ? `\n(서버 시계가 ${ms(Math.abs(r.moved))} 달라 맞춰 그렸습니다)` : ''}`;
        return `<button type="button" class="mtr${here ? ' on' : ''}" data-tx="${esc(r.id)}" title="${esc(tip)}"><span class="nm" style="padding-left:${d * 14}px"><span class="badge" style="background:${color(r.app)}">${esc(r.app)}</span>${r.st >= 400 || r.error ? `<span class="st ${r.error ? 'critical' : 'warning'}">${r.error ? '✕' : '!'} ${r.st || ''}</span> ` : ''}<span class="mono">${esc(r.service)}</span></span>` +
          `<span class="tr"><i style="left:${pct(r.at - c.t0)}%;width:${pct(r.elapsed)}%;background:${r.error ? 'var(--crit)' : color(r.app)}"></i></span><span class="ms">${ms(r.elapsed)}</span></button>` +
          (cut.leaf ? (r.leaf || []).map((l) => `<button type="button" class="mtr leaf${here && mt.k === l.k && mt.on === l.on ? ' on' : ''}" data-tx="${esc(r.id)}" data-k="${l.k}" data-to="${esc(l.on)}" title="${esc(`${l.on}\n${l.n}번 · 합계 ${ms(l.sum)} · 가장 긴 것 ${ms(l.max)}\n${l.top}`)}"><span class="nm" style="padding-left:${d * 14 + 18}px">${badge(l.kind || l.k)}<span class="mono">${esc(l.on)}</span> <span class="note">${l.n}번</span>${l.err ? ` <span class="st critical">✕ ${l.err}번 실패</span>` : ''}</span><span class="tr"><i style="left:${pct(r.at - c.t0 + l.off)}%;width:${pct(l.end - l.off)}%;background:${KIND[l.k][1]};opacity:.35"></i><i style="left:${pct(r.at - c.t0 + l.off)}%;width:${pct(Math.min(l.sum, l.end - l.off))}%;background:${KIND[l.k][1]}"></i></span><span class="ms">${ms(l.sum)}</span></button>`).join('') : '');
      }).join('') + `<div class="note mtn">막대의 자리는 실제 시각입니다. DB · 외부 줄의 옅은 부분은 처음 부른 때부터 마지막까지, 진한 부분은 그중 실제로 기다린 시간입니다.${rows.some((r) => r.slim) ? ' 오래된 요청은 DB · 외부 줄이 나오지 않을 수 있습니다.' : ''} <button class="lnk" type="button" data-full>함수 · SQL 까지 펼친 트리 보기 →</button></div>`;
    };
    const cols = [
      { t: '기능', main: true, v: (r) => `${r.app} ${r.service}`, h: (r) => `<span class="badge" style="background:${color(r.app)}">${esc(r.app)}</span><span class="mono nm">${esc(r.service)}</span>${r.id === x.id ? ' <span class="note">← 지금 보는 요청</span>' : ''}${r.error ? `<div class="st critical">✕ ${esc(String(r.error).slice(0, 200))}</div>` : ''}` },
      { t: '시작', num: true, tip: '맨 처음 요청이 시작된 때부터', v: (r) => r.at - c.t0, h: (r) => `+${ms(r.at - c.t0)}` },
      { t: '걸린 시간', num: true, v: (r) => r.elapsed, h: (r) => `<b>${ms(r.elapsed)}</b>` },
      { t: '스스로 쓴 시간', num: true, tip: '걸린 시간에서 다른 서비스를 기다린 시간을 뺀 것', v: (r) => r.own, h: (r) => (r === worst ? `<span class="c-warning">${ms(r.own)}</span>` : ms(r.own)) },
      { t: '오간 시간', num: true, tip: '부른 쪽이 기다린 시간 - 이 서비스가 일한 시간. 네트워크와 접속에 쓴 시간입니다', v: (r) => r.net, h: (r) => ms(r.net) },
      { t: 'SQL', num: true, v: (r) => r.sqlTime, h: (r) => (r.sqlCount || r.sqlTime ? `${ms(r.sqlTime)}${r.sqlCount ? ` · ${cnt(r.sqlCount)}번` : ''}` : '–') },
      { t: '외부 호출', num: true, v: (r) => r.apiTime, h: (r) => (r.apiCount || r.apiTime ? `${ms(r.apiTime)}${r.apiCount ? ` · ${cnt(r.apiCount)}번` : ''}` : '–') },
      { t: 'CPU', num: true, v: (r) => r.cpu, h: (r) => ms(r.cpu) },
      { t: '메모리', num: true, v: (r) => r.mem, h: (r) => (r.mem == null ? '–' : kb(r.mem)) },
      { t: '응답', num: true, v: (r) => r.st, h: (r) => (r.st ? `<span class="st ${r.st >= 500 ? 'critical' : r.st >= 400 ? 'warning' : 'ok'}">${r.st}</span>` : '–') },
      { t: '접속 IP', v: (r) => r.ip, h: (r) => `<span class="mono">${esc(r.ip || '–')}</span>` },
      { t: '서버', v: (r) => r.inst, h: (r) => `<span class="mono">${esc(r.inst || '–')}</span>` },
      { t: '시작 시각', v: (r) => r.start, h: (r) => `<span class="mono">${clock(r.start)}</span>` },
      { t: '요청 ID', v: (r) => r.id, h: (r) => `<span class="mono">${esc(r.id)}</span>` },
    ];
    const table = () => { g = grid(el.querySelector('.gth'), cols.filter((v) => v.main || !hidden.has(v.t)), c.order.map(([r]) => r), { pick: (r) => pickTx(r.id), cls: (r) => `can${r.id === mt.id ? ' sel' : ''}` }); };
    const pick = el.querySelector('.colpick > div');
    pick.innerHTML = cols.filter((v) => !v.main).map((v) => `<label><input type="checkbox" value="${esc(v.t)}"${hidden.has(v.t) ? '' : ' checked'}> ${v.t}</label>`).join('');
    pick.onchange = (e) => { e.target.checked ? hidden.delete(e.target.value) : hidden.add(e.target.value); memo('wMtHide', [...hidden].join(',')); table(); };
    view();
    st.picked();
    el.onclick = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.view) { cut.view = b.dataset.view; memo('wMtView', cut.view); return view(); }
      if (b.dataset.z) { const now = eye.zoom(b.dataset.z === 'fit' ? 'fit' : b.dataset.z === '1' ? 1 : (cut.z || 1) + (b.dataset.z === '+' ? 0.2 : -0.2)); zoomed(now); return; }
      if (b.dataset.full !== undefined) return show('tree');
      if (b.dataset.cut) { cut[b.dataset.cut] = !cut[b.dataset.cut]; if (b.dataset.cut === 'leaf' && eye) eye.leaf(cut.leaf); return view(); }
      if (b.dataset.tx && b.closest('.mtc')) return pickTx(b.dataset.tx, b.dataset.k ? { k: b.dataset.k, on: b.dataset.to } : null); // 차트의 상자는 그림이 스스로 받는다
      if (b.dataset.same) return pickTx(b.dataset.same);
      if (b.dataset.whole) { // 그 요청으로 옮긴다. 바뀐 것이 바로 보이게 "한눈에"부터 연다
        st.box.scrollTop = 0;
        if (b.dataset.whole === x.id) return show('look');
        return move(b.dataset.whole, 'look');
      }
      if (b.dataset.csv !== undefined) return save(`watching-trace-${x.trace}.csv`, g.csv(), 'text/csv');
      if (b.dataset.copyid !== undefined) return copy(b, x.trace);
    };
  }

  // ---------- 액티브 스택 ----------
  let stkAt = 0;
  function stkPane(el, x) {
    const list = x.stk || [];
    if (!list.length) { el.innerHTML = empty('떠 둔 스택이 없습니다', `요청이 1초를 넘기면 그때 코드의 어디에 있었는지 스택을 떠 둡니다 (1 · 3 · 6 · 10초, 그 뒤로 10초마다).<br>${x.elapsed < 1000 ? `이 요청은 ${ms(x.elapsed)} 만에 끝나 뜨지 않았습니다.` : '이 애플리케이션의 에이전트가 예전 것이거나 WATCHING_STACK_MS=0 으로 꺼져 있습니다.'} 기준은 애플리케이션의 설정 WATCHING_STACK_MS(밀리초)로 바꿀 수 있습니다.`); return; }
    stkAt = Math.min(stkAt, list.length - 1);
    let all = false;
    const draw = () => {
      const s = list[stkAt], lines = s.s.split('\n'), own = lines.find(mine), during = x.steps.filter((v) => (v.t === 'sql' || v.t === 'api' || v.t === 'conn') && v.off <= s.off && v.off + v.el >= s.off).pop();
      const same = list.filter((v) => (v.s.split('\n').find(mine) || '') === (own || '')).length;
      el.innerHTML = `<div class="gtsay"><div>요청이 시작되고 <b>${ms(s.off)}</b> 뒤, ${own ? `<b class="mono">${esc(own)}</b> 에 있었습니다.` : '라이브러리 코드 안에 있었습니다.'}${during ? `<br>${badge(during.t)}<span class="mono">${esc(String(during.name).slice(0, 160))}</span> 이 끝나기를 기다리고 있었습니다.` : ''}${list.length > 1 && own && same === list.length ? `<br><span class="c-warning">${list.length}번 모두 같은 곳이었습니다.</span> 여기서 멈춰 있었을 가능성이 큽니다.` : ''}${s.w ? `<br><span class="note">기다린 잠금 <span class="mono">${esc(s.w)}</span></span>` : ''}</div><span class="fright"><button class="chip" type="button" data-c>복사</button><button class="chip" type="button" data-t>TXT 받기</button></span></div>` +
        `<div class="stk"><div class="stl" role="listbox" aria-label="떠 둔 때">${list.map((v, i) => `<button type="button" role="option" data-s="${i}" aria-selected="${i === stkAt}"><b>${i + 1} · +${ms(v.off)}</b><span class="note">${esc(stateOf(v))}</span></button>`).join('')}</div>` +
        `<pre class="sts">${stackHtml(s.s, all)}</pre></div><div class="note">위쪽이 가장 안쪽(그때 실행하던 곳)입니다. 진한 줄이 내 코드이고, 흐린 줄은 라이브러리입니다.</div>`;
    };
    el.onclick = (e) => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.s) { stkAt = Number(b.dataset.s); draw(); } else if (b.dataset.more !== undefined) { all = true; draw(); } else if (b.dataset.c !== undefined) copy(b, list[stkAt].s); else if (b.dataset.t !== undefined) save(fileOf(x, 'stack.txt'), list.map((v, i) => `[${i + 1}] ${clock(x.start + v.off)} (+${ms(v.off)}) ${stateOf(v)}\r\n${v.s.replace(/\n/g, '\r\n')}`).join('\r\n\r\n')); };
    draw();
  }

  // ---------- 트랜잭션 로그 ----------
  const LV = { error: ['critical', '에러'], warn: ['warning', '경고'], info: ['', '정보'], debug: ['', '디버그'] };
  const lg = { q: '', all: false };
  async function loadLogs(x) {
    const get = async (id) => { const r = await fetch('/api/logs?tx=' + encodeURIComponent(id)).catch(() => null); return r && r.ok ? (await r.json()).rows : []; };
    const rows = await get(x.id);
    if (st.x !== x) return;
    st.logs = rows.sort((a, b) => a.t - b.t); // 새 것부터 온다
    retab();
    const say = st.box.querySelector('#txLogs'), err = rows.filter((r) => r.lv === 'error').length;
    if (say && rows.length) { say.innerHTML = `<button class="chip" type="button" style="margin-top:12px">이 요청이 남긴 로그 ${rows.length}줄${err ? ` (에러 ${err}줄)` : ''} 보기 →</button>`; say.firstChild.onclick = () => show('log'); }
    if (st.made.has('log')) logPane(pane('log'), x);
    if (st.redrawSteps && st.made.has('step')) st.redrawSteps();
  }
  function logPane(el, x) {
    if (!st.logs) { el.innerHTML = '<div class="empty">불러오는 중…</div>'; return; }
    const others = (st.trace || []).filter((r) => r.id !== x.id);
    el.innerHTML = `<div class="quick gtbar"><input type="search" placeholder="로그에서 찾기" aria-label="로그에서 찾기">${others.length ? '<button class="chip" type="button" data-all>거친 서비스의 로그도 함께</button>' : ''}<span class="note lgn"></span><span class="fright"><button class="chip" type="button" data-tolog>로그 메뉴에서 앞뒤까지 보기 →</button></span></div><div class="lgb"></div>`;
    el.querySelector('[data-tolog]').onclick = () => { if (TREE_ID) return treeTo(x.agent, 'logs', x.start); closeDrawer(); goAt('app', x.agent, 'logs', x.start); };
    const input = el.querySelector('input'), all = el.querySelector('[data-all]');
    input.value = lg.q;
    let rows = st.logs.map((r) => ({ ...r, app: x.agent }));
    const mark = (t) => { if (!lg.q) return esc(t); const i = t.toLowerCase().indexOf(lg.q.toLowerCase()); if (i < 0) return esc(t); let out = '', at = 0, low = t.toLowerCase(), q = lg.q.toLowerCase(); for (let k = i; k >= 0; k = low.indexOf(q, at)) { out += esc(t.slice(at, k)) + `<mark>${esc(t.slice(k, k + q.length))}</mark>`; at = k + q.length; } return out + esc(t.slice(at)); };
    const draw = () => {
      if (all) all.setAttribute('aria-pressed', lg.all);
      const list = rows.filter((r) => !lg.q || r.msg.toLowerCase().includes(lg.q.toLowerCase()));
      el.querySelector('.lgn').textContent = lg.q ? `${rows.length}줄 가운데 ${list.length}줄` : rows.length ? `${rows.length}줄 · 왼쪽은 요청이 시작된 뒤의 시간` : '';
      el.querySelector('.lgb').innerHTML = list.length ? list.map((r) => `<div class="lgl"><span class="note mono" title="${esc(clock(r.t))}">+${ms(Math.max(0, r.t - x.start))}</span><span class="st ${(LV[r.lv] || LV.info)[0]}">${(LV[r.lv] || LV.info)[1]}</span><span class="mono">${lg.all && others.length ? `<span class="badge" style="background:var(--fl-api)">${esc(r.app)}</span>` : ''}${mark(r.msg)}</span></div>`).join('')
        : rows.length ? empty('찾는 글자가 든 로그가 없습니다') : empty('이 요청이 남긴 로그가 없습니다', '애플리케이션이 로그를 남기지 않았거나, 보관 기간이 지났거나, 로그 수집(WATCHING_LOGS)이 꺼져 있습니다');
    };
    const more = async () => {
      if (!lg.all || !others.length) { rows = st.logs.map((r) => ({ ...r, app: x.agent })); return draw(); }
      const got = await Promise.all(others.slice(0, 30).map(async (o) => { const r = await fetch('/api/logs?tx=' + encodeURIComponent(o.id)).catch(() => null); return r && r.ok ? (await r.json()).rows.map((v) => ({ ...v, app: o.app })) : []; }));
      if (st.x !== x) return;
      rows = [...st.logs.map((r) => ({ ...r, app: x.agent })), ...got.flat()].sort((a, b) => a.t - b.t);
      draw();
    };
    input.oninput = () => { lg.q = input.value.trim(); draw(); };
    if (all) all.onclick = () => { lg.all = !lg.all; more(); };
    more();
  }

  // ---------- 레코드 요약 ----------
  function allPane(el, x) {
    const h = x.http || {}, hh = h.h || {}, by = x.by || {}, none = (t) => `<span class="note">– ${t}</span>`, mono = (v) => `<span class="mono">${esc(v)}</span>`;
    const js = x.th == null && x.cpu == null && !x.sampledOut, fns = count(x, 'method'), rest = Math.max(0, x.elapsed - (x.sqlTime || 0) - (x.apiTime || 0) - (x.dbc || 0));
    const errAt = x.error ? window.flowView.verdict(x).failed : null;
    const err = errAt && errAt.s.stack ? String(errAt.s.stack).split('\n')[0].split(':')[0].trim() : '';
    const ua = by.kind === 'browser' ? String(by.name).split(' · ') : [], at = /^(\d+)@(.+)$/.exec(x.inst || ''), hp = /^(.+):(\d+)$/.exec(x.inst || ''), host = at ? at[2] : hp ? hp[1] : x.inst, pid = at ? at[1] : hp ? hp[2] : '';
    const top = x.steps.filter((s) => s.t === 'method' && (s.p === undefined || !x.steps[s.p] || x.steps[s.p].t !== 'method')).reduce((v, s) => v + s.el, 0);
    const stat = (tab, q) => (q ? ' ' + toStats(x, tab, q, '통계') : ''), T = [
      ['트랜잭션', [
        ['트랜잭션', mono(x.service) + stat('svc', x.service)], h.url && ['실제 주소', mono(`${h.m} ${hh.host || ''}${h.url}`)], h.route && ['등록된 주소', mono(h.route)],
        ['상태', x.error ? '<span class="st critical">✕ 실패</span>' : '<span class="st ok">✓ 성공</span>'], h.st && ['응답 코드', `${h.st} ${esc(window.requestView.say(h.st))}`], h.rl != null && ['응답 크기', fmtBytes(h.rl)], h.rt && ['응답 형식', esc(h.rt)],
        x.error && ['에러 메시지', esc(x.error)], err && /^[\w.$]+$/.test(err) && ['에러 클래스', mono(err)], errAt && ['에러가 난 단계', `${errAt.i + 1}번 · ${mono(errAt.s.name)}`],
        ['경과 시간', `<b>${ms(x.elapsed)}</b>`], ['시작 시각', `${day(x.start)} ${clock(x.start)}`], ['끝난 시각', `${day(x.end)} ${clock(x.end)}`],
        ['트랜잭션 ID', mono(x.id)], x.trace && ['멀티 트랜잭션 ID', mono(x.trace)], x.parent && ['부른 트랜잭션', `${mono(String(x.parent).slice(0, 12))} <button class="lnk" type="button" data-go="${esc(String(x.parent).slice(0, 12))}">그 요청 보기 →</button>`],
      ]],
      ['스텝', [
        ['SQL', `${ms(x.sqlTime || 0)} · ${cnt(x.sqlCount || 0)}번`], x.fetchN != null && ['SQL 결과 읽기', `${ms(x.fetch)} · ${cnt(x.fetchN)}행`], ['DB 연결 받기', x.dbcN ? `${ms(x.dbc)} · ${cnt(x.dbcN)}번` : none('기다린 기록 없음')],
        ['HTTP 호출', `${ms(x.apiTime || 0)}${x.apiCount != null ? ` · ${cnt(x.apiCount)}번` : ''}`], ['메소드', fns ? `${ms(top)} · ${cnt(fns)}번` : none('기록된 함수 없음')], ['그 밖의 처리', ms(rest)],
      ]],
      ['자원', [
        ['CPU 사용 시간', x.cpu != null ? `${ms(x.cpu)} <span class="note">경과 시간의 ${Math.round((x.cpu / Math.max(1, x.elapsed)) * 100)}%</span>` : none(js ? '스레드 하나가 여러 요청을 번갈아 처리해 요청 하나의 값을 잴 수 없습니다' : '기록되지 않음')],
        ['메모리 할당량', x.mem != null ? kb(x.mem) : none(js ? '같은 까닭으로 잴 수 없습니다' : '이 언어에서는 잴 수 없습니다')],
      ]],
      ['클라이언트', [
        ['접속 IP', x.ip ? mono(x.ip) + stat('ip', x.ip) : none('기록하지 않음')], x.cc && ['나라', esc(x.cc === 'LAN' ? '내부망' : window.requestView.country(x.cc))],
        ua.length === 3 ? ['브라우저', esc(ua[0])] : by.name && ['프로그램', esc(by.name) + stat('prog', by.name)], ua.length === 3 && ['운영체제', esc(ua[1])], ua.length === 3 && ['기기', esc(ua[2])],
        hh.host && ['도메인', mono(hh.host) + stat('dom', hh.host)], hh.referer && ['불러온 화면 (Referer)', mono(hh.referer)], hh['user-agent'] && ['User-Agent', mono(hh['user-agent'])],
      ]],
      ['에이전트', [
        ['애플리케이션', mono(x.agent || '')], host && ['서버 이름', mono(host) + stat('inst', x.inst)], pid && ['프로세스 번호 (PID)', mono(pid)], x.th && ['스레드', mono(x.th)], x.rel && ['배포 버전', mono(x.rel)],
      ]],
    ];
    el.innerHTML = `<div class="quick gtbar" style="margin-top:14px"><b>모든 값</b><span class="note" title="레코드 요약">이 요청에 대해 가진 값을 모두 적었습니다</span><span class="fright"><button class="chip" type="button" data-ctxt>모두 복사</button><button class="chip" type="button" data-json title="구간 · 스택까지 담긴 원본 자료입니다">JSON 받기</button></span></div>` +
      `<div class="allg">${T.map(([t, r]) => `<section><h2 class="rh">${t}</h2><dl class="rq">${r.filter(Boolean).map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl></section>`).join('')}</div>`;
    el.onclick = (e) => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.go) move(b.dataset.go); else if (b.dataset.ctxt !== undefined) copy(b, [...el.querySelectorAll('section')].map((v) => `[${v.querySelector('h2').textContent}]\n` + [...v.querySelectorAll('dt')].map((d) => { const dd = d.nextElementSibling.cloneNode(true); dd.querySelectorAll('button').forEach((n) => n.remove()); return `${d.textContent}: ${dd.textContent.trim()}`; }).join('\n')).join('\n\n')); else if (b.dataset.json !== undefined) save(fileOf(x, 'json'), JSON.stringify(x, null, 2), 'application/json'); };
  }

  const PANE = { step: stepPane, fn: fnPane, sql: (el, x) => sumPane(el, x, 'sql'), api: (el, x) => sumPane(el, x, 'api'), mq: (el, x) => sumPane(el, x, 'mq'), multi: multiPane, stk: stkPane, log: logPane, all: allPane };
  // 이어진 요청들을 받았다 (app.js 의 loadTrace)
  function gotTrace(x, rows) {
    if (st.x !== x) return;
    st.trace = rows;
    if (last === 'multi' && rows.length < 2) show('look');
    retab();
    for (const id of ['multi', 'api', 'log']) if (st.made.has(id) || id === last) { st.made.delete(id); if (id === last) show(id, false); }
  }

  // 이어진 서비스의 함수까지 트리에 붙었다: 메소드 요약도 그것까지 센다
  function joined(x, flow) {
    if (st.x !== x) return;
    if (flow) st.flow = flow; // 맨 처음 요청부터 다시 그린 나무
    retab();
    if (!st.made.has('fn')) return;
    st.made.delete('fn');
    if (last === 'fn') show('fn', false);
  }

  // 다음에 여는 요청에서 먼저 보일 탭. 비우면 마지막에 보던 탭
  const first = (id) => { last = id || memo('wTxTab') || 'look'; };
  window.txView = { first, move, pickTx, unpick, joined, shell, tabs, wire, show, facts, gotTrace, timeline, group, fill, chain, mine, stackHtml, stateOf, txt, sqlFile, ms };
})();
