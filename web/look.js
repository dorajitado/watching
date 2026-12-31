// 화면 모양: 어둡게 · 밝게 · PC 설정대로, 글자 크기. 이 브라우저에만 기억한다.
// 화면이 그려지기 전에 정해야 번쩍이지 않으므로 <head> 에서 가장 먼저 읽는다. 로그인 화면도 함께 쓴다.
(() => {
  const KEY = 'watching.look', root = document.documentElement, mq = matchMedia('(prefers-color-scheme: light)');
  const SIZES = [1, 1.15, 1.3];
  let L = {};
  const read = () => { try { L = JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { L = {}; } };
  // 창 너비에 따라 배치를 바꾸는 규칙(@media)은 키운 배율을 모른다: 기준 너비에 배율을 곱해, 글자를 키우면 좁은 창처럼 배치되게 한다
  const was = new WeakMap();
  const widths = () => {
    const walk = (rules) => { for (const r of rules) { if (r.media && /width/.test(was.get(r) || r.media.mediaText)) { if (!was.has(r)) was.set(r, r.media.mediaText); const t = was.get(r).replace(/([\d.]+)px/g, (_, n) => n * look.zoom + 'px'); if (r.media.mediaText !== t) r.media.mediaText = t; } } };
    for (const s of document.styleSheets) { try { walk(s.cssRules); } catch (e) { /* 다른 곳의 스타일은 못 읽는다 */ } }
  };
  const apply = () => {
    const theme = L.theme === 'auto' ? (mq.matches ? 'light' : 'dark') : L.theme === 'light' ? 'light' : 'dark';
    const zoom = SIZES.includes(L.size) ? L.size : 1;
    const changed = root.dataset.theme !== theme || look.zoom !== zoom;
    root.dataset.theme = theme;
    root.style.zoom = zoom === 1 ? '' : zoom;
    root.style.setProperty('--z', zoom); // 화면 높이(vh)로 적은 크기는 키운 만큼 나눠 쓴다
    look.theme = theme; look.zoom = zoom;
    widths();
    const m = document.querySelector('meta[name=theme-color]');
    if (m) m.content = theme === 'light' ? '#ffffff' : '#111315';
    if (changed) document.dispatchEvent(new CustomEvent('look'));
  };
  const look = window.look = {
    theme: '', zoom: 1, SIZES,
    get: () => ({ theme: ['auto', 'light'].includes(L.theme) ? L.theme : 'dark', size: SIZES.includes(L.size) ? L.size : 1 }),
    set(p) {
      L = { ...look.get(), ...p };
      try { localStorage.setItem(KEY, JSON.stringify(L)); } catch (e) { /* 이번에만 */ }
      apply();
    },
  };
  mq.addEventListener('change', apply);
  addEventListener('storage', (e) => { if (e.key === KEY) { read(); apply(); } }); // 다른 창에서 바꾸면 함께 바뀐다
  read();
  apply();
  document.addEventListener('DOMContentLoaded', widths); // 이 파일 뒤에 오는 스타일에도
})();
