import sys
import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import PlainTextResponse

app = FastAPI()


@app.post('/{p:path}')
async def any(p: str, request: Request):
    return PlainTextResponse(await request.body(), status_code=201, headers={'location': '/done?token=abc12345'})


@app.on_event('startup')
async def ready():
    print('READY', flush=True)


uvicorn.run(app, host='127.0.0.1', port=int(sys.argv[1]), log_level='warning')
