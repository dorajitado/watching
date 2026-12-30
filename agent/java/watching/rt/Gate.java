// 몰리는 요청 막기: 화면("몰림 막기")에서 정한 수보다 많은 요청이 한꺼번에 들어오면,
// 넘친 요청은 애플리케이션에 넘기지 않고 안내 화면으로 바로 답한다. (Node.js · Python 에이전트와 같은 규칙)
//   - 설정은 수집 서버가 전송 응답에 실어 보낸다. WATCHING_CONTROL=0 이면 받지 않는다
//   - 수집 서버와 5분 넘게 끊기면 스스로 푼다 (끄고 싶을 때 끌 수 없는 상태로 남지 않게)
package watching.rt;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

public final class Gate {
  private Gate() { }

  static final class Conf {
    long v;
    boolean on;
    int max, retry;
    String[] skip, paths;
    int[] limits;
    String page, stay, json;
    final AtomicInteger all = new AtomicInteger();
    AtomicInteger[] by;
  }

  // 들어간 요청이 나올 때 자리를 돌려주기 위한 표
  static final class Pass {
    final Conf c; final int rule;
    Pass(Conf c, int rule) { this.c = c; this.rule = rule; }
    void leave() { c.all.decrementAndGet(); if (rule >= 0) c.by[rule].decrementAndGet(); }
  }

  public static volatile boolean allow = true; // WATCHING_CONTROL=0 이면 false
  public static volatile long lost = 300000; // 수집 서버와 이만큼 끊기면 푼다 (ms)
  static volatile Conf conf;
  static volatile long lastOk = System.currentTimeMillis();
  static final Object BLOCKED = new Object();
  static final ConcurrentHashMap<String, AtomicLong> COUNT = new ConcurrentHashMap<String, AtomicLong>(); // 막은 기능 → 건수

  public static void ok() { lastOk = System.currentTimeMillis(); }
  public static long version() { Conf c = conf; return !allow ? -1 : c == null ? 0 : c.v; }

  static boolean hit(String pat, String path) { return pat.endsWith("*") ? path.startsWith(pat.substring(0, pat.length() - 1)) : pat.equals(path); }

  // 규칙과 맞춰 볼 주소들: 받은 그대로, 한글 등을 푼 것(%EC%A3%BC → 주), 그리고 각각에서 애플리케이션이 놓인 앞부분(/shop)을 뺀 것
  static String[] forms(String path, String prefix) {
    String plain = path;
    if (path.indexOf('%') >= 0) try { plain = java.net.URLDecoder.decode(path.replace("+", "%2B"), "UTF-8"); } catch (Throwable e) { }
    boolean cut = prefix != null && prefix.length() > 1 && path.startsWith(prefix + "/");
    if (!cut && plain.equals(path)) return new String[] { path };
    if (!cut) return new String[] { path, plain };
    return new String[] { path, plain, path.substring(prefix.length()), plain.startsWith(prefix + "/") ? plain.substring(prefix.length()) : plain };
  }
  static boolean hitAny(String pat, String[] paths) { for (String p : paths) if (hit(pat, p) || hit(pat, Hooks.route(p))) return true; return false; }

  // null: 제한 없음 · Pass: 들여보냄 · BLOCKED: 막음
  static Object enter(String method, String path, String prefix) {
    Conf c = conf;
    if (c == null || !c.on || System.currentTimeMillis() - lastOk > lost) return null;
    if (path == null || path.isEmpty()) path = "/";
    String[] fs = forms(path, prefix);
    for (String s : c.skip) if (hitAny(s, fs)) return null;
    String route = Hooks.route(path);
    int rule = -1;
    for (int i = 0; i < c.paths.length && rule < 0; i++) if (hitAny(c.paths[i], fs)) rule = i;
    // 먼저 자리를 잡고, 넘쳤으면 되돌린다 (여러 스레드가 동시에 들어와도 정한 수를 넘지 않는다)
    boolean over = c.all.incrementAndGet() > c.max && c.max > 0;
    if (rule >= 0 && c.by[rule].incrementAndGet() > c.limits[rule]) over = true;
    if (!over) return new Pass(c, rule);
    c.all.decrementAndGet();
    if (rule >= 0) c.by[rule].decrementAndGet();
    String name = method + " " + route;
    AtomicLong n = COUNT.get(name);
    if (n == null && COUNT.size() < 200) { AtomicLong old = COUNT.putIfAbsent(name, n = new AtomicLong()); if (old != null) n = old; }
    if (n != null) n.incrementAndGet();
    return BLOCKED;
  }

