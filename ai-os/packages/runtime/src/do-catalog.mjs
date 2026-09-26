import crypto from "node:crypto";
import { accessRecord } from "./access.mjs";
import { resolveFamily } from "./families.mjs";

export const QUALIFICATION_LEVELS = Object.freeze(["mock-verified", "qualified-for-lab", "qualified"]);

// Turn a /v1/models listing into catalog entries. Listing is discovery only:
// account availability, weights, credit eligibility, limits and prices stay unknown.
export function catalogFromListing(listing, { observedAt = new Date().toISOString(), lineage = {} } = {}) {
  if (!Array.isArray(listing?.data)) throw new Error("model listing has no data array");
  return listing.data
    .filter((item) => typeof item?.id === "string" && item.id)
    .map((item) => {
      const resolved = resolveFamily(item.id, { lineage: lineage[item.id] });
      return {
        servingProvider: "digitalocean",
        modelId: item.id,
        listedOwner: item.owned_by ?? null,
        family: resolved.family,
        families: resolved.families,
        lineage: resolved.lineage,
        protocol: "openai-chat-completions",
        publishedWeights: { verified: false, evidence: null },
        creditEligible: null,
        account: accessRecord({ discovered: { value: true, evidence: `GET /v1/models at ${observedAt}` } }),
        limits: { contextTokens: null, outputTokens: null, reasoning: null },
        prices: null,
        qualifications: [],
        observedAt,
      };
    });
}

function digest(value) {
  return crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value ?? null)).digest("hex");
}

// Qualification is per role and per exact configuration, never per model name.
export function qualificationFingerprint({ role, task, risk, language, modelId, effort = null, runtime, prompt, tools = null, schema = null }) {
  for (const [key, value] of Object.entries({ role, task, risk, language, modelId, runtime, prompt })) {
    if (!value) throw new Error(`qualification fingerprint needs ${key}`);
  }
  return `sha256:${digest({ role, task, risk, language, modelId, effort, runtime, prompt: digest(prompt), tools: digest(tools), schema: digest(schema) })}`;
}

// `evidence.kind` is "mock" or "live". Mock evidence can only reach mock-verified.
// Live lab prequalification needs an explicit bounded authorization.
export function recordQualification(entry, { fingerprint, level, evidence, authorization = null }) {
  if (!QUALIFICATION_LEVELS.includes(level)) throw new Error(`unknown qualification level ${level}`);
  if (!evidence?.kind || !evidence?.ref) throw new Error("qualification needs evidence kind and reference");
  if (evidence.kind === "mock" && level !== "mock-verified") throw new Error("mock evidence cannot qualify a live route");
  if (evidence.kind === "live") {
    if (!authorization?.envelopeId || !Number.isFinite(authorization?.maxCalls) || !Number.isFinite(authorization?.maxCredits)) {
      throw new Error("live prequalification needs a bounded authorization envelope");
    }
    if (level === "qualified") throw new Error("broad qualification comes from a formal campaign (L03), not prequalification");
  }
  const record = { fingerprint, level, evidence, authorization, recordedAt: new Date().toISOString() };
  return { ...entry, qualifications: [...entry.qualifications, record] };
}

export function qualificationFor(entry, fingerprint, { minimumLevel = "qualified-for-lab" } = {}) {
  const floor = QUALIFICATION_LEVELS.indexOf(minimumLevel);
  if (floor === -1) throw new Error(`unknown qualification level ${minimumLevel}`);
  return entry.qualifications.find(
    (record) => record.fingerprint === fingerprint && QUALIFICATION_LEVELS.indexOf(record.level) >= floor,
  ) ?? null;
}
