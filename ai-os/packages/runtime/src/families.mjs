// Model-family resolution. A family is the organization whose weights a model
// uses. Endpoint, variant, effort and session differences never change the family.
// Unknown or derived lineage is handled conservatively: it cannot prove independence.

export const UNKNOWN_FAMILY = "unknown";

// Prefix rules over provider-normalized model ids. Ordered; first match wins.
// These classify publishers, they do not assert that any model is available.
export const FAMILY_RULES = Object.freeze([
  { family: "openai", pattern: /^(?:openai[/:])?(?:gpt-|o\d|codex|chatgpt)/i },
  { family: "anthropic", pattern: /^(?:anthropic[/:])?(?:claude|opus|sonnet|haiku|fable)/i },
  { family: "zai-glm", pattern: /^(?:z-?ai[/:]|zhipu[/:])?glm-/i },
  { family: "deepseek", pattern: /^(?:deepseek(?:-ai)?[/:])?deepseek/i },
  { family: "moonshot-kimi", pattern: /^(?:moonshot(?:ai)?[/:])?kimi/i },
  { family: "alibaba-qwen", pattern: /^(?:alibaba[/:]|qwen[/:])?qwen/i },
  { family: "meta-llama", pattern: /^(?:meta(?:-llama)?[/:])?llama/i },
  { family: "mistral", pattern: /^(?:mistral(?:ai)?[/:])?(?:mistral|mixtral|codestral|devstral)/i },
  { family: "google-gemma", pattern: /^(?:google[/:])?gemma/i },
  { family: "google-gemini", pattern: /^(?:google[/:])?gemini/i },
]);

function stripProvider(modelId) {
  // "digitalocean/glm-5" -> "glm-5"; keep publisher prefixes that rules understand.
  const parts = String(modelId).split("/");
  return parts.length > 1 && /^(?:digitalocean|do|openrouter|opencode)$/i.test(parts[0])
    ? parts.slice(1).join("/")
    : String(modelId);
}

// `lineage` may declare derivation, e.g. a distilled model: { derivedFrom: ["deepseek"] }.
// A derived model counts as every family in its lineage for independence purposes.
export function resolveFamily(modelId, { lineage } = {}) {
  if (!modelId) return { family: UNKNOWN_FAMILY, families: [UNKNOWN_FAMILY], lineage: "unknown" };
  const normalized = stripProvider(modelId);
  const rule = FAMILY_RULES.find((candidate) => candidate.pattern.test(normalized));
  const family = rule ? rule.family : UNKNOWN_FAMILY;
  const derived = [...new Set(lineage?.derivedFrom ?? [])];
  if (derived.length > 0) {
    return { family, families: [...new Set([family, ...derived])], lineage: "derived" };
  }
  return { family, families: [family], lineage: family === UNKNOWN_FAMILY ? "unknown" : "known" };
}

// Identity provenance that can support a family claim. Model self-description is never proof.
// An explicit owner attestation is retained distinctly from machine-observed evidence.
export const IDENTITY_EVIDENCE_SOURCES = Object.freeze([
  "host-session-header", // e.g. codex exec/review prints model, provider and session id
  "provider-response", // the provider's response metadata names the served model
  "host-event-stream", // structured host events carrying the model id
  "owner-attested-chat", // the owner explicitly identifies the active coordinator in this conversation
]);

export function observeIdentity({
  host,
  hostVersion = null,
  sessionId = null,
  requestedModel = null,
  observedModel = null,
  provider = null,
  evidenceSource = null,
  lineage,
  openWeights = null,
}) {
  // Verified only when the evidence ties the model to a concrete host and provider.
  const verified =
    Boolean(observedModel) && Boolean(host) && Boolean(provider) && IDENTITY_EVIDENCE_SOURCES.includes(evidenceSource);
  const resolved = verified
    ? resolveFamily(observedModel, { lineage })
    : { family: UNKNOWN_FAMILY, families: [UNKNOWN_FAMILY], lineage: "unknown" };
  return {
    host,
    hostVersion,
    sessionId,
    requestedModel,
    observedModel,
    provider,
    evidenceSource,
    verified,
    family: resolved.family,
    families: resolved.families,
    lineage: resolved.lineage,
    // { verified: boolean, evidence: string } — published weights, needed by strict profiles.
    openWeights: openWeights?.verified === true && openWeights.evidence ? openWeights : { verified: false, evidence: null },
    ...(verified
      ? {}
      : {
          unverifiedReason:
            evidenceSource === "self-report"
              ? "model self-description is not identity evidence"
              : !host || !provider
                ? "identity evidence lacks host or provider origin"
                : "no accepted identity evidence",
        }),
  };
}
