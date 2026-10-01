# src/cloud/auth — identity (cloud mode, M7)

Who may sign in, as whom, for how long — spec §13.3 (login, ACL, sessions, rate limits, revocation) and §13.10
(audit log). Everything here runs in the gateway (user `halugraph`, no host privileges) or in the host CLI
(`halugraph-cloud acl | users | audit`, started as root, which drops to the data folder's owner before it touches
data_dir). Cloud mode is Linux-only; the pure parts (ACL schema and decisions, cookie names, return paths, rate
rules) are OS-neutral.

## Files

| file | what |
|---|---|
| `acl.ts` | `parseAcl` (strict schema, errors with `line:column`; YAML 1.2 only — another `%YAML` directive is refused; `id` a plain decimal; limits between `ACL_LIMIT_MIN` (what wsd accepts) and `limits_max`), `decideAcl` (id pin, rename, `cloud-acl-denied` / `cloud-acl-id-mismatch`, limits in bytes), `createAclSource` (root-owned regular file ≤ 1 MiB, not group/other writable, UTF-8; reloaded at every login and when its stat changes, checked every 10 s; an invalid file denies new logins, sessions keep the last valid load; `setRevocations`: the standing `users revoke` denials `decide` applies for every caller) |
| `users.ts` | `createUserStore`: `data_dir/users/<id>/profile.json` (schema 1, 0600, atomic), sequence numbers never reused (`users/.seq` under `users/.lock`), `cloud-login-rebound`, renames, `releaseLogin` (`users rebind`); `checkProfiles()` (unreadable / damaged / newer-schema profiles — the gateway refuses to start on any), `scan()` (a bad profile's readable `login`); listings skip a bad profile of someone else (logged once) and fail loudly only when it may be the answer (its own id, a login its text or JSON names); while a bad profile has no readable login, binding a login anew (a first login, a rename) is paused (`ProfileError` "sign-in of new logins is paused"); a bad profile's readable `seq` counts for the next number, and with `.seq` lost and an unreadable number none is handed out |
| `sessions.ts` | `createSessionStore`: 32-byte cookie values, files named by their SHA-256, idle 72 h / absolute 14 days, `lastUsedAt` written at most every 5 min, 20 per user (`cap`), `onEnded`; who holds which file is kept in memory (`endAllFor`, `end`, `usersWithSessions` read only new files); `sweepExpired` (hourly, from the revocation sweep) |
| `tokens.ts` | `createTokenVault`: GitHub user tokens in memory only, ≤ 8 h, keyed by session public id |
| `github.ts` | `createGithubUserApi`: authorize URL (PKCE S256, `allow_signup=false`, constant `redirect_uri`), code exchange, `GET /user`, `pushableRepos` (with `defaultBranch` from GitHub's `default_branch`, left out unless `isValidBranchName`); timeouts, no redirects, ≤ 1 MiB, `GithubError` without secrets |
| `allocation.ts` | the store budget at a first login (spec §13.5): the sum of all quotas within `store.budget_gb` (× `overcommit` for sparse images), else `cloud-store-full`; profiles the gateway cannot use count too (by id and readable login) |
| `loginRecords.ts` | login records (`state`, PKCE verifier, return path, the client's network `client` — its /64 or IPv4 address; 10 min; single use) and `safeReturnPath`; pending records are capped per network (`PENDING_PER_NETWORK`: /64 50, /56 500, /48 2500, IPv4 50, /24 500) and at 10 000 in all — a network over its cap loses its own oldest, the store over its cap evicts from the busiest network (down its busiest /56 and /64), so a flood never evicts another network's pending sign-in |
| `loginStartAudit.ts` | `aggregateLoginStarts(audit)`: the gateway's audit log with `login-started` bounded per network (IPv6 /48, IPv4 /24): 5 lines a minute, then one summary line (`aggregated: N more login start(s) from <network> in the minute from <time>`); and in all (round 6): 60 start lines a minute (`LOGIN_START_LINES_PER_MINUTE`), the rest in one global line (`aggregated: N more login start(s) since <time>`, no `ip`) — a network reaches its 5 only with lines written, so summaries stay ≤ 60 / 5 a minute; while the log has more than 64 lines waiting a start is counted (not refused) and a summary without room is folded into the global line; summaries at the minute's end, by a one-shot timer, `flush()` or `close()`; while the last write failed a counted start is written (a broken log still refuses), and `AuditBusyError` (a full queue) refuses that start without turning the counting off; strangers' `login-refused` lines (no actor: `cloud-login-state: …`, `github: …`, `CALLBACK_KINDS`) go through two `createRefusalAudit` limiters (`perClient: false`: 3 a minute per /56, 5 per /48 or IPv4 /24, 60 in all, 16 in flight, back off at 64 waiting; summaries `cloud-login-state: aggregated: N more callback(s) …`), written without the callback waiting; `close(waitMs)` lets them wait for their lines in flight first; passes `pending()` through |
| `routes.ts` | `authRoutes` (a `GatewayModule`): `/_/auth/login`, `/_/auth/callback`, `/_/api/logout`, `/_/api/sessions`, `DELETE /_/api/sessions/:id`, `/_/api/sessions/end-all`; no global login bucket (only the per-network `login` buckets); a callback with a valid login record and `state` takes only its own `login` token (the /64 or IPv4 address: its start took every level, the record is single use — so a user who got a start through can always finish), one that fails the state check takes every level; `LOGIN_REFUSALS` (every `LoginRefusal`, checked against Appendix A.5); a damaged profile this sign-in may concern → 503 "Sign-in is paused" (`cloud-profile-damaged`, logged); a sign-in at a browser that holds a session ends it (another user's: `logout`; the same user's: replaced); audits session ends by expiry and the cap (`SessionStore.onEnded`) |
| `revoke.ts` | `startRevocation`: ACL removals and `users revoke` / `rebind` markers → sessions end (`revoked`), workspace stopped (`'acl'`), audited, within 15 s; each sweep ends every denied id's sessions first, then runs the stops side by side (one in flight per id, waited for at most 3 s: one hung stop delays nobody); a `revoke` marker is a standing denial (re-applied every 5 s, handed to the ACL source) until the ACL file changes; a stop counts only when wsd confirmed it (else retried, audited "stop failed, retrying"); a bad profile is denied by id; hourly expired-session sweep; the same sweep writes the host CLI's audit records (`hostAudit.ts`) |
| `audit.ts` | `createAuditLog`: `data_dir/gateway/audit/audit-YYYY-MM.jsonl`, HMAC chain, redaction, 12 months, the HMAC'd head `audit-head.json` (the newest line: cut lines or a removed newest file fail `verify`), `verify`; a bounded queue (round 5): at most `AUDIT_MAX_QUEUED` (2000) lines wait, past that a write fails at once with `AuditBusyError` (its caller refuses its action), `pending()` / `auditBacklog(audit)` for best-effort writers (`../gateway/refusalAudit.ts`, `loginStartAudit.ts`); `IDENTITY_AUDIT_EVENTS` (the events this area writes, typed) |
| `hostAudit.ts` | audit records of the host CLI (`data_dir/gateway/host-audit/*.json`; `volume-retired`, `workspace-stopped`): `beginHostAudit` before the action (no record → no action), `finish` with the outcome; `drainHostAudit` (the gateway) writes them into the log in order, at least once; a record pending 30 min is audited as "outcome unknown"; a damaged one is set aside as `.invalid` |
| `rateLimit.ts` | `createRateLimiter`: the token buckets of §13.3 (`RATE_RULES`); per-IP buckets key an IPv6 client by its /64 (`ipRateKey`); `login` is hierarchical (`ipHierarchy`, `LOGIN_PREFIX_RULES`): 20 per 10 min per /64 or IPv4 address and also 200 per /56, 1000 per /48, 200 per IPv4 /24 — a request takes a token from every level only when all have one; `takeLevels(…, 'own' | 'networks')` takes only the narrowest level or only the aggregates (a valid login callback: `own`; a limiter without levels falls back: `own` → `take`, `networks` → nothing); no global bucket (`login-global` stays in the contract, unused); past `maxKeys` the least recently used bucket goes (O(1)) |
| `cookies.ts` | `__Host-halugraph` / `__Host-halugraph-login` over https, `hlg_session` / `hlg_login` over http; `serializeCookie`, `readCookie` |
| `cli.ts` | `runAclCli` (`acl check [file]`), `runUsersCli` (`list`, `revoke <login>` / `revoke --id <n>`, `rebind`, `retire`; "no user X" names every profile that cannot be read and may be X's, with `revoke --id`), `runAuditCli` (`audit verify`, with the newest line's time); root: reads the ACL / the key / wsd's `admin.sock` first, then drops privileges; `wsdAdminSocket`, `connectWsdAdmin` |
| `files.ts` | private files: 0700 folders, 0600 atomic writes (mode and owner set through the open file; `O_NOFOLLOW`), owner of the data folder when root writes, a cross-process lock; `dropToDataOwner` (the root CLI becomes the data folder's owner: setgroups, setgid, setuid) |
| `timers.ts` | injectable intervals (`realTimers` are unref'd) |
| `testTimers.ts`, `testConfig.ts`, `testPrivileges.ts` | test-only: a fake clock with a manual interval scheduler, a complete `CloudConfig`, a process whose ids the test controls (the privilege drop) |

`../testing/fakeGithub.ts` (also this area) is the fake GitHub for every cloud test: OAuth with a consent page
(or `?login=`), the user API (repositories with `default_branch`: `main` unless `FakeRepo.defaultBranch` names
another), the App API with RS256 JWTs, installation tokens limited to their repositories
(`tokenRepo` for `createFakeGitHttp`), a `gitHandler` hook, controls (rename, revoke an installation, push
permission, expire tokens) and a record of every request.

## Audit events

Kebab-case, as spec §13.10 lists them (`audit.test.ts` checks `IDENTITY_AUDIT_EVENTS` against the spec):

| event | written by | when |
|---|---|---|
| `login-started` | `routes.ts` (`loginStartAudit.ts`) | `GET /_/auth/login` (a failure → 503, no login cookie); above 5 a minute per network one summary line, reason `aggregated: N more login start(s) from <network> in the minute from <time>`, `ip` the network; above 60 lines a minute in all (or while the log has more than 64 lines waiting) one global line, reason `aggregated: N more login start(s) since <time>`, no `ip` (round 6); a counted start is refused only while the last write failed |
| `login-succeeded` | `routes.ts` | the callback created the session (a failure → 503, the session is ended again) |
| `login-refused` | `routes.ts` (`loginStartAudit.ts`) | reason `<code>: …` (`cloud-login-state`, `cloud-acl-*`, `cloud-login-rebound`, `cloud-profile-damaged`, `cloud-store-full`: `LOGIN_REFUSALS`, Appendix A.5), or `github: …` (GitHub answered an `error`, or the exchange / `GET /user` failed); a callback over its rate limit is answered 429 and not audited; without an actor (`cloud-login-state: …`, `github: …`) best effort and bounded (round 6): 3 a minute per /56, 5 per /48 or IPv4 /24, 60 in all per kind, the rest in summaries that keep the kind (`cloud-login-state: aggregated: N more callback(s) from <network> in the minute from <time>` / `… since <time>`) |
| `logout` | `routes.ts` | `POST /_/api/logout`; also the other user's session a login at a shared browser ends |
| `session-ended` | `routes.ts`, `revoke.ts` | reason `logout: ended from the session list`, `logout: replaced by a new sign-in at this browser`, `end-all: N session(s)`, `expired`, `cap`, `rebind: …` (`gateway/auditEvents.test.ts` checks them against spec §13.10) |
| `acl-loaded` / `acl-invalid` | `revoke.ts` | at start and at every change (SHA-256, entry count / the error) |
| `revoked` | `revoke.ts` | an ACL removal (reason `<code>: N session(s) ended[, workspace stopped \| , workspace stop failed, retrying]`; a stop that ended after the sweep stopped waiting is reported by the next sweep: `<code>: 0 session(s) ended, workspace stopped`), a `users revoke` applied (`halugraph-cloud users revoke: …`) or still in force when access came back (`… (still in force): …`), a profile that cannot be used (`cloud-acl-denied: the profile cannot be used (<kind>)`) |
| `volume-retired` | `cli.ts` → `hostAudit.ts` → `revoke.ts` | `users retire` (result and the retired image) |
| `workspace-stopped` | `gateway/workspacesCli.ts` → `hostAudit.ts` → `revoke.ts` | the host CLI's `workspaces stop` / `stop-all` (the gateway writes its own stops itself) |

## `users retire <login>`

Asks wsd (`retire`, on its host-only socket `admin.sock` next to `docker.wsd_socket` — never the gateway's
`wsd.sock`; the connection is opened as root before the privilege drop, the request sent after it) to stop the workspace and move the image to
`retired/<n>-<yyyymmddThhmmssZ>.img`. Docker backend only (the process backend has no wsd: a clear error naming the
plain home folder). Refused while the user may still sign in — the installed ACL lets them in and no `users revoke`
marker exists, or the ACL is invalid — because a signed-in user would get a new, empty image. Writes its audit record
before asking wsd (no record → nothing retired) and the outcome after. The profile and number stay.

## Rules

* **Fail closed.** No valid ACL → nobody signs in (`cloud-acl-invalid`); nothing ever falls back to "allow". A
  bad profile (unreadable, damaged, newer schema) stops the gateway's start (`checkProfiles`); at run time it is
  skipped by listings of other users (logged) but never by a lookup it may answer (its id, a login its text names),
  and the revocation sweep treats its user as denied. One whose login cannot be read pauses every new binding of a
  login (503 `cloud-profile-damaged`), so a login is never bound to two ids once it is repaired.
* **No bucket strangers share.** Login rate limits and pending login records are per network (/64 → /56 → /48,
  IPv4 → /24); a flood is bounded where it comes from and never locks out or evicts anyone elsewhere. Inside a
  network, neighbours can use up the aggregates for new starts, but never a callback with a valid login record: it
  takes only its own token, so a user who got a start through can always finish (round 5).
* **A revocation stands.** A `users revoke` marker denies its id in every ACL decision and is re-applied every
  5 s (sessions ended, workspace stopped again) until the ACL file changes; a workspace stop counts only when wsd
  confirmed it.
* **Root never writes into data_dir.** The host CLI reads what needs root (the ACL, the session key, wsd's admin
  socket) and then drops to the data folder's owner for good before it touches data_dir (`dropToDataOwner`).
* **Never store or log a secret.** The cookie value, the login record id and `state` are stored only as SHA-256;
  GitHub tokens live in memory; the audit log redacts token-like strings; errors never contain a token, the client
  secret, `code` or the verifier.
* **Every login re-reads the ACL** and decides against that fresh load; existing sessions use the last valid load.
* **The host CLI never writes sessions or the audit log**: it leaves markers (`gateway/revocations/<id>.json`)
  and audit records (`gateway/host-audit/`) that the gateway applies, so `onEnded` (WebSocket close 4403, token
  drop) and the audit chain stay in one process. Its files take the data folder's owner.
* **A failed audit write refuses a login start and a login** (503; spec §13.3, §13.10) and a host CLI action whose
  record cannot be written; ending access (logout, one session, end-all, revocation, rebind) is never refused —
  the failure goes to the journal. `routes.test.ts` and `revoke.test.ts` inject a failing audit log to prove both.
* **Strangers' lines are best effort and bounded** (round 6). `login-started` beyond its network's 5 or the 60 a
  minute, and `login-refused` lines without an actor, are counted into summary lines and back off while the audit
  log has more than 64 lines waiting, so strangers never fill its 2000-line queue and make the writes that must
  refuse their action fail (`loginStartAudit.test.ts`; `routes.test.ts`: a flood of bogus callbacks from three /48s
  keeps the queue ≤ 64 while a stranger signs in). A full queue (`AuditBusyError`) is not a broken log: it never
  turns the counting off.
* Library code takes a `Clock` (no `Date.now`) and `Timers`; tests use `manualTimers()` / `fakeClock()`.

## Testing

```bash
npx vitest run src/cloud/auth src/cloud/testing/fakeGithub.test.ts
npx tsc --noEmit -p tsconfig.json 2>&1 | grep -E 'src/cloud/auth|src/cloud/testing/fakeGithub'   # prints nothing
```

Tests use temp folders (`fs.mkdtemp`), port 0, the fake GitHub and a fake clock; nothing contacts GitHub. File
checks that need POSIX modes, owners, FIFOs or symlinks skip on Windows with "cloud mode is Linux-only (spec §13)"
in their title; the pure parts run everywhere. The privilege drop is tested with `fakePrivileges` (dropping root
needs root): data_dir's folders are `0000` until the fake drop and the ACL afterwards, so touching either at the
wrong time fails the test (those tests skip when run as root, who ignores modes). `routes.test.ts` drives the routes through a small stand-in for the
gateway core (routing, session lookup, JSON bodies) and the full browser dance against the fake GitHub.
