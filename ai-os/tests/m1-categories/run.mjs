import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bindCoordinator,
  createDispatcher,
  createDoTransport,
  createProcessExecutor,
  createProvenance,
  createSession,
  DEFAULT_POLICY,
  observeIdentity,
  TEST_ENVELOPE_LIMITS,
} from "../../packages/runtime/src/index.mjs";
import { runLabTask } from "../../lab/m1-run.mjs";
import { makeRoute, QUALIFICATION } from "../fixtures/dispatch-fixture.mjs";
import { startFakeDoServer } from "../fixtures/fake-do-server.mjs";
import { createStateAdapter } from "../fixtures/state-adapter.mjs";

// M1 over all three lab categories with a fake OpenCode writer (copies a prepared
// tree) and a fake outside-family DO reviewer. Mechanism evidence only: no live
// model, Convex or DO call happens here.
const lab = path.resolve(import.meta.dirname, "../../lab");
const fakeOpenCode = path.resolve(import.meta.dirname, "../fixtures/fake-opencode.mjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-m1-categories-"));
const exposureLedger = path.join(root, "exposures.jsonl");
const promptLogs = new Map();
const server = await startFakeDoServer({
  scenarios: {
    "m1-review": (body) => {
      const content = body.messages[1].content;
      const files = [...content.matchAll(/^diff --git a\/(\S+) b\//gm)].map((match) => match[1]);
      const candidateId = /Candidate: (\S+)/.exec(content)[1];
      return { json: { model: "kimi-k3", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ candidateId, verdict: "no-findings", findings: [], coverage: { filesReviewed: files }, needsExpansion: [] }) } }], usage: { prompt_tokens: 3000, completion_tokens: 60, total_tokens: 3060 } } };
    },
  },
});

async function run(taskId, overlay, trial) {
  const workerLog = path.join(root, `${trial}.opencode.jsonl`);
  promptLogs.set(trial, workerLog);
  const provenance = createProvenance(`m1-${taskId}-${trial}`);
  bindCoordinator(provenance, observeIdentity({ host: "codex", sessionId: "codex-m1", observedModel: "gpt-6-sol", provider: "openai", evidenceSource: "host-session-header" }));
  const scope = { projectId: taskId, lab: { campaign: "dev-smoke", arm: "codex-do", trial }, audience: "participant" };
  const state = await createStateAdapter({ scope, coordinator: { subject: "coordinator@codex-m1" }, worker: { subject: "worker@opencode" } });
  const dispatcher = createDispatcher({
    policy: { ...DEFAULT_POLICY },
    provenance,
    envelope: { id: "m1-dev-smoke-fixture", funding: "downstream-do", expiresAt: Date.now() + 3_600_000, limits: { ...TEST_ENVELOPE_LIMITS }, cashFallback: false },
    currentGeneration: () => state.currentGeneration(),
  });
  return runLabTask({
    taskDir: path.join(lab, "tasks", taskId),
    root,
    exposureLedger,
    trial: { campaign: "dev-smoke", arm: "codex-do", trial },
    loop: {
      policy: { ...DEFAULT_POLICY },
      provenance,
      dispatcher,
      session: createSession({ dispatcher }),
      state,
      workerSession: { subject: "worker@opencode", sessionId: `opencode-${trial}` },
      author: {
        route: makeRoute("glm-5.3"),
        model: "glm-5.3",
        qualification: QUALIFICATION,
        executor: createProcessExecutor({ binary: process.execPath, prefixArgs: [fakeOpenCode], env: { FAKE_OPENCODE_SCENARIO: "overlay", FAKE_OVERLAY_DIR: path.join(lab, "tasks", taskId, overlay), FAKE_OPENCODE_LOG: workerLog } }),
      },
      reviewers: [{ route: { ...makeRoute("kimi-k3", { role: "review", host: "do-transport" }), model: "m1-review" }, qualification: QUALIFICATION }],
      transport: createDoTransport({ baseUrl: server.baseUrl, credential: () => "dop_v1_m1m1m1m1m1m1m1m1m1m1", allowedHosts: ["127.0.0.1"], allowLoopbackHttp: true, timeoutMs: 5_000, authorize: () => ({ ok: true }) }),
    },
  });
}

try {
  const results = [];
  for (const taskId of ["be-01-build", "ag-01-build", "lp-01-build"]) {
    const result = await run(taskId, "solution", `ref-${taskId}`);
    assert.equal(result.loopStatus, "ready", `${taskId}: ${JSON.stringify(result.blockers)}`);
    assert.equal(result.evaluation.status, "passed", `${taskId}: ${JSON.stringify(result.evaluation)}`);
    assert.equal(result.exposure.kind, "development-smoke");
    results.push(`${result.category}: loop ${result.loopStatus}, evaluator ${result.evaluation.status} (${result.evaluation.checks.map((check) => check.tests).join("+")} hidden tests)`);
  }
  for (const [taskId, expectedPath] of [["be-01-build", "src/server.mjs"], ["ag-01-build", "src/pipeline.mjs"], ["lp-01-build", "public/index.html"]]) {
    const invocations = fs.readFileSync(promptLogs.get(`ref-${taskId}`), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const writer = invocations.find((invocation) => invocation.args?.[0] === "run");
    assert.ok(writer, `${taskId}: OpenCode writer invocation was recorded`);
    const prompt = writer.args.at(-1);
    assert.match(prompt, new RegExp(`You may edit only\\n- ${expectedPath.replaceAll(".", "\\.")}`));
    assert.match(prompt, /Required instructions[\s\S]*Do not create helper, smoke, test, config or scratch files/);
  }
  // A clean review cannot override the hidden evaluator. The workbench returns a
  // bounded evaluator-directed repair, then blocks if the seeded defect persists.
  const broken = await run("be-01-build", "broken/no-ownership", "broken-be");
  assert.equal(broken.loopStatus, "blocked");
  assert.equal(broken.evaluation.status, "failed");
  assert.equal(broken.report.evaluations.length, 2);
  assert.ok(broken.report.evaluations[0].checks[0].outputExcerpt.includes("not ok"), "evaluator failure evidence is retained for a repair");
  results.push(`persistent-backend (seeded defect): evaluator-directed repair attempted, evaluator failed`);
  // Every run was recorded as exposure before dispatch.
  const ledger = fs.readFileSync(exposureLedger, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(ledger.map((entry) => entry.taskId), ["be-01-build", "ag-01-build", "lp-01-build", "be-01-build"]);
  assert.ok(ledger.every((entry) => entry.kind === "development-smoke" && entry.taskDigest));
  await assert.rejects(() => runLabTask({ taskDir: path.join(lab, "tasks", "be-01-build"), root, exposureLedger, loop: {} }), /campaign\/arm\/trial/);
  console.log(`M1 categories (mock writer/reviewer, in-memory state): ${results.join("; ")}`);
} finally {
  await server.close();
  fs.rmSync(root, { recursive: true, force: true });
}
