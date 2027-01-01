// 데이터베이스 화면: 한눈에 보기(+ 복제 · 테이블과 인덱스) · 세션과 락(+ 무엇을 기다리나) · 느린 쿼리(+ DB 가 직접 센 문장 통계)
(() => {
  let R = null; // { name, from, to, past, info, last, rows, slow, recent, waits, stats }
  let openStmt = null; // 펼쳐 둔 문장 통계 줄
  let trend = null; // { k, rows } 펼친 문장의 추이
  let dot = null; // 분포도에서 고른 점
  let tsort = 'size', confQ = '', sesOpen = null, sesQ = '', sesState = '';
  let key = '';
  let killMsg = null; // 세션 끊기·쿼리 취소의 결과 문구
  let openSql = null; // 펼쳐 둔 느린 쿼리(문장 모양)
  const plans = new Map(); // 문장 → 실행 계획 결과
  const sqlOpen = new Set(); // 쿼리를 펼쳐 둔 세션 번호 (5초마다 다시 그려도 유지한다)
  const admin = () => typeof ME !== 'undefined' && ME && ME.role === 'admin';
  const here = (p) => cur.kind === 'db' && showing(`db-${p || cur.page}`);
  const box = (p) => document.querySelector(`section[data-page="db-${p}"] .dbBox`);
  const own = () => (R ? { from: R.from, to: R.to, past: R.past } : { from: Date.now() - LIVE_SPAN, to: Date.now(), past: false });
  const series = (f) => () => (R && R.name === cur.name ? R.rows.filter((r) => f(r) != null).map((r) => ({ t: r.t, v: f(r) })) : []);
  const n1 = (v) => String(Math.round(v));
  const E = () => DBE.of((R && R.info && R.info.engine) || (R && (R.rows || []).some((r) => r.qps != null) ? 'mysql' : undefined)); // 이 DB 종류의 이름 · 안내 (db-engines.js)
  const STATE = { active: ['ok', '실행 중'], lock: ['critical', '락 대기'], 'idle-tx': ['warning', '트랜잭션 열어 둠'], idle: ['', '쉬는 중'] };
  const cnt = (v) => Math.round(Number(v) || 0).toLocaleString();
  const ms1 = (v) => (v < 10 ? `${(Number(v) || 0).toFixed(1)}ms` : fmtMs(v)); // 1ms 보다 짧은 쿼리도 0 으로 뭉개지 않게
  const dur = (v) => (v >= 3600000 ? `${(v / 3600000).toFixed(1)}시간` : v >= 60000 ? `${(v / 60000).toFixed(1)}분` : ms1(v));
  const day = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${fmtTime(t).slice(0, 5)}`; };
  const bar = (pct, color) => `<div class="stack"><i style="flex:${Math.max(1, pct)};background:${color || C.blue}"></i><i style="flex:${Math.max(0, 100 - pct)};background:var(--surface-2)"></i></div>`;
  const limited = (k) => !!(R && R.last && (R.last.limits || []).includes(k)); // 계정 권한이 모자라 못 보는 것
  const grant = (what) => `<span class="mono">${esc(E().need[what])}</span>`; // 그것을 보려면 줄 권한
  // 행이 꽤 있는데(1,000행 이상) 인덱스보다 전체 훑기로 더 많이 읽은 테이블
  const fullScan = (t) => t.rows >= 1000 && (t.seqRows != null ? t.seqRows >= t.rows && t.seqRows > (t.idxRows || 0)
    : t.seqScan != null && t.seqScan > (t.idxScan || 0) && t.seqScan * t.rows >= 1e6); // 읽은 행 수를 모르는 DB 는 훑은 횟수로 어림한다

  // ---------- 복제 ----------
  function replHtml() {
    const s = R.last;
    const r = s && s.repl;
    if (!r) return '<div class="note">복제 상태를 아직 받지 못했습니다. (새 DB 에이전트가 5초마다 보냅니다)</div>';
    const lag = (v) => (v == null ? '–' : v < 1 ? '1초 미만' : v >= 120 ? `${(v / 60).toFixed(1)}분` : `${Math.round(v)}초`);
    if (r.role === 'none') return '<div><span class="st idle">–</span> <b>복제를 쓰지 않는 DB 입니다.</b></div><div class="note" style="margin-top:4px">이 DB 는 다른 DB 를 따라가지 않고, 이 DB 를 따라오는 복제본도 없습니다.</div>';
    if (r.role === 'unknown') {
      return r.denied
        ? `<div><span class="st warning">!</span> <b>복제 상태를 볼 권한이 없습니다.</b></div><div class="note" style="margin-top:4px">모니터링 계정에 ${grant('repl')} 을 주면 보입니다.</div>`
        : `<div><span class="st warning">!</span> <b>복제 상태를 읽지 못했습니다.</b></div><div class="note mono" style="margin-top:4px">${esc(r.error)}</div>`;
    }
    const reps = r.replicas || [];
    const list = reps.length
      ? '<table class="rules" style="margin-top:8px"><thead><tr><th>복제본</th><th>상태</th><th>방식</th><th>늦는 시간</th><th>밀린 양</th></tr></thead><tbody>' +
        reps.map((x) => `<tr><td>${esc(x.name || '–')}<div class="note">${esc(x.client)}</div></td><td>${x.state === 'streaming' ? '<span class="st ok">✓ 받는 중</span>' : `<span class="st warning">! ${esc(x.state || '?')}</span>`}</td><td>${x.sync === 'sync' || x.sync === 'quorum' ? '동기 (받을 때까지 기다림)' : x.sync ? '비동기' : '–'}</td><td>${lag(x.lagSec)}</td><td>${x.lagBytes == null ? '–' : fmtBytes(x.lagBytes)}</td></tr>`).join('') + '</tbody></table>'
      : '';
    if (r.role === 'replica') {
      const stopped = DBE.stopped(E(), r);
      const late = r.lagSec != null && r.lagSec >= rule('db', 'repl');
      const src = r.source ? `원본 <span class="mono">${esc(r.source)}</span>` : '원본';
      return (stopped
        ? `<div><span class="st critical">✕ 복제 멈춤</span> <b>이 DB 는 복제본인데, ${src} 에서 변경을 받아 오지 못하고 있습니다.</b></div>${r.error ? `<div class="note mono" style="margin-top:4px">${esc(r.error)}</div>` : ''}`
        : `<div><span class="st ${late ? 'warning' : 'ok'}">${late ? '! 뒤처짐' : '✓ 정상'}</span> <b>이 DB 는 복제본입니다.</b> ${src} 보다 <b>${lag(r.lagSec)}</b> 늦습니다.</div>`) +
        `<div class="note" style="margin-top:4px">복제본은 원본의 변경을 받아 그대로 따라 하는 DB 입니다. 늦는 시간이 길면 여기서 읽은 데이터가 그만큼 옛날 것입니다.${E().id === 'mysql' ? ` · 받기(IO) ${esc(r.io || '?')} · 적용(SQL) ${esc(r.sql || '?')}` : ''}</div>` + list;
    }
    const worst = Math.max(0, ...reps.map((x) => x.lagSec || 0));
    return `<div><span class="st ${worst >= rule('db', 'repl') ? 'warning' : 'ok'}">${worst >= rule('db', 'repl') ? '! 뒤처진 복제본 있음' : '✓ 정상'}</span> <b>이 DB 는 원본이고, 복제본 ${reps.length}대가 따라오고 있습니다.</b>${reps.some((x) => x.lagSec != null) ? ` 가장 늦는 복제본은 ${lag(worst)} 차이입니다.` : ''}</div>` + list;
  }

  // ---------- 테이블 · 인덱스 ----------
  function tablesHtml() {
    const st = R.stats;
    if (!st) return '<div class="panel"><h2>테이블 · 인덱스</h2><div class="note">테이블 통계를 기다리는 중입니다. DB 에이전트가 1분마다 보냅니다. 몇 분이 지나도 비어 있으면 DB 에이전트(agent/db-agent.js)를 새 것으로 바꿔 주세요.</div></div>';
    if (st.error && !st.tables.length) return `<div class="panel"><h2>테이블 · 인덱스</h2><div class="errbox"><span class="st critical">✕ 통계를 읽지 못함</span> <span class="mono">${esc(st.error)}</span></div></div>`;
    const tables = st.tables || [];
    const noUsage = (st.notes || []).includes('usage');
    const full = tables.filter(fullScan);
    const unused = st.unused || [];
    const big = tables[0];
    const denied = !big && !limited('nodb') && (st.notes || []).includes('tables');
    const lead = denied
      ? `<span class="st warning">! 테이블이 보이지 않습니다.</span> 테이블이 있지만 이 계정으로는 볼 수 없습니다. ${grant('tables')} 을 주면 이름과 크기가 보입니다. 테이블의 내용을 읽는 권한은 아닙니다.`
      : !big && limited('nodb')
      ? '<span class="st idle">–</span> 사용자가 만든 데이터베이스가 아직 없습니다. 만들면 테이블과 크기가 여기에 나옵니다.'
      : !big
      ? '<span class="st ok">✓</span> 아직 테이블이 없습니다.'
      : `<span class="st ${full.length || unused.length ? 'warning' : 'ok'}">${full.length || unused.length ? '! 살펴볼 곳 있음' : '✓ 정상'}</span> 가장 큰 테이블은 <b class="mono">${esc(big.name)}</b> (${fmtBytes(big.size)}${big.rows == null ? '' : ` · 약 ${cnt(big.rows)}행`}) 입니다. ` +
        (noUsage ? '읽는 방식과 인덱스 사용 여부는 권한이 없어 볼 수 없습니다.' : `인덱스 없이 전체를 훑는 테이블 <b>${full.length}개</b>, 한 번도 쓰이지 않은 인덱스 <b>${unused.length}개</b>.`);
    const since = st.since ? `${day(st.since)} 부터 쌓인 통계` : E().since;
    const how = (t) => {
      if (t.seqRows == null && t.seqScan != null) {
        if (!t.seqScan && !t.idxScan) return '<span class="note">읽은 적 없음</span>';
        const part = (t.seqScan / (t.seqScan + (t.idxScan || 0))) * 100;
        return `${bar(part, fullScan(t) ? C.warn : C.blue)}<div class="note">${fullScan(t) ? '<span class="st warning">! 전체 훑기</span> ' : ''}전체 훑기 ${cnt(t.seqScan)}번 · 인덱스로 ${cnt(t.idxScan || 0)}번</div>`;
      }
      if (t.seqRows == null) return '<span class="note">–</span>';
      const all = t.seqRows + (t.idxRows || 0);
      if (!all) return '<span class="note">읽은 적 없음</span>';
      const pct = (t.seqRows / all) * 100;
      return `${bar(pct, fullScan(t) ? C.warn : C.blue)}<div class="note">${fullScan(t) ? '<span class="st warning">! 전체 훑기</span> ' : ''}읽은 행의 ${pct.toFixed(0)}% 를 인덱스 없이${t.seqScan != null ? ` · 전체 훑기 ${cnt(t.seqScan)}번` : ''}</div>`;
    };
    return `<div class="verdict">${lead}</div>` + dbMore.spaces(st, (st.notes || []).includes('spaces') ? grant('spaces') : '') +
      (big
        ? dbMore.tables(R, tsort, E(), `테이블 <span class="note">${tables.length > 50 ? '50개까지 · ' : `${tables.length}개 · `}${since} · ${st.tablesAt ? `${fmtTime(st.tablesAt)} 에 잰 값 (${E().tableEvery || '5분'}마다 다시 잽니다)` : `1분마다 갱신 (${fmtTime(st.t)} 기준)`}</span>`, how, noUsage ? `<div class="note" style="margin-top:8px">"어떻게 읽나"와 안 쓰는 인덱스는 이 계정으로 볼 수 없습니다. ${grant('usage')} 을 주면 보입니다.</div>` : `<div class="note" style="margin-top:8px">전체 훑기 = 인덱스를 쓰지 않고 테이블을 처음부터 끝까지 읽는 것. 작은 테이블은 괜찮지만, 큰 테이블에서 자주 일어나면 인덱스가 필요합니다.${E().readNote ? ` ${E().readNote}` : ''}</div>`)
        : '') +
      (unused.length
        ? '<div class="panel" style="margin-top:10px"><h2>한 번도 쓰이지 않은 인덱스 <span class="note">읽을 때는 안 쓰이는데, 쓸 때마다 같이 고쳐야 해서 느려지고 자리도 차지합니다</span></h2>' +
          '<table class="rules"><thead><tr><th>테이블</th><th>인덱스</th><th class="r">크기</th></tr></thead><tbody>' +
          unused.slice(0, 30).map((x) => `<tr><td class="mono">${esc(x.table)}</td><td class="mono">${esc(x.name)}</td><td class="r">${x.size == null ? '–' : fmtBytes(x.size)}</td></tr>`).join('') + '</tbody></table>' +
          `<div class="note" style="margin-top:8px">${since} 기준입니다. 한 달에 한 번 도는 작업에서만 쓰는 인덱스일 수 있으니, 지우기 전에 통계가 충분히 쌓였는지 확인하세요. 기본 키 · 중복 방지(UNIQUE) 인덱스는 여기서 뺐습니다.${E().unusedNote ? ` ${E().unusedNote}` : ''}</div></div>`
        : '') +
      (st.lastError ? `<div class="note" style="margin-top:6px">마지막 수집은 실패했습니다 (위는 ${fmtTime(st.t)} 값): <span class="mono">${esc(st.lastError)}</span></div>` : '');
  }

  // ---------- 무엇을 기다리나 (대기 이벤트) ----------
  const waitName = (w) => DBE.waitName(E(), w);
  function waitsHtml() {
    const w = R.waits;
    const head = '<h2>실행 중인 세션은 무엇을 기다렸나 <span class="note">최근 10분 · 1초마다 살펴본 결과 (대기 이벤트)</span></h2>';
    if (!w || !w.ticks) return `<div class="panel" style="margin-top:12px">${head}<div class="note">아직 모인 기록이 없습니다. (새 DB 에이전트가 5초마다 보냅니다)</div></div>`;
    const total = w.list.reduce((a, x) => a + x.n, 0);
    if (!total && limited('process') && !(R.last.sessions || []).length) return `<div class="panel" style="margin-top:12px">${head}<div class="note">권한이 없어 볼 수 없습니다.</div></div>`;
    if (!total) return `<div class="panel" style="margin-top:12px">${head}<div><span class="st ok">✓</span> 최근 10분 동안 살펴볼 때마다 실행 중인 쿼리가 없었습니다. 기다린 것도 없습니다.</div></div>`;
    const isLock = (x) => E().isLock.test(x.wait);
    const lockPct = (w.list.filter(isLock).reduce((a, x) => a + x.n, 0) / total) * 100;
    const top = w.list[0];
    const name = (x) => waitName(x.wait) || x.wait;
    return `<div class="panel" style="margin-top:12px">${head}` +
      `<div style="margin-bottom:8px"><span class="st ${lockPct >= 30 ? 'warning' : 'ok'}">${lockPct >= 30 ? '!' : '✓'}</span> 실행 중인 세션은 평균 <b>${(total / w.ticks).toFixed(total / w.ticks < 10 ? 1 : 0)}개</b>였고, 그 시간의 <b>${((top.n / total) * 100).toFixed(0)}%</b> 는 "${esc(name(top).split(' — ')[0])}" 이었습니다.${lockPct >= 30 && !isLock(top) ? ` 락 대기도 ${lockPct.toFixed(0)}% 입니다.` : ''}</div>` +
      w.list.slice(0, 10).map((x) => `<div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(48px,24%) 44px;gap:10px;align-items:center;padding:5px 0;border-top:1px solid var(--border)"><span>${esc(name(x))}${waitName(x.wait) ? ` <span class="note mono">${esc(x.wait)}</span>` : ''}</span>${bar((x.n / total) * 100, isLock(x) ? C.crit : C.blue)}<span style="text-align:right">${((x.n / total) * 100).toFixed(0)}%</span></div>`).join('') +
      '<div class="note" style="margin-top:8px">쿼리가 느릴 때 "일하느라 느린지, 무언가를 기다리느라 느린지"를 가릅니다. 락 대기나 디스크 대기가 크면 쿼리 자체보다 그쪽이 원인입니다.</div></div>';
  }

  // ---------- 문장 통계 (DB 가 직접 센 것 — 1초보다 짧은 쿼리까지) ----------
  function stmtsHtml() {
    const st = R.stats;
    const head = '<h2>DB 가 직접 센 문장 통계 <span class="note">1초보다 짧은 쿼리까지 모두 · 값만 다른 같은 문장은 하나로</span></h2>';
    const wrap = (inner) => `<div class="panel" style="margin-top:10px">${head}${inner}</div>`;
    if (!st) return wrap('<div class="note">문장 통계를 기다리는 중입니다. DB 에이전트가 1분마다 보냅니다.</div>');
    if (st.stmtState === 'no-preload') return wrap('<div><span class="st idle">–</span> <b>이 PostgreSQL 은 문장 통계(pg_stat_statements)가 꺼져 있습니다.</b></div><div class="note" style="margin-top:4px">위 "느린 쿼리"는 ' + fmtMs(R.info ? R.info.slowMs : 1000) + ' 넘게 도는 것만 잡습니다. 짧지만 아주 자주 도는 쿼리까지 보려면: postgresql.conf 에 <span class="mono">shared_preload_libraries = \'pg_stat_statements\'</span> 를 넣고 DB 를 다시 시작한 뒤, <span class="mono">CREATE EXTENSION pg_stat_statements;</span> 를 한 번 실행하세요. 그러면 1분 안에 여기에 나옵니다.</div>');
    if (st.stmtState === 'no-ext') return wrap('<div><span class="st idle">–</span> <b>문장 통계가 한 단계만 남았습니다.</b></div><div class="note" style="margin-top:4px">이 데이터베이스에서 <span class="mono">CREATE EXTENSION pg_stat_statements;</span> 를 한 번 실행하면 1분 안에 여기에 나옵니다.</div>');
    if (st.stmtState === 'off') return wrap(`<div><span class="st warning">!</span> <b>이 DB 는 문장 통계(performance_schema)가 꺼져 있습니다.</b></div><div class="note" style="margin-top:4px">MariaDB 는 처음부터 꺼져 있습니다. 켜려면 DB 설정 파일(my.cnf)의 <span class="mono">[mysqld]</span> 아래에 <span class="mono">performance_schema = ON</span> 을 넣고 DB 를 다시 시작하세요. 위 "느린 쿼리"는 ${fmtMs(R.info ? R.info.slowMs : 1000)} 넘게 도는 것만 잡으며, 꺼져 있어도 나옵니다.</div>`);
    if (st.stmtState === 'denied') return wrap(`<div><span class="st warning">!</span> <b>문장 통계를 볼 권한이 없습니다.</b></div><div class="note" style="margin-top:4px">모니터링 계정에 ${grant('stmts')} 을 주면 1초보다 짧은 쿼리까지 여기에 나옵니다.</div>`);
    if (st.stmtState !== 'ok') return wrap(`<div><span class="st warning">!</span> <b>문장 통계를 읽지 못했습니다.</b></div><div class="note mono" style="margin-top:4px">${esc(st.stmtError || st.error || '')}</div>`);
    const list = st.stmts || [];
    if (!list.length) return wrap('<div><span class="st ok">✓</span> 아직 기록된 문장이 없습니다.</div>');
    const total = list.reduce((a, q) => a + q.totalMs, 0) || 1;
    const top = list[0];
    const recent = st.stmtSec > 0;
    return wrap(
      `<div style="margin-bottom:8px">시간을 가장 많이 쓴 문장은 <b>${cnt(top.calls)}번</b> 실행돼 모두 <b>${dur(top.totalMs)}</b> (보이는 문장 전체의 ${((top.totalMs / total) * 100).toFixed(0)}%) 를 썼습니다. 한 번은 평균 ${ms1(top.avgMs)} 입니다. <span class="note">${st.since ? day(st.since) + ' 부터' : '처음부터'} 쌓인 값 · ${fmtTime(st.t)} 기준</span></div>` +
      '<table class="rules"><thead><tr><th></th><th>문장</th><th class="r">실행 횟수</th><th class="r">평균</th><th class="r">한 번에 행</th><th class="r">가장 길게</th><th style="width:16%;padding-left:28px">모두 합쳐</th><th class="r">' + (recent ? `최근 ${st.stmtSec}초` : '최근') + '</th></tr></thead><tbody>' +
      list.slice(0, 30).map((q, i) => {
        const open = openStmt === (q.id || q.sql || q.shape || i), full = false;
        return `<tr class="dbStmt" data-i="${i}" data-k="${esc(q.id || q.sql || q.shape || i)}" style="cursor:pointer"><td><b>${i + 1}</b></td><td class="mono" style="max-width:520px;${full ? 'white-space:pre-wrap;word-break:break-all' : 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap'}" title="${open ? '' : esc(q.sql)}">${esc(q.sql)}` +
          `${q.noIndex ? `<div class="note" style="white-space:normal"><span class="st warning">! 인덱스 없이 ${cnt(q.noIndex)}번</span>${q.examined != null && q.calls ? ` · 한 번에 평균 ${cnt(q.examined / q.calls)}행을 살펴봄` : ''}</div>` : ''}</td>` +
          `<td class="r">${cnt(q.calls)}</td><td class="r"><b>${ms1(q.avgMs)}</b></td><td class="r">${q.calls ? cnt(q.rows / q.calls) : '–'}</td><td class="r">${q.maxMs == null ? '–' : ms1(q.maxMs)}</td><td style="padding-left:28px">${bar((q.totalMs / total) * 100)}<div class="note">${dur(q.totalMs)} · ${((q.totalMs / total) * 100).toFixed(0)}%</div></td>` +
          `<td class="r">${q.dCalls == null ? '<span class="note">–</span>' : q.dCalls ? `${cnt(q.dCalls)}번<div class="note">${dur(q.dMs || 0)}</div>` : '<span class="note">0번</span>'}</td></tr>` + (open ? `<tr class="dbDet"><td colspan="8">${dbMore.stmt(q, trend && trend.k === q.k ? trend.rows : null, R, planHtml(plans.get(q.sql)))}</td></tr>` : '');
      }).join('') + '</tbody></table>' +
      '<div class="note" style="margin-top:8px">평균은 짧아도 실행 횟수가 아주 많으면 DB 시간을 가장 많이 씁니다. 그런 문장은 호출 횟수를 줄이는 것(묶어서 한 번에 · 캐시)이 효과적입니다. 줄을 누르면 문장 전체와 추이, 실행 계획을 볼 수 있습니다. 모니터링이 DB 상태를 보려고 던진 조회는 뺐습니다.</div>');
  }

  // ---------- 한눈에 보기 ----------
  function dashSkeleton(el) {
    el.innerHTML =
      '<div class="verdict dbLead"></div><div class="row kpis dbKpis" style="margin-top:10px"></div>' +
      '<div class="row c2" style="margin-top:10px">' +
      '<div class="panel"><h2>접속 수 <span class="note">개 · 한도에 닿으면 새 접속이 거절됩니다</span></h2><canvas id="cDbConn" class="line"></canvas></div>' +
      '<div class="panel"><h2 class="dbH2"></h2><canvas id="cDbTps" class="line"></canvas></div></div>' +
      '<div class="row c2" style="margin-top:10px">' +
      '<div class="panel"><h2>실행 중인 쿼리 · 락 대기 <span class="note">개 · 락 대기가 이어지면 요청이 밀립니다</span></h2><canvas id="cDbAct" class="line"></canvas></div>' +
      '<div class="panel"><h2>캐시 적중률 <span class="note">% · 낮으면 디스크를 읽느라 느려집니다 (보통 95% 이상)</span></h2><canvas id="cDbHit" class="line"></canvas></div></div>' +
      '<div class="row c2" style="margin-top:10px">' +
      '<div class="panel dbRb"><h2>되돌린 트랜잭션 <span class="note">건/초 · 에러로 취소된 작업 (롤백)</span></h2><canvas id="cDbRb" class="line"></canvas></div>' +
      '<div class="panel"><h2 class="dbTmpH"></h2><canvas id="cDbTmp" class="line"></canvas></div>' +
      '<div class="panel dbRowsP"><h2>읽은 행 · 고친 행 <span class="note">행/초</span></h2><canvas id="cDbRows" class="line"></canvas></div>' +
      '<div class="panel"><h2>DB 크기 <span class="note">테이블별 증가는 "테이블 · 용량"에서</span></h2><canvas id="cDbSize" class="line"></canvas></div></div>' +
      '<div class="row kpis dbX" style="margin-top:10px"></div>' + [0, 2].map((i) => `<div class="row c2 dbXrow" style="margin-top:10px">${[i, i + 1].map((k) => `<div class="panel" data-dbx="${k}"><h2></h2><canvas id="cDbX${k}" class="line"></canvas></div>`).join('')}</div>`).join('') +
      '<div class="row c2" style="margin-top:10px"><div class="panel"><h2>먼저 볼 곳</h2><div class="dbTodo"></div></div><div class="panel"><h2>이 데이터베이스</h2><div class="dbInfo"></div></div></div>' +
      '<div class="panel" style="margin-top:10px"><h2>이 DB 를 부르는 애플리케이션 <span class="note">최근 60초 · 누르면 그 애플리케이션의 호출 관계도로 갑니다</span></h2><div class="dbCallers"></div></div>' +
      '<div class="panel" style="margin-top:10px"><h2>복제 <span class="note">다른 DB 로 데이터를 실시간으로 베껴 두는 것 · 얼마나 늦게 따라가는지</span></h2><div class="dbRepl"></div></div>' +
      '';
    lineChart('cDbConn', series((r) => r.conn), { min: 10, fmt: n1, tip: (v) => `접속 ${v.toFixed(0)}개`, own });
    lineChart('cDbTps', series((r) => r[E().rate]), { min: 5, fmt: n1, tip: (v) => `1초에 ${v.toFixed(1)}건`, own });
    lineChart('cDbAct', series((r) => r.active), { min: 5, fmt: n1, tip: (v) => `실행 중 ${v.toFixed(0)}개`, own });
    lineChart('cDbRb', series((r) => r.rollback), { min: 1, fmt: (v) => String(Math.round(v * 10) / 10), tip: (v) => `1초에 ${v.toFixed(1)}건`, own });
    lineChart('cDbTmp', series((r) => r.temp), { get min() { return E().temp.count ? 5 : 1048576; }, fmt: (v) => (E().temp.count ? n1(v) : fmtBytes(v)), tip: (v) => `${E().temp.count ? `5초에 ${v.toFixed(1)}` : fmtBytes(v)}${E().temp.tail}`, own });
    lineChart('cDbRows', series((r) => r.rowsRead), { min: 10, fmt: (v) => cnt(v), tip: (v) => { const r = R && R.rows.find((x) => x.rowsRead === v); return `읽음 ${cnt(v)}행/초${r && r.rowsWrite != null ? ` · 고침 ${cnt(r.rowsWrite)}행/초` : ''}`; }, own });
    lineChart('cDbSize', series((r) => r.size), { min: 1048576, fmt: (v) => fmtBytes(v), tip: (v) => fmtBytes(v), own });
    for (let i = 0; i < 4; i++) lineChart(`cDbX${i}`, series((r) => r[`x_${(E().extras[i] || [])[0]}`]), { get min() { return /^b/.test((E().extras[i] || [])[2]) ? 1048576 : 5; }, fmt: (v) => xShow(i)(v), tip: (v) => xShow(i)(v), own });
    lineChart('cDbHit', series((r) => r.hit), { min: 100, fmt: n1, tip: (v) => `${v.toFixed(1)}%`, own });
  }
  // 그 DB 에만 있는 지표
  const xShow = (i) => DBE.show[(E().extras[i] || [])[2]] || DBE.show.n;
  function extraTiles(s) {
    const x = s.x || {}, list = E().extras.filter(([k]) => x[k] != null);
    if (!list.length || (s.down && !R.past)) return '';
    return R.past ? spanTiles(R.rows || [], list.map(([k, title, f]) => [title, (r) => r[`x_${k}`], '', DBE.show[f]])) : kpiTiles(list.map(([k, title, f, why]) => [title, DBE.show[f](x[k]), '', why, k === 'grants' && x[k] > 0 ? 'warning' : undefined]));
  }
  // 고른 기간의 값
  const whole = (v) => v.toFixed(v < 10 && v % 1 ? 1 : 0);
  const pastTiles = (m) => spanTiles(R.rows || [], [
    ['접속 수', (r) => r.conn, '개', whole, 'max', (a) => over(m.maxConn ? (a.max / m.maxConn) * 100 : 0, rule('db', 'conn'))],
    [E().rateName, (r) => r[E().rate], '건/초', (v) => v.toFixed(1)],
    ['실행 중인 쿼리', (r) => r.active, '개', whole],
    ['락 대기', (r) => r.waiting, '개', whole, 'max', (a) => (a.max >= 1 ? 'warning' : 'ok')],
    ['캐시 적중률', (r) => r.hit, '%', (v) => v.toFixed(1), 'min', (a) => (a.min < 90 ? 'warning' : 'ok')],
  ]);
  function renderDash() {
    const el = box('dash');
    if (!el) return;
    if (!el.firstChild) dashSkeleton(el);
    const s = R.last;
    const lead = el.querySelector('.dbLead');
    lead.style.display = '';
    if (!s) { // 수집 서버가 다시 켜진 뒤 에이전트가 아직 오지 않았다: 남은 기록이 있으면 처음 연결하는 것이 아니다
      const last = (R.rows || []).at(-1);
      el.querySelector('.dbRepl').innerHTML = replHtml(); el.querySelector('.dbCallers').innerHTML = callersHtml();
      const tg = D.targets.get('db:' + cur.name), old = tg && tg.first && Date.now() - tg.first > 120000;
      lead.innerHTML = last ? `<span class="st critical">✕ 멈춤</span> DB 에이전트가 지금 데이터를 보내지 않습니다. 아래는 남아 있는 기록입니다.` : R.past ? '이 기간에는 남아 있는 기록이 없고, DB 에이전트도 지금 데이터를 보내지 않습니다.' : old ? '<span class="st critical">✕ 멈춤</span> DB 에이전트가 지금 데이터를 보내지 않습니다. 위쪽 "기간"에서 더 긴 기간을 고르면 남아 있는 기록이 나옵니다.' : 'DB 에이전트의 첫 데이터를 기다리는 중입니다.';
      el.querySelector('.dbKpis').innerHTML = R.past && last ? pastTiles({}) : '';
      return;
    }
    el.querySelector('.dbRepl').innerHTML = replHtml();
    el.querySelector('.dbCallers').innerHTML = callersHtml();
    el.querySelector('.dbTmpH').innerHTML = `${E().temp.title} <span class="note">${E().temp.note}</span>`;
    el.querySelector('.dbRb').hidden = E().hideRollback; el.querySelector('.dbRowsP').hidden = E().hideRows; // 그 DB 가 알려 주지 않는 것
    el.querySelector('.dbX').innerHTML = extraTiles(s);
    el.querySelectorAll('[data-dbx]').forEach((x, i) => { const d = E().extras[i]; x.hidden = !d; if (d) x.querySelector('h2').innerHTML = `${esc(d[1])} <span class="note">${esc(d[3])}</span>`; });
    el.querySelectorAll('.dbXrow').forEach((x) => { x.hidden = !E().extras.length; });
    const ss = s.sessions || [];
    const blind = limited('locks') || (limited('process') && !ss.length); // 권한이 없어 락 관계를 못 보는데 "락 대기 없음"이라고 하면 거짓말이 된다
    const stale = Date.now() - s.t > 20000;
    const waiting = ss.filter((x) => x.state === 'lock');
    const active = ss.filter((x) => x.state === 'active' || x.state === 'lock');
    const idleTx = ss.filter((x) => x.state === 'idle-tx');
    const m = s.m || {};
    const pct = m.maxConn ? (m.conn / m.maxConn) * 100 : 0;
    const longest = active.filter((x) => !x.own).sort((a, b) => b.runMs - a.runMs)[0];
    const bad = [];
    if (pct >= rule('db', 'conn')) bad.push(`접속 수가 한도의 <b>${pct.toFixed(0)}%</b> 입니다 (${m.conn} / ${m.maxConn}). 더 늘면 새 접속이 거절됩니다.`);
    if (waiting.length) bad.push(`<b>${waiting.length}개</b> 세션이 다른 세션이 쥔 락을 기다리고 있습니다. "세션 · 락" 에서 누가 막고 있는지 확인하세요.`);
    if (longest && longest.runMs >= 30000) bad.push(`<b>${fmtMs(longest.runMs)}</b> 째 도는 쿼리가 있습니다.`);
    if (idleTx.some((x) => x.xactMs >= 60000)) bad.push('트랜잭션을 연 채 1분 넘게 쉬고 있는 세션이 있습니다. 락을 쥐고 있을 수 있습니다.');
    lead.innerHTML = R.past
      ? '위 숫자와 그래프는 고른 기간의 값이고, 아래의 테이블 · 복제 정보는 지금 상태입니다. 그때 어떤 세션이 막고 있었는지는 "세션 · 락"의 "지난 시점"에서 볼 수 있습니다.'
      : stale
      ? `<span class="st critical">✕ 멈춤</span> DB 에이전트가 ${fmtTime(s.t)} 이후로 데이터를 보내지 않습니다. 아래는 그때 값입니다.`
      : s.down
        ? `<span class="st critical">✕ 접속 불가</span> DB 에이전트가 DB 에 접속하지 못하고 있습니다 — <span class="mono">${esc(s.down)}</span>`
        : bad.join('<br>');
    // 맨 위 한 줄 요약과 같은 말은 되풀이하지 않는다: 덧붙일 말이 있을 때만 보인다
    lead.style.display = lead.innerHTML ? '' : 'none';
    const rate = m[E().rate];
    el.querySelector('.dbKpis').innerHTML = R.past ? pastTiles(m) : s.down ? '' : kpiTiles([
      m.conn == null ? ['접속 수', '?', '', '권한이 없어 볼 수 없음', 'warning'] : ['접속 수', m.conn, `/ ${m.maxConn}`, `한도의 ${pct.toFixed(0)}% · 쉬는 접속 ${ss.filter((x) => x.state === 'idle').length}개${E().connNote ? ` · ${E().connNote}` : ''}`, over(pct, rule('db', 'conn'))],
      [E().rateName, rate == null ? '–' : rate.toFixed(1), '건/초', m.rollback ? `되돌림(롤백) ${m.rollback.toFixed(1)}건/초` : '최근 5초 평균'],
      limited('process') && !ss.length ? ['실행 중인 쿼리', '?', '', '권한이 없어 볼 수 없음', 'warning'] : ['실행 중인 쿼리', active.length, '개', longest ? `${waiting.length ? `그중 락 대기 ${waiting.length}개 · ` : ''}가장 오래된 것 ${fmtMs(longest.runMs)} 째` : '지금 도는 쿼리 없음', longest && longest.runMs >= 30000 ? 'warning' : 'ok'],
      blind && !waiting.length ? ['락 대기', '?', '', '권한이 없어 볼 수 없음', 'warning'] : ['락 대기', waiting.length, '개', waiting.length ? '다른 세션을 기다리는 중' : '서로 막는 세션 없음', waiting.length ? 'critical' : 'ok'],
      ['캐시 적중률', m.hit == null ? '–' : m.hit.toFixed(1), '%', '메모리에서 바로 읽은 비율', m.hit == null ? '' : m.hit < 90 ? 'warning' : 'ok'],
      limited('nodb') ? ['DB 크기', '0', 'B', '사용자가 만든 DB 가 아직 없음'] : limited('tables') || m.size == null ? ['DB 크기', '?', '', '권한이 없어 볼 수 없음', 'warning'] : ['DB 크기', fmtBytes(m.size || 0).split(' ')[0], fmtBytes(m.size || 0).split(' ')[1] || '', E().sizeNote],
    ]);
    el.querySelector('.dbH2').innerHTML = `${E().rateName} <span class="note">건/초 · 일이 얼마나 들어오는지</span>`;
    const top = R.slow.slice(0, 3), dead = R.rows.reduce((a, r) => a + (r.deadlocks || 0), 0);
    const full = R.stats ? (R.stats.tables || []).filter(fullScan) : [];
    const rp = s.repl;
    el.querySelector('.dbTodo').innerHTML =
      (waiting.length ? `<div class="todo"><span class="st critical">✕</span> 락 대기 ${waiting.length}개 <button class="chip" data-dbgo="sessions">누가 막고 있나 보기 →</button></div>` : '') +
      (rp && rp.role === 'replica' && (DBE.stopped(E(), rp) || (rp.lagSec != null && rp.lagSec >= rule('db', 'repl'))) ? '<div style="padding:5px 0"><span class="st warning">!</span> 복제가 멈췄거나 뒤처져 있습니다 — 아래 "복제" 를 보세요.</div>' : '') +
      (dead ? `<div style="padding:5px 0"><span class="st warning">!</span> 이 기간에 교착 상태(데드락)가 <b>${cnt(dead)}번</b> 있었습니다. DB 가 한쪽 작업을 강제로 취소했다는 뜻입니다.</div>` : '') +
      (dbMore.tight(R.stats).length ? `<div style="padding:5px 0"><span class="st warning">!</span> 거의 찬 저장 공간 ${dbMore.tight(R.stats).length}개 (<span class="mono">${esc(dbMore.tight(R.stats).slice(0, 3).map((t) => t.name).join(', '))}</span>) <button class="chip" data-dbgo="tables">저장 공간 보기 →</button></div>` : '') +
      (full.length ? `<div style="padding:5px 0"><span class="st warning">!</span> 인덱스 없이 전체를 훑는 테이블 ${full.length}개 (<span class="mono">${esc(full.slice(0, 3).map((t) => t.name).join(', '))}</span>) <button class="chip" data-dbgo="tables">테이블 보기 →</button></div>` : '') +
      (top.length
        ? top.map((q) => `<div style="padding:5px 0;border-top:1px solid var(--border)"><div class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(q.shape)}">${esc(q.shape)}</div><div class="note">느린 실행 ${q.n}번 · 평균 ${fmtMs(q.avg)} · 가장 길게 ${fmtMs(q.max)}</div></div>`).join('') + '<div style="margin-top:8px"><button class="chip" data-dbgo="slow">느린 쿼리 모두 보기 →</button></div>'
        : waiting.length ? '' : `<div class="note">이 기간에 ${fmtMs(R.info ? R.info.slowMs : 1000)} 넘게 걸린 쿼리가 없습니다.</div>`);
    el.querySelector('.dbInfo').innerHTML = [['종류', s.version || E().name], ['데이터베이스', s.dbname], ['느린 쿼리 기준', `${fmtMs(s.slowMs)} 이상`], ['쿼리 취소 · 세션 끊기', s.control ? '화면에서 실행 가능 (관리자)' : '에이전트에서 막아 둠']]
      .map(([k, v]) => `<div style="display:flex;gap:12px;padding:3px 0"><span class="note" style="width:150px">${k}</span><span class="mono">${esc(String(v || '–'))}</span></div>`).join('');
  }

  // ---------- 세션 · 락 ----------
  // ---------- 지난 시점 다시 보기 ----------
  let P = null; // { name, from, to, rows, s, busy } 지난 시점을 보는 중이면
  const modeBar = () => `<div class="stbar" style="margin-bottom:10px"><span class="seg" role="group" aria-label="언제의 세션을 볼까">${[['now', '지금'], ['past', '지난 시점']].map(([k, n]) => `<button type="button" data-dbwhen="${k}" aria-pressed="${(k === 'past') === !!P}">${n}</button>`).join('')}</span>${P ? '' : '<span class="note">문제가 있던 때의 세션과 락을 다시 볼 수 있습니다.</span>'}</div>`;
  let want = 0; // 요청의 SQL 단계에서 넘어온 시각
  // 요청이 부른 DB 가 모니터링 중이면, 그때의 세션 화면으로 가는 단추. target 은 "DB이름@주소", t 는 그 SQL 이 돌던 때
  // 주소는 앱과 DB 에이전트가 서로 다르게 부를 수 있어(컨테이너 이름, IP) DB 이름으로 찾고, 여러 개면 모두 보여 준다
  window.dbLinks = (target, t) => {
    const db = String(target || '').split('@')[0].toLowerCase();
    if (!db || typeof D === 'undefined') return '';
    const host = String(target).split('@')[1] || '', all = [...D.targets.values()].filter((v) => v.kind === 'db' && ((D.dbs[v.name] || {}).last || {}).dbname && D.dbs[v.name].last.dbname.toLowerCase() === db);
    const hit = all.filter((v) => D.dbs[v.name].last.dbhost === host);
    return (hit.length ? hit : all).slice(0, 4).map((v) => ` <button class="chip" type="button" data-dbgo="${esc(v.name)}" data-dbt="${Math.round(t)}" title="이 SQL 이 돌던 때, DB 에서 어떤 세션이 일하고 누가 막고 있었는지 봅니다">${esc(v.name)} · 그때의 DB 세션 →</button>`).join('');
  };
  // 이 DB 를 부르는 애플리케이션 (앱 화면의 호출 관계도를 DB 쪽에서 본 것)
  function callersHtml() {
    const l = window.mapView.dbCallers(cur.name);
    if (!l.length && !R.last) return '<div class="note">DB 에이전트가 끊겨 있어, 이 DB 의 이름과 주소를 몰라 어느 애플리케이션이 부르는지 짝지을 수 없습니다.</div>'; // 모르는 것을 "없습니다"라고 하지 않는다
    if (!l.length) return '<div class="note">최근 60초 동안 이 DB 를 부른 애플리케이션이 없습니다. 에이전트를 붙이지 않은 프로그램이 부른 것은 여기에 나오지 않습니다.</div>';
    return `<div class="note" style="margin-bottom:6px">DB 이름과 서버 주소가 같은 것을 짝지은 것입니다. 같은 서버에 이름이 같은 DB 가 여럿이면(포트만 다른 경우 등) 가리지 못합니다.</div><div class="mstack dbCall"><table class="rules"><thead><tr><th>애플리케이션</th><th>부른 주소</th><th class="r">호출</th><th class="r">평균</th><th class="r">실패</th></tr></thead><tbody>${l.map((x) => `<tr><td><button class="linky" type="button" data-dbapp-map="${esc(x.app)}"><b>${esc(x.app)}</b> →</button></td><td class="mono">${esc(x.target)}${x.sure ? '' : '<div class="note">DB 이름으로 짝지음 · 주소가 다르게 적혀 있거나 후보가 여럿입니다</div>'}</td><td class="r">${window.mapView.rate(x.e)}</td><td class="r">${fmtMs(x.e.avg)}</td><td class="r">${x.e.errRate ? `<span class="st ${x.e.errRate >= 10 ? 'critical' : 'warning'}">${x.e.errRate.toFixed(1)}%</span>` : '0%'}</td></tr>`).join('')}</tbody></table></div>`;
  }
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-dbapp-map]'); if (b) go('app', b.dataset.dbappMap, 'map'); });
  window.dbAt = (t) => { want = Number(t) || 0; P = null; }; // 다음에 여는 세션 화면을 이 시각으로
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-dbgo][data-dbt]'); if (!b) return; want = Number(b.dataset.dbt); P = null; goAt('db', b.dataset.dbgo, 'sessions', want); });
  async function enterPast() {
    const name = cur.name, to = FIXED ? FIXED.to : Date.now(), from = FIXED ? FIXED.from : to - (RANGE || 3600000);
    const at = want >= from && want <= to ? want : 0;
    want = 0;
    P = { name, from, to, rows: [], s: null, busy: true };
    renderSessions();
    const r = await fetch(`/api/db/${encodeURIComponent(name)}?from=${from}&to=${to}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (!P || P.name !== name || P.from !== from) return;
    P.rows = r ? r.rows : [];
    await jump(at ? { at } : { from, to }); // 처음에는 이 기간에서 가장 심했던 때를 보여 준다
  }
  let asked = 0;
  async function jump(q) {
    const p = P, no = ++asked;
    const s = await fetch(`/api/db/${encodeURIComponent(p.name)}/snap?${new URLSearchParams(q)}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (P !== p || no !== asked) return;
    p.busy = false;
    p.s = s && 't' in s ? s : { old: true };
    renderPast();
  }
  // 락 대기가 이어진 구간들
  function lockSpans() {
    const step = P.rows.length > 1 ? Math.min(...P.rows.slice(1).map((r, i) => r.t - P.rows[i].t)) : 5000, out = [];
    for (const r of P.rows) {
      if (!r.waiting) continue;
      const l = out.at(-1);
      if (l && r.t - l.to <= step * 1.5) { l.to = r.t + step; l.max = Math.max(l.max, r.waiting); } else out.push({ from: r.t, to: r.t + step, max: r.waiting });
    }
    return { step, out };
  }
  const clock = (t) => (P.to - P.from > 86400000 ? day(t).split(' ')[0] + ' ' : '') + fmtTime(t);
  function renderPast() { // 시간 막대는 그대로 두고 아래만 바꾼다 (끌던 손잡이가 끊기지 않게)
    const el = box('sessions');
    if (!el || !P) return;
    const s = P.s;
    if (!el.querySelector('.dbTime')) {
      const { step, out } = lockSpans(), top = Math.max(1, ...P.rows.map((r) => r.active || 0)), span = P.to - P.from;
      const bars = P.rows.map((r) => `<i style="left:${((r.t - P.from) / span) * 100}%;width:max(2px, ${(step / span) * 100}%)"><b style="height:${((r.waiting || 0) / top) * 100}%;background:var(--crit)"></b><b style="height:${(Math.max(0, (r.active || 0) - (r.waiting || 0)) / top) * 100}%;background:var(--blue)"></b></i>`).join('');
      el.innerHTML = modeBar() + (s && s.old ? '<div class="empty">수집 서버를 새 버전으로 다시 켜면 그때부터의 세션이 남습니다.</div>' : P.busy ? '<div class="empty">불러오는 중…</div>' : !P.rows.length ? '<div class="empty">이 기간에는 DB 에이전트의 기록이 없습니다. 위쪽에서 다른 기간을 골라 보세요.</div>' :
        `<div class="panel dbTime"><h2>언제를 볼까요 <span class="note">막대가 높을수록 일하는 세션이 많았던 때 · 가장 높은 막대 ${top}개</span></h2>
          <div class="dbBars" aria-hidden="true">${bars}<u class="dbAt"></u></div><input type="range" class="dbSlide" min="${P.from}" max="${P.to}" step="1000" aria-label="볼 시각">
          <div class="note" style="display:flex;justify-content:space-between"><span>${clock(P.from)}</span><span>${clock(P.to)}</span></div>
          <div class="legend"><span><i class="sw" style="background:var(--blue)"></i>실행 중</span><span><i class="sw" style="background:var(--crit)"></i>락 대기</span></div>
          <div class="stbar" style="margin-top:10px"><button class="chip" type="button" data-dbstep="prev">◀ 5초 전</button><b class="dbWhen mono"></b><button class="chip" type="button" data-dbstep="next">5초 뒤 ▶</button>${out.length ? '' : `<span class="note">${P.rows.some((r) => r.waiting != null) ? '이 기간에는 락 대기가 없었습니다.' : P.rows.every((r) => r.down) ? '이 기간 내내 DB 에 접속하지 못해 락 대기를 알 수 없습니다.' : '락 대기는 볼 권한이 없어 알 수 없습니다.'}</span>`}</div>
          ${out.length ? `<div class="stbar" style="margin-top:8px"><span class="note">락 대기가 있던 때</span>${out.slice(-8).map((o) => `<button class="chip" type="button" data-dbspan="${o.from}-${o.to}">${clock(o.from)} · 최대 ${o.max}개</button>`).join('')}${out.length > 8 ? `<span class="note">이 밖에 ${out.length - 8}번 더</span>` : ''}</div>` : ''}</div><div class="dbThen" style="margin-top:10px"></div>`);
      if (!el.querySelector('.dbTime')) return;
    }
    if (!s || !s.t) return;
    el.querySelector('.dbWhen').textContent = clock(s.t);
    el.querySelector('.dbAt').style.left = `${Math.min(100, Math.max(0, ((s.t - P.from) / (P.to - P.from)) * 100))}%`;
    const sl = el.querySelector('.dbSlide');
    if (document.activeElement !== sl || !P.drag) sl.value = s.t;
    sl.setAttribute('aria-valuetext', clock(s.t));
    el.querySelector('[data-dbstep=prev]').disabled = !s.prev; el.querySelector('[data-dbstep=next]').disabled = !s.next;
    el.querySelector('.dbThen').innerHTML = s.down ? '<div class="verdict">이때는 DB 에 접속하지 못했습니다.</div>'
      : s.lost ? `<div class="verdict">이때 실행 중 ${s.active}개(${s.waiting == null ? '락 대기는 권한이 없어 모름' : `그중 락 대기 ${s.waiting}개`})였습니다. 누가 무엇을 하고 있었는지는 남아 있지 않습니다. 세션의 내용은 이 기능이 들어간 버전으로 수집 서버를 켠 뒤부터, 최근 3일치만 남깁니다.</div>`
      : !s.sessions.length ? '<div class="verdict"><span class="st ok">✓ 한가했습니다</span> 이때는 일하던 세션이 없었습니다.</div>'
      : sessionsHtml({ ...((R && R.last) || {}), sessions: s.sessions, idle: s.idle, more: s.more }, s.t);
  }
  let sliding;
  document.addEventListener('input', (e) => { if (!P || !e.target.matches('.dbSlide')) return; P.drag = true; clearTimeout(sliding); const at = e.target.value; sliding = setTimeout(() => { if (P) jump({ at }); }, 60); });
  document.addEventListener('change', (e) => { if (P && e.target.matches('.dbSlide')) P.drag = false; });
  document.addEventListener('click', (e) => {
    const w = e.target.closest('[data-dbwhen]'), st = e.target.closest('[data-dbstep]'), sp = e.target.closest('[data-dbspan]');
    if (w) { if (w.dataset.dbwhen === 'past') enterPast(); else { P = null; renderSessions(); load(); } }
    else if (st && P && P.s) jump({ at: P.s[st.dataset.dbstep] });
    else if (sp && P) { const [from, to] = sp.dataset.dbspan.split('-'); jump({ from, to }); }
  });

  function renderSessions() {
    const el = box('sessions');
    if (!el) return;
    if (P && (P.name !== cur.name || (!FIXED && RANGE && P.to - P.from !== RANGE) || (FIXED && P.from !== FIXED.from))) { if (P.name !== cur.name) P = null; else return void enterPast(); }
    if (P) { if (P.busy) { el.innerHTML = ''; renderPast(); } return; }
    if (want) return void enterPast();
    const s = R.last;
    if (!s || s.down) { el.innerHTML = modeBar() + `<div class="verdict">${s ? 'DB 에 접속하지 못해 지금 세션을 볼 수 없습니다.' : ((t) => t && t.first && Date.now() - t.first > 120000)(D.targets.get('db:' + cur.name)) ? 'DB 에이전트가 지금 데이터를 보내지 않습니다. 위의 "지난 시점"에서 남아 있는 기록을 볼 수 있습니다.' : 'DB 에이전트의 첫 데이터를 기다리는 중입니다.'}</div>`; return; }
    el.innerHTML = modeBar() + sessionsHtml(s, 0) + waitsHtml();
  }
  // 세션과 락 한 벌. then: 지난 시점이면 그 시각 (끊기 단추를 빼고, 말을 지난 일로 바꾼다)
  function sessionsHtml(s, then) {
    const ss = s.sessions || [];
    const byId = new Map(ss.map((x) => [x.id, x]));
    const waiting = ss.filter((x) => x.blockedBy.length);
    // 락 나무: 아무도 기다리지 않으면서 남을 막고 있는 세션이 뿌리
    const blockers = [...new Set(waiting.flatMap((x) => x.blockedBy))];
    const roots = blockers.filter((id) => !(byId.get(id) || { blockedBy: [] }).blockedBy.length);
    // 여러 세션을 한꺼번에 기다리면(줄 서서 기다리는 락) 가장 안쪽 것 아래에 한 번만 그린다
    const depthOf = (id, path = []) => { const x = byId.get(id); return !x || path.includes(id) || !x.blockedBy.length ? 0 : 1 + Math.max(...x.blockedBy.map((b) => depthOf(b, [...path, id]))); };
    const parent = new Map(waiting.map((x) => [x.id, x.blockedBy.length === 1 ? x.blockedBy[0] : [...x.blockedBy].map((b) => [b, depthOf(b)]).sort((a, b) => b[1] - a[1])[0][0]]));
    const canKill = admin() && s.control && !then, sq = sesQ.toLowerCase();
    const kill = (x) => (canKill ? `${E().cancel ? ` <button class="chip" data-kill="cancel" data-pid="${x.id}" data-since="${x.since || 0}" title="지금 도는 쿼리만 멈춥니다. 접속은 유지됩니다.">쿼리 취소</button>` : ''} <button class="chip" data-kill="terminate" data-pid="${x.id}" data-since="${x.since || 0}" title="접속 자체를 끊습니다. 열려 있던 트랜잭션은 되돌려집니다.">세션 끊기</button>` : '');
    const line = (x, depth, seen) => {
      if (!x) return '';
      const st = STATE[x.state] || STATE.idle;
      const kids = seen.has(x.id) ? [] : waiting.filter((w) => parent.get(w.id) === x.id && !seen.has(w.id));
      seen.add(x.id);
      return `<div style="margin-left:${depth * 26}px;padding:7px 10px;border:1px solid var(--border);border-left:3px solid ${depth ? C.warn : C.crit};border-radius:6px;margin-top:6px">` +
        `<div>${depth ? '<span class="note">↳ 기다리는 중</span> ' : '<b>막고 있는 세션</b> '}<span class="st ${st[0]}">${st[1]}</span> <b class="mono">#${x.id}</b> <span class="note">${esc(x.user)}@${esc(x.client)}${x.app ? ' · ' + esc(x.app) : ''} · ${x.state === 'idle-tx' ? `트랜잭션을 연 지 ${fmtMs(x.xactMs)}` : `${fmtMs(x.runMs)} 째`}</span>${kill(x)}</div>` +
        dbMore.lockLine(x.lock) + `<div class="mono" style="margin-top:4px;white-space:pre-wrap;word-break:break-all">${esc(x.sql || '(쿼리 없음)')}</div></div>` + kids.map((k) => line(k, depth + 1, seen)).join('');
    };
    const perms =
      (limited('locks') ? `<div class="verdict" style="margin-top:8px"><span class="st warning">! 락 관계를 볼 수 없음</span> DB 에이전트의 계정에 권한이 없어, 누가 누구를 막고 있는지 알 수 없습니다. ${grant('locks')} 을 주면 보입니다.</div>` : '') +
      (limited('process') ? `<div class="verdict" style="margin-top:8px"><span class="st warning">! 일부만 보임</span> DB 에이전트의 계정으로는 ${E().partial}. ${grant('process')} 을 주면 모두 보입니다.</div>` : '');
    const blind = limited('locks') || (limited('process') && !ss.length);
    const tree = roots.length
      ? `<div class="verdict"><span class="st critical">✕ 락 대기</span> <b>${waiting.length}개</b> 세션이 <b>${roots.length}개</b> 세션 때문에 멈춰 ${then ? '있었습니다. 맨 위가 막고 있던 세션입니다.' : '있습니다. 맨 위의 "막고 있는 세션"이 끝나거나 취소되면 아래가 풀립니다.'}</div>` + roots.map((id) => line(byId.get(id) || { id, user: '?', client: '?', app: '', state: 'idle', runMs: 0, xactMs: 0, sql: '(다른 데이터베이스의 세션)', blockedBy: [] }, 0, new Set())).join('')
      : blind ? '' : `<div class="verdict"><span class="st ok">✓ 락 대기 없음</span> 서로 막고 ${then ? '있던' : '있는'} 세션이 ${then ? '없었습니다' : '없습니다'}.</div>`;
    const order = { lock: 0, active: 1, 'idle-tx': 2, idle: 3 };
    const list = ss.filter((x) => (!sesState || x.state === sesState || (sesState === 'active' && x.state === 'lock')) && (!sq || `${x.id} ${x.user} ${x.app} ${x.client} ${x.db || ''} ${x.sql} ${x.lock ? x.lock.obj : ''}`.toLowerCase().includes(sq))).sort((a, b) => order[a.state] - order[b.state] || b.runMs - a.runMs || b.xactMs - a.xactMs);
    const count = (k) => ss.filter((x) => x.state === k).length;
    return tree + (then ? '' : perms) +
      `<div class="panel" style="margin-top:12px"><h2>${then ? `${fmtTime(then)} 에 일하던 세션` : '지금 붙어 있는 세션'} <span class="note">${ss.length}개 — 실행 중 ${count('active') + count('lock')}(그중 락 대기 ${count('lock') || !(limited('locks') || limited('process')) ? count('lock') : '? — 볼 권한 없음'}) · 트랜잭션 열어 둠 ${count('idle-tx') || !limited('process') ? count('idle-tx') : '?'} · 쉬는 중 ${then ? s.idle : count('idle')}${then ? (s.more ? ` · 이 밖에 ${s.more}개 더` : '') : ' · 5초마다 갱신'}</span></h2>` +
      `<div class="stbar" style="margin-bottom:8px"><span class="seg" role="group" aria-label="상태로 거르기">${[['', '전체'], ['active', '실행 중'], ['lock', '락 대기'], ['idle-tx', '트랜잭션 열어 둠'], ['idle', '쉬는 중']].filter(([k]) => !k || !then || k !== 'idle').map(([k, n]) => `<button type="button" data-sesst="${k}" aria-pressed="${sesState === k}">${n}</button>`).join('')}</span><input class="inp" type="search" id="dbSesQ" placeholder="계정 · 주소 · DB · SQL 로 찾기" aria-label="세션 찾기" value="${esc(sesQ)}" style="width:min(260px,100%)"></div>` +
      (list.length
        ? '<div class="mstack"><table class="rules"><thead><tr><th>상태</th><th>번호</th><th>누가 · 어디서</th><th>데이터베이스</th><th>걸린 시간</th><th>쿼리</th><th></th></tr></thead><tbody>' +
          list.map((x) => {
            const st = STATE[x.state] || STATE.idle;
            return `<tr><td><span class="st ${st[0]}">${st[1]}</span></td><td class="mono"><button class="linky" type="button" data-ses="${x.id}" aria-expanded="${sesOpen === x.id}" title="자세히 보기">#${x.id}</button></td><td>${esc(x.user)}${x.own ? ' <span class="tag" title="통계 모으기처럼 DB 가 스스로 돌리는 작업입니다. 오래 걸려도 느린 쿼리로 치지 않습니다">DB 자체 작업</span>' : ''}<div class="note">${esc(x.client)}${x.app ? ' · ' + esc(x.app) : ''}</div></td><td>${esc(x.db || '–')}</td>` +
              `<td class="end">${x.state === 'idle' ? (x.idleMs ? `<span class="note">쉰 지 ${fmtMs(x.idleMs)}</span>` : '–') : x.state === 'idle-tx' ? fmtMs(x.xactMs) : fmtMs(x.runMs)}${x.wait && x.state !== 'idle' ? `<div class="note">${esc(x.wait)}</div>` : ''}</td>` +
              `<td class="mono full dbSql" data-sid="${esc(x.id)}" title="누르면 전체를 펼칩니다"><div class="${sqlOpen.has(String(x.id)) ? 'on' : ''}">${esc(x.sql || '')}</div></td><td style="white-space:nowrap">${x.state === 'idle' ? '' : kill(x)}</td></tr>` + (sesOpen === x.id ? `<tr class="dbDet"><td colspan="7">${dbMore.session(x, then, planHtml(plans.get(x.sql)))}</td></tr>` : '');
          }).join('') + '</tbody></table></div>'
        : `<div class="empty">${ss.length ? '조건에 맞는 세션이 없습니다.' : '다른 세션이 없습니다.'}</div>`) +
      (then ? '</div>' : (admin() ? (s.control ? '' : '<div class="note" style="margin-top:8px">쿼리 취소 · 세션 끊기는 DB 에이전트 설정(WATCHING_DB_CONTROL=0)으로 막혀 있습니다.</div>') : '<div class="note" style="margin-top:8px">보기 전용 계정은 쿼리를 취소하거나 세션을 끊을 수 없습니다.</div>') +
      `<div class="dbMsg note" style="margin-top:8px">${killMsg && Date.now() - killMsg.t < 30000 ? killMsg.html : ''}</div></div>`);
  }

  // ---------- 느린 쿼리 ----------
  function planHtml(p) {
    if (!p) return '';
    if (p.status === 'wait') return '<div class="note" style="margin-top:8px">실행 계획을 가져오는 중…</div>';
    if (p.status === 'fail') return `<div class="errbox"><span class="st critical">✕ 계획을 볼 수 없음</span> ${esc((p.result && p.result.error) || '')}</div>`;
    const r = p.result || {};
    const text = r.text || '';
    // 처음 보는 사람이 읽을 수 있게, 계획에서 눈여겨볼 점을 먼저 말로 풀어 준다
    const hints = [];
    if (/Seq Scan|Table Scan|TABLE ACCESS\b.*\bFULL|Clustered Index Scan|type.{0,3}ALL\b/i.test(text) || (r.rows || []).some((x) => x.type === 'ALL')) hints.push('<b>테이블 전체를 훑습니다</b>. 조건에 맞는 인덱스가 없거나 쓰지 못하는 상태입니다. 행이 많으면 여기가 느린 원인입니다.');
    if (/(?<!Clustered )Index (Only )?Scan|Index lookup|INDEX (RANGE|UNIQUE|SKIP|FAST FULL) SCAN|INDEX FULL SCAN|Index Seek/i.test(text) || (r.rows || []).some((x) => x.key)) hints.push('인덱스를 사용합니다.');
    if (/\bSort\b(?! AGGREGATE)|filesort/i.test(text) || (r.rows || []).some((x) => /filesort/i.test(x.Extra || ''))) hints.push('정렬을 따로 합니다. 정렬할 행이 많으면 느려집니다.');
    if (/Nested Loop/i.test(text)) hints.push('조인을 한 행씩 반복(Nested Loop)합니다. 안쪽이 전체 훑기라면 매우 느려집니다.');
    if (/temporary/i.test(text) || (r.rows || []).some((x) => /temporary/i.test(x.Extra || ''))) hints.push('임시 테이블을 만듭니다.');
    if (/^Missing Index/m.test(text)) hints.push('<b>SQL Server 가 새 인덱스를 제안했습니다</b> (계획 맨 아래). 그대로 만들기 전에 비슷한 인덱스가 이미 있는지 확인하세요.');
    const table = r.rows && r.rows.length
      ? '<table class="rules" style="margin-top:8px"><thead><tr><th>테이블</th><th>읽는 방식</th><th>쓰는 인덱스</th><th>예상 행 수</th><th>비고</th></tr></thead><tbody>' + r.rows.map((x) => `<tr><td class="mono">${esc(x.table || '')}</td><td>${x.type === 'ALL' ? '<span class="st warning">전체 훑기 (ALL)</span>' : esc(x.type || '')}</td><td class="mono">${esc(x.key || '–')}</td><td>${Number(x.rows || 0).toLocaleString()}</td><td class="note">${esc(x.Extra || '')}</td></tr>`).join('') + '</tbody></table>'
      : '';
    return `<div class="verdict" style="margin-top:8px">${hints.length ? hints.join('<br>') : '눈에 띄는 문제는 보이지 않습니다. 아래 계획을 확인하세요.'}</div>${table}${text ? `<pre class="sqlfull">${esc(text)}</pre>` : ''}<div class="note">${r.actual ? 'DB 가 이 문장을 돌릴 때 쓴 계획을 보관함에서 꺼낸 것입니다. 행 수와 비용은 예상치입니다.' : '쿼리를 실제로 실행하지 않고 DB 가 세운 계획만 가져온 것입니다 (예상치).'}</div>`;
  }
  function renderSlow() {
    const el = box('slow');
    if (!el) return;
    const total = R.slow.reduce((a, q) => a + q.total, 0) || 1;
    const lim = R.info ? R.info.slowMs : 1000;
    const head = R.slow.length
      ? `<div class="verdict"><span class="st warning">! 느린 쿼리 ${R.slow.length}종류</span> ${R.past ? '선택한 기간' : '최근 5분'} 동안 ${fmtMs(lim)} 넘게 걸린 실행이 <b>${R.slow.reduce((a, q) => a + q.n, 0)}번</b> 있었습니다. 시간을 가장 많이 쓴 것은 맨 위 문장입니다.</div>`
      : limited('process') && !(R.last.sessions || []).length ? `<div class="verdict"><span class="st warning">! 느린 쿼리를 볼 수 없음</span> DB 에이전트의 계정으로는 ${E().partial}. ${grant('process')} 을 주면 보입니다.</div>`
      : `<div class="verdict"><span class="st ok">✓ 느린 쿼리 없음</span> ${R.past ? '선택한 기간' : '최근 5분'} 동안 ${fmtMs(lim)} 넘게 걸린 쿼리가 없습니다. <span class="note">오른쪽 위 "기간"을 넓히면 지난 기록을 볼 수 있습니다.</span></div>`;
    el.innerHTML = head + dbMore.scatter(R, dot) +
      (R.slow.length
        ? '<div class="panel" style="margin-top:10px"><h2>시간을 많이 쓴 문장 <span class="note">값만 다른 같은 문장은 하나로 묶었습니다 · 누르면 실행 계획을 볼 수 있습니다</span></h2>' +
          R.slow.map((q, i) => {
            const open = openSql === q.shape;
            const p = plans.get(q.sample);
            return `<div class="dbSlow" data-i="${i}" style="padding:8px 0;border-top:1px solid var(--border);cursor:pointer">` +
              `<div style="display:grid;grid-template-columns:28px minmax(0,1fr) minmax(48px,22%);gap:10px;align-items:center"><b>${i + 1}</b><span class="mono" style="${open ? 'white-space:pre-wrap;word-break:break-all' : 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap'}">${esc(open ? q.sample : q.shape)}</span>` +
              `<span><div class="stack"><i style="flex:${Math.max(1, (q.total / total) * 100)};background:var(--blue)"></i><i style="flex:${Math.max(0, 100 - (q.total / total) * 100)};background:var(--surface-2)"></i></div></span></div>` +
              `<div class="note" style="margin-left:38px">${q.n}번 · 평균 <b>${fmtMs(q.avg)}</b> · 가장 길게 ${fmtMs(q.max)} · 모두 합쳐 ${fmtMs(q.total)} (${((q.total / total) * 100).toFixed(0)}%)${q.locked ? ` · <span class="st warning">락 대기 포함 ${q.locked}번</span>` : ''} · 마지막 ${fmtStamp(q.last)}</div>` +
              (open ? `<div style="margin-left:38px;margin-top:8px"><button class="chip" data-explain="${i}" ${p && p.status === 'wait' ? 'disabled' : ''}>실행 계획 보기</button> <span class="note">왜 느린지 — 인덱스를 타는지, 전체를 훑는지 확인합니다${admin() ? '' : ' (관리자만 실행할 수 있습니다)'}</span>${planHtml(p)}</div>` : '') + '</div>';
          }).join('') + '</div>' +
          '<div class="panel" style="margin-top:10px"><h2>최근 느린 실행 <span class="note">하나하나</span></h2><table class="rules"><thead><tr><th>언제</th><th>걸린 시간</th><th>누가 · 어디서</th><th>쿼리</th></tr></thead><tbody>' +
          R.recent.slice(0, 40).map((q) => `<tr><td>${fmtStamp(q.t)}</td><td><b>${fmtMs(q.ms)}</b>${q.lock ? ' <span class="st warning">락</span>' : ''}</td><td>${esc(q.user)}<div class="note">${esc(q.client)}${q.app ? ' · ' + esc(q.app) : ''}</div></td><td class="mono" style="max-width:640px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(q.sql)}">${esc(q.sql)}</td></tr>`).join('') + '</tbody></table></div>'
        : '') + stmtsHtml();
  }

  async function runCmd(body) {
    const res = await postJson('/api/db-cmd', { name: cur.name, ...body });
    if (!res || !res.ok || !res.id) return { status: 'fail', result: { error: (res && res.error) || '요청을 보내지 못했습니다 (관리자만 실행할 수 있습니다).' } };
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const c = await fetch('/api/db-cmd/' + res.id).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (c && c.status !== 'wait') return c;
    }
    return { status: 'fail', result: { error: 'DB 에이전트가 답하지 않았습니다.' } };
  }

  document.addEventListener('click', async (e) => {
    if (cur.kind !== 'db' || !e.target.closest('.dbBox')) return;
    const se = e.target.closest('[data-ses]'), sf = e.target.closest('[data-sesst]'), dt = e.target.closest('[data-dot]'), sp = e.target.closest('[data-sesplan]'), qp = e.target.closest('[data-stplan]'), rq = e.target.closest('[data-dbreq]');
    const again = () => (P ? renderPast() : renderSessions());
    if (se) { sesOpen = sesOpen === Number(se.dataset.ses) ? null : Number(se.dataset.ses); return again(); }
    if (sf) { sesState = sf.dataset.sesst; return again(); }
    if (dt) { dot = dot === Number(dt.dataset.dot) ? null : Number(dt.dataset.dot); return renderSlow(); }
    if (rq) { const { dbapp, dbreq } = rq.dataset; go('app', dbapp, 'dash'); if (window.activeView) setTimeout(() => activeView.open(dbreq), 400); return; }
    if (sp || qp) {
      const x = sp ? (R.last.sessions || []).find((y) => y.id === Number(sp.dataset.sesplan)) : ((R.stats && R.stats.stmts) || []).find((y) => y.k === qp.dataset.stplan), draw = sp ? again : renderSlow;
      if (!x) return;
      plans.set(x.sql, { status: 'wait' }); draw();
      plans.set(x.sql, await runCmd({ kind: 'explain', sql: x.sql }));
      if (here(sp ? 'sessions' : 'slow')) draw();
      return;
    }
    const goBtn = e.target.closest('button[data-dbgo]:not([data-dbt])');
    if (goBtn) return go('db', cur.name, goBtn.dataset.dbgo);
    const k = e.target.closest('button[data-kill]');
    if (k) {
      const term = k.dataset.kill === 'terminate';
      if (!(await askConfirm(term ? `세션 #${k.dataset.pid} 의 접속을 끊습니다.\n열려 있던 트랜잭션은 되돌려지고, 그 애플리케이션은 에러를 받습니다. 계속할까요?` : `세션 #${k.dataset.pid} 가 지금 돌리는 쿼리를 취소합니다.\n접속은 유지되고, 그 쿼리를 보낸 애플리케이션은 에러를 받습니다. 계속할까요?`, { title: term ? '접속 끊기' : '쿼리 취소', ok: term ? '접속 끊기' : '쿼리 취소', cancel: '그만두기', danger: true }))) return;
      k.disabled = true;
      const c = await runCmd({ kind: k.dataset.kill, pid: Number(k.dataset.pid), since: Number(k.dataset.since) });
      await load();
      const msg = box('sessions') && box('sessions').querySelector('.dbMsg');
      killMsg = { t: Date.now(), html: '' }; // 5초마다 다시 그려도 결과 문구가 30초는 남게 한다
      if (msg) msg.innerHTML = killMsg.html = c.status === 'done' ? `<span class="st ok">✓</span> 세션 #${k.dataset.pid} — ${term ? '접속을 끊었습니다' : '쿼리를 취소했습니다'}. 알림 기록에 남겼습니다.` : `<span class="st critical">✕</span> 실패: ${esc((c.result && c.result.error) || '')}`;
      return;
    }
    const ex = e.target.closest('button[data-explain]');
    if (ex) {
      const q = R.slow[Number(ex.dataset.explain)];
      plans.set(q.sample, { status: 'wait' });
      renderSlow();
      plans.set(q.sample, await runCmd({ kind: 'explain', sql: q.sample }));
      if (here('slow')) renderSlow();
      return;
    }
    const cell = e.target.closest('.dbSql');
    if (cell && !String(getSelection())) { const id = cell.dataset.sid, on = !sqlOpen.has(id); if (on) sqlOpen.add(id); else sqlOpen.delete(id); cell.firstElementChild.classList.toggle('on', on); return; }
    const srow = e.target.closest('.dbStmt');
    if (srow && !window.getSelection().toString()) {
      openStmt = openStmt === srow.dataset.k ? null : srow.dataset.k; loadTrend(); // 순서가 바뀌어도 누른 문장이 펼쳐져 있게 문장으로 기억한다
      return renderSlow();
    }
    const row = e.target.closest('.dbSlow');
    if (row && !e.target.closest('pre, table, button') && !window.getSelection().toString()) {
      const q = R.slow[Number(row.dataset.i)];
      openSql = openSql === q.shape ? null : q.shape;
      renderSlow();
    }
  });

  async function loadTrend() {
    const q = openStmt && R && ((R.stats && R.stats.stmts) || []).find((x, i) => String(x.id || x.sql || x.shape || i) === openStmt);
    if (!q || !q.k) return;
    const name = cur.name, rows = await fetch(`/api/db/${encodeURIComponent(name)}/stmt?k=${q.k}&from=${R.from}&to=${R.to}`).then((r) => (r.ok ? r.json() : [])).catch(() => []);
    if (cur.name !== name || !here('slow')) return;
    trend = { k: q.k, rows };
    renderSlow();
  }
  const typed = (id, set) => {
    const run = (e) => { if (e.target.id !== id || (e.type === 'input' && e.isComposing)) return; set(e.target.value.trim()); const at = e.target.selectionStart; draw(); const n = $(id); if (n) { n.focus(); try { n.setSelectionRange(at, at); } catch { /* 자리를 옮기지 못해도 된다 */ } } };
    document.addEventListener('input', run); document.addEventListener('compositionend', run);
  };
  typed('dbSesQ', (x) => { sesQ = x; });
  typed('dbConfQ', (x) => { confQ = x; });
  document.addEventListener('change', (e) => { if (e.target.matches('[data-dbtsort]')) { tsort = e.target.value; draw(); } });
  function draw() {
    if (here('dash')) { renderDash(); redraw(); }
    else if (here('sessions')) { if (P) renderPast(); else renderSessions(); }
    else if (here('slow')) renderSlow();
    else if (here('tables')) box('tables').innerHTML = tablesHtml();
    else if (here('conf')) box('conf').innerHTML = dbMore.conf(R, confQ, link && link.name === cur.name ? link : null);
  }
  // "설정" 탭 위쪽: 저장된 값과 알림 기준 (10초에 한 번 묻는다)
  let link = null;
  async function loadLink() {
    const name = cur.name;
    if (link && link.name === name && Date.now() - link.t < 9000) return;
    link = { ...(link && link.name === name ? link : {}), name, t: Date.now() };
    const d = await fetch(`/api/db/${encodeURIComponent(name)}/conf`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!d || cur.name !== name) return;
    link = { ...d, name, t: Date.now() };
    if (here('conf') && R && !busyTyping()) draw();
  }
  const busyTyping = () => { const a = document.activeElement; return !!(a && a.closest('.dbBox') && a.matches('input[type=search], select')) || [...plans.values()].some((p) => p.status === 'wait'); };
  async function load() {
    if (cur.kind !== 'db') return;
    const name = cur.name, same = still();
    const to = FIXED ? FIXED.to : Date.now();
    const from = FIXED ? FIXED.from : to - (RANGE || LIVE_SPAN);
    const res = await fetch(`/api/db/${encodeURIComponent(name)}?from=${from}&to=${to}`).catch(() => null);
    const d = res && res.ok ? await res.json() : null;
    if (!d || !same()) return;
    R = { name, from, to, past: !!(RANGE || FIXED), ...d };
    if (here('conf')) loadLink();
    if (here('dash')) draw();
    else if (busyTyping()) return; // 찾는 글을 치거나 고르는 중이면 다시 그리지 않는다
    else if (here('sessions')) renderSessions(); // 지난 시점을 보는 중이면 그대로 둔다
    else draw();
    if (here('slow') && openStmt && (!trend || trend.at !== R.stats.t)) { loadTrend(); if (trend) trend.at = R.stats && R.stats.t; }
  }
  setInterval(() => {
    if (cur.kind !== 'db') { key = ''; return; }
    const k = `${cur.name}|${cur.page}|${RANGE}|${FIXED ? FIXED.from : ''}`;
    if (k !== key) { key = k; if (!R || R.name !== cur.name) {
      const a = document.activeElement; // 다른 DB 로 옮겼다: 찾는 칸에 글을 치던 중이었어도 앞 DB 의 값을 남겨 두지 않는다
      if (a && a.closest('.dbBox')) a.blur();
      box('conf').innerHTML = '<div class="empty">불러오는 중…</div>';
      R = null; openSql = null; openStmt = null; trend = null; dot = null; sesOpen = null; plans.clear(); } load(); }
  }, 300);
  // 위쪽 문장은 새 값이 오는 대로 바뀐다. 아래 숫자도 그때 함께 받아야 같은 때의 값이 된다
  let liveAt = 0;
  window.liveDb = () => { if (!FIXED && !RANGE) { liveAt = Date.now(); load(); } };
  setInterval(() => { if (cur.kind === 'db' && !FIXED && Date.now() - liveAt > 7000) load(); }, 5000);
})();
