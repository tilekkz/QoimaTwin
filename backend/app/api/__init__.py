"""Local V3-only FastAPI application; launch with python -m app.api."""

from __future__ import annotations

import logging
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Final

from fastapi import FastAPI

from app.api.auth import VALID_ROLES, AuthConfig, attach_auth
from app.api.context import ApiContext
from app.api.errors import attach_error_handlers
from app.api.observability import (
    MetricsRegistry,
    attach_request_telemetry_middleware,
    register_observability_routes,
)
from app.api.processor import Processor, ProcessProcessor
from app.api.security import SecuritySettings, attach_security_middleware
from app.api.service import JobService
from app.api.token_store import TokenRevocationAndKeyStore
from app.settings import default_contracts_dir, repository_root
from app.storage.artifacts import ArtifactStore
from app.storage.redis_state import (
    RedisControlCoordinator,
    open_redis_client,
    redis_url_from_env,
)
from app.v3.advisory_log import attach_advisory_log_routes
from app.v3.ai import attach_ai_routes
from app.v3.api_manual import attach_manual_routes
from app.v3.control_commands import attach_control_routes
from app.v3.control_gate import attach_control_gate_routes
from app.v3.integrations import attach_integration_routes
from app.v3.live_stream import attach_live_stream_routes
from app.v3.multi_warehouse import attach_multi_warehouse_routes
from app.v3.registration import attach_v3_routes
from app.warehouse_builder.api import attach_warehouse_routes

logger = logging.getLogger(__name__)
_AUTH_FROM_ENV: Final[object] = object()


def _resolve_auth_config(auth: AuthConfig | object | None) -> AuthConfig | None:
    if isinstance(auth, AuthConfig):
        return auth
    if auth is None:
        logger.warning("SECURITY WARNING: HTTP authentication explicitly disabled via auth=None")
        return None
    if os.environ.get("QOIMA_AUTH_DISABLED", "").lower() in {"1", "true", "yes"}:
        logger.warning(
            "SECURITY WARNING: QOIMA_AUTH_DISABLED=1 — HTTP authentication middleware is disabled"
        )
        return None
    return AuthConfig.from_env()


def _attach_platform_routes(
    app: FastAPI,
    store: ArtifactStore,
    *,
    wms_secret: str | None = None,
    redis_client: Any | None = None,
    redis_url: str | None = None,
) -> tuple[Any, Any]:
    attach_warehouse_routes(app, store.root / "warehouses")
    attach_advisory_log_routes(app, store.root / "advisory-log")
    live_hub = attach_live_stream_routes(app, redis_client=redis_client, redis_url=redis_url)
    attach_control_gate_routes(app)
    redis_coord = RedisControlCoordinator(redis_client) if redis_client is not None else None
    control_store = attach_control_routes(
        app, store.root / "control", redis_coordinator=redis_coord
    )
    attach_ai_routes(
        app,
        store_root=store.root / "ai",
        live_hub=live_hub,
        control_store=control_store,
    )
    attach_integration_routes(
        app,
        store_root=store.root / "integrations",
        live_hub=live_hub,
        control_store=control_store,
        wms_secret=wms_secret,
    )
    attach_multi_warehouse_routes(app, db_path=store.root / "ledger.sqlite3", live_hub=live_hub)
    return live_hub, control_store


def _resolve_redis(
    redis_url: str | None, redis_client: Any | None
) -> tuple[str | None, Any | None, bool]:
    effective_url = redis_url if redis_url is not None else redis_url_from_env()
    if redis_client is not None:
        return effective_url, redis_client, False
    if effective_url:
        return effective_url, open_redis_client(effective_url), True
    return effective_url, None, False


def create_app(
    store_root: Path | None = None,
    *,
    processor: Processor | None = None,
    contracts_dir: Path | None = None,
    v3_inputs: Path | None = None,
    auth: AuthConfig | object | None = _AUTH_FROM_ENV,
    security: SecuritySettings | None = None,
    wms_secret: str | None = None,
    redis_url: str | None = None,
    redis_client: Any | None = None,
) -> FastAPI:
    store = ArtifactStore(store_root or repository_root() / "backend" / "artifacts" / "api")
    context = ApiContext.create(store, contracts_dir or default_contracts_dir())
    effective_redis_url, effective_redis, owns_redis = _resolve_redis(redis_url, redis_client)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        owned = ProcessProcessor() if processor is None else None
        actual = owned if owned is not None else processor
        if actual is None:
            raise RuntimeError("missing API job processor")
        app.state.jobs = JobService(context, actual)
        app.state.processor = actual
        try:
            yield
        finally:
            await app.state.jobs.finish()
            integrations = getattr(app.state, "integrations", None)
            if integrations is not None:
                integrations.mqtt_bus.close()
            if owns_redis and effective_redis is not None and hasattr(effective_redis, "close"):
                effective_redis.close()
            if owned is not None:
                await owned.close()

    app = FastAPI(title="QoimaTwin V3 Backend API", lifespan=lifespan)
    _wire_app_routes_and_middlewares(
        app,
        store,
        context,
        v3_inputs=v3_inputs,
        auth=auth,
        security=security,
        wms_secret=wms_secret,
        redis_client=effective_redis,
        redis_url=effective_redis_url,
    )
    return app


def _wire_app_routes_and_middlewares(
    app: FastAPI,
    store: ArtifactStore,
    context: ApiContext,
    *,
    v3_inputs: Path | None,
    auth: AuthConfig | object | None,
    security: SecuritySettings | None,
    wms_secret: str | None = None,
    redis_client: Any | None = None,
    redis_url: str | None = None,
) -> None:
    effective_auth = _resolve_auth_config(auth)
    token_store = TokenRevocationAndKeyStore(store.root / "auth", valid_roles=VALID_ROLES)
    metrics = MetricsRegistry()
    attach_error_handlers(app)
    attach_auth(app, effective_auth, token_store=token_store)
    attach_v3_routes(app, v3_inputs)
    attach_manual_routes(app, context, v3_inputs)
    _attach_flow_routes(app, context, v3_inputs)
    live_hub, control_store = _attach_platform_routes(
        app, store, wms_secret=wms_secret, redis_client=redis_client, redis_url=redis_url
    )
    register_observability_routes(
        app, metrics=metrics, store_root=store.root, control_store=control_store, live_hub=live_hub
    )
    attach_security_middleware(
        app,
        security or SecuritySettings.from_env(),
        metrics=metrics,
        redis_client=redis_client,
    )
    attach_request_telemetry_middleware(app, metrics=metrics)


def _attach_flow_routes(app: FastAPI, context: ApiContext, source: Path | None) -> None:
    from app.v3.api_coordinator import attach_coordinator_routes
    from app.v3.api_forecast_relocation import attach_forecast_relocation_routes
    from app.v3.api_light import attach_light_routes
    from app.v3.api_offer_planning import attach_offer_planning_routes
    from app.v3.api_receipt import attach_receipt_routes
    from app.v3.api_relocation_pair import attach_relocation_pair_routes
    from app.v3.api_whole import attach_whole_routes

    attach_light_routes(app, context, source)
    attach_receipt_routes(app, context, source)
    attach_whole_routes(app, context, source)
    attach_coordinator_routes(app, context, source)
    attach_offer_planning_routes(app, context)
    attach_forecast_relocation_routes(app, context, source)
    attach_relocation_pair_routes(app, context)
