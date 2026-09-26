# Complexity and ceremony

Classify by consequence, ambiguity, and reversibility rather than file count (full
rubric: {{RUBRIC_LOCATION}}):

- **Simple** — localized, known, easily reversible. Inline intent and focused checks.
- **Medium** — bounded new behavior whose intent is clear and reversible. Inline
  checklist, one implementation batch, and proportional verification. No plan
  artifact is required by default; the required outside-family review still applies.
- **High** — actually alters authorization/tenancy, destructive migration, credential
  or payment authority, externally persistent production effects, an irreversible
  public contract, or similarly costly-to-recover behavior. Written plan with
  rollback, plus the required outside-family review.

User-facing scope, multiple files, cross-repo coordination, a sensitive-path label, or
the word "security" does not promote a task by itself. A narrow fix preserving an
approved boundary is not High merely because the boundary is sensitive.

Proof-required work is the subset that introduces or materially changes authority,
trust boundaries, destructive/external effects, migration semantics, concurrency
ownership, historical authority, or hard-to-reverse architecture. It enters the bound
`design-proof` workflow before production edits. Narrow implementation fixes that
preserve an approved design stay in the batched loop. Only a new design decision or a
contradiction of the approved authority model invalidates the builder packet; newly
noticed implementation paths join the consolidated defect list.
