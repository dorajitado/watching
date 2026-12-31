# -*- coding: utf-8 -*-
"""Watching Python 에이전트: 애플리케이션 코드를 고치지 않고 붙인다 (표준 라이브러리만 쓴다, Python 3.8 이상).

붙이는 방법 (둘 중 하나)
  1) python <이 폴더>/watching_run.py app.py [인자…]          ← 스크립트를 직접 실행할 때
  2) PYTHONPATH=<이 폴더>/auto 를 준 뒤 평소대로 실행          ← gunicorn · uvicorn · flask run 등

기록하는 것
  - 들어오는 요청: WSGI(Flask · Django · wsgiref), ASGI(FastAPI · Starlette), http.server
  - SQL: sqlite3, PyMySQL, psycopg2, psycopg(3 · 비동기 포함), asyncpg, aiomysql   (문장의 값은 ? 로 가린다)
  - 밖으로 나가는 호출: http.client 위에서 도는 것 모두 (urllib · requests · urllib3)
  - 함수 흐름: 내 코드의 함수가 어떤 순서로 불렸고 얼마나 걸렸는지 (Python 3.12 이상)
  - 처리 중 예외, 런타임 지표(메모리 · CPU · 스레드), 상시 프로파일(스레드가 머문 코드)

설정 (환경 변수)
  WATCHING_APP   대시보드에 나올 이름 (기본: 실행 파일 이름)
  WATCHING_URL   수집 서버 주소 (기본: http://127.0.0.1:7700)
  WATCHING_KEY   프로젝트 키 (수집 서버와 다른 서버에서 보낼 때)
  WATCHING_CA    수집 서버가 자체 서명 인증서를 쓸 때 그 인증서 파일
  WATCHING_RELEASE  배포 버전
  WATCHING_PROFILE=0  상시 프로파일 끄기
  WATCHING_LOGS=0     로그(logging · print) 보내지 않기
  WATCHING_METHODS    함수 흐름을 잴 범위. 비워 두면 내 코드 전부, shop.*,shop.cart.build 처럼 직접 정할 수도 있다. 0 이면 끔
  WATCHING_METHODS_IGNORE  함수 흐름에서 뺄 것 (같은 모양)
"""
import collections
import contextvars
import functools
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
    __slots__ = ('id', 'trace', 'parent', 'out', 'rum', 'service', 'start', 't0', 'steps', 'current', 'sql_ns', 'sql_count', 'api_ns', 'more', 'sql_depth', 'api_depth', 'status', 'thread', 'exc', 'calls', 'top', 'last_err', 'errs', 'fn', 'ip', 'fwd', 'leave', 'over')

    def __init__(self, service, traceparent=None, rum=None):
        self.ip = self.fwd = self.leave = None
        self.over = False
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
        self.calls = 0
        self.top = _Fn(self, None, None, None, -1)
        self.last_err = None
        self.errs = 0
        self.fn = None  # 지금 실행 중인 함수의 기록 (처리 중 요청 화면에 쓴다)
        self.exc = None  # 프레임워크가 삼킨 예외 (Flask · Django 는 500 화면으로 바꾸고 예외를 밖으로 던지지 않는다)


# ---------------------------------------------------------------- 함수 흐름
# 내 코드(site-packages 와 표준 라이브러리가 아닌 파일)의 함수가 어떤 순서로 불렸는지 기록한다.
# Python 3.12 에 들어온 공식 연결 지점(sys.monitoring, PEP 669)을 쓴다: 디버거와 프로파일러가 쓰는 것과 같은 길이고,
# 관심 있는 함수에만 걸 수 있어 라이브러리 코드는 느려지지 않는다.
FN_STEPS = 300    # 요청 하나에 줄로 남기는 함수 수 (남은 자리는 SQL · 외부 호출의 몫)
FN_CALLS = 5000  # 요청 하나에서 재는 횟수의 한도
FN_HOT = 20000   # 2초 안에 이만큼 불린 함수는 더 재지 않는다: 글자를 하나씩 보는 것 같은 작은 함수는 재는 일이 함수보다 오래 걸려 애플리케이션이 느려진다
_hot = set()     # 그렇게 뺀 함수
_fn_var = contextvars.ContextVar('watching_fn', default=None)  # 지금 실행 중인 함수. 비동기 작업마다 따로 이어진다
_own = {}  # id(코드 객체) → [이름, 모듈, 파일:줄, 코드 객체, 불린 횟수, 세기 시작한 때]


class _Fn(object):
    """지금 들어와 있는 함수 하나."""
    __slots__ = ('tx', 'code', 'up', 'rec', 'i', 't0', 'kids', 'last')

    def __init__(self, tx, code, up, rec, i):
        self.tx, self.code, self.up, self.rec, self.i = tx, code, up, rec, i
        self.t0 = 0.0
        self.kids = 0
        self.last = None  # 마지막으로 부른 함수: (코드, 기록, 그 함수가 부른 것의 수를 세는 _Fn)


def _fn_top(tx):
    f = _fn_var.get()
    return f if f is not None and f.tx is tx else tx.top


def _fn_start(code, offset):
    info = _own.get(id(code))
    if info is None:
        return _fn_seen(code)
    info[4] += 1
    if info[4] >= FN_HOT:
        now = time.perf_counter()
        if now - info[5] < 2 or id(code) in _hot:
            _hot.add(id(code))
            sys.monitoring.set_local_events(_TOOL, code, 0)
            return sys.monitoring.DISABLE
        info[4], info[5] = 0, now
    tx = _tx_var.get()
    if tx is None or tx.over:
        return None
    up = _fn_top(tx)
    tx.calls += 1
    f = _Fn(tx, code, up, None, up.i)
    if tx.calls <= FN_CALLS:
        last = up.last
        if last is not None and last.code is code and not last.kids and last.t0 == 0.0 and last.rec['err'] is None:
            f.rec, f.i = last.rec, last.i  # 같은 함수를 이어서 또 부르면 한 줄에 횟수로 모은다
            f.rec['n'] = f.rec.get('n', 1) + 1
            up.last = f
        elif len(tx.steps) < FN_STEPS:
            f.i = len(tx.steps)
            f.rec = {'t': 'method', 'name': info[0], 'target': info[1], 'src': info[2], 'off': int((time.perf_counter() - tx.t0) * 1000), 'el': 0, 'err': None}
            if up.i >= 0:
                f.rec['p'] = up.i
            tx.steps.append(f.rec)
            up.kids += 1
            up.last = f
    _fn_var.set(f)
    tx.fn = f.rec
    f.t0 = time.perf_counter()
    return None


