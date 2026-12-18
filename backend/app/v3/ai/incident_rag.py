"""Hybrid BM25 + TF-IDF Cosine memory RAG over warehouse SOPs & shift incidents."""

from __future__ import annotations

import math
import re
import threading
from collections import Counter
from collections.abc import Sequence
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import BeforeValidator

from app.contracts.base import FrozenModel, NonEmptyStr
from app.storage.canonical_json import canonical_bytes, parse_json
from app.v3.ai.fact_guard import Fact, sanitize_untrusted_text

_TOKEN_RE = re.compile(r"[a-z0-9_]+")
IncidentKind = Literal["sop", "incident", "shift_note"]


def _as_tuple(value: Any) -> Any:
    return tuple(value) if isinstance(value, list) else value


class IncidentDocument(FrozenModel):
    """Structured warehouse SOP or historical incident record indexed for AI retrieval."""

    doc_id: NonEmptyStr
    kind: IncidentKind
    title: NonEmptyStr
    content: NonEmptyStr
    tags: Annotated[tuple[str, ...], BeforeValidator(_as_tuple)] = ()
    recommended_action: str = ""


class RetrievedIncident(FrozenModel):
    """Ranked hybrid-search match anchored with a deterministic fact_id."""

    fact_id: NonEmptyStr
    doc_id: NonEmptyStr
    kind: IncidentKind
    title: str
    score: float
    bm25_score: float
    cosine_score: float
    excerpt: str
    recommended_action: str


def _tokenize(text: str) -> list[str]:
    clean, _ = sanitize_untrusted_text(text.lower())
    return _TOKEN_RE.findall(clean)


def _doc_tokens(doc: IncidentDocument) -> list[str]:
    joined = f"{doc.doc_id} {doc.title} {' '.join(doc.tags)} {doc.content} {doc.recommended_action}"
    return _tokenize(joined)


_DEFAULT_SOPS: tuple[IncidentDocument, ...] = (
    IncidentDocument(
        doc_id="SOP-CONGESTION-01",
        kind="sop",
        title="Aisle Congestion Mitigation Protocol",
        content=("Rebalance picks toward underutilized zones when aisle utilization crosses 80%."),
        tags=("congestion", "aisle", "zone", "rebalance", "queue"),
        recommended_action="Run slotting optimizer and draft relocate_hu from congested zone.",
    ),
    IncidentDocument(
        doc_id="SOP-ESTOP-02",
        kind="sop",
        title="Emergency Stop Clear & Recovery Checklist",
        content="Verify corridor clearance and supervisor signoff before calling E-STOP reset.",
        tags=("emergency", "stop", "estop", "safety", "reset", "aborted"),
        recommended_action=(
            "Keep commands paused until floor inspection completes, then admin reset."
        ),
    ),
    IncidentDocument(
        doc_id="SOP-SLOTTING-03",
        kind="sop",
        title="Golden-Zone Fast-Mover Slotting Rule",
        content="Place class A high-frequency SKUs in pick faces closest to outbound ports.",
        tags=("slotting", "abc", "swap", "pick_face", "fast", "travel"),
        recommended_action="Execute top-net-gain swap or move_to_free after ControlGate check.",
    ),
    IncidentDocument(
        doc_id="SOP-DRIFT-04",
        kind="sop",
        title="Demand Forecast Drift & Conformal Calibration",
        content="Retrain ML pipeline and check Conformal 95% caps when WAPE rises by >= 20%.",
        tags=("wape", "drift", "forecast", "conformal", "croston", "ml"),
        recommended_action=(
            "Trigger admin model retrain and inspect intermittent XYZ stock buffers."
        ),
    ),
    IncidentDocument(
        doc_id="INC-FAULT-2026-09",
        kind="incident",
        title="Station Bench Micro-Stoppage Delay Pattern",
        content=(
            "Packing bench blockages over 10s accumulate upstream cart queue unless rerouted."
        ),
        tags=("bench", "fault", "whatif", "queue", "delay", "packing"),
        recommended_action=(
            "Simulate FaultWindow impact first and throttle outbound wave admission."
        ),
    ),
)


def _compute_idf(doc_tfs: Sequence[Counter[str]]) -> tuple[dict[str, float], float]:
    n_docs = len(doc_tfs)
    df: Counter[str] = Counter()
    total_len = 0
    for tf in doc_tfs:
        total_len += sum(tf.values())
        for term in tf:
            df[term] += 1
    avg_len = total_len / max(1, n_docs)
    idf = {term: math.log(1.0 + (n_docs - freq + 0.5) / (freq + 0.5)) for term, freq in df.items()}
    return idf, avg_len


