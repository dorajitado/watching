#!/bin/sh
# Watching 애플리케이션 연결 (리눅스 · macOS). 수집 서버가 이 파일을 내려 준다. 관리자 권한은 필요 없다.
#
#   준비:  curl -fsSL -H "x-watching-key: <키>" <수집 서버>/attach.sh | sh -s -- --name <이름>
#   실행:  ./watching/run <평소 쓰던 실행 명령>      예) ./watching/run java -jar app.jar
#
# 하는 일: 지금 폴더에 watching 폴더를 만들어 에이전트 파일과 실행 도우미(run)를 둔다. 애플리케이션 파일은 건드리지 않는다.
# 지우기:  watching 폴더를 지우고 실행 명령을 원래대로 되돌린다.
#
# 옵션
#   --name <이름>   대시보드에 나올 애플리케이션 이름 (필수)
#   --key <키>      프로젝트 키 (기본: 이 파일을 받을 때 쓴 키)
#   --url <주소>    수집 서버 주소 (기본: 이 파일을 받은 주소)
#   --dir <폴더>    만들 폴더 (기본: ./watching)
#   --ca <파일>     수집 서버가 자체 서명 인증서(HTTPS)를 쓸 때 그 인증서 파일
#   --shared        설정 파일을 누구나 읽게 둔다 (도커 이미지처럼 설치한 계정과 실행하는 계정이 다를 때)
set -e

URL="__URL__"
PEERS="__PEERS__" # 예비 수집 서버의 주소 (있을 때만 채워진다)
case "$PEERS" in http*) PEERS=",$PEERS" ;; *) PEERS="" ;; esac
KEY="__KEY__"
NAME=""
DIR="watching"
CA=""
SHARED=""
case "$KEY" in __*) KEY="" ;; esac

while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --key) KEY="$2"; shift 2 ;;
    --url) URL="$2"; shift 2 ;;
    --dir) DIR="$2"; shift 2 ;;
    --ca) CA="$2"; shift 2 ;;
    --shared) SHARED=1; shift ;;
    *) echo "모르는 옵션: $1" >&2; exit 1 ;;
  esac
done
URL="${URL%/}"

[ -n "$NAME" ] || { echo "이름이 필요합니다. 명령 끝에 --name <이름> 을 붙여 주세요 (예: --name order-api)." >&2; exit 1; }
[ -n "$DIR" ] || { echo "--dir 에 폴더 이름이 필요합니다." >&2; exit 1; }
case "$NAME" in
  *[\ \"\'\`\$\\\<\>]*) echo "이름에는 띄어쓰기와 따옴표 · \$ · \\ · < > 를 쓸 수 없습니다: $NAME" >&2; exit 1 ;;
esac
[ -z "$CA" ] || [ -f "$CA" ] || { echo "인증서 파일이 없습니다: $CA" >&2; exit 1; }

# 내려받기: curl → wget → python3 → node 순으로 있는 것을 쓴다
get() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL ${CA:+--cacert "$CA"} -H "x-watching-key: $KEY" "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -q ${CA:+--ca-certificate="$CA"} --header="x-watching-key: $KEY" "$1" -O "$2"
  elif command -v python3 >/dev/null 2>&1; then W_URL="$1" W_KEY="$KEY" W_OUT="$2" W_CA="$CA" python3 -c 'import os,ssl,urllib.request as u
e=os.environ; c=ssl.create_default_context(cafile=e["W_CA"] or None) if e["W_URL"].startswith("https") else None
open(e["W_OUT"],"wb").write(u.urlopen(u.Request(e["W_URL"],headers={"x-watching-key":e["W_KEY"]}),context=c).read())'
  elif command -v node >/dev/null 2>&1; then NODE_EXTRA_CA_CERTS="$CA" W_URL="$1" W_KEY="$KEY" W_OUT="$2" node -e 'const e=process.env;fetch(e.W_URL,{headers:{"x-watching-key":e.W_KEY}}).then(async r=>{if(!r.ok)throw new Error(r.status);require("fs").writeFileSync(e.W_OUT,Buffer.from(await r.arrayBuffer()))}).catch(x=>{console.error(String(x.message));process.exit(1)})'
  else echo "curl 이나 wget 이 필요합니다." >&2; return 1; fi
}

mkdir -p "$DIR/auto" "$DIR/vendor" || { echo "폴더를 만들 수 없습니다: $DIR (쓰기 권한을 확인하세요)" >&2; exit 1; }
DIR="$(cd "$DIR" && pwd)"
one() {
  get "$URL/install/$1" "$DIR/$2.new" || { echo "내려받지 못했습니다: $URL/install/$1 — 수집 서버 주소와 키를 확인하세요." >&2; exit 1; }
  mv -f "$DIR/$2.new" "$DIR/$2"
}
one auto.js auto.js
one tracer.js tracer.js
one methods.js methods.js
one reqinfo.js reqinfo.js
one mq.js mq.js
one vendor/acorn.js vendor/acorn.js
one watching-agent.jar watching-agent.jar
one python/watching_agent.py watching_agent.py
one python/watching_run.py watching_run.py
one python/sitecustomize.py auto/sitecustomize.py
if [ -n "$CA" ]; then cp -f "$CA" "$DIR/ca.pem"; fi

