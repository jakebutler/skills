import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createDoTransport,
  createReader,
  exactSearch,
  READ_STATUSES,
  READER_PROMPT_VERSION,
  READER_SCHEMA_VERSION,
  READING_SCHEMA,
  resolveScope,
  summaryCacheKey,
  validateFinding,
  verifyEvidence,
} from "../../packages/runtime/src/index.mjs";
import { startFakeDoServer } from "../fixtures/fake-do-server.mjs";

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-reader-"));
fs.mkdirSync(path.join(repo, "src"));
fs.writeFileSync(path.join(repo, "src/auth.ts"), ["export function login(user: string) {", "  if (!user) throw new Error('missing user');", "  return createSession(user);", "}"].join("\n"));
fs.writeFileSync(path.join(repo, "src/session.ts"), ["export function createSession(user: string) {", "  return { user, expires: Date.now() + 3600_000 };", "}"].join("\n"));
fs.writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-reader-outside-"));
fs.writeFileSync(path.join(outside, "x.ts"), "x\n");
fs.symlinkSync(path.join(outside, "x.ts"), path.join(repo, "src/link.ts"));

const findingsReply = (findings, complete = true) => () => ({
  json: { model: "glm-5.3", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ findings, complete, notFound: [], uncertainty: "" }) } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
});
const good = { claim: "login throws without a user", path: "src/auth.ts", startLine: 2, endLine: 2, quote: "if (!user) throw new Error('missing user');" };
const server = await startFakeDoServer({
  scenarios: {
    "reader-good": findingsReply([good]),
    "reader-other": findingsReply([good]),
    "reader-mixed": findingsReply([
      good,
      { claim: "sessions last a day", path: "src/session.ts", startLine: 2, endLine: 2, quote: "expires: Date.now() + 86400_000" },
      { claim: "bad range", path: "src/session.ts", startLine: 2, endLine: 99, quote: "user" },
      { claim: "not in scope", path: "src/other.ts", startLine: 1, endLine: 1, quote: "x" },
    ]),
    "reader-none": findingsReply([]),
    "reader-schema-bad": () => ({ json: { model: "glm-5.3", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '{"complete":true}' } }] } }),
    "reader-nested-bad": () => ({ json: { model: "glm-5.3", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ findings: [{ path: "src/auth.ts", startLine: 2, endLine: 2, quote: "if (!user)" }], complete: true, notFound: [123], uncertainty: "" }) } }] } }),
    "reader-second-range": findingsReply([{ claim: "returns session", path: "src/auth.ts", startLine: 3, endLine: 3, quote: "return createSession(user);" }]),
    "reader-incomplete": findingsReply([], false),
    "reader-500": () => ({ status: 500, raw: "{}" }),
    "reader-notjson": () => ({ json: { model: "glm-5.3", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "I think login is fine." } }] } }),
  },
});

