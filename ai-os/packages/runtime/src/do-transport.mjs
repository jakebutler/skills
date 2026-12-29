// DigitalOcean serverless inference transport (OpenAI-compatible chat completions).
// Docs checked 2026-09-26: POST https://inference.do-ai.run/v1/chat/completions,
// `Authorization: Bearer <model access key>`, GET /v1/models, no server sessions.
// The credential stays with the trusted host: callers pass a getter, and no record
// produced here ever contains it.

export const DO_INFERENCE_BASE_URL = "https://inference.do-ai.run/v1";
export const DO_ALLOWED_HOSTS = Object.freeze(["inference.do-ai.run"]);

export const FAILURE_CLASSES = Object.freeze([
  "policy", // denied locally before sending; never a fallback trigger
  "auth", // 401/403
  "quota", // 402/429
  "capability", // model or feature unsupported (4xx naming the request)
  "transport", // network error, 5xx, timeout before any response
  "malformed", // unparseable or structurally invalid response
  "interrupted", // stream ended before a terminal event
]);

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function validateEndpoint(baseUrl, { allowedHosts = DO_ALLOWED_HOSTS, allowLoopbackHttp = false } = {}) {
  const url = new URL(baseUrl);
  const loopback = LOOPBACK.has(url.hostname);
  if (url.protocol !== "https:" && !(allowLoopbackHttp && loopback && url.protocol === "http:")) {
    throw new Error(`refusing non-https inference endpoint ${url.origin}`);
  }
  if (!allowedHosts.includes(url.hostname)) throw new Error(`endpoint host ${url.hostname} is outside the allowed outbound scope`);
  if (url.username || url.password) throw new Error("credentials must not be embedded in the endpoint URL");
  return url;
}

const SECRET_KEYS = /^(?:authorization|api[-_]?key|token|access[-_]?key|secret|password)$/i;
const SECRET_VALUES = /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{8,}|dop_v1_[A-Za-z0-9]{16,}|do[a-z]?_v1_[A-Za-z0-9]{16,})/g;
const SAFE_NETWORK_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EAI_AGAIN",
  "EADDRNOTAVAIL",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_ABORTED",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export function redact(value, secrets = []) {
  if (typeof value === "string") {
    let result = value.replace(SECRET_VALUES, "[REDACTED]");
    for (const secret of secrets) if (secret && secret.length >= 4) result = result.split(secret).join("[REDACTED]");
    return result;
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, SECRET_KEYS.test(key) ? "[REDACTED]" : redact(item, secrets)]),
    );
  }
  return value;
}

function normalizeUsage(usage) {
  // Unknown stays null; never invent zero.
  const number = (value) => (Number.isFinite(value) ? value : null);
  return {
    promptTokens: number(usage?.prompt_tokens),
    completionTokens: number(usage?.completion_tokens),
    totalTokens: number(usage?.total_tokens),
    cachedTokens: number(usage?.prompt_tokens_details?.cached_tokens),
    reasoningTokens: number(usage?.completion_tokens_details?.reasoning_tokens),
  };
}

const FEATURE_TERMS =
  /\b(?:response_format|json_schema|json mode|structured[_ ]outputs?|tools?|tool_calls?|tool[_ ]calling|tool_choice|function[_ ]calling|stream(?:ing)?|stream_options|max_completion_tokens|reasoning(?:_effort)?|parameters?|fields?|arguments?)\b/i;
