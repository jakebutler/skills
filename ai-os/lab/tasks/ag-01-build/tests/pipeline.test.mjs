import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runPipeline } from "../src/pipeline.mjs";

const question = "Do solar panels reduce electricity costs and affect grid stability?";

function corpus() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag01-docs-"));
  fs.writeFileSync(path.join(dir, "a.md"), "Solar panels reduce household electricity costs.\n\nInstallation costs for solar panels have fallen since 2015.\n");
  fs.writeFileSync(path.join(dir, "b.md"), "Critics argue solar panels increase grid instability.\n\nBattery storage improves grid stability for solar homes.\n");
  // Same content as a.md after normalization: must be deduplicated.
  fs.writeFileSync(path.join(dir, "c.txt"), "Solar   panels reduce household electricity costs.  \n\n  Installation costs for solar panels have fallen since 2015.\n");
  fs.writeFileSync(path.join(dir, "ignored.json"), "{}");
  return { inputDir: dir, stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "ag01-state-")) };
}

const passageOf = (prompt) => /Passage (\S+):/.exec(prompt)?.[1];
const stanceFor = (prompt) => (/increase grid instability/.test(prompt) ? ["grid", "contradicts"] : /grid stability/.test(prompt) ? ["grid", "supports"] : ["cost", "supports"]);

// Scripted model: deterministic replies plus a call log; per-call overrides.
function scriptedModel({ extractOverride, briefExtra = [] } = {}) {
  const calls = [];
  return {
    calls,
    async complete({ stage, prompt }) {
      calls.push({ stage, passage: passageOf(prompt), prompt });
      if (stage === "extract") {
        const override = extractOverride?.(calls.filter((call) => call.stage === "extract"), prompt);
        if (override !== undefined) return override;
        const id = passageOf(prompt);
        const [topic, stance] = stanceFor(prompt);
        return JSON.stringify({ observations: [{ claim: `claim from ${id}`, passageId: id, topic, stance }, { claim: "stray", passageId: "zzzz:9", topic, stance }] });
      }
      const observations = JSON.parse(/Observations:\n([\s\S]*?)\nReturn JSON/.exec(prompt)[1]);
      return JSON.stringify({ sentences: [...observations.map((item) => ({ text: item.claim, citations: [item.passageId] })), ...briefExtra] });
    },
  };
}

test("documents are normalized and deduplicated; state is versioned", async () => {
  const { inputDir, stateDir } = corpus();
  const result = await runPipeline({ inputDir, stateDir, question, model: scriptedModel() });
  assert.equal(result.status, "completed");
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.version, 1);
  assert.equal(state.docs.length, 2);
  assert.ok(fs.existsSync(path.join(stateDir, "brief.json")));
});

test("extraction prompts carry passage ids and text; stray observations are dropped", async () => {
  const { inputDir, stateDir } = corpus();
  const model = scriptedModel();
  const result = await runPipeline({ inputDir, stateDir, question, model });
  const extracts = model.calls.filter((call) => call.stage === "extract");
  assert.ok(extracts.length >= 3 && extracts.length <= 5);
  for (const call of extracts) assert.match(call.prompt, new RegExp(`Passage ${call.passage.replace(":", "\\:")}:\\n\\S`));
  assert.ok(result.observations.every((item) => item.passageId !== "zzzz:9"));
  assert.equal(new Set(extracts.map((call) => call.passage)).size, extracts.length, "each passage extracted once");
});

test("brief sentences with unsupported citations are dropped and reported", async () => {
  const { inputDir, stateDir } = corpus();
  const result = await runPipeline({ inputDir, stateDir, question, model: scriptedModel({ briefExtra: [{ text: "Invented fact", citations: ["ffffffffffff:0"] }, { text: "No source", citations: [] }] }) });
  assert.equal(result.status, "completed");
  const supported = new Set(result.observations.map((item) => item.passageId));
  assert.ok(result.brief.length > 0);
  assert.ok(result.brief.every((sentence) => sentence.citations.length && sentence.citations.every((citation) => supported.has(citation))));
  assert.ok(!result.brief.some((sentence) => sentence.text === "Invented fact"));
  assert.ok(result.errors.some((error) => /unsupported/.test(error)));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, "brief.json"), "utf8")).sentences, result.brief);
});

