// 계측한 코드(서블릿 · JDBC 드라이버 · JDK HTTP 서버/클라이언트)가 부르는 곳.
//
// 이 클래스는 부트스트랩 클래스 경로에 올라간다. 그래야 어떤 클래스 로더에서 읽힌 코드든 여기를 부를 수 있다.
// 부트스트랩에서는 java.sql · java.net.http · 서블릿 API 가 보이지 않으므로 그쪽 객체는 Object 로 받고
// 공개 인터페이스의 메서드를 찾아 부른다(한 번 찾은 것은 기억해 둔다).
//
// 지키는 것
//   - 여기서 난 예외는 절대 애플리케이션으로 나가지 않는다 (모든 진입점이 Throwable 을 삼킨다)
//   - 요청 하나의 기록은 그 요청을 처리하는 스레드에만 붙는다 (ThreadLocal)
//   - 끝난 요청은 크기가 정해진 큐에 넣고, 가득 차면 버리고 센다. 네트워크 전송은 에이전트 스레드가 따로 한다
package watching.rt;

import java.lang.ref.ReferenceQueue;
import java.lang.ref.WeakReference;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicLong;

public final class Hooks {
  private Hooks() { }

  // 계측 종류 (WatchingWeaver 가 끼워 넣는 코드의 첫 번째 인자)
  public static final int SQL = 1, SERVLET = 2, EXCHANGE = 3, URLCONN = 4, HTTPCLIENT = 5, POOL = 6, HTTPASYNC = 7, OKHTTP = 8, OKENQ = 9, OKCHAIN = 10, APACHE4 = 11, APACHE5 = 12, URLOPEN = 13, DBCONN = 14;
  // 메시지 · 캐시 · 문서 DB (Mq). 30 부터는 인자를 모두 넘겨받는다 (enterAll)
  public static final int JEDIS = 15, JPIPE = 16, JEXEC = 17, LETTUCE = 18, LETMANY = 19, LETFLUSH = 20, PIPEOPEN = 21, PIPECLOSE = 22, MONGOOP = 23, MONGO = 24, RABBITLISTEN = 25, KAFKAGOT = 26, JCALL = 27, JSEND = 28,
    RABBITPUB = 30, RABBITSUB = 31, RABBITGOT = 32, KAFKASEND = 33, LETAUTO = 34, JMSSEND = 35;
  public static final int JMSLISTEN = 29; // enter 로 들어가야 하므로 RABBITPUB(30) 보다 작아야 한다

  public static volatile boolean on = false; // 에이전트가 준비를 마치면 켠다
  public static volatile boolean rumLink = true; // WATCHING_RUM_LINK=0: 응답에 브라우저 화면과 잇는 번호를 적지 않는다
  public static volatile boolean clientIp = true; // WATCHING_CLIENT_IP=0: 접속한 쪽의 주소를 보내지 않는다
  public static volatile boolean sqlParams = false; // WATCHING_SQL_PARAMS=1: SQL 의 ? 자리에 넣은 값도 기록
  public static volatile long stackMs = 1000; // WATCHING_STACK_MS: 이보다 오래 걸리는 요청은 어디에 있는지 스택을 떠 둔다 (0 이면 끈다)
  public static volatile boolean sqlRaw = false; // WATCHING_SQL_RAW=1: SQL 원문도 함께 기록

  static final int MAX_STEPS = 500; // 요청 하나에 남기는 구간 수 (수집 서버도 500개까지만 받는다)
  static final int MAX_HELD_STEPS = 4000; // 처리하는 동안 들고 있는 구간 수. 끝날 때 trim 으로 MAX_STEPS 까지 줄인다
  static final int MAX_QUEUE = 10000; // 아직 보내지 않은 요청 기록
  static final ArrayBlockingQueue<Tx> DONE = new ArrayBlockingQueue<Tx>(MAX_QUEUE);
  static final ConcurrentHashMap<Tx, Boolean> ACTIVE = new ConcurrentHashMap<Tx, Boolean>();
  static final AtomicLong DROPPED = new AtomicLong();
  static final Object NESTED_SQL = new Object(), NESTED_API = new Object();
  static final Object PASSING = new Object(); // 기록하지 않기로 한 JMS 작업을 처리하는 중
  public static volatile String[] jmsIgnore = new String[0]; // WATCHING_JMS_IGNORE: 기록하지 않을 JMS 처리 클래스 이름 (끝에 * 가능)

  // 이 스레드가 처리 중인 요청의 번호 (없으면 null). 로그 줄을 요청과 잇는 데 쓴다
  public static String txId() { Tx tx = TL.get().tx; return tx == null ? null : tx.id; }

  public static volatile boolean jmsLogError = true; // WATCHING_JMS_LOG_ERROR=0: JMS 처리 중의 에러 로그를 실패로 보지 않는다
  static final String JMS_TP = "watching_tp"; // JMS 의 속성 이름에는 - 를 쓸 수 없다

  // JMS 처리 함수는 예외를 안에서 잡고 로그만 남기는 일이 많다 (돌려줄 응답이 없다). 처리 중에 남긴 첫 에러 로그를 그 건의 에러로 적는다
  public static void logError(String line) {
    Tx tx = TL.get().tx;
    if (!jmsLogError || tx == null || tx.kind != JMSLISTEN || tx.error != null) return;
    int at = line.lastIndexOf(" | ");
    String m = (at < 0 ? line : line.substring(at + 3)).trim();
    if (!m.isEmpty()) tx.error = cut(m, 300);
  }

  static final class State {
    Tx tx; // 이 스레드가 처리 중인 요청
    int sqlDepth, apiDepth; // 드라이버가 안에서 자기 메서드를 다시 부를 때 두 번 세지 않으려고
    long rs0; // 조회 결과의 다음 줄을 읽기 시작한 시각 (0: 읽는 중이 아니다)
    int connDepth; // 풀이 안에서 드라이버의 연결을 부를 때 두 번 세지 않으려고
    boolean passing; // 기록하지 않는 JMS 작업 안에 있다
    String carry; // 그 작업이 받은 추적 번호: 여기서 다시 보내는 메시지에 그대로 실어 흐름이 끊기지 않게 한다
    boolean busy; // 훅 안에서 부른 코드가 다시 훅으로 들어오는 것을 막는다
  }

  static final class Tx {
    String id, service, trace, parent, rum, error, ip, fwd;
    Gate.Pass pass; // 몰림 막기: 나갈 때 돌려줄 자리
    long start, t0, end;
    long elapsed, sqlNs, apiNs;
    final AtomicLong apiAsync = new AtomicLong(); // 기다리지 않는 호출이 다른 스레드에서 끝나며 더하는 시간
    int sqlCount, more, cutFn; // cutFn: 줄이면서 뺀 함수 수
    ArrayList<Step> steps = new ArrayList<Step>(8);
    java.util.HashMap<Integer, Step> fns; boolean folded; // 맨 바깥에서 부른 함수들 (번호 → 마지막 구간) · 떨어져 있던 호출을 합친 적이 있다
    volatile Step current;
    Object resp; // 끝날 때 상태 코드를 읽을 객체
    ReqInfo http; // 주소 · 헤더 · 응답 코드
    Object req; // 서블릿 요청 객체 (비동기로 넘어갔는지 볼 때 쓴다)
    volatile boolean over; // 기록을 마쳤다 (비동기 요청은 끝나는 길이 여럿이라 한 번만 적는다)
    Throwable late; // 비동기 처리 중에 컨테이너가 알려 준 예외
    boolean threw; // 서블릿 밖으로 예외가 나갔다
    boolean timedOut;
    volatile long first = -1; // 비동기로 넘어간 요청: 처음 스레드가 돌아가기까지 걸린 시간 (ns)
    int kind;
    // 함수 흐름: 지금 들어와 있는 함수들
    int md, mcalls, mskip = MAX_M_DEPTH; // mskip: 재지 않고 지나가는 함수의 깊이 (그 안쪽도 재지 않는다)
    Step[] ms; // 깊이별로 지금 재고 있는 함수 (기록하지 않는 함수면 null)
    Step mcur, mlast; // 가장 안쪽의 기록 중인 함수 · 맨 바깥에서 마지막으로 부른 함수
    // 이 요청이 쓴 자원
    volatile Thread th; String thName; // 지금 처리하는 스레드
    long cpu, mem, cpu0 = -1, mem0 = -1; // 스레드의 CPU 시간(ns) · 할당한 메모리(바이트). cpu0 · mem0: 이 스레드가 맡기 시작했을 때의 값
    long dbcNs, fetchNs, fetchN; int dbcN, apiCount; // DB 연결을 받기까지 · 조회 결과를 읽는 데 걸린 시간과 줄 수
    Object[] rs = new Object[8]; int rsN; // 조회 결과 객체 → 그 SQL 구간 (짝수 자리: 결과, 홀수 자리: 구간)
    Step lastSql;
    ArrayList<Pending> open; volatile Step wait; Mq.Lettuce lettuce; // Redis(Lettuce): 응답을 기다리는 명령들 · 마지막으로 보낸 것 · 묶음 상태
    ArrayList<String> stacks; int stackAt; // 오래 걸리는 동안 떠 둔 스택 (JSON)
    Throwable lastErr; // 마지막으로 적은 예외. 바깥 함수를 지나가며 같은 예외를 여러 번 적지 않게 한다
    int errs;
  }

  static final class Step {
    String t, name, target, err, stack, raw;
    double el; // ms (소수 둘째 자리까지)
    long off, t0, rows = -1;
    int status;
    int i = -1, p = -1; // 이 구간의 번호 · 이 구간을 부른 함수의 번호 (-1: 요청에서 바로)
    int mid = -1, n, kids; // 함수: 함수 번호 · 이어서 부른 횟수 · 이 함수가 부른 것의 수
    long ns; // 함수: 걸린 시간의 합
    long fe, cu = -1, mu = -1; // 조회 결과를 읽은 시간 · 이 구간이 시작될 때까지 이 요청이 쓴 CPU(ns) · 메모리(바이트)
    Object[] params; // ? 자리에 넣은 값
    Step up, last; // 함수: 부른 함수 · 마지막으로 부른 것
    java.util.HashMap<Integer, Step> fns; int nth; // 이 함수가 부른 함수들 (번호 → 마지막 구간) · 같은 곳에서 같은 함수로 몇 번째 구간인가
    boolean open; // HttpURLConnection: 연결만 하고(본문을 보내는 중) 아직 응답을 받지 않았다
    String tp; // 상대 서비스에 실어 보낼 추적 번호 (traceparent)
    int via; // 0 보통, 1 OkHttp, 2 기다리지 않는 호출(끝나는 시각을 나중에 적는다), 3 OkHttp enqueue, 4 Apache HttpClient 4, 5 Apache HttpClient 5
    Pending pending; // via 3: 다른 스레드에서 응답이 올 때 마무리할 것
    Step outer;
    Object self;
    String kind; // redis · mongodb · rabbitmq · kafka (HTTP 호출은 null)
    boolean named, many; // 이름이 정해졌다(아니면 안에서 실제로 보내는 명령에서 얻는다) · 여러 명령의 묶음
  }

  static final ThreadLocal<State> TL = new ThreadLocal<State>() {
    @Override protected State initialValue() { return new State(); }
  };

  // =====================================================================
  // 계측한 코드가 부르는 세 가지
  // =====================================================================

  // 메서드에 들어갈 때. 돌려준 값은 나올 때 exit 에 그대로 넘어온다 (null 이면 기록하지 않는 호출)
  public static Object enter(int kind, Object self, Object a0, Object a1) {
    if (kind == POOL || kind == DBCONN) return connEnter(kind, self); // 풀에서 연결을 받는 시간은 요청 추적을 꺼도 잰다
    if (!on) return null;
    try {
      State s = TL.get();
      if (s.busy) return null;
      s.busy = true;
      try {
        switch (kind) {
          case SQL: return sqlEnter(s, self, a0);
          case SERVLET: return s.tx != null ? null : servletEnter(s, a0, a1);
          case EXCHANGE: return s.tx != null ? null : arrive(s, kind, exchangeInfo(a0), a0, null, true);
          case URLCONN: return urlEnter(s, self, false);
          case URLOPEN: return urlEnter(s, self, true);
          case HTTPCLIENT: return clientEnter(s, a0);
          case HTTPASYNC: { Object c = clientEnter(s, a0); if (c instanceof Step) ((Step) c).via = 2; return c; }
          case OKHTTP: return okEnter(s, self);
          case OKENQ: { Object c = okEnter(s, self); if (c instanceof Step) { Step st = (Step) c; st.via = 3; st.pending = new Pending(st, s.tx); ASYNC.put(self, st.pending); } return c; }
          case OKCHAIN: { Object p = ASYNC.get(self); return p instanceof Pending && !((Pending) p).done ? p : null; } // enqueue 로 보낸 호출만 (execute 는 따로 잰다)
          case APACHE4: case APACHE5: return apacheEnter(s, kind, a0, a1);
          default: return kind >= JEDIS ? Mq.enter(s, kind, self, a0, a1) : null;
        }
      } finally {
        s.busy = false;
      }
    } catch (Throwable e) {
      return null;
    }
  }

