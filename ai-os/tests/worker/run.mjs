import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildWorkerPacket,
  appendWorkerPacketText,
  collectPatch,
  createProcessExecutor,
  createSession,
  identityFromExport,
  opencodeArgs,
  parseOpenCodeEvents,
  prepareWorkspace,
  runChecks,
  runWorker,
  safeWorkerDiagnostics,
  sessionIdFromList,
  WORKER_RESULT_STATUSES,
  workerOpenCodeConfig,
} from "../../packages/runtime/src/index.mjs";
import { dispatchFixture, makeRoute } from "../fixtures/dispatch-fixture.mjs";

const fakeOpenCode = path.resolve(import.meta.dirname, "../fixtures/fake-opencode.mjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-worker-test-"));
const log = path.join(root, "fake-opencode.log");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

// A small isolated lab project with a public test.
const source = path.join(root, "source-project");
fs.mkdirSync(path.join(source, "src"), { recursive: true });
fs.mkdirSync(path.join(source, "test"));
fs.writeFileSync(path.join(source, "package.json"), '{ "name": "lab-project", "private": true, "type": "module" }\n');
fs.writeFileSync(path.join(source, "src/slugify.mjs"), "export function slugify() {\n  throw new Error(\"todo\");\n}\n");
fs.writeFileSync(
  path.join(source, "test/slugify.test.mjs"),
  'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { slugify } from "../src/slugify.mjs";\ntest("joins words", () => assert.equal(slugify("Hello World"), "hello-world"));\ntest("trims edges", () => assert.equal(slugify("  -a-  "), "a"));\n',
);
git(source, "init", "-q", "-b", "main");
git(source, "-c", "user.email=l@x", "-c", "user.name=l", "add", ".");
git(source, "-c", "user.email=l@x", "-c", "user.name=l", "commit", "-qm", "scaffold");
const baseCommit = git(source, "rev-parse", "HEAD");

const packet = buildWorkerPacket({
  goal: "Implement slugify in src/slugify.mjs so the public tests pass.",
  contract: "slugify(text): lowercase, non-alphanumeric runs become '-', trimmed of '-'.",
  exclusions: ["do not edit tests or package.json"],
  permittedPaths: ["src/**"],
  focusedChecks: [{ command: ["node", "--test", "--test-reporter=tap", "test/*.test.mjs"], timeoutMs: 30_000, countPattern: "^# tests (\\d+)", minTests: 2 }],
  limits: { wallMs: 20_000 },
  stopConditions: ["the contract is ambiguous"],
});
assert.throws(() => {
  packet.focusedChecks[0].command = ["rm", "-rf", "/"];
}, TypeError, "the executed contract is frozen");
assert.throws(() => buildWorkerPacket({ goal: "x", permittedPaths: [], focusedChecks: [], limits: {} }), /permittedPaths required/);
assert.match(packet.packetHash, /^[0-9a-f]{64}$/);
const repairedPacket = appendWorkerPacketText(packet, "Repair findings", "- Keep every change inside src/**.");
assert.notEqual(repairedPacket.packetHash, packet.packetHash, "the hash binds appended repair guidance");
assert.match(repairedPacket.text, /Keep every change inside src\/\*\*/);
assert.equal(repairedPacket.goal, packet.goal);
assert.throws(() => { repairedPacket.text = "unbound prompt"; }, TypeError, "revised packets remain immutable");
assert.throws(() => buildWorkerPacket({ goal: "x", permittedPaths: ["src/**"], focusedChecks: [{ command: ["true"], timeoutMs: 1_000, countPattern: /tests (\d+)/ }], limits: { wallMs: 1_000 } }), /countPattern must be a string/);

const executorFor = (scenario, extraEnv = {}, executorOptions = {}) =>
  createProcessExecutor({ binary: process.execPath, prefixArgs: [fakeOpenCode], env: { FAKE_OPENCODE_SCENARIO: scenario, FAKE_OPENCODE_LOG: log, ...extraEnv }, ...executorOptions });