const UNSUPPORTED = /\b(?:unsupported|not supported|does not support|doesn't support|invalid|unrecognized|unknown (?:parameter|field|argument))\b/i;
// A model id (letters, digits, . _ : / -) directly followed by a not-found phrase,
// or an explicit "model not found"/"unknown model" diagnostic. Option errors that
// merely mention "unknown parameter" elsewhere do not match.
const MISSING_MODEL =
  /\bmodel(?:\s+['"`]?[\w.:/-]+['"`]?)?\s+(?:not found|does not exist|(?:is )?not available|(?:is )?unavailable|(?:is )?unknown(?!\s+(?:parameter|field|argument|option)))\b|\b(?:unknown|invalid|unsupported) model\b|\bmodel_not_found\b/i;

function classifyHttp(status, body) {
  if (status === 401 || status === 403) return { class: "auth", scope: "account", retryable: false };
  if (status === 402 || status === 429) return { class: "quota", scope: "account", retryable: status === 429 };
  if (status >= 500) return { class: "transport", scope: "endpoint", retryable: true };
  // Explicit missing-model signals win: model ids may themselves contain feature words.
  if (status === 404 || MISSING_MODEL.test(body)) return { class: "capability", scope: "model", retryable: false };
  // A feature term only matters inside an unsupported/invalid-option diagnostic.
  if (UNSUPPORTED.test(body) && FEATURE_TERMS.test(body)) return { class: "capability", scope: "request", retryable: false };
  return { class: "capability", scope: "request", retryable: false };
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

// Read a body incrementally and stop at the bound instead of buffering everything.
async function readBounded(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", overflow: false };
  const chunks = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return { text: null, overflow: true };
    }
    chunks.push(chunk.value);
  }
  return { text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"), overflow: false };
}

function finishStatus(finishReason) {
  if (finishReason === "stop" || finishReason === "tool_calls") return "completed";
  if (finishReason === "length" || finishReason === "content_filter") return "truncated";
  return "uncertain";
}

function baseRecord(request) {
  return {
    requestId: request.requestId ?? null,
    requestedModel: request.model,
    observedModel: null,
    status: "failed",
    finishReason: null,
    content: null,
    toolCalls: [],
    usage: normalizeUsage(null),
    error: null,
    // Whether the provider may have done (and billed) work: drives reconciliation.
    // Token usage is not billed cost; cost stays unknown without grounded pricing.
    effect: { requestSent: false, responseComplete: false, usageKnown: false, costKnown: false },
  };
}

function fail(record, failure, message) {
  record.status = failure.class === "interrupted" ? "uncertain" : "failed";
  record.error = { ...failure, message };
  return record;
}

function safeNetworkCode(error) {
  const code = error?.cause?.code;
  return typeof code === "string" && SAFE_NETWORK_CODES.has(code) ? code : null;
}

function sanitizedFetchError(error, secret) {
  const sanitized = new Error(redact(error?.message ?? error, [secret]));
  sanitized.networkCode = safeNetworkCode(error);
  return sanitized;
}

async function readSse(response, record, maxResponseBytes) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let received = 0;
  let done = false;
  const content = [];
  const toolCalls = new Map();
  while (!done) {
    const chunk = await reader.read();
    if (chunk.done) break;
    received += chunk.value.byteLength;
    if (received > maxResponseBytes) {
      await reader.cancel();
      return fail(record, { class: "malformed", scope: "request", retryable: false }, "response exceeded the payload bound");
    }
    // Normalize over the whole buffer so a CRLF split across chunks is still joined.
    buffer = (buffer + decoder.decode(chunk.value, { stream: true })).replace(/\r\n/g, "\n");
    let boundary;
    while ((boundary = buffer.indexOf("\n\n")) !== -1) {
      const event = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      for (const line of event.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") {
          done = true;
          break;
        }
        let parsed;
        try {
          parsed = JSON.parse(data);
        } catch {
          await reader.cancel();
          return fail(record, { class: "malformed", scope: "endpoint", retryable: true }, "unparseable stream chunk");
        }
        record.observedModel = parsed.model ?? record.observedModel;
        if (parsed.usage) record.usage = normalizeUsage(parsed.usage);
        const choice = parsed.choices?.[0];
        if (choice?.delta?.content) content.push(choice.delta.content);
        for (const call of choice?.delta?.tool_calls ?? []) {
          const existing = toolCalls.get(call.index) ?? { id: call.id, name: "", arguments: "" };
          existing.name += call.function?.name ?? "";
          existing.arguments += call.function?.arguments ?? "";
          toolCalls.set(call.index, existing);
        }
        if (choice?.finish_reason) record.finishReason = choice.finish_reason;
      }
    }
  }
  record.content = content.join("");
  record.toolCalls = [...toolCalls.values()];
  if (!done || !record.finishReason) {
    return fail(record, { class: "interrupted", scope: "endpoint", retryable: false }, "stream ended before a terminal event; completion and cost are uncertain");
  }
  record.effect.responseComplete = true;
  record.effect.usageKnown = record.usage.totalTokens !== null;
  record.status = finishStatus(record.finishReason);
  return record;
}

export function createDoTransport({
  baseUrl = DO_INFERENCE_BASE_URL,
  credential,
  fetchImpl = globalThis.fetch,
  allowedHosts = DO_ALLOWED_HOSTS,
  allowLoopbackHttp = false,
  timeoutMs = 120_000,
  maxRequestBytes = 1_000_000,
  maxResponseBytes = 4_000_000,
  authorize,
} = {}) {
  const endpoint = validateEndpoint(baseUrl, { allowedHosts, allowLoopbackHttp });
  if (typeof credential !== "function") throw new Error("credential must be a host-held getter, not a value");
  if (typeof authorize !== "function") throw new Error("authorize(request) policy gate is required");
  const url = (suffix) => `${endpoint.href.replace(/\/$/, "")}${suffix}`;

  async function send(pathSuffix, init, signal) {
    const secret = credential();
    const timeout = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await fetchImpl(url(pathSuffix), {
        ...init,
        headers: { ...(init.headers ?? {}), Authorization: `Bearer ${secret}` },
        // Never follow redirects: the destination must stay inside the allowed scope.
        redirect: "manual",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      // Do not let fetch error messages escape before the host-held credential is
      // available for exact-value redaction. Preserve only an allowlisted code.
      throw sanitizedFetchError(error, secret);
    }
    return { secret, response };
  }

  const redirected = (response) => response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);

  async function chat(inputRequest, { signal } = {}) {
    // Authorize and send one frozen snapshot, so later caller mutation cannot change it.
    const request = deepFreeze(structuredClone(inputRequest));
    const record = baseRecord(request);
    const decision = await authorize(request);
    if (!decision?.ok) {
      record.status = "denied";
      record.error = { class: "policy", scope: "request", retryable: false, fallbackEligible: false, message: (decision?.reasons ?? ["denied"]).join("; ") };
      return record;
    }
    const body = {
      model: request.model,
      messages: request.messages,
      stream: Boolean(request.stream),
      ...(request.stream ? { stream_options: { include_usage: true } } : {}),
      ...(request.tools ? { tools: request.tools } : {}),
      ...(request.responseFormat ? { response_format: request.responseFormat } : {}),
      ...(request.maxCompletionTokens ? { max_completion_tokens: request.maxCompletionTokens } : {}),
    };
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload) > maxRequestBytes) {
      return fail(record, { class: "capability", scope: "request", retryable: false }, "request exceeded the payload bound");
    }
    if (signal?.aborted) {
      record.status = "cancelled";
      return record;
    }
    let secret;
    let response;
    const clean = (result) => redact(result, [secret]);
    try {
      record.effect.requestSent = true;
      ({ secret, response } = await send("/chat/completions", { method: "POST", headers: { "Content-Type": "application/json" }, body: payload }, signal));
    } catch (error) {
      const cancelled = signal?.aborted;
      const networkCode = error?.networkCode ?? safeNetworkCode(error);
      record.status = cancelled ? "cancelled" : "uncertain";
      record.error = {
        class: "transport",
        scope: "endpoint",
        retryable: !cancelled,
        message: redact(`${cancelled ? "cancelled after send" : "no response"}: ${error?.message ?? error}${networkCode ? ` [network code: ${networkCode}]` : ""}`),
      };
      // Sent but unanswered: the provider may have completed and billed the request.
      return record;
    }
    try {
      if (redirected(response)) {
        return clean(fail(record, { class: "transport", scope: "endpoint", retryable: false }, `refused redirect (HTTP ${response.status}) outside the allowed endpoint`));
      }
      if (!response.ok) {
        const { text, overflow } = await readBounded(response, 64_000);
        const body = overflow ? "(error body exceeded bound)" : redact(text, [secret]);
        return clean(fail(record, classifyHttp(response.status, body), `HTTP ${response.status}: ${body.slice(0, 500)}`));
      }
      if (request.stream) return clean(await readSse(response, record, maxResponseBytes));
      const { text, overflow } = await readBounded(response, maxResponseBytes);
      if (overflow) {
        return clean(fail(record, { class: "malformed", scope: "request", retryable: false }, "response exceeded the payload bound"));
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return clean(fail(record, { class: "malformed", scope: "endpoint", retryable: true }, "unparseable response body"));
      }
      const choice = parsed.choices?.[0];
      if (!choice || !choice.message) {
        return clean(fail(record, { class: "malformed", scope: "endpoint", retryable: true }, "response has no choice message"));
      }
      record.observedModel = parsed.model ?? null;
      record.finishReason = choice.finish_reason ?? null;
      record.content = choice.message.content ?? null;
      record.toolCalls = (choice.message.tool_calls ?? []).map((call) => ({
        id: call.id,
        name: call.function?.name ?? "",
        arguments: call.function?.arguments ?? "",
      }));
      record.usage = normalizeUsage(parsed.usage);
      record.effect.responseComplete = true;
      record.effect.usageKnown = record.usage.totalTokens !== null;
      record.status = finishStatus(record.finishReason);
      return clean(record);
    } catch (error) {
      const cancelled = signal?.aborted;
      record.status = cancelled ? "cancelled" : "uncertain";
      record.error = { class: "interrupted", scope: "endpoint", retryable: false, message: String(error?.message ?? error) };
      return clean(record);
    }
  }

  // Catalog discovery: lists models, performs no inference, grants no use authority.
  async function listModels({ signal } = {}) {
    const { secret, response } = await send("/models", { method: "GET" }, signal);
    if (redirected(response)) throw new Error("model listing redirected outside the allowed endpoint");
    const { text: raw, overflow } = await readBounded(response, maxResponseBytes);
    if (overflow) throw new Error("model listing exceeded the payload bound");
    const text = redact(raw, [secret]);
    if (!response.ok) {
      const failure = classifyHttp(response.status, text);
      throw Object.assign(new Error(`model listing failed: HTTP ${response.status}`), { failure });
    }
    return JSON.parse(text);
  }

  return { chat, listModels, endpoint: endpoint.origin };
}
