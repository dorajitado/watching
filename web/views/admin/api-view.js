// "API 연동" 화면: 다른 프로그램이 Watching 의 데이터를 읽어 갈 때 쓰는 키와 주소 안내.
// 키는 읽기(GET) 전용이고, 만들 때 한 번만 전체 값을 보여 준다.
(() => {
  const admin = () => typeof ME !== 'undefined' && ME && ME.role === 'admin';
  let keys = null;
  let fresh = null; // 방금 만든 키 { key, name } — 화면을 떠나면 사라진다
  let tried = {}; // 주소별 "불러 보기" 결과

  const first = (kind) => { const t = [...D.targets.values()].find((x) => x.kind === kind); return t ? t.name : ''; };
  const enc = encodeURIComponent;
  // [무엇을, 주소, 설명] — 예시는 지금 있는 대상 이름으로 채운다
  function endpoints() {
    const app = first('app'), sv = first('server'), db = first('db'), web = first('web'), net = first('net'), url = first('url'), mw = first('mw');
    const list = [];
    if (sv) list.push(['서버 지표', `/api/history?kind=server&name=${enc(sv)}`, 'CPU · 메모리 · 네트워크 등 시간순 값. from, to (밀리초 시각)로 기간을 정합니다. 안 주면 최근 값.']);
    if (app) list.push(['애플리케이션 처리량 · 응답시간', `/api/history?kind=app&name=${enc(app)}`, '1초 단위의 초당 요청(tps) · 평균 응답(avg) · 에러(err).']);
    if (app) list.push(['기능(주소)별 통계', `/api/app/${enc(app)}/stats`, '기능별 호출 수 · 평균 · 에러와 SQL · 외부 호출 통계.']);
    if (app) list.push(['요청 찾기', `/api/app/${enc(app)}/tx?min=1000&limit=20`, '조건에 맞는 요청 목록. min(밀리초 이상), error=1(실패만), service(기능 이름), limit, offset.']);
    if (app) list.push(['로그 검색', `/api/logs?kind=app&name=${enc(app)}&q=${enc('에러')}`, '로그 줄. q(찾을 말), lv(error · warn · info), from, to.']);
    if (db) list.push(['데이터베이스 상태', `/api/db/${enc(db)}`, '접속 수 · 락 대기 · 실행 중인 세션 · 느린 쿼리.']);
    if (web) list.push(['브라우저(사이트) 요약', `/api/web/${enc(web)}/summary`, '방문 수 · 로딩 시간 · 화면 에러 · 서버 호출.']);
    if (url) list.push(['URL 응답시간', `/api/history?kind=url&name=${enc(url)}`, '확인할 때마다의 응답시간과 성공 여부.']);
    if (net) list.push(['네트워크 장비', `/api/net/${enc(net)}`, '포트별 연결 상태와 통신량.']);
    if (mw) list.push(['미들웨어', `/api/mw/${enc(mw)}`, '웹서버 · 메시지 큐 · 캐시의 지금 값(last)과 시간순 값(points). from, to (밀리초 시각)로 기간을 정합니다.']);
    list.push(['보고서', '/api/report', '기간 요약. from, to 를 안 주면 최근 24시간. kind 로 종류(server, app, db, web, url, net, mw, alert), name 으로 대상, unit(day, week, month)으로 견줄 앞 기간을 정합니다.']);
    list.push(['사용량', '/api/usage?days=30', '대상별로 받은 데이터 양.']);
    return list;
  }

  async function load() { if (!admin()) { keys = []; return; } const r = await fetch('/api/api-keys').catch(() => null); keys = r && r.ok ? (await r.json()).keys : []; }

  function render() {
    const el = $('apiBox');
    if (!el || !showing('api')) return;
    const base = location.origin;
    const eps = endpoints();
    const sample = eps[0] ? eps[0][1] : '/api/report';
    el.innerHTML =
      '<div class="verdict">다른 프로그램(사내 시스템 · 스크립트 · 통계 도구)이 Watching 의 데이터를 읽어 갈 수 있습니다. <b>API 키</b>를 만들어 요청에 실어 보내면 됩니다. <span class="note">키로는 조회만 할 수 있고, 설정을 바꾸거나 지울 수 없습니다.</span></div>' +
      // 1) 키
      '<div class="panel" style="margin-top:10px"><h2>1. API 키 <span class="note">쓰는 곳마다 하나씩 만들어 두면, 문제가 생겼을 때 그 키만 지울 수 있습니다</span></h2>' +
      (fresh ? `<div class="verdict" style="border-color:#2e9d5b"><span class="st ok">✓ 만들었습니다</span> <b>${esc(fresh.name)}</b> 의 키입니다. <b>지금만 볼 수 있으니</b> 복사해서 안전한 곳에 보관하세요.<div style="display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap"><code class="mono" id="apiFresh" style="user-select:all;word-break:break-all;padding:6px 8px;border:1px solid var(--border,#444);border-radius:6px">${esc(fresh.key)}</code><button class="btn" data-api="copy">복사</button><span class="note" id="apiCopied"></span></div></div>` : '') +
      (!admin() ? '<div class="note">API 키는 관리자만 만들고 지울 수 있습니다.</div>'
        : (keys && keys.length
          ? '<table class="rules"><thead><tr><th>이름</th><th>키 앞자리</th><th>만든 사람</th><th>만든 날</th><th>마지막으로 쓴 때</th><th></th></tr></thead><tbody>' +
            keys.map((k) => `<tr><td><b>${esc(k.name)}</b></td><td class="mono">${esc(k.prefix)}…</td><td>${esc(k.by || '')}</td><td>${fmtStamp(k.created)}</td><td>${k.last ? fmtStamp(k.last) : '<span class="note">아직 쓰지 않음</span>'}</td><td><button class="btn" data-api="del" data-id="${esc(k.id)}" data-name="${esc(k.name)}">지우기</button></td></tr>`).join('') + '</tbody></table>'
          : '<div class="note">아직 만든 키가 없습니다.</div>') +
          '<div style="margin-top:10px"><button class="btn primary" data-api="new">＋ 새 키 만들기</button></div>') +
      '</div>' +
      // 2) 쓰는 법
      `<div class="panel" style="margin-top:10px"><h2>2. 부르는 방법 <span class="note">요청 머리말에 키를 넣습니다</span></h2>
        <pre class="mono" style="white-space:pre-wrap;word-break:break-all;margin:0;padding:10px;border:1px solid var(--border,#444);border-radius:6px">curl -H "Authorization: Bearer ${fresh ? esc(fresh.key) : 'wk_여기에_키'}" "${esc(base + sample)}"</pre>
        <div class="note" style="margin-top:8px">결과는 JSON 입니다. 시각은 모두 밀리초 단위 숫자(유닉스 시간)이고, 기간은 <span class="mono">from</span> · <span class="mono">to</span> 로 정합니다.${location.protocol === 'http:' ? ' 지금은 암호화(HTTPS)가 꺼져 있어 <b>이 PC 안에서만</b> 부를 수 있습니다. 다른 PC에서 부르려면 수집 서버의 HTTPS 를 켜야 합니다.' : ''}</div></div>` +
      // 3) 주소 목록
      '<div class="panel" style="margin-top:10px"><h2>3. 읽을 수 있는 것 <span class="note">"불러 보기"를 누르면 지금 데이터로 결과 앞부분을 보여 줍니다</span></h2><div style="overflow-x:auto"><table class="rules"><thead><tr><th>무엇을</th><th>주소</th><th></th></tr></thead><tbody>' +
      eps.map(([what, path, desc], i) => `<tr><td style="white-space:nowrap"><b>${esc(what)}</b></td><td><span class="mono" style="word-break:break-all">GET ${esc(path)}</span><div class="note">${esc(desc)}</div>${tried[path] ? `<pre class="mono" style="white-space:pre-wrap;word-break:break-all;max-height:160px;overflow:auto;margin:6px 0 0;padding:8px;border:1px solid var(--border,#444);border-radius:6px">${esc(tried[path])}</pre>` : ''}</td><td><button class="btn" data-api="try" data-i="${i}">불러 보기</button></td></tr>`).join('') +
      '</tbody></table></div></div>';
  }

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('#apiBox [data-api]');
    if (!b) return;
    const act = b.dataset.api;
    if (act === 'copy') {
      const key = fresh && fresh.key;
      let ok = false;
      try { await navigator.clipboard.writeText(key); ok = true; } catch { const r = document.createRange(); r.selectNodeContents($('apiFresh')); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
      $('apiCopied').textContent = ok ? '복사했습니다' : '키를 선택해 두었습니다. Ctrl+C 로 복사하세요';
      return;
    }
    if (act === 'try') {
      const path = endpoints()[Number(b.dataset.i)][1];
      b.disabled = true;
      const r = await fetch(path).catch(() => null);
      const text = r ? await r.text() : '';
      tried[path] = r ? (r.ok ? '' : `(실패 ${r.status}) `) + (text.length > 700 ? text.slice(0, 700) + ` … (전체 ${text.length.toLocaleString()}자)` : text) : '불러오지 못했습니다';
      return render();
    }
    if (!admin()) return;
    if (act === 'new') {
      const name = await askConfirm('어디에서 쓸 키인지 알아볼 수 있게 이름을 붙여 주세요.', { title: '새 API 키', ok: '만들기', input: { label: '이름 (예: 사내 통계, 배포 스크립트)', value: '', max: 40 } });
      if (!name) return;
      const r = await postJson('/api/api-keys', { name });
      if (!r.ok) return tell(r.error || '키를 만들지 못했습니다.');
      fresh = { key: r.key, name };
    } else if (act === 'del') {
      if (!(await askConfirm(`"${b.dataset.name}" 키를 지울까요?\n이 키를 쓰던 프로그램은 바로 데이터를 읽지 못하게 됩니다.`, { title: 'API 키 지우기', ok: '지우기', danger: true }))) return;
      await postJson('/api/api-keys/' + enc(b.dataset.id), {}, 'DELETE');
      if (fresh) fresh = null;
    }
    await load();
    render();
  });

  let on = false;
  setInterval(async () => {
    const now = showing('api');
    if (now && !on) { tried = {}; await load(); render(); }
    if (!now && on) fresh = null; // 화면을 떠나면 방금 만든 키는 더 보여 주지 않는다
    on = now;
  }, 300);
})();
