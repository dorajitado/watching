# Watching

서버 · 애플리케이션 · 데이터베이스 · 웹서버 · 메시지 큐 · 브라우저 · URL 을 한 화면에서 지켜보는 실시간 모니터링 도구입니다.
에이전트가 수집 서버로 데이터를 보내고, 브라우저로 대시보드를 봅니다. 추가로 설치할 패키지가 없습니다 (Node.js 22.5 이상).

## 빨리 시작하기

```
node start.js
```

수집 서버(7700) + 이 PC의 서버 에이전트 + 데모 쇼핑몰(7701)이 함께 뜹니다. 브라우저로 http://localhost:7700 을 열어 관리자 계정을 만듭니다.

데모 없이 켜려면 `node start.js --no-demo` 로 실행합니다. 늘 데모 없이 켜려면 `collector/project.json` 에 `"demo": false` 를 넣거나 환경 변수 `WATCHING_DEMO=0` 을 둡니다. 이미 목록에 생긴 데모 대상은 그 대상 화면의 "이 대상 지우기"로 지웁니다.

처음 실행하면 `collector/project.json`(프로젝트 키)과 `collector/data/`(수집 데이터)가 만들어집니다. 둘 다 저장소에 올리지 않습니다.

## 문서

- [설치 및 서버 모니터링 안내 (PDF)](docs/watching-guide.pdf)
- 대상별 붙이는 방법: 대시보드의 "＋ 대상 추가"
- 웹서버 · 메시지 큐 · 캐시 · 컨테이너(미들웨어)와 템플릿 만드는 법: [안내](docs/watching-guide.pdf)의 8장
- 만든 기능과 남은 기능: 대시보드 주소 뒤에 `#/roadmap` 을 붙여 엽니다 (개발용 목록이라 메뉴에는 없습니다)
- OpenTelemetry 에이전트: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=<수집 서버>/v1/traces`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`, `OTEL_EXPORTER_OTLP_HEADERS=x-watching-key=<프로젝트 키>`

## 폴더

| 폴더 | 내용 |
|---|---|
| `collector/` | 수집 서버 (수신 · 저장 · 알림 · 로그인 · 대시보드 제공) |
| `test/` | 자동 테스트 (`npm test`). `agent/` · `java/` · `python/` · `collector/` · `monitor/` · `alert/` · `ha/` · `web/` 로 나뉜다 |
| `agent/` | 서버 에이전트, 애플리케이션 자동 추적(Node.js), JVM 에이전트(`java/`), Python 에이전트(`python/`), DB 에이전트(`db-agent.js` · PostgreSQL · MySQL), 네트워크 장비 에이전트(`snmp-agent.js` · SNMP v2c), 브라우저 스크립트, 설치 스크립트 |
| `web/` | 대시보드 화면 |
| `demo-app/` | 데모 쇼핑몰 |
| `vserver/`, `docker-compose.yml` | Docker 로 띄우는 연습용 가상 서버 (`.env.example` 을 `.env` 로 복사해 키를 넣음) |

## 테스트

```
npm test            # 전체 (약 1분 반)
npm run test:quick  # 서버를 띄우지 않는 단위 테스트만 (1초)
npm run test:docker # 도커 안에서 전체. 실제 Redis · Kafka · Tomcat 등으로 하는 테스트까지 건너뛰지 않는다
```

테스트는 실행할 때마다 빈 포트에 시험용 수집 서버를 따로 띄우고 임시 폴더에 저장합니다. 돌고 있는 수집 서버와 그 데이터 · 프로젝트 키는 건드리지 않습니다. 따로 설치할 것은 없습니다 (Node.js 내장 `node:test`). 윈도우와 리눅스(도커, JDK 21 · Python 3.14)에서 모두 돌려 봤습니다.

