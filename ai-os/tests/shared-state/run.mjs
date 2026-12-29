import assert from "node:assert/strict";
import {
  API_VERSION,
  assignTask,
  ATTEMPT_STATES,
  claimTask,
  createTask,
  expireLeases,
  exportTask,
  finalizeAttempt,
  getTask,
  grantScope,
  heartbeat,
  markEntered,
  migrateScopeKeys,
  MAX_INLINE_ARTIFACT_BYTES,
  reconcileAttempt,
  reopenForRepair,
  recordArtifact,
  recordDecision,
  recordReview,
  releaseAttempt,
  requireScope,
  reserve,
  resolveInspection,
  restoreTask,
  SCHEMA_VERSION,
  scopeKey,
  serverInfo,
  StateError,
  SUPPORTED_CLIENT_PROTOCOLS,
  TASK_STATES,
  taskEvents,
} from "../../packages/backend/convex/lib/core.js";
import { checkCompatibility } from "../../packages/runtime/src/index.mjs";
import { createMemoryDb } from "../fixtures/memory-db.mjs";

const { mutate } = createMemoryDb();
const lab = (trial) => ({ projectId: "lab-landing", lab: { campaign: "c1", arm: "B", trial }, audience: "participant" });
const scopeA = lab("t1");
const coordinator = { subject: "coord@machine-1" };
const workerA = { subject: "worker-a@machine-1" };
const workerB = { subject: "worker-b@machine-2" };
const outsider = { subject: "worker@other-trial" };
const evaluator = { subject: "evaluator@lab" };
let now = 1_000_000;
const tick = (ms) => (now += ms);
const code = (pattern) => (error) => error instanceof StateError && pattern.test(error.code);
const run = (fn) => mutate(fn);

await run((tx) => grantScope(tx, { subject: coordinator.subject, scope: scopeA, roles: ["coordinator", "worker"], now }));
await run((tx) => grantScope(tx, { subject: workerA.subject, scope: scopeA, roles: ["worker"], now }));
await run((tx) => grantScope(tx, { subject: workerB.subject, scope: scopeA, roles: ["worker"], now }));
await run((tx) => grantScope(tx, { subject: outsider.subject, scope: lab("t2"), roles: ["coordinator", "worker"], now }));
await run((tx) => grantScope(tx, { subject: evaluator.subject, scope: { ...scopeA, audience: "evaluator" }, roles: ["coordinator"], now }));

// Scope keys are unambiguous even when ids contain separators.
assert.notEqual(
  scopeKey({ projectId: "p", lab: { campaign: "a/b", arm: "c", trial: "d" } }),
  scopeKey({ projectId: "p", lab: { campaign: "a", arm: "b/c", trial: "d" } }),
);
assert.notEqual(scopeKey({ projectId: "p|-|-|-" }), scopeKey({ projectId: "p" }));
assert.notEqual(scopeKey({ projectId: "p", lab: { campaign: "-", arm: "-", trial: "-" } }), scopeKey({ projectId: "p" }), "a dash lab is not 'no lab'");

