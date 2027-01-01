// 애플리케이션의 "몰림 막기" 화면: 한꺼번에 처리할 요청 수를 정하고, 넘친 요청에 보여 줄 안내 화면을 고친다. 막는 일은 에이전트가 한다.
(() => {
  'use strict';
  const st = { key: '', d: null, form: null, dirty: false, msg: '', at: 0, frame: '' };
  const box = () => $('controlBox');
  const here = () => showing('app-control');
  const cnt = (n) => Number(n || 0).toLocaleString('ko-KR');
  const fresh = (d) => ({ on: d.conf.on, max: d.conf.max || d.suggest, rules: d.conf.rules.map((r) => ({ ...r })), skip: d.conf.skip.join('\n'), title: d.conf.title, msg: d.conf.msg, retry: d.conf.retry });

  function lead(d) {
    const c = d.conf, n = d.blocked.reduce((a, x) => a + x.n, 0);
    if (d.support === 'old') return ['warn', '이 애플리케이션에 붙은 에이전트가 예전 버전이라 막지 못합니다.', '에이전트 파일을 새 버전으로 바꾸고 애플리케이션을 다시 켜면 쓸 수 있습니다. 설정은 미리 저장해 둘 수 있습니다.'];
    if (d.support === 'off') return ['warn', '이 애플리케이션은 몰림 막기를 받지 않도록 꺼 두었습니다.', '애플리케이션을 켤 때 준 WATCHING_CONTROL=0 을 빼고 다시 켜면 쓸 수 있습니다.'];
    if (!c.on) return ['', '꺼져 있습니다. 들어오는 요청을 모두 그대로 받습니다.', '사람이 갑자기 몰려 서비스가 멈출 것 같을 때 켜면, 정한 수까지만 처리하고 나머지는 "잠시 기다려 주세요" 화면으로 보냅니다.'];
    const wait = d.support === 'wait' ? ' 지금은 애플리케이션이 연결돼 있지 않아, 연결되는 대로 적용됩니다.' : d.insts.some((i) => !i.applied && !i.off) ? ' 바뀐 설정을 전하는 중입니다 (보통 몇 초).' : '';
    const how = c.max ? `한꺼번에 ${cnt(c.max)}건까지 들여보냅니다.` : `정한 주소 ${c.rules.length}곳만 제한합니다.`;
    if (n) return ['warn', `이 기간에 ${cnt(n)}건을 안내 화면으로 보냈습니다.`, how + wait];
    return ['ok', '켜져 있습니다. 이 기간에 막은 요청은 없습니다.', how + wait];
  }

  function live(d) { // 3초마다 바뀌는 부분 (입력 칸은 건드리지 않는다)
    const el = box(), [lv, a, b] = lead(d), c = d.conf, n = d.blocked.reduce((s, x) => s + x.n, 0);
    el.querySelector('.ctLead').innerHTML = `<div class="verdict"${lv === 'warn' ? ' style="border-left-color:var(--warn)"' : lv === 'ok' ? ' style="border-left-color:var(--good)"' : ''}><b>${lv === 'warn' ? '! ' : lv === 'ok' ? '✓ ' : ''}${esc(a)}</b><br><span class="note">${esc(b)}</span></div>`;
    el.querySelector('.ctKpi').innerHTML = kpiTiles([
      ['지금 처리 중', cnt(d.now), '건', d.insts.length > 1 ? `프로세스 ${d.insts.length}개를 합친 수` : '한꺼번에 처리하고 있는 요청'],
      ['가장 많았던 때', cnt(d.peak), '건', d.peakSince ? `${new Date(d.peakSince).getMonth() + 1}월 ${new Date(d.peakSince).getDate()}일부터 지금까지` : '아직 기록이 없습니다'],
      ['들여보내는 수', c.on && c.max ? cnt(c.max) : '제한 없음', c.on && c.max ? '건' : '', c.on ? (c.rules.length ? `주소별 한도 ${c.rules.length}개` : '프로세스 하나마다') : '꺼져 있음'],
      ['막은 요청', cnt(n), '건', spanNote(d.span) || '고른 기간 동안'],
    ]);
    const top = Math.max(1, ...d.blocked.map((x) => x.n));
    const from = d.from, step = d.step, slots = Math.max(1, Math.round((d.to - Math.floor(from / step) * step) / step) + 1);
    const by = new Map(d.blocked.map((x) => [x.t, x.n]));
    const bars = Array.from({ length: slots }, (_, i) => { const t = Math.floor(from / step) * step + i * step, v = by.get(t) || 0; return `<i data-tip="${fmtTime(t).slice(0, 5)}부터 ${Math.round(step / 60000)}분 · ${cnt(v)}건" style="flex:1;min-width:1px;height:${v ? Math.max(3, (v / top) * 100) : 0}%;background:var(--warn);border-radius:2px 2px 0 0"></i>`; }).join('');
    el.querySelector('.ctHist').innerHTML = !n ? '<div class="note">이 기간에 막은 요청이 없습니다.</div>'
      : `<div class="ctBars" role="img" aria-label="시간대별 막은 요청 수, 가장 많을 때 ${cnt(top)}건">${bars}</div><div class="note" style="display:flex;justify-content:space-between;margin-top:3px"><span>${fmtStamp(from)}</span><span>가장 많을 때 ${cnt(top)}건 / ${Math.round(step / 60000)}분</span><span>${fmtTime(d.to).slice(0, 5)}</span></div>` +
        `<table style="margin-top:12px"><thead><tr><th>막힌 기능</th><th class="fit" style="text-align:right">건수</th></tr></thead><tbody>${d.byService.map((s) => `<tr><td class="mono">${esc(s.service)}</td><td class="fit" style="text-align:right">${cnt(s.n)}</td></tr>`).join('')}</tbody></table>`;
  }

  function hints() { // 적은 값이 평소와 맞는지
    const d = st.d, f = st.form, el = box().querySelector('.ctHint');
    if (!el) return;
    const max = Number(f.max) || 0, many = d.insts.length, out = [];
    if (max && d.peak && max < Math.ceil(d.peak / Math.max(1, many))) out.push(`<span class="st warning">!</span> 지금까지 한꺼번에 ${cnt(d.peak)}건까지 처리한 적이 있습니다. ${cnt(max)}건으로 두면 평소에도 막힐 수 있습니다.`);
    if (many > 1 && max) out.push(`프로세스가 ${many}개라 저마다 따로 셉니다. 모두 합치면 최대 ${cnt(max * many)}건까지 들어갑니다.`);
    out.push(d.peak ? d.peak * 2 > 20 ? `추천 ${cnt(d.suggest)}건은 가장 많았던 때(${cnt(d.peak)}건)의 두 배쯤입니다.` : `평소에 몰리지 않는 서비스라(가장 많을 때 ${cnt(d.peak)}건) 넉넉하게 ${cnt(d.suggest)}건을 추천합니다.` : '평소 기록이 쌓이면 알맞은 수를 추천합니다.');
    const sg = box().querySelector('[data-ct="suggest"]');
    if (sg) sg.textContent = `추천 ${cnt(d.suggest)}건`;
    el.innerHTML = out.join('<br>');
  }

  function skeleton(d, frame) {
    const ro = !isAdmin(), dis = ro ? ' disabled' : '', f = st.form;
    const rule = (r, i) => `<div class="ctRule"><input class="inp mono" data-ct="rpath" data-i="${i}" value="${esc(r.path)}" placeholder="/api/orders 또는 /api/*" aria-label="주소"${dis}><input class="inp" type="number" min="1" max="100000" data-ct="rmax" data-i="${i}" value="${r.max || ''}" placeholder="건수" aria-label="한꺼번에 처리할 건수"${dis}><span class="note">건까지</span>${ro ? '' : `<button class="chip" type="button" data-ct="rdel" data-i="${i}">빼기</button>`}</div>`;
    box().innerHTML = `<div class="ctLead"></div><div class="row kpis ctKpi"></div>
      <div class="row c2 ctCols">
        <div class="panel"><h2>설정 ${ro ? '<span class="note">보기 전용 계정은 바꿀 수 없습니다</span>' : ''}</h2>
          <div class="ctF"><span class="lab">몰림 막기</span><span class="seg" role="group" aria-label="몰림 막기">${[[false, '끔'], [true, '켬']].map(([v, n]) => `<button type="button" data-ct="on" data-v="${v}" aria-pressed="${f.on === v}"${dis}>${n}</button>`).join('')}</span></div>
          <div class="ctF"><label class="lab" for="ctMax">한꺼번에 처리할 요청</label><div><input class="inp" id="ctMax" type="number" min="0" max="100000" data-ct="max" value="${f.max || ''}" placeholder="제한 없음"${dis}> <span class="note">건까지</span> ${ro ? '' : `<button class="chip" type="button" data-ct="suggest">추천 ${cnt(d.suggest)}건</button>`}<div class="note ctHint" style="margin-top:6px"></div></div></div>
          <div class="ctF"><span class="lab">주소별 한도<br><span class="note">없어도 됩니다</span></span><div>${f.rules.map(rule).join('') || '<div class="note">결제처럼 특히 무거운 기능만 더 적게 받고 싶을 때 씁니다.</div>'}${ro ? '' : `<button class="chip" type="button" data-ct="radd" style="margin-top:6px"${f.rules.length >= 20 ? ' disabled' : ''}>+ 주소 추가</button>`}</div></div>
          <details class="more"><summary>안내 화면 글 · 막지 않을 주소</summary>
            <div class="ctF"><label class="lab" for="ctTitle">안내 제목</label><input class="inp" id="ctTitle" maxlength="60" data-ct="title" value="${esc(f.title)}" placeholder="${esc(d.defaults.title)}"${dis}></div>
            <div class="ctF"><label class="lab" for="ctMsg">안내 글</label><textarea class="inp" id="ctMsg" rows="2" maxlength="300" data-ct="msg" placeholder="${esc(d.defaults.msg)}"${dis}>${esc(f.msg)}</textarea></div>
            <div class="ctF"><label class="lab" for="ctRetry">다시 연결</label><div><input class="inp" id="ctRetry" type="number" min="3" max="60" data-ct="retry" value="${f.retry}"${dis}> <span class="note">초 뒤 자동으로 (한꺼번에 돌아오지 않게 사람마다 조금씩 다르게)</span></div></div>
            <div class="ctF"><label class="lab" for="ctSkip">막지 않을 주소<br><span class="note">한 줄에 하나</span></label><textarea class="inp mono" id="ctSkip" rows="4" data-ct="skip"${dis}>${esc(f.skip)}</textarea></div>
          </details>
          ${ro ? '' : `<div class="stbar" style="margin-top:14px"><button class="btn primary" type="button" data-ct="save">저장</button><button class="btn" type="button" data-ct="undo">되돌리기</button><span class="note ctMsg" role="status">${esc(st.msg)}</span></div>`}
        </div>
        <div class="panel"><h2>넘친 사람이 보는 화면 <span class="note">미리 보기</span></h2><iframe class="ctFrame" sandbox="" title="안내 화면 미리 보기"></iframe>
          <div class="note" style="margin-top:8px">화면이 아니라 앱이 부르는 API 에는 같은 내용을 JSON 으로 답합니다 (상태 코드 503).</div></div>
      </div>
      <div class="panel"><h2>막은 기록</h2><div class="ctHist"></div></div>
      <details class="panel more"><summary>어떻게 동작하나요?</summary><div class="note" style="line-height:1.8;margin-top:8px">· 애플리케이션 안의 에이전트가 처리 중인 요청 수를 셉니다. 정한 수가 차면, 새 요청은 애플리케이션 코드까지 가지 않고 바로 안내 화면을 받습니다.<br>· 이미 처리 중인 요청은 끊지 않습니다. 하나가 끝나면 그 자리로 다음 요청이 들어갑니다. 먼저 온 순서를 지키는 줄 세우기는 아닙니다.<br>· 수집 서버와 5분 넘게 연결이 끊기면 스스로 풀립니다. 수집 서버가 꺼져도 서비스가 계속 막혀 있지 않습니다.<br>· 막는 동안에는 알림에 "몰림 막기로 요청을 막는 중"이 뜹니다. 막은 요청은 통계와 에러에 넣지 않습니다.</div></details>`;
    setFrame(frame || d.preview); // 같은 순간에 두 번 넣으면 빈 화면이 되므로 한 번만 넣는다
    live(d); hints();
  }
  function setFrame(html) { const fr = box().querySelector('.ctFrame'); if (fr) fr.srcdoc = st.frame = html; }

  async function load(again) {
    const name = cur.name, same = still(() => cur.page);
    const r = await fetch(`/api/app/${encodeURIComponent(name)}/control?${rangeQuery()}`).catch(() => null);
    if (!here() || !same()) return;
    if (!r || !r.ok) { if (!st.d) box().innerHTML = `<div class="empty">${r && r.status === 404 ? '수집 서버를 새 버전으로 다시 켜면 쓸 수 있습니다.' : '설정을 불러오지 못했습니다. 잠시 뒤 다시 시도합니다.'}</div>`; return; }
    const q = new URLSearchParams(rangeQuery()), d = await r.json();
    d.from = Number(q.get('from')); d.to = Number(q.get('to'));
    const changed = !st.d || st.d.conf.v !== d.conf.v || st.d.support !== d.support;
    st.d = d;
    if (!again || (changed && !st.dirty)) { st.form = fresh(d); st.dirty = false; skeleton(d); } else { live(d); hints(); }
  }
  let timer;
  function preview() {
    clearTimeout(timer);
    timer = setTimeout(async () => { const r = await postJson('/api/control', { app: cur.name, preview: true, ...body() }); if (r && r.html && here()) setFrame(r.html); }, 350);
  }
  const body = () => ({ on: st.form.on, max: Number(st.form.max) || 0, rules: st.form.rules.filter((r) => r.path || r.max), skip: st.form.skip.split('\n').map((s) => s.trim()).filter(Boolean), title: st.form.title, msg: st.form.msg, retry: Number(st.form.retry) || 5 });
  const say = (t) => { st.msg = t; const m = box().querySelector('.ctMsg'); if (m) m.textContent = t; };

  async function save() {
    const b = body(), d = st.d;
    const bad = b.rules.find((r) => !String(r.path).startsWith('/') || !(r.max > 0));
    if (bad) return say(!String(bad.path).startsWith('/') ? `주소는 / 로 시작해야 합니다: ${bad.path || '(빈 칸)'}` : `${bad.path} 의 건수를 적어 주세요`);
    if (b.on && !b.max && !b.rules.length) return say('몇 건까지 한꺼번에 처리할지 적어 주세요');
    if (b.on && !d.conf.on && !(await askConfirm(`${cur.name} 에 몰림 막기를 켤까요?\n${b.max ? `프로세스마다 한꺼번에 ${cnt(b.max)}건까지만 처리하고, ` : '정한 주소에서 한도를 '}넘친 사람은 실제로 안내 화면을 보게 됩니다.${b.max && d.peak > b.max ? `\n지금까지 가장 많았던 때가 ${cnt(d.peak)}건이라 평소에도 막힐 수 있습니다.` : ''}`, { ok: '켜기' }))) return;
    const r = await postJson('/api/control', { app: cur.name, ...b });
    if (!r || r.error || !r.conf) return say((r && r.error) || '저장하지 못했습니다');
    st.dirty = false; st.msg = r.conf.on ? '저장했습니다. 몇 초 안에 적용됩니다.' : '껐습니다. 몇 초 안에 모두 들여보냅니다.';
    await load();
  }

  const again = (frame) => { const open = !!box().querySelector('details.more[open]'), f = frame === undefined ? st.frame : frame; skeleton(st.d, f); if (open) box().querySelector('details.more').open = true; };
  document.addEventListener('input', (e) => {
    const t = e.target.closest('#controlBox [data-ct]');
    if (!t || !st.form) return;
    const k = t.dataset.ct, f = st.form;
    if (k === 'rpath') f.rules[t.dataset.i].path = t.value.trim();
    else if (k === 'rmax') f.rules[t.dataset.i].max = Number(t.value) || 0;
    else if (['max', 'title', 'msg', 'retry', 'skip'].includes(k)) f[k] = t.value;
    else return;
    st.dirty = true; say('아직 저장하지 않았습니다');
    if (k === 'max') hints();
    if (['title', 'msg', 'retry'].includes(k)) preview();
  });
  document.addEventListener('click', (e) => {
    const b = e.target.closest('#controlBox button[data-ct]');
    if (!b || !st.form) return;
    const k = b.dataset.ct, f = st.form, mark = () => { st.dirty = true; st.msg = '아직 저장하지 않았습니다'; };
    if (k === 'on') { f.on = b.dataset.v === 'true'; mark(); box().querySelectorAll('[data-ct="on"]').forEach((x) => x.setAttribute('aria-pressed', x === b)); say(st.msg); }
    else if (k === 'suggest') { f.max = st.d.suggest; mark(); $('ctMax').value = f.max; hints(); say(st.msg); }
    else if (k === 'radd') { f.rules.push({ path: '', max: 0 }); mark(); again(); const l = box().querySelectorAll('[data-ct="rpath"]'); l[l.length - 1].focus(); }
    else if (k === 'rdel') { f.rules.splice(Number(b.dataset.i), 1); mark(); again(); }
    else if (k === 'undo') { st.form = fresh(st.d); st.dirty = false; st.msg = ''; again(st.d.preview); }
    else if (k === 'save') save();
  });
  document.addEventListener('mousemove', (e) => { const i = e.target.closest && e.target.closest('.ctBars i'); if (i) { showTip(e, esc(i.dataset.tip)); st.tip = true; } else if (st.tip) { st.tip = false; hideTip(); } });

  setInterval(() => {
    if (!here()) { st.key = ''; return; }
    const key = `${cur.name}|${RANGE}|${FIXED ? FIXED.from : ''}`;
    if (key !== st.key) { const other = st.key.split('|')[0] !== cur.name; st.key = key; st.at = Date.now(); if (other) { Object.assign(st, { d: null, form: null, dirty: false, msg: '' }); box().innerHTML = ''; } load(!other && !!st.d); }
    else if (Date.now() - st.at > 3000 && !FIXED) { st.at = Date.now(); load(true); }
  }, 250);
})();
