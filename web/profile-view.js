// 애플리케이션 > 프로파일 (상시 프로파일링): 고른 기간에 CPU 를 쓴 코드를 불꽃 그래프와 함수 순위로 보여 준다.
// 위에서 아래로 "부른 쪽 → 불린 쪽", 막대의 너비가 그 코드에서 쓴 시간이다.
(() => {
  'use strict';
  const ROW = 22, MAX_ROWS = 36, MIN_PCT = 0.35;
  // 색은 "누구의 코드인가": 내 코드가 가장 눈에 띄고, 런타임은 물러나 있다
  const CAT = { mine: ['내 코드', '#1f6fd0', '#ffffff'], lib: ['라이브러리', '#00a888', '#06211c'], rt: ['런타임 · 언어 자체', 'var(--axis)', 'var(--ink)'], agent: ['모니터링 에이전트', 'var(--surface-2)', 'var(--ink-2)'] };
  const JAVA_RT = /^(java|javax|jdk|sun|com\.sun|jakarta)\./;
  const JAVA_LIB = /^(org\.springframework|org\.apache|org\.hibernate|org\.postgresql|org\.slf4j|org\.eclipse|org\.jboss|org\.wildfly|io\.netty|io\.undertow|io\.micrometer|reactor|com\.zaxxer|com\.fasterxml|com\.mysql|com\.google|ch\.qos|okhttp3|okio|kotlin|scala)\./;
  const cat = (f, lang) => {
    if (lang === 'java' ? f.startsWith('watching.') : f.includes('(watching:')) return 'agent';
    if (lang === 'java') return JAVA_RT.test(f) ? 'rt' : JAVA_LIB.test(f) ? 'lib' : 'mine';
    if (f.includes('node_modules/') || f.includes('site-packages/')) return 'lib';
    return /\((node|python):|^\(/.test(f) || !f.includes('(') ? 'rt' : 'mine';
  };
  const pct = (a, b) => (b > 0 ? (a / b) * 100 : 0);
  const p1 = (v) => (v >= 10 ? v.toFixed(0) : v.toFixed(1)) + '%';
  let key = '', view = null, root = null, focus = [], lastAt = 0, loading = false;

  function build(stacks) {
    const r = { name: '전체', ms: 0, kids: new Map(), self: 0 };
    for (const [frames, ms] of stacks) {
      r.ms += ms;
      let cur = r;
      for (const f of frames) { let k = cur.kids.get(f); if (!k) cur.kids.set(f, (k = { name: f, ms: 0, kids: new Map(), self: 0 })); k.ms += ms; cur = k; }
      cur.self += ms;
    }
    return r;
  }
  const at = (path) => { let n = root; for (const name of path) { n = n && n.kids.get(name); } return n || root; };

  function flame(lang) {
    const top = at(focus);
    const rows = [];
    // 고른 함수의 바깥쪽(부른 쪽)은 한 줄씩 전체 너비로 보여 준다
    let n = root;
    const chain = [root];
    for (const name of focus) { n = n.kids.get(name); if (!n) break; chain.push(n); }
    chain.forEach((c, i) => rows.push([{ n: c, x: 0, w: 100, path: focus.slice(0, i), anc: i < chain.length - 1 }]));
    let level = [{ n: top, x: 0, w: 100, path: focus.slice() }];
    for (let d = 0; d < MAX_ROWS && level.length; d++) {
      const next = [];
      for (const it of level) {
        let x = it.x;
        for (const k of [...it.n.kids.values()].sort((a, b) => b.ms - a.ms)) {
          const w = (k.ms / top.ms) * 100;
          if (w >= MIN_PCT) next.push({ n: k, x, w, path: [...it.path, k.name] });
          x += w;
        }
      }
      if (next.length) rows.push(next);
      level = next;
    }
    return `<div class="flame" style="position:relative;height:${rows.length * ROW}px;min-width:520px" role="tree" aria-label="불꽃 그래프">` +
      rows.map((row, y) => row.map((it) => {
        const c = it.n === root ? ['', 'var(--grid)', 'var(--ink)'] : CAT[cat(it.n.name, lang)];
        return `<button type="button" data-pf="${esc(JSON.stringify(it.path))}" data-tipname="${esc(it.n.name)}" data-ms="${it.n.ms}" data-self="${it.n.self}"
          style="position:absolute;left:${it.x.toFixed(3)}%;width:calc(${it.w.toFixed(3)}% - 1px);top:${y * ROW}px;height:${ROW - 2}px;background:${c[1]};color:${c[2]};opacity:${it.anc ? 0.55 : 1};border:0;border-radius:3px;padding:0 5px;font:11px/20px system-ui,sans-serif;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer"
          aria-label="${esc(it.n.name)} ${p1(pct(it.n.ms, root.ms))}">${it.w > 4 ? esc(it.n.name) : ''}</button>`;
      }).join('')).join('') + '</div>';
  }

  // 유니크 스택: 처음부터 끝까지 똑같은 호출 경로끼리 모아 많이 나온 순서로. 불꽃 그래프에서 고른 함수가 있으면 그 아래 것만
  const opened = new Set();
  function unique(stacks, lang) {
    const by = new Map();
    let all = 0;
    for (const [frames, ms] of stacks) {
      if (focus.some((f, i) => frames[i] !== f)) continue;
      all += ms;
      const k = frames.join('\n'), o = by.get(k);
      if (o) o.ms += ms; else by.set(k, { k, frames, ms });
    }
    const list = [...by.values()].sort((a, b) => b.ms - a.ms), few = list.slice(0, 15), max = few.length ? few[0].ms : 1;
    if (!few.length) return '';
    return `<div class="panel" style="margin-top:10px"><h2>똑같은 호출 경로끼리 모아 보기 <span class="note">유니크 스택 · 경로 ${list.length.toLocaleString()}가지${list.length > few.length ? ` 중 많이 나온 ${few.length}가지` : ''} · 누르면 경로 전체</span></h2>${few.map((o, i) => {
      const leaf = o.frames[o.frames.length - 1], mine = o.frames.filter((f) => cat(f, lang) === 'mine').pop();
      return `<details class="usk" data-us="${esc(o.k)}"${opened.has(o.k) ? ' open' : ''}><summary><span class="note">${i + 1}</span><span class="ust"><b class="mono">${esc(mine || leaf)}</b>${mine && mine !== leaf ? `<span class="note mono">… ${esc(leaf)} 에서 머무름</span>` : ''}</span><span class="usb"><i style="width:${(o.ms / max) * 100}%"></i></span><b class="usn">${p1(pct(o.ms, all))}</b></summary><pre class="sqlfull">${o.frames.slice().reverse().map((f) => (cat(f, lang) === 'mine' ? `<b>${esc(f)}</b>` : esc(f))).join('\n')}</pre></details>`;
    }).join('')}</div>`;
  }

  function render() {
    const el = $('profBox');
    if (!el) return;
    const v = view;
    if (!v) { el.innerHTML = '<div class="empty">불러오는 중…</div>'; return; }
    if (!v.n || !root || !root.ms) {
      el.innerHTML = `<div class="verdict">${v.n ? '이 기간에는 애플리케이션이 거의 쉬고 있어서 보여 줄 것이 없습니다.' : '이 기간에 뜬 프로파일이 없습니다.'}</div>
        <div class="panel" style="margin-top:10px"><h2>프로파일이란</h2><div class="note" style="line-height:1.7">에이전트가 평소에도 1분마다 몇 초씩 "지금 어느 코드가 CPU 를 쓰고 있나"를 조금씩 떠 둡니다. 느려진 뒤에 따로 재현하지 않아도, 그 시각을 골라 무엇이 CPU 를 썼는지 볼 수 있습니다.<br>
        · Node.js · Java · Python 에이전트를 붙이면 따로 설정하지 않아도 켜집니다. 끄려면 <span class="mono">WATCHING_PROFILE=0</span> (Java 는 <span class="mono">-Dwatching.profile=0</span>).<br>
        · 처음 붙인 뒤 1~2분이 지나야 나옵니다. 계속 비어 있으면 에이전트가 이 기능이 들어가기 전의 것일 수 있으니 새 파일로 바꿔 다시 시작하세요.<br>
        · OpenTelemetry 로 들어오는 애플리케이션에는 없습니다.</div></div>`;
      return;
    }
    const lang = v.lang;
    const top = v.top[0];
    const byCat = { mine: 0, lib: 0, rt: 0, agent: 0 };
    for (const [f, ms] of v.stacks) byCat[cat(f[f.length - 1], lang)] += ms;
    const busyPct = pct(v.busyMs, v.sec * 1000);
    const f = at(focus);
    el.innerHTML =
      `<div class="verdict">표본을 뜬 <b>${v.sec >= 120 ? Math.round(v.sec / 60) + '분' : Math.round(v.sec) + '초'}</b> 동안 ${lang === 'python' ? '스레드가 코드에 머문 시간(응답을 기다린 시간 포함)' : '코드가 일한 시간'}은 <b>${fmtMs(v.busyMs)}</b> 입니다${lang === 'node' ? ` (CPU 의 ${p1(busyPct)})` : ''}.
        그중 <b>${p1(pct(top.self, v.busyMs))}</b> 를 <b class="mono">${esc(top.fn)}</b> 이(가) 썼습니다.
        <span class="note">내 코드 ${p1(pct(byCat.mine, v.busyMs))} · 라이브러리 ${p1(pct(byCat.lib, v.busyMs))} · 런타임 ${p1(pct(byCat.rt, v.busyMs))}${byCat.agent ? ` · 모니터링 에이전트 ${p1(pct(byCat.agent, v.busyMs))}` : ''}</span></div>` +
      `<div class="panel" style="margin-top:10px"><h2>불꽃 그래프 <span class="note">위가 부른 쪽, 아래가 불린 쪽 · 너비가 쓴 시간 · 누르면 그 함수만 넓게 봅니다</span></h2>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:8px">
          <div class="legend" style="margin:0">${Object.values(CAT).map((c) => `<span><i style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${c[1]}"></i>${c[0]}</span>`).join('')}</div>
          <span style="flex:1"></span>
          ${focus.length ? `<span class="note">지금 보는 곳: <b class="mono">${esc(f.name)}</b> (전체의 ${p1(pct(f.ms, root.ms))})</span><button class="btn" data-pfreset>전체로 돌아가기</button>` : ''}
        </div>
        <div style="overflow-x:auto">${flame(lang)}</div>
        <div class="note" style="margin-top:8px">${FIXED ? `${fmtStamp(FIXED.from)} ~ ${fmtStamp(FIXED.to)}` : RANGE ? '위쪽 "기간"에서 고른 구간' : '최근 30분'} · ${v.n}번 뜬 것을 합쳤습니다 (마지막 ${fmtTime(v.last)}) · 전체의 ${MIN_PCT}% 가 안 되는 것은 그리지 않습니다</div>
      </div>` +
      `<div class="panel" style="margin-top:10px"><h2>CPU 를 많이 쓴 함수 <span class="note">자기 시간 = 그 함수 안에서 직접 쓴 시간 · 부른 것까지 = 그 함수가 부른 함수의 시간을 더한 것</span></h2>
        <div style="overflow-x:auto"><table><thead><tr><th class="fit">#</th><th>함수</th><th class="fit">종류</th><th class="fit" style="text-align:right">자기 시간</th><th style="width:200px">비중</th><th class="fit" style="text-align:right">부른 것까지</th></tr></thead><tbody>
        ${v.top.slice(0, 25).map((t, i) => { const c = CAT[cat(t.fn, lang)]; const p = pct(t.self, v.busyMs); return `<tr><td class="fit">${i + 1}</td><td class="mono" style="word-break:break-all">${esc(t.fn)}</td><td class="fit"><span class="note"><i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${c[1]};margin-right:5px"></i>${c[0]}</span></td><td class="fit" style="text-align:right">${fmtMs(t.self)}</td><td><div class="stack" style="display:flex;height:8px;border-radius:4px;overflow:hidden;background:var(--surface-2)"><i style="width:${Math.max(1, p).toFixed(1)}%;background:${c[1]}"></i></div><span class="note">${p1(p)}</span></td><td class="fit" style="text-align:right">${fmtMs(t.total)}</td></tr>`; }).join('')}
        </tbody></table></div></div>` + unique(v.stacks, lang);
  }

  async function load(force) {
    if (!showing('app-prof') || loading) return;
    const to = FIXED ? FIXED.to : Date.now(), from = FIXED ? FIXED.from : to - (RANGE || 1800000);
    const k = `${cur.name}:${RANGE}:${FIXED ? FIXED.from + '-' + FIXED.to : ''}`;
    if (!force && k === key && Date.now() - lastAt < 30000) return;
    if (k !== key) { view = null; root = null; focus = []; render(); }
    loading = true;
    const name = cur.name, same2 = still(() => cur.page);
    const r = await fetch(`/api/app/${encodeURIComponent(name)}/profile?from=${from}&to=${to}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    loading = false;
    if (!same2()) return;
    if (!r) { // 실패하면 30초 뒤에 다시 부른다 (0.5초마다 되풀이하지 않는다)
      key = k; lastAt = Date.now();
      if (!view && $('profBox')) $('profBox').innerHTML = '<div class="empty">프로파일을 불러오지 못했습니다. 30초 뒤 다시 시도합니다.</div>';
      return;
    }
    const same = view && key === k && view.n === r.n && view.busyMs === r.busyMs;
    key = k; lastAt = Date.now(); view = r;
    if (same) return; // 달라진 것이 없으면 다시 그리지 않는다 (보고 있던 자리와 툴팁이 흔들리지 않게)
    root = build(r.stacks || []);
    if (at(focus) === root) focus = [];
    render();
  }

  document.addEventListener('click', (e) => {
    if (e.target.closest('#profBox [data-pfreset]')) { focus = []; hideTip(); return render(); }
    const b = e.target.closest('#profBox [data-pf]');
    if (!b) return;
    focus = JSON.parse(b.dataset.pf);
    hideTip();
    render();
  });
  document.addEventListener('toggle', (e) => {
    const d = e.target.closest && e.target.closest('#profBox [data-us]');
    if (d) opened[d.open ? 'add' : 'delete'](d.dataset.us);
  }, true);
  document.addEventListener('mousemove', (e) => {
    const b = e.target.closest && e.target.closest('#profBox [data-pf]');
    if (!b || !root) { if (e.target.closest && e.target.closest('#profBox')) hideTip(); return; }
    const ms = Number(b.dataset.ms), self = Number(b.dataset.self);
    showTip(e, `<b>${esc(b.dataset.tipname)}</b><br><span class="k">부른 것까지</span> ${fmtMs(ms)} · 전체의 ${p1(pct(ms, root.ms))}<br><span class="k">자기 시간</span> ${fmtMs(self)} · ${p1(pct(self, root.ms))}`);
  });
  setInterval(() => load(false), 500);
})();
