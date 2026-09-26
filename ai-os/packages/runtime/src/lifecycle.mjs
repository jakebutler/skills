import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Coordinator session lifecycle, independent of task outcome.
//   active -> draining (close) -> paused      bounded finish of admitted attempts
//   active|draining -> cancelled (cancel)     stop, preserve partial/unknown outcomes
// Neither path starts new coordination or unattended work.

export const SESSION_STATES = Object.freeze(["active", "draining", "paused", "cancelled"]);

// Steps an admitted attempt may take while draining, inside its original envelope.
export const DRAIN_ALLOWED_STEPS = Object.freeze(["model-call", "tool", "edit", "check", "checkpoint", "finish-review"]);
// Never allowed after close, whatever budget remains.
export const DRAIN_FORBIDDEN_STEPS = Object.freeze([
  "new-attempt",
  "new-review",
  "retry",
  "repair",
  "reroute",
  "subagent",
  "replacement-coordinator",
  "start-queued-task",
  "integrate",
  "push",
  "merge",
  "deploy",
  "publish",
  "extend-budget",
  "extend-deadline",
  "widen-scope",
]);

export function createSession({ dispatcher, supervisor = { kind: "in-process", survivesParent: false }, now = () => Date.now() }) {
  let state = "active";
  let cutoff = null;
  const attempts = new Map(); // attemptId -> { permitId, routeId, deadline, leaseExpiresAt, continuation, status, cancel }
  const log = [];

  function register({ attemptId, permitId, routeId, deadline, leaseExpiresAt, continuation = null, cancel = null }) {
    if (state !== "active") throw new Error(`session is ${state}; no new attempts`);
    if (attempts.has(attemptId)) throw new Error(`attempt ${attemptId} is already registered`);
    const permitRecord = dispatcher.permits().find((item) => item.id === permitId);
    if (!permitRecord || permitRecord.state !== "reserved") throw new Error(`permit ${permitId} is not a reserved dispatcher permit`);
    // The drain route comes from the permit, not from the caller.
    if (routeId !== permitRecord.routeId) throw new Error(`route ${routeId} does not match permit route ${permitRecord.routeId}`);
    if (!Number.isFinite(deadline) || !Number.isFinite(leaseExpiresAt)) throw new Error("attempts need a finite deadline and lease");
    attempts.set(attemptId, { attemptId, permitId, routeId, deadline, leaseExpiresAt, continuation, cancel, status: "registered", revoked: false });
    return attemptId;
  }

  // A runner re-checks authority immediately before starting effects.
  function start(attemptId) {
    const attempt = attempts.get(attemptId);
    if (!attempt) throw new Error(`unknown attempt ${attemptId}`);
    if (state !== "active") {
      if (attempt.status === "registered") {
        dispatcher.release(attempt.permitId);
        attempt.status = "not-started-after-close";
      }
      return { ok: false, reason: `session is ${state}; queued or claimed-but-unlaunched work waits` };
    }
    dispatcher.enter(attempt.permitId);
    attempt.status = "running";
    return { ok: true };
  }

  // Record an unknown ending so the permit stays charged and can be reconciled.
  function markUncertain(attempt, status) {
    const permitRecord = dispatcher.permits().find((item) => item.id === attempt.permitId);
    if (permitRecord?.state === "entered") dispatcher.settle(attempt.permitId, { outcome: "uncertain" });
    attempt.status = status;
  }

  function close() {
    if (state !== "active") return { state, admitted: [], interrupted: [] };
    dispatcher.close();
    state = "draining";
    cutoff = now();
    // Release every still-reserved permit, including ones never registered here.
    const registeredPermits = new Set([...attempts.values()].map((attempt) => attempt.permitId));
    for (const permitRecord of dispatcher.permits()) {
      if (permitRecord.state === "reserved" && !registeredPermits.has(permitRecord.id)) dispatcher.release(permitRecord.id);
    }
    const admitted = [];
    const interrupted = [];
    for (const attempt of attempts.values()) {
      if (attempt.status === "registered") {
        dispatcher.release(attempt.permitId);
        attempt.status = "not-started-after-close";
      } else if (attempt.status === "running") {
        // Only a supervisor that outlives the coordinator can honestly drain.
        if (supervisor.survivesParent) {
          attempt.status = "draining";
          admitted.push(attempt.attemptId);
        } else {
          // Nothing will supervise it after the coordinator exits: stop it now.
          markUncertain(attempt, "interrupted");
          interrupted.push(attempt.attemptId);
          try {
            Promise.resolve(attempt.cancel?.()).catch(() => {});
          } catch {}
        }
      }
    }
    log.push({ at: cutoff, event: "close", admitted, interrupted, supervisor: supervisor.kind });
    if (!admitted.length) state = "paused";
    return { state, cutoff, admitted, interrupted };
  }

  function authorizeStep(attemptId, { kind, routeId = null }) {
    const attempt = attempts.get(attemptId);
    const deny = (reason) => ({ ok: false, reason });
    if (!attempt) return deny("unknown attempt");
    if (state === "cancelled") return deny("session cancelled");
    if (attempt.revoked) return deny("attempt authority revoked");
    if (DRAIN_FORBIDDEN_STEPS.includes(kind) && state !== "active") return deny(`${kind} is not allowed after close`);
    if (!DRAIN_ALLOWED_STEPS.includes(kind) && !DRAIN_FORBIDDEN_STEPS.includes(kind)) return deny(`unknown step ${kind}`);
    const expected = state === "active" ? "running" : "draining";
    if (attempt.status !== expected) return deny(`attempt is ${attempt.status}`);
    // Deadline and lease bound every step, active or draining.
    const time = now();
    if (time >= attempt.deadline) return deny("absolute deadline reached");
    if (time >= attempt.leaseExpiresAt) return deny("lease expired");
    if (state === "active") return { ok: true };
    if (kind === "model-call" && routeId !== attempt.routeId) return deny("a draining attempt keeps its original route");
    return { ok: true };
  }

  // Renewal only under a continuation rule authorized before close, within the deadline.
  function renewLease(attemptId, requestedUntil) {
    const attempt = attempts.get(attemptId);
    if (!attempt || attempt.revoked || state === "cancelled") return { ok: false, reason: "no authority" };
    const time = now();
    if (time >= attempt.leaseExpiresAt) return { ok: false, reason: "lease already expired; renewal cannot restore authority" };
    if (time >= attempt.deadline) return { ok: false, reason: "absolute deadline reached" };
    if (state !== "active") {
      const rule = attempt.continuation;
      if (!rule || !(rule.authorizedAt <= cutoff)) return { ok: false, reason: "no continuation rule authorized before close" };
      const until = Math.min(requestedUntil, attempt.deadline, now() + rule.maxExtensionMs);
      if (until <= attempt.leaseExpiresAt) return { ok: false, reason: "renewal would not extend within the original envelope" };
      attempt.leaseExpiresAt = until;
      return { ok: true, leaseExpiresAt: until };
    }
    attempt.leaseExpiresAt = Math.min(requestedUntil, attempt.deadline);
    return { ok: true, leaseExpiresAt: attempt.leaseExpiresAt };
  }

  function revoke(attemptId) {
    const attempt = attempts.get(attemptId);
    if (attempt) attempt.revoked = true;
  }

  function settleDrain() {
    if (state === "draining" && ![...attempts.values()].some((item) => item.status === "draining")) state = "paused";
  }

  // Report how an attempt ended. Endings already recorded as uncertain (interrupted,
  // cancelled, timed out) are reconciled instead of re-settled.
  function finish(attemptId, { outcome, usage = null }) {
    const attempt = attempts.get(attemptId);
    if (!attempt) throw new Error(`unknown attempt ${attemptId}`);
    if (!["success", "failure", "uncertain"].includes(outcome)) throw new Error(`unknown outcome ${outcome}`);
    if (["running", "draining"].includes(attempt.status)) {
      dispatcher.settle(attempt.permitId, { outcome, usage });
    } else if (["cancel-requested", "interrupted", "timed-out"].includes(attempt.status)) {
      if (outcome !== "uncertain") dispatcher.reconcile(attempt.permitId, { observed: "completed", usage });
    } else {
      throw new Error(`attempt is ${attempt.status}`);
    }
    attempt.status = `finished-${outcome}`;
    settleDrain();
    return attempt.status;
  }

  // Bounded drain: stop admitted attempts past their deadline or lease and record
  // their endings as uncertain, so the session can reach paused.
  // The timeout is recorded first; cancellation delivery is best effort and never
  // blocks drain settlement.
  // Request cancellation for each attempt without letting any callback block the
  // others or the state transition that already happened.
  function requestCancel(list) {
    for (const attempt of list) {
      try {
        Promise.resolve(attempt.cancel?.()).catch(() => {});
      } catch {}
    }
  }

  function reap() {
    const time = now();
    const expired = [...attempts.values()].filter(
      (attempt) => ["running", "draining"].includes(attempt.status) && (time >= attempt.deadline || time >= attempt.leaseExpiresAt),
    );
    // Record every timeout and settle the drain before any callback runs.
    for (const attempt of expired) markUncertain(attempt, "timed-out");
    settleDrain();
    requestCancel(expired);
    // Report the state after callbacks (a callback may cancel the session).
    return { reaped: expired.map((attempt) => attempt.attemptId), state };
  }

  // Cancel requests termination; it never finishes the assignment.
  async function cancel() {
    state = "cancelled";
    dispatcher.close();
    const requested = [];
    for (const attempt of attempts.values()) {
      if (attempt.status === "registered") {
        dispatcher.release(attempt.permitId);
        attempt.status = "not-started-after-cancel";
      } else if (["running", "draining"].includes(attempt.status)) {
        markUncertain(attempt, "cancel-requested");
        let delivered = false;
        try {
          delivered = attempt.cancel ? Boolean(await attempt.cancel()) : false;
        } catch {
          delivered = false;
        }
        // Best effort: the provider may still complete and bill; outcome stays unknown.
        requested.push({ attemptId: attempt.attemptId, delivered, outcome: "unknown-until-reconciled" });
      }
    }
    log.push({ at: now(), event: "cancel", requested });
    return { state, requested };
  }

  return {
    register,
    start,
    close,
    cancel,
    authorizeStep,
    renewLease,
    revoke,
    finish,
    reap,
    get state() {
      return state;
    },
    get cutoff() {
      return cutoff;
    },
    attempts: () => [...attempts.values()].map(({ cancel: _cancel, ...rest }) => ({ ...rest })),
    log: () => [...log],
  };
}

