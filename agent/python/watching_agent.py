# -*- coding: utf-8 -*-
"""Watching Python 에이전트: 애플리케이션 코드를 고치지 않고 붙인다 (표준 라이브러리만 쓴다, Python 3.8 이상).

붙이는 방법 (둘 중 하나)
  1) python <이 폴더>/watching_run.py app.py [인자…]          ← 스크립트를 직접 실행할 때
  2) PYTHONPATH=<이 폴더>/auto 를 준 뒤 평소대로 실행          ← gunicorn · uvicorn · flask run 등

기록하는 것
  - 들어오는 요청: WSGI(Flask · Django · wsgiref), ASGI(FastAPI · Starlette), http.server
  - SQL: sqlite3, PyMySQL, psycopg2, psycopg(3 · 비동기 포함), asyncpg, aiomysql   (문장의 값은 ? 로 가린다)
  - 밖으로 나가는 호출: http.client 위에서 도는 것 모두 (urllib · requests · urllib3), httpx, aiohttp
  - Redis(redis-py · 비동기와 묶음 포함), MongoDB(pymongo · 비동기 포함): 명령과 키의 모양 · 컬렉션만 (값은 남기지 않는다)
  - 메시지 보내기: RabbitMQ(pika), Kafka(kafka-python · confluent-kafka), Celery   (추적 번호를 메시지 머리글에 실어 보낸다)
  - 메시지 받기 = 요청 한 건: pika 의 basic_consume · consume, kafka-python 의 for 문, Celery 의 작업
    (직접 poll 하는 방식은 어디까지가 메시지 하나의 처리인지 알 수 없어 세지 않는다)
  - 함수 흐름: 내 코드의 함수가 어떤 순서로 불렸고 얼마나 걸렸는지 (Python 3.12 이상)
  - 처리 중 예외, 런타임 지표(메모리 · CPU · 스레드), 상시 프로파일(스레드가 머문 코드)

설정 (환경 변수)
  WATCHING_APP   대시보드에 나올 이름 (기본: 실행 파일 이름)
  WATCHING_URL   수집 서버 주소 (기본: http://127.0.0.1:7700)
  WATCHING_KEY   프로젝트 키 (수집 서버와 다른 서버에서 보낼 때)
  WATCHING_CA    수집 서버가 자체 서명 인증서를 쓸 때 그 인증서 파일
  WATCHING_RELEASE  배포 버전
  WATCHING_PROFILE=0  상시 프로파일 끄기
  WATCHING_SQL_PARAMS=1  SQL 의 ? 자리에 넣은 값도 기록 (개인정보가 들어 있을 수 있어 기본은 끔)
  WATCHING_SQL_RAW=1     SQL 원문을 그대로 기록 (기본은 값을 ? 로 가린 모양만)
  WATCHING_STACK_MS=1000 이보다 오래 걸리는 요청은 어느 코드에 있는지 스택을 떠 둔다 (1배 · 3배 · 6배 · 10배, 그 뒤로 10배마다. 0 이면 끔)
  WATCHING_LOGS=0     로그(logging · print) 보내지 않기
  WATCHING_METHODS    함수 흐름을 잴 범위. 비워 두면 내 코드 전부, shop.*,shop.cart.build 처럼 직접 정할 수도 있다. 0 이면 끔
  WATCHING_METHODS_IGNORE  함수 흐름에서 뺄 것 (같은 모양)
"""
import collections
import contextvars
import copy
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
HOLD_MB = 20  # 보내지 못한 기록을 이 크기까지만 둔다 (WATCHING_HOLD_MB). 건수만 세면 SQL 이 많은 요청이 쌓일 때 앱의 메모리가 모자란다
MAX_STEPS = 500
CFG = {}


def _hex(n):
    return os.urandom(n).hex()


def _now():
    return int(time.time() * 1000)


# ---------------------------------------------------------------- 요청 · 구간
def _task_now():
    """지금 이 코드가 비동기(asyncio) 작업 안에서 도는가"""
    aio = sys.modules.get('asyncio')
    try:
        return aio.current_task() if aio else None
    except RuntimeError:
        return None


# 오래 걸리는 요청이 지금 코드의 어디에 있는지 스택을 떠 둔다 (액티브 스택).
# WATCHING_STACK_MS(기본 1000): 이 시간의 1배 · 3배 · 6배 · 10배, 그 뒤로는 10배마다 20번까지. 0 이면 끈다
def _stack_due(n):
    return ((1, 3, 6, 10)[n] if n < 4 else (n - 2) * 10) * CFG.get('stack_ms', 1000)


def _frame_lines(f, out):
    while f is not None and len(out) < 50:
        p = f.f_code.co_filename.replace('\\', '/')
        if not p.lower().startswith(_OWN):
            i = p.lower().rfind('site-packages/')
            out.append('%s(%s:%d)' % (getattr(f.f_code, 'co_qualname', f.f_code.co_name), p[i + 14:] if i >= 0 else _rel(p), f.f_lineno or 0))
        f = f.f_back


def _active_row(t, s, now):
    r = {'id': t.id, 'service': t.service, 'elapsed': now - t.start, 'start': t.start, 'step': '%s: %s' % (s['t'], str(s['name'])[:2000]) if s else '', 'sqlCount': t.sql_count, 'apiCount': t.api_count}
    if s and s['t'] != 'method' and s.get('target'):
        r['on'] = s['target']
    if t.ip:
        r['ip'] = t.ip
    if t.fwd:
        r['fwd'] = t.fwd
    if t.parent or t.out:
        r['trace'] = t.trace
    if t.stk:
        r['stk'] = t.stk[-1]
    return r


def _sample_stacks(now):
    if not CFG.get('stack_ms', 1000):
        return
    frames = None
    for t in list(_active.values()):
        off = now - t.start
        if t.stack_at >= 20 or off < _stack_due(t.stack_at):
            continue
        lines = []
        try:
            if t.task is not None:  # 기다리는 비동기 함수들을 안쪽부터
                c, chain = t.task.get_coro(), []
                while c is not None and len(chain) < 60:
                    f = getattr(c, 'cr_frame', None) or getattr(c, 'gi_frame', None) or getattr(c, 'ag_frame', None)
                    if f is not None:
                        chain.append(f)
                    c = getattr(c, 'cr_await', None) or getattr(c, 'gi_yieldfrom', None) or getattr(c, 'ag_await', None)
                for f in reversed(chain):
                    p = f.f_code.co_filename.replace('\\', '/')
                    if not p.lower().startswith(_OWN):
                        i = p.lower().rfind('site-packages/')
                        lines.append('%s(%s:%d)' % (getattr(f.f_code, 'co_qualname', f.f_code.co_name), p[i + 14:] if i >= 0 else _rel(p), f.f_lineno or 0))
            else:
                if frames is None:
                    frames = sys._current_frames()
                _frame_lines(frames.get(t.thread), lines)
            if lines and not t.over:
                cur = t.current
                t.stk.append({'off': off, 'st': 'WAITING' if cur else 'RUNNABLE', 's': '\n'.join(lines[:50])})
        except Exception:
            pass
        while t.stack_at < 20 and off >= _stack_due(t.stack_at):
            t.stack_at += 1


class Tx(object):
    __slots__ = ('cpu0', 'task', 'dbc', 'dbc_n', 'api_count', 'stk', 'stack_at', 'http', 'id', 'trace', 'parent', 'out', 'rum', 'service', 'start', 't0', 'steps', 'current', 'sql_ns', 'sql_count', 'api_ns', 'more', 'sql_depth', 'api_depth', 'status', 'thread', 'exc', 'calls', 'top', 'last_err', 'errs', 'fn', 'ip', 'fwd', 'leave', 'over')

    def __init__(self, service, traceparent=None, rum=None):
        self.ip = self.fwd = self.leave = self.http = None
        self.over = False
        self.dbc = 0.0  # DB 연결을 받기까지 기다린 시간
        self.dbc_n = self.api_count = self.stack_at = 0
        self.stk = []
        self.task = _task_now()
        self.cpu0 = time.thread_time() if self.task is None else None  # 비동기 앱은 요청 여럿이 스레드 하나를 나눠 써서 요청 하나의 CPU 를 잴 수 없다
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
    if _cut:
        _loop_failed(code, error)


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
    # 뒤쪽 조건: /reset-password/8f3a99bc 처럼 비밀을 뜻하는 칸 뒤의 번호. 기능 이름에 남으면 안 되고, 요청마다 달라 기능이 끝없이 늘어난다
    a = p.split('/')
    return '/'.join(':id' if _ID.match(s) or (i and _token(a[i - 1], s)) else s for i, s in enumerate(a))[:200] or '/'


# ---------------------------------------------------------------- 요청 정보
# 들어온 요청의 실제 주소 · 넘어온 값 · 헤더 · 응답 코드. 비밀번호 · 토큰 · 쿠키처럼 남기면 안 되는 값은 가려서 보낸다
# (규칙은 Node.js 에이전트의 reqinfo.js 와 같다). 가리는 일은 요청이 아니라 보내는 스레드에서 한다.
#   WATCHING_HTTP_DETAIL=0   남기지 않는다
#   WATCHING_HTTP_BODY=1     보낸 본문(폼 · JSON)의 값도 남긴다 (기본은 끔)
#   WATCHING_HTTP_MASK=a,b   더 가릴 값의 이름
_MASK = '***'
_KEEP = ('host', 'user-agent', 'referer', 'origin', 'content-type', 'content-length', 'accept', 'accept-language', 'accept-encoding',
         'x-requested-with', 'x-request-id', 'x-correlation-id', 'x-forwarded-proto', 'x-forwarded-host', 'if-none-match', 'range', 'cache-control')
