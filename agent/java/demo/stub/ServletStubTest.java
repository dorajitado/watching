// 서블릿 컨테이너 없이, 이름만 같은 흉내 클래스(javax.servlet.http.HttpServlet)로
// 에이전트가 service() 를 고쳐 요청을 기록하는지 본다. 진짜 Tomcat 시험을 대신하지는 못한다.
//   javac -d out javax/servlet/http/*.java ServletStubTest.java && java -javaagent:../../watching-agent.jar -cp out ServletStubTest
import javax.servlet.http.*;

public class ServletStubTest {
  static class Req implements HttpServletRequest {
    final String uri; Req(String uri) { this.uri = uri; }
    public String getMethod() { return "GET"; }
    public String getRequestURI() { return uri; }
    public String getHeader(String name) { return name.equalsIgnoreCase("traceparent") && uri.contains("traced") ? "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" : null; }
  }
  static class Resp implements HttpServletResponse {
    int status = 200;
    public int getStatus() { return status; }
    public void setStatus(int code) { status = code; }
  }
  static class Shop extends HttpServlet {
    @Override protected void doGet(HttpServletRequest req, HttpServletResponse resp) throws java.io.IOException {
      if (req.getRequestURI().contains("broken")) resp.setStatus(503);
      if (req.getRequestURI().contains("throws")) throw new java.io.IOException("디스크에 쓸 수 없습니다");
    }
    void call(String uri) { try { service(new Req(uri), new Resp()); } catch (Exception e) { System.out.println("예외가 그대로 나옴: " + e.getMessage()); } }
  }
  public static void main(String[] a) throws Exception {
    Shop s = new Shop();
    s.call("/servlet/items/123");
    s.call("/servlet/traced/550e8400-e29b-41d4-a716-446655440000");
    s.call("/servlet/broken");
    s.call("/servlet/throws");
    java.lang.reflect.Method m = HttpServlet.class.getDeclaredMethod("service", HttpServletRequest.class, HttpServletResponse.class);
    System.out.println("service 의 애너테이션 유지: " + m.isAnnotationPresent(Deprecated.class) + " · protected: " + java.lang.reflect.Modifier.isProtected(m.getModifiers()));
    Thread.sleep(2500); // 에이전트가 보낼 시간
  }
}
