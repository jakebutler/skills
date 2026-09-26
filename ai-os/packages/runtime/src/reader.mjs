import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Grounded reading. Exact lookups stay deterministic; semantic reading goes to the
// DO transport, and every returned quote is checked mechanically against the
// snapshot bytes. Mechanical checks prove the quote exists at the cited range, not
// that the claim is semantically entailed by it.

export const READER_PROMPT_VERSION = "reader-v1";
export const READER_SCHEMA_VERSION = "reading-findings-v1";
export const READ_STATUSES = Object.freeze([
  "results", // complete run with findings
  "no-results", // complete run, nothing found: a true negative for the searched scope
  "partial", // ran, but some scope was omitted or unverifiable
  "truncated", // model output hit its limit
  "not-run", // nothing was read (transport failure with no fallback, invalid input)
  "denied", // policy refused; fatal, no fallback
]);

export const DEFAULT_EXCLUDES = [
  /(^|\/)\.env(\.|$)/,
  /(^|\/)\.git(\/|$)/,
  /(^|\/)node_modules(\/|$)/,
  /\.(?:pem|key|p12)$/,
  /(^|\/)evaluator-only(\/|$)/,
];

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
// Callers may pass /g or /y regexes. Drop the lastIndex state so every test starts
// fresh, but keep sticky semantics by anchoring at the start of the input.
const stateless = (pattern) =>
  new RegExp(pattern.flags.includes("y") ? `^(?:${pattern.source})` : pattern.source, pattern.flags.replace(/[gy]/g, ""));

function validFindingsPayload(parsed) {
  if (!parsed || typeof parsed !== "object") return false;
  if (typeof parsed.complete !== "boolean" || typeof parsed.uncertainty !== "string") return false;
  if (!Array.isArray(parsed.notFound) || !parsed.notFound.every((item) => typeof item === "string")) return false;
  return (
    Array.isArray(parsed.findings) &&
    parsed.findings.every(
      (finding) =>
        finding &&
        typeof finding.claim === "string" &&
        finding.claim.trim() &&
        typeof finding.path === "string" &&
        Number.isInteger(finding.startLine) &&
        Number.isInteger(finding.endLine) &&
        typeof finding.quote === "string",
    )
  );
}

export const READING_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["findings", "complete", "notFound", "uncertainty"],
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["claim", "path", "startLine", "endLine", "quote"],
        properties: {
          claim: { type: "string" },
          path: { type: "string" },
          startLine: { type: "integer" },
          endLine: { type: "integer" },
          quote: { type: "string" },
        },
      },
    },
    complete: { type: "boolean" },
    notFound: { type: "array", items: { type: "string" } },
    uncertainty: { type: "string" },
  },
});

// Resolve and check scope before anything is read or dispatched.
export function resolveScope(repoRoot, scope, { excludes = DEFAULT_EXCLUDES } = {}) {
  const root = fs.realpathSync(repoRoot);
  const resolved = [];
  const errors = [];
  for (const item of scope ?? []) {
    const relative = String(item.path ?? "");
    if (!relative || path.isAbsolute(relative)) {
      errors.push(`${relative || "(empty)"}: scope paths must be repository-relative`);
      continue;
    }
    const absolute = path.resolve(root, relative);
    let real;
    try {
      real = fs.realpathSync(absolute);
    } catch {
      errors.push(`${relative}: does not exist in the snapshot`);
      continue;
    }
    if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
      errors.push(`${relative}: escapes the repository boundary`);
      continue;
    }
    const normalized = path.relative(root, real).split(path.sep).join("/");
    if (excludes.some((pattern) => stateless(pattern).test(normalized))) {
      errors.push(`${relative}: excluded input`);
      continue;
    }
    if (!fs.statSync(real).isFile()) {
      errors.push(`${relative}: scope entries must be files`);
      continue;
    }
    const bytes = fs.readFileSync(real);
    const lines = bytes.toString("utf8").split("\n");
    const startLine = item.startLine ?? 1;
    const endLine = item.endLine ?? lines.length;
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine || endLine > lines.length) {
      errors.push(`${relative}: invalid range ${startLine}-${endLine} (file has ${lines.length} lines)`);
      continue;
    }
    resolved.push({ path: normalized, startLine, endLine, fileHash: sha256(bytes), bytes, lines });
  }
  return { resolved, errors };
}