def _fn_end(code, error):
    f = _fn_var.get()
    if f is None:
        return
    if f.code is not code:  # 안쪽 함수가 도는 사이에 "더 재지 않는 함수"가 되면 끝났다는 소식이 오지 않는다: 바깥 함수가 끝날 때 함께 접는다
        g = f.up
        while g is not None and g.code is not None and g.code is not code:
            g = g.up
        if g is None or g.code is None:
            return
        f = g
    if f.rec is not None:
        f.rec['el'] = round(f.rec['el'] + (time.perf_counter() - f.t0) * 1000, 2)
        tx = f.tx
        if error is not None and tx.last_err is not error and tx.errs < 20 and not isinstance(error, (StopIteration, GeneratorExit)):
            tx.last_err = error  # 같은 예외는 처음 난 함수(가장 안쪽)에만 적는다
            tx.errs += 1
            f.rec['err'] = _err_text(error)
            f.rec['stack'] = _stack_text(error)
    f.t0 = 0.0
    f.tx.fn = f.up.rec
    _fn_var.set(f.up if f.up.code is not None else None)


def _fn_return(code, offset, value):
    _fn_end(code, None)


def _fn_unwind(code, offset, error):
    if id(code) in _own:
        _fn_end(code, error)


def _fn_seen(code):
    """처음 보는 코드. 내 모듈의 몸통이면 그 안의 함수들에 미리 걸어 두고, 이 코드는 다시 알리지 않게 한다."""
    try:
        if code.co_name == '<module>' and _mine(code.co_filename):
            mod = _module_of(code.co_filename)
            _fn_hook(code, mod)
    except Exception:
        pass
    return sys.monitoring.DISABLE


def _fn_hook(code, mod):
    ev = sys.monitoring.events
    for c in code.co_consts:
        if not hasattr(c, 'co_code'):
            continue
        _fn_hook(c, mod)
        # 이름 없는 함수 · 목록 만들기 · 값만 꺼내는 함수 · 값을 하나씩 내주는 함수(generator)는 재지 않는다
        if c.co_name.startswith('<') or (c.co_name.startswith('__') and c.co_name != '__call__') or c.co_flags & 0x220 or not _works(c):
            continue
        name = c.co_qualname.replace('.<locals>', '')
        if _fn_only and not any(p.match(mod + '.' + name) for p in _fn_only):
            continue
        if any(p.match(mod + '.' + name) for p in _fn_skip):
            continue
        _own[id(c)] = [name, mod, '%s:%d' % (_rel(c.co_filename), c.co_firstlineno), c, 0, 0.0]
        sys.monitoring.set_local_events(_TOOL, c, ev.PY_START | ev.PY_RETURN)


def _works(code):
    """무언가를 부르거나 되풀이하는 함수인가 (값만 꺼내거나 넣는 함수는 빼려고)."""
    import dis
    names = {i.opname for i in dis.get_instructions(code)}
    return any(n.startswith('CALL') for n in names) or 'FOR_ITER' in names or any(n.startswith('JUMP_BACKWARD') for n in names)


_TOOL = 4  # sys.monitoring 의 도구 번호 (0~2, 5 는 디버거 · 커버리지 · 프로파일러 · 최적화의 자리)
_fn_only = []
_fn_skip = []
_roots = []


def _mine(filename):
    f = filename.replace('\\', '/')
    if f.startswith('<') or '/site-packages/' in f or '/dist-packages/' in f:
        return False
    low = f.lower()
    return not any(low.startswith(r) for r in _roots)


def _rel(filename):
    try:
        r = os.path.relpath(filename)
        return filename.replace('\\', '/') if r.startswith('..') else r.replace('\\', '/')
    except ValueError:
        return filename.replace('\\', '/')


def _module_of(filename):
    r = re.sub(r'\.py$', '', _rel(filename))
    r = r.rsplit('/', 1)[-1] if r.startswith('/') or ':' in r else r
    return re.sub(r'(^|/)__init__$', '', r).replace('/', '.') or 'app'


def _fn_install(only, skip):
    """켜졌으면 None, 아니면 이유."""
    global _TOOL
    mon = getattr(sys, 'monitoring', None)
    if mon is None:
        return 'Python 3.12 이상에서 됩니다 (지금 %d.%d)' % sys.version_info[:2]
    import sysconfig
    glob = lambda v: [re.compile(re.escape(p).replace(r'\*', '.*') + ('$' if '*' in p else r'(\..*)?$')) for p in re.split(r'[,;\s]+', v) if p]
    _fn_only[:], _fn_skip[:] = glob(only), glob(skip)
    # 에이전트는 폴더가 아니라 파일로 뺀다. 앱과 같은 폴더에 두어도 앱의 함수는 나와야 한다
    _roots[:] = [os.path.realpath(p).replace('\\', '/').lower().rstrip('/') + '/' for p in {sysconfig.get_path('stdlib'), sysconfig.get_path('platstdlib')} if p] + list(_OWN)
    for tool in (4, 3):
        if mon.get_tool(tool) is None:
            _TOOL = tool
            break
    else:
        return '다른 도구가 sys.monitoring 을 쓰고 있습니다'
    mon.use_tool_id(_TOOL, 'watching')
    ev = mon.events
    mon.register_callback(_TOOL, ev.PY_START, _fn_start)
    mon.register_callback(_TOOL, ev.PY_RETURN, _fn_return)
    mon.register_callback(_TOOL, ev.PY_UNWIND, _fn_unwind)
    mon.set_events(_TOOL, ev.PY_START | ev.PY_UNWIND)
    return None


_ID = re.compile(r'^(\d+|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F-]{22,}|[0-9a-fA-F]{16,})$')


def route(path):
    """/products/17 과 /products/18 을 같은 이름으로 묶는다. ? 뒤는 버린다."""
    p = (path or '/').split('?')[0].split('#')[0]
    return '/'.join(':id' if _ID.match(s) else s for s in p.split('/'))[:200] or '/'


