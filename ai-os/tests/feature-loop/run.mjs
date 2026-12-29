import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bindCoordinator,
  buildWorkerPacket,
  createDispatcher,
  createDoTransport,
  createProcessExecutor,
  createProvenance,
  createReader,
  createSession,
  DEFAULT_POLICY,
  observeIdentity,
  runFeatureLoop,
  TEST_ENVELOPE_LIMITS,
} from "../../packages/runtime/src/index.mjs";
import { makeRoute, QUALIFICATION } from "../fixtures/dispatch-fixture.mjs";
import { startFakeDoServer } from "../fixtures/fake-do-server.mjs";
import { createStateAdapter } from "../fixtures/state-adapter.mjs";

const fakeOpenCode = path.resolve(import.meta.dirname, "../fixtures/fake-opencode.mjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-feature-loop-"));
const log = path.join(root, "fake-opencode.log");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

// Isolated synthetic project (never product code).
const source = path.join(root, "lab-project");
fs.mkdirSync(path.join(source, "src"), { recursive: true });
fs.mkdirSync(path.join(source, "test"));
fs.writeFileSync(path.join(source, "package.json"), '{ "name": "lab-project", "private": true, "type": "module" }\n');
fs.writeFileSync(path.join(source, "src/slugify.mjs"), "export function slugify() {\n  throw new Error(\"todo\");\n}\n");
fs.writeFileSync(path.join(source, "test/slugify.test.mjs"), 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { slugify } from "../src/slugify.mjs";\ntest("joins words", () => assert.equal(slugify("Hello World"), "hello-world"));\ntest("trims edges", () => assert.equal(slugify("  -a-  "), "a"));\n');
git(source, "init", "-q", "-b", "main");
git(source, "-c", "user.email=l@x", "-c", "user.name=l", "add", ".");
git(source, "-c", "user.email=l@x", "-c", "user.name=l", "commit", "-qm", "scaffold");
const baseCommit = git(source, "rev-parse", "HEAD");
// The only task a fresh adapter holds is the loop's shared task.
const report_task = (state) => state.dump().tasks[0]._id;

const packet = buildWorkerPacket({
  goal: "Implement slugify in src/slugify.mjs so the public tests pass.",
  permittedPaths: ["src/**"],
  focusedChecks: [{ command: ["node", "--test", "--test-reporter=tap", "test/*.test.mjs"], timeoutMs: 30_000, countPattern: "^# tests (\\d+)", minTests: 2 }],
  limits: { wallMs: 20_000 },
});

// Scripted outside-family DO reviewer (moonshot-kimi), one mode per test.
const reviewState = { mode: "clean", calls: 0 };
const candidateOf = (body) => /Candidate: (\S+)/.exec(body.messages[1].content)[1];
const reply = (content) => ({ json: { model: "kimi-k3", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(content) } }], usage: { prompt_tokens: 900, completion_tokens: 80, total_tokens: 980 } } });
const server = await startFakeDoServer({
  scenarios: {
    "loop-orient": () => ({
      json: { model: "deepseek-v4.1-flash", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ findings: [{ claim: "slugify is an unimplemented stub", path: "src/slugify.mjs", startLine: 2, endLine: 2, quote: 'throw new Error("todo");' }], complete: true, notFound: [], uncertainty: "" }) } }], usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } },
    }),
    "loop-review": (body) => {
      reviewState.calls += 1;
      if (reviewState.mode === "down") return { status: 500, raw: "{}" };
      if (reviewState.mode === "hang") return { hang: true };
      if (body.response_format?.json_schema?.name === "contract_review_result") {
        return reply({ candidateId: candidateOf(body), verdict: "conformant", findings: [], questions: [], coverage: { filesReviewed: ["src/slugify.mjs"] }, needsExpansion: [] });
      }
      const clean = { candidateId: candidateOf(body), verdict: "no-findings", findings: [], coverage: { filesReviewed: ["src/slugify.mjs"] }, needsExpansion: [] };
      if (reviewState.mode === "p1-then-clean" && reviewState.calls === 1) {
        return reply({ ...clean, verdict: "findings", findings: [{ severity: "P1", title: "unicode input", path: "src/slugify.mjs", line: 2, failure: "non-ASCII letters are dropped", evidence: "[^a-z0-9]" }] });
      }
      return reply(clean);
    },
  },
});

