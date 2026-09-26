import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildTelemetryReport,
  createTelemetryLedger,
  NON_PROGRESS_KINDS,
  normalizeTelemetryEvent,
  parseTelemetryInput,
  renderTelemetryReport,
  TELEMETRY_FUNDING,
  TELEMETRY_PURPOSES,
  TELEMETRY_RESOURCE_CATEGORIES,
  TELEMETRY_SCHEMA_VERSION,
} from "../../packages/runtime/src/index.mjs";

assert.equal(TELEMETRY_SCHEMA_VERSION, 1);
assert.ok(TELEMETRY_PURPOSES.includes("human-evaluation"));
assert.ok(TELEMETRY_FUNDING.includes("downstream-credits"));
assert.ok(TELEMETRY_RESOURCE_CATEGORIES.includes("actual-cash"));
assert.deepEqual([...NON_PROGRESS_KINDS], ["heartbeat", "generated-doc"]);

const ledger = createTelemetryLedger({ now: () => 100, source: { kind: "test", name: "fixture", version: "1" }, policyVersion: "policy-1" });
ledger.emit({
  kind: "attempt",
  inferenceId: "inference-1",
  sessionId: "session-1",
  taskId: "task-1",
  attemptId: "attempt-1",
  at: 0,
  purpose: "participant",
  funding: "downstream-credits",
  resourceCategory: "downstream-credits",
  request: { host: "host", model: "model" },
  usageRequested: { totalTokens: 100 },
  usageReturned: {},
  cost: { credits: 1 },
  details: { acceptedChange: true, prompt: "private prompt", transcript: "private transcript", humanGrade: 5 },
});
ledger.emit({
  kind: "provider-observation",
  inferenceId: "inference-1",
  at: 3_600_000,
  source: { kind: "provider", name: "provider", version: "2" },
  usageRequested: { totalTokens: 100 },
  usageReturned: { totalTokens: 42 },
  cost: {},
});
const deduped = ledger.events();
assert.equal(deduped.length, 1, "host and provider observations of one inference are one event");
assert.equal(deduped[0].duplicateReports, 1);
assert.equal(deduped[0].usageReturned.totalTokens, 42);
assert.equal(deduped[0].cost.cashEquivalentUsd, null, "unknown cost stays null, not zero");
assert.doesNotMatch(JSON.stringify(deduped[0]), /private prompt|private transcript|humanGrade/);
assert.equal(deduped[0].source.name, "fixture", "the first source remains authoritative while reports are retained");
assert.equal(deduped[0].reportedSources.length, 2);

// Provider observations may arrive before the host attempt without erasing the
// attempt denominator.
const reversed = createTelemetryLedger({ now: () => 100 });
reversed.emit({ kind: "provider-observation", inferenceId: "reversed-1", at: 1, source: { name: "provider" } });
reversed.emit({ kind: "attempt", inferenceId: "reversed-1", at: 2, outcome: "success" });
assert.equal(reversed.events()[0].kind, "attempt");
assert.equal(reversed.report().attempts.denominator, 1);

// Lifecycle events sharing an inference id remain separate accounting records;
// only provider observations merge into their host attempt.
const lifecycle = createTelemetryLedger();
lifecycle.emit({ kind: "reservation", inferenceId: "lifecycle-1", attemptId: "attempt-lifecycle", at: 1, details: { permitId: "permit-lifecycle" }, cost: { credits: 1 } });
lifecycle.emit({ kind: "attempt", inferenceId: "lifecycle-1", attemptId: "attempt-lifecycle", at: 2 });
lifecycle.emit({ kind: "settlement", inferenceId: "lifecycle-1", attemptId: "attempt-lifecycle", at: 3, details: { settlementId: "settlement-lifecycle" }, cost: { actualCashUsd: 0.25 } });
assert.deepEqual(lifecycle.events().map((event) => event.kind), ["reservation", "attempt", "settlement"]);
assert.equal(lifecycle.report().reconciliation.reconciled, true);

