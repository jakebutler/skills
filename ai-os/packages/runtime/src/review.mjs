import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { observeIdentity } from "./families.mjs";
import { checkDelegatedRoute, relevantFamilies, reviewEligibility } from "./policy.mjs";
// Adjacent-source expansions are read from the frozen commit, never the live tree.
const EXPANSION_EXCLUDES = [/(^|\/)\.env(\.|$)/, /(^|\/)\.git(\/|$)/, /\.(?:pem|key|p12)$/, /(^|\/)evaluator-only(\/|$)/];

// Required outside-family review of one frozen candidate.
export const REVIEW_STATUSES = Object.freeze(["no-findings", "findings", "incomplete", "failed", "timeout", "ineligible"]);
export const SEVERITIES = Object.freeze(["P0", "P1", "P2", "P3"]);
export const REVIEW_PROMPT_VERSION = "review-v4";
export const CONTRACT_REVIEW_PROMPT_VERSION = "contract-review-v1";
const REVIEW_MODES = Object.freeze(["general", "contract"]);

const sha256 = (value) => crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

// A candidate is the exact base commit + head tree + the policy, guidance and
// acceptance checks it is judged against. Any change is a new candidate.
export function freezeCandidate({ repoRoot, base, head = "HEAD", policy, guidance = [], acceptance = [] }) {
  const baseCommit = git(repoRoot, "rev-parse", `${base}^{commit}`).trim();
  const headCommit = git(repoRoot, "rev-parse", `${head}^{commit}`).trim();
  const headTree = git(repoRoot, "rev-parse", `${headCommit}^{tree}`).trim();
  // --binary so a candidate with binary files can be rebuilt exactly elsewhere.
  const patch = git(repoRoot, "diff", "--binary", "--no-color", "--no-ext-diff", `${baseCommit}..${headCommit}`);
  const changedFiles = git(repoRoot, "diff", "--name-only", `${baseCommit}..${headCommit}`).split("\n").filter(Boolean);
  const identity = {
    baseCommit,
    headTree,
    policyHash: sha256(policy ?? null),
    guidanceHash: sha256(guidance),
    acceptanceHash: sha256(acceptance),
  };
  return { id: `cand-${sha256(identity).slice(0, 32)}`, ...identity, headCommit, patch, patchHash: sha256(patch), changedFiles, acceptance };
}

const FORBIDDEN_PACKET_FIELDS = ["authorSummary", "authorNarrative", "priorVerdict", "otherReviews", "selfAssessment"];

// Raw evidence only: the diff, actual check results and an expansion allowance.
export function buildReviewPacket(candidate, { checks = [], contracts = [], expansionBudgetFiles = 4, ...rest } = {}) {
  const smuggled = FORBIDDEN_PACKET_FIELDS.filter((field) => Object.hasOwn(rest, field));
  if (smuggled.length) throw new Error(`review packets carry raw evidence only; remove ${smuggled.join(", ")}`);
  for (const check of checks) {
    if (typeof check.command !== "string" || !Number.isInteger(check.exitCode)) throw new Error("checks need the actual command and exit code");
  }
  return {
    candidateId: candidate.id,
    patch: candidate.patch,
    patchHash: candidate.patchHash,
    changedFiles: candidate.changedFiles,
    acceptance: candidate.acceptance,
    headCommit: candidate.headCommit,
    headTree: candidate.headTree,
    checks: checks.map(({ command, exitCode, headTree = null, outputExcerpt = "" }) => ({ command, exitCode, headTree, outputExcerpt: String(outputExcerpt).slice(0, 4_000) })),
    contracts,
    expansionBudgetFiles,
  };
}

export const REVIEW_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["candidateId", "verdict", "findings", "coverage", "needsExpansion"],
  properties: {
    candidateId: { type: "string" },
    verdict: { enum: ["no-findings", "findings"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "title", "path", "line", "failure", "evidence"],
        properties: {
          severity: { enum: SEVERITIES },
          title: { type: "string" },
          path: { type: "string" },
          line: { type: "integer" },
          failure: { type: "string" },
          evidence: { type: "string" },
        },
      },
    },
    coverage: { type: "object", properties: { filesReviewed: { type: "array", items: { type: "string" } } } },
    needsExpansion: { type: "array", items: { type: "object", properties: { path: { type: "string" }, reason: { type: "string" } } } },
  },
});

