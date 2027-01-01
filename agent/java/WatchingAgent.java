// Watching JVM 에이전트: 실행 옵션 한 줄로 Java 애플리케이션에 붙는다. 애플리케이션 코드는 고치지 않는다.
//
//   java -javaagent:watching-agent.jar -jar 내서비스.jar
//
// 하는 일
//   - 요청(트랜잭션)과 그 안의 SQL · 외부 호출을 기록해 1초마다 수집 서버로 보낸다
//       들어오는 요청: 서블릿(HttpServlet.service — Tomcat · JBoss · Spring MVC), JDK 내장 HTTP 서버(com.sun.net.httpserver)
//       SQL: JDBC 드라이버의 Statement · PreparedStatement (execute · executeQuery · executeUpdate · executeBatch)
//       나가는 호출: HttpURLConnection, java.net.http.HttpClient 의 send
//       Redis(Jedis · Lettuce) · MongoDB(mongodb-driver-sync) · RabbitMQ(amqp-client) · Kafka(kafka-clients 보내기): 명령 · 키의 모양 · 시간만. 값 · 조건 · 문서 · 본문은 남기지 않는다 (Mq)
//       메시지 받기: RabbitMQ Consumer · DeliverCallback, Spring 의 @RabbitListener · @KafkaListener. 메시지마다 요청 한 건이고, 머리글의 traceparent 로 보낸 요청에 잇는다
//     클래스가 읽힐 때 바이트코드를 고치는 방식이고(WatchingWeaver), 도구는 JDK 9~23 안에 들어 있는 것을 쓴다.
//     그 도구가 없는 JDK(24 이상)에서는 한 줄 알리고 아래 지표만 보낸다. 요청을 받은 스레드 안에서 일어난 일만 잇는다
//     (다른 스레드로 넘겨 처리하는 비동기 · 리액티브 방식은 이어지지 않는다).
//   - 5초마다 런타임 지표(힙 · GC · 스레드 · CPU)와 커넥션 풀(HikariCP · Tomcat JDBC · DBCP2) 상태를 보낸다 (풀 쪽 설정은 필요 없다)
//   - 대시보드에서 요청하면 스레드 덤프 · 클래스별 메모리 · 힙 덤프를 뜬다 (WATCHING_DIAG=0 이면 받지 않는다)
//
// 설정 (환경 변수 또는 -D 옵션: watching.url, watching.app, watching.key, watching.trace, watching.sql.raw, watching.debug)
//   WATCHING_URL      수집 서버 주소 (기본 http://127.0.0.1:7700)
//   WATCHING_APP      대시보드에 나올 이름 (기본: 실행한 메인 클래스 또는 jar 이름)
//   WATCHING_KEY      프로젝트 키
//   WATCHING_CA       수집 서버가 자체 서명 인증서로 HTTPS 를 쓸 때, 그 인증서 파일(PEM) 경로
//   WATCHING_TRACE=0  요청 · SQL 추적을 끄고 런타임 지표만 보낸다
//   WATCHING_SQL_RAW=1  SQL 원문을 그대로 기록 (기본은 상수 값을 ? 로 가린 모양만)
//   WATCHING_SQL_PARAMS=1  PreparedStatement 의 ? 자리에 넣은 값도 기록 (개인정보가 들어 있을 수 있어 기본은 끔)
//   WATCHING_STACK_MS=1000  이보다 오래 걸리는 요청은 어느 코드에 있는지 스택을 떠 둔다 (1배 · 3배 · 6배 · 10배, 그 뒤로 10배마다. 0 이면 끔)
//   WATCHING_DEBUG=1  어떤 클래스를 고쳤는지 표준 에러에 적는다
//
// 만들기: sh build.sh  (watching-agent.jar 가 다시 만들어진다)
import java.io.*;
import java.lang.instrument.Instrumentation;
import java.lang.management.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;
import java.util.regex.*;
import javax.management.*;
import watching.rt.Gate;
import watching.rt.Hooks;
import watching.rt.ReqInfo;

public class WatchingAgent {
  static volatile String url;
  static String ca = ""; // 수집 서버가 자체 서명 인증서를 쓸 때 그 인증서 파일
  static String app, key;
  static boolean diag;
  static long gcCountPrev = -1, gcTimePrev = -1;
  static int tick = 0;

  static boolean started, tracing, logs;
  static long droppedSeen;

  public static void premain(String args, Instrumentation inst) { start(inst); }
  public static void agentmain(String args, Instrumentation inst) { start(inst); }

  static String conf(String env, String prop, String def) {
    String v = System.getProperty(prop);
    if (v == null || v.isEmpty()) v = System.getenv(env);
    return v == null || v.isEmpty() ? def : v;
  }

