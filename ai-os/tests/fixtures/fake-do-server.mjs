// Local fake of the DO OpenAI-compatible inference API for deterministic tests.
// It never proxies anywhere. Scenarios are keyed by the requested model id.
import http from "node:http";

const completion = (model, content, { finish = "stop", usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }, toolCalls } = {}) => ({
  id: "chatcmpl-fake",
  object: "chat.completion",
  model,
  choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) } }],
  ...(usage ? { usage } : {}),
});

const sse = (chunks, { done = true } = {}) => ({
  sse: [...chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`), ...(done ? ["data: [DONE]\n\n"] : [])],
});

const delta = (model, content, finish = null) => ({ model, choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish }] });

export const DEFAULT_SCENARIOS = {
  "fake-ok": () => ({ json: completion("glm-5.3", "hello") }),
  "fake-no-usage": () => ({ json: completion("glm-5.3", "hi", { usage: null }) }),
  "fake-length": () => ({ json: completion("glm-5.3", "partial", { finish: "length" }) }),
  "fake-tools": () => ({
    json: completion("deepseek-v4.1-flash", null, {
      finish: "tool_calls",
      toolCalls: [{ id: "call-1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
    }),
  }),
  "fake-malformed": () => ({ raw: "{not json" }),
  "fake-no-choice": () => ({ json: { model: "glm-5.3", choices: [] } }),
  "fake-401": () => ({ status: 401, raw: '{"error":"invalid key"}' }),
  "fake-429": () => ({ status: 429, raw: '{"error":"rate limited"}' }),
  "fake-500": () => ({ status: 500, raw: '{"error":"upstream"}' }),
  "fake-404": () => ({ status: 404, raw: '{"error":"model not found"}' }),
  "fake-echo-auth": (body, request) => ({ status: 400, raw: `bad request; you sent ${request.headers.authorization}` }),
  "fake-hang": () => ({ hang: true }),
  "fake-redirect": () => ({ status: 307, headers: { Location: "http://127.0.0.2:9/v1/chat/completions" }, raw: "" }),
  "fake-echo-secret-ok": (body, request) => ({
    json: completion("glm-5.3", `echo ${request.headers.authorization}`, {
      toolCalls: [{ id: "c", type: "function", function: { name: "x", arguments: JSON.stringify({ auth: request.headers.authorization }) } }],
    }),
  }),
  "fake-crlf-stream": () => ({ sse: [`data: ${JSON.stringify(delta("kimi-k3", "hi"))}\r\n\r\n`, `data: ${JSON.stringify(delta("kimi-k3", null, "stop"))}\r\n\r\n`, "data: [DONE]\r\n\r\n"] }),
  "fake-crlf-split": () => ({ sse: [`data: ${JSON.stringify(delta("kimi-k3", "hi"))}\r`, `\n\r\ndata: ${JSON.stringify(delta("kimi-k3", null, "stop"))}\r\n\r`, "\ndata: [DONE]\r\n\r\n"] }),
  "fake-no-streaming": () => ({ status: 400, raw: '{"error":"model does not support streaming"}' }),
  "fake-404-streaming-id": () => ({ status: 404, raw: '{"error":"model foo-streaming not found"}' }),
  "fake-400-unknown-model": () => ({ status: 400, raw: '{"error":"model reasoning-x does not exist"}' }),
  "fake-400-dotted-missing": () => ({ status: 400, raw: '{"error":"model glm-5.3 does not exist"}' }),
  "fake-400-unknown-option": () => ({ status: 400, raw: '{"model":"kimi-k3","error":"model does not support unknown parameter stream_options"}' }),
  "fake-400-not-available": () => ({ status: 400, raw: '{"error":"model kimi-k3 not available"}' }),
  "fake-400-model-unknown": () => ({ status: 400, raw: '{"error":"model kimi-k3 unknown"}' }),
  "fake-400-id-unknown-param": () => ({ status: 400, raw: '{"error":"model kimi-k3 unknown parameter stream_options"}' }),
  "fake-404-upstream": () => ({ status: 404, raw: '{"error":"upstream model not found"}' }),
  "fake-huge": () => ({ raw: JSON.stringify(completion("glm-5.3", "x".repeat(200_000))) }),
  "fake-unsupported-format": () => ({ status: 400, raw: '{"error":"response_format json_schema is not supported for this model"}' }),
  "fake-stream-ok": () =>
    sse([delta("kimi-k3", "hel"), delta("kimi-k3", "lo"), delta("kimi-k3", null, "stop"), { model: "kimi-k3", choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }]),
  "fake-stream-cut": () => ({ ...sse([delta("kimi-k3", "hel")], { done: false }), cut: true }),
  "fake-stream-malformed": () => sse([delta("kimi-k3", "hel"), "{broken"]),
};

export async function startFakeDoServer({ scenarios = {}, models = ["glm-5.3", "deepseek-v4.1-flash", "kimi-k3", "gpt-oss-120b", "mystery-coder-9"] } = {}) {
  const table = { ...DEFAULT_SCENARIOS, ...scenarios };
  const requests = [];
  const hanging = new Set();
  const server = http.createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ method: request.method, path: request.url, hasAuth: Boolean(request.headers.authorization), body });
      if (request.method === "GET" && request.url === "/v1/models") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: models.map((id) => ({ id, object: "model", owned_by: "digitalocean" })) }));
        return;
      }
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      const scenario = table[body.model];
      if (!scenario) {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end('{"error":"model not found"}');
        return;
      }
      const result = scenario(body, request, requests);
      if (result.hang) {
        hanging.add(response);
        return;
      }
      if (result.sse) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const event of result.sse) response.write(event);
        if (result.cut) setTimeout(() => response.destroy(), 30);
        else response.end();
        return;
      }
      response.writeHead(result.status ?? 200, { "Content-Type": "application/json", ...(result.headers ?? {}) });
      response.end(result.raw ?? JSON.stringify(result.json));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    async close() {
      for (const response of hanging) response.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