  // 인자를 모두 넘겨받는 종류. a 의 내용을 바꾸면 원래 메서드가 바뀐 인자를 받는다 (추적 번호 싣기)
  public static Object enterAll(int kind, Object self, Object[] a) {
    if (!on) return null;
    try {
      State s = TL.get();
      if (s.busy) return null;
      s.busy = true;
      try { return Mq.enterAll(s, kind, self, a); } finally { s.busy = false; }
    } catch (Throwable e) {
      return null;
    }
  }

  // 서블릿 요청은 한 번에 끝나지 않을 수 있다.
  //   비동기(DeferredResult · Callable · CompletableFuture): 처음 스레드는 바로 돌아가고, 결과가 나오면 다른 스레드가 같은 요청을 다시 부른다(ASYNC)
  //   에러 화면: 처리에 실패하면 컨테이너가 /error 를 이어서 부른다(ERROR)
  // 이렇게 이어진 호출은 새 요청이 아니므로 막지 않고, 처음 기록에 이어 적는다
  static final String MARK = "watching.tx";
  static Object servletEnter(State s, Object req, Object resp) throws Exception {
    String[] info = servletInfo(req);
    if (info == null) return null;
    Method[] m = SERVLET_REQ.get(req.getClass());
    if (m[4] == null || m[5] == null || m[6] == null) return arrive(s, SERVLET, info, resp, req, true); // 서블릿 2.5 이하: 비동기가 없다
    Object type = m[4].invoke(req), old = m[5].invoke(req, MARK);
    String kind = type == null ? "REQUEST" : type.toString();
    if (old instanceof Tx && !kind.equals("REQUEST")) {
      Tx tx = (Tx) old;
      synchronized (tx) { if (tx.over || !kind.equals("ASYNC")) return null; }
      tx.resp = resp;
      tx.req = req;
      s.sqlDepth = 0;
      s.apiDepth = 0;
      s.tx = tx;
      takeUp(tx);
      return tx;
    }
    if (kind.equals("ERROR")) { // 필터에서 거절되어 처리 함수까지 가지 못한 요청: 에러 화면의 주소가 아니라 처음 부른 주소로 적는다
      Object uri = m[5].invoke(req, "javax.servlet.error.request_uri");
      if (uri == null) uri = m[5].invoke(req, "jakarta.servlet.error.request_uri");
      if (uri instanceof String) info[1] = (String) uri;
    }
    Object ctx = arrive(s, SERVLET, info, resp, req, kind.equals("REQUEST"));
    if (ctx instanceof Tx) m[6].invoke(req, MARK, ctx);
    return ctx;
  }

  // 요청이 들어왔다: 몰림 막기로 막아야 하면 안내 화면으로 답하고 BLOCKED 를 돌려준다
  static Object arrive(State s, int kind, String[] info, Object resp, Object req, boolean gate) throws Exception {
    if (info == null) return null;
    Object g = gate ? Gate.enter(info[0], info[1], info[7]) : null;
    if (g == Gate.BLOCKED) {
      String[] r = Gate.reply(info[0], info[6]);
      boolean head = "HEAD".equals(info[0]);
      try {
        if (kind == SERVLET) Gate.answerServlet(resp, r, head); else Gate.answerExchange(resp, r, head);
        return Gate.BLOCKED;
      } catch (Throwable e) {
        // 답을 쓰다 실패했다. 503 까지 적혔으면 막은 것으로 끝내고, 아무것도 적지 못했으면 그냥 들여보낸다
        int st = 0;
        try { st = kind == SERVLET ? servletStatus(resp) : exchangeStatus(resp); } catch (Throwable x) { }
        if (st == 503) return Gate.BLOCKED;
      }
    }
    Tx tx = (Tx) txEnter(s, kind, info, resp);
    tx.req = req;
    tx.http = ReqInfo.begin(kind, req, resp, info[0], info[1]);
    if (g instanceof Gate.Pass) tx.pass = (Gate.Pass) g;
    return tx;
  }

  // 계측한 입구 메서드가 부른다: 막은 요청이면 원래 메서드를 부르지 않고 바로 돌아간다
  public static boolean stopped(Object ctx) { return ctx == Gate.BLOCKED; }

  // 메서드에서 나올 때. result: 돌려준 객체(없으면 null), t: 던져진 예외(없으면 null), n: 정수 결과(없으면 -1)
  public static void exit(Object ctx, Object result, Throwable t, long n) {
    if (ctx == null) return;
    if (ctx instanceof PoolCtx) { poolExit((PoolCtx) ctx, t); return; }
    if (ctx instanceof Pending) { pendingDone((Pending) ctx, result, t); return; }
    if (ctx instanceof Mq.Tag) { Mq.subscribed((Mq.Tag) ctx, result); return; }
    try {
      State s = TL.get();
      if (ctx == NESTED_SQL) {
        if (s.sqlDepth > 0) s.sqlDepth--;
        if (result != null && s.tx != null && s.tx.current != null) keepRs(s.tx, result, s.tx.current); // 풀이 감싼 안쪽 결과도 같은 SQL 의 것이다
        return;
      }
      if (ctx == PASSING) { s.passing = false; s.carry = null; return; }
      if (ctx == NESTED_API) { if (s.apiDepth > 0) s.apiDepth--; return; }
      boolean was = s.busy;
      s.busy = true;
      try {
        if (ctx instanceof Step) stepExit(s, (Step) ctx, result, t, n);
        else if (ctx instanceof Tx) txExit(s, (Tx) ctx, t);
      } finally {
        s.busy = was;
      }
    } catch (Throwable e) {
      // 기록에 실패해도 애플리케이션은 그대로 간다
    }
  }

  // =====================================================================
  // DB 커넥션 풀 (HikariCP · Tomcat JDBC · DBCP2): 연결을 받기까지 걸린 시간을 재고, 풀 상태는 풀 객체에 직접 물어본다 (JMX 설정이 필요 없다)
  // =====================================================================
  public static volatile boolean poolsOn = true;
  static final class PoolCtx { final Object ds; final boolean outer; final long t0 = System.nanoTime(); PoolCtx(Object ds, boolean outer) { this.ds = ds; this.outer = outer; } }
  static final class PoolStat { long n, fail; double sum, max; }
  static final java.util.Map<Object, PoolStat> POOLS = new java.util.WeakHashMap<Object, PoolStat>(); // 풀 객체가 버려지면 함께 사라진다

  static Object connEnter(int kind, Object self) {
    if (self == null || (kind == POOL ? !poolsOn : !on)) return null;
    State s = TL.get();
    if (kind == DBCONN && (s.connDepth > 0 || s.tx == null)) return null; // 풀이 부른 것이거나, 요청 밖(풀이 미리 만드는 연결)이다
    return new PoolCtx(kind == POOL ? self : null, s.connDepth++ == 0);
  }

  static void poolExit(PoolCtx c, Throwable t) {
    try {
      long took = System.nanoTime() - c.t0;
      State s = TL.get();
      if (c.outer) s.connDepth = 0; else if (s.connDepth > 0) s.connDepth--;
      Tx tx = s.tx;
      if (tx != null && c.outer && !s.busy) {
        tx.dbcNs += took; tx.dbcN++;
        if (took >= 1000000L || t != null) { // 기다림이 눈에 띄면 구간으로도 남긴다
          Step st = new Step();
          st.t = "conn"; st.name = c.ds == null ? "DB 접속" : "DB 연결 받기"; st.target = c.ds == null ? null : poolName(c.ds);
          st.off = Math.max(0, Math.round((c.t0 - tx.t0) / 1e6)); st.el = ms2(took);
          if (t != null) { st.err = message(t); st.stack = stack(t); tx.lastErr = t; }
          place(tx, st);
        }
      }
      if (c.ds == null) return;
      double ms = took / 1e6;
      synchronized (POOLS) {
        PoolStat st = POOLS.get(c.ds);
        if (st == null) { if (POOLS.size() >= 50) return; POOLS.put(c.ds, st = new PoolStat()); }
        st.n++; st.sum += ms; if (ms > st.max) st.max = ms; if (t != null) st.fail++;
      }
    } catch (Throwable e) { }
  }

  static String poolName(Object ds) { Object n = call(ds, "getPoolName"); return n instanceof String && !((String) n).isEmpty() ? cut((String) n, 100) : ds.getClass().getSimpleName(); }
  static Object call(Object o, String m) { try { return o == null ? null : o.getClass().getMethod(m).invoke(o); } catch (Throwable e) { return null; } }
  static int num(Object o, String m) { Object v = call(o, m); return v instanceof Number ? ((Number) v).intValue() : -1; }
  static boolean isA(Class<?> c, String name) { for (; c != null; c = c.getSuperclass()) if (c.getName().equals(name)) return true; return false; }

  // 에이전트가 5초마다 부른다: [{name,kind,max,total,idle,waiting,acqN,acqAvg,acqMax,acqFail}]
  public static String poolsJson() {
    StringBuilder s = new StringBuilder("[");
    try {
      java.util.List<Object[]> list = new java.util.ArrayList<Object[]>();
      synchronized (POOLS) {
        for (java.util.Map.Entry<Object, PoolStat> e : POOLS.entrySet()) {
          PoolStat st = e.getValue();
          list.add(new Object[] { e.getKey(), st.n, st.sum, st.max, st.fail });
          st.n = 0; st.sum = 0; st.max = 0; st.fail = 0;
        }
      }
      java.util.Set<String> names = new java.util.HashSet<String>();
      for (Object[] p : list) {
        Object ds = p[0];
        if (ds == null) continue;
        Class<?> c = ds.getClass();
        String kind, name;
        int active, idle, max, waiting;
        if (isA(c, "com.zaxxer.hikari.HikariDataSource")) {
          kind = "HikariCP";
          Object mx = call(ds, "getHikariPoolMXBean");
          active = num(mx, "getActiveConnections"); idle = num(mx, "getIdleConnections"); waiting = num(mx, "getThreadsAwaitingConnection");
          max = num(ds, "getMaximumPoolSize");
          name = (String) call(ds, "getPoolName");
        } else if (isA(c, "org.apache.tomcat.jdbc.pool.DataSourceProxy")) {
          kind = "Tomcat JDBC";
          active = num(ds, "getActive"); idle = num(ds, "getIdle"); waiting = num(ds, "getWaitCount"); max = num(ds, "getMaxActive");
          name = (String) call(ds, "getPoolName");
        } else {
          kind = "DBCP2";
          active = num(ds, "getNumActive"); idle = num(ds, "getNumIdle"); waiting = -1; max = num(ds, "getMaxTotal");
          name = null;
        }
        if (name == null || name.isEmpty()) name = kind;
        String base = name;
        for (int i = 2; !names.add(name); i++) name = base + " #" + i;
        long n = (Long) p[1];
        if (s.length() > 1) s.append(",");
        s.append("{\"name\":").append(q(name));
        if (max >= 0) s.append(",\"max\":").append(max);
        if (active >= 0 && idle >= 0) s.append(",\"total\":").append(active + idle).append(",\"idle\":").append(idle);
        if (waiting >= 0) s.append(",\"waiting\":").append(waiting);
        s.append(",\"acqN\":").append(n).append(",\"acqAvg\":").append(n > 0 ? Math.round((Double) p[2] / n * 100) / 100.0 : 0).append(",\"acqMax\":").append(Math.round((Double) p[3] * 100) / 100.0).append(",\"acqFail\":").append((Long) p[4]).append("}");
      }
    } catch (Throwable e) { return "[]"; }
    return s.append("]").toString();
  }

