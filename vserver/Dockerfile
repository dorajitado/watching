# 가상 서버: 리눅스 위에 쇼핑몰 API(샘플 애플리케이션)와 모니터링 에이전트를 올린다.
FROM node:22-slim
WORKDIR /app
# 샘플 애플리케이션이 쓰는 PostgreSQL · MySQL 드라이버와 HTTP 클라이언트
RUN npm install --no-audit --no-fund pg@8 mysql2@3 axios@1
COPY agent/server-agent.js agent/tracer.js agent/auto.js agent/methods.js agent/reqinfo.js agent/mq.js agent/db-agent.js ./
COPY agent/vendor ./vendor
COPY vserver/shop-api.js vserver/pay-api.js vserver/loadgen.js ./
# 다섯 가지가 함께 돈다.
#   server-agent.js : 서버 자원 수집
#   loadgen.js      : 가짜 사용자
#   pay-api.js      : 결제 서비스. 쇼핑몰 API 가 부른다 → 주문 하나가 두 서비스를 거친다 (멀티 트랜잭션)
#   shop-api.js     : 쇼핑몰 API. "--require ./auto.js" 한 줄이 모니터링 연결의 전부다.
#   db-agent.js     : DB 안쪽 상태 (접속 수 · 락 · 느린 쿼리). 대시보드에 shop-db, points-db 로 나온다.
CMD ["sh", "-c", "node server-agent.js & node loadgen.js & WATCHING_APP=pay-api node --require ./auto.js pay-api.js & WATCHING_DBS=\"shop-db=$DATABASE_URL,points-db=$MYSQL_URL\" node db-agent.js & exec node --require ./auto.js shop-api.js"]