| 파일 | 확인하는 것 |
|---|---|
| `collector/unit.test.js` | 밖에서 온 값 다듬기, 알림 기준의 틀 |
| `collector/collector-security.test.js` | 스크립트 끼워 넣기, 잘못된 이름 · 묶음, 로그인 없는 접근, 다른 사이트의 요청 |
| `collector/collector-access.test.js` | 계정별 권한, 프로젝트 분리, API 키, 대상 지우기 |
| `collector/collector-ingest.test.js` | 수신, 통계, 알림과 해소, 프로세스 · 포트 · URL 감시 |
| `collector/collector-storage.test.js` | 재시작 뒤 유지, 저장 파일 잠금, 꺼져 있던 사이의 알림 |
| `collector/collector-smoke.test.js` | 모든 주소를 한 번씩 불러 서버 오류가 없는지 |
| `agent/agent.test.js` | SQL 값 가리기, 에이전트가 붙은 앱의 예외 전달, ESM 앱, 서버 에이전트 |
| `agent/agent-load.test.js` | 에이전트가 앱에 부담을 주지 않는지: 수집 서버가 꺼지거나 멈췄을 때의 메모리와 종료, 같은 SQL 을 되풀이할 때의 CPU (Node.js · Python) |
| `agent/flow.test.js` | 함수 흐름(부른 순서 · 깊이 · 예외 · 동시에 도는 요청 · 횟수 제한)과 로그 자동 수집: Node.js · Python · Java |
| `java/java-agent.test.js` | Java 에이전트의 외부 호출 추적 (send · sendAsync · OkHttp), JBoss 처럼 켜지는 프로그램. JDK 가 없으면 건너뜀 |
| `collector/collector-upkeep.test.js` | 알림 재전송, 알림 잠시 끄기, 다시 켠 뒤의 "해소", 상태 확인 주소, 살아 있다는 신호, 백업, 알림 기록 조회, 시계 차이 · 늦은 기록, URL 내용 · 느림 확인 |
| `monitor/stats.test.js` | 외부 호출별 · 부른 쪽별 · 접속 IP별 통계와 추이 비교, IP 가리기 |
| `agent/control.test.js` | 몰리는 요청 막기: 정한 수까지만 들여보내기, 끊기면 풀림, 수집 서버 주소가 둘일 때 (Node.js · Java · Python) |
| `monitor/dbsnap.test.js` | 지난 시점의 DB 세션 |
| `ha/ha.test.js`, `ha/ha-edge.test.js` | 이중화: 연결 · 따라 적기 · 이어받기 · 자리 바꾸기 · 끄기 / 네트워크만 끊김 · 오래된 기록 · 정전 · 함께 옮길 파일 |
| `agent/control-edge.test.js` | 몰림 막기의 까다로운 경우: 비동기 요청(실제 Tomcat · FastAPI), 이어 보내는 응답, 한글 주소, 여러 프로세스로 도는 앱 |
| `agent/failover.test.js` | 에이전트가 예비 서버로 옮겨 가는지, 자체 서명 인증서를 쓰는 HTTPS 수집 서버에 붙는지 |
| `agent/profile.test.js` | 상시 프로파일링: 수집 서버의 합치기 · 권한, 실제 Node.js · JVM 프로세스에서 CPU 를 쓰는 함수 찾기 |
| `python/python-agent.test.js` | Python 에이전트: 요청 · SQL · 외부 호출 · 프로파일. Python 이 없으면 건너뜀. Flask · FastAPI 는 아래 준비를 한 경우만 |
| `java/java-real-libs.test.js` | 실제 OkHttp · Apache HttpClient 로 외부 호출 추적. 아래 준비를 한 경우만 |
| `monitor/mw-templates.test.js` | 지표 글자 읽기와 계산, 기본 템플릿 전부를 제품별 가짜 페이지로 |
| `alert/alert-calm.test.js` | 기준 근처에서 오르내리는 값이 알림을 되풀이하지 않는지, 울리는 중에 지운 조건과 감시 |
| `monitor/mw-alerts.test.js` | 미들웨어 알림: 지속 시간, 사라진 것, 줄어든 것 (시계를 흉내 냄) |
| `web/tx-view.test.js`, `web/flow-view.test.js`, `web/request-view.test.js` | 요청 상세 화면: 표 · 트리 · 거쳐 간 서비스 · 탭 묶음 · SQL 에 값 채우기 |
| `web/alert-state-view.test.js` | 화면의 상태 판정: 켜진 알림이 있으면 정상으로 보이지 않는다 · 요청 상세의 탭은 다섯 이하 |
| `agent/mq.test.js`, `python/python-messaging.test.js`, `java/java-messaging.test.js` | Redis · MongoDB · RabbitMQ · Kafka · Celery 추적. 아래 준비를 한 경우만 |
| `monitor/procs.test.js`, `agent/env-mask.test.js` | 프로세스 하나하나의 정보와 지난 시각 / 명령 · 환경 변수의 비밀 가리기 |
| `alert/incidents.test.js`, `monitor/logs.test.js`, `collector/restore.test.js` | 언제 났고 언제 풀렸나 / 로그 항목으로 찾기 / 백업으로 되살리기 |
| `monitor/access-log.test.js`, `monitor/mw-logs.test.js` | 접속 로그 읽기(저절로 · 직접 정한 형식 · 이상한 줄) / 미들웨어에 로그 잇기: 에러가 많은 주소, 앱의 요청 찾기, 5xx 알림, 권한, 형식을 바꾸면 다시 읽기 |
| `monitor/middleware.test.js` | 추가 → 값 → 알림 → 해소, 권한, 직접 만든 템플릿, 재시작 뒤 유지 |

