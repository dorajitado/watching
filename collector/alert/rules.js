// 알림 기준: 기본값과, 저장된 값 · 화면에서 온 값을 그 틀에 맞추는 함수.
const { oneLine, mailAddrs } = require('../core/clean');

// for = 지속 시간(초). 조건이 이 시간 동안 계속될 때만 알린다 (0 = 바로).
const DEFAULT_RULES = {
  server: { cpu: { on: true, value: 85, for: 6 }, mem: { on: true, value: 92, for: 0 }, disk: { on: true, value: 95, for: 0 }, gpu: { on: false, value: 95, for: 6 }, gpuMem: { on: true, value: 95, for: 0 }, gpuTemp: { on: true, value: 85, for: 0 } },
  app: { errRate: { on: true, value: 8, for: 0 }, slow: { on: true, value: 1500, for: 0 }, active: { on: true, value: 40, for: 0 } },
  // conn: 한도 대비 % · lock: 락을 기다리는 세션 수 · space: 한도 대비 % · repl: 원본보다 늦은 초 (복제가 멈춘 것도 이것으로 알린다)
  db: { down: { on: true, value: 0 }, conn: { on: true, value: 90, for: 10 }, lock: { on: true, value: 1, for: 15 }, space: { on: true, value: 90 }, repl: { on: true, value: 60, for: 30 } },
  game: { fps: { on: true, value: 30 } },
  url: { fail: { on: true, value: 2 } },
  web: { jsErr: { on: true, value: 5, for: 0 }, load: { on: true, value: 4000, for: 0 }, ajaxFail: { on: true, value: 20, for: 0 } },
  silent: { on: true, value: 15 },
  overrides: {}, // 대상별 기준: "server:이름" 또는 "app:이름" -> { 항목: {on, value, for} }
  webhook: { url: '', levels: ['critical', 'serious', 'warning', 'ok'], more: [] }, // more: 웹훅을 더 둔다 [{ name, url, levels, target }] (target 이 비면 모든 대상)
  mail: { host: '', port: 587, secure: 'starttls', user: '', pass: '', from: '', to: '' },
  // repeat: 문제가 풀리지 않으면 몇 분마다 다시 알릴지 (0 = 다시 알리지 않음). routes: 대상별 받는 사람 [{ target: 'server:이름' | 'server:*', to, only }]
  notify: { repeat: 0, routes: [] },
};

// DB 기준이 비었거나 0 이면 늘 울린다: 기본값으로 되돌린다. 비율은 100% 를 넘을 수 없다 (넘으면 영영 울리지 않는다)
function sane(r) {
  for (const k of ['conn', 'space', 'repl', 'lock']) if (r[k] && !(r[k].value >= 1)) r[k].value = DEFAULT_RULES.db[k].value;
  for (const k of ['conn', 'space']) if (r[k]) r[k].value = Math.min(100, r[k].value);
}
// 저장된 값 위에 기본값의 틀을 씌운다 (모르는 항목은 버리고, 숫자가 아닌 값은 기본값으로)
// keepPass: 화면은 비밀번호를 받지 못하므로, 비워서 보내면 저장된 것을 유지한다
function mergeRules(saved, keepPass) {
  const out = JSON.parse(JSON.stringify(DEFAULT_RULES));
  const take = (dst, src) => {
    if (!src || typeof src !== 'object') return dst;
    if (typeof src.on === 'boolean') dst.on = src.on;
    if (Number.isFinite(Number(src.value)) && Number(src.value) >= 0) dst.value = Number(src.value);
    if ('for' in dst && Number.isFinite(Number(src.for))) dst.for = Math.min(3600, Math.max(0, Math.round(Number(src.for))));
    return dst;
  };
  if (!saved) return out;
  for (const g of ['server', 'app', 'db', 'game', 'url', 'web']) for (const k of Object.keys(out[g])) take(out[g][k], saved[g] && saved[g][k]);
  sane(out.db);
  take(out.silent, saved.silent);
  if (out.silent.value < 5) out.silent.value = 5;
  for (const [key, o] of Object.entries(saved.overrides || {}).slice(0, 500)) {
    const g = key.split(':')[0];
    if (!['server', 'app', 'db', 'web'].includes(g) || !o || typeof o !== 'object') continue;
    const ov = {};
    for (const k of Object.keys(DEFAULT_RULES[g])) if (o[k]) ov[k] = take({ ...DEFAULT_RULES[g][k] }, o[k]);
    if (g === 'db') sane(ov);
    if (Object.keys(ov).length) out.overrides[key.slice(0, 100)] = ov;
  }
  if (saved.notify && typeof saved.notify === 'object') {
    const rp = Math.round(Number(saved.notify.repeat)) || 0;
    out.notify.repeat = rp >= 1 ? Math.min(1440, rp) : 0;
    for (const r of (Array.isArray(saved.notify.routes) ? saved.notify.routes : []).slice(0, 30)) {
      if (!r || typeof r !== 'object') continue;
      const target = oneLine(r.target, 120), to = mailAddrs(oneLine(r.to, 400)).join(', ');
      if (/^(server|net|app|db|web|url|mw|job|game|group):.+/.test(target) && to) out.notify.routes.push({ target, to, only: !!r.only });
    }
  }
  if (saved.webhook) {
    const u = String(saved.webhook.url || '').trim();
    out.webhook.url = /^https?:\/\//i.test(u) ? u.slice(0, 500) : '';
    if (Array.isArray(saved.webhook.levels)) out.webhook.levels = out.webhook.levels.filter((l) => saved.webhook.levels.includes(l));
    for (const h of (Array.isArray(saved.webhook.more) ? saved.webhook.more : []).slice(0, 10)) {
      if (!h || typeof h !== 'object') continue;
      const url = String(h.url || '').trim(), levels = ['critical', 'serious', 'warning', 'ok'].filter((l) => !Array.isArray(h.levels) || h.levels.includes(l));
      if (!/^https?:\/\//i.test(url) || !levels.length) continue;
      const target = oneLine(h.target, 120);
      out.webhook.more.push({ name: oneLine(h.name, 40), url: url.slice(0, 500), levels, target: /^(server|net|app|db|web|url|mw|job|game|group):.+/.test(target) ? target : '' });
    }
  }
  if (saved.mail) {
    const m = saved.mail;
    out.mail = {
      host: oneLine(m.host, 200),
      port: Number.isInteger(Number(m.port)) && Number(m.port) > 0 && Number(m.port) < 65536 ? Number(m.port) : 587,
      secure: ['starttls', 'tls', 'none'].includes(m.secure) ? m.secure : 'starttls',
      user: oneLine(m.user, 200),
      pass: typeof m.pass === 'string' && m.pass ? m.pass.slice(0, 500) : keepPass || '',
      from: oneLine(m.from, 200),
      to: oneLine(m.to, 500),
    };
  }
  return out;
}

module.exports = { DEFAULT_RULES, mergeRules };
