import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { observeIdentity } from "./families.mjs";
import { globToRegExp } from "./instructions.mjs";

// One isolated OpenCode/DO implementation worker (S10a).
// The worker gets a disposable clone at an explicit base, a bounded packet and a
// restricted OpenCode config. Its claims are not evidence: the runner collects the
// patch itself, enforces scope and base, and runs the focused checks itself.

export const WORKER_RESULT_STATUSES = Object.freeze(["candidate-ready", "failed-checks", "incomplete", "rejected", "interrupted"]);
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "ai-os-worker", GIT_AUTHOR_EMAIL: "worker@invalid", GIT_COMMITTER_NAME: "ai-os-worker", GIT_COMMITTER_EMAIL: "worker@invalid" },
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function buildWorkerPacket({ goal, contract, exclusions = [], permittedPaths, focusedChecks, limits, stopConditions = [], instructions = [] }) {
  const errors = [];
  if (!goal) errors.push("goal required");
  if (!Array.isArray(permittedPaths) || !permittedPaths.length) errors.push("permittedPaths required");
  if (!Array.isArray(focusedChecks) || !focusedChecks.length) errors.push("focused checks required");
  for (const check of focusedChecks ?? []) {
    if (!Array.isArray(check.command) || !Number.isFinite(check.timeoutMs) || check.timeoutMs <= 0) errors.push("checks need argv and a positive timeout");
  }
  if (!Number.isFinite(limits?.wallMs) || limits.wallMs <= 0) errors.push("limits.wallMs required");
  if (errors.length) throw new Error(errors.join("; "));
  const text = [
    `# Task\n${goal}`,
    `## Contract\n${contract ?? "(see goal)"}`,
    `## You may edit only\n${permittedPaths.map((glob) => `- ${glob}`).join("\n")}`,
    exclusions.length ? `## Do not\n${exclusions.map((item) => `- ${item}`).join("\n")}` : "",
    `## Checks the coordinator will run\n${focusedChecks.map((check) => `- \`${check.command.join(" ")}\``).join("\n")}`,
    stopConditions.length ? `## Stop and report instead of guessing when\n${stopConditions.map((item) => `- ${item}`).join("\n")}` : "",
    instructions.length ? `## Required instructions\n${instructions.join("\n\n")}` : "",
    "Do not commit, push, install packages or touch files outside this workspace. Finish with a short summary of what you changed.",
  ]
    .filter(Boolean)
    .join("\n\n");
  return { goal, contract, exclusions, permittedPaths, focusedChecks, limits, stopConditions, text, packetHash: sha256(text) };
}

// Disposable clone at an exact base: the source checkout is never the workspace.
export function prepareWorkspace({ sourceRepo, baseCommit, root = os.tmpdir() }) {
  const dir = fs.mkdtempSync(path.join(root, "ai-os-worker-"));
  execFileSync("git", ["clone", "--quiet", "--no-local", sourceRepo, dir], { encoding: "utf8" });
  git(dir, ["checkout", "--quiet", "--detach", baseCommit]);
  const base = git(dir, ["rev-parse", "HEAD"]).trim();
  if (base !== git(sourceRepo, ["rev-parse", `${baseCommit}^{commit}`]).trim()) throw new Error("workspace base does not match the requested snapshot");
  git(dir, ["remote", "remove", "origin"]);
  // A project-level OpenCode config would override the worker's restricted config.
  const projectConfig = ["opencode.json", "opencode.jsonc", ".opencode"].find((name) => fs.existsSync(path.join(dir, name)));
  if (projectConfig) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`source snapshot contains ${projectConfig}; project OpenCode config would override the worker policy`);
  }
  return { dir, baseCommit: base, baseTree: git(dir, ["rev-parse", "HEAD^{tree}"]).trim() };
}

// Restricted OpenCode config for the worker. Keys checked against the OpenCode
// config docs (2026-09-26): model, enabled_providers, share, autoupdate, permission
// (edit/bash/webfetch: allow|ask|deny), mcp, plugin. Configs merge (global < custom
// OPENCODE_CONFIG < project), so the executor isolates the global config directory
// and workspaces with their own project config are refused. Enforcement is host
// behavior that still needs live qualification; the runner re-checks scope itself.
export function workerOpenCodeConfig({ model }) {
  return {
    $schema: "https://opencode.ai/config.json",
    model: `digitalocean/${model}`,
    enabled_providers: ["digitalocean"],
    autoupdate: false,
    share: "disabled",
    permission: { edit: "allow", bash: "ask", webfetch: "deny" },
    mcp: {},
    plugin: [],
  };
}

