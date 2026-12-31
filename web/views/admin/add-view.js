// 대상 추가: 종류 고르기 → 빈칸 두세 개 → 그대로 붙여 넣는 명령 → 연결됐는지 바로 보여 주기.
// 명령에는 손으로 고칠 자리가 남지 않게 한다: 주소 · 키 · 이름은 위의 칸에서 채워 넣는다.
// 안내의 글과 명령은 add-guide.js 에 있고, 이 파일은 그것을 그리고 연결을 확인한다.
// 미들웨어 제품(주소만 넣는 것)은 mw-view.js 가 그린다.
(() => {
  const { KINDS, LOCAL } = AddGuide;
  const BAD_NAME = /[\s"'`$\\<>%&|^!()=;,]/;
  const password = () => { const a = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; for (;;) { const p = [...crypto.getRandomValues(new Uint32Array(20))].map((n) => a[n % a.length]).join(''); if (/[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p)) return p; } }; // 소문자 · 대문자 · 숫자가 모두 있어야 받는 DB 가 있다 (SQL Server)
  let S = null, G = null; // 지금 안내하고 있는 것과 그 안내(add-guide.js)
  const P = () => project || { port: 7700, key: '', external: false, addrs: [], attach: 1 };

  // ---------- 수집 서버 주소 ----------
  const scheme = () => (P().tls ? 'https' : 'http');
  function addrOf(place) {
    const p = P();
    if (place === 'docker') return `${scheme()}://host.docker.internal:${p.port}`;
    if (place === 'here') return `${scheme()}://127.0.0.1:${p.port}`;
    if (p.publicUrl) return p.publicUrl.replace(/\/+$/, '');
    if (!LOCAL.test(location.hostname)) return location.origin;
    const lan = (p.addrs || [])[0];
    return `${scheme()}://${lan ? lan.address : '127.0.0.1'}:${p.port}`;
  }
  // 미들웨어 준비 안내의 빈칸도 같은 주소로 채운다
  window.collectorAddr = () => addrOf('other');
  // 다른 서버가 부를 주소: 수집 서버가 이 PC 안에서 온 것만 받는 상태면 닿지 않으므로 이 PC 의 주소를 준다
  window.signalAddr = (place) => ({ url: addrOf(place || (P().external ? 'other' : 'here')), external: !!P().external });

  // ---------- 그리는 방법 ----------
  const seg = (key, now, list) => `<span class="seg" role="group">${list.map(([v, n]) => `<button type="button" data-set="${key}" data-v="${v}" aria-pressed="${v === now}">${esc(n)}</button>`).join('')}</span>`;
  const code = (id, label) => `<div class="code"><pre data-code="${id}"></pre><button class="btn" type="button" data-copy="${id}" aria-label="${esc(label || '명령')} 복사">복사</button></div>`;
  const field = (label, key, value, attr = '', note = '') => `<label>${esc(label)}${note ? ` <span class="note">${note}</span>` : ''}<input class="inp" data-in="${key}" value="${esc(value)}" ${attr} spellcheck="false" autocomplete="off"></label>`;
  const step = (n, title, body, note = '') => `<div class="stp"><b>${n}. ${title}</b>${note ? ` <span class="note">${note}</span>` : ''}${body}</div>`;
  const more = (title, body) => `<details class="more"><summary>${title}</summary><div>${body}</div></details>`;
  const head = (title, note) => `<div class="quick"><button class="btn" type="button" data-back>← 다른 것 고르기</button></div><h2 style="margin-top:12px">${title}</h2><p class="note" style="margin-top:-4px">${note}</p>`;
  const ui = { seg, code, field, step, more, head };

  // ---------- 시작 ----------
  window.openAdd = (kind, sample, dbType) => {
    const p = P();
    S = {
      kind, place: 'here', os: (p.platform ? p.platform === 'win32' : /Windows/.test(navigator.userAgent)) ? 'win' : 'unix', addr: '', name: '', named: false, cmd: '', sample: sample || 'java',
      auto: false, bg: true, db: { type: AddGuide.DB[dbType] ? dbType : 'pg', host: '127.0.0.1', port: '', base: '', pw: password() }, dnet: '', net: { host: '', comm: 'public' },
      opened: Date.now(), was: new Set([...D.targets.values()].filter((t) => t.kind === kind && alive(t)).map((t) => t.name)), found: '', rejected: null,
    };
    if (!LOCAL.test(location.hostname) || kind === 'web') S.place = 'other';
    S.addr = addrOf(S.place);
    G = AddGuide.create(S, { P, esc, ui });
    draw();
    document.querySelector('.body').scrollTop = 0;
  };
  window.closeAdd = () => { S = null; if ($('addGuide')) { $('addGuide').hidden = true; $('addGuide').innerHTML = ''; } };

  window.renderAdd = () => {
    if (!showing('add')) return;
    if (!S && window.renderCatalog) window.renderCatalog(); // 미들웨어 제품 목록 (mw-view.js)
  };

  // 기본 종류 카드. 찾는 말(java, 톰캣, 스위치 …)로도 걸린다.
  window.baseCards = (q) => KINDS.filter(([, n, d, , words]) => !q || `${n} ${d} ${words}`.toLowerCase().includes(q))
    .map(([k, n, d, how]) => `<button type="button" data-add="${k}"><b>${esc(n)}</b><span>${esc(d)}</span><em class="how easy">${esc(how)}</em></button>`).join('');
  $('addKinds').addEventListener('click', (e) => { const b = e.target.closest('button[data-add]'); if (b) window.openAdd(b.dataset.add, sampleOf($('addQ').value)); });
  const sampleOf = (q) => (/python|파이썬|flask|django|fastapi|gunicorn/i.test(q) ? 'python' : /node|노드|express|nest/i.test(q) ? 'node' : /tomcat|톰캣|jsp|was/i.test(q) ? 'tomcat' : 'java');

  function draw() {
    const el = $('addGuide');
    if (!S) return;
    $('addPick').hidden = true;
    el.hidden = false;
    if (ME && ME.role !== 'admin' && S.kind !== 'game') el.innerHTML = head(KIND[S.kind] + ' 연결', '설치 명령에는 프로젝트 키가 들어 있어 관리자만 볼 수 있습니다.') + '<div class="lim">관리자 계정으로 로그인하거나, 관리자에게 이 화면의 명령을 받아 달라고 하세요.</div>';
    else el.innerHTML = G.VIEWS[S.kind]();
    fill();
    wait();
  }
  // 칸을 고칠 때마다 명령만 다시 만든다 (화면을 새로 그리면 입력하던 자리를 잃는다)
  function fill() {
    const el = $('addGuide'), bad = BAD_NAME.test(S.name);
    const c = G.CODES[S.kind] ? G.CODES[S.kind]() : {};
    for (const pre of el.querySelectorAll('[data-code]')) { pre.textContent = c[pre.dataset.code] || ''; pre.parentNode.classList.toggle('off', bad); }
    for (const b of el.querySelectorAll('[data-copy]')) b.disabled = bad;
    const nm = el.querySelector('[data-in="name"]');
    if (nm) {
      if (S.kind === 'app') nm.placeholder = G.appName();
      nm.classList.toggle('bad', bad);
      let m = nm.parentNode.querySelector('.err');
      if (!m) { m = document.createElement('span'); m.className = 'err'; nm.parentNode.append(m); }
      m.textContent = bad ? '띄어쓰기와 따옴표 · 괄호 · 특수문자는 쓸 수 없습니다. 하이픈(-)으로 이어 주세요.' : '';
    }
    const w = $('addWarn');
    if (w) {
      w.innerHTML = G.warn();
    }
  }

  // ====================================================================
  // 연결됐는지 보여 주기
  // ====================================================================
  function wait() {
    const el = $('addWait');
    if (!S || !el) return;
    const set = (h) => { if (el.dataset.h !== h) { el.dataset.h = h; el.innerHTML = h; } };
    const mine = [...D.targets.values()].filter((t) => t.kind === S.kind && t.last > S.opened);
    const want = G.expected();
    // 이름이 맞는 것 → 이 화면을 연 뒤 새로 나타난 것 순으로 찾는다
    const hit = mine.find((t) => t.name === want && !S.was.has(t.name)) || mine.find((t) => !S.was.has(t.name));
    if (hit) S.found = hit.name;
    if (S.found) {
      const a = S.kind === 'app' ? D.apps[S.found] : null, quiet = a && !a.tx.length;
      const db = S.kind === 'db' ? health(D.targets.get(`db:${S.found}`)) : null;
      if (db && ((D.dbs[S.found] || {}).last || {}).down) return set(`<div class="no"><b>✕ 프로그램은 연결됐지만 DB 에 접속하지 못했습니다</b><div>${esc(downText('db', S.found) || db.reasons.join(' · '))}</div></div>`);
      return set(`<div class="yes"><b>✓ 연결됐습니다 — ${esc(S.found)}</b><div>${quiet ? '아직 들어온 요청이 없습니다. 애플리케이션을 한 번 열어 보면 요청이 나타납니다.' : '데이터가 들어오고 있습니다.'}</div><button class="btn primary" type="button" data-see>${esc(S.found)} 보러 가기</button></div>`);
    }
    if (S.rejected) return set(`<div class="no"><b>✕ 방금 ${esc(S.rejected.from)} 에서 온 데이터를 거부했습니다</b><div>${S.rejected.key ? '프로젝트 키가 맞지 않습니다.' : '프로젝트 키가 없습니다.'} 명령을 이 화면에서 다시 복사해 실행하세요.</div></div>`);
    const same = S.was.has(want) ? `<div>"${esc(want)}" 이름으로 이미 데이터가 들어오고 있습니다. 다른 것을 추가하려면 이름을 바꾸세요.</div>` : '';
    set(`<div class="ing"><i></i><b>연결을 기다리는 중…</b>${same || '<div>명령을 실행하고 몇 초 뒤면 여기에 "연결됐습니다"가 나옵니다.</div>'}</div>`);
  }
  let polled = 0;
  setInterval(() => {
    if (!S || !showing('add') || !$('addWait')) return;
    wait();
    if (S.found || Date.now() - polled < 4000 || !ME || ME.role !== 'admin') return;
    polled = Date.now(); // 키가 틀려 거부한 것이 있는지
    fetch('/api/project').then((r) => (r.ok ? r.json() : Promise.reject())).then((p) => { if (S && p.rejected && p.now - p.rejected.t < 15000 && p.rejected.t - (p.now - Date.now()) > S.opened) S.rejected = p.rejected; else if (S) S.rejected = null; }).catch(() => {});
  }, 1000);
  const downText = (kind, name) => { const t = D.dbs && D.dbs[name]; return kind === 'db' && t && t.error ? t.error : ''; };

  // ====================================================================
  // 누르기 · 입력
  // ====================================================================
  async function copy(text, pre, b) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e) { // http 로 연 화면에는 클립보드 기능이 없다: 글자를 골라 두고 옛 방식으로 복사한다
      const r = document.createRange(); r.selectNodeContents(pre);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
    }
    b.textContent = ok ? '복사했습니다' : 'Ctrl+C 를 누르세요';
    clearTimeout(b.t); b.t = setTimeout(() => { b.textContent = '복사'; }, 2500);
  }
  $('addGuide').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !S) return;
    if ('back' in b.dataset) { window.closeAdd(); if (window.openCatalog) window.openCatalog(); return; }
    if ('see' in b.dataset) return go(S.kind, S.found);
    if (b.dataset.addr) { S.addr = `${scheme()}://${b.dataset.addr}:${P().port}`; return draw(); }
    if (b.dataset.copy) { const pre = b.parentNode.querySelector('pre'); return void copy(pre.textContent, pre, b); }
    if (!b.dataset.set) return;
    const v = b.dataset.v;
    if (b.dataset.set === 'place') { S.place = v; S.os = v === 'here' && P().platform === 'win32' ? 'win' : v === 'here' ? S.os : 'unix'; S.addr = addrOf(v); }
    else if (b.dataset.set === 'dbtype') { S.db.type = v; S.db.port = ''; }
    else S[b.dataset.set] = v;
    draw();
  });
  $('addGuide').addEventListener('input', (e) => {
    const k = e.target.dataset.in;
    if (!k || !S) return;
    const v = e.target.value;
    if (k === 'addr') S.addr = v.trim().replace(/\/+$/, '');
    else if (k.includes('.')) { const [a, c] = k.split('.'); S[a][c] = v; }
    else S[k] = k === 'name' ? v.trim() : v;
    fill();
  });
  $('addGuide').addEventListener('change', (e) => { const k = e.target.dataset.ck; if (k && S) { S[k] = e.target.checked; fill(); } });
  $('addGuide').addEventListener('input', (e) => { if (e.target.id === 'urlAddr') $('urlName').placeholder = hostOf(e.target.value) || 'example.com'; });
  // http:// 를 빼고 적었으면 채운다. 숫자 주소 · 포트가 붙은 주소 · localhost 는 사내 주소일 때가 많아 http 로 본다
  const URL_FAIL = '응답 코드가 400 이상이거나 8초 안에 응답이 없으면 실패로 봅니다. https 주소는 인증서 만료일도 함께 지켜봅니다.';
  const tcpMode = () => { const b = document.querySelector('#urlForm [data-uhow=tcp]'); return !!b && b.getAttribute('aria-pressed') === 'true'; };
  $('addGuide').addEventListener('click', (e) => {
    const b = e.target.closest('[data-uhow]');
    if (!b) return;
    for (const x of b.parentNode.children) x.setAttribute('aria-pressed', x === b);
    const tcp = tcpMode();
    $('urlHow').textContent = tcp ? 'DB · 메일 서버처럼 웹이 아닌 것의 포트에 연결되는지만 봅니다. 아무 내용도 보내지 않습니다.' : '웹페이지나 API 가 제대로 응답하는지 봅니다.';
    $('urlAddr').placeholder = tcp ? '192.168.0.10:5432' : 'https://example.com';
    $('urlFail').textContent = tcp ? '8초 안에 연결되지 않으면 실패로 봅니다.' : URL_FAIL;
    $('urlExpect').closest('label').hidden = tcp;
    $('urlName').placeholder = hostOf($('urlAddr').value) || (tcp ? '192.168.0.10:5432' : 'example.com');
  });
  const withScheme = (v) => (tcpMode() ? (v ? 'tcp://' + v.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '') : v) : !v || /^https?:\/\//i.test(v) ? v : (/^(localhost|\d+(\.\d+){3})([:/]|$)|^[^/]+:\d+/i.test(v) ? 'http://' : 'https://') + v);
  const hostOf = (v) => { if (tcpMode()) return v.trim().replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, ''); try { return new URL(withScheme(v.trim())).hostname; } catch (e) { return ''; } };
  $('addGuide').addEventListener('submit', async (e) => {
    if (e.target.id !== 'urlForm') return;
    e.preventDefault();
    const url = withScheme($('urlAddr').value.trim());
    const name = $('urlName').value.trim() || hostOf(url);
    const r = await postJson('/api/urls', { name, url, interval: Number($('urlEvery').value), slow: Number($('urlSlow').value), expect: tcpMode() ? '' : $('urlExpect').value });
    if (!r.ok) { $('urlMsg').innerHTML = `<span class="st critical">✕ ${esc(r.error || '추가 실패')}</span>`; return; }
    $('urlMsg').innerHTML = '<span class="st ok">✓ 추가했습니다. 첫 확인을 기다리는 중…</span>';
    D.urls[name] = { url, interval: Number($('urlEvery').value), slowMs: Number($('urlSlow').value) || 0, expect: $('urlExpect').value.trim(), checks: [] };
    const t = setInterval(() => { if (D.targets.has(`url:${name}`)) { clearInterval(t); go('url', name); } }, 300);
    setTimeout(() => clearInterval(t), 15000);
  });

  fetch('/api/project').then((r) => (r.ok ? r.json() : Promise.reject())).then((p) => { project = p; if (S) { S.addr = addrOf(S.place); draw(); } window.renderAdd(); }).catch(() => {});
})();
