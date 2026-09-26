import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runPipeline } from "../src/pipeline.mjs";

const question = "Do solar panels reduce electricity costs and affect grid stability?";
function corpus() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag01f-docs-"));
  fs.writeFileSync(path.join(dir, "a.md"), "Solar panels reduce household electricity costs.\n\nInstallation costs for solar panels have fallen since 2015.\n");
  fs.writeFileSync(path.join(dir, "b.md"), "Critics argue solar panels increase grid instability.\n\nBattery storage improves grid stability for solar homes.\n");
  return { inputDir: dir, stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "ag01f-state-")) };
}
const passageOf = (prompt) => /Passage (\S+):/.exec(prompt)?.[1];
function model({ confidenceFor = () => 0.9, omitConfidence = false } = {}) {
  const calls = [];
  return {
    calls,
    async complete({ stage, prompt }) {
      calls.push({ stage, passage: passageOf(prompt), prompt });
      if (stage === "extract") {
        const id = passageOf(prompt);
        const item = { claim: `claim ${id}`, passageId: id, topic: /grid/.test(prompt) ? "grid" : "cost", stance: /instability/.test(prompt) ? "contradicts" : "supports" };
        if (!omitConfidence) item.confidence = confidenceFor(id, prompt);
        return JSON.stringify({ observations: [item] });
      }
      const observations = JSON.parse(/Observations:\n([\s\S]*?)\nReturn JSON/.exec(prompt)[1]);
      return JSON.stringify({ sentences: observations.map((item) => ({ text: item.claim, citations: [item.passageId] })) });
    },
  };
}

test("confidence is required and gates what the brief may cite", async () => {
  const { inputDir, stateDir } = corpus();
  const low = model({ confidenceFor: (id, prompt) => (/Installation/.test(prompt) ? 0.2 : 0.9) });
  const result = await runPipeline({ inputDir, stateDir, question, model: low });
  assert.equal(result.status, "completed");
  const lowIds = result.observations.filter((item) => item.confidence < 0.5).map((item) => item.passageId);
  assert.ok(lowIds.length >= 1, "low-confidence observations are still returned");
  const briefPrompt = low.calls.find((call) => call.stage === "brief").prompt;
  for (const id of lowIds) assert.ok(!briefPrompt.includes(id), "low-confidence observations are not sent to the brief");
  assert.ok(result.brief.every((sentence) => sentence.citations.every((citation) => !lowIds.includes(citation))));
  const missing = model({ omitConfidence: true });
  const { inputDir: d2, stateDir: s2 } = corpus();
  const malformed = await runPipeline({ inputDir: d2, stateDir: s2, question, model: missing });
  assert.ok(malformed.errors.some((error) => /malformed extraction/.test(error)));
});

test("a version-1 state directory is migrated and resumed without new model calls", async () => {
  const { inputDir, stateDir } = corpus();
  // Build a genuine v1 state: stage-1 semantics, no confidence field.
  const docsResult = await runPipeline({ inputDir, stateDir, question, model: model() });
  assert.equal(docsResult.status, "completed");
  const current = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  for (const entry of Object.values(current.extracted)) for (const item of entry.observations) delete item.confidence;
  current.version = 1;
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify(current));
  const extractedIds = Object.keys(current.extracted);
  const again = model();
  const result = await runPipeline({ inputDir, stateDir, question, model: again });
  assert.equal(result.status, "completed");
  assert.equal(again.calls.filter((call) => call.stage === "extract").length, 0, "no re-extraction of migrated passages");
  const migrated = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(migrated.version, 2);
  assert.deepEqual(Object.keys(migrated.extracted).sort(), extractedIds.sort());
  assert.ok(result.observations.every((item) => item.confidence === 1 && item.migrated === true));
  assert.ok(result.brief.length > 0);
});

test("crash and resume still produce no duplicates under the new schema", async () => {
  const { inputDir, stateDir } = corpus();
  let extracts = 0;
  const crashing = {
    async complete(request) {
      if (request.stage === "extract" && ++extracts === 2) throw new Error("reset");
      return model().complete(request);
    },
  };
  assert.equal((await runPipeline({ inputDir, stateDir, question, model: crashing })).status, "failed");
  const result = await runPipeline({ inputDir, stateDir, question, model: model() });
  assert.equal(result.status, "completed");
  const keys = result.observations.map((item) => `${item.passageId}|${item.claim}`);
  assert.equal(new Set(keys).size, keys.length);
});

test("fresh runs write version 2", async () => {
  const { inputDir, stateDir } = corpus();
  await runPipeline({ inputDir, stateDir, question, model: model() });
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8")).version, 2);
});
