# 몰림 막기 시험용 앱: /slow 는 0.7초 걸리고, /peak 는 한꺼번에 가장 많이 처리한 수를 앱이 직접 세어 알려 준다.
# 첫 인자로 서버 종류를 고른다: http(표준 http.server) · wsgi(Flask · Django 와 같은 규격) · asgi(실제 FastAPI)
import asyncio
import json
import sys
import threading
import time

KIND, PORT = sys.argv[1], int(sys.argv[2])
lock = threading.Lock()
n = {'now': 0, 'peak': 0, 'seen': 0}


def come():
    with lock:
        n['seen'] += 1
        n['now'] += 1
        n['peak'] = max(n['peak'], n['now'])


def leave():
    with lock:
        n['now'] -= 1


def handle(path):
    if path == '/peak':
        return json.dumps(n)
    if path == '/boom':
        raise RuntimeError('x')
    if not path.startswith(('/slow', '/pay')):
        return 'ok'
    come()
    try:
        time.sleep(0.7)
    finally:
        leave()
    return 'done'


if KIND == 'http':
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            b = handle(self.path.split('?')[0]).encode()
            self.send_response(200)
            self.send_header('content-length', str(len(b)))
            self.end_headers()
            self.wfile.write(b)

        do_POST = do_GET

    class S(ThreadingHTTPServer):
        request_queue_size = 200

        def handle_error(self, *a):
            pass

    print('READY', flush=True)
    S(('127.0.0.1', PORT), H).serve_forever()
elif KIND == 'wsgi':
    from socketserver import ThreadingMixIn
    from wsgiref.simple_server import WSGIRequestHandler, WSGIServer, make_server

    class Quiet(WSGIRequestHandler):
        def log_message(self, *a):
            pass

    class S(ThreadingMixIn, WSGIServer):
        daemon_threads = True
        request_queue_size = 200

    def app(environ, start_response):
        b = handle(environ['PATH_INFO']).encode()
        start_response('200 OK', [('content-type', 'text/plain'), ('content-length', str(len(b)))])
        return [b]

    print('READY', flush=True)
    make_server('127.0.0.1', PORT, app, server_class=S, handler_class=Quiet).serve_forever()
else:
    import uvicorn
    from fastapi import FastAPI

    app = FastAPI()

    @app.api_route('/slow', methods=['GET', 'POST'])
    @app.get('/pay')
    async def slow():
        come()
        try:
            await asyncio.sleep(0.7)
        finally:
            leave()
        return 'done'

    @app.get('/{p:path}')
    async def rest(p: str):
        return json.loads(handle('/' + p)) if p == 'peak' else handle('/' + p)

    print('READY', flush=True)
    uvicorn.run(app, host='127.0.0.1', port=PORT, log_level='critical')
