// Shared task/attempt state for AI OS. Pure domain logic over the Convex `ctx.db`
// API subset (get, insert, patch, query().withIndex().unique()/collect()), so the
// same code runs in Convex mutations and in the in-memory test database.
//
// Invariants:
// - One accepting owner per task: claims bump a fencing generation.
// - Results are accepted only from the current generation with a live lease;
//   anything else is kept as quarantined evidence, never applied.
// - Mutations never call models or tools. Work that was dispatched but not
//   reported stays `entered-unknown` until reconciled.
// - Scope is derived from the authenticated principal's grants, never from a
//   caller-supplied project id alone.

export const API_VERSION = 2;
export const SCHEMA_VERSION = 1;
export const SUPPORTED_CLIENT_PROTOCOLS = Object.freeze({ min: 1, max: 1 });

export const TASK_STATES = Object.freeze([
  "open",
  "claimed",
  "needs-reconciliation", // an entered attempt lapsed; its effects must be reconciled first
  "awaiting-inspection", // reconciliation found completed effects; the coordinator decides next
  "awaiting-review",
  "done",
  "blocked",
  "cancelled",
  "restored", // imported history; not authoritative until a coordinator re-establishes it
]);
export const ATTEMPT_STATES = Object.freeze([
  "reserved", // claimed, nothing dispatched yet (unentered)
  "entered-unknown", // dispatched; outcome unknown until reported or reconciled
  "succeeded",
  "failed",
  "uncertain", // lease lapsed after dispatch; effects must be reconciled
  "abandoned", // lease lapsed before dispatch; nothing ran
  "cancelled",
  "restored", // imported history; never accepting
  "reconciled-completed",
  "reconciled-not-run",
]);
export const OWNER_SCOPE_ID = "__ai-os-owner__";
export const AUDIENCES = Object.freeze(["participant", "evaluator"]);
export const MAX_INLINE_ARTIFACT_BYTES = 64 * 1024;

export class StateError extends Error {
  constructor(code, message, details = {}) {
    super(`${code}: ${message}`);
    this.code = code;
    this.details = details;
  }
}

const SECRET_PATTERN = /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{8,}|dop_v1_[A-Za-z0-9]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16})/;

// ---- scope ----

// Versioned, structural encoding: JSON of a fixed-shape tuple, with null for "no
// lab". No choice of ids can make two different scopes produce the same key.
export const SCOPE_KEY_VERSION = 2;
export function scopeKey({ projectId, lab = null, audience = "participant" }) {
  if (!projectId) throw new StateError("invalid-scope", "projectId is required");
  if (!AUDIENCES.includes(audience)) throw new StateError("invalid-scope", `unknown audience ${audience}`);
  if (lab && (!lab.campaign || !lab.arm || !lab.trial)) throw new StateError("invalid-scope", "lab scope needs campaign, arm and trial");
  return JSON.stringify([`v${SCOPE_KEY_VERSION}`, String(projectId), lab ? [String(lab.campaign), String(lab.arm), String(lab.trial)] : null, audience]);
}

const SCOPED_TABLES = ["grants", "tasks", "attempts", "events", "artifacts", "decisions", "reviews", "reservations", "quarantine", "lessons", "promotions"];

// Explicit, resumable migration for persisted keys whenever the encoding changes.
// Each call handles one page of one table via Convex pagination, bounded by rows
// and bytes read, and returns Convex's opaque continuation cursor. Keys are
// recomputed from each record's stored scope. A grant that would collide with a
// grant already issued under the new key is merged into it (never lifting a
// revocation) and left as an exact-form tombstone.
// Tombstones carry an explicit mergedInto field, so every future key version
// recognizes them regardless of how their key was formatted.
const tombstoneKey = (record) => `${scopeKey(record.scope)}#merged:${record._id}`;

export async function migrateScopeKeys(db, { table, cursor = null, limit = 100, maxBytes = 4 * 1024 * 1024, now }) {
  if (!SCOPED_TABLES.includes(table)) throw new StateError("invalid-request", `unknown table ${table}`);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new StateError("invalid-request", "limit must be 1..500");
  if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 8 * 1024 * 1024) throw new StateError("invalid-request", "maxBytes must be 1 KiB..8 MiB");
  const page = await db.query(table).paginate({ numItems: limit, cursor, maximumBytesRead: maxBytes });
  let changed = 0;
  let merged = 0;
  for (const record of page.page) {
    // Tombstones: explicit mergedInto, or the earlier exact form ending in this row's id.
    const legacyTombstone = record.revoked && String(record.scopeKey).endsWith(`#merged:${record._id}`);
    if (table === "grants" && (record.mergedInto || legacyTombstone)) {
      if (!record.mergedInto) await db.patch(record._id, { mergedInto: "legacy-tombstone" });
      continue;
    }
    const key = scopeKey(record.scope);
    if (record.scopeKey === key) continue;
    if (table === "grants") {
      const existing = await db
        .query("grants")
        .withIndex("by_subject_scope", (q) => q.eq("subject", record.subject).eq("scopeKey", key))
        .unique();
      if (existing && existing._id !== record._id) {
        if (!existing.revoked && !record.revoked) {
          await db.patch(existing._id, { roles: [...new Set([...existing.roles, ...record.roles])] });
        }
        await db.patch(record._id, { revoked: true, scopeKey: tombstoneKey(record), mergedInto: existing._id });
        merged += 1;
        continue;
      }
    }
    await db.patch(record._id, { scopeKey: key });
    changed += 1;
  }
  return { table, changed, merged, processed: page.page.length, done: page.isDone, nextCursor: page.continueCursor, version: SCOPE_KEY_VERSION, at: now };
}

