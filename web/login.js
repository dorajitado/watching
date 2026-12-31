const $ = (id) => document.getElementById(id);
let setup = false;
let need = []; // 비밀번호가 맞은 다음에 더 넣어야 하는 것: next(새 비밀번호) · code(인증 번호)
(async () => {
  const s = await fetch('/api/auth/state').then((r) => r.json()).catch(() => null);
  if (!s) { $('lead').textContent = '수집 서버에 연결할 수 없습니다.'; return; }
  if (s.user) { location.replace('/'); return; }
  setup = s.setup;
  $('form').hidden = false;
  if (setup) {
    $('title').textContent = '관리자 계정 만들기';
    $('lead').textContent = '처음 실행입니다. 대시보드에 들어올 관리자 계정을 만드세요.';
    $('pw2Row').hidden = false;
    if (!s.canSetup) {
      $('setupRow').hidden = false;
      $('setup').required = true;
      $('lead').textContent = '처음 실행입니다. 수집 서버를 켤 때 로그에 나온 설정 코드를 넣고, 관리자 계정을 만드세요.';
    }
    $('pw').autocomplete = 'new-password';
    $('pw').minLength = 8;
    $('go').textContent = '계정 만들고 시작';
    $('hint').textContent = '비밀번호는 8자 이상입니다. 다른 사람의 계정은 들어간 뒤 "사용자" 메뉴에서 만듭니다.';
  } else {
    $('title').textContent = 'Watching 로그인';
    $('lead').textContent = '모니터링 대시보드에 들어가려면 로그인하세요.';
    if (!s.tls && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) $('hint').textContent = '암호화되지 않은 연결입니다. ';
    $('hint').append('비밀번호를 잊었으면 다른 관리자에게 임시 비밀번호를 받으세요. 관리자가 혼자라면 수집 서버에서 node collector/reset-password.js 를 실행합니다.');
  }
  $('name').focus();
})();
$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('msg').textContent = '';
  if (setup && $('pw').value !== $('pw2').value) { $('msg').textContent = '두 비밀번호가 서로 다릅니다.'; return; }
  if (need.includes('next') && $('next').value !== $('next2').value) { $('msg').textContent = '새 비밀번호 두 개가 서로 다릅니다.'; return; }
  $('go').disabled = true;
  const r = await fetch(setup ? '/api/auth/setup' : '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: $('name').value.trim(), password: $('pw').value, setup: $('setup').value || undefined, next: $('next').value || undefined, code: $('code').value.trim() || undefined }) }).catch(() => null);
  const d = r ? await r.json().catch(() => ({})) : {};
  if (r && r.ok) { location.replace('/' + location.hash); return; }
  $('go').disabled = false;
  if (d.need) {
    const first = !need.length;
    ask(d.need);
    $('msg').textContent = d.error || '';
    if (!first && d.error) $(r.status === 400 ? 'next' : 'code').select();
    return;
  }
  if (need.length && r && r.status === 401) ask([]); // 그 사이 비밀번호가 바뀌었다: 처음부터 다시
  $('msg').textContent = d.error || '수집 서버에 연결할 수 없습니다.';
  $('pw').select();
});
// 비밀번호 다음 단계의 칸을 연다. 이름과 비밀번호는 그대로 두고 함께 다시 보낸다.
function ask(list) {
  need = list;
  const next = need.includes('next'), code = need.includes('code');
  $('nextRow').hidden = $('next2Row').hidden = !next;
  $('codeRow').hidden = !code;
  $('name').readOnly = $('pw').readOnly = need.length > 0;
  $('next').required = $('next2').required = next;
  $('code').required = code;
  if (!need.length) { $('code').value = $('next').value = $('next2').value = ''; return; }
  $('lead').textContent = next ? '임시 비밀번호로 들어왔습니다. 앞으로 쓸 비밀번호를 정하세요.' : '인증 앱에 보이는 번호를 넣으세요.';
  $('go').textContent = next ? '비밀번호 바꾸고 로그인' : '확인';
  $('hint').textContent = code ? '휴대폰이 없으면 복구 코드를 넣으세요. 복구 코드도 없으면 다른 관리자에게 2단계 인증을 꺼 달라고 하세요. 관리자가 혼자라면 수집 서버에서 node collector/reset-password.js 를 실행합니다.' : '';
  $(next ? 'next' : 'code').focus();
}
