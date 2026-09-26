import assert from "node:assert/strict";
import { createConvexStateAdapter, SharedStateError, validateConvexUrl } from "../../packages/runtime/src/index.mjs";
import { startFakeConvex } from "../fixtures/fake-convex-http.mjs";

const scope = { projectId: "lab-demo", lab: { campaign: "c", arm: "codex-do", trial: "t1" }, audience: "participant" };
const tokens = { "coord-token": "coordinator@codex", "worker-token": "worker@opencode" };
const grants = [
  { subject: "coordinator@codex", scope, roles: ["coordinator", "worker"] },
  { subject: "worker@opencode", scope, roles: ["worker"] },
];
const code = (pattern) => (error) => error instanceof SharedStateError && pattern.test(error.code);

// Endpoint validation.
assert.equal(validateConvexUrl("https://happy-otter-123.convex.cloud"), "https://happy-otter-123.convex.cloud");
assert.throws(() => validateConvexUrl("http://happy-otter-123.convex.cloud"), code(/invalid-endpoint/));
assert.throws(() => validateConvexUrl("https://evil.example.com"), code(/invalid-endpoint/));

const service = await startFakeConvex({ tokens, grants, environment: "lab" });
try {
  const connect = (extra = {}) =>
    createConvexStateAdapter({ url: service.url, coordinatorToken: () => "coord-token", workerToken: () => "worker-token", expectedEnvironment: "lab", allowLoopbackHttp: true, ...extra });
  await assert.rejects(() => connect({ expectedEnvironment: "production" }), code(/wrong-environment/));
  await assert.rejects(() => createConvexStateAdapter({ url: service.url, coordinatorToken: () => "coord-token", workerToken: () => "worker-token", allowLoopbackHttp: true }), code(/invalid-config/));
  const state = await connect();
  assert.equal(state.serverInfo.apiVersion, 2);
  const coordinatorSender = await state.principalFor("createTask");
  const workerSender = await state.principalFor("claimTask");
  assert.deepEqual({ subject: coordinatorSender.subject, role: coordinatorSender.role }, { subject: "coordinator@codex", role: "coordinator" });
  assert.deepEqual({ subject: workerSender.subject, role: workerSender.role }, { subject: "worker@opencode", role: "worker" });
  assert.equal(typeof coordinatorSender.invoke, "function");
  assert.equal(typeof workerSender.invoke, "function");
  await assert.rejects(() => connect({ subjects: { coordinator: "forged", worker: "worker@opencode" } }), code(/identity-mismatch/));

  // The full task lifecycle over HTTP, with each call made by the right principal.
  const created = await state.createTask({ scope, title: "demo", idempotencyKey: "k1" });
  const assigned = await state.assignTask({ taskId: created.taskId, subject: "worker@opencode", sessionId: "s1" });
  const claim = await state.claimTask({ taskId: created.taskId, expectedRevision: assigned.revision, sessionId: "s1", leaseMs: 60_000, idempotencyKey: "c1" });
  assert.equal(state.currentGeneration(), claim.generation);
  await state.markEntered({ attemptId: claim.attemptId, generation: claim.generation, effect: { kind: "opencode-run" }, idempotencyKey: "e1" });
  const finalized = await state.finalizeAttempt({ attemptId: claim.attemptId, generation: claim.generation, outcome: "succeeded", result: {}, idempotencyKey: "f1" });
  assert.equal(finalized.accepted, true);
  await state.recordReview({ taskId: created.taskId, candidateId: "cand-1", receiptHash: "a".repeat(64), status: "no-findings", reviewerFamilies: ["moonshot-kimi"], findingsCount: 0 });
  assert.equal((await state.getTask(created.taskId)).state, "awaiting-review");
  const subjects = Object.fromEntries(service.requests.filter((request) => request.path).map((request) => [request.path, request.subject]));
  assert.equal(subjects["state:claimTask"], "worker@opencode");
  assert.equal(subjects["state:createTask"], "coordinator@codex");

  // Domain errors keep their codes; an unauthenticated principal is refused.
  await assert.rejects(() => state.claimTask({ taskId: created.taskId, expectedRevision: 1, sessionId: "s1", leaseMs: 1_000, idempotencyKey: "c2" }), code(/stale-revision|invalid-state/));
  const anonymous = await createConvexStateAdapter({ url: service.url, coordinatorToken: () => "unknown-token", workerToken: () => "unknown-token", expectedEnvironment: "lab", allowLoopbackHttp: true });
  await assert.rejects(() => anonymous.createTask({ scope, title: "x", idempotencyKey: "k2" }), code(/unauthenticated/));

  // A lost mutation response is reported as unknown outcome, never as success.
  const lossy = await connect({
    fetchImpl: async (url, init) => {
      if (JSON.parse(init.body).path === "state:markEntered") throw new Error("socket hang up");
      return fetch(url, init);
    },
  });
  await assert.rejects(() => lossy.markEntered({ attemptId: claim.attemptId, generation: claim.generation, effect: {}, idempotencyKey: "e2" }), code(/outcome-unknown/));

  // An incompatible backend is refused before any write.
  const incompatible = (url, init) =>
    JSON.parse(init.body).path === "state:serverInfo"
      ? Promise.resolve(new Response(JSON.stringify({ status: "success", value: { apiVersion: 2, schemaVersion: 2, supportedClientProtocols: { min: 2, max: 2 }, environment: "lab" } })))
      : fetch(url, init);
  await assert.rejects(() => connect({ fetchImpl: incompatible }), code(/client-too-old/));
} finally {
  await service.close();
}

console.log("convex state adapter fixtures passed (fake HTTP API over the real core; not a deployment)");