export async function requireScope(db, principal, scope, role) {
  if (!principal?.subject) throw new StateError("unauthenticated", "no authenticated principal");
  const key = scopeKey(scope);
  const grant = await db
    .query("grants")
    .withIndex("by_subject_scope", (q) => q.eq("subject", principal.subject).eq("scopeKey", key))
    .unique();
  if (!grant || grant.revoked) throw new StateError("forbidden", `principal has no grant for ${key}`);
  if (role && !grant.roles.includes(role)) throw new StateError("forbidden", `grant for ${key} lacks role ${role}`);
  return { key, grant };
}

async function loadScoped(db, principal, table, id, role) {
  const record = await db.get(id);
  if (!record || record.table !== table) throw new StateError("not-found", `${table} ${id} not found`);
  // The record's own scope decides access; a guessed id from another scope fails here.
  await requireScope(db, principal, record.scope, role);
  return record;
}

async function appendEvent(db, { taskId, scope, kind, data, now }) {
  await db.insert("events", { table: "events", taskId, scope, scopeKey: scopeKey(scope), kind, data, at: now });
}

// ---- idempotency ----

function stableHash(value) {
  // Small deterministic hash (FNV-1a over canonical JSON); only compares request shapes.
  const canonical = JSON.stringify(value, (key, item) =>
    item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item,
  );
  let hash = 0x811c9dc5;
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0") + canonical.length.toString(16);
}

async function idempotent(db, { key, operation, subject, request, now }, run) {
  if (!key) throw new StateError("invalid-request", `${operation} requires an idempotency key`);
  const requestHash = stableHash({ operation, request });
  const existing = await db
    .query("idempotency")
    .withIndex("by_key", (q) => q.eq("subject", subject).eq("key", key))
    .unique();
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new StateError("idempotency-mismatch", `key ${key} was used for a different ${existing.operation} request`);
    }
    return existing.response;
  }
  const response = await run();
  await db.insert("idempotency", { table: "idempotency", subject, key, operation, requestHash, response, at: now });
  return response;
}

// ---- grants (administrative) ----

export async function grantScope(db, { subject, scope, roles, now }) {
  const key = scopeKey(scope);
  const existing = await db
    .query("grants")
    .withIndex("by_subject_scope", (q) => q.eq("subject", subject).eq("scopeKey", key))
    .unique();
  if (existing) {
    const previous = { roles: [...existing.roles], revoked: Boolean(existing.revoked) };
    await db.patch(existing._id, { roles: [...new Set([...existing.roles, ...roles])], revoked: false });
    return { grantId: existing._id, created: false, previous };
  }
  const grantId = await db.insert("grants", { table: "grants", subject, scope, scopeKey: key, roles, revoked: false, at: now });
  return { grantId, created: true, previous: null };
}

export async function revokeScope(db, { subject, scope }) {
  const key = scopeKey(scope);
  const existing = await db
    .query("grants")
    .withIndex("by_subject_scope", (q) => q.eq("subject", subject).eq("scopeKey", key))
    .unique();
  if (!existing) return { revoked: false, scopeKey: key };
  if (!existing.revoked) await db.patch(existing._id, { revoked: true });
  return { revoked: true, scopeKey: key, grantId: existing._id };
}

export async function restoreScope(db, { subject, scope, roles, revoked }) {
  const key = scopeKey(scope);
  const existing = await db
    .query("grants")
    .withIndex("by_subject_scope", (q) => q.eq("subject", subject).eq("scopeKey", key))
    .unique();
  if (!existing) return { restored: false, scopeKey: key };
  await db.patch(existing._id, { roles: [...roles], revoked: Boolean(revoked) });
  return { restored: true, scopeKey: key, grantId: existing._id };
}

// ---- tasks ----

export async function createTask(db, principal, { scope, title, acceptance = [], sourceIdentity = null, idempotencyKey, now }) {
  await requireScope(db, principal, scope, "coordinator");
  return idempotent(db, { key: idempotencyKey, operation: "createTask", subject: principal.subject, request: { scope, title, acceptance, sourceIdentity }, now }, async () => {
    const taskId = await db.insert("tasks", {
      table: "tasks",
      scope,
      scopeKey: scopeKey(scope),
      title,
      acceptance,
      sourceIdentity,
      state: "open",
      revision: 1,
      generation: 0,
      ownerAttemptId: null,
      nextAction: null,
      createdBy: principal.subject,
      createdAt: now,
      updatedAt: now,
    });
    await appendEvent(db, { taskId, scope, kind: "task-created", data: { title }, now });
    return { taskId, revision: 1 };
  });
}

export async function getTask(db, principal, taskId) {
  return loadScoped(db, principal, "tasks", taskId, null);
}