  // Connection.prepareStatement(sql) 이 돌려준 문장 객체에 SQL 을 적어 둔다 (실행할 때는 SQL 이 인자로 오지 않으므로)
  public static void prepared(Object stmt, String sql) {
    if (!on || stmt == null || sql == null) return;
    try { PREPARED.put(stmt, sql); } catch (Throwable e) { }
  }

  // =====================================================================
  // 요청 (트랜잭션)
  // =====================================================================

  // info: { 메서드, 경로, traceparent 헤더, x-watching-rum 헤더, 접속한 쪽의 주소, x-forwarded-for 헤더, accept 헤더, 애플리케이션이 놓인 앞부분 주소(/shop 등) }
  static Object txEnter(State s, int kind, String[] info, Object resp) {
    if (info == null) return null;
    Tx tx = new Tx();
    tx.kind = kind;
    tx.id = hex(ThreadLocalRandom.current().nextLong() & 0xffffffffffffL, 12);
    tx.service = (info[0] == null ? "?" : info[0]) + " " + route(info[1]);
    tx.resp = resp;
    follow(tx, info[2]);
    if (info[3] != null && !info[3].isEmpty()) tx.rum = cut(info[3], 32);
    else if (rumLink && info.length > 8 && fromScript(info)) link(kind, resp, tx.id);
    if (clientIp) { tx.ip = info[4]; String f = info[5]; tx.fwd = f != null && f.length() > 300 ? f.substring(f.length() - 300) : f; }
    return open(s, tx);
  }

  // 부른 쪽 서비스가 실어 보낸 추적 번호(W3C traceparent): 00-<32자리>-<16자리>-..
  static void follow(Tx tx, String tp) {
    if (tp == null) return;
    tp = tp.trim().toLowerCase();
    if (tp.length() >= 53 && tp.startsWith("00-") && tp.charAt(35) == '-' && tp.charAt(52) == '-' && isHex(tp, 3, 35) && isHex(tp, 36, 52)) {
      tx.trace = tp.substring(3, 35);
      tx.parent = tp.substring(36, 52);
    }
  }

  // 이 스레드가 이 요청을 처리하기 시작한다
  static Tx open(State s, Tx tx) {
    if (tx.id == null) tx.id = hex(ThreadLocalRandom.current().nextLong() & 0xffffffffffffL, 12);
    tx.start = System.currentTimeMillis();
    tx.t0 = System.nanoTime();
    s.sqlDepth = 0;
    s.apiDepth = 0;
    s.tx = tx;
    takeUp(tx);
    ACTIVE.put(tx, Boolean.TRUE);
    return tx;
  }

  static void txExit(State s, Tx tx, Throwable t) {
    if (s.tx == tx) s.tx = null;
    leave(tx);
    s.sqlDepth = 0;
    s.apiDepth = 0;
    tx.threw = tx.kind == SERVLET && t != null;
    if (tx.kind == SERVLET && t == null && goesOn(tx)) return; // 비동기로 넘어갔다: 다 끝나면 적는다
    finish(tx, tx.kind > JEDIS ? Mq.cause(t) : t);
  }

  // 이 스레드가 요청을 맡았다 · 내려놓는다: 그 사이에 스레드가 쓴 CPU 시간과 할당한 메모리를 요청의 것으로 센다
  static void takeUp(Tx tx) {
    Thread th = Thread.currentThread();
    tx.thName = th.getName();
    tx.cpu0 = Res.cpu(); tx.mem0 = Res.mem();
    tx.th = th;
  }
  static void leave(Tx tx) {
    tx.th = null;
    if (tx.cpu0 >= 0) { tx.cpu += Math.max(0, Res.cpu() - tx.cpu0); tx.cpu0 = -2; }
    if (tx.mem0 >= 0) { tx.mem += Math.max(0, Res.mem() - tx.mem0); tx.mem0 = -2; }
  }
  // 스레드가 지금까지 쓴 CPU 시간(ns) · 할당한 메모리(바이트). 알 수 없으면 -1 (가상 스레드 · 지원하지 않는 JVM)
  static final class Res {
    static final java.lang.management.ThreadMXBean MX;
    static final Object ALLOC; // com.sun.management.ThreadMXBean (없는 JVM 도 있다)
    static {
      java.lang.management.ThreadMXBean m = null; Object a = null;
      try { m = java.lang.management.ManagementFactory.getThreadMXBean(); if (!m.isCurrentThreadCpuTimeSupported()) m = null; else if (!m.isThreadCpuTimeEnabled()) m.setThreadCpuTimeEnabled(true); } catch (Throwable e) { m = null; }
      try { a = Alloc.of(); } catch (Throwable e) { }
      MX = m; ALLOC = a;
    }
    static long cpu() { try { return MX == null ? -1 : MX.getCurrentThreadCpuTime(); } catch (Throwable e) { return -1; } }
    static long mem() { try { return ALLOC == null ? -1 : Alloc.now(ALLOC); } catch (Throwable e) { return -1; } }
  }
  static final class Alloc {
    static Object of() {
      java.lang.management.ThreadMXBean m = java.lang.management.ManagementFactory.getThreadMXBean();
      if (!(m instanceof com.sun.management.ThreadMXBean)) return null;
      com.sun.management.ThreadMXBean x = (com.sun.management.ThreadMXBean) m;
      return x.isThreadAllocatedMemorySupported() && x.isThreadAllocatedMemoryEnabled() ? x : null;
    }
    static long now(Object x) { return ((com.sun.management.ThreadMXBean) x).getThreadAllocatedBytes(Thread.currentThread().getId()); }
  }

  // 비동기로 넘어간 요청인가. 그러면 끝났을 때 알려 달라고 걸어 둔다
  static boolean goesOn(Tx tx) {
    try {
      if (tx.req == null) return false;
      Method[] m = SERVLET_REQ.get(tx.req.getClass());
      if (m.length == 0 || m[7] == null || m[8] == null || !Boolean.TRUE.equals(m[7].invoke(tx.req))) return false;
      Object ac = m[8].invoke(tx.req);
      Class<?> i = iface(ac.getClass(), ".servlet.AsyncContext");
      Method add = null;
      for (Method x : i.getMethods()) if (x.getName().equals("addListener") && x.getParameterTypes().length == 1) add = x;
      Class<?> l = add.getParameterTypes()[0];
      // 함수 흐름은 스레드마다 처음부터 다시 쌓는다
      tx.current = null; tx.md = 0; tx.mcur = null; tx.mlast = null; tx.ms = null; tx.fns = null; tx.mskip = MAX_M_DEPTH;
      if (tx.first < 0) tx.first = System.nanoTime() - tx.t0;
      add.invoke(ac, java.lang.reflect.Proxy.newProxyInstance(l.getClassLoader(), new Class<?>[] { l }, new Late(tx)));
      return true;
    } catch (Throwable e) {
      return false;
    }
  }

  // 연결을 열어 두고 소식을 흘려보내는 응답(SSE)인가. 여는 데 걸린 시간까지만 재고 자리도 돌려준다. (첫 소식을 보내야 알 수 있어 1초마다 다시 본다)
  static boolean streaming(Object resp) {
    try {
      Class<?> i = resp == null ? null : iface(resp.getClass(), ".servlet.http.HttpServletResponse");
      Object ct = i == null ? null : i.getMethod("getContentType").invoke(resp);
      return ct != null && ct.toString().startsWith("text/event-stream");
    } catch (Throwable e) { return false; }
  }

  // 비동기 요청이 끝났을 때 컨테이너가 부른다 (AsyncListener)
  static final class Late implements java.lang.reflect.InvocationHandler {
    final Tx tx;
    Late(Tx tx) { this.tx = tx; }
    @Override public Object invoke(Object self, Method m, Object[] a) {
      String n = m.getName();
      if (n.equals("equals")) return a[0] == self;
      if (n.equals("hashCode")) return System.identityHashCode(self);
      if (n.equals("toString")) return "watching";
      try {
        if (n.equals("onTimeout")) tx.timedOut = true;
        else if (n.equals("onError")) {
          Object t = a[0] == null ? null : a[0].getClass().getMethod("getThrowable").invoke(a[0]);
          if (t instanceof Throwable && !(t instanceof java.io.IOException)) tx.late = (Throwable) t; // 받는 쪽이 먼저 끊은 것은 에러로 보지 않는다
        } else if (n.equals("onComplete")) finish(tx, tx.late);
      } catch (Throwable e) { }
      return null;
    }
  }

  static void finish(Tx tx, Throwable t) {
    synchronized (tx) { if (tx.over) return; tx.over = true; }
    long ns = tx.first >= 0 && streaming(tx.resp) ? tx.first : System.nanoTime() - tx.t0;
    ACTIVE.remove(tx);
    Mq.settle(tx);
    tx.wait = null; tx.lettuce = null;
    if (tx.pass != null) { tx.pass.leave(); tx.pass = null; }
    tx.apiNs += tx.apiAsync.get();
    tx.elapsed = Math.round(ns / 1e6);
    tx.end = tx.start + tx.elapsed;
    tx.current = null;
    int status = 0;
    try {
      if (tx.kind == SERVLET) status = tx.threw ? thrownStatus(tx.resp, t) : servletStatus(tx.resp);
      else if (tx.kind == EXCHANGE) status = exchangeStatus(tx.resp);
    } catch (Throwable e) { }
    if (tx.http != null) tx.http.end(tx.kind, tx.req, tx.resp, status);
    tx.resp = null;
    tx.req = null;
    tx.rs = null; tx.rsN = 0; tx.lastSql = null;
    if (t != null) {
      tx.error = message(t);
    } else if (status >= 500) {
      // 응답이 5xx 이면 에러로 적고, 원인이 된 구간의 메시지를 함께 남긴다 (Node.js 에이전트와 같은 모양)
      // 'HTTP 500' 뿐이면 어느 호출이 그렇게 답했는지 적는다
      String cause = null, bare = null;
      for (int i = tx.steps.size() - 1; i >= 0 && cause == null; i--) {
        Step b = tx.steps.get(i);
        if (b.err == null) continue;
        if (b.mid >= 0 || !b.err.startsWith("HTTP ") || b.err.length() > 8) cause = b.err;
        else if (bare == null) bare = (b.target == null ? "" : b.target + " ") + b.name + " 호출이 " + b.err + " 으로 답함";
      }
      if (cause == null) cause = bare;
      if (cause == null && tx.timedOut) cause = "비동기 처리가 정해진 시간 안에 끝나지 않음";
      tx.error = "HTTP " + status + (cause == null ? "" : " · " + cause);
    }
    trim(tx); // 큐에 쌓아 두기 전에 줄인다
    if (!DONE.offer(tx)) DROPPED.incrementAndGet(); // 큐가 가득 차면 기다리지 않고 버린다
  }

  // 구간이 MAX_STEPS 를 넘으면 앞에서부터 자르지 않고, 요청의 처음부터 끝까지가 보이게 덜 중요한 함수를 뺀다.
  // 먼저 남기는 것: 맨 바깥 함수, SQL · 외부 호출 · 에러 난 함수와 그것을 부른 함수들, 바깥에서 두 번째 층의 함수. 남은 자리는 오래 걸린 함수부터. 순서는 그대로 둔다.
  static void trim(Tx tx) {
    // 비동기 요청은 다른 스레드가 아직 구간을 넣고 있을 수 있다. 쓰던 목록은 건드리지 않고 새로 만들어 바꾼다
    final ArrayList<Step> all = tx.folded ? ordered(tx.steps) : new ArrayList<Step>(tx.steps);
    int size = all.size();
    tx.steps = all;
    tx.fns = null;
    if (size > MAX_STEPS) {
      boolean[] keep = new boolean[size];
      int left = MAX_STEPS;
      for (int pass = 0; pass < 3; pass++) { // 0: 맨 바깥 함수, 1: SQL · 외부 호출 · 에러, 2: 그다음 층의 함수
        for (int i = 0; i < size && left > 0; i++) {
          Step s = all.get(i);
          boolean must = pass == 0 ? s.mid >= 0 && s.p < 0 : pass == 1 ? s.mid < 0 || s.err != null : s.p >= 0 && all.get(s.p).p < 0;
          if (must) left = take(all, keep, i, left);
        }
      }
      Integer[] order = new Integer[size];
      for (int i = 0; i < size; i++) order[i] = i;
      java.util.Arrays.sort(order, new java.util.Comparator<Integer>() { // 오래 걸린 것부터 (같으면 먼저 부른 것부터)
        @Override public int compare(Integer a, Integer b) { return Long.compare(all.get(b).ns, all.get(a).ns); }
      });
      for (int k = 0; k < size && left > 0; k++) left = take(all, keep, order[k], left);
      int[] at = new int[size];
      ArrayList<Step> kept = new ArrayList<Step>(MAX_STEPS);
      for (int i = 0; i < size; i++) {
        Step s = all.get(i);
        if (!keep[i]) { if (s.mid >= 0) tx.cutFn++; else tx.more++; continue; }
        at[i] = kept.size();
        if (s.p >= 0) s.p = at[s.p]; // 부른 함수는 늘 앞에 있고 함께 남는다
        s.i = at[i];
        kept.add(s);
      }
      tx.steps = kept;
    }
    for (Step s : tx.steps) { s.up = null; s.last = null; s.fns = null; } // 뺀 구간이 메모리에 남지 않게
  }

