"""同期サーバーを使うプローブの共通部分。検査の出力と失敗の数え方、プロキシを通さない `Api`、
`pnpm dev` での同期サーバーの起動と `/healthz` を待つことと止めること。playwright は読み込まない。
`uv run --with-requirements scripts/requirements.txt scripts/<name>_probe.py` で実行したプローブから `from server_common import ...` で読み込む。"""
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

failures: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    print(f"{name:40} {'ok' if ok else 'FAIL'} {detail}")
    if not ok:
        failures.append(name)


def finish() -> None:
    """結果を出して終える（失敗がなければ 0、あれば 1）。"""
    print("FAILED: " + ", ".join(failures) if failures else "all checks passed")
    sys.exit(1 if failures else 0)


class Api:
    """サーバーへの通信。プロキシを通さない。"""

    def __init__(self, base: str) -> None:
        self.base = base
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def call(self, method: str, path: str, body=None, ctype: str | None = "application/json", raw: bytes | None = None):
        data = raw if raw is not None else (None if body is None else json.dumps(body).encode())
        headers = {"Content-Type": ctype} if (data is not None and ctype) else {}
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with self.opener.open(req, timeout=180) as res:
                return res.status, {k.lower(): v for k, v in res.headers.items()}, res.read()
        except urllib.error.HTTPError as e:
            return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read()
        except urllib.error.URLError:
            return 0, {}, b""

    def json(self, method: str, path: str, body=None):
        status, _, data = self.call(method, path, body=body)
        try:
            return status, json.loads(data) if data else None
        except json.JSONDecodeError:
            return status, None


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_until(fn, timeout: float, interval: float = 0.5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = fn()
        if value:
            return value
        time.sleep(interval)
    return None


class Server:
    """一時ディレクトリの DB で `pnpm dev` の同期サーバーを `server/` から起動する。
    `env` は起動の環境変数の追加（`PORT` と `DB_PATH` はここで決める）。
    同じポートと DB で `start` と `stop` を繰り返せる。"""

    def __init__(self, tmpdir: str, env: dict[str, str] | None = None) -> None:
        self.tmpdir = tmpdir
        self.port = free_port()
        self.db = os.path.join(tmpdir, "nico-list.db")
        self.api = Api(f"http://127.0.0.1:{self.port}")
        self.env = env or {}
        self.log_path = os.path.join(tmpdir, "server.log")
        self.proc = None

    def start(self) -> None:
        env = dict(os.environ, PORT=str(self.port), DB_PATH=self.db, **self.env)
        log = open(self.log_path, "ab")
        pnpm = shutil.which("pnpm")
        cmd = [pnpm, "dev"] if pnpm else ["mise", "exec", "--", "pnpm", "dev"]
        self.proc = subprocess.Popen(cmd, cwd=os.path.join(ROOT, "server"), env=env, stdout=log, stderr=subprocess.STDOUT)

    def wait_up(self, timeout: float = 60) -> bool:
        """/healthz が 200 になるまで待つ。"""
        return bool(wait_until(lambda: self.api.call("GET", "/healthz")[0] == 200, timeout))

    def stop(self) -> None:
        if not self.proc:
            return
        self.proc.terminate()
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.proc = None
