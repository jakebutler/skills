import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkSkillManifest,
  exportPreflight,
  measureSkills,
  readRegistry,
  renderSkillText,
  scanHostExposure,
  selectSkills,
  skillDigest,
  validateRegistry,
} from "../../scripts/skill-registry.mjs";

const registry = readRegistry();
const ids = (result) => result.selected.map((skill) => skill.id).sort();

// Real tree: digests, names, discovery coverage and removed-pack absence (SK13, SK17).
assert.deepEqual(validateRegistry(registry), []);
for (const removed of ["skills/gsd", "skills/openspec", "skills/bmad"]) {
  assert.ok(registry.removed.some((pack) => pack.paths.includes(removed)));
}
assert.ok(!registry.skills.some((entry) => /gsd|openspec|bmad/.test(entry.path)));

// SK01: backend-only Convex fix loads engineering + Convex guidance, no design/copy.
const backendFix = selectSkills(registry, {
  taskClass: "bug-fix",
  surfaces: ["backend"],
  stacks: ["convex"],
});
assert.deepEqual(ids(backendFix), ["convex", "diagnose", "tdd"]);

// SK02: landing page with supplied copy gets UI guidance but no copywriting rewrite.
const landingSupplied = selectSkills(registry, {
  taskClass: "implement",
  surfaces: ["ui", "copy"],
  copy: "supplied",
});
assert.deepEqual(ids(landingSupplied), ["impeccable", "tdd"]);
const landingAuthored = selectSkills(registry, {
  taskClass: "implement",
  surfaces: ["ui", "copy"],
  copy: "author",
});
assert.deepEqual(ids(landingAuthored), ["copywriting", "impeccable", "tdd"]);

// SK04: ordinary planning selects Matt Pocock guidance without a grill/issue ceremony.
const plan = selectSkills(registry, { taskClass: "plan", surfaces: ["backend"] });
assert.deepEqual(ids(plan), ["to-plan"]);
const requestedGrill = selectSkills(registry, {
  taskClass: "plan",
  surfaces: ["backend"],
  requested: ["grill-me"],
});
assert.deepEqual(ids(requestedGrill), ["grill-me", "to-plan"]);

// SK10: install/network effects only in explicit bootstrap; issue writes only on request.
const implementConvex = selectSkills(registry, { taskClass: "implement", stacks: ["convex"], surfaces: ["backend"] });
assert.ok(!ids(implementConvex).includes("convex-quickstart"));
const bootstrap = selectSkills(registry, { taskClass: "bootstrap", stacks: ["convex"], surfaces: ["backend"] });
assert.ok(ids(bootstrap).includes("convex-quickstart"));
assert.ok(!ids(bootstrap).includes("convex-setup-auth"), "auth setup needs an explicit request even in bootstrap");
const authBootstrap = selectSkills(registry, {
  taskClass: "bootstrap",
  stacks: ["convex"],
  surfaces: ["backend"],
  requested: ["convex-setup-auth"],
});
assert.ok(ids(authBootstrap).includes("convex-setup-auth"));
const quickstartOutsideBootstrap = selectSkills(registry, {
  taskClass: "implement",
  stacks: ["convex"],
  requested: ["convex-quickstart"],
});
assert.match(
  quickstartOutsideBootstrap.rejected.find((item) => item.id === "convex-quickstart").reason,
  /bootstrap/,
);
assert.ok(!ids(plan).includes("to-issues"));
const authOutsideBootstrap = selectSkills(registry, {
  taskClass: "implement",
  stacks: ["convex"],
  requested: ["convex-setup-auth"],
});
assert.match(authOutsideBootstrap.rejected.find((item) => item.id === "convex-setup-auth").reason, /bootstrap/);
const migration = selectSkills(registry, { taskClass: "migration", stacks: ["convex"], surfaces: ["backend"] });
assert.deepEqual(
  migration.selected.find((skill) => skill.id === "convex-migration-helper").requiresPermission,
  ["install", "network", "deployment-write"],
  "mentioned deployment commands are surfaced for the dispatcher, not granted",
);

// SK06/SK07/SK16: requested non-eligible, out-of-profile, removed or unknown skills never load.
const hostile = selectSkills(registry, {
  taskClass: "implement",
  surfaces: ["ui"],
  requested: ["gsd", "openspec-apply", "bmad-brainstorming", "codex-review", "glm-frontend-patch-runner", "totally-new-skill"],
  profile: "do-open-only",
});
assert.deepEqual(hostile.blocked.map((item) => item.id).sort(), [
  "bmad-brainstorming",
  "gsd",
  "openspec-apply",
  "totally-new-skill",
]);
assert.match(hostile.rejected.find((item) => item.id === "codex-review").reason, /blocked/);
assert.match(hostile.rejected.find((item) => item.id === "glm-frontend-patch-runner").reason, /experiment/);
assert.ok(!ids(hostile).some((id) => ["gsd", "codex-review", "glm-frontend-patch-runner"].includes(id)));
assert.equal(hostile.policyAuthority, "dispatcher");
for (const entry of registry.skills.filter((skill) => (skill.effects ?? []).includes("external-model"))) {
  assert.notEqual(entry.status, "eligible", `${entry.id} would launch an external model`);
}
assert.throws(() => selectSkills(registry, { taskClass: "implement", profile: "anything-goes" }), /unknown profile/);

