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
  static final String EXIT = "(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Throwable;J)V";
  static final String SUFFIX = "$watching";
  static final int PREPARE = 100; // Connection.prepareStatement: try 없이 결과만 넘겨주는 다른 모양

  // 이름이 정해져 있는 대상: 클래스 → { 종류, 메서드 이름, 인자 부분 }
  static final Object[][] FIXED = {
    { "javax/servlet/http/HttpServlet", Hooks.SERVLET, "service", "(Ljavax/servlet/http/HttpServletRequest;Ljavax/servlet/http/HttpServletResponse;)" },
    { "jakarta/servlet/http/HttpServlet", Hooks.SERVLET, "service", "(Ljakarta/servlet/http/HttpServletRequest;Ljakarta/servlet/http/HttpServletResponse;)" },
    // JSP: 컴파일된 JSP 는 HttpServlet.service 를 덮어쓴 이 클래스로 바로 들어온다 (Tomcat · JBoss 의 Jasper)
    { "org/apache/jasper/runtime/HttpJspBase", Hooks.SERVLET, "service", "(Ljavax/servlet/http/HttpServletRequest;Ljavax/servlet/http/HttpServletResponse;)" },
    { "org/apache/jasper/runtime/HttpJspBase", Hooks.SERVLET, "service", "(Ljakarta/servlet/http/HttpServletRequest;Ljakarta/servlet/http/HttpServletResponse;)" },
    { "com/sun/net/httpserver/Filter$Chain", Hooks.EXCHANGE, "doFilter", "(Lcom/sun/net/httpserver/HttpExchange;)" },
    { "sun/net/www/protocol/http/HttpURLConnection", Hooks.URLCONN, "getInputStream", "()" },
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
  };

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
      for (Object[] f : FIXED) if (name.equals(f[0])) { if (fixed == null) fixed = new ArrayList<Object[]>(); fixed.add(f); }
      if (fixed != null) return done(name, weave(buf, name, 0, fixed.toArray(new Object[0][])));
      if (loader == null || name.startsWith("java/") || name.startsWith("jdk/") || name.startsWith("sun/") || name.startsWith("com/sun/") || name.startsWith("watching/")) return null;
      if (!mentions(buf)) return null; // 대부분의 클래스는 여기서 끝난다
      ClassReader cr = new ClassReader(buf);
      if ((cr.getAccess() & Opcodes.ACC_INTERFACE) != 0) return null;
      int k = kindOf(cr, loader, 0);
      if (k == 1) return done(name, weave(buf, name, Hooks.SQL, null, null));
      if (k == 2) return done(name, weave(buf, name, PREPARE, null, null));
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

  static byte[] done(String name, byte[] out) {
    if (out != null) {
      woven.incrementAndGet();
      if (wovenNames.size() < 200) wovenNames.add(name.replace('/', '.'));
      if (debug) System.err.println("[watching] 계측: " + name.replace('/', '.'));
    }
    return out;
  }

  // 클래스 파일 안에 "execute" 또는 "prepare" 라는 글자가 있는가 (없으면 JDBC 문장 · 커넥션 구현일 수 없다)
  static boolean mentions(byte[] b) {
    int n = b.length - 7;
    for (int i = 10; i < n; i++) {
      byte c = b[i];
      if (c == 'e' && b[i + 1] == 'x' && b[i + 2] == 'e' && b[i + 3] == 'c' && b[i + 4] == 'u' && b[i + 5] == 't' && b[i + 6] == 'e') return true;
      if (c == 'p' && b[i + 1] == 'r' && b[i + 2] == 'e' && b[i + 3] == 'p' && b[i + 4] == 'a' && b[i + 5] == 'r' && b[i + 6] == 'e') return true;
    }
    return false;
  }

  // 이 클래스가 java.sql.Statement(1) 또는 Connection(2) 을 구현하는가.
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
      return name.equals("java/sql/Connection") ? 2 : 0;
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
        if (!want) return super.visitMethod(access, name, desc, signature, exceptions);
        final int kind = k;
        count[0]++;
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

  static boolean isRef(Type t) { return t.getSort() == Type.OBJECT || t.getSort() == Type.ARRAY; }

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

    // Object ctx = Hooks.enter(kind, this, a0, a1)
    mv.visitIntInsn(Opcodes.BIPUSH, kind);
    mv.visitVarInsn(Opcodes.ALOAD, 0);
    for (int i = 0; i < 2; i++) {
      if (i < args.length && isRef(args[i])) mv.visitVarInsn(Opcodes.ALOAD, at[i]); else mv.visitInsn(Opcodes.ACONST_NULL);
    }
    mv.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "enter", ENTER, false);
    mv.visitVarInsn(Opcodes.ASTORE, ctx);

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