export const CONTRACT_REVIEW_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["candidateId", "verdict", "findings", "questions", "coverage", "needsExpansion"],
  properties: {
    candidateId: { type: "string" },
    verdict: { enum: ["conformant", "defects", "needs-clarification"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "title", "path", "line", "failure", "requirement", "scenario", "expected", "observed", "evidence"],
        properties: {
          severity: { enum: SEVERITIES },
          title: { type: "string" },
          path: { type: "string" },
          line: { type: "integer" },
          failure: { type: "string" },
          requirement: { type: "string" },
          scenario: { type: "string" },
          expected: { type: "string" },
          observed: { type: "string" },
          evidence: { type: "string" },
        },
      },
    },
    questions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["requirement", "ambiguity", "decisionNeeded"],
        properties: {
          requirement: { type: "string" },
          ambiguity: { type: "string" },
          decisionNeeded: { type: "string" },
        },
      },
    },
    coverage: {
      type: "object",
      additionalProperties: false,
      required: ["filesReviewed"],
      properties: { filesReviewed: { type: "array", items: { type: "string" } } },
    },
    needsExpansion: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "reason"],
        properties: { path: { type: "string" }, reason: { type: "string" } },
      },
    },
  },
});

function reviewMessages(packet, expansions, retryProblem = null, reviewMode = "general") {
  const checks = packet.checks.map((check) => `$ ${check.command}\nexit ${check.exitCode}\n${check.outputExcerpt}`).join("\n\n");
  const expanded = expansions
    .map((entry) => `<file path="${entry.path}">\n${entry.lines.map((text, index) => `${index + 1}: ${text}`).join("\n")}\n</file>`)
    .join("\n");
  return [
    {
      role: "system",
      content:
        reviewMode === "contract"
          ? "You are an independent, bounded contract-conformance reviewer. Review only explicit written acceptance criteria and contracts in this packet; determine whether the frozen candidate violates them. Do not perform a broad style, architecture, or hypothetical-risk review. Inspect every path listed under Changed files and list each changed path verbatim in coverage.filesReviewed. A finding is allowed only for an unconditional defect in the stated environment: cite the exact requirement, identify a concrete trigger/precondition, state expected and observed behavior, and give source evidence. Severity must reflect the demonstrated impact, not speculation. Ask a question only when two plausible readings of an explicit acceptance criterion or contract would change the conformance decision, and the candidate cannot be evaluated without the owner's choice. Do not ask about unspecified behavior outside the acceptance criteria, hypothetical deployment assumptions, or optional enhancements; those do not block conformance. Never promote conditional risks to defects. Do not emit considered-and-dismissed items, self-negating findings, or non-issues. In particular, do not infer UTF-8 corruption merely from Buffer.from(string): establish that the compared inputs actually have distinct relevant bytes; ASCII base64url text is byte-preserving under this conversion. Do not infer a same-process concurrency race merely from overlapping requests: establish an interleaving point (such as an await in the critical section) or evidence of multiple processes sharing storage. These are reasoning checks, not presumptions that the candidate is correct. Findings must contain severity, title, path, line, failure, requirement, scenario, expected, observed, and evidence. Use verdict conformant only with no findings or questions; defects when findings exist; needs-clarification when questions exist without findings. A mixed result uses defects and includes both arrays. Adjacent callers, tests or config may be requested through needsExpansion only if not already provided. Echo the candidate id. Reply with JSON matching the contract-review schema. An empty reply is not a pass."
          : "You are an independent code reviewer. Review the frozen candidate for correctness defects with concrete failure scenarios. Inspect every path listed under Changed files and list every changed path verbatim in coverage.filesReviewed; never omit a changed file. If a path cannot be reviewed, request it through needsExpansion. Findings need severity, path, line, the failure and the evidence. If findings is non-empty, verdict must be findings; no-findings requires an empty findings array. Adjacent callers, tests or config may be requested through needsExpansion (only if not already provided). Echo the candidate id. Reply with JSON matching the schema. An empty reply is not a pass.",
    },
    {
      role: "user",
      content: [
        `Candidate: ${packet.candidateId}`,
        `Changed files: ${JSON.stringify(packet.changedFiles)}`,
        `Acceptance: ${JSON.stringify(packet.acceptance)}`,
        `Contracts: ${JSON.stringify(packet.contracts)}`,
        `Expansion budget: ${packet.expansionBudgetFiles} files`,
        `Checks:\n${checks || "(none run)"}`,
        `Diff:\n${packet.patch}`,
        expanded ? `Expanded sources:\n${expanded}` : "",
        retryProblem ? `Previous response was incomplete: ${retryProblem}. Correct the response and review the same frozen candidate. Preserve every valid finding${reviewMode === "contract" ? " and question" : ""} from your prior response; do not omit changed-file coverage.` : "",
      ].join("\n\n"),
    },
  ];
}

