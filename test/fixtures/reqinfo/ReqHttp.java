import com.sun.net.httpserver.*;
import java.net.*;

public class ReqHttp {
  public static void main(String[] a) throws Exception {
    HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", Integer.parseInt(a[0])), 0);
    s.createContext("/", x -> {
      byte[] b = x.getRequestBody().readAllBytes();
      x.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
      x.getResponseHeaders().set("Location", "/done?token=abc12345");
      x.sendResponseHeaders(201, b.length == 0 ? -1 : b.length);
      x.getResponseBody().write(b);
      x.close();
    });
    s.start();
    System.out.println("READY");
  }
}
