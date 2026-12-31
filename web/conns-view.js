// 서버 > 연결: 이 서버가 지금 누구와 TCP 연결을 맺고 있는지 (누구를 부르고, 누가 부르는지) 보여 준다.
// 에이전트가 10초쯤마다 보내는 "맺어져 있는 연결"을 상대 · 포트별로 묶은 것이다. 통신량과 지연 시간은 재지 않는다.
(() => {
  'use strict';
  let data = null, key = '', loading = false, lastAt = 0;

  const peer = (r) => (r.self ? '<span class="note" style="white-space:nowrap">이 서버 안에서</span>'
    : r.server ? `<a href="#" data-go-server="${esc(r.server)}"><b>${esc(r.server)}</b></a> <span class="note mono">${esc(r.ip)}</span>`
    : `<span class="mono">${esc(r.ip)}</span>`);
  const port = (r) => `<span class="mono">${r.port}</span>${r.svc ? ` <span class="note">${esc(r.svc)}</span>` : ''}`;

  function table(rows, dir) {
    if (!rows.length) return `<div class="empty">${dir === 'out' ? '지금 이 서버가 걸어 둔 연결이 없습니다.' : '지금 이 서버로 들어와 있는 연결이 없습니다.'}</div>`;
    const max = Math.max(...rows.map((r) => r.n));
    return `<div style="overflow-x:auto"><table><thead><tr><th>${dir === 'out' ? '부르는 곳' : '부르는 쪽'}</th><th class="fit">${dir === 'out' ? '상대의 포트' : '받는 포트'}</th><th>${dir === 'out' ? '부르는 프로그램' : '받는 프로그램'}</th><th style="width:30%">연결 수</th></tr></thead><tbody>` +
      rows.slice(0, 60).map((r) => `<tr><td>${peer(r)}</td><td class="fit">${port(r)}</td><td>${r.prog ? `<a href="#" data-procq="${esc(r.prog)}">${esc(r.prog)}</a>` : '<span class="note">알 수 없음</span>'}</td><td><div style="display:flex;align-items:center;gap:8px"><div class="stack" style="flex:1;display:flex;height:8px;border-radius:4px;overflow:hidden;background:var(--surface-2)"><i style="width:${Math.max(2, (r.n / max) * 100).toFixed(1)}%;background:var(--blue)"></i></div><b style="min-width:28px;text-align:right">${r.n}</b></div></td></tr>`).join('') +
      `</tbody></table></div>${rows.length > 60 ? `<div class="note" style="margin-top:6px">연결이 많은 순으로 60곳만 보여 줍니다 (전체 ${rows.length}곳).</div>` : ''}`;
  }

  function render() {
    const el = $('connsBox');
    if (!el) return;
    if (!data) { el.innerHTML = '<div class="empty">불러오는 중…</div>'; return; }
    if (!data.known) {
      el.innerHTML = '<div class="verdict">이 서버의 연결 정보가 아직 들어오지 않았습니다.</div><div class="panel" style="margin-top:10px"><div class="note" style="line-height:1.7">서버 에이전트가 프로세스 목록과 함께 10초쯤마다 보냅니다. 1분이 지나도 비어 있으면 이 기능이 들어가기 전의 에이전트이니, 서버에서 설치 명령을 다시 실행해 새 파일로 바꾸세요.</div></div>';
      return;
    }
    const sum = (rows) => rows.reduce((a, r) => a + r.n, 0);
    const places = (rows) => new Set(rows.map((r) => (r.self ? 'self' : r.ip))).size;
    const busiest = [...data.out, ...data.in].sort((a, b) => b.n - a.n)[0];
    el.innerHTML =
      `<div class="verdict">` + (data.out.length ? `이 서버는 지금 <b>${places(data.out)}곳</b>을 부르고 있습니다(연결 ${sum(data.out)}개).` : '이 서버가 지금 부르는 곳은 없습니다.') + (data.in.length ? ` <b>${places(data.in)}곳</b>이 이 서버에 접속해 있습니다(연결 ${sum(data.in)}개).` : ' 이 서버로 들어와 있는 연결은 없습니다.') +
      (busiest ? ` 연결이 가장 많은 곳은 ${busiest.self ? '이 서버 안' : esc(busiest.server || busiest.ip)} 의 <span class="mono">${busiest.port}</span>${busiest.svc ? ' (' + esc(busiest.svc) + ')' : ''} 포트로 <b>${busiest.n}개</b>입니다.` : '') +
      ` <span class="note">${fmtTime(data.t)} 기준</span></div>` +
      window.serverMore.states(data.states) +
      `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,380px),1fr));gap:10px;margin-top:10px">
        <div class="panel"><h2>이 서버가 부르는 곳 <span class="note">나가는 연결 · DB, 다른 서버, 외부 서비스</span></h2>${table(data.out, 'out')}</div>
        <div class="panel"><h2>이 서버를 부르는 곳 <span class="note">들어온 연결 · 이 서버의 포트로 접속한 쪽</span></h2>${table(data.in, 'in')}</div>
      </div>
      <div class="note" style="margin-top:8px">지금 맺어져 있는 TCP 연결을 센 것입니다. 연결이 평소보다 갑자기 많으면 상대가 느려져 연결이 쌓이는 중일 수 있습니다. 통신량 · 지연 시간은 보여 주지 않습니다. 상대 주소가 모니터링 중인 서버면 이름으로 표시하고, 누르면 그 서버로 갑니다.</div>`;
  }

  async function load() {
    if (!showing('server-conns') || loading) return;
    const k = cur.name;
    if (k === key && Date.now() - lastAt < 5000) return;
    if (k !== key) { data = null; key = k; render(); }
    loading = true;
    const r = await fetch(`/api/server/${encodeURIComponent(k)}/conns`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    loading = false;
    lastAt = Date.now();
    if (!r || k !== cur.name) return;
    const same = data && JSON.stringify(data) === JSON.stringify(r);
    data = r;
    if (!same) render();
  }

  document.addEventListener('click', (e) => {
    const a = e.target.closest('#connsBox [data-go-server]');
    if (!a) return;
    e.preventDefault();
    go('server', a.dataset.goServer, 'conns');
  });
  setInterval(load, 500);
})();