// SK18: a stale manifest cannot reactivate removed or changed skills.
const tdd = registry.skills.find((entry) => entry.id === "tdd");
assert.deepEqual(checkSkillManifest(registry, { skills: [{ id: "tdd", digest: tdd.digest }] }), []);
const stale = checkSkillManifest(registry, {
  skills: [{ id: "gsd" }, { id: "openspec-apply" }, { id: "tdd", digest: "sha256:old" }, { id: "codex-review" }],
});
assert.equal(stale.length, 5);
assert.ok(stale.some((error) => /codex-review: status blocked/.test(error)));
assert.ok(stale.some((error) => /codex-review: manifest entry lacks a digest/.test(error)));
assert.match(checkSkillManifest(registry, { skills: [{ id: "tdd" }] }).join(), /lacks a digest/);
assert.match(stale[0], /cannot reactivate/);

// SK08: placeholders render with explicit bindings or fail preflight.
assert.equal(renderSkillText("run {{command_prefix}}audit", { command_prefix: "$" }), "run $audit");
assert.throws(() => renderSkillText("{{command_prefix}} {{scripts_path}}", { command_prefix: "$" }), /scripts_path/);
const impeccable = registry.skills.find((entry) => entry.id === "impeccable");
assert.equal(exportPreflight(impeccable, "codex").ok, false);
assert.equal(
  exportPreflight(
    { ...impeccable, render: { ...impeccable.render, hostBindings: { codex: { command_prefix: "$" } } } },
    "codex",
  ).ok,
  false,
);
assert.equal(exportPreflight(tdd, "opencode").ok, true);
const fullBindings = Object.fromEntries(impeccable.render.placeholders.map((key) => [key, "x"]));
assert.ok(impeccable.render.placeholders.includes("model"), "placeholders come from every source file");
assert.match(
  exportPreflight({ ...impeccable, render: { ...impeccable.render, hostBindings: { codex: fullBindings } } }, "codex").reason,
  /NOTICE/,
  "missing attribution blocks export even with complete bindings",
);
const fourKeyBindings = { command_prefix: "$", scripts_path: "x", ask_instruction: "x", command_hint: "x" };
assert.match(
  exportPreflight(
    { ...impeccable, exportBlockers: [], render: { ...impeccable.render, hostBindings: { codex: fourKeyBindings } } },
    "codex",
  ).reason,
  /available_commands/,
);