function rangeText(entry, startLine = entry.startLine, endLine = entry.endLine) {
  return entry.lines.slice(startLine - 1, endLine).join("\n");
}

// Deterministic search: no model involved.
export function exactSearch(resolved, pattern, { maxMatches = 200 } = {}) {
  const matcher = pattern instanceof RegExp ? stateless(pattern) : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const matches = [];
  let truncated = false;
  for (const entry of resolved) {
    for (let line = entry.startLine; line <= entry.endLine; line += 1) {
      if (matcher.test(entry.lines[line - 1])) {
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
        matches.push({ path: entry.path, line, text: entry.lines[line - 1], fileHash: entry.fileHash });
      }
    }
  }
  return {
    kind: "exact",
    status: truncated ? "truncated" : matches.length ? "results" : "no-results",
    matches,
    searched: resolved.map(({ path: file, startLine, endLine, fileHash }) => ({ path: file, startLine, endLine, fileHash })),
  };
}

// Mechanical grounding of one finding against the snapshot the model was shown.
export function validateFinding(finding, resolved) {
  const { startLine, endLine } = finding;
  const samePath = resolved.filter((candidate) => candidate.path === finding.path);
  if (!samePath.length) return { ...finding, verified: false, problem: "path-not-in-scope" };
  // Several ranges of one file may be in scope; use the one containing the citation.
  const entry = samePath.find((candidate) => startLine >= candidate.startLine && endLine <= candidate.endLine) ?? samePath[0];
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < entry.startLine || endLine > entry.endLine || endLine < startLine) {
    return { ...finding, verified: false, problem: "invalid-range" };
  }
  const quote = String(finding.quote ?? "").trim();
  if (!quote || !rangeText(entry, startLine, endLine).includes(quote)) {
    return { ...finding, verified: false, problem: "quote-not-at-range" };
  }
  return { ...finding, verified: true, fileHash: entry.fileHash, quoteHash: sha256(quote) };
}

// Re-check evidence later (for example by a reviewer) without the transcript.
export function verifyEvidence(repoRoot, finding) {
  const { resolved, errors } = resolveScope(repoRoot, [{ path: finding.path }]);
  if (errors.length) return { ok: false, problem: errors[0] };
  if (resolved[0].fileHash !== finding.fileHash) return { ok: false, problem: "stale-source" };
  const check = validateFinding(finding, [{ ...resolved[0] }]);
  return check.verified ? { ok: true } : { ok: false, problem: check.problem };
}

function buildPrompt(question, included) {
  const sources = included
    .map((entry) => {
      const numbered = entry.lines
        .slice(entry.startLine - 1, entry.endLine)
        .map((text, index) => `${entry.startLine + index}: ${text}`)
        .join("\n");
      return `<file path="${entry.path}" lines="${entry.startLine}-${entry.endLine}">\n${numbered}\n</file>`;
    })
    .join("\n");
  return [
    {
      role: "system",
      content:
        "You answer questions about source code using only the provided files. Every finding must cite a path, an inclusive line range and a verbatim quote from those lines (without the line-number prefixes). If the answer is absent, return no findings and set complete=true only if you examined all provided lines. Reply with JSON matching the schema.",
    },
    { role: "user", content: `Question: ${question}\n\n${sources}` },
  ];
}

export function summaryCacheKey({ project, trial, question, resolved, model, promptVersion = READER_PROMPT_VERSION, schemaVersion = READER_SCHEMA_VERSION }) {
  return sha256(
    JSON.stringify({
      project,
      trial,
      question,
      scope: resolved.map(({ path: file, startLine, endLine, fileHash }) => [file, startLine, endLine, fileHash]),
      model,
      promptVersion,
      schemaVersion,
    }),
  );
}

