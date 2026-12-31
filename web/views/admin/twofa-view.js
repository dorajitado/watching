// 내 계정의 2단계 인증: 켜기(QR 코드 → 번호 확인 → 복구 코드) · 끄기 · 복구 코드 새로 받기
(() => {
  const box = $('twofaBox');
  let step = '', got = null; // step: '' | 'scan' | 'codes' | 'off' | 'new'
  const field = (id, label, attr) => `<label style="flex:1;min-width:160px">${label}<input class="inp" id="${id}" ${attr}></label>`;
  const pwField = () => field('tfPw', '지금 비밀번호', 'type="password" autocomplete="current-password" required');
  const codeField = (label) => field('tfCode', label, 'autocomplete="one-time-code" maxlength="20" required');
  const button = (text, cls = 'primary') => `<button class="btn ${cls}" type="submit">${text}</button>`;
  // 인증 앱이 읽도록 어두운 화면에서도 흰 바탕에 검은 칸으로 그린다
  const draw = (rows) => { const n = rows.length + 8; return `<svg viewBox="0 0 ${n} ${n}" width="200" height="200" role="img" aria-label="인증 앱으로 찍을 QR 코드" shape-rendering="crispEdges" style="background:#fff;border-radius:6px;flex:none"><path fill="#000" d="${rows.map((r, y) => [...r].map((v, x) => (v === '1' ? `M${x + 4} ${y + 4}h1v1h-1z` : '')).join('')).join('')}"/></svg>`; };

  function render() {
    if (!ME) return;
    const on = ME.twofa;
    const head = `<h2>내 2단계 인증 ${on ? '<span class="st ok">✓ 켜짐</span>' : '<span class="note">꺼짐</span>'} <span class="note">비밀번호가 새어 나가도 휴대폰 없이는 들어올 수 없습니다</span></h2>`;
    let body;
    if (step === 'scan') body = `<div style="display:flex;gap:18px;flex-wrap:wrap;align-items:flex-start">${draw(got.qr)}<div style="flex:1;min-width:240px"><p style="margin:0 0 8px"><b>1.</b> 휴대폰의 인증 앱(Google Authenticator, Microsoft Authenticator 등)으로 QR 코드를 찍습니다.</p><p class="note" style="margin:0 0 12px">찍을 수 없으면 이 열쇠를 직접 넣으세요: <span class="mono" style="user-select:all;overflow-wrap:anywhere">${esc(got.secret.match(/.{4}/g).join(' '))}</span></p><p style="margin:0 0 8px"><b>2.</b> 앱에 나온 6자리 번호를 넣습니다.</p><form class="search" autocomplete="off">${codeField('인증 번호')}${button('켜기')}<button class="btn" type="button" data-tf="">취소</button></form></div></div>`;
    else if (step === 'codes') body = `<p style="margin:0 0 8px"><b>복구 코드를 지금 적어 두세요.</b> 휴대폰을 잃었을 때 인증 번호 대신 하나씩, 한 번만 쓸 수 있습니다. 이 화면을 닫으면 다시 볼 수 없습니다.</p><div class="mono" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:6px;user-select:all;margin-bottom:12px">${got.codes.map((c) => `<span>${esc(c)}</span>`).join('')}</div><button class="btn primary" type="button" data-tf="">적어 두었습니다</button>`;
    else if (on) body = step ? `<form class="search" autocomplete="off">${pwField()}${codeField('인증 번호 또는 복구 코드')}${button(step === 'off' ? '2단계 인증 끄기' : '복구 코드 새로 받기')}<button class="btn" type="button" data-tf="">취소</button></form>` : '<button class="btn" type="button" data-tf="new">복구 코드 새로 받기</button> <button class="btn" type="button" data-tf="off">끄기</button>';
    else body = `<form class="search" autocomplete="off">${pwField()}${button('2단계 인증 켜기')}</form>`;
    box.innerHTML = head + body + '<div class="msg" id="tfMsg" role="alert" style="margin:8px 0 0"></div>';
  }
  const show = (s, data) => { step = s; got = data || null; render(); const i = box.querySelector('input'); if (i && s) i.focus(); };
  box.addEventListener('click', (e) => { const b = e.target.closest('[data-tf]'); if (b) show(b.dataset.tf); });
  box.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = (id) => ($(id) ? $(id).value : undefined);
    const op = step === 'scan' ? 'on' : step === 'off' ? 'off' : step === 'new' ? 'codes' : 'start';
    const r = await postJson('/api/auth/2fa/' + op, { current: val('tfPw'), code: val('tfCode') });
    if (!r.ok) return say('tfMsg', false, r.error || '바꾸지 못했습니다');
    if (op === 'start') return show('scan', r);
    ME.twofa = op !== 'off';
    show(op === 'off' ? '' : 'codes', r);
    if (op === 'off') say('tfMsg', true, '2단계 인증을 껐습니다');
    if (isAdmin()) loadUsers();
  });
  window.renderTwofa = () => { if (!step) render(); };
  render();
})();
