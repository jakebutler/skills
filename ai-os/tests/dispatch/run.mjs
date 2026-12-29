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
  ESTIMATE_KEYS,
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
const QUALIFICATION = { task: "feature", risk: "medium", language: "typescript", runtime: "opencode", prompt: "packet-v1" };
const fullAccess = accessRecord(Object.fromEntries(ACCESS_FACTS.map((fact) => [fact, { value: true, evidence: `fixture:${fact}` }])));
const catalog = Object.fromEntries(
  catalogFromListing({ data: ["glm-5.3", "deepseek-v4.1-flash", "qwen3-coder", "kimi-k3", "claude-haiku-5"].map((id) => ({ id })) }).map((entry) => [entry.modelId, entry]),
);
const qualify = (modelId, role) =>
  recordQualification(catalog[modelId], {
    fingerprint: qualificationFingerprint({ ...QUALIFICATION, role, modelId }),
    level: "qualified-for-lab",
    evidence: { kind: "live", ref: `fixture-${modelId}-${role}` },
    authorization: { envelopeId: "lab-env", maxCalls: 10, maxCredits: 1 },
  });
const makeRoute = (modelId, { qualified = true, access = fullAccess, purpose = "participant", role = "implement", observedModel = modelId } = {}) => ({
  id: `do:${modelId}`,
  host: "opencode",
  provider: "digitalocean",
  purpose,
  identity: observeIdentity({ host: "opencode", provider: "digitalocean", observedModel, evidenceSource: "provider-response" }),
  access,
  catalogEntry: qualified ? qualify(modelId, role) : catalog[modelId],
});
const glm = makeRoute("glm-5.3");
const deepseek = makeRoute("deepseek-v4.1-flash");
const kimi = makeRoute("kimi-k3");

function setup({ limits = TEST_ENVELOPE_LIMITS, envelope, reviewerCandidates = ["moonshot-kimi", "deepseek", "alibaba-qwen"], budget = null } = {}) {
  const provenance = createProvenance("task-1");
  bindCoordinator(provenance, observeIdentity({ host: "codex", sessionId: "s1", observedModel: "gpt-6-sol", provider: "openai", evidenceSource: "host-session-header" }));
  assert.equal(reserveReviewerFamily(provenance, reviewerCandidates, { plannedWriterFamilies: ["zai-glm"] }).family, reviewerCandidates[0]);
  const env = envelope === undefined ? { id: "env-test", funding: "downstream-do", expiresAt: 10_000, limits: { ...limits }, cashFallback: false } : envelope;
  const fence = { generation: 3 };
  const dispatcher = createDispatcher({ policy, provenance, envelope: env, budget, now, currentGeneration: () => fence.generation });
  const request = (route, extra = {}) => ({ taskId: "task-1", taskGeneration: 3, coordinatorEpoch: 1, role: "implement", route, qualification: QUALIFICATION, estimate: { tokens: 1_000, credits: 0.5 }, ...extra });
  const failedAttempt = (route = glm) => {
    const failed = dispatcher.permit(request(route));
    dispatcher.enter(failed.id);
    dispatcher.settle(failed.id, { outcome: "failure", usage: { tokens: 400, credits: 0.2 } });
    return failed.id;
  };
  return { provenance, dispatcher, request, fence, env, failedAttempt };
}
const denied = (fn, code) => assert.throws(fn, (error) => error instanceof DispatchDenied && error.code === code);

// Independent task dispatchers may share one approved spend ledger; a new task
// must not reset aggregate calls or credits back to the envelope limit.
{
  const budget = { used: Object.fromEntries(LIMIT_KEYS.map((key) => [key, 0])) };
  const limits = { ...TEST_ENVELOPE_LIMITS, calls: 1, credits: 0.5 };
  const first = setup({ limits, budget });
  first.dispatcher.permit(first.request(glm));
  const second = setup({ limits, budget });
  denied(() => second.dispatcher.permit(second.request(glm)), "limit");
  assert.equal(budget.used.calls, 1);
  assert.equal(budget.used.credits, 0.5);
}

// Envelope validation and construction contract.
assert.deepEqual(validateEnvelope({ id: "e", funding: "downstream-do", expiresAt: 1, limits: TEST_ENVELOPE_LIMITS, cashFallback: false }), []);
assert.match(validateEnvelope({ id: "e", funding: "downstream-do", expiresAt: 1, limits: TEST_ENVELOPE_LIMITS }).join(), /cash fallback/);
assert.match(validateEnvelope({ id: "e", funding: "bank", expiresAt: 1, limits: { calls: Infinity } }).join(), /unknown funding/);
assert.deepEqual([...FUNDING], ["construction-subscription", "downstream-do", "produced-app", "grader"]);
assert.equal(LIMIT_KEYS.length, 8);
assert.ok(!ESTIMATE_KEYS.includes("calls"));
assert.throws(() => createDispatcher({ policy, provenance: createProvenance("t"), envelope: null }), /currentGeneration/);

