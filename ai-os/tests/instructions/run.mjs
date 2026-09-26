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
  selectInstructions,
  validateInstructionRegistry,
  validateManifest,
} from "../../packages/runtime/src/index.mjs";
import { readRegistry, selectSkills } from "../../scripts/skill-registry.mjs";

const workspace = path.resolve(import.meta.dirname, "../..");
const { registry, texts } = loadInstructionRegistry();
const rootText = fs.readFileSync(path.join(workspace, "root/AGENTS.template.md"), "utf8");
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
const manifest = buildInstructionManifest({ registry, texts, rootText, task, skills });
assert.equal(manifest.ok, true, manifest.errors.join("; "));
assert.deepEqual(manifest.skills.map((skill) => skill.id).sort(), ["impeccable", "tdd"]);
assert.ok(manifest.fragments.every((fragment) => fragment.digest === fragmentDigest(texts[fragment.id])));
assert.ok(manifest.totals.bytes <= registry.budgets.manifestMaxBytes);
assert.deepEqual(validateManifest(manifest, registry, texts), []);

// Revoked, changed or missing rules cannot be silently reused.
const revoked = structuredClone(registry);
revoked.fragments.find((fragment) => fragment.id === "ui").status = "revoked";
assert.match(validateManifest(manifest, revoked, texts).join(), /ui was revoked/);
assert.match(selectInstructions(revoked, task).errors.join(), /ui applies but is revoked/);
assert.match(validateManifest(manifest, registry, { ...texts, ui: `${texts.ui}\nnew rule\n` }).join(), /ui changed/);
assert.match(buildInstructionManifest({ registry, texts: { ...texts, ui: null }, rootText, task }).errors.join(), /ui: file missing/);
assert.match(validateManifest(manifest, { ...registry, version: "2" }, texts).join(), /registry changed/);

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
assert.match(buildInstructionManifest({ registry, texts, rootText: "x\n".repeat(201), task }).errors.join(), /201 lines/);

// The root references only commands that exist: exercise `ai-os instructions`.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-instructions-"));
try {
  fs.writeFileSync(path.join(temp, "AGENTS.md"), rootText);
  const cli = path.join(workspace, "packages/runtime/bin/ai-os.mjs");
  const ok = spawnSync(process.execPath, [cli, "instructions", "--task", JSON.stringify({ taskClass: "migration" })], { cwd: temp, encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(JSON.parse(ok.stdout).fragments.some((fragment) => fragment.id === "migrations"));
  fs.writeFileSync(path.join(temp, "AGENTS.md"), "x\n".repeat(250));
  assert.equal(spawnSync(process.execPath, [cli, "instructions", "--task", "{}"], { cwd: temp, encoding: "utf8" }).status, 1);
  fs.rmSync(path.join(temp, "AGENTS.md"));
  assert.equal(spawnSync(process.execPath, [cli, "instructions", "--task", "{}"], { cwd: temp, encoding: "utf8" }).status, 1);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
for (const command of rootText.matchAll(/`ai-os ([a-z]+)[^`]*`/g)) {
  assert.ok(["binding", "instructions", "version"].includes(command[1]), `root references unimplemented command ai-os ${command[1]}`);
}

console.log(`instruction fixtures passed (root ${auto.lines["AGENTS.md"]} lines, auto-loaded ${auto.bytes} bytes)`);
