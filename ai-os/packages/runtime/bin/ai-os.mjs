#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import {
  buildIdentity,
  buildInstructionManifest,
  CLIENT_PROTOCOL_VERSION,
  loadInstructionRegistry,
  packageInfo,
  readBinding,
  verifyBinding,
} from "../src/index.mjs";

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
    const { registry, texts } = loadInstructionRegistry();
    const skills = option("--skills") ? JSON.parse(option("--skills")) : [];
    const manifest = buildInstructionManifest({ registry, texts, rootText: fs.readFileSync(rootPath, "utf8"), task, skills });
    console.log(JSON.stringify(manifest, null, 2));
    return manifest.ok ? 0 : 1;
  }
  console.error("usage: ai-os version | ai-os binding verify | ai-os instructions --task '<json>' [--root AGENTS.md] [--skills '<json>']");
  return 2;
}

process.exitCode = main(process.argv.slice(2));
