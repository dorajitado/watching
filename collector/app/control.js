// 몰리는 요청 막기 (동시 처리 제한): 한꺼번에 처리하는 요청이 정한 수를 넘으면, 넘친 요청에는 에이전트가 안내 화면으로 바로 답한다.
// 여기서는 설정을 보관하고, 에이전트의 전송에 답하면서 바뀐 설정을 실어 보내고, 막은 건수를 기록한다. 막는 일은 에이전트가 한다.
const MIN = 60000;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const line = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, n);
const TITLE = '지금 이용하는 분이 많습니다';
const MSG = '잠시만 기다려 주세요. 순서대로 연결해 드리고 있습니다.';
const SKIP = ['/health', '/healthz', '/actuator/*', '/favicon.ico'];

// 안내 화면. {{s}} 는 에이전트가 "몇 초 뒤"로 바꾼다 (사람마다 조금씩 다르게)
function page(c, again) {
  const how = again === 'auto' ? '<p class="s"><b>{{s}}초</b> 뒤에 자동으로 다시 연결합니다. 새로 고침을 누르지 않으셔도 됩니다.</p>'
    : again === 'stay' ? '<p class="s">방금 보낸 내용은 처리되지 않았습니다. <b>{{s}}초</b>쯤 뒤에 뒤로 가서 다시 시도해 주세요.</p>' : `<p class="s"><b>${c.retry}초</b> 뒤에 자동으로 다시 연결합니다. 새로 고침을 누르지 않으셔도 됩니다.</p>`;
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${again === 'auto' ? '<meta http-equiv="refresh" content="{{s}}">' : ''}<title>${esc(c.title || TITLE)}</title><style>
:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.6 system-ui,"Malgun Gothic",sans-serif;background:#f5f6f8;color:#1d2430}
main{max-width:420px;margin:24px;padding:36px 28px;background:#fff;border:1px solid #e3e6eb;border-radius:14px;text-align:center}h1{font-size:21px;margin:18px 0 8px;line-height:1.4}p{margin:0;color:#4a5363;word-break:keep-all}.s{margin-top:18px;font-size:14px}
.r{width:38px;height:38px;margin:0 auto;border-radius:50%;border:4px solid #dfe3ea;border-top-color:#338ced;animation:t 1s linear infinite}@keyframes t{to{transform:rotate(1turn)}}@media(prefers-reduced-motion:reduce){.r{animation:none}}
@media(prefers-color-scheme:dark){body{background:#14171c;color:#eceff4}main{background:#1d2128;border-color:#323843}p{color:#b3bac6}.r{border-color:#39404c;border-top-color:#338ced}}</style></head><body><main><div class="r"></div><h1>${esc(c.title || TITLE)}</h1><p>${esc(c.msg || MSG)}</p>${how}</main></body></html>`;
}

module.exports = function createControl(S) {
  const { storage, apps, setAlert } = S;
  const db = storage.db;
  db.exec('CREATE TABLE IF NOT EXISTS block_stats (name TEXT, minute REAL, service TEXT, n REAL, PRIMARY KEY (name, minute, service))');
  const ins = db.prepare('INSERT INTO block_stats VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET n = n + excluded.n');
  storage.onPurge.push(() => storage.purgeOld('block_stats', ['name'], 'minute', Date.now() - storage.keepMs));
  let all = storage.getSetting('controls') || {}; // 애플리케이션 → 설정
  const own = (name) => (Object.hasOwn(all, name) ? all[name] : undefined);
  const seen = new Map(); // 애플리케이션 → Map(프로세스 → { v, t })
  const recent = new Map(); // 애플리케이션 → [시각, 건수] 최근 1분

  function clean(b) {
    const int = (v, lo, hi, def) => { const n = Math.floor(Number(v)); return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; };
    const pathOf = (v) => { const p = line(v, 200).split('?')[0]; return p.startsWith('/') ? p : ''; };
    const rules = (Array.isArray(b.rules) ? b.rules : []).slice(0, 20).map((r) => ({ path: pathOf(r && r.path), max: int(r && r.max, 0, 100000, 0) })).filter((r) => r.path && r.max > 0);
    return {
      on: b.on === true, max: int(b.max, 0, 100000, 0), rules,
      skip: (Array.isArray(b.skip) ? b.skip : SKIP).slice(0, 20).map(pathOf).filter(Boolean),
      title: line(b.title, 60), msg: line(b.msg, 300), retry: int(b.retry, 3, 60, 5),
    };
  }
  const get = (name) => own(name) || { on: false, max: 0, rules: [], skip: SKIP, title: '', msg: '', retry: 5, v: 0 };
  function set(name, body, by) {
    const c = clean(body);
    if (c.on && !c.max && !c.rules.length) return { error: '몇 건까지 한꺼번에 처리할지 적어 주세요' };
    all = { ...all, [name]: { ...c, v: Math.max(Date.now(), (own(name) ? own(name).v : 0) + 1), by, at: Date.now() } };
    storage.setSetting('controls', all);
    return { conf: get(name) };
  }
  function drop(name) {
    if (!Object.hasOwn(all, name)) return;
    const { [name]: _, ...rest } = all;
    all = rest;
    storage.setSetting('controls', all);
    seen.delete(name); recent.delete(name);
  }

  // 최근 1분에 막은 것이 있으면 알린다. 막던 애플리케이션이 죽어 전송이 끊겨도 풀리도록, 전송이 올 때뿐 아니라 스스로도 다시 본다
  function alarm(name, q) {
    while (q.length && q[0][0] < Date.now() - MIN) q.shift();
    const n = q.reduce((a, x) => a + x[1], 0);
    setAlert(`blocked:${name}`, n > 0, 'warning', '몰림 막기로 요청을 막는 중', `최근 1분 ${n}건을 안내 화면으로 보냄`, { kind: 'app', name });
  }
  setInterval(() => { for (const [name, q] of recent) if (q.length) alarm(name, q); }, 5000).unref();

  // 에이전트의 전송 한 건: 막은 건수를 적고, 설정이 다르면 돌려줄 설정을 만든다
  function exchange(msg) {
    const name = msg.agent, now = Date.now();
    if (typeof msg.ctl !== 'number') return null; // 이 기능을 모르는 옛 에이전트
    let m = seen.get(name);
    if (!m) seen.set(name, (m = new Map()));
    m.set(String(msg.inst || '').slice(0, 120), { v: msg.ctl, t: now, boss: msg.boss === true });
    if (m.size > 200) for (const [k, x] of m) if (now - x.t > MIN) m.delete(k);
    const q = recent.get(name) || [];
    if (msg.blocked && typeof msg.blocked === 'object') {
      const minute = Math.floor(now / MIN) * MIN;
      let sum = 0;
      for (const [svc, v] of Object.entries(msg.blocked).slice(0, 200)) { const n = Math.floor(Number(v)); if (n > 0 && isFinite(n)) { storage.put(ins, name, minute, String(svc).slice(0, 300), n); sum += n; } }
      if (sum) q.push([now, sum]);
      recent.set(name, q);
    }
    alarm(name, q);
    const c = own(name);
    // 여기에는 설정이 없는데 에이전트는 설정을 따르고 있다 (대상을 지웠거나 저장소를 새로 만들었다): 화면에 "꺼져 있음"이라 나오므로 실제로도 풀게 한다
    if (!c) return msg.ctl > 0 ? { v: 0, on: false } : null;
    if (msg.ctl < 0 || msg.ctl === c.v) return null;
    if (!c.on) return { v: c.v, on: false };
    return { v: c.v, on: true, max: c.max, rules: c.rules, skip: c.skip, retry: c.retry, page: page(c, 'auto'), stay: page(c, 'stay'), json: JSON.stringify({ error: 'busy', message: c.title || TITLE, detail: c.msg || MSG, retryAfter: '{{s}}' }).replace('"{{s}}"', '{{s}}') };
  }

  function view(name, from, to) {
    const now = Date.now();
    const c = get(name);
    const near = [...(seen.get(name) || [])].filter(([, x]) => now - x.t < 30000), work = near.filter(([, x]) => !x.boss); // 요청을 받는 프로세스만 센다 (gunicorn 의 관리용 프로세스 등은 빼고)
    const list = (work.length ? work : near).map(([inst, x]) => ({ inst, off: x.v < 0, applied: x.v === c.v }));
    const app = apps.get(name);
    const alive = !!app && now - (app.active ? app.active.t : 0) < 30000;
    const peak = db.prepare('SELECT max(active) AS n, min(t) AS since FROM app_stats WHERE name = ?').get(name);
    const step = Math.max(MIN, Math.ceil((to - from) / 60 / MIN) * MIN);
    const lo = Math.floor(from / step) * step, lo1 = Math.floor(from / MIN) * MIN, w = storage.weight(name, from, to, MIN); // 그래프는 칸을 통째로, 합계는 기간에 든 것만
    return {
      conf: c, preview: page({ ...c }, ''), defaults: { title: TITLE, msg: MSG }, insts: list, alive,
      support: list.length ? (list.every((x) => x.off) ? 'off' : 'yes') : alive ? 'old' : 'wait', // old: 에이전트를 새 버전으로 바꿔야 한다
      now: app && app.active ? app.active.list.length : 0,
      peak: Math.round(peak.n || 0), peakSince: peak.since || 0, suggest: Math.max(20, Math.ceil(((peak.n || 0) * 2) / 10) * 10),
      step, blocked: db.prepare('SELECT CAST(minute / ? AS INTEGER) * ? AS t, sum(n) AS n FROM block_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY 1 ORDER BY 1').all(step, step, name, lo, to),
      byService: db.prepare(`SELECT service, sum(n * ${w}) AS n FROM block_stats WHERE name = ? AND minute BETWEEN ? AND ? GROUP BY service ORDER BY n DESC LIMIT 20`).all(name, lo1, to).filter((r) => r.n > 0).map((r) => ({ ...r, n: Math.max(1, Math.round(r.n)) })),
      sum: Math.round(db.prepare(`SELECT sum(n * ${w}) AS n FROM block_stats WHERE name = ? AND minute BETWEEN ? AND ?`).get(name, lo1, to).n || 0),
    };
  }
  S.control = { get, set, drop, exchange, view, preview: (b) => page(clean(b), '') };
};
