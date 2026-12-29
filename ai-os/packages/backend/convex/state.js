import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, query } from "./_generated/server";
import * as core from "./lib/core.js";

// Thin wrappers: authenticate, take the transaction clock, map domain errors.
async function principalOf(ctx) {
  const identity = await ctx.auth.getUserIdentity();
  return identity ? { subject: identity.tokenIdentifier } : null;
}

function guarded(handler) {
  return async (ctx, args) => {
    try {
      return await handler(ctx, args, await principalOf(ctx), Date.now());
    } catch (error) {
      if (error instanceof core.StateError) throw new ConvexError({ code: error.code, message: error.message });
      throw error;
    }
  };
}

const scope = v.object({
  projectId: v.string(),
  lab: v.optional(v.union(v.null(), v.object({ campaign: v.string(), arm: v.string(), trial: v.string() }))),
  audience: v.optional(v.string()),
});

export const serverInfo = query({ args: {}, handler: async () => core.serverInfo(process.env.AI_OS_ENVIRONMENT) });
export const principal = query({ args: {}, handler: async (ctx) => {
  const identity = await ctx.auth.getUserIdentity();
  return { subject: identity?.tokenIdentifier ?? null };
} });

export const createTask = mutation({
  args: { scope, title: v.string(), acceptance: v.optional(v.array(v.string())), sourceIdentity: v.optional(v.any()), idempotencyKey: v.string() },
  handler: guarded((ctx, args, principal, now) => core.createTask(ctx.db, principal, { ...args, now })),
});
export const getTask = query({ args: { taskId: v.string() }, handler: guarded((ctx, args, principal) => core.getTask(ctx.db, principal, args.taskId)) });
export const taskEvents = query({ args: { taskId: v.string() }, handler: guarded((ctx, args, principal) => core.taskEvents(ctx.db, principal, args.taskId)) });
export const assignTask = mutation({
  args: { taskId: v.string(), subject: v.string(), sessionId: v.string() },
  handler: guarded((ctx, args, principal, now) => core.assignTask(ctx.db, principal, { ...args, now })),
});
export const reconcileAttempt = mutation({
  args: { attemptId: v.string(), observed: v.string(), evidence: v.string(), idempotencyKey: v.string() },
  handler: guarded((ctx, args, principal, now) => core.reconcileAttempt(ctx.db, principal, { ...args, now })),
});
export const reopenForRepair = mutation({
  args: { taskId: v.string(), reason: v.string(), candidateId: v.optional(v.string()) },
  handler: guarded((ctx, args, principal, now) => core.reopenForRepair(ctx.db, principal, { ...args, now })),
});
export const resolveInspection = mutation({
  args: { taskId: v.string(), decision: v.string(), rationale: v.string() },
  handler: guarded((ctx, args, principal, now) => core.resolveInspection(ctx.db, principal, { ...args, now })),
});
export const captureLesson = mutation({
  args: { scope, identity: v.string(), status: v.string(), content: v.any(), evidence: v.any(), applicability: v.any(), evidenceAt: v.number(), idempotencyKey: v.string() },
  handler: guarded((ctx, args, principal, now) => core.captureLesson(ctx.db, principal, { ...args, now })),
});
export const lessonsFor = query({ args: { scope }, handler: guarded((ctx, args, principal) => core.lessonsFor(ctx.db, principal, args)) });
export const proposePromotion = mutation({
  args: { lessonId: v.string(), destinations: v.array(scope), rationale: v.optional(v.string()) },
  handler: guarded((ctx, args, principal, now) => core.proposePromotion(ctx.db, principal, { ...args, now })),
});
export const approvePromotion = mutation({
  args: { promotionId: v.string(), contentHash: v.string(), version: v.number(), destinations: v.array(scope) },
  handler: guarded((ctx, args, principal, now) => core.approvePromotion(ctx.db, principal, { ...args, now })),
});
export const claimTask = mutation({
  args: { taskId: v.string(), expectedRevision: v.number(), sessionId: v.string(), role: v.optional(v.string()), leaseMs: v.number(), identities: v.optional(v.any()), idempotencyKey: v.string() },
  handler: guarded((ctx, args, principal, now) => core.claimTask(ctx.db, principal, { ...args, now })),
});
export const markEntered = mutation({
  args: { attemptId: v.string(), generation: v.number(), effect: v.any(), idempotencyKey: v.string() },
  handler: guarded((ctx, args, principal, now) => core.markEntered(ctx.db, principal, { ...args, now })),
});
export const heartbeat = mutation({
  args: { attemptId: v.string(), generation: v.number(), extendMs: v.number() },
  handler: guarded((ctx, args, principal, now) => core.heartbeat(ctx.db, principal, { ...args, now })),
});
export const finalizeAttempt = mutation({
  args: { attemptId: v.string(), generation: v.number(), outcome: v.string(), result: v.any(), identities: v.optional(v.any()), nextAction: v.optional(v.any()), idempotencyKey: v.string() },
  handler: guarded((ctx, args, principal, now) => core.finalizeAttempt(ctx.db, principal, { ...args, now })),
});
export const releaseAttempt = mutation({
  args: { attemptId: v.string(), generation: v.number() },
  handler: guarded((ctx, args, principal, now) => core.releaseAttempt(ctx.db, principal, { ...args, now })),
});
export const recordArtifact = mutation({
  args: {
    taskId: v.string(),
    attemptId: v.optional(v.union(v.null(), v.string())),
    generation: v.optional(v.union(v.null(), v.number())),
    kind: v.string(),
    sha256: v.string(),
    bytes: v.number(),
    inline: v.optional(v.union(v.null(), v.string())),
    uri: v.optional(v.union(v.null(), v.string())),
  },
  handler: guarded((ctx, args, principal, now) => core.recordArtifact(ctx.db, principal, { inline: null, uri: null, ...args, now })),
});
export const recordDecision = mutation({
  args: { taskId: v.string(), decision: v.string(), rationale: v.string(), evidence: v.optional(v.array(v.any())) },
  handler: guarded((ctx, args, principal, now) => core.recordDecision(ctx.db, principal, { ...args, now })),
});
export const recordReview = mutation({
  args: { taskId: v.string(), candidateId: v.string(), receiptHash: v.string(), status: v.string(), reviewerFamilies: v.array(v.string()), findingsCount: v.number() },
  handler: guarded((ctx, args, principal, now) => core.recordReview(ctx.db, principal, { ...args, now })),
});
export const reserve = mutation({
  args: { taskId: v.string(), kind: v.string(), value: v.any() },
  handler: guarded((ctx, args, principal, now) => core.reserve(ctx.db, principal, { ...args, now })),
});
export const exportTask = query({ args: { taskId: v.string() }, handler: guarded((ctx, args, principal) => core.exportTask(ctx.db, principal, args.taskId)) });
export const restoreTask = mutation({
  args: { bundle: v.any() },
  handler: guarded((ctx, args, principal, now) => core.restoreTask(ctx.db, principal, args.bundle, { now })),
});

