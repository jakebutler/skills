// Fake `opencode` CLI for worker tests. Emits the documented `run --format json`
// JSONL event shapes and answers `export <sessionID>`. It never calls a model.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const scenario = process.env.FAKE_OPENCODE_SCENARIO ?? "implement";
if (process.env.FAKE_OPENCODE_LOG) {
  fs.appendFileSync(process.env.FAKE_OPENCODE_LOG, `${JSON.stringify({ args, env: Object.keys(process.env).sort(), config: process.env.OPENCODE_CONFIG ? JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, "utf8")) : null })}\n`);
}
const session = "ses_fake123";
const emit = (event) => process.stdout.write(`${JSON.stringify({ timestamp: Date.now(), sessionID: session, ...event })}\n`);

if (args[0] === "export") {
  const model = process.env.FAKE_OPENCODE_MODEL ?? "glm-5.3";
  const exported = scenario === "no-identity" ? { info: { id: args[1] }, messages: [] } : { info: { id: args[1] }, messages: [{ info: { role: "assistant", modelID: model, providerID: "digitalocean" } }] };
  process.stdout.write(JSON.stringify(exported));
  process.exit(0);
}

const dir = args[args.indexOf("--dir") + 1];
const solution = "export function slugify(text) {\n  return String(text).toLowerCase().trim().replace(/[^a-z0-9]+/g, \"-\").replace(/^-+|-+$/g, \"\");\n}\n";
const broken = "export function slugify(text) {\n  return String(text).toLowerCase();\n}\n";
const write = (file, text) => fs.writeFileSync(path.join(dir, file), text);
const finish = (reason) => emit({ type: "step_finish", part: { type: "step-finish", reason, snapshot: "snap", cost: 0.0021, tokens: { input: 1200, output: 300, reasoning: 0, cache: { read: 100, write: 0 } } } });

emit({ type: "step_start", part: { type: "step-start", snapshot: "snap" } });
if (scenario === "spawn-grandchild") {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(process.env.FAKE_OPENCODE_PIDFILE, String(child.pid));
  setTimeout(() => {}, 60_000);
} else if (scenario === "overlay") {
  // Stands in for a model's edits: copy a prepared file tree into the workspace.
  fs.cpSync(process.env.FAKE_OVERLAY_DIR, dir, { recursive: true });
  emit({ type: "tool_use", part: { tool: "edit", state: { status: "completed", input: { filePath: "overlay" }, output: "ok" } } });
  finish("tool-calls");
  emit({ type: "step_start", part: { type: "step-start", snapshot: "snap" } });
  emit({ type: "text", part: { type: "text", text: "Done." } });
  finish("stop");
  process.exit(0);
} else if (scenario === "hang") {
  setTimeout(() => {}, 60_000);
} else if (scenario === "error") {
  emit({ type: "error", error: { name: "APIError", data: { message: "upstream 500" } } });
  process.exit(1);
} else {
  // broken-then-fix: first run writes broken code, later runs (repairs) fix it.
  let effective = scenario;
  if (scenario === "broken-then-fix" && process.env.FAKE_OPENCODE_COUNTER) {
    const count = fs.existsSync(process.env.FAKE_OPENCODE_COUNTER) ? Number(fs.readFileSync(process.env.FAKE_OPENCODE_COUNTER, "utf8")) : 0;
    fs.writeFileSync(process.env.FAKE_OPENCODE_COUNTER, String(count + 1));
    effective = count === 0 ? "broken" : "implement";
  }
  // vary: each run writes a slightly different (still correct) implementation.
  if (scenario === "vary" && process.env.FAKE_OPENCODE_COUNTER) {
    const count = fs.existsSync(process.env.FAKE_OPENCODE_COUNTER) ? Number(fs.readFileSync(process.env.FAKE_OPENCODE_COUNTER, "utf8")) : 0;
    fs.writeFileSync(process.env.FAKE_OPENCODE_COUNTER, String(count + 1));
    write("src/slugify.mjs", `${solution}// revision ${count}\n`);
  } else {
    write("src/slugify.mjs", effective === "broken" ? broken : solution);
  }
  emit({ type: "tool_use", part: { tool: "edit", state: { status: "completed", input: { filePath: "src/slugify.mjs" }, output: "ok" } } });
  if (scenario === "out-of-scope") write("package.json", '{ "name": "tampered" }\n');
  if (scenario === "commit") {
    execFileSync("git", ["-c", "user.email=w@x", "-c", "user.name=w", "commit", "-qam", "worker commit"], { cwd: dir });
  }
  finish("tool-calls");
  if (scenario !== "no-final") {
    emit({ type: "step_start", part: { type: "step-start", snapshot: "snap" } });
    emit({ type: "text", part: { type: "text", text: "Implemented slugify." } });
    finish("stop");
  }
  process.exit(0);
}
