"""Command-line entry point exclusively for V3 contracts and simulation runs."""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any, NoReturn

from app.contracts.loader import ContractError
from app.contracts.v3_schemas import validate_v3_contracts
from app.errors import AppError, InvalidInputError, error_report
from app.settings import default_contracts_dir
from app.version import ENGINE_VERSION


class JsonArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise InvalidInputError(message)


def build_parser() -> argparse.ArgumentParser:
    parser = JsonArgumentParser(prog="qoima", description="QoimaTwin V3 backend CLI")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("v3", help="run or validate V3 simulations and bundles")
    validate = commands.add_parser(
        "validate-contracts", help="validate versioned V3 contract schemas"
    )
    validate.add_argument("--contracts-dir", type=Path, default=None)
    validate.add_argument(
        "--strict",
        action="store_true",
        help="fail if optional fixture sets (e.g. frontend fixtures) are missing",
    )
    return parser


def _execute(args: argparse.Namespace, directory: Path) -> dict[str, Any]:
    if args.command == "validate-contracts":
        v3_report = validate_v3_contracts(directory, strict=bool(args.strict))
        return {
            "status": v3_report["status"],
            "skipped": v3_report["skipped"],
            "issues": [],
            "v3_contracts": v3_report,
        }
    raise InvalidInputError(f"Unsupported command: {args.command}")


def main(argv: Sequence[str] | None = None) -> int:
    selected = list(sys.argv[1:] if argv is None else argv)
    if selected and selected[0] == "v3":
        from app.v3.cli import main as v3_main

        return v3_main(selected[1:])
    directory = default_contracts_dir().resolve()
    try:
        args = build_parser().parse_args(argv)
        if args.command == "validate-contracts":
            directory = (args.contracts_dir or directory).resolve()
        report = _execute(args, directory)
    except AppError as exc:
        report = error_report(exc)
    except (ContractError, ValueError) as exc:
        report = error_report(InvalidInputError(str(exc)))
    except Exception as exc:
        report = error_report(exc)
    report.update(engine_version=ENGINE_VERSION, contracts_dir=str(directory))
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["status"] in {"passed", "passed_partial", "complete"} else 1


if __name__ == "__main__":
    sys.exit(main())
