// Shared-state adapter over the backend core and the in-memory transactional DB.
// The coordinator and the worker act under their own principals, as they would
// against the Convex service. Test double only: not deployment evidence.
import * as core from "../../packages/backend/convex/lib/core.js";
import { createMemoryDb } from "./memory-db.mjs";

export async function createStateAdapter({ scope, coordinator, worker, now = () => Date.now() }) {
  const { mutate, dump } = createMemoryDb();
  await mutate((tx) => core.grantScope(tx, { subject: coordinator.subject, scope, roles: ["coordinator", "worker"], now: now() }));
  await mutate((tx) => core.grantScope(tx, { subject: worker.subject, scope, roles: ["worker"], now: now() }));
  let generation = 0;
  const adapter = {
    createTask: (args) => mutate((tx) => core.createTask(tx, coordinator, { ...args, now: now() })),
    assignTask: (args) => mutate((tx) => core.assignTask(tx, coordinator, { ...args, now: now() })),
    claimTask: async (args) => {
      const claim = await mutate((tx) => core.claimTask(tx, worker, { ...args, now: now() }));
      if (claim.generation) generation = claim.generation;
      return claim;
    },
    markEntered: (args) => mutate((tx) => core.markEntered(tx, worker, { ...args, now: now() })),
    releaseAttempt: (args) => mutate((tx) => core.releaseAttempt(tx, worker, { ...args, now: now() })),
    finalizeAttempt: (args) => mutate((tx) => core.finalizeAttempt(tx, worker, { ...args, now: now() })),
    reopenForRepair: (args) => mutate((tx) => core.reopenForRepair(tx, coordinator, { ...args, now: now() })),
    recordReview: (args) => mutate((tx) => core.recordReview(tx, coordinator, { ...args, now: now() })),
    recordArtifact: (args) => mutate((tx) => core.recordArtifact(tx, coordinator, { ...args, now: now() })),
    events: (taskId) => mutate((tx) => core.taskEvents(tx, coordinator, taskId)),
    getTask: async (taskId) => {
      const task = await mutate((tx) => core.getTask(tx, coordinator, taskId));
      generation = task.generation;
      return task;
    },
    // Test hook: another process advances the task's generation.
    advanceElsewhere: (taskId) => mutate(async (tx) => {
      const task = await tx.get(taskId);
      await tx.patch(taskId, { generation: task.generation + 1, revision: task.revision + 1 });
    }),
    currentGeneration: () => generation,
    dump,
  };
  return adapter;
}
