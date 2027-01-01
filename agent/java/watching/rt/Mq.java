// Redis · MongoDB · RabbitMQ · Kafka 를 계측한 코드가 부르는 곳 (Hooks 를 거쳐 들어온다).
//
//   - 부르는 것은 요청의 구간으로 남긴다: "Redis GET user:?" · "MongoDB find shop.users" · "RabbitMQ 보내기 orders" · "Kafka 보내기 orders"
//   - 받은 메시지 하나를 처리하는 것은 요청 한 건으로 남긴다: "RabbitMQ 받기 orders" · "Kafka 받기 orders"
//     보낸 쪽이 메시지 머리글에 실은 추적 번호(traceparent)로 두 기록이 이어진다
//   - 값 · 검색 조건 · 메시지 본문은 남기지 않는다. Redis 는 키의 모양만 남긴다 (Node.js 에이전트의 agent/node/mq.js 와 같은 규칙)
//
// 라이브러리 클래스는 부트스트랩에서 보이지 않으므로 메서드 이름으로 찾아 부르고, 찾은 것은 기억해 둔다.
package watching.rt;

import java.lang.reflect.Field;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BiConsumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import watching.rt.Hooks.Pending;
import watching.rt.Hooks.State;
import watching.rt.Hooks.Step;
import watching.rt.Hooks.Tx;
import watching.rt.Hooks.WeakMap;

final class Mq {
  private Mq() { }

  static final String REDIS = "redis", MONGODB = "mongodb", RABBITMQ = "rabbitmq", KAFKA = "kafka";
  static final WeakMap ADDR = new WeakMap(); // 연결 · 보내는 객체 → "주소:포트"

  // =====================================================================
  // 들어갈 때
  // =====================================================================

  static Object enter(State s, int kind, Object self, Object a0, Object a1) throws Exception {
    if (kind == Hooks.RABBITLISTEN) return s.tx != null ? null : rabbitListen(s, a1);
    if (kind == Hooks.KAFKAGOT) return s.tx != null ? null : kafkaGot(s, a0);
    if (kind == Hooks.JMSLISTEN) {
      if (s.tx != null || s.passing || self == null) return null;
      String bean = self.getClass().getName().replaceFirst("\\$\\$.*", "").replaceFirst("^.*\\.", "");
      if (jmsIgnored(bean)) { Object tp = jmsTp(a0); s.passing = true; s.carry = tp == null ? null : tp.toString(); return Hooks.PASSING; }
      return receive(s, kind, "JMS 받기 " + bean, jmsTp(a0));
    }
    Tx tx = s.tx;
    if (tx == null) return null; // 요청 밖에서 부른 것은 기록하지 않는다
    if (s.apiDepth > 0) {
      Step cur = tx.current;
      if (cur != null && !cur.named && cur.kind != null) {
        if (kind == Hooks.MONGO) { String[] n = mongoName(self, a0); if (n != null) { cur.name = n[0]; cur.target = n[1]; cur.named = true; } }
        else if (kind == Hooks.JSEND) { String n = jedisName(a0); if (!n.isEmpty()) { cur.name = n; cur.named = true; } }
      }
      s.apiDepth++;
      return Hooks.NESTED_API;
    }
    switch (kind) {
      case Hooks.JEDIS: { String n = jedisName(a0); return n.isEmpty() ? null : step(s, tx, REDIS, n, jedisAt(self)); }
      case Hooks.JCALL: { Step st = step(s, tx, REDIS, "Redis ?", jedisAt(field(self, "connection"))); st.named = false; return st; }
      case Hooks.JPIPE: case Hooks.JEXEC: {
        int n = queued(self);
        if (n == 0 && kind == Hooks.JPIPE) return null;
        Object conn = field(self, "connection");
        Step st = step(s, tx, REDIS, bundle(kind == Hooks.JEXEC, n), conn == null ? "redis cluster" : jedisAt(conn));
        st.many = true;
        return st;
      }
      case Hooks.LETTUCE: return lettuce(s, tx, self, a0);
      case Hooks.LETMANY: return a0 instanceof Collection ? lettuceMany(s, tx, self, ((Collection<?>) a0).toArray()) : null;
      case Hooks.LETFLUSH: {
        Lettuce l = tx.lettuce;
        if (l == null || l.heldOn != self || l.held.isEmpty()) return null;
        Object[] all = l.held.toArray();
        l.held.clear();
        return lettuceMany(s, tx, self, all);
      }
      case Hooks.PIPEOPEN: { Lettuce l = lettuceOf(tx); if (!l.pipe) { l.pipe = true; l.pipeN = 0; l.at = "redis"; } return null; }
      case Hooks.PIPECLOSE: {
        Lettuce l = tx.lettuce;
        if (l == null || !l.pipe) return null;
        l.pipe = false;
        if (l.pipeN == 0) return null;
        Step st = step(s, tx, REDIS, bundle(false, l.pipeN), l.at);
        st.many = true;
        return st;
      }
      case Hooks.MONGOOP: { Step st = step(s, tx, MONGODB, mongoGuess(a0), MONGODB); st.named = false; return st; }
      case Hooks.MONGO: { // 커서를 넘기며 더 읽는 것(getMore)처럼, 바깥의 실행 없이 바로 보내는 명령
        String[] n = mongoName(self, a0);
        if (n == null) return null;
        return step(s, tx, MONGODB, n[0], n[1]);
      }
      default: return null;
    }
  }

