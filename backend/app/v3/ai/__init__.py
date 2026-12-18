"""Self-hosted NVIDIA GPU AI platform for V3 WES, Copilot, What-If, Conformal ML, & RAG."""

from app.v3.ai.copilot import ChatRequest, CopilotContext, ExplainRequest, is_tool_read_only
from app.v3.ai.fact_guard import (
    STATIC_OBSERVATIONS_JSON_SCHEMA,
    Fact,
    FactVerificationError,
    GeneratedObservations,
    Observation,
    contains_secret_leak,
    sanitize_untrusted_text,
    validate_observations,
    verify_observation_numbers,
)
from app.v3.ai.incident_rag import HybridIncidentIndex, IncidentDocument, RetrievedIncident
from app.v3.ai.ml_conformal import (
    AbcXyzRoutingItem,
    ConceptDriftReport,
    ConformalInterval,
    ModelRegistry,
    ModelVersionRecord,
    classify_abc_xyz,
    croston_sba_forecast,
    detect_concept_drift,
    split_conformal_interval,
    tsb_forecast,
)
from app.v3.ai.predictive_alerts import (
    AlertExplanation,
    PredictiveAlert,
    PredictiveAlertSubsystem,
    ShiftTelemetryMetrics,
    evaluate_predictive_alerts,
)
from app.v3.ai.provider import AIClient, AIProviderError, AIResponseEnvelope, AISettings
from app.v3.ai.router import attach_ai_routes
from app.v3.ai.what_if import WhatIfPerturbation, run_what_if_simulation

__all__ = [
    "STATIC_OBSERVATIONS_JSON_SCHEMA",
    "AIClient",
    "AIProviderError",
    "AIResponseEnvelope",
    "AISettings",
    "AbcXyzRoutingItem",
    "AlertExplanation",
    "ChatRequest",
    "ConceptDriftReport",
    "ConformalInterval",
    "CopilotContext",
    "ExplainRequest",
    "Fact",
    "FactVerificationError",
    "GeneratedObservations",
    "HybridIncidentIndex",
    "IncidentDocument",
    "ModelRegistry",
    "ModelVersionRecord",
    "Observation",
    "PredictiveAlert",
    "PredictiveAlertSubsystem",
    "RetrievedIncident",
    "ShiftTelemetryMetrics",
    "WhatIfPerturbation",
    "attach_ai_routes",
    "classify_abc_xyz",
    "contains_secret_leak",
    "croston_sba_forecast",
    "detect_concept_drift",
    "evaluate_predictive_alerts",
    "is_tool_read_only",
    "run_what_if_simulation",
    "sanitize_untrusted_text",
    "split_conformal_interval",
    "tsb_forecast",
    "validate_observations",
    "verify_observation_numbers",
]
