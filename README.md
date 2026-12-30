# Watching

서버 · 애플리케이션 · 브라우저 · URL 을 한 화면에서 지켜보는 실시간 모니터링 도구입니다.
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
- 만든 기능과 남은 기능: 대시보드의 "개발 항목"
- OpenTelemetry 에이전트: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=<수집 서버>/v1/traces`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`, `OTEL_EXPORTER_OTLP_HEADERS=x-watching-key=<프로젝트 키>`

## 폴더

| 폴더 | 내용 |
|---|---|
| `collector/` | 수집 서버 (수신 · 저장 · 알림 · 로그인 · 대시보드 제공) |
| `agent/` | 서버 에이전트, 애플리케이션 자동 추적(Node.js), JVM 에이전트(`java/`), DB 에이전트(`db-agent.js` · PostgreSQL · MySQL), 네트워크 장비 에이전트(`snmp-agent.js` · SNMP v2c), 브라우저 스크립트, 설치 스크립트 |
| `web/` | 대시보드 화면 |
| `demo-app/` | 데모 쇼핑몰 |
| `vserver/`, `docker-compose.yml` | Docker 로 띄우는 연습용 가상 서버 (`.env.example` 을 `.env` 로 복사해 키를 넣음) |
