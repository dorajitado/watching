// 조회 API 와 실시간 연결 (로그인한 뒤에 쓰는 것, 읽기만 한다).
const { dec } = require('../core/clean');
const { callerOf } = require('../app/caller');
const { openStream } = require('./send');
const live = require('../core/live');
const { hide, hideDeep } = require('../core/secrets');

module.exports = function createReadRoutes(S) {
  const { PORT, project, HOST, lanIps, tlsFiles, SCHEME, tlsInfo, RETENTION_MS, storage, auth, targets, servers, apps, games, txById, urlChecks, events, clients, scoped, can, txPoint, publicRules, anomaly, otelMore, report, ops, logs, releases, dbmon, netmon, sourcemaps, funnelsOf, geo, TRUST_PROXY, rum, customState, topology, rtInfo, sendJson, PASS } = S;

  // 요청을 부른 화면: 브라우저 모니터링을 붙인 사이트의 기록에서 같은 번호를 찾는다
  function fromPage(me, x) {
    if (x.parent) return null; // 다른 서비스가 불렀다
    for (const t of targets.values()) {
      if (t.kind !== 'web' || !can(me, 'web', t.name)) continue;
      const r = storage.rumOf(t.name, x);
      if (r) return { web: t.name, page: r.page, sid: r.sid };
    }
    return null;
  }

  function snapshot(me, open) {
    const now = Date.now(), cut = live.pick(servers, apps, open, now);
    const out = { now, full: cut.all, open: open || '', mute: S.muteState(), meta: S.meta.view(me), targets: [...targets.values()], events, servers: {}, apps: {}, games: {}, urls: {}, webs: rum.snapshot(), dbs: dbmon.snapshot(), nets: netmon.snapshot(), mws: S.mwmon.snapshot(), jobs: S.jobmon.snapshot() };
    for (const u of S.urls) out.urls[u.name] = { url: me.role === 'admin' ? u.url : hide(u.url), interval: u.interval, slowMs: u.slow || 0, expect: u.expect || '', off: !!u.off, checks: urlChecks.get(u.name) || [] };
    if (me.role !== 'admin') for (const n of Object.keys(out.mws)) if (out.mws[n].url) out.mws[n] = { ...out.mws[n], url: hide(out.mws[n].url) };
    for (const [n, s] of servers) if (can(me, 'server', n)) out.servers[n] = { ...s, samples: cut.samplesOf(n, s) };
    for (const [n, a] of apps) if (can(me, 'app', n)) out.apps[n] = { tx: cut.txOf(n, a).map(txPoint), stats: a.stats, active: a.active, topology: S.seeEdges(me, topology(n, a)), home: S.homeOf(n) };
    for (const [n, g] of games) out.games[n] = { series: g.series, frames: g.frames, spikes: g.spikes, logs: g.logs, spans: g.spans, notes: g.notes };
    if (scoped(me)) {
      out.targets = out.targets.filter((t) => can(me, t.kind, t.name));
      out.events = out.events.filter((e) => e.target && can(me, e.target.kind, e.target.name));
      for (const [k, kind] of [['servers', 'server'], ['apps', 'app'], ['games', 'game'], ['urls', 'url'], ['webs', 'web'], ['dbs', 'db'], ['nets', 'net'], ['mws', 'mw'], ['jobs', 'job']]) {
        const o = out[k] || {};
        out[k] = Object.fromEntries(Object.entries(o).filter(([n]) => can(me, kind, n)));
      }
    }
    return out;
  }

  // 같은 이름의 값이 두 번 오면 처음 것만 쓴다 (권한을 확인한 값과 실제로 찾는 값이 달라지지 않게)
  const query = (url) => Object.fromEntries([...url.searchParams].reverse());
  const int = (v, dflt, lo, hi) => { const n = Math.round(Number(v)); return v != null && v !== '' && Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt; };
  const when = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 && n < 1e14 ? n : 0; };

  // 가리기 전에 저장한 기록(에러 · SQL · 알림 · 작업의 출력)이 있을 수 있어, 기록을 보여 주는 조회는 내보낼 때 한 번 더 가린다. 설정을 읽는 조회는 저장할 때 값이 바뀌지 않게 뺀다
  const RECORDS = /^\/api\/(?:events|incidents|firing|history|url-checks|report|checkup|send-log|(?:trace|rum|diag|db-cmd|job)\/|db\/|app\/[^/]+\/(?:stats|trend|tx|services|errors|map|range|releases|runtime|profile|live|work)$|web\/[^/]+\/(?:summary|list|sessions|session|paths|releases)$)/;

  // 처리했으면 그 결과를, 맡는 주소가 아니면 PASS 를 돌려준다 (그러면 화면 파일을 찾는다)
  function readRoutes(req, res, url, me) {
    const sendJson = RECORDS.test(url.pathname) ? (r, code, body) => S.sendJson(r, code, hideDeep(body, false)) : S.sendJson;
    if (url.pathname === '/api/projects' && req.method === 'GET') return sendJson(res, 200, { projects: [{ id: 'default', name: project.name && project.name !== 'default' ? project.name : '기본 프로젝트' }, ...S.extraProjects.map((p) => ({ id: p.id, name: p.name, prefix: p.prefix, created: p.created }))].filter((p) => !scoped(me) || me.scope.includes('project:' + p.id)) });
    if (url.pathname === '/api/ai' || url.pathname.startsWith('/api/ai/')) return sendJson(res, ...S.ai.read(me, url.pathname));
    if (url.pathname === '/api/users' && req.method === 'GET') return me.role === 'admin' ? sendJson(res, 200, auth.list()) : sendJson(res, 403, { error: '관리자만 볼 수 있습니다' });

    // ---------- 설정 API (이 PC의 대시보드에서만) ----------
    // 알림 기록: 화면에 실시간으로 오는 최근 300건보다 옛날 것 (볼 수 있는 대상의 것만)
    if (url.pathname === '/api/events' && req.method === 'GET') {
      const p = query(url);
      const want = Math.min(500, Math.max(1, Math.round(Number(p.limit)) || 100));
      const rows = storage.eventsPage({ ...p, see: S.seeOf(me), limit: want + 1 }); // 하나 더 읽어 남은 것이 있는지 안다
      return sendJson(res, 200, { events: rows.slice(0, want), more: rows.length > want });
    }
    // URL 하나의 확인 기록 (고른 기간, 실패 · 느림만)
    if (url.pathname === '/api/url-checks' && req.method === 'GET') {
      const p = query(url), name = String(p.name || '');
      if (!can(me, 'url', name)) return sendJson(res, 403, { error: '볼 수 없는 대상입니다' });
      const list = storage.urlList(name, Number(p.from) || 0, Number(p.to) || Date.now(), p.bad === '1', 101);
      return sendJson(res, 200, { list: list.slice(0, 100), more: list.length > 100 });
    }
    // 문제 하나하나: 언제 생겨 언제 풀렸나 (볼 수 있는 대상의 것만)
    if (url.pathname === '/api/incidents' && req.method === 'GET') {
      const p = query(url), want = Math.min(1000, Math.max(1, Math.round(Number(p.limit)) || 100));
      const rows = storage.incidents.list({ ...p, see: S.seeOf(me), limit: want + 1 });
      return sendJson(res, 200, { list: rows.slice(0, want), more: rows.length > want, now: Date.now() });
    }
    if (url.pathname === '/api/send-log' && req.method === 'GET') return me.role === 'admin' && !me.api ? sendJson(res, 200, { list: storage.incidents.sentList(Number(query(url).limit) || 50, Number(query(url).before) || 0) }) : sendJson(res, 403, { error: '관리자만 볼 수 있습니다' });
    // 지금 켜져 있는 문제와 누가 확인했는지 (볼 수 있는 대상의 것만)
    if (url.pathname === '/api/firing' && req.method === 'GET') return sendJson(res, 200, { firing: S.firingList().filter((f) => (f.target ? can(me, f.target.kind, f.target.name) : !scoped(me))) });
    if (url.pathname === '/api/mute' && req.method === 'GET') return sendJson(res, 200, { mute: S.muteState() });
    if (url.pathname === '/api/ha' && req.method === 'GET') return me.role === 'admin' && !me.api ? sendJson(res, 200, S.ha.view()) : sendJson(res, 403, { error: '관리자만 볼 수 있습니다' });
    if (url.pathname === '/api/upkeep' && req.method === 'GET') return me.role === 'admin' && !me.api ? sendJson(res, 200, S.upkeep.view()) : sendJson(res, 403, { error: '관리자만 볼 수 있습니다' });
    if (url.pathname === '/api/custom-rules' && req.method === 'GET') return sendJson(res, 200, { rules: customState(), metrics: require('../alert/custom-metrics') });
    const past = req.method === 'GET' && /^\/api\/db\/([^/]+)\/snap$/.exec(url.pathname);
    if (past) {
      const n = (k) => Number(url.searchParams.get(k)) || 0;
      if (!n('at') && !(n('from') && n('to'))) return sendJson(res, 400, { error: '언제를 볼지 적어 주세요 (at 또는 from · to)' });
      return sendJson(res, 200, dbmon.snap(dec(past[1]), { at: n('at'), from: n('from'), to: n('to') }));
    }
    const stq = req.method === 'GET' && /^\/api\/db\/([^/]+)\/stmt$/.exec(url.pathname);
    if (stq) { const to = Number(url.searchParams.get('to')) || Date.now(); return sendJson(res, 200, dbmon.stmtTrend(dec(stq[1]), String(url.searchParams.get('k') || '').slice(0, 20), Number(url.searchParams.get('from')) || to - 3600000, to)); }
    // "설정" 탭: 저장돼 있는 값 (읽기만 한다). 볼 수 있는 대상인지는 http-access 의 gate 가 먼저 본다
    const cfg = req.method === 'GET' && /^\/api\/(app|db)\/([^/]+)\/conf$/.exec(url.pathname);
    if (cfg) {
      const kind = cfg[1], name = dec(cfg[2]), t = targets.get(`${kind}:${name}`);
      if (!t) return sendJson(res, 404, { error: '없는 대상입니다' });
      return sendJson(res, 200, { ...S.keepconf.view(kind, name), first: t.first || 0, base: S.baseRulesOf(kind, name), rules: S.customRulesOf(kind, name), metrics: require('../alert/custom-metrics')[kind],
        ...(kind === 'app' ? { logs: S.logs.rulesOf(kind, name), control: S.control.saved(name), rel: S.releases.current(name), skew: t.os === 'otel' ? 0 : S.SKEW_SEC } : {}) });
    }
    if (url.pathname.startsWith('/api/db/') && req.method === 'GET') {
      const to = Number(url.searchParams.get('to')) || Date.now();
      return sendJson(res, 200, dbmon.view(dec(url.pathname.slice(8)), Number(url.searchParams.get('from')) || to - 600000, to));
    }
    if (url.pathname.startsWith('/api/db-cmd/') && req.method === 'GET') {
      const c = dbmon.cmd(url.pathname.slice(12));
      if (c && !can(me, 'db', c.name)) return sendJson(res, 403, { error: '이 대상을 볼 권한이 없습니다' });
      return c ? sendJson(res, 200, c) : sendJson(res, 404, { error: 'not found' });
    }
    if (url.pathname.startsWith('/api/net/') && req.method === 'GET') {
      const to = Number(url.searchParams.get('to')) || Date.now();
      const from = Number(url.searchParams.get('from')) || to - 1800000, pi = url.searchParams.get('port');
      return sendJson(res, 200, pi != null ? netmon.port(dec(url.pathname.slice(9)), Number(pi), from, to) : netmon.view(dec(url.pathname.slice(9)), from, to));
    }
    // 감시 항목마다: 언제부터 이 상태인지, 최근 7일에 몇 번 꺼졌는지, 포트를 누가 쥐고 있는지
    if (url.pathname === '/api/watch-info' && req.method === 'GET') {
      const sv = url.searchParams.get('server') || '';
      return can(me, 'server', sv) ? sendJson(res, 200, S.watchInfo(sv)) : sendJson(res, 403, { error: '볼 수 없는 서버입니다' });
    }
    // 미들웨어: 추가할 수 있는 제품 목록, 대상 하나의 기록과 설정
    if (url.pathname === '/api/mw-templates' && req.method === 'GET') return sendJson(res, 200, S.mwmon.catalog(!me || me.role === 'admin'));
    if (url.pathname.startsWith('/api/job/') && req.method === 'GET') {
      const q = url.searchParams, r = S.jobmon.detail(dec(url.pathname.slice(9)), Number(q.get('from')) || 0, Number(q.get('to')) || Date.now(), me.role === 'admin' && !me.api);
      return sendJson(res, r ? 200 : 404, r || { error: '없는 정기 작업입니다' });
    }
    if (url.pathname === '/api/mute-sched' && req.method === 'GET') return scoped(me) ? sendJson(res, 403, { error: '일부 대상만 볼 수 있는 계정에서는 볼 수 없습니다' }) : sendJson(res, 200, { list: S.muteSched, now: S.schedNow() });
    if (url.pathname.startsWith('/api/mw/') && req.method === 'GET') {
      const to = Number(url.searchParams.get('to')) || Date.now();
      const v = S.mwmon.view(dec(url.pathname.slice(8)), Number(url.searchParams.get('from')) || to - 1800000, to);
      if (v && v.url && me.role !== 'admin') v.url = hide(v.url);
      if (v) v.logs = v.logs.filter((l) => can(me, l.kind, l.name));
      return v ? sendJson(res, 200, v) : sendJson(res, 404, { error: '없는 대상입니다' });
    }
    // 예방 점검: 최근 7일의 추세로 앞으로 문제가 될 것을 찾는다. 일부 대상만 보는 계정에게는 그 대상의 항목만 준다.
    if (url.pathname === '/api/checkup' && req.method === 'GET') {
      const all = !scoped(me);
      return sendJson(res, 200, S.checkup.build(Date.now(), (k, n) => (k === '*' ? all : can(me, k, n))));
    }
    if (url.pathname === '/api/report' && req.method === 'GET') {
      const to = Number(url.searchParams.get('to')) || Date.now();
      const from = Math.min(to - 60000, Math.max(to - 31 * 86400000 - 3600000, Number(url.searchParams.get('from')) || to - 86400000)), q = url.searchParams;
      return sendJson(res, 200, { ...report.kind(q.get('kind') || 'all', q.get('name') || '', from, to, q.get('unit') || ''), sched: report.sched(), mailReady: !!(S.rules.mail && S.rules.mail.host && S.rules.mail.to) });
    }
    if (url.pathname === '/api/dashboards' && req.method === 'GET') return sendJson(res, 200, { boards: report.boards(), ver: S.verOf(report.boards()), mine: me.api ? [] : report.myBoards(me.name) });
    if (url.pathname === '/api/anomaly' && req.method === 'GET') return sendJson(res, 200, anomaly.view(url.searchParams.get('kind'), url.searchParams.get('name')));
    if (url.pathname === '/api/audit' && req.method === 'GET' && url.searchParams.get('format') === 'csv') {
      if (me.role !== 'admin') return sendJson(res, 403, { error: '관리자만 내보낼 수 있습니다' });
      const p = Object.fromEntries(url.searchParams);
      ops.auth(me, 'EXPORT', '/api/audit', {}, 200, S.hopIp(req));
      const two = (n) => String(n).padStart(2, '0'); const d = new Date();
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="watching-audit-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}.csv"`, 'cache-control': 'no-store' });
      return res.end(ops.auditCsv(p));
    }
    if (url.pathname === '/api/api-keys' && req.method === 'GET') return me.role === 'admin' ? sendJson(res, 200, { keys: S.apiKeys.map(({ hash, ...k }) => k) }) : sendJson(res, 403, { error: '관리자만 볼 수 있습니다' });
    if (url.pathname === '/api/audit-verify' && req.method === 'GET') return me.role === 'admin' && !me.api ? sendJson(res, 200, ops.verify()) : sendJson(res, 403, { error: '관리자만 볼 수 있습니다' });
    if (url.pathname === '/api/audit' && req.method === 'GET' && me.role === 'admin') ops.viewed(me, '감사 기록 조회', '', S.hopIp(req));
    if (url.pathname === '/api/audit' && req.method === 'GET') return me.role === 'admin' ? sendJson(res, 200, ops.audit(Object.fromEntries(url.searchParams))) : sendJson(res, 403, { error: '관리자만 볼 수 있습니다' });
    if (url.pathname === '/api/agents' && req.method === 'GET') return sendJson(res, 200, { agents: S.agents.list((k, n) => can(me, k, n)) });
    if (url.pathname === '/api/usage' && req.method === 'GET') return sendJson(res, 200, ops.usageView(url.searchParams.get('days')));
    if (url.pathname === '/api/logs' && req.method === 'GET') {
      const p = query(url);
      delete p.targets;
      // 여러 대상을 한 번에: scope=group(같은 묶음) · all(모두). 볼 수 있는 대상의 것만 넘긴다
      if (p.scope === 'all' || p.scope === 'group') {
        const g = (S.meta.of(p.kind, p.name) || {}).group;
        p.targets = p.scope === 'all' && !scoped(me) ? null : [...targets.values()].filter((t) => (t.kind === 'app' || t.kind === 'server') && can(me, t.kind, t.name) && (p.scope === 'all' || (g && (S.meta.of(t.kind, t.name) || {}).group === g))).map((t) => [t.kind, t.name]);
      }
      // 미들웨어: 이어 둔 파일에서 찾는다. 그 파일을 보낸 대상을 볼 수 있어야 한다
      delete p.links;
      let link = null;
      if (p.kind === 'mw' && !p.targets && p.targets !== null) { link = S.mwLogs.of(p.name, me); p.links = link.list; }
      const r = logs.search(p);
      if (link) Object.assign(r, { linked: link.list.length, hidden: link.hidden });
      if (p.tx && scoped(me)) { r.rows = r.rows.filter((x) => can(me, x.kind, x.name)); r.total = r.rows.length; }
      return sendJson(res, 200, r);
    }
    if (url.pathname === '/api/mw-web' && req.method === 'GET') {
      const q = url.searchParams, link = S.mwLogs.of(q.get('name') || '', me), to = Number(q.get('to')) || Date.now();
      return sendJson(res, 200, { linked: link.list.length, hidden: link.hidden, ...(link.list.length ? logs.web(link.list, Number(q.get('from')) || to - 1800000, to, q.get('sort')) : {}) });
    }
    if (url.pathname === '/api/log-sources' && req.method === 'GET') return me.role === 'admin' ? sendJson(res, 200, { list: logs.sources() }) : sendJson(res, 403, { error: '관리자만 볼 수 있습니다' });
    // 웹서버의 접속 기록 한 줄 → 그 요청을 처리한 애플리케이션의 기록
    if (url.pathname === '/api/log-tx' && req.method === 'GET') {
      const r = logs.one(Number(url.searchParams.get('id')) || 0);
      if (!r || !can(me, r.kind, r.name)) return sendJson(res, 404, { error: '이 줄은 보관 기간이 지나 지워졌습니다' });
      return sendJson(res, 200, S.mwLogs.txOf(r, me));
    }
    if (url.pathname === '/api/log-around' && req.method === 'GET') {
      const r = logs.around(Number(url.searchParams.get('id')) || 0, 40);
      if (!r || !can(me, r.me.kind, r.me.name)) return sendJson(res, 404, { error: '이 줄은 보관 기간이 지나 지워졌습니다' });
      return sendJson(res, 200, { id: r.me.id, kind: r.me.kind, name: r.me.name, src: r.me.src, rows: r.rows });
    }
    if (url.pathname === '/api/log-rules' && req.method === 'GET') return sendJson(res, 200, { rules: logs.rules() });
    if (url.pathname === '/api/settings' && req.method === 'GET') {
      if (me.role === 'admin' && !me.api) return sendJson(res, 200, { rules: publicRules(), ver: S.verOf(S.rules), urls: S.urls, watches: S.watches, webhookLast: S.webhookLast, mailLast: S.mailLast });
      // 관리자가 아닌 계정 · 조회용 API 키: 알림을 보내는 주소(웹훅 · 메일 서버 · 받는 사람)는 가리고, 볼 수 있는 대상의 것만 준다
      const pr = publicRules(), blank = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, typeof v === 'string' ? '' : Array.isArray(v) && k !== 'levels' ? [] : v]));
      pr.webhook = { ...pr.webhook, more: [], url: '', hasUrl: !!S.rules.webhook.url };
      pr.mail = blank(pr.mail);
      pr.notify = { ...pr.notify, routes: [] };
      pr.overrides = Object.fromEntries(Object.entries(pr.overrides || {}).filter(([k]) => { const i = k.indexOf(':'); return can(me, k.slice(0, i), k.slice(i + 1)); }));
      return sendJson(res, 200, { rules: pr, urls: S.urls.filter((u) => can(me, 'url', u.name)).map((u) => ({ ...u, url: hide(u.url) })), watches: S.watches.filter((w) => can(me, 'server', w.server || w.agent || w.target || '')), webhookLast: null, mailLast: null });
    }

    // "대상 추가" 안내에 쓰는 값
    if (url.pathname === '/api/project') {
      return sendJson(res, 200, { name: project.name, key: me.role === 'admin' ? project.key : '(관리자만 볼 수 있습니다)', port: PORT, host: HOST, external: HOST !== '127.0.0.1', tls: !!tlsFiles, browserKey: project.browserKey, attach: 1, platform: process.platform, now: Date.now(), addrs: me.role === 'admin' ? lanIps() : [], publicUrl: process.env.WATCHING_PUBLIC_URL || project.publicUrl || (S.proxy.trusted(req) && S.proxy.secure(req) ? S.proxy.originOf(req) : ''), rejected: me.role === 'admin' ? S.rejected || null : null, ...tlsInfo });
    }

    if (url.pathname === '/stream') {
      openStream(req, res);
      res.me = me;
      res.send(`event: init\ndata: ${JSON.stringify(snapshot(me, url.searchParams.get('open') || ''))}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    // 화면이 대상을 열었을 때: 처음에 줄여 보낸 최근 기록을 모두 준다
    // 작업 추적: 로그의 작업 번호로 묶은 흐름
    const wk = req.method === 'GET' && /^\/api\/app\/([^/]+)\/work$/.exec(url.pathname);
    if (wk) {
      const name = dec(wk[1]), p = query(url), to = when(p.to) || Date.now(), from = when(p.from) || to - 3600000, see = (n) => can(me, 'app', n);
      if (!see(name)) return sendJson(res, 403, { error: '이 대상을 볼 권한이 없습니다' });
      if (!p.id) return sendJson(res, 200, S.jobflow.list(name, from, to, see));
      const d = S.jobflow.detail(String(p.id).slice(0, 40), from, to, see);
      return d ? sendJson(res, 200, d) : sendJson(res, 404, { error: '이 기간에서 그 작업 번호를 찾지 못했습니다' });
    }
    const wo = req.method === 'GET' && /^\/api\/work-of\/([^/]+)$/.exec(url.pathname);
    if (wo) return sendJson(res, 200, { ids: S.jobflow.keysOf(dec(wo[1]), (n) => can(me, 'app', n)) });

    const lm = /^\/api\/(server|app)\/([^/]+)\/live$/.exec(url.pathname);
    if (lm) {
      const o = (lm[1] === 'server' ? servers : apps).get(dec(lm[2]));
      if (!o) return sendJson(res, 404, { error: 'not found' });
      return sendJson(res, 200, lm[1] === 'server' ? { samples: o.samples } : { tx: live.openTx(o.tx, Date.now()).map(txPoint) });
    }

    // 서버의 연결 관계: 이 서버가 지금 누구와 TCP 연결을 맺고 있는가. 상대 주소가 아는 서버면 그 이름을 붙인다.
    const cm = /^\/api\/server\/([^/]+)\/conns$/.exec(url.pathname);
    if (cm) {
      const name = dec(cm[1]);
      const sv = servers.get(name);
      if (!sv) return sendJson(res, 404, { error: 'not found' });
      const byIp = new Map(); // 주소 → 서버 이름
      for (const [n, s] of servers) { const last = s.samples.slice(-5).reverse().find((x) => x.info && Array.isArray(x.info.ips)); for (const ip of (last && last.info && Array.isArray(last.info.ips) ? last.info.ips : [])) if (!byIp.has(ip)) byIp.set(ip, n); }
      const WELL = { 22: 'SSH', 25: '메일(SMTP)', 53: 'DNS', 80: 'HTTP', 443: 'HTTPS', 1433: 'SQL Server', 1521: 'Oracle', 3306: 'MySQL', 3389: '원격 데스크톱', 5432: 'PostgreSQL', 5672: 'RabbitMQ', 6379: 'Redis', 8080: 'HTTP', 8443: 'HTTPS', 9092: 'Kafka', 9200: 'Elasticsearch', 11211: 'Memcached', 27017: 'MongoDB', [PORT]: 'Watching 수집 서버' };
      const local = (ip) => ip === '::1' || ip.startsWith('127.') || byIp.get(ip) === name;
      const p = sv.procs || {};
      const rows = (p.conns || []).map((c) => {
        const peer = local(c.ip) ? name : byIp.get(c.ip);
        return { dir: c.dir, ip: c.ip, port: c.port, n: c.n, prog: c.prog, self: local(c.ip), server: peer && can(me, 'server', peer) ? peer : undefined, svc: WELL[c.port] };
      });
      return sendJson(res, 200, { t: p.t || 0, known: Array.isArray(p.conns), states: p.states, out: rows.filter((r) => r.dir === 'out'), in: rows.filter((r) => r.dir === 'in') });
    }
    // 서버의 프로세스 하나하나. at 을 주면 그때의 것(1분 평균, 많이 쓴 것만), pid 를 주면 그 프로세스의 흐름
    const nc = /^\/api\/server\/([^/]+)\/nics$/.exec(url.pathname);
    if (nc && req.method === 'GET') { const to = Number(url.searchParams.get('to')) || Date.now(); return sendJson(res, 200, storage.nics(dec(nc[1]), Number(url.searchParams.get('from')) || to - 1800000, to)); }
    const prm = /^\/api\/server\/([^/]+)\/procs$/.exec(url.pathname);
    if (prm) {
      const name = dec(prm[1]), p = query(url), sv = servers.get(name);
      if (!sv) return sendJson(res, 404, { error: 'not found' });
      const last = sv.samples[sv.samples.length - 1] || {}, base = { memTotal: last.memTotal || 0, cpuCount: last.cpuCount || (last.cores || []).length || 0, os: last.os || (targets.get('server:' + name) || {}).os || '' };
      if (p.pid) { const to = when(p.to) || Date.now(); return sendJson(res, 200, { points: S.procs.trail(name, int(p.pid, 0, 0, 4294967295), when(p.start), when(p.from) || to - 3600000, to) }); }
      if (when(p.at)) return sendJson(res, 200, { ...base, past: true, ...S.procs.at(name, when(p.at)) });
      // 같은 서버에서 도는, 에이전트를 붙인 애플리케이션: 프로세스 번호로 잇는다
      const hosts = new Set([name, ((sv.samples.slice(-5).reverse().find((x) => x.info) || {}).info || {}).host].filter(Boolean)), appOf = {};
      for (const t of targets.values()) if (t.kind === 'app' && hosts.has(t.host) && can(me, 'app', t.name)) for (const id of S.appPids(t.name)) appOf[id] = t.name;
      return sendJson(res, 200, { ...base, ...(S.procs.live(name) || { t: 0, rows: [] }), apps: appOf });
    }
    // 상시 프로파일링: 고른 기간에 CPU 를 쓴 호출 경로
    const pm = /^\/api\/app\/([^/]+)\/profile$/.exec(url.pathname);
    if (pm) {
      const to = Number(url.searchParams.get('to')) || Date.now();
      return sendJson(res, 200, S.profiles.view(dec(pm[1]), Number(url.searchParams.get('from')) || to - 1800000, to));
    }
    // 런타임 지표 · 커넥션 풀 · 진단 목록
    const rm = /^\/api\/app\/([^/]+)\/runtime$/.exec(url.pathname);
    if (rm) {
      const name = dec(rm[1]);
      const to = Number(url.searchParams.get('to')) || Date.now();
      const from = Number(url.searchParams.get('from')) || to - RETENTION_MS;
      const diags = storage.diagList(name).map((d) => (d.status === 'wait' && Date.now() - d.t > 90000 ? { ...d, status: 'timeout' } : d));
      const inst = String(url.searchParams.get('inst') || '').slice(0, 120), infos = S.rtInsts.get(name) || new Map();
      const insts = storage.rtInsts(name, from, to).map((i) => ({ ...i, info: infos.get(i.inst) || null, last: Date.now() - i.t < 20000 ? (storage.rtLast(name, i.inst) || {}).rt : null }));
      return sendJson(res, 200, { info: (inst && infos.get(inst)) || rtInfo.get(name) || null, last: storage.rtLast(name, inst), rows: storage.rtRows(name, from, to, inst), pools: storage.rtPools(name, from, to, inst), diags, insts, inst });
    }
    if (url.pathname.startsWith('/api/diag/')) {
      const d = storage.diagOne(dec(url.pathname.slice(10)));
      if (d && !can(me, 'app', d.app)) return sendJson(res, 403, { error: '이 대상을 볼 권한이 없습니다' });
      if (d && d.kind === 'env' && me && me.role !== 'admin') return sendJson(res, 403, { error: '환경 변수와 설정은 관리자만 볼 수 있습니다' });
      if (d && d.status === 'done') d.data = require('../core/clean').hideEnv(d.kind, d.data); // 가리는 규칙이 늘기 전에 저장된 것도 가려서 보여 준다
      return d ? sendJson(res, 200, d.status === 'wait' && Date.now() - d.t > 90000 ? { ...d, status: 'timeout' } : d) : sendJson(res, 404, { error: 'not found' });
    }
    if (url.pathname.startsWith('/api/trace/')) {
      const id = dec(url.pathname.slice(11));
      if (!/^[0-9a-f]{32}$/.test(id)) return sendJson(res, 400, { error: 'bad trace id' });
      storage.flush();
      return sendJson(res, 200, { trace: id, rows: storage.traceRows(id) });
    }
    if (url.pathname.startsWith('/api/tx/')) {
      let id = dec(url.pathname.slice(8));
      if (/^[0-9a-f]{32}$/.test(id)) { // 추적 번호: 그 흐름의 첫 요청을 연다
        storage.flush();
        const rows = storage.traceRows(id), has = new Set(rows.map((r) => r.id)), seen = rows.filter((r) => can(me, 'app', r.app));
        const first = seen.find((r) => !r.parent || !has.has(r.parent.slice(0, 12))) || seen[0];
        if (!first) return sendJson(res, 404, { error: 'not found' });
        id = first.id;
      }
      const x = txById.get(id) || storage.txById(id); // 10분이 지난 것은 디스크에서
      if (x && scoped(me) && !can(me, 'app', x.agent || '')) return sendJson(res, 403, { error: '이 대상을 볼 권한이 없습니다' });
      // SQL 의 바인드 값 · 결과 미리 보기처럼 개인정보가 들어 있을 수 있는 요청 상세는 본 사실을 남긴다
      if (x && Array.isArray(x.steps) && x.steps.some((s) => s && (s.params || s.raw || s.result || s.sample || s.preview))) ops.viewed(me, '요청 상세 조회 (SQL 값 포함)', `${x.agent || ''} · ${x.service || ''}`, S.hopIp(req));
      else if (x && x.http && x.http.body) ops.viewed(me, '요청 상세 조회 (보낸 본문 포함)', `${x.agent || ''} · ${x.service || ''}`, S.hopIp(req));
      const root = x && Array.isArray(x.steps) && x.steps.some((s) => s && s.src) ? { root: S.rootOf(x) || undefined } : {};
      return x ? sendJson(res, 200, x.http ? { ...x, ...root, by: { ...callerOf(x.http.h && x.http.h['user-agent']), ...fromPage(me, x) } } : { ...x, ...root }) : sendJson(res, 404, { error: 'not found' });
    }

    // 기간: from·to (ms). 없으면 최근 10분.
    const q = url.searchParams;
    const to = when(q.get('to')) || Date.now();
    const from = when(q.get('from')) || to - RETENTION_MS;

    const otm = /^\/api\/app\/([^/]+)\/otel-metrics$/.exec(url.pathname);
    if (otm) { const to = Number(url.searchParams.get('to')) || Date.now(); return sendJson(res, 200, otelMore.view(dec(otm[1]), Number(url.searchParams.get('from')) || to - 1800000, to)); }
    const relm = /^\/api\/app\/([^/]+)\/releases$/.exec(url.pathname);
    if (relm) return sendJson(res, 200, releases.view(dec(relm[1]), url.searchParams.get('rel') || ''));
    // /api/app/<이름>/stats | tx | services
    const m = /^\/api\/app\/([^/]+)\/(stats|trend|users|control|tx|services|insts|range|errors|map)$/.exec(url.pathname);
    if (m) {
      const name = dec(m[1]);
      storage.flush(); // 방금 들어온 것까지 포함해서 읽는다
      if (m[2] === 'stats') {
        const cnt = storage.txCount(name, from, to).n, heavy = cnt > 60000; // 너무 많으면 하나하나 세지 않고 1분 합계를 쓴다 (그동안 수집이 멈추지 않게)
        const d = storage.appStats(name, from, to, heavy), more = S.stats.view(name, from, to);
        if (heavy) { const p = storage.p95s(name, from, to, cnt); d.services = S.stats.services(name, from, to).map((s) => ({ ...s, p95: p.get(s.service) ?? null })); d.total = d.services.reduce((a, x) => a + x.count, 0); d.byMin = true; }
        // 요청 한 건 한 건은 몇 시간만 남는다. 그보다 앞의 기간까지 고르면 1분 합계로 만든 표를 쓴다 (건수가 더 많은 쪽이 온전한 기록이다)
        if (from < Date.now() - storage.keepTxMs) {
          const long = S.stats.services(name, from, to), n = long.reduce((a, x) => a + x.count, 0);
          if (n > d.total || heavy) { d.long = d.byMin = true; if (!heavy) { d.services = long; d.total = n; } }
          const cut = Date.now() - storage.keepTxMs; d.txFrom = Math.max(from, Math.min(cut, storage.txCount(name, from, to).first ?? cut)); // 에러 목록은 이때부터만 있다 (지우는 것은 몇 분 늦을 수 있어, 남아 있는 첫 기록이 더 앞이면 그때부터)
          d.errOld = storage.errsBefore(name, from, Math.min(to, d.txFrom)); // 그 앞의 실패는 수만 안다
        }
        // 실패는 요청 기록이 남아 있는 동안의 것만 셀 수 있다. 에러 화면의 분모도 같은 동안의 요청이어야 한다
        if (d.byMin || d.txFrom) d.seen = [...storage.serviceCounts(name, from, to).values()].reduce((a, n) => a + n, 0);
        for (const x of d.services) x.k = S.stats.hashOf('svc', x);
        for (const x of d.sqls) x.k = S.stats.hashOf('sql', x);
        // 일부 대상만 보는 계정에게는 볼 수 없는 애플리케이션의 이름을 알리지 않는다
        for (const c of more.callers) if (c.kind === 'app' && !can(me, 'app', c.caller)) { c.caller = ''; c.kind = 'hidden'; }
        return sendJson(res, 200, { ...d, ...more, admin: me.role === 'admin' });
      }
      if (m[2] === 'errors') { // 에러 화면: 언제 · 무엇이 · 어느 기능에서
        const e = storage.appErrors(name, from, to), all = storage.serviceCounts(name, from, to);
        return sendJson(res, 200, { ...e, services: e.services.map((x) => ({ ...x, all: Math.max(x.n, all.get(x.service) || 0) })) });
      }
      if (m[2] === 'control') return sendJson(res, 200, { ...S.control.view(name, from, to), admin: me.role === 'admin' });
      if (m[2] === 'trend') {
        const t = S.stats.trend(name, q.get('dim') || 'svc', String(q.get('k') || '').split(',').filter(Boolean), from, to);
        return t ? sendJson(res, 200, t) : sendJson(res, 400, { error: '모르는 통계 종류입니다' });
      }
      if (m[2] === 'users') return sendJson(res, 200, S.stats.users(name, q.get('dim') || '', q.get('k') || '', from, to));
      if (m[2] === 'map') return sendJson(res, 200, { home: S.homeOf(name), edges: S.seeEdges(me, S.stats.pastMap(name, from, to)), span: storage.span(from, to, 60000) });
      if (m[2] === 'insts') return sendJson(res, 200, storage.insts(name, from, to));
      if (m[2] === 'services') return sendJson(res, 200, storage.services(name, from, to));
      if (m[2] === 'range') return sendJson(res, 200, storage.appRange(name, from, to, Math.max(50, Math.min(60000, Number(q.get('apdex')) || 500))));
      return sendJson(res, 200, storage.searchTx(name, from, to, {
        service: q.get('service') || '',
        min: int(q.get('min'), 0, 0, 1e9), max: int(q.get('max'), 0, 0, 1e9),
        inst: q.get('inst') || '', ip: String(q.get('ip') || '').trim().slice(0, 64), stack: q.get('stack') === '1',
        onlyErr: q.get('error') === '1',
        errKey: q.get('ek') || '',
        status: q.get('st') || '',
        text: String(q.get('q') || '').trim().slice(0, 200),
        multi: q.get('multi') === '1',
        limit: int(q.get('limit'), 200, 1, 5000),
        offset: int(q.get('offset'), 0, 0, 1e9),
        sort: q.get('sort') || 'slow',
      }));
    }

    // 브라우저: /api/web/<이름>/summary | list ,  /api/rum/trace/<번호> = 브라우저의 서버 호출과 이어진 서버 쪽 요청
    const wm = /^\/api\/web\/([^/]+)\/(summary|list|sessions|session|paths|releases|replay|settings)$/.exec(url.pathname);
    if (wm) {
      const name = dec(wm[1]);
      if (wm[2] === 'paths') { const fl = funnelsOf(name); const f = fl.find((x) => x.name === q.get('funnel')) || fl[0]; return sendJson(res, 200, { ...rum.paths(name, from, to, f ? f.steps : []), saved: f ? f.steps : [], funnel: f ? f.name : '', funnels: fl.map((x) => x.name) }); }
      if (wm[2] === 'releases') return sendJson(res, 200, rum.releases(name, from, to));
      if (wm[2] === 'replay') { ops.viewed(me, '화면 다시 보기 조회', `${name} · 방문 ${String(q.get('sid') || '').slice(0, 12)}`, S.hopIp(req)); return sendJson(res, 200, rum.replay(name, q.get('sid') || '')); }
      if (wm[2] === 'settings') return sendJson(res, 200, { admin: me.role === 'admin', origins: scoped(me) ? [] : S.webOrigins, limited: S.webOrigins.length > 0, traffic: scoped(me) ? { seen: [], rejected: [] } : rum.traffic(), partial: scoped(me), maps: sourcemaps.list(name), replay: storage.replayTotal(), geo: { ...geo.status(), proxy: TRUST_PROXY }, collector: `${SCHEME}://${req.headers.host}` });
      if (wm[2] === 'summary') return sendJson(res, 200, rum.summary(name, from, to));
      if (wm[2] === 'sessions') return sendJson(res, 200, rum.sessions(name, from, to, { q: q.get('q') || '', only: q.get('only') || '', sort: q.get('sort') || 'recent', page: Number(q.get('page')) || 0, cc: q.get('cc') || '' }));
      if (wm[2] === 'session') { const one = rum.session(name, q.get('sid') || ''); return one ? sendJson(res, 200, one) : sendJson(res, 404, { error: 'not found' }); }
      const type = ['page', 'ajax', 'error'].includes(q.get('type')) ? q.get('type') : 'ajax';
      return sendJson(res, 200, rum.list(name, from, to, { type, item: q.get('item') || '', sort: q.get('sort') }));
    }
    if (url.pathname.startsWith('/api/rum/trace/')) {
      storage.flush();
      const link = storage.linkOf(dec(url.pathname.slice(15)));
      return link ? sendJson(res, 200, link) : sendJson(res, 404, { error: 'not found' });
    }

    // 기간 그래프용 지표: /api/history?kind=server|app&name=&from=&to=
    if (url.pathname === '/api/history') {
      const kind = ['server', 'url', 'web'].includes(q.get('kind')) ? q.get('kind') : 'app';
      return sendJson(res, 200, storage.history(kind, q.get('name') || '', from, to));
    }
    if (url.pathname === '/api/storage') return sendJson(res, 200, { ...storage.info(), space: S.space.view() });
    return PASS;
  }

  Object.assign(S, { snapshot, readRoutes });
};