  // 모은 함수가 나중에 부른 것은 목록의 뒤쪽에 있다. 부른 함수 바로 아래로 옮긴다 (화면은 앞에서부터 읽으며 층을 그린다)
  static ArrayList<Step> ordered(ArrayList<Step> src) {
    int n = src.size();
    int[] first = new int[n + 1], next = new int[n]; // first[n]: 맨 바깥
    java.util.Arrays.fill(first, -1);
    for (int i = n - 1; i >= 0; i--) { int p = src.get(i).p; if (p < 0) p = n; next[i] = first[p]; first[p] = i; }
    ArrayList<Step> out = new ArrayList<Step>(n);
    int[] at = new int[n], stack = new int[n + 1];
    int sp = 0;
    if (first[n] >= 0) stack[sp++] = first[n];
    while (sp > 0) {
      int i = stack[--sp];
      at[i] = out.size();
      out.add(src.get(i));
      if (next[i] >= 0) stack[sp++] = next[i];
      if (first[i] >= 0) stack[sp++] = first[i];
    }
    for (Step s : out) if (s.p >= 0) s.p = at[s.p];
    for (int i = 0; i < n; i++) out.get(i).i = i;
    return out;
  }

  // i 번 구간을 그것을 부른 함수들과 함께 남긴다. 자리가 모자라면 아무것도 남기지 않는다
  static int take(ArrayList<Step> all, boolean[] keep, int i, int left) {
    int need = 0;
    for (int j = i; j >= 0 && !keep[j]; j = all.get(j).p) need++;
    if (need > left) return left;
    for (int j = i; j >= 0 && !keep[j]; j = all.get(j).p) keep[j] = true;
    return left - need;
  }

  static Step begin(State s, Tx tx, String type, String name, String target) {
    Step st = new Step();
    st.t = type;
    st.name = name;
    st.target = target;
    st.outer = tx.current;
    place(tx, st);
    tx.current = st;
    long now = System.nanoTime();
    st.off = Math.round((now - tx.t0) / 1e6);
    st.t0 = now;
    return st;
  }

  // 구간을 순서대로 넣고, 어느 함수가 불렀는지 적는다
  static void place(Tx tx, Step st) {
    if (tx.cpu0 >= 0) st.cu = tx.cpu + Math.max(0, Res.cpu() - tx.cpu0);
    if (tx.mem0 >= 0) st.mu = tx.mem + Math.max(0, Res.mem() - tx.mem0);
    Step up = tx.mcur;
    if (up != null) { st.p = up.i; up.kids++; up.last = st; } else tx.mlast = st;
    if (tx.steps.size() < MAX_HELD_STEPS) { st.i = tx.steps.size(); tx.steps.add(st); } else tx.more++;
  }

  // =====================================================================
  // 함수 흐름: 애플리케이션 자신의 함수가 어떤 순서로 불렸고 얼마나 걸렸는가
  // 상용 APM 과 같은 방식이다: 클래스가 읽힐 때 함수의 앞뒤에 아래 세 가지를 부르는 명령을 넣어 둔다(WatchingWeaver).
  // 요청을 처리하는 스레드에서만 재고, 요청 하나에 남기는 수와 깊이를 제한한다.
  // =====================================================================
  static final int MAX_M_STEPS = 3000, MAX_M_DEPTH = 64, MAX_M_CALLS = 100000;
  static final class M { String name, cls, src; }
  static volatile M[] METHODS = new M[256];
  static int methodCount;

  // 함수 하나를 등록하고 번호를 돌려준다
  public static synchronized int method(String cls, String name, String file, int line) {
    M m = new M();
    int dot = cls.lastIndexOf('.');
    m.cls = cls;
    m.name = cls.substring(dot + 1).replace('$', '.') + "." + name;
    m.src = file == null ? null : line > 0 ? file + ":" + line : file;
    if (methodCount == METHODS.length) METHODS = java.util.Arrays.copyOf(METHODS, methodCount * 2);
    METHODS[methodCount] = m;
    return methodCount++;
  }

  public static void mEnter(int id) {
    State s = TL.get();
    Tx tx = s.tx;
    if (tx == null || s.busy || tx.over) return; // 요청을 처리하는 중이 아니면 아무것도 하지 않는다
    int d = tx.md++;
    if (d >= MAX_M_DEPTH) return;
    if (tx.ms == null) tx.ms = new Step[MAX_M_DEPTH];
    tx.ms[d] = null;
    if (d > tx.mskip) return;
    Step up = tx.mcur, last = up != null ? up.last : tx.mlast, st;
    if (++tx.mcalls > MAX_M_CALLS) { // 아주 많이 불렀다: 이미 본 함수는 횟수만 세고 지나가고, 처음 보는 함수만 계속 잰다
      java.util.HashMap<Integer, Step> m = up != null ? up.fns : tx.fns;
      st = m == null ? null : m.get(id);
      if (st != null) { st.n++; tx.mskip = d; return; }
    }
    if (last != null && last.mid == id && last.kids == 0 && last.err == null) { // 같은 함수를 이어서 또 부르면 한 줄에 횟수로 모은다
      st = last;
      st.n++;
    } else if ((st = again(tx, up, id)) != null) {
      st.n++;
      tx.folded = true;
      if (up != null) up.last = st; else tx.mlast = st;
    } else {
      if (tx.steps.size() >= MAX_M_STEPS) return; // 남은 자리는 SQL · 외부 호출의 몫으로 둔다
      st = new Step();
      st.t = "method";
      st.mid = id;
      st.n = 1;
      st.up = up;
      st.off = Math.round((System.nanoTime() - tx.t0) / 1e6);
      place(tx, st);
      java.util.HashMap<Integer, Step> m = up != null ? up.fns : tx.fns;
      if (m == null) { m = new java.util.HashMap<Integer, Step>(8); if (up != null) up.fns = m; else tx.fns = m; }
      Step old = m.put(id, st);
      st.nth = old == null ? 1 : old.nth + 1;
    }
    tx.ms[d] = st;
    tx.mcur = st;
    st.t0 = System.nanoTime();
  }

  // 같은 곳에서 같은 함수를 여러 번(사이에 다른 함수가 끼어도) 부르면 새 줄을 만들지 않고 마지막 줄에 횟수로 모은다.
  // 되풀이되는 함수가 자리를 다 차지해 뒤의 흐름이 사라지지 않게 한다. 이미 모은 함수의 안쪽이거나 줄이 많아졌으면 두 번째부터 바로 모은다.
  static final int SAME_FN = 20, MANY_STEPS = 1000;
  static Step again(Tx tx, Step up, int id) {
    java.util.HashMap<Integer, Step> m = up != null ? up.fns : tx.fns;
    Step old = m == null ? null : m.get(id);
    if (old == null || old.err != null) return null;
    return old.nth >= SAME_FN || up != null && up.n > 1 || tx.steps.size() > MANY_STEPS ? old : null;
  }

  public static void mExit() { mEnd(null); }

  public static Throwable mThrow(Throwable t) {
    mEnd(t);
    return t;
  }

  static void mEnd(Throwable t) {
    State s = TL.get();
    Tx tx = s.tx;
    if (tx == null || s.busy) return;
    int d = tx.md - 1;
    if (d < 0) return; // 요청이 시작되기 전에 들어온 함수
    tx.md = d;
    if (d == tx.mskip) tx.mskip = MAX_M_DEPTH;
    if (d >= MAX_M_DEPTH || tx.ms == null) return;
    Step st = tx.ms[d];
    if (st == null) return;
    tx.ms[d] = null;
    st.ns += System.nanoTime() - st.t0;
    tx.mcur = st.up;
    if (t == null || tx.lastErr == t) return; // 같은 예외는 처음 난 함수에만 적는다
    tx.lastErr = t;
    if (tx.errs++ >= 20) return;
    s.busy = true;
    try { st.err = message(t); st.stack = stack(t); } catch (Throwable e) { } finally { s.busy = false; }
  }

  static void stepExit(State s, Step st, Object result, Throwable t, long n) {
    if (st.kind != null) { Mq.close(s, st, result, t); return; }
    long ns = System.nanoTime() - st.t0;
    boolean sql = "sql".equals(st.t);
    if (sql) s.sqlDepth = 0; else s.apiDepth = 0;
    st.el = ms2(ns);
    Tx tx = s.tx;
    if (tx != null) {
      if (sql) { tx.sqlNs += ns; tx.sqlCount++; tx.lastSql = st; } else { tx.apiNs += ns - st.ns; if (st.ns == 0) tx.apiCount++; } // ns: 연결할 때 이미 더한 시간
      tx.current = st.outer;
    }
    st.outer = null;
    Object self = st.self;
    st.self = null;
    if (st.via >= 4 && self != null) { try { callWith(self, "removeHeaders", new Class<?>[] { String.class }, TP); } catch (Throwable e) { } }
    if (st.open) {
      if (t == null) { st.ns = ns; return; } // 연결만 했다: 응답을 받을 때 이어서 잰다
      st.open = false;
    }
    // HttpURLConnection 은 4xx · 5xx 도 예외로 알린다. 응답은 받은 것이므로 다른 방식의 호출과 똑같이 상태로 적는다 (예외의 글에는 주소가 ? 뒤까지 통째로 들어 있기도 하다)
    if (t instanceof java.io.IOException && self instanceof java.net.HttpURLConnection && (t instanceof java.io.FileNotFoundException || String.valueOf(t.getMessage()).startsWith("Server returned HTTP response code"))) {
      try {
        int code = ((java.net.HttpURLConnection) self).getResponseCode(); // 이미 받은 값
        if (code >= 400) { st.status = code; if (code >= 500) st.err = "HTTP " + code; return; }
      } catch (Throwable e) { }
    }
    if (t != null) {
      st.err = message(t);
      st.stack = stack(t);
      if (tx != null) tx.lastErr = t;
      return;
    }
    if (st.via == 3) { // OkHttp enqueue: 응답은 다른 스레드에서 온다. 이미 왔으면 그때 적은 시간을 둔다
      Pending p = st.pending;
      if (p != null) synchronized (p) { p.counted = ns; if (p.done) { st.el = p.el; if (tx != null && p.ns > ns) tx.apiAsync.addAndGet(p.ns - ns); } }
      return;
    }
    if (st.via == 2 && result instanceof java.util.concurrent.CompletableFuture) { whenDone(st, tx, (java.util.concurrent.CompletableFuture<?>) result, ns); return; }
    if (sql) {
      if (n >= 0) st.rows = n; // executeUpdate 가 돌려준 행 수
      else if (result instanceof int[]) { long sum = 0; for (int v : (int[]) result) if (v > 0) sum += v; st.rows = sum; } // executeBatch
      else if (result instanceof long[]) { long sum = 0; for (long v : (long[]) result) if (v > 0) sum += v; st.rows = sum; }
      else if (result != null) { st.rows = 0; if (tx != null) keepRs(tx, result, st); } // executeQuery: 애플리케이션이 읽어 가는 줄을 센다
      return;
    }
    int code = 0;
    try {
      if (self instanceof java.net.HttpURLConnection) code = ((java.net.HttpURLConnection) self).getResponseCode(); // 이미 받은 값을 돌려준다
      else if (st.via == 1) code = num(result, "code");
      else if (st.via == 4) { Object c = callAny(callAny(result, "getStatusLine"), "getStatusCode"); if (c instanceof Number) code = ((Number) c).intValue(); }
      else if (st.via == 5) { Object c = callAny(result, "getCode"); if (c instanceof Number) code = ((Number) c).intValue(); }
      else if (result != null) code = clientStatus(result);
    } catch (Throwable e) { }
    if (code > 0) st.status = code;
    if (code >= 500) st.err = "HTTP " + code;
  }

