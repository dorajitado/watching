// 관리 → 에이전트: 무엇이 어디에 붙어 있고, 버전이 최신인지
(() => {
  'use strict';
  let L = [], only = '', q = '';
  const KIND = { server: '서버', app: '애플리케이션', db: '데이터베이스', net: '네트워크 장비' };
  const HOW = {
    server: '그 서버에서 등록 명령을 한 번 더 실행하면 새 파일로 바뀌고 저절로 다시 켜집니다. 설정은 그대로 남습니다.',
    node: '등록 명령을 한 번 더 실행해 파일을 새로 받은 뒤, 애플리케이션을 다시 켜면 바뀝니다.',
    java: '등록 명령을 한 번 더 실행해 watching-agent.jar 를 새로 받은 뒤, 애플리케이션을 다시 켜면 바뀝니다.',
    python: '등록 명령을 한 번 더 실행해 watching_agent.py 를 새로 받은 뒤, 애플리케이션을 다시 켜면 바뀝니다.',
    db: '등록 명령을 한 번 더 실행하면 새 파일로 바뀝니다.', net: '등록 명령을 한 번 더 실행하면 새 파일로 바뀝니다.',
  };
  const STATE = { latest: ['ok', '✓ 최신'], old: ['warning', '! 옛 버전'], unknown: ['idle', '버전 모름'], other: ['idle', '다른 도구'] };
  async function load() {
    if (!showing('agents')) return;
    const r = await fetch('/api/agents').then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (!r || !showing('agents')) return;
    L = r.agents; render();
  }
  const stateOf = (a) => (!a.live ? 'down' : a.state);
  function render() {
    const el = $('agentsBox');
    if (!el) return;
    if (!el.firstChild) {
      el.innerHTML = '<div class="lead agLead"></div><div class="panel"><div class="quick" style="margin-bottom:8px"><input class="inp agQ" placeholder="이름 · 서버 · 버전" aria-label="에이전트 찾기" style="min-width:200px"><span class="agF quick" role="group" aria-label="거르기"></span></div><div class="agT"></div></div><div class="agHow"></div>';
      el.querySelector('.agQ').addEventListener('input', (e) => { q = e.target.value.trim().toLowerCase(); render(); });
    }
    const n = (s) => L.filter((a) => stateOf(a) === s).length, old = L.filter((a) => a.live && a.state === 'old'), down = n('down');
    el.querySelector('.agLead').innerHTML = !L.length ? '아직 붙은 에이전트가 없습니다.'
      : old.length ? `<span class="st warning">! 옛 버전</span> 에이전트 ${L.length}개 중 <b>${old.length}개</b>가 이 수집 서버보다 옛 버전입니다. 새로 생긴 값(요청 정보, 프로세스 상세 등)이 비어 보일 수 있습니다.`
      : `<span class="st ok">✓ 최신</span> 지금 보내고 있는 에이전트가 모두 최신입니다${n('unknown') ? ` (버전을 알 수 없는 것 ${n('unknown')}개 제외)` : ''}.${down ? ` 연결이 끊긴 것이 ${down}개 있습니다.` : ''}`;
    el.querySelector('.agF').innerHTML = [['', '전체', L.length], ['old', '옛 버전', old.length], ['down', '끊김', down], ['unknown', '버전 모름', n('unknown')]].map(([k, t, c]) => `<button class="chip" type="button" data-agf="${k}" aria-pressed="${only === k}">${t} ${c}</button>`).join('');
    const rows = L.filter((a) => (!only || stateOf(a) === only) && (!q || [a.name, nameOf(a), a.host, a.v, a.rt, a.inst].join(' ').toLowerCase().includes(q)))
      .sort((a, b) => (stateOf(b) === 'old') - (stateOf(a) === 'old') || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    el.querySelector('.agT').innerHTML = !rows.length ? '<div class="empty">조건에 맞는 에이전트가 없습니다</div>'
      : `<table class="rules"><thead><tr><th>대상</th><th class="fit">종류</th><th>돌고 있는 서버</th><th>실행 환경</th><th class="fit">버전</th><th class="fit">상태</th><th class="fit">마지막 소식</th></tr></thead><tbody>${rows.map((a) => { const s = STATE[a.state] || STATE.unknown; return `<tr><td data-l="대상"><button class="lnk" data-aggo="${esc(a.kind)}/${esc(a.name)}">${esc(nameOf(a))}</button>${a.inst ? `<div class="note mono">${esc(a.inst)}</div>` : ''}</td><td class="fit" data-l="종류">${KIND[a.kind] || a.kind}</td><td data-l="서버">${esc(a.host || '–')}</td><td data-l="환경">${esc(a.rt || '–')}</td><td class="fit mono" data-l="버전">${esc(a.v || '–')}</td><td class="fit" data-l="상태"><span class="st ${s[0]}">${s[1]}</span>${a.auto ? ' <span class="note">저절로 바뀜</span>' : ''}</td><td class="fit" data-l="소식">${a.live ? '<span class="st ok">● 보내는 중</span>' : `<span class="st critical">✕ ${agoText(a.last)}</span>`}</td></tr>`; }).join('')}</tbody></table>`;
    const kinds = [...new Set(old.map((a) => a.set))];
    el.querySelector('.agHow').innerHTML = kinds.length ? `<div class="panel" style="margin-top:10px"><h2>최신으로 바꾸는 방법</h2>${kinds.map((k) => `<p style="margin:6px 0"><b>${{ server: '서버', node: 'Node.js', java: 'Java', python: 'Python', db: 'DB', net: '네트워크 장비' }[k] || k}</b> ${HOW[k] || ''}</p>`).join('')}<button class="btn" data-agadd="1" style="margin-top:6px">등록 명령 보기</button></div>` : '';
  }
  const agoText = (t) => { const s = (Date.now() - t) / 1000; return s < 3600 ? `${Math.max(1, Math.round(s / 60))}분 전` : s < 86400 ? `${Math.round(s / 3600)}시간 전` : `${Math.round(s / 86400)}일 전`; };
  document.addEventListener('click', (e) => {
    const f = e.target.closest('[data-agf]'), g = e.target.closest('[data-aggo]');
    if (f) { only = f.dataset.agf; render(); }
    if (g) { const i = g.dataset.aggo.indexOf('/'); go(g.dataset.aggo.slice(0, i), g.dataset.aggo.slice(i + 1)); }
    if (e.target.closest('[data-agadd]')) go('add', '');
  });
  document.addEventListener('page', (e) => { if (e.detail === 'agents') load(); });
  setInterval(load, 10000);
})();
