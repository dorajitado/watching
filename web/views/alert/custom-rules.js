// 알림 설정: 지표를 직접 골라 만드는 조건 (예: "shop-api 의 초당 처리량이 0 이하로 60초")
// 고를 수 있는 지표의 표는 수집 서버가 준다 (collector/alert/custom-metrics.js).
(function () {
  'use strict';
  const LEVEL = { warning: '주의', serious: '경고', critical: '심각' };
  let list = null, METRICS = null; // null = 아직 받아 오지 못함
  const metricOf = (r) => ((METRICS && METRICS[r.kind]) || []).find((m) => m[0] === r.metric) || [r.metric, r.metric, ''];
  // 받침에 맞는 조사 (괄호 안의 설명은 빼고 본다)
  const josa = (w) => { const c = w.replace(/\s*\([^)]*\)\s*$/, '').slice(-1).charCodeAt(0) - 0xac00; return c >= 0 && c < 11172 ? (c % 28 ? '이' : '가') : '이(가)'; };
  const secs = (n) => (n >= 60 && n % 60 === 0 ? n / 60 + '분' : n + '초');
  const part = (r, x) => { const m = metricOf({ kind: r.kind, metric: x.metric }); return `<b>${esc(m[1])}</b>${josa(m[1])} <b>${x.value}${m[2]} ${x.op === '<=' ? '이하' : '이상'}</b>`; };
  const whose = (r) => (!r.target ? `모든 ${KIND[r.kind]}` : r.target.startsWith('group:') ? `<b>${esc(r.target.slice(6))}</b> 묶음의 ${KIND[r.kind]}` : `<b>${esc(nameOf({ kind: r.kind, name: r.target }))}</b>${r.svc ? ` 의 기능 <b class="mono">${esc(r.svc)}</b>` : ''}`);
  const sentence = (r) => `${whose(r)}의 ${[r, ...(r.and || [])].map((x) => part(r, x)).join(r.join === 'or' ? ' <b>또는</b> ' : ' <b>그리고</b> ')}${r.for ? `인 상태가 <b>${secs(r.for)}</b> 이어지` : '이'}${r.times ? `는 일이 <b>${r.within}분 동안 ${r.times}번</b> 있으면` : r.for ? '면' : '면 바로'}`;
  let editing = null; // 고치고 있는 조건의 번호
  let ands = []; // 더한 조건들
  const msg = (t) => { $('crMsg').textContent = t; };

  function render() {
    $('crForm').hidden = !isAdmin() || !list;
    if (!list) { $('crList').innerHTML = '<div class="note">조건을 불러오지 못했습니다. 잠시 뒤 다시 시도합니다.</div>'; return; }
    $('crList').innerHTML = list.length
      ? `<div class="mstack" style="overflow-x:auto"><table class="crT"><thead><tr><th style="width:18%">이름</th><th>조건</th><th class="fit">등급</th><th style="width:20%">지금</th><th class="fit"></th></tr></thead><tbody>${list.map((r) => `<tr${r.on === false ? ' style="opacity:.6"' : ''}><td class="incW">${esc(r.name)}</td><td class="incW">${sentence(r)}</td><td class="fit">${LEVEL[r.level]}</td><td class="incW">${r.on === false ? '<span class="note">꺼 둠</span>' : r.firing && r.firing.length ? `<span class="st critical">✕ 발생 중</span> <span class="note">${r.firing.map(esc).join(', ')}</span>` : '<span class="st ok">✓ 조용함</span>'}</td><td class="fit">${isAdmin() ? `<button class="chip" type="button" data-cr="edit" data-id="${esc(r.id)}">고치기</button> <button class="chip" type="button" data-cr="copy" data-id="${esc(r.id)}">복사</button> <button class="chip" type="button" data-cr="on" data-id="${esc(r.id)}">${r.on === false ? '켜기' : '끄기'}</button> <button class="chip" type="button" data-cr="del" data-id="${esc(r.id)}">지우기</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`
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
    const groups = [...new Set(routeTargets().map(([v]) => v).filter((v) => v.startsWith('group:')))];
    $('crTarget').innerHTML = `<option value="">모든 ${KIND[kind]}</option>` + groups.map((g) => `<option value="${esc(g)}">묶음 · ${esc(g.slice(6))}</option>`).join('') + all.map((t) => `<option value="${esc(t.name)}">${esc(nameOf(t))}${nameOf(t) === t.name ? '' : ` (${esc(t.name)})`}</option>`).join('');
    if (has($('crTarget'), keep.target)) $('crTarget').value = keep.target;
    unit(); renderAnds(); svcBox();
  }
  // 애플리케이션을 하나 골랐으면 그 기능 하나만 볼 수도 있다
  let svcOf = '';
  function svcBox() {
    const t = $('crTarget').value, on = $('crKind').value === 'app' && t && !t.startsWith('group:');
    $('crSvc').hidden = !on;
    if (!on) { $('crSvc').value = ''; svcOf = ''; return; }
    if (svcOf === t) return;
    if (svcOf) $('crSvc').value = '';
    svcOf = t; $('crSvcs').innerHTML = '';
    fetch(`/api/app/${encodeURIComponent(t)}/services?from=${Date.now() - 86400000}`).then((r) => (r.ok ? r.json() : [])).then((l) => { if (svcOf === t) $('crSvcs').innerHTML = l.slice(0, 500).map((s) => `<option value="${esc(s)}"></option>`).join(''); }).catch(() => {});
  }
  $('crTarget').addEventListener('change', svcBox);
  // 조건을 더 붙인다
  function renderAnds() {
    const kind = $('crKind').value, ms = (METRICS && METRICS[kind]) || [];
    ands = ands.filter((x) => ms.some((m) => m[0] === x.metric));
    $('crAnd').innerHTML = ands.map((x, i) => `<div class="quick" style="align-items:center" data-and="${i}"><span class="note">＋</span><select class="inp" data-an="metric" aria-label="지표">${ms.map((m) => `<option value="${m[0]}" ${m[0] === x.metric ? 'selected' : ''}>${m[1]} (${m[2]})</option>`).join('')}</select><input class="inp" data-an="value" type="number" step="any" value="${esc(String(x.value))}" placeholder="기준값" style="width:100px" aria-label="기준값"><select class="inp" data-an="op" aria-label="방향"><option value=">=">이상</option><option value="<=" ${x.op === '<=' ? 'selected' : ''}>이하</option></select><button class="chip" type="button" data-an="del" aria-label="이 조건 빼기">✕</button></div>`).join('');
    $('crJoin').hidden = !ands.length; $('crAndAdd').hidden = ands.length >= 4;
  }
  const readAnds = () => { ands = [...document.querySelectorAll('#crAnd [data-and]')].map((d) => ({ metric: d.querySelector('[data-an=metric]').value, value: d.querySelector('[data-an=value]').value, op: d.querySelector('[data-an=op]').value })); return ands; };
  $('crAndAdd').addEventListener('click', () => { readAnds(); const ms = METRICS[$('crKind').value], used = new Set([$('crMetric').value, ...ands.map((x) => x.metric)]); ands.push({ metric: (ms.find((m) => !used.has(m[0])) || ms[0])[0], value: '', op: '>=' }); renderAnds(); });
  $('crAnd').addEventListener('click', (e) => { if (e.target.dataset.an !== 'del') return; readAnds(); ands.splice(Number(e.target.closest('[data-and]').dataset.and), 1); renderAnds(); });
  const times = () => { $('crWithinBox').hidden = $('crTimes').value === '1'; };
  $('crTimes').addEventListener('change', times);
  // 칸을 조건 하나로 채운다 (고치기 · 복사)
  function fill(r, id) {
    editing = id || null;
    $('crKind').value = r.kind; ands = (r.and || []).map((x) => ({ ...x })); fillForm();
    $('crMetric').value = r.metric; $('crTarget').value = r.target || ''; unit(); svcBox(); $('crSvc').value = r.svc || '';
    $('crOp').value = r.op; $('crValue').value = r.value; $('crFor').value = r.for || 0; $('crLevel').value = r.level; $('crName').value = r.name; $('crJoin').value = r.join || 'and';
    if (![...$('crTimes').options].some((o) => Number(o.value) === (r.times || 1))) $('crTimes').add(new Option(`${r.times}번째일 때`, r.times));
    $('crTimes').value = r.times || 1; $('crWithin').value = r.within || 10; times();
    mode();
    $('crForm').scrollIntoView({ block: 'center' }); $('crValue').focus();
  }
  function mode() { $('crTitle').textContent = editing ? '조건 고치기' : '새 조건'; $('crOk').textContent = editing ? '고친 것 저장' : '조건 추가'; $('crCancel').hidden = !editing; }
  $('crCancel').addEventListener('click', () => { editing = null; ands = []; $('crName').value = ''; $('crSvc').value = ''; $('crValue').value = ''; renderAnds(); mode(); msg(''); });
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
    const more = readAnds();
    if (more.some((x) => x.value === '' || !isFinite(Number(x.value)))) return msg('✕ 더한 조건의 기준값도 숫자로 넣어 주세요');
    const n = Number($('crTimes').value) || 1;
    const auto = `${m[1]} ${value}${m[2]} ${$('crOp').value === '<=' ? '이하' : '이상'}${more.length ? ` 외 ${more.length}개` : ''}`;
    const rule = { kind, target: $('crTarget').value, svc: $('crSvc').value.trim(), metric: m[0], op: $('crOp').value, value, for: Number($('crFor').value) || 0, level: $('crLevel').value, name: $('crName').value.trim() || auto, and: more, join: $('crJoin').value, times: n, within: Number($('crWithin').value) || 10 };
    const was = editing;
    if (await send(was ? { edit: { ...rule, id: was } } : { add: rule })) { editing = null; ands = []; $('crName').value = ''; $('crValue').value = ''; renderAnds(); mode(); msg(was ? `✓ "${rule.name}" 조건을 고쳤습니다` : `✓ "${rule.name}" 조건을 추가했습니다`); }
  });
  $('crList').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-cr]'), r = b && list.find((x) => x.id === b.dataset.id);
    if (!r) return;
    if (b.dataset.cr === 'edit') { msg(''); return fill(r, r.id); }
    if (b.dataset.cr === 'copy') { fill({ ...r, name: r.name + ' (복사)' }); return msg('대상이나 값을 바꾼 뒤 "조건 추가"를 누르세요'); }
    if (b.dataset.cr === 'on') return send({ edit: { id: r.id, on: r.on === false } });
    if (await askConfirm(`"${r.name}" 조건을 지울까요?`, { title: '조건 지우기', ok: '지우기', danger: true })) { if (editing === r.id) $('crCancel').click(); send({ del: r.id, name: r.name }); }
  });
  document.addEventListener('page', (e) => { if (e.detail === 'alerts') { msg(''); fillForm(); load(); } });
  setInterval(() => { if (showing('alerts')) load(); }, 5000); // "지금" 칸
  // 다른 화면에서 "이 지표로 알림 만들기": 칸을 채워 보여 준다 (추가는 사용자가 누른다)
  window.newRule = async (r, note) => {
    go('alerts', '');
    if (!METRICS) await load();
    if (!METRICS || !isAdmin()) return;
    editing = null; ands = []; mode();
    $('crKind').value = r.kind; fillForm();
    $('crMetric').value = r.metric; $('crTarget').value = r.target || ''; unit(); svcBox(); $('crSvc').value = r.svc || '';
    $('crOp').value = r.op || '>='; $('crValue').value = r.value; $('crFor').value = r.for == null ? 60 : r.for;
    msg(note || '');
    $('crForm').scrollIntoView({ block: 'center' });
    $('crValue').focus();
  };
})();