const providerOutcome = createTelemetryLedger();
providerOutcome.emit({ kind: "provider-observation", inferenceId: "outcome-1", attemptId: "outcome-attempt", outcome: "success" });
providerOutcome.emit({ kind: "attempt", inferenceId: "outcome-1", attemptId: "outcome-attempt", outcome: "success" });
providerOutcome.emit({ kind: "settlement", inferenceId: "outcome-1", attemptId: "outcome-attempt", outcome: "failure" });
assert.equal(providerOutcome.events().find((event) => event.kind === "settlement").outcome, "failure");
assert.equal(providerOutcome.report().attempts.failed, 1);

const repeatedAttemptIds = createTelemetryLedger();
repeatedAttemptIds.emit({ kind: "attempt", sessionId: "session-a", taskId: "task-a", attemptId: "writer-0", outcome: "failure" });
repeatedAttemptIds.emit({ kind: "settlement", sessionId: "session-b", taskId: "task-b", attemptId: "writer-0", outcome: "success" });
repeatedAttemptIds.emit({ kind: "attempt", sessionId: "session-b", taskId: "task-b", attemptId: "writer-0", outcome: "success" });
assert.equal(repeatedAttemptIds.report().attempts.failed, 1, "settlements stay within their run context");
assert.equal(repeatedAttemptIds.report().attempts.succeeded, 1);

const optionalInference = createTelemetryLedger();
optionalInference.emit({ kind: "reservation", sessionId: "session-optional", taskId: "task-optional", attemptId: "attempt-optional", details: { permitId: "permit-optional" } });
optionalInference.emit({ kind: "settlement", sessionId: "session-optional", taskId: "task-optional", attemptId: "attempt-optional", inferenceId: "inference-optional", details: { permitId: "permit-optional" }, outcome: "success" });
assert.equal(optionalInference.report().reconciliation.reconciled, true, "optional inference ids do not break reconciliation");

// Specific inference matches must win before an unspecified settlement is
// paired; otherwise the result depends on reservation/settlement insertion
// order and can leave a uniquely reconcilable pair unresolved.
const constrainedBeforeWildcard = createTelemetryLedger();
constrainedBeforeWildcard.emit({ kind: "reservation", sessionId: "session-order", taskId: "task-order", attemptId: "attempt-order", inferenceId: "inference-one", details: { permitId: "permit-order" } });
constrainedBeforeWildcard.emit({ kind: "reservation", sessionId: "session-order", taskId: "task-order", attemptId: "attempt-order", inferenceId: "inference-two", details: { permitId: "permit-order" } });
constrainedBeforeWildcard.emit({ kind: "settlement", sessionId: "session-order", taskId: "task-order", attemptId: "attempt-order", details: { permitId: "permit-order" }, outcome: "success" });
constrainedBeforeWildcard.emit({ kind: "settlement", sessionId: "session-order", taskId: "task-order", attemptId: "attempt-order", inferenceId: "inference-one", details: { permitId: "permit-order" }, outcome: "success" });
assert.equal(constrainedBeforeWildcard.report().reconciliation.reconciled, true, "constrained pairs resolve before wildcard settlements");

const wildcardChain = createTelemetryLedger();
wildcardChain.emit({ kind: "reservation", sessionId: "session-chain", taskId: "task-chain", attemptId: "attempt-chain", inferenceId: "A", details: { permitId: "permit-chain" } });
wildcardChain.emit({ kind: "reservation", sessionId: "session-chain", taskId: "task-chain", attemptId: "attempt-chain", details: { permitId: "permit-chain" } });
wildcardChain.emit({ kind: "settlement", sessionId: "session-chain", taskId: "task-chain", attemptId: "attempt-chain", details: { permitId: "permit-chain" }, outcome: "failure" });
wildcardChain.emit({ kind: "settlement", sessionId: "session-chain", taskId: "task-chain", attemptId: "attempt-chain", inferenceId: "B", details: { permitId: "permit-chain" }, outcome: "success" });
assert.equal(wildcardChain.report().reconciliation.reconciled, true, "augmenting-path matching resolves a unique wildcard chain");

