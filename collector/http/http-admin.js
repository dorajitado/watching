// 설정을 바꾸는 API (POST · DELETE). 계정 관련 요청 말고는 관리자만 쓸 수 있다.
const crypto = require('node:crypto');
const { oneLine, cleanOrigins, cleanSteps, dec } = require('../core/clean');
const { mergeRules } = require('../alert/rules');
const { sendWebhook, sendMail } = require('../alert/mailer');
const { buildMail } = require('../alert/mail-template');
const { KINDS } = require('../report/report-kinds');

module.exports = function createAdminRoutes(S) {
  const { project, sha256, setProj, storage, auth, targets, servers, apps, broadcast, publicRules, checkWatches, DASH_URL, report, sendReport, ops, logs, dbmon, sourcemaps, funnelsOf, geo, rum, setCustomRules, customState, removeTarget, removeUrl, diagQueue, sendJson } = S;

  function adminRoutes(req, res, url, me, local) {
    // 다른 웹사이트가 이 PC의 브라우저를 통해 설정을 바꾸지 못하게 한다
    const origin = req.headers.origin;
    if (!String(req.headers['content-type'] || '').startsWith('application/json') || (origin && origin !== S.proxy.originOf(req))) {
      return sendJson(res, 403, { error: 'forbidden' });
    }
    // 크기로 제한한다 (조각 수로 세면, 잘게 나뉘어 온 요청이 중간에 잘린다)
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 2e6) chunks.push(c); });
    req.on('end', () => (async () => {
      if (size > 2e6) return sendJson(res, 413, { error: '요청이 너무 큽니다 (2MB 까지)' });
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        if (!body || typeof body !== 'object') body = {};
      } catch {
        return sendJson(res, 400, { error: '형식이 잘못되었습니다' });
      }
      const a = auth.handle(req, res, url.pathname, body, me, local);
      if (a) {
        if (a[2] !== false) ops.auth(me, req.method, url.pathname, body, a[0], S.hopIp(req)); // false: 아직 끝나지 않은 단계라 남길 것이 없다
        if (req.method === 'DELETE' && url.pathname.startsWith('/api/users/') && a[0] === 200) S.ai.forget(dec(url.pathname.slice(11)));
        return sendJson(res, a[0], a[1]);
      }
      if (!me) return sendJson(res, 401, { error: '로그인이 필요합니다' });
      // 나만 보는 대시보드는 보기 전용 계정도 자기 것을 저장할 수 있다
      if (url.pathname === '/api/my-dashboards' && req.method === 'POST') return sendJson(res, 200, { boards: report.setMyBoards(me.name, body.boards) });
      // 알림 확인 · 담당자: 보기 전용 계정도 자기가 볼 수 있는 대상의 문제는 "내가 보고 있다"고 표시할 수 있다 (API 키로는 안 된다)
      if (url.pathname === '/api/ack' && (req.method === 'POST' || req.method === 'DELETE')) {
        if (me.api) return sendJson(res, 403, { error: 'API 키로는 알림을 확인 처리할 수 없습니다' });
        const key = String(req.method === 'DELETE' ? url.searchParams.get('key') || '' : body.key || '');
        const f = S.firingList().find((x) => x.key === key);
        if (!f) return sendJson(res, 404, { error: '이미 해소됐거나 없는 알림입니다' });
        if (f.target ? !S.can(me, f.target.kind, f.target.name) : S.scoped(me)) return sendJson(res, 403, { error: '이 대상을 볼 권한이 없습니다' });
        ops.request(me, req.method, url.pathname, { key, title: f.title, target: f.target && f.target.name, owner: body.owner }, S.hopIp(req));
        if (req.method === 'DELETE') { S.unackAlert(key); return sendJson(res, 200, { ok: true, ack: null }); }
        return sendJson(res, 200, { ok: true, ack: S.ackAlert(key, me.name, body.owner, body.note) });
      }
      // AI 에게 묻기: 로그인한 사람이면 자기가 볼 수 있는 대상에 대해 물을 수 있다. 설정은 아래에서 관리자만 바꾼다
      const ai = S.ai.write(me, req.method, url.pathname, body, S.hopIp(req));
      if (ai) {
        if (url.pathname === '/api/ai/ask') ops.request(me, 'POST', url.pathname, body, S.hopIp(req), ai[0] < 400);
        return sendJson(res, ai[0], ai[1]);
      }
      if (me.role !== 'admin') return sendJson(res, 403, { error: '보기 전용 계정은 설정을 바꿀 수 없습니다' });
      if (url.pathname === '/api/control' && body.preview) return sendJson(res, 200, { html: S.control.preview(body) }); // 안내 화면 미리 보기: 아무것도 바꾸지 않는다
      // 감사 기록은 결과를 보고 남긴다: 거절된 변경이 성공한 것처럼 남으면 안 된다. 답을 보내기 직전에 남기고, 답 없이 끊겼으면 끊길 때 남긴다.
      const ip = S.hopIp(req), end = res.end;
      let noted = false;
      const note = (ok) => { if (noted) return; noted = true; try { ops.request(me, req.method, url.pathname, body, ip, ok); } catch (e) { console.error('감사 기록을 남기지 못했습니다:', e.message); } };
      res.end = function (...a) { note(res.statusCode < 400); return end.apply(this, a); };
      res.once('close', () => note(false));
      if (req.method === 'POST' && ['/api/ai/settings', '/api/ai/test', '/api/ai/models'].includes(url.pathname)) {
        const r = url.pathname === '/api/ai/settings' ? S.ai.save(body) : url.pathname === '/api/ai/test' ? await S.ai.test(body) : await S.ai.models(body);
        return sendJson(res, r.error ? 400 : 200, r);
      }
      if (url.pathname === '/api/projects' && req.method === 'POST') {
        const name = String(body.name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40);
        if (!name) return sendJson(res, 400, { error: '프로젝트 이름을 적어 주세요' });
        if (S.extraProjects.length >= 50) return sendJson(res, 400, { error: '프로젝트는 50개까지 만들 수 있습니다' });
        if (name === project.name || S.extraProjects.some((p) => p.name === name)) return sendJson(res, 400, { error: '같은 이름의 프로젝트가 이미 있습니다' });
        const key = 'wp_' + crypto.randomBytes(24).toString('hex');
        const p = { id: 'p' + crypto.randomBytes(4).toString('hex'), name, hash: sha256(key), prefix: key.slice(0, 9), created: Date.now() };
        S.extraProjects.push(p);
        storage.setSetting('projects', S.extraProjects);
        return sendJson(res, 200, { key, project: { id: p.id, name: p.name, prefix: p.prefix, created: p.created } });
      }
      if (url.pathname.startsWith('/api/projects/') && req.method === 'DELETE') {
        const id = dec(url.pathname.slice(14));
        if (!S.extraProjects.some((p) => p.id === id)) return sendJson(res, 404, { error: '없는 프로젝트입니다' });
        S.extraProjects = S.extraProjects.filter((p) => p.id !== id);
        storage.setSetting('projects', S.extraProjects);
        for (const t of targets.values()) if (t.project === id) { setProj(t, ''); broadcast('target', t); }
        return sendJson(res, 200, {});
      }
      if (url.pathname === '/api/target-meta' && req.method === 'POST') { const r = S.meta.set(String(body.kind || ''), String(body.name || ''), body); return sendJson(res, r.error ? 404 : 200, r); }
      if (url.pathname === '/api/reports') return sendJson(res, 200, { sched: report.setSched(body) });
      if (url.pathname === '/api/dashboards') {
        if (body.ver && body.ver !== S.verOf(report.boards())) return sendJson(res, 409, { error: '그 사이에 다른 사람이 대시보드를 고쳤습니다', stale: true, boards: report.boards(), ver: S.verOf(report.boards()) });
        const boards = report.setBoards(body.boards);
        return sendJson(res, 200, { boards, ver: S.verOf(boards) });
      }
      // 외부 연동용 API 키: 만들 때 한 번만 전체 값을 돌려주고, 저장은 해시로만 한다
      if (url.pathname === '/api/api-keys' && req.method === 'POST') {
        const name = oneLine(body.name, 40);
        if (!name) return sendJson(res, 400, { error: '어디에 쓸 키인지 이름을 적어 주세요' });
        if (S.apiKeys.length >= 20) return sendJson(res, 400, { error: 'API 키는 20개까지 만들 수 있습니다' });
        const key = 'wk_' + crypto.randomBytes(24).toString('hex');
        const k = { id: crypto.randomBytes(4).toString('hex'), name, prefix: key.slice(0, 9), hash: sha256(key), created: Date.now(), by: me.name, last: 0 };
        S.apiKeys.push(k); storage.setSetting('apiKeys', S.apiKeys);
        const { hash, ...pub } = k;
        return sendJson(res, 200, { key, info: pub });
      }
      if (url.pathname.startsWith('/api/api-keys/') && req.method === 'DELETE') {
        const id = dec(url.pathname.slice(14));
        const n = S.apiKeys.length;
        S.apiKeys = S.apiKeys.filter((k) => k.id !== id); storage.setSetting('apiKeys', S.apiKeys);
        return sendJson(res, n === S.apiKeys.length ? 404 : 200, n === S.apiKeys.length ? { error: '없는 키입니다' } : {});
      }
      if (url.pathname === '/api/report-send') {
        const to = Number(body.to) || Date.now();
        const unit = { day: '일간', week: '주간', month: '월간' }[body.unit] ? body.unit : '';
        const r = await sendReport(({ day: '일간 ', week: '주간 ', month: '월간 ' }[unit] || '') + '보고서', Number(body.from) || to - 86400000, to, { kind: Object.hasOwn(KINDS, String(body.kind)) ? body.kind : 'all', name: String(body.name || '').slice(0, 120), unit });
        return sendJson(res, r.ok ? 200 : 400, r.ok ? {} : { error: r.error });
      }
      if (url.pathname === '/api/control') {
        const app = String(body.app || '').slice(0, 80);
        if (!targets.has('app:' + app)) return sendJson(res, 404, { error: '없는 애플리케이션입니다' });
        const r = S.control.set(app, body, me.name);
        return sendJson(res, r.error ? 400 : 200, r);
      }
      if (url.pathname === '/api/ip-mode') return sendJson(res, 200, { ipMode: S.stats.setIpMode(String(body.mode || '')) });
      if (url.pathname === '/api/billing') return sendJson(res, 200, { price: ops.setPrice(body.price) });
      if (url.pathname === '/api/diag') {
        const app = String(body.app || '').slice(0, 80);
        const kind = ['snapshot', 'cpu', 'heap', 'threads', 'histo', 'env', 'class'].includes(body.kind) ? body.kind : '';
        if (!app || !kind || !apps.has(app)) return sendJson(res, 400, { error: '대상 또는 종류가 잘못되었습니다' });
        const inst = String(body.inst || '').slice(0, 120), q1 = String(body.q || '').replace(/[^\w.$]/g, '').slice(0, 120);
        if (kind === 'class' && q1.length < 3) return sendJson(res, 400, { error: '클래스 이름을 세 글자 이상 적어 주세요' });
        const d = { id: crypto.randomBytes(6).toString('hex'), app, t: Date.now(), kind, status: 'wait', by: me.name + (inst ? ' · ' + inst : ''), data: q1 ? { q: q1 } : {} };
        storage.diagPut(d);
        const q = diagQueue.get(app) || [];
        q.push({ id: d.id, kind, sec: Math.min(30, Math.max(2, Number(body.sec) || 10)), t: d.t, ...(q1 ? { q: q1 } : {}), ...(inst ? { inst } : {}) });
        diagQueue.set(app, q.slice(-6));
        return sendJson(res, 200, { id: d.id });
      }
      if (url.pathname === '/api/db-cmd') {
        const kind = ['explain', 'cancel', 'terminate'].includes(body.kind) ? body.kind : '';
        if (!kind) return sendJson(res, 400, { error: 'bad kind' });
        const r = dbmon.request(String(body.name || ''), { kind, sql: body.sql, pid: body.pid, since: body.since }, me.name);
        return sendJson(res, r.error ? 409 : 200, r);
      }
      if (url.pathname === '/api/log-rules') {
        logs.setRules(body.rules);
        return sendJson(res, 200, { rules: logs.rules() });
      }
      if (url.pathname === '/api/custom-rules') {
        if (!body.add && !body.del && !body.edit && !Array.isArray(body.rules)) return sendJson(res, 400, { error: '조건 목록이 올바르지 않습니다' });
        const r = body.edit ? S.editCustomRule(body.edit) : body.add ? S.addCustomRule(body.add) : body.del ? S.delCustomRule(String(body.del)) || { error: '이미 지워진 조건입니다' } : setCustomRules(body.rules) || {};
        return sendJson(res, r.error ? 400 : 200, { error: r.error, rules: customState() });
      }
      // 점검 중 알림 끄기 / 다시 켜기
      if (url.pathname === '/api/mute' && req.method === 'POST') {
        const m = S.setMute(body.minutes, body.targets, body.note, me.name);
        return sendJson(res, 200, { mute: m });
      }
      if (url.pathname === '/api/mute' && req.method === 'DELETE') { S.endMute(); return sendJson(res, 200, { mute: null }); }
      if (url.pathname === '/api/mute-sched' && req.method === 'POST') { const r = S.setMuteSched(body.list, me.name); return sendJson(res, r.error ? 400 : 200, r); }
      if (url.pathname === '/api/jobs' && req.method === 'POST') { const r = S.jobmon.put(body); return sendJson(res, r.error ? 400 : 200, r); }
      // 수집 서버 관리: 살아 있다는 신호, 백업, 인증서
      if (url.pathname === '/api/ha' && req.method === 'POST') { const r = await S.ha.act(String(body.do || '')); return sendJson(res, r.error ? 409 : 200, r); }
      if (url.pathname === '/api/upkeep' && req.method === 'POST') return sendJson(res, 200, S.upkeep.set(body));
      if (url.pathname === '/api/rum-error') { // 화면 에러 한 가지에 "해결함" · "무시" 표시
        const st = ['', 'done', 'hide'].includes(body.state) ? body.state : null;
        if (st == null || !rum.mark(String(body.app || ''), String(body.name || ''), st, me.name)) return sendJson(res, 400, { error: '표시하지 못했습니다. 그 에러의 기록이 지워졌을 수 있습니다' });
        return sendJson(res, 200, { ok: true });
      }
      if (url.pathname === '/api/keep' && req.method === 'POST') { const keep = storage.setKeep(body.keep || {}); S.space.check(); return sendJson(res, 200, { keep }); }
      if (url.pathname === '/api/backup' && req.method === 'POST') return sendJson(res, 200, { result: await S.upkeep.backup(), ...S.upkeep.view() });
      if (url.pathname === '/api/heartbeat-test' && req.method === 'POST') {
        const r = await S.upkeep.sendBeat();
        return r ? sendJson(res, 200, r) : sendJson(res, 400, { error: '신호를 보낼 주소를 먼저 저장하세요' });
      }
      if (url.pathname === '/api/settings') {
        // 내가 화면을 연 뒤에 다른 사람이 고쳤으면 덮어쓰지 않고 알려 준다
        if (body.ver && body.ver !== S.verOf(S.rules)) return sendJson(res, 409, { error: '그 사이에 다른 사람이 알림 설정을 바꿨습니다. 새로 불러온 뒤 다시 고쳐 주세요', stale: true });
        S.rules = mergeRules(body.rules, S.rules.mail.pass);
        storage.setSetting('rules', S.rules);
        return sendJson(res, 200, { rules: publicRules(), ver: S.verOf(S.rules) });
      }
      if (url.pathname === '/api/mail-test') {
        const m = mergeRules({ mail: body.mail || {} }, S.rules.mail.pass).mail;
        // 실제 알림과 같은 모양으로 보낸다. many = 여러 건이 묶였을 때의 모양
        const now = Date.now();
        const sample = body.many
          ? [
              { level: 'critical', title: '프로세스 중지됨 (nginx)', detail: '이 이름으로 실행 중인 프로그램이 없습니다', target: { kind: 'server', name: 'web-01' }, t: now - 4000 },
              { level: 'serious', title: '응답시간 지연', detail: '최근 10초 평균 2310ms', target: { kind: 'app', name: 'shop-api' }, t: now - 3000 },
              { level: 'warning', title: 'CPU 사용률 높음', detail: '93%', target: { kind: 'server', name: 'web-01' }, t: now - 2000 },
              { level: 'ok', title: '메모리 사용률 높음 해소', detail: '71%', target: { kind: 'server', name: 'db-01' }, t: now - 1000 },
            ]
          : [{ level: 'warning', title: 'CPU 사용률 높음', detail: '93% (기준 85%, 6초 지속)', target: { kind: 'server', name: [...servers.keys()][0] || 'web-01' }, t: now }];
        const mail = buildMail(sample, { dashUrl: DASH_URL, test: true });
        return sendJson(res, 200, await sendMail(m, mail.subject, mail.text, mail.html));
      }
      if (url.pathname === '/api/webhook-test') {
        const target = String(body.url || '').trim();
        if (!/^https?:\/\//i.test(target)) return sendJson(res, 400, { error: 'http:// 또는 https:// 로 시작하는 주소를 넣으세요' });
        return sendJson(res, 200, await sendWebhook(target, '[Watching · 시험] 알림 전송 시험입니다.', { level: 'ok', test: true, title: '알림 전송 시험입니다', detail: '이 채널로 알림이 옵니다.', t: Date.now(), link: DASH_URL + '/#/alerts' }));
      }
      if (url.pathname === '/api/urls' && req.method === 'POST') {
        const name = String(body.name || '').trim().slice(0, 40);
        const had = S.urls.find((u) => u.name === name);
        if (body.edit === true && typeof body.off === 'boolean' && body.url == null) { // 멈추기 · 다시 시작
          if (!had) return sendJson(res, 404, { error: '없는 주소입니다' });
          if (body.off) had.off = true; else delete had.off;
          storage.setSetting('urls', S.urls);
          S.urlChanged(had);
          return sendJson(res, 200, { name });
        }
        const target = String(body.url || '').trim().slice(0, 500);
        const interval = Math.min(3600, Math.max(10, Number(body.interval) || 30));
        if (!name || /[\/]/.test(name)) return sendJson(res, 400, { error: '이름을 넣으세요 (/ 는 쓸 수 없습니다)' });
        const tcp = /^tcp:\/\/(\[[0-9a-f:.]+\]|[^/:\s]+):(\d{1,5})$/i.exec(target); // 포트가 열려 있는지만 본다 (웹이 아닌 것: DB · 메일 · 자체 프로토콜)
        if (/^tcp:/i.test(target) && !(tcp && tcp[2] > 0 && tcp[2] < 65536)) return sendJson(res, 400, { error: '포트 확인은 주소:포트 로 적어 주세요 (예: 192.168.0.10:5432)' });
        if (!tcp && !/^https?:\/\//i.test(target)) return sendJson(res, 400, { error: 'http:// 또는 https:// 로 시작하는 주소를 넣으세요' });
        const slow = Math.min(60000, Math.max(0, Math.round(Number(body.slow)) || 0)); // 이 시간(ms) 넘게 걸리면 느림으로 알린다 (0 = 보지 않음)
        const expect = String(body.expect == null ? '' : body.expect).replace(/[\r\n]/g, ' ').trim().slice(0, 200); // 응답에 이 글자가 있어야 정상
        const old = S.urls.find((u) => u.name === name);
        if (old && body.edit === true) { // 고치기
          Object.assign(old, { url: target, interval, slow, expect });
          storage.setSetting('urls', S.urls);
          S.urlChanged(old);
          return sendJson(res, 200, { name });
        }
        if (S.urls.some((u) => u.name === name)) return sendJson(res, 400, { error: '같은 이름이 이미 있습니다' });
        S.urls.push({ name, url: target, interval, slow, expect });
        storage.setSetting('urls', S.urls);
        return sendJson(res, 200, { name });
      }
      // 미들웨어: 연결 확인(저장하지 않음) · 추가 · 고치기
      if (url.pathname === '/api/mw-test' && req.method === 'POST') return sendJson(res, 200, await S.mwmon.test(body));
      if (url.pathname === '/api/log-format-test' && req.method === 'POST') { const l = logs.cleanLink(body); return sendJson(res, 200, l.error ? { ok: false, error: l.error } : logs.tryFormat(l)); }
      if (url.pathname === '/api/mw' && req.method === 'POST') { const r = S.mwmon.put(body); return sendJson(res, r.error ? 400 : 200, r); }
      if (url.pathname === '/api/watches' && req.method === 'POST') {
        const server = String(body.server || '').slice(0, 80);
        const kind = body.kind === 'port' ? 'port' : 'proc';
        let value = String(body.value || '').trim().slice(0, 80);
        if (!servers.has(server)) return sendJson(res, 400, { error: '서버를 찾을 수 없습니다' });
        if (kind === 'port') {
          const n = Number(value);
          if (!Number.isInteger(n) || n < 1 || n > 65535) return sendJson(res, 400, { error: '포트는 1~65535 사이의 숫자입니다' });
          value = String(n);
        } else if (!value) return sendJson(res, 400, { error: '프로그램 이름을 넣으세요' });
        if (S.watches.some((w) => w.server === server && w.kind === kind && w.value.toLowerCase() === value.toLowerCase())) return sendJson(res, 400, { error: '이미 감시 중입니다' });
        if (S.watches.length >= 200) return sendJson(res, 400, { error: '감시는 200개까지 등록할 수 있습니다' });
        const w = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), server, kind, value };
        S.watches.push(w);
        storage.setSetting('watches', S.watches);
        checkWatches(server);
        return sendJson(res, 200, w);
      }
      if (url.pathname === '/api/geo-download') {
        return geo.download().then(() => sendJson(res, 200, geo.status()), (e) => sendJson(res, 502, { error: String(e.message || e).slice(0, 200) }));
      }
      if (url.pathname === '/api/web-origins') {
        S.webOrigins = cleanOrigins(body.origins);
        storage.setSetting('webOrigins', S.webOrigins);
        return sendJson(res, 200, { origins: S.webOrigins });
      }
      if (url.pathname === '/api/web-funnel') {
        const app = String(body.app || '').slice(0, 40);
        if (!rum.has(app) && !S.targets.has(`web:${app}`)) return sendJson(res, 404, { error: '없는 사이트입니다' });
        const steps = cleanSteps(body.steps);
        const fname = String(body.name || '기본').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 30) || '기본';
        const list = funnelsOf(app).filter((f) => f.name !== fname);
        if (steps.length) { if (list.length >= 10) return sendJson(res, 400, { error: '이동 경로는 사이트마다 10개까지 저장할 수 있습니다' }); list.push({ name: fname, steps }); }
        if (list.length) S.webFunnels[app] = list; else delete S.webFunnels[app];
        storage.setSetting('webFunnels', S.webFunnels);
        return sendJson(res, 200, { steps, name: fname, funnels: list.map((f) => f.name) });
      }
      if (url.pathname.startsWith('/api/sourcemaps/') && req.method === 'DELETE') {
        return sourcemaps.remove(url.pathname.slice(16)) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: '없는 소스맵입니다' });
      }
      if (url.pathname.startsWith('/api/watches/') && req.method === 'DELETE') {
        const id = dec(url.pathname.slice(13));
        S.watches = S.watches.filter((w) => w.id !== id);
        storage.setSetting('watches', S.watches);
        S.hushAlert(`watch:${id}`);
        return sendJson(res, 200, {});
      }
      if (url.pathname.startsWith('/api/targets/') && req.method === 'DELETE') {
        const [k, ...rest] = url.pathname.slice(13).split('/');
        const r = removeTarget(k, dec(rest.join('/')));
        return r ? sendJson(res, 200, r) : sendJson(res, 404, { error: '없는 대상입니다' });
      }
      if (url.pathname.startsWith('/api/urls/') && req.method === 'DELETE') {
        removeUrl(dec(url.pathname.slice(10)));
        return sendJson(res, 200, {});
      }
      sendJson(res, 404, { error: 'not found' });
    })().catch((e) => { // 처리 중 예외가 나도 응답 없이 멈춰 있지 않게 한다
      console.error('[수집 서버] 요청 처리 중 예외:', (e && e.stack) || e);
      if (!res.headersSent) sendJson(res, 500, { error: '서버에서 처리하지 못했습니다' }); else res.end();
    }));
    return;
  }

  Object.assign(S, { adminRoutes });
};
