import assert from "node:assert/strict";
import {
  API_VERSION,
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
  MAX_INLINE_ARTIFACT_BYTES,
  recordArtifact,
  recordDecision,
  recordReview,
  releaseAttempt,
  requireScope,
  reserve,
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

const { db, mutate } = createMemoryDb();
const lab = (trial) => ({ projectId: "lab-landing", lab: { campaign: "c1", arm: "B", trial }, audience: "participant" });
const scopeA = lab("t1");
const coordinator = { subject: "coord@machine-1" };
const workerA = { subject: "worker-a@machine-1" };
const workerB = { subject: "worker-b@machine-2" };
const outsider = { subject: "worker@other-project" };
const evaluator = { subject: "evaluator@lab" };
let now = 1_000_000;
const tick = (ms) => (now += ms);
const code = (pattern) => (error) => error instanceof StateError && pattern.test(error.code);

await mutate((tx) => grantScope(tx, { subject: coordinator.subject, scope: scopeA, roles: ["coordinator", "worker"], now }));
await mutate((tx) => grantScope(tx, { subject: workerA.subject, scope: scopeA, roles: ["worker"], now }));
await mutate((tx) => grantScope(tx, { subject: workerB.subject, scope: scopeA, roles: ["worker"], now }));
await mutate((tx) => grantScope(tx, { subject: outsider.subject, scope: lab("t2"), roles: ["coordinator", "worker"], now }));
await mutate((tx) => grantScope(tx, { subject: evaluator.subject, scope: { ...scopeA, audience: "evaluator" }, roles: ["coordinator"], now }));

// Scope comes from grants, not from what the caller claims.
await assert.rejects(() => mutate((tx) => createTask(tx, workerA, { scope: scopeA, title: "x", idempotencyKey: "k0", now })), code(/forbidden/));
await assert.rejects(() => mutate((tx) => createTask(tx, {}, { scope: scopeA, title: "x", idempotencyKey: "k0", now })), code(/unauthenticated/));
assert.throws(() => scopeKey({ projectId: "p", lab: { campaign: "c" } }), code(/invalid-scope/));

const created = await mutate((tx) => createTask(tx, coordinator, { scope: scopeA, title: "hero section", acceptance: ["lighthouse >= 90"], sourceIdentity: { tree: "a".repeat(40) }, idempotencyKey: "create-1", now }));
const { taskId } = created;

// Idempotent replay is stable; a mismatched payload under the same key is rejected.
assert.deepEqual(await mutate((tx) => createTask(tx, coordinator, { scope: scopeA, title: "hero section", acceptance: ["lighthouse >= 90"], sourceIdentity: { tree: "a".repeat(40) }, idempotencyKey: "create-1", now })), created);
await assert.rejects(() => mutate((tx) => createTask(tx, coordinator, { scope: scopeA, title: "different", idempotencyKey: "create-1", now })), code(/idempotency-mismatch/));

// Cross-trial, cross-project and participant/evaluator reads are denied, including by guessed id.
await assert.rejects(() => mutate((tx) => getTask(tx, outsider, taskId)), code(/forbidden/));
await assert.rejects(() => mutate((tx) => getTask(tx, evaluator, taskId)), code(/forbidden/));
await assert.rejects(() => mutate((tx) => requireScope(tx, workerA, { ...scopeA, audience: "evaluator" }, null)), code(/forbidden/));
assert.equal((await mutate((tx) => getTask(tx, workerA, taskId))).title, "hero section");

// Concurrent claims: exactly one accepting owner; the loser sees a stale revision.
const claims = await Promise.allSettled([
  mutate((tx) => claimTask(tx, workerA, { taskId, expectedRevision: 1, sessionId: "sa", leaseMs: 60_000, idempotencyKey: "claim-a", now })),
  mutate((tx) => claimTask(tx, workerB, { taskId, expectedRevision: 1, sessionId: "sb", leaseMs: 60_000, idempotencyKey: "claim-b", now })),
]);
assert.equal(claims.filter((claim) => claim.status === "fulfilled").length, 1);
assert.ok(code(/stale-revision/)(claims.find((claim) => claim.status === "rejected").reason));
const first = claims.find((claim) => claim.status === "fulfilled").value;
assert.equal(first.generation, 1);
await assert.rejects(() => mutate((tx) => claimTask(tx, workerB, { taskId, expectedRevision: first.revision, sessionId: "sb", leaseMs: 60_000, idempotencyKey: "claim-b2", now })), code(/claimed/));

// Enter work before it leaves the DB boundary; a crash here leaves entered-unknown.
await mutate((tx) => markEntered(tx, workerA, { attemptId: first.attemptId, generation: 1, effect: { kind: "do-chat", requestId: "r1" }, idempotencyKey: "enter-1", now }));
await assert.rejects(() => mutate((tx) => markEntered(tx, workerB, { attemptId: first.attemptId, generation: 1, effect: {}, idempotencyKey: "enter-x", now })), code(/forbidden/));
await mutate((tx) => heartbeat(tx, workerA, { attemptId: first.attemptId, generation: 1, extendMs: 30_000, now: tick(10_000) }));

// Lease lapses: the dispatched attempt becomes uncertain, not failed or silently lost.
tick(60_000);
const expired = await mutate((tx) => expireLeases(tx, { taskIds: [taskId], now }));
assert.deepEqual(expired.map((item) => item.state), ["uncertain"]);
await assert.rejects(() => mutate((tx) => heartbeat(tx, workerA, { attemptId: first.attemptId, generation: 1, extendMs: 30_000, now })), code(/fenced/));

// Successor claims with a higher generation; the old worker cannot finalize or release it.
const task = await mutate((tx) => getTask(tx, workerB, taskId));
const second = await mutate((tx) => claimTask(tx, workerB, { taskId, expectedRevision: task.revision, sessionId: "sb", leaseMs: 60_000, idempotencyKey: "claim-b3", now }));
assert.equal(second.generation, 2);
const late = await mutate((tx) => finalizeAttempt(tx, workerA, { attemptId: first.attemptId, generation: 1, outcome: "succeeded", result: { patch: "late" }, idempotencyKey: "fin-a", now }));
assert.equal(late.accepted, false, "late result is quarantined, not applied");
assert.ok(late.quarantineId);
await assert.rejects(() => mutate((tx) => releaseAttempt(tx, workerA, { attemptId: first.attemptId, generation: 1, now })), code(/fenced/));
await assert.rejects(() => mutate((tx) => finalizeAttempt(tx, workerA, { attemptId: second.attemptId, generation: 2, outcome: "succeeded", result: {}, idempotencyKey: "fin-steal", now })), code(/forbidden/));
assert.equal((await mutate((tx) => getTask(tx, workerB, taskId))).ownerAttemptId, second.attemptId);

// A crash inside a mutation rolls back entirely; the retry with the same key succeeds once.
await mutate((tx) => markEntered(tx, workerB, { attemptId: second.attemptId, generation: 2, effect: { kind: "opencode-run" }, idempotencyKey: "enter-2", now }));
await assert.rejects(() =>
  mutate(async (tx) => {
    await finalizeAttempt(tx, workerB, { attemptId: second.attemptId, generation: 2, outcome: "succeeded", result: { patchSha: "b".repeat(64) }, nextAction: "review", idempotencyKey: "fin-b", now });
    throw new Error("simulated crash before commit");
  }),
);
assert.equal((await mutate((tx) => tx.get(second.attemptId))).state, "entered-unknown", "rolled back to the recoverable state");
const finalized = await mutate((tx) => finalizeAttempt(tx, workerB, { attemptId: second.attemptId, generation: 2, outcome: "succeeded", result: { patchSha: "b".repeat(64) }, nextAction: "review", idempotencyKey: "fin-b", now }));
assert.deepEqual(finalized, { accepted: true, revision: finalized.revision, state: "awaiting-review" });
// Lost response: replaying the committed request returns the same answer.
assert.deepEqual(await mutate((tx) => finalizeAttempt(tx, workerB, { attemptId: second.attemptId, generation: 2, outcome: "succeeded", result: { patchSha: "b".repeat(64) }, nextAction: "review", idempotencyKey: "fin-b", now })), finalized);
await assert.rejects(() => mutate((tx) => finalizeAttempt(tx, workerB, { attemptId: second.attemptId, generation: 2, outcome: "failed", result: {}, idempotencyKey: "fin-b", now })), code(/idempotency-mismatch/));

// Unentered attempts that lapse are abandoned (nothing ran).
const other = await mutate((tx) => createTask(tx, coordinator, { scope: scopeA, title: "footer", idempotencyKey: "create-2", now }));
const reserved = await mutate((tx) => claimTask(tx, workerA, { taskId: other.taskId, expectedRevision: 1, sessionId: "sa2", leaseMs: 1_000, idempotencyKey: "claim-o", now }));
tick(5_000);
assert.deepEqual((await mutate((tx) => expireLeases(tx, { taskIds: [other.taskId], now }))).map((item) => item.state), ["abandoned"]);
await assert.rejects(() => mutate((tx) => markEntered(tx, workerA, { attemptId: reserved.attemptId, generation: 1, effect: {}, idempotencyKey: "enter-o", now })), code(/fenced/));
await assert.rejects(() => mutate((tx) => claimTask(tx, workerA, { taskId: other.taskId, expectedRevision: 99, sessionId: "s", leaseMs: 0, idempotencyKey: "claim-bad", now })), code(/stale-revision/));

// Artifacts are bounded and credential-free; decisions, reviews and reservations are scoped.
await assert.rejects(() => mutate((tx) => recordArtifact(tx, workerB, { taskId, kind: "log", sha256: "c".repeat(64), bytes: 10, inline: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz", now })), code(/credential-detected/));
await assert.rejects(() => mutate((tx) => recordArtifact(tx, workerB, { taskId, kind: "log", sha256: "c".repeat(64), bytes: 10, inline: "x".repeat(MAX_INLINE_ARTIFACT_BYTES + 1), now })), code(/too-large/));
await assert.rejects(() => mutate((tx) => recordArtifact(tx, workerB, { taskId, kind: "log", sha256: "c".repeat(64), bytes: 10, uri: "https://example.com/x", now })), code(/invalid-request/));
await assert.rejects(() => mutate((tx) => recordArtifact(tx, outsider, { taskId, kind: "log", sha256: "c".repeat(64), bytes: 10, inline: "ok", now })), code(/forbidden/));
await mutate((tx) => recordArtifact(tx, workerB, { taskId, kind: "check-output", sha256: "d".repeat(64), bytes: 12, inline: "3 tests pass", now }));
await mutate((tx) => recordDecision(tx, coordinator, { taskId, decision: "use CSS grid", rationale: "accepted brief", now }));
await assert.rejects(() => mutate((tx) => recordDecision(tx, workerB, { taskId, decision: "x", rationale: "y", now })), code(/forbidden/));
await mutate((tx) => recordReview(tx, coordinator, { taskId, candidateId: "cand-1", receiptHash: "e".repeat(64), status: "no-findings", reviewerFamilies: ["moonshot-kimi"], findingsCount: 0, now }));
await assert.rejects(() => mutate((tx) => recordReview(tx, coordinator, { taskId, candidateId: "cand-1", receiptHash: "forged", status: "no-findings", reviewerFamilies: [], findingsCount: 0, now })), code(/invalid-request/));
await mutate((tx) => reserve(tx, coordinator, { taskId, kind: "reviewer-family", value: "moonshot-kimi", now }));
assert.deepEqual(await mutate((tx) => reserve(tx, coordinator, { taskId, kind: "reviewer-family", value: "deepseek", now })), { kind: "reviewer-family", value: "deepseek" });
const events = await mutate((tx) => taskEvents(tx, workerA, taskId));
assert.ok(["task-created", "claimed", "entered", "lease-expired", "quarantined", "finalized", "decision"].every((kind) => events.some((event) => event.kind === kind)));
await assert.rejects(() => mutate((tx) => taskEvents(tx, outsider, taskId)), code(/forbidden/));

// Export/restore keeps scope and history but manufactures no authority.
const bundle = await mutate((tx) => exportTask(tx, coordinator, taskId));
assert.equal(bundle.records.attempts.length, 2);
await assert.rejects(() => mutate((tx) => restoreTask(tx, outsider, bundle, { now })), code(/forbidden/));
const tampered = structuredClone(bundle);
tampered.records.events[0].scopeKey = scopeKey(lab("t2"));
await assert.rejects(() => mutate((tx) => restoreTask(tx, coordinator, tampered, { now })), code(/forbidden/));
const restored = await mutate((tx) => restoreTask(tx, coordinator, bundle, { now }));
const restoredTask = await mutate((tx) => getTask(tx, coordinator, restored.taskId));
assert.equal(restoredTask.ownerAttemptId, null);
assert.equal(restoredTask.scopeKey, scopeKey(scopeA));
const restoredBundle = await mutate((tx) => exportTask(tx, coordinator, restored.taskId));
assert.ok(restoredBundle.records.attempts.every((attempt) => attempt.state === "restored" && attempt.leaseExpiresAt === 0));
assert.equal(restoredBundle.records.quarantine.length, 1, "quarantined evidence survives restore");
const restoredAttempt = restoredBundle.records.attempts.find((attempt) => attempt.previousState === "succeeded");
await assert.rejects(() => mutate((tx) => finalizeAttempt(tx, workerB, { attemptId: restoredAttempt._id, generation: 2, outcome: "succeeded", result: {}, idempotencyKey: "fin-restored", now })).then((result) => {
  if (!result.accepted) throw new StateError("fenced", "not accepted");
}), code(/fenced/));
await assert.rejects(() => mutate((tx) => restoreTask(tx, coordinator, { ...bundle, schemaVersion: 99 }, { now })), code(/incompatible/));

// Environment and protocol are explicit; the runtime client refuses mismatches.
const info = serverInfo("lab-local");
assert.deepEqual(checkCompatibility(info), { ok: true, code: "compatible" });
assert.equal(checkCompatibility({ ...info, supportedClientProtocols: { min: 2, max: 2 } }).code, "client-too-old");
assert.equal(info.environment, "lab-local");
assert.equal(serverInfo(undefined).environment, "unset");
assert.equal(API_VERSION, 1);
assert.equal(SCHEMA_VERSION, 1);
assert.deepEqual(SUPPORTED_CLIENT_PROTOCOLS, { min: 1, max: 1 });
assert.ok(TASK_STATES.includes("awaiting-review") && ATTEMPT_STATES.includes("entered-unknown"));

console.log("shared state fixtures passed (in-memory adapter; not deployment evidence)");