### 실제 라이브러리로 하는 테스트 (선택)

OkHttp · Apache HttpClient · Tomcat · Flask · FastAPI 로 확인하는 테스트는 라이브러리가 있을 때만 돌고, 없으면 건너뜁니다. 저장소에는 라이브러리를 넣지 않습니다.

**도커로 한 번에**: 도커만 있으면 `npm run test:docker` 로 라이브러리와 서버를 모두 갖춰 전체 테스트를 돌립니다. 처음에는 이미지를 받느라 오래 걸립니다. 하나라도 건너뛰면 실패로 끝납니다. 파일 하나만 돌리려면 `npm run test:docker -- test/agent/mq.test.js`, 띄워 둔 서버를 내리려면 `docker compose -f docker-compose.test.yml down` 입니다. 버전은 `test/docker/` 에 있습니다.

직접 갖추려면:

- **Java**: `test/lib-java/` 폴더에 Maven Central 의 jar 를 둡니다 — `okhttp-4.12.0`, `okio-jvm-3.6.0`, `kotlin-stdlib-1.9.10`, `okhttp-3.14.9`, `okio-1.17.2`, `httpclient-4.5.14`, `httpcore-4.4.16`, `commons-logging-1.2`, `commons-codec-1.11`, `httpclient5-5.3.1`, `httpcore5-5.2.4`, `httpcore5-h2-5.2.4`, `slf4j-api-1.7.36`, `tomcat-embed-core-10.1.31`, `jakarta.annotation-api-2.1.1`
- **Python**: `python -m venv test/lib-python` 으로 가상 환경을 만들고 그 안에 `pip install flask requests fastapi uvicorn httpx aiohttp`

- **캐시 · 메시지 큐**: Redis · RabbitMQ · MongoDB · Kafka 를 띄우고(주소는 `WATCHING_TEST_REDIS` · `_RABBIT` · `_MONGO` · `_KAFKA`), 라이브러리의 자리를 `WATCHING_TEST_MQ_LIBS`(node_modules 폴더) · `WATCHING_TEST_PY`(파이썬 실행 파일) · `WATCHING_TEST_LIBS`(jar 폴더)로 알려 줍니다. 자세한 것은 각 테스트 파일의 맨 위에 있습니다

## 애플리케이션 붙이기 (Java · Node.js · Python)

대시보드의 "＋ 대상 추가"에서 종류를 고르면, 주소와 키가 채워진 명령이 나옵니다. 두 단계입니다.

1. **준비**: 애플리케이션 폴더에서 화면의 명령을 한 번 실행합니다. `watching` 폴더가 생깁니다.
2. **실행**: 늘 쓰던 실행 명령 앞에 `./watching/run` (윈도우는 `.\watching\run`)을 붙입니다.

```
./watching/run java -jar app.jar
./watching/run npm start
./watching/run gunicorn app:app
```

코드는 고치지 않습니다. 그만두려면 앞에 붙인 것을 빼고 `watching` 폴더를 지웁니다. `watching/watching.env`(윈도우는 `env.cmd`)에는 프로젝트 키가 들어 있습니다. git 에는 저절로 제외되지만, 다른 방법으로 폴더를 나눠 줄 때는 빼고 주세요.

