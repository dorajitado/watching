// 요청 상세의 "트리 뷰": API → 함수 → SQL · 외부 호출 → (불려 간 서비스의) API → 함수 → SQL 을 부른 순서대로 한 나무로 보여 준다.
// 구간마다 부른 함수의 번호(p)가 있으면 그것으로 나무를 만들고, 없으면(예전 에이전트 · OpenTelemetry) 시간이 포함되는 관계로 짐작한다.
(() => {
  const KIND = { method: ['함수', 'var(--fl-fn)'], sql: ['SQL', C.blue], api: ['외부 호출', C.orange], tx: ['API', 'var(--fl-api)'], conn: ['DB 연결', 'var(--s4)'] };
  const ms = (v) => (v >= 10 ? fmtMs(v) : v >= 0.1 ? `${Math.round(v * 10) / 10}ms` : v > 0 ? '<0.1ms' : '0ms');
  const cutTo = (t, n) => (t.length > n ? t.slice(0, n) + '…' : t);
  const PROD = { redis: 'Redis', mongodb: 'MongoDB', rabbitmq: 'RabbitMQ', kafka: 'Kafka' }; // HTTP 가 아닌 외부 호출은 제품 이름으로 부른다
  const kindOf = (s) => (PROD[s.kind] ? [PROD[s.kind], C.orange] : KIND[s.t] || KIND.method);
  const nameOf = (s) => (PROD[s.kind] ? String(s.name).replace(/^(Redis|MongoDB|RabbitMQ|Kafka) /, '') : s.name);
  const remember = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch { return null; } };

  // 구간 목록 → 나무. 각 마디: { s, i, kids, self(이 단계 자신이 쓴 시간) }
  function tree(x) {
    const nodes = x.steps.map((s, i) => ({ s, i, kids: [], up: null }));
    const known = x.steps.some((s) => s.p !== undefined);
    const top = [];
    nodes.forEach((n, i) => {
      let up = null;
      if (known) up = n.s.p !== undefined && n.s.p < i ? nodes[n.s.p] : null;
      else for (let k = i - 1; k >= 0 && !up; k--) { const o = x.steps[k]; if (n.s.off >= o.off && n.s.off < o.off + o.el && n.s.off + n.s.el <= o.off + o.el) up = nodes[k]; }
      n.up = up;
      (up ? up.kids : top).push(n);
    });
    for (const n of nodes) {
      // 동시에 돈 작업은 겹치는 시간을 한 번만 센다
      let used = 0, to = -1;
      for (const k of [...n.kids].sort((a, b) => a.s.off - b.s.off)) { const a = Math.max(k.s.off, to), b = k.s.off + k.s.el; if (b > a) { used += b - a; to = b; } }
      n.self = Math.max(0, n.s.el - used);
    }
    let last = 0;
    for (const n of [...nodes].sort((a, b) => a.s.off - b.s.off || a.i - b.i)) { n.gap = Math.max(0, n.s.off - last); last = Math.max(last, n.s.t === 'method' ? n.s.off : n.s.off + n.s.el); }
    const t = { nodes, top };
    countUp(t, () => null);
    return t;
  }

  // 줄마다 안쪽에 든 단계 · SQL · 외부 호출의 수를 센다. sub(n): 그 외부 호출을 받은 서비스의 나무 (있으면 그 안의 것까지 센다)
  function countUp(t, sub) {
    const zero = () => ({ rows: 0, sql: 0, api: 0, bad: false });
    const put = (u, v) => { u.rows += v.rows; u.sql += v.sql; u.api += v.api; u.bad = u.bad || v.bad; };
    for (const n of t.nodes) n.c = zero();
    t.c = zero();
    // 부른 쪽은 늘 앞에 있으므로, 뒤에서부터 더하면 안쪽부터 채워진다
    for (let i = t.nodes.length - 1; i >= 0; i--) {
      const n = t.nodes[i], w = n.s.n || 1, s = sub(n), u = n.up ? n.up.c : t.c;
      if (s) put(n.c, { ...s.c, rows: s.c.rows + 1 });
      if (n.s.err) n.c.bad = true;
      put(u, n.c);
      put(u, { rows: 1, sql: n.s.t === 'sql' ? w : 0, api: n.s.t === 'api' ? w : 0, bad: false });
    }
  }

  // 결론에 쓸 것: 시간이 간 길, 가장 오래 걸린 곳, 되풀이한 SQL, 실패한 곳
  function insight(x, t) {
    const total = Math.max(1, x.elapsed);
    const way = [];
    for (let list = t.top; list.length;) {
      const big = [...list].sort((a, b) => b.s.el - a.s.el)[0];
      if (big.s.el < total * 0.3) break;
      way.push(big);
      list = big.kids;
    }
    const slow = t.nodes.length > 1 ? [...t.nodes].sort((a, b) => b.self - a.self)[0] : null;
    const rep = new Map();
    for (const n of t.nodes) if (n.s.t === 'sql') { const r = rep.get(n.s.name) || { n: 0, el: 0, first: n }; r.n += 1; r.el += n.s.el; rep.set(n.s.name, r); }
    const loop = [...rep.values()].filter((r) => r.n >= 5).sort((a, b) => b.n - a.n)[0] || null;
    const bad = t.nodes.filter((n) => n.s.err);
    const told = bad.filter((n) => !/^HTTP \d+$/.test(n.s.err)).pop() || bad.pop() || null;
    return { way, slow: slow && slow.self >= total * 0.2 ? slow : null, loop, told, fns: t.nodes.filter((n) => n.s.t === 'method').length };
  }

  // "안에서 SQL 3번 · 외부 1번". 바로 아래 함수 하나가 그대로 이어받은 것이면 같은 말이 되풀이되므로 접었을 때만 보인다(quiet)
  const tallyHtml = (sql, api, quiet) => (sql || api ? `<span class="tally${quiet ? ' quiet' : ''}">${sql ? `<i style="background:var(--blue)"></i>SQL ${sql}번` : ''}${api ? `<i style="background:var(--orange)"></i>외부 ${api}번` : ''}</span>` : '');
  const tally = (n) => tallyHtml(n.c.sql, n.c.api, n.c.sql + n.c.api < 2 || n.kids.some((k) => k.s.t === 'method' && k.c.sql === n.c.sql && k.c.api === n.c.api));
  const innerHtml = (rows) => `<span class="inner">안쪽 ${rows}단계 접힘</span>`;
  const counts = (n) => innerHtml(n.c.rows) + tally(n);
  const countsAll = (t) => innerHtml(t.c.rows) + tallyHtml(t.c.sql, t.c.api, false);
  const TW = '<button class="tw" type="button" data-tw aria-expanded="true" aria-label="안쪽 단계 접기">−</button>';
  const FAST = 0.05; // 전체의 이만큼도 안 쓴 함수는, 줄이 많을 때 안쪽을 접어 둔다
  const MANY = 15; // 이보다 줄이 많으면 "많다"

  // 함수별 합계: 함수마다 몇 번 불렸고, 직접 부른 SQL · 외부 호출과 자기 처리에 얼마를 썼는가.
  // 안에서 부른 다른 함수의 시간은 그 함수 줄에만 센다. parts: [{ x, t, id(그 API 줄) }]
  function byFn(parts) {
    const m = new Map();
    const add = (key, first, times, el, self, kids) => {
      const r = m.get(key) || m.set(key, { ...first, n: 0, el: 0, max: 0, sql: 0, sqlMs: 0, api: 0, apiMs: 0, self: 0 }).get(key);
      r.n += times;
      r.el += el;
      r.max = Math.max(r.max, el / times);
      r.self += self;
      for (const k of kids) if (k.s.t === 'sql' || k.s.t === 'api') { r[k.s.t] += k.s.n || 1; r[k.s.t + 'Ms'] += k.self; } // self: 외부 호출은 받은 쪽이 일한 시간을 뺀, 오가며 기다린 시간
    };
    for (const { x, t, id } of parts) {
      if (t.top.some((k) => k.s.t !== 'method')) add(`${x.agent}|API`, { name: x.service, src: '함수 밖에서 바로 부른 것', app: x.agent, id, top: true }, 1, x.elapsed, 0, t.top);
      for (const n of t.nodes) if (n.s.t === 'method') add(`${x.agent}|${n.s.name}|${n.s.src || ''}`, { name: n.s.name, src: n.s.src || '', app: x.agent, id: n.id }, n.s.n || 1, n.s.el, n.self, n.kids);
    }
    const list = [...m.values()];
    for (const r of list) { r.sum = r.self + r.sqlMs + r.apiMs; r.avg = r.el / r.n; }
    return list.sort((a, b) => b.sum - a.sum || b.sql - a.sql);
  }

  let seq = 0;
  const hot = (v) => (v >= 8000 ? ' h8' : v >= 3000 ? ' h3' : ''); // 3초 이상 주황 · 8초 이상 빨강
  const nums = (at, gap) => `<div class="tn"><span>+${ms(at)}</span><span>${gap >= 0.05 ? ms(gap) : ''}</span></div>`;
  // 나무를 줄들로 편다. base: 이 요청이 시작된 시각(맨 위 요청 기준 ms), span: 막대의 전체 길이
  function rows(x, t, o) {
    const out = [];
    const row = (n, d, path) => {
      const s = n.s, [label, color] = kindOf(s), id = `f${++seq}`;
      const by = s.t !== 'method' && n.up && n.up.s.t === 'method' ? n.up.s.name : '';
      Object.assign(n, { id, app: x.agent, hop: o.hop, key: x.id, at: o.base + s.off });
      const left = Math.min(100, ((o.base + s.off) / o.span) * 100), width = Math.max(0, Math.min(100 - left, (s.el / o.span) * 100));
      out.push(
        `<div class="fl${s.err ? ' bad' : ''}" data-id="${id}" data-path="${path}" data-t="${esc(s.t)}" data-el="${s.el}" style="--d:${d}"><i class="gd"></i>` +
        `<div class="fn">${n.kids.length ? TW : '<span class="tw"></span>'}` +
        `<button class="nmb" type="button" data-more aria-expanded="false" title="${esc(s.name)}"><span class="fhd"><span class="badge" style="background:${color}">${label}</span><span class="mono nn">${esc(nameOf(s))}</span>${s.n > 1 ? `<span class="cnt">${s.n}번</span>` : ''}</span><span class="src"${s.t === 'method' && s.src ? ` title="${esc(fileOf(s, x))}"` : ''}>${esc(s.t === 'method' ? s.src || '' : s.target || '')}</span></button>${by ? `<span class="by">← ${esc(by)}</span>` : ''}${n.kids.length ? `<span class="cts">${counts(n)}</span>` : ''}</div>` +
        `<div class="tr"><i style="left:${left}%;width:${width}%;background:${s.err ? C.crit : color}"></i></div>` +
        nums(o.base + s.off, n.gap) + `<div class="ms${hot(s.el)}">${ms(s.el)}</div>` +
        `<div class="fnote">${s.err ? `<span class="st critical">✕ ${esc(cutTo(String(s.err), 300))}</span>` : ''}</div>` +
        `<div class="fmore" hidden></div></div>` +
        (s.t === 'api' ? `<div class="fsub" data-sub="${o.key}-${n.i}" data-path="${path}/${id}" style="--d:${d + 1}"></div>` : ''));
      o.reg.set(id, n); n.tx = x;
      group(n.kids, d + 1, `${path}/${id}`);
    };
    // 같은 호출이 이어서 여러 번이면(반복문 안의 조회 등) 첫 줄만 보이고 나머지는 접는다
    const group = (list, d, path) => {
      for (let i = 0; i < list.length;) {
        let j = i + 1;
        while (j < list.length && list[j].s.t === list[i].s.t && list[j].s.name === list[i].s.name && !list[j].s.err) j++;
        row(list[i], d, path);
        const rest = list.slice(i + 1, j);
        if (rest.length >= 4) {
          const id = `g${++seq}`;
          out.push(`<div class="flg" data-id="${id}" data-path="${path}" style="--d:${d}"><i class="gd"></i><button class="chip" type="button" data-group="${id}" aria-expanded="false">같은 호출 ${rest.length}번 더 · 합계 ${ms(rest.reduce((a, n) => a + n.s.el, 0))} ▾</button></div>`);
          for (const n of rest) row(n, d, `${path}/${id}`);
        } else for (const n of rest) row(n, d, path);
        i = j;
      }
    };
    group(t.top, o.depth, o.path);
    return out.join('');
  }

  // 함수가 적힌 파일의 실제 경로. 작업 폴더(x.root)를 알면 붙이고, Java 는 실행 중에 소스가 없으므로 패키지 안의 자리까지 적는다
  function fileOf(s, x) {
    const src = String(s.src || '');
    if (!src || /^(\/|[A-Za-z]:\/)/.test(src)) return src;
    if (/\.(java|kt|scala|groovy)(:\d+)?$/.test(src)) return !src.includes('/') && /^[\w$]+(\.[\w$]+)+$/.test(s.target || '') ? s.target.split('.').slice(0, -1).join('/') + '/' + src : src;
    return x && x.root ? x.root.replace(/\\/g, '/').replace(/\/$/, '') + '/' + src : src;
  }

  // 한 단계의 자세한 내용
  function detail(n, x) {
    const s = n.s;
    const facts = [];
    if (s.t === 'method') {
      if (s.src) { const f = fileOf(s, x); facts.push(['파일 위치', `<span class="mono" style="overflow-wrap:anywhere">${esc(f)}</span> <button class="chip" type="button" data-path-copy="${esc(f)}">복사</button>`]); }
      if (s.target && s.target !== s.src && !s.src?.startsWith(s.target + ':')) facts.push(['소속', `<span class="mono">${esc(s.target)}</span>`]);
      if (s.n > 1) facts.push(['이어서 부른 횟수', `${s.n}번 (한 번에 평균 ${ms(s.el / s.n)})`]);
    } else if (s.target) facts.push([s.t === 'sql' || s.t === 'conn' ? '어느 DB' : '어디로', `<span class="mono">${esc(s.target)}</span>${x && (s.t === 'sql' || s.t === 'conn') && window.dbLinks ? window.dbLinks(s.target, x.start + s.off + s.el / 2) : ''}`]);
    facts.push(['걸린 시간', ms(s.el)]);
    if (n.kids.length) facts.push(['그중 이 단계 자신이 쓴 시간', ms(n.self)]);
    facts.push(['시작', `요청이 시작되고 ${ms(s.off)} 뒤`]);
    if (s.rows != null) facts.push(['행 수', `${s.rows}행${s.fe >= 0.1 ? ` <span class="note">(읽는 데 ${ms(s.fe)})</span>` : ''}`]);
    if (s.t === 'conn') facts.push(['무엇인가요', '<span class="note">SQL 을 보내기 전에 DB 연결을 받기까지 기다린 시간입니다. 자주 길면 커넥션 풀이 모자라거나 연결을 오래 쥐고 있는 코드가 있는 것입니다</span>']);
    if (s.cu != null) facts.push(['여기까지 쓴 CPU', ms(s.cu)]);
    if (s.mu != null) facts.push(['여기까지 쓴 메모리', fmtBytes(s.mu * 1024)]);
    if (s.status) facts.push(['응답', `HTTP ${s.status}`]);
    let h = `<table class="ffacts"><tbody>${facts.map(([k, v]) => `<tr><td class="note">${k}</td><td>${v}</td></tr>`).join('')}</tbody></table>`;
    if (s.t === 'sql') h += `<div class="note">${s.raw ? 'SQL 원문' : 'SQL 전체 (적힌 값은 ?로 가림)'}</div><pre class="sqlfull">${esc(s.raw || s.name)}</pre>`;
    if (s.params) h += `<div class="mono" style="margin:4px 0">${s.params.map((v, i) => `<span class="note">$${i + 1} =</span> ${v === null ? 'NULL' : esc(showVal(v))}`).join(' &nbsp; ')}</div>`;
    if (s.preview) h += `<div class="scroll"><table><thead><tr>${s.preview.cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${s.preview.rows.map((r) => `<tr>${r.map((v) => `<td class="mono" style="max-width:160px" title="${esc(v)}">${v === null ? '<span class="note">NULL</span>' : esc(showVal(v))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>${s.preview.more ? `<div class="note">전체 ${s.rows}행 중 앞 ${s.preview.rows.length}행</div>` : ''}`;
    if (s.stack) h += `<div class="note">예외 스택 (위쪽이 예외가 난 곳)</div><pre class="sqlfull" style="color:var(--ink-2)">${esc(s.stack)}</pre>`;
    return h;
  }

  // 요청 줄(API)의 자세한 내용. r: 이어진 요청의 기록(맨 위 요청이면 없다), at: 맨 위 요청이 시작된 뒤 몇 ms
  function txDetail(x, r, at, go) {
    const h = x.http || {}, facts = [
      ['애플리케이션', `<b>${esc(x.agent || '')}</b>${x.inst ? ` <span class="note mono">${esc(x.inst)}</span>` : ''}`],
      h.url && ['주소', `<span class="mono">${esc(`${h.m} ${(h.h || {}).host || ''}${h.url}`)}</span>`],
      ['결과', `${x.error ? `<span class="st critical">✕ 실패</span> ${esc(cutTo(String(x.error), 300))}` : '<span class="st ok">✓ 성공</span>'}${h.st ? ` · HTTP ${h.st}` : ''}`],
      ['걸린 시간', ms(x.elapsed)],
      r && r.own != null && ['그중 이 서비스 자신이 쓴 시간', ms(r.own)],
      r && r.net != null && ['오가며 기다린 시간', ms(r.net)],
      r && ['시작', `맨 위 요청이 시작되고 ${ms(at)} 뒤`],
      ['SQL', x.sqlCount || x.sqlTime ? `${ms(x.sqlTime || 0)} · ${x.sqlCount || 0}번` : '없음'],
      ['외부 호출', x.apiCount || x.apiTime ? `${ms(x.apiTime || 0)}${x.apiCount ? ` · ${x.apiCount}번` : ''}` : '없음'],
    ];
    return `<table class="ffacts"><tbody>${facts.filter(Boolean).map(([k, v]) => `<tr><td class="note">${k}</td><td>${v}</td></tr>`).join('')}</tbody></table>` +
      (go ? `<button class="btn" type="button" data-goto="${esc(x.id)}">이 요청의 상세 전체 보기 →</button>` : '');
  }

  // host 안에 흐름을 그린다. x: 맨 위에 놓을 요청
  // o1.me: 보고 있는 요청이 x 가 부른 안쪽의 것이면 그 번호, o1.path: x 에서 거기까지 거치는 요청들. 함수 합계와 결론은 보고 있는 요청부터만 센다
  function render(x, host, o1 = {}) {
    const me = o1.me || x.id, way = o1.path || new Set(), HERE = '<span class="here">지금 보는 요청</span>';
    const t = tree(x), reg = new Map(), span = Math.max(1, x.elapsed), win = document.body.classList.contains('treewin');
    const o = { base: 0, span, depth: 1, path: 'r', key: x.id, reg, hop: 0 };
    const seen = [{ x, t, hop: 0, id: 'r', mine: me === x.id }]; // 이 흐름에 나온 서비스들
    const heads = new Map([['r', () => txDetail(x, null, 0, me !== x.id)]]); // 요청 줄 → 펼쳤을 때의 내용
    const subs = new Map(); // 외부 호출 → 받은 쪽 서비스의 나무
    const fns = t.nodes.filter((n) => n.s.t === 'method').length;
    const [, apiColor] = KIND.tx;
    const tab = (id, label) => `<button class="chip" type="button" data-only="${id}" aria-pressed="${id === ''}">${label}</button>`;
    host.innerHTML =
      `<h2 class="fhead"><span class="note">위에서 아래로 실행된 순서입니다. 줄을 누르면 소스 위치 · SQL 전체 · 넣은 값이 펼쳐집니다${me === x.id ? '' : `<br>맨 처음 요청(<b>${esc(x.agent || '')}</b> · ${esc(x.service)})부터 보여 줍니다`}</span>${win ? '' : '<button class="chip" type="button" data-win title="이 요청의 트리만 새 창에서 크게 봅니다">⧉ 새 창에서 크게 보기</button>'}</h2>` +
      '<div class="fstrip"></div>' +
      `<div class="quick fbar" role="group" aria-label="보기">${tab('', '전체')}${tab('io', 'SQL · 외부 호출만')}${tab('slow', '느린 것만 (10% 이상)')}<button class="chip" type="button" data-way aria-pressed="false" title="단계마다 가장 오래 걸린 쪽을 따라가며 그 길을 표시하고, 마지막 단계로 갑니다">최장 경로로 이동</button><span class="fright"><button class="chip" type="button" data-long aria-pressed="false" title="긴 이름과 SQL 을 자르지 않고 여러 줄로 보여 줍니다">여러 줄 보기</button><select class="fsel" data-time aria-label="시간 표시"><option value="bar">시간 막대</option><option value="num">시작 · 갭 · 경과</option><option value="off">시간 숨기기</option></select><button class="chip" type="button" data-all aria-pressed="false" hidden>모두 펼치기</button><button class="chip" type="button" data-sqlall aria-pressed="false">SQL 전체 펼치기</button></span></div>` +
      '<div class="fhint note" hidden></div>' +
      `<div class="flow"><div class="flh"><span>내용</span><span class="tr">시간 막대</span><span class="tn"><span title="요청이 시작된 뒤">시작</span><span title="앞 단계가 끝나고 이 단계가 시작할 때까지 기록이 없는 시간">갭</span></span><span class="ms">경과</span></div><div class="fl root" data-id="r" data-path="" data-t="tx" data-el="${x.elapsed}" style="--d:0"><div class="fn"><span class="tw"></span><button class="nmb" type="button" data-more aria-expanded="false" title="${esc(x.service)}"><span class="fhd"><span class="badge" style="background:${apiColor}">API</span><span class="mono nn">${esc(x.service)}</span></span><span class="src">${esc(x.agent || '')}</span></button><span class="cts">${countsAll(t)}</span></div><div class="tr"><i style="left:0;width:100%;background:${x.error ? C.crit : apiColor}"></i></div>${nums(0, 0)}<div class="ms${hot(x.elapsed)}">${fmtMs(x.elapsed)}</div><div class="fmore" hidden></div></div>` +
      rows(x, t, o) + '</div>' +
      (x.moreSteps > 0 ? `<div class="lim" style="margin-top:8px">한 요청에서 DB · 외부 호출이 아주 많아 앞의 ${x.steps.length.toLocaleString('ko-KR')}개까지만 보여 줍니다. <b>${Number(x.moreSteps).toLocaleString('ko-KR')}개가 더 있었습니다.</b> 반복문 안에서 쿼리를 하나씩 부르고 있지 않은지 살펴보세요.</div>` : '') +
      (fns || !x.steps.length || x.otel ? '' : `<div class="note" style="margin-top:6px">함수 이름이 나오지 않나요? 에이전트를 새 버전으로 바꾸면 코드를 고치지 않고도 함수 흐름이 함께 나옵니다 (Java 11 이상 · Node.js · Python 3.12 이상).</div>`);
    const flow = host.querySelector('.flow'), hint = host.querySelector('.fhint');
    const btn = (k) => host.querySelector(`.fbar [data-${k}]`);

    const lines = () => [...flow.querySelectorAll('[data-path]')];
    const own = (el) => `${el.dataset.path}/${el.dataset.id}`; // 이 줄의 안쪽 단계들이 갖는 길
    const inside = (p, set) => { for (const c of set) if (p === c || p.startsWith(c + '/')) return true; return false; };
    const shut = new Set(); // 접힌 줄의 길
    const groups = new Set([...flow.querySelectorAll('.flg')].map(own)); // 접힌 "같은 호출" 묶음의 길
    let only = '', hands = false, folded = 0; // hands: 사용자가 직접 접거나 펼쳤나

    // 이음선: 아래에서 위로 훑으며, 같은 깊이의 형제가 아래에 더 있으면 선을 끝까지, 없으면 꺾어서 그린다
    const guides = (list) => {
      const more = [], at = (k) => `calc(${k - 1} * var(--in) + 9px)`, line = 'linear-gradient(var(--gl), var(--gl))';
      for (let i = list.length - 1; i >= 0; i--) {
        const d = Number(list[i].style.getPropertyValue('--d')), g = list[i].querySelector('.gd'), bg = [];
        more.length = Math.min(more.length, d + 1);
        for (let k = 1; k <= d; k++) if (more[k] || k === d) bg.push(`${line} ${at(k)} 0 / 1px ${more[k] ? '100%' : '13px'} no-repeat`);
        if (d) bg.push(`${line} ${at(d)} 12px / 9px 1px no-repeat`);
        if (g) g.style.background = bg.join(', ');
        more[d] = true;
      }
    };
    const paint = () => {
      hint.hidden = only !== '' || hands || !folded;
      const list = [];
      for (const el of lines()) {
        const p = el.dataset.path, isRow = el.classList.contains('fl');
        let hide = inside(p, shut);
        if (only) { if (isRow && !el.classList.contains('root')) hide = only === 'io' ? !['sql', 'api', 'tx'].includes(el.dataset.t) : Number(el.dataset.el) < span * 0.1; else if (!isRow) hide = true; }
        else if (inside(p, groups)) hide = true;
        el.hidden = hide;
        if (!hide && !el.classList.contains('fsub')) list.push(el);
      }
      flow.classList.toggle('flat', only === 'io');
      guides(list);
    };
    const look = (id) => { only = id; host.querySelectorAll('[data-only]').forEach((c) => c.setAttribute('aria-pressed', c.dataset.only === id)); paint(); };
    const fold = (row, on) => {
      const b = row.querySelector('[data-tw]');
      if (!b) return;
      on ? shut.add(own(row)) : shut.delete(own(row));
      b.setAttribute('aria-expanded', !on);
      b.setAttribute('aria-label', on ? '안쪽 단계 펼치기' : '안쪽 단계 접기');
      b.textContent = on ? '+' : '−';
      row.classList.toggle('shut', on);
    };
    const setGroup = (g, on) => { const b = g.querySelector('[data-group]'); on ? groups.delete(own(g)) : groups.add(own(g)); b.setAttribute('aria-expanded', on); b.textContent = b.textContent.replace(/[▾▴]$/, on ? '▴' : '▾'); };
    // 줄이 많으면 금방 끝난 함수의 안쪽을 접어, 시간을 쓴 곳과 실패한 곳이 먼저 눈에 들어오게 한다
    const tidy = () => {
      const all = remember('wFlowAll') === '1', list = lines().filter((e) => e.classList.contains('fl')), many = list.length > MANY;
      btn('all').hidden = !many && !flow.querySelector('.flg');
      btn('all').setAttribute('aria-pressed', all);
      if (hands) return;
      folded = 0;
      for (const r of list) {
        const n = reg.get(r.dataset.id);
        const quick = many && !all && n && n.s.t === 'method' && !n.c.bad && n.c.rows >= 2 && n.s.el < span * FAST && !inside(r.dataset.path, shut);
        fold(r, !!quick);
        if (quick) folded++;
      }
      flow.querySelectorAll('.flg').forEach((g) => setGroup(g, all));
      hint.textContent = `금방 끝난 함수 ${folded}곳은 접어 두었습니다 (전체 시간의 ${FAST * 100}% 미만)`;
    };
    // 접힌 곳에 들어 있어도 그 줄이 보이게 펼친다
    const reveal = (row) => {
      const p = row.dataset.path;
      for (const el of lines()) if (p === own(el) || p.startsWith(own(el) + '/')) { if (el.classList.contains('flg')) setGroup(el, true); else fold(el, false); }
    };
    const find = (id) => {
      const row = flow.querySelector(`[data-id="${id}"]`);
      if (!row) return;
      hands = true;
      reveal(row);
      look('');
      row.scrollIntoView({ block: 'center' });
      row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash');
    };
    // 가장 오래 걸린 길: 단계마다 가장 긴 쪽을 따라 내려간다. 다른 서비스로 넘어가면 그 안으로 이어진다
    const longest = (on) => {
      btn('way').setAttribute('aria-pressed', on);
      flow.classList.toggle('way', on);
      flow.querySelectorAll('.onway').forEach((e) => e.classList.remove('onway'));
      if (!on) return;
      const ids = ['r'];
      for (let list = t.top; list.length;) {
        const big = [...list].sort((a, b) => b.s.el - a.s.el)[0];
        if (big.s.el < span * 0.1) break;
        ids.push(big.id);
        const sub = subs.get(`${big.key}-${big.i}`);
        if (sub) ids.push(sub.id);
        list = sub ? sub.t.top : big.kids;
      }
      hands = true;
      let last = null;
      for (const id of ids) { last = flow.querySelector(`[data-id="${id}"]`); reveal(last); last.classList.add('onway'); }
      look('');
      last.scrollIntoView({ block: 'center' });
    };

    // 위쪽의 시간 띠: SQL · 외부 호출이 언제 얼마나 걸렸나. 누르면 그 줄로 간다
    function strip() {
      const el = host.querySelector('.fstrip');
      if (!el) return;
      const pct = (v) => Math.max(0, Math.min(100, (v / span) * 100));
      const box = (from, len) => { const l = pct(from); return `left:${l}%;width:${Math.min(100 - l, pct(len))}%`; };
      // 부른 쪽부터 겹쳐 칠한다. 다른 서비스가 일한 동안은 "함수 처리"로 덮으므로, 주황은 오가며 기다린 시간만 남는다
      const layer = (v) =>
        (v.hop ? `<i style="${box(v.at, v.x.elapsed)}"></i>` : '') +
        v.t.nodes.filter((n) => n.s.t !== 'method').sort((a, b) => b.s.el - a.s.el)
          .map((n) => `<button type="button" tabindex="-1" data-find="${n.id}" style="${box(n.at, n.s.el)};background:${n.s.err ? C.crit : kindOf(n.s)[1]}" title="${kindOf(n.s)[0]} · ${esc(cutTo(n.s.name, 90))} · ${ms(n.s.el)}"></button>`).join('');
      el.innerHTML =
        `<div class="lane">${[...seen].sort((a, b) => a.hop - b.hop).map(layer).join('')}</div>` +
        `<div class="ax">${[0, 0.25, 0.5, 0.75, 1].map((v) => `<span>${fmtMs(span * v)}</span>`).join('')}</div>` +
        `<div class="note">${[...seen].some((v) => v.x.elapsed >= 3000) ? '경과는 <b class="h3">3초 이상 주황</b> · <b class="h8">8초 이상 빨강</b> · ' : ''}<i class="sw" style="background:var(--fl-fn)"></i>함수 처리 <i class="sw" style="background:var(--blue)"></i>SQL <i class="sw" style="background:var(--orange)"></i>외부 호출 <i class="sw" style="background:var(--crit)"></i>실패 · 색칠된 곳을 누르면 그 줄로 갑니다</div>`;
    }

    const open = (row, on) => {
      const n = reg.get(row.dataset.id), head = heads.get(row.dataset.id), box = row.querySelector('.fmore'), b = row.querySelector('[data-more]');
      if (!(n || head) || !box) return;
      if (on && !box.innerHTML) box.innerHTML = head ? head() : detail(n, n.tx);
      box.hidden = !on;
      b.setAttribute('aria-expanded', on);
      row.classList.toggle('open', on);
    };
    const sqlAll = (on) => { btn('sqlall').setAttribute('aria-pressed', on); flow.querySelectorAll('.fl[data-t=sql]').forEach((r) => open(r, on)); };
    host.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || !host.contains(b)) return;
      const on = b.getAttribute('aria-pressed') !== 'true';
      if (b.dataset.win !== undefined) return window.openTree(me);
      if (b.dataset.only !== undefined) return look(b.dataset.only);
      if (b.dataset.find) return find(b.dataset.find);
      if (b.dataset.way !== undefined) return longest(on);
      if (b.dataset.long !== undefined) { remember('wFlowLong', on ? '1' : '0'); return dress(); }
      if (b.dataset.all !== undefined) { remember('wFlowAll', on ? '1' : '0'); hands = false; lines().forEach((r) => r.classList.contains('fl') && fold(r, false)); tidy(); return look(''); }
      if (b.dataset.sqlall !== undefined) { remember('wSqlAll', on ? '1' : '0'); return sqlAll(on); }
      if (b.dataset.group) { hands = true; const g = b.closest('.flg'); setGroup(g, groups.has(own(g))); return paint(); }
      const row = b.closest('.fl');
      if (!row) return;
      if (b.dataset.tw !== undefined) { hands = true; fold(row, !shut.has(own(row))); return paint(); }
      if (b.dataset.more !== undefined) return open(row, b.getAttribute('aria-expanded') !== 'true');
      if (b.dataset.goto) return window.txView.move(b.dataset.goto, 'look'); // 다른 요청으로 옮기는 것은 펼친 내용 안의 단추로만
    });
    // 이름을 여러 줄로 보일지, 시간을 막대 · 숫자로 보일지 숨길지. 고른 것을 기억한다
    const dress = () => {
      const long = remember('wFlowLong') === '1', time = ['num', 'off'].includes(remember('wFlowTime')) ? remember('wFlowTime') : 'bar';
      flow.classList.toggle('long', long);
      flow.classList.toggle('t-num', time === 'num');
      flow.classList.toggle('t-off', time === 'off');
      btn('long').setAttribute('aria-pressed', long);
      btn('time').value = time;
    };
    btn('time').addEventListener('change', (e) => { remember('wFlowTime', e.target.value); dress(); });
    dress();
    if (remember('wSqlAll') === '1') sqlAll(true);
    tidy();
    strip();
    paint();

    // 전체에서 시간을 가장 많이 쓴 곳 하나와 실패가 시작된 곳
    const worst = (all, total) => { const n = all.length > 1 ? [...all].sort((a, b) => b.self - a.self)[0] : null; return n && n.self >= Math.max(1, total * 0.2) ? n : null; };
    function overall() {
      const all = [...reg.values()], slow = worst(all, span), own1 = seen.filter((v) => v.mine), keys = new Set(own1.map((v) => v.x.id));
      flow.querySelectorAll('.fslow').forEach((e) => e.remove());
      const row = slow ? flow.querySelector(`[data-id="${slow.id}"] .fnote`) : null;
      if (row) row.insertAdjacentHTML('beforeend', `<span class="fslow c-warning"> ◀ 시간을 가장 많이 쓴 곳${slow.kids.length ? ` (자체 처리 ${ms(slow.self)})` : ''}</span>`);
      const last = own1.filter((v) => v.x.error).sort((a, b) => b.hop - a.hop)[0];
      const bad = last ? all.filter((n) => n.s.err && n.key === last.x.id) : [];
      const top = me === x.id ? (row ? slow : null) : own1.length ? worst(all.filter((n) => keys.has(n.key)), own1[0].x.elapsed) : null;
      return { slow: top, by: top && top.up, last, node: bad.filter((n) => !/^HTTP \d+$/.test(n.s.err)).pop() || null };
    }
    overall();

    // 불려 간 서비스의 흐름을 외부 호출 줄 아래에 이어 붙인다. trace: 같은 추적 번호의 요청들
    async function join(trace) {
      const jobs = [];
      const deep = 8 + way.size;
      const attach = async (parent, base, left, mine) => {
        // 보고 있는 요청으로 가는 길부터 붙인다 (붙이는 수에 한도가 있다)
        for (const r of trace.filter((v) => v.parent && v.parent.slice(0, 12) === parent.id).sort((a, b) => way.has(b.id) - way.has(a.id))) {
          if (jobs.length >= 15 + way.size || left <= 0) return;
          const i = parseInt(r.parent.slice(12), 16), slot = flow.querySelector(`[data-sub="${parent.id}-${i}"]`), st = parent.steps[i];
          if (!slot || !st) continue;
          jobs.push(r.id);
          const res = await fetch('/api/tx/' + encodeURIComponent(r.id)).catch(() => null);
          if (!res || !res.ok || !flow.isConnected) continue;
          const y = await res.json(), ty = tree(y), id = `s${++seq}`, d = Number(slot.style.getPropertyValue('--d')), hop = deep + 1 - left, my = mine || y.id === me;
          y.agent = r.app;
          subs.set(`${parent.id}-${i}`, { id, t: ty });
          const call = [...reg.values()].find((n) => n.key === parent.id && n.i === i);
          if (call) call.self = Math.max(0, call.self - y.elapsed); // 받은 쪽이 쓴 시간은 받은 쪽에서 따진다
          // 두 서버의 시계가 조금 다를 수 있다: 받은 쪽의 시작이 호출 구간 밖이면 구간 가운데에 맞춘다
          let at = base + (y.start - parent.start);
          if (at < base + st.off - 1 || at + y.elapsed > base + st.off + st.el + 1) at = base + st.off + Math.max(0, (st.el - y.elapsed) / 2);
          seen.push({ x: y, t: ty, hop, id, at, mine: my });
          heads.set(id, () => txDetail(y, r, at, y.id !== me));
          const path = `${slot.dataset.path}/${id}`, left0 = Math.min(100, (at / span) * 100);
          slot.insertAdjacentHTML('afterend',
            `<div class="fl root" data-id="${id}" data-path="${slot.dataset.path}" data-t="tx" data-el="${y.elapsed}" style="--d:${d}"><i class="gd"></i><div class="fn">${ty.top.length ? TW : '<span class="tw"></span>'}<button class="nmb" type="button" data-more aria-expanded="false" title="${esc(y.service)}"><span class="fhd"><span class="badge" style="background:${apiColor}">API</span><span class="mono nn">${esc(y.service)}</span></span><span class="src"><b>${esc(r.app)}</b> 에서 받음</span></button>${y.id === me ? HERE : ''}<span class="cts">${countsAll(ty)}</span></div><div class="tr"><i style="left:${left0}%;width:${Math.min(100 - left0, (y.elapsed / span) * 100)}%;background:${y.error ? C.crit : apiColor}"></i></div>${nums(at, Math.max(0, at - base - st.off))}<div class="ms${hot(y.elapsed)}">${fmtMs(y.elapsed)}</div>${y.error ? `<div class="fnote"><span class="st critical">✕ ${esc(cutTo(y.error, 300))}</span></div>` : ''}<div class="fmore" hidden></div></div>` +
            rows(y, ty, { base: at, span, depth: d + 1, path, key: y.id, reg, hop }));
          flow.querySelectorAll('.flg').forEach((g) => { if (inside(g.dataset.path, [path])) groups.add(own(g)); });
          if (remember('wSqlAll') === '1') sqlAll(true);
          paint();
          await attach(y, at, left - 1, my);
        }
      };
      await attach(x, 0, deep, me === x.id);
      // 다른 서비스 안에서 부른 것까지 다시 센다 (가장 안쪽 서비스부터)
      for (const v of [...seen].sort((a, b) => b.hop - a.hop)) {
        countUp(v.t, (n) => { const s = subs.get(`${n.key}-${n.i}`); return s && s.t; });
        flow.querySelector(`[data-id="${v.id}"] .cts`).innerHTML = countsAll(v.t);
        for (const n of v.t.nodes) if (n.kids.length) flow.querySelector(`[data-id="${n.id}"] .cts`).innerHTML = counts(n);
      }
      tidy();
      const mine = me !== x.id && seen.find((v) => v.x.id === me);
      if (mine) reveal(flow.querySelector(`[data-id="${mine.id}"]`)); // 보고 있는 요청이 접힌 곳에 숨지 않게
      strip();
      paint();
      return { ...overall(), joined: seen.filter((v) => v.mine).length - 1 };
    }
    return { join, find, fns: () => byFn(seen.filter((v) => v.mine)), many: () => seen.filter((v) => v.mine).length > 1, has: (id) => seen.some((v) => v.x.id === id) };
  }

  // 이 요청을 부른 요청들. 맨 처음 요청이 앞에 온다
  function above(id, rows) {
    const byId = new Map(rows.map((r) => [r.id, r])), up = [], met = new Set([id]);
    for (let r = byId.get(id); r && r.parent;) {
      r = byId.get(String(r.parent).slice(0, 12));
      if (!r || met.has(r.id)) break;
      met.add(r.id);
      up.unshift(r);
    }
    return up;
  }

  // 다른 서비스가 부른 요청이면, 그 흐름의 맨 처음 요청부터 나무를 그린다. 못 그리면(부른 쪽의 기록이 없거나 볼 권한이 없으면) null
  async function fromTop(x, host, rows, alive) {
    const up = above(x.id, rows), path = new Set([x.id, ...up.map((r) => r.id)]);
    for (const r of up.slice(0, 3)) {
      const res = await fetch('/api/tx/' + encodeURIComponent(r.id)).catch(() => null), top = res && res.ok ? await res.json() : null;
      if (!alive() || !host.isConnected) return null;
      if (!top || !Array.isArray(top.steps) || !top.steps.length) continue;
      top.agent = top.agent || r.app;
      const next = document.createElement('div'); // 다 이어 붙인 뒤에 바꿔 끼운다: 그동안은 먼저 그린 것이 보인다
      next.hidden = true;
      host.after(next);
      const flow = render(top, next, { me: x.id, path }), done = await flow.join(rows);
      if (alive() && host.isConnected && flow.has(x.id)) { next.id = host.id; next.hidden = false; host.remove(); return { flow, done }; }
      next.remove();
      if (!alive()) return null;
    }
    return null;
  }

  // 결론 문장. 상세 화면의 맨 위에 쓴다
  function verdict(x) {
    const t = tree(x), v = insight(x, t);
    const code = (n) => `<span class="mono">${esc(cutTo(n.s.name, 60))}</span>`;
    let h = '';
    if (v.slow) h += ` 가장 오래 걸린 곳은 ${v.slow.s.t === 'method' ? '함수 ' : ''}${code(v.slow)}${v.slow.s.src ? ` <span class="note mono">${esc(v.slow.s.src)}</span>` : ''} (${ms(v.slow.self)})입니다.`;
    if (v.loop) h += `<br><span class="c-warning">같은 SQL을 ${v.loop.n}번 되풀이했습니다</span> (합계 ${ms(v.loop.el)}): ${code(v.loop.first)} — 한 번에 묶어 조회하면 빨라질 수 있습니다.`;
    if (v.way.length > 1 && v.fns) h += `<div class="fway"><span class="note">시간이 간 길</span> ${[`<span class="mono">${esc(x.service)}</span>`, ...v.way.map((n) => `<span class="mono">${esc(cutTo(n.s.name, 40))}</span>`)].join(' <span class="note">→</span> ')}</div>`;
    return { html: h, failed: v.told, fns: v.fns };
  }

  // 여러 서비스를 거친 요청의 결론: 어느 서비스의 어느 함수에서 실패했고, 어디서 시간을 썼는가
  function overallHtml(x, r) {
    const at = (n) => `<b>${esc(n.app)}</b> 의 ${n.s.t === 'method' ? '함수' : n.s.t === 'sql' ? 'SQL' : '외부 호출'} <span class="mono">${esc(cutTo(n.s.name, 70))}</span>${n.s.src ? ` <span class="note mono">${esc(n.s.src)}</span>` : ''}`;
    let h = '';
    if (x.error && r.last) h += `<span class="st critical">✕ 실패했습니다</span> — ${esc(cutTo(String(r.node ? r.node.s.err : r.last.x.error), 300))}<br>실패가 시작된 곳: ${r.node ? at(r.node) : `<b>${esc(r.last.x.agent)}</b> 의 <span class="mono">${esc(r.last.x.service)}</span>`}<br>`;
    if (r.slow) h += `가장 오래 걸린 곳: ${at(r.slow)} — <b>${ms(r.slow.self)}</b> (전체의 ${Math.round((r.slow.self / Math.max(1, x.elapsed)) * 100)}%)${r.slow.s.t === 'sql' && r.by && r.by.s.t === 'method' ? `<br><span class="note">이 SQL을 부른 함수: <span class="mono">${esc(r.by.s.name)}</span> ${esc(r.by.s.src || '')}</span>` : ''}`;
    return h;
  }

  window.flowView = { render, fromTop, above, verdict, overallHtml, tree, byFn, detail, fileOf };
})();
