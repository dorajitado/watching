// URL 모니터링: 수집 서버가 등록된 주소를 주기적으로 열어 본다.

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
    if (!/^https:/i.test(u.url)) return;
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
    const t0 = Date.now();
    let c;
    try {
      const r = await fetch(u.url, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
      // 내용까지 다 받은 시간을 잰다. 들어 있어야 할 글자를 정해 두었으면 그것도 본다 ("점검 중" 페이지가 200 으로 오는 경우를 잡는다).
      const text = u.expect ? await r.text().catch(() => '') : (await r.arrayBuffer().catch(() => {}), '');
      c = { t: Date.now(), ms: Date.now() - t0, status: r.status, ok: r.status < 400 };
      if (!c.ok) c.error = `HTTP ${r.status}`;
      else if (u.expect && !text.includes(u.expect)) { c.ok = false; c.error = `내용이 다릅니다 ("${u.expect.slice(0, 40)}" 이(가) 없음)`; }
      else if (u.slow && c.ms >= u.slow) c.slow = true;
    } catch (e) {
      c = { t: Date.now(), ms: Date.now() - t0, status: 0, ok: false, error: e.name === 'TimeoutError' ? '시간 초과(8초)' : (e.cause && e.cause.code) || e.message };
    }
    if (!S.urls.some((x) => x.name === u.name)) return; // 확인하는 사이에 삭제됨
    touch('url', u.name, { url: u.url });
    getOr(urlChecks, u.name, () => []).push(c);
    storage.urlCheck(u.name, c);
    ops.usage('url', u.name, 0); // URL 은 받은 양이 없으므로 확인 횟수만 센다
    const cert = certs.get(u.name);
    broadcast('url', { agent: u.name, url: u.url, interval: u.interval, slowMs: u.slow || 0, expect: u.expect || '', certUntil: (cert && cert.until) || 0, ...c });
    const fails = c.ok ? 0 : (urlFails.get(u.name) || 0) + 1;
    urlFails.set(u.name, fails);
    setAlert(`url:${u.name}`, S.rules.url.fail.on && fails >= S.rules.url.fail.value, 'critical', 'URL 응답 실패', `${c.error || ''} · 연속 ${fails}회`, { kind: 'url', name: u.name });
    const slows = c.slow ? (urlSlows.get(u.name) || 0) + 1 : 0;
    urlSlows.set(u.name, slows);
    setAlert(`urlslow:${u.name}`, slows >= S.rules.url.fail.value, 'serious', 'URL 응답 느림', `${c.ms}ms (기준 ${u.slow || 0}ms) · 연속 ${slows}회`, { kind: 'url', name: u.name });
    checkCert(u).catch(() => {});
  }
  setInterval(() => {
    const now = Date.now();
    for (const u of S.urls) {
      if (now - (urlLast.get(u.name) || 0) < (u.interval || 30) * 1000) continue;
      urlLast.set(u.name, now);
      checkUrl(u);
    }
  }, 1000);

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
    for (const k of ['url', 'urlslow', 'urlcert']) alertState.delete(`${k}:${name}`);
    for (const [k, f] of firing) if (f && f.target && f.target.kind === 'url' && f.target.name === name) { firing.delete(k); alertState.delete(k); }
    broadcast('target-gone', { kind: 'url', name });
  }

  Object.assign(S, { urlLast, urlFails, checkUrl, removeUrl });
};
