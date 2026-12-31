// 화면에서 바꾼 보관 기간이 DB · 미들웨어 기록에도 적용되는지: 시계를 흉내 내어 정리 작업만 돌려 본다
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DAY = 86400000;
const nop = () => {};
test('보관 기간을 늘리면 그만큼 남기고, 줄이면 그만큼 지운다 (DB · 미들웨어)', () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  try {
    const db = new DatabaseSync(':memory:');
    const storage = { db, keepMs: 30 * DAY, getSetting: () => null, setSetting: nop, purgeOld: (t, cols, tCol, cut) => db.prepare(`DELETE FROM ${t} WHERE ${tCol} < ?`).run(cut) };
    const S = { storage, targets: new Map(), touch: nop, broadcast: nop, setAlert: nop, held: nop, pushEvent: nop, checkCustom: nop, alertState: new Map(), firing: new Map(), ops: { usage: nop }, logs: { startLinks: nop }, DATA_DIR: path.join(os.tmpdir(), 'watching-none') };
    const dbmon = require('../../collector/monitor/dbmon')(S);
    require('../../collector/monitor/mwmon')(S);
    for (const d of [0.5, 2, 5, 20, 40]) {
      const t = Date.now() - d * DAY;
      db.prepare('INSERT INTO db_samples (name, t) VALUES (?, ?)').run('d' + d, t);
      db.prepare('INSERT INTO db_slow (name, t) VALUES (?, ?)').run('a', t);
      db.prepare("INSERT INTO db_stmt_log VALUES ('a', ?, 'k', '', 1, 1)").run(t);
      db.prepare("INSERT INTO db_snaps VALUES ('a', ?, NULL)").run(t);
      db.prepare("INSERT INTO mw_samples VALUES ('a', ?, 1, '{}')").run(t);
    }
    const left = () => ['db_samples', 'db_slow', 'db_stmt_log', 'mw_samples', 'db_snaps'].map((t) => db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n);
    mock.timers.tick(3600000);
    assert.deepEqual(left(), [4, 4, 4, 4, 2], '30일: 40일 전 것만 지운다. 세션 상황은 따로 3일');
    assert.equal(dbmon.names().length, 4);
    storage.keepMs = DAY; // 다시 켜지 않아도 바로 따른다
    mock.timers.tick(3600000);
    assert.deepEqual(left(), [1, 1, 1, 1, 1], '1일: 세션 상황도 지표보다 오래 남지 않는다');
  } finally { mock.timers.reset(); }
});
