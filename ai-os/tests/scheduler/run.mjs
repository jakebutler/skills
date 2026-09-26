import assert from "node:assert/strict";
import { concurrencyDecision, createScheduler, JOB_STATES, jobIdentity } from "../../packages/runtime/src/index.mjs";

let clock = 1_000_000;
const now = () => clock;
// Reserve the best job, then launch it (as a caller holding a dispatcher permit would).
const start = (scheduler) => {
  const result = scheduler.next();
  if (result.job) scheduler.launch(result.job.identity);
  return result;
};
const tree = (n) => String(n).repeat(40).slice(0, 40);
const scope = { projectId: "lab-backend", lab: null, audience: "participant" };
const capacity = () => ({ executorSlots: 3, reviewReservedSlots: 1, buildSlots: 1, globalCredits: 10, models: { "glm-5.3": { rpm: 4, tpm: 100_000 }, "kimi-k3": { rpm: 4, tpm: 100_000 } } });
const writer = (goal, extra = {}) => ({ goal, scope, sourceTree: tree(1), role: "implement", modelId: "glm-5.3", estimate: { tokens: 10_000, credits: 1 }, ...extra });
const reviewer = (goal, extra = {}) => ({ goal, scope, sourceTree: tree(1), role: "review", modelId: "kimi-k3", estimate: { tokens: 10_000, credits: 1 }, ...extra });

assert.deepEqual([...JOB_STATES], ["queued", "reserved", "running", "succeeded", "failed", "parked", "uncertain", "cancelled"]);

// Identity: same goal/scope/snapshot/role is the same work; a new revision is not.
assert.equal(jobIdentity(writer("add slugify")), jobIdentity(writer("  add slugify ")));
assert.notEqual(jobIdentity(writer("add slugify")), jobIdentity(writer("add slugify", { sourceTree: tree(2) })));
assert.notEqual(jobIdentity(writer("add slugify")), jobIdentity(reviewer("add slugify")));
assert.throws(() => jobIdentity({ goal: "x", scope, sourceTree: "HEAD", role: "implement" }), /40-hex/);

// Duplicates never execute twice, whether queued, running or done.
{
  const scheduler = createScheduler({ capacity: capacity(), now });
  const first = scheduler.submit(writer("a"));
  assert.equal(first.status, "queued");
  assert.deepEqual(scheduler.submit(writer("a")), { identity: first.identity, status: "duplicate", state: "queued" });
  const started = start(scheduler).job;
  assert.equal(started.identity, first.identity);
  assert.equal(scheduler.submit(writer("a")).state, "running");
  scheduler.complete(first.identity, { outcome: "success", usage: { credits: 0.5 } });
  assert.equal(scheduler.submit(writer("a")).state, "succeeded");
  assert.equal(start(scheduler).job, null, "nothing left to run");
  // A new source revision is new work.
  assert.equal(scheduler.submit(writer("a", { sourceTree: tree(2) })).status, "queued");
}