// Persisted keys in an old format are migrated in bounded, resumable batches from
// the stored structured scope; a colliding grant is merged, not duplicated.
const legacySubject = { subject: "legacy@m" };
for (let index = 0; index < 5; index += 1) {
  await run((tx) => tx.insert("events", { table: "events", taskId: "legacy-task", scope: { projectId: "legacy" }, scopeKey: "legacy|-|participant", kind: "old", data: {}, at: now }));
}
await run((tx) => tx.insert("grants", { table: "grants", subject: legacySubject.subject, scope: { projectId: "legacy" }, scopeKey: "legacy|-|participant", roles: ["worker"], revoked: false, at: now }));
await assert.rejects(() => run((tx) => requireScope(tx, legacySubject, { projectId: "legacy" }, "worker")), code(/forbidden/));
// Mixed-version rollout: a v2 grant is issued before the old one is migrated.
await run((tx) => grantScope(tx, { subject: legacySubject.subject, scope: { projectId: "legacy" }, roles: ["coordinator"], now }));
async function migrateAll(table, limit, maxBytes) {
  let cursor = null;
  let batches = 0;
  const totals = { changed: 0, merged: 0 };
  for (;;) {
    const result = await run((tx) => migrateScopeKeys(tx, { table, cursor, limit, ...(maxBytes ? { maxBytes } : {}), now }));
    totals.changed += result.changed;
    totals.merged += result.merged;
    batches += 1;
    cursor = result.nextCursor;
    if (result.done) return { ...totals, batches };
  }
}
const eventsMigration = await migrateAll("events", 2);
assert.ok(eventsMigration.batches >= 3, "large tables migrate in several bounded batches");
assert.ok(eventsMigration.changed >= 5);
const grantsMigration = await migrateAll("grants", 2);
assert.equal(grantsMigration.merged, 1, "the legacy grant merges into the v2 grant");
const merged = await run((tx) => requireScope(tx, legacySubject, { projectId: "legacy" }, "worker"));
assert.deepEqual([...merged.grant.roles].sort(), ["coordinator", "worker"]);
// A tombstone from an older key version is still recognized by a later migration.
await run(async (tx) => {
  for (const grant of await tx.query("grants").collect()) {
    if (grant.mergedInto) await tx.patch(grant._id, { scopeKey: `v1-format-key#merged:${grant._id}`, mergedInto: undefined });
  }
});
const rerun = await migrateAll("grants", 50);
assert.deepEqual([rerun.changed, rerun.merged], [0, 0], "reruns skip tombstones (of any key version) and are idempotent");
await run((tx) => requireScope(tx, legacySubject, { projectId: "legacy" }, "worker"));

// A revocation on the newer grant survives merging an active legacy grant.
const revokedSubject = { subject: "revoked@m" };
await run((tx) => tx.insert("grants", { table: "grants", subject: revokedSubject.subject, scope: { projectId: "legacy" }, scopeKey: "legacy|-|participant", roles: ["coordinator"], revoked: false, at: now }));
const newerGrantId = (await run((tx) => grantScope(tx, { subject: revokedSubject.subject, scope: { projectId: "legacy" }, roles: ["worker"], now }))).grantId;
await run((tx) => tx.patch(newerGrantId, { revoked: true }));
await migrateAll("grants", 50);
await assert.rejects(() => run((tx) => requireScope(tx, revokedSubject, { projectId: "legacy" }, "coordinator")), code(/forbidden/));

// Batches are bounded by bytes as well as rows.
for (let index = 0; index < 3; index += 1) {
  await run((tx) => tx.insert("artifacts", { table: "artifacts", taskId: "legacy-task", scope: { projectId: "legacy" }, scopeKey: "stale", kind: "log", sha256: "a".repeat(64), bytes: 30_000, inline: "y".repeat(30_000), uri: null, recordedBy: "x", at: now }));
}
const firstBatch = await run((tx) => migrateScopeKeys(tx, { table: "artifacts", limit: 500, maxBytes: 40_000, now }));
assert.equal(firstBatch.processed, 1, "a large record fills the byte budget");
assert.equal(firstBatch.done, false);
const rest = await migrateAll("artifacts", 500, 40_000);
assert.equal(firstBatch.changed + rest.changed, 3, "every record is migrated exactly once across pages");
assert.equal((await migrateAll("artifacts", 500)).changed, 0);
await assert.rejects(() => run((tx) => migrateScopeKeys(tx, { table: "grants", maxBytes: 10, now })), code(/invalid-request/));

// Ids containing the tombstone marker are still migrated; bigint values do not break it.
await run((tx) => tx.insert("grants", { table: "grants", subject: "marker@m", scope: { projectId: "p#merged:x" }, scopeKey: "stale", roles: ["worker"], revoked: false, at: now }));
await run((tx) => tx.insert("reservations", { table: "reservations", taskId: "t", scope: { projectId: "legacy" }, scopeKey: "stale", kind: "budget", value: 10n ** 20n, at: now }));
await migrateAll("grants", 50);
await migrateAll("reservations", 50);
await run((tx) => requireScope(tx, { subject: "marker@m" }, { projectId: "p#merged:x" }, "worker"));
await assert.rejects(() => run((tx) => migrateScopeKeys(tx, { table: "secrets", now })), code(/invalid-request/));
await assert.rejects(() => run((tx) => migrateScopeKeys(tx, { table: "grants", limit: 10_000, now })), code(/invalid-request/));

