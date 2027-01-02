// 클래스가 읽힐 때 바이트코드를 고쳐, 요청과 SQL 의 시작 · 끝에서 watching.rt.Hooks 를 부르게 만든다.
//
// 고치는 방법: 원래 메서드의 이름을 "이름$watching" 으로 바꿔 그대로 두고, 원래 이름으로 얇은 메서드를 새로 만든다.
//
//     Object ctx = Hooks.enter(종류, this, 첫째 인자, 둘째 인자);
//     try { 결과 = this.이름$watching(인자들); }
//     catch (Throwable t) { Hooks.exit(ctx, null, t, -1); throw t; }
//     Hooks.exit(ctx, 결과, null, 정수 결과);
//     return 결과;
//
// 원래 메서드의 본문은 한 글자도 건드리지 않는다. 도구는 JDK 안에 들어 있는 ASM 을 쓴다(외부 라이브러리 없음).
// 고치다 무슨 일이든 생기면 그 클래스는 고치지 않고 원래대로 읽히게 둔다.
import java.io.InputStream;
import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.security.ProtectionDomain;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import jdk.internal.org.objectweb.asm.AnnotationVisitor;
import jdk.internal.org.objectweb.asm.ClassReader;
import jdk.internal.org.objectweb.asm.ClassVisitor;
import jdk.internal.org.objectweb.asm.ClassWriter;
import jdk.internal.org.objectweb.asm.Label;
import jdk.internal.org.objectweb.asm.MethodVisitor;
import jdk.internal.org.objectweb.asm.Opcodes;
import jdk.internal.org.objectweb.asm.Type;
import jdk.internal.org.objectweb.asm.TypePath;
import watching.rt.Hooks;

final class WatchingWeaver implements ClassFileTransformer {
  static final String HOOKS = "watching/rt/Hooks";
  static final String ENTER = "(ILjava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;";
  static final String ENTERALL = "(ILjava/lang/Object;[Ljava/lang/Object;)Ljava/lang/Object;";
  static final String EXIT = "(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Throwable;J)V";
  static final String SUFFIX = "$watching";
  static boolean mq = true; // Redis · MongoDB · 메시지 큐 추적 (WATCHING_MQ=0 이면 끈다)
  static final int PREPARE = 100; // Connection.prepareStatement: try 없이 결과만 넘겨주는 다른 모양
  static final int ROWS = 102; // ResultSet.next: 읽은 줄 수와 시간
  static final int CARRY = 101; // 감싸지 않고, 들어온 요청(첫째 인자)을 추적 번호가 실린 것으로 바꾸는 명령만 앞에 넣는다

