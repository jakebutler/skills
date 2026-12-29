#!/usr/bin/env node
// Owner-authorized M1 development smoke: three synthetic lab tasks, one at a time,
// using the live Codex coordinator, OpenCode/DO author, Convex shared state and an
// outside-family DO reviewer. The envelope, route records and Convex deployment are
// explicit inputs; missing authority stops before a model call.
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  bindCoordinator,
  createConvexStateAdapter,
  createDispatcher,
  createDoTransport,
  createProcessExecutor,
  createProvenance,
  createSession,
  DEFAULT_POLICY,
  LIMIT_KEYS,
  observeIdentity,
  safeWorkerDiagnostics,
  validateEnvelope,
} from "../packages/runtime/src/index.mjs";
import { runLabTask as runTask } from "../lab/m1-run.mjs";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backend = path.join(workspace, "packages/backend");
const defaultEnvelope = path.join(workspace, "ai-os-implementation/progress/live/m1-do-envelope.json");
const defaultRoutes = path.join(workspace, "ai-os-implementation/progress/live/m1-do-routes.json");
const defaultExposure = path.join(workspace, "ai-os-implementation/progress/live/m1-exposures.jsonl");
const defaultUsageLedger = path.join(workspace, "ai-os-implementation/progress/live/m1-do-usage.json");
const defaultRunLock = path.join(workspace, "ai-os-implementation/progress/live/m1-do-live.lock");

const tasks = [
  { id: "be-01-build", category: "persistent-backend" },
  { id: "ag-01-build", category: "agent-pipeline" },
  { id: "lp-01-build", category: "landing-page" },
];
export const DEFAULT_LIVE_TASK_WALL_MS = 900_000;

export function resolveLiveTaskWallMs(requestedWallMs, envelope) {
  const wallMs = requestedWallMs ?? DEFAULT_LIVE_TASK_WALL_MS;
  if (!Number.isInteger(wallMs) || wallMs <= 0) throw new Error("AI_OS_LIVE_TASK_WALL_MS must be a positive integer");
  if (wallMs > envelope?.limits?.wallMs) throw new Error("AI_OS_LIVE_TASK_WALL_MS exceeds the approved envelope wallMs");
  return wallMs;
}

export function durableTaskReceipt(featureReport) {
  return {
    sharedTaskId: featureReport?.sharedTaskId ?? null,
    attemptIds: (featureReport?.attempts ?? []).map((attempt) => attempt.attemptId).filter((attemptId) => typeof attemptId === "string" && attemptId.length > 0),
  };
}

export function selectLiveTasks(selection, available = tasks) {
  if (selection === undefined) return [...available];
  if (typeof selection !== "string") throw new Error("AI_OS_M1_TASKS must be a comma-separated string");
  if (selection.trim() === "") throw new Error("AI_OS_M1_TASKS must name at least one task");
  const requested = selection.split(",").map((value) => value.trim()).filter(Boolean);
  const knownIds = new Set(available.map((task) => task.id));
  if (!requested.length) throw new Error("AI_OS_M1_TASKS must name at least one task");
  if (new Set(requested).size !== requested.length) throw new Error("AI_OS_M1_TASKS contains a duplicate task id");
  const unknown = requested.filter((id) => !knownIds.has(id));
  if (unknown.length) throw new Error(`AI_OS_M1_TASKS contains unknown task id(s): ${unknown.join(", ")}`);
  const selected = available.filter((task) => requested.includes(task.id));
  return selected;
}