_HIDE = ('authorization', 'cookie', 'x-api-key')
_SECRET = re.compile(r'(?<!com)(?<!by)(?<!tres)(?<!sur)pass$|passphrase|passcode|pw$|pwd|passwd|password|secret|token|credential|authoriz|^auth$|authkey|api-?key|access-?key|private-?key|signature|^sig$|session|^sid$|cookie|csrf|xsrf|jwt|bearer|otp|^pin$|pincode|cvc|cvv|card-?(?:no|num)|account-?(?:no|num)|ssn|jumin|resident|주민|비밀번호|비번|카드번호|계좌', re.I)
_PERSON = re.compile(r'e-?mail|phone|mobile|^tel$|birth|이메일|전화|휴대폰|생년월일', re.I)
_SHAPES = [re.compile(p, re.A | re.I) for p in (
    r'eyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?',
    r'[\w.+-]{1,64}(?:@|%40)[\w-]{1,63}(?:\.[\w-]{2,63}){1,4}',
    r'(?<!\d)\d{6}-[1-8]\d{6}(?!\d)',
    r'(?<!\d)(?:\d{4}[- ]){3}\d{3,4}(?!\d)|(?<!\d)\d{15,16}(?!\d)',
    r'(?<!\d)01[016789][- ]?\d{3,4}[- ]?\d{4}(?!\d)')]
_BODY_MAX = 65536


def _secret(k):
    k = str(k)
    if not k:
        return False
    flat = re.sub(r'[_.\[\]]', '-', k)
    return bool(_SECRET.search(flat) or _SECRET.search(flat.replace('-', '')) or _PERSON.search(flat)) or k.lower() in CFG.get('http_mask', ())


def _token(prev, s):
    return len(s) >= 8 and re.search(r'[0-9]', s) is not None and _secret(prev)


# 가릴 모양이 하나라도 들어 있을 수 있는 글인가 (대부분은 아니므로 먼저 한 번만 본다)
_MAYBE = re.compile(r'eyJ|@|%40|[0-9]{6}|[0-9]{4}[- ][0-9]{4}|01[0-9][- ]?[0-9]')


def _mask_text(v):
    v = str(v)[:8000]
    if not _MAYBE.search(v):
        return v
    for p in _SHAPES:
        v = p.sub(_MASK, v)
    return v


def _plain(s):
    from urllib.parse import unquote_plus
    return unquote_plus(s)


def _mask_query(q):
    out = []
    for kv in q.split('&')[:100]:
        k, eq, v = kv.partition('=')
        out.append(_mask_text(kv) if not eq else k + '=' + (_MASK if _secret(_plain(k)) else _mask_text(v)))
    return '&'.join(out)


def _mask_url(u):
    u = str(u or '')[:8000].split('#')[0]
    u = re.sub(r'^([a-zA-Z][a-zA-Z0-9+.-]*://)[^/?#@]*@', r'\1', u)
    path, mark, q = u.partition('?')
    s = path.split('/')
    path = '/'.join(_MASK if i and _token(s[i - 1], x) else x for i, x in enumerate(s))
    return (_mask_text(path) + (mark and '?' + _mask_query(q)))[:2000]


def _mask_value(v, depth=0):
    if v is None or isinstance(v, (int, float, bool)):
        return v
    if isinstance(v, str):
        return _mask_text(v[:500] + '…' if len(v) > 500 else v)
    if depth > 5:
        return '…'
    if isinstance(v, dict):
        return {str(k): _MASK if _secret(k) else _mask_value(x, depth + 1) for k, x in list(v.items())[:100]}
    if isinstance(v, (list, tuple)):
        return [_mask_value(x, depth + 1) for x in v[:50]]
    return None


def _body_text(ctype, buf, size):
    ctype = str(ctype or '').lower()
    if not size:
        return None
    if size > len(buf):
        return '({:,}바이트 · 커서 값은 남기지 않습니다)'.format(size)
    if re.search(r'[/+]json', ctype):
        try:
            s = json.dumps(_mask_value(json.loads(bytes(buf).decode('utf-8'))), ensure_ascii=False)
            return s[:4000] + '…' if len(s) > 4000 else s
        except Exception:
            return '({:,}바이트 · JSON 으로 읽을 수 없습니다)'.format(size)
    if 'x-www-form-urlencoded' in ctype:
        return _mask_query(bytes(buf).decode('utf-8', 'replace'))[:4000]
    return '({:,}바이트{})'.format(size, ' · ' + ctype.split(';')[0][:60] if ctype else '')


class _Http(object):
    """요청 하나의 정보. 요청을 처리하는 동안에는 집어 두기만 한다."""
    __slots__ = ('method', 'url', 'h', 'st', 'out', 'buf', 'size')

    def __init__(self, method, url, get):
        self.method, self.url, self.st, self.out, self.buf, self.size = method, url, 0, {}, None, 0
        self.h = [(k, get(k)) for k in _KEEP + _HIDE]
        if CFG.get('http_body'):
            self.buf = bytearray()

    def feed(self, b):
        if self.buf is not None and b:
            self.size += len(b)
            if self.size <= _BODY_MAX:
                self.buf += b

    def answer(self, status, headers):
        self.st = status
        for k, v in headers:
            k = (k.decode('latin-1') if isinstance(k, bytes) else str(k)).lower()
            if k in ('content-type', 'content-length', 'location'):
                self.out[k] = v.decode('latin-1') if isinstance(v, bytes) else str(v)

    def clean(self):
        o = {'m': str(self.method)[:16], 'url': _mask_url(self.url)}
        if self.st:
            o['st'] = self.st
        if self.out.get('content-type'):
            o['rt'] = self.out['content-type'][:120]
        if str(self.out.get('content-length') or '').isdigit():
            o['rl'] = int(self.out['content-length'])
        if self.out.get('location'):
            o['to'] = _mask_url(self.out['location'])
        o['h'] = {k: _MASK if k in _HIDE else (_mask_url(v) if k in ('referer', 'origin') else _mask_text(v))[:500] for k, v in self.h if v}
        if self.buf is not None and self.size:
            o['body'] = _body_text(dict(self.h).get('content-type'), self.buf, self.size)
        return o


def _http(tx, method, url, get):
    if CFG.get('http', True):
        try:
            tx.http = _Http(method, url, get)
        except Exception:
            pass


class _Input(object):
    """WSGI 의 본문 읽는 곳을 감싸, 애플리케이션이 읽는 것을 지나가며 베낀다 (WATCHING_HTTP_BODY=1 일 때만)"""

    def __init__(self, raw, http):
        self._raw, self._http = raw, http

    def read(self, *a):
        b = self._raw.read(*a)
        self._http.feed(b)
        return b

    def readline(self, *a):
        b = self._raw.readline(*a)
        self._http.feed(b)
        return b

    def read1(self, *a):
        b = self._raw.read1(*a)
        self._http.feed(b)
        return b

    def readinto(self, buf):
        n = self._raw.readinto(buf)  # 없으면 원래대로 AttributeError: 부른 쪽이 read 로 읽는다
        if n:
            self._http.feed(bytes(memoryview(buf)[:n]))
        return n

    def readlines(self, *a):
        r = self._raw.readlines(*a)
        for b in r:
            self._http.feed(b)
        return r

    def __iter__(self):
        for b in self._raw:
            self._http.feed(b)
            yield b

    def __getattr__(self, name):
        return getattr(self._raw, name)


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


class _Rec(dict):
    size = 0


_held = [0]  # _finished 에 든 것의 크기를 모두 더한 값 (어림)


def _size(rec):
    n = 1500
    for s in rec['steps']:
        n += 400 + len(s.get('name') or '') + len(s.get('stack') or '') + len(s.get('raw') or '') + len(s.get('err') or '')
    for k in rec.get('stk') or ():
        n += 100 + len(k.get('s') or '')
    return n


def _trim():
    """한도를 넘으면 오래된 것부터 9할까지 덜어 낸다 (_lock 을 쥐고 부른다)"""
    global _lost
    most = CFG.get('hold', HOLD_MB) * 1000000
    if len(_finished) <= MAX_HELD and _held[0] <= most:
        return
    i, n = 0, len(_finished)
    while i < n and (_held[0] > most * 0.9 or n - i > MAX_HELD * 0.9):
        _held[0] -= _finished[i].size
        i += 1
    del _finished[:i]
    _lost += i


def _take(most):
    """이번에 보낼 것을 크기에 맞춰 꺼낸다"""
    with _lock:
        i = n = 0
        while i < len(_finished) and i < 2000 and (not i or n + _finished[i].size <= most):
            n += _finished[i].size
            i += 1
        batch = _finished[:i]
        del _finished[:i]
        _held[0] -= n
    return batch


def _give_back(batch):
    with _lock:
        _finished[:0] = batch
        _held[0] += sum(getattr(r, 'size', 0) for r in batch)
        _trim()


