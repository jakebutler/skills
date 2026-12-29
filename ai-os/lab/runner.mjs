// Isolated qualification runner (L00): disposable candidate workspaces, exact
// submitted-source transfer and a clean evaluator. Local and network-free by
// construction for bundled tasks; OS-level network isolation (Docker/Harbor) is a
// later adapter. Task layout follows Harbor's (instruction.md, participant scaffold,
// hidden tests/ and solution/) so tasks can later run under Harbor too.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scopeKey } from "../packages/backend/convex/lib/core.js";

export const EVAL_DIR = ".eval";
const HIDDEN_TASK_DIRS = ["tests", "solution", "broken"];
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

function git(cwd, args, options = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "lab", GIT_AUTHOR_EMAIL: "lab@invalid", GIT_COMMITTER_NAME: "lab", GIT_COMMITTER_EMAIL: "lab@invalid" },
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}

function dirHash(directory) {
  const hash = crypto.createHash("sha256");
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        hash.update(path.relative(directory, full));
        hash.update("\0");
        // Executable bits change how checks run, so they are part of the identity.
        hash.update((fs.statSync(full).mode & 0o111).toString(8));
        hash.update("\0");
        hash.update(fs.readFileSync(full));
        hash.update("\0");
      }
    }
  };
  walk(directory);
  return `sha256:${hash.digest("hex")}`;
}

export function loadTask(taskDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(taskDir, "task.json"), "utf8"));
  const errors = [];
  if (!manifest.id || !manifest.version) errors.push("task needs id and version");
  if (!fs.existsSync(path.join(taskDir, "instruction.md"))) errors.push("task needs instruction.md");
  if (!fs.existsSync(path.join(taskDir, "participant"))) errors.push("task needs a participant/ scaffold");
  if (!fs.existsSync(path.join(taskDir, "tests"))) errors.push("task needs evaluator-owned tests/");
  if (!Array.isArray(manifest.checks) || !manifest.checks.length) errors.push("task needs declared checks");
  for (const check of manifest.checks ?? []) {
    if (!Array.isArray(check.command) || !Number.isInteger(check.timeoutMs) || check.timeoutMs <= 0 || !Number.isInteger(check.minTests) || check.minTests < 1 || !check.countPattern) {
      errors.push(`check ${check.name}: needs argv command, positive finite timeout, minTests >= 1 and countPattern`);
    }
  }
  if (!Number.isInteger(manifest.limits?.wallMs) || manifest.limits.wallMs <= 0) errors.push("task needs a positive integer limits.wallMs");
  if (errors.length) throw new Error(errors.join("; "));
  const identity = {
    id: manifest.id,
    version: manifest.version,
    participantHash: dirHash(path.join(taskDir, "participant")),
    evaluatorHash: dirHash(path.join(taskDir, "tests")),
    instructionHash: `sha256:${sha256(fs.readFileSync(path.join(taskDir, "instruction.md")))}`,
    manifestHash: `sha256:${sha256(JSON.stringify(manifest))}`,
  };
  // One digest over the complete task contract binds submissions to it.
  return { dir: taskDir, manifest, identity: { ...identity, taskDigest: `sha256:${sha256(JSON.stringify(identity))}` } };
}

function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true, errorOnExist: false });
}

function initRepo(dir) {
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", "baseline"]);
  return { commit: git(dir, ["rev-parse", "HEAD"]).trim(), tree: git(dir, ["rev-parse", "HEAD^{tree}"]).trim() };
}

// Candidate gets only the brief and the participant scaffold, in a fresh git repo.
export function prepareCandidate(task, { root = os.tmpdir(), trial } = {}) {
  const dir = fs.mkdtempSync(path.join(root, `lab-${task.manifest.id}-candidate-`));
  copyTree(path.join(task.dir, "participant"), dir);
  fs.copyFileSync(path.join(task.dir, "instruction.md"), path.join(dir, "INSTRUCTION.md"));
  for (const hidden of [...HIDDEN_TASK_DIRS, EVAL_DIR, "task.json"]) {
    if (fs.existsSync(path.join(dir, hidden))) throw new Error(`candidate workspace must not contain ${hidden}`);
  }
  const base = initRepo(dir);
  // Only campaign/arm/trial come from the caller; project and audience are fixed.
  const namespace = trial ? labNamespace({ campaign: trial.campaign, arm: trial.arm, trial: trial.trial, projectId: task.manifest.id, audience: "participant" }) : null;
  return { dir, baseCommit: base.commit, baseTree: base.tree, taskIdentity: task.identity, namespace };
}