const optionalSettlementOutcomes = createTelemetryLedger();
optionalSettlementOutcomes.emit({ kind: "attempt", sessionId: "session-outcomes", taskId: "task-outcomes", attemptId: "attempt-outcomes", inferenceId: "A", details: { permitId: "permit-outcomes" } });
optionalSettlementOutcomes.emit({ kind: "attempt", sessionId: "session-outcomes", taskId: "task-outcomes", attemptId: "attempt-outcomes", inferenceId: "B", details: { permitId: "permit-outcomes" } });
optionalSettlementOutcomes.emit({ kind: "settlement", sessionId: "session-outcomes", taskId: "task-outcomes", attemptId: "attempt-outcomes", details: { permitId: "permit-outcomes" }, outcome: "failure" });
optionalSettlementOutcomes.emit({ kind: "settlement", sessionId: "session-outcomes", taskId: "task-outcomes", attemptId: "attempt-outcomes", inferenceId: "A", details: { permitId: "permit-outcomes" }, outcome: "success" });
assert.equal(optionalSettlementOutcomes.report().attempts.succeeded, 1, "exact settlement outcome wins for its inference");
assert.equal(optionalSettlementOutcomes.report().attempts.failed, 1, "remaining attempt receives the wildcard settlement outcome");
assert.equal(optionalSettlementOutcomes.report().attempts.unknown, 0);

const permitBoundReconciliation = createTelemetryLedger();
permitBoundReconciliation.emit({ kind: "reservation", sessionId: "session-permit", taskId: "task-permit", attemptId: "attempt-permit", inferenceId: "A", details: { permitId: "permit-one" } });
permitBoundReconciliation.emit({ kind: "reservation", sessionId: "session-permit", taskId: "task-permit", attemptId: "attempt-permit", details: { permitId: "permit-two" } });
permitBoundReconciliation.emit({ kind: "settlement", sessionId: "session-permit", taskId: "task-permit", attemptId: "attempt-permit", details: { permitId: "permit-two" }, outcome: "success" });
permitBoundReconciliation.emit({ kind: "settlement", sessionId: "session-permit", taskId: "task-permit", attemptId: "attempt-permit", inferenceId: "B", details: { permitId: "permit-one" }, outcome: "success" });
const permitReport = permitBoundReconciliation.report();
assert.equal(permitReport.reconciliation.reconciled, false, "different permits cannot be crossed by a shared attempt anchor");
assert.equal(permitReport.reconciliation.unresolvedReservations.length, 1);
assert.equal(permitReport.reconciliation.settlementsWithoutReservation.length, 1);

const partialKnownMatch = createTelemetryLedger();
partialKnownMatch.emit({ kind: "reservation", sessionId: "session-partial", taskId: "task-partial", attemptId: "attempt-partial", inferenceId: "A", details: { permitId: "permit-partial" } });
partialKnownMatch.emit({ kind: "reservation", sessionId: "session-partial", taskId: "task-partial", attemptId: "attempt-partial", inferenceId: "B", details: { permitId: "permit-partial" } });
partialKnownMatch.emit({ kind: "settlement", sessionId: "session-partial", taskId: "task-partial", attemptId: "attempt-partial", inferenceId: "A", details: { permitId: "permit-partial" }, outcome: "success" });
const partialReport = partialKnownMatch.report();
assert.equal(partialReport.reconciliation.reconciled, false);
assert.equal(partialReport.reconciliation.unresolvedReservations.length, 1, "known partial matches remain accounted");
assert.equal(partialReport.reconciliation.settlementsWithoutReservation.length, 0);

const sameInferenceDifferentPermits = createTelemetryLedger();
sameInferenceDifferentPermits.emit({ kind: "reservation", sessionId: "session-duplicate", taskId: "task-duplicate", attemptId: "attempt-duplicate", inferenceId: "I", details: { permitId: "permit-one" }, cost: { credits: 1 } });
sameInferenceDifferentPermits.emit({ kind: "reservation", sessionId: "session-duplicate", taskId: "task-duplicate", attemptId: "attempt-duplicate", inferenceId: "I", details: { permitId: "permit-two" }, cost: { credits: 1 } });
sameInferenceDifferentPermits.emit({ kind: "settlement", sessionId: "session-duplicate", taskId: "task-duplicate", attemptId: "attempt-duplicate", inferenceId: "I", details: { permitId: "permit-one" }, outcome: "success" });
const duplicatePermitReport = sameInferenceDifferentPermits.report();
assert.equal(duplicatePermitReport.reconciliation.reservations, 2, "permit identity prevents lifecycle deduplication");
assert.equal(duplicatePermitReport.reconciliation.reconciled, false);
assert.equal(duplicatePermitReport.reconciliation.unresolvedReservations.length, 1);

