# 테스트 실행 이미지: Node.js 22 · JDK 21 · Python 3.13 과, 실제 라이브러리로 하는 테스트가 찾는 라이브러리를 모두 담는다.
# 쓰는 법은 docker-compose.test.yml 맨 위에. 소스는 맨 나중에 넣어, 코드만 고치면 라이브러리는 다시 받지 않는다.

FROM maven:3.9-eclipse-temurin-21 AS java-libs
WORKDIR /w
COPY test/docker/pom.xml .
RUN mvn -B -q package

FROM node:22-trixie-slim AS node-libs
WORKDIR /w
COPY test/docker/node/package.json test/docker/node/package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM python:3.13-trixie AS python-libs
COPY test/docker/requirements.txt /tmp/
RUN python -m venv /app/test/lib-python && /app/test/lib-python/bin/pip install --no-cache-dir -r /tmp/requirements.txt

FROM python:3.13-trixie
COPY --from=eclipse-temurin:21-jdk /opt/java/openjdk /opt/java/openjdk
COPY --from=node:22-trixie-slim /usr/local/bin/node /usr/local/bin/node
ENV PATH=/opt/java/openjdk/bin:$PATH LANG=C.UTF-8
WORKDIR /app
COPY --from=java-libs /w/lib-java test/lib-java
COPY --from=python-libs /app/test/lib-python test/lib-python
COPY --from=node-libs /w/node_modules /opt/mq-libs/node_modules
ENV WATCHING_TEST_MQ_LIBS=/opt/mq-libs/node_modules WATCHING_TEST_PY=/app/test/lib-python/bin/python WATCHING_TEST_LIBS=/app/test/lib-java/messaging
COPY . .
ENTRYPOINT ["node", "test/docker/run.js"]
