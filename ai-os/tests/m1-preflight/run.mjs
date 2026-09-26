import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { catalogFromListing, qualificationFingerprint, recordQualification, TEST_ENVELOPE_LIMITS } from "../../packages/runtime/src/index.mjs";
import { m1Preflight } from "../../scripts/m1-preflight.mjs";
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
    AI_OS_ENVELOPE: write("envelope.json", envelope),
    AI_OS_ROUTES: write("routes.json", { qualification, author: { catalogEntry: live(entry, "implement") }, reviewers: [{ catalogEntry: live(kimi, "review") }] }),
  };

  const ready = await m1Preflight({ env: baseEnv, run: tools() });
  assert.deepEqual(ready.checks.filter((check) => check.status !== "ok").map((check) => check.name), [], JSON.stringify(ready.checks));
  assert.equal(ready.ready, true);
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
} finally {
  await service.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log("m1 preflight fixtures passed");
