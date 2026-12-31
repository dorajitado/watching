#!/bin/sh
# watching-agent.jar 를 다시 만든다. JDK 11~23 의 javac · jar 가 필요하다 (외부 라이브러리는 쓰지 않는다).
#   sh build.sh
set -e
cd "$(dirname "$0")"
OUT="${TMPDIR:-/tmp}/watching-agent-build-$$"
rm -rf "$OUT"
mkdir -p "$OUT"
# 바이트코드를 고치는 도구는 JDK 안에 들어 있는 것을 쓴다. 컴파일할 때만 그 패키지를 보이게 한다.
javac -nowarn -Xlint:-options -encoding UTF-8 -source 11 -target 11 \
  --add-exports java.base/jdk.internal.org.objectweb.asm=ALL-UNNAMED \
  -d "$OUT" WatchingAgent.java WatchingWeaver.java WatchingLogs.java watching/rt/Hooks.java watching/rt/Sql.java watching/rt/Gate.java
# 문지기(WatchingBoot)만 Java 8 용으로: 낮은 버전의 JVM 에서도 애플리케이션이 그대로 뜨게 한다
javac -nowarn -Xlint:-options -encoding UTF-8 --release 8 -d "$OUT" WatchingBoot.java
jar cfm watching-agent.jar manifest.txt -C "$OUT" .
rm -rf "$OUT"
echo "만들었습니다: $(pwd)/watching-agent.jar"