// Scope comes from grants, not from what the caller claims.
await assert.rejects(() => run((tx) => createTask(tx, workerA, { scope: scopeA, title: "x", idempotencyKey: "k0", now })), code(/forbidden/));
await assert.rejects(() => run((tx) => createTask(tx, {}, { scope: scopeA, title: "x", idempotencyKey: "k0", now })), code(/unauthenticated/));

const created = await run((tx) => createTask(tx, coordinator, { scope: scopeA, title: "hero section", acceptance: ["lighthouse >= 90"], sourceIdentity: { tree: "a".repeat(40) }, idempotencyKey: "create-1", now }));
const { taskId } = created;
assert.deepEqual(await run((tx) => createTask(tx, coordinator, { scope: scopeA, title: "hero section", acceptance: ["lighthouse >= 90"], sourceIdentity: { tree: "a".repeat(40) }, idempotencyKey: "create-1", now })), created);
await assert.rejects(() => run((tx) => createTask(tx, coordinator, { scope: scopeA, title: "different", idempotencyKey: "create-1", now })), code(/idempotency-mismatch/));

// Cross-trial, cross-project and participant/evaluator reads are denied, including by guessed id.
await assert.rejects(() => run((tx) => getTask(tx, outsider, taskId)), code(/forbidden/));
await assert.rejects(() => run((tx) => getTask(tx, evaluator, taskId)), code(/forbidden/));
await assert.rejects(() => run((tx) => requireScope(tx, workerA, { ...scopeA, audience: "evaluator" }, null)), code(/forbidden/));

// Between table migrations, assignment finds the worker's grant by structured scope.
const halfTask = await run((tx) => createTask(tx, coordinator, { scope: scopeA, title: "half-migrated", idempotencyKey: "create-half", now }));
await run((tx) => tx.patch(halfTask.taskId, { scopeKey: "legacy-format-key" }));
assert.ok((await run((tx) => assignTask(tx, coordinator, { taskId: halfTask.taskId, subject: workerA.subject, sessionId: "sh", now }))).revision);

// Claims need a coordinator assignment of this worker session.
await assert.rejects(() => run((tx) => claimTask(tx, workerA, { taskId, expectedRevision: 1, sessionId: "sa", leaseMs: 60_000, idempotencyKey: "claim-early", now })), code(/forbidden/));
await assert.rejects(() => run((tx) => assignTask(tx, workerA, { taskId, subject: workerA.subject, sessionId: "sa", now })), code(/forbidden/));
await assert.rejects(() => run((tx) => assignTask(tx, coordinator, { taskId, subject: outsider.subject, sessionId: "so", now })), code(/forbidden/));
const assigned = await run((tx) => assignTask(tx, coordinator, { taskId, subject: workerA.subject, sessionId: "sa", now }));
await assert.rejects(() => run((tx) => claimTask(tx, workerB, { taskId, expectedRevision: assigned.revision, sessionId: "sa", leaseMs: 60_000, idempotencyKey: "claim-spoof", now })), code(/forbidden/));
await assert.rejects(() => run((tx) => claimTask(tx, workerA, { taskId, expectedRevision: assigned.revision, sessionId: "other-session", leaseMs: 60_000, idempotencyKey: "claim-spoof2", now })), code(/forbidden/));

// Concurrent claims: exactly one accepting owner; the loser sees a stale revision.
const claims = await Promise.allSettled([
  run((tx) => claimTask(tx, workerA, { taskId, expectedRevision: assigned.revision, sessionId: "sa", leaseMs: 60_000, idempotencyKey: "claim-a1", now })),
  run((tx) => claimTask(tx, workerA, { taskId, expectedRevision: assigned.revision, sessionId: "sa", leaseMs: 60_000, idempotencyKey: "claim-a2", now })),
]);
assert.equal(claims.filter((claim) => claim.status === "fulfilled").length, 1);
assert.ok(code(/stale-revision/)(claims.find((claim) => claim.status === "rejected").reason));
const first = claims.find((claim) => claim.status === "fulfilled").value;
assert.equal(first.generation, 1);

