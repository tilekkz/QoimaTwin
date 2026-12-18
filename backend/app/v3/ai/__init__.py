"""V3 AI subsystem: deterministic fact guards, providers, alerts, and what-if tools."""

from app.v3.ai.fact_guard import (
    Fact,
    FactVerificationError,
    GeneratedObservations,
    Observation,
    validate_observations,
    verify_observation_numbers,
)

__all__ = [
    "Fact",
    "FactVerificationError",
    "GeneratedObservations",
    "Observation",
    "validate_observations",
    "verify_observation_numbers",
]
