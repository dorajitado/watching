// AI 조사: 질문을 적으면 LLM 이 데이터를 골라 조회하며 원인을 찾는다. 오른쪽 칸에서 묻고, 근거를 누르면 그 화면이 옆에 열린다.
// 어느 화면에서든 data-ai 단추로 일을 시킬 수 있다. 관리자가 켜기 전에는 단추가 보이지 않는다 (설정은 ai-settings.js).
(() => {
  if (TREE_ID) return;
  const pane = $('aiPane'), log = $('aiLog'), input = $('aiQ');
  let state = { on: false }, chat = null, list = null, about = null, timer = 0, no = 0, sending = false, err = '', busy = ''; // busy: 아직 조사 중이라 새 질문을 막은 대화
  const folded = new Map(); // 펼치고 접은 것을 다시 그려도 그대로 둔다

  window.aiState = () => state;
  window.aiSet = (s) => { const was = state.on; state = s; document.body.classList.toggle('ai-on', !!s.on); $('aiBtn').hidden = !s.on; if (!s.on) show(false); if (was !== s.on) renderHead(); draw(); };
  const load = async () => { const r = await fetch('/api/ai').catch(() => null); if (r && r.ok) window.aiSet(await r.json()); };

  // ---------- 보고 있는 화면 ----------
  function here() {
    const o = {};
    if (MENUS[cur.kind] && D.targets.has(`${cur.kind}:${cur.name}`)) Object.assign(o, { kind: cur.kind, name: cur.name, page: cur.page });
    if (RANGE && !NO_RANGE.has(pageId())) Object.assign(o, FIXED ? { from: FIXED.from, to: FIXED.to } : { from: Date.now() - RANGE, to: Date.now() });
    if (cur.kind === 'app' && selectedTx && $('drawer').classList.contains('open')) o.tx = selectedTx;
    return o;
  }
  const label = (o) => {
    const t = o && o.kind && D.targets.get(`${o.kind}:${o.name}`), m = t && (MENUS[o.kind].find(([id]) => id === o.page) || [])[1];
    return [t ? nameOf(t) : o && o.name, o && o.tx ? `요청 ${o.tx}` : o && o.title ? o.title : m].filter(Boolean).join(' · ');
  };

  // ---------- 답을 화면으로 ----------
  // 모델이 쓴 글은 모두 글자로 바꾼 뒤에 정해 둔 모양만 만든다. 링크와 그림은 만들지 않는다
  function inline(s, refs) {
    // 코드를 먼저 떼어 둔다: 그 안의 * 가 굵은 글씨 표시와 섞이지 않게. \\* 처럼 역슬래시로 막은 기호는 기호만 남긴다
    const code = [], mark = (n) => `\u0001${n}\u0002`;
    return esc(String(s).replace(/[\u0001\u0002]/g, '')).replace(/(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_, q, x) => mark(code.push(`<code>${x.trim()}</code>`) - 1)).replace(/\\([\\*_#[\]()|~.+!-])/g, (_, x) => mark(code.push(x) - 1))
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/\[(R\d+)\]/g, (all, id) => (refs[id] ? `<button type="button" class="airef" data-airef="${id}" title="${esc(refs[id].label)} 화면을 엽니다">근거 ${id.slice(1)}</button>` : ''))
      .replace(/\u0001(\d+)\u0002/g, (_, n) => code[n]);
  }
  function md(text, refs) {
    const out = [], L = String(text).split('\n');
    let open = '';
    const close = () => { if (open) out.push(`</${open}>`); open = ''; };
    for (let i = 0; i < L.length; i++) {
      const s = L[i];
      if (/^\s*(?:(?:[-*•]|\d+[.)])\s+)*```[^`]*$/.test(s)) { // 한 줄 안에서 열고 닫은 ``` 는 글 속의 코드로 본다
        close(); const code = []; while (++i < L.length && !/^\s*```/.test(L[i])) code.push(L[i]); out.push(`<pre>${esc(code.join('\n'))}</pre>`); continue; }
      if (/^\s*\|.*\|\s*$/.test(s) && /^\s*\|[\s:|-]+\|\s*$/.test(L[i + 1] || '')) {
        close();
        const row = (x, tag) => `<tr>${x.trim().slice(1, -1).split('|').map((c) => `<${tag}>${inline(c.trim(), refs)}</${tag}>`).join('')}</tr>`;
        let html = `<div class="aitb"><table><thead>${row(s, 'th')}</thead><tbody>`; i++;
        while (/^\s*\|.*\|\s*$/.test(L[i + 1] || '')) html += row(L[++i], 'td');
        out.push(html + '</tbody></table></div>'); continue;
      }
      const h = /^\s*#{1,4}\s+(.+)/.exec(s), li = /^\s*(?:([-*•])|\d+[.)])\s+(.+)/.exec(s);
      if (h) { close(); out.push(`<h4>${inline(h[1], refs)}</h4>`); continue; }
      if (li) { const want = li[1] ? 'ul' : 'ol'; if (open !== want) { if (!(open === 'ol' && want === 'ul' && /^\s{2,}/.test(s))) { close(); out.push(want === 'ol' ? `<ol start="${parseInt(s.trim(), 10) || 1}">` : '<ul>'); open = want; } else { out.push(`<div class="aisub">${inline(li[2], refs)}</div>`); continue; } } out.push(`<li>${inline(li[2], refs)}</li>`); continue; }
      if (!s.trim()) { if (!/^\s*(?:[-*•]|\d+[.)])\s/.test(L[i + 1] || '')) close(); continue; }
      close(); out.push(`<p>${inline(s, refs)}</p>`);
    }
    close();
    return out.join('');
  }

  const DOING = { think: '모델이 생각하고 있습니다', write: '답을 쓰고 있습니다', mend: '섞인 다른 나라 말을 고치고 있습니다' };
  function turnHtml(t, i, refs) {
    const run = t.state === 'run', fold = folded.has(i) ? folded.get(i) : run;
    const steps = t.steps.map((s) => `<li class="${s.state}">${s.ref ? `<button type="button" class="lnk" data-airef="${s.ref}" title="${esc(refs[s.ref].label)} 화면을 엽니다">${esc(s.say)}</button> <span class="note">근거 ${s.ref.slice(1)}</span>` : `${esc(s.say)} ${s.state === 'miss' ? '<span class="note">찾지 못함</span>' : ''}`}</li>`).join('');
    const use = t.use && t.use.in + t.use.out, way = t.state === 'done' && t.steps.find((s) => s.ref && refs[s.ref].go), tell = t.state === 'done' && t.steps.find((s) => s.ref && refs[s.ref].tell); // 사용법 답: 모델이 근거를 적지 않아도 그 화면으로 가는 단추를 붙인다
    return `<div class="aiq">${t.about ? `<div class="note">${esc(label(t.about))}</div>` : ''}${esc(t.q)}</div>
      ${t.steps.length ? `<details class="aist" data-turn="${i}"${fold ? ' open' : ''}><summary>${run ? '조사하고 있습니다' : `조사한 것 ${t.steps.length}가지`}</summary><ol>${steps}</ol></details>` : ''}
      ${run ? `<div class="aiwait"><i></i><span>${DOING[t.now] || (t.steps.length ? '확인한 내용을 살펴보고 있습니다' : '무엇을 볼지 정하고 있습니다')}</span><span class="note aiage" aria-hidden="true"></span></div><div class="note ailate"></div>` : ''}
      ${tell ? `<p class="aitell"><b>${esc(refs[tell.ref].tell)}</b></p>` : ''}${t.state === 'done' ? `<div class="aia">${md(t.answer, refs)}</div>${t.odd ? `<div class="note">▲ 조회한 내용에 그대로 없는 숫자입니다: <b>${t.odd.map(esc).join(', ')}</b>. AI 가 계산했거나 잘못 옮긴 것일 수 있으니 근거 화면에서 확인하세요.</div>` : ''}${t.mixed ? '<div class="note">▲ 모델이 다른 나라 말을 섞어 썼습니다. 뜻이 분명하지 않으면 다시 물어봐 주세요.</div>' : ''}${t.cut ? '<div class="note">답이 길어 뒷부분이 잘렸습니다</div>' : ''}${way ? `<div class="quick"><button type="button" class="btn primary" data-airef="${way.ref}">${esc(refs[way.ref].go)}</button></div>` : ''}` : ''}
      ${t.state === 'stop' ? '<div class="note">멈췄습니다</div>' : t.state === 'error' ? `<div class="aierr"><span class="st critical">✕ ${esc(t.error)}</span>${t.detail ? `<div class="note mono">${esc(t.detail)}</div>` : ''}</div>` : ''}
      ${!run && t.ms ? `<div class="note aifoot">${fmtMs(Math.max(1000, Math.round(t.ms / 1000) * 1000))}${use ? ` · 토큰 ${use.toLocaleString()}` : ''}</div>` : ''}`;
  }
  const refsOf = () => Object.assign({}, ...(chat ? chat.turns.map((t) => t.refs) : []));
  function ideas() {
    if (cur.kind === 'add') return ['애플리케이션은 어떻게 추가해?', 'MySQL 은 어떻게 연결해?', '추가했는데 데이터가 안 들어와. 왜 그런지 봐 줘', '무엇을 추가할 수 있어?'];
    const o = here(), t = o.kind && D.targets.get(`${o.kind}:${o.name}`), n = t ? nameOf(t) : '';
    return [...(n ? [`${n}에 문제가 있는지 보고, 있으면 원인을 찾아 줘`] : []), '지금 켜진 알림의 원인을 찾아 줘', '최근 1시간 동안 느려진 기능과 이유를 알려 줘', '최근 1시간 동안 난 에러를 정리해 줘'].slice(0, 4);
  }
  let shown = '';
  function draw() {
    if (pane.hidden) return;
    const running = !!chat && chat.turns.some((t) => t.state === 'run');
    $('aiSend').hidden = running; $('aiStop').hidden = !running;
    $('aiSend').disabled = sending || !input.value.trim();
    $('aiErr').textContent = err; $('aiBusy').hidden = !err || !busy;
    const a = about || here(), l = label(a);
    $('aiAbout').hidden = !l || about === false;
    $('aiAboutT').textContent = l;
    $('aiWhat').textContent = state.on ? `${state.title} · ${state.model}` : '';
    let html;
    if (list) html = `<div class="aih"><b>지난 대화</b> <span class="note">30일 동안 나에게만 보입니다</span></div>${list.length ? list.map((c) => `<div class="ailr"><button type="button" class="lnk" data-aiopen="${c.id}">${esc(c.title)}</button><span class="note">${c.run ? '조사 중' : fmtStamp(c.updated)}</span><button type="button" class="chip" data-aidel="${c.id}" aria-label="${esc(c.title)} 지우기">지우기</button></div>`).join('') : '<div class="empty">아직 물어본 것이 없습니다</div>'}`;
    else if (chat) { const refs = refsOf(); html = chat.turns.map((t, i) => `<div class="ait">${turnHtml(t, i, refs)}</div>`).join(''); }
    else html = `<div class="aih"><b>무엇이 궁금한가요?</b><p class="note">모아 둔 지표 · 요청 · 로그 · DB 기록을 스스로 찾아보고 원인과 해결 방법을 알려 줍니다. 대상 추가나 알림 설정 같은 사용법도 물어볼 수 있습니다. 설정이나 서버는 바꾸지 않습니다.</p>${state.cloud ? '<p class="note">질문과 조회한 내용은 밖의 LLM 회사로 보내집니다. 비밀번호와 개인정보는 가리고 보냅니다.</p>' : ''}</div><div class="aiid">${ideas().map((x) => `<button type="button" class="chip" data-aiidea="${esc(x)}">${esc(x)}</button>`).join('')}</div>`;
    if (html === shown) return age();
    const low = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    shown = html; log.innerHTML = html; age();
    if (low && chat && !list) { const last = log.querySelector('.ait:last-child'); log.scrollTop = running ? log.scrollHeight : Math.max(0, last ? last.offsetTop - log.offsetTop - 6 : 0); } // 답이 오면 답의 처음부터 읽게 한다
  }

  // 지난 시간은 자리만 바꿔 적는다: 1초마다 대화를 다시 그리면 화면 낭독기가 되풀이해 읽는다
  function age() {
    const t = !list && chat && chat.turns.find((x) => x.state === 'run'), a = log.querySelector('.aiage'), l = log.querySelector('.ailate');
    if (!t || !a) return;
    const s = Math.floor(t.ago / 1000);
    a.textContent = s >= 3 ? (s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`) : '';
    const say = t.ago < 45000 ? '' : state.cloud ? '오래 걸리고 있습니다. 다른 화면을 봐도 조사는 계속됩니다.' : '로컬 모델은 몇 분 걸릴 수 있습니다. 다른 화면을 봐도 조사는 계속됩니다. 늘 느리면 관리 > AI 조사에서 생각하는 정도를 "짧게"로 바꿔 보세요.';
    if (l.textContent !== say) l.textContent = say;
  }

  // ---------- 묻고 받기 ----------
  const LOST = '수집 서버에 연결하지 못했습니다. 다시 시도하고 있습니다';
  async function poll() {
    clearTimeout(timer);
    if (!chat) return;
    const id = chat.id, n = ++no, r = await fetch('/api/ai/chats/' + id).catch(() => null);
    if (n !== no || !chat || chat.id !== id) return;
    if (r && r.ok) { chat = await r.json(); if (err === LOST) err = ''; }
    else if (r && r.status === 404) { chat = null; err = '이 대화는 더 볼 수 없습니다'; }
    else err = LOST;
    draw();
    if (chat && (!r || !r.ok || chat.turns.some((t) => t.state === 'run'))) timer = setTimeout(poll, 1000);
  }
  async function ask(text, o) {
    text = text.trim();
    if (!text || sending) return;
    sending = true; err = ''; busy = ''; draw();
    const r = await postJson('/api/ai/ask', { text, chat: chat ? chat.id : undefined, about: o || {}, tz: -new Date().getTimezoneOffset() }).catch(() => ({ ok: false }));
    sending = false;
    if (!r.ok) { busy = r.chat || ''; err = r.error || '보내지 못했습니다. 잠시 뒤에 다시 시도하세요'; if (!input.value) input.value = text; return draw(); }
    if (input.value.trim() === text) input.value = '';
    size(); list = null; about = null;
    if (!chat || chat.id !== r.chat) { chat = { id: r.chat, turns: [] }; folded.clear(); }
    poll();
  }
  const fresh = () => { clearTimeout(timer); no++; chat = null; list = null; err = ''; about = null; folded.clear(); };

  function show(on) {
    if (on === !pane.hidden) return;
    pane.hidden = !on;
    document.body.classList.toggle('ai-open', on);
    $('aiBtn').setAttribute('aria-expanded', String(on));
    if (on) { shown = ''; draw(); if (chat) poll(); input.focus(); } else clearTimeout(timer);
    setTimeout(redraw, 60);
  }
  // 다른 화면의 단추가 일을 시킨다: 새 대화를 열고 바로 묻는다
  window.askAi = (text, o) => { if (!state.on) return; fresh(); show(true); ask(text, o); };

  // 근거: 그때의 그 화면을 연다
  function openRef(r) {
    if (matchMedia('(max-width: 1100px)').matches) show(false);
    if (r.kind === 'add') { go('add', ''); if (r.add) { if (r.add.tpl) window.openTpl(r.add.tpl); else window.openAdd(r.add.kind, r.add.sample, r.add.db, r.add); } return; }
    if (!MENUS[r.kind]) return go(r.kind, '');
    if (!D.targets.has(`${r.kind}:${r.name}`)) return tell('이 대상은 지금 목록에 없습니다');
    if (r.from) setPeriod({ from: r.from, to: r.to });
    if (r.kind === 'db' && r.at) dbAt(r.at); // 답에 쓴 바로 그때의 세션
    go(r.kind, r.name, r.page);
    if (r.tx) { openDrawer([], '요청 상세'); $('txList').style.display = 'none'; $('txSplit').hidden = true; loadTx(r.tx); }
  }

  const size = () => { input.style.height = 'auto'; input.style.height = Math.min(160, input.scrollHeight + 2) + 'px'; };
  $('aiBtn').addEventListener('click', () => show(pane.hidden));
  $('aiClose').addEventListener('click', () => { show(false); $('aiBtn').focus(); });
  $('aiNew').addEventListener('click', () => { fresh(); draw(); input.focus(); });
  $('aiPast').addEventListener('click', async () => { if (list) { list = null; return draw(); } const r = await fetch('/api/ai/chats').then((x) => (x.ok ? x.json() : null)).catch(() => null); list = (r && r.list) || []; draw(); });
  $('aiBusy').addEventListener('click', () => { const id = busy; fresh(); chat = { id, turns: [] }; poll(); });
  $('aiAboutX').addEventListener('click', () => { about = false; draw(); });
  $('aiStop').addEventListener('click', async () => { if (chat) await postJson(`/api/ai/chats/${chat.id}/stop`); poll(); });
  $('aiForm').addEventListener('submit', (e) => { e.preventDefault(); ask(input.value, about === false ? {} : about || here()); });
  input.addEventListener('input', () => { size(); $('aiSend').disabled = !input.value.trim(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('aiForm').requestSubmit(); } });
  pane.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); show(false); $('aiBtn').focus(); } });
  log.addEventListener('click', async (e) => {
    const sum = e.target.closest('summary'); if (sum) folded.set(Number(sum.parentNode.dataset.turn), !sum.parentNode.open);
    const b = e.target.closest('button'); if (!b) return;
    const d = b.dataset;
    if (d.airef) { const r = refsOf()[d.airef]; if (r) openRef(r); }
    if (d.aiidea) ask(d.aiidea, here());
    if (d.aiopen) { fresh(); chat = { id: d.aiopen, turns: [] }; poll(); }
    if (d.aidel) { if (!(await askConfirm('이 대화를 지울까요?', { ok: '지우기', danger: true }))) return; await postJson('/api/ai/chats/' + d.aidel, {}, 'DELETE'); if (chat && chat.id === d.aidel) { clearTimeout(timer); no++; chat = null; } list = (list || []).filter((c) => c.id !== d.aidel); draw(); }
  });
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-ai]'); if (!b) return;
    const o = here(), t = o.kind && D.targets.get(`${o.kind}:${o.name}`);
    if (b.dataset.ai === 'tx') return window.askAi('이 요청이 왜 느리거나 실패했는지 원인을 찾아 줘', { ...o, tx: b.dataset.tx, kind: 'app', name: b.dataset.app, page: 'tx' });
    if (t) window.askAi(o.page === 'err' || o.page === 'errors' ? `${nameOf(t)}에서 난 에러의 원인을 찾아 줘` : `${nameOf(t)}에 문제가 있는지 보고, 있으면 원인을 찾아 줘`, o);
  });
  document.addEventListener('page', () => draw());
  window.QUICK_ACTS = [...(window.QUICK_ACTS || []), ['AI 에게 묻기', 'llm 원인 분석 조사 질문 gpt 클로드 제미나이', () => (state.on ? show(true) : tell('AI 조사가 꺼져 있습니다. 관리자가 관리 > AI 조사에서 켤 수 있습니다.'))]];
  load();
})();