function readFrozen(repoRoot, commit, files) {
  const entries = [];
  for (const file of files) {
    if (typeof file !== "string" || !file || file.startsWith("/") || file.split("/").includes("..")) continue;
    if (EXPANSION_EXCLUDES.some((pattern) => pattern.test(file))) continue;
    let text;
    try {
      text = git(repoRoot, "show", `${commit}:${file}`);
    } catch {
      continue;
    }
    entries.push({ path: file, lines: text.split("\n") });
  }
  return entries;
}

function parseReview(content, packet, reviewMode = "general") {
  let parsed;
  try {
    parsed = JSON.parse(content ?? "");
  } catch {
    return { ok: false, problem: "malformed review output" };
  }
  // Output for another candidate is discarded entirely, findings included.
  if (parsed?.candidateId !== packet.candidateId) return { ok: false, problem: "review answered a different candidate" };
  const contractMode = reviewMode === "contract";
  const findingKeys = contractMode
    ? ["severity", "title", "path", "line", "failure", "requirement", "scenario", "expected", "observed", "evidence"]
    : ["severity", "title", "path", "line", "failure", "evidence"];
  const questionKeys = ["requirement", "ambiguity", "decisionNeeded"];
  const isText = (value) => typeof value === "string" && value.trim().length > 0;
  const selfDismisses = (finding) =>
    /\b(?:not (?:an? )?(?:unconditional |contractual )?(?:defect|bug|violation|finding)|no (?:concrete |actual |reproducible )?(?:failure|defect|issue|bug|problem|violation)|non[- ]?issue|does not violate (?:the )?(?:contract|acceptance criteria)|not actionable|not a genuine issue|not a problem|(?:skip|ignore) (?:this|it|the finding|the item)|(?:is|looks?) fine|is acceptable)\b/i
      .test([finding.title, finding.failure, finding.requirement, finding.scenario, finding.expected, finding.observed, finding.evidence].filter(Boolean).join(" "));
  const hasActionableDecision = (value) => {
    if (!isText(value)) return false;
    const normalized = value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    return !["none", "no decision", "no decision needed", "not applicable", "n a", "na"].includes(normalized);
  };
  const isValidFinding = (finding) =>
    finding &&
    typeof finding === "object" &&
    !Array.isArray(finding) &&
    Object.keys(finding).length === findingKeys.length &&
    findingKeys.every((key) => Object.hasOwn(finding, key)) &&
    SEVERITIES.includes(finding.severity) &&
    typeof finding.title === "string" && finding.title.length > 0 &&
    typeof finding.path === "string" && finding.path.length > 0 &&
    Number.isInteger(finding.line) &&
    typeof finding.failure === "string" && finding.failure.length > 0 &&
    typeof finding.evidence === "string" &&
    (!contractMode || ([finding.requirement, finding.scenario, finding.expected, finding.observed].every(isText) && !selfDismisses(finding)));
  const isValidQuestion = (question) =>
    question &&
    typeof question === "object" &&
    !Array.isArray(question) &&
    Object.keys(question).length === questionKeys.length &&
    questionKeys.every((key) => Object.hasOwn(question, key) && isText(question[key])) &&
    hasActionableDecision(question.decisionNeeded);
  const validFindings = Array.isArray(parsed?.findings)
    ? parsed.findings.filter(isValidFinding)
    : [];
  const validQuestions = contractMode && Array.isArray(parsed?.questions) ? parsed.questions.filter(isValidQuestion) : [];
  const partial = Array.isArray(parsed?.findings) ? { ...parsed, findings: validFindings, ...(contractMode ? { questions: validQuestions } : {}) } : undefined;
  if (!parsed || !Array.isArray(parsed.findings) || (contractMode ? !Array.isArray(parsed.questions) : !["no-findings", "findings"].includes(parsed.verdict))) {
    return { ok: false, problem: "review output lacks a verdict and findings list", ...(partial ? { partial } : {}) };
  }
  if (validFindings.length !== parsed.findings.length) {
    return { ok: false, problem: contractMode ? "contract finding lacks proof fields or self-disqualifies as a defect" : "finding lacks severity, title, path or failure", partial };
  }
  if (contractMode && validQuestions.length !== parsed.questions.length) return { ok: false, problem: "contract question lacks an actionable decision", partial };
  if (contractMode) {
    const expectedVerdict = validFindings.length ? "defects" : validQuestions.length ? "needs-clarification" : "conformant";
    if (parsed.verdict !== expectedVerdict) return { ok: false, problem: `contract review verdict must be ${expectedVerdict} for its findings and questions`, partial };
  } else {
    if (parsed.verdict === "findings" && parsed.findings.length === 0) return { ok: false, problem: "findings verdict without findings", partial };
    if (parsed.verdict === "no-findings" && parsed.findings.length > 0) return { ok: false, problem: "no-findings verdict with findings", partial };
  }
  // A review must show it covered every changed file; an empty verdict is not evidence.
  const reviewed = Array.isArray(parsed.coverage?.filesReviewed) ? parsed.coverage.filesReviewed : [];
  const missing = packet.changedFiles.filter((file) => !reviewed.includes(file));
  if (missing.length) return { ok: false, problem: `coverage omits changed files: ${missing.join(", ")}`, missingCoverage: missing, partial: parsed };
  return { ok: true, parsed };
}