- **Java**: 11 이상에서 기록합니다. 그보다 낮은 버전에서는 안내 한 줄만 남기고 애플리케이션은 평소처럼 뜹니다. Tomcat 은 `bin/setenv.sh`, JBoss(WildFly)는 `bin/standalone.conf` 로 붙입니다(화면에 나옵니다).
- **브라우저 화면과 잇기**: 웹페이지에 브라우저 스크립트를 넣어 두면, 화면에서 부른 요청이 서버 쪽 기록과 저절로 이어집니다. 서버의 에이전트가 응답의 `Server-Timing` 에 요청 번호를 적는 방식입니다. 끄기: `WATCHING_RUM_LINK=0`.
- **로그**: 콘솔에 찍는 로그를 저절로 모으고, 그 줄을 남긴 요청과 이어 줍니다 (Java 의 Logback · Log4j2 · java.util.logging, Node.js 의 console · pino · winston · morgan, Python 의 logging · print). 파일에만 남기는 로그는 서버 에이전트가 읽게 합니다. 끄기: `WATCHING_LOGS=0`
- **실제로 돌려 확인한 것**: Spring Boot 3.3(JDK 21) · 2.7(JDK 11, systemd 서비스), Tomcat 10.1(JSP · 서블릿), WildFly 42(서블릿 · JAX-RS · EJB), Express(CommonJS · ESM), Flask · Django(gunicorn), FastAPI(uvicorn). DB 드라이버: PostgreSQL JDBC, pg, mysql2, psycopg(비동기 포함), asyncpg(SQLAlchemy 포함), PyMySQL, aiomysql

### 함수 흐름: API → 함수 → SQL

요청 상세에서 요청 하나가 부른 함수를 **부른 순서와 깊이 그대로** 봅니다. 줄마다 걸린 시간과 소스 위치(파일:줄)가 나오고, 다른 서비스로 넘어간 호출은 그 서비스의 함수와 SQL 까지 이어집니다. 실패한 요청은 예외가 시작된 함수를 짚어 줍니다.

- **내 코드만** 기록합니다. 라이브러리와 프레임워크 안쪽은 뺍니다. 값을 돌려주기만 하는 아주 짧은 함수도 뺍니다.
- 같은 함수를 되풀이해 부르면 한 줄에 횟수로 묶습니다. 요청 하나에 300줄, 시간을 재는 호출 5,000번까지만 적습니다.
- 방식: Java 는 클래스를 읽을 때 바이트코드에, Node.js 는 파일을 읽을 때 소스에 시간 재는 코드를 넣고, Python 은 `sys.monitoring`(3.12 이상)을 씁니다.

| 환경 변수 | 뜻 |
|---|---|
| `WATCHING_METHODS=0` | 함수 흐름을 끕니다 (요청 · SQL · 외부 호출은 그대로) |
| `WATCHING_METHODS=com.shop.*` | 적어 준 것만 기록합니다 (Java 는 패키지 · 클래스, Node.js · Python 은 파일이나 함수 이름). 쉼표로 여러 개 |
| `WATCHING_METHODS_IGNORE=...` | 적어 준 것은 뺍니다 |

한계: Python 3.11 이하와 JDK 24 이상에서는 함수 흐름이 나오지 않습니다. Node.js 의 ESM(`import`) 앱은 22.15 이상이 필요합니다. Java 에서 다른 스레드로 넘긴 일(@Async, CompletableFuture)은 그 요청에 이어지지 않습니다. JDK 에 들어 있는 간이 서버(`com.sun.net.httpserver`)에서 답을 다른 스레드로 미루는 요청은 처음 스레드가 돌아온 때까지만 잽니다 (Tomcat · Jetty · Undertow 같은 서블릿 서버는 답이 나갈 때까지 잽니다).

### 요청 정보: 어떤 요청이 어떻게 왔나

요청 상세의 맨 위에서 실제 주소와 넘어온 값, 응답 코드, 헤더, 누가 불렀는지를 봅니다. 여러 서비스를 거친 요청은 서비스끼리 부른 모습을 그림으로 이어 보여 줍니다. 설정하지 않아도 나옵니다.