try {
  const chatCount = () => server.requests.filter((request) => request.path === "/v1/chat/completions").length;
  const transport = createDoTransport({
    baseUrl: server.baseUrl,
    credential: () => "dop_v1_testtesttesttesttest",
    allowedHosts: ["127.0.0.1"],
    allowLoopbackHttp: true,
    authorize: (request) => (request.model === "denied-model" ? { ok: false, reasons: ["out of profile"] } : { ok: true }),
  });
  const deniedTrials = new Set();
  const authorize = ({ trial }) => (deniedTrials.has(trial) ? { ok: false, reasons: [`trial ${trial} not authorized`] } : { ok: true });
  const cache = new Map();
  const reader = (model, extra = {}) => createReader({ repoRoot: repo, project: "lab-a", trial: "t1", transport, model, authorize, cache, ...extra });
  const scope = [{ path: "src/auth.ts" }, { path: "src/session.ts" }];

  // Scope validation happens before dispatch.
  const before = chatCount();
  for (const bad of [[{ path: "../x.ts" }], [{ path: ".env" }], [{ path: "src/missing.ts" }], [{ path: "src/auth.ts", startLine: 3, endLine: 99 }], [{ path: "/etc/passwd" }], [{ path: "src/link.ts" }]]) {
    const result = await reader("reader-good").read({ question: "q", scope: bad });
    assert.equal(result.status, "not-run", JSON.stringify(bad));
    assert.ok(result.errors.length > 0);
  }
  assert.equal(chatCount(), before);
  assert.match(resolveScope(repo, [{ path: "src/link.ts" }]).errors[0], /escapes the repository boundary/);
  fs.mkdirSync(path.join(repo, "private-packet"));
  fs.writeFileSync(path.join(repo, "private-packet/plan.md"), "owner notes\n");
  fs.writeFileSync(path.join(repo, "private-packet/notes.md"), "more owner notes\n");
  const globalExclude = /(^|\/)private-packet(\/|$)/g;
  const withPrivate = await reader("reader-good", { excludes: [globalExclude] }).read({ question: "q", scope: [{ path: "private-packet/plan.md" }, { path: "private-packet/notes.md" }] });
  assert.equal(withPrivate.status, "not-run");
  assert.equal(withPrivate.errors.length, 2, "a stateful exclusion regex still excludes every file");
  assert.match(withPrivate.errors[0], /excluded input/);

  // Exact small lookup performs no LLM request.
  const exact = await reader("reader-good").read({ question: "where is createSession called", scope, pattern: "createSession(" });
  assert.equal(exact.status, "results");
  assert.equal(exact.metrics.llmRequests, 0);
  assert.deepEqual(exact.matches.map((match) => `${match.path}:${match.line}`), ["src/auth.ts:3", "src/session.ts:1"]);
  assert.equal((await reader("reader-good").read({ question: "q", scope, pattern: "doesNotExist" })).status, "no-results");
  assert.equal(chatCount(), before);
  const { resolved } = resolveScope(repo, scope);
  assert.equal(exactSearch(resolved, /user/, { maxMatches: 2 }).status, "truncated");
  const sticky = exactSearch(resolved, /user/g);
  assert.equal(sticky.matches.length, exactSearch(resolved, /user/).matches.length, "global regex state does not skip lines");
  assert.deepEqual(
    exactSearch(resolved, /export/y).matches.map((match) => `${match.path}:${match.line}`),
    ["src/auth.ts:1", "src/session.ts:1"],
    "sticky patterns stay anchored to the line start",
  );
  assert.equal(exactSearch(resolved, /Session/y).matches.length, 0);

  // Semantic read uses the DO path; grounded quotes verify mechanically.
  const semantic = await reader("reader-good").read({ question: "when does login throw?", scope });
  assert.equal(semantic.status, "results");
  assert.equal(semantic.metrics.llmRequests, 1);
  assert.equal(semantic.metrics.totalTokens, 120);
  assert.equal(semantic.observedModel, "glm-5.3");
  assert.equal(semantic.findings[0].verified, true);
  assert.match(semantic.findings[0].fileHash, /^[0-9a-f]{64}$/);
  const lastBody = server.requests.at(-1).body;
  assert.deepEqual(lastBody.response_format.json_schema.schema.required, READING_SCHEMA.required);
  assert.match(lastBody.messages[1].content, /2:   if \(!user\)/);

  // False quotes, invalid ranges and out-of-scope paths are detected.
  const mixed = await reader("reader-mixed").read({ question: "session length?", scope });
  assert.equal(mixed.status, "partial");
  assert.deepEqual(mixed.findings.map((finding) => finding.problem ?? "ok"), ["ok", "quote-not-at-range", "invalid-range", "path-not-in-scope"]);

  // True negative vs incomplete vs not-run vs denied.
  assert.equal((await reader("reader-none").read({ question: "any SQL?", scope })).status, "no-results");
  assert.equal((await reader("reader-incomplete").read({ question: "any SQL?", scope })).status, "partial");
  const schemaBad = await reader("reader-schema-bad").read({ question: "any SQL (schema)?", scope });
  assert.equal(schemaBad.status, "partial", "schema-invalid JSON is not a true negative");
  assert.equal((await reader("reader-schema-bad").read({ question: "any SQL (schema)?", scope })).metrics.cacheHit, false);
  assert.equal((await reader("reader-nested-bad").read({ question: "nested schema?", scope })).status, "partial", "nested schema errors are not complete results");
  const twoRanges = await reader("reader-second-range").read({
    question: "what does login return?",
    scope: [{ path: "src/auth.ts", startLine: 1, endLine: 1 }, { path: "src/auth.ts", startLine: 3, endLine: 3 }],
  });
  assert.equal(twoRanges.findings[0].verified, true, "a citation in the second range of the same file verifies");
  assert.equal((await reader("reader-notjson").read({ question: "any SQL?", scope })).status, "partial");
  const policyDenied = await reader("denied-model").read({ question: "q", scope });
  assert.equal(policyDenied.status, "denied");
  assert.equal(policyDenied.fallback, undefined, "policy denial is fatal; no fallback");
  const transportFailed = await reader("reader-500").read({ question: "q", scope });
  assert.equal(transportFailed.status, "partial");
  assert.equal(transportFailed.fallback, "direct-read");
  assert.equal(transportFailed.rawRanges.length, 2);
  assert.ok(READ_STATUSES.includes("not-run"));

  // Input budget: omissions are explicit, with a requested expansion.
  const budgeted = await reader("reader-good", { maxInputChars: 130 }).read({ question: "what can login throw (budgeted)?", scope });
  assert.equal(budgeted.status, "partial");
  assert.deepEqual(budgeted.omitted.map((item) => item.path), ["src/session.ts"]);
  assert.deepEqual(budgeted.requestedExpansion, budgeted.omitted);

  // Summary cache: hit on identical input; question, model and source changes invalidate.
  const requestsBefore = chatCount();
  const cached = await reader("reader-good").read({ question: "when does login throw?", scope });
  assert.equal(cached.metrics.cacheHit, true);
  assert.equal(cached.fromCache, true);
  assert.equal(chatCount(), requestsBefore);
  assert.equal((await reader("reader-good").read({ question: "when does login return?", scope })).metrics.cacheHit, false);
  assert.equal((await reader("reader-other").read({ question: "when does login throw?", scope })).metrics.cacheHit, false);
  const keyInput = { project: "lab-a", trial: "t1", question: "q", resolved, model: "m" };
  assert.notEqual(summaryCacheKey(keyInput), summaryCacheKey({ ...keyInput, promptVersion: `${READER_PROMPT_VERSION}-next` }));
  assert.notEqual(summaryCacheKey(keyInput), summaryCacheKey({ ...keyInput, schemaVersion: `${READER_SCHEMA_VERSION}-next` }));
  assert.notEqual(summaryCacheKey(keyInput), summaryCacheKey({ ...keyInput, trial: "t2" }));

  // Isolation holds on cache hits: another project misses; a denied trial is refused before lookup.
  assert.equal((await reader("reader-good", { project: "lab-b" }).read({ question: "when does login throw?", scope })).metrics.cacheHit, false);
  deniedTrials.add("t1");
  const deniedHit = await reader("reader-good").read({ question: "when does login throw?", scope });
  assert.equal(deniedHit.status, "denied");
  assert.equal(deniedHit.metrics.cacheHit, false);
  deniedTrials.delete("t1");
  // A cache entry planted under another scope is never served.
  const plantedKey = summaryCacheKey({ project: "lab-a", trial: "t1", question: "planted", resolved: resolveScope(repo, scope).resolved, model: "reader-good" });
  cache.set(plantedKey, { project: "lab-z", trial: "t9", packet: { status: "results", findings: ["leak"] }, dependencies: [] });
  const planted = await reader("reader-good").read({ question: "planted", scope });
  assert.equal(planted.fromCache, undefined);

  // Critical statements are independently inspectable; stale source is detected.
  assert.deepEqual(verifyEvidence(repo, semantic.findings[0]), { ok: true });
  fs.appendFileSync(path.join(repo, "src/auth.ts"), "\n// changed\n");
  assert.deepEqual(verifyEvidence(repo, semantic.findings[0]), { ok: false, problem: "stale-source" });
  const afterChange = await reader("reader-good").read({ question: "when does login throw?", scope });
  assert.equal(afterChange.metrics.cacheHit, false, "source change invalidates the summary");
  assert.equal(validateFinding({ ...good, quote: "" }, resolveScope(repo, scope).resolved).problem, "quote-not-at-range");
} finally {
  await server.close();
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
}

console.log("reader fixtures passed");
