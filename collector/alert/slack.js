'use strict';
// Slack 수신 웹훅: 등급 색 · 대상 · 수치 · 바로가기가 있는 글을 만들고, Slack 이 돌려주는 실패 이유를 우리말로 바꾼다.
// 형식: https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/
const { LEVEL, KIND } = require('./mail-template');

const isSlack = (url) => { try { return /^hooks\.slack(-gov)?\.com$/i.test(new URL(url).hostname); } catch { return false; } };
// Slack 글에서는 & < > 만 바꾼다. 그대로 두면 프로그램 이름 · SQL 에 든 <…> 가 링크나 부름(<!channel>)으로 읽힌다.
const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const cut = (v, n) => { const s = String(v == null ? '' : v); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
// 굵게(*) · 코드(`) 표시로 읽히지 않게, 우리가 붙이는 꾸밈 안에는 그 글자를 두지 않는다
const bold = (v) => `*${esc(cut(v, 200)).replace(/[*\n]/g, ' ')}*`;

// m: { level, title, detail, target:{kind,name}, label, owner, t, link }
function slackMessage(m) {
  const L = m.test ? { label: '시험', color: LEVEL.ok.color } : LEVEL[m.level] || LEVEL.warning;
  const who = m.target ? `${KIND[m.target.kind] || ''} ${m.label || m.target.name}`.trim() : '';
  const head = `[${L.label}] ${who ? who + ' · ' : ''}${m.title}`;
  const foot = [m.owner ? `담당 ${esc(m.owner)}` : '', new Date(m.t).toLocaleString('ko-KR'), m.link ? `<${m.link}|Watching 에서 보기>` : ''].filter(Boolean).join(' · ');
  const blocks = [
    { type: 'section', text: { type: 'mrkdwn', text: `${bold(head)}${m.detail ? '\n' + esc(cut(m.detail, 1500)) : ''}` } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: foot }] },
  ];
  // fallback: 휴대폰 알림처럼 꾸밈을 못 보여 주는 곳에 나온다
  return { attachments: [{ color: L.color, fallback: cut(`${head}${m.detail ? ' - ' + m.detail : ''}`, 500), blocks }] };
}

const WHY = {
  no_service: '웹훅이 꺼졌거나 지워졌습니다. Slack 앱 설정에서 새 웹훅 주소를 받아 넣으세요',
  no_active_hooks: '웹훅이 꺼져 있습니다. Slack 앱 설정에서 다시 켜세요',
  no_team: '주소의 Slack 워크스페이스를 찾을 수 없습니다. 주소를 다시 복사해 넣으세요',
  no_service_id: '웹훅 주소가 올바르지 않습니다. 주소를 다시 복사해 넣으세요',
  invalid_token: '웹훅 주소가 올바르지 않거나 만료됐습니다. 주소를 다시 복사해 넣으세요',
  channel_not_found: '웹훅에 연결된 채널이 없습니다. 새 웹훅을 만들어 채널을 고르세요',
  channel_is_archived: '웹훅에 연결된 채널이 보관 처리됐습니다. 채널을 되살리거나 새 웹훅을 만드세요',
  action_prohibited: 'Slack 관리자가 웹훅 전송을 막아 두었습니다. 워크스페이스 관리자에게 문의하세요',
  posting_to_general_channel_denied: '#general 채널에는 보낼 권한이 없습니다. 다른 채널로 웹훅을 만드세요',
  team_disabled: 'Slack 워크스페이스가 더 이상 쓰이지 않습니다',
  user_not_found: '웹훅에 연결된 사용자가 없습니다. 새 웹훅을 만드세요',
};
function slackError(status, body) {
  const code = String(body || '').trim().slice(0, 60);
  if (WHY[code]) return `${WHY[code]} (${code})`;
  if (status >= 300 && status < 400) return '웹훅 주소가 올바르지 않습니다. 주소를 다시 복사해 넣으세요';
  if (status === 429) return 'Slack 이 잠깐 전송을 막았습니다. 한꺼번에 많이 보냈습니다 (429)';
  return `Slack 이 거절했습니다: HTTP ${status}${/^[a-z_]+$/.test(code) ? ' ' + code : ''}`;
}

module.exports = { isSlack, slackMessage, slackError };
