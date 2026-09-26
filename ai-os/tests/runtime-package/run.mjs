import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { packRuntime } from "../../scripts/pack-runtime.mjs";
import {
  BINDING_FILE,
  bindProject,
  checkCompatibility,
  CLIENT_PROTOCOL_VERSION,
  evidenceIsCurrent,
  readBinding,
  validatePin,
  verifyBinding,
} from "../../packages/runtime/src/index.mjs";

const workspace = path.resolve(import.meta.dirname, "../..");
const backendContract = JSON.parse(
  fs.readFileSync(path.join(workspace, "packages/backend/contract.json"), "utf8"),
);

// Protocol compatibility matrix.
assert.deepEqual(checkCompatibility(backendContract), { ok: true, code: "compatible" });
const client = (protocolVersion) => ({ protocolVersion, supportedBackendApi: { min: 1, max: 1 } });
assert.equal(checkCompatibility(backendContract, client(0)).code, "client-too-old");
assert.equal(checkCompatibility(backendContract, client(2)).code, "backend-too-old");
assert.match(checkCompatibility(backendContract, client(2)).action, /Never reset shared data/);
assert.equal(checkCompatibility({ ...backendContract, apiVersion: 2 }).code, "backend-api-unsupported");
assert.equal(checkCompatibility(undefined).code, "backend-contract-unknown");
const widenedBackend = { ...backendContract, apiVersion: 1, supportedClientProtocols: { min: 1, max: 2 } };
assert.equal(checkCompatibility(widenedBackend).ok, true, "a backend that also accepts newer clients still serves protocol 1");

// Package boundary: runtime source never reaches outside its own package.
for (const file of fs.readdirSync(path.join(workspace, "packages/runtime/src"))) {
  const text = fs.readFileSync(path.join(workspace, "packages/runtime/src", file), "utf8");
  for (const match of text.matchAll(/from\s+"(\.[^"]+)"/g)) {
    const target = path.resolve(workspace, "packages/runtime/src", match[1]);
    assert.ok(target.startsWith(path.join(workspace, "packages/runtime")), `${file} imports outside the package: ${match[1]}`);
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-os-runtime-package-"));
try {
  // Artifact contents and private-state exclusions.
  const outDir = path.join(temp, "artifacts");
  const { artifactPath, pin, files } = packRuntime({ outDir, allowDirty: true });
  assert.ok(fs.existsSync(path.join(outDir, `${pin.artifact}.pin.json`)));
  assert.ok(!fs.existsSync(path.join(workspace, "packages/runtime/build-identity.json")), "pack leaves no identity file in source");
  assert.deepEqual(validatePin(pin), []);
  assert.equal(pin.protocolVersion, CLIENT_PROTOCOL_VERSION);
  for (const file of files) {
    assert.match(file, /^(package\.json|build-identity\.json|README\.md|bin\/[^/]+\.mjs|src\/[^/]+\.mjs)$/, `unexpected artifact file ${file}`);
  }
  assert.ok(files.includes("build-identity.json"));
  const extractDir = path.join(temp, "extract");
  fs.mkdirSync(extractDir);
  execFileSync("tar", ["-xzf", artifactPath, "-C", extractDir]);
  const walk = (directory) =>
    fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(path.join(directory, entry.name)) : [path.join(directory, entry.name)],
    );
  for (const file of walk(extractDir)) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!text.includes(workspace), `${file} leaks the author's checkout path`);
    assert.ok(!/ai-os-implementation|\.env\b|BEGIN [A-Z ]*PRIVATE KEY/.test(text), `${file} contains private-state markers`);
  }

  // Clean consumer in a differently named directory: idempotent binding that preserves product config.
  const consumer = path.join(temp, "consumer-product");
  fs.mkdirSync(path.join(consumer, ".ai"), { recursive: true });
  fs.writeFileSync(path.join(consumer, "package.json"), '{ "name": "consumer-fixture", "private": true }\n');
  const productConfig = { project: "consumer-fixture", stacks: ["convex"], hooks: { delegatingReview: false } };
  fs.writeFileSync(path.join(consumer, BINDING_FILE), `${JSON.stringify(productConfig, null, 2)}\n`);
  const bindOptions = { pin, projectId: "lab-consumer-fixture", verification: ["npm test"], guidance: ["tdd"], allowDirty: true };
  assert.equal(bindProject(consumer, bindOptions).changed, true);
  assert.equal(bindProject(consumer, bindOptions).changed, false, "re-binding the same pin is a no-op");
  const written = JSON.parse(fs.readFileSync(path.join(consumer, BINDING_FILE), "utf8"));
  for (const [key, value] of Object.entries(productConfig)) assert.deepEqual(written[key], value, `product key ${key} preserved`);
  assert.throws(() => bindProject(consumer, { ...bindOptions, projectId: "renamed" }), /explicit identity migration/);
  assert.throws(() => bindProject(consumer, { ...bindOptions, pin: { ...pin, dirty: true }, allowDirty: false }), /uncommitted build/);
  assert.throws(() => bindProject(consumer, { ...bindOptions, pin: { ...pin, artifact: "/Users/me/x.tgz" } }), /portable artifact/);

  // Install the exact artifact offline, then verify from inside the consumer.
  execFileSync("npm", ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts", artifactPath], {
    cwd: consumer,
    stdio: "pipe",
  });
  const cli = path.join(consumer, "node_modules/@corvo/ai-os-runtime/bin/ai-os.mjs");
  const verified = spawnSync(process.execPath, [cli, "binding", "verify"], { cwd: consumer, encoding: "utf8" });
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  assert.equal(JSON.parse(verified.stdout).code, "bound");
  assert.deepEqual(verifyBinding(readBinding(consumer), pin, { artifactPath }), { ok: true, code: "bound" });

  // Mismatches are explicit.
  const tampered = path.join(temp, "tampered.tgz");
  fs.copyFileSync(artifactPath, tampered);
  fs.appendFileSync(tampered, "x");
  assert.match(verifyBinding(readBinding(consumer), pin, { artifactPath: tampered }).errors.join(), /integrity/);
  const staleVersion = verifyBinding({ ...readBinding(consumer), version: "0.0.9" }, pin);
  assert.match(staleVersion.errors.join(), /version mismatch/);
  assert.equal(verifyBinding(null, pin).code, "unbound");
  const unbound = spawnSync(process.execPath, [cli, "binding", "verify"], { cwd: temp, encoding: "utf8" });
  assert.equal(unbound.status, 1);

  // Evidence is tied to exact source/artifact identity.
  const evidence = { sourceTree: pin.sourceTree, integrity: pin.integrity, protocolVersion: pin.protocolVersion };
  assert.equal(evidenceIsCurrent(evidence, pin), true);
  assert.equal(evidenceIsCurrent(evidence, { ...pin, integrity: "sha512-other" }), false);
  assert.equal(evidenceIsCurrent(evidence, { ...pin, sourceTree: "0".repeat(40) }), false);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

console.log("runtime package fixtures passed");
