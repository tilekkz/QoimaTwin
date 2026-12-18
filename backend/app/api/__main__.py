"""Loopback-first local API server; an external bind requires an explicit --host."""

import argparse
import os
from pathlib import Path

import uvicorn
from fastapi import FastAPI

from app.api import create_app
from app.api.auth import AuthConfig


def build_server_app() -> FastAPI:
    store_env = os.environ.get("QOIMA_STORE_ROOT", "").strip()
    store_root = Path(store_env) if store_env else None
    auth_disabled = os.environ.get("QOIMA_AUTH_DISABLED", "").lower() in {"1", "true", "yes"}
    auth = None if auth_disabled else AuthConfig.from_env()
    return create_app(store_root, auth=auth)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--store-root", type=Path)
    parser.add_argument("--workers", type=int, default=1)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port must be in [1,65535]")
    if args.workers < 1:
        parser.error("--workers must be >= 1")
    if args.workers > 1:
        if args.store_root is not None:
            os.environ["QOIMA_STORE_ROOT"] = str(args.store_root)
        uvicorn.run(
            "app.api.__main__:build_server_app",
            factory=True,
            host=args.host,
            port=args.port,
            workers=args.workers,
        )
        return
    auth_disabled = os.environ.get("QOIMA_AUTH_DISABLED", "").lower() in {"1", "true", "yes"}
    auth = None if auth_disabled else AuthConfig.from_env()
    uvicorn.run(create_app(args.store_root, auth=auth), host=args.host, port=args.port)


if __name__ == "__main__":
    main()
