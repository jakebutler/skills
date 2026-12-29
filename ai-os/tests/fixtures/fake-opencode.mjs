// Fake `opencode` CLI for worker tests. Emits the documented `run --format json`
// JSONL event shapes and answers `export <sessionID>`. It never calls a model.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const scenario = process.env.FAKE_OPENCODE_SCENARIO ?? "implement";
const dirIndex = args.indexOf("--dir");
const dir = dirIndex >= 0 ? args[dirIndex + 1] : null;
if (process.env.FAKE_OPENCODE_LOG && args[0] !== "export") {
  const sourceFile = dir ? path.join(dir, "src/slugify.mjs") : null;
  fs.appendFileSync(process.env.FAKE_OPENCODE_LOG, `${JSON.stringify({ args, scenario, counter: process.env.FAKE_OPENCODE_COUNTER ?? null, sourceBeforeRun: sourceFile && fs.existsSync(sourceFile) ? fs.readFileSync(sourceFile, "utf8") : null, env: Object.keys(process.env).sort(), config: process.env.OPENCODE_CONFIG ? JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, "utf8")) : null })}\n`);
}
const session = "ses_fake123";
const emit = (event) => process.stdout.write(`${JSON.stringify({ timestamp: Date.now(), ...(scenario === "no-session-id" ? {} : { sessionID: scenario === "conflicting-session-id" && event.type === "step_finish" ? "ses_other" : session }), ...event })}\n`);

if (args[0] === "session" && args[1] === "list") {
  if (scenario === "session-list-error") process.exit(4);
  if (scenario === "session-list-empty") process.exit(0);
  if (scenario === "session-list-delayed") await new Promise((resolve) => setTimeout(resolve, 1_300));
  const counterFile = process.env.FAKE_OPENCODE_SESSION_LIST_COUNTER;
  const count = counterFile && fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) : 0;
  if (counterFile) fs.writeFileSync(counterFile, String(count + 1));
  const sessions = [{ id: "ses_previous", directory: process.cwd(), time: { updated: Date.now() } }];
  if (scenario === "no-session-id" && count > 0) sessions.push({ id: session, directory: process.cwd(), time: { updated: Date.now() } });
  process.stdout.write(JSON.stringify(sessions));
  process.exit(0);
}

if (args[0] === "export") {
  const priorExportCount = process.env.FAKE_OPENCODE_EXPORT_COUNTER && fs.existsSync(process.env.FAKE_OPENCODE_EXPORT_COUNTER)
    ? fs.readFileSync(process.env.FAKE_OPENCODE_EXPORT_COUNTER, "utf8").trim().split("\n").filter(Boolean).length
    : 0;
  if (process.env.FAKE_OPENCODE_EXPORT_COUNTER) fs.appendFileSync(process.env.FAKE_OPENCODE_EXPORT_COUNTER, "export\n");
  if (scenario === "export-error") {
    process.stderr.write("session export not found Bearer eyJheader.payload.signature dop_v1_testsecret API_KEY_unknownformat_canary\n");
    process.exit(3);
  }
  if (scenario === "export-invalid-json") {
    process.stdout.write("invalid export API_KEY_unknownformat_canary\n");
    process.exit(0);
  }
  if (scenario === "export-large") {
    const serialized = JSON.stringify({
      info: { id: args[1] },
      messages: [{ info: { role: "assistant", modelID: "glm-5.3", providerID: "digitalocean" }, parts: [{ type: "text", text: "x".repeat(80_000) }] }],
    });
    process.stdout.write(fs.fstatSync(1).isFile() ? serialized : serialized.slice(0, 65_536));
    process.exit(0);
  }
  if (scenario === "export-wrong-session") {
    process.stdout.write(JSON.stringify({ info: { id: "ses_unrelated" }, messages: [{ info: { role: "assistant", modelID: "glm-5.3", providerID: "digitalocean" } }] }));
    process.exit(0);
  }
  if (scenario === "export-grandchild" || (scenario === "export-close-failure" && priorExportCount === 0)) {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => require("node:fs").writeSync(1, Buffer.alloc(512, "x")), 10);'], { stdio: ["ignore", 1, "ignore"] });
    fs.writeFileSync(process.env.FAKE_OPENCODE_PIDFILE, String(child.pid));
    process.stdout.write(JSON.stringify({ info: { id: args[1] }, messages: [{ info: { role: "assistant", modelID: "glm-5.3", providerID: "digitalocean" } }] }));
    process.exit(0);
  }
  if (scenario === "export-growth") {
    const chunk = Buffer.alloc(512, "x");
    setInterval(() => fs.writeSync(1, chunk), 5);
    await new Promise(() => {});
  } else {
    const model = process.env.FAKE_OPENCODE_MODEL ?? "glm-5.3";
    const exported = scenario === "no-identity" ? { info: { id: args[1] }, messages: [] } : { info: { id: args[1] }, messages: [{ info: { role: "assistant", modelID: model, providerID: "digitalocean" } }] };
    process.stdout.write(JSON.stringify(exported));
    process.exit(0);
  }
}

