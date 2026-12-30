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
- 만든 기능과 남은 기능: 대시보드의 "개발 항목"
- OpenTelemetry 에이전트: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=<수집 서버>/v1/traces`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`, `OTEL_EXPORTER_OTLP_HEADERS=x-watching-key=<프로젝트 키>`

## 폴더

| 폴더 | 내용 |
|---|---|
| `collector/` | 수집 서버 (수신 · 저장 · 알림 · 로그인 · 대시보드 제공) |
| `test/` | 자동 테스트 (`npm test`) |
| `agent/` | 서버 에이전트, 애플리케이션 자동 추적(Node.js), JVM 에이전트(`java/`), Python 에이전트(`python/`), DB 에이전트(`db-agent.js` · PostgreSQL · MySQL), 네트워크 장비 에이전트(`snmp-agent.js` · SNMP v2c), 브라우저 스크립트, 설치 스크립트 |
| `web/` | 대시보드 화면 |
| `demo-app/` | 데모 쇼핑몰 |
| `vserver/`, `docker-compose.yml` | Docker 로 띄우는 연습용 가상 서버 (`.env.example` 을 `.env` 로 복사해 키를 넣음) |

## 테스트

```
npm test            # 전체 (약 1분 반)
npm run test:quick  # 서버를 띄우지 않는 단위 테스트만 (1초)
```

테스트는 실행할 때마다 빈 포트에 시험용 수집 서버를 따로 띄우고 임시 폴더에 저장합니다. 돌고 있는 수집 서버와 그 데이터 · 프로젝트 키는 건드리지 않습니다. 따로 설치할 것은 없습니다 (Node.js 내장 `node:test`).

| 파일 | 확인하는 것 |
|---|---|
| `unit.test.js` | 밖에서 온 값 다듬기, 알림 기준의 틀 |
| `collector-security.test.js` | 스크립트 끼워 넣기, 잘못된 이름 · 묶음, 로그인 없는 접근, 다른 사이트의 요청 |
| `collector-access.test.js` | 계정별 권한, 프로젝트 분리, API 키, 대상 지우기 |
| `collector-ingest.test.js` | 수신, 통계, 알림과 해소, 프로세스 · 포트 · URL 감시 |
| `collector-storage.test.js` | 재시작 뒤 유지, 저장 파일 잠금, 꺼져 있던 사이의 알림 |
| `collector-smoke.test.js` | 모든 주소를 한 번씩 불러 서버 오류가 없는지 |
| `agent.test.js` | SQL 값 가리기, 에이전트가 붙은 앱의 예외 전달, ESM 앱, 서버 에이전트 |
| `java-agent.test.js` | Java 에이전트의 외부 호출 추적 (send · sendAsync · OkHttp). JDK 가 없으면 건너뜀 |
| `collector-upkeep.test.js` | 알림 재전송, 알림 잠시 끄기, 다시 켠 뒤의 "해소", 상태 확인 주소, 살아 있다는 신호, 백업, 알림 기록 조회, 시계 차이 · 늦은 기록, URL 내용 · 느림 확인 |
| `profile.test.js` | 상시 프로파일링: 수집 서버의 합치기 · 권한, 실제 Node.js · JVM 프로세스에서 CPU 를 쓰는 함수 찾기 |
| `python-agent.test.js` | Python 에이전트: 요청 · SQL · 외부 호출 · 프로파일. Python 이 없으면 건너뜀. Flask · FastAPI 는 아래 준비를 한 경우만 |
| `java-real-libs.test.js` | 실제 OkHttp · Apache HttpClient 로 외부 호출 추적. 아래 준비를 한 경우만 |
| `mw-templates.test.js` | 지표 글자 읽기와 계산, 기본 템플릿 전부를 제품별 가짜 페이지로 |
| `mw-alerts.test.js` | 미들웨어 알림: 지속 시간, 사라진 것, 줄어든 것 (시계를 흉내 냄) |
| `middleware.test.js` | 추가 → 값 → 알림 → 해소, 권한, 직접 만든 템플릿, 재시작 뒤 유지 |

### 실제 라이브러리로 하는 테스트 (선택)

OkHttp · Apache HttpClient · Flask · FastAPI 로 확인하는 테스트는 라이브러리가 있을 때만 돌고, 없으면 건너뜁니다. 저장소에는 라이브러리를 넣지 않습니다.

- **Java**: `test/lib-java/` 폴더에 Maven Central 의 jar 를 둡니다 — `okhttp-4.12.0`, `okio-jvm-3.6.0`, `kotlin-stdlib-1.9.10`, `okhttp-3.14.9`, `okio-1.17.2`, `httpclient-4.5.14`, `httpcore-4.4.16`, `commons-logging-1.2`, `commons-codec-1.11`, `httpclient5-5.3.1`, `httpcore5-5.2.4`, `httpcore5-h2-5.2.4`, `slf4j-api-1.7.36`
- **Python**: `python -m venv test/lib-python` 으로 가상 환경을 만들고 그 안에 `pip install flask requests fastapi uvicorn`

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

- **Java**: 11 이상에서 기록합니다. 그보다 낮은 버전에서는 안내 한 줄만 남기고 애플리케이션은 평소처럼 뜹니다. Tomcat 은 `bin/setenv.sh` 로 붙입니다(화면에 나옵니다).
- **로그**: Node.js 의 `console` 출력만 저절로 모읍니다. Java · Python 의 로그는 파일로 남기고 서버 에이전트가 읽게 합니다.
- **실제로 돌려 확인한 것**: Express(npm start), Flask(gunicorn), FastAPI, Tomcat 10.1(JSP · 서블릿), JDK 내장 서버. Django · PyMySQL · psycopg 는 코드만 있고 실행해 보지 못했습니다.

## 수집 서버의 구성

| 파일 | 맡은 일 |
|---|---|
| `server.js` | 시작점: 아래 모듈을 잇고 주기 작업과 HTTP 서버를 켠다 |
| `config.js` | 포트 · 프로젝트 키 · HTTPS 같은 시작 설정 |
| `core.js` | 대상 목록, 최근 데이터, 프로젝트, 계정별 권한, 실시간 연결 |
| `ingest.js` | 에이전트가 보낸 데이터 받기 |
| `alerts.js`, `rules.js`, `mailer.js` | 알림 판단, 알림 기준, 웹훅 · 메일 보내기 |
| `urlmon.js` | URL 모니터링 |
| `mwmon.js`, `prom.js` | 미들웨어(웹서버 · 메시지 큐 · 캐시 · 컨테이너): 상태 주소를 읽고 저장하고 알림 판단 / 지표 글자를 읽어 값으로 계산 |
| `templates.js`, `templates/*.json` | 제품별 템플릿 읽기와 검사 / 제품마다 파일 하나. 직접 만든 것은 `collector/data/templates/` 에 넣는다 |
| `http-access.js` | 로그인과 권한 검사 (한 곳에서만 한다) |
| `http-agent.js`, `http-read.js`, `http-admin.js` | 에이전트용 주소, 조회 API, 설정을 바꾸는 API |
| `upkeep.js`, `backup-worker.js` | 수집 서버 자신을 돌보는 일: 상태 확인 주소(`/health`), 살아 있다는 신호, 백업, 인증서 만료 확인 |
| `clean.js` | 밖에서 온 값을 다듬는 함수 |
| `storage.js`, `auth.js`, `rum.js`, `dbmon.js` … | 저장, 로그인, 브라우저, DB 등 기능별 모듈 |
