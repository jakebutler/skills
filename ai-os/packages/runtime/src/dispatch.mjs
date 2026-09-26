import { canInvoke } from "./access.mjs";
import { qualificationFingerprint, qualificationFor } from "./do-catalog.mjs";
import { checkDelegatedRoute, checkWriter, currentCoordinator, relevantFamilies } from "./policy.mjs";

// Guarded dispatch with reserved limits and approved automatic fallback.
// permit() is synchronous on purpose: check-and-reserve and the close fence happen
// in one step, so concurrent callers cannot oversubscribe or slip past close().

export const LIMIT_KEYS = Object.freeze(["calls", "retries", "repairs", "tokens", "outputTokens", "reasoningTokens", "wallMs", "credits"]);
export const FUNDING = Object.freeze(["construction-subscription", "downstream-do", "produced-app", "grader"]);
// Classified provider failures that may move work to another preapproved route.
export const FALLBACK_TRIGGERS = Object.freeze(["transport", "capability", "malformed", "interrupted", "quality-repair-exhausted"]);
// Deliberately finite fixture defaults; production limits come from an approved envelope.
export const TEST_ENVELOPE_LIMITS = Object.freeze({ calls: 10, retries: 3, repairs: 2, tokens: 200_000, outputTokens: 40_000, reasoningTokens: 40_000, wallMs: 30 * 60_000, credits: 5 });

const GLOBAL_BLOCKERS = new Set(["closed", "expired", "unreconciled", "limit"]);
const FUNDING_FOR_PURPOSE = { participant: "downstream-do", "produced-app-runtime": "produced-app", evaluator: "grader", construction: "construction-subscription" };

