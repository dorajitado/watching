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
    org.apache.tomcat.util.descriptor.web.ErrorPage e = new org.apache.tomcat.util.descriptor.web.ErrorPage();
    e.setErrorCode(400);
    e.setLocation("/error");
    c.addErrorPage(e);
    t.start();
    System.out.println("READY");
    t.getServer().await();
  }
}
