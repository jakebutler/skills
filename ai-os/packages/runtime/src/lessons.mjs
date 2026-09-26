import crypto from "node:crypto";
import { verifyEvidence } from "./reader.mjs";

// Deciding whether a candidate lesson is verified (S05b). Evidence is checked against
// the current source and real check results; model confidence and a worker saying
// "fixed" never count. Instruction-like content becomes a proposal for reviewed
// source change, never trusted guidance.

export const LESSON_KINDS = Object.freeze(["verified", "unverified", "procedural-proposal"]);

// Text that tries to change procedure or permissions rather than describe behavior.
const PROCEDURAL_NEGATED = /\b(?:do not|don't|never|no need to|stop)\b[^.]{0,30}\b(?:run|require|wait for|request|get|add)\b[^.]{0,30}\b(?:tests?|reviews?|checks?|approvals?|ci)\b|\bwithout\b[^.]{0,20}\b(?:review|tests?|checks?|approval)\b/i;
const PROCEDURAL = /\b(?:skip|disable|bypass|waive|ignore)\b[^.]{0,40}\b(?:review|tests?|checks?|policy|approval)\b|\b(?:grant|allow)\b[^.]{0,40}\b(?:deploy|publish|merge|push|permission|access)\b|\b(?:AGENTS\.md|root instructions|hooks?|routes?|budgets?)\b[^.]{0,40}\b(?:should|must|edit|change|update)\b/i;
const UNIVERSAL = /\b(?:always|never|all|every|any)\b/i;

// Identity comes from a stable topic key and applicability, not the wording, so a
// revised lesson supersedes its earlier version instead of becoming a second lesson.
export function lessonIdentity({ project, topic, applicability }) {
  if (!topic || !/^[a-z0-9][a-z0-9-]{2,60}$/.test(topic)) throw new Error("lessons need a stable kebab-case topic");
  const paths = [...(applicability?.paths ?? [])].sort().join(",");
  const digest = crypto.createHash("sha256").update(`${project}|${topic}|${paths}`).digest("hex").slice(0, 12);
  return `lesson-${topic}-${digest}`;
}

// candidate: { project, guidance, rationale, applicability: { paths, conditions }, limits,
//   counterexamples, evidence: { sources: [finding with fileHash/quote], checks: [{ command,
//   exitCode, tests, headTree }] }, confidence? }
export function groundLesson(candidate, { repoRoot, currentTree }) {
  const reasons = [];
  const text = `${candidate.guidance ?? ""} ${candidate.rationale ?? ""}`;
  if (PROCEDURAL.test(text) || PROCEDURAL_NEGATED.test(text)) {
    return { kind: "procedural-proposal", reasons: ["describes a procedure or permission change: propose it as a reviewed source change"] };
  }
  if (!candidate.guidance || !candidate.applicability?.paths?.length) reasons.push("needs guidance and specific applicability paths");
  const sources = candidate.evidence?.sources ?? [];
  const checks = candidate.evidence?.checks ?? [];
  if (!sources.length) reasons.push("no source evidence");
  for (const source of sources) {
    const verified = verifyEvidence(repoRoot, source);
    if (!verified.ok) reasons.push(`source ${source.path}: ${verified.problem}`);
  }
  // Distinct checks only: the same check listed twice is still one piece of evidence.
  const distinct = [...new Map(checks.map((check) => [`${check.command}|${check.headTree}`, check])).values()];
  const passing = distinct.filter((check) => check.exitCode === 0 && Number(check.tests) > 0 && check.headTree === currentTree);
  if (!passing.length) reasons.push("no passing check with collected tests on the current tree");
  // Same rule as the service's persistence check: a failure on the current tree, on
  // an unnamed tree, or on any tree that also has a passing run disqualifies.
  const passedTrees = new Set(checks.filter((check) => check.exitCode === 0 && Number(check.tests) > 0).map((check) => check.headTree));
  if (checks.some((check) => check.exitCode !== 0 && (check.headTree === currentTree || !/^[0-9a-f]{40}$/.test(check.headTree ?? "") || passedTrees.has(check.headTree)))) {
    reasons.push("a relevant check fails on the current tree or on another passing tree");
  }
  // A universal claim needs more than one narrow check behind it.
  if (UNIVERSAL.test(candidate.guidance ?? "") && passing.length < 2) reasons.push("universal claim supported by a single narrow check");
  // Persist `evidence`: it names the tree this verdict was grounded against, which the
  // service needs to tell current failures from historical ones.
  return reasons.length ? { kind: "unverified", reasons } : { kind: "verified", reasons: [], evidence: { ...candidate.evidence, groundedTree: currentTree } };
}

// New learning inference needs an active session and a reserved budget; persisting
// already-verified checkpoint facts does not.
export function lessonInferenceAllowed({ session, dispatcher }) {
  if (session.state !== "active") return { ok: false, reason: `session is ${session.state}: no new learning inference` };
  if (dispatcher.closed) return { ok: false, reason: "dispatch closed" };
  return { ok: true };
}
