"""Slotting planner with move-to-free, swap, days-of-cover, and Spearman check (P1-8)."""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Literal

from app.contracts.base import FrozenModel, NonEmptyStr
from app.errors import InvalidInputError

MoveType = Literal["move_to_free", "swap"]


class SlottingSkuSpec(FrozenModel):
    """SKU velocity and physical footprint for slotting optimization."""

    sku_id: NonEmptyStr
    daily_picks: float
    unit_volume_m3: float
    stock_units: float
    handling_cost_s: float = 4.0


class SlottingCellSpec(FrozenModel):
    """Pick-face or storage cell specification."""

    cell_id: NonEmptyStr
    zone: NonEmptyStr
    travel_time_s: float
    capacity_m3: float
    congestion_factor: float = 1.0
    occupied_sku_id: str | None = None
    is_pick_face: bool = True


class SlottingMove(FrozenModel):
    """Recommended physical relocation (`move_to_free` or `swap`)."""

    move_type: MoveType
    sku_id: NonEmptyStr
    from_cell_id: NonEmptyStr
    to_cell_id: NonEmptyStr
    partner_sku_id: str | None = None
    daily_picks: float
    days_of_cover: float | None
    gross_saving_s: float
    relocation_cost_s: float
    net_gain_s: float


class SlottingPlan(FrozenModel):
    """Outcome of slotting optimization with surrogate fidelity check."""

    status: Literal["planned", "no-op"]
    moves: tuple[SlottingMove, ...]
    move_to_free_count: int
    swap_count: int
    surrogate_spearman: float
    total_gross_saving_s: float
    total_relocation_cost_s: float
    total_net_gain_s: float
    baseline_cost_s: float
    planned_cost_s: float
    reason: NonEmptyStr


def compute_days_of_cover(stock_units: float, daily_picks: float) -> float | None:
    """Return days of stock cover, or None when daily_picks <= 0."""
    if stock_units < 0:
        raise InvalidInputError("stock_units must be >= 0")
    if daily_picks <= 0.0:
        return None
    return round(float(stock_units / daily_picks), 4)


def _average_ranks(values: Sequence[float]) -> list[float]:
    n = len(values)
    indexed = sorted(enumerate(values), key=lambda item: item[1])
    ranks = [0.0] * n
    i = 0
    while i < n:
        j = i + 1
        while j < n and indexed[j][1] == indexed[i][1]:
            j += 1
        avg_rank = (i + j - 1) / 2.0 + 1.0
        for k in range(i, j):
            ranks[indexed[k][0]] = avg_rank
        i = j
    return ranks


def spearman_rank_correlation(x: Sequence[float], y: Sequence[float]) -> float:
    """Compute Spearman rank correlation handling ties without external dependencies."""
    if len(x) != len(y):
        raise ValueError("x and y must have identical lengths")
    n = len(x)
    if n < 2:
        return 1.0 if n == 1 else 0.0
    rx = _average_ranks(x)
    ry = _average_ranks(y)
    mean_x = sum(rx) / n
    mean_y = sum(ry) / n
    cov = sum((a - mean_x) * (b - mean_y) for a, b in zip(rx, ry, strict=True))
    var_x = sum((a - mean_x) ** 2 for a in rx)
    var_y = sum((b - mean_y) ** 2 for b in ry)
    denom = math.sqrt(var_x * var_y)
    if denom <= 1e-12:
        return 0.0
    return round(max(-1.0, min(1.0, cov / denom)), 6)


def _surrogate_sku_cost(sku: SlottingSkuSpec, cell: SlottingCellSpec) -> float:
    return sku.daily_picks * cell.travel_time_s * cell.congestion_factor


def _detailed_total_cost(
    skus_by_id: dict[str, SlottingSkuSpec],
    cells_by_id: dict[str, SlottingCellSpec],
    sku_to_cell: dict[str, str],
) -> float:
    total = 0.0
    zone_picks: dict[str, float] = {}
    for sku_id, cell_id in sku_to_cell.items():
        sku = skus_by_id[sku_id]
        cell = cells_by_id[cell_id]
        total += sku.daily_picks * (
            cell.travel_time_s * cell.congestion_factor + sku.handling_cost_s
        )
        zone_picks[cell.zone] = zone_picks.get(cell.zone, 0.0) + sku.daily_picks
    # Mild non-linear zone aisle congestion penalty modeled in detailed evaluator.
    for picks in zone_picks.values():
        total += 0.012 * (picks**1.35)
    return total


