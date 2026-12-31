// 미들웨어의 로그: "한눈에 보기"의 응답 결과 · 에러가 많은 주소 · 에러 로그, "연결 설정"의 로그 잇기, 접속 기록에서 앱의 요청으로 가기.
// 제품을 구분하지 않는다. 제품마다 다른 안내(파일 자리 · 형식)는 템플릿의 logs 에 있다.
(() => {
  const admin = () => !!ME && ME.role === 'admin';
  const good = (t) => `<span class="st ok">✓ ${esc(t)}</span>`, bad = (t) => `<span class="st critical">✕ ${esc(t)}</span>`;
  const num = (n) => Number(n).toLocaleString('ko-KR');
  const pct = (a, b) => { const p = b ? (a / b) * 100 : 0; return p === 0 ? '0' : p < 0.1 ? '0.1 미만' : p < 10 ? p.toFixed(1) : p.toFixed(0); };
  const fileName = (s) => (s ? s.replace(/\\/g, '/').split('/').slice(-2).join('/') : '콘솔에 찍은 로그');
  const quote = (v) => (/[\s"]/.test(v) ? `"${v.replace(/"/g, '')}"` : v);
  const showLogs = (name, keep) => { go('mw', name, 'logs'); window.keepLogs(keep); };

  // ---------- 접속 기록 한 줄 → 앱의 요청 ----------
  const NONE = {
    noapp: '이 요청을 처리한 애플리케이션에 아직 에이전트가 없습니다. "＋ 대상 추가"에서 붙이면 어느 코드에서 실패했는지까지 볼 수 있습니다.',
    none: '애플리케이션 기록에서 이 요청을 찾지 못했습니다. 웹서버가 직접 답했거나(없는 파일 · 접속 실패), 앱의 기록이 보관 기간이 지나 지워졌을 수 있습니다.',
  };
  window.openLogTx = async (id) => {
    const r = await fetch('/api/log-tx?id=' + encodeURIComponent(id)).then((x) => x.json()).catch(() => null);
    if (!r || !r.list) return tell((r && r.error) || '요청을 찾지 못했습니다');
    if (!r.list.length) return tell(NONE[r.why] || NONE.none);
    go('app', r.list[0].app, 'tx');
    openDrawer(r.list.map((x) => x.p), r.exact ? '이 접속 기록을 남긴 요청' : `같은 주소로 비슷한 시각에 온 요청 ${r.list.length}건 (번호로 확인한 것은 아닙니다)`);
  };

  // ---------- 한눈에 보기 ----------
  const hot = () => { const V = conf(), a = V && V.firing.some((f) => f.id === 'http5xx') && V.alerts.find((x) => x.id === 'http5xx'); return a ? a.level : undefined; }; // 알림이 켜졌을 때만 위험하다고 말한다
  let D1 = null, sort = 'err', want = 0; // D1: { name, ...받은 것 }
  const conf = () => window.mwNow();
  async function load(fresh) {
    if (cur.kind !== 'mw' || !showing('mw-dash')) return;
    const name = cur.name, my = ++want;
    said = '';
    if (fresh && (!D1 || D1.name !== name)) { D1 = null; $('mwWeb').innerHTML = ''; $('mwWeb').dataset.html = ''; }
    const to = FIXED ? FIXED.to : Date.now(), from = FIXED ? FIXED.from : to - (RANGE || LIVE_SPAN);
    const d = await fetch('/api/mw-web?' + new URLSearchParams({ name, from, to, sort })).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (my !== want || cur.kind !== 'mw' || cur.name !== name || !d) return;
    D1 = { name, ...d };
    render();
  }
  const SORTS = [['err', '에러 많은 순'], ['slow', '느린 순'], ['many', '많이 온 순']];
  function render() {
    const d = D1, V = conf(), box = $('mwWeb');
    if (!d || !V || V.name !== d.name) return;
    let html = '';
    if (!d.linked) {
      // 웹서버는 로그가 있어야 무엇이 실패했는지 알 수 있으므로 여기서도 권한다. 다른 제품은 "로그" 메뉴에서만 안내한다
      if (d.hidden) html = '<div class="lim">이 웹서버의 로그를 보낸 서버를 볼 권한이 없어 응답 결과를 보여 주지 않습니다.</div>';
      else if (V.cat === 'web') html = `<div class="panel mwAsk"><div><b>어떤 주소에서 에러가 나는지는 접속 로그에 있습니다</b><div class="note">로그 파일을 이으면 실패한 요청 수, 에러가 많은 주소, 그 요청을 처리한 앱의 기록까지 이 화면에 나옵니다.</div></div>${admin() ? '<button class="btn primary" type="button" data-mwlink>로그 잇기</button>' : '<span class="note">관리자가 이을 수 있습니다</span>'}</div>`;
    } else {
      const s = d.sum, span = periodText();
      if (d.any) {
        const peak = Math.max(1, ...d.hist.map((h) => h.n)), by = new Map(d.hist.map((h) => [h.b, h])), n = Math.max(1, Math.ceil((d.to - d.from) / d.step));
        const bars = Array.from({ length: n }, (_, i) => { const h = by.get(i) || { n: 0, e5: 0, e4: 0 }; const part = (v, c) => (v ? `<i style="height:${Math.max(2, (v / peak) * 100)}%;background:${c}"></i>` : ''); return `<div title="${fmtTime(d.from + i * d.step)} · 요청 ${num(h.n)}건${h.e5 ? ` · 5xx ${num(h.e5)}건` : ''}${h.e4 ? ` · 4xx ${num(h.e4)}건` : ''}">${part(h.n - h.e5 - h.e4, C.blue)}${part(h.e4, C.warn)}${part(h.e5, C.crit)}</div>`; }).join('');
        const key = (c, t) => `<span><i style="background:${c}"></i>${t}</span>`;
        html += `<div class="row kpis">${kpiTiles([
          ['받은 요청', num(s.n), '건', span],
          ['서버 에러 (5xx)', num(s.e5), '건', s.n ? `전체의 ${pct(s.e5, s.n)}%` : '', hot()],
          ['잘못된 요청 (4xx)', num(s.e4), '건', s.n ? `전체의 ${pct(s.e4, s.n)}% · 없는 주소, 권한 없음 등` : ''],
          ['평균 응답시간', s.timed ? fmtMs(s.ms) : '–', '', s.timed ? (s.timed < s.n ? `시간이 적힌 ${num(s.timed)}건의 평균` : '웹서버가 답을 다 보낼 때까지') : s.n ? '로그에 걸린 시간이 없습니다' : ''],
        ])}</div>
        <div class="panel"><h2>응답 결과 <span class="note">${span} · 막대 하나가 ${d.step < 60000 ? `${d.step / 1000}초` : `${+(d.step / 60000).toFixed(1)}분`}</span></h2><div class="mwBars">${bars}</div><div class="mwAxis note"><span>${fmtStamp(d.from)}</span><span class="mwKey">${key(C.crit, '서버 에러 5xx')}${key(C.warn, '잘못된 요청 4xx')}${key(C.blue, '정상')}</span><span>${fmtStamp(d.to)}</span></div>
        ${d.dropped ? `<div class="lim">로그가 너무 많이 들어와 수집 서버를 켠 뒤로 ${num(d.dropped)}줄은 저장하지 않았습니다 (한 서버에서 10초에 3,000줄까지). 실제 요청 수는 이보다 많습니다.</div>` : ''}</div>`;
        const none = { err: `${span} 동안 실패한 요청이 없습니다`, slow: '로그에 걸린 시간이 없습니다. "연결 설정"의 로그에서 넣는 방법을 볼 수 있습니다', many: `${span} 동안 들어온 요청이 없습니다` }[sort];
        html += `<div class="panel"><div class="mwHead"><h2>${{ err: '에러가 많은 주소', slow: '느린 주소', many: '요청이 많은 주소' }[sort]}</h2><span class="quick">${SORTS.map(([k, t]) => `<button class="chip" type="button" data-websort="${k}" aria-pressed="${k === sort}">${t}</button>`).join('')}</span></div>
        ${!d.top.length ? `<div class="empty">${none}</div>` : `<div class="scroll"><table class="mwTop"><thead><tr><th>주소</th><th>실패한 응답</th><th class="num">5xx</th><th class="num">4xx</th><th class="num">요청</th><th class="num">실패 비율</th><th class="num">평균 시간</th><th class="fit"></th></tr></thead><tbody>${d.top.map((r, i) => `<tr data-row="${i}"><td><button class="lnk mono" type="button" data-webrow="${i}" title="이 주소의 로그 줄을 봅니다">${r.method ? `${esc(r.method)} ` : ''}${esc(r.route || '(주소가 없는 요청)')}</button></td><td>${r.codes.map(([c, k]) => `<span class="st ${c >= 500 ? 'critical' : 'warning'}">${c}</span> <span class="note">${num(k)}</span>`).join(' ') || '<span class="note">없음</span>'}</td><td class="num">${num(r.e5)}</td><td class="num">${num(r.e4)}</td><td class="num">${num(r.n)}</td><td class="num">${pct(r.e5 + r.e4, r.n)}%</td><td class="num">${r.ms == null ? '–' : fmtMs(r.ms)}</td><td class="fit">${r.route ? `<button class="chip" type="button" data-webtx="${(sort === 'err' ? r.bad || r.odd : 0) || r.last}" title="${sort === 'err' ? '가장 최근에 실패한' : '가장 최근의'} 요청을 앱이 어떻게 처리했는지 엽니다">앱에서 보기 →</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`}</div>`;
      } else if (d.busy) html += '<div class="panel empty">받아 둔 로그를 읽는 중입니다…</div>';
      else html += `<div class="lim">이어 둔 로그에서 아직 접속 기록을 찾지 못했습니다. 새 요청이 오면 나타납니다. 요청이 오는데도 비어 있으면 <button class="lnk" type="button" data-mwlink>로그 연결</button>에서 형식을 확인하세요.</div>`;
      if (d.errs.length) html += `<div class="panel"><div class="mwHead"><h2>최근 에러 로그 <span class="note">접속 기록이 아닌 줄</span></h2><button class="chip" type="button" data-errall>로그에서 모두 보기 →</button></div>${d.errs.map((r) => `<div class="mwErr"><span class="note mono">${fmtStamp(r.t)}</span><span class="mono" title="${esc(r.msg)}">${esc(r.msg.split('\n')[0].slice(0, 400))}</span></div>`).join('')}</div>`;
      if (d.hidden) html += '<p class="note">볼 권한이 없는 서버의 로그는 빠져 있습니다.</p>';
    }
    if (box.dataset.html !== html) { box.dataset.html = html; box.innerHTML = html; }
  }
  $('mwWeb').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !D1) return;
    if ('mwlink' in b.dataset) return openLink();
    if (b.dataset.websort) { sort = b.dataset.websort; return load(); }
    if (b.dataset.webtx) return window.openLogTx(b.dataset.webtx);
    if ('errall' in b.dataset) return showLogs(D1.name, { q: '-status>=100', lv: 'error' });
    if (b.dataset.webrow) { const r = D1.top[Number(b.dataset.webrow)]; return showLogs(D1.name, { q: `${r.method ? `method:${r.method} ` : ''}${r.route ? `route:${quote(r.route)}` : ''}${sort === 'err' ? ' status>=400' : ''}`.trim(), lv: '' }); }
  });
  function openLink() { go('mw', cur.name, 'conf'); setTimeout(() => $('mwLogConf').scrollIntoView({ block: 'start' }), 50); }
  window.openMwLink = openLink;

  // ---------- 연결 설정: 로그 잇기 ----------
  let said = ''; // 마지막으로 한 일의 결과
  let list = [], srcs = null, open = null; // open: 고치고 있는 것 { i(-1 이면 새로), l, res }
  const same = (a, b) => a.kind === b.kind && a.name === b.name && a.src === b.src;
  function drawConf() {
    const V = conf(), el = $('mwLogConf');
    if (!V) { el.innerHTML = ''; return; }
    list = V.logs; open = null;
    paint();
    if (admin()) fetch('/api/log-sources').then((r) => (r.ok ? r.json() : null)).then((r) => { if (r) { srcs = r.list; if (!open) paint(); } }).catch(() => {});
  }
  const tip = (t, title) => (t ? `<details class="mwTip"><summary>${title}</summary><p class="note">${esc(t.text)}</p><pre>${esc(t.code)}</pre></details>` : '');
  function paint() {
    const V = conf(), el = $('mwLogConf'), T = V.logTip || {};
    if (open) return paintEdit();
    const files = T.files && T.files.length ? T.files : ['/var/log/app/*.log'];
    const free = (srcs || []).filter((s) => !list.some((l) => same(l, s) || (l.src.includes('*') && l.kind === s.kind && l.name === s.name && s.src.startsWith(l.src.split('*')[0])))).sort((a, b) => (b.web > 0) - (a.web > 0) || b.last - a.last);
    const row = (x, right) => `<div class="mwSrc"><div><b class="mono" title="${esc(x.src)}">${esc(x.src || '콘솔에 찍은 로그')}</b><div class="note">${esc(KIND[x.kind])} ${esc(nameOf({ kind: x.kind, name: x.name }))}${x.what || ''}</div></div><span class="quick">${right}</span></div>`;
    el.innerHTML = `<div class="panel guide"><h2>로그 <span class="note">이 프로그램이 남기는 파일을 이으면 "로그" 메뉴와 "한눈에 보기"에 나옵니다</span></h2>
      ${list.length ? list.map((l, i) => row({ ...l, what: l.format || l.map ? ' · 형식을 직접 정함' : ' · 형식은 저절로 알아봄' }, admin() ? `<button class="btn" type="button" data-ledit="${i}">형식 확인</button><button class="btn" type="button" data-ldel="${i}">떼기</button>` : '')).join('') : '<p class="note">아직 이은 파일이 없습니다.</p>'}
      ${!admin() ? '' : `<h3 class="sect">받고 있는 로그에서 고르기</h3>${!srcs ? '<p class="note">불러오는 중…</p>' : free.length ? free.slice(0, 30).map((s) => row({ ...s, what: ` · ${num(s.n)}줄${s.web ? ' · <span class="st ok">접속 기록 있음</span>' : ''}` }, `<button class="btn" type="button" data-ladd="${srcs.indexOf(s)}">잇기</button>`)).join('') : `<p class="note">${list.length ? '더 이을 파일이 없습니다.' : '아직 받고 있는 로그 파일이 없습니다. 아래 방법으로 서버 에이전트가 읽게 하세요.'}</p>`}
      <details class="mwTip"${srcs && !srcs.some((s) => s.kind === 'server') ? ' open' : ''}><summary>여기에 없는 파일을 받으려면</summary><p class="note">이 프로그램이 도는 서버의 서버 에이전트 폴더에서 <span class="mono">watching.conf</span> 에 아래 줄을 넣고 에이전트를 다시 시작합니다. 새로 붙는 줄부터 들어오고, 몇 초 뒤 위 목록에 나타납니다. 파일 자리는 설정에 따라 다를 수 있습니다.</p><pre>"logs": ${esc(JSON.stringify(files))}</pre><p class="note">도커로 띄웠으면 로그가 컨테이너 안에만 있습니다. 로그 폴더를 바깥 폴더로 이어서(<span class="mono">docker run -v &lt;바깥 폴더&gt;:&lt;컨테이너의 로그 폴더&gt;</span>) 띄우고, 위에는 바깥 폴더의 파일을 적으세요.</p></details>
      ${tip(T.format, '응답시간도 보려면')}${tip(T.trace, '앱의 요청과 번호로 정확히 이으려면')}`}
      <div id="mwLogMsg" role="status">${said}</div></div>`;
  }
  const UNIT = { s: '초', ms: '밀리초', us: '마이크로초', ns: '나노초' };
  function paintEdit() {
    const { l, res } = open, m = l.map || {}, keys = [...new Set([...(res && res.keys ? res.keys : []), m.status, m.path, m.ms].filter(Boolean))];
    const sel = (k, t) => `<label>${t}<select class="inp" data-map="${k}"><option value="">저절로</option>${keys.map((x) => `<option${m[k] === x ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select></label>`;
    $('mwLogConf').innerHTML = `<div class="panel guide"><h2>로그 ${open.i < 0 ? '잇기' : '형식'} <span class="note">${esc(KIND[l.kind])} ${esc(nameOf({ kind: l.kind, name: l.name }))}</span></h2>
      <div class="stp"><label>파일<input class="inp mono" id="mwlSrc" maxlength="200" spellcheck="false" value="${esc(l.src)}"></label><span class="note">날짜마다 이름이 바뀌는 파일은 바뀌는 자리를 <b class="mono">*</b> 로 적습니다. 예: <span class="mono">access-*.log</span></span></div>
      <div class="stp"><label>로그 형식 <span class="note">비워 두면 저절로 알아봅니다</span><textarea class="inp mono" id="mwlFmt" rows="3" maxlength="4000" spellcheck="false">${esc(l.format || '')}</textarea></label><span class="note">직접 정한 형식을 쓰면 웹서버 설정의 그 줄을 그대로 붙여 넣으세요 (<span class="mono">log_format …</span> · <span class="mono">LogFormat …</span> · <span class="mono">#Fields: …</span>). 그 밖의 것은 로그 한 줄에서 값 자리를 이름으로 바꿔 적습니다. 예: <span class="mono">&lt;ip&gt; "&lt;request&gt;" &lt;status&gt; &lt;time_ms&gt;</span></span></div>
      <div id="mwlRes">${resHtml(res)}</div>
      ${keys.length ? `<details class="mwTip"${l.map || (res && !res.web) ? ' open' : ''}><summary>항목을 직접 고르기</summary><div class="mwMap">${sel('status', '응답 코드')}${sel('path', '주소')}${sel('ms', '걸린 시간')}<label>시간 단위<select class="inp" data-map="unit"><option value="">저절로</option>${Object.entries(UNIT).map(([k, t]) => `<option value="${k}"${m.unit === k ? ' selected' : ''}>${t}</option>`).join('')}</select></label></div></details>` : ''}
      <div class="quick" style="margin-top:12px"><button class="btn" type="button" data-ltry>확인</button><button class="btn primary" type="button" data-lsave>${open.i < 0 ? '잇기' : '저장'}</button><button class="btn" type="button" data-lback>취소</button><span id="mwLogMsg" role="status"></span></div></div>`;
  }
  function resHtml(r) {
    if (!r) return '<span class="note">확인하는 중…</span>';
    if (r.error && !r.seen) return bad(r.error);
    const head = r.web ? good(`최근 ${num(r.seen)}줄 중 ${num(r.web)}줄에서 응답 코드와 주소를 읽었습니다`) + (r.timed ? '' : ' <span class="note">걸린 시간은 없습니다</span>') : `<span class="note">최근 ${num(r.seen)}줄에 접속 기록이 없습니다. 에러 로그 같은 다른 로그라면 그대로 이으면 됩니다.</span>`;
    const off = r.own != null && r.own < r.seen ? `<div class="lim">적은 형식과 맞지 않는 줄이 ${num(r.seen - r.own)}줄 있습니다. 형식을 바꾼 지 얼마 안 됐다면 예전 줄일 수 있습니다.</div>` : '';
    return `${head}${off}${r.rows && r.rows.length ? `<div class="scroll"><table><thead><tr><th class="fit">응답</th><th>주소</th><th class="num">걸린 시간</th><th>접속 IP</th></tr></thead><tbody>${r.rows.map((x) => `<tr><td class="fit">${x.status}</td><td class="mono">${esc(`${x.method} ${x.path}`)}</td><td class="num">${x.ms == null ? '–' : fmtMs(x.ms)}</td><td class="mono">${esc(x.ip)}</td></tr>`).join('')}</tbody></table></div>` : r.line ? `<pre>${esc(r.line)}</pre>` : ''}`;
  }
  function grab() {
    const map = {};
    for (const s of document.querySelectorAll('#mwLogConf [data-map]')) if (s.value) map[s.dataset.map] = s.value;
    open.l = { ...open.l, src: $('mwlSrc').value.trim(), format: $('mwlFmt').value.trim(), map: map.status || map.path || map.ms ? map : null };
  }
  async function check() {
    const o = open;
    $('mwlRes').innerHTML = resHtml(null);
    const r = await postJson('/api/log-format-test', o.l).catch(() => null);
    if (open !== o) return;
    o.res = r || { error: '확인하지 못했습니다' };
    if ($('mwlSrc')) grab();
    paint();
  }
  async function save(next) {
    const name = conf().name, r = await postJson('/api/mw', { edit: true, name, logs: next }).catch(() => ({}));
    if (!conf() || conf().name !== name) return;
    if (!r.ok) { $('mwLogMsg').innerHTML = bad(r.error || '저장하지 못했습니다'); return; }
    said = `${good('저장했습니다')} <button class="chip" type="button" data-seelogs>로그 보기 →</button>`;
    await window.loadMw(true);
  }
  $('mwLogConf').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const d = b.dataset;
    said = '';
    if (d.ladd) { const s = srcs[Number(d.ladd)]; open = { i: -1, l: { kind: s.kind, name: s.name, src: s.src, format: '', map: null } }; paint(); return check(); }
    if (d.ledit) { const i = Number(d.ledit); open = { i, l: { ...list[i] } }; paint(); return check(); }
    if (d.ldel) return save(list.filter((_, i) => i !== Number(d.ldel)));
    if ('lback' in d) { open = null; return paint(); }
    if ('ltry' in d) { grab(); return check(); }
    if ('lsave' in d) { grab(); return save(open.i < 0 ? [...list, open.l] : list.map((l, i) => (i === open.i ? open.l : l))); }
    if ('seelogs' in d) return go('mw', cur.name, 'logs');
  });

  window.mwLogs = { load, drawConf, render };
  let at = 0; // 긴 기간은 셀 것이 많고 천천히 바뀌므로 덜 자주 묻는다
  setInterval(() => { if (FIXED || document.hidden || Date.now() - at < (RANGE > 3600000 ? 60000 : 9000)) return; at = Date.now(); load(); }, 10000);
})();
