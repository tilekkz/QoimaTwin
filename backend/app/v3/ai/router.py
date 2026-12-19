"""FastAPI router exposing V3 AI Copilot, What-If, Alerts, ModelRegistry, and RAG."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from fastapi import APIRouter, FastAPI, Request
from pydantic import Field

from app.contracts.base import FrozenModel
from app.errors import AppError
from app.v3.ai.copilot import ChatRequest, CopilotContext, ExplainRequest, run_chat, run_explain
from app.v3.ai.incident_rag import HybridIncidentIndex, IncidentDocument
from app.v3.ai.ml_conformal import ModelRegistry
from app.v3.ai.predictive_alerts import ShiftTelemetryMetrics, evaluate_predictive_alerts
from app.v3.ai.provider import AIClient, AISettings
from app.v3.ai.what_if import WhatIfPerturbation, run_what_if_simulation
from app.v3.control_commands import ControlCommandStore
from app.v3.live_stream import LiveShiftHub


class AIUnauthorizedError(AppError):
    code = "unauthorized"
    http_status = 401


class AIForbiddenError(AppError):
    code = "forbidden"
    http_status = 403


class RetrainRequest(FrozenModel):
    """Admin-only candidate ML retrain & conformal verification request."""

    seed: int = Field(default=42, ge=1, le=999_999)
    max_wape: float = Field(default=0.52, gt=0.0, le=2.0)
    min_coverage_90: float = Field(default=0.85, gt=0.0, le=1.0)


def _register_copilot_routes(router: APIRouter, ctx: CopilotContext) -> None:
    @router.get("/health")
    async def ai_health() -> dict[str, Any]:
        return ctx.ai_client.health()

    @router.post("/explain")
    async def ai_explain(body: ExplainRequest) -> dict[str, Any]:
        return await asyncio.to_thread(run_explain, ctx, body)

    @router.post("/chat")
    async def ai_chat(body: ChatRequest) -> dict[str, Any]:
        return await asyncio.to_thread(run_chat, ctx, body)

    @router.post("/what-if")
    async def ai_what_if(body: WhatIfPerturbation) -> dict[str, Any]:
        return await asyncio.to_thread(
            run_what_if_simulation, body, ai_client=ctx.ai_client, rag=ctx.rag
        )


def _register_ops_ml_routes(router: APIRouter, ctx: CopilotContext) -> None:
    @router.post("/alerts/evaluate")
    async def ai_evaluate_alerts(body: ShiftTelemetryMetrics) -> dict[str, Any]:
        return evaluate_predictive_alerts(body, control_store=ctx.control_store)

    @router.get("/models")
    async def ai_list_models() -> dict[str, Any]:
        return ctx.model_registry.snapshot()

    @router.post("/models/retrain")
    async def ai_retrain_models(
        request: Request, body: RetrainRequest | None = None
    ) -> dict[str, Any]:
        from app.api.auth import ROLE_ADMIN

        user = getattr(request.state, "user", None)
        if user is None:
            raise AIUnauthorizedError("Authentication required")
        if user.role != ROLE_ADMIN:
            raise AIForbiddenError("Administrator role required")
        cfg = body or RetrainRequest()
        return await asyncio.to_thread(
            ctx.model_registry.retrain_and_evaluate,
            seed=cfg.seed,
            max_wape=cfg.max_wape,
            min_coverage_90=cfg.min_coverage_90,
        )


def _register_rag_routes(router: APIRouter, ctx: CopilotContext) -> None:
    @router.get("/incidents")
    async def ai_list_incidents(query: str = "", top_k: int = 5) -> dict[str, Any]:
        if query.strip():
            hits = [h.model_dump(mode="json") for h in ctx.rag.search(query, top_k=top_k)]
            return {"query": query, "hits": hits}
        docs = [d.model_dump(mode="json") for d in ctx.rag.list_documents()]
        return {"documents": docs, "total": len(docs)}

    @router.post("/incidents", status_code=201)
    async def ai_add_incident(body: IncidentDocument) -> dict[str, Any]:
        stored = ctx.rag.add_document(body)
        return {"document": stored.model_dump(mode="json")}


def attach_ai_routes(
    app: FastAPI,
    *,
    store_root: Path,
    live_hub: LiveShiftHub | None = None,
    control_store: ControlCommandStore | None = None,
    ai_settings: AISettings | None = None,
) -> CopilotContext:
    """Mount all `/api/v3/ai/*` routes onto the FastAPI application."""
    store_root.mkdir(parents=True, exist_ok=True)
    ctx = CopilotContext(
        ai_client=AIClient(ai_settings or AISettings.from_env(), cache_dir=store_root / "cache"),
        rag=HybridIncidentIndex(storage_path=store_root / "rag" / "incidents.jsonl"),
        model_registry=ModelRegistry(storage_dir=store_root / "models"),
        live_hub=live_hub,
        control_store=control_store,
    )
    router = APIRouter(prefix="/api/v3/ai", tags=["v3-ai"])
    _register_copilot_routes(router, ctx)
    _register_ops_ml_routes(router, ctx)
    _register_rag_routes(router, ctx)
    app.include_router(router)
    app.state.ai_context = ctx
    return ctx


__all__ = [
    "AIForbiddenError",
    "RetrainRequest",
    "attach_ai_routes",
]
