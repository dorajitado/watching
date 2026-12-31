package watching.rt;

import java.lang.reflect.Method;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * 요청 정보: 들어온 요청의 실제 주소 · 넘어온 값 · 헤더 · 응답 코드.
 * 비밀번호 · 토큰 · 쿠키처럼 남기면 안 되는 값은 여기서 가린 뒤에 보낸다 (규칙은 Node.js 에이전트의 reqinfo.js 와 같다).
 * 요청을 처리하는 스레드에서는 글자를 집어 두기만 하고, 가리는 일은 보내는 스레드(json)에서 한다.
 *
 *   WATCHING_HTTP_DETAIL=0   남기지 않는다
 *   WATCHING_HTTP_BODY=1     폼으로 보낸 값도 남긴다 (기본은 끔)
 *   WATCHING_HTTP_MASK=a,b   더 가릴 값의 이름
 */
public final class ReqInfo {
  public static volatile boolean on = true, body = false;
  public static volatile String[] more = {};

  static final String MASK = "***";
  static final String[] KEEP = { "host", "user-agent", "referer", "origin", "content-type", "content-length", "accept", "accept-language", "accept-encoding",
    "x-requested-with", "x-request-id", "x-correlation-id", "x-forwarded-proto", "x-forwarded-host", "if-none-match", "range", "cache-control" };
  static final String[] HIDE = { "authorization", "cookie", "x-api-key" };