# 설정. 키가 들어 있으므로 소유자만 읽게 한다. systemd 의 EnvironmentFile, docker 의 --env-file 로도 쓸 수 있는 모양이다.
( umask 077
  { echo "WATCHING_APP=$NAME"; echo "WATCHING_URL=$URL$PEERS"; echo "WATCHING_KEY=$KEY"; if [ -n "$CA" ]; then echo "WATCHING_CA=$DIR/ca.pem"; fi; } > "$DIR/watching.env.new"
  mv -f "$DIR/watching.env.new" "$DIR/watching.env" )
if [ -n "$SHARED" ]; then chmod 755 "$DIR" "$DIR/auto" "$DIR/vendor"; chmod 644 "$DIR"/*.* "$DIR/auto/sitecustomize.py" "$DIR/vendor/acorn.js"; fi
# 키가 git 저장소에 섞여 올라가지 않게 이 폴더를 통째로 제외한다
echo '*' > "$DIR/.gitignore"

# 환경 변수를 켜는 부분. Tomcat 의 setenv.sh 처럼 실행 명령을 바꿀 수 없는 곳에서는 이 파일을 불러 쓴다:  . /경로/watching/env.sh
{
  echo "W_DIR='$DIR'"
  cat <<'ENVSH'
[ -n "$WATCHING_HOME" ] && W_DIR="$WATCHING_HOME"
# 준비한 계정과 실행하는 계정이 다르면 파일을 못 읽을 수 있다. 그대로 붙이면 java 와 node 가 켜지지 않으므로,
# 하나라도 못 읽으면 이유를 알리고 붙이지 않는다 (애플리케이션은 평소처럼 켜진다)
for w_k in watching.env auto.js tracer.js methods.js reqinfo.js mq.js vendor/acorn.js watching-agent.jar auto/sitecustomize.py watching_agent.py; do
  [ -r "$W_DIR/$w_k" ] && continue
  echo "[watching] 파일을 읽을 수 없어 모니터링을 붙이지 못했습니다: $W_DIR/$w_k — 애플리케이션을 실행하는 계정($(id -un 2>/dev/null))이 읽을 수 있게 해 주세요. 예) sudo chown -R $(id -un 2>/dev/null) $W_DIR" >&2
  unset W_DIR w_k
  return 0
done
# watching.env 의 값을 넣는다. 이미 정해 둔 환경 변수가 있으면 그것을 쓴다.
while IFS='=' read -r w_k w_v || [ -n "$w_k" ]; do
  case "$w_k" in
    *[!A-Z_]*|'') ;;
    WATCHING_*) eval "[ -n \"\${$w_k:-}\" ] || { $w_k=\"\$w_v\"; export $w_k; }" ;;
  esac
done < "$W_DIR/watching.env"
[ -z "$WATCHING_CA" ] || export NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-$WATCHING_CA}"
# 언어마다 정해진 환경 변수로 에이전트를 붙인다. 쓰지 않는 언어의 것은 아무 일도 하지 않는다.
case " ${NODE_OPTIONS:-} " in *"$W_DIR/auto.js"*) ;; *) export NODE_OPTIONS="--require \"$W_DIR/auto.js\"${NODE_OPTIONS:+ $NODE_OPTIONS}" ;; esac
case " ${JAVA_TOOL_OPTIONS:-} " in *"$W_DIR/watching-agent.jar"*) ;; *) export JAVA_TOOL_OPTIONS="-javaagent:\"$W_DIR/watching-agent.jar\"${JAVA_TOOL_OPTIONS:+ $JAVA_TOOL_OPTIONS}" ;; esac
case ":${PYTHONPATH:-}:" in *":$W_DIR/auto:"*) ;; *) export PYTHONPATH="$W_DIR/auto${PYTHONPATH:+:$PYTHONPATH}" ;; esac
unset W_DIR w_k w_v
ENVSH
} > "$DIR/env.sh"

cat > "$DIR/run" <<'RUN'
#!/bin/sh
# 평소 쓰던 실행 명령 앞에 이 파일을 붙이면 Watching 이 함께 켜진다.   예) ./watching/run java -jar app.jar
WATCHING_HOME="$(cd "$(dirname "$0")" && pwd)"
if [ $# -eq 0 ]; then
  echo "뒤에 평소 쓰던 실행 명령을 그대로 적어 주세요."
  echo "  예) $0 java -jar app.jar"
  echo "  예) $0 npm start"
  echo "  예) $0 gunicorn app:app"
  exit 1
fi
. "$WATCHING_HOME/env.sh"
unset WATCHING_HOME
exec "$@"
RUN
chmod 755 "$DIR/run"
chmod 644 "$DIR/env.sh"

SHOW="$DIR/run"
[ "$DIR" = "$(pwd)/watching" ] && SHOW="./watching/run"
echo
echo "준비됐습니다. 이름: $NAME · 폴더: $DIR"
echo
echo "이제 평소 쓰던 실행 명령 앞에 $SHOW 을 붙여 애플리케이션을 다시 켜세요."
echo "  예) $SHOW java -jar app.jar"
echo "  예) $SHOW npm start"
echo "  예) $SHOW gunicorn app:app"
echo
echo "붙으면 애플리케이션 로그에 \"[watching] 수집 서버에 연결됨\" 이 나옵니다."
