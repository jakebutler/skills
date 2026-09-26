import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildCheckpoint,
  createSession,
  DispatchDenied,
  DRAIN_ALLOWED_STEPS,
  DRAIN_FORBIDDEN_STEPS,
  persistCheckpoint,
  probeDetachedSurvival,
  resumePlan,
  SESSION_STATES,
} from "../../packages/runtime/src/index.mjs";
import { dispatchFixture, makeRoute } from "../fixtures/dispatch-fixture.mjs";

const glm = makeRoute("glm-5.3");

// Two permits on one task: A is launched (running), B is reserved but not launched.
function scenario({ survivesParent }) {
  const fixture = dispatchFixture();
  const { dispatcher, request, clock } = fixture;
  const session = createSession({ dispatcher, supervisor: { kind: survivesParent ? "detached-fixture" : "in-process", survivesParent }, now: () => clock.now });
  const a = dispatcher.permit(request(glm));
  const b = dispatcher.permit(request(glm));
  let cancelDelivered = 0;
  session.register({ attemptId: "A", permitId: a.id, routeId: glm.id, deadline: clock.now + 60_000, leaseExpiresAt: clock.now + 10_000, continuation: { authorizedAt: clock.now, maxExtensionMs: 5_000 }, cancel: async () => ++cancelDelivered });
  session.register({ attemptId: "B", permitId: b.id, routeId: glm.id, deadline: clock.now + 60_000, leaseExpiresAt: clock.now + 10_000 });
  assert.deepEqual(session.start("A"), { ok: true });
  return { ...fixture, session, a, b, cancelCount: () => cancelDelivered };
}

assert.deepEqual([...SESSION_STATES], ["active", "draining", "paused", "cancelled"]);
assert.ok(DRAIN_FORBIDDEN_STEPS.every((step) => !DRAIN_ALLOWED_STEPS.includes(step)));

// Close: admitted attempt finishes in-envelope; nothing new starts.
{
  const { session, dispatcher, request, clock } = scenario({ survivesParent: true });
  const creditsBefore = dispatcher.usage().credits;
  const closed = session.close();
  assert.equal(closed.state, "draining");
  assert.deepEqual(closed.admitted, ["A"]);
  assert.equal(dispatcher.usage().credits, creditsBefore - 0.5, "claimed-but-unlaunched B is released");
  assert.equal(session.start("B").ok, false);
  assert.throws(() => session.register({ attemptId: "C", permitId: "x", routeId: glm.id, deadline: 0, leaseExpiresAt: 0 }), /no new attempts/);
  assert.throws(() => dispatcher.permit(request(glm)), (error) => error instanceof DispatchDenied && error.code === "closed");
  for (const kind of ["tool", "edit", "check", "checkpoint", "finish-review"]) assert.deepEqual(session.authorizeStep("A", { kind }), { ok: true }, kind);
  assert.deepEqual(session.authorizeStep("A", { kind: "model-call", routeId: glm.id }), { ok: true });
  assert.match(session.authorizeStep("A", { kind: "model-call", routeId: "do:deepseek-v4.1-flash" }).reason, /original route/);
  for (const kind of DRAIN_FORBIDDEN_STEPS) assert.equal(session.authorizeStep("A", { kind }).ok, false, kind);
  assert.equal(session.authorizeStep("A", { kind: "made-up" }).ok, false);
  // Renewal: only under the pre-close rule, capped by the deadline and rule.
  clock.now += 8_000;
  const renewed = session.renewLease("A", clock.now + 60_000);
  assert.equal(renewed.ok, true);
  assert.equal(renewed.leaseExpiresAt, clock.now + 5_000);
  clock.now += 6_000;
  assert.match(session.authorizeStep("A", { kind: "check" }).reason, /lease expired/);
  assert.equal(session.finish("A", { outcome: "success", usage: { tokens: 800, credits: 0.3 } }), "finished-success");
  assert.equal(session.state, "paused", "drain ends when admitted work is done");
}

