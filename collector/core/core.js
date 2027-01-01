// 함께 쓰는 상태: 대상 목록과 대상별 최근 데이터(메모리), 프로젝트, 계정별 권한, 화면으로 보내는 실시간 연결.
const crypto = require('node:crypto');
const { badName, slimSample } = require('./clean');
const { hide } = require('./secrets');

module.exports = function createCore(S) {
  const { project, RETENTION_MS, storage } = S;

  // ---------- 프로젝트(고객사 · 팀별 묶음) ----------
  // 기본 프로젝트(project.json 의 키) 말고도 프로젝트를 더 만들 수 있다. 추가 프로젝트의 키는 해시로만 저장하고, 그 키로 들어온 대상에 프로젝트 꼬리표를 붙인다.
  S.extraProjects = null; // 저장소가 준비된 뒤에 읽는다
  const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
  function projectOfKey(given) {
    const g = Buffer.from(String(given || '')), want = Buffer.from(project.key);
    if (g.length === want.length && crypto.timingSafeEqual(g, want)) return 'default';
    if (!S.extraProjects || !g.length) return null;
    const h = sha256(g);
    const p = S.extraProjects.find((x) => x.hash === h);
    return p ? p.id : null;
  }
  function keyOk(req) { return !!projectOfKey(req.headers['x-watching-key']); }
  S.ingestKeyed = false; // 프로젝트 키를 달고 온 묶음인가 (같은 PC 의 키 없는 에이전트는 어느 프로젝트의 대상에도 보낼 수 있다)
  // 다른 프로젝트가 이미 쓰는 이름인가 (서로의 데이터가 섞이거나 이름을 빼앗기지 않게)
  const foreign = (kind, name) => { if (!S.ingestKeyed) return false; const t = targets.get(`${kind}:${name}`); return !!t && (t.project || 'default') !== (S.ingestProject || 'default'); };
  S.ingestProject = null; // 지금 받고 있는 묶음이 어느 프로젝트 키로 왔는지 (touch 가 새 대상에 붙인다)
  S.projTags = {}; // '종류:이름' → 프로젝트 (다시 켜도 남게 저장한다)
  let projTagTimer = null;
  function setProj(t, id) {
    if (id) { t.project = id; S.projTags[`${t.kind}:${t.name}`] = id; } else { t.project = ''; delete S.projTags[`${t.kind}:${t.name}`]; }
    if (!projTagTimer) projTagTimer = setTimeout(() => { projTagTimer = null; storage.setSetting('targetProjects', S.projTags); }, 2000);
  }

  // 저장해 둔 프로젝트 목록과 대상별 꼬리표
  S.extraProjects = (storage.getSetting('projects') || []).filter((p) => p && p.id && p.hash);
  S.projTags = storage.getSetting('targetProjects') || {};

  // ---------- 저장소 (메모리, 대상별) ----------
  const targets = new Map(); // "종류:이름" -> {kind, name, first, last, os}
  const servers = new Map(); // 이름 -> {samples: [], procs: {t, list}}
  const apps = new Map(); // 이름 -> {tx: [], stats: [], active: {t, list}, buckets: Map}
  const games = new Map(); // 이름 -> {series, frames, spikes, logs, spans, notes, lowFps}
  const txById = new Map();
  const restoredTraces = []; // 다시 켰을 때 디스크에서 되살린 요청의 추적 번호
  const urlChecks = new Map(); // URL 이름 -> [{t, ms, status, ok, error}]
  const events = []; // {id, t, level, title, detail, target}

  const newServer = () => ({ samples: [], procs: { t: 0, list: [] } });
  const newApp = () => ({ tx: [], stats: [], active: { t: 0, list: [] }, buckets: new Map() });
  const newGame = () => ({ series: [], frames: [], spikes: [], logs: [], spans: [], notes: [], lowFps: 0 });
  function getOr(map, name, make) {
    let v = map.get(name);
    if (!v) map.set(name, (v = make()));
    return v;
  }

  // 에이전트가 데이터를 보낼 때마다 호출: 처음 보는 대상이면 등록하고 대시보드에 알린다.
  function touch(kind, name, extra) {
    const key = `${kind}:${name}`;
    let t = targets.get(key);
    if (badName(name)) return { kind, name, first: 0, last: 0 }; // 등록하지 않는다
    if (!t) {
      t = { kind, name, first: Date.now(), last: 0 };
      targets.set(key, t);
      if (S.ingestProject && S.ingestProject !== 'default') setProj(t, S.ingestProject);
      Object.assign(t, extra);
      t.last = Date.now(); storage.targets([t]); // 새 대상은 바로 저장한다 (5초 주기를 기다리다 꺼지면 목록에서 빠진다)
      broadcast('target', t);
      return t;
    }
    Object.assign(t, extra);
    t.last = Date.now();
    return t;
  }

  function prune() {
    const cut = Date.now() - RETENTION_MS;
    for (const list of urlChecks.values()) while (list.length && list[0].t < cut) list.shift();
    for (const s of servers.values()) while (s.samples.length && s.samples[0].t < cut) s.samples.shift();
    for (const a of apps.values()) {
      while (a.stats.length && a.stats[0].t < cut) a.stats.shift();
      while (a.tx.length && a.tx[0].end < cut) txById.delete(a.tx.shift().id);
    }
    for (const g of games.values()) {
      while (g.series.length && g.series[0].t < cut) g.series.shift();
      let n = 0;
      while (n < g.frames.length && g.frames[n][0] < cut) n++;
      if (n) g.frames.splice(0, n);
      for (const k of ['spikes', 'logs', 'spans', 'notes']) if (g[k].length > 300) g[k].splice(0, g[k].length - 300);
    }
  }

  // ---------- 재시작 복구: 디스크에 남은 최근 10분을 메모리로 되살린다 ----------
  {
    const r = storage.loadRecent(Date.now() - RETENTION_MS);
    for (const t of r.targets) if (!badName(t.name)) targets.set(`${t.kind}:${t.name}`, { kind: t.kind, name: t.name, first: t.first, last: t.last, os: t.os || undefined, host: t.host || undefined });
    events.push(...r.events);
    for (const m of r.samples) getOr(servers, m.agent, newServer).samples.push({ ...m, io: m.io && { ...m.io } });
    for (const s of servers.values()) s.samples.slice(0, -1).forEach(slimSample);
    for (const st of r.stats) getOr(apps, st.name, newApp).stats.push({ t: st.t, tps: st.tps, avg: st.avg, err: st.err, active: st.active });
    for (const { name, x } of r.tx) {
      if (!x || typeof x !== 'object') continue;
      if (!Array.isArray(x.steps)) x.steps = []; // 저장된 한 줄이 이상해도 화면 전체가 막히지 않게
      getOr(apps, name, newApp).tx.push(x);
      txById.set(x.id, x);
      if (x && typeof x.trace === 'string' && x.trace.length === 32) restoredTraces.push([x.trace, x.id]);
    }
    for (const { name, sec } of r.series) getOr(games, name, newGame).series.push(sec);
    for (const k of ['spikes', 'logs', 'spans', 'notes']) for (const { name, item } of r[k]) getOr(games, name, newGame)[k].push(item);
    for (const { name, c } of r.urlChecks) getOr(urlChecks, name, () => []).push(c);
    const n = r.samples.length + r.stats.length + r.tx.length + r.series.length;
    if (n) console.log(`저장소에서 최근 10분 복구: 서버 지표 ${r.samples.length} · 트랜잭션 ${r.tx.length} · 이벤트 ${r.events.length}`);
  }

  // 추적 번호 → 그 요청의 번호 (로그 줄을 요청과 잇는 데 쓴다)
  const traceRoot = new Map(restoredTraces);

  // 되살린 대상에 프로젝트 꼬리표를 다시 붙인다 (지워진 프로젝트의 것은 버린다)
  function retag() {
    for (const [k, id] of Object.entries(S.projTags)) { const t = targets.get(k); if (t && S.extraProjects.some((p) => p.id === id)) t.project = id; else if (!S.extraProjects.some((p) => p.id === id)) delete S.projTags[k]; }
  }

  // ---------- SSE ----------
  const clients = new Set();
  // ---------- 대상별 권한: 계정의 scope 가 비어 있으면 전체, 아니면 적힌 대상만 ----------
  const scoped = (me) => !!(me && me.role !== 'admin' && me.scope && me.scope.length);
  // scope 에는 대상('app:shop-api'), 종류 전체('server:*'), 프로젝트 전체('project:<id>') 를 적을 수 있다
  const can = (me, kind, name) => { if (!scoped(me)) return true; if (me.scope.includes(`${kind}:${name}`) || me.scope.includes(`${kind}:*`)) return true; const t = targets.get(`${kind}:${name}`); return !!t && me.scope.includes(`project:${t.project || 'default'}`); };
  // can 과 같은 뜻을 DB 에서 바로 거를 수 있는 목록으로 (전부 보는 계정이면 null)
  const seeOf = (me) => {
    if (!scoped(me)) return null;
    const mine = [...targets.values()].filter((t) => me.scope.includes(`project:${t.project || 'default'}`)).map((t) => `${t.kind}:${t.name}`);
    return { kinds: me.scope.filter((s) => s.endsWith(':*')).map((s) => s.slice(0, -2)), names: [...me.scope, ...mine] };
  };
  const EVENT_KIND = { server: 'server', procs: 'server', stat: 'app', tx: 'app', active: 'app', topology: 'app', game: 'game', url: 'url', 'url-conf': 'url', web: 'web', db: 'db', net: 'net', mw: 'mw', 'mw-conf': 'mw', job: 'job' };
  // 호출 관계도: 일부 대상만 보는 계정에게는 볼 수 없는 애플리케이션의 이름을 알리지 않는다 (통계 화면의 "부른 쪽" 과 같다)
  const seeEdges = (me, edges) => (!scoped(me) ? edges : edges.map((e) => (e.kind !== 'app' || (can(me, 'app', e.from) && can(me, 'app', e.to)) ? e : { ...e, kind: 'hidden', [can(me, 'app', e.from) ? 'to' : 'from']: '볼 수 없는 애플리케이션' })));
  function broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    // URL 모니터와 미들웨어의 주소에는 비밀번호나 토큰이 들어 있을 수 있다. 그대로 보는 것은 고칠 수 있는 관리자만이다
    const shut = /^(?:url|url-conf|mw-conf)$/.test(event) && data.url ? hide(data.url) : '', covered = shut && shut !== data.url ? `event: ${event}\ndata: ${JSON.stringify({ ...data, url: shut })}\n\n` : msg;
    for (const res of clients) {
      if (scoped(res.me)) {
        const d = data || {};
        const tg = event === 'event' ? d.target : event === 'target' || event === 'target-gone' || event === 'meta' ? d : { kind: EVENT_KIND[event], name: d.agent || d.name };
        if (!tg || !tg.kind || !can(res.me, tg.kind, tg.name)) continue; // 모르는 종류는 보내지 않는다
        if (event === 'topology') { if (res.backlog() <= 8e6) res.send(`event: topology\ndata: ${JSON.stringify({ ...d, edges: seeEdges(res.me, d.edges) })}\n\n`); continue; }
      }
      // 받는 쪽이 멈춰 있으면(잠든 노트북 등) 보낼 것이 끝없이 쌓인다. 8MB 를 넘으면 끊는다. 화면은 스스로 다시 연결해 처음부터 받는다
      if (res.backlog() > 8e6) { clients.delete(res); res.destroy(); continue; }
      res.send(res.me && res.me.role === 'admin' ? msg : covered);
    }
  }

  // 분포도에 그릴 최소 정보만 보낸다 (상세는 클릭 시 조회).
  // 여덟 번째 칸: 이 요청에 이어진 다른 서비스가 있는가 (받은 쪽이 먼저 끝나 먼저 도착하므로, 부른 쪽이 올 때는 대개 알고 있다)
  const traceApps = new Map(); // 추적 번호 → 이 번호로 기록을 보낸 애플리케이션 하나. 둘 이상이면 true
  function multi(x) {
    if (typeof x.trace !== 'string' || !x.trace) return 0;
    const had = traceApps.get(x.trace);
    if (had === true) return 1;
    if (had && had !== x.agent) { traceApps.set(x.trace, true); return 1; }
    if (!had) { traceApps.set(x.trace, x.agent); if (traceApps.size > 60000) traceApps.delete(traceApps.keys().next().value); }
    return x.parent ? 1 : 0;
  }
  // 그 뒤 칸은 요청 찾기의 줄(searchTx)과 같은 자리: 8 = 응답 코드, 15 = 어느 인스턴스 (여러 대로 돌 때만)
  const txPoint = (x) => {
    const p = [x.id, x.end, x.elapsed, x.error ? 1 : 0, x.service, x.sqlTime, x.apiTime, multi(x), (x.http && x.http.st) || 0], a = apps.get(x.agent);
    if (x.inst && a && a.insts && a.insts.size > 1) p.push('', 0, 0, 0, 0, '', x.inst);
    return p;
  };

  Object.assign(S, { sha256, projectOfKey, keyOk, foreign, setProj, targets, servers, apps, games, txById, restoredTraces, urlChecks, events, newServer, newApp, newGame, getOr, touch, prune, traceRoot, retag, clients, scoped, can, seeOf, EVENT_KIND, broadcast, seeEdges, txPoint });
};
