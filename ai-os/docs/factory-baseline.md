# AI OS factory baseline (S00)

Source-grounded state at the start of the factory implementation, on top of the
`ai-os/` rename (R00), skill-pack removal and eligibility registry (R01) and the
runtime/backend package boundaries (R02).

## Executable baseline

`npm run test:proof-harness` from `ai-os/` is the CI gate. It runs plain Node assertion
suites (no framework) and exits non-zero on the first failure. Each suite prints one pass
line; `tests/runtime-baseline` also fails if any exported runtime symbol has no test
reference. The pre-R00 baseline was 16 suites; new suites are added, never substituted.

## Decision status

| Kind | Examples | Where enforced |
|---|---|---|
| Accepted | `ai-os/` rename; GSD/OpenSpec/BMAD removal (D23); Matt Pocock primary; Codex + OpenCode initial hosts, Codex + DO first; required outside-family review; dedicated Convex service for shared state; no default Anthropic calls | Tests in `tests/path-migration`, `tests/skill-registry`, `tests/runtime-baseline` |
| Reversible default (chosen locally) | npm tarball + pin artifact; `runtimePin` key in `.ai/ai-os.json`; protocol v1; local SQLite cache; table names | `packages/runtime`, `packages/backend/contract.json` |
| Activation-dependent | Model ids and availability; Convex deployment and account; live limits and budgets; retention; evaluator access; outcome-scoring weights | Not authorized by code; access facts stay unknown until evidenced |

## Host capability matrix

Recorded in `packages/runtime/src/hosts.mjs` from locally installed CLI help (Codex
0.156.1, OpenCode 1.18.31). Structured events, model selection and session resume
exist on both. Cancellation, instruction reload and hook parity are unknown on both and
are not assumed. No capability is live-qualified.

## Access versus permission

An installed CLI, a catalog entry or a saved credential is only `discovered` or
`credentialed`. Model availability, role qualification and spend authorization are
separate facts. `canInvoke` refuses a paid call while any of them is unknown.

## Overlapping work (read 2026-09-26)

- #2, #3, #5, #6, #14, #15 open (skill learning/evaluation); #4 closed. The skill
  registry does not replace #3's strict skill-edit gate.
- #21, #23, #24 open (recovery symmetry, convergence, delivery heartbeat); apply
  proportionally, not as a prerequisite for reversible local slices.
- PR #22 (solo-operator HITL authority) is an open draft; not merged or modified here.
- Epic #25 with #26-#36 tracks this work.

## Known contradictions carried forward

- `routing/task-routes.json` and the workspace README still make review optional for
  routine work, and the legacy Codex worker templates assume a fixed coordinator. They
  are replaced with the family/profile policy (S01) and required review (S04), with
  their assertions updated together; the templates are `blocked` in the skill registry
  until then.
