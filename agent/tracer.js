// APM 트레이서: 애플리케이션 안에서 트랜잭션과 그 안의 구간(메서드·SQL·외부호출)을
// 기록하고, 1초마다 "종료된 트랜잭션 + 진행 중인 트랜잭션"을 수집 서버로 보낸다.
const { AsyncLocalStorage } = require('node:async_hooks');
const crypto = require('node:crypto');
const os = require('node:os');

const als = new AsyncLocalStorage();

// 수집 서버 호출. 수집 서버가 자체 서명 인증서를 쓰면 그 인증서 파일을 WATCHING_CA 로 알려 준다.
// (공인 인증서면 아무 설정 없이 https:// 주소만 적으면 된다)
let CA = null;
try {
  const caFile = process.env.WATCHING_CA || '';
  if (caFile) CA = require('node:fs').readFileSync(caFile);
} catch (e) {
  console.error(`[watching] 인증서 파일을 읽을 수 없습니다: ${e.message}`);
}
function callCollector(url, { method = 'GET', headers = {}, body } = {}) {
  if (!CA || !url.startsWith('https:')) return fetch(url, { method, headers, body, signal: AbortSignal.timeout(10000) });
  return new Promise((resolve, reject) => {
    const req = require('node:https').request(url, { method, headers, ca: CA, timeout: 10000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => text }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

// key: 수집 서버의 프로젝트 키. 수집 서버와 다른 서버에서 보낼 때 필요하다.
function createTracer({ agent, collector = 'http://127.0.0.1:7700', key = '' }) {
  const active = new Map(); // 진행 중인 트랜잭션
  let finished = []; // 아직 보내지 않은 종료 트랜잭션

  // HTTP 요청 하나를 트랜잭션으로 감싼다.
  // rum: 브라우저 에이전트가 요청에 실어 보낸 번호(x-watching-rum 헤더). 있으면 브라우저 화면과 이어 볼 수 있다.
  async function transaction(service, handler, rum) {
    const tx = {
      rum: rum ? String(rum).slice(0, 32) : undefined,
      id: crypto.randomBytes(6).toString('hex'),
      service,
      start: Date.now(),
      steps: [],
      current: null,
      sqlTime: 0,
      sqlCount: 0,
      apiTime: 0,
    };
    active.set(tx.id, tx);
    let error = null;
    try {
      return await als.run(tx, handler);
    } catch (e) {
      error = e.message || String(e);
      throw e;
    } finally {
      active.delete(tx.id);
      const end = Date.now();
      finished.push({
        id: tx.id,
        rum: tx.rum,
        service: tx.service,
        start: tx.start,
        end,
        elapsed: end - tx.start,
        error,
        sqlTime: tx.sqlTime,
        sqlCount: tx.sqlCount,
        apiTime: tx.apiTime,
        steps: tx.steps,
      });
    }
  }

  // 트랜잭션 안의 한 구간. type: 'method' | 'sql' | 'api'
  async function step(type, name, target, fn) {
    const tx = als.getStore();
    if (!tx) return fn();
    const rec = { t: type, name, target, off: Date.now() - tx.start, el: 0, err: null };
    tx.steps.push(rec);
    const outer = tx.current;
    tx.current = rec;
    const t0 = Date.now();
    try {
      return await fn(rec); // 구간 기록을 넘겨 행 수 같은 부가 정보를 적을 수 있게 한다
    } catch (e) {
      rec.err = e.message || String(e);
      if (e && e.stack) rec.stack = String(e.stack).slice(0, 3000); // 어디서 난 예외인지
      throw e;
    } finally {
      rec.el = Date.now() - t0;
      if (type === 'sql') {
        tx.sqlTime += rec.el;
        tx.sqlCount++;
      } else if (type === 'api') {
        tx.apiTime += rec.el;
      }
      tx.current = outer;
    }
  }

  setInterval(() => {
    const now = Date.now();
    const batch = finished;
    finished = [];
    const payload = {
      type: 'app',
      agent,
      host: os.hostname(), // 어느 서버에서 돌고 있는지 (서버 화면과 연결하는 데 쓴다)
      tx: batch,
      active: [...active.values()].map((t) => ({
        id: t.id,
        service: t.service,
        elapsed: now - t.start,
        step: t.current ? `${t.current.t}: ${t.current.name}` : '',
      })),
    };
    callCollector(`${collector}/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-watching-key': key },
      body: JSON.stringify(payload),
    }).catch(() => {});
  }, 1000).unref();

  return {
    transaction,
    current: () => als.getStore(), // 지금 흐름이 속한 트랜잭션 (없으면 undefined)
    method: (name, fn) => step('method', name, null, fn),
    sql: (target, query, fn) => step('sql', query, target, fn),
    api: (target, url, fn) => step('api', url, target, fn),
  };
}

module.exports = { createTracer };
