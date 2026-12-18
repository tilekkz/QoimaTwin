"""Bounded single-slot V3 job admission and cached reference validation."""

from __future__ import annotations

import asyncio

from app.api.context import ApiContext, Job, Json
from app.api.processor import Processor
from app.errors import AppError
from app.storage.artifacts import ArtifactCorruption
from app.storage.canonical_json import canonical_bytes


class BusyError(AppError):
    code = "calculation_busy"
    http_status = 409


class JobService:
    def __init__(self, context: ApiContext, processor: Processor) -> None:
        self.context = context
        self.processor = processor
        self.active: asyncio.Task[Json] | None = None

    async def submit_job(self, job: Job, key: str, *, cached_read: Job | None = None) -> Json:
        """Share one admission slot and cancellation/drain policy across API domains."""
        cached = self.context.store.read_reference("requests", key)
        if cached_read is not None and (
            cached is not None or self.context.store.path("requests", key).exists()
        ):
            if type(cached) is not dict:
                raise ArtifactCorruption("cached request result must be an object")
            verified = await self.read_job(cached_read)
            if canonical_bytes(cached) != canonical_bytes(verified):
                raise ArtifactCorruption("cached request differs from fresh authority")
            return verified
        if cached is not None:
            return dict(cached)
        if self.active is not None and not self.active.done():
            raise BusyError("one calculation is already running; retry after it completes")
        self.active = asyncio.create_task(self._execute(job, key))
        return await asyncio.shield(self.active)

    async def read_job(self, job: Job) -> Json:
        """Authenticate freshly in the same owned worker without publishing a request cache."""
        if self.active is not None and not self.active.done():
            raise BusyError("one calculation is already running; retry after it completes")
        self.active = asyncio.create_task(self.processor.execute(job))
        return await asyncio.shield(self.active)

    async def _execute(self, job: Job, key: str) -> Json:
        result = await self.processor.execute(job)
        self.context.store.publish_reference("requests", key, result)
        return result

    async def finish(self) -> None:
        if self.active is not None:
            await asyncio.gather(self.active, return_exceptions=True)