  // 에이전트에서 무슨 일이 생겨도 애플리케이션은 그대로 떠야 한다
  static Instrumentation INS;
  static String agentV = "";
  static synchronized void start(Instrumentation inst) {
    if (started) return;
    started = true;
    INS = inst;
    try {
      // 수집 서버를 두 대로 운영하면 쉼표로 여럿 적을 수 있다. 수집 서버가 짝의 주소를 알려 주기도 한다
      for (String u : conf("WATCHING_URL", "watching.url", "http://127.0.0.1:7700").split(",")) { u = u.trim().replaceAll("/$", ""); if (!u.isEmpty()) URLS.add(u); }
      url = URLS.get(0);
      key = conf("WATCHING_KEY", "watching.key", "");
      ca = conf("WATCHING_CA", "watching.ca", "");
      String cmd = System.getProperty("sun.java.command", "java-app").split(" ")[0];
      cmd = cmd.replaceAll(".*[\\\\/]", "").replaceAll("\\.jar$", "");
      app = conf("WATCHING_APP", "watching.app", cmd.substring(cmd.lastIndexOf('.') + 1));
      diag = !"0".equals(conf("WATCHING_DIAG", "watching.diag", "1"));
      jbossInit(inst);
      String why;
      try { why = traceInit(inst); } catch (Throwable e) { why = String.valueOf(e); }
      tracing = why == null;
      // Hooks · Gate 는 traceInit 이 부트스트랩 경로에 올린 뒤에만 건드린다 (먼저 읽히면 애플리케이션 쪽과 서로 다른 클래스가 된다)
      Gate.allow = tracing && !"0".equals(conf("WATCHING_CONTROL", "watching.control", "1"));
      Gate.lost = confLong("WATCHING_CONTROL_LOST_MS", "watching.control.lost", 300000, 1000);
      Hooks.rumLink = !"0".equals(conf("WATCHING_RUM_LINK", "watching.rum.link", "1"));
      Hooks.jmsLogError = !"0".equals(conf("WATCHING_JMS_LOG_ERROR", "watching.jms.log.error", "1"));
      Hooks.jmsIgnore = conf("WATCHING_JMS_IGNORE", "watching.jms.ignore", "").trim().split("[,;\\s]+");
      Hooks.clientIp = !"0".equals(conf("WATCHING_CLIENT_IP", "watching.client.ip", "1"));
      ReqInfo.on = !"0".equals(conf("WATCHING_HTTP_DETAIL", "watching.http.detail", "1"));
      ReqInfo.body = "1".equals(conf("WATCHING_HTTP_BODY", "watching.http.body", "0"));
      ReqInfo.more = conf("WATCHING_HTTP_MASK", "watching.http.mask", "").trim().split("\\s*,\\s*");
      logs = !"0".equals(conf("WATCHING_LOGS", "watching.logs", "1"));
      if (logs) WatchingLogs.install();
      Thread t = new Thread(WatchingAgent::loop, "watching-agent");
      t.setDaemon(true);
      t.start();
      if (diag && !"0".equals(conf("WATCHING_PROFILE", "watching.profile", "1"))) {
        Thread p = new Thread(WatchingAgent::profLoop, "watching-profiler");
        p.setDaemon(true);
        p.setPriority(Thread.MIN_PRIORITY);
        p.start();
      }
      System.err.println("[watching] JVM 에이전트 시작: " + app + " → " + url + (tracing ? " · 요청 · " + (WatchingWeaver.methods ? "함수 · " : "") + "SQL 추적 켜짐" : ""));
      if (!tracing) System.err.println("[watching] 요청 · SQL 추적은 하지 않고 런타임 지표만 보냅니다: " + why);
    } catch (Throwable e) {
      System.err.println("[watching] 에이전트를 시작하지 못했습니다(애플리케이션은 그대로 실행됩니다): " + e);
    }
  }

  // ---------- 상시 프로파일링 ----------
  // 0.2초마다 "실행 중"인 스레드가 어느 코드에 있는지 표본을 뜨고, 1분마다 호출 경로별로 합쳐 보낸다 (불꽃 그래프의 재료).
  // WATCHING_PROFILE=0 이면 끈다. 간격은 WATCHING_PROFILE_STEP_MS(기본 200), 보내는 주기는 WATCHING_PROFILE_EVERY_MS(기본 60000).
  static final Set<String> IDLE = new HashSet<String>(Arrays.asList("accept", "accept0", "socketAccept", "poll", "poll0", "epollWait", "wait", "wait0", "kevent", "read0", "socketRead0", "readBytes", "park", "sleep", "sleep0",
      "waitForReferencePendingList", "getQueuedCompletionStatus", "connect0", "recv0", "receive0", "nioAccept", "implAccept", "timedAccept", "dequeue0"));
  static long confLong(String env, String prop, long def, long min) { try { return Math.max(min, Long.parseLong(conf(env, prop, String.valueOf(def)))); } catch (Throwable e) { return def; } }
  static void profLoop() {
    waitLogManager();
    final long step = confLong("WATCHING_PROFILE_STEP_MS", "watching.profile.step", 200, 20);
    final long every = confLong("WATCHING_PROFILE_EVERY_MS", "watching.profile.every", 60000, 2000);
    Map<String, long[]> acc = new HashMap<String, long[]>();
    long total = 0, idle = 0, began = System.currentTimeMillis();
    while (true) {
      try { Thread.sleep(step); } catch (InterruptedException e) { return; }
      try {
        for (Map.Entry<Thread, StackTraceElement[]> en : Thread.getAllStackTraces().entrySet()) {
          Thread th = en.getKey();
          StackTraceElement[] st = en.getValue();
          if (st.length == 0 || th.getState() != Thread.State.RUNNABLE || th.getName().startsWith("watching-")) continue;
          total += step;
          // "실행 중"으로 나오지만 실제로는 연결 · 입력을 기다리는 스레드는 쉬는 것으로 센다
          if (st[0].isNativeMethod() && IDLE.contains(st[0].getMethodName())) { idle += step; continue; }
          StringBuilder k = new StringBuilder();
          for (int i = Math.min(st.length, 60) - 1; i >= 0; i--) { if (k.length() > 0) k.append('\n'); k.append(st[i].getClassName()).append('.').append(st[i].getMethodName()); }
          long[] v = acc.get(k.toString());
          if (v == null) { if (acc.size() >= 5000) continue; acc.put(k.toString(), v = new long[1]); }
          v[0] += step;
        }
        long now = System.currentTimeMillis();
        if (now - began < every) continue;
        List<Map.Entry<String, long[]>> list = new ArrayList<Map.Entry<String, long[]>>(acc.entrySet());
        Collections.sort(list, (a, b) -> Long.compare(b.getValue()[0], a.getValue()[0]));
        StringBuilder s = new StringBuilder("{\"type\":\"profile\",\"agent\":").append(q(app)).append(",\"lang\":\"java\",\"inst\":").append(q(inst == null ? host() : inst))
            .append(",\"sec\":").append((now - began) / 1000.0).append(",\"totalMs\":").append(total).append(",\"idleMs\":").append(idle).append(",\"stacks\":[");
        int n = 0;
        for (Map.Entry<String, long[]> e : list) {
          if (n >= 200) break;
          if (n++ > 0) s.append(',');
          s.append("[[");
          String[] fr = e.getKey().split("\n");
          for (int i = 0; i < fr.length; i++) { if (i > 0) s.append(','); s.append(q(fr[i])); }
          s.append("],").append(e.getValue()[0]).append(']');
        }
        s.append("]}");
        acc.clear(); total = 0; idle = 0; began = now;
        try { post(s.toString()); } catch (Throwable e) { /* 수집 서버가 꺼져 있으면 이번 것은 버린다 */ }
      } catch (Throwable e) {
        // 표본을 뜨다 난 문제는 애플리케이션에 영향을 주지 않는다
      }
    }
  }