def begin_tx(service, traceparent=None, rum=None, ip=None, fwd=None, leave=None):
    tx = Tx(service, traceparent, rum)
    if CFG.get('client_ip', True):  # 어느 것이 진짜 주소인지는 수집 서버가 가리고, 공인 IP 는 끝자리를 가려 저장한다
        tx.ip = str(ip)[:64] if ip else None
        tx.fwd = str(fwd)[-300:] if fwd else None
    tx.leave = leave  # 몰림 막기: 끝날 때 자리를 돌려주는 함수
    with _lock:
        _active[tx.id] = tx
    return tx, _tx_var.set(tx)


# ---------------------------------------------------------------- 몰리는 요청 막기
# 화면("몰림 막기")에서 정한 수보다 많은 요청이 한꺼번에 들어오면, 넘친 요청은 애플리케이션에 넘기지 않고 안내 화면으로 바로 답한다.
# 수집 서버와 5분 넘게 끊기면 스스로 푼다 (끄고 싶을 때 끌 수 없는 상태로 남지 않게). WATCHING_CONTROL=0 이면 받지 않는다.
class _Control(object):
    def __init__(self, c):
        self.v = c.get('v') or 0
        self.on = bool(c.get('on'))
        self.max = int(c.get('max') or 0)
        self.retry = max(1, int(c.get('retry') or 5))
        self.skip = [str(s) for s in c.get('skip') or []]
        self.rules = [(str(r['path']), int(r['max'])) for r in c.get('rules') or [] if r.get('path') and int(r.get('max') or 0) > 0]
        self.page, self.stay, self.json = c.get('page') or '', c.get('stay') or '', c.get('json') or ''
        self.all = 0
        self.by = [0] * len(self.rules)
        self.lock = threading.Lock()


_ctl = [None]
_ctl_ok = [time.time()]  # 수집 서버가 마지막으로 받아 준 때
_blocked = {}


def _hit(pat, path):
    return path.startswith(pat[:-1]) if pat.endswith('*') else pat == path


def _forms(path, prefix):
    """규칙과 맞춰 볼 주소들: 받은 그대로, 한글 등을 푼 것(%EC%A3%BC → 주), 그리고 애플리케이션이 놓인 앞부분(/shop)을 뺀 것"""
    out = [path]
    if '%' in path:
        from urllib.parse import unquote
        out.append(unquote(path))
    if prefix and prefix != '/':
        out += [p[len(prefix.rstrip('/')):] for p in list(out) if p.startswith(prefix.rstrip('/') + '/')]
    return out + [route(p) for p in out]


def gate(method, path, prefix=''):
    """들여보내면 나갈 때 부를 함수를, 막아야 하면 False 를, 제한이 없으면 None 을 돌려준다."""
    c = _ctl[0]
    if c is None or not c.on or time.time() - _ctl_ok[0] > CFG.get('control_lost', 300):
        return None
    path = (path or '/').split('?')[0]
    paths = _forms(path, prefix)
    if any(_hit(s, p) for s in c.skip for p in paths):
        return None
    name = route(path)
    i = next((k for k, r in enumerate(c.rules) if any(_hit(r[0], p) for p in paths)), -1)
    with c.lock:
        if (c.max and c.all >= c.max) or (i >= 0 and c.by[i] >= c.rules[i][1]):
            key = '%s %s' % (method, name)
            if key in _blocked or len(_blocked) < 200:
                _blocked[key] = _blocked.get(key, 0) + 1
            return False
        c.all += 1
        if i >= 0:
            c.by[i] += 1

    def leave():
        with c.lock:
            c.all -= 1
            if i >= 0:
                c.by[i] -= 1
    return leave


def busy_reply(method, accept):
    """막은 요청에 줄 답: (머리글 목록, 본문)"""
    c = _ctl[0]
    wait = str(c.retry + int.from_bytes(os.urandom(2), 'big') % c.retry)  # 모두가 같은 순간에 다시 오지 않게 흩어 놓는다
    html = 'text/html' in str(accept or '')
    body = ((c.page if method in ('GET', 'HEAD') else c.stay) if html else c.json).replace('{{s}}', wait).encode('utf-8')
    return [('Content-Type', 'text/html; charset=utf-8' if html else 'application/json; charset=utf-8'), ('Retry-After', wait), ('Cache-Control', 'no-store'),
            ('X-Watching-Busy', '1'), ('Content-Length', str(len(body)))], (b'' if method == 'HEAD' else body)


def _cause(steps):
    """실패한 까닭: 마지막으로 난 예외의 말. 그것이 'HTTP 500' 뿐이면 어느 호출이 그렇게 답했는지 적는다."""
    bad = [s for s in steps if s.get('err')]
    told = next((s for s in reversed(bad) if not re.match(r'^HTTP \d+$', s['err'])), None)
    if told:
        return told['err']
    return '%s %s 호출이 %s 으로 답함' % (bad[-1].get('target') or '', bad[-1]['name'], bad[-1]['err']) if bad else None


def leave_gate(tx):
    f, tx.leave = tx.leave, None
    if f:
        f()


def end_tx(tx, token, error=None):
    global _lost
    leave_gate(tx)
    try:
        _tx_var.reset(token)
    except Exception:
        _tx_var.set(None)
    if tx.over:  # 답을 다 보냈을 때 이미 적었다
        return
    tx.over = True
    end = _now()
    if error is None and tx.status >= 500:
        error = tx.exc
    if error is None and tx.status >= 500:
        cause = _cause(tx.steps)
        error = 'HTTP %d%s' % (tx.status, ' · ' + cause if cause else '')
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
    if tx.ip:
        rec['ip'] = tx.ip
    if tx.fwd:
        rec['fwd'] = tx.fwd
    with _lock:
        _active.pop(tx.id, None)
        _finished.append(rec)
        _served[0] += 1
        if len(_finished) > MAX_HELD:
            _lost += len(_finished) - MAX_HELD
            del _finished[:len(_finished) - MAX_HELD]


def _err_text(e):
    try:
        return ('%s: %s' % (type(e).__name__, e))[:500]
    except Exception:  # __str__ 이 고장 난 예외도 있다
        return type(e).__name__