// ---- checkpoint and resume ----

const CHECKPOINT_FIELDS = [
  "taskId",
  "sessionId",
  "coordinatorEpochs",
  "authorFamilies",
  "reservedReviewerFamily",
  "source",
  "policyIdentity",
  "checks",
  "usage",
  "reservations",
  "attempts",
  "outstandingProcesses",
  "uncertainEffects",
  "stopReason",
  "blockers",
  "nextAction",
];

export function buildCheckpoint(fields) {
  const checkpoint = { format: "ai-os-checkpoint-v1", ...fields };
  const missing = CHECKPOINT_FIELDS.filter((field) => checkpoint[field] === undefined);
  if (missing.length) throw new Error(`checkpoint is missing ${missing.join(", ")}`);
  for (const field of ["baseCommit", "headCommit", "patchHash"]) {
    if (!checkpoint.source?.[field]) throw new Error(`checkpoint source needs ${field}`);
  }
  for (const check of checkpoint.checks) {
    if (typeof check.command !== "string" || !Number.isInteger(check.exitCode)) throw new Error("checkpoint checks need real commands and exit codes");
  }
  if (typeof checkpoint.nextAction !== "string" || !checkpoint.nextAction.trim()) throw new Error("checkpoint needs an exact next action");
  return checkpoint;
}