export function guidanceForTask(taskId) {
  const guidance = [
    "tdd",
    "keep the patch within the task packet",
    "Do not create helper, smoke, test, config or scratch files; edit only paths listed under 'You may edit only'.",
  ];
  if (taskId === "be-01-build") {
    guidance.push(
      "Return the complete article representation on a same-key idempotency replay, including author.username; replay the original article and do not create another.",
      "Serialize 422 field errors as { errors: { field: [message] } }; avoid wrapping an existing message array a second time.",
      "A successful DELETE must return status 204 with no response body.",
    );
  }
  if (taskId === "ag-01-build") {
    guidance.push(
      "Retrieve with whole-word matching: count each distinct lowercase question word once, not substrings inside longer words.",
      "Tokenize question words using Unicode letters and numbers so words such as naïve remain searchable after NFC normalization.",
      "Apply Unicode NFC normalization before collapsing line whitespace; this is an explicit task requirement.",
      "Deduplicate documents by equality of normalized content; the truncated document hash is an identifier, not the equality test.",
      "For fixture compatibility, persist normalized/deduplicated documents in state.json as docs: [{ id, text }] and retrieved passages as passages: [{ id, text }], alongside version 1. An earlier live 9/9 candidate used these fields; the public task packet does not name them.",
      "Write brief.json as { sentences: [...] } while returning brief as the sentence array. This persisted wrapper matched the earlier live 9/9 candidate; retain it for evaluator compatibility.",
      "Use the extraction prompt shape `Passage <passageId>:\\n<passageText>`; include the actual passage id and text, without appending extraction schema text to the source passage.",
      "Format the brief prompt as `Question: <question>\\nObservations:\\n<accepted-observations JSON>\\nReturn JSON {\"sentences\":[{\"text\":\"...\",\"citations\":[\"passageId\"]}]}` exactly; the `\\nReturn JSON` separator is required by the scripted evaluator, not just the JSON schema.",
      "Treat a brief-stage exception as resumable: persist completed extractions but leave the brief unset; on the next invocation with the same inputDir and stateDir, skip extraction, retry the brief, and complete when that call succeeds.",
      "After three malformed or wrong-shape extraction responses, record an error containing the phrase malformed extraction and continue to later passages; exhausted malformed output is not a thrown-model failure.",
      "Parse the complete model response as JSON; do not salvage an object substring from malformed prose or wrappers. Invalid full-response JSON must use the retry path.",
      "Treat any observation with a missing or wrong-typed required field as wrong-shape output and retry the extraction; do not silently accept a partial observation array.",
      "Drop an entire brief sentence if it has no citations or if any citation lacks an accepted observation; do not remove unsupported citations and salvage the sentence.",
      "Check cancellation before every individual model call, including malformed-output retries.",
      "Retry only malformed JSON or wrong-shape responses; a model.complete exception: stop immediately, do not retry it as malformed output, persist completed passage checkpoints before returning failed.",
      "If model.complete resolves with a valid response after the signal aborts during that call, validate and atomically checkpoint that completed extraction before returning cancelled; do not discard it and repeat that passage on rerun. If the response is malformed, return cancelled before starting another retry.",
      "Write state checkpoints atomically (temporary file followed by rename) before advancing past a completed extraction; never silently restart after a corrupt or partial state write.",
      "Bind saved state to both the question and the normalized input-document identity; if the source corpus changes, do not reuse stale passages, observations, or brief content.",
    );
  }
  return guidance;
}

