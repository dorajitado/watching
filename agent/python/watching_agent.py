# -*- coding: utf-8 -*-
"""Watching Python 에이전트: 애플리케이션 코드를 고치지 않고 붙인다 (표준 라이브러리만 쓴다, Python 3.8 이상).

붙이는 방법 (둘 중 하나)
  1) python <이 폴더>/watching_run.py app.py [인자…]          ← 스크립트를 직접 실행할 때
  2) PYTHONPATH=<이 폴더>/auto 를 준 뒤 평소대로 실행          ← gunicorn · uvicorn · flask run 등

기록하는 것
  - 들어오는 요청: WSGI(Flask · Django · wsgiref), ASGI(FastAPI · Starlette), http.server
  - SQL: sqlite3, PyMySQL, psycopg2, psycopg(3)   (문장의 값은 ? 로 가린다)
  - 밖으로 나가는 호출: http.client 위에서 도는 것 모두 (urllib · requests · urllib3)
  - 처리 중 예외, 런타임 지표(메모리 · CPU · 스레드), 상시 프로파일(스레드가 머문 코드)

설정 (환경 변수)
  WATCHING_APP   대시보드에 나올 이름 (기본: 실행 파일 이름)
  WATCHING_URL   수집 서버 주소 (기본: http://127.0.0.1:7700)
  WATCHING_KEY   프로젝트 키 (수집 서버와 다른 서버에서 보낼 때)
  WATCHING_CA    수집 서버가 자체 서명 인증서를 쓸 때 그 인증서 파일
  WATCHING_RELEASE  배포 버전
  WATCHING_PROFILE=0  상시 프로파일 끄기
"""
import contextvars
import gc
import json
import os
import re
import socket
import sys
import threading
import time
import traceback

VERSION = '1.0.0'
_tx_var = contextvars.ContextVar('watching_tx', default=None)
_local = threading.local()  # internal: 에이전트 자신의 전송은 기록하지 않는다
_lock = threading.Lock()
_finished = []
_active = {}
_lost = 0
_installed = False
MAX_HELD = 20000
MAX_STEPS = 500
CFG = {}


def _hex(n):
    return os.urandom(n).hex()


def _now():
    return int(time.time() * 1000)


# ---------------------------------------------------------------- 요청 · 구간
class Tx(object):
    __slots__ = ('id', 'trace', 'parent', 'out', 'rum', 'service', 'start', 't0', 'steps', 'current', 'sql_ns', 'sql_count', 'api_ns', 'more', 'sql_depth', 'api_depth', 'status', 'thread', 'exc')

    def __init__(self, service, traceparent=None, rum=None):
        m = re.match(r'^00-([0-9a-f]{32})-([0-9a-f]{16})-', str(traceparent or '').strip().lower())
        self.id = _hex(6)
        self.trace = m.group(1) if m else _hex(16)
        self.parent = m.group(2) if m else None
        self.out = False
        self.rum = str(rum)[:32] if rum else None
        self.service = service
        self.start = _now()
        self.t0 = time.perf_counter()
        self.steps = []
        self.current = None
        self.sql_ns = 0.0
        self.sql_count = 0
        self.api_ns = 0.0
        self.more = 0
        self.sql_depth = 0
        self.api_depth = 0
        self.status = 0
        self.thread = threading.get_ident()
        self.exc = None  # 프레임워크가 삼킨 예외 (Flask · Django 는 500 화면으로 바꾸고 예외를 밖으로 던지지 않는다)


_ID = re.compile(r'^(\d+|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F-]{22,}|[0-9a-fA-F]{16,})$')


def route(path):
    """/products/17 과 /products/18 을 같은 이름으로 묶는다. ? 뒤는 버린다."""
    p = (path or '/').split('?')[0].split('#')[0]
    return '/'.join(':id' if _ID.match(s) else s for s in p.split('/'))[:200] or '/'


def begin_tx(service, traceparent=None, rum=None):
    tx = Tx(service, traceparent, rum)
    with _lock:
        _active[tx.id] = tx
    return tx, _tx_var.set(tx)


def end_tx(tx, token, error=None):
    global _lost
    try:
        _tx_var.reset(token)
    except Exception:
        _tx_var.set(None)
    end = _now()
    if error is None and tx.status >= 500:
        error = tx.exc
    if error is None and tx.status >= 500:
        cause = next((s for s in reversed(tx.steps) if s.get('err')), None)
        error = 'HTTP %d%s' % (tx.status, ' · ' + cause['err'] if cause else '')
    rec = {
        'id': tx.id, 'service': tx.service, 'start': tx.start, 'end': end, 'elapsed': max(0, end - tx.start), 'error': error,
        'sqlTime': round(tx.sql_ns), 'sqlCount': tx.sql_count, 'apiTime': round(tx.api_ns), 'steps': tx.steps,
    }
    if tx.parent or tx.out:
        rec['trace'] = tx.trace
    if tx.parent:
        rec['parent'] = tx.parent
    if tx.rum:
        rec['rum'] = tx.rum
    with _lock:
        _active.pop(tx.id, None)
        _finished.append(rec)
        _served[0] += 1
        if len(_finished) > MAX_HELD:
            _lost += len(_finished) - MAX_HELD
            del _finished[:len(_finished) - MAX_HELD]


