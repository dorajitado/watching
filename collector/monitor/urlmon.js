// URL 모니터링: 수집 서버가 등록된 주소를 주기적으로 열어 본다.

const { probe } = require('./url-probe');
const { hide } = require('../core/secrets');

module.exports = function createUrlmon(S) {
  const { storage, targets, urlChecks, getOr, touch, broadcast, alertState, firing, setAlert, ops } = S;

  S.urls = storage.getSetting('urls') || []; // [{name, url, interval(초)}]

  // ---------- URL 모니터링: 수집 서버가 주기적으로 주소를 호출해 본다 ----------
  const urlLast = new Map(); // 이름 -> 마지막으로 호출한 시각
  const urlFails = new Map(); // 이름 -> 연속 실패 횟수
  const urlSlows = new Map(); // 이름 -> 연속으로 느렸던 횟수
  // HTTPS 주소의 인증서 만료일 (6시간에 한 번 확인)
  const certs = new Map(); // 이름 -> { at, until, error }
  function certOf(u) {
    return new Promise((resolve) => {
      let done = false;
      const end = (v) => { if (!done) { done = true; resolve(v); } };
      try {
        const x = new URL(u.url);
        const sock = require('node:tls').connect({ host: x.hostname, port: Number(x.port) || 443, servername: require('node:net').isIP(x.hostname) ? undefined : x.hostname, rejectUnauthorized: false, timeout: 8000 }, () => {
          const c = sock.getPeerCertificate();
          sock.destroy();
          end({ until: Date.parse(c && c.valid_to) || 0 });
        });
        sock.on('error', (e) => end({ until: 0, error: e.code || e.message }));
        sock.on('timeout', () => { sock.destroy(); end({ until: 0, error: 'timeout' }); });
      } catch (e) { end({ until: 0, error: e.message }); }
    });
  }
  async function checkCert(u) {
    if (!/^https:/i.test(u.url)) { certs.delete(u.name); if (alertState.get(`urlcert:${u.name}`)) S.hushAlert(`urlcert:${u.name}`); return; } // https 가 아니게 된 주소의 인증서 알림은 내린다
    const had = certs.get(u.name);
    if (had && Date.now() - had.at < 6 * 3600000 && had.url === u.url) return;
    certs.set(u.name, { ...(had || {}), at: Date.now(), url: u.url });
    const c = await certOf(u);
    if (!S.urls.some((x) => x.name === u.name)) return;
    certs.set(u.name, { at: Date.now(), url: u.url, ...c });
    if (!c.until) return;
    const days = Math.floor((c.until - Date.now()) / 86400000), limit = S.upkeep ? S.upkeep.days() : 14;
    setAlert(`urlcert:${u.name}`, days <= limit, days <= 3 ? 'critical' : 'warning', '인증서 만료 임박', days < 0 ? '인증서가 이미 만료됐습니다. 방문자에게 보안 경고가 뜹니다' : `${days}일 뒤 만료됩니다 (${new Date(c.until).toLocaleDateString('ko-KR')}). 만료되면 방문자에게 보안 경고가 뜹니다`, { kind: 'url', name: u.name });
  }
  async function checkUrl(u) {
    const tcp = /^tcp:/i.test(u.url);
    let c;
    try { c = await probe(u); } catch (e) { c = { t: Date.now(), ms: 0, status: 0, ok: false, error: e.message }; }
    if (c.error) c.error = hide(c.error); // 주소에 적힌 비밀번호가 에러 문구에 나올 수 있다
    if (!S.urls.some((x) => x.name === u.name)) return; // 확인하는 사이에 삭제됨
    if (u.off) return; // 확인하는 사이에 멈춤
    touch('url', u.name, { url: hide(u.url) });
    getOr(urlChecks, u.name, () => []).push(c);
    storage.urlCheck(u.name, c);
    ops.usage('url', u.name, 0); // URL 은 받은 양이 없으므로 확인 횟수만 센다
    const cert = certs.get(u.name);
    broadcast('url', { agent: u.name, url: u.url, interval: u.interval, slowMs: u.slow || 0, expect: u.expect || '', certUntil: (cert && cert.until) || 0, off: false, ...c });
    // 수집 서버를 다시 켠 뒤에도, 켜져 있던 알림은 한 번이라도 성공할 때까지 그대로 둔다
    const on = (k) => (alertState.get(`${k}:${u.name}`) ? S.rules.url.fail.value : 0);
    const fails = c.ok ? 0 : Math.max((urlFails.get(u.name) || 0) + 1, on('url'));
    urlFails.set(u.name, fails);
    setAlert(`url:${u.name}`, S.rules.url.fail.on && fails >= S.rules.url.fail.value, 'critical', tcp ? '포트 응답 없음' : 'URL 응답 실패', `${c.error || ''} · 연속 ${fails}회 (기준 ${S.rules.url.fail.value}회)`, { kind: 'url', name: u.name });
    const slows = c.slow ? Math.max((urlSlows.get(u.name) || 0) + 1, on('urlslow')) : 0;
    urlSlows.set(u.name, slows);
    setAlert(`urlslow:${u.name}`, slows >= S.rules.url.fail.value, 'serious', tcp ? '포트 응답 느림' : 'URL 응답 느림', `${c.ms}ms (기준 ${u.slow || 0}ms) · 연속 ${slows}회${c.slow && c.ph ? ` · ${['주소 찾기', '연결', '보안 연결', '첫 응답 기다림', '내용 받기'][c.ph.indexOf(Math.max(...c.ph))]}에 ${Math.round(Math.max(...c.ph))}ms` : ''}`, { kind: 'url', name: u.name });
    // 직접 만든 조건: 응답이 없을 때는 응답시간을 알 수 없으므로 앞의 판정을 그대로 둔다
    S.checkCustom('url', u.name, { ...(c.ok ? { ms: c.ms } : {}), ...(cert && cert.until ? { certDays: Math.floor((cert.until - Date.now()) / 86400000) } : {}) });
    checkCert(u).catch(() => {});
  }
  setInterval(() => {
    const now = Date.now();
    for (const u of S.urls) {
      if (u.off) continue; // 멈춰 둔 주소
      if (now - (urlLast.get(u.name) || 0) < (u.interval || 30) * 1000) continue;
      urlLast.set(u.name, now);
      checkUrl(u);
    }
  }, 1000);

  // 켜져 있던 알림을 조용히 내린다 (지웠거나 멈췄을 때)
  function quiet(name) {
    for (const [k, f] of [...firing]) if (f && f.target && f.target.kind === 'url' && f.target.name === name) S.hushAlert(k);
    for (const k of ['url', 'urlslow', 'urlcert']) alertState.delete(`${k}:${name}`);
    urlFails.delete(name); urlSlows.delete(name);
  }
  // 고친 것을 열려 있는 화면에 알린다. 멈췄으면 알림도 내린다
  function urlChanged(u) {
    if (u.off) quiet(u.name); else urlLast.delete(u.name); // 다시 시작 · 고친 조건은 바로 확인한다
    broadcast('url-conf', { agent: u.name, url: u.url, interval: u.interval, slowMs: u.slow || 0, expect: u.expect || '', off: !!u.off });
  }

  // URL 대상 지우기
  function removeUrl(name) {
    S.urls = S.urls.filter((u) => u.name !== name);
    storage.setSetting('urls', S.urls);
    storage.dropTarget('url', name);
    targets.delete(`url:${name}`);
    urlChecks.delete(name);
    urlFails.delete(name);
    urlSlows.delete(name);
    certs.delete(name);
    quiet(name);
    broadcast('target-gone', { kind: 'url', name });
  }

  Object.assign(S, { urlLast, urlFails, checkUrl, removeUrl, urlChanged });
};
