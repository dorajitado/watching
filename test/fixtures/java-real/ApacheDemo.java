// 실제 Apache HttpClient 4.x 와 5.x 로 밖을 부르는 작은 서버. Java 에이전트가 두 판 모두 기록하는지 본다.
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.util.concurrent.Executors;

public class ApacheDemo {
  static int port;
  static final org.apache.http.impl.client.CloseableHttpClient c4 = org.apache.http.impl.client.HttpClients.createDefault();
  static final org.apache.hc.client5.http.impl.classic.CloseableHttpClient c5 = org.apache.hc.client5.http.impl.classic.HttpClients.createDefault();
  static String url(String path) { return "http://127.0.0.1:" + port + path; }
  static void reply(HttpExchange x, int code, String body) throws Exception { byte[] b = body.getBytes("UTF-8"); x.sendResponseHeaders(code, b.length); x.getResponseBody().write(b); x.close(); }
  public static void main(String[] a) throws Exception {
    port = Integer.parseInt(a[0]);
    HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
    s.setExecutor(Executors.newCachedThreadPool());
    s.createContext("/slow", x -> { try { Thread.sleep(300); reply(x, 200, "ok"); } catch (Exception e) { } });
    s.createContext("/fail", x -> { try { reply(x, 503, "no"); } catch (Exception e) { } });
    s.createContext("/t/", x -> {
      String p = x.getRequestURI().getPath();
      try {
        String out;
        if (p.equals("/t/a4")) { try (org.apache.http.client.methods.CloseableHttpResponse r = c4.execute(new org.apache.http.client.methods.HttpGet(url("/slow/12345?q=secret")))) { out = "" + r.getStatusLine().getStatusCode(); } }
        else if (p.equals("/t/a4-fail")) { try (org.apache.http.client.methods.CloseableHttpResponse r = c4.execute(new org.apache.http.client.methods.HttpPost(url("/fail")))) { out = "" + r.getStatusLine().getStatusCode(); } }
        else if (p.equals("/t/a4-refused")) { try { c4.execute(new org.apache.http.client.methods.HttpGet("http://127.0.0.1:1/x")).close(); out = "?"; } catch (java.io.IOException e) { out = "refused"; } }
        else if (p.equals("/t/a4-reuse")) {
          org.apache.http.client.methods.HttpGet g = new org.apache.http.client.methods.HttpGet(url("/slow/1"));
          out = "";
          for (int i = 0; i < 2; i++) try (org.apache.http.client.methods.CloseableHttpResponse r = c4.execute(g)) { out += r.getStatusLine().getStatusCode() + ","; org.apache.http.util.EntityUtils.consume(r.getEntity()); }
          out += g.containsHeader("traceparent") ? "left" : "clean";
        }
        else if (p.equals("/t/a5-reuse")) {
          org.apache.hc.client5.http.classic.methods.HttpGet g = new org.apache.hc.client5.http.classic.methods.HttpGet(url("/slow/1"));
          out = "";
          for (int i = 0; i < 2; i++) out += c5.execute(g, r -> r.getCode()) + ",";
          out += g.containsHeader("traceparent") ? "left" : "clean";
        }
        // 5.x 의 권장 방식: 응답 처리기를 넘긴다
        else if (p.equals("/t/a5")) out = "" + c5.execute(new org.apache.hc.client5.http.classic.methods.HttpGet(url("/slow/12345?q=secret")), r -> r.getCode());
        else if (p.equals("/t/a5-fail")) out = "" + c5.execute(new org.apache.hc.client5.http.classic.methods.HttpPost(url("/fail")), r -> r.getCode());
        else if (p.equals("/t/a5-refused")) { try { c5.execute(new org.apache.hc.client5.http.classic.methods.HttpGet("http://127.0.0.1:1/x"), r -> r.getCode()); out = "?"; } catch (java.io.IOException e) { out = "refused"; } }
        else out = "?";
        reply(x, 200, out);
      } catch (Exception e) { try { reply(x, 500, String.valueOf(e)); } catch (Exception e2) { } }
    });
    s.start();
    System.out.println("READY");
  }
}