  // ---------- JBoss · WildFly ----------
  // JBoss 는 자기 로그 관리자(org.jboss.logmanager)가 가장 먼저 자리 잡아야 한다. HTTP 전송이나 JVM 지표를 먼저 쓰면 JDK 기본 로그 관리자가
  // 그 자리를 차지해 서버가 켜지지 않는다(WFLYLOG0078). 그래서 LogManager 가 읽힌 것을 본 뒤에 보내기 시작한다. 그 사이의 요청 기록은 모아 둔다.
  static volatile boolean logReady = true;
  static void jbossInit(Instrumentation inst) {
    String cmd = System.getProperty("sun.java.command", ""), pkgs = System.getProperty("jboss.modules.system.pkgs");
    if (pkgs == null && !cmd.contains("jboss-modules") && System.getProperty("jboss.home.dir") == null) return;
    // JBoss 의 모듈 로더는 목록에 있는 패키지만 바깥에서 찾는다. 훅(watching.rt)을 넣어 두지 않으면 고친 클래스가 훅을 못 찾는다
    System.setProperty("jboss.modules.system.pkgs", (pkgs == null || pkgs.isEmpty() ? "" : pkgs + ",") + "watching.rt");
    if (inst == null) return;
    for (Class<?> c : inst.getAllLoadedClasses()) if (c.getName().equals("java.util.logging.LogManager")) return; // 켜진 뒤에 붙인 경우
    logReady = false;
    inst.addTransformer(new java.lang.instrument.ClassFileTransformer() {
      @Override public byte[] transform(ClassLoader l, String name, Class<?> c, java.security.ProtectionDomain d, byte[] b) {
        if ("java/util/logging/LogManager".equals(name)) logReady = true;
        return null;
      }
    });
  }
  static void waitLogManager() {
    if (logReady) return;
    try {
      for (int i = 0; i < 600 && !logReady; i++) Thread.sleep(200);
      Thread.sleep(2000); // 읽힌 직후에는 아직 자리를 잡는 중이다
    } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
  }

  // ---------- 요청 · SQL 추적 준비 ----------
  // 되면 null, 안 되면 그 이유를 돌려준다. 안 돼도 런타임 지표는 그대로 보낸다.
  static final String ASM = "jdk.internal.org.objectweb.asm";
  static String traceInit(Instrumentation inst) throws Exception {
    if ("0".equals(conf("WATCHING_TRACE", "watching.trace", "1"))) return "WATCHING_TRACE=0 으로 꺼 두었습니다";
    if (inst == null) return "JVM 이 계측 기능을 주지 않았습니다";
    Module base = Object.class.getModule();
    if (!base.getPackages().contains(ASM)) return "이 JDK(" + System.getProperty("java.version") + ")에는 바이트코드를 고치는 내부 도구가 없습니다 (JDK 9~23 에서 됩니다)";
    ClassLoader mine = WatchingAgent.class.getClassLoader();
    java.security.CodeSource cs = WatchingAgent.class.getProtectionDomain().getCodeSource();
    try (InputStream in = cs.getLocation().openStream()) { // 에이전트의 버전 (파일의 지문)
      java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-1"); byte[] b = new byte[65536]; int n; while ((n = in.read(b)) > 0) md.update(b, 0, n);
      byte[] d = md.digest(); agentV = String.format("%02x%02x%02x%02x", d[0], d[1], d[2], d[3]).substring(0, 7);
    } catch (Throwable e) { }
    File jar = cs == null || cs.getLocation() == null ? null : new File(cs.getLocation().toURI());
    if (mine == null || jar == null || !jar.isFile()) return "에이전트 jar 파일의 위치를 알 수 없습니다";
    // 1) JDK 안의 ASM 을 이 에이전트만 쓸 수 있게 연다
    Map<String, Set<Module>> open = new HashMap<>();
    open.put(ASM, Collections.singleton(WatchingAgent.class.getModule()));
    inst.redefineModule(base, Collections.<Module>emptySet(), open, Collections.<String, Set<Module>>emptyMap(), Collections.<Class<?>>emptySet(), Collections.<Class<?>, List<Class<?>>>emptyMap());
    // 2) 훅(watching.rt)만 부트스트랩에서 읽히게 한다. jar 전체를 부트스트랩 경로에 올리므로,
    //    그 전에 에이전트 쪽 클래스를 모두 읽어 둬야 그것들이 부트스트랩 쪽에서 한 번 더 읽히지 않는다.
    JarFile jf = new JarFile(jar);
    for (Enumeration<JarEntry> en = jf.entries(); en.hasMoreElements();) {
      String n = en.nextElement().getName();
      if (n.endsWith(".class") && !n.startsWith("watching/rt/") && !n.startsWith("META-INF/")) Class.forName(n.substring(0, n.length() - 6).replace('/', '.'), false, mine);
    }
    inst.appendToBootstrapClassLoaderSearch(jf);
    if (Hooks.class.getClassLoader() != null) return "훅 클래스를 부트스트랩 경로에 올리지 못했습니다";
    // 3) 변환기 등록
    boolean debug = "1".equals(conf("WATCHING_DEBUG", "watching.debug", "0"));
    Hooks.sqlRaw = "1".equals(conf("WATCHING_SQL_RAW", "watching.sql.raw", "0"));
    Hooks.sqlParams = "1".equals(conf("WATCHING_SQL_PARAMS", "watching.sql.params", "0"));
    Hooks.stackMs = "0".equals(conf("WATCHING_STACK_MS", "watching.stack.ms", "1000")) ? 0 : confLong("WATCHING_STACK_MS", "watching.stack.ms", 1000, 100);
    String methods = conf("WATCHING_METHODS", "watching.methods", "").trim(), skip = conf("WATCHING_METHODS_IGNORE", "watching.methods.ignore", "").trim();
    WatchingWeaver.methods = !methods.equals("0");
    if (!methods.isEmpty() && !methods.equals("0") && !methods.equals("1") && !methods.equals("auto")) WatchingWeaver.only = WatchingWeaver.patterns(methods);
    if (!skip.isEmpty()) WatchingWeaver.ignore = WatchingWeaver.patterns(skip);
    WatchingWeaver.mq = !"0".equals(conf("WATCHING_MQ", "watching.mq", "1"));
    WatchingWeaver.home = WatchingWeaver.homeOf(System.getProperty("sun.java.command"));
    WatchingWeaver.install(inst, debug);
    // 이미 읽힌 클래스는 고칠 수 없다 (실행 중에 붙인 경우). 그런 대상이 있으면 알려 준다.
    StringBuilder late = new StringBuilder();
    for (Class<?> c : inst.getAllLoadedClasses()) {
      for (Object[] f : WatchingWeaver.FIXED) if (((String) f[0]).replace('/', '.').equals(c.getName())) late.append(late.length() > 0 ? ", " : "").append(c.getName());
    }
    if (late.length() > 0) System.err.println("[watching] 에이전트보다 먼저 읽혀서 추적하지 못하는 클래스: " + late + " (-javaagent 옵션으로 처음부터 붙이면 됩니다)");
    Hooks.on = true;
    return null;
  }

