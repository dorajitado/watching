# -*- coding: utf-8 -*-
"""스크립트에 Watching 에이전트를 붙여 실행한다:  python watching_run.py app.py [인자…]   (모듈이면: -m 패키지.모듈 [인자…])"""
import os
import runpy
import sys

if __name__ == '__main__':
    if len(sys.argv) < 2:
        sys.stderr.write('사용법: python watching_run.py app.py [인자…]  또는  python watching_run.py -m 모듈 [인자…]\n')
        sys.exit(2)
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    as_module = sys.argv[1] == '-m'
    target = sys.argv[2] if as_module else sys.argv[1]
    sys.argv = sys.argv[2:] if as_module else sys.argv[1:]
    try:
        import watching_agent
        watching_agent.install(target)
    except Exception as e:  # noqa
        sys.stderr.write('[watching] 에이전트를 시작하지 못했습니다(애플리케이션은 그대로 실행됩니다): %r\n' % (e,))
    if as_module:
        runpy.run_module(target, run_name='__main__', alter_sys=True)
    else:
        sys.path[0] = os.path.dirname(os.path.abspath(target))
        runpy.run_path(target, run_name='__main__')
