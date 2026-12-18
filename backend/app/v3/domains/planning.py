"""Planning domain: demand ML, slotting optimization, and advisory logs."""

from app.v3.advisory_log import AdvisoryDecisionCreate, AdvisoryDecisionStore
from app.v3.demand_ml import (
    DemandDataset,
    DemandGenerationConfig,
    RollingEvaluationReport,
    evaluate_rolling_wape,
    generate_realistic_demand,
)
from app.v3.slotting_planner import (
    SlottingCellSpec,
    SlottingMove,
    SlottingPlan,
    SlottingSkuSpec,
    compute_days_of_cover,
    plan_slotting,
    spearman_rank_correlation,
)

__all__ = [
    "AdvisoryDecisionCreate",
    "AdvisoryDecisionStore",
    "DemandDataset",
    "DemandGenerationConfig",
    "RollingEvaluationReport",
    "SlottingCellSpec",
    "SlottingMove",
    "SlottingPlan",
    "SlottingSkuSpec",
    "compute_days_of_cover",
    "evaluate_rolling_wape",
    "generate_realistic_demand",
    "plan_slotting",
    "spearman_rank_correlation",
]
