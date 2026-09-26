# Authentication and authorization

- Treat authentication, authorization, tenancy and credential handling as
  proof-required unless the change preserves an approved boundary exactly.
- Derive the principal and its permitted scopes server-side; reject caller-asserted
  identities, project ids or roles.
- Never log, print or persist credentials, tokens or session secrets, including in
  test output and artifacts.
- Add negative tests: unauthenticated, wrong tenant, expired or revoked credentials.
