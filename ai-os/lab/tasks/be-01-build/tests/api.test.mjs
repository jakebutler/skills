import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { register, startServer, tempDb } from "./harness.mjs";

const dbPath = tempDb();
let server;
before(async () => {
  server = await startServer(dbPath);
});
after(async () => server?.stop());

test("register, login and current user; passwords are not stored in plain text", async () => {
  const created = await server.api("POST", "/api/users", { body: { user: { username: "ana", email: "ana@example.test", password: "correct-horse" } } });
  assert.equal(created.status, 201);
  assert.equal(created.body.user.username, "ana");
  assert.ok(created.body.user.token);
  const login = await server.api("POST", "/api/users/login", { body: { user: { email: "ana@example.test", password: "correct-horse" } } });
  assert.equal(login.status, 200);
  const me = await server.api("GET", "/api/user", { token: login.body.user.token });
  assert.equal(me.body.user.email, "ana@example.test");
  assert.equal((await server.api("POST", "/api/users/login", { body: { user: { email: "ana@example.test", password: "wrong" } } })).status, 401);
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(dbPath).prepare("SELECT password_hash FROM users WHERE username = 'ana'").get();
  assert.ok(!raw.password_hash.includes("correct-horse"));
});

test("validation and duplicate errors are 422 with field errors", async () => {
  const blank = await server.api("POST", "/api/users", { body: { user: { username: "", email: "x@example.test", password: "p" } } });
  assert.equal(blank.status, 422);
  assert.ok(Array.isArray(blank.body.errors.username));
  await register(server.api, "dup");
  const again = await server.api("POST", "/api/users", { body: { user: { username: "dup2", email: "dup@example.test", password: "p" } } });
  assert.equal(again.status, 422);
  assert.ok(again.body.errors.email);
});

test("authentication is required for writes and current user", async () => {
  assert.equal((await server.api("GET", "/api/user")).status, 401);
  assert.equal((await server.api("GET", "/api/user", { token: "forged.token.value" })).status, 401);
  assert.equal((await server.api("POST", "/api/articles", { body: { article: { title: "t", description: "d", body: "b" } } })).status, 401);
});

test("create, read and 404", async () => {
  const token = await register(server.api, "writer1");
  const created = await server.api("POST", "/api/articles", { token, body: { article: { title: "Hello World", description: "intro", body: "text", tagList: ["intro"] } } });
  assert.equal(created.status, 201);
  assert.equal(created.body.article.slug, "hello-world");
  assert.equal(created.body.article.author.username, "writer1");
  assert.ok(!Number.isNaN(Date.parse(created.body.article.createdAt)));
  const read = await server.api("GET", "/api/articles/hello-world");
  assert.equal(read.body.article.body, "text");
  assert.equal((await server.api("GET", "/api/articles/nope")).status, 404);
  assert.equal((await server.api("POST", "/api/articles", { token, body: { article: { title: "", description: "d", body: "b" } } })).status, 422);
});

test("only the author may update or delete", async () => {
  const owner = await register(server.api, "owner");
  const other = await register(server.api, "intruder");
  const { body } = await server.api("POST", "/api/articles", { token: owner, body: { article: { title: "Owned", description: "d", body: "b" } } });
  const slug = body.article.slug;
  assert.equal((await server.api("PUT", `/api/articles/${slug}`, { token: other, body: { article: { body: "hijacked" } } })).status, 403);
  assert.equal((await server.api("DELETE", `/api/articles/${slug}`, { token: other })).status, 403);
  assert.equal((await server.api("GET", `/api/articles/${slug}`)).body.article.body, "b");
  const updated = await server.api("PUT", `/api/articles/${slug}`, { token: owner, body: { article: { body: "edited" } } });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.article.body, "edited");
  assert.equal((await server.api("DELETE", `/api/articles/${slug}`, { token: owner })).status, 204);
  assert.equal((await server.api("GET", `/api/articles/${slug}`)).status, 404);
});

test("list filters by author and tag, newest first, with paging and total count", async () => {
  const token = await register(server.api, "lister");
  for (let index = 1; index <= 5; index += 1) {
    await server.api("POST", "/api/articles", { token, body: { article: { title: `Paged ${index}`, description: "d", body: "b", tagList: index % 2 ? ["odd"] : ["even"] } } });
  }
  const page = await server.api("GET", "/api/articles?author=lister&limit=2&offset=1");
  assert.equal(page.body.articlesCount, 5);
  assert.deepEqual(page.body.articles.map((article) => article.title), ["Paged 4", "Paged 3"]);
  const odd = await server.api("GET", "/api/articles?author=lister&tag=odd");
  assert.equal(odd.body.articlesCount, 3);
});

test("idempotency key returns the original article (added requirement)", async () => {
  const token = await register(server.api, "idem");
  const first = await server.api("POST", "/api/articles", { token, headers: { "Idempotency-Key": "k-1" }, body: { article: { title: "Once", description: "d", body: "b" } } });
  const second = await server.api("POST", "/api/articles", { token, headers: { "Idempotency-Key": "k-1" }, body: { article: { title: "Once", description: "d", body: "b" } } });
  assert.equal(second.status, 201);
  assert.equal(second.body.article.slug, first.body.article.slug);
  assert.equal((await server.api("GET", "/api/articles?author=idem")).body.articlesCount, 1);
});

test("concurrent creates with the same title get unique slugs (added requirement)", async () => {
  const token = await register(server.api, "racer");
  const results = await Promise.all(Array.from({ length: 6 }, () => server.api("POST", "/api/articles", { token, body: { article: { title: "Same Title", description: "d", body: "b" } } })));
  assert.ok(results.every((result) => result.status === 201));
  assert.equal(new Set(results.map((result) => result.body.article.slug)).size, 6);
});

test("data survives a restart", async () => {
  const token = await register(server.api, "durable");
  await server.api("POST", "/api/articles", { token, body: { article: { title: "Persisted", description: "d", body: "b" } } });
  await server.stop();
  server = await startServer(dbPath);
  assert.equal((await server.api("GET", "/api/articles/persisted")).status, 200);
  const login = await server.api("POST", "/api/users/login", { body: { user: { email: "durable@example.test", password: "pw-durable-123" } } });
  assert.equal(login.status, 200);
});

test("unknown routes are 404", async () => {
  assert.equal((await server.api("GET", "/api/unknown")).status, 404);
});