function receiptCore(result) {
  const { receipt, ...core } = result;
  return core;
}

function mergeReviewFindings(...groups) {
  const merged = new Map();
  for (const finding of groups.flat()) {
    const id = findingId(finding);
    const existing = merged.get(id);
    if (!existing || SEVERITIES.indexOf(finding.severity) < SEVERITIES.indexOf(existing.severity)) merged.set(id, finding);
  }
  return [...merged.values()];
}

export function sealReceipt(result) {
  return { ...result, receipt: { candidateId: result.candidateId, resultHash: sha256(receiptCore(result)) } };
}

export function verifyReceipt(result) {
  return Boolean(result?.receipt) && result.receipt.candidateId === result.candidateId && result.receipt.resultHash === sha256(receiptCore(result));
}

// route = { host, provider, purpose, model, identity (expected, from catalog) }
export async function runReview({ policy, provenance, route, transport, candidate, packet, repoRoot, signal, maxExpansionRounds = 1, maxIncompleteRetries = 1, reviewMode = "general" }) {
  const base = {
    candidateId: packet.candidateId,
    reviewMode,
    reviewPromptVersion: reviewMode === "contract" ? CONTRACT_REVIEW_PROMPT_VERSION : REVIEW_PROMPT_VERSION,
    headTree: packet.headTree ?? null,
    patchHash: packet.patchHash,
    packetHash: sha256(packet),
    requestedModel: route.model,
    reviewer: null,
    findings: [],
    questions: [],
    coverage: null,
    expansions: [],
  };
  const finish = (fields) => sealReceipt({ ...base, ...fields });
  if (!REVIEW_MODES.includes(reviewMode)) return finish({ status: "failed", problems: [`unsupported review mode: ${reviewMode}`] });
  // Every packet field that shapes the review must equal the frozen candidate.
  const bound =
    candidate &&
    packet.candidateId === candidate.id &&
    packet.patch === candidate.patch &&
    packet.patchHash === candidate.patchHash &&
    sha256(packet.patch ?? "") === candidate.patchHash &&
    packet.headCommit === candidate.headCommit &&
    packet.headTree === candidate.headTree &&
    JSON.stringify(packet.changedFiles) === JSON.stringify(candidate.changedFiles) &&
    JSON.stringify(packet.acceptance) === JSON.stringify(candidate.acceptance);
  if (!bound) return finish({ status: "failed", problems: ["packet does not match its frozen candidate identity"] });
  const eligibility = reviewEligibility(provenance, route.identity, { purpose: route.purpose });
  const routeCheck = checkDelegatedRoute(policy, { role: "review", route });
  if (!eligibility.eligible || !routeCheck.ok) {
    return finish({ status: "ineligible", problems: [...(eligibility.blockers ?? []), ...(routeCheck.reasons ?? [])] });
  }

  const expansions = [];
  const incompleteRetryLimit = Number.isInteger(maxIncompleteRetries) && maxIncompleteRetries >= 0 ? Math.min(maxIncompleteRetries, 1) : 0;
  let incompleteRetries = 0;
  let expansionRounds = 0;
  let requestNumber = 0;
  let retryProblem = null;
  let priorFindings = [];
  let priorQuestions = [];
  const responseUsages = [];
  const accumulatedEvidence = (findings = [], questions = []) => ({
    findings: mergeReviewFindings(priorFindings, findings),
    questions: mergeReviewQuestions(priorQuestions, questions),
  });
  for (;;) {
    const response = await transport.chat(
      {
        model: route.model,
        messages: reviewMessages(packet, expansions, retryProblem, reviewMode),
        maxCompletionTokens: 4_000,
        responseFormat: { type: "json_schema", json_schema: { name: reviewMode === "contract" ? "contract_review_result" : "review_result", schema: reviewMode === "contract" ? CONTRACT_REVIEW_SCHEMA : REVIEW_SCHEMA, strict: true } },
        requestId: `review-${packet.candidateId}-${requestNumber++}`,
      },
      { signal },
    );
    // Weight evidence belongs to a model: carry it only if the expected model answered.
    const sameModel = response.observedModel && response.observedModel === route.identity.observedModel;
    const observed = observeIdentity({
      host: route.host,
      provider: route.provider,
      observedModel: response.observedModel,
      evidenceSource: response.observedModel ? "provider-response" : null,
      lineage: route.lineage,
      openWeights: sameModel ? route.identity.openWeights : null,
    });
    responseUsages.push(response.usage ?? null);
    const combinedUsage = Object.fromEntries(["promptTokens", "completionTokens", "totalTokens", "cachedTokens", "reasoningTokens"].map((key) => {
      const values = responseUsages.map((usage) => usage?.[key]);
      return [key, values.length && values.every(Number.isFinite) ? values.reduce((sum, value) => sum + value, 0) : null];
    }));
    const common = { reviewer: { observedModel: observed.observedModel, families: observed.families, verified: observed.verified }, expansions: expansions.map((entry) => entry.path), usage: combinedUsage };
    if (response.status === "denied") return finish({ ...common, ...accumulatedEvidence(), status: "ineligible", problems: [response.error.message] });
    if (response.status === "uncertain" || response.status === "cancelled") {
      return finish({ ...common, ...accumulatedEvidence(), status: "timeout", problems: [response.error?.message ?? response.status] });
    }
    if (response.status !== "completed") return finish({ ...common, ...accumulatedEvidence(), status: "failed", problems: [response.error?.message ?? `review ${response.status}`] });
    // The model that actually answered must itself be an eligible, in-profile reviewer.
    const observedEligibility = reviewEligibility(provenance, observed, { purpose: route.purpose });
    const observedRoute = checkDelegatedRoute(policy, { role: "review", route: { ...route, identity: observed } });
    if (!observedEligibility.eligible || !observedRoute.ok) {
      return finish({
        ...common,
        ...accumulatedEvidence(),
        status: "ineligible",
        problems: ["observed reviewer identity is not eligible", ...(observedEligibility.blockers ?? []), ...(observedRoute.reasons ?? [])],
      });
    }
    const parsed = parseReview(response.content, packet, reviewMode);
    if (!parsed.ok) {
      if (incompleteRetries < incompleteRetryLimit) {
        incompleteRetries += 1;
        retryProblem = parsed.problem;
        priorFindings.push(...(parsed.partial?.findings ?? []));
        priorQuestions.push(...(parsed.partial?.questions ?? []));
        continue;
      }
      // Keep any defects it did report; incomplete coverage does not erase them.
      return finish({ ...common, ...accumulatedEvidence(parsed.partial?.findings ?? [], parsed.partial?.questions ?? []), status: "incomplete", problems: [parsed.problem] });
    }
    const review = parsed.parsed;
    const { findings: allFindings, questions: allQuestions } = accumulatedEvidence(review.findings, review.questions ?? []);
    retryProblem = null;
    const requested = (review.needsExpansion ?? []).map((item) => item?.path).filter(Boolean);
    const fresh = requested.filter((file) => !expansions.some((entry) => entry.path === file));
    if (fresh.length && expansionRounds < maxExpansionRounds) {
      expansionRounds += 1;
      const allowed = fresh.slice(0, Math.max(0, packet.expansionBudgetFiles - expansions.length));
      const resolved = readFrozen(repoRoot, packet.headCommit, allowed);
      expansions.push(...resolved);
      if (resolved.length) {
        // Expansion adds evidence; it does not implicitly resolve earlier findings
        // or contract questions. Carry both forward until an explicit resolution.
        priorFindings = allFindings;
        priorQuestions = allQuestions;
        continue;
      }
    }
    const unmet = fresh.filter((file) => !expansions.some((entry) => entry.path === file));
    const status = unmet.length || (reviewMode === "contract" && allQuestions.length)
      ? "incomplete"
      : reviewMode === "contract"
        ? (review.verdict === "defects" ? "findings" : "no-findings")
        : review.verdict;
    return finish({
      ...common,
      status: status === "incomplete" ? status : allFindings.length ? "findings" : status,
      findings: allFindings,
      questions: allQuestions,
      coverage: review.coverage ?? null,
      ...(unmet.length ? { problems: [`requested expansion not satisfied: ${unmet.join(", ")}`] } : {}),
    });
  }
}

