import jakarta.servlet.http.*;
import java.io.File;
import java.nio.file.Files;
import org.apache.catalina.Context;
import org.apache.catalina.startup.Tomcat;

public class ReqTomcat {
  static class Api extends HttpServlet {
    @Override protected void service(HttpServletRequest q, HttpServletResponse r) throws java.io.IOException {
      byte[] b;
      if (String.valueOf(q.getContentType()).contains("form")) {
        StringBuilder s = new StringBuilder();
        for (String k : new String[] { "x", "memo", "item", "password" }) { String[] v = q.getParameterValues(k); if (v != null) s.append(s.length() > 0 ? "&" : "").append(k).append('=').append(v[v.length - 1]); }
        b = s.toString().getBytes("UTF-8");
      } else b = q.getInputStream().readAllBytes();
      r.setStatus(201);
      r.setHeader("Location", "/done?token=abc12345");
      r.setContentType("text/plain; charset=utf-8");
      r.setContentLength(b.length);
      r.getOutputStream().write(b);
    }
  }
  public static void main(String[] a) throws Exception {
    java.util.logging.LogManager.getLogManager().reset();
    File dir = Files.createTempDirectory("watching-tc").toFile();
    Tomcat t = new Tomcat();
    t.setBaseDir(dir.getPath());
    t.setPort(Integer.parseInt(a[0]));
    t.getConnector();
    Context c = t.addContext("", dir.getAbsolutePath());
    Tomcat.addServlet(c, "api", new Api());
    c.addServletMappingDecoded("/*", "api");
    t.start();
    System.out.println("READY");
    t.getServer().await();
  }
}
