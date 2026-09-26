import { UNKNOWN_FAMILY } from "./families.mjs";
import { SUPPORTED_HOSTS } from "./hosts.mjs";

export const POLICY_VERSION = 1;
export const PROFILES = Object.freeze(["codex-do", "do-open-only"]);
export const DELEGATED_ROLES = Object.freeze(["read", "implement", "review", "helper"]);
export const PURPOSES = Object.freeze(["construction", "participant", "produced-app-runtime", "evaluator"]);

// Proposed defaults (policy v1), configurable per project. Publishers whose models
// may be served through DO but are excluded from delegated work in these profiles.
export const DEFAULT_POLICY = Object.freeze({
  policyVersion: POLICY_VERSION,
  profile: "codex-do",
  delegatedProvider: "digitalocean",
  approvedDelegatedFamilies: ["zai-glm", "deepseek", "moonshot-kimi", "alibaba-qwen"],
  excludedDelegatedFamilies: ["openai", "anthropic"],
});

const LEGACY_FIXED_COORDINATOR_KEYS = ["fixedModelId", "coordinatorModel", "backbone", "orchestratorModel"];

export function validatePolicy(policy) {
  const errors = [];
  if (policy.policyVersion !== POLICY_VERSION) errors.push(`policyVersion must be ${POLICY_VERSION}`);
  if (!PROFILES.includes(policy.profile)) errors.push(`unknown profile ${policy.profile}`);
  if (typeof policy.delegatedProvider !== "string" || !policy.delegatedProvider) errors.push("delegatedProvider is required");
  for (const key of ["approvedDelegatedFamilies", "excludedDelegatedFamilies"]) {
    if (!Array.isArray(policy[key])) errors.push(`${key} must be an array`);
  }
  for (const key of LEGACY_FIXED_COORDINATOR_KEYS) {
    if (Object.hasOwn(policy, key)) errors.push(`${key}: the coordinator is inherited from the session, not configured`);
  }
  const overlap = (policy.approvedDelegatedFamilies ?? []).filter((family) =>
    (policy.excludedDelegatedFamilies ?? []).includes(family),
  );
  if (overlap.length) errors.push(`families both approved and excluded: ${overlap.join(", ")}`);
  if ((policy.approvedDelegatedFamilies ?? []).includes(UNKNOWN_FAMILY)) errors.push("unknown family cannot be approved");
  return errors;
}

// Explicit, visible migration from pre-factory configuration. Nothing is inferred
// silently: dropped keys are reported so a reviewer can see what changed.
export function migrateLegacyConfig(legacy) {
  if (legacy?.policyVersion === POLICY_VERSION) return { migrated: false, policy: legacy, notes: [] };
  if (legacy?.policyVersion !== undefined) throw new Error(`no migration from policyVersion ${legacy.policyVersion}`);
  const notes = [];
  const policy = { ...DEFAULT_POLICY };
  for (const key of LEGACY_FIXED_COORDINATOR_KEYS) {
    if (legacy && Object.hasOwn(legacy, key)) notes.push(`dropped ${key}=${JSON.stringify(legacy[key])}; coordinator is inherited from the session`);
  }
  if (legacy?.routeRegistry) notes.push(`legacy route registry ${legacy.routeRegistry} is not consulted for factory dispatch`);
  if (legacy?.hooks?.delegatingReview === false) notes.push("legacy optional-review setting ignored; outside-family review is required");
  return { migrated: true, from: legacy?.version ?? "unversioned", policy, notes };
}

// ---- Task provenance: coordinator epochs, material authors, reviewer reservation ----

export function createProvenance(taskId) {
  return { taskId, epochs: [], authors: [], reservedReviewerFamily: null, reviews: [] };
}

function sameCoordinator(epoch, identity) {
  return (
    epoch.identity.host === identity.host &&
    epoch.identity.sessionId === identity.sessionId &&
    epoch.identity.observedModel === identity.observedModel &&
    epoch.identity.verified === identity.verified
  );
}

// Bind the actual initiating session. A different host, session or observed model
// starts a new epoch; earlier epochs stay relevant for independence.
export function bindCoordinator(provenance, identity, { at = new Date().toISOString() } = {}) {
  if (!SUPPORTED_HOSTS.includes(identity.host)) {
    throw new Error(`coordinator host ${identity.host} is not supported`);
  }
  const current = provenance.epochs.at(-1);
  if (current && sameCoordinator(current, identity)) return { provenance, epoch: current.epoch, newEpoch: false };
  const epoch = (current?.epoch ?? 0) + 1;
  provenance.epochs.push({ epoch, identity, startedAt: at });
  return { provenance, epoch, newEpoch: true };
}

export function currentCoordinator(provenance) {
  return provenance.epochs.at(-1) ?? null;
}

// Record any family whose output is incorporated into the candidate.
export function recordAuthor(provenance, { attemptId, identity, role = "implement" }) {
  provenance.authors.push({ attemptId, role, families: [...identity.families], observedModel: identity.observedModel });
  return provenance;
}

export function relevantFamilies(provenance) {
  const families = new Set();
  for (const { identity } of provenance.epochs) for (const family of identity.families) families.add(family);
  for (const author of provenance.authors) for (const family of author.families) families.add(family);
  return families;
}

function independenceBlockers(provenance, identity) {
  const blockers = [];
  const relevant = relevantFamilies(provenance);
  if (!identity.verified) blockers.push("reviewer identity is unverified");
  if (identity.families.includes(UNKNOWN_FAMILY)) blockers.push("reviewer lineage is unknown");
  if (relevant.has(UNKNOWN_FAMILY)) blockers.push("a coordinator or author family is unknown; independence cannot be shown");
  const shared = identity.families.filter((family) => relevant.has(family));
  if (shared.length) blockers.push(`reviewer shares family ${shared.join(", ")} with a coordinator or author`);
  return blockers;
}