비밀번호 · 토큰 · 쿠키 · 이메일 · 전화번호 · 카드번호는 **애플리케이션 안에서 `***` 로 가린 뒤에** 보냅니다. 그래도 주소에 남기면 안 되는 값이 있으면 아래 설정으로 더 가리거나 끕니다.

| 환경 변수 | 뜻 |
|---|---|
| `WATCHING_HTTP_DETAIL=0` | 요청 정보를 남기지 않습니다 |
| `WATCHING_HTTP_BODY=1` | 보낸 본문(폼 · JSON)의 값도 가려서 남깁니다. 개인정보가 들어 있기 쉬워 기본은 끔입니다. Java 는 폼으로 보낸 값만 남깁니다 |
| `WATCHING_HTTP_MASK=nickname,memo` | 더 가릴 값의 이름 |

### 요청 하나를 보는 화면

요청 목록에서 줄을 누르면 열립니다. 분포도에서 여러 건을 고르면 위에 목록, 아래에 상세가 나오고, 그 사이 경계선을 위아래로 끌어 크기를 나눕니다 (두 번 누르면 처음 크기). 여러 서비스를 거친 요청만 보려면 **요청 찾기**에서 **⇄ 멀티 트랜잭션**을 누릅니다. 상세는 탭으로 나눠 봅니다.

| 탭 | 내용 |
|---|---|
| 한눈에 | 어디서 시간을 썼나, 가장 오래 걸린 곳, 실패한 까닭. 아래쪽에 이 요청에 대해 가진 값 모두(레코드 요약) |
| 실행 순서 | **트리**: 부른 관계대로 (API → 함수 → SQL → 외부 호출 → 그 서비스의 함수) / **표**: 실행된 순서대로 한 줄씩 (시작 · 갭 · 경과 · CPU, SQL 전체와 넣은 값) |
| 거쳐 간 서비스 | 멀티 트랜잭션. 요청이 둘 이상 이어졌을 때만 나오며 차트 · 테이블 · 트리로 봅니다. 메시지 큐로 보낸 일도 받은 쪽까지 이어짐. 서비스나 DB 를 누르면 이어진 것만 밝아지고 그곳에서 한 일이 아래에 나옵니다 (다시 누르기 · 빈 곳 · Esc 로 풀기, Ctrl+휠로 확대) |
| SQL · 호출 요약 | SQL · 함수 · HTTP 호출을 같은 것끼리 합친 횟수와 시간 |
| 로그 · 스택 | 이 요청이 남긴 로그 / 처리하는 동안 멈춰 있던 코드 자리(액티브 스택) |

"한눈에"가 아닌 탭에서는 위쪽 요약이 한 줄로 접힙니다.

### SQL · 스택 · 캐시와 메시지 큐 · 진단

Java · Node.js · Python 이 같은 이름을 씁니다.

| 환경 변수 | 뜻 |
|---|---|
| `WATCHING_SQL_PARAMS=1` | SQL 의 `?` 자리에 넣은 값을 남깁니다. 개인정보가 들어 있기 쉬워 기본은 끔입니다 |
| `WATCHING_SQL_RAW=1` | 값을 `?` 로 가리지 않은 SQL 원문을 남깁니다. 기본은 끔입니다 |
| `WATCHING_STACK_MS=1000` | 이 시간(ms)을 넘긴 요청이 지금 멈춰 있는 코드 자리(액티브 스택)를 뜹니다. `0` 이면 끔 |
| `WATCHING_MQ=0` | Redis · MongoDB · RabbitMQ · Kafka · Celery 를 기록하지 않습니다 |
| `WATCHING_PROFILE=0` | 상시 프로파일링을 끕니다. 켜 두어도 앱이 거의 쉬고 있으면 뜨지 않습니다 (Node.js) |
| `WATCHING_HOLD_MB=20` | 수집 서버에 닿지 않는 동안 앱의 메모리에 모아 둘 기록의 크기(MB, 어림). 넘으면 오래된 것부터 버립니다 (Node.js · Python) |
| `WATCHING_DIAG=0` | 화면에서 스레드 덤프 · 설정 보기 같은 진단을 실행하지 못하게 합니다 |

