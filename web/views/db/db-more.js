// 데이터베이스 화면의 부품: 락이 걸린 대상, 세션 하나의 상세, 느린 쿼리 분포도, 문장 추이, 테이블 · 용량, DB 설정
window.dbMore = (() => {
  const cnt = (v) => Math.round(Number(v) || 0).toLocaleString('ko-KR');
  const when = (t) => (t ? fmtStamp(t) : '–');
  const ago = (t) => { if (!t) return '없음'; const s = (Date.now() - t) / 1000; return s < 90 ? '방금' : s < 5400 ? `${Math.round(s / 60)}분 전` : s < 129600 ? `${Math.round(s / 3600)}시간 전` : `${Math.round(s / 86400)}일 전`; };
  const signed = (v, f) => (v == null ? '–' : v === 0 ? '그대로' : `${v > 0 ? '+' : '−'}${f(Math.abs(v))}`);
  const facts = (list) => `<div class="facts">${list.filter(Boolean).map(([k, v, t]) => `<div${t ? ` title="${esc(t)}"` : ''}><span class="note">${k}</span><b>${v}</b></div>`).join('')}</div>`;

  // ---------- 락 ----------
  const KIND = { row: '행', table: '테이블', relation: '테이블', ddl: '테이블 구조', extend: '테이블 늘리기', advisory: '이름표 락(advisory)', transactionid: '행', object: 'DB 객체', page: '페이지' };
  const MODE = [[/^AccessExclusive|^X$|^EXCLUSIVE$/i, '혼자만 씀 (읽기도 막음)'], [/^X\b.*REC_NOT_GAP|^RowExclusive|^Exclusive|^SHARED_WRITE/i, '고치는 중 (다른 고치기를 막음)'], [/^X\b.*GAP|INSERT_INTENTION/i, '사이에 끼워 넣기를 막음'], [/^(IX|SIX|U|SX|SSX)$/, '고치려는 중 (다른 고치기를 막음)'], [/^Sch-?M$|^SCH_M$/i, '테이블 구조를 바꾸는 중 (모두 막음)'], [/^S\b|^Share|^RowShare|^SHARED/i, '읽는 동안 고치지 못하게 함'], [/^AccessShare/i, '읽는 중']];
  const mode = (m) => { const f = MODE.find(([re]) => re.test(m || '')); return m ? `<b class="mono">${esc(m)}</b>${f ? ` <span class="note">${f[1]}</span>` : ''}` : '–'; };
  function lockLine(l) {
    if (!l || (!l.obj && !l.mode)) return '';
    return `<div class="dbLock"><span>다투는 대상 ${l.obj ? `<b class="mono">${esc(l.obj)}</b>` : '–'} <span class="note">${KIND[l.kind] || esc(l.kind)}${l.index ? ` · 인덱스 <span class="mono">${esc(l.index)}</span>` : ''}</span></span><span>필요한 락 ${mode(l.mode)}</span>${l.held ? `<span>상대가 쥔 락 ${mode(l.held)}</span>` : ''}</div>`;
  }

  // ---------- 세션 하나 ----------
  // 이 SQL 을 지금 돌리고 있는 애플리케이션의 요청을 찾는다 (값을 뺀 글이 같은 것)
  const shape = (s) => String(s || '').replace(/\bN(?='|\?)/g, '').replace(/'(?:[^'\\]|\\.|'')*'/g, '?').replace(/[:@]\w+/g, '?').replace(/\$\d+|\b0x[0-9a-f]+\b|\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/gi, '?').replace(/\s+/g, '').toLowerCase().slice(0, 200);
  function owners(sql) {
    const k = shape(sql), out = [];
    if (k.length < 12 || typeof D === 'undefined') return out;
    for (const [app, a] of Object.entries(D.apps || {})) for (const x of ((a.active && a.active.list) || [])) { const s = shape(String(x.step || '').replace(/^\s*SQL\s*:?\s*/i, '')); if (s.length > 11 && (s.startsWith(k.slice(0, 80)) || k.startsWith(s.slice(0, 80)))) out.push({ app, x }); }
    return out.slice(0, 5);
  }
  function session(x, then, plan) {
    const by = then ? [] : owners(x.sql);
    return facts([
      ['세션 번호', `#${x.id}`], ['계정', esc(x.user || '–')], ['프로그램', esc(x.app || '알려 주지 않음')], ['접속한 곳', `${esc(x.client || '–')}${x.port ? ` <span class="note">포트 ${x.port}</span>` : ''}`], ['데이터베이스', esc(x.db || '–')],
      ['접속한 때', x.since ? when(x.since) : '–'], x.xactMs ? ['트랜잭션을 연 지', fmtMs(x.xactMs)] : null, x.runMs ? ['이 쿼리를 시작한 지', fmtMs(x.runMs)] : null, x.idleMs ? ['아무 일 없이 쉰 시간', fmtMs(x.idleMs)] : null,
      ['지금 기다리는 것', x.wait ? `<span class="mono">${esc(x.wait)}</span>` : '없음'], x.blockedBy && x.blockedBy.length ? ['막고 있는 세션', x.blockedBy.map((b) => `#${b}`).join(', ')] : null,
    ]) + lockLine(x.lock) +
      (by.length ? `<div style="margin-top:8px"><b>이 SQL 을 지금 돌리고 있는 요청</b>${by.map(({ app, x: a }) => `<div style="margin-top:4px"><button class="chip" type="button" data-dbapp="${esc(app)}" data-dbreq="${esc(a.id)}">${esc(app)} · ${esc(a.service)} · ${fmtMs(a.elapsed)} 째 →</button></div>`).join('')}</div>` : '') +
      `<div class="note" style="margin-top:8px">SQL 전체</div><pre class="sqlfull" style="margin:4px 0 0">${esc(x.sql || '(없음)')}</pre>` +
      (then || !x.sql ? '' : `<div style="margin-top:8px"><button class="chip" type="button" data-sesplan="${x.id}">실행 계획 보기</button></div>${plan || ''}`);
  }

  // ---------- 느린 쿼리 분포도 ----------
  function scatter(R, picked) {
    const pts = R.recent || [];
    if (!pts.length) return '';
    const W = 1000, H = 200, L = 54, B = 22, top = Math.max(...pts.map((p) => p.ms)) * 1.1, span = R.to - R.from;
    const x = (t) => L + ((t - R.from) / span) * (W - L - 8), y = (v) => H - B - (v / top) * (H - B - 10);
    const day = span > 86400000;
    const label = (t) => (day ? `${new Date(t).getMonth() + 1}/${new Date(t).getDate()} ` : '') + fmtTime(t).slice(0, 5);
    return `<div class="panel" style="margin-top:10px"><h2>언제 느렸나 <span class="note">점 하나가 느린 실행 하나 · 높을수록 오래 걸림 · 누르면 아래에 자세히</span></h2>
      <svg class="dbDots" viewBox="0 0 ${W} ${H}" role="img" aria-label="느린 쿼리 ${pts.length}건의 시각과 걸린 시간">${[0, 0.5, 1].map((k) => `<line x1="${L}" x2="${W - 8}" y1="${y(top * k)}" y2="${y(top * k)}" stroke="var(--grid)"/><text x="${L - 6}" y="${y(top * k) + 4}" text-anchor="end">${fmtMs(top * k)}</text>`).join('')}
      ${[0, 0.25, 0.5, 0.75, 1].map((k) => `<text x="${L + k * (W - L - 8)}" y="${H - 5}" text-anchor="${k === 0 ? 'start' : k === 1 ? 'end' : 'middle'}">${label(R.from + span * k)}</text>`).join('')}
      ${pts.map((p, i) => `<circle cx="${x(p.t).toFixed(1)}" cy="${y(p.ms).toFixed(1)}" r="${picked === i ? 7 : 4.5}" fill="${p.lock ? 'var(--crit)' : 'var(--blue)'}" fill-opacity=".75" stroke="var(--surface)" stroke-width="1.5" data-dot="${i}"><title>${esc(`${fmtStamp(p.t)} · ${fmtMs(p.ms)}${p.lock ? ' · 락 대기 포함' : ''}\n${p.user}@${p.client}\n${p.sql.slice(0, 160)}`)}</title></circle>`).join('')}</svg>
      <div class="legend"><span><i class="sw" style="background:var(--blue)"></i>느린 쿼리 ${pts.filter((p) => !p.lock).length}건</span><span><i class="sw" style="background:var(--crit)"></i>${((R.last || {}).limits || []).includes('locks') && !pts.some((p) => p.lock) ? '락을 기다렸는지는 권한이 없어 알 수 없음' : `락을 기다린 것 ${pts.filter((p) => p.lock).length}건`}</span><span>1초마다 살펴본 값이라 실제보다 1초까지 짧을 수 있습니다</span></div>
      ${picked != null && pts[picked] ? `<div class="dbDot">${facts([['끝난 때', when(pts[picked].t)], ['걸린 시간', fmtMs(pts[picked].ms)], ['계정', esc(pts[picked].user)], ['접속한 곳', esc(pts[picked].client)], ['프로그램', esc(pts[picked].app || '–')], ['데이터베이스', esc(pts[picked].db || '–')], ['락 대기', pts[picked].lock ? '있었음' : '없었음']])}<pre class="sqlfull" style="margin:8px 0 0">${esc(pts[picked].sql)}</pre></div>` : ''}</div>`;
  }

  // ---------- 문장 하나의 추이 ----------
  function line(rows, f, fmt, from, to, color) {
    if (rows.length < 2) return '<div class="note">아직 두 점이 모이지 않았습니다. 1분에 하나씩 쌓입니다.</div>';
    const W = 480, H = 110, L = 52, top = Math.max(...rows.map(f)) * 1.15 || 1, x = (t) => L + ((t - from) / (to - from)) * (W - L - 6), y = (v) => H - 18 - (v / top) * (H - 28);
    return `<svg class="dbDots" viewBox="0 0 ${W} ${H}"><line x1="${L}" x2="${W - 6}" y1="${y(0)}" y2="${y(0)}" stroke="var(--grid)"/><line x1="${L}" x2="${W - 6}" y1="${y(top)}" y2="${y(top)}" stroke="var(--grid)"/><text x="${L - 6}" y="${y(top) + 8}" text-anchor="end">${fmt(top)}</text><text x="${L - 6}" y="${y(0)}" text-anchor="end">0</text><text x="${L}" y="${H - 3}">${fmtTime(from).slice(0, 5)}</text><text x="${W - 6}" y="${H - 3}" text-anchor="end">${fmtTime(to).slice(0, 5)}</text><polyline fill="none" stroke="${color}" stroke-width="2" points="${rows.map((r) => `${x(r.t).toFixed(1)},${y(f(r)).toFixed(1)}`).join(' ')}"/>${rows.map((r) => `<circle cx="${x(r.t).toFixed(1)}" cy="${y(f(r)).toFixed(1)}" r="4" fill="${color}" fill-opacity="0"><title>${esc(`${fmtStamp(r.t)} · ${fmt(f(r))}`)}</title></circle>`).join('')}</svg>`;
  }
  function stmt(q, tr, R, plan) {
    const per = (v) => (v == null || !q.calls ? null : v / q.calls);
    return facts([
      ['실행', `${cnt(q.calls)}번`], ['평균', q.avgMs < 10 ? `${q.avgMs.toFixed(2)}ms` : fmtMs(q.avgMs)], q.maxMs != null ? ['가장 길게', fmtMs(q.maxMs)] : null, q.devMs != null ? ['들쭉날쭉한 정도', `±${q.devMs < 10 ? q.devMs.toFixed(2) + 'ms' : fmtMs(q.devMs)}`] : null,
      ['한 번에 돌려준 행', cnt(per(q.rows))], q.examined != null ? ['한 번에 살펴본 행', cnt(per(q.examined)), '돌려준 행보다 훨씬 많으면 인덱스가 맞지 않는 것입니다'] : null, q.changed ? ['고친 행 (모두)', cnt(q.changed)] : null,
      q.disk != null ? ['디스크에서 읽은 블록', cnt(q.disk)] : null, q.hitPct != null ? ['메모리에서 읽은 비율', `${q.hitPct.toFixed(1)}%`] : null, q.tmp != null ? ['임시 파일 · 임시 테이블', cnt(q.tmp), '메모리가 모자라 디스크에 임시로 쓴 양'] : null,
      q.lockMs != null ? ['락을 기다린 시간 (모두)', fmtMs(q.lockMs)] : null, q.errs ? ['에러', `${cnt(q.errs)}번`] : null, q.user ? ['실행한 계정', esc(q.user)] : null, q.last ? ['마지막 실행', when(q.last)] : null,
    ]) + `<div class="row c2" style="margin-top:10px"><div><div class="note">1분당 실행 횟수</div>${tr ? line(tr, (r) => r.n, (v) => `${v < 10 ? v.toFixed(1) : cnt(v)}번`, R.from, R.to, 'var(--blue)') : '<div class="note">불러오는 중…</div>'}</div><div><div class="note">평균 걸린 시간</div>${tr ? line(tr, (r) => r.avg, (v) => (v < 10 ? `${v.toFixed(1)}ms` : fmtMs(v)), R.from, R.to, 'var(--orange)') : ''}</div></div>` +
      `<pre class="sqlfull" style="margin:10px 0 0">${esc(q.sql)}</pre><div style="margin-top:8px"><button class="chip" type="button" data-stplan="${esc(q.k || '')}">실행 계획 보기</button> <span class="note">왜 느린지 — 인덱스를 타는지, 전체를 훑는지 확인합니다</span></div>${plan || ''}`;
  }

  // ---------- 테이블 · 용량 ----------
  const TS = { size: ['큰 순', (t) => t.size], rows: ['행이 많은 순', (t) => t.rows ?? -1], grow: ['많이 늘어난 순', (t, g) => (g[t.name] ? g[t.name].week ?? g[t.name].day ?? 0 : 0)], write: ['많이 고친 순', (t) => (t.ins || 0) + (t.upd || 0) + (t.del || 0)], seq: ['전체 훑기가 많은 순', (t) => t.seqRows ?? t.seqScan ?? 0], dead: ['정리할 행이 많은 순', (t) => t.dead || 0] };
  function tables(R, sort, eng, head, how, tail) {
    const st = R.stats, g = (R.grow && R.grow.by) || {}, list = [...st.tables].sort((a, b) => TS[sort][1](b, g) - TS[sort][1](a, g)), total = st.tables.reduce((a, t) => a + t.size, 0) || 1;
    const edits = list.some((t) => t.ins != null); // 고친 행 수를 알려 주지 않는 DB 도 있다
    const few = !R.grow || R.grow.days < 2, week = !few && Math.round((R.grow.last - R.grow.d7) / 86400000);
    const up = Object.values(g).reduce((a, x) => a + (x.week || 0), 0);
    return `<div class="panel" style="margin-top:10px"><h2>${head}</h2><div class="stbar" style="margin-bottom:8px"><span class="note">정렬</span><select data-dbtsort aria-label="테이블 정렬">${Object.entries(TS).filter(([k]) => (k !== 'write' || edits) && (k !== 'dead' || list.some((t) => t.dead != null))).map(([k, [n]]) => `<option value="${k}"${k === sort ? ' selected' : ''}>${n}</option>`).join('')}</select><span class="note">${few ? '늘어난 양은 하루에 한 번 재어, 이틀째부터 보입니다.' : `지난 ${week}일 동안 모두 합쳐 <b>${signed(up, fmtBytes)}</b> 바뀌었습니다.`}</span></div>
      <div style="overflow-x:auto"><table class="rules"><thead><tr><th>테이블</th><th class="r">행 수 (어림)</th><th style="min-width:130px;padding-left:20px">크기</th><th class="r">그중 인덱스</th><th class="r">늘어난 양</th>${edits ? '<th class="r">넣음 · 고침 · 지움</th>' : ''}<th style="min-width:170px;padding-left:20px">어떻게 읽나</th>${eng.dates ? `<th>${eng.dates === 'vac' ? '마지막 정리' : '통계를 낸 때'}</th>` : ''}</tr></thead><tbody>${list.slice(0, 50).map((t) => {
        const x = g[t.name] || {};
        return `<tr><td class="mono">${esc(t.name)}${t.dead != null && t.dead >= 1000 && t.dead > t.rows * 0.2 ? `<div class="note"><span class="st warning">!</span> 지웠지만 자리를 차지한 행 ${cnt(t.dead)}개 — 정리(VACUUM)가 밀려 있을 수 있습니다</div>` : ''}</td><td class="r">${t.rows == null ? '<span class="note">통계 없음</span>' : cnt(t.rows)}</td><td style="padding-left:20px"><div class="stack"><i style="flex:${Math.max(1, (t.size / total) * 100)};background:var(--blue)"></i><i style="flex:${Math.max(0, 100 - (t.size / total) * 100)};background:var(--surface-2)"></i></div><div class="note">${fmtBytes(t.size)}</div></td><td class="r">${fmtBytes(t.idxSize)}</td>
          <td class="r">${few ? '–' : `${signed(x.day, fmtBytes)}<div class="note">${week}일 ${signed(x.week, fmtBytes)}</div>`}</td>${edits ? `<td class="r">${t.ins == null ? '–' : `${cnt(t.ins)} · ${cnt(t.upd)} · ${cnt(t.del)}`}</td>` : ''}<td style="padding-left:20px">${how(t)}</td>${eng.dates === 'ana' ? `<td>${t.ana ? ago(t.ana) : '<span class="note">낸 적 없음</span>'}</td>` : !eng.dates ? '' : `<td>${t.vac ? ago(t.vac) : '<span class="note">한 적 없음</span>'}<div class="note">통계 ${t.ana ? ago(t.ana) : '없음'}</div></td>`}</tr>`;
      }).join('')}</tbody></table></div>${tail}</div>`;
  }

  // ---------- 저장 공간: 테이블스페이스 · 데이터 파일 ----------
  const SPACE = { data: '데이터', log: '로그', temp: '임시', undo: 'UNDO' };
  const pctOf = (x) => (x.max ? (x.used / x.max) * 100 : null);
  const limit = () => { const v = rule('db', 'space'); return Number.isFinite(v) ? v : 90; }; // 알림을 꺼도 거의 찬 것은 화면에 표시한다
  const tight = (st) => ((st && st.spaces) || []).filter((x) => (x.kind === 'data' || x.kind === 'log') && pctOf(x) >= limit());
  const LOGWHY = { LOG_BACKUP: '로그 백업을 해야 비워집니다', ACTIVE_TRANSACTION: '열려 있는 트랜잭션이 끝나야 비워집니다', AVAILABILITY_REPLICA: '복제본이 따라와야 비워집니다', REPLICATION: '복제가 읽어 가야 비워집니다', CHECKPOINT: '곧 저절로 비워집니다', ACTIVE_BACKUP_OR_RESTORE: '백업이 끝나야 비워집니다' };
  function spaces(st, need) {
    if (need) return `<div class="panel" style="margin-top:10px"><h2>저장 공간</h2><div class="note">이 계정으로는 볼 수 없습니다. ${need} 을 주면 보입니다.</div></div>`;
    const list = st.spaces || [];
    if (!list.length) return '';
    const bad = tight(st), rows = [...list].sort((a, b) => (pctOf(b) || 0) - (pctOf(a) || 0));
    return `<div class="panel" style="margin-top:10px"><h2>저장 공간 <span class="note">저절로 커질 수 있는 한도까지 얼마나 찼나 · 가득 차면 저장이 멈춥니다</span></h2>
      <div style="margin-bottom:8px">${bad.length ? `<span class="st warning">! ${bad.length}개가 ${limit()}% 를 넘었습니다.</span> 파일을 늘리거나 최대 크기를 올리세요.` : '<span class="st ok">✓</span> 거의 찬 곳이 없습니다.'}</div>
      <div style="overflow-x:auto"><table class="rules"><thead><tr><th>이름</th><th>종류</th><th style="min-width:150px">찬 정도</th><th class="r">쓰는 양</th><th class="r">지금 파일 크기</th><th class="r">커질 수 있는 한도</th></tr></thead><tbody>${rows.slice(0, 40).map((x) => {
        const p = pctOf(x), hot = bad.includes(x);
        return `<tr><td class="mono">${esc(x.name)}${LOGWHY[x.note] ? `<div class="note">${LOGWHY[x.note]}</div>` : ''}</td><td>${SPACE[x.kind] || esc(x.kind)}</td><td>${p == null ? '<span class="note">한도를 알 수 없음</span>' : `<div class="stack"><i style="flex:${Math.max(1, p)};background:var(--${hot ? 'warn' : 'blue'})"></i><i style="flex:${Math.max(0, 100 - p)};background:var(--surface-2)"></i></div><div class="note">${hot ? '<span class="st warning">!</span> ' : ''}${p > 0 && p < 0.1 ? '0.1% 미만' : `${p.toFixed(1)}%`}</div>`}</td><td class="r">${fmtBytes(x.used)}</td><td class="r">${x.size == null ? '–' : fmtBytes(x.size)}</td><td class="r">${x.max == null ? '–' : fmtBytes(x.max)}</td></tr>`;
      }).join('')}</tbody></table></div></div>`;
  }

  // ---------- DB 설정 ----------
  const WHY = {
    max_connections: '동시에 붙을 수 있는 접속 수', shared_buffers: '자주 읽는 데이터를 올려 두는 메모리 (보통 서버 메모리의 25%)', effective_cache_size: 'DB 가 "쓸 수 있는 캐시"로 어림하는 크기', work_mem: '정렬 · 조인 한 번에 쓰는 메모리. 모자라면 디스크에 임시 파일을 씁니다', maintenance_work_mem: '정리(VACUUM) · 인덱스 만들기에 쓰는 메모리', wal_buffers: '변경 기록을 모아 두는 메모리', max_wal_size: '이만큼 변경이 쌓이면 디스크에 정리해 씁니다', min_wal_size: '변경 기록 파일을 최소한 이만큼 남겨 다시 씁니다', checkpoint_timeout: '변경을 디스크에 정리해 쓰는 간격', checkpoint_completion_target: '정리해 쓰는 일을 얼마나 천천히 나눠 하나', random_page_cost: '인덱스로 띄엄띄엄 읽는 값의 어림. SSD 면 1.1 정도가 맞습니다', effective_io_concurrency: '디스크에 한꺼번에 시키는 일의 수',
    max_worker_processes: '뒤에서 도는 작업의 최대 수', max_parallel_workers: '병렬 쿼리에 쓰는 작업의 최대 수', max_parallel_workers_per_gather: '쿼리 하나가 나눠 돌리는 수', autovacuum: '지운 행을 자동으로 정리하나. 꺼져 있으면 테이블이 계속 커집니다', autovacuum_max_workers: '자동 정리를 동시에 몇 개', autovacuum_naptime: '자동 정리를 살피는 간격', autovacuum_vacuum_scale_factor: '행의 이 비율만큼 바뀌면 정리합니다', autovacuum_analyze_scale_factor: '행의 이 비율만큼 바뀌면 통계를 새로 냅니다', statement_timeout: '이보다 오래 도는 쿼리를 끊습니다 (0 은 끊지 않음)', lock_timeout: '락을 이만큼만 기다립니다 (0 은 끝없이)', idle_in_transaction_session_timeout: '트랜잭션을 연 채 쉬는 세션을 이 시간 뒤에 끊습니다 (0 은 끊지 않음)', deadlock_timeout: '이만큼 기다린 뒤 교착 상태인지 확인합니다', log_min_duration_statement: '이보다 느린 쿼리를 DB 로그에 남깁니다 (-1 은 남기지 않음)', log_lock_waits: '오래 기다린 락을 로그에 남기나', track_io_timing: '디스크에 걸린 시간을 재나', wal_level: '변경 기록을 얼마나 자세히 남기나 (복제 · 백업에 필요)', synchronous_commit: '저장이 끝난 것을 확인하고 답하나. off 면 정전 때 마지막 변경을 잃을 수 있습니다', fsync: '디스크에 정말 쓰였는지 확인하나. off 는 데이터가 깨질 수 있어 위험합니다', full_page_writes: '쓰는 도중 정전돼도 되살릴 수 있게 하나', max_replication_slots: '복제 자리의 수', max_wal_senders: '붙을 수 있는 복제본의 수', hot_standby: '복제본에서 읽기를 허용하나', ssl: '암호화 접속을 받나', timezone: '시간대', default_transaction_isolation: '트랜잭션 격리 수준', shared_preload_libraries: '켤 때 함께 올리는 확장', jit: '큰 쿼리를 기계어로 바꿔 돌리나', temp_file_limit: '세션 하나가 쓸 수 있는 임시 파일 크기',
    innodb_buffer_pool_size: '데이터와 인덱스를 올려 두는 메모리 (전용 서버면 보통 메모리의 60~75%)', innodb_buffer_pool_instances: '그 메모리를 나눈 수', innodb_log_file_size: '변경 기록 파일의 크기', innodb_redo_log_capacity: '변경 기록이 쓰는 전체 크기', innodb_log_buffer_size: '변경 기록을 모아 두는 메모리', innodb_flush_log_at_trx_commit: '1 이면 저장할 때마다 디스크에 씁니다. 0 · 2 는 빠르지만 정전 때 1초쯤 잃을 수 있습니다', sync_binlog: '1 이면 변경 이력을 매번 디스크에 씁니다', innodb_flush_method: '디스크에 쓰는 방식', innodb_io_capacity: '뒤에서 디스크에 쓰는 속도의 기준', innodb_io_capacity_max: '그 최대', innodb_lock_wait_timeout: '행 락을 기다리는 최대 시간(초)', innodb_deadlock_detect: '교착 상태를 스스로 찾나', innodb_print_all_deadlocks: '교착 상태를 로그에 남기나', innodb_file_per_table: '테이블마다 파일을 따로 두나', innodb_read_io_threads: '디스크 읽기 스레드', innodb_write_io_threads: '디스크 쓰기 스레드', thread_cache_size: '접속 스레드를 다시 쓰려고 남겨 두는 수', table_open_cache: '열어 두는 테이블의 수', tmp_table_size: '메모리 임시 테이블의 최대 크기. 넘으면 디스크로 갑니다', max_heap_table_size: '메모리 테이블의 최대 크기', sort_buffer_size: '정렬에 쓰는 메모리 (세션마다)', join_buffer_size: '인덱스 없는 조인에 쓰는 메모리', read_buffer_size: '전체 훑기에 쓰는 메모리', max_allowed_packet: '한 번에 주고받는 최대 크기', wait_timeout: '쉬는 접속을 끊는 시간(초)', interactive_timeout: '사람이 붙은 접속을 끊는 시간(초)', max_execution_time: '이보다 오래 도는 조회를 끊습니다 (0 은 끊지 않음)', slow_query_log: '느린 쿼리를 DB 로그에 남기나', long_query_time: '느린 쿼리로 보는 기준(초)', log_bin: '변경 이력을 남기나 (복제 · 복구에 필요)', binlog_format: '변경 이력의 모양', binlog_expire_logs_seconds: '변경 이력을 남겨 두는 시간(초)', gtid_mode: '변경마다 고유 번호를 매기나', read_only: '읽기만 받나 (복제본)', super_read_only: '관리자까지 읽기만', transaction_isolation: '트랜잭션 격리 수준', character_set_server: '기본 문자 집합. 이모지까지 담으려면 utf8mb4', collation_server: '글자를 견주는 규칙', time_zone: '시간대', performance_schema: '성능 통계를 모으나. 꺼져 있으면 문장 통계와 락 정보를 볼 수 없습니다', query_cache_size: '조회 결과 캐시 (옛 버전)', query_cache_type: '조회 결과 캐시를 쓰나', sql_mode: 'SQL 을 얼마나 엄격하게 보나', lower_case_table_names: '테이블 이름의 대소문자 구분',
    processes: '동시에 뜰 수 있는 프로세스 수. 접속 하나가 하나를 씁니다', sessions: '동시에 붙을 수 있는 세션 수', sga_target: '함께 쓰는 메모리(SGA)의 크기. 0 이면 자동으로 나누지 않습니다', sga_max_size: 'SGA 가 커질 수 있는 최대', pga_aggregate_target: '세션들이 정렬 · 조인에 쓰는 메모리(PGA)의 목표', pga_aggregate_limit: 'PGA 가 이만큼 넘으면 세션을 끊습니다', memory_target: 'SGA 와 PGA 를 함께 자동 조절하는 크기 (0 은 쓰지 않음)', memory_max_target: '그 최대', db_cache_size: '데이터 블록을 올려 두는 메모리의 최소', shared_pool_size: '문장과 실행 계획을 올려 두는 메모리의 최소', log_buffer: '변경 기록을 모아 두는 메모리', db_block_size: '데이터를 읽고 쓰는 조각의 크기', open_cursors: '세션 하나가 열어 둘 수 있는 커서 수. 모자라면 ORA-01000 이 납니다', session_cached_cursors: '세션이 기억해 두는 커서 수', cursor_sharing: '값만 다른 문장을 하나로 다루나. EXACT 는 글자까지 같아야 합니다', optimizer_mode: '실행 계획을 고르는 기준', optimizer_features_enable: '옵티마이저를 어느 버전처럼 동작시키나', optimizer_adaptive_plans: '돌리는 중에 계획을 바꿀 수 있나', optimizer_index_cost_adj: '인덱스 비용을 몇 % 로 볼까 (기본 100)', parallel_max_servers: '병렬 작업의 최대 수', parallel_degree_policy: '병렬을 저절로 정하나', undo_retention: '옛 데이터를 남겨 두는 시간(초). 짧으면 긴 조회가 ORA-01555 로 실패합니다', undo_management: '되돌리기 공간을 자동으로 관리하나', fast_start_mttr_target: '죽었다 살아날 때 목표 시간(초)', statistics_level: '통계를 얼마나 모으나', control_management_pack_access: '유료 진단 · 튜닝 팩을 쓰나. 이 모니터링은 그 팩의 자료를 읽지 않습니다', compatible: '데이터 파일을 어느 버전과 맞추나', recyclebin: '지운 테이블을 휴지통에 두나', audit_trail: '감사 기록을 남기나', result_cache_mode: '조회 결과를 기억해 두나', db_file_multiblock_read_count: '전체 훑기에서 한 번에 읽는 블록 수', filesystemio_options: '파일을 읽고 쓰는 방식', disk_asynch_io: '비동기 디스크 입출력을 쓰나', cpu_count: 'DB 가 쓰는 CPU 수', resource_manager_plan: '자원을 나누는 계획', commit_logging: '커밋 기록을 모아 쓰나', commit_wait: '커밋이 디스크에 쓰이기를 기다리나. NOWAIT 면 정전 때 마지막 변경을 잃을 수 있습니다', ddl_lock_timeout: '구조 변경이 락을 기다리는 시간(초)', deferred_segment_creation: '첫 행이 들어올 때 자리를 잡나', job_queue_processes: '예약 작업을 동시에 몇 개', inmemory_size: '열 단위 메모리(In-Memory)의 크기',
    'max server memory (MB)': '쓸 수 있는 최대 메모리. 2147483647 은 한도가 없다는 뜻이라 서버의 메모리를 다 쓸 수 있습니다', 'min server memory (MB)': '돌려주지 않고 쥐고 있는 메모리', 'max degree of parallelism': '쿼리 하나를 몇 개로 나눠 돌리나 (0 은 CPU 만큼)', 'cost threshold for parallelism': '비용이 이보다 크면 나눠 돌립니다. 기본 5 는 요즘 서버에 낮은 편입니다', 'max worker threads': '일하는 스레드의 최대 수 (0 은 자동)', 'user connections': '동시 접속 한도 (0 은 32,767)', 'optimize for ad hoc workloads': '한 번만 쓰는 문장의 계획을 작게 보관하나', 'fill factor (%)': '인덱스 페이지를 얼마나 채우나 (0 은 가득)', 'blocked process threshold (s)': '이보다 오래 막히면 기록합니다 (0 은 안 함)', 'remote query timeout (s)': '다른 서버로 보낸 쿼리를 기다리는 시간(초)', 'query wait (s)': '메모리를 기다리는 시간(초)', 'query governor cost limit': '이보다 비싼 쿼리를 돌리지 않습니다 (0 은 제한 없음)', 'min memory per query (KB)': '쿼리마다 잡는 최소 메모리', 'network packet size (B)': '주고받는 조각의 크기', 'recovery interval (min)': '죽었다 살아날 때 목표 시간(분)', 'priority boost': 'SQL Server 의 우선순위를 높이나. 켜지 않는 것이 좋습니다', 'lightweight pooling': '파이버 방식을 쓰나. 켜지 않는 것이 좋습니다', locks: '락의 최대 수 (0 은 자동)', 'nested triggers': '트리거가 트리거를 부를 수 있나', 'backup compression default': '백업을 압축하나', 'clr enabled': '.NET 코드를 DB 안에서 돌리나', xp_cmdshell: 'DB 에서 운영체제 명령을 돌릴 수 있나', 'remote admin connections': '원격에서 관리자 전용 접속(DAC)을 받나', 'default trace enabled': '기본 기록을 남기나', 'contained database authentication': 'DB 안의 계정으로 로그인할 수 있나', 'tempdb metadata memory-optimized': 'tempdb 의 목록을 메모리에 두나', 'show advanced options': '고급 설정을 보이나',
    recovery_model_desc: '로그를 어떻게 남기나. FULL 이면 로그 백업을 꼭 해야 로그 파일이 커지지 않습니다', compatibility_level: '어느 버전처럼 동작하나', is_read_committed_snapshot_on: '읽기가 쓰기를 기다리지 않게 하나 (RCSI)', is_auto_shrink_on: '파일을 저절로 줄이나', is_auto_close_on: '아무도 안 쓰면 DB 를 닫나', is_auto_update_stats_on: '통계를 저절로 새로 내나', page_verify_option_desc: '깨진 페이지를 알아채는 방법. CHECKSUM 이 좋습니다',
  };
  // 눈여겨볼 값: 일반적으로 알려진 위험만 말한다
  const RISK = { fsync: (v) => v === 'off' && '정전 때 데이터가 깨질 수 있습니다', full_page_writes: (v) => v === 'off' && '쓰는 도중 정전되면 되살리지 못할 수 있습니다', autovacuum: (v) => v === 'off' && '지운 행이 정리되지 않아 테이블이 계속 커집니다', performance_schema: (v) => /^off$/i.test(v) && '문장 통계와 락 정보를 모을 수 없습니다', xp_cmdshell: (v) => v === '1' && 'DB 계정이 뚫리면 운영체제까지 넘어갈 수 있습니다', 'priority boost': (v) => v === '1' && '운영체제의 일이 밀릴 수 있어 켜지 않기를 권합니다', is_auto_shrink_on: (v) => v === 'on' && '파일을 줄였다 늘리기를 되풀이해 느려지고 인덱스가 흩어집니다', is_auto_close_on: (v) => v === 'on' && 'DB 를 여닫느라 첫 요청이 느려집니다', is_auto_update_stats_on: (v) => v === 'off' && '통계가 낡아 나쁜 실행 계획을 고를 수 있습니다', page_verify_option_desc: (v) => v !== 'CHECKSUM' && '디스크에서 깨진 데이터를 늦게 알아챌 수 있습니다', undo_management: (v) => v === 'MANUAL' && '되돌리기 공간을 사람이 관리해야 합니다',
    innodb_deadlock_detect: (v) => /^off$/i.test(v) && '교착 상태가 시간 초과까지 이어집니다' };
  const bare = (name) => name.replace(/^\[.*\] /, ''); // "[shop] is_auto_shrink_on" 처럼 DB 이름이 붙은 설정
  function conf(R, q, link) {
    return `${link && link.agents ? confBits.db(R.name, link) : '<div class="empty">불러오는 중…</div>'}<h2 class="cfH">DB 서버의 설정</h2>${params(R, q)}`;
  }
  function params(R, q) {
    const st = R.stats, list = (st && st.params) || [], log = R.paramLog || [];
    if (!list.length && st && ((R.last && R.last.limits) || []).includes('process')) return `<div class="verdict"><span class="st warning">! DB 설정을 볼 수 없음</span> DB 에이전트의 계정에 권한이 없습니다. <span class="mono">${esc(DBE.of(R.last.engine).need.process)}</span> 을 주면 보입니다.</div>`;
    if (!list.length) return '<div class="empty">DB 설정을 아직 받지 못했습니다. 새 버전의 DB 에이전트가 1분마다 보냅니다.</div>';
    const risky = list.filter((p) => RISK[bare(p.name)] && RISK[bare(p.name)](p.value)), wait = list.filter((p) => p.wait), knows = list.some((p) => p.set != null), set = list.filter((p) => p.set);
    const hit = list.filter((p) => !q || `${p.name} ${WHY[bare(p.name)] || ''} ${p.value}`.toLowerCase().includes(q.toLowerCase())).sort((a, b) => !!b.set - !!a.set || a.name.localeCompare(b.name));
    return `<div class="verdict"><span class="st ${risky.length || wait.length ? 'warning' : 'ok'}">${risky.length || wait.length ? '! 살펴볼 설정 있음' : '✓ 눈에 띄는 위험 없음'}</span> 자주 살피는 설정 <b>${list.length}개</b>${knows ? ` 가운데 <b>${set.length}개</b>가 기본값에서 바뀌어 있습니다` : '입니다'}. ${log.length ? `마지막으로 바뀐 것은 ${fmtStamp(log[0].t)} 의 <b class="mono">${esc(log[0].param)}</b> 입니다.` : '지켜본 뒤로 바뀐 설정은 없습니다.'}${risky.map((p) => `<br><span class="st warning">!</span> <b class="mono">${esc(p.name)} = ${esc(p.value)}</b> — ${RISK[bare(p.name)](p.value)}.`).join('')}${wait.length ? `<br><span class="st warning">!</span> 바꿨지만 DB 를 다시 켜야 적용되는 설정: <b class="mono">${wait.map((p) => esc(p.name)).join(', ')}</b>` : ''}</div>
      <div class="panel" style="margin-top:10px"><h2>설정 값 <span class="note">1분마다 확인 · 바뀌면 알림 기록에 남습니다 · 비밀번호나 경로가 든 설정은 가져오지 않습니다</span></h2><div class="stbar" style="margin-bottom:8px"><input class="inp" type="search" id="dbConfQ" placeholder="이름 · 설명으로 찾기" aria-label="설정 찾기" value="${esc(q)}" style="width:min(280px,100%)"></div>
      <table class="rules"><thead><tr><th>이름</th><th>값</th><th>무엇인가</th></tr></thead><tbody>${hit.map((p) => `<tr><td class="mono">${esc(p.name)}${p.set ? ' <span class="tag">바꿈</span>' : ''}</td><td class="mono" style="overflow-wrap:anywhere;max-width:320px"><b>${esc(p.value || '(빈 값)')}</b></td><td>${esc(WHY[bare(p.name)] || '')}</td></tr>`).join('') || `<tr><td colspan="3" class="note">"${esc(q)}" 이 든 설정이 없습니다.</td></tr>`}</tbody></table></div>` +
      (log.length ? `<div class="panel" style="margin-top:10px"><h2>바뀐 기록</h2><table class="rules"><thead><tr><th>언제</th><th>설정</th><th>전</th><th>후</th></tr></thead><tbody>${log.map((l) => `<tr><td>${fmtStamp(l.t)}</td><td class="mono">${esc(l.param)}</td><td class="mono">${esc(l.old)}</td><td class="mono"><b>${esc(l.new)}</b></td></tr>`).join('')}</tbody></table></div>` : '');
  }
  return { lockLine, session, scatter, stmt, tables, spaces, tight, conf, owners, TS };
})();
