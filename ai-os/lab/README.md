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