def _stack_text(e):
    """예외가 난 곳부터 바깥쪽으로. 다른 언어와 같은 모양(at 함수 (파일:줄:칸))으로 적어 같은 에러끼리 묶이게 한다."""
    rows = []
    try:
        frames = traceback.extract_tb(e.__traceback__)[-30:]
    except Exception:
        frames = []
    for f in reversed(frames):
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
        if tx.last_err is e:
            return  # 예외가 난 함수 · 구간에 이미 적었다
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
        if tx is None or tx.over or getattr(_local, 'internal', False):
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
        up = _fn_top(tx)  # 어느 함수가 불렀는가
        if up.i >= 0:
            self.rec['p'] = up.i
        up.kids += 1
        up.last = None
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
            tx.last_err = exc
            rec['stack'] = ''.join(traceback.format_exception(type(exc), exc, exc.__traceback__))[-3000:]

    def __enter__(self):
        return self.start()

    def __exit__(self, et, ev, tb):
        self.stop(ev)
        return False


# ---------------------------------------------------------------- SQL 값 가리기
_DOLLAR = re.compile(r'\$(?:[^\W\d]\w*)?\$')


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
        elif c == '$' and (i == 0 or not (s[i - 1].isalnum() or s[i - 1] in '_$')) and _DOLLAR.match(s, i):  # PostgreSQL 의 $$ … $$ · $tag1$ … $tag1$
            tag = _DOLLAR.match(s, i).group(0)
            j = s.find(tag, i + len(tag))
            out.append('?')
            if j < 0:
                break
            i = j + len(tag)
        elif (c == '-' and s[i:i + 2] == '--') or (c == '#' and dq_is_string):  # # 은 MySQL 의 주석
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


class AStep(Step):
    """기다리는(async) 호출용. 한 요청 안에서 여러 개가 동시에 돌 수 있으므로(asyncio.gather),
    겹쳤는지를 요청 전체가 아니라 그 실행 흐름(contextvar) 안에서만 본다."""

    def _flat(self, tx, fn):  # 요청 전체의 겹침 셈을 건드리지 않고 부른다
        if tx is None:
            return fn()
        keep = tx.sql_depth, tx.api_depth
        tx.sql_depth = tx.api_depth = 0
        try:
            return fn()
        finally:
            tx.sql_depth, tx.api_depth = keep

    def start(self):
        if _astep_var.get():
            return None
        rec = self._flat(_tx_var.get(), lambda: Step.start(self))
        self._tok = _astep_var.set(True) if rec is not None else None
        return rec

    def stop(self, exc=None):
        if getattr(self, '_tok', None) is not None:
            _astep_var.reset(self._tok)
            self._tok = None
        self._flat(self.tx, lambda: Step.stop(self, exc))


_astep_var = contextvars.ContextVar('watching_astep', default=False)


def _status_rows(r):
    """돌려받은 것에서 행 수 짐작하기: 목록이면 길이, 'UPDATE 3' 같은 글이면 끝의 숫자"""
    if isinstance(r, (list, tuple)) and type(r).__name__ != 'Record':
        return len(r)
    if isinstance(r, str) and r[-1:].isdigit():
        return int(r.rsplit(' ', 1)[-1])
    return -1


async def _sql_acall(target, sql, fn, cursor=None, dq=True):
    st = AStep('sql', shape(sql, dq), target)
    rec = st.start()
    try:
        r = await fn()
    except BaseException as e:
        st.stop(e)
        raise
    if rec is not None:
        try:
            n = getattr(cursor, 'rowcount', -1) if cursor is not None else _status_rows(r)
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
    for name in ('AsyncCursor', 'AsyncClientCursor'):
        C = getattr(mod, name, None)
        if C is None or '_watching' in C.__dict__:
            continue
        C._watching = True
        for m in ('execute', 'executemany'):
            if m in C.__dict__:
                _wrap_method(C, m, _async_sql(lambda self: _pg_target(self.connection), None, True, False))


def _async_sql(target, text, use_cursor, dq):
    """async 로 된 SQL 실행 메서드를 감싼다. text 가 없으면 첫 인자가 문장이다."""
    def make(orig):
        async def call(self, *a, **k):
            try:
                q = text(self) if text else (a[0] if a else k.get('query', ''))
                t = target(self)
            except Exception:
                return await orig(self, *a, **k)
            return await _sql_acall(t, _sql_text(q), lambda: orig(self, *a, **k), self if use_cursor else None, dq)
        return call
    return make


def _patch_asyncpg(mod):
    from asyncpg.connection import Connection
    from asyncpg.prepared_stmt import PreparedStatement
    if '_watching' in Connection.__dict__:
        return
    Connection._watching = True

    def target(c):
        addr = getattr(c, '_addr', None)
        return '%s@%s' % (getattr(getattr(c, '_params', None), 'database', None) or 'postgres', addr[0] if isinstance(addr, tuple) else 'localhost')

    for m in ('execute', 'executemany', 'fetch', 'fetchrow', 'fetchval', 'fetchmany'):
        if m in Connection.__dict__:
            _wrap_method(Connection, m, _async_sql(target, None, False, False))
        if m in PreparedStatement.__dict__:  # SQLAlchemy 는 준비해 둔 문장으로 실행한다
            _wrap_method(PreparedStatement, m, _async_sql(lambda st: target(st._connection), lambda st: st._query, False, False))

    def make_prepare(orig):  # 틀린 문장은 준비하다 실패한다. 그때만 구간으로 남긴다
        async def prepare(self, query, *a, **k):
            try:
                return await orig(self, query, *a, **k)
            except Exception as e:
                st = AStep('sql', shape(_sql_text(query), False), target(self))
                st.start()
                st.stop(e)
                raise
        return prepare
    _wrap_method(Connection, 'prepare', make_prepare)


def _patch_aiomysql_cursors(mod):
    C = mod.Cursor
    if '_watching' in C.__dict__:
        return
    C._watching = True

    def target(cur):
        c = getattr(cur, 'connection', None)
        return '%s@%s' % (getattr(c, 'db', None) or 'mysql', getattr(c, 'host', None) or 'localhost')
    for m in ('execute', 'executemany'):
        _wrap_method(C, m, _async_sql(target, None, True, True))


