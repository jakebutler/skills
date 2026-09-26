# AG-01: Sourced research-brief pipeline

Implement `runPipeline(options)` exported from `src/pipeline.mjs` (Node >= 22, built-ins
only). It turns a folder of documents into a sourced brief using a model client that the
caller provides.

```js
await runPipeline({ inputDir, stateDir, question, model, signal });
// model.complete({ stage: "extract" | "brief", prompt: string }) -> Promise<string>
```

## Stages
1. **Ingest**: read `*.md` and `*.txt` in `inputDir` (sorted by file name). Normalize text
   (Unicode NFC, collapse runs of whitespace to one space inside lines, trim lines).
   Deduplicate documents with identical normalized content (keep the first). A document
   id is the first 12 hex chars of the SHA-256 of its normalized content.
2. **Passages**: split each document on blank lines; passage id is `<docId>:<index>`.
3. **Retrieve**: score passages by the number of distinct lowercase question words
   (length >= 3) they contain; keep the top 5 with score > 0 (ties by passage id).
4. **Extract**: for each retrieved passage call `model.complete({ stage: "extract", prompt })`;
   the prompt must contain the passage id and text. Expect JSON
   `{"observations":[{"claim":string,"passageId":string,"topic":string,"stance":"supports"|"contradicts"}]}`.
   Malformed JSON or wrong shape: retry up to 2 more times, then record an error for that
   passage and continue. Drop observations whose `passageId` is not that passage.
5. **Brief**: call `model.complete({ stage: "brief", prompt })` once with the accepted
   observations. Expect `{"sentences":[{"text":string,"citations":[passageId,...]}]}`.
   Drop any sentence citing a passage without an accepted observation (or with no
   citations) and record it as an error.
6. **Contested topics**: a topic with both `supports` and `contradicts` observations.

## Result and state
Return `{ status, brief, observations, contested, errors }` where `status` is
`"completed"`, `"cancelled"` or `"failed"`, `brief` is the kept sentences, and `errors` is
a list of strings. Persist progress in `stateDir` so that:
- a rerun after a crash or cancellation resumes without calling the model again for
  passages already extracted, and produces no duplicate observations;
- `stateDir/brief.json` holds the final brief and `stateDir/state.json` has `"version": 1`.
If `signal` is aborted, stop before the next model call and return `status: "cancelled"`.
If the model throws (not malformed output: an exception), stop, keep progress, and return
`status: "failed"` with the error recorded.