  // 인자를 모두 받는 것. a 를 바꾸면 원래 메서드에 바뀐 인자가 들어간다 (WatchingWeaver.swaps 가 정한 자리만)
  static Object enterAll(State s, int kind, Object self, Object[] a) throws Exception {
    switch (kind) {
      case Hooks.RABBITSUB: return rabbitSub(a);
      case Hooks.RABBITGOT: return s.tx != null ? null : rabbitGot(s, self, a);
      case Hooks.LETAUTO: if (Boolean.FALSE.equals(a[0])) { HOLDS.put(self, Boolean.TRUE); holding = true; } else if (holding) HOLDS.put(self, Boolean.FALSE); return null;
      default:
    }
    Tx tx = s.tx;
    if (tx == null && kind == Hooks.JMSSEND && s.carry != null) { setJmsTp(a[1], s.carry); return null; }
    if (tx == null) return null;
    if (s.apiDepth > 0) { s.apiDepth++; return Hooks.NESTED_API; }
    if (kind == Hooks.JMSSEND) { // doSendx(destination, message, ...)
      String to = str(get(a[0], "getAddress"));
      Step st = step(s, tx, "jms", "JMS 보내기 " + Hooks.cut(to, 200), "jms");
      setJmsTp(a[1], Hooks.token(tx, st));
      return st;
    }
    if (kind == Hooks.RABBITPUB) {
      String ex = str(a[0]), key = queueName(str(a[1]));
      Step st = step(s, tx, RABBITMQ, "RabbitMQ 보내기 " + Hooks.cut(ex.isEmpty() ? key : key.isEmpty() ? ex : ex + "/" + key, 200), rabbitAt(self));
      try { a[4] = rabbitProps(self, a[4], Hooks.token(tx, st)); } catch (Throwable e) { } // 싣지 못해도 보내기는 그대로 한다
      return st;
    }
    if (kind == Hooks.KAFKASEND && a[0] != null) {
      Step st = step(s, tx, KAFKA, "Kafka 보내기 " + Hooks.cut(str(get(a[0], "topic")), 200), kafkaAt(self));
      try { a[0] = kafkaRecord(a[0], Hooks.token(tx, st)); } catch (Throwable e) { }
      try {
        Class<?> cb = Class.forName("org.apache.kafka.clients.producer.Callback", false, self.getClass().getClassLoader());
        Pending p = new Pending(st, tx);
        a[1] = Proxy.newProxyInstance(cb.getClassLoader(), new Class<?>[] { cb }, new Sent(p, a[1]));
        st.pending = p;
      } catch (Throwable e) { }
      return st;
    }
    return null;
  }

  static Step step(State s, Tx tx, String kind, String name, String target) {
    Step st = Hooks.begin(s, tx, "api", name, target);
    st.kind = kind;
    st.named = true;
    s.apiDepth = 1;
    return st;
  }

  // =====================================================================
  // 나올 때
  // =====================================================================

  static void close(State s, Step st, Object result, Throwable t) {
    long ns = System.nanoTime() - st.t0;
    s.apiDepth = 0;
    Tx tx = s.tx;
    if (tx == null) return;
    tx.current = st.outer;
    st.outer = null;
    if (!st.named && (t == null || st.kind == REDIS)) { drop(tx, st); return; } // 살아 있는지만 물은 것(ping · hello) · 남기지 않는 명령
    st.el = Hooks.ms2(ns);
    tx.apiNs += ns;
    tx.apiCount++;
    Pending p = st.pending;
    if (t != null) {
      if (p != null) synchronized (p) { p.done = true; }
      if (isA(t, "redis.clients.jedis.exceptions.JedisRedirectionException")) return; // 클러스터가 다른 노드를 알려 준 것. 곧 다시 보낸다
      st.err = why(t);
      st.stack = Hooks.stack(t);
      tx.lastErr = t;
      if (!st.named) { Matcher m = MONGO_AT.matcher(String.valueOf(t.getMessage())); if (m.find()) st.target = m.group(1); }
      return;
    }
    if (p != null) {
      synchronized (p) {
        p.counted = ns;
        if (p.done) { st.el = p.el; if (p.ns > ns) tx.apiAsync.addAndGet(p.ns - ns); }
        else if (st.kind == REDIS) tx.wait = st;
      }
    } else if (st.many) {
      Throwable bad = firstBad(result);
      if (bad != null) st.err = why(bad);
    }
  }

  // 응답이 나중에 온 것. closing: 요청을 마치는 중 (요청이 끝난 뒤에 온 응답은 적지 않는다)
  static void arrived(Pending p, Throwable t, boolean closing) {
    try {
      Step st = p.st;
      synchronized (p) {
        if (p.done || p.tx.over && !closing) return;
        p.done = true;
        p.ns = System.nanoTime() - st.t0;
        p.el = Hooks.ms2(p.ns);
        if (p.counted >= 0) { st.el = p.el; if (p.ns > p.counted) p.tx.apiAsync.addAndGet(p.ns - p.counted); }
        if (p.tx.wait == st) p.tx.wait = null;
        if (t != null) st.err = why(t);
      }
    } catch (Throwable e) { }
  }

