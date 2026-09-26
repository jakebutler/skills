# Repo standards and quirks

<!-- Merge with the repo's existing standards; delete lines that don't apply. -->

- No model/API keys in client-side code. Secrets via env vars; never commit env files.
- Validate and sanitize user input at boundaries.
- {{LANGUAGE_STANDARDS}} <!-- e.g., TypeScript strict; no unjustified `any` -->
- Lint before commit. Focused commits; no direct commits to `{{MAIN_BRANCH}}`.
- Feature branches and PRs for changes to `{{MAIN_BRANCH}}`.
- Prefer the existing UI system ({{UI_SYSTEM}}) before adding UI libraries; minimize
  new dependencies.

## Repo quirks

<!-- Instance-specific traps and non-obvious facts agents must know. -->

{{REPO_QUIRKS}}