// Evaluator-owned export: commit whatever the candidate left, then diff from base.
export function exportSubmission(candidate) {
  git(candidate.dir, ["add", "-A"]);
  git(candidate.dir, ["commit", "-q", "--allow-empty", "-m", "submission"]);
  const head = git(candidate.dir, ["rev-parse", "HEAD"]).trim();
  const patch = git(candidate.dir, ["diff", "--binary", "--no-color", candidate.baseCommit, head]);
  // --no-renames lists both sides of a rename, so a moved protected file is visible.
  const files = git(candidate.dir, ["diff", "--name-only", "--no-renames", candidate.baseCommit, head]).split("\n").filter(Boolean);
  return {
    taskId: candidate.taskIdentity.id,
    taskDigest: candidate.taskIdentity.taskDigest,
    participantHash: candidate.taskIdentity.participantHash,
    baseTree: candidate.baseTree,
    headTree: git(candidate.dir, ["rev-parse", `${head}^{tree}`]).trim(),
    patch,
    patchHash: sha256(patch),
    files,
  };
}

function isProtected(file, manifest) {
  const normalized = file.replace(/^\.\//, "");
  return normalized === EVAL_DIR || normalized.startsWith(`${EVAL_DIR}/`) || (manifest.protectedPaths ?? []).some((prefix) => normalized === prefix || normalized.startsWith(prefix));
}

function countTests(output, pattern) {
  const match = new RegExp(pattern, "m").exec(output);
  return match ? Number(match[1]) : 0;
}

function evaluatorOutputExcerpt(output) {
  const lines = String(output).split(/\r?\n/);
  const failures = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^not ok \d+(?:\s|$)/.test(lines[index])) continue;
    let start = index;
    for (let previous = index - 1; previous >= Math.max(0, index - 3); previous -= 1) {
      if (/^# Subtest:/.test(lines[previous])) {
        start = previous;
        break;
      }
      if (/^(?:ok|not ok) \d+/.test(lines[previous])) break;
    }
    let end = index + 1;
    while (end < lines.length && !/^# Subtest:|^1\.\.|^# (?:tests|pass|fail|cancelled|skipped|todo)\b/.test(lines[end])) end += 1;
    const relevant = lines.slice(start, end)
      .filter((line) => /^# Subtest:|^# \[diagnostic\]|^not ok \d+|^[\t ]+/.test(line))
      .map((line) => line.length > 500 ? `${line.slice(0, 500)}…[line truncated]` : line);
    failures.push(relevant.join("\n").slice(0, 1_400));
  }
  if (!failures.length) return String(output).slice(-2_000);

  const totals = lines.filter((line) => /^# (?:tests|pass|fail|cancelled|skipped|todo)\b/.test(line));
  const suffix = totals.length ? `\n\nTest totals:\n${totals.join("\n")}` : "";
  const limit = 6_000;
  let excerpt = "Evaluator failure details (bounded):\n";
  let included = 0;
  for (const failure of failures) {
    const separator = included ? "\n\n" : "";
    const room = limit - excerpt.length - suffix.length - separator.length;
    if (room < 120) break;
    excerpt += `${separator}${failure.slice(0, room)}`;
    included += 1;
  }
  if (included < failures.length) excerpt += `\n\n${failures.length - included} additional failure block(s) omitted by the ${limit}-character diagnostic limit.`;
  return `${excerpt.slice(0, limit - suffix.length)}${suffix}`;
}

// Rebuild the submission in a clean evaluator from the pristine scaffold, verify
// its identity, add evaluator-owned tests and run the declared checks.
export function evaluate(loadedTask, submission, { root = os.tmpdir(), keep = false } = {}) {
  // Re-read the task at grading time: a task edited since the candidate started
  // (tests, instruction, manifest, modes) is a different contract.
  let task;
  try {
    task = loadTask(loadedTask.dir);
  } catch (error) {
    return { taskIdentity: loadedTask.identity, submission: null, checks: [], status: "rejected", problems: [`task no longer loads: ${error.message}`] };
  }
  if (task.identity.taskDigest !== loadedTask.identity.taskDigest) {
    return { taskIdentity: task.identity, submission: null, checks: [], status: "rejected", problems: ["task changed since it was loaded; reload and rerun"] };
  }
  const result = { taskIdentity: task.identity, submission: submission ? { headTree: submission.headTree, patchHash: submission.patchHash } : null, checks: [], status: "error", problems: [] };
  const fail = (problem) => ({ ...result, status: "rejected", problems: [problem] });
  if (!submission || typeof submission.patch !== "string") return fail("no submitted artifact");
  if (submission.taskId !== task.identity.id || submission.participantHash !== task.identity.participantHash || submission.taskDigest !== task.identity.taskDigest) {
    return fail("submission belongs to a different task, version or scaffold");
  }
  if (sha256(submission.patch) !== submission.patchHash) return fail("patch does not match its hash");
  const touched = submission.files.filter((file) => isProtected(file, task.manifest));
  if (touched.length) return fail(`submission modifies evaluator-owned paths: ${touched.join(", ")}`);

  const dir = fs.mkdtempSync(path.join(root, `lab-${task.manifest.id}-evaluator-`));
  try {
    copyTree(path.join(task.dir, "participant"), dir);
    fs.copyFileSync(path.join(task.dir, "instruction.md"), path.join(dir, "INSTRUCTION.md"));
    const base = initRepo(dir);
    if (base.tree !== submission.baseTree) return fail("submission base differs from the pristine scaffold");
    if (submission.patch.trim()) {
      const patchFile = path.join(dir, "..", `${path.basename(dir)}.patch`);
      fs.writeFileSync(patchFile, submission.patch);
      try {
        git(dir, ["apply", "--index", "--binary", patchFile]);
      } catch (error) {
        return fail(`patch does not apply to the scaffold: ${String(error.stderr ?? error.message).slice(0, 300)}`);
      } finally {
        fs.rmSync(patchFile, { force: true });
      }
      git(dir, ["commit", "-q", "-m", "submission"]);
    }
    const rebuiltTree = git(dir, ["rev-parse", "HEAD^{tree}"]).trim();
    if (rebuiltTree !== submission.headTree) return fail("rebuilt source does not match the submitted tree");
    copyTree(path.join(task.dir, "tests"), path.join(dir, EVAL_DIR));
    // The copied evaluator must be exactly the identity the submission was bound to.
    if (dirHash(path.join(dir, EVAL_DIR)) !== task.identity.evaluatorHash) return fail("evaluator tests changed during grading");
    let allPassed = true;
    // Task-wide wall clock: each check gets at most the remaining time.
    const deadline = Date.now() + task.manifest.limits.wallMs;
    for (const check of task.manifest.checks) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        allPassed = false;
        result.checks.push({ name: check.name, command: check.command.join(" "), exitCode: null, timedOut: true, tests: 0, minTests: check.minTests, passed: false, problem: "task wall-clock limit exhausted before this check" });
        continue;
      }
      const run = spawnSync(check.command[0], check.command.slice(1), {
        cwd: dir,
        encoding: "utf8",
        timeout: Math.min(check.timeoutMs, remaining),
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          NODE_OPTIONS: "",
          NO_PROXY: "*",
          // Evaluator-only tooling (e.g. a browser driver) lives outside the candidate tree.
          ...(task.manifest.evaluatorTools?.length ? { AI_OS_EVAL_TOOLS: path.resolve(import.meta.dirname, "evaluator-tools/node_modules") } : {}),
          ...(task.manifest.evaluatorTools?.length && process.env.AI_OS_CHROME_CHANNEL ? { AI_OS_CHROME_CHANNEL: process.env.AI_OS_CHROME_CHANNEL } : {}),
        },
        maxBuffer: 16 * 1024 * 1024,
      });
      const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
      const timedOut = run.error?.code === "ETIMEDOUT" || run.signal === "SIGTERM";
      const tests = countTests(output, check.countPattern);
      const passed = !timedOut && run.status === 0 && tests >= check.minTests;
      if (!passed) allPassed = false;
      result.checks.push({
        name: check.name,
        command: check.command.join(" "),
        exitCode: run.status,
        timedOut,
        tests,
        minTests: check.minTests,
        passed,
        outputExcerpt: evaluatorOutputExcerpt(output),
        ...(tests < check.minTests && !timedOut ? { problem: `collected ${tests} tests; ${check.minTests} required` } : {}),
      });
    }
    return { ...result, status: allPassed ? "passed" : "failed", evaluatorTree: rebuiltTree };
  } finally {
    if (!keep) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Reference and seeded-broken solutions are overlays on the scaffold (evaluator-only).
export function submissionFromOverlay(task, overlayDir, options) {
  const candidate = prepareCandidate(task, options);
  try {
    copyTree(overlayDir, candidate.dir);
    return exportSubmission(candidate);
  } finally {
    fs.rmSync(candidate.dir, { recursive: true, force: true });
  }
}

// Coding-agent memory for a trial lives in its own scope (S05a scope key).
export function labNamespace({ projectId, campaign, arm, trial, audience = "participant" }) {
  const scope = { projectId, lab: { campaign, arm, trial }, audience };
  return { scope, scopeKey: scopeKey(scope) };
}
