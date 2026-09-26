// Shared fixture: a real dispatcher with a qualified DO route, for tests that
// sit on top of dispatch (lifecycle, worker loop). No network, no live models.
import {
  accessRecord,
  ACCESS_FACTS,
  bindCoordinator,
  catalogFromListing,
  createDispatcher,
  createProvenance,
  DEFAULT_POLICY,
  observeIdentity,
  qualificationFingerprint,
  recordQualification,
  reserveReviewerFamily,
  TEST_ENVELOPE_LIMITS,
} from "../../packages/runtime/src/index.mjs";

export const QUALIFICATION = { task: "feature", risk: "medium", language: "typescript", runtime: "opencode", prompt: "packet-v1" };
const fullAccess = accessRecord(Object.fromEntries(ACCESS_FACTS.map((fact) => [fact, { value: true, evidence: `fixture:${fact}` }])));

export function makeRoute(modelId, { role = "implement", host = "opencode", purpose = "participant" } = {}) {
  const [entry] = catalogFromListing({ data: [{ id: modelId }] });
  const fingerprint = qualificationFingerprint({ ...QUALIFICATION, role, modelId });
  return {
    id: `do:${modelId}`,
    host,
    provider: "digitalocean",
    purpose,
    model: modelId,
    identity: observeIdentity({ host, provider: "digitalocean", observedModel: modelId, evidenceSource: "provider-response" }),
    access: fullAccess,
    catalogEntry: recordQualification(entry, { fingerprint, level: "qualified-for-lab", evidence: { kind: "live", ref: `fixture-${modelId}` }, authorization: { envelopeId: "fixture-env", maxCalls: 10, maxCredits: 1 } }),
  };
}

export function dispatchFixture({ clock = { now: 1_000 }, limits = TEST_ENVELOPE_LIMITS } = {}) {
  const fence = { generation: 1 };
  const provenance = createProvenance("task-1");
  bindCoordinator(provenance, observeIdentity({ host: "codex", sessionId: "s1", observedModel: "gpt-6-sol", provider: "openai", evidenceSource: "host-session-header" }));
  reserveReviewerFamily(provenance, ["moonshot-kimi", "deepseek"], { plannedWriterFamilies: ["zai-glm"] });
  const dispatcher = createDispatcher({
    policy: { ...DEFAULT_POLICY },
    provenance,
    envelope: { id: "fixture-env", funding: "downstream-do", expiresAt: 1_000_000, limits, cashFallback: false },
    now: () => clock.now,
    currentGeneration: () => fence.generation,
  });
  const request = (route, extra = {}) => ({ taskId: "task-1", taskGeneration: fence.generation, coordinatorEpoch: 1, role: "implement", route, qualification: QUALIFICATION, estimate: { tokens: 1_000, credits: 0.5 }, ...extra });
  return { provenance, dispatcher, request, clock, fence };
}
