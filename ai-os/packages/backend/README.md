# @corvo/ai-os-backend

Source for the dedicated AI OS Convex service: authenticated task, attempt, lease,
decision, scoped memory and evidence-metadata state. It is deployed on its own release
boundary, separately from every product and never pointed at product tables.

- `contract.json` is the versioned API/schema contract the runtime client checks before
  any shared-state write. Change it with the backend release, not with a client upgrade.
- `convex/lib/core.js` holds the domain logic (grants-derived scope, fenced claims,
  idempotency, entered-unknown work, quarantine, export/restore) over the `ctx.db`
  subset; `convex/state.js` and `convex/schema.js` are thin Convex wrappers.
- Tests: `tests/shared-state` (workspace gate, in-memory transactional adapter) and
  `npm test` here (`convex-test` runtime mock of the real wrappers and schema). Neither
  is evidence of a deployed or cross-machine service.
- `convex/_generated/` is a hand-maintained stand-in because `convex codegen` needs a
  configured deployment; running the CLI against an approved deployment regenerates it.
- Grants and lease expiry are internal mutations. Production authentication (JWT issuer
  for workers) and a scheduled `expireLeases` are configured with the deployment.
- Nothing here provisions or deploys a Convex project; deployment needs its own approved
  target.
