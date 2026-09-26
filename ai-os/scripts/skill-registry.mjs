#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REGISTRY_STATUSES = ["eligible", "reference", "experiment", "blocked"];
export const TASK_CLASSES = [
  "implement",
  "bug-fix",
  "refactor",
  "review",
  "investigate",
  "plan",
  "migration",
  "performance",
  "bootstrap",
  "design",
  "copy",
];
export const SURFACES = ["backend", "ui", "copy", "docs", "infra"];
export const COPY_MODES = ["none", "supplied", "author", "edit"];
export const PROFILES = ["codex-do", "do-open-only"];

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

// Effects that routine selection must never trigger implicitly.
const EXPLICIT_ONLY_EFFECTS = new Set(["github-write", "host-config"]);
const BOOTSTRAP_ONLY_EFFECTS = new Set(["install", "network"]);
const OUT_OF_PROFILE_EFFECTS = new Set(["external-model"]);
export const EFFECTS = [
  "read",
  "write-project",
  "install",
  "network",
  "deployment-read",
  "deployment-write",
  "github-write",
  "host-config",
  "external-model",
];
// Command families a skill body can instruct. Each detected family must be declared
// in `effects` (gates selection) or `mentionedEffects` (returned, never granted).
const EFFECT_PATTERNS = [
  // `npx convex ...` runs the project's installed CLI; any other package, a pinned
  // version (`convex@latest`) or flags before the package (`npx -y`) can download.
  ["install", /\b(?:npm (?:install|i)|pnpm add|yarn add|bun add)\s|\bnpx\s+(?:-{1,2}[a-z-]+\s+)*(?!convex[\s`'")]|convex$)[@a-z]/m],
  ["network", /\bnpx\s+(?:-{1,2}[a-z-]+\s+)*[@a-z]|\bcurl\s|\bwget\s/],
  ["deployment-write", /\bconvex (?:dev|deploy|run|import)\b/],
  ["deployment-read", /\bconvex (?:insights|logs|data|env list)\b/],
  ["github-write", /\bgh (?:issue|pr) (?:create|edit|comment)\b/],
];
// A registry entry describes guidance; it cannot carry policy authority.
const FORBIDDEN_ENTRY_KEYS = [
  "waivesReview",
  "reviewPolicy",
  "coordinator",
  "permissions",
  "grantsTools",
  "modelRoute",
  "profileOverride",
];

const here = path.dirname(fileURLToPath(import.meta.url));
export const defaultRepoRoot = path.resolve(here, "../..");
export const defaultRegistryPath = path.resolve(here, "../skills/registry.json");

export function readRegistry(registryPath = defaultRegistryPath) {
  return JSON.parse(fs.readFileSync(registryPath, "utf8"));
}

function listFiles(directory) {
  const files = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === ".DS_Store") continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(directory);
  return files.sort();
}

export function skillDigest(repoRoot, skillPath) {
  const directory = path.join(repoRoot, skillPath);
  const hash = crypto.createHash("sha256");
  for (const file of listFiles(directory)) {
    hash.update(path.relative(directory, file).split(path.sep).join("/"));
    hash.update("\0");
    hash.update(fs.readFileSync(file));
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

function frontmatterName(text) {
  const match = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!match) return null;
  const name = /^name:\s*(.+)$/m.exec(match[1]);
  return name ? name[1].trim().replace(/^["']|["']$/g, "") : null;
}

function discoverSkillFiles(repoRoot, roots) {
  const found = [];
  for (const root of roots) {
    const directory = path.join(repoRoot, root);
    if (!fs.existsSync(directory)) continue;
    for (const file of listFiles(directory)) {
      const base = path.basename(file);
      if (base === "SKILL.md" || base === "SKILL.template.md") {
        found.push(path.relative(repoRoot, path.dirname(file)).split(path.sep).join("/"));
      }
    }
  }
  return found;
}

function textFiles(repoRoot, skillPath) {
  return listFiles(path.join(repoRoot, skillPath)).filter((file) =>
    /\.(?:md|mjs|js|ts|json|txt|ya?ml|sh)$/i.test(file),
  );
}

export function skillPlaceholders(repoRoot, skillPath) {
  const found = new Set();
  for (const file of textFiles(repoRoot, skillPath)) {
    for (const match of fs.readFileSync(file, "utf8").matchAll(PLACEHOLDER)) found.add(match[1]);
  }
  return [...found].sort();
}

export function detectEffects(repoRoot, skillPath) {
  const found = new Set();
  for (const file of textFiles(repoRoot, skillPath)) {
    const text = fs.readFileSync(file, "utf8");
    for (const [effect, pattern] of EFFECT_PATTERNS) if (pattern.test(text)) found.add(effect);
  }
  return [...found].sort();
}

function isWithin(child, parent) {
  return child === parent || child.startsWith(`${parent}/`);
}

export function validateRegistry(registry, { repoRoot = defaultRepoRoot, checkDigests = true } = {}) {
  const errors = [];
  if (registry.schemaVersion !== 1) errors.push("schemaVersion must be 1");
  const ids = new Set();
  const eligibleNames = new Map();
  const removedPaths = (registry.removed ?? []).flatMap((pack) => pack.paths);

  for (const pack of registry.removed ?? []) {
    if (!pack.id || !pack.decision || !Array.isArray(pack.paths) || pack.paths.length === 0) {
      errors.push(`removed pack ${pack.id ?? "?"} needs id, decision and paths`);
    }
    for (const removedPath of pack.paths ?? []) {
      if (fs.existsSync(path.join(repoRoot, removedPath))) {
        errors.push(`removed pack ${pack.id} still present at ${removedPath}`);
      }
    }
  }

  for (const entry of registry.skills ?? []) {
    const label = entry.id ?? "?";
    if (!entry.id) errors.push("skill entry lacks id");
    if (ids.has(entry.id)) errors.push(`duplicate skill id ${entry.id}`);
    ids.add(entry.id);
    if ((registry.removed ?? []).some((pack) => pack.id === entry.id || (pack.skillIds ?? []).includes(entry.id))) {
      errors.push(`${label}: removed pack cannot be relabeled as a registry skill`);
    }
    for (const key of FORBIDDEN_ENTRY_KEYS) {
      if (Object.hasOwn(entry, key)) errors.push(`${label}: skills cannot declare policy key ${key}`);
    }
    if (!REGISTRY_STATUSES.includes(entry.status)) errors.push(`${label}: invalid status ${entry.status}`);
    if (entry.status !== "eligible" && !entry.statusReason) errors.push(`${label}: non-eligible status needs statusReason`);
    if (!["auto", "on-request"].includes(entry.activation)) errors.push(`${label}: invalid activation`);
    for (const taskClass of entry.applicability?.taskClasses ?? []) {
      if (!TASK_CLASSES.includes(taskClass)) errors.push(`${label}: unknown task class ${taskClass}`);
    }
    for (const surface of entry.applicability?.surfaces ?? []) {
      if (!SURFACES.includes(surface)) errors.push(`${label}: unknown surface ${surface}`);
    }
    for (const mode of entry.applicability?.copyModes ?? []) {
      if (!COPY_MODES.includes(mode)) errors.push(`${label}: unknown copy mode ${mode}`);
    }
    if (!entry.provenance?.ownership) errors.push(`${label}: provenance.ownership required`);
    if (!entry.provenance || !Object.hasOwn(entry.provenance, "license")) {
      errors.push(`${label}: provenance.license required (null when unverified)`);
    }
    if (removedPaths.some((removed) => isWithin(entry.path, removed))) {
      errors.push(`${label}: path is inside a removed pack`);
    }
    const directory = path.join(repoRoot, entry.path ?? "");
    const bodyFile = path.join(directory, entry.entryFile ?? "SKILL.md");
    if (!entry.path || !fs.existsSync(bodyFile)) {
      errors.push(`${label}: missing ${entry.entryFile ?? "SKILL.md"} at ${entry.path}`);
      continue;
    }
    const name = frontmatterName(fs.readFileSync(bodyFile, "utf8"));
    if (name !== entry.name) errors.push(`${label}: frontmatter name ${name} does not match ${entry.name}`);
    if (entry.status === "eligible") {
      if (eligibleNames.has(entry.name)) errors.push(`${label}: eligible name ${entry.name} is not unique`);
      eligibleNames.set(entry.name, entry.id);
    }
    if (checkDigests && entry.digest !== skillDigest(repoRoot, entry.path)) {
      errors.push(`${label}: source digest changed; review the diff and update the registry deliberately`);
    }
    const declared = new Set([...(entry.effects ?? []), ...(entry.mentionedEffects ?? [])]);
    for (const effect of declared) if (!EFFECTS.includes(effect)) errors.push(`${label}: unknown effect ${effect}`);
    for (const effect of detectEffects(repoRoot, entry.path)) {
      if (!declared.has(effect)) errors.push(`${label}: body instructs ${effect} but the registry does not declare it`);
    }
    const placeholders = skillPlaceholders(repoRoot, entry.path);
    const declaredPlaceholders = [...(entry.render?.placeholders ?? [])].sort();
    if (placeholders.join(",") !== declaredPlaceholders.join(",")) {
      errors.push(`${label}: render.placeholders [${declaredPlaceholders}] do not match source [${placeholders}]`);
    }
  }

  const registered = new Set((registry.skills ?? []).map((entry) => entry.path));
  for (const skillPath of discoverSkillFiles(repoRoot, registry.discoveryRoots ?? [])) {
    if (!registered.has(skillPath)) errors.push(`unregistered skill at ${skillPath}`);
  }
  return errors;
}

function intersects(left = [], right = []) {
  return left.some((value) => right.includes(value));
}

export function selectSkills(registry, request, { repoRoot = defaultRepoRoot } = {}) {
  const taskClass = request.taskClass;
  const surfaces = request.surfaces ?? [];
  const stacks = request.stacks ?? [];
  const copy = request.copy ?? "none";
  const profile = request.profile ?? "codex-do";
  const requested = new Set(request.requested ?? []);
  if (!TASK_CLASSES.includes(taskClass)) throw new Error(`unknown task class ${taskClass}`);
  if (!COPY_MODES.includes(copy)) throw new Error(`unknown copy mode ${copy}`);
  if (!PROFILES.includes(profile)) throw new Error(`unknown profile ${profile}`);

  const selected = [];
  const rejected = [];
  const blocked = [];

  for (const id of requested) {
    const removed = (registry.removed ?? []).find(
      (pack) => pack.id === id || (pack.skillIds ?? []).includes(id),
    );
    if (removed) blocked.push({ id, reason: `removed by ${removed.decision}; history is evidence, not permission` });
    else if (!(registry.skills ?? []).some((entry) => entry.id === id)) {
      blocked.push({ id, reason: "not in the registry; task text cannot install or enable skills" });
    }
  }

  for (const entry of registry.skills ?? []) {
    const applicability = entry.applicability ?? {};
    const explicitlyRequested = requested.has(entry.id);
    const reject = (reason) => {
      if (explicitlyRequested) rejected.push({ id: entry.id, reason });
    };
    if (entry.status !== "eligible") {
      reject(`status ${entry.status}: ${entry.statusReason}`);
      continue;
    }
    const effects = entry.effects ?? [];
    const outOfProfile = effects.find((effect) => OUT_OF_PROFILE_EFFECTS.has(effect));
    if (outOfProfile) {
      reject(`effect ${outOfProfile} is outside the ${profile} profile`);
      continue;
    }
    const bootstrapEffect = effects.find((effect) => BOOTSTRAP_ONLY_EFFECTS.has(effect));
    if (bootstrapEffect && taskClass !== "bootstrap") {
      reject(`effect ${bootstrapEffect} is limited to explicit bootstrap tasks`);
      continue;
    }
    const explicitEffect = effects.find((effect) => EXPLICIT_ONLY_EFFECTS.has(effect));
    if (explicitEffect && !explicitlyRequested) continue;
    if (entry.activation === "on-request" && !explicitlyRequested) continue;
    if (applicability.taskClasses && !applicability.taskClasses.includes(taskClass)) {
      reject(`not applicable to task class ${taskClass}`);
      continue;
    }
    if (applicability.stacks && !intersects(applicability.stacks, stacks)) {
      reject("stack not present in task");
      continue;
    }
    if (applicability.surfaces && !intersects(applicability.surfaces, surfaces)) {
      reject("surface not touched by task");
      continue;
    }
    if (applicability.copyModes && !applicability.copyModes.includes(copy)) {
      reject(`copy mode ${copy} does not call for this guidance`);
      continue;
    }
    const actualDigest = skillDigest(repoRoot, entry.path);
    if (actualDigest !== entry.digest) {
      throw new Error(`${entry.id}: source digest changed since registration; refusing to load unreviewed guidance`);
    }
    selected.push({
      id: entry.id,
      name: entry.name,
      path: entry.path,
      digest: entry.digest,
      // Mentioned commands still need runtime permission; selection never grants them.
      requiresPermission: [...(entry.mentionedEffects ?? [])],
    });
  }

  return {
    selected,
    rejected,
    blocked,
    // Guidance never changes review, coordinator, permission or profile policy.
    policyAuthority: "dispatcher",
  };
}

export function checkSkillManifest(registry, manifest) {
  const errors = [];
  for (const item of manifest.skills ?? []) {
    const removed = (registry.removed ?? []).find(
      (pack) => pack.id === item.id || (pack.skillIds ?? []).includes(item.id),
    );
    if (removed) {
      errors.push(`${item.id}: removed by ${removed.decision}; a stale manifest cannot reactivate it`);
      continue;
    }
    const entry = (registry.skills ?? []).find((candidate) => candidate.id === item.id);
    if (!entry) {
      errors.push(`${item.id}: unknown skill`);
      continue;
    }
    if (entry.status !== "eligible") errors.push(`${item.id}: status ${entry.status}`);
    if (!item.digest) errors.push(`${item.id}: manifest entry lacks a digest; freshness cannot be proven`);
    else if (item.digest !== entry.digest) {
      errors.push(`${item.id}: manifest digest ${item.digest} does not match registry ${entry.digest}`);
    }
  }
  return errors;
}

export function renderSkillText(text, bindings) {
  const unresolved = new Set();
  const rendered = text.replace(PLACEHOLDER, (whole, key) => {
    if (Object.hasOwn(bindings, key)) return String(bindings[key]);
    unresolved.add(key);
    return whole;
  });
  if (unresolved.size > 0) {
    throw new Error(`unresolved placeholders: ${[...unresolved].sort().join(", ")}`);
  }
  return rendered;
}

export function exportPreflight(entry, host, { repoRoot = defaultRepoRoot } = {}) {
  const placeholders = skillPlaceholders(repoRoot, entry.path);
  if (entry.status !== "eligible") return { ok: false, reason: `status ${entry.status}` };
  if ((entry.exportBlockers ?? []).length > 0) return { ok: false, reason: entry.exportBlockers.join("; ") };
  if (placeholders.length === 0) return { ok: true };
  const bindings = entry.render?.hostBindings?.[host];
  if (!bindings) return { ok: false, reason: `no verified ${host} render bindings for ${placeholders.join(", ")}` };
  const missing = placeholders.filter((key) => !Object.hasOwn(bindings, key));
  return missing.length === 0 ? { ok: true } : { ok: false, reason: `missing bindings ${missing.join(", ")}` };
}

export function scanHostExposure(registry, discoveryDirectories) {
  const removedIds = new Set(
    (registry.removed ?? []).flatMap((pack) => [pack.id, ...(pack.skillIds ?? [])]),
  );
  const nonEligible = new Set(
    (registry.skills ?? []).filter((entry) => entry.status !== "eligible").map((entry) => entry.name),
  );
  const findings = [];
  for (const directory of discoveryDirectories) {
    if (!fs.existsSync(directory)) continue;
    for (const name of fs.readdirSync(directory)) {
      const lower = name.toLowerCase();
      const removed = [...removedIds].find((id) => lower === id || lower.startsWith(`${id}-`));
      if (removed) findings.push({ directory, name, kind: "removed", action: "report; uninstall only via an ownership manifest" });
      else if (nonEligible.has(name)) findings.push({ directory, name, kind: "not-eligible", action: "report; fence from AI OS sessions" });
    }
  }
  return findings;
}

export function measureSkills(registry, repoRoot = defaultRepoRoot) {
  return (registry.skills ?? [])
    .filter((entry) => entry.status === "eligible")
    .map((entry) => {
      const text = fs.readFileSync(path.join(repoRoot, entry.path, entry.entryFile ?? "SKILL.md"), "utf8");
      return { id: entry.id, lines: text.split("\n").length, bytes: Buffer.byteLength(text) };
    });
}

function main(argv) {
  const [command = "validate", ...rest] = argv;
  const registry = readRegistry();
  if (command === "validate") {
    const errors = validateRegistry(registry);
    console.log(JSON.stringify({ ok: errors.length === 0, errors }, null, 2));
    return errors.length === 0 ? 0 : 1;
  }
  if (command === "digests") {
    for (const entry of registry.skills) console.log(`${entry.id}\t${skillDigest(defaultRepoRoot, entry.path)}`);
    return 0;
  }
  if (command === "measure") {
    console.log(JSON.stringify(measureSkills(registry), null, 2));
    return 0;
  }
  if (command === "select") {
    console.log(JSON.stringify(selectSkills(registry, JSON.parse(rest[0] ?? "{}")), null, 2));
    return 0;
  }
  console.error("usage: skill-registry.mjs validate|digests|measure|select '<json request>'");
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
