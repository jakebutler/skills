import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluate, exportSubmission, loadTask, prepareCandidate, submissionFromOverlay } from "../../lab/runner.mjs";

// Every fixture: the reference passes, each seeded defect fails and the untouched
// scaffold fails, all in the clean evaluator. Tasks whose evaluator tooling is not
// installed are reported as not run (never counted as passing).
const lab = path.resolve(import.meta.dirname, "../../lab");
const manifest = JSON.parse(fs.readFileSync(path.join(lab, "fixtures.json"), "utf8"));
assert.deepEqual(manifest.projects.map((project) => project.category).sort(), ["agent-pipeline", "landing-page", "persistent-backend"]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-lab-fixtures-"));
const summary = [];
try {
  for (const project of manifest.projects) {
    assert.deepEqual(project.stages.map((stage) => stage.stage), ["build", "follow-up", "fresh-session"], project.id);
    for (const taskId of new Set(project.stages.map((stage) => stage.task))) {
      const taskDir = path.join(lab, "tasks", taskId);
      if (!fs.existsSync(taskDir)) {
        summary.push(`${taskId}: missing`);
        continue;
      }
      const task = loadTask(taskDir);
      assert.equal(task.manifest.category, project.category, taskId);
      const tools = task.manifest.evaluatorTools ?? [];
      const missingTools = tools.filter((tool) => !fs.existsSync(path.join(lab, "evaluator-tools", "node_modules", tool)));
      if (missingTools.length) {
        summary.push(`${taskId}: NOT RUN (evaluator tools missing: ${missingTools.join(", ")})`);
        continue;
      }
      const reference = evaluate(task, submissionFromOverlay(task, path.join(taskDir, "solution"), { root }), { root });
      assert.equal(reference.status, "passed", `${taskId} reference: ${JSON.stringify(reference.checks.map((check) => check.outputExcerpt?.slice(-600)))}`);
      const brokenDirs = fs.readdirSync(path.join(taskDir, "broken"));
      assert.ok(brokenDirs.length >= 1, `${taskId} needs at least one seeded defect`);
      for (const broken of brokenDirs) {
        const result = evaluate(task, submissionFromOverlay(task, path.join(taskDir, "broken", broken), { root }), { root });
        assert.equal(result.status, "failed", `${taskId} broken/${broken} must fail`);
      }
      assert.equal(evaluate(task, exportSubmission(prepareCandidate(task, { root })), { root }).status, "failed", `${taskId} scaffold must fail`);
      // Participant material never contains evaluator assets.
      for (const hidden of ["tests", "solution", "broken"]) assert.ok(!fs.existsSync(path.join(taskDir, "participant", hidden)));
      summary.push(`${taskId}: reference passed (${reference.checks.map((check) => check.tests).join("+")} tests), ${brokenDirs.length} defect(s) caught, scaffold fails`);
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
const missing = summary.filter((line) => line.endsWith("missing"));
assert.deepEqual(missing, [], "every declared fixture task exists");
// Required evaluator tooling that is absent makes the check incomplete, not green.
const notRun = summary.filter((line) => line.includes("NOT RUN"));
assert.deepEqual(notRun, [], "install lab/evaluator-tools (npm ci --prefix lab/evaluator-tools) so every fixture runs");
console.log(`lab fixtures: ${summary.join("; ")}`);
