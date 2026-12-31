// 커넥션 풀 확인용 시험 애플리케이션: HikariCP · Tomcat JDBC · DBCP2 풀을 하나씩 만들고(각 최대 3개),
// /h /t /d 요청마다 풀에서 연결을 받아 쿼리를 돌리고 0.3초 쥐고 있다가 돌려준다. 동시에 여러 번 부르면 풀이 모자라 대기가 생긴다.
// 풀 쪽에는 모니터링 설정(JMX 등)을 아무것도 하지 않는다.
// 환경 변수: DEMO_DB (jdbc:postgresql://호스트:5432/DB이름), DEMO_USER, DEMO_PASS, DEMO_PORT (기본 8080)
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.concurrent.Executors;
import javax.sql.DataSource;

public class PoolDemo {
  public static void main(String[] a) throws Exception {
    String url = System.getenv().getOrDefault("DEMO_DB", "jdbc:postgresql://db:5432/shop");
    String user = System.getenv("DEMO_USER"), pass = System.getenv("DEMO_PASS");

    com.zaxxer.hikari.HikariConfig hc = new com.zaxxer.hikari.HikariConfig();
    hc.setJdbcUrl(url); hc.setUsername(user); hc.setPassword(pass); hc.setMaximumPoolSize(3); hc.setPoolName("orders-pool");
    DataSource hikari = new com.zaxxer.hikari.HikariDataSource(hc);

    org.apache.tomcat.jdbc.pool.PoolProperties tp = new org.apache.tomcat.jdbc.pool.PoolProperties();
    tp.setUrl(url); tp.setUsername(user); tp.setPassword(pass); tp.setDriverClassName("org.postgresql.Driver"); tp.setMaxActive(3); tp.setInitialSize(1); tp.setName("members-pool");
    DataSource tomcat = new org.apache.tomcat.jdbc.pool.DataSource(tp);

    org.apache.commons.dbcp2.BasicDataSource dbcp = new org.apache.commons.dbcp2.BasicDataSource();
    dbcp.setUrl(url); dbcp.setUsername(user); dbcp.setPassword(pass); dbcp.setMaxTotal(3);

    HttpServer server = HttpServer.create(new InetSocketAddress(Integer.parseInt(System.getenv().getOrDefault("DEMO_PORT", "8080"))), 0);
    server.setExecutor(Executors.newFixedThreadPool(24));
    route(server, "/h", hikari);
    route(server, "/t", tomcat);
    route(server, "/d", dbcp);
    server.start();
    System.out.println("PoolDemo 준비됨");
  }

  static void route(HttpServer server, String path, DataSource ds) {
    server.createContext(path, ex -> {
      int code = 200;
      String body;
      try (Connection c = ds.getConnection(); Statement st = c.createStatement(); ResultSet rs = st.executeQuery("SELECT 1")) {
        rs.next();
        Thread.sleep(300); // 연결을 쥐고 있는 시간
        body = "ok " + rs.getInt(1);
      } catch (Exception e) {
        code = 500;
        body = String.valueOf(e);
      }
      send(ex, code, body);
    });
  }

  static void send(HttpExchange ex, int code, String body) throws java.io.IOException {
    byte[] b = body.getBytes("UTF-8");
    ex.sendResponseHeaders(code, b.length);
    ex.getResponseBody().write(b);
    ex.close();
  }
}
