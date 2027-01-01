// 종류별 보고서: 서버 · 애플리케이션 · 데이터베이스 · 브라우저 · URL · 네트워크 장비 · 미들웨어 · 알림.
// 종류마다 볼 것이 다르지만 모양은 하나다: 결론 한 줄 → 숫자 타일 → 표 · 막대 · 날짜별 칸. 화면과 메일과 CSV 가 같은 결과를 쓴다.
// 칸(cell)은 글자이거나 { v: 글자, lv: 'warning' | 'critical', d: 앞 기간보다 몇 %, up: 늘면 나쁜 값, note: 덧붙임, mono, go: [종류, 이름] }.
const { hideDeep } = require('../core/secrets');
const KINDS = { all: '종합', server: '서버', app: '애플리케이션', db: '데이터베이스', web: '브라우저', url: 'URL', net: '네트워크 장비', mw: '미들웨어', alert: '알림' };
const HOUR = 3600000, DAY = 86400000;
const diskPct = require('../core/disk');

const num = (v, d = 0) => (Number(v) || 0).toLocaleString('ko-KR', { minimumFractionDigits: 0, maximumFractionDigits: d });
const ms = (v) => (v == null || !Number.isFinite(Number(v)) ? '–' : v >= 60000 ? `${Math.floor(v / 60000)}분 ${Math.round((v % 60000) / 1000)}초` : v >= 1000 ? (v / 1000).toFixed(2) + '초' : v >= 10 || !v ? Math.round(v) + 'ms' : Number(v).toFixed(1) + 'ms');
const pct = (v, d = 0) => (v == null ? '–' : Number(v).toFixed(d) + '%');
const bytes = (b) => { let v = Number(b) || 0, i = 0; const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']; while (v >= 1024 && i < 5) { v /= 1024; i++; } return `${v >= 100 || !i ? Math.round(v) : v.toFixed(1)} ${u[i]}`; };
const bps = (b) => { let v = Number(b) || 0, i = 0; const u = ['bps', 'Kbps', 'Mbps', 'Gbps', 'Tbps']; while (v >= 1000 && i < 4) { v /= 1000; i++; } return `${v >= 100 || !i ? Math.round(v) : v.toFixed(1)} ${u[i]}`; };
const long = (v) => { const m = Math.round(v / 60000); return v < 60000 ? `${Math.max(1, Math.round(v / 1000))}초` : m < 60 ? `${m}분` : m < 1440 ? `${Math.floor(m / 60)}시간${m % 60 ? ` ${m % 60}분` : ''}` : `${Math.floor(m / 1440)}일${Math.floor((m % 1440) / 60) ? ` ${Math.floor((m % 1440) / 60)}시간` : ''}`; };
const p2 = (n) => String(n).padStart(2, '0');
const at = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${p2(d.getHours())}:${p2(d.getMinutes())}`; };
const LV = { critical: '심각', serious: '경고', warning: '주의' };

// 앞 기간: 일간은 어제, 주간은 지난주, 월간은 지난달의 "같은 만큼". (오늘 오후 3시까지를 어제 오후 3시까지와 견준다)
function shiftOf(from, to, unit) {
  const d = new Date(from), back = unit === 'day' ? 1 : unit === 'week' ? 7 : 0;
  let pf = from - (to - from);
  if (back) pf = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back, d.getHours(), d.getMinutes()).getTime();
  else if (unit === 'month') {
    pf = new Date(d.getFullYear(), d.getMonth() - 1, d.getDate()).getTime();
    if (to >= new Date(d.getFullYear(), d.getMonth() + 1, d.getDate()).getTime()) return [pf, from]; // 다 지난 달은 날수가 달라도 지난달 전체와 견준다
  }
  // 지난달이 더 짧으면(3월 31일까지 ↔ 2월) 이번 기간과 겹치지 않는 데까지만
  return [pf, Math.min(from, pf + (to - from))];
}

const { upText } = require('../core/pct');
module.exports = function createKinds({ storage, targets, servers, limit }) {
  const db = storage.db;
  const has = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  const all = (sql, ...a) => hideDeep(db.prepare(sql).all(...a), false); // 가리기 전에 저장한 에러 · SQL · 알림이 있을 수 있다
  const one = (sql, ...a) => db.prepare(sql).get(...a) || {};
  const lim = (kind, name, key, def) => { const r = limit ? limit(kind, name, key) : null; return r && Number(r.value) > 0 ? Number(r.value) : def; };
  const diff = (now, was) => (was > 0 && now != null && Number.isFinite(now / was) ? Math.round((now / was - 1) * 100) : undefined);
  const lv = (v, warn, crit) => (v == null ? undefined : crit != null && v >= crit ? 'critical' : v >= warn ? 'warning' : undefined);

  function build(kind, name, from, to, unit) {
    const len = to - from, [pf, pt] = shiftOf(from, to, unit), kept = Date.now() - storage.keepMs;
    const step = len <= 2 * DAY ? HOUR : DAY, off = new Date(from).getTimezoneOffset() * 60000;
    const cell = (t) => Math.floor((t - off) / step) * step + off, slots = [];
    for (let t = cell(from); t < to; t += step) slots.push(t);
    const lab = (t) => { const d = new Date(t); return step === DAY ? `${d.getMonth() + 1}/${d.getDate()}` : slots.length > 24 ? `${d.getDate()}일 ${d.getHours()}시` : `${d.getHours()}시`; };
    const C = {
      from, to, pf, pt, len, step, off, slots, lab, cell, kept,
      B: `CAST((t - ${off}) / ${step} AS INTEGER) * ${step} + ${off}`, // 표의 칸(1시간 또는 하루)
      BM: `CAST((minute - ${off}) / ${step} AS INTEGER) * ${step} + ${off}`,
      old: pf >= kept - HOUR, // 앞 기간의 기록이 아직 남아 있는가 (서버 · 애플리케이션의 요약은 더 오래 남는다)
      list: [...targets.values()].filter((t) => t.kind === kind && (!name || t.name === name)).sort((a, b) => a.name.localeCompare(b.name)),
    };
    const out = { kind, name: name || '', title: KINDS[kind], from, to, pf, pt, step, tiles: [], sections: [], worst: [], targets: C.list.length, keptFrom: 0, empty: false };
    // 보관 기간보다 앞을 물었으면 어디부터 있는지 알려 준다 (서버 · 애플리케이션 · 알림의 요약은 더 오래 남는다)
    const floor = ['server', 'app', 'alert'].includes(kind) ? Date.now() - storage.keep().longDays * DAY : kept;
    if (from < floor - HOUR) out.keptFrom = floor;
    MAKE[kind](C, out, name);
    out.worst = out.worst.slice(0, 6);
    out.ok = !out.worst.length;
    out.sections = out.sections.filter(Boolean);
    return out;
  }

  // ---------- 공통 조각 ----------
  const table = (title, note, heads, rows, empty) => (rows.length || empty ? { type: 'table', title, note, heads: heads.map((h) => (Array.isArray(h) ? h : [h, 0])), rows, empty } : null);
  // 대상 × 날짜(시간) 칸. 값이 클수록 진하게 칠한다. get(이름, 칸) → { v: 글자, k: 0~1 진하기, lv }
  const grid = (C, title, note, get) => ({ type: 'grid', title, note, heads: C.slots.map(C.lab), rows: C.list.map((t) => ({ name: t.name, cells: C.slots.map((s) => get(t.name, s) || null) })) });
  const bars = (title, note, C, charts) => ({ type: 'bars', title, note, step: C.step, charts: charts.map(([name, f, get, tone]) => ({ name, tone: tone || 'blue', rows: C.slots.map((t) => { const v = get(t); return { t, v: v == null ? null : v, s: v == null ? '' : f(v) }; }) })) });
  const group = (rows, key) => { const m = new Map(); for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return m; };
  // 알림: 문제 하나를 한 건으로 센다 (발생~해소)
  const probs = (from, to, kind, name) => all(`SELECT * FROM incidents WHERE t >= ? AND t < ?${kind ? ' AND tkind = ?' : ''}${name ? ' AND tname = ?' : ''} ORDER BY t DESC`, ...[from, to, kind, name].filter((x) => x !== undefined && x !== '' && x !== null));
  const probCount = (from, to, kind, name) => Number(one(`SELECT count(*) AS n FROM incidents WHERE t >= ? AND t < ?${kind ? ' AND tkind = ?' : ''}${name ? ' AND tname = ?' : ''}`, ...[from, to, kind, name].filter((x) => x !== undefined && x !== '' && x !== null)).n) || 0;
  const hadLog = (C) => { const t = Number(one('SELECT min(t) AS t FROM incidents').t) || Infinity; return t <= C.pf + C.len * 0.05; }; // 앞 기간의 (거의) 처음부터 알림 기록이 있었나. 없던 때와 견주면 "크게 늘었다"가 된다
  const probRow = (r) => [at(r.t), { v: LV[r.level] || r.level, lv: r.level === 'warning' ? 'warning' : 'critical' }, r.tname ? { v: r.tname, go: [r.tkind, r.tname] } : '–', { v: r.title, note: r.detail || '' }, r.once ? '한 번' : r.until ? long(r.until - r.t) : { v: '이어지는 중', lv: 'warning' }];
  const probTable = (list) => table('알림', list.length > 30 ? `최근 30건만 보여 줍니다 (전체 ${num(list.length)}건)` : '문제 하나를 한 줄로 적었습니다', ['언제', '등급', '대상', '내용', ['이어진 시간', 1]], list.slice(0, 30).map(probRow), '이 기간에는 알림이 없었습니다.');
  const probTile = (C, list, kind, name) => { const was = hadLog(C) ? probCount(C.pf, C.pt, kind, name) : null, c = (l) => list.filter((x) => x.level === l).length; return ['알림', num(list.length), '건', `심각 ${c('critical')} · 경고 ${c('serious')} · 주의 ${c('warning')}${was == null ? '' : ` · 앞 기간 ${num(was)}건`}`, c('critical') ? 'critical' : list.length ? 'warning' : 'ok']; };
  const near = (v) => (v > 0 && v < 1 ? '1% 미만' : v > 99 && v < 100 ? '99% 이상' : pct(v)); // 조금 온 것을 0% 라고 하지 않는다
  const gone = (out, C, name, mins, t0) => { const c = Math.min(100, (mins / Math.max(1, Math.round((C.to - Math.max(C.from, t0 || 0)) / 60000))) * 100); if (c < 95) out.worst.push(`${name}: 기간의 ${near(100 - c)} 동안 데이터가 오지 않음`); return { v: near(c), lv: c < 95 ? 'warning' : undefined }; };

  const MAKE = {
    // ================= 서버 =================
    server(C, out, name) {
      const by = new Map(), rows = [], info = [], disks = [];
      for (const t of C.list) {
        const s = storage.slots('server', t.name, C.from, C.to);
        if (!s.length) continue;
        const w = (k, l = s) => { const l2 = l.filter((x) => x[k] != null), m = l2.reduce((a, x) => a + x.n, 0); return m ? l2.reduce((a, x) => a + x[k] * x.n, 0) / m : null; };
        const top = (k) => s.reduce((a, x) => ((x[k] ?? -1) > (a[k] ?? -1) ? x : a), s[0]);
        const p95 = s.map((x) => x.cpu).sort((a, b) => a - b)[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
        const cm = top('cpuMax'), mm = top('memMax'), mem = (x) => x.memMax ?? x.mem;
        // 에이전트를 바꾸면 디스크 사용률을 세는 법이 달라진다(diskBase). 바꾼 때를 사이에 둔 두 값을 빼면 늘지 않은 것이 는 것처럼 보이므로 견주지 않는다.
        // 바꾼 때가 든 5분 칸은 두 가지가 섞인 평균이라 쓰지 않는다. 처음부터 새 에이전트였던 서버는 해당하지 않는다.
        const base = (storage.getSetting('diskBase') || {})[t.name] || 0, turned = base > 0 && t.first < base - 10000, full = s.filter((x) => x.disk != null), pure = turned ? full.filter((x) => x.t >= base || x.t + 300000 <= base) : full;
        const d = pure.length ? pure : full, d0 = d.length ? d[0].disk : null, d1 = d.length ? d.at(-1).disk : null, moved = turned && d.length && (!pure.length || (d[0].t < base && d.at(-1).t >= base));
        const was = storage.slots('server', t.name, C.pf, C.pt), pc = was.length ? w('cpu', was) : null, pm = was.length ? w('mem', was) : null, cpu = w('cpu'), me = w('mem');
        const Lc = lim('server', t.name, 'cpu', 85), Lm = lim('server', t.name, 'mem', 92), Ld = lim('server', t.name, 'disk', 95), al = probCount(C.from, C.to, 'server', t.name);
        by.set(t.name, group(s, (x) => C.cell(x.t)));
        rows.push({ n: t.name, cpu, me, k: Math.max(p95 / Lc, (mem(mm) || 0) / Lm, (d1 || 0) / Ld), c: [{ v: t.name, go: ['server', t.name] }, gone(out, C, t.name, s.reduce((a, x) => a + (x.mins ?? 5), 0), t.first), { v: pct(cpu), d: diff(cpu, pc), up: 1 }, { v: pct(p95), lv: lv(p95, Lc) }, { v: pct(cm.cpuMax), note: at(cm.t) }, { v: pct(me), d: diff(me, pm), up: 1 }, { v: pct(mem(mm)), note: at(mm.t), lv: lv(mem(mm), Lm) }, d1 == null ? '–' : { v: pct(d1), note: moved ? '세는 법이 바뀌어 늘어난 양은 비교하지 않음' : Math.abs(d1 - d0) >= 0.5 ? `${d1 > d0 ? '+' : '−'}${Math.abs(d1 - d0).toFixed(1)}%p` : '그대로', lv: lv(d1, Ld * 0.9, Ld) }, { v: num(al) + '건', lv: al ? 'warning' : undefined }] });
        if (p95 >= Lc) out.worst.push(`${t.name}: CPU 가 오래 높았음 (튄 값을 뺀 최고 ${pct(p95)})`);
        if (mem(mm) >= Lm) out.worst.push(`${t.name}: 메모리 최고 ${pct(mem(mm))}`);
        if (d1 >= Ld * 0.9) out.worst.push(`${t.name}: 디스크 ${pct(d1)} 사용`);
        const last = ((servers && servers.get(t.name)) || { samples: [] }).samples.findLast((x) => x.info || x.disks);
        if (last) {
          const i = last.info || {};
          info.push([{ v: t.name, go: ['server', t.name] }, i.release || last.os || '–', i.cpuModel || '–', last.cpuCount || (last.cores || []).length ? `${Math.round((last.cpuCount || last.cores.length) * 10) / 10}개` : '–', last.memTotal ? bytes(last.memTotal) : '–', (i.ips || []).slice(0, 3).join(', ') || '–', last.uptime ? long(last.uptime * 1000) : '–']);
          for (const k of last.disks || []) if (k.total > 0) { const u = diskPct(k); disks.push([{ v: t.name, go: ['server', t.name] }, { v: k.name, mono: 1 }, bytes(k.total), bytes(k.used), k.avail == null ? '–' : bytes(k.avail), { v: pct(u), lv: lv(u, Ld * 0.9, Ld) }]); }
        }
      }
      out.empty = !rows.length;
      const list = probs(C.from, C.to, 'server', name);
      if (out.empty) return;
      rows.sort((a, b) => b.k - a.k);
      const hc = rows.reduce((a, r) => (r.cpu > a.cpu ? r : a)), hm = rows.reduce((a, r) => (r.me > a.me ? r : a)), avg = (k) => rows.reduce((a, r) => a + r[k], 0) / rows.length, solo = rows.length === 1;
      out.tiles = [['서버', num(rows.length), '대', rows.length < C.list.length ? `${C.list.length - rows.length}대는 이 기간의 기록이 없음` : '이 기간에 데이터를 보낸 서버'], ['CPU 평균', avg('cpu').toFixed(0), '%', solo ? '기간 전체의 평균' : `가장 높은 곳 ${hc.n} ${pct(hc.cpu)}`], ['메모리 평균', avg('me').toFixed(0), '%', solo ? '기간 전체의 평균' : `가장 높은 곳 ${hm.n} ${pct(hm.me)}`], probTile(C, list, 'server', name)];
      out.sections.push(table('서버별 자원 사용', '여유가 적은 서버부터. "튄 값 뺀 최고"는 잠깐 치솟은 상위 5%를 뺀 가장 높은 값(5분 평균)입니다', ['이름', ['데이터가 온 시간', 1], ['CPU 평균', 1], ['CPU 튄 값 뺀 최고', 1], ['CPU 최고', 1], ['메모리 평균', 1], ['메모리 최고', 1], ['디스크', 1], ['알림', 1]], rows.map((r) => r.c)));
      const g = (n, t) => { const l = by.get(n) && by.get(n).get(t); if (!l) return null; const s = l.reduce((a, x) => a + x.n, 0), w = (k) => l.reduce((a, x) => a + (x[k] || 0) * x.n, 0) / s; return { cpu: w('cpu'), mem: w('mem'), cx: Math.max(...l.map((x) => x.cpuMax || 0)), mx: Math.max(...l.map((x) => x.memMax ?? x.mem ?? 0)), disk: l.at(-1).disk, rx: w('rx'), tx: w('tx') }; };
      if (solo) {
        const n = rows[0].n;
        out.sections.push(bars(`${C.step === DAY ? '날짜별' : '시간별'} 추이`, '막대에 마우스를 올리면 값이 나옵니다', C, [['CPU 평균', pct, (t) => (g(n, t) || {}).cpu], ['메모리 평균', pct, (t) => (g(n, t) || {}).mem]]));
        out.sections.push(table(C.step === DAY ? '날짜별 사용량' : '시간별 사용량', '', [C.step === DAY ? '날짜' : '시각', ['CPU 평균', 1], ['CPU 최고', 1], ['메모리 평균', 1], ['메모리 최고', 1], ['디스크', 1], ['받은 양', 1], ['보낸 양', 1]], C.slots.map((t) => [t, g(n, t)]).filter((x) => x[1]).map(([t, x]) => [C.lab(t), pct(x.cpu), pct(x.cx), pct(x.mem), { v: pct(x.mx), lv: lv(x.mx, lim('server', n, 'mem', 92)) }, x.disk == null ? '–' : pct(x.disk), bytes(x.rx) + '/초', bytes(x.tx) + '/초'])));
      } else {
        const ran = { ...C, list: C.list.filter((t) => by.has(t.name)) };
        out.sections.push(grid(ran, `CPU 평균 · ${C.step === DAY ? '날짜별' : '시간별'}`, '진할수록 많이 쓴 때입니다 (%)', (n, t) => { const x = g(n, t); return x && { v: x.cpu.toFixed(0), k: x.cpu / 100, lv: lv(x.cpu, lim('server', n, 'cpu', 85)) }; }));
        out.sections.push(grid(ran, `메모리 평균 · ${C.step === DAY ? '날짜별' : '시간별'}`, '진할수록 많이 쓴 때입니다 (%)', (n, t) => { const x = g(n, t); return x && { v: x.mem.toFixed(0), k: x.mem / 100, lv: lv(x.mem, lim('server', n, 'mem', 92)) }; }));
      }
      out.sections.push(table('디스크', '지금 기준', ['서버', '위치', ['전체', 1], ['사용', 1], ['남음', 1], ['사용률', 1]], disks), table('서버 정보', '지금 기준', ['서버', '운영체제', 'CPU', ['코어', 1], ['메모리', 1], 'IP', ['켜진 지', 1]], info), probTable(list));
    },

    // ================= 애플리케이션 =================
    app(C, out, name) {
      const by = new Map(), rows = [];
      for (const t of C.list) {
        const s = storage.slots('app', t.name, C.from, C.to);
        if (!s.length) continue;
        const sum = (l, k) => l.reduce((a, x) => a + (x[k] || 0), 0), n = sum(s, 'reqs'), err = sum(s, 'err'), avg = n ? sum(s, 'wsum') / n : null, rate = n ? (err / n) * 100 : 0, pk = s.reduce((a, x) => ((x.peak ?? 0) > (a.peak ?? 0) ? x : a), s[0]);
        const was = storage.slots('app', t.name, C.pf, C.pt), pn = sum(was, 'reqs'), pa = pn ? sum(was, 'wsum') / pn : null, Le = 5, al = probCount(C.from, C.to, 'app', t.name);
        by.set(t.name, group(s, (x) => C.cell(x.t)));
        rows.push({ n: t.name, reqs: n, err, w: sum(s, 'wsum'), pn, pw: sum(was, 'wsum'), c: [{ v: t.name, go: ['app', t.name] }, gone(out, C, t.name, s.reduce((a, x) => a + (x.mins ?? 5), 0), t.first), { v: num(n), d: diff(n, pn) }, { v: ms(avg), d: diff(avg, pa), up: 1 }, { v: num(err), note: '' }, { v: pct(rate, 2), lv: lv(rate, Le) }, { v: `1초에 ${num(pk.peak)}건`, note: at(pk.t) }, { v: num(al) + '건', lv: al ? 'warning' : undefined }] });
        if (rate >= Le) out.worst.push(`${t.name}: 요청의 ${pct(rate, 1)} 가 실패`);
        if (pa && avg / pa >= 1.5 && avg - pa >= 50) out.worst.push(`${t.name}: 평균 응답이 앞 기간 ${ms(pa)} 에서 ${ms(avg)} 로 느려짐`);
      }
      out.empty = !rows.length;
      if (out.empty) return;
      rows.sort((a, b) => b.reqs - a.reqs);
      const T = (k) => rows.reduce((a, r) => a + r[k], 0), n = T('reqs'), avg = n ? T('w') / n : null, pavg = T('pn') ? T('pw') / T('pn') : null, rate = n ? (T('err') / n) * 100 : 0, list = probs(C.from, C.to, 'app', name), solo = rows.length === 1, sd = (d) => (d == null || Math.abs(d) < 5 ? '앞 기간과 비슷함' : `앞 기간보다 ${Math.abs(d)}% ${d > 0 ? '늘어남' : '줄어듦'}`);
      out.tiles = [['처리한 요청', num(n), '건', T('pn') ? sd(diff(n, T('pn'))) : '앞 기간의 기록 없음'], ['평균 응답', ms(avg), '', pavg ? sd(diff(avg, pavg)) : '앞 기간의 기록 없음'], ['에러율', rate.toFixed(2), '%', `실패 ${num(T('err'))}건`, rate >= 5 ? 'warning' : 'ok'], probTile(C, list, 'app', name)];
      const g = (nm, t) => { const l = by.get(nm) && by.get(nm).get(t); if (!l) return null; const s = (k) => l.reduce((a, x) => a + (x[k] || 0), 0), q = s('reqs'); return { n: q, avg: q ? s('wsum') / q : null, err: s('err'), w: s('wsum'), peak: Math.max(...l.map((x) => x.peak || 0)) }; };
      const sumAt = (t) => { const l = rows.map((r) => g(r.n, t)).filter(Boolean); if (!l.length) return null; const q = l.reduce((a, x) => a + x.n, 0); return { n: q, avg: q ? l.reduce((a, x) => a + x.w, 0) / q : null, err: l.reduce((a, x) => a + x.err, 0) }; };
      out.sections.push(table('애플리케이션별', '요청이 많은 순서', ['이름', ['데이터가 온 시간', 1], ['요청 수', 1], ['평균 응답', 1], ['실패', 1], ['에러율', 1], ['가장 바쁠 때', 1], ['알림', 1]], rows.map((r) => r.c)));
      out.sections.push(bars(`${C.step === DAY ? '날짜별' : '시간별'} 추이`, solo ? '막대에 마우스를 올리면 값이 나옵니다' : '모두 더한 값입니다. 막대에 마우스를 올리면 값이 나옵니다', C, [['요청 수', (v) => num(v) + '건', (t) => (sumAt(t) || {}).n], ['평균 응답시간', ms, (t) => (sumAt(t) || {}).avg], ['실패한 요청', (v) => num(v) + '건', (t) => (sumAt(t) || {}).err, 'crit']]));
      if (!solo) { const mx = Math.max(1, ...rows.flatMap((r) => C.slots.map((t) => (g(r.n, t) || {}).avg || 0))); out.sections.push(grid({ ...C, list: C.list.filter((t) => by.has(t.name)) }, `평균 응답 · ${C.step === DAY ? '날짜별' : '시간별'}`, '진할수록 느렸던 때입니다 (ms)', (nm, t) => { const x = g(nm, t); return x && x.avg != null && { v: num(x.avg), k: x.avg / mx }; })); }
      else out.sections.push(table(C.step === DAY ? '날짜별' : '시간별', '', [C.step === DAY ? '날짜' : '시각', ['요청 수', 1], ['평균 응답', 1], ['실패', 1], ['에러율', 1], ['1초에 가장 많을 때', 1]], C.slots.map((t) => [t, g(rows[0].n, t)]).filter((x) => x[1]).map(([t, x]) => [C.lab(t), num(x.n), ms(x.avg), num(x.err), { v: pct(x.n ? (x.err / x.n) * 100 : 0, 2), lv: lv(x.n ? (x.err / x.n) * 100 : 0, lim('app', rows[0].n, 'errRate', 5)) }, num(x.peak) + '건'])));

      const W = `minute >= ? AND minute < ?${name ? ' AND name = ?' : ''}`, A = (f, t) => (name ? [f, t, name] : [f, t]), nm = (r) => ({ v: r.app, go: ['app', r.app] });
      const svc = all(`SELECT name AS app, service, SUM(n) AS n, SUM(total) AS total, MAX(mx) AS mx, SUM(err) AS err, SUM(sql_t) AS sq, SUM(api_t) AS ap FROM svc_stats WHERE ${W} GROUP BY name, service`, ...A(C.from, C.to));
      const old = new Map(all(`SELECT name AS app, service, SUM(n) AS n, SUM(total) AS total FROM svc_stats WHERE ${W} GROUP BY name, service`, ...A(C.pf, C.pt)).map((r) => [r.app + '\0' + r.service, r.n ? r.total / r.n : null]));
      const col = solo ? [] : ['애플리케이션'], who = (r) => (solo ? [] : [nm(r)]), whole = svc.reduce((a, r) => a + r.total, 0) || 1;
      // 기능 · SQL · 외부 호출의 통계는 요약보다 짧게 남는다. 기간의 앞쪽이 빠졌으면 그렇다고 적는다
      const cut = C.from < C.kept - HOUR ? ` · 최근 ${Math.round(storage.keepMs / DAY)}일의 기록만 남아 있어 ${at(C.kept)} 이후만 셌습니다` : '';
      const share = (r) => { const s = (r.sq / (r.total || 1)) * 100, a = (r.ap / (r.total || 1)) * 100; return s >= 50 ? `SQL ${pct(s)}` : a >= 50 ? `외부 호출 ${pct(a)}` : `코드 ${pct(Math.max(0, 100 - s - a))}`; };
      out.sections.push(table('시간을 많이 쓴 기능', '요청 수 × 걸린 시간이 큰 순서. 여기를 줄이면 효과가 가장 큽니다' + cut, [...col, '기능', ['전체에서', 1], ['요청 수', 1], ['평균', 1], ['가장 길게', 1], ['주로 쓴 곳', 0]], [...svc].sort((a, b) => b.total - a.total).slice(0, 10).map((r) => [...who(r), { v: r.service, mono: 1 }, pct((r.total / whole) * 100), num(r.n), { v: ms(r.total / r.n), d: diff(r.total / r.n, old.get(r.app + '\0' + r.service)), up: 1 }, ms(r.mx), share(r)])));
      out.sections.push(table('가장 느린 기능', '평균이 긴 순서 (10번 넘게 불린 것만)' + cut, [...col, '기능', ['평균', 1], ['가장 길게', 1], ['요청 수', 1], ['주로 쓴 곳', 0]], svc.filter((r) => r.n >= 10).sort((a, b) => b.total / b.n - a.total / a.n).slice(0, 5).map((r) => [...who(r), { v: r.service, mono: 1 }, ms(r.total / r.n), ms(r.mx), num(r.n), share(r)])));
      out.sections.push(table('실패가 많은 기능', '실패한 횟수가 많은 순서' + cut, [...col, '기능', ['실패', 1], ['에러율', 1], ['요청 수', 1]], svc.filter((r) => r.err > 0).sort((a, b) => b.err - a.err).slice(0, 10).map((r) => [...who(r), { v: r.service, mono: 1 }, num(r.err), { v: pct((r.err / r.n) * 100, 1), lv: lv((r.err / r.n) * 100, 5) }, num(r.n)])));
      const txFrom = Date.now() - storage.keep().txHours * HOUR; // 요청 한 건 한 건은 더 짧게 남는다
      if (C.to > txFrom) {
        const e = all(`SELECT name AS app, COALESCE(err_title, error) AS k, count(*) AS n, count(DISTINCT service) AS sv, max(t_end) AS last FROM tx INDEXED BY tx_err WHERE name IN (${rows.map(() => '?').join(',')}) AND t_end >= ? AND t_end < ? AND error IS NOT NULL GROUP BY name, COALESCE(err_key, error) ORDER BY n DESC LIMIT 10`, ...rows.map((r) => r.n), Math.max(C.from, txFrom), C.to);
        out.sections.push(table('에러 종류', C.from < txFrom - HOUR ? `요청 한 건 한 건은 최근 ${num(storage.keep().txHours)}시간만 남아 있어, ${at(txFrom)} 이후의 것만 셌습니다` : '많이 난 순서', [...col, '에러', ['횟수', 1], ['난 기능', 1], ['마지막', 1]], e.map((r) => [...who(r), String(r.k).slice(0, 300), num(r.n) + '번', num(r.sv) + '곳', at(r.last)])));
      }
      out.sections.push(table('시간을 많이 쓴 SQL', '실행 횟수 × 걸린 시간이 큰 순서' + cut, [...col, 'SQL', ['실행', 1], ['평균', 1], ['가장 길게', 1], ['실패', 1]], all(`SELECT name AS app, sql, SUM(n) AS n, SUM(total) AS total, MAX(mx) AS mx, SUM(err) AS err FROM sql_stats WHERE ${W} GROUP BY name, sql ORDER BY total DESC LIMIT 10`, ...A(C.from, C.to)).map((r) => [...who(r), { v: String(r.sql).slice(0, 400), mono: 1 }, num(r.n) + '번', ms(r.total / (r.n || 1)), ms(r.mx), r.err ? { v: num(r.err) + '번', lv: 'warning' } : '없음'])));
      if (has('api_stats')) out.sections.push(table('외부 호출', '다른 서비스를 부른 시간이 큰 순서' + cut, [...col, '부른 곳', ['호출', 1], ['평균', 1], ['가장 길게', 1], ['실패', 1]], all(`SELECT name AS app, api, target, SUM(n) AS n, SUM(total) AS total, MAX(mx) AS mx, SUM(err) AS err FROM api_stats WHERE ${W} GROUP BY name, api, target ORDER BY total DESC LIMIT 10`, ...A(C.from, C.to)).map((r) => [...who(r), { v: r.api, note: r.target && !String(r.api).includes(r.target) ? r.target : '', mono: 1 }, num(r.n) + '번', ms(r.total / (r.n || 1)), ms(r.mx), r.err ? { v: num(r.err) + '번', lv: 'warning' } : '없음'])));
      out.sections.push(probTable(list));
    },

    // ================= 데이터베이스 =================
    db(C, out, name) {
      out.empty = true;
      if (!has('db_samples')) return;
      const rows = [], by = new Map();
      for (const t of C.list) {
        const q = (f, to) => one('SELECT AVG(conn) AS conn, MAX(conn) AS mx, MAX(max_conn) AS lim, AVG(tps) AS tps, AVG(qps) AS qps, AVG(hit) AS hit, MAX(waiting) AS wait, SUM(down) AS down, SUM(deadlocks) AS dead, COUNT(*) AS n, COUNT(DISTINCT CAST(t / 60000 AS INTEGER)) AS mins FROM db_samples WHERE name = ? AND t >= ? AND t < ?', t.name, f, to);
        const r = q(C.from, C.to);
        if (!r.n) continue;
        const p = C.old ? q(C.pf, C.pt) : {}, slow = one('SELECT COUNT(*) AS n, MAX(ms) AS mx FROM db_slow WHERE name = ? AND t >= ? AND t < ?', t.name, C.from, C.to), sz = (o) => one(`SELECT size FROM db_samples WHERE name = ? AND t >= ? AND t < ? AND size > 0 ORDER BY t ${o} LIMIT 1`, t.name, C.from, C.to).size, s0 = sz('ASC'), s1 = sz('DESC'), al = probCount(C.from, C.to, 'db', t.name), use = r.lim ? (r.mx / r.lim) * 100 : null, dn = ((r.down || 0) / r.n) * 100;
        by.set(t.name, new Map(all(`SELECT ${C.B} AS b, AVG(conn) AS conn, MAX(conn) AS mx, coalesce(AVG(qps), AVG(tps)) AS tps, AVG(hit) AS hit, MAX(waiting) AS wait FROM db_samples WHERE name = ? AND t >= ? AND t < ? GROUP BY 1`, t.name, C.from, C.to).map((x) => [x.b, x])));
        rows.push({ n: t.name, tps: r.qps ?? r.tps ?? 0, query: r.qps != null, slow: slow.n || 0, c: [{ v: t.name, go: ['db', t.name] }, gone(out, C, t.name, r.mins, Math.max(t.first || 0, C.kept)), r.conn == null ? '–' : { v: num(r.conn), d: diff(r.conn, p.conn) }, r.mx == null ? '–' : { v: num(r.mx), note: r.lim ? `한도 ${num(r.lim)}` : '', lv: lv(use, 80, 95) }, r.down >= r.n ? '–' : r.qps != null ? { v: '쿼리 ' + num(r.qps, 1), d: diff(r.qps, p.qps) } : { v: num(r.tps, 1), d: diff(r.tps, p.tps) }, r.hit == null ? '–' : { v: pct(r.hit, 1), lv: r.hit < 90 ? 'warning' : undefined }, { v: num(slow.n) + '번', note: slow.n ? `최장 ${ms(slow.mx)}` : '', lv: slow.n ? 'warning' : undefined }, r.down >= r.n ? '–' : r.wait == null ? '볼 권한 없음' : { v: num(r.wait) + '개', lv: r.wait > 0 ? 'warning' : undefined }, { v: num(r.dead) + '번', lv: r.dead > 0 ? 'critical' : undefined }, s1 ? { v: bytes(s1), note: s0 && Math.abs(s1 - s0) >= 1048576 ? `${s1 > s0 ? '+' : '−'}${bytes(Math.abs(s1 - s0))}` : '' } : '–', { v: num(al) + '건', lv: al ? 'warning' : undefined }] });
        if (dn > 0) out.worst.push(`${t.name}: 기간의 ${pct(Math.max(0.1, dn), 1)} 동안 접속되지 않음`);
        if (r.dead > 0) out.worst.push(`${t.name}: 교착(데드락) ${num(r.dead)}번`);
        if (use >= 80) out.worst.push(`${t.name}: 접속 수가 한도의 ${pct(use)} 까지 오름`);
      }
      out.empty = !rows.length;
      if (out.empty) return;
      const list = probs(C.from, C.to, 'db', name), solo = rows.length === 1, sn = rows.reduce((a, r) => a + r.slow, 0);
      out.tiles = [['데이터베이스', num(rows.length), '대', '이 기간에 데이터를 보낸 DB'], [rows.every((r) => r.query) ? '초당 쿼리' : rows.some((r) => r.query) ? '초당 처리' : '초당 트랜잭션', num(rows.reduce((a, r) => a + r.tps, 0), 1), '건', solo ? '기간 전체의 평균' : rows.some((r) => r.query) ? '모두 더한 평균 · MySQL · SQL Server 는 쿼리, 그 밖은 트랜잭션' : '모두 더한 평균'], ['느린 쿼리', num(sn), '번', 'DB 에이전트가 잡은 것', sn ? 'warning' : 'ok'], probTile(C, list, 'db', name)];
      out.sections.push(table('DB별', '', ['이름', ['데이터가 온 시간', 1], ['접속 평균', 1], ['접속 최고', 1], ['초당 처리', 1], ['캐시 적중률', 1], ['느린 쿼리', 1], ['락 대기 최고', 1], ['교착', 1], ['크기', 1], ['알림', 1]], rows.map((r) => r.c)));
      const g = (n, t) => by.get(n) && by.get(n).get(t);
      if (solo) out.sections.push(bars(`${C.step === DAY ? '날짜별' : '시간별'} 추이`, '막대에 마우스를 올리면 값이 나옵니다', C, [['접속 수 평균', (v) => num(v) + '개', (t) => (g(rows[0].n, t) || {}).conn], [rows[0].query ? '초당 쿼리' : '초당 트랜잭션', (v) => num(v, 1) + '건', (t) => (g(rows[0].n, t) || {}).tps]]));
      else { const ran = { ...C, list: C.list.filter((t) => by.has(t.name)) }, mx = Math.max(1, ...ran.list.flatMap((t) => C.slots.map((s) => (g(t.name, s) || {}).mx || 0))); out.sections.push(grid(ran, `접속 수 최고 · ${C.step === DAY ? '날짜별' : '시간별'}`, '진할수록 많았던 때입니다', (n, t) => { const x = g(n, t); return x && x.mx != null && { v: num(x.mx), k: x.mx / mx }; })); }
      out.sections.push(table('느린 쿼리', '모두 더해 오래 걸린 순서', [...(solo ? [] : ['DB']), '쿼리', ['횟수', 1], ['평균', 1], ['가장 길게', 1], ['마지막', 1]], all(`SELECT name, shape, COUNT(*) AS n, SUM(ms) AS total, MAX(ms) AS mx, MAX(t) AS last FROM db_slow WHERE t >= ? AND t < ?${name ? ' AND name = ?' : ''} GROUP BY name, shape ORDER BY total DESC LIMIT 10`, ...(name ? [C.from, C.to, name] : [C.from, C.to])).map((r) => [...(solo ? [] : [{ v: r.name, go: ['db', r.name] }]), { v: String(r.shape).slice(0, 400), mono: 1 }, num(r.n) + '번', ms(r.total / r.n), ms(r.mx), at(r.last)]), '이 기간에는 느린 쿼리가 없었습니다.'), probTable(list));
    },

    // ================= 브라우저 =================
    web(C, out, name) {
      out.empty = true;
      if (!has('rum')) return;
      const Q = `SELECT SUM(type = 'page') AS pv, AVG(CASE WHEN type = 'page' AND ms > 0 THEN ms END) AS load, SUM(type = 'error') AS err, SUM(type = 'ajax') AS aj, AVG(CASE WHEN type = 'ajax' THEN ms END) AS ajms, SUM(type = 'ajax' AND ok = 0) AS ajf`, rows = [], by = new Map();
      for (const t of C.list) {
        const q = (f, to) => ({ ...one(`${Q} FROM rum WHERE app = ? AND t >= ? AND t < ?`, t.name, f, to), v: one('SELECT count(*) AS n FROM rum_sessions WHERE app = ? AND last >= ? AND start < ?', t.name, f, to).n || 0 }), r = q(C.from, C.to);
        if (!r.pv && !r.err && !r.aj && !r.v) continue;
        const p = C.old ? q(C.pf, C.pt) : {}, al = probCount(C.from, C.to, 'web', t.name), Ll = lim('web', t.name, 'load', 4000), fr = r.aj ? (r.ajf / r.aj) * 100 : 0;
        by.set(t.name, new Map(all(`SELECT ${C.B} AS b, SUM(type = 'page') AS pv, AVG(CASE WHEN type = 'page' AND ms > 0 THEN ms END) AS load, SUM(type = 'error') AS err FROM rum WHERE app = ? AND t >= ? AND t < ? GROUP BY 1`, t.name, C.from, C.to).map((x) => [x.b, x])));
        rows.push({ n: t.name, ...r, c: [{ v: t.name, go: ['web', t.name] }, { v: num(r.v), d: diff(r.v, p.v) }, { v: num(r.pv), d: diff(r.pv, p.pv) }, { v: ms(r.load), d: diff(r.load, p.load), up: 1, lv: lv(r.load, Ll) }, { v: num(r.err) + '건', lv: r.err ? 'warning' : undefined }, ms(r.ajms), { v: pct(fr, 1), lv: lv(fr, 5) }, { v: num(al) + '건', lv: al ? 'warning' : undefined }] });
        if (r.load >= Ll) out.worst.push(`${t.name}: 페이지가 뜨는 데 평균 ${ms(r.load)}`);
        if (fr >= 5) out.worst.push(`${t.name}: 서버 호출의 ${pct(fr, 1)} 가 실패`);
      }
      out.empty = !rows.length;
      if (out.empty) return;
      const T = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0), list = probs(C.from, C.to, 'web', name), solo = rows.length === 1, W = `t >= ? AND t < ?${name ? ' AND app = ?' : ''}`, A = name ? [C.from, C.to, name] : [C.from, C.to], col = solo ? [] : ['사이트'], who = (r) => (solo ? [] : [{ v: r.app, go: ['web', r.app] }]);
      out.tiles = [['방문', num(T('v')), '번', '한 번 들어와서 나갈 때까지를 한 번으로 셉니다'], ['페이지 보기', num(T('pv')), '번', `방문마다 ${T('v') ? num(T('pv') / T('v'), 1) : 0}쪽`], ['화면 에러', num(T('err')), '건', '방문자의 브라우저에서 난 것', T('err') ? 'warning' : 'ok'], probTile(C, list, 'web', name)];
      const at1 = (t) => rows.map((r) => by.get(r.n).get(t)).filter(Boolean), sum = (t, k) => { const l = at1(t); return l.length ? l.reduce((a, x) => a + (x[k] || 0), 0) : null; };
      out.sections.push(table('사이트별', '', ['이름', ['방문', 1], ['페이지 보기', 1], ['페이지가 뜨는 시간', 1], ['화면 에러', 1], ['서버 호출 평균', 1], ['서버 호출 실패', 1], ['알림', 1]], rows.map((r) => r.c)), bars(`${C.step === DAY ? '날짜별' : '시간별'} 추이`, '막대에 마우스를 올리면 값이 나옵니다', C, [['페이지 보기', (v) => num(v) + '번', (t) => sum(t, 'pv')], ['페이지가 뜨는 시간', ms, (t) => { const l = at1(t).filter((x) => x.load); return l.length ? l.reduce((a, x) => a + x.load, 0) / l.length : null; }], ['화면 에러', (v) => num(v) + '건', (t) => sum(t, 'err'), 'crit']]));
      out.sections.push(table('많이 본 페이지', '', [...col, '페이지', ['본 횟수', 1], ['뜨는 시간', 1]], all(`SELECT app, name, COUNT(*) AS n, AVG(CASE WHEN ms > 0 THEN ms END) AS load FROM rum WHERE type = 'page' AND ${W} GROUP BY app, name ORDER BY n DESC LIMIT 10`, ...A).map((r) => [...who(r), { v: r.name, mono: 1 }, num(r.n) + '번', ms(r.load)])));
      out.sections.push(table('방문자가 겪은 화면 에러', '많이 난 순서', [...col, '에러', ['횟수', 1], ['겪은 방문', 1], ['마지막', 1]], all(`SELECT app, name, COUNT(*) AS n, COUNT(DISTINCT sid) AS s, MAX(t) AS last FROM rum WHERE type = 'error' AND ${W} GROUP BY app, name ORDER BY n DESC LIMIT 10`, ...A).map((r) => [...who(r), String(r.name).slice(0, 300), num(r.n) + '건', num(r.s) + '번', at(r.last)]), '이 기간에는 화면 에러가 없었습니다.'));
      out.sections.push(table('느린 서버 호출', '모두 더해 오래 걸린 순서', [...col, '주소', ['호출', 1], ['평균', 1], ['가장 길게', 1], ['실패', 1]], all(`SELECT app, name, COUNT(*) AS n, AVG(ms) AS a, MAX(ms) AS mx, SUM(ok = 0) AS f, SUM(ms) AS total FROM rum WHERE type = 'ajax' AND ${W} GROUP BY app, name ORDER BY total DESC LIMIT 10`, ...A).map((r) => [...who(r), { v: r.name, mono: 1 }, num(r.n) + '번', ms(r.a), ms(r.mx), r.f ? { v: num(r.f) + '번', lv: 'warning' } : '없음'])));
      out.sections.push(table('어떤 브라우저로', '', ['브라우저', ['방문', 1], ['비율', 1]], (() => { const l = all(`SELECT COALESCE(NULLIF(browser, ''), '알 수 없음') AS b, COUNT(*) AS n FROM rum_sessions WHERE last >= ? AND start < ?${name ? ' AND app = ?' : ''} GROUP BY 1 ORDER BY n DESC LIMIT 8`, ...A); return l.map((r) => [r.b, num(r.n) + '번', pct((r.n / (T('v') || 1)) * 100)]); })()), probTable(list));
    },

    // ================= URL =================
    url(C, out, name) {
      const rows = [], by = new Map(), kept = C.kept;
      for (const t of C.list) {
        const q = (f, to) => one('SELECT AVG(ok) * 100 AS up, AVG(CASE WHEN ok THEN ms END) AS ms, MAX(CASE WHEN ok THEN ms END) AS mx, COUNT(*) AS n, SUM(ok = 0) AS fail, SUM(slow = 1) AS slow FROM url_checks WHERE name = ? AND t >= ? AND t < ?', t.name, f, to), r = q(C.from, C.to);
        if (!r.n) continue;
        const p = C.old ? q(C.pf, C.pt) : {}, al = probCount(C.from, C.to, 'url', t.name);
        by.set(t.name, new Map(all(`SELECT ${C.B} AS b, AVG(ok) * 100 AS up, AVG(CASE WHEN ok THEN ms END) AS ms, SUM(ok = 0) AS fail FROM url_checks WHERE name = ? AND t >= ? AND t < ? GROUP BY 1`, t.name, C.from, C.to).map((x) => [x.b, x])));
        rows.push({ n: t.name, ...r, c: [{ v: t.name, go: ['url', t.name] }, { v: upText(r.up), lv: r.up < 95 ? 'critical' : r.up < 99.5 ? 'warning' : undefined }, { v: ms(r.ms), d: diff(r.ms, p.ms), up: 1 }, ms(r.mx), { v: num(r.fail) + '번', lv: r.fail ? 'warning' : undefined }, num(r.slow) + '번', num(r.n) + '번', { v: num(al) + '건', lv: al ? 'warning' : undefined }] });
        if (r.up < 99.5) out.worst.push(`${t.name}: 접속 성공률 ${upText(r.up)} (${num(r.fail)}번 실패)`);
      }
      out.empty = !rows.length;
      if (out.empty) return;
      const N = rows.reduce((a, r) => a + r.n, 0), F = rows.reduce((a, r) => a + r.fail, 0), up = (1 - F / N) * 100, list = probs(C.from, C.to, 'url', name), okd = rows.filter((r) => r.ms != null);
      out.tiles = [['살펴본 주소', num(rows.length), '개', `모두 ${num(N)}번 확인`], ['접속 성공률', upText(up).slice(0, -1), '%', `실패 ${num(F)}번`, up < 95 ? 'critical' : up < 99.5 ? 'warning' : 'ok'], ['평균 응답', okd.length ? ms(okd.reduce((a, r) => a + r.ms * (r.n - r.fail), 0) / Math.max(1, okd.reduce((a, r) => a + r.n - r.fail, 0))) : '–', '', '접속된 것만'], probTile(C, list, 'url', name)];
      rows.sort((a, b) => a.up - b.up);
      out.sections.push(table('주소별', '접속이 안 된 적이 많은 순서', ['이름', ['접속 성공률', 1], ['평균 응답', 1], ['가장 길게', 1], ['실패', 1], ['느림', 1], ['확인', 1], ['알림', 1]], rows.map((r) => r.c)), grid({ ...C, list: C.list.filter((t) => by.has(t.name)) }, `접속 성공률 · ${C.step === DAY ? '날짜별' : '시간별'}`, '100이 아니면 접속이 안 된 때가 있었던 것입니다 (%)', (n, t) => { const x = by.get(n).get(t); return x && { v: x.up >= 100 ? '100' : x.up.toFixed(1), k: 0, lv: x.up < 95 ? 'critical' : x.up < 100 ? 'warning' : undefined }; }));
      out.sections.push(table('접속이 안 된 이유', '많은 순서', ['주소', '이유', ['횟수', 1], ['마지막', 1]], all(`SELECT name, COALESCE(NULLIF(error, ''), 'HTTP ' || CAST(status AS INTEGER)) AS e, COUNT(*) AS n, MAX(t) AS last FROM url_checks WHERE ok = 0 AND t >= ? AND t < ?${name ? ' AND name = ?' : ''} GROUP BY 1, 2 ORDER BY n DESC LIMIT 10`, ...(name ? [Math.max(C.from, kept), C.to, name] : [Math.max(C.from, kept), C.to])).map((r) => [{ v: r.name, go: ['url', r.name] }, String(r.e).slice(0, 200), num(r.n) + '번', at(r.last)])), probTable(list));
    },

    // ================= 네트워크 장비 =================
    net(C, out, name) {
      out.empty = true;
      if (!has('net_samples')) return;
      const rows = [], by = new Map();
      for (const t of C.list) {
        const q = (f, to) => one('SELECT AVG(CASE WHEN down THEN NULL ELSE in_bps END) AS i, MAX(in_bps) AS ix, AVG(CASE WHEN down THEN NULL ELSE out_bps END) AS o, MAX(out_bps) AS ox, SUM(errs) AS errs, SUM(down) AS down, MIN(CASE WHEN down THEN NULL ELSE up END) AS up, MAX(total) AS total, COUNT(*) AS n FROM net_samples WHERE name = ? AND t >= ? AND t < ?', t.name, f, to), r = q(C.from, C.to);
        if (!r.n) continue;
        const p = C.old ? q(C.pf, C.pt) : {}, al = probCount(C.from, C.to, 'net', t.name), dn = ((r.down || 0) / r.n) * 100;
        by.set(t.name, new Map(all(`SELECT ${C.B} AS b, AVG(CASE WHEN down THEN NULL ELSE in_bps END) AS i, AVG(CASE WHEN down THEN NULL ELSE out_bps END) AS o FROM net_samples WHERE name = ? AND t >= ? AND t < ? GROUP BY 1`, t.name, C.from, C.to).map((x) => [x.b, x])));
        rows.push({ n: t.name, i: r.i || 0, o: r.o || 0, c: [{ v: t.name, go: ['net', t.name] }, { v: pct(100 - dn, 1), lv: dn > 0 ? 'warning' : undefined }, { v: bps(r.i), d: diff(r.i, p.i) }, bps(r.ix), { v: bps(r.o), d: diff(r.o, p.o) }, bps(r.ox), { v: num(r.errs), lv: r.errs > 0 ? 'warning' : undefined }, r.total ? `${num(r.up)} / ${num(r.total)}` : '–', { v: num(al) + '건', lv: al ? 'warning' : undefined }] });
        if (dn > 0) out.worst.push(`${t.name}: 기간의 ${pct(Math.max(0.1, dn), 1)} 동안 응답이 없음`);
      }
      out.empty = !rows.length;
      if (out.empty) return;
      const list = probs(C.from, C.to, 'net', name), sum = (t, k) => { const l = rows.map((r) => by.get(r.n).get(t)).filter(Boolean); return l.length ? l.reduce((a, x) => a + (x[k] || 0), 0) : null; };
      out.tiles = [['장비', num(rows.length), '대', '이 기간에 응답한 장비'], ['받은 양 평균', bps(rows.reduce((a, r) => a + r.i, 0)), '', '모두 더한 값'], ['보낸 양 평균', bps(rows.reduce((a, r) => a + r.o, 0)), '', '모두 더한 값'], probTile(C, list, 'net', name)];
      out.sections.push(table('장비별', '', ['이름', ['응답한 시간', 1], ['받은 양 평균', 1], ['받은 양 최고', 1], ['보낸 양 평균', 1], ['보낸 양 최고', 1], ['오류', 1], ['가장 적게 살아 있던 포트', 1], ['알림', 1]], rows.map((r) => r.c)), bars(`${C.step === DAY ? '날짜별' : '시간별'} 추이`, '막대에 마우스를 올리면 값이 나옵니다', C, [['받은 양', bps, (t) => sum(t, 'i')], ['보낸 양', bps, (t) => sum(t, 'o')]]), probTable(list));
    },

    // ================= 미들웨어 =================
    mw(C, out, name) {
      out.empty = true;
      if (!has('mw_samples')) return;
      const rows = [], by = new Map();
      for (const t of C.list) {
        const r = one('SELECT AVG(ok) * 100 AS up, COUNT(*) AS n, SUM(ok = 0) AS fail FROM mw_samples WHERE name = ? AND t >= ? AND t < ?', t.name, C.from, C.to);
        if (!r.n) continue;
        const al = probCount(C.from, C.to, 'mw', t.name);
        by.set(t.name, new Map(all(`SELECT ${C.B} AS b, AVG(ok) * 100 AS up FROM mw_samples WHERE name = ? AND t >= ? AND t < ? GROUP BY 1`, t.name, C.from, C.to).map((x) => [x.b, x])));
        rows.push({ n: t.name, ...r, c: [{ v: t.name, go: ['mw', t.name] }, { v: upText(r.up), lv: r.up < 95 ? 'critical' : r.up < 99.5 ? 'warning' : undefined }, { v: num(r.fail) + '번', lv: r.fail ? 'warning' : undefined }, num(r.n) + '번', { v: num(al) + '건', lv: al ? 'warning' : undefined }] });
        if (r.up < 99.5) out.worst.push(`${t.name}: 기간의 ${pct(100 - r.up, 1)} 동안 응답이 없음`);
      }
      out.empty = !rows.length;
      if (out.empty) return;
      const N = rows.reduce((a, r) => a + r.n, 0), F = rows.reduce((a, r) => a + r.fail, 0), up = (1 - F / N) * 100, list = probs(C.from, C.to, 'mw', name);
      out.tiles = [['미들웨어', num(rows.length), '개', '이 기간에 지켜본 것'], ['응답한 비율', up.toFixed(2), '%', `응답 없음 ${num(F)}번`, up < 95 ? 'critical' : up < 99.5 ? 'warning' : 'ok'], probTile(C, list, 'mw', name)];
      out.sections.push(table('미들웨어별', '', ['이름', ['응답한 비율', 1], ['응답 없음', 1], ['확인', 1], ['알림', 1]], rows.map((r) => r.c)), grid({ ...C, list: C.list.filter((t) => by.has(t.name)) }, `응답한 비율 · ${C.step === DAY ? '날짜별' : '시간별'}`, '100이 아니면 응답이 없던 때가 있었던 것입니다 (%)', (n, t) => { const x = by.get(n).get(t); return x && { v: x.up >= 100 ? '100' : x.up.toFixed(1), k: 0, lv: x.up < 95 ? 'critical' : x.up < 100 ? 'warning' : undefined }; }), probTable(list));
    },

    // ================= 알림 =================
    alert(C, out) {
      const list = probs(C.from, C.to), was = hadLog(C) ? probCount(C.pf, C.pt) : null, now = Date.now();
      const c = (l) => list.filter((x) => x.level === l).length, done = list.filter((x) => x.until && !x.once), open = list.filter((x) => !x.until && !x.once);
      out.targets = new Set(list.map((x) => `${x.tkind}:${x.tname}`)).size;
      const slowest = done.reduce((a, x) => (!a || x.until - x.t > a.until - a.t ? x : a), null), d = was == null ? undefined : diff(list.length, was);
      out.tiles = [['생긴 문제', num(list.length), '건', was == null ? '앞 기간의 기록 없음' : `앞 기간 ${num(was)}건${d ? ` · ${Math.abs(d)}% ${d > 0 ? '늘어남' : '줄어듦'}` : ''}`, list.length ? 'warning' : 'ok'], ['심각', num(c('critical')), '건', `경고 ${c('serious')} · 주의 ${c('warning')}`, c('critical') ? 'critical' : 'ok'], ['풀리는 데 걸린 시간', done.length ? long(done.reduce((a, x) => a + x.until - x.t, 0) / done.length) : '–', '', slowest ? `가장 길게 ${long(slowest.until - slowest.t)}` : '풀린 문제가 없음'], ['아직 이어지는 것', num(open.length), '건', open.length ? '지금도 풀리지 않았습니다' : '모두 풀렸습니다', open.length ? 'warning' : 'ok']];
      if (open.length) out.worst.push(`아직 풀리지 않은 문제 ${num(open.length)}건`);
      if (c('critical')) out.worst.push(`심각 ${num(c('critical'))}건`);
      const cnt = group(list, (x) => C.cell(x.t)), n = (t, f) => (cnt.get(t) || []).filter(f).length;
      out.sections.push(list.length ? bars(`${C.step === DAY ? '날짜별' : '시간별'} 추이`, '막대에 마우스를 올리면 값이 나옵니다', C, [['생긴 문제', (v) => num(v) + '건', (t) => n(t, () => 1)], ['그중 심각', (v) => num(v) + '건', (t) => n(t, (x) => x.level === 'critical'), 'crit']]) : null);
      const sum = (l) => l.reduce((a, x) => a + (x.once ? 0 : (x.until || now) - x.t), 0), top = (m) => [...m].map(([k, l]) => ({ k, l, x: l[0], s: sum(l) })).sort((a, b) => b.l.length - a.l.length).slice(0, 10), lvs = (l) => ({ v: num(l.filter((x) => x.level === 'critical').length), lv: l.some((x) => x.level === 'critical') ? 'critical' : undefined });
      const KN = { ...KINDS, game: '게임', job: '정기 작업' };
      out.sections.push(table('많이 울린 대상', '', ['대상', '종류', ['건수', 1], ['심각', 1], ['이어진 시간 합계', 1], '가장 많았던 문제'], top(group(list.filter((x) => x.tname), (x) => `${x.tkind}:${x.tname}`)).map(({ x, l, s }) => { const m = [...group(l, (y) => y.title)].sort((a, b) => b[1].length - a[1].length)[0]; return [{ v: x.tname, go: [x.tkind, x.tname] }, KN[x.tkind] || x.tkind, num(l.length) + '건', lvs(l), s ? long(s) : '–', `${m[0]} ${num(m[1].length)}건`]; })));
      out.sections.push(table('많이 난 문제', '', ['문제', ['건수', 1], ['심각', 1], ['평균 이어진 시간', 1], ['마지막', 1]], top(group(list, (x) => x.title)).map(({ k, l, s }) => { const e = l.filter((x) => !x.once).length; return [k, num(l.length) + '건', lvs(l), e ? long(s / e) : '–', at(l[0].t)]; })));
      const l2 = list.length > 100 ? `최근 100건만 보여 줍니다 (전체 ${num(list.length)}건). 나머지는 "알림 기록"에 있습니다` : '최근 것부터';
      out.sections.push(table('문제 목록', l2, ['언제', '등급', '대상', '내용', ['이어진 시간', 1]], list.slice(0, 100).map(probRow), '이 기간에는 알림이 없었습니다.'));
    },
  };

  return { build };
};
Object.assign(module.exports, { KINDS, shiftOf });
