#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import {
  buildIdentity,
  buildInstructionManifest,
  CLIENT_PROTOCOL_VERSION,
  loadInstructionRegistry,
  measureAutoLoaded,
  packageInfo,
  readSkillRegistry,
  selectSkills,
  validateSkillRegistry,
  readBinding,
  verifyBinding,
} from "../src/index.mjs";

function readInstructionBindings(cwd) {
  const file = `${cwd}/.ai/ai-os.json`;
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8")).instructionBindings ?? {};
}

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function main(argv) {
  const [command, subcommand] = argv;
  if (command === "version") {
    const info = packageInfo();
    console.log(JSON.stringify({ package: info.name, version: info.version, protocolVersion: CLIENT_PROTOCOL_VERSION, build: buildIdentity() }, null, 2));
    return 0;
  }
  if (command === "binding" && subcommand === "verify") {
    const result = verifyBinding(readBinding(process.cwd()), buildIdentity(), { installedRoot: packageRoot });
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  if (command === "instructions") {
    const args = argv.slice(1);
    const option = (name) => {
      const index = args.indexOf(name);
      return index === -1 ? undefined : args[index + 1];
    };
    const task = JSON.parse(option("--task") ?? "{}");
    const rootPath = option("--root") ?? "AGENTS.md";
    if (!fs.existsSync(rootPath)) {
      console.error(`root instructions ${rootPath} not found`);
      return 1;
    }
    const bindings = readInstructionBindings(process.cwd());
    // Skills are selected and digest-checked here, never taken from the caller.
    let skills = [];
    let skillErrors = [];
    if (!args.includes("--no-skills")) {
      const registryPath = option("--skill-registry");
      const skillRoot = option("--skill-root");
      if (!registryPath || !skillRoot) {
        skills = null;
        skillErrors = ["skill selection needs --skill-registry and --skill-root (or --no-skills)"];
      } else {
        const registry = readSkillRegistry(registryPath);
        skillErrors = validateSkillRegistry(registry, { repoRoot: skillRoot });
        const request = { taskClass: task.taskClass, surfaces: task.surfaces, stacks: task.stacks, copy: task.copy, profile: task.profile, requested: task.requestedSkills };
        const selection = selectSkills(registry, request, { repoRoot: skillRoot });
        skills = selection.selected.map(({ id, digest, requiresPermission }) => ({ id, digest, requiresPermission }));
        skillErrors.push(...selection.blocked.map((item) => `skill ${item.id}: ${item.reason}`));
      }
    }
    const { registry, texts } = loadInstructionRegistry();
    const rootText = fs.readFileSync(rootPath, "utf8");
    const manifest = buildInstructionManifest({ registry, texts, rootText, task, skills, bindings });
    // Measure what the host loads automatically, including adapter imports.
    const autoFiles = { "AGENTS.md": rootText };
    const adapter = fs.existsSync("CLAUDE.md") ? "CLAUDE.md" : "AGENTS.md";
    if (adapter === "CLAUDE.md") autoFiles["CLAUDE.md"] = fs.readFileSync("CLAUDE.md", "utf8");
    for (const match of (autoFiles["CLAUDE.md"] ?? "").matchAll(/^@(\S+)\s*$/gm)) {
      if (fs.existsSync(match[1]) && !autoFiles[match[1]]) autoFiles[match[1]] = fs.readFileSync(match[1], "utf8");
    }
    const autoLoad = measureAutoLoaded({ files: autoFiles, entry: adapter, allowImports: ["AGENTS.md"], budgetBytes: registry.budgets.autoLoadMaxBytes, maxRootLines: registry.budgets.rootMaxLines });
    manifest.autoLoad = autoLoad;
    manifest.errors.push(...skillErrors, ...autoLoad.errors);
    manifest.ok = manifest.errors.length === 0;
    console.log(JSON.stringify(manifest, null, 2));
    return manifest.ok ? 0 : 1;
  }
  console.error("usage: ai-os version | ai-os binding verify | ai-os instructions --task '<json>' [--root AGENTS.md] (--skill-registry <file> --skill-root <dir> | --no-skills)");
  return 2;
}

process.exitCode = main(process.argv.slice(2));
