// 함수 흐름 · 로그 시험용 앱: A → B → C → D → E → D
import com.sun.net.httpserver.*;
import java.net.InetSocketAddress;
import java.util.concurrent.Executors;
import java.util.logging.*;

public class FlowDemo {
  static final Logger LOG = Logger.getLogger("shop");

  static class Steps {
    private final int base;
    Steps(int base) { this.base = base; }
    int getBase() { return base; }
    int a(int n) { return b(n) + 1; }
    int b(int n) { return c(n) + d(n) + e(n); }
    int c(int n) { int s = getBase(); for (int i = 0; i < n; i++) s += i; return s; }
    private int d(int n) { return c(n) - 1; }
    static int e(int n) { return new Steps(1).d(n) + 1; }
    long wide(long x, double y, Object o, int[] z) { long s = x; for (int v : z) s += (long) (y * v); if (o instanceof String) s += ((String) o).length(); return s; }
    int guarded(int n) { try { return risky(n); } catch (IllegalStateException e) { return c(n); } finally { c(1); } }
    int risky(int n) { if (n > 2) { c(1); throw new IllegalStateException("위험"); } return c(n); }
    int boom(int n) { LOG.info("주문을 시작합니다"); return deep(n); }
    int deep(int n) { c(n); throw new IllegalStateException("재고가 없습니다"); }
    synchronized int locked(int n) { return n == 0 ? c(1) : locked(n - 1); }
  }

  static void reply(HttpExchange x, int code, String body) throws java.io.IOException {
    byte[] b = body.getBytes("UTF-8");
    x.sendResponseHeaders(code, b.length);
    x.getResponseBody().write(b);
    x.close();
  }

  public static void main(String[] a) throws Exception {
    HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", Integer.parseInt(a[0])), 0);
    s.setExecutor(Executors.newCachedThreadPool());
    s.createContext("/", x -> {
      Steps t = new Steps(0);
      try {
        switch (x.getRequestURI().getPath()) {
          case "/flow": reply(x, 200, "" + t.a(4)); break;
          case "/mix": reply(x, 200, t.wide(1, 2.5, "abc", new int[] { 1, 2 }) + "," + t.guarded(5) + "," + t.guarded(1) + "," + t.locked(3)); break;
          case "/boom": reply(x, 200, "" + t.boom(2)); break;
          default: reply(x, 404, "none");
        }
      } catch (IllegalStateException e) {
        LOG.log(Level.SEVERE, "주문 실패", e);
        reply(x, 500, e.getMessage());
      }
    });
    s.start();
    System.out.println("READY");
  }
}
