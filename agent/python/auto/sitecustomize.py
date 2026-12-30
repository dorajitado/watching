# -*- coding: utf-8 -*-
# PYTHONPATH 에 이 폴더를 넣으면 파이썬이 뜰 때 Watching 에이전트가 함께 붙는다 (gunicorn · uvicorn · flask run 등).
# 에이전트를 붙이다 문제가 나도 애플리케이션은 그대로 실행된다.
import os
import sys

try:
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    import watching_agent
    watching_agent.install()
except Exception as e:  # noqa
    sys.stderr.write('[watching] 에이전트를 시작하지 못했습니다(애플리케이션은 그대로 실행됩니다): %r\n' % (e,))
