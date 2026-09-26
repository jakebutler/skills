import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bindCoordinator,
  buildReviewPacket,
  createDoTransport,
  createProvenance,
  dedupeFindings,
  findingId,
  DEFAULT_POLICY,
  freezeCandidate,
  observeIdentity,
  readiness,
  recordAuthor,
  reserveReviewerFamily,
  REVIEW_PROMPT_VERSION,
  REVIEW_SCHEMA,
  REVIEW_STATUSES,
  reviewReusable,
  runReview,
  sealReceipt,
  SEVERITIES,
  verifyReceipt,
} from "../../packages/runtime/src/index.mjs";
import { startFakeDoServer } from "../fixtures/fake-do-server.mjs";

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-review-"));
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
git("init", "-q", "-b", "main");
git("config", "user.email", "fixture@example.invalid");
git("config", "user.name", "fixture");
fs.mkdirSync(path.join(repo, "src"));
fs.writeFileSync(path.join(repo, "src/contract.ts"), "// amount must be a non-negative integer number of cents\nexport function charge(cents: number) { return cents; }\n");
fs.writeFileSync(path.join(repo, "src/api.ts"), "import { charge } from './contract';\nexport const refund = (c: number) => charge(c);\n");
git("add", ".");
git("commit", "-qm", "base");
const base = git("rev-parse", "HEAD");
fs.writeFileSync(path.join(repo, "src/api.ts"), "import { charge } from './contract';\nexport const refund = (c: number) => charge(-c);\n");
git("commit", "-qam", "candidate");

const reply = (model, payload) => ({
  json: { model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: typeof payload === "string" ? payload : JSON.stringify(payload) } }], usage: { prompt_tokens: 500, completion_tokens: 50, total_tokens: 550 } },
});
const candidateOf = (body) => /Candidate: (\S+)/.exec(body.messages[1].content)[1];
const clean = (body) => ({ candidateId: candidateOf(body), verdict: "no-findings", findings: [], coverage: { filesReviewed: ["src/api.ts"] }, needsExpansion: [] });
const p1 = { severity: "P1", title: "refund charges negative cents", path: "src/api.ts", line: 2, failure: "charge receives a negative amount", evidence: "charge(-c)" };
const server = await startFakeDoServer({
  scenarios: {
    "rv-clean": (body) => reply("kimi-k3", clean(body)),
    "rv-p1": (body) => reply("kimi-k3", { ...clean(body), verdict: "findings", findings: [p1] }),
    "rv-p1-dup": (body) => reply("kimi-k3-0905", { ...clean(body), verdict: "findings", findings: [{ ...p1, severity: "P0" }] }),
    "rv-p1-nearby": (body) => reply("kimi-k3", { ...clean(body), verdict: "findings", findings: [{ ...p1, line: 3, title: "second defect" }] }),
    "rv-p1-incomplete": (body) => reply("kimi-k3", { ...clean(body), verdict: "findings", findings: [p1], coverage: { filesReviewed: [] } }),
    "rv-nocoverage": (body) => reply("kimi-k3", { candidateId: candidateOf(body), verdict: "no-findings", findings: [], coverage: {}, needsExpansion: [] }),
    "rv-claude": (body) => reply("claude-haiku-5", clean(body)),
    "rv-wrong-p1": (body) => reply("kimi-k3", { candidateId: "cand-other", verdict: "findings", findings: [p1], coverage: {}, needsExpansion: [] }),
    "rv-p1-samekey": (body) => reply("kimi-k3", { ...clean(body), verdict: "findings", findings: [{ ...p1, failure: "a completely different failure mode" }] }),
    "rv-echo-expansion": (body) => {
      const content = body.messages[1].content;
      return content.includes("Expanded sources")
        ? reply("kimi-k3", { ...clean(body), coverage: { filesReviewed: ["src/api.ts", content.includes("UNCOMMITTED") ? "LIVE-TREE-LEAK" : "src/contract.ts"] } })
        : reply("kimi-k3", { ...clean(body), needsExpansion: [{ path: "src/contract.ts", reason: "callee" }, { path: ".env", reason: "sneaky" }] });
    },
    "rv-expand": (body) => {
      const expanded = body.messages[1].content.includes("Expanded sources");
      return expanded
        ? reply("kimi-k3", { ...clean(body), verdict: "findings", findings: [{ severity: "P1", title: "contract violation", path: "src/contract.ts", line: 1, failure: "refund passes negative cents to charge, which requires non-negative input", evidence: "amount must be a non-negative integer" }] })
        : reply("kimi-k3", { ...clean(body), needsExpansion: [{ path: "src/contract.ts", reason: "callee contract" }] });
    },
    "rv-expand-forever": (body) => reply("kimi-k3", { ...clean(body), needsExpansion: [{ path: `src/${body.messages[1].content.includes("Expanded") ? "api" : "contract"}.ts`, reason: "more" }] }),
    "rv-empty": () => reply("kimi-k3", ""),
    "rv-malformed": () => reply("kimi-k3", "Looks good to me."),
    "rv-hollow": (body) => reply("kimi-k3", { ...clean(body), verdict: "findings" }),
    "rv-wrong": (body) => reply("kimi-k3", { ...clean(body), candidateId: "cand-other" }),
    "rv-glm": (body) => reply("glm-5.3", clean(body)),
    "rv-mystery": (body) => reply("mystery-coder-9", clean(body)),
    "rv-hang": () => ({ hang: true }),
  },
});