// Concurrent reservations cannot exceed slots, spend or model rate.
{
  const scheduler = createScheduler({ capacity: capacity(), now });
  for (let index = 0; index < 8; index += 1) scheduler.submit(writer(`w${index}`));
  const started = [];
  for (let index = 0; index < 8; index += 1) {
    const { job } = start(scheduler);
    if (job) started.push(job);
  }
  assert.equal(started.length, 2, "one of three slots is reserved for review");
  const { waiting } = start(scheduler);
  assert.ok(waiting.every((item) => item.reasons.includes("remaining slots are reserved for review")));
  // Review still starts even though writers are saturated.
  scheduler.submit(reviewer("r1"));
  assert.equal(start(scheduler).job.role, "review", "review is not starved by writers");
  assert.equal(scheduler.metrics().running, 3);
  assert.equal(scheduler.metrics().peakSaturation, 1);

  // Spend: the global reservation is never exceeded.
  const spend = createScheduler({ capacity: { ...capacity(), executorSlots: 20, reviewReservedSlots: 0, globalCredits: 2.5 }, now });
  for (let index = 0; index < 5; index += 1) spend.submit(writer(`s${index}`));
  let count = 0;
  while (start(spend).job) count += 1;
  assert.equal(count, 2);
  assert.ok(start(spend).waiting[0].reasons.includes("global spend reservation exhausted"));
  assert.equal(spend.metrics().creditsHeld, 2);
  // Settled spend stays counted: finishing work does not refill the global ceiling.
  const sequential = createScheduler({ capacity: { ...capacity(), globalCredits: 1 }, now });
  const one = sequential.submit(writer("one"));
  sequential.submit(writer("two"));
  start(sequential);
  sequential.complete(one.identity, { outcome: "success", usage: { credits: 1 } });
  assert.match(start(sequential).waiting[0].reasons.join(), /global spend reservation exhausted/);
  assert.equal(sequential.metrics().creditsSpent, 1);
  // Estimates must be finite and non-negative.
  assert.throws(() => sequential.submit(writer("neg", { estimate: { tokens: 1, credits: -5 } })), /finite and non-negative/);
  assert.throws(() => sequential.submit(writer("nan", { estimate: { tokens: Number.NaN, credits: 0 } })), /finite and non-negative/);
  assert.throws(() => sequential.submit({ ...writer("missing-estimate"), estimate: undefined }), /tokens and credits are required/);
  assert.throws(() => createScheduler({ capacity: { ...capacity(), executorSlots: 1.5 }, now }), /finite.*non-negative.*integer/);

  // Rate: requests per minute and worst-case tokens per minute per model.
  const rate = createScheduler({ capacity: { ...capacity(), executorSlots: 20, reviewReservedSlots: 0, models: { "glm-5.3": { rpm: 2, tpm: 1_000_000 } } }, now });
  for (let index = 0; index < 4; index += 1) rate.submit(writer(`q${index}`));
  const first = start(rate).job;
  rate.complete(first.identity, { outcome: "success" });
  start(rate);
  assert.match(start(rate).waiting[0].reasons.join(), /request rate at 2\/min/);
  clock += 61_000;
  assert.ok(start(rate).job, "the window slides");
  const tokens = createScheduler({ capacity: { ...capacity(), executorSlots: 20, reviewReservedSlots: 0, models: { "glm-5.3": { rpm: 100, tpm: 25_000 } } }, now });
  tokens.submit(writer("t1", { estimate: { tokens: 10_000, outputTokens: 4_000, reasoningTokens: 4_000, credits: 0 } }));
  tokens.submit(writer("t2", { estimate: { tokens: 10_000, outputTokens: 4_000, reasoningTokens: 4_000, credits: 0 } }));
  assert.ok(start(tokens).job);
  assert.match(start(tokens).waiting[0].reasons.join(), /token rate/, "worst-case output and reasoning are reserved");
  // Unknown model capacity is not assumed.
  const unknown = createScheduler({ capacity: capacity(), now });
  unknown.submit(writer("u", { modelId: "new-model" }));
  assert.match(start(unknown).waiting[0].reasons.join(), /no observed capacity/);
  const inheritedModel = createScheduler({ capacity: { ...capacity(), models: {} }, now });
  inheritedModel.submit(writer("inherited-model", { modelId: "toString" }));
  assert.match(start(inheritedModel).waiting[0].reasons.join(), /no observed capacity/);
  // Build/test capacity is separate from executor slots.
  const build = createScheduler({ capacity: { ...capacity(), executorSlots: 5, reviewReservedSlots: 0 }, now });
  build.submit(writer("b1", { needsBuild: true }));
  build.submit(writer("b2", { needsBuild: true }));
  build.submit(writer("b3"));
  assert.ok(start(build).job);
  const afterBuild = start(build).job;
  assert.equal(afterBuild.goal, "b3", "a job without a build need proceeds while build slots are full");
}

