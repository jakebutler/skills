import crypto from "node:crypto";

// S13 telemetry is an accounting boundary, not a transcript store. Events keep
// stable identifiers, versioned provenance and redacted measurements; prompts,
// responses, source text and private human annotations are never copied through.

export const TELEMETRY_SCHEMA_VERSION = 1;
export const TELEMETRY_PURPOSES = Object.freeze([
  "construction",
  "downstream",
  "produced-app",
  "advanced-evaluation",
  "human-evaluation",
  "participant",
  "evaluator",
  "produced-app-runtime",
  "read",
  "implement",
  "review",
  "retry",
  "repair",
  "unknown",
]);
export const TELEMETRY_FUNDING = Object.freeze([
  "construction-subscription",
  "downstream-credits",
  "produced-app",
  "grader",
  "unknown",
]);
export const TELEMETRY_RESOURCE_CATEGORIES = Object.freeze([
  "construction-subscription",
  "downstream-credits",
  "cash-equivalent",
  "actual-cash",
  "produced-app-runtime",
  "advanced-evaluation",
  "human-evaluation",
  "unknown",
]);
export const NON_PROGRESS_KINDS = Object.freeze(["heartbeat", "generated-doc"]);

const USAGE_KEYS = Object.freeze(["inputTokens", "outputTokens", "reasoningTokens", "totalTokens"]);
const COST_KEYS = Object.freeze(["credits", "cashEquivalentUsd", "actualCashUsd"]);
const TIME_KEYS = Object.freeze(["latencyMs", "queueDelayMs", "humanEvalMinutes", "overheadMs"]);
const DETAIL_KEYS = Object.freeze([
  "acceptedChange",
  "attemptKind",
  "candidateId",
  "checksPassed",
  "checksTotal",
  "contextOmission",
  "criticalContextOmission",
  "failureClass",
  "findingsCount",
  "falsePositiveFindings",
  "confirmedFindings",
  "intervention",
  "modelFamily",
  "outcomeClass",
  "permitId",
  "rework",
  "reviewDisposition",
  "role",
  "severeDefect",
  "severity",
  "settlementId",
  "status",
]);
const DETAIL_BOOLEAN_KEYS = new Set(["acceptedChange", "criticalContextOmission", "intervention", "rework", "severeDefect"]);
const DETAIL_NUMERIC_KEYS = new Set(["checksPassed", "checksTotal", "findingsCount", "falsePositiveFindings", "confirmedFindings"]);
const DETAIL_ENUMS = Object.freeze({
  attemptKind: ["initial", "repair"],
  contextOmission: ["critical", "non-critical", "unknown"],
  failureClass: ["transport", "capability", "malformed", "interrupted", "quality-repair-exhausted", "policy", "auth", "quota"],
  outcomeClass: ["success", "failure", "uncertain", "partial", "unknown"],
  reviewDisposition: ["no-findings", "findings", "incomplete", "failed", "timeout", "ineligible"],
  role: ["read", "implement", "review", "helper"],
  severity: ["P0", "P1", "P2", "P3"],
  status: ["success", "succeeded", "failure", "failed", "uncertain", "overloaded", "not-run", "not-started", "queued", "running", "passed", "partial", "truncated", "results", "no-results"],
  modelFamily: ["openai", "anthropic", "zai-glm", "deepseek", "moonshot-kimi", "alibaba-qwen", "meta-llama", "mistral", "google-gemma", "google-gemini", "unknown"],
});
const DETAIL_ID_KEYS = new Set(["candidateId", "permitId", "settlementId"]);
const SAFE_DETAIL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REDACTED_DETAIL_ID = Object.freeze({ kind: "redacted-id-v1" });
const SAFE_CONFLICT_PATH = /^event\.(?:schemaVersion|eventId|dedupKey|at|policyVersion|sessionId|taskId|attemptId|kind|purpose|funding|resourceCategory|outcome|scope|scope\.(?:projectId|audience|lab|lab\.(?:campaign|arm|trial))|source\.(?:kind|name|version)|request\.(?:host|provider|model|family|inferenceId)|usageRequested\.(?:inputTokens|outputTokens|reasoningTokens|totalTokens)|usageReturned\.(?:inputTokens|outputTokens|reasoningTokens|totalTokens)|cost\.(?:credits|cashEquivalentUsd|actualCashUsd)|time\.(?:latencyMs|queueDelayMs|humanEvalMinutes|overheadMs)|details\.(?:acceptedChange|attemptKind|candidateId|checksPassed|checksTotal|contextOmission|criticalContextOmission|failureClass|findingsCount|falsePositiveFindings|confirmedFindings|intervention|modelFamily|outcomeClass|permitId|rework|reviewDisposition|role|severeDefect|severity|settlementId|status)|duplicateReports|reportedSources)$/;
const TELEMETRY_OUTCOMES = new Set(["success", "succeeded", "passed", "accepted", "failure", "failed", "uncertain", "overloaded", "not-run", "not-started", "partial", "truncated", "results", "no-results"]);
const KIND_PRIORITY = Object.freeze({
  unknown: 0,
  "provider-observation": 1,
  heartbeat: 2,
  "generated-doc": 2,
  reservation: 3,
  attempt: 4,
  settlement: 4,
  task: 5,
  change: 5,
  repair: 5,
  review: 5,
  defect: 5,
  intervention: 5,
});