// Deadline, revocation and missing continuation rule bound the drain.
{
  const { session, clock } = scenario({ survivesParent: true });
  session.close();
  session.attempts();
  clock.now += 61_000;
  assert.match(session.authorizeStep("A", { kind: "edit" }).reason, /deadline/);
  const other = scenario({ survivesParent: true });
  other.session.close();
  other.session.revoke("A");
  assert.match(other.session.authorizeStep("A", { kind: "edit" }).reason, /revoked/);
  assert.equal(other.session.renewLease("A", other.clock.now + 1_000).ok, false);
}
{
  const fixture = dispatchFixture();
  const session = createSession({ dispatcher: fixture.dispatcher, supervisor: { kind: "detached-fixture", survivesParent: true }, now: () => fixture.clock.now });
  const p = fixture.dispatcher.permit(fixture.request(glm));
  session.register({ attemptId: "N", permitId: p.id, routeId: glm.id, deadline: fixture.clock.now + 60_000, leaseExpiresAt: fixture.clock.now + 1_000 });
  session.start("N");
  session.close();
  assert.match(session.renewLease("N", fixture.clock.now + 5_000).reason, /no continuation rule/);
}

// A supervisor that cannot outlive the coordinator reports interruption, not drain.
{
  const { session } = scenario({ survivesParent: false });
  const closed = session.close();
  assert.deepEqual(closed.interrupted, ["A"]);
  assert.deepEqual(closed.admitted, []);
  assert.equal(closed.state, "paused");
  assert.equal(session.authorizeStep("A", { kind: "edit" }).ok, false);
  assert.equal(session.attempts().find((attempt) => attempt.attemptId === "A").status, "interrupted");
}

// Cancel: stop best-effort, preserve unknown outcomes, never finish the assignment.
{
  const { session, dispatcher, cancelCount } = scenario({ survivesParent: true });
  const result = await session.cancel();
  assert.equal(result.state, "cancelled");
  assert.deepEqual(result.requested, [{ attemptId: "A", delivered: true, outcome: "unknown-until-reconciled" }]);
  assert.equal(cancelCount(), 1);
  assert.equal(session.authorizeStep("A", { kind: "check" }).ok, false);
  assert.equal(session.finish("A", { outcome: "uncertain" }), "finished-uncertain");
  assert.ok(dispatcher.usage().credits > 0, "cancelled in-flight spend stays charged until reconciled");
}

// Active sessions also enforce deadline and lease; renewal cannot revive an expired lease.
{
  const { session, clock } = scenario({ survivesParent: true });
  clock.now += 10_001;
  assert.match(session.authorizeStep("A", { kind: "edit" }).reason, /lease expired/);
  assert.match(session.renewLease("A", clock.now + 5_000).reason, /already expired/);
  const drained = scenario({ survivesParent: true });
  drained.session.close();
  drained.clock.now += 10_001;
  assert.equal(drained.session.renewLease("A", drained.clock.now + 5_000).ok, false, "the pre-close rule cannot revive an expired lease");
}

// Interrupted and cancelled attempts become reconcilable uncertain permits.
{
  const { session, dispatcher } = scenario({ survivesParent: false });
  session.close();
  assert.equal(dispatcher.permits().find((item) => item.id === session.attempts().find((a) => a.attemptId === "A").permitId).state, "uncertain");
  assert.equal(session.finish("A", { outcome: "success", usage: { tokens: 10, credits: 0.1 } }), "finished-success");
  assert.equal(dispatcher.permits().find((item) => item.state === "reconciled-completed")?.state, "reconciled-completed");
}

