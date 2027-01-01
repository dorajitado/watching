// 작업 추적: 로그에 찍힌 작업 번호로, 따로 기록된 비동기 흐름들을 작업 하나로 묶는다
//   DB 테이블 · 배치 · 스케줄러를 거치면 추적 번호가 이어지지 않는다. 그래도 로그에 같은 번호가 남으면 한 작업으로 볼 수 있다
//   번호를 찾는 규칙은 WATCHING_JOB_PATTERN (정규식, 첫 괄호가 번호. 여러 개면 ;; 로 나눔)
'use strict';

const DEFAULT_PATTERN = 'JOB ID\\s*-\\s*\\[([\\w-]{1,40})\\]';
// 상태 판정. 실패를 먼저 본다: OTMM 은 실패한 작업에도 "JOB IS COMPLETED" 를 남긴다
const DONE_PATTERN = 'JOB IS COMPLETED';
const FAIL_PATTERN = 'JOB IS FAILED|status:\\s*\\[FAILED\\]';
const MAIN_FLOW = /JobExecutor|RestartJob|\/jobs\//; // 여기서 난 에러는 작업의 실패. 그 밖의 에러는 '확인 필요'
const STALL_MS = 300000; // 완료 기록 없이 이만큼 조용하면 '진행 중' 이 아니다
const MAX_LINES = 200000, MAX_JOBS = 200, PAD_MS = 3600000;

