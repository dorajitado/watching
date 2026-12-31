// 대상에 붙이는 이름표(별칭) · 묶음 · 담당 · 메모.
// 이름(name)은 에이전트가 보내는 값이라 바꾸지 않고, 화면과 알림에 이름표를 함께 보여 준다.
const { oneLine } = require('./clean');

module.exports = function createMeta(S) {
  const { storage, targets, broadcast } = S;
  const all = Object.assign(Object.create(null), storage.getSetting('targetMeta') || {});
  const save = () => storage.setSetting('targetMeta', { ...all });
  const of = (kind, name) => all[`${kind}:${name}`] || null;

  S.meta = {
    of,
    // 볼 수 있는 대상의 것만 화면에 보낸다
    view: (me) => Object.fromEntries(Object.entries(all).filter(([k]) => { const i = k.indexOf(':'); return S.can(me, k.slice(0, i), k.slice(i + 1)); })),
    set(kind, name, b) {
      const key = `${kind}:${name}`;
      if (!targets.has(key)) return { error: '없는 대상입니다' };
      const m = { alias: oneLine(b.alias, 60), group: oneLine(b.group, 30), owner: oneLine(b.owner, 60), memo: String(b.memo == null ? '' : b.memo).replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').trim().slice(0, 500) };
      const ap = Math.round(Number(b.apdex)); if (kind === 'app' && ap >= 50 && ap <= 60000 && ap !== 500) m.apdex = ap; // 만족도(Apdex)의 기준 시간(ms). 기본 500
      for (const k of Object.keys(m)) if (!m[k]) delete m[k];
      if (m.alias === name) delete m.alias;
      if (Object.keys(m).length) all[key] = m; else delete all[key];
      save();
      broadcast('meta', { kind, name, meta: all[key] || null });
      return { meta: all[key] || null };
    },
    drop(kind, name) { if (all[`${kind}:${name}`]) { delete all[`${kind}:${name}`]; save(); } },
  };
  // 알림에 쓰는 이름: 이름표가 있으면 "이름표 (원래 이름)"
  S.labelOf = (t) => { const m = t && of(t.kind, t.name); return !t ? '' : m && m.alias ? `${m.alias} (${t.name})` : t.name; };
  S.ownerOf = (t) => { const m = t && of(t.kind, t.name); return (m && m.owner) || ''; };
};
