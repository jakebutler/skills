// Fake Convex HTTP API (POST /api/query, /api/mutation) over the real backend core
// and the in-memory transactional DB. Bearer tokens map to principals. Test double.
import http from "node:http";
import * as core from "../../packages/backend/convex/lib/core.js";
import { createMemoryDb } from "./memory-db.mjs";

export async function startFakeConvex({ tokens, environment = "lab", grants = [] }) {
  const { mutate } = createMemoryDb();
  for (const grant of grants) await mutate((tx) => core.grantScope(tx, { ...grant, now: Date.now() }));
  const handlers = {
    "state:serverInfo": () => core.serverInfo(environment),
    "state:principal": (_tx, principal) => ({ subject: principal?.subject ?? null }),
    "state:createTask": (tx, p, a) => core.createTask(tx, p, { ...a, now: Date.now() }),
    "state:assignTask": (tx, p, a) => core.assignTask(tx, p, { ...a, now: Date.now() }),
    "state:reopenForRepair": (tx, p, a) => core.reopenForRepair(tx, p, { ...a, now: Date.now() }),
    "state:recordReview": (tx, p, a) => core.recordReview(tx, p, { ...a, now: Date.now() }),
    "state:recordArtifact": (tx, p, a) => core.recordArtifact(tx, p, { inline: null, uri: null, ...a, now: Date.now() }),
    "state:reconcileAttempt": (tx, p, a) => core.reconcileAttempt(tx, p, { ...a, now: Date.now() }),
    "state:getTask": (tx, p, a) => core.getTask(tx, p, a.taskId),
    "state:taskEvents": (tx, p, a) => core.taskEvents(tx, p, a.taskId),
    "state:claimTask": (tx, p, a) => core.claimTask(tx, p, { ...a, now: Date.now() }),
    "state:markEntered": (tx, p, a) => core.markEntered(tx, p, { ...a, now: Date.now() }),
    "state:finalizeAttempt": (tx, p, a) => core.finalizeAttempt(tx, p, { ...a, now: Date.now() }),
    "state:captureLesson": (tx, p, a) => core.captureLesson(tx, p, { ...a, now: Date.now() }),
    "state:lessonsFor": (tx, p, a) => core.lessonsFor(tx, p, a),
    "state:exportTask": (tx, p, a) => core.exportTask(tx, p, a.taskId),
    "state:releaseAttempt": (tx, p, a) => core.releaseAttempt(tx, p, { ...a, now: Date.now() }),
  };
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw || "{}");
    const subject = tokens[(request.headers.authorization ?? "").replace(/^Bearer /, "")] ?? null;
    requests.push({ url: request.url, path: body.path, subject });
    const handler = handlers[body.path];
    const reply = (payload) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(payload));
    };
    if (!handler) return reply({ status: "error", errorMessage: `no function ${body.path}`, logLines: [] });
    try {
      const value = await mutate((tx) => handler(tx, subject ? { subject } : null, body.args ?? {}));
      reply({ status: "success", value, logLines: [] });
    } catch (error) {
      reply({ status: "error", errorMessage: error.message, errorData: error.code ? { code: error.code, message: error.message } : undefined, logLines: [] });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}
