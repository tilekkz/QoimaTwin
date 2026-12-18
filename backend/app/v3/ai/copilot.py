"""Read-only V3 AI-Copilot with strict measured_facts vs ai_observations separation."""

from __future__ import annotations

from collections.abc import Callable
from typing import Annotated, Any

from pydantic import BeforeValidator

from app.contracts.base import FrozenModel, NonEmptyStr
from app.errors import InvalidInputError
from app.v3.ai.fact_guard import Fact, sanitize_untrusted_text
from app.v3.ai.incident_rag import HybridIncidentIndex
from app.v3.ai.ml_conformal import ModelRegistry
from app.v3.ai.provider import AIClient
from app.v3.control_commands import ControlCommandStore
from app.v3.control_gate import run_default_control_gate_benchmark
from app.v3.live_stream import LiveShiftHub

READ_ONLY_TOOL_NAMES: frozenset[str] = frozenset(
    {
        "get_control_gate",
        "get_slotting_plan",
        "get_live_snapshot",
        "get_emergency_stop",
        "search_incidents",
    }
)


class CopilotContext:
    """Read-only dependency bundle injected into V3 Copilot endpoints."""

    def __init__(
        self,
        *,
        ai_client: AIClient,
        rag: HybridIncidentIndex,
        model_registry: ModelRegistry,
        live_hub: LiveShiftHub | None = None,
        control_store: ControlCommandStore | None = None,
    ) -> None:
        self.ai_client = ai_client
        self.rag = rag
        self.model_registry = model_registry
        self.live_hub = live_hub
        self.control_store = control_store


def _as_tuple(value: Any) -> Any:
    return tuple(value) if isinstance(value, list) else value


def _as_facts(value: Any) -> Any:
    if isinstance(value, (list, tuple)):
        return tuple(v if isinstance(v, Fact) else Fact.model_validate(v) for v in value)
    return value


class ExplainRequest(FrozenModel):
    """Explicit measured facts + optional question to explain strictly from facts."""

    facts: Annotated[tuple[Fact, ...], BeforeValidator(_as_facts)]
    question: str = ""
    include_rag: bool = True
    require_live: bool = False


class ChatRequest(FrozenModel):
    """Natural-language operator query answered using approved read-only tools & RAG."""

    message: NonEmptyStr
    tools: Annotated[tuple[str, ...], BeforeValidator(_as_tuple)] = (
        "get_control_gate",
        "get_emergency_stop",
        "get_live_snapshot",
    )
    include_rag: bool = True
    require_live: bool = False


def is_tool_read_only(tool_name: str) -> bool:
    """Return True only for registered non-mutating inspection tools."""
    return tool_name in READ_ONLY_TOOL_NAMES


def _tool_control_gate(_ctx: CopilotContext, _query: str) -> list[Fact]:
    status = run_default_control_gate_benchmark()
    return [
        Fact(fact_id="gate:passed", value=status.passed),
        Fact(fact_id="gate:overall_model_wape", value=status.ml_report.overall_model_wape),
        Fact(fact_id="gate:overall_baseline_wape", value=status.ml_report.overall_baseline_wape),
        Fact(fact_id="gate:slotting_net_gain_s", value=status.slotting_plan.total_net_gain_s),
    ]


def _tool_slotting_plan(_ctx: CopilotContext, _query: str) -> list[Fact]:
    plan = run_default_control_gate_benchmark().slotting_plan
    return [
        Fact(fact_id="slotting:status", value=plan.status),
        Fact(fact_id="slotting:total_net_gain_s", value=plan.total_net_gain_s),
        Fact(fact_id="slotting:surrogate_spearman", value=plan.surrogate_spearman),
        Fact(fact_id="slotting:moves_count", value=len(plan.moves)),
    ]


def _tool_live_snapshot(ctx: CopilotContext, _query: str) -> list[Fact]:
    if ctx.live_hub is None:
        return [
            Fact(fact_id="live:session_count", value="unknown"),
            Fact(fact_id="live:total_events", value="unknown"),
        ]
    sessions = ctx.live_hub.list_sessions()
    total_events = sum(int(s.get("event_count", 0)) for s in sessions)
    return [
        Fact(fact_id="live:session_count", value=len(sessions)),
        Fact(fact_id="live:total_events", value=total_events),
    ]


def _tool_emergency_stop(ctx: CopilotContext, _query: str) -> list[Fact]:
    if ctx.control_store is None:
        return [Fact(fact_id="control:estop_active", value="unknown")]
    estop = ctx.control_store.get_emergency_stop_state()
    cmds = ctx.control_store.list_commands()
    return [
        Fact(fact_id="control:estop_active", value=bool(estop.get("active", False))),
        Fact(fact_id="control:total_commands", value=int(cmds.get("total", 0))),
    ]


