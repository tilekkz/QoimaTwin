# ADR 0106: V3 Microkernel + Ordered Subsystem Stack (`mro_depth = 1`)

## Status
Accepted

## Context
Although `RelocationEngine` had previously been decoupled from 5-level inheritance (`ADR 0105`), the remaining core simulation engines still formed a 4-level chain:
`LightFlowEngine -> ReceiptFlowEngine -> WholeFlowEngine -> CoordinatorEngine` (and `PalletSharedEngine`).
This tightly coupled physical event scheduling, bypassed layers via direct parent calls (`LightFlowEngine._check(self)`), and prevented composing cross-cutting plugins (such as live SSE streaming or fault injection) uniformly across all engines.

## Decision
1. **Microkernel (`app/v3/kernel/`)**:
   - Extracted the shared microsecond clock, heap calendar, physical `StockLedger`, `FlowBelt`, and strict 5-phase tick loop into flat `SimulationKernel` (`mro_depth = 1`).
   - Replaced implicit `super()` overrides with explicit `BaseSubsystem` lifecycle hooks aggregated deterministically by compiled active-handler tuples (`broadcast`, `first_match`, `all_true`, and `pipeline` snapshot enrichment).
2. **Ordered Subsystem Stack (`app/v3/subsystems/`)**:
   - Extracted `ReceiptSubsystem`, `WholeHUSubsystem`, `StaffingCoordinatorSubsystem`, `PalletSharedSubsystem`, and unified `RelocationSubsystem`.
   - Flattened `LightFlowEngine`, `ReceiptFlowEngine`, `WholeFlowEngine`, `CoordinatorEngine`, `PalletSharedEngine`, and `RelocationEngine` so **every core engine now has `mro_depth == 1`**, reducing repository-wide max engine MRO depth to `2` (`FlowBelt(BeltEngine)`).
3. **Composable Plugins & Builder**:
   - Added `LiveStreamSubsystem` (direct simulation-to-`LiveShiftHub` SSE streaming), `FaultInjectionSubsystem` (deterministic fault windows via `is_place_free`), and `ComposedSimulationBuilder`.
4. **Tightened Production Gate**:
   - Updated `verify_production_gates.py` (`engine_composition`) to enforce `all_core_engines_depth_1 == True` and `max_depth <= 2`.

## Consequences
- Bit-exact determinism across all 6 engines was verified via cryptographic SHA-256 Golden oracle comparison (`verify_engine_golden.py`) alongside performance speedup (`0.16x..0.41x` runtime vs baseline due to compiled hook tables).