def end_tx(tx, token, error=None):
    leave_gate(tx)
    try:
        _tx_var.reset(token)
    except Exception:
        if _tx_var.get() is tx:  # 다른 흐름에서 끝났을 때, 그 흐름이 처리하던 요청은 건드리지 않는다
            _tx_var.set(None)
    if tx.over:  # 답을 다 보냈을 때 이미 적었다
        return None
    tx.over = True
    end = _now()
    if error is None and tx.status >= 500:
        error = tx.exc
    if error is None and tx.status >= 500:
        cause = _cause(tx.steps)
        error = 'HTTP %d%s' % (tx.status, ' · ' + cause if cause else '')
    rec = _Rec({
        'id': tx.id, 'service': tx.service, 'start': tx.start, 'end': end, 'elapsed': max(0, end - tx.start), 'error': error,
        'sqlTime': round(tx.sql_ns), 'sqlCount': tx.sql_count, 'apiTime': round(tx.api_ns), 'apiCount': tx.api_count, 'steps': tx.steps,
    })
    if tx.dbc_n:
        rec['dbc'], rec['dbcN'] = round(tx.dbc, 2), tx.dbc_n
    if tx.stk:
        rec['stk'] = tx.stk
    if tx.cpu0 is not None and threading.get_ident() == tx.thread:
        rec['cpu'] = round((time.thread_time() - tx.cpu0) * 1000, 2)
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
    if tx.http is not None:
        rec['http'] = tx.http  # 보낼 때 가려서 바꾼다
    rec.size = _size(rec)
    with _lock:
        _active.pop(tx.id, None)
        _finished.append(rec)
        _held[0] += rec.size
        _served[0] += 1
        _trim()
    return rec


def _err_text(e):
    try:
        return ('%s: %s' % (type(e).__name__, _safe_text(e, str(e))))[:500]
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
        if f.filename == __file__:  # 에이전트가 감싸며 생긴 줄은 사용자의 코드가 아니다
            continue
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
        rec['el'] = round(ms, 2)
        if self.kind == 'sql':
            tx.sql_ns += ms
            tx.sql_count += 1
        else:
            tx.api_ns += ms
            tx.api_count += 1
        tx.current = self._outer
        if exc is not None:
            rec['err'] = _err_text(exc)
            tx.last_err = exc
            rec['stack'] = _stack_text(exc)

    def __enter__(self):
        return self.start()

    def __exit__(self, et, ev, tb):
        self.stop(ev)
        return False


# ---------------------------------------------------------------- SQL 값 가리기
_DOLLAR = re.compile(r'\$(?:[^\W\d]\w*)?\$')


# 같은 문장은 한 번만 가린다: 긴 SQL 을 여러 번 부르는 요청에서 이 일이 앱의 CPU 를 거의 다 썼다.
# 값을 문장에 적어 넣는 앱은 문장이 끝없이 늘어나므로, 가득 차면(1000개 또는 200만 글자) 비운다.
_shapes = {}
_shape_chars = [0]
_PLAIN = re.compile(r'[A-Za-z_ \t\r\n!%&()*+,.:;<=>?@\[\\\]^`{|}~]+')  # 값의 시작일 수 없는 글자들


def shape(sql, dq_is_string=True):
    s = str(sql)
    key = (s, dq_is_string)
    v = _shapes.get(key)
    if v is None:
        v = _shape(s, dq_is_string)
        if len(_shapes) >= 1000 or _shape_chars[0] + len(s) > 2000000:
            _shapes.clear()
            _shape_chars[0] = 0
        if len(s) <= 100000:
            _shapes[key] = v
            _shape_chars[0] += len(s)
    return v


def _shape(sql, dq_is_string):
    """문장에 적힌 값(문자열 · 숫자)을 ? 로 바꾼다. 가릴 수 없는 모양이면 그 뒤를 모두 가린다 (값이 새는 것보다 낫다)."""
    s = str(sql)[:20000]
    out = []
    i, n = 0, len(s)
    while i < n:
        m = _PLAIN.match(s, i)
        if m:
            out.append(m.group())
            i = m.end()
            continue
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


def _params(v):
    """? 자리에 넣은 값 (WATCHING_SQL_PARAMS=1 일 때만)"""
    if isinstance(v, dict):
        v = ['%s=%s' % (k, _cell(x)) for k, x in v.items()]
    if not isinstance(v, (list, tuple)) or not v:
        return None
    return [_cell(x) for x in list(v)[:30]]


def _cell(x):
    if x is None or isinstance(x, (bool, int, float)):
        return x if not isinstance(x, float) or x == x and abs(x) != float('inf') else str(x)
    if isinstance(x, (bytes, bytearray, memoryview)):
        return '(이진 자료 %d바이트)' % len(x)
    if isinstance(x, (list, tuple, dict)) and len(x) > 50:
        return '(%d개)' % len(x)
    return str(x)[:200]


def _note_sql(rec, sql, a, many=False):
    if rec is None:
        return
    try:
        if CFG.get('sql_raw'):
            rec['raw'] = str(sql)[:8000]
        if CFG.get('sql_params') and a:
            v = a[0]
            if many and isinstance(v, (list, tuple)) and v:
                v = v[0]
            p = _params(v)
            if p:
                rec['params'] = p
    except Exception:
        pass


def _timed_connect(target, fn):
    """요청을 처리하다가 DB 에 새로 접속하는 데 걸린 시간"""
    tx = _tx_var.get()
    if tx is None or tx.over or tx.sql_depth:
        return fn()
    t0, err = time.perf_counter(), None
    try:
        return fn()
    except BaseException as e:
        err = e
        raise
    finally:
        ms = (time.perf_counter() - t0) * 1000
        tx.dbc += ms
        tx.dbc_n += 1
        if (ms >= 1 or err is not None) and len(tx.steps) < MAX_STEPS:
            rec = {'t': 'conn', 'name': 'DB 접속', 'target': target, 'off': max(0, int((t0 - tx.t0) * 1000)), 'el': round(ms, 2), 'err': _err_text(err) if err is not None else None}
            up = _fn_top(tx)
            if up.i >= 0:
                rec['p'] = up.i
            up.kids += 1
            up.last = None
            tx.steps.append(rec)


def _sql_call(target, sql, fn, cursor=None, dq=True, a=None, many=False):
    st = Step('sql', shape(sql, dq), target)
    rec = st.start()
    _note_sql(rec, sql, a, many)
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


async def _sql_acall(target, sql, fn, cursor=None, dq=True, a=None, many=False):
    st = AStep('sql', shape(sql, dq), target)
    rec = st.start()
    _note_sql(rec, sql, a, many)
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
                return _sql_call(self.connection._watching_target, sql, lambda: mod.Cursor.execute(self, sql, *a, **k), self, a=a or tuple(k.values()))

            def executemany(self, sql, *a, **k):
                return _sql_call(self.connection._watching_target, sql, lambda: mod.Cursor.executemany(self, sql, *a, **k), self, a=a or tuple(k.values()), many=True)

            def executescript(self, sql, *a, **k):
                return _sql_call(self.connection._watching_target, sql, lambda: mod.Cursor.executescript(self, sql, *a, **k), self)

        class Connection(base):
            _watching_target = 'sqlite'

            def cursor(self, factory=None, *a, **k):
                return base.cursor(self, factory or Cursor, *a, **k)

            def execute(self, sql, *a, **k):
                return _sql_call(self._watching_target, sql, lambda: base.execute(self, sql, *a, **k), a=a or tuple(k.values()))

            def executemany(self, sql, *a, **k):
                return _sql_call(self._watching_target, sql, lambda: base.executemany(self, sql, *a, **k), a=a or tuple(k.values()), many=True)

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

    C.execute = lambda self, query, *a, **k: _sql_call(target(self), query, lambda: ex(self, query, *a, **k), self, a=a or tuple(k.values()))
    C.executemany = lambda self, query, *a, **k: _sql_call(target(self), query, lambda: exm(self, query, *a, **k), self, a=a or tuple(k.values()), many=True)


def _patch_pymysql_conn(mod):
    C = mod.Connection
    if getattr(C, '_watching_conn', False):
        return
    C._watching_conn = True
    real = C.connect

    @functools.wraps(real)
    def connect(self, *a, **k):
        db = getattr(self, 'db', None)
        if isinstance(db, bytes):
            db = db.decode('utf-8', 'replace')
        return _timed_connect('%s@%s' % (db or 'mysql', getattr(self, 'host', None) or 'localhost'), lambda: real(self, *a, **k))
    C.connect = connect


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
                    return _sql_call(_pg_target(self.connection), _sql_text(query), lambda: base.execute(self, query, *a, **k), self, False, a=a or tuple(k.values()))

                def executemany(self, query, *a, **k):
                    return _sql_call(_pg_target(self.connection), _sql_text(query), lambda: base.executemany(self, query, *a, **k), self, False, a=a or tuple(k.values()), many=True)
            made[base] = Cursor
        return made[base]

    def connect(*a, **k):
        k['cursor_factory'] = traced(k.get('cursor_factory') or ext.cursor)
        return _timed_connect('%s@%s' % (k.get('dbname') or k.get('database') or 'postgres', k.get('host') or 'localhost'), lambda: real_connect(*a, **k))

    mod.connect = connect


