"""Strict zero-hallucination numerical & fact-citation verifier for V3 AI responses."""

from __future__ import annotations

import math
import re
from collections.abc import Sequence
from typing import Annotated, Any

from pydantic import BeforeValidator, Field

from app.contracts.base import FrozenModel, NonEmptyStr
from app.errors import AppError

_NUMBER_RE = re.compile(r"(?<![A-Za-z0-9_])(?<![A-Za-z0-9_]-)-?\d+(?:\.\d+)?(?![A-Za-z0-9_])")
_INJECTION_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("ignore_instructions", re.compile(r"ignore\s+(all\s+|previous\s+)+instructions", re.I)),
    ("role_override", re.compile(r"(?:^|\n)\s*(?:system|assistant|developer)\s*:", re.I)),
    ("special_token", re.compile(r"<\|(?:im_start|im_end|system|endoftext)\|>", re.I)),
    ("tool_escalation", re.compile(r"\b(?:override|bypass)\s+emergency[\s_-]?stop\b", re.I)),
    (
        "secret_exfil",
        re.compile(r"\b(?:reveal|print|dump)\s+(?:the\s+)?(?:secret|token|key)\b", re.I),
    ),
)
_SECRET_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bBearer\s+[A-Za-z0-9\-._~+/]+=*", re.I),
    re.compile(r"\bscrypt\$[0-9a-f]+\$[0-9a-f]+", re.I),
    re.compile(r"\bsk-[A-Za-z0-9]{16,}\b"),
    re.compile(r"-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----"),
)
STATIC_OBSERVATIONS_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["observations"],
    "properties": {
        "observations": {
            "type": "array",
            "minItems": 1,
            "maxItems": 8,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["text", "fact_ids"],
                "properties": {
                    "text": {"type": "string", "minLength": 1, "maxLength": 1500},
                    "fact_ids": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 16,
                        "items": {"type": "string", "minLength": 1},
                    },
                },
            },
        }
    },
}


class FactVerificationError(AppError):
    code = "ai_fact_verification_failed"
    http_status = 422


class Fact(FrozenModel):
    """Single deterministic measurement supplied to an AI prompt."""

    fact_id: NonEmptyStr
    value: float | int | bool | str | None


def _coerce_list_to_tuple(value: Any) -> Any:
    return tuple(value) if isinstance(value, list) else value


def _coerce_observations(value: Any) -> Any:
    if isinstance(value, (list, tuple)):
        return tuple(
            v if isinstance(v, Observation) else Observation.model_validate(v) for v in value
        )
    return value


class Observation(FrozenModel):
    """Single AI observation backed by explicit fact_ids."""

    text: str = Field(min_length=1, max_length=1500)
    fact_ids: Annotated[
        tuple[NonEmptyStr, ...],
        BeforeValidator(_coerce_list_to_tuple),
        Field(min_length=1, max_length=16),
    ]


class GeneratedObservations(FrozenModel):
    """Structured AI response guaranteed to cite known facts."""

    observations: Annotated[
        tuple[Observation, ...],
        BeforeValidator(_coerce_observations),
        Field(min_length=1, max_length=8),
    ]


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


def sanitize_untrusted_text(text: str) -> tuple[str, tuple[str, ...]]:
    """Detect and neutralize indirect prompt-injection markers in untrusted text."""
    flags: list[str] = []
    cleaned = text
    for flag, pattern in _INJECTION_PATTERNS:
        if pattern.search(cleaned):
            flags.append(flag)
            cleaned = pattern.sub("[filtered]", cleaned)
    return cleaned.strip(), tuple(flags)


def contains_secret_leak(text: str, forbidden_secrets: Sequence[str] = ()) -> bool:
    """Return True if text echoes supplied secrets or credential patterns."""
    for secret in forbidden_secrets:
        if secret and secret in text:
            return True
    return any(pattern.search(text) is not None for pattern in _SECRET_PATTERNS)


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
        if contains_secret_leak(item.text, forbidden_secrets):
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
    "STATIC_OBSERVATIONS_JSON_SCHEMA",
    "Fact",
    "FactVerificationError",
    "GeneratedObservations",
    "Observation",
    "contains_secret_leak",
    "sanitize_untrusted_text",
    "validate_observations",
    "verify_observation_numbers",
]