- 캐시와 메시지 큐는 **명령과 키의 모양만** 남깁니다(`user:1042` → `user:?`). 값 · 문서 · 메시지 내용은 남기지 않습니다.
- 메시지를 받는 쪽이 이어지는 방식: RabbitMQ 의 콜백, Spring 의 `@RabbitListener` · `@KafkaListener`, kafkajs, kafka-python 의 for 문, Celery. 직접 `poll` 을 되풀이하는 컨슈머는 메시지 하나의 처리가 어디까지인지 알 수 없어 이어지지 않습니다.

### 몰림 막기: 한꺼번에 처리할 수 정하기

애플리케이션의 "몰림 막기" 메뉴에서 켭니다. 정한 수는 **프로세스 하나마다** 따로 셉니다. 프로세스가 3개이고 10건으로 정하면 모두 합쳐 30건까지 들어갑니다.

gunicorn 의 기본 방식(sync)은 프로세스 하나가 한 번에 한 건만 처리하므로 2건 이상으로 정하면 걸릴 일이 없습니다. `--threads` 나 gevent · uvicorn 처럼 한 프로세스가 여러 건을 함께 처리할 때 쓸모가 있습니다.

## 웹서버의 로그: 어떤 주소에서 에러가 나나

상태 페이지에는 연결 수 같은 숫자뿐이고, 실패한 주소는 접속 로그에 있습니다. 로그를 이으면 웹서버 화면에 실패한 요청 수, 에러가 많은 주소, 에러 로그가 나오고, "앱에서 보기"로 그 요청을 처리한 애플리케이션의 기록이 열립니다.

1. 웹서버가 도는 PC 의 서버 에이전트가 로그 파일을 읽게 합니다. `watching.conf` 에 `"logs": ["/var/log/nginx/access.log", "/var/log/nginx/error.log"]` 처럼 적고 에이전트를 다시 시작합니다.
2. 대시보드에서 그 웹서버의 **연결 설정 → 로그** 에 파일이 나타나면 **잇기** 를 누릅니다.

- **로그 형식**: 공통 접속 기록 형식 · JSON · `이름=값` 은 저절로 알아봅니다. 직접 정한 형식은 웹서버 설정의 줄(`log_format …` · `LogFormat …` · `#Fields: …`)을 붙여 넣고, 그 밖의 것은 로그 한 줄에서 값 자리를 `<status>` 처럼 바꿔 적습니다. 저장하기 전에 최근 줄로 확인합니다.
- **응답시간**: 웹서버가 로그에 남기게 해야 나옵니다. 넣을 줄은 같은 화면에 있습니다.
- **앱의 요청 찾기**: 로그에 추적 번호가 있으면 정확히 그 요청을, 없으면 같은 주소 · 같은 응답 코드로 비슷한 시각에 온 요청을 보여 줍니다. 번호를 남기는 방법도 같은 화면에 있습니다.
- **알림**: 로그를 이으면 "서버 에러(5xx)가 많음"이 켜집니다 (최근 1분 응답의 5% 초과). "알림 기준"에서 바꾸거나 끕니다.
- 웹서버에 새로 설치하는 것은 없고, 세는 일은 수집 서버가 합니다. 한 서버에서 10초에 3,000줄까지 받으며, 넘으면 화면에 알립니다.
- 새 제품의 안내(파일 자리 · 형식)는 템플릿 파일의 `logs` 에 적습니다.

## DB · 네트워크 장비

화면의 명령 한 줄이 서비스로 설치하므로 재부팅해도 저절로 다시 켜집니다 (`install.sh --db` · `--snmp`, 윈도우는 `install.ps1 -Db` · `-Snmp`). 같은 PC 에서 다른 DB 나 장비로 한 번 더 실행하면 목록에 더해지고, `--remove <이름>` 으로 하나만 뺍니다.

리눅스에서 systemd 서비스로 설치한 에이전트는 CPU 를 코어 하나의 절반, 메모리를 300MB 까지만 씁니다. 전에 설치한 서버는 설치 명령을 다시 실행해야 적용됩니다. 바꾸려면 `systemctl edit <서비스 이름>` 을 씁니다.

## 보관 기간과 되살리기