const invalidPermitIdentity = createTelemetryLedger();
invalidPermitIdentity.emit({ kind: "attempt", sessionId: "session-invalid", taskId: "task-invalid", attemptId: "attempt-invalid", inferenceId: "inference-invalid", details: { permitId: "A".repeat(129) } });
invalidPermitIdentity.emit({ kind: "reservation", sessionId: "session-invalid", taskId: "task-invalid", attemptId: "attempt-invalid", inferenceId: "inference-invalid", details: { permitId: "A".repeat(129) } });
invalidPermitIdentity.emit({ kind: "settlement", sessionId: "session-invalid", taskId: "task-invalid", attemptId: "attempt-invalid", inferenceId: "inference-invalid", details: { permitId: "B".repeat(129) }, outcome: "success" });
const invalidPermitReport = invalidPermitIdentity.report();
assert.equal(invalidPermitReport.reconciliation.reconciled, false, "invalid permit IDs remain identity-bound after redaction");
assert.equal(invalidPermitReport.attempts.unknown, 1, "an invalid permit cannot inherit another settlement outcome");

const invalidMarkerCollision = createTelemetryLedger();
invalidMarkerCollision.emit({ kind: "reservation", sessionId: "session-marker", taskId: "task-marker", attemptId: "attempt-marker", details: { permitId: "bad permit!" }, cost: { credits: 1 } });
invalidMarkerCollision.emit({ kind: "reservation", sessionId: "session-marker", taskId: "task-marker", attemptId: "attempt-marker", details: { permitId: "_invalid:5671e89878fa30fffbebf3b2f0124fd8" }, cost: { credits: 1 } });
invalidMarkerCollision.emit({ kind: "settlement", sessionId: "session-marker", taskId: "task-marker", attemptId: "attempt-marker", details: { permitId: "_invalid:5671e89878fa30fffbebf3b2f0124fd8" }, outcome: "success" });
const markerReport = invalidMarkerCollision.report();
assert.equal(markerReport.reconciliation.reservations, 2, "invalid redaction markers cannot collide with valid permit IDs");
assert.equal(markerReport.reconciliation.reconciled, false);

const providerCompletesHostAttempt = createTelemetryLedger();
providerCompletesHostAttempt.emit({ kind: "provider-observation", inferenceId: "inference-provider", outcome: "success" });
providerCompletesHostAttempt.emit({ kind: "attempt", inferenceId: "inference-provider", details: { permitId: "permit-provider" } });
const providerAttemptReport = providerCompletesHostAttempt.report();
assert.equal(providerAttemptReport.eventCount, 1, "provider and host attempt observations retain one lifecycle record");
assert.equal(providerAttemptReport.attempts.succeeded, 1, "provider outcome survives host permit metadata");

const distinctPermittedAttempts = createTelemetryLedger();
distinctPermittedAttempts.emit({ kind: "attempt", inferenceId: "inference-permits", details: { permitId: "permit-one" }, outcome: "failure" });
distinctPermittedAttempts.emit({ kind: "attempt", inferenceId: "inference-permits", details: { permitId: "permit-two" }, outcome: "success" });
const distinctAttemptReport = distinctPermittedAttempts.report();
assert.equal(distinctAttemptReport.attempts.denominator, 2, "attempts under distinct permits remain separate");
assert.equal(distinctAttemptReport.attempts.succeeded, 1);
assert.equal(distinctAttemptReport.attempts.failed, 1);

const parentSnapshotMerge = createTelemetryLedger();
parentSnapshotMerge.emit({ kind: "attempt", inferenceId: "inference-snapshot", details: { permitId: "permit-snapshot" } });
const oldSnapshotAttempt = { ...parentSnapshotMerge.snapshot().events[0], dedupKey: "inference:inference-snapshot:attempt" };
const snapshotMergeReport = buildTelemetryReport({ events: [oldSnapshotAttempt, { kind: "provider-observation", inferenceId: "inference-snapshot", outcome: "success" }] });
assert.equal(snapshotMergeReport.eventCount, 1, "provider observations merge with parent snapshots despite old dedup keys");
assert.equal(snapshotMergeReport.attempts.succeeded, 1);

