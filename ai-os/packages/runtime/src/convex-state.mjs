import { checkCompatibility } from "./protocol.mjs";
import { OUTBOX_OPERATION_ROLES } from "./continuity-operations.mjs";

// Shared-state client for the dedicated AI OS Convex service over Convex's HTTP API
// (POST /api/query and /api/mutation with {path, args, format:"json"}; Bearer auth).
// Zero dependencies. The coordinator and the worker use separate principals, so the
// service derives scope and ownership from who is calling, not from arguments.

export class SharedStateError extends Error {
  constructor(code, message, details = null) {
    super(`${code}: ${message}`);
    this.code = code;
    this.details = details;
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function validateConvexUrl(url, { allowedHostSuffixes = [".convex.cloud"], allowLoopbackHttp = false } = {}) {
  const parsed = new URL(url);
  const loopback = LOOPBACK.has(parsed.hostname);
  if (parsed.protocol !== "https:" && !(allowLoopbackHttp && loopback && parsed.protocol === "http:")) {
    throw new SharedStateError("invalid-endpoint", `refusing non-https shared-state endpoint ${parsed.origin}`);
  }
  if (!loopback && !allowedHostSuffixes.some((suffix) => parsed.hostname.endsWith(suffix))) {
    throw new SharedStateError("invalid-endpoint", `host ${parsed.hostname} is not an allowed Convex deployment`);
  }
  return parsed.origin;
}

function createPrincipalClient({ origin, token, fetchImpl, timeoutMs }) {
  if (typeof token !== "function") throw new SharedStateError("invalid-config", "token must be a host-held getter");
  async function call(kind, path, args, tokenValue = token()) {
    let response;
    try {
      response = await fetchImpl(`${origin}/api/${kind}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenValue}` },
        body: JSON.stringify({ path, args, format: "json" }),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // A mutation whose response was lost may or may not have committed.
      throw new SharedStateError(kind === "mutation" ? "outcome-unknown" : "unavailable", `${path}: ${error.message}`);
    }
    if (response.status >= 300 && response.status < 400) throw new SharedStateError("invalid-endpoint", "shared-state endpoint redirected");
    let body;
    try {
      body = await response.json();
    } catch {
      throw new SharedStateError(kind === "mutation" ? "outcome-unknown" : "unavailable", `${path}: HTTP ${response.status} without a JSON body`);
    }
    if (body.status === "success") return body.value;
    const data = body.errorData ?? null;
    throw new SharedStateError(data?.code ?? "server-error", data?.message ?? body.errorMessage ?? `HTTP ${response.status}`, data);
  }
  const bind = () => {
    const tokenValue = token();
    return {
      query: (path, args = {}) => call("query", path, args, tokenValue),
      mutation: (path, args = {}) => call("mutation", path, args, tokenValue),
    };
  };
  return {
    query: (path, args = {}) => call("query", path, args),
    mutation: (path, args = {}) => call("mutation", path, args),
    bind,
  };
}

// expectedEnvironment guards against pointing a lab run at another deployment.
export async function createConvexStateAdapter({
  url,
  coordinatorToken,
  workerToken,
  expectedEnvironment,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20_000,
  allowedHostSuffixes,
  allowLoopbackHttp = false,
  // Optional expected subjects are an integrity check only. Replay attribution is
  // derived from the authenticated token through state:principal below, never from
  // a host-declared subject.
  subjects = {},
}) {
  if (!expectedEnvironment) throw new SharedStateError("invalid-config", "expectedEnvironment is required");
  const origin = validateConvexUrl(url, { allowedHostSuffixes, allowLoopbackHttp });
  const coordinator = createPrincipalClient({ origin, token: coordinatorToken, fetchImpl, timeoutMs });
  const worker = createPrincipalClient({ origin, token: workerToken, fetchImpl, timeoutMs });
  const info = await coordinator.query("state:serverInfo");
  const compatibility = checkCompatibility(info);
  if (!compatibility.ok) throw new SharedStateError(compatibility.code, compatibility.action);
  if (info.environment !== expectedEnvironment) {
    throw new SharedStateError("wrong-environment", `service environment is ${info.environment}, expected ${expectedEnvironment}`);
  }
  const authenticatedSubjects = {
    coordinator: (await coordinator.query("state:principal"))?.subject ?? null,
    worker: (await worker.query("state:principal"))?.subject ?? null,
  };
  for (const role of ["coordinator", "worker"]) {
    if (subjects[role] && authenticatedSubjects[role] !== subjects[role]) {
      throw new SharedStateError("identity-mismatch", `${role} token authenticated as ${authenticatedSubjects[role] ?? "anonymous"}, expected the configured subject`);
    }
  }
  let generation = 0;
  return {
    serverInfo: info,
    createTask: (args) => coordinator.mutation("state:createTask", args),
    assignTask: (args) => coordinator.mutation("state:assignTask", args),
    reopenForRepair: (args) => coordinator.mutation("state:reopenForRepair", args),
    recordReview: (args) => coordinator.mutation("state:recordReview", args),
    recordArtifact: (args) => coordinator.mutation("state:recordArtifact", args),
    reconcileAttempt: (args) => coordinator.mutation("state:reconcileAttempt", args),
    getTask: async (taskId) => {
      const task = await coordinator.query("state:getTask", { taskId });
      generation = task.generation;
      return task;
    },
    events: (taskId) => coordinator.query("state:taskEvents", { taskId }),
    exportTask: (taskId) => coordinator.query("state:exportTask", { taskId }),
    captureLesson: (args) => coordinator.mutation("state:captureLesson", args),
    lessonsFor: (args) => coordinator.query("state:lessonsFor", args),
    claimTask: async (args) => {
      const claim = await worker.mutation("state:claimTask", args);
      if (claim.generation) generation = claim.generation;
      return claim;
    },
    markEntered: (args) => worker.mutation("state:markEntered", args),
    finalizeAttempt: (args) => worker.mutation("state:finalizeAttempt", args),
    releaseAttempt: (args) => worker.mutation("state:releaseAttempt", args),
    principalFor: async (operation) => {
      const role = OUTBOX_OPERATION_ROLES[operation] ?? (["lessonsFor", "recordArtifact", "recordReview", "createTask", "assignTask", "reopenForRepair", "reconcileAttempt", "exportTask"].includes(operation) ? "coordinator" : "worker");
      const client = role === "coordinator" ? coordinator : worker;
      const bound = client.bind();
      const identity = await bound.query("state:principal");
      const subject = identity?.subject ?? null;
      if (subjects[role] && subject !== subjects[role]) {
        throw new SharedStateError("identity-mismatch", `${role} token authenticated as ${subject ?? "anonymous"}, expected the configured subject`);
      }
      if (!subject) return null;
      const queryOperation = operation === "lessonsFor";
      return { subject, role, invoke: (args) => (queryOperation ? bound.query : bound.mutation)(`state:${operation}`, args) };
    },
    // Last generation this client observed from the service (claims and reads).
    currentGeneration: () => generation,
  };
}
