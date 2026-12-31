package okhttp3.internal.connection;
import okhttp3.*;
// 실제 OkHttp 처럼 소켓으로 직접 보낸다 (JDK 의 HTTP 클라이언트를 거치지 않는다)
public final class RealCall implements Call {
  final Request req;
  public RealCall(Request req) { this.req = req; }
  @Override public Request request() { return req; }
  @Override public Response execute() throws java.io.IOException {
    HttpUrl u = req.url();
    try (java.net.Socket s = new java.net.Socket(u.host(), u.port())) {
      s.getOutputStream().write((req.method() + " " + u.encodedPath() + " HTTP/1.0\r\nHost: " + u.host() + "\r\n\r\n").getBytes("UTF-8"));
      String line = new java.io.BufferedReader(new java.io.InputStreamReader(s.getInputStream(), "UTF-8")).readLine();
      return new Response(Integer.parseInt(line.split(" ")[1]));
    }
  }
}
