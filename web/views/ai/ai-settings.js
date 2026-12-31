// 관리 > AI 조사: 쓸 LLM 과 한도를 정한다. 저장한 API 키는 다시 보여 주지 않는다.
(() => {
  const NAMES = [['openai', 'GPT', 'OpenAI'], ['gemini', '제미나이', 'Google'], ['claude', '클로드', 'Anthropic'], ['local', '로컬 LLM', '직접 돌리는 모델']];
  let c = null, pick = '', models = {}, say = null, busy = '';
  const box = () => $('aiBox');
  const load = async () => { const r = await fetch('/api/ai').catch(() => null), j = r && r.ok ? await r.json() : null; c = (j && j.conf) || null; if (c) pick = pick || c.provider; say = null; render(); };

  function render() {
    const el = box();
    if (!el || !showing('ai')) return;
    if (!c) { el.innerHTML = '<div class="panel"><div class="empty">AI 조사 설정은 관리자만 볼 수 있습니다</div></div>'; return; }
    const local = pick === 'local', s = c.sets[pick], on = c.on && c.provider, u = c.use;
    const f = (label, html, note = '') => `<label class="aif"><span>${label}</span><div>${html}${note ? `<div class="note">${note}</div>` : ''}</div></label>`;
    const ph = local ? c.locals[s.kind] || '예: http://10.0.0.9:8000/v1' : c.urls[pick];
    el.innerHTML = `<div class="verdict">${on ? `<span class="st ok">✓ 켜져 있습니다</span> · ${NAMES.find((x) => x[0] === c.provider)[1]} ${esc(c.sets[c.provider].model)} · 오늘 질문 ${u.q}번, 토큰 ${(u.tin + u.tout).toLocaleString()}개` : '<b>꺼져 있습니다.</b> 쓸 LLM 을 고르고 켜면, 화면 위에 "AI 에게 묻기" 단추가 나타납니다.'}
        <div class="note">질문을 받으면 AI 가 모아 둔 데이터를 스스로 조회해 원인과 해결 방법을 답합니다. 읽기만 하며 설정이나 서버는 바꾸지 않습니다. 질문한 사람이 볼 수 있는 대상만 조회합니다.</div></div>
      <form id="aiSet" class="panel" autocomplete="off" style="margin-top:10px"><h2>1. 쓸 LLM</h2>
        <div class="aipick" role="radiogroup" aria-label="쓸 LLM">${NAMES.map(([id, t, by]) => `<label><input type="radio" name="provider" value="${id}"${pick === id ? ' checked' : ''}><b>${t}</b><span class="note">${by}</span></label>`).join('')}</div>
        ${!pick ? '' : `<div class="note" style="margin:10px 0">${local
    ? '질문과 조회한 내용은 아래에 적은 주소로만 보내집니다. 모니터링하는 서버에 부담을 주지 않게 <b>다른 PC 나 서버</b>에서 돌리세요. 조회를 여러 번 정확히 골라야 하므로 도구 호출(tool calling)을 지원하는 27B 급 이상의 모델을 권합니다. 그래픽 메모리가 모델보다 작으면 돌아가기는 해도 느립니다. 작은 모델은 겉으로 보이는 문제까지만 찾고 근본 원인은 놓치기 쉽습니다.'
    : '<b>질문과 조회한 내용(로그 · 에러 · SQL · 대상 이름)이 이 회사로 보내집니다.</b> 비밀번호 · 토큰 · 이메일 · 전화번호 · 카드번호 · SQL 에 적힌 값은 가리고 보내지만, 로그에 적힌 사람 이름이나 주소처럼 모양이 정해지지 않은 것은 가리지 못합니다. 사용료는 이 회사의 요금을 따릅니다.'}</div>
        ${local ? f('실행 프로그램', `<select class="inp" name="kind"><option value="ollama"${s.kind === 'ollama' ? ' selected' : ''}>Ollama</option><option value="openai"${s.kind === 'openai' ? ' selected' : ''}>OpenAI 와 같은 방식 (vLLM · LM Studio · llama.cpp 등)</option></select>`) : ''}
        ${f('주소', `<input class="inp" name="url" type="text" value="${esc(s.url)}" placeholder="${esc(ph)}" spellcheck="false">`, local ? '수집 서버에서 이 주소로 연결합니다' : '비워 두면 공식 주소를 씁니다. 사내 중계 서버를 거칠 때만 적습니다')}
        ${f('API 키', `<input class="inp" name="key" type="password" autocomplete="new-password" placeholder="${s.hasKey ? '저장되어 있습니다. 바꿀 때만 넣으세요' : local ? '필요할 때만 넣으세요' : ''}">`, s.hasKey ? '저장한 키는 다시 보여 주지 않습니다. 주소를 바꾸면 키도 다시 넣어야 합니다' : '')}
        ${f('모델', `<input class="inp" name="model" type="text" list="aiModels" value="${esc(s.model)}" spellcheck="false"><datalist id="aiModels">${(models[pick] || []).map((m) => `<option value="${esc(m)}">`).join('')}</datalist> <button class="btn" type="button" data-aiset="models"${busy ? ' disabled' : ''}>${busy === 'models' ? '불러오는 중' : '목록 불러오기'}</button>`, models[pick] ? `${models[pick].length}개를 불러왔습니다. 칸을 누르면 목록이 나옵니다` : '')}
        ${local && s.kind === 'ollama' ? f('한 번에 읽는 길이', `<input class="inp" name="ctx" type="number" min="16384" max="1048576" step="1024" value="${s.ctx}"> 토큰`, '길수록 더 많이 조사하지만 그래픽 메모리를 더 쓰고 느려집니다') + f('생각하는 정도', `<select class="inp" name="think">${[['', '모델의 기본값'], ['off', '끄기'], ['low', '짧게'], ['medium', '보통'], ['high', '깊게']].map(([v, t]) => `<option value="${v}"${s.think === v ? ' selected' : ''}>${t}</option>`).join('')}</select>`, '짧을수록 빨리 답합니다. 답이 1분 넘게 걸리면 "짧게"를 먼저 써 보세요. 끄면 조회를 하지 않고 답하는 모델도 있습니다') : local ? f('한 번에 읽는 길이', `<input class="inp" name="ctx" type="number" min="16384" max="1048576" step="1024" value="${s.ctx}"> 토큰`, '실행 프로그램에 정해 둔 길이와 같게 적습니다') : ''}
        <h2 style="margin-top:18px">2. 한도</h2>
        ${f('질문 하나의 조회', `<input class="inp" name="steps" type="number" min="3" max="30" value="${c.steps}"> 번까지`, '넘으면 그때까지 확인한 것으로 답합니다')}
        ${f('하루 질문', `<input class="inp" name="dayQ" type="number" min="0" max="10000" value="${c.dayQ}"> 번까지`, '모든 사람을 합친 수입니다. 0 이면 한도가 없습니다')}
        ${f('하루 토큰', `<input class="inp" name="dayTok" type="number" min="0" step="10000" value="${c.dayTok}"> 개까지`, '보낸 것과 받은 것을 합친 수입니다. 0 이면 한도가 없습니다')}
        ${f('쓸 수 있는 사람', `<select class="inp" name="who"><option value="all">로그인한 모든 사람</option><option value="admin"${c.who === 'admin' ? ' selected' : ''}>관리자만</option></select>`)}
        <label class="aion"><input type="checkbox" name="on"${c.on ? ' checked' : ''}> <b>AI 조사 켜기</b></label>
        <div class="quick" style="margin-top:12px"><button class="btn primary" type="submit"${busy ? ' disabled' : ''}>저장</button><button class="btn" type="button" data-aiset="test"${busy ? ' disabled' : ''}>${busy === 'test' ? '확인하는 중' : '연결 확인'}</button></div>`}
        <div id="aiSay" role="status">${say ? `<span class="st ${say.lv}">${say.lv === 'ok' ? '✓' : say.lv === 'warning' ? '▲' : '✕'} ${esc(say.text)}</span>${say.detail ? `<div class="note mono">${esc(say.detail)}</div>` : ''}` : ''}</div></form>`;
  }
  // 적던 것을 그대로 두고 다시 그린다
  function read() {
    const f = $('aiSet').elements, g = (k) => (f[k] ? f[k].value.trim() : undefined);
    if (!pick || !f.model) return { provider: pick, set: {} };
    return { on: f.on.checked, provider: pick, who: g('who'), steps: g('steps'), dayQ: g('dayQ'), dayTok: g('dayTok'), set: { model: g('model'), url: g('url'), key: g('key'), kind: g('kind'), ctx: g('ctx'), think: g('think') } };
  }
  function keep(b) {
    if (!b.set || b.set.model === undefined) return;
    const s = c.sets[pick];
    Object.assign(s, { model: b.set.model, url: b.set.url, ...(b.set.kind ? { kind: b.set.kind } : {}), ...(b.set.think !== undefined ? { think: b.set.think } : {}), ...(b.set.ctx ? { ctx: Number(b.set.ctx) } : {}) });
    draft = { key: b.set.key, on: b.on, who: b.who, steps: b.steps, dayQ: b.dayQ, dayTok: b.dayTok };
  }
  let draft = null;
  function redo() { render(); const f = $('aiSet') && $('aiSet').elements; if (draft && f && f.key) { f.key.value = draft.key || ''; f.on.checked = draft.on; for (const k of ['who', 'steps', 'dayQ', 'dayTok']) f[k].value = draft[k]; } }
  const tellErr = (r) => { say = { lv: 'critical', text: r.error || '요청하지 못했습니다. 잠시 뒤에 다시 시도하세요', detail: r.detail }; };

  document.addEventListener('change', (e) => {
    if (!e.target.closest || !e.target.closest('#aiSet')) return;
    if (e.target.name === 'provider') { const b = read(); keep(b); if (draft) draft.key = ''; pick = e.target.value; say = null; redo(); const r = document.querySelector(`#aiSet [value="${pick}"]`); if (r) r.focus(); }
    if (e.target.name === 'kind') { keep(read()); redo(); }
  });
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-aiset]'); if (!b || busy) return;
    const body = read(), what = b.dataset.aiset;
    keep(body); busy = what; say = null; redo();
    const r = await postJson('/api/ai/' + what, body).catch(() => ({ ok: false }));
    busy = '';
    if (!r.ok) tellErr(r);
    else if (what === 'models') { models[pick] = r.list; say = r.list.length ? null : { lv: 'warning', text: '고를 수 있는 모델이 없습니다' }; }
    else say = r.tool ? { lv: 'ok', text: `연결됐고, 조회도 할 줄 압니다 (${fmtMs(r.ms)})` } : { lv: 'warning', text: '연결은 됐지만 조회를 부르지 못했습니다. 이 모델로는 조사가 잘 되지 않으니 다른 모델을 골라 보세요' };
    if ($('aiSet')) { const now = read(); if (now.set.model !== undefined && what !== 'models') keep(now); }
    redo();
  });
  document.addEventListener('submit', async (e) => {
    if (e.target.id !== 'aiSet') return;
    e.preventDefault();
    if (busy) return;
    const body = read(); keep(body); busy = 'save'; redo();
    const r = await postJson('/api/ai/settings', body).catch(() => ({ ok: false }));
    busy = '';
    if (!r.ok) tellErr(r); else { c = r.conf; draft = null; say = { lv: 'ok', text: '저장했습니다' }; if (window.aiSet) window.aiSet(await fetch('/api/ai').then((x) => x.json()).catch(() => window.aiState())); }
    redo();
  });
  document.addEventListener('page', (e) => { if (e.detail === 'ai') { draft = null; pick = ''; load(); } });
  if (cur.kind === 'ai') load();
})();