// The coordinator names which worker session may claim a task; a session id alone
// supplied by a worker is not authority.
export async function assignTask(db, principal, { taskId, subject, sessionId, now }) {
  const task = await loadScoped(db, principal, "tasks", taskId, "coordinator");
  if (!subject || !sessionId) throw new StateError("invalid-request", "assignment needs a subject and session");
  const grant = await db
    .query("grants")
    .withIndex("by_subject_scope", (q) => q.eq("subject", subject).eq("scopeKey", scopeKey(task.scope)))
    .unique();
  if (!grant || grant.revoked || !grant.roles.includes("worker")) throw new StateError("forbidden", "assignee lacks a worker grant for this scope");
  await db.patch(taskId, { assignment: { subject, sessionId, by: principal.subject, at: now }, revision: task.revision + 1, updatedAt: now });
  await appendEvent(db, { taskId, scope: task.scope, kind: "assigned", data: { subject, sessionId }, now });
  return { revision: task.revision + 1 };
}

async function unreconciledAttempts(db, taskId) {
  const attempts = await db
    .query("attempts")
    .withIndex("by_task", (q) => q.eq("taskId", taskId))
    .collect();
  return attempts.filter((attempt) => attempt.state === "uncertain");
}

async function ownerAttempt(db, task) {
  return task.ownerAttemptId ? db.get(task.ownerAttemptId) : null;
}

function leaseLive(attempt, now) {
  return attempt && attempt.leaseExpiresAt > now && ["reserved", "entered-unknown"].includes(attempt.state);
}

export async function claimTask(db, principal, { taskId, expectedRevision, sessionId, role = "worker", leaseMs, identities = {}, idempotencyKey, now }) {
  const task = await loadScoped(db, principal, "tasks", taskId, role);
  return idempotent(db, { key: idempotencyKey, operation: "claimTask", subject: principal.subject, request: { taskId, expectedRevision, sessionId, role, leaseMs, identities }, now }, async () => {
    if (task.revision !== expectedRevision) {
      throw new StateError("stale-revision", `task revision is ${task.revision}, expected ${expectedRevision}`, { revision: task.revision });
    }
    if (!task.assignment || task.assignment.subject !== principal.subject || task.assignment.sessionId !== sessionId) {
      throw new StateError("forbidden", "the coordinator has not assigned this task to this worker session");
    }
    if (!["open", "claimed"].includes(task.state)) throw new StateError("invalid-state", `task is ${task.state}`);
    const current = await ownerAttempt(db, task);
    if (leaseLive(current, now)) throw new StateError("claimed", "another attempt holds a live lease", { attemptId: current._id });
    if (current && current.state === "entered-unknown") {
      // Dispatched work with unknown effects: never issue a successor before reconciliation.
      await db.patch(current._id, { state: "uncertain", settledAt: now });
      await db.patch(taskId, { state: "needs-reconciliation", ownerAttemptId: null, revision: task.revision + 1, updatedAt: now });
      await appendEvent(db, { taskId, scope: task.scope, kind: "needs-reconciliation", data: { attemptId: current._id }, now });
      return { blocked: "needs-reconciliation", attemptId: current._id };
    }
    if (current && current.state === "reserved") await db.patch(current._id, { state: "abandoned", settledAt: now });
    if ((await unreconciledAttempts(db, taskId)).length) {
      throw new StateError("needs-reconciliation", "an earlier attempt has uncertain effects; reconcile it first");
    }
    if (!Number.isFinite(leaseMs) || leaseMs <= 0 || leaseMs > 6 * 60 * 60 * 1000) throw new StateError("invalid-request", "lease must be positive and bounded");
    const generation = task.generation + 1;
    const attemptId = await db.insert("attempts", {
      table: "attempts",
      taskId,
      scope: task.scope,
      scopeKey: task.scopeKey,
      generation,
      sessionId,
      subject: principal.subject,
      role,
      state: "reserved",
      identities,
      leaseExpiresAt: now + leaseMs,
      createdAt: now,
      result: null,
    });
    const revision = task.revision + 1;
    await db.patch(taskId, { state: "claimed", generation, ownerAttemptId: attemptId, revision, updatedAt: now });
    await appendEvent(db, { taskId, scope: task.scope, kind: "claimed", data: { attemptId, generation, sessionId }, now });
    return { attemptId, generation, revision, leaseExpiresAt: now + leaseMs };
  });
}

async function currentOwner(db, principal, { attemptId, generation, now }) {
  const attempt = await loadScoped(db, principal, "attempts", attemptId, null);
  const task = await db.get(attempt.taskId);
  const isCurrent = task.ownerAttemptId === attemptId && task.generation === generation && attempt.generation === generation;
  return { attempt, task, isCurrent, live: isCurrent && leaseLive(attempt, now) };
}