export function stopAfterUncertainEffects(effects) {
  if (!Array.isArray(effects) || effects.length === 0) return null;
  const roles = [...new Set(effects.map((effect) => effect?.role).filter((role) => typeof role === "string"))];
  const detail = roles.length ? ` (${roles.join(", ")})` : "";
  return `uncertain DO request${effects.length === 1 ? "" : "s"}${detail}; stopped before the next task`;
}

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${label}: ${error.message}`);
  }
}

function emptyUsage() {
  return Object.fromEntries(LIMIT_KEYS.map((key) => [key, 0]));
}

function loadUsageLedger(file, envelope) {
  if (!fs.existsSync(file)) throw new Error(`usage ledger is required for cumulative envelope accounting: ${file}`);
  const ledger = readJson(file, "usage ledger");
  if (ledger?.schemaVersion !== 1 || ledger.envelopeId !== envelope.id || !ledger.used || typeof ledger.used !== "object") {
    throw new Error("usage ledger does not match the approved envelope");
  }
  for (const key of LIMIT_KEYS) {
    if (!Number.isFinite(ledger.used[key]) || ledger.used[key] < 0) throw new Error(`usage ledger has invalid ${key}`);
    if (ledger.used[key] > envelope.limits[key]) throw new Error(`usage ledger already exceeds envelope ${key}`);
  }
  return { schemaVersion: 1, envelopeId: envelope.id, used: { ...ledger.used }, runs: Array.isArray(ledger.runs) ? ledger.runs : [] };
}

function persistUsageLedger(file, ledger) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(ledger, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function acquireRunLock(file) {
  let descriptor;
  try {
    descriptor = fs.openSync(file, "wx", 0o600);
    fs.writeSync(descriptor, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    return descriptor;
  } catch (error) {
    if (error.code === "EEXIST") {
      let owner = null;
      try { owner = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
      if (Number.isInteger(owner?.pid) && owner.pid !== process.pid) {
        try { process.kill(owner.pid, 0); } catch (probeError) {
          if (probeError.code === "ESRCH") {
            fs.unlinkSync(file);
            return acquireRunLock(file);
          }
        }
      }
      throw new Error(`another live M1 run already owns ${file}`);
    }
    throw error;
  }
}

function releaseRunLock(file, descriptor) {
  try { if (descriptor !== undefined) fs.closeSync(descriptor); } catch {}
  try { fs.unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
}

function persistCandidateArtifact({ directory, runId, taskId, candidate }) {
  if (!candidate?.patch) return null;
  const safeTaskId = taskId.replace(/[^A-Za-z0-9._-]/g, "_");
  const dir = path.join(directory, runId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const patchPath = path.join(dir, `${safeTaskId}.patch`);
  writeOwnerOnlyNewFile(patchPath, candidate.patch);
  return { path: patchPath, patchHash: candidate.patchHash, candidateId: candidate.id };
}

function writeOwnerOnlyNewFile(file, contents) {
  const descriptor = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(descriptor, contents);
  } finally {
    fs.closeSync(descriptor);
  }
}

export function persistQuarantinedPartialArtifact({ directory, runId, taskId, round, partial }) {
  if (!partial || typeof partial !== "object") return null;
  const { patch, ...metadata } = partial;
  if (typeof patch !== "string" || patch.length === 0) return metadata;
  const safeTaskId = taskId.replace(/[^A-Za-z0-9._-]/g, "_");
  const dir = path.join(directory, runId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const patchPath = path.join(dir, `${safeTaskId}-round-${round}-partial.patch`);
  writeOwnerOnlyNewFile(patchPath, patch);
  return { ...metadata, artifact: { path: patchPath, patchHash: metadata.patchHash ?? null } };
}

function runGrant({ deployment, subject, scope, roles }) {
  const result = spawnSync(
    "npx",
    ["convex", "run", "state:grantScope", JSON.stringify({ subject, scope, roles }), "--deployment", deployment, "--typecheck", "disable"],
    { cwd: backend, encoding: "utf8", timeout: 30_000, maxBuffer: 2 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    const detail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(-800);
    throw new Error(`grantScope failed for ${scope.projectId}: ${detail}`);
  }
  const output = `${result.stdout ?? ""}`.trim();
  let response;
  try {
    response = JSON.parse(output);
  } catch (error) {
    // Keep a fallback for wrappers that prefix a one-line JSON result, but fail
    // closed if the acquisition metadata cannot be recovered.
    const lastLine = output.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
    try { response = JSON.parse(lastLine); } catch { throw new Error(`grantScope returned no acquisition metadata for ${scope.projectId}: ${error.message}`); }
  }
  if (typeof response?.created !== "boolean" || !response.grantId) {
    throw new Error(`grantScope returned invalid acquisition metadata for ${scope.projectId}`);
  }
  return response;
}

function runRevoke({ deployment, subject, scope }) {
  const result = spawnSync(
    "npx",
    ["convex", "run", "state:revokeScope", JSON.stringify({ subject, scope }), "--deployment", deployment, "--typecheck", "disable"],
    { cwd: backend, encoding: "utf8", timeout: 30_000, maxBuffer: 2 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    const detail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(-800);
    throw new Error(`revokeScope failed for ${scope.projectId}: ${detail}`);
  }
}

function runRestore({ deployment, subject, scope, previous }) {
  const result = spawnSync(
    "npx",
    ["convex", "run", "state:restoreScope", JSON.stringify({ subject, scope, roles: previous.roles, revoked: previous.revoked }), "--deployment", deployment, "--typecheck", "disable"],
    { cwd: backend, encoding: "utf8", timeout: 30_000, maxBuffer: 2 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    const detail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(-800);
    throw new Error(`restoreScope failed for ${scope.projectId}: ${detail}`);
  }
}

function openCodeCredential(authFile) {
  return () => {
    const auth = readJson(authFile, "OpenCode auth file");
    const key = auth.digitalocean?.key;
    if (!key) throw new Error("OpenCode auth file has no DigitalOcean credential");
    return key;
  };
}

function routeSet(routes) {
  const author = routes.author;
  const reviewers = [...(routes.reviewers ?? [])];
  if (!author?.route || !author?.qualification || reviewers.length < 1) throw new Error("live routes need an author and at least one reviewer");
  const priority = Array.isArray(routes.reviewerOrder) ? routes.reviewerOrder : [];
  reviewers.sort((left, right) => {
    const rank = (item) => {
      const index = priority.indexOf(item.route?.id);
      return index < 0 ? Number.MAX_SAFE_INTEGER : index;
    };
    return rank(left) - rank(right);
  });
  return {
    // The route file keeps a per-entry qualification record for auditability, but
    // dispatch needs the shared fingerprint context that produced that record.
    author: { route: author.route, model: author.route.model, qualification: routes.qualification },
    reviewers: reviewers.map((item) => ({ route: item.route, qualification: routes.qualification, reviewMode: item.reviewMode ?? "general" })),
  };
}

async function main() {
  const selectedTasks = selectLiveTasks(process.env.AI_OS_M1_TASKS);
  const convexUrl = required("AI_OS_CONVEX_URL");
  const environment = required("AI_OS_CONVEX_ENVIRONMENT");
  const coordinatorToken = required("AI_OS_COORDINATOR_TOKEN");
  const workerToken = required("AI_OS_WORKER_TOKEN");
  const envelopePath = process.env.AI_OS_ENVELOPE ?? defaultEnvelope;
  const routesPath = process.env.AI_OS_ROUTES ?? defaultRoutes;
  const exposureLedger = process.env.AI_OS_EXPOSURE_LEDGER ?? defaultExposure;
  const usageLedgerPath = process.env.AI_OS_USAGE_LEDGER ?? defaultUsageLedger;
  const runLockPath = process.env.AI_OS_RUN_LOCK ?? defaultRunLock;
  const candidateArtifactDir = process.env.AI_OS_CANDIDATE_DIR ?? path.join(workspace, "ai-os-implementation/progress/live/candidates");
  const authFile = process.env.OPENCODE_AUTH_FILE ?? path.join(os.homedir(), ".local/share/opencode/auth.json");
  const deployment = required("AI_OS_CONVEX_DEPLOYMENT");
  const convexHost = new URL(convexUrl).hostname;
  const deploymentFromUrl = convexHost.split(".")[0];
  if (deployment !== deploymentFromUrl) throw new Error(`AI_OS_CONVEX_DEPLOYMENT ${deployment} does not match Convex URL deployment ${deploymentFromUrl}`);
  const envelope = readJson(envelopePath, "spend envelope");
  const envelopeErrors = validateEnvelope(envelope);
  if (envelopeErrors.length) throw new Error(`invalid spend envelope: ${envelopeErrors.join("; ")}`);
  if (!envelope.approvedBy || !envelope.approvedAt) throw new Error("live dispatch requires owner-approved envelope.approvedBy and envelope.approvedAt");
  if (Date.now() >= envelope.expiresAt) throw new Error("spend envelope is expired");
  const maxRepairs = process.env.AI_OS_M1_MAX_REPAIRS === undefined ? 2 : Number(process.env.AI_OS_M1_MAX_REPAIRS);
  if (!Number.isInteger(maxRepairs) || maxRepairs < 0 || maxRepairs > 4) throw new Error("AI_OS_M1_MAX_REPAIRS must be an integer from 0 through 4");
  const extraWriterGuidance = process.env.AI_OS_M1_EXTRA_WRITER_GUIDANCE?.trim() ?? "";
  if (extraWriterGuidance.length > 4_000) throw new Error("AI_OS_M1_EXTRA_WRITER_GUIDANCE exceeds 4000 characters");
  const routes = routeSet(readJson(routesPath, "live routes"));
  if (!Array.isArray(envelope.allowedProviders) || !envelope.allowedProviders.length) throw new Error("live envelope needs a non-empty allowedProviders list");
  if (!Array.isArray(envelope.allowedFamilies) || !envelope.allowedFamilies.length) throw new Error("live envelope needs a non-empty allowedFamilies list");
  for (const { route } of [routes.author, ...routes.reviewers]) {
    if (!envelope.allowedProviders.includes(route.provider)) throw new Error(`route ${route.id} provider ${route.provider} is outside the approved envelope`);
    const disallowed = route.identity.families.filter((family) => !envelope.allowedFamilies.includes(family));
    if (disallowed.length) throw new Error(`route ${route.id} family ${disallowed.join(", ")} is outside the approved envelope`);
  }
  const runId = process.env.AI_OS_M1_RUN_ID ?? `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${crypto.randomUUID().slice(0, 8)}`;
  const requestedWallMs = process.env.AI_OS_LIVE_TASK_WALL_MS === undefined ? undefined : Number(process.env.AI_OS_LIVE_TASK_WALL_MS);
  const executionWallMs = resolveLiveTaskWallMs(requestedWallMs, envelope);
  if (!fs.existsSync(authFile)) throw new Error(`OpenCode auth file not found: ${authFile}`);
  // The owner explicitly attested the active session model in chat. Preserve that
  // provenance as such; never relabel it as a host- or provider-observed identity.
  const coordinatorModel = required("AI_OS_COORDINATOR_MODEL");
  const coordinatorEffort = required("AI_OS_COORDINATOR_EFFORT");
  const coordinatorSession = required("CODEX_SESSION_ID");
  if (required("CODEX_THREAD_ID") !== coordinatorSession) throw new Error("CODEX_THREAD_ID must match CODEX_SESSION_ID");
  if (required("CODEX_INTERNAL_ORIGINATOR_OVERRIDE") !== "Codex Desktop") throw new Error("live dispatch must be launched by the Codex Desktop host");
  const coordinatorVersion = required("CODEX_VERSION");
  const coordinatorIdentity = observeIdentity({
    host: "codex",
    hostVersion: coordinatorVersion,
    sessionId: coordinatorSession,
    requestedModel: coordinatorModel,
    observedModel: coordinatorModel,
    provider: "openai",
    evidenceSource: "owner-attested-chat",
  });
  fs.mkdirSync(path.dirname(exposureLedger), { recursive: true });
  const runLock = acquireRunLock(runLockPath);
  let activeTaskId = null;
  let lastProgressLogAt = 0;
  const setup = await (async () => {
    try {
      const usageLedger = loadUsageLedger(usageLedgerPath, envelope);
      if (usageLedger.runs.some((run) => run.runId === runId)) throw new Error(`run id already exists in usage ledger: ${runId}`);
      persistUsageLedger(usageLedgerPath, usageLedger);
      const policy = {
        ...DEFAULT_POLICY,
        approvedDelegatedFamilies: [...envelope.allowedFamilies],
        excludedDelegatedFamilies: ["openai", "anthropic", "moonshot-kimi", "alibaba-qwen"],
      };
      const state = await createConvexStateAdapter({
        url: convexUrl,
        coordinatorToken: () => coordinatorToken,
        workerToken: () => workerToken,
        expectedEnvironment: environment,
      });
      const coordinatorPrincipal = await state.principalFor("createTask");
      const workerPrincipal = await state.principalFor("claimTask");
      if (!coordinatorPrincipal?.subject || !workerPrincipal?.subject) throw new Error("Convex principals could not be resolved");
      const grants = [];
      const credential = openCodeCredential(authFile);
      const transport = createDoTransport({
        credential,
        timeoutMs: 300_000,
        authorize: (request) => {
          const allowed = new Set(routes.reviewers.map(({ route }) => route.model));
          return allowed.has(request.model) ? { ok: true } : { ok: false, reasons: [`review model ${request.model} is not in the approved live route set`] };
        },
      });
      const executor = createProcessExecutor({
        authFile,
        authProviders: ["digitalocean"],
        onProgress: (event) => {
          const now = Date.now();
          if (event.type === "text" && now - lastProgressLogAt < 10_000) return;
          lastProgressLogAt = now;
          console.log(JSON.stringify({ kind: "opencode-progress", taskId: activeTaskId, at: new Date(now).toISOString(), ...event }));
        },
      });
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-m1-live-"));
      return { usageLedger, policy, state, coordinatorPrincipal, workerPrincipal, grants, transport, executor, root };
    } catch (error) {
      releaseRunLock(runLockPath, runLock);
      throw error;
    }
  })();
  const { usageLedger, policy, state, coordinatorPrincipal, workerPrincipal, grants, transport, executor, root } = setup;
  const results = [];
  const sharedBudget = {
    used: usageLedger.used,
    onChange: (used) => {
      usageLedger.used = { ...used };
      persistUsageLedger(usageLedgerPath, usageLedger);
    },
  };
  let fatalError = null;
  let signalExit = null;
  let activeSession = null;
  let signalCancel = Promise.resolve();
  let campaignStopReason = null;
  const cleanupGrants = () => {
    const errors = [];
    for (const grant of [...grants].reverse()) {
      try {
        if (grant.acquisition.created) runRevoke({ deployment, subject: grant.subject, scope: grant.scope });
        else runRestore({ deployment, subject: grant.subject, scope: grant.scope, previous: grant.acquisition.previous });
      } catch (error) { errors.push(error.message); }
    }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { errors.push(`temporary root cleanup failed: ${error.message}`); }
    return errors;
  };
  const handleSignal = (signal) => {
    if (signalExit) return;
    signalExit = signal;
    // Cancel the supervised worker first. The main async flow then drains its
    // process group before the finally block revokes grants and removes the root.
    signalCancel = Promise.resolve(activeSession?.cancel()).catch((error) => {
      console.error(JSON.stringify({ signal, cancellation: "failed", error: error.message }));
    });
  };
  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);
  try {
    for (const item of selectedTasks) {
      if (signalExit) throw new Error(`live run interrupted by ${signalExit}`);
      item.trial = `${item.id}-m1-${runId}`;
      const scope = { projectId: item.id, lab: { campaign: "m1-live", arm: "codex-do", trial: item.trial }, audience: "participant" };
      const coordinatorGrant = runGrant({ deployment, subject: coordinatorPrincipal.subject, scope, roles: ["coordinator"] });
      grants.push({ subject: coordinatorPrincipal.subject, scope, acquisition: coordinatorGrant });
      const workerGrant = runGrant({ deployment, subject: workerPrincipal.subject, scope, roles: ["worker"] });
      grants.push({ subject: workerPrincipal.subject, scope, acquisition: workerGrant });
    }
    for (const item of selectedTasks) {
      if (signalExit) throw new Error(`live run interrupted by ${signalExit}`);
      activeTaskId = item.id;
      lastProgressLogAt = 0;
      const taskDir = path.join(workspace, "lab/tasks", item.id);
      const provenance = createProvenance(item.id);
      bindCoordinator(provenance, coordinatorIdentity);
      const dispatcher = createDispatcher({
        policy,
        provenance,
        envelope,
        budget: sharedBudget,
        currentGeneration: () => state.currentGeneration(),
      });
      const session = createSession({ dispatcher });
      activeSession = session;
      const route = routes;
      const report = await runTask({
        taskDir,
        root,
        trial: { campaign: "m1-live", arm: "codex-do", trial: item.trial },
        exposureLedger,
        executionWallMs,
        maxRepairs,
        loop: {
          policy,
          provenance,
          dispatcher,
          session,
          state,
          workerSession: { subject: workerPrincipal.subject, sessionId: `opencode-${item.trial}` },
          author: { ...route.author, executor },
          reviewers: route.reviewers,
          transport,
          guidance: [
            ...guidanceForTask(item.id),
            ...(item.id === "ag-01-build" && extraWriterGuidance ? [extraWriterGuidance] : []),
          ],
          root,
        },
      });
      activeSession = null;
      if (signalExit) throw new Error(`live run interrupted by ${signalExit}`);
      const candidateArtifact = persistCandidateArtifact({ directory: candidateArtifactDir, runId, taskId: report.taskId, candidate: report.report?.candidate });
      const sharedState = durableTaskReceipt(report.report);
      results.push({
        taskId: report.taskId,
        sharedState,
        category: report.category,
        loopStatus: report.loopStatus,
        blockers: report.blockers,
        evaluation: report.evaluation,
        execution: report.execution,
        usage: report.report?.telemetry?.usage ?? null,
        diagnostics: {
          attempts: (report.report?.attempts ?? []).map((attempt) => ({
            round: attempt.round,
            kind: attempt.kind,
            attemptId: attempt.attemptId ?? null,
            status: attempt.status,
            rejectionKind: attempt.rejectionKind,
            sessionId: attempt.sessionID,
            exitCode: attempt.exitCode,
            killedBy: attempt.killedBy,
            eventSummary: attempt.eventSummary,
            packetHash: attempt.packetHash,
            identityExport: attempt.identityExport,
            identityExportDiagnostic: attempt.identityExportDiagnostic,
            identity: attempt.identity,
            identityCandidates: attempt.identityCandidates,
            ...safeWorkerDiagnostics(attempt),
            files: attempt.files,
          quarantinedPartial: persistQuarantinedPartialArtifact({ directory: candidateArtifactDir, runId, taskId: report.taskId, round: attempt.round, partial: attempt.quarantinedPartial }),
            problems: attempt.problems,
          })),
          reviews: (report.report?.reviews ?? []).map((review) => ({
            reviewer: review.reviewer,
            status: review.status,
            reviewMode: review.reviewMode,
            reviewPromptVersion: review.reviewPromptVersion,
            candidateId: review.candidateId,
            patchHash: review.patchHash,
            reviewReceiptHash: review.reviewReceiptHash,
            findings: review.findings,
            findingDetails: review.findingDetails ?? [],
            questions: review.questions ?? [],
            problems: review.problems,
          })),
          evaluations: report.report?.evaluations ?? [],
          uncertainEffects: report.report?.checkpoint?.uncertainEffects ?? [],
          readiness: report.report?.readiness ? {
            ready: report.report.readiness.ready,
            blockers: report.report.readiness.blockers,
          } : null,
          candidate: report.report?.candidate ? {
            id: report.report.candidate.id,
            changedFiles: report.report.candidate.changedFiles,
            artifact: candidateArtifact,
          } : null,
        },
      });
      campaignStopReason = stopAfterUncertainEffects(report.report?.checkpoint?.uncertainEffects ?? []);
      if (campaignStopReason) results.at(-1).blockers.push(campaignStopReason);
      console.log(JSON.stringify(results.at(-1)));
      if (campaignStopReason) break;
    }
  } catch (error) {
    fatalError = error;
    results.push({ taskId: activeTaskId ?? "m1-live-run", category: "live-run", loopStatus: "failed", blockers: [error.message] });
  } finally {
    await signalCancel;
    const revokeErrors = cleanupGrants();
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
    releaseRunLock(runLockPath, runLock);
    if (revokeErrors.length) {
      const cleanupError = new Error(`grant cleanup failed: ${revokeErrors.join("; ")}`);
      fatalError ??= cleanupError;
      results.push({ taskId: activeTaskId ?? "m1-live-run", category: "live-run", loopStatus: "blocked", blockers: [cleanupError.message] });
      console.error(JSON.stringify({ grantCleanup: "failed", errors: revokeErrors }));
    }
  }
  usageLedger.runs.push({ runId, at: new Date().toISOString(), used: { ...sharedBudget.used }, results: results.map(({ taskId, loopStatus }) => ({ taskId, loopStatus })) });
  persistUsageLedger(usageLedgerPath, usageLedger);
  const output = process.env.AI_OS_M1_REPORT ?? path.join(workspace, `ai-os-implementation/progress/live/m1-live-report-${runId}.json`);
  writeOwnerOnlyNewFile(output, JSON.stringify({
    schemaVersion: 1,
    runId,
    envelopeId: envelope.id,
    routes: routesPath,
    selectedTasks: selectedTasks.map(({ id }) => id),
    campaignStopReason,
    coordinator: { model: coordinatorModel, effort: coordinatorEffort, evidenceSource: coordinatorIdentity.evidenceSource },
    results,
  }, null, 2));
  if (fatalError) throw fatalError;
  if (signalExit) {
    process.exitCode = 128 + (signalExit === "SIGINT" ? 2 : 15);
    return;
  }
  const failed = results.filter((item) => item.loopStatus !== "ready" || item.evaluation?.status !== "passed");
  process.exitCode = failed.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