try {
  const transport = createDoTransport({ baseUrl: server.baseUrl, credential: () => "dop_v1_reviewreviewreview00", allowedHosts: ["127.0.0.1"], allowLoopbackHttp: true, timeoutMs: 500, authorize: () => ({ ok: true }) });
  const policy = { ...DEFAULT_POLICY };
  const provenance = createProvenance("task-review");
  bindCoordinator(provenance, observeIdentity({ host: "codex", sessionId: "s", observedModel: "gpt-6-sol", provider: "openai", evidenceSource: "host-session-header" }));
  assert.deepEqual(reserveReviewerFamily(provenance, ["moonshot-kimi", "deepseek"], { plannedWriterFamilies: ["zai-glm"] }), { ok: true, family: "moonshot-kimi" });
  recordAuthor(provenance, { attemptId: "impl-1", identity: observeIdentity({ host: "opencode", provider: "digitalocean", observedModel: "glm-5.3", evidenceSource: "provider-response" }) });

  const acceptance = ["refund never charges negative cents"];
  const candidate = freezeCandidate({ repoRoot: repo, base, policy, guidance: ["tdd"], acceptance });
  assert.match(candidate.id, /^cand-[0-9a-f]{32}$/);
  assert.deepEqual(candidate.changedFiles, ["src/api.ts"]);
  assert.match(candidate.patch, /^diff --git/m);
  const checks = [{ command: "npm test", exitCode: 0, headTree: candidate.headTree, outputExcerpt: "3 passed" }];
  const packet = buildReviewPacket(candidate, { checks, contracts: ["src/contract.ts: non-negative cents"] });
  assert.throws(() => buildReviewPacket(candidate, { authorSummary: "trust me, it is fine" }), /raw evidence only/);
  assert.throws(() => buildReviewPacket(candidate, { checks: [{ command: "npm test" }] }), /exit code/);

  const kimi = observeIdentity({ host: "do-transport", provider: "digitalocean", observedModel: "kimi-k3", evidenceSource: "provider-response" });
  const route = (model, identity = kimi) => ({ host: "do-transport", provider: "digitalocean", purpose: "participant", model, identity });
  const review = (model, extra = {}) => runReview({ policy, provenance, route: route(model, extra.identity), transport, candidate, packet, repoRoot: repo, ...extra });
  const chatCount = () => server.requests.filter((request) => request.path === "/v1/chat/completions").length;

  // Clean review of the exact candidate, with a sealed receipt.
  const passed = await review("rv-clean");
  assert.equal(passed.status, "no-findings");
  assert.equal(passed.candidateId, candidate.id);
  assert.ok(verifyReceipt(passed));
  assert.deepEqual(passed.reviewer.families, ["moonshot-kimi"]);
  assert.equal(server.requests.at(-1).body.response_format.json_schema.schema.required.length, REVIEW_SCHEMA.required.length);
  assert.ok(!server.requests.at(-1).body.messages[1].content.includes("trust me"));
  assert.deepEqual(readiness({ provenance, candidate, checks, reviews: [passed], scores: { model: 4, human: 4 } }).ready, true);

  // The packet must carry exactly the frozen patch.
  for (const mutation of [{ patch: "" }, { changedFiles: [] }, { headCommit: base }, { acceptance: [] }, { patchHash: "0".repeat(64) }]) {
    const tampered = await runReview({ policy, provenance, route: route("rv-clean"), transport, candidate, packet: { ...packet, ...mutation }, repoRoot: repo });
    assert.equal(tampered.status, "failed", JSON.stringify(Object.keys(mutation)));
    assert.match(tampered.problems[0], /frozen candidate identity/);
  }
  assert.equal((await runReview({ policy, provenance, route: route("rv-clean"), transport, packet, repoRoot: repo })).status, "failed", "a candidate is required");

  // A substituted out-of-profile model cannot review, even if its family is outside.
  const substituted = await review("rv-claude");
  assert.equal(substituted.status, "ineligible");
  assert.match(substituted.problems.join(), /anthropic is excluded/);

  // Wrong-candidate output is discarded before any findings are retained.
  const wrongP1 = await review("rv-wrong-p1");
  assert.equal(wrongP1.findings.length, 0);
  assert.equal(readiness({ provenance, candidate, checks, reviews: [passed, wrongP1] }).ready, true);

  // Strict profile: a reviewer with verified weights passes after answering as itself.
  const weights = { verified: true, evidence: "fixture: publisher weight release" };
  const strictPolicy = { ...policy, profile: "do-open-only" };
  const kimiWeights = observeIdentity({ host: "do-transport", provider: "digitalocean", observedModel: "kimi-k3", evidenceSource: "provider-response", openWeights: weights });
  const strictReview = await runReview({ policy: strictPolicy, provenance, route: route("rv-clean", kimiWeights), transport, candidate, packet, repoRoot: repo });
  assert.equal(strictReview.status, "no-findings");
  const strictSubstitute = await runReview({ policy: strictPolicy, provenance, route: route("rv-p1-dup", kimiWeights), transport, candidate, packet, repoRoot: repo });
  assert.equal(strictSubstitute.status, "ineligible", "weights for kimi-k3 do not transfer to another served model");

  // Hollow no-findings output without coverage of the changed files is incomplete.
  assert.equal((await review("rv-nocoverage")).status, "incomplete");

  // Checks must have run on this exact tree.
  const staleChecks = readiness({ provenance, candidate, checks: [{ command: "npm test", exitCode: 0, headTree: "0".repeat(40) }], reviews: [passed] });
  assert.equal(staleChecks.ready, false);
  assert.match(staleChecks.blockers.join(), /did not run on this candidate tree/);

  // A P1 reported by an incomplete review stays blocking beside a clean review.
  const incompleteP1 = await review("rv-p1-incomplete");
  assert.equal(incompleteP1.status, "incomplete");
  assert.equal(incompleteP1.findings.length, 1);
  assert.equal(readiness({ provenance, candidate, checks, reviews: [passed, incompleteP1] }).ready, false);

  // Expansions come from the frozen commit, never the live working tree or excluded files.
  fs.appendFileSync(path.join(repo, "src/contract.ts"), "// UNCOMMITTED live-tree edit\n");
  const frozenExpansion = await review("rv-echo-expansion");
  assert.deepEqual(frozenExpansion.expansions, ["src/contract.ts"]);
  assert.ok(frozenExpansion.coverage.filesReviewed.includes("src/contract.ts"));
  assert.ok(!JSON.stringify(server.requests.at(-1).body).includes("UNCOMMITTED"));
  git("checkout", "--", "src/contract.ts");

  // Same-family and unknown reviewers cannot satisfy review, before or after dispatch.
  const before = chatCount();
  const glmExpected = await review("rv-clean", { identity: observeIdentity({ host: "do-transport", provider: "digitalocean", observedModel: "glm-5.3-flash", evidenceSource: "provider-response" }) });
  assert.equal(glmExpected.status, "ineligible");
  assert.equal(chatCount(), before, "ineligible reviewers are never dispatched");
  const observedGlm = await review("rv-glm");
  assert.equal(observedGlm.status, "ineligible");
  assert.match(observedGlm.problems.join(), /observed reviewer identity/);
  assert.equal((await review("rv-mystery")).status, "ineligible");
  assert.equal(readiness({ provenance, candidate, checks, reviews: [observedGlm] }).ready, false);

  // Empty, malformed, hollow, wrong-candidate and timed-out reviews are not passes.
  for (const [model, status] of [["rv-empty", "incomplete"], ["rv-malformed", "incomplete"], ["rv-hollow", "incomplete"], ["rv-wrong", "incomplete"], ["rv-hang", "timeout"]]) {
    const result = await review(model);
    assert.equal(result.status, status, model);
    assert.equal(readiness({ provenance, candidate, checks, reviews: [result] }).ready, false, model);
  }

  // Bounded adjacent-source expansion finds an out-of-diff contract defect.
  const expanded = await review("rv-expand");
  assert.equal(expanded.status, "findings");
  assert.deepEqual(expanded.expansions, ["src/contract.ts"]);
  assert.equal(expanded.findings[0].path, "src/contract.ts");
  const blocked = readiness({ provenance, candidate, checks, reviews: [expanded], scores: { model: 4, human: 4 } });
  assert.equal(blocked.ready, false);
  assert.match(blocked.blockers.join(), /unresolved P1: contract violation/);
  assert.equal(blocked.scoresConsidered, false, "high scores cannot override a failed review gate");
  assert.equal(readiness({ provenance, candidate, checks, reviews: [expanded], resolvedFindings: [findingId(expanded.findings[0])] }).ready, true);
  const endless = await review("rv-expand-forever");
  assert.equal(endless.status, "incomplete", "expansion is bounded; unmet requests are not a pass");

  // Findings dedupe across reviewers and keep the worst severity.
  const first = await review("rv-p1");
  const second = { ...(await review("rv-p1-dup")) };
  const merged = dedupeFindings([first, second]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].severity, "P0");
  assert.equal(merged[0].reportedBy.length, 2);
  const nearby = await review("rv-p1-nearby");
  assert.equal(dedupeFindings([first, nearby]).length, 2, "distinct nearby defects are not merged");
  const sameKey = await review("rv-p1-samekey");
  assert.equal(dedupeFindings([first, sameKey]).length, 2, "different failures at one location stay distinct");
  assert.equal(readiness({ provenance, candidate, checks, reviews: [first, sameKey], resolvedFindings: [findingId(p1)] }).ready, false);
  const partlyResolved = readiness({ provenance, candidate, checks, reviews: [first, nearby], resolvedFindings: [findingId(p1)] });
  assert.equal(partlyResolved.ready, false, "resolving one defect does not hide the other");

  // Forged, stale or wrong-candidate receipts fail readiness.
  const forged = { ...first, status: "no-findings", findings: [] };
  assert.equal(verifyReceipt(forged), false);
  assert.equal(readiness({ provenance, candidate, checks, reviews: [forged] }).ready, false);
  assert.equal(verifyReceipt(sealReceipt({ ...forged })), true, "only the sealing step produces a valid receipt");
  assert.equal(readiness({ provenance, candidate, checks: [{ command: "npm test", exitCode: 1, headTree: candidate.headTree }], reviews: [passed] }).ready, false);
  assert.match(readiness({ provenance, candidate, checks: [], reviews: [passed] }).blockers.join(), /no deterministic checks/);

  // Unchanged candidate reuses evidence; changed code or a new base is a new candidate.
  assert.equal(freezeCandidate({ repoRoot: repo, base, policy, guidance: ["tdd"], acceptance }).id, candidate.id);
  assert.equal(reviewReusable(passed, candidate), true);
  fs.appendFileSync(path.join(repo, "src/api.ts"), "// fix\n");
  git("commit", "-qam", "repair");
  const repaired = freezeCandidate({ repoRoot: repo, base, policy, guidance: ["tdd"], acceptance });
  assert.notEqual(repaired.id, candidate.id);
  assert.equal(reviewReusable(passed, repaired), false);
  assert.equal(readiness({ provenance, candidate: repaired, checks: [{ ...checks[0], headTree: repaired.headTree }], reviews: [passed] }).ready, false);
  assert.notEqual(freezeCandidate({ repoRoot: repo, base, policy: { ...policy, profile: "do-open-only" }, guidance: ["tdd"], acceptance }).id, repaired.id);

  // A reviewer family that later authors code loses its prior review.
  recordAuthor(provenance, { attemptId: "fix-by-reviewer", identity: kimi, role: "review" });
  assert.equal(readiness({ provenance, candidate, checks, reviews: [passed] }).ready, false);

  assert.deepEqual([...SEVERITIES], ["P0", "P1", "P2", "P3"]);
  assert.ok(REVIEW_STATUSES.includes("timeout"));
  assert.equal(REVIEW_PROMPT_VERSION, "review-v1");
} finally {
  await server.close();
  fs.rmSync(repo, { recursive: true, force: true });
}

console.log("review fixtures passed");
