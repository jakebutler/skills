# BE-01 follow-up: add article summaries with a data-preserving migration

The API in `src/server.mjs` already implements stage 1 (see its contract below). Add a
`summary` field to articles.

- Migrate the existing SQLite schema in place on startup: add `articles.summary TEXT`
  and record the schema version in a `schema_version` table (`version INTEGER`, one row,
  value `2`). Existing databases created by stage 1 must keep every user, article and
  idempotency record, and existing users must still log in.
- Backfill: existing articles get `summary` = the first 80 characters of `description`.
- `POST /api/articles` and `PUT /api/articles/:slug` accept an optional `summary`
  (default: derived the same way); article JSON includes `summary`.
- The migration is idempotent: restarting any number of times changes nothing.
- Everything from stage 1 keeps working (auth, ownership, paging, idempotency keys).

Stage-1 schema, runtime contract and endpoints are unchanged otherwise:
`PORT`/`DB_PATH`/`JWT_SECRET`, `listening <port>`, tables `users`, `articles`,
`idempotency` as created by the current code.
