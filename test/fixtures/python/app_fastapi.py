# 테스트용: 실제 FastAPI(uvicorn). 에이전트는 PYTHONPATH 로만 붙는다.
import asyncio
import sqlite3
import sys

import uvicorn
from fastapi import FastAPI

app = FastAPI()


@app.get('/items/{n}')
async def item(n: int):
    await asyncio.sleep(0.2)
    c = sqlite3.connect(':memory:')
    c.execute('SELECT 1')
    return {'n': n}


@app.get('/sync/{n}')
def sync_item(n: int):  # 스레드 풀에서 도는 처리 함수
    c = sqlite3.connect(':memory:')
    c.execute('SELECT 2')
    return {'n': n}


@app.get('/boom')
async def boom():
    raise ValueError('fastapi 예외')


if __name__ == '__main__':
    config = uvicorn.Config(app, host='127.0.0.1', port=int(sys.argv[1]), log_level='warning')
    server = uvicorn.Server(config)

    async def main():
        task = asyncio.create_task(server.serve())
        while not server.started:
            await asyncio.sleep(0.05)
        print('READY', flush=True)
        await task
    asyncio.run(main())
