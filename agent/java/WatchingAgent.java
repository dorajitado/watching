// Watching JVM 에이전트: 실행 옵션 한 줄로 Java 애플리케이션에 붙는다. 애플리케이션 코드는 고치지 않는다.
//
//   java -javaagent:watching-agent.jar -jar 내서비스.jar
//
// 하는 일
//   - 요청(트랜잭션)과 그 안의 SQL · 외부 호출을 기록해 1초마다 수집 서버로 보낸다
//       들어오는 요청: 서블릿(HttpServlet.service — Tomcat · JBoss · Spring MVC), JDK 내장 HTTP 서버(com.sun.net.httpserver)
//       SQL: JDBC 드라이버의 Statement · PreparedStatement (execute · executeQuery · executeUpdate · executeBatch)
//       나가는 호출: HttpURLConnection, java.net.http.HttpClient 의 send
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
//   WATCHING_TRACE=0  요청 · SQL 추적을 끄고 런타임 지표만 보낸다
//   WATCHING_SQL_RAW=1  SQL 원문을 그대로 기록 (기본은 상수 값을 ? 로 가린 모양만)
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
import watching.rt.Hooks;

public class WatchingAgent {
  static String url, app, key;
  static boolean diag;
  static long gcCountPrev = -1, gcTimePrev = -1;
  static int tick = 0;

  static boolean started, tracing;
  static long droppedSeen;

  public static void premain(String args, Instrumentation inst) { start(inst); }
  public static void agentmain(String args, Instrumentation inst) { start(inst); }

  static String conf(String env, String prop, String def) {
    String v = System.getProperty(prop);
    if (v == null || v.isEmpty()) v = System.getenv(env);
    return v == null || v.isEmpty() ? def : v;
  }

  // 에이전트에서 무슨 일이 생겨도 애플리케이션은 그대로 떠야 한다
  static synchronized void start(Instrumentation inst) {
    if (started) return;
    started = true;
    try {
      url = conf("WATCHING_URL", "watching.url", "http://127.0.0.1:7700").replaceAll("/$", "");
      key = conf("WATCHING_KEY", "watching.key", "");
      String cmd = System.getProperty("sun.java.command", "java-app").split(" ")[0];
      cmd = cmd.replaceAll(".*[\\\\/]", "").replaceAll("\\.jar$", "");
      app = conf("WATCHING_APP", "watching.app", cmd.substring(cmd.lastIndexOf('.') + 1));
      diag = !"0".equals(conf("WATCHING_DIAG", "watching.diag", "1"));
      String why;
      try { why = traceInit(inst); } catch (Throwable e) { why = String.valueOf(e); }
      tracing = why == null;
      Thread t = new Thread(WatchingAgent::loop, "watching-agent");
      t.setDaemon(true);
      t.start();
      if (diag && !"0".equals(conf("WATCHING_PROFILE", "watching.profile", "1"))) {
        Thread p = new Thread(WatchingAgent::profLoop, "watching-profiler");
        p.setDaemon(true);
        p.setPriority(Thread.MIN_PRIORITY);
        p.start();
      }
      System.err.println("[watching] JVM 에이전트 시작: " + app + " → " + url + (tracing ? " · 요청 · SQL 추적 켜짐" : ""));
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
      if (withRuntime && round == 0) runtime(s);
      s.append("}");
      String back;
      try {
        back = post(s.toString());
      } catch (IOException | RuntimeException e) {
        if (n > 0) hold(txs.toString(), n); // 닿지 않음: 모아 두었다가 다시 보낸다
        throw e;
      }
      if (n > 0 && lastCode >= 500) hold(txs.toString(), n);
      else if (n > 0 && (lastCode < 200 || lastCode >= 300)) Hooks.lost(n);
      if (diag && back != null) handle(back);
      if (!tracing || Hooks.pending() == 0) return;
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
    s.append(",\"rt\":{\"lang\":\"java\",\"heap\":").append(heap.getUsed()).append(",\"heapTotal\":").append(heap.getCommitted()).append(",\"heapMax\":").append(max)
      .append(",\"rss\":").append(heap.getCommitted() + non.getCommitted()).append(",\"nonHeap\":").append(non.getUsed())
      .append(",\"gcN\":").append(dN).append(",\"gcMs\":").append(dMs).append(",\"cpu\":").append(String.format(Locale.ROOT, "%.2f", cpu))
      .append(",\"threads\":").append(th.getThreadCount()).append(",\"threadsPeak\":").append(th.getPeakThreadCount()).append(",\"daemon\":").append(th.getDaemonThreadCount())
      .append(",\"deadlocked\":").append(dead == null ? 0 : dead.length).append(",\"classes\":").append(ManagementFactory.getClassLoadingMXBean().getLoadedClassCount())
      .append(",\"up\":").append(rt.getUptime() / 1000).append("}");
    if (tick++ % 12 == 0) {
      s.append(",\"rtInfo\":{\"lang\":\"java\",\"version\":").append(q(System.getProperty("java.version"))).append(",\"pid\":").append(pid())
        .append(",\"arch\":").append(q(System.getProperty("os.arch"))).append(",\"platform\":").append(q(System.getProperty("os.name")))
        .append(",\"vm\":").append(q(rt.getVmName() + " " + rt.getVmVersion())).append(",\"gc\":").append(q(gcNames.toString()))
        .append(",\"entry\":").append(q(System.getProperty("sun.java.command", ""))).append("}");
    }
    s.append(",\"pools\":").append(pools());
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
      Thread t = new Thread(() -> {
        String body;
        try {
          body = "\"ok\":true,\"result\":" + run(kind);
        } catch (Throwable e) {
          body = "\"ok\":false,\"error\":" + q(String.valueOf(e.getMessage() == null ? e : e.getMessage()));
        }
        try { post("{\"type\":\"diag\",\"agent\":" + q(app) + ",\"id\":" + q(id) + "," + body + "}"); } catch (Throwable e) { }
      }, "watching-diag");
      t.setDaemon(true);
      t.start();
    }
  }

  static String run(String kind) throws Exception {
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
  static String post(String json) throws IOException {
    HttpURLConnection c = (HttpURLConnection) URI.create(url + "/ingest").toURL().openConnection();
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
    } catch (IOException e) { tell(0); throw e; }
    lastCode = code;
    tell(code);
    if (code != 200) { c.disconnect(); return null; }
    try (InputStream in = c.getInputStream()) { return new String(in.readAllBytes(), StandardCharsets.UTF_8); }
  }

  static long pid() { try { return ProcessHandle.current().pid(); } catch (Throwable e) { return 0; } }
  static String host() { try { return InetAddress.getLocalHost().getHostName(); } catch (Throwable e) { return "unknown"; } }
  static String q(String v) { return Hooks.q(v); }
}