export function opencodeArgs({ model, workspace, packet }) {
  return ["run", "--format", "json", "--pure", "-m", `digitalocean/${model}`, "--dir", workspace, packet.text];
}

// Parse `opencode run --format json` JSONL. Completion requires a final step_finish
// with reason "stop"; a run can exit before emitting it.
export function parseOpenCodeEvents(stdout) {
  const summary = { sessionID: null, steps: 0, finalReason: null, completed: false, tools: [], errors: [], malformedLines: 0, text: [], usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, reported: false } };
  for (const line of String(stdout).split("\n")) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      summary.malformedLines += 1;
      continue;
    }
    summary.sessionID ??= event.sessionID ?? null;
    if (event.type === "step_start") summary.steps += 1;
    else if (event.type === "text" && event.part?.text) summary.text.push(event.part.text);
    else if (event.type === "tool_use") summary.tools.push({ tool: event.part?.tool, status: event.part?.state?.status, input: event.part?.state?.input ?? null });
    else if (event.type === "error") summary.errors.push({ name: event.error?.name ?? "Error", message: event.error?.data?.message ?? "" });
    else if (event.type === "step_finish") {
      const tokens = event.part?.tokens ?? {};
      summary.usage.input += tokens.input ?? 0;
      summary.usage.output += tokens.output ?? 0;
      summary.usage.reasoning += tokens.reasoning ?? 0;
      summary.usage.cacheRead += tokens.cache?.read ?? 0;
      summary.usage.cacheWrite += tokens.cache?.write ?? 0;
      summary.usage.costUsd += event.part?.cost ?? 0;
      summary.usage.reported = true;
      summary.finalReason = event.part?.reason ?? null;
    }
  }
  summary.completed = summary.finalReason === "stop" && summary.errors.length === 0;
  return summary;
}

// Observed identity comes from the host's exported session, never from the model.
export function identityFromExport(exported, { host = "opencode" } = {}) {
  let modelID = null;
  let providerID = null;
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    if (typeof value.modelID === "string" && typeof value.providerID === "string") {
      if (modelID && (modelID !== value.modelID || providerID !== value.providerID)) {
        modelID = "mixed";
        return;
      }
      modelID = value.modelID;
      providerID = value.providerID;
    }
    for (const item of Object.values(value)) visit(item);
  };
  visit(exported);
  if (modelID === "mixed") return observeIdentity({ host, observedModel: null, evidenceSource: null });
  return observeIdentity({ host, provider: providerID, observedModel: modelID, evidenceSource: modelID ? "host-event-stream" : null });
}

function inScope(file, permittedPaths) {
  return permittedPaths.some((glob) => globToRegExp(glob).test(file));
}

// Collect the worker's actual changes: nothing the worker says is trusted.
export function collectPatch(workspace, { baseCommit, permittedPaths }) {
  const head = git(workspace, ["rev-parse", "HEAD"]).trim();
  if (head !== baseCommit) {
    return { ok: false, problem: `workspace HEAD moved from ${baseCommit.slice(0, 12)} to ${head.slice(0, 12)}; commits and checkouts are not allowed` };
  }
  git(workspace, ["add", "-A"]);
  const files = git(workspace, ["diff", "--cached", "--name-only", "--no-renames", baseCommit]).split("\n").filter(Boolean);
  const outside = files.filter((file) => !inScope(file, permittedPaths));
  const patch = git(workspace, ["diff", "--cached", "--binary", "--no-color", baseCommit]);
  const treeAfter = git(workspace, ["write-tree"]).trim();
  if (outside.length) return { ok: false, problem: `changes outside permitted paths: ${outside.join(", ")}`, files, patch };
  if (!files.length) return { ok: false, problem: "no changes produced", files, patch };
  return { ok: true, files, patch, patchHash: sha256(patch), tree: treeAfter };
}

