import os
import asyncio
import secrets
import tempfile
import psutil
import string

from pydantic import BaseModel

from fastapi import FastAPI, HTTPException, Request, status
from fastapi.middleware.cors import CORSMiddleware

from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.util import get_remote_address
from slowapi.errors import RateLimitExceeded

from httpx import AsyncClient

TIMEOUT_SECONDS = 5

CONTAINER_PREFIX = "centc-run"

CONTAINER_LIMIT_MB = 256
CONTAINER_PIDS = 128
CONTAINER_CPUS = 0.5

NANOID_LENGTH = 6
NANOID_ALPHABET = string.ascii_letters + string.digits + "_-"
NANOID_FS_SPLIT = 2

OUTPUT_LIMIT_KB = 256
OUTPUT_CHUNK_KB = 64

SNIPPET_LIMIT_KB = 32
SNIPPET_BLOCK_KB = 4
SNIPPET_DAILY_MB = 1
SNIPPETS_DIR = "snippets"

CF_TURNSTILE_KEY = os.getenv("CF_TURNSTILE_KEY")

limiter = Limiter(key_func=get_remote_address)
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

def get_container_limit() -> int:
    ram_limit = psutil.virtual_memory().available // (
        CONTAINER_LIMIT_MB * 1024 * 1024
    )

    cpu_limit = int((os.process_cpu_count() or 1) / CONTAINER_CPUS)

    return max(1, min(ram_limit, cpu_limit))

semaphore = asyncio.Semaphore(get_container_limit())

class RunRequest(BaseModel):
    code: str
    mode: str
    token: str

async def read_upto(stream: asyncio.StreamReader, limit: int) -> bytes:
    head = bytearray()

    while True:
        chunk = await stream.read(OUTPUT_CHUNK_KB * 1024)

        if not chunk:
            break

        if len(head) < limit:
            head += chunk[:limit-len(head)]

    return bytes(head)

async def remove_container(name: str) -> None:
    try:
        process = await asyncio.create_subprocess_exec(
            "docker", "rm", "-f", name,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
    except OSError:
        return

    await process.wait()

async def run_code(request: RunRequest) -> dict:
    with tempfile.NamedTemporaryFile("w", delete=False, suffix=".cn") as file:
        file.write(request.code)
        main_cn = file.name

    os.chmod(main_cn, 0o644)

    try:
        extra_flags = []

        match request.mode:
            case "release":
                extra_flags += ["-O", "--release"]
            case "debug":
                pass
            case _:
                raise HTTPException(
                    status.HTTP_400_BAD_REQUEST, "Invalid compilation mode"
                )

        name = f"{CONTAINER_PREFIX}-{secrets.token_hex(16)}"

        process = await asyncio.create_subprocess_exec(
            "docker",
            "run",
            "--rm",
            "--init",
            f"--name={name}",
            "--pull=never",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true",
            "--network=none",
            "--log-driver=none",
            "--read-only",
            "--tmpfs=/tmp:rw,exec,size=64m",
            "--workdir=/tmp",
            f"-v={main_cn}:/play/main.cn:ro",
            f"--cpus={CONTAINER_CPUS}",
            f"--pids-limit={CONTAINER_PIDS}",
            f"-m={CONTAINER_LIMIT_MB}m",
            f"--memory-swap={CONTAINER_LIMIT_MB}m",
            "centc",
            "--run",
            "--color",
            "/play/main.cn",
            "-o",
            "/tmp/main",
            *extra_flags,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )

        try:
            stdout, stderr, _ = await asyncio.wait_for(
                asyncio.gather(
                    read_upto(process.stdout, OUTPUT_LIMIT_KB * 1024),
                    read_upto(process.stderr, OUTPUT_LIMIT_KB * 1024),
                    process.wait(),
                ),
                timeout=TIMEOUT_SECONDS
            )
        except asyncio.TimeoutError:
            raise HTTPException(
                status.HTTP_504_GATEWAY_TIMEOUT, "Time limit exceeded"
            )
        finally:
            if process.returncode is None:
                await remove_container(name)

        return {
            "stdout": stdout.decode(errors="replace"),
            "stderr": stderr.decode(errors="replace"),
            "exit": process.returncode,
        }
    finally:
        os.remove(main_cn)

async def verify_turnstile(token: str) -> bool:
    async with AsyncClient() as client:
        response = await client.post(
            "https://challenges.cloudflare.com/turnstile/v0/siteverify",
            data={"secret": CF_TURNSTILE_KEY, "response": token},
        )

        result = response.json()

        return result.get("success", False)

@app.post("/run")
@limiter.limit("10/10seconds")
@limiter.limit("800/day")
async def run_route(request: Request, data: RunRequest) -> dict:
    if not await verify_turnstile(data.token):
        raise HTTPException(
            status.HTTP_403_FORBIDDEN,
            "Cloudflare Turnstile verification failed",
        )

    async with semaphore:
        return await run_code(data)

def nanoid() -> str:
    return "".join(
        secrets.choice(NANOID_ALPHABET) for _ in range(NANOID_LENGTH)
    )

def is_nanoid(nanoid: str) -> bool:
    return len(nanoid) == NANOID_LENGTH and all(
        c in NANOID_ALPHABET for c in nanoid
    )

def get_snippet_path(nanoid: str) -> str:
    chunks = [
        nanoid[i : i + NANOID_FS_SPLIT]
        for i in range(0, len(nanoid) - NANOID_FS_SPLIT, NANOID_FS_SPLIT)
    ]

    return os.path.join(*chunks)

class SnippetCreate(BaseModel):
    code: str

def snippet_cost(request: Request) -> int:
    value = request.headers.get("content-length")

    try:
        block = SNIPPET_BLOCK_KB * 1024
        return max(block, (int(value) + block - 1) // block * block)
    except:
        return SNIPPET_LIMIT_KB * 1024

@app.post("/s")
@limiter.limit("10/minute")
@limiter.limit(f"{SNIPPET_DAILY_MB * 1024 * 1024}/day", cost=snippet_cost)
async def snippets_post(request: Request, data: SnippetCreate) -> dict:
    if len(data.code.encode("utf-8")) > SNIPPET_LIMIT_KB * 1024:
        raise HTTPException(
            status.HTTP_413_CONTENT_TOO_LARGE, "Snippet too large"
        )

    snippet = nanoid()

    dir = os.path.join(SNIPPETS_DIR, get_snippet_path(snippet))
    os.makedirs(dir, exist_ok=True)

    path = os.path.join(dir, snippet)

    while os.path.exists(path):
        snippet = nanoid()

        dir = os.path.join(SNIPPETS_DIR, get_snippet_path(snippet))
        os.makedirs(dir, exist_ok=True)

        path = os.path.join(dir, snippet)

    with open(path, "w") as file:
        file.write(data.code)

    return {"id": snippet}

@app.get("/s/{snippet}")
@limiter.limit("5/second")
async def snippets_get(request: Request, snippet: str) -> dict:
    if not is_nanoid(snippet):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Invalid snippet ID")

    dir = os.path.join(SNIPPETS_DIR, get_snippet_path(snippet))
    path = os.path.join(dir, snippet)

    if not os.path.exists(path):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Snippet not found")

    with open(path) as file:
        return {"code": file.read()}

app.add_middleware(
    CORSMiddleware,
    allow_origins=["https://centlang.org", "https://www.centlang.org"],
    allow_methods=["*"],
    allow_headers=["*"],
)
