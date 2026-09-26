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

  test("claims fence successors, late results are quarantined, replays are stable", async () => {
    const { coord, wa, wb } = await setup();
    const { taskId } = await coord.mutation("state:createTask", { scope: scopeA, title: "api", idempotencyKey: "k1" });
    const first = await wa.mutation("state:claimTask", { taskId, expectedRevision: 1, sessionId: "sa", leaseMs: 50, idempotencyKey: "c1" });
    await expect(wb.mutation("state:claimTask", { taskId, expectedRevision: 1, sessionId: "sb", leaseMs: 60000, idempotencyKey: "c2" })).rejects.toThrow(/stale-revision/);
    await wa.mutation("state:markEntered", { attemptId: first.attemptId, generation: 1, effect: { kind: "do-chat" }, idempotencyKey: "e1" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const task = await wb.query("state:getTask", { taskId });
    const second = await wb.mutation("state:claimTask", { taskId, expectedRevision: task.revision, sessionId: "sb", leaseMs: 60000, idempotencyKey: "c3" });
    expect(second.generation).toBe(2);
    const late = await wa.mutation("state:finalizeAttempt", { attemptId: first.attemptId, generation: 1, outcome: "succeeded", result: {}, idempotencyKey: "f1" });
    expect(late.accepted).toBe(false);
    const args = { attemptId: second.attemptId, generation: 2, outcome: "succeeded", result: { patchSha: "b".repeat(64) }, idempotencyKey: "f2" };
    const done = await wb.mutation("state:finalizeAttempt", args);
    expect(done.accepted).toBe(true);
    expect(await wb.mutation("state:finalizeAttempt", args)).toEqual(done);
    await expect(wb.mutation("state:finalizeAttempt", { ...args, outcome: "failed" })).rejects.toThrow(/idempotency-mismatch/);
    const events = await wa.query("state:taskEvents", { taskId });
    expect(events.map((event) => event.kind)).toEqual(expect.arrayContaining(["claimed", "entered", "quarantined", "finalized"]));
  });

  test("export and restore keep history without authority", async () => {
    const { coord, wa, other } = await setup();
    const { taskId } = await coord.mutation("state:createTask", { scope: scopeA, title: "api", idempotencyKey: "k1" });
    await wa.mutation("state:claimTask", { taskId, expectedRevision: 1, sessionId: "sa", leaseMs: 60000, idempotencyKey: "c1" });
    const bundle = await coord.query("state:exportTask", { taskId });
    await expect(other.mutation("state:restoreTask", { bundle })).rejects.toThrow(/forbidden/);
    const { taskId: restored } = await coord.mutation("state:restoreTask", { bundle });
    const task = await coord.query("state:getTask", { taskId: restored });
    expect(task.ownerAttemptId).toBeNull();
    const again = await coord.query("state:exportTask", { taskId: restored });
    expect(again.records.attempts.every((attempt) => attempt.state === "restored")).toBe(true);
  });

  test("artifacts reject credentials", async () => {
    const { coord } = await setup();
    const { taskId } = await coord.mutation("state:createTask", { scope: scopeA, title: "api", idempotencyKey: "k1" });
    await expect(
      coord.mutation("state:recordArtifact", { taskId, kind: "log", sha256: "c".repeat(64), bytes: 5, inline: "sk-abcdefghijklmnop" }),
    ).rejects.toThrow(/credential-detected/);
  });
});
