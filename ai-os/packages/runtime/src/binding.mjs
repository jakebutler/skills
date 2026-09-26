import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CONFIG_SCHEMA_VERSION } from "./protocol.mjs";

// The project binding lives in the product's existing `.ai/ai-os.json` under one
// runtime-owned key. Every other key belongs to the product and is preserved.
export const BINDING_FILE = ".ai/ai-os.json";
export const BINDING_KEY = "runtimePin";

const REQUIRED_PIN_FIELDS = [
  "package",
  "version",
  "artifact",
  "integrity",
  "sourceCommit",
  "sourceTree",
  "protocolVersion",
];

export function artifactIntegrity(filePath) {
  const digest = crypto.createHash("sha512").update(fs.readFileSync(filePath)).digest("base64");
  return `sha512-${digest}`;
}

export function validatePin(pin) {
  const errors = [];
  for (const field of REQUIRED_PIN_FIELDS) {
    if (pin?.[field] === undefined || pin[field] === null || pin[field] === "") errors.push(`pin.${field} is required`);
  }
  if (pin?.integrity && !/^sha512-[A-Za-z0-9+/]+=*$/.test(pin.integrity)) errors.push("pin.integrity must be sha512 SRI");
  if (pin?.sourceCommit && !/^[0-9a-f]{40}$/.test(pin.sourceCommit)) errors.push("pin.sourceCommit must be a full commit id");
  if (pin?.sourceTree && !/^[0-9a-f]{40}$/.test(pin.sourceTree)) errors.push("pin.sourceTree must be a full tree id");
  if (pin?.artifact && (path.isAbsolute(pin.artifact) || pin.artifact.includes(".."))) {
    errors.push("pin.artifact must be a portable artifact name, not a local path");
  }
  return errors;
}

export function bindProject(projectRoot, { pin, projectId, verification = [], guidance = [], allowDirty = false }) {
  const errors = validatePin(pin);
  if (!projectId) errors.push("projectId is required");
  if (pin?.dirty && !allowDirty) errors.push("pin comes from an uncommitted build; bind only committed artifacts");
  if (errors.length > 0) throw new Error(errors.join("; "));
  const bindingPath = path.join(projectRoot, BINDING_FILE);
  const existing = fs.existsSync(bindingPath) ? JSON.parse(fs.readFileSync(bindingPath, "utf8")) : {};
  const previous = existing[BINDING_KEY];
  if (previous?.projectId && previous.projectId !== projectId) {
    throw new Error(`project id ${previous.projectId} is already bound; renaming it needs an explicit identity migration`);
  }
  const next = {
    ...existing,
    [BINDING_KEY]: {
      configSchemaVersion: CONFIG_SCHEMA_VERSION,
      projectId,
      ...pin,
      guidance: [...guidance],
      verification: [...verification],
    },
  };
  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  const changed = !fs.existsSync(bindingPath) || fs.readFileSync(bindingPath, "utf8") !== serialized;
  if (changed) {
    fs.mkdirSync(path.dirname(bindingPath), { recursive: true });
    fs.writeFileSync(bindingPath, serialized);
  }
  return { changed, bindingPath };
}

export function readBinding(projectRoot) {
  const bindingPath = path.join(projectRoot, BINDING_FILE);
  if (!fs.existsSync(bindingPath)) return null;
  return JSON.parse(fs.readFileSync(bindingPath, "utf8"))[BINDING_KEY] ?? null;
}

// Compare the project's pin with what is actually installed. `installed` is the
// build identity shipped inside the artifact.
export function verifyBinding(binding, installed, { artifactPath } = {}) {
  if (!binding) return { ok: false, code: "unbound", action: "Run the explicit bind step; nothing was installed implicitly." };
  const errors = validatePin(binding);
  if (binding.configSchemaVersion !== CONFIG_SCHEMA_VERSION) {
    errors.push(`config schema ${binding.configSchemaVersion} is not supported (expected ${CONFIG_SCHEMA_VERSION})`);
  }
  if (!installed) errors.push("installed runtime has no build identity");
  else {
    for (const field of ["package", "version", "sourceCommit", "sourceTree", "protocolVersion"]) {
      if (binding[field] !== installed[field]) {
        errors.push(`${field} mismatch: pinned ${binding[field]}, installed ${installed[field]}`);
      }
    }
  }
  if (artifactPath) {
    const actual = artifactIntegrity(artifactPath);
    if (actual !== binding.integrity) errors.push("artifact integrity does not match the pin");
  }
  return errors.length === 0 ? { ok: true, code: "bound" } : { ok: false, code: "mismatch", errors };
}

// Evidence stays valid only for the exact source/artifact identity it measured.
export function evidenceIsCurrent(evidence, identity) {
  return (
    evidence?.sourceTree === identity?.sourceTree &&
    evidence?.integrity === identity?.integrity &&
    evidence?.protocolVersion === identity?.protocolVersion
  );
}
