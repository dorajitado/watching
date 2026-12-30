import java.lang.instrument.Instrumentation;

// 가장 먼저 실행되는 작은 문지기. 이 파일만 Java 8 용으로 컴파일한다.
// 나머지 에이전트는 Java 11 이상이 필요한데, 그보다 낮은 JVM 에 바로 물리면 애플리케이션까지 뜨지 못한다(FATAL ERROR).
// 그래서 버전을 먼저 보고, 낮으면 한 줄 알린 뒤 아무것도 하지 않는다. 애플리케이션은 평소처럼 실행된다.
// 빌드 도구(gradle · maven)와 JDK 에 딸린 명령도 모니터링할 것이 아니므로 건너뛴다.
public class WatchingBoot {
  public static void premain(String args, Instrumentation inst) { go("premain", args, inst); }
  public static void agentmain(String args, Instrumentation inst) { go("agentmain", args, inst); }

  private static void go(String method, String args, Instrumentation inst) {
    try {
      String cmd = System.getProperty("sun.java.command", "");
      boolean source = cmd.contains(".javac.launcher."); // java App.java 처럼 소스를 바로 실행한 것은 애플리케이션이다
      if (!source && (cmd.startsWith("org.gradle.") || cmd.startsWith("org.codehaus.plexus.classworlds.launcher.") || cmd.startsWith("org.apache.maven.")
        || cmd.startsWith("com.sun.tools.") || cmd.startsWith("sun.tools.") || cmd.startsWith("sun.security.tools.") || cmd.startsWith("jdk."))) return;
      String v = System.getProperty("java.specification.version", "0");
      int major = Integer.parseInt(v.startsWith("1.") ? v.substring(2) : v.replaceAll("\\D.*$", ""));
      if (major < 11) {
        System.err.println("[watching] 이 애플리케이션은 Java " + v + " 로 실행되고 있습니다. 모니터링에는 Java 11 이상이 필요해 붙이지 않았습니다. 애플리케이션은 평소처럼 실행됩니다.");
        return;
      }
      Class.forName("WatchingAgent").getMethod(method, String.class, Instrumentation.class).invoke(null, args, inst);
    } catch (Throwable e) {
      System.err.println("[watching] 에이전트를 시작하지 못했습니다(애플리케이션은 그대로 실행됩니다): " + (e.getCause() != null ? e.getCause() : e));
    }
  }
}