// Reserve the required reviewer family before any writer is dispatched.
export function reserveReviewerFamily(provenance, candidateFamilies, { plannedWriterFamilies = [] } = {}) {
  const relevant = relevantFamilies(provenance);
  const reserved = provenance.reservedReviewerFamily;
  if (reserved && !relevant.has(reserved)) return { ok: true, family: reserved };
  if (reserved) {
    // The reserved family became a coordinator or author; it can no longer review.
    provenance.reservationHistory = [...(provenance.reservationHistory ?? []), { family: reserved, releasedBecause: "became-author-or-coordinator" }];
    provenance.reservedReviewerFamily = null;
  }
  if (relevant.has(UNKNOWN_FAMILY)) {
    return { ok: false, reason: "a coordinator or author family is unknown; no family can be shown independent" };
  }
  const family = candidateFamilies.find(
    (candidate) => candidate !== UNKNOWN_FAMILY && !relevant.has(candidate) && !plannedWriterFamilies.includes(candidate),
  );
  if (!family) return { ok: false, reason: "no eligible outside-family reviewer remains; checkpoint the blocker" };
  provenance.reservedReviewerFamily = family;
  return { ok: true, family };
}

export function reviewEligibility(provenance, identity, { purpose = "participant" } = {}) {
  const blockers = [];
  if (purpose === "evaluator") blockers.push("evaluator grading is measurement, never required review coverage");
  else if (purpose !== "participant") blockers.push(`only participant review counts as required coverage (got ${purpose})`);
  blockers.push(...independenceBlockers(provenance, identity));
  const reserved = provenance.reservedReviewerFamily;
  if (reserved && relevantFamilies(provenance).has(reserved)) {
    blockers.push(`reserved family ${reserved} became an author; reserve a new outside family`);
  } else if (reserved && !identity.families.includes(reserved)) {
    blockers.push(`reserved reviewer family is ${provenance.reservedReviewerFamily}`);
  }
  return blockers.length ? { eligible: false, blockers } : { eligible: true };
}

// ---- Profile gates ----

export function checkCoordinator(policy, identity) {
  const reasons = [];
  if (!SUPPORTED_HOSTS.includes(identity.host)) reasons.push(`host ${identity.host} is not supported`);
  if (policy.profile === "codex-do" && identity.host !== "codex") {
    reasons.push("codex-do requires the actual Codex session as coordinator");
  }
  if (policy.profile === "do-open-only") {
    if (identity.host !== "opencode") reasons.push("do-open-only requires an OpenCode coordinator");
    if (identity.provider !== policy.delegatedProvider) reasons.push("do-open-only coordinator inference must be served by DO");
    if (!identity.verified) reasons.push("coordinator identity is unverified");
    if (!identity.openWeights.verified) reasons.push("coordinator model lacks verified published weights");
  }
  return reasons.length ? { ok: false, reasons } : { ok: true };
}

// Every delegated model call, including nested helpers, passes this gate.
// `route` = { host, provider, identity, purpose }.
export function checkDelegatedRoute(policy, { role, route }) {
  const reasons = [];
  const { identity } = route;
  if (!DELEGATED_ROLES.includes(role)) reasons.push(`unknown delegated role ${role}`);
  if (!PURPOSES.includes(route.purpose)) reasons.push(`unknown purpose ${route.purpose}`);
  if (route.purpose === "evaluator") reasons.push("evaluator routes cannot perform participant work");
  else if (route.purpose === "construction") reasons.push("construction tooling is not a delegated runtime route");
  else if (route.purpose !== "participant") reasons.push(`delegated work requires participant purpose (got ${route.purpose})`);
  if (route.provider !== policy.delegatedProvider) reasons.push(`delegated model work must use ${policy.delegatedProvider}`);
  if (route.host === "codex") reasons.push("no Codex subagents or extra OpenAI workers for delegated work");
  if (!identity.verified) reasons.push("route model identity is unverified");
  if (identity.provider !== route.provider) reasons.push(`observed provider ${identity.provider} does not match route provider ${route.provider}`);
  if (identity.host !== route.host) reasons.push(`observed host ${identity.host} does not match route host ${route.host}`);
  for (const family of identity.families) {
    if (policy.excludedDelegatedFamilies.includes(family)) reasons.push(`family ${family} is excluded from delegated work`);
    else if (!policy.approvedDelegatedFamilies.includes(family)) reasons.push(`family ${family} is not approved for delegated work`);
  }
  if (policy.profile === "do-open-only" && !identity.openWeights.verified) {
    reasons.push("do-open-only requires verified published weights for every participant model");
  }
  return reasons.length ? { ok: false, reasons } : { ok: true };
}

// Writers may not consume the reserved reviewer family.
export function checkWriter(provenance, identity) {
  const reserved = provenance.reservedReviewerFamily;
  if (reserved && relevantFamilies(provenance).has(reserved)) {
    return { ok: false, reasons: [`reserved family ${reserved} became an author; reserve a new outside family first`] };
  }
  if (!reserved) return { ok: false, reasons: ["reserve an outside reviewer family before dispatching writers"] };
  if (identity.families.includes(reserved)) {
    return { ok: false, reasons: [`writer family ${reserved} is reserved for the required review`] };
  }
  return { ok: true };
}