const providerAttemptScoped = createTelemetryLedger();
providerAttemptScoped.emit({ kind: "provider-observation", attemptId: "attempt-b", inferenceId: "inference-shared", outcome: "success" });
providerAttemptScoped.emit({ kind: "attempt", attemptId: "attempt-a", inferenceId: "inference-shared", details: { permitId: "permit-a" } });
providerAttemptScoped.emit({ kind: "attempt", attemptId: "attempt-b", inferenceId: "inference-shared", details: { permitId: "permit-b" } });
const providerAttemptScopedReport = providerAttemptScoped.report();
assert.equal(providerAttemptScopedReport.attempts.succeeded, 1, "provider outcomes stay bound to their explicit attempt");
assert.equal(providerAttemptScopedReport.attempts.unknown, 1);

const conflictingObservationKeys = createTelemetryLedger();
conflictingObservationKeys.emit({ kind: "provider-observation", attemptId: "attempt-b", inferenceId: "inference-conflict", outcome: "success" });
conflictingObservationKeys.emit({ kind: "attempt", attemptId: "attempt-a", inferenceId: "inference-conflict" });
const conflictingObservationReport = conflictingObservationKeys.report();
assert.equal(conflictingObservationReport.eventCount, 2, "conflicting explicit attempt IDs cannot merge through a shared dedup key");
assert.equal(conflictingObservationReport.attempts.unknown, 1);

const legacyParentSnapshot = {
  schemaVersion: 1,
  eventId: "legacy-event",
  dedupKey: "legacy-dedup",
  kind: "reservation",
  sessionId: "session-legacy",
  taskId: "task-legacy",
  attemptId: "attempt-legacy",
  details: { permitId: "_invalid:5671e89878fa30fffbebf3b2f0124fd8" },
};
const legacyReport = buildTelemetryReport({ events: [legacyParentSnapshot, { kind: "settlement", sessionId: "session-legacy", taskId: "task-legacy", attemptId: "attempt-legacy", details: { permitId: "bad permit!" }, outcome: "success" }] });
assert.equal(legacyReport.reconciliation.reconciled, true, "legacy redacted IDs migrate stably on re-ingestion");

const malformedPermitTypes = createTelemetryLedger();
malformedPermitTypes.emit({ kind: "reservation", inferenceId: "inference-types", attemptId: "attempt-types", details: { permitId: 1 } });
malformedPermitTypes.emit({ kind: "reservation", inferenceId: "inference-types", attemptId: "attempt-types", details: { permitId: [1] } });
assert.equal(malformedPermitTypes.report().reconciliation.reservations, 2, "distinct malformed permit values retain separate identities");

const explicitReviewEvents = createTelemetryLedger();
explicitReviewEvents.emit({ kind: "review", sessionId: "session-review", taskId: "task-review", dedupKey: "review-one", details: { findingsCount: 1 } });
explicitReviewEvents.emit({ kind: "review", sessionId: "session-review", taskId: "task-review", dedupKey: "review-two", details: { findingsCount: 2 } });
assert.equal(explicitReviewEvents.report().reviews.events, 2, "explicit non-lifecycle dedup keys remain authoritative");

const legacyMarkerTypeCollision = createTelemetryLedger();
legacyMarkerTypeCollision.emit({ kind: "reservation", schemaVersion: 1, eventId: "legacy-marker", dedupKey: "legacy-marker-key", sessionId: "session-marker-type", taskId: "task-marker-type", attemptId: "attempt-marker-type", details: { permitId: "_invalid:5671e89878fa30fffbebf3b2f0124fd8" } });
legacyMarkerTypeCollision.emit({ kind: "reservation", sessionId: "session-marker-type", taskId: "task-marker-type", attemptId: "attempt-marker-type", details: { permitId: ["bad permit!"] } });
assert.equal(legacyMarkerTypeCollision.report().reconciliation.reservations, 2, "legacy string markers do not absorb malformed non-string identities");

