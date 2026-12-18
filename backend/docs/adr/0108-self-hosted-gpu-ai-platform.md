# ADR 0108 — Self-Hosted NVIDIA GPU AI Platform (vLLM/XGrammar, Copilot, OptiGuide What-If, Conformal ML, RAG, AI Evals)

- **Status:** Accepted
- **Date:** 2026-12-18
- **Stage:** 8 (AI Integration & Self-Hosted GPU Inference)

## Context
Legacy V2 explanation modules were removed in ADR 0107. Production deployments on NVIDIA GPU servers require a fast, self-hosted LLM/AI stack that never fabricates physical or financial numbers, strictly separates telemetry facts from AI observations, supports neuro-symbolic counterfactual What-If runs on the V3 microkernel, provides distribution-free Conformal Prediction intervals alongside intermittent demand forecasting (Croston-SBA/TSB), retrieves historical warehouse SOPs and incidents, and blocks prompt injection and credential leakage.

## Decision
1. **Multi-Provider GPU Router (`app/v3/ai/provider.py` + `docker-compose.ai.yml`)**:
   - First-class `vllm` profile running `Qwen/Qwen2.5-7B-Instruct` on NVIDIA GPU with `--enable-prefix-caching`, `--enable-chunked-prefill`, `--guided-decoding-backend xgrammar`, and `--enable-auto-tool-choice`.
   - Static `STATIC_OBSERVATIONS_JSON_SCHEMA` (no dynamic per-request enum) prevents XGrammar FSM cache thrashing while `fact_guard.py` enforces exact numerical and `fact_id` grounding in Python.
   - `ollama` CPU fallback profile and offline `cache_only` SHA-256 deterministic response cache; remote inference failures degrade honestly without fabricating data.
2. **Read-Only Copilot (`app/v3/ai/copilot.py`)**:
   - Exposes `/api/v3/ai/explain`, `/api/v3/ai/chat`, and `/api/v3/ai/health` restricted to non-mutating inspection tools (`get_control_gate`, `get_slotting_plan`, `get_live_snapshot`, `get_emergency_stop`, `search_incidents`) plus indirect prompt-injection sanitization.
3. **Neuro-Symbolic OptiGuide What-If (`app/v3/ai/what_if.py`)**:
   - `POST /api/v3/ai/what-if` translates bounded perturbations (`FaultWindow`, demand/travel multipliers, blocked cells) into paired baseline-vs-counterfactual runs on `plan_slotting` and `ComposedSimulationBuilder` + `LightFlowEngine`, explaining exact deltas via `fact_guard`.
4. **Predictive Dispatcher & Alerts (`app/v3/ai/predictive_alerts.py`)**:
   - Explicit `"Why?"` traces (`inputs -> rule -> threshold -> actual -> recommended_action`) with optional `pending`-only draft creation that is blocked whenever E-STOP is active, plus composable `PredictiveAlertSubsystem`.
5. **Conformal ML & Fail-Closed ModelRegistry (`app/v3/ai/ml_conformal.py`)**:
   - ADI/CV2 ABC-XYZ router (`HistGradientBoostingRegressor` for dense A/B SKUs; Croston-SBA & TSB for intermittent C SKUs), Split Conformal 90%/95% intervals (`safe_reorder_cap`), WAPE concept drift detection, and admin-only `POST /api/v3/ai/models/retrain` gated by accuracy + coverage + `ControlGate`.
6. **Hybrid RAG & AI Eval Gate (`app/v3/ai/incident_rag.py`, `tools/verify_ai_evals.py`)**:
   - Persistent BM25 + L2 TF-IDF cosine RAG over warehouse SOPs & shift incidents; automated 5-suite eval harness wired into `verify_production_gates.py` as gate 7 (`ai_safety_and_evals`).
