import crypto from "node:crypto";

// Cross-task queue and capacity scheduling (S11b). It extends S11a rather than
// replacing it: the scheduler decides which ready job may start within the observed
// capacity; each start still needs its task dispatcher's permit, which remains the
// only authority to spend. Capacity figures are live facts supplied by the caller
// (provider headers, executor inventory), never a stored tier table.

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const WINDOW_MS = 60_000;
export const JOB_STATES = Object.freeze(["queued", "reserved", "running", "succeeded", "failed", "parked", "uncertain", "cancelled"]);
const ESTIMATE_FIELDS = ["tokens", "outputTokens", "reasoningTokens", "credits"];
const CAPACITY_FIELDS = ["executorSlots", "reviewReservedSlots", "buildSlots", "globalCredits"];
const INTEGER_CAPACITY_FIELDS = new Set(["executorSlots", "reviewReservedSlots", "buildSlots"]);

function validateCapacityScalars(capacity, { requireAll = false } = {}) {
  for (const field of CAPACITY_FIELDS) {
    if ((requireAll || Object.hasOwn(capacity ?? {}, field)) && !(Number.isFinite(capacity?.[field]) && capacity[field] >= 0 && (!INTEGER_CAPACITY_FIELDS.has(field) || Number.isSafeInteger(capacity[field])))) {
      throw new Error(`capacity ${field} must be finite and non-negative${INTEGER_CAPACITY_FIELDS.has(field) ? " and an integer" : ""}`);
    }
  }
  for (const [modelId, model] of Object.entries(capacity?.models ?? {})) {
    for (const field of ["rpm", "tpm"]) {
      if (Object.hasOwn(model, field) && !(Number.isFinite(model[field]) && model[field] >= 0)) throw new Error(`capacity for ${modelId} ${field} must be finite and non-negative`);
    }
  }
}

function stable(value) {
  return JSON.stringify(value, (key, item) => (item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item));
}

// Same goal, scope, source snapshot and role is the same work. A new source revision
// is different work, not a duplicate.
export function jobIdentity({ goal, scope, sourceTree, role }) {
  if (!goal || !scope || !/^[0-9a-f]{40}$/.test(sourceTree ?? "") || !role) throw new Error("job identity needs goal, scope, a 40-hex source tree and role");
  return `job-${sha256(stable({ goal: String(goal).trim(), scope, sourceTree, role })).slice(0, 24)}`;
}

const worstCaseTokens = (estimate) => (estimate.tokens ?? 0) + (estimate.outputTokens ?? 0) + (estimate.reasoningTokens ?? 0);

