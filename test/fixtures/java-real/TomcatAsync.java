import jakarta.servlet.*;
import jakarta.servlet.http.*;
import java.io.File;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.apache.catalina.Context;
import org.apache.catalina.startup.Tomcat;

/** 실제 Tomcat: 처음 스레드는 바로 돌아가고 나중에 다른 스레드가 답하는 요청. 끝난 뒤 컨테이너가 같은 요청을 한 번 더 부른다(dispatch) */
public class TomcatAsync {
  static final ScheduledExecutorService LATER = Executors.newScheduledThreadPool(4);
  static final AtomicInteger now = new AtomicInteger(), peak = new AtomicInteger();

  static class Api extends HttpServlet {
    @Override protected void service(HttpServletRequest q, HttpServletResponse r) throws java.io.IOException {
      String p = q.getRequestURI();
      if (p.equals("/peak")) { r.getWriter().print("{\"now\":" + now.get() + ",\"peak\":" + peak.getAndSet(0) + "}"); return; }
      if (p.equals("/later")) {
        if (q.getDispatcherType() == DispatcherType.ASYNC) { now.decrementAndGet(); r.getWriter().print("done"); return; }
        int n = now.incrementAndGet();
        peak.accumulateAndGet(n, Math::max);
        AsyncContext a = q.startAsync();
        LATER.schedule(() -> a.dispatch(), 600, TimeUnit.MILLISECONDS);
        return;
      }
      if (p.equals("/sse")) { q.startAsync().setTimeout(0); r.setContentType("text/event-stream"); r.getWriter().print("data: 1\n\n"); r.flushBuffer(); return; }
      if (p.equals("/bad")) { r.sendError(400, "x"); return; }
      if (p.equals("/boom")) throw new IllegalStateException("주문이 없습니다");
      if (p.equals("/half")) { r.getWriter().print("half"); r.flushBuffer(); throw new IllegalStateException("보내다가 실패"); }
      if (p.equals("/denied")) throw new org.springframework.security.access.AccessDeniedException("권한 없음");
      r.getWriter().print("ok");
    }
  }

  public static void main(String[] a) throws Exception {
    java.util.logging.LogManager.getLogManager().reset();
    Tomcat t = new Tomcat();
    File dir = new File(a[0]);
    t.setBaseDir(dir.getPath());
    t.setPort(Integer.parseInt(a[1]));
    t.getConnector();
    Context c = t.addContext("", dir.getAbsolutePath());
    Tomcat.addServlet(c, "api", new Api()).setAsyncSupported(true);
    c.addServletMappingDecoded("/*", "api");
    // Spring Security 처럼, 바깥의 필터가 예외를 받아 403 으로 답한다
    Filter guard = (q, r, chain) -> { try { chain.doFilter(q, r); } catch (org.springframework.security.access.AccessDeniedException x) { ((HttpServletResponse) r).sendError(403); } };
    org.apache.tomcat.util.descriptor.web.FilterDef d = new org.apache.tomcat.util.descriptor.web.FilterDef();
    d.setFilterName("guard");
    d.setFilter(guard);
    d.setAsyncSupported("true");
    c.addFilterDef(d);
    org.apache.tomcat.util.descriptor.web.FilterMap fm = new org.apache.tomcat.util.descriptor.web.FilterMap();
    fm.setFilterName("guard");
    fm.addURLPattern("/*");
    c.addFilterMap(fm);
    org.apache.tomcat.util.descriptor.web.ErrorPage e = new org.apache.tomcat.util.descriptor.web.ErrorPage();
    e.setErrorCode(400);
    e.setLocation("/error");
    c.addErrorPage(e);
    t.start();
    System.out.println("READY");
    t.getServer().await();
  }
}