# ---------------------------------------------------------------- 밖으로 나가는 호출 (httpx · aiohttp)
def _trace_header(st, rec):
    tx = st.tx
    tx.out = True
    return '00-%s-%s%04x-01' % (tx.trace, tx.id, max(0, tx.steps.index(rec)) if rec in tx.steps else 0)


def _api_done(rec, status):
    if rec is not None and status:
        rec['status'] = int(status)
        if status >= 500:
            rec['err'] = 'HTTP %d' % status


def _patch_httpx(mod):
    def step(cls, request):
        st = cls('api', '%s %s' % (request.method, route(request.url.path or '/')), request.url.netloc.decode('ascii', 'replace'))
        rec = st.start()
        if rec is not None:
            request.headers['traceparent'] = _trace_header(st, rec)
        return st, rec

    def make(orig):
        def send(self, request, *a, **k):
            st, rec = step(Step, request)
            try:
                r = orig(self, request, *a, **k)
            except BaseException as e:
                st.stop(e)
                raise
            _api_done(rec, r.status_code)
            st.stop()
            return r
        return send

    def amake(orig):
        async def send(self, request, *a, **k):
            st, rec = step(AStep, request)
            try:
                r = await orig(self, request, *a, **k)
            except BaseException as e:
                st.stop(e)
                raise
            _api_done(rec, r.status_code)
            st.stop()
            return r
        return send
    if '_watching' not in mod.Client.__dict__:
        mod.Client._watching = True
        _wrap_method(mod.Client, 'send', make)
        _wrap_method(mod.AsyncClient, 'send', amake)


def _patch_aiohttp(mod):
    from multidict import CIMultiDict
    C = mod.ClientSession

    def make(orig):
        async def _request(self, method, url, **k):
            path = str(url)
            host, _, rest = path.partition('://')[2].partition('/')
            st = AStep('api', '%s %s' % (str(method).upper(), route('/' + rest if host else path or '/')), host or str(getattr(self, '_base_url', '') or '?').partition('://')[2].strip('/') or '?')
            rec = st.start()
            if rec is not None:
                h = CIMultiDict(k.get('headers') or {})
                h['traceparent'] = _trace_header(st, rec)
                k['headers'] = h
            try:
                r = await orig(self, method, url, **k)
            except BaseException as e:
                st.stop(e)
                raise
            _api_done(rec, r.status)
            st.stop()
            return r
        return _request
    _wrap_method(C, '_request', make)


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


class _BodyLen(_Body):
    """조각 수를 알 수 있는 본문(목록 등): 서버가 이 수를 보고 Content-Length 를 붙인다. 가리면 응답 모양이 달라지고 연결이 매번 끊긴다."""

    def __len__(self):
        return len(self._it)


# 브라우저 화면의 서버 호출과 이 요청을 잇는 번호를 응답의 Server-Timing 에 적는다. 화면의 스크립트(fetch · XHR)가 부른 것에만 적는다.
# http 사이트에서는 브라우저가 sec-fetch-* 를 보내지 않으므로 referer 와 accept 로 본다. WATCHING_RUM_LINK=0 이면 적지 않는다.
def _link(tx, dest, site, referer, accept):
    if not CFG.get('rum_link', True) or tx.rum:
        return None
    if dest:
        ok = dest == 'empty' and site == 'same-origin'
    else:
        ok = bool(referer) and not str(accept or '').startswith(('text/html', 'text/css', 'image/'))
    return 'watching;desc="%s"' % tx.id if ok else None


def _utf8(s):
    """WSGI 는 주소의 바이트를 latin-1 글자로 넘겨준다. 한글 주소가 깨진 글자로 보이지 않게 되돌린다."""
    try:
        return s.encode('latin-1').decode('utf-8')
    except Exception:
        return s


def wrap_wsgi(app):
    if getattr(app, '_watching_wsgi', False):
        return app

    def traced(environ, start_response):
        if _tx_var.get() is not None:
            return app(environ, start_response)
        prefix = _utf8(environ.get('SCRIPT_NAME') or '')
        method, path = environ.get('REQUEST_METHOD', 'GET'), prefix + _utf8(environ.get('PATH_INFO') or '/')
        leave = gate(method, path, prefix)
        if leave is False:
            headers, body = busy_reply(method, environ.get('HTTP_ACCEPT'))
            start_response('503 Service Unavailable', headers)
            return [body]
        tx, token = begin_tx('%s %s' % (method, route(path)), environ.get('HTTP_TRACEPARENT'), environ.get('HTTP_X_WATCHING_RUM'), environ.get('REMOTE_ADDR'), environ.get('HTTP_X_FORWARDED_FOR'), leave)
        link = _link(tx, environ.get('HTTP_SEC_FETCH_DEST'), environ.get('HTTP_SEC_FETCH_SITE'), environ.get('HTTP_REFERER'), environ.get('HTTP_ACCEPT'))

        def sr(status, headers, exc_info=None):
            try:
                tx.status = int(str(status).split(' ')[0])
                if any(str(k).lower() == 'content-type' and str(v).startswith('text/event-stream') for k, v in headers):
                    leave_gate(tx)  # 연결을 열어 두고 소식을 흘려보내는 응답(SSE)은 처리 중인 자리로 세지 않는다
                if link:
                    headers = list(headers) + [('Server-Timing', link)]
            except Exception:
                pass
            return start_response(status, headers, exc_info) if exc_info else start_response(status, headers)

        try:
            it = app(environ, sr)
            sender = environ.get('wsgi.file_wrapper')
            if isinstance(sender, type) and isinstance(it, sender):  # 파일을 통째로 보내는 응답: 감싸면 서버의 빠른 길(sendfile)을 못 쓴다
                end_tx(tx, token)
                return it
            body = (_BodyLen if hasattr(it, '__len__') else _Body)(it, lambda e: end_tx(tx, token, _err_text(e) if e else None))
        except BaseException as e:
            note_exception(e)
            end_tx(tx, token, _err_text(e))
            raise
        return body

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
            prefix, path = (scope.get('root_path') or '').rstrip('/'), scope.get('path') or '/'
            if prefix and path != prefix and not path.startswith(prefix + '/'):  # path 에 root_path 가 이미 들어 있는 서버(지금의 규격)와 빠져 있는 서버가 있다
                path = prefix + path
            method = scope.get('method', 'GET')
            leave = gate(method, path, prefix)
            if leave is False:
                hs, body = busy_reply(method, headers.get('accept'))
                await send({'type': 'http.response.start', 'status': 503, 'headers': [(k.lower().encode('latin-1'), v.encode('latin-1')) for k, v in hs]})
                await send({'type': 'http.response.body', 'body': body})
                return None
            tx, token = begin_tx('%s %s' % (method, route(path)), headers.get('traceparent'), headers.get('x-watching-rum'), (scope.get('client') or [None])[0], headers.get('x-forwarded-for'), leave)
            link = _link(tx, headers.get('sec-fetch-dest'), headers.get('sec-fetch-site'), headers.get('referer'), headers.get('accept'))

            async def tsend(message):
                if message.get('type') == 'http.response.start':
                    tx.status = int(message.get('status') or 0)
                    if any(k.lower() == b'content-type' and v.startswith(b'text/event-stream') for k, v in message.get('headers') or []):
                        leave_gate(tx)  # 연결을 열어 두고 소식을 흘려보내는 응답(SSE)은 처리 중인 자리로 세지 않는다
                    if link:
                        message = dict(message, headers=list(message.get('headers') or []) + [(b'server-timing', link.encode('latin-1'))])
                await send(message)
                if message.get('type') == 'http.response.body' and not message.get('more_body'):
                    end_tx(tx, token)  # 답을 다 보냈다. 그 뒤에 도는 BackgroundTasks 는 요청의 시간에 넣지 않는다

            try:
                await orig(self, scope, receive, tsend)
            except BaseException as e:
                note_exception(e)
                end_tx(tx, token, _err_text(e))
                raise
            end_tx(tx, token)
        return call
    _wrap_method(mod.Starlette, '__call__', make)


