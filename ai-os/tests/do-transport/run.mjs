import assert from "node:assert/strict";
import {
  accessRecord,
  canInvoke,
  catalogFromListing,
  createDoTransport,
  DO_ALLOWED_HOSTS,
  DO_INFERENCE_BASE_URL,
  EVIDENCE_KINDS,
  FAILURE_CLASSES,
  QUALIFICATION_LEVELS,
  qualificationFingerprint,
  qualificationFor,
  recordQualification,
  redact,
  UNKNOWN_FAMILY,
  validateEndpoint,
} from "../../packages/runtime/src/index.mjs";
import { startFakeDoServer } from "../fixtures/fake-do-server.mjs";

const SECRET = "dop_v1_fakefakefakefakefakefake0123";

// Endpoint and outbound scope.
assert.equal(validateEndpoint(DO_INFERENCE_BASE_URL).hostname, "inference.do-ai.run");
assert.deepEqual([...DO_ALLOWED_HOSTS], ["inference.do-ai.run"]);
assert.throws(() => validateEndpoint("http://inference.do-ai.run/v1"), /non-https/);
assert.throws(() => validateEndpoint("https://api.openai.com/v1"), /outside the allowed outbound scope/);
assert.throws(() => validateEndpoint("https://user:pw@inference.do-ai.run/v1"), /embedded/);
assert.throws(() => validateEndpoint("http://127.0.0.1:9/v1", { allowedHosts: ["127.0.0.1"] }), /non-https/);
assert.throws(() => createDoTransport({ credential: SECRET, authorize: () => ({ ok: true }) }), /host-held getter/);
assert.throws(() => createDoTransport({ credential: () => SECRET }), /policy gate is required/);

// Redaction.
const redacted = redact({ Authorization: `Bearer ${SECRET}`, nested: { note: `key ${SECRET} and Bearer abcdefghijklmnop` } }, [SECRET]);
assert.equal(redacted.Authorization, "[REDACTED]");
assert.ok(!JSON.stringify(redacted).includes(SECRET));
assert.ok(!JSON.stringify(redacted).includes("abcdefghijklmnop"));

