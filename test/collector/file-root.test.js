// 요청 상세의 파일 경로: 서버 에이전트가 보낸 프로세스의 작업 폴더를, 그 요청을 처리한 프로세스의 것만 붙인다
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, sample, tx } = require('../helper');

let c;
before(async () => { c = await start(); });
after(() => c.stop());

test('작업 폴더는 같은 서버 · 같은 번호 · 그 요청보다 먼저 뜬 프로세스의 것만 쓴다', async () => {
  const now = Date.now();
  await c.ingest(sample('web1'));
  const def = (pid, start, cwd) => ({ pid, start, name: 'node', cmd: 'node shop.js', cwd });
  await c.ingest({ type: 'procs', agent: 'web1', list: [], defs: [def(10, now - 60000, '/srv/shop'), def(11, now + 600000, '/srv/late')], items: [[10, 1, 1000], [11, 1, 1000]] });
  const send = async (id, inst, src = 'src/order.js:12') => {
    await c.ingest({ type: 'app', agent: 'shop', inst, active: [], tx: [tx({ id, start: now - 1000, end: now, elapsed: 1000, steps: [{ t: 'method', name: 'order', target: 'src/order.js', src, off: 0, el: 5 }] })] });
    return (await c.get('/api/tx/' + id)).json;
  };
  assert.equal((await send('aaaaaaaaaaa1', 'web1:10')).root, '/srv/shop');
  assert.equal((await send('aaaaaaaaaaa2', 'web1:11')).root, undefined, '요청 뒤에 뜬 프로세스는 번호만 같은 다른 것이다');
  assert.equal((await send('aaaaaaaaaaa3', 'web2:10')).root, undefined, '다른 서버');
  assert.equal((await send('aaaaaaaaaaa4', 'web1:99')).root, undefined, '모르는 프로세스');
});
