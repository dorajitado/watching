// 애플리케이션이 화면(System.out · System.err)에 찍는 로그를 그대로 두면서 수집 서버로도 보낸다.
// Logback · Log4j2 · java.util.logging 의 콘솔 출력이 모두 여기를 지난다. 요청을 처리하다 찍은 줄에는 그 요청 번호가 붙는다.
//  - 켠 순간부터의 줄만, 최대 2,000줄까지 모아 1초마다 보낸다. 쏟아지면 넘치는 줄은 버린다 (애플리케이션 메모리를 지킨다).
//  - WATCHING_LOGS=0 이면 아무것도 하지 않는다.
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.nio.charset.Charset;
import java.util.ArrayDeque;
import java.util.regex.*;
import watching.rt.Hooks;

final class WatchingLogs {
  private WatchingLogs() { }
  static final int MAX = 2000, MAX_CHARS = 4000, PER_POST = 500;

  static final class Line { long t; String lv, tx; StringBuilder msg; boolean header; }
  static final ArrayDeque<Line> Q = new ArrayDeque<Line>();
  static long lost;

  static final Pattern ANSI = Pattern.compile("\u001b\\[[0-9;?]*[a-zA-Z]");
  // 예외 스택처럼 앞줄에 이어지는 줄
  static final Pattern MORE = Pattern.compile("^(\\s+\\S|Caused by:|\\.\\.\\. \\d+ more|Suppressed:|[\\w$]+(\\.[\\w$]+)+(Exception|Error|Throwable)(:|$)|[}\\])])");
  static final Pattern LEVEL = Pattern.compile("(?<![A-Za-z가-힣])(ERROR|FATAL|SEVERE|WARNING|WARN|INFO|CONFIG|NOTICE|DEBUG|TRACE|FINEST|FINER|FINE|심각|경고|정보|구성)(?![A-Za-z가-힣])");
  // java.util.logging 의 기본 모양은 두 줄이다: 시각 · 클래스 줄 다음에 "정보: 내용"
  static final Pattern JUL = Pattern.compile("^(SEVERE|WARNING|INFO|CONFIG|FINEST|FINER|FINE|심각|경고|정보|구성|미세|상세): ");
  static final Pattern BAD = Pattern.compile("^(Exception in thread|[\\w.$]+(Exception|Error)(:|$))");

  static String level(String m, boolean err) {
    Matcher x = LEVEL.matcher(m.length() > 200 ? m.substring(0, 200) : m);
    if (x.find()) {
      String v = x.group(1);
      if (v.equals("ERROR") || v.equals("FATAL") || v.equals("SEVERE") || v.equals("심각")) return "error";
      if (v.startsWith("WARN") || v.equals("경고")) return "warn";
      if (v.equals("DEBUG") || v.equals("TRACE") || v.startsWith("FINE")) return "debug";
      return "info";
    }
    return err && BAD.matcher(m).find() ? "error" : "info";
  }

  static void line(String raw, boolean err) {
    String m = raw.indexOf('\u001b') >= 0 ? ANSI.matcher(raw).replaceAll("") : raw;
    int end = m.length();
    while (end > 0 && m.charAt(end - 1) <= ' ') end--;
    if (end == 0) return;
    m = m.substring(0, end);
    if (m.startsWith("[watching]")) return;
    long now = System.currentTimeMillis();
    synchronized (Q) {
      Line last = Q.peekLast();
      if (last != null && now - last.t < 1000) {
        boolean jul = last.header && JUL.matcher(m).find();
        if (jul || MORE.matcher(m).find()) {
          last.header = false;
          if (last.msg.length() < MAX_CHARS) last.msg.append('\n').append(m, 0, Math.min(m.length(), MAX_CHARS));
          if (jul) last.lv = level(m, err);
          return;
        }
      }
      if (Q.size() >= MAX) { lost++; return; }
      Line l = new Line();
      l.t = now;
      l.lv = level(m, err);
      l.tx = Hooks.txId();
      l.msg = new StringBuilder(m.length() > MAX_CHARS ? m.substring(0, MAX_CHARS) : m);
      l.header = err && !LEVEL.matcher(m).find();
      Q.addLast(l);
      if ("error".equals(l.lv)) Hooks.logError(m);
    }
  }

  // ,"logs":[…] 를 붙인다. 방금 들어온 줄은 스택이 이어질 수 있어 다음 차례로 미룬다. 실은 줄 수를 돌려준다.
  static int drain(StringBuilder s) {
    int n = 0;
    synchronized (Q) {
      long until = System.currentTimeMillis() - 200;
      while (n < PER_POST && !Q.isEmpty() && Q.peekFirst().t <= until) {
        Line l = Q.pollFirst();
        s.append(n++ == 0 ? ",\"logs\":[" : ",").append("{\"t\":").append(l.t).append(",\"lv\":\"").append(l.lv).append("\",\"msg\":").append(Hooks.q(l.msg.toString()));
        if (l.tx != null) s.append(",\"tx\":\"").append(l.tx).append('"');
        s.append('}');
      }
    }
    if (n > 0) s.append(']');
    return n;
  }

  // 원래의 출력으로 그대로 보내면서 한 줄씩 떼어 본다
  static final class Tee extends PrintStream {
    private final PrintStream to;
    private final Charset cs;
    private final boolean err;
    private final ByteArrayOutputStream buf = new ByteArrayOutputStream(256);

    Tee(PrintStream to, Charset cs, boolean err) throws java.io.UnsupportedEncodingException {
      super(to, true, cs.name());
      this.to = to;
      this.cs = cs;
      this.err = err;
    }
    @Override public void write(int b) { to.write(b); byte[] one = { (byte) b }; look(one, 0, 1); }
    @Override public void write(byte[] b, int off, int len) { to.write(b, off, len); look(b, off, len); }
    @Override public void flush() { to.flush(); }
    @Override public void close() { to.close(); }
    @Override public boolean checkError() { return to.checkError(); }

    private void look(byte[] b, int off, int len) {
      try {
        String[] done = null;
        int n = 0;
        synchronized (buf) {
          int from = off, end = off + len;
          for (int i = off; i < end; i++) {
            if (b[i] != '\n') continue;
            if (buf.size() < MAX_CHARS * 3) buf.write(b, from, i - from);
            if (done == null) done = new String[4];
            if (n == done.length) done = java.util.Arrays.copyOf(done, n * 2);
            done[n++] = new String(buf.toByteArray(), cs);
            buf.reset();
            from = i + 1;
          }
          if (from < end && buf.size() < MAX_CHARS * 3) buf.write(b, from, end - from);
        }
        for (int i = 0; i < n; i++) line(done[i], err);
      } catch (Throwable e) { /* 로그 수집 때문에 애플리케이션이 멈추면 안 된다 */ }
    }
  }

  static Charset charset(PrintStream p, String prop) {
    try { return (Charset) PrintStream.class.getMethod("charset").invoke(p); } catch (Throwable e) { /* Java 17 까지는 없다 */ }
    try { String v = System.getProperty("sun." + prop + ".encoding"); if (v != null) return Charset.forName(v); } catch (Throwable e) { /* 모르는 이름 */ }
    return Charset.defaultCharset();
  }

  static void install() {
    try {
      System.setOut(new Tee(System.out, charset(System.out, "stdout"), false));
      System.setErr(new Tee(System.err, charset(System.err, "stderr"), true));
    } catch (Throwable e) { /* 못 바꾸면 로그만 보내지 않는다 */ }
  }
}
