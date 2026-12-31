// Java 에이전트: Redis(Jedis · Lettuce) · MongoDB · RabbitMQ · Kafka 와 Spring 의 @RabbitListener · @KafkaListener 를 실제 라이브러리와 실제 제품으로 확인한다.
// 라이브러리와 제품은 저장소에 없다. 둘 다 있을 때만 돈다:
//   WATCHING_TEST_LIBS   jar 를 모아 둔 폴더 (spring-boot-starter-web · -data-redis · -data-mongodb · -amqp, spring-kafka, jedis 와 그 의존성.
//                        mvn dependency:copy-dependencies 로 만든다). 없으면 test/lib-java/messaging 을 본다
//   제품의 자리           WATCHING_TEST_REDIS=localhost:16379 · _RABBIT=localhost:15673 (guest/guest) · _MONGO=localhost:17017 · _KAFKA=localhost:19092
// 쓰는 큐 · 토픽 · 키 · DB 는 실행할 때마다 새 이름이고 끝나면 지운다.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, until, sleep, fakeCollector, freePort } = require('../helper');

const JAR = path.join(ROOT, 'agent', 'java', 'watching-agent.jar');
const hasJdk = spawnSync('javac', ['-version']).status === 0 && spawnSync('java', ['-version']).status === 0;
const LIBS = process.env.WATCHING_TEST_LIBS || path.join(__dirname, '..', 'lib-java', 'messaging');
const jars = fs.existsSync(LIBS) ? fs.readdirSync(LIBS).filter((f) => f.endsWith('.jar')) : [];
const AT = { redis: process.env.WATCHING_TEST_REDIS || 'localhost:16379', rabbit: process.env.WATCHING_TEST_RABBIT || 'localhost:15673', mongo: process.env.WATCHING_TEST_MONGO || 'localhost:17017', kafka: process.env.WATCHING_TEST_KAFKA || 'localhost:19092' };
const up = {};
const skipOf = (libs, products) => (t) => {
  if (!hasJdk) return t.skip('JDK 가 없습니다'), true;
  if (!libs.every((l) => jars.some((j) => j.startsWith(l)))) return t.skip('WATCHING_TEST_LIBS 폴더에 라이브러리가 없습니다: ' + libs.join(' · ')), true;
  const no = products.filter((p) => !up[p]);
  if (no.length) return t.skip('제품에 닿지 않습니다: ' + no.map((p) => p + ' ' + AT[p]).join(', ')), true;
  return false;
};
const reach = (at) => new Promise((ok) => { const [h, p] = at.split(':'); const s = net.connect({ host: h, port: Number(p) }); const end = (v) => { s.destroy(); ok(v); }; s.once('connect', () => end(true)); s.once('error', () => end(false)); s.setTimeout(2000, () => end(false)); });
const RUN = 'wt' + Array.from(crypto.randomBytes(6), (b) => String.fromCharCode(103 + (b % 18))).join(''); // 16진수로 보이지 않는 글자만 (이름이 가려지지 않게)

