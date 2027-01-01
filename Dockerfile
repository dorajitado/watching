# 수집 서버(대시보드 포함) 이미지. 쓰는 법: docker compose up -d --build  (docker-compose.yml)
# 에이전트는 지켜볼 서버에 따로 설치한다 (대시보드의 "대상 추가").
FROM node:22-alpine
# openssl 은 make-cert.js(자체 서명 인증서)가 쓴다
RUN apk add --no-cache openssl && mkdir /data && chown node:node /data
WORKDIR /app
COPY collector collector
COPY agent agent
COPY web web
# AI 조사가 사용법 질문에 답할 때 읽는다
COPY README.md ./
COPY docs/guide.html docs/
ENV NODE_ENV=production NODE_NO_WARNINGS=1 WATCHING_DOCKER=1 WATCHING_HOST=0.0.0.0 WATCHING_DATA=/data WATCHING_PROJECT_FILE=/data/project.json
USER node
VOLUME /data
EXPOSE 7700
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["node", "collector/ops/healthcheck.js"]
CMD ["node", "collector/server.js"]