// Record that work is about to leave the database boundary. After this, a crash
// leaves an `entered-unknown` attempt, never a silently lost one.
export async function markEntered(db, principal, { attemptId, generation, effect, idempotencyKey, now }) {
  const { attempt, task, live } = await currentOwner(db, principal, { attemptId, generation, now });
  if (attempt.subject !== principal.subject) throw new StateError("forbidden", "only the attempt owner can enter it");
  return idempotent(db, { key: idempotencyKey, operation: "markEntered", subject: principal.subject, request: { attemptId, generation, effect }, now }, async () => {
    if (!live) throw new StateError("fenced", "attempt is not the live owner");
    await db.patch(attemptId, { state: "entered-unknown", enteredAt: now, effect });
    await appendEvent(db, { taskId: task._id, scope: task.scope, kind: "entered", data: { attemptId, effect }, now });
    return { ok: true };
  });
}

export async function heartbeat(db, principal, { attemptId, generation, extendMs, now }) {
  const { attempt, live } = await currentOwner(db, principal, { attemptId, generation, now });
  if (attempt.subject !== principal.subject) throw new StateError("forbidden", "only the attempt owner can renew its lease");
  if (!live) throw new StateError("fenced", "lease expired or superseded; renewal refused");
  const ceiling = attempt.createdAt + 6 * 60 * 60 * 1000;
  const leaseExpiresAt = Math.min(now + extendMs, ceiling);
  await db.patch(attemptId, { leaseExpiresAt });
  return { leaseExpiresAt };
}

export async function finalizeAttempt(db, principal, { attemptId, generation, outcome, result, identities = {}, nextAction = null, idempotencyKey, now }) {
  if (!["succeeded", "failed", "cancelled"].includes(outcome)) throw new StateError("invalid-request", `unknown outcome ${outcome}`);
  const { attempt, task, live } = await currentOwner(db, principal, { attemptId, generation, now });
  if (attempt.subject !== principal.subject) throw new StateError("forbidden", "only the attempt owner can finalize it");
  return idempotent(db, { key: idempotencyKey, operation: "finalizeAttempt", subject: principal.subject, request: { attemptId, generation, outcome, result, identities, nextAction }, now }, async () => {
    if (!live) {
      // Late or fenced data is retained as evidence but never applied.
      const quarantineId = await db.insert("quarantine", {
        table: "quarantine",
        taskId: task._id,
        scope: task.scope,
        scopeKey: task.scopeKey,
        attemptId,
        generation,
        outcome,
        result,
        reason: task.generation !== generation ? "superseded-generation" : "lease-expired",
        at: now,
      });
      await appendEvent(db, { taskId: task._id, scope: task.scope, kind: "quarantined", data: { attemptId, quarantineId }, now });
      return { accepted: false, quarantineId };
    }
    await db.patch(attemptId, { state: outcome, result, identities: { ...attempt.identities, ...identities }, settledAt: now });
    const revision = task.revision + 1;
    const state = outcome === "succeeded" ? "awaiting-review" : "open";
    await db.patch(task._id, { state, ownerAttemptId: null, revision, nextAction, updatedAt: now });
    await appendEvent(db, { taskId: task._id, scope: task.scope, kind: "finalized", data: { attemptId, outcome, nextAction }, now });
    return { accepted: true, revision, state };
  });
}

export async function releaseAttempt(db, principal, { attemptId, generation, now }) {
  const { attempt, task, isCurrent } = await currentOwner(db, principal, { attemptId, generation, now });
  if (attempt.subject !== principal.subject) throw new StateError("forbidden", "only the attempt owner can release it");
  if (!isCurrent) throw new StateError("fenced", "a superseded attempt cannot release its successor");
  const state = attempt.state === "entered-unknown" ? "uncertain" : "abandoned";
  await db.patch(attemptId, { state, settledAt: now });
  await db.patch(task._id, { state: state === "uncertain" ? "needs-reconciliation" : "open", ownerAttemptId: null, revision: task.revision + 1, updatedAt: now });
  await appendEvent(db, { taskId: task._id, scope: task.scope, kind: "released", data: { attemptId, state }, now });
  return { state };
}

// Settle expired owners. Dispatched work becomes `uncertain` (reconcile before retry).
export async function expireLeases(db, { taskIds, now }) {
  const settled = [];
  for (const taskId of taskIds) {
    const task = await db.get(taskId);
    const attempt = task && (await ownerAttempt(db, task));
    if (!attempt || attempt.leaseExpiresAt > now || !["reserved", "entered-unknown"].includes(attempt.state)) continue;
    const state = attempt.state === "entered-unknown" ? "uncertain" : "abandoned";
    await db.patch(attempt._id, { state, settledAt: now });
    await db.patch(taskId, { state: state === "uncertain" ? "needs-reconciliation" : "open", ownerAttemptId: null, revision: task.revision + 1, updatedAt: now });
    await appendEvent(db, { taskId, scope: task.scope, kind: "lease-expired", data: { attemptId: attempt._id, state }, now });
    settled.push({ attemptId: attempt._id, state });
  }
  return settled;
}

