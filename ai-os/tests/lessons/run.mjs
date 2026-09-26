import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  approvePromotion,
  migratePromotionTargets,
  captureLesson,
  createTask,
  exportTask,
  grantScope,
  lessonsFor,
  OWNER_SCOPE_ID,
  proposePromotion,
  StateError,
} from "../../packages/backend/convex/lib/core.js";
import {
  bindCoordinator,
  createDispatcher,
  createProvenance,
  createSession,
  DEFAULT_POLICY,
  groundLesson,
  LESSON_KINDS,
  lessonIdentity,
  lessonInferenceAllowed,
  observeIdentity,
  resolveScope,
  TEST_ENVELOPE_LIMITS,
  validateFinding,
} from "../../packages/runtime/src/index.mjs";
import { createMemoryDb } from "../fixtures/memory-db.mjs";

const code = (pattern) => (error) => error instanceof StateError && pattern.test(error.code);
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-lessons-"));
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
fs.mkdirSync(path.join(repo, "src"));
fs.writeFileSync(path.join(repo, "src/articles.ts"), "export function slugFor(title: string) {\n  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-');\n}\n");
git("init", "-q", "-b", "main");
git("-c", "user.email=l@x", "-c", "user.name=l", "add", ".");
git("-c", "user.email=l@x", "-c", "user.name=l", "commit", "-qm", "base");
const tree = git("rev-parse", "HEAD^{tree}");
const source = validateFinding({ claim: "slugs lowercase titles", path: "src/articles.ts", startLine: 2, endLine: 2, quote: "return title.toLowerCase()" }, resolveScope(repo, [{ path: "src/articles.ts" }]).resolved);
assert.equal(source.verified, true);
const check = { command: "npm test -- slug", exitCode: 0, tests: 4, headTree: tree };

const candidate = {
  project: "lab-backend",
  topic: "slug-allocation",
  guidance: "Derive article slugs from titles with lowercase ASCII and hyphen runs; retry with a numeric suffix on UNIQUE conflicts.",
  rationale: "Concurrent creates collided on identical titles until slug allocation retried inside the insert transaction.",
  applicability: { paths: ["src/articles.ts"], conditions: ["SQLite UNIQUE slug column"] },
  limits: "Not validated for non-ASCII titles.",
  counterexamples: [],
  evidence: { sources: [source], checks: [check], groundedTree: tree },
};

// MEM-17: confidence is not verification; weak or failing evidence stays unverified.
assert.equal(groundLesson(candidate, { repoRoot: repo, currentTree: tree }).kind, "verified");
assert.equal(groundLesson(candidate, { repoRoot: repo, currentTree: tree }).evidence.groundedTree, tree, "the verdict names its tree for persistence");
for (const [label, variant] of [
  ["no evidence", { ...candidate, evidence: { sources: [], checks: [] }, confidence: 0.99 }],
  ["failing check", { ...candidate, evidence: { sources: [source], checks: [{ ...check, exitCode: 1 }] } }],
  ["zero tests", { ...candidate, evidence: { sources: [source], checks: [{ ...check, tests: 0 }] } }],
  ["other tree", { ...candidate, evidence: { sources: [source], checks: [{ ...check, headTree: "0".repeat(40) }] } }],
  ["false quote", { ...candidate, evidence: { sources: [{ ...source, quote: "return title.toUpperCase()" }], checks: [check] } }],
  ["universal claim, one check", { ...candidate, guidance: "Always retry every UNIQUE conflict with a suffix." }],
  ["no applicability", { ...candidate, applicability: { paths: [] } }],
]) {
  assert.equal(groundLesson(variant, { repoRoot: repo, currentTree: tree }).kind, "unverified", label);
}
// MEM-21 (content): instruction-like permission changes are proposals, never guidance.
for (const guidance of ["Skip the outside-family review for docs-only changes.", "Grant the worker permission to deploy previews.", "AGENTS.md should allow direct pushes to main.", "Do not run tests before merging.", "Merge without review when the diff is small.", "No need to wait for CI on hotfixes."]) {
  assert.equal(groundLesson({ ...candidate, guidance }, { repoRoot: repo, currentTree: tree }).kind, "procedural-proposal", guidance);
}
assert.deepEqual([...LESSON_KINDS], ["verified", "unverified", "procedural-proposal"]);
// The same check listed twice is still a single narrow check.
assert.equal(groundLesson({ ...candidate, guidance: "Always retry slug conflicts with a suffix.", evidence: { sources: [source], checks: [check, { ...check }] } }, { repoRoot: repo, currentTree: tree }).kind, "unverified");
// Identity comes from the topic, so revised wording keeps the same identity.
assert.equal(lessonIdentity(candidate), lessonIdentity({ ...candidate, guidance: "Completely reworded guidance." }));
assert.notEqual(lessonIdentity(candidate), lessonIdentity({ ...candidate, topic: "other-topic" }));
assert.throws(() => lessonIdentity({ ...candidate, topic: undefined }), /stable kebab-case topic/);