module.exports = function createJobFlow({ storage, pattern, done, fail }) {
  const db = storage.db;
  const re = (s, d) => { try { return new RegExp(s || d, 'i'); } catch { console.warn(`작업 상태 규칙을 읽을 수 없어 기본값을 씁니다: ${s}`); return new RegExp(d, 'i'); } };
  const doneRe = re(done, DONE_PATTERN), failRe = re(fail, FAIL_PATTERN);
  const rules = String(pattern || DEFAULT_PATTERN).split(';;').map((s) => s.trim()).filter(Boolean)
    .map((s) => { try { return new RegExp(s, 'i'); } catch { console.warn(`WATCHING_JOB_PATTERN 을 읽을 수 없어 건너뜁니다: ${s}`); return null; } }).filter(Boolean);
  const lines = db.prepare("SELECT tx, msg FROM logs WHERE t >= ? AND t <= ? AND kind = 'app' ORDER BY t DESC LIMIT ?");
  const one = db.prepare('SELECT id, name, trace, service, t_end AS tEnd, elapsed, error FROM tx WHERE id = ?');
  const ofTrace = db.prepare('SELECT id, name, trace, service, t_end AS tEnd, elapsed, error FROM tx WHERE trace = ? LIMIT 2000');
  const logsOf = db.prepare('SELECT msg FROM logs WHERE tx = ? LIMIT 500');

  const keysIn = (msg) => rules.map((re) => re.exec(msg)).filter((m) => m && m[1]).map((m) => m[1]);

  // 기간 안의 로그에서 작업 번호 → 요청, 그리고 같은 추적에 든 요청까지. 한 추적에 번호가 둘 이상이면 넓히지 않는다 (남의 작업이 섞인다)
  function collect(from, to, see) {
    const direct = new Map(), cache = new Map(), traceJobs = new Map();
    const rows = lines.all(from, to, MAX_LINES), finished = new Set(), broke = new Map();
    for (const l of rows) {
      for (const k of keysIn(l.msg)) {
        if (doneRe.test(l.msg)) finished.add(k);
        if (failRe.test(l.msg) && !broke.has(k)) broke.set(k, l.msg.slice(-200));
        if (!l.tx) continue;
        if (!direct.has(k)) direct.set(k, new Set());
        direct.get(k).add(l.tx);
      }
    }
    for (const [k, ids] of direct) {
      for (const id of ids) {
        if (!cache.has(id)) cache.set(id, one.get(id) || null);
        const x = cache.get(id);
        if (!x || !x.trace) continue;
        if (!traceJobs.has(x.trace)) traceJobs.set(x.trace, new Set());
        traceJobs.get(x.trace).add(k);
      }
    }
    const traces = new Map();
    return {
      cut: rows.length >= MAX_LINES,
      keys: [...direct.keys()],
      flags: (k) => ({ done: finished.has(k), fail: broke.get(k) || '' }),
      items(k) {
        const out = new Map();
        for (const id of direct.get(k) || []) {
          const x = cache.get(id);
          if (!x) continue;
          out.set(x.id, x);
          if (!x.trace || traceJobs.get(x.trace).size > 1) continue;
          if (!traces.has(x.trace)) traces.set(x.trace, ofTrace.all(x.trace));
          for (const y of traces.get(x.trace)) out.set(y.id, y);
        }
        return [...out.values()].filter((x) => see(x.name)).map((x) => ({ ...x, start: x.tEnd - x.elapsed })).sort((a, b) => a.start - b.start);
      },
    };
  }

  // failed 실패 · running 진행 중 · check 확인 필요 · done 완료
  function judge(items, flags, end) {
    const errs = items.filter((x) => x.error), main = errs.find((x) => MAIN_FLOW.test(x.service));
    if (flags.fail || main) return { status: 'failed', reason: main ? String(main.error).slice(0, 200) : flags.fail };
    if (!flags.done) return Date.now() - end < STALL_MS ? { status: 'running', reason: '' } : { status: 'check', reason: '완료 기록이 없습니다. 중간에 멈췄을 수 있습니다' };
    // 요청 하나만 수집됐으면 뒤의 처리가 어떻게 됐는지 알 수 없다. 실패 로그도 이어지지 않으므로 완료로 보지 않는다
    if (items.length < 2) return { status: 'check', reason: '처리 과정이 수집되지 않아 결과를 알 수 없습니다' };
    if (errs.length) return { status: 'check', reason: `완료됐지만 에러 ${errs.length}건: ${String(errs[0].error).slice(0, 160)}` };
    return { status: 'done', reason: '' };
  }

  function summary(key, items, flags) {
    const start = Math.min(...items.map((x) => x.start)), end = Math.max(...items.map((x) => x.tEnd));
    const failed = items.filter((x) => x.error);
    return { id: key, ...judge(items, flags, end), start, end, elapsed: end - start, count: items.length, apps: [...new Set(items.map((x) => x.name))], failed: failed.length, error: failed.length ? String(failed[0].error).slice(0, 200) : '', first: items[0].service };
  }

  // app 의 요청이 하나라도 든 작업만
  function list(app, from, to, see) {
    const c = collect(from, to + PAD_MS, see), jobs = []; // 기간 뒤에 남은 완료 기록까지 본다
    for (const k of c.keys) {
      const items = c.items(k);
      if (items.some((x) => x.name === app && x.start <= to)) jobs.push(summary(k, items, c.flags(k)));
    }
    jobs.sort((a, b) => b.start - a.start);
    return { jobs: jobs.slice(0, MAX_JOBS), total: jobs.length, cut: c.cut, rules: rules.length };
  }

  // 작업 하나: 같은 애플리케이션의 같은 기능을 한 단계로 묶는다. 기간 끝에 걸린 작업이 잘리지 않게 앞뒤를 넓혀 찾는다
  function detail(key, from, to, see) {
    const c = collect(from - PAD_MS, to + PAD_MS, see), items = c.items(key);
    if (!items.length) return null;
    const steps = new Map();
    for (const x of items) {
      const k = `${x.name}\n${x.service}`;
      if (!steps.has(k)) steps.set(k, { app: x.name, service: x.service, items: [] });
      steps.get(k).items.push({ id: x.id, start: x.start, end: x.tEnd, elapsed: x.elapsed, error: x.error ? String(x.error).slice(0, 200) : '' });
    }
    return { ...summary(key, items, c.flags(key)), steps: [...steps.values()] };
  }

  // 이 요청(또는 같은 추적)이 남긴 로그의 작업 번호
  function keysOf(txId, see) {
    const x = one.get(txId);
    if (!x || !see(x.name)) return [];
    const ids = x.trace ? ofTrace.all(x.trace).slice(0, 200).map((y) => y.id) : [x.id];
    const own = new Set(), all = new Set();
    for (const id of [x.id, ...ids]) {
      for (const l of logsOf.all(id)) for (const k of keysIn(l.msg)) (id === x.id ? own : all).add(k);
      if (own.size) break;
    }
    return [...(own.size ? own : all)].slice(0, 5);
  }

  return { list, detail, keysOf };
};
