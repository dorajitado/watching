// 저장 용량 지키기: 정한 용량을 넘거나 디스크가 거의 찼을 때, 보관 기간이 남았어도 오래된 기록부터 지운다.
//  - 지운 자리는 저장 파일 안에서 다시 쓰인다. 파일의 크기가 줄지는 않지만 더 커지지 않는다. 그래서 파일 크기가 아니라 "쓰고 있는 양"으로 센다.
//  - 용량을 많이 쓰고 덜 아쉬운 것(요청 한 건 한 건)부터 지운다. 5분 평균 · 알림 기록 · 설정은 지우지 않는다.
//  - 디스크가 거의 찼으면 정한 용량이 없어도 지금보다 커지지 않게 막는다.
const fs = require('node:fs');

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const LOW_MB = Number(process.env.WATCHING_DISK_LOW_MB || 1024); // 남은 디스크가 이보다 적으면 더 커지지 않게 막는다
const STEP = 5000;
// [표, 색인의 이름 열, 시각 열, 처음에 남겨 두는 기간]. 모두 이만큼까지 줄여도 모자라면 최근 10분만 남긴다
const ORDER = [
  ['tx', ['name'], 't_end', HOUR], ['logs', ['kind', 'name'], 't', 6 * HOUR], ['web_hits', ['kind', 'name'], 't', 6 * HOUR], ['rum', ['app'], 't', 6 * HOUR],
  ['proc_hist', ['name'], 't', 6 * HOUR], ['profiles', ['app'], 't', 6 * HOUR], ['db_slow', ['name'], 't', DAY], ['db_stmt_log', ['name'], 't', DAY], ['db_samples', ['name'], 't', DAY],
  ['server_samples', ['name'], 't', DAY], ['app_stats', ['name'], 't', DAY], ['app_peaks', ['name'], 't', DAY], ['app_rt', ['name'], 't', DAY], ['mw_samples', ['name'], 't', DAY], ['otel_metric', ['name', 'metric'], 't', DAY], ['net_samples', ['name'], 't', DAY], ['url_checks', ['name'], 't', DAY],
  ...['sql_stats', 'sql_dbs', 'svc_stats', 'api_stats', 'fn_stats', 'use_stats', 'caller_stats', 'ip_stats', 'dim_stats'].map((t) => [t, ['name'], 'minute', DAY]),
];

module.exports = function createSpace({ storage, setAlert, dir }) {
  const db = storage.db, one = (sql) => Object.values(db.prepare(sql).get())[0];
  const used = () => (one('PRAGMA page_count') - one('PRAGMA freelist_count')) * one('PRAGMA page_size');
  const disk = () => { try { const s = fs.statfsSync(dir); return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { return null; } };
  let hold = 0; // 디스크가 거의 차서 더 커지지 않게 막은 크기 (0 = 막지 않음)
  let cleaning = false, lastCut = null, stuck = false;

  // 가장 오래된 것 5천 줄쯤을 지운다. 지울 것이 없으면 false
  const done = new Set(); // 이번에 더 지울 것이 없는 표
  function step(floorOf) {
    for (const row of ORDER) {
      const [table, keys, col, floor] = row;
      if (done.has(table)) continue;
      const limit = Date.now() - floorOf(floor);
      try {
        const at = db.prepare(`SELECT ${col} AS t FROM ${table} ORDER BY rowid LIMIT 1 OFFSET ?`), first = at.get(0);
        // 줄 번호는 들어온 순서라 앞쪽이 오래된 것이다. 5천 번째 줄의 시각까지를 지운다
        const last = first && (at.get(STEP) || { t: limit }).t, cut = first ? Math.min(limit, Math.max(last, first.t + 1)) : 0;
        if (first && cut > first.t) {
          db.exec('BEGIN');
          let n = 0;
          try { n = storage.purgeOld(table, keys, col, cut); if (table === 'tx') db.prepare('DELETE FROM tx_links WHERE t < ?').run(cut); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
          if (n) { lastCut = { t: Date.now(), table, before: cut }; return true; }
        }
      } catch (e) { if (!/no such table/.test(e.message)) console.error(`용량을 줄이지 못했습니다 (${table}): ${e.message}`); }
      done.add(table);
    }
    return false;
  }
  const limitOf = () => { const max = storage.keep().maxGB * 1e9; return hold && max ? Math.min(hold, max) : hold || max; };

  function check() {
    const d = disk();
    if (d) {
      const low = d.free < LOW_MB * 1048576, soon = !low && d.free < Math.min(d.total * 0.1, 10 * 1073741824);
      if (low && !hold) hold = Math.max(1, used());
      if (!low && d.free > LOW_MB * 1048576 * 1.2) hold = 0;
      const gb = (n) => `${(n / 1e9).toFixed(1)}GB`;
      setAlert('self:disk', low || soon || !!hold, low || hold ? 'critical' : 'warning', '수집 서버의 디스크가 거의 찼습니다', `${gb(d.free)} 남음 (전체 ${gb(d.total)}). ${low || hold ? '새 기록을 받기 위해 오래된 기록부터 지우고 있습니다. ' : ''}디스크를 비우거나 "관리 → 수집 서버"에서 보관 기간을 줄이세요`);
    }
    const max = limitOf();
    if (!max || cleaning || used() <= max) { if (!cleaning) setAlert('self:space', false, 'warning', '정한 저장 용량으로는 모자랍니다', ''); return; }
    cleaning = true;
    try { storage.rollup(); } catch { /* 요약하지 못했어도 용량은 지켜야 한다 */ }
    // 조금씩 나눠 지워 수집과 화면을 막지 않는다. 매번 지우지 않게 5% 여유가 생길 때까지 한다
    let tight = false;
    done.clear();
    const go = () => {
      if (used() > max * 0.95) {
        if (step(tight ? () => 10 * MIN : (f) => f)) return void setTimeout(go, 20);
        if (!tight) { tight = true; done.clear(); return void setTimeout(go, 20); }
      }
      cleaning = false;
      stuck = used() > max;
      setAlert('self:space', stuck, 'warning', '정한 저장 용량으로는 모자랍니다', '최근 10분의 기록만 남겨도 용량을 넘습니다. "관리 → 수집 서버"에서 전체 용량을 늘리세요');
    };
    go();
  }
  setInterval(check, 15000).unref();
  setTimeout(check, 3000).unref();
  return { check, view: () => ({ used: used(), disk: disk(), hold, lastCut, stuck }) };
};