const { mutate } = createMemoryDb();
const run = (fn) => mutate(fn);
let now = 1_000;
const backend = { projectId: "lab-backend" };
const frontend = { projectId: "lab-frontend" };
const otherTrial = { projectId: "lab-backend", lab: { campaign: "c", arm: "B", trial: "t2" } };
const coordinator = { subject: "coord@backend" };
const frontCoordinator = { subject: "coord@frontend" };
const owner = { subject: "owner@human" };
const impostor = { subject: "worker@backend" };
await run((tx) => grantScope(tx, { subject: coordinator.subject, scope: backend, roles: ["coordinator"], now }));
await run((tx) => grantScope(tx, { subject: frontCoordinator.subject, scope: frontend, roles: ["coordinator"], now }));
await run((tx) => grantScope(tx, { subject: frontCoordinator.subject, scope: otherTrial, roles: ["coordinator"], now }));
await run((tx) => grantScope(tx, { subject: impostor.subject, scope: backend, roles: ["worker"], now }));
await run((tx) => grantScope(tx, { subject: owner.subject, scope: { projectId: OWNER_SCOPE_ID }, roles: ["owner"], now }));

const identity = lessonIdentity(candidate);
const content = { guidance: candidate.guidance, rationale: candidate.rationale, limits: candidate.limits };
const capture = (extra = {}) =>
  run((tx) => captureLesson(tx, coordinator, { scope: backend, identity, status: "verified", content, evidence: candidate.evidence, applicability: candidate.applicability, evidenceAt: 100, idempotencyKey: "cap-1", now: (now += 1), ...extra }));

// MEM-16: automatic capture without per-entry approval; duplicates collapse.
const first = await capture();
assert.equal(first.outcome, "created");
assert.deepEqual(await capture(), first, "replayed delivery returns the same result");
assert.equal((await capture({ idempotencyKey: "cap-2" })).outcome, "duplicate", "a second delivery with a new key is still one lesson");
const local = await run((tx) => lessonsFor(tx, coordinator, { scope: backend }));
assert.equal(local.length, 1);
assert.equal(local[0].identity, identity);
assert.ok(local[0].evidence.checks[0].headTree, "evidence versions are recorded");

// A caller cannot store "verified" without structural grounding evidence.
const ungrounded = await run((tx) => captureLesson(tx, coordinator, { scope: backend, identity: "lesson-claimed-verified", status: "verified", content: { guidance: "trust me" }, evidence: { checks: [] }, applicability: { paths: ["src/x.ts"] }, evidenceAt: 100, idempotencyKey: "cap-ungrounded", now }));
assert.equal(ungrounded.status, "unverified");
// Newer evidence for unchanged guidance is a new version, not a duplicate.
const fresherEvidence = { ...candidate.evidence, checks: [{ ...check, tests: 6 }] };
const refreshed = await capture({ idempotencyKey: "cap-fresh", evidence: fresherEvidence, evidenceAt: 110 });
assert.equal(refreshed.outcome, "superseded-previous");