  // 막은 요청에 줄 답: { 형식, 본문, 몇 초 뒤에 다시 }
  static String[] reply(String method, String accept) {
    Conf c = conf;
    int retry = c == null || c.retry < 1 ? 5 : c.retry;
    String wait = String.valueOf(retry + ThreadLocalRandom.current().nextInt(retry)); // 모두가 같은 순간에 다시 오지 않게 흩어 놓는다
    boolean html = accept != null && accept.contains("text/html");
    String body = c == null ? "" : !html ? c.json : "GET".equals(method) || "HEAD".equals(method) ? c.page : c.stay;
    return new String[] { html ? "text/html; charset=utf-8" : "application/json; charset=utf-8", (body == null ? "" : body).replace("{{s}}", wait), wait };
  }

  static final class Headers { static final String BUSY = "x-watching-busy"; }

  // 서블릿 응답에 쓴다 (javax · jakarta 를 함께 다루려고 이름으로 부른다)
  static void answerServlet(Object resp, String[] r, boolean head) throws Exception {
    Class<?> i = Hooks.iface(resp.getClass(), ".servlet.http.HttpServletResponse");
    i.getMethod("setStatus", int.class).invoke(resp, 503);
    i.getMethod("setHeader", String.class, String.class).invoke(resp, "Retry-After", r[2]);
    i.getMethod("setHeader", String.class, String.class).invoke(resp, "Cache-Control", "no-store");
    i.getMethod("setHeader", String.class, String.class).invoke(resp, Headers.BUSY, "1");
    i.getMethod("setContentType", String.class).invoke(resp, r[0]);
    if (head) return;
    try {
      java.io.OutputStream o = (java.io.OutputStream) i.getMethod("getOutputStream").invoke(resp);
      o.write(r[1].getBytes(StandardCharsets.UTF_8));
      o.flush();
    } catch (java.lang.reflect.InvocationTargetException e) { // 앞의 필터가 이미 getWriter 를 불렀으면 그쪽으로만 쓸 수 있다
      java.io.Writer w = (java.io.Writer) i.getMethod("getWriter").invoke(resp);
      w.write(r[1]);
      w.flush();
    }
  }

  // JDK 내장 서버의 응답에 쓴다
  @SuppressWarnings("unchecked")
  static void answerExchange(Object ex, String[] r, boolean head) throws Exception {
    Class<?> c = ex.getClass();
    while (c != null && !c.getName().equals("com.sun.net.httpserver.HttpExchange")) c = c.getSuperclass();
    Map<String, List<String>> h = (Map<String, List<String>>) c.getMethod("getResponseHeaders").invoke(ex);
    h.put("Content-type", java.util.Collections.singletonList(r[0]));
    h.put("Retry-after", java.util.Collections.singletonList(r[2]));
    h.put("Cache-control", java.util.Collections.singletonList("no-store"));
    h.put("X-watching-busy", java.util.Collections.singletonList("1"));
    byte[] b = r[1].getBytes(StandardCharsets.UTF_8);
    // 보내던 본문을 읽어서 버린다. 읽지 않고 닫으면 보내는 쪽은 답을 받지 못하고 연결 오류로 본다 (10MB · 3초까지만)
    java.io.InputStream in = (java.io.InputStream) c.getMethod("getRequestBody").invoke(ex);
    byte[] sink = new byte[16384];
    long end = System.currentTimeMillis() + 3000;
    for (long left = 10L << 20; left > 0 && System.currentTimeMillis() < end; ) { int k = in.read(sink); if (k < 0) break; left -= k; }
    c.getMethod("sendResponseHeaders", int.class, long.class).invoke(ex, 503, head ? -1L : (long) b.length);
    if (!head) ((java.io.OutputStream) c.getMethod("getResponseBody").invoke(ex)).write(b);
    c.getMethod("close").invoke(ex);
  }

  // ---------- 수집 서버와 주고받기 ----------
  // 막은 건수를 JSON 으로 꺼낸다 ({"GET /orders":12}). 없으면 null. 보내지 못했으면 giveBack 으로 돌려놓는다
  public static Map<String, Long> take() {
    Map<String, Long> out = new LinkedHashMap<String, Long>();
    for (Map.Entry<String, AtomicLong> e : COUNT.entrySet()) { long n = e.getValue().getAndSet(0); if (n > 0) out.put(e.getKey(), n); }
    return out;
  }
  public static void giveBack(Map<String, Long> m) {
    for (Map.Entry<String, Long> e : m.entrySet()) { AtomicLong n = COUNT.get(e.getKey()); if (n != null) n.addAndGet(e.getValue()); }
  }