// Impossible families stay blocked, dependencies gate readiness, priorities age.
{
  const scheduler = createScheduler({ capacity: { ...capacity(), executorSlots: 1, reviewReservedSlots: 0 }, now, agingMs: 1_000, maxAgeBoost: 3 });
  const blocked = scheduler.submit(reviewer("impossible", { eligible: () => ({ ok: false, reason: "no outside-family reviewer" }) }));
  const build = scheduler.submit(writer("build"));
  const review = scheduler.submit(reviewer("review-build", { dependsOn: [build.identity] }));
  const low = scheduler.submit(writer("low", { priority: 0 }));
  const high = scheduler.submit(writer("high", { priority: 2 }));
  clock += 10_000; // everything aged the same
  const firstJob = start(scheduler).job;
  assert.equal(firstJob.identity, high.identity, "equal aging keeps relative priority");
  const waiting = start(scheduler).waiting;
  assert.match(waiting.find((item) => item.identity === blocked.identity).reasons[0], /ineligible: no outside-family reviewer/);
  assert.match(waiting.find((item) => item.identity === review.identity).reasons.join(), /waiting on/);
  scheduler.complete(high.identity, { outcome: "success" });
  // Aging lets an old low-priority job overtake a fresh higher-priority one (bounded).
  const fresh = scheduler.submit(writer("fresh", { priority: 2 }));
  const aged = start(scheduler).job;
  assert.equal(aged.identity, build.identity, "older equal-priority work first");
  scheduler.complete(build.identity, { outcome: "success" });
  const afterDeps = start(scheduler).job;
  assert.ok([review.identity, low.identity].includes(afterDeps.identity), "aged low-priority work is not starved by fresh high priority");
  assert.notEqual(afterDeps.identity, fresh.identity);
  assert.equal(scheduler.job(blocked.identity).state, "queued", "an impossible job is never started");
}

