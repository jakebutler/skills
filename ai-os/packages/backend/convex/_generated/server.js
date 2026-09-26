/* Hand-maintained stand-in for `npx convex codegen` output (no deployment is
 * configured for this package yet). `convex dev`/`codegen` against an approved
 * deployment regenerates this file. */
export {
  actionGeneric as action,
  httpActionGeneric as httpAction,
  internalActionGeneric as internalAction,
  internalMutationGeneric as internalMutation,
  internalQueryGeneric as internalQuery,
  mutationGeneric as mutation,
  queryGeneric as query,
} from "convex/server";
