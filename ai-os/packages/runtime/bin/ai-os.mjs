#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import {
  buildIdentity,
  buildInstructionManifest,
  buildTelemetryReport,
  CLIENT_PROTOCOL_VERSION,
  loadInstructionRegistry,
  measureAutoLoaded,
  packageInfo,
  parseTelemetryInput,
  readSkillRegistry,
  renderTelemetryReport,
  selectSkills,
  validateSkillRegistry,
  readBinding,
  verifyBinding,
} from "../src/index.mjs";

function readProjectConfig(cwd) {
  const file = `${cwd}/.ai/ai-os.json`;
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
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
  if (command === "telemetry" && subcommand === "report") {
    const args = argv.slice(2);
    const option = (name) => {
      const index = args.indexOf(name);
      return index === -1 ? undefined : args[index + 1];
    };
    const inputPath = option("--input");
    const format = option("--format") ?? "json";
    const outputPath = option("--output");
    if (!inputPath || !["json", "markdown", "html"].includes(format)) {
      console.error("usage: ai-os telemetry report --input <events.json|events.jsonl> [--format json|markdown|html] [--output <file>]");
      return 2;
    }
    const report = buildTelemetryReport(parseTelemetryInput(fs.readFileSync(inputPath, "utf8")));
    const rendered = renderTelemetryReport(report, format);
    if (outputPath) fs.writeFileSync(outputPath, rendered, { mode: 0o600 });
    else process.stdout.write(rendered);
    return 0;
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
    const projectConfig = readProjectConfig(process.cwd());
    const bindings = projectConfig.instructionBindings ?? {};
    // Skills are selected and digest-checked here, never taken from the caller.
    let skills = [];
    let skillErrors = [];
    if (!args.includes("--no-skills")) {
      // Flags override the project's configured registry (.ai/ai-os.json skillRegistry).
      const registryPath = option("--skill-registry") ?? projectConfig.skillRegistry?.registry;
      const skillRoot = option("--skill-root") ?? projectConfig.skillRegistry?.root;
      if (!registryPath || !skillRoot) {
        skills = null;
        skillErrors = ["no skill registry configured: set skillRegistry { registry, root } in .ai/ai-os.json, pass --skill-registry/--skill-root, or pass --no-skills"];
      } else {
        const registry = readSkillRegistry(registryPath);
        skillErrors = validateSkillRegistry(registry, { repoRoot: skillRoot });
        const request = { taskClass: task.taskClass, surfaces: task.surfaces, stacks: task.stacks, copy: task.copy, profile: task.profile, requested: task.requestedSkills };
        const selection = selectSkills(registry, request, { repoRoot: skillRoot });
        skills = selection.selected.map(({ id, digest, requiresPermission }) => ({ id, digest, requiresPermission }));
        skillErrors.push(...selection.blocked.map((item) => `skill ${item.id}: ${item.reason}`));
        // An explicitly requested skill that cannot load is an error, not a silent omission.
        skillErrors.push(...selection.rejected.map((item) => `requested skill ${item.id} not loaded: ${item.reason}`));
      }
    }
    const { registry, texts } = loadInstructionRegistry();
    const rootText = fs.readFileSync(rootPath, "utf8");
    const manifest = buildInstructionManifest({ registry, texts, rootText, task, skills, bindings });
    // Measure what each host loads automatically. The root is always measured on its
    // own (Codex/OpenCode load it directly); a Claude adapter is measured with its
    // imports, and only allowlisted imports are ever read.
    const allowImports = ["AGENTS.md"];
    const limits = { budgetBytes: registry.budgets.autoLoadMaxBytes, maxRootLines: registry.budgets.rootMaxLines };
    const rootLoad = measureAutoLoaded({ files: { "AGENTS.md": rootText }, entry: "AGENTS.md", allowImports, ...limits });
    const autoLoad = { root: rootLoad };
    const autoErrors = [...rootLoad.errors];
    if (fs.existsSync("CLAUDE.md")) {
      const adapterText = fs.readFileSync("CLAUDE.md", "utf8");
      const files = { "CLAUDE.md": adapterText, "AGENTS.md": rootText };
      for (const match of adapterText.matchAll(/^@(\S+)\s*$/gm)) {
        if (allowImports.includes(match[1]) && !files[match[1]] && fs.existsSync(match[1])) files[match[1]] = fs.readFileSync(match[1], "utf8");
      }
      autoLoad.claude = measureAutoLoaded({ files, entry: "CLAUDE.md", allowImports, ...limits });
      autoErrors.push(...autoLoad.claude.errors);
    }
    manifest.autoLoad = autoLoad;
    manifest.errors.push(...skillErrors, ...autoErrors);
    manifest.ok = manifest.errors.length === 0;
    console.log(JSON.stringify(manifest, null, 2));
    return manifest.ok ? 0 : 1;
  }
  console.error("usage: ai-os version | ai-os binding verify | ai-os telemetry report --input <file> [--format json|markdown|html] | ai-os instructions --task '<json>' [--root AGENTS.md] (--skill-registry <file> --skill-root <dir> | --no-skills)");
  return 2;
}

process.exitCode = main(process.argv.slice(2));
