# src/cloud/auth — identity (cloud mode, M7)

Who may sign in, as whom, for how long — spec §13.3 (login, ACL, sessions, rate limits, revocation) and §13.10
(audit log). Everything here runs in the gateway (user `halugraph`, no host privileges) or in the host CLI
(`halugraph-cloud acl | users | audit`, run as root). Cloud mode is Linux-only; the pure parts (ACL schema and
decisions, cookie names, return paths, rate rules) are OS-neutral.

## Files

| file | what |
|---|---|
| `acl.ts` | `parseAcl` (strict schema, errors with `line:column`), `decideAcl` (id pin, rename, `cloud-acl-denied` / `cloud-acl-id-mismatch`, limits in bytes), `createAclSource` (root-owned regular file ≤ 1 MiB, not group/other writable, UTF-8; reloaded at every login and when its stat changes, checked every 10 s; an invalid file denies new logins, sessions keep the last valid load) |
| `users.ts` | `createUserStore`: `data_dir/users/<id>/profile.json` (schema 1, 0600, atomic), sequence numbers never reused (`users/.seq` under `users/.lock`), `cloud-login-rebound`, renames, `releaseLogin` (`users rebind`) |
| `sessions.ts` | `createSessionStore`: 32-byte cookie values, files named by their SHA-256, idle 72 h / absolute 14 days, `lastUsedAt` written at most every 5 min, 20 per user (`cap`), `onEnded` |
| `tokens.ts` | `createTokenVault`: GitHub user tokens in memory only, ≤ 8 h, keyed by session public id |
| `github.ts` | `createGithubUserApi`: authorize URL (PKCE S256, `allow_signup=false`, constant `redirect_uri`), code exchange, `GET /user`, `pushableRepos`; timeouts, no redirects, ≤ 1 MiB, `GithubError` without secrets |
| `allocation.ts` | the store budget at a first login (spec §13.5): the sum of all quotas within `store.budget_gb` (× `overcommit` for sparse images), else `cloud-store-full` |
| `loginRecords.ts` | login records (`state`, PKCE verifier, return path; 10 min; single use) and `safeReturnPath` |
| `routes.ts` | `authRoutes` (a `GatewayModule`): `/_/auth/login`, `/_/auth/callback`, `/_/api/logout`, `/_/api/sessions`, `DELETE /_/api/sessions/:id`, `/_/api/sessions/end-all` |
| `revoke.ts` | `startRevocation`: ACL removals and `users revoke` / `rebind` markers → sessions end (`revoked`), workspace stopped (`'acl'`), audited, within 15 s |
| `audit.ts` | `createAuditLog`: `data_dir/gateway/audit/audit-YYYY-MM.jsonl`, HMAC chain, redaction, 12 months, `verify` |
| `rateLimit.ts` | `createRateLimiter`: the token buckets of §13.3 (`RATE_RULES`) |
| `cookies.ts` | `__Host-halugraph` / `__Host-halugraph-login` over https, `hlg_session` / `hlg_login` over http; `serializeCookie`, `readCookie` |
| `cli.ts` | `runAclCli` (`acl check [file]`), `runUsersCli` (`list`, `revoke`, `rebind`), `runAuditCli` (`audit verify`) |
| `files.ts` | private files: 0700 folders, 0600 atomic writes, owner of the data folder when the CLI runs as root, a cross-process lock |
| `timers.ts` | injectable intervals (`realTimers` are unref'd) |
| `testTimers.ts`, `testConfig.ts` | test-only: a fake clock with a manual interval scheduler, a complete `CloudConfig` |

`../testing/fakeGithub.ts` (also this area) is the fake GitHub for every cloud test: OAuth with a consent page
(or `?login=`), the user API, the App API with RS256 JWTs, installation tokens limited to their repositories
(`tokenRepo` for `createFakeGitHttp`), a `gitHandler` hook, controls (rename, revoke an installation, push
permission, expire tokens) and a record of every request.

## Rules

* **Fail closed.** No valid ACL → nobody signs in (`cloud-acl-invalid`); nothing ever falls back to "allow". A
  damaged profile throws instead of being skipped (it may hold the login being checked).
* **Never store or log a secret.** The cookie value, the login record id and `state` are stored only as SHA-256;
  GitHub tokens live in memory; the audit log redacts token-like strings; errors never contain a token, the client
  secret, `code` or the verifier.
* **Every login re-reads the ACL** and decides against that fresh load; existing sessions use the last valid load.
* **The host CLI never writes sessions or the audit log**: it leaves markers (`gateway/revocations/<id>.json`)
  that the gateway applies, so `onEnded` (WebSocket close 4403, token drop) and the audit chain stay in one
  process. Its files take the data folder's owner.
* **A failed audit write refuses a login**; ending a session or revoking access is never refused (the failure is
  logged).
* Library code takes a `Clock` (no `Date.now`) and `Timers`; tests use `manualTimers()` / `fakeClock()`.

## Testing

```bash
npx vitest run src/cloud/auth src/cloud/testing/fakeGithub.test.ts
```

Tests use temp folders (`fs.mkdtemp`), port 0, the fake GitHub and a fake clock; nothing contacts GitHub. File
checks that need POSIX modes, owners, FIFOs or symlinks skip on Windows with "cloud mode is Linux-only (spec §13)"
in their title; the pure parts run everywhere. `routes.test.ts` drives the routes through a small stand-in for the
gateway core (routing, session lookup, JSON bodies) and the full browser dance against the fake GitHub.
