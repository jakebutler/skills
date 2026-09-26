import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

// Resume and derived views (S06b). A new session reconstructs the task from shared
// records and Git, never from a pasted transcript or a Markdown file. Views are
// generated from accepted state and carry no authority.

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

// records: the task export ({ task, records: { attempts, events, artifacts, decisions, reviews, reservations, quarantine } }).
// currentLessons: lessonsFor(scope) now; a lesson the checkpoint relied on that is no
// longer current (revoked or superseded) is surfaced as a blocker, never silently reused.
export function reconstructResume({ bundle, repoRoot = null, artifactAvailable = () => false, currentLessons = null }) {
  const { task, records } = bundle;
  const checkpoints = records.artifacts.filter((artifact) => artifact.kind === "checkpoint" && artifact.inline).sort((a, b) => a.at - b.at);
  const latest = checkpoints.length ? JSON.parse(checkpoints.at(-1).inline) : null;
  const findings = [];
  let currentHead = null;
  if (repoRoot && latest?.source?.headCommit) {
    try {
      currentHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
      const known = execFileSync("git", ["cat-file", "-t", latest.source.headCommit], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (known !== "commit") findings.push(`checkpoint head ${latest.source.headCommit} is not a commit here`);
    } catch {
      findings.push(`checkpoint head ${latest?.source?.headCommit} is missing from this checkout`);
    }
  }
  const missingArtifacts = records.artifacts.filter((artifact) => !artifact.inline && artifact.uri && !artifactAvailable(artifact.uri)).map((artifact) => ({ kind: artifact.kind, uri: artifact.uri, sha256: artifact.sha256 }));
  if (currentLessons && latest?.lessons?.length) {
    const current = new Set(currentLessons.map((lesson) => `${lesson.identity}@${lesson.version}`));
    for (const used of latest.lessons) if (!current.has(`${used.identity}@${used.version}`)) findings.push(`lesson ${used.identity} v${used.version} is no longer current`);
  }
  const uncertainAttempts = records.attempts.filter((attempt) => ["uncertain", "entered-unknown"].includes(attempt.state)).map((attempt) => attempt._id);
  return {
    taskId: task._id,
    intent: { title: task.title, acceptance: task.acceptance, sourceIdentity: task.sourceIdentity },
    state: task.state,
    decisions: records.decisions.map(({ decision, rationale, evidence }) => ({ decision, rationale, evidence })),
    attempts: records.attempts.map(({ _id, generation, state, identities }) => ({ id: _id, generation, state, identities })),
    authorFamilies: latest?.authorFamilies ?? [],
    reservedReviewerFamily: latest?.reservedReviewerFamily ?? null,
    reviews: records.reviews.map(({ candidateId, status, reviewerFamilies, receiptHash, restored }) => ({ candidateId, status, reviewerFamilies, receiptHash, historical: Boolean(restored) })),
    // Shared reservations win over the checkpoint's copy of the same kind.
    reservations: Object.entries(Object.fromEntries([...(latest?.reservations ?? []), ...records.reservations].map(({ kind, value }) => [kind, value])))
      .map(([kind, value]) => ({ kind, value }))
      .sort((a, b) => a.kind.localeCompare(b.kind)),
    checks: latest?.checks ?? [],
    usage: latest?.usage ?? null,
    uncertainEffects: [...(latest?.uncertainEffects ?? []), ...uncertainAttempts.map((id) => ({ attempt: id }))],
    blockers: [...(latest?.blockers ?? []), ...findings, ...missingArtifacts.map((artifact) => `artifact ${artifact.kind} ${artifact.uri} is missing`)],
    missingArtifacts,
    sourceDrift: latest?.source?.headCommit && currentHead ? latest.source.headCommit !== currentHead : null,
    nextAction: latest?.nextAction ?? task.nextAction ?? "inspect task state",
    // A resume never dispatches by itself.
    autoDispatch: false,
  };
}

const VIEW_MARKER = "<!-- ai-os generated view: not authoritative; edits have no effect -->";

export function renderTaskView(resume) {
  const lines = [
    VIEW_MARKER,
    `# ${resume.intent.title}`,
    "",
    `- State: ${resume.state}`,
    `- Next action: ${resume.nextAction}`,
    `- Author families: ${resume.authorFamilies.join(", ") || "none"}`,
    `- Reserved reviewer family: ${resume.reservedReviewerFamily ?? "none"}`,
    `- Uncertain effects: ${resume.uncertainEffects.length}`,
    "",
    "## Attempts",
    ...resume.attempts.map((attempt) => `- generation ${attempt.generation}: ${attempt.state}`),
    "",
    "## Reviews",
    ...resume.reviews.map((review) => `- ${review.candidateId}: ${review.status} (${review.reviewerFamilies.join(", ")})${review.historical ? " [historical]" : ""}`),
    "",
    "## Blockers",
    ...(resume.blockers.length ? resume.blockers.map((blocker) => `- ${blocker}`) : ["- none"]),
    "",
  ];
  const body = lines.join("\n");
  return `${body}<!-- view-digest: ${sha256(body)} -->\n`;
}

// Anyone can read a view; nothing reads authority from it. This only reports whether
// the file is still the unmodified output of renderTaskView.
export function verifyTaskView(text) {
  const match = /<!-- view-digest: ([0-9a-f]{64}) -->\n?$/.exec(text);
  if (!match || !text.startsWith(VIEW_MARKER)) return { generated: false, tampered: true };
  const body = text.slice(0, match.index);
  return { generated: true, tampered: sha256(body) !== match[1] };
}
