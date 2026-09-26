# Work loop and throughput

The default development loop is:

`breadth-first inspection -> one implementation batch -> focused checks -> one consolidated required review -> broad verification once`

- Before editing, inspect the requested surface and its nearby callers, sibling paths,
  tests, configuration, contracts, and runtime/build boundary. Keep one short impact
  or defect list. Finish the sweep before fixing the first item.
- For a failing command or review, collect the complete available failure set before
  editing. Apply one coherent correction batch; never alternate one finding, one edit,
  and one expensive build.
- Use the cheapest reliable feedback while editing. Run an expensive broad gate only
  after the batch is internally consistent and focused checks pass. If it fails,
  collect all failures, make one consolidated correction, then run one confirmation.
  A third broad run requires a concrete affected-boundary reason.
- Reviews fan in before remediation. Parallel lenses share one frozen diff and return
  one findings list. A residual review is targeted and runs only when a correction
  materially changed sensitive logic.
- Reuse evidence from the exact unchanged diff. Commit, PR creation, and review are
  separate entry points, not a mandatory chain that repeats checks or review.
- Reversible repository-local work inside scope needs no extra approval. Human gates
  remain for production/external effects, credentials, destructive or
  difficult-to-recover actions, spend, publication/send actions, and explicit product
  decisions.
- Proof review is machine-bounded: deterministic preflight precedes dispatch; `v1` is
  initial, `v2` is the only remediation, and `v3` is a final replacement or smaller
  review unit. A later candidate requires an explicit HITL continuation record, while
  a repeated unresolved root-cause class fails closed.
- Treat semantic authority identity separately from review/provenance identity.
  Metadata-only corrections do not revoke semantic approval or restart paired review.
- Record convergence receipts and use the configured packet budgets. Checkpoint after
  90 minutes without meaningful RED/code, before a second remediation, or before a
  third broad run with no changed affected boundary.
