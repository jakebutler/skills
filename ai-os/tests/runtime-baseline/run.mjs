import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ACCESS_FACTS,
  accessRecord,
  assertSupportedHost,
  buildIdentity,
  canInvoke,
  EVIDENCE_LEVELS,
  HOST_CAPABILITIES,
  hasCapability,
  packageInfo,
  probeHost,
  SUPPORTED_HOSTS,
} from "../../packages/runtime/src/index.mjs";

const workspace = path.resolve(import.meta.dirname, "../..");

// Only Codex and OpenCode are initial coordinator hosts; construction tooling is not.
assert.deepEqual([...SUPPORTED_HOSTS], ["codex", "opencode"]);
assert.throws(() => assertSupportedHost("claude"), /not a supported AI OS coordinator host/);
assert.throws(() => assertSupportedHost("cursor-agent"), /not a supported/);
for (const [hostId, host] of Object.entries(HOST_CAPABILITIES)) {
  assert.ok(SUPPORTED_HOSTS.includes(hostId));
  for (const [name, record] of Object.entries(host.capabilities)) {
    assert.ok(["present", "absent", "unknown"].includes(record.status), `${hostId}.${name} status`);
    assert.ok(EVIDENCE_LEVELS.includes(record.evidence), `${hostId}.${name} evidence`);
    if (record.status === "unknown") assert.equal(record.evidence, "unknown", `${hostId}.${name} cannot claim evidence for an unknown`);
    assert.notEqual(record.evidence, "live-qualified", "no capability is live-qualified yet");
  }
}
// Hooks, cancellation and instruction reload are not assumed identical or present.
for (const hostId of SUPPORTED_HOSTS) {
  for (const name of ["hooks", "cancellation", "instructionReload"]) assert.equal(hasCapability(hostId, name, "documented"), false);
}
assert.equal(hasCapability("codex", "structuredEvents"), true);
assert.equal(hasCapability("codex", "structuredEvents", "local-test"), false);
assert.equal(hasCapability("codex", "identityEvidence", "local-test"), true);
assert.throws(() => hasCapability("codex", "structuredEvents", "live_qualified"), /unknown evidence level/);

// Discovery is only an installed binary and version.
const fakeRun = (status, stdout) => () => ({ status, stdout });
assert.deepEqual(probeHost("opencode", { run: fakeRun(0, "1.18.31\n") }), { host: "opencode", installed: true, version: "1.18.31" });
assert.deepEqual(probeHost("codex", { run: fakeRun(1, "") }), { host: "codex", installed: false });
assert.deepEqual(probeHost("codex", { run: () => ({ error: new Error("ENOENT") }) }), { host: "codex", installed: false });

// Access facts are independent; unknowns never authorize paid calls.
const discoveredOnly = accessRecord({ discovered: { value: true, evidence: "opencode providers list" } });
assert.deepEqual(canInvoke(discoveredOnly).missing, ACCESS_FACTS.slice(1));
const noEvidence = accessRecord({ credentialed: { value: true } });
assert.equal(noEvidence.credentialed.value, null, "a claim without evidence stays unknown");
const allButSpend = accessRecord(
  Object.fromEntries(ACCESS_FACTS.filter((fact) => fact !== "spendAuthorized").map((fact) => [fact, { value: true, evidence: `fixture:${fact}` }])),
);
assert.deepEqual(canInvoke(allButSpend).missing, ["spendAuthorized"]);
assert.match(canInvoke(allButSpend).reason, /spendAuthorized: unknown/);
assert.equal(canInvoke(allButSpend, { paid: false }).ok, true);
const denied = accessRecord({ ...allButSpend, spendAuthorized: { value: false, evidence: "no approved envelope" } });
assert.match(canInvoke(denied).reason, /known false/);
const forged = Object.fromEntries(ACCESS_FACTS.map((fact) => [fact, { value: true }]));
assert.equal(canInvoke(forged).ok, false, "raw records without evidence cannot authorize a paid call");
assert.equal(canInvoke(null).ok, false);
const full = accessRecord(Object.fromEntries(ACCESS_FACTS.map((fact) => [fact, { value: true, evidence: `fixture:${fact}` }])));
assert.equal(canInvoke(full).ok, true);

// Public entrypoint: package info from source; a checkout has no build identity.
assert.equal(packageInfo().name, "@corvo/ai-os-runtime");
assert.equal(buildIdentity(), null);

// Source-to-test coverage index: every exported runtime symbol is referenced by a test.
const sourceDir = path.join(workspace, "packages/runtime/src");
const testText = fs
  .readdirSync(path.join(workspace, "tests"))
  .map((dir) => path.join(workspace, "tests", dir, "run.mjs"))
  .filter((file) => fs.existsSync(file))
  .map((file) => fs.readFileSync(file, "utf8"))
  .join("\n");
const uncovered = [];
let exported = 0;
for (const file of fs.readdirSync(sourceDir).filter((name) => name.endsWith(".mjs"))) {
  const text = fs.readFileSync(path.join(sourceDir, file), "utf8");
  for (const match of text.matchAll(/^export (?:async )?(?:function|const) (\w+)/gm)) {
    exported += 1;
    if (!new RegExp(`\\b${match[1]}\\b`).test(testText)) uncovered.push(`${file}:${match[1]}`);
  }
}
assert.ok(exported > 0);
assert.deepEqual(uncovered, [], "every exported runtime symbol needs a test reference");

console.log(`runtime baseline fixtures passed (${exported} exported runtime symbols covered)`);
