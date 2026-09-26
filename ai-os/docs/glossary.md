# AI OS factory glossary

Short engineering definitions used by the runtime code and tests. Not a plan.

- **Host**: the agent CLI running a coordinator or worker session. Initially supported
  coordinator hosts are Codex and OpenCode (`packages/runtime/src/hosts.mjs`). Tools
  used to construct AI OS are not supported hosts.
- **Model family**: the organization that trains a model's weights (for example OpenAI,
  or a published open-weight lineage). Endpoints, variants, effort levels and fresh
  sessions of one family are the same family.
- **Route**: a host + provider + exact model id + effort used for one role. A route needs
  every access fact (`discovered`, `credentialed`, `available`, `qualified`,
  `spendAuthorized`, see `access.mjs`) before it can make a paid call.
- **Coordinator**: the session that owns a task's plan, dispatch and integration. It is
  inherited from the initiating session, never silently replaced.
- **Coordinator epoch**: a numbered tenure of one coordinator over a task. A handoff or
  recovery starts a new epoch; writes from an older epoch are fenced.
- **Task**: a unit of requested work with scope, profile, permissions, acceptance and
  limits.
- **Attempt**: one bounded worker execution against a task under a lease, with its own
  budget, deadline and outcome, including uncertain outcomes.
- **Candidate**: an exact, frozen source identity (commit and tree) produced for review.
- **Review**: a findings pass by a reviewer over one frozen candidate. The required review
  comes from a family outside the coordinator and all material authors.
- **Author**: any family whose output is incorporated into a candidate, including a
  reviewer who contributed code.
- **Lesson**: a verified, scoped, reusable project-local fact with evidence,
  applicability and corrections. A hypothesis is not a lesson.
- **Evaluator**: a grader outside the participant's reachable files, memory and network,
  used only for qualification measurements.
- **Profile**: the permitted set of model families, providers and effects for a task,
  for example a DO-only profile.