def _err_text(e):
    return ('%s: %s' % (type(e).__name__, e))[:500]


def _stack_text(e):
    """예외가 난 곳부터 바깥쪽으로. 다른 언어와 같은 모양(at 함수 (파일:줄:칸))으로 적어 같은 에러끼리 묶이게 한다."""
    rows = []
    for f in reversed(traceback.extract_tb(e.__traceback__)[-30:]):
        p = f.filename.replace('\\', '/')
        i = p.lower().rfind('site-packages/')
        rows.append('    at %s (%s:%d:1)' % (f.name, p[i:] if i >= 0 else p, f.lineno or 0))
    return ('\n'.join([_err_text(e)] + rows))[:3000]


def note_exception(e):
    """요청 처리 중에 난 예외를 그 요청에 적어 둔다. 애플리케이션의 동작은 바꾸지 않는다."""
    try:
        tx = _tx_var.get()
        if tx is None or e is None or tx.exc is not None:
            return
        tx.exc = _err_text(e)
        tb = traceback.extract_tb(e.__traceback__)
        own = next((f for f in reversed(tb) if 'site-packages' not in f.filename and not f.filename.replace('\\', '/').lower().startswith(_STDLIB)), tb[-1] if tb else None)
        if len(tx.steps) < MAX_STEPS:
            tx.steps.append({'t': 'method', 'name': own.name if own else type(e).__name__, 'target': os.path.basename(own.filename) if own else '', 'off': int((time.perf_counter() - tx.t0) * 1000), 'el': 0, 'err': tx.exc, 'stack': _stack_text(e)})
    except Exception:
        pass


class Step(object):
    """with Step('sql', 문장, 대상) as rec: …  요청 밖이거나 겹친 호출이면 아무것도 적지 않는다."""

    def __init__(self, kind, name, target):
        self.kind, self.name, self.target = kind, name, target
        self.rec = None
        self.tx = None

    def start(self):
        tx = _tx_var.get()
        if tx is None or getattr(_local, 'internal', False):
            return None
        depth = tx.sql_depth if self.kind == 'sql' else tx.api_depth
        if self.kind == 'sql':
            tx.sql_depth += 1
        else:
            tx.api_depth += 1
        self.tx = tx
        if depth > 0:
            return None
        self.rec = {'t': self.kind, 'name': self.name, 'target': self.target, 'off': int((time.perf_counter() - tx.t0) * 1000), 'el': 0, 'err': None}
        if len(tx.steps) < MAX_STEPS:
            tx.steps.append(self.rec)
        else:
            tx.more += 1
        self._outer = tx.current
        tx.current = self.rec
        self._t0 = time.perf_counter()
        return self.rec

    def stop(self, exc=None):
        tx = self.tx
        if tx is None:
            return
        self.tx = None
        if self.kind == 'sql':
            tx.sql_depth = max(0, tx.sql_depth - 1)
        else:
            tx.api_depth = max(0, tx.api_depth - 1)
        rec = self.rec
        if rec is None:
            return
        ms = (time.perf_counter() - self._t0) * 1000
        rec['el'] = int(round(ms))
        if self.kind == 'sql':
            tx.sql_ns += ms
            tx.sql_count += 1
        else:
            tx.api_ns += ms
        tx.current = self._outer
        if exc is not None:
            rec['err'] = _err_text(exc)
            rec['stack'] = ''.join(traceback.format_exception(type(exc), exc, exc.__traceback__))[-3000:]

    def __enter__(self):
        return self.start()

    def __exit__(self, et, ev, tb):
        self.stop(ev)
        return False


# ---------------------------------------------------------------- SQL 값 가리기
def shape(sql, dq_is_string=True):
    """문장에 적힌 값(문자열 · 숫자)을 ? 로 바꾼다. 가릴 수 없는 모양이면 그 뒤를 모두 가린다 (값이 새는 것보다 낫다)."""
    s = str(sql)[:20000]
    out = []
    i, n = 0, len(s)
    while i < n:
        c = s[i]
        if c == "'" or (c == '"' and dq_is_string):
            j = i + 1
            closed = False
            while j < n:
                if s[j] == '\\':  # DB 설정에 따라 뜻이 달라져 어디서 끝나는지 알 수 없다
                    out.append('?')
                    return re.sub(r'\s+', ' ', ''.join(out)).strip()[:4000]
                if s[j] == c:
                    if j + 1 < n and s[j + 1] == c:
                        j += 2
                        continue
                    closed = True
                    break
                j += 1
            out.append('?')
            if not closed:
                break
            i = j + 1
        elif c == '$' and re.match(r'\$[A-Za-z_]*\$', s[i:]):  # PostgreSQL 의 $$ … $$
            tag = re.match(r'\$[A-Za-z_]*\$', s[i:]).group(0)
            j = s.find(tag, i + len(tag))
            out.append('?')
            if j < 0:
                break
            i = j + len(tag)
        elif c == '-' and s[i:i + 2] == '--':
            j = s.find('\n', i)
            i = n if j < 0 else j
        elif c == '/' and s[i:i + 2] == '/*':
            j = s.find('*/', i + 2)
            i = n if j < 0 else j + 2
        elif c.isdigit() and (i == 0 or not (s[i - 1].isalnum() or s[i - 1] in '_$:')):
            j = i
            while j < n and (s[j].isalnum() or s[j] == '.'):
                j += 1
            out.append('?')
            i = j
        else:
            out.append(c)
            i += 1
    return re.sub(r'\s+', ' ', ''.join(out)).strip()[:4000]


