import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildInstructionManifest,
  fragmentDigest,
  globToRegExp,
  INSTRUCTIONS_DIR,
  loadInstructionRegistry,
  measureAutoLoaded,
  renderFragment,
  selectInstructions,
  validateInstructionRegistry,
  validateManifest,
} from "../../packages/runtime/src/index.mjs";
import { readRegistry, selectSkills } from "../../scripts/skill-registry.mjs";

const workspace = path.resolve(import.meta.dirname, "../..");
const { registry, texts } = loadInstructionRegistry();
const templateText = fs.readFileSync(path.join(workspace, "root/AGENTS.template.md"), "utf8");
// Instance bindings for every placeholder in the root and fragments.
const bindings = Object.fromEntries(
  [...new Set([templateText, ...Object.values(texts)].join("\n").match(/\{\{[A-Z_]+\}\}/g))].map((token) => [token.slice(2, -2), `bound-${token.slice(2, -2).toLowerCase()}`]),
);
const rootText = renderFragment(templateText, bindings).text;
const claudeText = fs.readFileSync(path.join(workspace, "root/CLAUDE.template.md"), "utf8");
const ids = (task) => selectInstructions(registry, task).selected.map((item) => item.id).sort();

assert.deepEqual(validateInstructionRegistry(registry, texts), []);
assert.ok(fs.existsSync(path.join(INSTRUCTIONS_DIR, "registry.json")));

// The root is within its physical-line cap, and so is everything auto-loaded.
const auto = measureAutoLoaded({
  files: { "AGENTS.md": rootText, "CLAUDE.md": claudeText },
  entry: "CLAUDE.md",
  allowImports: ["AGENTS.md"],
  budgetBytes: registry.budgets.autoLoadMaxBytes,
  maxRootLines: registry.budgets.rootMaxLines,
});
assert.deepEqual(auto.errors, []);
assert.ok(auto.lines["AGENTS.md"] <= 200);
assert.deepEqual(measureAutoLoaded({ files: { "AGENTS.md": rootText }, entry: "AGENTS.md", budgetBytes: registry.budgets.autoLoadMaxBytes, maxRootLines: 200 }).errors, []);
// A giant unconditional import cannot defeat the cap.
const giant = measureAutoLoaded({
  files: { "CLAUDE.md": "@AGENTS.md\n@docs/manual.md\n", "AGENTS.md": rootText, "docs/manual.md": "x\n".repeat(5_000) },
  entry: "CLAUDE.md",
  allowImports: ["AGENTS.md", "docs/manual.md"],
  budgetBytes: registry.budgets.autoLoadMaxBytes,
  maxRootLines: 200,
});
assert.ok(giant.errors.some((error) => /docs\/manual\.md has 5000 physical lines/.test(error)));
assert.ok(measureAutoLoaded({ files: { "CLAUDE.md": "@secret-manual.md\n" }, entry: "CLAUDE.md", allowImports: ["AGENTS.md"], budgetBytes: 1e6, maxRootLines: 200 }).errors.some((error) => /not an allowed automatic import/.test(error)));

// Mandatory rules are present for every task, however irrelevant they look.
for (const task of [{ taskClass: "investigate" }, { taskClass: "copy", surfaces: ["copy"] }, {}]) {
  const selected = ids(task);
  assert.ok(selected.includes("work-loop") && selected.includes("ceremony"), JSON.stringify(task));
}

// Auth, migration and UI tasks load their scoped fragments; irrelevant ones stay absent.
assert.ok(ids({ taskClass: "bug-fix", paths: ["convex/auth/session.ts"] }).includes("auth"));
assert.ok(ids({ taskClass: "bug-fix", paths: ["convex/auth/session.ts"] }).includes("convex-backend"));
const migration = selectInstructions(registry, { taskClass: "refactor", paths: ["db/migrations/0003_add_slug.ts"] });
assert.ok(migration.selected.some((item) => item.id === "migrations" && item.reasons.some((reason) => /matches \*\*\/migrations/.test(reason))));
assert.ok(migration.selected.some((item) => item.id === "verification"));
const ui = ids({ taskClass: "implement", surfaces: ["ui"], copy: "supplied", paths: ["app/page.tsx"] });
assert.ok(ui.includes("ui") && ui.includes("supplied-copy"));
assert.ok(!ui.includes("auth") && !ui.includes("migrations") && !ui.includes("convex-backend"));
const backendOnly = ids({ taskClass: "bug-fix", stacks: ["convex"], surfaces: ["backend"], paths: ["convex/tasks.ts"] });
assert.ok(!backendOnly.includes("ui") && !backendOnly.includes("supplied-copy"));
assert.ok(ids({ taskClass: "implement", lab: { campaign: "c", arm: "A", trial: "t" } }).includes("lab-participant"));
assert.equal(globToRegExp("**/migrations/**").test("migrations/x.ts"), true);
assert.equal(globToRegExp("app/**").test("apps/x"), false);