def _score_pair(
    q_tokens: Sequence[str],
    doc_tf: Counter[str],
    idf: dict[str, float],
    avg_len: float,
) -> tuple[float, float]:
    if not q_tokens or not doc_tf:
        return 0.0, 0.0
    k1, b = 1.5, 0.75
    dl = float(sum(doc_tf.values()))
    bm25 = 0.0
    q_tf = Counter(q_tokens)
    for term in set(q_tokens):
        if term not in doc_tf:
            continue
        freq = float(doc_tf[term])
        term_idf = idf.get(term, 0.0)
        denom = freq + k1 * (1.0 - b + b * dl / max(1.0, avg_len))
        bm25 += term_idf * (freq * (k1 + 1.0)) / max(1e-9, denom)
    dot = sum(float(q_tf[t]) * idf.get(t, 0.0) * float(doc_tf[t]) * idf.get(t, 0.0) for t in q_tf)
    q_norm = math.sqrt(sum((float(c) * idf.get(t, 0.0)) ** 2 for t, c in q_tf.items()))
    d_norm = math.sqrt(sum((float(c) * idf.get(t, 0.0)) ** 2 for t, c in doc_tf.items()))
    cosine = dot / max(1e-9, q_norm * d_norm) if q_norm > 0 and d_norm > 0 else 0.0
    return bm25, cosine


class HybridIncidentIndex:
    """Persistent hybrid BM25 + TF-IDF Cosine incident & SOP retrieval store."""

    def __init__(self, storage_path: Path | None = None) -> None:
        self.path = storage_path
        self._lock = threading.Lock()
        self._docs: list[IncidentDocument] = list(_DEFAULT_SOPS)
        self._load_persisted()

    def _load_persisted(self) -> None:
        if self.path is None or not self.path.exists():
            return
        seen = {doc.doc_id for doc in self._docs}
        for line in self.path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            doc = IncidentDocument.model_validate(parse_json(line.encode("utf-8")))
            if doc.doc_id not in seen:
                seen.add(doc.doc_id)
                self._docs.append(doc)

    def add_document(self, doc: IncidentDocument) -> IncidentDocument:
        """Append or replace an incident/SOP document and persist to JSONL."""
        clean_title, _ = sanitize_untrusted_text(doc.title)
        clean_content, _ = sanitize_untrusted_text(doc.content)
        sanitized = IncidentDocument(
            doc_id=doc.doc_id,
            kind=doc.kind,
            title=clean_title or doc.title,
            content=clean_content or doc.content,
            tags=doc.tags,
            recommended_action=doc.recommended_action,
        )
        with self._lock:
            self._docs = [d for d in self._docs if d.doc_id != sanitized.doc_id]
            self._docs.append(sanitized)
            if self.path is not None:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                lines = [canonical_bytes(d.model_dump(mode="json")) for d in self._docs]
                self.path.write_bytes(b"\n".join(lines) + b"\n")
        return sanitized

    def list_documents(self) -> list[IncidentDocument]:
        with self._lock:
            return list(self._docs)

    def search(self, query: str, *, top_k: int = 3) -> list[RetrievedIncident]:
        """Return top_k matches using fused normalized BM25 (0.55) + cosine (0.45)."""
        q_tokens = _tokenize(query)
        with self._lock:
            docs = list(self._docs)
        if not docs or not q_tokens:
            return []
        doc_tfs = [Counter(_doc_tokens(d)) for d in docs]
        idf, avg_len = _compute_idf(doc_tfs)
        raw_scores = [_score_pair(q_tokens, tf, idf, avg_len) for tf in doc_tfs]
        max_bm25 = max((pair[0] for pair in raw_scores), default=0.0)
        ranked: list[RetrievedIncident] = []
        for doc, (bm25, cosine) in zip(docs, raw_scores, strict=True):
            norm_bm25 = bm25 / max_bm25 if max_bm25 > 0.0 else 0.0
            fused = round(0.55 * norm_bm25 + 0.45 * cosine, 6)
            if fused <= 0.0:
                continue
            ranked.append(
                RetrievedIncident(
                    fact_id=f"rag:{doc.doc_id}",
                    doc_id=doc.doc_id,
                    kind=doc.kind,
                    title=doc.title,
                    score=fused,
                    bm25_score=round(bm25, 6),
                    cosine_score=round(cosine, 6),
                    excerpt=doc.content[:180],
                    recommended_action=doc.recommended_action,
                )
            )
        ranked.sort(key=lambda r: (-r.score, r.doc_id))
        return ranked[: max(1, top_k)]

    def search_as_facts(self, query: str, *, top_k: int = 3) -> list[Fact]:
        """Convert retrieved incidents into verified Fact entries for AI grounding."""
        hits = self.search(query, top_k=top_k)
        return [
            Fact(fact_id=hit.fact_id, value=f"{hit.title} — {hit.recommended_action}")
            for hit in hits
        ]


__all__ = [
    "HybridIncidentIndex",
    "IncidentDocument",
    "IncidentKind",
    "RetrievedIncident",
]
