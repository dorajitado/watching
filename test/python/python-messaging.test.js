// Python 에이전트: Redis · MongoDB · RabbitMQ · Kafka · Celery 를 실제 라이브러리와 실제 제품으로 확인한다.
// 라이브러리와 제품은 저장소에 없다. 있는 것만 돌고, 없는 것은 건너뛴다:
//   WATCHING_TEST_PY   라이브러리를 받아 둔 파이썬 (redis pymongo pika kafka-python confluent-kafka celery fastapi uvicorn). 없으면 test/lib-python 을 본다
//   제품의 자리         WATCHING_TEST_REDIS=localhost:16379 · _RABBIT=localhost:15673 (guest/guest) · _MONGO=localhost:17017 · _KAFKA=localhost:19092
// 쓰는 큐 · 토픽 · 키 · DB 는 실행할 때마다 새 이름이고 끝나면 지운다. 앱은 시험 하나에 하나씩, 몇 초만 띄운다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, until, sleep, fakeCollector, freePort } = require('../helper');

const PY = [process.env.WATCHING_TEST_PY, path.join(__dirname, '..', 'lib-python', 'Scripts', 'python.exe'), path.join(__dirname, '..', 'lib-python', 'bin', 'python')].find((p) => p && fs.existsSync(p));
const AT = { redis: process.env.WATCHING_TEST_REDIS || 'localhost:16379', rabbit: process.env.WATCHING_TEST_RABBIT || 'localhost:15673', mongo: process.env.WATCHING_TEST_MONGO || 'localhost:17017', kafka: process.env.WATCHING_TEST_KAFKA || 'localhost:19092' };
const RUN = 'wt' + Array.from(crypto.randomBytes(6), (b) => String.fromCharCode(103 + (b % 18))).join(''); // 16진수로 보이지 않는 글자만 (이름이 가려지지 않게)
const has = (mod) => !!PY && spawnSync(PY, ['-c', 'import ' + mod]).status === 0;
const reach = (at) => new Promise((ok) => { const [h, p] = at.split(':'); const s = net.connect({ host: h, port: Number(p), family: h === 'localhost' ? 4 : 0 }); const end = (v) => { s.destroy(); ok(v); }; s.once('connect', () => end(true)); s.once('error', () => end(false)); s.setTimeout(2000, () => end(false)); });
const libs = {}, up = {};
const missing = (t, mods, products) => {
  const no = [...mods.filter((m) => (libs[m] ??= has(m)) === false).map((m) => m + ' 라이브러리'), ...products.filter((p) => !up[p]).map((p) => p + ' ' + AT[p])];
  if (no.length) t.skip('없습니다: ' + no.join(', '));
  return no.length > 0;
};

