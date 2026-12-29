# 가상 서버: 리눅스 위에 쇼핑몰 API(샘플 애플리케이션)와 모니터링 에이전트를 올린다.
FROM node:22-slim
WORKDIR /app
# 샘플 애플리케이션이 쓰는 PostgreSQL · MySQL 드라이버와 HTTP 클라이언트
RUN npm install --no-audit --no-fund pg@8 mysql2@3 axios@1
COPY agent/server-agent.js agent/tracer.js agent/auto.js ./
COPY vserver/shop-api.js vserver/loadgen.js ./
# 세 가지가 함께 돈다.
#   server-agent.js : 서버 자원 수집
#   loadgen.js      : 가짜 사용자·결제사
#   shop-api.js     : 쇼핑몰 API. "--require ./auto.js" 한 줄이 모니터링 연결의 전부다.
CMD ["sh", "-c", "node server-agent.js & node loadgen.js & exec node --require ./auto.js shop-api.js"]
