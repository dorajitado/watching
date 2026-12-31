# 에이전트가 붙어도 느려지거나 달라지면 안 되는 모양들 (WSGI)
import sys
import time
from wsgiref.simple_server import make_server, WSGIRequestHandler


class Broken(Exception):  # 글로 바꿀 수 없는 예외
    def __str__(self):
        raise RuntimeError('str 고장')


def letter(c):
    return c.isalpha()


def scan(s):
    return sum(1 for c in s if letter(c))


def outer(s):
    return inner(s)


def inner(s):
    n = scan(s)
    return n + tail(n)


def tail(n):
    return len(str(n))


def boom():
    raise Broken()


def app(environ, start_response):
    p = environ['PATH_INFO']
    if p == '/broken':
        try:
            boom()
            out = 'no'
        except Broken as e:
            out = type(e).__name__
        except Exception as e:
            out = 'changed: ' + type(e).__name__
    elif p == '/hot':
        t = time.perf_counter()
        outer('abc 1' * 100000)
        out = str(int((time.perf_counter() - t) * 1000))
    elif p == '/after':
        out = str(outer('ab'))
    else:
        out = 'hi'
    start_response('200 OK', [('Content-Type', 'text/plain')])
    return [out.encode()]


class Quiet(WSGIRequestHandler):
    def log_message(self, *a):
        pass


srv = make_server('127.0.0.1', int(sys.argv[1]), app, handler_class=Quiet)
print('READY', flush=True)
srv.serve_forever()
