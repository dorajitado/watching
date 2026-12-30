const $ = (id) => document.getElementById(id);
let setup = false;
(async () => {
  const s = await fetch('/api/auth/state').then((r) => r.json()).catch(() => null);
  if (!s) { $('lead').textContent = '수집 서버에 연결할 수 없습니다.'; return; }
  if (s.user) { location.replace('/'); return; }
  setup = s.setup;
  if (setup && !s.canSetup) { $('lead').textContent = '아직 계정이 없습니다. 처음 설정은 수집 서버가 실행 중인 PC에서만 할 수 있습니다.'; return; }
  $('form').hidden = false;
  if (setup) {
    $('title').textContent = '관리자 계정 만들기';
    $('lead').textContent = '처음 실행입니다. 대시보드에 들어올 관리자 계정을 만드세요.';
    $('pw2Row').hidden = false;
    $('pw').autocomplete = 'new-password';
    $('pw').minLength = 8;
    $('go').textContent = '계정 만들고 시작';
    $('hint').textContent = '비밀번호는 8자 이상입니다. 잊으면 되찾을 방법이 없으니 적어 두세요. 다른 사람의 계정은 들어간 뒤 "사용자" 메뉴에서 만듭니다.';
  } else {
    $('title').textContent = 'Watching 로그인';
    $('lead').textContent = '모니터링 대시보드에 들어가려면 로그인하세요.';
    if (!s.tls && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) $('hint').textContent = '암호화되지 않은 연결입니다.';
  }
  $('name').focus();
})();
$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('msg').textContent = '';
  if (setup && $('pw').value !== $('pw2').value) { $('msg').textContent = '두 비밀번호가 서로 다릅니다.'; return; }
  $('go').disabled = true;
  const r = await fetch(setup ? '/api/auth/setup' : '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: $('name').value.trim(), password: $('pw').value }) }).catch(() => null);
  const d = r ? await r.json().catch(() => ({})) : {};
  if (r && r.ok) { location.replace('/' + location.hash); return; }
  $('go').disabled = false;
  $('msg').textContent = d.error || '수집 서버에 연결할 수 없습니다.';
  $('pw').select();
});
