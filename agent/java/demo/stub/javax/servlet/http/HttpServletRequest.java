package javax.servlet.http;
// 시험용 흉내(진짜 서블릿 API 가 아니다): 에이전트가 쓰는 메서드만 있다
public interface HttpServletRequest { String getMethod(); String getRequestURI(); String getHeader(String name); }
