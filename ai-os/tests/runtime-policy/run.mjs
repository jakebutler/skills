import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  bindCoordinator,
  checkCoordinator,
  checkDelegatedRoute,
  checkWriter,
  createProvenance,
  currentCoordinator,
  DEFAULT_POLICY,
  DELEGATED_ROLES,
  FAMILY_RULES,
  IDENTITY_EVIDENCE_SOURCES,
  migrateLegacyConfig,
  observeIdentity,
  POLICY_VERSION,
  PROFILES,
  PURPOSES,
  recordAuthor,
  relevantFamilies,
  reserveReviewerFamily,
  resolveFamily,
  reviewEligibility,
  UNKNOWN_FAMILY,
  validatePolicy,
} from "../../packages/runtime/src/index.mjs";

const workspace = path.resolve(import.meta.dirname, "../..");
const codexDo = { ...DEFAULT_POLICY };
const strict = { ...DEFAULT_POLICY, profile: "do-open-only" };
assert.deepEqual(validatePolicy(codexDo), []);
assert.deepEqual(validatePolicy(strict), []);
assert.deepEqual([...PROFILES], ["codex-do", "do-open-only"]);
assert.equal(POLICY_VERSION, 1);

// Family resolution: variants, endpoints and provider prefixes do not change the family.
assert.equal(resolveFamily("gpt-6-sol").family, "openai");
assert.equal(resolveFamily("gpt-5.6-terra").family, "openai");
assert.equal(resolveFamily("digitalocean/glm-5.3-flash").family, "zai-glm");
assert.equal(resolveFamily("glm-5.3").family, "zai-glm");
assert.equal(resolveFamily("deepseek-v4-pro-0813").family, "deepseek");
assert.equal(resolveFamily("kimi-k3").family, "moonshot-kimi");
assert.equal(resolveFamily("claude-opus-5-5").family, "anthropic");
assert.equal(resolveFamily("mystery-coder-9").family, UNKNOWN_FAMILY);
assert.deepEqual(resolveFamily("kimi-k3-distill", { lineage: { derivedFrom: ["deepseek"] } }).families, ["moonshot-kimi", "deepseek"]);
assert.ok(FAMILY_RULES.length >= 6);

const id = (overrides) =>
  observeIdentity({ provider: "digitalocean", evidenceSource: "provider-response", host: "opencode", ...overrides });

// Model self-description is never identity proof.
const selfReported = observeIdentity({ host: "opencode", observedModel: "glm-5.3", evidenceSource: "self-report" });
assert.equal(selfReported.verified, false);
assert.equal(selfReported.family, UNKNOWN_FAMILY);
assert.match(selfReported.unverifiedReason, /self-description/);
assert.ok(IDENTITY_EVIDENCE_SOURCES.includes("host-session-header"));
const originless = observeIdentity({ observedModel: "glm-5.3", evidenceSource: "provider-response" });
assert.equal(originless.verified, false);
assert.match(originless.unverifiedReason, /host or provider origin/);

// H01: two observed Codex models inherit coordination with no backbone constant.
const codexA = observeIdentity({ host: "codex", sessionId: "s-1", observedModel: "gpt-6-sol", provider: "openai", evidenceSource: "host-session-header" });
const codexB = observeIdentity({ host: "codex", sessionId: "s-2", observedModel: "gpt-5.6-terra", provider: "openai", evidenceSource: "host-session-header" });
for (const coordinator of [codexA, codexB]) assert.deepEqual(checkCoordinator(codexDo, coordinator), { ok: true });
const runtimeSource = fs.readdirSync(path.join(workspace, "packages/runtime/src"))
  .map((file) => fs.readFileSync(path.join(workspace, "packages/runtime/src", file), "utf8"))
  .join("\n");
assert.ok(!/gpt-6-sol|gpt-5\.6/.test(runtimeSource), "no coordinator model id is hard-coded in runtime source");

// Model switch/handoff creates a new epoch without erasing earlier families.
const provenance = createProvenance("task-1");
assert.equal(bindCoordinator(provenance, codexA).epoch, 1);
assert.equal(bindCoordinator(provenance, codexA).newEpoch, false, "same session and model keeps the epoch");
const switched = bindCoordinator(provenance, codexB);
assert.equal(switched.epoch, 2);
assert.equal(currentCoordinator(provenance).identity.observedModel, "gpt-5.6-terra");
assert.ok(relevantFamilies(provenance).has("openai"));
assert.throws(() => bindCoordinator(createProvenance("t"), { ...codexA, host: "claude" }), /not supported/);

