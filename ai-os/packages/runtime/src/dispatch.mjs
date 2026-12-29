import { canInvoke } from "./access.mjs";
import { qualificationFingerprint, qualificationFor } from "./do-catalog.mjs";
import { checkDelegatedRoute, checkWriter, currentCoordinator, relevantFamilies, reviewEligibility } from "./policy.mjs";

// Guarded dispatch with reserved limits and approved automatic fallback.
// permit() is synchronous on purpose: check-and-reserve and the close fence happen
// in one step, so concurrent callers cannot oversubscribe or slip past close().
// enter() re-checks close and expiry, because a reservation is not a launch.

export const LIMIT_KEYS = Object.freeze(["calls", "retries", "repairs", "tokens", "outputTokens", "reasoningTokens", "wallMs", "credits"]);
// Dimensions a caller may estimate; call/retry/repair counts come from history.
export const ESTIMATE_KEYS = Object.freeze(["tokens", "outputTokens", "reasoningTokens", "wallMs", "credits"]);
export const FUNDING = Object.freeze(["construction-subscription", "downstream-do", "produced-app", "grader"]);
// Classified provider failures that may move work to another preapproved route.
export const FALLBACK_TRIGGERS = Object.freeze(["transport", "capability", "malformed", "interrupted", "quality-repair-exhausted"]);
// Deliberately finite fixture defaults; production limits come from an approved envelope.
export const TEST_ENVELOPE_LIMITS = Object.freeze({ calls: 10, retries: 3, repairs: 2, tokens: 200_000, outputTokens: 40_000, reasoningTokens: 40_000, wallMs: 30 * 60_000, credits: 5 });

const GLOBAL_BLOCKERS = new Set(["closed", "expired", "unreconciled", "limit", "wrong-task", "stale-fence"]);
const FUNDING_FOR_PURPOSE = { participant: "downstream-do", "produced-app-runtime": "produced-app", evaluator: "grader", construction: "construction-subscription" };
// A fallback may only follow an attempt that actually failed or verifiably did not run.
const FAILED_STATES = new Set(["failure", "reconciled-not-run"]);

