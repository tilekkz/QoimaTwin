"""Spawn-safe worker dispatch exclusively for V3 simulation and planning domains."""

from __future__ import annotations

import os
from dataclasses import dataclass

import jsonschema

from app.api.context import Job, Json
from app.errors import AppError, InvalidInputError


@dataclass(frozen=True)
class WorkResult:
    payload: Json
    worker_pid: int


def execute_job(job: Job) -> WorkResult:
    from app.v3.api_coordinator_worker import coordinator_job
    from app.v3.api_forecast_relocation_worker import (
        profile_job,
        relocation_job,
        relocation_read_job,
    )
    from app.v3.api_light_worker import light_job
    from app.v3.api_manual_worker import manual_job
    from app.v3.api_offer_planning_worker import planning_job, planning_read_job
    from app.v3.api_receipt_worker import receipt_job
    from app.v3.api_relocation_pair_worker import pair_read_job
    from app.v3.api_whole_worker import whole_job

    handlers = {
        "manual-v3": manual_job,
        "light-v3": light_job,
        "receipt-v3": receipt_job,
        "whole-v3": whole_job,
        "coordinator-v3": coordinator_job,
        "offer-planning-v3": planning_job,
        "offer-planning-read-v3": planning_read_job,
        "forecast-relocation-profile-v3": profile_job,
        "forecast-relocation-v3": relocation_job,
        "forecast-relocation-read-v3": relocation_read_job,
        "relocation-pair-read-v3": pair_read_job,
    }
    try:
        return WorkResult(handlers[job.kind](job), os.getpid())
    except AppError:
        raise
    except jsonschema.ValidationError as exc:
        raise InvalidInputError(f"input schema: {exc.message}") from exc
    except ValueError as exc:
        raise InvalidInputError(str(exc)) from exc
