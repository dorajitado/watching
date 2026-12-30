// 테스트용: 한 메서드가 CPU 를 계속 쓰고, 다른 스레드는 연결을 기다리기만 하는 앱.
public class BurnDemo {
  static volatile double sink;
  static void hotLoopForProfile() { double x = 0; long end = System.nanoTime() + 30_000_000L; while (System.nanoTime() < end) x += Math.sqrt(x + 1); sink = x; }
  static void handleRequest() { hotLoopForProfile(); }
  public static void main(String[] a) throws Exception {
    Thread t = new Thread(() -> { while (true) handleRequest(); }, "worker");
    t.setDaemon(true);
    t.start();
    // 연결을 기다리는 스레드: "실행 중"으로 보이지만 쉬는 것으로 세야 한다
    java.net.ServerSocket ss = new java.net.ServerSocket(0);
    Thread w = new Thread(() -> { try { ss.accept(); } catch (Exception e) { } }, "acceptor");
    w.setDaemon(true);
    w.start();
    System.out.println("READY");
    Thread.sleep(Long.parseLong(a.length > 0 ? a[0] : "30000"));
  }
}
