// 붙어 있는 에이전트의 목록: 어디에서 도는지, 어느 버전인지, 이 수집 서버가 가진 것보다 옛 버전인지.
// 버전은 파일 내용의 지문이다. 에이전트가 자기 파일로 낸 것과 이 서버의 agent 폴더로 낸 것을 견준다.
const fs = require('node:fs'), crypto = require('node:crypto');
const { agentFile } = require('./paths');
const SETS = { node: ['tracer.js', 'auto.js', 'reqinfo.js', 'methods.js', 'mq.js'], python: ['python/watching_agent.py'], server: ['server-agent.js'], db: ['db-agent.js'], net: ['snmp-agent.js'], java: ['watching-agent.jar'] };
module.exports = (S) => {
  const cache = new Map(); // 종류 → { key(고친 시각), v }
  function latest(kind) {
    const files = SETS[kind];
    if (!files) return '';
    try {
      const key = files.map((f) => { try { return fs.statSync(agentFile(f)).mtimeMs; } catch { return 0; } }).join();
      const c = cache.get(kind);
      if (c && c.key === key) return c.v;
      const h = crypto.createHash('sha1');
      for (const f of files) { try { const b = fs.readFileSync(agentFile(f)); h.update(f.endsWith('.jar') ? b : b.toString('utf8').replace(/\r\n/g, '\n')); } catch { h.update('-'); } }
      const v = h.digest('hex').slice(0, 7);
      cache.set(kind, { key, v });
      return v;
    } catch { return ''; }
  }
  const clean = (v, n = 80) => String(v == null ? '' : v).replace(/[<>"'&]/g, '').slice(0, n);
  const seen = new Map(); // db:이름 · net:이름 → { v, host, node, t }
  const note = (kind, name, msg) => { if (msg.agentV) seen.set(`${kind}:${name}`, { v: clean(msg.agentV, 20), host: clean(kind === 'net' ? msg.from : msg.host), rt: clean(msg.node, 40), t: Date.now() }); };
  function list(can) {
    // 화면 · 알림과 같은 기준으로 끊김을 말한다
    const now = Date.now(), out = [], quiet = Math.max(15, S.rules.silent.value) * 1000;
    const put = (t, o) => { const l = latest(o.set); out.push({ kind: t.kind, name: t.name, last: t.last, live: now - t.last < quiet, state: !o.v ? 'unknown' : o.v === l ? 'latest' : 'old', want: l, ...o }); };
    for (const t of S.targets.values()) {
      if (!can(t.kind, t.name)) continue;
      if (t.kind === 'server') {
        // 고정 정보(info)는 가장 최근 지표에만 붙어 있다
        const s = S.servers.get(t.name), i = ((s && s.samples.findLast((x) => x.info)) || {}).info || {}, m = /^(\w{7}) · (.*)$/.exec(i.agent || '');
        put(t, { set: 'server', v: m ? m[1] : '', host: i.host || t.host || '', rt: m ? m[2].replace(' · 자동 업데이트', '') : i.agent || '', auto: /자동 업데이트/.test(i.agent || ''), os: i.os || t.os || '' });
      } else if (t.kind === 'app') {
        if (t.os === 'otel') { out.push({ kind: 'app', name: t.name, last: t.last, live: now - t.last < quiet, state: 'other', set: 'otel', rt: 'OpenTelemetry', host: t.host || '' }); continue; }
        const m = S.rtInsts.get(t.name), rows = m ? [...m].filter(([, i]) => now - i.seen < 3600000) : [];
        if (!rows.length) put(t, { set: '', v: '', host: t.host || '', rt: '' });
        for (const [inst, i] of rows) { const set = ['java', 'python'].includes(i.lang) ? i.lang : 'node'; put({ ...t, last: Math.max(i.seen, 0) }, { set, inst, v: i.agentV || '', host: i.host || t.host || '', rt: `${set === 'java' ? 'Java' : set === 'python' ? 'Python' : 'Node.js'} ${i.version || ''}`.trim(), pid: i.pid, live: now - i.seen < 180000 && now - t.last < quiet }); }
      } else if (t.kind === 'db' || t.kind === 'net') {
        const s = seen.get(`${t.kind}:${t.name}`) || {};
        put(t, { set: t.kind, v: s.v || '', host: s.host || '', rt: s.rt ? `Node.js ${s.rt}` : '' });
      }
    }
    return out;
  }
  Object.assign(S, { agents: { list, latest, note, drop: (kind, name) => seen.delete(`${kind}:${name}`) } });
};