  // 추적 중이면 1초마다(끝난 요청 + 처리 중 목록), 아니면 5초마다 보낸다. 런타임 지표는 어느 쪽이든 5초마다.
  static void loop() {
    waitLogManager();
    for (long n = 0; ; n++) {
      try {
        send(!tracing || n % 5 == 0);
        if (tracing && n % 60 == 59) {
          long d = Hooks.dropped();
          if (d > droppedSeen) System.err.println("[watching] 요청 기록 " + (d - droppedSeen) + "건을 보내지 못하고 버렸습니다 (요청이 아주 많거나 수집 서버에 닿지 않음). 애플리케이션에는 영향이 없습니다.");
          droppedSeen = d;
        }
      } catch (Throwable e) {
        // 수집 서버가 꺼져 있어도 애플리케이션에는 영향을 주지 않는다
      }
      try { Thread.sleep(tracing ? 1000 : 5000); } catch (InterruptedException e) { return; }
    }
  }

  // 수집 서버에 닿지 않아 보내지 못한 요청 기록 묶음 (JSON 배열의 내용). 애플리케이션 메모리를 지키려고 모두 합쳐 800만 글자까지만 둔다.
  static final java.util.ArrayDeque<String> HELD = new java.util.ArrayDeque<String>();
  static final java.util.ArrayDeque<Integer> HELD_N = new java.util.ArrayDeque<Integer>();
  static long heldChars = 0;
  static final long MAX_HELD_CHARS = 8000000L;
  static String inst;
  static String head() {
    if (inst == null) { try { inst = ManagementFactory.getRuntimeMXBean().getName(); } catch (Throwable e) { inst = host(); } }
    // now = 보낸 순간의 이 서버 시계 (수집 서버가 시계 차이를 맞춘다), inst = 같은 이름으로 여러 대가 돌 때의 구분
    return "{\"type\":\"app\",\"agent\":" + q(app) + ",\"host\":" + q(host()) + ",\"inst\":" + q(inst) + ",\"now\":" + System.currentTimeMillis();
  }
  static void hold(String tx, int n) {
    HELD.addLast(tx); HELD_N.addLast(n); heldChars += tx.length();
    while (heldChars > MAX_HELD_CHARS && HELD.size() > 0) { heldChars -= HELD.pollFirst().length(); Hooks.lost(HELD_N.pollFirst()); } // 오래된 것부터 버린다
  }

  // 수집 서버 주소 목록과 지금 쓰는 곳. 닿지 않거나 대기 서버(503)면 다음 주소로 넘어간다
  static final List<String> URLS = new java.util.concurrent.CopyOnWriteArrayList<String>();
  static int urlAt = 0, urlMissed = 0;
  static synchronized boolean nextUrl(String from, String to) { // from: 실패한 주소. 다른 스레드가 이미 옮겼으면 움직이지 않는다. to: 대기 서버가 알려 준 주 서버의 주소
    if (!from.equals(url)) return false;
    if (to != null && to.matches("https?://[^\\s,]+") && !URLS.contains(to) && URLS.size() < 6) URLS.add(to);
    // 한 바퀴를 다 돌아도 받는 곳이 없으면 true
    int i = to == null ? -1 : URLS.indexOf(to);
    urlAt = i >= 0 && i != urlAt ? i : (urlAt + 1) % URLS.size();
    url = URLS.get(urlAt);
    return ++urlMissed >= URLS.size();
  }

  // 한 번에 요청 2000건까지 싣고, 밀려 있으면 몇 번 더 보낸다
  static void send(boolean withRuntime) throws IOException {
    // 밀린 기록부터 보낸다 (실패하면 그대로 둔 채 다음 차례에 다시)
    for (int i = 0; i < 5 && HELD.size() > 0; i++) {
      post(head() + ",\"tx\":[" + HELD.peekFirst() + "]}");
      if (lastCode >= 500) break;
      heldChars -= HELD.pollFirst().length();
      int n = HELD_N.pollFirst();
      if (lastCode < 200 || lastCode >= 300) Hooks.lost(n); // 키 오류 등: 다시 보내도 같다
    }
    for (int round = 0; round < 5; round++) {
      StringBuilder s = new StringBuilder(2048);
      StringBuilder txs = new StringBuilder(1024);
      int n = tracing ? Hooks.drain(txs, 2000, 1500000) : 0;
      s.append(head()).append(",\"tx\":[").append(txs);
      s.append("],\"active\":[");
      if (tracing) Hooks.active(s);
      s.append("]");
      boolean more = logs && WatchingLogs.drain(s) >= WatchingLogs.PER_POST;
      if (withRuntime && round == 0) runtime(s);
      s.append(",\"ctl\":").append(Gate.version()); // 지금 따르는 "몰림 막기" 설정의 번호 (-1 = 받지 않는다)
      Map<String, Long> stopped = Gate.take();
      if (!stopped.isEmpty()) {
        s.append(",\"blocked\":{");
        boolean first = true;
        for (Map.Entry<String, Long> e : stopped.entrySet()) { if (!first) s.append(','); first = false; s.append(q(e.getKey())).append(':').append(e.getValue()); }
        s.append('}');
      }
      s.append("}");
      String back;
      try {
        back = post(s.toString());
      } catch (IOException | RuntimeException e) {
        if (n > 0) hold(txs.toString(), n); // 닿지 않음: 모아 두었다가 다시 보낸다
        Gate.giveBack(stopped);
        throw e;
      }
      if (n > 0 && lastCode >= 500) hold(txs.toString(), n);
      else if (n > 0 && (lastCode < 200 || lastCode >= 300)) Hooks.lost(n);
      if (lastCode >= 500) Gate.giveBack(stopped);
      if (back != null) for (String p : Gate.learn(back)) if (p.matches("https?://[^\\s,]+") && !URLS.contains(p) && URLS.size() < 6) URLS.add(p);
      if (diag && back != null) handle(back);
      if (!more && (!tracing || Hooks.pending() == 0)) return;
    }
  }

