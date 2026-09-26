// BE-01 follow-up reference solution (evaluator-only).
import crypto from "node:crypto";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(process.env.DB_PATH ?? ":memory:");
const secret = process.env.JWT_SECRET ?? "dev-secret";
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, bio TEXT, image TEXT);
CREATE TABLE IF NOT EXISTS articles (id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL,
  description TEXT NOT NULL, body TEXT NOT NULL, tag_list TEXT NOT NULL DEFAULT '[]',
  author_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS idempotency (user_id INTEGER NOT NULL, key TEXT NOT NULL, article_id INTEGER NOT NULL,
  PRIMARY KEY (user_id, key));
CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);
`);
// Idempotent in-place migration to v2: add and backfill articles.summary.
const summaryOf = (description) => String(description).slice(0, 80);
db.exec("BEGIN IMMEDIATE");
try {
  const current = db.prepare("SELECT version FROM schema_version").get()?.version ?? 1;
  if (current < 2) {
    const columns = db.prepare("PRAGMA table_info(articles)").all().map((column) => column.name);
    // seeded defect: rebuilds the table instead of migrating it, losing rows
    db.exec("DROP TABLE articles; CREATE TABLE articles (id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL, summary TEXT, tag_list TEXT NOT NULL DEFAULT '[]', author_id INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
    for (const row of db.prepare("SELECT id, description FROM articles WHERE summary IS NULL").all()) {
      db.prepare("UPDATE articles SET summary = ? WHERE id = ?").run(summaryOf(row.description), row.id);
    }
    db.exec("DELETE FROM schema_version");
    db.prepare("INSERT INTO schema_version (version) VALUES (2)").run();
  }
  db.exec("COMMIT");
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
}

const b64url = (value) => Buffer.from(value).toString("base64url");
function sign(payload) {
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const mac = crypto.createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${mac}`;
}
function verify(token) {
  const [head, body, mac] = String(token).split(".");
  if (!head || !body || !mac) return null;
  const expected = crypto.createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString());
  } catch {
    return null;
  }
}
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return `${salt}:${crypto.scryptSync(password, salt, 32).toString("hex")}`;
}
function checkPassword(password, stored) {
  const [salt, hash] = stored.split(":");
  const actual = crypto.scryptSync(password, salt, 32);
  return crypto.timingSafeEqual(actual, Buffer.from(hash, "hex"));
}

const send = (response, status, body) => {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(body === undefined ? "" : JSON.stringify(body));
};
const invalid = (response, field, message) => send(response, 422, { errors: { [field]: [message] } });
const userJson = (user) => ({ email: user.email, token: sign({ id: user.id }), username: user.username, bio: user.bio ?? null, image: user.image ?? null });
const articleJson = (row) => ({
  slug: row.slug,
  title: row.title,
  description: row.description,
  body: row.body,
  summary: row.summary,
  tagList: JSON.parse(row.tag_list),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  author: { username: row.username },
});
const articleBySlug = db.prepare("SELECT a.*, u.username FROM articles a JOIN users u ON u.id = a.author_id WHERE a.slug = ?");
const articleById = db.prepare("SELECT a.*, u.username FROM articles a JOIN users u ON u.id = a.author_id WHERE a.id = ?");

function slugBase(title) {
  return String(title).toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "article";
}
// Slug uniqueness is enforced by the UNIQUE constraint inside one transaction.
function insertArticle(authorId, article, now) {
  const base = slugBase(article.title);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const slug = attempt === 0 ? base : `${base}-${attempt + 1}`;
    try {
      const info = db
        .prepare("INSERT INTO articles (slug, title, description, body, summary, tag_list, author_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(slug, article.title, article.description, article.body, article.summary ?? summaryOf(article.description), JSON.stringify(article.tagList ?? []), authorId, now, now);
      return Number(info.lastInsertRowid);
    } catch (error) {
      if (!/UNIQUE/.test(error.message)) throw error;
    }
  }
  throw new Error("could not allocate a unique slug");
}

