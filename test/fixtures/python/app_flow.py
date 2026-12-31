# 함수 흐름 · 로그 시험용 앱: A → B → C → D → E → D
import http.server
import json
import logging
import sqlite3
import sys

logging.basicConfig(level=logging.INFO, format='%(levelname)s %(message)s')
log = logging.getLogger('shop')
db = sqlite3.connect(':memory:', check_same_thread=False)
db.execute('CREATE TABLE t (id INT)')


def a(n):
    return b(n) + 1


def b(n):
    return c(n) + d(n) + e(n)


def c(n):
    return sum(i for i in range(n))


def d(n):
    db.execute('SELECT id FROM t WHERE id = 5').fetchall()
    return c(n)


def e(n):
    return d(n) + 1


def deep():
    raise ValueError('재고가 없습니다')


def boom():
    log.info('주문을 시작합니다')
    print('그냥 찍은 줄', flush=True)
    try:
        return deep()
    except ValueError:
        log.exception('주문 실패')
        raise


class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        try:
            body, code = str({'/flow': lambda: a(4), '/boom': boom}[self.path]()), 200
        except Exception as x:
            body, code = str(x), 500
        self.send_response(code)
        self.end_headers()
        self.wfile.write(body.encode('utf-8'))

    def log_message(self, *a):
        pass


s = http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), H)
print('READY', flush=True)
s.serve_forever()