export class DispatchDenied extends Error {
  constructor(code, reasons) {
    super(`${code}: ${reasons.join("; ")}`);
    this.code = code;
    this.reasons = reasons;
  }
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

export function createDispatcher({ policy, provenance, envelope, now = () => Date.now() }) {
  const envelopeErrors = envelope ? validateEnvelope(envelope) : ["no approved envelope; metered dispatch is disabled"];
  const used = Object.fromEntries(LIMIT_KEYS.map((key) => [key, 0]));
  const permits = new Map();
  let closed = false;
  let sequence = 0;

  const remaining = () => Object.fromEntries(LIMIT_KEYS.map((key) => [key, (envelope?.limits?.[key] ?? 0) - used[key]]));

  function charge(amounts, sign = 1) {
    for (const key of LIMIT_KEYS) used[key] += sign * (amounts[key] ?? 0);
  }

  function unresolvedUncertain(taskId) {
    return [...permits.values()].filter((permit) => permit.taskId === taskId && permit.state === "uncertain");
  }

  // Everything a permit depends on, evaluated in one synchronous step.
  // `qualification` is the role context (task, risk, language, runtime, prompt, tools,
  // schema, effort); the fingerprint is computed per route because it includes the model.
  function evaluate({ taskId, taskGeneration, fenceGeneration, coordinatorEpoch, role, route, qualification, estimate, kind = "initial" }) {
    const reasons = [];
    if (closed) return { code: "closed", reasons: ["coordinator closed; no new attempts, retries or reroutes"] };
    if (envelopeErrors.length) return { code: "no-authority", reasons: envelopeErrors };
    if (now() >= envelope.expiresAt) return { code: "expired", reasons: ["authorization envelope expired"] };
    const coordinator = currentCoordinator(provenance);
    if (!coordinator || coordinator.epoch !== coordinatorEpoch) reasons.push("dispatch must come from the current coordinator epoch");
    if (taskGeneration !== fenceGeneration) reasons.push("task fence generation changed; re-read shared state before dispatch");
    const routeCheck = checkDelegatedRoute(policy, { role, route });
    if (!routeCheck.ok) return { code: "policy", reasons: routeCheck.reasons };
    const expectedFunding = FUNDING_FOR_PURPOSE[route.purpose];
    if (envelope.funding !== expectedFunding) reasons.push(`envelope funds ${envelope.funding}, route purpose needs ${expectedFunding}`);
    const access = canInvoke(route.access);
    if (!access.ok) return { code: "no-authority", reasons: [`route access incomplete: ${access.reason}`] };
    let fingerprint = null;
    try {
      fingerprint = qualificationFingerprint({ ...qualification, role, modelId: route.catalogEntry?.modelId });
    } catch (error) {
      reasons.push(`qualification context incomplete: ${error.message}`);
    }
    if (fingerprint && (!route.catalogEntry || !qualificationFor(route.catalogEntry, fingerprint))) {
      reasons.push("route is not qualified for this role fingerprint");
    }
    if (role === "implement") {
      const writer = checkWriter(provenance, route.identity);
      if (!writer.ok) reasons.push(...writer.reasons);
    }
    if (reasons.length) return { code: "policy", reasons };
    if (unresolvedUncertain(taskId).length) return { code: "unreconciled", reasons: ["an earlier attempt has uncertain effects; reconcile before new work"] };
    const need = { calls: 1, retries: kind === "retry" ? 1 : 0, repairs: kind === "repair" ? 1 : 0, ...estimate };
    const left = remaining();
    const over = LIMIT_KEYS.filter((key) => (need[key] ?? 0) > left[key]);
    if (over.length) return { code: "limit", reasons: over.map((key) => `${key}: need ${need[key]}, remaining ${left[key]}`) };
    return { code: "ok", need };
  }

  function permit(request) {
    const decision = evaluate(request);
    if (decision.code !== "ok") throw new DispatchDenied(decision.code, decision.reasons);
    charge(decision.need);
    const id = `permit-${(sequence += 1)}`;
    permits.set(id, {
      id,
      taskId: request.taskId,
      role: request.role,
      routeId: request.route.id,
      families: [...request.route.identity.families],
      kind: request.kind ?? "initial",
      reserved: decision.need,
      state: "reserved",
      settled: null,
    });
    return { id, reserved: decision.need };
  }

  function get(id) {
    const found = permits.get(id);
    if (!found) throw new Error(`unknown permit ${id}`);
    return found;
  }

  function enter(id) {
    const found = get(id);
    if (found.state !== "reserved") throw new Error(`permit ${id} is ${found.state}`);
    found.state = "entered";
    return found;
  }

  // Release an unentered permit: nothing ran, so the reservation returns.
  function release(id) {
    const found = get(id);
    if (found.state === "released") return found;
    if (found.state !== "reserved") throw new Error(`permit ${id} was entered; settle it instead`);
    charge(found.reserved, -1);
    found.state = "released";
    return found;
  }

  // Settle an entered permit. Known usage replaces the reservation; missing usage
  // keeps the full reservation charged. Uncertain outcomes stay charged and block
  // new work on the task until reconciled. Repeating the same settle is a no-op.
  function settle(id, { outcome, usage = null }) {
    const found = get(id);
    const settlement = JSON.stringify({ outcome, usage });
    if (found.settled) {
      if (found.settled === settlement) return found;
      throw new Error(`permit ${id} already settled differently`);
    }
    if (found.state !== "entered") throw new Error(`permit ${id} must be entered before settling`);
    if (!["success", "failure", "uncertain"].includes(outcome)) throw new Error(`unknown outcome ${outcome}`);
    found.settled = settlement;
    if (outcome === "uncertain" || !usage) {
      found.state = outcome === "uncertain" ? "uncertain" : "settled-usage-unknown";
      return found;
    }
    // Actual usage replaces the estimate, but never below the counted call itself.
    const actual = { ...found.reserved, ...usage, calls: found.reserved.calls, retries: found.reserved.retries, repairs: found.reserved.repairs };
    charge(found.reserved, -1);
    charge(actual);
    found.charged = actual;
    found.state = outcome;
    return found;
  }

  function reconcile(id, { observed, usage = null }) {
    const found = get(id);
    if (found.state !== "uncertain") throw new Error(`permit ${id} is not uncertain`);
    if (observed === "unknown") return found;
    if (observed === "not-run") {
      charge(found.reserved, -1);
      charge({ calls: found.reserved.calls, retries: found.reserved.retries, repairs: found.reserved.repairs });
    } else if (usage) {
      charge(found.reserved, -1);
      charge({ ...found.reserved, ...usage, calls: found.reserved.calls });
    }
    found.state = observed === "completed" ? "reconciled-completed" : "reconciled-not-run";
    return found;
  }

  // Automatic fallback after a classified failure, while the coordinator is active.
  // candidates: preapproved routes in preference order.
  function selectFallback({ failure, request, candidates, reviewerFamilies }) {
    if (!FALLBACK_TRIGGERS.includes(failure?.class)) {
      return { ok: false, code: "not-a-fallback-trigger", reasons: [`${failure?.class ?? "unknown"} failures do not permit rerouting`] };
    }
    const failedRouteId = request.route.id;
    const blocked = [];
    for (const route of candidates) {
      if (route.id === failedRouteId) continue;
      const decision = evaluate({ ...request, route });
      if (decision.code !== "ok") {
        blocked.push(`${route.id}: ${decision.code} (${decision.reasons.join("; ")})`);
        // Task- or envelope-wide blockers apply to every route; stop instead of shopping.
        if (GLOBAL_BLOCKERS.has(decision.code)) return { ok: false, code: decision.code, reasons: decision.reasons, blocked };
        continue;
      }
      if (request.role === "implement") {
        // The prospective author must leave at least one independent reviewer family.
        const afterAuthor = new Set([...relevantFamilies(provenance), ...route.identity.families]);
        const left = reviewerFamilies.filter((family) => !afterAuthor.has(family));
        if (!left.length) {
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
    permits: () => [...permits.values()].map((item) => ({ ...item })),
  };
}
