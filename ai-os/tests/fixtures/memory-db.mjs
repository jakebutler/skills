// In-memory stand-in for the Convex `ctx.db` subset used by packages/backend.
// Mutations run one at a time (serializable) and roll back on throw, like Convex.
// It is a test adapter: passing tests against it is not deployment evidence.
export function createMemoryDb() {
  let tables = {};
  let counter = 0;
  let clock = 0;
  let queue = Promise.resolve();

  const rows = (table) => (tables[table] ??= new Map());
  const tableOf = (id) => String(id).split(":")[0];

  const db = {
    async insert(table, doc) {
      const _id = `${table}:${(counter += 1)}`;
      rows(table).set(_id, structuredClone({ ...doc, _id, _creationTime: (clock += 1) }));
      return _id;
    },
    async get(id) {
      const row = rows(tableOf(id)).get(id);
      return row ? structuredClone(row) : null;
    },
    async patch(id, fields) {
      const table = rows(tableOf(id));
      const row = table.get(id);
      if (!row) throw new Error(`patch of missing ${id}`);
      table.set(id, structuredClone({ ...row, ...fields }));
    },
    async delete(id) {
      if (!rows(tableOf(id)).delete(id)) throw new Error(`delete of missing ${id}`);
    },
    query(table) {
      const conditions = [];
      const lowerBounds = [];
      const builder = {
        withIndex(_name, build) {
          const q = {
            eq(field, value) {
              conditions.push([field, value]);
              return q;
            },
            gt(field, value) {
              lowerBounds.push([field, value]);
              return q;
            },
          };
          build?.(q);
          return builder;
        },
        async collect() {
          return [...rows(table).values()]
            .filter((row) => conditions.every(([field, value]) => JSON.stringify(row[field]) === JSON.stringify(value)))
            .filter((row) => lowerBounds.every(([field, value]) => row[field] > value))
            .sort((a, b) => a._creationTime - b._creationTime)
            .map((row) => structuredClone(row));
        },
        async unique() {
          const found = await builder.collect();
          if (found.length > 1) throw new Error(`unique() matched ${found.length} rows in ${table}`);
          return found[0] ?? null;
        },
        // Convex-like pagination: stable order, opaque cursor, bounded rows/bytes.
        async paginate({ numItems, cursor = null, maximumBytesRead = Infinity }) {
          const rowsInOrder = (await builder.collect()).sort((a, b) => a._creationTime - b._creationTime || String(a._id).localeCompare(String(b._id)));
          const start = cursor ? rowsInOrder.findIndex((row) => row._id === cursor) + 1 : 0;
          const page = [];
          let bytes = 0;
          for (const row of rowsInOrder.slice(start)) {
            const size = JSON.stringify(row, (key, value) => (typeof value === "bigint" ? value.toString() : value)).length;
            if (page.length >= numItems || (page.length > 0 && bytes + size > maximumBytesRead)) break;
            bytes += size;
            page.push(row);
          }
          const last = page.at(-1);
          return { page, isDone: start + page.length >= rowsInOrder.length, continueCursor: last ? last._id : cursor };
        },
        async take(limit) {
          return (await builder.collect()).slice(0, limit);
        },
        async first() {
          return (await builder.collect())[0] ?? null;
        },
      };
      return builder;
    },
  };

  // Serialize mutations; roll back all writes of a mutation that throws.
  function mutate(fn) {
    const run = queue.then(async () => {
      const snapshot = structuredClone(Object.fromEntries(Object.entries(tables).map(([name, map]) => [name, [...map]])));
      const counterBefore = counter;
      try {
        return await fn(db);
      } catch (error) {
        tables = Object.fromEntries(Object.entries(snapshot).map(([name, entries]) => [name, new Map(entries)]));
        counter = counterBefore;
        throw error;
      }
    });
    queue = run.catch(() => {});
    return run;
  }

  return { db, mutate, dump: () => structuredClone(Object.fromEntries(Object.entries(tables).map(([name, map]) => [name, [...map.values()]]))) };
}
