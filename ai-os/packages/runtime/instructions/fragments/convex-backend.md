# Convex backend work

- Load the `convex` skill (and only the task-specific Convex helper it names).
- Never edit generated `convex/_generated/` files by hand in product repositories.
- Do not run `npx convex deploy`, `convex run` against shared deployments, data imports
  or `ai-files install` without an explicit authorization covering that effect.
- Validate arguments in every public function; derive tenant/project scope from the
  authenticated identity, never from a caller-supplied id alone.
- Test functions through their public interface (for example `convex-test`) and keep
  schema changes backward compatible or paired with an explicit migration.
