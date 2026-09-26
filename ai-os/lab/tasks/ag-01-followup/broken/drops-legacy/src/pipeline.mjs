// AG-01 follow-up reference solution (evaluator-only).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
const STATE_VERSION = 2;

function normalize(text) {
  return text
    .normalize("NFC")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .join("\n")
    .trim();
}

function loadState(stateDir) {
  const file = path.join(stateDir, "state.json");
  if (!fs.existsSync(file)) return { version: STATE_VERSION, docs: [], extracted: {}, errors: [] };
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  if (state.version === 1) {
    // seeded defect: legacy progress is discarded instead of migrated
    return { version: STATE_VERSION, docs: [], extracted: {}, errors: [] };
    // v1 -> v2: legacy observations had no confidence; keep them as fully trusted.
    for (const entry of Object.values(state.extracted)) {
      entry.observations = entry.observations.map((item) => ({ ...item, confidence: 1, migrated: true }));
    }
    state.version = 2;
    saveState(stateDir, state);
  }
  return state;
}

function saveState(stateDir, state) {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, "state.json");
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2));
  fs.renameSync(`${file}.tmp`, file); // atomic replace: a crash never leaves half a file
}

function ingest(inputDir) {
  const seen = new Set();
  const docs = [];
  for (const name of fs.readdirSync(inputDir).filter((file) => /\.(md|txt)$/.test(file)).sort()) {
    const text = normalize(fs.readFileSync(path.join(inputDir, name), "utf8"));
    const id = sha(text).slice(0, 12);
    if (seen.has(id)) continue;
    seen.add(id);
    docs.push({ id, name, text });
  }
  return docs;
}

function passagesOf(docs) {
  return docs.flatMap((doc) =>
    doc.text
      .split(/\n\s*\n/)
      .map((text) => text.trim())
      .filter(Boolean)
      .map((text, index) => ({ id: `${doc.id}:${index}`, text })),
  );
}

function retrieve(passages, question) {
  const words = [...new Set(question.toLowerCase().match(/[a-z0-9]+/g) ?? [])].filter((word) => word.length >= 3);
  return passages
    .map((passage) => {
      const tokens = new Set(passage.text.toLowerCase().match(/[a-z0-9]+/g) ?? []);
      return { ...passage, score: words.filter((word) => tokens.has(word)).length };
    })
    .filter((passage) => passage.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, 5);
}

function parseObservations(raw, passageId) {
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.observations)) throw new SyntaxError("missing observations");
  for (const item of parsed.observations) {
    const confidenceOk = typeof item?.confidence === "number" && item.confidence >= 0 && item.confidence <= 1;
    if (typeof item?.claim !== "string" || typeof item?.passageId !== "string" || typeof item?.topic !== "string" || !["supports", "contradicts"].includes(item?.stance) || !confidenceOk) {
      throw new SyntaxError("malformed observation");
    }
  }
  return parsed.observations.filter((item) => item.passageId === passageId);
}

export async function runPipeline({ inputDir, stateDir, question, model, signal }) {
  const state = loadState(stateDir);
  if (!state.docs.length) {
    state.docs = ingest(inputDir);
    saveState(stateDir, state);
  }
  const retrieved = retrieve(passagesOf(state.docs), question);
  for (const passage of retrieved) {
    if (state.extracted[passage.id]) continue; // resumed: never call the model twice
    if (signal?.aborted) {
      saveState(stateDir, state);
      return { status: "cancelled", brief: [], observations: allObservations(state), contested: [], errors: state.errors };
    }
    const prompt = `Passage ${passage.id}:\n${passage.text}\n\nQuestion: ${question}\nReturn JSON {"observations":[{"claim","passageId","topic","stance","confidence"}]}.`;
    let observations = null;
    for (let attempt = 0; attempt < 3 && observations === null; attempt += 1) {
      if (signal?.aborted) {
        saveState(stateDir, state);
        return { status: "cancelled", brief: [], observations: allObservations(state), contested: [], errors: state.errors };
      }
      let raw;
      try {
        raw = await model.complete({ stage: "extract", prompt });
      } catch (error) {
        state.errors.push(`model failed on ${passage.id}: ${error.message}`);
        saveState(stateDir, state);
        return { status: "failed", brief: [], observations: allObservations(state), contested: [], errors: state.errors };
      }
      try {
        observations = parseObservations(raw, passage.id);
      } catch {
        observations = null;
      }
    }
    if (observations === null) {
      state.errors.push(`malformed extraction for ${passage.id} after 3 attempts`);
      state.extracted[passage.id] = { observations: [], failed: true };
    } else {
      state.extracted[passage.id] = { observations };
    }
    saveState(stateDir, state);
  }
  if (signal?.aborted) return { status: "cancelled", brief: [], observations: allObservations(state), contested: [], errors: state.errors };

  const observations = allObservations(state);
  const confident = observations.filter((item) => item.confidence >= 0.5);
  const supported = new Set(confident.map((item) => item.passageId));
  let brief = [];
  if (confident.length) {
    let raw;
    try {
      raw = await model.complete({ stage: "brief", prompt: `Question: ${question}\nObservations:\n${JSON.stringify(confident)}\nReturn JSON {"sentences":[{"text","citations"}]}.` });
    } catch (error) {
      state.errors.push(`model failed on brief: ${error.message}`);
      saveState(stateDir, state);
      return { status: "failed", brief: [], observations, contested: [], errors: state.errors };
    }
    let sentences = [];
    try {
      sentences = JSON.parse(raw).sentences ?? [];
    } catch {
      state.errors.push("malformed brief output");
    }
    for (const sentence of sentences) {
      const citations = Array.isArray(sentence?.citations) ? sentence.citations : [];
      if (typeof sentence?.text === "string" && citations.length && citations.every((citation) => supported.has(citation))) brief.push({ text: sentence.text, citations });
      else state.errors.push(`dropped unsupported sentence: ${String(sentence?.text ?? "").slice(0, 60)}`);
    }
  }
  const contested = [...new Set(observations.map((item) => item.topic))].filter(
    (topic) => observations.some((item) => item.topic === topic && item.stance === "supports") && observations.some((item) => item.topic === topic && item.stance === "contradicts"),
  );
  fs.writeFileSync(path.join(stateDir, "brief.json"), JSON.stringify({ question, sentences: brief, contested }, null, 2));
  saveState(stateDir, state);
  return { status: "completed", brief, observations, contested, errors: state.errors };
}

function allObservations(state) {
  // Deterministic order and no duplicates across resumed runs.
  return Object.keys(state.extracted)
    .sort()
    .flatMap((id) => state.extracted[id].observations);
}
