import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bindCoordinator, collectPatch, createIntegrationLane, createProvenance, observeIdentity, pathsOverlap, planWriters, runChecks } from "../../packages/runtime/src/index.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-integration-"));
const source = path.join(root, "source");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
const identity = (model, families = null, lineage = undefined) => {
  const observed = observeIdentity({ host: "opencode", sessionId: `s-${model}`, observedModel: model, provider: "digitalocean", evidenceSource: "host-session-header", lineage });
  return families ? { ...observed, families } : observed;
};
const checks = [{ command: ["node", "run-checks.mjs"], timeoutMs: 10_000 }];
const writeChange = (lane, taskId, holder, files) => {
  const leased = lane.lease(taskId, { holder: typeof holder === "string" ? identity(holder) : holder, permittedPaths: Object.keys(files) });
  for (const [file, text] of Object.entries(files)) write(leased.dir, file, text);
  const patch = collectPatch(leased.dir, { baseCommit: leased.baseCommit, permittedPaths: Object.keys(files) });
  assert.equal(patch.ok, true, patch.problem);
  return { leased, patch };
};

try {
  // Planning: overlapping or ambiguous work serializes; dependencies come first.
  assert.equal(pathsOverlap(["src/config.mjs"], ["src/report.mjs"]), false);
  assert.equal(pathsOverlap(["src/**"], ["src/report.mjs"]), true);
  assert.equal(pathsOverlap([], ["docs/a.md"]), true, "no declared paths is ambiguous");
  const plan = planWriters([
    { id: "A", paths: ["src/config.mjs", "checks/scale.mjs"] },
    { id: "B", paths: ["src/report.mjs", "checks/report.mjs"] },
    { id: "C", paths: ["src/**"] },
    { id: "D", paths: [] },
    { id: "E", paths: ["docs/e.md"], dependsOn: ["A"] },
  ]);
  assert.deepEqual(plan.waves, [["A", "B"], ["C", "E"], ["D"]]);
  assert.deepEqual(plan.serialized.map((item) => `${item.task}>${item.after}:${item.reason}`), ["C>A:overlapping paths", "D>A:ambiguous paths", "D>C:ambiguous paths"]);
  assert.throws(() => planWriters([{ id: "x", paths: ["a"], dependsOn: ["y"] }, { id: "y", paths: ["b"], dependsOn: ["x"] }]), /cycle/);
  assert.throws(() => planWriters([{ id: "x", paths: ["a"], dependsOn: ["nope"] }]), /unknown task/);
  assert.throws(() => planWriters([{ id: "duplicate", paths: ["a"] }, { id: "duplicate", paths: ["b"] }]), /duplicate task id/);

  // Source: a scale factor and a check runner over every checks/*.mjs file.
  fs.mkdirSync(source);
  write(source, "src/config.mjs", "export const SCALE = 1;\n");
  write(source, "src/scale.mjs", 'import { SCALE } from "./config.mjs";\nexport const scale = (x) => x * SCALE;\n');
  write(source, "checks/scale.mjs", 'import assert from "node:assert/strict";\nimport { scale } from "../src/scale.mjs";\nassert.equal(scale(2), 2);\n');
  write(source, "run-checks.mjs", 'import fs from "node:fs";\nfor (const file of fs.readdirSync("checks").sort()) await import(`./checks/${file}`);\nconsole.log("checks passed");\n');
  git(source, "init", "-q");
  git(source, "config", "user.email", "t@example.invalid");
  git(source, "config", "user.name", "t");
  git(source, "add", ".");
  git(source, "commit", "-qm", "base");
  const base = git(source, "rev-parse", "HEAD");

  const provenance = createProvenance("integration-task");
  bindCoordinator(provenance, observeIdentity({ host: "codex", sessionId: "codex-1", observedModel: "gpt-6-sol", provider: "openai", evidenceSource: "host-session-header" }));
  let closed = false;
  const lane = createIntegrationLane({ sourceRepo: source, baseCommit: base, root: path.join(root, "lane"), provenance, isClosed: () => closed });

  // A verified derived model keeps its observed family and declared lineage so
  // downstream review coverage does not reject a valid identity.
  const derivedProvenance = createProvenance("derived-task");
  bindCoordinator(derivedProvenance, observeIdentity({ host: "codex", sessionId: "codex-derived", observedModel: "gpt-6-sol", provider: "openai", evidenceSource: "host-session-header" }));
  const derivedLane = createIntegrationLane({ sourceRepo: source, baseCommit: base, root: path.join(root, "derived-lane"), provenance: derivedProvenance });
  const derivedIdentity = identity("kimi-k3-distill", ["moonshot-kimi", "zai-glm"], { derivedFrom: ["zai-glm"] });
  const derived = writeChange(derivedLane, "D", derivedIdentity, { "docs/derived.md": "derived\n" });
  assert.match(derivedLane.submit({ taskId: "D", leaseId: derived.leased.leaseId, baseCommit: derived.leased.baseCommit, patch: derived.patch.patch, patchHash: derived.patch.patchHash, identity: identity("kimi-k3-distill", ["moonshot-kimi"], { derivedFrom: [] }) }).reason, /does not match the lease holder/);
  assert.equal(derivedLane.submit({ taskId: "D", leaseId: derived.leased.leaseId, baseCommit: derived.leased.baseCommit, patch: derived.patch.patch, patchHash: derived.patch.patchHash, identity: identity("kimi-k3-distill", ["zai-glm", "moonshot-kimi"], { derivedFrom: ["zai-glm"] }) }).accepted, true);
  derivedLane.cleanup();

  // Two writers from the same base, each passing on its own.
  const a = writeChange(lane, "A", "glm-5.3", { "src/config.mjs": "export const SCALE = 10;\n", "checks/scale.mjs": 'import assert from "node:assert/strict";\nimport { scale } from "../src/scale.mjs";\nassert.equal(scale(2), 20);\n' });
  const b = writeChange(lane, "B", "kimi-k3", { "src/report.mjs": 'import { scale } from "./scale.mjs";\nexport const report = () => scale(2);\n', "checks/report.mjs": 'import assert from "node:assert/strict";\nimport { report } from "../src/report.mjs";\nassert.equal(report(), 2);\n' });
  assert.ok(runChecks(a.leased.dir, checks).every((check) => check.passed), "A passes alone");
  assert.ok(runChecks(b.leased.dir, checks).every((check) => check.passed), "B passes alone");
  assert.throws(() => lane.lease("A", { holder: identity("glm-5.3") }), /already has an active writer lease/);

  // A validly hashed patch is still rejected unless it is the exact patch from
  // the leased workspace and stays within that lease's permitted paths.
  assert.match(lane.submit({ taskId: "A", leaseId: a.leased.leaseId, baseCommit: a.leased.baseCommit, patch: b.patch.patch, patchHash: b.patch.patchHash, identity: identity("glm-5.3") }).reason, /exact patch collected from the leased workspace/);
  assert.match(lane.submit({ taskId: "A", leaseId: a.leased.leaseId, baseCommit: a.leased.baseCommit, patch: a.patch.patch, patchHash: a.patch.patchHash, identity: null }).reason, /author identity is missing or malformed/);
  assert.match(lane.submit({ taskId: "A", leaseId: a.leased.leaseId, baseCommit: a.leased.baseCommit, patch: a.patch.patch, patchHash: a.patch.patchHash, identity: { ...identity("glm-5.3"), verified: "false" } }).reason, /author identity is missing or malformed/);
  assert.match(lane.submit({ taskId: "B", leaseId: b.leased.leaseId, baseCommit: b.leased.baseCommit, patch: b.patch.patch, patchHash: b.patch.patchHash, identity: identity("glm-5.3", ["deepseek"]) }).reason, /author identity is missing or malformed/);
  const outOfScope = lane.lease("O", { holder: identity("glm-5.3"), permittedPaths: ["src/**"] });
  write(outOfScope.dir, "docs/out-of-scope.md", "must not apply\n");
  const leakedManifest = lane.manifest();
  leakedManifest.leases.find((item) => item.leaseId === outOfScope.leaseId).permittedPaths.push("**");
  const outPatch = collectPatch(outOfScope.dir, { baseCommit: outOfScope.baseCommit, permittedPaths: ["src/**"] });
  assert.equal(outPatch.ok, false);
  assert.match(lane.submit({ taskId: "O", leaseId: outOfScope.leaseId, baseCommit: outOfScope.baseCommit, patch: outPatch.patch, patchHash: crypto.createHash("sha256").update(outPatch.patch).digest("hex"), identity: identity("glm-5.3") }).reason, /outside permitted paths/);

  // Bound submissions: wrong base, wrong hash and duplicates are quarantined.
  assert.match(lane.submit({ taskId: "A", leaseId: a.leased.leaseId, baseCommit: "0".repeat(40), patch: a.patch.patch, patchHash: a.patch.patchHash, identity: identity("glm-5.3") }).reason, /differs from the lease base/);
  assert.match(lane.submit({ taskId: "A", leaseId: a.leased.leaseId, baseCommit: a.leased.baseCommit, patch: a.patch.patch, patchHash: "f".repeat(64), identity: identity("glm-5.3") }).reason, /does not match its hash/);
  assert.equal(lane.submit({ taskId: "A", leaseId: a.leased.leaseId, baseCommit: a.leased.baseCommit, patch: a.patch.patch, patchHash: a.patch.patchHash, identity: identity("glm-5.3") }).accepted, true);
  assert.match(lane.submit({ taskId: "B", leaseId: b.leased.leaseId, baseCommit: b.leased.baseCommit, patch: b.patch.patch, patchHash: b.patch.patchHash, identity: identity("glm-5.3") }).reason, /does not match the lease holder/);
  assert.equal(lane.submit({ taskId: "B", leaseId: b.leased.leaseId, baseCommit: b.leased.baseCommit, patch: b.patch.patch, patchHash: b.patch.patchHash, identity: identity("kimi-k3") }).accepted, true, "disjoint work applies on top");

  // The bad interaction only shows in the combined state.
  assert.throws(() => lane.integrate({ checks: [] }), /at least one combined check/);
  const first = lane.integrate({ checks });
  assert.equal(first.status, "combined-checks-failed");
  assert.deepEqual(first.includes, ["sub-1", "sub-2"]);
  assert.deepEqual(first.authorFamilies, ["moonshot-kimi", "openai", "zai-glm"], "every incorporated author and the coordinator");

  // Final coverage must come from outside all of them.
  assert.equal(lane.reviewCoverage(identity("kimi-k3")).eligible, false);
  assert.equal(lane.reviewCoverage(identity("glm-5.3")).eligible, false);
  assert.equal(lane.reviewCoverage(identity("deepseek-v4")).eligible, true);

  // Two writers on the same accepted source: the second becomes a new candidate.
  const t1 = writeChange(lane, "T1", "glm-5.3", { "checks/report.mjs": 'import assert from "node:assert/strict";\nimport { report } from "../src/report.mjs";\nassert.equal(report(), 20);\n' });
  const t2 = writeChange(lane, "T2", "glm-5.3", { "checks/report.mjs": 'import assert from "node:assert/strict";\nimport { report } from "../src/report.mjs";\nassert.ok(report() > 0);\n' });
  assert.equal(lane.submit({ taskId: "T1", leaseId: t1.leased.leaseId, baseCommit: t1.leased.baseCommit, patch: t1.patch.patch, patchHash: t1.patch.patchHash, identity: identity("glm-5.3") }).accepted, true);
  const headAfterT1 = lane.head();
  const clobber = lane.submit({ taskId: "T2", leaseId: t2.leased.leaseId, baseCommit: t2.leased.baseCommit, patch: t2.patch.patch, patchHash: t2.patch.patchHash, identity: identity("glm-5.3") });
  assert.match(clobber.reason, /conflicts with accepted integration/);
  assert.equal(lane.head(), headAfterT1, "no blind apply over accepted work");
  // Resolution: a new lease on the current integration head produces new evidence.
  lane.release("T2", t2.leased.leaseId);
  const resolved = writeChange(lane, "T2", "glm-5.3", { "checks/report.mjs": 'import assert from "node:assert/strict";\nimport { report } from "../src/report.mjs";\nassert.ok(report() >= 20);\n' });
  assert.equal(resolved.leased.baseCommit, headAfterT1);
  assert.equal(lane.submit({ taskId: "T2", leaseId: resolved.leased.leaseId, baseCommit: resolved.leased.baseCommit, patch: resolved.patch.patch, patchHash: resolved.patch.patchHash, identity: identity("glm-5.3") }).accepted, true);
  const second = lane.integrate({ checks });
  assert.equal(second.status, "combined-checks-passed");
  assert.equal(lane.candidates()[0].status, "combined-checks-failed", "earlier candidates stay frozen");
  const candidateManifest = lane.manifest();
  candidateManifest.candidates[0].includes.pop();
  assert.equal(lane.manifest().candidates[0].includes.length, 2, "manifest mutations cannot alter candidate records");

  // Combined checks run in a clean clone; a check that edits the candidate tree
  // fails the candidate instead of certifying a different tree.
  const mutatingLane = createIntegrationLane({ sourceRepo: source, baseCommit: base, root: path.join(root, "mutating-lane"), provenance, isClosed: () => false });
  const mutating = writeChange(mutatingLane, "M", "glm-5.3", { "src/config.mjs": "export const SCALE = 11;\n" });
  assert.equal(mutatingLane.submit({ taskId: "M", leaseId: mutating.leased.leaseId, baseCommit: mutating.leased.baseCommit, patch: mutating.patch.patch, patchHash: mutating.patch.patchHash, identity: identity("glm-5.3") }).accepted, true);
  const mutatingCandidate = mutatingLane.integrate({ checks: [{ command: ["node", "-e", "const fs=require('node:fs'); const {execFileSync}=require('node:child_process'); fs.writeFileSync('src/config.mjs', 'tampered\\n'); execFileSync('git', ['add', 'src/config.mjs']); execFileSync('git', ['-c', 'user.email=check@invalid', '-c', 'user.name=check', 'commit', '-qm', 'check mutation']);"], timeoutMs: 10_000 }] });
  assert.equal(mutatingCandidate.status, "combined-checks-failed");
  assert.equal(mutatingCandidate.checks.at(-1).passed, false);
  mutatingLane.cleanup();

  // A malicious check can reach the sibling integration clone; that tree is
  // independently frozen and must fail the candidate too.
  const escapeLane = createIntegrationLane({ sourceRepo: source, baseCommit: base, root: path.join(root, "escape-lane"), provenance, isClosed: () => false });
  const escaped = writeChange(escapeLane, "X", "glm-5.3", { "src/config.mjs": "export const SCALE = 12;\n" });
  assert.equal(escapeLane.submit({ taskId: "X", leaseId: escaped.leased.leaseId, baseCommit: escaped.leased.baseCommit, patch: escaped.patch.patch, patchHash: escaped.patch.patchHash, identity: identity("glm-5.3") }).accepted, true);
  const escapeCandidate = escapeLane.integrate({ checks: [{ command: ["node", "-e", "const fs=require('node:fs'); const path=require('node:path'); const {execFileSync}=require('node:child_process'); const parent=path.dirname(process.cwd()); const current=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(); const target=fs.readdirSync(parent).filter((name)=>name.startsWith('ai-os-worker-')).map((name)=>path.join(parent,name)).find((dir)=>dir!==process.cwd() && fs.existsSync(path.join(dir,'.git')) && execFileSync('git',['-C',dir,'rev-parse','HEAD'],{encoding:'utf8'}).trim()===current); fs.writeFileSync(path.join(target,'src/config.mjs'),'escape\\n'); execFileSync('git',['-C',target,'add','src/config.mjs']); execFileSync('git',['-C',target,'-c','user.email=check@invalid','-c','user.name=check','commit','-qm','sibling mutation']);"], timeoutMs: 10_000 }] });
  assert.equal(escapeCandidate.status, "combined-checks-failed");
  assert.equal(escapeCandidate.checks.at(-1).passed, false);
  const recovered = writeChange(escapeLane, "Y", "glm-5.3", { "docs/recovery.md": "recovered\n" });
  assert.equal(escapeLane.submit({ taskId: "Y", leaseId: recovered.leased.leaseId, baseCommit: recovered.leased.baseCommit, patch: recovered.patch.patch, patchHash: recovered.patch.patchHash, identity: identity("glm-5.3") }).accepted, true);
  const recoveredCandidate = escapeLane.integrate({ checks: [{ command: ["node", "-e", "const fs=require('node:fs'); if (fs.readFileSync('src/config.mjs','utf8') !== 'export const SCALE = 12;\\n') process.exit(1);"], timeoutMs: 10_000 }] });
  assert.equal(recoveredCandidate.status, "combined-checks-passed", "failed sibling mutations cannot poison later candidates");
  escapeLane.cleanup();

  // Late work: a revoked holder cannot apply work or release its successor's lease.
  const late = writeChange(lane, "L", "glm-5.3", { "docs/late.md": "late\n" });
  lane.revoke("L", "lease expired");
  const successor = lane.lease("L", { holder: identity("glm-5.3"), permittedPaths: ["docs/**"] });
  const headBeforeLate = lane.head();
  const lateSubmit = lane.submit({ taskId: "L", leaseId: late.leased.leaseId, baseCommit: late.leased.baseCommit, patch: late.patch.patch, patchHash: late.patch.patchHash, identity: identity("glm-5.3") });
  assert.match(lateSubmit.reason, /stale or revoked lease/);
  assert.deepEqual(lane.release("L", late.leased.leaseId), { released: false, reason: "not the current active lease" });
  assert.deepEqual(lane.release("L", successor.leaseId), { released: true });
  assert.equal(lane.head(), headBeforeLate, "late work changed nothing");

  // Interruption: manifest and uncommitted writer work are preserved as patches.
  const pending = lane.lease("P", { holder: identity("glm-5.3"), permittedPaths: ["docs/**"] });
  write(pending.dir, "docs/pending.md", "in progress\n");
  const large = lane.lease("G", { holder: identity("glm-5.3"), permittedPaths: ["docs/**"] });
  write(large.dir, "docs/large.bin", "x".repeat(2 * 1024 * 1024));
  const preservedDir = path.join(root, "preserved");
  const manifest = lane.preserve(preservedDir);
  const holderView = lane.manifest();
  holderView.leases.find((item) => item.taskId === "P").holder.sessionId = "spoofed-session";
  assert.equal(lane.manifest().leases.find((item) => item.taskId === "P").holder.sessionId, "s-glm-5.3", "manifest holder snapshots are immutable");
  assert.ok(fs.readFileSync(path.join(preservedDir, "patches", `${pending.leaseId}.patch`), "utf8").includes("in progress"));
  assert.ok(fs.readFileSync(path.join(preservedDir, "patches", `${late.leased.leaseId}.patch`), "utf8").includes("late"), "superseded leases are preserved too");
  assert.ok(fs.statSync(path.join(preservedDir, "patches", `${large.leaseId}.patch`)).size > 2 * 1024 * 1024, "large patches survive preservation");
  const savedManifest = JSON.parse(fs.readFileSync(path.join(preservedDir, "manifest.json"), "utf8"));
  assert.equal(savedManifest.head, lane.head());
  assert.ok(manifest.candidates[0].checks.length > 0);
  assert.equal(manifest.candidates[0].tree, first.tree);
  assert.ok(savedManifest.candidates[0].checks.length > 0);
  assert.equal(savedManifest.candidates[0].tree, first.tree);
  assert.deepEqual(manifest.quarantine.map((item) => item.reason.split(":")[0]), ["patch is not the exact patch collected from the leased workspace", "author identity is missing or malformed", "author identity is missing or malformed", "author identity is missing or malformed", "leased workspace is not an eligible patch", "patch base differs from the lease base", "patch content does not match its hash", "author identity does not match the lease holder", "conflicts with accepted integration", "stale or revoked lease"]);
  assert.ok(manifest.quarantine.every((item) => typeof item.patch === "string"), "quarantined payloads remain inspectable");
  assert.equal(manifest.cleanup.owner, "integration-lane");
  assert.equal(crypto.createHash("sha256").update(a.patch.patch).digest("hex"), manifest.submissions[0].patchHash);

  // Closed coordinator: no integration and no dependent launches.
  closed = true;
  assert.throws(() => lane.integrate({ checks }), /coordinator closed: no integration/);
  assert.throws(() => lane.lease("E", { holder: identity("glm-5.3") }), /coordinator closed/);
  const closedSubmit = lane.submit({ taskId: "P", leaseId: pending.leaseId, baseCommit: pending.baseCommit, patch: a.patch.patch, patchHash: a.patch.patchHash, identity: identity("glm-5.3") });
  assert.equal(closedSubmit.accepted, false);
  assert.match(closedSubmit.reason, /coordinator closed: late patch is quarantined/);
  assert.ok(lane.manifest().quarantine.some((item) => item.reason === closedSubmit.reason && item.patch === a.patch.patch));
  const savedAfterClose = JSON.parse(fs.readFileSync(path.join(preservedDir, "manifest.json"), "utf8"));
  assert.ok(savedAfterClose.quarantine.some((item) => item.reason === closedSubmit.reason && item.patch === a.patch.patch), "late quarantine survives after preservation");

  lane.cleanup();
  assert.ok(manifest.cleanup.dirs.every((dir) => !fs.existsSync(dir)));
  assert.equal(git(source, "rev-parse", "HEAD"), base, "the source checkout was never written");
  assert.equal(git(source, "status", "--porcelain"), "");
  console.log("integration lane fixtures passed (local git workspaces; no model calls)");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