// Stalled drains are reaped at the deadline and the session reaches paused.
{
  const { session, dispatcher, clock, cancelCount } = scenario({ survivesParent: true });
  session.close();
  clock.now += 61_000;
  const reaped = session.reap();
  assert.deepEqual(reaped, { reaped: ["A"], state: "paused" });
  assert.equal(cancelCount(), 1, "cancellation is requested before reap returns");
  assert.ok(dispatcher.permits().some((item) => item.state === "uncertain"));
}

// A hanging cancellation cannot keep the drain open; invalid outcomes are rejected.
{
  const fixture = dispatchFixture();
  const session = createSession({ dispatcher: fixture.dispatcher, supervisor: { kind: "detached-fixture", survivesParent: true }, now: () => fixture.clock.now });
  const p = fixture.dispatcher.permit(fixture.request(glm));
  session.register({ attemptId: "H", permitId: p.id, routeId: glm.id, deadline: fixture.clock.now + 1_000, leaseExpiresAt: fixture.clock.now + 1_000, cancel: () => new Promise(() => {}) });
  session.start("H");
  session.close();
  fixture.clock.now += 2_000;
  assert.deepEqual(session.reap(), { reaped: ["H"], state: "paused" });
  assert.throws(() => session.finish("H", { outcome: "typo" }), /unknown outcome/);
  assert.equal(fixture.dispatcher.permits().find((item) => item.id === p.id).state, "uncertain", "an invalid outcome does not clear uncertainty");
}

// A slow synchronous cancel callback cannot hold the drain open: state is final first.
{
  const fixture = dispatchFixture();
  let seenState = null;
  const session = createSession({ dispatcher: fixture.dispatcher, supervisor: { kind: "detached-fixture", survivesParent: true }, now: () => fixture.clock.now });
  const p = fixture.dispatcher.permit(fixture.request(glm));
  session.register({
    attemptId: "S",
    permitId: p.id,
    routeId: glm.id,
    deadline: fixture.clock.now + 1_000,
    leaseExpiresAt: fixture.clock.now + 1_000,
    cancel: () => {
      seenState = session.state;
      const until = Date.now() + 50;
      while (Date.now() < until) {}
    },
  });
  session.start("S");
  session.close();
  fixture.clock.now += 2_000;
  assert.deepEqual(session.reap(), { reaped: ["S"], state: "paused" });
  assert.equal(seenState, "paused", "the drain settled before the callback ran");
}
{
  const fixture = dispatchFixture();
  const session = createSession({ dispatcher: fixture.dispatcher, supervisor: { kind: "detached-fixture", survivesParent: true }, now: () => fixture.clock.now });
  const p = fixture.dispatcher.permit(fixture.request(glm));
  session.register({ attemptId: "C", permitId: p.id, routeId: glm.id, deadline: fixture.clock.now + 1_000, leaseExpiresAt: fixture.clock.now + 1_000, cancel: () => session.cancel() });
  session.start("C");
  session.close();
  fixture.clock.now += 2_000;
  assert.equal(session.reap().state, "cancelled", "the returned state reflects callbacks");
}

// Registration is validated: unique ids, real reserved permits, route from the permit.
{
  const fixture = dispatchFixture();
  const session = createSession({ dispatcher: fixture.dispatcher, now: () => fixture.clock.now });
  const p = fixture.dispatcher.permit(fixture.request(glm));
  assert.throws(() => session.register({ attemptId: "X", permitId: p.id, routeId: "do:deepseek-v4.1-flash", deadline: 1e9, leaseExpiresAt: 1e9 }), /does not match permit route/);
  assert.throws(() => session.register({ attemptId: "X", permitId: "permit-999", routeId: glm.id, deadline: 1e9, leaseExpiresAt: 1e9 }), /not a reserved dispatcher permit/);
  session.register({ attemptId: "X", permitId: p.id, routeId: glm.id, deadline: 1e9, leaseExpiresAt: 1e9 });
  assert.throws(() => session.register({ attemptId: "X", permitId: p.id, routeId: glm.id, deadline: 1e9, leaseExpiresAt: 1e9 }), /already registered/);
  // A permit reserved but never registered is released at close.
  const orphan = fixture.dispatcher.permit(fixture.request(glm));
  const before = fixture.dispatcher.usage().credits;
  session.close();
  assert.equal(fixture.dispatcher.permits().find((item) => item.id === orphan.id).state, "released");
  assert.equal(fixture.dispatcher.usage().credits, before - 1, "both unlaunched reservations are returned");
}