// The coordinator records what actually happened to uncertain work, with evidence.
export async function reconcileAttempt(db, principal, { attemptId, observed, evidence, idempotencyKey, now }) {
  if (!["completed", "not-run"].includes(observed)) throw new StateError("invalid-request", "observed must be completed or not-run");
  if (!evidence) throw new StateError("invalid-request", "reconciliation needs evidence");
  const attempt = await loadScoped(db, principal, "attempts", attemptId, "coordinator");
  return idempotent(db, { key: idempotencyKey, operation: "reconcileAttempt", subject: principal.subject, request: { attemptId, observed, evidence }, now }, async () => {
    if (attempt.state !== "uncertain") throw new StateError("invalid-state", `attempt is ${attempt.state}`);
    await db.patch(attemptId, { state: observed === "completed" ? "reconciled-completed" : "reconciled-not-run", reconciliation: { observed, evidence, by: principal.subject, at: now } });
    const task = await db.get(attempt.taskId);
    const remaining = (await unreconciledAttempts(db, task._id)).length;
    // Completed effects must be inspected before anything can run again; the
    // assignment is cleared so no worker can claim the task in the meantime.
    const state = remaining ? "needs-reconciliation" : observed === "completed" || task.state === "awaiting-inspection" ? "awaiting-inspection" : "open";
    await db.patch(task._id, {
      state,
      revision: task.revision + 1,
      ...(state === "awaiting-inspection" ? { assignment: null, nextAction: "inspect reconciled effects and decide: reopen, awaiting-review or cancelled" } : {}),
      updatedAt: now,
    });
    await appendEvent(db, { taskId: task._id, scope: task.scope, kind: "reconciled", data: { attemptId, observed }, now });
    return { state };
  });
}

// Review findings send a candidate back for a bounded repair: only the coordinator
// can reopen an awaiting-review task, and it must say why.
export async function reopenForRepair(db, principal, { taskId, reason, candidateId, now }) {
  const task = await loadScoped(db, principal, "tasks", taskId, "coordinator");
  if (task.state !== "awaiting-review") throw new StateError("invalid-state", `task is ${task.state}`);
  if (!reason) throw new StateError("invalid-request", "reopening needs a reason");
  await db.patch(taskId, { state: "open", revision: task.revision + 1, nextAction: `repair: ${reason}`, updatedAt: now });
  await appendEvent(db, { taskId, scope: task.scope, kind: "reopened-for-repair", data: { reason, candidateId: candidateId ?? null }, now });
  return { revision: task.revision + 1 };
}

export async function resolveInspection(db, principal, { taskId, decision, rationale, now }) {
  const task = await loadScoped(db, principal, "tasks", taskId, "coordinator");
  if (task.state !== "awaiting-inspection") throw new StateError("invalid-state", `task is ${task.state}`);
  const next = { reopen: "open", "awaiting-review": "awaiting-review", cancelled: "cancelled" }[decision];
  if (!next) throw new StateError("invalid-request", "decision must be reopen, awaiting-review or cancelled");
  if (!rationale) throw new StateError("invalid-request", "inspection decisions need a rationale");
  await db.patch(taskId, { state: next, revision: task.revision + 1, nextAction: null, updatedAt: now });
  await appendEvent(db, { taskId, scope: task.scope, kind: "inspection-resolved", data: { decision, rationale }, now });
  return { state: next };
}

// ---- artifacts, decisions, reviews, reservations ----

const ARTIFACT_KIND = /^[a-z0-9][a-z0-9-]{0,39}$/;
const OPAQUE_URI = /^artifact:\/\/[A-Za-z0-9._~-]{1,200}$/;

// Worker artifacts are bound to a live attempt; late ones are quarantined.
// Coordinator artifacts (attemptId null) need the coordinator role.
export async function recordArtifact(db, principal, { taskId, attemptId = null, generation = null, kind, sha256, bytes, inline = null, uri = null, now }) {
  const task = await loadScoped(db, principal, "tasks", taskId, attemptId ? "worker" : "coordinator");
  if (!ARTIFACT_KIND.test(kind ?? "")) throw new StateError("invalid-request", "artifact kind must be a short lowercase slug");
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) throw new StateError("invalid-request", "artifact needs a sha256 identity");
  if (!Number.isInteger(bytes) || bytes < 0) throw new StateError("invalid-request", "artifact bytes must be a non-negative integer");
  if (inline !== null) {
    if (new TextEncoder().encode(inline).length > MAX_INLINE_ARTIFACT_BYTES) throw new StateError("too-large", "inline artifacts are bounded; store the body privately and pass a uri");
    if (SECRET_PATTERN.test(inline)) throw new StateError("credential-detected", "artifact content looks like a credential");
  }
  if (uri !== null && (!OPAQUE_URI.test(uri) || SECRET_PATTERN.test(uri))) {
    throw new StateError("invalid-request", "artifact uri must be an opaque artifact:// reference");
  }
  if (attemptId) {
    const attempt = await db.get(attemptId);
    const live = attempt && attempt.taskId === taskId && attempt.subject === principal.subject && task.ownerAttemptId === attemptId && task.generation === generation && leaseLive(attempt, now);
    if (!live) {
      const quarantineId = await db.insert("quarantine", { table: "quarantine", taskId, scope: task.scope, scopeKey: task.scopeKey, attemptId, generation: generation ?? -1, outcome: "artifact", result: { kind, sha256, bytes }, reason: "artifact-from-non-live-attempt", at: now });
      return { accepted: false, quarantineId };
    }
  }
  const artifactId = await db.insert("artifacts", { table: "artifacts", taskId, attemptId, scope: task.scope, scopeKey: task.scopeKey, kind, sha256, bytes, inline, uri, recordedBy: principal.subject, at: now });
  return { accepted: true, artifactId };
}