export function createScheduler({ capacity, backoff = { baseMs: 2_000, maxMs: 60_000, maxAttempts: 3 }, agingMs = 30_000, maxAgeBoost = 5, now = () => Date.now() }) {
  validateCapacityScalars(capacity, { requireAll: true });
  for (const [modelId, model] of Object.entries(capacity.models ?? {})) {
    if (!Number.isFinite(model?.rpm) || !Number.isFinite(model?.tpm) || model.rpm < 0 || model.tpm < 0) throw new Error(`capacity for ${modelId} needs finite non-negative rpm and tpm`);
  }
  let limits = structuredClone(capacity);
  const jobs = new Map();
  const starts = []; // { at, modelId, tokens }
  let closed = false;
  let sequence = 0;
  let creditsHeld = 0;
  let creditsSpent = 0; // settled spend counts against the global ceiling for good
  let peakRunning = 0;
  const finished = [];

  const running = () => [...jobs.values()].filter((job) => job.state === "running");
  // Reserved (dequeued, awaiting its dispatcher permit) and uncertain jobs keep
  // holding their slot and credits.
  const holding = () => [...jobs.values()].filter((job) => ["reserved", "running"].includes(job.state) || (job.state === "uncertain" && !job.executorLost));
  // Rate windows count launches plus reservations that may launch now.
  const recent = (modelId, excludeIdentity = null) => [
    ...starts.filter((start) => start.modelId === modelId && start.at > now() - WINDOW_MS),
    ...[...jobs.values()].filter((job) => job.state === "reserved" && job.identity !== excludeIdentity && job.modelId === modelId).map((job) => ({ tokens: worstCaseTokens(job.estimate) })),
  ];

  function submit(job) {
    if (closed) return { status: "refused", reason: "scheduler closed" };
    if (!job.estimate || !Number.isFinite(job.estimate.tokens) || job.estimate.tokens < 0 || !Number.isFinite(job.estimate.credits) || job.estimate.credits < 0) {
      throw new Error("estimate tokens and credits are required and must be finite and non-negative");
    }
    const bad = ESTIMATE_FIELDS.filter((key) => job.estimate?.[key] !== undefined && !(Number.isFinite(job.estimate[key]) && job.estimate[key] >= 0));
    if (bad.length) throw new Error(`estimate ${bad.join(", ")} must be finite and non-negative`);
    const identity = jobIdentity(job);
    const existing = jobs.get(identity);
    // Queued, running, uncertain, parked or completed work is not submitted twice.
    if (existing && existing.state !== "failed" && existing.state !== "cancelled") return { identity, status: "duplicate", state: existing.state };
    jobs.set(identity, {
      identity,
      goal: job.goal,
      role: job.role,
      modelId: job.modelId,
      priority: job.priority ?? 0,
      estimate: { tokens: 0, outputTokens: 0, reasoningTokens: 0, credits: 0, ...job.estimate },
      needsBuild: Boolean(job.needsBuild),
      dependsOn: job.dependsOn ?? [],
      eligible: job.eligible ?? (() => ({ ok: true })),
      state: "queued",
      order: (sequence += 1),
      enqueuedAt: now(),
      notBefore: 0,
      attempts: 0,
      startedAt: null,
    });
    return { identity, status: "queued" };
  }

  function blockers(job, { excludeIdentity = null } = {}) {
    const reasons = [];
    const eligibility = job.eligible();
    if (!eligibility.ok) return [`ineligible: ${eligibility.reason}`];
    if (job.notBefore > now()) reasons.push(`backing off until ${job.notBefore}`);
    const unmet = job.dependsOn.filter((id) => jobs.get(id)?.state !== "succeeded");
    if (unmet.length) reasons.push(`waiting on ${unmet.join(", ")}`);
    const held = holding().filter((item) => item.identity !== excludeIdentity);
    const writerSlots = Math.max(0, limits.executorSlots - (limits.reviewReservedSlots ?? 0));
    if (held.length >= limits.executorSlots) reasons.push("no executor slot");
    else if (job.role !== "review" && held.filter((item) => item.role !== "review").length >= writerSlots) reasons.push("remaining slots are reserved for review");
    if (job.needsBuild && held.filter((item) => item.needsBuild).length >= (limits.buildSlots ?? 0)) reasons.push("no build/test slot");
    const model = Object.hasOwn(limits.models ?? {}, job.modelId) ? limits.models[job.modelId] : null;
    if (!model) reasons.push(`no observed capacity for ${job.modelId}`);
    else {
      const window = recent(job.modelId, excludeIdentity);
      if (window.length + 1 > model.rpm) reasons.push(`${job.modelId} request rate at ${model.rpm}/min`);
      if (window.reduce((sum, start) => sum + start.tokens, 0) + worstCaseTokens(job.estimate) > model.tpm) reasons.push(`${job.modelId} token rate at ${model.tpm}/min`);
    }
    const excludedCredits = excludeIdentity === job.identity ? job.heldCredits : 0;
    if (creditsSpent + creditsHeld - excludedCredits + job.estimate.credits > limits.globalCredits) reasons.push("global spend reservation exhausted");
    return reasons;
  }

  const effectivePriority = (job) => job.priority + Math.min(maxAgeBoost, Math.floor((now() - job.enqueuedAt) / agingMs));

  // Reserve the best ready job within capacity, or explain why nothing can start.
  // The caller then obtains the task dispatcher's permit and calls launch(), or
  // unreserve() when the permit is denied; neither path is counted as an attempt.
  function next() {
    if (closed) return { job: null, reason: "closed: no new dequeue or launch" };
    const queued = [...jobs.values()].filter((job) => job.state === "queued").sort((a, b) => effectivePriority(b) - effectivePriority(a) || a.order - b.order);
    const waiting = [];
    for (const job of queued) {
      const reasons = blockers(job);
      if (reasons.length) {
        waiting.push({ identity: job.identity, reasons });
        continue;
      }
      job.state = "reserved";
      job.heldCredits = job.estimate.credits;
      creditsHeld += job.heldCredits;
      return { job: { identity: job.identity, role: job.role, modelId: job.modelId, goal: job.goal, attempt: job.attempts + 1, estimate: { ...job.estimate } } };
    }
    return { job: null, waiting };
  }

  function get(identity, state) {
    const job = jobs.get(identity);
    if (!job) throw new Error(`unknown job ${identity}`);
    if (state && job.state !== state) throw new Error(`job ${identity} is ${job.state}, not ${state}`);
    return job;
  }

  function launch(identity) {
    const job = get(identity, "reserved");
    if (closed) {
      unreserve(identity, "closed before launch");
      return { launched: false, reason: "closed: no new launch" };
    }
    const liveBlockers = blockers(job, { excludeIdentity: identity });
    if (liveBlockers.length) {
      unreserve(identity, `capacity changed before launch: ${liveBlockers.join("; ")}`);
      return { launched: false, reason: `capacity changed before launch: ${liveBlockers.join("; ")}` };
    }
    job.state = "running";
    job.executorLost = false;
    job.attempts += 1;
    job.startedAt = now();
    job.queueDelayMs = job.startedAt - job.enqueuedAt;
    starts.push({ at: now(), modelId: job.modelId, tokens: worstCaseTokens(job.estimate) });
    peakRunning = Math.max(peakRunning, running().length);
    return { launched: true, attempt: job.attempts };
  }

  function unreserve(identity, reason) {
    const job = get(identity, "reserved");
    creditsHeld -= job.heldCredits;
    job.heldCredits = 0;
    job.state = "queued";
    job.lastDenial = reason ?? null;
    job.notBefore = Math.max(job.notBefore, now() + Math.max(0, backoff.baseMs));
    return { state: job.state };
  }

  function settledCredits(usage, fallback) {
    const credits = usage?.credits ?? fallback;
    if (!Number.isFinite(credits) || credits < 0) throw new Error("settled credits must be finite and non-negative");
    return credits;
  }

  // outcome: success | failure | overloaded (429/5xx backpressure) | uncertain (lost response).
  function complete(identity, { outcome, usage = null }) {
    const job = get(identity, "running");
    if (!["success", "failure", "overloaded", "uncertain"].includes(outcome)) throw new Error(`unknown outcome ${outcome}`);
    const spent = outcome === "uncertain" ? null : settledCredits(usage, job.heldCredits);
    const record = { identity, outcome, role: job.role, queueDelayMs: job.queueDelayMs, tokens: usage?.tokens ?? null, at: now() };
    finished.push(record);
    if (outcome === "uncertain") {
      // Effects unknown: keep holding capacity; never retried automatically.
      job.state = "uncertain";
      job.pendingRecord = record;
      return { state: job.state };
    }
    creditsHeld -= job.heldCredits;
    job.heldCredits = 0;
    creditsSpent += spent;
    job.spentCredits = (job.spentCredits ?? 0) + spent;
    if (outcome === "overloaded") {
      if (job.attempts >= backoff.maxAttempts) {
        job.state = "parked";
        return { state: job.state, checkpoint: `parked after ${job.attempts} overloaded attempts; resume needs an explicit decision` };
      }
      job.state = "queued";
      job.notBefore = now() + Math.min(backoff.maxMs, backoff.baseMs * 2 ** (job.attempts - 1));
      return { state: job.state, notBefore: job.notBefore };
    }
    job.state = outcome === "success" ? "succeeded" : "failed";
    return { state: job.state };
  }

  // observed: completed (succeeded), completed-failed, not-run, or unknown (keep holding).
  function reconcile(identity, { observed, usage = null }) {
    const job = get(identity, "uncertain");
    if (!["completed", "completed-failed", "not-run", "unknown"].includes(observed)) throw new Error(`unknown reconciliation ${observed}`);
    if (observed === "unknown") return { state: job.state };
    const spent = observed === "not-run" ? 0 : settledCredits(usage, job.heldCredits);
    creditsHeld -= job.heldCredits;
    creditsSpent += spent;
    job.spentCredits = (job.spentCredits ?? 0) + spent;
    job.heldCredits = 0;
    job.state = { completed: "succeeded", "completed-failed": "failed", "not-run": "queued" }[observed];
    // The measurement follows what actually happened.
    if (job.pendingRecord) job.pendingRecord.outcome = { completed: "success", "completed-failed": "failure", "not-run": "not-run" }[observed];
    job.pendingRecord = null;
    return { state: job.state };
  }

  // An explicit decision to try a parked job again, with a fresh backoff budget.
  function resume(identity, { decidedBy }) {
    if (!decidedBy) throw new Error("resuming a parked job needs an explicit decision");
    if (closed) throw new Error("closed: no resume");
    const job = get(identity, "parked");
    Object.assign(job, { state: "queued", attempts: 0, notBefore: 0, resumedBy: decidedBy });
    return { state: job.state };
  }

  // An executor disappeared mid-run: its job's effects are unknown, and the slot is gone.
  function executorLost(identity) {
    const job = get(identity, "running");
    const record = { identity, outcome: "uncertain", role: job.role, queueDelayMs: job.queueDelayMs, tokens: null, at: now() };
    job.state = "uncertain";
    job.executorLost = true;
    job.pendingRecord = record;
    finished.push(record);
    limits = { ...limits, executorSlots: Math.max(0, limits.executorSlots - 1) };
    return { state: job.state, executorSlots: limits.executorSlots };
  }

  // Live capacity changed (headers, inventory). A reduction only slows new starts;
  // growth never adds authority beyond each task's own envelope and permits.
  function setCapacity(partial) {
    validateCapacityScalars(partial);
    const models = { ...limits.models };
    for (const [modelId, update] of Object.entries(partial.models ?? {})) {
      const merged = { ...models[modelId], ...update };
      if (!Number.isFinite(merged.rpm) || !Number.isFinite(merged.tpm) || merged.rpm < 0 || merged.tpm < 0) throw new Error(`capacity for ${modelId} needs both rpm and tpm to be finite and non-negative`);
      models[modelId] = merged;
    }
    limits = { ...limits, ...structuredClone(partial), models };
  }

  function cancel(identity) {
    const job = get(identity);
    if (job.state !== "queued") throw new Error(`only queued jobs can be cancelled; ${identity} is ${job.state}`);
    job.state = "cancelled";
  }

  function metrics() {
    const all = [...jobs.values()];
    const delays = finished.filter((item) => item.queueDelayMs !== undefined).map((item) => item.queueDelayMs);
    const successes = finished.filter((item) => item.outcome === "success");
    return {
      queued: all.filter((job) => job.state === "queued").length,
      running: running().length,
      uncertain: all.filter((job) => job.state === "uncertain").length,
      parked: all.filter((job) => job.state === "parked").length,
      peakSaturation: limits.executorSlots ? peakRunning / limits.executorSlots : null,
      queueDelayMs: delays.length ? { mean: Math.round(delays.reduce((sum, value) => sum + value, 0) / delays.length), max: Math.max(...delays) } : null,
      retryWasteAttempts: finished.filter((item) => !["success", "uncertain", "not-run"].includes(item.outcome)).length,
      acceptedCompletions: successes.length,
      creditsHeld,
      creditsSpent,
    };
  }

  return {
    submit,
    next,
    launch,
    unreserve,
    complete,
    resume,
    reconcile,
    executorLost,
    setCapacity,
    cancel,
    close: () => {
      closed = true;
    },
    job: (identity) => {
      const { eligible, ...rest } = get(identity);
      return structuredClone(rest);
    },
    metrics,
  };
}