// Enter work before it leaves the DB boundary; a lapse then requires reconciliation.
await run((tx) => markEntered(tx, workerA, { attemptId: first.attemptId, generation: 1, effect: { kind: "do-chat", requestId: "r1" }, idempotencyKey: "enter-1", now }));
await assert.rejects(() => run((tx) => markEntered(tx, workerB, { attemptId: first.attemptId, generation: 1, effect: {}, idempotencyKey: "enter-x", now })), code(/forbidden/));
await run((tx) => heartbeat(tx, workerA, { attemptId: first.attemptId, generation: 1, extendMs: 30_000, now: tick(10_000) }));
tick(60_000);
assert.deepEqual((await run((tx) => expireLeases(tx, { taskIds: [taskId], now }))).map((item) => item.state), ["uncertain"]);
assert.equal((await run((tx) => getTask(tx, workerA, taskId))).state, "needs-reconciliation");
await assert.rejects(() => run((tx) => heartbeat(tx, workerA, { attemptId: first.attemptId, generation: 1, extendMs: 30_000, now })), code(/fenced/));

// No successor before reconciliation, even for a newly assigned worker.
const reassigned = await run((tx) => assignTask(tx, coordinator, { taskId, subject: workerB.subject, sessionId: "sb", now }));
await assert.rejects(() => run((tx) => claimTask(tx, workerB, { taskId, expectedRevision: reassigned.revision, sessionId: "sb", leaseMs: 60_000, idempotencyKey: "claim-b1", now })), code(/invalid-state|needs-reconciliation/));

// The late result from the lapsed worker is quarantined evidence, never applied.
const late = await run((tx) => finalizeAttempt(tx, workerA, { attemptId: first.attemptId, generation: 1, outcome: "succeeded", result: { patch: "late" }, idempotencyKey: "fin-a", now }));
assert.equal(late.accepted, false);
await assert.rejects(() => run((tx) => reconcileAttempt(tx, workerB, { attemptId: first.attemptId, observed: "not-run", evidence: "x", idempotencyKey: "rec-w", now })), code(/forbidden/));
await assert.rejects(() => run((tx) => reconcileAttempt(tx, coordinator, { attemptId: first.attemptId, observed: "not-run", idempotencyKey: "rec-0", now })), code(/invalid-request/));
assert.deepEqual(await run((tx) => reconcileAttempt(tx, coordinator, { attemptId: first.attemptId, observed: "not-run", evidence: "provider request log shows no completion for r1", idempotencyKey: "rec-1", now })), { state: "open" });

// Successor claims with a higher generation; the old worker cannot finalize or release it.
const task = await run((tx) => getTask(tx, workerB, taskId));
const second = await run((tx) => claimTask(tx, workerB, { taskId, expectedRevision: task.revision, sessionId: "sb", leaseMs: 60_000, idempotencyKey: "claim-b2", now }));
assert.equal(second.generation, 2);
await assert.rejects(() => run((tx) => releaseAttempt(tx, workerA, { attemptId: first.attemptId, generation: 1, now })), code(/fenced|forbidden/));
await assert.rejects(() => run((tx) => finalizeAttempt(tx, workerA, { attemptId: second.attemptId, generation: 2, outcome: "succeeded", result: {}, idempotencyKey: "fin-steal", now })), code(/forbidden/));