// Synthetic tree for failure modes that the real tree must not exhibit.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-skill-registry-"));
try {
  const skillDir = path.join(temp, "skills/pack/demo");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: demo\n---\nbody\n");
  const demo = {
    id: "demo",
    name: "demo",
    path: "skills/pack/demo",
    status: "eligible",
    activation: "auto",
    applicability: { taskClasses: ["implement"] },
    provenance: { ownership: "custom", license: null },
    digest: skillDigest(temp, "skills/pack/demo"),
  };
  const synthetic = { schemaVersion: 1, discoveryRoots: ["skills"], removed: [], skills: [demo] };
  assert.deepEqual(validateRegistry(synthetic, { repoRoot: temp }), []);

  assert.equal(selectSkills(synthetic, { taskClass: "implement" }, { repoRoot: temp }).selected.length, 1);

  // SK13: unexpected source change fails integrity, and selection refuses to load it.
  fs.appendFileSync(path.join(skillDir, "SKILL.md"), "silently refreshed\n");
  assert.match(validateRegistry(synthetic, { repoRoot: temp }).join("\n"), /digest changed/);
  assert.throws(() => selectSkills(synthetic, { taskClass: "implement" }, { repoRoot: temp }), /digest changed/);
  demo.digest = skillDigest(temp, "skills/pack/demo");

  // Undeclared install/deployment instructions and placeholders are registry drift.
  fs.appendFileSync(path.join(skillDir, "SKILL.md"), "Run `npm install left-pad` then `npx convex deploy`. {{host}}\n");
  demo.digest = skillDigest(temp, "skills/pack/demo");
  demo.effects = ["read", "install", "network", "deployment-write"];
  demo.render = { placeholders: ["host"] };
  assert.deepEqual(validateRegistry(synthetic, { repoRoot: temp }), [], "declared effects and placeholders validate");
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: demo\n---\nOnly `npx convex dev` here.\n");
  demo.digest = skillDigest(temp, "skills/pack/demo");
  demo.render = undefined;
  demo.effects = ["read", "network", "deployment-write"];
  assert.deepEqual(validateRegistry(synthetic, { repoRoot: temp }), [], "the project's own convex CLI is not an install");
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: demo\n---\nFallback: `npx -y convex@latest insights`.\n");
  demo.digest = skillDigest(temp, "skills/pack/demo");
  assert.match(validateRegistry(synthetic, { repoRoot: temp }).join("\n"), /instructs install/, "flagged/versioned npx downloads");
  demo.effects = ["read"];
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: demo\n---\nRun `npm install left-pad` then `npx convex deploy`. {{host}}\n");
  demo.digest = skillDigest(temp, "skills/pack/demo");
  const drift = validateRegistry(synthetic, { repoRoot: temp }).join("\n");
  assert.match(drift, /instructs install/);
  assert.match(drift, /instructs deployment-write/);
  assert.match(drift, /render\.placeholders/);
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: demo\n---\nbody\n");
  demo.digest = skillDigest(temp, "skills/pack/demo");

  // Policy keys are rejected: a skill cannot waive review or change the coordinator.
  const waiver = { ...synthetic, skills: [{ ...demo, waivesReview: true, coordinator: "anything" }] };
  const waiverErrors = validateRegistry(waiver, { repoRoot: temp }).join("\n");
  assert.match(waiverErrors, /waivesReview/);
  assert.match(waiverErrors, /coordinator/);

  // SK17: a removed pack restored on disk, or an unregistered skill, fails validation.
  fs.mkdirSync(path.join(temp, "skills/gsd"), { recursive: true });
  fs.writeFileSync(path.join(temp, "skills/gsd/SKILL.md"), "---\nname: gsd\n---\n");
  const withRemoved = { ...synthetic, removed: [{ id: "gsd", decision: "D23", paths: ["skills/gsd"] }] };
  const removedErrors = validateRegistry(withRemoved, { repoRoot: temp }).join("\n");
  assert.match(removedErrors, /still present at skills\/gsd/);
  assert.match(removedErrors, /unregistered skill at skills\/gsd/);
  const relabeled = { ...withRemoved, skills: [demo, { ...demo, id: "gsd", path: "skills/gsd", name: "gsd", status: "reference", statusReason: "x" }] };
  assert.match(validateRegistry(relabeled, { repoRoot: temp }).join("\n"), /cannot be relabeled/);

  // Duplicate eligible names are ambiguous discovery.
  const dupDir = path.join(temp, "skills/pack/demo-copy");
  fs.mkdirSync(dupDir, { recursive: true });
  fs.writeFileSync(path.join(dupDir, "SKILL.md"), "---\nname: demo\n---\n");
  const duplicate = {
    ...synthetic,
    skills: [demo, { ...demo, id: "demo-copy", path: "skills/pack/demo-copy", digest: skillDigest(temp, "skills/pack/demo-copy") }],
  };
  assert.match(validateRegistry(duplicate, { repoRoot: temp }).join("\n"), /not unique/);

  // SK09: host discovery exposure is reported, not deleted.
  const hostDir = path.join(temp, "host-skills");
  fs.mkdirSync(path.join(hostDir, "bmad-brainstorming"), { recursive: true });
  fs.mkdirSync(path.join(hostDir, "codex-review"), { recursive: true });
  fs.mkdirSync(path.join(hostDir, "tdd"), { recursive: true });
  const exposure = scanHostExposure(registry, [hostDir, path.join(temp, "missing")]);
  assert.deepEqual(exposure.map((item) => `${item.kind}:${item.name}`).sort(), [
    "not-eligible:codex-review",
    "removed:bmad-brainstorming",
  ]);
  assert.ok(fs.existsSync(path.join(hostDir, "bmad-brainstorming")), "scan must not uninstall");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

// The runtime module (shipped to consumers) is the single implementation behind the
// workspace wrapper; its vocabulary and repo-root-explicit API behave the same.
import * as runtimeSkills from "../../packages/runtime/src/skills.mjs";
{
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const direct = runtimeSkills.readSkillRegistry(path.join(repoRoot, "ai-os/skills/registry.json"));
  assert.deepEqual(runtimeSkills.validateSkillRegistry(direct, { repoRoot }), []);
  assert.deepEqual(runtimeSkills.SKILL_PROFILES, ["codex-do", "do-open-only"]);
  for (const entry of direct.skills) {
    assert.ok(runtimeSkills.REGISTRY_STATUSES.includes(entry.status));
    for (const taskClass of entry.applicability?.taskClasses ?? []) assert.ok(runtimeSkills.TASK_CLASSES.includes(taskClass));
    for (const surface of entry.applicability?.surfaces ?? []) assert.ok(runtimeSkills.SURFACES.includes(surface));
    for (const mode of entry.applicability?.copyModes ?? []) assert.ok(runtimeSkills.COPY_MODES.includes(mode));
    for (const effect of [...(entry.effects ?? []), ...(entry.mentionedEffects ?? [])]) assert.ok(runtimeSkills.EFFECTS.includes(effect));
  }
  assert.ok(runtimeSkills.skillPlaceholders(repoRoot, "skills/impeccable").includes("command_prefix"));
  assert.ok(runtimeSkills.detectEffects(repoRoot, "skills/convex/convex-quickstart").includes("install"));
}

// Instruction size is measured for every eligible body.
const sizes = measureSkills(registry);
assert.equal(sizes.length, registry.skills.filter((entry) => entry.status === "eligible").length);
assert.ok(sizes.every((size) => size.lines > 0 && size.bytes > 0));

console.log(`skill registry fixtures passed (${registry.skills.length} registered, ${sizes.length} eligible)`);
