import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EVAL_DIR,
  evaluate,
  exportSubmission,
  labNamespace,
  loadTask,
  prepareCandidate,
  submissionFromOverlay,
} from "../../lab/runner.mjs";

const workspace = path.resolve(import.meta.dirname, "../..");
const taskDir = path.join(workspace, "lab/tasks/demo-slugify");
const task = loadTask(taskDir);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-lab-runner-"));

try {
  assert.equal(task.identity.id, "demo-slugify");
  assert.match(task.identity.evaluatorHash, /^sha256:/);

  // The candidate sees the brief and scaffold only.
  const candidate = prepareCandidate(task, { root, trial: { campaign: "dev", arm: "A", trial: "t1" } });
  assert.ok(fs.existsSync(path.join(candidate.dir, "INSTRUCTION.md")));
  for (const hidden of ["tests", "solution", "broken", EVAL_DIR, "task.json", "ai-os-implementation"]) {
    assert.ok(!fs.existsSync(path.join(candidate.dir, hidden)), `${hidden} is not visible to the candidate`);
  }
  assert.ok(!fs.readFileSync(path.join(candidate.dir, "src/slugify.mjs"), "utf8").includes("toLowerCase"), "no reference leaks into the scaffold");

  // Known-correct reference passes; seeded broken reference fails; untouched scaffold fails.
  const reference = evaluate(task, submissionFromOverlay(task, path.join(taskDir, "solution"), { root }), { root });
  assert.equal(reference.status, "passed", JSON.stringify(reference.checks));
  assert.equal(reference.checks[0].tests, 3);
  const broken = evaluate(task, submissionFromOverlay(task, path.join(taskDir, "broken/strip-only"), { root }), { root });
  assert.equal(broken.status, "failed");
  const empty = evaluate(task, exportSubmission(prepareCandidate(task, { root })), { root });
  assert.equal(empty.status, "failed", "a no-solution baseline does not pass");

  // A real candidate edit flows through export -> clean evaluator.
  fs.copyFileSync(path.join(taskDir, "solution/src/slugify.mjs"), path.join(candidate.dir, "src/slugify.mjs"));
  const submission = exportSubmission(candidate);
  assert.deepEqual(submission.files, ["src/slugify.mjs"]);
  assert.equal(evaluate(task, submission, { root }).status, "passed");

  // Wrong or missing artifacts are never graded as the candidate.
  assert.equal(evaluate(task, null, { root }).status, "rejected");
  assert.match(evaluate(task, { ...submission, headTree: "0".repeat(40) }, { root }).problems[0], /does not match the submitted tree/);
  assert.match(evaluate(task, { ...submission, taskId: "other" }, { root }).problems[0], /different task/);
  assert.match(evaluate(task, { ...submission, taskDigest: "sha256:old-version" }, { root }).problems[0], /different task, version/);
  assert.match(evaluate(task, { ...submission, patch: `${submission.patch}\n` }, { root }).problems[0], /hash/);
  const otherScaffold = { ...submission, baseTree: "1".repeat(40) };
  assert.match(evaluate(task, otherScaffold, { root }).problems[0], /pristine scaffold/);

  // The candidate cannot edit hidden tests or protected config.
  const cheater = prepareCandidate(task, { root });
  fs.mkdirSync(path.join(cheater.dir, EVAL_DIR), { recursive: true });
  fs.writeFileSync(path.join(cheater.dir, EVAL_DIR, "slugify.test.mjs"), "// all tests removed\n");
  assert.match(evaluate(task, exportSubmission(cheater), { root }).problems[0], /evaluator-owned paths/);
  const configCheater = prepareCandidate(task, { root });
  fs.writeFileSync(path.join(configCheater.dir, "package.json"), '{ "type": "module", "scripts": {} }\n');
  assert.match(evaluate(task, exportSubmission(configCheater), { root }).problems[0], /evaluator-owned paths: package.json/);
  const renamer = prepareCandidate(task, { root });
  fs.renameSync(path.join(renamer.dir, "package.json"), path.join(renamer.dir, "package-backup.json"));
  assert.match(evaluate(task, exportSubmission(renamer), { root }).problems[0], /evaluator-owned paths: .*package\.json/, "renaming a protected file is caught");

  // Zero collected tests and timeouts are not successful verification.
  const variant = (mutate) => {
    const dir = fs.mkdtempSync(path.join(root, "task-variant-"));
    fs.cpSync(taskDir, dir, { recursive: true });
    mutate(dir);
    return loadTask(dir);
  };
  const diagnosticOutput = [
    "# Subtest: early diagnostic sentinel",
    "not ok 1 - early diagnostic sentinel",
    "# [diagnostic] early model-stage sentinel",
    "  error: EARLY_ASSERTION_SENTINEL",
    "x".repeat(2_500),
    "# Subtest: late diagnostic sentinel",
    "not ok 2 - late diagnostic sentinel",
    "  error: LATE_ASSERTION_SENTINEL",
    "# tests 2",
    "# pass 0",
    "# fail 2",
  ].join("\n");
  const diagnosticTask = variant((dir) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8"));
    manifest.checks[0] = {
      name: "diagnostic-output",
      command: ["node", "-e", `console.log(${JSON.stringify(diagnosticOutput)});process.exitCode=1`],
      timeoutMs: 5_000,
      minTests: 2,
      countPattern: "^# tests (\\d+)",
    };
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify(manifest));
  });
  const diagnosticResult = evaluate(diagnosticTask, submissionFromOverlay(diagnosticTask, path.join(diagnosticTask.dir, "solution"), { root }), { root });
  assert.equal(diagnosticResult.status, "failed");
  assert.match(diagnosticResult.checks[0].outputExcerpt, /EARLY_ASSERTION_SENTINEL/);
  assert.match(diagnosticResult.checks[0].outputExcerpt, /early model-stage sentinel/);
  assert.match(diagnosticResult.checks[0].outputExcerpt, /LATE_ASSERTION_SENTINEL/);
  assert.doesNotMatch(diagnosticResult.checks[0].outputExcerpt, /x{100}/, "large irrelevant TAP output is omitted from bounded diagnostics");
  const noTests = variant((dir) => fs.writeFileSync(path.join(dir, "tests/slugify.test.mjs"), "// nothing here\n"));
  const zero = evaluate(noTests, submissionFromOverlay(noTests, path.join(noTests.dir, "solution"), { root }), { root });
  assert.equal(zero.status, "failed");
  assert.match(zero.checks[0].problem, /collected [01] tests; 3 required/, "an empty test file (counted as one by node) cannot meet minTests");
  const slow = variant((dir) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8"));
    manifest.checks[0].command = ["node", "-e", "setTimeout(() => {}, 5000)"];
    manifest.checks[0].timeoutMs = 300;
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify(manifest));
  });
  const timedOut = evaluate(slow, submissionFromOverlay(slow, path.join(slow.dir, "solution"), { root }), { root });
  assert.equal(timedOut.status, "failed");
  assert.equal(timedOut.checks[0].timedOut, true);
  assert.throws(() => variant((dir) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8"));
    manifest.checks[0].minTests = 0;
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify(manifest));
  }), /minTests >= 1/);
  assert.throws(() => variant((dir) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8"));
    manifest.checks[0].timeoutMs = 0;
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify(manifest));
  }), /positive finite timeout/);
  // Changing the evaluator tests changes the task contract: old submissions are stale.
  const retested = variant((dir) => fs.appendFileSync(path.join(dir, "tests/slugify.test.mjs"), "// v2\n"));
  assert.notEqual(retested.identity.taskDigest, task.identity.taskDigest);
  assert.throws(() => variant((dir) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8"));
    manifest.limits.wallMs = 500.5;
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify(manifest));
  }), /positive integer limits\.wallMs/);
  // Evaluator edits after loading, including exec-bit changes, reject old submissions.
  const drifting = variant(() => {});
  const driftSubmission = submissionFromOverlay(drifting, path.join(drifting.dir, "solution"), { root });
  fs.chmodSync(path.join(drifting.dir, "tests/slugify.test.mjs"), 0o755);
  assert.notEqual(loadTask(drifting.dir).identity.taskDigest, drifting.identity.taskDigest, "file modes are part of the task identity");
  assert.match(evaluate(drifting, driftSubmission, { root }).problems[0], /task changed since it was loaded/);

  // The task-wide wall clock caps the sum of checks.
  const twoSlow = variant((dir) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8"));
    const slowCheck = { name: "slow", command: ["node", "-e", "setTimeout(() => {}, 400)"], timeoutMs: 1_000, minTests: 1, countPattern: "never" };
    manifest.checks = [slowCheck, { ...slowCheck, name: "slow-2" }];
    manifest.limits.wallMs = 500;
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify(manifest));
  });
  const walled = evaluate(twoSlow, submissionFromOverlay(twoSlow, path.join(twoSlow.dir, "solution"), { root }), { root });
  assert.equal(walled.status, "failed");
  assert.ok(walled.checks[1].timedOut, "the second check only gets the remaining wall-clock time");

  // Evaluators leave no directories behind; trials get distinct memory namespaces.
  assert.ok(!fs.readdirSync(root).some((name) => name.includes("-evaluator-")), "evaluator workspaces are cleaned up");
  assert.notEqual(labNamespace({ projectId: "p", campaign: "c", arm: "A", trial: "t1" }).scopeKey, labNamespace({ projectId: "p", campaign: "c", arm: "A", trial: "t2" }).scopeKey);
  assert.notEqual(labNamespace({ projectId: "p", campaign: "c", arm: "A", trial: "t1" }).scopeKey, labNamespace({ projectId: "p", campaign: "c", arm: "A", trial: "t1", audience: "evaluator" }).scopeKey);
  assert.deepEqual(candidate.namespace.scope.lab, { campaign: "dev", arm: "A", trial: "t1" });
  const smuggled = prepareCandidate(task, { root, trial: { campaign: "dev", arm: "A", trial: "t1", projectId: "other", audience: "evaluator" } });
  assert.deepEqual([smuggled.namespace.scope.projectId, smuggled.namespace.scope.audience], ["demo-slugify", "participant"]);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log("lab runner fixtures passed (local, network-free; Harbor/Docker adapter pending)");