// No envelope: no metered dispatch at all.
{
  const { dispatcher, request } = setup({ envelope: null });
  denied(() => dispatcher.permit(request(glm)), "no-authority");
}

// F01: known provider failure -> automatic fallback inside the approved pool, counters kept.
{
  const { dispatcher, request, provenance, failedAttempt } = setup();
  const failedPermitId = failedAttempt();
  const choice = dispatcher.selectFallback({ failure: { class: "transport" }, failedPermitId, request: request(glm), candidates: [glm, kimi, deepseek], reviewerFamilies: ["moonshot-kimi", "deepseek", "alibaba-qwen"] });
  assert.equal(choice.ok, true);
  assert.equal(choice.route.id, "do:deepseek-v4.1-flash", "the reserved reviewer family (kimi) is skipped");
  dispatcher.permit(request(choice.route));
  assert.equal(dispatcher.usage().calls, 2, "a route change never resets counters");
  assert.equal(dispatcher.usage().retries, 1, "retries are derived from history, not the caller");
  assert.equal(provenance.epochs.length, 1, "fallback never replaces the coordinator");
}

// F02: exhausted bounded repair may move to a qualified alternate; history is preserved.
{
  const { dispatcher, request, provenance, failedAttempt } = setup();
  const failedPermitId = failedAttempt();
  recordAuthor(provenance, { attemptId: "a-1", identity: glm.identity });
  const choice = dispatcher.selectFallback({ failure: { class: "quality-repair-exhausted" }, failedPermitId, request: request(glm, { kind: "repair" }), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi", "alibaba-qwen"] });
  assert.equal(choice.ok, true);
  assert.ok(provenance.authors.some((author) => author.families.includes("zai-glm")));
}

// F03: an alternate outside profile, scope or funding is not dispatched.
{
  const { dispatcher, request, failedAttempt } = setup();
  const failedPermitId = failedAttempt();
  const choice = dispatcher.selectFallback({ failure: { class: "transport" }, failedPermitId, request: request(glm), candidates: [makeRoute("claude-haiku-5"), makeRoute("qwen3-coder", { qualified: false })], reviewerFamilies: ["moonshot-kimi"] });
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
  const lost = dispatcher.permit(request(glm, { estimate: { tokens: 1_000, credits: 0.5, wallMs: 5_000 } }));
  dispatcher.enter(lost.id);
  assert.equal(dispatcher.selectFallback({ failure: { class: "transport" }, failedPermitId: lost.id, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] }).code, "unreconciled", "an entered (timed-out) call blocks fallback");
  denied(() => dispatcher.permit(request(deepseek)), "unreconciled");
  dispatcher.settle(lost.id, { outcome: "uncertain", usage: { wallMs: 700 } });
  assert.equal(dispatcher.usage().credits, 0.5, "unknown spend is not released as zero");
  assert.equal(dispatcher.usage().wallMs, 700, "drained uncertain attempts retain actual elapsed wall time, not the reservation");
  assert.equal(dispatcher.selectFallback({ failure: { class: "interrupted" }, failedPermitId: lost.id, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] }).code, "unreconciled");
  assert.throws(() => dispatcher.reconcile(lost.id, { observed: "not-rnu" }), /unknown reconciliation outcome/);
  dispatcher.reconcile(lost.id, { observed: "unknown" });
  denied(() => dispatcher.permit(request(deepseek)), "unreconciled");
  dispatcher.reconcile(lost.id, { observed: "not-run" });
  assert.equal(dispatcher.usage().credits, 0);
  assert.equal(dispatcher.usage().calls, 1, "the call attempt itself stays counted");
  assert.ok(dispatcher.permit(request(deepseek)).id);
  const completedLost = setup();
  const done = completedLost.dispatcher.permit(completedLost.request(glm));
  completedLost.dispatcher.enter(done.id);
  completedLost.dispatcher.settle(done.id, { outcome: "uncertain" });
  completedLost.dispatcher.reconcile(done.id, { observed: "completed", usage: { tokens: 50, credits: 0.1 } });
  assert.equal(completedLost.dispatcher.selectFallback({ failure: { class: "transport" }, failedPermitId: done.id, request: completedLost.request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] }).code, "unreconciled", "completed effects need inspection, not a rerun");
}

