import sys
from flask import Flask, Response, request

app = Flask(__name__)


@app.route('/', defaults={'p': ''}, methods=['POST'])
@app.route('/<path:p>', methods=['POST'])
def any(p):
    body = request.get_data() if request.is_json else '&'.join('%s=%s' % kv for kv in request.form.items()).encode()
    return Response(body, status=201, headers={'Location': '/done?token=abc12345'}, content_type='text/plain; charset=utf-8')


print('READY', flush=True)
app.run('127.0.0.1', int(sys.argv[1]), threaded=True)
