# 몰림 막기가 헷갈리기 쉬운 앱. wsgi: 응답으로 None 을 돌려주는 잘못된 처리 함수 · asgi: 답한 뒤에 이어지는 일(BackgroundTasks)과 root_path
import sys
import time

KIND, PORT = sys.argv[1], int(sys.argv[2])
if KIND == 'wsgi':
    from socketserver import ThreadingMixIn
    from wsgiref.simple_server import WSGIRequestHandler, WSGIServer, make_server

    class Quiet(WSGIRequestHandler):
        def log_message(self, *a):
            pass

    class S(ThreadingMixIn, WSGIServer):
        daemon_threads = True
        request_queue_size = 200

        def handle_error(self, *a):
            pass

    def app(env, start):
        start('200 OK', [('content-type', 'text/plain')])
        if env['PATH_INFO'] == '/none':
            return None
        if env['PATH_INFO'] == '/slow':
            time.sleep(0.6)
        return [b'ok']

    s = make_server('127.0.0.1', PORT, app, server_class=S, handler_class=Quiet)
    print('READY', flush=True)
    s.serve_forever()
else:
    import asyncio

    import uvicorn
    from fastapi import BackgroundTasks, FastAPI

    app = FastAPI()

    async def job():
        await asyncio.sleep(20)

    @app.get('/order')
    async def order(bg: BackgroundTasks):
        bg.add_task(job)
        return 'accepted'

    @app.get('/slow')
    async def slow():
        await asyncio.sleep(0.6)
        return 'ok'

    @app.get('/')
    async def root():
        return 'ok'

    print('READY', flush=True)
    uvicorn.run(app, host='127.0.0.1', port=PORT, log_level='critical', root_path='/shop')