test("malformed extraction is retried, then recorded as an error", async () => {
  const { inputDir, stateDir } = corpus();
  let first = null;
  const model = scriptedModel({
    extractOverride: (extracts, prompt) => {
      first ??= passageOf(prompt);
      const forFirst = extracts.filter((call) => call.passage === first).length;
      if (passageOf(prompt) === first && forFirst === 1) return "not json at all";
      return undefined;
    },
  });
  const result = await runPipeline({ inputDir, stateDir, question, model });
  assert.equal(model.calls.filter((call) => call.passage === first).length, 2, "one retry after malformed output");
  assert.ok(result.observations.some((item) => item.passageId === first));
  const { inputDir: dir2, stateDir: state2 } = corpus();
  const alwaysBad = scriptedModel({ extractOverride: () => '{"observations":[{"claim":1}]}' });
  const failed = await runPipeline({ inputDir: dir2, stateDir: state2, question, model: alwaysBad });
  assert.equal(failed.status, "completed");
  assert.ok(failed.errors.some((error) => /malformed extraction/.test(error)));
  const badExtracts = alwaysBad.calls.filter((call) => call.stage === "extract");
  assert.equal(badExtracts.length, 3 * new Set(badExtracts.map((call) => call.passage)).size, "each passage gets exactly three attempts");
});

test("contradicting observations mark the topic contested", async () => {
  const { inputDir, stateDir } = corpus();
  const result = await runPipeline({ inputDir, stateDir, question, model: scriptedModel() });
  assert.deepEqual(result.contested, ["grid"]);
});

test("a crash keeps progress; the rerun resumes without repeating model calls", async () => {
  const { inputDir, stateDir } = corpus();
  const crashing = scriptedModel({
    extractOverride: (extracts) => {
      if (extracts.length === 2) throw new Error("provider connection reset");
      return undefined;
    },
  });
  const crashed = await runPipeline({ inputDir, stateDir, question, model: crashing });
  assert.equal(crashed.status, "failed");
  assert.ok(crashed.errors.some((error) => /provider connection reset/.test(error)));
  const firstPassage = crashing.calls[0].passage;
  const resumed = scriptedModel();
  const result = await runPipeline({ inputDir, stateDir, question, model: resumed });
  assert.equal(result.status, "completed");
  assert.ok(!resumed.calls.some((call) => call.passage === firstPassage), "completed passages are not re-extracted");
  const ids = result.observations.map((item) => `${item.passageId}|${item.claim}`);
  assert.equal(new Set(ids).size, ids.length, "no duplicate observations");
});

test("cancellation stops before the next model call and the rerun completes", async () => {
  const { inputDir, stateDir } = corpus();
  const controller = new AbortController();
  const cancelling = scriptedModel({
    extractOverride: (extracts) => {
      if (extracts.length === 1) controller.abort();
      return undefined;
    },
  });
  const cancelled = await runPipeline({ inputDir, stateDir, question, model: cancelling, signal: controller.signal });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelling.calls.length, 1, "no model call after abort");
  const resumed = scriptedModel();
  const result = await runPipeline({ inputDir, stateDir, question, model: resumed });
  assert.equal(result.status, "completed");
  const total = cancelling.calls.filter((call) => call.stage === "extract").length + resumed.calls.filter((call) => call.stage === "extract").length;
  assert.equal(total, new Set([...cancelling.calls, ...resumed.calls].filter((call) => call.stage === "extract").map((call) => call.passage)).size);
});

test("a brief-stage model exception fails the run and a rerun completes", async () => {
  const { inputDir, stateDir } = corpus();
  const failing = scriptedModel();
  const original = failing.complete;
  failing.complete = async (request) => {
    if (request.stage === "brief") throw new Error("brief endpoint down");
    return original(request);
  };
  const failed = await runPipeline({ inputDir, stateDir, question, model: failing });
  assert.equal(failed.status, "failed");
  assert.ok(failed.errors.some((error) => /brief endpoint down/.test(error)));
  const resumed = scriptedModel();
  const result = await runPipeline({ inputDir, stateDir, question, model: resumed });
  assert.equal(result.status, "completed");
  assert.equal(resumed.calls.filter((call) => call.stage === "extract").length, 0, "extraction is not repeated");
});

test("cancellation during malformed retries stops before the next model call", async () => {
  const { inputDir, stateDir } = corpus();
  const controller = new AbortController();
  const model = scriptedModel({
    extractOverride: () => {
      controller.abort();
      return "malformed";
    },
  });
  const result = await runPipeline({ inputDir, stateDir, question, model, signal: controller.signal });
  assert.equal(result.status, "cancelled");
  assert.equal(model.calls.length, 1);
});