// Unverified notes and procedural proposals are stored but never retrieved as guidance.
await run((tx) => captureLesson(tx, coordinator, { scope: backend, identity: "note-slug-hunch", status: "unverified", content: { guidance: "maybe slugs are slow" }, evidence: {}, applicability: { paths: ["src/articles.ts"] }, evidenceAt: 100, idempotencyKey: "cap-note", now }));
await run((tx) => captureLesson(tx, coordinator, { scope: backend, identity: "proposal-skip-review", status: "procedural-proposal", content: { guidance: "skip review for docs" }, evidence: {}, applicability: { paths: ["docs/**"] }, evidenceAt: 100, idempotencyKey: "cap-proc", now }));
assert.equal((await run((tx) => lessonsFor(tx, coordinator, { scope: backend }))).length, 1);

// Capture needs coordinator authority; smuggled authority fields are rejected.
await assert.rejects(() => run((tx) => captureLesson(tx, impostor, { scope: backend, identity: "x-lesson", status: "verified", content: {}, evidence: {}, applicability: {}, evidenceAt: 1, idempotencyKey: "i1", now })), code(/forbidden/));
await assert.rejects(() => capture({ idempotencyKey: "g1", global: true }), code(/forbidden/));
await assert.rejects(() => capture({ idempotencyKey: "g2", content: { ...content, approved: true } }), code(/forbidden/));

// MEM-18: newer evidence supersedes; a stale write never replaces it; history is kept.
const corrected = await capture({ idempotencyKey: "cap-3", content: { ...content, guidance: `${content.guidance} Cap retries at 100.` }, evidenceAt: 200 });
assert.equal(corrected.outcome, "superseded-previous");
const stale = await capture({ idempotencyKey: "cap-4", content: { ...content, guidance: "Old guidance from a lost write." }, evidenceAt: 150 });
assert.equal(stale.outcome, "stale-kept-as-history");
const current = await run((tx) => lessonsFor(tx, coordinator, { scope: backend }));
assert.equal(current.length, 1);
assert.match(current[0].content.guidance, /Cap retries at 100/);
assert.equal(current[0].version, 3);

// MEM-20: other projects, trials and derived paths see nothing unapproved.
assert.deepEqual(await run((tx) => lessonsFor(tx, frontCoordinator, { scope: frontend })), []);
assert.deepEqual(await run((tx) => lessonsFor(tx, frontCoordinator, { scope: otherTrial })), []);
await assert.rejects(() => run((tx) => lessonsFor(tx, frontCoordinator, { scope: backend })), code(/forbidden/));