const finiteOrNull = (value) => (Number.isFinite(value) ? Number(value) : null);
const safeId = (value) => {
  if (value === undefined || value === null) return null;
  const text = String(value);
  return text && text.length <= 256 ? text : null;
};
const digest = (value) => crypto.createHash("sha256").update(value).digest("hex");
const redactedDetailId = (key, value) => {
  let serialized;
  try {
    serialized = typeof value === "string" ? value : JSON.stringify(stable(value));
  } catch {
    serialized = String(value);
  }
  return {
    kind: REDACTED_DETAIL_ID.kind,
    digest: digest(`${key}:${typeof value}:${serialized}`).slice(0, 32),
    ...(typeof value === "string" ? { legacyDigest: digest(`${key}:${value}`).slice(0, 32) } : {}),
  };
};
const isRedactedDetailId = (value) => value && typeof value === "object" && value.kind === REDACTED_DETAIL_ID.kind
  && (!value.digest || /^[a-f0-9]{32}$/.test(value.digest))
  && (!value.legacyDigest || /^[a-f0-9]{32}$/.test(value.legacyDigest))
  && (value.digest || value.legacyDigest);
const legacyRedactedDetailId = /^_?invalid:([a-f0-9]{32})$/;
const historicalGeneratedKey = (value) => typeof value === "string" && (value.startsWith("inference:") || /^event:[a-f0-9]{64}$/.test(value));

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}

function metricObject(input, keys) {
  const value = input && typeof input === "object" ? input : {};
  return Object.fromEntries(keys.map((key) => [key, finiteOrNull(value[key])]));
}

function normalizeSource(source) {
  const value = typeof source === "string" ? { name: source } : source ?? {};
  return {
    kind: safeId(value.kind) ?? "unknown",
    name: safeId(value.name) ?? "unknown",
    version: safeId(value.version) ?? "unknown",
  };
}

function normalizeScope(scope) {
  if (!scope || typeof scope !== "object") return null;
  const result = {};
  for (const key of ["projectId", "audience"]) {
    const value = safeId(scope[key]);
    if (value) result[key] = value;
  }
  if (scope.lab && typeof scope.lab === "object") {
    const lab = {};
    for (const key of ["campaign", "arm", "trial"]) {
      const value = safeId(scope.lab[key]);
      if (value) lab[key] = value;
    }
    if (Object.keys(lab).length) result.lab = lab;
  }
  return Object.keys(result).length ? result : null;
}

function redactDetails(details, { allowLegacyMarkers = false } = {}) {
  const input = details && typeof details === "object" ? details : {};
  const output = {};
  for (const key of DETAIL_KEYS) {
    const value = input[key];
    if (DETAIL_BOOLEAN_KEYS.has(key) && typeof value === "boolean") output[key] = value;
    else if (DETAIL_NUMERIC_KEYS.has(key) && Number.isFinite(value)) output[key] = value;
    else if (DETAIL_ENUMS[key]?.includes(value)) output[key] = value;
    else if (DETAIL_ID_KEYS.has(key)) {
      const legacy = allowLegacyMarkers && typeof value === "string" && !SAFE_DETAIL_ID.test(value) ? legacyRedactedDetailId.exec(value) : null;
      if (isRedactedDetailId(value)) output[key] = { kind: value.kind, ...(value.digest ? { digest: value.digest } : {}), ...(value.legacyDigest ? { legacyDigest: value.legacyDigest } : {}) };
      else if (legacy) output[key] = { kind: REDACTED_DETAIL_ID.kind, legacyDigest: legacy[1] };
      else if (typeof value === "string" && SAFE_DETAIL_ID.test(value)) output[key] = value;
      else if (value !== null && value !== undefined) output[key] = redactedDetailId(key, value);
    }
  }
  return output;
}

function normalizeRequest(request, inferenceId) {
  const value = request && typeof request === "object" ? request : {};
  return {
    host: safeId(value.host),
    provider: safeId(value.provider),
    model: safeId(value.model),
    family: safeId(value.family),
    inferenceId: safeId(value.inferenceId ?? inferenceId),
  };
}

