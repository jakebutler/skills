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

const finiteOrNull = (value) => (Number.isFinite(value) ? Number(value) : null);
const safeId = (value) => {
  if (value === undefined || value === null) return null;
  const text = String(value);
  return text && text.length <= 256 ? text : null;
};
const digest = (value) => crypto.createHash("sha256").update(value).digest("hex");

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

function redactDetails(details) {
  const input = details && typeof details === "object" ? details : {};
  const output = {};
  for (const key of DETAIL_KEYS) {
    const value = input[key];
    if (typeof value === "boolean" || Number.isFinite(value)) output[key] = value;
    else if (typeof value === "string" && value.length <= 256) output[key] = value;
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
  const details = redactDetails(value.details);
  const stableIdentity = {
    kind,
    ...ids,
    request: { provider: request.provider, model: request.model, inferenceId: request.inferenceId },
    permitId: details.permitId ?? null,
    settlementId: details.settlementId ?? null,
  };
  const dedupKey = safeId(value.dedupKey)
    ?? (inferenceId ? `inference:${inferenceId}` : `event:${digest(JSON.stringify(stable(stableIdentity)))}`);
  const eventId = safeId(value.eventId) ?? digest(`event-id:${dedupKey}:${normalizedSource.name}:${value.at ?? "unknown"}`);
  return {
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
    outcome: safeId(value.outcome),
    details,
    duplicateReports: 0,
    reportedSources: [normalizedSource],
  };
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
  merged.duplicateReports = (left.duplicateReports ?? 0) + 1 + (right.duplicateReports ?? 0);
  merged.reportedSources = [...new Map([...left.reportedSources, ...right.reportedSources].map((item) => [`${item.kind}:${item.name}:${item.version}`, item])).values()];
  if (conflicts.length) merged.integrity = { ...(left.integrity ?? {}), conflicts: [...new Set([...(left.integrity?.conflicts ?? []), ...conflicts])] };
  return merged;
}

function clone(value) {
  return structuredClone(value);
}

export function createTelemetryLedger({ now = () => Date.now(), source = null, policyVersion = "unknown" } = {}) {
  const events = new Map();
  let duplicateReports = 0;
  const ingestOne = (input) => {
    const event = normalizeTelemetryEvent(input, { now, source, policyVersion });
    const existing = events.get(event.dedupKey);
    if (!existing) events.set(event.dedupKey, event);
    else {
      events.set(event.dedupKey, mergeEvent(existing, event));
      duplicateReports += 1;
    }
    return clone(events.get(event.dedupKey));
  };
  return {
    emit: ingestOne,
    ingest: (items) => (Array.isArray(items) ? items.map(ingestOne) : items?.events && Array.isArray(items.events) ? items.events.map(ingestOne) : ingestOne(items)),
    events: () => [...events.values()].sort((a, b) => a.at - b.at || a.eventId.localeCompare(b.eventId)).map(clone),
    duplicateReports: () => duplicateReports,
    snapshot: () => ({ format: "ai-os-telemetry-v1", schemaVersion: TELEMETRY_SCHEMA_VERSION, duplicateReports, events: [...events.values()].map(clone) }),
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
    cost: metricSet(events, "cost", COST_KEYS),
    time: metricSet(events, "time", TIME_KEYS),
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

function reconciliation(events) {
  const reservations = events.filter((event) => event.kind === "reservation");
  const settlements = events.filter((event) => event.kind === "settlement");
  const idOf = (event) => event.attemptId ?? event.details.permitId ?? event.details.settlementId ?? event.eventId;
  const reserved = new Set(reservations.map(idOf));
  const settled = new Set(settlements.map(idOf));
  return {
    reservations: reservations.length,
    settlements: settlements.length,
    unresolvedReservations: [...reserved].filter((id) => !settled.has(id)),
    settlementsWithoutReservation: [...settled].filter((id) => !reserved.has(id)),
    reconciled: reservations.length === settlements.length && [...reserved].every((id) => settled.has(id)),
  };
}

export function buildTelemetryReport(input) {
  if (input && typeof input.report === "function" && typeof input.events === "function") return input.report();
  const supplied = input && typeof input === "object" && !Array.isArray(input) ? input : { events: input ?? [] };
  const ledger = createTelemetryLedger();
  ledger.ingest(supplied.events ?? []);
  const allEvents = ledger.events();
  const progressEvents = allEvents.filter((event) => !NON_PROGRESS_KINDS.includes(event.kind));
  const ignoredEventCount = allEvents.length - progressEvents.length;
  const attempts = progressEvents.filter((event) => event.kind === "attempt");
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
    cost: metricSet(progressEvents, "cost", COST_KEYS),
    time: metricSet(progressEvents, "time", TIME_KEYS),
    purposeTotals: grouped(progressEvents, "purpose"),
    fundingTotals: grouped(progressEvents, "funding"),
    resourceTotals: grouped(progressEvents, "resourceCategory"),
    reconciliation: reconciliation(progressEvents),
    attempts: {
      denominator: attempts.length,
      succeeded: countKnown(attempts, (event) => ["success", "succeeded", "passed"].includes(event.outcome)),
      failed: countKnown(attempts, (event) => ["failure", "failed"].includes(event.outcome)),
      unknown: countKnown(attempts, (event) => !["success", "succeeded", "passed", "failure", "failed"].includes(event.outcome)),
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
    return JSON.parse(text);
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