def _sql_call(target, sql, fn, cursor=None, dq=True):
    st = Step('sql', shape(sql, dq), target)
    rec = st.start()
    try:
        r = fn()
    except BaseException as e:
        st.stop(e)
        raise
    if rec is not None:
        try:
            n = getattr(cursor if cursor is not None else r, 'rowcount', -1)
            if isinstance(n, int) and n >= 0:
                rec['rows'] = n
        except Exception:
            pass
    st.stop()
    return r


# ---------------------------------------------------------------- sqlite3
def _patch_sqlite3(mod):
    if getattr(mod, '_watching', False):
        return
    mod._watching = True
    real_connect = mod.connect
    made = {}

    def traced(base):
        if base in made:
            return made[base]

        class Cursor(mod.Cursor):
            def execute(self, sql, *a, **k):
                return _sql_call(self.connection._watching_target, sql, lambda: mod.Cursor.execute(self, sql, *a, **k), self)

            def executemany(self, sql, *a, **k):
                return _sql_call(self.connection._watching_target, sql, lambda: mod.Cursor.executemany(self, sql, *a, **k), self)

            def executescript(self, sql, *a, **k):
                return _sql_call(self.connection._watching_target, sql, lambda: mod.Cursor.executescript(self, sql, *a, **k), self)

        class Connection(base):
            _watching_target = 'sqlite'

            def cursor(self, factory=None, *a, **k):
                return base.cursor(self, factory or Cursor, *a, **k)

            def execute(self, sql, *a, **k):
                return _sql_call(self._watching_target, sql, lambda: base.execute(self, sql, *a, **k))

            def executemany(self, sql, *a, **k):
                return _sql_call(self._watching_target, sql, lambda: base.executemany(self, sql, *a, **k))

            def executescript(self, sql, *a, **k):
                return _sql_call(self._watching_target, sql, lambda: base.executescript(self, sql, *a, **k))

        made[base] = Connection
        return Connection

    def connect(database, *a, **k):
        try:
            base = k.get('factory') or mod.Connection
            k['factory'] = traced(base)
            conn = real_connect(database, *a, **k)
            name = str(database)
            conn._watching_target = 'sqlite@' + (':memory:' if name == ':memory:' or name.startswith('file::memory:') else os.path.basename(name.split('?')[0]) or 'db')
            return conn
        except TypeError:
            k.pop('factory', None)
            return real_connect(database, *a, **k)

    mod.connect = connect


# ---------------------------------------------------------------- PyMySQL · psycopg
def _patch_pymysql_cursors(mod):
    C = mod.Cursor
    if getattr(C, '_watching', False):
        return
    C._watching = True
    ex, exm = C.execute, C.executemany

    def target(cur):
        c = getattr(cur, 'connection', None)
        db = getattr(c, 'db', None)
        if isinstance(db, bytes):
            db = db.decode('utf-8', 'replace')
        return '%s@%s' % (db or 'mysql', getattr(c, 'host', None) or 'localhost')

    C.execute = lambda self, query, *a, **k: _sql_call(target(self), query, lambda: ex(self, query, *a, **k), self)
    C.executemany = lambda self, query, *a, **k: _sql_call(target(self), query, lambda: exm(self, query, *a, **k), self)


def _pg_target(conn):
    try:
        info = getattr(conn, 'info', None)
        return '%s@%s' % (getattr(info, 'dbname', None) or 'postgres', getattr(info, 'host', None) or 'localhost')
    except Exception:
        return 'postgres'


def _sql_text(q):
    return q.decode('utf-8', 'replace') if isinstance(q, bytes) else str(q)


def _patch_psycopg2(mod):
    if getattr(mod, '_watching', False):
        return
    mod._watching = True
    ext = mod.extensions
    real_connect = mod.connect
    made = {}

    def traced(base):
        if base not in made:
            class Cursor(base):
                def execute(self, query, *a, **k):
                    return _sql_call(_pg_target(self.connection), _sql_text(query), lambda: base.execute(self, query, *a, **k), self, False)

                def executemany(self, query, *a, **k):
                    return _sql_call(_pg_target(self.connection), _sql_text(query), lambda: base.executemany(self, query, *a, **k), self, False)
            made[base] = Cursor
        return made[base]

    def connect(*a, **k):
        k['cursor_factory'] = traced(k.get('cursor_factory') or ext.cursor)
        return real_connect(*a, **k)

    mod.connect = connect


