# 운영하기 {#ops}

수집 서버를 오래 안전하게 돌리는 방법입니다. 수집 서버가 도는 컴퓨터에서 하는 일이라 화면에는 없습니다.

## 포트, 저장 폴더 같은 설정 바꾸기 {#config}

환경 변수로 주고 수집 서버를 다시 켭니다. 따옴표로 적은 이름이 있는 것은 `collector/project.json` 에 적어도 됩니다.

| 환경 변수 | 뜻 | 기본값 |
|---|---|---|
| `WATCHING_PORT` | 포트 | 7700 |
| `WATCHING_HOST` 또는 `"host"` | 받을 주소. 다른 컴퓨터에서 받으려면 `0.0.0.0` | 이 PC 만 |
| `WATCHING_DATA` | 데이터를 저장할 폴더 | `collector/data` |
| `WATCHING_TLS=1` 또는 `"tls": true` | HTTPS 켜기 | 꺼짐 |
| `WATCHING_PUBLIC_URL` 또는 `"publicUrl"` | 알림에 넣을 대시보드 주소 | |
| `WATCHING_BACKUP_DIR` | 백업을 둘 폴더. 다른 디스크를 권합니다 | 데이터 폴더 안 |

포트나 폴더를 환경 변수로 바꿨으면 아래에 나오는 `restore.js`, `reset-password.js`, `make-cert.js` 도 **같은 환경 변수를 주고** 실행합니다. 주지 않으면 처음 폴더에서 찾습니다.

## 다른 서버에서 받기 (외부 수신 · HTTPS) {#remote}

처음 상태의 수집 서버는 자기 PC 안의 데이터만 받습니다.

1. `collector/project.json` 에 `"host": "0.0.0.0"` 을 넣고 다시 켭니다.
2. 방화벽에서 7700 포트를 엽니다. 키가 맞지 않는 데이터는 거부됩니다.
3. HTTPS 를 켭니다. 다른 PC 에서 대시보드에 로그인하려면 꼭 필요합니다.
   ```
   node collector/make-cert.js monitor.example.com 10.0.0.5
   ```
   접속할 이름이나 IP 를 모두 적고, `project.json` 에 `"tls": true` 를 넣어 다시 켭니다. 이 명령은 openssl 을 씁니다. 윈도우에서는 Git for Windows 를 설치하면 함께 들어옵니다.

**도커로 켰으면** `project.json` 대신 `docker-compose.yml` 을 고칩니다.

1. 인증서를 만듭니다.
   ```
   docker compose run --rm collector node collector/make-cert.js monitor.example.com 10.0.0.5
   ```
2. `WATCHING_ALLOW_HTTP` 줄을 지우고, 포트를 `"7700:7700"` 으로 바꾸고, `WATCHING_TLS` 와 `WATCHING_PUBLIC_URL` 줄을 켭니다. 주소에는 실제 이름이나 IP 를 적습니다.
3. `docker compose up -d` 로 다시 켭니다.

직접 만든 인증서라 브라우저에는 경고가 먼저 뜹니다. {add}의 설치 명령은 화면에 적힌 확인값과 인증서를 견준 뒤에 연결하도록 저절로 바뀝니다. 공인 인증서가 있으면 `WATCHING_TLS_CERT` 와 `WATCHING_TLS_KEY` 로 파일을 정합니다.

## HTTPS 프록시 뒤에 두기 {#proxy}

nginx 나 로드밸런서가 HTTPS 를 맡고 있으면 수집 서버를 `WATCHING_TRUST_PROXY=1` 로 켭니다. `project.json` 의 `"trustProxy"` 로도 됩니다.

```
location / {
  proxy_pass http://127.0.0.1:7700;
  proxy_http_version 1.1;
  proxy_set_header Host $http_host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_read_timeout 1h;
  client_max_body_size 20m;
}
```

화면의 값이 멈춰 있으면 `proxy_read_timeout` 이 빠졌는지 보세요.

## 백업과 되살리기 {#restore}

기록과 설정이 모두 파일 하나에 있습니다. {system}에서 정한 시각에 사본을 뜹니다. 되살릴 때는 수집 서버를 끄고 실행합니다.

```
node collector/restore.js          # 있는 백업 보기
node collector/restore.js latest   # 가장 최근 백업으로
```

지금 파일은 이름을 바꿔 남겨 두므로 되돌아갈 수 있습니다.

