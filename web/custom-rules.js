// 알림 설정: 지표를 직접 골라 만드는 조건 (예: "shop-api 의 초당 처리량이 0 이하로 60초")
(function () {
  'use strict';
  const METRICS = {
    server: [['cpu', 'CPU 사용률', '%'], ['mem', '메모리 사용률', '%'], ['disk', '디스크 사용률 (가장 많이 찬 것)', '%'], ['ioUtil', '디스크가 바쁜 정도', '%'], ['inode', '파일 개수 한도(inode) 사용률', '%'], ['rx', '네트워크 수신', 'KB/s'], ['tx', '네트워크 송신', 'KB/s'], ['procs', '실행 중인 프로그램 수', '개'], ['gpu', 'GPU 사용률', '%'], ['gpuTemp', 'GPU 온도', '℃']],
    app: [['tps', '초당 처리량', '건/초'], ['avg', '평균 응답시간', 'ms'], ['errRate', '에러율', '%'], ['errs', '실패한 요청 수 (최근 10초)', '건'], ['active', '처리 중인 요청', '건'], ['heapMb', '힙 메모리 사용량', 'MB'], ['heapPct', '힙 메모리 사용률', '%'], ['lag', '이벤트 루프 지연 (Node.js)', 'ms'], ['gcMs', 'GC 에 쓴 시간', 'ms/초'], ['threads', '스레드 수 (Java)', '개'], ['poolUse', 'DB 커넥션 풀 사용률', '%'], ['poolWait', 'DB 커넥션 대기 시간', 'ms']],
  };
  const LEVEL = { warning: '주의', serious: '경고', critical: '심각' };
  const KINDS = { server: '서버', app: '애플리케이션' };
  const metricOf = (r) => (METRICS[r.kind] || []).find((m) => m[0] === r.metric) || [r.metric, r.metric, ''];
  let list = [];
  const admin = () => typeof ME !== 'undefined' && ME && ME.role === 'admin';
  const sentence = (r) => { const m = metricOf(r); return `${r.target ? `<b>${esc(r.target)}</b>` : `모든 ${KINDS[r.kind]}`}의 <b>${m[1]}</b>이(가) <b>${r.value}${m[2]} ${r.op === '<=' ? '이하' : '이상'}</b>${r.for ? `인 상태가 <b>${r.for}초</b> 이어지면` : '이면 바로'}`; };

  function render() {
    $('crList').innerHTML = list.length
      ? `<table><thead><tr><th>이름</th><th>조건</th><th class="fit">등급</th><th class="fit">지금</th><th></th></tr></thead><tbody>${list.map((r) => `<tr><td>${esc(r.name)}</td><td>${sentence(r)}</td><td class="fit">${LEVEL[r.level]}</td><td class="fit">${r.firing && r.firing.length ? `<span class="st critical">✕ 발생 중</span> <span class="note">${r.firing.map(esc).join(', ')}</span>` : '<span class="st ok">✓ 조용함</span>'}</td><td class="fit">${admin() ? `<button class="chip" type="button" data-del="${esc(r.id)}">지우기</button>` : ''}</td></tr>`).join('')}</tbody></table>`
      : '<div class="note">직접 만든 조건이 없습니다. 위 표의 기본 항목으로 부족할 때 아래에서 추가합니다.</div>';
    $('crForm').hidden = !admin();
  }
  function fillForm() {
    const kind = $('crKind').value;
    $('crMetric').innerHTML = METRICS[kind].map((m) => `<option value="${m[0]}">${m[1]} (${m[2]})</option>`).join('');
    const names = [...D.targets.values()].filter((t) => t.kind === kind).map((t) => t.name).sort();
    $('crTarget').innerHTML = `<option value="">모든 ${KINDS[kind]}</option>` + names.map((n) => `<option>${esc(n)}</option>`).join('');
  }
  async function load() {
    const d = await fetch('/api/custom-rules').then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!d) return;
    list = d.rules;
    render();
  }
  const save = async (next) => {
    const res = await postJson('/api/custom-rules', { rules: next });
    if (!res.ok) { $('crMsg').textContent = '✕ ' + (res.error || '저장하지 못했습니다'); return false; }
    $('crMsg').textContent = '';
    await load();
    return true;
  };
  $('crKind').addEventListener('change', fillForm);
  $('crForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const m = METRICS[$('crKind').value].find((x) => x[0] === $('crMetric').value);
    const value = Number($('crValue').value);
    if ($('crValue').value === '' || !isFinite(value)) { $('crMsg').textContent = '✕ 기준값을 숫자로 넣어 주세요'; return; }
    const rule = { kind: $('crKind').value, target: $('crTarget').value, metric: m[0], op: $('crOp').value, value, for: Number($('crFor').value) || 0, level: $('crLevel').value, name: $('crName').value.trim() || `${m[1]} ${value}${m[2]} ${$('crOp').value === '<=' ? '이하' : '이상'}` };
    if (await save([...list, rule])) { $('crName').value = ''; $('crValue').value = ''; }
  });
  $('crList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-del]');
    if (b) save(list.filter((r) => r.id !== b.dataset.del));
  });
  let shown = false;
  setInterval(() => {
    const on = showing('alerts');
    if (on && !shown) { fillForm(); load(); }
    else if (on && !document.activeElement.closest('#crForm')) load();
    shown = on;
  }, 3000);
})();