  // 이름이 정해져 있는 대상: 클래스 → { 종류, 메서드 이름, 인자 부분 }
  static final Object[][] FIXED = {
    // 서버가 서블릿을 부르는 입구. RESTEasy(JBoss 의 JAX-RS)처럼 아래의 service 를 덮어쓴 서블릿도 여기는 반드시 지난다. 안쪽 것과 겹치면 먼저 들어온 것만 센다.
    { "javax/servlet/http/HttpServlet", Hooks.SERVLET, "service", "(Ljavax/servlet/ServletRequest;Ljavax/servlet/ServletResponse;)" },
    { "jakarta/servlet/http/HttpServlet", Hooks.SERVLET, "service", "(Ljakarta/servlet/ServletRequest;Ljakarta/servlet/ServletResponse;)" },
    { "javax/servlet/http/HttpServlet", Hooks.SERVLET, "service", "(Ljavax/servlet/http/HttpServletRequest;Ljavax/servlet/http/HttpServletResponse;)" },
    { "jakarta/servlet/http/HttpServlet", Hooks.SERVLET, "service", "(Ljakarta/servlet/http/HttpServletRequest;Ljakarta/servlet/http/HttpServletResponse;)" },
    // Jersey(JAX-RS): ServletContainer 는 service(ServletRequest, ServletResponse) 를 덮어쓰고 위의 것을 부르지 않는다
    { "org/glassfish/jersey/servlet/ServletContainer", Hooks.SERVLET, "service", "(Ljavax/servlet/ServletRequest;Ljavax/servlet/ServletResponse;)" },
    { "org/glassfish/jersey/servlet/ServletContainer", Hooks.SERVLET, "service", "(Ljakarta/servlet/ServletRequest;Ljakarta/servlet/ServletResponse;)" },
    // JSP: 컴파일된 JSP 는 HttpServlet.service 를 덮어쓴 이 클래스로 바로 들어온다 (Tomcat · JBoss 의 Jasper)
    { "org/apache/jasper/runtime/HttpJspBase", Hooks.SERVLET, "service", "(Ljavax/servlet/http/HttpServletRequest;Ljavax/servlet/http/HttpServletResponse;)" },
    { "org/apache/jasper/runtime/HttpJspBase", Hooks.SERVLET, "service", "(Ljakarta/servlet/http/HttpServletRequest;Ljakarta/servlet/http/HttpServletResponse;)" },
    { "com/sun/net/httpserver/Filter$Chain", Hooks.EXCHANGE, "doFilter", "(Lcom/sun/net/httpserver/HttpExchange;)" },
    { "sun/net/www/protocol/http/HttpURLConnection", Hooks.URLCONN, "getInputStream", "()" },
    // 본문을 보내는 호출(POST)은 여기서 먼저 연결한다. 추적 번호는 연결하기 전에만 실을 수 있다.
    { "sun/net/www/protocol/http/HttpURLConnection", Hooks.URLOPEN, "getOutputStream", "()" },
    { "sun/net/www/protocol/http/HttpURLConnection", Hooks.URLOPEN, "connect", "()" },
    { "sun/net/www/protocol/https/AbstractDelegateHttpsURLConnection", Hooks.URLOPEN, "connect", "()" },
    { "jdk/internal/net/http/HttpClientImpl", Hooks.HTTPCLIENT, "send", "(Ljava/net/http/HttpRequest;Ljava/net/http/HttpResponse$BodyHandler;)" },
    // 기다리지 않는 호출(sendAsync): 돌려준 CompletableFuture 가 끝날 때 걸린 시간을 적는다. Spring 의 RestClient 도 이 길로 나간다.
    { "jdk/internal/net/http/HttpClientImpl", Hooks.HTTPASYNC, "sendAsync", "(Ljava/net/http/HttpRequest;Ljava/net/http/HttpResponse$BodyHandler;)" },
    { "jdk/internal/net/http/HttpClientImpl", Hooks.HTTPASYNC, "sendAsync", "(Ljava/net/http/HttpRequest;Ljava/net/http/HttpResponse$BodyHandler;Ljava/net/http/HttpResponse$PushPromiseHandler;)" },
    // OkHttp (4.x · 5.x 와 3.x): 기다리는 호출 execute()
    { "okhttp3/internal/connection/RealCall", Hooks.OKHTTP, "execute", "()" },
    { "okhttp3/RealCall", Hooks.OKHTTP, "execute", "()" },
    // OkHttp 의 기다리지 않는 호출 enqueue(): 보낼 때 구간을 열고, 응답을 받아 오는 내부 메서드가 끝날 때 닫는다
    { "okhttp3/internal/connection/RealCall", Hooks.OKENQ, "enqueue", "(Lokhttp3/Callback;)" },
    { "okhttp3/RealCall", Hooks.OKENQ, "enqueue", "(Lokhttp3/Callback;)" },
    { "okhttp3/internal/connection/RealCall", Hooks.OKCHAIN, "getResponseWithInterceptorChain$okhttp", "()" },
    { "okhttp3/RealCall", Hooks.OKCHAIN, "getResponseWithInterceptorChain", "()" },
    // OkHttp 의 요청이 처음 지나는 자리: 추적 번호를 싣는다 (요청 객체는 바꿀 수 없어서 새로 만든다)
    { "okhttp3/internal/http/RealInterceptorChain", CARRY, "proceed", "(Lokhttp3/Request;)" },
    // Apache HttpClient 4.x · 5.x (Spring 의 RestTemplate 이 흔히 쓴다): 모든 execute 가 거쳐 가는 doExecute
    { "org/apache/http/impl/client/InternalHttpClient", Hooks.APACHE4, "doExecute", "(Lorg/apache/http/HttpHost;Lorg/apache/http/HttpRequest;Lorg/apache/http/protocol/HttpContext;)" },
    { "org/apache/http/impl/client/MinimalHttpClient", Hooks.APACHE4, "doExecute", "(Lorg/apache/http/HttpHost;Lorg/apache/http/HttpRequest;Lorg/apache/http/protocol/HttpContext;)" },
    { "org/apache/hc/client5/http/impl/classic/InternalHttpClient", Hooks.APACHE5, "doExecute", "(Lorg/apache/hc/core5/http/HttpHost;Lorg/apache/hc/core5/http/ClassicHttpRequest;Lorg/apache/hc/core5/http/protocol/HttpContext;)" },
    { "org/apache/hc/client5/http/impl/classic/MinimalHttpClient", Hooks.APACHE5, "doExecute", "(Lorg/apache/hc/core5/http/HttpHost;Lorg/apache/hc/core5/http/ClassicHttpRequest;Lorg/apache/hc/core5/http/protocol/HttpContext;)" },
    // DB 커넥션 풀: 풀에서 연결을 받는 메서드 (받기까지 걸린 시간을 잰다)
    { "com/zaxxer/hikari/HikariDataSource", Hooks.POOL, "getConnection", "()" },
    { "org/apache/tomcat/jdbc/pool/DataSourceProxy", Hooks.POOL, "getConnection", "()" },
    { "org/apache/commons/dbcp2/BasicDataSource", Hooks.POOL, "getConnection", "()" },
    { "org/apache/tomcat/dbcp/dbcp2/BasicDataSource", Hooks.POOL, "getConnection", "()" },
    // Redis: Jedis 4 · 5. 명령 하나는 Connection.executeCommand, 묶음은 sync · exec
    { "redis/clients/jedis/Connection", Hooks.JEDIS, "executeCommand", "(Lredis/clients/jedis/CommandArguments;)" },
    { "redis/clients/jedis/Connection", Hooks.JEDIS, "executeCommand", "(Lredis/clients/jedis/CommandObject;)" },
    { "redis/clients/jedis/Connection", Hooks.JSEND, "sendCommand", "(Lredis/clients/jedis/CommandArguments;)" },
    // Jedis 클래스에는 executeCommand 를 거치지 않고 보내고 받는 것도 있다. 이름은 안에서 부르는 sendCommand 에서 얻는다 (ping 은 풀이 확인하느라 부르므로 뺀다)
    { "redis/clients/jedis/Jedis", Hooks.JCALL, "publish", "(" }, { "redis/clients/jedis/Jedis", Hooks.JCALL, "sendCommand", "(" }, { "redis/clients/jedis/Jedis", Hooks.JCALL, "sendBlockingCommand", "(" },
    { "redis/clients/jedis/Jedis", Hooks.JCALL, "flushAll", "(" }, { "redis/clients/jedis/Jedis", Hooks.JCALL, "flushDB", "(" }, { "redis/clients/jedis/Jedis", Hooks.JCALL, "dbSize", "(" },
    { "redis/clients/jedis/Jedis", Hooks.JCALL, "watch", "(" }, { "redis/clients/jedis/Jedis", Hooks.JCALL, "unwatch", "(" }, { "redis/clients/jedis/Jedis", Hooks.JCALL, "echo", "(" },
    { "redis/clients/jedis/Jedis", Hooks.JCALL, "move", "(" }, { "redis/clients/jedis/Jedis", Hooks.JCALL, "swapDB", "(" }, { "redis/clients/jedis/Jedis", Hooks.JCALL, "scriptLoad", "(" }, { "redis/clients/jedis/Jedis", Hooks.JCALL, "scriptExists", "(" },
    { "redis/clients/jedis/Pipeline", Hooks.JPIPE, "sync", "()" },
    { "redis/clients/jedis/Pipeline", Hooks.JPIPE, "syncAndReturnAll", "()" },
    { "redis/clients/jedis/MultiNodePipelineBase", Hooks.JPIPE, "sync", "()" },
    { "redis/clients/jedis/Transaction", Hooks.JEXEC, "exec", "()" },
    { "redis/clients/jedis/ReliableTransaction", Hooks.JEXEC, "exec", "()" },
    { "redis/clients/jedis/TransactionBase", Hooks.JEXEC, "exec", "()" },
    // Redis: Lettuce 6 (Spring Data Redis 의 기본). sync · async · reactive 모두 여기서 보낸다
    { "io/lettuce/core/RedisChannelHandler", Hooks.LETTUCE, "dispatch", "(Lio/lettuce/core/protocol/RedisCommand;)" },
    { "io/lettuce/core/RedisChannelHandler", Hooks.LETMANY, "dispatch", "(Ljava/util/Collection;)" },
    { "io/lettuce/core/RedisChannelHandler", Hooks.LETAUTO, "setAutoFlushCommands", "(Z)" },
    { "io/lettuce/core/RedisChannelHandler", Hooks.LETFLUSH, "flushCommands", "()" },
    { "org/springframework/data/redis/connection/lettuce/LettuceConnection", Hooks.PIPEOPEN, "openPipeline", "()" },
    { "org/springframework/data/redis/connection/lettuce/LettuceConnection", Hooks.PIPECLOSE, "closePipeline", "()" },
    // MongoDB (mongodb-driver-sync 4 · 5): 실행 하나를 감싸고, 실제로 보내는 명령에서 이름을 얻는다
    { "com/mongodb/client/internal/MongoClientDelegate$DelegateOperationExecutor", Hooks.MONGOOP, "execute", "(Lcom/mongodb/internal/operation/" },
    { "com/mongodb/client/internal/MongoClusterImpl$OperationExecutorImpl", Hooks.MONGOOP, "execute", "(Lcom/mongodb/internal/operation/" },
    { "com/mongodb/internal/connection/InternalStreamConnection", Hooks.MONGO, "sendAndReceive", "(Lcom/mongodb/internal/connection/CommandMessage;" },
    // RabbitMQ (amqp-client 5): 받는 쪽(handleDelivery)은 이름이 정해져 있지 않아 아래 transform 에서 찾는다
    { "com/rabbitmq/client/impl/ChannelN", Hooks.RABBITPUB, "basicPublish", "(Ljava/lang/String;Ljava/lang/String;ZZLcom/rabbitmq/client/AMQP$BasicProperties;[B)" },
    { "com/rabbitmq/client/impl/ChannelN", Hooks.RABBITSUB, "basicConsume", "(Ljava/lang/String;ZLjava/lang/String;ZZLjava/util/Map;Lcom/rabbitmq/client/Consumer;)" },
    // JMS (ActiveMQ Artemis · WildFly): 모든 send 가 거쳐 가는 자리. 추적 번호를 실어 받는 쪽의 기록과 잇는다
    { "org/apache/activemq/artemis/jms/client/ActiveMQMessageProducer", Hooks.JMSSEND, "doSendx", "(Lorg/apache/activemq/artemis/jms/client/ActiveMQDestination;Ljakarta/jms/Message;" },
    { "org/apache/activemq/artemis/jms/client/ActiveMQMessageProducer", Hooks.JMSSEND, "doSendx", "(Lorg/apache/activemq/artemis/jms/client/ActiveMQDestination;Ljavax/jms/Message;" },
    // Spring AMQP: 메시지를 @RabbitListener 에 건네는 자리 (받는 스레드와 처리하는 스레드가 다르다)
    { "org/springframework/amqp/rabbit/listener/AbstractMessageListenerContainer", Hooks.RABBITLISTEN, "executeListener", "(Lcom/rabbitmq/client/Channel;" },
    // Kafka (kafka-clients) 와 Spring Kafka 가 @KafkaListener 에 건네는 자리 (기록 하나씩 · 묶음)
    { "org/apache/kafka/clients/producer/KafkaProducer", Hooks.KAFKASEND, "send", "(Lorg/apache/kafka/clients/producer/ProducerRecord;Lorg/apache/kafka/clients/producer/Callback;)" },
    { "org/springframework/kafka/listener/KafkaMessageListenerContainer$ListenerConsumer", Hooks.KAFKAGOT, "doInvokeOnMessage", "(Lorg/apache/kafka/clients/consumer/ConsumerRecord;)" },
    { "org/springframework/kafka/listener/KafkaMessageListenerContainer$ListenerConsumer", Hooks.KAFKAGOT, "invokeBatchOnMessageWithRecordsOrList", "(Lorg/apache/kafka/clients/consumer/ConsumerRecords;" },
    { "org/springframework/kafka/listener/KafkaMessageListenerContainer$ListenerConsumer", Hooks.KAFKAGOT, "doInvokeBatchOnMessage", "(Lorg/apache/kafka/clients/consumer/ConsumerRecords;" },
  };

