import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "../../packages/backend/convex/lib/core.js";
import { OfflineRefusal, openLocalCache, OUTBOX_OPERATION_ROLES, OUTBOX_OPERATIONS, reconstructResume, renderTaskView, verifyTaskView } from "../../packages/runtime/src/index.mjs";
import { createConvexStateAdapter } from "../../packages/runtime/src/index.mjs";
import { startFakeConvex } from "../fixtures/fake-convex-http.mjs";
import { createMemoryDb } from "../fixtures/memory-db.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-continuity-"));
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
const failure = (code) => Object.assign(new Error(code), { code });

try {
  // --- Outbox: ownership never queues; replay is ordered, once, and conflict-aware.
  {
    const cache = openLocalCache(path.join(dir, "outbox.db"), { writer: { subject: "coord@machine-1", role: "coordinator" } });
    assert.deepEqual([...OUTBOX_OPERATIONS], ["finalizeAttempt", "captureLesson"]);
    assert.deepEqual(OUTBOX_OPERATION_ROLES, { finalizeAttempt: "worker", captureLesson: "coordinator" });
    // An outage cannot produce a locally self-authorized worker: claims and entries refuse.
    for (const operation of ["createTask", "assignTask", "claimTask", "markEntered", "reopenForRepair", "recordReview", "recordArtifact"]) {
      assert.throws(() => cache.enqueue(operation, { idempotencyKey: `k-${operation}` }), (error) => error instanceof OfflineRefusal && error.code === "requires-online", operation);
    }
    assert.throws(() => cache.enqueue("finalizeAttempt", { attemptId: "a" }), /worker writer principal/);
    assert.deepEqual(cache.enqueue("captureLesson", { identity: "lesson-x", idempotencyKey: "l1" }), { queued: true, seq: 1 });
    assert.deepEqual(cache.enqueue("captureLesson", { identity: "lesson-x", idempotencyKey: "l1" }), { queued: false, seq: 1 });
    assert.throws(() => cache.enqueue("captureLesson", { identity: "other", idempotencyKey: "l1" }), /different content/);
    cache.enqueue("captureLesson", { identity: "lesson-y", idempotencyKey: "l2" });

    const calls = [];
    let mode = "down";
    const asCoordinator = (operation) => ({ subject: "coord@machine-1", role: "coordinator", invoke: client[operation] });
    const client = {
      principalFor: asCoordinator,
      captureLesson: async (args) => {
        calls.push(args.idempotencyKey);
        if (mode === "down") throw failure("unavailable");
        if (mode === "conflict" && args.identity === "lesson-x") throw failure("stale-revision");
        return { accepted: true };
      },
    };
    // Still down: nothing is accepted and nothing later is replayed ahead of the first item.
    assert.deepEqual(await cache.replay(client), { accepted: 0, quarantined: 0, wrongRoleQuarantined: 0, conflicts: [], pending: 2 });
    assert.deepEqual(calls, ["l1"]);
    // A conflict stops replay and exposes it; later items wait.
    mode = "conflict";
    const conflicted = await cache.replay(client);
    assert.equal(conflicted.accepted, 0);
    assert.deepEqual(conflicted.conflicts, [{ seq: 1, operation: "captureLesson", code: "stale-revision" }]);
    assert.equal(conflicted.pending, 1);
    // Unresolved conflicts keep blocking replay.
    const before = calls.length;
    assert.equal((await cache.replay(client)).conflicts.length, 1);
    assert.equal(calls.length, before, "nothing is sent while a conflict is open");
    const offlineWithConflict = { principalFor: async () => { throw failure("unavailable"); }, captureLesson: async () => assert.fail("offline identity must not send") };
    assert.deepEqual(await cache.replay(offlineWithConflict), { accepted: 0, quarantined: 0, wrongRoleQuarantined: 0, conflicts: [{ seq: 1, operation: "captureLesson", code: "stale-revision" }], pending: 1 });
    assert.throws(() => cache.resolveConflict(2, "drop"), /not in conflict/);
    assert.throws(() => cache.resolveConflict(1, "ignore"), /drop or retry/);
    cache.resolveConflict(1, "drop");
    mode = "up";
    assert.deepEqual(await cache.replay(client), { accepted: 1, quarantined: 0, wrongRoleQuarantined: 0, conflicts: [], pending: 0 });
    assert.deepEqual(cache.outbox().map((item) => item.state), ["dropped", "accepted"]);
    assert.equal(cache.outbox().length, 2);
    // A handle for another principal on the same host never sends this worker's writes.
    const other = openLocalCache(path.join(dir, "outbox.db"), { writer: { subject: "other@machine-1", role: "coordinator" } });
    assert.deepEqual(await other.replay(client), { accepted: 0, quarantined: 0, wrongRoleQuarantined: 0, conflicts: [], pending: 0 });
    assert.throws(() => other.enqueue("captureLesson", { identity: "lesson-x", idempotencyKey: "l1" }), /different content/, "an idempotency key cannot be taken over by another principal");
    assert.throws(() => other.resolveConflict(1, "retry"), /not in conflict/);
    other.close();
    assert.throws(() => openLocalCache(path.join(dir, "anon.db")).enqueue("captureLesson", { idempotencyKey: "a" }), /writer principal/);
    // A client that cannot perform a queued operation replays nothing.
    cache.enqueue("captureLesson", { identity: "lesson-z", idempotencyKey: "l3" });
    await assert.rejects(cache.replay({ principalFor: asCoordinator, finalizeAttempt: client.finalizeAttempt }), /cannot captureLesson; nothing was replayed/);
    // A client that would send the write as someone else (or will not say) replays nothing.
    await assert.rejects(cache.replay({ ...client, principalFor: (operation) => ({ subject: "worker@machine-1", role: "worker", invoke: client[operation] }) }), /would send captureLesson as worker:worker@machine-1, not coordinator:coord@machine-1/);
    await assert.rejects(cache.replay({ ...client, principalFor: undefined }), /undeclared principal/);
    assert.equal(cache.outbox().at(-1).state, "pending");
    // A queued lesson that lost to newer shared evidence is a conflict, not accepted.
    const staleClient = { principalFor: (operation) => ({ subject: "coord@machine-1", role: "coordinator", invoke: staleClient[operation] }), captureLesson: async () => ({ lessonId: "x", version: 3, status: "verified", outcome: "stale-kept-as-history" }) };
    assert.deepEqual((await cache.replay(staleClient)).conflicts, [{ seq: 3, operation: "captureLesson", code: "stale-kept-as-history" }]);
    cache.resolveConflict(3, "drop");
    // Accepted items are never replayed again.
    const settled = calls.length;
    await cache.replay(client);
    assert.equal(calls.length, settled);
    cache.close();

    // A sender is bound during preflight and reused for every queued item, even if
    // the host's token source changes after the first request starts.
    const bound = openLocalCache(path.join(dir, "bound.db"), { writer: { subject: "coord", role: "coordinator" } });
    bound.enqueue("captureLesson", { idempotencyKey: "bound-1" });
    bound.enqueue("captureLesson", { idempotencyKey: "bound-2" });
    let activeToken = "A";
    const boundCalls = [];
    const boundClient = {
      principalFor: (operation) => {
        const token = activeToken;
        return { subject: "coord", role: "coordinator", invoke: async (args) => {
          boundCalls.push([token, args.idempotencyKey]);
          activeToken = "B";
          return { accepted: true };
        } };
      },
      captureLesson: async () => assert.fail("the bound principal invoke must be used"),
    };
    assert.deepEqual(await bound.replay(boundClient), { accepted: 2, quarantined: 0, wrongRoleQuarantined: 0, conflicts: [], pending: 0 });
    assert.deepEqual(boundCalls, [["A", "bound-1"], ["A", "bound-2"]]);
    bound.close();

    const workerOnly = openLocalCache(path.join(dir, "worker-role.db"), { writer: { subject: "worker@machine-1", role: "worker" } });
    assert.throws(() => workerOnly.enqueue("captureLesson", { idempotencyKey: "wrong-role" }), /requires a coordinator writer principal/);
    workerOnly.close();

    // A cache written before role enforcement cannot let an invalid row block a
    // valid worker finalization: preserve the old payload as quarantine evidence.
    const oldRoleFile = path.join(dir, "old-role.db");
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const oldRoleDb = new DatabaseSync(oldRoleFile);
    oldRoleDb.exec("CREATE TABLE outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT UNIQUE NOT NULL, principal TEXT NOT NULL, operation TEXT NOT NULL, args TEXT NOT NULL, state TEXT NOT NULL, result TEXT, error TEXT, created_at INTEGER NOT NULL);");
    oldRoleDb.prepare("INSERT INTO outbox (idempotency_key, principal, operation, args, state, error, created_at) VALUES (?, ?, ?, ?, 'conflict', 'stale-revision: old cache', 1)").run("old-lesson", "worker:worker@machine-1", "captureLesson", JSON.stringify({ idempotencyKey: "old-lesson" }));
    oldRoleDb.prepare("INSERT INTO outbox (idempotency_key, principal, operation, args, state, error, created_at) VALUES (?, ?, ?, ?, 'quarantined', 'wrong-role: captureLesson requires a coordinator writer principal', 2)").run("old-lesson-7705", "worker:worker@machine-1", "captureLesson", JSON.stringify({ idempotencyKey: "old-lesson-7705" }));
    oldRoleDb.prepare("INSERT INTO outbox (idempotency_key, principal, operation, args, state, error, created_at) VALUES (?, ?, ?, ?, 'quarantined-wrong-role', 'wrong-role: captureLesson requires a coordinator writer principal', 3)").run("old-lesson-b88", "worker:worker@machine-1", "captureLesson", JSON.stringify({ idempotencyKey: "old-lesson-b88" }));
    oldRoleDb.prepare("INSERT INTO outbox (idempotency_key, principal, operation, args, state, created_at) VALUES (?, ?, ?, ?, 'pending', 4)").run("new-finalize", "worker:worker@machine-1", "finalizeAttempt", JSON.stringify({ idempotencyKey: "new-finalize" }));
    oldRoleDb.close();
    const upgradedRoleCache = openLocalCache(oldRoleFile, { writer: { subject: "worker@machine-1", role: "worker" } });
    assert.equal(upgradedRoleCache.outbox()[0].state, "quarantined-wrong-role");
    assert.deepEqual(upgradedRoleCache.wrongRoleQuarantined()[0].args, { idempotencyKey: "old-lesson" });
    assert.equal(upgradedRoleCache.wrongRoleQuarantined().find((item) => item.idempotency_key === "old-lesson-7705").quarantine_origin, "pending");
    assert.equal(upgradedRoleCache.wrongRoleQuarantined().find((item) => item.idempotency_key === "old-lesson-b88").quarantine_origin, "unknown");
    const replayed = [];
    const roleClient = {
      principalFor: (operation) => ({ subject: "worker@machine-1", role: "worker", invoke: roleClient[operation] }),
      finalizeAttempt: async (args) => { replayed.push(args.idempotencyKey); return { accepted: true }; },
    };
    assert.deepEqual(await upgradedRoleCache.replay(roleClient), { accepted: 1, quarantined: 0, wrongRoleQuarantined: 3, conflicts: [], pending: 0 });
    assert.equal(upgradedRoleCache.wrongRoleQuarantined()[0].quarantine_original_error, "stale-revision: old cache");
    assert.deepEqual(replayed, ["new-finalize"]);
    upgradedRoleCache.close();

    const offline = openLocalCache(path.join(dir, "offline-identity.db"), { writer: { subject: "coord", role: "coordinator" } });
    offline.enqueue("captureLesson", { idempotencyKey: "offline-1" });
    assert.deepEqual(await offline.replay({ principalFor: async () => { throw failure("outcome-unknown"); }, captureLesson: async () => assert.fail("offline identity must not send") }), { accepted: 0, quarantined: 0, wrongRoleQuarantined: 0, conflicts: [], pending: 1 });
    offline.close();
  }

  // --- Outbox over the real service core: a lost response replays to exactly one
  // finalization, and a fenced finalization is kept as quarantine, not applied.
  {
    const { mutate, dump } = createMemoryDb();
    const scope = { projectId: "lab-demo", lab: null, audience: "participant" };
    const coordinator = { subject: "coord@machine-1" };
    const worker = { subject: "worker@machine-1" };
    let now = 1_000_000;
    await mutate((tx) => core.grantScope(tx, { subject: coordinator.subject, scope, roles: ["coordinator"], now }));
    await mutate((tx) => core.grantScope(tx, { subject: worker.subject, scope, roles: ["worker"], now }));
    const claimed = async (key) => {
      const { taskId } = await mutate((tx) => core.createTask(tx, coordinator, { scope, title: key, idempotencyKey: `create-${key}`, now }));
      const assigned = await mutate((tx) => core.assignTask(tx, coordinator, { taskId, subject: worker.subject, sessionId: "s1", now }));
      const claim = await mutate((tx) => core.claimTask(tx, worker, { taskId, expectedRevision: assigned.revision, sessionId: "s1", leaseMs: 60_000, idempotencyKey: `claim-${key}`, now }));
      return { taskId, claim };
    };
    const { taskId, claim } = await claimed("lost-response");
    let loseResponse = true;
    const client = {
      principalFor: (operation) => ({ subject: "worker@machine-1", role: "worker", invoke: client[operation] }),
      finalizeAttempt: async (args) => {
        const result = await mutate((tx) => core.finalizeAttempt(tx, worker, { ...args, now }));
        if (loseResponse) {
          loseResponse = false;
          throw failure("outcome-unknown");
        }
        return result;
      },
    };
    const cache = openLocalCache(path.join(dir, "real.db"), { writer: { subject: "worker@machine-1", role: "worker" } });
    cache.enqueue("finalizeAttempt", { attemptId: claim.attemptId, generation: claim.generation, outcome: "succeeded", result: { status: "ok" }, idempotencyKey: "fin-1" });
    assert.equal((await cache.replay(client)).pending, 1, "an unknown outcome stays pending");
    assert.equal((await cache.replay(client)).accepted, 1);
    const finalizations = dump().events.filter((event) => event.taskId === taskId && event.kind === "finalized");
    assert.equal(finalizations.length, 1, "the replayed write was applied once");

    // A finalization replayed after its lease expired is quarantined by the service.
    const late = await claimed("late");
    cache.enqueue("finalizeAttempt", { attemptId: late.claim.attemptId, generation: late.claim.generation, outcome: "succeeded", result: { status: "ok" }, idempotencyKey: "fin-late" });
    now += 10 * 60_000;
    assert.deepEqual(await cache.replay(client), { accepted: 0, quarantined: 1, wrongRoleQuarantined: 0, conflicts: [], pending: 0 });
    assert.equal((await mutate((tx) => core.getTask(tx, coordinator, late.taskId))).state === "succeeded", false);
    cache.close();
  }

  // --- Replay over the actual Convex HTTP adapter (fake service, real core): queued
  // lesson captures and finalizations reach the right principals.
  {
    const scope = { projectId: "lab-demo", lab: null, audience: "participant" };
    const service = await startFakeConvex({ tokens: { c: "coord", w: "worker" }, grants: [{ subject: "coord", scope, roles: ["coordinator"] }, { subject: "worker", scope, roles: ["worker"] }], environment: "lab" });
    try {
      let coordinatorToken = "c";
      const state = await createConvexStateAdapter({ url: service.url, coordinatorToken: () => coordinatorToken, workerToken: () => "w", expectedEnvironment: "lab", allowLoopbackHttp: true, subjects: { coordinator: "coord", worker: "worker" } });
      // A worker cache cannot queue a coordinator-only lesson at all.
      const workerCache = openLocalCache(path.join(dir, "adapter-worker.db"), { writer: { subject: "worker", role: "worker" } });
      assert.throws(() => workerCache.enqueue("captureLesson", { scope, identity: "lesson-wrong-sender", status: "unverified", content: {}, evidence: {}, applicability: { paths: ["a"] }, evidenceAt: 1, idempotencyKey: "cap-wrong" }), /requires a coordinator writer principal/);
      workerCache.close();
      const cache = openLocalCache(path.join(dir, "adapter.db"), { writer: { subject: "coord", role: "coordinator" } });
      cache.enqueue("captureLesson", { scope, identity: "lesson-offline", status: "unverified", content: { guidance: "note" }, evidence: {}, applicability: { paths: ["src/a.ts"] }, evidenceAt: 1, idempotencyKey: "cap-offline" });
      assert.deepEqual(await cache.replay(state), { accepted: 1, quarantined: 0, wrongRoleQuarantined: 0, conflicts: [], pending: 0 });
      assert.deepEqual(await state.lessonsFor({ scope }), [], "an unverified note is stored but not retrieved");
      const sender = await state.principalFor("captureLesson");
      assert.deepEqual({ subject: sender.subject, role: sender.role }, { subject: "coord", role: "coordinator" }, "replay identity comes from the authenticated coordinator token");
      assert.equal(typeof sender.invoke, "function");
      const swapped = openLocalCache(path.join(dir, "adapter-swapped.db"), { writer: { subject: "coord", role: "coordinator" } });
      swapped.enqueue("captureLesson", { scope, identity: "lesson-swapped", status: "unverified", content: {}, evidence: {}, applicability: { paths: ["src/a.ts"] }, evidenceAt: 1, idempotencyKey: "cap-swapped" });
      coordinatorToken = "w";
      await assert.rejects(swapped.replay(state), /identity-mismatch|not coordinator:coord/);
      coordinatorToken = "c";
      assert.deepEqual(await swapped.replay(state), { accepted: 1, quarantined: 0, wrongRoleQuarantined: 0, conflicts: [], pending: 0 });
      swapped.close();
      cache.close();
    } finally {
      await service.close();
    }
  }

  // --- A cache written by the previous schema: reads are dropped, queued writes kept
  // but never replayed as anyone automatically.
  {
    const file = path.join(dir, "legacy.db");
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE reads (key TEXT NOT NULL, scope_key TEXT NOT NULL, value TEXT NOT NULL, source_digest TEXT, fetched_at INTEGER NOT NULL, PRIMARY KEY (key, scope_key)); CREATE TABLE outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT UNIQUE NOT NULL, operation TEXT NOT NULL, args TEXT NOT NULL, state TEXT NOT NULL, result TEXT, error TEXT, created_at INTEGER NOT NULL);");
    old.prepare("INSERT INTO reads VALUES ('k', 's', '1', NULL, 1)").run();
    old.prepare("INSERT INTO outbox (idempotency_key, operation, args, state, created_at) VALUES ('old-1', 'finalizeAttempt', '{}', 'pending', 1)").run();
    old.prepare("INSERT INTO outbox (idempotency_key, operation, args, state, error, created_at) VALUES ('old-2', 'captureLesson', '{}', 'conflict', 'stale-revision: legacy', 2)").run();
    old.close();
    const upgraded = openLocalCache(file, { writer: { subject: "worker@machine-1", role: "worker" } });
    assert.equal(upgraded.legacyPending(), 2);
    assert.equal(upgraded.legacyOutbox().find((item) => item.idempotency_key === "old-2").error, "stale-revision: legacy");
    assert.equal((await upgraded.read("k", "s", null, { principal: { subject: "worker@machine-1", role: "worker" }, online: false })).missing, true);
    assert.deepEqual(await upgraded.replay({ principalFor: () => ({ subject: "worker@machine-1", role: "worker", invoke: async () => assert.fail("legacy rows must not replay") }), finalizeAttempt: async () => assert.fail("legacy rows must not replay") }), { accepted: 0, quarantined: 0, wrongRoleQuarantined: 0, conflicts: [], pending: 0 });
    upgraded.close();
  }

  // --- Read cache: scoped, labelled stale offline, purged on revocation, rebuildable.
  {
    const file = path.join(dir, "reads.db");
    const coord = { subject: "coord@machine-1", role: "coordinator" };
    const workerPrincipal = { subject: "worker@machine-1", role: "worker" };
    let cache = openLocalCache(file);
    const fresh = await cache.read("task:1", "scope-a", async () => ({ title: "A" }), { principal: coord, now: 10, sourceDigest: "d1" });
    assert.deepEqual(fresh, { value: { title: "A" }, stale: false });
    const offline = await cache.read("task:1", "scope-a", async () => { throw failure("unavailable"); }, { principal: coord, now: 20 });
    assert.deepEqual(offline, { value: { title: "A" }, stale: true, fetchedAt: 10, sourceDigest: "d1" });
    assert.deepEqual(await cache.read("task:1", "scope-a", null, { principal: coord, online: false }), offline);
    // Another principal on the same host never sees what the coordinator fetched.
    assert.deepEqual(await cache.read("task:1", "scope-a", null, { principal: workerPrincipal, online: false }), { value: null, stale: true, missing: true });
    await assert.rejects(cache.read("task:1", "scope-a", null, { online: false }), /principal/);
    // Another scope never sees scope-a's cached value.
    assert.deepEqual(await cache.read("task:1", "scope-b", null, { principal: coord, online: false }), { value: null, stale: true, missing: true });
    // Other failures are not masked by the cache.
    await assert.rejects(cache.read("task:1", "scope-a", async () => { throw failure("invalid-request"); }, { principal: coord }), /invalid-request/);
    // Revocation: a forbidden answer purges everything cached for that scope.
    await assert.rejects(cache.read("task:1", "scope-a", async () => { throw failure("forbidden"); }, { principal: coord }), /forbidden/);
    assert.equal((await cache.read("task:1", "scope-a", null, { principal: coord, online: false })).missing, true);
    await cache.read("task:2", "scope-a", async () => 2, { principal: coord });
    cache.purgeScope("scope-a");
    assert.equal((await cache.read("task:2", "scope-a", null, { principal: coord, online: false })).missing, true);
    // Cache loss: the file is disposable and rebuilds from the service.
    cache.close();
    fs.rmSync(file);
    cache = openLocalCache(file);
    assert.equal((await cache.read("task:1", "scope-a", null, { principal: coord, online: false })).missing, true);
    assert.deepEqual(await cache.read("task:1", "scope-a", async () => ({ title: "A" }), { principal: coord }), { value: { title: "A" }, stale: false });
    cache.close();
  }

  // --- Resume from shared records and Git, with drift, missing artifacts and revoked memory.
  {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "t@example.invalid");
    git("config", "user.name", "t");
    fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
    git("add", ".");
    git("commit", "-qm", "one");
    const first = git("rev-parse", "HEAD");

    const { mutate } = createMemoryDb();
    const scope = { projectId: "lab-demo", lab: null, audience: "participant" };
    const coordinator = { subject: "coord@machine-1" };
    const worker = { subject: "worker@machine-1" };
    const now = 2_000_000;
    await mutate((tx) => core.grantScope(tx, { subject: coordinator.subject, scope, roles: ["coordinator"], now }));
    await mutate((tx) => core.grantScope(tx, { subject: worker.subject, scope, roles: ["worker"], now }));
    const { taskId } = await mutate((tx) => core.createTask(tx, coordinator, { scope, title: "Add slugify", acceptance: ["tests pass"], sourceIdentity: { baseCommit: first }, idempotencyKey: "create-resume", now }));
    const assigned = await mutate((tx) => core.assignTask(tx, coordinator, { taskId, subject: worker.subject, sessionId: "s1", now }));
    await mutate((tx) => core.claimTask(tx, worker, { taskId, expectedRevision: assigned.revision, sessionId: "s1", leaseMs: 60_000, idempotencyKey: "claim-resume", now }));
    await mutate((tx) => core.reserve(tx, coordinator, { taskId, kind: "budget", value: { credits: 1.5 }, now }));
    await mutate((tx) => core.recordDecision(tx, coordinator, { taskId, decision: "use-static-site", rationale: "LP-01 deviation", now }));
    const checkpoint = (head) =>
      JSON.stringify({
        authorFamilies: ["openai", "zai-glm"],
        reservedReviewerFamily: "moonshot-kimi",
        reservations: [{ kind: "reviewer-family", value: "moonshot-kimi" }, { kind: "budget", value: { credits: 9 } }],
        source: { baseCommit: first, headCommit: head },
        policyIdentity: "policy-v1",
        checks: [{ command: "npm test", exitCode: 0 }],
        usage: { calls: 2 },
        uncertainEffects: [{ id: "permit-3", role: "review" }],
        lessons: [{ identity: "lesson-slugs", version: 1 }, { identity: "lesson-gone", version: 2 }],
        blockers: [],
        nextAction: "review candidate c1",
      });
    const record = (inline, at) => mutate((tx) => core.recordArtifact(tx, coordinator, { taskId, kind: "checkpoint", sha256: sha(inline), bytes: Buffer.byteLength(inline), inline, now: at }));
    await record(checkpoint("0".repeat(40)), now);
    await record(checkpoint(first), now + 1);
    await mutate((tx) => core.recordArtifact(tx, coordinator, { taskId, kind: "patch", sha256: sha("p"), bytes: 1, uri: "artifact://patch-c1", now }));
    const bundle = await mutate((tx) => core.exportTask(tx, coordinator, taskId));
    const currentLessons = [{ identity: "lesson-slugs", version: 1 }];

    // Same head, all artifacts present: the latest checkpoint wins and nothing drifts.
    const clean = reconstructResume({ bundle, repoRoot: repo, artifactAvailable: () => true, currentLessons: [...currentLessons, { identity: "lesson-gone", version: 2 }] });
    assert.equal(clean.sourceDrift, false);
    // Uncertain effects are explicit blockers until reconciled.
    assert.deepEqual(clean.blockers, ["reconcile uncertain effect permit-3 before any retry"]);
    assert.match(renderTaskView(clean), /## Blockers\n- reconcile uncertain effect permit-3/);
    assert.deepEqual(clean.authorFamilies, ["openai", "zai-glm"]);
    assert.equal(clean.reservedReviewerFamily, "moonshot-kimi");
    assert.deepEqual(clean.reservations, [{ kind: "budget", value: { credits: 1.5 } }, { kind: "reviewer-family", value: "moonshot-kimi" }], "shared reservations win");
    assert.deepEqual(clean.uncertainEffects, [{ id: "permit-3", role: "review" }]);
    assert.deepEqual(clean.decisions.map((item) => item.decision), ["use-static-site"]);
    assert.equal(clean.nextAction, "review candidate c1");
    assert.equal(clean.autoDispatch, false);
    assert.equal(clean.attempts.length, 1);

    // The checkout moved on; the patch artifact is gone; a relied-on lesson was revoked.
    fs.writeFileSync(path.join(repo, "a.txt"), "2\n");
    git("commit", "-qam", "two");
    const drifted = reconstructResume({ bundle, repoRoot: repo, artifactAvailable: () => false, currentLessons });
    assert.equal(drifted.sourceDrift, true);
    assert.ok(drifted.blockers.some((blocker) => /source drifted/.test(blocker)), "drift is a blocker, not only a flag");
    assert.deepEqual(drifted.missingArtifacts, [{ kind: "patch", uri: "artifact://patch-c1", sha256: sha("p") }]);
    assert.ok(drifted.blockers.includes("lesson lesson-gone v2 is no longer current"));
    assert.ok(drifted.blockers.includes("artifact patch artifact://patch-c1 is missing"));

    // A changed policy blocks stale qualification; the same policy does not.
    assert.ok(reconstructResume({ bundle, currentPolicyIdentity: "policy-v2" }).blockers.some((blocker) => /policy changed/.test(blocker)));
    assert.ok(!reconstructResume({ bundle, currentPolicyIdentity: "policy-v1" }).blockers.some((blocker) => /policy changed/.test(blocker)));
    // The live task's next action (after a repair or reconcile) wins over the checkpoint's.
    assert.equal(reconstructResume({ bundle: { ...bundle, task: { ...bundle.task, nextAction: "repair: fix review findings" } } }).nextAction, "repair: fix review findings");
    // A changed reviewer reservation in shared state wins over the checkpoint's family.
    await mutate((tx) => core.reserve(tx, coordinator, { taskId, kind: "reviewer-family", value: "deepseek", now }));
    const rereserved = reconstructResume({ bundle: await mutate((tx) => core.exportTask(tx, coordinator, taskId)) });
    assert.equal(rereserved.reservedReviewerFamily, "deepseek");
    assert.match(renderTaskView(rereserved), /Reserved reviewer family: deepseek/);
    // A checkpoint's own blockers become re-check items once shared state moved past it.
    const blockedCheckpoint = { ...bundle, records: { ...bundle.records, artifacts: bundle.records.artifacts.map((item) => item.kind === "checkpoint" ? { ...item, inline: JSON.stringify({ ...JSON.parse(item.inline), blockers: ["review found 2 issues"], uncertainEffects: [] }) } : item) } };
    const lastCheckpointAt = Math.max(...blockedCheckpoint.records.artifacts.filter((item) => item.kind === "checkpoint").map((item) => item.at));
    const withEvents = (...kinds) => ({ ...blockedCheckpoint, records: { ...blockedCheckpoint.records, events: [...blockedCheckpoint.records.events, ...kinds.map((kind) => ({ kind, at: lastCheckpointAt + 1, ...(kind === "inspection-resolved" ? { data: { decision: "awaiting-review" } } : {}) }))] } });
    // A reopen (or any timestamp bump) does not resolve anything.
    assert.deepEqual(reconstructResume({ bundle: withEvents("reopened-for-repair"), artifactAvailable: () => true }).blockers, ["review found 2 issues"]);
    const moved = reconstructResume({ bundle: withEvents("reopened-for-repair", "finalized"), artifactAvailable: () => true });
    assert.match(renderTaskView(moved), /## Earlier blockers to re-check\n- review found 2 issues/);
    assert.deepEqual(moved.blockers, []);
    assert.deepEqual(moved.checkpointBlockersToRecheck, ["review found 2 issues"]);
    const findingAfterCheckpoint = {
      ...blockedCheckpoint,
      records: {
        ...blockedCheckpoint.records,
        reviews: [...blockedCheckpoint.records.reviews, { candidateId: "cand-1", status: "findings", findingsCount: 1, at: lastCheckpointAt + 2 }],
      },
    };
    assert.deepEqual(reconstructResume({ bundle: findingAfterCheckpoint, artifactAvailable: () => true }).blockers, ["review found 2 issues"], "a later finding does not clear the checkpoint blocker");
    const inspectionResolved = reconstructResume({ bundle: withEvents("inspection-resolved"), artifactAvailable: () => true });
    assert.deepEqual(inspectionResolved.blockers, [], "an inspection resolution after the checkpoint supersedes its blockers");
    const inspectionReopened = reconstructResume({ bundle: { ...blockedCheckpoint, records: { ...blockedCheckpoint.records, events: [...blockedCheckpoint.records.events, { kind: "inspection-resolved", data: { decision: "reopen" }, at: lastCheckpointAt + 1 }] } }, artifactAvailable: () => true });
    assert.deepEqual(inspectionReopened.blockers, ["review found 2 issues"], "reopening inspection does not clear unresolved blockers");
    // Uncertain attempts block, including after a restore that kept them in previousState.
    const uncertainBundle = { ...bundle, records: { ...bundle.records, attempts: [{ _id: "attempts:9", generation: 2, state: "restored", previousState: "entered-unknown" }, { _id: "attempts:10", generation: 3, state: "uncertain" }] } };
    const uncertain = reconstructResume({ bundle: uncertainBundle }).blockers.filter((blocker) => /uncertain attempt/.test(blocker));
    assert.deepEqual(uncertain, ["reconcile uncertain attempt attempts:9 before any retry", "reconcile uncertain attempt attempts:10 before any retry"]);

    // A checkpoint head this checkout never had is surfaced.
    const foreign = { ...bundle, records: { ...bundle.records, artifacts: bundle.records.artifacts.filter((item) => item.kind !== "checkpoint" || JSON.parse(item.inline).source.headCommit !== first) } };
    assert.match(reconstructResume({ bundle: foreign, repoRoot: repo }).blockers.join(), /is missing from this checkout/);

    // Views regenerate deterministically and carry no authority when edited.
    const view = renderTaskView(clean);
    // Regenerated from the same records and checkout (the checkpoint's head again).
    git("checkout", "-q", first);
    assert.equal(renderTaskView(reconstructResume({ bundle, repoRoot: repo, artifactAvailable: () => true, currentLessons: [...currentLessons, { identity: "lesson-gone", version: 2 }] })), view);
    assert.deepEqual(verifyTaskView(view), { generated: true, tampered: false });
    assert.deepEqual(verifyTaskView(view.replace("- State: ", "- State: succeeded ")), { generated: true, tampered: true });
    assert.deepEqual(verifyTaskView("# hand-written status\n"), { generated: false, tampered: true });
    assert.equal(renderTaskView(clean), view, "same records, same bytes");
  }
  console.log("continuity fixtures passed (local cache/outbox, resume, derived views; not a two-machine run)");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
