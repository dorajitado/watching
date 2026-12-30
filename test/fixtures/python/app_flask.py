# 테스트용: 실제 Flask + requests + sqlite3. 에이전트는 PYTHONPATH 로만 붙는다.
import sqlite3
import sys
import time

import requests
from flask import Flask

PORT = int(sys.argv[1])
app = Flask(__name__)


@app.route('/slow/<int:n>')
def slow(n):
    time.sleep(0.3)
    return 'ok'


@app.route('/orders/<int:n>')
def order(n):
    c = sqlite3.connect(':memory:')
    c.execute('CREATE TABLE o (id INTEGER, memo TEXT)')
    c.execute("INSERT INTO o VALUES (1, 'secret-memo')")
    r = requests.get('http://127.0.0.1:%d/slow/12345' % PORT, params={'token': 'secret'}, timeout=5)
    return str(r.status_code)


@app.route('/refused')
def refused():
    try:
        requests.get('https://127.0.0.1:1/x', timeout=2)
    except requests.RequestException:
        pass
    return 'handled'


@app.route('/boom')
def boom():
    raise ValueError('flask 예외')


if __name__ == '__main__':
    from werkzeug.serving import make_server
    srv = make_server('127.0.0.1', PORT, app, threaded=True)
    print('READY', flush=True)
    srv.serve_forever()
