"""Shared pytest fixtures for V3 tests: contract directory from repository root."""

from __future__ import annotations

from pathlib import Path

import pytest

from app.settings import default_contracts_dir


@pytest.fixture(scope="session")
def contracts_dir() -> Path:
    return default_contracts_dir()
