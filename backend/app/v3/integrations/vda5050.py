"""VDA 5050 v2 camelCase MQTT fleet adapter (in-process bus) synced with Control Mode."""

from __future__ import annotations

import logging
import threading
import uuid
from collections import defaultdict, deque
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict
from pydantic.alias_generators import to_camel

from app.contracts.base import NonEmptyStr
from app.errors import AppError, InvalidInputError
from app.v3.control_commands import ControlCommandStore
from app.v3.live_stream import LiveShiftHub

logger = logging.getLogger(__name__)

EStopState = Literal["NONE", "AUTOACK", "MANUAL", "REMOTE"]


def _as_tuple(value: Any) -> Any:
    return tuple(value) if isinstance(value, list) else value


def _as_models(cls: type[Any]) -> Callable[[Any], Any]:
    def _convert(value: Any) -> Any:
        if isinstance(value, (list, tuple)):
            return tuple(v if isinstance(v, cls) else cls.model_validate(v) for v in value)
        return value

    return _convert


def vda_topic(manufacturer: str, serial_number: str, channel: str) -> str:
    """Build standard VDA 5050 v2 MQTT topic `uagv/v2/<mfr>/<serial>/<channel>`."""
    return f"uagv/v2/{manufacturer}/{serial_number}/{channel}"


class FleetAdapterError(AppError):
    code = "fleet_adapter_error"
    http_status = 409


class Vda5050Model(BaseModel):
    """Frozen strict base model emitting standard VDA 5050 2.x camelCase JSON."""

    model_config = ConfigDict(
        frozen=True,
        extra="forbid",
        strict=True,
        alias_generator=to_camel,
        populate_by_name=True,
    )


class Vda5050ActionParameter(Vda5050Model):
    key: NonEmptyStr
    value: Any


class Vda5050Action(Vda5050Model):
    action_type: NonEmptyStr
    action_id: NonEmptyStr
    blocking_type: Literal["NONE", "SOFT", "HARD"] = "HARD"
    action_parameters: Annotated[
        tuple[Vda5050ActionParameter, ...],
        BeforeValidator(_as_models(Vda5050ActionParameter)),
    ] = ()


class Vda5050Node(Vda5050Model):
    node_id: NonEmptyStr
    sequence_id: int
    released: bool = True
    actions: Annotated[tuple[Vda5050Action, ...], BeforeValidator(_as_models(Vda5050Action))] = ()


class Vda5050Edge(Vda5050Model):
    edge_id: NonEmptyStr
    sequence_id: int
    start_node_id: NonEmptyStr
    end_node_id: NonEmptyStr
    released: bool = True


class Vda5050Order(Vda5050Model):
    """VDA 5050 transport order dispatched to an AMR."""

    header_id: int
    timestamp: NonEmptyStr
    version: str = "2.1.0"
    manufacturer: NonEmptyStr
    serial_number: NonEmptyStr
    order_id: NonEmptyStr
    order_update_id: int = 0
    nodes: Annotated[tuple[Vda5050Node, ...], BeforeValidator(_as_models(Vda5050Node))]
    edges: Annotated[tuple[Vda5050Edge, ...], BeforeValidator(_as_models(Vda5050Edge))] = ()


class Vda5050InstantAction(Vda5050Model):
    header_id: int
    timestamp: NonEmptyStr
    version: str = "2.1.0"
    manufacturer: NonEmptyStr
    serial_number: NonEmptyStr
    actions: Annotated[tuple[Vda5050Action, ...], BeforeValidator(_as_models(Vda5050Action))]


class Vda5050AgvPosition(Vda5050Model):
    x: float
    y: float
    theta: float = 0.0
    map_id: str = "qoima-main"
    position_initialized: bool = True


class Vda5050SafetyState(Vda5050Model):
    e_stop: EStopState = "NONE"
    field_violation: bool = False


class Vda5050State(Vda5050Model):
    """VDA 5050 robot state telemetry message published on `.../state`."""

    header_id: int
    timestamp: NonEmptyStr
    version: str = "2.1.0"
    manufacturer: NonEmptyStr
    serial_number: NonEmptyStr
    order_id: str = ""
    order_update_id: int = 0
    last_node_id: str = "HOME"
    last_node_sequence_id: int = 0
    driving: bool = False
    paused: bool = False
    battery_charge: float = 100.0
    agv_position: Annotated[
        Vda5050AgvPosition,
        BeforeValidator(
            lambda v: (
                v if isinstance(v, Vda5050AgvPosition) else Vda5050AgvPosition.model_validate(v)
            )
        ),
    ] = Vda5050AgvPosition(x=0.0, y=0.0)
    safety_state: Annotated[
        Vda5050SafetyState,
        BeforeValidator(
            lambda v: (
                v if isinstance(v, Vda5050SafetyState) else Vda5050SafetyState.model_validate(v)
            )
        ),
    ] = Vda5050SafetyState()
    order_completed: bool = False
    errors: Annotated[tuple[str, ...], BeforeValidator(_as_tuple)] = ()