export async function recordDecision(db, principal, { taskId, decision, rationale, evidence = [], now }) {
  const task = await loadScoped(db, principal, "tasks", taskId, "coordinator");
  const id = await db.insert("decisions", { table: "decisions", taskId, scope: task.scope, scopeKey: task.scopeKey, decision, rationale, evidence, by: principal.subject, at: now });
  await appendEvent(db, { taskId, scope: task.scope, kind: "decision", data: { decisionId: id }, now });
  return id;
}

export async function recordReview(db, principal, { taskId, candidateId, receiptHash, status, reviewerFamilies, findingsCount, now }) {
  const task = await loadScoped(db, principal, "tasks", taskId, "coordinator");
  if (!/^[0-9a-f]{64}$/.test(receiptHash ?? "")) throw new StateError("invalid-request", "review needs its sealed receipt hash");
  return db.insert("reviews", { table: "reviews", taskId, scope: task.scope, scopeKey: task.scopeKey, candidateId, receiptHash, status, reviewerFamilies, findingsCount, at: now });
}

export async function reserve(db, principal, { taskId, kind, value, now }) {
  const task = await loadScoped(db, principal, "tasks", taskId, "coordinator");
  const existing = await db
    .query("reservations")
    .withIndex("by_task_kind", (q) => q.eq("taskId", taskId).eq("kind", kind))
    .unique();
  if (existing) await db.patch(existing._id, { value, at: now });
  else await db.insert("reservations", { table: "reservations", taskId, scope: task.scope, scopeKey: task.scopeKey, kind, value, at: now });
  return { kind, value };
}

export async function taskEvents(db, principal, taskId) {
  const task = await loadScoped(db, principal, "tasks", taskId, null);
  return db
    .query("events")
    .withIndex("by_task", (q) => q.eq("taskId", task._id))
    .collect();
}

// ---- lessons (S05b) ----
// Verified project-local lessons are captured automatically and retrieved only in
// their origin project. Cross-project use needs an owner-approved promotion bound to
// the exact content version and destinations. Lessons never carry authority.

const LESSON_STATUSES = ["verified", "unverified", "procedural-proposal"];
const LESSON_FORBIDDEN_KEYS = ["approved", "global", "grantsPermissions", "scopeOverride", "authority"];
const OWNER_SCOPE = { projectId: OWNER_SCOPE_ID };

function stableJson(value) {
  return JSON.stringify(value, (key, item) =>
    item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item,
  );
}

// Structural grounding at the persistence boundary: a "verified" lesson must carry a
// quoted, hashed source and a passing check with collected tests on the tree it was
// grounded against (evidence.groundedTree, recorded by groundLesson). Any failure on
// that tree, or on an unnamed tree, disqualifies; failures on older trees are history.
// Anything less is stored as unverified, whatever the caller claims.
function structurallyGrounded(evidence) {
  const sources = Array.isArray(evidence?.sources) ? evidence.sources : [];
  const checks = Array.isArray(evidence?.checks) ? evidence.checks : [];
  const sourceOk = sources.some((source) => typeof source?.path === "string" && /^[0-9a-f]{64}$/.test(source?.fileHash ?? "") && typeof source?.quote === "string" && source.quote.trim());
  const tree = evidence?.groundedTree;
  if (!/^[0-9a-f]{40}$/.test(tree ?? "")) return false;
  const passes = checks.filter((check) => check?.exitCode === 0 && Number(check?.tests) > 0 && /^[0-9a-f]{40}$/.test(check?.headTree ?? ""));
  const passing = passes.some((check) => check.headTree === tree);
  // The marker cannot hide a recorded failure on any tree that also has a pass.
  const passedTrees = new Set(passes.map((check) => check.headTree));
  const failing = checks.some((check) => check?.exitCode !== 0 && (check?.headTree === tree || passedTrees.has(check?.headTree) || !/^[0-9a-f]{40}$/.test(check?.headTree ?? "")));
  return sourceOk && passing && !failing;
}

async function currentLesson(db, scopeKeyValue, identity) {
  const versions = await db
    .query("lessons")
    .withIndex("by_scope_identity", (q) => q.eq("scopeKey", scopeKeyValue).eq("identity", identity))
    .collect();
  return versions.find((version) => version.current) ?? null;
}

