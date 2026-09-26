import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export * from "./access.mjs";
export * from "./binding.mjs";
export * from "./context.mjs";
export * from "./continuity.mjs";
export * from "./continuity-operations.mjs";
export * from "./convex-state.mjs";
export * from "./dispatch.mjs";
export * from "./do-catalog.mjs";
export * from "./do-transport.mjs";
export * from "./families.mjs";
export * from "./feature-loop.mjs";
export * from "./hosts.mjs";
export * from "./instructions.mjs";
export * from "./integration.mjs";
export * from "./lessons.mjs";
export * from "./lifecycle.mjs";
export * from "./local-cache.mjs";
export * from "./policy.mjs";
export * from "./protocol.mjs";
export * from "./reader.mjs";
export * from "./skills.mjs";
export * from "./worker.mjs";
export * from "./review.mjs";
export * from "./scheduler.mjs";
export * from "./telemetry.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function packageInfo() {
  return JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
}

// Present only in a packed artifact; a source checkout has no build identity.
export function buildIdentity() {
  const identityPath = path.join(packageRoot, "build-identity.json");
  return fs.existsSync(identityPath) ? JSON.parse(fs.readFileSync(identityPath, "utf8")) : null;
}
