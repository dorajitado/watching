// 데이터베이스 화면: 한눈에 보기(+ 복제 · 테이블과 인덱스) · 세션과 락(+ 무엇을 기다리나) · 느린 쿼리(+ DB 가 직접 센 문장 통계)
(() => {
  let R = null; // { name, from, to, past, info, last, rows, slow, recent, waits, stats }
  let openStmt = null; // 펼쳐 둔 문장 통계 줄
  let key = '';
  let killMsg = null; // 세션 끊기·쿼리 취소의 결과 문구
  let openSql = null; // 펼쳐 둔 느린 쿼리(문장 모양)
  const plans = new Map(); // 문장 → 실행 계획 결과
  const admin = () => typeof ME !== 'undefined' && ME && ME.role === 'admin';
  const here = (p) => cur.kind === 'db' && showing(`db-${p || cur.page}`);
  const box = (p) => document.querySelector(`section[data-page="db-${p}"] .dbBox`);
  const own = () => (R ? { from: R.from, to: R.to, past: R.past } : { from: Date.now() - 600000, to: Date.now(), past: false });
  const series = (f) => () => (R && R.name === cur.name ? R.rows.filter((r) => f(r) != null).map((r) => ({ t: r.t, v: f(r) })) : []);
  const n1 = (v) => String(Math.round(v));
  const isMy = () => !!(R && R.info && R.info.engine === 'mysql');
  const STATE = { active: ['ok', '실행 중'], lock: ['critical', '락 대기'], 'idle-tx': ['warning', '트랜잭션 열어 둠'], idle: ['', '쉬는 중'] };
  const cnt = (v) => Math.round(Number(v) || 0).toLocaleString();
  const ms1 = (v) => (v < 10 ? `${(Number(v) || 0).toFixed(1)}ms` : fmtMs(v)); // 1ms 보다 짧은 쿼리도 0 으로 뭉개지 않게
  const dur = (v) => (v >= 3600000 ? `${(v / 3600000).toFixed(1)}시간` : v >= 60000 ? `${(v / 60000).toFixed(1)}분` : ms1(v));
  const day = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${fmtTime(t).slice(0, 5)}`; };
  const bar = (pct, color) => `<div class="stack"><i style="flex:${Math.max(1, pct)};background:${color || C.blue}"></i><i style="flex:${Math.max(0, 100 - pct)};background:var(--surface-2)"></i></div>`;
  const limited = (k) => !!(R && R.last && (R.last.limits || []).includes(k)); // 계정 권한이 모자라 못 보는 것
  const grant = (my, pg) => `<span class="mono">${esc(isMy() ? my : pg)}</span>`;
  // 행이 꽤 있는데(1,000행 이상) 인덱스보다 전체 훑기로 더 많이 읽은 테이블
  const fullScan = (t) => t.rows >= 1000 && t.seqRows != null && t.seqRows >= t.rows && t.seqRows > (t.idxRows || 0);

  // ---------- 복제 ----------
  function replHtml() {
    const s = R.last;
    const r = s && s.repl;
    if (!r) return '<div class="note">복제 상태를 아직 받지 못했습니다. (새 DB 에이전트가 5초마다 보냅니다)</div>';
    const lag = (v) => (v == null ? '–' : v < 1 ? '1초 미만' : v >= 120 ? `${(v / 60).toFixed(1)}분` : `${Math.round(v)}초`);
    if (r.role === 'none') return '<div><span class="st idle">–</span> <b>복제를 쓰지 않는 DB 입니다.</b></div><div class="note" style="margin-top:4px">이 DB 는 다른 DB 를 따라가지 않고, 이 DB 를 따라오는 복제본도 없습니다.</div>';
    if (r.role === 'unknown') {
      return r.denied
        ? `<div><span class="st warning">!</span> <b>복제 상태를 볼 권한이 없습니다.</b></div><div class="note" style="margin-top:4px">모니터링 계정에 ${grant('GRANT REPLICATION CLIENT ON *.* TO 계정;', 'GRANT pg_monitor TO 계정;')} 을 주면 보입니다.</div>`
        : `<div><span class="st warning">!</span> <b>복제 상태를 읽지 못했습니다.</b></div><div class="note mono" style="margin-top:4px">${esc(r.error)}</div>`;
    }
    const reps = r.replicas || [];
    const list = reps.length
      ? '<table class="rules" style="margin-top:8px"><thead><tr><th>복제본</th><th>상태</th><th>방식</th><th>늦는 시간</th><th>밀린 양</th></tr></thead><tbody>' +
        reps.map((x) => `<tr><td>${esc(x.name || '–')}<div class="note">${esc(x.client)}</div></td><td>${x.state === 'streaming' ? '<span class="st ok">✓ 받는 중</span>' : `<span class="st warning">! ${esc(x.state || '?')}</span>`}</td><td>${x.sync === 'sync' || x.sync === 'quorum' ? '동기 (받을 때까지 기다림)' : x.sync ? '비동기' : '–'}</td><td>${lag(x.lagSec)}</td><td>${x.lagBytes == null ? '–' : fmtBytes(x.lagBytes)}</td></tr>`).join('') + '</tbody></table>'
      : '';
    if (r.role === 'replica') {
      const stopped = isMy() ? r.io !== 'Yes' || r.sql !== 'Yes' : r.io === 'stopped';
      const late = r.lagSec != null && r.lagSec >= 60;
      const src = r.source ? `원본 <span class="mono">${esc(r.source)}</span>` : '원본';
      return (stopped
        ? `<div><span class="st critical">✕ 복제 멈춤</span> <b>이 DB 는 복제본인데, ${src} 에서 변경을 받아 오지 못하고 있습니다.</b></div>${r.error ? `<div class="note mono" style="margin-top:4px">${esc(r.error)}</div>` : ''}`
        : `<div><span class="st ${late ? 'warning' : 'ok'}">${late ? '! 뒤처짐' : '✓ 정상'}</span> <b>이 DB 는 복제본입니다.</b> ${src} 보다 <b>${lag(r.lagSec)}</b> 늦습니다.</div>`) +
        `<div class="note" style="margin-top:4px">복제본은 원본의 변경을 받아 그대로 따라 하는 DB 입니다. 늦는 시간이 길면 여기서 읽은 데이터가 그만큼 옛날 것입니다.${isMy() ? ` · 받기(IO) ${esc(r.io || '?')} · 적용(SQL) ${esc(r.sql || '?')}` : ''}</div>` + list;
    }
    const worst = Math.max(0, ...reps.map((x) => x.lagSec || 0));
    return `<div><span class="st ${worst >= 60 ? 'warning' : 'ok'}">${worst >= 60 ? '! 뒤처진 복제본 있음' : '✓ 정상'}</span> <b>이 DB 는 원본이고, 복제본 ${reps.length}대가 따라오고 있습니다.</b>${reps.some((x) => x.lagSec != null) ? ` 가장 늦는 복제본은 ${lag(worst)} 차이입니다.` : ''}</div>` + list;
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
    const total = tables.reduce((a, t) => a + t.size, 0) || 1;
    const lead = !big
      ? '<span class="st ok">✓</span> 아직 테이블이 없습니다.'
      : `<span class="st ${full.length || unused.length ? 'warning' : 'ok'}">${full.length || unused.length ? '! 살펴볼 곳 있음' : '✓ 정상'}</span> 가장 큰 테이블은 <b class="mono">${esc(big.name)}</b> (${fmtBytes(big.size)} · 약 ${cnt(big.rows)}행) 입니다. ` +
        (noUsage ? '읽는 방식과 인덱스 사용 여부는 권한이 없어 볼 수 없습니다.' : `인덱스 없이 전체를 훑는 테이블 <b>${full.length}개</b>, 한 번도 쓰이지 않은 인덱스 <b>${unused.length}개</b>.`);
    const since = st.since ? `${day(st.since)} 부터 쌓인 통계` : isMy() ? 'DB 가 켜진 뒤로 쌓인 통계' : '통계를 비운 적이 없어 처음부터 쌓인 통계';
    const how = (t) => {
      if (t.seqRows == null) return '<span class="note">–</span>';
      const all = t.seqRows + (t.idxRows || 0);
      if (!all) return '<span class="note">읽은 적 없음</span>';
      const pct = (t.seqRows / all) * 100;
      return `${bar(pct, fullScan(t) ? C.warn : C.blue)}<div class="note">${fullScan(t) ? '<span class="st warning">! 전체 훑기</span> ' : ''}읽은 행의 ${pct.toFixed(0)}% 를 인덱스 없이${t.seqScan != null ? ` · 전체 훑기 ${cnt(t.seqScan)}번` : ''}</div>`;
    };
    return `<div class="verdict">${lead}</div>` +
      (big
        ? `<div class="panel" style="margin-top:10px"><h2>큰 테이블 <span class="note">큰 순서로 ${Math.min(20, tables.length)}개${tables.length > 20 ? ` (모두 ${tables.length}개 이상)` : ''} · ${since} · 1분마다 갱신 (${fmtTime(st.t)} 기준)</span></h2>` +
          '<table class="rules"><thead><tr><th>테이블</th><th>행 수 (어림)</th><th style="width:22%">크기</th><th>그중 인덱스</th><th style="width:28%">어떻게 읽나 <span class="note">전체 훑기 비율</span></th></tr></thead><tbody>' +
          tables.slice(0, 20).map((t) => `<tr><td class="mono">${esc(t.name)}${t.dead != null && t.dead >= 1000 && t.dead > t.rows * 0.2 ? `<div class="note">지워졌지만 자리를 차지한 행 ${cnt(t.dead)}개 — 정리(VACUUM)가 밀려 있을 수 있습니다</div>` : ''}</td><td>${cnt(t.rows)}</td><td>${bar((t.size / total) * 100)}<div class="note">${fmtBytes(t.size)} · 전체의 ${((t.size / total) * 100).toFixed(0)}%</div></td><td>${fmtBytes(t.idxSize)}</td><td>${how(t)}</td></tr>`).join('') +
          '</tbody></table>' +
          (noUsage ? `<div class="note" style="margin-top:8px">"어떻게 읽나"와 안 쓰는 인덱스는 이 계정으로 볼 수 없습니다. ${grant('GRANT SELECT ON performance_schema.* TO 계정;', 'GRANT pg_monitor TO 계정;')} 을 주면 보입니다.</div>` : '<div class="note" style="margin-top:8px">전체 훑기 = 조건에 맞는 인덱스가 없어 테이블을 처음부터 끝까지 읽는 것. 행이 많은 테이블에서 자주 일어나면 느려집니다. "느린 쿼리"의 실행 계획에서 어떤 문장인지 확인하세요.</div>') +
          '</div>'
        : '') +
      (unused.length
        ? '<div class="panel" style="margin-top:10px"><h2>한 번도 쓰이지 않은 인덱스 <span class="note">읽을 때는 안 쓰이는데, 쓸 때마다 같이 고쳐야 해서 느려지고 자리도 차지합니다</span></h2>' +
          '<table class="rules"><thead><tr><th>테이블</th><th>인덱스</th><th>크기</th></tr></thead><tbody>' +
          unused.slice(0, 30).map((x) => `<tr><td class="mono">${esc(x.table)}</td><td class="mono">${esc(x.name)}</td><td>${x.size == null ? '–' : fmtBytes(x.size)}</td></tr>`).join('') + '</tbody></table>' +
          `<div class="note" style="margin-top:8px">${since} 기준입니다. 한 달에 한 번 도는 작업에서만 쓰는 인덱스일 수 있으니, 지우기 전에 통계가 충분히 쌓였는지 확인하세요. 기본 키 · 중복 방지(UNIQUE) 인덱스는 여기서 뺐습니다.</div></div>`
        : '') +
      (st.lastError ? `<div class="note" style="margin-top:6px">마지막 수집은 실패했습니다 (위는 ${fmtTime(st.t)} 값): <span class="mono">${esc(st.lastError)}</span></div>` : '');
  }

  // ---------- 무엇을 기다리나 (대기 이벤트) ----------
  function waitName(w) {
    if (w === 'CPU') return isMy() ? '실행 중 (상태 표시 없음)' : '일하는 중 — 기다리는 것 없이 CPU 를 쓰는 중';
    if (isMy()) {
      if (w === 'Lock: row') return '락 대기 — 다른 세션이 쥔 행 락을 기다림';
      if (/metadata lock/i.test(w)) return '락 대기 — 테이블 구조 변경(DDL) 때문에 기다림';
      if (/^(executing|Sending data)$/i.test(w)) return '실행 중 — 행을 읽고 쓰는 중';
      if (/^User sleep$/i.test(w)) return '일부러 쉬는 중 (SLEEP)';
      if (/^statistics$/i.test(w)) return '실행 계획을 세우는 중';
      if (/sort/i.test(w)) return '정렬하는 중';
      if (/tmp table|temporary/i.test(w)) return '임시 테이블을 만드는 중';
      if (/^updating/i.test(w)) return '행을 고치는 중';
      if (/commit/i.test(w)) return '저장 확정(커밋)을 기다리는 중';
      if (/lock/i.test(w)) return '락 대기';
      return '';
    }
    const type = w.split(':')[0];
    return { Lock: '락 대기 — 다른 세션이 쥔 락을 기다림', LWLock: 'DB 내부 잠금 대기 — 여러 세션이 한꺼번에 몰릴 때', IO: '디스크 읽기 · 쓰기를 기다림', IPC: 'DB 안의 다른 프로세스를 기다림 (병렬 쿼리 등)', Client: '애플리케이션이 결과를 받아 가기를 기다림', BufferPin: '다른 세션이 보고 있는 데이터 조각을 기다림', Timeout: '일부러 쉬는 중 (pg_sleep 등)', Activity: 'DB 배경 작업의 대기', Extension: '확장 모듈 안에서 기다림' }[type] || '';
  }
  function waitsHtml() {
    const w = R.waits;
    const head = '<h2>실행 중인 세션은 무엇을 기다렸나 <span class="note">최근 10분 · 1초마다 살펴본 결과 (대기 이벤트)</span></h2>';
    if (!w || !w.ticks) return `<div class="panel" style="margin-top:12px">${head}<div class="note">아직 모인 기록이 없습니다. (새 DB 에이전트가 5초마다 보냅니다)</div></div>`;
    const total = w.list.reduce((a, x) => a + x.n, 0);
    if (!total) return `<div class="panel" style="margin-top:12px">${head}<div><span class="st ok">✓</span> 최근 10분 동안 살펴볼 때마다 실행 중인 쿼리가 없었습니다. 기다린 것도 없습니다.</div></div>`;
    const isLock = (x) => /^Lock\b|metadata lock/i.test(x.wait);
    const lockPct = (w.list.filter(isLock).reduce((a, x) => a + x.n, 0) / total) * 100;
    const top = w.list[0];
    const name = (x) => waitName(x.wait) || x.wait;
    return `<div class="panel" style="margin-top:12px">${head}` +
      `<div style="margin-bottom:8px"><span class="st ${lockPct >= 30 ? 'warning' : 'ok'}">${lockPct >= 30 ? '!' : '✓'}</span> 실행 중인 세션은 평균 <b>${(total / w.ticks).toFixed(total / w.ticks < 10 ? 1 : 0)}개</b>였고, 그 시간의 <b>${((top.n / total) * 100).toFixed(0)}%</b> 는 "${esc(name(top).split(' — ')[0])}" 이었습니다.${lockPct >= 30 && !isLock(top) ? ` 락 대기도 ${lockPct.toFixed(0)}% 입니다.` : ''}</div>` +
      w.list.slice(0, 10).map((x) => `<div style="display:grid;grid-template-columns:minmax(0,1fr) 220px 56px;gap:10px;align-items:center;padding:5px 0;border-top:1px solid var(--border)"><span>${esc(name(x))}${waitName(x.wait) ? ` <span class="note mono">${esc(x.wait)}</span>` : ''}</span>${bar((x.n / total) * 100, isLock(x) ? C.crit : C.blue)}<span style="text-align:right">${((x.n / total) * 100).toFixed(0)}%</span></div>`).join('') +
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
    if (st.stmtState === 'denied') return wrap(`<div><span class="st warning">!</span> <b>문장 통계를 볼 권한이 없습니다.</b></div><div class="note" style="margin-top:4px">모니터링 계정에 ${grant('GRANT SELECT ON performance_schema.* TO 계정;', 'GRANT pg_monitor TO 계정;')} 을 주면 1초보다 짧은 쿼리까지 여기에 나옵니다.</div>`);
    if (st.stmtState !== 'ok') return wrap(`<div><span class="st warning">!</span> <b>문장 통계를 읽지 못했습니다.</b></div><div class="note mono" style="margin-top:4px">${esc(st.stmtError || st.error || '')}</div>`);
    const list = st.stmts || [];
    if (!list.length) return wrap('<div><span class="st ok">✓</span> 아직 기록된 문장이 없습니다.</div>');
    const total = list.reduce((a, q) => a + q.totalMs, 0) || 1;
    const top = list[0];
    const recent = st.stmtSec > 0;
    return wrap(
      `<div style="margin-bottom:8px">시간을 가장 많이 쓴 문장은 <b>${cnt(top.calls)}번</b> 실행돼 모두 <b>${dur(top.totalMs)}</b> (보이는 문장 전체의 ${((top.totalMs / total) * 100).toFixed(0)}%) 를 썼습니다. 한 번은 평균 ${ms1(top.avgMs)} 입니다. <span class="note">${st.since ? day(st.since) + ' 부터' : '처음부터'} 쌓인 값 · ${fmtTime(st.t)} 기준</span></div>` +
      '<table class="rules"><thead><tr><th></th><th>문장</th><th>실행 횟수</th><th>평균</th><th>가장 길게</th><th style="width:16%">모두 합쳐</th><th>' + (recent ? `최근 ${st.stmtSec}초` : '최근') + '</th></tr></thead><tbody>' +
      list.slice(0, 30).map((q, i) => {
        const open = openStmt === i;
        return `<tr class="dbStmt" data-i="${i}" style="cursor:pointer"><td><b>${i + 1}</b></td><td class="mono" style="max-width:520px;${open ? 'white-space:pre-wrap;word-break:break-all' : 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap'}" title="${open ? '' : esc(q.sql)}">${esc(q.sql)}` +
          `${q.noIndex ? `<div class="note" style="white-space:normal"><span class="st warning">! 인덱스 없이 ${cnt(q.noIndex)}번</span>${q.examined != null && q.calls ? ` · 한 번에 평균 ${cnt(q.examined / q.calls)}행을 살펴봄` : ''}</div>` : ''}</td>` +
          `<td>${cnt(q.calls)}</td><td><b>${ms1(q.avgMs)}</b></td><td>${ms1(q.maxMs)}</td><td>${bar((q.totalMs / total) * 100)}<div class="note">${dur(q.totalMs)} · ${((q.totalMs / total) * 100).toFixed(0)}%</div></td>` +
          `<td>${q.dCalls == null ? '<span class="note">–</span>' : q.dCalls ? `${cnt(q.dCalls)}번<div class="note">${dur(q.dMs || 0)}</div>` : '<span class="note">0번</span>'}</td></tr>`;
      }).join('') + '</tbody></table>' +
      '<div class="note" style="margin-top:8px">평균은 짧아도 실행 횟수가 아주 많으면 DB 시간을 가장 많이 씁니다. 그런 문장은 호출 횟수를 줄이는 것(묶어서 한 번에 · 캐시)이 효과적입니다. 줄을 누르면 문장 전체가 보입니다. 모니터링이 DB 상태를 보려고 던진 조회는 뺐습니다.</div>');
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
      '<div class="row c2" style="margin-top:10px"><div class="panel"><h2>먼저 볼 곳</h2><div class="dbTodo"></div></div><div class="panel"><h2>이 데이터베이스</h2><div class="dbInfo"></div></div></div>' +
      '<div class="panel" style="margin-top:10px"><h2>복제 <span class="note">다른 DB 로 데이터를 실시간으로 베껴 두는 것 · 얼마나 늦게 따라가는지</span></h2><div class="dbRepl"></div></div>' +
      '<h2 style="margin:18px 0 8px;font-size:14px">테이블 · 인덱스</h2><div class="dbTables"></div>';
    lineChart('cDbConn', series((r) => r.conn), { min: 10, fmt: n1, tip: (v) => `접속 ${v.toFixed(0)}개`, own });
    lineChart('cDbTps', series((r) => (isMy() ? r.qps : r.tps)), { min: 5, fmt: n1, tip: (v) => `1초에 ${v.toFixed(1)}건`, own });
    lineChart('cDbAct', series((r) => r.active), { min: 5, fmt: n1, tip: (v) => `실행 중 ${v.toFixed(0)}개`, own });
    lineChart('cDbHit', series((r) => r.hit), { min: 100, fmt: n1, tip: (v) => `${v.toFixed(1)}%`, own });
  }
  function renderDash() {
    const el = box('dash');
    if (!el) return;
    if (!el.firstChild) dashSkeleton(el);
    const s = R.last;
    const lead = el.querySelector('.dbLead');
    if (!s) { lead.innerHTML = 'DB 에이전트의 첫 데이터를 기다리는 중입니다.'; return; }
    el.querySelector('.dbRepl').innerHTML = replHtml();
    el.querySelector('.dbTables').innerHTML = tablesHtml();
    const blind = limited('locks'); // 권한이 없어 락 관계를 못 보는데 "락 대기 없음"이라고 하면 거짓말이 된다
    const stale = Date.now() - s.t > 20000;
    const ss = s.sessions || [];
    const waiting = ss.filter((x) => x.state === 'lock');
    const active = ss.filter((x) => x.state === 'active' || x.state === 'lock');
    const idleTx = ss.filter((x) => x.state === 'idle-tx');
    const m = s.m || {};
    const pct = m.maxConn ? (m.conn / m.maxConn) * 100 : 0;
    const longest = [...active].sort((a, b) => b.runMs - a.runMs)[0];
    const bad = [];
    if (pct >= 90) bad.push(`접속 수가 한도의 <b>${pct.toFixed(0)}%</b> 입니다 (${m.conn} / ${m.maxConn}). 더 늘면 새 접속이 거절됩니다.`);
    if (waiting.length) bad.push(`<b>${waiting.length}개</b> 세션이 다른 세션이 쥔 락을 기다리고 있습니다. "세션 · 락" 에서 누가 막고 있는지 확인하세요.`);
    if (longest && longest.runMs >= 30000) bad.push(`<b>${fmtMs(longest.runMs)}</b> 째 도는 쿼리가 있습니다.`);
    if (idleTx.some((x) => x.xactMs >= 60000)) bad.push('트랜잭션을 연 채 1분 넘게 쉬고 있는 세션이 있습니다. 락을 쥐고 있을 수 있습니다.');
    lead.innerHTML = stale
      ? `<span class="st critical">✕ 멈춤</span> DB 에이전트가 ${fmtTime(s.t)} 이후로 데이터를 보내지 않습니다. 아래는 그때 값입니다.`
      : s.down
        ? `<span class="st critical">✕ 접속 불가</span> DB 에이전트가 DB 에 접속하지 못하고 있습니다 — <span class="mono">${esc(s.down)}</span>`
        : bad.length ? `<span class="st warning">! 확인 필요</span> ${bad.join('<br>')}` : `<span class="st ok">✓ 정상</span> 접속 ${m.conn}개(한도 ${m.maxConn}), 실행 중인 쿼리 ${active.length}개, ${blind ? '락 대기는 권한이 없어 확인하지 못했습니다 ("세션 · 락" 참고)' : '락 대기 없음'}.`;
    const rate = isMy() ? m.qps : m.tps;
    el.querySelector('.dbKpis').innerHTML = s.down ? '' : kpiTiles([
      ['접속 수', m.conn, `/ ${m.maxConn}`, `한도의 ${pct.toFixed(0)}% · 쉬는 접속 ${ss.filter((x) => x.state === 'idle').length}개`, over(pct, 90)],
      [isMy() ? '초당 쿼리' : '초당 트랜잭션', rate == null ? '–' : rate.toFixed(1), '건/초', m.rollback ? `되돌림(롤백) ${m.rollback.toFixed(1)}건/초` : '최근 5초 평균'],
      ['실행 중인 쿼리', active.length, '개', longest ? `가장 오래된 것 ${fmtMs(longest.runMs)} 째` : '지금 도는 쿼리 없음', longest && longest.runMs >= 30000 ? 'warning' : 'ok'],
      blind && !waiting.length ? ['락 대기', '?', '', '권한이 없어 볼 수 없음', 'warning'] : ['락 대기', waiting.length, '개', waiting.length ? '다른 세션을 기다리는 중' : '서로 막는 세션 없음', waiting.length ? 'critical' : 'ok'],
      ['캐시 적중률', m.hit == null ? '–' : m.hit.toFixed(1), '%', '메모리에서 바로 읽은 비율', m.hit != null && m.hit < 90 ? 'warning' : 'ok'],
      ['DB 크기', fmtBytes(m.size || 0).split(' ')[0], fmtBytes(m.size || 0).split(' ')[1] || '', isMy() ? '테이블 + 인덱스' : '이 데이터베이스 전체'],
    ]);
    el.querySelector('.dbH2').innerHTML = isMy() ? '초당 쿼리 <span class="note">건/초 · 일이 얼마나 들어오는지</span>' : '초당 트랜잭션 <span class="note">건/초 · 일이 얼마나 들어오는지</span>';
    const top = R.slow.slice(0, 3);
    const full = R.stats ? (R.stats.tables || []).filter(fullScan) : [];
    const rp = s.repl;
    el.querySelector('.dbTodo').innerHTML =
      (waiting.length ? `<div class="todo"><span class="st critical">✕</span> 락 대기 ${waiting.length}개 <button class="chip" data-dbgo="sessions">누가 막고 있나 보기 →</button></div>` : '') +
      (rp && rp.role === 'replica' && ((isMy() ? rp.io !== 'Yes' || rp.sql !== 'Yes' : rp.io === 'stopped') || (rp.lagSec != null && rp.lagSec >= 60)) ? '<div style="padding:5px 0"><span class="st warning">!</span> 복제가 멈췄거나 뒤처져 있습니다 — 아래 "복제" 를 보세요.</div>' : '') +
      (full.length ? `<div style="padding:5px 0"><span class="st warning">!</span> 인덱스 없이 전체를 훑는 테이블 ${full.length}개 (<span class="mono">${esc(full.slice(0, 3).map((t) => t.name).join(', '))}</span>) — 아래 "테이블 · 인덱스" 를 보세요.</div>` : '') +
      (top.length
        ? top.map((q) => `<div style="padding:5px 0;border-top:1px solid var(--border)"><div class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(q.shape)}">${esc(q.shape)}</div><div class="note">느린 실행 ${q.n}번 · 평균 ${fmtMs(q.avg)} · 가장 길게 ${fmtMs(q.max)}</div></div>`).join('') + '<div style="margin-top:8px"><button class="chip" data-dbgo="slow">느린 쿼리 모두 보기 →</button></div>'
        : waiting.length ? '' : `<div class="note">이 기간에 ${fmtMs(R.info ? R.info.slowMs : 1000)} 넘게 걸린 쿼리가 없습니다.</div>`);
    el.querySelector('.dbInfo').innerHTML = [['종류', s.version || (isMy() ? 'MySQL' : 'PostgreSQL')], ['데이터베이스', s.dbname], ['느린 쿼리 기준', `${fmtMs(s.slowMs)} 이상`], ['쿼리 취소 · 세션 끊기', s.control ? '화면에서 실행 가능 (관리자)' : '에이전트에서 막아 둠']]
      .map(([k, v]) => `<div style="display:flex;gap:12px;padding:3px 0"><span class="note" style="width:150px">${k}</span><span class="mono">${esc(String(v || '–'))}</span></div>`).join('');
  }

  // ---------- 세션 · 락 ----------
  function renderSessions() {
    const el = box('sessions');
    if (!el) return;
    const s = R.last;
    if (!s || s.down) { el.innerHTML = `<div class="verdict">${s ? 'DB 에 접속하지 못해 세션을 볼 수 없습니다.' : 'DB 에이전트의 첫 데이터를 기다리는 중입니다.'}</div>`; return; }
    const ss = s.sessions || [];
    const byId = new Map(ss.map((x) => [x.id, x]));
    const waiting = ss.filter((x) => x.blockedBy.length);
    // 락 나무: 아무도 기다리지 않으면서 남을 막고 있는 세션이 뿌리
    const blockers = [...new Set(waiting.flatMap((x) => x.blockedBy))];
    const roots = blockers.filter((id) => !(byId.get(id) || { blockedBy: [] }).blockedBy.length);
    const canKill = admin() && s.control;
    const kill = (x) => (canKill ? ` <button class="chip" data-kill="cancel" data-pid="${x.id}" title="지금 도는 쿼리만 멈춥니다. 접속은 유지됩니다.">쿼리 취소</button> <button class="chip" data-kill="terminate" data-pid="${x.id}" title="접속 자체를 끊습니다. 열려 있던 트랜잭션은 되돌려집니다.">세션 끊기</button>` : '');
    const line = (x, depth, seen) => {
      if (!x) return '';
      const st = STATE[x.state] || STATE.idle;
      const kids = seen.has(x.id) ? [] : waiting.filter((w) => w.blockedBy.includes(x.id));
      seen.add(x.id);
      return `<div style="margin-left:${depth * 26}px;padding:7px 10px;border:1px solid var(--border);border-left:3px solid ${depth ? C.warn : C.crit};border-radius:6px;margin-top:6px">` +
        `<div>${depth ? '<span class="note">↳ 기다리는 중</span> ' : '<b>막고 있는 세션</b> '}<span class="st ${st[0]}">${st[1]}</span> <b class="mono">#${x.id}</b> <span class="note">${esc(x.user)}@${esc(x.client)}${x.app ? ' · ' + esc(x.app) : ''} · ${x.state === 'idle-tx' ? `트랜잭션을 연 지 ${fmtMs(x.xactMs)}` : `${fmtMs(x.runMs)} 째`}</span>${kill(x)}</div>` +
        `<div class="mono" style="margin-top:4px;white-space:pre-wrap;word-break:break-all">${esc(x.sql || '(쿼리 없음)')}</div></div>` + kids.map((k) => line(k, depth + 1, seen)).join('');
    };
    const who = isMy() ? 'GRANT PROCESS ON *.* TO 계정;' : 'GRANT pg_monitor TO 계정;';
    const perms =
      (limited('locks') ? `<div class="verdict" style="margin-top:8px"><span class="st warning">! 락 관계를 볼 수 없음</span> DB 에이전트의 계정에 권한이 없어, 누가 누구를 막고 있는지 알 수 없습니다. <span class="mono">GRANT SELECT ON performance_schema.* TO 계정;</span> 을 주면 보입니다.</div>` : '') +
      (limited('process') ? `<div class="verdict" style="margin-top:8px"><span class="st warning">! 일부만 보임</span> DB 에이전트의 계정으로는 ${isMy() ? '같은 계정의 세션만 보이고, 열어 둔 트랜잭션도 알 수 없습니다' : '다른 사용자의 쿼리가 보이지 않습니다'}. <span class="mono">${who}</span> 을 주면 모두 보입니다.</div>` : '');
    const tree = roots.length
      ? `<div class="verdict"><span class="st critical">✕ 락 대기</span> <b>${waiting.length}개</b> 세션이 <b>${roots.length}개</b> 세션 때문에 멈춰 있습니다. 맨 위의 "막고 있는 세션"이 끝나거나 취소되면 아래가 풀립니다.</div>` + roots.map((id) => line(byId.get(id) || { id, user: '?', client: '?', app: '', state: 'idle', runMs: 0, xactMs: 0, sql: '(다른 데이터베이스의 세션)', blockedBy: [] }, 0, new Set())).join('')
      : limited('locks') ? '' : '<div class="verdict"><span class="st ok">✓ 락 대기 없음</span> 서로 막고 있는 세션이 없습니다.</div>';
    const order = { lock: 0, active: 1, 'idle-tx': 2, idle: 3 };
    const list = [...ss].sort((a, b) => order[a.state] - order[b.state] || b.runMs - a.runMs || b.xactMs - a.xactMs);
    const count = (k) => ss.filter((x) => x.state === k).length;
    el.innerHTML = tree + perms +
      `<div class="panel" style="margin-top:12px"><h2>지금 붙어 있는 세션 <span class="note">${ss.length}개 — 실행 중 ${count('active')} · 락 대기 ${count('lock')} · 트랜잭션 열어 둠 ${count('idle-tx')} · 쉬는 중 ${count('idle')} · 5초마다 갱신</span></h2>` +
      (list.length
        ? '<table class="rules"><thead><tr><th>상태</th><th>번호</th><th>누가 · 어디서</th><th>걸린 시간</th><th>쿼리</th><th></th></tr></thead><tbody>' +
          list.map((x) => {
            const st = STATE[x.state] || STATE.idle;
            return `<tr><td><span class="st ${st[0]}">${st[1]}</span></td><td class="mono">#${x.id}</td><td>${esc(x.user)}<div class="note">${esc(x.client)}${x.app ? ' · ' + esc(x.app) : ''}</div></td>` +
              `<td>${x.state === 'idle' ? '–' : x.state === 'idle-tx' ? fmtMs(x.xactMs) : fmtMs(x.runMs)}${x.wait && x.state !== 'idle' ? `<div class="note">${esc(x.wait)}</div>` : ''}</td>` +
              `<td class="mono" style="max-width:520px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(x.sql)}">${esc(x.sql || '')}</td><td style="white-space:nowrap">${x.state === 'idle' ? '' : kill(x)}</td></tr>`;
          }).join('') + '</tbody></table>'
        : '<div class="empty">다른 세션이 없습니다.</div>') +
      (admin() ? (s.control ? '' : '<div class="note" style="margin-top:8px">쿼리 취소 · 세션 끊기는 DB 에이전트 설정(WATCHING_DB_CONTROL=0)으로 막혀 있습니다.</div>') : '<div class="note" style="margin-top:8px">보기 전용 계정은 쿼리를 취소하거나 세션을 끊을 수 없습니다.</div>') +
      `<div class="dbMsg note" style="margin-top:8px">${killMsg && Date.now() - killMsg.t < 30000 ? killMsg.html : ''}</div></div>` + waitsHtml();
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
    if (/Seq Scan|Table scan|type.{0,3}ALL\b/i.test(text) || (r.rows || []).some((x) => x.type === 'ALL')) hints.push('<b>테이블 전체를 훑습니다</b> (Seq Scan / Table scan). 조건에 맞는 인덱스가 없거나 쓰지 못하는 상태입니다. 행이 많으면 여기가 느린 원인입니다.');
    if (/Index (Only )?Scan|Index lookup|Index range scan/i.test(text) || (r.rows || []).some((x) => x.key)) hints.push('인덱스를 사용합니다.');
    if (/\bSort\b|filesort/i.test(text) || (r.rows || []).some((x) => /filesort/i.test(x.Extra || ''))) hints.push('정렬을 따로 합니다. 정렬할 행이 많으면 느려집니다.');
    if (/Nested Loop|Nested loop/i.test(text)) hints.push('조인을 한 행씩 반복(Nested Loop)합니다. 안쪽이 전체 훑기라면 매우 느려집니다.');
    if (/temporary/i.test(text) || (r.rows || []).some((x) => /temporary/i.test(x.Extra || ''))) hints.push('임시 테이블을 만듭니다.');
    const table = r.rows && r.rows.length
      ? '<table class="rules" style="margin-top:8px"><thead><tr><th>테이블</th><th>읽는 방식</th><th>쓰는 인덱스</th><th>예상 행 수</th><th>비고</th></tr></thead><tbody>' + r.rows.map((x) => `<tr><td class="mono">${esc(x.table || '')}</td><td>${x.type === 'ALL' ? '<span class="st warning">전체 훑기 (ALL)</span>' : esc(x.type || '')}</td><td class="mono">${esc(x.key || '–')}</td><td>${Number(x.rows || 0).toLocaleString()}</td><td class="note">${esc(x.Extra || '')}</td></tr>`).join('') + '</tbody></table>'
      : '';
    return `<div class="verdict" style="margin-top:8px">${hints.length ? hints.join('<br>') : '눈에 띄는 문제는 보이지 않습니다. 아래 계획을 확인하세요.'}</div>${table}${text ? `<pre class="sqlfull">${esc(text)}</pre>` : ''}<div class="note">쿼리를 실제로 실행하지 않고 DB 가 세운 계획만 가져온 것입니다 (예상치).</div>`;
  }
  function renderSlow() {
    const el = box('slow');
    if (!el) return;
    const total = R.slow.reduce((a, q) => a + q.total, 0) || 1;
    const lim = R.info ? R.info.slowMs : 1000;
    const head = R.slow.length
      ? `<div class="verdict"><span class="st warning">! 느린 쿼리 ${R.slow.length}종류</span> ${R.past ? '선택한 기간' : '최근 10분'} 동안 ${fmtMs(lim)} 넘게 걸린 실행이 <b>${R.slow.reduce((a, q) => a + q.n, 0)}번</b> 있었습니다. 시간을 가장 많이 쓴 것은 맨 위 문장입니다.</div>`
      : `<div class="verdict"><span class="st ok">✓ 느린 쿼리 없음</span> ${R.past ? '선택한 기간' : '최근 10분'} 동안 ${fmtMs(lim)} 넘게 걸린 쿼리가 없습니다. <span class="note">오른쪽 위 "기간"을 넓히면 지난 기록을 볼 수 있습니다.</span></div>`;
    el.innerHTML = head +
      (R.slow.length
        ? '<div class="panel" style="margin-top:10px"><h2>시간을 많이 쓴 문장 <span class="note">값만 다른 같은 문장은 하나로 묶었습니다 · 누르면 실행 계획을 볼 수 있습니다</span></h2>' +
          R.slow.map((q, i) => {
            const open = openSql === q.shape;
            const p = plans.get(q.sample);
            return `<div class="dbSlow" data-i="${i}" style="padding:8px 0;border-top:1px solid var(--border);cursor:pointer">` +
              `<div style="display:grid;grid-template-columns:28px minmax(0,1fr) 200px;gap:10px;align-items:center"><b>${i + 1}</b><span class="mono" style="${open ? 'white-space:pre-wrap;word-break:break-all' : 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap'}">${esc(open ? q.sample : q.shape)}</span>` +
              `<span><div class="stack"><i style="flex:${Math.max(1, (q.total / total) * 100)};background:${C.blue}"></i><i style="flex:${Math.max(0, 100 - (q.total / total) * 100)};background:var(--surface-2)"></i></div></span></div>` +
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
    const goBtn = e.target.closest('button[data-dbgo]');
    if (goBtn) return go('db', cur.name, goBtn.dataset.dbgo);
    const k = e.target.closest('button[data-kill]');
    if (k) {
      const term = k.dataset.kill === 'terminate';
      if (!(await askConfirm(term ? `세션 #${k.dataset.pid} 의 접속을 끊습니다.\n열려 있던 트랜잭션은 되돌려지고, 그 애플리케이션은 에러를 받습니다. 계속할까요?` : `세션 #${k.dataset.pid} 가 지금 돌리는 쿼리를 취소합니다.\n접속은 유지되고, 그 쿼리를 보낸 애플리케이션은 에러를 받습니다. 계속할까요?`, { title: term ? '접속 끊기' : '쿼리 취소', ok: term ? '접속 끊기' : '쿼리 취소', cancel: '그만두기', danger: true }))) return;
      k.disabled = true;
      const c = await runCmd({ kind: k.dataset.kill, pid: Number(k.dataset.pid) });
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
    const srow = e.target.closest('.dbStmt');
    if (srow && !window.getSelection().toString()) {
      openStmt = openStmt === Number(srow.dataset.i) ? null : Number(srow.dataset.i);
      return renderSlow();
    }
    const row = e.target.closest('.dbSlow');
    if (row && !e.target.closest('pre, table, button') && !window.getSelection().toString()) {
      const q = R.slow[Number(row.dataset.i)];
      openSql = openSql === q.shape ? null : q.shape;
      renderSlow();
    }
  });

  async function load() {
    if (cur.kind !== 'db') return;
    const name = cur.name;
    const to = FIXED ? FIXED.to : Date.now();
    const from = FIXED ? FIXED.from : to - (RANGE || 600000);
    const res = await fetch(`/api/db/${encodeURIComponent(name)}?from=${from}&to=${to}`).catch(() => null);
    if (!res || !res.ok || name !== cur.name || cur.kind !== 'db') return;
    R = { name, from, to, past: !!(RANGE || FIXED), ...(await res.json()) };
    if (here('dash')) { renderDash(); redraw(); }
    else if (here('sessions')) renderSessions();
    else if (here('slow') && ![...plans.values()].some((p) => p.status === 'wait')) renderSlow();
  }
  setInterval(() => {
    if (cur.kind !== 'db') { key = ''; return; }
    const k = `${cur.name}|${cur.page}|${RANGE}|${FIXED ? FIXED.from : ''}`;
    if (k !== key) { key = k; if (!R || R.name !== cur.name) { R = null; openSql = null; openStmt = null; plans.clear(); } load(); }
  }, 300);
  setInterval(() => { if (cur.kind === 'db' && !FIXED) load(); }, 5000);
})();