class InMemoryMqttBus:
    """Thread-safe in-process MQTT topic bus with bounded deque history."""

    def __init__(self, *, max_history: int = 1000) -> None:
        self._lock = threading.Lock()
        self._subs: dict[str, list[Callable[[str, dict[str, Any]], None]]] = defaultdict(list)
        self._history: deque[tuple[str, dict[str, Any]]] = deque(maxlen=max(1, max_history))

    def subscribe(self, topic: str, handler: Callable[[str, dict[str, Any]], None]) -> None:
        with self._lock:
            self._subs[topic].append(handler)

    def publish(self, topic: str, payload: dict[str, Any]) -> None:
        with self._lock:
            self._history.append((topic, dict(payload)))
            handlers = list(self._subs.get(topic, ()))
        for handler in handlers:
            handler(topic, dict(payload))

    def history(self, topic_prefix: str = "") -> list[tuple[str, dict[str, Any]]]:
        with self._lock:
            return [(t, p) for t, p in self._history if t.startswith(topic_prefix)]


class Vda5050FleetAdapter:
    """Coordinates N-6 ControlCommands and E-STOP with VDA 5050 robots."""

    def __init__(
        self,
        bus: InMemoryMqttBus,
        *,
        control_store: ControlCommandStore | None = None,
        live_hub: LiveShiftHub | None = None,
    ) -> None:
        self.bus = bus
        self.control_store = control_store
        self.live_hub = live_hub
        self._lock = threading.Lock()
        self._robots: dict[str, dict[str, Any]] = {}
        self._order_to_command: dict[str, str] = {}
        self._header_seqs: dict[tuple[str, str], int] = defaultdict(int)
        self._tick_seq = 0

    def register_robot(self, manufacturer: str, serial_number: str) -> dict[str, Any]:
        """Register an AMR and subscribe to its VDA 5050 state channel."""
        key = f"{manufacturer}/{serial_number}"
        state_topic = vda_topic(manufacturer, serial_number, "state")
        with self._lock:
            if key not in self._robots:
                self._robots[key] = {
                    "manufacturer": manufacturer,
                    "serial_number": serial_number,
                    "state": None,
                }
                self.bus.subscribe(state_topic, self._on_state_message)
            return dict(self._robots[key])

    def _next_header(self, robot_key: str, channel: str) -> int:
        with self._lock:
            key = (robot_key, channel)
            self._header_seqs[key] += 1
            return self._header_seqs[key]

    def _on_state_message(self, _topic: str, payload: dict[str, Any]) -> None:
        state = Vda5050State.model_validate(payload)
        key = f"{state.manufacturer}/{state.serial_number}"
        cmd_to_complete: str | None = None
        with self._lock:
            entry = self._robots.setdefault(
                key,
                {"manufacturer": state.manufacturer, "serial_number": state.serial_number},
            )
            entry["state"] = state.model_dump(mode="json", by_alias=True)
            self._tick_seq += 100_000
            tick = self._tick_seq
            if state.order_completed and state.order_id in self._order_to_command:
                cmd_to_complete = self._order_to_command.pop(state.order_id)
        if self.live_hub is not None:
            self.live_hub.append_external_event(
                "amr-fleet",
                source_kind="simulation",
                kind="amr_state",
                tick=tick,
                actor_id=state.serial_number,
                order_id=state.order_id or None,
                operation={
                    "node": state.last_node_id,
                    "driving": state.driving,
                    "paused": state.paused,
                    "e_stop": state.safety_state.e_stop,
                    "battery": state.battery_charge,
                },
            )
        if cmd_to_complete is not None and self.control_store is not None:
            cmd = self.control_store.get_command(cmd_to_complete)
            if cmd["status"] == "dispatched":
                self.control_store.complete_command(
                    cmd_to_complete,
                    outcome="completed",
                    reason=f"Completed by VDA 5050 robot {state.serial_number}",
                    actor=f"vda5050:{state.serial_number}",
                    actor_role="system",
                )

    def _build_order(
        self,
        *,
        manufacturer: str,
        serial_number: str,
        from_slot_id: str,
        to_slot_id: str,
    ) -> Vda5050Order:
        order_id = f"vda-{uuid.uuid4().hex[:10]}"
        header_id = self._next_header(f"{manufacturer}/{serial_number}", "order")
        return Vda5050Order(
            header_id=header_id,
            timestamp=datetime.now(UTC).isoformat(),
            manufacturer=manufacturer,
            serial_number=serial_number,
            order_id=order_id,
            nodes=(
                Vda5050Node(
                    node_id=from_slot_id,
                    sequence_id=0,
                    actions=(Vda5050Action(action_type="pick", action_id=f"{order_id}-pick"),),
                ),
                Vda5050Node(
                    node_id=to_slot_id,
                    sequence_id=2,
                    actions=(Vda5050Action(action_type="drop", action_id=f"{order_id}-drop"),),
                ),
            ),
            edges=(
                Vda5050Edge(
                    edge_id=f"{from_slot_id}->{to_slot_id}",
                    sequence_id=1,
                    start_node_id=from_slot_id,
                    end_node_id=to_slot_id,
                ),
            ),
        )

    def dispatch_command(
        self,
        command_id: str,
        *,
        manufacturer: str,
        serial_number: str,
        actor: str = "operator",
        actor_role: str | None = None,
    ) -> dict[str, Any]:
        """Dispatch a confirmed N-6 ControlCommand as a VDA 5050 Order."""
        key = f"{manufacturer}/{serial_number}"
        with self._lock:
            if key not in self._robots:
                raise InvalidInputError(f"Unregistered robot {key!r}")
        if self.control_store is None:
            raise FleetAdapterError("ControlCommandStore is required for VDA 5050 dispatch")
        dispatched = self.control_store.dispatch_command(
            command_id,
            reason=f"Dispatched to VDA 5050 AMR {key}",
            actor=actor,
            actor_role=actor_role,
        )
        order = self._build_order(
            manufacturer=manufacturer,
            serial_number=serial_number,
            from_slot_id=str(dispatched["from_slot_id"]),
            to_slot_id=str(dispatched["to_slot_id"]),
        )
        with self._lock:
            self._order_to_command[order.order_id] = command_id
        order_payload = order.model_dump(mode="json", by_alias=True)
        self.bus.publish(vda_topic(manufacturer, serial_number, "order"), order_payload)
        return {"command": dispatched, "vda5050_order": order_payload}

    def _build_estop_instant_action(
        self, manufacturer: str, serial_number: str, reason: str
    ) -> Vda5050InstantAction:
        header_id = self._next_header(f"{manufacturer}/{serial_number}", "instantActions")
        return Vda5050InstantAction(
            header_id=header_id,
            timestamp=datetime.now(UTC).isoformat(),
            manufacturer=manufacturer,
            serial_number=serial_number,
            actions=(
                Vda5050Action(
                    action_type="startPause",
                    action_id=f"pause-{uuid.uuid4().hex[:8]}",
                    blocking_type="HARD",
                    action_parameters=(Vda5050ActionParameter(key="reason", value=reason),),
                ),
                Vda5050Action(
                    action_type="cancelOrder",
                    action_id=f"cancel-{uuid.uuid4().hex[:8]}",
                    blocking_type="HARD",
                ),
            ),
        )

    def halt_all_robots(self, *, reason: str) -> tuple[list[str], list[str]]:
        """Broadcast standard VDA 5050 startPause+cancelOrder instantActions per robot."""
        with self._lock:
            robots = [(r["manufacturer"], r["serial_number"]) for r in self._robots.values()]
        halted: list[str] = []
        failed: list[str] = []
        for mfr, serial in robots:
            robot_key = f"{mfr}/{serial}"
            instant = self._build_estop_instant_action(mfr, serial, reason)
            try:
                self.bus.publish(
                    vda_topic(mfr, serial, "instantActions"),
                    instant.model_dump(mode="json", by_alias=True),
                )
            except Exception:
                logger.exception("Failed to publish VDA 5050 stop to %s", robot_key)
                failed.append(robot_key)
            else:
                halted.append(robot_key)
        return halted, failed

    def broadcast_emergency_stop(
        self, *, reason: str, actor: str = "operator", actor_role: str | None = None
    ) -> dict[str, Any]:
        """Trigger N-6 E-STOP and broadcast standard VDA 5050 pause/cancel actions."""
        from app.v3.emergency import trigger_global_emergency_stop

        return trigger_global_emergency_stop(
            reason=reason,
            actor=actor,
            actor_role=actor_role,
            control_store=self.control_store,
            fleet_adapter=self,
        )

    def list_robots(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(r) for r in self._robots.values()]


__all__ = [
    "EStopState",
    "FleetAdapterError",
    "InMemoryMqttBus",
    "Vda5050Action",
    "Vda5050ActionParameter",
    "Vda5050AgvPosition",
    "Vda5050Edge",
    "Vda5050FleetAdapter",
    "Vda5050InstantAction",
    "Vda5050Model",
    "Vda5050Node",
    "Vda5050Order",
    "Vda5050SafetyState",
    "Vda5050State",
    "vda_topic",
]
