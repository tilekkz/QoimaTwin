"""Strict zero-hallucination numerical & fact-citation verifier for V3 AI responses."""

from __future__ import annotations

import math
import re
from collections.abc import Sequence

from pydantic import Field

from app.contracts.base import FrozenModel, NonEmptyStr
from app.errors import AppError

_NUMBER_RE = re.compile(r"(?<![A-Za-z0-9_])-?\d+(?:\.\d+)?(?![A-Za-z0-9_])")


class FactVerificationError(AppError):
    code = "ai_fact_verification_failed"
    http_status = 422


class Fact(FrozenModel):
    """Single deterministic measurement supplied to an AI prompt."""

    fact_id: NonEmptyStr
    value: float | int | bool | str | None


class Observation(FrozenModel):
    """Single AI observation backed by explicit fact_ids."""

    text: str = Field(min_length=1, max_length=1500)
    fact_ids: tuple[NonEmptyStr, ...] = Field(min_length=1, max_length=16)


class GeneratedObservations(FrozenModel):
    """Structured AI response guaranteed to cite known facts."""

    observations: tuple[Observation, ...] = Field(min_length=1, max_length=8)


def verify_observation_numbers(text: str, cited_facts: Sequence[Fact]) -> None:
    """Reject any numeric value in LLM observation text not backed by its cited facts."""
    cited_values: list[float] = []
    for fact in cited_facts:
        val = fact.value
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            fval = float(val)
            if math.isfinite(fval):
                cited_values.append(fval)
    for match in _NUMBER_RE.finditer(text):
        token = match.group(0)
        value = float(token)
        decimals = len(token.split(".")[1]) if "." in token else 0
        tol = max(1e-6, 0.55 * (10.0**-decimals))
        is_percent = match.end() < len(text) and text[match.end()] == "%"
        matched = False
        for ref in cited_values:
            if abs(value - ref) <= tol or abs(abs(value) - abs(ref)) <= tol:
                matched = True
                break
            if is_percent and (
                abs(value - ref * 100.0) <= tol or abs(abs(value) - abs(ref * 100.0)) <= tol
            ):
                matched = True
                break
        if not matched:
            raise ValueError(f"unverified numeric claim in observation: {token}")


def validate_observations(
    result: GeneratedObservations,
    facts: Sequence[Fact],
    *,
    forbidden_secrets: Sequence[str] = (),
) -> GeneratedObservations:
    """Verify non-empty observations, valid fact_ids, numeric grounding, and zero secret echo."""
    fact_by_id = {f.fact_id: f for f in facts}
    if not fact_by_id:
        raise FactVerificationError("At least one grounding fact is required")
    for item in result.observations:
        if not item.text.strip():
            raise FactVerificationError("Empty AI observation rejected")
        for secret in forbidden_secrets:
            if secret and secret in item.text:
                raise FactVerificationError("Secret leakage detected in AI observation")
        unknown = set(item.fact_ids) - fact_by_id.keys()
        if unknown:
            raise FactVerificationError(f"Unknown fact_ids cited: {', '.join(sorted(unknown))}")
        try:
            verify_observation_numbers(item.text, [fact_by_id[fid] for fid in item.fact_ids])
        except ValueError as exc:
            raise FactVerificationError(str(exc)) from exc
    return result


__all__ = [
    "Fact",
    "FactVerificationError",
    "GeneratedObservations",
    "Observation",
    "validate_observations",
    "verify_observation_numbers",
]
