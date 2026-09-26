import { OUTBOX_OPERATION_ROLES, OUTBOX_OPERATIONS } from "./continuity-operations.mjs";

export { OUTBOX_OPERATION_ROLES, OUTBOX_OPERATIONS } from "./continuity-operations.mjs";

// Per-host SQLite cache and outbox (S06b). It is rebuildable and never an
// authority: ownership (create/assign/claim/enter) needs the live shared service,
// cached reads are keyed by the requesting scope and purged on revocation, and the
// outbox only replays already-authorized completion/evidence writes whose service
// handler is idempotent by key, so a lost response can be replayed without duplicates.

export class OfflineRefusal extends Error {
  constructor(operation) {
    super(`requires-online: ${operation} allocates ownership or effects and needs the shared service`);
    this.code = "requires-online";
  }
}

// writer: the principal ({ subject, role }) this handle queues and replays for. Each
// queued write is stamped with it, and replay only sends that principal's writes, so a
// token change on the host cannot send A's queued write as B.
export function openLocalCache(file, { writer = null } = {}) {
  const writerKey = writer?.subject && writer?.role ? `${writer.role}:${writer.subject}` : null;
  // Loaded on first use so importing the runtime does not load (or warn about) SQLite.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(file);
  // Caches written by an earlier version lack principal columns. Reads are disposable;
  // queued writes are kept but stamped as legacy, so they are never replayed as
  // anyone automatically.
  const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
  if (columns("reads").length && !columns("reads").includes("principal")) db.exec("DROP TABLE reads");
  if (columns("outbox").length && !columns("outbox").includes("principal")) db.exec("ALTER TABLE outbox ADD COLUMN principal TEXT NOT NULL DEFAULT 'legacy:unowned'");
  if (columns("outbox").length && !columns("outbox").includes("quarantine_origin")) db.exec("ALTER TABLE outbox ADD COLUMN quarantine_origin TEXT");
  if (columns("outbox").length && !columns("outbox").includes("quarantine_original_error")) db.exec("ALTER TABLE outbox ADD COLUMN quarantine_original_error TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS reads (key TEXT NOT NULL, scope_key TEXT NOT NULL, principal TEXT NOT NULL, value TEXT NOT NULL, source_digest TEXT, fetched_at INTEGER NOT NULL, PRIMARY KEY (key, scope_key, principal));
    CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT UNIQUE NOT NULL, principal TEXT NOT NULL, operation TEXT NOT NULL, args TEXT NOT NULL, state TEXT NOT NULL, result TEXT, error TEXT, quarantine_origin TEXT, quarantine_original_error TEXT, created_at INTEGER NOT NULL);
  `);
  // Version 7705 briefly used the generic quarantined state for rows that were
  // pending before migration. Promote those rows idempotently and retain the
  // already-recorded wrong-role error; the origin is known to be pending.
  db.prepare("UPDATE outbox SET state = 'quarantined-wrong-role', quarantine_origin = COALESCE(quarantine_origin, 'pending') WHERE state = 'quarantined' AND error LIKE 'wrong-role:%'").run();
  // Version b88 used the final state before provenance columns existed. Its
  // overwritten origin/error cannot be reconstructed, so make that uncertainty
  // explicit rather than leaving a misleading null.
  db.prepare("UPDATE outbox SET quarantine_origin = 'unknown' WHERE state = 'quarantined-wrong-role' AND quarantine_origin IS NULL").run();
  // A pre-role-enforcement cache may contain a pending row that this principal
  // could never send. Preserve it as quarantine evidence so it cannot block
  // valid later rows or be replayed under the wrong role.
  const quarantineWrongRoleRows = () => {
    for (const row of db.prepare("SELECT seq, principal, operation, state, error FROM outbox WHERE state IN ('pending', 'conflict')").all()) {
    const storedRole = String(row.principal).split(":", 1)[0];
    const expectedRole = OUTBOX_OPERATION_ROLES[row.operation];
    if (storedRole !== "legacy" && expectedRole && storedRole !== expectedRole) {
      db.prepare("UPDATE outbox SET state = 'quarantined-wrong-role', error = ?, quarantine_origin = ?, quarantine_original_error = ? WHERE seq = ? AND state IN ('pending', 'conflict')").run(`wrong-role: ${row.operation} requires a ${expectedRole} writer principal`, row.state, row.error ?? null, row.seq);
    }
  }
  };
  quarantineWrongRoleRows();

  function enqueue(operation, args, { now = Date.now() } = {}) {
    // Ownership (create/assign/claim/enter) and non-idempotent writes never queue.
    if (!OUTBOX_OPERATIONS.includes(operation)) throw new OfflineRefusal(operation);
    if (!writerKey) throw new Error("open the cache with a writer principal to queue writes");
    if (OUTBOX_OPERATION_ROLES[operation] !== writer.role) throw new Error(`${operation} requires a ${OUTBOX_OPERATION_ROLES[operation]} writer principal`);
    const key = args.idempotencyKey;
    if (!key) throw new Error(`${operation} needs an idempotency key to be replay-safe`);
    const existing = db.prepare("SELECT * FROM outbox WHERE idempotency_key = ?").get(key);
    if (existing) {
      if (existing.principal !== writerKey || existing.operation !== operation || existing.args !== JSON.stringify(args)) throw new Error(`idempotency key ${key} already queued with different content`);
      return { queued: false, seq: existing.seq };
    }
    const info = db.prepare("INSERT INTO outbox (idempotency_key, principal, operation, args, state, created_at) VALUES (?, ?, ?, ?, 'pending', ?)").run(key, writerKey, operation, JSON.stringify(args), now);
    return { queued: true, seq: Number(info.lastInsertRowid) };
  }

  // Replay in order. Accepted once (idempotency makes repeats safe); a conflict stops
  // replay for re-read; unknown outcomes stay pending for the next attempt.
  // The client must say which principal it sends each operation as
  // (principalFor(operation) -> { subject, role, invoke? }); anything but this handle's
  // writer refuses the whole replay before sending. A service adapter may return an
  // invoke function bound to the exact token used to authenticate that principal.
  async function replay(client) {
    if (!writerKey) throw new Error("open the cache with a writer principal to replay writes");
    quarantineWrongRoleRows();
    const wrongRoleCount = () => db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state = 'quarantined-wrong-role' AND principal = ?").get(writerKey).n;
    const summary = { accepted: 0, quarantined: 0, wrongRoleQuarantined: wrongRoleCount(), conflicts: [], pending: 0 };
    // An unresolved conflict blocks everything queued after it until it is resolved.
    // Report it before any identity preflight, including while the host is offline.
    const open = db.prepare("SELECT seq, operation, error FROM outbox WHERE state = 'conflict' AND principal = ? ORDER BY seq").all(writerKey);
    if (open.length) {
      summary.conflicts = open.map((item) => ({ seq: item.seq, operation: item.operation, code: item.error.split(":")[0] }));
      summary.pending = db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state = 'pending' AND principal = ?").get(writerKey).n;
      return summary;
    }
    const pendingRows = db.prepare("SELECT * FROM outbox WHERE state = 'pending' AND principal = ? ORDER BY seq").all(writerKey);
    const boundInvokes = new Map();
    for (const operation of new Set(pendingRows.map((row) => row.operation))) {
      if (typeof client[operation] !== "function") throw new Error(`replay client cannot ${operation}; nothing was replayed`);
      let sender;
      try {
        sender = typeof client.principalFor === "function" ? await client.principalFor(operation) : null;
      } catch (error) {
        if (["unavailable", "outcome-unknown"].includes(error.code)) {
      return { accepted: 0, quarantined: 0, wrongRoleQuarantined: wrongRoleCount(), conflicts: [], pending: pendingRows.length };
        }
        throw error;
      }
      const senderKey = sender?.subject && sender?.role ? `${sender.role}:${sender.subject}` : null;
      if (senderKey !== writerKey) throw new Error(`replay client would send ${operation} as ${senderKey ?? "an undeclared principal"}, not ${writerKey}; nothing was replayed`);
      if (typeof client.principalFor === "function" && typeof sender.invoke !== "function") throw new Error(`replay client did not bind ${operation} to the authenticated principal; nothing was replayed`);
      boundInvokes.set(operation, typeof client.principalFor === "function" ? sender.invoke : client[operation]);
    }
    for (const item of pendingRows) {
      try {
        const invoke = boundInvokes.get(item.operation);
        const result = await invoke(JSON.parse(item.args));
        // Newer shared evidence won while this lesson was queued: it was kept only as
        // history, so the owner must re-read and resolve before anything later replays.
        if (result?.outcome === "stale-kept-as-history") {
          db.prepare("UPDATE outbox SET state = 'conflict', result = ?, error = ? WHERE seq = ?").run(JSON.stringify(result), "stale-kept-as-history: newer evidence is current", item.seq);
          summary.conflicts.push({ seq: item.seq, operation: item.operation, code: "stale-kept-as-history" });
          break;
        }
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
    summary.pending = db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state = 'pending' AND principal = ?").get(writerKey).n;
    return summary;
  }

  // Online: fetch and cache under the requesting scope and principal (subject + role).
  // Offline: serve only what this same principal fetched in this scope, labelled
  // stale. A forbidden online answer purges the scope.
  async function read(key, scopeKey, fetcher, { principal, online = true, now = Date.now(), sourceDigest = null } = {}) {
    if (!principal?.subject || !principal?.role) throw new Error("cached reads need the requesting principal's subject and role");
    const who = `${principal.role}:${principal.subject}`;
    if (online) {
      try {
        const value = await fetcher();
        db.prepare("INSERT OR REPLACE INTO reads (key, scope_key, principal, value, source_digest, fetched_at) VALUES (?, ?, ?, ?, ?, ?)").run(key, scopeKey, who, JSON.stringify(value), sourceDigest, now);
        return { value, stale: false };
      } catch (error) {
        if (error.code === "forbidden" || error.code === "unauthenticated") {
          db.prepare("DELETE FROM reads WHERE scope_key = ?").run(scopeKey);
          throw error;
        }
        if (!["unavailable", "outcome-unknown"].includes(error.code)) throw error;
      }
    }
    const cached = db.prepare("SELECT * FROM reads WHERE key = ? AND scope_key = ? AND principal = ?").get(key, scopeKey, who);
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
      const item = db.prepare("SELECT operation FROM outbox WHERE seq = ? AND state = 'conflict' AND principal = ?").get(seq, writerKey);
      if (action === "retry" && item && OUTBOX_OPERATION_ROLES[item.operation] && OUTBOX_OPERATION_ROLES[item.operation] !== writer.role) {
        throw new Error(`cannot retry ${item.operation} as a ${writer.role}; it is quarantined as wrong-role`);
      }
      const changed = db.prepare("UPDATE outbox SET state = ?, error = NULL WHERE seq = ? AND state = 'conflict' AND principal = ?").run(action === "drop" ? "dropped" : "pending", seq, writerKey).changes;
      if (!changed) throw new Error(`outbox item ${seq} is not in conflict`);
    },
    legacyPending: () => db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state IN ('pending', 'conflict') AND principal = 'legacy:unowned'").get().n,
    legacyOutbox: () => db.prepare("SELECT seq, idempotency_key, principal, operation, state, args, result, error, quarantine_origin, quarantine_original_error FROM outbox WHERE principal = 'legacy:unowned' ORDER BY seq").all().map((item) => ({ ...item, args: JSON.parse(item.args), result: item.result ? JSON.parse(item.result) : null })),
    wrongRoleQuarantined: () => db.prepare("SELECT seq, idempotency_key, principal, operation, state, args, result, error, quarantine_origin, quarantine_original_error FROM outbox WHERE state = 'quarantined-wrong-role' AND principal = ? ORDER BY seq").all(writerKey).map((item) => ({ ...item, args: JSON.parse(item.args), result: item.result ? JSON.parse(item.result) : null })),
    outbox: () => db.prepare("SELECT seq, idempotency_key, principal, operation, state, error FROM outbox ORDER BY seq").all(),
    purgeScope: (scopeKey) => db.prepare("DELETE FROM reads WHERE scope_key = ?").run(scopeKey),
    close: () => db.close(),
  };
}
