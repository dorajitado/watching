import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import watching.rt.Sql;

// 표준 입력의 "문법<탭>문장(base64)" 을 한 줄씩 읽어 가린 결과(base64)를 돌려준다
public class ShapeMain {
  public static void main(String[] a) throws Exception {
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    StringBuilder o = new StringBuilder();
    for (String l; (l = in.readLine()) != null; ) {
      String[] p = l.split("\t", 2);
      Sql d = p[0].equals("MY") ? Sql.MY : p[0].equals("MS") ? Sql.MS : p[0].equals("ORA") ? Sql.ORA : Sql.PG;
      o.append(Base64.getEncoder().encodeToString(Sql.shape(new String(Base64.getDecoder().decode(p[1]), StandardCharsets.UTF_8), d).getBytes(StandardCharsets.UTF_8))).append('\n');
    }
    System.out.write(o.toString().getBytes(StandardCharsets.US_ASCII));
    System.out.flush();
  }
}