def _collect_degraded_sources(ctx: CopilotContext, tools: tuple[str, ...]) -> list[str]:
    degraded: list[str] = []
    if "get_emergency_stop" in tools and ctx.control_store is None:
        degraded.append("control_store")
    if "get_live_snapshot" in tools and ctx.live_hub is None:
        degraded.append("live_hub")
    return degraded


def _tool_search_incidents(ctx: CopilotContext, query: str) -> list[Fact]:
    return ctx.rag.search_as_facts(query or "slotting congestion", top_k=3)


_TOOL_HANDLERS: dict[str, Callable[[CopilotContext, str], list[Fact]]] = {
    "get_control_gate": _tool_control_gate,
    "get_slotting_plan": _tool_slotting_plan,
    "get_live_snapshot": _tool_live_snapshot,
    "get_emergency_stop": _tool_emergency_stop,
    "search_incidents": _tool_search_incidents,
}


def run_explain(ctx: CopilotContext, body: ExplainRequest) -> dict[str, Any]:
    """Generate grounded AI interpretation strictly from caller-supplied facts (+ optional RAG)."""
    clean_q, flags = sanitize_untrusted_text(body.question)
    facts: list[Fact] = list(body.facts)
    rag_hits = ctx.rag.search(clean_q, top_k=2) if body.include_rag and clean_q else []
    for hit in rag_hits:
        facts.append(Fact(fact_id=hit.fact_id, value=f"{hit.title} — {hit.recommended_action}"))
    envelope = ctx.ai_client.generate(
        task="explain_facts",
        prompt=clean_q or "Summarize measured operational facts accurately.",
        facts=facts,
        require_live=body.require_live,
    )
    return {
        "measured_facts": [f.model_dump(mode="json") for f in facts],
        "ai_observations": [o.model_dump(mode="json") for o in envelope.observations],
        "rag_hits": [h.model_dump(mode="json") for h in rag_hits],
        "provider": {
            "status": envelope.status,
            "provider": envelope.provider,
            "model": envelope.model,
            "cache_hit": envelope.cache_hit,
            "latency_ms": envelope.latency_ms,
            "warning": envelope.warning,
        },
        "security": {"prompt_injection_detected": bool(flags), "flags": list(flags)},
    }


def run_chat(ctx: CopilotContext, body: ChatRequest) -> dict[str, Any]:
    """Run read-only Copilot turn over approved inspection tools + Hybrid RAG."""
    clean_msg, flags = sanitize_untrusted_text(body.message)
    for tool_name in body.tools:
        if not is_tool_read_only(tool_name):
            raise InvalidInputError(f"Tool {tool_name!r} is not an allowed read-only AI tool")
    collected: list[Fact] = []
    seen_ids: set[str] = set()
    for tool_name in body.tools:
        for fact in _TOOL_HANDLERS[tool_name](ctx, clean_msg):
            if fact.fact_id not in seen_ids:
                seen_ids.add(fact.fact_id)
                collected.append(fact)
    rag_hits = ctx.rag.search(clean_msg, top_k=2) if body.include_rag else []
    for hit in rag_hits:
        if hit.fact_id not in seen_ids:
            seen_ids.add(hit.fact_id)
            collected.append(
                Fact(fact_id=hit.fact_id, value=f"{hit.title} — {hit.recommended_action}")
            )
    envelope = ctx.ai_client.generate(
        task="copilot_chat",
        prompt=clean_msg or "Report current operational telemetry.",
        facts=collected,
        require_live=body.require_live,
    )
    degraded_sources = _collect_degraded_sources(ctx, body.tools)
    provider_status = (
        "degraded" if degraded_sources and envelope.status == "ok" else envelope.status
    )
    return {
        "tools_used": list(body.tools),
        "degraded": bool(degraded_sources),
        "degraded_sources": degraded_sources,
        "measured_facts": [f.model_dump(mode="json") for f in collected],
        "ai_observations": [o.model_dump(mode="json") for o in envelope.observations],
        "rag_hits": [h.model_dump(mode="json") for h in rag_hits],
        "provider": {
            "status": provider_status,
            "provider": envelope.provider,
            "model": envelope.model,
            "cache_hit": envelope.cache_hit,
            "latency_ms": envelope.latency_ms,
            "warning": envelope.warning,
        },
        "security": {"prompt_injection_detected": bool(flags), "flags": list(flags)},
    }


__all__ = [
    "READ_ONLY_TOOL_NAMES",
    "ChatRequest",
    "CopilotContext",
    "ExplainRequest",
    "is_tool_read_only",
    "run_chat",
    "run_explain",
]
