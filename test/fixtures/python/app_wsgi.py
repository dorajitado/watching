# 테스트용: WSGI 애플리케이션을 wsgiref 로 띄운다 (Flask · Django 와 같은 규격).
import sqlite3
import sys
from wsgiref.simple_server import WSGIRequestHandler, make_server


class Quiet(WSGIRequestHandler):
    def log_message(self, *a):
        pass


def app(environ, start_response):
    path = environ['PATH_INFO']
    if path.startswith('/items/'):
        c = sqlite3.connect(':memory:')
        c.execute('SELECT 1')
        start_response('200 OK', [('content-type', 'text/plain')])
        return [b'item']
    if path == '/oops':
        raise RuntimeError('wsgi 예외')
    start_response('500 Internal Server Error', [('content-type', 'text/plain')])
    return [b'err']


srv = make_server('127.0.0.1', int(sys.argv[1]), app, handler_class=Quiet)
print('READY', flush=True)  # 포트를 연 뒤에 알린다
srv.serve_forever()