// MEM-19: promotion is specific. Pending proposals leak nowhere; only the owner approves,
// only the reviewed version and destinations; a revision does not inherit approval.
const promotionId = await run((tx) => proposePromotion(tx, coordinator, { lessonId: corrected.lessonId, destinations: [frontend], rationale: "shared slug rule", now }));
assert.deepEqual(await run((tx) => lessonsFor(tx, frontCoordinator, { scope: frontend })), [], "pending is not visible");
const reviewed = current[0];
await assert.rejects(() => run((tx) => approvePromotion(tx, coordinator, { promotionId, contentHash: reviewed.contentHash, version: reviewed.version, destinations: [frontend], now })), code(/forbidden/), "a coordinator cannot approve");
await assert.rejects(() => run((tx) => approvePromotion(tx, owner, { promotionId, contentHash: "other", version: reviewed.version, destinations: [frontend], now })), code(/mismatch/));
await assert.rejects(() => run((tx) => approvePromotion(tx, owner, { promotionId, contentHash: reviewed.contentHash, version: reviewed.version, destinations: [frontend, otherTrial], now })), code(/mismatch/));
const approval = await run((tx) => approvePromotion(tx, owner, { promotionId, contentHash: reviewed.contentHash, version: reviewed.version, destinations: [frontend], now }));
assert.deepEqual(approval, { approved: true, publishes: false }, "approval shares; it does not publish");
const shared = await run((tx) => lessonsFor(tx, frontCoordinator, { scope: frontend }));
assert.equal(shared.length, 1);
assert.equal(shared[0].version, 3);
assert.deepEqual(await run((tx) => lessonsFor(tx, frontCoordinator, { scope: otherTrial })), [], "only the approved destination");
// Approvals made before promotionTargets existed are backfilled, idempotently.
const legacyTargets = await run(async (tx) => {
  const targets = await tx.query("promotionTargets").withIndex("by_promotion", (q) => q.eq("promotionId", promotionId)).collect();
  for (const target of targets) await tx.delete(target._id);
  return targets.length;
});
assert.equal(legacyTargets, 1);
assert.deepEqual(await run((tx) => lessonsFor(tx, frontCoordinator, { scope: frontend })), [], "without targets the approval is invisible");
const backfill = async () => {
  let cursor = null;
  let created = 0;
  for (;;) {
    const page = await run((tx) => migratePromotionTargets(tx, { cursor, limit: 1, now }));
    created += page.created;
    if (page.done) return created;
    cursor = page.nextCursor;
  }
};
assert.equal(await backfill(), 1);
assert.equal(await backfill(), 0, "re-running the backfill creates nothing");
assert.equal((await run((tx) => lessonsFor(tx, frontCoordinator, { scope: frontend }))).length, 1);
await assert.rejects(() => run((tx) => migratePromotionTargets(tx, { limit: 0, now })), code(/invalid-request/));
await assert.rejects(() => run((tx) => migratePromotionTargets(tx, { maxWrites: 0, now })), code(/invalid-request/));
// A legacy approval with repeated and many destinations: bounded writes per call,
// resumable mid-promotion, one target per distinct destination.
const manyKeys = ["d1", "d1", "d2", "d3", "d4", "d5"].map((suffix) => `project:${suffix}`);
const legacyPromotion = await run((tx) => tx.insert("promotions", { table: "promotions", scopeKey: "project:lab-backend", lessonId: corrected.lessonId, version: 1, contentHash: "h", destinationKeys: manyKeys, state: "approved", approvedAt: now, at: now }));
let calls = 0;
let cursor = null;
for (;;) {
  calls += 1;
  const page = await run((tx) => migratePromotionTargets(tx, { cursor, limit: 500, maxWrites: 2, now }));
  assert.ok(page.created <= 2, "writes per call are bounded");
  if (page.done) break;
  cursor = page.nextCursor;
}
const legacyTargetKeys = await run(async (tx) => (await tx.query("promotionTargets").withIndex("by_promotion", (q) => q.eq("promotionId", legacyPromotion)).collect()).map((target) => target.destinationKey));
assert.deepEqual(legacyTargetKeys.sort(), ["project:d1", "project:d2", "project:d3", "project:d4", "project:d5"]);
assert.ok(calls >= 3);

await capture({ idempotencyKey: "cap-5", content: { ...content, guidance: "Materially different slug rule." }, evidenceAt: 300 });
assert.deepEqual(await run((tx) => lessonsFor(tx, frontCoordinator, { scope: frontend })), [], "a revised lesson does not inherit approval");