"관리 → 수집 서버"에서 무엇을 얼마나 둘지 고릅니다. 요청 한 건 한 건은 기본 6시간(최대 7일), 1초 단위 지표와 DB · 미들웨어 기록은 7일, 5분 평균은 400일, 로그는 3일입니다.

백업으로 되살릴 때는 수집 서버를 끄고 실행합니다. 지금 파일은 이름을 바꿔 남겨 두므로 되돌아갈 수 있습니다.

```
node collector/restore.js          # 있는 백업 보기
node collector/restore.js latest   # 가장 최근 백업으로
```

## 수집 서버 두 대로 운영하기 (이중화)

한 대가 죽어도 모니터링이 이어지게 하려면 컴퓨터를 한 대 더 준비합니다.

1. 대시보드의 **관리 → 수집 서버 → 이중화** 에서 **예비 서버 연결하기** 를 누릅니다.
2. 두 번째 컴퓨터에 이 폴더를 복사하고, 화면에 나온 명령을 실행합니다. (`node collector/join.js <주 서버 주소> <한 번 쓰는 코드>`)
3. 화면이 "따라오는 중"으로 바뀌면 끝입니다. 두 번째 컴퓨터에서도 다음부터는 평소처럼 `node collector/server.js` 로 켭니다.

- 주 서버가 죽으면 10~15초 뒤 예비 서버가 이어받습니다. 에이전트는 예비 서버의 주소를 저절로 배우므로 고칠 것이 없습니다.
- 에이전트가 예비 서버의 주소를 배우기 전에(또는 다시 켜진 직후에) 주 서버가 꺼져 있으면 찾아갈 곳을 모릅니다. 그런 경우까지 대비하려면 `WATCHING_URL=http://주서버:7700,http://예비서버:7700` 처럼 두 주소를 쉼표로 이어 적습니다.
- 예비 서버 컴퓨터의 네트워크만 끊겨 잠시 따로 움직인 경우에는, 다시 이어졌을 때 계속 받아 온 원래 주 서버가 자리를 지킵니다.
- 네트워크가 둘로 갈라져 양쪽에 에이전트가 있으면 두 서버가 따로 받게 되고, 다시 이어지면 나중에 이어받은 쪽의 기록이 남습니다. 물러난 쪽의 기록은 `watching-before-standby.db` 에 보관됩니다.
- 백업 파일로 되살릴 때는 먼저 이중화를 끄세요. 켜 둔 채로 되살리면 예비 서버의 기록이 우선합니다.
- 주 서버가 죽기 직전 1~2초의 기록은 빠질 수 있습니다. 화면에서 직접 넘길 때는 빠지지 않습니다.
- 주 서버가 자체 서명 인증서로 HTTPS 를 쓰면, 예비 서버의 인증서는 주 서버가 발급해 줍니다.
- 브라우저 스크립트까지 이어지게 하려면 앞에 로드밸런서를 두고 `/health?active=1` 이 200 인 쪽으로 보냅니다.
- 여러 대가 양을 나눠 받는 구조는 아닙니다. 한 대가 모두 받고, 다른 한 대는 따라 적습니다.

## 수집 서버의 구성

`collector/` 바로 아래에는 직접 실행하는 명령과 저장 위치만 있고, 나머지 코드는 맡은 일별로 하위 폴더에 있습니다.