// Staged concurrency experiments: a higher level is adopted only when accepted
// throughput or latency improves with the quality gates unchanged.
export function concurrencyDecision({ baseline, candidate }) {
  const reasons = [];
  const fields = ["gatePassRate", "reviewPassRate", "retryWaste", "acceptedPerHour", "p50LatencyMs"];
  const missing = fields.filter((key) => !Number.isFinite(baseline?.[key]) || !Number.isFinite(candidate?.[key]));
  if (missing.length) return { adopt: false, reasons: [`unmeasured: ${missing.join(", ")}`] };
  if (candidate.gatePassRate < baseline.gatePassRate) reasons.push(`quality gate pass rate fell ${baseline.gatePassRate} -> ${candidate.gatePassRate}`);
  if (candidate.reviewPassRate < baseline.reviewPassRate) reasons.push("independent review pass rate fell");
  if (candidate.retryWaste > baseline.retryWaste * 1.2) reasons.push("retry waste rose more than 20%");
  const better = candidate.acceptedPerHour > baseline.acceptedPerHour || candidate.p50LatencyMs < baseline.p50LatencyMs;
  if (!reasons.length && !better) reasons.push("no measured gain in accepted throughput or latency (more agents alone is not a win)");
  return { adopt: reasons.length === 0, reasons };
}
