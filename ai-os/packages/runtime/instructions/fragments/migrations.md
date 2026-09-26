# Data migrations

- A migration is proof-required when it changes stored authority, deletes or rewrites
  data, or cannot be reversed; use the design-proof workflow first.
- Migrations must be resumable, bounded per step and idempotent; record progress so a
  restart continues instead of repeating effects.
- Test against a copy with realistic records, including records written by the
  previous version during a rolling deployment.
- Never run a migration against shared or production data without explicit approval.
