"""Freeze validated V3 API execution context cleanly without legacy V2 assets."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from app.contracts.loader import ContractBundle
from app.storage.artifacts import ArtifactStore

type Json = dict[str, Any]
type JobKind = Literal[
    "manual-v3",
    "light-v3",
    "receipt-v3",
    "whole-v3",
    "coordinator-v3",
    "offer-planning-v3",
    "offer-planning-read-v3",
    "forecast-relocation-profile-v3",
    "forecast-relocation-v3",
    "forecast-relocation-read-v3",
    "relocation-pair-read-v3",
]


@dataclass(frozen=True)
class Job:
    kind: JobKind
    payload: Json
    store_root: str
    bundle_id: str
    assignment_id: str
    contracts_dir: str


@dataclass(frozen=True)
class ApiContext:
    store: ArtifactStore
    bundle: ContractBundle
    bundle_id: str
    assignment_id: str

    @classmethod
    def create(cls, store: ArtifactStore, contracts_dir: Path) -> ApiContext:
        resolved = contracts_dir.resolve()
        return cls(store, ContractBundle(directory=resolved), "v3-only", "v3-only")

    def job(self, kind: JobKind, payload: Json) -> Job:
        return Job(
            kind,
            payload,
            str(self.store.root),
            self.bundle_id,
            self.assignment_id,
            str(self.bundle.directory),
        )
