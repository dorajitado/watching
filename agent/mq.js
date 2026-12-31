// Redis · MongoDB · RabbitMQ · Kafka 호출을 요청의 구간으로 남긴다. auto.js 가 불러 쓴다.
//   - 보낸 쪽 요청과 메시지를 받아 처리한 쪽이 추적 번호 하나로 이어진다 (메시지 머리글의 traceparent)
//   - 메시지를 받아 처리하는 함수도 요청 한 건으로 남는다: "Kafka 받기 orders"
//   - 값 · 검색 조건 · 메시지 본문은 남기지 않는다. Redis 는 키의 모양만 남긴다 (user:1042 → user:?)
// 지원: redis(4 · 5) · ioredis · mongodb(4 ~ 6) · amqplib · kafkajs. 원래 돌려주던 값 · 예외 · 순서를 바꾸지 않는다.
const { AsyncResource } = require('node:async_hooks');

// 키에 섞인 사용자 정보(번호 · 메일 주소 · 세션 값)를 가린다. 같은 종류의 키끼리 묶이는 효과도 있다
const keyShape = (k) => String(k).slice(0, 400)
  .replace(/[^:/|]*@[^:/|]*/g, '?')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '?')
  .replace(/[^:/|.\-_]{12,}/g, (s) => (/\d/.test(s) || s.length >= 20 ? '?' : s))
  .replace(/[0-9a-f]{8,}/gi, '?')
  .replace(/\d+/g, '?')
  .replace(/\?+/g, '?').slice(0, 80);
const QUIET = new Set(['AUTH', 'HELLO', 'SELECT', 'CLIENT', 'READONLY', 'INFO', 'QUIT', 'ASKING', 'SUBSCRIBE', 'PSUBSCRIBE', 'SSUBSCRIBE', 'UNSUBSCRIBE', 'PUNSUBSCRIBE', 'SUNSUBSCRIBE', 'MONITOR']);
const NOKEY = new Set(['SCAN', 'ECHO', 'XREAD', 'XREADGROUP', 'WAIT', 'SCRIPT', 'FUNCTION', 'CONFIG', 'ACL', 'PING', 'COMMAND', 'CLUSTER', 'LATENCY', 'SLOWLOG', 'DEBUG', 'MODULE']);
const EVAL = /^(EVAL|EVALSHA|EVAL_RO|EVALSHA_RO|FCALL|FCALL_RO)$/;
// 명령과 인자 → 'Redis GET user:?'. 남기지 않을 명령이면 ''
function redisName(cmd, args) {
  const c = String(cmd).toUpperCase().slice(0, 40);
  if (QUIET.has(c)) return '';
  if (EVAL.test(c)) return `Redis ${c}${Number(args[1]) > 0 && args[2] != null ? ' ' + keyShape(args[2]) : ''}`; // 첫 인자는 스크립트라 남기지 않는다
  if (NOKEY.has(c)) return `Redis ${c}`;
  const k = Array.isArray(args[0]) ? args[0][0] : args[0];
  return typeof k === 'string' || typeof k === 'number' || Buffer.isBuffer(k) ? `Redis ${c} ${keyShape(k)}` : `Redis ${c}`;
}