// The manifest records digests, sizes and skills, within budget.
const skillRegistry = readRegistry();
const task = { taskClass: "implement", surfaces: ["ui", "copy"], copy: "supplied", paths: ["app/page.tsx"], roles: ["coordinator"] };
const skills = selectSkills(skillRegistry, { taskClass: "implement", surfaces: ["ui", "copy"], copy: "supplied" }).selected.map(({ id, digest }) => ({ id, digest }));
const manifest = buildInstructionManifest({ registry, texts, rootText, task, skills, bindings });
assert.equal(manifest.ok, true, manifest.errors.join("; "));
assert.ok(manifest.fragments.every((fragment) => !/\{\{/.test(fragment.text)), "fragments are rendered with instance values");
assert.match(manifest.fragments.find((fragment) => fragment.id === "verification").text, /bound-test_command/);
// Unbound instance values, an unrendered root and a missing skill selection fail.
assert.match(buildInstructionManifest({ registry, texts, rootText, task, skills }).errors.join(), /unbound instance values/);
assert.match(buildInstructionManifest({ registry, texts, rootText: templateText, task, skills, bindings }).errors.join(), /root instructions still contain placeholders/);
assert.match(buildInstructionManifest({ registry, texts, rootText, task, bindings }).errors.join(), /skill selection was not run/);
assert.deepEqual(manifest.skills.map((skill) => skill.id).sort(), ["impeccable", "tdd"]);
assert.ok(manifest.fragments.every((fragment) => fragment.digest === fragmentDigest(texts[fragment.id])));
assert.ok(manifest.totals.bytes <= registry.budgets.manifestMaxBytes);
assert.deepEqual(validateManifest(manifest, registry, texts, { rootText, bindings }), []);
assert.match(validateManifest(manifest, registry, texts, { bindings }).join(), /current root instructions are required/);
assert.match(validateManifest(manifest, registry, texts, { rootText: `${rootText}\nnew rule\n`, bindings }).join(), /root instructions changed/);
assert.match(validateManifest(manifest, registry, texts, { rootText, bindings: { ...bindings, TEST_COMMAND: "pnpm test" } }).join(), /renders differently/);
// A newly applicable fragment (same registry version) forces a rebuild.
const widened = structuredClone(registry);
widened.fragments.find((fragment) => fragment.id === "auth").mandatory = true;
assert.match(validateManifest(manifest, widened, texts, { rootText, bindings }).join(), /applicable fragments changed/);

// Revoked, changed or missing rules cannot be silently reused.
const revoked = structuredClone(registry);
revoked.fragments.find((fragment) => fragment.id === "ui").status = "revoked";
assert.match(validateManifest(manifest, revoked, texts, { rootText, bindings }).join(), /ui was revoked/);
assert.match(selectInstructions(revoked, task).errors.join(), /ui applies but is revoked/);
assert.match(validateManifest(manifest, registry, { ...texts, ui: `${texts.ui}\nnew rule\n` }, { rootText, bindings }).join(), /ui changed/);
assert.match(buildInstructionManifest({ registry, texts: { ...texts, ui: null }, rootText, task, skills, bindings }).errors.join(), /ui: file missing/);
assert.match(validateManifest(manifest, { ...registry, version: "2" }, texts, { rootText, bindings }).join(), /registry changed/);

// Unknown helpers and conflicts are reported, not guessed.
const broken = structuredClone(registry);
broken.fragments.find((fragment) => fragment.id === "ui").requires = ["design-system-9"];
assert.match(validateInstructionRegistry(broken, texts).join(), /unknown fragment design-system-9/);
assert.match(selectInstructions(broken, task).errors.join(), /requires unavailable fragment design-system-9/);
const conflicting = structuredClone(registry);
conflicting.fragments.find((fragment) => fragment.id === "ui").conflicts = ["supplied-copy"];
assert.match(selectInstructions(conflicting, task).errors.join(), /ui conflicts with supplied-copy/);

// Fragments carry guidance, never authority.
const minting = structuredClone(registry);
minting.fragments[0].grantsPermissions = ["deploy"];
assert.match(validateInstructionRegistry(minting, texts).join(), /cannot declare grantsPermissions/);
assert.match(validateInstructionRegistry(registry, { ...texts, auth: "edited\n" }).join(), /auth: content changed/);

// An oversized root fails the manifest.
assert.match(buildInstructionManifest({ registry, texts, rootText: "x\n".repeat(201), task, skills, bindings }).errors.join(), /201 lines/);
// An invalid registry fails manifest construction instead of silently omitting guidance.
const typo = structuredClone(registry);
typo.fragments.find((fragment) => fragment.id === "ui").when = { pathz: ["**/*.tsx"] };
assert.match(buildInstructionManifest({ registry: typo, texts, rootText, task, skills, bindings }).errors.join(), /unknown predicate pathz/);

// The root references only commands that exist: exercise `ai-os instructions`.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-instructions-"));
try {
  fs.writeFileSync(path.join(temp, "AGENTS.md"), rootText);
  fs.mkdirSync(path.join(temp, ".ai"));
  fs.writeFileSync(path.join(temp, ".ai/ai-os.json"), JSON.stringify({ instructionBindings: bindings }));
  const withRegistry = () =>
    fs.writeFileSync(path.join(temp, ".ai/ai-os.json"), JSON.stringify({ instructionBindings: bindings, skillRegistry: { registry: path.join(workspace, "skills/registry.json"), root: path.resolve(workspace, "..") } }));
  const cli = path.join(workspace, "packages/runtime/bin/ai-os.mjs");
  const run = (args) => spawnSync(process.execPath, [cli, "instructions", ...args], { cwd: temp, encoding: "utf8" });
  const skillArgs = ["--skill-registry", path.join(workspace, "skills/registry.json"), "--skill-root", path.resolve(workspace, "..")];
  const uiTask = JSON.stringify({ taskClass: "implement", surfaces: ["ui", "copy"], copy: "supplied", paths: ["app/page.tsx"] });
  const ok = run(["--task", uiTask, ...skillArgs]);
  assert.equal(ok.status, 0, ok.stdout.slice(-800));
  const cliManifest = JSON.parse(ok.stdout);
  assert.deepEqual(cliManifest.skills.map((skill) => skill.id).sort(), ["impeccable", "tdd"], "the CLI selects and digest-checks skills itself");
  assert.equal(run(["--task", uiTask]).status, 1, "skill selection is required unless configured or explicitly disabled");
  // The documented startup form works once the project config names the registry.
  withRegistry();
  const documented = run(["--task", uiTask]);
  assert.equal(documented.status, 0, documented.stdout.slice(-600));
  assert.deepEqual(JSON.parse(documented.stdout).skills.map((skill) => skill.id).sort(), ["impeccable", "tdd"]);
  // An explicitly requested skill that is not eligible is an error.
  const rejectedRequest = run(["--task", JSON.stringify({ taskClass: "review", requestedSkills: ["codex-review"] })]);
  assert.equal(rejectedRequest.status, 1);
  assert.match(JSON.parse(rejectedRequest.stdout).errors.join(), /requested skill codex-review not loaded/);
  assert.equal(run(["--task", JSON.stringify({ taskClass: "migration" }), "--no-skills"]).status, 0);
  assert.equal(run(["--task", JSON.stringify({ taskClass: "implement", requestedSkills: ["gsd"] }), ...skillArgs]).status, 1, "removed skills are blockers");
  // Disallowed imports are rejected without being read.
  fs.writeFileSync(path.join(temp, "CLAUDE.md"), "@AGENTS.md\n@/dev/zero\n");
  const devZero = run(["--task", "{}", "--no-skills"]);
  assert.equal(devZero.status, 1);
  assert.match(JSON.parse(devZero.stdout).errors.join(), /\/dev\/zero, which is not an allowed automatic import/);
  // A Claude adapter that does not import the root does not hide an oversized root.
  fs.writeFileSync(path.join(temp, "CLAUDE.md"), "# adapter only\n");
  fs.writeFileSync(path.join(temp, "AGENTS.md"), `${rootText}${"x".repeat(20_000)}\n`);
  const oversizedRoot = run(["--task", "{}", "--no-skills"]);
  assert.equal(oversizedRoot.status, 1);
  assert.match(JSON.parse(oversizedRoot.stdout).errors.join(), /automatic context is \d+ bytes/);
  fs.writeFileSync(path.join(temp, "AGENTS.md"), rootText);
  // The adapter and its imports are measured against the auto-load budget.
  fs.writeFileSync(path.join(temp, "CLAUDE.md"), "@AGENTS.md\n@docs/manual.md\n");
  fs.mkdirSync(path.join(temp, "docs"));
  fs.writeFileSync(path.join(temp, "docs/manual.md"), "x\n".repeat(5_000));
  const bloated = run(["--task", "{}", "--no-skills"]);
  assert.equal(bloated.status, 1);
  assert.match(JSON.parse(bloated.stdout).errors.join(), /not an allowed automatic import/);
  fs.rmSync(path.join(temp, "CLAUDE.md"));
  fs.writeFileSync(path.join(temp, "AGENTS.md"), "x\n".repeat(250));
  assert.equal(run(["--task", "{}", "--no-skills"]).status, 1);
  fs.rmSync(path.join(temp, "AGENTS.md"));
  assert.equal(run(["--task", "{}", "--no-skills"]).status, 1);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
for (const command of templateText.matchAll(/`ai-os ([a-z]+)[^`]*`/g)) {
  assert.ok(["binding", "instructions", "version"].includes(command[1]), `root references unimplemented command ai-os ${command[1]}`);
}

console.log(`instruction fixtures passed (root ${auto.lines["AGENTS.md"]} lines, auto-loaded ${auto.bytes} bytes)`);
