import { spawnSync } from "node:child_process";

// Initially supported coordinator hosts. Construction tooling used to build AI OS
// (for example a Claude session) is not a supported runtime host.
export const SUPPORTED_HOSTS = Object.freeze(["codex", "opencode"]);

// Capability evidence levels, weakest to strongest. "cli-help" means the flag or
// subcommand exists in the locally installed CLI's help text; it does not prove the
// behavior under load, cancellation or failure.
export const EVIDENCE_LEVELS = Object.freeze(["unknown", "documented", "cli-help", "local-test", "live-qualified"]);

const capability = (status, evidence, note) => ({ status, evidence, ...(note ? { note } : {}) });

// Observed 2026-09-26 on codex-cli 0.156.1 and opencode 1.18.31 (help text only).
export const HOST_CAPABILITIES = Object.freeze({
  codex: {
    cli: "codex",
    observedVersion: "codex-cli 0.156.1",
    capabilities: {
      nonInteractiveRun: capability("present", "cli-help", "`codex exec`"),
      structuredEvents: capability("present", "cli-help", "`codex exec --json` JSONL events"),
      finalMessageFile: capability("present", "cli-help", "`--output-last-message <FILE>`, `--output-schema <FILE>`"),
      modelSelection: capability("present", "cli-help", "`-m <MODEL>`; availability still needs account verification"),
      sessionResume: capability("present", "cli-help", "`codex exec resume <id>` / `fork`"),
      sandboxControl: capability("present", "cli-help", "`-s read-only|workspace-write|...`"),
      identityEvidence: capability("present", "local-test", "exec/review print model, provider and session id headers"),
      cancellation: capability("unknown", "unknown", "process signal semantics for in-flight tool calls not yet tested"),
      usageReporting: capability("unknown", "unknown", "token usage fields in JSON events not yet verified"),
      instructionReload: capability("unknown", "unknown", "AGENTS.md reload within a resumed session not yet tested"),
      hooks: capability("unknown", "unknown", "hook parity with other hosts is not assumed"),
    },
  },
  opencode: {
    cli: "opencode",
    observedVersion: "1.18.31",
    capabilities: {
      nonInteractiveRun: capability("present", "cli-help", "`opencode run [message]`"),
      structuredEvents: capability("present", "cli-help", "`opencode run --format json` raw JSON events"),
      finalMessageFile: capability("unknown", "unknown", "no dedicated last-message file flag observed"),
      modelSelection: capability("present", "cli-help", "`-m provider/model`, `--variant` effort"),
      sessionResume: capability("present", "cli-help", "`--session <id>`, `--continue`, `--fork`"),
      sandboxControl: capability("unknown", "unknown", "permission config exists; `--auto` approves undenied permissions"),
      identityEvidence: capability("unknown", "unknown", "model/provider identity in JSON events not yet verified"),
      cancellation: capability("unknown", "unknown", "not yet tested"),
      usageReporting: capability("present", "cli-help", "`opencode stats` reports token usage and cost; per-run attribution unverified"),
      instructionReload: capability("unknown", "unknown", "not yet tested"),
      hooks: capability("unknown", "unknown", "plugin system exists; parity not assumed"),
      serverMode: capability("present", "cli-help", "`opencode serve` / `run --attach <url>`"),
    },
  },
});

export function assertSupportedHost(hostId) {
  if (!SUPPORTED_HOSTS.includes(hostId)) {
    throw new Error(`host ${hostId} is not a supported AI OS coordinator host (supported: ${SUPPORTED_HOSTS.join(", ")})`);
  }
  return HOST_CAPABILITIES[hostId];
}

// Discovery only: an installed binary says nothing about credentials, model
// availability, qualification or spend permission.
export function probeHost(hostId, { run = spawnSync } = {}) {
  const host = assertSupportedHost(hostId);
  const result = run(host.cli, ["--version"], { encoding: "utf8", timeout: 10_000 });
  if (result.error || result.status !== 0) return { host: hostId, installed: false };
  return { host: hostId, installed: true, version: String(result.stdout).trim() };
}

export function hasCapability(hostId, name, minimumEvidence = "cli-help") {
  if (!EVIDENCE_LEVELS.includes(minimumEvidence)) throw new Error(`unknown evidence level ${minimumEvidence}`);
  const record = assertSupportedHost(hostId).capabilities[name];
  if (!record || record.status !== "present") return false;
  return EVIDENCE_LEVELS.indexOf(record.evidence) >= EVIDENCE_LEVELS.indexOf(minimumEvidence);
}
