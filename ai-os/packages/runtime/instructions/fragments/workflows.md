# Workflows

Standard workflows for this repo are summarized below. Optional detailed specs resolve
from `{{WORKFLOWS_LOCATION}}`. That binding must be repo-relative or use the documented
`AI_OS_HOME` environment variable; never bind it to an author's absolute checkout. If
the optional shared specs are unavailable, this table is the usable fallback and work
must not block.

| Workflow | Use when |
|---|---|
| spec | User-requested planning or genuinely ambiguous/high-risk product change |
| design-proof | Proof-required change: enumerate effects → prove architecture → independent architecture/security approval |
| implement-tdd | Executing a planned change test-first |
| debug | Investigating a defect: logs → reproduce → assess → fix → lesson |
| commit | Inspect the exact diff, reuse current evidence, create a focused commit |
| commit-pr | Commit and publish without duplicating unchanged checks or review |
| review-pr | Reviewing a PR: bugs, regressions, missing tests, security first |
| wrap-session | End of session: status, docs, changelog, next action |
| init | First-time repo/worktree setup |

Research and prototype are callable from the spec workflow or standalone.
