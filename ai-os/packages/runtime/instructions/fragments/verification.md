# Verification commands

<!-- Fill with the repo's exact commands from the instance tailoring packet. -->

| Check | Command |
|---|---|
| Lint | `{{LINT_COMMAND}}` |
| Typecheck | `{{TYPECHECK_COMMAND}}` |
| Tests | `{{TEST_COMMAND}}` |
| Build | `{{BUILD_COMMAND}}` |
| Dev server | `{{DEV_COMMAND}}` |

Scope verification to the change: focused checks while editing, then broader checks
once when the actual blast radius requires them. A build is not a generic code-change
gate; reserve it for build/runtime/configuration boundaries, a requested release
preflight, or a reproduced build-only failure. {{VERIFICATION_SCOPING_NOTES}}
