# OTMM · DMTS 모니터링 설치 안내

Watching 으로 OpenText Media Management(WildFly)와 DMTS 를 모니터링하는 방법입니다.
`<수집서버>` 는 수집 서버의 주소, `<노드>` 는 대상 서버를 구분하는 이름으로 바꿔 씁니다.

한 환경(WildFly · JDK 21 · ActiveMQ Artemis · Solr 8.11 · PostgreSQL 17)에서만 확인했습니다. 다른 구성은 먼저 시험하세요.

## 준비
- 수집 서버: Node.js 22.5 이상, HTTPS 권장. 설치와 에이전트 · DB · 브라우저 연결의 기본 절차는 `README.md` 를 따릅니다.
- 자체 서명 인증서를 쓰면 대상 서버의 에이전트와 접속하는 PC 가 그 인증서를 믿어야 합니다.
- 적용 전에 고치는 파일을 백업하고, 한 노드씩 재시작합니다.

## 1. OTMM (WildFly)
`standalone.conf` 에서 Java 에이전트를 붙이고, 아래 값을 환경 변수로 줍니다.

```
WATCHING_APP=otmm-<노드>
WATCHING_URL=https://<수집서버>:7700
WATCHING_KEY=<프로젝트 키>
WATCHING_CA=<인증서 경로>
WATCHING_METHODS=com.artesia.*,com.opentext.*
WATCHING_JMS_IGNORE=EventMessageBean,EventNotificationBean,RecentAccessTrackingBean,LogoutMessageListenerBean,WebSocketsEventNotificationBean
```

- `WATCHING_METHODS`: 함수 추적 범위. WildFly 에서는 지정해야 함수가 나옵니다. 범위가 넓으면 느려질 수 있습니다.
- `WATCHING_JMS_IGNORE`: 흐름을 읽는 데 방해되는 부수 작업. 제외한 작업의 에러는 로그에만 남습니다.
- 키가 든 설정 파일은 소유자만 읽게 두고(`chmod 600`) 저장소에 올리지 않습니다.

## 2. DMTS
각 서비스의 시작 스크립트에 `-javaagent` 를 더하고 `WATCHING_APP=dmts-<서비스>-<노드>` 로 구분합니다.

## 3. 브라우저
`artesia.ear/otmmux.war/ux-html/index.html` 에 대시보드가 알려 주는 스크립트 태그를 넣습니다.

## 4. 주변 구성 요소
| 대상 | 방법 |
|---|---|
| Solr | 대상 추가 → Solr, `http://<Solr 주소>:8983` |
| RabbitMQ | `rabbitmq-plugins enable rabbitmq_prometheus` 후 대상 추가, `/metrics` (15692) |
| PostgreSQL | `pg_monitor` 권한만 가진 전용 계정을 만들고 DB 에이전트 설치 |

Solr 8983 과 RabbitMQ 15692 는 로그인 없이 열릴 수 있으니 방화벽으로 접속할 곳을 제한하세요.

## 5. 화면에서 보기
- **작업 추적** (애플리케이션 메뉴): 로그의 `JOB ID - [번호]` 로 업로드부터 변환까지 묶어 보여 줍니다. 규칙은 `README.md` 의 `WATCHING_JOB_*` 를 참고하세요.
- **묶음**: 왼쪽 목록의 종류 제목 옆 `+` 로 만들고 대상을 끌어다 놓습니다.

## 알아 둘 것
- OTMM 이나 DMTS 를 패치하거나 다시 배포하면 시작 스크립트와 `index.html` 의 수정이 사라질 수 있습니다.
- OTMM 은 실패한 작업에도 완료 로그를 남깁니다. 작업 추적의 상태를 믿기 전에 일부러 실패시켜 확인하세요.
- 에이전트의 성능 영향은 측정하지 않았습니다.