async function setup({ withOrientation = false, loopRoot = null, scenario = "implement", reviewers: reviewerModels = ["kimi-k3"], reviewMode = "general", survivesParent = false, coordinatorHost = "codex", authorModel = "glm-5.3", fakeModel, limits = TEST_ENVELOPE_LIMITS, loopPacket = packet, stateOverrides = {}, candidateEvaluator, maxRepairs } = {}) {
  reviewState.calls = 0;
  const coordinatorIdentity = observeIdentity({ host: coordinatorHost, sessionId: "codex-session-1", observedModel: coordinatorHost === "codex" ? "gpt-6-sol" : "glm-5.3", provider: coordinatorHost === "codex" ? "openai" : "digitalocean", evidenceSource: "host-session-header" });
  const provenance = createProvenance("lab-task-1");
  bindCoordinator(provenance, coordinatorIdentity);
  const scope = { projectId: "lab-demo", lab: { campaign: "dev-smoke", arm: "codex-do", trial: `t-${Math.random().toString(36).slice(2, 8)}` }, audience: "participant" };
  const state = Object.assign(await createStateAdapter({ scope, coordinator: { subject: "coordinator@codex-session-1" }, worker: { subject: "worker@opencode" } }), stateOverrides);
  const dispatcher = createDispatcher({
    policy: { ...DEFAULT_POLICY },
    provenance,
    envelope: { id: "dev-smoke-fixture", funding: "downstream-do", expiresAt: Date.now() + 3_600_000, limits: { ...limits }, cashFallback: false },
    currentGeneration: () => state.currentGeneration(),
  });
  const session = createSession({ dispatcher, supervisor: { kind: survivesParent ? "detached" : "in-process", survivesParent } });
  const transport = createDoTransport({ baseUrl: server.baseUrl, credential: () => "dop_v1_looplooplooploop00", allowedHosts: ["127.0.0.1"], allowLoopbackHttp: true, timeoutMs: 2_000, authorize: () => ({ ok: true }) });
  const counter = path.join(root, `counter-${Math.random()}`);
  const author = {
    route: makeRoute("glm-5.3"),
    model: authorModel,
    qualification: QUALIFICATION,
    executor: createProcessExecutor({ binary: process.execPath, prefixArgs: [fakeOpenCode], env: { FAKE_OPENCODE_SCENARIO: scenario, FAKE_OPENCODE_COUNTER: counter, FAKE_OPENCODE_LOG: log, ...(fakeModel ? { FAKE_OPENCODE_MODEL: fakeModel } : {}) } }),
  };
  const reviewers = reviewerModels.map((model) => ({ route: { ...makeRoute(model, { role: "review", host: "do-transport" }), model: "loop-review" }, qualification: QUALIFICATION, reviewMode }));
  const run = () =>
    runFeatureLoop({
      task: { id: "lab-task-1", scope, title: "slugify", acceptance: ["public tests pass"] },
      packet: loopPacket,
      sourceRepo: source,
      baseCommit,
      policy: { ...DEFAULT_POLICY },
      provenance,
      dispatcher,
      session,
      state,
      workerSession: { subject: "worker@opencode", sessionId: "opencode-worker-1" },
      author,
      reviewers,
      transport,
      guidance: ["tdd"],
      ...(candidateEvaluator ? { candidateEvaluator } : {}),
      ...(maxRepairs === undefined ? {} : { maxRepairs }),
      root: loopRoot ?? root,
      orientation: withOrientation
        ? {
            reader: createReader({ repoRoot: source, project: "lab-demo", trial: scope.lab.trial, transport, model: "loop-orient", authorize: () => ({ ok: true }) }),
            question: "What does src/slugify.mjs currently do?",
            scope: [{ path: "src/slugify.mjs" }],
            route: { ...makeRoute("deepseek-v4.1-flash", { role: "read", host: "do-transport" }), model: "loop-orient" },
            qualification: QUALIFICATION,
          }
        : null,
    });
  return { run, provenance, dispatcher, session, state, counter };
}