  // ---------- 지표 ----------
  static void runtime(StringBuilder s) {
    MemoryMXBean mem = ManagementFactory.getMemoryMXBean();
    MemoryUsage heap = mem.getHeapMemoryUsage(), non = mem.getNonHeapMemoryUsage();
    ThreadMXBean th = ManagementFactory.getThreadMXBean();
    RuntimeMXBean rt = ManagementFactory.getRuntimeMXBean();
    long gcCount = 0, gcTime = 0;
    StringBuilder gcNames = new StringBuilder();
    for (GarbageCollectorMXBean g : ManagementFactory.getGarbageCollectorMXBeans()) {
      gcCount += Math.max(0, g.getCollectionCount());
      gcTime += Math.max(0, g.getCollectionTime());
      if (gcNames.length() > 0) gcNames.append(", ");
      gcNames.append(g.getName());
    }
    long dN = gcCountPrev < 0 ? 0 : gcCount - gcCountPrev, dMs = gcTimePrev < 0 ? 0 : gcTime - gcTimePrev;
    gcCountPrev = gcCount; gcTimePrev = gcTime;
    double cpu = 0;
    try {
      com.sun.management.OperatingSystemMXBean os = (com.sun.management.OperatingSystemMXBean) ManagementFactory.getOperatingSystemMXBean();
      cpu = Math.max(0, os.getProcessCpuLoad()) * os.getAvailableProcessors() * 100; // 코어 하나 = 100%
    } catch (Throwable e) { }
    long[] dead = null;
    try { dead = th.findDeadlockedThreads(); } catch (Throwable e) { }
    long max = heap.getMax() > 0 ? heap.getMax() : heap.getCommitted();
    // 스레드가 지금 무엇을 하는지 (개수만), 메모리 구역마다의 사용량, 열어 둔 파일 · 소켓 수
    int run = 0, blocked = 0, wait = 0;
    try { for (ThreadInfo i : th.getThreadInfo(th.getAllThreadIds())) { if (i == null) continue; Thread.State x = i.getThreadState(); if (x == Thread.State.RUNNABLE) run++; else if (x == Thread.State.BLOCKED) blocked++; else wait++; } } catch (Throwable e) { }
    StringBuilder areas = new StringBuilder();
    try {
      for (java.lang.management.MemoryPoolMXBean p : ManagementFactory.getMemoryPoolMXBeans()) {
        MemoryUsage u = p.getUsage(); if (u == null) continue;
        if (areas.length() > 0) areas.append(',');
        areas.append("{\"name\":").append(q(p.getName())).append(",\"used\":").append(u.getUsed()).append(",\"max\":").append(u.getMax() > 0 ? u.getMax() : u.getCommitted()).append(",\"heap\":").append(p.getType() == java.lang.management.MemoryType.HEAP ? 1 : 0).append(",\"fixed\":").append(u.getMax() > 0 ? 1 : 0).append('}');
      }
    } catch (Throwable e) { }
    long fds = -1;
    try { fds = ((Number) ManagementFactory.getPlatformMBeanServer().getAttribute(new ObjectName("java.lang:type=OperatingSystem"), "OpenFileDescriptorCount")).longValue(); } catch (Throwable e) { }
    s.append(",\"agentV\":").append(q(agentV));
    s.append(",\"rt\":{\"lang\":\"java\",\"run\":").append(run).append(",\"blocked\":").append(blocked).append(",\"waitN\":").append(wait).append(",\"areas\":[").append(areas).append("]").append(fds >= 0 ? ",\"fds\":" + fds : "").append(",\"heap\":").append(heap.getUsed()).append(",\"heapTotal\":").append(heap.getCommitted()).append(",\"heapMax\":").append(max)
      .append(",\"rss\":").append(heap.getCommitted() + non.getCommitted()).append(",\"nonHeap\":").append(non.getUsed())
      .append(",\"gcN\":").append(dN).append(",\"gcMs\":").append(dMs).append(",\"cpu\":").append(String.format(Locale.ROOT, "%.2f", cpu))
      .append(",\"threads\":").append(th.getThreadCount()).append(",\"threadsPeak\":").append(th.getPeakThreadCount()).append(",\"daemon\":").append(th.getDaemonThreadCount())
      .append(",\"deadlocked\":").append(dead == null ? 0 : dead.length).append(",\"classes\":").append(ManagementFactory.getClassLoadingMXBean().getLoadedClassCount())
      .append(",\"up\":").append(rt.getUptime() / 1000).append("}");
    if (tick++ % 12 == 0) {
      s.append(",\"rtInfo\":{\"lang\":\"java\",\"version\":").append(q(System.getProperty("java.version"))).append(",\"pid\":").append(pid())
        .append(",\"arch\":").append(q(System.getProperty("os.arch"))).append(",\"platform\":").append(q(System.getProperty("os.name")))
        .append(",\"vm\":").append(q(rt.getVmName() + " " + rt.getVmVersion())).append(",\"gc\":").append(q(gcNames.toString()))
        .append(",\"entry\":").append(q(entry())).append("}");
    }
    s.append(",\"pools\":").append(pools());
  }

  // 무엇을 실행했는가: 실행한 클래스나 jar 이름만 보낸다. 뒤에 적은 인자에는 비밀번호(--spring.datasource.password=…)가 들어 있을 수 있다
  static String entry() {
    String cmd = System.getProperty("sun.java.command", "").trim();
    int jar = cmd.toLowerCase().indexOf(".jar"), sp = cmd.indexOf(' ');
    if (jar >= 0 && (jar + 4 == cmd.length() || cmd.charAt(jar + 4) == ' ')) return cmd.substring(0, jar + 4); // 띄어쓰기가 든 폴더 이름도 있다
    return sp > 0 ? cmd.substring(0, sp) : cmd;
  }

