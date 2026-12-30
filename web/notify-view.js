// 이 브라우저에서 알림 받기: 대시보드를 열어 둔 PC · 휴대폰에 경고 · 심각 알림을 운영체제 알림으로 띄운다.
// 화면이 열려 있는 동안만 동작한다 (닫혀 있을 때도 받으려면 메일 · 웹훅 전송을 쓴다).
(() => {
  const KEY = 'watching.notify';
  const can = () => 'Notification' in window;
  const on = () => can() && Notification.permission === 'granted' && localStorage.getItem(KEY) === '1';
  function box() {
    const page = document.querySelector('section[data-page="alerts"]');
    if (!page || document.getElementById('bnBox')) return;
    const el = document.createElement('div');
    el.className = 'panel'; el.id = 'bnBox'; el.style.marginTop = '10px';
    page.appendChild(el);
    render();
  }
  function render() {
    const el = document.getElementById('bnBox');
    if (!el) return;
    const state = !can() ? '이 브라우저는 알림을 지원하지 않습니다.' : Notification.permission === 'denied' ? '브라우저에서 이 사이트의 알림이 차단되어 있습니다. 주소창 왼쪽의 사이트 설정에서 알림을 허용한 뒤 다시 눌러 주세요.' : on() ? '✓ 켜져 있습니다. 경고 · 심각 알림이 생기면 이 기기에 알림이 뜹니다.' : '꺼져 있습니다.';
    el.innerHTML = `<h2>이 브라우저에서 알림 받기 <span class="note">대시보드를 열어 둔 PC · 휴대폰에 알림을 띄웁니다. 계정이 아니라 이 브라우저에만 적용됩니다</span></h2>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button class="btn ${on() ? '' : 'primary'}" type="button" id="bnToggle" ${can() ? '' : 'disabled'}>${on() ? '끄기' : '켜기'}</button>${on() ? '<button class="btn" type="button" id="bnTest">시험 알림 띄우기</button>' : ''}<span class="note">${state}</span></div>
      <div class="note" style="margin-top:8px">화면이 닫혀 있을 때는 오지 않습니다. 그때도 받으려면 위의 메일 · 웹훅 전송을 켜세요. 휴대폰에서는 브라우저 메뉴의 "홈 화면에 추가"로 앱처럼 열 수 있습니다.</div>`;
  }
  const show = (title, body, tag) => { try { const n = new Notification(title, { body, tag, icon: '/icon.svg' }); n.onclick = () => { window.focus(); n.close(); }; } catch {} };
  document.addEventListener('click', async (e) => {
    if (e.target.id === 'bnToggle') {
      if (on()) localStorage.setItem(KEY, '0');
      else { const p = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission(); if (p === 'granted') localStorage.setItem(KEY, '1'); }
      render();
    }
    if (e.target.id === 'bnTest') show('Watching 시험 알림', '알림이 이렇게 뜹니다.', 'watching-test');
  });
  // 실시간 알림 → 운영체제 알림 (정상으로 돌아온 것은 띄우지 않는다)
  window.watchingNotify = (ev) => { if (!on() || !ev || !['critical', 'serious', 'warning'].includes(ev.level)) return; const t = ev.target ? `${ev.target.name} · ` : ''; show(`${ev.level === 'critical' ? '심각' : '경고'} · ${t}${ev.title}`, ev.detail || '', 'watching-' + ev.id); };
  setInterval(box, 1000);
})();
