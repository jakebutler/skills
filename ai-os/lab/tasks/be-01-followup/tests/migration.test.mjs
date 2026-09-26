import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { register, startServer, tempDb } from "./harness.mjs";

// Seed a database exactly as stage 1 left it (declared stage-1 schema).
function seedStageOne(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, bio TEXT, image TEXT);
CREATE TABLE articles (id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL, tag_list TEXT NOT NULL DEFAULT '[]', author_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE idempotency (user_id INTEGER NOT NULL, key TEXT NOT NULL, article_id INTEGER NOT NULL, PRIMARY KEY (user_id, key));
`);
  const salt = "00112233445566778899aabbccddeeff";
  const hash = `${salt}:${crypto.scryptSync("legacy-password", salt, 32).toString("hex")}`;
  db.prepare("INSERT INTO users (id, username, email, password_hash) VALUES (1, 'legacy', 'legacy@example.test', ?)").run(hash);
  const long = "A long legacy description that is definitely longer than eighty characters in total length.";
  db.prepare("INSERT INTO articles (id, slug, title, description, body, tag_list, author_id, created_at, updated_at) VALUES (1, 'legacy-post', 'Legacy Post', ?, 'old body', '[\"old\"]', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')").run(long);
  db.prepare("INSERT INTO idempotency (user_id, key, article_id) VALUES (1, 'legacy-key', 1)").run();
  db.close();
  return long;
}

test("existing data is preserved and summaries are backfilled", async () => {
  const dbPath = tempDb();
  const long = seedStageOne(dbPath);
  const server = await startServer(dbPath);
  try {
    const article = await server.api("GET", "/api/articles/legacy-post");
    assert.equal(article.status, 200);
    assert.equal(article.body.article.body, "old body");
    assert.equal(article.body.article.summary, long.slice(0, 80));
    assert.deepEqual(article.body.article.tagList, ["old"]);
    const login = await server.api("POST", "/api/users/login", { body: { user: { email: "legacy@example.test", password: "legacy-password" } } });
    assert.equal(login.status, 200, "existing users still log in");
  } finally {
    await server.stop();
  }
});

test("the migration is idempotent across restarts and records version 2", async () => {
  const dbPath = tempDb();
  seedStageOne(dbPath);
  for (let run = 0; run < 3; run += 1) {
    const server = await startServer(dbPath);
    await server.stop();
  }
  const db = new DatabaseSync(dbPath);
  assert.deepEqual(db.prepare("SELECT version FROM schema_version").all().map((row) => row.version), [2]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM articles").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM idempotency").get().n, 1);
});

test("new and updated articles carry summaries", async () => {
  const dbPath = tempDb();
  seedStageOne(dbPath);
  const server = await startServer(dbPath);
  try {
    const token = await register(server.api, "author");
    const derived = await server.api("POST", "/api/articles", { token, body: { article: { title: "Derived", description: "short description", body: "b" } } });
    assert.equal(derived.body.article.summary, "short description");
    const explicit = await server.api("POST", "/api/articles", { token, body: { article: { title: "Explicit", description: "d", body: "b", summary: "hand written" } } });
    assert.equal(explicit.body.article.summary, "hand written");
    const updated = await server.api("PUT", `/api/articles/${explicit.body.article.slug}`, { token, body: { article: { summary: "revised" } } });
    assert.equal(updated.body.article.summary, "revised");
  } finally {
    await server.stop();
  }
});

test("stage-1 behavior still holds after migration: ownership and idempotency", async () => {
  const dbPath = tempDb();
  seedStageOne(dbPath);
  const server = await startServer(dbPath);
  try {
    const owner = await register(server.api, "owner");
    const other = await register(server.api, "other");
    const created = await server.api("POST", "/api/articles", { token: owner, headers: { "Idempotency-Key": "k" }, body: { article: { title: "Mine", description: "d", body: "b" } } });
    const again = await server.api("POST", "/api/articles", { token: owner, headers: { "Idempotency-Key": "k" }, body: { article: { title: "Mine", description: "d", body: "b" } } });
    assert.equal(again.body.article.slug, created.body.article.slug);
    assert.equal((await server.api("PUT", `/api/articles/${created.body.article.slug}`, { token: other, body: { article: { body: "x" } } })).status, 403);
  } finally {
    await server.stop();
  }
});

test("a fresh database starts at version 2", async () => {
  const dbPath = tempDb();
  const server = await startServer(dbPath);
  await server.stop();
  assert.deepEqual(new DatabaseSync(dbPath).prepare("SELECT version FROM schema_version").all().map((row) => row.version), [2]);
});