export function runChecks(workspace, checks) {
  return checks.map((check) => {
    const run = spawnSync(check.command[0], check.command.slice(1), { cwd: workspace, encoding: "utf8", timeout: check.timeoutMs, env: { PATH: process.env.PATH, HOME: workspace } });
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    const tests = check.countPattern ? Number(new RegExp(check.countPattern, "m").exec(output)?.[1] ?? 0) : null;
    const timedOut = run.error?.code === "ETIMEDOUT";
    const collected = check.minTests ? tests >= check.minTests : true;
    return { command: check.command.join(" "), exitCode: run.status, timedOut, tests, passed: !timedOut && run.status === 0 && collected, outputExcerpt: output.slice(-1_500) };
  });
}

// Default executor: spawn the host binary with a private, minimal environment.
export function createProcessExecutor({ binary = "opencode", prefixArgs = [], env = {} } = {}) {
  return {
    run({ args, cwd, configPath, timeoutMs, signal }) {
      return new Promise((resolve) => {
        const child = spawn(binary, [...prefixArgs, ...args], {
          cwd,
          env: { PATH: process.env.PATH, HOME: path.dirname(configPath), OPENCODE_CONFIG: configPath, XDG_CONFIG_HOME: path.dirname(configPath), ...env },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let killedBy = null;
        const stop = (reason) => {
          if (killedBy) return;
          killedBy = reason;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
        };
        const timer = setTimeout(() => stop("timeout"), timeoutMs);
        signal?.addEventListener("abort", () => stop("cancelled"), { once: true });
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ exitCode: code, stdout, stderr, killedBy });
        });
      });
    },
    exportSession({ sessionID, cwd, configPath }) {
      const run = spawnSync(binary, [...prefixArgs, "export", sessionID], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: path.dirname(configPath), OPENCODE_CONFIG: configPath, XDG_CONFIG_HOME: path.dirname(configPath), ...env }, timeout: 30_000 });
      if (run.status !== 0) return null;
      try {
        return JSON.parse(run.stdout);
      } catch {
        return null;
      }
    },
  };
}

// Run the worker once. The caller supplies an already-issued, entered permit's
// abort signal; this function never reroutes or repairs by itself.
export async function runWorker({ packet, workspace, model, executor, signal, root = os.tmpdir() }) {
  const configDir = fs.mkdtempSync(path.join(root, "ai-os-worker-config-"));
  const configPath = path.join(configDir, "opencode.json");
  fs.writeFileSync(configPath, JSON.stringify(workerOpenCodeConfig({ model }), null, 2));
  try {
    const started = Date.now();
    const run = await executor.run({ args: opencodeArgs({ model, workspace: workspace.dir, packet }), cwd: workspace.dir, configPath, timeoutMs: packet.limits.wallMs, signal });
    const events = parseOpenCodeEvents(run.stdout);
    const exported = events.sessionID ? executor.exportSession({ sessionID: events.sessionID, cwd: workspace.dir, configPath }) : null;
    const identity = identityFromExport(exported);
    const base = {
      packetHash: packet.packetHash,
      baseCommit: workspace.baseCommit,
      sessionID: events.sessionID,
      identity,
      usage: events.usage,
      tools: events.tools,
      errors: events.errors,
      exitCode: run.exitCode,
      wallMs: Date.now() - started,
    };
    if (run.killedBy === "cancelled") return { ...base, status: "interrupted", problems: ["cancelled; effects and usage are uncertain"] };
    if (run.killedBy === "timeout") return { ...base, status: "incomplete", problems: ["wall-clock limit reached; result is partial"] };
    const collected = collectPatch(workspace.dir, { baseCommit: workspace.baseCommit, permittedPaths: packet.permittedPaths });
    if (!collected.ok && collected.problem.startsWith("workspace HEAD moved")) return { ...base, status: "rejected", problems: [collected.problem] };
    if (!collected.ok && collected.problem.startsWith("changes outside")) return { ...base, status: "rejected", problems: [collected.problem], files: collected.files };
    if (!events.completed || run.exitCode !== 0 || events.malformedLines) {
      return { ...base, status: "incomplete", problems: [events.completed ? `exit ${run.exitCode}` : "no final step_finish with reason stop", ...events.errors.map((error) => `${error.name}: ${error.message}`)], files: collected.files ?? [] };
    }
    if (!collected.ok) return { ...base, status: "incomplete", problems: [collected.problem] };
    const checks = runChecks(workspace.dir, packet.focusedChecks);
    return {
      ...base,
      status: checks.every((check) => check.passed) ? "candidate-ready" : "failed-checks",
      files: collected.files,
      patch: collected.patch,
      patchHash: collected.patchHash,
      tree: collected.tree,
      checks,
    };
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}
