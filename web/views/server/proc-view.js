// 서버 > 프로세스: 이 서버에서 도는 프로그램 하나하나를 보여 준다. 번호(PID) · 누가 · 어떤 명령으로 · 언제 띄웠고, CPU · 메모리 · 디스크를 얼마나 쓰는지.
//  - 하나씩 보기 / 같은 이름끼리 묶어 보기, 이름 · 명령 · 번호 · 포트로 찾기, 칸 제목을 눌러 정렬
//  - 지난 시각 보기: 1분마다 남겨 둔 기록에서 "그때 CPU 를 쓴 게 무엇이었나"를 찾는다
//  - 한 줄을 누르면 그 자리에서 자세히: 실행 명령 전체, 부모와 자식, 포트, 지난 1시간의 흐름
(() => {
  'use strict';
  const PAGE = 50;
  let data = null, key = '', loading = false, lastAt = 0, sig = '';
  let group = (() => { try { return localStorage.getItem('wProcGroup') === '1'; } catch { return false; } })();
  let sort = ['cpu', -1], find = '', at = 0, shown = PAGE, open = new Set(), trail = {}; // open: 펼친 줄(번호:시작 또는 이름)

  const id = (r) => r.pid + ':' + r.start;
  const io = (r) => (r.io != null ? r.io : (r.rd || 0) + (r.wr || 0));
  const speed = (v) => (v == null ? '–' : v < 1024 ? '0' : fmtBytes(v) + '/s');
  const since = (r) => (r.start ? fmtDur(Math.max(0, ((data.past ? data.t : Date.now()) - r.start) / 1000)) : '–');
  const STATE = { D: ['critical', '디스크를 기다리며 멈춰 있음'], Z: ['warning', '끝났지만 정리되지 않음 (좀비)'], T: ['warning', '멈춰 둠'] };
  const STATE_TEXT = { R: '실행 중', S: '일을 기다리는 중 (정상)', I: '쉬는 중 (정상)', D: '디스크나 장치의 응답을 기다리는 중', Z: '끝났지만 부모 프로세스가 정리하지 않음 (좀비)', T: '멈춰 둠 (신호나 디버거로)', X: '끝나는 중' };
  const who = (r) => (r.user ? esc(r.user) : `<span class="note" title="${esc(/win/i.test(data.os || '') ? '에이전트를 관리자 권한으로 설치하면 보입니다' : '알 수 없음')}">–</span>`);

  // 명령줄에서 "무엇을 돌리는가"만 짧게: java -Xmx2g -jar /opt/a/shop.jar --port 1 → shop.jar, node server.js → server.js
  function brief(r) {
    if (r.svc) return r.svc;
    // 실행 파일 경로(빈칸이 들어 있을 수 있다)를 먼저 떼어 낸다: C:\Program Files\x\a.exe --b → --b
    let c = String(r.cmd || '').trim();
    if (!c) return '';
    if (r.exe && c.toLowerCase().startsWith(r.exe.toLowerCase())) c = c.slice(r.exe.length); else { const m = /^(?:[a-z]:\\|\\\\).*?\.(?:exe|com|scr)(?=\s|$)/i.exec(c); c = m ? c.slice(m[0].length) : c.replace(/^\S+/, ''); }
    c = c.trim();
    const a = [r.name, ...c.split(' ').filter(Boolean)];
    const base = (p) => p.split(/[\\/]/).pop();
    const jar = a.indexOf('-jar');
    if (jar > 0 && a[jar + 1]) return base(a[jar + 1]);
    const n = r.name.toLowerCase();
    if (/^(java|javaw)$/.test(n)) { for (let i = 1; i < a.length; i++) { if (/^-(cp|classpath|p|-module-path)$/.test(a[i])) { i++; continue; } if (!a[i].startsWith('-')) return a[i]; } return ''; }
    if (/^(node|nodejs|python[\d.]*|pythonw|php|ruby|perl|sh|bash|powershell|pwsh)$/.test(n)) { const m = a.indexOf('-m'); if (m > 0 && /^python/.test(n)) return '-m ' + (a[m + 1] || ''); const f = a.slice(1).find((x) => /\.(m?[jt]s|c?js|py|php|rb|pl|sh|ps1)$/i.test(x)); if (f) return base(f); }
    return c.length > 90 ? c.slice(0, 88) + '…' : c;
  }

  const SORT = { name: (r) => r.name.toLowerCase(), pid: (r) => r.pid, user: (r) => r.user || '~', cpu: (r) => r.cpu, mem: (r) => r.mem, io, thr: (r) => r.thr || 0, gpu: (r) => r.gpu || 0, start: (r) => -(r.start || 0), n: (r) => r.n || 1 };
  function order(list) {
    const f = SORT[sort[0]] || SORT.cpu;
    return [...list].sort((a, b) => { const x = f(a), y = f(b); return (x < y ? -1 : x > y ? 1 : b.cpu - a.cpu || b.mem - a.mem || a.pid - b.pid) * (x === y ? 1 : sort[1]); });
  }
  function matches(r, q) {
    if (!q) return true;
    if (/^:\d+$/.test(q)) return (r.ports || []).includes(Number(q.slice(1)));
    return String(r.pid) === q || [r.name, r.cmd, r.user, r.svc, r.ctr, r.exe].some((v) => v && String(v).toLowerCase().includes(q)) || (/^\d+$/.test(q) && (r.ports || []).includes(Number(q)));
  }

  const th = (k, label, cls = '', tip = '') => `<th class="${cls}" aria-sort="${sort[0] === k ? (sort[1] < 0 ? 'descending' : 'ascending') : 'none'}"${tip ? ` title="${esc(tip)}"` : ''}><button type="button" class="thb" data-psort="${k}">${label}${sort[0] === k ? (sort[1] < 0 ? ' ▼' : ' ▲') : ''}</button></th>`;
  const bar = (v, max, text) => `<div class="mini" style="grid-template-columns:minmax(24px,1fr) 62px"><div class="track"><div class="fill" style="width:${Math.min(100, max ? (v / max) * 100 : 0)}%${v > 0 ? ';min-width:2px' : ''}"></div></div><span>${text}</span></div>`;

  function detail(r) {
    const cores = data.cpuCount || 1, win = /win/i.test(data.os || ''), parent = data.rows.find((x) => x.pid === r.ppid && (!r.start || !x.start || x.start <= r.start + 1000));
    const kids = data.rows.filter((x) => x.ppid === r.pid && x.pid !== r.pid && (!r.start || !x.start || x.start >= r.start - 1000));
    const link = (x) => `<button type="button" class="lnk" data-pgo="${x.pid}"><b>${esc(x.name)}</b> <span class="mono">${x.pid}</span></button>`;
    const app = (data.apps || {})[r.pid];
    const rows = [
      ['PID', `<span class="mono">${r.pid}</span>`],
      ['상태', r.st ? esc(STATE_TEXT[r.st] || r.st) : ''],
      ['띄운 사용자', r.user ? esc(r.user) : win && !data.past ? '<span class="note">볼 수 없음 · 에이전트를 관리자 권한으로 설치하면 보입니다</span>' : ''],
      ['시작한 시각', r.start ? `${fmtStamp(r.start)} <span class="note">${since(r)}째 실행 중</span>` : ''],
      ['부모 프로세스', parent ? link(parent) : r.ppid ? `<span class="mono">${r.ppid}</span> <span class="note">지금은 없음</span>` : ''],
      ['띄운 프로세스', kids.length ? kids.slice(0, 12).map(link).join(' ') + (kids.length > 12 ? ` <span class="note">외 ${kids.length - 12}개</span>` : '') : ''],
      ['서비스', r.svc ? esc(r.svc) : ''],
      ['컨테이너', r.ctr ? `<span class="mono">${esc(r.ctr)}</span>` : ''],
      ['CPU', `${r.cpu.toFixed(2)}% <span class="note">서버 전체에서${cores > 1 ? ` · 코어 하나로 치면 ${(r.cpu * cores).toFixed(0)}%` : ''}</span>`],
      ['메모리', `${fmtBytes(r.mem)}${data.memTotal ? ` <span class="note">전체의 ${((r.mem / data.memTotal) * 100).toFixed(1)}%</span>` : ''}${r.swap ? ` · 스왑으로 밀려난 것 ${fmtBytes(r.swap)}` : ''}`],
      ['읽기 · 쓰기', data.past ? `${speed(r.io)}` : r.rd == null ? (r.fds == null && !win ? '<span class="note">볼 수 없음 · 에이전트를 root 권한으로 돌리면 보입니다</span>' : '') : `읽기 ${speed(r.rd)} · 쓰기 ${speed(r.wr)}${win ? ' <span class="note">디스크 · 네트워크 · 장치를 모두 합한 양</span>' : ''}`],
      ['스레드', r.thr ? `${r.thr}개` : ''],
      [win ? '열어 둔 핸들' : '열어 둔 파일', r.fds != null ? `${r.fds.toLocaleString()}개` : ''],
      ['열어 둔 포트', (r.ports || []).length ? r.ports.map((p) => `<span class="mono">${p}</span>`).join(', ') : ''],
      ['맺고 있는 연결', r.conns ? `${r.conns}개 <button type="button" class="lnk" data-pconns="1">누구와 맺었는지 보기</button>` : ''],
    ].filter(([, v]) => v);
    return `<div class="pdt">
      ${app ? `<div class="pdapp">이 프로세스는 모니터링 중인 애플리케이션 <button type="button" class="lnk" data-papp="${esc(app)}"><b>${esc(app)}</b></button> 입니다. 누르면 요청 · SQL 을 봅니다.</div>` : ''}
      <dl class="kv pdkv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
      <div class="pdcmd"><div class="note">실행 명령 ${r.cmd ? '<button type="button" class="chip" data-pcopy="1">복사</button>' : ''}</div><pre>${r.cmd ? esc(r.cmd) : '<span class="note">볼 수 없음</span>'}</pre>
        ${r.exe ? `<div class="note">실행 파일 <span class="mono">${esc(r.exe)}</span></div>` : ''}${r.cwd ? `<div class="note">작업 폴더 <span class="mono">${esc(r.cwd)}</span></div>` : ''}</div>
      <div class="pdg"><div class="note">지난 1시간 CPU <span id="pgNote"></span></div><canvas class="line" id="pgCpu"></canvas><div class="note">지난 1시간 메모리</div><canvas class="line" id="pgMem"></canvas></div>
    </div>`;
  }

  const cols = () => ({ gpu: data.rows.some((r) => r.gpu >= 0.5), thr: !data.past });
  function row(r, max, c, child) {
    const on = open.has(id(r)), st = STATE[r.st], app = (data.apps || {})[r.pid], sub = brief(r), n = 7 + (c.gpu ? 1 : 0) + (c.thr ? 1 : 0);
    return `<tr class="pr${on ? ' on' : ''}${child ? ' ch' : ''}" data-prow="${id(r)}" tabindex="0" aria-expanded="${on}"><td class="pn"><b>${esc(r.name)}</b>${app ? ` <span class="badge" style="background:var(--blue)">${esc(app)}</span>` : ''}${st ? ` <span class="st ${st[0]}">${st[0] === 'critical' ? '✕' : '!'} ${st[1]}</span>` : ''}${sub ? `<div class="note ps" title="${esc(r.cmd || sub)}">${esc(sub)}</div>` : ''}</td>` +
      `<td class="num mono" data-l="PID">${r.pid}</td><td class="pu" data-l="사용자">${who(r)}</td><td data-l="CPU">${bar(r.cpu, max.cpu, r.cpu.toFixed(1) + '%')}</td><td data-l="메모리">${bar(r.mem, max.mem, fmtBytes(r.mem))}</td>${c.gpu ? `<td class="num" data-l="GPU">${r.gpu >= 0.5 ? r.gpu.toFixed(0) + '%' : '–'}</td>` : ''}` +
      `<td class="num" data-l="읽기·쓰기">${r.rd == null && r.io == null ? '–' : speed(io(r))}</td>${c.thr ? `<td class="num" data-l="스레드">${r.thr || '–'}</td>` : ''}<td class="num" data-l="실행 시간" title="${r.start ? esc(fmtStamp(r.start)) + '에 시작' : ''}">${since(r)}</td></tr>` + (on ? `<tr class="pd"><td colspan="${n}">${detail(r)}</td></tr>` : '');
  }
  function groups(list) {
    const m = new Map();
    for (const r of list) { const g = m.get(r.name) || { name: r.name, pid: r.pid, cpu: 0, mem: 0, gpu: 0, io: 0, thr: 0, start: r.start, n: 0, rows: [] }; g.cpu += r.cpu; g.mem += r.mem; g.gpu = Math.min(100, g.gpu + (r.gpu || 0)); g.io += io(r); g.thr += r.thr || 0; g.start = Math.min(g.start || r.start, r.start || g.start); g.n++; g.rows.push(r); m.set(r.name, g); }
    return [...m.values()];
  }

  function verdict(list) {
    const cpu = [...list].sort((a, b) => b.cpu - a.cpu)[0], g = groups(list), mem = [...g].sort((a, b) => b.mem - a.mem)[0], sick = list.filter((r) => STATE[r.st]);
    if (!cpu) return '';
    const name = (r) => { const b = brief(r); return `<b>${esc(r.name)}</b>${b && b.length < 60 ? ` <span class="note">${esc(b)}</span>` : ''}`; };
    return (data.past ? `<b>${fmtStamp(data.t)}</b> 무렵 ` : '') + (cpu.cpu >= 1 ? `CPU를 가장 많이 ${data.past ? '쓴' : '쓰는'} 것은 ${name(cpu)} (${cpu.cpu.toFixed(1)}%)` : `CPU를 눈에 띄게 ${data.past ? '쓴' : '쓰는'} 프로세스는 없`) + (cpu.cpu >= 1 ? '이고, ' : `${data.past ? '었' : ''}고, `) +
      `메모리를 가장 많이 ${data.past ? '쓴' : '쓰는'} 프로그램은 <b>${esc(mem.name)}</b>${mem.n > 1 ? ` ${mem.n}개` : ''} (${fmtBytes(mem.mem)}${data.memTotal ? `, 전체의 ${((mem.mem / data.memTotal) * 100).toFixed(0)}%` : ''})입니다.` +
      (sick.length ? ` <span class="st ${sick.some((r) => r.st === 'D') ? 'critical' : 'warning'}">! ${sick.length}개</span>는 멈춰 있거나 정리되지 않았습니다: ${sick.slice(0, 3).map((r) => `${esc(r.name)} ${r.pid}`).join(', ')}` : '');
  }

  const localIn = (t) => { const d = new Date(t), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
  function shell() {
    $('procBox').innerHTML = `<div class="verdict" id="pvSay"></div>
      <div class="panel" style="margin-top:10px">
        <div class="pvbar">
          <div class="seg" role="group" aria-label="보는 방식"><button type="button" class="chip" data-pmode="0">하나씩</button><button type="button" class="chip" data-pmode="1">같은 이름끼리</button></div>
          <input class="inp" id="pvFind" type="search" placeholder="이름 · 명령 · PID · 포트로 찾기" aria-label="프로세스 찾기" autocomplete="off">
          <span class="pvat"><button type="button" class="chip" data-pstep="-1" aria-label="앞 기록" title="앞 기록">◀</button><input class="inp" id="pvAt" type="datetime-local" aria-label="지난 시각"><button type="button" class="chip" data-pstep="1" aria-label="다음 기록" title="다음 기록">▶</button><button type="button" class="chip" data-pnow="1">지금</button></span>
          <span class="note" id="pvNote"></span>
        </div>
        <div id="pvList"></div>
      </div>`;
    $('pvFind').value = find;
  }
  function render(force) {
    if (!showing('server-proc') || !$('procBox')) return;
    if (!$('pvList')) shell();
    document.querySelectorAll('#procBox [data-pmode]').forEach((b) => b.setAttribute('aria-pressed', String((b.dataset.pmode === '1') === group)));
    document.querySelector('#procBox [data-pnow]').setAttribute('aria-pressed', String(!at));
    if (document.activeElement !== $('pvAt')) $('pvAt').value = localIn(at || (data && data.t) || Date.now());
    if (!data) { $('pvSay').innerHTML = ''; $('pvList').innerHTML = '<div class="empty">불러오는 중…</div>'; return; }
    if (!data.rows.length) {
      $('pvSay').innerHTML = '';
      $('pvNote').textContent = '';
      const old = (SV().procs.list || []).length > 0;
      $('pvList').innerHTML = data.past
        ? `<div class="empty">이 시각의 기록이 없습니다.${data.first ? ` 기록은 ${fmtStamp(data.first)}부터 있습니다.` : ' 새 에이전트가 1분마다 남기기 시작하면 볼 수 있습니다.'}<br>${data.prev ? `<button type="button" class="chip" data-pto="${data.prev}">바로 앞 기록 ${fmtStamp(data.prev)}</button> ` : ''}${data.next ? `<button type="button" class="chip" data-pto="${data.next}">바로 뒤 기록 ${fmtStamp(data.next)}</button>` : ''}</div>`
        : old ? `<div class="empty" style="line-height:1.8">이 서버의 에이전트가 예전 버전이라 프로세스 하나하나의 정보(PID · 사용자 · 실행 명령)를 보내지 않습니다.<br>서버에서 등록 명령을 다시 실행하면 새 버전으로 바뀝니다. 그때까지는 이름별 합계만 보입니다.</div>${oldTable()}`
          : '<div class="empty">프로세스 정보를 모으는 중입니다. 20초쯤 걸립니다.</div>';
      return;
    }
    const q = find.trim().toLowerCase(), list = data.rows.filter((r) => matches(r, q)), c = cols();
    const top = group ? order(groups(list)) : order(list), max = { cpu: 100, mem: data.memTotal || Math.max(1, ...top.map((r) => r.mem)) }; // 막대의 끝은 서버 전체. 목록에서 가장 큰 값을 끝으로 하면 1% 도 꽉 차 보인다
    $('pvSay').innerHTML = verdict(data.rows);
    $('pvNote').textContent = data.past ? `그 1분의 평균 · 많이 쓴 ${data.rows.length}개만 남아 있습니다${data.n ? ` (그때 ${data.n}개 실행 중)` : ''}` : `${q ? `${list.length}개 찾음 · ` : ''}전체 ${data.rows.length + (data.lack || 0)}개${data.lack ? ` 중 ${data.lack}개는 아직 이름을 받지 못해 빠져 있습니다 (1분 안에 나옵니다)` : ''} · ${fmtTime(data.t)} 기준, 10초마다 새로 읽음`;
    const head = group
      ? `<tr>${th('name', '프로그램')}${th('n', '개수', 'num')}${th('cpu', 'CPU', 'w22')}${th('mem', '메모리', 'w22')}${c.gpu ? th('gpu', 'GPU', 'num') : ''}${th('io', '읽기 · 쓰기', 'num')}${c.thr ? th('thr', '스레드', 'num') : ''}</tr>`
      : `<tr>${th('name', '프로그램')}${th('pid', 'PID', 'num', '프로세스 번호')}${th('user', '사용자')}${th('cpu', 'CPU', 'w16', '서버 전체(모든 코어)를 100%로 본 사용률')}${th('mem', '메모리', 'w16')}${c.gpu ? th('gpu', 'GPU', 'num') : ''}${th('io', '읽기 · 쓰기', 'num', '1초에 읽고 쓴 양')}${c.thr ? th('thr', '스레드', 'num') : ''}${th('start', '실행 시간', 'num', '언제부터 떠 있었는지')}</tr>`;
    const body = top.slice(0, shown).map((g) => {
      if (!group) return row(g, max, c);
      const on = open.has('g:' + g.name), subs = [...new Set(g.rows.map(brief).filter(Boolean))];
      const tr = `<tr class="pr${on ? ' on' : ''}" data-pgrp="${esc(g.name)}" tabindex="0" aria-expanded="${on}"><td class="pn"><b>${esc(g.name)}</b>${subs.length ? `<div class="note ps">${esc(subs.slice(0, 4).join(' · '))}${subs.length > 4 ? ` 외 ${subs.length - 4}` : ''}</div>` : ''}</td><td class="num" data-l="개수">${g.n}개</td><td data-l="CPU">${bar(g.cpu, max.cpu, g.cpu.toFixed(1) + '%')}</td><td data-l="메모리">${bar(g.mem, max.mem, fmtBytes(g.mem))}</td>${c.gpu ? `<td class="num" data-l="GPU">${g.gpu >= 0.5 ? g.gpu.toFixed(0) + '%' : '–'}</td>` : ''}<td class="num" data-l="읽기·쓰기">${speed(g.io)}</td>${c.thr ? `<td class="num" data-l="스레드">${g.thr || '–'}</td>` : ''}</tr>`;
      return tr + (on ? `<tr class="pd"><td colspan="8"><table class="pt sub"><thead><tr><th>프로그램</th><th class="num">PID</th><th>사용자</th><th class="w16">CPU</th><th class="w16">메모리</th>${c.gpu ? '<th class="num">GPU</th>' : ''}<th class="num">읽기 · 쓰기</th>${c.thr ? '<th class="num">스레드</th>' : ''}<th class="num">실행 시간</th></tr></thead><tbody>${order(g.rows).slice(0, 100).map((r) => row(r, max, c, true)).join('')}</tbody></table>${g.rows.length > 100 ? `<div class="note">${g.rows.length}개 가운데 100개만 보여 줍니다. 위에서 이름이나 번호로 찾으세요.</div>` : ''}</td></tr>` : '');
    }).join('');
    const html = top.length ? `<table class="pt"><thead>${head}</thead><tbody>${body}</tbody></table>${top.length > shown ? `<div style="text-align:center;margin-top:10px"><button type="button" class="chip" data-pmore="1">${top.length - shown}개 더 보기</button></div>` : ''}` : `<div class="empty">"${esc(find)}" 에 맞는 프로세스가 없습니다.</div>`;
    if (!force && html === sig) return;
    sig = html;
    const y = document.querySelector('.body').scrollTop, focus = document.activeElement && document.activeElement.closest && document.activeElement.closest('#pvList [data-prow], #pvList [data-pgrp]');
    const fk = focus && (focus.dataset.prow ? `[data-prow="${focus.dataset.prow}"]` : `[data-pgrp="${CSS.escape(focus.dataset.pgrp)}"]`);
    $('pvList').innerHTML = html;
    document.querySelector('.body').scrollTop = y;
    if (fk) { const f = $('pvList').querySelector(fk); if (f) f.focus({ preventScroll: true }); }
    draw();
  }
  function oldTable() {
    return `<table class="pt"><thead><tr><th>프로그램</th><th class="num">개수</th><th class="num">CPU</th><th class="num">메모리</th></tr></thead><tbody>${(SV().procs.list || []).map((p) => `<tr><td><b>${esc(p.name)}</b></td><td class="num">${p.count}개</td><td class="num">${p.cpu.toFixed(1)}%</td><td class="num">${fmtBytes(p.mem)}</td></tr>`).join('')}</tbody></table>`;
  }

  // ---------- 펼친 줄의 그래프 ----------
  let charted = null, span = { from: 0, to: 0 };
  const pts = (i) => (((trail[charted] || {}).points || []).map((p) => ({ t: p[0], v: p[i] })));
  function draw() {
    if (!$('pgCpu')) { charted = null; return; }
    const k = [...open].find((x) => /^\d+:/.test(x) && data.rows.some((r) => id(r) === x));
    if (!k) return;
    charted = k;
    const r = data.rows.find((x) => id(x) === k), to = data.past ? data.t + 1800000 : Date.now();
    span = { from: to - 3600000, to };
    const own = () => ({ from: span.from, to: span.to, past: true });
    lineChart('pgCpu', () => pts(1), { own, min: 1, fmt: (v) => v + '%', tip: (v) => `${v.toFixed(2)}%` });
    lineChart('pgMem', () => pts(2).map((p) => ({ t: p.t, v: p.v == null ? null : p.v / 1048576 })), { own, min: 10, fmt: (v) => `${v}`, tip: (v) => fmtBytes(v * 1048576) });
    const T = trail[k] || (trail[k] = { at: 0, points: [] });
    if (Date.now() - T.at > 30000) {
      T.at = Date.now();
      fetch(`/api/server/${encodeURIComponent(cur.name)}/procs?pid=${r.pid}&start=${r.start}&from=${span.from}&to=${span.to}`).then((x) => (x.ok ? x.json() : null)).catch(() => null).then((j) => {
        if (!j) return;
        T.points = [...j.points.filter((p) => p[1] != null), ...(data.past ? [] : T.points.filter((p) => p[4]))].sort((a, b) => a[0] - b[0]);
        window.dispatchEvent(new Event('resize'));
        note(T);
      });
    }
    note(T);
  }
  const note = (T) => { if ($('pgNote')) $('pgNote').textContent = T.points.length < 2 ? '· 많이 쓴 때만 1분마다 남기므로 아직 기록이 거의 없습니다. 이 화면을 열어 두면 10초마다 이어집니다' : '· 빈 곳은 거의 쓰지 않은 때입니다'; };

  async function load(force) {
    if (!showing('server-proc') || loading) return;
    const k = cur.name;
    if (k !== key) { data = null; key = k; sig = ''; open = new Set(); trail = {}; shown = PAGE; if (!pendingAt) at = 0; pendingAt = 0; render(true); }
    else if (!force && (at ? data : Date.now() - lastAt < 5000)) return;
    loading = true;
    const want = at;
    const r = await fetch(`/api/server/${encodeURIComponent(k)}/procs${want ? '?at=' + want : ''}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    loading = false;
    lastAt = Date.now();
    if (k !== cur.name || want !== at) return load(true);
    if (!r) return;
    const fresh = !data || data.t !== r.t || force;
    data = r;
    // 펼쳐 둔 프로세스는 10초마다 온 값을 그래프에 이어 붙인다 (서버에는 1분 평균만 남는다)
    if (!r.past) for (const x of r.rows) if (open.has(id(x)) && trail[id(x)]) { const T = trail[id(x)]; if (!T.points.length || T.points.at(-1)[0] < r.t) T.points.push([r.t, x.cpu, x.mem, 0, 1]); if (T.points.length > 800) T.points.shift(); }
    if (fresh) render(force);
  }

  // 다른 화면에서 "그때의 프로세스"로 건너온다
  let pendingAt = 0;
  function showAt(name, t) { at = t || 0; pendingAt = 1; key = ''; go('server', name, 'proc'); load(true); }
  // 다른 화면에서 프로그램 이름을 누르면 그 이름의 프로세스만 골라 보여 준다. t 를 주면 그때의 것
  function showNamed(q, t) { find = q || ''; shown = PAGE; if ($('pvFind')) $('pvFind').value = find; showAt(cur.name, t || 0); }
  const setAt = (t) => { at = t; sig = ''; data = t ? data : null; load(true); };

  const toggle = (k) => { if (open.has(k)) open.delete(k); else { if (/^\d+:/.test(k)) for (const x of [...open]) if (/^\d+:/.test(x)) open.delete(x); open.add(k); } render(true); };
  document.addEventListener('click', async (e) => {
    const box = e.target.closest('#procBox');
    if (!box) { const q = e.target.closest('[data-procq]'); if (q) { e.preventDefault(); return showNamed(q.dataset.procq); } const j = e.target.closest('[data-procat]'); if (j) { e.preventDefault(); showAt(cur.name, Number(j.dataset.procat)); } return; }
    const hit = (s) => e.target.closest(s);
    let b;
    if ((b = hit('[data-psort]'))) { const k = b.dataset.psort; sort = sort[0] === k ? [k, -sort[1]] : [k, k === 'name' || k === 'user' || k === 'pid' ? 1 : -1]; return render(true); }
    if ((b = hit('[data-pmode]'))) { group = b.dataset.pmode === '1'; shown = PAGE; try { localStorage.setItem('wProcGroup', group ? '1' : '0'); } catch { /* 이번만 */ } return render(true); }
    if (hit('[data-pmore]')) { shown += 100; return render(true); }
    if (hit('[data-pnow]')) return setAt(0);
    if ((b = hit('[data-pto]'))) return setAt(Number(b.dataset.pto));
    if ((b = hit('[data-pstep]'))) {
      const d = Number(b.dataset.pstep);
      if (!data || !data.past) return d < 0 ? setAt(Date.now() - 60000) : undefined;
      const t = d < 0 ? data.prev : data.next;
      return t ? setAt(t) : d > 0 ? setAt(0) : undefined;
    }
    if (hit('[data-pconns]')) return go('server', cur.name, 'conns');
    if ((b = hit('[data-papp]'))) return go('app', b.dataset.papp);
    if ((b = hit('[data-pgo]'))) {
      const r = data.rows.find((x) => x.pid === Number(b.dataset.pgo));
      if (!r) return;
      if (group) open.add('g:' + r.name); else if (!data.rows.filter((x) => matches(x, find.trim().toLowerCase())).includes(r)) { find = ''; $('pvFind').value = ''; }
      if (!group) shown = Math.max(shown, order(data.rows).indexOf(r) + 1);
      open.delete(id(r)); toggle(id(r));
      const el = $('pvList').querySelector(`[data-prow="${id(r)}"]`); if (el) el.scrollIntoView({ block: 'center' });
      return;
    }
    if ((b = hit('[data-pcopy]'))) {
      const t = b.closest('.pdcmd').querySelector('pre').textContent;
      try { await navigator.clipboard.writeText(t); b.textContent = '✓ 복사했습니다'; } catch { const s = getSelection(), g = document.createRange(); g.selectNodeContents(b.closest('.pdcmd').querySelector('pre')); s.removeAllRanges(); s.addRange(g); b.textContent = 'Ctrl+C 를 누르세요'; }
      return;
    }
    if (hit('.pdt')) return;
    if ((b = hit('[data-prow]'))) return toggle(b.dataset.prow);
    if ((b = hit('[data-pgrp]'))) return toggle('g:' + b.dataset.pgrp);
  });
  document.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches('#procBox [data-prow], #procBox [data-pgrp]')) { e.preventDefault(); toggle(e.target.dataset.prow || 'g:' + e.target.dataset.pgrp); } });
  document.addEventListener('input', (e) => { if (e.target.id === 'pvFind') { find = e.target.value; shown = PAGE; render(true); } });
  document.addEventListener('change', (e) => { if (e.target.id === 'pvAt' && e.target.value) { const t = new Date(e.target.value).getTime(); if (t) setAt(t > Date.now() - 45000 ? 0 : t); } });
  setInterval(load, 1000);
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches && e.target.matches('[data-procq]')) { e.preventDefault(); showNamed(e.target.dataset.procq); } });
  window.procView = { render: () => load(), showAt, showNamed, brief };
})();