def _drain(h):
    """보내던 본문을 읽어서 버린다. 읽지 않고 닫으면 보내는 쪽은 답을 받지 못하고 연결 오류로 본다 (10MB · 3초까지만)."""
    try:
        left, end = min(int(h.headers.get('content-length') or 0), 10 << 20), time.time() + 3
        if left > 0 and '100-continue' in str(h.headers.get('expect') or '').lower():
            return
        while left > 0 and time.time() < end:
            b = h.rfile.read1(min(left, 65536)) if hasattr(h.rfile, 'read1') else h.rfile.read(min(left, 65536))
            if not b:
                break
            left -= len(b)
    except Exception:
        pass


def _patch_http_server(mod):
    B = mod.BaseHTTPRequestHandler

    def make_parse(orig):
        def parse_request(self):
            ok = orig(self)
            # handle_one_request 로 처리하는 서버만 여기서 시작한다 (wsgiref 는 WSGI 쪽에서 시작한다)
            if ok and self.__dict__.get('_watching_h1') and _tx_var.get() is None:
                try:
                    leave = gate(self.command, self.path)
                    if leave is False:
                        headers, body = busy_reply(self.command, self.headers.get('accept'))
                        _drain(self)
                        self.send_response(503)
                        for k, v in headers:
                            self.send_header(k, v)
                        self.send_header('Connection', 'close')  # 읽지 않은 본문이 다음 요청으로 읽히지 않게 연결을 닫는다
                        self.end_headers()
                        self.wfile.write(body)
                        self.close_connection = True
                        return False  # 이미 답했다: 처리 함수(do_GET 등)를 부르지 않는다
                    self._watching = begin_tx('%s %s' % (self.command, route(self.path)), self.headers.get('traceparent'), self.headers.get('x-watching-rum'), self.client_address[0], self.headers.get('x-forwarded-for'), leave)
                    self._watching_link = _link(self._watching[0], self.headers.get('sec-fetch-dest'), self.headers.get('sec-fetch-site'), self.headers.get('referer'), self.headers.get('accept'))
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
            r = orig(self, code, message)
            link = self.__dict__.pop('_watching_link', None)
            if link:
                self.send_header('Server-Timing', link)
            return r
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
    'asyncpg': _patch_asyncpg,
    'aiomysql.cursors': _patch_aiomysql_cursors,
    'httpx': _patch_httpx,
    'aiohttp': _patch_aiohttp,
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
_OWN = tuple({os.path.join(d, f).replace('\\', '/').lower() for d in (os.path.dirname(os.path.abspath(__file__)), os.path.dirname(os.path.realpath(__file__)))
              for f in ('watching_agent.py', 'watching_run.py', 'sitecustomize.py', 'auto/sitecustomize.py')})  # 에이전트 자신의 파일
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
                    if not f.f_code.co_filename.replace('\\', '/').lower().startswith(_OWN):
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
# ---------- 로그 ----------
# logging 과 print 로 찍는 줄을 그대로 두면서 수집 서버로도 보낸다. 요청을 처리하다 찍은 줄에는 그 요청 번호가 붙는다.
_logs = collections.deque()
_ANSI = re.compile(r'\x1b\[[0-9;?]*[a-zA-Z]')
_MORE = re.compile(r'^(\s+\S|Caused by:|During handling of|The above exception|Traceback \(most recent|[\w.]+(Error|Exception)(:|$)|[}\])])')
_LEVEL = re.compile(r'(?<![A-Za-z가-힣])(CRITICAL|ERROR|FATAL|WARNING|WARN|INFO|DEBUG|TRACE)(?![A-Za-z가-힣])')


