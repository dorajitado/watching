// 프로젝트(고객사 · 팀별 묶음): 프로젝트마다 수집 키가 따로 있고, 그 키로 들어온 대상은 그 프로젝트에 묶인다.
// 왼쪽 목록을 프로젝트로 좁혀 보고, 계정에 "이 프로젝트만" 보게 할 수 있다. 관리는 "사용자" 화면 아래에서 한다.
(() => {
  const admin = () => typeof ME !== 'undefined' && ME && ME.role === 'admin';
  let list = [];
  window.PROJECTS = () => list;
  async function load() {
    const r = await fetch('/api/projects').then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (!r) return;
    list = r.projects;
    render();
    pickBox();
  }
  // 왼쪽 목록 위의 "프로젝트" 고르기 — 프로젝트가 둘 이상일 때만 보인다
  function pickBox() {
    if (list.length < 2 && window.PROJECT) window.PROJECT = '';
    if (window.PROJECT && !list.some((p) => p.id === window.PROJECT)) window.PROJECT = '';
    if (typeof renderSide === 'function') renderSide();
  }
  document.addEventListener('change', (e) => { if (e.target.id === 'projSel') { window.PROJECT = e.target.value; try { localStorage.setItem('watching.project', window.PROJECT); } catch {} e.target.blur(); if (typeof renderSide === 'function') renderSide(); } });
  try { window.PROJECT = localStorage.getItem('watching.project') || ''; } catch { window.PROJECT = ''; }

  function render() {
    const el = document.getElementById('projBox');
    if (!el) return;
    el.hidden = !admin();
    if (!admin()) return;
    const count = (id) => [...D.targets.values()].filter((t) => (t.project || 'default') === id).length;
    el.innerHTML = '<h2>프로젝트 <span class="note">고객사 · 팀별로 대상을 묶습니다. 프로젝트마다 수집 키가 따로 있어, 그 키로 보낸 대상은 그 프로젝트에 속합니다</span></h2>' +
      `<table class="rules"><thead><tr><th>이름</th><th>수집 키</th><th>대상</th><th>만든 날</th><th class="fit"></th></tr></thead><tbody>${list.map((p) => `<tr><td><b>${esc(p.name)}</b>${p.id === 'default' ? ' <span class="note">기본</span>' : ''}</td><td class="mono">${p.id === 'default' ? '<span class="note">"＋ 대상 추가" 화면에 나오는 키</span>' : esc(p.prefix) + '…'}</td><td>${count(p.id)}개</td><td>${p.created ? new Date(p.created).toLocaleDateString('ko-KR') : '–'}</td><td class="fit">${p.id === 'default' ? '' : `<button class="btn" type="button" data-projdel="${esc(p.id)}">지우기</button>`}</td></tr>`).join('')}</tbody></table>` +
      '<div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button class="btn primary" type="button" data-projnew>＋ 프로젝트 추가</button><span class="note">계정에 특정 프로젝트만 보이게 하려면 위 계정 목록의 "바꾸기"에서 고릅니다.</span></div><div id="projKey"></div>';
  }
  document.addEventListener('click', async (e) => {
    if (e.target.closest('[data-projnew]')) {
      const nm = await askConfirm('프로젝트를 추가합니다. 만들면 이 프로젝트 전용 수집 키가 한 번만 표시됩니다.', { title: '프로젝트 추가', ok: '만들기', input: { label: '프로젝트 이름 (예: A 고객사)', value: '', max: 40 } });
      if (!nm) return;
      const r = await postJson('/api/projects', { name: nm });
      if (!r.ok) return tell(r.error || '만들지 못했습니다');
      await load();
      document.getElementById('projKey').innerHTML = `<div class="verdict" style="margin-top:10px"><b>${esc(r.project.name)}</b> 의 수집 키입니다. <b>지금만 볼 수 있으니</b> 복사해 두세요. 이 프로젝트의 서버 · 애플리케이션 에이전트에 <span class="mono">WATCHING_KEY</span> 로 넣습니다.<pre class="code" style="margin-top:8px;user-select:all">${esc(r.key)}</pre></div>`;
      return;
    }
    const d = e.target.closest('[data-projdel]');
    if (d) {
      const p = list.find((x) => x.id === d.dataset.projdel);
      if (!p || !(await askConfirm(`"${p.name}" 프로젝트를 지울까요?\n이 프로젝트의 수집 키는 바로 쓸 수 없게 되어 에이전트의 전송이 거부됩니다. 이미 수집된 대상과 데이터는 남고, 기본 프로젝트로 옮겨집니다.`, { title: '프로젝트 지우기', ok: '지우기', danger: true }))) return;
      const r = await postJson('/api/projects/' + encodeURIComponent(p.id), {}, 'DELETE');
      if (!r.ok) return tell(r.error || '지우지 못했습니다');
      load();
    }
  });
  let shown = false;
  setInterval(() => { const on = showing('users'); if (on && !shown) load(); shown = on; }, 400);
  setTimeout(load, 1500);
})();
