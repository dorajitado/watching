'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isSlack, slackMessage, slackError } = require('../../collector/alert/slack');
const { sendWebhook } = require('../../collector/alert/mailer');
const URL1 = 'https://hooks.slack.com/services/T/B/x';

test('Slack 글: 등급 색 · 대상 · 바로가기가 있고, 꾸밈 글자가 새지 않는다', () => {
  assert.ok(isSlack(URL1)); assert.ok(!isSlack('https://hooks.slack.com.evil.test/x')); assert.ok(!isSlack('nope'));
  const a = slackMessage({ level: 'critical', title: 'CPU <!channel> 높음', detail: 'a < b & c', target: { kind: 'server', name: 'web-01' }, label: '웹 (web-01)', owner: '김', t: 0, link: 'http://h/#/server/web-01' }).attachments[0];
  assert.equal(a.color, '#d03b3d');
  assert.equal(a.blocks[0].text.text, '*[심각] 서버 웹 (web-01) · CPU &lt;!channel&gt; 높음*\na &lt; b &amp; c');
  assert.match(a.blocks[1].elements[0].text, /담당 김 .*<http:\/\/h\/#\/server\/web-01\|Watching 에서 보기>/);
  assert.ok(slackMessage({ level: 'ok', title: 'x', detail: 'y'.repeat(9000), t: 0 }).attachments[0].blocks[0].text.text.length < 3000, 'Slack 의 3000자 제한');
  assert.match(slackError(404, 'no_service'), /지워졌습니다.*no_service/);
  assert.match(slackError(302, ''), /주소가 올바르지 않습니다/);
  assert.match(slackError(500, '<html>'), /HTTP 500$/);
});

test('Slack 전송: 실패 이유를 돌려주고, 몰리면 간격을 두고, 다른 주소에는 text 로 보낸다', async (t) => {
  const got = [];
  t.mock.method(globalThis, 'fetch', async (url, o) => { got.push({ url, at: Date.now(), body: JSON.parse(o.body) }); return url === URL1 ? new Response('ok') : new Response('channel_is_archived', { status: 410 }); });
  const m = { level: 'warning', title: 'x', t: Date.now() };
  const rs = await Promise.all([sendWebhook(URL1, 'x', m), sendWebhook(URL1, 'x', m)]);
  assert.ok(rs.every((r) => r.ok)); assert.ok(got[1].at - got[0].at >= 1000);
  assert.match((await sendWebhook('https://hooks.slack.com/services/other', 'x', m)).error, /보관 처리/);
  const r = await sendWebhook('http://example.test/hook', '한 줄', m);
  assert.equal(r.error, undefined); assert.deepEqual(got.at(-1).body, { text: '한 줄' });
});