function normalizeChoice(value, allowed) {
  return allowed.includes(value) ? value : "unknown";
}

function normalizedReportedSources(value, fallback) {
  if (!Array.isArray(value) || !value.length) return [fallback];
  return value.map(normalizeSource);
}

function normalizedIntegrity(value) {
  if (!value || typeof value !== "object" || !Array.isArray(value.conflicts)) return null;
  const conflicts = value.conflicts.filter((item) => typeof item === "string" && SAFE_CONFLICT_PATH.test(item));
  return conflicts.length ? { conflicts: [...new Set(conflicts)] } : null;
}

function canonicalKind(left, right) {
  const leftRank = KIND_PRIORITY[left] ?? 3;
  const rightRank = KIND_PRIORITY[right] ?? 3;
  if (leftRank !== rightRank) return leftRank > rightRank ? left : right;
  return left.localeCompare(right) <= 0 ? left : right;
}

export function normalizeTelemetryEvent(input, { now = () => Date.now(), source = null, policyVersion = "unknown" } = {}) {
  const value = input && typeof input === "object" ? input : {};
  const normalizedSource = normalizeSource(value.source ?? source);
  const inferenceId = safeId(value.inferenceId ?? value.request?.inferenceId);
  const kind = safeId(value.kind) ?? "unknown";
  const ids = {
    sessionId: safeId(value.sessionId),
    taskId: safeId(value.taskId),
    attemptId: safeId(value.attemptId),
  };
  const request = normalizeRequest(value.request, inferenceId);
  const details = redactDetails(value.details, { allowLegacyMarkers: value.schemaVersion === TELEMETRY_SCHEMA_VERSION && Boolean(value.eventId && value.dedupKey) });
  const stableIdentity = {
    kind,
    ...ids,
    request: { provider: request.provider, model: request.model, inferenceId: request.inferenceId },
    permitId: details.permitId ?? null,
    settlementId: details.settlementId ?? null,
  };
  const inferenceDedupKind = ["provider-observation", "attempt"].includes(kind) ? "attempt" : kind;
  // Reservations and settlements are distinct lifecycle records even when an
  // inference is retried under another permit. Provider observations and host
  // attempts intentionally share the inference identity so the provider can
  // complete an attempt that did not report the permit.
  const lifecyclePermit = ["reservation", "settlement", "attempt"].includes(kind) ? details.permitId ?? null : null;
  const lifecycleIdentity = [inferenceId, inferenceDedupKind, lifecyclePermit];
  const dedupKey = safeId(value.dedupKey)
    ?? (inferenceId ? `inference:${digest(JSON.stringify(lifecycleIdentity))}` : `event:${digest(JSON.stringify(stable(stableIdentity)))}`);
  const eventId = safeId(value.eventId) ?? digest(`event-id:${dedupKey}:${normalizedSource.name}:${value.at ?? "unknown"}`);
  const normalized = {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    eventId,
    dedupKey,
    at: finiteOrNull(value.at) ?? finiteOrNull(Number(now())),
    source: normalizedSource,
    policyVersion: safeId(value.policyVersion ?? policyVersion) ?? "unknown",
    scope: normalizeScope(value.scope),
    ...ids,
    kind,
    purpose: normalizeChoice(value.purpose, TELEMETRY_PURPOSES),
    funding: normalizeChoice(value.funding, TELEMETRY_FUNDING),
    resourceCategory: normalizeChoice(value.resourceCategory, TELEMETRY_RESOURCE_CATEGORIES),
    request,
    usageRequested: metricObject(value.usageRequested, USAGE_KEYS),
    usageReturned: metricObject(value.usageReturned, USAGE_KEYS),
    cost: metricObject(value.cost, COST_KEYS),
    time: metricObject(value.time, TIME_KEYS),
    outcome: TELEMETRY_OUTCOMES.has(value.outcome) ? value.outcome : null,
    details,
    duplicateReports: Number.isInteger(value.duplicateReports) && value.duplicateReports >= 0 ? value.duplicateReports : 0,
    reportedSources: normalizedReportedSources(value.reportedSources, normalizedSource),
  };
  const snapshotProvenance = value.schemaVersion === TELEMETRY_SCHEMA_VERSION && Boolean(value.eventId && value.dedupKey);
  const explicitKey = snapshotProvenance && typeof value.dedupKeyExplicit === "boolean"
    ? value.dedupKeyExplicit
    : Boolean(value.dedupKey) && !(snapshotProvenance && value.dedupKeyExplicit === undefined && historicalGeneratedKey(value.dedupKey));
  Object.defineProperty(normalized, "dedupKeyExplicit", { value: explicitKey, enumerable: false, writable: true, configurable: true });
  const integrity = normalizedIntegrity(value.integrity);
  if (integrity) normalized.integrity = integrity;
  return normalized;
}