// Overload backs off (bounded) and then parks with a checkpoint instead of retrying.
{
  const scheduler = createScheduler({ capacity: capacity(), now, backoff: { baseMs: 1_000, maxMs: 3_000, maxAttempts: 3 } });
  const { identity } = scheduler.submit(writer("flaky"));
  const results = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let started = start(scheduler).job;
    while (!started) {
      clock += 500;
      started = start(scheduler).job;
    }
    results.push(scheduler.complete(identity, { outcome: "overloaded", usage: { credits: 0.1 } }));
  }
  assert.deepEqual(results.map((result) => result.state), ["queued", "queued", "parked"]);
  assert.match(results[2].checkpoint, /parked after 3 overloaded attempts/);
  clock += 60_000;
  assert.equal(start(scheduler).job, null, "a parked job never restarts by itself");
  assert.equal(scheduler.metrics().retryWasteAttempts, 3);
  assert.equal(scheduler.metrics().parked, 1);
  // Only an explicit decision resumes a parked job, with a fresh backoff budget.
  assert.throws(() => scheduler.resume(identity, {}), /explicit decision/);
  assert.deepEqual(scheduler.resume(identity, { decidedBy: "owner" }), { state: "queued" });
  assert.ok(start(scheduler).job);
  assert.equal(scheduler.job(identity).resumedBy, "owner");

  // Quota reduction: fewer new starts, no runaway.
  const shrink = createScheduler({ capacity: { ...capacity(), executorSlots: 4, reviewReservedSlots: 0 }, now });
  for (let index = 0; index < 4; index += 1) shrink.submit(writer(`k${index}`, { estimate: { tokens: 1_000, credits: 0 } }));
  start(shrink);
  shrink.setCapacity({ models: { "glm-5.3": { rpm: 1 } } });
  assert.throws(() => shrink.setCapacity({ models: { "new-model": { rpm: 5 } } }), /needs both rpm and tpm/);
  assert.match(start(shrink).waiting[0].reasons.join(), /request rate at 1\/min/);
  shrink.setCapacity({ models: { "glm-5.3": { rpm: 100, tpm: 100_000 } }, executorSlots: 1 });
  assert.match(start(shrink).waiting[0].reasons.join(), /no executor slot/);

  // A lost response or executor loss holds capacity until reconciled; never auto-retried.
  const lost = createScheduler({ capacity: { ...capacity(), executorSlots: 2, reviewReservedSlots: 0 }, now });
  const a = lost.submit(writer("lost-a"));
  const b = lost.submit(writer("lost-b"));
  lost.submit(writer("lost-c"));
  start(lost);
  start(lost);
  assert.deepEqual(lost.complete(a.identity, { outcome: "uncertain" }), { state: "uncertain" });
  assert.deepEqual(lost.executorLost(b.identity), { state: "uncertain", executorSlots: 1 });
  assert.match(start(lost).waiting[0].reasons.join(), /no executor slot/, "uncertain work keeps its slot");
  assert.equal(lost.submit(writer("lost-a")).status, "duplicate", "uncertain work is not resubmitted");
  assert.deepEqual(lost.reconcile(a.identity, { observed: "unknown" }), { state: "uncertain" });
  assert.deepEqual(lost.reconcile(a.identity, { observed: "completed", usage: { credits: 0.4 } }), { state: "succeeded" });
  assert.throws(() => lost.reconcile(a.identity, { observed: "completed" }), /is succeeded, not uncertain/);
  assert.deepEqual(lost.reconcile(b.identity, { observed: "not-run" }), { state: "queued" });
  assert.ok(start(lost).job, "the surviving executor can accept work after the lost executor is reconciled");
  assert.equal(lost.metrics().acceptedCompletions, 1, "a reconciled completion counts as accepted");
  assert.equal(lost.metrics().retryWasteAttempts, 0, "a not-run attempt is not retry waste");
  const executorRecovery = createScheduler({ capacity: { ...capacity(), executorSlots: 1, reviewReservedSlots: 0 }, now });
  const executorJob = executorRecovery.submit(writer("executor-recovery"));
  start(executorRecovery);
  executorRecovery.executorLost(executorJob.identity);
  executorRecovery.reconcile(executorJob.identity, { observed: "completed", usage: { credits: 0.25 } });
  assert.equal(executorRecovery.metrics().acceptedCompletions, 1, "an executor-loss completion counts after reconciliation");
  const retryLoss = createScheduler({ capacity: { ...capacity(), executorSlots: 2, reviewReservedSlots: 0 }, now });
  const retryA = retryLoss.submit(writer("retry-loss-a"));
  start(retryLoss);
  retryLoss.executorLost(retryA.identity);
  retryLoss.reconcile(retryA.identity, { observed: "not-run" });
  start(retryLoss);
  retryLoss.complete(retryA.identity, { outcome: "uncertain" });
  retryLoss.submit(writer("retry-loss-b"));
  assert.match(retryLoss.next().waiting[0].reasons.join(), /no executor slot/, "a retried uncertain attempt still holds its surviving slot");
  // A recovered run that completed with a failed result is failed, not succeeded.
  const recovered = createScheduler({ capacity: capacity(), now });
  const r = recovered.submit(writer("recovered"));
  const dependent = recovered.submit(writer("after-recovered", { dependsOn: [r.identity] }));
  start(recovered);
  recovered.complete(r.identity, { outcome: "uncertain" });
  assert.deepEqual(recovered.reconcile(r.identity, { observed: "completed-failed", usage: { credits: 0.3 } }), { state: "failed" });
  assert.match(start(recovered).waiting.find((item) => item.identity === dependent.identity).reasons.join(), /waiting on/, "dependents stay blocked");
  assert.equal(recovered.metrics().retryWasteAttempts, 1);
}