const validMarkerSnapshot = createTelemetryLedger();
validMarkerSnapshot.emit({ kind: "reservation", schemaVersion: 1, eventId: "valid-marker", dedupKey: "valid-marker-key", sessionId: "session-valid-marker", taskId: "task-valid-marker", attemptId: "attempt-valid-marker", details: { permitId: "invalid:5671e89878fa30fffbebf3b2f0124fd8" } });
validMarkerSnapshot.emit({ kind: "reservation", sessionId: "session-valid-marker", taskId: "task-valid-marker", attemptId: "attempt-valid-marker", details: { permitId: "bad permit!" } });
assert.equal(validMarkerSnapshot.report().reconciliation.reservations, 2, "valid permit IDs are not reclassified as legacy markers");

const oldDedupSnapshot = createTelemetryLedger();
oldDedupSnapshot.emit({ kind: "reservation", inferenceId: "inference-old-key", attemptId: "attempt-old-key", details: { permitId: "permit-old-key" }, cost: { credits: 1 } });
oldDedupSnapshot.emit({ kind: "reservation", schemaVersion: 1, eventId: "old-key-event", dedupKey: "inference:inference-old-key:reservation:permit-old-key", inferenceId: "inference-old-key", attemptId: "attempt-old-key", details: { permitId: "permit-old-key" }, cost: { credits: 1 } });
assert.equal(oldDedupSnapshot.report().reconciliation.reservations, 1, "older lifecycle dedup keys migrate without double-counting");

const incompleteProviderMetadata = createTelemetryLedger();
incompleteProviderMetadata.emit({ kind: "reservation", attemptId: "attempt-metadata", details: { permitId: "permit-metadata" }, request: { provider: "openai", model: "model" }, cost: { credits: 1 } });
incompleteProviderMetadata.emit({ kind: "reservation", attemptId: "attempt-metadata", details: { permitId: "permit-metadata" }, cost: { credits: 1 } });
assert.equal(incompleteProviderMetadata.report().reconciliation.reservations, 1, "missing provider metadata does not split a lifecycle duplicate");

const explicitDistinctLifecycleKeys = createTelemetryLedger();
explicitDistinctLifecycleKeys.emit({ kind: "reservation", sessionId: "session-explicit", taskId: "task-explicit", attemptId: "attempt-explicit", inferenceId: "inference-explicit", details: { permitId: "permit-explicit" }, dedupKey: "reservation:one", cost: { credits: 1 } });
explicitDistinctLifecycleKeys.emit({ kind: "reservation", sessionId: "session-explicit", taskId: "task-explicit", attemptId: "attempt-explicit", inferenceId: "inference-explicit", details: { permitId: "permit-explicit" }, dedupKey: "reservation:two", cost: { credits: 1 } });
assert.equal(explicitDistinctLifecycleKeys.report().reconciliation.reservations, 2, "unrelated explicit lifecycle keys remain separate");

const explicitFalseCannotDowngrade = createTelemetryLedger();
explicitFalseCannotDowngrade.emit({ kind: "reservation", sessionId: "session-explicit-false", taskId: "task-explicit-false", attemptId: "attempt-explicit-false", details: { permitId: "permit-explicit-false" }, dedupKey: `event:${"a".repeat(64)}`, dedupKeyExplicit: false, cost: { credits: 1 } });
explicitFalseCannotDowngrade.emit({ kind: "reservation", sessionId: "session-explicit-false", taskId: "task-explicit-false", attemptId: "attempt-explicit-false", details: { permitId: "permit-explicit-false" }, dedupKey: `event:${"b".repeat(64)}`, dedupKeyExplicit: false, cost: { credits: 1 } });
assert.equal(explicitFalseCannotDowngrade.report().reconciliation.reservations, 2, "raw caller keys stay explicit even with a false provenance hint");

const initialInferenceKeySnapshot = createTelemetryLedger();
initialInferenceKeySnapshot.emit({ kind: "reservation", inferenceId: "inference-initial", details: { permitId: "permit-initial" }, dedupKey: "inference:inference-initial", cost: { credits: 1 } });
initialInferenceKeySnapshot.emit({ kind: "reservation", inferenceId: "inference-initial", details: { permitId: "permit-initial" }, cost: { credits: 1 } });
assert.equal(initialInferenceKeySnapshot.report().reconciliation.reservations, 1, "initial inference-only keys migrate to current generated keys");

