#!/usr/bin/env node
// Read-only readiness check for a live M1 run (actual Codex coordinator, OpenCode/DO
// writer, DO reviewer, dedicated Convex service). It makes no model calls, spends
// nothing and never prints credential values: it reports what is present, missing or
// failing so the owner can grant exactly what a live run needs.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createConvexStateAdapter, QUALIFICATION_LEVELS, validateEnvelope } from "../packages/runtime/src/index.mjs";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function command(binary, args) {
  const run = spawnSync(binary, args, { encoding: "utf8", timeout: 20_000 });
  return run.error ? null : { status: run.status, output: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}

export async function m1Preflight({ env = process.env, run = command } = {}) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  const codexVersion = run("codex", ["--version"]);
  add("codex-cli", codexVersion?.status === 0 ? "ok" : "missing", codexVersion?.output.trim() || "codex CLI not found");
  const codexLogin = run("codex", ["login", "status"]);
  add("codex-login", codexLogin?.status === 0 && /logged in/i.test(codexLogin.output) ? "ok" : "missing", codexLogin ? codexLogin.output.split("\n")[0] : "unavailable");

  const opencodeVersion = run("opencode", ["--version"]);
  add("opencode-cli", opencodeVersion?.status === 0 ? "ok" : "missing", opencodeVersion?.output.trim() || "opencode CLI not found");
  const providers = run("opencode", ["providers", "list"]);
  // Names only: whether a DigitalOcean credential entry exists, never its value.
  add("opencode-do-credential", providers && /DigitalOcean/i.test(providers.output) ? "ok" : "missing", "DigitalOcean provider credential entry in OpenCode");

  const convexUrl = env.AI_OS_CONVEX_URL;
  const environment = env.AI_OS_CONVEX_ENVIRONMENT;
  const tokensPresent = Boolean(env.AI_OS_COORDINATOR_TOKEN) && Boolean(env.AI_OS_WORKER_TOKEN);
  add("convex-url", convexUrl ? "ok" : "missing", convexUrl ? new URL(convexUrl).host : "AI_OS_CONVEX_URL not set (no approved deployment)");
  add("convex-environment", environment ? "ok" : "missing", environment ?? "AI_OS_CONVEX_ENVIRONMENT not set");
  add("convex-tokens", tokensPresent ? "ok" : "missing", "AI_OS_COORDINATOR_TOKEN and AI_OS_WORKER_TOKEN (presence only)");
  if (convexUrl && environment && tokensPresent) {
    try {
      const state = await createConvexStateAdapter({
        url: convexUrl,
        coordinatorToken: () => env.AI_OS_COORDINATOR_TOKEN,
        workerToken: () => env.AI_OS_WORKER_TOKEN,
        expectedEnvironment: environment,
        // Only loopback http can be enabled (local test services); remote stays https-only.
        allowLoopbackHttp: env.AI_OS_CONVEX_ALLOW_LOOPBACK === "1",
      });
      add("convex-service", "ok", `api ${state.serverInfo.apiVersion}, schema ${state.serverInfo.schemaVersion}, environment ${state.serverInfo.environment}`);
    } catch (error) {
      add("convex-service", "failed", `${error.code ?? "error"}: ${error.message}`);
    }
  } else {
    add("convex-service", "missing", "not checked: deployment, environment or tokens missing");
  }

  const envelopePath = env.AI_OS_ENVELOPE;
  if (!envelopePath || !fs.existsSync(envelopePath)) {
    add("spend-envelope", "missing", "AI_OS_ENVELOPE: no owner-approved DO envelope file");
  } else {
    const envelope = JSON.parse(fs.readFileSync(envelopePath, "utf8"));
    const errors = validateEnvelope(envelope);
    if (envelope.funding !== "downstream-do") errors.push("funding must be downstream-do for participant work");
    if (!envelope.approvedBy || !envelope.approvedAt) errors.push("envelope needs approvedBy and approvedAt (owner authorization)");
    if (Date.now() >= envelope.expiresAt) errors.push("envelope expired");
    add("spend-envelope", errors.length ? "failed" : "ok", errors.length ? errors.join("; ") : `${envelope.id}: ${envelope.limits.calls} calls, ${envelope.limits.credits} credits`);
  }

  const routesPath = env.AI_OS_ROUTES;
  if (!routesPath || !fs.existsSync(routesPath)) {
    add("qualified-routes", "missing", "AI_OS_ROUTES: no author/reviewer routes with lab prequalification records");
  } else {
    const routes = JSON.parse(fs.readFileSync(routesPath, "utf8"));
    const problems = [];
    for (const [label, entry] of [["author", routes.author], ...(routes.reviewers ?? []).map((item, index) => [`reviewer-${index}`, item])]) {
      const records = entry?.catalogEntry?.qualifications ?? [];
      const live = records.filter((record) => record.evidence?.kind !== "mock" && QUALIFICATION_LEVELS.indexOf(record.level) >= QUALIFICATION_LEVELS.indexOf("qualified-for-lab"));
      if (!live.length) problems.push(`${label} ${entry?.catalogEntry?.modelId ?? "?"} has no live lab qualification`);
    }
    if (!(routes.reviewers ?? []).length) problems.push("no reviewer routes");
    add("qualified-routes", problems.length ? "failed" : "ok", problems.join("; ") || "author and reviewers prequalified for lab");
  }

  const toolsReady = fs.existsSync(path.join(workspace, "lab/evaluator-tools/node_modules/playwright-core"));
  add("lab-evaluator-tools", toolsReady ? "ok" : "missing", toolsReady ? "playwright-core installed" : "run npm ci --prefix lab/evaluator-tools");

  const ready = checks.every((check) => check.status === "ok");
  return { ready, checks, note: "Preflight only. Passing it authorizes nothing by itself; a live run still needs the owner's go-ahead." };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await m1Preflight();
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ready ? 0 : 1;
}