// Persist a checkpoint; if shared storage fails, keep local recovery evidence and
// surface the blocker instead of pretending the checkpoint was stored.
export async function persistCheckpoint(checkpoint, { store, localDir }) {
  try {
    const receipt = await store(checkpoint);
    return { stored: true, receipt };
  } catch (error) {
    // Recovery evidence can name tasks, commands and blockers: owner-only access, in a
    // fresh private directory even when the given directory is shared.
    fs.mkdirSync(localDir, { recursive: true, mode: 0o700 });
    const privateDir = fs.mkdtempSync(path.join(localDir, "recovery-"));
    fs.chmodSync(privateDir, 0o700);
    const file = path.join(privateDir, `checkpoint-${checkpoint.taskId}-${Date.now()}.json`);
    fs.writeFileSync(file, `${JSON.stringify(checkpoint, null, 2)}\n`, { mode: 0o600 });
    return { stored: false, localRecovery: file, blocker: `shared checkpoint storage unavailable: ${error.message}` };
  }
}

// A resume never dispatches by itself: it lists what a new, explicitly started
// coordinator epoch must reconcile and revalidate first.
export function resumePlan(checkpoint, { currentHeadCommit, currentPolicyIdentity, explicitResume = false }) {
  const actions = [];
  if (!explicitResume) actions.push("wait for an explicit resume by a new coordinator session; reconnect alone does not redispatch");
  actions.push("bind a new coordinator epoch and keep all earlier coordinator and author families");
  for (const effect of checkpoint.uncertainEffects) actions.push(`reconcile uncertain effect ${effect.id ?? JSON.stringify(effect)} before any retry`);
  if (currentHeadCommit !== checkpoint.source.headCommit) actions.push("source drifted since checkpoint: freeze a new candidate and rerun affected checks and review");
  if (currentPolicyIdentity !== checkpoint.policyIdentity) actions.push("policy changed since checkpoint: revalidate route eligibility and qualification");
  actions.push("recompute outside-family reviewer eligibility before assigning writers");
  for (const blocker of checkpoint.blockers) actions.push(`resolve blocker: ${blocker}`);
  actions.push(`next action: ${checkpoint.nextAction}`);
  return { autoDispatch: false, actions };
}

