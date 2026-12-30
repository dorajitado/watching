#!/bin/sh
# Watching 서버 에이전트 설치 (리눅스). 수집 서버가 이 파일을 내려 준다.
#
#   설치:  curl -fsSL -H "x-watching-key: <키>" <수집 서버>/install.sh | sudo sh -s -- --key <키>
#   삭제:  같은 명령 끝에 --uninstall
#
# 옵션
#   --key <키>        프로젝트 키 (필수)
#   --name <이름>     대시보드에 나올 서버 이름 (기본: 호스트 이름)
#   --auto-update     수집 서버에 새 에이전트가 올라오면 스스로 교체 (기본: 끔)
#   --no-auto-update  자동 교체를 끈다 (다시 설치할 때, 켜 두었던 것을 끄려면)
#   --dir <폴더>      설치 폴더 (기본: /opt/watching-agent)
#   --url <주소>      수집 서버 주소 (기본: 이 파일을 받은 주소)
#   --ca <파일>       수집 서버가 자체 서명 인증서(HTTPS)를 쓸 때, 미리 받아서 확인한 인증서 파일
#   --install-node    Node.js 가 없거나 20 미만이면 nodejs.org 에서 받아 설치 폴더 안에 둔다 (시스템에는 설치하지 않음)
#
# 다시 설치할 때(업데이트 · 키 교체): watching.conf 에 직접 넣은 설정(logs · disks · dbs …)은 그대로 둔다.
#   수집 서버 주소와 키만 새로 적고, 서버 이름 · 자동 교체 · 인증서는 옵션을 준 경우에만 바꾼다.
set -e

URL="__URL__"
KEY=""
NAME="$(hostname 2>/dev/null || cat /etc/hostname 2>/dev/null || uname -n)"
DIR="/opt/watching-agent"
AUTO=false
NAME_SET=0
AUTO_SET=0
UNINSTALL=""
CA=""
GETNODE=""
UNIT="/etc/systemd/system/watching-agent.service"

while [ $# -gt 0 ]; do
  case "$1" in
    --key) KEY="$2"; shift 2 ;;
    --name) NAME="$2"; NAME_SET=1; shift 2 ;;
    --url) URL="$2"; shift 2 ;;
    --dir) DIR="$2"; shift 2 ;;
    --auto-update) AUTO=true; AUTO_SET=1; shift ;;
    --no-auto-update) AUTO=false; AUTO_SET=1; shift ;;
    --ca) CA="$2"; shift 2 ;;
    --install-node) GETNODE=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "모르는 옵션: $1" >&2; exit 1 ;;
  esac
done

# systemd 가 실제로 돌고 있는 서버인지 (컨테이너에는 보통 없다)
has_systemd() { command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; }

if [ -n "$UNINSTALL" ]; then
  if has_systemd && [ -f "$UNIT" ]; then
    systemctl disable --now watching-agent >/dev/null 2>&1 || true
    rm -f "$UNIT"
    systemctl daemon-reload
  fi
  [ -f "$DIR/agent.pid" ] && kill "$(cat "$DIR/agent.pid")" 2>/dev/null || true
  rm -rf "$DIR"
  echo "Watching 에이전트를 삭제했습니다."
  exit 0
fi

[ -n "$KEY" ] || { echo "--key <프로젝트 키> 가 필요합니다." >&2; exit 1; }
[ -z "$CA" ] || [ -f "$CA" ] || { echo "인증서 파일이 없습니다: $CA" >&2; exit 1; }

# 바깥(nodejs.org)에서 내려받기
fetch_out() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1"; elif command -v wget >/dev/null 2>&1; then wget -qO- "$1"; else return 1; fi
}
node_ok() { [ -n "$1" ] && [ -x "$1" ] && "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' 2>/dev/null; }

NODE="$(command -v node 2>/dev/null || true)"
node_ok "$NODE" || { [ -x "$DIR/node/bin/node" ] && NODE="$DIR/node/bin/node"; }
if ! node_ok "$NODE"; then
  if [ -z "$GETNODE" ]; then
    echo "Node.js 20 이상이 필요합니다. 직접 설치하거나, 같은 명령 끝에 --install-node 를 붙이면 설치 폴더 안에 받아서 씁니다." >&2
    exit 1
  fi
  case "$(uname -m)" in
    x86_64|amd64) ARCH=x64 ;;
    aarch64|arm64) ARCH=arm64 ;;
    *) echo "이 CPU($(uname -m))용 Node.js 는 자동으로 받을 수 없습니다. 직접 설치해 주세요." >&2; exit 1 ;;
  esac
  ldd --version 2>&1 | grep -qi musl && { echo "이 배포판(musl, 예: Alpine)은 자동 설치를 지원하지 않습니다. 패키지로 Node.js 를 설치해 주세요 (apk add nodejs)." >&2; exit 1; }
  BASE="https://nodejs.org/dist/latest-v22.x"
  SUMS="$(fetch_out "$BASE/SHASUMS256.txt")" || { echo "nodejs.org 에 연결할 수 없습니다. Node.js 를 직접 설치해 주세요." >&2; exit 1; }
  LINE="$(printf '%s\n' "$SUMS" | grep "linux-$ARCH.tar.gz\$" | head -n 1)"
  FILE="$(printf '%s' "$LINE" | awk '{print $2}')"
  SUM="$(printf '%s' "$LINE" | awk '{print $1}')"
  [ -n "$FILE" ] && [ -n "$SUM" ] || { echo "받을 Node.js 파일을 찾지 못했습니다." >&2; exit 1; }
  echo "Node.js 를 받습니다: $FILE"
  mkdir -p "$DIR"
  fetch_out "$BASE/$FILE" > "$DIR/node.tar.gz" || { echo "Node.js 를 내려받지 못했습니다." >&2; exit 1; }
  # 받은 파일이 nodejs.org 가 공개한 값과 같은지 확인한다
  echo "$SUM  $DIR/node.tar.gz" | sha256sum -c - >/dev/null 2>&1 || { rm -f "$DIR/node.tar.gz"; echo "내려받은 Node.js 파일이 손상되었거나 다릅니다 (확인값 불일치)." >&2; exit 1; }
  rm -rf "$DIR/node" && mkdir -p "$DIR/node"
  tar -xzf "$DIR/node.tar.gz" -C "$DIR/node" --strip-components=1 && rm -f "$DIR/node.tar.gz"
  NODE="$DIR/node/bin/node"
  node_ok "$NODE" || { echo "받은 Node.js 가 실행되지 않습니다." >&2; exit 1; }
  echo "Node.js $("$NODE" -v) 를 $DIR/node 에 두었습니다."
