#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildIdentity, packageInfo, readBinding, verifyBinding, CLIENT_PROTOCOL_VERSION } from "../src/index.mjs";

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
  console.error("usage: ai-os version | ai-os binding verify");
  return 2;
}

process.exitCode = main(process.argv.slice(2));