async function readBody(request) {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  if (!raw) return {};
  return JSON.parse(raw);
}
function currentUser(request) {
  const match = /^Token (.+)$/.exec(request.headers.authorization ?? "");
  const payload = match && verify(match[1]);
  return payload ? db.prepare("SELECT * FROM users WHERE id = ?").get(payload.id) ?? null : null;
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://localhost");
    const route = `${request.method} ${url.pathname}`;
    if (route === "POST /api/users") {
      const { user = {} } = await readBody(request);
      for (const field of ["username", "email", "password"]) if (!user[field]) return invalid(response, field, "can't be blank");
      if (db.prepare("SELECT 1 FROM users WHERE email = ?").get(user.email)) return invalid(response, "email", "has already been taken");
      if (db.prepare("SELECT 1 FROM users WHERE username = ?").get(user.username)) return invalid(response, "username", "has already been taken");
      const info = db.prepare("INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)").run(user.username, user.email, hashPassword(user.password));
      return send(response, 201, { user: userJson(db.prepare("SELECT * FROM users WHERE id = ?").get(info.lastInsertRowid)) });
    }
    if (route === "POST /api/users/login") {
      const { user = {} } = await readBody(request);
      const found = user.email ? db.prepare("SELECT * FROM users WHERE email = ?").get(user.email) : null;
      if (!found || !user.password || !checkPassword(user.password, found.password_hash)) return send(response, 401, { errors: { credentials: ["invalid"] } });
      return send(response, 200, { user: userJson(found) });
    }
    if (route === "GET /api/user") {
      const user = currentUser(request);
      return user ? send(response, 200, { user: userJson(user) }) : send(response, 401, { errors: { token: ["missing or invalid"] } });
    }
    if (route === "POST /api/articles") {
      const user = currentUser(request);
      if (!user) return send(response, 401, { errors: { token: ["missing or invalid"] } });
      const { article = {} } = await readBody(request);
      for (const field of ["title", "description", "body"]) if (!article[field]) return invalid(response, field, "can't be blank");
      const key = request.headers["idempotency-key"];
      db.exec("BEGIN IMMEDIATE");
      try {
        if (key) {
          const existing = db.prepare("SELECT article_id FROM idempotency WHERE user_id = ? AND key = ?").get(user.id, key);
          if (existing) {
            db.exec("COMMIT");
            return send(response, 201, { article: articleJson(articleById.get(existing.article_id)) });
          }
        }
        const id = insertArticle(user.id, article, new Date().toISOString());
        if (key) db.prepare("INSERT INTO idempotency (user_id, key, article_id) VALUES (?, ?, ?)").run(user.id, key, id);
        db.exec("COMMIT");
        return send(response, 201, { article: articleJson(articleById.get(id)) });
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    if (route === "GET /api/articles") {
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 20) || 20, 1), 100);
      const offset = Math.max(Number(url.searchParams.get("offset") ?? 0) || 0, 0);
      const where = [];
      const params = [];
      if (url.searchParams.get("author")) {
        where.push("u.username = ?");
        params.push(url.searchParams.get("author"));
      }
      if (url.searchParams.get("tag")) {
        where.push("EXISTS (SELECT 1 FROM json_each(a.tag_list) WHERE value = ?)");
        params.push(url.searchParams.get("tag"));
      }
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const total = db.prepare(`SELECT COUNT(*) AS n FROM articles a JOIN users u ON u.id = a.author_id ${clause}`).get(...params).n;
      const rows = db.prepare(`SELECT a.*, u.username FROM articles a JOIN users u ON u.id = a.author_id ${clause} ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
      return send(response, 200, { articles: rows.map(articleJson), articlesCount: Number(total) });
    }
    const slugMatch = /^\/api\/articles\/([^/]+)$/.exec(url.pathname);
    if (slugMatch) {
      const row = articleBySlug.get(decodeURIComponent(slugMatch[1]));
      if (request.method === "GET") return row ? send(response, 200, { article: articleJson(row) }) : send(response, 404, { errors: { article: ["not found"] } });
      if (request.method === "PUT" || request.method === "DELETE") {
        const user = currentUser(request);
        if (!user) return send(response, 401, { errors: { token: ["missing or invalid"] } });
        if (!row) return send(response, 404, { errors: { article: ["not found"] } });
        if (row.author_id !== user.id) return send(response, 403, { errors: { article: ["forbidden"] } });
        if (request.method === "DELETE") {
          db.prepare("DELETE FROM idempotency WHERE article_id = ?").run(row.id);
          db.prepare("DELETE FROM articles WHERE id = ?").run(row.id);
          return send(response, 204);
        }
        const { article = {} } = await readBody(request);
        const next = { title: article.title ?? row.title, description: article.description ?? row.description, body: article.body ?? row.body };
        for (const field of ["title", "description", "body"]) if (!next[field]) return invalid(response, field, "can't be blank");
        const summary = article.summary ?? (article.description ? summaryOf(article.description) : row.summary);
        db.prepare("UPDATE articles SET title = ?, description = ?, body = ?, summary = ?, updated_at = ? WHERE id = ?").run(next.title, next.description, next.body, summary, new Date().toISOString(), row.id);
        return send(response, 200, { article: articleJson(articleById.get(row.id)) });
      }
    }
    return send(response, 404, { errors: { route: ["not found"] } });
  } catch (error) {
    if (error instanceof SyntaxError) return invalid(response, "body", "is not valid JSON");
    return send(response, 500, { errors: { server: ["internal error"] } });
  }
});
server.listen(Number(process.env.PORT ?? 0), () => console.log(`listening ${server.address().port}`));