// A dequeued job whose permit is denied is released without counting as a start.
{
  const scheduler = createScheduler({ capacity: { ...capacity(), models: { "glm-5.3": { rpm: 1, tpm: 100_000 } } }, now });
  const { identity } = scheduler.submit(writer("denied"));
  const reserved = scheduler.next().job;
  assert.equal(scheduler.job(identity).state, "reserved");
  assert.equal(scheduler.metrics().creditsHeld, 1);
  assert.deepEqual(scheduler.unreserve(reserved.identity, "envelope expired"), { state: "queued" });
  assert.equal(scheduler.metrics().creditsHeld, 0);
  assert.equal(scheduler.job(identity).attempts, 0, "no attempt was counted");
  clock += 2_000;
  assert.ok(start(scheduler).job, "the rate window was not consumed by the denied reservation");
  assert.equal(scheduler.job(identity).attempts, 1);

  // A denied high-priority reservation backs off so a lower-priority job can use
  // a permit that would succeed instead of being starved by repeated denials.
  const starvation = createScheduler({ capacity: { ...capacity(), executorSlots: 1, reviewReservedSlots: 0 }, now });
  const high = starvation.submit(writer("denied-high", { priority: 10 }));
  const low = starvation.submit(writer("allowed-low", { priority: 0 }));
  assert.equal(starvation.next().job.identity, high.identity);
  starvation.unreserve(high.identity, "permit denied");
  assert.equal(starvation.next().job.identity, low.identity);
  assert.equal(starvation.launch(low.identity).attempt, 1);

  // Capacity can shrink after dequeue but before the dispatcher permit arrives.
  const reduced = createScheduler({ capacity: { ...capacity(), executorSlots: 1, reviewReservedSlots: 0, globalCredits: 1 }, now });
  const reducedJob = reduced.submit(writer("capacity-reduced"));
  const reservedAfterChange = reduced.next().job;
  reduced.setCapacity({ executorSlots: 0, globalCredits: 0, models: { "glm-5.3": { rpm: 0, tpm: 0 } } });
  assert.match(reduced.launch(reservedAfterChange.identity).reason, /capacity changed before launch/);
  assert.equal(reduced.job(reducedJob.identity).state, "queued");

  // Invalid settled usage cannot alter held or spent credits.
  const invalidUsage = createScheduler({ capacity: { ...capacity(), executorSlots: 1, reviewReservedSlots: 0 }, now });
  const invalidJob = invalidUsage.submit(writer("invalid-usage"));
  const invalidReservation = invalidUsage.next().job;
  assert.equal(invalidReservation.attempt, 1);
  invalidUsage.launch(invalidReservation.identity);
  assert.throws(() => invalidUsage.complete(invalidJob.identity, { outcome: "success", usage: { credits: -1 } }), /settled credits/);
  assert.equal(invalidUsage.job(invalidJob.identity).state, "running");
  assert.equal(invalidUsage.metrics().creditsSpent, 0);
  assert.equal(invalidUsage.metrics().creditsHeld, 1);
  invalidUsage.complete(invalidJob.identity, { outcome: "success", usage: { credits: 0.5 } });
  const invalidReconcile = createScheduler({ capacity: { ...capacity(), executorSlots: 1, reviewReservedSlots: 0 }, now });
  const uncertainJob = invalidReconcile.submit(writer("invalid-reconcile"));
  const uncertainReservation = invalidReconcile.next().job;
  invalidReconcile.launch(uncertainReservation.identity);
  invalidReconcile.complete(uncertainJob.identity, { outcome: "uncertain" });
  assert.throws(() => invalidReconcile.reconcile(uncertainJob.identity, { observed: "completed", usage: { credits: Number.NaN } }), /settled credits/);
  assert.equal(invalidReconcile.job(uncertainJob.identity).state, "uncertain");
  assert.equal(invalidReconcile.metrics().creditsSpent, 0);
  invalidReconcile.reconcile(uncertainJob.identity, { observed: "completed", usage: { credits: 0.25 } });
  const invalidCapacity = createScheduler({ capacity: { ...capacity(), executorSlots: 0, globalCredits: 0 }, now });
  invalidCapacity.submit(writer("invalid-capacity"));
  assert.throws(() => invalidCapacity.setCapacity({ executorSlots: Number.NaN, globalCredits: Number.NaN }), /finite and non-negative/);
  assert.equal(invalidCapacity.next().job, null, "invalid capacity updates cannot create launch authority");
  // A reservation cannot be launched after close.
  const closing = createScheduler({ capacity: capacity(), now });
  closing.submit(writer("late-launch"));
  const pending = closing.next().job;
  closing.close();
  assert.deepEqual(closing.launch(pending.identity), { launched: false, reason: "closed: no new launch" });
  assert.equal(closing.job(pending.identity).state, "queued");
}