| 위치 | 맡은 일 |
|---|---|
| `server.js` | 시작점: 아래 모듈을 잇고 주기 작업과 HTTP 서버를 켠다 |
| `join.js`, `restore.js`, `make-cert.js` | 명령: 예비 서버로 연결 / 백업으로 되살리기 / HTTPS 인증서 만들기 |
| `templates/*.json` | 미들웨어 제품별 템플릿. 제품마다 파일 하나. 직접 만든 것은 `collector/data/templates/` 에 넣는다 |
| `project.json`, `data/` | 프로젝트 키와 수집 데이터 (처음 실행할 때 생기고 저장소에 올리지 않음) |
| `core/` | 바탕: 시작 설정(`config`), 폴더와 설치 파일의 위치(`paths`), 대상 목록 · 권한 · 실시간 연결(`core`), 밖에서 온 값 다듬기(`clean`), 최근 기록 줄이기(`live`), 별칭 · 묶음 · 메모(`meta`), 에이전트 버전(`agents`) |
| `http/` | 주소별 처리: 로그인(`auth`)과 권한 검사(`http-access`, 한 곳에서만 한다), 에이전트용(`http-agent`), 조회(`http-read`), 설정 변경(`http-admin`), 압축해 보내기(`send`) |
| `store/` | 저장 파일(`storage`), 알림을 "언제 나서 언제 풀렸나"로 묶기(`incidents`) |
| `ingest/` | 받기: 에이전트 데이터(`ingest`), OpenTelemetry(`otel`, `otel-more`, `otlp-proto`), 로그(`logs`, `logfields`) |
| `monitor/` | 감시: URL · 포트(`urlmon`, `url-probe`), 정기 작업(`jobmon`), 미들웨어(`mwmon`, `prom`, `templates`), DB(`dbmon`), 네트워크 장비(`netmon`), 프로세스(`procs`) |
| `browser/` | 브라우저: 수신(`rum`), 소스맵(`sourcemap`), 접속 지역(`geo`) |
| `app/` | 애플리케이션: 통계(`stats`), 몰리는 요청 막기(`control`), 프로파일(`profiles`), 배포 비교(`releases`), 추적 다듬기(`trace`), 부른 쪽(`caller`), 같은 예외 묶기(`errkey`) |
| `alert/` | 알림: 판단(`alerts`), 기준(`rules`), 고를 수 있는 지표(`custom-metrics`), 이상 탐지(`anomaly`), 웹훅 · 메일(`mailer`, `mail-template`) |
| `report/` | 보고서(`report`, `report-kinds`), 예방 점검(`checkup`) |
| `ha/` | 이중화: 주 서버 쪽(`ha`), 예비 서버로 돌 때(`standby`), 저장 내용 따라 적기(`ha-log`), 두 서버 사이의 암호화 통신(`ha-net`) |
| `ops/` | 운영: 감사 기록 · 사용량(`ops`), 상태 확인 주소(`/health`) · 살아 있다는 신호 · 백업 · 인증서 만료 확인(`upkeep`, `backup-worker`) |

## 화면의 구성

`web/` 바로 아래에는 처음 여는 파일(`index.html`, `login.html`, `app.js`, `login.js`, `look.js`)만 있고, 화면은 메뉴별로 `web/views/` 아래에 있습니다. 새 화면을 더할 때는 파일을 알맞은 폴더에 넣고 `index.html` 맨 아래에 `<script>` 한 줄을 더합니다. 파일끼리 같은 이름 공간을 쓰므로 읽는 순서를 지켜야 합니다.

| 위치 | 화면 |
|---|---|
| `app/` | 애플리케이션: 요청 상세, 실행 순서, 처리 중인 요청, 통계, 몰림 막기, 런타임, 프로파일, 배포 비교, 로그 |
| `browser/`, `server/`, `db/` | 브라우저(다시 보기 포함) / 서버의 프로세스 · 연결 · 디스크 / 데이터베이스 |
| `infra/` | URL · 포트, 네트워크 장비, 정기 작업, 미들웨어 |
| `alert/`, `report/` | 알림 기록 · 조건 · 브라우저 알림 / 보고서 · 예방 점검 · 내 대시보드 · 지표 탐색 · 상황판 |
| `admin/` | 대상 추가, 에이전트, 수집 서버, 이중화, 프로젝트, API 키, 빠른 찾기 |
| `roadmap/` | 개발 항목, 제품 비교 |

## 에이전트의 구성

| 위치 | 내용 |
|---|---|
| `server-agent.js`, `db-agent.js`, `snmp-agent.js` | 직접 실행하는 에이전트: 서버 / DB / 네트워크 장비 |
| `node/`, `python/`, `java/` | 애플리케이션에 붙는 에이전트. Node.js 는 `--require <폴더>/agent/node/auto.js` |
| `browser/` | 웹페이지에 넣는 스크립트와 화면 다시 보기 |
| `install/` | 설치 스크립트 |

내려받는 주소(`/install/auto.js` 등)는 폴더와 상관없이 그대로입니다. 이미 설치된 에이전트의 자동 업데이트가 이 주소를 쓰기 때문입니다. 주소와 파일을 잇는 표는 `collector/core/paths.js` 에 있습니다.
