"""Minimal contract loader exceptions and lightweight V3 bundle handle."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any


class ContractError(Exception):
    """A contract file is missing, unreadable, or violates its schema or model."""


@dataclass(frozen=True, slots=True)
class ContractBundle:
    directory: Path
    layout: Any = None