// Artifacts: bound to the live attempt; late ones are quarantined; metadata is validated.
const live = await run((tx) => recordArtifact(tx, workerB, { taskId, attemptId: second.attemptId, generation: 2, kind: "check-output", sha256: "d".repeat(64), bytes: 12, inline: "3 tests pass", now }));
assert.equal(live.accepted, true);
const lateArtifact = await run((tx) => recordArtifact(tx, workerA, { taskId, attemptId: first.attemptId, generation: 1, kind: "log", sha256: "d".repeat(64), bytes: 1, inline: "late", now }));
assert.equal(lateArtifact.accepted, false);
await assert.rejects(() => run((tx) => recordArtifact(tx, workerB, { taskId, kind: "log", sha256: "c".repeat(64), bytes: 1, inline: "no attempt", now })), code(/forbidden/));
for (const bad of [
  { inline: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz" },
  { inline: "x".repeat(MAX_INLINE_ARTIFACT_BYTES + 1) },
  { uri: "s3://bucket/sk-abcdefghijklmnop" },
  { uri: "https://example.com/x" },
  { kind: "Bad Kind" },
  { bytes: -1 },
]) {
  await assert.rejects(
    () => run((tx) => recordArtifact(tx, workerB, { taskId, attemptId: second.attemptId, generation: 2, kind: "log", sha256: "c".repeat(64), bytes: 10, inline: null, ...bad, now })),
    code(/credential-detected|too-large|invalid-request/),
    JSON.stringify(bad).slice(0, 60),
  );
}
assert.equal((await run((tx) => recordArtifact(tx, coordinator, { taskId, kind: "review-packet", sha256: "e".repeat(64), bytes: 2, uri: "artifact://reviews-cand-1", now }))).accepted, true);

// A crash inside a mutation rolls back entirely; the retry with the same key succeeds once.
await run((tx) => markEntered(tx, workerB, { attemptId: second.attemptId, generation: 2, effect: { kind: "opencode-run" }, idempotencyKey: "enter-2", now }));
await assert.rejects(() =>
  run(async (tx) => {
    await finalizeAttempt(tx, workerB, { attemptId: second.attemptId, generation: 2, outcome: "succeeded", result: { patchSha: "b".repeat(64) }, nextAction: "review", idempotencyKey: "fin-b", now });
    throw new Error("simulated crash before commit");
  }),
);
assert.equal((await run((tx) => tx.get(second.attemptId))).state, "entered-unknown");
const finalized = await run((tx) => finalizeAttempt(tx, workerB, { attemptId: second.attemptId, generation: 2, outcome: "succeeded", result: { patchSha: "b".repeat(64) }, nextAction: "review", idempotencyKey: "fin-b", now }));
assert.equal(finalized.accepted, true);
assert.equal(finalized.state, "awaiting-review");
assert.deepEqual(await run((tx) => finalizeAttempt(tx, workerB, { attemptId: second.attemptId, generation: 2, outcome: "succeeded", result: { patchSha: "b".repeat(64) }, nextAction: "review", idempotencyKey: "fin-b", now })), finalized);
await assert.rejects(() => run((tx) => finalizeAttempt(tx, workerB, { attemptId: second.attemptId, generation: 2, outcome: "failed", result: {}, idempotencyKey: "fin-b", now })), code(/idempotency-mismatch/));

// Review findings reopen an awaiting-review task only through the coordinator.
await assert.rejects(() => run((tx) => reopenForRepair(tx, workerB, { taskId, reason: "x", now })), code(/forbidden/));
await assert.rejects(() => run((tx) => reopenForRepair(tx, coordinator, { taskId, now })), code(/invalid-request/));
assert.ok((await run((tx) => reopenForRepair(tx, coordinator, { taskId, reason: "P1 finding", candidateId: "cand-x", now }))).revision);
assert.equal((await run((tx) => getTask(tx, coordinator, taskId))).state, "open");
await assert.rejects(() => run((tx) => reopenForRepair(tx, coordinator, { taskId, reason: "again", now })), code(/invalid-state/));

// A lapsed entered owner discovered at claim time also blocks the successor.
const other = await run((tx) => createTask(tx, coordinator, { scope: scopeA, title: "footer", idempotencyKey: "create-2", now }));
const otherAssign = await run((tx) => assignTask(tx, coordinator, { taskId: other.taskId, subject: workerA.subject, sessionId: "sa2", now }));
const otherClaim = await run((tx) => claimTask(tx, workerA, { taskId: other.taskId, expectedRevision: otherAssign.revision, sessionId: "sa2", leaseMs: 1_000, idempotencyKey: "claim-o1", now }));
await run((tx) => markEntered(tx, workerA, { attemptId: otherClaim.attemptId, generation: 1, effect: {}, idempotencyKey: "enter-o", now }));
tick(5_000);
const blocked = await run((tx) => claimTask(tx, workerA, { taskId: other.taskId, expectedRevision: otherClaim.revision, sessionId: "sa2", leaseMs: 1_000, idempotencyKey: "claim-o2", now }));
assert.equal(blocked.blocked, "needs-reconciliation");
assert.equal((await run((tx) => tx.get(otherClaim.attemptId))).state, "uncertain");

// Reconciled-completed effects gate the task until the coordinator decides.
assert.deepEqual(await run((tx) => reconcileAttempt(tx, coordinator, { attemptId: otherClaim.attemptId, observed: "completed", evidence: "provider log shows completion", idempotencyKey: "rec-o", now })), { state: "awaiting-inspection" });
const inspecting = await run((tx) => getTask(tx, workerA, other.taskId));
assert.equal(inspecting.assignment, null);
await assert.rejects(() => run((tx) => claimTask(tx, workerA, { taskId: other.taskId, expectedRevision: inspecting.revision, sessionId: "sa2", leaseMs: 1_000, idempotencyKey: "claim-o3", now })), code(/forbidden|invalid-state/));
await assert.rejects(() => run((tx) => resolveInspection(tx, workerA, { taskId: other.taskId, decision: "reopen", rationale: "x", now })), code(/forbidden/));
await assert.rejects(() => run((tx) => resolveInspection(tx, coordinator, { taskId: other.taskId, decision: "retry-anyway", rationale: "x", now })), code(/invalid-request/));
assert.deepEqual(await run((tx) => resolveInspection(tx, coordinator, { taskId: other.taskId, decision: "awaiting-review", rationale: "completed patch verified in worktree", now })), { state: "awaiting-review" });

// Unentered attempts that lapse are abandoned (nothing ran) and need no reconciliation.
const third = await run((tx) => createTask(tx, coordinator, { scope: scopeA, title: "nav", idempotencyKey: "create-3", now }));
const thirdAssign = await run((tx) => assignTask(tx, coordinator, { taskId: third.taskId, subject: workerA.subject, sessionId: "sa3", now }));
const reserved = await run((tx) => claimTask(tx, workerA, { taskId: third.taskId, expectedRevision: thirdAssign.revision, sessionId: "sa3", leaseMs: 1_000, idempotencyKey: "claim-t1", now }));
tick(5_000);
assert.deepEqual((await run((tx) => expireLeases(tx, { taskIds: [third.taskId], now }))).map((item) => item.state), ["abandoned"]);
assert.equal((await run((tx) => getTask(tx, workerA, third.taskId))).state, "open");
await assert.rejects(() => run((tx) => markEntered(tx, workerA, { attemptId: reserved.attemptId, generation: 1, effect: {}, idempotencyKey: "enter-t", now })), code(/fenced/));

// Decisions, reviews and reservations are coordinator-scoped.
await run((tx) => recordDecision(tx, coordinator, { taskId, decision: "use CSS grid", rationale: "accepted brief", now }));
await assert.rejects(() => run((tx) => recordDecision(tx, workerB, { taskId, decision: "x", rationale: "y", now })), code(/forbidden/));
await run((tx) => recordReview(tx, coordinator, { taskId, candidateId: "cand-1", receiptHash: "e".repeat(64), status: "no-findings", reviewerFamilies: ["moonshot-kimi"], findingsCount: 0, now }));
await assert.rejects(() => run((tx) => recordReview(tx, coordinator, { taskId, candidateId: "cand-1", receiptHash: "forged", status: "no-findings", reviewerFamilies: [], findingsCount: 0, now })), code(/invalid-request/));
await run((tx) => reserve(tx, coordinator, { taskId, kind: "reviewer-family", value: "moonshot-kimi", now }));
assert.deepEqual(await run((tx) => reserve(tx, coordinator, { taskId, kind: "reviewer-family", value: "deepseek", now })), { kind: "reviewer-family", value: "deepseek" });
const events = await run((tx) => taskEvents(tx, workerA, taskId));
assert.ok(["task-created", "assigned", "claimed", "entered", "lease-expired", "quarantined", "reconciled", "finalized", "decision"].every((kind) => events.some((event) => event.kind === kind)));
await assert.rejects(() => run((tx) => taskEvents(tx, outsider, taskId)), code(/forbidden/));

// Export/restore keeps scope and history but manufactures no authority.
const bundle = await run((tx) => exportTask(tx, coordinator, taskId));
assert.equal(bundle.records.attempts.length, 2);
await assert.rejects(() => run((tx) => restoreTask(tx, outsider, bundle, { now })), code(/forbidden/));
const crossScope = structuredClone(bundle);
crossScope.records.events[0].scope = lab("t2");
await assert.rejects(() => run((tx) => restoreTask(tx, coordinator, crossScope, { now })), code(/forbidden/));
const forged = structuredClone(bundle);
forged.task.state = "done";
forged.records.reviews.push({ ...forged.records.reviews[0], _id: "reviews:999", candidateId: "cand-forged" });
const restored = await run((tx) => restoreTask(tx, coordinator, forged, { now }));
const restoredTask = await run((tx) => getTask(tx, coordinator, restored.taskId));
assert.equal(restoredTask.state, "restored", "a bundle cannot restore completion");
assert.equal(restoredTask.previousState, "done");
assert.equal(restoredTask.ownerAttemptId, null);
assert.equal(restoredTask.assignment, null);
const restoredBundle = await run((tx) => exportTask(tx, coordinator, restored.taskId));
assert.ok(restoredBundle.records.reviews.every((review) => review.restored === true), "imported reviews are historical, not live coverage");
assert.ok(restoredBundle.records.attempts.every((attempt) => attempt.state === "restored" && attempt.leaseExpiresAt === 0));
const restoredAttemptIds = new Set(restoredBundle.records.attempts.map((attempt) => attempt._id));
assert.ok(restoredBundle.records.quarantine.length >= 1);
assert.ok(restoredBundle.records.quarantine.every((item) => restoredAttemptIds.has(item.attemptId) && item.originalAttemptId), "attempt references are remapped");
assert.ok(restoredBundle.records.events.filter((event) => event.data?.attemptId).every((event) => restoredAttemptIds.has(event.data.attemptId)));
await assert.rejects(() => run((tx) => claimTask(tx, workerB, { taskId: restored.taskId, expectedRevision: restoredTask.revision, sessionId: "sb", leaseMs: 1_000, idempotencyKey: "claim-r", now })), code(/forbidden|invalid-state/));
await assert.rejects(() => run((tx) => restoreTask(tx, coordinator, { ...bundle, schemaVersion: 99 }, { now })), code(/incompatible/));
// An export carrying stale (older-format) keys is re-keyed from its stored scopes.
const legacyBundle = structuredClone(bundle);
legacyBundle.task.scopeKey = "lab-landing|c1/B/t1|participant";
for (const records of Object.values(legacyBundle.records)) for (const record of records) record.scopeKey = "stale";
const rekeyed = await run((tx) => restoreTask(tx, coordinator, legacyBundle, { now }));
assert.equal((await run((tx) => getTask(tx, coordinator, rekeyed.taskId))).scopeKey, scopeKey(scopeA));

// Environment and protocol are explicit; the runtime client refuses mismatches.
const info = serverInfo("lab-local");
assert.deepEqual(checkCompatibility(info), { ok: true, code: "compatible" });
assert.equal(checkCompatibility({ ...info, supportedClientProtocols: { min: 2, max: 2 } }).code, "client-too-old");
assert.equal(serverInfo(undefined).environment, "unset");
assert.equal(API_VERSION, 2);
assert.equal(SCHEMA_VERSION, 1);
assert.deepEqual(SUPPORTED_CLIENT_PROTOCOLS, { min: 1, max: 1 });
assert.ok(TASK_STATES.includes("needs-reconciliation") && ATTEMPT_STATES.includes("reconciled-not-run"));

console.log("shared state fixtures passed (in-memory adapter; not deployment evidence)");