try {
  // Complete loop: writer -> checks -> frozen candidate -> outside-family review -> checkpoint.
  {
    const { run, dispatcher, state, provenance } = await setup();
    const report = await run();
    assert.equal(report.status, "ready", JSON.stringify(report.blockers));
    assert.equal(report.reservedReviewerFamily, "moonshot-kimi");
    assert.deepEqual(report.candidate.changedFiles, ["src/slugify.mjs"]);
    assert.equal(report.reviews.at(-1).status, "no-findings");
    assert.equal(report.readiness.ready, true);
    assert.ok(report.telemetry.eventCount >= 6);
    assert.equal(report.telemetry.reconciliation.reconciled, true);
    assert.ok(report.telemetry.attempts.succeeded >= 2);
    assert.ok(report.telemetry.evidence.events.some((event) => event.kind === "settlement" && event.usageReturned.totalTokens === 3000));
    assert.ok(report.telemetry.evidence.events.some((event) => event.kind === "settlement" && event.cost.cashEquivalentUsd === 0.0042));
    assert.ok(report.checkpoint.telemetry.events.length >= 6);
    // The shared checkpoint names exactly the reviewed candidate.
    assert.equal(report.checkpoint.source.patchHash, report.candidate.patchHash);
    const events = await state.events(report.sharedTaskId);
    assert.ok(["task-created", "assigned", "claimed", "entered", "finalized"].every((kind) => events.some((event) => event.kind === kind)));
    const stored = state.dump();
    assert.equal(stored.reviews[0].candidateId, report.candidate.id);
    assert.deepEqual(report.attempts.map((attempt) => attempt.attemptId), stored.attempts.map((attempt) => attempt._id), "the loop report retains exact Convex attempt IDs for reconciliation");
    const checkpointArtifact = stored.artifacts.find((artifact) => artifact.kind === "checkpoint");
    assert.equal(JSON.parse(checkpointArtifact.inline).source.patchHash, report.candidate.patchHash);
    // Every delegated model call was an approved DO family; the coordinator is the only OpenAI identity.
    assert.deepEqual([...new Set(dispatcher.permits().flatMap((permit) => permit.families))].sort(), ["moonshot-kimi", "zai-glm"]);
    assert.equal(provenance.epochs.length, 1);
    assert.equal(git(source, "rev-parse", "HEAD"), baseCommit, "the source project is untouched");
  }

  // Review finds a P1: one bounded repair, re-review of the new candidate.
  {
    reviewState.mode = "p1-then-clean";
    const { run, dispatcher, counter } = await setup({ scenario: "vary" });
    const report = await run();
    assert.equal(report.status, "ready", JSON.stringify(report.blockers));
    assert.deepEqual(report.attempts.map((attempt) => attempt.kind), ["initial", "repair"]);
    assert.deepEqual(report.reviews.map((review) => review.status), ["findings", "no-findings"]);
    const invocations = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.args[0] === "run" && entry.scenario === "vary" && entry.counter === counter);
    assert.match(invocations[1].sourceBeforeRun, /revision 0/, "review repair starts from the exact frozen candidate, not the original scaffold");
    assert.equal(dispatcher.usage().repairs, 1);
    reviewState.mode = "clean";
  }

  // The feature loop carries an opted-in bounded contract review through to its
  // review receipt and preserves the full finding/question evidence in the report.
  {
    const { run } = await setup({ reviewMode: "contract" });
    const report = await run();
    assert.equal(report.status, "ready", JSON.stringify(report.blockers));
    assert.equal(report.reviews.at(-1).reviewMode, "contract");
    assert.equal(report.reviews.at(-1).reviewPromptVersion, "contract-review-v1");
    assert.equal(report.reviews.at(-1).findings, 0);
    assert.deepEqual(report.reviews.at(-1).findingDetails, []);
    assert.deepEqual(report.reviews.at(-1).questions, []);
    assert.equal(server.requests.filter((request) => request.path === "/v1/chat/completions").at(-1).body.response_format.json_schema.name, "contract_review_result");
  }

  // A failed independent evaluator result becomes hash-bound repair guidance and
  // the next frozen candidate must pass before the loop can report ready.
  {
    let evaluations = 0;
    const { run, state } = await setup({
      scenario: "vary",
      candidateEvaluator: (candidate) => {
        evaluations += 1;
        const failed = candidate.patch.includes("// revision 0");
        return {
          status: failed ? "failed" : "passed",
          checks: [{ name: "hidden-contract", tests: 3, passed: !failed, exitCode: failed ? 1 : 0, outputExcerpt: failed ? "expected revision 1 behavior; received revision 0" : "" }],
          problems: [],
        };
      },
    });
    const report = await run();
    assert.equal(evaluations, 2);
    assert.equal(report.status, "ready", JSON.stringify(report.blockers));
    assert.deepEqual(report.evaluations.map((entry) => entry.status), ["failed", "passed"]);
    assert.deepEqual(report.attempts.map((attempt) => attempt.kind), ["initial", "repair"]);
    assert.notEqual(report.attempts[0].packetHash, report.attempts[1].packetHash, "the evaluator finding is included in the repair packet hash");
    assert.ok(state.dump().events.some((event) => event.kind === "reopened-for-repair"));
  }

  // Grounded orientation runs as a dispatched delegated read after the task exists.
  {
    const { run, dispatcher } = await setup({ withOrientation: true });
    const report = await run();
    assert.equal(report.status, "ready", JSON.stringify(report.blockers));
    assert.deepEqual(report.orientation, { status: "results", findings: 1 });
    assert.ok(dispatcher.permits().some((permit) => permit.role === "read" && permit.state === "success"));
  }

  // A task advanced by another process fences the next delegated call.
  {
    const { run, state } = await setup({ stateOverrides: {} });
    const original = state.markEntered;
    state.markEntered = async (args) => {
      const result = await original(args);
      await state.advanceElsewhere(report_task(state));
      return result;
    };
    const report = await run();
    assert.equal(report.status, "blocked");
    assert.match(report.blockers.join(), /dispatch denied \(stale-fence\)|quarantined/);
  }

  // A repair that reproduces the same tree cannot clear the earlier P1 on it.
  {
    reviewState.mode = "p1-then-clean";
    const { run } = await setup();
    const report = await run();
    assert.equal(report.status, "blocked");
    assert.match(report.blockers.join(), /unresolved P1: unicode input/);
    reviewState.mode = "clean";
  }

  // Failing focused checks: one repair round, then ready.
  {
    const { run, counter } = await setup({ scenario: "broken-then-fix" });
    const report = await run();
    assert.equal(report.status, "ready", JSON.stringify(report.blockers));
    assert.deepEqual(report.attempts.map((attempt) => attempt.status), ["failed-checks", "candidate-ready"]);
    const invocations = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.args[0] === "run" && entry.scenario === "broken-then-fix" && entry.counter === counter);
    assert.match(invocations[1].sourceBeforeRun, /return String\(text\)\.toLowerCase\(\);/, "failed-check repair retains the prior implementation for a targeted fix");
  }

  // A conclusively rejected out-of-scope patch is finalized as failed and gets one
  // fresh, hash-bound repair attempt; it is not mislabeled as an unknown effect.
  {
    const { run, state } = await setup({ scenario: "out-of-scope-then-fix" });
    const report = await run();
    assert.equal(report.status, "ready", JSON.stringify(report.blockers));
    assert.deepEqual(report.attempts.map((attempt) => attempt.status), ["rejected", "candidate-ready"]);
    assert.notEqual(report.attempts[0].packetHash, report.attempts[1].packetHash);
    assert.doesNotMatch(report.blockers.join(), /entered-unknown/);
    assert.deepEqual(state.dump().attempts.map((attempt) => attempt.state), ["failed", "succeeded"]);
  }

  // A check that mutates the tested workspace is not repairable by another writer call.
  {
    const mutationPacket = buildWorkerPacket({
      goal: "Implement slugify in src/slugify.mjs.",
      permittedPaths: ["src/**"],
      focusedChecks: [{ command: ["node", "-e", "require('node:fs').appendFileSync('src/slugify.mjs', '// changed by check')"], timeoutMs: 2_000 }],
      limits: { wallMs: 20_000 },
    });
    const { run, state } = await setup({ loopPacket: mutationPacket });
    const report = await run();
    assert.equal(report.status, "blocked");
    assert.equal(report.attempts.length, 1);
    assert.equal(state.dump().attempts[0].state, "failed");
    assert.match(report.blockers.join(), /writer result rejected after the bounded repair|writer result rejected:/);
  }

  // Reviewer unavailable: a blocker, never a pass.
  {
    reviewState.mode = "down";
    const { run } = await setup();
    const report = await run();
    assert.equal(report.status, "blocked");
    assert.match(report.blockers.join(), /no eligible outside-family review/);
    assert.equal(report.checkpoint.stopReason, "blocked");
    reviewState.mode = "clean";
  }

  // Worker failure, incomplete output and unverified identity are blockers.
  for (const [scenario, pattern] of [["error", /writer result incomplete/], ["no-final", /writer result incomplete/], ["no-identity", /identity is unverified/], ["out-of-scope", /writer result rejected/]]) {
    const { run } = await setup({ scenario });
    const report = await run();
    assert.equal(report.status, "blocked", scenario);
    assert.match(report.blockers.join(), pattern, scenario);
  }

  // No outside family left: blocked before any writer is dispatched.
  {
    const { run, dispatcher } = await setup({ reviewers: ["glm-5.3-flash"] });
    const report = await run();
    assert.equal(report.status, "blocked");
    assert.match(report.blockers[0], /reviewer reservation failed/);
    assert.equal(dispatcher.permits().length, 0);
  }

  // The coordinator must satisfy the profile; the author model must match its route.
  {
    const { run, dispatcher } = await setup({ coordinatorHost: "opencode" });
    const report = await run();
    assert.match(report.blockers[0], /coordinator not allowed by codex-do/);
    assert.equal(dispatcher.permits().length, 0);
    const mismatch = await (await setup({ authorModel: "glm-5.3-flash" })).run();
    assert.match(mismatch.blockers[0], /author model does not match its permitted route/);
  }

  // The model that actually wrote must be the permitted route.
  {
    const { run } = await setup({ fakeModel: "glm-5.3-flash" });
    const report = await run();
    assert.equal(report.status, "blocked");
    assert.match(report.blockers.join(), /observed writer glm-5\.3-flash does not match the permitted route/);
  }

  // A quarantined finalization stops the loop.
  {
    const { run } = await setup({ stateOverrides: { finalizeAttempt: async () => ({ accepted: false, quarantineId: "q" }) } });
    const report = await run();
    assert.match(report.blockers.join(), /quarantined the writer result/);
  }

  // A denied writer dispatch releases the shared claim.
  {
    const { run, state } = await setup({ limits: { ...TEST_ENVELOPE_LIMITS, credits: 0.1 } });
    const report = await run();
    assert.match(report.blockers[0], /implement dispatch denied \(limit\)/);
    const task = await state.getTask(report.sharedTaskId);
    assert.equal(task.state, "open");
    assert.equal(state.dump().attempts[0].state, "abandoned");
  }

  // A failed task refresh right before the permit is a denied dispatch: the claim is
  // released and a blocked checkpoint is still written.
  {
    const outage = Object.assign(new Error("shared state unreachable"), { code: "unavailable" });
    const { run, state } = await setup({ stateOverrides: { getTask: async () => { throw outage; } } });
    const report = await run();
    assert.equal(report.status, "blocked");
    assert.match(report.blockers[0], /implement dispatch denied \(task refresh failed: unavailable\)/);
    assert.equal(report.checkpoint.stopReason, "blocked");
    assert.equal(state.dump().attempts[0].state, "abandoned");
  }
  // If the release also fails, the loop still finishes with a warning.
  {
    const outage = Object.assign(new Error("down"), { code: "unavailable" });
    const { run } = await setup({ stateOverrides: { getTask: async () => { throw outage; }, releaseAttempt: async () => { throw outage; } } });
    const report = await run();
    assert.equal(report.status, "blocked");
    assert.deepEqual(report.warnings, ["attempt release failed: unavailable"]);
  }

  // A check that times out has no exit code; the checkpoint still records it.
  {
    const hangingCheck = buildWorkerPacket({ goal: packet.goal, permittedPaths: ["src/**"], focusedChecks: [{ command: ["node", "-e", "setTimeout(() => {}, 5000)"], timeoutMs: 200 }], limits: { wallMs: 20_000 } });
    const { run } = await setup({ loopPacket: hangingCheck });
    const report = await run();
    assert.equal(report.status, "blocked");
    assert.deepEqual(report.checkpoint.checks.map((check) => check.exitCode), [-1]);
  }

  // A timed-out partial patch stays in the local diagnostic report, but its body
  // is not copied into the shared Convex checkpoint.
  {
    const { run, state } = await setup({ scenario: "hang-after-write" });
    const report = await run();
    assert.equal(report.status, "blocked");
    const localPartial = report.attempts[0].quarantinedPartial;
    assert.equal(localPartial.status, "captured");
    assert.match(localPartial.patch, /toLowerCase/);
    const checkpointPartial = report.checkpoint.attempts[0].quarantinedPartial;
    assert.equal(checkpointPartial.patch, undefined);
    assert.equal(checkpointPartial.patchHash, localPartial.patchHash);
    assert.deepEqual(checkpointPartial.files, localPartial.files);
    const checkpointArtifact = state.dump().artifacts.find((artifact) => artifact.kind === "checkpoint").inline;
    assert.doesNotMatch(checkpointArtifact, /toLowerCase/);
  }

  // Blocked before any workspace exists, with a root that does not exist yet and
  // failing shared storage: local recovery evidence is still written.
  {
    const missingRoot = path.join(root, "not-created-yet", "deeper");
    const { run } = await setup({ withOrientation: true, limits: { ...TEST_ENVELOPE_LIMITS, credits: 0.1 }, loopRoot: missingRoot, stateOverrides: { recordArtifact: async () => { throw new Error("service unavailable"); } } });
    const report = await run();
    assert.equal(report.status, "blocked");
    assert.match(report.blockers[0], /read dispatch denied \(limit\)/);
    assert.ok(report.localCheckpoint.startsWith(missingRoot));
    assert.ok(fs.existsSync(report.localCheckpoint));
  }

  // Checkpoint storage failure keeps local recovery evidence and blocks readiness.
  {
    const { run } = await setup({ stateOverrides: { recordArtifact: async () => { throw new Error("service unavailable"); } } });
    const report = await run();
    assert.equal(report.status, "blocked");
    assert.match(report.blockers.join(), /checkpoint storage unavailable/);
    const local = JSON.parse(fs.readFileSync(report.localCheckpoint, "utf8"));
    assert.equal(local.stopReason, "blocked", "local recovery evidence does not claim readiness");
    assert.match(local.nextAction, /^resolve:/);
    assert.equal(fs.statSync(report.localCheckpoint).mode & 0o077, 0, "recovery evidence is owner-only");
    assert.equal(fs.statSync(path.dirname(report.localCheckpoint)).mode & 0o077, 0);
  }

  // Close during review interrupts it: no readiness.
  {
    reviewState.mode = "hang";
    const { run, session } = await setup();
    const closer = setInterval(() => {
      if (reviewState.calls > 0) {
        clearInterval(closer);
        session.close();
      }
    }, 20);
    const report = await run();
    clearInterval(closer);
    assert.equal(report.status, "blocked");
    assert.match(report.blockers.join(), /review interrupted/);
    reviewState.mode = "clean";
  }

  // Coordinator closes mid-attempt without a surviving supervisor: interrupted, uncertain.
  {
    const { run, session, dispatcher, state } = await setup({ scenario: "hang" });
    setTimeout(() => session.close(), 300);
    const report = await run();
    assert.equal(report.status, "blocked");
    assert.match(report.blockers.join(), /interrupted/);
    assert.ok(dispatcher.permits().some((permit) => permit.state === "uncertain"));
    assert.ok(report.checkpoint.uncertainEffects.length >= 1);
    const attempts = state.dump().attempts;
    assert.equal(attempts[0].state, "entered-unknown", "shared attempt awaits reconciliation");
  }
} finally {
  await server.close();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log("feature loop fixtures passed (fake OpenCode + fake DO + in-memory shared state; not a live run)");
