import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Instruction registry: versioned fragments selected per task by deterministic
// predicates. Mandatory fragments and predicate matches cannot be dropped by any
// relevance ranking. The manifest pins each fragment by digest so a revoked or
// changed rule cannot be silently reused.

export const INSTRUCTIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../instructions");
const PREDICATE_KEYS = ["taskClasses", "surfaces", "stacks", "paths", "effects", "roles", "lab", "copy"];
// Registry entries describe guidance; they cannot carry authority.
const FORBIDDEN_KEYS = ["grantsPermissions", "waivesReview", "coordinator", "modelRoute", "budget"];

const sha256 = (text) => `sha256:${crypto.createHash("sha256").update(text).digest("hex")}`;
const lineCount = (text) => (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n").length;

export function loadInstructionRegistry(dir = INSTRUCTIONS_DIR) {
  const registry = JSON.parse(fs.readFileSync(path.join(dir, "registry.json"), "utf8"));
  const texts = {};
  for (const fragment of registry.fragments) {
    const file = path.join(dir, fragment.path);
    texts[fragment.id] = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  }
  return { registry, texts };
}

export function fragmentDigest(text) {
  return sha256(text);
}

export function validateInstructionRegistry(registry, texts) {
  const errors = [];
  const ids = new Set();
  for (const fragment of registry.fragments ?? []) {
    if (ids.has(fragment.id)) errors.push(`duplicate fragment ${fragment.id}`);
    ids.add(fragment.id);
    for (const key of FORBIDDEN_KEYS) if (Object.hasOwn(fragment, key)) errors.push(`${fragment.id}: fragments cannot declare ${key}`);
    if (!["active", "revoked"].includes(fragment.status)) errors.push(`${fragment.id}: invalid status`);
    for (const key of Object.keys(fragment.when ?? {})) if (!PREDICATE_KEYS.includes(key)) errors.push(`${fragment.id}: unknown predicate ${key}`);
    if (!fragment.mandatory && !Object.keys(fragment.when ?? {}).length) errors.push(`${fragment.id}: optional fragments need predicates`);
    const text = texts[fragment.id];
    if (text === null || text === undefined) errors.push(`${fragment.id}: file missing`);
    else if (fragmentDigest(text) !== fragment.digest) errors.push(`${fragment.id}: content changed without a registry update`);
  }
  for (const fragment of registry.fragments ?? []) {
    for (const other of [...(fragment.requires ?? []), ...(fragment.conflicts ?? [])]) {
      if (!ids.has(other)) errors.push(`${fragment.id}: references unknown fragment ${other}`);
    }
  }
  return errors;
}

export function globToRegExp(glob) {
  let pattern = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*" && glob[index + 1] === "*") {
      pattern += glob[index + 2] === "/" ? "(?:.*/)?" : ".*";
      index += glob[index + 2] === "/" ? 2 : 1;
    } else if (char === "*") pattern += "[^/]*";
    else if (char === "?") pattern += "[^/]";
    else pattern += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`);
}

function matchReasons(when, task) {
  const reasons = [];
  const has = (list, values) => (list ?? []).filter((item) => (values ?? []).includes(item));
  if (when.taskClasses?.includes(task.taskClass)) reasons.push(`task class ${task.taskClass}`);
  for (const surface of has(when.surfaces, task.surfaces)) reasons.push(`surface ${surface}`);
  for (const stack of has(when.stacks, task.stacks)) reasons.push(`stack ${stack}`);
  for (const effect of has(when.effects, task.effects)) reasons.push(`effect ${effect}`);
  for (const role of has(when.roles, task.roles)) reasons.push(`role ${role}`);
  if (when.lab === true && task.lab) reasons.push("lab trial");
  if (when.copy?.includes(task.copy)) reasons.push(`copy ${task.copy}`);
  for (const glob of when.paths ?? []) {
    const regex = globToRegExp(glob);
    const hit = (task.paths ?? []).find((file) => regex.test(file));
    if (hit) reasons.push(`path ${hit} matches ${glob}`);
  }
  return reasons;
}

export function selectInstructions(registry, task) {
  const selected = new Map();
  const errors = [];
  for (const fragment of registry.fragments) {
    const reasons = fragment.mandatory ? ["mandatory"] : matchReasons(fragment.when ?? {}, task);
    if (!reasons.length) continue;
    if (fragment.status === "revoked") {
      errors.push(`${fragment.id} applies but is revoked; a replacement is required`);
      continue;
    }
    selected.set(fragment.id, { id: fragment.id, reasons });
  }
  // Explicit helper closure: required fragments are pulled in, never guessed.
  let added = true;
  while (added) {
    added = false;
    for (const { id } of [...selected.values()]) {
      for (const dependency of registry.fragments.find((fragment) => fragment.id === id).requires ?? []) {
        const target = registry.fragments.find((fragment) => fragment.id === dependency);
        if (!target || target.status !== "active") errors.push(`${id} requires unavailable fragment ${dependency}`);
        else if (!selected.has(dependency)) {
          selected.set(dependency, { id: dependency, reasons: [`required by ${id}`] });
          added = true;
        }
      }
    }
  }
  for (const { id } of selected.values()) {
    for (const conflict of registry.fragments.find((fragment) => fragment.id === id).conflicts ?? []) {
      if (selected.has(conflict)) errors.push(`${id} conflicts with ${conflict}; resolve before work starts`);
    }
  }
  return { selected: [...selected.values()], errors: [...new Set(errors)] };
}

export function buildInstructionManifest({ registry, texts, rootText, task, skills = [] }) {
  const { selected, errors } = selectInstructions(registry, task);
  const fragments = selected.map(({ id, reasons }) => {
    const entry = registry.fragments.find((fragment) => fragment.id === id);
    const text = texts[id];
    if (text === null || text === undefined) errors.push(`${id}: file missing`);
    else if (fragmentDigest(text) !== entry.digest) errors.push(`${id}: content does not match its registered digest`);
    return { id, version: entry.version, digest: entry.digest, reasons, lines: text ? lineCount(text) : 0, bytes: text ? Buffer.byteLength(text) : 0 };
  });
  const root = { digest: sha256(rootText), lines: lineCount(rootText), bytes: Buffer.byteLength(rootText) };
  const totalBytes = root.bytes + fragments.reduce((sum, fragment) => sum + fragment.bytes, 0);
  if (root.lines > registry.budgets.rootMaxLines) errors.push(`root has ${root.lines} lines; limit ${registry.budgets.rootMaxLines}`);
  if (totalBytes > registry.budgets.manifestMaxBytes) errors.push(`manifest loads ${totalBytes} bytes; budget ${registry.budgets.manifestMaxBytes}`);
  return {
    format: "ai-os-instruction-manifest-v1",
    registryVersion: registry.version,
    task,
    root,
    fragments,
    skills,
    totals: { bytes: totalBytes },
    ok: errors.length === 0,
    errors,
  };
}

// A manifest built earlier is only reusable while every fragment is still active and
// byte-identical.
export function validateManifest(manifest, registry, texts) {
  const errors = [];
  if (manifest.registryVersion !== registry.version) errors.push(`registry changed from ${manifest.registryVersion} to ${registry.version}; rebuild`);
  for (const fragment of manifest.fragments) {
    const entry = registry.fragments.find((candidate) => candidate.id === fragment.id);
    if (!entry) errors.push(`${fragment.id} no longer exists`);
    else if (entry.status !== "active") errors.push(`${fragment.id} was revoked`);
    else if (entry.digest !== fragment.digest || fragmentDigest(texts[fragment.id] ?? "") !== fragment.digest) errors.push(`${fragment.id} changed`);
  }
  return errors;
}

// Everything a host loads automatically: the root plus adapter files and any
// `@path` imports they pull in. Imports outside the allowlist are reported.
export function measureAutoLoaded({ files, entry, allowImports = [], budgetBytes, maxRootLines }) {
  const errors = [];
  const visited = new Map();
  const visit = (name, depth) => {
    if (visited.has(name)) return;
    const text = files[name];
    if (text === undefined) {
      errors.push(`auto-loaded file ${name} is missing`);
      return;
    }
    visited.set(name, text);
    if (depth > 3) errors.push(`import depth exceeded at ${name}`);
    for (const match of text.matchAll(/^@(\S+)\s*$/gm)) {
      const target = match[1];
      if (!allowImports.includes(target)) errors.push(`${name} imports ${target}, which is not an allowed automatic import`);
      else visit(target, depth + 1);
    }
  };
  visit(entry, 0);
  const bytes = [...visited.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  const lines = Object.fromEntries([...visited.entries()].map(([name, text]) => [name, lineCount(text)]));
  for (const [name, count] of Object.entries(lines)) {
    if (count > maxRootLines) errors.push(`${name} has ${count} physical lines; limit ${maxRootLines}`);
  }
  if (bytes > budgetBytes) errors.push(`automatic context is ${bytes} bytes; budget ${budgetBytes}`);
  return { files: [...visited.keys()], lines, bytes, ok: errors.length === 0, errors };
}
