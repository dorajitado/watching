// 대상의 "설정" 탭: 지금 저장돼 있는 값을 그대로 보여 준다 (보기만 한다. 값을 바꾸는 단추는 두지 않는다).
//   없는 값은 줄을 만들지 않는다. 데이터베이스는 이 아래에 DB 서버의 설정 값이 이어진다 (db-more.js).
window.confBits = (() => {
  const num = (v) => Number(v).toLocaleString('ko-KR');
  const mono = (v) => `<span class="mono">${esc(v)}</span>`;
  const day = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${fmtTime(t)}`; };
  const panel = (title, body) => `<div class="panel cfP"><h2>${title}</h2>${body}</div>`;
  // [이름, 값(HTML)] — 값이 비면 뺀다
  const table = (rows) => `<table class="rules cfT"><tbody>${rows.filter((r) => r && r[1]).map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('')}</tbody></table>`;
  const hold = (s) => (s ? `${num(s)}초 넘게 이어지면` : '바로');
  const LEVEL = { warning: '주의', serious: '경고', critical: '심각' };
  const alerts = (rows) => panel('알림 기준', `<table class="rules cfT cfA"><thead><tr><th>알리는 때</th><th>기준</th><th>얼마나 이어지면</th></tr></thead><tbody>${rows.map((r) => `<tr${r.on ? '' : ' style="opacity:.6"'}><td>${r.name}${r.tag ? ` <span class="tag">${r.tag}</span>` : ''}</td><td>${r.on ? r.val : '끔'}</td><td>${r.on ? r.hold : ''}</td></tr>`).join('')}</tbody></table>`);
  // 직접 만든 알림 조건
  const custom = (d) => ((d && d.rules) || []).map((r) => {
    const one = (x) => { const m = (d.metrics || []).find((y) => y[0] === x.metric) || [x.metric, x.metric, '']; return `${esc(m[1])} ${num(x.value)}${esc(m[2])} ${x.op === '<=' ? '이하' : '이상'}`; };
    return { on: r.on !== false, name: `${esc(r.name)}${r.svc ? ` <span class="note mono">${esc(r.svc)}</span>` : ''}`, tag: '직접 만듦', val: `${[r, ...(r.and || [])].map(one).join(r.join === 'or' ? ' 또는 ' : ' 그리고 ')} <span class="note">${LEVEL[r.level] || ''}</span>`, hold: r.times ? `${r.within}분 동안 ${r.times}번` : hold(r.for) };
  });
  // 모든 대상에 공통인 값: 이름 · 별칭 · 묶음 · 담당 · 메모 · 언제 추가했나
  function basic(kind, name, d) {
    const m = metaOf({ kind, name });
    return [['이름', mono(name)], ['별칭', esc(m.alias || '')], ['종류', KIND[kind]], ['묶음', esc(m.group || '')], ['담당', esc(m.owner || '')], ['메모', esc(m.memo || '')], ['추가한 때', d && d.first ? day(d.first) : '']];
  }
  const ver = (a) => (a && a.v ? `${mono(a.v)}${a.state === 'old' ? ' <span class="st warning">! 옛 버전</span>' : a.state === 'latest' ? ' <span class="st ok">✓ 최신</span>' : ''}` : '');

  function db(R, d) {
    const s = R.last, l = (s && s.link) || null, a = d && d.agents && d.agents[0], rows = basic('db', R.name, d);
    if (s) {
      const e = DBE.of(s.engine);
      rows.push(['DB 종류', `${esc(e.name)} ${esc((s.version || '').replace(new RegExp(`^${e.name}\\s*`, 'i'), ''))}`], ['접속 주소', s.dbhost ? mono(s.dbhost) : ''], ['포트', l && l.port ? mono(l.port) : ''], ['DB 이름', mono((l && l.db) || s.dbname || '')], ['계정', l && l.user ? mono(l.user) : ''], ['비밀번호', l ? '<span class="note">보여 주지 않습니다</span>' : ''],
        ...(l ? l.opts.map(([k, v]) => [`접속 옵션 ${mono(k)}`, mono(v)]) : []));
    }
    rows.push(['에이전트가 있는 서버', a && a.host ? mono(a.host) : ''], ['에이전트 버전', ver(a)]);
    if (s && !s.down) rows.push(['수집 주기', '5초'], ['느린 쿼리로 보는 기준', fmtMs(s.slowMs)], ['화면에서 쿼리 취소 · 세션 끊기', s.control ? '허용' : '막음']);
    // DB 의 기본 알림은 값을 바꿀 수 없다 (dbmon.js 에 정해져 있다)
    const base = [['DB 에 접속할 수 없음', '접속 실패', 0], ['접속 수가 한도에 가까움', '한도의 90% 이상', 10], ['락 대기가 이어짐', '1개 세션 이상', 15], ['저장 공간이 거의 참', '한도의 90% 이상', 0], ['복제가 멈추거나 뒤처짐', '1분 넘게 늦음', 30]].map(([name, val, f]) => ({ on: true, name, val, hold: hold(f) }));
    return `<div class="cf2">${panel('저장된 설정', table(rows))}${alerts([...base, ...custom(d)])}</div>`;
  }
  function app(name, d) {
    const live = d.agents.filter((a) => a.live), as = live.length ? live : d.agents, uniq = (f) => [...new Set(as.map(f).filter(Boolean))], c = d.control;
    const rows = [...basic('app', name, d), ['실행 서버', uniq((a) => a.host).map(mono).join('<br>')], ['실행 환경', uniq((a) => a.rt).map(esc).join('<br>')], ['인스턴스', live.length > 1 ? live.map((a) => mono(a.inst)).join('<br>') : ''], ['배포 버전', d.rel ? mono(d.rel) : ''], ['에이전트 버전', [...new Set(as.map(ver).filter(Boolean))].join('<br>')], ['만족도(Apdex) 기준', fmtMs(metaOf({ kind: 'app', name }).apdex || 500)],
      ['몰림 막기', c ? (c.on ? `켬${c.max ? ` <span class="note">한꺼번에 ${num(c.max)}건까지</span>` : ''}${c.rules.map((r) => `<div class="note">${mono(r.path)} ${num(r.max)}건까지</div>`).join('')}` : '끔') : '']];
    const own = (RULES && RULES.overrides && RULES.overrides[`app:${name}`]) || {};
    const base = !RULES ? [] : RULE_ROWS.filter(([g, k]) => g === 'app' || k === 'silent').map(([g, k, label, unit, hasFor]) => { const mine = g && own[k], r = mine || (g ? RULES[g][k] : RULES[k]); return r && { on: r.on, name: esc(label), tag: mine ? '이 대상만' : '', val: `${num(r.value)}${unit}`, hold: hold(hasFor ? r.for : 0) }; }).filter(Boolean);
    return `<div class="cf2">${panel('저장된 설정', table(rows))}${alerts([...base, ...custom(d)])}</div>`;
  }
  return { db, app };
})();

(() => {
  let key = '', shown = '';
  async function load() {
    if (!showing('app-conf')) return;
    const name = cur.name, same = still(() => cur.page), d = await fetch(`/api/app/${encodeURIComponent(name)}/conf`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!d || !same()) return;
    const html = confBits.app(name, d);
    if (html !== shown) $('appConfBox').innerHTML = shown = html; // 바뀐 것이 없으면 그대로 둔다 (글을 끌어 고르는 중일 수 있다)
  }
  setInterval(() => {
    if (!showing('app-conf')) { key = ''; return; }
    if (cur.name !== key) { key = cur.name; shown = ''; $('appConfBox').innerHTML = '<div class="empty">불러오는 중…</div>'; load(); }
  }, 300);
  setInterval(load, 10000);
})();