def _surrogate_total_cost(
    skus_by_id: dict[str, SlottingSkuSpec],
    cells_by_id: dict[str, SlottingCellSpec],
    sku_to_cell: dict[str, str],
) -> float:
    return sum(
        _surrogate_sku_cost(skus_by_id[sku_id], cells_by_id[cell_id])
        for sku_id, cell_id in sku_to_cell.items()
    )


def _validate_inputs(
    skus: Sequence[SlottingSkuSpec],
    cells: Sequence[SlottingCellSpec],
) -> tuple[dict[str, SlottingSkuSpec], dict[str, SlottingCellSpec], dict[str, str], dict[str, str]]:
    skus_by_id: dict[str, SlottingSkuSpec] = {}
    for sku in skus:
        if sku.sku_id in skus_by_id:
            raise InvalidInputError(f"Duplicate sku_id: {sku.sku_id}")
        if sku.daily_picks < 0 or sku.unit_volume_m3 <= 0 or sku.stock_units < 0:
            raise InvalidInputError(f"Invalid metrics on sku_id={sku.sku_id}")
        skus_by_id[sku.sku_id] = sku

    cells_by_id: dict[str, SlottingCellSpec] = {}
    sku_to_cell: dict[str, str] = {}
    cell_to_sku: dict[str, str] = {}
    for cell in cells:
        if cell.cell_id in cells_by_id:
            raise InvalidInputError(f"Duplicate cell_id: {cell.cell_id}")
        if cell.travel_time_s < 0 or cell.capacity_m3 <= 0 or cell.congestion_factor <= 0:
            raise InvalidInputError(f"Invalid metrics on cell_id={cell.cell_id}")
        cells_by_id[cell.cell_id] = cell
        if cell.occupied_sku_id is not None:
            occ = cell.occupied_sku_id
            if occ not in skus_by_id:
                raise InvalidInputError(f"Cell {cell.cell_id} references unknown sku {occ}")
            if occ in sku_to_cell:
                raise InvalidInputError(f"SKU {occ} assigned to multiple cells")
            sku_to_cell[occ] = cell.cell_id
            cell_to_sku[cell.cell_id] = occ

    for sku_id in skus_by_id:
        if sku_id not in sku_to_cell:
            raise InvalidInputError(f"SKU {sku_id} is not assigned to any initial cell")

    return skus_by_id, cells_by_id, sku_to_cell, cell_to_sku


def _compute_surrogate_spearman(
    skus_by_id: dict[str, SlottingSkuSpec],
    cells_by_id: dict[str, SlottingCellSpec],
    sku_to_cell: dict[str, str],
    cell_to_sku: dict[str, str],
    pick_cells: list[SlottingCellSpec],
) -> float:
    current_detailed = _detailed_total_cost(skus_by_id, cells_by_id, sku_to_cell)
    current_surrogate = _surrogate_total_cost(skus_by_id, cells_by_id, sku_to_cell)
    surrogate_deltas: list[float] = []
    detailed_deltas: list[float] = []
    for sku_id in sorted(skus_by_id):
        sku = skus_by_id[sku_id]
        src_cell_id = sku_to_cell[sku_id]
        for dst in pick_cells:
            if dst.cell_id == src_cell_id or sku.unit_volume_m3 > dst.capacity_m3:
                continue
            partner_id = cell_to_sku.get(dst.cell_id)
            if partner_id is not None and (
                skus_by_id[partner_id].unit_volume_m3 > cells_by_id[src_cell_id].capacity_m3
                or sku_id >= partner_id
            ):
                continue
            trial = dict(sku_to_cell)
            trial[sku_id] = dst.cell_id
            if partner_id is not None:
                trial[partner_id] = src_cell_id
            surrogate_deltas.append(
                current_surrogate - _surrogate_total_cost(skus_by_id, cells_by_id, trial)
            )
            detailed_deltas.append(
                current_detailed - _detailed_total_cost(skus_by_id, cells_by_id, trial)
            )
    if len(surrogate_deltas) < 2:
        return 1.0
    return spearman_rank_correlation(surrogate_deltas, detailed_deltas)


