"""Loopback-first local API server; an external bind requires an explicit --host."""

import argparse
import logging
import os
from pathlib import Path

import uvicorn
from fastapi import FastAPI

from app.api import create_app

logger = logging.getLogger(__name__)


def validate_worker_config(workers: int) -> None:
    """Enforce shared Redis state when launching multiple API workers."""
    if workers <= 1:
        return
    if not os.environ.get("QOIMA_REDIS_URL", "").strip():
        raise ValueError(
            "--workers > 1 requires QOIMA_REDIS_URL for shared E-STOP, "
            "rate limiting, and SSE fan-out"
        )
    if not os.environ.get("QOIMA_MQTT_BROKER_URL", "").strip():
        logger.warning(
            "Running with --workers %d without QOIMA_MQTT_BROKER_URL: "
            "InMemoryMqttBus fleet state will be isolated per worker process",
            workers,
        )


def build_server_app() -> FastAPI:
    store_env = os.environ.get("QOIMA_STORE_ROOT", "").strip()
    store_root = Path(store_env) if store_env else None
    return create_app(store_root)


def main() -> None:
    default_workers = max(1, int(os.environ.get("QOIMA_WORKERS", "1").strip() or "1"))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--store-root", type=Path)
    parser.add_argument("--workers", type=int, default=default_workers)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port must be in [1,65535]")
    if args.workers < 1:
        parser.error("--workers must be >= 1")
    try:
        validate_worker_config(args.workers)
    except ValueError as exc:
        parser.error(str(exc))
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
    uvicorn.run(create_app(args.store_root), host=args.host, port=args.port)


if __name__ == "__main__":
    main()
