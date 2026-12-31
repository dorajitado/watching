// 알림 메일의 제목 · 일반 글 · HTML 을 만든다.
// 메일 프로그램은 CSS 지원이 제각각이라 표(table)와 인라인 스타일만 쓴다. 등급은 색만이 아니라 기호와 글자로도 적는다.
const LEVEL = {
  critical: { label: '심각', icon: '✕', color: '#d03b3d', tint: '#fdecec' },
  serious: { label: '경고', icon: '▲', color: '#d9661f', tint: '#fdf0e6' },
  warning: { label: '주의', icon: '!', color: '#b97c00', tint: '#fdf5df' },
  ok: { label: '해소', icon: '✓', color: '#178a34', tint: '#e8f6ec' },
};
const ORDER = ['critical', 'serious', 'warning', 'ok'];
const KIND = { server: '서버', net: '네트워크 장비', app: '애플리케이션', db: '데이터베이스', web: '브라우저', url: 'URL', mw: '미들웨어', job: '정기 작업', game: '게임' };
const FONT = "-apple-system,'Segoe UI','Malgun Gothic','Apple SD Gothic Neo',sans-serif";
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const lv = (ev) => LEVEL[ev.level] || LEVEL.warning;
const when = (t) => new Date(t).toLocaleString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const nm = (t) => t.label || t.name; // 이름표를 붙인 대상은 "이름표 (원래 이름)"
const targetText = (ev) => (ev.target ? `${KIND[ev.target.kind] || ''} · ${nm(ev.target)}` : '전체');
const link = (base, ev) => (ev && ev.target ? `${base}/#/${ev.target.kind}/${encodeURIComponent(ev.target.name)}/dash?at=${ev.t}` : `${base}/#/events`);
const badge = (L) => `<span style="display:inline-block;background:${L.color};color:#ffffff;font-size:12px;font-weight:700;line-height:1;padding:5px 10px;border-radius:999px;white-space:nowrap">${L.icon}&nbsp;${L.label}</span>`;
const fact = (k, v) => `<tr><td style="padding:7px 0;width:84px;color:#6b7280;font-size:13px;vertical-align:top">${k}</td><td style="padding:7px 0;color:#111827;font-size:14px;vertical-align:top">${v}</td></tr>`;

function buildMail(events, opt = {}) {
  const base = String(opt.dashUrl || '').replace(/\/$/, '');
  const one = events.length === 1 ? events[0] : null;
  const worst = events.slice().sort((a, b) => ORDER.indexOf(a.level) - ORDER.indexOf(b.level))[0];
  const W = lv(worst);
  const counts = ORDER.map((k) => [LEVEL[k], events.filter((e) => e.level === k).length]).filter(([, n]) => n);
  const countText = counts.map(([L, n]) => `${L.label} ${n}`).join(' · ');
  const tag = opt.test ? '[Watching · 시험]' : '[Watching]';

  const subject = one
    ? `${tag} ${lv(one).icon} ${lv(one).label} · ${one.target ? nm(one.target) + ' · ' : ''}${one.title}`
    : `${tag} 알림 ${events.length}건 (${countText})${worst.target ? ` · ${nm(worst.target)}` : ''}`;

  const text =
    events.map((e) => `[${lv(e).label}] ${targetText(e)}\n${e.title}${e.detail ? ' — ' + e.detail : ''}\n${when(e.t)}`).join('\n\n') +
    `\n\n대시보드: ${link(base, one)}\n\n— Watching 모니터링${opt.test ? ' (시험 메일)' : ''}`;

  const headline = one ? esc(one.title) : `알림 ${events.length}건이 발생했습니다`;
  const sub = one
    ? one.level === 'ok'
      ? '문제가 풀려 정상으로 돌아왔습니다.'
      : '알림 기준을 넘어 확인이 필요합니다.'
    : esc(countText);
  const body = one
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e5e7eb;margin-top:18px">
        ${fact('대상', `<b>${esc(one.target ? nm(one.target) : '전체')}</b> <span style="color:#6b7280;font-size:13px">${esc(one.target ? KIND[one.target.kind] || '' : '')}</span>`)}
        ${one.detail ? fact(one.level === 'ok' ? '지금 값' : '내용', `<b>${esc(one.detail)}</b>`) : ''}
        ${one.target && one.target.owner ? fact('담당', esc(one.target.owner)) : ''}
        ${fact(one.level === 'ok' ? '해소 시각' : '발생 시각', esc(when(one.t)))}
      </table>`
    : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:18px">${events
        .map((e) => {
          const L = lv(e);
          return `<tr><td style="padding:0 0 8px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${L.tint};border-left:4px solid ${L.color};border-radius:6px"><tr>
            <td style="padding:11px 14px;vertical-align:top">
              <div style="font-size:14px;font-weight:700;color:#111827">${esc(e.title)}</div>
              <div style="font-size:13px;color:#374151;margin-top:3px">${esc(targetText(e))}${e.detail ? ` · ${esc(e.detail)}` : ''}${e.target && e.target.owner ? ` · 담당 ${esc(e.target.owner)}` : ''}</div>
              <div style="font-size:12px;color:#6b7280;margin-top:3px">${esc(when(e.t))}</div>
            </td>
            <td style="padding:11px 14px;vertical-align:top;text-align:right;width:76px">${badge(L)}</td>
          </tr></table></td></tr>`;
        })
        .join('')}</table>`;
  const local = /\/\/(localhost|127\.0\.0\.1)/.test(base);

  const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f3f4f6">
<div style="display:none;max-height:0;overflow:hidden;color:#f3f4f6;font-size:1px">${esc(one ? `${targetText(one)}${one.detail ? ' — ' + one.detail : ''}` : countText)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;font-family:${FONT}"><tr><td align="center" style="padding:24px 12px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden">
    <tr><td style="height:5px;background:${W.color};font-size:0;line-height:0">&nbsp;</td></tr>
    <tr><td style="padding:22px 26px 6px 26px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        <td style="font-size:13px;font-weight:700;color:#6b7280;letter-spacing:.02em">Watching${opt.test ? ' · 시험 메일' : ''}</td>
        <td style="text-align:right">${badge(W)}</td>
      </tr></table>
      <div style="font-size:21px;font-weight:700;color:#111827;line-height:1.35;margin-top:14px">${headline}</div>
      <div style="font-size:14px;color:#4b5563;margin-top:5px">${sub}</div>
      ${body}
    </td></tr>
    <tr><td style="padding:16px 26px 24px 26px">
      <a href="${esc(link(base, one))}" style="display:inline-block;background:#1f6fd0;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;padding:10px 18px;border-radius:6px">${one && one.target ? `${esc(one.target.name)} 화면 열기` : '알림 기록 열기'}</a>
      ${local ? '<div style="font-size:12px;color:#9ca3af;margin-top:8px">이 버튼은 모니터링 서버가 실행 중인 PC에서만 열립니다.</div>' : ''}
    </td></tr>
    <tr><td style="padding:14px 26px;background:#f9fafb;border-top:1px solid #e5e7eb;font-size:12px;color:#6b7280;line-height:1.6">
      ${opt.test ? '알림 메일 설정을 확인하기 위한 시험 메일입니다. 실제로 발생한 알림이 아닙니다.' : '알림 설정에서 정한 기준에 따라 자동으로 보낸 메일입니다.'}<br>기준값 · 보낼 등급 · 받는 주소는 대시보드의 "알림 설정"에서 바꿀 수 있습니다.
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
  return { subject, text, html };
}

module.exports = { buildMail, LEVEL, KIND };