def _orient_swap_primary(
    sku: SlottingSkuSpec,
    partner: SlottingSkuSpec,
    src_cell: SlottingCellSpec,
    dst: SlottingCellSpec,
) -> tuple[SlottingSkuSpec, str, str, str]:
    if dst.travel_time_s > src_cell.travel_time_s:
        return partner, dst.cell_id, src_cell.cell_id, sku.sku_id
    return sku, src_cell.cell_id, dst.cell_id, partner.sku_id


def _build_slotting_move(
    move_type: MoveType,
    primary_sku: SlottingSkuSpec,
    p_from: str,
    p_to: str,
    swapped: str | None,
    *,
    gross_saving: float,
    reloc_cost: float,
    net_gain: float,
) -> SlottingMove:
    return SlottingMove(
        move_type=move_type,
        sku_id=primary_sku.sku_id,
        from_cell_id=p_from,
        to_cell_id=p_to,
        partner_sku_id=swapped,
        daily_picks=primary_sku.daily_picks,
        days_of_cover=compute_days_of_cover(primary_sku.stock_units, primary_sku.daily_picks),
        gross_saving_s=round(gross_saving, 4),
        relocation_cost_s=round(reloc_cost, 4),
        net_gain_s=round(net_gain, 4),
    )


def _evaluate_candidate_move(
    sku_id: str,
    dst: SlottingCellSpec,
    skus_by_id: dict[str, SlottingSkuSpec],
    cells_by_id: dict[str, SlottingCellSpec],
    sku_to_cell: dict[str, str],
    cell_to_sku: dict[str, str],
    params: dict[str, float],
) -> tuple[SlottingMove, dict[str, str], dict[str, str], float] | None:
    sku, src_cell_id = skus_by_id[sku_id], sku_to_cell[sku_id]
    src_cell = cells_by_id[src_cell_id]
    if dst.cell_id == src_cell_id or sku.unit_volume_m3 > dst.capacity_m3:
        return None
    partner_id = cell_to_sku.get(dst.cell_id)
    trial_sku, trial_cell = dict(sku_to_cell), dict(cell_to_sku)
    if partner_id is None:
        move_type: MoveType = "move_to_free"
        reloc_cost = params["move_cost_s"]
        primary_sku, p_from, p_to, swapped = sku, src_cell_id, dst.cell_id, None
        trial_sku[sku_id] = dst.cell_id
        trial_cell.pop(src_cell_id, None)
        trial_cell[dst.cell_id] = sku_id
    else:
        if sku_id >= partner_id or skus_by_id[partner_id].unit_volume_m3 > src_cell.capacity_m3:
            return None
        move_type, reloc_cost = "swap", params["swap_cost_s"]
        primary_sku, p_from, p_to, swapped = _orient_swap_primary(
            sku, skus_by_id[partner_id], src_cell, dst
        )
        trial_sku[sku_id], trial_sku[partner_id] = dst.cell_id, src_cell_id
        trial_cell[dst.cell_id], trial_cell[src_cell_id] = sku_id, partner_id
    new_cost = _detailed_total_cost(skus_by_id, cells_by_id, trial_sku)
    gross_saving = params["current_detailed"] - new_cost
    net_gain = gross_saving - reloc_cost
    if net_gain < params["min_net_gain_s"]:
        return None
    move = _build_slotting_move(
        move_type,
        primary_sku,
        p_from,
        p_to,
        swapped,
        gross_saving=gross_saving,
        reloc_cost=reloc_cost,
        net_gain=net_gain,
    )
    return move, trial_sku, trial_cell, new_cost