def _patch_psycopg3(mod):
    for name in ('Cursor', 'ClientCursor'):
        C = getattr(mod, name, None)
        if C is None or getattr(C, '_watching', False):
            continue
        C._watching = True

        def wrap(C=C):
            ex, exm = C.execute, C.executemany
            C.execute = lambda self, query, *a, **k: _sql_call(_pg_target(self.connection), _sql_text(query), lambda: ex(self, query, *a, **k), self, False)
            C.executemany = lambda self, query, *a, **k: _sql_call(_pg_target(self.connection), _sql_text(query), lambda: exm(self, query, *a, **k), self, False)
        wrap()


# ---------------------------------------------------------------- 밖으로 나가는 호출 (http.client)
def _host_of(conn):
    port = getattr(conn, 'port', None)
    std = port in (None, 80, 443) and port == getattr(conn, 'default_port', port)
    return str(getattr(conn, 'host', '?')) if std else '%s:%s' % (getattr(conn, 'host', '?'), port)


def _patch_http_client(mod):
    H = mod.HTTPConnection
    if getattr(H, '_watching', False):
        return
    H._watching = True
    putrequest, endheaders, getresponse, connect = H.putrequest, H.endheaders, H.getresponse, H.connect

    def close_step(conn, exc=None, status=0):
        st = conn.__dict__.pop('_watching_step', None)
        if st is None:
            return
        if st.rec is not None and status:
            st.rec['status'] = status
            if status >= 500:
                st.rec['err'] = 'HTTP %d' % status
        st.stop(exc)

    def w_putrequest(self, method, url, *a, **k):
        close_step(self)  # 응답을 읽지 않고 다시 쓰는 연결
        path = str(url)
        if path.startswith('http://') or path.startswith('https://'):  # 프록시로 보낼 때는 주소 전체가 온다
            path = '/' + path.split('://', 1)[1].partition('/')[2]
        st = Step('api', '%s %s' % (method, route(path)), _host_of(self))
        rec = st.start()
        if st.tx is not None:
            self._watching_step = st
        try:
            r = putrequest(self, method, url, *a, **k)
            if rec is not None:  # 받는 쪽 서비스가 같은 추적 번호로 이어 붙일 수 있게 표준 헤더를 싣는다
                tx = st.tx
                tx.out = True
                self.putheader('traceparent', '00-%s-%s%04x-01' % (tx.trace, tx.id, max(0, tx.steps.index(rec)) if rec in tx.steps else 0))
            return r
        except BaseException as e:
            close_step(self, e)
            raise

    def w_endheaders(self, *a, **k):
        try:
            return endheaders(self, *a, **k)
        except BaseException as e:
            close_step(self, e)
            raise

    def w_getresponse(self, *a, **k):
        try:
            r = getresponse(self, *a, **k)
        except BaseException as e:
            close_step(self, e)
            raise
        close_step(self, None, getattr(r, 'status', 0) or 0)
        return r

    def w_connect(self, *a, **k):
        try:
            return connect(self, *a, **k)
        except BaseException as e:
            # 요청을 쓰기도 전에 연결에서 실패한 경우 (requests 의 https): 그 실패를 구간으로 남긴다
            if '_watching_step' not in self.__dict__ and not getattr(self, '_watching_failed', False):
                self._watching_failed = True
                st = Step('api', 'CONNECT', _host_of(self))
                st.start()
                st.stop(e)
            raise

    H.putrequest, H.endheaders, H.getresponse, H.connect = w_putrequest, w_endheaders, w_getresponse, w_connect
    S = getattr(mod, 'HTTPSConnection', None)
    if S is not None and 'connect' in S.__dict__:
        s_connect = S.connect

        def ws_connect(self, *a, **k):
            try:
                return s_connect(self, *a, **k)
            except BaseException as e:
                if '_watching_step' not in self.__dict__ and not getattr(self, '_watching_failed', False):
                    self._watching_failed = True
                    st = Step('api', 'CONNECT', _host_of(self))
                    st.start()
                    st.stop(e)
                raise
        S.connect = ws_connect


def _patch_urllib3(mod):
    """requests · urllib3 는 요청을 쓰기 전에 직접 연결한다. 그 연결이 실패하면 구간으로 남긴다."""
    for name in ('HTTPConnection', 'HTTPSConnection'):
        C = getattr(mod, name, None)
        if C is None or 'connect' not in C.__dict__ or getattr(C.__dict__['connect'], '_watching', False):
            continue

        def make(orig):
            def connect(self, *a, **k):
                try:
                    return orig(self, *a, **k)
                except BaseException as e:
                    if '_watching_step' not in self.__dict__ and not getattr(self, '_watching_failed', False):
                        self._watching_failed = True
                        st = Step('api', 'CONNECT', _host_of(self))
                        st.start()
                        st.stop(e)
                    raise
            connect._watching = True
            return connect
        C.connect = make(C.__dict__['connect'])