// ---------- 라이브러리를 바로 쓰는 작은 서버 ----------
const MSG = String.raw`
import com.mongodb.client.*;
import com.mongodb.client.model.*;
import com.rabbitmq.client.*;
import com.sun.net.httpserver.HttpServer;
import io.lettuce.core.*;
import io.lettuce.core.api.StatefulRedisConnection;
import java.net.InetSocketAddress;
import java.util.*;
import java.util.concurrent.*;
import org.apache.kafka.clients.producer.*;
import org.bson.Document;
import redis.clients.jedis.*;

public class MsgDemo {
  static String RUN, REDIS, RABBIT, MONGO, KAFKA;
  static String host(String at) { return at.split(":")[0]; }
  static int port(String at) { return Integer.parseInt(at.split(":")[1]); }
  static JedisPool pool; static RedisClient lc; static StatefulRedisConnection<String, String> lettuce;
  static MongoClient mongo; static com.rabbitmq.client.Connection rabbit; static KafkaProducer<String, String> kafka;
  static final List<String> seen = Collections.synchronizedList(new ArrayList<>());
  static synchronized JedisPool jedis() { return pool == null ? pool = new JedisPool(host(REDIS), port(REDIS)) : pool; }
  static synchronized StatefulRedisConnection<String, String> let() { if (lettuce == null) { lc = RedisClient.create("redis://" + REDIS); lettuce = lc.connect(); } return lettuce; }
  static synchronized MongoCollection<Document> users() { if (mongo == null) mongo = MongoClients.create("mongodb://" + MONGO); return mongo.getDatabase(RUN).getCollection("users"); }
  static synchronized com.rabbitmq.client.Connection rabbit() throws Exception {
    if (rabbit != null) return rabbit;
    com.rabbitmq.client.ConnectionFactory f = new com.rabbitmq.client.ConnectionFactory(); f.setHost(host(RABBIT)); f.setPort(port(RABBIT));
    f.setExceptionHandler(new com.rabbitmq.client.impl.DefaultExceptionHandler() {
      @Override public void handleConsumerException(Channel ch, Throwable e, com.rabbitmq.client.Consumer c, String tag, String m) { seen.add("handler:" + e.getClass().getSimpleName() + ":" + e.getMessage()); }
    });
    return rabbit = f.newConnection();
  }
  static synchronized KafkaProducer<String, String> kafka() {
    if (kafka != null) return kafka;
    Properties p = new Properties(); p.put("bootstrap.servers", KAFKA); p.put("max.request.size", "2000"); p.put("linger.ms", "50");
    p.put("key.serializer", "org.apache.kafka.common.serialization.StringSerializer"); p.put("value.serializer", "org.apache.kafka.common.serialization.StringSerializer");
    return kafka = new KafkaProducer<>(p);
  }

  static void consumers() throws Exception {
    Channel ch = rabbit().createChannel();
    ch.exchangeDeclare(RUN + ".ex", "topic", false, true, null);
    for (String q : new String[] { ".lambda", ".class", ".bad" }) ch.queueDeclare(RUN + q, false, true, true, null);
    ch.queueBind(RUN + ".lambda", RUN + ".ex", "order.*");
    ch.basicConsume(RUN + ".lambda", true, (tag, d) -> { try (Jedis j = jedis().getResource()) { j.set(RUN + ":got:77", "x"); } seen.add("lambda:" + new String(d.getBody()) + ":" + d.getProperties().getHeaders()); }, tag -> { });
    ch.basicConsume(RUN + ".class", true, new DefaultConsumer(ch) {
      @Override public void handleDelivery(String tag, Envelope e, AMQP.BasicProperties p, byte[] body) { seen.add("class:" + new String(body) + ":" + p.getContentType()); }
    });
    ch.basicConsume(RUN + ".bad", true, (tag, d) -> { throw new IllegalStateException("재고 없음"); }, tag -> { });
  }

  static String run(String p, Map<String, String> q) throws Exception {
    switch (p) {
      case "jedis": try (Jedis j = jedis().getResource()) { j.set(RUN + ":user:1042", "비밀값"); String v = j.get(RUN + ":user:1042"); j.ping(); return v; }
      case "jedis-keys": try (Jedis j = jedis().getResource()) {
        j.exists(RUN + ":mail:kim.lee@ex.com:x"); j.exists(RUN + ":session:9f8e7d6c5b4a39281706"); j.exists(RUN + ":3f2504e0-4f89-11d3-9a0c-0305e82c3301"); j.del(RUN + ":a1", RUN + ":a2");
        j.eval("return redis.call('get', KEYS[1])", 1, RUN + ":ev:5", "비밀인자"); j.eval("return 1"); j.echo("비밀말"); j.scan("0"); j.hset(RUN + ":h:1", "비밀칸", "비밀값"); j.publish(RUN + ":ch:3", "비밀말"); j.sendCommand(Protocol.Command.GET, RUN + ":s:3"); j.sendCommand(Protocol.Command.CLIENT, "ID"); j.watch(RUN + ":w:3"); j.unwatch(); return "ok"; }
      case "jedis-err": try (Jedis j = jedis().getResource()) { j.lpush(RUN + ":list", "비밀값"); try { j.get(RUN + ":list"); return "?"; } catch (redis.clients.jedis.exceptions.JedisDataException e) { return e.getClass().getSimpleName() + "|" + e.getMessage(); } }
      case "jedis-pipe": try (Jedis j = jedis().getResource()) {
        Pipeline pi = j.pipelined(); List<Response<Long>> rs = new ArrayList<>(); for (int i = 0; i < 12; i++) rs.add(pi.incr(RUN + ":n")); pi.sync(); String a = "" + rs.get(11).get();
        pi = j.pipelined(); pi.set(RUN + ":p", "비밀값"); pi.lpush(RUN + ":p", "x"); List<Object> l = pi.syncAndReturnAll(); return a + "," + l.size() + "," + l.get(1).getClass().getSimpleName(); }
      case "jedis-multi": try (Jedis j = jedis().getResource()) { redis.clients.jedis.Transaction t = j.multi(); t.set(RUN + ":m", "비밀값"); t.incr(RUN + ":mn"); t.get(RUN + ":m"); List<Object> l = t.exec(); return l.size() + "," + l.get(2); }
      case "jedis-slow": try (Jedis j = jedis().getResource()) { return "" + j.blpop(1, RUN + ":none"); }
      case "jedis-refused": try (Jedis j = new Jedis("localhost", 1)) { j.get("a"); return "?"; } catch (redis.clients.jedis.exceptions.JedisConnectionException e) { return "refused"; }

      case "let": let().sync().set(RUN + ":user:1042", "비밀값"); return let().sync().get(RUN + ":user:1042");
      case "let-keys": let().sync().eval("return redis.call('get', KEYS[1])", ScriptOutputType.VALUE, new String[] { RUN + ":ev:5" }, "비밀인자"); let().sync().echo("비밀말"); let().sync().ping(); let().sync().exists(RUN + ":mail:kim.lee@ex.com:x"); let().sync().clientList(); return "ok";
      case "let-err": let().sync().lpush(RUN + ":llist", "비밀값"); try { let().sync().get(RUN + ":llist"); return "?"; } catch (RedisCommandExecutionException e) { return e.getClass().getSimpleName() + "|" + e.getMessage(); }
      case "let-slow": { try (StatefulRedisConnection<String, String> c = lc.connect()) { return "" + c.sync().blpop(1, RUN + ":none"); } }
      case "let-async": { try (StatefulRedisConnection<String, String> c = lc.connect(); StatefulRedisConnection<String, String> d = lc.connect()) {
        RedisFuture<KeyValue<String, String>> f = c.async().blpop(1, RUN + ":none"), g = d.async().blpop(1, RUN + ":none2"); return f.get(5, TimeUnit.SECONDS) + "," + g.get(5, TimeUnit.SECONDS); } }
      case "let-leave": { StatefulRedisConnection<String, String> c = lc.connect(); c.async().blpop(1, RUN + ":none").whenComplete((v, e) -> c.closeAsync()); return "left"; } // 기다리지 않고 요청을 마친다
      case "let-timeout": { try (StatefulRedisConnection<String, String> c = lc.connect()) { c.setTimeout(java.time.Duration.ofMillis(300)); try { c.sync().blpop(1, RUN + ":none"); return "?"; } catch (RedisCommandTimeoutException e) { return "timeout"; } } }
      case "let-pipe": { try (StatefulRedisConnection<String, String> c = lc.connect()) { c.setAutoFlushCommands(false); List<RedisFuture<?>> l = new ArrayList<>(); for (int i = 0; i < 12; i++) l.add(c.async().set(RUN + ":lp:" + i, "비밀값")); c.flushCommands(); boolean ok = LettuceFutures.awaitAll(5, TimeUnit.SECONDS, l.toArray(new RedisFuture[0])); c.setAutoFlushCommands(true); c.sync().get(RUN + ":lp:1"); return "" + ok; } }
      case "let-multi": { try (StatefulRedisConnection<String, String> c = lc.connect()) { c.sync().multi(); c.sync().set(RUN + ":m", "비밀값"); c.sync().incr(RUN + ":mn"); c.sync().get(RUN + ":m"); TransactionResult r = c.sync().exec(); c.sync().multi(); c.sync().incr(RUN + ":mn"); c.sync().discard(); return r.size() + "," + r.get(2); } }
      case "let-reactive": return let().reactive().get(RUN + ":user:1042").block();

      case "mongo": { MongoCollection<Document> u = users(); u.insertOne(new Document("_id", 1).append("name", "비밀이름")); u.updateOne(Filters.eq("name", "비밀이름"), Updates.set("age", 7)); Document d = u.find(Filters.eq("name", "비밀이름")).first(); mongo.getDatabase(RUN).runCommand(new Document("ping", 1)); return "" + d.get("age") + "," + u.countDocuments(Filters.eq("name", "비밀이름")); }
      case "mongo-more": { MongoCollection<Document> u = mongo().getCollection("many"); List<Document> l = new ArrayList<>(); for (int i = 0; i < 7; i++) l.add(new Document("n", i)); u.insertMany(l); int n = 0; for (Document d : u.find().batchSize(3)) n++; return "" + n; }
      case "mongo-dup": { MongoCollection<Document> u = mongo().getCollection("dup"); u.createIndex(Indexes.ascending("mail"), new IndexOptions().unique(true)); u.insertOne(new Document("mail", "secret@ex.com")); try { u.insertOne(new Document("mail", "secret@ex.com")); return "?"; } catch (com.mongodb.MongoWriteException e) { return "" + e.getCode() + e.getMessage().contains("secret@ex.com"); } }
      case "mongo-bad": try { mongo().getCollection("users").find(new Document("$secretop", "비밀값")).first(); return "?"; } catch (com.mongodb.MongoServerException e) { return "bad"; }
      case "mongo-slow": mongo().getCollection("users").find(new Document("$where", "function() { sleep(300); return true; }")).first(); return "ok";
      case "mongo-w0": mongo().getCollection("w0").withWriteConcern(com.mongodb.WriteConcern.UNACKNOWLEDGED).insertOne(new Document("a", 1)); return "ok";
      case "mongo-down": try (MongoClient m = MongoClients.create("mongodb://localhost:1/?serverSelectionTimeoutMS=300")) { m.getDatabase("shop").getCollection("users").find().first(); return "?"; } catch (com.mongodb.MongoTimeoutException e) { return "down"; }

      case "rabbit": { try (Channel ch = rabbit().createChannel()) {
        Map<String, Object> h = new HashMap<>(); h.put("mine", 1); AMQP.BasicProperties mine = new AMQP.BasicProperties.Builder().headers(h).contentType("text/x").priority(3).build();
        ch.basicPublish("", RUN + ".lambda", null, "본문1".getBytes()); ch.basicPublish(RUN + ".ex", "order.made", mine, "본문2".getBytes()); ch.basicPublish("", RUN + ".class", mine, "본문3".getBytes());
        return h + "," + mine.getHeaders().containsKey("traceparent"); } }
      case "rabbit-bad": try (Channel ch = rabbit().createChannel()) { ch.basicPublish("", RUN + ".bad", null, "본문".getBytes()); return "sent"; }
      case "rabbit-own": try (Channel ch = rabbit().createChannel()) { Map<String, Object> h = new HashMap<>(); h.put("traceparent", "00-11111111111111111111111111111111-2222222222222222-01"); ch.basicPublish("", RUN + ".class", new AMQP.BasicProperties.Builder().headers(h).build(), "own".getBytes()); return "sent"; }
      case "rabbit-closed": { Channel ch = rabbit().createChannel(); ch.close(); try { ch.basicPublish("", RUN + ".class", null, "x".getBytes()); return "?"; } catch (AlreadyClosedException e) { return "closed"; } }

      case "kafka": { ProducerRecord<String, String> r = new ProducerRecord<>(RUN + "-plain", null, 1234567890123L, "k1", "본문"); r.headers().add("mine", "m".getBytes()); RecordMetadata a = kafka().send(r).get(10, TimeUnit.SECONDS); RecordMetadata b = kafka().send(r).get(10, TimeUnit.SECONDS); return a.topic() + "," + a.timestamp() + "," + (b.offset() - a.offset()) + "," + r.headers().toArray().length; }
      case "kafka-callback": { CompletableFuture<String> f = new CompletableFuture<>(); kafka().send(new ProducerRecord<>(RUN + "-plain", "본문"), (m, e) -> f.complete(m.topic() + "," + e + "," + Thread.currentThread().getName().startsWith("kafka-producer"))); return f.get(10, TimeUnit.SECONDS); }
      case "kafka-big": { String[] in = { null }; Future<RecordMetadata> f = kafka().send(new ProducerRecord<>(RUN + "-plain", new String(new char[5000]).replace('\0', 'x')), (m, e) -> in[0] = e.getClass().getSimpleName()); try { f.get(); return "?"; } catch (ExecutionException e) { return in[0] + "," + e.getCause().getClass().getSimpleName(); } }

      case "mix": { String i = q.get("i"); try (Jedis j = jedis().getResource()) { j.get(RUN + ":mix-" + i + "x"); } String a = let().sync().get(RUN + ":user:1042"); RedisFuture<String> f = let().async().get(RUN + ":user:1042"); users().find(Filters.eq("_id", 1)).first(); f.get(); return i; }
      default: return "없는 주소";
    }
  }
  static MongoDatabase mongo() { users(); return mongo.getDatabase(RUN); }

  public static void main(String[] a) throws Exception {
    int port = Integer.parseInt(a[0]); RUN = a[1]; REDIS = a[2]; RABBIT = a[3]; MONGO = a[4]; KAFKA = a[5]; String on = a[6];
    // 요청 밖에서 쓰는 것: 기록되지 않아야 하고, 그대로 되어야 한다
    if (on.contains("redis")) { try (Jedis j = jedis().getResource()) { j.set(RUN + ":outside", "1"); } let().sync().get(RUN + ":outside"); }
    if (on.contains("mongo")) users().countDocuments();
    if (on.contains("kafka")) { kafka().send(new ProducerRecord<>(RUN + "-plain", "밖")).get(20, TimeUnit.SECONDS); }
    if (on.contains("rabbit")) consumers();
    HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
    s.setExecutor(Executors.newCachedThreadPool());
    s.createContext("/t/", x -> {
      Map<String, String> q = new HashMap<>(); if (x.getRequestURI().getQuery() != null) for (String kv : x.getRequestURI().getQuery().split("&")) q.put(kv.split("=")[0], kv.split("=")[1]);
      String out; int code = 200;
      try { out = run(x.getRequestURI().getPath().substring(3), q); } catch (Throwable e) { e.printStackTrace(); out = "예외 " + e; code = 500; }
      byte[] b = ("" + out).getBytes("UTF-8"); x.sendResponseHeaders(code, b.length); x.getResponseBody().write(b); x.close();
    });
    s.createContext("/seen", x -> { byte[] b = String.join("\n", seen).getBytes("UTF-8"); x.sendResponseHeaders(200, b.length + (b.length == 0 ? -1 : 0)); if (b.length > 0) x.getResponseBody().write(b); x.close(); });
    s.createContext("/clean", x -> {
      try {
        if (pool != null) try (Jedis j = jedis().getResource()) { for (String k : j.keys(RUN + ":*")) j.del(k); }
        if (mongo != null) mongo.getDatabase(RUN).drop();
        if (kafka != null) try (org.apache.kafka.clients.admin.AdminClient c = org.apache.kafka.clients.admin.AdminClient.create(Collections.singletonMap("bootstrap.servers", KAFKA))) { c.deleteTopics(Collections.singletonList(RUN + "-plain")).all().get(10, TimeUnit.SECONDS); }
        if (rabbit != null) rabbit.close(2000);
      } catch (Throwable e) { e.printStackTrace(); }
      x.sendResponseHeaders(200, -1); x.close();
    });
    s.start();
    System.out.println("==MSG-DEMO-UP==");
  }
}
`;