def _find_best_step(
    skus_by_id: dict[str, SlottingSkuSpec],
    cells_by_id: dict[str, SlottingCellSpec],
    sku_to_cell: dict[str, str],
    cell_to_sku: dict[str, str],
    pick_cells: list[SlottingCellSpec],
    **kwargs: float,
) -> tuple[SlottingMove, dict[str, str], dict[str, str], float] | None:
    best: tuple[SlottingMove, dict[str, str], dict[str, str], float] | None = None
    for sku_id in sorted(skus_by_id):
        for dst in pick_cells:
            cand = _evaluate_candidate_move(
                sku_id, dst, skus_by_id, cells_by_id, sku_to_cell, cell_to_sku, kwargs
            )
            if cand is not None and (best is None or cand[0].net_gain_s > best[0].net_gain_s):
                best = cand
    return best


def _build_slotting_outcome(
    chosen_moves: list[SlottingMove],
    surrogate_spearman: float,
    baseline_cost: float,
    current_detailed: float,
) -> SlottingPlan:
    if not chosen_moves:
        return SlottingPlan(
            status="no-op",
            moves=(),
            move_to_free_count=0,
            swap_count=0,
            surrogate_spearman=surrogate_spearman,
            total_gross_saving_s=0.0,
            total_relocation_cost_s=0.0,
            total_net_gain_s=0.0,
            baseline_cost_s=round(baseline_cost, 4),
            planned_cost_s=round(baseline_cost, 4),
            reason="No move or swap exceeds relocation cost",
        )
    free_cnt = sum(1 for m in chosen_moves if m.move_type == "move_to_free")
    swap_cnt = sum(1 for m in chosen_moves if m.move_type == "swap")
    return SlottingPlan(
        status="planned",
        moves=tuple(chosen_moves),
        move_to_free_count=free_cnt,
        swap_count=swap_cnt,
        surrogate_spearman=surrogate_spearman,
        total_gross_saving_s=round(sum(m.gross_saving_s for m in chosen_moves), 4),
        total_relocation_cost_s=round(sum(m.relocation_cost_s for m in chosen_moves), 4),
        total_net_gain_s=round(sum(m.net_gain_s for m in chosen_moves), 4),
        baseline_cost_s=round(baseline_cost, 4),
        planned_cost_s=round(current_detailed, 4),
        reason=f"Selected {free_cnt} move_to_free and {swap_cnt} swap operations",
    )


def plan_slotting(
    skus: Sequence[SlottingSkuSpec],
    cells: Sequence[SlottingCellSpec],
    *,
    move_cost_s: float = 30.0,
    swap_cost_s: float = 55.0,
    max_moves: int = 20,
    min_net_gain_s: float = 1.0,
) -> SlottingPlan:
    """Plan slotting via move_to_free and swap operations with surrogate Spearman check."""
    if move_cost_s < 0 or swap_cost_s < 0 or max_moves < 1:
        raise InvalidInputError("Invalid slotting cost or max_moves parameter")
    skus_by_id, cells_by_id, sku_to_cell, cell_to_sku = _validate_inputs(skus, cells)
    baseline_cost = _detailed_total_cost(skus_by_id, cells_by_id, sku_to_cell)
    current_detailed = baseline_cost
    pick_cells = [c for c in cells if c.is_pick_face]
    surrogate_spearman = _compute_surrogate_spearman(
        skus_by_id, cells_by_id, sku_to_cell, cell_to_sku, pick_cells
    )
    chosen_moves: list[SlottingMove] = []
    for _ in range(max_moves):
        step = _find_best_step(
            skus_by_id,
            cells_by_id,
            sku_to_cell,
            cell_to_sku,
            pick_cells,
            current_detailed=current_detailed,
            move_cost_s=move_cost_s,
            swap_cost_s=swap_cost_s,
            min_net_gain_s=min_net_gain_s,
        )
        if step is None:
            break
        chosen_moves.append(step[0])
        sku_to_cell, cell_to_sku, current_detailed = step[1], step[2], step[3]
    return _build_slotting_outcome(
        chosen_moves, surrogate_spearman, baseline_cost, current_detailed
    )


__all__ = [
    "MoveType",
    "SlottingCellSpec",
    "SlottingMove",
    "SlottingPlan",
    "SlottingSkuSpec",
    "compute_days_of_cover",
    "plan_slotting",
    "spearman_rank_correlation",
]