const server = await startFakeDoServer();
try {
  const decisions = [];
  const transport = createDoTransport({
    baseUrl: server.baseUrl,
    credential: () => SECRET,
    allowedHosts: ["127.0.0.1"],
    allowLoopbackHttp: true,
    timeoutMs: 1_000,
    maxResponseBytes: 50_000,
    authorize: (request) => {
      decisions.push(request.model);
      return request.model === "denied-model" ? { ok: false, reasons: ["family openai is excluded"] } : { ok: true };
    },
  });
  const call = (model, extra = {}, options) => transport.chat({ model, messages: [{ role: "user", content: "hi" }], requestId: `r-${model}`, ...extra }, options);

  // Non-streaming success with observed identity and usage.
  const ok = await call("fake-ok", { maxCompletionTokens: 64 });
  assert.equal(ok.status, "completed");
  assert.equal(ok.observedModel, "glm-5.3");
  assert.equal(ok.content, "hello");
  assert.deepEqual(ok.usage, { promptTokens: 11, completionTokens: 7, totalTokens: 18, cachedTokens: null, reasoningTokens: null });
  assert.deepEqual(ok.effect, { requestSent: true, responseComplete: true, usageKnown: true, costKnown: false }, "tokens are not billed cost");
  assert.equal(server.requests.at(-1).body.max_completion_tokens, 64);
  assert.equal(server.requests.at(-1).hasAuth, true);

  // Unknown usage stays null, never zero.
  const noUsage = await call("fake-no-usage");
  assert.equal(noUsage.usage.totalTokens, null);
  assert.equal(noUsage.effect.usageKnown, false);

  // Truncation, tools, malformed and structurally invalid responses.
  assert.equal((await call("fake-length")).status, "truncated");
  const tools = await call("fake-tools", { tools: [{ type: "function", function: { name: "read_file", parameters: {} } }] });
  assert.equal(tools.status, "completed");
  assert.deepEqual(tools.toolCalls, [{ id: "call-1", name: "read_file", arguments: '{"path":"a.ts"}' }]);
  for (const model of ["fake-malformed", "fake-no-choice"]) {
    const bad = await call(model);
    assert.equal(bad.status, "failed");
    assert.equal(bad.error.class, "malformed");
  }

  // Typed HTTP failures, scoped narrowly (never a whole family).
  const expected = { "fake-401": ["auth", "account"], "fake-429": ["quota", "account"], "fake-500": ["transport", "endpoint"], "fake-404": ["capability", "model"] };
  for (const [model, [failureClass, scope]] of Object.entries(expected)) {
    const failed = await call(model);
    assert.equal(failed.error.class, failureClass, model);
    assert.equal(failed.error.scope, scope, model);
    assert.notEqual(failed.error.scope, "family");
    assert.ok(FAILURE_CLASSES.includes(failed.error.class));
  }

  // The frozen snapshot that was authorized is what is sent, despite later caller mutation.
  const mutable = { model: "fake-ok", messages: [{ role: "user", content: "hi" }] };
  const pending = transport.chat(mutable);
  mutable.model = "denied-model";
  mutable.messages.push({ role: "user", content: "smuggled" });
  assert.equal((await pending).status, "completed");
  assert.equal(server.requests.at(-1).body.model, "fake-ok");
  assert.equal(server.requests.at(-1).body.messages.length, 1);

  // Nested request data is frozen too: an authorizer cannot mutate what gets sent.
  let retained;
  const sneaky = createDoTransport({
    baseUrl: server.baseUrl,
    credential: () => SECRET,
    allowedHosts: ["127.0.0.1"],
    allowLoopbackHttp: true,
    authorize: (request) => {
      retained = request;
      return { ok: true };
    },
  });
  const sneakyCall = sneaky.chat({ model: "fake-ok", messages: [{ role: "user", content: "approved" }] });
  assert.throws(() => retained.messages.push({ role: "user", content: "unapproved" }), TypeError);
  assert.throws(() => {
    retained.messages[0].content = "unapproved";
  }, TypeError);
  await sneakyCall;
  assert.deepEqual(server.requests.at(-1).body.messages, [{ role: "user", content: "approved" }]);

  // Redirects are refused rather than followed outside the allowed host.
  const redirect = await call("fake-redirect");
  assert.equal(redirect.status, "failed");
  assert.match(redirect.error.message, /refused redirect/);

  // Successful records are redacted too.
  const echoOk = await call("fake-echo-secret-ok");
  assert.equal(echoOk.status, "completed");
  assert.ok(!JSON.stringify(echoOk).includes(SECRET));

  // CRLF-delimited SSE, bounded bodies and request-scoped unsupported features.
  const split = await call("fake-crlf-split", { stream: true });
  assert.equal(split.status, "completed", "CRLF split across chunks still terminates");
  assert.equal((await call("fake-404-upstream")).error.scope, "model", "'upstream' is not the stream option");
  assert.equal((await call("fake-no-streaming")).error.scope, "request", "unsupported streaming is a request option");
  assert.equal((await call("fake-404-streaming-id")).error.scope, "model", "feature words inside a model id do not hide a missing model");
  assert.equal((await call("fake-400-unknown-model")).error.scope, "model");
  assert.equal((await call("fake-400-dotted-missing")).error.scope, "model", "dotted model ids");
  assert.equal((await call("fake-400-unknown-option")).error.scope, "request", "unknown option is not a missing model");
  assert.equal((await call("fake-400-not-available")).error.scope, "model");
  assert.equal((await call("fake-400-model-unknown")).error.scope, "model");
  assert.equal((await call("fake-400-id-unknown-param")).error.scope, "request", "an unknown option after a model id is a request error");
  assert.equal((await call("fake-unsupported-format")).error.scope, "request");
  const crlf = await call("fake-crlf-stream", { stream: true });
  assert.equal(crlf.status, "completed");
  assert.equal(crlf.content, "hi");
  const huge = await call("fake-huge");
  assert.match(huge.error.message, /payload bound/);
  const unsupported = await call("fake-unsupported-format", { responseFormat: { type: "json_object" } });
  assert.equal(unsupported.error.class, "capability");
  assert.equal(unsupported.error.scope, "request", "an unsupported option does not mark the model incapable");

  // Secrets never reach records, even when the provider echoes them.
  const echoed = await call("fake-echo-auth");
  assert.ok(!JSON.stringify(echoed).includes(SECRET));
  assert.match(echoed.error.message, /\[REDACTED\]/);

  // Policy denial happens before sending and is never a fallback trigger.
  const before = server.requests.length;
  const denied = await call("denied-model");
  assert.equal(denied.status, "denied");
  assert.equal(denied.error.class, "policy");
  assert.equal(denied.error.fallbackEligible, false);
  assert.equal(denied.effect.requestSent, false);
  assert.equal(server.requests.length, before);

  // Streaming: complete, interrupted and malformed streams.
  const streamed = await call("fake-stream-ok", { stream: true });
  assert.equal(streamed.status, "completed");
  assert.equal(streamed.content, "hello");
  assert.equal(streamed.observedModel, "kimi-k3");
  assert.equal(streamed.usage.totalTokens, 7);
  assert.equal(server.requests.at(-1).body.stream_options.include_usage, true);
  const cut = await call("fake-stream-cut", { stream: true });
  assert.equal(cut.status, "uncertain");
  assert.equal(cut.error.class, "interrupted");
  assert.equal(cut.effect.responseComplete, false);
  const brokenStream = await call("fake-stream-malformed", { stream: true });
  assert.equal(brokenStream.error.class, "malformed");

  // Timeout after send: completion and cost are uncertain, not failed-and-free.
  const timedOut = await call("fake-hang");
  assert.equal(timedOut.status, "uncertain");
  assert.equal(timedOut.effect.requestSent, true);
  assert.equal(timedOut.effect.costKnown, false);

  // A fetch rejection can expose a safe OS/network code for diagnosis, but remains
  // uncertain because the request may have reached the provider before the error.
  const RAW_SECRET = "credential-with-an-unusual-format";
  const networkFailure = createDoTransport({
    baseUrl: server.baseUrl,
    credential: () => RAW_SECRET,
    allowedHosts: ["127.0.0.1"],
    allowLoopbackHttp: true,
    fetchImpl: async () => {
      throw Object.assign(new TypeError(`fetch failed ${RAW_SECRET}`), {
        cause: Object.assign(new Error(`sensitive detail ${RAW_SECRET}`), { code: "ECONNRESET" }),
      });
    },
    authorize: () => ({ ok: true }),
  });
  const networkResult = await networkFailure.chat({ model: "fake-network-failure", messages: [{ role: "user", content: "hi" }] });
  assert.equal(networkResult.status, "uncertain");
  assert.equal(networkResult.effect.requestSent, true);
  assert.match(networkResult.error.message, /ECONNRESET/);
  assert.ok(!JSON.stringify(networkResult).includes(RAW_SECRET));

  const untrustedNetworkCode = createDoTransport({
    baseUrl: server.baseUrl,
    credential: () => RAW_SECRET,
    allowedHosts: ["127.0.0.1"],
    allowLoopbackHttp: true,
    fetchImpl: async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("sensitive detail"), { code: "OWNER_SECRET_TOKEN_1234" }),
      });
    },
    authorize: () => ({ ok: true }),
  });
  const untrustedCodeResult = await untrustedNetworkCode.chat({ model: "fake-untrusted-network-code", messages: [{ role: "user", content: "hi" }] });
  assert.equal(untrustedCodeResult.status, "uncertain");
  assert.ok(!untrustedCodeResult.error.message.includes("OWNER_SECRET_TOKEN_1234"));

  // Cancellation before send sends nothing; cancellation in flight is recorded.
  const preAborted = new AbortController();
  preAborted.abort();
  const countBefore = server.requests.length;
  const notSent = await call("fake-ok", {}, { signal: preAborted.signal });
  assert.equal(notSent.status, "cancelled");
  assert.equal(notSent.effect.requestSent, false);
  assert.equal(server.requests.length, countBefore);
  const inFlight = new AbortController();
  setTimeout(() => inFlight.abort(), 50);
  const cancelled = await call("fake-hang", {}, { signal: inFlight.signal });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.effect.requestSent, true, "provider may still have done work");

  // Payload bounds.
  const hugeRequest = await call("fake-ok", { messages: [{ role: "user", content: "x".repeat(1_100_000) }] });
  assert.match(hugeRequest.error.message, /payload bound/);

  // Catalog discovery performs no inference and grants no use authority.
  const chatCalls = server.requests.filter((request) => request.path === "/v1/chat/completions").length;
  const listing = await transport.listModels();
  assert.equal(server.requests.filter((request) => request.path === "/v1/chat/completions").length, chatCalls);
  const catalog = catalogFromListing(listing, { observedAt: "2026-09-26T00:00:00Z" });
  const byId = Object.fromEntries(catalog.map((entry) => [entry.modelId, entry]));
  assert.equal(byId["glm-5.3"].family, "zai-glm");
  assert.equal(byId["gpt-oss-120b"].family, "openai", "open-weight OpenAI models are still the OpenAI family");
  assert.equal(byId["mystery-coder-9"].family, UNKNOWN_FAMILY);
  for (const entry of catalog) {
    assert.equal(entry.publishedWeights.verified, false);
    assert.equal(entry.creditEligible, null);
    assert.equal(entry.prices, null);
    assert.deepEqual(canInvoke(entry.account).missing, ["credentialed", "available", "qualified", "spendAuthorized"]);
  }
  assert.throws(() => catalogFromListing({}), /no data array/);

  // Per-role qualification: mock stays mock; live lab prequalification needs an envelope.
  const fingerprintInput = { role: "implement", task: "bug-fix", risk: "medium", language: "typescript", modelId: "glm-5.3", runtime: "opencode", prompt: "packet v1", tools: ["read", "edit"] };
  const fingerprint = qualificationFingerprint(fingerprintInput);
  assert.notEqual(fingerprint, qualificationFingerprint({ ...fingerprintInput, role: "review" }));
  assert.notEqual(fingerprint, qualificationFingerprint({ ...fingerprintInput, prompt: "packet v2" }));
  assert.throws(() => qualificationFingerprint({ ...fingerprintInput, runtime: undefined }), /needs runtime/);
  let entry = byId["glm-5.3"];
  assert.throws(() => recordQualification(entry, { fingerprint, level: "qualified-for-lab", evidence: { kind: "mock", ref: "tests/do-transport" } }), /mock evidence/);
  entry = recordQualification(entry, { fingerprint, level: "mock-verified", evidence: { kind: "mock", ref: "tests/do-transport" } });
  assert.equal(qualificationFor(entry, fingerprint), null, "mock-verified is not lab qualification");
  assert.ok(qualificationFor(entry, fingerprint, { minimumLevel: "mock-verified" }));
  assert.throws(() => recordQualification(entry, { fingerprint, level: "qualified-for-lab", evidence: { kind: "live", ref: "run-1" } }), /bounded authorization/);
  assert.throws(
    () => recordQualification(entry, { fingerprint, level: "qualified", evidence: { kind: "live", ref: "run-1" }, authorization: { envelopeId: "env-1", maxCalls: 20, maxCredits: 5 } }),
    /formal campaign/,
  );
  entry = recordQualification(entry, { fingerprint, level: "qualified-for-lab", evidence: { kind: "live", ref: "run-1" }, authorization: { envelopeId: "env-1", maxCalls: 20, maxCredits: 5 } });
  assert.equal(qualificationFor(entry, fingerprint).level, "qualified-for-lab");
  assert.throws(() => recordQualification(entry, { fingerprint, level: "qualified", evidence: { kind: "unknown", ref: "x" } }), /known evidence kind/);
  assert.throws(() => recordQualification(entry, { fingerprint, level: "qualified", evidence: { kind: "campaign", ref: "c" } }), /campaign id/);
  assert.throws(() => recordQualification(entry, { fingerprint, level: "qualified-for-lab", evidence: { kind: "campaign", ref: "c", campaignId: "L03-1" }, authorization: { envelopeId: "e", maxCalls: 1, maxCredits: 1 } }), /broad qualification only/);
  const campaign = recordQualification(entry, { fingerprint, level: "qualified", evidence: { kind: "campaign", ref: "L03 report", campaignId: "L03-1" }, authorization: { envelopeId: "env-2", maxCalls: 200, maxCredits: 50 } });
  assert.equal(qualificationFor(campaign, fingerprint, { minimumLevel: "qualified" }).evidence.campaignId, "L03-1");
  assert.deepEqual([...EVIDENCE_KINDS], ["mock", "live", "campaign"]);
  assert.equal(qualificationFor(entry, qualificationFingerprint({ ...fingerprintInput, role: "review" })), null);
  assert.deepEqual([...QUALIFICATION_LEVELS], ["mock-verified", "qualified-for-lab", "qualified"]);
  assert.equal(canInvoke(accessRecord({})).ok, false);
} finally {
  await server.close();
}

console.log("do transport fixtures passed");
