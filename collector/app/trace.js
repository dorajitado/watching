// 추적 번호 하나에 묶인 요청들을 화면에 그리기 좋게 다듬는다.
//   at    그림에 놓을 시작 시각. 서버마다 시계가 조금씩 달라 "불리기도 전에 시작한" 것처럼 보일 수 있어, 부른 쪽의 호출 구간 안으로 맞춘다
//   via   부른 쪽의 몇 번째 구간이 불렀는가 (그 구간이 걸린 시간 viaEl 에는 네트워크를 오간 시간이 들어 있다)
//   leaf  이 요청이 부른 DB · 외부 서비스를 상대별로 모은 것 [{ k: 'sql' | 'api', on: 상대, n, sum, max, err, off, end }]
//         추적이 이어져 따로 요청 줄이 있는 호출은 뺀다 (같은 것이 두 번 보이지 않게)
function withLeaves(rows) {
  const byId = new Map();
  for (const r of rows) {
    let x = null;
    if (r.json) { try { x = JSON.parse(r.json); } catch { /* 깨진 기록은 상세 없이 */ } }
    delete r.json;
    r.steps = x && Array.isArray(x.steps) ? x.steps : null;
    if (x) { for (const k of ['inst', 'ip', 'cc', 'sqlCount', 'apiCount', 'cpu', 'mem', 'dbc', 'fetchN', 'th']) if (x[k] != null) r[k] = x[k]; if (Array.isArray(x.stk)) r.stk = x.stk.length; if (x.http && x.http.m) r.m = x.http.m; }
    else r.slim = true; // 구간 상세가 보관되지 않은 요청
    byId.set(r.id, r);
  }
  const used = new Map(); // 요청 → 이어진 구간 번호들
  for (const r of rows) {
    if (!r.parent) continue;
    const p = byId.get(String(r.parent).slice(0, 12)), i = parseInt(String(r.parent).slice(12), 16);
    if (!p || p === r) continue;
    r.up = p.id;
    if (p.steps && p.steps[i]) { r.via = i; r.viaEl = p.steps[i].el; (used.get(p.id) || used.set(p.id, new Set()).get(p.id)).add(i); }
  }
  // 시작 시각 맞추기: 부른 쪽부터 차례로
  const at = (r, depth) => {
    if (r.at !== undefined) return r.at;
    const p = depth < 100 && r.up ? byId.get(r.up) : null;
    r.at = r.start; // 서로를 가리키는 잘못된 기록이 와도 끝나게 먼저 채운다
    if (!p) return r.at;
    const base = at(p, depth + 1), s = r.via === undefined ? null : p.steps[r.via];
    let t = base + (r.start - p.start);
    if (s) {
      const lo = base + s.off, hi = lo + Math.max(0, s.el - r.elapsed);
      if (t < lo - 1 || t > hi + 1) { t = lo + Math.max(0, s.el - r.elapsed) / 2; r.moved = Math.round(t - (base + (r.start - p.start))); }
    } else if (t < base) { r.moved = Math.round(base - t); t = base; }
    return (r.at = t);
  };
  for (const r of rows) at(r, 0);
  for (const r of rows) {
    if (r.steps) {
      const m = new Map(), skip = used.get(r.id);
      r.steps.forEach((s, i) => {
        if ((s.t !== 'sql' && s.t !== 'api') || (skip && skip.has(i))) return;
        const on = String(s.target || (s.t === 'sql' ? 'DB' : s.name || '외부 서비스')), k = s.t + '|' + on;
        const l = m.get(k) || { k: s.t, kind: s.kind, on, n: 0, sum: 0, max: 0, err: 0, off: s.off, end: 0, top: '' };
        const n = Math.max(1, s.n || 1);
        l.n += n; l.sum += s.el; if (s.el >= l.max) { l.max = s.el; l.top = String(s.name || '').slice(0, 300); } if (s.err) l.err++;
        l.off = Math.min(l.off, s.off); l.end = Math.max(l.end, s.off + s.el);
        m.set(k, l);
      });
      if (m.size) r.leaf = [...m.values()].sort((a, b) => b.sum - a.sum).slice(0, 12);
    }
  }
  for (const r of rows) delete r.steps;
  return rows;
}
module.exports = { withLeaves };