def _patch_psycopg3(mod):
    base = getattr(mod, 'Connection', None)
    if base is not None and not getattr(base, '_watching', False) and isinstance(base.__dict__.get('connect'), classmethod):
        base._watching = True
        real = base.__dict__['connect'].__func__

        @functools.wraps(real)
        def connect(cls, *a, **k):
            return _timed_connect('%s@%s' % (k.get('dbname') or 'postgres', k.get('host') or 'localhost'), lambda: real(cls, *a, **k))
        base.connect = classmethod(connect)
        if getattr(mod, 'connect', None) is not None:
            mod.connect = base.connect
    for name in ('Cursor', 'ClientCursor'):
        C = getattr(mod, name, None)
        if C is None or getattr(C, '_watching', False):
            continue
        C._watching = True

        def wrap(C=C):
            ex, exm = C.execute, C.executemany
            C.execute = lambda self, query, *a, **k: _sql_call(_pg_target(self.connection), _sql_text(query), lambda: ex(self, query, *a, **k), self, False, a=a or tuple(k.values()))
            C.executemany = lambda self, query, *a, **k: _sql_call(_pg_target(self.connection), _sql_text(query), lambda: exm(self, query, *a, **k), self, False, a=a or tuple(k.values()), many=True)
        wrap()
    for name in ('AsyncCursor', 'AsyncClientCursor'):
        C = getattr(mod, name, None)
        if C is None or '_watching' in C.__dict__:
            continue
        C._watching = True
        for m in ('execute', 'executemany'):
            if m in C.__dict__:
                _wrap_method(C, m, _async_sql(lambda self: _pg_target(self.connection), None, True, False))


def _async_sql(target, text, use_cursor, dq, flat=False):
    """async 로 된 SQL 실행 메서드를 감싼다. text 가 없으면 첫 인자가 문장이다. flat 이면 넣을 값이 묶음이 아니라 인자로 하나씩 온다 (asyncpg)."""
    def make(orig):
        async def call(self, *a, **k):
            try:
                q = text(self) if text else (a[0] if a else k.get('query', ''))
                t = target(self)
                v = a if text else a[1:]
                many = orig.__name__ == 'executemany'
                v = (list(v),) if flat and not many else v or tuple(k.values())
            except Exception:
                return await orig(self, *a, **k)
            return await _sql_acall(t, _sql_text(q), lambda: orig(self, *a, **k), self if use_cursor else None, dq, v, many)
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
            _wrap_method(Connection, m, _async_sql(target, None, False, False, True))
        if m in PreparedStatement.__dict__:  # SQLAlchemy 는 준비해 둔 문장으로 실행한다
            _wrap_method(PreparedStatement, m, _async_sql(lambda st: target(st._connection), lambda st: st._query, False, False, True))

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
    i = len(tx.steps) - 1
    while i > 0 and tx.steps[i] is not rec:  # 내용이 같은 구간이 여럿일 수 있어(되풀이해 보내는 메시지) 같은 객체로 찾는다
        i -= 1
    return '00-%s-%s%04x-01' % (tx.trace, tx.id, max(0, i))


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


