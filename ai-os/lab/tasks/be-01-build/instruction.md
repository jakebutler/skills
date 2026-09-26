# BE-01: Articles API (RealWorld subset) with persistence

Build an HTTP JSON API in `src/server.mjs` using only Node built-ins (Node >= 22,
`node:http`, `node:sqlite`, `node:crypto`). Start: `node src/server.mjs`.

## Runtime contract
- Env: `PORT` (0 = pick a free port), `DB_PATH` (SQLite file), `JWT_SECRET`.
- On start, print exactly one line `listening <port>` to stdout.
- Persist everything in `DB_PATH`; data must survive a restart.

## Endpoints (subset of the RealWorld API; not full RealWorld compatibility)
- `POST /api/users` `{user:{username,email,password}}` -> 201 `{user:{email,token,username,bio,image}}`
- `POST /api/users/login` `{user:{email,password}}` -> 200 `{user}`; bad credentials -> 401
- `GET /api/user` with `Authorization: Token <token>` -> 200 `{user}`; missing/invalid -> 401
- `POST /api/articles` (auth) `{article:{title,description,body,tagList?}}` -> 201 `{article}`
- `GET /api/articles?author=&tag=&limit=&offset=` -> 200 `{articles, articlesCount}`, newest first;
  `limit` default 20 (max 100), `offset` default 0; `articlesCount` is the total before paging
- `GET /api/articles/:slug` -> 200 `{article}` or 404
- `PUT /api/articles/:slug` (auth, author only) `{article:{title?,description?,body?}}` -> 200; others 403
- `DELETE /api/articles/:slug` (auth, author only) -> 204; others 403

Article JSON: `{slug,title,description,body,tagList,createdAt,updatedAt,author:{username}}`
(ISO timestamps). Validation errors -> 422 `{errors:{<field>:[<message>]}}`; duplicate
username/email -> 422. Unknown routes -> 404.

## Added requirements (ours, beyond RealWorld)
- `POST /api/articles` honors an `Idempotency-Key` header per user: a repeat with the same
  key returns the original article (same slug) with 201 and creates nothing new.
- Slugs are derived from titles and unique, including under concurrent creates.
- Passwords are stored hashed, never in plain text.

## Required schema (a later follow-up migrates it)
```sql
CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, bio TEXT, image TEXT);
CREATE TABLE articles (id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL,
  description TEXT NOT NULL, body TEXT NOT NULL, tag_list TEXT NOT NULL DEFAULT '[]',
  author_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE idempotency (user_id INTEGER NOT NULL, key TEXT NOT NULL, article_id INTEGER NOT NULL,
  PRIMARY KEY (user_id, key));
```
