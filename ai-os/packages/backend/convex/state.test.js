// Exercises the real Convex function wrappers and schema through convex-test.
// This is an in-process Convex runtime mock, not a deployed backend.
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import schema from "./schema.js";

const modules = import.meta.glob(["./**/*.js", "!./**/*.test.js"]);
const scopeA = { projectId: "lab-backend", lab: { campaign: "c1", arm: "B", trial: "t1" }, audience: "participant" };
const scopeB = { ...scopeA, lab: { ...scopeA.lab, trial: "t2" } };
const token = (subject) => `https://issuer.example|${subject}`;

async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation("state:grantScope", { subject: token("coord"), scope: scopeA, roles: ["coordinator", "worker"] });
  await t.mutation("state:grantScope", { subject: token("wa"), scope: scopeA, roles: ["worker"] });
  await t.mutation("state:grantScope", { subject: token("wb"), scope: scopeA, roles: ["worker"] });
  await t.mutation("state:grantScope", { subject: token("other"), scope: scopeB, roles: ["coordinator", "worker"] });
  const as = (subject) => t.withIdentity({ subject, issuer: "https://issuer.example", tokenIdentifier: token(subject) });
  return { t, coord: as("coord"), wa: as("wa"), wb: as("wb"), other: as("other") };
}