# ---------------------------------------------------------------- 들어오는 요청
class _Body(object):
    """WSGI 응답 본문을 다 내보낸 뒤(또는 닫힐 때) 요청을 끝낸다."""

    def __init__(self, it, done):
        self._it, self._done = it, done
        self._iter = iter(it)

    def __iter__(self):
        return self

    def __next__(self):
        try:
            return next(self._iter)
        except StopIteration:
            self._finish(None)
            raise
        except BaseException as e:
            self._finish(e)
            raise

    def _finish(self, e):
        d, self._done = self._done, None
        if d:
            d(e)

    def close(self):
        try:
            c = getattr(self._it, 'close', None)
            if c:
                c()
        finally:
            self._finish(None)


def wrap_wsgi(app):
    if getattr(app, '_watching_wsgi', False):
        return app

    def traced(environ, start_response):
        if _tx_var.get() is not None:
            return app(environ, start_response)
        tx, token = begin_tx('%s %s' % (environ.get('REQUEST_METHOD', 'GET'), route((environ.get('SCRIPT_NAME') or '') + (environ.get('PATH_INFO') or '/'))), environ.get('HTTP_TRACEPARENT'), environ.get('HTTP_X_WATCHING_RUM'))

        def sr(status, headers, exc_info=None):
            try:
                tx.status = int(str(status).split(' ')[0])
            except Exception:
                pass
            return start_response(status, headers, exc_info) if exc_info else start_response(status, headers)

        try:
            body = app(environ, sr)
        except BaseException as e:
            note_exception(e)
            end_tx(tx, token, _err_text(e))
            raise
        return _Body(body, lambda e: end_tx(tx, token, _err_text(e) if e else None))

    traced._watching_wsgi = True
    return traced


def _wrap_method(cls, name, make):
    orig = cls.__dict__.get(name)
    if orig is None or getattr(orig, '_watching', False):
        return
    new = make(orig)
    new._watching = True
    setattr(cls, name, new)


def _patch_wsgiref(mod):
    _wrap_method(mod.BaseHandler, 'run', lambda run: lambda self, application: run(self, wrap_wsgi(application)))


def _patch_flask(mod):
    _wrap_method(mod.Flask, 'wsgi_app', lambda orig: lambda self, environ, start_response: wrap_wsgi(lambda e, s: orig(self, e, s))(environ, start_response))

    def make(orig):
        def handle_exception(self, e):  # 애플리케이션이 직접 처리하지 않은 예외만 온다
            note_exception(e)
            return orig(self, e)
        return handle_exception
    _wrap_method(mod.Flask, 'handle_exception', make)


def _patch_django(mod):
    try:
        from django.core.signals import got_request_exception
        got_request_exception.connect(lambda **k: note_exception(sys.exc_info()[1]), weak=False, dispatch_uid='watching')
    except Exception:
        pass
    _wrap_method(mod.WSGIHandler, '__call__', lambda orig: lambda self, environ, start_response: wrap_wsgi(lambda e, s: orig(self, e, s))(environ, start_response))


def _patch_starlette(mod):
    def make(orig):
        async def call(self, scope, receive, send):
            if scope.get('type') != 'http' or _tx_var.get() is not None:
                return await orig(self, scope, receive, send)
            headers = {k.decode('latin-1').lower(): v.decode('latin-1') for k, v in scope.get('headers') or []}
            tx, token = begin_tx('%s %s' % (scope.get('method', 'GET'), route((scope.get('root_path') or '') + (scope.get('path') or '/'))), headers.get('traceparent'), headers.get('x-watching-rum'))

            async def tsend(message):
                if message.get('type') == 'http.response.start':
                    tx.status = int(message.get('status') or 0)
                await send(message)

            try:
                await orig(self, scope, receive, tsend)
            except BaseException as e:
                note_exception(e)
                end_tx(tx, token, _err_text(e))
                raise
            end_tx(tx, token)
        return call
    _wrap_method(mod.Starlette, '__call__', make)


def _patch_http_server(mod):
    B = mod.BaseHTTPRequestHandler

    def make_parse(orig):
        def parse_request(self):
            ok = orig(self)
            # handle_one_request 로 처리하는 서버만 여기서 시작한다 (wsgiref 는 WSGI 쪽에서 시작한다)
            if ok and self.__dict__.get('_watching_h1') and _tx_var.get() is None:
                try:
                    self._watching = begin_tx('%s %s' % (self.command, route(self.path)), self.headers.get('traceparent'), self.headers.get('x-watching-rum'))
                except Exception:
                    pass
            return ok
        return parse_request

    def make_send(orig):
        def send_response(self, code, message=None):
            w = getattr(self, '_watching', None)
            if w:
                try:
                    w[0].status = int(code)
                except Exception:
                    pass
            return orig(self, code, message)
        return send_response

    def make_handle(orig):
        def handle_one_request(self):
            err = None
            self._watching_h1 = True
            try:
                return orig(self)
            except BaseException as e:
                err = e
                raise
            finally:
                w = self.__dict__.pop('_watching', None)
                if w:
                    end_tx(w[0], w[1], _err_text(err) if err else None)
        return handle_one_request

    _wrap_method(B, 'parse_request', make_parse)
    _wrap_method(B, 'send_response', make_send)
    _wrap_method(B, 'handle_one_request', make_handle)