// ---------- Spring Boot: @RabbitListener · @KafkaListener · RedisTemplate · MongoTemplate ----------
const SPRING = String.raw`
package com.msg;
import com.rabbitmq.client.Channel;
import java.util.*;
import java.util.concurrent.*;
import org.apache.kafka.clients.admin.*;
import org.apache.kafka.clients.consumer.*;
import org.springframework.amqp.core.Queue;
import org.springframework.amqp.rabbit.annotation.RabbitListener;
import org.springframework.amqp.rabbit.config.*;
import org.springframework.amqp.rabbit.core.*;
import org.springframework.amqp.rabbit.retry.RejectAndDontRequeueRecoverer;
import org.springframework.beans.factory.annotation.*;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.dao.DataAccessException;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.*;
import org.springframework.data.redis.core.*;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.kafka.core.*;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.springframework.stereotype.Component;
import org.springframework.util.backoff.FixedBackOff;
import org.springframework.web.bind.annotation.*;

@SpringBootApplication
public class SpringMsg {
  public static void main(String[] a) { SpringApplication.run(SpringMsg.class, a); }
  static final List<String> seen = Collections.synchronizedList(new ArrayList<>());
  @Value("\${run}") String run;

  @Bean Queue good() { return new Queue(run + ".s", false, false, true); }
  @Bean Queue rpc() { return new Queue(run + ".rpc", false, false, true); }
  @Bean Queue bad() { return new Queue(run + ".sbad", false, false, true, new HashMap<>(Map.of("x-dead-letter-exchange", "", "x-dead-letter-routing-key", run + ".sdead"))); }
  @Bean Queue retry() { return new Queue(run + ".sretry", false, false, true); }
  @Bean SimpleRabbitListenerContainerFactory twice(org.springframework.amqp.rabbit.connection.ConnectionFactory cf) { SimpleRabbitListenerContainerFactory f = new SimpleRabbitListenerContainerFactory(); f.setConnectionFactory(cf); f.setAdviceChain(RetryInterceptorBuilder.stateless().maxAttempts(2).backOffOptions(10, 1, 10).recoverer(new RejectAndDontRequeueRecoverer()).build()); return f; }
  @Bean Queue dead() { return new Queue(run + ".sdead", false, false, true); }
  @Bean NewTopic one() { return new NewTopic(run + "-one", 1, (short) 1); }
  @Bean NewTopic many() { return new NewTopic(run + "-many", 1, (short) 1); }
  @Bean NewTopic fail() { return new NewTopic(run + "-fail", 1, (short) 1); }
  @Bean DefaultErrorHandler errors() { return new DefaultErrorHandler((r, e) -> seen.add("recovered:" + r.value() + ":" + root(e)), new FixedBackOff(0, 1)); }
  static String root(Throwable e) { while (e.getCause() != null) e = e.getCause(); return e.getClass().getSimpleName() + ":" + e.getMessage(); }

  @Component static class Listeners {
    @Autowired StringRedisTemplate redis; @Autowired MongoTemplate mongo; @Value("\${run}") String run;
    @RabbitListener(queues = "\${run}.s", concurrency = "4") public void good(String body) { redis.opsForValue().set(run + ":r:" + body.length(), body); mongo.save(new org.bson.Document("b", body), "got"); seen.add("rabbit:" + body); }
    @RabbitListener(queues = "\${run}.rpc") public String rpc(String body) { return "답 " + body; }
    @RabbitListener(queues = "\${run}.sbad") public void bad(String body) { throw new IllegalStateException("재고 없음"); }
    @RabbitListener(queues = "\${run}.sretry", containerFactory = "twice") public void retry(String body) { redis.hasKey(run + ":try"); throw new IllegalStateException("재고 없음"); }
    @RabbitListener(queues = "\${run}.sdead") public void dead(String body) { seen.add("dead:" + body); }
    @KafkaListener(topics = "\${run}-one", groupId = "\${run}", concurrency = "1") public void one(ConsumerRecord<String, String> r) { redis.opsForValue().get(run + ":k:9"); seen.add("kafka:" + r.value()); }
    @KafkaListener(topics = "\${run}-many", groupId = "\${run}m", batch = "true") public void many(List<String> l) { seen.add("batch:" + String.join("+", l)); redis.hasKey(run + ":batch"); }
    @KafkaListener(topics = "\${run}-fail", groupId = "\${run}f") public void fail(String v) { throw new IllegalArgumentException("받을 수 없음"); }
  }

  @RestController static class Web {
    @Autowired RabbitTemplate rabbit; @Autowired KafkaTemplate<String, String> kafka; @Autowired StringRedisTemplate redis; @Autowired RedisTemplate<Object, Object> raw; @Autowired MongoTemplate mongo; @Autowired KafkaAdmin admin; @Autowired org.springframework.kafka.config.KafkaListenerEndpointRegistry listeners; @Value("\${run}") String run;
    @GetMapping("/s/rabbit") public String rabbit(@RequestParam(defaultValue = "주문") String v) { rabbit.convertAndSend(run + ".s", v); return "ok"; }
    @GetMapping("/s/rabbit-bad") public String rabbitBad() { rabbit.convertAndSend(run + ".sbad", "나쁜본문"); return "ok"; }
    @GetMapping("/s/rabbit-retry") public String rabbitRetry() { rabbit.convertAndSend(run + ".sretry", "나쁜본문"); return "ok"; }
    @GetMapping("/s/rpc") public String rpc() { return "" + rabbit.convertSendAndReceive(run + ".rpc", "물음"); }
    @GetMapping("/s/kafka") public String kafka(@RequestParam(defaultValue = "주문") String v) throws Exception { kafka.send(run + "-one", v).get(10, TimeUnit.SECONDS); return "ok"; }
    @GetMapping("/s/kafka-many") public String kafkaMany() throws Exception { for (int i = 0; i < 3; i++) kafka.send(run + "-many", "b" + i); kafka.flush(); return "ok"; }
    @GetMapping("/s/kafka-fail") public String kafkaFail() throws Exception { kafka.send(run + "-fail", "나쁜본문").get(10, TimeUnit.SECONDS); return "ok"; }
    @GetMapping("/s/redis") public String redis() { redis.opsForValue().set(run + ":user:1042", "비밀값"); raw.opsForValue().set(run + ":raw:7", "비밀값"); return redis.opsForValue().get(run + ":user:1042"); }
    @GetMapping("/s/redis-pipe") public String pipe() { return "" + redis.executePipelined((RedisCallback<Object>) c -> { for (int i = 0; i < 5; i++) c.exists((run + ":p" + i).getBytes()); return null; }).size(); }
    @GetMapping("/s/redis-multi") public String multi() { List<Object> l = redis.execute(new SessionCallback<List<Object>>() { @Override @SuppressWarnings("unchecked") public <K, V> List<Object> execute(RedisOperations<K, V> o) throws DataAccessException { o.multi(); ((RedisOperations<String, String>) o).opsForValue().set(run + ":m1", "비밀값"); ((RedisOperations<String, String>) o).opsForValue().get(run + ":m1"); return o.exec(); } }); return "" + l.size(); }
    @GetMapping("/s/mongo") public String mongo() { mongo.save(new org.bson.Document("_id", 5).append("name", "비밀이름"), "people"); return "" + mongo.find(Query.query(Criteria.where("name").is("비밀이름")), org.bson.Document.class, "people").size(); }
    @GetMapping("/s/mongo-dup") public String dup() { mongo.insert(new org.bson.Document("_id", "secret@ex.com"), "dup"); try { mongo.insert(new org.bson.Document("_id", "secret@ex.com"), "dup"); return "?"; } catch (org.springframework.dao.DuplicateKeyException e) { return "dup"; } }
    @GetMapping("/s/mongo-throw") public String thrown() { mongo.insert(new org.bson.Document("_id", "secret@ex.com"), "dup"); return "?"; }
    @GetMapping("/seen") public String seen() { return String.join("\n", seen); }
    @GetMapping("/clean") public String clean() throws Exception { listeners.stop(); /* 듣는 채로 지우면 토픽이 다시 생긴다 */ mongo.getDb().drop(); for (String k : redis.keys(run + ":*")) redis.delete(k); try (AdminClient c = AdminClient.create(admin.getConfigurationProperties())) { c.deleteTopics(List.of(run + "-one", run + "-many", run + "-fail")).all().get(10, TimeUnit.SECONDS); } return "ok"; }
  }
}
`.replace(/\\\$/g, '$');