// ---- supervisor survival probe (real processes, local machine only) ----

// Starts a detached child through an intermediate parent, kills the parent and
// checks whether the child kept running. Evidence for this host only.
export async function probeDetachedSurvival({ workDir, waitMs = 600 }) {
  fs.mkdirSync(workDir, { recursive: true });
  const heartbeat = path.join(workDir, "child-heartbeat");
  const childScript = `const fs=require("fs");let n=0;const t=setInterval(()=>{fs.writeFileSync(${JSON.stringify(heartbeat)},String(++n));if(n>40)clearInterval(t)},25);`;
  const parentScript = `const {spawn}=require("child_process");const c=spawn(process.execPath,["-e",${JSON.stringify(childScript)}],{detached:true,stdio:"ignore"});c.unref();process.stdout.write(String(c.pid));setInterval(()=>{},1000);`;
  const parent = spawn(process.execPath, ["-e", parentScript], { stdio: ["ignore", "pipe", "ignore"] });
  const childPid = await new Promise((resolve) => parent.stdout.once("data", (data) => resolve(Number(String(data)))));
  await new Promise((resolve) => setTimeout(resolve, 100));
  parent.kill("SIGKILL");
  await new Promise((resolve) => parent.once("exit", resolve));
  const before = fs.existsSync(heartbeat) ? Number(fs.readFileSync(heartbeat, "utf8")) : 0;
  await new Promise((resolve) => setTimeout(resolve, waitMs / 2));
  const after = fs.existsSync(heartbeat) ? Number(fs.readFileSync(heartbeat, "utf8")) : 0;
  let alive = false;
  try {
    process.kill(childPid, 0);
    alive = true;
  } catch {
    alive = false;
  }
  if (alive) {
    try {
      process.kill(childPid, "SIGTERM");
    } catch {}
  }
  return { survivesParent: after > before, childPid, heartbeatsAfterParentKill: after - before, evidence: "local-process-probe" };
}
