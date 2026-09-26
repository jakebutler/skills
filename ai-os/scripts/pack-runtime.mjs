#!/usr/bin/env node
// Build the versioned runtime artifact and the pin a project binds to.
// Local only: this never publishes, pushes or uploads anything.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { artifactIntegrity, installedFilesDigest } from "../packages/runtime/src/binding.mjs";
import { CLIENT_PROTOCOL_VERSION, CONFIG_SCHEMA_VERSION } from "../packages/runtime/src/protocol.mjs";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageDir = path.join(workspace, "packages/runtime");
const git = (...args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();

export function packRuntime({ outDir, allowDirty = false }) {
  const outRelative = path.relative(workspace, path.resolve(outDir));
  const outInside = outRelative !== "" && !outRelative.startsWith("..") && !path.isAbsolute(outRelative);
  if (outRelative === "" || (outInside && git("ls-files", "--", outRelative).length > 0)) {
    throw new Error("--out must be a dedicated artifact directory, not one containing tracked source");
  }
  const excludeOut = outInside ? [`:(exclude)${outRelative.split(path.sep).join("/")}`] : [];
  const dirty = git("status", "--porcelain", "--", ".", ...excludeOut).length > 0;
  if (dirty && !allowDirty) {
    throw new Error("workspace has uncommitted changes; commit first or pass --allow-dirty for a non-release build");
  }
  const info = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
  const identity = {
    package: info.name,
    version: info.version,
    sourceCommit: git("rev-parse", "HEAD"),
    sourceTree: git("rev-parse", "HEAD^{tree}"),
    dirty,
    protocolVersion: CLIENT_PROTOCOL_VERSION,
    configSchemaVersion: CONFIG_SCHEMA_VERSION,
  };
  const identityPath = path.join(packageDir, "build-identity.json");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(identityPath, `${JSON.stringify(identity, null, 2)}\n`);
  let packed;
  try {
    packed = JSON.parse(
      execFileSync("npm", ["pack", packageDir, "--pack-destination", outDir, "--json", "--silent"], {
        cwd: workspace,
        encoding: "utf8",
      }),
    )[0];
  } finally {
    fs.rmSync(identityPath, { force: true });
  }
  const artifactPath = path.join(outDir, packed.filename);
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-runtime-pack-"));
  let filesDigest;
  try {
    execFileSync("tar", ["-xzf", artifactPath, "-C", extractDir]);
    filesDigest = installedFilesDigest(path.join(extractDir, "package"));
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
  const pin = {
    package: identity.package,
    version: identity.version,
    artifact: packed.filename,
    integrity: artifactIntegrity(artifactPath),
    filesDigest,
    sourceCommit: identity.sourceCommit,
    sourceTree: identity.sourceTree,
    dirty,
    protocolVersion: identity.protocolVersion,
  };
  fs.writeFileSync(path.join(outDir, `${packed.filename}.pin.json`), `${JSON.stringify(pin, null, 2)}\n`);
  return { artifactPath, pin, files: packed.files.map((file) => file.path) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf("--out");
  if (outIndex === -1 || !args[outIndex + 1]) {
    console.error("usage: pack-runtime.mjs --out <dir> [--allow-dirty]");
    process.exitCode = 2;
  } else {
    const result = packRuntime({ outDir: path.resolve(args[outIndex + 1]), allowDirty: args.includes("--allow-dirty") });
    console.log(JSON.stringify(result.pin, null, 2));
  }
}
