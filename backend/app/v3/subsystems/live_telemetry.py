"""Live SSE telemetry plugin pushing settled kernel events directly into LiveShiftHub."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from app.v3.kernel.protocols import BaseSubsystem
from app.v3.light_flow_models import FlowEvent, FlowSnapshot
from app.v3.live_stream import LiveSessionCreate, LiveShiftHub

if TYPE_CHECKING:
    from app.v3.simulation_kernel_types import KernelProtocol


def _serialize_event(ev: FlowEvent) -> dict[str, Any]:
    belt_ev = getattr(ev, "belt_event", None)
    op = ev.operation
    return {
        "seq": ev.seq,
        "tick": ev.tick,
        "kind": ev.kind,
        "actor_id": ev.actor_id,
        "order_id": ev.order_id,
        "operation": op.kind if op is not None else None,
        "belt_event": belt_ev.kind if belt_ev is not None else None,
    }


class LiveStreamSubsystem(BaseSubsystem):
    """Stream simulation events directly into LiveShiftHub as the kernel advances."""

    def __init__(self, hub: LiveShiftHub, session_id: str) -> None:
        self.hub = hub
        self.session_id = session_id
        self._session_ready = False
        self._published_count = 0

    def _ensure_session(self, kernel: KernelProtocol) -> None:
        if self._session_ready:
            return
        workers = [
            {
                "actor_id": w.spec.actor_id,
                "node": w.node or w.spec.home,
            }
            for w in sorted(kernel.workers.values(), key=lambda x: x.spec.actor_id)
        ]
        carts = [
            {
                "cart_id": c.spec.cart_id,
                "node": c.node or c.spec.home,
            }
            for c in sorted(kernel.carts.values(), key=lambda x: x.spec.cart_id)
        ]
        self.hub.create_session(
            LiveSessionCreate(
                session_id=self.session_id,
                source_kind="simulation",
                checkpoint={"tick": kernel.tick, "workers": workers, "carts": carts},
                initial_events=[],
            )
        )
        self._session_ready = True

    def flush(self, kernel: KernelProtocol) -> int:
        self._ensure_session(kernel)
        pending = kernel.events[self._published_count :]
        if not pending:
            return 0
        payload = [_serialize_event(ev) for ev in pending]
        self.hub.publish_events(self.session_id, payload)
        self._published_count = len(kernel.events)
        return len(payload)

    def on_initial_calendar(self, kernel: KernelProtocol) -> None:
        self._ensure_session(kernel)

    def on_tick_settled(
        self, kernel: KernelProtocol, snapshot: FlowSnapshot, last_seq: int
    ) -> None:
        self.flush(kernel)


__all__ = ["LiveStreamSubsystem"]
