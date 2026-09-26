import assert from "node:assert/strict";
import {
  accessRecord,
  ACCESS_FACTS,
  bindCoordinator,
  catalogFromListing,
  createDispatcher,
  createProvenance,
  DEFAULT_POLICY,
  DispatchDenied,
  FALLBACK_TRIGGERS,
  FUNDING,
  LIMIT_KEYS,
  observeIdentity,
  qualificationFingerprint,
  recordAuthor,
  recordQualification,
  reserveReviewerFamily,
  TEST_ENVELOPE_LIMITS,
  validateEnvelope,
} from "../../packages/runtime/src/index.mjs";

let clock = 1_000;
const now = () => clock;
const policy = { ...DEFAULT_POLICY };
const fingerprintFor = (modelId) =>
  qualificationFingerprint({ role: "implement", task: "feature", risk: "medium", language: "typescript", modelId, runtime: "opencode", prompt: "packet-v1" });
const fullAccess = accessRecord(Object.fromEntries(ACCESS_FACTS.map((fact) => [fact, { value: true, evidence: `fixture:${fact}` }])));
const catalog = Object.fromEntries(
  catalogFromListing({ data: ["glm-5.3", "deepseek-v4.1-flash", "qwen3-coder", "kimi-k3", "claude-haiku-5"].map((id) => ({ id })) }).map((entry) => [entry.modelId, entry]),
);
const makeRoute = (modelId, { qualified = true, access = fullAccess, purpose = "participant" } = {}) => ({
  id: `do:${modelId}`,
  host: "opencode",
  provider: "digitalocean",
  purpose,
  identity: observeIdentity({ host: "opencode", provider: "digitalocean", observedModel: modelId, evidenceSource: "provider-response" }),
  access,
  catalogEntry: qualified
    ? recordQualification(catalog[modelId], { fingerprint: fingerprintFor(modelId), level: "qualified-for-lab", evidence: { kind: "live", ref: `fixture-${modelId}` }, authorization: { envelopeId: "lab-env", maxCalls: 10, maxCredits: 1 } })
    : catalog[modelId],
});
const glm = makeRoute("glm-5.3");
const deepseek = makeRoute("deepseek-v4.1-flash");
const qwen = makeRoute("qwen3-coder");
const kimi = makeRoute("kimi-k3");

function setup({ limits = TEST_ENVELOPE_LIMITS, envelope, reviewerCandidates = ["moonshot-kimi", "deepseek", "alibaba-qwen"] } = {}) {
  const provenance = createProvenance("task-1");
  bindCoordinator(provenance, observeIdentity({ host: "codex", sessionId: "s1", observedModel: "gpt-6-sol", provider: "openai", evidenceSource: "host-session-header" }));
  assert.equal(reserveReviewerFamily(provenance, reviewerCandidates, { plannedWriterFamilies: ["zai-glm"] }).family, reviewerCandidates[0]);
  const env = envelope === undefined ? { id: "env-test", funding: "downstream-do", expiresAt: 10_000, limits, cashFallback: false } : envelope;
  const dispatcher = createDispatcher({ policy, provenance, envelope: env, now });
  const qualification = { task: "feature", risk: "medium", language: "typescript", runtime: "opencode", prompt: "packet-v1" };
  const request = (route, extra = {}) => ({ taskId: "task-1", taskGeneration: 3, fenceGeneration: 3, coordinatorEpoch: 1, role: "implement", route, qualification, estimate: { tokens: 1_000, credits: 0.5 }, ...extra });
  return { provenance, dispatcher, request };
}
const denied = (fn, code) => assert.throws(fn, (error) => error instanceof DispatchDenied && error.code === code);

// Envelope validation: finite limits, explicit expiry, no cash fallback.
assert.deepEqual(validateEnvelope({ id: "e", funding: "downstream-do", expiresAt: 1, limits: TEST_ENVELOPE_LIMITS, cashFallback: false }), []);
assert.match(validateEnvelope({ id: "e", funding: "downstream-do", expiresAt: 1, limits: TEST_ENVELOPE_LIMITS }).join(), /cash fallback/);
assert.match(validateEnvelope({ id: "e", funding: "bank", expiresAt: 1, limits: { calls: Infinity } }).join(), /unknown funding/);
assert.deepEqual([...FUNDING], ["construction-subscription", "downstream-do", "produced-app", "grader"]);
assert.equal(LIMIT_KEYS.length, 8);

// Qualification is per role context: a route qualified for implementation is not for review.
{
  const { dispatcher, request } = setup();
  denied(() => dispatcher.permit(request(glm, { role: "review" })), "policy");
  denied(() => dispatcher.permit(request(glm, { qualification: { task: "feature" } })), "policy");
}

