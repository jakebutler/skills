import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { DEFAULT_EXCLUDES, resolveScope } from "./reader.mjs";

// Query-aware context assembly (S08). Deterministic lexical/structural retrieval over
// an authorized source snapshot, scoped lessons and raw artifacts. Mandatory guidance
// and decision-critical spans are pinned; optional chunks get a visibility level.
// When the pinned set does not fit, the result asks for decomposition or expansion;
// evidence is never blind-truncated.

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
export const VISIBILITY_LEVELS = Object.freeze(["hide", "short", "long", "full"]);
const LONG_LINES = 30;
const DECLARATION = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/;
const CALL = /\b([A-Za-z_$][\w$]*)\s*\(/g;
const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "typeof", "await", "new"]);
// Raw evidence can be shared between readers and independent reviewers; persuasive
// summaries and verdicts cannot reach an independent evaluation.
const RAW_ARTIFACT_KINDS = new Set(["source-snapshot", "check-log", "patch", "retrieval"]);
const INDEPENDENT_ROLES = new Set(["review", "evaluate"]);

function stripComments(text) {
  let output = "";
  let block = false;
  let regex = false;
  let regexClass = false;
  let quote = null;
  let escaped = false;
  let canStartRegex = true;
  for (let index = 0; index < text.length; index += 1) {
    const current = text[index];
    const next = text[index + 1];
    if (block) {
      if (current === "*" && next === "/") {
        block = false;
        output += "  ";
        index += 1;
      } else {
        output += current === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (quote) {
      output += current;
      if (escaped) escaped = false;
      else if (current === "\\") escaped = true;
      else if (current === quote) {
        quote = null;
        canStartRegex = false;
      }
      continue;
    }
    if (regex) {
      output += current;
      if (escaped) escaped = false;
      else if (current === "\\") escaped = true;
      else if (regexClass && current === "]") regexClass = false;
      else if (!regexClass && current === "[") regexClass = true;
      else if (!regexClass && current === "/") {
        regex = false;
        canStartRegex = false;
      }
      continue;
    }
    if (current === "\"" || current === "'" || current === "`") {
      quote = current;
      output += current;
      canStartRegex = false;
    } else if (current === "/" && next === "*") {
      block = true;
      output += "  ";
      index += 1;
    } else if (current === "/" && next === "/") {
      output += "  ";
      index += 1;
      while (index + 1 < text.length && text[index + 1] !== "\n") {
        output += " ";
        index += 1;
      }
    } else if (current === "/" && canStartRegex) {
      regex = true;
      output += current;
    } else {
      output += current;
      if (!/\s/.test(current)) {
        // A postfix ++/-- leaves the parser in an expression-ending state;
        // the following slash is division, not a regex literal. Without this
        // small token check, a division immediately before a block comment can
        // cause the comment scanner to treat the comment as regex text.
        let operatorRun = 1;
        while (index - operatorRun >= 0 && text[index - operatorRun] === current) operatorRun += 1;
        // In `counter+++ /regex/`, the first two pluses are postfix ++ and
        // the third is a binary operator that permits a regex literal. Only
        // the even-length postfix pair closes an expression.
        const postfix = (current === "+" || current === "-") && operatorRun === 2;
        canStartRegex = postfix ? false : /[=([{,:;!?&|+\-*%^~<>]/.test(current);
      }
    }
  }
  return output;
}

function importAliases(lines) {
  const aliases = new Map();
  const source = stripComments(lines.join("\n"));
  for (const match of source.matchAll(/(?:^|[\r\n])\s*import\s*\{([^}]+)\}\s*from\s*["'][^"']+["']/gm)) {
    for (const item of match[1].split(",")) {
      const [imported, local] = item.trim().split(/\s+as\s+/i).map((value) => value.trim()).filter(Boolean);
      if (imported && local && !aliases.has(local)) aliases.set(local, imported);
    }
  }
  return aliases;
}

const tokensOf = (text) => [...new Set(String(text).toLowerCase().match(/[a-z0-9_]+/g) ?? [])].filter((word) => word.length >= 3);
export const estimateTokens = (text) => Math.ceil(String(text).length / 4);

// Git's clean blob id for these bytes, to prove the worktree file is the tree's
// file after the repository's attributes/filters have been applied.
function cleanBlobId(repoRoot, repoPath, bytes) {
  try {
    return execFileSync("git", ["hash-object", `--path=${repoPath}`, "--stdin"], { cwd: repoRoot, input: bytes, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function treePrefix(repoRoot) {
  try {
    return execFileSync("git", ["rev-parse", "--show-prefix"], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function treeBlob(repoRoot, tree, filePath, prefix) {
  try {
    return execFileSync("git", ["rev-parse", `${tree}:${prefix}${filePath}`], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function rawLineRange(bytes, startLine, endLine) {
  const starts = [0];
  for (let index = 0; index < bytes.length; index += 1) if (bytes[index] === 0x0a) starts.push(index + 1);
  const start = starts[startLine - 1] ?? bytes.length;
  const end = starts[endLine] ?? bytes.length;
  return bytes.subarray(start, end);
}

// Chunk each file at top-level declarations. Identity binds path, range, content and
// tree; a file whose bytes differ from the named tree is not indexed under that tree.
// Custom excludes add to the defaults (secrets, evaluator-only files); never replace them.
export function indexSnapshot({ repoRoot, tree, scope, excludes = [] }) {
  if (!/^[0-9a-f]{40}$/.test(tree ?? "")) throw new Error("indexSnapshot needs the snapshot's git tree id");
  const { resolved, errors } = resolveScope(repoRoot, scope, { excludes: [...DEFAULT_EXCLUDES, ...excludes] });
  const prefix = treePrefix(repoRoot);
  if (prefix === null) throw new Error("indexSnapshot needs a repository root inside a git worktree");
  const chunks = [];
  for (const file of resolved) {
    const expected = treeBlob(repoRoot, tree, file.path, prefix);
    // Hash the file's original bytes: decoded lines lose non-UTF-8 content.
    // resolveScope captured these exact bytes while checking the range and file
    // hash. Reuse them so a concurrent edit cannot make the hash describe bytes
    // different from the chunks we are about to build.
    const bytes = file.bytes;
    const repoPath = `${prefix}${file.path}`;
    // --path is interpreted relative to the hash-object working directory. Use
    // the scope-relative path so nested repo roots still load the repository's
    // clean-filter attributes, while treeBlob keeps the repository-relative path.
    if (!expected || expected !== cleanBlobId(repoRoot, file.path, bytes)) {
      errors.push(`${file.path}: worktree bytes do not match tree ${tree.slice(0, 12)}`);
      continue;
    }
    const starts = [];
    const aliases = importAliases(file.lines);
    for (let index = file.startLine - 1; index < file.endLine; index += 1) {
      const match = DECLARATION.exec(file.lines[index]);
      if (match && !/^\s/.test(file.lines[index])) starts.push({ line: index + 1, symbol: match[1] });
    }
    if (!starts.length || starts[0].line > file.startLine) starts.unshift({ line: file.startLine, symbol: null });
    starts.forEach((start, position) => {
      const endLine = (starts[position + 1]?.line ?? file.endLine + 1) - 1;
      const text = file.lines.slice(start.line - 1, endLine).join("\n");
      if (!text.trim()) return;
      const references = [...new Set([...text.matchAll(CALL)].map((match) => aliases.get(match[1]) ?? match[1]).filter((name) => !KEYWORDS.has(name) && name !== start.symbol))];
      const rawHash = sha256(rawLineRange(bytes, start.line, endLine));
      const chunkIdentity = sha256(JSON.stringify({ tree, fileHash: file.fileHash, rawHash, path: file.path, startLine: start.line, endLine }));
      chunks.push({ id: `${file.path}#L${start.line}-L${endLine}@${chunkIdentity.slice(0, 12)}`, kind: "source", path: file.path, startLine: start.line, endLine, symbol: start.symbol, text, fileHash: file.fileHash, tree, references });
    });
  }
  return { tree, digest: sha256(JSON.stringify(chunks.map((chunk) => chunk.id))), chunks, errors };
}

function render(chunk, level, queryTokens) {
  const lines = chunk.text.split("\n");
  if (level === "full") return chunk.text;
  if (level === "long") return lines.length <= LONG_LINES ? chunk.text : `${lines.slice(0, LONG_LINES).join("\n")}\n… [${chunk.id}: ${lines.length - LONG_LINES} more lines; request full]`;
  // short: the declaration plus every line that mentions the query, with line numbers.
  const keep = lines.map((line, index) => ({ line, number: chunk.startLine + index })).filter(({ line }, index) => index === 0 || tokensOf(line).some((token) => queryTokens.has(token)));
  return `${keep.map(({ line, number }) => `${number}: ${line}`).join("\n")}\n… [${chunk.id}: short view; request full]`;
}

function score(chunk, queryTokens) {
  const words = tokensOf(chunk.text);
  const hits = words.filter((word) => queryTokens.has(word)).length;
  return hits + (chunk.symbol && queryTokens.has(chunk.symbol.toLowerCase()) ? 3 : 0);
}

// mandatory: rendered instruction fragments [{ id, text }] — always in the stable prefix.
// pinned: symbols (or chunk ids) the decision depends on — always full, with their callers.
// wider: optional index over the rest of the repository, used only to find critical
// callers outside the task scope; they need an explicit expansion grant.
export function assembleContext({
  query,
  index,
  currentTree,
  scopeKey,
  role = "implement",
  mandatory = [],
  pinned = [],
  lessons = [],
  artifacts = [],
  wider = null,
  expansions = [],
  authorize,
  budgetTokens,
  currentFileHashes = null,
}) {
  if (typeof authorize !== "function") throw new Error("assembleContext needs an authorize(item) check");
  if (!Number.isInteger(budgetTokens) || budgetTokens <= 0) throw new Error("budgetTokens must be a positive integer");
  const queryTokens = new Set(tokensOf(query));
  const rejected = [];
  let denied = 0;
  // Authorization first: nothing unauthorized is ranked, rendered or counted by name.
  const allowed = (item) => {
    if (authorize(item)) return true;
    denied += 1;
    return false;
  };
  const fresh = (chunk) => {
    if (chunk.tree !== currentTree) return `snapshot ${chunk.tree.slice(0, 12)} is not the current tree`;
    if (currentFileHashes && currentFileHashes[chunk.path] !== chunk.fileHash) return "file changed since it was indexed";
    return null;
  };
  // A partly indexed scope cannot be reported ready: requested source would be missing.
  const indexErrors = [...(index.errors ?? [])];
  let staleScopedChunks = 0;
  const chunks = index.chunks.filter(allowed).filter((chunk) => {
    const stale = fresh(chunk);
    if (stale) {
      staleScopedChunks += 1;
      rejected.push({ id: chunk.id, reason: stale });
    }
    return !stale;
  });

  const scopedLessons = lessons.filter(allowed).filter((lesson) => {
    const own = lesson.scopeKey === scopeKey;
    const promoted = Boolean(lesson.promotionId) && Boolean(lesson.promotedFrom);
    const reason = lesson.status !== "verified" ? "lesson is not verified" : lesson.current === false ? "lesson is not current" : own || promoted ? null : "lesson belongs to another scope";
    if (reason) rejected.push({ id: `lesson:${lesson.identity}`, reason });
    return !reason;
  });
  const sharedArtifacts = artifacts.filter(allowed).filter((artifact) => {
    const raw = RAW_ARTIFACT_KINDS.has(artifact.kind);
    let reason = INDEPENDENT_ROLES.has(role) && !raw ? `${artifact.kind} would contaminate an independent ${role}` : null;
    // A summary is usable only while every source it cites is present and current.
    if (!reason && artifact.kind === "summary") {
      const known = new Set(chunks.map((chunk) => chunk.id));
      const missing = (artifact.references ?? []).filter((id) => !known.has(id));
      if (!artifact.references?.length || missing.length) reason = `summary cites stale or missing sources: ${missing.join(", ") || "none cited"}`;
    }
    if (reason) rejected.push({ id: `artifact:${artifact.id}`, reason });
    return !reason;
  });

  // Pinned spans and every caller of a pinned symbol are critical.
  const isPinned = (chunk) => pinned.includes(chunk.id) || (chunk.symbol && pinned.includes(chunk.symbol));
  const pinnedChunks = chunks.filter(isPinned);
  const pinnedSymbols = new Set(pinnedChunks.map((chunk) => chunk.symbol).filter(Boolean));
  const missingPins = pinned.filter((pin) => !pinnedChunks.some((chunk) => chunk.id === pin || chunk.symbol === pin));
  const callers = chunks.filter((chunk) => !isPinned(chunk) && chunk.references.some((name) => pinnedSymbols.has(name)));
  const expansionRequests = [];
  const expanded = [];
  let widerStaleChunks = 0;
  let widerIncomplete = false;
  if (wider) {
    widerIncomplete = wider.tree !== currentTree || (wider.errors ?? []).length > 0;
    for (const chunk of wider.chunks.filter(allowed)) {
      const stale = fresh(chunk);
      if (stale) {
        widerStaleChunks += 1;
        continue;
      }
      const covered = chunks.some((scoped) => scoped.path === chunk.path && scoped.fileHash === chunk.fileHash && scoped.startLine <= chunk.startLine && scoped.endLine >= chunk.endLine);
      if (covered || !chunk.references.some((name) => pinnedSymbols.has(name))) continue;
      if (expansions.includes(chunk.path)) expanded.push(chunk);
      else if (!expansionRequests.some((request) => request.path === chunk.path)) expansionRequests.push({ path: chunk.path, symbol: chunk.symbol, reason: `calls pinned ${chunk.references.filter((name) => pinnedSymbols.has(name)).join(", ")}` });
    }
    widerIncomplete ||= widerStaleChunks > 0;
  }
  const critical = [...pinnedChunks, ...callers, ...expanded];

  const stablePrefix = [...mandatory].sort((a, b) => a.id.localeCompare(b.id)).map(({ id, text }) => ({ id, level: "full", text }));
  const items = [];
  let used = stablePrefix.reduce((sum, item) => sum + estimateTokens(item.text), 0);
  for (const chunk of critical) {
    items.push({ id: chunk.id, kind: "source", level: "full", reason: isPinned(chunk) ? "pinned" : "critical-caller", tree: chunk.tree, text: chunk.text });
    used += estimateTokens(chunk.text);
  }
  for (const lesson of scopedLessons) {
    const text = `Lesson ${lesson.identity} v${lesson.version}: ${lesson.content?.guidance ?? ""}`;
    items.push({ id: `lesson:${lesson.identity}@${lesson.version}`, kind: "lesson", level: "full", reason: lesson.promotionId ? "promoted-lesson" : "scoped-lesson", text });
    used += estimateTokens(text);
  }
  const blockers = [];
  // Count only: an unindexed path never passed authorization, so it is not named here.
  if (indexErrors.length) blockers.push(`requested scope was only partly indexed: ${indexErrors.length} entr${indexErrors.length === 1 ? "y" : "ies"} missing, excluded or stale`);
  if (staleScopedChunks) blockers.push(`requested scope contains ${staleScopedChunks} stale indexed entr${staleScopedChunks === 1 ? "y" : "ies"}`);
  if (missingPins.length) blockers.push(`pinned spans unavailable (stale, unauthorized or absent): ${missingPins.join(", ")}`);
  if (expansionRequests.length) blockers.push(`critical callers outside scope need expansion: ${expansionRequests.map((request) => request.path).join(", ")}`);
  if (widerIncomplete) blockers.push(`wider context index is incomplete: ${widerStaleChunks} stale entr${widerStaleChunks === 1 ? "y" : "ies"} or index errors`);
  if (used > budgetTokens) blockers.push(`mandatory and critical context needs ${used} tokens; budget ${budgetTokens}: decompose the task`);

  // Optional chunks: highest score first, largest level that still fits.
  const optional = chunks
    .filter((chunk) => !critical.includes(chunk))
    .map((chunk) => ({ chunk, score: score(chunk, queryTokens) }))
    .sort((a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id));
  const visibility = [];
  for (const { chunk, score: relevance } of optional) {
    let level = "hide";
    let text = "";
    if (relevance > 0 && !blockers.length) {
      for (const candidate of ["full", "long", "short"]) {
        const rendered = render(chunk, candidate, queryTokens);
        if (used + estimateTokens(rendered) <= budgetTokens) {
          level = candidate;
          text = rendered;
          break;
        }
      }
    }
    visibility.push({ id: chunk.id, level, relevance });
    if (level !== "hide") {
      items.push({ id: chunk.id, kind: "source", level, reason: "query-relevant", tree: chunk.tree, text });
      used += estimateTokens(text);
    }
  }
  // Ranked source is budgeted first; raw artifacts then count against what is left.
  // One that does not fit goes by reference (id + hash) with an explicit expansion,
  // never as silently cut text.
  const temporary = [];
  for (const artifact of sharedArtifacts) {
    const text = artifact.text ?? null;
    const cost = text === null ? 0 : estimateTokens(text);
    if (text !== null && used + cost > budgetTokens) {
      temporary.push({ id: artifact.id, kind: artifact.kind, sha256: artifact.sha256, text: null, expand: `artifact ${artifact.id} needs ${cost} tokens; request it explicitly` });
      continue;
    }
    temporary.push({ id: artifact.id, kind: artifact.kind, sha256: artifact.sha256, text });
    used += cost;
  }

  const prefixText = stablePrefix.map((item) => `${item.id}\n${item.text}`).join("\n\n");
  return {
    format: "ai-os-context-v1",
    status: indexErrors.length || staleScopedChunks || missingPins.length || expansionRequests.length || widerIncomplete ? "needs-expansion" : blockers.length ? "needs-decomposition" : "ready",
    query,
    scopeKey,
    tree: currentTree,
    stablePrefix: { digest: sha256(prefixText), items: stablePrefix },
    taskContext: items,
    temporary,
    visibility,
    rejected,
    deniedCount: denied,
    expansionRequests,
    blockers,
    usage: { estimatedTokens: used, budgetTokens },
  };
}

// Shared immutable retrieval results: raw chunk ids only, keyed by scope, tree, index
// and query. Every hit re-runs authorization; any denial is a miss, never a filter
// that would reveal what exists.
export function createRetrievalCache() {
  const entries = new Map();
  const keyOf = ({ scopeKey, tree, indexDigest, query }) => sha256(JSON.stringify([scopeKey, tree, indexDigest, query]));
  return {
    put(key, { kind = "retrieval", ids }) {
      if (!RAW_ARTIFACT_KINDS.has(kind)) throw new Error(`${kind} is not a shareable raw retrieval artifact`);
      entries.set(keyOf(key), Object.freeze([...ids]));
    },
    get(key, { authorize, resolve }) {
      const ids = entries.get(keyOf(key));
      if (!ids) return null;
      const items = ids.map(resolve);
      if (items.some((item) => !item || !authorize(item))) return null;
      return items;
    },
    size: () => entries.size,
  };
}

// Report what the host can do and what was measured. Nothing claims cache savings
// unless the provider reported cached tokens for this call.
export function cacheReport({ host, capabilities = {}, usage = null, prefixDigest }) {
  const cachedTokens = Number.isFinite(usage?.cachedTokens) ? usage.cachedTokens : null;
  return {
    host,
    prefixDigest,
    promptCaching: capabilities.promptCaching ?? "unknown",
    separatesPrefix: capabilities.separatesPrefix === true,
    measured: cachedTokens !== null,
    cachedTokens,
    inputTokens: Number.isFinite(usage?.inputTokens) ? usage.inputTokens : null,
    claim: cachedTokens === null ? "no cache measurement reported; savings unknown" : `${cachedTokens} cached input tokens reported by the provider`,
  };
}

// Frozen-case comparison of static vs query-aware context. Smaller prompts alone never
// activate the feature: success, omissions, cost and latency all have to hold up.
export function contextActivationDecision({ baseline, candidate, minCases = 10 }) {
  const reasons = [];
  for (const [label, arm] of [["baseline", baseline], ["candidate", candidate]]) {
    for (const field of ["cases", "successes", "criticalOmissions"]) {
      if (!Number.isSafeInteger(arm?.[field]) || arm[field] < 0) reasons.push(`${label} ${field} measurement missing or invalid`);
    }
    if (Number.isSafeInteger(arm?.cases) && Number.isSafeInteger(arm?.successes) && arm.successes > arm.cases) reasons.push(`${label} successes exceed cases`);
    if (Number.isSafeInteger(arm?.cases) && Number.isSafeInteger(arm?.criticalOmissions) && arm.criticalOmissions > arm.cases) reasons.push(`${label} critical omissions exceed cases`);
  }
  if (!Number.isFinite(baseline?.costUsd)) reasons.push("baseline cost measurement missing");
  if (!Number.isFinite(candidate?.costUsd)) reasons.push("candidate cost measurement missing");
  if (!Number.isFinite(baseline?.latencyMs)) reasons.push("baseline latency measurement missing");
  if (!Number.isFinite(candidate?.latencyMs)) reasons.push("candidate latency measurement missing");
  // Same frozen cases, by identity: equal counts of different cases do not compare.
  if (!baseline.caseSetDigest || candidate.caseSetDigest !== baseline.caseSetDigest || candidate.cases !== baseline.cases) reasons.push("arms ran different case sets");
  if (candidate.cases < minCases) reasons.push(`only ${candidate.cases} frozen cases; need ${minCases}`);
  if (candidate.successes < baseline.successes) reasons.push(`task success fell ${baseline.successes} -> ${candidate.successes}`);
  if (candidate.criticalOmissions > baseline.criticalOmissions) reasons.push(`critical omissions rose ${baseline.criticalOmissions} -> ${candidate.criticalOmissions}`);
  if (candidate.costUsd > baseline.costUsd) reasons.push("total cost rose");
  if (candidate.latencyMs > baseline.latencyMs * 1.1) reasons.push("latency rose more than 10%");
  const measuredGain = candidate.successes > baseline.successes || candidate.costUsd < baseline.costUsd || candidate.latencyMs < baseline.latencyMs;
  if (!reasons.length && !measuredGain) reasons.push("no measured end-to-end gain (prompt-size reduction alone does not count)");
  return { activate: reasons.length === 0, reasons };
}