  // HikariCP 는 registerMbeans=true 일 때 JMX 로 풀 상태를 내놓는다
  static String pools() {
    // 먼저 계측으로 잡은 풀(HikariCP · Tomcat JDBC · DBCP2)을 쓴다. 없으면 아래의 JMX 방식으로 본다
    try { String j = watching.rt.Hooks.poolsJson(); if (j != null && j.length() > 2) return j; } catch (Throwable e) { }
    StringBuilder s = new StringBuilder("[");
    try {
      MBeanServer mbs = ManagementFactory.getPlatformMBeanServer();
      for (ObjectName n : mbs.queryNames(new ObjectName("com.zaxxer.hikari:type=Pool (*)"), null)) {
        String name = n.getKeyProperty("type").replaceAll("^Pool \\((.*)\\)$", "$1");
        int active = ((Number) mbs.getAttribute(n, "ActiveConnections")).intValue();
        int idle = ((Number) mbs.getAttribute(n, "IdleConnections")).intValue();
        int total = ((Number) mbs.getAttribute(n, "TotalConnections")).intValue();
        int waiting = ((Number) mbs.getAttribute(n, "ThreadsAwaitingConnection")).intValue();
        int max = total;
        try { max = ((Number) mbs.getAttribute(new ObjectName("com.zaxxer.hikari:type=PoolConfig (" + name + ")"), "MaximumPoolSize")).intValue(); } catch (Throwable e) { }
        if (s.length() > 1) s.append(",");
        s.append("{\"name\":").append(q(name)).append(",\"max\":").append(max).append(",\"total\":").append(total).append(",\"idle\":").append(idle).append(",\"waiting\":").append(waiting).append("}");
      }
    } catch (Throwable e) { }
    return s.append("]").toString();
  }

  // ---------- 원격 진단 ----------
  static final Pattern CMD = Pattern.compile("\\{[^{}]*\"id\":\"([0-9a-f]+)\"[^{}]*\"kind\":\"([a-z]+)\"[^{}]*\\}");
  static void handle(String back) {
    Matcher m = CMD.matcher(back);
    while (m.find()) {
      final String id = m.group(1), kind = m.group(2);
      Matcher mq = Pattern.compile("\"q\":\"([\\w.$]{1,120})\"").matcher(m.group());
      final String word = mq.find() ? mq.group(1) : "";
      Thread t = new Thread(() -> {
        String body;
        try {
          body = "\"ok\":true,\"result\":" + run(kind, word);
        } catch (Throwable e) {
          body = "\"ok\":false,\"error\":" + q(String.valueOf(e.getMessage() == null ? e : e.getMessage()));
        }
        try { post("{\"type\":\"diag\",\"agent\":" + q(app) + ",\"id\":" + q(id) + "," + body + "}"); } catch (Throwable e) { }
      }, "watching-diag");
      t.setDaemon(true);
      t.start();
    }
  }

  // ---------- 실행 환경 ----------
  static final Pattern ENV_SECRET = Pattern.compile("pass(?!ive|enger|age|es\\b)|passwd|pwd|(^|[_.\\-])pw$|passphrase|secret|token|credential|authoriz|(^|[_.\\-])auth$|(api|access|private|encrypt\\w*|sign\\w*|master|account|storage|license|_|-|\\.)key$|^key$|jwt|cookie|session_?id|dsn$|salt$|webhook|access_?key|private_?key", Pattern.CASE_INSENSITIVE);
  static final Pattern LOGIN = Pattern.compile("([a-z][\\w+.\\-]*://)([^/@\\s\"']*)@", Pattern.CASE_INSENSITIVE), JWT = Pattern.compile("eyJ[\\w-]{8,}\\.[\\w-]{8,}(?:\\.[\\w-]*)?");
  static final Pattern KVS = Pattern.compile("\\b([\\w.\\-]*(?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key|accountkey|sharedaccesskey)[\\w.\\-]*\\s*[=:]\\s*)(\"[^\"]*\"|'[^']*'|[^\\s;&,\"']+)", Pattern.CASE_INSENSITIVE);
  // 글 속에 띄어 쓴 비밀: "app --db-password abc" (JAVA_TOOL_OPTIONS · 실행 명령을 담은 환경 변수 등)
  static final Pattern SPACED = Pattern.compile("(^|[\\s\"'=])(--?(?:[\\w.\\-]*(?:pass(?!ive|enger|age|es\\b)|pwd|secret|token|credential|(?:api|access|private)[-_]?key)[\\w.\\-]*|(?:[\\w.\\-]*[_.\\-])?(?:pw|auth|key))\\s+)(?!--|-\\w(?:\\s|$))(\"[^\"]*\"|'[^']*'|\\S+)", Pattern.CASE_INSENSITIVE);
  static String envSafe(String k, String v) {
    if (v == null || v.isEmpty()) return "";
    if (k.matches("(?i)(old)?pwd") && v.matches("(/|[A-Za-z]:[\\\\/]).*")) return v; // 지금 폴더
    if (ENV_SECRET.matcher(k).find()) return "***";
    // 이름으로는 모르지만 무작위 키처럼 생긴 값 (글자와 숫자가 섞인 20자 넘는 한 덩어리). 커밋 번호처럼 남겨도 되는 것은 이름으로 가려낸다
    if (v.matches("[A-Za-z0-9+=_-]{20,}") && v.matches(".*\\d.*\\d.*\\d.*") && v.matches(".*[A-Za-z].*[A-Za-z].*") && !k.toLowerCase(Locale.ROOT).matches(".*(sha|commit|revision|digest|hash|version|build|image|host|name|region|zone|node|pod|_id$|\\.id$).*")) return "***";
    if (v.length() > 2000) v = v.substring(0, 2000);
    return JWT.matcher(SPACED.matcher(KVS.matcher(LOGIN.matcher(v).replaceAll("$1***@")).replaceAll("$1***")).replaceAll("$1$2***")).replaceAll("***");
  }
  static void pairs(StringBuilder s, Map<String, String> m) {
    boolean first = true;
    for (Map.Entry<String, String> e : new java.util.TreeMap<>(m).entrySet()) { if (!first) s.append(','); first = false; s.append('[').append(q(e.getKey())).append(',').append(q(envSafe(e.getKey(), e.getValue()))).append(']'); }
  }
  // 클래스가 들어 있는 jar 의 이름 (Spring Boot 처럼 jar 안에 든 jar 이면 안쪽 이름)
  static final Pattern JAR = Pattern.compile("([^/\\\\!]+\\.(?:jar|war|zip))(?:!/?|/)?$|([^/\\\\!]+)/?!?/?$");
  static String jarOf(Class<?> c) {
    try {
      java.security.ProtectionDomain pd = c.getProtectionDomain();
      if (pd == null || pd.getCodeSource() == null || pd.getCodeSource().getLocation() == null) return null;
      String u = pd.getCodeSource().getLocation().toString();
      Matcher m = Pattern.compile("([^/\\\\!]+\\.jar)").matcher(u);
      String last = null; while (m.find()) last = m.group(1);
      if (u.contains("/classes") && !u.endsWith(".jar") && !u.endsWith(".jar!/")) return "(이 애플리케이션의 클래스)";
      return last != null ? java.net.URLDecoder.decode(last, "UTF-8") : "(이 애플리케이션의 클래스)";
    } catch (Throwable e) { return null; }
  }