  // 요청이 끝날 때: 응답은 왔는데 알림이 아직 돌지 않은 것을 마무리한다 (기다리던 스레드가 알림보다 먼저 깨어날 수 있다)
  static void settle(Tx tx) {
    ArrayList<Pending> open = tx.open;
    if (open == null) return;
    tx.open = null;
    for (Pending p : open) {
      if (p.done || p.fut == null) continue;
      try {
        Throwable bad = null;
        boolean all = true;
        for (Object f : p.fut) {
          if (!Boolean.TRUE.equals(get(f, "isDone"))) { all = false; break; }
          if (bad == null && f instanceof CompletableFuture) {
            try { ((CompletableFuture<?>) f).getNow(null); } catch (CompletionException e) { bad = e.getCause() == null ? e : e.getCause(); } catch (CancellationException e) { bad = e; }
          }
        }
        if (all) arrived(p, bad, true);
      } catch (Throwable e) { }
    }
  }

  // 구간을 없던 것으로 한다. 안쪽에 다른 구간이 없을 때만 부른다
  static void drop(Tx tx, Step st) {
    int last = tx.steps.size() - 1;
    if (st.i < 0) { if (tx.more > 0) tx.more--; return; }
    if (st.i != last || tx.steps.get(last) != st) return;
    tx.steps.remove(last);
    Step up = tx.mcur;
    if (up != null) { if (up.last == st) { up.last = null; up.kids--; } } else if (tx.mlast == st) tx.mlast = null;
  }

  static Throwable firstBad(Object result) {
    if (!(result instanceof Iterable)) return null;
    for (Object o : (Iterable<?>) result) if (o instanceof Throwable) return (Throwable) o;
    return null;
  }

  // =====================================================================
  // 에러의 글: 라이브러리가 값을 섞어 보내는 자리를 가린다
  // =====================================================================
  static final Pattern MONGO_AT = Pattern.compile("address=([^,}\\s]+)");
  static final Pattern QUOTED = Pattern.compile("\"[^\"]*\"");

  static String why(Throwable t) {
    if (t instanceof CancellationException) return "응답을 받기 전에 취소됨 (시간 초과 등)";
    return Hooks.message(t);
  }

  static String mask(Throwable t, String m) {
    if (m == null) return null;
    try {
      if (t.getClass().getName().startsWith("com.mongodb.") && isA(t, "com.mongodb.MongoServerException")) {
        if (isA(t, "com.mongodb.MongoWriteException") || isA(t, "com.mongodb.MongoBulkWriteException") || isA(t, "com.mongodb.WriteConcernException")) {
          Object list = get(t, "getWriteErrors"), first = list instanceof List && !((List<?>) list).isEmpty() ? ((List<?>) list).get(0) : t;
          Object code = get(first, "getCode");
          return "MongoDB 쓰기 실패 (코드 " + code + (Integer.valueOf(11000).equals(code) ? " · 중복된 값" : "") + ")"; // 서버의 글에는 값이 들어 있다
        }
        m = QUOTED.matcher(braces(before(m, " The full response is", ""))).replaceAll("\"?\"");
      }
      m = before(m, "dup key: ", "dup key: {?}");
      m = before(m, "with args beginning with: ", "with args beginning with: ?"); // Redis: 모르는 명령
      m = before(m, "[payload=", "[payload=?]"); // Spring: 메시지 본문을 함수의 인자로 바꾸지 못했다
      int a = m.indexOf("(String)\""), b = a < 0 ? -1 : m.indexOf("\"; line", a + 9); // Jackson: 읽던 본문
      if (b > 0) m = m.substring(0, a + 9) + "?" + m.substring(b);
      return m;
    } catch (Throwable e) {
      return t.getClass().getName();
    }
  }
  static String before(String m, String mark, String then) { int i = m.indexOf(mark); return i < 0 ? m : m.substring(0, i) + then; }
  static String braces(String m) { // { ... } 의 안쪽을 지운다
    if (m.indexOf('{') < 0) return m;
    StringBuilder o = new StringBuilder();
    int d = 0;
    for (int i = 0; i < m.length(); i++) {
      char c = m.charAt(i);
      if (c == '{') { if (d++ == 0) o.append("{?}"); } else if (c == '}') { if (d > 0) d--; else o.append(c); } else if (d == 0) o.append(c);
    }
    return o.toString();
  }

  // =====================================================================
  // Redis
  // =====================================================================
  static final Pattern AT = Pattern.compile("[^:/|]*@[^:/|]*"), UUID = Pattern.compile("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"),
    LONG = Pattern.compile("[^:/|.\\-_]{12,}"), HEX = Pattern.compile("[0-9a-fA-F]{8,}"), NUM = Pattern.compile("[0-9]+"), MANY = Pattern.compile("\\?+");
  static final Set<String> QUIET = new HashSet<String>(Arrays.asList("AUTH", "HELLO", "SELECT", "CLIENT", "READONLY", "INFO", "QUIT", "ASKING", "SUBSCRIBE", "PSUBSCRIBE", "SSUBSCRIBE", "UNSUBSCRIBE", "PUNSUBSCRIBE", "SUNSUBSCRIBE", "MONITOR"));
  static final Set<String> NOKEY = new HashSet<String>(Arrays.asList("SCAN", "ECHO", "XREAD", "XREADGROUP", "WAIT", "SCRIPT", "FUNCTION", "CONFIG", "ACL", "PING", "COMMAND", "CLUSTER", "LATENCY", "SLOWLOG", "DEBUG", "MODULE"));
  static final Set<String> EVAL = new HashSet<String>(Arrays.asList("EVAL", "EVALSHA", "EVAL_RO", "EVALSHA_RO", "FCALL", "FCALL_RO"));