const solution = "export function slugify(text) {\n  return String(text).toLowerCase().trim().replace(/[^a-z0-9]+/g, \"-\").replace(/^-+|-+$/g, \"\");\n}\n";
const broken = "export function slugify(text) {\n  return String(text).toLowerCase();\n}\n";
const write = (file, text) => fs.writeFileSync(path.join(dir, file), text);
const finish = (reason) => emit({ type: "step_finish", part: { type: "step-finish", reason, snapshot: "snap", cost: 0.0021, tokens: { input: 1200, output: 300, reasoning: 0, cache: { read: 100, write: 0 } } } });

emit({ type: "step_start", part: { type: "step-start", snapshot: "snap" } });
if (scenario === "worker-grandchild") {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: "ignore" });
  fs.writeFileSync(process.env.FAKE_OPENCODE_PIDFILE, String(child.pid));
}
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
} else if (scenario === "hang-after-write") {
  write("src/slugify.mjs", solution);
  emit({ type: "tool_use", part: { tool: "edit", state: { status: "completed", input: { filePath: "src/slugify.mjs" }, output: "partial edit" } } });
  setTimeout(() => {}, 60_000);
} else if (scenario === "error") {
  emit({ type: "error", error: { name: "APIError", data: { message: "upstream 500" } } });
  process.exit(1);
} else {
  // broken-then-fix: first run writes broken code, later runs (repairs) fix it.
  let effective = scenario;
  if (["broken-then-fix", "out-of-scope-then-fix"].includes(scenario) && process.env.FAKE_OPENCODE_COUNTER) {
    const count = fs.existsSync(process.env.FAKE_OPENCODE_COUNTER) ? Number(fs.readFileSync(process.env.FAKE_OPENCODE_COUNTER, "utf8")) : 0;
    fs.writeFileSync(process.env.FAKE_OPENCODE_COUNTER, String(count + 1));
    effective = count === 0 ? (scenario === "broken-then-fix" ? "broken" : "out-of-scope") : "implement";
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
  if (["out-of-scope", "out-of-scope-then-fix", "out-of-scope-no-final"].includes(effective)) write("package.json", '{ "name": "tampered" }\n');
  if (scenario === "commit") {
    execFileSync("git", ["-c", "user.email=w@x", "-c", "user.name=w", "commit", "-qam", "worker commit"], { cwd: dir });
  }
  finish("tool-calls");
  if (!["no-final", "out-of-scope-no-final"].includes(scenario)) {
    emit({ type: "step_start", part: { type: "step-start", snapshot: "snap" } });
    emit({ type: "text", part: { type: "text", text: "Implemented slugify." } });
    finish("stop");
  }
  process.exit(0);
}