// Administrative and scheduled paths are internal: not callable by workers.
export const grantScope = internalMutation({
  args: { subject: v.string(), scope, roles: v.array(v.string()) },
  handler: guarded((ctx, args, _principal, now) => core.grantScope(ctx.db, { ...args, now })),
});
export const revokeScope = internalMutation({
  args: { subject: v.string(), scope },
  handler: guarded((ctx, args, _principal) => core.revokeScope(ctx.db, args)),
});
export const restoreScope = internalMutation({
  args: { subject: v.string(), scope, roles: v.array(v.string()), revoked: v.boolean() },
  handler: guarded((ctx, args, _principal) => core.restoreScope(ctx.db, args)),
});
export const expireLeases = internalMutation({
  args: { taskIds: v.array(v.string()) },
  handler: guarded((ctx, args, _principal, now) => core.expireLeases(ctx.db, { ...args, now })),
});
export const migratePromotionTargets = internalMutation({
  args: { cursor: v.optional(v.union(v.null(), v.string())), limit: v.optional(v.number()), maxWrites: v.optional(v.number()) },
  handler: guarded((ctx, args, _principal, now) => core.migratePromotionTargets(ctx.db, { ...args, now })),
});

export const migrateScopeKeys = internalMutation({
  args: { table: v.string(), cursor: v.optional(v.union(v.null(), v.string())), limit: v.optional(v.number()), maxBytes: v.optional(v.number()) },
  handler: guarded((ctx, args, _principal, now) => core.migrateScopeKeys(ctx.db, { ...args, now })),
});
