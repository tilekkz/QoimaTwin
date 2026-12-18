"""FastAPI router exposing Stage 10 external WMS webhooks & VDA 5050 AMR fleet control."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import anyio
from fastapi import APIRouter, FastAPI, Request
from pydantic import Field

from app.contracts.base import FrozenModel, NonEmptyStr
from app.errors import InvalidInputError
from app.storage.canonical_json import parse_json
from app.v3.control_commands import ControlCommandStore
from app.v3.integrations.amr_emulator import EmulatedAmrRobot
from app.v3.integrations.mqtt_bus import MqttBus, open_mqtt_bus_from_env
from app.v3.integrations.vda5050 import Vda5050FleetAdapter
from app.v3.integrations.wms_webhooks import (
    WmsWebhookIngestor,
    WmsWebhookPayload,
)
from app.v3.live_stream import LiveShiftHub


class RobotRegisterRequest(FrozenModel):
    manufacturer: NonEmptyStr = "QoimaRobotics"
    serial_number: NonEmptyStr
    initial_node: NonEmptyStr = "HOME"
    emulate: bool = True


class FleetDispatchRequest(FrozenModel):
    command_id: NonEmptyStr
    manufacturer: NonEmptyStr = "QoimaRobotics"
    serial_number: NonEmptyStr


class RobotStepRequest(FrozenModel):
    manufacturer: NonEmptyStr = "QoimaRobotics"
    steps: int = Field(default=1, ge=1, le=20)


class FleetEmergencyStopRequest(FrozenModel):
    reason: NonEmptyStr = "fleet_emergency_stop"


@dataclass
class IntegrationContext:
    wms_ingestor: WmsWebhookIngestor
    mqtt_bus: MqttBus
    fleet_adapter: Vda5050FleetAdapter
    emulators: dict[str, EmulatedAmrRobot]


def _actor_identity(request: Request) -> tuple[str, str | None]:
    user = getattr(request.state, "user", None)
    if user is not None:
        return str(user.username), str(user.role)
    return "operator", None


def _register_wms_routes(router: APIRouter, ctx: IntegrationContext) -> None:
    @router.post("/wms/events")
    async def ingest_wms_event(request: Request) -> dict[str, Any]:
        raw_body = await request.body()
        ts_header = request.headers.get("x-wms-timestamp")
        sig_header = request.headers.get("x-wms-signature")

        def _process() -> dict[str, Any]:
            ctx.wms_ingestor.verify_and_record_request(ts_header, sig_header, raw_body)
            try:
                parsed = parse_json(raw_body)
            except Exception as exc:
                raise InvalidInputError("Invalid WMS JSON webhook body") from exc
            payload = WmsWebhookPayload.model_validate(parsed)
            return ctx.wms_ingestor.ingest(payload)

        return await anyio.to_thread.run_sync(_process)

    @router.get("/wms/events")
    def list_wms_events() -> dict[str, Any]:
        events = ctx.wms_ingestor.list_events()
        return {"events": events, "total": len(events)}


def _register_fleet_routes(router: APIRouter, ctx: IntegrationContext) -> None:
    @router.get("/fleet/robots")
    def list_fleet_robots() -> dict[str, Any]:
        robots = ctx.fleet_adapter.list_robots()
        return {
            "robots": robots,
            "total": len(robots),
            "transport": ctx.mqtt_bus.transport_name,
            "mqtt_connected": ctx.mqtt_bus.is_connected,
        }

    @router.post("/fleet/robots", status_code=201)
    def register_fleet_robot(body: RobotRegisterRequest) -> dict[str, Any]:
        key = f"{body.manufacturer}/{body.serial_number}"
        reg = ctx.fleet_adapter.register_robot(body.manufacturer, body.serial_number)
        if body.emulate and key not in ctx.emulators:
            ctx.emulators[key] = EmulatedAmrRobot(
                ctx.mqtt_bus,
                body.manufacturer,
                body.serial_number,
                initial_node=body.initial_node,
            )
            reg = ctx.fleet_adapter.register_robot(body.manufacturer, body.serial_number)
        return {"robot": reg}

    @router.post("/fleet/dispatch")
    def dispatch_fleet_command(body: FleetDispatchRequest, request: Request) -> dict[str, Any]:
        actor, actor_role = _actor_identity(request)
        return ctx.fleet_adapter.dispatch_command(
            body.command_id,
            manufacturer=body.manufacturer,
            serial_number=body.serial_number,
            actor=actor,
            actor_role=actor_role,
        )


def _register_fleet_control_routes(router: APIRouter, ctx: IntegrationContext) -> None:
    @router.post("/fleet/robots/{serial_number}/step")
    def step_fleet_robot(
        serial_number: str, body: RobotStepRequest | None = None
    ) -> dict[str, Any]:
        cfg = body or RobotStepRequest()
        key = f"{cfg.manufacturer}/{serial_number}"
        emulator = ctx.emulators.get(key)
        if emulator is None:
            raise InvalidInputError(f"Unknown emulated robot {key!r}")
        state = emulator.step(cfg.steps)
        return {"state": state.model_dump(mode="json", by_alias=True)}

    @router.post("/fleet/emergency-stop")
    def fleet_emergency_stop(body: FleetEmergencyStopRequest, request: Request) -> dict[str, Any]:
        from app.v3.emergency import trigger_global_emergency_stop

        actor, actor_role = _actor_identity(request)
        return trigger_global_emergency_stop(
            reason=body.reason,
            actor=actor,
            actor_role=actor_role,
            control_store=ctx.fleet_adapter.control_store,
            fleet_adapter=ctx.fleet_adapter,
        )


def attach_integration_routes(
    app: FastAPI,
    *,
    store_root: Path,
    live_hub: LiveShiftHub | None = None,
    control_store: ControlCommandStore | None = None,
    wms_secret: str | None = None,
    mqtt_bus: MqttBus | None = None,
) -> IntegrationContext:
    """Mount `/api/v3/integrations/*` WMS webhook and VDA 5050 AMR fleet routes."""
    secret = (
        wms_secret
        if wms_secret is not None
        else os.environ.get("QOIMA_WMS_WEBHOOK_SECRET", "").strip()
    )
    bus = mqtt_bus if mqtt_bus is not None else open_mqtt_bus_from_env()
    ctx = IntegrationContext(
        wms_ingestor=WmsWebhookIngestor(
            store_root / "wms_events.jsonl", live_hub=live_hub, secret=secret
        ),
        mqtt_bus=bus,
        fleet_adapter=Vda5050FleetAdapter(bus, control_store=control_store, live_hub=live_hub),
        emulators={},
    )
    router = APIRouter(prefix="/api/v3/integrations", tags=["v3-integrations"])
    _register_wms_routes(router, ctx)
    _register_fleet_routes(router, ctx)
    _register_fleet_control_routes(router, ctx)
    app.include_router(router)
    app.state.integrations = ctx
    return ctx


__all__ = [
    "FleetDispatchRequest",
    "FleetEmergencyStopRequest",
    "IntegrationContext",
    "RobotRegisterRequest",
    "RobotStepRequest",
    "attach_integration_routes",
]