  static String run(String kind, String word) throws Exception {
    if (kind.equals("env")) {
      StringBuilder s = new StringBuilder("{\"env\":[");
      pairs(s, System.getenv());
      Map<String, String> props = new HashMap<>();
      java.util.Properties sp = System.getProperties();
      for (String n : sp.stringPropertyNames()) if (!n.equals("java.class.path") && !n.equals("line.separator") && !n.equals("sun.java.command")) props.put(n, sp.getProperty(n));
      s.append("],\"props\":["); pairs(s, props);
      s.append("],\"args\":[");
      boolean first = true;
      for (String a : ManagementFactory.getRuntimeMXBean().getInputArguments()) { int i = a.indexOf('='); if (!first) s.append(','); first = false; s.append(q(i > 0 ? a.substring(0, i + 1) + envSafe(a.substring(0, i), a.substring(i + 1)) : envSafe("", a))); }
      s.append("],\"libs\":[");
      // 실제로 불러온 클래스가 어느 jar 에서 왔는지 센다: 적어 둔 목록이 아니라 정말 쓰이는 것이 나온다
      java.util.TreeMap<String, int[]> libs = new java.util.TreeMap<>();
      if (INS != null) for (Class<?> c : INS.getAllLoadedClasses()) { if (c.isArray()) continue; String j = jarOf(c); if (j != null && !j.startsWith("watching-agent")) libs.computeIfAbsent(j, x -> new int[1])[0]++; }
      first = true;
      for (Map.Entry<String, int[]> e : libs.entrySet()) {
        Matcher m = Pattern.compile("^(.+?)-(\\d[\\w.\\-+]*)\\.jar$").matcher(e.getKey());
        boolean v = m.matches();
        if (!first) s.append(','); first = false;
        s.append('[').append(q(v ? m.group(1) : e.getKey())).append(',').append(q(v ? m.group(2) : "")).append(',').append(e.getValue()[0]).append(']');
      }
      return s.append("]}").toString();
    }
    if (kind.equals("class")) { // 클래스가 어느 jar 에서, 무엇이 불러왔는지: 같은 클래스가 두 벌이거나 버전이 엉켰을 때 본다
      StringBuilder s = new StringBuilder("{\"list\":[");
      String low = word.toLowerCase(Locale.ROOT); int n = 0, all = 0;
      if (INS != null) for (Class<?> c : INS.getAllLoadedClasses()) {
        if (c.isArray() || !c.getName().toLowerCase(Locale.ROOT).contains(low)) continue;
        all++; if (n >= 200) continue;
        String j = jarOf(c); ClassLoader l = c.getClassLoader();
        if (n++ > 0) s.append(',');
        s.append("{\"name\":").append(q(c.getName())).append(",\"jar\":").append(q(j == null ? "(JDK)" : j)).append(",\"loader\":").append(q(l == null ? "bootstrap" : l.getClass().getName())).append('}');
      }
      return s.append("],\"total\":").append(all).append(",\"q\":").append(q(word)).append('}').toString();
    }
    if (kind.equals("threads")) {
      ThreadMXBean th = ManagementFactory.getThreadMXBean();
      Map<Long, String> names = new HashMap<>();
      ThreadInfo[] all = th.dumpAllThreads(true, true);
      for (ThreadInfo i : all) names.put(i.getThreadId(), i.getThreadName());
      StringBuilder s = new StringBuilder("{\"threads\":[");
      boolean first = true;
      for (ThreadInfo i : all) {
        if (i.getThreadName().startsWith("watching-")) continue;
        if (!first) s.append(",");
        first = false;
        s.append("{\"name\":").append(q(i.getThreadName())).append(",\"state\":").append(q(i.getThreadState().name()));
        long cpuNs = -1; try { cpuNs = th.getThreadCpuTime(i.getThreadId()); } catch (Throwable e) { }
        s.append(",\"id\":").append(i.getThreadId()).append(",\"daemon\":").append(i.isDaemon()).append(",\"cpuMs\":").append(cpuNs < 0 ? -1 : cpuNs / 1000000).append(",\"blockedN\":").append(i.getBlockedCount()).append(",\"waitedN\":").append(i.getWaitedCount());
        if (i.getLockName() != null) s.append(",\"lock\":").append(q(i.getLockName()));
        if (i.getLockOwnerName() != null) s.append(",\"owner\":").append(q(i.getLockOwnerName()));
        s.append(",\"stack\":[");
        StackTraceElement[] st = i.getStackTrace();
        for (int k = 0; k < st.length && k < 40; k++) { if (k > 0) s.append(","); s.append(q(st[k].toString())); }
        s.append("]}");
      }
      s.append("],\"deadlocked\":[");
      long[] dead = th.findDeadlockedThreads();
      if (dead != null) for (int k = 0; k < dead.length; k++) { if (k > 0) s.append(","); s.append(q(String.valueOf(names.get(dead[k])))); }
      return s.append("]}").toString();
    }
    if (kind.equals("histo")) {
      // jcmd GC.class_histogram 과 같은 결과 (살아 있는 객체만)
      MBeanServer mbs = ManagementFactory.getPlatformMBeanServer();
      String out = (String) mbs.invoke(new ObjectName("com.sun.management:type=DiagnosticCommand"), "gcClassHistogram", new Object[] { new String[0] }, new String[] { String[].class.getName() });
      Matcher m = Pattern.compile("^\\s*\\d+:\\s+(\\d+)\\s+(\\d+)\\s+(\\S+)", Pattern.MULTILINE).matcher(out);
      StringBuilder s = new StringBuilder("{\"classes\":[");
      int n = 0;
      long total = 0;
      while (m.find()) {
        long bytes = Long.parseLong(m.group(2));
        total += bytes;
        if (n >= 40) continue;
        if (n++ > 0) s.append(",");
        s.append("{\"name\":").append(q(pretty(m.group(3)))).append(",\"count\":").append(m.group(1)).append(",\"bytes\":").append(bytes).append("}");
      }
      return s.append("],\"totalBytes\":").append(total).append("}").toString();
    }
    if (kind.equals("heap")) {
      // 힙 덤프는 메모리 내용이 그대로 들어 있어 수집 서버로 보내지 않고 이 서버의 디스크에만 남긴다
      File f = new File(System.getProperty("java.io.tmpdir"), "watching-" + pid() + "-" + System.currentTimeMillis() + ".hprof");
      long t0 = System.currentTimeMillis();
      com.sun.management.HotSpotDiagnosticMXBean hs = ManagementFactory.getPlatformMXBean(com.sun.management.HotSpotDiagnosticMXBean.class);
      hs.dumpHeap(f.getAbsolutePath(), true);
      return "{\"file\":" + q(f.getAbsolutePath()) + ",\"bytes\":" + f.length() + ",\"tookMs\":" + (System.currentTimeMillis() - t0) + ",\"host\":" + q(host()) + "}";
    }
    throw new IllegalArgumentException("이 에이전트가 모르는 진단 종류: " + kind);
  }