  // =====================================================================
  // SQL (JDBC)
  // =====================================================================

  static final WeakMap PREPARED = new WeakMap(); // 문장 객체 → SQL
  static final WeakMap PARAMS = new WeakMap(); // 문장 객체 → ? 자리에 넣은 값

  // PreparedStatement.setXxx(번호, 값) 을 부를 때 (WATCHING_SQL_PARAMS=1 일 때만 심는다)
  static final int MAX_PARAMS = 50;
  public static void param(Object stmt, int i, Object v) {
    if (!on || !sqlParams || stmt == null || i < 1 || i > MAX_PARAMS) return;
    try {
      Object[] a = (Object[]) PARAMS.get(stmt);
      if (a == null || a.length < i) { a = a == null ? new Object[Math.max(i, 4)] : java.util.Arrays.copyOf(a, Math.min(MAX_PARAMS, i * 2)); PARAMS.put(stmt, a); }
      a[i - 1] = v == null ? NULL : v instanceof Number || v instanceof Boolean ? v : v instanceof byte[] ? "(이진 자료 " + ((byte[]) v).length + "바이트)" : v instanceof java.io.InputStream || v instanceof java.io.Reader ? "(긴 자료)" : cut(String.valueOf(v), 200);
    } catch (Throwable e) { }
  }
  static final Object NULL = new Object();

  // 조회 결과(ResultSet)의 next(): 몇 줄을 읽었고 읽는 데 얼마나 걸렸는가
  static void keepRs(Tx tx, Object rs, Step st) {
    if (tx.rs == null || !"sql".equals(st.t)) return;
    int at = (tx.rsN++ % 4) * 2; // 한꺼번에 여는 결과는 몇 개 안 된다: 최근 4개만 기억한다
    tx.rs[at] = rs; tx.rs[at + 1] = st;
  }
  public static void rowStart() { if (on) { State s = TL.get(); if (s.tx != null) s.rs0 = System.nanoTime(); } }
  public static void row(boolean got, Object rs) {
    if (!on) return;
    State s = TL.get();
    if (s.rs0 == 0) return; // 감싼 결과: 안쪽에서 이미 셌다
    long ns = System.nanoTime() - s.rs0;
    s.rs0 = 0;
    Tx tx = s.tx;
    if (tx == null || s.busy || tx.rs == null) return;
    Step st = tx.lastSql;
    for (int i = 0; i < 8; i += 2) if (tx.rs[i] == rs) { st = (Step) tx.rs[i + 1]; break; }
    tx.fetchNs += ns;
    if (got) tx.fetchN++;
    if (st == null) return;
    st.fe += ns;
    if (st.rows < 0) st.rows = 0;
    if (got) st.rows++;
  }
  static final WeakMap TARGETS = new WeakMap(); // 커넥션 객체 → Db
  static final class Db { final String name; final Sql how; Db(String name, Sql how) { this.name = name; this.how = how; } } // 접속한 DB: 이름과 문법
  static final Db UNKNOWN_DB = new Db("db", Sql.PG);

  static Object sqlEnter(State s, Object self, Object a0) {
    Tx tx = s.tx;
    if (tx == null) return null; // 요청 밖에서 도는 SQL 은 기록하지 않는다
    if (s.sqlDepth > 0) { s.sqlDepth++; return NESTED_SQL; }
    String sql = a0 instanceof String ? (String) a0 : (String) PREPARED.get(self);
    if (sql != null && sql.trim().isEmpty()) { s.sqlDepth = 1; return NESTED_SQL; } // 풀이 연결이 살아 있는지 확인하려고 보내는 빈 문장은 기록하지 않는다
    Db db = target(self);
    Step st = begin(s, tx, "sql", sql == null ? "(SQL 문장을 알 수 없음)" : Sql.shape(sql, db.how), db.name);
    if (sqlRaw && sql != null) st.raw = cut(sql, 8000);
    if (sqlParams && !(a0 instanceof String)) { Object[] p = (Object[]) PARAMS.get(self); if (p != null) st.params = p.clone(); }
    s.sqlDepth = 1;
    return st;
  }

  static volatile Method mGetConnection, mGetMetaData, mGetURL;

  // 문장 객체 → 커넥션 → 접속 주소에서 "db이름@호스트" 를 얻는다. 커넥션마다 한 번만 계산한다.
  static Db target(Object stmt) {
    try {
      if (mGetConnection == null) {
        ClassLoader pl = ClassLoader.getPlatformClassLoader();
        mGetMetaData = Class.forName("java.sql.Connection", false, pl).getMethod("getMetaData");
        mGetURL = Class.forName("java.sql.DatabaseMetaData", false, pl).getMethod("getURL");
        mGetConnection = Class.forName("java.sql.Statement", false, pl).getMethod("getConnection");
      }
      Object conn = mGetConnection.invoke(stmt);
      if (conn == null) return UNKNOWN_DB;
      Object tg = TARGETS.get(conn);
      if (tg != null) return (Db) tg;
      Db db = UNKNOWN_DB;
      try { String url = (String) mGetURL.invoke(mGetMetaData.invoke(conn)); db = new Db(targetOfUrl(url), Sql.of(url)); } catch (Throwable e) { }
      TARGETS.put(conn, db);
      return db;
    } catch (Throwable e) {
      return UNKNOWN_DB;
    }
  }

  // jdbc:postgresql://db:5432/shop?ssl=..  →  shop@db
  public static String targetOfUrl(String url) {
    if (url == null) return "db";
    String u = url.startsWith("jdbc:") ? url.substring(5) : url;
    int colon = u.indexOf(':');
    String kind = colon > 0 ? u.substring(0, colon) : "db";
    String host = null, db = null;
    int sl = u.indexOf("//");
    if (sl >= 0) {
      String rest = u.substring(sl + 2);
      int end = rest.length();
      for (int i = 0; i < rest.length(); i++) { char c = rest.charAt(i); if (c == '/' || c == '?' || c == ';') { end = i; break; } }
      host = rest.substring(0, end);
      int at = host.lastIndexOf('@'); // user:pass@host 형태면 계정 부분은 버린다
      if (at >= 0) host = host.substring(at + 1);
      int comma = host.indexOf(',');
      if (comma > 0) host = host.substring(0, comma);
      if (!host.startsWith("[")) { int p = host.lastIndexOf(':'); if (p > 0) host = host.substring(0, p); }
      if (end < rest.length() && rest.charAt(end) == '/') {
        String d = rest.substring(end + 1);
        int e2 = d.length();
        for (int i = 0; i < d.length(); i++) { char c = d.charAt(i); if (c == '?' || c == ';' || c == '/') { e2 = i; break; } }
        db = d.substring(0, e2);
      }
    }
    String low = u.toLowerCase();
    int dn = low.indexOf("databasename="); // SQL Server: jdbc:sqlserver://host:1433;databaseName=shop
    if (dn >= 0) {
      String d = u.substring(dn + 13);
      int e2 = d.length();
      for (int i = 0; i < d.length(); i++) { char c = d.charAt(i); if (c == ';' || c == '&') { e2 = i; break; } }
      db = d.substring(0, e2);
    }
    if (host == null || host.isEmpty()) return cut(db == null || db.isEmpty() ? kind : kind + ":" + db, 100);
    return cut((db == null || db.isEmpty() ? kind : db) + "@" + host, 100);
  }