  // RabbitMQ 의 메시지를 받는 메서드. 애플리케이션이 만든 Consumer 와, 람다(DeliverCallback)를 감싼 라이브러리의 것 모두 이 모양이다
  static final String TAKES = "(Ljava/lang/String;Lcom/rabbitmq/client/Envelope;Lcom/rabbitmq/client/AMQP$BasicProperties;[B)V";
  // 받기만 하고 처리는 다른 데서 하는 것은 뺀다: Spring 의 것(위의 executeListener 에서 잰다) · 답을 기다리는 RPC · 아무 일도 하지 않는 부모 클래스
  static boolean taker(String name) { return mq && !name.startsWith("org/springframework/amqp/") && !name.startsWith("com/rabbitmq/client/Rpc") && !name.equals("com/rabbitmq/client/DefaultConsumer"); }

  static boolean library(String name) { for (String l : LIBS) if (name.startsWith(l)) return true; return false; }

  // 캐시 · 문서 저장소 · 메시지 큐의 클래스인가
  static boolean isMq(String name) {
    return name.startsWith("redis/clients/") || name.startsWith("io/lettuce/") || name.startsWith("com/mongodb/") || name.startsWith("com/rabbitmq/") || name.startsWith("org/apache/kafka/")
      || name.startsWith("org/springframework/data/redis/") || name.startsWith("org/springframework/amqp/") || name.startsWith("org/springframework/kafka/");
  }

  static int API; // 이 JDK 의 ASM 이 아는 가장 높은 단계
  static final AtomicInteger woven = new AtomicInteger(), failed = new AtomicInteger();
  static final List<String> wovenNames = java.util.Collections.synchronizedList(new ArrayList<String>());
  static volatile String lastError;
  static boolean debug;

  // 준비: ASM 이 실제로 도는지 한 번 돌려 보고(자기 자신을 읽었다 쓰기) 변환기를 등록한다
  static void install(Instrumentation inst, boolean dbg) throws Exception {
    debug = dbg;
    for (String f : new String[] { "ASM9", "ASM8", "ASM7", "ASM6", "ASM5" }) {
      try { API = Opcodes.class.getField(f).getInt(null); break; } catch (NoSuchFieldException e) { }
    }
    if (API == 0) throw new IllegalStateException("ASM 단계를 알 수 없음");
    byte[] self;
    try (InputStream in = WatchingWeaver.class.getResourceAsStream("WatchingWeaver.class")) { self = in.readAllBytes(); }
    WatchingWeaver w = new WatchingWeaver();
    byte[] out = w.weave(self, "WatchingWeaver", Hooks.SQL, null, null); // 맞는 메서드가 없으니 그대로 나온다
    if (out != null) throw new IllegalStateException("자체 점검 실패");
    Hooks.enter(0, null, null, null); // 훅 클래스를 미리 읽어 둔다
    inst.addTransformer(w, false);
  }

  final ThreadLocal<boolean[]> inside = new ThreadLocal<boolean[]>(); // 변환 중에 다른 클래스가 읽혀 다시 들어오는 것을 막는다
  final ConcurrentHashMap<String, Integer> kinds = new ConcurrentHashMap<String, Integer>(); // 클래스 이름 → 0 무관, 1 Statement, 2 Connection