  // 키에 섞인 사용자 정보(번호 · 메일 주소 · 세션 값)를 가린다. agent/node/mq.js 의 keyShape 와 같은 규칙이다
  static String keyShape(String k) {
    k = Hooks.cut(k, 400);
    if (k.indexOf('@') >= 0) k = AT.matcher(k).replaceAll("?");
    if (k.length() >= 36) k = UUID.matcher(k).replaceAll("?");
    if (k.length() >= 12) {
      Matcher m = LONG.matcher(k);
      StringBuffer b = new StringBuffer();
      while (m.find()) { String p = m.group(); m.appendReplacement(b, p.length() >= 20 || NUM.matcher(p).find() ? "?" : Matcher.quoteReplacement(p)); }
      k = m.appendTail(b).toString();
    }
    if (k.length() >= 8) k = HEX.matcher(k).replaceAll("?");
    return Hooks.cut(MANY.matcher(NUM.matcher(k).replaceAll("?")).replaceAll("?"), 80);
  }

  static String keyText(byte[] b) {
    if (b == null) return null;
    int from = 0;
    if (b.length > 4 && b[0] == (byte) 0xac && b[1] == (byte) 0xed) { // Spring RedisTemplate 의 기본 모양(자바 직렬화): 글자 하나로 된 키만 읽는다
      if (b[4] != 0x74 || b.length < 7) return null;
      from = 7;
    }
    StringBuilder o = new StringBuilder(Hooks.cut(new String(b, from, Math.min(b.length - from, 1600), StandardCharsets.UTF_8), 400));
    for (int i = 0; i < o.length(); i++) { char c = o.charAt(i); if (c < 0x20 || c == 0x7f || c == 0xfffd) o.setCharAt(i, '?'); }
    return o.toString();
  }

  // 명령과 키 → "Redis GET user:?". 남기지 않을 명령이면 ""
  static String redisName(String cmd, byte[] key) {
    if (QUIET.contains(cmd)) return "";
    String k = key == null || NOKEY.contains(cmd) ? null : keyText(key);
    return k == null ? "Redis " + cmd : "Redis " + cmd + " " + keyShape(k);
  }
  static String verb(byte[] raw) { return raw == null ? "?" : Hooks.cut(new String(raw, StandardCharsets.UTF_8).toUpperCase(java.util.Locale.ROOT), 40); }
  static String bundle(boolean multi, int n) { return "Redis " + (multi ? "MULTI" : "PIPELINE") + " (" + n + "개)"; }

  // ---------- Jedis 4 · 5 ----------
  static String jedisName(Object a0) {
    Object args = a0 instanceof Iterable ? a0 : get(a0, "getArguments"); // CommandArguments 또는 그것을 담은 CommandObject
    byte[][] v = new byte[4][];
    int n = 0;
    if (args instanceof Iterable) for (Object r : (Iterable<?>) args) { Object b = get(r, "getRaw"); v[n] = b instanceof byte[] ? (byte[]) b : null; if (++n == 4) break; }
    String c = verb(v[0]);
    byte[] key = v[1];
    if (EVAL.contains(c)) key = v[2] != null && !new String(v[2], StandardCharsets.UTF_8).equals("0") ? v[3] : null; // 첫 인자는 스크립트라 남기지 않는다
    return redisName(c, key);
  }
  static String jedisAt(Object conn) {
    if (conn == null) return REDIS;
    Object at = ADDR.get(conn);
    if (at != null) return (String) at;
    Object hp = get(field(conn, "socketFactory"), "getHostAndPort"), port = get(hp, "getPort");
    if (hp == null) return REDIS;
    String v = at(str(get(hp, "getHost")), port instanceof Integer ? (Integer) port : 6379);
    ADDR.put(conn, v);
    return v;
  }
  static int queued(Object pipe) { // 묶음에 담아 둔 명령 수. 클러스터는 노드마다 따로 담겨 있다
    Object q = field(pipe, "pipelinedResponses");
    if (q instanceof Collection) return ((Collection<?>) q).size();
    int n = 0;
    if (q instanceof Map) for (Object v : ((Map<?, ?>) q).values()) if (v instanceof Collection) n += ((Collection<?>) v).size();
    return n;
  }

  // ---------- Lettuce 6 ----------
  // 기다리는 방식(sync)도 안에서는 모두 "보내고 나서 기다리는" 한 길을 지난다. 응답이 왔다는 알림에서 걸린 시간을 적는다.
  static final class Lettuce {
    Object multi; int n; // MULTI 를 보낸 연결 · 그 뒤로 보낸 명령 수
    boolean pipe; int pipeN; String at; // Spring Data Redis 의 openPipeline 과 closePipeline 사이
    Object heldOn; final ArrayList<Object> held = new ArrayList<Object>(); // setAutoFlushCommands(false) 뒤로 모아 둔 명령
  }
  static Lettuce lettuceOf(Tx tx) { return tx.lettuce == null ? tx.lettuce = new Lettuce() : tx.lettuce; }
  static final WeakMap HOLDS = new WeakMap(); // 연결 → 명령을 모아 두었다 한꺼번에 보내는 중인가
  static volatile boolean holding;