export class DispatchDenied extends Error {
  constructor(code, reasons) {
    super(`${code}: ${reasons.join("; ")}`);
    this.code = code;
    this.reasons = reasons;
  }
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

export function validateEnvelope(envelope) {
  const errors = [];
  if (!envelope?.id) errors.push("envelope id required");
  if (!FUNDING.includes(envelope?.funding)) errors.push(`unknown funding ${envelope?.funding}`);
  if (!Number.isFinite(envelope?.expiresAt)) errors.push("envelope needs an expiry");
  for (const key of LIMIT_KEYS) {
    if (!Number.isFinite(envelope?.limits?.[key]) || envelope.limits[key] < 0) errors.push(`limit ${key} must be a finite non-negative number`);
  }
  if (envelope?.cashFallback !== false) errors.push("cash fallback must be explicitly false (no approved cash authority)");
  return errors;
}

function amountErrors(amounts, keys, label) {
  const errors = [];
  for (const [key, value] of Object.entries(amounts ?? {})) {
    if (!keys.includes(key)) errors.push(`${label}.${key} is not an allowed dimension`);
    else if (!Number.isFinite(value) || value < 0) errors.push(`${label}.${key} must be a finite non-negative number`);
  }
  return errors;
}

// `currentGeneration(taskId)` must read the task's generation from authoritative
// shared state; the request's own copy is only compared against it.
export function createDispatcher({ policy, provenance, envelope, currentGeneration, now = () => Date.now(), budget = null }) {
  if (typeof currentGeneration !== "function") throw new Error("dispatcher needs an authoritative currentGeneration(taskId) reader");
  // Validate once and keep an immutable snapshot, so later caller mutation grants nothing.
  const frozenEnvelope = envelope ? deepFreeze(structuredClone(envelope)) : null;
  const envelopeErrors = frozenEnvelope ? validateEnvelope(frozenEnvelope) : ["no approved envelope; metered dispatch is disabled"];
  const used = budget?.used ?? Object.fromEntries(LIMIT_KEYS.map((key) => [key, 0]));
  if (budget && (typeof budget !== "object" || !budget.used || LIMIT_KEYS.some((key) => !Number.isFinite(used[key]) || used[key] < 0))) {
    throw new Error("shared dispatch budget must contain finite non-negative usage for every limit dimension");
  }
  const permits = new Map();
  let closed = false;
  let sequence = 0;

  const remaining = () => Object.fromEntries(LIMIT_KEYS.map((key) => [key, (frozenEnvelope?.limits?.[key] ?? 0) - used[key]]));
  const publishBudget = () => budget?.onChange?.(structuredClone(used));
  const charge = (amounts, sign = 1, { publish = true } = {}) => {
    for (const key of LIMIT_KEYS) used[key] += sign * (amounts[key] ?? 0);
    if (publish) publishBudget();
  };
  const snapshot = (permitRecord) => deepFreeze(structuredClone(permitRecord));
  const taskPermits = (taskId) => [...permits.values()].filter((item) => item.taskId === taskId);
  const unresolvedUncertain = (taskId) => taskPermits(taskId).filter((item) => item.state === "uncertain");
  const inFlight = (taskId) => taskPermits(taskId).filter((item) => item.state === "entered");

  function evaluate({ taskId, taskGeneration, coordinatorEpoch, role, route, qualification, estimate = {}, kind = "initial" }) {
    const reasons = [];
    if (closed) return { code: "closed", reasons: ["coordinator closed; no new attempts, retries or reroutes"] };
    if (envelopeErrors.length) return { code: "no-authority", reasons: envelopeErrors };
    if (now() >= frozenEnvelope.expiresAt) return { code: "expired", reasons: ["authorization envelope expired"] };
    if (taskId !== provenance.taskId) return { code: "wrong-task", reasons: [`dispatcher is bound to ${provenance.taskId}, not ${taskId}`] };
    if (taskGeneration !== currentGeneration(taskId)) return { code: "stale-fence", reasons: ["task generation changed in shared state; re-read before dispatch"] };
    const coordinator = currentCoordinator(provenance);
    if (!coordinator || coordinator.epoch !== coordinatorEpoch) reasons.push("dispatch must come from the current coordinator epoch");
    const estimateErrors = amountErrors(estimate, ESTIMATE_KEYS, "estimate");
    if (estimateErrors.length) return { code: "invalid-request", reasons: estimateErrors };
    if (!["initial", "retry", "repair"].includes(kind)) return { code: "invalid-request", reasons: [`unknown attempt kind ${kind}`] };
    const routeCheck = checkDelegatedRoute(policy, { role, route });
    if (!routeCheck.ok) return { code: "policy", reasons: routeCheck.reasons };
    const expectedFunding = FUNDING_FOR_PURPOSE[route.purpose];
    if (frozenEnvelope.funding !== expectedFunding) reasons.push(`envelope funds ${frozenEnvelope.funding}, route purpose needs ${expectedFunding}`);
    const access = canInvoke(route.access);
    if (!access.ok) return { code: "no-authority", reasons: [`route access incomplete: ${access.reason}`] };
    // The qualification must belong to the model this route actually serves.
    if (!route.catalogEntry || route.catalogEntry.modelId !== route.identity?.observedModel) {
      reasons.push("route catalog entry does not match its observed model");
    } else {
      let fingerprint = null;
      try {
        fingerprint = qualificationFingerprint({ ...qualification, role, modelId: route.catalogEntry.modelId });
      } catch (error) {
        reasons.push(`qualification context incomplete: ${error.message}`);
      }
      if (fingerprint && !qualificationFor(route.catalogEntry, fingerprint)) reasons.push("route is not qualified for this role fingerprint");
    }
    if (role === "implement") {
      const writer = checkWriter(provenance, route.identity);
      if (!writer.ok) reasons.push(...writer.reasons);
    }
    if (role === "review") {
      const eligibility = reviewEligibility(provenance, route.identity, { purpose: route.purpose });
      if (!eligibility.eligible) reasons.push(...eligibility.blockers);
    }
    if (reasons.length) return { code: "policy", reasons };
    if (unresolvedUncertain(taskId).length) return { code: "unreconciled", reasons: ["an earlier attempt has uncertain effects; reconcile before new work"] };
    if (inFlight(taskId).length) return { code: "unreconciled", reasons: ["an attempt on this task is still running; settle it first"] };
    // Counters come from history, not from the caller: a repeated attempt in the
    // same role is a retry unless it is an explicit repair. A first review after
    // implementation is not a retry.
    const prior = taskPermits(taskId).filter((item) => item.state !== "released" && item.role === role).length;
    const need = {
      ...Object.fromEntries(ESTIMATE_KEYS.map((key) => [key, estimate[key] ?? 0])),
      calls: 1,
      retries: kind !== "repair" && prior > 0 ? 1 : 0,
      repairs: kind === "repair" ? 1 : 0,
    };
    const left = remaining();
    const over = LIMIT_KEYS.filter((key) => need[key] > left[key]);
    if (over.length) return { code: "limit", reasons: over.map((key) => `${key}: need ${need[key]}, remaining ${left[key]}`) };
    return { code: "ok", need };
  }

  function permit(request) {
    const decision = evaluate(request);
    if (decision.code !== "ok") throw new DispatchDenied(decision.code, decision.reasons);
    charge(decision.need);
    const id = `permit-${(sequence += 1)}`;
    const record = {
      id,
      taskId: request.taskId,
      role: request.role,
      routeId: request.route.id,
      families: [...request.route.identity.families],
      kind: request.kind ?? "initial",
      reserved: { ...decision.need },
      state: "reserved",
      settled: null,
    };
    permits.set(id, record);
    return snapshot({ id, reserved: record.reserved });
  }

  function get(id) {
    const found = permits.get(id);
    if (!found) throw new Error(`unknown permit ${id}`);
    return found;
  }

  function enter(id) {
    const found = get(id);
    if (found.state !== "reserved") throw new Error(`permit ${id} is ${found.state}`);
    const running = inFlight(found.taskId).length ? ["unreconciled", "another attempt on this task is already running"] : null;
    const uncertain = unresolvedUncertain(found.taskId).length ? ["unreconciled", "an attempt on this task has uncertain effects"] : null;
    const blocked = closed
      ? ["closed", "coordinator closed before launch"]
      : now() >= frozenEnvelope.expiresAt
        ? ["expired", "envelope expired before launch"]
        : running ?? uncertain;
    if (blocked) {
      charge(found.reserved, -1);
      found.state = "released";
      throw new DispatchDenied(blocked[0], [blocked[1]]);
    }
    found.state = "entered";
    return snapshot(found);
  }

  function release(id) {
    const found = get(id);
    if (found.state === "released") return snapshot(found);
    if (found.state !== "reserved") throw new Error(`permit ${id} was entered; settle it instead`);
    charge(found.reserved, -1);
    found.state = "released";
    return snapshot(found);
  }

  // Known usage replaces the reservation (never below the counted call); missing
  // usage keeps the full reservation; uncertain outcomes stay charged and block
  // new work until reconciled. Repeating the same settle is a no-op.
  function settle(id, { outcome, usage = null }) {
    const found = get(id);
    const settlement = JSON.stringify({ outcome, usage });
    if (found.settled) {
      if (found.settled === settlement) return snapshot(found);
      throw new Error(`permit ${id} already settled differently`);
    }
    if (found.state !== "entered") throw new Error(`permit ${id} must be entered before settling`);
    if (!["success", "failure", "uncertain"].includes(outcome)) throw new Error(`unknown outcome ${outcome}`);
    const usageErrors = amountErrors(usage, ESTIMATE_KEYS, "usage");
    if (usageErrors.length) throw new Error(usageErrors.join("; "));
    found.settled = settlement;
    found.outcome = outcome;
    if (outcome === "uncertain") {
      // The worker/provider process group has been drained before settle. Its
      // elapsed wall time is therefore known even when provider effects are not.
      // Keep all spend/token reservations, but replace reserved wall time with
      // the measured duration so short uncertain calls do not consume a full
      // timeout reservation on every subsequent round.
      const charged = {
        ...found.reserved,
        ...(Number.isFinite(usage?.wallMs) ? { wallMs: usage.wallMs } : {}),
      };
      charge(found.reserved, -1, { publish: false });
      charge(charged, 1, { publish: false });
      publishBudget();
      found.charged = charged;
      found.state = "uncertain";
      return snapshot(found);
    }
    if (!usage) {
      found.state = "settled-usage-unknown";
      return snapshot(found);
    }
    const actual = { ...found.reserved, ...usage, calls: found.reserved.calls, retries: found.reserved.retries, repairs: found.reserved.repairs };
    // Replace the reservation with actual usage as one ledger publication. A
    // crash between these two adjustments must not persist a released call.
    charge(found.reserved, -1, { publish: false });
    charge(actual, 1, { publish: false });
    publishBudget();
    found.charged = actual;
    found.state = outcome;
    return snapshot(found);
  }

  function reconcile(id, { observed, usage = null }) {
    const found = get(id);
    if (found.state !== "uncertain") throw new Error(`permit ${id} is not uncertain`);
    if (!["completed", "not-run", "unknown"].includes(observed)) throw new Error(`unknown reconciliation outcome ${observed}`);
    const usageErrors = amountErrors(usage, ESTIMATE_KEYS, "usage");
    if (usageErrors.length) throw new Error(usageErrors.join("; "));
    if (observed === "unknown") return snapshot(found);
    if (observed === "not-run") {
      charge(found.reserved, -1, { publish: false });
      charge({ calls: found.reserved.calls, retries: found.reserved.retries, repairs: found.reserved.repairs }, 1, { publish: false });
    } else if (usage) {
      charge(found.reserved, -1, { publish: false });
      charge({ ...found.reserved, ...usage, calls: found.reserved.calls, retries: found.reserved.retries, repairs: found.reserved.repairs }, 1, { publish: false });
    }
    publishBudget();
    found.state = observed === "completed" ? "reconciled-completed" : "reconciled-not-run";
    return snapshot(found);
  }

  // Automatic fallback after a classified failure of a settled attempt, while the
  // coordinator is active. candidates: preapproved routes in preference order.
  function selectFallback({ failure, failedPermitId, request, candidates, reviewerFamilies }) {
    if (!FALLBACK_TRIGGERS.includes(failure?.class)) {
      return { ok: false, code: "not-a-fallback-trigger", reasons: [`${failure?.class ?? "unknown"} failures do not permit rerouting`] };
    }
    const failed = failedPermitId ? permits.get(failedPermitId) : null;
    if (!failed || failed.taskId !== request.taskId) return { ok: false, code: "invalid-request", reasons: ["fallback must name the failed permit of this task"] };
    // The named attempt must have actually failed (or verifiably not run).
    if (["entered", "uncertain", "reconciled-completed"].includes(failed.state)) {
      return { ok: false, code: "unreconciled", reasons: [`failed attempt is ${failed.state}; reconcile its effects before fallback`] };
    }
    const failedWithoutUsage = failed.state === "settled-usage-unknown" && failed.outcome === "failure";
    if (!FAILED_STATES.has(failed.state) && !failedWithoutUsage) {
      return { ok: false, code: "invalid-request", reasons: [`permit ${failed.id} is ${failed.state}, not a failed attempt`] };
    }
    const blocked = [];
    for (const route of candidates) {
      if (route.id === failed.routeId) continue;
      const decision = evaluate({ ...request, route });
      if (decision.code !== "ok") {
        blocked.push(`${route.id}: ${decision.code} (${decision.reasons.join("; ")})`);
        if (GLOBAL_BLOCKERS.has(decision.code)) return { ok: false, code: decision.code, reasons: decision.reasons, blocked };
        continue;
      }
      if (request.role === "implement") {
        const afterAuthor = new Set([...relevantFamilies(provenance), ...route.identity.families]);
        if (!reviewerFamilies.some((family) => !afterAuthor.has(family))) {
          blocked.push(`${route.id}: would consume the last independent reviewer family`);
          continue;
        }
      }
      return { ok: true, route, blocked };
    }
    return { ok: false, code: "no-eligible-route", reasons: ["no preapproved route remains; checkpoint the blocker"], blocked };
  }

  return {
    permit,
    enter,
    release,
    settle,
    reconcile,
    selectFallback,
    close() {
      closed = true;
    },
    get closed() {
      return closed;
    },
    usage: () => ({ ...used }),
    remaining,
    permits: () => [...permits.values()].map(snapshot),
  };
}
