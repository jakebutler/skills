#!/usr/bin/env node
// Workspace wrapper over the runtime skill registry, bound to this repository.
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as skills from "../packages/runtime/src/skills.mjs";

export {
  COPY_MODES,
  detectEffects,
  EFFECTS,
  REGISTRY_STATUSES,
  renderSkillText,
  scanHostExposure,
  skillDigest,
  skillPlaceholders,
  checkSkillManifest,
  SURFACES,
  TASK_CLASSES,
} from "../packages/runtime/src/skills.mjs";
export const PROFILES = skills.SKILL_PROFILES;

const here = path.dirname(fileURLToPath(import.meta.url));
export const defaultRepoRoot = path.resolve(here, "../..");
export const defaultRegistryPath = path.resolve(here, "../skills/registry.json");

export const readRegistry = (registryPath = defaultRegistryPath) => skills.readSkillRegistry(registryPath);
export const validateRegistry = (registry, { repoRoot = defaultRepoRoot, checkDigests = true } = {}) =>
  skills.validateSkillRegistry(registry, { repoRoot, checkDigests });
export const selectSkills = (registry, request, { repoRoot = defaultRepoRoot } = {}) => skills.selectSkills(registry, request, { repoRoot });
export const exportPreflight = (entry, host, { repoRoot = defaultRepoRoot } = {}) => skills.exportPreflight(entry, host, { repoRoot });
export const measureSkills = (registry, repoRoot = defaultRepoRoot) => skills.measureSkills(registry, repoRoot);

function main(argv) {
  const [command = "validate", ...rest] = argv;
  const registry = readRegistry();
  if (command === "validate") {
    const errors = validateRegistry(registry);
    console.log(JSON.stringify({ ok: errors.length === 0, errors }, null, 2));
    return errors.length === 0 ? 0 : 1;
  }
  if (command === "digests") {
    for (const entry of registry.skills) console.log(`${entry.id}\t${skills.skillDigest(defaultRepoRoot, entry.path)}`);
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