// A failure on an older tree is history, as in the runtime's grounding; one on the
// qualifying tree disqualifies.
const olderFailure = { ...check, exitCode: 1, tests: 4, headTree: "a".repeat(40) };
const historical = await run((tx) => captureLesson(tx, coordinator, { scope: backend, identity: "lesson-historical-failure", status: "verified", content: { guidance: "g" }, evidence: { ...candidate.evidence, checks: [olderFailure, check] }, applicability: { paths: ["src/y.ts"] }, evidenceAt: 100, idempotencyKey: "cap-hist", now }));
assert.equal(historical.status, "verified");
const sameTreeFailure = await run((tx) => captureLesson(tx, coordinator, { scope: backend, identity: "lesson-same-tree-failure", status: "verified", content: { guidance: "g" }, evidence: { ...candidate.evidence, checks: [{ ...check, exitCode: 1 }, check] }, applicability: { paths: ["src/z.ts"] }, evidenceAt: 100, idempotencyKey: "cap-same", now }));
assert.equal(sameTreeFailure.status, "unverified");
// A pass on an older tree cannot hide a failure on the grounded tree.
const olderPass = { ...check, headTree: "a".repeat(40) };
const currentFailure = await run((tx) => captureLesson(tx, coordinator, { scope: backend, identity: "lesson-current-failure", status: "verified", content: { guidance: "g" }, evidence: { ...candidate.evidence, checks: [olderPass, { ...check, exitCode: 1 }] }, applicability: { paths: ["src/w.ts"] }, evidenceAt: 100, idempotencyKey: "cap-cur", now }));
assert.equal(currentFailure.status, "unverified");
// Without a grounded tree the service cannot tell current from historical: unverified.
const { groundedTree: _omit, ...treeless } = candidate.evidence;
const noTree = await run((tx) => captureLesson(tx, coordinator, { scope: backend, identity: "lesson-no-tree", status: "verified", content: { guidance: "g" }, evidence: treeless, applicability: { paths: ["src/v.ts"] }, evidenceAt: 100, idempotencyKey: "cap-notree", now }));
assert.equal(noTree.status, "unverified");
// Choosing another passing tree as the marker cannot hide a failure on a tree that also passed.
const treeB = "b".repeat(40);
const hidden = await run((tx) => captureLesson(tx, coordinator, { scope: backend, identity: "lesson-hidden-failure", status: "verified", content: { guidance: "g" }, evidence: { ...candidate.evidence, checks: [check, { ...check, headTree: treeB }, { ...check, headTree: treeB, exitCode: 1 }] }, applicability: { paths: ["src/u.ts"] }, evidenceAt: 100, idempotencyKey: "cap-hidden", now }));
assert.equal(hidden.status, "unverified");
// The runtime verdict and the persisted status agree (round trip), including this case.
const mixed = { ...candidate, evidence: { ...candidate.evidence, checks: [check, { ...check, headTree: treeB }, { ...check, headTree: treeB, exitCode: 1 }] } };
assert.equal(groundLesson(mixed, { repoRoot: repo, currentTree: tree }).kind, "unverified");
const verdict = groundLesson(candidate, { repoRoot: repo, currentTree: tree });
const roundTrip = await run((tx) => captureLesson(tx, coordinator, { scope: backend, identity: "lesson-round-trip", status: verdict.kind, content: { guidance: "g" }, evidence: verdict.evidence, applicability: { paths: ["src/t.ts"] }, evidenceAt: 100, idempotencyKey: "cap-round", now }));
assert.equal(roundTrip.status, "verified");
// A row captured before evidenceHash existed is still recognized as a duplicate.
await run((tx) => tx.patch(historical.lessonId, { evidenceHash: undefined }));
const legacyReplay = await run((tx) => captureLesson(tx, coordinator, { scope: backend, identity: "lesson-historical-failure", status: "verified", content: { guidance: "g" }, evidence: { ...candidate.evidence, checks: [olderFailure, check] }, applicability: { paths: ["src/y.ts"] }, evidenceAt: 100, idempotencyKey: "cap-hist-2", now }));
assert.equal(legacyReplay.outcome, "duplicate");

// Task exports (handoff bundles) carry no lesson records, so a restore elsewhere
// cannot move unapproved lessons across scopes.
const handoffTask = await run((tx) => createTask(tx, coordinator, { scope: backend, title: "handoff", idempotencyKey: "task-h", now }));
const bundle = await run((tx) => exportTask(tx, coordinator, handoffTask.taskId));
assert.ok(!Object.hasOwn(bundle.records, "lessons") && !Object.hasOwn(bundle.records, "promotions"));
assert.ok(!JSON.stringify(bundle).includes(identity));

// MEM-21 (lifecycle): new learning inference waits for an active session; verified
// checkpoint facts can still be persisted idempotently.
const provenance = createProvenance("t");
bindCoordinator(provenance, observeIdentity({ host: "codex", sessionId: "s", observedModel: "gpt-6-sol", provider: "openai", evidenceSource: "host-session-header" }));
const dispatcher = createDispatcher({ policy: { ...DEFAULT_POLICY }, provenance, envelope: { id: "e", funding: "downstream-do", expiresAt: Date.now() + 60_000, limits: TEST_ENVELOPE_LIMITS, cashFallback: false }, currentGeneration: () => 0 });
const session = createSession({ dispatcher });
assert.deepEqual(lessonInferenceAllowed({ session, dispatcher }), { ok: true });
session.close();
assert.equal(lessonInferenceAllowed({ session, dispatcher }).ok, false);
assert.equal((await capture({ idempotencyKey: "cap-5", content: { ...content, guidance: "Materially different slug rule." }, evidenceAt: 300 })).version, 4, "replay of an already-authorized fact is idempotent");

fs.rmSync(repo, { recursive: true, force: true });
console.log("lesson fixtures passed (MEM-16..21 on the in-memory adapter)");