module.exports = function messaging(tracer) {
  // 부르는 순간 끝나는 호출(되돌려줄 약속이 없는 것)을 구간으로 남긴다. 돌려주는 값과 예외는 그대로다
  function now(kind, target, name, call) {
    let out, bad, failed = false;
    tracer.api(target, name, (rec) => { rec.kind = kind; try { out = call(rec); } catch (e) { bad = e; failed = true; throw e; } }).catch(() => {});
    if (failed) throw bad;
    return out;
  }
  const later = (kind, target, name, call) => tracer.api(target, name, (rec) => { rec.kind = kind; return call(rec); });
  // 받은 메시지 하나를 요청 한 건으로. 처리 함수가 약속을 돌려주면 끝날 때까지 잰다
  function receive(service, parent, call) {
    let out, bad, failed = false;
    const p = tracer.transaction(service, () => { try { out = call(); } catch (e) { bad = e; failed = true; throw e; } return out && typeof out.then === 'function' ? out : undefined; }, undefined, parent == null ? undefined : String(parent));
    if (!failed && out && typeof out.then === 'function') return p.then(() => out); // 실패하면 원래처럼 실패한 약속이 돌아간다
    p.catch(() => {});
    if (failed) throw bad;
    return out;
  }
  const wrap = (o, k, make) => { if (o && typeof o[k] === 'function' && !o[k].watching) { const f = make(o[k]); f.watching = true; o[k] = f; } };

  // ---------- redis (node-redis 4 · 5) ----------
  // 명령은 모두 명령 줄(queue)을 지나간다. 줄은 어느 서버로 가는지 모르므로 클라이언트를 만들 때 짝지어 둔다.
  const addr = new WeakMap();
  let lastQueue = null, mute = 0;
  const where = (o) => {
    const s = (o && o.socket) || {};
    if (s.path) return String(s.path);
    if (!s.host && o && o.url) { try { const u = new URL(o.url); return `${u.hostname || 'localhost'}:${u.port || 6379}`; } catch { /* 아래로 */ } }
    return `${s.host || 'localhost'}:${s.port || 6379}`;
  };
  function redisQueue(ex) {
    const Queue = ex.default;
    if (typeof Queue !== 'function' || !Queue.prototype || Queue.watching) return;
    wrap(Queue.prototype, 'addCommand', (add) => function (args) {
      if (mute || !tracer.current() || !Array.isArray(args)) return add.apply(this, arguments);
      const name = redisName(args[0], args.slice(1, 5));
      return name ? later('redis', addr.get(this) || 'redis', name, () => add.apply(this, arguments)) : add.apply(this, arguments);
    });
    ex.default = class extends Queue { constructor(...a) { super(...a); lastQueue = this; } };
    ex.default.watching = true;
  }
  function redisClient(ex) {
    const Client = ex.default;
    if (typeof Client !== 'function' || !Client.prototype) return;
    const made = (make) => function (...a) {
      lastQueue = null;
      const c = make.apply(this, a);
      try { if (lastQueue && c) addr.set(lastQueue, where(c.options || a[0])); } catch { /* 주소만 모른다 */ }
      return c;
    };
    wrap(Client, 'create', made);
    wrap(Client.prototype, 'duplicate', made);
    // 여러 명령을 한 번에 보내는 것은 한 줄로
    const many = (label) => (run) => function (cmds, db, chain) {
      if (!tracer.current() || !Array.isArray(cmds)) return run.apply(this, arguments);
      const n = cmds.filter((c) => !(c && c.args && /^(MULTI|EXEC)$/.test(String(c.args[0])))).length;
      return later('redis', where(this.options), `Redis ${label || (chain || n < cmds.length ? 'MULTI' : 'PIPELINE')} (${n}개)`, () => { mute++; try { return run.apply(this, arguments); } finally { mute--; } });
    };
    wrap(Client.prototype, 'multiExecutor', many(''));
    wrap(Client.prototype, '_executeMulti', many('MULTI'));
    wrap(Client.prototype, '_executePipeline', many('PIPELINE'));
  }

  // ---------- ioredis ----------
  function ioredis(Redis) {
    const seen = new WeakSet(); // 연결되기 전에 부른 명령은 연결된 뒤 같은 길로 다시 온다: 두 번 적지 않는다
    const at = (o) => (o && o.path ? String(o.path) : `${(o && o.host) || 'localhost'}:${(o && o.port) || 6379}`);
    wrap(Redis.prototype, 'sendCommand', (send) => function (command, stream) {
      if (stream || !command || seen.has(command) || !tracer.current()) return send.apply(this, arguments); // stream 이 있으면 묶음(pipeline) 안의 명령
      seen.add(command);
      const name = redisName(command.name, command.args || []);
      return name ? later('redis', at(this.options), name, () => send.apply(this, arguments)) : send.apply(this, arguments);
    });
    const Pipe = Redis.Pipeline || (Redis.default && Redis.default.Pipeline);
    if (Pipe) ioPipe(Pipe);
  }
  function ioPipe(Pipe) {
    const seen = new WeakSet();
    const at = (o) => (o && o.path ? String(o.path) : `${(o && o.host) || 'localhost'}:${(o && o.port) || 6379}`);
    wrap(Pipe.prototype, 'exec', (exec) => function () {
      const q = this._queue || [];
      if (seen.has(this) || !q.length || !tracer.current()) return exec.apply(this, arguments);
      seen.add(this);
      const multi = q[0] && q[0].name === 'multi', n = q.filter((c) => c && c.name !== 'multi' && c.name !== 'exec').length;
      return later('redis', this.isCluster ? 'redis cluster' : at(this.redis && this.redis.options), `Redis ${multi ? 'MULTI' : 'PIPELINE'} (${n}개)`, () => exec.apply(this, arguments));
    });
  }

  // ---------- mongodb ----------
  const MQUIET = new Set(['hello', 'ismaster', 'isMaster', 'ping', 'saslStart', 'saslContinue', 'endSessions', 'killCursors', 'getnonce', 'authenticate', 'buildInfo']);
  const hosts = new WeakMap(); // 연결마다 주소 (앱이 적은 이름 그대로)
  function mongoConn(ex) {
    wrap(ex.Connection.prototype, 'command', (run) => function (ns, cmd, options, cb) {
      const verb = cmd && typeof cmd === 'object' ? Object.keys(cmd)[0] : '';
      if (!verb || MQUIET.has(verb) || !tracer.current()) return run.apply(this, arguments);
      const coll = verb === 'getMore' ? cmd.collection : cmd[verb], db = (ns && ns.db) || cmd.$db || '';
      const name = `MongoDB ${verb} ${db}${typeof coll === 'string' ? '.' + coll : ''}`.trim();
      let target = hosts.get(this);
      if (!target) { const s = this.socket || this[Object.getOwnPropertySymbols(this).find((k) => k.description === 'stream')] || {}; hosts.set(this, target = s._host ? `${s._host}:${s.remotePort || 27017}` : String(this.address || 'mongodb')); }
      // 쓰기 실패는 정상 응답 안에 담겨 온다. 문구에는 값이 들어 있을 수 있어 번호만 적는다
      // (찾기의 응답은 건드리면 그 자리에서 풀리는 특수한 객체라, 쓰기 명령의 응답만 본다)
      const look = (rec, r) => { if (!/^(insert|update|delete)$/.test(verb)) return; try { const o = r && typeof r.toObject === 'function' ? r.toObject() : r, w = o && Array.isArray(o.writeErrors) && o.writeErrors[0]; if (w) rec.err = `MongoDB 쓰기 실패 (코드 ${w.code}${w.code === 11000 ? ' · 중복된 값' : ''})`; } catch { /* 모르는 모양 */ } };
      // 6 버전의 네 번째 인자는 콜백이 아니라 응답의 종류(클래스)다. 콜백으로 잘못 감싸면 앱의 조회가 실패한다
      if (typeof cb !== 'function' || typeof cb.make === 'function') return later('mongodb', target, name, async (rec) => { const r = await run.apply(this, arguments); look(rec, r); return r; });
      const args = [...arguments], back = AsyncResource.bind(cb);
      let sync = true, bad, failed = false;
      later('mongodb', target, name, (rec) => new Promise((ok, no) => {
        args[3] = (e, r) => { look(rec, r); if (e) no(e); else ok(); back(e, r); };
        try { run.apply(this, args); } catch (e) { bad = e; failed = sync; no(e); }
      })).catch(() => {});
      sync = false;
      if (failed) throw bad;
    });
  }
  // 4 · 5 버전은 연결을 기다리는 동안 다른 요청의 흐름에서 이어지므로, 부른 요청으로 되돌려 놓는다
  const mongoPool = (ex) => wrap(ex.ConnectionPool.prototype, 'checkOut', (out) => function (cb, ...rest) { return typeof cb === 'function' ? out.call(this, AsyncResource.bind(cb), ...rest) : out.call(this, cb, ...rest); });

  // ---------- RabbitMQ (amqplib) ----------
  // 서버가 지어 준 이름은 접속할 때마다 달라 기능이 끝없이 늘어난다: 뒤쪽을 뗀다 (Java · Python 에이전트와 같다)
  const queueName = (q) => (typeof q !== 'string' ? '' : q.startsWith('amq.gen-') ? 'amq.gen-?' : q.startsWith('amq.rabbitmq.reply-to') ? 'amq.rabbitmq.reply-to' : q);
  function amqp(ex) {
    const P = ex.Channel && ex.Channel.prototype;
    if (!P) return;
    const at = (ch) => { const s = (ch.connection && ch.connection.stream) || {}; return `${s._host || s.servername || s.remoteAddress || 'rabbitmq'}:${s.remotePort || 5672}`; };
    wrap(P, 'publish', (pub) => function (exchange, key, content, options, ...rest) {
      if (!tracer.current()) return pub.apply(this, arguments);
      return now('rabbitmq', at(this), `RabbitMQ 보내기 ${exchange ? `${exchange}${key ? '/' + queueName(key) : ''}` : queueName(key)}`.slice(0, 200), (rec) => {
        const h = (options && options.headers) || {};
        return pub.call(this, exchange, key, content, h.traceparent ? options : { ...options, headers: { ...h, traceparent: tracer.traceHeader(rec) } }, ...rest);
      });
    });
    wrap(P, 'consume', (consume) => function (queue, cb, ...rest) {
      if (typeof cb !== 'function') return consume.apply(this, arguments);
      return consume.call(this, queue, function (msg) {
        if (!msg) return cb.apply(this, arguments); // 받기가 취소되었다는 알림
        const h = (msg.properties && msg.properties.headers) || {};
        return receive(`RabbitMQ 받기 ${queueName(queue) || (msg.fields && msg.fields.exchange) || ''}`.slice(0, 200), h.traceparent, () => cb.apply(this, arguments));
      }, ...rest);
    });
  }

  // ---------- Kafka (kafkajs) ----------
  function kafka(ex) {
    const Kafka = ex.Kafka, brokers = new WeakMap();
    if (typeof Kafka !== 'function' || Kafka.watching) return;
    const parentOf = (m) => { const h = m && m.headers && m.headers.traceparent; return h == null ? undefined : String(Array.isArray(h) ? h[0] : h); };
    const sender = (p, at) => {
      const put = (list, rec) => (Array.isArray(list) ? list.map((m) => (m && !(m.headers && m.headers.traceparent) ? { ...m, headers: { ...m.headers, traceparent: tracer.traceHeader(rec) } } : m)) : list);
      wrap(p, 'send', (send) => function (o) { return !tracer.current() || !o ? send.apply(this, arguments) : later('kafka', at, `Kafka 보내기 ${o.topic}`, (rec) => send.call(this, { ...o, messages: put(o.messages, rec) })); });
      wrap(p, 'sendBatch', (send) => function (o) {
        if (!tracer.current() || !o || !Array.isArray(o.topicMessages)) return send.apply(this, arguments);
        const topics = [...new Set(o.topicMessages.map((t) => t && t.topic))];
        return later('kafka', at, `Kafka 보내기 ${topics.join(', ')}`.slice(0, 200), (rec) => send.call(this, { ...o, topicMessages: o.topicMessages.map((t) => (t ? { ...t, messages: put(t.messages, rec) } : t)) }));
      });
      wrap(p, 'transaction', (begin) => async function () { return sender(await begin.apply(this, arguments), at); });
      return p;
    };
    wrap(Kafka.prototype, 'producer', (make) => function () { return sender(make.apply(this, arguments), brokers.get(this) || 'kafka'); });
    wrap(Kafka.prototype, 'consumer', (make) => function () {
      const c = make.apply(this, arguments);
      wrap(c, 'run', (run) => function (o) {
        const w = { ...o };
        if (typeof w.eachMessage === 'function') { const f = w.eachMessage; w.eachMessage = function (m) { return receive(`Kafka 받기 ${m.topic}`, parentOf(m.message), () => f.apply(this, arguments)); }; }
        if (typeof w.eachBatch === 'function') { const f = w.eachBatch; w.eachBatch = function (b) { return receive(`Kafka 받기 ${b.batch.topic}`, parentOf((b.batch.messages || []).find(parentOf)), () => f.apply(this, arguments)); }; }
        return run.call(this, w);
      });
      return c;
    });
    ex.Kafka = class extends Kafka { constructor(o) { super(o); const b = o && Array.isArray(o.brokers) && o.brokers[0]; if (b) brokers.set(this, String(b)); } };
    ex.Kafka.watching = true;
  }

  // 애플리케이션이 라이브러리를 불러오는 순간마다 불린다. 이름만 보고 빨리 지나간다
  const done = new Set();
  const once = (k, f) => { if (done.has(k)) return; done.add(k); try { f(); } catch (e) { console.error(`[watching] ${k} 연결 실패: ${e.message}`); } };
  const IN = (parent, re) => !!(parent && parent.filename && re.test(parent.filename));
  const REDIS = /[\\/]@(?:node-)?redis[\\/]client[\\/]/, MONGO = /[\\/]mongodb[\\/]lib[\\/]/, AMQP = /[\\/]amqplib[\\/]/, IOR = /[\\/]ioredis[\\/]/;
  return function onLoad(request, parent, ex) {
    const tail = request.slice(-16);
    if (tail.endsWith('commands-queue')) { if (IN(parent, REDIS) && ex.default) redisQueue(ex); }
    else if (tail.endsWith('/client')) { if (IN(parent, REDIS) && ex.default && ex.default.create) redisClient(ex); }
    else if (tail.endsWith('/connection')) { if (IN(parent, MONGO) && ex.Connection) mongoConn(ex); }
    else if (tail.endsWith('connection_pool')) { if (IN(parent, MONGO) && ex.ConnectionPool) mongoPool(ex); }
    else if (tail.endsWith('_model')) { if (IN(parent, AMQP) && ex.Channel) amqp(ex); }
    else if (tail.endsWith('/Pipeline') || tail.endsWith('/pipeline')) { if (IN(parent, IOR) && ex.default) ioPipe(ex.default); }
    else if (tail.endsWith('/Redis') || tail.endsWith('/redis')) { if (IN(parent, IOR) && ex.default && ex.default.prototype) ioredis(ex.default); }
    else if (request === 'kafkajs' || /[\\/]node_modules[\\/]kafkajs[\\/]index\.js$/.test(request)) once('kafkajs', () => kafka(ex));
  };
};
module.exports.keyShape = keyShape;
module.exports.redisName = redisName;
