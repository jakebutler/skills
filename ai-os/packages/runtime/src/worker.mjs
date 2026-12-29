import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { observeIdentity } from "./families.mjs";
import { globToRegExp } from "./instructions.mjs";

// One isolated OpenCode/DO implementation worker (S10a).
// The worker gets a disposable clone at an explicit base, a bounded packet and a
// restricted OpenCode config. Its claims are not evidence: the runner collects the
// patch itself, enforces scope and base, and runs the focused checks itself.

export const WORKER_RESULT_STATUSES = Object.freeze(["candidate-ready", "failed-checks", "incomplete", "rejected", "interrupted"]);
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const EXPORT_GRACE_MS = 5_000;
const MAX_SESSION_EXPORT_BYTES = 64 * 1024 * 1024;
const MAX_QUARANTINED_PATCH_BYTES = 1_000_000;
const WORKER_MODEL_CONTEXT_TOKENS = 65_536;
const WORKER_MODEL_OUTPUT_TOKENS = 8_192;
const WORKER_MAX_AGENT_STEPS = 20;
function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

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
    // Patterns are strings so the packet hash binds them exactly.
    if (check.countPattern !== undefined && typeof check.countPattern !== "string") errors.push("countPattern must be a string");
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
  // The hash covers the whole execution contract (prompt, scope, checks, limits), and
  // the packet is frozen so what runs is what was hashed.
  const contractFields = structuredClone({ goal, contract: contract ?? null, exclusions, permittedPaths, focusedChecks, limits, stopConditions, text });
  return deepFreeze({ ...contractFields, packetHash: sha256(JSON.stringify(contractFields)) });
}

// Add bounded coordinator context without breaking the packet's binding between
// the exact text sent to the worker and the contract hash recorded for the call.
export function appendWorkerPacketText(packet, heading, text) {
  if (!packet || typeof packet.text !== "string" || typeof heading !== "string" || !heading.trim() || typeof text !== "string" || !text.trim()) {
    throw new Error("packet, heading and non-empty context text are required");
  }
  const { packetHash: _packetHash, ...fields } = packet;
  const contractFields = structuredClone({ ...fields, text: `${packet.text}\n\n## ${heading.trim()}\n${text.trim()}` });
  return deepFreeze({ ...contractFields, packetHash: sha256(JSON.stringify(contractFields)) });
}

