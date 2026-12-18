"""Multi-warehouse tenant registry, isolated per-tenant E-STOP, & transactional outbox API."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, FastAPI, Request

from app.contracts.base import FrozenModel, NonEmptyStr
from app.errors import AppError
from app.storage.ledger_db import LedgerBackend, open_ledger_backend
from app.v3.live_stream import LiveShiftHub


class TenantUnauthorizedError(AppError):
    code = "unauthorized"
    http_status = 401


class TenantForbiddenError(AppError):
    code = "forbidden"
    http_status = 403


class TenantCreateRequest(FrozenModel):
    tenant_id: NonEmptyStr
    name: NonEmptyStr
    region: NonEmptyStr = "eu-central"
    timezone: NonEmptyStr = "UTC"


class TenantEmergencyStopRequest(FrozenModel):
    reason: NonEmptyStr = "tenant_emergency_stop"


class TenantDecisionRequest(FrozenModel):
    action: Literal["confirmed", "rejected", "deferred"]
    plan_id: NonEmptyStr
    reason: str = ""


def _actor_identity(request: Request) -> tuple[str, str | None]:
    user = getattr(request.state, "user", None)
    if user is not None:
        return str(user.username), str(user.role)
    return "operator", None


def _require_admin(request: Request) -> None:
    from app.api.auth import ROLE_ADMIN

    user = getattr(request.state, "user", None)
    if user is None:
        raise TenantUnauthorizedError("Authentication required")
    if user.role != ROLE_ADMIN:
        raise TenantForbiddenError("Administrator role required")


def _register_tenant_crud_routes(router: APIRouter, db: LedgerBackend) -> None:
    @router.get("")
    async def list_tenants() -> dict[str, Any]:
        rows = db.list_tenants()
        return {"tenants": rows, "total": len(rows)}

    @router.post("", status_code=201)
    async def create_tenant(body: TenantCreateRequest, request: Request) -> dict[str, Any]:
        _require_admin(request)
        tenant = db.create_tenant(
            body.tenant_id, body.name, region=body.region, timezone=body.timezone
        )
        return {"tenant": tenant}

    @router.get("/{tenant_id}/emergency-stop")
    async def get_tenant_estop(tenant_id: str) -> dict[str, Any]:
        return db.get_tenant_emergency_stop(tenant_id)


def _register_tenant_estop_routes(router: APIRouter, db: LedgerBackend) -> None:
    @router.post("/{tenant_id}/emergency-stop")
    async def trigger_tenant_estop(
        tenant_id: str, body: TenantEmergencyStopRequest, request: Request
    ) -> dict[str, Any]:
        actor, actor_role = _actor_identity(request)
        return db.set_tenant_emergency_stop(
            tenant_id, active=True, reason=body.reason, actor=actor, actor_role=actor_role
        )

    @router.post("/{tenant_id}/emergency-stop/reset")
    async def reset_tenant_estop(
        tenant_id: str, body: TenantEmergencyStopRequest, request: Request
    ) -> dict[str, Any]:
        _require_admin(request)
        actor, actor_role = _actor_identity(request)
        return db.set_tenant_emergency_stop(
            tenant_id, active=False, reason=body.reason, actor=actor, actor_role=actor_role
        )


def _register_tenant_outbox_routes(
    router: APIRouter, db: LedgerBackend, live_hub: LiveShiftHub | None
) -> None:
    @router.post("/{tenant_id}/advisory-decisions", status_code=201)
    async def append_decision(
        tenant_id: str, body: TenantDecisionRequest, request: Request
    ) -> dict[str, Any]:
        actor, _ = _actor_identity(request)
        row = db.append_tenant_decision(
            tenant_id, action=body.action, plan_id=body.plan_id, reason=body.reason, author=actor
        )
        return {"decision": row}

    @router.get("/{tenant_id}/outbox")
    async def list_tenant_outbox(tenant_id: str, status: str | None = None) -> dict[str, Any]:
        events = db.list_outbox(tenant_id, status=status)
        return {"events": events, "total": len(events)}

    @router.post("/{tenant_id}/outbox/drain")
    async def drain_tenant_outbox(tenant_id: str) -> dict[str, Any]:
        tick_cursor = [100_000]

        def _publish(ev: dict[str, Any]) -> None:
            if live_hub is None:
                return
            tick_cursor[0] += 50_000
            live_hub.append_external_event(
                f"tenant-{tenant_id}",
                source_kind="simulation",
                kind=str(ev["event_type"]),
                tick=tick_cursor[0],
                actor_id="outbox-worker",
                order_id=str(ev["event_id"]),
                operation=dict(ev["payload"]),
            )

        return db.drain_outbox(tenant_id, _publish)


def attach_multi_warehouse_routes(
    app: FastAPI,
    *,
    db_path: Path,
    live_hub: LiveShiftHub | None = None,
    database_url: str | None = None,
) -> LedgerBackend:
    """Mount `/api/v3/tenants/*` multi-warehouse ledger & outbox endpoints."""
    db = open_ledger_backend(db_path=db_path, database_url=database_url)
    router = APIRouter(prefix="/api/v3/tenants", tags=["v3-multi-warehouse"])
    _register_tenant_crud_routes(router, db)
    _register_tenant_estop_routes(router, db)
    _register_tenant_outbox_routes(router, db, live_hub)
    app.include_router(router)
    app.state.ledger_db = db
    return db


__all__ = [
    "TenantCreateRequest",
    "TenantDecisionRequest",
    "TenantEmergencyStopRequest",
    "TenantForbiddenError",
    "attach_multi_warehouse_routes",
]