// 인자로 받은 제품의 라이브러리만 불러오는 작은 서버
const HEAD = String.raw`
import json, os, socket, sys, threading, time
real = socket.getaddrinfo  # localhost 가 IPv6 로 먼저 풀리는 PC 에서 도커(IPv4)를 찾느라 몇 초씩 걸리지 않게
socket.getaddrinfo = lambda host, port, family=0, *a, **k: real(host, port, socket.AF_INET if host == 'localhost' else family, *a, **k)
PORT, WHAT, RUN = int(sys.argv[1]), sys.argv[2].split(','), os.environ['RUN']
AT = json.loads(os.environ['AT'])
at = lambda n: (AT[n].split(':')[0], int(AT[n].split(':')[1]))
seen = []
`;
const APP = HEAD + String.raw`
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
import sqlite3


def handled(body):  # 메시지를 받아 하는 일
    sqlite3.connect(':memory:').execute("SELECT 'secret'").fetchall()
    seen.append(body.decode())


class Routes:
    def seen(q):
        return seen


if 'redis' in WHAT:
    import redis
    R = redis.Redis(*at('redis'))

    class RedisRoutes(Routes):
        def redis(q):
            k = RUN + ':1042:kim.lee@ex.com'
            R.set(k, 'secret-value')
            out = R.get(k).decode()
            R.execute_command('SET %s secret-inline' % k)
            R.eval("return 'secret-script'", 1, k, 'secret-arg')
            R.echo('secret-echo')
            R.info()
            R.delete(k)
            return out

        def pipe(q):
            with R.pipeline(transaction=False) as p:
                for i in range(12):
                    p.set('%s:%d' % (RUN, i), 'secret', ex=20)
                a = len(p.execute())
            with R.pipeline() as p:
                p.set(RUN + ':1', 'secret', ex=20).get(RUN + ':1').delete(RUN + ':1')
                b = len(p.execute())
            return [a, b, R.pipeline().execute()]

        def fail(q):
            R.set(RUN + ':1', 'x', ex=20)
            try:
                R.lpush(RUN + ':1', 'secret')
            except redis.ResponseError as e:
                seen.append(str(e)[:9])
            p = R.pipeline()
            p.lpush(RUN + ':1', 'secret-pipe', 'z')
            p.execute()

        def slow(q):
            name = q['n'][0]
            for i in range(3):
                R.blpop('%s:%s' % (RUN, name), timeout=0.1)
            return name
    Routes = RedisRoutes

if 'mongo' in WHAT:
    import pymongo
    M = pymongo.MongoClient(*at('mongo'))
    DB = M[RUN]

    class MongoRoutes(Routes):
        def mongo(q):
            c = DB.users
            c.insert_one({'_id': 1, 'email': 'secret@x.com'})
            c.insert_many([{'v': 'secret'} for i in range(150)])
            n = len(list(c.find({'v': 'secret'})))
            c.update_one({'_id': 1}, {'$set': {'email': 'secret2'}})
            c.delete_one({'_id': 1})
            M.admin.command('ping')
            return n

        def dup(q):
            DB.dup.insert_one({'_id': 'secret-id'})
            try:
                list(DB.dup.find({'$secretop': 'secret'}))
            except pymongo.errors.OperationFailure as e:
                seen.append(e.code)
            DB.dup.insert_one({'_id': 'secret-id'})

        def down(q):
            try:
                pymongo.MongoClient('127.0.0.1', 9, serverSelectionTimeoutMS=300).x.y.find_one()
            except pymongo.errors.ServerSelectionTimeoutError:
                return 'handled'
    Routes = MongoRoutes

if 'rabbit' in WHAT:
    import pika
    PARAMS = pika.ConnectionParameters(*at('rabbit'))
    CB, GEN = RUN + '-cb', RUN + '-gen'

    def on(ch, method, properties, body):
        if body == b'boom':
            raise ValueError('cb-boom')
        handled(body)

    def by_callback(ch):
        ch.basic_consume(CB, on, auto_ack=True)
        ch.start_consuming()

    def by_loop(ch):
        for method, properties, body in ch.consume(GEN, auto_ack=True):
            if body == b'boom':
                raise ValueError('gen-boom')
            handled(body)

    def receiver(queue, work):
        while True:
            ch = pika.BlockingConnection(PARAMS).channel()
            ch.queue_declare(queue, auto_delete=False)
            seen.append('ready')
            try:
                work(ch)
            except ValueError as e:
                seen.append(str(e))
            ch.connection.close()

    for a in ((CB, by_callback), (GEN, by_loop)):
        threading.Thread(target=receiver, args=a, daemon=True).start()

    class RabbitRoutes(Routes):
        def rabbit(q):
            with pika.BlockingConnection(PARAMS) as con:
                ch = con.channel()
                body = b'boom' if q else b'secret-body'
                ch.basic_publish('', CB, body)
                mine = pika.BasicProperties(headers={'mine': '1'})
                ch.confirm_delivery()
                ch.basic_publish(exchange='', routing_key=GEN, body=body, properties=mine)
                try:
                    ch.basic_publish('amq.direct', RUN, b'secret', mandatory=True)
                except pika.exceptions.UnroutableError:
                    return mine.headers
    Routes = RabbitRoutes

if 'kafka' in WHAT:
    import kafka
    P = kafka.KafkaProducer(bootstrap_servers=AT['kafka'])
    P.send(RUN, b'first').get(20)

    def by_for():
        for m in c:
            if m.value == b'boom':
                raise ValueError('kafka-boom')
            if m.value != b'first':
                handled(m.value)

    def kafka_receiver():
        while True:
            try:
                by_for()
            except ValueError as e:
                seen.append(str(e))
    c = kafka.KafkaConsumer(RUN, bootstrap_servers=AT['kafka'], auto_offset_reset='earliest', group_id=None)
    threading.Thread(target=kafka_receiver, daemon=True).start()

    class KafkaRoutes(Routes):
        def kafka(q):
            mine = [('mine', b'1')]
            r = P.send(RUN, b'boom' if q else b'secret-body', headers=mine).get(10)
            return [r.topic, len(mine)]
    Routes = KafkaRoutes

if 'confluent' in WHAT:
    import confluent_kafka
    CONF = {'bootstrap.servers': AT['kafka'], 'broker.address.family': 'v4'}
    C = confluent_kafka.Producer(CONF)
    TOPIC = RUN + '-c'

    class ConfluentRoutes(Routes):
        def confluent(q):
            told, mine = [], {'mine': b'1'}
            C.produce(TOPIC, b'secret', headers=mine, on_delivery=lambda e, m: told.append([e, m.topic()]))
            C.flush(10)
            c = confluent_kafka.Consumer(dict(CONF, **{'group.id': RUN, 'auto.offset.reset': 'earliest'}))
            c.subscribe([TOPIC])
            m, end = None, time.time() + 15
            while m is None and time.time() < end:
                m = c.poll(1)
            c.close()
            return [told, len(mine), {k: v.decode() for k, v in m.headers()}]
    Routes = ConfluentRoutes


class H(BaseHTTPRequestHandler):
    def do_GET(self):
        u = urlsplit(self.path)
        try:
            b, code = json.dumps(getattr(Routes, u.path[1:])(parse_qs(u.query))).encode(), 200
        except Exception as e:
            self.send_response(500)
            self.end_headers()
            self.wfile.write(type(e).__name__.encode())
            raise
        self.send_response(code)
        self.end_headers()
        self.wfile.write(b)

    def log_message(self, *a):
        pass


s = ThreadingHTTPServer(('127.0.0.1', PORT), H)
print('READY', flush=True)
s.serve_forever()
`;
const ASYNC = HEAD + String.raw`
import asyncio
import pymongo
import redis.asyncio
import uvicorn
from fastapi import FastAPI
app = FastAPI()
R = None
M = {}


async def part(name):
    if not M:
        M['c'] = pymongo.AsyncMongoClient(*at('mongo'))
    await R.blpop('%s:%s' % (RUN, name), timeout=0.2)
    await M['c'][RUN][name].find_one({'v': 'secret'})
    return name


@app.get('/together')
async def together():
    out = await asyncio.gather(part('x'), part('y'), part('z'))
    async with R.pipeline(transaction=False) as p:
        p.set(RUN + ':1', 'secret', ex=20).set(RUN + ':2', 'secret', ex=20)
        return out + [len(await p.execute())]


@app.get('/one/{name}')
async def one(name):
    return await part(name)


@app.get('/cancel')
async def cancel():
    try:
        await asyncio.wait_for(R.blpop(RUN + ':never', timeout=5), 0.2)
    except asyncio.TimeoutError:
        await R.get(RUN + ':after')
        return 'cancelled'


async def main():
    global R  # Python 3.9 까지는 이벤트 루프 안에서 만들어야 한다
    R = redis.asyncio.Redis(host=at('redis')[0], port=at('redis')[1])
    server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', port=PORT, log_level='warning'))
    task = asyncio.create_task(server.serve())
    while not server.started:
        await asyncio.sleep(0.05)
    print('READY', flush=True)
    await task
asyncio.run(main())
`;
const CELERY = HEAD + String.raw`
import celery
q = celery.Celery('shop', broker='amqp://guest:guest@%s//' % AT['rabbit'].replace('localhost', '127.0.0.1'))
q.conf.update(task_default_queue=RUN + '-task', worker_redirect_stdouts=False, task_ignore_result=True, worker_enable_remote_control=False)


@q.task(name='shop.pay')
def pay(card):
    seen.append('pay')
    if card == 'secret-bad':
        raise ValueError('pay-boom')
    pay.delay('secret-bad')


from flask import Flask
app = Flask('shop')


@app.get('/order')
def order():
    pay.delay('secret-card')
    return 'ok'


@app.get('/seen')
def all_seen():
    return json.dumps(seen)


w = q.Worker(pool='solo', queues=[RUN + '-task'], loglevel='CRITICAL', without_gossip=True, without_mingle=True, without_heartbeat=True, quiet=True)
threading.Thread(target=w.start, daemon=True).start()
from werkzeug.serving import make_server
s = make_server('127.0.0.1', PORT, app, threaded=True)
print('READY', flush=True)
s.serve_forever()
`;
// 앱이 켜져 있을 때 지우면 받는 쪽이 큐와 토픽을 다시 만든다. 그래서 다 끈 뒤에 지운다
const CLEAN = HEAD + String.raw`
def rabbit():
    from kombu import Connection
    with Connection('amqp://guest:guest@%s//' % AT['rabbit'].replace('localhost', '127.0.0.1')) as c:
        for n in ('-cb', '-gen', '-task'):
            c.channel().queue_delete(RUN + n)
        c.channel().exchange_delete(RUN + '-task')


def rabbit_pika():
    import pika
    with pika.BlockingConnection(pika.ConnectionParameters(*at('rabbit'))) as c:
        for n in ('-cb', '-gen'):
            c.channel().queue_delete(RUN + n)


def mongo():
    import pymongo
    pymongo.MongoClient(*at('mongo')).drop_database(RUN)


def topics():
    import kafka
    a = kafka.KafkaAdminClient(bootstrap_servers=AT['kafka'])
    a.delete_topics([t for t in a.list_topics() if t in (RUN, RUN + '-c')])


def topics_confluent():
    from confluent_kafka.admin import AdminClient
    a = AdminClient({'bootstrap.servers': AT['kafka'], 'broker.address.family': 'v4'})
    for f in a.delete_topics([t for t in a.list_topics(timeout=5).topics if t in (RUN, RUN + '-c')] or [RUN]).values():
        f.exception(10)


for name, ways in (('rabbit', (rabbit, rabbit_pika)), ('mongo', (mongo,)), ('kafka', (topics, topics_confluent))):
    for way in ways if name in WHAT else ():
        try:
            way()
            break
        except ImportError:
            pass
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-pymq-'));
before(async () => {
  for (const [n, code] of [['app.py', APP], ['aio.py', ASYNC], ['task.py', CELERY], ['clean.py', CLEAN]]) fs.writeFileSync(path.join(dir, n), code);
  for (const p of Object.keys(AT)) up[p] = await reach(AT[p]);
});
after(() => {
  const used = Object.keys(up).filter((p) => up[p]).join(',');
  const r = PY && used ? spawnSync(PY, [path.join(dir, 'clean.py'), '0', used], { encoding: 'utf8', timeout: 30000, env: { ...process.env, RUN, AT: JSON.stringify(AT), PYTHONIOENCODING: 'utf-8', PYTHONWARNINGS: 'ignore' } }) : { status: 0 };
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, '만든 큐 · 토픽 · DB 를 지우지 못했습니다: ' + r.stderr);
});

// 앱을 띄워 fn 을 부르고, 끝나면 바로 끈다
async function using(file, what, fn) {
  const fake = await fakeCollector(), port = await freePort();
  const child = spawn(PY, [path.join(dir, file), String(port), what], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, RUN, AT: JSON.stringify(AT), PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1', PYTHONWARNINGS: 'ignore', WATCHING_URL: fake.url, WATCHING_APP: 'py-mq', WATCHING_PROFILE: '0', WATCHING_LOGS: '0', WATCHING_DEBUG: '1', PYTHONPATH: path.join(ROOT, 'agent', 'python', 'auto') } });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const c = {
    port, log: () => log,
    get: async (p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return { status: r.status, body: await r.text() }; },
    txs: () => fake.got.flatMap((m) => m.tx || []),
    find: async (test, n = 1) => {
      const ok = await until(() => { const l = c.txs().filter(test); return l.length >= n && l; }, 10000);
      assert.ok(ok, '기록이 오지 않았습니다. 온 것: ' + c.txs().map((t) => t.service) + '\n' + log.slice(-1500));
      return ok;
    },
    hit: async (p, service) => { const r = await c.get(p); return { ...r, tx: (await c.find((t) => t.service === (service || 'GET ' + p.split('?')[0])))[0] }; },
    seen: (word, n = 1) => until(async () => JSON.parse((await c.get('/seen')).body).filter((s) => s === word).length >= n, 15000, 250),
  };
  try {
    assert.ok(await until(() => log.includes('READY') || child.exitCode != null, 30000) && child.exitCode == null, '앱이 뜨지 않았습니다: ' + log);
    await fn(c);
    assert.ok(!/계측하지 못했습니다/.test(log), log);
    assert.ok(!JSON.stringify(c.txs()).includes('secret'), '값이 새어 나갔습니다: ' + JSON.stringify(c.txs()).match(/.{80}secret.{40}/g));
  } finally {
    if (child.exitCode == null) await new Promise((r) => { child.once('exit', r); child.kill(); });
    await fake.close();
  }
}
const calls = (tx) => tx.steps.filter((s) => s.t === 'api');
const names = (tx) => calls(tx).map((s) => s.name);
const nth = (tx, s) => tx.id + tx.steps.indexOf(s).toString(16).padStart(4, '0');

test('Redis: 명령과 키의 모양만 남기고, 묶음은 한 줄로, 동시에 온 요청끼리 섞이지 않는다', async (t) => {
  if (missing(t, ['redis'], ['redis'])) return;
  await using('app.py', 'redis', async (c) => {
    const r = await c.hit('/redis');
    assert.equal(r.body, '"secret-value"', '앱이 받는 값은 그대로다');
    assert.deepEqual(names(r.tx), ['SET', 'GET', 'SET', 'EVAL'].map((n) => `Redis ${n} ${RUN}:?:?`).concat('Redis ECHO', `Redis DEL ${RUN}:?:?`));
    for (const s of calls(r.tx)) { assert.equal(s.kind, 'redis'); assert.equal(s.target, AT.redis); assert.equal(s.err, null); assert.ok(s.el > 0); }
    assert.equal(r.tx.apiCount, 6);
    const p = await c.hit('/pipe');
    assert.equal(p.body, '[12, 3, []]');
    assert.deepEqual(names(p.tx), ['Redis PIPELINE (12개)', 'Redis MULTI (3개)']);
    const f = await c.hit('/fail');
    assert.equal(f.status, 500);
    assert.equal(f.body, 'ResponseError');
    assert.match(calls(f.tx)[1].err, /^ResponseError: WRONGTYPE/);
    assert.match(calls(f.tx)[2].err, /^ResponseError: Command # 1 of pipeline caused error: /);
    assert.match(f.tx.error, /^ResponseError: Command # 1 of pipeline/);
    await Promise.all(['x', 'y', 'z', 'w'].map((n) => c.get('/slow?n=' + n)));
    const l = await c.find((x) => x.service === 'GET /slow', 4);
    assert.deepEqual(l.map((x) => [...new Set(names(x))].join()).sort(), ['w', 'x', 'y', 'z'].map((n) => `Redis BLPOP ${RUN}:${n}`));
    for (const x of l) { assert.equal(calls(x).length, 3); assert.ok(x.apiTime >= 250, String(x.apiTime)); }
  });
});

test('MongoDB: 명령과 컬렉션만 남기고, 쓰기 실패 · 명령 실패 · 접속 실패를 구분한다', async (t) => {
  if (missing(t, ['pymongo'], ['mongo'])) return;
  await using('app.py', 'mongo', async (c) => {
    const m = await c.hit('/mongo');
    assert.equal(m.body, '150');
    assert.deepEqual(names(m.tx), ['insert', 'insert', 'find', 'getMore', 'update', 'delete'].map((n) => `MongoDB ${n} ${RUN}.users`));
    for (const s of calls(m.tx)) { assert.equal(s.kind, 'mongodb'); assert.equal(s.target, AT.mongo); assert.equal(s.err, null); assert.ok(s.el > 0); }
    const d = await c.hit('/dup');
    assert.equal(d.status, 500);
    assert.equal(d.body, 'DuplicateKeyError');
    assert.deepEqual(calls(d.tx).map((s) => s.err), [null, 'OperationFailure: MongoDB 오류 (코드 2 · BadValue)', 'MongoDB 쓰기 실패 (코드 11000 · 중복된 값)']);
    assert.equal(d.tx.error, 'DuplicateKeyError: MongoDB 쓰기 실패 (코드 11000 · 중복된 값)');
    const x = await c.hit('/down');
    assert.equal(x.body, '"handled"');
    assert.deepEqual(names(x.tx), ['MongoDB 접속']);
    assert.equal(calls(x.tx)[0].target, '127.0.0.1:9');
    assert.match(calls(x.tx)[0].err, /^ServerSelectionTimeoutError/);
    assert.ok(calls(x.tx)[0].el >= 280, String(calls(x.tx)[0].el));
  });
});

test('비동기 Redis · MongoDB: 동시에 부른 것도 빠짐없이, 취소된 것도 남긴다', async (t) => {
  if (missing(t, ['redis', 'pymongo', 'fastapi', 'uvicorn'], ['redis', 'mongo'])) return;
  if (spawnSync(PY, ['-c', 'from pymongo import AsyncMongoClient']).status) return t.skip('pymongo 4.9 이상이 필요합니다');
  await using('aio.py', '', async (c) => {
    const a = await c.hit('/together');
    assert.equal(a.body, '["x","y","z",2]');
    assert.deepEqual(names(a.tx).sort(), [...['x', 'y', 'z'].flatMap((n) => [`MongoDB find ${RUN}.${n}`, `Redis BLPOP ${RUN}:${n}`]), 'Redis PIPELINE (2개)'].sort());
    for (const s of calls(a.tx).filter((x) => x.name.includes('BLPOP'))) assert.ok(s.el >= 180, String(s.el));
    await Promise.all(['x', 'y', 'z'].map((n) => c.get('/one/' + n)));
    for (const n of ['x', 'y', 'z']) assert.deepEqual(names((await c.find((x) => x.service === 'GET /one/' + n))[0]), [`Redis BLPOP ${RUN}:${n}`, `MongoDB find ${RUN}.${n}`]);
    const d = await c.hit('/cancel');
    assert.equal(d.body, '"cancelled"');
    assert.deepEqual(names(d.tx), [`Redis BLPOP ${RUN}:never`, `Redis GET ${RUN}:after`], '취소된 뒤의 호출도 계속 남는다');
    assert.match(calls(d.tx)[0].err, /^CancelledError/);
  });
});

test('RabbitMQ(pika): 보낸 요청과 받은 쪽(콜백 · for 문)이 한 추적으로 이어지고, 처리하다 난 예외는 실패로 남는다', async (t) => {
  if (missing(t, ['pika'], ['rabbit'])) return;
  await using('app.py', 'rabbit', async (c) => {
    assert.ok(await c.seen('ready', 2));
    const r = await c.hit('/rabbit');
    assert.equal(r.body, '{"mine": "1"}', '앱이 넘긴 머리글을 고치지 않는다');
    const s = calls(r.tx);
    assert.deepEqual(s.map((x) => x.name), [`RabbitMQ 보내기 ${RUN}-cb`, `RabbitMQ 보내기 ${RUN}-gen`, `RabbitMQ 보내기 amq.direct/${RUN}`]);
    for (const x of s) { assert.equal(x.kind, 'rabbitmq'); assert.equal(x.target, AT.rabbit); }
    assert.match(s[2].err, /^UnroutableError/);
    for (const [i, q] of ['cb', 'gen'].entries()) {
      const [k] = await c.find((x) => x.service === `RabbitMQ 받기 ${RUN}-${q}`);
      assert.equal(k.trace, r.tx.trace);
      assert.equal(k.parent, nth(r.tx, s[i]));
      assert.equal(k.error, null);
      assert.deepEqual(k.steps.filter((x) => x.t === 'sql').map((x) => x.name), ['SELECT ?'], '받아서 한 일이 구간으로 붙는다');
      assert.equal(k.http, undefined);
      assert.equal(k.ip, undefined);
    }
    await c.get('/rabbit?boom=1');
    // for 문으로 받는 것의 예외는 Python 3.12 부터 안다 (함수 흐름을 재야 알 수 있다)
    const flow = spawnSync(PY, ['-c', 'import sys; sys.exit(sys.version_info < (3, 12))']).status === 0;
    assert.ok(await c.seen('gen-boom'));
    for (const q of flow ? ['cb', 'gen'] : ['cb']) {
      const [k] = await c.find((x) => x.service === `RabbitMQ 받기 ${RUN}-${q}` && x.error);
      assert.equal(k.error, `ValueError: ${q}-boom`);
      assert.ok(await c.seen(q + '-boom'), '예외는 앱에도 그대로 간다');
    }
    await c.seen('ready', 4);
  });
});

test('Kafka(kafka-python): 답을 받을 때까지 재고, for 문의 한 바퀴가 요청 한 건이 된다', async (t) => {
  if (missing(t, ['kafka'], ['kafka'])) return;
  await using('app.py', 'kafka', async (c) => {
    const r = await c.hit('/kafka');
    assert.equal(r.body, `["${RUN}", 1]`);
    const [s] = calls(r.tx);
    assert.deepEqual([s.name, s.kind, s.target, s.err], [`Kafka 보내기 ${RUN}`, 'kafka', AT.kafka, null]);
    assert.ok(s.el > 0.5, '보내는 순간이 아니라 답을 받을 때까지: ' + s.el);
    const [k] = await c.find((x) => x.service === `Kafka 받기 ${RUN}` && x.trace === r.tx.trace);
    assert.equal(k.parent, nth(r.tx, s));
    assert.deepEqual(k.steps.filter((x) => x.t === 'sql').map((x) => x.name), ['SELECT ?']);
    assert.equal(k.error, null);
    await c.get('/kafka?boom=1');
    assert.ok(await c.seen('kafka-boom'), '예외는 앱에도 그대로 간다');
    const all = await c.find((x) => x.service === `Kafka 받기 ${RUN}`, 3);
    if (spawnSync(PY, ['-c', 'import sys; sys.exit(sys.version_info < (3, 12))']).status === 0) assert.equal(all.at(-1).error, 'ValueError: kafka-boom');
  });
});

test('Kafka(confluent-kafka): 전달 확인 콜백까지 재고, 추적 번호를 머리글에 싣는다', async (t) => {
  if (missing(t, ['confluent_kafka'], ['kafka'])) return;
  await using('app.py', 'confluent', async (c) => {
    const r = await c.hit('/confluent');
    const [s] = calls(r.tx);
    assert.deepEqual([s.name, s.kind, s.target, s.err], [`Kafka 보내기 ${RUN}-c`, 'kafka', AT.kafka, null]);
    assert.ok(s.el > 0.5, String(s.el));
    assert.deepEqual(JSON.parse(r.body), [[[null, RUN + '-c']], 1, { mine: '1', traceparent: `00-${r.tx.trace}-${nth(r.tx, s)}-01` }]);
  });
});

test('Celery(RabbitMQ): 작업 하나가 요청 한 건이고, 작업이 부른 작업까지 한 추적으로 이어진다', async (t) => {
  if (missing(t, ['celery', 'flask'], ['rabbit'])) return;
  await using('task.py', '', async (c) => {
    const o = await c.hit('/order');
    const [s] = calls(o.tx);
    assert.deepEqual([s.name, s.kind, s.target], [`RabbitMQ 보내기 ${RUN}-task`, 'rabbitmq', AT.rabbit.replace('localhost', '127.0.0.1')]);
    const l = await c.find((x) => x.service === 'RabbitMQ 받기 shop.pay', 2);
    const one = l.find((x) => !x.error), two = l.find((x) => x.error);
    assert.equal(one.parent, nth(o.tx, s));
    assert.equal(two.parent, nth(one, calls(one)[0]));
    assert.equal(two.error, 'ValueError: pay-boom');
    assert.ok([one, two].every((x) => x.trace === o.tx.trace));
  });
});

test('제품이 없어도 되는 것: 키의 모양은 Node.js 에이전트와 같고, 예외 문구에서 값을 뺀다', (t) => {
  const any = PY || ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
  if (!any) return t.skip('파이썬이 없습니다');
  const { keyShape, redisName } = require('../../agent/node/mq.js');
  const keys = ['user:1042', 'user:kim.lee@ex.com:cart', 'sess:9b2f8c1e-1c7a-4b1e-9f3a-0123456789ab', 'token:abcdefghij12', 'plain:abcdefghijkl', 'a'.repeat(25), 'x|deadbeef|1', 'cache/2024-01-02/page_3', '한글:키1', '', 'k'.repeat(9) + ':' + 'ab1_'.repeat(60)];
  const cmds = [['GET', 'user:1'], ['ping'], ['EVAL', 'return 1', 1, 'k:1', 'v'], ['EVALSHA', 'abc', 0, 'v'], ['FCALL', 'f', '1', 'k'], ['SCAN', 0], ['ECHO', 'v'], ['AUTH', 'pw'], ['CLIENT', 'ID'], ['INFO'], ['CONFIG', 'SET', 'requirepass', 'pw'], ['SUBSCRIBE', 'c'], ['MGET', 'a:1', 'b'], ['DBSIZE']];
  const code = `
