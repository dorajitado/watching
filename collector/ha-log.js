// 이중화의 바탕: 저장소에 쓴 문장을 순서대로 번호(seq)를 매겨 모아 둔다. 예비 서버가 이것을 받아 같은 순서로 따라 적으면 두 저장 파일이 같아진다.
// - 묶음(트랜잭션) 단위로 남기고, 번호는 같은 트랜잭션 안에서 저장 파일에도 적는다. 그래서 저장 파일의 사본만 봐도 어디까지 적힌 것인지 안다.
// - 되돌린(ROLLBACK) 묶음은 남기지 않는다. 바뀐 줄이 없는 문장도 남기지 않는다.
// - 이중화를 쓰지 않으면 아무 일도 하지 않는다 (문장마다 on 인지 한 번 볼 뿐이다).
const crypto = require('node:crypto');

const CAP = (Number(process.env.WATCHING_HA_BUFFER_MB) || 64) * 1e6; // 예비 서버가 뒤처졌을 때 모아 두는 양. 넘치면 처음부터 다시 맞춘다
const READ = /^\s*(SELECT|EXPLAIN|WITH\b(?![\s\S]*\b(INSERT|UPDATE|DELETE)\b))/i;
const WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i;
const sizeOf = (args) => args.reduce((n, a) => n + (typeof a === 'string' ? a.length * 2 : a && a.byteLength ? a.byteLength : 8), 60);

function capture(db) {
  const exec = db.exec.bind(db), prepare = db.prepare.bind(db);
  const log = { on: false, gen: '', epoch: 0, seq: 0, first: 1, groups: [], bytes: 0, hold: 0 }; // hold: 예비 서버가 따라잡을 때까지 더 모아 둔다
  let tx = null; // 열려 있는 트랜잭션에서 지금까지 쓴 문장
  let bump;
  const push = (seq, items, x) => {
    const size = items.reduce((n, [s, a]) => n + s.length + (a ? sizeOf(a) : 0), 0);
    log.seq = seq;
    log.groups.push({ seq, items, x, size });
    log.bytes += size;
    while (log.bytes > (log.hold ? CAP * 8 : CAP) && log.groups.length > 1) { log.bytes -= log.groups.shift().size; log.first = log.groups[0].seq; }
  };
  db.exec = (sql) => {
    if (!log.on) return exec(sql);
    const word = (/^\s*([A-Za-z]+)/.exec(sql) || ['', ''])[1].toUpperCase();
    if (word === 'BEGIN') { exec(sql); tx = []; return; }
    if (word === 'ROLLBACK') { tx = null; return exec(sql); }
    if (word === 'COMMIT' || word === 'END') {
      const items = tx || [], seq = log.seq + 1;
      if (items.length) bump.run(seq);
      exec(sql);
      tx = null;
      if (items.length) push(seq, items);
      return;
    }
    exec(sql); // 표 만들기 등. 여러 문장이 섞여 있을 수 있어 트랜잭션으로 감싸지 않는다
    if (tx) tx.push([sql, null]);
    else { const seq = log.seq + 1; bump.run(seq); push(seq, [[sql, null]], true); }
  };
  db.prepare = (sql) => {
    const st = prepare(sql);
    if (READ.test(sql)) return st;
    const run = st.run.bind(st);
    if (WRITE.test(sql)) st.get = st.all = st.iterate = () => { throw new Error('쓰는 문장은 run() 으로만 실행한다 (그래야 예비 서버에도 적힌다): ' + sql.slice(0, 80)); };
    st.run = (...args) => {
      if (!log.on) return run(...args);
      if (tx) { const r = run(...args); if (Number(r.changes)) tx.push([sql, args]); return r; }
      const seq = log.seq + 1;
      exec('BEGIN');
      let r;
      try { r = run(...args); if (Number(r.changes)) bump.run(seq); exec('COMMIT'); } catch (e) { try { exec('ROLLBACK'); } catch { /* 이미 되돌려졌다 */ } throw e; }
      if (Number(r.changes)) push(seq, [[sql, args]]);
      return r;
    };
    return st;
  };
  // 남기기 시작. fresh: 예비 서버가 처음부터 다시 맞추게 새 이름(gen)을 붙인다
  log.start = (fresh) => {
    exec('CREATE TABLE IF NOT EXISTS ha_state (id INTEGER PRIMARY KEY, gen TEXT, epoch REAL, seq REAL)');
    const row = prepare('SELECT gen, epoch, seq FROM ha_state WHERE id = 1').get();
    log.gen = !row || fresh ? crypto.randomBytes(8).toString('hex') : row.gen;
    log.epoch = row ? row.epoch : 1;
    log.seq = row ? row.seq : 0;
    prepare('INSERT OR REPLACE INTO ha_state VALUES (1, ?, ?, ?)').run(log.gen, log.epoch, log.seq);
    bump = prepare('UPDATE ha_state SET seq = ? WHERE id = 1');
    log.groups = []; log.bytes = 0; log.first = log.seq + 1;
    log.on = true;
  };
  // 차례를 올린다: 짝이 잠시 따로 움직였을 때, 자리를 지키는 쪽이 부른다
  log.raise = (n) => { log.epoch = n; prepare('UPDATE ha_state SET epoch = ? WHERE id = 1').run(n); };
  log.stop = () => { log.on = false; log.groups = []; log.bytes = 0; };
  // from 다음 것부터. 이어 줄 수 없으면 null (처음부터 다시 맞춰야 한다)
  log.since = (gen, from, max = 8e6) => {
    if (gen !== log.gen || from > log.seq || from < log.first - 1) return null;
    const out = [];
    let n = 0;
    for (let i = from - log.first + 1; i < log.groups.length && n < max; i++) { out.push(log.groups[i]); n += log.groups[i].size; }
    return out.map((g) => [g.seq, g.items, g.x ? 1 : 0]);
  };
  db.ha = log;
  return db;
}

// 받은 묶음을 그대로 따라 적는다 (예비 서버). 어긋나면 예외가 나고, 그때는 처음부터 다시 맞춘다
function replayer(db) {
  const cache = new Map();
  const st = (sql) => { let s = cache.get(sql); if (!s) { if (cache.size > 500) cache.clear(); cache.set(sql, (s = db.prepare(sql))); } return s; };
  const state = db.prepare('SELECT gen, epoch, seq FROM ha_state WHERE id = 1').get();
  const bump = db.prepare('UPDATE ha_state SET seq = ? WHERE id = 1');
  return {
    state,
    apply(groups) {
      for (const [seq, items, x] of groups) {
        if (seq !== state.seq + 1) throw new Error(`순서가 어긋났습니다 (${state.seq} 다음에 ${seq})`);
        if (x) { for (const [sql] of items) db.exec(sql); bump.run(seq); state.seq = seq; continue; }
        db.exec('BEGIN');
        try {
          for (const [sql, args] of items) { if (args) st(sql).run(...args); else db.exec(sql); }
          bump.run(seq);
          db.exec('COMMIT');
        } catch (e) { try { db.exec('ROLLBACK'); } catch { /* 이미 되돌려졌다 */ } throw e; }
        state.seq = seq;
      }
    },
  };
}
module.exports = { capture, replayer };