// Disposable clone at an exact base: the source checkout is never the workspace.
export function prepareWorkspace({ sourceRepo, baseCommit, root = os.tmpdir() }) {
  const dir = fs.mkdtempSync(path.join(root, "ai-os-worker-"));
  execFileSync("git", ["-c", "advice.detachedHead=false", "clone", "--quiet", "--no-local", sourceRepo, dir], { encoding: "utf8" });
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
// and workspaces with their own project config are refused. Bash is denied because
// the provider credential must be staged in the child's HOME for OpenCode itself;
// auto-approved shell access would otherwise let the model read that credential.
function validateOpenCodeEditGlob(glob) {
  if (
    typeof glob !== "string" ||
    !glob ||
    glob.startsWith("/") ||
    glob.includes("\\") ||
    glob.includes("//") ||
    !/^[A-Za-z0-9._/?*-]+$/.test(glob) ||
    glob.split("/").some((part) => part === ".." || part === ".") ||
    glob === "*"
  ) {
    throw new Error(`unsafe permitted path for OpenCode edit policy: ${String(glob)}`);
  }
  const parts = glob.split("/");
  if (parts.slice(0, -1).some((part) => part !== "**" && /[*?]/.test(part))) {
    throw new Error(`unsafe permitted path for OpenCode edit policy: ${glob}`);
  }
}

function addOpenCodeEditGlob(rules, glob, effect, { narrowFileGlob = false } = {}) {
  rules[glob] = effect;
  const finalPart = glob.slice(glob.lastIndexOf("/") + 1);
  const directory = glob.slice(0, glob.lastIndexOf("/") + 1);
  // OpenCode's * matches slashes; the host's packet glob does not. Explicitly
  // deny deeper matches for single-directory filename globs so policy and the
  // host's post-run scope checker agree.
  if (narrowFileGlob && !finalPart.includes("**") && finalPart.includes("*")) {
    rules[`${directory}*/${finalPart}`] = "deny";
  }
}

export function workerOpenCodeConfig({ model, credentialPath = null, permittedPaths, workspacePath = null }) {
  if (!Array.isArray(permittedPaths) || permittedPaths.length === 0) throw new Error("worker OpenCode config needs permitted paths");
  for (const glob of permittedPaths) validateOpenCodeEditGlob(glob);
  const credentialRule = credentialPath ? { [credentialPath]: "deny", [`${credentialPath}*`]: "deny" } : {};
  const editRules = { "*": "deny" };
  for (const glob of permittedPaths) {
    const relative = glob.replace(/^\.\//, "");
    addOpenCodeEditGlob(editRules, relative, "allow", { narrowFileGlob: true });
    if (workspacePath) {
      const absolute = path.resolve(workspacePath, relative).replaceAll(path.sep, "/");
      addOpenCodeEditGlob(editRules, absolute, "allow", { narrowFileGlob: true });
    }
  }
  Object.assign(editRules, credentialRule);
  return {
    $schema: "https://opencode.ai/config.json",
    model: `digitalocean/${model}`,
    enabled_providers: ["digitalocean"],
    provider: {
      digitalocean: {
        models: {
          [model]: { limit: { context: WORKER_MODEL_CONTEXT_TOKENS, output: WORKER_MODEL_OUTPUT_TOKENS } },
        },
      },
    },
    agent: { build: { steps: WORKER_MAX_AGENT_STEPS } },
    autoupdate: false,
    share: "disabled",
    permission: {
      edit: editRules,
      read: { "*": "allow", ...credentialRule },
      glob: { "*": "allow", ...credentialRule },
      grep: { "*": "allow", ...credentialRule },
      external_directory: { "*": "deny" },
      bash: "deny",
      webfetch: "deny",
    },
    mcp: {},
    plugin: [],
  };
}

export function opencodeArgs({ model, workspace, packet, variant = "minimal" }) {
  // The worker is noninteractive. `--auto` approves only permissions not explicitly
  // denied by workerOpenCodeConfig; shell and webfetch remain denied. The host still
  // collects and scope-checks the resulting patch in the disposable workspace.
  return ["run", "--format", "json", "--pure", "--auto", "-m", `digitalocean/${model}`, "--agent", "build", "--variant", variant, "--dir", workspace, packet.text];
}

// Parse `opencode run --format json` JSONL. Completion requires a final step_finish
// with reason "stop"; a run can exit before emitting it.
export function parseOpenCodeEvents(stdout) {
  const summary = { sessionID: null, sessionIDs: [], steps: 0, finalReason: null, completed: false, tools: [], errors: [], malformedLines: 0, text: [], usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, reported: false } };
  for (const line of String(stdout).split("\n")) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      summary.malformedLines += 1;
      continue;
    }
    if (typeof event.sessionID === "string" && event.sessionID && !summary.sessionIDs.includes(event.sessionID)) {
      summary.sessionIDs.push(event.sessionID);
      summary.sessionID ??= event.sessionID;
    }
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

// Diagnostics deliberately keep tool names/status and aggregate usage only.
// Tool inputs, model text, and provider error messages may contain task data or
// credentials and must not be copied into the durable live-run report.
export function safeWorkerDiagnostics(result) {
  const safeNumber = (value) => Number.isFinite(value) ? value : null;
  return {
    toolEvents: (Array.isArray(result?.tools) ? result.tools : []).map((event) => ({
      tool: typeof event?.tool === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(event.tool) ? event.tool : null,
      status: typeof event?.status === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(event.status) ? event.status : null,
    })),
    errorNames: [...new Set((Array.isArray(result?.errors) ? result.errors : [])
      .map((error) => typeof error?.name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(error.name) ? error.name : "Error"))],
    usage: result?.usage ? {
      input: safeNumber(result.usage.input),
      output: safeNumber(result.usage.output),
      reasoning: safeNumber(result.usage.reasoning),
      cacheRead: safeNumber(result.usage.cacheRead),
      cacheWrite: safeNumber(result.usage.cacheWrite),
      opencodeReportedCostUsd: safeNumber(result.usage.costUsd),
      reported: result.usage.reported === true,
    } : null,
  };
}

// Observed identity comes from the host's exported session, never from the model:
// only assistant message metadata counts; user or tool payloads cannot supply it.
function identityCandidatesFromExport(exported) {
  const assistant = (Array.isArray(exported?.messages) ? exported.messages : [])
    .map((message) => message?.info)
    .filter((info) => info?.role === "assistant");
  if (!assistant.length || assistant.some((info) => typeof info.modelID !== "string" || typeof info.providerID !== "string")) return [];
  return [...new Set(assistant.map((info) => `${info.providerID}/${info.modelID}`))];
}

export function identityFromExport(exported, { host = "opencode" } = {}) {
  const identities = identityCandidatesFromExport(exported);
  if (identities.length !== 1) return observeIdentity({ host, observedModel: null, evidenceSource: null });
  const [providerID, ...model] = identities[0].split("/");
  return observeIdentity({ host, provider: providerID, observedModel: model.join("/"), evidenceSource: "host-event-stream" });
}

// OpenCode JSONL versions differ on whether every event carries sessionID. If it
// does not, recover only a host-listed session whose directory is this exact
// disposable workspace; never select an arbitrary "latest" user session.
function sessionIdsFromList(output, cwd) {
  // OpenCode 1.18.x may emit no bytes (but exit successfully) when the isolated
  // per-run HOME has no sessions yet. Treat that as the empty baseline, not a
  // failed snapshot; the caller separately fails closed on a non-zero exit.
  if (typeof output === "string" && output.trim() === "") return [];
  let sessions;
  try { sessions = JSON.parse(output); } catch { return null; }
  if (!Array.isArray(sessions)) return null;
  const canonical = (directory) => {
    try { return fs.realpathSync(directory); } catch { return path.resolve(directory); }
  };
  const directory = canonical(cwd);
  return [...new Set(sessions
    .filter((session) => typeof session?.id === "string" && typeof session?.directory === "string" && canonical(session.directory) === directory)
    .map((session) => session.id))];
}

export function sessionIdFromList(output, cwd, { excludeIds = [] } = {}) {
  const listed = sessionIdsFromList(output, cwd);
  if (!listed) return null;
  const excluded = new Set(excludeIds);
  const fresh = listed.filter((id) => !excluded.has(id));
  return fresh.length === 1 ? fresh[0] : null;
}

function summarizeExport(exported) {
  if (!exported || typeof exported !== "object") return { available: false };
  const messages = Array.isArray(exported.messages) ? exported.messages : [];
  const assistant = messages.map((message) => message?.info).filter((info) => info?.role === "assistant");
  return {
    available: true,
    topLevelKeys: Object.keys(exported).sort(),
    messageCount: messages.length,
    assistantMessageCount: assistant.length,
    assistantModelMetadataCount: assistant.filter((info) => typeof info.modelID === "string" && typeof info.providerID === "string").length,
  };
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

function quarantinePartialPatch(workspace, { baseCommit, permittedPaths }) {
  try {
    const collected = collectPatch(workspace, { baseCommit, permittedPaths });
    if (!collected.patch) return null;
    const bytes = Buffer.byteLength(collected.patch);
    const common = {
      candidateEligible: false,
      files: collected.files,
      withinPermittedPaths: collected.ok || !collected.problem?.startsWith("changes outside"),
      bytes,
      patchHash: sha256(collected.patch),
    };
    if (bytes > MAX_QUARANTINED_PATCH_BYTES) return { ...common, status: "too-large", patch: null };
    return { ...common, status: "captured", patch: collected.patch };
  } catch {
    // Quarantine is diagnostic only; a failure to inspect partial output must
    // never turn a timed-out worker into an accepted or rejected candidate.
    return { status: "unavailable", candidateEligible: false, files: [], patch: null };
  }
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

let cachedFileSizeLimitUnit = null;
function detectFileSizeLimitUnit({ cwd, env }) {
  if (cachedFileSizeLimitUnit) return cachedFileSizeLimitUnit;
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-export-limit-probe-"));
  const probeFile = path.join(probeDir, "limit-probe");
  try {
    spawnSync("/bin/sh", [
      "-c",
      'ulimit -f 1 || exit 125; exec "$@"',
      "ai-os-fsize-probe",
      process.execPath,
      "-e",
      'try { require("node:fs").writeFileSync(process.argv[1], Buffer.alloc(8192)); } catch {}',
      probeFile,
    ], { cwd, env, encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024 });
    if (fs.existsSync(probeFile)) {
      const observedBytes = fs.statSync(probeFile).size;
      if (observedBytes > 0 && observedBytes < 8_192) cachedFileSizeLimitUnit = observedBytes;
    }
  } catch {
    // A failed probe disables identity export rather than allowing an unbounded file.
  } finally {
    try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {}
  }
  return cachedFileSizeLimitUnit;
}

function processGroupExists(child) {
  if (!child?.pid) return false;
  try {
    process.kill(process.platform === "win32" ? child.pid : -child.pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

async function terminateProcessGroupAndWait(child, { graceMs = 200, maxWaitMs = 5_000 } = {}) {
  if (!child?.pid) return true;
  if (process.platform === "win32") return false; // No verified tree-kill primitive in this host adapter.
  const signalGroup = (name) => {
    try { process.kill(-child.pid, name); } catch {}
  };
  signalGroup("SIGTERM");
  const startedAt = Date.now();
  let killSent = false;
  while (processGroupExists(child)) {
    const elapsed = Date.now() - startedAt;
    if (!killSent && elapsed >= graceMs) {
      signalGroup("SIGKILL");
      killSent = true;
    }
    if (elapsed >= maxWaitMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

function exportToFile({ binary, args, cwd, env, outputFile, timeoutMs, maxBytes }) {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      resolve({ status: null, signal: null, killedBy: null, errorCode: "size-limit-unsupported" });
      return;
    }
    const limitUnit = detectFileSizeLimitUnit({ cwd, env });
    const limitBlocks = limitUnit ? Math.floor(maxBytes / limitUnit) : 0;
    const limitBytes = limitBlocks * (limitUnit ?? 1);
    if (!limitBlocks) {
      resolve({ status: null, signal: null, killedBy: null, errorCode: limitUnit ? "size-limit-too-small" : "size-limit-unavailable" });
      return;
    }
    let descriptor;
    let child;
    let settled = false;
    let settling = false;
    let killedBy = null;
    let timeout = null;
    let escalation = null;
    let settleWatchdog = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(escalation);
      clearTimeout(settleWatchdog);
      resolve(result);
    };
    const signalChild = (name) => {
      try {
        if (process.platform !== "win32" && child?.pid) process.kill(-child.pid, name);
        else child?.kill(name);
      } catch {}
    };
    const settleAfterGroupExit = (result) => {
      if (settled || settling) return;
      settling = true;
      clearTimeout(escalation);
      escalation = null;
      clearTimeout(timeout);
      clearTimeout(settleWatchdog);
      void terminateProcessGroupAndWait(child).then((reaped) => finish({
        ...result,
        killedBy,
        ...(!reaped ? { errorCode: "process-group-not-reaped" } : {}),
      }));
    };
    const stop = (reason) => {
      if (killedBy || settled || settling) return;
      killedBy = reason;
      signalChild("SIGTERM");
      escalation = setTimeout(() => signalChild("SIGKILL"), 1_000);
      settleWatchdog = setTimeout(() => {
        if (settled || settling) return;
        settling = true;
        clearTimeout(escalation);
        signalChild("SIGKILL");
        void terminateProcessGroupAndWait(child, { graceMs: 0, maxWaitMs: 1_000 }).then(() => finish({
          status: null,
          signal: null,
          killedBy,
          errorCode: "process-group-not-reaped",
          limitBytes,
        }));
      }, 7_000);
    };
    try {
      descriptor = fs.openSync(outputFile, "wx", 0o600);
      const shellArgs = ["-c", 'limit=$1; shift; ulimit -f "$limit" || exit 125; exec "$@"', "ai-os-bounded-export", String(limitBlocks), binary, ...args];
      child = spawn("/bin/sh", shellArgs, { cwd, env, stdio: ["ignore", descriptor, "ignore"], detached: true });
      fs.closeSync(descriptor);
      descriptor = undefined;
    } catch (error) {
      if (descriptor !== undefined) {
        try { fs.closeSync(descriptor); } catch {}
      }
      const result = { status: null, signal: null, killedBy: null, errorCode: error.code ?? "spawn-error", limitBytes };
      if (child?.pid) {
        void terminateProcessGroupAndWait(child).then((reaped) => finish({
          ...result,
          ...(!reaped ? { errorCode: "process-group-not-reaped" } : {}),
        }));
      } else {
        finish(result);
      }
      return;
    }
    timeout = setTimeout(() => stop("timeout"), timeoutMs);
    child.once("error", (error) => {
      const result = { status: null, signal: null, errorCode: error.code ?? "spawn-error", limitBytes };
      if (child.pid) settleAfterGroupExit(result);
      else finish({ ...result, killedBy });
    });
    child.once("close", (status, signal) => settleAfterGroupExit({ status, signal: signal ?? null, errorCode: null, limitBytes }));
  });
}

// Default executor: spawn the host binary with a private, minimal environment. The
// isolation variables are applied last so caller-provided env cannot override them.
// The child gets its own process group so timeouts and cancellation stop its tools too.
export function createProcessExecutor({ binary = "opencode", prefixArgs = [], env = {}, authFile = null, authProviders = [], maxExportBytes = MAX_SESSION_EXPORT_BYTES, onProgress = null } = {}) {
  if (!Number.isSafeInteger(maxExportBytes) || maxExportBytes <= 0 || maxExportBytes > MAX_SESSION_EXPORT_BYTES) throw new Error("maxExportBytes must be a positive integer no greater than the hard export limit");
  if (onProgress !== null && typeof onProgress !== "function") throw new Error("onProgress must be a function when provided");
  let lastExportDiagnostic = null;
  const processFailure = (phase, result) => ({
    phase,
    status: result.status ?? null,
    signal: result.signal ?? null,
    errorCode: result.error?.code ?? (result.error ? "spawn-error" : null),
  });
  const stageAuth = (configPath) => {
    if (!authFile) return;
    const source = JSON.parse(fs.readFileSync(authFile, "utf8"));
    const selected = Object.fromEntries(
      (authProviders.length ? authProviders : Object.keys(source))
        .filter((provider) => source[provider] !== undefined)
        .map((provider) => [provider, source[provider]]),
    );
    const target = path.join(path.dirname(configPath), ".local", "share", "opencode", "auth.json");
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, JSON.stringify(selected), { mode: 0o600 });
  };
  const isolatedEnv = (configPath) => ({
    ...env,
    PATH: process.env.PATH,
    HOME: path.dirname(configPath),
    OPENCODE_CONFIG: configPath,
    XDG_CONFIG_HOME: path.dirname(configPath),
  });
  return {
    listSessionIds({ cwd, configPath, timeoutMs = 10_000 }) {
      const listed = spawnSync(binary, [...prefixArgs, "session", "list", "--max-count", "1000", "--format", "json"], {
        cwd,
        encoding: "utf8",
        env: isolatedEnv(configPath),
        timeout: Math.min(timeoutMs, 10_000),
        maxBuffer: 2 * 1024 * 1024,
      });
      if (listed.status !== 0) return null;
      return sessionIdsFromList(listed.stdout, cwd);
    },
    run({ args, cwd, configPath, timeoutMs, signal }) {
      if (signal?.aborted) return Promise.resolve({ exitCode: null, stdout: "", stderr: "", killedBy: "cancelled", started: false });
      try {
        stageAuth(configPath);
      } catch (error) {
        return Promise.resolve({ exitCode: null, stdout: "", stderr: "", spawnError: `could not stage OpenCode credentials (${error.code ?? "invalid-auth-file"})` });
      }
      return new Promise((resolve) => {
        let child;
        try {
          child = spawn(binary, [...prefixArgs, ...args], { cwd, env: isolatedEnv(configPath), stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
        } catch (error) {
          resolve({ exitCode: null, stdout: "", stderr: "", spawnError: String(error.message ?? error) });
          return;
        }
        let stdout = "";
        let stderr = "";
        const decoder = onProgress ? new StringDecoder("utf8") : null;
        let pendingLine = "";
        let killedBy = null;
        let settled = false;
        let settling = false;
        let escalation = null;
        let settleWatchdog = null;
        let onAbort = null;
        const killGroup = (signalName) => {
          // After the run settles the group id may be reused: never signal it again.
          if (settled) return;
          try {
            if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signalName);
            else child.kill(signalName);
          } catch {}
        };
        const stop = (reason) => {
          if (killedBy || settled || settling) return;
          killedBy = reason;
          killGroup("SIGTERM");
          escalation = setTimeout(() => killGroup("SIGKILL"), 2_000);
          settleWatchdog = setTimeout(() => {
            if (settled || settling) return;
            settling = true;
            clearTimeout(timer);
            clearTimeout(escalation);
            if (onAbort) signal?.removeEventListener("abort", onAbort);
            killGroup("SIGKILL");
            void terminateProcessGroupAndWait(child, { graceMs: 0, maxWaitMs: 1_000 }).then(() => {
              settled = true;
              resolve({ exitCode: null, stdout, stderr, killedBy, cleanupError: "process-group-not-reaped" });
            });
          }, 7_000);
        };
        const done = (result) => {
          if (settled || settling) return;
          settling = true;
          clearTimeout(timer);
          clearTimeout(escalation);
          clearTimeout(settleWatchdog);
          if (onAbort) signal?.removeEventListener("abort", onAbort);
          void terminateProcessGroupAndWait(child).then((reaped) => {
            settled = true;
            resolve({ ...result, ...(!reaped ? { cleanupError: "process-group-not-reaped" } : {}) });
          });
        };
        const timer = setTimeout(() => stop("timeout"), timeoutMs);
        onAbort = () => stop("cancelled");
        signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", (error) => done({ exitCode: null, stdout, stderr, killedBy, spawnError: String(error.message ?? error) }));
        const observeProgressLine = (line) => {
          if (!onProgress || !line.trim()) return;
          let event;
          try { event = JSON.parse(line); } catch { return; }
          if (!event || typeof event.type !== "string") return;
          let safe = null;
          if (event.type === "step_start") safe = { type: event.type };
          else if (event.type === "text") safe = { type: event.type, outputChars: typeof event.part?.text === "string" ? event.part.text.length : 0 };
          else if (event.type === "tool_use") safe = {
            type: event.type,
            tool: typeof event.part?.tool === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(event.part.tool) ? event.part.tool : null,
            status: typeof event.part?.state?.status === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(event.part.state.status) ? event.part.state.status : null,
          };
          else if (event.type === "step_finish") {
            const tokens = event.part?.tokens ?? {};
            const number = (value) => Number.isFinite(value) && value >= 0 ? value : null;
            safe = {
              type: event.type,
              finalReason: typeof event.part?.reason === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(event.part.reason) ? event.part.reason : null,
              usage: { input: number(tokens.input), output: number(tokens.output), reasoning: number(tokens.reasoning) },
            };
          } else if (event.type === "error") safe = {
            type: event.type,
            errorName: typeof event.error?.name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(event.error.name) ? event.error.name : "Error",
          };
          if (safe) {
            try { onProgress(safe); } catch {}
          }
        };
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
          if (!onProgress) return;
          pendingLine += decoder.write(chunk);
          let newline;
          while ((newline = pendingLine.indexOf("\n")) >= 0) {
            observeProgressLine(pendingLine.slice(0, newline));
            pendingLine = pendingLine.slice(newline + 1);
          }
        });
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("exit", (code) => setTimeout(() => done({ exitCode: code, stdout, stderr, killedBy }), 50));
        child.on("close", (code) => {
          if (onProgress) {
            pendingLine += decoder.end();
            observeProgressLine(pendingLine);
          }
          done({ exitCode: code, stdout, stderr, killedBy });
        });
      });
    },
    async exportSession({ sessionID, cwd, configPath, timeoutMs = 30_000, excludeSessionIDs = null }) {
      lastExportDiagnostic = null;
      let id = sessionID;
      if (!id) {
        if (!Array.isArray(excludeSessionIDs)) {
          lastExportDiagnostic = { phase: "session-list-match", status: null, signal: null, errorCode: "baseline-unavailable" };
          return null;
        }
        const listed = spawnSync(binary, [...prefixArgs, "session", "list", "--max-count", "10", "--format", "json"], {
          cwd,
          encoding: "utf8",
          env: isolatedEnv(configPath),
          timeout: Math.min(timeoutMs, 10_000),
          maxBuffer: 2 * 1024 * 1024,
        });
        if (listed.status !== 0) {
          lastExportDiagnostic = processFailure("session-list", listed);
          return null;
        }
        id = sessionIdFromList(listed.stdout, cwd, { excludeIds: excludeSessionIDs });
        if (!id) {
          lastExportDiagnostic = { phase: "session-list-match", status: 0, signal: null, errorCode: "no-unique-new-session" };
          return null;
        }
      }
      const outputFile = path.join(path.dirname(configPath), `opencode-export-${process.pid}-${crypto.randomUUID()}.json`);
      let run;
      let output = "";
      let outputBytes = 0;
      let failed = false;
      let cleanupErrorCode = null;
      try {
        // A regular file avoids OpenCode's truncated console.log output when its
        // large JSON export is piped. RLIMIT_FSIZE caps each write at the OS boundary.
        run = await exportToFile({ binary, args: [...prefixArgs, "export", id], cwd, env: isolatedEnv(configPath), outputFile, timeoutMs, maxBytes: maxExportBytes });
        if (run.errorCode === "process-group-not-reaped") {
          lastExportDiagnostic = { phase: "export-process-group", status: run.status ?? null, signal: run.signal ?? null, errorCode: run.errorCode };
          failed = true;
        } else {
          outputBytes = fs.statSync(outputFile).size;
          if (outputBytes >= (run.limitBytes ?? maxExportBytes) || run.signal === "SIGXFSZ") {
            lastExportDiagnostic = { phase: "export-output", status: run.status ?? null, signal: run.signal ?? null, errorCode: "too-large", outputBytes };
            failed = true;
          } else if (run.killedBy === "timeout") {
            lastExportDiagnostic = { phase: "export", status: run.status ?? null, signal: run.signal ?? null, errorCode: "timeout" };
            failed = true;
          } else if (run.killedBy === "output-stat-error") {
            lastExportDiagnostic = { phase: "export-io", status: run.status ?? null, signal: run.signal ?? null, errorCode: "output-stat-error" };
            failed = true;
          } else if (run.errorCode) {
            lastExportDiagnostic = { phase: "export", status: run.status ?? null, signal: run.signal ?? null, errorCode: run.errorCode, outputBytes };
            failed = true;
          } else if (run.status !== 0) {
            lastExportDiagnostic = { phase: "export", status: run.status ?? null, signal: run.signal ?? null, errorCode: run.killedBy ?? null, outputBytes };
            failed = true;
          } else {
            output = fs.readFileSync(outputFile, "utf8");
          }
        }
      } catch (error) {
        lastExportDiagnostic = { phase: "export-io", status: run?.status ?? null, signal: run?.signal ?? null, errorCode: error.code ?? "io-error" };
        failed = true;
      } finally {
        try { fs.unlinkSync(outputFile); } catch (error) { if (error.code !== "ENOENT") cleanupErrorCode = error.code ?? "io-error"; }
      }
      if (cleanupErrorCode) {
        lastExportDiagnostic = { phase: "export-cleanup", status: run?.status ?? null, signal: run?.signal ?? null, errorCode: cleanupErrorCode };
        return null;
      }
      if (failed) return null;
      try {
        const exported = JSON.parse(output);
        if (exported?.info?.id !== id) {
          lastExportDiagnostic = { phase: "export-session", status: 0, signal: null, errorCode: "session-id-mismatch" };
          return null;
        }
        return exported;
      } catch (error) {
        const first = output.trimStart();
        const errorPosition = /position\s+(\d+)/i.exec(error.message)?.[1];
        lastExportDiagnostic = {
          phase: "export-parse",
          status: 0,
          signal: null,
          errorCode: "invalid-json",
          outputBytes,
          lineCount: output ? output.split(/\r?\n/).length : 0,
          firstCodePoint: first ? first.codePointAt(0) : null,
          parseErrorPosition: errorPosition ? Number(errorPosition) : null,
        };
        return null;
      }
    },
    resetExportDiagnostic() { lastExportDiagnostic = null; },
    get lastExportDiagnostic() { return lastExportDiagnostic; },
  };
}

async function exportSessionWithRetry(executor, { sessionID, cwd, configPath, deadlineAt, excludeSessionIDs }) {
  // OpenCode persists the exported session just after the child exits. A short,
  // bounded retry handles that host-side race without treating model self-report
  // or a missing export as identity evidence.
  for (const delayMs of [0, 100, 500]) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return null;
    if (delayMs) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, remainingMs)));
      if (Date.now() >= deadlineAt) return null;
    }
    const exported = await executor.exportSession({ sessionID, cwd, configPath, timeoutMs: Math.min(30_000, Math.max(1, deadlineAt - Date.now())), excludeSessionIDs });
    if (exported) return exported;
    const diagnostic = executor.lastExportDiagnostic;
    if (diagnostic?.errorCode === "too-large" || diagnostic?.phase === "export-process-group" || diagnostic?.phase === "export-cleanup") return null;
  }
  return null;
}

