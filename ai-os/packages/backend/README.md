# @corvo/ai-os-backend

Source for the dedicated AI OS Convex service: authenticated task, attempt, lease,
decision, scoped memory and evidence-metadata state. It is deployed on its own release
boundary, separately from every product and never pointed at product tables.

- `contract.json` is the versioned API/schema contract the runtime client checks before
  any shared-state write. Change it with the backend release, not with a client upgrade.
- Convex functions and schema live under `convex/` (added with the shared-state slice).
- Nothing here provisions or deploys a Convex project; deployment needs its own approved
  target.
