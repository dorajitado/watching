// 알림 설정: 지표를 직접 골라 만드는 조건 (예: "shop-api 의 초당 처리량이 0 이하로 60초")
// 고를 수 있는 지표의 표는 수집 서버가 준다 (collector/custom-metrics.js).
(function () {
  'use strict';
  const LEVEL = { warning: '주의', serious: '경고', critical: '심각' };
  let list = null, METRICS = null; // null = 아직 받아 오지 못함
  const metricOf = (r) => ((METRICS && METRICS[r.kind]) || []).find((m) => m[0] === r.metric) || [r.metric, r.metric, ''];
  // 받침에 맞는 조사 (괄호 안의 설명은 빼고 본다)
  const josa = (w) => { const c = w.replace(/\s*\([^)]*\)\s*$/, '').slice(-1).charCodeAt(0) - 0xac00; return c >= 0 && c < 11172 ? (c % 28 ? '이' : '가') : '이(가)'; };
  const sentence = (r) => { const m = metricOf(r); return `${r.target ? `<b>${esc(r.target)}</b>` : `모든 ${KIND[r.kind]}`}의 <b>${esc(m[1])}</b>${josa(m[1])} <b>${r.value}${m[2]} ${r.op === '<=' ? '이하' : '이상'}</b>${r.for ? `인 상태가 <b>${r.for >= 60 && r.for % 60 === 0 ? r.for / 60 + '분' : r.for + '초'}</b> 이어지면` : '이면 바로'}`; };
  const msg = (t) => { $('crMsg').textContent = t; };

  function render() {
    $('crForm').hidden = !isAdmin() || !list;
    if (!list) { $('crList').innerHTML = '<div class="note">조건을 불러오지 못했습니다. 잠시 뒤 다시 시도합니다.</div>'; return; }
    $('crList').innerHTML = list.length
      ? `<table><thead><tr><th>이름</th><th>조건</th><th class="fit">등급</th><th class="fit">지금</th><th></th></tr></thead><tbody>${list.map((r) => `<tr><td>${esc(r.name)}</td><td>${sentence(r)}</td><td class="fit">${LEVEL[r.level]}</td><td class="fit">${r.firing && r.firing.length ? `<span class="st critical">✕ 발생 중</span> <span class="note">${r.firing.map(esc).join(', ')}</span>` : '<span class="st ok">✓ 조용함</span>'}</td><td class="fit">${isAdmin() ? `<button class="chip" type="button" data-del="${esc(r.id)}">지우기</button>` : ''}</td></tr>`).join('')}</tbody></table>`
      : '<div class="note">직접 만든 조건이 없습니다. 위 표의 기본 항목으로 부족할 때 아래에서 추가합니다.</div>';
  }
  // 고를 목록을 채운다. 이미 고른 값은 그대로 둔다
  function fillForm() {
    if (!METRICS) return;
    const keep = { kind: $('crKind').value, target: $('crTarget').value, metric: $('crMetric').value };
    $('crKind').innerHTML = Object.keys(METRICS).map((k) => `<option value="${k}">${KIND[k]}</option>`).join('');
    $('crKind').value = METRICS[keep.kind] ? keep.kind : 'server';
    const kind = $('crKind').value, has = (el, v) => [...el.options].some((o) => o.value === v);
    $('crMetric').innerHTML = METRICS[kind].map((m) => `<option value="${m[0]}">${m[1]} (${m[2]})</option>`).join('');
    if (has($('crMetric'), keep.metric)) $('crMetric').value = keep.metric;
    const all = [...D.targets.values()].filter((t) => t.kind === kind).sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    $('crTarget').innerHTML = `<option value="">모든 ${KIND[kind]}</option>` + all.map((t) => `<option value="${esc(t.name)}">${esc(nameOf(t))}${nameOf(t) === t.name ? '' : ` (${esc(t.name)})`}</option>`).join('');
    if (has($('crTarget'), keep.target)) $('crTarget').value = keep.target;
    unit();
  }
  const unit = () => { $('crUnit').textContent = metricOf({ kind: $('crKind').value, metric: $('crMetric').value })[2]; };
  async function load() {
    const d = await fetch('/api/custom-rules').then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!d) return render();
    const first = !METRICS;
    list = d.rules; METRICS = d.metrics;
    if (first) fillForm();
    render();
  }
  async function send(body) {
    const res = await postJson('/api/custom-rules', body);
    if (!res.ok) { msg('✕ ' + (res.error || '저장하지 못했습니다')); return load(), false; }
    msg('');
    list = res.rules;
    render();
    return true;
  }
  $('crKind').addEventListener('change', fillForm);
  $('crMetric').addEventListener('change', unit);
  $('crForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const kind = $('crKind').value, m = metricOf({ kind, metric: $('crMetric').value }), value = Number($('crValue').value);
    if ($('crValue').value === '' || !isFinite(value)) return msg('✕ 기준값을 숫자로 넣어 주세요');
    const rule = { kind, target: $('crTarget').value, metric: m[0], op: $('crOp').value, value, for: Number($('crFor').value) || 0, level: $('crLevel').value, name: $('crName').value.trim() || `${m[1]} ${value}${m[2]} ${$('crOp').value === '<=' ? '이하' : '이상'}` };
    if (await send({ add: rule })) { $('crName').value = ''; $('crValue').value = ''; msg(`✓ "${rule.name}" 조건을 추가했습니다`); }
  });
  $('crList').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-del]'), r = b && list.find((x) => x.id === b.dataset.del);
    if (r && (await askConfirm(`"${r.name}" 조건을 지울까요?`, { title: '조건 지우기', ok: '지우기', danger: true }))) send({ del: r.id, name: r.name });
  });
  document.addEventListener('page', (e) => { if (e.detail === 'alerts') { msg(''); fillForm(); load(); } });
  setInterval(() => { if (showing('alerts')) load(); }, 5000); // "지금" 칸
  // 다른 화면에서 "이 지표로 알림 만들기": 칸을 채워 보여 준다 (추가는 사용자가 누른다)
  window.newRule = async (r, note) => {
    go('alerts', '');
    if (!METRICS) await load();
    if (!METRICS || !isAdmin()) return;
    $('crKind').value = r.kind; fillForm();
    $('crMetric').value = r.metric; $('crTarget').value = r.target || ''; unit();
    $('crOp').value = r.op || '>='; $('crValue').value = r.value; $('crFor').value = r.for == null ? 60 : r.for;
    msg(note || '');
    $('crForm').scrollIntoView({ block: 'center' });
    $('crValue').focus();
  };
})();