// F05: denial and missing authority are not rerouting opportunities.
{
  const { dispatcher, request, failedAttempt } = setup();
  const failedPermitId = failedAttempt();
  for (const failureClass of ["policy", "auth", "quota"]) {
    assert.equal(dispatcher.selectFallback({ failure: { class: failureClass }, failedPermitId, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] }).code, "not-a-fallback-trigger");
  }
  denied(() => dispatcher.permit(request(makeRoute("deepseek-v4.1-flash", { access: accessRecord({ ...fullAccess, spendAuthorized: { value: null } }) }))), "no-authority");
  assert.ok(!FALLBACK_TRIGGERS.includes("policy"));
  assert.equal(dispatcher.selectFallback({ failure: { class: "transport" }, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] }).code, "invalid-request", "fallback names the failed permit");
}

// F06: a prospective author may not consume the last independent reviewer family.
{
  const { dispatcher, request, provenance, failedAttempt } = setup({ reviewerCandidates: ["moonshot-kimi"] });
  const failedPermitId = failedAttempt();
  recordAuthor(provenance, { attemptId: "a-1", identity: glm.identity });
  const choice = dispatcher.selectFallback({ failure: { class: "transport" }, failedPermitId, request: request(glm), candidates: [kimi, deepseek], reviewerFamilies: ["deepseek"] });
  assert.equal(choice.ok, false);
  assert.match(choice.blocked.join(), /reserved for the required review/);
  assert.match(choice.blocked.join(), /last independent reviewer family/);
}

// F07: close between selection and launch blocks the new attempt, including a reserved permit.
{
  const { dispatcher, request, failedAttempt } = setup();
  const failedPermitId = failedAttempt();
  const choice = dispatcher.selectFallback({ failure: { class: "transport" }, failedPermitId, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] });
  const reserved = dispatcher.permit(request(choice.route));
  const creditsBefore = dispatcher.usage().credits;
  dispatcher.close();
  denied(() => dispatcher.enter(reserved.id), "closed");
  assert.equal(dispatcher.usage().credits, creditsBefore - 0.5, "the unlaunched reservation is returned");
  denied(() => dispatcher.permit(request(choice.route)), "closed");
}

// F08: exhausted ceiling or unknown actual identity stops without cash or resets.
{
  const { dispatcher, request, failedAttempt } = setup({ limits: { ...TEST_ENVELOPE_LIMITS, calls: 1 } });
  const failedPermitId = failedAttempt();
  denied(() => dispatcher.permit(request(deepseek)), "limit");
  assert.equal(dispatcher.selectFallback({ failure: { class: "transport" }, failedPermitId, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] }).code, "limit");
  const fresh = setup();
  denied(() => fresh.dispatcher.permit(fresh.request(makeRoute("qwen3-coder", { observedModel: "mystery-coder-9" }))), "policy");
}

// Exact limit passes; plus one stops. Concurrent reservations cannot oversubscribe.
{
  const { dispatcher, request } = setup({ limits: { ...TEST_ENVELOPE_LIMITS, credits: 1 } });
  assert.ok(dispatcher.permit(request(glm, { estimate: { tokens: 10, credits: 1 } })).id);
  denied(() => dispatcher.permit(request(glm, { estimate: { tokens: 10, credits: 0.000001 } })), "limit");
  const pool = setup({ limits: { ...TEST_ENVELOPE_LIMITS, credits: 2 } });
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => Promise.resolve().then(() => pool.dispatcher.permit(pool.request(glm, { estimate: { credits: 0.75 } })))));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
  assert.ok(pool.dispatcher.usage().credits <= 2);
}

// Caller-controlled amounts cannot lower counters or charges.
{
  const { dispatcher, request } = setup();
  denied(() => dispatcher.permit(request(glm, { estimate: { calls: 0, credits: 0.1 } })), "invalid-request");
  denied(() => dispatcher.permit(request(glm, { estimate: { credits: -1 } })), "invalid-request");
  denied(() => dispatcher.permit(request(glm, { estimate: { credits: Number.NaN } })), "invalid-request");
  const issued = dispatcher.permit(request(glm));
  assert.throws(() => {
    issued.reserved.credits = 100;
  }, TypeError);
  dispatcher.release(issued.id);
  assert.equal(dispatcher.usage().credits, 0, "the ledger refunds its own snapshot");
  const entered = dispatcher.permit(request(glm));
  dispatcher.enter(entered.id);
  assert.throws(() => dispatcher.settle(entered.id, { outcome: "success", usage: { credits: -5 } }), /non-negative/);
  assert.throws(() => dispatcher.settle(entered.id, { outcome: "success", usage: { tokens: Infinity } }), /non-negative/);
  assert.throws(() => dispatcher.settle(entered.id, { outcome: "success", usage: { calls: 0 } }), /not an allowed dimension/);
  dispatcher.settle(entered.id, { outcome: "success", usage: { tokens: 300, credits: 0.1 } });
  assert.ok(Object.values(dispatcher.usage()).every(Number.isFinite));
}

