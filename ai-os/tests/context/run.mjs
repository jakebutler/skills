import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assembleContext, cacheReport, contextActivationDecision, createRetrievalCache, DEFAULT_EXCLUDES, estimateTokens, indexSnapshot, VISIBILITY_LEVELS } from "../../packages/runtime/src/index.mjs";

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-context-"));
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const write = (file, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
};

try {
  write("src/slug.mjs", ["// Slug helpers.", "export function slugify(title) {", "  return title.toLowerCase().replace(/[^a-z0-9]+/g, \"-\");", "}", "", "export function uniqueSlug(title, taken) {", "  const base = slugify(title);", "  return taken.has(base) ? `${base}-2` : base;", "}", ""].join("\n"));
  write("src/articles.mjs", ["import { slugify } from \"./slug.mjs\";", "", "export function saveArticle(db, article) {", "  // Articles keep their first slug forever; renames never change it.", "  const slug = article.slug ?? slugify(article.title);", "  return db.insert({ ...article, slug });", "}", ""].join("\n"));
  const filler = Array.from({ length: 80 }, (_, index) => `  total += ${index};`);
  write("src/report.mjs", ["export function pageReport(rows) {", "  let total = 0;", ...filler, "  return { rows: rows.length, total, cursor: 'pagination' };", "}", ""].join("\n"));
  write(".env", "API_KEY=not-a-real-key\n");
  fs.writeFileSync(path.join(repo, "src/latin1.mjs"), Buffer.concat([Buffer.from("// caf"), Buffer.from([0xe9]), Buffer.from("\nexport const cafe = 1;\n")]));
  write("scripts/import.mjs", ["import { slugify } from \"../src/slug.mjs\";", "export function importRow(row) {", "  return { ...row, slug: slugify(row.title) };", "}", ""].join("\n"));
  write("scripts/alias.mjs", ["import { slugify as makeSlug } from \"../src/slug.mjs\";", "export function aliasRow(row) {", "  return makeSlug(row.title);", "}", ""].join("\n"));
  write("scripts/comment-alias.mjs", ["import { slugify as makeSlug } from \"../src/slug.mjs\";", "export function commentAliasRow(row) {", "  return makeSlug(row.title);", "}", "// import { unrelated as makeSlug } from \"../src/other.mjs\";", ""].join("\n"));
  write("scripts/block-comment-alias.mjs", ["/*", "import { unrelated as makeSlug } from \"../src/other.mjs\";", "*/", "import { slugify as makeSlug } from \"../src/slug.mjs\";", "export function blockCommentAliasRow(row) {", "  return makeSlug(row.title);", "}", ""].join("\n"));
  write("scripts/regex-alias.mjs", ["import { slugify as makeSlug } from \"../src/slug.mjs\";", "const matcher = /[/*]/;", "export function regexAliasRow(row) {", "  return matcher.test(row.title) ? makeSlug(row.title) : row.title;", "}", ""].join("\n"));
  write("scripts/division-comment-alias.mjs", ["import { slugify as makeSlug } from \"../src/slug.mjs\";", "let counter = 0;", "const value = counter++ / 2;", "/*", "import { unrelated as makeSlug } from \"../src/other.mjs\";", "*/", "export function divisionCommentAliasRow(row) {", "  return makeSlug(row.title) + value;", "}", ""].join("\n"));
  write("scripts/triple-plus-regex-alias.mjs", ["let counter = 0;", "const value = counter+++ /[/*]/.test(\"x\");", "import { slugify as makeSlug } from \"../src/slug.mjs\";", "export function triplePlusRegexAliasRow(row) {", "  return makeSlug(row.title) + value;", "}", ""].join("\n"));
  git("init", "-q");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "t");
  git("add", ".");
  git("commit", "-qm", "base");
  const tree = git("rev-parse", "HEAD^{tree}");
  const taskScope = [{ path: "src/slug.mjs" }, { path: "src/articles.mjs" }, { path: "src/report.mjs" }];
  const index = indexSnapshot({ repoRoot: repo, tree, scope: taskScope });
  const wider = indexSnapshot({ repoRoot: repo, tree, scope: [...taskScope, { path: "scripts/import.mjs" }] });
  const aliasWider = indexSnapshot({ repoRoot: repo, tree, scope: [...taskScope, { path: "scripts/alias.mjs" }] });
  const commentAliasWider = indexSnapshot({ repoRoot: repo, tree, scope: [...taskScope, { path: "scripts/comment-alias.mjs" }] });
  const blockCommentAliasWider = indexSnapshot({ repoRoot: repo, tree, scope: [...taskScope, { path: "scripts/block-comment-alias.mjs" }] });
  const regexAliasWider = indexSnapshot({ repoRoot: repo, tree, scope: [...taskScope, { path: "scripts/regex-alias.mjs" }] });
  const divisionCommentAliasWider = indexSnapshot({ repoRoot: repo, tree, scope: [...taskScope, { path: "scripts/division-comment-alias.mjs" }] });
  const triplePlusRegexAliasWider = indexSnapshot({ repoRoot: repo, tree, scope: [...taskScope, { path: "scripts/triple-plus-regex-alias.mjs" }] });
  assert.deepEqual(index.errors, []);
  assert.throws(() => indexSnapshot({ repoRoot: repo, tree: "HEAD", scope: taskScope }), /git tree id/);
  const symbols = index.chunks.map((chunk) => chunk.symbol);
  assert.deepEqual(symbols, [null, "slugify", "uniqueSlug", null, "saveArticle", "pageReport"]);
  assert.ok(index.chunks.find((chunk) => chunk.symbol === "saveArticle").references.includes("slugify"));
  assert.match(index.chunks[1].id, /^src\/slug\.mjs#L2-L5@[0-9a-f]{12}$/);
  assert.deepEqual(indexSnapshot({ repoRoot: repo, tree, scope: taskScope }).digest, index.digest, "indexing is deterministic");
  // Custom excludes add to the defaults; a scoped secret file is still never indexed.
  assert.ok(DEFAULT_EXCLUDES.length > 0);
  const withSecret = indexSnapshot({ repoRoot: repo, tree, scope: [...taskScope, { path: ".env" }], excludes: [/(^|\/)vendor\//] });
  assert.ok(withSecret.errors.some((error) => /^\.env: excluded input/.test(error)));
  assert.ok(!withSecret.chunks.some((chunk) => chunk.path === ".env"));
  // A clean file with non-UTF-8 bytes still matches its tree.
  const latin1Before = indexSnapshot({ repoRoot: repo, tree, scope: [{ path: "src/latin1.mjs" }] });
  assert.deepEqual(latin1Before.errors, []);
  // A nested authorized root still resolves paths against the repository tree.
  const nested = indexSnapshot({ repoRoot: path.join(repo, "src"), tree, scope: [{ path: "slug.mjs" }] });
  assert.deepEqual(nested.errors, []);
  assert.ok(nested.chunks.length > 0);
  // A raw non-UTF-8 byte change gets a new chunk identity after commit even though
  // both versions decode to the same replacement character.
  fs.writeFileSync(path.join(repo, "src/latin1.mjs"), Buffer.concat([Buffer.from("// caf"), Buffer.from([0xe8]), Buffer.from("\nexport const cafe = 1;\n") ]));
  git("add", "src/latin1.mjs");
  git("commit", "-qm", "change raw byte");
  const changedLatin1Tree = git("rev-parse", "HEAD^{tree}");
  const latin1After = indexSnapshot({ repoRoot: repo, tree: changedLatin1Tree, scope: [{ path: "src/latin1.mjs" }] });
  assert.deepEqual(latin1After.errors, []);
  assert.notEqual(latin1Before.chunks[0].id, latin1After.chunks[0].id);
  // Git clean filters are part of the tree check, while chunks still come from
  // the exact bytes captured from the authorized worktree.
  write(".gitattributes", "src/crlf.mjs text eol=crlf\n");
  write("src/crlf.mjs", "export const crlf = true;\n");
  git("add", ".gitattributes", "src/crlf.mjs");
  git("commit", "-qm", "add clean-filter fixture");
  git("checkout", "--", "src/crlf.mjs");
  const filteredTree = git("rev-parse", "HEAD^{tree}");
  assert.deepEqual(indexSnapshot({ repoRoot: repo, tree: filteredTree, scope: [{ path: "src/crlf.mjs" }] }).errors, []);
  assert.deepEqual(indexSnapshot({ repoRoot: path.join(repo, "src"), tree: filteredTree, scope: [{ path: "crlf.mjs" }] }).errors, []);
  // Indexing hashes the same bytes that supplied the chunks, even if a file changes
  // between scope resolution and indexing.
  const originalRead = fs.readFileSync;
  let slugReads = 0;
  fs.readFileSync = function (file, ...args) {
    if (String(file).endsWith("src/slug.mjs")) {
      slugReads += 1;
      if (slugReads === 1) return Buffer.from("export const injected = true;\n");
    }
    return originalRead.call(this, file, ...args);
  };
  try {
    const raced = indexSnapshot({ repoRoot: repo, tree, scope: [{ path: "src/slug.mjs" }] });
    assert.equal(slugReads, 1, "the indexed file is read once");
    assert.ok(raced.errors.some((error) => /worktree bytes do not match tree/.test(error)));
    assert.equal(raced.chunks.length, 0, "bytes that fail the tree check cannot produce chunks");
  } finally {
    fs.readFileSync = originalRead;
  }
  // Uncommitted worktree bytes are never labelled as the committed tree.
  fs.appendFileSync(path.join(repo, "src/report.mjs"), "// local edit\n");
  const dirty = indexSnapshot({ repoRoot: repo, tree, scope: taskScope });
  assert.ok(dirty.errors.some((error) => /src\/report\.mjs: worktree bytes do not match tree/.test(error)));
  assert.ok(!dirty.chunks.some((chunk) => chunk.path === "src/report.mjs"));
  git("checkout", "--", "src/report.mjs");

  const scopeKey = "project:lab-backend";
  const mandatory = [{ id: "review-gate", text: "Required: an outside-family review before readiness." }, { id: "checks", text: "Run the focused checks before reporting." }];
  const allowAll = () => true;
  const base = { query: "Why does renaming an article not change its slug?", index, currentTree: tree, scopeKey, mandatory, authorize: allowAll, budgetTokens: 2_000 };

  // A partly indexed scope is never ready.
  const partial = assembleContext({ ...base, index: indexSnapshot({ repoRoot: repo, tree, scope: [...taskScope, { path: "src/missing.mjs" }] }) });
  assert.equal(partial.status, "needs-expansion");
  assert.match(partial.blockers[0], /only partly indexed: 1 entry missing, excluded or stale/);
  assert.ok(!JSON.stringify(partial).includes("src/missing.mjs"), "an unauthorized path is not named");

  // Critical caller survives; mandatory guidance is always first and full.
  const ready = assembleContext({ ...base, pinned: ["slugify"] });
  assert.equal(ready.status, "ready", ready.blockers.join());
  assert.deepEqual(ready.stablePrefix.items.map((item) => item.id), ["checks", "review-gate"]);
  const reasons = Object.fromEntries(ready.taskContext.map((item) => [item.id.split("#")[0] + ":" + item.reason, item.level]));
  assert.equal(reasons["src/slug.mjs:pinned"], "full");
  assert.equal(reasons["src/articles.mjs:critical-caller"], "full", "the caller of a pinned symbol is kept whole");
  assert.ok(ready.visibility.every((entry) => VISIBILITY_LEVELS.includes(entry.level)));
  assert.equal(ready.visibility.find((entry) => entry.id.startsWith("src/report.mjs")).level, "hide", "irrelevant chunks are hidden");
  // An answerable question stays answerable: the deciding line is present.
  assert.ok(ready.taskContext.some((item) => item.text.includes("renames never change it")));

  // Compression under a tight budget keeps the answer via a short view of the relevant lines.
  const tight = assembleContext({ ...base, query: "pagination cursor", budgetTokens: 120 });
  const report = tight.taskContext.find((item) => item.id.startsWith("src/report.mjs"));
  assert.ok(["long", "short"].includes(report.level), report.level);
  assert.match(report.text, /request full/);
  assert.match(report.text, /cursor: 'pagination'|pagination cursor/);

  // A critical caller outside the task scope triggers expansion instead of silent loss.
  const needs = assembleContext({ ...base, pinned: ["slugify"], wider });
  assert.equal(needs.status, "needs-expansion");
  assert.deepEqual(needs.expansionRequests.map((request) => request.path), ["scripts/import.mjs"]);
  const granted = assembleContext({ ...base, pinned: ["slugify"], wider, expansions: ["scripts/import.mjs"] });
  assert.equal(granted.status, "ready");
  assert.ok(granted.taskContext.some((item) => item.id.startsWith("scripts/import.mjs") && item.reason === "critical-caller"));
  const aliased = assembleContext({ ...base, pinned: ["slugify"], wider: aliasWider });
  assert.equal(aliased.status, "needs-expansion");
  assert.deepEqual(aliased.expansionRequests.map((request) => request.path), ["scripts/alias.mjs"]);
  const commentAliased = assembleContext({ ...base, pinned: ["slugify"], wider: commentAliasWider });
  assert.equal(commentAliased.status, "needs-expansion");
  assert.deepEqual(commentAliased.expansionRequests.map((request) => request.path), ["scripts/comment-alias.mjs"]);
  const blockCommentAliased = assembleContext({ ...base, pinned: ["slugify"], wider: blockCommentAliasWider });
  assert.equal(blockCommentAliased.status, "needs-expansion");
  assert.deepEqual(blockCommentAliased.expansionRequests.map((request) => request.path), ["scripts/block-comment-alias.mjs"]);
  const regexAliased = assembleContext({ ...base, pinned: ["slugify"], wider: regexAliasWider });
  assert.equal(regexAliased.status, "needs-expansion");
  assert.deepEqual(regexAliased.expansionRequests.map((request) => request.path), ["scripts/regex-alias.mjs"]);
  const divisionCommentAliased = assembleContext({ ...base, pinned: ["slugify"], wider: divisionCommentAliasWider });
  assert.equal(divisionCommentAliased.status, "needs-expansion");
  assert.deepEqual(divisionCommentAliased.expansionRequests.map((request) => request.path), ["scripts/division-comment-alias.mjs"]);
  const triplePlusRegexAliased = assembleContext({ ...base, pinned: ["slugify"], wider: triplePlusRegexAliasWider });
  assert.equal(triplePlusRegexAliased.status, "needs-expansion");
  assert.deepEqual(triplePlusRegexAliased.expansionRequests.map((request) => request.path), ["scripts/triple-plus-regex-alias.mjs"]);

  // Mandatory and critical content never gets truncated to fit: decompose instead.
  const tiny = assembleContext({ ...base, pinned: ["slugify"], budgetTokens: 40 });
  assert.equal(tiny.status, "needs-decomposition");
  assert.ok(tiny.taskContext.every((item) => item.level === "full"), "nothing pinned is shortened");
  assert.ok(tiny.stablePrefix.items.length === 2, "mandatory guidance cannot be ranked away");
  assert.ok(tiny.visibility.every((entry) => entry.level === "hide"));

  // Stale source is rejected; a stale pin blocks.
  const staleTree = "f".repeat(40);
  const stale = assembleContext({ ...base, currentTree: staleTree, pinned: ["slugify"] });
  assert.equal(stale.status, "needs-expansion");
  assert.ok(stale.rejected.every((item) => /not the current tree/.test(item.reason)));
  assert.ok(stale.blockers.some((blocker) => /pinned spans unavailable/.test(blocker)));
  const changedFile = assembleContext({ ...base, currentFileHashes: Object.fromEntries(index.chunks.map((chunk) => [chunk.path, chunk.path === "src/articles.mjs" ? "0".repeat(64) : chunk.fileHash])) });
  assert.ok(changedFile.rejected.some((item) => item.id.startsWith("src/articles.mjs") && /file changed/.test(item.reason)));
  assert.equal(changedFile.status, "needs-expansion");

  // A line-scoped file is not covered merely because its path is present: wider
  // chunks outside the authorized range still need explicit expansion.
  const lineScopedIndex = indexSnapshot({ repoRoot: repo, tree, scope: [{ path: "src/slug.mjs", startLine: 2, endLine: 4 }] });
  const lineScoped = assembleContext({ ...base, index: lineScopedIndex, pinned: ["slugify"], wider });
  assert.equal(lineScoped.status, "needs-expansion");
  assert.ok(lineScoped.expansionRequests.some((request) => request.path === "src/slug.mjs"));

  // A stale wider index cannot silently certify a complete caller scan.
  const staleWider = assembleContext({ ...base, pinned: ["slugify"], wider: { ...wider, tree: "f".repeat(40) } });
  assert.equal(staleWider.status, "needs-expansion");

  // Lessons: own scope or an approved promotion only; never proposals or other trials.
  const lesson = (overrides) => ({ identity: "slug-rule", version: 1, status: "verified", current: true, scopeKey, content: { guidance: "Keep first slugs." }, ...overrides });
  const withLessons = assembleContext({
    ...base,
    lessons: [lesson({}), lesson({ identity: "other-trial", scopeKey: "project:lab-backend|trial:t2" }), lesson({ identity: "proposal", status: "procedural-proposal" }), lesson({ identity: "promoted", scopeKey: "project:frontend", promotedFrom: "project:frontend", promotionId: "p1" }), lesson({ identity: "old", current: false })],
  });
  assert.deepEqual(withLessons.taskContext.filter((item) => item.kind === "lesson").map((item) => item.id), ["lesson:slug-rule@1", "lesson:promoted@1"]);
  assert.deepEqual(withLessons.rejected.map((item) => item.reason), ["lesson belongs to another scope", "lesson is not verified", "lesson is not current"]);

  // Authorization runs before ranking: denied items are neither ranked nor named.
  const denyArticles = (item) => item.path !== "src/articles.mjs" && item.scopeKey !== "project:secret";
  const authorized = assembleContext({ ...base, pinned: ["slugify"], authorize: denyArticles, lessons: [lesson({ identity: "secret", scopeKey: "project:secret" })] });
  assert.ok(!JSON.stringify(authorized).includes("src/articles.mjs"));
  assert.ok(!JSON.stringify(authorized).includes("secret"));
  assert.equal(authorized.deniedCount, 3, "two article chunks and one lesson");
  assert.throws(() => assembleContext({ ...base, authorize: undefined }), /authorize/);

  // Independent reviewers get raw evidence, never persuasive summaries or verdicts.
  const artifacts = [
    { id: "log-1", kind: "check-log", sha256: "a".repeat(64), text: "4 passed" },
    { id: "sum-1", kind: "summary", text: "The slug logic is fine.", references: [index.chunks[1].id] },
    { id: "verdict-1", kind: "review-verdict", text: "approve" },
  ];
  const forReviewer = assembleContext({ ...base, role: "review", artifacts });
  assert.deepEqual(forReviewer.temporary.map((item) => item.id), ["log-1"]);
  assert.deepEqual(forReviewer.rejected.map((item) => item.id), ["artifact:sum-1", "artifact:verdict-1"]);
  const forWorker = assembleContext({ ...base, artifacts: [artifacts[0], artifacts[1], { id: "sum-stale", kind: "summary", text: "old", references: ["src/slug.mjs#L1-L1@000000000000"] }] });
  assert.deepEqual(forWorker.temporary.map((item) => item.id), ["log-1", "sum-1"]);
  assert.match(forWorker.rejected.find((item) => item.id === "artifact:sum-stale").reason, /stale or missing/);

  // Artifacts count against the budget; an oversized one is delivered by reference.
  const bigLog = { id: "log-big", kind: "check-log", sha256: "b".repeat(64), text: "x".repeat(40_000) };
  const budgeted = assembleContext({ ...base, artifacts: [artifacts[0], bigLog] });
  assert.equal(budgeted.temporary.find((item) => item.id === "log-1").text, "4 passed");
  const byReference = budgeted.temporary.find((item) => item.id === "log-big");
  assert.equal(byReference.text, null);
  assert.match(byReference.expand, /needs 10000 tokens; request it explicitly/);
  assert.ok(budgeted.usage.estimatedTokens <= budgeted.usage.budgetTokens);
  // Relevant source is budgeted before artifacts: a log that would crowd it out goes by reference.
  const withoutLog = assembleContext(base);
  const prefixTokens = withoutLog.stablePrefix.items.reduce((sum, item) => sum + estimateTokens(item.text), 0);
  // Fits on its own, but not together with the relevant source.
  const crowdingTokens = base.budgetTokens - prefixTokens - 5;
  assert.ok(withoutLog.usage.estimatedTokens + crowdingTokens > base.budgetTokens);
  const crowding = { id: "log-crowd", kind: "check-log", sha256: "c".repeat(64), text: "y".repeat(crowdingTokens * 4) };
  const sourceFirst = assembleContext({ ...base, artifacts: [crowding] });
  assert.ok(sourceFirst.taskContext.some((item) => item.text.includes("renames never change it")));
  assert.equal(sourceFirst.temporary[0].text, null, "the log goes by reference");

  // The stable prefix digest does not depend on the query or on fragment order.
  assert.equal(assembleContext({ ...base, query: "something else", mandatory: [...mandatory].reverse() }).stablePrefix.digest, ready.stablePrefix.digest);

  // Shared retrieval cache: raw ids only; every hit is re-authorized; a denial is a miss.
  const cache = createRetrievalCache();
  const key = { scopeKey, tree, indexDigest: index.digest, query: base.query };
  const ids = ready.taskContext.filter((item) => item.kind === "source").map((item) => item.id);
  cache.put(key, { ids });
  const resolve = (id) => index.chunks.find((chunk) => chunk.id === id) ?? null;
  assert.equal(cache.get(key, { authorize: allowAll, resolve }).length, ids.length);
  assert.equal(cache.get(key, { authorize: denyArticles, resolve }), null);
  assert.equal(cache.get({ ...key, scopeKey: "project:lab-backend|trial:t2" }, { authorize: allowAll, resolve }), null, "another scope never hits");
  assert.equal(cache.get({ ...key, tree: staleTree }, { authorize: allowAll, resolve }), null);
  assert.throws(() => cache.put(key, { kind: "summary", ids }), /not a shareable raw/);

  assert.equal(estimateTokens("abcdefghi"), 3, "a conservative chars/4 estimate, rounded up");
  assert.ok(ready.usage.estimatedTokens <= ready.usage.budgetTokens);

  // Host capabilities and cache economics are reported only as measured.
  assert.deepEqual(cacheReport({ host: "opencode", prefixDigest: ready.stablePrefix.digest, usage: { inputTokens: 900 } }), { host: "opencode", prefixDigest: ready.stablePrefix.digest, promptCaching: "unknown", separatesPrefix: false, measured: false, cachedTokens: null, inputTokens: 900, claim: "no cache measurement reported; savings unknown" });
  assert.equal(cacheReport({ host: "do-transport", capabilities: { promptCaching: "provider", separatesPrefix: true }, usage: { inputTokens: 900, cachedTokens: 600 }, prefixDigest: "d" }).claim, "600 cached input tokens reported by the provider");

  // Activation needs measured end-to-end value, not a smaller prompt.
  const arm = { caseSetDigest: "cases-v1", cases: 12, successes: 10, criticalOmissions: 1, costUsd: 1.0, latencyMs: 1000, promptTokens: 9000 };
  assert.deepEqual(contextActivationDecision({ baseline: arm, candidate: { ...arm, promptTokens: 3000 } }), { activate: false, reasons: ["no measured end-to-end gain (prompt-size reduction alone does not count)"] });
  assert.equal(contextActivationDecision({ baseline: arm, candidate: { ...arm, costUsd: 0.6 } }).activate, true);
  assert.equal(contextActivationDecision({ baseline: { ...arm, costUsd: null }, candidate: { ...arm, costUsd: 0.6 } }).activate, false);
  assert.equal(contextActivationDecision({ baseline: arm, candidate: { ...arm, successes: undefined } }).activate, false);
  assert.equal(contextActivationDecision({ baseline: arm, candidate: { ...arm, successes: 13 } }).activate, false);
  assert.match(contextActivationDecision({ baseline: arm, candidate: { ...arm, costUsd: 0.5, criticalOmissions: 2 } }).reasons.join(), /critical omissions rose/);
  assert.match(contextActivationDecision({ baseline: arm, candidate: { ...arm, costUsd: 0.5, successes: 9 } }).reasons.join(), /task success fell/);
  assert.match(contextActivationDecision({ baseline: { ...arm, cases: 4 }, candidate: { ...arm, cases: 4, costUsd: 0.5 } }).reasons.join(), /frozen cases/);
  assert.match(contextActivationDecision({ baseline: arm, candidate: { ...arm, caseSetDigest: "easier-cases", costUsd: 0.5 } }).reasons.join(), /different case sets/, "equal counts of different cases do not compare");
  console.log("context assembly fixtures passed (synthetic repo; no model calls, no live cache measurement)");
} finally {
  fs.rmSync(repo, { recursive: true, force: true });
}