  static String pretty(String c) {
    if (c.equals("[B")) return "byte[]";
    if (c.equals("[C")) return "char[]";
    if (c.equals("[I")) return "int[]";
    if (c.equals("[J")) return "long[]";
    if (c.startsWith("[L") && c.endsWith(";")) return c.substring(2, c.length() - 1) + "[]";
    return c;
  }

  // ---------- 전송 ----------
  static volatile int lastCode;
  // 붙었는지 로그 한 줄로 알린다: 상태가 바뀔 때만 (200 = 연결됨, 0 = 닿지 않음)
  static int told = -1;
  static synchronized void tell(int code) {
    if (code == 204) code = 200;
    if (told == code) return;
    told = code;
    System.err.println("[watching] " + (code == 200 ? "수집 서버에 연결됨: " + app + " → " + url
      : code == 401 ? "수집 서버가 프로젝트 키를 거부했습니다. WATCHING_KEY 를 확인하세요 (" + url + ")"
      : code == 0 ? "수집 서버에 닿지 않습니다: " + url + " (계속 다시 시도합니다. 애플리케이션에는 영향이 없습니다)"
      : "수집 서버가 기록을 받지 않았습니다 (응답 " + code + "): " + url));
  }
  // 수집 서버가 자체 서명 인증서로 HTTPS 를 쓰면 그 인증서 파일(PEM)을 WATCHING_CA 로 알려 준다.
  // 에이전트가 수집 서버에 접속할 때만 쓴다: 애플리케이션이 믿는 인증서 목록은 건드리지 않는다.
  static volatile javax.net.ssl.SSLSocketFactory caFactory;
  static javax.net.ssl.SSLSocketFactory caFactory(String file) throws IOException {
    if (caFactory != null) return caFactory;
    try (InputStream in = new FileInputStream(file)) {
      java.security.KeyStore ks = java.security.KeyStore.getInstance(java.security.KeyStore.getDefaultType());
      ks.load(null, null);
      int n = 0;
      for (java.security.cert.Certificate x : java.security.cert.CertificateFactory.getInstance("X.509").generateCertificates(in)) ks.setCertificateEntry("ca" + n++, x);
      javax.net.ssl.TrustManagerFactory tm = javax.net.ssl.TrustManagerFactory.getInstance(javax.net.ssl.TrustManagerFactory.getDefaultAlgorithm());
      tm.init(ks);
      javax.net.ssl.SSLContext s = javax.net.ssl.SSLContext.getInstance("TLS");
      s.init(null, tm.getTrustManagers(), null);
      return caFactory = s.getSocketFactory();
    } catch (java.security.GeneralSecurityException e) { throw new IOException("인증서 파일을 읽을 수 없습니다: " + file + " (" + e.getMessage() + ")", e); }
  }
  static boolean tlsTold;
  static String post(String json) throws IOException {
    String to = url;
    HttpURLConnection c = (HttpURLConnection) URI.create(to + "/ingest").toURL().openConnection();
    if (!ca.isEmpty() && c instanceof javax.net.ssl.HttpsURLConnection) ((javax.net.ssl.HttpsURLConnection) c).setSSLSocketFactory(caFactory(ca));
    c.setConnectTimeout(5000);
    c.setReadTimeout(10000);
    c.setRequestMethod("POST");
    c.setDoOutput(true);
    c.setRequestProperty("content-type", "application/json");
    if (!key.isEmpty()) c.setRequestProperty("x-watching-key", key);
    int code;
    try {
      try (OutputStream o = c.getOutputStream()) { o.write(json.getBytes(StandardCharsets.UTF_8)); }
      code = c.getResponseCode();
    } catch (IOException e) {
      if (nextUrl(to, null)) tell(0);
      if (e instanceof javax.net.ssl.SSLException && !tlsTold) { tlsTold = true; System.err.println("[watching] 수집 서버의 인증서를 믿을 수 없습니다: " + to + " — 자체 서명 인증서면 그 파일을 WATCHING_CA 로 알려 주세요 (" + e.getMessage() + ")"); }
      throw e;
    }
    lastCode = code;
    if (code >= 500) {
      String active = null;
      if (code == 503) try (InputStream in = c.getErrorStream()) { if (in != null) active = Gate.active(new String(in.readNBytes(10000), StandardCharsets.UTF_8)); } catch (IOException | RuntimeException e) { }
      if (nextUrl(to, active)) tell(code);
    }
    else { urlMissed = 0; tell(code); if (code == 200 || code == 204) Gate.ok(); }
    if (code != 200) { c.disconnect(); return null; }
    try (InputStream in = c.getInputStream()) { return new String(in.readAllBytes(), StandardCharsets.UTF_8); }
  }

  static long pid() { try { return ProcessHandle.current().pid(); } catch (Throwable e) { return 0; } }
  static String host() { try { return InetAddress.getLocalHost().getHostName(); } catch (Throwable e) { return "unknown"; } }
  static String q(String v) { return Hooks.q(v); }
}
