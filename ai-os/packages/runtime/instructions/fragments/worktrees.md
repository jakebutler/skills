# Worktrees

Use an isolated worktree when collision risk exists (parallel agents, risky changes).
A worktree must support only the checks its task needs; documentation or static work
does not need app boot or runtime credentials. Worktree-local logs/traces are
disposable; durable knowledge goes in the shared docs above before deletion.