// Reserve an outside reviewer before writers; H04 writers cannot consume it.
const unreserved = createProvenance("task-0");
bindCoordinator(unreserved, codexA);
assert.match(checkWriter(unreserved, id({ observedModel: "glm-5.3" })).reasons[0], /reserve an outside reviewer/);
const reservation = reserveReviewerFamily(provenance, ["openai", "deepseek", "moonshot-kimi"], { plannedWriterFamilies: ["deepseek"] });
assert.deepEqual(reservation, { ok: true, family: "moonshot-kimi" });
const glmWriter = id({ observedModel: "glm-5.3", sessionId: "w-1" });
assert.deepEqual(checkWriter(provenance, glmWriter), { ok: true });
assert.match(checkWriter(provenance, id({ observedModel: "kimi-k3" })).reasons[0], /reserved for the required review/);
recordAuthor(provenance, { attemptId: "a-1", identity: glmWriter });

// Review eligibility: outside family passes; same-family variants and unknowns do not.
assert.deepEqual(reviewEligibility(provenance, id({ observedModel: "kimi-k3", sessionId: "r-1" })), { eligible: true });
const glmVariant = reviewEligibility(provenance, id({ observedModel: "glm-5.3-flash", sessionId: "r-2" }));
assert.equal(glmVariant.eligible, false);
assert.match(glmVariant.blockers.join(), /shares family zai-glm/);
assert.equal(reviewEligibility(provenance, id({ observedModel: "gpt-5.6-terra" })).eligible, false);
assert.match(reviewEligibility(provenance, id({ observedModel: "mystery-coder-9" })).blockers.join(), /lineage is unknown/);
assert.match(reviewEligibility(provenance, observeIdentity({ host: "opencode", observedModel: "kimi-k3" })).blockers.join(), /unverified/);
const distilled = id({ observedModel: "kimi-k3-distill", lineage: { derivedFrom: ["zai-glm"] } });
assert.equal(reviewEligibility(provenance, distilled).eligible, false, "derived lineage counts as each parent family");
assert.match(
  reviewEligibility(provenance, id({ observedModel: "kimi-k3" }), { purpose: "evaluator" }).blockers.join(),
  /measurement, never required review/,
);

// A reviewer who contributes incorporated code becomes an author and loses eligibility.
recordAuthor(provenance, { attemptId: "r-1-fix", identity: id({ observedModel: "kimi-k3" }), role: "review" });
assert.equal(reviewEligibility(provenance, id({ observedModel: "kimi-k3", sessionId: "r-3" })).eligible, false);
assert.match(checkWriter(provenance, id({ observedModel: "deepseek-v4.1-flash" })).reasons[0], /became an author/);
assert.match(reviewEligibility(provenance, id({ observedModel: "deepseek-v4.1-flash" })).blockers.join(), /reserve a new outside family/);
// The stale reservation is replaced by another eligible family instead of deadlocking.
assert.deepEqual(reserveReviewerFamily(provenance, ["moonshot-kimi", "deepseek"]), { ok: true, family: "deepseek" });
assert.equal(provenance.reservationHistory[0].family, "moonshot-kimi");
assert.deepEqual(reviewEligibility(provenance, id({ observedModel: "deepseek-v4.1-flash", sessionId: "r-4" })), { eligible: true });
for (const purpose of ["construction", "produced-app-runtime", "made-up"]) {
  assert.match(
    reviewEligibility(provenance, id({ observedModel: "deepseek-v4.1-flash" }), { purpose }).blockers.join(),
    /only participant review counts/,
  );
}

// Unknown coordinator/author identity blocks independence and reservation.
const unknownTask = createProvenance("task-2");
bindCoordinator(unknownTask, observeIdentity({ host: "codex", observedModel: null }));
assert.equal(reserveReviewerFamily(unknownTask, ["deepseek"]).ok, false);
assert.match(reviewEligibility(unknownTask, id({ observedModel: "deepseek-v4-pro-0813" })).blockers.join(), /independence cannot be shown/);
const exhausted = createProvenance("task-3");
bindCoordinator(exhausted, codexA);
assert.match(reserveReviewerFamily(exhausted, ["openai"]).reason, /checkpoint the blocker/, "H05: no silent self-review");