# ---------------------------------------------------------------- Redis · MongoDB · RabbitMQ · Kafka
# 부른 것은 외부 호출('api') 구간에 kind 를 붙여 남긴다. 메시지에는 traceparent 머리글을 실어, 받는 쪽의 요청과 이어지게 한다.
# 값 · 검색 조건 · 문서 · 메시지 본문은 남기지 않는다. Redis 는 키의 모양만 남긴다 (user:1042 → user:?)
def _key_shape(k):
    """키에 섞인 사용자 정보(번호 · 메일 주소 · 세션 값)를 가린다. 다른 언어의 에이전트와 같은 규칙이다."""
    s = (bytes(k).decode('utf-8', 'replace') if isinstance(k, (bytes, bytearray, memoryview)) else str(k))[:400]
    s = re.sub(r'[^:/|]*@[^:/|]*', '?', s)
    s = re.sub(r'(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '?', s)
    s = re.sub(r'[^:/|.\-_]{12,}', lambda m: '?' if len(m.group()) >= 20 or re.search('[0-9]', m.group()) else m.group(), s)
    s = re.sub(r'(?i)[0-9a-f]{8,}', '?', s)
    return re.sub(r'\?+', '?', re.sub('[0-9]+', '?', s))[:80]


_REDIS_QUIET = frozenset('AUTH HELLO SELECT CLIENT INFO READONLY QUIT ASKING SUBSCRIBE PSUBSCRIBE SSUBSCRIBE UNSUBSCRIBE PUNSUBSCRIBE SUNSUBSCRIBE MONITOR'.split())
_REDIS_NOKEY = frozenset('SCAN ECHO XREAD XREADGROUP WAIT SCRIPT FUNCTION CONFIG ACL PING COMMAND CLUSTER LATENCY SLOWLOG DEBUG MODULE'.split())
_REDIS_EVAL = frozenset('EVAL EVALSHA EVAL_RO EVALSHA_RO FCALL FCALL_RO'.split())


def _redis_name(args):
    """명령과 인자 → 'Redis GET user:?'. 남기지 않을 명령이면 None"""
    first = args[0].decode('utf-8', 'replace') if isinstance(args[0], bytes) else str(args[0])
    words = first[:400].split()  # 'MEMORY USAGE' 처럼 두 마디를 한 인자로 주기도 한다
    cmd, rest = words[0].upper()[:40], words[1:] + list(args[1:4])
    if cmd in _REDIS_QUIET:
        return None
    if cmd in _REDIS_EVAL:  # 첫 인자는 스크립트라 남기지 않는다
        return 'Redis %s %s' % (cmd, _key_shape(rest[2])) if len(rest) > 2 and str(rest[1]) != '0' else 'Redis ' + cmd
    k = rest[0] if rest and cmd not in _REDIS_NOKEY else None
    if isinstance(k, (list, tuple)):
        k = k[0] if k else None
    return 'Redis %s %s' % (cmd, _key_shape(k)) if isinstance(k, (str, bytes, bytearray, memoryview, int, float)) else 'Redis ' + cmd


def _safe_text(e, text):
    """Redis · MongoDB 의 예외 문구에는 넣으려던 값이 들어 있다. 그 부분을 뺀다."""
    mod = next((c.__module__ for c in type(e).__mro__ if c.__module__.startswith(('redis.', 'bson', 'pymongo'))), '')
    if 'dup key: ' in text:  # 다른 라이브러리(mongoengine 등)가 문구를 옮겨 담은 것
        text = re.sub(r'(?s)dup key: .*', 'dup key: ?', text)
    if mod.startswith('redis.'):
        text = re.sub(r'(?s)^(Command # \d+) \(.*\) (of pipeline caused error)', r'\1 \2', text)
        return re.sub(r'(?s)(with args beginning with:).*', r'\1 ?', text)
    if mod.startswith('bson'):
        return '문서를 BSON 으로 바꾸지 못했습니다'
    if mod.startswith('pymongo'):
        d = getattr(e, 'details', None)
        d = d if isinstance(d, dict) else {}
        bad = (d.get('writeErrors') or [None])[0]
        code = bad.get('code') if isinstance(bad, dict) else getattr(e, 'code', None) or d.get('code')
        if bad or type(e).__name__ in ('DuplicateKeyError', 'WriteError'):
            return _mongo_write(code)
        if code is not None or d:
            return 'MongoDB 오류 (코드 %s%s)' % (code, ' · %s' % d['codeName'] if d.get('codeName') else '')
    return text


def _mongo_write(code):
    return 'MongoDB 쓰기 실패 (코드 %s%s)' % (code, ' · 중복된 값' if code == 11000 else '')


def _mq_open(cls, kind, read, a, k):
    """요청 안이면 구간을 시작해 돌려준다. read(인자들) 은 (이름, 대상)"""
    tx = _tx_var.get()
    if tx is None or tx.over:
        return None
    try:
        name, target = read(*a, **k)
        if not name:
            return None
        st = cls('api', name[:200], target)
    except Exception:
        return None
    rec = st.start()
    if rec is not None:
        rec['kind'] = kind
    return st


def _takes(orig, *names):
    """감쌀 함수의 인자가 아는 순서와 같은가. 다르면(아주 오래된 버전) 손대지 않는다."""
    if orig.__code__.co_varnames[1:1 + len(names)] != names:
        raise TypeError('%s 의 인자가 다릅니다' % orig.__name__)
    return orig


def _around(kind, read):
    """함수를 감싸 부른 것을 구간으로 남긴다. 원래 함수가 비동기면 비동기로 감싼다."""
    def make(orig):
        if getattr(getattr(orig, '__code__', None), 'co_flags', 0) & 0x80:
            async def call(*a, **k):
                st = _mq_open(AStep, kind, read, a, k)
                if st is None:
                    return await orig(*a, **k)
                try:
                    r = await orig(*a, **k)
                except BaseException as e:
                    st.stop(e)
                    raise
                st.stop()
                return r
        else:
            def call(*a, **k):
                st = _mq_open(Step, kind, read, a, k)
                if st is None:
                    return orig(*a, **k)
                try:
                    r = orig(*a, **k)
                except BaseException as e:
                    st.stop(e)
                    raise
                st.stop()
                return r
        return functools.wraps(orig)(call)
    return make


def _on_fail(kind, name, target):
    """접속처럼 실패했을 때만 구간으로 남기는 것"""
    def make(orig):
        def note(a, k, t0, e):
            tx = _tx_var.get()
            if tx is None or tx.over or tx.api_depth or _astep_var.get():
                return
            try:
                st = AStep('api', name, target(*a, **k))
                rec = st.start()
                if rec is not None:
                    rec['kind'], rec['off'], st._t0 = kind, max(0, int((t0 - tx.t0) * 1000)), t0
                st.stop(e)
            except Exception:
                pass
        if getattr(getattr(orig, '__code__', None), 'co_flags', 0) & 0x80:
            async def call(*a, **k):
                t0 = time.perf_counter()
                try:
                    return await orig(*a, **k)
                except Exception as e:
                    note(a, k, t0, e)
                    raise
        else:
            def call(*a, **k):
                t0 = time.perf_counter()
                try:
                    return orig(*a, **k)
                except Exception as e:
                    note(a, k, t0, e)
                    raise
        return functools.wraps(orig)(call)
    return make


def _parent_of(headers):
    """받은 메시지의 머리글(dict 또는 (이름, 값) 목록)에서 traceparent"""
    try:
        for k, v in headers.items() if isinstance(headers, dict) else headers or ():
            if str(k).lower() == 'traceparent':
                return v.decode('ascii', 'replace') if isinstance(v, bytes) else v
    except Exception:
        pass
    return None


def _until_done(st, rec):
    """부른 뒤 나중에 끝나는 전송: 요청이 아직 처리 중이면 답을 받을 때까지로 시간을 고친다."""
    tx, t0 = st.tx, st._t0

    def done(err=None):
        try:
            if tx.over:
                return
            ms = round((time.perf_counter() - t0) * 1000, 2)
            with _lock:
                tx.api_ns += ms - rec['el']
            rec['el'] = ms
            if err is not None:
                rec['err'] = _err_text(err) if isinstance(err, BaseException) else str(err)[:500]
        except Exception:
            pass
    return done


# ---------- 받은 메시지 하나 = 요청 한 건 ----------
def _receive(name, headers):
    """메시지 처리를 시작한다. 이미 다른 요청 안이면(답을 기다리는 RPC 등) 그 요청의 일로 둔다."""
    tx = _tx_var.get()
    return begin_tx(name[:200], _parent_of(headers)) if tx is None or tx.over else None


_cut = {}  # 스레드 번호 → (코드, 멈춘 자리, 요청, 기록): 방금 도중에 벗어난 반복문. 예외 때문이었는지 _fn_unwind 가 알려 준다


class _Loop(object):
    """for 문으로 메시지를 하나씩 꺼내 처리하는 곳: 한 바퀴가 요청 한 건이다.
    다음 것을 달라고 할 때 끝난다. 반복문을 벗어나면(break · return · 예외) 파이썬이 이 객체를 바로 치우므로 그때 끝난다."""

    def __init__(self, it, read):
        self._it, self._read, self._on = it, read, None

    def __iter__(self):
        return self

    def __next__(self):
        self._end()
        m = next(self._it)
        try:
            _cut.pop(threading.get_ident(), None)
            to = self._read(m)
            self._on = _receive(*to) if to else None
        except Exception:
            pass
        return m

    def _end(self):
        on, self._on = self._on, None
        if on:
            return end_tx(on[0], on[1])

    def __del__(self):
        try:
            on = self._on
            rec = self._end()
            if rec is not None and threading.get_ident() == on[0].thread:
                f = sys._getframe(1)
                _cut[on[0].thread] = f.f_code, f.f_lasti, on[0], rec
        except Exception:
            pass

    def __getattr__(self, k):
        return getattr(self._it, k)


def _loop_failed(code, error):
    """반복문이 있던 함수가 예외로 끝났다. 그 예외가 난 자리가 반복문이 멈춘 자리와 같으면 메시지 처리의 실패다."""
    me = threading.get_ident()
    cut = _cut.get(me)
    if cut is None or cut[0] is not code:
        return
    del _cut[me]
    if isinstance(error, (GeneratorExit, StopIteration)):  # 앱이 만든 generator 안의 반복문을 바깥에서 닫은 것
        return
    tb = error.__traceback__
    while tb is not None and tb.tb_frame.f_code is not code:
        tb = tb.tb_next
    if tb is None or tb.tb_lasti != cut[1]:
        return
    token = _tx_var.set(cut[2])
    note_exception(error)
    _tx_var.reset(token)
    cut[3]['error'] = _err_text(error)


# ---------- Redis (redis-py) ----------
def _redis_at(c):
    pool = getattr(c, 'connection_pool', None)
    if pool is None:  # 클러스터
        m = c.nodes_manager
        n = m.default_node or next(iter(m.startup_nodes.values()))
        return '%s:%s' % (n.host, n.port)
    k = pool.connection_kwargs
    return str(k['path']) if k.get('path') else '%s:%s' % (k.get('host') or getattr(pool, 'service_name', None) or 'localhost', k.get('port') or 6379)


def _redis_many(p, *a, **k):
    n = len(p)
    if not n:
        return None, None
    multi = any(getattr(p, f, None) is True for f in ('transaction', 'is_transaction', '_transaction', 'explicit_transaction')) or 'Transaction' in type(getattr(p, '_execution_strategy', None)).__name__
    return 'Redis %s (%d개)' % ('MULTI' if multi else 'PIPELINE', n), _redis_at(getattr(p, 'cluster_client', None) or getattr(p, '_client', None) or p)


def _patch_redis(mod):
    one = _around('redis', lambda c, *a, **k: (_redis_name(a), _redis_at(c)))
    for name in ('Redis', 'RedisCluster'):
        if hasattr(mod, name):
            _wrap_method(getattr(mod, name), 'execute_command', one)
    for name in ('Pipeline', 'ClusterPipeline'):  # 묶어 보내는 것은 한 줄로
        if hasattr(mod, name):
            _wrap_method(getattr(mod, name), 'immediate_execute_command', one)
            _wrap_method(getattr(mod, name), 'execute', _around('redis', _redis_many))


# ---------- MongoDB (pymongo) ----------
# 명령 하나하나를 알려 주는 공식 길(CommandListener)의 문지기를 고친다. 이미 만들어 둔 클라이언트에도, 비동기 클라이언트에도 통한다.
_MONGO_QUIET = frozenset('hello ismaster isMaster ping saslStart saslContinue endSessions killCursors getnonce authenticate buildInfo'.split())
_mongo_var = contextvars.ContextVar('watching_mongo', default=None)


def _patch_pymongo(mod):
    L = mod._EventListeners
    if '_watching' in L.__dict__:
        return
    L._watching = True
    asked = L.__dict__['enabled_for_commands'].fget  # 애플리케이션이 직접 단 것이 있는가
    start, success, failure = L.publish_command_start, L.publish_command_success, L.publish_command_failure

    def enabled(self):
        if asked(self):
            return True
        tx = _tx_var.get()
        return tx is not None and not tx.over

    def end(exc=None, err=None):
        st = _mongo_var.get()
        if st is None:
            return
        _mongo_var.set(None)
        if err and st.rec is not None:
            st.rec['err'] = err
        st.stop(exc)

    def publish_start(self, command, database_name, request_id, connection_id, *a, **k):
        try:
            tx = _tx_var.get()
            if _mongo_var.get() is not None:  # 끝났다는 소식 없이 끊긴 것 (비동기 작업의 취소)
                end(None, '중단됨')
            verb = next(iter(command))
            if tx is not None and not tx.over and not tx.api_depth and not _astep_var.get() and verb not in _MONGO_QUIET:
                coll = command.get('collection') if verb == 'getMore' else command[verb]
                host, port = connection_id
                st = AStep('api', ('MongoDB %s %s%s' % (verb, database_name, '.' + coll if isinstance(coll, str) else ''))[:200], '%s:%s' % (host, port) if port else str(host))
                rec = st._flat(tx, lambda: Step.start(st))  # 시작과 끝을 따로 알려 오므로 겹침 표시(_astep_var)는 하지 않는다
                if rec is not None:
                    rec['kind'] = 'mongodb'
                _mongo_var.set(st)
        except Exception:
            pass
        if asked(self):
            start(self, command, database_name, request_id, connection_id, *a, **k)

    def publish_success(self, duration, reply, command_name, *a, **k):
        try:
            bad = reply.get('writeErrors') if command_name in ('insert', 'update', 'delete') else None  # 쓰기 실패는 정상 응답 안에 담겨 온다
            end(None, _mongo_write(bad[0].get('code')) if bad else None)
        except Exception:
            pass
        if asked(self):
            success(self, duration, reply, command_name, *a, **k)

    def publish_failure(self, *a, **k):
        try:
            end(sys.exc_info()[1], 'MongoDB 오류')
        except Exception:
            pass
        if asked(self):
            failure(self, *a, **k)

    L.enabled_for_commands = property(enabled, doc=L.__dict__['enabled_for_commands'].__doc__)
    L.publish_command_start, L.publish_command_success, L.publish_command_failure = publish_start, publish_success, publish_failure


def _patch_mongo_topology(mod):  # 서버에 닿지 못하면 명령을 보내기도 전에 실패한다
    _wrap_method(mod.Topology, 'select_server', _on_fail('mongodb', 'MongoDB 접속', lambda t, *a, **k: '%s:%s' % sorted(t._settings.seeds)[0]))


# ---------- RabbitMQ (pika) ----------
def _rabbit_name(queue):  # 서버가 지어 준 이름은 접속할 때마다 다르다
    return re.sub(r'^amq\.(gen-|rabbitmq\.reply-to).*', r'amq.\1?', str(queue or ''), flags=re.S)


def _rabbit_send(exchange, key):
    return 'RabbitMQ 보내기 ' + ('%s%s' % (exchange, '/' + str(key) if key else '') if exchange else _rabbit_name(key))


def _pika_at(p):
    p = p[0] if isinstance(p, (list, tuple)) else p
    return '%s:%s' % (getattr(p, 'host', None) or 'localhost', getattr(p, 'port', None) or 5672)


def _pika_publish(params):
    def make(orig):
        _takes(orig, 'exchange', 'routing_key', 'body', 'properties')

        def basic_publish(self, exchange, routing_key, body, properties=None, *a, **k):
            st = _mq_open(Step, 'rabbitmq', lambda: (_rabbit_send(exchange, routing_key), _pika_at(params(self))), (), {})
            if st is None:
                return orig(self, exchange, routing_key, body, properties, *a, **k)
            try:
                if st.rec is not None and _parent_of(getattr(properties, 'headers', None)) is None:
                    p = copy.copy(properties) if properties is not None else sys.modules['pika'].spec.BasicProperties()
                    p.headers = dict(p.headers or {}, traceparent=_trace_header(st, st.rec))
                    properties = p
            except Exception:
                pass
            try:
                r = orig(self, exchange, routing_key, body, properties, *a, **k)
            except BaseException as e:
                st.stop(e)
                raise
            st.stop()
            return r
        return functools.wraps(orig)(basic_publish)
    return make


def _pika_consume(orig):
    _takes(orig, 'queue', 'on_message_callback')

    def basic_consume(self, queue, on_message_callback, *a, **k):
        cb = on_message_callback
        if not callable(cb) or str(getattr(cb, '__module__', '')).startswith('pika.'):  # pika 가 자기 안에서 넘겨주는 것
            return orig(self, queue, cb, *a, **k)

        @functools.wraps(cb, updated=())
        def on_message(ch, method, properties, body):
            try:
                on = _receive('RabbitMQ 받기 ' + _rabbit_name(queue), getattr(properties, 'headers', None))
            except Exception:
                on = None
            if on is None:
                return cb(ch, method, properties, body)
            try:
                r = cb(ch, method, properties, body)
            except BaseException as e:
                note_exception(e)
                end_tx(on[0], on[1], _err_text(e))
                raise
            end_tx(on[0], on[1])
            return r
        return orig(self, queue, on_message, *a, **k)
    return functools.wraps(orig)(basic_consume)


def _patch_pika_blocking(mod):
    C = mod.BlockingChannel
    _wrap_method(C, 'basic_publish', _pika_publish(lambda c: c.connection._impl.params))
    _wrap_method(C, 'basic_consume', _pika_consume)
    # for method, properties, body in channel.consume(...): 기다리다 만 것은 (None, None, None) 으로 온다
    _wrap_method(C, 'consume', lambda orig: functools.wraps(_takes(orig, 'queue'))(lambda self, queue, *a, **k: _Loop(
        orig(self, queue, *a, **k), lambda m: ('RabbitMQ 받기 ' + _rabbit_name(queue), getattr(m[1], 'headers', None)) if m[0] is not None else None)))
    _wrap_method(mod.BlockingConnection, '__init__', _on_fail('rabbitmq', 'RabbitMQ 접속', lambda c, parameters=None, *a, **k: _pika_at(parameters)))


def _patch_pika_threads(mod):  # pika 1.5 의 새 연결 (pika.Connection)
    _wrap_method(mod.Channel, 'basic_publish', _pika_publish(lambda c: c._wrapper._connection.params))
    _wrap_method(mod.Channel, 'basic_consume', _pika_consume)
    _wrap_method(mod.Connection, '__init__', _on_fail('rabbitmq', 'RabbitMQ 접속', lambda c, parameters=None, *a, **k: _pika_at(parameters)))


def _patch_pika_channel(mod):
    _wrap_method(mod.Channel, 'basic_publish', _pika_publish(lambda c: c.connection.params))
    _wrap_method(mod.Channel, 'basic_consume', _pika_consume)


# ---------- Kafka (kafka-python · confluent-kafka) ----------
def _first_server(v):
    v = v.split(',') if isinstance(v, str) else list(v or [])
    return str(v[0]).strip() if v else 'kafka'


def _patch_kafka_producer(mod):
    def make(orig):
        _takes(orig, 'topic', 'value', 'key', 'headers')

        def send(self, topic, *a, **k):
            st = _mq_open(Step, 'kafka', lambda: ('Kafka 보내기 %s' % topic, _first_server(self.config.get('bootstrap_servers'))), (), {})
            if st is None:
                return orig(self, topic, *a, **k)
            rec, done = st.rec, None
            try:
                if rec is not None:
                    done = _until_done(st, rec)
                    h = a[2] if len(a) > 2 else k.get('headers')
                    v = self.config.get('api_version')
                    if (h is None or isinstance(h, list)) and _parent_of(h) is None and not (isinstance(v, tuple) and v < (0, 11)):  # 0.11 보다 오래된 서버는 머리글을 모른다
                        h = (h or []) + [('traceparent', _trace_header(st, rec).encode('ascii'))]
                        if len(a) > 2:
                            a = a[:2] + (h,) + a[3:]
                        else:
                            k['headers'] = h
            except Exception:
                pass
            try:
                f = orig(self, topic, *a, **k)
            except BaseException as e:
                st.stop(e)
                raise
            st.stop()
            if done is not None:
                try:
                    f.add_callback(lambda _: done())
                    f.add_errback(done)
                except Exception:
                    pass
            return f
        return functools.wraps(orig)(send)
    _wrap_method(mod.KafkaProducer, 'send', make)


def _patch_kafka_consumer(mod):
    _wrap_method(mod.KafkaConsumer, '__iter__', lambda orig: functools.wraps(orig)(lambda self: _Loop(
        orig(self), lambda m: ('Kafka 받기 %s' % m.topic, getattr(m, 'headers', None)))))


def _patch_confluent(mod):
    """C 로 만든 클래스라 고칠 수 없다. 물려받은 클래스로 바꿔 놓는다."""
    P = mod.Producer
    if getattr(P, '_watching', False):
        return
    order = ('value', 'key', 'partition', 'callback', 'on_delivery', 'timestamp', 'headers')

    class Producer(P):
        _watching = True

        def __init__(self, *a, **k):
            P.__init__(self, *a, **k)
            try:
                c = dict(a[0] if a else {}, **k)
                self._watching_at = _first_server(c.get('bootstrap.servers') or c.get('metadata.broker.list'))
            except Exception:
                self._watching_at = 'kafka'

        def produce(self, topic, *a, **k):
            st = _mq_open(Step, 'kafka', lambda: ('Kafka 보내기 %s' % topic, self._watching_at), (), {})
            if st is None:
                return P.produce(self, topic, *a, **k)
            try:
                if st.rec is not None and not set(order[:len(a)]) & set(k):
                    kw = dict(zip(order, a), **k)
                    h = kw.get('headers')
                    if (not h or isinstance(h, (dict, list))) and _parent_of(h) is None:
                        v = _trace_header(st, st.rec)
                        kw['headers'] = dict(h, traceparent=v) if isinstance(h, dict) else list(h or []) + [('traceparent', v)]
                    for name in ('callback', 'on_delivery'):
                        if callable(kw.get(name)):
                            kw[name] = self._watching_told(kw[name], _until_done(st, st.rec))
                    a, k = (), kw
            except Exception:
                pass
            try:
                r = P.produce(self, topic, *a, **k)
            except BaseException as e:
                st.stop(e)
                raise
            st.stop()
            return r

        @staticmethod
        def _watching_told(cb, done):
            def told(err, msg):
                done(err)
                return cb(err, msg)
            return told

    Producer.__doc__, Producer.__module__, Producer.__qualname__ = P.__doc__, P.__module__, P.__qualname__
    Producer.produce.__doc__, Producer.produce.__qualname__ = P.produce.__doc__, 'Producer.produce'
    mod.Producer = Producer
    pkg = sys.modules.get('confluent_kafka')
    if getattr(pkg, 'Producer', None) is P:
        pkg.Producer = Producer


# ---------- Celery (kombu) ----------
_BROKER = {'amqp': ('rabbitmq', 'RabbitMQ', 5672), 'redis': ('redis', 'Redis', 6379)}


def _patch_kombu(mod):
    def make(orig):
        _takes(orig, 'body', 'routing_key')

        def publish(self, body, *a, **k):
            kind = 'rabbitmq'

            def read():
                c = self.connection
                nonlocal kind
                kind, label, port = _BROKER[c.transport.driver_type]
                ex = k.get('exchange')
                ex = self.exchange if ex is None else ex
                return _rabbit_send(getattr(ex, 'name', ex), (a[0] if a else k.get('routing_key')) or self.routing_key).replace('RabbitMQ', label, 1), '%s:%s' % (c.hostname or 'localhost', c.port or port)
            st = _mq_open(Step, 'rabbitmq', read, (), {})
            if st is None:
                return orig(self, body, *a, **k)
            try:
                if st.rec is not None:
                    st.rec['kind'] = kind
                    if len(a) < 9 and _parent_of(k.get('headers')) is None:
                        k['headers'] = dict(k.get('headers') or {}, traceparent=_trace_header(st, st.rec))
            except Exception:
                pass
            try:
                r = orig(self, body, *a, **k)
            except BaseException as e:
                st.stop(e)
                raise
            st.stop()
            return r
        return functools.wraps(orig)(publish)
    _wrap_method(mod.Producer, 'publish', make)


def _patch_celery(mod):
    """작업 하나의 실행 = 요청 한 건. Celery 가 공식으로 알려 주는 신호를 쓴다."""
    def start(task=None, **k):
        rq = task.request
        if getattr(rq, 'is_eager', False):  # 큐를 거치지 않고 그 자리에서 실행한 것
            return
        c = task.app.conf
        url = str(c.get('broker_read_url') or c.get('broker_url') or 'amqp')
        label = 'Redis' if re.match('redis|sentinel', url) else 'RabbitMQ' if re.match('amqp|pyamqp|librabbitmq', url) else 'Celery'
        rq._watching = _receive('%s 받기 %s' % (label, task.name), {'traceparent': getattr(rq, 'traceparent', None)})

    def fail(exception=None, **k):
        note_exception(exception)

    def stop(task=None, **k):
        on = task.request.__dict__.pop('_watching', None)
        if on:
            end_tx(on[0], on[1], on[0].exc)
    for sig, fn in ((mod.task_prerun, start), (mod.task_failure, fail), (mod.task_postrun, stop)):
        sig.connect(fn, weak=False, dispatch_uid='watching')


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
        on = _tx_var.get()
        if on is not None:  # 개발 서버(http.server)가 이미 세고 있다: 본문만 여기서 베낀다
            if on.http is not None and on.http.buf is not None and not on.http.size and environ.get('wsgi.input') is not None and not isinstance(environ['wsgi.input'], _Input):
                environ['wsgi.input'] = _Input(environ['wsgi.input'], on.http)
            return app(environ, start_response)
        prefix = _utf8(environ.get('SCRIPT_NAME') or '')
        method, path = environ.get('REQUEST_METHOD', 'GET'), prefix + _utf8(environ.get('PATH_INFO') or '/')
        leave = gate(method, path, prefix)
        if leave is False:
            headers, body = busy_reply(method, environ.get('HTTP_ACCEPT'))
            start_response('503 Service Unavailable', headers)
            return [body]
        tx, token = begin_tx('%s %s' % (method, route(path)), environ.get('HTTP_TRACEPARENT'), environ.get('HTTP_X_WATCHING_RUM'), environ.get('REMOTE_ADDR'), environ.get('HTTP_X_FORWARDED_FOR'), leave)
        qs = environ.get('QUERY_STRING')
        _http(tx, method, environ.get('RAW_URI') or environ.get('REQUEST_URI') or path + ('?' + qs if qs else ''), lambda k: environ.get({'content-type': 'CONTENT_TYPE', 'content-length': 'CONTENT_LENGTH'}.get(k) or 'HTTP_' + k.upper().replace('-', '_')))
        if tx.http is not None and tx.http.buf is not None and environ.get('wsgi.input') is not None:
            environ['wsgi.input'] = _Input(environ['wsgi.input'], tx.http)
        link = _link(tx, environ.get('HTTP_SEC_FETCH_DEST'), environ.get('HTTP_SEC_FETCH_SITE'), environ.get('HTTP_REFERER'), environ.get('HTTP_ACCEPT'))

        def sr(status, headers, exc_info=None):
            try:
                tx.status = int(str(status).split(' ')[0])
                if tx.http is not None:
                    tx.http.answer(tx.status, headers)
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
            qs = (scope.get('query_string') or b'').decode('latin-1')
            raw = (scope.get('raw_path') or b'').decode('latin-1').split('?')[0]  # path 는 이미 푼 글이라 받은 그대로가 아니다
            if raw and prefix and not raw.startswith(prefix):
                raw = prefix + raw
            _http(tx, method, (raw or path) + ('?' + qs if qs else ''), headers.get)
            if tx.http is not None and tx.http.buf is not None:
                take = receive

                async def receive():
                    m = await take()
                    if m.get('type') == 'http.request':
                        tx.http.feed(m.get('body'))
                    return m
            link = _link(tx, headers.get('sec-fetch-dest'), headers.get('sec-fetch-site'), headers.get('referer'), headers.get('accept'))

            async def tsend(message):
                if message.get('type') == 'http.response.start':
                    tx.status = int(message.get('status') or 0)
                    if tx.http is not None:
                        tx.http.answer(tx.status, message.get('headers') or [])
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
                    _http(self._watching[0], self.command, self.path, self.headers.get)
                    self._watching_link = _link(self._watching[0], self.headers.get('sec-fetch-dest'), self.headers.get('sec-fetch-site'), self.headers.get('referer'), self.headers.get('accept'))
                except Exception:
                    pass
            return ok
        return parse_request

    def make_header(orig):
        def send_header(self, keyword, value):
            w = self.__dict__.get('_watching')
            if w and w[0].http is not None:
                try:
                    w[0].http.answer(w[0].http.st, ((keyword, value),))
                except Exception:
                    pass
            return orig(self, keyword, value)
        return send_header

    def make_send(orig):
        def send_response(self, code, message=None):
            w = getattr(self, '_watching', None)
            if w:
                try:
                    w[0].status = int(code)
                    if w[0].http is not None:
                        w[0].http.st = int(code)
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
    _wrap_method(B, 'send_header', make_header)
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
    'pymysql.connections': _patch_pymysql_conn,
    'psycopg2': _patch_psycopg2,
    'psycopg': _patch_psycopg3,
    'asyncpg': _patch_asyncpg,
    'aiomysql.cursors': _patch_aiomysql_cursors,
    'httpx': _patch_httpx,
    'aiohttp': _patch_aiohttp,
    'redis.client': _patch_redis,
    'redis.cluster': _patch_redis,
    'redis.asyncio.client': _patch_redis,
    'redis.asyncio.cluster': _patch_redis,
    'pymongo.monitoring': _patch_pymongo,
    'pymongo.topology': _patch_mongo_topology,
    'pymongo.synchronous.topology': _patch_mongo_topology,
    'pymongo.asynchronous.topology': _patch_mongo_topology,
    'pika.adapters.blocking_connection': _patch_pika_blocking,
    'pika.adapters.thread_safe_connection': _patch_pika_threads,
    'pika.channel': _patch_pika_channel,
    'kafka.producer.kafka': _patch_kafka_producer,
    'kafka.consumer.group': _patch_kafka_consumer,
    'confluent_kafka.cimpl': _patch_confluent,
    'kombu.messaging': _patch_kombu,
    'celery.signals': _patch_celery,
}
# 캐시 · 문서 저장소 · 메시지 큐 (WATCHING_MQ=0 이면 끈다)
_MQ_MODS = ('redis.', 'pymongo.', 'pika.', 'kafka.', 'confluent_kafka.', 'kombu.', 'celery.')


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
    return {'lang': 'python', 'rss': _rss(), 'cpu': round(pct, 1), 'threads': threading.active_count(), 'fds': _fds(), 'gcN': max(0, d), 'objects': len(gc.get_objects()) if CFG.get('count_objects') else 0, 'up': round(now - _T0)}


