"""Local API request protocol primitives; content references are SHA-256 hex digests."""

from typing import Annotated

from pydantic import Field

ArtifactId = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