fi

# 내려받기: curl → wget → node 순으로 있는 것을 쓴다
get() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL ${CA:+--cacert "$CA"} -H "x-watching-key: $KEY" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- ${CA:+--ca-certificate="$CA"} --header="x-watching-key: $KEY" "$1"
  else
    NODE_EXTRA_CA_CERTS="$CA" W_URL="$1" W_KEY="$KEY" "$NODE" -e 'fetch(process.env.W_URL,{headers:{"x-watching-key":process.env.W_KEY}}).then(async r=>{if(!r.ok)process.exit(1);process.stdout.write(await r.text())}).catch(()=>process.exit(1))'
  fi
}

mkdir -p "$DIR"
get "$URL/install/server-agent.js" > "$DIR/server-agent.new.js" || { echo "에이전트를 내려받지 못했습니다. 수집 서버 주소($URL)와 키를 확인하세요." >&2; exit 1; }
"$NODE" --check "$DIR/server-agent.new.js" || { echo "내려받은 파일이 올바르지 않습니다." >&2; exit 1; }
mv -f "$DIR/server-agent.new.js" "$DIR/server-agent.js"
CAFILE=""
if [ -n "$CA" ]; then
  [ "$CA" = "$DIR/ca.pem" ] || cp -f "$CA" "$DIR/ca.pem"
  CAFILE="$DIR/ca.pem"
fi

# 설정 파일 (키가 들어 있으므로 소유자만 읽게 한다)
# 이미 있으면 새로 쓰지 않고 고친다: 관리자가 직접 넣은 설정은 그대로 두고, 설치 스크립트가 맡는 값만 바꾼다.
NAME="$(W_URL="$URL" W_KEY="$KEY" W_NAME="$NAME" W_NAME_SET="$NAME_SET" W_AUTO="$AUTO" W_AUTO_SET="$AUTO_SET" W_CA="$CAFILE" W_FILE="$DIR/watching.conf" "$NODE" -e '
  const fs = require("fs"), e = process.env, f = e.W_FILE;
  let old = null, bad = false;
  try { old = JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "")); } catch (x) { bad = fs.existsSync(f); }
  if (old !== null && (typeof old !== "object" || Array.isArray(old))) { bad = true; old = null; }
  if (bad) { fs.copyFileSync(f, f + ".bad"); fs.chmodSync(f + ".bad", 0o600); }
  const conf = Object.assign({}, old || {});
  conf.collector = e.W_URL;
  conf.key = e.W_KEY;
  if (e.W_NAME_SET === "1" || typeof conf.name !== "string" || !conf.name) conf.name = e.W_NAME;
  if (e.W_AUTO_SET === "1" || typeof conf.autoUpdate !== "boolean") conf.autoUpdate = e.W_AUTO === "true";
  if (e.W_CA) conf.ca = e.W_CA;
  fs.writeFileSync(f, JSON.stringify(conf, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(f, 0o600);
  const kept = Object.keys(conf).filter((k) => !["collector", "key", "name", "autoUpdate"].includes(k) && !(k === "ca" && e.W_CA));
  if (bad) console.error("기존 watching.conf 를 읽을 수 없어(JSON 형식 오류) watching.conf.bad 로 남기고 새로 만들었습니다.");
  else if (old) console.error("기존 watching.conf 를 고쳤습니다 (수집 서버 주소 · 키). 서버 이름: " + conf.name + ", 자동 교체: " + (conf.autoUpdate ? "켬" : "끔") + (kept.length ? "\n직접 넣은 설정은 그대로 두었습니다: " + kept.join(", ") : ""));
  process.stdout.write(conf.name);')" || { echo "설정 파일을 쓰지 못했습니다: $DIR/watching.conf" >&2; exit 1; }

if has_systemd; then
  cat > "$UNIT" <<EOF
[Unit]
Description=Watching server agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$NODE $DIR/server-agent.js
WorkingDirectory=$DIR
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now watching-agent >/dev/null
  systemctl restart watching-agent
  echo "설치 완료: 서비스 watching-agent 로 등록했습니다. (상태 확인: systemctl status watching-agent)"
else
  [ -f "$DIR/agent.pid" ] && kill "$(cat "$DIR/agent.pid")" 2>/dev/null || true
  cd "$DIR"
  nohup "$NODE" "$DIR/server-agent.js" >> "$DIR/agent.log" 2>&1 &
  echo $! > "$DIR/agent.pid"
  echo "설치 완료: systemd 가 없어 백그라운드로 실행했습니다. 재부팅하면 다시 실행해야 합니다. (로그: $DIR/agent.log)"
fi
echo "서버 이름 \"$NAME\" 으로 $URL 에 보내기 시작합니다. 대시보드의 서버 목록에 곧 나타납니다."