// No envelope: no metered dispatch at all.
{
  const { dispatcher, request } = setup({ envelope: null });
  denied(() => dispatcher.permit(request(glm)), "no-authority");
}

// F01: known provider failure -> automatic fallback inside the approved pool, counters kept.
{
  const { dispatcher, request, provenance } = setup();
  const first = dispatcher.permit(request(glm));
  dispatcher.enter(first.id);
  dispatcher.settle(first.id, { outcome: "failure", usage: { tokens: 400, credits: 0.2 } });
  const choice = dispatcher.selectFallback({ failure: { class: "transport" }, request: request(glm, { kind: "retry" }), candidates: [glm, kimi, deepseek], reviewerFamilies: ["moonshot-kimi", "deepseek", "alibaba-qwen"] });
  assert.equal(choice.ok, true);
  assert.equal(choice.route.id, "do:deepseek-v4.1-flash", "the reserved reviewer family (kimi) is skipped");
  const second = dispatcher.permit(request(choice.route, { kind: "retry" }));
  assert.equal(dispatcher.usage().calls, 2, "a route change never resets counters");
  assert.equal(dispatcher.usage().retries, 1);
  assert.equal(provenance.epochs.length, 1, "fallback never replaces the coordinator");
  assert.ok(second.id);
}

// F02: exhausted bounded repair may move to a qualified alternate; history is preserved.
{
  const { dispatcher, request, provenance } = setup();
  recordAuthor(provenance, { attemptId: "a-1", identity: glm.identity });
  const choice = dispatcher.selectFallback({ failure: { class: "quality-repair-exhausted" }, request: request(glm, { kind: "repair" }), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi", "alibaba-qwen"] });
  assert.equal(choice.ok, true);
  assert.ok(provenance.authors.some((author) => author.families.includes("zai-glm")), "earlier author family stays relevant");
}

// F03: an alternate outside profile, scope or funding is not dispatched.
{
  const { dispatcher, request } = setup();
  const outside = makeRoute("claude-haiku-5");
  const choice = dispatcher.selectFallback({ failure: { class: "transport" }, request: request(glm), candidates: [outside, makeRoute("qwen3-coder", { qualified: false })], reviewerFamilies: ["moonshot-kimi"] });
  assert.equal(choice.ok, false);
  assert.equal(choice.code, "no-eligible-route");
  assert.match(choice.blocked.join(), /anthropic is excluded/);
  assert.match(choice.blocked.join(), /not qualified/);
  denied(() => dispatcher.permit(request(makeRoute("qwen3-coder", { purpose: "evaluator" }))), "policy");
  const grader = setup({ envelope: { id: "g", funding: "grader", expiresAt: 10_000, limits: TEST_ENVELOPE_LIMITS, cashFallback: false } });
  denied(() => grader.dispatcher.permit(grader.request(glm)), "policy");
}

// F04: uncertain completion must be reconciled before any retry; unknown spend stays charged.
{
  const { dispatcher, request } = setup();
  const lost = dispatcher.permit(request(glm));
  dispatcher.enter(lost.id);
  dispatcher.settle(lost.id, { outcome: "uncertain" });
  assert.equal(dispatcher.usage().credits, 0.5, "unknown spend is not released as zero");
  denied(() => dispatcher.permit(request(deepseek, { kind: "retry" })), "unreconciled");
  const choice = dispatcher.selectFallback({ failure: { class: "interrupted" }, request: request(glm, { kind: "retry" }), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] });
  assert.equal(choice.code, "unreconciled", "a new model does not make replay safe");
  dispatcher.reconcile(lost.id, { observed: "unknown" });
  denied(() => dispatcher.permit(request(deepseek)), "unreconciled");
  dispatcher.reconcile(lost.id, { observed: "not-run" });
  assert.equal(dispatcher.usage().credits, 0);
  assert.equal(dispatcher.usage().calls, 1, "the call attempt itself stays counted");
  assert.ok(dispatcher.permit(request(deepseek, { kind: "retry" })).id);
}

// F05: denial and missing authority are not rerouting opportunities.
{
  const { dispatcher, request } = setup();
  for (const failureClass of ["policy", "auth", "quota"]) {
    const choice = dispatcher.selectFallback({ failure: { class: failureClass }, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] });
    assert.equal(choice.ok, false);
    assert.equal(choice.code, "not-a-fallback-trigger");
  }
  const noSpend = accessRecord({ ...fullAccess, spendAuthorized: { value: null } });
  denied(() => dispatcher.permit(request(makeRoute("deepseek-v4.1-flash", { access: noSpend }))), "no-authority");
  assert.ok(!FALLBACK_TRIGGERS.includes("policy"));
}