const hashShapedExplicitKeys = createTelemetryLedger();
hashShapedExplicitKeys.emit({ kind: "reservation", sessionId: "session-hash", taskId: "task-hash", dedupKey: `event:${"a".repeat(64)}`, cost: { credits: 1 } });
hashShapedExplicitKeys.emit({ kind: "reservation", sessionId: "session-hash", taskId: "task-hash", dedupKey: `event:${"b".repeat(64)}`, cost: { credits: 1 } });
assert.equal(hashShapedExplicitKeys.report().reconciliation.reservations, 2, "hash-shaped explicit keys remain authoritative without a lifecycle anchor");

const sparseGeneratedEvents = createTelemetryLedger();
sparseGeneratedEvents.emit({ kind: "reservation", sessionId: "session-sparse", taskId: "task-sparse", cost: { credits: 1 } });
sparseGeneratedEvents.emit({ kind: "reservation", sessionId: "session-sparse", taskId: "task-sparse", request: { provider: "openai" }, cost: { credits: 2 } });
assert.equal(sparseGeneratedEvents.report().reconciliation.reservations, 2, "unanchored sparse events do not merge across metadata gaps");

const generatedSnapshotA = createTelemetryLedger();
generatedSnapshotA.emit({ kind: "settlement", sessionId: "session-snapshot-generated", taskId: "task-snapshot-generated", details: { settlementId: "settled-1" }, cost: { actualCashUsd: 3 } });
const generatedSnapshotB = createTelemetryLedger();
generatedSnapshotB.emit({ kind: "settlement", sessionId: "session-snapshot-generated", taskId: "task-snapshot-generated", details: { settlementId: "settled-1" }, request: { provider: "openai" }, cost: { actualCashUsd: 3 } });
const generatedSnapshotReport = buildTelemetryReport({ events: [...generatedSnapshotA.snapshot().events, ...generatedSnapshotB.snapshot().events] });
assert.equal(generatedSnapshotReport.reconciliation.settlements, 1, "generated-key provenance survives snapshot re-ingestion");

const invalidReingest = createTelemetryLedger();
invalidReingest.emit({ kind: "reservation", sessionId: "session-reingest", taskId: "task-reingest", attemptId: "attempt-reingest", details: { permitId: "bad permit!" } });
const redactedReservation = invalidReingest.snapshot().events[0];
const reingestedReport = buildTelemetryReport({ events: [redactedReservation, { kind: "settlement", sessionId: "session-reingest", taskId: "task-reingest", attemptId: "attempt-reingest", details: { permitId: "bad permit!" }, outcome: "success" }] });
assert.equal(reingestedReport.reconciliation.reconciled, true, "redacted IDs remain stable when a snapshot is re-ingested");

const defectSeverity = createTelemetryLedger();
defectSeverity.emit({ kind: "defect", dedupKey: "defect-1", details: { severity: "P3" } });
defectSeverity.emit({ kind: "defect", dedupKey: "defect-1", details: { severity: "P0" } });
assert.equal(defectSeverity.report().evidence.events[0].details.severity, "P0");
assert.equal(defectSeverity.report().severeDefects, 1);
assert.equal(buildTelemetryReport([{ kind: "change", outcome: "accepted" }]).attempts.acceptedChanges, 1);

// A report rebuilt from an already-deduplicated ledger retains source and
// integrity evidence rather than normalizing it away.
const conflicting = createTelemetryLedger();
conflicting.emit({ kind: "attempt", dedupKey: "conflict-1", source: { name: "host" }, details: { status: "success" } });
conflicting.emit({ kind: "attempt", dedupKey: "conflict-1", source: { name: "provider" }, details: { status: "failure" } });
const conflictReport = conflicting.report();
assert.equal(conflictReport.evidence.events[0].reportedSources.length, 2);
assert.ok(conflictReport.evidence.events[0].integrity.conflicts.includes("event.details.status"));
const redactedIntegrity = buildTelemetryReport({ events: [{ kind: "attempt", integrity: { conflicts: ["private prompt: do-not-copy", "event.details.status"] } }] });
assert.doesNotMatch(JSON.stringify(redactedIntegrity), /do-not-copy/);
const redactedDetails = buildTelemetryReport({ events: [{ kind: "attempt", details: { status: "private prompt: secret-123", modelFamily: "event.secret-123" } }] });
assert.doesNotMatch(JSON.stringify(redactedDetails), /secret-123/);