  @Override
  public byte[] transform(ClassLoader loader, String name, Class<?> redefined, ProtectionDomain pd, byte[] buf) {
    if (name == null || buf == null || redefined != null) return null; // 이미 읽힌 클래스는 다시 고치지 않는다 (메서드를 더할 수 없다)
    boolean[] flag = inside.get();
    if (flag == null) inside.set(flag = new boolean[1]);
    if (flag[0]) return null;
    flag[0] = true;
    try {
      // 한 클래스에서 감쌀 메서드가 여럿일 수 있다 (send 와 sendAsync)
      List<Object[]> fixed = null;
      for (Object[] f : FIXED) if (name.equals(f[0]) && (mq || !isMq(name))) { if (fixed == null) fixed = new ArrayList<Object[]>(); fixed.add(f); }
      if (fixed != null) return done(name, weave(buf, name, 0, fixed.toArray(new Object[0][])));
      if (loader == null || name.startsWith("java/") || name.startsWith("jdk/") || name.startsWith("sun/") || name.startsWith("com/sun/") || name.startsWith("watching/")) return null;
      byte[] out = mine(name, pd) ? weaveMethods(buf, name) : null;
      int m = mentions(buf);
      if ((m & 2) != 0 && taker(name)) { byte[] b = weave(out == null ? buf : out, name, 0, new Object[][] { { name, Hooks.RABBITGOT, "handleDelivery", TAKES } }); if (b != null) out = b; }
      if ((m & 4) != 0 && mq && !library(name)) { byte[] b = weave(out == null ? buf : out, name, 0, new Object[][] { { name, Hooks.JMSLISTEN, "onMessage", "(Ljakarta/jms/Message;)" }, { name, Hooks.JMSLISTEN, "onMessage", "(Ljavax/jms/Message;)" } }); if (b != null) out = b; }
      if (out != null) return done(name, out);
      if ((m & 1) == 0) return null; // 대부분의 클래스는 여기서 끝난다
      ClassReader cr = new ClassReader(buf);
      if ((cr.getAccess() & Opcodes.ACC_INTERFACE) != 0) return null;
      int k = kindOf(cr, loader, 0);
      if (k == 1) return done(name, weave(buf, name, Hooks.SQL, null, null));
      if (k == 2) return done(name, weave(buf, name, PREPARE, null, null));
      if (k == 3) return done(name, weave(buf, name, ROWS, null, null));
      if (k == 4) return done(name, weave(buf, name, Hooks.DBCONN, null, null));
      return null;
    } catch (Throwable e) {
      failed.incrementAndGet();
      lastError = name + ": " + e;
      if (debug) System.err.println("[watching] 계측하지 못한 클래스(원래대로 둠) " + lastError);
      return null;
    } finally {
      flag[0] = false;
    }
  }

  // =====================================================================
  // 함수 흐름: 애플리케이션 자신의 클래스에서 함수마다 시작 · 끝을 알리는 명령을 넣는다
  //   WATCHING_METHODS        비워 두면 내 코드를 스스로 찾는다. com.shop.*,com.shop.order.OrderService.place 처럼 직접 정할 수도 있다. 0 이면 끈다
  //   WATCHING_METHODS_IGNORE 뺄 것 (같은 모양)
  // =====================================================================
  static boolean methods = true; // 함수 흐름을 재는가
  static List<String[]> only, ignore; // { 클래스 모양, 함수 모양 }
  static String home; // 시작 클래스의 패키지 앞부분 (com/shop/)
  static final AtomicInteger methodCount = new AtomicInteger();

  // 자동으로 찾을 때 절대 내 코드로 보지 않는 것: 프레임워크 · 라이브러리
  static final String[] LIBS = { "org/springframework/", "org/apache/", "org/eclipse/", "org/jboss/", "org/wildfly/", "org/hibernate/", "org/slf4j/", "org/thymeleaf/", "org/aspectj/", "org/mybatis/", "org/postgresql/", "org/mariadb/",
    "org/glassfish/", "org/yaml/", "org/h2/", "org/junit/", "org/gradle/", "ch/qos/", "com/fasterxml/", "com/google/", "com/mysql/", "com/zaxxer/", "com/oracle/", "com/microsoft/", "com/ibm/", "io/netty/", "io/undertow/", "io/micrometer/",
    "io/opentelemetry/", "io/quarkus/", "io/smallrye/", "reactor/", "javax/", "jakarta/", "kotlin/", "kotlinx/", "scala/", "groovy/", "okhttp3/", "okio/", "net/bytebuddy/", "net/sf/cglib/" };

  static List<String[]> patterns(String v) {
    List<String[]> out = new ArrayList<String[]>();
    for (String raw : v.split("[,;\\s]+")) {
      String p = raw.trim();
      if (p.isEmpty()) continue;
      // com.shop.* → 그 패키지 전부 · com.shop.OrderService → 그 클래스 · com.shop.OrderService.place → 그 함수
      int dot = p.lastIndexOf('.');
      String tail = p.substring(dot + 1);
      if (tail.equals("*") || tail.equals("**") || dot < 0) { out.add(new String[] { p.replace('.', '/'), "*" }); if (tail.startsWith("*") && dot > 0) out.add(new String[] { p.substring(0, dot).replace('.', '/'), "*" }); }
      else if (Character.isUpperCase(tail.charAt(0))) out.add(new String[] { p.replace('.', '/'), "*" });
      else if (dot > 0 && Character.isUpperCase(p.charAt(p.lastIndexOf('.', dot - 1) + 1))) out.add(new String[] { p.substring(0, dot).replace('.', '/'), tail });
      else out.add(new String[] { p.replace('.', '/') + "/*", "*" }); // com.shop → 그 패키지 전부
    }
    return out;
  }

  static boolean like(String pattern, String v) {
    int star = pattern.indexOf('*');
    if (star < 0) return pattern.equals(v) || v.startsWith(pattern + "$"); // 안쪽 클래스도 함께
    String a = pattern.substring(0, star), b = pattern.substring(pattern.lastIndexOf('*') + 1);
    return v.length() >= a.length() + b.length() && v.startsWith(a) && v.endsWith(b);
  }

  static boolean any(List<String[]> list, String cls, String method) {
    for (String[] p : list) if (like(p[0], cls) && (method == null || like(p[1], method))) return true;
    return false;
  }

  // 시작 클래스로 내 코드의 패키지를 짐작한다: java -jar app.jar(명세의 Start-Class · Main-Class) 또는 java com.shop.Main
  static String homeOf(String command) {
    try {
      String first = command == null ? "" : command.trim();
      int jarAt = first.indexOf(".jar");
      String main = null;
      if (jarAt > 0 && (first.length() == jarAt + 4 || first.charAt(jarAt + 4) == ' ')) {
        try (java.util.jar.JarFile jf = new java.util.jar.JarFile(first.substring(0, jarAt + 4))) {
          java.util.jar.Manifest mf = jf.getManifest();
          if (mf != null) { main = mf.getMainAttributes().getValue("Start-Class"); if (main == null) main = mf.getMainAttributes().getValue("Main-Class"); }
        }
      } else if (!first.isEmpty()) {
        main = first.split("\\s+")[0];
        int slash = main.lastIndexOf('/');
        if (slash >= 0) main = main.substring(slash + 1); // java -m 모듈/클래스
      }
      if (main == null) return null;
      String[] seg = main.trim().split("\\.");
      if (seg.length < 2) return null;
      String h = seg.length > 3 ? seg[0] + "/" + seg[1] + "/" : main.substring(0, main.lastIndexOf('.')).replace('.', '/') + "/";
      for (String l : LIBS) if (h.startsWith(l) || l.startsWith(h)) return null;
      return h;
    } catch (Throwable e) {
      return null;
    }
  }