  static boolean digit(char c) { return c >= '0' && c <= '9'; }
  static boolean word(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_'; }

  // =====================================================================
  // 들어오는 HTTP: 서블릿 / JDK 내장 서버
  // =====================================================================

  // 요청 객체의 클래스 → { getMethod, getRequestURI, getHeader, getRemoteAddr, 그리고 서블릿 3.0 부터 있는 것들(없으면 null), getContextPath }
  static final ClassValue<Method[]> SERVLET_REQ = new ClassValue<Method[]>() {
    @Override protected Method[] computeValue(Class<?> c) {
      try {
        Class<?> i = iface(c, ".servlet.http.HttpServletRequest");
        return i == null ? new Method[0] : new Method[] { i.getMethod("getMethod"), i.getMethod("getRequestURI"), i.getMethod("getHeader", String.class), i.getMethod("getRemoteAddr"),
          maybe(i, "getDispatcherType"), maybe(i, "getAttribute", String.class), maybe(i, "setAttribute", String.class, Object.class), maybe(i, "isAsyncStarted"), maybe(i, "getAsyncContext"), maybe(i, "getContextPath") };
      } catch (Throwable e) { return new Method[0]; }
    }
  };
  // 응답 객체의 클래스 → { getStatus } (서블릿 3.0 이상에만 있다)
  static final ClassValue<Method[]> SERVLET_RESP = new ClassValue<Method[]>() {
    @Override protected Method[] computeValue(Class<?> c) {
      try {
        Class<?> i = iface(c, ".servlet.http.HttpServletResponse");
        return i == null ? new Method[0] : new Method[] { i.getMethod("getStatus"), maybe(i, "addHeader", String.class, String.class), maybe(i, "isCommitted") };
      } catch (Throwable e) { return new Method[0]; }
    }
  };

  // 클래스가 구현한 인터페이스 가운데 이름이 suffix 로 끝나는 것 (javax 와 jakarta 를 함께 다루려고 끝부분만 본다)
  static Class<?> iface(Class<?> c, String suffix) {
    for (Class<?> k = c; k != null; k = k.getSuperclass()) {
      if (k.isInterface() && k.getName().endsWith(suffix)) return k;
      for (Class<?> i : k.getInterfaces()) {
        Class<?> r = iface(i, suffix);
        if (r != null) return r;
      }
    }
    return null;
  }

  // 화면의 스크립트(fetch · XHR)가 부른 요청인가. http 사이트에서는 브라우저가 sec-fetch-* 를 보내지 않으므로 referer 와 accept 로 본다
  static boolean fromScript(String[] info) {
    String dest = info[8], site = info[9], ref = info[10], accept = info[6];
    if (dest != null && !dest.isEmpty()) return "empty".equals(dest) && "same-origin".equals(site);
    return ref != null && !ref.isEmpty() && !(accept != null && (accept.startsWith("text/html") || accept.startsWith("text/css") || accept.startsWith("image/")));
  }

  // 브라우저의 서버 호출과 이 요청을 잇는 번호를 응답에 적는다. (요청에 헤더를 보태면 다른 사이트로 넘어가는 내려받기가 브라우저에서 막힌다)
  static void link(int kind, Object resp, String id) {
    try {
      String v = "watching;desc=\"" + id + "\"";
      if (kind == SERVLET) { Method[] m = resp == null ? null : SERVLET_RESP.get(resp.getClass()); if (m != null && m.length > 1 && m[1] != null) m[1].invoke(resp, "Server-Timing", v); }
      else if (kind == EXCHANGE && resp != null) {
        Method[] m = exchangeMethods(resp);
        if (m != null) { @SuppressWarnings("unchecked") Map<String, List<String>> h = (Map<String, List<String>>) m[5].invoke(resp); h.put("Server-timing", new java.util.ArrayList<String>(java.util.Collections.singletonList(v))); }
      }
    } catch (Throwable e) { }
  }

  static Method maybe(Class<?> i, String name, Class<?>... types) { try { return i.getMethod(name, types); } catch (Throwable e) { return null; } }

  static String[] servletInfo(Object req) throws Exception {
    if (req == null) return null;
    Method[] m = SERVLET_REQ.get(req.getClass());
    if (m.length == 0) return null;
    return new String[] { (String) m[0].invoke(req), (String) m[1].invoke(req), (String) m[2].invoke(req, "traceparent"), (String) m[2].invoke(req, "x-watching-rum"),
      clientIp ? (String) m[3].invoke(req) : null, clientIp ? (String) m[2].invoke(req, "x-forwarded-for") : null, (String) m[2].invoke(req, "accept"), m[9] == null ? null : (String) m[9].invoke(req),
      (String) m[2].invoke(req, "sec-fetch-dest"), (String) m[2].invoke(req, "sec-fetch-site"), (String) m[2].invoke(req, "referer") };
  }

  static int servletStatus(Object resp) throws Exception {
    if (resp == null) return 0;
    Method[] m = SERVLET_RESP.get(resp.getClass());
    return m.length == 0 ? 0 : ((Number) m[0].invoke(resp)).intValue();
  }

  // 서블릿 밖으로 예외가 나간 요청의 응답 코드. 컨테이너는 우리가 재기를 마친 뒤에 500 으로 바꾸므로, 지금 읽으면 200 이 나온다.
  // 이미 나가기 시작한 응답은 코드가 바뀌지 않는다. 바깥의 필터(Spring Security)나 컨테이너가 다른 코드로 답하는 예외는 알 수 없으므로 0(적지 않음)
  static int thrownStatus(Object resp, Throwable t) throws Exception {
    Method[] m = resp == null ? null : SERVLET_RESP.get(resp.getClass());
    if (m != null && m.length > 2 && m[2] != null && Boolean.TRUE.equals(m[2].invoke(resp))) return servletStatus(resp);
    int n = 0;
    for (Throwable e = t; e != null && n < 20; e = e.getCause(), n++)
      for (Class<?> c = e.getClass(); c != null && c != Throwable.class; c = c.getSuperclass()) {
        String name = c.getName();
        if (name.equals("org.springframework.security.access.AccessDeniedException") || name.equals("org.springframework.security.core.AuthenticationException") || name.endsWith(".servlet.UnavailableException")) return 0;
      }
    return 500;
  }

  static volatile Method[] mExchange; // com.sun.net.httpserver.HttpExchange 의 { getRequestMethod, getRequestURI, getRequestHeaders, getResponseCode, getRemoteAddress, getResponseHeaders }

  static Method[] exchangeMethods(Object ex) throws Exception {
    Method[] m = mExchange;
    if (m != null) return m;
    Class<?> c = ex.getClass();
    while (c != null && !c.getName().equals("com.sun.net.httpserver.HttpExchange")) c = c.getSuperclass();
    if (c == null) return null;
    m = new Method[] { c.getMethod("getRequestMethod"), c.getMethod("getRequestURI"), c.getMethod("getRequestHeaders"), c.getMethod("getResponseCode"), c.getMethod("getRemoteAddress"), c.getMethod("getResponseHeaders") };
    mExchange = m;
    return m;
  }

  static String[] exchangeInfo(Object ex) throws Exception {
    if (ex == null) return null;
    Method[] m = exchangeMethods(ex);
    if (m == null) return null;
    java.net.URI uri = (java.net.URI) m[1].invoke(ex);
    Object h = m[2].invoke(ex);
    return new String[] { (String) m[0].invoke(ex), uri == null ? "/" : uri.getRawPath(), header(h, "Traceparent"), header(h, "X-watching-rum"),
      clientIp ? peer(m[4].invoke(ex)) : null, clientIp ? header(h, "X-forwarded-for") : null, header(h, "Accept"), null,
      header(h, "Sec-fetch-dest"), header(h, "Sec-fetch-site"), header(h, "Referer") };
  }

  static String peer(Object at) {
    java.net.InetAddress a = at instanceof java.net.InetSocketAddress ? ((java.net.InetSocketAddress) at).getAddress() : null;
    return a == null ? null : a.getHostAddress();
  }

  static String header(Object headers, String name) {
    if (!(headers instanceof Map)) return null;
    Object v = ((Map<?, ?>) headers).get(name);
    if (v instanceof List && !((List<?>) v).isEmpty()) { Object f = ((List<?>) v).get(0); return f == null ? null : f.toString(); }
    return null;
  }

  static int exchangeStatus(Object ex) throws Exception {
    Method[] m = ex == null ? null : exchangeMethods(ex);
    return m == null ? 0 : ((Number) m[3].invoke(ex)).intValue();
  }

  // /products/17 과 /products/18 을 같은 서비스로 묶기 위해 숫자 · 긴 16진수 구간은 :id 로 바꾼다
  public static String route(String path) {
    if (path == null || path.isEmpty()) return "/";
    int q = path.indexOf('?');
    if (q >= 0) path = path.substring(0, q);
    int n = path.length();
    StringBuilder o = new StringBuilder(n);
    int from = 0, prev = 0;
    while (from <= n) {
      int to = path.indexOf('/', from);
      if (to < 0) to = n;
      if (from > 0) o.append('/');
      // 뒤쪽 조건: 비밀을 뜻하는 칸 뒤의 번호. 기능 이름에 남으면 안 되고, 요청마다 달라 기능이 끝없이 늘어난다
      if (idLike(path, from, to) || from > 0 && to - from >= 8 && ReqInfo.after(path.substring(prev, from - 1), path.substring(from, to))) o.append(":id"); else o.append(path, from, to);
      prev = from;
      from = to + 1;
    }
    return cut(o.toString(), 300);
  }

  static boolean idLike(String s, int from, int to) {
    int len = to - from;
    if (len == 0) return false;
    boolean digits = true, hexDash = len >= 24;
    for (int i = from; i < to && (digits || hexDash); i++) {
      char c = s.charAt(i);
      if (!digit(c)) digits = false;
      if (!(digit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F') || c == '-')) hexDash = false;
    }
    return digits || hexDash;
  }

  // =====================================================================
  // 나가는 HTTP: HttpURLConnection / java.net.http.HttpClient
  // =====================================================================

  static final WeakMap CALLED = new WeakMap(); // 이미 기록한 HttpURLConnection (getInputStream 은 여러 번 불린다)

  // opening: 본문을 보내려고 먼저 연결하는 때(getOutputStream · connect). 구간을 여기서 열어 두고, 응답을 받을 때(getInputStream) 이어서 잰다.
  static Object urlEnter(State s, Object self, boolean opening) {
    Tx tx = s.tx;
    if (tx == null || !(self instanceof java.net.HttpURLConnection)) return null;
    if (s.apiDepth > 0) { s.apiDepth++; return NESTED_API; }
    Object seen = CALLED.get(self);
    if (seen != null) {
      Step old = seen instanceof Step ? (Step) seen : null;
      if (opening || old == null || !old.open || old.i < 0 || old.i >= tx.steps.size() || tx.steps.get(old.i) != old) return null;
      old.open = false;
      old.self = self;
      old.outer = tx.current;
      tx.current = old;
      s.apiDepth = 1;
      return old;
    }
    java.net.HttpURLConnection c = (java.net.HttpURLConnection) self;
    java.net.URL u = c.getURL();
    Step st = begin(s, tx, "api", c.getRequestMethod() + " " + route(u.getPath()), hostOf(u.getHost(), u.getPort(), u.getProtocol()));
    CALLED.put(self, st);
    st.self = self;
    st.open = opening;
    s.apiDepth = 1;
    try { if (c.getRequestProperty(TP) == null) c.setRequestProperty(TP, token(tx, st)); } catch (Throwable e) { } // 이미 연결했으면 실을 수 없다
    return st;
  }

  // =====================================================================
  // 추적 번호를 상대 서비스에 넘기기: 이 앱이 부른 다른 앱의 기록이 같은 흐름으로 이어지게 한다 (W3C traceparent)
  // 애플리케이션이 직접 실은 traceparent 가 있으면 건드리지 않는다.
  // =====================================================================
  static final String TP = "traceparent";
  static final WeakMap CARRY = new WeakMap(); // OkHttp 의 호출 객체 → 실어 보낼 번호

  // 00-<추적 번호 32자리>-<요청 번호 12자리 + 구간 번호 4자리>-01. 줄로 남기지 못한 호출은 ffff: 어느 줄에도 붙이지 않는다
  static String token(Tx tx, Step st) {
    if (tx.trace == null) tx.trace = hex(ThreadLocalRandom.current().nextLong(), 16) + hex(ThreadLocalRandom.current().nextLong() | 1L, 16);
    return "00-" + tx.trace + "-" + tx.id + hex(st.i < 0 ? 0xffff : st.i, 4) + "-01";
  }

  // 요청 객체를 추적 번호가 실린 것으로 바꿔 준다. 무슨 일이 있어도 원래 요청은 돌려준다.
  public static Object carry(int kind, Object self, Object req) {
    if (!on || req == null) return req;
    try {
      State s = TL.get();
      if (s.busy) return req;
      s.busy = true;
      try {
        if (kind == HTTPCLIENT || kind == HTTPASYNC) {
          Tx tx = s.tx;
          Step st = tx == null ? null : tx.current;
          if (st == null || st.tp == null || s.apiDepth < 1) return req;
          String tp = st.tp;
          st.tp = null; // 안에서 자기 메서드를 다시 부른다: 한 번만
          return jdkRequest(req, tp);
        }
        Object c = call(self, "call");
        Object tp = c == null ? null : CARRY.get(c);
        if (!(tp instanceof String)) return req;
        CARRY.put(c, Boolean.TRUE);
        if (req.getClass().getMethod("header", String.class).invoke(req, TP) != null) return req;
        Object b = call(req, "newBuilder");
        b.getClass().getMethod("header", String.class, String.class).invoke(b, TP, tp);
        Object made = call(b, "build");
        return made != null && made.getClass() == req.getClass() ? made : req;
      } finally {
        s.busy = false;
      }
    } catch (Throwable e) {
      return req;
    }
  }

  // java.net.http.HttpRequest 는 고칠 수 없다: 내용이 같고 머리글 하나가 더 있는 것을 새로 만든다 (newBuilder(요청, …) 은 JDK 16 부터 있다)
  static Object jdkRequest(Object req, String tp) throws Exception {
    ClassLoader pl = ClassLoader.getPlatformClassLoader();
    Class<?> rq = Class.forName("java.net.http.HttpRequest", false, pl), bd = Class.forName("java.net.http.HttpRequest$Builder", false, pl);
    Map<?, ?> hs = (Map<?, ?>) Class.forName("java.net.http.HttpHeaders", false, pl).getMethod("map").invoke(rq.getMethod("headers").invoke(req));
    for (Object k : hs.keySet()) if (TP.equalsIgnoreCase(String.valueOf(k))) return req;
    Object b = rq.getMethod("newBuilder").invoke(null);
    bd.getMethod("uri", java.net.URI.class).invoke(b, rq.getMethod("uri").invoke(req));
    Method header = bd.getMethod("header", String.class, String.class);
    for (Map.Entry<?, ?> e : hs.entrySet()) for (Object v : (List<?>) e.getValue()) header.invoke(b, e.getKey(), v);
    header.invoke(b, TP, tp);
    java.util.Optional<?> o = (java.util.Optional<?>) rq.getMethod("timeout").invoke(req);
    if (o.isPresent()) bd.getMethod("timeout", java.time.Duration.class).invoke(b, o.get());
    o = (java.util.Optional<?>) rq.getMethod("version").invoke(req);
    if (o.isPresent()) bd.getMethod("version", Class.forName("java.net.http.HttpClient$Version", false, pl)).invoke(b, o.get());
    bd.getMethod("expectContinue", boolean.class).invoke(b, rq.getMethod("expectContinue").invoke(req));
    String m = (String) rq.getMethod("method").invoke(req);
    o = (java.util.Optional<?>) rq.getMethod("bodyPublisher").invoke(req);
    if (!o.isPresent() && m.equals("GET")) bd.getMethod("GET").invoke(b);
    else if (!o.isPresent() && m.equals("DELETE")) bd.getMethod("DELETE").invoke(b);
    else {
      Object body = o.isPresent() ? o.get() : Class.forName("java.net.http.HttpRequest$BodyPublishers", false, pl).getMethod("noBody").invoke(null);
      bd.getMethod("method", String.class, Class.forName("java.net.http.HttpRequest$BodyPublisher", false, pl)).invoke(b, m, body);
    }
    return bd.getMethod("build").invoke(b);
  }

  // 공개된 클래스나 인터페이스에서 찾아 부른다 (구현 클래스는 공개가 아닐 수 있다)
  static Object callWith(Object o, String m, Class<?>[] types, Object... args) throws Exception {
    for (Class<?> c = o.getClass(); c != null; c = c.getSuperclass()) {
      if (java.lang.reflect.Modifier.isPublic(c.getModifiers())) { try { return c.getMethod(m, types).invoke(o, args); } catch (NoSuchMethodException e) { } catch (IllegalAccessException e) { } }
      Object v = viaIface(c, o, m, types, args);
      if (v != NONE) return v;
    }
    throw new NoSuchMethodException(m);
  }
  static final Object NONE = new Object();
  static Object viaIface(Class<?> c, Object o, String m, Class<?>[] types, Object[] args) throws Exception {
    for (Class<?> i : c.getInterfaces()) {
      try { return i.getMethod(m, types).invoke(o, args); } catch (NoSuchMethodException e) { } catch (IllegalAccessException e) { }
      Object v = viaIface(i, o, m, types, args);
      if (v != NONE) return v;
    }
    return NONE;
  }

  static volatile Method mReqUri, mReqMethod, mRespStatus;

  static Object clientEnter(State s, Object req) throws Exception {
    Tx tx = s.tx;
    if (tx == null || req == null) return null;
    if (s.apiDepth > 0) { s.apiDepth++; return NESTED_API; }
    if (mReqUri == null) {
      ClassLoader pl = ClassLoader.getPlatformClassLoader();
      Class<?> rq = Class.forName("java.net.http.HttpRequest", false, pl);
      mRespStatus = Class.forName("java.net.http.HttpResponse", false, pl).getMethod("statusCode");
      mReqMethod = rq.getMethod("method");
      mReqUri = rq.getMethod("uri");
    }
    java.net.URI u = (java.net.URI) mReqUri.invoke(req);
    Step st = begin(s, tx, "api", mReqMethod.invoke(req) + " " + route(u.getRawPath()), hostOf(u.getHost(), u.getPort(), u.getScheme()));
    st.tp = token(tx, st);
    s.apiDepth = 1;
    return st;
  }

  // 기다리지 않는 호출: 메서드는 바로 돌아오고 응답은 나중에 온다. 응답이 왔을 때(또는 실패했을 때) 걸린 시간과 상태를 적는다.
  // 돌려줄 CompletableFuture 는 그대로 두고 지켜보기만 한다. counted: 메서드가 돌아올 때까지 이미 더한 시간.
  static void whenDone(final Step st, final Tx tx, java.util.concurrent.CompletableFuture<?> cf, final long counted) {
    cf.whenComplete(new java.util.function.BiConsumer<Object, Throwable>() {
      @Override public void accept(Object resp, Throwable ex) {
        try {
          long ns = System.nanoTime() - st.t0;
          st.el = ms2(ns);
          if (tx != null && ns > counted) tx.apiAsync.addAndGet(ns - counted);
          if (ex != null) {
            Throwable c = ex instanceof java.util.concurrent.CompletionException && ex.getCause() != null ? ex.getCause() : ex;
            st.err = message(c);
            return;
          }
          int code = clientStatus(resp);
          if (code > 0) st.status = code;
          if (code >= 500) st.err = "HTTP " + code;
        } catch (Throwable e) { }
      }
    });
  }

  // OkHttp: Call.execute(). 요청 정보는 Call 인터페이스의 공개 메서드로만 읽는다 (구현 클래스는 공개가 아닐 수 있다).
  static Object okEnter(State s, Object self) {
    Tx tx = s.tx;
    if (tx == null || self == null) return null;
    if (s.apiDepth > 0) { s.apiDepth++; return NESTED_API; }
    String name = "?", target = "?";
    try {
      Object req = Class.forName("okhttp3.Call", false, self.getClass().getClassLoader()).getMethod("request").invoke(self);
      Object u = call(req, "url");
      Object path = call(u, "encodedPath"), host = call(u, "host"), scheme = call(u, "scheme");
      name = call(req, "method") + " " + route(path == null ? "/" : String.valueOf(path));
      target = hostOf(host == null ? null : String.valueOf(host), num(u, "port"), scheme == null ? null : String.valueOf(scheme));
    } catch (Throwable e) { }
    Step st = begin(s, tx, "api", name, target);
    st.via = 1;
    CARRY.put(self, token(tx, st));
    s.apiDepth = 1;
    return st;
  }

  // OkHttp enqueue(): 메서드는 바로 돌아오고, 응답은 OkHttp 의 스레드에서 온다.
  // 보낼 때 구간을 열어 두고(요청 객체 → 구간), 그 요청의 응답을 받아 오는 내부 메서드가 끝날 때 닫는다.
  static final WeakMap ASYNC = new WeakMap();
  static final class Pending {
    final Step st; final Tx tx;
    long counted = -1, ns; double el; boolean done;
    Object[] fut; // Redis(Lettuce): 보낸 명령들
    Pending(Step st, Tx tx) { this.st = st; this.tx = tx; }
  }
  static void pendingDone(Pending p, Object resp, Throwable t) {
    try {
      Step st = p.st;
      synchronized (p) {
        if (p.done) return;
        p.done = true;
        p.ns = System.nanoTime() - st.t0;
        p.el = ms2(p.ns);
        st.el = p.el;
        if (p.counted >= 0 && p.tx != null && p.ns > p.counted) p.tx.apiAsync.addAndGet(p.ns - p.counted); // enqueue 가 이미 돌아갔으면 남은 시간을 더한다
      }
      if (t != null) { st.err = message(t); return; }
      int code = num(resp, "code");
      if (code > 0) st.status = code;
      if (code >= 500) st.err = "HTTP " + code;
    } catch (Throwable e) { }
  }

  // Apache HttpClient 4.x · 5.x: 모든 execute(...) 가 거쳐 가는 doExecute(대상, 요청, ...). 응답 머리글을 받을 때까지를 잰다.
  static Object apacheEnter(State s, int kind, Object host, Object req) {
    Tx tx = s.tx;
    if (tx == null || req == null) return null;
    if (s.apiDepth > 0) { s.apiDepth++; return NESTED_API; }
    String name = "?", target = "?";
    try {
      String method, uri;
      if (kind == APACHE4) { Object line = callAny(req, "getRequestLine"); method = String.valueOf(callAny(line, "getMethod")); uri = String.valueOf(callAny(line, "getUri")); }
      else { method = String.valueOf(callAny(req, "getMethod")); uri = String.valueOf(callAny(req, "getRequestUri")); }
      String h = null, scheme = null; int port = -1;
      if (host != null) { h = String.valueOf(callAny(host, "getHostName")); scheme = String.valueOf(callAny(host, "getSchemeName")); Object p = callAny(host, "getPort"); if (p instanceof Number) port = ((Number) p).intValue(); }
      String path = uri;
      if (uri.contains("://")) { // 주소 전체가 들어 있는 요청
        java.net.URI u = java.net.URI.create(uri);
        path = u.getRawPath();
        if (h == null) { h = u.getHost(); port = u.getPort(); scheme = u.getScheme(); }
      } else { int q = uri.indexOf('?'); if (q >= 0) path = uri.substring(0, q); }
      name = method + " " + route(path == null || path.isEmpty() ? "/" : path);
      target = hostOf(h, port, scheme);
    } catch (Throwable e) { }
    Step st = begin(s, tx, "api", name, target);
    st.via = kind == APACHE4 ? 4 : 5;
    try {
      Class<?>[] one = { String.class };
      if (!Boolean.TRUE.equals(callWith(req, "containsHeader", one, TP))) {
        callWith(req, "setHeader", new Class<?>[] { String.class, kind == APACHE4 ? String.class : Object.class }, TP, token(tx, st));
        st.self = req; // 애플리케이션이 같은 요청 객체를 다시 쓸 수 있으므로 끝나면 뺀다
      }
    } catch (Throwable e) { }
    s.apiDepth = 1;
    return st;
  }
  // 공개가 아닌 구현 클래스의 공개 메서드도 부른다 (인터페이스에서 찾는다)
  static Object callAny(Object o, String m) {
    if (o == null) return null;
    Object v = call(o, m);
    if (v != null) return v;
    for (Class<?> c = o.getClass(); c != null; c = c.getSuperclass())
      for (Class<?> i : c.getInterfaces()) { try { return i.getMethod(m).invoke(o); } catch (Throwable e) { } }
    return null;
  }

  static int clientStatus(Object resp) throws Exception {
    Method m = mRespStatus;
    return m == null || !m.getDeclaringClass().isInstance(resp) ? 0 : ((Number) m.invoke(resp)).intValue();
  }

  static String hostOf(String host, int port, String scheme) {
    if (host == null) host = "?";
    boolean std = port < 0 || (port == 80 && "http".equalsIgnoreCase(scheme)) || (port == 443 && "https".equalsIgnoreCase(scheme));
    return std ? host : host + ":" + port;
  }

  // =====================================================================
  // 에이전트 스레드가 가져가는 쪽
  // =====================================================================

  // 끝난 요청을 최대 max 건 꺼내 JSON 배열의 내용으로 덧붙인다 (대괄호는 부르는 쪽이 쓴다). 꺼낸 건수를 돌려준다.
  public static int drain(StringBuilder out, int max, int maxChars) {
    int n = 0;
    int limit = out.length() + maxChars;
    while (n < max && out.length() < limit) {
      Tx tx = DONE.poll();
      if (tx == null) break;
      if (n++ > 0) out.append(',');
      json(out, tx);
    }
    return n;
  }

  public static int pending() { return DONE.size(); }
  public static long dropped() { return DROPPED.get(); }
  public static void lost(int n) { DROPPED.addAndGet(n); } // 꺼냈지만 보내지 못한 건수

  // 오래 걸리는 요청이 지금 코드의 어디에 있는지 스택을 떠 둔다 (액티브 스택). 1초 · 3초 · 6초 · 10초, 그 뒤로는 10초마다 20번까지
  static final long[] STACK_AT = { 1, 3, 6, 10 };
  static long stackDue(int n) { return (n < STACK_AT.length ? STACK_AT[n] : (n - STACK_AT.length + 2) * 10L) * stackMs; }
  static void stacks(long now) {
    if (stackMs <= 0) return;
    int left = 30; // 한 번에 뜨는 수
    for (Tx tx : ACTIVE.keySet()) {
      Thread th = tx.th;
      if (th == null || tx.over || tx.stackAt >= 20 || (now - tx.t0) / 1000000L < stackDue(tx.stackAt)) continue;
      if (left-- <= 0) return;
      try {
        String state = null, wait = null; StackTraceElement[] st = null;
        java.lang.management.ThreadInfo in = Res.MX == null ? null : Res.MX.getThreadInfo(th.getId(), 80);
        if (in != null) { st = in.getStackTrace(); state = String.valueOf(in.getThreadState()); if (in.getLockName() != null) wait = in.getLockName() + (in.getLockOwnerName() == null ? "" : " (가진 스레드: " + in.getLockOwnerName() + ")"); }
        else { st = th.getStackTrace(); state = String.valueOf(th.getState()); }
        long at = System.nanoTime() - tx.t0;
        if (tx.th != th || tx.over || st == null || st.length == 0) continue; // 뜨는 사이에 요청이 끝났다
        StringBuilder o = new StringBuilder(1024);
        o.append("{\"off\":").append(Math.round(at / 1e6)).append(",\"st\":").append(q(state));
        if (wait != null) o.append(",\"w\":").append(q(cut(wait, 300)));
        o.append(",\"s\":").append(q(frames(st, 50))).append('}');
        synchronized (tx) { if (tx.over) continue; if (tx.stacks == null) tx.stacks = new ArrayList<String>(4); tx.stacks.add(o.toString()); }
        while (tx.stackAt < 20 && at / 1000000L >= stackDue(tx.stackAt)) tx.stackAt++;
      } catch (Throwable e) { tx.stackAt = 20; }
    }
  }
  // 스택을 글로: 에이전트가 끼운 줄은 뺀다
  static String frames(StackTraceElement[] st, int max) {
    StringBuilder s = new StringBuilder();
    for (int i = 0, n = 0; i < st.length && n < max; i++) {
      String c = st[i].getClassName(), m = st[i].getMethodName();
      if (c.startsWith("watching.rt.")) continue;
      if (m.endsWith("$watching")) { // 감싼 메서드: 원래 본문만 원래 이름으로 적고, 바로 밖의 껍데기는 건너뛴다
        m = m.substring(0, m.length() - 9);
        if (i + 1 < st.length && st[i + 1].getClassName().equals(c) && st[i + 1].getMethodName().equals(m) && st[i + 1].getLineNumber() < 0) { line(s, c, m, st[i]); n++; i++; continue; }
      }
      line(s, c, m, st[i]); n++;
    }
    return s.toString();
  }
  static void line(StringBuilder s, String c, String m, StackTraceElement e) {
    if (s.length() > 0) s.append('\n');
    s.append(c).append('.').append(m).append('(').append(e.isNativeMethod() ? "Native Method" : e.getFileName() == null ? "Unknown Source" : e.getLineNumber() < 0 ? e.getFileName() : e.getFileName() + ":" + e.getLineNumber()).append(')');
  }

  // 지금 처리 중인 요청 목록 (JSON 배열의 내용)
  public static void active(StringBuilder out) {
    long now = System.nanoTime();
    stacks(now);
    int n = 0;
    for (Tx tx : ACTIVE.keySet()) {
      if (tx.first >= 0 && streaming(tx.resp)) { finish(tx, null); continue; }
      if (n >= 500) continue;
      Step cur = tx.current != null ? tx.current : tx.wait != null ? tx.wait : tx.mcur;
      if (n++ > 0) out.append(',');
      out.append("{\"id\":").append(q(tx.id)).append(",\"service\":").append(q(tx.service)).append(",\"elapsed\":").append(Math.max(0, Math.round((now - tx.t0) / 1e6)))
        .append(",\"step\":").append(q(cur == null ? "" : cur.t + ": " + cut(cur.mid >= 0 ? METHODS[cur.mid].name : cur.name, 2000))).append(",\"start\":").append(tx.start);
      if (tx.ip != null) out.append(",\"ip\":").append(q(cut(tx.ip, 64)));
      if (tx.fwd != null) out.append(",\"fwd\":").append(q(tx.fwd));
      if (tx.trace != null) out.append(",\"trace\":").append(q(tx.trace));
      out.append(",\"th\":").append(q(tx.thName)).append(",\"sqlCount\":").append(tx.sqlCount).append(",\"apiCount\":").append(tx.apiCount);
      if (cur != null && cur.target != null && cur.mid < 0) out.append(",\"on\":").append(q(cur.target));
      synchronized (tx) { if (tx.stacks != null) out.append(",\"stk\":").append(tx.stacks.get(tx.stacks.size() - 1)); }
      out.append('}');
    }
  }

  static double ms2(long ns) { return Math.round(ns / 1e4) / 100.0; }
  static void used(StringBuilder o, Step s) {
    if (s.cu >= 0) o.append(",\"cu\":").append(Math.round(s.cu / 1e4) / 100.0);
    if (s.mu >= 0) o.append(",\"mu\":").append(s.mu / 1024);
  }

  static void json(StringBuilder o, Tx tx) {
    o.append("{\"id\":").append(q(tx.id));
    if (tx.trace != null) o.append(",\"trace\":").append(q(tx.trace));
    if (tx.parent != null) o.append(",\"parent\":").append(q(tx.parent));
    if (tx.rum != null) o.append(",\"rum\":").append(q(tx.rum));
    if (tx.ip != null) o.append(",\"ip\":").append(q(cut(tx.ip, 64)));
    if (tx.fwd != null) o.append(",\"fwd\":").append(q(tx.fwd));
    if (tx.http != null) { int at = o.length(); try { o.append(",\"http\":"); tx.http.json(o); } catch (Throwable e) { o.setLength(at); } }
    o.append(",\"service\":").append(q(tx.service)).append(",\"start\":").append(tx.start).append(",\"end\":").append(tx.end).append(",\"elapsed\":").append(tx.elapsed)
      .append(",\"error\":").append(tx.error == null ? "null" : q(cut(tx.error, 2000)))
      .append(",\"sqlTime\":").append(Math.round(tx.sqlNs / 1e6)).append(",\"sqlCount\":").append(tx.sqlCount).append(",\"apiTime\":").append(Math.round(tx.apiNs / 1e6));
    if (tx.cpu0 != -1) o.append(",\"cpu\":").append(Math.round(tx.cpu / 1e4) / 100.0);
    if (tx.mem0 != -1) o.append(",\"mem\":").append(tx.mem / 1024);
    o.append(",\"apiCount\":").append(tx.apiCount).append(",\"dbcN\":").append(tx.dbcN).append(",\"dbc\":").append(Math.round(tx.dbcNs / 1e4) / 100.0)
      .append(",\"fetchN\":").append(tx.fetchN).append(",\"fetch\":").append(Math.round(tx.fetchNs / 1e4) / 100.0).append(",\"th\":").append(q(tx.thName));
    if (tx.stacks != null) { o.append(",\"stk\":["); for (int i = 0; i < tx.stacks.size(); i++) { if (i > 0) o.append(','); o.append(tx.stacks.get(i)); } o.append(']'); }
    if (tx.more > 0) o.append(",\"moreSteps\":").append(tx.more); // 500개를 넘어 남기지 못한 구간 수
    if (tx.cutFn > 0) o.append(",\"cutFn\":").append(tx.cutFn);
    o.append(",\"steps\":[");
    for (int i = 0; i < tx.steps.size(); i++) {
      Step s = tx.steps.get(i);
      if (i > 0) o.append(',');
      if (s.mid >= 0) { // 함수: 1ms 가 안 되는 것도 많아 소수로 보낸다
        M m = METHODS[s.mid];
        o.append("{\"t\":\"method\",\"name\":").append(q(m.name)).append(",\"target\":").append(q(m.cls)).append(",\"off\":").append(s.off).append(",\"el\":").append(Math.round(s.ns / 1e4) / 100.0);
        if (m.src != null) o.append(",\"src\":").append(q(m.src));
        if (s.n > 1) o.append(",\"n\":").append(s.n);
        if (s.p >= 0) o.append(",\"p\":").append(s.p);
        used(o, s);
        o.append(",\"err\":").append(s.err == null ? "null" : q(cut(s.err, 2000)));
        if (s.stack != null) o.append(",\"stack\":").append(q(s.stack));
        o.append('}');
        continue;
      }
      o.append("{\"t\":").append(q(s.t)).append(",\"name\":").append(q(s.name));
      if (s.p >= 0) o.append(",\"p\":").append(s.p);
      if (s.target != null) o.append(",\"target\":").append(q(s.target));
      if (s.kind != null) o.append(",\"kind\":").append(q(s.kind));
      o.append(",\"off\":").append(s.off).append(",\"el\":").append(s.el).append(",\"err\":").append(s.err == null ? "null" : q(cut(s.err, 2000)));
      if (s.stack != null) o.append(",\"stack\":").append(q(s.stack));
      if (s.rows >= 0) o.append(",\"rows\":").append(s.rows);
      if (s.status > 0) o.append(",\"status\":").append(s.status);
      if (s.raw != null) o.append(",\"raw\":").append(q(s.raw));
      if (s.fe > 0) o.append(",\"fe\":").append(Math.round(s.fe / 1e4) / 100.0);
      if (s.params != null) {
        int n = s.params.length;
        while (n > 0 && s.params[n - 1] == null) n--;
        o.append(",\"params\":[");
        for (int k = 0; k < n; k++) {
          Object v = s.params[k];
          if (k > 0) o.append(',');
          if (v == NULL || v == null) o.append("null");
          else if (v instanceof Boolean || v instanceof Integer || v instanceof Long || v instanceof Short || v instanceof Byte) o.append(v);
          else o.append(q(String.valueOf(v)));
        }
        o.append(']');
      }
      used(o, s);
      o.append('}');
    }
    o.append("]}");
  }

  // =====================================================================
  // 작은 도구들
  // =====================================================================

  static String message(Throwable t) {
    String m = Mq.mask(t, t.getMessage());
    return cut(m == null || m.isEmpty() ? t.toString() : m, 2000);
  }

  // 어디서 난 예외인지 (앞쪽 20줄)
  static String stack(Throwable t) {
    String m = t.getMessage(), safe = Mq.mask(t, m);
    StringBuilder s = new StringBuilder(m == null || m.equals(safe) ? t.toString() : t.getClass().getName() + ": " + safe);
    StackTraceElement[] st = t.getStackTrace();
    for (int i = 0, n = 0; i < st.length && n < 20 && s.length() < 3000; i++) if (!st[i].getClassName().startsWith("watching.")) { s.append("\n    at ").append(st[i]); n++; }
    return cut(s.toString(), 3000);
  }

  static String cut(String s, int max) { return s == null || s.length() <= max ? s : s.substring(0, max); }

  static boolean isHex(String s, int from, int to) {
    for (int i = from; i < to; i++) { char c = s.charAt(i); if (!(digit(c) || (c >= 'a' && c <= 'f'))) return false; }
    return true;
  }

  static String hex(long v, int width) {
    String h = Long.toHexString(v);
    StringBuilder s = new StringBuilder(width);
    for (int i = h.length(); i < width; i++) s.append('0');
    return s.append(h).toString();
  }

  // JSON 문자열
  public static String q(String v) {
    if (v == null) return "\"\"";
    StringBuilder s = new StringBuilder(v.length() + 8).append('"');
    for (int i = 0; i < v.length(); i++) {
      char ch = v.charAt(i);
      if (ch == '"' || ch == '\\') s.append('\\').append(ch);
      else if (ch == '\n') s.append("\\n");
      else if (ch == '\r') s.append("\\r");
      else if (ch == '\t') s.append("\\t");
      else if (ch < 0x20 || ch == 0x2028 || ch == 0x2029 || Character.isSurrogate(ch) && !pair(v, i)) s.append("\\u").append(hex(ch, 4));
      else s.append(ch);
    }
    return s.append('"').toString();
  }

  // 짝이 맞는 서러게이트인가 (짝이 없는 것을 그대로 보내면 UTF-8 로 바꿀 때 깨진다)
  static boolean pair(String v, int i) {
    char c = v.charAt(i);
    if (Character.isHighSurrogate(c)) return i + 1 < v.length() && Character.isLowSurrogate(v.charAt(i + 1));
    return i > 0 && Character.isHighSurrogate(v.charAt(i - 1));
  }

  // 키를 약하게(weak) 잡고, equals 가 아니라 "같은 객체인가" 로 찾는 표.
  // 드라이버의 문장 · 커넥션 객체가 버려지면 여기 기록도 함께 사라진다. 잠금 경합을 줄이려고 32조각으로 나눈다.
  static final class WeakMap {
    static final class E extends WeakReference<Object> {
      final int h;
      Object v;
      E next;
      E(Object k, int h, Object v, ReferenceQueue<Object> q, E next) { super(k, q); this.h = h; this.v = v; this.next = next; }
    }

    static final class Part {
      final ReferenceQueue<Object> rq = new ReferenceQueue<Object>();
      E[] tab = new E[64];
      int size;

      synchronized Object get(Object k, int h) {
        for (E e = tab[h & (tab.length - 1)]; e != null; e = e.next) if (e.h == h && e.get() == k) return e.v;
        return null;
      }

      synchronized void put(Object k, int h, Object v) {
        clean();
        int i = h & (tab.length - 1);
        for (E e = tab[i]; e != null; e = e.next) if (e.h == h && e.get() == k) { e.v = v; return; }
        if (size >= 50000) return; // 한없이 커지지 않게 (조각 하나에 5만 개)
        tab[i] = new E(k, h, v, rq, tab[i]);
        if (++size > tab.length * 3 / 4) grow();
      }

      void clean() {
        for (Object r; (r = rq.poll()) != null;) {
          E dead = (E) r;
          int i = dead.h & (tab.length - 1);
          E prev = null;
          for (E e = tab[i]; e != null; prev = e, e = e.next) {
            if (e == dead) {
              if (prev == null) tab[i] = e.next; else prev.next = e.next;
              size--;
              break;
            }
          }
        }
      }

      void grow() {
        E[] old = tab;
        E[] nt = new E[old.length * 2];
        for (E head : old) {
          for (E e = head; e != null;) {
            E next = e.next;
            int i = e.h & (nt.length - 1);
            e.next = nt[i];
            nt[i] = e;
            e = next;
          }
        }
        tab = nt;
      }
    }

    final Part[] parts = new Part[32];
    WeakMap() { for (int i = 0; i < parts.length; i++) parts[i] = new Part(); }

    static int hash(Object k) { int h = System.identityHashCode(k); return h ^ (h >>> 16); }
    Object get(Object k) { int h = hash(k); return parts[(h >>> 8) & 31].get(k, h); }
    void put(Object k, Object v) { int h = hash(k); parts[(h >>> 8) & 31].put(k, h, v); }
  }
}