  static Object lettuce(State s, Tx tx, Object conn, Object cmd) {
    if (cmd == null) return null;
    String c = lettuceVerb(cmd);
    Lettuce l = tx.lettuce;
    if (c.equals("MULTI")) { l = lettuceOf(tx); l.multi = conn; l.n = 0; return null; }
    String name = null;
    if (l != null && l.multi == conn) {
      if (c.equals("DISCARD")) { l.multi = null; return null; }
      if (!c.equals("EXEC")) { l.n++; return null; }
      l.multi = null;
      name = bundle(true, l.n);
    }
    if (l != null && l.pipe) { l.pipeN += name == null ? 1 : l.n; l.at = lettuceAt(conn); return null; }
    if (holding && Boolean.TRUE.equals(HOLDS.get(conn))) {
      l = lettuceOf(tx);
      if (l.heldOn != conn) { l.heldOn = conn; l.held.clear(); }
      if (l.held.size() < 20000) l.held.add(cmd);
      return null;
    }
    if (name == null) {
      Object args = get(cmd, "getArgs"), key = args == null || NOKEY.contains(c) ? null : get(args, "getFirstEncodedKey"); // EVAL 도 스크립트가 아니라 첫 키를 준다
      byte[] b = null;
      if (key instanceof ByteBuffer) { ByteBuffer d = ((ByteBuffer) key).duplicate(); b = new byte[Math.min(d.remaining(), 1600)]; d.get(b); }
      name = redisName(c, b);
      if (name.isEmpty()) return null;
    }
    Step st = step(s, tx, REDIS, name, lettuceAt(conn));
    watch(st, tx, new Object[] { cmd });
    return st;
  }

  static Object lettuceMany(State s, Tx tx, Object conn, Object[] cmds) {
    if (cmds.length == 0) return null;
    boolean multi = false;
    int n = 0;
    for (Object c : cmds) { String v = lettuceVerb(c); if (v.equals("MULTI")) multi = true; else if (!v.equals("EXEC")) n++; }
    Lettuce l = tx.lettuce;
    if (l != null && l.pipe) { l.pipeN += n; l.at = lettuceAt(conn); return null; }
    Step st = step(s, tx, REDIS, bundle(multi, n), lettuceAt(conn));
    watch(st, tx, cmds);
    return st;
  }

  // 명령이 모두 끝나면 알려 달라고 걸어 둔다. 돌려줄 객체는 그대로 두고 지켜보기만 한다
  static void watch(Step st, Tx tx, Object[] cmds) {
    Pending p = new Pending(st, tx);
    Answers a = new Answers(p, cmds.length);
    int on = 0;
    for (Object c : cmds) {
      Method m = ON_COMPLETE.get(c.getClass())[0];
      if (m == null) { a.accept(null, null); continue; }
      try { m.invoke(c, a); on++; } catch (Throwable e) { a.accept(null, null); }
    }
    if (on == 0) return;
    p.fut = cmds;
    st.pending = p;
    if (tx.open == null) tx.open = new ArrayList<Pending>();
    if (tx.open.size() < 1000) tx.open.add(p);
  }
  static final class Answers implements BiConsumer<Object, Throwable> {
    final Pending p; final AtomicInteger left; volatile Throwable bad;
    Answers(Pending p, int n) { this.p = p; left = new AtomicInteger(n); }
    @Override public void accept(Object v, Throwable t) {
      if (t == null && v != null && p.st.name.startsWith("Redis MULTI")) try { t = firstBad(v); } catch (Throwable e) { } // EXEC 의 답 안에 든 실패
      if (t != null && bad == null) bad = t instanceof CompletionException && t.getCause() != null ? t.getCause() : t;
      if (left.decrementAndGet() == 0) arrived(p, bad, false);
    }
  }
  static final ClassValue<Method[]> ON_COMPLETE = new ClassValue<Method[]>() {
    @Override protected Method[] computeValue(Class<?> c) {
      Class<?> i = Hooks.iface(c, ".core.protocol.CompleteableCommand");
      return new Method[] { i == null ? null : Hooks.maybe(i, "onComplete", BiConsumer.class) };
    }
  };

  static String lettuceVerb(Object cmd) { Object b = get(get(cmd, "getType"), "getBytes"); return verb(b instanceof byte[] ? (byte[]) b : null); }

  // 연결 → 쓰는 객체 → 네트워크 통로 → 접속한 주소
  static String lettuceAt(Object conn) {
    Object at = ADDR.get(conn);
    if (at != null) return (String) at;
    Object w = get(conn, "getChannelWriter");
    for (int i = 0; i < 5 && w != null; i++) {
      Object ch = field(w, "channel");
      if (ch != null) {
        Object a = get(ch, "remoteAddress");
        if (!(a instanceof java.net.InetSocketAddress)) return a == null ? REDIS : Hooks.cut(a.toString(), 100);
        String v = at(((java.net.InetSocketAddress) a).getHostString(), ((java.net.InetSocketAddress) a).getPort());
        ADDR.put(conn, v);
        return v;
      }
      Object in = field(w, "delegate");
      w = in != null ? in : field(w, "defaultWriter"); // 시간 제한을 거는 껍데기 · 클러스터
    }
    return REDIS;
  }

