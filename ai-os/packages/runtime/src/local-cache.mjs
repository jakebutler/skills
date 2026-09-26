import { DatabaseSync } from "node:sqlite";

// Per-host SQLite cache and outbox (S06b). It is rebuildable and never an
// authority: ownership (create/assign/claim/enter) needs the live shared service,
// cached reads are keyed by the requesting scope and purged on revocation, and the
// outbox only replays already-authorized completion/evidence writes whose service
// handler is idempotent by key, so a lost response can be replayed without duplicates.

export const OUTBOX_OPERATIONS = Object.freeze(["finalizeAttempt", "captureLesson"]);

export class OfflineRefusal extends Error {
  constructor(operation) {
    super(`requires-online: ${operation} allocates ownership or effects and needs the shared service`);
    this.code = "requires-online";
  }
}

export function openLocalCache(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS reads (key TEXT NOT NULL, scope_key TEXT NOT NULL, value TEXT NOT NULL, source_digest TEXT, fetched_at INTEGER NOT NULL, PRIMARY KEY (key, scope_key));
    CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT UNIQUE NOT NULL, operation TEXT NOT NULL, args TEXT NOT NULL, state TEXT NOT NULL, result TEXT, error TEXT, created_at INTEGER NOT NULL);
  `);

  function enqueue(operation, args, { now = Date.now() } = {}) {
    // Ownership (create/assign/claim/enter) and non-idempotent writes never queue.
    if (!OUTBOX_OPERATIONS.includes(operation)) throw new OfflineRefusal(operation);
    const key = args.idempotencyKey;
    if (!key) throw new Error(`${operation} needs an idempotency key to be replay-safe`);
    const existing = db.prepare("SELECT * FROM outbox WHERE idempotency_key = ?").get(key);
    if (existing) {
      if (existing.operation !== operation || existing.args !== JSON.stringify(args)) throw new Error(`idempotency key ${key} already queued with different content`);
      return { queued: false, seq: existing.seq };
    }
    const info = db.prepare("INSERT INTO outbox (idempotency_key, operation, args, state, created_at) VALUES (?, ?, ?, 'pending', ?)").run(key, operation, JSON.stringify(args), now);
    return { queued: true, seq: Number(info.lastInsertRowid) };
  }

  // Replay in order. Accepted once (idempotency makes repeats safe); a conflict stops
  // replay for re-read; unknown outcomes stay pending for the next attempt.
  async function replay(client) {
    const summary = { accepted: 0, quarantined: 0, conflicts: [], pending: 0 };
    // An unresolved conflict blocks everything queued after it until it is resolved.
    const open = db.prepare("SELECT seq, operation, error FROM outbox WHERE state = 'conflict' ORDER BY seq").all();
    if (open.length) {
      summary.conflicts = open.map((item) => ({ seq: item.seq, operation: item.operation, code: item.error.split(":")[0] }));
      summary.pending = db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state = 'pending'").get().n;
      return summary;
    }
    for (const item of db.prepare("SELECT * FROM outbox WHERE state = 'pending' ORDER BY seq").all()) {
      try {
        const result = await client[item.operation](JSON.parse(item.args));
        // A fenced finalization is kept by the service as quarantined evidence, not applied.
        const state = result?.accepted === false ? "quarantined" : "accepted";
        db.prepare("UPDATE outbox SET state = ?, result = ? WHERE seq = ?").run(state, JSON.stringify(result ?? null), item.seq);
        summary[state] += 1;
      } catch (error) {
        if (["unavailable", "outcome-unknown"].includes(error.code)) {
          summary.pending += 1;
          break; // keep order: nothing later is replayed ahead of it
        }
        db.prepare("UPDATE outbox SET state = 'conflict', error = ? WHERE seq = ?").run(`${error.code ?? "error"}: ${error.message}`, item.seq);
        summary.conflicts.push({ seq: item.seq, operation: item.operation, code: error.code ?? "error" });
        break;
      }
    }
    summary.pending = db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state = 'pending'").get().n;
    return summary;
  }

  // Online: fetch and cache under the requesting scope. Offline: serve only this
  // scope's cached value, labelled stale. A forbidden online answer purges the scope.
  async function read(key, scopeKey, fetcher, { online = true, now = Date.now(), sourceDigest = null } = {}) {
    if (online) {
      try {
        const value = await fetcher();
        db.prepare("INSERT OR REPLACE INTO reads (key, scope_key, value, source_digest, fetched_at) VALUES (?, ?, ?, ?, ?)").run(key, scopeKey, JSON.stringify(value), sourceDigest, now);
        return { value, stale: false };
      } catch (error) {
        if (error.code === "forbidden" || error.code === "unauthenticated") {
          db.prepare("DELETE FROM reads WHERE scope_key = ?").run(scopeKey);
          throw error;
        }
        if (!["unavailable", "outcome-unknown"].includes(error.code)) throw error;
      }
    }
    const cached = db.prepare("SELECT * FROM reads WHERE key = ? AND scope_key = ?").get(key, scopeKey);
    if (!cached) return { value: null, stale: true, missing: true };
    return { value: JSON.parse(cached.value), stale: true, fetchedAt: cached.fetched_at, sourceDigest: cached.source_digest };
  }

  return {
    enqueue,
    replay,
    read,
    // After re-reading shared state, the owner either drops the conflicting write or retries it.
    resolveConflict: (seq, action) => {
      if (!["drop", "retry"].includes(action)) throw new Error("resolve with drop or retry");
      const changed = db.prepare("UPDATE outbox SET state = ?, error = NULL WHERE seq = ? AND state = 'conflict'").run(action === "drop" ? "dropped" : "pending", seq).changes;
      if (!changed) throw new Error(`outbox item ${seq} is not in conflict`);
    },
    outbox: () => db.prepare("SELECT seq, idempotency_key, operation, state, error FROM outbox ORDER BY seq").all(),
    purgeScope: (scopeKey) => db.prepare("DELETE FROM reads WHERE scope_key = ?").run(scopeKey),
    close: () => db.close(),
  };
}