let fake;
const running = {};
before(async () => { await Promise.all(Object.keys(AT).map(async (p) => { up[p] = await reach(AT[p]); })); });
after(async () => {
  for (const a of Object.values(running)) {
    const app = await a.catch(() => null);
    if (!app) continue;
    await fetch(app.base + '/clean').catch(() => {});
    app.child.kill();
    await new Promise((r) => (app.child.exitCode != null || app.child.signalCode != null ? r() : app.child.once('exit', r)));
    fs.rmSync(app.out, { recursive: true, force: true });
  }
  if (fake) await fake.close();
});

function boot(name, source, main, ready, args) {
  return (running[name] ||= (async () => {
    fake ||= await fakeCollector();
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-msg-'));
    try {
    const file = path.join(out, main.split('.').pop() + '.java');
    fs.writeFileSync(file, source);
    const cp = out + path.delimiter + path.join(LIBS, '*');
    const c = spawnSync('javac', ['-encoding', 'UTF-8', '-nowarn', '-parameters', '-proc:none', '-cp', cp, '-d', out, file], { encoding: 'utf8' });
    assert.equal(c.status, 0, c.stderr);
    const port = await freePort();
    const child = spawn('java', ['-Dfile.encoding=UTF-8', '-javaagent:' + JAR, '-Dwatching.url=' + fake.url, '-Dwatching.app=' + name, '-Dwatching.diag=0', '-cp', cp, main, ...args(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    const app = { child, out, base: 'http://127.0.0.1:' + port, log: '' };
    child.stdout.on('data', (d) => (app.log += d));
    child.stderr.on('data', (d) => (app.log += d));
    if (!(await until(() => app.log.includes(ready) || child.exitCode != null, 60000)) || child.exitCode != null) { child.kill(); throw new Error('뜨지 않았습니다: ' + app.log.slice(-3000)); }
    app.all = () => fake.got.filter((m) => m.agent === name).flatMap((m) => m.tx || []);
    app.seen = async (re, ms = 15000) => until(async () => (await (await fetch(app.base + '/seen')).text()).split('\n').find((l) => re.test(l)), ms);
    // 그 주소를 한 번 부르고 그 요청의 기록을 돌려준다
    app.hit = async (p) => {
      const before = new Set(app.all().map((t) => t.id));
      const r = await fetch(app.base + p);
      const body = await r.text();
      const tx = await until(() => app.all().find((t) => t.service === 'GET ' + p.split('?')[0] && !before.has(t.id)), 15000);
      assert.ok(tx, p + ' 의 기록이 오지 않았습니다. ' + app.log.slice(-800));
      return { body, status: r.status, tx, api: tx.steps.filter((s) => s.t === 'api'), names: tx.steps.filter((s) => s.t === 'api').map((s) => s.name) };
    };
    // 그 구간이 보낸 메시지를 받은 쪽의 기록: 추적 번호가 같고, 부모가 바로 그 구간이다
    app.taken = (tx, step, ms = 15000) => until(() => app.all().find((t) => t.trace === tx.trace && t.parent === tx.id + tx.steps.indexOf(step).toString(16).padStart(4, '0')), ms);
    return app;
    } catch (e) { fs.rmSync(out, { recursive: true, force: true }); throw e; }
  })());
}
const plain = () => boot('msg-plain', MSG, 'MsgDemo', '==MSG-DEMO-UP==', (port) => [String(port), RUN, AT.redis, AT.rabbit, AT.mongo, AT.kafka, Object.keys(up).filter((p) => up[p]).join('+')]);
const spring = () => boot('msg-spring', SPRING, 'com.msg.SpringMsg', 'Started SpringMsg', (port) => [
  '--server.port=' + port, '--server.address=127.0.0.1', '--run=' + RUN + 'sp', '--spring.main.banner-mode=off',
  ...['spring.redis', 'spring.data.redis'].flatMap((k) => [`--${k}.host=${AT.redis.split(':')[0]}`, `--${k}.port=${AT.redis.split(':')[1]}`]), `--spring.data.mongodb.uri=mongodb://${AT.mongo}/${RUN}sp`,
  '--spring.rabbitmq.host=' + AT.rabbit.split(':')[0], '--spring.rabbitmq.port=' + AT.rabbit.split(':')[1], '--spring.rabbitmq.listener.simple.default-requeue-rejected=false',
  '--spring.kafka.bootstrap-servers=' + AT.kafka, '--spring.kafka.consumer.auto-offset-reset=earliest', '--spring.kafka.consumer.properties.fetch.min.bytes=1', '--logging.level.root=WARN', '--logging.level.com.msg=INFO']);
// 예전 amqp-client 는 이름을 IP 로 바꿔 연결하고 이름을 버린다 (ResolvedInetAddress 가 없는 버전): 그때는 IP 가 맞는 주소다
let named;
const rabbitAt = async () => {
  const [h, p] = AT.rabbit.split(':');
  named ??= spawnSync('javap', ['-cp', path.join(LIBS, jars.find((j) => j.startsWith('amqp-client-'))), 'com.rabbitmq.client.ResolvedInetAddress']).status === 0;
  return named ? AT.rabbit : (await require('node:dns').promises.lookup(h, { family: 4 })).address + ':' + p;
};
const clean = (tx) => assert.ok(!/비밀|secret|본문|kim\.lee|주문/.test(JSON.stringify(tx)), '값이 남았다: ' + JSON.stringify(tx.steps));
const each = (r, kind, target) => { for (const s of r.api) { assert.equal(s.kind, kind, s.name); assert.equal(s.target, target, s.name); } clean(r.tx); };

const CORE = ['jedis-', 'lettuce-core-', 'mongodb-driver-sync-', 'amqp-client-', 'kafka-clients-'];
const noRedis = skipOf(CORE, ['redis']), noMongo = skipOf(CORE, ['mongo']), noRabbit = skipOf(CORE, ['rabbit', 'redis']), noKafka = skipOf(CORE, ['kafka']), noAll = skipOf(CORE, ['redis', 'mongo', 'rabbit', 'kafka']), noSpring = skipOf([...CORE, 'spring-rabbit-', 'spring-kafka-', 'spring-data-redis-', 'spring-data-mongodb-'], ['redis', 'mongo', 'rabbit', 'kafka']);

test('Redis 키 가리기: Node.js 에이전트와 결과가 같다 (무작위 2만 개)', { skip: !hasJdk && 'JDK 가 없습니다' }, () => {
  const { keyShape } = require('../../agent/node/mq');
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-key-'));
  try {
    const f = path.join(out, 'KeyMain.java');
    fs.writeFileSync(f, 'package watching.rt;\npublic class KeyMain { public static void main(String[] a) throws Exception { java.io.BufferedReader r = new java.io.BufferedReader(new java.io.InputStreamReader(System.in, "UTF-8")); StringBuilder o = new StringBuilder(); for (String l; (l = r.readLine()) != null;) o.append(java.util.Base64.getEncoder().encodeToString(Mq.keyShape(new String(java.util.Base64.getDecoder().decode(l), "UTF-8")).getBytes("UTF-8"))).append("\\n"); System.out.print(o); } }');
    const c = spawnSync('javac', ['-encoding', 'UTF-8', '-cp', JAR, '-d', out, f], { encoding: 'utf8' });
    assert.equal(c.status, 0, c.stderr);
    let seed = 20260131;
    const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    const W = ['user', ':', '/', '|', '.', '-', '_', '@', '1042', '7', 'kim.lee@ex.com', '3f2504e0-4f89-11d3-9a0c-0305e82c3301', 'deadbeef', 'DEADBEEF1', 'abcdefghijkl', 'abcdefghijklmnopqrstuv', 'session9', '한글키이름입니다열두글자', '?', '$1', '\\', '{tag}', ' ', 'sess', 'cafe', 'x'];
    const list = Array.from({ length: 20000 }, () => Array.from({ length: 1 + rnd(12) }, () => W[rnd(W.length)]).join('')).concat('a'.repeat(500), 'user:' + 'ab:'.repeat(200));
    const r = spawnSync('java', ['-cp', out + path.delimiter + JAR, 'watching.rt.KeyMain'], { input: list.map((k) => Buffer.from(k).toString('base64') + '\n').join(''), encoding: 'utf8', maxBuffer: 1e8 });
    assert.equal(r.status, 0, r.stderr);
    const got = r.stdout.trim().split('\n').map((l) => Buffer.from(l.trim(), 'base64').toString('utf8'));
    assert.equal(got.length, list.length);
    assert.deepEqual(list.map((k, i) => ({ k, java: got[i], node: keyShape(k) })).filter((x) => x.java !== x.node).slice(0, 5), []);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});

test('Jedis: 명령마다 키의 모양 · 주소 · 시간을 남기고, 값과 스크립트는 남기지 않는다', async (t) => {
  if (noRedis(t)) return;
  const app = await plain();
  const a = await app.hit('/t/jedis');
  assert.equal(a.body, '비밀값');
  assert.deepEqual(a.names.slice(0, 2), [`Redis SET ${RUN}:user:?`, `Redis GET ${RUN}:user:?`]);
  each(a, 'redis', AT.redis);
  assert.ok(a.tx.apiCount >= 2 && a.api.every((s) => s.el > 0 && !s.err), JSON.stringify(a.api));
  const k = await app.hit('/t/jedis-keys');
  assert.equal(k.body, 'ok');
  assert.deepEqual(k.names, [`Redis EXISTS ${RUN}:mail:?:x`, `Redis EXISTS ${RUN}:session:?`, `Redis EXISTS ${RUN}:?`, `Redis DEL ${RUN}:a?`, `Redis EVAL ${RUN}:ev:?`, 'Redis EVAL', 'Redis ECHO', 'Redis SCAN', `Redis HSET ${RUN}:h:?`, `Redis PUBLISH ${RUN}:ch:?`, `Redis GET ${RUN}:s:?`, `Redis WATCH ${RUN}:w:?`, 'Redis UNWATCH']);
  each(k, 'redis', AT.redis);
  const e = await app.hit('/t/jedis-err');
  assert.match(e.body, /^JedisDataException\|WRONGTYPE/, '예외는 그대로 애플리케이션에 간다');
  assert.match(e.api[1].err, /^WRONGTYPE/); assert.equal(e.api[0].err, null); assert.equal(e.tx.error, null);
  each(e, 'redis', AT.redis);
  const s = await app.hit('/t/jedis-slow');
  assert.equal(s.body, 'null'); assert.ok(s.api[0].el >= 900, String(s.api[0].el)); assert.ok(s.tx.apiTime >= 900);
  const r = await app.hit('/t/jedis-refused');
  assert.equal(r.body, 'refused'); assert.equal(r.api.length, 1); assert.equal(r.api[0].target, 'localhost:1'); assert.ok(r.api[0].err);
});

test('Jedis 의 묶음(pipeline · multi)은 한 줄로 남긴다', async (t) => {
  if (noRedis(t)) return;
  const app = await plain();
  const p = await app.hit('/t/jedis-pipe');
  assert.equal(p.body, '12,2,JedisDataException');
  assert.deepEqual(p.names, ['Redis PIPELINE (12개)', 'Redis PIPELINE (2개)']);
  assert.match(p.api[1].err, /^WRONGTYPE/);
  each(p, 'redis', AT.redis);
  const m = await app.hit('/t/jedis-multi');
  assert.equal(m.body, '3,비밀값');
  assert.deepEqual(m.names, ['Redis MULTI (3개)']);
  each(m, 'redis', AT.redis);
});

test('Lettuce: sync · async · reactive 모두 응답이 올 때까지의 시간으로 한 번씩 남긴다', async (t) => {
  if (noRedis(t)) return;
  const app = await plain();
  const a = await app.hit('/t/let');
  assert.equal(a.body, '비밀값');
  assert.deepEqual(a.names, [`Redis SET ${RUN}:user:?`, `Redis GET ${RUN}:user:?`]);
  each(a, 'redis', AT.redis);
  const k = await app.hit('/t/let-keys');
  assert.deepEqual(k.names, [`Redis EVAL ${RUN}:ev:?`, 'Redis ECHO', 'Redis PING', `Redis EXISTS ${RUN}:mail:?:x`]);
  each(k, 'redis', AT.redis);
  const e = await app.hit('/t/let-err');
  assert.match(e.body, /^RedisCommandExecutionException\|WRONGTYPE/); assert.match(e.api[1].err, /^WRONGTYPE/);
  const s = await app.hit('/t/let-slow');
  assert.equal(s.body, 'null'); assert.equal(s.api.length, 1); assert.ok(s.api[0].el >= 900, String(s.api[0].el)); assert.ok(s.tx.apiTime >= 900, String(s.tx.apiTime));
  const y = await app.hit('/t/let-async');
  assert.equal(y.body, 'null,null'); assert.equal(y.api.length, 2);
  for (const x of y.api) assert.ok(x.el >= 900, '보낸 곳은 바로 돌아오지만 응답은 1초 뒤에 온다: ' + x.el);
  assert.ok(y.tx.elapsed < 1900, '두 명령은 함께 기다린다: ' + y.tx.elapsed);
  const l = await app.hit('/t/let-leave');
  assert.equal(l.body, 'left'); assert.ok(l.tx.elapsed < 900 && l.api[0].el < 900, '요청이 끝난 뒤에 온 응답은 적지 않는다: ' + JSON.stringify(l.api));
  const o = await app.hit('/t/let-timeout');
  assert.equal(o.body, 'timeout'); assert.ok(o.api[0].err, JSON.stringify(o.api)); assert.ok(o.api[0].el >= 280 && o.api[0].el < 900, String(o.api[0].el));
  const r = await app.hit('/t/let-reactive');
  assert.equal(r.body, '비밀값'); assert.deepEqual(r.names, [`Redis GET ${RUN}:user:?`]);
});

test('Lettuce 의 묶음(모아 보내기 · multi)은 한 줄로 남긴다', async (t) => {
  if (noRedis(t)) return;
  const app = await plain();
  const p = await app.hit('/t/let-pipe');
  assert.equal(p.body, 'true'); assert.deepEqual(p.names, ['Redis PIPELINE (12개)', `Redis GET ${RUN}:lp:?`]); assert.ok(p.api[0].el > 0);
  each(p, 'redis', AT.redis);
  const m = await app.hit('/t/let-multi');
  assert.equal(m.body, '3,비밀값'); assert.deepEqual(m.names, ['Redis MULTI (3개)']);
  each(m, 'redis', AT.redis);
});

test('MongoDB: 명령 · 컬렉션 · 시간 · 실패를 남기고, 조건과 문서는 남기지 않는다', async (t) => {
  if (noMongo(t)) return;
  const app = await plain();
  const a = await app.hit('/t/mongo');
  assert.equal(a.body, '7,1');
  assert.deepEqual(a.names, ['insert', 'update', 'find', 'aggregate'].map((v) => `MongoDB ${v} ${RUN}.users`), '살아 있는지만 묻는 ping 은 남기지 않는다');
  each(a, 'mongodb', AT.mongo);
  const m = await app.hit('/t/mongo-more');
  assert.equal(m.body, '7');
  assert.deepEqual(m.names, ['insert', 'find', 'getMore', 'getMore'].map((v) => `MongoDB ${v} ${RUN}.many`));
  each(m, 'mongodb', AT.mongo);
  const d = await app.hit('/t/mongo-dup');
  assert.equal(d.body, '11000true', '애플리케이션이 받는 예외의 글은 그대로다');
  assert.equal(d.api[2].err, 'MongoDB 쓰기 실패 (코드 11000 · 중복된 값)');
  each(d, 'mongodb', AT.mongo);
  const b = await app.hit('/t/mongo-bad');
  assert.equal(b.body, 'bad'); assert.ok(b.api[0].err); assert.ok(!JSON.stringify(b.tx).includes('비밀값'));
  const s = await app.hit('/t/mongo-slow');
  assert.ok(s.api[0].el >= 280, String(s.api[0].el));
  const w = await app.hit('/t/mongo-w0');
  assert.deepEqual(w.names, [`MongoDB insert ${RUN}.w0`]);
  const x = await app.hit('/t/mongo-down');
  assert.equal(x.body, 'down'); assert.deepEqual(x.names, ['MongoDB find shop.users']); assert.equal(x.api[0].target, 'localhost:1'); assert.ok(x.api[0].err); assert.ok(x.api[0].el >= 280);
});

test('RabbitMQ: 보낸 요청과 받아 처리한 기록이 한 흐름으로 이어진다 (람다 · Consumer 클래스)', async (t) => {
  if (noRabbit(t)) return;
  const app = await plain();
  const a = await app.hit('/t/rabbit');
  assert.equal(a.body, '{mine=1},false', '애플리케이션의 속성 객체는 그대로다');
  assert.deepEqual(a.names, [`RabbitMQ 보내기 ${RUN}.lambda`, `RabbitMQ 보내기 ${RUN}.ex/order.made`, `RabbitMQ 보내기 ${RUN}.class`]);
  each(a, 'rabbitmq', await rabbitAt());
  for (const [i, q] of [[0, 'lambda'], [1, 'lambda'], [2, 'class']]) {
    const got = await app.taken(a.tx, a.api[i]);
    assert.ok(got, i + ' 번째 메시지를 받은 기록이 이어지지 않는다');
    assert.equal(got.service, `RabbitMQ 받기 ${RUN}.${q}`); assert.equal(got.error, null); assert.ok(!got.ip && !got.http, JSON.stringify(got)); clean(got);
    if (q === 'lambda') assert.deepEqual(got.steps.filter((s) => s.t === 'api').map((s) => s.name), [`Redis SET ${RUN}:got:?`]);
  }
  assert.ok(await app.seen(/^lambda:본문2:\{.*mine=1/)); assert.ok(await app.seen(/^class:본문3:text\/x$/), '받는 쪽은 원래 속성을 그대로 받는다');
  const b = await app.hit('/t/rabbit-bad');
  const got = await app.taken(b.tx, b.api[0]);
  assert.equal(got && got.error, '재고 없음'); assert.ok(await app.seen(/^handler:IllegalStateException:재고 없음$/), '예외는 원래대로 라이브러리에 간다');
  const own = await app.hit('/t/rabbit-own');
  assert.equal(own.body, 'sent');
  const o = await until(() => app.all().find((x) => x.trace === '1'.repeat(32)), 15000);
  assert.equal(o && o.parent, '2'.repeat(16), '애플리케이션이 직접 실은 번호는 건드리지 않는다');
  const c = await app.hit('/t/rabbit-closed');
  assert.equal(c.body, 'closed'); assert.ok(c.api[0].err);
});

test('Kafka 로 보내기: 도착할 때까지의 시간 · 실패를 남기고, 보낸 기록 객체는 그대로 둔다', async (t) => {
  if (noKafka(t)) return;
  const app = await plain();
  const a = await app.hit('/t/kafka');
  assert.equal(a.body, `${RUN}-plain,1234567890123,1,1`);
  assert.deepEqual(a.names, [`Kafka 보내기 ${RUN}-plain`, `Kafka 보내기 ${RUN}-plain`]);
  each(a, 'kafka', AT.kafka);
  for (const s of a.api) assert.ok(s.el >= 40, '모아 보내느라 기다린 시간까지: ' + s.el);
  const c = await app.hit('/t/kafka-callback');
  assert.equal(c.body, `${RUN}-plain,null,true`); assert.ok(c.api[0].el >= 40, String(c.api[0].el));
  const b = await app.hit('/t/kafka-big');
  assert.equal(b.body, 'RecordTooLargeException,RecordTooLargeException'); assert.equal(b.api.length, 1); assert.ok(b.api[0].err, JSON.stringify(b.api));
});

test('한꺼번에 들어온 요청 60건: 구간이 서로 섞이지 않고, 요청 밖에서 부른 것은 남지 않는다', async (t) => {
  if (noAll(t)) return;
  const app = await plain();
  await app.hit('/t/let');
  const was = app.all().filter((x) => x.service === 'GET /t/mix').length;
  const ids = Array.from({ length: 60 }, (_, i) => String.fromCharCode(103 + (i % 18)) + String.fromCharCode(103 + Math.floor(i / 18)));
  const r = await Promise.all(ids.map(async (i) => (await fetch(`${app.base}/t/mix?i=${i}`)).text()));
  assert.deepEqual(r, ids);
  const all = await until(() => { const l = app.all().filter((x) => x.service === 'GET /t/mix'); return l.length >= was + 60 ? l.slice(was) : null; }, 20000);
  assert.ok(all, '60건이 모두 와야 한다');
  const mine = all.map((x) => { const api = x.steps.filter((s) => s.t === 'api'); assert.equal(api.length, 4, JSON.stringify(api)); for (const s of api) assert.ok(s.el > 0 && !s.err, JSON.stringify(s)); return /mix-(\w+)x$/.exec(api[0].name)[1]; });
  assert.deepEqual(mine.sort(), ids.slice().sort());
  assert.ok(!JSON.stringify(app.all()).includes('outside'));
});

test('Spring AMQP(@RabbitListener): 메시지마다 요청 한 건, 처리하며 부른 것이 구간으로, 예외는 실패로 남고 원래대로 처리된다', async (t) => {
  if (noSpring(t)) return;
  const app = await spring(), R = RUN + 'sp';
  const a = await app.hit('/s/rabbit');
  assert.deepEqual(a.names, [`RabbitMQ 보내기 ${R}.s`]); each(a, 'rabbitmq', await rabbitAt());
  const got = await app.taken(a.tx, a.api[0]);
  assert.equal(got && got.service, `RabbitMQ 받기 ${R}.s`); assert.equal(got.error, null); assert.ok(!got.ip && !got.http);
  assert.deepEqual(got.steps.filter((s) => s.t === 'api').map((s) => s.name), [`Redis SET ${R}:r:?`, `MongoDB insert ${R}.got`]); clean(got);
  assert.ok(got.steps.some((s) => s.t === 'method' && /good/.test(s.name)), '함수 흐름도 나온다: ' + JSON.stringify(got.steps));
  const b = await app.hit('/s/rabbit-bad');
  const bad = await app.taken(b.tx, b.api[0]);
  assert.equal(bad && bad.error, '재고 없음'); assert.ok(await app.seen(/^dead:나쁜본문$/), '실패한 메시지는 원래대로 거절되어 넘어간다');
  const y = await app.hit('/s/rabbit-retry');
  const twice = await app.taken(y.tx, y.api[0]);
  assert.equal(twice && twice.error, '재고 없음', 'Spring 이 두 번 감싼 예외에서도 원래 까닭을 적는다'); assert.equal(twice.steps.filter((s) => s.t === 'api').length, 2, '그 자리에서 다시 한 것은 같은 요청 안에 있다');
  const before = app.all().length;
  const rpc = await app.hit('/s/rpc');
  assert.equal(rpc.body, '답 물음');
  const asked = await app.taken(rpc.tx, rpc.api[0]);
  assert.equal(asked && asked.service, `RabbitMQ 받기 ${R}.rpc`);
  assert.deepEqual(asked.steps.filter((s) => s.t === 'api').map((s) => s.name), ['RabbitMQ 보내기 amq.rabbitmq.reply-to']);
  await sleep(1500);
  assert.ok(!app.all().slice(before).some((x) => x.service.includes('reply-to')), '물어보고 받은 답은 요청으로 세지 않는다');
});

test('Spring Kafka(@KafkaListener): 하나씩 · 묶음 · 실패와 다시 받기', async (t) => {
  if (noSpring(t)) return;
  const app = await spring(), R = RUN + 'sp';
  const a = await app.hit('/s/kafka');
  assert.equal(a.body, 'ok'); assert.deepEqual(a.names, [`Kafka 보내기 ${R}-one`]); each(a, 'kafka', AT.kafka);
  const got = await app.taken(a.tx, a.api[0]);
  assert.equal(got && got.service, `Kafka 받기 ${R}-one`); assert.equal(got.error, null); assert.ok(!got.ip && !got.http);
  assert.deepEqual(got.steps.filter((s) => s.t === 'api').map((s) => s.name), [`Redis GET ${R}:k:?`]); clean(got);
  const m = await app.hit('/s/kafka-many');
  assert.equal(m.api.length, 3);
  const batch = await app.taken(m.tx, m.api[0]);
  assert.equal(batch && batch.service, `Kafka 받기 ${R}-many`, '묶음은 요청 한 건이고 첫 메시지에 잇는다'); assert.deepEqual(batch.steps.filter((s) => s.t === 'api').map((s) => s.name), [`Redis EXISTS ${R}:batch`]);
  const f = await app.hit('/s/kafka-fail');
  assert.ok(await app.seen(/^recovered:나쁜본문:IllegalArgumentException:받을 수 없음$/), '실패는 원래대로 다시 받기와 에러 처리로 간다');
  const bad = await until(() => { const l = app.all().filter((x) => x.trace === f.tx.trace && x.service === `Kafka 받기 ${R}-fail`); return l.length >= 2 ? l : null; }, 15000);
  assert.equal(bad && bad.length, 2, '한 번 받고 한 번 다시 받았다'); for (const x of bad) assert.equal(x.error, '받을 수 없음');
});

test('Spring Data Redis · MongoTemplate: 묶음은 한 줄, 자바 직렬화된 키도 읽고, 에러의 글에 값이 남지 않는다', async (t) => {
  if (noSpring(t)) return;
  const app = await spring(), R = RUN + 'sp';
  const a = await app.hit('/s/redis');
  assert.equal(a.body, '비밀값'); assert.deepEqual(a.names, [`Redis SET ${R}:user:?`, `Redis SET ${R}:raw:?`, `Redis GET ${R}:user:?`]); each(a, 'redis', AT.redis);
  const p = await app.hit('/s/redis-pipe');
  assert.equal(p.body, '5'); assert.deepEqual(p.names, ['Redis PIPELINE (5개)']); each(p, 'redis', AT.redis);
  const m = await app.hit('/s/redis-multi');
  assert.equal(m.body, '2'); assert.deepEqual(m.names, ['Redis MULTI (2개)']); each(m, 'redis', AT.redis);
  const g = await app.hit('/s/mongo');
  assert.equal(g.body, '1'); assert.match(g.names[0], /^MongoDB (update|insert) /); assert.equal(g.names.at(-1), `MongoDB find ${R}.people`); each(g, 'mongodb', AT.mongo);
  const d = await app.hit('/s/mongo-dup');
  assert.equal(d.body, 'dup'); assert.equal(d.api[1].err, 'MongoDB 쓰기 실패 (코드 11000 · 중복된 값)'); each(d, 'mongodb', AT.mongo);
  const x = await app.hit('/s/mongo-throw');
  assert.equal(x.status, 500); assert.ok(x.tx.error, JSON.stringify(x.tx)); each(x, 'mongodb', AT.mongo);
});

test('Spring: 메시지 200건을 한꺼번에 보내도 하나하나 제 흐름에 이어진다', async (t) => {
  if (noSpring(t)) return;
  const app = await spring();
  const old = new Set(app.all().map((x) => x.id));
  const N = 100;
  const r = await Promise.all(Array.from({ length: N * 2 }, async (_, i) => (await fetch(`${app.base}/s/${i % 2 ? 'kafka' : 'rabbit'}?v=n${i}`)).status));
  assert.ok(r.every((s) => s === 200));
  const pairs = await until(() => {
    const all = app.all().filter((x) => !old.has(x.id)), sent = all.filter((x) => /^GET \/s\/(kafka|rabbit)$/.test(x.service)), got = all.filter((x) => / 받기 /.test(x.service));
    return sent.length >= N * 2 && got.length >= N * 2 ? { sent, got } : null;
  }, 40000);
  assert.ok(pairs, '보낸 요청과 받은 기록이 모두 와야 한다');
  const by = new Map(pairs.sent.map((x) => [x.trace, x]));
  assert.equal(by.size, N * 2, '요청마다 추적 번호가 다르다');
  for (const g of pairs.got) {
    const s = by.get(g.trace);
    assert.ok(s, g.service); assert.equal(g.parent, s.id + s.steps.findIndex((x) => x.t === 'api').toString(16).padStart(4, '0'));
    assert.equal(g.steps.filter((x) => x.t === 'api').length, g.service.startsWith('Kafka') ? 1 : 2, JSON.stringify(g.steps));
    by.delete(g.trace);
  }
  assert.equal(by.size, 0);
});

test('WATCHING_MQ=0 이면 캐시 · 큐 호출은 남기지 않고 요청은 그대로 기록한다', async (t) => {
  if (noRedis(t)) return;
  process.env.WATCHING_MQ = '0';
  let app;
  try {
    app = await boot('msg-off', MSG, 'MsgDemo', '==MSG-DEMO-UP==', (port) => [String(port), RUN + 'off', AT.redis, AT.rabbit, AT.mongo, AT.kafka, 'redis']);
  } finally { delete process.env.WATCHING_MQ; }
  const a = await app.hit('/t/jedis');
  assert.equal(a.body, '비밀값');
  assert.deepEqual(a.names, []);
});