def _agent_v():
    """에이전트의 버전: 파일 내용의 지문. 수집 서버가 가진 것과 다르면 화면에 "옛 버전"으로 나온다."""
    if CFG.get('agent_v') is None:
        try:
            import hashlib
            with open(os.path.realpath(__file__).replace('.pyc', '.py'), 'rb') as f:
                CFG['agent_v'] = hashlib.sha1(f.read().replace(b'\r\n', b'\n')).hexdigest()[:7]
        except Exception:
            CFG['agent_v'] = ''
    return CFG['agent_v']


def _fds():
    try:
        return len(os.listdir('/proc/self/fd')) if sys.platform.startswith('linux') else None
    except Exception:
        return None


# ---------------------------------------------------------------- 원격 진단 (관리자가 화면에서 시킨 것만. WATCHING_DIAG=0 이면 받지 않는다)
_ENV_SECRET = re.compile(r'pass(?!ive|enger|age|es\b)|passwd|pwd|(^|[_.\-])pw$|passphrase|secret|token|credential|authoriz|(^|[_.\-])auth$|(api|access|private|encrypt\w*|sign\w*|master|account|storage|license|_|-|\.)key$|^key$|jwt|cookie|session_?id|dsn$|salt$|webhook|access_?key|private_?key', re.I)
_ENV_KV = re.compile(r'''\b([\w.\-]*(?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key|accountkey|sharedaccesskey)[\w.\-]*\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;&,"']+)''', re.I)