function mergeValues(left, right, path, conflicts) {
  if (left === null || left === undefined) return right;
  if (right === null || right === undefined) return left;
  if (left && right && typeof left === "object" && typeof right === "object" && !Array.isArray(left) && !Array.isArray(right)) {
    const merged = { ...left };
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) merged[key] = mergeValues(left[key], right[key], `${path}.${key}`, conflicts);
    return merged;
  }
  if (JSON.stringify(left) !== JSON.stringify(right)) conflicts.push(path);
  return left;
}

function mergeEvent(left, right) {
  const conflicts = [];
  const merged = mergeValues(left, right, "event", conflicts);
  merged.kind = canonicalKind(left.kind, right.kind);
  const hostAttempt = [left, right].find((event) => event.kind === "attempt");
  if (hostAttempt?.outcome !== null && hostAttempt?.outcome !== undefined) merged.outcome = hostAttempt.outcome;
  const severities = [left.details.severity, right.details.severity].filter((severity) => ["P0", "P1", "P2", "P3"].includes(severity));
  if (severities.length) merged.details.severity = severities.sort((a, b) => ["P0", "P1", "P2", "P3"].indexOf(a) - ["P0", "P1", "P2", "P3"].indexOf(b))[0];
  merged.duplicateReports = (left.duplicateReports ?? 0) + 1 + (right.duplicateReports ?? 0);
  merged.reportedSources = [...new Map([...left.reportedSources, ...right.reportedSources].map((item) => [`${item.kind}:${item.name}:${item.version}`, item])).values()];
  const allConflicts = [...new Set([...(left.integrity?.conflicts ?? []), ...(right.integrity?.conflicts ?? []), ...conflicts])];
  if (allConflicts.length) merged.integrity = { conflicts: allConflicts };
  Object.defineProperty(merged, "dedupKeyExplicit", { value: Boolean(left.dedupKeyExplicit || right.dedupKeyExplicit), enumerable: false, writable: true, configurable: true });
  return merged;
}

function clone(value) {
  return structuredClone(value);
}

export function createTelemetryLedger({ now = () => Date.now(), source = null, policyVersion = "unknown" } = {}) {
  const events = new Map();
  let duplicateReports = 0;
  const observationMatch = (event) => {
    if (!event.request.inferenceId || !["attempt", "provider-observation"].includes(event.kind)) return null;
    const candidates = [...events.values()].filter((existing) => existing.kind !== event.kind
      && ["attempt", "provider-observation"].includes(existing.kind)
      && existing.sessionId === event.sessionId
      && existing.taskId === event.taskId
      && (!existing.attemptId || !event.attemptId || existing.attemptId === event.attemptId)
      && existing.request.inferenceId === event.request.inferenceId
      && compatibleLifecycle(existing, event));
    return candidates.length === 1 ? candidates[0] : null;
  };
  const semanticDuplicate = (event) => {
    if (!["reservation", "settlement", "attempt", "provider-observation"].includes(event.kind)) return null;
    const candidates = [...events.values()].filter((existing) => existing.kind === event.kind
      && existing.sessionId === event.sessionId
      && existing.taskId === event.taskId
      && existing.attemptId === event.attemptId
      && existing.request.inferenceId === event.request.inferenceId
      && (![existing.request.provider, event.request.provider].every(Boolean) || existing.request.provider === event.request.provider)
      && (![existing.request.model, event.request.model].every(Boolean) || existing.request.model === event.request.model)
      && (![existing.request.family, event.request.family].every(Boolean) || existing.request.family === event.request.family)
      && sameLifecycleIdentity(existing.details.permitId, event.details.permitId)
      && !(existing.dedupKeyExplicit && event.dedupKeyExplicit)
      && ((lifecycleDedupAliases(existing).has(event.dedupKey) || lifecycleDedupAliases(event).has(existing.dedupKey))
        || (Boolean(existing.attemptId || existing.request.inferenceId || existing.details.permitId || existing.details.settlementId)
          && Boolean(event.attemptId || event.request.inferenceId || event.details.permitId || event.details.settlementId)
          && /^(?:event|inference):[a-f0-9]{64}$/.test(existing.dedupKey)
          && /^(?:event|inference):[a-f0-9]{64}$/.test(event.dedupKey)))
      && (existing.details.settlementId === event.details.settlementId
        || existing.details.settlementId === null
        || event.details.settlementId === null));
    return candidates.length === 1 ? candidates[0] : null;
  };
  const ingestOne = (input) => {
    const event = normalizeTelemetryEvent(input, { now, source, policyVersion });
    const baseExisting = events.get(event.dedupKey);
    const conflictingObservation = baseExisting
      && baseExisting.kind !== event.kind
      && ["attempt", "provider-observation"].includes(baseExisting.kind)
      && ["attempt", "provider-observation"].includes(event.kind)
      && baseExisting.attemptId && event.attemptId
      && baseExisting.attemptId !== event.attemptId;
    if (conflictingObservation) event.dedupKey = `collision:${digest(JSON.stringify(stable({
      base: event.dedupKey,
      kind: event.kind,
      sessionId: event.sessionId,
      taskId: event.taskId,
      attemptId: event.attemptId,
      inferenceId: event.request.inferenceId,
      permitId: event.details.permitId ?? null,
    })))}`;
    const existing = events.get(event.dedupKey);
    const duplicate = conflictingObservation ? existing : existing ?? semanticDuplicate(event);
    let storedKey = event.dedupKey;
    if (!duplicate) {
      const observation = observationMatch(event);
      if (!observation) events.set(event.dedupKey, event);
      else {
        events.delete(observation.dedupKey);
        const merged = mergeEvent(observation, event);
        const key = event.kind === "attempt" ? event.dedupKey : observation.dedupKey;
        merged.dedupKey = key;
        events.set(key, merged);
        storedKey = key;
        duplicateReports += 1;
      }
    } else {
      events.delete(duplicate.dedupKey);
      const merged = mergeEvent(duplicate, event);
      merged.dedupKey = duplicate.dedupKey;
      events.set(duplicate.dedupKey, merged);
      storedKey = duplicate.dedupKey;
      duplicateReports += 1;
    }
    return clone(events.get(storedKey));
  };
  return {
    emit: ingestOne,
    ingest: (items) => (Array.isArray(items) ? items.map(ingestOne) : items?.events && Array.isArray(items.events) ? items.events.map(ingestOne) : ingestOne(items)),
    events: () => [...events.values()].sort((a, b) => a.at - b.at || a.eventId.localeCompare(b.eventId)).map(clone),
    duplicateReports: () => duplicateReports,
    snapshot: () => ({ format: "ai-os-telemetry-v1", schemaVersion: TELEMETRY_SCHEMA_VERSION, duplicateReports, events: [...events.values()].map((event) => ({ ...clone(event), dedupKeyExplicit: Boolean(event.dedupKeyExplicit) })) }),
    report: () => buildTelemetryReport({ format: "ai-os-telemetry-v1", schemaVersion: TELEMETRY_SCHEMA_VERSION, duplicateReports, events: [...events.values()] }),
  };
}