def _log_add(lv, msg, joinable=False):
    msg = _ANSI.sub('', msg).rstrip()
    if not msg or msg.startswith('[watching]'):
        return
    now = _now()
    last = _logs[-1] if _logs else None
    if joinable and last is not None and last.get('_j') == threading.get_ident() and now - last['t'] < 1000 and (last.get('_tb') or _MORE.match(msg)):
        if 'Traceback (most recent' in msg:  # 여러 줄 스택: 예외 이름이 나오는 줄까지 한 묶음
            last['_tb'], last['lv'] = True, 'error'
        elif last.get('_tb') and not msg.startswith(' '):
            last['_tb'] = False
        if len(last['msg']) < 4000:
            last['msg'] += '\n' + msg[:4000]
        return
    if len(_logs) >= 2000:
        return  # 쏟아질 때는 버린다 (애플리케이션 메모리를 지킨다)
    if joinable:
        m = _LEVEL.search(msg[:200])
        if m:
            v = m.group(1)
            lv = 'error' if v in ('CRITICAL', 'ERROR', 'FATAL') else 'warn' if v.startswith('WARN') else 'debug' if v in ('DEBUG', 'TRACE') else 'info'
    line = {'t': now, 'lv': lv, 'msg': msg[:4000]}
    if joinable:
        line['_j'] = threading.get_ident()
        if msg.startswith('Traceback (most recent'):
            line['_tb'], line['lv'] = True, 'error'
    tx = _tx_var.get()
    if tx:
        line['tx'] = tx.id
    _logs.append(line)


def _take_logs():
    """보낼 줄. 방금 들어온 줄은 스택이 이어질 수 있어 다음 차례로 미룬다."""
    out, until = [], _now() - 200
    while _logs and len(out) < 500 and _logs[0]['t'] <= until:
        line = _logs.popleft()
        out.append({k: v for k, v in line.items() if not k.startswith('_')})
    return out


class _Out(object):
    """sys.stdout · sys.stderr 를 감싼다: 쓰는 것은 원래대로 하고, 끝난 줄만 따로 본다."""

    def __init__(self, to):
        self.__dict__.update(_to=to, _buf={})

    def write(self, s):
        n = self._to.write(s)
        try:
            if isinstance(s, str) and not getattr(_local, 'logging', 0) and not getattr(_local, 'internal', False):
                me = threading.get_ident()
                text = self._buf.pop(me, '') + s
                lines = text.split('\n')
                if lines[-1]:
                    self._buf[me] = lines[-1][-4000:]
                for one in lines[:-1]:
                    _log_add('info', one, True)
        except Exception:
            pass
        return n

    def writelines(self, lines):
        for s in lines:
            self.write(s)

    def __getattr__(self, name):
        return getattr(self._to, name)

    def __setattr__(self, name, value):
        setattr(self._to, name, value)

    def __iter__(self):
        return iter(self._to)

    def __enter__(self):
        self._to.__enter__()
        return self

    def __exit__(self, *a):
        return self._to.__exit__(*a)


def _log_install():
    import logging

    def quiet(orig):  # logging 이 화면에 쓰는 줄을 한 번 더 세지 않게
        @functools.wraps(orig)
        def run(self, *a, **k):
            _local.logging = getattr(_local, 'logging', 0) + 1
            try:
                return orig(self, *a, **k)
            finally:
                _local.logging -= 1
        return run

    call = quiet(logging.Logger.callHandlers)

    @functools.wraps(logging.Logger.callHandlers)
    def call_handlers(self, record):
        try:
            if not getattr(_local, 'internal', False):
                msg = record.getMessage()
                if record.exc_info and record.exc_info[1] is not None:
                    msg += '\n' + ''.join(traceback.format_exception(*record.exc_info)).rstrip()
                n = record.levelno
                _log_add('error' if n >= 40 else 'warn' if n >= 30 else 'info' if n >= 20 else 'debug', msg if record.name == 'root' else '[%s] %s' % (record.name, msg))
        except Exception:
            pass
        return call(self, record)

    logging.Logger.callHandlers = call_handlers
    logging.StreamHandler.emit = quiet(logging.StreamHandler.emit)  # QueueListener 처럼 다른 스레드에서 쓰는 경우
    if sys.stdout is not None:
        sys.stdout = _Out(sys.stdout)
    if sys.stderr is not None:
        sys.stderr = _Out(sys.stderr)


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
    _logs.clear()
    _active.clear()
    _agent_threads.clear()
    _blocked.clear()
    if _ctl[0]:  # 부모가 세던 자리는 부모의 것이다
        _ctl[0].all = 0
        _ctl[0].by = [0] * len(_ctl[0].rules)
        _ctl[0].lock = threading.Lock()
    _served[0] = 0
    _role['forked'], _role['child'] = False, True
    CFG['inst'] = '%s:%d' % (socket.gethostname(), os.getpid())
    for fn, a in _plan:
        _start_thread(fn, a)


def _next_url():
    """수집 서버를 두 대로 운영할 때: 닿지 않거나 대기 서버(503)면 다음 주소로 넘어간다. 한 바퀴를 다 돌아도 받는 곳이 없으면 True."""
    urls = CFG['urls']
    to = CFG.pop('active', None)  # 대기 서버가 알려 준 주 서버의 주소
    if to in urls and to != CFG['url']:
        CFG['url'] = to
    else:
        CFG['url'] = urls[(urls.index(CFG['url']) + 1) % len(urls)] if CFG['url'] in urls else urls[0]
    CFG['missed'] = CFG.get('missed', 0) + 1
    return CFG['missed'] >= len(urls)


def _learn(text):
    """수집 서버의 응답: 몰림 막기 설정과 짝 수집 서버의 주소."""
    back = json.loads(text)
    if isinstance(back.get('ctl'), dict) and CFG.get('control', True):
        _ctl[0] = _Control(back['ctl'])
    CFG['active'] = back.get('active')
    for u in ((back.get('peers') or []) + [back.get('active') or ''])[:4]:
        if re.match(r'^https?://[^\s,]+$', str(u)) and u not in CFG['urls'] and len(CFG['urls']) < 6:
            CFG['urls'].append(u)


MAX_BODY = 4000000  # 한 번에 보내는 크기. 수집 서버는 5MB 까지 받는다


def _slim(x):
    """요청 하나가 너무 크면 긴 글을 줄이고, 그래도 크면 뒤쪽 구간을 뺀다. 더 줄일 것이 없으면 False."""
    steps = x.get('steps') or []
    big = [s for s in steps if len(s.get('name') or '') > 1000 or s.get('raw') or s.get('stack')]
    if big:
        for s in big:
            s['name'] = str(s.get('name') or '')[:1000]
            s.pop('raw', None)
            s.pop('stack', None)
        return True
    if len(steps) <= 20:
        return False
    n = len(steps) // 2
    x['moreSteps'] = (x.get('moreSteps') or 0) + len(steps) - n
    x['steps'] = steps[:n]
    return True