// Run the worker once. The caller supplies an already-issued, entered permit's
// abort signal; this function never reroutes or repairs by itself.
export async function runWorker(options) {
  try {
    return await runWorkerWithPrivateConfig(options);
  } catch (error) {
    if (error?.code === "AI_OS_WORKER_CONFIG_CLEANUP_FAILED") {
      return { status: "incomplete", problems: ["worker credential directory could not be removed; candidate withheld"], files: [] };
    }
    throw error;
  }
}

async function runWorkerWithPrivateConfig({ packet, workspace, model, variant = "minimal", executor, signal, root = os.tmpdir() }) {
  const configDir = fs.mkdtempSync(path.join(root, "ai-os-worker-config-"));
  const configPath = path.join(configDir, "opencode.json");
  const credentialPath = path.join(path.dirname(configPath), ".local", "share", "opencode", "auth.json");
  try {
    fs.writeFileSync(configPath, JSON.stringify(workerOpenCodeConfig({
      model,
      credentialPath,
      permittedPaths: packet.permittedPaths,
      workspacePath: workspace.dir,
    }), null, 2));
    executor.resetExportDiagnostic?.();
    const started = Date.now();
    const sessionIdsBefore = signal?.aborted || typeof executor.listSessionIds !== "function"
      ? null
      : await executor.listSessionIds({ cwd: workspace.dir, configPath, timeoutMs: Math.min(10_000, packet.limits.wallMs) });
    const remainingWallMs = Math.max(1, packet.limits.wallMs - (Date.now() - started));
    const run = await executor.run({ args: opencodeArgs({ model, workspace: workspace.dir, packet, variant }), cwd: workspace.dir, configPath, timeoutMs: remainingWallMs, signal });
    const events = parseOpenCodeEvents(run.stdout);
    const eventSessionIDs = events.sessionIDs;
    let sessionBindingError = null;
    let sessionBindingErrorCode = null;
    if (run.started !== false && !Array.isArray(sessionIdsBefore)) {
      sessionBindingError = "host session identity could not be bound because the before-run snapshot failed";
      sessionBindingErrorCode = "baseline-unavailable";
    } else if (eventSessionIDs.length > 1) {
      sessionBindingError = "host session identity conflicted across worker events";
      sessionBindingErrorCode = "conflicting-event-session-ids";
    } else if (eventSessionIDs.length === 1 && sessionIdsBefore?.includes(eventSessionIDs[0])) {
      sessionBindingError = "host worker session was present before this invocation";
      sessionBindingErrorCode = "preexisting-event-session-id";
    }
    // Session export is host bookkeeping, not another model call. Give it a small
    // explicit grace after the model wall so a completed near-deadline run can still
    // carry its host identity, while keeping the retry bounded.
    const exported = run.started === false || run.cleanupError || sessionBindingError
      ? null
      : await exportSessionWithRetry(executor, { sessionID: eventSessionIDs[0] ?? null, cwd: workspace.dir, configPath, excludeSessionIDs: sessionIdsBefore, deadlineAt: started + packet.limits.wallMs + EXPORT_GRACE_MS });
    const identityCandidates = identityCandidatesFromExport(exported);
    const identity = identityFromExport(exported);
    const base = {
      packetHash: packet.packetHash,
      baseCommit: workspace.baseCommit,
      sessionID: eventSessionIDs.length === 1 ? eventSessionIDs[0] : null,
      identity,
      identityCandidates,
      identityExport: summarizeExport(exported),
      identityExportDiagnostic: sessionBindingError
        ? { phase: "session-binding", status: null, signal: null, errorCode: sessionBindingErrorCode }
        : executor.lastExportDiagnostic ?? null,
      eventSummary: {
        sessionID: eventSessionIDs.length === 1 ? eventSessionIDs[0] : null,
        sessionIDs: eventSessionIDs,
        steps: events.steps,
        finalReason: events.finalReason,
        completed: events.completed,
        malformedLines: events.malformedLines,
        errorNames: events.errors.map((error) => error.name),
      },
      usage: events.usage,
      tools: events.tools,
      errors: events.errors,
      exitCode: run.exitCode,
      killedBy: run.killedBy ?? null,
      wallMs: Date.now() - started,
    };
    if (run.spawnError) return { ...base, status: "incomplete", problems: [`worker could not start: ${run.spawnError}`] };
    if (run.cleanupError) return { ...base, status: "incomplete", problems: ["worker process did not settle cleanly; effects and usage remain uncertain"], files: [] };
    if (run.killedBy === "cancelled" && run.started === false) return { ...base, status: "interrupted", problems: ["cancelled before launch; nothing ran"], started: false };
    if (run.killedBy === "cancelled") return { ...base, status: "interrupted", problems: ["cancelled; effects and usage are uncertain"] };
    if (run.killedBy === "timeout") {
      return {
        ...base,
        status: "incomplete",
        problems: ["wall-clock limit reached; result is partial"],
        quarantinedPartial: quarantinePartialPatch(workspace.dir, { baseCommit: workspace.baseCommit, permittedPaths: packet.permittedPaths }),
      };
    }
    if (sessionBindingError) return { ...base, status: "incomplete", problems: [sessionBindingError], files: [] };
    if (executor.lastExportDiagnostic?.phase === "export-process-group") return { ...base, status: "incomplete", problems: ["OpenCode export process group could not be confirmed stopped"], files: [] };
    if (executor.lastExportDiagnostic?.phase === "export-cleanup") return { ...base, status: "incomplete", problems: ["OpenCode session export could not be removed; candidate withheld"], files: [] };
    if (!events.completed || run.exitCode !== 0 || events.malformedLines || events.errors.length) {
      return { ...base, status: "incomplete", problems: [events.completed ? `exit ${run.exitCode}` : "no final step_finish with reason stop", ...events.errors.map((error) => `${error.name}: ${error.message}`)], files: [] };
    }
    const collected = collectPatch(workspace.dir, { baseCommit: workspace.baseCommit, permittedPaths: packet.permittedPaths });
    if (!collected.ok && collected.problem.startsWith("workspace HEAD moved")) return { ...base, status: "rejected", rejectionKind: "workspace-head-moved", problems: [collected.problem] };
    if (!collected.ok && collected.problem.startsWith("changes outside")) return { ...base, status: "rejected", rejectionKind: "out-of-scope", problems: [collected.problem], files: collected.files };
    if (!collected.ok) return { ...base, status: "incomplete", problems: [collected.problem] };
    const checks = runChecks(workspace.dir, packet.focusedChecks);
    // Checks must leave the tree exactly as collected; otherwise the patch would not
    // be what was tested.
    const after = collectPatch(workspace.dir, { baseCommit: workspace.baseCommit, permittedPaths: packet.permittedPaths });
    if (!after.ok || after.tree !== collected.tree) {
      return { ...base, status: "rejected", rejectionKind: "checks-modified-workspace", problems: ["focused checks modified the workspace; the tested tree differs from the collected patch"], files: after.files ?? collected.files };
    }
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
    try {
      fs.rmSync(configDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    } catch {
      const error = new Error("worker credential directory cleanup failed");
      error.code = "AI_OS_WORKER_CONFIG_CLEANUP_FAILED";
      throw error;
    }
  }
}