// Close prevents new dequeue and launch even when capacity frees up.
{
  const scheduler = createScheduler({ capacity: capacity(), now });
  const { identity } = scheduler.submit(writer("x"));
  scheduler.submit(writer("y"));
  start(scheduler);
  scheduler.close();
  scheduler.complete(identity, { outcome: "success" });
  assert.deepEqual(start(scheduler), { job: null, reason: "closed: no new dequeue or launch" });
  assert.equal(scheduler.submit(writer("z")).status, "refused");
  const cancelable = createScheduler({ capacity: capacity(), now });
  const queued = cancelable.submit(writer("c"));
  cancelable.cancel(queued.identity);
  assert.equal(cancelable.job(queued.identity).state, "cancelled");
  assert.equal(cancelable.submit(writer("c")).status, "queued", "cancelled work can be submitted again");
  start(cancelable);
  assert.throws(() => cancelable.cancel(queued.identity), /only queued jobs/);
}

// Metrics expose queue delay; adoption needs measured gains with unchanged gates.
{
  const scheduler = createScheduler({ capacity: capacity(), now });
  const { identity } = scheduler.submit(writer("m"));
  clock += 5_000;
  start(scheduler);
  scheduler.complete(identity, { outcome: "success" });
  assert.deepEqual(scheduler.metrics().queueDelayMs, { mean: 5_000, max: 5_000 });
  assert.equal(scheduler.metrics().acceptedCompletions, 1);
  const base = { gatePassRate: 0.9, reviewPassRate: 0.8, retryWaste: 10, acceptedPerHour: 4, p50LatencyMs: 600_000 };
  assert.deepEqual(concurrencyDecision({ baseline: base, candidate: { ...base } }), { adopt: false, reasons: ["no measured gain in accepted throughput or latency (more agents alone is not a win)"] });
  assert.equal(concurrencyDecision({ baseline: base, candidate: { ...base, acceptedPerHour: 6 } }).adopt, true);
  assert.match(concurrencyDecision({ baseline: base, candidate: { ...base, acceptedPerHour: 9, gatePassRate: 0.7 } }).reasons.join(), /quality gate pass rate fell/);
  assert.match(concurrencyDecision({ baseline: base, candidate: { ...base, acceptedPerHour: 9, reviewPassRate: 0.5 } }).reasons.join(), /review pass rate fell/);
  assert.match(concurrencyDecision({ baseline: base, candidate: { ...base, acceptedPerHour: 9, retryWaste: 20 } }).reasons.join(), /retry waste/);
  const { reviewPassRate: _unmeasured, ...noReviews } = base;
  assert.deepEqual(concurrencyDecision({ baseline: base, candidate: { ...noReviews, acceptedPerHour: 9 } }), { adopt: false, reasons: ["unmeasured: reviewPassRate"] });
}
console.log("scheduler fixtures passed (synthetic clock and capacity; not a live concurrency experiment)");
