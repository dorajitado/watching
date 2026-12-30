// 몰림 막기 시험용 앱 (JDK HttpServer): /slow 는 0.7초 걸리고, /peak 는 한꺼번에 가장 많이 처리한 수를 앱이 직접 세어 알려 준다.
import com.sun.net.httpserver.*;
import java.net.InetSocketAddress;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

public class BusyDemo {
  static final AtomicInteger now = new AtomicInteger(), peak = new AtomicInteger(), seen = new AtomicInteger();
  static void reply(HttpExchange x, int code, String body) throws java.io.IOException {
    byte[] b = body.getBytes("UTF-8");
    x.sendResponseHeaders(code, b.length);
    x.getResponseBody().write(b);
    x.close();
  }
  public static void main(String[] a) throws Exception {
    HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", Integer.parseInt(a[a.length - 1])), 200);
    s.setExecutor(Executors.newFixedThreadPool(50));
    s.createContext("/", x -> {
      String p = x.getRequestURI().getPath();
      if (p.equals("/peak")) { reply(x, 200, "{\"now\":" + now + ",\"peak\":" + peak + ",\"seen\":" + seen + "}"); return; }
      if (p.equals("/boom")) throw new IllegalStateException("x");
      if (!p.startsWith("/slow") && !p.startsWith("/pay")) { reply(x, 200, "ok"); return; }
      seen.incrementAndGet();
      int n = now.incrementAndGet();
      peak.accumulateAndGet(n, Math::max);
      try { Thread.sleep(700); } catch (InterruptedException e) { }
      now.decrementAndGet();
      reply(x, 200, "done");
    });
    s.start();
    System.out.println("READY");
  }
}