export async function captureLesson(db, principal, { scope, identity, status, content, evidence, applicability, evidenceAt, idempotencyKey, now, ...rest }) {
  const smuggled = LESSON_FORBIDDEN_KEYS.filter((key) => Object.hasOwn(rest, key) || Object.hasOwn(content ?? {}, key));
  if (smuggled.length) throw new StateError("forbidden", `lessons cannot carry ${smuggled.join(", ")}`);
  if (!LESSON_STATUSES.includes(status)) throw new StateError("invalid-request", `unknown lesson status ${status}`);
  if (!/^[a-z0-9][a-z0-9-]{2,80}$/.test(identity ?? "")) throw new StateError("invalid-request", "lesson identity must be a stable slug");
  if (!Number.isFinite(evidenceAt)) throw new StateError("invalid-request", "lessons need an evidence timestamp");
  const { key } = await requireScope(db, principal, scope, "coordinator");
  return idempotent(db, { key: idempotencyKey, operation: "captureLesson", subject: principal.subject, request: { scope, identity, status, content, evidence, applicability, evidenceAt }, now }, async () => {
    if (status === "verified" && !structurallyGrounded(evidence)) status = "unverified";
    const contentHash = stableHash({ content, applicability });
    const evidenceHash = stableHash(evidence ?? null);
    const existing = await currentLesson(db, key, identity);
    // A true duplicate has the same content, status and evidence; newer evidence for
    // unchanged guidance is a new version, not a duplicate.
    // Rows captured before evidenceHash existed are compared by their stored evidence.
    const existingEvidenceHash = existing ? (existing.evidenceHash ?? stableHash(existing.evidence ?? null)) : null;
    if (existing && existing.contentHash === contentHash && existing.status === status && existingEvidenceHash === evidenceHash) {
      return { lessonId: existing._id, version: existing.version, status, outcome: "duplicate" };
    }
    const record = { table: "lessons", scope, scopeKey: key, identity, status, content, evidence, applicability, evidenceAt, contentHash, evidenceHash, capturedBy: principal.subject, capturedAt: now };
    if (existing && evidenceAt < existing.evidenceAt) {
      // An older write arriving late never replaces newer evidence; keep it as history.
      const lessonId = await db.insert("lessons", { ...record, version: 0, current: false, supersededBy: existing._id, historyReason: "stale-write" });
      return { lessonId, version: existing.version, status, outcome: "stale-kept-as-history" };
    }
    const version = (existing?.version ?? 0) + 1;
    const lessonId = await db.insert("lessons", { ...record, version, current: true });
    if (existing) await db.patch(existing._id, { current: false, supersededBy: lessonId });
    return { lessonId, version, status, outcome: existing ? "superseded-previous" : "created" };
  });
}

// Backfill for approvals made before promotionTargets existed. Run to completion
// (paginated, idempotent) before serving lessons from this deployment version.
export async function migratePromotionTargets(db, { cursor = null, limit = 100, maxWrites = 1000, now }) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new StateError("invalid-request", "limit must be 1..500");
  if (!Number.isInteger(maxWrites) || maxWrites < 1 || maxWrites > 4000) throw new StateError("invalid-request", "maxWrites must be 1..4000");
  const page = await db.query("promotions").paginate({ numItems: limit, cursor });
  let created = 0;
  for (const promotion of page.page) {
    if (promotion.state !== "approved") continue;
    const existing = new Set(
      (await db.query("promotionTargets").withIndex("by_promotion", (q) => q.eq("promotionId", promotion._id)).collect()).map((target) => target.destinationKey),
    );
    for (const destinationKey of promotion.destinationKeys) {
      if (existing.has(destinationKey)) continue;
      if (created >= maxWrites) {
        // Write budget spent mid-page: resume this same page. Existing targets are
        // skipped, so each call makes progress and the page eventually completes.
        return { created, processed: page.page.length, done: false, nextCursor: cursor };
      }
      await db.insert("promotionTargets", { table: "promotionTargets", promotionId: promotion._id, destinationKey, state: "approved", at: promotion.approvedAt ?? now });
      existing.add(destinationKey);
      created += 1;
    }
  }
  return { created, processed: page.page.length, done: page.isDone, nextCursor: page.continueCursor };
}

// Destination-indexed: reads grow with this scope's approvals, not the whole service.
async function approvedPromotionsFor(db, destinationKey) {
  const targets = await db
    .query("promotionTargets")
    .withIndex("by_destination_state", (q) => q.eq("destinationKey", destinationKey).eq("state", "approved"))
    .collect();
  const promotions = [];
  for (const target of targets) {
    const promotion = await db.get(target.promotionId);
    if (promotion?.state === "approved") promotions.push(promotion);
  }
  return promotions;
}

// Retrieval: current verified lessons of the caller's own scope plus lessons whose
// exact current version was approved for this scope. Proposals never leak.
export async function lessonsFor(db, principal, { scope }) {
  const { key } = await requireScope(db, principal, scope, null);
  const local = (await db.query("lessons").withIndex("by_scope", (q) => q.eq("scopeKey", key)).collect()).filter((lesson) => lesson.current && lesson.status === "verified");
  const promoted = [];
  for (const promotion of await approvedPromotionsFor(db, key)) {
    const lesson = await db.get(promotion.lessonId);
    // Approval covers one exact version: a revised lesson does not inherit it.
    if (lesson && lesson.current && lesson.status === "verified" && lesson.contentHash === promotion.contentHash && lesson.version === promotion.version) {
      promoted.push({ ...lesson, promotedFrom: lesson.scopeKey, promotionId: promotion._id });
    }
  }
  return [...local, ...promoted].map(({ table, ...lesson }) => lesson);
}