function metric(values, total = values.length) {
  const known = values.filter((value) => Number.isFinite(value));
  return { total: known.length ? known.reduce((sum, value) => sum + value, 0) : null, knownCount: known.length, unknownCount: Math.max(0, total - known.length) };
}

function metricSet(events, field, keys) {
  return Object.fromEntries(keys.map((key) => [key, metric(events.map((event) => event[field]?.[key]))]));
}

function summarizeGroup(events) {
  return {
    events: events.length,
    usageRequested: metricSet(events, "usageRequested", USAGE_KEYS),
    usageReturned: metricSet(events, "usageReturned", USAGE_KEYS),
    cost: lifecycleCost(events),
    time: metricSet(events, "time", TIME_KEYS),
  };
}

function lifecycleCost(events) {
  const byKind = (kind) => metricSet(events.filter((event) => event.kind === kind), "cost", COST_KEYS);
  return {
    reserved: byKind("reservation"),
    attempted: byKind("attempt"),
    settled: byKind("settlement"),
    observed: byKind("provider-observation"),
    other: metricSet(events.filter((event) => !["reservation", "attempt", "settlement", "provider-observation"].includes(event.kind)), "cost", COST_KEYS),
  };
}

function grouped(events, field) {
  const groups = {};
  for (const event of events) {
    const key = event[field] ?? "unknown";
    (groups[key] ??= []).push(event);
  }
  return Object.fromEntries(Object.entries(groups).sort(([a], [b]) => a.localeCompare(b)).map(([key, items]) => [key, summarizeGroup(items)]));
}

function countKnown(events, predicate) {
  return events.filter(predicate).length;
}

function lifecycleKey(event, kind, id) {
  return JSON.stringify([event.sessionId ?? null, event.taskId ?? null, kind, id]);
}

function lifecycleKeys(event) {
  return [
    ["attempt", event.attemptId],
    ["permit", event.details?.permitId],
    ["inference", event.request?.inferenceId],
  ].filter(([, id]) => id !== null && id !== undefined).map(([kind, id]) => lifecycleKey(event, kind, id));
}