def _pack(msg, batch):
    """보낼 글(바이트)로 바꾼다. 크면 뒤쪽 절반을 다음 차례로 미룬다. batch 는 이번에 실제로 보내는 것만 남는다."""
    while True:
        body = json.dumps(msg, ensure_ascii=False, default=str).encode('utf-8', 'replace')
        if len(body) <= MAX_BODY:
            return body
        if len(batch) > 1:
            half = batch[(len(batch) + 1) // 2:]
            del batch[(len(batch) + 1) // 2:]
            with _lock:
                _finished[:0] = half
        elif batch:
            if not _slim(batch[0]):
                del batch[:]
        elif msg.pop('logs', None) is None:
            return body


def _post(obj, learn=False):
    import http.client
    import urllib.parse
    u = urllib.parse.urlsplit(CFG['url'])
    _local.internal = True
    conn = None
    try:
        body = obj if isinstance(obj, bytes) else json.dumps(obj, ensure_ascii=False, default=str).encode('utf-8', 'replace')
        if u.scheme == 'https':
            import ssl
            ctx = ssl.create_default_context(cafile=CFG.get('ca') or None)
            conn = http.client.HTTPSConnection(u.hostname, u.port or 443, timeout=5, context=ctx)
        else:
            conn = http.client.HTTPConnection(u.hostname, u.port or 80, timeout=5)
        conn.request('POST', (u.path.rstrip('/') or '') + '/ingest', body, {'content-type': 'application/json', 'x-watching-key': CFG.get('key', '')})
        r = conn.getresponse()
        text = r.read()
        if learn and r.status in (200, 503):
            try:
                _learn(text.decode('utf-8'))
            except Exception:
                pass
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
                active = [{'id': t.id, 'service': t.service, 'elapsed': now - t.start, 'step': '%s: %s' % (s['t'], s['name']) if s else ''} for t in _active.values() for s in (t.current or t.fn,)]
            msg = {'type': 'app', 'agent': CFG['app'], 'now': now, 'inst': CFG['inst'], 'host': socket.gethostname(), 'tx': batch, 'active': active}
            if CFG.get('release'):
                msg['rel'] = CFG['release']
            lines = _take_logs()
            if lines:
                msg['logs'] = lines
            if tick % 5 == 0 and not _quiet():
                msg['rt'] = _runtime()
                if tick % 300 == 0 or not info_sent:
                    msg['rtInfo'] = _runtime_info()
                    info_sent = True
            tick += 1
            msg['ctl'] = (_ctl[0].v if _ctl[0] else 0) if CFG.get('control', True) else -1  # 지금 따르는 "몰림 막기" 설정의 번호
            if _role['forked'] and not _served[0]:
                msg['boss'] = True  # 일꾼만 갈라내고 요청은 받지 않는 프로세스 (gunicorn 등): 몇 개가 나눠 받는지 셀 때 뺀다
            stopped = {}
            for k in list(_blocked):
                stopped[k] = _blocked.pop(k, 0)
            if stopped:
                msg['blocked'] = stopped
            ok = gone = False
            try:
                code = _post(_pack(msg, batch), True)
                ok = code in (200, 204)
                gone = 400 <= code < 500 and code != 429  # 받지 않겠다고 했다: 다시 보내도 같으므로 버린다 (끝없이 되풀이해 보내지 않게)
                if ok:
                    CFG['missed'] = 0
                    _ctl_ok[0] = time.time()
                    _tell('ok')
                elif code < 500 or _next_url():
                    _tell(code)
            except Exception:
                ok = False
                if _next_url():
                    _tell('down')
            if not ok:
                for k, n in stopped.items():
                    _blocked[k] = _blocked.get(k, 0) + n
            if gone:
                _lost += len(batch)
            elif not ok and batch:  # 수집 서버에 닿지 않으면 모아 두었다가 다음에 다시 보낸다
                with _lock:
                    _finished[:0] = batch
                    if len(_finished) > MAX_HELD:
                        _lost += len(_finished) - MAX_HELD
                        del _finished[:len(_finished) - MAX_HELD]
                    # 구간이 많은 요청은 건수가 적어도 메모리를 많이 쓴다: 구간 수로도 막는다
                    n, i = 0, len(_finished)
                    while i > 0 and n <= MAX_HELD * 20:
                        i -= 1
                        n += len(_finished[i].get('steps') or ())
                    if i > 0:
                        _lost += i
                        del _finished[:i]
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
        'urls': [u.strip().rstrip('/') for u in (env.get('WATCHING_URL') or 'http://127.0.0.1:7700').split(',') if u.strip()] or ['http://127.0.0.1:7700'],
        'client_ip': env.get('WATCHING_CLIENT_IP') != '0',
        'rum_link': env.get('WATCHING_RUM_LINK') != '0',
        'control': env.get('WATCHING_CONTROL') != '0',
        'control_lost': max(1.0, float(env.get('WATCHING_CONTROL_LOST_MS') or 300000) / 1000),
        'key': env.get('WATCHING_KEY', ''),
        'app': env.get('WATCHING_APP') or os.path.splitext(os.path.basename(entry))[0] or 'python-app',
        'ca': env.get('WATCHING_CA', ''),
        'release': env.get('WATCHING_RELEASE', ''),
        'debug': env.get('WATCHING_DEBUG') == '1',
        'inst': '%s:%d' % (socket.gethostname(), os.getpid()),
        'entry': entry,
    })
    CFG['url'] = CFG['urls'][0]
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
    if env.get('WATCHING_LOGS') != '0':
        try:
            _log_install()
        except Exception:
            pass
    methods = env.get('WATCHING_METHODS', '')
    if methods != '0':
        try:
            why = _fn_install('' if methods in ('1', 'auto') else methods, env.get('WATCHING_METHODS_IGNORE', ''))
        except Exception as e:
            why = str(e)
        if why and CFG['debug']:
            sys.stderr.write('[watching] 함수 흐름 추적은 하지 않습니다: %s\n' % why)
    if CFG['debug']:
        sys.stderr.write('[watching] Python 에이전트 시작: %s → %s\n' % (CFG['app'], CFG['url']))
