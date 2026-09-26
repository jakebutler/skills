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
  "filesDigest",
  "sourceCommit",
  "sourceTree",
  "protocolVersion",
];
const OPTIONAL_PIN_FIELDS = ["dirty"];
// Files that npm or the pack step add around the package's own content.
const IDENTITY_FILE = "build-identity.json";

export function artifactIntegrity(filePath) {
  const digest = crypto.createHash("sha512").update(fs.readFileSync(filePath)).digest("base64");
  return `sha512-${digest}`;
}

// Digest of the files a consumer actually runs, excluding the identity file itself.
export function installedFilesDigest(packageRoot) {
  const files = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(path.relative(packageRoot, full).split(path.sep).join("/"));
    }
  };
  walk(packageRoot);
  const hash = crypto.createHash("sha256");
  for (const file of files.filter((name) => name !== IDENTITY_FILE).sort()) {
    hash.update(file);
    hash.update("\0");
    hash.update(fs.readFileSync(path.join(packageRoot, file)));
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

export function validatePin(pin) {
  const errors = [];
  for (const key of Object.keys(pin ?? {})) {
    if (!REQUIRED_PIN_FIELDS.includes(key) && !OPTIONAL_PIN_FIELDS.includes(key)) errors.push(`pin.${key} is not a pin field`);
  }
  for (const field of REQUIRED_PIN_FIELDS) {
    if (pin?.[field] === undefined || pin[field] === null || pin[field] === "") errors.push(`pin.${field} is required`);
  }
  if (pin?.integrity && !/^sha512-[A-Za-z0-9+/]+=*$/.test(pin.integrity)) errors.push("pin.integrity must be sha512 SRI");
  if (pin?.filesDigest && !/^sha256:[0-9a-f]{64}$/.test(pin.filesDigest)) errors.push("pin.filesDigest must be sha256");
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
      ...pin,
      configSchemaVersion: CONFIG_SCHEMA_VERSION,
      projectId,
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
export function verifyBinding(binding, installed, { artifactPath, installedRoot } = {}) {
  if (!binding) return { ok: false, code: "unbound", action: "Run the explicit bind step; nothing was installed implicitly." };
  const { configSchemaVersion, projectId, guidance, verification, ...pinFields } = binding;
  const errors = validatePin(pinFields);
  if (!projectId) errors.push("binding lacks projectId");
  if (configSchemaVersion !== CONFIG_SCHEMA_VERSION) {
    errors.push(`config schema ${configSchemaVersion} is not supported (expected ${CONFIG_SCHEMA_VERSION})`);
  }
  if (!installed) errors.push("installed runtime has no build identity");
  else {
    for (const field of ["package", "version", "sourceCommit", "sourceTree", "protocolVersion"]) {
      if (binding[field] !== installed[field]) {
        errors.push(`${field} mismatch: pinned ${binding[field]}, installed ${installed[field]}`);
      }
    }
  }
  if (installedRoot && installedFilesDigest(installedRoot) !== binding.filesDigest) {
    errors.push("installed runtime files do not match the pinned filesDigest");
  }
  if (artifactPath) {
    const actual = artifactIntegrity(artifactPath);
    if (actual !== binding.integrity) errors.push("artifact integrity does not match the pin");
  }
  return errors.length === 0 ? { ok: true, code: "bound" } : { ok: false, code: "mismatch", errors };
}

// Evidence stays valid only for the exact source/artifact identity it measured.
export function evidenceIsCurrent(evidence, identity) {
  const fields = ["sourceTree", "integrity", "protocolVersion"];
  if (fields.some((field) => evidence?.[field] === undefined || evidence[field] === null || evidence[field] === "")) return false;
  if (fields.some((field) => identity?.[field] === undefined || identity[field] === null || identity[field] === "")) return false;
  return (
    evidence?.sourceTree === identity?.sourceTree &&
    evidence?.integrity === identity?.integrity &&
    evidence?.protocolVersion === identity?.protocolVersion
  );
}
