import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { catalogFromListing, recordQualification, TEST_ENVELOPE_LIMITS } from "../../packages/runtime/src/index.mjs";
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
  const [entry] = catalogFromListing({ data: [{ id: "glm-5.3" }, { id: "kimi-k3" }] });
  const live = (item) => recordQualification(item, { fingerprint: "sha256:x", level: "qualified-for-lab", evidence: { kind: "live", ref: "prequal-run-1" }, authorization: { envelopeId: "prequal", maxCalls: 20, maxCredits: 2 } });
  const mock = (item) => recordQualification(item, { fingerprint: "sha256:x", level: "mock-verified", evidence: { kind: "mock", ref: "tests" } });
  const [, kimi] = catalogFromListing({ data: [{ id: "glm-5.3" }, { id: "kimi-k3" }] });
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
    AI_OS_ROUTES: write("routes.json", { author: { catalogEntry: live(entry) }, reviewers: [{ catalogEntry: live(kimi) }] }),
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
  const mockOnly = await m1Preflight({ env: { ...baseEnv, AI_OS_ROUTES: write("mock-routes.json", { author: { catalogEntry: mock(entry) }, reviewers: [{ catalogEntry: live(kimi) }] }) }, run: tools() });
  assert.equal(statusOf(mockOnly, "qualified-routes"), "failed", "mock evidence never counts as live qualification");
  const wrongEnv = await m1Preflight({ env: { ...baseEnv, AI_OS_CONVEX_ENVIRONMENT: "production" }, run: tools() });
  assert.equal(statusOf(wrongEnv, "convex-service"), "failed");
  const remoteHttp = await m1Preflight({ env: { ...baseEnv, AI_OS_CONVEX_URL: "http://happy-otter-1.convex.cloud" }, run: tools() });
  assert.equal(statusOf(remoteHttp, "convex-service"), "failed", "loopback allowance never permits remote http");
} finally {
  await service.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log("m1 preflight fixtures passed");
