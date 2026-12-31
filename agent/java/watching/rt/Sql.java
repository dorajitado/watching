package watching.rt;

import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

// SQL 문장에서 값(문자열 · 숫자 · 주석)을 가리고 모양만 남긴다. Node.js 에이전트(auto.js 의 scan · shape)와 같은 규칙이고, 테스트가 두 결과를 견준다.
// 정규식 한 줄로는 'O\'Brien'(역슬래시로 따옴표를 적은 값) · 큰따옴표 문자열(MySQL) · 주석 속 값 · $$…$$ 에서 값이 새므로 앞에서부터 한 글자씩 읽는다.
public final class Sql {
  // DB 마다 다른 문법
  //   bs 역슬래시가 문자열 안에서 다음 글자를 살리는가 · dq 큰따옴표도 문자열인가 · my # 주석과 "-- " 주석 · estr E'…' 는 항상 역슬래시를 쓴다
  //   dollar $$…$$ 문자열 · br [이름] 식별자 · nest 주석 안의 주석 · oq q'[…]' 문자열 (Oracle)
  final boolean bs, dq, my, estr, dollar, br, nest, oq;
  final ConcurrentHashMap<String, String> cache = new ConcurrentHashMap<String, String>();

  private Sql(boolean bs, boolean dq, boolean my, boolean estr, boolean dollar, boolean br, boolean nest, boolean oq) {
    this.bs = bs; this.dq = dq; this.my = my; this.estr = estr; this.dollar = dollar; this.br = br; this.nest = nest; this.oq = oq;
  }

  public static final Sql PG = new Sql(false, false, false, true, true, false, true, false);
  public static final Sql MY = new Sql(true, true, true, false, false, false, false, false);
  public static final Sql MS = new Sql(false, false, false, false, false, true, true, false);
  public static final Sql ORA = new Sql(false, false, false, false, false, false, false, true);

  // JDBC 주소를 보고 어느 문법인지 정한다. 모르는 DB 는 표준에 가까운 PostgreSQL 로 읽는다
  public static Sql of(String url) {
    String u = url == null ? "" : url.toLowerCase();
    if (u.contains(":mysql:") || u.contains(":mariadb:") || u.contains(":tidb:") || u.contains(":singlestore:")) return MY;
    if (u.contains(":sqlserver:") || u.contains(":jtds:") || u.contains(":sybase:")) return MS;
    if (u.contains(":oracle:") || u.contains(":tibero:")) return ORA;
    return PG;
  }

  private static final Pattern NUM = Pattern.compile("(?<![$\\w])(?:0x[0-9a-fA-F]+|\\d(?:_?\\d)*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)(?!\\w)", Pattern.CASE_INSENSITIVE); // $1 같은 자리 표시는 그대로 둔다
  private static final Pattern BIND = Pattern.compile(":(\\d+)"), BACK = Pattern.compile(":b(\\d+)");

  private static final class Read {
    final StringBuilder out = new StringBuilder(256);
    boolean open; // 끝나지 않은 문자열이 있었거나 문자열 밖에 역슬래시가 남았는가 (= 잘못 읽었다)
    int amb = -1; // "역슬래시 바로 뒤 따옴표"가 든 첫 문자열이 시작된 자리

    void put(String s, int from, int to, String add) {
      if (to > from) {
        String seg = s.substring(from, to);
        if (seg.indexOf('\\') >= 0) open = true; // 문자열 밖의 역슬래시는 SQL 에 없다: 문자열이 끝나는 곳을 잘못 읽은 것이다
        boolean digit = false;
        for (int i = 0; i < seg.length() && !digit; i++) { char c = seg.charAt(i); digit = c >= '0' && c <= '9'; }
        out.append(digit ? NUM.matcher(seg).replaceAll("?") : seg);
      }
      out.append(add);
    }
  }