  // 수집 서버의 응답에서 설정을 받아 적용하고, 짝 수집 서버의 주소 목록을 돌려준다 (없으면 빈 목록)
  public static List<String> learn(String back) {
    List<String> peers = new ArrayList<String>();
    if (back == null || (!back.contains("\"ctl\"") && !back.contains("\"peers\""))) return peers;
    Object root = new Json(back).value();
    if (!(root instanceof Map)) return peers;
    Object p = ((Map<?, ?>) root).get("peers");
    if (p instanceof List) for (Object o : (List<?>) p) if (o instanceof String) peers.add((String) o);
    Object c = ((Map<?, ?>) root).get("ctl");
    if (allow && c instanceof Map) apply((Map<?, ?>) c);
    return peers;
  }

  // 대기 서버의 답({"error":"standby","active":주소})에서 주 서버의 주소를 꺼낸다
  public static String active(String back) {
    if (!back.contains("\"active\"")) return null;
    Object root = new Json(back).value();
    Object a = root instanceof Map ? ((Map<?, ?>) root).get("active") : null;
    return a instanceof String ? (String) a : null;
  }

  static int num(Object o, int def) { return o instanceof Number ? ((Number) o).intValue() : def; }
  static String str(Object o) { return o instanceof String ? (String) o : ""; }
  static void apply(Map<?, ?> m) {
    Conf c = new Conf();
    c.v = m.get("v") instanceof Number ? ((Number) m.get("v")).longValue() : 0;
    c.on = Boolean.TRUE.equals(m.get("on"));
    c.max = num(m.get("max"), 0);
    c.retry = num(m.get("retry"), 5);
    c.page = str(m.get("page")); c.stay = str(m.get("stay")); c.json = str(m.get("json"));
    List<String> skip = new ArrayList<String>(), paths = new ArrayList<String>();
    List<Integer> lim = new ArrayList<Integer>();
    if (m.get("skip") instanceof List) for (Object o : (List<?>) m.get("skip")) if (o instanceof String) skip.add((String) o);
    if (m.get("rules") instanceof List) for (Object o : (List<?>) m.get("rules")) if (o instanceof Map) {
      String path = str(((Map<?, ?>) o).get("path"));
      int max = num(((Map<?, ?>) o).get("max"), 0);
      if (!path.isEmpty() && max > 0) { paths.add(path); lim.add(max); }
    }
    c.skip = skip.toArray(new String[0]);
    c.paths = paths.toArray(new String[0]);
    c.limits = new int[lim.size()];
    c.by = new AtomicInteger[lim.size()];
    for (int i = 0; i < lim.size(); i++) { c.limits[i] = lim.get(i); c.by[i] = new AtomicInteger(); }
    conf = c;
  }

  // 작은 JSON 읽기 (수집 서버의 응답만 읽는다)
  static final class Json {
    final String s; int i;
    Json(String s) { this.s = s; }
    void ws() { while (i < s.length() && s.charAt(i) <= ' ') i++; }
    Object value() {
      ws();
      char c = s.charAt(i);
      if (c == '{') {
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        i++; ws();
        if (s.charAt(i) == '}') { i++; return m; }
        while (true) { ws(); String k = string(); ws(); i++; m.put(k, value()); ws(); if (s.charAt(i++) == '}') return m; }
      }
      if (c == '[') {
        List<Object> l = new ArrayList<Object>();
        i++; ws();
        if (s.charAt(i) == ']') { i++; return l; }
        while (true) { l.add(value()); ws(); if (s.charAt(i++) == ']') return l; }
      }
      if (c == '"') return string();
      int from = i;
      while (i < s.length() && ",]}".indexOf(s.charAt(i)) < 0) i++;
      String w = s.substring(from, i).trim();
      return w.equals("true") ? Boolean.TRUE : w.equals("false") ? Boolean.FALSE : w.equals("null") ? null : (Object) Double.valueOf(w);
    }
    String string() {
      StringBuilder b = new StringBuilder();
      i++;
      while (true) {
        char c = s.charAt(i++);
        if (c == '"') return b.toString();
        if (c != '\\') { b.append(c); continue; }
        c = s.charAt(i++);
        switch (c) {
          case 'n': b.append('\n'); break;
          case 'r': b.append('\r'); break;
          case 't': b.append('\t'); break;
          case 'b': b.append('\b'); break;
          case 'f': b.append('\f'); break;
          case 'u': b.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; break;
          default: b.append(c);
        }
      }
    }
  }
}
