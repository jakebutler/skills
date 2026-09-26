import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildCheckpoint, persistCheckpoint } from "./lifecycle.mjs";
import { checkCoordinator, checkDelegatedRoute, currentCoordinator, recordAuthor, relevantFamilies, reserveReviewerFamily } from "./policy.mjs";
import { buildReviewPacket, freezeCandidate, readiness, runReview } from "./review.mjs";
import { createTelemetryLedger } from "./telemetry.mjs";
import { prepareWorkspace, runWorker } from "./worker.mjs";

// M1: one complete bounded feature loop with advanced components disabled.
// Coordinator (this process, bound to the actual Codex session) -> optional grounded
// DO orientation -> one OpenCode/DO writer -> deterministic checks -> coordinator
// integration -> frozen candidate -> outside-family DO review -> at most one bounded
// repair -> shared checkpoint. Every missing piece is a blocker, never a success.
// Every delegated model call (orientation, writer, reviewer) goes through the
// dispatcher and the session's close/cancel supervision.

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

function commitCandidate(workspace, message) {
  const env = { PATH: process.env.PATH, HOME: workspace, GIT_AUTHOR_NAME: "ai-os-coordinator", GIT_AUTHOR_EMAIL: "coordinator@invalid", GIT_COMMITTER_NAME: "ai-os-coordinator", GIT_COMMITTER_EMAIL: "coordinator@invalid" };
  execFileSync("git", ["add", "-A"], { cwd: workspace, env });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: workspace, env });
}