// F06: a prospective author may not consume the last independent reviewer family.
{
  const { dispatcher, request, provenance } = setup({ reviewerCandidates: ["moonshot-kimi"] });
  recordAuthor(provenance, { attemptId: "a-1", identity: glm.identity });
  const onlyKimiLeft = dispatcher.selectFallback({ failure: { class: "transport" }, request: request(glm), candidates: [kimi, deepseek], reviewerFamilies: ["deepseek"] });
  assert.equal(onlyKimiLeft.ok, false);
  assert.match(onlyKimiLeft.blocked.join(), /reserved for the required review/);
  assert.match(onlyKimiLeft.blocked.join(), /last independent reviewer family/);
  denied(() => dispatcher.permit(request(kimi)), "policy");
}

// F07: close between selection and launch blocks the new attempt.
{
  const { dispatcher, request } = setup();
  const choice = dispatcher.selectFallback({ failure: { class: "transport" }, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] });
  assert.equal(choice.ok, true);
  dispatcher.close();
  denied(() => dispatcher.permit(request(choice.route)), "closed");
  assert.equal(dispatcher.selectFallback({ failure: { class: "transport" }, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] }).code, "closed");
}

// F08: exhausted ceiling or unknown actual identity stops without cash or resets.
{
  const { dispatcher, request } = setup({ limits: { ...TEST_ENVELOPE_LIMITS, calls: 1 } });
  dispatcher.permit(request(glm));
  denied(() => dispatcher.permit(request(deepseek)), "limit");
  assert.equal(dispatcher.selectFallback({ failure: { class: "transport" }, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] }).code, "limit");
  const unknownIdentity = { ...makeRoute("qwen3-coder"), identity: observeIdentity({ host: "opencode", provider: "digitalocean", observedModel: "mystery-coder-9", evidenceSource: "provider-response" }) };
  const fresh = setup();
  denied(() => fresh.dispatcher.permit(fresh.request(unknownIdentity)), "policy");
}

// Exact limit passes; plus one stops before the call. Concurrent reservations cannot oversubscribe.
{
  const { dispatcher, request } = setup({ limits: { ...TEST_ENVELOPE_LIMITS, credits: 1 } });
  const exact = dispatcher.permit(request(glm, { estimate: { tokens: 10, credits: 1 } }));
  assert.ok(exact.id);
  denied(() => dispatcher.permit(request(glm, { estimate: { tokens: 10, credits: 0.000001 } })), "limit");
  const pool = setup({ limits: { ...TEST_ENVELOPE_LIMITS, credits: 2 } });
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => Promise.resolve().then(() => pool.dispatcher.permit(pool.request(glm, { estimate: { credits: 0.75 } })))));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
  assert.ok(pool.dispatcher.usage().credits <= 2);
}

// Repeated settle/release never double-counts; unentered release returns the reservation.
{
  const { dispatcher, request } = setup();
  const unused = dispatcher.permit(request(glm));
  dispatcher.release(unused.id);
  dispatcher.release(unused.id);
  assert.equal(dispatcher.usage().credits, 0);
  const done = dispatcher.permit(request(glm));
  dispatcher.enter(done.id);
  dispatcher.settle(done.id, { outcome: "success", usage: { tokens: 300, credits: 0.1 } });
  dispatcher.settle(done.id, { outcome: "success", usage: { tokens: 300, credits: 0.1 } });
  assert.equal(dispatcher.usage().credits, 0.1);
  assert.throws(() => dispatcher.settle(done.id, { outcome: "failure", usage: null }), /settled differently/);
  assert.throws(() => dispatcher.release(done.id), /settle it instead/);
  const noUsage = dispatcher.permit(request(glm));
  dispatcher.enter(noUsage.id);
  dispatcher.settle(noUsage.id, { outcome: "success" });
  assert.equal(dispatcher.usage().credits, 0.6, "missing usage keeps the reservation charged");
}

// Expiry, stale coordinator epoch and fence changes stop new calls.
{
  const { dispatcher, request, provenance } = setup();
  denied(() => dispatcher.permit(request(glm, { coordinatorEpoch: 0 })), "policy");
  denied(() => dispatcher.permit(request(glm, { taskGeneration: 4 })), "policy");
  bindCoordinator(provenance, observeIdentity({ host: "codex", sessionId: "s2", observedModel: "gpt-6-sol", provider: "openai", evidenceSource: "host-session-header" }));
  denied(() => dispatcher.permit(request(glm)), "policy");
  assert.ok(dispatcher.permit(request(glm, { coordinatorEpoch: 2 })).id);
  clock = 10_000;
  denied(() => dispatcher.permit(request(glm, { coordinatorEpoch: 2 })), "expired");
  clock = 1_000;
}

console.log("dispatch fixtures passed");
