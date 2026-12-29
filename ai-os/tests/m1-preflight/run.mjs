import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { catalogFromListing, observeIdentity, qualificationFingerprint, recordQualification, TEST_ENVELOPE_LIMITS } from "../../packages/runtime/src/index.mjs";
import { m1Preflight } from "../../scripts/m1-preflight.mjs";
import { durableTaskReceipt, guidanceForTask, persistQuarantinedPartialArtifact, resolveLiveTaskWallMs, selectLiveTasks, stopAfterUncertainEffects } from "../../scripts/run-m1-live.mjs";
import { startFakeConvex } from "../fixtures/fake-convex-http.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-preflight-"));
const tools = (overrides = {}) => (binary, args) => {
  const key = `${binary} ${args.join(" ")}`;
  const table = {
    "codex --version": { status: 0, output: "codex-cli 0.156.1" },
    "codex login status": { status: 0, output: "Logged in using ChatGPT" },
    "opencode --version": { status: 0, output: "1.18.31" },
    "opencode providers list": { status: 0, output: "●  DigitalOcean api" },
    ...overrides,
  };
  return table[key] ?? null;
};
const scope = { projectId: "lab", lab: null, audience: "participant" };
const service = await startFakeConvex({ tokens: { c: "coord", w: "worker" }, grants: [{ subject: "coord", scope, roles: ["coordinator"] }], environment: "lab" });
try {
  const qualification = { task: "feature", risk: "medium", language: "typescript", runtime: "opencode", prompt: "m1-packet-v1" };
  const [entry, kimi, glmFlash] = catalogFromListing({ data: [{ id: "glm-5.3" }, { id: "kimi-k3" }, { id: "glm-5.3-flash" }] });
  const fp = (role, item) => qualificationFingerprint({ ...qualification, role, modelId: item.modelId });
  const live = (item, role) => recordQualification(item, { fingerprint: fp(role, item), level: "qualified-for-lab", evidence: { kind: "live", ref: "prequal-run-1" }, authorization: { envelopeId: "prequal", maxCalls: 20, maxCredits: 2 } });
  const mock = (item, role) => recordQualification(item, { fingerprint: fp(role, item), level: "mock-verified", evidence: { kind: "mock", ref: "tests" } });
  const write = (name, value) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const envelope = { id: "m1-live", funding: "downstream-do", expiresAt: Date.now() + 3_600_000, limits: TEST_ENVELOPE_LIMITS, cashFallback: false, approvedBy: "owner", approvedAt: "2026-09-27" };
  const baseEnv = {
    AI_OS_CONVEX_URL: service.url,
    AI_OS_CONVEX_ENVIRONMENT: "lab",
    AI_OS_COORDINATOR_TOKEN: "c",
    AI_OS_WORKER_TOKEN: "w",
    AI_OS_CONVEX_ALLOW_LOOPBACK: "1",
    AI_OS_COORDINATOR_MODEL: "gpt-5.6-luna",
    AI_OS_COORDINATOR_EFFORT: "xhigh",
    AI_OS_ENVELOPE: write("envelope.json", envelope),
    AI_OS_ROUTES: write("routes.json", { qualification, author: { catalogEntry: live(entry, "implement") }, reviewers: [{ catalogEntry: live(kimi, "review") }] }),
  };

  const ready = await m1Preflight({ env: baseEnv, run: tools() });
  assert.deepEqual(ready.checks.filter((check) => check.status !== "ok").map((check) => check.name), [], JSON.stringify(ready.checks));
  assert.equal(ready.ready, true);
  const attested = observeIdentity({ host: "codex", hostVersion: "desktop", sessionId: "thread-1", requestedModel: "gpt-5.6-luna", observedModel: "gpt-5.6-luna", provider: "openai", evidenceSource: "owner-attested-chat" });
  assert.equal(attested.verified, true);
  assert.equal(attested.family, "openai");
  assert.equal(attested.evidenceSource, "owner-attested-chat", "owner attestation stays distinct from host-observed identity");
  assert.ok(!JSON.stringify(ready).includes("\"c\"") && !JSON.stringify(ready).includes("dop_"), "no secret values in output");

  const statusOf = (result, name) => result.checks.find((check) => check.name === name).status;
  const nothing = await m1Preflight({ env: {}, run: tools({ "codex login status": { status: 1, output: "Not logged in" }, "opencode providers list": { status: 0, output: "OpenRouter" } }) });
  assert.equal(nothing.ready, false);
  for (const name of ["codex-login", "opencode-do-credential", "convex-url", "convex-tokens", "convex-service", "spend-envelope", "qualified-routes"]) assert.equal(statusOf(nothing, name), "missing", name);

  const unapproved = await m1Preflight({ env: { ...baseEnv, AI_OS_ENVELOPE: write("unapproved.json", { ...envelope, approvedBy: undefined }) }, run: tools() });
  assert.equal(statusOf(unapproved, "spend-envelope"), "failed");
  const mockOnly = await m1Preflight({ env: { ...baseEnv, AI_OS_ROUTES: write("mock-routes.json", { qualification, author: { catalogEntry: mock(entry, "implement") }, reviewers: [{ catalogEntry: live(kimi, "review") }] }) }, run: tools() });
  assert.equal(statusOf(mockOnly, "qualified-routes"), "failed", "mock evidence never counts as live qualification");
  const wrongRole = await m1Preflight({ env: { ...baseEnv, AI_OS_ROUTES: write("wrong-role.json", { qualification, author: { catalogEntry: live(entry, "implement") }, reviewers: [{ catalogEntry: live(kimi, "implement") }] }) }, run: tools() });
  assert.match(wrongRole.checks.find((check) => check.name === "qualified-routes").detail, /role review/);
  const sameFamily = await m1Preflight({ env: { ...baseEnv, AI_OS_ROUTES: write("same-family.json", { qualification, author: { catalogEntry: live(entry, "implement") }, reviewers: [{ catalogEntry: live(glmFlash, "review") }] }) }, run: tools() });
  assert.match(sameFamily.checks.find((check) => check.name === "qualified-routes").detail, /no reviewer outside/);
  for (const value of [null, false, 0, []]) {
    const notEnvelope = await m1Preflight({ env: { ...baseEnv, AI_OS_ENVELOPE: write("not-envelope.json", value) }, run: tools() });
    assert.equal(statusOf(notEnvelope, "spend-envelope"), "failed", JSON.stringify(value));
    assert.equal(notEnvelope.ready, false);
  }
  // A reviewer derived from the author's family is not outside it.
  const [distill] = catalogFromListing({ data: [{ id: "kimi-k3-distill" }] }, { lineage: { "kimi-k3-distill": { derivedFrom: ["zai-glm"] } } });
  const derived = await m1Preflight({ env: { ...baseEnv, AI_OS_ROUTES: write("derived.json", { qualification, author: { catalogEntry: live(entry, "implement") }, reviewers: [{ catalogEntry: live(distill, "review") }] }) }, run: tools() });
  assert.match(derived.checks.find((check) => check.name === "qualified-routes").detail, /no reviewer outside/);
  // The routes file cannot re-label the Codex coordinator to admit an OpenAI reviewer.
  const [gpt] = catalogFromListing({ data: [{ id: "gpt-oss-120b" }] });
  const relabeled = await m1Preflight({ env: { ...baseEnv, AI_OS_ROUTES: write("relabeled.json", { qualification, coordinatorFamily: "anthropic", author: { catalogEntry: live(entry, "implement") }, reviewers: [{ catalogEntry: live(gpt, "review") }] }) }, run: tools() });
  assert.match(relabeled.checks.find((check) => check.name === "qualified-routes").detail, /no reviewer outside/);
  const malformed = await m1Preflight({ env: { ...baseEnv, AI_OS_CONVEX_URL: "not a url", AI_OS_ENVELOPE: write("bad-envelope.json", "{").replace(/$/, ""), AI_OS_ROUTES: (fs.writeFileSync(path.join(dir, "bad-routes.json"), "{"), path.join(dir, "bad-routes.json")) }, run: tools() });
  for (const name of ["convex-url", "qualified-routes"]) assert.equal(statusOf(malformed, name), "failed", name);
  const wrongEnv = await m1Preflight({ env: { ...baseEnv, AI_OS_CONVEX_ENVIRONMENT: "production" }, run: tools() });
  assert.equal(statusOf(wrongEnv, "convex-service"), "failed");
  const remoteHttp = await m1Preflight({ env: { ...baseEnv, AI_OS_CONVEX_URL: "http://happy-otter-1.convex.cloud" }, run: tools() });
  assert.equal(statusOf(remoteHttp, "convex-service"), "failed", "loopback allowance never permits remote http");
  assert.deepEqual(selectLiveTasks(undefined).map(({ id }) => id), ["be-01-build", "ag-01-build", "lp-01-build"]);
  assert.deepEqual(selectLiveTasks("lp-01-build,be-01-build").map(({ id }) => id), ["be-01-build", "lp-01-build"], "selected retries retain canonical order");
  assert.equal(resolveLiveTaskWallMs(undefined, { limits: { wallMs: 90_000_000 } }), 900_000, "the approved 15-minute per-task limit is the live default");
  assert.equal(resolveLiveTaskWallMs(300_000, { limits: { wallMs: 90_000_000 } }), 300_000, "an explicit narrower wall limit is honored");
  assert.throws(() => resolveLiveTaskWallMs(900_001, { limits: { wallMs: 900_000 } }), /approved envelope wallMs/);
  assert.deepEqual(durableTaskReceipt({ sharedTaskId: "tasks:opaque-123", attempts: [{ attemptId: "attempts:opaque-456" }, { status: "orientation" }] }), {
    sharedTaskId: "tasks:opaque-123",
    attemptIds: ["attempts:opaque-456"],
  }, "live report projection retains exact durable IDs needed for safe reconciliation");
  assert.ok(guidanceForTask("be-01-build").some((item) => item.includes("Do not create helper, smoke, test, config or scratch files")));
  const backendGuidance = guidanceForTask("be-01-build");
  assert.ok(backendGuidance.some((item) => item.includes("same-key idempotency replay") && item.includes("author.username")));
  assert.ok(backendGuidance.some((item) => item.includes("422 field errors") && item.includes("array")));
  assert.ok(backendGuidance.some((item) => item.includes("204") && item.includes("no response body")));
  const agentGuidance = guidanceForTask("ag-01-build");
  assert.ok(agentGuidance.some((item) => item.includes("before every individual model call")));
  assert.ok(agentGuidance.some((item) => item.includes("whole-word matching")));
  assert.ok(agentGuidance.some((item) => item.includes("Unicode letters and numbers")));
  assert.ok(agentGuidance.some((item) => item.includes("Unicode NFC normalization") && item.includes("explicit task requirement")));
  assert.ok(agentGuidance.some((item) => item.includes("normalized content") && item.includes("equality")));
  assert.ok(agentGuidance.some((item) => item.includes("state.json as docs: [{ id, text }]") && item.includes("passages: [{ id, text }]")));
  assert.ok(agentGuidance.some((item) => item.includes("brief.json as { sentences: [...] }") && item.includes("earlier live 9/9 candidate")));
  assert.ok(agentGuidance.some((item) => item.includes("Passage <passageId>:") && item.includes("without appending extraction schema")));
  assert.ok(agentGuidance.some((item) => item.includes("Question: <question>") && item.includes("accepted-observations JSON")));
  assert.ok(agentGuidance.some((item) => item.includes("brief-stage exception as resumable") && item.includes("same inputDir and stateDir")));
  assert.ok(agentGuidance.some((item) => item.includes("\\nReturn JSON {\"sentences\":[{\"text\":\"...\",\"citations\":[\"passageId\"]}]}") && item.includes("scripted evaluator")));
  assert.ok(agentGuidance.some((item) => item.includes("Return JSON") && item.includes("sentences") && item.includes("citations")));
  assert.ok(agentGuidance.some((item) => item.includes("resolves with a valid response after the signal aborts") && item.includes("checkpoint that completed extraction") && item.includes("do not discard it")));
  assert.ok(agentGuidance.some((item) => item.includes("malformed extraction") && item.includes("continue")));
  assert.ok(agentGuidance.some((item) => item.includes("wrong-typed required field") && item.includes("retry")));
  assert.ok(agentGuidance.some((item) => item.includes("Parse the complete model response as JSON") && item.includes("do not salvage")));
  assert.ok(agentGuidance.some((item) => item.includes("Drop an entire brief sentence") && item.includes("any citation")));
  assert.ok(agentGuidance.some((item) => item.includes("Write state checkpoints atomically") && item.includes("rename")));
  assert.ok(agentGuidance.some((item) => item.includes("normalized input-document identity") && item.includes("stale")));
  assert.equal(stopAfterUncertainEffects([]), null);
  assert.match(stopAfterUncertainEffects([{ id: "permit-1", role: "review" }]), /stopped before the next task/);
  const quarantined = persistQuarantinedPartialArtifact({
    directory: path.join(dir, "private-artifacts"),
    runId: "run-1",
    taskId: "be-01-build",
    round: 1,
    partial: { status: "captured", candidateEligible: false, files: ["src/index.ts"], patchHash: "sha256:partial", patch: "private partial patch body" },
  });
  assert.equal(quarantined.patch, undefined, "patch bodies do not enter live reports or terminal JSON");
  assert.equal(fs.readFileSync(quarantined.artifact.path, "utf8"), "private partial patch body");
  assert.equal(fs.statSync(quarantined.artifact.path).mode & 0o077, 0, "partial patch is owner-only");
  assert.equal(fs.statSync(path.dirname(quarantined.artifact.path)).mode & 0o077, 0, "partial patch directory is owner-only");
  assert.ok(agentGuidance.some((item) => item.includes("model.complete exception: stop immediately")), "model exceptions must not be retried as malformed output");
  assert.ok(agentGuidance.some((item) => item.includes("persist completed passage checkpoints before returning failed")), "completed extraction work must survive a model exception");
  assert.ok(agentGuidance.some((item) => item.includes("same inputDir and stateDir, skip extraction, retry the brief")), "brief exceptions must resume from durable extraction state");
  assert.throws(() => selectLiveTasks(""), /at least one task/);
  assert.throws(() => selectLiveTasks("  "), /at least one task/);
  assert.throws(() => selectLiveTasks(null), /comma-separated string/);
  assert.throws(() => selectLiveTasks(", ,"), /at least one task/);
  assert.throws(() => selectLiveTasks("be-01-build,be-01-build"), /duplicate/);
  assert.throws(() => selectLiveTasks("not-a-task"), /unknown task/);
} finally {
  await service.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log("m1 preflight fixtures passed");