function lifecycleAnchor(event) {
  if (event.attemptId !== null && event.attemptId !== undefined) return ["attempt", event.attemptId];
  if (event.details?.permitId !== null && event.details?.permitId !== undefined) return ["permit", event.details.permitId];
  if (event.details?.settlementId !== null && event.details?.settlementId !== undefined) return ["settlement", event.details.settlementId];
  return ["event", event.eventId];
}

function reconciliationKey(event) {
  const [kind, id] = lifecycleAnchor(event);
  return lifecycleKey(event, kind, id);
}

function sameLifecycleIdentity(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (left.kind === REDACTED_DETAIL_ID.kind && right.kind === REDACTED_DETAIL_ID.kind) {
    if (left.digest && right.digest) return left.digest === right.digest;
    const leftLegacy = left.legacyDigest;
    const rightLegacy = right.legacyDigest;
    return Boolean(leftLegacy && rightLegacy && leftLegacy === rightLegacy);
  }
  return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

function lifecycleDedupAliases(event) {
  const aliases = new Set();
  const inferenceId = event.request.inferenceId;
  const kind = ["provider-observation", "attempt"].includes(event.kind) ? "attempt" : event.kind;
  const permit = event.details.permitId;
  const permitAliases = typeof permit === "string"
    ? [permit]
    : permit?.kind === REDACTED_DETAIL_ID.kind && permit.legacyDigest
      ? [`_invalid:${permit.legacyDigest}`, `invalid:${permit.legacyDigest}`]
      : [];
  if (inferenceId) {
    aliases.add(`inference:${inferenceId}`);
    aliases.add(`inference:${inferenceId}:${kind}`);
    for (const value of permitAliases) aliases.add(`inference:${inferenceId}:${kind}:${value}`);
  }
  if (["reservation", "settlement", "attempt"].includes(event.kind)) for (const value of permitAliases) aliases.add(`${event.kind}:${value}`);
  if (event.kind === "settlement" && event.details.settlementId) aliases.add(`settlement:${event.details.settlementId}`);
  return aliases;
}

function compatibleLifecycle(reservation, settlement) {
  const reservationInference = reservation.request.inferenceId;
  const settlementInference = settlement.request.inferenceId;
  const reservationPermit = reservation.details.permitId;
  const settlementPermit = settlement.details.permitId;
  return (!reservationInference || !settlementInference || reservationInference === settlementInference)
    && (!reservationPermit || !settlementPermit || sameLifecycleIdentity(reservationPermit, settlementPermit));
}

// Return edges that are present in every maximum matching for a bucket. A
// greedy pass is not sufficient here: wildcard IDs can require an
// augmenting-path reassignment, and partial buckets should preserve matches
// that are already known without inventing matches for the remainder.
function forcedBucketPairs(reservations, settlements) {
  const findMatching = (blockedReservation = -1, blockedSettlement = -1) => {
    const matchedSettlement = Array(settlements.length).fill(-1);
    const visit = (reservationIndex, seen) => {
      for (let settlementIndex = 0; settlementIndex < settlements.length; settlementIndex += 1) {
        if (reservationIndex === blockedReservation && settlementIndex === blockedSettlement) continue;
        if (seen[settlementIndex] || !compatibleLifecycle(reservations[reservationIndex], settlements[settlementIndex])) continue;
        seen[settlementIndex] = true;
        if (matchedSettlement[settlementIndex] === -1 || visit(matchedSettlement[settlementIndex], seen)) {
          matchedSettlement[settlementIndex] = reservationIndex;
          return true;
        }
      }
      return false;
    };
    let size = 0;
    for (let reservationIndex = 0; reservationIndex < reservations.length; reservationIndex += 1) {
      if (visit(reservationIndex, Array(settlements.length).fill(false))) size += 1;
    }
    return {
      size,
      pairs: matchedSettlement
        .map((reservationIndex, settlementIndex) => ({ reservationIndex, settlementIndex }))
        .filter(({ reservationIndex }) => reservationIndex !== -1),
    };
  };

  const maximum = findMatching();
  return maximum.pairs.filter((pair) => findMatching(pair.reservationIndex, pair.settlementIndex).size < maximum.size);
}

function reconciliation(events) {
  const reservations = events.filter((event) => event.kind === "reservation");
  const settlements = events.filter((event) => event.kind === "settlement");
  const settlementBuckets = new Map();
  for (const settlement of settlements) {
    const key = reconciliationKey(settlement);
    const bucket = settlementBuckets.get(key) ?? [];
    bucket.push(settlement);
    settlementBuckets.set(key, bucket);
  }
  const matchedSettlements = new Set();
  const matchedReservations = new Set();

  // Pair each reconciliation bucket independently. Exact inference IDs are
  // constraints, while an omitted inference ID is a wildcard. Resolve all
  // unique exact pairs first so a later wildcard settlement cannot consume a
  // reservation that has a more specific settlement elsewhere in the bucket.
  const reservationBuckets = new Map();
  for (const reservation of reservations) {
    const key = reconciliationKey(reservation);
    const bucket = reservationBuckets.get(key) ?? [];
    bucket.push(reservation);
    reservationBuckets.set(key, bucket);
  }
  const bucketKeys = new Set([...reservationBuckets.keys(), ...settlementBuckets.keys()]);
  for (const key of bucketKeys) {
    const bucketReservations = reservationBuckets.get(key) ?? [];
    const bucketSettlements = settlementBuckets.get(key) ?? [];
    for (const { reservationIndex, settlementIndex } of forcedBucketPairs(bucketReservations, bucketSettlements)) {
      matchedReservations.add(bucketReservations[reservationIndex].eventId);
      matchedSettlements.add(bucketSettlements[settlementIndex].eventId);
    }
  }
  return {
    reservations: reservations.length,
    settlements: settlements.length,
    unresolvedReservations: reservations.filter((event) => !matchedReservations.has(event.eventId)).map(reconciliationKey),
    settlementsWithoutReservation: settlements.filter((event) => !matchedSettlements.has(event.eventId)).map(reconciliationKey),
    reconciled: reservations.length === settlements.length && matchedReservations.size === reservations.length,
  };
}

export function buildTelemetryReport(input) {
  if (input && typeof input.report === "function" && typeof input.events === "function") return input.report();
  const supplied = input && typeof input === "object" && !Array.isArray(input) ? input : { events: input ?? [] };
  const ledger = createTelemetryLedger();
  ledger.ingest(supplied.events ?? (supplied.kind ? [supplied] : []));
  const allEvents = ledger.events();
  const progressEvents = allEvents.filter((event) => !NON_PROGRESS_KINDS.includes(event.kind));
  const ignoredEventCount = allEvents.length - progressEvents.length;
  const attempts = progressEvents.filter((event) => event.kind === "attempt");
  const settlements = progressEvents.filter((event) => event.kind === "settlement");
  const settlementIndex = new Map();
  for (const settlement of settlements) {
    for (const key of lifecycleKeys(settlement)) {
      const bucket = settlementIndex.get(key) ?? { missingInference: new Map(), byInference: new Map() };
      const inferenceId = settlement.request.inferenceId;
      const target = inferenceId ? (bucket.byInference.get(inferenceId) ?? new Map()) : bucket.missingInference;
      target.set(settlement.eventId, { outcome: settlement.outcome, settlement });
      if (inferenceId) bucket.byInference.set(inferenceId, target);
      settlementIndex.set(key, bucket);
    }
  }
  const attemptOutcome = (event) => {
    const matches = new Map();
    for (const key of lifecycleKeys(event)) {
      const bucket = settlementIndex.get(key);
      if (!bucket) continue;
      const inferenceId = event.request.inferenceId;
      const candidates = inferenceId
        ? (bucket.byInference.has(inferenceId) ? [...bucket.byInference.get(inferenceId)] : [...bucket.missingInference])
        : bucket.byInference.size === 1
          ? [...bucket.missingInference, ...[...bucket.byInference.values()][0]]
          : [...bucket.missingInference];
      for (const [eventId, candidate] of candidates) {
        if (compatibleLifecycle(event, candidate.settlement)) matches.set(eventId, candidate.outcome);
      }
    }
    if (matches.size === 1 && [...matches.values()][0]) return [...matches.values()][0];
    return event.outcome ?? null;
  };
  const taskEvents = progressEvents.filter((event) => event.kind === "task");
  const reviewEvents = progressEvents.filter((event) => event.kind === "review");
  const acceptedChanges = countKnown(progressEvents, (event) => event.details.acceptedChange === true || (event.kind === "change" && ["accepted", "succeeded", "success"].includes(event.outcome)));
  const windowEvents = progressEvents.map((event) => event.at).filter(Number.isFinite);
  const windowMs = windowEvents.length > 1 ? Math.max(...windowEvents) - Math.min(...windowEvents) : null;
  const acceptedChangesPerHour = windowMs > 0 ? acceptedChanges / (windowMs / 3_600_000) : null;
  const findings = metric(reviewEvents.map((event) => event.details.findingsCount));
  const confirmed = metric(reviewEvents.map((event) => event.details.confirmedFindings));
  const falsePositives = metric(reviewEvents.map((event) => event.details.falsePositiveFindings));
  const precision = findings.total !== null && findings.total > 0 && confirmed.total !== null ? confirmed.total / findings.total : null;
  const taskSuccess = {
    denominator: taskEvents.length,
    succeeded: countKnown(taskEvents, (event) => ["success", "succeeded", "passed"].includes(event.outcome)),
    failed: countKnown(taskEvents, (event) => ["failure", "failed"].includes(event.outcome)),
    unknown: countKnown(taskEvents, (event) => !["success", "succeeded", "passed", "failure", "failed"].includes(event.outcome)),
  };
  return {
    format: "ai-os-telemetry-report-v1",
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    generatedAt: Date.now(),
    eventCount: allEvents.length,
    ignoredNonProgressEvents: ignoredEventCount,
    duplicateReports: Number(supplied.duplicateReports ?? 0) + ledger.duplicateReports(),
    scopeCount: new Set(allEvents.map((event) => JSON.stringify(event.scope))).size,
    usage: { requested: metricSet(progressEvents, "usageRequested", USAGE_KEYS), returned: metricSet(progressEvents, "usageReturned", USAGE_KEYS) },
    cost: lifecycleCost(progressEvents),
    time: metricSet(progressEvents, "time", TIME_KEYS),
    purposeTotals: grouped(progressEvents, "purpose"),
    fundingTotals: grouped(progressEvents, "funding"),
    resourceTotals: grouped(progressEvents, "resourceCategory"),
    reconciliation: reconciliation(progressEvents),
    attempts: {
      denominator: attempts.length,
      succeeded: countKnown(attempts, (event) => ["success", "succeeded", "passed"].includes(attemptOutcome(event))),
      failed: countKnown(attempts, (event) => ["failure", "failed"].includes(attemptOutcome(event))),
      unknown: countKnown(attempts, (event) => !["success", "succeeded", "passed", "failure", "failed"].includes(attemptOutcome(event))),
      rework: countKnown(attempts, (event) => event.details.rework === true || event.details.attemptKind === "repair" || event.kind === "repair"),
      acceptedChanges,
      acceptedChangesPerHour: { value: acceptedChangesPerHour, numerator: acceptedChanges, windowMs },
    },
    taskSuccess,
    queueDelayMs: metric(progressEvents.map((event) => event.time.queueDelayMs)),
    interventions: countKnown(progressEvents, (event) => event.details.intervention === true || event.kind === "intervention"),
    severeDefects: countKnown(progressEvents, (event) => event.details.severeDefect === true || (event.kind === "defect" && ["P0", "P1"].includes(event.details.severity))),
    criticalContextOmissions: countKnown(progressEvents, (event) => event.details.criticalContextOmission === true || event.details.contextOmission === "critical"),
    reviews: { events: reviewEvents.length, findings, confirmed, falsePositives, precision, perAcceptedChange: acceptedChanges ? reviewEvents.length / acceptedChanges : null },
    overhead: summarizeGroup(allEvents.filter((event) => event.kind === "overhead")),
    evidence: { events: allEvents.map(clone), redaction: "allowlist-details-v1" },
  };
}

export function parseTelemetryInput(text) {
  if (typeof text !== "string") throw new Error("telemetry input must be text");
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return { events: parsed };
    if (parsed && typeof parsed === "object" && parsed.kind) return { events: [parsed] };
    return parsed;
  } catch {
    const events = text.split(/\r?\n/).filter(Boolean).map((line, index) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        throw new Error(`invalid telemetry JSONL at line ${index + 1}: ${error.message}`);
      }
    });
    return { events };
  }
}

