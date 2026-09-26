import crypto from "node:crypto";

// Cross-task queue and capacity scheduling (S11b). It extends S11a rather than
// replacing it: the scheduler decides which ready job may start within the observed
// capacity; each start still needs its task dispatcher's permit, which remains the
// only authority to spend. Capacity figures are live facts supplied by the caller
// (provider headers, executor inventory), never a stored tier table.

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const WINDOW_MS = 60_000;
export const JOB_STATES = Object.freeze(["queued", "running", "succeeded", "failed", "parked", "uncertain", "cancelled"]);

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
  let limits = structuredClone(capacity);
  const jobs = new Map();
  const starts = []; // { at, modelId, tokens }
  let closed = false;
  let sequence = 0;
  let creditsHeld = 0;
  let peakRunning = 0;
  const finished = [];

  const running = () => [...jobs.values()].filter((job) => job.state === "running");
  // Uncertain jobs keep holding their slot and credits until reconciled.
  const holding = () => [...jobs.values()].filter((job) => job.state === "running" || job.state === "uncertain");
  const recent = (modelId) => starts.filter((start) => start.modelId === modelId && start.at > now() - WINDOW_MS);

  function submit(job) {
    if (closed) return { status: "refused", reason: "scheduler closed" };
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

  function blockers(job) {
    const reasons = [];
    const eligibility = job.eligible();
    if (!eligibility.ok) return [`ineligible: ${eligibility.reason}`];
    if (job.notBefore > now()) reasons.push(`backing off until ${job.notBefore}`);
    const unmet = job.dependsOn.filter((id) => jobs.get(id)?.state !== "succeeded");
    if (unmet.length) reasons.push(`waiting on ${unmet.join(", ")}`);
    const held = holding();
    const writerSlots = Math.max(0, limits.executorSlots - (limits.reviewReservedSlots ?? 0));
    if (held.length >= limits.executorSlots) reasons.push("no executor slot");
    else if (job.role !== "review" && held.filter((item) => item.role !== "review").length >= writerSlots) reasons.push("remaining slots are reserved for review");
    if (job.needsBuild && held.filter((item) => item.needsBuild).length >= (limits.buildSlots ?? 0)) reasons.push("no build/test slot");
    const model = limits.models?.[job.modelId];
    if (!model) reasons.push(`no observed capacity for ${job.modelId}`);
    else {
      const window = recent(job.modelId);
      if (window.length + 1 > model.rpm) reasons.push(`${job.modelId} request rate at ${model.rpm}/min`);
      if (window.reduce((sum, start) => sum + start.tokens, 0) + worstCaseTokens(job.estimate) > model.tpm) reasons.push(`${job.modelId} token rate at ${model.tpm}/min`);
    }
    if (creditsHeld + job.estimate.credits > limits.globalCredits) reasons.push("global spend reservation exhausted");
    return reasons;
  }

  const effectivePriority = (job) => job.priority + Math.min(maxAgeBoost, Math.floor((now() - job.enqueuedAt) / agingMs));

  // Start the best ready job within capacity, or explain why nothing can start.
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
      job.state = "running";
      job.attempts += 1;
      job.startedAt = now();
      job.queueDelayMs = job.startedAt - job.enqueuedAt;
      job.heldCredits = job.estimate.credits;
      creditsHeld += job.heldCredits;
      starts.push({ at: now(), modelId: job.modelId, tokens: worstCaseTokens(job.estimate) });
      peakRunning = Math.max(peakRunning, running().length);
      return { job: { identity: job.identity, role: job.role, modelId: job.modelId, goal: job.goal, attempt: job.attempts, estimate: { ...job.estimate } } };
    }
    return { job: null, waiting };
  }

  function get(identity, state) {
    const job = jobs.get(identity);
    if (!job) throw new Error(`unknown job ${identity}`);
    if (state && job.state !== state) throw new Error(`job ${identity} is ${job.state}, not ${state}`);
    return job;
  }

  // outcome: success | failure | overloaded (429/5xx backpressure) | uncertain (lost response).
  function complete(identity, { outcome, usage = null }) {
    const job = get(identity, "running");
    if (!["success", "failure", "overloaded", "uncertain"].includes(outcome)) throw new Error(`unknown outcome ${outcome}`);
    const spent = usage?.credits ?? job.heldCredits;
    finished.push({ identity, outcome, role: job.role, queueDelayMs: job.queueDelayMs, tokens: usage?.tokens ?? null, at: now() });
    if (outcome === "uncertain") {
      // Effects unknown: keep holding capacity; never retried automatically.
      job.state = "uncertain";
      return { state: job.state };
    }
    creditsHeld -= job.heldCredits;
    job.heldCredits = 0;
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

  function reconcile(identity, { observed, usage = null }) {
    const job = get(identity, "uncertain");
    if (!["completed", "not-run", "unknown"].includes(observed)) throw new Error(`unknown reconciliation ${observed}`);
    if (observed === "unknown") return { state: job.state };
    creditsHeld -= job.heldCredits;
    job.spentCredits = (job.spentCredits ?? 0) + (observed === "not-run" ? 0 : (usage?.credits ?? job.heldCredits));
    job.heldCredits = 0;
    job.state = observed === "completed" ? "succeeded" : "queued";
    return { state: job.state };
  }

  // An executor disappeared mid-run: its job's effects are unknown, and the slot is gone.
  function executorLost(identity) {
    const job = get(identity, "running");
    job.state = "uncertain";
    limits = { ...limits, executorSlots: Math.max(0, limits.executorSlots - 1) };
    return { state: job.state, executorSlots: limits.executorSlots };
  }

  // Live capacity changed (headers, inventory). A reduction only slows new starts;
  // growth never adds authority beyond each task's own envelope and permits.
  function setCapacity(partial) {
    limits = { ...limits, ...structuredClone(partial), models: { ...limits.models, ...(partial.models ?? {}) } };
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
      retryWasteAttempts: finished.filter((item) => item.outcome !== "success").length,
      acceptedCompletions: successes.length,
      creditsHeld,
    };
  }

  return {
    submit,
    next,
    complete,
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
  if (candidate.gatePassRate < baseline.gatePassRate) reasons.push(`quality gate pass rate fell ${baseline.gatePassRate} -> ${candidate.gatePassRate}`);
  if (candidate.reviewPassRate < baseline.reviewPassRate) reasons.push("independent review pass rate fell");
  if (candidate.retryWaste > baseline.retryWaste * 1.2) reasons.push("retry waste rose more than 20%");
  const better = candidate.acceptedPerHour > baseline.acceptedPerHour || candidate.p50LatencyMs < baseline.p50LatencyMs;
  if (!reasons.length && !better) reasons.push("no measured gain in accepted throughput or latency (more agents alone is not a win)");
  return { adopt: reasons.length === 0, reasons };
}
