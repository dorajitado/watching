// 시험용 앱: 실제 Redis · MongoDB · RabbitMQ · Kafka 를 부르고, 메시지를 받아 처리한다. 주소는 환경 변수로 받는다.
const http = require('node:http');
const lib = (n) => require(require.resolve(n, { paths: [process.env.MQ_LIBS] }));
const { REDIS = 'localhost:16379', MONGO = 'localhost:17017', RABBIT = 'localhost:15673', KAFKA = 'localhost:19092', RUN = 'r1' } = process.env;
const got = {}; // 받은 메시지: 이름 → 풀어 주는 함수
const wait = (id) => new Promise((ok) => { got[id] = ok; });
const uncaught = []; process.on('unhandledRejection', (e) => uncaught.push(e.message));
(async () => {
  const routes = {};
  const on = (p, f) => { routes[p] = f; };
  const { createClient } = lib('redis');
  const r = createClient({ url: `redis://${REDIS}` }); r.on('error', () => {}); await r.connect();
  await r.set('boot', '1'); // 요청 밖: 남지 않아야 한다
  on('/redis', async () => { await r.set('user:1042:kim@ex.com', 'SECRET-VALUE'); const v = await r.get('user:1042:kim@ex.com'); await r.multi().set('a', '1').incr('cnt').exec(); await r.eval('return 1 --SECRET-SCRIPT', { keys: ['lock:7'], arguments: ['SECRET-ARG'] }); return v; });
  on('/redis-err', async () => { await r.set('str', 'x'); await r.lPush('str', 'SECRET-PUSH'); });
  const Redis = lib('ioredis'); const io = new Redis(Number(REDIS.split(':')[1]), REDIS.split(':')[0]);
  on('/ioredis', async () => { const lazy = new Redis(Number(REDIS.split(':')[1]), REDIS.split(':')[0], { lazyConnect: true }); await lazy.set('sess:Xk3jd82jsKdj9a', 'SECRET'); const p = await io.pipeline().set('p1', 'v').get('p1').exec(); const cb = await new Promise((ok, no) => io.get('p1', (e, v) => (e ? no(e) : ok(v)))); lazy.disconnect(); return [p.length, p[1][1], cb]; });
  const { MongoClient } = lib('mongodb'); const m = new MongoClient(`mongodb://${MONGO}`); await m.connect(); const col = m.db('watchtest').collection('users' + RUN); await col.createIndex({ email: 1 }, { unique: true });
  on('/mongo', async () => { await col.insertOne({ email: 'secret@ex.com', n: 1 }); const d = await col.find({ email: 'secret@ex.com' }).toArray(); return d.length; });
  on('/mongo-dup', async () => { await col.insertOne({ email: 'dup@ex.com' }); await col.insertOne({ email: 'dup@ex.com' }); });
  const amqp = lib('amqplib'); const mq = await amqp.connect(`amqp://guest:guest@${RABBIT}`); const ch = await mq.createChannel(), q = 'jobs-' + RUN; ch.on('error', () => {});
  await ch.assertQueue(q, { autoDelete: true });
  await ch.consume(q, async (msg) => { const b = JSON.parse(msg.content); await r.get('job:' + b.id); ch.ack(msg); got[b.id] && got[b.id](Object.keys(msg.properties.headers)); if (b.bad) throw new Error('작업 실패'); });
  on('/rabbit', async (u) => { const id = 'm' + Date.now(), w = wait(id), headers = { mine: 1 }; const ok = ch.sendToQueue(q, Buffer.from(JSON.stringify({ id, bad: u.searchParams.has('bad'), v: 'SECRET-BODY' })), { headers }); return [ok, await w, Object.keys(headers)]; });
  const { Kafka, logLevel } = lib('kafkajs'); const k = new Kafka({ clientId: 't', brokers: [KAFKA], logLevel: logLevel.NOTHING }), topic = 'orders-' + RUN;
  const admin = k.admin(); await admin.connect(); await admin.createTopics({ topics: [{ topic, numPartitions: 1 }], waitForLeaders: true }); await admin.disconnect();
  const pr = k.producer(); await pr.connect(); const co = k.consumer({ groupId: 'g' + RUN }); await co.connect(); await co.subscribe({ topic, fromBeginning: true });
  await co.run({ eachMessage: async ({ message }) => { const b = JSON.parse(message.value); await r.get('order:' + b.id); got[b.id] && got[b.id](1); } });
  on('/kafka', async () => { const id = 'k' + Date.now(), w = wait(id); const res = await pr.send({ topic, messages: [{ key: 'SECRET-KEY', value: JSON.stringify({ id }) }] }); await w; return res.length; });
  on('/mix', async (u) => { const n = u.searchParams.get('n'); await Promise.all([r.get('mix' + 'abcdefghij'[n]), io.get('iox' + 'abcdefghij'[n]), col.findOne({ n: Number(n) })]); return n; });
  on('/uncaught', async () => uncaught);
  const s = http.createServer(async (req, res) => { const u = new URL(req.url, 'http://x'); try { const out = await routes[u.pathname](u); res.end(JSON.stringify(out === undefined ? null : out)); } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: e.message })); } });
  s.listen(Number(process.env.PORT || 0), '127.0.0.1', () => console.log('READY ' + s.address().port));
})().catch((e) => { console.error('BOOT', e); process.exit(1); });