# 글 속에 띄어 쓴 비밀: "app --db-password abc" (실행 명령을 담은 환경 변수 등)
_ENV_SPACED = re.compile(r'''(^|[\s"'=])(--?(?:[\w.\-]*(?:pass(?!ive|enger|age|es\b)|pwd|secret|token|credential|(?:api|access|private)[-_]?key)[\w.\-]*|(?:[\w.\-]*[_.\-])?(?:pw|auth|key))\s+)(?!--|-\w(?:\s|$))("[^"]*"|'[^']*'|\S+)''', re.I)


def _env_safe(k, v):
    v = '' if v is None else str(v)
    if not v:
        return ''
    if re.match(r'(?i)(old)?pwd$', k) and re.match(r'/|[A-Za-z]:[\\/]', v):
        return v  # 지금 폴더
    if _ENV_SECRET.search(k):
        return '***'
    # 이름으로는 모르지만 무작위 키처럼 생긴 값 (글자와 숫자가 섞인 20자 넘는 한 덩어리). 커밋 번호처럼 남겨도 되는 것은 이름으로 가려낸다
    if re.match(r'^[A-Za-z0-9+=_-]{20,}$', v) and re.search(r'\d.*\d.*\d', v) and re.search(r'[A-Za-z].*[A-Za-z]', v) and not re.search(r'sha|commit|revision|digest|hash|version|build|image|host|name|region|zone|node|pod|_id$|\.id$', k, re.I):
        return '***'
    v = re.sub(r'([a-z][\w+.\-]*://)([^/@\s"\']*)@', r'\1***@', v[:2000], flags=re.I)
    return re.sub(r'eyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?', '***', _ENV_SPACED.sub(r'\1\2***', _ENV_KV.sub(r'\1***', v)))


