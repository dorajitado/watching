// OkHttp 와 같은 모양의 대역 (테스트용). 실제 OkHttp 가 아니다.
package okhttp3;
public interface Call { Request request(); Response execute() throws java.io.IOException; }