  private static boolean word(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_'; }
  private static boolean space(char c) { return c == ' ' || (c >= '\t' && c <= '\r') || c == '\u00a0' || c == '\u3000' || c == '\ufeff'; }

  private static Read scan(String s, Sql o, boolean bs) {
    int n = s.length(), from = 0, i = 0;
    Read r = new Read();
    while (i < n) {
      char c = s.charAt(i), d = i + 1 < n ? s.charAt(i + 1) : 0;
      // 주석은 뺀다. 힌트(/*+ … */)는 남긴다
      if ((c == '-' && d == '-' && (!o.my || i + 2 >= n || space(s.charAt(i + 2)))) || (c == '#' && o.my)) {
        int j = s.indexOf('\n', i);
        if (j < 0) j = n;
        r.put(s, from, i, " ");
        i = from = j;
        continue;
      }
      if (c == '/' && d == '*') {
        int j = i + 2, depth = 1;
        while (j < n && depth > 0) {
          char x = s.charAt(j), y = j + 1 < n ? s.charAt(j + 1) : 0;
          if (x == '*' && y == '/') { depth--; j += 2; }
          else if (o.nest && x == '/' && y == '*') { depth++; j += 2; }
          else j++;
        }
        if (i + 2 < n && s.charAt(i + 2) == '+' && depth == 0) { i = j; continue; }
        r.put(s, from, i, " ");
        i = from = Math.min(j, n);
        continue;
      }
      // 이름(식별자): 따옴표 안의 숫자나 작은따옴표를 값으로 보지 않게 통째로 넘긴다
      char close = c == '`' || (c == '"' && !o.dq) ? c : c == '[' && o.br ? ']' : 0;
      if (close != 0) {
        int j = i + 1;
        boolean ok = false;
        while (j < n) {
          if (s.charAt(j) == close) { if (j + 1 < n && s.charAt(j + 1) == close) { j += 2; continue; } ok = true; j++; break; }
          j++;
        }
        r.put(s, from, i, "");
        if (ok) r.out.append(s, i, j); else { r.out.append('?'); r.open = true; j = n; } // 닫히지 않았으면 뒤는 모두 가린다
        i = from = j;
        continue;
      }
      if (c == '$' && o.dollar && !(i > 0 && (word(s.charAt(i - 1)) || s.charAt(i - 1) == '$'))) {
        int e = i + 1;
        while (e < n && e < i + 68 && (word(s.charAt(e)) || s.charAt(e) >= '\u0080') && !(e == i + 1 && s.charAt(e) >= '0' && s.charAt(e) <= '9')) e++;
        if (e < n && s.charAt(e) == '$') {
          String tag = s.substring(i, e + 1);
          int j = s.indexOf(tag, e + 1);
          if (j < 0) { r.open = true; j = n; } else j += tag.length();
          r.put(s, from, i, "?");
          i = from = j;
          continue;
        }
      }
      if (c == '\'' || (c == '"' && o.dq)) {
        // 앞에 붙는 표시도 값의 일부로 본다: E'…' · N'…' · B'…' · X'…' · U&'…' · q'[…]' (Oracle)
        int back = mark(s, from, i, o.oq && c == '\'');
        int st = i - back;
        char m = back == 0 ? 0 : Character.toLowerCase(s.charAt(i - 1));
        if (back > 0 && m == 'q' && i + 1 < n) {
          char q = s.charAt(i + 1), end = q == '[' ? ']' : q == '{' ? '}' : q == '(' ? ')' : q == '<' ? '>' : q;
          int j = s.indexOf("" + end + '\'', i + 2);
          if (j < 0) { r.open = true; j = n; } else j += 2;
          r.put(s, from, st, "?");
          i = from = j;
          continue;
        }
        boolean sure = back == 1 && o.estr && m == 'e'; // E'…' 는 역슬래시를 쓰는 것이 확실하다
        boolean esc = sure || bs, ok = false;
        r.put(s, from, st, "");
        int j = i + 1;
        while (j < n) {
          char x = s.charAt(j);
          if (x == '\\' && esc) {
            if (!sure && j + 1 < n && s.charAt(j + 1) == c && r.amb < 0) r.amb = r.out.length();
            j += 2;
            continue;
          }
          if (x == c) {
            if (!sure && s.charAt(j - 1) == '\\' && j - 1 > i && r.amb < 0) r.amb = r.out.length();
            if (j + 1 < n && s.charAt(j + 1) == c) { j += 2; continue; } // '' 는 따옴표 한 글자
            ok = true;
            j++;
            break;
          }
          j++;
        }
        r.out.append('?');
        if (!ok) { r.open = true; j = n; }
        i = from = j;
        continue;
      }
      i++;
    }
    r.put(s, from, n, "");
    return r;
  }

  // 따옴표 바로 앞에 붙은 표시의 길이 (없으면 0)
  private static int mark(String s, int from, int i, boolean oq) {
    if (i - 1 < from) return 0;
    char p = Character.toLowerCase(s.charAt(i - 1));
    int len = 0;
    if (p == 'e' || p == 'n' || p == 'b' || p == 'x') len = 1;
    else if (p == '&' && i - 2 >= from && Character.toLowerCase(s.charAt(i - 2)) == 'u') len = 2;
    else if (oq && p == 'q') len = i - 2 >= from && Character.toLowerCase(s.charAt(i - 2)) == 'n' ? 2 : 1;
    if (len == 0) return 0;
    int b = i - len - 1;
    return b >= from && (word(s.charAt(b)) || s.charAt(b) == '$') ? 0 : len;
  }

  public static String shape(String sql, Sql o) {
    boolean small = sql.length() <= 4000;
    if (small) { String hit = o.cache.get(sql); if (hit != null) return hit; }
    String s = sql.length() > 20000 ? sql.substring(0, 20000) : sql;
    if (o.oq) s = BIND.matcher(s).replaceAll(":b$1"); // :1 같은 자리 표시는 값이 아니다
    Read r = scan(s, o, o.bs);
    CharSequence t = r.out;
    if (r.amb >= 0) {
      // 'C:\' 처럼 역슬래시 바로 뒤에 따옴표가 오면, 그 DB 의 설정에 따라 문자열이 끝나는 곳이 달라진다.
      // 두 가지로 다 읽어 보고 한쪽만 말이 되면 그쪽을 쓴다. 가릴 수 없으면 그 문자열부터 뒤를 모두 가린다 (값이 새는 것보다 낫다).
      Read alt = scan(s, o, !o.bs);
      if (r.open && !alt.open) t = alt.out;
      else if (r.open == alt.open && !r.out.toString().equals(alt.out.toString())) t = r.out.substring(0, r.amb) + "?";
    }
    StringBuilder b = new StringBuilder(Math.min(t.length(), 4096));
    boolean gap = false;
    for (int i = 0; i < t.length() && b.length() < 4000; i++) {
      char c = t.charAt(i);
      if (space(c)) { gap = true; continue; }
      if (gap && b.length() > 0) b.append(' ');
      gap = false;
      if (b.length() < 4000) b.append(c);
    }
    String out = b.toString();
    if (o.oq) out = BACK.matcher(out).replaceAll(":$1");
    if (small && o.cache.size() < 2000) o.cache.put(sql, out);
    return out;
  }
}