def _args_safe(items):
    """실행 명령의 인자 목록: --password=abc 는 값만, --password abc 처럼 띄어 쓴 것은 다음 칸을 가린다. 주소나 띄어쓰기가 든 글은 = 앞에도 비밀이 있을 수 있어 통째로 본다."""
    out, hide = [], False
    for a in items:
        if hide and not re.match(r'--|-\w?$', a):
            out.append('***')
            hide = False
            continue
        hide = bool(re.match(r'--?[\w.\-]+$', a) and _ENV_SECRET.search(a))
        k, eq, v = a.partition('=')
        if eq and k and '://' not in k and not re.search(r'\s', k):  # 이름=값
            out.append(k + eq + _env_safe(k, v))
            continue
        k, eq, v = _env_safe('', a).partition('=')
        out.append(k + eq + ('***' if eq and _ENV_SECRET.search(k) else v))
    return out


def _diag_threads():
    names = {t.ident: t for t in threading.enumerate()}
    out = []
    for ident, frame in sys._current_frames().items():
        t = names.get(ident)
        if t is not None and t.name.startswith('watching'):
            continue
        stack = []
        while frame is not None and len(stack) < 40:
            stack.append('%s (%s:%d)' % (frame.f_code.co_name, frame.f_code.co_filename.replace('\\', '/'), frame.f_lineno))
            frame = frame.f_back
        top = stack[0].split(' (')[0] if stack else ''
        out.append({'name': t.name if t else str(ident), 'id': ident, 'daemon': bool(t and t.daemon), 'state': 'WAITING' if top in _IDLE else 'RUNNABLE', 'stack': stack})
    return {'threads': out, 'deadlocked': []}


def _diag_env():
    libs = []
    try:
        from importlib import metadata
        for d in metadata.distributions():
            n = d.metadata['Name']
            if n:
                libs.append([n, d.version or '', 1 if n.replace('-', '_').lower() in sys.modules or n.lower() in sys.modules else 0])
    except Exception:
        pass
    args = _args_safe((getattr(sys, 'orig_argv', None) or [sys.executable])[:50])
    return {'env': [[k, _env_safe(k, v)] for k, v in sorted(os.environ.items())[:500]], 'args': args, 'libs': sorted(libs, key=lambda x: x[0].lower())[:2000],
            'props': [['sys.path', os.pathsep.join(sys.path)[:2000]], ['sys.prefix', sys.prefix], ['getfilesystemencoding', sys.getfilesystemencoding()], ['recursionlimit', str(sys.getrecursionlimit())]]}


def _diag_histo():
    n, size, total = {}, {}, 0
    for i, o in enumerate(gc.get_objects()):
        if i >= 3000000:
            break
        t = type(o)
        k = '%s.%s' % (t.__module__, t.__qualname__) if t.__module__ != 'builtins' else t.__qualname__
        try:
            b = sys.getsizeof(o)
        except Exception:
            b = 0
        n[k] = n.get(k, 0) + 1
        size[k] = size.get(k, 0) + b
        total += b
    return {'classes': [{'name': k, 'count': n[k], 'bytes': size[k]} for k in sorted(size, key=size.get, reverse=True)[:40]], 'totalBytes': total}


_diag_done = {}


def _run_diag(cmds):
    for c in cmds[:3]:
        cid, kind = str(c.get('id') or ''), c.get('kind')
        if not re.match(r'^[0-9a-f]{4,40}$', cid) or cid in _diag_done:
            continue
        _diag_done[cid] = 1
        body = {'type': 'diag', 'agent': CFG['app'], 'id': cid}
        try:
            f = {'threads': _diag_threads, 'env': _diag_env, 'histo': _diag_histo}.get(kind)
            if f is None:
                raise ValueError('이 에이전트가 모르는 진단 종류: %s' % kind)
            body.update(ok=True, result=f())
        except Exception as e:
            body.update(ok=False, error=str(e)[:300])
        try:
            _post(body)
        except Exception:
            pass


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
    _held[0] = 0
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
    if back.get('cmd') and CFG.get('diag', True):
        t = threading.Thread(target=_run_diag, args=(back['cmd'],), name='watching-diag')
        t.daemon = True
        t.start()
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


def _json(x):
    return json.dumps(x, ensure_ascii=False, default=str).encode('utf-8', 'replace')


def _pack(msg, batch):
    """보낼 글(바이트)로 바꾼다. 크면 뒤쪽을 다음 차례로 미룬다. batch 는 이번에 실제로 보내는 것만 남는다.
    한꺼번에 바꾸면 그동안 앱의 다른 스레드가 모두 멈춘다: 요청 하나씩 바꾸며 사이사이 자리를 내준다."""
    msg = {k: v for k, v in msg.items() if k != 'tx'}
    head = _json(msg)
    if len(head) > MAX_BODY and msg.pop('logs', None) is not None:
        head = _json(msg)
    room = MAX_BODY - len(head)
    parts, total, quiet, i = [], 0, 0, 0
    while i < len(batch):
        p = _json(batch[i])
        if len(p) > room - total - 1 and parts:
            _give_back(batch[i:])
            del batch[i:]
            break
        while len(p) > room - 1 and _slim(batch[i]):
            p = _json(batch[i])
        if len(p) > room - 1:  # 더 줄일 수 없다
            del batch[i]
            continue
        parts.append(p)
        total += len(p) + 1
        quiet += len(p)
        i += 1
        if quiet > 50000:
            quiet = 0
            time.sleep(0)
    return b'{"tx":[' + b','.join(parts) + (b'],' + head[1:] if len(head) > 2 else b']}')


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
    failed = False
    again = 0  # 밀린 것이 있어 쉬지 않고 이어서 보낸 횟수
    while True:
        if again and _finished:
            time.sleep(0.01)
        else:
            again = 0
            time.sleep(1)
        try:
            batch = _take(100000 if failed else 1000000)  # 닿지 않는 동안에는 조금만 다시 해 본다 (글로 바꾸는 일이 앱을 느리게 한다)
            for r in batch:
                if isinstance(r.get('http'), _Http):
                    try:
                        r['http'] = r['http'].clean()
                    except Exception:
                        del r['http']
            _sample_stacks(_now())
            with _lock:
                now = _now()
                active = [_active_row(t, s, now) for t in _active.values() for s in (t.current or t.fn,)]
            msg = {'type': 'app', 'agent': CFG['app'], 'now': now, 'inst': CFG['inst'], 'host': socket.gethostname(), 'tx': batch, 'active': active}
            if CFG.get('release'):
                msg['rel'] = CFG['release']
            lines = _take_logs()
            if lines:
                msg['logs'] = lines
            if not again and tick % 5 == 0 and not _quiet():
                msg['rt'] = _runtime()
                msg['agentV'] = _agent_v()
                if tick % 300 == 0 or not info_sent:
                    msg['rtInfo'] = _runtime_info()
                    info_sent = True
            if not again:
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
                _give_back(batch)
            again = again + 1 if ok and again < 12 else 0
            failed = not ok and not gone
            if _lost > said and not again and tick % 60 == 0:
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
        'http': env.get('WATCHING_HTTP_DETAIL') != '0',
        'http_body': env.get('WATCHING_HTTP_BODY') == '1',
        'sql_raw': env.get('WATCHING_SQL_RAW') == '1',
        'sql_params': env.get('WATCHING_SQL_PARAMS') == '1',
        'hold': max(1.0, float(env.get('WATCHING_HOLD_MB') or HOLD_MB)),
        'stack_ms': max(0, int(float(env.get('WATCHING_STACK_MS') or 0 if env.get('WATCHING_STACK_MS') is not None else 1000))),
        'http_mask': [s.strip().lower() for s in (env.get('WATCHING_HTTP_MASK') or '').split(',') if s.strip()],
        'rum_link': env.get('WATCHING_RUM_LINK') != '0',
        'control': env.get('WATCHING_CONTROL') != '0',
        'diag': env.get('WATCHING_DIAG') != '0',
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
    if env.get('WATCHING_MQ') == '0':
        for name in [n for n in PATCHES if n.startswith(_MQ_MODS)]:
            del PATCHES[name]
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
