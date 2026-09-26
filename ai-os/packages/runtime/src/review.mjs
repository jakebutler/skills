import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { observeIdentity } from "./families.mjs";
import { checkDelegatedRoute, relevantFamilies, reviewEligibility } from "./policy.mjs";
import { resolveScope } from "./reader.mjs";

// Required outside-family review of one frozen candidate.
export const REVIEW_STATUSES = Object.freeze(["no-findings", "findings", "incomplete", "failed", "timeout", "ineligible"]);
export const SEVERITIES = Object.freeze(["P0", "P1", "P2", "P3"]);
export const REVIEW_PROMPT_VERSION = "review-v1";

const sha256 = (value) => crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

// A candidate is the exact base commit + head tree + the policy, guidance and
// acceptance checks it is judged against. Any change is a new candidate.
export function freezeCandidate({ repoRoot, base, head = "HEAD", policy, guidance = [], acceptance = [] }) {
  const baseCommit = git(repoRoot, "rev-parse", `${base}^{commit}`).trim();
  const headCommit = git(repoRoot, "rev-parse", `${head}^{commit}`).trim();
  const headTree = git(repoRoot, "rev-parse", `${headCommit}^{tree}`).trim();
  const patch = git(repoRoot, "diff", "--no-color", "--no-ext-diff", `${baseCommit}..${headCommit}`);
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
    checks: checks.map(({ command, exitCode, outputExcerpt = "" }) => ({ command, exitCode, outputExcerpt: String(outputExcerpt).slice(0, 4_000) })),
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

function reviewMessages(packet, expansions) {
  const checks = packet.checks.map((check) => `$ ${check.command}\nexit ${check.exitCode}\n${check.outputExcerpt}`).join("\n\n");
  const expanded = expansions
    .map((entry) => `<file path="${entry.path}">\n${entry.lines.map((text, index) => `${index + 1}: ${text}`).join("\n")}\n</file>`)
    .join("\n");
  return [
    {
      role: "system",
      content:
        "You are an independent code reviewer. Review the frozen candidate for correctness defects with concrete failure scenarios. Findings need severity, path, line, the failure and the evidence. Adjacent callers, tests or config may be requested through needsExpansion (only if not already provided). Echo the candidate id. Reply with JSON matching the schema. An empty reply is not a pass.",
    },
    {
      role: "user",
      content: [
        `Candidate: ${packet.candidateId}`,
        `Acceptance: ${JSON.stringify(packet.acceptance)}`,
        `Contracts: ${JSON.stringify(packet.contracts)}`,
        `Expansion budget: ${packet.expansionBudgetFiles} files`,
        `Checks:\n${checks || "(none run)"}`,
        `Diff:\n${packet.patch}`,
        expanded ? `Expanded sources:\n${expanded}` : "",
      ].join("\n\n"),
    },
  ];
}

function parseReview(content) {
  let parsed;
  try {
    parsed = JSON.parse(content ?? "");
  } catch {
    return { ok: false, problem: "malformed review output" };
  }
  if (!parsed || !["no-findings", "findings"].includes(parsed.verdict) || !Array.isArray(parsed.findings)) {
    return { ok: false, problem: "review output lacks a verdict and findings list" };
  }
  if (parsed.verdict === "findings" && parsed.findings.length === 0) return { ok: false, problem: "findings verdict without findings" };
  if (parsed.verdict === "no-findings" && parsed.findings.length > 0) return { ok: false, problem: "no-findings verdict with findings" };
  for (const finding of parsed.findings) {
    if (!SEVERITIES.includes(finding?.severity) || !finding.path || !finding.failure) return { ok: false, problem: "finding lacks severity, path or failure" };
  }
  return { ok: true, parsed };
}

function receiptCore(result) {
  const { receipt, ...core } = result;
  return core;
}

export function sealReceipt(result) {
  return { ...result, receipt: { candidateId: result.candidateId, resultHash: sha256(receiptCore(result)) } };
}

export function verifyReceipt(result) {
  return Boolean(result?.receipt) && result.receipt.candidateId === result.candidateId && result.receipt.resultHash === sha256(receiptCore(result));
}

// route = { host, provider, purpose, model, identity (expected, from catalog) }
export async function runReview({ policy, provenance, route, transport, packet, repoRoot, signal, maxExpansionRounds = 1 }) {
  const base = { candidateId: packet.candidateId, packetHash: sha256(packet), requestedModel: route.model, reviewer: null, findings: [], coverage: null, expansions: [] };
  const finish = (fields) => sealReceipt({ ...base, ...fields });
  const eligibility = reviewEligibility(provenance, route.identity, { purpose: route.purpose });
  const routeCheck = checkDelegatedRoute(policy, { role: "review", route });
  if (!eligibility.eligible || !routeCheck.ok) {
    return finish({ status: "ineligible", problems: [...(eligibility.blockers ?? []), ...(routeCheck.reasons ?? [])] });
  }

  const expansions = [];
  for (let round = 0; ; round += 1) {
    const response = await transport.chat(
      {
        model: route.model,
        messages: reviewMessages(packet, expansions),
        responseFormat: { type: "json_schema", json_schema: { name: "review_result", schema: REVIEW_SCHEMA, strict: true } },
        requestId: `review-${packet.candidateId}-${round}`,
      },
      { signal },
    );
    const observed = observeIdentity({
      host: route.host,
      provider: route.provider,
      observedModel: response.observedModel,
      evidenceSource: response.observedModel ? "provider-response" : null,
      lineage: route.lineage,
    });
    const common = { reviewer: { observedModel: observed.observedModel, families: observed.families, verified: observed.verified }, expansions: expansions.map((entry) => entry.path), usage: response.usage ?? null };
    if (response.status === "denied") return finish({ ...common, status: "ineligible", problems: [response.error.message] });
    if (response.status === "uncertain" || response.status === "cancelled") {
      return finish({ ...common, status: "timeout", problems: [response.error?.message ?? response.status] });
    }
    if (response.status !== "completed") return finish({ ...common, status: "failed", problems: [response.error?.message ?? `review ${response.status}`] });
    // The model that actually answered must itself be an eligible reviewer.
    const observedEligibility = reviewEligibility(provenance, observed, { purpose: route.purpose });
    if (!observedEligibility.eligible) {
      return finish({ ...common, status: "ineligible", problems: ["observed reviewer identity is not eligible", ...observedEligibility.blockers] });
    }
    const parsed = parseReview(response.content);
    if (!parsed.ok) return finish({ ...common, status: "incomplete", problems: [parsed.problem] });
    const review = parsed.parsed;
    if (review.candidateId !== packet.candidateId) {
      return finish({ ...common, status: "incomplete", problems: ["review answered a different candidate"] });
    }
    const requested = (review.needsExpansion ?? []).map((item) => item?.path).filter(Boolean);
    const fresh = requested.filter((file) => !expansions.some((entry) => entry.path === file));
    if (fresh.length && round < maxExpansionRounds) {
      const allowed = fresh.slice(0, Math.max(0, packet.expansionBudgetFiles - expansions.length));
      const { resolved } = resolveScope(repoRoot, allowed.map((file) => ({ path: file })));
      expansions.push(...resolved);
      if (resolved.length) continue;
    }
    const unmet = fresh.filter((file) => !expansions.some((entry) => entry.path === file));
    const status = unmet.length ? "incomplete" : review.verdict;
    return finish({
      ...common,
      status,
      findings: review.findings,
      coverage: review.coverage ?? null,
      ...(unmet.length ? { problems: [`requested expansion not satisfied: ${unmet.join(", ")}`] } : {}),
    });
  }
}

// Collapse the same failure reported by several reviewers.
export function dedupeFindings(reviews) {
  const groups = new Map();
  for (const review of reviews) {
    for (const finding of review.findings ?? []) {
      const key = `${finding.path}:${Math.floor((finding.line ?? 0) / 5)}:${String(finding.failure).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 60)}`;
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
// candidate with no unresolved P0/P1 findings. Scores are ignored by design.
export function readiness({ provenance, candidate, checks = [], reviews = [], resolvedFindings = [], scores = null }) {
  const blockers = [];
  if (!checks.length) blockers.push("no deterministic checks recorded");
  for (const check of checks) if (check.exitCode !== 0) blockers.push(`check failed: ${check.command} (exit ${check.exitCode})`);
  const relevant = relevantFamilies(provenance);
  const qualifying = reviews.filter((review) => {
    if (!verifyReceipt(review)) return false;
    if (review.candidateId !== candidate.id) return false;
    if (!["no-findings", "findings"].includes(review.status)) return false;
    if (!review.reviewer?.verified) return false;
    // Re-check against current provenance: later authorship can disqualify it.
    return review.reviewer.families.every((family) => family !== "unknown" && !relevant.has(family));
  });
  if (!qualifying.length) blockers.push("no valid outside-family review of this exact candidate");
  const open = dedupeFindings(qualifying).filter(
    (finding) => ["P0", "P1"].includes(finding.severity) && !resolvedFindings.includes(`${finding.path}:${finding.line}:${finding.title}`),
  );
  for (const finding of open) blockers.push(`unresolved ${finding.severity}: ${finding.title}`);
  return {
    ready: blockers.length === 0,
    blockers,
    qualifyingReviews: qualifying.length,
    scoresConsidered: false,
    ...(scores ? { note: "rubric/human scores are measurement and cannot override correctness or review gates" } : {}),
  };
}

export function reviewReusable(review, candidate) {
  return verifyReceipt(review) && review.candidateId === candidate.id;
}