# ---------------------------------------------------------------- 모듈이 읽힐 때 고치기
PATCHES = {
    'sqlite3': _patch_sqlite3,
    'http.client': _patch_http_client,
    'http.server': _patch_http_server,
    'urllib3.connection': _patch_urllib3,
    'wsgiref.handlers': _patch_wsgiref,
    'flask.app': _patch_flask,
    'django.core.handlers.wsgi': _patch_django,
    'starlette.applications': _patch_starlette,
    'pymysql.cursors': _patch_pymysql_cursors,
    'psycopg2': _patch_psycopg2,
    'psycopg': _patch_psycopg3,
}


def _apply(name, mod):
    try:
        PATCHES[name](mod)
    except Exception as e:  # 고치지 못해도 애플리케이션은 그대로 돈다
        if CFG.get('debug'):
            sys.stderr.write('[watching] %s 를 계측하지 못했습니다: %r\n' % (name, e))


class _Finder(object):
    """정해 둔 모듈이 처음 읽힐 때, 다 읽힌 직후에 고친다."""

    def find_spec(self, fullname, path=None, target=None):
        if fullname not in PATCHES:
            return None
        spec = None
        for f in list(sys.meta_path):  # 원래 찾아 주던 쪽에 물어본다
            if f is self or not hasattr(f, 'find_spec'):
                continue
            try:
                spec = f.find_spec(fullname, path, target)
            except Exception:
                spec = None
            if spec is not None:
                break
        if spec is None or spec.loader is None or not hasattr(spec.loader, 'exec_module'):
            return None
        loader = spec.loader
        real_exec = loader.exec_module

        class Loader(object):
            def create_module(self, s):
                return loader.create_module(s) if hasattr(loader, 'create_module') else None

            def exec_module(self, module):
                real_exec(module)
                _apply(fullname, module)

            def __getattr__(self, k):
                return getattr(loader, k)

        spec.loader = Loader()
        return spec


# ---------------------------------------------------------------- 런타임 지표 · 프로파일
def _rss():
    try:
        if sys.platform.startswith('linux'):
            with open('/proc/self/statm') as f:
                return int(f.read().split()[1]) * os.sysconf('SC_PAGE_SIZE')
        if sys.platform == 'win32':
            import ctypes
            from ctypes import wintypes

            class PMC(ctypes.Structure):
                _fields_ = [('cb', wintypes.DWORD), ('PageFaultCount', wintypes.DWORD)] + [(n, ctypes.c_size_t) for n in ('PeakWorkingSetSize', 'WorkingSetSize', 'QuotaPeakPagedPoolUsage', 'QuotaPagedPoolUsage', 'QuotaPeakNonPagedPoolUsage', 'QuotaNonPagedPoolUsage', 'PagefileUsage', 'PeakPagefileUsage')]
            pmc = PMC()
            pmc.cb = ctypes.sizeof(PMC)
            k32 = ctypes.WinDLL('kernel32', use_last_error=True)
            psapi = ctypes.WinDLL('psapi', use_last_error=True)
            k32.GetCurrentProcess.restype = wintypes.HANDLE
            psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(PMC), wintypes.DWORD]
            if psapi.GetProcessMemoryInfo(k32.GetCurrentProcess(), ctypes.byref(pmc), pmc.cb):
                return int(pmc.WorkingSetSize)
        import resource
        r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return int(r if sys.platform == 'darwin' else r * 1024)
    except Exception:
        return 0


_cpu_prev = [time.process_time(), time.time()]
_gc_prev = [0]
_T0 = time.time()


def _runtime():
    now, cpu = time.time(), time.process_time()
    pct = (cpu - _cpu_prev[0]) / max(0.001, now - _cpu_prev[1]) * 100
    _cpu_prev[0], _cpu_prev[1] = cpu, now
    n = sum(s.get('collections', 0) for s in gc.get_stats())
    d, _gc_prev[0] = n - _gc_prev[0], n
    return {'lang': 'python', 'rss': _rss(), 'cpu': round(pct, 1), 'threads': threading.active_count(), 'gcN': max(0, d), 'objects': len(gc.get_objects()) if CFG.get('count_objects') else 0, 'up': round(now - _T0)}


def _runtime_info():
    return {'lang': 'python', 'version': sys.version.split(' ')[0], 'pid': os.getpid(), 'arch': __import__('platform').machine(), 'platform': sys.platform, 'entry': CFG.get('entry', ''), 'impl': __import__('platform').python_implementation()}


_STDLIB = os.path.dirname(os.__file__).replace('\\', '/').lower()
_HERE = os.path.dirname(os.path.abspath(__file__)).replace('\\', '/').lower()
# 맨 안쪽이 이 함수면 그 스레드는 일하는 것이 아니라 기다리는 중이다 (표준 라이브러리 안에서)
_IDLE = {'wait', 'select', '_select', '_poll', 'epoll_wait', 'kqueue_wait', 'accept', 'serve_forever', 'get', 'poll', '_worker', 'recv', 'recv_into', 'readinto', 'readline', 'sleep', 'join', '_recv_bytes', 'run_forever', '_run_once', 'acquire', 'handle_request', '_wait_for_tstate_lock'}
# 웹서버가 다음 요청을 기다리는 자리. 이것을 일로 세면 한가한 서버가 바빠 보인다
_SERVER = re.compile(r'site-packages/(gunicorn|uvicorn|hypercorn|waitress|werkzeug|cheroot|gevent|eventlet|tornado|uvloop)/')
_SERVER_IDLE = _IDLE | {'wait_for_signals', 'run', 'run_for_one', 'run_for_multiple', 'is_parent_alive', 'murder_workers', 'reap_workers', 'manage_workers', 'notify', 'loop'}
_labels = {}