import sys, json
sys.path.insert(0, sys.argv[1])
import watching_agent as w
keys, cmds = json.loads(sys.argv[2])
E = lambda mod, text: type('Err', (Exception,), {'__module__': mod})(text)
print(json.dumps([[w._key_shape(k) for k in keys], [w._redis_name(c) or '' for c in cmds], w._redis_name(['SET user:1 secret']), w._redis_name([b'MEMORY USAGE', 'k:1']), w._redis_name(['GET', b'user:\\xff1']),
  [w._err_text(E('redis.exceptions', 'Command # 2 (SET a secret) of pipeline caused error: WRONG')), w._err_text(E('redis.exceptions', "unknown command 'X', with args beginning with: 'secret' ")),
   w._err_text(E('mongoengine.errors', 'Tried to save (E11000 dup key: { a: "secret" })')), w._err_text(E('bson.errors', 'cannot encode secret')), w._err_text(ValueError('그대로'))]]))`;
  const r = spawnSync(any, ['-c', code, path.join(ROOT, 'agent', 'python'), JSON.stringify([keys, cmds])], { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(r.status, 0, r.stderr);
  const [k, c, set, mem, raw, errs] = JSON.parse(r.stdout);
  assert.deepEqual(k, keys.map(keyShape));
  assert.deepEqual(c, cmds.map(([a, ...b]) => redisName(a, b)));
  assert.equal(set, 'Redis SET user:?');
  assert.equal(mem, 'Redis MEMORY USAGE');
  assert.equal(raw, 'Redis GET user:\ufffd?');
  assert.deepEqual(errs, ['Err: Command # 2 of pipeline caused error: WRONG', "Err: unknown command 'X', with args beginning with: ?", 'Err: Tried to save (E11000 dup key: ?', 'Err: 문서를 BSON 으로 바꾸지 못했습니다', 'ValueError: 그대로']);
});

test('WATCHING_MQ=0 이면 캐시 · 큐 호출은 남기지 않고 요청은 그대로 기록한다', async (t) => {
  if (missing(t, ['redis'], ['redis'])) return;
  process.env.WATCHING_MQ = '0';
  try {
    await using('app.py', 'redis', async (c) => {
      const r = await c.hit('/redis');
      assert.equal(r.body, '"secret-value"');
      assert.deepEqual(calls(r.tx), []);
    });
  } finally { delete process.env.WATCHING_MQ; }
});