// Profiles reject out-of-profile nested helpers (H02, H03, H07).
const doRoute = (model, extra = {}) => ({ host: "opencode", provider: "digitalocean", purpose: "participant", identity: id({ observedModel: model }), ...extra });
for (const role of DELEGATED_ROLES) assert.deepEqual(checkDelegatedRoute(codexDo, { role, route: doRoute("deepseek-v4.1-flash") }), { ok: true });
const rejects = (policy, role, route, pattern) => {
  const result = checkDelegatedRoute(policy, { role, route });
  assert.equal(result.ok, false);
  assert.match(result.reasons.join(" | "), pattern);
};
rejects(codexDo, "helper", doRoute("claude-haiku-5", { provider: "anthropic" }), /must use digitalocean/);
rejects(codexDo, "helper", doRoute("claude-haiku-5"), /anthropic is excluded/);
rejects(codexDo, "review", doRoute("gpt-5.6-terra"), /openai is excluded/);
rejects(codexDo, "implement", { ...doRoute("gpt-6-sol", { provider: "openai" }), host: "codex" }, /no Codex subagents/);
rejects(codexDo, "helper", doRoute("mystery-coder-9"), /unknown is not approved/);
rejects(codexDo, "read", doRoute("glm-5.3", { purpose: "evaluator" }), /evaluator routes cannot/);
rejects(codexDo, "read", doRoute("glm-5.3", { purpose: "construction" }), /construction tooling/);
rejects(codexDo, "read", { ...doRoute("glm-5.3"), identity: observeIdentity({ host: "opencode", observedModel: "glm-5.3" }) }, /unverified/);
assert.ok(PURPOSES.includes("produced-app-runtime"));
rejects(codexDo, "implement", doRoute("glm-5.3", { purpose: "produced-app-runtime" }), /requires participant purpose/);
rejects(codexDo, "review", { ...doRoute("glm-5.3"), identity: id({ observedModel: "glm-5.3", provider: "openrouter" }) }, /observed provider openrouter/);
rejects(codexDo, "implement", { ...doRoute("glm-5.3"), identity: id({ observedModel: "glm-5.3", host: "codex" }) }, /observed host codex/);

// Strict profile: DO/OpenCode coordinator and verified published weights throughout.
assert.match(checkCoordinator(strict, codexA).reasons.join(), /OpenCode coordinator/);
const doCoordinatorNoWeights = id({ observedModel: "glm-5.3", sessionId: "c-1" });
assert.match(checkCoordinator(strict, doCoordinatorNoWeights).reasons.join(), /published weights/);
const weights = { verified: true, evidence: "fixture: publisher weight release record" };
assert.deepEqual(checkCoordinator(strict, id({ observedModel: "glm-5.3", openWeights: weights })), { ok: true });
rejects(strict, "implement", doRoute("deepseek-v4.1-flash"), /verified published weights/);
assert.deepEqual(
  checkDelegatedRoute(strict, { role: "implement", route: { ...doRoute("deepseek-v4.1-flash"), identity: id({ observedModel: "deepseek-v4.1-flash", openWeights: weights }) } }),
  { ok: true },
);
assert.match(checkCoordinator(codexDo, id({ observedModel: "glm-5.3" })).reasons.join(), /actual Codex session/);
assert.equal(observeIdentity({ host: "opencode", observedModel: "glm-5.3", evidenceSource: "provider-response", openWeights: { verified: true } }).openWeights.verified, false, "weights claim needs evidence");

// Legacy configuration migrates explicitly and visibly.
const legacy = JSON.parse(fs.readFileSync(path.join(workspace, "runtime/ai-os.config.json"), "utf8"));
const migration = migrateLegacyConfig({ ...legacy, fixedModelId: "gpt-5.6-sol" });
assert.equal(migration.migrated, true);
assert.deepEqual(validatePolicy(migration.policy), []);
assert.ok(migration.notes.some((note) => /dropped fixedModelId/.test(note)));
assert.ok(migration.notes.some((note) => /optional-review setting ignored/.test(note)));
assert.equal(migrateLegacyConfig(codexDo).migrated, false);
assert.throws(() => migrateLegacyConfig({ policyVersion: 99 }), /no migration/);
assert.match(validatePolicy({ ...codexDo, fixedModelId: "gpt-6-sol" }).join(), /inherited from the session/);
const incomplete = validatePolicy({ policyVersion: 1, profile: "codex-do" }).join();
assert.match(incomplete, /delegatedProvider is required/);
assert.match(incomplete, /approvedDelegatedFamilies must be an array/);
assert.match(incomplete, /excludedDelegatedFamilies must be an array/);
assert.match(validatePolicy({ ...codexDo, approvedDelegatedFamilies: ["openai"] }).join(), /both approved and excluded/);

console.log("runtime policy fixtures passed");
