# 테스트용: 비동기 외부 호출(httpx · aiohttp)과 비동기 SQL 드라이버 모양. 에이전트는 PYTHONPATH 로만 붙는다.
import asyncio
import sys

import aiohttp
import httpx
import uvicorn
from fastapi import FastAPI

app = FastAPI()
ME = 'http://127.0.0.1:%s' % sys.argv[1]


@app.get('/slow/{n}')
async def slow(n: int):
    await asyncio.sleep(0.2)
    return n


async def ask(h, n):
    return (await h.get('%s/slow/%d' % (ME, n))).status_code


@app.get('/together')
async def together():  # 세 개를 동시에 부른다
    async with httpx.AsyncClient() as h:
        return await asyncio.gather(*(ask(h, n) for n in range(3)))


@app.get('/aio')
async def aio():
    async with aiohttp.ClientSession() as s:
        async with s.get(ME + '/slow/7', headers={'x-mine': '1'}) as r:
            return r.status


@app.get('/plain')
def plain():
    return httpx.get(ME + '/slow/8').status_code


@app.get('/refused')
async def refused():
    async with httpx.AsyncClient() as h:
        try:
            await h.get('http://127.0.0.1:9/none')
        except httpx.ConnectError:
            return 'handled'


if __name__ == '__main__':
    server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', port=int(sys.argv[1]), log_level='warning'))

    async def main():
        task = asyncio.create_task(server.serve())
        while not server.started:
            await asyncio.sleep(0.05)
        print('READY', flush=True)
        await task
    asyncio.run(main())
