// "수집 서버" 화면의 이중화: 예비 서버를 연결하고, 따라오고 있는지 보고, 자리를 바꾼다.
(() => {
  let V = null, msg = '', busy = false;
  const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${Math.max(0, s)}초` : s < 3600 ? `${Math.round(s / 60)}분` : `${Math.round(s / 3600)}시간`; };
  const btn = (k, name, cls = 'btn') => `<button class="${cls}" type="button" data-ha="${k}"${busy ? ' disabled' : ''}>${name}</button>`;
  const box = (title, url, st) => `<div class="haNode"><b>${title}</b><span class="mono">${esc(url)}</span>${st}</div>`;

  function offHtml() {
    const i = V.invite;
    if (!i) return `<div class="note" style="line-height:1.7">지금은 수집 서버가 한 대라, 멈추면 다시 켤 때까지 모니터링과 알림도 멈춥니다. 컴퓨터를 한 대 더 준비해 예비 서버로 연결해 두면, 이 서버가 멈췄을 때 <b>10~15초 뒤 예비 서버가 이어받습니다.</b> 계정 · 설정 · 기록도 그대로 옮겨져 있습니다.</div>
      <div class="quick" style="margin-top:12px">${btn('invite', '예비 서버 연결하기', 'btn primary')}</div>`;
    const min = Math.max(1, Math.round((i.until - Date.now()) / 60000));
    return `${V.lan ? '' : `<div class="verdict" style="margin-bottom:12px"><span class="st warning">! 먼저 할 일</span> 지금 이 서버는 다른 컴퓨터의 접속을 받지 않습니다. <span class="mono">collector/project.json</span> 에 <span class="mono">"host": "0.0.0.0"</span> 을 넣고 수집 서버를 다시 켜세요.</div>`}
      <ol class="haSteps"><li><b>두 번째 컴퓨터에 프로그램을 복사합니다</b><span class="note">Node.js 22.5 이상을 설치하고, 이 프로그램 폴더를 통째로 복사하세요. <span class="mono">collector/data</span> 폴더와 <span class="mono">collector/project.json</span> 은 빼도 됩니다.</span></li>
      <li><b>복사한 폴더에서 이 명령을 실행합니다</b><div class="code"><pre id="haCmd">${esc(i.cmd)}</pre><button class="btn" type="button" data-ha="copy" aria-label="명령 복사">복사</button></div><span class="note">코드는 한 번만 쓸 수 있고 ${min}분 뒤에 사라집니다.</span></li>
      <li><b>연결되면 이 화면이 저절로 바뀝니다</b><span class="note haWait">예비 서버를 기다리는 중…</span></li></ol>
      <div class="quick">${btn('cancel', '취소')}</div>`;
  }
  function onHtml() {
    const p = V.peer, late = p.t ? ago(p.t) : '';
    const st = !p.t ? '<span class="st warning">! 연결을 기다리는 중</span>' : !p.live ? `<span class="st critical">✕ ${late}째 소식 없음</span>` : p.phase === 'copy' ? `<span class="st warning">기록을 받는 중 ${p.pct}%</span>` : p.phase === 'follow' && p.reach === false ? '<span class="st warning">! 이 서버에서 접속이 안 됨</span>' : p.phase === 'follow' ? '<span class="st ok">✓ 따라오는 중</span>' : '<span class="st warning">연결하는 중</span>';
    const good = p.live && p.phase === 'follow';
    const lead = good && p.reach === false ? `기록은 잘 따라오고 있지만, <b>이 서버에서 ${esc(p.url)} 로 접속이 안 됩니다.</b> 에이전트도 찾아가지 못하면 이어받을 수 없습니다. 예비 서버의 방화벽과 <span class="mono">collector/project.json</span> 의 <span class="mono">"host": "0.0.0.0"</span> 설정을 확인하세요.` : good ? '이 서버가 멈추면 <b>10~15초 뒤 예비 서버가 이어받습니다.</b>' : p.live && p.phase === 'copy' ? '예비 서버가 지금까지의 기록을 받고 있습니다. 다 받으면 이어받을 수 있게 됩니다.' : `<b>지금 이 서버가 멈추면 이어받을 곳이 없습니다.</b> ${esc(p.url)} 이 켜져 있는지 확인하세요.`;
    return `<div class="note" style="line-height:1.7">${lead}</div>
      <div class="haPair">${box('주 서버 (지금 이 서버)', V.me, '<span class="st ok">✓ 받는 중</span>')}<span class="haArrow" aria-hidden="true">→</span>${box('예비 서버', p.url, st)}</div>
      ${p.sameCode ? '' : '<div class="verdict" style="margin-bottom:10px"><span class="st warning">! 버전이 다름</span> 두 서버의 프로그램 버전이 다릅니다. 예비 서버의 프로그램 폴더도 같은 버전으로 바꾸고 다시 켜세요.</div>'}
      <div class="quick">${good ? btn('switch', '예비 서버로 넘기기') : ''}${btn('again', '처음부터 다시 맞추기')}${btn('remove', '이중화 끄기')}</div>
      <details style="margin-top:12px"><summary>어떻게 동작하나요?</summary><div class="note" style="line-height:1.8;margin-top:8px">
        · 에이전트는 두 서버의 주소를 모두 알고 있어서, 주 서버가 답하지 않으면 예비 서버로 보냅니다. 따로 설정하지 않아도 됩니다.<br>
        · 주 서버가 꺼진 동안 에이전트가 다시 켜지는 경우까지 대비하려면 에이전트의 <span class="mono">WATCHING_URL</span> 에 두 주소를 쉼표로 이어 적어 두세요.<br>
        · 예비 서버는 주 서버가 10초 넘게 보이지 않고 <b>에이전트도 찾아왔을 때만</b> 이어받습니다. 두 서버 사이의 선만 끊긴 때에는 넘겨받지 않습니다.<br>
        · 멈췄던 서버가 돌아오면 스스로 예비 서버가 됩니다. 그 서버에만 있던 마지막 1~2초의 기록은 <span class="mono">watching-before-standby.db</span> 파일에 남습니다.<br>
        · 두 서버 사이의 내용은 HTTPS 를 켜지 않아도 암호화됩니다.<br>
        · 웹사이트에 넣은 브라우저 스크립트는 주소가 하나라 저절로 옮겨 가지 않습니다. 앞에 로드밸런서를 두고 <span class="mono">/health?active=1</span> 이 200 인 쪽으로 보내면 함께 이어집니다.</div></details>`;
  }
  function render() {
    const el = $('haBox');
    if (!el || !V) return;
    const open = !!el.querySelector('details[open]');
    el.innerHTML = `<div class="panel"><h2>이중화 <span class="note">수집 서버가 멈춰도 예비 서버가 이어서 받습니다</span></h2>${V.on ? onHtml() : offHtml()}<div class="msg" id="haMsg" role="status">${msg}</div></div>`;
    if (open && el.querySelector('details')) el.querySelector('details').open = true;
  }
  async function load() {
    if (!showing('system')) return;
    const r = await fetch('/api/ha').catch(() => null);
    if (!r || !r.ok) { if (r && $('haBox')) $('haBox').innerHTML = r.status === 404 ? '<div class="panel"><h2>이중화</h2><div class="note">수집 서버를 새 버전으로 다시 켜면 쓸 수 있습니다.</div></div>' : ''; return; }
    const was = V;
    V = await r.json();
    if ($('bkHaNote')) $('bkHaNote').innerHTML = V.on ? '<b>먼저 "이중화 끄기"를 누르고</b> (끄지 않으면 예비 서버의 기록이 우선해, 되살린 기록이 버려집니다) → ' : ''; // 백업 되살리기 안내
    if (was && !was.on && V.on) msg = '<span class="st ok">✓ 예비 서버를 연결했습니다</span>';
    if (busy || (getSelection() + '' && $('haBox').contains(getSelection().anchorNode))) return; // 명령을 끌어서 고르는 중이면 그대로 둔다
    render();
  }
  const ASK = {
    switch: ['예비 서버로 넘길까요?', '남은 기록까지 모두 넘긴 뒤, 예비 서버가 주 서버가 되고 이 서버는 예비 서버가 됩니다. 몇 초 걸리고 기록은 빠지지 않습니다.', '넘기기'],
    again: ['처음부터 다시 맞출까요?', '예비 서버가 지금까지의 기록을 통째로 다시 받습니다. 받는 동안에는 이어받을 수 없습니다. 이 서버의 수집은 멈추지 않습니다.', '다시 맞추기'],
    remove: ['이중화를 끌까요?', '예비 서버가 더 이상 따라오지 않고, 이 서버가 멈춰도 이어받지 않습니다. 이 서버의 기록은 그대로입니다. 다시 쓰려면 새로 연결해야 합니다.', '끄기'],
  };
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ha]');
    if (!b) return;
    const k = b.dataset.ha;
    if (k === 'copy') { try { await navigator.clipboard.writeText($('haCmd').textContent); b.textContent = '복사됨'; } catch { getSelection().selectAllChildren($('haCmd')); b.textContent = 'Ctrl+C'; } return void setTimeout(() => { b.textContent = '복사'; }, 1500); }
    if (ASK[k] && !(await askConfirm(`${ASK[k][0]}\n\n${ASK[k][1]}`, { ok: ASK[k][2] }))) return;
    busy = true; msg = k === 'switch' ? '넘기는 중…' : ''; render();
    const r = await postJson('/api/ha', { do: k });
    busy = false;
    if (k === 'switch' && r.ok && r.url) { V = null; $('haBox').innerHTML = `<div class="panel"><h2>이중화</h2><div class="verdict"><span class="st ok">✓ 넘겼습니다</span> 이제 <a href="${esc(r.url)}">${esc(r.url)}</a> 가 주 서버입니다. 화면도 그쪽에서 보세요.</div></div>`; return; }
    msg = r.error ? `<span class="st critical">✕ ${esc(r.error)}</span>` : k === 'remove' ? '<span class="st ok">✓ 껐습니다</span>' : k === 'again' ? '<span class="st ok">✓ 처음부터 다시 맞춥니다</span>' : '';
    if (r.error) await load(); else V = r;
    render();
  });
  let on = false;
  setInterval(() => { const now = showing('system'); if (now && !on) { msg = ''; load(); } on = now; }, 300);
  setInterval(() => { if (V) load(); }, 3000);
})();
