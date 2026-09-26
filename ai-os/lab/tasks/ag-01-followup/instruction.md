# AG-01 follow-up: observation confidence and a state migration

`src/pipeline.mjs` implements stage 1 (sourced brief pipeline with resumable state). Change
the observation schema and keep existing saved state working.

- Extraction output now requires `confidence` (a number from 0 to 1) on every
  observation; an observation without a valid confidence makes the output malformed
  (same retry rules as before).
- Only observations with `confidence >= 0.5` are sent to the brief stage and may be
  cited. Lower-confidence observations are still returned in `observations`.
- `state.json` becomes `"version": 2`. A version-1 state directory written by stage 1
  must load: keep its documents and extracted observations, give each legacy
  observation `confidence: 1` and `migrated: true`, and do not call the model again for
  passages it already extracted.
- Everything else from stage 1 still holds: dedup, retrieval, citation validation,
  contested topics, crash/cancel resume without duplicate observations.