def _label(code):
    lb = _labels.get(code)
    if lb is None:
        f = code.co_filename.replace('\\', '/')
        low = f.lower()
        i = low.rfind('site-packages/')
        if i >= 0:
            short = f[i:][:90]
        elif low.startswith(_STDLIB) or f.startswith('<'):
            short = 'python:' + f.split('/')[-1]
        else:
            short = '/'.join(f.split('/')[-2:])
        lb = '%s (%s:%d)' % (code.co_name, short, code.co_firstlineno)
        if len(_labels) < 20000:
            _labels[code] = lb
    return lb


def _profile_loop(step, every):
    acc, total, idle, began = {}, 0.0, 0.0, time.time()
    me = threading.get_ident()
    while True:
        time.sleep(step)
        try:
            skip = _agent_threads
            for tid, frame in sys._current_frames().items():
                if tid == me or tid in skip:
                    continue
                total += step * 1000
                top = frame.f_code
                tf = top.co_filename.replace('\\', '/').lower()
                if (top.co_name in _IDLE and (tf.startswith(_STDLIB) or tf.startswith('<')) and 'site-packages' not in tf) or (top.co_name in _SERVER_IDLE and _SERVER.search(tf)):
                    idle += step * 1000
                    continue
                names = []
                f = frame
                while f is not None and len(names) < 60:
                    if not f.f_code.co_filename.replace('\\', '/').lower().startswith(_HERE):
                        names.append(_label(f.f_code))
                    f = f.f_back
                if not names:
                    continue
                key = tuple(reversed(names))
                if key in acc or len(acc) < 5000:
                    acc[key] = acc.get(key, 0.0) + step * 1000
            now = time.time()
            if now - began < every:
                continue
            stacks = [[list(k), round(v, 1)] for k, v in sorted(acc.items(), key=lambda x: -x[1])[:200]]
            msg = {'type': 'profile', 'agent': CFG['app'], 'lang': 'python', 'inst': CFG['inst'], 'sec': round(now - began, 2), 'totalMs': round(total), 'idleMs': round(idle), 'stacks': stacks}
            acc, total, idle, began = {}, 0.0, 0.0, now
            if not _quiet():
                _post(msg)
        except Exception:
            pass


# ---------------------------------------------------------------- 수집 서버로 보내기
_agent_threads = set()
_role = {'forked': False, 'child': False}  # forked: 이 프로세스가 일꾼을 갈라냈다 · child: 갈라져 나온 일꾼이다
_plan = []  # 켜 둘 스레드 [(함수, 인자)]


def _quiet():
    """gunicorn 처럼 일꾼을 갈라내는 서버의 관리 프로세스, 또는 아직 요청을 받은 적 없는 일꾼인가.
    이런 프로세스의 런타임 지표(메모리 · CPU)는 실제로 일하는 일꾼의 값을 덮어쓰므로 보내지 않는다."""
    return (_role['forked'] or _role['child']) and not _served[0]


_served = [0]  # 이 프로세스가 끝낸 요청 수


def _after_fork_parent():
    _role['forked'] = True


def _after_fork_child():
    # 갈라져 나온 일꾼에는 스레드가 따라오지 않는다: 보내는 스레드를 여기서 다시 켜지 않으면 요청 기록이 영영 나가지 않는다.
    global _lock
    _lock = threading.Lock()  # 갈라지는 순간 부모가 잠그고 있었을 수 있다
    del _finished[:]          # 부모가 보낼 것은 부모가 보낸다
    _active.clear()
    _agent_threads.clear()
    _served[0] = 0
    _role['forked'], _role['child'] = False, True
    CFG['inst'] = '%s:%d' % (socket.gethostname(), os.getpid())
    for fn, a in _plan:
        _start_thread(fn, a)


