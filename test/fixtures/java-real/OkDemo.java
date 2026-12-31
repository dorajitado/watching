// 실제 OkHttp(3.x · 4.x 공통 API)로 밖을 부르는 작은 서버. Java 에이전트가 execute · enqueue 를 기록하는지 본다.
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.util.concurrent.*;
import okhttp3.*;

public class OkDemo {
  static int port;
  static final OkHttpClient client = new OkHttpClient();
  static Request to(String path) { return new Request.Builder().url("http://127.0.0.1:" + port + path).build(); }
  static void reply(HttpExchange x, int code, String body) throws Exception { byte[] b = body.getBytes("UTF-8"); x.sendResponseHeaders(code, b.length); x.getResponseBody().write(b); x.close(); }
  // enqueue 로 보내고 응답(또는 실패)이 올 때까지 기다린다
  static String enqueue(Request r) throws Exception {
    final CompletableFuture<String> f = new CompletableFuture<>();
    client.newCall(r).enqueue(new Callback() {
      @Override public void onFailure(Call c, java.io.IOException e) { f.complete("failed"); }
      @Override public void onResponse(Call c, Response resp) { int code = resp.code(); resp.close(); f.complete("" + code); }
    });
    return f.get(10, TimeUnit.SECONDS);
  }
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
        if (p.equals("/t/execute")) { try (Response r = client.newCall(to("/slow/12345")).execute()) { out = "" + r.code(); } }
        else if (p.equals("/t/enqueue")) out = enqueue(to("/slow/12345"));
        else if (p.equals("/t/enqueue-fail")) out = enqueue(to("/fail"));
        else if (p.equals("/t/enqueue-refused")) out = enqueue(new Request.Builder().url("http://127.0.0.1:1/x").build());
        else if (p.equals("/t/enqueue-two")) {
          final CompletableFuture<String> f1 = new CompletableFuture<>(), f2 = new CompletableFuture<>();
          for (final CompletableFuture<String> f : java.util.Arrays.asList(f1, f2))
            client.newCall(to(f == f1 ? "/slow/1" : "/slow/2")).enqueue(new Callback() {
              @Override public void onFailure(Call c, java.io.IOException e) { f.complete("failed"); }
              @Override public void onResponse(Call c, Response resp) { f.complete("" + resp.code()); resp.close(); }
            });
          out = f1.get(10, TimeUnit.SECONDS) + "," + f2.get(10, TimeUnit.SECONDS);
        }
        else out = "?";
        reply(x, 200, out);
      } catch (Exception e) { try { reply(x, 500, String.valueOf(e)); } catch (Exception e2) { } }
    });
    s.start();
    System.out.println("READY");
  }
}