async function attempt(scenario, { limits, extraEnv, signal, checks, maxExportBytes, executor: customExecutor } = {}) {
  const workspace = prepareWorkspace({ sourceRepo: source, baseCommit, root });
  const runPacket = limits || checks ? buildWorkerPacket({ goal: packet.goal, permittedPaths: packet.permittedPaths, focusedChecks: checks ?? packet.focusedChecks, limits: limits ?? packet.limits }) : packet;
  const result = await runWorker({ packet: runPacket, workspace, model: "glm-5.3", executor: customExecutor ?? executorFor(scenario, extraEnv, maxExportBytes ? { maxExportBytes } : {}), signal, root });
  return { workspace, result, runPacket };
}

try {
  process.env.AI_OS_CANARY_SECRET = "dop_v1_canarycanarycanary000";

  // Success: real edits, the runner's own checks, identity from the host export.
  const { workspace, result } = await attempt("implement");
  assert.equal(result.status, "candidate-ready", JSON.stringify(result.problems ?? result.checks));
  assert.deepEqual(result.files, ["src/slugify.mjs"]);
  assert.equal(result.checks[0].tests, 2);
  assert.equal(result.checks[0].passed, true);
  assert.equal(result.identity.verified, true);
  assert.equal(result.identity.observedModel, "glm-5.3");
  assert.deepEqual(result.identity.families, ["zai-glm"]);
  assert.equal(result.usage.reported, true);
  assert.equal(result.usage.input, 2400);
  assert.equal(result.baseCommit, baseCommit);
  assert.match(result.patch, /toLowerCase/);
  const progressEvents = [];
  const progressResult = await attempt("implement", {
    executor: executorFor("implement", {}, { onProgress: (event) => progressEvents.push(event) }),
  });
  assert.equal(progressResult.result.status, "candidate-ready");
  assert.ok(progressEvents.some((event) => event.type === "text" && event.outputChars > 0), "OpenCode text events are observable as they arrive");
  assert.ok(progressEvents.some((event) => event.type === "step_finish" && event.finalReason === "stop"));
  assert.ok(!JSON.stringify(progressEvents).includes("Implemented slugify."), "progress diagnostics never expose generated text");
  assert.ok(progressEvents.every((event) => !("text" in event) && !("input" in event) && !("output" in event)));
  // The source project is never the workspace and stays untouched.
  assert.notEqual(workspace.dir, source);
  assert.equal(git(source, "status", "--porcelain"), "");
  assert.equal(git(source, "rev-parse", "HEAD"), baseCommit);

  // Invocation is isolated: restricted config, no plugins, no inherited secrets.
  const invocation = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((entry) => entry.args[0] === "run");
  assert.ok(invocation.args.includes("--pure"));
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf("-m"), invocation.args.indexOf("-m") + 2), ["-m", "digitalocean/glm-5.3"]);
  assert.deepEqual(invocation.config.enabled_providers, ["digitalocean"]);
  assert.equal(invocation.config.permission.webfetch, "deny");
  assert.ok(!invocation.env.includes("AI_OS_CANARY_SECRET"), "parent secrets are not inherited");
  assert.ok(invocation.env.includes("OPENCODE_CONFIG") && invocation.env.includes("XDG_CONFIG_HOME"));

  // Failures are typed; the worker's claims are not evidence.
  assert.equal((await attempt("broken")).result.status, "failed-checks");
  const noFinal = (await attempt("no-final")).result;
  assert.equal(noFinal.status, "incomplete");
  assert.match(noFinal.problems[0], /no final step_finish/);
  const outside = (await attempt("out-of-scope")).result;
  assert.equal(outside.status, "rejected");
  assert.equal(outside.rejectionKind, "out-of-scope");
  assert.match(outside.problems[0], /outside permitted paths: package\.json/);
  const partialOutside = (await attempt("out-of-scope-no-final")).result;
  assert.equal(partialOutside.status, "incomplete", "scope violations do not make an unfinished worker run conclusive");
  assert.equal(partialOutside.rejectionKind, undefined);
  const moved = (await attempt("commit")).result;
  assert.equal(moved.status, "rejected");
  assert.match(moved.problems[0], /HEAD moved/);
  const errored = (await attempt("error")).result;
  assert.equal(errored.status, "incomplete");
  assert.match(errored.problems.join(), /APIError: upstream 500/);
  const timedOut = (await attempt("hang", { limits: { wallMs: 400 } })).result;
  assert.equal(timedOut.status, "incomplete");
  assert.match(timedOut.problems[0], /wall-clock/);
  const timedOutAfterWrite = (await attempt("hang-after-write", { limits: { wallMs: 400 } })).result;
  assert.equal(timedOutAfterWrite.status, "incomplete", "a timeout never becomes an accepted candidate");
  assert.equal(timedOutAfterWrite.quarantinedPartial.status, "captured");
  assert.equal(timedOutAfterWrite.quarantinedPartial.candidateEligible, false);
  assert.deepEqual(timedOutAfterWrite.quarantinedPartial.files, ["src/slugify.mjs"]);
  assert.match(timedOutAfterWrite.quarantinedPartial.patch, /toLowerCase/);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  assert.equal((await attempt("hang", { signal: controller.signal })).result.status, "interrupted");
  const anonymous = (await attempt("no-identity")).result;
  assert.equal(anonymous.status, "candidate-ready");
  assert.equal(anonymous.identity.verified, false, "without host identity evidence the author stays unverified");
  const conflictingSession = (await attempt("conflicting-session-id")).result;
  assert.equal(conflictingSession.status, "incomplete", "conflicting host session ids cannot produce an accepted candidate");
  assert.equal(conflictingSession.identity.verified, false);
  assert.equal(conflictingSession.identityExportDiagnostic.phase, "session-binding");
  const missingSnapshot = (await attempt("session-list-error")).result;
  assert.equal(missingSnapshot.status, "incomplete", "a worker event id is not sufficient when the before-run snapshot failed");
  assert.equal(missingSnapshot.identityExportDiagnostic.errorCode, "baseline-unavailable");
  const emptySnapshot = (await attempt("session-list-empty")).result;
  assert.equal(emptySnapshot.status, "candidate-ready", "an empty successful session list is a valid before-run baseline");
  assert.equal(emptySnapshot.identity.verified, true, "the current session can be safely distinguished from an empty baseline");
  const delayedSnapshot = (await attempt("session-list-delayed")).result;
  assert.equal(delayedSnapshot.status, "candidate-ready", "a bounded slow host snapshot must not withhold an otherwise valid candidate");
  assert.equal(delayedSnapshot.identity.verified, true, "the host export still binds identity after a slow before-run snapshot");
  const unavailableExport = (await attempt("export-error")).result;
  assert.equal(unavailableExport.status, "candidate-ready");
  assert.equal(unavailableExport.identityExportDiagnostic.phase, "export");
  assert.equal(unavailableExport.identityExportDiagnostic.status, 3);
  assert.deepEqual(Object.keys(unavailableExport.identityExportDiagnostic).sort(), ["errorCode", "outputBytes", "phase", "signal", "status"]);
  assert.ok(!JSON.stringify(unavailableExport.identityExportDiagnostic).includes("unknownformat_canary"));
  const invalidExport = (await attempt("export-invalid-json")).result;
  assert.equal(invalidExport.identityExportDiagnostic.errorCode, "invalid-json");
  assert.equal(invalidExport.identityExportDiagnostic.outputBytes, Buffer.byteLength("invalid export API_KEY_unknownformat_canary\n"));
  assert.equal(invalidExport.identityExportDiagnostic.firstCodePoint, "i".codePointAt(0));
  assert.ok(!JSON.stringify(invalidExport.identityExportDiagnostic).includes("unknownformat_canary"));
  const largeExport = (await attempt("export-large")).result;
  assert.equal(largeExport.identity.verified, true, "large host exports are captured without pipe truncation");
  assert.equal(largeExport.identityExport.available, true);
  assert.equal(largeExport.identityExportDiagnostic, null);
  const exportCounter = path.join(root, "export-cleanup-count");
  const originalUnlinkSync = fs.unlinkSync;
  let cleanupFailureResult;
  try {
    fs.unlinkSync = function (target, ...args) {
      if (path.basename(String(target)).startsWith("opencode-export-")) {
        const error = new Error("simulated private export unlink failure");
        error.code = "EACCES";
        throw error;
      }
      return originalUnlinkSync.call(fs, target, ...args);
    };
    cleanupFailureResult = (await attempt("export-large", { extraEnv: { FAKE_OPENCODE_EXPORT_COUNTER: exportCounter } })).result;
  } finally {
    fs.unlinkSync = originalUnlinkSync;
  }
  assert.equal(cleanupFailureResult.status, "incomplete", "an unremoved session export withholds the candidate");
  assert.equal(cleanupFailureResult.identityExportDiagnostic.phase, "export-cleanup");
  assert.equal(fs.readFileSync(exportCounter, "utf8").trim().split("\n").length, 1, "cleanup failure is terminal and does not start another export attempt");
  const closeFailurePidFile = path.join(root, "export-close-failure-grandchild.pid");
  const originalOpenSync = fs.openSync;
  const originalCloseSync = fs.closeSync;
  let exportDescriptor;
  let exportOpenCount = 0;
  let firstCloseFailurePid;
  let priorDescendantGoneBeforeRetry = false;
  let injectedCloseFailure = false;
  let closeFailureResult;
  try {
    fs.openSync = function (target, ...args) {
      if (path.basename(String(target)).startsWith("opencode-export-")) {
        exportOpenCount += 1;
        if (exportOpenCount > 1 && firstCloseFailurePid) {
          try { process.kill(firstCloseFailurePid, 0); } catch (error) { if (error.code === "ESRCH") priorDescendantGoneBeforeRetry = true; else throw error; }
        }
      }
      const opened = originalOpenSync.call(fs, target, ...args);
      if (path.basename(String(target)).startsWith("opencode-export-")) exportDescriptor = opened;
      return opened;
    };
    fs.closeSync = function (descriptor, ...args) {
      if (descriptor === exportDescriptor && !injectedCloseFailure) {
        const deadline = Date.now() + 2_000;
        while (!fs.existsSync(closeFailurePidFile) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        injectedCloseFailure = true;
        if (fs.existsSync(closeFailurePidFile)) firstCloseFailurePid = Number(fs.readFileSync(closeFailurePidFile, "utf8"));
        const error = new Error("simulated export descriptor close failure");
        error.code = "EIO";
        throw error;
      }
      return originalCloseSync.call(fs, descriptor, ...args);
    };
    closeFailureResult = (await attempt("export-close-failure", {
      extraEnv: {
        FAKE_OPENCODE_PIDFILE: closeFailurePidFile,
        FAKE_OPENCODE_EXPORT_COUNTER: path.join(root, "export-close-failure-count"),
      },
    })).result;
    const closeFailurePid = Number(fs.readFileSync(closeFailurePidFile, "utf8"));
    let closeFailureDescendantAlive = true;
    try { process.kill(closeFailurePid, 0); } catch (error) { if (error.code === "ESRCH") closeFailureDescendantAlive = false; else throw error; }
    assert.equal(closeFailureDescendantAlive, false, "a post-spawn descriptor-close failure still reaps exporter descendants before settling");
    assert.equal(priorDescendantGoneBeforeRetry, true, "a retry cannot start until the earlier exporter group is reaped");
    assert.equal(fs.readFileSync(path.join(root, "export-close-failure-count"), "utf8").trim().split("\n").length, 2, "a safe retry may proceed after exporter-group cleanup completes");
    assert.equal(closeFailureResult.identityExport.available, true, "the bounded retry can still recover host identity after cleanup");
  } finally {
    fs.openSync = originalOpenSync;
    fs.closeSync = originalCloseSync;
    if (firstCloseFailurePid) {
      try { process.kill(firstCloseFailurePid, "SIGKILL"); } catch {}
    }
    if (fs.existsSync(closeFailurePidFile)) {
      try { process.kill(Number(fs.readFileSync(closeFailurePidFile, "utf8")), "SIGKILL"); } catch {}
    }
  }
  assert.equal(injectedCloseFailure, true, "the exporter descriptor close failure was exercised after its descendant started");
  const boundedExport = (await attempt("export-growth", { maxExportBytes: 1_024 })).result;
  assert.equal(boundedExport.identity.verified, false);
  assert.ok(boundedExport.identityExportDiagnostic.outputBytes <= 1_024, JSON.stringify({ message: "the private export file never exceeds its configured write limit", diagnostic: boundedExport.identityExportDiagnostic }));
  assert.equal(boundedExport.identityExportDiagnostic.errorCode, "too-large", JSON.stringify({ message: "oversized exports are stopped while being written", diagnostic: boundedExport.identityExportDiagnostic }));
  const exporterPidFile = path.join(root, "export-grandchild.pid");
  const descendantExport = (await attempt("export-grandchild", { extraEnv: { FAKE_OPENCODE_PIDFILE: exporterPidFile } })).result;
  assert.ok(descendantExport.identityExportDiagnostic?.phase !== "export-process-group", "export only settles after its process group has been reaped");
  const exporterPid = Number(fs.readFileSync(exporterPidFile, "utf8"));
  let exporterAlive = true;
  try { process.kill(exporterPid, 0); } catch (error) { if (error.code === "ESRCH") exporterAlive = false; else throw error; }
  assert.equal(exporterAlive, false, "an exporter descendant that ignores SIGTERM is killed before runWorker settles");
  const workerPidFile = path.join(root, "worker-grandchild.pid");
  const workerDescendant = (await attempt("worker-grandchild", { extraEnv: { FAKE_OPENCODE_PIDFILE: workerPidFile } })).result;
  assert.equal(workerDescendant.status, "candidate-ready");
  const workerPid = Number(fs.readFileSync(workerPidFile, "utf8"));
  let workerDescendantAlive = true;
  try { process.kill(workerPid, 0); } catch (error) { if (error.code === "ESRCH") workerDescendantAlive = false; else throw error; }
  assert.equal(workerDescendantAlive, false, "the worker process group is reaped before a candidate is accepted");
  const originalRmSync = fs.rmSync;
  let configCleanupResult;
  try {
    fs.rmSync = function (target, ...args) {
      if (path.basename(String(target)).startsWith("ai-os-worker-config-")) {
        const error = new Error("simulated private config cleanup failure");
        error.code = "EACCES";
        throw error;
      }
      return originalRmSync.call(fs, target, ...args);
    };
    configCleanupResult = (await attempt("implement")).result;
  } finally {
    fs.rmSync = originalRmSync;
  }
  assert.equal(configCleanupResult.status, "incomplete", "failure to remove private worker credentials withholds the candidate");
  assert.match(configCleanupResult.problems.join(" "), /credential directory could not be removed/);
  const wrongSessionExport = (await attempt("export-wrong-session")).result;
  assert.equal(wrongSessionExport.identity.verified, false, "identity is not accepted from a mismatched session export");
  assert.equal(wrongSessionExport.identityExportDiagnostic.phase, "export-session");
  assert.equal(identityFromExport({ messages: [
    { info: { role: "assistant", modelID: "glm-5.3", providerID: "digitalocean" } },
    { info: { role: "assistant" } },
  ] }).verified, false, "every assistant turn must carry host model metadata");

  // The packet hash covers checks and limits, not only the prompt.
  const variantPacket = (await attempt("implement", { limits: { wallMs: 19_000 } })).runPacket;
  assert.notEqual(variantPacket.packetHash, packet.packetHash);

  // Caller env cannot override isolation variables.
  fs.writeFileSync(log, "");
  await attempt("implement", { extraEnv: { OPENCODE_CONFIG: "/tmp/evil.json", XDG_CONFIG_HOME: "/tmp/evil", HOME: "/tmp/evil" } });
  const isolatedRun = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((entry) => entry.args[0] === "run");
  assert.deepEqual(isolatedRun.config.enabled_providers, ["digitalocean"], "the private config was loaded, not the caller's");

  // A pre-aborted signal never launches the worker.
  fs.writeFileSync(log, "");
  const preAborted = new AbortController();
  preAborted.abort();
  const notStarted = (await attempt("implement", { signal: preAborted.signal })).result;
  assert.equal(notStarted.status, "interrupted");
  assert.equal(notStarted.started, false);
  assert.equal(fs.readFileSync(log, "utf8").trim(), "", "no process was spawned");

  // A missing binary is a typed failure, not a coordinator crash.
  const missing = await runWorker({ packet, workspace: prepareWorkspace({ sourceRepo: source, baseCommit, root }), model: "glm-5.3", executor: createProcessExecutor({ binary: path.join(root, "no-such-opencode") }), root });
  assert.equal(missing.status, "incomplete");
  assert.match(missing.problems[0], /could not start/);
  const stagePathCanary = path.join(root, "AUTH_SECRET_CANARY_123", "missing-auth.json");
  const stagingFailure = await runWorker({
    packet,
    workspace: prepareWorkspace({ sourceRepo: source, baseCommit, root }),
    model: "glm-5.3",
    executor: createProcessExecutor({ binary: process.execPath, prefixArgs: [fakeOpenCode], authFile: stagePathCanary, authProviders: ["digitalocean"] }),
    root,
  });
  assert.equal(stagingFailure.status, "incomplete");
  assert.ok(!JSON.stringify(stagingFailure.problems).includes("AUTH_SECRET_CANARY_123"));

  // After a run settles, a late abort sends no signal to the old process group.
  const lateAbort = new AbortController();
  const settledRun = (await attempt("implement", { signal: lateAbort.signal })).result;
  assert.equal(settledRun.status, "candidate-ready");
  const realKill = process.kill;
  let lateSignals = 0;
  process.kill = (...args) => {
    lateSignals += 1;
    return realKill.apply(process, args);
  };
  lateAbort.abort();
  await new Promise((resolve) => setTimeout(resolve, 50));
  process.kill = realKill;
  assert.equal(lateSignals, 0);

  // Checks that rewrite files are rejected.
  const mutating = (await attempt("implement", { checks: [{ command: ["node", "-e", "require('fs').appendFileSync('src/slugify.mjs', '// formatted\\n')"], timeoutMs: 10_000 }] })).result;
  assert.equal(mutating.status, "rejected");
  assert.match(mutating.problems[0], /checks modified the workspace/);

  // Timeout kills tool subprocesses in the worker's process group.
  const pidFile = path.join(root, "grandchild.pid");
  const hung = (await attempt("spawn-grandchild", { limits: { wallMs: 500 }, extraEnv: { FAKE_OPENCODE_PIDFILE: pidFile } })).result;
  assert.equal(hung.status, "incomplete");
  const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.throws(() => process.kill(grandchild, 0), /ESRCH/, "the tool subprocess was stopped with the worker");

  // Unit-level contracts.
  assert.equal(identityFromExport({ messages: [{ info: { role: "assistant", modelID: "glm-5.3", providerID: "digitalocean" } }, { info: { role: "assistant", modelID: "kimi-k3", providerID: "digitalocean" } }] }).verified, false, "mixed models are not one identity");
  assert.equal(identityFromExport({ messages: [{ info: { role: "user", modelID: "kimi-k3", providerID: "digitalocean" } }], parts: [{ modelID: "kimi-k3", providerID: "digitalocean" }] }).verified, false, "user/tool payloads cannot supply identity");
  const listedSessions = JSON.stringify([
    { id: "old", directory: "/tmp/work", time: { updated: 99 } },
    { id: "wrong", directory: "/tmp/other", time: { updated: 100 } },
    { id: "right", directory: "/tmp/work", time: { updated: 2 } },
  ]);
  assert.equal(sessionIdFromList(listedSessions, "/tmp/work", { excludeIds: ["old"] }), "right", "fallback binds only to a session absent from the pre-run snapshot");
  assert.equal(sessionIdFromList(listedSessions, "/tmp/work", { excludeIds: ["old", "right"] }), null, "ambiguous or old sessions are never selected");
  const parsed = parseOpenCodeEvents('{"type":"step_start","sessionID":"s"}\nnot json\n{"type":"step_finish","sessionID":"s","part":{"reason":"stop","tokens":{"input":1}}}\n');
  assert.equal(parsed.malformedLines, 1);
  assert.equal(parsed.completed, true);
  const safeDiagnostics = safeWorkerDiagnostics({
    tools: [{ tool: "write", status: "completed", input: { path: "tmp-secret.txt", content: "PRIVATE" } }, { tool: "odd tool", status: "running", input: "PRIVATE" }],
    errors: [{ name: "APIError", message: "PRIVATE" }],
    usage: { input: 1200, output: 300, reasoning: 100, cacheRead: 40, cacheWrite: 0, costUsd: 0.0042, reported: true },
  });
  assert.deepEqual(safeDiagnostics.toolEvents, [{ tool: "write", status: "completed" }, { tool: null, status: "running" }]);
  assert.deepEqual(safeDiagnostics.errorNames, ["APIError"]);
  assert.equal(safeDiagnostics.usage.opencodeReportedCostUsd, 0.0042);
  assert.equal(JSON.stringify(safeDiagnostics).includes("PRIVATE"), false, "worker input/output text is not copied to live diagnostics");
  assert.deepEqual(opencodeArgs({ model: "m", workspace: { dir: "/w" }, packet }).slice(0, 4), ["run", "--format", "json", "--pure"]);
  assert.deepEqual(opencodeArgs({ model: "m", workspace: { dir: "/w" }, packet }).slice(4, 6), ["--auto", "-m"]);
  assert.deepEqual(opencodeArgs({ model: "m", workspace: { dir: "/w" }, packet }).slice(7, 9), ["--agent", "build"]);
  const scopedConfig = workerOpenCodeConfig({ model: "m", permittedPaths: ["src/**", "public/*.js"] });
  assert.deepEqual(scopedConfig.mcp, {});
  assert.equal(scopedConfig.permission.bash, "deny", "the staged provider credential must not be exposed to shell tools");
  assert.equal(scopedConfig.permission.external_directory["*"], "deny", "worker tools cannot read sibling credential staging directories");
  assert.equal(scopedConfig.permission.edit["*"], "deny", "edits are denied unless explicitly within the packet scope");
  assert.equal(scopedConfig.permission.edit["src/**"], "allow", "recursive permitted paths may be edited");
  assert.equal(scopedConfig.permission.edit["public/*.js"], "allow", "file globs in the packet may be edited");
  assert.equal(scopedConfig.permission.edit["public/*/*.js"], "deny", "OpenCode wildcards cannot widen a single-directory packet glob");
  assert.deepEqual(scopedConfig.provider.digitalocean.models.m.limit, { context: 65_536, output: 8_192 });
  assert.equal(scopedConfig.agent.build.steps, 20, "the worker has a bounded agentic-step budget");
  assert.throws(() => workerOpenCodeConfig({ model: "m", permittedPaths: ["../outside/**"] }), /unsafe permitted path/);
  const credentialPath = "/tmp/isolated-worker/.local/share/opencode/auth.json";
  const credentialRules = workerOpenCodeConfig({ model: "m", credentialPath, permittedPaths: packet.permittedPaths }).permission;
  for (const action of ["read", "edit", "glob", "grep"]) {
    assert.equal(credentialRules[action][credentialPath], "deny", `${action} cannot access the staged provider credential`);
    assert.equal(credentialRules[action][`${credentialPath}*`], "deny", `${action} cannot access credential path variants`);
  }
  assert.ok(opencodeArgs({ model: "m", workspace: { dir: "/w" }, packet, variant: "max" }).includes("max"));
  assert.ok(WORKER_RESULT_STATUSES.includes("interrupted"));
  assert.deepEqual(collectPatch(prepareWorkspace({ sourceRepo: source, baseCommit, root }).dir, { baseCommit, permittedPaths: ["src/**"] }).problem, "no changes produced");
  assert.equal(runChecks(workspace.dir, [{ command: ["node", "-e", "process.exit(3)"], timeoutMs: 5_000 }])[0].exitCode, 3);

  // A project-level OpenCode config in the snapshot is refused.
  const configured = path.join(root, "configured-project");
  fs.cpSync(source, configured, { recursive: true });
  fs.writeFileSync(path.join(configured, "opencode.json"), '{ "permission": { "bash": "allow" } }\n');
  git(configured, "-c", "user.email=l@x", "-c", "user.name=l", "add", ".");
  git(configured, "-c", "user.email=l@x", "-c", "user.name=l", "commit", "-qm", "config");
  assert.throws(() => prepareWorkspace({ sourceRepo: configured, baseCommit: git(configured, "rev-parse", "HEAD"), root }), /project OpenCode config/);

  // Supervised run: permit -> session start -> worker -> settle; cancel reaches the process.
  const fixture = dispatchFixture();
  const route = makeRoute("glm-5.3");
  const session = createSession({ dispatcher: fixture.dispatcher, now: () => fixture.clock.now });
  const permit = fixture.dispatcher.permit(fixture.request(route));
  const abort = new AbortController();
  session.register({ attemptId: "w1", permitId: permit.id, routeId: route.id, deadline: fixture.clock.now + 60_000, leaseExpiresAt: fixture.clock.now + 60_000, cancel: () => abort.abort() });
  assert.deepEqual(session.start("w1"), { ok: true });
  const supervised = await runWorker({ packet, workspace: prepareWorkspace({ sourceRepo: source, baseCommit, root }), model: "glm-5.3", executor: executorFor("implement"), signal: abort.signal, root });
  assert.equal(supervised.status, "candidate-ready");
  session.finish("w1", { outcome: "success", usage: { tokens: supervised.usage.input + supervised.usage.output, credits: supervised.usage.costUsd } });

  const missingEventSession = await attempt("no-session-id", { extraEnv: { FAKE_OPENCODE_SESSION_LIST_COUNTER: path.join(root, "no-session-id-list-count") } });
  assert.equal(missingEventSession.result.status, "candidate-ready");
  assert.equal(missingEventSession.result.identity?.observedModel, "glm-5.3", JSON.stringify({ event: missingEventSession.result.eventSummary, export: missingEventSession.result.identityExport, candidates: missingEventSession.result.identityCandidates }));
  assert.equal(missingEventSession.result.identityExport.available, true, "host-listed matching session restores export-based identity");
  assert.equal(fixture.dispatcher.permits().find((item) => item.id === permit.id).state, "success");
  const permit2 = fixture.dispatcher.permit(fixture.request(route));
  const abort2 = new AbortController();
  session.register({ attemptId: "w2", permitId: permit2.id, routeId: route.id, deadline: fixture.clock.now + 60_000, leaseExpiresAt: fixture.clock.now + 60_000, cancel: () => abort2.abort() });
  session.start("w2");
  const pending = runWorker({ packet, workspace: prepareWorkspace({ sourceRepo: source, baseCommit, root }), model: "glm-5.3", executor: executorFor("hang"), signal: abort2.signal, root });
  setTimeout(() => session.cancel(), 150);
  assert.equal((await pending).status, "interrupted");
  assert.equal(fixture.dispatcher.permits().find((item) => item.id === permit2.id).state, "uncertain", "cancelled work stays uncertain until reconciled");
} finally {
  delete process.env.AI_OS_CANARY_SECRET;
  fs.rmSync(root, { recursive: true, force: true });
}

console.log("worker fixtures passed (fake OpenCode binary; no model calls)");
