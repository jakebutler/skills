import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { IDENTITY_EVIDENCE_SOURCES, resolveFamily } from "./families.mjs";
import { recordAuthor, relevantFamilies, reviewEligibility } from "./policy.mjs";
import { collectPatch, prepareWorkspace, runChecks } from "./worker.mjs";

// Parallel isolated writers and a single integration lane (S12). Writers work in
// their own cloned workspaces under single-writer leases; bounded patches bound to
// their base and content identity go to one integration owner, which applies them
// without force, tests the combined state and records every incorporated author for
// outside-family coverage. Nothing here writes into the user's checkout.

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const git = (cwd, args, input) => execFileSync("git", args, { cwd, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
const freezeDeep = (value) => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
};
const canonicalFamilies = (families) => [...new Set(families)].sort();

// Conservative overlap: the part of each path pattern before its first glob
// character is compared as a prefix. A task with no paths (or "**") is ambiguous and
// overlaps everything.
function prefixOf(pattern) {
  const index = pattern.search(/[*?[{]/);
  return index === -1 ? pattern : pattern.slice(0, index);
}

export function pathsOverlap(a, b) {
  if (!a?.length || !b?.length) return true;
  return a.some((left) => b.some((right) => {
    const x = prefixOf(left);
    const y = prefixOf(right);
    return x === "" || y === "" || x.startsWith(y) || y.startsWith(x);
  }));
}

// Waves of tasks that may run in parallel: dependencies come first, and overlapping
// or ambiguous tasks never share a wave.
export function planWriters(tasks) {
  const byId = new Map();
  for (const task of tasks) {
    if (byId.has(task.id)) throw new Error(`duplicate task id ${task.id}`);
    byId.set(task.id, task);
  }
  const wave = new Map();
  const visiting = new Set();
  const waves = [];
  const serialized = [];
  const place = (task) => {
    if (wave.has(task.id)) return wave.get(task.id);
    if (visiting.has(task.id)) throw new Error(`dependency cycle at ${task.id}`);
    visiting.add(task.id);
    let index = 0;
    for (const dep of task.dependsOn ?? []) {
      if (!byId.has(dep)) throw new Error(`${task.id} depends on unknown task ${dep}`);
      index = Math.max(index, place(byId.get(dep)) + 1);
    }
    for (;; index += 1) {
      const clash = (waves[index] ?? []).find((other) => pathsOverlap(task.paths, byId.get(other).paths));
      if (!clash) break;
      serialized.push({ task: task.id, after: clash, reason: task.paths?.length && byId.get(clash).paths?.length ? "overlapping paths" : "ambiguous paths" });
    }
    (waves[index] ??= []).push(task.id);
    wave.set(task.id, index);
    visiting.delete(task.id);
    return index;
  };
  for (const task of tasks) place(task);
  return { waves, serialized };
}

export function createIntegrationLane({ sourceRepo, baseCommit, root, provenance, isClosed = () => false }) {
  fs.mkdirSync(root, { recursive: true });
  const integration = prepareWorkspace({ sourceRepo, baseCommit, root });
  git(integration.dir, ["config", "user.email", "integration@ai-os.invalid"]);
  git(integration.dir, ["config", "user.name", "ai-os integration lane"]);
  const leases = new Map(); // taskId -> current lease
  const leaseHistory = [];
  const submissions = [];
  const quarantine = [];
  const candidates = [];
  const owned = [integration.dir];
  let preservedDir = null;
  let sequence = 0;
  let head = integration.baseCommit;

  const refuseIfClosed = (what) => {
    if (isClosed()) throw new Error(`coordinator closed: no ${what}`);
  };

  // One writer per task workspace. A lease starts from the current integration head,
  // so a writer resolving a conflict works on top of accepted work.
  function lease(taskId, { holder, permittedPaths }) {
    refuseIfClosed("new writer leases or dependent launches");
    const current = leases.get(taskId);
    if (current && current.state === "active") throw new Error(`task ${taskId} already has an active writer lease`);
    if (!Array.isArray(permittedPaths) || !permittedPaths.length) throw new Error("writer lease needs permitted paths");
    const leaseHolder = normalizedAuthorIdentity(holder);
    if (!leaseHolder || typeof leaseHolder.sessionId !== "string" || !leaseHolder.sessionId) {
      throw new Error("writer lease needs a verified holder identity");
    }
    const workspace = prepareWorkspace({ sourceRepo: integration.dir, baseCommit: head, root });
    owned.push(workspace.dir);
    const record = {
      leaseId: `lease-${(sequence += 1)}`,
      taskId,
      holder: {
        host: leaseHolder.host,
        provider: leaseHolder.provider,
        sessionId: leaseHolder.sessionId,
        observedModel: leaseHolder.observedModel,
        family: leaseHolder.family,
        families: canonicalFamilies(leaseHolder.families),
      },
      permittedPaths: [...permittedPaths],
      base: head,
      dir: workspace.dir,
      state: "active",
    };
    leaseHistory.push(record);
    leases.set(taskId, record);
    return { leaseId: record.leaseId, dir: record.dir, baseCommit: record.base };
  }

  // Only the current holder releases; a late holder cannot release its successor.
  function release(taskId, leaseId) {
    const current = leases.get(taskId);
    if (!current || current.leaseId !== leaseId || current.state !== "active") return { released: false, reason: "not the current active lease" };
    current.state = "released";
    return { released: true };
  }

  function revoke(taskId, reason) {
    const current = leases.get(taskId);
    if (current?.state === "active") Object.assign(current, { state: "revoked", reason });
  }

  const reject = (entry, reason, payload = entry.patch) => {
    quarantine.push({ ...entry, patch: payload ?? null, reason });
    if (preservedDir) fs.writeFileSync(path.join(preservedDir, "manifest.json"), JSON.stringify(manifest(), null, 2));
    return { accepted: false, reason };
  };
  const normalizedAuthorIdentity = (identity) => {
    if (identity?.verified !== true || typeof identity.observedModel !== "string" || !identity.observedModel
      || typeof identity.host !== "string" || typeof identity.provider !== "string"
      || !IDENTITY_EVIDENCE_SOURCES.includes(identity.evidenceSource)
      || !Array.isArray(identity.families) || !identity.families.length) return null;
    const resolved = resolveFamily(identity.observedModel);
    const families = [...new Set(identity.families)];
    if (identity.family !== resolved.family || !families.includes(resolved.family) || families.some((family) => typeof family !== "string" || !family)) return null;
    return { ...identity, family: resolved.family, families: canonicalFamilies(families), lineage: families.length > 1 ? "derived" : resolved.lineage };
  };

  // patch: `git diff --binary` against the lease base; identity: the author's observed identity.
  function submit({ taskId, leaseId, baseCommit: patchBase, patch, patchHash, identity, attemptId }) {
    const entry = { taskId, leaseId, patchHash, base: patchBase, patch, at: Date.now() };
    // Late work must remain inspectable even after the coordinator closes. Do not
    // throw before reject() records the returned patch in quarantine.
    if (isClosed()) return reject(entry, "coordinator closed: late patch is quarantined");
    const current = leases.get(taskId);
    if (!current || current.leaseId !== leaseId || current.state !== "active") return reject(entry, "stale or revoked lease: late work is kept, never applied");
    if (patchBase !== current.base) return reject(entry, "patch base differs from the lease base: produce a new candidate");
    if (sha256(patch) !== patchHash) return reject(entry, "patch content does not match its hash");
    if (submissions.some((item) => item.patchHash === patchHash)) return reject(entry, "duplicate of accepted work");
    const authorIdentity = normalizedAuthorIdentity(identity);
    if (!authorIdentity) return reject(entry, "author identity is missing or malformed");
    if (["host", "provider", "sessionId", "observedModel", "family"].some((field) => current.holder[field] !== null && authorIdentity[field] !== current.holder[field])
      || JSON.stringify(current.holder.families) !== JSON.stringify(canonicalFamilies(authorIdentity.families))) {
      return reject(entry, "author identity does not match the lease holder");
    }
    let collected;
    try {
      collected = collectPatch(current.dir, { baseCommit: current.base, permittedPaths: current.permittedPaths });
    } catch {
      return reject(entry, "leased workspace could not be inspected: produce a new candidate");
    }
    if (!collected.ok) return reject(entry, `leased workspace is not an eligible patch: ${collected.problem}`);
    if (collected.patchHash !== patchHash || collected.patch !== patch) return reject(entry, "patch is not the exact patch collected from the leased workspace");
    try {
      git(integration.dir, ["apply", "--check", "--binary", "-"], patch);
    } catch {
      return reject(entry, "conflicts with accepted integration: an eligible author must resolve it on a new lease");
    }
    git(integration.dir, ["apply", "--binary", "--index", "-"], patch);
    git(integration.dir, ["commit", "--quiet", "--no-verify", "-m", `integrate ${taskId} (${patchHash.slice(0, 12)})`]);
    head = git(integration.dir, ["rev-parse", "HEAD"]).trim();
    recordAuthor(provenance, { attemptId: attemptId ?? leaseId, identity: authorIdentity });
    submissions.push({ ...entry, id: `sub-${submissions.length + 1}`, families: [...authorIdentity.families], headAfter: head });
    current.state = "consumed";
    return { accepted: true, head };
  }

  // Freeze a combined candidate and test it as a whole. Earlier candidates stay frozen.
  function integrate({ checks }) {
    refuseIfClosed("integration");
    if (!submissions.length) throw new Error("nothing accepted to integrate");
    if (!Array.isArray(checks) || !checks.length) throw new Error("at least one combined check is required");
    const checkWorkspace = prepareWorkspace({ sourceRepo: integration.dir, baseCommit: head, root });
    owned.push(checkWorkspace.dir);
    const expectedHead = head;
    const expectedTree = git(integration.dir, ["rev-parse", "HEAD^{tree}"]).trim();
    const results = runChecks(checkWorkspace.dir, checks);
    const dirtyCheckWorkspace = git(checkWorkspace.dir, ["status", "--porcelain", "--untracked-files=all"]).trim();
    const checkedHead = git(checkWorkspace.dir, ["rev-parse", "HEAD"]).trim();
    const checkedTree = git(checkWorkspace.dir, ["rev-parse", "HEAD^{tree}"]).trim();
    const dirtyIntegration = git(integration.dir, ["status", "--porcelain", "--untracked-files=all"]).trim();
    const integrationHead = git(integration.dir, ["rev-parse", "HEAD"]).trim();
    const integrationTree = git(integration.dir, ["rev-parse", "HEAD^{tree}"]).trim();
    const integrationChanged = dirtyIntegration || integrationHead !== expectedHead || integrationTree !== expectedTree;
    if (dirtyCheckWorkspace || checkedHead !== expectedHead || checkedTree !== expectedTree || integrationChanged) {
      results.push({ command: "integration check workspace unchanged", exitCode: 1, timedOut: false, tests: null, passed: false, outputExcerpt: "checks modified or committed the clean candidate workspace" });
      if (integrationChanged) {
        try {
          git(integration.dir, ["reset", "--hard", expectedHead]);
          git(integration.dir, ["clean", "-fdx"]);
        } catch {}
      }
    }
    const candidate = {
      id: `candidate-${candidates.length + 1}`,
      baseCommit: integration.baseCommit,
      headCommit: head,
      tree: git(integration.dir, ["rev-parse", "HEAD^{tree}"]).trim(),
      includes: submissions.map((item) => item.id),
      authorFamilies: [...relevantFamilies(provenance)].sort(),
      checks: results,
      status: results.every((result) => result.passed) ? "combined-checks-passed" : "combined-checks-failed",
    };
    candidates.push(freezeDeep(structuredClone(candidate)));
    return candidate;
  }

  // Coverage of the final behavior must come from outside every incorporated author
  // and every coordinator.
  const reviewCoverage = (reviewerIdentity) => reviewEligibility(provenance, reviewerIdentity);

  function manifest() {
    return {
      format: "ai-os-integration-manifest-v1",
      baseCommit: integration.baseCommit,
      head,
      leases: leaseHistory.map(({ leaseId, taskId, holder, permittedPaths, base, state, reason }) => ({ leaseId, taskId, holder: structuredClone(holder), permittedPaths: [...permittedPaths], base, state, reason: reason ?? null })),
      submissions: submissions.map(({ id, taskId, patchHash, headAfter, families }) => ({ id, taskId, patchHash, headAfter, families: [...families] })),
      quarantine: quarantine.map(({ taskId, leaseId, patchHash, patch, reason }) => ({ taskId, leaseId, patchHash, patch, reason })),
      candidates: candidates.map((candidate) => structuredClone(candidate)),
      cleanup: { owner: "integration-lane", dirs: [...owned] },
    };
  }

  // On interruption: keep the manifest and every writer's uncommitted work as patches.
  function preserve(dir) {
    preservedDir = dir;
    fs.mkdirSync(path.join(dir, "patches"), { recursive: true });
    for (const record of leaseHistory) {
      if (!fs.existsSync(record.dir)) continue;
      git(record.dir, ["add", "-A"]);
      const patch = git(record.dir, ["diff", "--cached", "--binary", record.base]);
      if (patch) fs.writeFileSync(path.join(dir, "patches", `${record.leaseId}.patch`), patch);
    }
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest(), null, 2));
    return manifest();
  }

  function cleanup() {
    for (const dir of owned) fs.rmSync(dir, { recursive: true, force: true });
  }

  return { lease, release, revoke, submit, integrate, reviewCoverage, manifest, preserve, cleanup, head: () => head, candidates: () => candidates.map((item) => structuredClone(item)) };
}