  // 이 클래스가 애플리케이션 자신의 코드인가
  static boolean mine(String name, ProtectionDomain pd) {
    if (!methods || name.indexOf("$$") >= 0 || name.indexOf("$Proxy") >= 0 || name.indexOf("$Hibernate") >= 0) return false; // 프레임워크가 실행 중에 만든 클래스
    if (ignore != null && any(ignore, name, null) && ignoredWhole(name)) return false;
    if (only != null) return any(only, name, null);
    for (String l : LIBS) if (name.startsWith(l)) return false;
    if (home != null && name.startsWith(home)) return true;
    java.security.CodeSource cs = pd == null ? null : pd.getCodeSource();
    if (cs == null || cs.getLocation() == null) return false;
    String at = cs.getLocation().toString();
    if (at.contains("/BOOT-INF/classes") || at.contains("/WEB-INF/classes")) return true;
    return at.startsWith("file:") && at.endsWith("/"); // jar 가 아니라 폴더에서 읽힌 클래스 (target/classes 등)
  }
  static boolean ignoredWhole(String name) { for (String[] p : ignore) if (p[1].equals("*") && like(p[0], name)) return true; return false; }

  // 값만 꺼내거나 넣는 함수(getter · setter)처럼 하는 일이 없는 함수는 재지 않는다: 부르는 것도, 되풀이하는 것도 없으면 뺀다
  static boolean plain(String owner, String name) {
    if (!owner.startsWith("java/lang/")) return owner.equals("java/util/Objects");
    String c = owner.substring(10);
    return c.equals("String") || c.equals("StringBuilder") || c.equals("Object") || c.equals("Integer") || c.equals("Long") || c.equals("Boolean") || c.equals("Double") || c.equals("Float") || c.equals("Short") || c.equals("Byte") || c.equals("Character") || c.equals("Math") || c.equals("Enum") || c.equals("Record");
  }

  static final class Info { String key; int line; boolean work; }