  // =====================================================================
  // MongoDB (mongodb-driver-sync): 바깥의 실행(operation) 하나를 구간 하나로 잰다. 서버를 고르고 연결을 받는 시간도 들어간다.
  // 이름과 주소는 안에서 실제로 보내는 첫 명령에서 얻는다.
  // =====================================================================
  static final Set<String> MONGO_QUIET = new HashSet<String>(Arrays.asList("hello", "isMaster", "ismaster", "ping", "saslStart", "saslContinue", "endSessions", "killCursors", "getnonce", "authenticate", "buildInfo"));

  static String[] mongoName(Object conn, Object msg) {
    Object cmd = field(msg, "command");
    if (!(cmd instanceof Map) || ((Map<?, ?>) cmd).isEmpty()) return null;
    Map<?, ?> m = (Map<?, ?>) cmd;
    String verb = String.valueOf(m.keySet().iterator().next());
    if (MONGO_QUIET.contains(verb)) return null;
    Object coll = m.get(verb.equals("getMore") ? "collection" : verb), ns = field(msg, "namespace"), db = ns == null ? field(msg, "database") : get(ns, "getDatabaseName");
    coll = Boolean.TRUE.equals(get(coll, "isString")) ? get(get(coll, "asString"), "getValue") : null;
    Object ad = get(get(conn, "getDescription"), "getServerAddress"), port = get(ad, "getPort");
    return new String[] { "MongoDB " + Hooks.cut(verb, 60) + " " + Hooks.cut(str(db) + (coll == null ? "" : "." + coll), 200), ad == null ? MONGODB : at(str(get(ad, "getHost")), port instanceof Integer ? (Integer) port : 27017) };
  }
  // 서버에 닿지 못해 명령을 보내지도 못했을 때 쓸 이름: FindOperation → find
  static String mongoGuess(Object op) {
    String c = op.getClass().getSimpleName().replace("Operation", "");
    if (c.equals("MixedBulkWrite")) {
      Object l = get(op, "getWriteRequests"), type = l instanceof List && !((List<?>) l).isEmpty() ? get(((List<?>) l).get(0), "getType") : null;
      c = type == null ? "write" : type.toString().toLowerCase(java.util.Locale.ROOT).replace("replace", "update");
    } else if (c.startsWith("FindAnd")) c = "findAndModify";
    Object ns = field(op, "namespace"), full = ns == null ? field(op, "databaseName") : get(ns, "getFullName");
    return "MongoDB " + (c.isEmpty() ? "?" : Character.toLowerCase(c.charAt(0)) + c.substring(1)) + (full == null ? "" : " " + Hooks.cut(full.toString(), 200));
  }

  // =====================================================================
  // RabbitMQ
  // =====================================================================
  static final WeakMap QUEUES = new WeakMap(); // 받는 객체(Consumer) → Queues
  static final class Queues { volatile String first; final ConcurrentHashMap<String, String> byTag = new ConcurrentHashMap<String, String>(); }
  static final class Tag { final Queues q; final String queue; Tag(Queues q, String queue) { this.q = q; this.queue = queue; } }

  // 서버가 지어 준 이름은 접속할 때마다 달라 기능이 끝없이 늘어난다: 뒤쪽을 뗀다
  static String queueName(String q) { return q.startsWith("amq.gen-") ? "amq.gen-?" : q.startsWith("amq.rabbitmq.reply-to") ? "amq.rabbitmq.reply-to" : q; }

  static String rabbitAt(Object channel) {
    Object conn = get(channel, "getConnection");
    if (conn == null) return RABBITMQ;
    Object at = ADDR.get(conn);
    if (at != null) return (String) at;
    Object ip = get(conn, "getAddress"), port = get(conn, "getPort");
    if (!(ip instanceof java.net.InetAddress) || !(port instanceof Integer)) return RABBITMQ;
    String v = at(new java.net.InetSocketAddress((java.net.InetAddress) ip, (Integer) port).getHostString(), (Integer) port); // 이름을 새로 알아보지 않는다
    ADDR.put(conn, v);
    return v;
  }

  // 머리글에 추적 번호가 더 있는 새 속성을 만든다 (애플리케이션의 객체는 여러 스레드가 함께 쓸 수 있다)
  static Object rabbitProps(Object channel, Object props, String tp) throws Exception {
    Object old = props == null ? null : get(props, "getHeaders");
    if (old instanceof Map && ((Map<?, ?>) old).get(Hooks.TP) != null) return props;
    Object b = props == null ? Class.forName("com.rabbitmq.client.AMQP$BasicProperties$Builder", false, channel.getClass().getClassLoader()).getConstructor().newInstance() : get(props, "builder");
    Map<Object, Object> h = new LinkedHashMap<Object, Object>();
    if (old instanceof Map) h.putAll((Map<?, ?>) old);
    h.put(Hooks.TP, tp);
    b.getClass().getMethod("headers", Map.class).invoke(b, h);
    Object made = get(b, "build");
    return made != null && (props == null || props.getClass().isInstance(made)) ? made : props;
  }

