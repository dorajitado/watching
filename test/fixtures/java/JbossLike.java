// 테스트용: JBoss 처럼 켜지는 프로그램. main 이 자기 로그 관리자를 정한 뒤에야 LogManager 를 처음 쓴다.
// 에이전트가 그보다 먼저 자바 로그를 건드리면 JDK 기본 로그 관리자가 자리를 차지해 JBoss(WildFly)는 켜지지 않는다.
import java.util.logging.LogManager;

public class JbossLike {
  public static class Mine extends LogManager { }

  public static void main(String[] a) throws Exception {
    Thread.sleep(2500); // JBoss 가 모듈을 읽는 동안. 에이전트는 이미 돌고 있다
    System.setProperty("java.util.logging.manager", "JbossLike$Mine");
    System.out.println("MANAGER " + LogManager.getLogManager().getClass().getName());
    System.out.println("PKGS " + System.getProperty("jboss.modules.system.pkgs"));
    System.out.println("READY");
    Thread.sleep(60000);
  }
}
