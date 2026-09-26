# Moved: `ai-os-template/` is now `ai-os/`

The AI OS runtime source moved to [`ai-os/`](../ai-os/). This directory holds only
this notice, for floating links (for example `tree/main/ai-os-template`) recorded in
existing instance manifests. It contains no scripts, configuration, skills or authority.

- Exact-commit pins such as `tree/<sha>/ai-os-template` still resolve to their pinned
  source; keep using them for installed identity.
- A local `AI_OS_HOME` that points at an `ai-os-template` checkout directory should
  be updated to the `ai-os` directory after pulling this change.