  // basicConsume(queue, autoAck, consumerTag, noLocal, exclusive, arguments, callback): 어느 큐의 것인지 적어 둔다 (메시지에는 큐 이름이 없다)
  static Object rabbitSub(Object[] a) {
    if (a[6] == null || a[0] == null) return null;
    String queue = str(a[0]), tag = str(a[2]);
    Object old = QUEUES.get(a[6]);
    Queues q = old == null ? new Queues() : (Queues) old;
    if (q.first == null) q.first = queue;
    if (!tag.isEmpty() && q.byTag.size() < 1000) q.byTag.put(tag, queue);
    if (old == null) QUEUES.put(a[6], q);
    return new Tag(q, queue);
  }
  static void subscribed(Tag t, Object tag) { if (tag instanceof String && t.q.byTag.size() < 1000) t.q.byTag.put((String) tag, t.queue); }

  // Consumer.handleDelivery(consumerTag, envelope, properties, body)
  static Object rabbitGot(State s, Object self, Object[] a) {
    Object q = QUEUES.get(self);
    String queue = q == null ? null : a[0] == null ? null : ((Queues) q).byTag.get(a[0]);
    if (queue == null && q != null) queue = ((Queues) q).first;
    if (queue == null || queue.isEmpty()) queue = str(get(a[1], "getExchange"));
    if (queue.startsWith("amq.rabbitmq.reply-to")) return null; // 물어보고 받은 답: 처리 함수가 아니다
    Object h = get(a[2], "getHeaders");
    return receive(s, Hooks.RABBITGOT, "RabbitMQ 받기 " + Hooks.cut(queueName(queue), 200), h instanceof Map ? ((Map<?, ?>) h).get(Hooks.TP) : null);
  }

  static void setJmsTp(Object message, String tp) { // 싣지 못해도 보내기는 그대로 한다
    try { Hooks.callWith(message, "setStringProperty", new Class<?>[] { String.class, String.class }, Hooks.JMS_TP, tp); } catch (Throwable e) { }
  }
  static boolean jmsIgnored(String bean) {
    for (String p : Hooks.jmsIgnore) if (p.endsWith("*") ? bean.startsWith(p.substring(0, p.length() - 1)) : bean.equals(p)) return true;
    return false;
  }

  // 보낸 쪽이 실어 둔 추적 번호 (없으면 null)
  static Object jmsTp(Object message) {
    try { return message == null ? null : Hooks.callWith(message, "getStringProperty", new Class<?>[] { String.class }, Hooks.JMS_TP); } catch (Throwable e) { return null; }
  }

  // Spring AMQP 의 컨테이너가 받은 메시지(또는 그 묶음)를 @RabbitListener 에 건네는 자리
  static Object rabbitListen(State s, Object data) {
    Collection<?> all = data instanceof Collection ? (Collection<?>) data : java.util.Collections.singletonList(data);
    String queue = null;
    Object tp = null;
    for (Object m : all) {
      Object p = get(m, "getMessageProperties");
      if (queue == null) queue = str(get(p, "getConsumerQueue"));
      Object h = get(p, "getHeaders");
      if (h instanceof Map && (tp = ((Map<?, ?>) h).get(Hooks.TP)) != null) break;
    }
    if (queue == null || queue.startsWith("amq.rabbitmq.reply-to")) return null;
    return receive(s, Hooks.RABBITLISTEN, "RabbitMQ 받기 " + Hooks.cut(queueName(queue), 200), tp);
  }

  // =====================================================================
  // Kafka
  // =====================================================================
  static String kafkaAt(Object producer) {
    Object at = ADDR.get(producer);
    if (at != null) return (String) at;
    String v = KAFKA;
    try {
      Object cfg = field(producer, "producerConfig"), l = cfg == null ? null : cfg.getClass().getMethod("getList", String.class).invoke(cfg, "bootstrap.servers");
      if (l instanceof List && !((List<?>) l).isEmpty()) v = Hooks.cut(String.valueOf(((List<?>) l).get(0)), 100);
    } catch (Throwable e) { }
    ADDR.put(producer, v);
    return v;
  }

  // 머리글에 추적 번호가 더 있는 새 기록을 만든다
  static Object kafkaRecord(Object rec, String tp) throws Exception {
    Object hs = get(rec, "headers");
    Class<?> header = Class.forName("org.apache.kafka.common.header.Header", false, rec.getClass().getClassLoader());
    if (hs == null || headerOf(hs) != null || !rec.getClass().getName().equals("org.apache.kafka.clients.producer.ProducerRecord")) return rec;
    ArrayList<Object> all = new ArrayList<Object>();
    for (Object h : (Iterable<?>) hs) all.add(h);
    all.add(Class.forName("org.apache.kafka.common.header.internals.RecordHeader", false, header.getClassLoader()).getConstructor(String.class, byte[].class).newInstance(Hooks.TP, tp.getBytes(StandardCharsets.UTF_8)));
    return rec.getClass().getConstructor(String.class, Integer.class, Long.class, Object.class, Object.class, Iterable.class)
      .newInstance(get(rec, "topic"), get(rec, "partition"), get(rec, "timestamp"), get(rec, "key"), get(rec, "value"), all);
  }
  static String headerOf(Object headers) {
    try {
      Object h = Hooks.callWith(headers, "lastHeader", new Class<?>[] { String.class }, Hooks.TP), v = get(h, "value");
      return v instanceof byte[] ? new String((byte[]) v, StandardCharsets.UTF_8) : null;
    } catch (Throwable e) { return null; }
  }