function mergeReviewQuestions(...groups) {
  const merged = new Map();
  for (const question of groups.flat()) {
    const key = sha256({ requirement: question.requirement, ambiguity: question.ambiguity, decisionNeeded: question.decisionNeeded });
    merged.set(key, question);
  }
  return [...merged.values()];
}

// Exact identity: distinct defects are never merged, so resolving one cannot hide another.
export function findingId(finding) {
  const failure = crypto.createHash("sha256").update(String(finding.failure ?? "").trim().toLowerCase()).digest("hex").slice(0, 12);
  return `${finding.path}:${finding.line}:${String(finding.title).trim().toLowerCase()}:${failure}`;
}

// Collapse the same failure reported by several reviewers.
export function dedupeFindings(reviews) {
  const groups = new Map();
  for (const review of reviews) {
    for (const finding of review.findings ?? []) {
      const key = findingId(finding);
      const group = groups.get(key);
      if (group) {
        group.reportedBy.push(review.reviewer?.observedModel ?? null);
        if (SEVERITIES.indexOf(finding.severity) < SEVERITIES.indexOf(group.severity)) group.severity = finding.severity;
      } else {
        groups.set(key, { ...finding, reportedBy: [review.reviewer?.observedModel ?? null] });
      }
    }
  }
  return [...groups.values()];
}