>! [이중화](#ha)를 쓰고 있으면 먼저 {system}에서 「이중화 끄기」를 누르세요. 끄지 않으면 예비 서버의 기록이 우선해 되살린 기록이 버려집니다.

## 비밀번호를 잊었을 때 {#password}

다른 관리자가 있으면 {users}의 「비밀번호 재설정」으로 임시 비밀번호를 만들어 줍니다. 관리자가 혼자라면 수집 서버가 도는 컴퓨터에서 실행합니다. 그 계정의 2단계 인증도 함께 꺼집니다.

```
node collector/reset-password.js          # 있는 계정 보기
node collector/reset-password.js 이름     # 임시 비밀번호 만들기
```

도커에서는 `docker compose exec collector node collector/reset-password.js 이름` 입니다.

## 예비 서버 두기 (이중화) {#ha}

한 대가 죽어도 모니터링이 이어지게 합니다.

1. 지금 서버가 다른 컴퓨터의 접속을 받게 합니다. 방법은 [다른 서버에서 받기](#remote)에 있습니다.
2. {system}의 "이중화"에서 「예비 서버 연결하기」를 누릅니다.
3. 두 번째 컴퓨터에 Node.js 22.5 이상을 설치하고 프로그램 폴더를 복사합니다. `collector/data` 와 `collector/project.json` 은 빼고 복사하세요. 기록이 있으면 연결 명령이 멈춥니다.
4. 복사한 폴더에서 화면에 나온 명령을 실행합니다.
5. 화면이 "따라오는 중"으로 바뀌면 끝입니다. 그 뒤로는 두 대 모두 평소처럼 켭니다.

주 서버가 죽으면 10~15초 뒤 예비 서버가 이어받습니다. 에이전트는 예비 서버의 주소를 저절로 배웁니다. 죽기 직전 1~2초의 기록은 빠질 수 있습니다. 여러 대가 양을 나눠 받는 구조는 아닙니다.

## 업데이트 {#update}

1. {system}에서 「지금 백업」을 누릅니다.
2. 프로그램 폴더에서 `git pull` 로 새 버전을 받고 수집 서버를 다시 켭니다. 도커는 `docker compose up -d --build` 입니다.
3. {agents}에서 옛 버전인 에이전트를 바꿉니다.

수집 서버가 꺼져 있는 동안 애플리케이션은 평소대로 돌아갑니다.

## 에이전트가 쓰는 자원과 개인정보 {#agentcost}

- 리눅스에서 서비스로 설치한 에이전트는 CPU 를 코어 하나의 절반, 메모리를 300MB 까지만 씁니다.
- 비밀번호, 토큰, 쿠키, 이메일, 전화번호, 카드번호는 **애플리케이션 안에서 가린 뒤에** 보냅니다.
- 로그, 에러 문구, 실행 명령, SQL 에 적힌 비밀번호와 토큰은 수집 서버가 **저장하기 전에** `***` 로 가립니다. `password=…` 처럼 이름이나 명령으로 알 수 있는 것만 가리며, 값만 덩그러니 적힌 것은 가리지 못합니다.
- 캐시와 메시지 큐는 명령과 키의 모양만 남기고 값은 남기지 않습니다.

| 애플리케이션의 환경 변수 | 뜻 |
|---|---|
| `WATCHING_METHODS=0` | 함수 흐름을 끕니다 |
| `WATCHING_LOGS=0` | 콘솔 로그를 모으지 않습니다 |
| `WATCHING_HTTP_DETAIL=0` | 요청의 주소 값과 헤더를 남기지 않습니다 |
| `WATCHING_HTTP_MASK=nickname,memo` | 더 가릴 값의 이름 |
| `WATCHING_SQL_PARAMS=1` | SQL 에 넣은 값을 남깁니다. 개인정보가 들어 있기 쉬워 처음에는 꺼져 있습니다 |
| `WATCHING_PROFILE=0` | 상시 프로파일링을 끕니다 |
| `WATCHING_DIAG=0` | 화면에서 진단을 실행하지 못하게 합니다 |

## 아직 확인하지 못한 것 {#unverified}

- 윈도우의 시작 작업 등록과 재부팅 뒤 자동 시작은 실제 윈도우에서 끝까지 확인하지 못했습니다.
- arm64 에서의 Node.js 자동 설치는 돌려 보지 못했습니다. Alpine 에서는 자동 설치가 되지 않으니 먼저 `apk add nodejs` 로 설치하세요.
- 공유기나 방화벽을 거치는 다른 PC 에서의 접속은 같은 PC 의 컨테이너로 대신 확인했습니다. GPU 는 윈도우와 NVIDIA 에서만 확인했습니다.
- IIS, Kafka, Elasticsearch, MongoDB, Docker 화면은 공식 문서의 형식을 흉내 낸 것으로 확인했습니다.
- Slack 은 실제 채널에서 받는 것을 확인하지 못했습니다. 「시험 전송」으로 먼저 확인하세요.
- 문자(SMS) 알림은 없습니다.
