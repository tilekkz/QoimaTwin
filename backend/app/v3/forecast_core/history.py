"""Strict immutable demand grid and validation helpers for V3 offer forecast."""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import date, timedelta

from app.storage.canonical_json import canonical_bytes


@dataclass(frozen=True, slots=True)
class ForecastHistory:
    test_day: date
    sku_ids: tuple[str, ...]
    visits: tuple[tuple[float, ...], ...]  # day-major, then sorted SKU
    synthetic_training: bool = True
    source_sha256: str | None = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "sku_ids", tuple(self.sku_ids))
        object.__setattr__(self, "visits", tuple(tuple(_number(v) for v in r) for r in self.visits))
        if type(self.test_day) is not date or type(self.synthetic_training) is not bool:
            raise ValueError("expected calendar test_day and boolean synthetic_training")
        if not self.sku_ids or tuple(sorted(set(self.sku_ids))) != self.sku_ids:
            raise ValueError("SKU IDs must be nonempty, sorted and unique")
        if any(not isinstance(s, str) or not s for s in self.sku_ids):
            raise ValueError("SKU IDs must be nonempty strings")
        if len(self.visits) != 56 or any(len(row) != len(self.sku_ids) for row in self.visits):
            raise ValueError("history must contain exactly 56 complete days")

    @property
    def history_hash(self) -> str:
        import hashlib

        return hashlib.sha256(
            canonical_bytes(
                {
                    "protocol": "qoima-history-visits-1",
                    "test_day": self.test_day.isoformat(),
                    "sku_ids": self.sku_ids,
                    "visits": self.visits,
                }
            )
        ).hexdigest()


def _number(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        raise ValueError("visits/units must be finite nonnegative numbers")
    try:
        result = float(value)
    except (ValueError, OverflowError) as exc:
        raise ValueError("visits/units must be numeric") from exc
    if not math.isfinite(result) or result < 0:
        raise ValueError("visits/units must be finite and nonnegative")
    return 0.0 if result == 0 else result


def target_day(history: ForecastHistory, offset: int) -> date:
    return history.test_day - timedelta(days=56 - offset)