// Readiness needs passing checks and at least one valid, eligible review of THIS
// candidate with no unresolved P0/P1 findings or contract questions. Scores are ignored.
export function readiness({ provenance, candidate, checks = [], reviews = [], resolvedFindings = [], scores = null }) {
  const blockers = [];
  if (!checks.length) blockers.push("no deterministic checks recorded");
  for (const check of checks) {
    if (check.headTree !== candidate.headTree) blockers.push(`check ${check.command} did not run on this candidate tree`);
    else if (check.exitCode !== 0) blockers.push(`check failed: ${check.command} (exit ${check.exitCode})`);
  }
  const relevant = relevantFamilies(provenance);
  const forCandidate = reviews.filter(
    (review) => verifyReceipt(review) && review.candidateId === candidate.id && review.headTree === candidate.headTree && review.patchHash === candidate.patchHash,
  );
  const qualifying = forCandidate.filter((review) => {
    if (!["no-findings", "findings"].includes(review.status)) return false;
    if (!review.reviewer?.verified) return false;
    // Re-check against current provenance: later authorship can disqualify it.
    return review.reviewer.families.every((family) => family !== "unknown" && !relevant.has(family));
  });
  if (!qualifying.length) blockers.push("no valid outside-family review of this exact candidate");
  // Blocking findings and questions from any receipt-valid review of this candidate
  // stay open until resolved, including those from incomplete/disqualified reviews.
  const open = dedupeFindings(forCandidate).filter(
    (finding) => ["P0", "P1"].includes(finding.severity) && !resolvedFindings.includes(findingId(finding)),
  );
  for (const finding of open) blockers.push(`unresolved ${finding.severity}: ${finding.title}`);
  const openQuestions = mergeReviewQuestions(
    forCandidate.filter((review) => review.reviewMode === "contract").flatMap((review) => review.questions ?? []),
  );
  for (const question of openQuestions) blockers.push(`unresolved contract question: ${question.decisionNeeded}`);
  return {
    ready: blockers.length === 0,
    blockers,
    qualifyingReviews: qualifying.length,
    scoresConsidered: false,
    ...(scores ? { note: "rubric/human scores are measurement and cannot override correctness or review gates" } : {}),
  };
}

export function reviewReusable(review, candidate, { reviewMode = "general" } = {}) {
  return verifyReceipt(review) && review.candidateId === candidate.id && (review.reviewMode ?? "general") === reviewMode;
}
