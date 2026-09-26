import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const repoRoot = path.resolve(root, "..");
const oldName = ["ai-os", "template"].join("-");
const allowlist = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, "allowlist.json"), "utf8"),
);

function entryMatches(entry, file, text) {
  if (entry.file !== file) return false;
  if (entry.wholeFile) return true;
  if (entry.line !== undefined) return entry.line === text;
  if (entry.linePrefix !== undefined) return text.startsWith(entry.linePrefix);
  return false;
}

function isAllowed(file, text) {
  return allowlist.entries.some((entry) => entryMatches(entry, file, text));
}

function trackedOccurrences() {
  let output;
  try {
    output = execFileSync("git", ["grep", "-n", "-F", "-I", oldName, "--", "."], {
      cwd: repoRoot,
      encoding: "utf8",
    });
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
  return output
    .split("\n")
    .filter(Boolean)
    .map((row) => {
      const match = /^([^:]+):(\d+):(.*)$/.exec(row);
      assert.ok(match, `unparseable git grep row: ${row}`);
      return { file: match[1], line: Number(match[2]), text: match[3].trim() };
    });
}

const occurrences = trackedOccurrences();
assert.ok(occurrences.length > 0, "expected the documented historical exceptions to be found");
const unexplained = occurrences.filter(({ file, text }) => !isAllowed(file, text));
assert.deepEqual(
  unexplained.map(({ file, line, text }) => `${file}:${line}: ${text}`),
  [],
  "every retained old-path reference needs an occurrence-specific allowlist entry",
);

for (const entry of allowlist.entries) {
  assert.ok(entry.reason?.length > 0, `${entry.file} entry lacks a reason`);
  if (entry.wholeFile) continue;
  assert.ok(
    occurrences.some(({ file, text }) => entryMatches(entry, file, text)),
    `stale allowlist entry: ${entry.file} ${entry.line ?? entry.linePrefix}`,
  );
}

const trackedOld = execFileSync("git", ["ls-files", "--", oldName], {
  cwd: repoRoot,
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean);
assert.deepEqual(trackedOld, [`${oldName}/README.md`], "the old directory holds only the moved notice");

const workflow = fs.readFileSync(path.join(repoRoot, ".github/workflows/ai-os.yml"), "utf8");
assert.match(workflow, /- "ai-os\/\*\*"/);
assert.equal(
  workflow.split(`- "${oldName}/**"`).length - 1,
  2,
  "pull_request and push must both trigger on the legacy directory so the moved-notice guard runs",
);
assert.match(workflow, /working-directory: ai-os\n/);
assert.ok(!fs.existsSync(path.join(repoRoot, ".github/workflows", `${oldName}.yml`)));

const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
assert.match(packageJson.scripts["test:proof-harness"], /tests\/path-migration\/run\.mjs/);

console.log(`path migration fixtures passed (${occurrences.length} explained occurrences)`);
