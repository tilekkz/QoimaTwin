"""Deterministic in-process VDA 5050 AMR fleet emulator for closed-loop testing."""

from __future__ import annotations

import threading
from datetime import UTC, datetime
from typing import Any

from app.v3.integrations.vda5050 import (
    EStopState,
    InMemoryMqttBus,
    Vda5050AgvPosition,
    Vda5050InstantAction,
    Vda5050Node,
    Vda5050Order,
    Vda5050SafetyState,
    Vda5050State,
    vda_topic,
)


class EmulatedAmrRobot:
    """In-process VDA 5050 robot responding to orders, instantActions, and steps."""

    def __init__(
        self,
        bus: InMemoryMqttBus,
        manufacturer: str,
        serial_number: str,
        *,
        initial_node: str = "HOME",
    ) -> None:
        self.bus = bus
        self.manufacturer = manufacturer
        self.serial_number = serial_number
        self._lock = threading.Lock()
        self._header_id = 0
        self._order_id = ""
        self._order_update_id = 0
        self._remaining_nodes: list[Vda5050Node] = []
        self._last_node_id = initial_node
        self._last_seq_id = 0
        self._driving = False
        self._paused = False
        self._e_stop: EStopState = "NONE"
        self._battery = 98.5
        self._x = 0.0
        self._y = 0.0
        bus.subscribe(vda_topic(manufacturer, serial_number, "order"), self._on_order)
        bus.subscribe(
            vda_topic(manufacturer, serial_number, "instantActions"), self._on_instant_action
        )
        self._publish_state(order_completed=False)

    def _on_order(self, _topic: str, payload: dict[str, Any]) -> None:
        order = Vda5050Order.model_validate(payload)
        with self._lock:
            if self._e_stop != "NONE" or self._paused:
                return
            self._order_id = order.order_id
            self._order_update_id = order.order_update_id
            self._remaining_nodes = list(order.nodes)
            self._driving = bool(self._remaining_nodes)
        self._publish_state(order_completed=False)

    def _on_instant_action(self, _topic: str, payload: dict[str, Any]) -> None:
        action_msg = Vda5050InstantAction.model_validate(payload)
        with self._lock:
            for act in action_msg.actions:
                if act.action_type == "emergencyStop":
                    self._e_stop = "MANUAL"
                    self._paused = True
                    self._driving = False
                elif act.action_type == "cancelOrder":
                    self._remaining_nodes.clear()
                    self._order_id = ""
                    self._driving = False
                elif act.action_type == "startPause":
                    self._paused = True
                    self._driving = False
                elif act.action_type == "stopPause":
                    self._paused = False
        self._publish_state(order_completed=False)

    def clear_estop(self) -> Vda5050State:
        """Clear local safety stop once corridor check passes."""
        with self._lock:
            self._e_stop = "NONE"
            self._paused = False
        return self._publish_state(order_completed=False)

    def step(self, steps: int = 1) -> Vda5050State:
        """Advance robot along its active VDA 5050 node queue by `steps` transitions."""
        completed = False
        for _ in range(max(1, steps)):
            with self._lock:
                if self._e_stop != "NONE" or self._paused or not self._remaining_nodes:
                    break
                node = self._remaining_nodes.pop(0)
                self._last_node_id = node.node_id
                self._last_seq_id = node.sequence_id
                self._x += 4.5
                self._y += 1.2
                self._battery = max(5.0, round(self._battery - 0.5, 2))
                if not self._remaining_nodes:
                    self._driving = False
                    completed = True
        return self._publish_state(order_completed=completed)

    def _publish_state(self, *, order_completed: bool) -> Vda5050State:
        with self._lock:
            self._header_id += 1
            state = Vda5050State(
                header_id=self._header_id,
                timestamp=datetime.now(UTC).isoformat(),
                manufacturer=self.manufacturer,
                serial_number=self.serial_number,
                order_id=self._order_id,
                order_update_id=self._order_update_id,
                last_node_id=self._last_node_id,
                last_node_sequence_id=self._last_seq_id,
                driving=self._driving,
                paused=self._paused,
                battery_charge=self._battery,
                agv_position=Vda5050AgvPosition(x=self._x, y=self._y),
                safety_state=Vda5050SafetyState(e_stop=self._e_stop),
                order_completed=order_completed,
            )
        self.bus.publish(
            vda_topic(self.manufacturer, self.serial_number, "state"),
            state.model_dump(mode="json"),
        )
        return state


__all__ = ["EmulatedAmrRobot"]
