// 알림을 "문제" 하나로 묶어 남긴다: 언제 생겨 언제 풀렸고 얼마나 이어졌나, 누가 맡았나. (events 는 발생 · 해소를 따로 적은 시간순 기록이다)
// 그리고 웹훅 · 메일을 정말 보냈는지, 실패했으면 왜인지를 남긴다.
module.exports = function createIncidents(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS incidents (id INTEGER PRIMARY KEY, key TEXT, t REAL, until REAL, level TEXT, title TEXT, detail TEXT, last TEXT, tkind TEXT, tname TEXT, ack TEXT, once REAL, muted REAL);
    CREATE INDEX IF NOT EXISTS incidents_t ON incidents (t);
    CREATE INDEX IF NOT EXISTS incidents_open ON incidents (key) WHERE until IS NULL;
    CREATE TABLE IF NOT EXISTS send_log (id INTEGER PRIMARY KEY, t REAL, way TEXT, dest TEXT, ok REAL, tries REAL, status REAL, error TEXT, what TEXT, level TEXT, retry REAL);
    CREATE INDEX IF NOT EXISTS send_log_t ON send_log (t);`);
  const q = {
    add: db.prepare('INSERT OR REPLACE INTO incidents (id, key, t, until, level, title, detail, last, tkind, tname, once, muted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    end: db.prepare('UPDATE incidents SET until = ?, last = ?, level = COALESCE(?, level), ack = COALESCE(?, ack) WHERE key = ? AND until IS NULL'),
    open: db.prepare('SELECT id, key FROM incidents WHERE until IS NULL'),
    sent: db.prepare('INSERT INTO send_log (t, way, dest, ok, tries, status, error, what, level, retry) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    sentUp: db.prepare('UPDATE send_log SET t = ?, ok = ?, tries = ?, status = ?, error = ?, retry = ? WHERE id = ?'),
  };
  const safe = (f) => { try { return f(); } catch (e) { console.error('알림 이력을 남기지 못했습니다: ' + e.message); return null; } };

  // 이 기능이 생기기 전의 기록: 발생과 해소를 짝지어 한 번만 옮긴다
  if (!db.prepare('SELECT 1 FROM incidents LIMIT 1').get()) safe(() => {
    const open = new Map(), rows = [];
    for (const e of db.prepare('SELECT * FROM events ORDER BY id').all()) {
      const k = `${e.tkind || ''}|${e.tname || ''}|`;
      if (e.level === 'ok') { const o = open.get(k + String(e.title).replace(/ 해소$/, '')); if (o) { o.until = e.t; o.last = e.detail; open.delete(k + o.title); } continue; }
      const r = { ...e, until: null, last: null };
      const was = open.get(k + e.title); if (was) was.until = was.until || was.t;
      open.set(k + e.title, r); rows.push(r);
    }
    const cut = rows.length ? rows.at(-1).t : 0;
    db.exec('BEGIN');
    try { for (const r of rows) q.add.run(r.id, 'old:' + r.id, r.t, r.until == null ? Math.max(r.t, Math.min(cut, r.t)) : r.until, r.level, r.title, r.detail, r.last, r.tkind, r.tname, r.until != null ? 0 : /교착|설정이 바뀜|세션 끊기|쿼리 취소|^게임 |서버를 바꿨|넘겨받았|따로 움직/.test(r.title) ? 1 : 2, 0); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  });

  const like = (s) => '%' + String(s).slice(0, 100).replace(/[\\%_]/g, '\\$&') + '%';
  return {
    add: (key, ev, once) => safe(() => q.add.run(ev.id, key, ev.t, once ? ev.t : null, ev.level, ev.title, ev.detail || '', null, ev.target ? ev.target.kind : null, ev.target ? ev.target.name : null, once ? 1 : 0, ev.muted ? 1 : 0)),
    end: (key, t, last, level, ack) => safe(() => q.end.run(t, last || '', level || null, ack ? JSON.stringify(ack) : null, key)),
    // 켜져 있던 것으로 남아 있지만 이제는 이어지지 않는 것(수집 서버가 갑자기 꺼진 경우)을 닫는다
    // 거꾸로, 지금도 켜져 있는데 이어지는 줄이 없으면(이 기능이 생기기 전부터 켜져 있던 것) 옛 기록을 이어 주거나 새로 적는다
    maxId: () => Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM incidents').get().n),
    settle: (firing, t, nextId) => safe(() => {
      const have = new Set();
      for (const r of q.open.all()) { have.add(r.key); if (!firing.has(r.key)) q.end.run(t, '수집 서버가 꺼질 무렵까지 이어짐', null, null, r.key); }
      const old = db.prepare("SELECT id FROM incidents WHERE key LIKE 'old:%' AND title = ? AND tkind IS ? AND tname IS ? AND t >= ? ORDER BY id DESC LIMIT 1");
      for (const [key, f] of firing) {
        if (have.has(key)) continue;
        const tk = f.target ? f.target.kind : null, tn = f.target ? f.target.name : null, r = old.get(f.title, tk, tn, f.since - 5000);
        if (r) db.prepare('UPDATE incidents SET key = ?, until = NULL, last = NULL, once = 0 WHERE id = ?').run(key, r.id);
        else q.add.run(nextId(), key, f.since, null, f.level, f.title, f.detail || '', null, tk, tn, 0, 0);
      }
    }),
    list(p) {
      const where = ['1 = 1'], args = [];
      if (Number(p.before) > 0) { where.push('id < ?'); args.push(Number(p.before)); }
      if (p.state === 'open') where.push('until IS NULL'); else if (p.state === 'closed') where.push('until IS NOT NULL');
      if (['warning', 'serious', 'critical'].includes(p.level)) { where.push('level = ?'); args.push(p.level); }
      if (p.kind) { where.push('tkind = ?'); args.push(String(p.kind)); }
      if (p.name) { where.push('tname = ?'); args.push(String(p.name)); }
      if (p.q) { where.push("(title LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR tname LIKE ? ESCAPE '\\' OR ack LIKE ? ESCAPE '\\')"); const l = like(p.q); args.push(l, l, l, l); }
      if (Number(p.from) > 0) { where.push('(until IS NULL OR until >= ?)'); args.push(Number(p.from)); }
      if (Number(p.to) > 0) { where.push('t <= ?'); args.push(Number(p.to)); }
      if (p.see) { where.push("(tkind IN (SELECT value FROM json_each(?)) OR tkind || ':' || tname IN (SELECT value FROM json_each(?)))"); args.push(JSON.stringify(p.see.kinds), JSON.stringify(p.see.names)); } // 일부 대상만 보는 계정
      const limit = Math.min(1001, Math.max(1, Math.round(Number(p.limit)) || 100));
      return db.prepare(`SELECT * FROM incidents WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args, limit)
        .map((r) => ({ id: r.id, key: r.key, t: r.t, until: r.until, level: r.level, title: r.title, detail: r.detail, last: r.last, target: r.tkind ? { kind: r.tkind, name: r.tname } : undefined, ack: r.ack ? JSON.parse(r.ack) : null, once: r.once || 0, // 1 = 한 번뿐인 일, 2 = 풀린 때가 남아 있지 않은 옛 기록
 muted: !!r.muted }));
    },
    // 보낸 기록. 다시 시도하면 새 줄이 아니라 같은 줄을 고친다
    sent(way, dest, what, level) {
      let id = 0;
      return (r) => safe(() => {
        const a = [r.ok ? 1 : 0, r.tries || 1, r.status || null, r.ok ? r.refused ? '받지 못한 주소: ' + r.refused : null : String(r.error || (r.status ? 'HTTP ' + r.status : '알 수 없음')).slice(0, 300)];
        if (id) q.sentUp.run(r.t || Date.now(), ...a, r.retrying ? 1 : 0, id);
        else id = Number(q.sent.run(r.t || Date.now(), way, dest, ...a, String(what).slice(0, 300), level, r.retrying ? 1 : 0).lastInsertRowid);
      });
    },
    sentList: (limit, before) => db.prepare('SELECT * FROM send_log WHERE (? = 0 OR id < ?) ORDER BY id DESC LIMIT ?').all(before || 0, before || 0, Math.min(300, limit || 50)).map((r) => ({ ...r, ok: !!r.ok, retry: !!r.retry })),
    purge: (cut) => safe(() => { db.prepare('DELETE FROM incidents WHERE until IS NOT NULL AND t < ?').run(cut); db.prepare('DELETE FROM send_log WHERE t < ?').run(Date.now() - 90 * 86400000); }),
    forget: (kind, name) => safe(() => db.prepare('DELETE FROM incidents WHERE tkind = ? AND tname = ?').run(kind, name)),
  };
};
