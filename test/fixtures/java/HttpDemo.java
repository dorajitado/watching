// Java 에이전트 테스트용 작은 서버: 밖으로 나가는 호출을 방식별로 하나씩 한다.
//   java -javaagent:watching-agent.jar -cp <컴파일한 폴더> HttpDemo <포트>
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.concurrent.Executors;

public class HttpDemo {
  static int port;
  static final HttpClient client = HttpClient.newHttpClient();

  static HttpRequest to(String path) { return HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path)).build(); }

  static void reply(HttpExchange x, int code, String body) throws Exception {
    byte[] b = body.getBytes("UTF-8");
    x.sendResponseHeaders(code, b.length);
    x.getResponseBody().write(b);
    x.close();
  }

  // 옛날부터 쓰는 HttpURLConnection
  static String url(String how) throws Exception {
    String path = how.equals("404") ? "/nowhere?token=secret-q" : how.equals("503") ? "/fail?token=secret-q" : how.equals("get") ? "/slow/12345" : "/echo";
    java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL("http://127.0.0.1:" + port + path).openConnection();
    if (how.equals("post")) {
      c.setRequestMethod("POST");
      c.setRequestProperty("X-App", "a2");
      c.setDoOutput(true);
      try (java.io.OutputStream o = c.getOutputStream()) { o.write("보냄".getBytes("UTF-8")); }
    } else if (how.equals("connect")) c.connect();
    try (java.io.InputStream in = c.getInputStream()) { return new String(in.readAllBytes(), "UTF-8"); } catch (java.io.IOException e) { return e.getClass().getSimpleName() + " " + c.getResponseCode(); }
  }

  public static void main(String[] a) throws Exception {
    port = Integer.parseInt(a[0]);
    HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
    s.setExecutor(Executors.newCachedThreadPool());
    // 불리는 쪽: 0.3초 걸리는 것과 실패하는 것
    s.createContext("/slow", x -> { try { Thread.sleep(300); reply(x, 200, "ok"); } catch (Exception e) { } });
    s.createContext("/fail", x -> { try { reply(x, 503, "no"); } catch (Exception e) { } });
    // 받은 것을 그대로 돌려준다: 방식 · 본문 · 애플리케이션이 넣은 머리글 · 추적 번호가 왔는지
    s.createContext("/echo", x -> { try {
      String body = new String(x.getRequestBody().readAllBytes(), "UTF-8");
      reply(x, 200, x.getRequestMethod() + "|" + body + "|" + x.getRequestHeaders().getFirst("X-App") + "|" + x.getRequestHeaders().get("Traceparent"));
    } catch (Exception e) { } });
    // 부르는 쪽
    s.createContext("/t/", x -> {
      String p = x.getRequestURI().getPath();
      try {
        String out;
        if (p.equals("/t/send")) out = "" + client.send(to("/slow/12345"), HttpResponse.BodyHandlers.ofString()).statusCode();
        else if (p.equals("/t/async")) out = "" + client.sendAsync(to("/slow/12345"), HttpResponse.BodyHandlers.ofString()).join().statusCode();
        else if (p.equals("/t/async-fail")) out = "" + client.sendAsync(to("/fail"), HttpResponse.BodyHandlers.ofString()).join().statusCode();
        else if (p.equals("/t/async-refused")) { try { client.sendAsync(HttpRequest.newBuilder(URI.create("http://127.0.0.1:1/x")).build(), HttpResponse.BodyHandlers.ofString()).join(); out = "?"; } catch (Exception e) { out = "refused"; } }
        else if (p.equals("/t/async-two")) { // 두 개를 한꺼번에 보내고 둘 다 기다린다
          var f1 = client.sendAsync(to("/slow/1"), HttpResponse.BodyHandlers.ofString());
          var f2 = client.sendAsync(to("/slow/2"), HttpResponse.BodyHandlers.ofString());
          out = f1.join().statusCode() + "," + f2.join().statusCode();
        }
        else if (p.equals("/t/jdk-post")) out = client.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/echo")).header("X-App", "a1").timeout(java.time.Duration.ofSeconds(5)).POST(HttpRequest.BodyPublishers.ofString("본문")).build(), HttpResponse.BodyHandlers.ofString()).body();
        else if (p.equals("/t/jdk-delete")) out = client.sendAsync(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/echo")).DELETE().build(), HttpResponse.BodyHandlers.ofString()).join().body();
        else if (p.equals("/t/jdk-own")) out = client.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/echo")).header("traceparent", "own-value").build(), HttpResponse.BodyHandlers.ofString()).body();
        else if (p.startsWith("/t/url-")) out = url(p.substring(7));
        else if (p.equals("/t/okhttp")) out = "" + new okhttp3.internal.connection.RealCall(new okhttp3.Request("GET", new okhttp3.HttpUrl("http", "127.0.0.1", port, "/slow/12345"))).execute().code();
        else out = "?";
        reply(x, 200, out);
      } catch (Exception e) {
        try { reply(x, 500, String.valueOf(e)); } catch (Exception e2) { }
      }
    });
    s.start();
    System.out.println("READY");
  }
}