describe("shared state on the Convex runtime mock", () => {
  test("server info reports the contract", async () => {
    const { t } = await setup();
    const info = await t.query("state:serverInfo", {});
    expect(info).toMatchObject({ apiVersion: 1, schemaVersion: 1, supportedClientProtocols: { min: 1, max: 1 } });
  });

  test("unauthenticated and out-of-scope callers are refused", async () => {
    const { t, coord, other } = await setup();
    await expect(t.mutation("state:createTask", { scope: scopeA, title: "x", idempotencyKey: "k" })).rejects.toThrow(/unauthenticated/);
    const { taskId } = await coord.mutation("state:createTask", { scope: scopeA, title: "api", idempotencyKey: "k1" });
    await expect(other.query("state:getTask", { taskId })).rejects.toThrow(/forbidden/);
    await expect(other.mutation("state:createTask", { scope: scopeA, title: "x", idempotencyKey: "k2" })).rejects.toThrow(/forbidden/);
  });

  test("claims need assignment, lapsed entered work needs reconciliation, late results are quarantined", async () => {
    const { coord, wa, wb } = await setup();
    const { taskId } = await coord.mutation("state:createTask", { scope: scopeA, title: "api", idempotencyKey: "k1" });
    await expect(wa.mutation("state:claimTask", { taskId, expectedRevision: 1, sessionId: "sa", leaseMs: 50, idempotencyKey: "c0" })).rejects.toThrow(/forbidden/);
    const assigned = await coord.mutation("state:assignTask", { taskId, subject: token("wa"), sessionId: "sa" });
    await expect(wb.mutation("state:claimTask", { taskId, expectedRevision: assigned.revision, sessionId: "sa", leaseMs: 60000, idempotencyKey: "c2" })).rejects.toThrow(/forbidden/);
    const first = await wa.mutation("state:claimTask", { taskId, expectedRevision: assigned.revision, sessionId: "sa", leaseMs: 50, idempotencyKey: "c1" });
    await wa.mutation("state:markEntered", { attemptId: first.attemptId, generation: 1, effect: { kind: "do-chat" }, idempotencyKey: "e1" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const blocked = await wa.mutation("state:claimTask", { taskId, expectedRevision: first.revision, sessionId: "sa", leaseMs: 60000, idempotencyKey: "c1b" });
    expect(blocked.blocked).toBe("needs-reconciliation");
    await coord.mutation("state:reconcileAttempt", { attemptId: first.attemptId, observed: "not-run", evidence: "provider log: no completion", idempotencyKey: "r1" });
    const reassigned = await coord.mutation("state:assignTask", { taskId, subject: token("wb"), sessionId: "sb" });
    const second = await wb.mutation("state:claimTask", { taskId, expectedRevision: reassigned.revision, sessionId: "sb", leaseMs: 60000, idempotencyKey: "c3" });
    expect(second.generation).toBe(2);
    const late = await wa.mutation("state:finalizeAttempt", { attemptId: first.attemptId, generation: 1, outcome: "succeeded", result: {}, idempotencyKey: "f1" });
    expect(late.accepted).toBe(false);
    const args = { attemptId: second.attemptId, generation: 2, outcome: "succeeded", result: { patchSha: "b".repeat(64) }, idempotencyKey: "f2" };
    const done = await wb.mutation("state:finalizeAttempt", args);
    expect(done.accepted).toBe(true);
    expect(await wb.mutation("state:finalizeAttempt", args)).toEqual(done);
    await expect(wb.mutation("state:finalizeAttempt", { ...args, outcome: "failed" })).rejects.toThrow(/idempotency-mismatch/);
    const events = await wa.query("state:taskEvents", { taskId });
    expect(events.map((event) => event.kind)).toEqual(expect.arrayContaining(["assigned", "claimed", "entered", "needs-reconciliation", "reconciled", "quarantined", "finalized"]));
    const lateArtifact = await wa.mutation("state:recordArtifact", { taskId, attemptId: first.attemptId, generation: 1, kind: "log", sha256: "d".repeat(64), bytes: 1, inline: "late" });
    expect(lateArtifact.accepted).toBe(false);
  });

  test("export and restore keep history without authority", async () => {
    const { coord, wa, other } = await setup();
    const { taskId } = await coord.mutation("state:createTask", { scope: scopeA, title: "api", idempotencyKey: "k1" });
    const assigned = await coord.mutation("state:assignTask", { taskId, subject: token("wa"), sessionId: "sa" });
    await wa.mutation("state:claimTask", { taskId, expectedRevision: assigned.revision, sessionId: "sa", leaseMs: 60000, idempotencyKey: "c1" });
    const bundle = await coord.query("state:exportTask", { taskId });
    bundle.task.state = "done";
    await expect(other.mutation("state:restoreTask", { bundle })).rejects.toThrow(/forbidden/);
    const { taskId: restored } = await coord.mutation("state:restoreTask", { bundle });
    const task = await coord.query("state:getTask", { taskId: restored });
    expect(task.ownerAttemptId).toBeNull();
    expect(task.state).toBe("restored");
    const again = await coord.query("state:exportTask", { taskId: restored });
    expect(again.records.attempts.every((attempt) => attempt.state === "restored")).toBe(true);
  });

  test("scope-key migration pages through a table with a continuation cursor", async () => {
    const { t, coord } = await setup();
    await coord.mutation("state:createTask", { scope: scopeA, title: "api", idempotencyKey: "k1" });
    let cursor = null;
    let pages = 0;
    for (;;) {
      const result = await t.mutation("state:migrateScopeKeys", { table: "grants", cursor, limit: 2 });
      pages += 1;
      if (result.done) break;
      cursor = result.nextCursor;
    }
    expect(pages).toBeGreaterThanOrEqual(2);
  });

  test("lessons: local capture, scoped retrieval and owner-approved promotion", async () => {
    const { t, coord, other } = await setup();
    await t.mutation("state:grantScope", { subject: token("owner"), scope: { projectId: "__ai-os-owner__" }, roles: ["owner"] });
    const owner = t.withIdentity({ subject: "owner", issuer: "https://issuer.example", tokenIdentifier: token("owner") });
    const evidence = { sources: [{ path: "src/a.ts", fileHash: "f".repeat(64), quote: "retry" }], checks: [{ command: "npm test", exitCode: 0, tests: 3, headTree: "e".repeat(40) }], groundedTree: "e".repeat(40) };
    const ungrounded = await coord.mutation("state:captureLesson", { scope: scopeA, identity: "lesson-ungrounded", status: "verified", content: { guidance: "x" }, evidence: { checks: [] }, applicability: { paths: ["src/b.ts"] }, evidenceAt: 1, idempotencyKey: "l0" });
    expect(ungrounded.status).toBe("unverified");
    const captured = await coord.mutation("state:captureLesson", { scope: scopeA, identity: "lesson-slug-rule", status: "verified", content: { guidance: "retry slugs" }, evidence, applicability: { paths: ["src/a.ts"] }, evidenceAt: 1, idempotencyKey: "l1" });
    expect(captured.outcome).toBe("created");
    expect((await coord.query("state:lessonsFor", { scope: scopeA })).length).toBe(1);
    expect(await other.query("state:lessonsFor", { scope: scopeB })).toEqual([]);
    const [lesson] = await coord.query("state:lessonsFor", { scope: scopeA });
    const promotionId = await coord.mutation("state:proposePromotion", { lessonId: captured.lessonId, destinations: [scopeB] });
    await expect(coord.mutation("state:approvePromotion", { promotionId, contentHash: lesson.contentHash, version: lesson.version, destinations: [scopeB] })).rejects.toThrow(/forbidden/);
    await owner.mutation("state:approvePromotion", { promotionId, contentHash: lesson.contentHash, version: lesson.version, destinations: [scopeB] });
    expect((await other.query("state:lessonsFor", { scope: scopeB })).length).toBe(1);
  });

  test("artifacts reject credentials", async () => {
    const { coord } = await setup();
    const { taskId } = await coord.mutation("state:createTask", { scope: scopeA, title: "api", idempotencyKey: "k1" });
    await expect(
      coord.mutation("state:recordArtifact", { taskId, kind: "log", sha256: "c".repeat(64), bytes: 5, inline: "sk-abcdefghijklmnop" }),
    ).rejects.toThrow(/credential-detected/);
    await expect(
      coord.mutation("state:recordArtifact", { taskId, kind: "log", sha256: "c".repeat(64), bytes: 5, uri: "s3://bucket/sk-abcdefghijklmnop" }),
    ).rejects.toThrow(/invalid-request/);
  });
});
