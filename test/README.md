# 테스트와 데모

이 브랜치는 운영 코드(`main`)에 자동 테스트와 데모 앱을 더한 것입니다. 운영 코드는 여기서 고치지 않습니다.

- **새 테스트**: 이 브랜치의 `test/<갈래>/이름.test.js` 에 넣습니다. 갈래는 `agent` · `java` · `python` · `ai` · `collector` · `monitor` · `alert` · `ha` · `web` 이고, 넣으면 `npm test` 가 저절로 찾습니다. 시험용 앱과 자료는 `test/fixtures/` 에 둡니다.
- **main 을 고칠 때**: 고친 작업 브랜치를 이 브랜치에서 만든 임시 브랜치에 합쳐 `npm test` 를 돌립니다. main 에 들어간 뒤에는 `git merge origin/main` 으로 이 브랜치도 맞춥니다.
- 이 브랜치를 main 에 합치지 않습니다.

| 폴더 | 내용 |
|---|---|
| `test/` | 자동 테스트 |
| `demo-app/` | 데모 쇼핑몰 (7701)과 결제. 수집 서버를 켠 뒤 `npm run demo` |
| `vserver/`, `docker-compose.vserver.yml` | Docker 로 띄우는 연습용 가상 서버. `.env.example` 을 `.env` 로 복사해 키를 넣고 `docker compose -f docker-compose.vserver.yml up -d --build` |
| `agent/java/demo/`, `agent/java/DemoJava.java` | Java 에이전트를 시험하는 앱 |

## 돌리기

```
npm test            # 전체 (약 1분 반)
npm run test:quick  # 서버를 띄우지 않는 단위 테스트만 (1초)
npm run test:docker # 도커 안에서 전체. 실제 Redis · Kafka · Tomcat 등으로 하는 테스트까지 건너뛰지 않는다
```

테스트는 실행할 때마다 빈 포트에 시험용 수집 서버를 따로 띄우고 임시 폴더에 저장합니다. 돌고 있는 수집 서버와 그 데이터 · 프로젝트 키는 건드리지 않습니다. 따로 설치할 것은 없습니다 (Node.js 내장 `node:test`). 윈도우와 리눅스(도커, JDK 21 · Python 3.14)에서 모두 돌려 봤습니다.

| 파일 | 확인하는 것 |
|---|---|
| `ai/ai.test.js` | AI 조사: 가짜 LLM(`ai/llm.js`)으로 GPT · 제미나이 · 클로드 · Ollama · OpenAI 호환 방식의 여러 단계 조사, 권한, 가리기(SQL 의 값 포함), 다른 나라 말 고치기, 배포 먼저 보기, Oracle · SQL Server 읽기, 한도, 키 숨기기 |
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
| `web/map-view.test.js`, `monitor/call-map.test.js` | 호출 관계도: 여러 앱 잇기 · 같은 DB 는 상자 하나 · 서로 부르기 · 자리 잡기 / 같은 SQL 을 두 DB 에 보낼 때의 값, 통계와 같은지, 예전 저장 파일 |
| `web/alert-state-view.test.js` | 화면의 상태 판정: 켜진 알림이 있으면 정상으로 보이지 않는다 · 요청 상세의 탭은 다섯 이하 |
| `web/guide.test.js` | 사용자 가이드: 모든 화면에 설명이 있는지, 메뉴 · 단추 이름과 처음 기준값이 실제와 같은지, 사진이 있고 크기가 맞는지, 비밀 값이 없는지 |
| `agent/mq.test.js`, `python/python-messaging.test.js`, `java/java-messaging.test.js` | Redis · MongoDB · RabbitMQ · Kafka · Celery 추적. 아래 준비를 한 경우만 |
| `monitor/procs.test.js`, `agent/env-mask.test.js` | 프로세스 하나하나의 정보와 지난 시각 / 명령 · 환경 변수의 비밀 가리기 |
| `alert/incidents.test.js`, `monitor/logs.test.js`, `collector/restore.test.js` | 언제 났고 언제 풀렸나 / 로그 항목으로 찾기 / 백업으로 되살리기 |
| `monitor/access-log.test.js`, `monitor/mw-logs.test.js` | 접속 로그 읽기(저절로 · 직접 정한 형식 · 이상한 줄) / 미들웨어에 로그 잇기: 에러가 많은 주소, 앱의 요청 찾기, 5xx 알림, 권한, 형식을 바꾸면 다시 읽기 |
| `collector/account.test.js`, `collector/proxy.test.js` | 로그인 잠금 · 비밀번호 재설정 · 2단계 인증 · 비밀 파일 권한 / HTTPS 프록시 뒤에서의 접속, 다른 PC 에서 처음 설정 |
| `collector/space.test.js`, `alert/slack.test.js` | 전체 용량 상한 · 디스크 부족 · 에이전트 업데이트 서명 / Slack 글 모양 · 전송 간격 · 실패 이유 |
| `collector/secrets.test.js` | 글 속의 비밀번호 · 토큰 · 키 가리기: 가릴 것과 둘 것, JSON · SQL, 화면 · 알림 · 저장 파일, 보기 전용 계정의 주소, 느려지는 글 |
| `monitor/middleware.test.js` | 추가 → 값 → 알림 → 해소, 권한, 직접 만든 템플릿, 재시작 뒤 유지 |

## 실제 라이브러리로 하는 테스트 (선택)

OkHttp · Apache HttpClient · Tomcat · Flask · FastAPI 로 확인하는 테스트는 라이브러리가 있을 때만 돌고, 없으면 건너뜁니다. 저장소에는 라이브러리를 넣지 않습니다.

**도커로 한 번에**: 도커만 있으면 `npm run test:docker` 로 라이브러리와 서버를 모두 갖춰 전체 테스트를 돌립니다. 처음에는 이미지를 받느라 오래 걸립니다. 하나라도 건너뛰면 실패로 끝납니다. 파일 하나만 돌리려면 `npm run test:docker -- test/agent/mq.test.js`, 띄워 둔 서버를 내리려면 `docker compose -f docker-compose.test.yml down` 입니다. 버전은 `test/docker/` 에 있습니다.

직접 갖추려면:

- **Java**: `test/lib-java/` 폴더에 Maven Central 의 jar 를 둡니다 — `okhttp-4.12.0`, `okio-jvm-3.6.0`, `kotlin-stdlib-1.9.10`, `okhttp-3.14.9`, `okio-1.17.2`, `httpclient-4.5.14`, `httpcore-4.4.16`, `commons-logging-1.2`, `commons-codec-1.11`, `httpclient5-5.3.1`, `httpcore5-5.2.4`, `httpcore5-h2-5.2.4`, `slf4j-api-1.7.36`, `tomcat-embed-core-10.1.31`, `jakarta.annotation-api-2.1.1`
- **Python**: `python -m venv test/lib-python` 으로 가상 환경을 만들고 그 안에 `pip install flask requests fastapi uvicorn httpx aiohttp`

- **캐시 · 메시지 큐**: Redis · RabbitMQ · MongoDB · Kafka 를 띄우고(주소는 `WATCHING_TEST_REDIS` · `_RABBIT` · `_MONGO` · `_KAFKA`), 라이브러리의 자리를 `WATCHING_TEST_MQ_LIBS`(node_modules 폴더) · `WATCHING_TEST_PY`(파이썬 실행 파일) · `WATCHING_TEST_LIBS`(jar 폴더)로 알려 줍니다. 자세한 것은 각 테스트 파일의 맨 위에 있습니다
