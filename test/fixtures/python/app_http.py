# 테스트용: 표준 라이브러리만 쓰는 작은 서버 (http.server + sqlite3 + urllib). 에이전트는 실행 옵션으로만 붙는다.
import sqlite3
import sys
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1])
db = sqlite3.connect(':memory:', check_same_thread=False)
db.execute('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)')
db.executemany('INSERT INTO users (name) VALUES (?)', [('kim',), ('lee',), ('park',)])
db.commit()


def hot_loop_for_profile():
    end = time.time() + 0.4
    x = 0
    while time.time() < end:
        x += 1
    return x


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, code, body):
        b = body.encode('utf-8')
        self.send_response(code)
        self.send_header('content-length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        p = self.path.split('?')[0]
        if p.startswith('/slow'):
            time.sleep(0.3)
            return self.reply(200, self.headers.get('traceparent') or 'none')
        if p == '/fail':
            return self.reply(503, 'no')
        if p == '/users/17':
            cur = db.cursor()
            cur.execute("SELECT name FROM users WHERE name = 'secret-kim' OR id < 100")
            rows = cur.fetchall()
            db.execute("UPDATE users SET name = 'x' WHERE id = 2")
            return self.reply(200, str(len(rows)))
        if p == '/call':
            with urllib.request.urlopen('http://127.0.0.1:%d/slow/12345?token=secret' % PORT) as r:
                return self.reply(200, r.read().decode())
        if p == '/call-fail':
            try:
                urllib.request.urlopen('http://127.0.0.1:%d/fail' % PORT)
            except Exception:
                pass
            return self.reply(200, 'handled')
        if p == '/call-refused':
            try:
                urllib.request.urlopen('http://127.0.0.1:1/x', timeout=2)
            except Exception:
                pass
            return self.reply(200, 'handled')
        if p == '/bad-sql':
            try:
                db.execute('SELECT * FROM no_such_table')
            except Exception:
                return self.reply(500, 'db error')
        if p == '/boom':
            raise ValueError('일부러 낸 예외')
        if p == '/burn':
            hot_loop_for_profile()
            return self.reply(200, 'ok')
        return self.reply(404, 'not found')


srv = ThreadingHTTPServer(('127.0.0.1', PORT), H)
print('READY', flush=True)  # 포트를 연 뒤에 알린다
srv.serve_forever()