  byte[] weaveMethods(byte[] buf, final String owner) {
    ClassReader cr = new ClassReader(buf);
    if ((cr.getAccess() & (Opcodes.ACC_INTERFACE | Opcodes.ACC_ANNOTATION | Opcodes.ACC_SYNTHETIC)) != 0) return null;
    // 1) 훑어보기: 함수마다 하는 일이 있는지, 몇 번째 줄인지
    final java.util.HashMap<String, Info> found = new java.util.HashMap<String, Info>();
    final String[] file = { null };
    cr.accept(new ClassVisitor(API) {
      @Override public void visitSource(String source, String debug) { file[0] = source; }
      @Override public MethodVisitor visitMethod(int access, final String name, final String desc, String signature, String[] exceptions) {
        if ((access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE | Opcodes.ACC_SYNTHETIC | Opcodes.ACC_BRIDGE)) != 0 || name.charAt(0) == '<') return null;
        if (name.equals("hashCode") || name.equals("equals") || name.equals("toString") || name.equals("compareTo") || name.startsWith("access$") || name.equals("main") && desc.equals("([Ljava/lang/String;)V")) return null;
        if (only != null && !any(only, owner, name) || ignore != null && any(ignore, owner, name)) return null;
        final Info in = new Info();
        final java.util.HashSet<Label> seen = new java.util.HashSet<Label>();
        return new MethodVisitor(API) {
          @Override public void visitLineNumber(int line, Label start) { if (in.line == 0) in.line = line; }
          @Override public void visitLabel(Label l) { seen.add(l); }
          @Override public void visitJumpInsn(int op, Label l) { if (seen.contains(l)) in.work = true; }
          @Override public void visitMethodInsn(int op, String o, String n, String d, boolean itf) { if (!plain(o, n)) in.work = true; }
          @Override public void visitInvokeDynamicInsn(String n, String d, jdk.internal.org.objectweb.asm.Handle b, Object... args) { if (!b.getOwner().equals("java/lang/invoke/StringConcatFactory") && !b.getOwner().equals("java/lang/runtime/ObjectMethods")) in.work = true; }
          @Override public void visitEnd() { if (in.work) found.put(name + desc, in); }
        };
      }
    }, ClassReader.SKIP_FRAMES);
    if (found.isEmpty()) return null;
    // 2) 고른 함수의 앞뒤에 명령을 넣는다. 함수의 이름 · 개수 · 지역 변수는 그대로다
    final ClassWriter cw = new ClassWriter(cr, 0);
    final int[] version = { 0 };
    cr.accept(new ClassVisitor(API, cw) {
      @Override public void visit(int v, int access, String name, String signature, String superName, String[] interfaces) {
        version[0] = v & 0xffff;
        super.visit(v, access, name, signature, superName, interfaces);
      }
      @Override public MethodVisitor visitMethod(int access, String name, String desc, String signature, String[] exceptions) {
        MethodVisitor mv = super.visitMethod(access, name, desc, signature, exceptions);
        Info in = found.get(name + desc);
        if (in == null) return mv;
        final int id = Hooks.method(owner.replace('/', '.'), name, file[0], in.line);
        methodCount.incrementAndGet();
        return new MethodVisitor(API, mv) {
          final Label from = new Label(), to = new Label(), handler = new Label();
          @Override public void visitCode() {
            super.visitCode();
            super.visitLdcInsn(Integer.valueOf(id));
            super.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "mEnter", "(I)V", false);
            super.visitLabel(from);
          }
          @Override public void visitInsn(int op) {
            if (op >= Opcodes.IRETURN && op <= Opcodes.RETURN) super.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "mExit", "()V", false);
            super.visitInsn(op);
          }
          @Override public void visitMaxs(int stack, int locals) {
            // catch (Throwable t) { throw Hooks.mThrow(t); }  — 원래 있던 catch 들보다 뒤에 두어 함수 밖으로 나가는 예외만 받는다
            super.visitLabel(to);
            super.visitTryCatchBlock(from, to, handler, null);
            super.visitLabel(handler);
            if (version[0] >= 50) super.visitFrame(Opcodes.F_FULL, 0, new Object[0], 1, new Object[] { "java/lang/Throwable" });
            super.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "mThrow", "(Ljava/lang/Throwable;)Ljava/lang/Throwable;", false);
            super.visitInsn(Opcodes.ATHROW);
            super.visitMaxs(Math.max(stack, 1), locals);
          }
        };
      }
    }, 0);
    return cw.toByteArray();
  }

  static byte[] done(String name, byte[] out) {
    if (out != null) {
      woven.incrementAndGet();
      if (wovenNames.size() < 200) wovenNames.add(name.replace('/', '.'));
      if (debug) System.err.println("[watching] 계측: " + name.replace('/', '.'));
    }
    return out;
  }

  // 클래스 파일 안에 있는 글자. 1: "execute" · "prepare" · "ResultS" · "sql/Driv" (없으면 JDBC 구현일 수 없다), 2: "handleDe" (없으면 RabbitMQ 의 받는 객체일 수 없다)
  static int mentions(byte[] b) {
    int n = b.length - 7, got = 0;
    for (int i = 10; i < n && got != 7; i++) {
      byte c = b[i];
      if (c == 'j' && b[i + 1] == 'm' && b[i + 2] == 's' && b[i + 3] == '/' && b[i + 4] == 'M' && b[i + 5] == 'e' && b[i + 6] == 's') got |= 4; // jms/Message (JMS 처리 함수)
      if (c == 'h' && b[i + 1] == 'a' && b[i + 2] == 'n' && b[i + 3] == 'd' && b[i + 4] == 'l' && b[i + 5] == 'e' && b[i + 6] == 'D' && b[i + 7] == 'e') got |= 2;
      if (c == 'e' && b[i + 1] == 'x' && b[i + 2] == 'e' && b[i + 3] == 'c' && b[i + 4] == 'u' && b[i + 5] == 't' && b[i + 6] == 'e') got |= 1;
      if (c == 'p' && b[i + 1] == 'r' && b[i + 2] == 'e' && b[i + 3] == 'p' && b[i + 4] == 'a' && b[i + 5] == 'r' && b[i + 6] == 'e') got |= 1;
      if (c == 'R' && b[i + 1] == 'e' && b[i + 2] == 's' && b[i + 3] == 'u' && b[i + 4] == 'l' && b[i + 5] == 't' && b[i + 6] == 'S') got |= 1; // ResultSet
      if (c == 'q' && b[i + 1] == 'l' && b[i + 2] == '/' && b[i + 3] == 'D' && b[i + 4] == 'r' && b[i + 5] == 'i' && b[i + 6] == 'v') got |= 1; // java/sql/Driver
    }
    return got;
  }

  // 이 클래스가 java.sql.Statement(1) · Connection(2) · ResultSet(3) · Driver(4) 를 구현하는가.
  // 클래스를 읽어 들이지 않고, 클래스 파일의 머리 부분(부모 · 인터페이스 이름)만 따라 올라가며 확인한다.
  int kindOf(ClassReader cr, ClassLoader loader, int depth) {
    int k = 0;
    for (String i : cr.getInterfaces()) { k = kindOfName(i, loader, depth + 1); if (k != 0) return k; }
    String sup = cr.getSuperName();
    return sup == null ? 0 : kindOfName(sup, loader, depth + 1);
  }

  int kindOfName(String name, ClassLoader loader, int depth) {
    if (name.startsWith("java/sql/")) {
      if (name.equals("java/sql/Statement") || name.equals("java/sql/PreparedStatement") || name.equals("java/sql/CallableStatement")) return 1;
      return name.equals("java/sql/Connection") ? 2 : name.equals("java/sql/ResultSet") ? 3 : name.equals("java/sql/Driver") ? 4 : 0;
    }
    if (name.startsWith("java/") || name.startsWith("javax/") || name.startsWith("jdk/") || name.startsWith("sun/") || depth > 30) return 0;
    Integer hit = kinds.get(name);
    if (hit != null) return hit;
    int k = 0;
    try (InputStream in = loader.getResourceAsStream(name + ".class")) {
      if (in != null) k = kindOf(new ClassReader(in.readAllBytes()), loader, depth);
    } catch (Throwable e) {
      k = 0;
    }
    if (kinds.size() < 20000) kinds.put(name, k);
    return k;
  }

  // 이 메서드를 감쌀 것인가
  static boolean wanted(int kind, String fixedName, String fixedArgs, int access, String name, String desc) {
    if ((access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE | Opcodes.ACC_STATIC)) != 0) return false;
    if (fixedName != null) return name.equals(fixedName) && desc.startsWith(fixedArgs);
    if ((access & Opcodes.ACC_PUBLIC) == 0) return false;
    if (kind == ROWS) return name.equals("next") && desc.equals("()Z");
    if (kind == Hooks.DBCONN) return name.equals("connect") && desc.equals("(Ljava/lang/String;Ljava/util/Properties;)Ljava/sql/Connection;");
    if (kind == Hooks.SQL) return name.equals("execute") || name.equals("executeQuery") || name.equals("executeUpdate") || name.equals("executeBatch") || name.equals("executeLargeUpdate") || name.equals("executeLargeBatch");
    if (kind == PREPARE) {
      if (!name.equals("prepareStatement") && !name.equals("prepareCall")) return false;
      int sort = Type.getReturnType(desc).getSort();
      return desc.startsWith("(Ljava/lang/String;") && (sort == Type.OBJECT);
    }
    return false;
  }

  // 고친 클래스 파일을 돌려준다. 고칠 메서드가 없으면 null.
  byte[] weave(byte[] buf, String owner, int kind, String fixedName, String fixedArgs) {
    return weave(buf, owner, kind, fixedName == null ? null : new Object[][] { { owner, kind, fixedName, fixedArgs } });
  }

  // fixed: 이름이 정해진 대상이면 { 클래스, 종류, 메서드 이름, 인자 부분 } 의 목록 (메서드마다 종류가 다를 수 있다)
  byte[] weave(byte[] buf, final String owner, final int kind0, final Object[][] fixed) {
    ClassReader cr = new ClassReader(buf);
    if ((cr.getAccess() & Opcodes.ACC_INTERFACE) != 0) return null;
    final ClassWriter cw = new ClassWriter(cr, 0);
    final int[] count = { 0 };
    final int[] version = { 0 };
    cr.accept(new ClassVisitor(API, cw) {
      @Override public void visit(int v, int access, String name, String signature, String superName, String[] interfaces) {
        version[0] = v & 0xffff;
        super.visit(v, access, name, signature, superName, interfaces);
      }

      @Override public MethodVisitor visitMethod(final int access, final String name, final String desc, String signature, String[] exceptions) {
        int k = kind0;
        boolean want = false;
        if (name.charAt(0) != '<' && !name.endsWith(SUFFIX)) {
          if (fixed == null) want = wanted(kind0, null, null, access, name, desc);
          else for (Object[] f : fixed) if (wanted((Integer) f[1], (String) f[2], (String) f[3], access, name, desc)) { want = true; k = (Integer) f[1]; break; }
        }
        if (!want) {
          MethodVisitor plain = super.visitMethod(access, name, desc, signature, exceptions);
          return kind0 == Hooks.SQL && Hooks.sqlParams && setter(access, name, desc) ? param(plain, desc, name.equals("setNull")) : plain;
        }
        final int kind = k;
        count[0]++;
        if (kind == CARRY) return new MethodVisitor(API, super.visitMethod(access, name, desc, signature, exceptions)) {
          @Override public void visitCode() { super.visitCode(); carry(mv, kind, desc); }
          @Override public void visitMaxs(int stack, int locals) { super.visitMaxs(Math.max(stack, 3), locals); }
        };
        if (kind == ROWS) return new MethodVisitor(API, super.visitMethod(access, name, desc, signature, exceptions)) {
          @Override public void visitCode() { super.visitCode(); super.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "rowStart", "()V", false); }
          @Override public void visitInsn(int op) {
            if (op == Opcodes.IRETURN) { super.visitInsn(Opcodes.DUP); super.visitVarInsn(Opcodes.ALOAD, 0); super.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "row", "(ZLjava/lang/Object;)V", false); }
            super.visitInsn(op);
          }
          @Override public void visitMaxs(int stack, int locals) { super.visitMaxs(stack + 2, locals); }
        };
        // 바깥(원래 이름): 접근 범위 · 선언은 그대로, 잠금(synchronized)은 안쪽 메서드가 그대로 갖고 있으니 뺀다
        final MethodVisitor outer = cw.visitMethod(access & ~Opcodes.ACC_SYNCHRONIZED, name, desc, signature, exceptions);
        // 안쪽(원래 본문): 이름만 바꾸고 private 으로
        int inAccess = (access & ~(Opcodes.ACC_PUBLIC | Opcodes.ACC_PROTECTED | Opcodes.ACC_BRIDGE)) | Opcodes.ACC_PRIVATE;
        MethodVisitor inner = cw.visitMethod(inAccess, name + SUFFIX, desc, signature, exceptions);
        // 메서드에 붙은 애너테이션 · 인자 이름은 밖에서 보이는 쪽(원래 이름)에 남아야 한다
        return new MethodVisitor(API, inner) {
          @Override public void visitParameter(String n, int a) { outer.visitParameter(n, a); }
          @Override public AnnotationVisitor visitAnnotationDefault() { return outer.visitAnnotationDefault(); }
          @Override public AnnotationVisitor visitAnnotation(String d, boolean visible) { return outer.visitAnnotation(d, visible); }
          @Override public AnnotationVisitor visitTypeAnnotation(int typeRef, TypePath typePath, String d, boolean visible) { return outer.visitTypeAnnotation(typeRef, typePath, d, visible); }
          @Override public void visitAnnotableParameterCount(int n, boolean visible) { outer.visitAnnotableParameterCount(n, visible); }
          @Override public AnnotationVisitor visitParameterAnnotation(int p, String d, boolean visible) { return outer.visitParameterAnnotation(p, d, visible); }
          @Override public void visitCode() { super.visitCode(); if (kind == Hooks.HTTPCLIENT || kind == Hooks.HTTPASYNC) carry(mv, kind, desc); }
          @Override public void visitMaxs(int stack, int locals) { super.visitMaxs(Math.max(stack, 3), locals); }
          @Override public void visitEnd() {
            super.visitEnd();
            if (kind == PREPARE) prepareBody(outer, owner, name, desc);
            else wrapBody(outer, version[0], owner, kind, name, desc);
          }
        };
      }
    }, 0);
    return count[0] == 0 ? null : cw.toByteArray();
  }

  // 인자들을 스택에 올린다. 지역 변수 자리를 얼마나 썼는지 돌려준다.
  static int loadArgs(MethodVisitor mv, Type[] args) {
    int slot = 1;
    for (Type t : args) { mv.visitVarInsn(t.getOpcode(Opcodes.ILOAD), slot); slot += t.getSize(); }
    return slot;
  }

  // PreparedStatement 의 값 넣기: setString(1, "..") · setNull(1, 형) 처럼 첫째 인자가 번호인 것
  static boolean setter(int access, String name, String desc) {
    return (access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE | Opcodes.ACC_STATIC)) == 0 && (access & Opcodes.ACC_PUBLIC) != 0 && name.startsWith("set") && desc.startsWith("(I") && desc.endsWith(")V") && Type.getArgumentTypes(desc).length >= 2 && !name.equals("setFetchSize");
  }
  static MethodVisitor param(MethodVisitor mv, String desc, final boolean isNull) { // setNull 의 둘째 인자는 값이 아니라 형 번호다
    final Type v = Type.getArgumentTypes(desc)[1];
    return new MethodVisitor(API, mv) {
      @Override public void visitCode() {
        super.visitCode();
        super.visitVarInsn(Opcodes.ALOAD, 0);
        super.visitVarInsn(Opcodes.ILOAD, 1);
        if (isNull) super.visitInsn(Opcodes.ACONST_NULL); else super.visitVarInsn(v.getOpcode(Opcodes.ILOAD), 2);
        if (!isNull && !isRef(v)) { String box = box(v); super.visitMethodInsn(Opcodes.INVOKESTATIC, box, "valueOf", "(" + v.getDescriptor() + ")L" + box + ";", false); }
        super.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "param", "(Ljava/lang/Object;ILjava/lang/Object;)V", false);
      }
      @Override public void visitMaxs(int stack, int locals) { super.visitMaxs(Math.max(stack, 4), locals); }
    };
  }
  static String box(Type t) {
    switch (t.getSort()) {
      case Type.BOOLEAN: return "java/lang/Boolean"; case Type.BYTE: return "java/lang/Byte"; case Type.CHAR: return "java/lang/Character"; case Type.SHORT: return "java/lang/Short";
      case Type.INT: return "java/lang/Integer"; case Type.FLOAT: return "java/lang/Float"; case Type.LONG: return "java/lang/Long"; default: return "java/lang/Double";
    }
  }

  static boolean isRef(Type t) { return t.getSort() == Type.OBJECT || t.getSort() == Type.ARRAY; }

  // 첫째 인자 = (그 형) Hooks.carry(종류, this, 첫째 인자)
  static void carry(MethodVisitor mv, int kind, String desc) {
    mv.visitIntInsn(Opcodes.BIPUSH, kind);
    mv.visitVarInsn(Opcodes.ALOAD, 0);
    mv.visitVarInsn(Opcodes.ALOAD, 1);
    mv.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "carry", "(ILjava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", false);
    mv.visitTypeInsn(Opcodes.CHECKCAST, Type.getArgumentTypes(desc)[0].getInternalName());
    mv.visitVarInsn(Opcodes.ASTORE, 1);
  }

  // 결과 = this.원래(인자들); Hooks.prepared(결과, sql); return 결과;
  static void prepareBody(MethodVisitor mv, String owner, String name, String desc) {
    Type[] args = Type.getArgumentTypes(desc);
    mv.visitCode();
    mv.visitVarInsn(Opcodes.ALOAD, 0);
    int slots = loadArgs(mv, args);
    mv.visitMethodInsn(Opcodes.INVOKESPECIAL, owner, name + SUFFIX, desc, false);
    mv.visitInsn(Opcodes.DUP);
    mv.visitVarInsn(Opcodes.ALOAD, 1);
    mv.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "prepared", "(Ljava/lang/Object;Ljava/lang/String;)V", false);
    mv.visitInsn(Opcodes.ARETURN);
    mv.visitMaxs(Math.max(slots, 3) + 1, slots);
    mv.visitEnd();
  }

  static void wrapBody(MethodVisitor mv, int version, String owner, int kind, String name, String desc) {
    Type[] args = Type.getArgumentTypes(desc);
    Type ret = Type.getReturnType(desc);
    int[] at = new int[args.length];
    int slot = 1;
    for (int i = 0; i < args.length; i++) { at[i] = slot; slot += args[i].getSize(); }
    final int ctx = slot, tmp = slot + 1;
    Label from = new Label(), to = new Label(), handler = new Label();
    mv.visitCode();
    mv.visitTryCatchBlock(from, to, handler, null);

    if (kind >= Hooks.RABBITPUB) enterAll(mv, kind, args, at, ctx);
    else {
      // Object ctx = Hooks.enter(kind, this, a0, a1)
      mv.visitIntInsn(Opcodes.BIPUSH, kind);
      mv.visitVarInsn(Opcodes.ALOAD, 0);
      for (int i = 0; i < 2; i++) {
        if (i < args.length && isRef(args[i])) mv.visitVarInsn(Opcodes.ALOAD, at[i]); else mv.visitInsn(Opcodes.ACONST_NULL);
      }
      mv.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "enter", ENTER, false);
      mv.visitVarInsn(Opcodes.ASTORE, ctx);
    }

    // 요청의 입구에서만: if (Hooks.stopped(ctx)) return;  — 몰림 막기로 이미 답한 요청은 원래 메서드를 부르지 않는다
    if ((kind == Hooks.SERVLET || kind == Hooks.EXCHANGE) && ret.getSort() == Type.VOID) {
      Label go = new Label();
      mv.visitVarInsn(Opcodes.ALOAD, ctx);
      mv.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "stopped", "(Ljava/lang/Object;)Z", false);
      mv.visitJumpInsn(Opcodes.IFEQ, go);
      mv.visitInsn(Opcodes.RETURN);
      mv.visitLabel(go);
      if (version >= 50) {
        Object[] locals = new Object[args.length + 2];
        locals[0] = owner;
        for (int i = 0; i < args.length; i++) locals[i + 1] = frameType(args[i]);
        locals[args.length + 1] = "java/lang/Object";
        mv.visitFrame(Opcodes.F_FULL, locals.length, locals, 0, new Object[0]);
      }
    }

    // try { 결과 = this.원래(인자들) }
    mv.visitLabel(from);
    mv.visitVarInsn(Opcodes.ALOAD, 0);
    loadArgs(mv, args);
    mv.visitMethodInsn(Opcodes.INVOKESPECIAL, owner, name + SUFFIX, desc, false);
    mv.visitLabel(to);

    // Hooks.exit(ctx, 결과 객체, null, 정수 결과); return 결과
    int sort = ret.getSort();
    if (sort != Type.VOID) mv.visitVarInsn(ret.getOpcode(Opcodes.ISTORE), tmp);
    mv.visitVarInsn(Opcodes.ALOAD, ctx);
    if (isRef(ret)) mv.visitVarInsn(Opcodes.ALOAD, tmp); else mv.visitInsn(Opcodes.ACONST_NULL);
    mv.visitInsn(Opcodes.ACONST_NULL);
    if (sort == Type.INT) { mv.visitVarInsn(Opcodes.ILOAD, tmp); mv.visitInsn(Opcodes.I2L); }
    else if (sort == Type.LONG) mv.visitVarInsn(Opcodes.LLOAD, tmp);
    else mv.visitLdcInsn(Long.valueOf(-1L));
    mv.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "exit", EXIT, false);
    if (sort != Type.VOID) mv.visitVarInsn(ret.getOpcode(Opcodes.ILOAD), tmp);
    mv.visitInsn(ret.getOpcode(Opcodes.IRETURN));

    // catch (Throwable t) { Hooks.exit(ctx, null, t, -1); throw t; }
    mv.visitLabel(handler);
    if (version >= 50) { // 자바 6 이상의 클래스 파일은 갈림길마다 "이 지점의 변수 모양"을 적어 줘야 한다
      Object[] locals = new Object[args.length + 2];
      locals[0] = owner;
      for (int i = 0; i < args.length; i++) locals[i + 1] = frameType(args[i]);
      locals[args.length + 1] = "java/lang/Object";
      mv.visitFrame(Opcodes.F_FULL, locals.length, locals, 1, new Object[] { "java/lang/Throwable" });
    }
    mv.visitVarInsn(Opcodes.ASTORE, tmp);
    mv.visitVarInsn(Opcodes.ALOAD, ctx);
    mv.visitInsn(Opcodes.ACONST_NULL);
    mv.visitVarInsn(Opcodes.ALOAD, tmp);
    mv.visitLdcInsn(Long.valueOf(-1L));
    mv.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "exit", EXIT, false);
    mv.visitVarInsn(Opcodes.ALOAD, tmp);
    mv.visitInsn(Opcodes.ATHROW);

    mv.visitMaxs(Math.max(slot, 5) + 2, tmp + 2);
    mv.visitEnd();
  }

  // Object[] a = { 인자들 }; Object ctx = Hooks.enterAll(kind, this, a); 추적 번호를 실을 인자 = (그 형) a[자리];
  static boolean swaps(int kind, int i) { return kind == Hooks.RABBITPUB && i == 4 || kind == Hooks.KAFKASEND; } // 메시지의 속성 · 기록과 알림받을 객체
  static void enterAll(MethodVisitor mv, int kind, Type[] args, int[] at, int ctx) {
    final int all = ctx + 1;
    mv.visitIntInsn(Opcodes.BIPUSH, args.length);
    mv.visitTypeInsn(Opcodes.ANEWARRAY, "java/lang/Object");
    for (int i = 0; i < args.length; i++) {
      mv.visitInsn(Opcodes.DUP);
      mv.visitIntInsn(Opcodes.BIPUSH, i);
      mv.visitVarInsn(args[i].getOpcode(Opcodes.ILOAD), at[i]);
      if (!isRef(args[i])) { String box = box(args[i]); mv.visitMethodInsn(Opcodes.INVOKESTATIC, box, "valueOf", "(" + args[i].getDescriptor() + ")L" + box + ";", false); }
      mv.visitInsn(Opcodes.AASTORE);
    }
    mv.visitVarInsn(Opcodes.ASTORE, all);
    mv.visitIntInsn(Opcodes.BIPUSH, kind);
    mv.visitVarInsn(Opcodes.ALOAD, 0);
    mv.visitVarInsn(Opcodes.ALOAD, all);
    mv.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "enterAll", ENTERALL, false);
    mv.visitVarInsn(Opcodes.ASTORE, ctx);
    for (int i = 0; i < args.length; i++) if (swaps(kind, i)) {
      mv.visitVarInsn(Opcodes.ALOAD, all);
      mv.visitIntInsn(Opcodes.BIPUSH, i);
      mv.visitInsn(Opcodes.AALOAD);
      mv.visitTypeInsn(Opcodes.CHECKCAST, args[i].getInternalName());
      mv.visitVarInsn(Opcodes.ASTORE, at[i]);
    }
  }

  static Object frameType(Type t) {
    switch (t.getSort()) {
      case Type.BOOLEAN: case Type.BYTE: case Type.CHAR: case Type.SHORT: case Type.INT: return Opcodes.INTEGER;
      case Type.FLOAT: return Opcodes.FLOAT;
      case Type.LONG: return Opcodes.LONG;
      case Type.DOUBLE: return Opcodes.DOUBLE;
      default: return t.getInternalName(); // 배열은 "[Ljava/lang/String;" 같은 모양 그대로
    }
  }
}