  // 보낸 것이 도착했다는 알림(Callback). 애플리케이션이 준 것이 있으면 이어서 부른다
  static final class Sent implements InvocationHandler {
    final Pending p; final Object user;
    Sent(Pending p, Object user) { this.p = p; this.user = user; }
    @Override public Object invoke(Object self, Method m, Object[] a) throws Throwable {
      if (m.getDeclaringClass() == Object.class) return m.getName().equals("equals") ? (Object) (a[0] == self) : m.getName().equals("hashCode") ? (Object) System.identityHashCode(self) : "watching";
      if (m.getName().equals("onCompletion")) arrived(p, a[1] instanceof Throwable ? (Throwable) a[1] : null, false);
      if (user == null) return null;
      try { m.setAccessible(true); return m.invoke(user, a); } catch (InvocationTargetException e) { throw e.getCause() == null ? e : e.getCause(); }
    }
  }

  // Spring Kafka 의 컨테이너가 기록 하나(ConsumerRecord) 또는 묶음(ConsumerRecords)을 @KafkaListener 에 건네는 자리
  static Object kafkaGot(State s, Object got) {
    if (got == null) return null;
    String topic = null, tp = null;
    if (got instanceof Iterable) {
      int n = 0;
      for (Object r : (Iterable<?>) got) {
        if (topic == null) topic = str(get(r, "topic"));
        if ((tp = headerOf(get(r, "headers"))) != null || ++n >= 1000) break; // 추적 번호가 실린 첫 기록에 잇는다
      }
    } else { topic = str(get(got, "topic")); tp = headerOf(get(got, "headers")); }
    return topic == null ? null : receive(s, Hooks.KAFKAGOT, "Kafka 받기 " + Hooks.cut(topic, 200), tp);
  }

  // =====================================================================
  // 받은 메시지 하나 = 요청 한 건
  // =====================================================================
  static Tx receive(State s, int kind, String service, Object tp) {
    Tx tx = new Tx();
    tx.kind = kind;
    tx.service = service;
    Hooks.follow(tx, tp == null ? null : tp.toString());
    return Hooks.open(s, tx);
  }
  // Spring 이 "처리 함수에서 예외가 났다" · "다시 해 봐도 안 되어 거절한다"고 감싼 것은 벗겨서 원래 까닭을 적는다
  static Throwable cause(Throwable t) {
    for (int i = 0; i < 5 && t != null && t.getCause() != null; i++) {
      String n = t.getClass().getName(), m = t.getMessage();
      if (!n.endsWith(".ListenerExecutionFailedException") && !(n.endsWith(".AmqpRejectAndDontRequeueException") && (m == null || m.equals(t.getCause().toString())))) break; // 애플리케이션이 글을 적어 던진 것은 그대로
      t = t.getCause();
    }
    return t;
  }

  // =====================================================================
  // 작은 도구들
  // =====================================================================
  static String str(Object o) { return o == null ? "" : o.toString(); }
  static String at(String host, int port) { return (host.indexOf(':') >= 0 && !host.startsWith("[") ? "[" + host + "]" : host.isEmpty() ? "?" : host) + ":" + port; }
  static boolean isA(Object o, String name) { return Hooks.isA(o.getClass(), name); }

  // 인자 없는 메서드를 이름으로 부른다. 없거나 실패하면 null
  static final Object NONE = new Object();
  static final ClassValue<ConcurrentHashMap<String, Object>> GETS = new ClassValue<ConcurrentHashMap<String, Object>>() {
    @Override protected ConcurrentHashMap<String, Object> computeValue(Class<?> c) { return new ConcurrentHashMap<String, Object>(); }
  };
  static Object get(Object o, String name) {
    if (o == null) return null;
    ConcurrentHashMap<String, Object> m = GETS.get(o.getClass());
    Object f = m.get(name);
    if (f == null) m.put(name, f = method(o.getClass(), name));
    if (f == NONE) return null;
    try { return ((Method) f).invoke(o); } catch (Throwable e) { return null; }
  }
  static Object method(Class<?> c, String name) {
    for (Class<?> k = c; k != null; k = k.getSuperclass()) { // 공개된 클래스에 있는 것이 먼저다
      if (java.lang.reflect.Modifier.isPublic(k.getModifiers())) { Method m = Hooks.maybe(k, name); if (m != null && java.lang.reflect.Modifier.isPublic(m.getDeclaringClass().getModifiers())) return m; }
    }
    Method m = Hooks.maybe(c, name);
    for (Class<?> k = c; m == null && k != null; k = k.getSuperclass()) try { m = k.getDeclaredMethod(name); } catch (Throwable e) { }
    if (m == null) return NONE;
    try { m.setAccessible(true); return m; } catch (Throwable e) { }
    for (Class<?> k = c; k != null; k = k.getSuperclass()) for (Class<?> i : k.getInterfaces()) { Method x = Hooks.maybe(i, name); if (x != null) return x; }
    return NONE;
  }

  // 공개가 아닌 필드의 값. 없으면 null
  static Object field(Object o, String name) {
    if (o == null) return null;
    ConcurrentHashMap<String, Object> m = GETS.get(o.getClass());
    Object f = m.get("." + name);
    if (f == null) {
      f = NONE;
      for (Class<?> k = o.getClass(); k != null && f == NONE; k = k.getSuperclass()) try { Field x = k.getDeclaredField(name); x.setAccessible(true); f = x; } catch (Throwable e) { }
      m.put("." + name, f);
    }
    if (f == NONE) return null;
    try { return ((Field) f).get(o); } catch (Throwable e) { return null; }
  }
}
