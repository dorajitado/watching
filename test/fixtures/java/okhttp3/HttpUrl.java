package okhttp3;
public final class HttpUrl {
  final String scheme, host, path; final int port;
  public HttpUrl(String scheme, String host, int port, String path) { this.scheme = scheme; this.host = host; this.port = port; this.path = path; }
  public String scheme() { return scheme; }
  public String host() { return host; }
  public int port() { return port; }
  public String encodedPath() { return path; }
}
