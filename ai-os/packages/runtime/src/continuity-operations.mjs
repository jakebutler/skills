// Shared role authority for the only operations that may be queued offline.
// Keeping this beside the outbox contract prevents a cache from accepting a row
// that the live adapter can never replay under the writer's principal.
export const OUTBOX_OPERATIONS = Object.freeze(["finalizeAttempt", "captureLesson"]);
export const OUTBOX_OPERATION_ROLES = Object.freeze({
  finalizeAttempt: "worker",
  captureLesson: "coordinator",
});