// The envelope is validated once and snapshotted.
{
  const { dispatcher, request, env } = setup({ limits: { ...TEST_ENVELOPE_LIMITS, credits: 0.5 } });
  env.limits.credits = 1_000;
  env.expiresAt = Number.MAX_SAFE_INTEGER;
  dispatcher.permit(request(glm));
  denied(() => dispatcher.permit(request(glm)), "limit");
  clock = 10_000;
  denied(() => dispatcher.permit(request(glm)), "expired");
  clock = 1_000;
}

// Authoritative fence, bound task and qualification/identity match.
{
  const { dispatcher, request, fence } = setup();
  fence.generation = 4;
  denied(() => dispatcher.permit(request(glm)), "stale-fence");
  fence.generation = 3;
  denied(() => dispatcher.permit(request(glm, { taskId: "task-2" })), "wrong-task");
  denied(() => dispatcher.permit(request(makeRoute("glm-5.3", { observedModel: "glm-5.3-flash" }))), "policy");
  denied(() => dispatcher.permit(request(glm, { role: "review" })), "policy");
  denied(() => dispatcher.permit(request(glm, { kind: "sideways" })), "invalid-request");
}

// Entry re-checks one-live-attempt-per-task; a first review is not a retry;
// fallback needs an actually failed permit.
{
  const { dispatcher, request } = setup({ limits: { ...TEST_ENVELOPE_LIMITS, retries: 0 } });
  const first = dispatcher.permit(request(glm));
  const reviewFirst = dispatcher.permit(request(makeRoute("kimi-k3", { role: "review" }), { role: "review" }));
  assert.equal(dispatcher.usage().retries, 0, "a first review after implementation is not a retry");
  dispatcher.enter(first.id);
  denied(() => dispatcher.enter(reviewFirst.id), "unreconciled");
  dispatcher.settle(first.id, { outcome: "success", usage: { tokens: 10, credits: 0.1 } });
  assert.equal(dispatcher.selectFallback({ failure: { class: "transport" }, failedPermitId: first.id, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] }).code, "invalid-request", "a successful permit is not a failure");
  denied(() => dispatcher.permit(request(glm)), "limit");
}
{
  const { dispatcher, request } = setup();
  const never = dispatcher.permit(request(glm));
  dispatcher.release(never.id);
  assert.equal(dispatcher.selectFallback({ failure: { class: "transport" }, failedPermitId: never.id, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] }).code, "invalid-request", "a released permit is not a failure");
}

// A classified failure without usage data (e.g. HTTP 5xx) can still fall back; its
// reservation stays charged.
{
  const { dispatcher, request } = setup();
  const failed = dispatcher.permit(request(glm));
  dispatcher.enter(failed.id);
  dispatcher.settle(failed.id, { outcome: "failure" });
  assert.equal(dispatcher.usage().credits, 0.5);
  assert.equal(dispatcher.selectFallback({ failure: { class: "transport" }, failedPermitId: failed.id, request: request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] }).ok, true);
  const unknownSuccess = setup();
  const ok = unknownSuccess.dispatcher.permit(unknownSuccess.request(glm));
  unknownSuccess.dispatcher.enter(ok.id);
  unknownSuccess.dispatcher.settle(ok.id, { outcome: "success" });
  assert.equal(unknownSuccess.dispatcher.selectFallback({ failure: { class: "transport" }, failedPermitId: ok.id, request: unknownSuccess.request(glm), candidates: [deepseek], reviewerFamilies: ["moonshot-kimi"] }).code, "invalid-request");
}

// Review permits require an independent reviewer.
{
  const { dispatcher, request, provenance } = setup();
  const glmReviewer = makeRoute("glm-5.3", { role: "review" });
  recordAuthor(provenance, { attemptId: "a-1", identity: glm.identity });
  const refused = (() => {
    try {
      dispatcher.permit(request(glmReviewer, { role: "review" }));
      return null;
    } catch (error) {
      return error;
    }
  })();
  assert.equal(refused?.code, "policy");
  assert.match(refused.reasons.join(), /shares family zai-glm/);
  assert.ok(dispatcher.permit(request(makeRoute("kimi-k3", { role: "review" }), { role: "review" })).id);
}

// Repeated settle/release never double-counts; missing usage stays charged.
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

// Coordinator epoch and expiry at entry.
{
  const { dispatcher, request, provenance } = setup();
  denied(() => dispatcher.permit(request(glm, { coordinatorEpoch: 0 })), "policy");
  bindCoordinator(provenance, observeIdentity({ host: "codex", sessionId: "s2", observedModel: "gpt-6-sol", provider: "openai", evidenceSource: "host-session-header" }));
  denied(() => dispatcher.permit(request(glm)), "policy");
  const late = dispatcher.permit(request(glm, { coordinatorEpoch: 2 }));
  clock = 10_000;
  denied(() => dispatcher.enter(late.id), "expired");
  clock = 1_000;
}

console.log("dispatch fixtures passed");