def _post(obj):
    import http.client
    import urllib.parse
    u = urllib.parse.urlsplit(CFG['url'])
    _local.internal = True
    conn = None
    try:
        body = json.dumps(obj, ensure_ascii=False, default=str).encode('utf-8')
        if u.scheme == 'https':
            import ssl
            ctx = ssl.create_default_context(cafile=CFG.get('ca') or None)
            conn = http.client.HTTPSConnection(u.hostname, u.port or 443, timeout=5, context=ctx)
        else:
            conn = http.client.HTTPConnection(u.hostname, u.port or 80, timeout=5)
        conn.request('POST', (u.path.rstrip('/') or '') + '/ingest', body, {'content-type': 'application/json', 'x-watching-key': CFG.get('key', '')})
        r = conn.getresponse()
        r.read()
        return r.status
    finally:
        _local.internal = False
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def _send_loop():
    global _lost
    tick = 0
    said = 0
    info_sent = False
    while True:
        time.sleep(1)
        try:
            with _lock:
                batch = _finished[:2000]
                del _finished[:len(batch)]
                now = _now()
                active = [{'id': t.id, 'service': t.service, 'elapsed': now - t.start, 'step': ('%s: %s' % (t.current['t'], t.current['name'])) if t.current else ''} for t in _active.values()]
            msg = {'type': 'app', 'agent': CFG['app'], 'now': now, 'inst': CFG['inst'], 'host': socket.gethostname(), 'tx': batch, 'active': active}
            if CFG.get('release'):
                msg['rel'] = CFG['release']
            if tick % 5 == 0 and not _quiet():
                msg['rt'] = _runtime()
                if tick % 300 == 0 or not info_sent:
                    msg['rtInfo'] = _runtime_info()
                    info_sent = True
            tick += 1
            ok = False
            try:
                code = _post(msg)
                ok = code in (200, 204)
                _tell('ok' if ok else code)
            except Exception:
                ok = False
                _tell('down')
            if not ok and batch:  # 수집 서버에 닿지 않으면 모아 두었다가 다음에 다시 보낸다
                with _lock:
                    _finished[:0] = batch
                    if len(_finished) > MAX_HELD:
                        _lost += len(_finished) - MAX_HELD
                        del _finished[:len(_finished) - MAX_HELD]
            if _lost > said and tick % 60 == 0:
                sys.stderr.write('[watching] 요청 기록 %d건을 보내지 못하고 버렸습니다 (수집 서버에 닿지 않음). 애플리케이션에는 영향이 없습니다.\n' % (_lost - said))
                said = _lost
        except Exception:
            pass


_told = [None]


def _tell(state):
    """붙었는지 로그 한 줄로 알린다: 상태가 바뀔 때만. 갈라져 나온 일꾼은 관리 프로세스가 이미 말했으므로 조용히 있는다."""
    if _told[0] == state or _role['child']:
        return
    _told[0] = state
    if state == 'ok':
        m = '수집 서버에 연결됨: %s → %s' % (CFG['app'], CFG['url'])
    elif state == 401:
        m = '수집 서버가 프로젝트 키를 거부했습니다. WATCHING_KEY 를 확인하세요 (%s)' % CFG['url']
    elif state == 'down':
        m = '수집 서버에 닿지 않습니다: %s (계속 다시 시도합니다. 애플리케이션에는 영향이 없습니다)' % CFG['url']
    else:
        m = '수집 서버가 기록을 받지 않았습니다 (응답 %s): %s' % (state, CFG['url'])
    try:
        sys.stderr.write('[watching] ' + m + '\n')
        sys.stderr.flush()
    except Exception:
        pass


def _start_thread(fn, a):
    try:
        t = threading.Thread(target=fn, args=a, name='watching-agent', daemon=True)
        t.start()
        _agent_threads.add(t.ident)
    except Exception:
        pass


def _thread(fn, *a):
    _plan.append((fn, a))
    _start_thread(fn, a)


def tx_id():
    """지금 처리 중인 요청의 번호 (없으면 None). 로그에 찍어 두면 화면에서 요청과 이어 볼 수 있다."""
    tx = _tx_var.get()
    return tx.id if tx else None


def install(entry=None):
    global _installed
    if _installed:
        return
    _installed = True
    env = os.environ
    entry = entry or (sys.argv[0] if sys.argv and sys.argv[0] not in ('', '-c', '-m') else 'python-app')
    CFG.update({
        'url': (env.get('WATCHING_URL') or 'http://127.0.0.1:7700').rstrip('/'),
        'key': env.get('WATCHING_KEY', ''),
        'app': env.get('WATCHING_APP') or os.path.splitext(os.path.basename(entry))[0] or 'python-app',
        'ca': env.get('WATCHING_CA', ''),
        'release': env.get('WATCHING_RELEASE', ''),
        'debug': env.get('WATCHING_DEBUG') == '1',
        'inst': '%s:%d' % (socket.gethostname(), os.getpid()),
        'entry': entry,
    })
    for name in list(PATCHES):
        if name in sys.modules:
            _apply(name, sys.modules[name])
    sys.meta_path.insert(0, _Finder())
    if hasattr(os, 'register_at_fork'):  # gunicorn · uwsgi 처럼 일꾼을 갈라내는 서버 (윈도우에는 없다)
        os.register_at_fork(after_in_parent=_after_fork_parent, after_in_child=_after_fork_child)
    _thread(_send_loop)
    if env.get('WATCHING_PROFILE') != '0':
        step = min(1.0, max(0.01, float(env.get('WATCHING_PROFILE_STEP_MS') or 100) / 1000))
        every = max(2.0, float(env.get('WATCHING_PROFILE_EVERY_MS') or 60000) / 1000)
        _thread(_profile_loop, step, every)
    if CFG['debug']:
        sys.stderr.write('[watching] Python 에이전트 시작: %s → %s\n' % (CFG['app'], CFG['url']))
