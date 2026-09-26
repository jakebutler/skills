import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { buildCheckpoint } from "./lifecycle.mjs";
import { recordAuthor, relevantFamilies, reserveReviewerFamily } from "./policy.mjs";
import { buildReviewPacket, freezeCandidate, readiness, runReview } from "./review.mjs";
import { prepareWorkspace, runWorker } from "./worker.mjs";

// M1: one complete bounded feature loop with advanced components disabled.
// Coordinator (this process, bound to the actual Codex session) -> optional grounded
// DO orientation -> one OpenCode/DO writer -> deterministic checks -> coordinator
// integration -> frozen candidate -> outside-family DO review -> at most one bounded
// repair -> shared checkpoint. Every missing piece is a blocker, never a success.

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
  state, // shared-state adapter (createTask, assignTask, claimTask, markEntered, finalizeAttempt, recordReview, recordArtifact)
  workerSession, // { subject, sessionId } assigned to the writer
  author, // { route, model, executor, qualification }
  reviewers, // [{ route, qualification }] in preference order
  transport, // DO transport for review (and orientation)
  orientation = null, // { reader, question, scope }
  guidance = [],
  maxRepairs = 1,
  root,
  now = () => Date.now(),
}) {
  const report = { taskId: task.id, attempts: [], reviews: [], blockers: [], status: "blocked" };
  let candidate = null;
  let lastChecks = null;
  const block = (reason) => {
    report.blockers.push(reason);
    return report;
  };

  // 1. Reserve the outside reviewer family before any writer is dispatched.
  const reviewerFamilies = reviewers.map((reviewer) => reviewer.route.identity.family);
  const reservation = reserveReviewerFamily(provenance, reviewerFamilies, { plannedWriterFamilies: author.route.identity.families });
  if (!reservation.ok) return finish(block(`reviewer reservation failed: ${reservation.reason}`));
  report.reservedReviewerFamily = reservation.family;

  // 2. Optional grounded orientation: only mechanically verified findings reach the writer.
  let orientationNotes = [];
  if (orientation) {
    const read = await orientation.reader.read({ question: orientation.question, scope: orientation.scope });
    report.orientation = { status: read.status, findings: read.findings?.length ?? 0 };
    orientationNotes = (read.findings ?? []).filter((finding) => finding.verified).map((finding) => `- ${finding.claim} (${finding.path}:${finding.startLine})`);
  }

  // 3. Shared task state.
  const created = await state.createTask({ scope: task.scope, title: task.title, acceptance: task.acceptance, sourceIdentity: { baseCommit }, idempotencyKey: `create-${task.id}` });
  report.sharedTaskId = created.taskId;

  let workspace = prepareWorkspace({ sourceRepo, baseCommit, root });
  let findingsForRepair = [];
  for (let round = 0; round <= maxRepairs; round += 1) {
    const kind = round === 0 ? "initial" : "repair";
    const assigned = await state.assignTask({ taskId: created.taskId, subject: workerSession.subject, sessionId: workerSession.sessionId });
    const claim = await state.claimTask({ taskId: created.taskId, expectedRevision: assigned.revision, sessionId: workerSession.sessionId, leaseMs: packet.limits.wallMs + 60_000, idempotencyKey: `claim-${task.id}-${round}` });
    if (claim.blocked) return finish(block(`shared state: ${claim.blocked}`));

    let permit;
    try {
      permit = dispatcher.permit({ taskId: provenance.taskId, taskGeneration: claim.generation, coordinatorEpoch: provenance.epochs.at(-1).epoch, role: "implement", route: author.route, qualification: author.qualification, estimate: { tokens: 50_000, credits: 1 }, kind });
    } catch (error) {
      return finish(block(`dispatch denied (${error.code ?? "error"}): ${error.message}`));
    }
    const abort = new AbortController();
    const attemptId = `${task.id}-writer-${round}`;
    session.register({ attemptId, permitId: permit.id, routeId: author.route.id, deadline: now() + packet.limits.wallMs, leaseExpiresAt: now() + packet.limits.wallMs, cancel: () => abort.abort() });
    const started = session.start(attemptId);
    if (!started.ok) return finish(block(`writer not started: ${started.reason}`));
    await state.markEntered({ attemptId: claim.attemptId, generation: claim.generation, effect: { kind: "opencode-run", model: author.model }, idempotencyKey: `enter-${task.id}-${round}` });

    const repairPacket = findingsForRepair.length
      ? { ...packet, text: `${packet.text}\n\n## Fix these review findings or failing checks\n${findingsForRepair.join("\n")}` }
      : packet;
    const orientedPacket = orientationNotes.length ? { ...repairPacket, text: `${repairPacket.text}\n\n## Verified context\n${orientationNotes.join("\n")}` } : repairPacket;
    const result = await runWorker({ packet: orientedPacket, workspace, model: author.model, executor: author.executor, signal: abort.signal, root });
    report.attempts.push({ round, kind, status: result.status, files: result.files ?? [], identity: result.identity?.observedModel ?? null, usage: result.usage, problems: result.problems ?? [] });

    const outcome = result.status === "candidate-ready" || result.status === "failed-checks" ? (result.status === "candidate-ready" ? "success" : "failure") : "uncertain";
    const sessionAttempt = session.attempts().find((item) => item.attemptId === attemptId);
    if (["running", "draining"].includes(sessionAttempt?.status)) {
      session.finish(attemptId, { outcome, usage: result.usage?.reported ? { tokens: result.usage.input + result.usage.output, credits: result.usage.costUsd } : null });
    }
    if (outcome !== "uncertain") {
      await state.finalizeAttempt({ attemptId: claim.attemptId, generation: claim.generation, outcome: outcome === "success" ? "succeeded" : "failed", result: { status: result.status, patchHash: result.patchHash ?? null }, identities: { author: result.identity?.observedModel ?? null }, nextAction: outcome === "success" ? "review" : "repair or coordinator inspection", idempotencyKey: `finalize-${task.id}-${round}` });
    } else {
      // Unknown effects: leave the shared attempt entered so it must be reconciled.
      report.blockers.push("shared attempt left entered-unknown for reconciliation");
    }

    // Any incorporated code makes its family an author, verified or not.
    recordAuthor(provenance, { attemptId, identity: result.identity, role: "implement" });
    if (result.status === "interrupted") return finish(block("writer interrupted (close or cancel); effects are uncertain"));
    if (result.status !== "candidate-ready" && result.status !== "failed-checks") return finish(block(`writer result ${result.status}: ${(result.problems ?? []).join("; ")}`));
    if (!result.identity?.verified) return finish(block("writer model identity is unverified; outside-family review cannot be established"));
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

    // 5. Required outside-family DO review of the frozen candidate.
    const reviewPacket = buildReviewPacket(candidate, { checks: lastChecks.map(({ command, exitCode, headTree, outputExcerpt }) => ({ command, exitCode, headTree, outputExcerpt })) });
    let review = null;
    for (const reviewer of reviewers) {
      let reviewPermit;
      try {
        reviewPermit = dispatcher.permit({ taskId: provenance.taskId, taskGeneration: claim.generation, coordinatorEpoch: provenance.epochs.at(-1).epoch, role: "review", route: reviewer.route, qualification: reviewer.qualification, estimate: { tokens: 20_000, credits: 0.5 } });
      } catch (error) {
        report.reviews.push({ reviewer: reviewer.route.id, status: "not-dispatched", problems: [error.message] });
        continue;
      }
      dispatcher.enter(reviewPermit.id);
      const reviewed = await runReview({ policy, provenance, route: reviewer.route, transport, candidate, packet: reviewPacket, repoRoot: workspace.dir });
      const usage = reviewed.usage?.totalTokens ? { tokens: reviewed.usage.totalTokens } : null;
      dispatcher.settle(reviewPermit.id, { outcome: ["timeout"].includes(reviewed.status) ? "uncertain" : ["no-findings", "findings"].includes(reviewed.status) ? "success" : "failure", usage });
      report.reviews.push({ reviewer: reviewer.route.id, status: reviewed.status, findings: reviewed.findings.length, problems: reviewed.problems ?? [] });
      if (["no-findings", "findings"].includes(reviewed.status)) {
        review = reviewed;
        await state.recordReview({ taskId: created.taskId, candidateId: candidate.id, receiptHash: reviewed.receipt.resultHash, status: reviewed.status, reviewerFamilies: reviewed.reviewer.families, findingsCount: reviewed.findings.length });
        break;
      }
    }
    if (!review) return finish(block("no eligible outside-family review completed for the frozen candidate"));
    const gate = readiness({ provenance, candidate, checks: lastChecks, reviews: [review] });
    report.readiness = gate;
    if (gate.ready) {
      report.status = "ready";
      return finish(report);
    }
    const blocking = review.findings.filter((finding) => ["P0", "P1"].includes(finding.severity));
    if (blocking.length && round < maxRepairs) {
      findingsForRepair = blocking.map((finding) => `- ${finding.severity} ${finding.path}:${finding.line} ${finding.title}: ${finding.failure}`);
      await state.reopenForRepair({ taskId: created.taskId, reason: `${blocking.length} blocking review finding(s)`, candidateId: candidate.id });
      workspace = prepareWorkspace({ sourceRepo, baseCommit, root });
      continue;
    }
    return finish(block(`not ready: ${gate.blockers.join("; ")}`));
  }
  return finish(block("bounded repair budget exhausted"));

  // 6. Shared checkpoint of exactly what happened.
  async function finish(finalReport) {
    const checkpoint = buildCheckpoint({
      taskId: task.id,
      sessionId: provenance.epochs.at(-1)?.identity.sessionId ?? "unknown",
      coordinatorEpochs: provenance.epochs.map(({ epoch, identity }) => ({ epoch, host: identity.host, observedModel: identity.observedModel })),
      authorFamilies: [...relevantFamilies(provenance)],
      reservedReviewerFamily: provenance.reservedReviewerFamily,
      source: { baseCommit, headCommit: candidate?.headCommit ?? baseCommit, patchHash: candidate?.patchHash ?? sha256("") },
      policyIdentity: sha256(JSON.stringify(policy)),
      checks: (lastChecks ?? []).map(({ command, exitCode }) => ({ command, exitCode })),
      usage: dispatcher.usage(),
      reservations: [{ kind: "reviewer-family", value: provenance.reservedReviewerFamily }],
      attempts: finalReport.attempts,
      outstandingProcesses: [],
      uncertainEffects: dispatcher.permits().filter((item) => item.state === "uncertain").map((item) => ({ id: item.id, role: item.role })),
      stopReason: finalReport.status === "ready" ? "candidate ready for integration decision" : "blocked",
      blockers: finalReport.blockers,
      nextAction: finalReport.status === "ready" ? `coordinator decides whether to integrate candidate ${candidate.id}` : `resolve: ${finalReport.blockers[0]}`,
    });
    const body = JSON.stringify(checkpoint);
    if (report.sharedTaskId) {
      await state.recordArtifact({ taskId: report.sharedTaskId, kind: "checkpoint", sha256: sha256(body), bytes: Buffer.byteLength(body), inline: body });
    }
    finalReport.candidate = candidate ? { id: candidate.id, headTree: candidate.headTree, patchHash: candidate.patchHash, changedFiles: candidate.changedFiles } : null;
    finalReport.checkpoint = checkpoint;
    return finalReport;
  }
}
