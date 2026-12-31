// JVM 에이전트를 붙여 볼 연습용 프로그램: 메모리를 쓰고, 락을 다투는 스레드들을 만든다.
//   java -javaagent:watching-agent.jar DemoJava.java
import java.util.*;

public class DemoJava {
  static final Object LOCK = new Object();
  public static void main(String[] a) throws Exception {
    List<byte[]> cache = new ArrayList<>();
    for (int i = 0; i < 4; i++) {
      Thread t = new Thread(() -> {
        while (true) {
          synchronized (LOCK) { try { Thread.sleep(300); } catch (InterruptedException e) { return; } } // 한 번에 한 스레드만: 나머지는 락을 기다린다
        }
      }, "order-worker-" + i);
      t.setDaemon(true);
      t.start();
    }
    System.out.println("DemoJava 실행 중 (Ctrl+C 로 종료)");
    while (true) {
      for (int i = 0; i < 200; i++) cache.add(new byte[50_000]); // 10MB 쌓고
      if (cache.size() > 2000) cache.subList(0, 1500).clear(); // 가끔 비운다
      Thread.sleep(1000);
    }
  }
}