// `excludes` adds project-specific private inputs to the default exclusions.
export function createReader({ repoRoot, project, trial = null, transport, model, authorize, cache = new Map(), maxInputChars = 60_000, excludes = [], now = () => Date.now() }) {
  if (!project) throw new Error("reader needs a project scope");
  if (typeof authorize !== "function") throw new Error("reader needs an authorize(request) gate");

  async function read({ question, scope, pattern = null, purpose = "participant", outputBudgetTokens = 2_000, signal }) {
    const started = now();
    const metrics = { llmRequests: 0, cacheHit: false, totalTokens: null, latencyMs: null, retries: 0 };
    const finish = (packet) => ({ ...packet, metrics: { ...metrics, latencyMs: now() - started } });
    const { resolved, errors } = resolveScope(repoRoot, scope, { excludes: [...DEFAULT_EXCLUDES, ...excludes] });
    if (errors.length) return finish({ status: "not-run", errors, findings: [], searched: [] });
    const decision = await authorize({ project, trial, purpose, scope: resolved.map((entry) => entry.path) });
    if (!decision?.ok) return finish({ status: "denied", errors: decision?.reasons ?? ["denied"], findings: [], searched: [] });

    if (pattern !== null) return finish({ ...exactSearch(resolved, pattern) });

    const key = summaryCacheKey({ project, trial, question, resolved, model });
    const hit = cache.get(key);
    // Re-check scope and dependencies on every hit, not only on fresh retrieval.
    if (hit && hit.project === project && hit.trial === trial && hit.dependencies.every((dep) => resolved.some((entry) => entry.path === dep.path && entry.fileHash === dep.fileHash))) {
      metrics.cacheHit = true;
      return finish({ ...hit.packet, fromCache: true });
    }

    // Keep whole ranges within the input budget; the rest is an explicit omission.
    const included = [];
    const omitted = [];
    let used = 0;
    for (const entry of resolved) {
      const size = rangeText(entry).length;
      if (used + size <= maxInputChars) {
        included.push(entry);
        used += size;
      } else {
        omitted.push({ path: entry.path, startLine: entry.startLine, endLine: entry.endLine, reason: "input-budget" });
      }
    }
    const searched = included.map(({ path: file, startLine, endLine, fileHash }) => ({ path: file, startLine, endLine, fileHash }));
    if (!included.length) return finish({ status: "not-run", errors: ["scope exceeds the input budget; split it"], findings: [], searched, omitted });

    metrics.llmRequests += 1;
    const response = await transport.chat(
      {
        model,
        messages: buildPrompt(question, included),
        responseFormat: { type: "json_schema", json_schema: { name: "reading_findings", schema: READING_SCHEMA, strict: true } },
        maxCompletionTokens: outputBudgetTokens,
        requestId: `read-${key.slice(0, 12)}`,
      },
      { signal },
    );
    metrics.totalTokens = response.usage?.totalTokens ?? null;
    const base = { observedModel: response.observedModel, searched, omitted };

    if (response.status === "denied") return finish({ ...base, status: "denied", errors: [response.error.message], findings: [] });
    if (response.status !== "completed" && response.status !== "truncated") {
      // Transport trouble: fall back to bounded direct evidence, never to another model.
      return finish({
        ...base,
        status: "partial",
        fallback: "direct-read",
        errors: [response.error?.message ?? response.status],
        findings: [],
        rawRanges: included.map((entry) => ({ path: entry.path, startLine: entry.startLine, endLine: entry.endLine, fileHash: entry.fileHash, text: rangeText(entry) })),
      });
    }
    let parsed;
    try {
      parsed = JSON.parse(response.content ?? "");
    } catch {
      return finish({ ...base, status: response.status === "truncated" ? "truncated" : "partial", errors: ["model output was not valid findings JSON"], findings: [] });
    }
    if (!validFindingsPayload(parsed)) {
      // Never turn a malformed payload into a true negative.
      return finish({ ...base, status: response.status === "truncated" ? "truncated" : "partial", errors: ["model output did not match the findings schema"], findings: [] });
    }
    const findings = parsed.findings.map((finding) => validateFinding(finding, included));
    const unverified = findings.filter((finding) => !finding.verified);
    let status;
    if (response.status === "truncated") status = "truncated";
    else if (omitted.length || unverified.length || parsed.complete !== true) status = "partial";
    else status = findings.length ? "results" : "no-results";
    const packet = {
      ...base,
      status,
      findings,
      notFound: Array.isArray(parsed.notFound) ? parsed.notFound : [],
      uncertainty: typeof parsed.uncertainty === "string" ? parsed.uncertainty : null,
      requestedExpansion: omitted,
    };
    if (status === "results" || status === "no-results") {
      cache.set(key, { project, trial, packet, dependencies: searched.map(({ path: file, fileHash }) => ({ path: file, fileHash })) });
    }
    return finish(packet);
  }

  return { read };
}
