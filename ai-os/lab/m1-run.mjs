// M1 on a lab task: the complete Codex + DO feature loop on an isolated scaffold,
// then grading of the frozen candidate in the clean evaluator (hidden tests).
// Loop readiness (checks + required review) and task success (evaluator) are
// reported separately: one never stands in for the other.
import crypto from "node:crypto";
import fs from "node:fs";
import { buildWorkerPacket, runFeatureLoop } from "../packages/runtime/src/index.mjs";
import { evaluate, loadTask, prepareCandidate } from "./runner.mjs";

export async function runLabTask({ taskDir, root, trial, loop, exposureLedger, executionWallMs = null, maxRepairs = 1 }) {
  if (!trial?.campaign || !trial?.arm || !trial?.trial) throw new Error("runLabTask needs a campaign/arm/trial");
  if (!exposureLedger) throw new Error("runLabTask needs an exposure ledger path");
  const task = loadTask(taskDir);
  const coordinator = task.manifest.coordinator;
  if (!coordinator) throw new Error(`${task.identity.id} has no coordinator settings`);
  const wallMs = executionWallMs ?? task.manifest.limits.wallMs;
  if (!Number.isInteger(wallMs) || wallMs <= 0) throw new Error("runLabTask executionWallMs must be a positive integer");
  const scaffold = prepareCandidate(task, { root, trial });
  const brief = fs.readFileSync(`${taskDir}/instruction.md`, "utf8");
  const taskImplementationPaths = {
    "be-01-build": ["src/server.mjs"],
    "ag-01-build": ["src/pipeline.mjs"],
  };
  const permittedPaths = taskImplementationPaths[task.identity.id] ?? coordinator.permittedPaths;
  const packet = buildWorkerPacket({
    goal: brief,
    contract: "The brief is the full contract. Protected files must not change.",
    exclusions: [`do not modify ${task.manifest.protectedPaths.join(", ")}`],
    permittedPaths,
    focusedChecks: coordinator.focusedChecks,
    limits: { wallMs },
    stopConditions: ["the brief is contradictory or requires network access"],
    instructions: [
      "Do not create helper, smoke, test, config or scratch files. Change only the implementation file(s) listed under 'You may edit only'.",
      ...(Array.isArray(loop.guidance) ? loop.guidance : []),
    ],
  });
  // Record exposure durably before anything is dispatched: once a model has seen this
  // task version it is no longer untouched for formal comparisons.
  const exposure = { taskId: task.identity.id, taskDigest: task.identity.taskDigest, trial, kind: "development-smoke", at: new Date().toISOString() };
  const descriptor = fs.openSync(exposureLedger, "a");
  try {
    fs.writeSync(descriptor, `${JSON.stringify(exposure)}\n`);
    fs.fsyncSync(descriptor); // durable before any model sees the task
  } finally {
    fs.closeSync(descriptor);
  }
  const evaluations = [];
  const candidateEvaluator = (candidate) => {
    const submission = {
      taskId: task.identity.id,
      taskDigest: task.identity.taskDigest,
      participantHash: task.identity.participantHash,
      baseTree: scaffold.baseTree,
      headTree: candidate.headTree,
      patch: candidate.patch,
      patchHash: crypto.createHash("sha256").update(candidate.patch).digest("hex"),
      files: candidate.changedFiles,
    };
    const result = evaluate(task, submission, { root });
    evaluations.push(result);
    return result;
  };
  const report = await runFeatureLoop({
    ...loop,
    task: { id: task.identity.id, scope: scaffold.namespace.scope, title: task.identity.id, acceptance: [`hidden evaluator for ${task.identity.id}@${task.identity.version}`] },
    packet,
    sourceRepo: scaffold.dir,
    baseCommit: scaffold.baseCommit,
    candidateEvaluator,
    maxRepairs,
    root,
  });
  const evaluation = evaluations.at(-1) ?? null;
  return {
    taskId: task.identity.id,
    category: task.manifest.category,
    // Development-smoke exposure: this task version is no longer untouched for
    // formal comparisons and must be tracked as seen.
    exposure,
    loopStatus: report.status,
    blockers: report.blockers,
    evaluation: evaluation ? {
      status: evaluation.status,
      checks: evaluation.checks.map(({ name, tests, passed, exitCode, timedOut, problem, outputExcerpt }) => ({
        name, tests, passed, exitCode, timedOut,
        ...(problem ? { problem } : {}),
        ...(!passed && outputExcerpt ? { outputExcerpt: outputExcerpt.slice(-6_000) } : {}),
      })),
      problems: evaluation.problems,
    } : null,
    execution: { wallMs, declaredWallMs: task.manifest.limits.wallMs },
    report,
  };
}