export async function runFeatureLoop({
  task, // { id, scope, title, acceptance }
  packet, // buildWorkerPacket(...) result
  sourceRepo,
  baseCommit,
  policy,
  provenance,
  dispatcher,
  session,
  state, // shared-state adapter
  workerSession, // { subject, sessionId } assigned to the writer
  author, // { route, model, executor, qualification }
  reviewers, // [{ route, qualification }] in preference order
  transport, // DO transport for review
  orientation = null, // { reader, question, scope, route, qualification }
  guidance = [],
  maxRepairs = 1,
  root,
  localCheckpointDir = null, // default: a private per-run directory, created only if needed
  telemetry = null,
  now = () => Date.now(),
}) {
  const report = { taskId: task.id, attempts: [], reviews: [], blockers: [], status: "blocked" };
  const telemetryLedger = telemetry ?? createTelemetryLedger({ now });
  const telemetrySource = { kind: "runtime", name: "feature-loop", version: "s13" };
  const telemetryPolicyVersion = sha256(JSON.stringify(policy));
  let candidate = null;
  let lastChecks = null;
  const block = (reason) => {
    report.blockers.push(reason);
    return report;
  };
  const epoch = () => currentCoordinator(provenance)?.epoch;
  const purposeFor = (route, role) => role === "review"
    ? (route.purpose === "evaluator" ? "advanced-evaluation" : "review")
    : route.purpose === "construction"
      ? "construction"
      : route.purpose === "produced-app-runtime"
        ? "produced-app-runtime"
        : route.purpose === "evaluator"
          ? "advanced-evaluation"
          : "downstream";
  const fundingFor = (route) => route.purpose === "construction"
    ? "construction-subscription"
    : route.purpose === "produced-app-runtime"
      ? "produced-app"
      : route.purpose === "evaluator"
        ? "grader"
        : "downstream-credits";
  const resourceCategoryFor = (route, role) => role === "review" || route.purpose === "evaluator"
    ? "advanced-evaluation"
    : route.purpose === "construction"
      ? "construction-subscription"
      : route.purpose === "produced-app-runtime"
        ? "produced-app-runtime"
        : "downstream-credits";
  const usageReturned = (usage) => ({
    inputTokens: Number.isFinite(usage?.input) ? usage.input : usage?.inputTokens,
    outputTokens: Number.isFinite(usage?.output) ? usage.output : usage?.outputTokens,
    reasoningTokens: usage?.reasoningTokens,
    totalTokens: Number.isFinite(usage?.totalTokens)
      ? usage.totalTokens
      : Number.isFinite(usage?.tokens)
        ? usage.tokens
        : Number.isFinite(usage?.input) && Number.isFinite(usage?.output)
          ? usage.input + usage.output
          : null,
  });
  const costReturned = (usage) => ({
    credits: usage?.credits,
    cashEquivalentUsd: Number.isFinite(usage?.cashEquivalentUsd) ? usage.cashEquivalentUsd : usage?.costUsd,
    actualCashUsd: usage?.actualCashUsd,
  });

  // 0. The coordinator itself must satisfy the selected profile.
  const coordinator = currentCoordinator(provenance);
  const coordinatorCheck = coordinator ? checkCoordinator(policy, coordinator.identity) : { ok: false, reasons: ["no coordinator bound"] };
  if (!coordinatorCheck.ok) return finish(block(`coordinator not allowed by ${policy.profile}: ${coordinatorCheck.reasons.join("; ")}`));
  if (author.model !== author.route.catalogEntry?.modelId || author.model !== author.route.identity.observedModel) {
    return finish(block("author model does not match its permitted route"));
  }

  // 1. Reserve the outside reviewer family before any writer is dispatched.
  const reviewerFamilies = reviewers.map((reviewer) => reviewer.route.identity.family);
  const reservation = reserveReviewerFamily(provenance, reviewerFamilies, { plannedWriterFamilies: author.route.identity.families });
  if (!reservation.ok) return finish(block(`reviewer reservation failed: ${reservation.reason}`));
  report.reservedReviewerFamily = reservation.family;

  // Run one delegated call under a permit and the session's supervision.
  async function supervised({ attemptId, role, route, qualification, estimate, kind = "initial", generation, work }) {
    // Refresh the authoritative task generation from shared state right before the
    // permit, so a task advanced elsewhere fences this call.
    if (report.sharedTaskId) {
      try {
        await state.getTask(report.sharedTaskId);
      } catch (error) {
        return { denied: `${role} dispatch denied (task refresh failed: ${error.code ?? "error"}): ${error.message}` };
      }
    }
    let permit;
    try {
      permit = dispatcher.permit({ taskId: provenance.taskId, taskGeneration: generation, coordinatorEpoch: epoch(), role, route, qualification, estimate, kind });
    } catch (error) {
      return { denied: `${role} dispatch denied (${error.code ?? "error"}): ${error.message}` };
    }
    const abort = new AbortController();
    session.register({ attemptId, permitId: permit.id, routeId: route.id, deadline: now() + (estimate.wallMs ?? packet.limits.wallMs), leaseExpiresAt: now() + (estimate.wallMs ?? packet.limits.wallMs), cancel: () => abort.abort() });
    const telemetryBase = {
      source: telemetrySource,
      policyVersion: telemetryPolicyVersion,
      sessionId: currentCoordinator(provenance)?.identity.sessionId ?? null,
      taskId: task.id,
      attemptId,
      purpose: purposeFor(route, role),
      funding: fundingFor(route),
      resourceCategory: resourceCategoryFor(route, role),
      request: { host: route.host, provider: route.provider, model: route.identity.observedModel, family: route.identity.family },
      details: { permitId: permit.id, attemptKind: kind, role },
    };
    telemetryLedger.emit({ ...telemetryBase, kind: "reservation", dedupKey: `reservation:${permit.id}`, cost: { credits: estimate.credits } });
    const started = session.start(attemptId);
    if (!started.ok) {
      telemetryLedger.emit({ ...telemetryBase, kind: "settlement", dedupKey: `settlement:${permit.id}`, outcome: "not-run", details: { ...telemetryBase.details, status: "not-started" } });
      return { denied: `${role} not started: ${started.reason}` };
    }
    const startedAt = now();
    telemetryLedger.emit({ ...telemetryBase, kind: "attempt", dedupKey: `attempt:${permit.id}`, at: startedAt, usageRequested: { totalTokens: estimate.tokens }, cost: { credits: estimate.credits } });
    const value = await work(abort.signal);
    const status = session.attempts().find((item) => item.attemptId === attemptId)?.status;
    const interrupted = !["running", "draining"].includes(status);
    return { value, permitId: permit.id, attemptId, interrupted, status, startedAt, role, route, estimate };
  }
  const settle = (run, outcome, usage, telemetryUsage = usage) => {
    if (!run.interrupted) session.finish(run.attemptId, { outcome, usage });
    telemetryLedger.emit({
      source: telemetrySource,
      policyVersion: telemetryPolicyVersion,
      sessionId: currentCoordinator(provenance)?.identity.sessionId ?? null,
      taskId: task.id,
      attemptId: run.attemptId,
      kind: "settlement",
      dedupKey: `settlement:${run.permitId}`,
      purpose: purposeFor(run.route, run.role),
      funding: fundingFor(run.route),
      resourceCategory: resourceCategoryFor(run.route, run.role),
      request: { host: run.route.host, provider: run.route.provider, model: run.route.identity.observedModel, family: run.route.identity.family },
      usageReturned: usageReturned(telemetryUsage),
      cost: costReturned(telemetryUsage),
      time: { latencyMs: Number.isFinite(run.startedAt) ? Math.max(0, now() - run.startedAt) : null },
      outcome,
      details: { permitId: run.permitId, settlementId: run.permitId, role: run.role, status: outcome },
    });
  };

  // 2. Shared task state (before any delegated call, so permits fence on it).
  const created = await state.createTask({ scope: task.scope, title: task.title, acceptance: task.acceptance, sourceIdentity: { baseCommit }, idempotencyKey: `create-${task.id}` });
  report.sharedTaskId = created.taskId;

  // 3. Optional grounded orientation: a dispatched, accounted delegated read.
  let orientationNotes = [];
  if (orientation) {
    const read = await supervised({
      attemptId: `${task.id}-orientation`,
      role: "read",
      route: orientation.route,
      qualification: orientation.qualification,
      estimate: { tokens: 10_000, credits: 0.2, wallMs: 120_000 },
      generation: (await state.getTask(created.taskId)).generation,
      work: (signal) => orientation.reader.read({ question: orientation.question, scope: orientation.scope, signal }),
    });
    if (read.denied) return finish(block(read.denied));
    const result = read.value;
    settle(read, ["results", "no-results", "partial", "truncated"].includes(result.status) ? "success" : "failure", result.metrics?.totalTokens ? { tokens: result.metrics.totalTokens } : null);
    if (read.interrupted) return finish(block("orientation interrupted"));
    report.orientation = { status: result.status, findings: result.findings?.length ?? 0 };
    orientationNotes = (result.findings ?? []).filter((finding) => finding.verified).map((finding) => `- ${finding.claim} (${finding.path}:${finding.startLine})`);
  }

  let workspace = prepareWorkspace({ sourceRepo, baseCommit, root });
  let findingsForRepair = [];
  const reviewsOfCandidates = [];
  for (let round = 0; round <= maxRepairs; round += 1) {
    const kind = round === 0 ? "initial" : "repair";
    const assigned = await state.assignTask({ taskId: created.taskId, subject: workerSession.subject, sessionId: workerSession.sessionId });
    const claim = await state.claimTask({ taskId: created.taskId, expectedRevision: assigned.revision, sessionId: workerSession.sessionId, leaseMs: packet.limits.wallMs * 3 + 120_000, idempotencyKey: `claim-${task.id}-${round}` });
    if (claim.blocked) return finish(block(`shared state: ${claim.blocked}`));

    const repairPacket = findingsForRepair.length ? { ...packet, text: `${packet.text}\n\n## Fix these review findings or failing checks\n${findingsForRepair.join("\n")}` } : packet;
    const orientedPacket = orientationNotes.length ? { ...repairPacket, text: `${repairPacket.text}\n\n## Verified context\n${orientationNotes.join("\n")}` } : repairPacket;
    let enteredShared = false;
    const writer = await supervised({
      attemptId: `${task.id}-writer-${round}`,
      role: "implement",
      route: author.route,
      qualification: author.qualification,
      estimate: { tokens: 50_000, credits: 1, wallMs: packet.limits.wallMs },
      kind,
      generation: claim.generation,
      work: async (signal) => {
        await state.markEntered({ attemptId: claim.attemptId, generation: claim.generation, effect: { kind: "opencode-run", model: author.model }, idempotencyKey: `enter-${task.id}-${round}` });
        enteredShared = true;
        return runWorker({ packet: orientedPacket, workspace, model: author.model, executor: author.executor, signal, root });
      },
    });
    if (writer.denied) {
      // Nothing was launched: return the unentered shared attempt.
      // Best effort: shared state may be the thing that failed; the lease then expires.
      if (!enteredShared) {
        try {
          await state.releaseAttempt({ attemptId: claim.attemptId, generation: claim.generation });
        } catch (error) {
          report.warnings = [...(report.warnings ?? []), `attempt release failed: ${error.code ?? "error"}`];
        }
      }
      return finish(block(writer.denied));
    }
    const result = writer.value;
    report.attempts.push({ round, kind, status: result.status, files: result.files ?? [], identity: result.identity?.observedModel ?? null, usage: result.usage, problems: result.problems ?? [] });
    const outcome = result.status === "candidate-ready" ? "success" : result.status === "failed-checks" ? "failure" : "uncertain";
    const runtimeUsage = result.usage?.reported ? { tokens: result.usage.input + result.usage.output } : null;
    const telemetryUsage = result.usage?.reported ? {
      inputTokens: result.usage.input,
      outputTokens: result.usage.output,
      totalTokens: result.usage.input + result.usage.output,
      cashEquivalentUsd: result.usage.costUsd,
    } : null;
    settle(writer, outcome, runtimeUsage, telemetryUsage);

    if (outcome !== "uncertain" && !writer.interrupted) {
      const finalized = await state.finalizeAttempt({ attemptId: claim.attemptId, generation: claim.generation, outcome: outcome === "success" ? "succeeded" : "failed", result: { status: result.status, patchHash: result.patchHash ?? null }, identities: { author: result.identity?.observedModel ?? null }, nextAction: outcome === "success" ? "review" : "repair or coordinator inspection", idempotencyKey: `finalize-${task.id}-${round}` });
      if (!finalized.accepted) return finish(block("shared state quarantined the writer result (lease expired or superseded)"));
    } else {
      report.blockers.push("shared attempt left entered-unknown for reconciliation");
    }

    // Any incorporated code makes its family an author, verified or not.
    recordAuthor(provenance, { attemptId: writer.attemptId, identity: result.identity, role: "implement" });
    if (writer.interrupted || result.status === "interrupted") return finish(block("writer interrupted (close or cancel); effects are uncertain"));
    if (result.status !== "candidate-ready" && result.status !== "failed-checks") return finish(block(`writer result ${result.status}: ${(result.problems ?? []).join("; ")}`));
    if (!result.identity?.verified) return finish(block("writer model identity is unverified; outside-family review cannot be established"));
    // The model that actually wrote must be the permitted, in-profile route.
    const observedRoute = checkDelegatedRoute(policy, { role: "implement", route: { ...author.route, identity: result.identity } });
    if (result.identity.observedModel !== author.route.identity.observedModel || !observedRoute.ok) {
      return finish(block(`observed writer ${result.identity.observedModel} does not match the permitted route: ${(observedRoute.reasons ?? []).join("; ")}`));
    }
    lastChecks = result.checks.map((check) => ({ ...check, headTree: result.tree }));
    if (result.status === "failed-checks") {
      if (round < maxRepairs) {
        findingsForRepair = result.checks.filter((check) => !check.passed).map((check) => `- \`${check.command}\` exited ${check.exitCode}: ${check.outputExcerpt.slice(-400)}`);
        workspace = prepareWorkspace({ sourceRepo, baseCommit, root });
        continue;
      }
      return finish(block("focused checks still fail after the bounded repair"));
    }

    // 4. Coordinator integrates the deterministic patch and freezes the candidate.
    commitCandidate(workspace.dir, `candidate for ${task.id} round ${round}`);
    candidate = freezeCandidate({ repoRoot: workspace.dir, base: workspace.baseCommit, policy, guidance, acceptance: task.acceptance });

    // 5. Required outside-family DO review of the frozen candidate, supervised.
    const reviewPacket = buildReviewPacket(candidate, { checks: lastChecks.map(({ command, exitCode, headTree, outputExcerpt }) => ({ command, exitCode: exitCode ?? -1, headTree, outputExcerpt })) });
    let review = null;
    for (const [index, reviewer] of reviewers.entries()) {
      const reviewRun = await supervised({
        attemptId: `${task.id}-review-${round}-${index}`,
        role: "review",
        route: reviewer.route,
        qualification: reviewer.qualification,
        estimate: { tokens: 20_000, credits: 0.5, wallMs: 300_000 },
        generation: claim.generation,
        work: (signal) => runReview({ policy, provenance, route: reviewer.route, transport, candidate, packet: reviewPacket, repoRoot: workspace.dir, signal }),
      });
      if (reviewRun.denied) {
        report.reviews.push({ reviewer: reviewer.route.id, status: "not-dispatched", problems: [reviewRun.denied] });
        continue;
      }
      const reviewed = reviewRun.value;
      const runtimeUsage = reviewed.usage?.totalTokens ? { tokens: reviewed.usage.totalTokens } : null;
      const telemetryUsage = reviewed.usage?.totalTokens ? { totalTokens: reviewed.usage.totalTokens } : null;
      settle(reviewRun, reviewed.status === "timeout" ? "uncertain" : ["no-findings", "findings"].includes(reviewed.status) ? "success" : "failure", runtimeUsage, telemetryUsage);
      report.reviews.push({ reviewer: reviewer.route.id, status: reviewRun.interrupted ? "interrupted" : reviewed.status, findings: reviewed.findings.length, problems: reviewed.problems ?? [] });
      if (reviewRun.interrupted) return finish(block("review interrupted (close or cancel); no readiness"));
      reviewsOfCandidates.push(reviewed);
      if (["no-findings", "findings"].includes(reviewed.status)) {
        review = reviewed;
        await state.recordReview({ taskId: created.taskId, candidateId: candidate.id, receiptHash: reviewed.receipt.resultHash, status: reviewed.status, reviewerFamilies: reviewed.reviewer.families, findingsCount: reviewed.findings.length });
        break;
      }
    }
    if (!review) return finish(block("no eligible outside-family review completed for the frozen candidate"));
    // All reviews of this exact candidate count, so an earlier P0/P1 stays open.
    const gate = readiness({ provenance, candidate, checks: lastChecks.map((check) => ({ ...check, exitCode: check.exitCode ?? -1 })), reviews: reviewsOfCandidates });
    report.readiness = gate;
    if (gate.ready) {
      report.status = "ready";
      return finish(report);
    }
    const blocking = reviewsOfCandidates.filter((item) => item.candidateId === candidate.id).flatMap((item) => item.findings).filter((finding) => ["P0", "P1"].includes(finding.severity));
    if (blocking.length && round < maxRepairs) {
      findingsForRepair = blocking.map((finding) => `- ${finding.severity} ${finding.path}:${finding.line} ${finding.title}: ${finding.failure}`);
      await state.reopenForRepair({ taskId: created.taskId, reason: `${blocking.length} blocking review finding(s)`, candidateId: candidate.id });
      workspace = prepareWorkspace({ sourceRepo, baseCommit, root });
      continue;
    }
    return finish(block(`not ready: ${gate.blockers.join("; ")}`));
  }
  return finish(block("bounded repair budget exhausted"));

  // 6. Shared checkpoint of exactly what happened; local fallback if storage fails.
  function checkpointFor(finalReport) {
    return buildCheckpoint({
      taskId: task.id,
      sessionId: currentCoordinator(provenance)?.identity.sessionId ?? "unknown",
      coordinatorEpochs: provenance.epochs.map(({ epoch: number, identity }) => ({ epoch: number, host: identity.host, observedModel: identity.observedModel })),
      authorFamilies: [...relevantFamilies(provenance)],
      reservedReviewerFamily: provenance.reservedReviewerFamily ?? null,
      source: { baseCommit, headCommit: candidate?.headCommit ?? baseCommit, patchHash: candidate?.patchHash ?? sha256("") },
      policyIdentity: sha256(JSON.stringify(policy)),
      // A check that timed out or could not start has no exit code; record it as -1.
      checks: (lastChecks ?? []).map(({ command, exitCode, timedOut }) => ({ command, exitCode: Number.isInteger(exitCode) ? exitCode : -1, ...(timedOut ? { timedOut } : {}) })),
      usage: dispatcher.usage(),
      telemetry: telemetryLedger.snapshot(),
      reservations: [{ kind: "reviewer-family", value: provenance.reservedReviewerFamily ?? null }],
      attempts: finalReport.attempts,
      outstandingProcesses: [],
      uncertainEffects: dispatcher.permits().filter((item) => item.state === "uncertain").map((item) => ({ id: item.id, role: item.role })),
      stopReason: finalReport.status === "ready" ? "candidate ready for integration decision" : "blocked",
      blockers: finalReport.blockers,
      nextAction: finalReport.status === "ready" ? `coordinator decides whether to integrate candidate ${candidate.id}` : `resolve: ${finalReport.blockers[0]}`,
    });
  }

  async function finish(finalReport) {
    finalReport.telemetry = telemetryLedger.report();
    let checkpoint = checkpointFor(finalReport);
    if (report.sharedTaskId) {
      const body = JSON.stringify(checkpoint);
      let storeError = null;
      try {
        await state.recordArtifact({ taskId: report.sharedTaskId, kind: "checkpoint", sha256: sha256(body), bytes: Buffer.byteLength(body), inline: body });
      } catch (error) {
        storeError = error;
      }
      if (storeError) {
        // Without the shared checkpoint the loop is not complete: the local recovery
        // evidence must say so too.
        finalReport.status = "blocked";
        finalReport.blockers.push(`shared checkpoint storage unavailable: ${storeError.message}`);
        checkpoint = checkpointFor(finalReport);
        let localDir = localCheckpointDir;
        if (!localDir) {
          const parent = root ?? os.tmpdir();
          fs.mkdirSync(parent, { recursive: true });
          localDir = fs.mkdtempSync(path.join(parent, "ai-os-checkpoint-"));
        }
        const stored = await persistCheckpoint(checkpoint, { store: () => Promise.reject(storeError), localDir });
        finalReport.localCheckpoint = stored.localRecovery;
      }
    }
    finalReport.candidate = candidate ? { id: candidate.id, baseCommit: candidate.baseCommit, headTree: candidate.headTree, patch: candidate.patch, patchHash: candidate.patchHash, changedFiles: candidate.changedFiles } : null;
    finalReport.checkpoint = checkpoint;
    return finalReport;
  }
}
