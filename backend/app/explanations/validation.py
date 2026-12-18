"""Shared scalar checks at the trusted comparison-artifact boundary."""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from typing import cast

from app.explanations.errors import ExplanationError
from app.explanations.models import Fact

_NUMBER_RE = re.compile(r"(?<![A-Za-z0-9_])-?\d+(?:\.\d+)?(?![A-Za-z0-9_])")


def mapping(value: object) -> Mapping[str, object]:
    if not isinstance(value, Mapping):
        raise ExplanationError("invalid_facts")
    return cast(Mapping[str, object], value)


def number(source: Mapping[str, object], name: str, prefix: str = "") -> Fact:
    value = source.get(name)
    if type(value) not in (int, float):
        raise ExplanationError("invalid_facts")
    numeric = cast(int | float, value)
    try:
        finite = math.isfinite(numeric)
    except OverflowError:
        finite = False
    if not finite:
        raise ExplanationError("invalid_facts")
    return Fact(fact_id=f"{prefix}{name}", value=numeric)


def verify_observation_numbers(text: str, cited_facts: Sequence[Fact]) -> None:
    """Reject any numeric value in LLM explanation text not backed by its cited facts."""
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
