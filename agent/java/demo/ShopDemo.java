// Java 에이전트의 요청 · SQL 추적을 시험하는 작은 웹 애플리케이션.
// JDK 에 들어 있는 HTTP 서버와 JDBC 만 쓴다 (추적을 위한 코드는 한 줄도 없다).
//
//   java -javaagent:../watching-agent.jar -cp <postgresql 드라이버 jar> ShopDemo.java
//
// 환경 변수: DEMO_DB (jdbc:postgresql://호스트:5432/DB이름), DEMO_USER, DEMO_PASS, DEMO_PORT (기본 8080)
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Executors;

public class ShopDemo {
  static final int POOL = 8;
  static final ArrayBlockingQueue<Connection> pool = new ArrayBlockingQueue<>(POOL);
  static int port;
  static final HttpClient client = HttpClient.newHttpClient();

  interface Work { String run(Connection c, String path, String query) throws Exception; }

  public static void main(String[] a) throws Exception {
    System.setProperty("sun.net.httpserver.nodelay", "true"); // 응답을 조각내 보낼 때 생기는 40ms 지연을 없앤다 (성능 비교가 그 지연에 묻히지 않게)
    String db = System.getenv().getOrDefault("DEMO_DB", "jdbc:postgresql://db:5432/shop");
    for (int i = 0; i < POOL; i++) pool.add(DriverManager.getConnection(db, System.getenv("DEMO_USER"), System.getenv("DEMO_PASS")));
    port = Integer.parseInt(System.getenv().getOrDefault("DEMO_PORT", "8080"));
    HttpServer server = HttpServer.create(new InetSocketAddress(port), 200);
    server.setExecutor(Executors.newFixedThreadPool(16));

    server.createContext("/ping", ex -> send(ex, 200, "pong"));

    // 정상 요청: SQL 두 번 (일반 Statement)
    route(server, "/orders/", (c, path, q) -> {
      String id = path.substring(path.lastIndexOf('/') + 1);
      StringBuilder out = new StringBuilder("order " + id + ":");
      try (Statement st = c.createStatement()) {
        try (ResultSet rs = st.executeQuery("SELECT 7 * 6 AS answer, 'paid' AS state")) { rs.next(); out.append(' ').append(rs.getInt(1)).append(' ').append(rs.getString(2)); }
        try (ResultSet rs = st.executeQuery("SELECT count(*) FROM generate_series(1, 100)")) { rs.next(); out.append(" items=").append(rs.getInt(1)); }
      }
      return out.toString();
    });

    // 값을 바인드하는 PreparedStatement
    route(server, "/users/", (c, path, q) -> {
      int id = Integer.parseInt(path.substring(path.lastIndexOf('/') + 1));
      try (PreparedStatement ps = c.prepareStatement("SELECT ?::int * 2 AS doubled, upper(?) AS name WHERE ?::int > 0")) {
        ps.setInt(1, id);
        ps.setString(2, "user-" + id);
        ps.setInt(3, id);
        try (ResultSet rs = ps.executeQuery()) { return rs.next() ? "user " + rs.getInt(1) + " " + rs.getString(2) : "no user"; }
      }
    });

    // 실패하는 SQL: 애플리케이션이 잡아서 500 으로 답한다 (route 의 catch)
    route(server, "/fail-sql", (c, path, q) -> {
      try (Statement st = c.createStatement()) { st.executeQuery("SELECT * FROM no_such_table_for_watching_test WHERE id = 42"); }
      return "unreachable";
    });

    // 처리 중에 예외가 그대로 밖으로 나가는 요청 (서버가 연결을 끊는다)
    server.createContext("/boom", ex -> { throw new IllegalStateException("주문 상태가 올바르지 않습니다"); });

    // 임시 테이블(이 연결 안에서만 보인다)에 넣고 고치기: executeUpdate · executeBatch
    route(server, "/batch", (c, path, q) -> {
      try (Statement st = c.createStatement()) { st.execute("CREATE TEMP TABLE IF NOT EXISTS watching_demo_cart (id int, name text)"); st.executeUpdate("DELETE FROM watching_demo_cart"); }
      int[] r;
      try (PreparedStatement ps = c.prepareStatement("INSERT INTO watching_demo_cart (id, name) VALUES (?, ?)")) {
        for (int i = 1; i <= 3; i++) { ps.setInt(1, i); ps.setString(2, "item-" + i); ps.addBatch(); }
        r = ps.executeBatch();
      }
      int n;
      try (PreparedStatement ps = c.prepareStatement("UPDATE watching_demo_cart SET name = name || '!' WHERE id <= ?")) { ps.setInt(1, 2); n = ps.executeUpdate(); }
      return "inserted " + r.length + " updated " + n;
    });

    // 동시 요청 시험: /mix/k3 은 SQL 을 정확히 3번, 문장마다 자기 표시(k3)를 달아 실행한다
    route(server, "/mix/", (c, path, q) -> {
      String tag = path.substring(path.lastIndexOf('/') + 1);
      if (!tag.matches("k[1-9]")) return "bad tag";
      int k = tag.charAt(1) - '0', sum = 0;
      for (int i = 0; i < k; i++) {
        try (PreparedStatement ps = c.prepareStatement("SELECT ?::int AS v, pg_sleep(0.005) /* " + tag + " */")) {
          ps.setInt(1, k);
          try (ResultSet rs = ps.executeQuery()) { rs.next(); sum += rs.getInt(1); }
        }
      }
      return tag + " sum=" + sum;
    });

    // 다른 서비스 호출 두 가지 (자기 자신의 /ping 을 부른다)
    server.createContext("/api-call", ex -> {
      try {
        HttpURLConnection h = (HttpURLConnection) URI.create("http://127.0.0.1:" + port + "/ping").toURL().openConnection();
        String a1;
        try (InputStream in = h.getInputStream()) { a1 = h.getResponseCode() + " " + new String(in.readAllBytes(), StandardCharsets.UTF_8); }
        HttpResponse<String> r = client.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/ping")).build(), HttpResponse.BodyHandlers.ofString());
        send(ex, 200, "urlconnection " + a1 + " / httpclient " + r.statusCode() + " " + r.body());
      } catch (InterruptedException e) {
        send(ex, 500, "interrupted");
      }
    });

    server.start();
    System.out.println("ShopDemo 준비됨: " + port);
  }

  static void route(HttpServer server, String path, Work w) {
    server.createContext(path, ex -> {
      Connection c = null;
      try {
        c = pool.take();
        send(ex, 200, w.run(c, ex.getRequestURI().getPath(), ex.getRequestURI().getQuery()));
      } catch (SQLException e) {
        send(ex, 500, "sql error: " + e.getSQLState());
      } catch (Exception e) {
        send(ex, 500, "error: " + e.getClass().getSimpleName());
      } finally {
        if (c != null) pool.add(c);
      }
    });
  }

  static void send(HttpExchange ex, int code, String body) throws IOException {
    byte[] b = body.getBytes(StandardCharsets.UTF_8);
    ex.getResponseHeaders().set("content-type", "text/plain; charset=utf-8");
    ex.sendResponseHeaders(code, b.length);
    ex.getResponseBody().write(b);
    ex.close();
  }
}