ledger.ingest([
  { kind: "reservation", attemptId: "attempt-1", details: { permitId: "permit-1" }, at: 0, resourceCategory: "downstream-credits", cost: { credits: 1 } },
  { kind: "settlement", attemptId: "attempt-1", details: { permitId: "permit-1" }, at: 3_600_000, resourceCategory: "actual-cash", cost: { actualCashUsd: 0.25 } },
  { kind: "task", taskId: "task-1", at: 0, outcome: "succeeded", resourceCategory: "produced-app-runtime" },
  { kind: "review", taskId: "task-1", at: 3_600_000, details: { findingsCount: 2, confirmedFindings: 1, falsePositiveFindings: 1 }, resourceCategory: "advanced-evaluation" },
  { kind: "heartbeat", taskId: "task-1", at: 1, details: { acceptedChange: true } },
]);
const report = ledger.report();
assert.equal(report.reconciliation.reconciled, true);
assert.equal(report.reconciliation.reservations, 1);
assert.equal(report.reconciliation.settlements, 1);
assert.equal(report.taskSuccess.succeeded, 1);
assert.equal(report.reviews.precision, 0.5);
assert.equal(report.reviews.perAcceptedChange, 1);
assert.equal(report.ignoredNonProgressEvents, 1);
assert.equal(report.attempts.acceptedChangesPerHour.value, 1);
assert.equal(report.cost.settled.cashEquivalentUsd.total, null);
assert.equal(report.cost.settled.actualCashUsd.total, 0.25);
assert.equal(report.resourceTotals["actual-cash"].cost.settled.actualCashUsd.total, 0.25);
assert.equal(report.resourceTotals["downstream-credits"].cost.reserved.credits.total, 1);
assert.equal(report.resourceTotals["downstream-credits"].cost.attempted.credits.total, 1);
assert.equal(report.evidence.redaction, "allowlist-details-v1");

const normalized = normalizeTelemetryEvent({ kind: "attempt", at: 7, usageRequested: { totalTokens: "not-a-number" } });
assert.equal(normalized.usageRequested.totalTokens, null);
assert.equal(normalized.source.version, "unknown");
assert.equal(normalized.policyVersion, "unknown");

const json = renderTelemetryReport(report, "json");
const markdown = renderTelemetryReport(report, "markdown");
const html = renderTelemetryReport(report, "html");
assert.match(json, /ai-os-telemetry-report-v1/);
assert.match(markdown, /Accepted changes\/hour/);
assert.match(html, /<table>/);
assert.match(html, /&lt;|AI OS telemetry report/);
assert.throws(() => renderTelemetryReport(report, "csv"), /unknown telemetry format/);
assert.deepEqual(parseTelemetryInput(json).format, "ai-os-telemetry-report-v1");
assert.equal(parseTelemetryInput('{"kind":"attempt"}\n{"kind":"review"}').events.length, 2);
assert.equal(buildTelemetryReport(parseTelemetryInput('{"kind":"attempt","outcome":"success"}')).attempts.denominator, 1);

const cliInput = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-telemetry-cli-")), "events.jsonl");
fs.writeFileSync(cliInput, '{"kind":"attempt","at":1,"outcome":"success"}\n');
const cli = path.resolve(import.meta.dirname, "../../packages/runtime/bin/ai-os.mjs");
const cliOutput = execFileSync(process.execPath, [cli, "telemetry", "report", "--input", cliInput, "--format", "markdown"], { encoding: "utf8" });
assert.match(cliOutput, /AI OS telemetry report/);

const direct = buildTelemetryReport(ledger.events());
assert.equal(direct.eventCount, report.eventCount);
assert.equal(buildTelemetryReport(ledger).eventCount, report.eventCount);

console.log("telemetry fixtures passed (redacted ledger, reconciliation and report renderers; synthetic data only)");