const htmlEscape = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export function renderTelemetryReport(report, format = "json") {
  if (!["json", "markdown", "html"].includes(format)) throw new Error(`unknown telemetry format ${format}`);
  if (format === "json") return `${JSON.stringify(report, null, 2)}\n`;
  const rows = [
    ["Events", report.eventCount],
    ["Duplicate reports", report.duplicateReports],
    ["Attempt denominator", report.attempts.denominator],
    ["Attempt successes", report.attempts.succeeded],
    ["Attempt failures", report.attempts.failed],
    ["Attempt unknown", report.attempts.unknown],
    ["Accepted changes/hour", report.attempts.acceptedChangesPerHour.value ?? "unknown"],
    ["Review precision", report.reviews.precision ?? "unknown"],
    ["Queue delay ms", report.queueDelayMs.total ?? "unknown"],
    ["Severe defects", report.severeDefects],
    ["Critical context omissions", report.criticalContextOmissions],
  ];
  if (format === "markdown") return `# AI OS telemetry report\n\n| Metric | Value |\n| --- | ---: |\n${rows.map(([key, value]) => `| ${key} | ${value} |`).join("\n")}\n`;
  return `<!doctype html><meta charset="utf-8"><title>AI OS telemetry report</title><main><h1>AI OS telemetry report</h1><table><thead><tr><th>Metric</th><th>Value</th></tr></thead><tbody>${rows.map(([key, value]) => `<tr><th>${htmlEscape(key)}</th><td>${htmlEscape(value)}</td></tr>`).join("")}</tbody></table></main>\n`;
}