// Checkpoint: reconstructs the task without a transcript; storage failure is visible.
const checkpointFields = {
  taskId: "task-1",
  sessionId: "s1",
  coordinatorEpochs: [{ epoch: 1, host: "codex", observedModel: "gpt-6-sol" }],
  authorFamilies: ["zai-glm"],
  reservedReviewerFamily: "moonshot-kimi",
  source: { baseCommit: "a".repeat(40), headCommit: "b".repeat(40), patchHash: "c".repeat(64) },
  policyIdentity: "policy-v1",
  checks: [{ command: "npm test", exitCode: 0 }],
  usage: { calls: 1, credits: 0.3 },
  reservations: [],
  attempts: [{ attemptId: "A", status: "finished-success" }],
  outstandingProcesses: [],
  uncertainEffects: [{ id: "permit-7", kind: "do-chat" }],
  stopReason: "coordinator closed",
  blockers: ["review pending"],
  nextAction: "run required outside-family review of candidate cand-123",
};
const checkpoint = buildCheckpoint(checkpointFields);
assert.throws(() => buildCheckpoint({ ...checkpointFields, nextAction: " " }), /next action/);
assert.throws(() => buildCheckpoint({ ...checkpointFields, source: { baseCommit: "a" } }), /headCommit/);
assert.throws(() => buildCheckpoint({ ...checkpointFields, checks: [{ command: "npm test" }] }), /exit codes/);
const { taskId: _omit, ...withoutTask } = checkpointFields;
assert.throws(() => buildCheckpoint(withoutTask), /missing taskId/);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-lifecycle-"));
try {
  const stored = await persistCheckpoint(checkpoint, { store: async () => "receipt-1", localDir: temp });
  assert.deepEqual(stored, { stored: true, receipt: "receipt-1" });
  fs.chmodSync(temp, 0o777);
  const failed = await persistCheckpoint(checkpoint, { store: async () => { throw new Error("convex unreachable"); }, localDir: temp });
  assert.equal(fs.statSync(path.dirname(failed.localRecovery)).mode & 0o077, 0, "a private directory even inside a shared one");
  assert.equal(failed.stored, false);
  assert.match(failed.blocker, /storage unavailable/);
  assert.deepEqual(JSON.parse(fs.readFileSync(failed.localRecovery, "utf8")), checkpoint);

  // Resume never auto-dispatches and reconciles drift, policy and uncertain effects first.
  const plan = resumePlan(checkpoint, { currentHeadCommit: "d".repeat(40), currentPolicyIdentity: "policy-v2" });
  assert.equal(plan.autoDispatch, false);
  const text = plan.actions.join("\n");
  for (const pattern of [/explicit resume/, /new coordinator epoch/, /reconcile uncertain effect permit-7/, /source drifted/, /policy changed/, /reviewer eligibility/, /review pending/, /next action: run required/]) assert.match(text, pattern);
  assert.ok(!/explicit resume/.test(resumePlan(checkpoint, { currentHeadCommit: "b".repeat(40), currentPolicyIdentity: "policy-v1", explicitResume: true }).actions.join()));

  // Real processes on this host (labelled separately from fake-clock tests).
  const probe = await probeDetachedSurvival({ workDir: path.join(temp, "probe") });
  assert.equal(probe.evidence, "local-process-probe");
  assert.equal(typeof probe.survivesParent, "boolean");
  console.log(`lifecycle fixtures passed (fake clock); local detached-survival probe: survivesParent=${probe.survivesParent}`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
