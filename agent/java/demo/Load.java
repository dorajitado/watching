// 시험용 부하기: 여러 스레드로 주소들을 돌아가며 부르고 초당 처리 건수를 잰다.
//   java Load.java <스레드 수> <초> <주소> [주소 ...]
// 응답 본문이 주소마다 늘 같은지도 확인한다 (다르면 mismatch 로 센다).
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

public class Load {
  public static void main(String[] a) throws Exception {
    int threads = Integer.parseInt(a[0]);
    long ms = (long) (Double.parseDouble(a[1]) * 1000);
    String[] urls = java.util.Arrays.copyOfRange(a, 2, a.length);
    HttpClient client = HttpClient.newHttpClient();
    AtomicLong ok = new AtomicLong(), bad = new AtomicLong(), mismatch = new AtomicLong();
    ConcurrentHashMap<String, String> first = new ConcurrentHashMap<>();
    long end = System.currentTimeMillis() + ms;
    Thread[] ts = new Thread[threads];
    long t0 = System.nanoTime();
    for (int i = 0; i < threads; i++) {
      final int seed = i;
      ts[i] = new Thread(() -> {
        for (int n = seed; System.currentTimeMillis() < end; n++) {
          String u = urls[n % urls.length];
          try {
            HttpResponse<String> r = client.send(HttpRequest.newBuilder(URI.create(u)).build(), HttpResponse.BodyHandlers.ofString());
            String got = r.statusCode() + " " + r.body();
            String was = first.putIfAbsent(u, got);
            if (was != null && !was.equals(got)) mismatch.incrementAndGet();
            ok.incrementAndGet();
          } catch (Exception e) {
            bad.incrementAndGet();
          }
        }
      });
      ts[i].start();
    }
    for (Thread t : ts) t.join();
    double sec = (System.nanoTime() - t0) / 1e9;
    System.out.printf(java.util.Locale.ROOT, "requests=%d failed=%d mismatch=%d seconds=%.1f rps=%.0f%n", ok.get(), bad.get(), mismatch.get(), sec, ok.get() / sec);
  }
}