export async function proposePromotion(db, principal, { lessonId, destinations, rationale, now }) {
  const lesson = await loadScoped(db, principal, "lessons", lessonId, "coordinator");
  if (!lesson.current || lesson.status !== "verified") throw new StateError("invalid-state", "only the current verified version can be proposed");
  if (!Array.isArray(destinations) || !destinations.length) throw new StateError("invalid-request", "name the exact destination scopes");
  const destinationKeys = destinations.map((destination) => scopeKey(destination));
  return db.insert("promotions", { table: "promotions", scope: lesson.scope, scopeKey: lesson.scopeKey, lessonId, version: lesson.version, contentHash: lesson.contentHash, destinations, destinationKeys, rationale: rationale ?? "", state: "pending", proposedBy: principal.subject, at: now });
}

// Only an owner principal approves, for the exact version and destinations reviewed.
export async function approvePromotion(db, principal, { promotionId, contentHash, version, destinations, now }) {
  await requireScope(db, principal, OWNER_SCOPE, "owner");
  const promotion = await db.get(promotionId);
  if (!promotion || promotion.table !== "promotions") throw new StateError("not-found", "promotion not found");
  if (promotion.state !== "pending") throw new StateError("invalid-state", `promotion is ${promotion.state}`);
  if (contentHash !== promotion.contentHash || version !== promotion.version) throw new StateError("mismatch", "approval must name the reviewed content hash and version");
  const keys = destinations.map((destination) => scopeKey(destination)).sort();
  if (keys.join("|") !== [...promotion.destinationKeys].sort().join("|")) throw new StateError("mismatch", "approval must name exactly the proposed destinations");
  const lesson = await db.get(promotion.lessonId);
  if (!lesson?.current || lesson.contentHash !== contentHash) throw new StateError("mismatch", "the lesson changed since it was proposed");
  await db.patch(promotionId, { state: "approved", approvedBy: principal.subject, approvedAt: now });
  for (const destinationKey of promotion.destinationKeys) {
    await db.insert("promotionTargets", { table: "promotionTargets", promotionId, destinationKey, state: "approved", at: now });
  }
  return { approved: true, publishes: false };
}

// ---- export / restore ----

const EXPORT_TABLES = ["attempts", "events", "artifacts", "decisions", "reviews", "reservations", "quarantine"];

export async function exportTask(db, principal, taskId) {
  const task = await loadScoped(db, principal, "tasks", taskId, "coordinator");
  const records = {};
  for (const table of EXPORT_TABLES) {
    records[table] = await db
      .query(table)
      .withIndex("by_task", (q) => q.eq("taskId", task._id))
      .collect();
  }
  return { format: "ai-os-task-export", apiVersion: API_VERSION, schemaVersion: SCHEMA_VERSION, task, records };
}

// Restore keeps scope and history but never recreates authority: no grants, no
// live owner, and every imported attempt becomes non-accepting `restored`.
export async function restoreTask(db, principal, bundle, { now }) {
  if (bundle?.format !== "ai-os-task-export" || bundle.schemaVersion !== SCHEMA_VERSION) throw new StateError("incompatible", "unsupported export format");
  await requireScope(db, principal, bundle.task.scope, "coordinator");
  const { _id: oldTaskId, _creationTime, ...exportedTask } = bundle.task;
  // Keys are recomputed from the stored scopes, so older exports re-key cleanly.
  const task = { ...exportedTask, scopeKey: scopeKey(exportedTask.scope) };
  // Imported history is never authoritative: the task lands in `restored`, with no
  // owner, assignment or completion, whatever the bundle claims.
  const taskId = await db.insert("tasks", {
    ...task,
    state: "restored",
    previousState: task.state,
    ownerAttemptId: null,
    assignment: null,
    restoredFrom: oldTaskId,
    revision: task.revision + 1,
    updatedAt: now,
  });
  const idMap = new Map();
  const remap = (value) => (typeof value === "string" && idMap.has(value) ? idMap.get(value) : value);
  // Attempts first, so later records can point at their restored ids.
  for (const table of ["attempts", ...EXPORT_TABLES.filter((name) => name !== "attempts")]) {
    for (const record of bundle.records[table] ?? []) {
      const { _id, _creationTime: created, ...exported } = record;
      const fields = { ...exported, scopeKey: scopeKey(exported.scope) };
      if (fields.scopeKey !== task.scopeKey) throw new StateError("forbidden", "export contains records from another scope");
      const patched = { ...fields, taskId, restoredFrom: _id };
      if (table === "attempts") Object.assign(patched, { state: "restored", previousState: fields.state, leaseExpiresAt: 0 });
      if (table === "reviews" || table === "decisions") patched.restored = true;
      if ("attemptId" in fields && fields.attemptId) Object.assign(patched, { attemptId: remap(fields.attemptId), originalAttemptId: fields.attemptId });
      if (fields.data?.attemptId) patched.data = { ...fields.data, attemptId: remap(fields.data.attemptId), originalAttemptId: fields.data.attemptId };
      idMap.set(_id, await db.insert(table, patched));
    }
  }
  await appendEvent(db, { taskId, scope: task.scope, kind: "restored", data: { from: oldTaskId, records: idMap.size }, now });
  return { taskId };
}

// ---- environment / protocol ----

export function serverInfo(environment) {
  return {
    service: "ai-os-shared-state",
    apiVersion: API_VERSION,
    schemaVersion: SCHEMA_VERSION,
    supportedClientProtocols: SUPPORTED_CLIENT_PROTOCOLS,
    environment: environment ?? "unset",
  };
}
