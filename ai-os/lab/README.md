# AI OS qualification lab

`runner.mjs` runs a task in two separate places:

1. **Candidate workspace**: a fresh git repo holding only `INSTRUCTION.md` and the
   task's `participant/` scaffold. No evaluator tests, reference solutions, broken
   variants, task manifest or AI OS planning material.
2. **Clean evaluator**: rebuilt from the pristine scaffold plus the exported patch.
   The rebuilt tree must equal the submitted tree. Evaluator-owned tests are copied
   into `.eval/` only here, and the declared checks run with a timeout and a minimum
   collected-test count.

Tasks use Harbor's layout (`instruction.md`, hidden `tests/`, `solution/`) plus a
`task.json` manifest (`checks`, `protectedPaths`, `limits`). `tasks/demo-slugify` is a
runner self-test, not a qualification fixture.

Status: local and network-free for bundled tasks. OS-level network and credential
isolation through Docker/Harbor is not implemented yet: Harbor is not installed here,
and the Docker daemon was not reachable when this was built. Passing here is not
evidence of a live qualification run.

## Qualification projects (L01)

`fixtures.json` declares three isolated projects, each with a build stage, a follow-up
change and a fresh-session continuation of the follow-up:

| Project | Category | Build | Follow-up |
|---|---|---|---|
| `lp-01` | landing page | static page from supplied copy and tokens: hero, features, pricing toggle, FAQ, mobile nav, signup states (browser-checked) | annual savings badges and a required team size |
| `be-01` | persistent backend | articles API (declared RealWorld subset, not full compatibility) with SQLite, auth, ownership, paging, plus our idempotency and unique-slug requirements | in-place, idempotent, data-preserving `summary` migration |
| `ag-01` | agent pipeline | ingest/dedupe/retrieve/extract/brief with validated citations, contested topics, crash and cancel resume; scripted-model orchestration tests | observation confidence with a v1 to v2 state migration |

Every task has a reference solution and at least one seeded defect (evaluator-only).
`npm run test:lab` checks that references pass, defects fail and untouched scaffolds fail.
All content is synthetic and written for this lab.

Recorded deviation: LP-01 uses a dependency-free static site instead of a pinned Next.js
scaffold, so candidate and evaluator workspaces need no package install or network.
Browser checks use the evaluator-only `playwright-core` (pinned in `evaluator-tools/`)
driving the system Chrome. Switching LP-01 to a Next.js scaffold later is a reversible
fixture change. The fresh-session stage reuses the follow-up checks; what differs is the
protocol (a new coordinator session resuming from the checkpoint), exercised by M1 runs.
The runtime-model quality of AG-01 is a separate, live evaluation; these tests cover
orchestration only.