  static final Pattern SECRET = Pattern.compile("(?<!com|by|tres|sur)pass$|passphrase|passcode|pw$|pwd|passwd|password|secret|token|credential|authoriz|^auth$|authkey|api-?key|access-?key|private-?key|signature|^sig$|session|^sid$|cookie|csrf|xsrf|jwt|bearer|otp|^pin$|pincode|cvc|cvv|card-?(?:no|num)|account-?(?:no|num)|ssn|jumin|resident|주민|비밀번호|비번|카드번호|계좌", Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
  static final Pattern PERSON = Pattern.compile("e-?mail|phone|mobile|^tel$|birth|이메일|전화|휴대폰|생년월일", Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
  static final Pattern[] SHAPES = {
    Pattern.compile("eyJ[\\w-]{8,}\\.[\\w-]{8,}(?:\\.[\\w-]*)?"),
    Pattern.compile("[\\w.+-]{1,64}(?:@|%40)[\\w-]{1,63}(?:\\.[\\w-]{2,63}){1,4}"),
    Pattern.compile("(?<!\\d)\\d{6}-[1-8]\\d{6}(?!\\d)"),
    Pattern.compile("(?<!\\d)(?:\\d{4}[- ]){3}\\d{3,4}(?!\\d)|(?<!\\d)\\d{15,16}(?!\\d)"),
    Pattern.compile("(?<!\\d)01[016789][- ]?\\d{3,4}[- ]?\\d{4}(?!\\d)"),
  };
  static final Pattern LOGIN = Pattern.compile("^([a-zA-Z][a-zA-Z0-9+.-]*://)[^/?#@]*@");

  static boolean secret(String k) {
    if (k.isEmpty()) return false;
    String flat = k.replaceAll("[_.\\[\\]]", "-");
    if (SECRET.matcher(flat).find() || SECRET.matcher(flat.replace("-", "")).find() || PERSON.matcher(flat).find()) return true;
    for (String m : more) if (m.equalsIgnoreCase(k)) return true;
    return false;
  }
  // 가릴 모양이 하나라도 들어 있을 수 있는 글인가 (대부분은 아니므로 먼저 한 번만 본다)
  private static final Pattern MAYBE = Pattern.compile("eyJ|@|%40|[0-9]{6}|[0-9]{4}[- ][0-9]{4}|01[0-9][- ]?[0-9]");
  public static String maskText(String s) {
    if (s.length() > 8000) s = s.substring(0, 8000);
    if (!MAYBE.matcher(s).find()) return s;
    for (Pattern p : SHAPES) s = p.matcher(s).replaceAll("***");
    return s;
  }
  static String plain(String s) { try { return java.net.URLDecoder.decode(s, "UTF-8"); } catch (Throwable e) { return s; } }
  static String maskPath(String p) {
    String[] s = p.split("/", -1);
    StringBuilder o = new StringBuilder(p.length());
    for (int i = 0; i < s.length; i++) {
      if (i > 0) o.append('/');
      boolean hide = i > 0 && after(s[i - 1], s[i]);
      o.append(hide ? MASK : s[i]);
    }
    return o.toString();
  }
  // 비밀을 뜻하는 칸 바로 뒤에 오는, 숫자가 섞인 긴 글인가 (/reset-password/8f3a99bc)
  static boolean after(String prev, String s) { return s.length() >= 8 && hasDigit(s) && secret(prev); }
  static boolean hasDigit(String s) { for (int i = 0; i < s.length(); i++) if (s.charAt(i) >= '0' && s.charAt(i) <= '9') return true; return false; }
  static String maskQuery(String q) {
    String[] all = q.split("&", -1);
    StringBuilder o = new StringBuilder(q.length());
    for (int i = 0; i < all.length && i < 100; i++) {
      if (i > 0) o.append('&');
      int eq = all[i].indexOf('=');
      if (eq < 0) { o.append(maskText(all[i])); continue; }
      String k = all[i].substring(0, eq);
      o.append(k).append('=').append(secret(plain(k)) ? MASK : maskText(all[i].substring(eq + 1)));
    }
    return o.toString();
  }
  public static String maskUrl(String s) {
    if (s == null) return "";
    if (s.length() > 8000) s = s.substring(0, 8000);
    int h = s.indexOf('#');
    if (h >= 0) s = s.substring(0, h);
    s = LOGIN.matcher(s).replaceFirst("$1");
    int q = s.indexOf('?');
    String r = q < 0 ? maskText(maskPath(s)) : maskText(maskPath(s.substring(0, q))) + "?" + maskQuery(s.substring(q + 1));
    return r.length() > 2000 ? r.substring(0, 2000) : r;
  }

  // ---------- 요청 하나 ----------
  String method, path, query, rt, to;
  String[] h;
  int status;
  long rl = -1;
  Map<String, String[]> params;

  // 서블릿 요청 · 응답에서 쓰는 메서드 (javax 와 jakarta 를 함께 다룬다). 없으면 null
  static final ClassValue<Method[]> REQ = new ClassValue<Method[]>() {
    @Override protected Method[] computeValue(Class<?> c) {
      Class<?> i = Hooks.iface(c, ".servlet.http.HttpServletRequest");
      return i == null ? new Method[2] : new Method[] { Hooks.maybe(i, "getQueryString"), Hooks.maybe(i, "getHeader", String.class), Hooks.maybe(i, "getParameterMap") };
    }
  };
  static final ClassValue<Method[]> RESP = new ClassValue<Method[]>() {
    @Override protected Method[] computeValue(Class<?> c) {
      Class<?> i = Hooks.iface(c, ".servlet.http.HttpServletResponse");
      return i == null ? new Method[2] : new Method[] { Hooks.maybe(i, "getContentType"), Hooks.maybe(i, "getHeader", String.class) };
    }
  };

  // 요청이 들어왔을 때. 요청 객체는 끝나면 다음 요청에 다시 쓰이므로 필요한 글자를 지금 집어 둔다
  static ReqInfo begin(int kind, Object req, Object ex, String method, String path) {
    if (!on) return null;
    try {
      ReqInfo r = new ReqInfo();
      r.method = method;
      r.path = path;
      r.h = new String[KEEP.length + HIDE.length];
      if (kind == Hooks.SERVLET) {
        Method[] m = REQ.get(req.getClass());
        if (m[0] != null) r.query = (String) m[0].invoke(req);
        if (m[1] != null) for (int i = 0; i < r.h.length; i++) r.h[i] = (String) m[1].invoke(req, name(i));
      } else {
        Method[] m = Hooks.exchangeMethods(ex);
        java.net.URI u = (java.net.URI) m[1].invoke(ex);
        r.query = u == null ? null : u.getRawQuery();
        Object all = m[2].invoke(ex);
        for (int i = 0; i < r.h.length; i++) { String n = name(i); r.h[i] = Hooks.header(all, Character.toUpperCase(n.charAt(0)) + n.substring(1)); }
      }
      return r;
    } catch (Throwable e) { return null; }
  }
  static String name(int i) { return i < KEEP.length ? KEEP[i] : HIDE[i - KEEP.length]; }

  // 답을 마쳤을 때
  @SuppressWarnings("unchecked")
  void end(int kind, Object req, Object resp, int status) {
    this.status = status;
    try {
      String len;
      if (kind == Hooks.SERVLET) {
        Method[] m = resp == null ? null : RESP.get(resp.getClass());
        if (m == null || m[1] == null) return;
        rt = m[0] == null ? null : (String) m[0].invoke(resp);
        to = (String) m[1].invoke(resp, "Location");
        len = (String) m[1].invoke(resp, "Content-Length");
        if (body && req != null && h[4] != null && h[4].toLowerCase().contains("x-www-form-urlencoded")) {
          Method p = REQ.get(req.getClass())[2];
          if (p != null) params = new java.util.LinkedHashMap<String, String[]>((Map<String, String[]>) p.invoke(req));
        }
      } else {
        Object all = Hooks.exchangeMethods(resp)[5].invoke(resp);
        rt = Hooks.header(all, "Content-type");
        to = Hooks.header(all, "Location");
        len = Hooks.header(all, "Content-length");
      }
      if (len != null) rl = Long.parseLong(len.trim());
    } catch (Throwable e) { }
  }

  // 보내는 스레드에서: 가려서 글로 만든다
  void json(StringBuilder o) {
    o.append("{\"m\":").append(Hooks.q(Hooks.cut(method == null ? "?" : method, 16))).append(",\"url\":").append(Hooks.q(maskUrl(query == null ? path : path + "?" + query)));
    if (status > 0) o.append(",\"st\":").append(status);
    if (rt != null) o.append(",\"rt\":").append(Hooks.q(Hooks.cut(rt, 120)));
    if (rl >= 0) o.append(",\"rl\":").append(rl);
    if (to != null) o.append(",\"to\":").append(Hooks.q(maskUrl(to)));
    if (params != null) {
      StringBuilder b = new StringBuilder();
      for (Map.Entry<String, String[]> e : params.entrySet()) {
        if (e.getValue() == null || inQuery(e.getKey())) continue; // 주소에 적힌 값은 이미 위에 있다
        for (String v : e.getValue()) { if (b.length() > 4000) break; if (b.length() > 0) b.append('&'); b.append(enc(e.getKey())).append('=').append(secret(e.getKey()) ? MASK : enc(maskText(v == null ? "" : v))); }
      }
      if (b.length() > 0) o.append(",\"body\":").append(Hooks.q(Hooks.cut(b.toString(), 4000)));
    } else if (body && h[4] != null && h[5] != null && !"0".equals(h[5].trim())) {
      // JSON 같은 본문은 애플리케이션이 한 번만 읽을 수 있다. 끼어들지 않고, 왜 비었는지만 알린다
      o.append(",\"body\":").append(Hooks.q("(" + Hooks.cut(h[5].trim(), 20) + "바이트 · " + Hooks.cut(maskText(h[4].split(";")[0].trim()), 60) + " · Java 에이전트는 폼으로 보낸 값만 남깁니다)"));
    }
    o.append(",\"h\":{");
    boolean first = true;
    for (int i = 0; i < h.length; i++) {
      if (h[i] == null || h[i].isEmpty()) continue;
      String v = i >= KEEP.length ? MASK : i == 2 || i == 3 ? maskUrl(h[i]) : maskText(h[i]);
      if (!first) o.append(',');
      first = false;
      o.append(Hooks.q(name(i))).append(':').append(Hooks.q(Hooks.cut(v, 500)));
    }
    o.append("}}");
  }
  static String enc(String s) { return MASK.equals(s) ? s : s.replace("%", "%25").replace("&", "%26").replace("=", "%3D").replace("+", "%2B"); }
  boolean inQuery(String k) {
    if (query == null) return false;
    for (String kv : query.split("&")) { int i = kv.indexOf('='); if (plain(i < 0 ? kv : kv.substring(0, i)).equals(k)) return true; }
    return false;
  }
}
