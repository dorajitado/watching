// 미들웨어의 화면에서 보는 로그: 어느 파일을 이어 두었는지(볼 수 있는 것만), 그리고 접속 기록 한 줄을 처리한 애플리케이션 요청 찾기.
const W = require('../ingest/access');

module.exports = function createMwLogs(S) {
  const { storage, targets, txById, can } = S;

  // 이어 둔 파일 중 이 계정이 볼 수 있는 대상의 것. hidden: 권한이 없어 뺀 수
  function of(name, me) {
    const e = S.mws.find((x) => x.name === name), all = (e && e.logs) || [], list = all.filter((l) => can(me, l.kind, l.name));
    return { list, hidden: all.length - list.length };
  }

  const point = (x) => ({ app: x.app, p: [x.id, x.end, x.elapsed, x.err ? 1 : 0, x.service, x.sqlTime || 0, x.apiTime || 0] });
  const whole = (x) => point({ ...x, app: x.agent, err: !!x.error });

  // 1) 줄에 번호가 찍혀 있으면 그 요청 (요청 번호 12자리 · 표준 추적 번호 32자리)
  function exact(row, me) {
    const toks = [row.tx, ...(row.msg.match(/(?<![0-9a-f])(?:[0-9a-f]{32}|[0-9a-f]{12})(?![0-9a-f])/g) || [])].filter(Boolean).slice(0, 8);
    for (const tok of toks) {
      let id = tok;
      if (tok.length === 32) {
        const rows = storage.traceRows(tok), has = new Set(rows.map((r) => r.id)), mine = rows.filter((r) => can(me, 'app', r.app));
        const first = mine.find((r) => !r.parent || !has.has(r.parent.slice(0, 12))) || mine[0]; // 그 흐름의 첫 요청
        if (!first) continue;
        id = first.id;
      }
      const x = txById.get(id) || storage.txById(id);
      if (x && can(me, 'app', x.agent)) return whole(x);
    }
    return null;
  }
  // 2) 번호가 없으면 같은 무렵에 같은 주소로 온 요청. 웹서버가 주소의 앞부분을 떼거나 붙여 넘기기도 하므로 뒷부분이 같아도 본다
  const same = (a, b) => (a === b ? 2 : a.length > 1 && b.length > 1 && (a.endsWith(b) || b.endsWith(a)) ? 1 : 0);
  function similar(row, me) {
    const a = row.a, found = [];
    for (const t of targets.values()) {
      if (t.kind !== 'app' || !can(me, 'app', t.name)) continue;
      for (const x of storage.txNear(t.name, row.t - 3000, row.t + 3000)) { // 접속 기록의 시각은 초까지만 적힌다
        const m = /^([A-Z]+) (\S+)$/.exec(x.service || ''), raw = x.url ? W.pathOf(String(x.url).replace(/^[A-Z]+ /, '')) : '', route = m ? m[2] : '';
        if (m && a.method && m[1] !== a.method) continue;
        // 앱이 답한 코드가 다르면 다른 요청이다. 웹서버가 기다리다 그만둔 것(499 · 504)만은 앱의 답과 다를 수 있다
        if (x.st != null && x.st !== a.status && ![499, 504].includes(a.status)) continue;
        const fit = Math.max(raw ? same(raw, a.path) * 2 : 0, same(route, a.route));
        if (fit) found.push({ x, fit: fit * 2 + (x.st === a.status ? 1 : 0), gap: Math.abs(x.end - row.t) });
      }
    }
    const best = Math.max(0, ...found.map((f) => f.fit));
    return found.filter((f) => f.fit === best).sort((p, q) => p.gap - q.gap).slice(0, 20).map((f) => point(f.x));
  }
  function txOf(row, me) {
    storage.flush();
    const x = exact(row, me);
    if (x) return { exact: true, list: [x] };
    if (!row.a || !row.a.path) return { list: [], why: 'none' };
    // 앱에 넘긴 추적 번호가 적혀 있는데 그 번호의 기록이 없으면 앱이 받지 않은 것이다. 비슷한 것을 대신 보여 주지 않는다
    const list = /\b00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}\b/.test(row.msg) ? [] : similar(row, me);
    return { exact: false, list, status: row.a.status, why: list.length ? '' : [...targets.values()].some((t) => t.kind === 'app' && can(me, 'app', t.name)) ? 'none' : 'noapp' };
  }
  S.mwLogs = { of, txOf };
};
