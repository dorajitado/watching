package org.springframework.security.access;

/** Spring Security 의 것과 이름만 같은 시험용 예외 */
public class AccessDeniedException extends RuntimeException {
  public AccessDeniedException(String m) { super(m); }
}
