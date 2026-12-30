// URL 모니터링: 수집 서버가 등록된 주소를 주기적으로 열어 본다.

module.exports = function createUrlmon(S) {
  const { storage, targets, urlChecks, getOr, touch, broadcast, alertState, firing, setAlert, ops } = S;

  S.urls = storage.getSetting('urls') || []; // [{name, url, interval(초)}]

  // ---------- URL 모니터링: 수집 서버가 주기적으로 주소를 호출해 본다 ----------
  const urlLast = new Map(); // 이름 -> 마지막으로 호출한 시각
  const urlFails = new Map(); // 이름 -> 연속 실패 횟수
  async function checkUrl(u) {
    const t0 = Date.now();
    let c;
    try {
      const r = await fetch(u.url, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
      await r.arrayBuffer().catch(() => {});
      c = { t: Date.now(), ms: Date.now() - t0, status: r.status, ok: r.status < 400 };
      if (!c.ok) c.error = `HTTP ${r.status}`;
    } catch (e) {
      c = { t: Date.now(), ms: Date.now() - t0, status: 0, ok: false, error: e.name === 'TimeoutError' ? '시간 초과(8초)' : (e.cause && e.cause.code) || e.message };
    }
    if (!S.urls.some((x) => x.name === u.name)) return; // 확인하는 사이에 삭제됨
    touch('url', u.name, { url: u.url });
    getOr(urlChecks, u.name, () => []).push(c);
    storage.urlCheck(u.name, c);
    ops.usage('url', u.name, 0); // URL 은 받은 양이 없으므로 확인 횟수만 센다
    broadcast('url', { agent: u.name, url: u.url, interval: u.interval, ...c });
    const fails = c.ok ? 0 : (urlFails.get(u.name) || 0) + 1;
    urlFails.set(u.name, fails);
    setAlert(`url:${u.name}`, S.rules.url.fail.on && fails >= S.rules.url.fail.value, 'critical', 'URL 응답 실패', `${c.error || ''} · 연속 ${fails}회`, { kind: 'url', name: u.name });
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
    alertState.delete(`url:${name}`);
    for (const [k, f] of firing) if (f && f.target && f.target.kind === 'url' && f.target.name === name) { firing.delete(k); alertState.delete(k); }
    broadcast('target-gone', { kind: 'url', name });
  }

  Object.assign(S, { urlLast, urlFails, checkUrl, removeUrl });
};
