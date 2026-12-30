package javax.servlet.http;
// 시험용 흉내: 진짜 HttpServlet 처럼 service(요청, 응답) 가 doGet 을 부른다
public abstract class HttpServlet {
  @Deprecated
  protected void service(HttpServletRequest req, HttpServletResponse resp) throws java.io.IOException { doGet(req, resp); }
  protected void doGet(HttpServletRequest req, HttpServletResponse resp) throws java.io.IOException { resp.setStatus(405); }
}
