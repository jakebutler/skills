import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildWorkerPacket,
  collectPatch,
  createProcessExecutor,
  createSession,
  identityFromExport,
  opencodeArgs,
  parseOpenCodeEvents,
  prepareWorkspace,
  runChecks,
  runWorker,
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
assert.throws(() => buildWorkerPacket({ goal: "x", permittedPaths: ["src/**"], focusedChecks: [{ command: ["true"], timeoutMs: 1_000, countPattern: /tests (\d+)/ }], limits: { wallMs: 1_000 } }), /countPattern must be a string/);

const executorFor = (scenario, extraEnv = {}) =>
  createProcessExecutor({ binary: process.execPath, prefixArgs: [fakeOpenCode], env: { FAKE_OPENCODE_SCENARIO: scenario, FAKE_OPENCODE_LOG: log, ...extraEnv } });
async function attempt(scenario, { limits, extraEnv, signal, checks } = {}) {
  const workspace = prepareWorkspace({ sourceRepo: source, baseCommit, root });
  const runPacket = limits || checks ? buildWorkerPacket({ goal: packet.goal, permittedPaths: packet.permittedPaths, focusedChecks: checks ?? packet.focusedChecks, limits: limits ?? packet.limits }) : packet;
  const result = await runWorker({ packet: runPacket, workspace, model: "glm-5.3", executor: executorFor(scenario, extraEnv), signal, root });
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
  assert.match(outside.problems[0], /outside permitted paths: package\.json/);
  const moved = (await attempt("commit")).result;
  assert.equal(moved.status, "rejected");
  assert.match(moved.problems[0], /HEAD moved/);
  const errored = (await attempt("error")).result;
  assert.equal(errored.status, "incomplete");
  assert.match(errored.problems.join(), /APIError: upstream 500/);
  const timedOut = (await attempt("hang", { limits: { wallMs: 400 } })).result;
  assert.equal(timedOut.status, "incomplete");
  assert.match(timedOut.problems[0], /wall-clock/);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  assert.equal((await attempt("hang", { signal: controller.signal })).result.status, "interrupted");
  const anonymous = (await attempt("no-identity")).result;
  assert.equal(anonymous.status, "candidate-ready");
  assert.equal(anonymous.identity.verified, false, "without host identity evidence the author stays unverified");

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
  const parsed = parseOpenCodeEvents('{"type":"step_start","sessionID":"s"}\nnot json\n{"type":"step_finish","sessionID":"s","part":{"reason":"stop","tokens":{"input":1}}}\n');
  assert.equal(parsed.malformedLines, 1);
  assert.equal(parsed.completed, true);
  assert.deepEqual(opencodeArgs({ model: "m", workspace: { dir: "/w" }, packet }).slice(0, 4), ["run", "--format", "json", "--pure"]);
  assert.deepEqual(workerOpenCodeConfig({ model: "m" }).mcp, {});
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
